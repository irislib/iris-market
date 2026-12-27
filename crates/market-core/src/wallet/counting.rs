//! A wallet makes the secrets of its coins from its key and a count, and a mint signs each of them only once. A
//! restored backup, or a copy of the wallet that is still used elsewhere, is behind with its count: whatever it asks
//! for next was signed before, and new money would be mistaken for old coins that are long gone. So the count is
//! moved past everything the mint has signed, and coins the backup did not know yet are picked up on the way.
use super::{Wallet, escrow::locking, test_mint};
use anyhow::{Context, Result, ensure};
use cashu::{
    BlindedMessage, CurrencyUnit, Id, Keys, MintQuoteState, PreMintSecrets, Proof, RestoreRequest,
    RestoreResponse, State, dhke::construct_proofs,
};
use cdk::{
    cdk_database::WalletDatabase,
    wallet::types::{
        IssueSagaState, KeysetLoadPolicy, MintOperationData, MintQuote, OperationData, ProofInfo,
        WalletSagaState,
    },
};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

/// So many secrets are asked for at once, and a count ends where the mint knows none of so many in a row.
pub(super) const AT_ONCE: u32 = 100;
pub(super) const UNKNOWN: u32 = 300;
/// One short look at whether the count is behind.
const LOOK: u32 = 25;

/// Where to look for coins this mint has signed.
pub(super) enum Count<'a> {
    /// From here on: what a restored wallet doesn't know yet.
    Here,
    /// Since a payment that was cut off, up to here.
    Noted(&'a BTreeMap<String, u32>),
    /// All of them: money that got lost to a wrong count comes back too.
    Start,
}

/// What checking a restored wallet changed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Checked {
    /// Money in the backup that had been used since.
    pub gone: u64,
    /// Money that came after the backup was saved.
    pub found: u64,
    pub test_only: bool,
}

impl Wallet {
    /// The check that a restored wallet needs once, before it is used.
    pub(super) async fn check_restored(&self) -> Result<Option<Checked>> {
        if !self.service.restored_review_required() {
            return Ok(None);
        }
        self.note_copy().await?;
        let before = self.sats().await?;
        self.count_on().await?;
        // Whatever was under way when the backup was made is finished first. The review looks at its coins too.
        self.ask_again().await?;
        self.service.recover_startup_state().await;
        let all = self.sats().await?;
        self.service.review_restored_wallet().await?;
        let after = self.sats().await?;
        // Test money is only worth a word when there is nothing else.
        let kind = usize::from(before.0 == 0 && all.0 == 0);
        let of = |sats: (u64, u64)| [sats.0, sats.1][kind];
        Ok(Some(Checked {
            gone: of(all).saturating_sub(of(after)),
            found: of(all).saturating_sub(of(before)),
            test_only: kind == 1,
        }))
    }
    /// Real and test money that can be spent.
    async fn sats(&self) -> Result<(u64, u64)> {
        let overview = self.service.load_wallet_overview(false).await?;
        let sats = overview.entries.iter().filter(|entry| entry.unit == "sat");
        let (test, real): (Vec<_>, Vec<_>) = sats.partition(|entry| test_mint(&entry.mint_url));
        let sum =
            |some: Vec<&cashu_service::CashuWalletEntry>| some.iter().map(|e| e.balance).sum();
        Ok((sum(real), sum(test)))
    }
    /// Catches up with every mint after a restore. Coins the backup did not have are added, and stay when a later
    /// mint does not answer.
    pub(super) async fn count_on(&self) -> Result<()> {
        for mint in self.known_mints().await? {
            if let Err(error) = self.catch_up(&mint, &Count::Here).await {
                // Without money there, a mint that is gone for good must not lock the others up.
                if self.spendable(&mint).await.unwrap_or(1) > 0 {
                    return Err(error);
                }
            }
        }
        Ok(())
    }
    /// Invoices that were paid, and whose money has not come from the mint yet.
    pub(super) async fn paid_only(&self) -> Result<HashSet<String>> {
        let quotes = self.escrow_db().await?.get_mint_quotes().await?;
        let paid = |quote: &MintQuote| {
            quote.state == MintQuoteState::Paid && u64::from(quote.amount_issued) == 0
        };
        Ok(quotes
            .into_iter()
            .filter(paid)
            .map(|quote| quote.id)
            .collect())
    }
    /// Mints are asked for waiting money at the next refresh, however long the pause was going to be.
    async fn ask_again(&self) -> Result<()> {
        let db = self.escrow_db().await?;
        Ok(db.kv_remove("nvpn_wallet", "", "mint_polls").await?)
    }
    /// One look at each mint per opened wallet, and another while paid money does not come. A copy that is still in
    /// use elsewhere, or a backup restored by an earlier version of this app, left the count behind.
    pub(super) async fn keep_count(&self) {
        let mints = self.known_mints().await.unwrap_or_default();
        super::run_bounded(mints, 4, |mint| async move {
            let looked = self.counted.lock().await.contains(&mint);
            if looked
                && self
                    .asked_for(&mint)
                    .await
                    .is_ok_and(|asked| asked.is_empty())
            {
                return;
            }
            let looked = self.repair(&mint).await;
            // The next refresh looks again when the mint did not answer.
            if looked.is_ok() {
                self.counted.lock().await.insert(mint);
            }
        })
        .await;
    }
    pub(super) async fn repair(&self, mint: &str) -> Result<()> {
        let stuck = self.stuck_requests(mint).await?;
        if stuck.is_empty() && !self.is_behind(mint).await? {
            return Ok(());
        }
        self.catch_up(mint, &Count::Start).await?;
        // Old coins that were taken for new money are not worth anything.
        self.drop_spent(mint).await?;
        let wallet = self.mint_wallet(mint).await?;
        for request in stuck {
            wallet.localstore.delete_saga(&request).await?;
            wallet.localstore.release_mint_quote(&request).await?;
        }
        self.ask_again().await
    }
    /// Requests for paid money that name coins the mint has signed for something else. They can never succeed, and
    /// the payment is still there to be collected with other coins.
    async fn stuck_requests(&self, mint: &str) -> Result<Vec<uuid::Uuid>> {
        let mut stuck = Vec::new();
        for (id, data) in self.asked_for(mint).await? {
            let outputs = data.blinded_messages.clone().unwrap_or_default();
            if self.signed(mint, outputs).await?.signatures.is_empty() {
                continue;
            }
            let client = self.escrow_client(mint);
            let mut collected = false;
            for quote in data.quote_ids() {
                let url = format!("{mint}/v1/mint/quote/bolt11/{quote}");
                let quote: serde_json::Value = super::escrow::fetch(client.get(url)).await?;
                collected |= quote["state"] != "PAID";
            }
            if !collected {
                stuck.push(id);
            }
        }
        Ok(stuck)
    }
    /// Requests for paid money that this mint has not answered, as far as this device knows.
    async fn asked_for(&self, mint: &str) -> Result<Vec<(uuid::Uuid, MintOperationData)>> {
        let open = self.escrow_db().await?.get_incomplete_sagas().await?;
        let asked = open.into_iter().filter_map(|saga| {
            let here = saga.mint_url.to_string() == mint && saga.unit == CurrencyUnit::Sat;
            match (saga.state, saga.data) {
                (
                    WalletSagaState::Issue(IssueSagaState::MintRequested),
                    OperationData::Mint(data),
                ) if here
                    && data
                        .blinded_messages
                        .as_ref()
                        .is_some_and(|o| !o.is_empty()) =>
                {
                    Some((saga.id, data))
                }
                _ => None,
            }
        });
        Ok(asked.collect())
    }
    pub(super) async fn known_mints(&self) -> Result<Vec<String>> {
        let mints = self.escrow_db().await?.get_mints().await?;
        let mut mints: Vec<_> = mints.into_keys().map(|mint| mint.to_string()).collect();
        mints.sort();
        Ok(mints)
    }
    async fn is_behind(&self, mint: &str) -> Result<bool> {
        let wallet = self.mint_wallet(mint).await?;
        for keyset in wallet.keysets(KeysetLoadPolicy::default()).await? {
            if keyset.active != Some(true) {
                continue;
            }
            let next = wallet
                .localstore
                .increment_keyset_counter(&keyset.id, 0)
                .await?;
            let asked = PreMintSecrets::restore_batch(
                keyset.id,
                &self.seed,
                next,
                next.saturating_add(LOOK),
            )?;
            let answer = self.signed(mint, asked.blinded_messages()).await?;
            if !answer.signatures.is_empty() {
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub(super) async fn signed(
        &self,
        mint: &str,
        outputs: Vec<BlindedMessage>,
    ) -> Result<RestoreResponse> {
        let request = RestoreRequest { outputs };
        let client = self.escrow_client(mint);
        let found: RestoreResponse =
            super::escrow::fetch(client.post(format!("{mint}/v1/restore")).json(&request)).await?;
        ensure!(
            found.outputs.len() == found.signatures.len(),
            "The mint gave an incomplete answer"
        );
        Ok(found)
    }
    /// The coins among these that the mint has signed at some time, used or not.
    pub(super) async fn signed_coins(
        &self,
        mint: &str,
        keyset: Id,
        keys: &Keys,
        seed: &[u8; 64],
        from: u32,
        to: u32,
    ) -> Result<Vec<(Proof, u32)>> {
        let asked = PreMintSecrets::restore_batch(keyset, seed, from, to)?;
        let answer = self.signed(mint, asked.blinded_messages()).await?;
        let mut signatures: HashMap<_, _> = answer
            .outputs
            .iter()
            .map(|output| output.blinded_secret)
            .zip(answer.signatures)
            .collect();
        let (mut signed, mut rs, mut secrets, mut indexes) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        for made in asked.iter() {
            let Some(signature) = signatures.remove(&made.blinded_message.blinded_secret) else {
                continue;
            };
            indexes.push(made.derivation_index.context("Invalid wallet counter")?);
            signed.push(signature);
            rs.push(made.r.clone());
            secrets.push(made.secret.clone());
        }
        ensure!(signatures.is_empty(), "The mint answered for other coins");
        let proofs = construct_proofs(signed, rs, secrets, keys)?;
        Ok(proofs.into_iter().zip(indexes).collect())
    }
    /// Moves the count past everything this mint has signed, and adds unused money that turns up.
    pub(super) async fn catch_up(&self, mint: &str, since: &Count<'_>) -> Result<()> {
        let wallet = self.mint_wallet(mint).await?;
        let mut known: HashSet<_> = wallet
            .localstore
            .get_proofs(
                Some(wallet.mint_url.clone()),
                Some(CurrencyUnit::Sat),
                None,
                None,
            )
            .await?
            .into_iter()
            .map(|info| info.y)
            .collect();
        // Coins that a payment asked for come from keysets this wallet knows already.
        let policy = match since {
            Count::Noted(_) => KeysetLoadPolicy::default(),
            _ => KeysetLoadPolicy::Refresh,
        };
        for keyset in wallet.keysets(policy).await? {
            let count = wallet
                .localstore
                .increment_keyset_counter(&keyset.id, 0)
                .await?;
            let first = match since {
                Count::Here => count,
                Count::Start => 0,
                Count::Noted(counts) => counts.get(&keyset.id.to_string()).copied().unwrap_or(0),
            };
            // A payment that was cut off had counted its coins already, so nothing is beyond.
            let beyond = !matches!(since, Count::Noted(_));
            let (mut from, mut next, mut unknown) = (first, count, 0);
            while beyond && unknown < UNKNOWN || from < count {
                let to = from
                    .checked_add(AT_ONCE)
                    .context("Invalid wallet counter")?;
                let to = if beyond { to } else { to.min(count) };
                let signed = self
                    .signed_coins(mint, keyset.id, &keyset.keys, &self.seed, from, to)
                    .await?;
                from = to;
                if signed.is_empty() {
                    unknown += AT_ONCE;
                    continue;
                }
                unknown = 0;
                let mut coins = HashMap::new();
                for (proof, index) in signed {
                    next = next.max(index + 1);
                    // What this wallet has set aside or sent stays as it is.
                    if known.insert(proof.y()?) {
                        coins.insert(proof.y()?, (proof, index));
                    }
                }
                if coins.is_empty() {
                    continue;
                }
                let ys: Vec<_> = coins.keys().copied().collect();
                let states = locking::states(mint, self.escrow_client(mint), &ys).await?;
                let mut kept = Vec::new();
                for (y, (proof, index)) in coins {
                    let state = states[&y];
                    if state != State::Spent {
                        let mint = wallet.mint_url.clone();
                        kept.push(
                            ProofInfo::new(proof, mint, state, CurrencyUnit::Sat)?
                                .with_derivation_index(index),
                        );
                    }
                }
                wallet.localstore.update_proofs(kept, Vec::new()).await?;
            }
            // Last, so a check that was cut off starts over.
            if next > count {
                wallet
                    .localstore
                    .increment_keyset_counter(&keyset.id, next - count)
                    .await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Wallet, generate_seed, native_backup_seed, restore_native_backup};

    const OWNER: &str = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    const PASSWORD: &str = "a private restore testing password";

    async fn open(folder: &std::path::Path, seed: &str, mint: &str) -> Wallet {
        let mut wallet = Wallet::open(folder, seed).await.unwrap();
        wallet.developer_mint = Some(mint.into());
        wallet
    }
    async fn holds(wallet: &Wallet) -> u64 {
        wallet.snapshot(false).await.unwrap().test_sats
    }
    /// The money of a paid invoice, once it is here.
    async fn add(wallet: &Wallet, mint: &str, sats: u64) {
        let before = holds(wallet).await;
        wallet.top_up(mint, sats).await.unwrap();
        for _ in 0..120 {
            // Looking for it can turn up what another copy left over as well.
            if wallet.snapshot(true).await.unwrap().test_sats >= before + sats {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        panic!(
            "{sats} sats never arrived: {before} -> {}",
            holds(wallet).await
        );
    }
    /// The person who sends one would believe that they paid.
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL and MARKET_ESCROW_TEST_MINT, one owned fresh loopback CDK test mint"]
    async fn a_code_that_was_used_is_not_sent_in_a_message() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (mine, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let wallet = open(mine.path(), &generate_seed(), &mint).await;
        let friend = open(other.path(), &generate_seed(), &mint).await;
        add(&wallet, &mint, 100).await;
        let used = wallet.send(&mint, 8).await.unwrap().token;
        friend.receive(&used, &mint).await.unwrap();
        let fresh = wallet.send(&mint, 8).await.unwrap().token;
        tokio::task::spawn_blocking(move || {
            let dir = tempfile::tempdir().unwrap();
            crate::store::Store::open(&dir.path().join("market.sqlite"))
                .unwrap()
                .save_settings(&crate::model::Settings {
                    relays: vec![],
                    ..Default::default()
                })
                .unwrap();
            let secret = nostr::Keys::generate().secret_key().to_secret_hex();
            let app = crate::Market::open(dir.path(), &secret, false).unwrap();
            let peer = nostr::Keys::generate().public_key().to_hex();
            let contact = serde_json::json!({"type":"contact","author":peer});
            app.command(&contact.to_string()).unwrap();
            let send = |text: &str| {
                app.command(
                    &serde_json::json!({"type":"send_message","peer_id":peer,"text":text})
                        .to_string(),
                )
            };
            let refused = send(&format!("For the lamp {used}")).unwrap_err();
            assert!(refused.to_string().contains("already used"), "{refused:#}");
            assert!(!app.snapshot().unwrap().contains("For the lamp"));
            assert!(send(&fresh).unwrap().contains(&fresh));
            app.shutdown();
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn money_added_after_restoring_an_older_backup_arrives() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let seed = generate_seed();
        let original = open(first.path(), &seed, &mint).await;
        add(&original, &mint, 400).await;
        let backup = original.export_backup(OWNER, PASSWORD).await.unwrap();
        // Life goes on after the backup: more money, and some of it is spent.
        add(&original, &mint, 317).await;
        let other = tempfile::tempdir().unwrap();
        let friend = open(other.path(), &generate_seed(), &mint).await;
        let sent = original.send(&mint, 500).await.unwrap();
        friend.receive(&sent.token, &mint).await.unwrap();
        let left = holds(&original).await;
        assert!(left > 0 && left < 217, "{left}");
        drop(original);

        let seed = native_backup_seed(&backup, PASSWORD, OWNER).unwrap();
        restore_native_backup(second.path(), OWNER, &backup, PASSWORD, &seed).unwrap();
        let restored = open(second.path(), &seed, &mint).await;
        assert_eq!(holds(&restored).await, 400);
        let checked = restored.snapshot(true).await.unwrap();
        assert!(!checked.review_required);
        assert_eq!(checked.test_sats, left);
        let seen = checked.checked.unwrap();
        assert!(seen.test_only && seen.gone > 0 && seen.found > 0);
        assert_eq!(400 - seen.gone + seen.found, left);
        add(&restored, &mint, 317).await;
        let code = friend.send(&mint, 100).await.unwrap();
        let got = restored.receive(&code.token, &mint).await.unwrap().amount;
        assert_eq!(holds(&restored).await, left + 317 + got);
        // And all of it can be spent.
        let sent = restored.send(&mint, left + 317).await.unwrap();
        assert!(friend.receive(&sent.token, &mint).await.unwrap().amount > 300);
    }
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn a_payment_never_gets_stuck_after_another_copy_used_the_money() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let seed = generate_seed();
        let one = open(first.path(), &seed, &mint).await;
        add(&one, &mint, 64).await;
        let backup = one.export_backup(OWNER, PASSWORD).await.unwrap();
        restore_native_backup(second.path(), OWNER, &backup, PASSWORD, &seed).unwrap();
        let copy = open(second.path(), &seed, &mint).await;
        copy.snapshot(true).await.unwrap();
        one.snapshot(true).await.unwrap();
        let all = holds(&copy).await;
        let other = tempfile::tempdir().unwrap();
        let friend = open(other.path(), &generate_seed(), &mint).await;
        let sent = copy.send(&mint, all - 12).await.unwrap();
        friend.receive(&sent.token, &mint).await.unwrap();
        // Opening the wallet is enough to see what is left, before anybody presses Pay.
        let left = one.snapshot(true).await.unwrap().activity;
        assert!(left.iter().any(|row| row.kind == "used_elsewhere"));
        assert!(holds(&one).await <= 12);
        // It says how much to add.
        let short = one.preview_send(&mint, 24, "order").await.unwrap_err();
        let text = format!("{short:#}");
        assert!(
            text.contains("Add ") && text.contains("used on another device"),
            "{text}"
        );
        assert!(holds(&one).await <= 12);
        let rows = one.snapshot(false).await.unwrap().activity;
        let used: Vec<_> = rows.iter().filter(|r| r.kind == "used_elsewhere").collect();
        assert_eq!(used.len(), 1);
        assert_eq!(used[0].amount, all - holds(&one).await);
        let short = one.send_reviewed(&mint, 24, 3, "order").await;
        let short = short.err().unwrap();
        assert!(format!("{short:#}").contains("Add "), "{short:#}");
        add(&one, &mint, 64).await;
        let review = one.preview_send(&mint, 24, "order").await.unwrap();
        let sent = one
            .send_reviewed(&mint, 24, review.fee_sat, "order")
            .await
            .unwrap();
        // Real money, and what is left can be spent as well.
        assert!(friend.receive(&sent.token, &mint).await.unwrap().amount > 20);
        let rest = one.send(&mint, holds(&one).await - 8).await.unwrap();
        assert!(friend.receive(&rest.token, &mint).await.unwrap().amount > 20);
    }
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn a_payment_taken_back_in_the_wallet_can_be_paid_again() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let one = open(first.path(), &generate_seed(), &mint).await;
        let friend = open(second.path(), &generate_seed(), &mint).await;
        add(&one, &mint, 128).await;
        // The app was closed before the code went out, and its owner took the money back.
        let review = one.preview_send(&mint, 24, "order").await.unwrap();
        let pay = |fee| one.send_reviewed(&mint, 24, fee, "order");
        let cut = pay(review.fee_sat).await.unwrap();
        assert_eq!(pay(review.fee_sat).await.unwrap().token, cut.token);
        assert!(one.reclaim(&mint, &cut.operation_id).await.unwrap() > 20);
        let review = one.preview_send(&mint, 24, "order").await.unwrap();
        assert!(!review.existing);
        let paid = pay(review.fee_sat).await.unwrap();
        assert_ne!(paid.token, cut.token);
        assert_eq!(pay(review.fee_sat).await.unwrap().token, paid.token);
        assert!(friend.receive(&cut.token, &mint).await.is_err());
        assert!(friend.receive(&paid.token, &mint).await.unwrap().amount > 20);
    }
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn a_code_is_collected_at_the_first_try_after_another_copy_was_used() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let seed = generate_seed();
        let one = open(first.path(), &seed, &mint).await;
        add(&one, &mint, 64).await;
        let backup = one.export_backup(OWNER, PASSWORD).await.unwrap();
        restore_native_backup(second.path(), OWNER, &backup, PASSWORD, &seed).unwrap();
        let copy = open(second.path(), &seed, &mint).await;
        copy.snapshot(true).await.unwrap();
        // The first one looks at its count once, and does not see what the copy does later.
        one.snapshot(true).await.unwrap();
        let other = tempfile::tempdir().unwrap();
        let friend = open(other.path(), &generate_seed(), &mint).await;
        add(&friend, &mint, 900).await;
        for _ in 0..3 {
            let code = friend.send(&mint, 60).await.unwrap();
            copy.receive(&code.token, &mint).await.unwrap();
        }
        let code = friend.send(&mint, 100).await.unwrap();
        let got = one.receive(&code.token, &mint).await.unwrap().amount;
        assert!(got > 50 && got <= 100);
        // Nothing the copy has is counted twice, and all of it can be spent.
        let holds = holds(&one).await;
        let sent = one.send(&mint, holds - 30).await.unwrap();
        assert!(friend.receive(&sent.token, &mint).await.unwrap().amount > 0);
    }
    /// Earlier versions checked only the coins they knew, and left the count where the backup had it.
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn money_that_an_earlier_version_lost_to_the_count_comes_back() {
        let mint = std::env::var("MARKET_TEST_MINT_URL").unwrap();
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let seed = generate_seed();
        let original = open(first.path(), &seed, &mint).await;
        add(&original, &mint, 400).await;
        let backup = original.export_backup(OWNER, PASSWORD).await.unwrap();
        add(&original, &mint, 317).await;
        let other = tempfile::tempdir().unwrap();
        let friend = open(other.path(), &generate_seed(), &mint).await;
        let sent = original.send(&mint, 500).await.unwrap();
        friend.receive(&sent.token, &mint).await.unwrap();
        let left = holds(&original).await;
        drop(original);

        restore_native_backup(second.path(), OWNER, &backup, PASSWORD, &seed).unwrap();
        let restored = open(second.path(), &seed, &mint).await;
        restored.service.review_restored_wallet().await.unwrap();
        // One of these looks like the money that came before.
        for sats in [317, 250] {
            restored.top_up(&mint, sats).await.unwrap();
            for _ in 0..25 {
                restored.service.recover_startup_state().await;
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            }
        }
        drop(restored);

        let updated = open(second.path(), &seed, &mint).await;
        for _ in 0..60 {
            if updated.snapshot(true).await.unwrap().test_sats == left + 317 + 250 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        assert_eq!(holds(&updated).await, left + 317 + 250);
        let sent = updated.send(&mint, 500).await.unwrap();
        assert!(friend.receive(&sent.token, &mint).await.unwrap().amount > 400);
    }
}
