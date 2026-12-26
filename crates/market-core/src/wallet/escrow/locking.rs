//! Locking a buyer's money. The exact request and the secrets of everything it makes are saved before it is
//! sent, so a lost answer or a closed app never costs the money: the mint gives the same answer again (NUT-09).
use super::super::{sending::MOVED, shortfall::gross};
use super::*;
use cashu::{BlindedMessage, nuts::nut00::ProofsMethods, nuts::nut10::SpendingConditions};
use cdk::wallet::types::ProofInfo;

#[derive(Serialize, Deserialize)]
pub(super) struct Request {
    pub swap: SwapRequest,
    /// The secret and blinding factor of each output, in the same order.
    pub secrets: Vec<(Secret, String)>,
    #[serde(default)]
    pub sent_at: u64,
}
/// How long a request may still be on its way to the mint after this device gave up on it.
const ON_ITS_WAY: u64 = 60;
const TRY_AGAIN: &str = "This payment didn’t go through, and the money is still yours. Pay again.";

impl Wallet {
    /// Earlier versions of this app left the locking to the wallet library, which keeps no secrets for it.
    async fn settle_older(&self, id: &str, wallet: &CdkWallet, row: &mut Journal) -> Result<()> {
        let Some(f) = row.funding.as_mut() else {
            return Ok(());
        };
        if f.token.is_some() || f.request.is_some() {
            return Ok(());
        }
        let saga = wallet.localstore.get_saga(&f.operation).await?;
        match saga.map(|saga| (saga.state, saga.data)) {
            Some((
                WalletSagaState::Send(SendSagaState::TokenCreated),
                OperationData::Send(data),
            )) => {
                f.token = Some(data.token.context("Funding token requires recovery")?);
            }
            // Coins were set aside, and nothing was sent with them.
            Some((WalletSagaState::Send(SendSagaState::ProofsReserved), _)) => {
                let (swap, send) = (f.swap_inputs.clone(), f.send_inputs.clone());
                wallet.cancel_send(f.operation, swap, send).await?;
                row.funding = None;
            }
            None => row.funding = None,
            _ => bail!("Mint confirmation is pending. Refresh the wallet and retry"),
        }
        self.escrow_save(id, row).await
    }

    pub(super) async fn fund_escrow(
        &self,
        a: &Action,
        t: &Terms,
        client: &reqwest::Client,
        wallet: &CdkWallet,
        conditions: SpendingConditions,
        row: &mut Journal,
    ) -> Result<Value> {
        let id = &a.trade_id;
        let preview = a.op == "preview_fund";
        self.settle_older(id, wallet, row).await?;
        if let Some(f) = &row.funding {
            let fee = f.fee()?;
            if preview {
                return Ok(
                    json!({"amount":t.sats,"fee":fee,"max_total":t.sats.checked_add(fee).context("Total overflow")?,"started":true}),
                );
            }
            ensure!(
                fee <= a.max_fee.context("Review the funding fee first")?,
                "Saved payment exceeds your fee limit"
            );
            if f.token.is_none() {
                self.finish_locking(id, t, client, wallet, row, Some(false))
                    .await?;
            }
            return self.locked(id, t, client, row).await;
        }
        let info: MintInfo = fetch(client.get(format!("{}/v1/info", t.mint))).await?;
        ensure!(
            info.nuts.nut07.supported
                && info.nuts.nut09.supported
                && info.nuts.nut10.supported
                && info.nuts.nut11.supported
                && info.nuts.nut12.supported,
            "This mint cannot verify, lock and recover escrow payments"
        );
        wallet.keysets(KeysetLoadPolicy::Refresh).await?;
        // The library's own reckoning can come out a sat too low, and then nobody could accept the payment.
        let locked = self.locked_total(wallet, t.sats).await?;
        let extra = locked - t.sats;
        let opts = SendOptions {
            conditions: Some(conditions.clone()),
            ..Default::default()
        };
        let plan = match wallet.prepare_send(locked.into(), opts).await {
            Err(error) => {
                return Err(self.explain_shortfall(&t.mint, t.sats, error.into()).await);
            }
            Ok(plan) => plan,
        };
        let fee = plan
            .fee()
            .to_u64()
            .checked_add(extra)
            .context("Total overflow")?;
        if preview || !a.max_fee.is_some_and(|max| max >= fee) {
            plan.cancel().await?;
            ensure!(preview, "The funding fee changed. Review the payment again");
            return Ok(
                json!({"amount":t.sats,"fee":fee,"max_total":t.sats.checked_add(fee).context("Total overflow")?}),
            );
        }
        let operation = plan.operation_id();
        let saved = async {
            let inputs = plan.proofs_to_swap().clone();
            ensure!(
                plan.proofs_to_send().is_empty(),
                "Locked money must be made new"
            );
            let request = self
                .locking_request(wallet, inputs, plan.swap_fee(), locked.into(), &conditions)
                .await?;
            row.funding = Some(Funding {
                operation,
                created_at: crate::listing::now(),
                swap_inputs: Vec::new(),
                send_inputs: Vec::new(),
                swap_fee: plan.swap_fee(),
                send_fee: extra.into(),
                token: None,
                checked: false,
                request: Some(request),
            });
            self.escrow_save(id, row).await
        }
        .await;
        if let Err(error) = saved {
            plan.cancel().await?;
            return Err(error);
        }
        // This record looks after the coins now. The library would hand them out again after a restart.
        wallet.localstore.delete_saga(&operation).await?;
        self.finish_locking(id, t, client, wallet, row, Some(true))
            .await?;
        self.locked(id, t, client, row).await
    }

    /// The amount to lock so that `sats` are left after the fee for spending it.
    async fn locked_total(&self, wallet: &CdkWallet, sats: u64) -> Result<u64> {
        let active = wallet
            .active_keyset_with_policy(KeysetLoadPolicy::CacheOnly)
            .await?
            .id;
        let amounts = wallet.get_keyset_fees_and_amounts_by_id(active).await?;
        let fee = |total: u64| {
            let coins = Amount::<()>::from(total)
                .split(&amounts)
                .map_or(u64::from(u64::BITS), |coins| coins.len() as u64);
            coins.saturating_mul(amounts.fee()).div_ceil(1000)
        };
        let total = gross(sats, fee);
        ensure!(
            total.checked_sub(fee(total)).is_some_and(|net| net >= sats),
            "This payment service charges too much for this payment"
        );
        Ok(total)
    }

    /// The outputs that lock the money, and the change, mixed by amount so that the mint can't tell them apart by place.
    async fn locking_request(
        &self,
        wallet: &CdkWallet,
        inputs: Vec<Proof>,
        fee: Amount,
        locked: Amount,
        conditions: &SpendingConditions,
    ) -> Result<Request> {
        let active = wallet
            .active_keyset_with_policy(KeysetLoadPolicy::CacheOnly)
            .await?
            .id;
        let amounts = wallet.get_keyset_fees_and_amounts_by_id(active).await?;
        let split = SplitTarget::None;
        let mut outputs =
            PreMintSecrets::with_conditions(active, locked, &split, conditions, &amounts)?;
        let change = inputs
            .total_amount()?
            .checked_sub(fee)
            .and_then(|left| left.checked_sub(locked))
            .context("Not enough money for this payment")?;
        if change > Amount::ZERO {
            // Made from the wallet's own key like all its coins.
            let count = u32::try_from(change.split_targeted(&split, &amounts)?.len())?;
            let next = wallet
                .localstore
                .increment_keyset_counter(&active, count)
                .await?;
            let from = next.checked_sub(count).context("Invalid wallet counter")?;
            outputs.combine(PreMintSecrets::from_seed(
                active, from, &self.seed, change, &split, &amounts,
            )?);
        }
        outputs.sort_secrets();
        Ok(Request {
            swap: SwapRequest::new(inputs, outputs.blinded_messages()),
            secrets: outputs
                .iter()
                .map(|o| (o.secret.clone(), o.r.to_secret_hex()))
                .collect(),
            sent_at: 0,
        })
    }

    /// Finds out what became of a saved request and takes its outcome into the wallet. `send` pays when it never
    /// got there; it is `Some(true)` the first time. Afterwards there is a token, a request still open, or neither.
    async fn finish_locking(
        &self,
        id: &str,
        t: &Terms,
        client: &reqwest::Client,
        wallet: &CdkWallet,
        row: &mut Journal,
        send: Option<bool>,
    ) -> Result<()> {
        let f = row.funding.as_mut().context("No saved payment")?;
        let operation = f.operation;
        let request = f.request.as_mut().context("No saved payment")?;
        let swap = request.swap.clone();
        let first = send == Some(true);
        let mut signed = None;
        if !first {
            signed = restored(&t.mint, client, swap.outputs()).await?;
        }
        if !first
            && signed.is_none()
            && self.let_go_of_spent(&t.mint, client, wallet, &swap).await?
        {
            // It may be this very request that used them, a moment after the first question.
            signed = restored(&t.mint, client, swap.outputs()).await?;
            if signed.is_none() {
                self.free(id, wallet, row).await?;
                ensure!(send.is_none(), MOVED);
                return Ok(());
            }
        }
        let f = row.funding.as_mut().context("No saved payment")?;
        let request = f.request.as_mut().context("No saved payment")?;
        let again = signed.is_some();
        if signed.is_none() {
            if send.is_none() {
                return Ok(());
            }
            request.sent_at = crate::listing::now();
            self.escrow_save(id, row).await?;
            match swapped(&t.mint, client, &swap).await {
                Ok(signatures) => signed = Some(signatures),
                Err(error) => {
                    let refused = error
                        .downcast_ref::<reqwest::Error>()
                        .and_then(reqwest::Error::status)
                        == Some(reqwest::StatusCode::BAD_REQUEST);
                    // The mint said no, for example because its keys changed. The money can be used again.
                    if refused && restored(&t.mint, client, swap.outputs()).await?.is_none() {
                        let moved = self.let_go_of_spent(&t.mint, client, wallet, &swap).await?;
                        self.free(id, wallet, row).await?;
                        bail!(if moved { MOVED } else { TRY_AGAIN });
                    }
                    return Err(error);
                }
            }
        }
        let f = row.funding.as_mut().context("No saved payment")?;
        let request = f.request.as_ref().context("No saved payment")?;
        let signatures = signed.context("Mint confirmation is pending")?;
        let proofs = unblinded(wallet, swap.outputs(), signatures, &request.secrets).await?;
        let (locked, mut change): (Vec<_>, Vec<_>) = proofs
            .into_iter()
            .partition(super::super::browser::is_locked);
        if again && !change.is_empty() {
            // Change that was used since then is not money any more.
            let states = states(&t.mint, client, &change.ys()?).await?;
            let mut kept = Vec::new();
            for proof in change {
                if states[&proof.y()?] == State::Unspent {
                    kept.push(proof);
                }
            }
            change = kept;
        }
        let change = change
            .into_iter()
            .map(|proof| {
                let mint = wallet.mint_url.clone();
                ProofInfo::new(proof, mint, State::Unspent, CurrencyUnit::Sat)
            })
            .collect::<std::result::Result<Vec<_>, _>>()?;
        wallet
            .localstore
            .update_proofs(change, swap.inputs().ys()?)
            .await?;
        // Coins that an older record of the library still holds back.
        wallet.localstore.release_proofs(&operation).await?;
        let token = Token::new(wallet.mint_url.clone(), locked, None, CurrencyUnit::Sat);
        f.token = Some(token.to_string());
        f.request = None;
        self.escrow_save(id, row).await
    }

    /// Coins of a request that somebody has used, also this wallet on another device, are no money any more.
    async fn let_go_of_spent(
        &self,
        mint: &str,
        client: &reqwest::Client,
        wallet: &CdkWallet,
        swap: &SwapRequest,
    ) -> Result<bool> {
        let ys = swap.inputs().ys()?;
        let states = states(mint, client, &ys).await?;
        let spent: Vec<_> = (ys.into_iter())
            .filter(|y| states[y] == State::Spent)
            .collect();
        ensure!(
            !spent.is_empty() || states.values().all(|state| *state == State::Unspent),
            "The payment service is still working on this payment. Try again in a moment."
        );
        let some = !spent.is_empty();
        wallet.localstore.update_proofs(Vec::new(), spent).await?;
        Ok(some)
    }

    /// Nothing was locked and nothing will be, so the money set aside for it can be used again.
    async fn free(&self, id: &str, wallet: &CdkWallet, row: &mut Journal) -> Result<()> {
        if let Some(f) = &row.funding {
            wallet.localstore.release_proofs(&f.operation).await?;
        }
        row.funding = None;
        self.escrow_save(id, row).await
    }

    /// The locked payment, after one look at the mint whether it is really there.
    async fn locked(
        &self,
        id: &str,
        t: &Terms,
        client: &reqwest::Client,
        row: &mut Journal,
    ) -> Result<Value> {
        let f = row.funding.as_mut().context("No saved payment")?;
        let raw = f.token.clone().context("Mint confirmation is pending")?;
        if !f.checked {
            t.check_at(crate::escrow::parse_trade_id(id)?, &raw, client, &t.mint)
                .await?;
            f.checked = true;
            self.escrow_save(id, row).await?;
        }
        Ok(json!({"token":raw}))
    }

    /// Whether a payment that was cut off went through after all. Never pays. Once the trade is `over`, money that
    /// was only set aside for it can be used again.
    pub(super) async fn recover_funding(
        &self,
        a: &Action,
        t: &Terms,
        client: &reqwest::Client,
        wallet: &CdkWallet,
        row: &mut Journal,
    ) -> Result<Value> {
        let id = &a.trade_id;
        self.settle_older(id, wallet, row).await?;
        if row.funding.as_ref().is_some_and(|f| f.token.is_none()) {
            self.finish_locking(id, t, client, wallet, row, None)
                .await?;
        }
        let Some(f) = &row.funding else {
            return Ok(json!({"token":null}));
        };
        if let Some(request) = &f.request {
            if !a.over.unwrap_or_default() {
                return Ok(json!({"token":null}));
            }
            if crate::listing::now() < request.sent_at.saturating_add(ON_ITS_WAY) {
                return Ok(json!({"token":null,"waiting":true}));
            }
            self.free(id, wallet, row).await?;
            return Ok(json!({"token":null}));
        }
        self.locked(id, t, client, row).await
    }
}

/// What the mint signed for exactly these outputs before, or nothing when it never did.
pub(super) async fn restored(
    mint: &str,
    client: &reqwest::Client,
    outputs: &[BlindedMessage],
) -> Result<Option<Vec<BlindSignature>>> {
    let request = RestoreRequest {
        outputs: outputs.to_vec(),
    };
    let found: RestoreResponse =
        fetch(client.post(format!("{mint}/v1/restore")).json(&request)).await?;
    if found.outputs.is_empty() && found.signatures.is_empty() {
        return Ok(None);
    }
    ensure!(
        found.outputs.len() == outputs.len() && found.signatures.len() == outputs.len(),
        "Mint restored only part of the payout"
    );
    let mut pairs: HashMap<_, _> = found
        .outputs
        .into_iter()
        .zip(found.signatures)
        .map(|(output, signature)| (output.blinded_secret, signature))
        .collect();
    outputs
        .iter()
        .map(|output| {
            pairs
                .remove(&output.blinded_secret)
                .context("Incorrect restored output")
        })
        .collect::<Result<_>>()
        .map(Some)
}
pub(super) async fn swapped(
    mint: &str,
    client: &reqwest::Client,
    swap: &SwapRequest,
) -> Result<Vec<BlindSignature>> {
    let result: SwapResponse = fetch(client.post(format!("{mint}/v1/swap")).json(swap)).await?;
    Ok(result.signatures)
}
/// The coins behind the mint's signatures, each checked against the mint's published keys.
pub(super) async fn unblinded(
    wallet: &CdkWallet,
    outputs: &[BlindedMessage],
    signatures: Vec<BlindSignature>,
    secrets: &[(Secret, String)],
) -> Result<Vec<Proof>> {
    ensure!(
        !outputs.is_empty()
            && signatures.len() == outputs.len()
            && outputs
                .iter()
                .zip(&signatures)
                .all(|(o, s)| s.keyset_id == o.keyset_id
                    && s.amount == o.amount
                    && s.dleq.is_some()),
        "Mint returned different payout amounts or keys"
    );
    let first = outputs[0].keyset_id;
    let keys = wallet.keyset(first).await?;
    keys.verify_id()?;
    let rs = secrets
        .iter()
        .map(|(_, r)| r.parse())
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let secrets = secrets.iter().map(|(s, _)| s.clone()).collect();
    let proofs = cashu::dhke::construct_proofs(signatures, rs, secrets, &keys.keys)?;
    for p in &proofs {
        ensure!(p.keyset_id == first, "Different payout keyset");
        p.verify_dleq(
            keys.keys
                .amount_key(p.amount)
                .context("Unknown denomination")?,
        )?;
    }
    Ok(proofs)
}
/// What the mint says about each coin.
pub(in crate::wallet) async fn states(
    mint: &str,
    client: &reqwest::Client,
    ys: &[PublicKey],
) -> Result<HashMap<PublicKey, State>> {
    let request = CheckStateRequest { ys: ys.to_vec() };
    let found: CheckStateResponse =
        fetch(client.post(format!("{mint}/v1/checkstate")).json(&request)).await?;
    let found: HashMap<_, _> = found.states.into_iter().map(|s| (s.y, s.state)).collect();
    ensure!(
        found.len() == ys.len() && ys.iter().all(|y| found.contains_key(y)),
        "The mint could not say what became of this money"
    );
    Ok(found)
}
