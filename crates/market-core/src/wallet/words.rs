//! Brings the money of a person's other wallets here, from their twelve words alone. Each device counts its own
//! coins, so every one of them is looked for at every mint, and what is found is swapped into this wallet.
use super::{
    Wallet,
    browser::{Collected, worth},
    counting::{AT_ONCE, Count, UNKNOWN},
    normalize_mint, parse_seed, test_mint,
};
use crate::recovery;
use anyhow::{Context, Result, ensure};
use cashu::Proofs;
use cdk::wallet::types::KeysetLoadPolicy;
use std::collections::BTreeSet;
use zeroize::Zeroizing;

/// More devices than anybody has. A longer list must not keep the mints busy.
const DEVICES: usize = 32;
const MINTS: usize = 16;

impl Wallet {
    /// `devices` are all that ever signed in to this profile, as far as is known. Asking again brings only what was
    /// left behind. A payment that nobody has collected yet comes back too: from the words alone it looks like money
    /// that was never sent.
    pub async fn collect_from_words(
        &self,
        words: &str,
        devices: &[String],
        mints: &[String],
    ) -> Result<Collected> {
        let words = Zeroizing::new(recovery::read(words)?);
        let mut seeds = vec![Zeroizing::new(recovery::first_wallet_seed(&words)?)];
        for device in devices.iter().take(DEVICES) {
            let seed = Zeroizing::new(recovery::device_wallet_seed(&words, device)?);
            if !seeds.contains(&seed) {
                seeds.push(seed);
            }
        }
        let (mut others, mut mine) = (Vec::new(), false);
        for encoded in &seeds {
            let seed = parse_seed(encoded)?;
            if *seed == *self.seed {
                mine = true;
                continue;
            }
            let _guard = self.operation.lock().await;
            // Protected orders of that device go on here.
            self.adopt_escrow_keys(encoded, None).await?;
            others.push(seed);
        }
        let mut urls = BTreeSet::new();
        for mint in mints.iter().cloned().chain(self.known_mints().await?) {
            if let Ok(url) = normalize_mint(&mint, self.developer_mint.as_deref()) {
                urls.insert(url);
            }
        }
        let (mut real, mut test, mut unreached) = ((0, 0), (0, 0), Vec::new());
        for url in urls.into_iter().take(MINTS) {
            let sum = if test_mint(&url) {
                &mut test
            } else {
                &mut real
            };
            match Box::pin(self.collect_everywhere(&url, &others, mine)).await {
                Ok((amount, left)) => {
                    sum.0 += amount;
                    sum.1 += left;
                }
                Err(_) => unreached.push(url),
            }
        }
        let test_only = real == (0, 0) && test != (0, 0);
        let (amount, left) = if test_only { test } else { real };
        Ok(Collected {
            amount,
            test_only,
            left,
            unreached,
            ..Default::default()
        })
    }
    /// What came from this mint, and what is still there because it could not be moved now.
    async fn collect_everywhere(
        &self,
        mint: &str,
        seeds: &[Zeroizing<[u8; 64]>],
        mine: bool,
    ) -> Result<(u64, u64)> {
        let (keysets, mut amount) = {
            let _guard = self.operation.lock().await;
            let wallet = self.mint_wallet(mint).await?;
            let keysets = wallet.keysets(KeysetLoadPolicy::Refresh).await?;
            let before = self.coins_at(mint).await?.0;
            let mut came = 0;
            if mine {
                Box::pin(self.catch_up(mint, &Count::Start)).await?;
                came = self.coins_at(mint).await?.0.saturating_sub(before);
                if came > 0 {
                    // From now on this mint is one of the wallet's own.
                    let store = &wallet.localstore;
                    store.add_mint(wallet.mint_url.clone(), None).await?;
                    self.service.load_mint_balance(mint).await?;
                }
            }
            (keysets, came)
        };
        let mut found: Proofs = Vec::new();
        for seed in seeds {
            for keyset in &keysets {
                let (mut from, mut unknown) = (0u32, 0);
                while unknown < UNKNOWN {
                    let to = from
                        .checked_add(AT_ONCE)
                        .context("Invalid wallet counter")?;
                    let signed = self
                        .signed_coins(mint, keyset.id, &keyset.keys, seed, from, to)
                        .await?;
                    from = to;
                    if signed.is_empty() {
                        unknown += AT_ONCE;
                        continue;
                    }
                    unknown = 0;
                    let signed: Vec<_> = signed.into_iter().map(|(proof, _)| proof).collect();
                    let wallet = self.mint_wallet(mint).await?;
                    found.extend(self.unspent(&wallet, &signed).await?);
                }
            }
        }
        let mut left = 0;
        for some in found.chunks(AT_ONCE as usize) {
            match self.collect_proofs(mint, some).await {
                Ok(came) => amount += came,
                // Another device of this person may have asked at the same moment. What it got is not left behind.
                Err(_) => {
                    let wallet = self.mint_wallet(mint).await?;
                    let still = self.unspent(&wallet, some).await;
                    left += still.map_or_else(|_| worth(some), |still| worth(&still));
                }
            }
        }
        Ok((amount, left))
    }
}

/// Where to look for money when nothing but the words is left.
pub fn mints_to_search() -> Vec<String> {
    match crate::escrow::local_test_mint() {
        Some(mint) => vec![mint],
        None => crate::mints::offered(),
    }
}
/// Whether this device's wallet comes back from the words.
pub fn wallet_is_from_words(words: &str, seed: &str, owner: &str, device: &str) -> Result<bool> {
    ensure!(!seed.is_empty(), "Invalid wallet recovery key");
    Ok(seed == wallet_seed(words, owner, device)?)
}
/// The key for a new wallet on this device. Where the profile was made, its own key is the device's too.
pub fn wallet_seed(words: &str, owner: &str, device: &str) -> Result<String> {
    if owner == device {
        recovery::first_wallet_seed(words)
    } else {
        recovery::device_wallet_seed(words, device)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Wallet, generate_seed};
    use super::*;
    use nostr::Keys;

    async fn open(folder: &std::path::Path, seed: &str, mint: &str) -> Wallet {
        let mut wallet = Wallet::open(folder, seed).await.unwrap();
        wallet.developer_mint = Some(mint.into());
        wallet
    }
    async fn holds(wallet: &Wallet) -> u64 {
        wallet.snapshot(false).await.unwrap().test_sats
    }
    async fn add(wallet: &Wallet, mint: &str, sats: u64) {
        let before = holds(wallet).await;
        wallet.top_up(mint, sats).await.unwrap();
        for _ in 0..120 {
            if wallet.snapshot(true).await.unwrap().test_sats >= before + sats {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        panic!("{sats} sats never arrived");
    }

    #[test]
    fn the_device_that_made_the_words_keeps_the_first_wallet() {
        let words = recovery::generate().unwrap();
        let owner = Keys::generate().public_key().to_hex();
        let phone = Keys::generate().public_key().to_hex();
        let first = wallet_seed(&words, &owner, &owner).unwrap();
        assert_eq!(first, recovery::first_wallet_seed(&words).unwrap());
        assert_ne!(first, wallet_seed(&words, &owner, &phone).unwrap());
        assert!(wallet_is_from_words(&words, &first, &owner, &owner).unwrap());
        assert!(!wallet_is_from_words(&words, &generate_seed(), &owner, &owner).unwrap());
    }

    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn two_devices_asking_at_once_leave_nothing_behind() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let words = recovery::generate().unwrap();
        let [owner, phone, tablet] = [(); 3].map(|()| Keys::generate().public_key().to_hex());
        let folders = [(); 3].map(|()| tempfile::tempdir().unwrap());
        let seed = |device: &str| wallet_seed(&words, &owner, device).unwrap();
        let lost = open(folders[0].path(), &seed(&owner), &mint).await;
        add(&lost, &mint, 64).await;
        drop(lost);
        let one = open(folders[1].path(), &seed(&phone), &mint).await;
        let two = open(folders[2].path(), &seed(&tablet), &mint).await;
        let (devices, mints) = ([owner.clone()], [mint.clone()]);
        let (a, b) = tokio::join!(
            one.collect_from_words(&words, &devices, &mints),
            two.collect_from_words(&words, &devices, &mints)
        );
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_eq!((a.left, b.left), (0, 0), "{a:?} {b:?}");
        assert_eq!(holds(&one).await + holds(&two).await, a.amount + b.amount);
        assert!(a.amount + b.amount > 55, "{a:?} {b:?}");
    }

    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL and MARKET_ESCROW_TEST_MINT, one owned fresh loopback CDK test mint"]
    async fn the_words_alone_bring_back_the_money_of_every_lost_device() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let words = recovery::generate().unwrap();
        let [owner, tablet, phone] = [(); 3].map(|()| Keys::generate().public_key().to_hex());
        let folders = [(); 4].map(|()| tempfile::tempdir().unwrap());
        let seed = |device: &str| wallet_seed(&words, &owner, device).unwrap();
        let first = open(folders[0].path(), &seed(&owner), &mint).await;
        let second = open(folders[1].path(), &seed(&tablet), &mint).await;
        add(&first, &mint, 60).await;
        add(&second, &mint, 21).await;
        // A payment is open on the screen, with its fee already reviewed.
        let review = first.preview_send(&mint, 5, "open").await.unwrap();
        // Something was paid, and somebody collected it.
        let paid = first.send(&mint, 10).await.unwrap().token;
        let shop = open(folders[2].path(), &generate_seed(), &mint).await;
        shop.receive(&paid, &mint).await.unwrap();
        let expected = holds(&first).await + holds(&second).await;
        drop((first, second));

        // The new phone has nothing but the words, and the device list that everybody can see.
        let new = open(folders[3].path(), &seed(&phone), &mint).await;
        let devices = [owner.clone(), tablet.clone(), phone.clone()];
        let gone = "http://127.0.0.1:9".to_owned();
        let came = new
            .collect_from_words(&words.to_uppercase(), &devices, std::slice::from_ref(&mint))
            .await
            .unwrap();
        assert!(came.test_only && came.left == 0 && came.unreached.is_empty());
        assert!(
            came.amount > 0 && came.amount <= expected,
            "{came:?} of {expected}"
        );
        assert_eq!(holds(&new).await, came.amount);
        // The old device never made a backup. Looking is enough to see that its money moved, and no code is made of it.
        let old = open(folders[0].path(), &seed(&owner), &mint).await;
        assert!(holds(&old).await > 0);
        let most = review.fee_sat + 10;
        let refused = old.send_reviewed(&mint, 5, most, "open").await;
        let refused = format!("{:#}", refused.err().expect("a code of moved coins"));
        assert!(refused.contains("used on another device"), "{refused}");
        assert_eq!(holds(&old).await, 0, "what is left shows at once");
        assert!(old.send(&mint, 5).await.is_err());
        let seen = old.snapshot(true).await.unwrap();
        assert_eq!(seen.test_sats, 0);
        assert!(seen.activity.iter().any(|row| row.kind == "used_elsewhere"));
        drop(old);
        // Nothing is left behind, and the phone goes on paying with what came.
        let again = new
            .collect_from_words(&words, &devices, std::slice::from_ref(&mint))
            .await
            .unwrap();
        assert_eq!((again.amount, again.left), (0, 0));
        assert_eq!(holds(&new).await, came.amount);
        let code = new.send(&mint, 5).await.unwrap().token;
        assert_eq!(shop.receive(&code, &mint).await.unwrap().amount, 5);

        // The same phone after its storage was cleared counts from the start, and finds its own money.
        let left = holds(&new).await;
        drop(new);
        let folder = tempfile::tempdir().unwrap();
        let mut again = open(folder.path(), &seed(&phone), &mint).await;
        let own = again
            .collect_from_words(&words, &devices, std::slice::from_ref(&mint))
            .await
            .unwrap();
        assert_eq!((own.amount, holds(&again).await), (left, left));
        // A mint that does not answer is named, so nobody believes that there was nothing.
        again.developer_mint = Some(gone.clone());
        let silent = again
            .collect_from_words(&words, &devices, std::slice::from_ref(&gone))
            .await
            .unwrap();
        assert!(
            silent.amount == 0 && silent.unreached.contains(&gone),
            "{silent:?}"
        );
    }
}
