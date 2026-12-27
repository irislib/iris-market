//! Backups that open on the other kind of device. A backup made in a browser has its money collected
//! into this wallet, so nothing is left for the browser to spend. A backup made here also lists its
//! money, because a browser cannot read this wallet's own database.
use super::{BACKUP_ROUNDS, MAX_BACKUP_BYTES, Wallet, backup_key, normalize_mint, test_mint};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use cashu::{CurrencyUnit, MintUrl, Proof, Proofs, State, Token};
use cdk::{cdk_database::WalletDatabase, wallet::Wallet as CdkWallet};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::str::FromStr;
use zeroize::Zeroizing;

const FORMAT: &str = "iris-market-cashu";
const DOMAIN: &[u8] = b"iris-market-cashu-backup-v1";
/// Mints limit how much one request may name.
const AT_ONCE: usize = 100;

#[derive(Deserialize)]
struct Envelope {
    format: String,
    version: u8,
    iterations: u32,
    salt: String,
    iv: String,
    ciphertext: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contents {
    seed: String,
    escrow_root: Option<String>,
    mints: Vec<Mint>,
    #[serde(default)]
    ops: Vec<Operation>,
}
#[derive(Deserialize)]
struct Mint {
    url: String,
    proofs: Vec<Kept>,
}
#[derive(Deserialize)]
struct Kept {
    state: String,
    proof: Value,
}
#[derive(Deserialize)]
struct Operation {
    state: String,
    #[serde(default)]
    phase: String,
}
impl Operation {
    /// A payout that waits for the other person is part of its order, and nothing to finish.
    fn unfinished(&self) -> bool {
        self.state == "pending" && self.phase != "escrow-proposed"
    }
}
/// What opening a browser's backup brought here. Test money counts only where there is nothing else.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Collected {
    pub amount: u64,
    pub test_only: bool,
    /// Could not be reached now. It is still in the backup.
    pub left: u64,
    /// Locked for protected orders. It moves only when both sides of the order agree.
    pub locked: u64,
    /// The browser had not finished something, which only a browser can finish.
    pub unfinished: bool,
    /// Mints that did not answer, so nobody knows yet whether there is money.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unreached: Vec<String>,
}
/// The money of one mint, as a browser reads it.
#[derive(Serialize, Deserialize)]
pub(super) struct Money {
    url: String,
    proofs: Proofs,
}

pub fn is_browser_backup(backup: &str) -> bool {
    backup.len() <= MAX_BACKUP_BYTES
        && serde_json::from_str::<Envelope>(backup).is_ok_and(|value| value.format == FORMAT)
}
fn open(backup: &str, password: &str) -> Result<Contents> {
    use aes_gcm::{
        Aes256Gcm, Nonce,
        aead::{Aead, KeyInit, Payload},
    };
    ensure!(
        backup.len() <= MAX_BACKUP_BYTES,
        "Wallet backup is too large"
    );
    let value: Envelope = serde_json::from_str(backup).context("Unsupported wallet backup")?;
    ensure!(
        value.format == FORMAT && value.version == 1 && value.iterations == BACKUP_ROUNDS,
        "Unsupported wallet backup"
    );
    let salt = B64.decode(value.salt)?;
    let iv = <[u8; 12]>::try_from(B64.decode(value.iv)?)
        .map_err(|_| anyhow::anyhow!("Unsupported wallet backup"))?;
    ensure!(salt.len() == 16, "Unsupported wallet backup");
    let key = backup_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref())
        .map_err(|_| anyhow::anyhow!("Could not decrypt backup"))?;
    let plain = cipher
        .decrypt(
            &Nonce::from(iv),
            Payload {
                msg: &B64.decode(value.ciphertext)?,
                aad: DOMAIN,
            },
        )
        .map_err(|_| anyhow::anyhow!("Backup password is incorrect or the backup was changed"))?;
    serde_json::from_slice(&Zeroizing::new(plain)).context("Unsupported wallet backup")
}
/// Browsers write amounts as text.
fn proof(mut value: Value) -> Result<Proof> {
    if let Some(amount) = value["amount"].as_str() {
        value["amount"] = amount.parse::<u64>()?.into();
    }
    Ok(serde_json::from_value(value)?)
}
pub(super) fn is_locked(proof: &Proof) -> bool {
    cashu::nuts::nut10::Secret::try_from(&proof.secret).is_ok()
}
#[derive(Default, PartialEq)]
struct Sums {
    amount: u64,
    left: u64,
    locked: u64,
}
pub(super) fn worth(proofs: &[Proof]) -> u64 {
    proofs.iter().map(|proof| proof.amount.to_u64()).sum()
}

impl Wallet {
    /// Opening the same backup again brings only what was left behind.
    pub async fn collect_browser_backup(&self, backup: &str, password: &str) -> Result<Collected> {
        let contents = {
            let (backup, password) = (backup.to_owned(), Zeroizing::new(password.to_owned()));
            tokio::task::spawn_blocking(move || open(&backup, &password)).await??
        };
        // Protected orders that this browser agreed to go on here.
        self.adopt_escrow_keys(&Zeroizing::new(contents.seed), contents.escrow_root)
            .await?;
        let unfinished = contents.ops.iter().any(Operation::unfinished);
        let (mut real, mut test) = (Sums::default(), Sums::default());
        for mint in contents.mints {
            let url = normalize_mint(&mint.url, self.developer_mint.as_deref())?;
            let sum = if test_mint(&url) {
                &mut test
            } else {
                &mut real
            };
            // Money sent to somebody stays theirs to collect. What is locked for an order needs its other side too.
            let (mut ready, mut reserved, mut locked) = (Vec::new(), Vec::new(), Vec::new());
            for kept in mint.proofs {
                let proof = proof(kept.proof)?;
                match kept.state.as_str() {
                    "reserved" | "sent" if is_locked(&proof) => locked.push(proof),
                    "ready" => ready.push(proof),
                    "reserved" => reserved.push(proof),
                    _ => {}
                }
            }
            // An unfinished payment must not hold back the rest.
            for some in ready.chunks(AT_ONCE).chain(reserved.chunks(AT_ONCE)) {
                match self.collect_proofs(&url, some).await {
                    Ok(amount) => sum.amount += amount,
                    Err(_) => sum.left += worth(some),
                }
            }
            for some in locked.chunks(AT_ONCE) {
                if let Ok(still) = self.unspent(&self.mint_wallet(&url).await?, some).await {
                    sum.locked += worth(&still);
                }
            }
        }
        let test_only = real == Sums::default() && test != Sums::default();
        let Sums {
            amount,
            left,
            locked,
        } = if test_only { test } else { real };
        Ok(Collected {
            amount,
            test_only,
            left,
            locked,
            unfinished,
            unreached: Vec::new(),
        })
    }
    pub(super) async fn mint_wallet(&self, mint: &str) -> Result<CdkWallet> {
        Ok(CdkWallet::new(
            mint,
            CurrencyUnit::Sat,
            self.escrow_db().await?.clone(),
            *self.seed,
            None,
        )?)
    }
    /// What nobody has used yet, says the mint.
    pub(super) async fn unspent(&self, wallet: &CdkWallet, proofs: &[Proof]) -> Result<Proofs> {
        let states = wallet.check_proofs_spent(proofs.to_vec()).await?;
        ensure!(
            states.len() == proofs.len(),
            "The mint did not say what is left"
        );
        let mut unspent = Vec::new();
        for proof in proofs {
            let y = proof.y()?;
            if states
                .iter()
                .any(|found| found.y == y && found.state == State::Unspent)
            {
                unspent.push(proof.clone());
            }
        }
        Ok(unspent)
    }
    /// Swaps the money that is still there, so nobody else who has the same backup can use it.
    pub(super) async fn collect_proofs(&self, mint: &str, proofs: &[Proof]) -> Result<u64> {
        let unspent = {
            let _guard = self.operation.lock().await;
            let wallet = self.mint_wallet(mint).await?;
            let unspent = self.unspent(&wallet, proofs).await?;
            // Less than the mint's own fee is worth nothing to anybody.
            if unspent.is_empty()
                || worth(&unspent) <= wallet.get_proofs_fee(&unspent).await?.total.to_u64()
            {
                return Ok(0);
            }
            unspent
        };
        let token = Token::new(MintUrl::from_str(mint)?, unspent, None, CurrencyUnit::Sat);
        Ok(self.receive(&token.to_string(), mint).await?.amount)
    }
    /// The money in this wallet, for a browser that opens the backup.
    pub(super) async fn money(&self) -> Result<Vec<Money>> {
        let mut money: Vec<Money> = Vec::new();
        for held in self
            .escrow_db()
            .await?
            .get_proofs(
                None,
                Some(CurrencyUnit::Sat),
                Some(vec![State::Unspent]),
                None,
            )
            .await?
        {
            let url = held.mint_url.to_string().trim_end_matches('/').to_owned();
            match money.iter_mut().find(|known| known.url == url) {
                Some(known) => known.proofs.push(held.proof),
                None => money.push(Money {
                    url,
                    proofs: vec![held.proof],
                }),
            }
        }
        Ok(money)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Made once by each side, and opened by the other in its own tests.
    #[derive(Deserialize)]
    struct Shared {
        password: String,
        owner: String,
        seed: String,
        trade: String,
        trade_key: String,
        browser: Value,
        app: Value,
    }
    fn shared() -> Shared {
        serde_json::from_str(include_str!("../../../../shared/wallet-backups.json")).unwrap()
    }
    #[test]
    fn a_browsers_backup_opens_here() {
        let shared = shared();
        let backup = shared.browser.to_string();
        assert!(is_browser_backup(&backup) && !is_browser_backup(&shared.app.to_string()));
        assert!(!is_browser_backup("not a backup"));
        assert!(open(&backup, "a wrong testing password").is_err());
        let contents = open(&backup, &shared.password).unwrap();
        assert_eq!(contents.seed, shared.seed);
        let kept: Vec<_> = contents.mints[0]
            .proofs
            .iter()
            .map(|kept| (kept.state.as_str(), proof(kept.proof.clone()).unwrap()))
            .map(|(state, proof)| (state, proof.amount.to_u64()))
            .collect();
        assert_eq!(kept, [("ready", 8), ("reserved", 4), ("sent", 2)]);
    }
    #[test]
    fn this_wallets_backup_is_the_one_browsers_test() {
        let shared = shared();
        let (seed, _) = super::super::decrypt_native_backup(
            &shared.app.to_string(),
            &shared.password,
            &shared.owner,
        )
        .unwrap();
        assert_eq!(*seed, *super::super::parse_seed(&shared.seed).unwrap());
    }
    #[tokio::test]
    async fn protected_orders_of_a_browser_go_on_here() {
        let shared = shared();
        let directory = tempfile::TempDir::new().unwrap();
        let wallet = Wallet::open(directory.path(), &super::super::generate_seed())
            .await
            .unwrap();
        let keys: Vec<cashu::PublicKey> = [
            shared.trade_key.as_str(),
            "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5",
            "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9",
        ]
        .iter()
        .map(|key| key.parse().unwrap())
        .collect();
        let ask = |terms: bool| {
            let mut ask = serde_json::json!({"op":"key","trade_id":shared.trade});
            if terms {
                ask["terms"] = serde_json::json!({"mint":"https://testnut.cashu.space","sats":10,
                    "buyer_key":keys[0],"seller_key":keys[1],
                    "provider":{"profile":shared.owner,"key":keys[2],"signature":"00".repeat(64)}});
            }
            ask.to_string()
        };
        let own = wallet.escrow(&ask(true)).await.unwrap();
        assert!(!own.contains(&shared.trade_key));
        assert!(
            !wallet.holds_escrow_keys(&[]).await.unwrap(),
            "looking at an order of another device leaves no key here"
        );
        for _ in 0..2 {
            wallet.adopt_escrow_keys(&shared.seed, None).await.unwrap();
        }
        assert!(
            wallet
                .escrow(&ask(true))
                .await
                .unwrap()
                .contains(&shared.trade_key)
        );
        assert_eq!(
            wallet.escrow(&ask(false)).await.unwrap(),
            own,
            "new trades use this wallet's own keys"
        );
        assert!(
            wallet
                .adopt_escrow_keys("", Some("zz".into()))
                .await
                .is_err()
        );
    }
    fn browser_backup(data: &Value, password: &str) -> String {
        use aes_gcm::{
            Aes256Gcm, Nonce,
            aead::{Aead, KeyInit, Payload},
        };
        let key = backup_key(password, &[7; 16]).unwrap();
        let sealed = Aes256Gcm::new_from_slice(key.as_ref())
            .unwrap()
            .encrypt(
                &Nonce::from([9; 12]),
                Payload {
                    msg: data.to_string().as_bytes(),
                    aad: DOMAIN,
                },
            )
            .unwrap();
        serde_json::json!({"format":FORMAT,"version":1,"kdf":"PBKDF2-SHA256","iterations":BACKUP_ROUNDS,
            "salt":B64.encode([7; 16]),"iv":B64.encode([9; 12]),"ciphertext":B64.encode(sealed)})
        .to_string()
    }
    #[tokio::test]
    #[ignore = "needs the local test mint"]
    async fn local_mint_native_wallet_collects_a_browsers_money_once() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").expect("the local test mint");
        let open_wallet = async |directory: &tempfile::TempDir| {
            let mut wallet = Wallet::open(directory.path(), &super::super::generate_seed())
                .await
                .unwrap();
            wallet.developer_mint = Some(mint.clone());
            wallet
        };
        let (from, to) = (
            tempfile::TempDir::new().unwrap(),
            tempfile::TempDir::new().unwrap(),
        );
        let (browser, phone) = (open_wallet(&from).await, open_wallet(&to).await);
        browser.top_up(&mint, 100).await.unwrap();
        for attempt in 0..120 {
            if browser.snapshot(true).await.unwrap().test_sats == 100 {
                break;
            }
            assert!(attempt < 119, "local issuance did not complete");
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        // A protected order holds some of it: neither this wallet nor the browser's can spend that alone.
        let keys = |key: &str| key.parse::<cashu::PublicKey>().unwrap();
        let held = browser
            .mint_wallet(&mint)
            .await
            .unwrap()
            .swap(
                Some(20.into()),
                cashu::amount::SplitTarget::default(),
                browser.money().await.unwrap().remove(0).proofs,
                Some(cashu::SpendingConditions::new_p2pk(
                    keys("02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"),
                    None,
                )),
                false,
                false,
            )
            .await
            .unwrap()
            .unwrap();
        assert!(held.iter().all(is_locked));
        let kept = |state: &str, proofs: &[Proof]| -> Vec<Value> {
            proofs
                .iter()
                .map(|proof| {
                    let mut proof = serde_json::to_value(proof).unwrap();
                    proof["amount"] = proof["amount"].to_string().into();
                    serde_json::json!({"state":state,"proof":proof})
                })
                .collect()
        };
        let mut proofs = kept("ready", &browser.money().await.unwrap()[0].proofs);
        assert!(
            proofs
                .iter()
                .all(|kept| !is_locked(&proof(kept["proof"].clone()).unwrap()))
        );
        proofs.extend(kept("reserved", &held));
        let password = "a private testing password";
        let away = serde_json::json!({"url":"https://mint.invalid","proofs":proofs[..1]});
        let data = |mints: Value| {
            serde_json::json!({"schema":1,"seed":"2a".repeat(64),"mints":mints,
            "ops":[{"state":"pending","phase":"escrow-proposed"}]})
        };
        let here = serde_json::json!({"url":mint,"proofs":proofs});
        let first = browser_backup(&data(serde_json::json!([here])), password);
        let found = phone
            .collect_browser_backup(&first, password)
            .await
            .unwrap();
        assert!(
            (60..=80).contains(&found.amount) && found.test_only && found.left == 0,
            "{found:?}"
        );
        assert!(
            found.locked == 20 && !found.unfinished,
            "the order goes on, and holds nothing else back"
        );
        assert_eq!(phone.snapshot(false).await.unwrap().test_sats, found.amount);
        // Real money that cannot be reached is what people hear about, not the test money beside it.
        let both = browser_backup(&data(serde_json::json!([away, here])), password);
        let real = phone.collect_browser_backup(&both, password).await.unwrap();
        assert!(real.amount == 0 && !real.test_only && real.left > 0);
        // Again: nothing is left at the mint, and nothing is counted twice.
        let again = browser_backup(&data(serde_json::json!([here])), password);
        let again = phone
            .collect_browser_backup(&again, password)
            .await
            .unwrap();
        assert_eq!((again.amount, again.left, again.locked), (0, 0, 20));
        assert_eq!(phone.snapshot(false).await.unwrap().test_sats, found.amount);
    }
    #[test]
    #[ignore = "prints a new shared example"]
    fn print_app_backup() {
        let shared = shared();
        let money = open(&shared.browser.to_string(), &shared.password)
            .unwrap()
            .mints
            .into_iter()
            .map(|mint| Money {
                url: mint.url,
                proofs: mint
                    .proofs
                    .into_iter()
                    .filter(|kept| kept.state == "ready")
                    .map(|kept| proof(kept.proof).unwrap())
                    .collect(),
            })
            .collect();
        let seed = super::super::parse_seed(&shared.seed).unwrap();
        let database = b"SQLite format 3\0example";
        println!(
            "{}",
            super::super::encrypt_native_backup(
                &shared.owner,
                &seed,
                database,
                money,
                &shared.password
            )
            .unwrap()
        );
    }
}
