//! The wallet library makes ordinary payment codes, and forgets what it asked the mint for when the answer gets
//! lost: the coins it used are gone, nobody looks for the new ones, and the same order can't be paid again. New
//! coins are numbered, so the count from before a payment is enough to find them, however it was cut off.
use super::{Activity, Wallet, counting::Count, escrow::locking, signed_before};
use anyhow::{Context, Result, ensure};
use cashu::{Proof, State, nuts::nut00::ProofsMethods};
use cashu_service::CashuSentPayment;
use cdk::{
    cdk_database::WalletDatabase,
    wallet::types::{KeysetLoadPolicy, SendSagaState, WalletSagaState},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, future::Future};

/// Where the library keeps its named payments. It never clears them out, and stops at 512.
const PLANS: (&str, &str, &str) = ("iris_wallet", "reviewed_send", "v1");
const MANY: usize = 400;
const KEEP: usize = 200;
pub(super) const APP: &str = "iris_market";
const COUNTS: &str = "sending";
const COPIES: (&str, &str) = ("copies", "saved");
const USED: (&str, &str) = ("copies", "used");
const REMEMBERED: usize = 50;
/// So long a payment that lacks money says that some of it was used elsewhere.
const LATELY: u64 = 24 * 60 * 60;
const AT_ONCE: usize = 100;
pub(super) const MOVED: &str =
    "This wallet’s money was used on another device, so this payment didn’t go out.";

/// A request may still be on its way to the mint for so long after this device gave up on it.
const ON_ITS_WAY: u64 = 60;

/// Payments that made room for another try, because the mint held on to their coins.
const ASIDE: &str = "aside:";

/// So often is enough to ask about it until then.
const ONCE_IN: u64 = 10;

/// What became of a payment that nobody was given.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state", content = "amount")]
pub enum BroughtBack {
    /// It never left this wallet, or came back before.
    Here,
    /// So much came back, after fees.
    Came(u64),
    /// The mint holds on to it. It comes back once the mint lets go.
    Held,
}

/// How far each keyset had counted before something that was cut off.
#[derive(Serialize, Deserialize)]
struct Note {
    at: u64,
    #[serde(default)]
    looked: u64,
    counts: BTreeMap<String, u32>,
}
/// Money that another copy of this wallet had used when this one looked.
#[derive(Serialize, Deserialize)]
struct Used {
    mint: String,
    amount: u64,
    at: u64,
}
/// A named payment that has no code yet.
struct Open {
    name: String,
    operation: uuid::Uuid,
    coins: Vec<Proof>,
}
impl Open {
    fn aside(&self) -> bool {
        self.name.starts_with(ASIDE)
    }
}

pub(super) fn key(mint: &str) -> String {
    format!("{:x}", Sha256::digest(mint))
}

impl Wallet {
    /// Pays once under a name. When it was cut off before, that is cleared up first.
    pub(super) async fn pay(
        &self,
        mint: &str,
        amount: u64,
        max_fee: u64,
        name: &str,
    ) -> Result<CashuSentPayment> {
        self.make_room().await?;
        self.start_over(name).await?;
        let service = &self.service;
        let pay = || service.send_payment_token_reviewed(mint, amount, max_fee, name);
        self.pay_with(mint, amount, pay).await
    }
    /// A code that carries the fee for collecting it as well, so that the whole amount arrives.
    pub(super) async fn pay_whole(&self, mint: &str, amount: u64) -> Result<CashuSentPayment> {
        let pay = || self.service.send_payment_token(mint, amount);
        self.pay_with(mint, amount, pay).await
    }
    async fn pay_with<F>(
        &self,
        mint: &str,
        amount: u64,
        work: impl Fn() -> F,
    ) -> Result<CashuSentPayment>
    where
        F: Future<Output = Result<CashuSentPayment>>,
    {
        self.settle(mint, false).await?;
        let pay = || self.counted_on(mint, work());
        let error = match pay().await {
            Err(error) => error,
            paid => return paid,
        };
        // Without a word from the mint nobody knows yet. Whoever presses again gets here once more.
        if self.settle(mint, true).await.is_err() {
            return Err(error);
        }
        if signed_before(&error) {
            self.repair(mint).await?;
        }
        match pay().await {
            Err(error) => Err(self.explain_shortfall(mint, amount, error).await),
            paid => paid,
        }
    }

    /// Money that was taken back before its code reached anybody still has to be paid, under the same name.
    pub(super) async fn start_over(&self, name: &str) -> Result<()> {
        let mut plans = self.plans().await?;
        let Some(operation) = plans
            .get(name)
            .and_then(|plan| plan["operation_id"].as_str())
        else {
            return Ok(());
        };
        let back = self.returned(operation).await?.is_some()
            || (self.service.load_wallet_activity().await?.iter()).any(|entry| {
                entry.operation_id.as_deref() == Some(operation)
                    && entry.status == cashu_service::CashuWalletActivityStatus::Reclaimed
            });
        if back {
            plans.remove(name);
            self.save_plans(&plans).await?;
        }
        Ok(())
    }

    /// Whether a payment was started under this name, so that there is something to finish or to bring back.
    pub async fn is_unsent(&self, name: &str) -> Result<bool> {
        let _guard = self.operation.lock().await;
        self.start_over(name).await?;
        Ok(self.plans().await?.contains_key(name))
    }

    /// Brings back a payment that was made here and never handed to anybody.
    pub async fn bring_back(&self, name: &str) -> Result<BroughtBack> {
        let guard = self.operation.lock().await;
        self.start_over(name).await?;
        let Some(plan) = self.plans().await?.get(name).cloned() else {
            return Ok(BroughtBack::Here);
        };
        let text = |key: &str| plan[key].as_str().unwrap_or_default().to_owned();
        let (mint, mut operation) = (text("mint_url"), text("operation_id"));
        if plan["reclaiming"] != true {
            if plan["token"].is_null() {
                self.settle(&mint, true).await?;
                let plans = self.plans().await?;
                if !plans.contains_key(name) {
                    let held = plans.contains_key(&format!("{ASIDE}{operation}"));
                    return Ok(if held {
                        BroughtBack::Held
                    } else {
                        BroughtBack::Here
                    });
                }
                if self.let_go(&mint, name).await? {
                    return Ok(BroughtBack::Here);
                }
            }
            // Its code is made already, and is handed out when it is asked for again.
            let number = |key: &str| plan[key].as_u64().unwrap_or_default();
            let (amount, fee) = (number("amount_sat"), number("fee_sat"));
            let made = (self.service).send_payment_token_reviewed(&mint, amount, fee, name);
            operation = made.await?.operation_id;
        }
        drop(guard);
        let came = self.reclaim(&mint, &operation).await?;
        ensure!(came > 0, "This money was already spent");
        Ok(BroughtBack::Came(came))
    }
    /// Forgets a payment whose coins never left. False when a code was made for it.
    async fn let_go(&self, mint: &str, name: &str) -> Result<bool> {
        let open = self.open_plans(mint).await?;
        let Some(plan) = open.into_iter().find(|plan| plan.name == name) else {
            return Ok(false);
        };
        let store = &self.mint_wallet(mint).await?.localstore;
        let reserved = WalletSagaState::Send(SendSagaState::ProofsReserved);
        let saga = store.get_saga(&plan.operation).await?;
        if saga.is_some_and(|saga| saga.state != reserved) {
            return Ok(false);
        }
        store.release_proofs(&plan.operation).await?;
        store.delete_saga(&plan.operation).await?;
        let mut plans = self.plans().await?;
        plans.remove(name);
        self.save_plans(&plans).await?;
        Ok(true)
    }

    /// Runs something that asks the mint for new coins, so that they are found again when its answer gets lost.
    pub(super) async fn counted_on<T>(
        &self,
        mint: &str,
        work: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        let mine = self.note_counts(mint).await?;
        let done = work.await;
        if done.is_ok() && mine {
            // A note that stays only means one more look.
            let _ = self.forget_counts(mint).await;
        }
        done
    }

    /// False when an older note covers this as well.
    async fn note_counts(&self, mint: &str) -> Result<bool> {
        if self.noted(mint).await?.is_some() {
            return Ok(false);
        }
        let note = Note {
            at: crate::listing::now(),
            looked: 0,
            counts: self.counts(mint).await?,
        };
        self.save_note(mint, &note).await?;
        Ok(true)
    }
    pub(super) async fn counts(&self, mint: &str) -> Result<BTreeMap<String, u32>> {
        let wallet = self.mint_wallet(mint).await?;
        let mut counts = BTreeMap::new();
        for keyset in wallet.keysets(KeysetLoadPolicy::default()).await? {
            let count = wallet
                .localstore
                .increment_keyset_counter(&keyset.id, 0)
                .await?;
            counts.insert(keyset.id.to_string(), count);
        }
        Ok(counts)
    }
    async fn save_note(&self, mint: &str, note: &Note) -> Result<()> {
        let (db, bytes) = (self.escrow_db().await?, serde_json::to_vec(note)?);
        Ok(db.kv_write(APP, COUNTS, &key(mint), &bytes).await?)
    }
    async fn noted(&self, mint: &str) -> Result<Option<Note>> {
        let db = self.escrow_db().await?;
        let noted = db.kv_read(APP, COUNTS, &key(mint)).await?;
        Ok(noted
            .map(|bytes| serde_json::from_slice(&bytes))
            .transpose()?)
    }
    async fn forget_counts(&self, mint: &str) -> Result<()> {
        let db = self.escrow_db().await?;
        Ok(db.kv_remove(APP, COUNTS, &key(mint)).await?)
    }

    /// Finds out what became of payments that were cut off. Coins that were made for them come into the wallet, and
    /// the payment can start again under the same name. Asks nobody when there is none. `now` right after a failure.
    pub(super) async fn settle(&self, mint: &str, now: bool) -> Result<()> {
        let (noted, open) = (self.noted(mint).await?, self.open_plans(mint).await?);
        if noted.is_none() && open.is_empty() {
            return Ok(());
        }
        let time = crate::listing::now();
        let looked = noted.as_ref().map_or(0, |note| note.looked);
        if !now && time < looked.saturating_add(ONCE_IN) {
            return Ok(());
        }
        let wallet = self.mint_wallet(mint).await?;
        let (mut over, mut held, mut used) = (Vec::new(), Vec::new(), false);
        for plan in open {
            let saga = wallet.localstore.get_saga(&plan.operation).await?;
            let reserved = WalletSagaState::Send(SendSagaState::ProofsReserved);
            // Otherwise the library has the code, and hands it out when it is asked again.
            if saga.as_ref().is_some_and(|saga| saga.state != reserved) {
                continue;
            }
            let ys = plan.coins.ys()?;
            let states = locking::states(mint, self.escrow_client(mint), &ys).await?;
            if !(states.values()).all(|state| matches!(state, State::Unspent | State::Spent)) {
                // Some mints hold on to the coins of a request that was cut off, maybe for long.
                let long = |note: &Note| time >= note.at.saturating_add(ON_ITS_WAY);
                ensure!(noted.as_ref().is_none_or(long), super::WORKING);
                held.push(plan);
                continue;
            }
            let spent: Vec<_> = ys
                .into_iter()
                .filter(|y| states[y] == State::Spent)
                .collect();
            // It never got there. The library asks again with the same coins, so it can't be paid twice.
            if spent.is_empty() && saga.is_some() && !plan.aside() {
                continue;
            }
            used |= !spent.is_empty();
            over.push((plan, spent));
        }
        // Before anything is let go, so that a look that was cut off starts over.
        if let Some(note) = &noted {
            self.catch_up(mint, &Count::Noted(&note.counts)).await?;
            self.drop_spent(mint).await?;
        } else if used {
            self.catch_up(mint, &Count::Start).await?;
        }
        for (plan, spent) in &over {
            let store = &wallet.localstore;
            store.update_proofs(Vec::new(), spent.clone()).await?;
            store.release_proofs(&plan.operation).await?;
            store.delete_saga(&plan.operation).await?;
        }
        held.retain(|plan| !plan.aside());
        if !over.is_empty() || !held.is_empty() {
            let _kv_guard = self.kv_update.lock().await;
            let mut plans = self.plans().await?;
            plans.retain(|name, _| over.iter().all(|(plan, _)| plan.name != *name));
            // Their codes never left this wallet, so the same payment can go out with other coins.
            for plan in held {
                if let Some(saved) = plans.remove(&plan.name) {
                    plans.insert(format!("{ASIDE}{}", plan.operation), saved);
                }
            }
            self.save_plans(&plans).await?;
        }
        match noted {
            Some(mut note) if time < note.at.saturating_add(ON_ITS_WAY) => {
                note.looked = time;
                self.save_note(mint, &note).await
            }
            _ => self.forget_counts(mint).await,
        }
    }

    /// Before a payment: whoever saved a backup may have used this money somewhere else since. Coins that fit are
    /// handed over without asking the mint, so nobody would notice.
    pub(super) async fn look_first(&self, mint: &str) {
        let _ = self.settle(mint, false).await;
        if self.has_copies().await.unwrap_or_default() {
            let _ = self.drop_used(mint).await;
        }
    }
    /// The list of activity says where the money went.
    async fn drop_used(&self, mint: &str) -> Result<()> {
        let wallet = self.mint_wallet(mint).await?;
        let before = wallet.total_balance().await?.to_u64();
        self.drop_spent(mint).await?;
        let gone = before.saturating_sub(wallet.total_balance().await?.to_u64());
        if gone == 0 {
            return Ok(());
        }
        let _kv_guard = self.kv_update.lock().await;
        let mut used = self.used_elsewhere().await?;
        used.push(Used {
            mint: mint.into(),
            amount: gone,
            at: crate::listing::now(),
        });
        used.drain(..used.len().saturating_sub(REMEMBERED));
        let (db, bytes) = (self.escrow_db().await?, serde_json::to_vec(&used)?);
        Ok(db.kv_write(APP, USED.0, USED.1, &bytes).await?)
    }
    async fn used_elsewhere(&self) -> Result<Vec<Used>> {
        let db = self.escrow_db().await?;
        let used = db.kv_read(APP, USED.0, USED.1).await?;
        Ok(used
            .map(|bytes| serde_json::from_slice(&bytes))
            .transpose()?
            .unwrap_or_default())
    }
    pub(super) async fn used_lately(&self, mint: &str) -> bool {
        let since = crate::listing::now().saturating_sub(LATELY);
        let used = self.used_elsewhere().await.unwrap_or_default();
        used.iter().any(|one| one.mint == mint && one.at >= since)
    }
    pub(super) async fn used_activity(&self) -> Result<Vec<Activity>> {
        let row = |(index, one): (usize, Used)| Activity {
            id: format!("used-elsewhere-{}-{index}", one.at),
            kind: "used_elsewhere".into(),
            status: "complete".into(),
            test_only: super::test_mint(&one.mint),
            mint: one.mint,
            amount: one.amount,
            fee: None,
            created_at: one.at,
            operation_id: None,
            back: None,
        };
        let used = self.used_elsewhere().await?;
        Ok(used.into_iter().enumerate().map(row).collect())
    }
    /// Money that a mint holds on to is not gone, so the list of activity shows it.
    pub(super) async fn held_activity(&self) -> Result<Vec<Activity>> {
        let plans = self.plans().await?;
        let has_aside = plans.iter().any(|(name, plan)| {
            name.starts_with(ASIDE) && plan["token"].is_null() && plan["reclaiming"] != true
        });
        if !has_aside {
            return Ok(Vec::new());
        }
        let db = self.escrow_db().await?;
        let mut rows = Vec::new();
        for mint in self.known_mints().await? {
            for (name, plan) in &plans {
                if !name.starts_with(ASIDE)
                    || plan["mint_url"] != mint
                    || !plan["token"].is_null()
                    || plan["reclaiming"] == true
                {
                    continue;
                }
                let operation: uuid::Uuid = serde_json::from_value(plan["operation_id"].clone())?;
                let saga = db.get_saga(&operation).await?;
                rows.push(Activity {
                    id: format!("held-{operation}"),
                    kind: "held".into(),
                    status: "pending".into(),
                    test_only: super::test_mint(&mint),
                    mint: mint.clone(),
                    amount: plan["amount_sat"].as_u64().unwrap_or_default(),
                    fee: None,
                    created_at: saga.map_or(0, |saga| saga.created_at),
                    operation_id: None,
                    back: None,
                });
            }
        }
        Ok(rows)
    }
    #[cfg(test)]
    pub(super) async fn a_minute_later(&self, mint: &str) -> Result<()> {
        let mut note = self.noted(mint).await?.context("Nothing is open")?;
        note.at -= ON_ITS_WAY;
        self.save_note(mint, &note).await
    }
    pub(super) async fn drop_spent(&self, mint: &str) -> Result<()> {
        let wallet = self.mint_wallet(mint).await?;
        for some in wallet.get_unspent_proofs().await?.chunks(AT_ONCE) {
            wallet.check_proofs_spent(some.to_vec()).await?;
        }
        Ok(())
    }
    /// A backup carries this note too, so both copies are careful from now on.
    pub(super) async fn note_copy(&self) -> Result<()> {
        let db = self.escrow_db().await?;
        Ok(db.kv_write(APP, COPIES.0, COPIES.1, b"1").await?)
    }
    async fn has_copies(&self) -> Result<bool> {
        let db = self.escrow_db().await?;
        Ok(db.kv_read(APP, COPIES.0, COPIES.1).await?.is_some())
    }

    async fn plans(&self) -> Result<Map<String, Value>> {
        let db = self.escrow_db().await?;
        let plans = db.kv_read(PLANS.0, PLANS.1, PLANS.2).await?;
        Ok(plans
            .map(|bytes| serde_json::from_slice(&bytes))
            .transpose()?
            .unwrap_or_default())
    }
    async fn save_plans(&self, plans: &Map<String, Value>) -> Result<()> {
        let (db, bytes) = (self.escrow_db().await?, serde_json::to_vec(plans)?);
        Ok(db.kv_write(PLANS.0, PLANS.1, PLANS.2, &bytes).await?)
    }
    async fn open_plans(&self, mint: &str) -> Result<Vec<Open>> {
        let plans = self.plans().await?;
        let open = plans.into_iter().filter(|(_, plan)| {
            plan["mint_url"] == mint && plan["token"].is_null() && plan["reclaiming"] != true
        });
        open.map(|(name, plan)| {
            let mut coins: Vec<Proof> = serde_json::from_value(plan["proofs_to_swap"].clone())?;
            coins.extend(serde_json::from_value::<Vec<Proof>>(
                plan["proofs_to_send"].clone(),
            )?);
            let operation = serde_json::from_value(plan["operation_id"].clone())?;
            Ok(Open {
                name,
                operation,
                coins,
            })
        })
        .collect()
    }
    /// Forgets the oldest payments that somebody has collected long ago.
    async fn make_room(&self) -> Result<()> {
        let mut plans = self.plans().await?;
        if plans.len() < MANY {
            return Ok(());
        }
        let made: BTreeMap<_, _> = (self.service.load_wallet_activity().await?.into_iter())
            .filter_map(|entry| Some((entry.operation_id?, entry.created_at_unix)))
            .collect();
        let db = self.escrow_db().await?;
        let mut old = Vec::new();
        for (name, plan) in &plans {
            let id = plan["operation_id"].as_str().context("Invalid payment")?;
            if !plan["token"].is_null() && db.get_saga(&id.parse()?).await?.is_none() {
                old.push((made.get(id).copied().unwrap_or_default(), name.clone()));
            }
        }
        old.sort();
        for (_, name) in old.into_iter().take(plans.len() - KEEP) {
            plans.remove(&name);
        }
        self.save_plans(&plans).await
    }
}
