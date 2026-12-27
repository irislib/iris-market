//! A code is swapped for new coins. When the mint's answer gets lost the wallet finds those coins later, and the code
//! itself looks used by then. New coins are numbered, so the count from before tells the wallet's own from somebody
//! else's: nobody is told that money is gone while it is here.
use super::{
    WORKING, Wallet,
    counting::Count,
    escrow::{decode_token, locking},
    sending::{APP, key},
};
use anyhow::{Result, ensure};
use cashu::{BlindedMessage, PreMintSecrets, State, Token};
use cdk::{cdk_database::WalletDatabase, wallet::types::OperationData};
use std::{collections::BTreeMap, future::Future, str::FromStr};

const ARRIVING: &str = "arriving";
/// A try that seemed lost can still reach the mint after a later one.
const TRIES: usize = 10;

/// How far each keyset had counted before a code was swapped.
type Counts = BTreeMap<String, u32>;

impl Wallet {
    /// Swaps a code for coins, or finds out that an earlier try did.
    pub(super) async fn arriving(
        &self,
        mint: &str,
        token: &str,
        swap: impl Future<Output = Result<u64>>,
    ) -> Result<u64> {
        let came = match Box::pin(self.arrived(mint, token)).await? {
            Some(came) => came,
            None => {
                self.note_arriving(mint, token, false).await?;
                match Box::pin(swap).await {
                    Ok(came) => came,
                    Err(error) => match Box::pin(self.arrived(mint, token)).await {
                        Ok(Some(came)) => came,
                        _ => return Err(error),
                    },
                }
            }
        };
        self.forget_arriving(token).await?;
        Ok(came)
    }
    /// `again` after the mint refused the numbers of the last try.
    pub(super) async fn note_arriving(&self, mint: &str, token: &str, again: bool) -> Result<()> {
        let mut tries = self.tries(token).await?;
        if again {
            tries.pop();
        }
        tries.push(self.counts(mint).await?);
        tries.drain(..tries.len().saturating_sub(TRIES));
        let (db, bytes) = (self.escrow_db().await?, serde_json::to_vec(&tries)?);
        Ok(db.kv_write(APP, ARRIVING, &key(token), &bytes).await?)
    }
    async fn forget_arriving(&self, token: &str) -> Result<()> {
        let db = self.escrow_db().await?;
        Ok(db.kv_remove(APP, ARRIVING, &key(token)).await?)
    }
    async fn tries(&self, token: &str) -> Result<Vec<Counts>> {
        let db = self.escrow_db().await?;
        let noted = db.kv_read(APP, ARRIVING, &key(token)).await?;
        let noted = noted.map(|bytes| serde_json::from_slice(&bytes));
        Ok(noted.transpose()?.unwrap_or_default())
    }
    /// How much an earlier try of this wallet brought, after fees. None when there was none, or nothing came of it.
    pub(super) async fn arrived(&self, mint: &str, token: &str) -> Result<Option<u64>> {
        let tries = self.tries(token).await?;
        if tries.is_empty() {
            return Ok(None);
        }
        let code = Token::from_str(token)?;
        let coins = (code.token_secrets().iter())
            .map(|secret| cashu::dhke::hash_to_curve(secret.as_bytes()))
            .collect::<Result<Vec<_>, _>>()?;
        let states = locking::states(mint, self.escrow_client(mint), &coins).await?;
        let any = |state: State| states.values().any(|other| *other == state);
        ensure!(!any(State::Pending), WORKING);
        if !any(State::Spent) {
            return Ok(None);
        }
        for counts in &tries {
            let Some(first) = self.signed_at(mint, counts).await? else {
                continue;
            };
            self.catch_up(mint, &Count::Noted(counts)).await?;
            self.finished(&first).await?;
            let coins = decode_token(token, mint, self.escrow_client(mint)).await?;
            let fee = self.mint_wallet(mint).await?.get_proofs_fee(&coins).await?;
            let came = code.value()?.to_u64().saturating_sub(fee.total.to_u64());
            return Ok(Some(came));
        }
        self.forget_arriving(token).await?;
        Ok(None)
    }
    /// The first coin after these counts, which is what the swap asked for, if the mint made it.
    async fn signed_at(&self, mint: &str, counts: &Counts) -> Result<Option<BlindedMessage>> {
        for (keyset, count) in counts {
            let (keyset, next) = (keyset.parse()?, count.saturating_add(1));
            let first = PreMintSecrets::restore_batch(keyset, &self.seed, *count, next)?;
            let first = first.blinded_messages();
            if !self
                .signed(mint, first.clone())
                .await?
                .signatures
                .is_empty()
            {
                return Ok(first.into_iter().next());
            }
        }
        Ok(None)
    }
    /// The library would ask for the same coins again, also after they were spent.
    async fn finished(&self, first: &BlindedMessage) -> Result<()> {
        let db = self.escrow_db().await?;
        for saga in db.get_incomplete_sagas().await? {
            let asked = match &saga.data {
                OperationData::Receive(data) => &data.blinded_messages,
                OperationData::Swap(data) => &data.blinded_messages,
                _ => continue,
            };
            let mut asked = asked.iter().flatten();
            if asked.any(|other| other.blinded_secret == first.blinded_secret) {
                let used = db.get_reserved_proofs(&saga.id).await?;
                let used = used.into_iter().map(|coin| coin.y).collect();
                db.update_proofs(Vec::new(), used).await?;
                db.delete_saga(&saga.id).await?;
            }
        }
        Ok(())
    }
}
