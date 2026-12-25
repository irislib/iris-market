//! Request conditional ecash from a compatible wallet and check it at the agreed mint.
//! Proofs, witnesses and spending keys never enter a public event or a check response.
use super::Terms;
use anyhow::{Context, Result, ensure};
use cashu::{
    CheckStateRequest, CheckStateResponse, CurrencyUnit, KeysResponse, KeysetResponse, MintInfo,
    Nut10Secret, PaymentRequest, State, Token,
};
use nostr::EventId;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
    time::Duration,
};

static FUNDING_HTTPS_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("funding https client")
});

static CODE_CHECK_HTTPS_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("code check https client")
});

static CODE_CHECK_DEV_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .https_only(false)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("code check dev client")
});

impl Terms {
    pub fn payment_request(
        &self,
        proposal_id: EventId,
        trade_id: [u8; 32],
    ) -> Result<PaymentRequest> {
        let secret = Nut10Secret::try_from(self.conditions(trade_id)?)?;
        Ok(PaymentRequest::builder()
            .payment_id(proposal_id.to_hex())
            .single_use(true)
            .amount(self.sats)
            .unit(CurrencyUnit::Sat)
            .add_mint(self.mint.parse()?)
            .description("Iris escrow, two signatures required")
            .nut10(secret.into())
            .build())
    }

    /// The caller explicitly selects the private proposal before contacting its mint.
    pub async fn check_funding(&self, trade_id: [u8; 32], encoded: &str) -> Result<FundingCheck> {
        self.check_at(trade_id, encoded, &FUNDING_HTTPS_CLIENT, &self.mint)
            .await
    }

    pub(crate) async fn check_at(
        &self,
        trade_id: [u8; 32],
        encoded: &str,
        client: &reqwest::Client,
        endpoint: &str,
    ) -> Result<FundingCheck> {
        let lock = self.conditions(trade_id)?;
        ensure!(encoded.len() <= 32_768, "Token is too large");
        let token: Token = encoded
            .trim()
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid Cashu token"))?;
        ensure!(
            token.unit().unwrap_or_default() == CurrencyUnit::Sat
                && token.mint_url()?.to_string() == self.mint,
            "Token must use the agreed mint and sats"
        );
        let secrets = token.token_secrets();
        ensure!(
            (1..=128).contains(&secrets.len()),
            "Invalid number of proofs"
        );
        let mut first = None;
        let mut seen = HashSet::new();
        for secret in secrets {
            ensure!(seen.insert(secret), "Repeated proof");
            let parsed = Nut10Secret::try_from(secret).context("Expected locked ecash")?;
            ensure!(
                cashu::SpendingConditions::try_from(parsed.clone())
                    .context("Invalid escrow conditions")?
                    == lock,
                "Proof has different spending conditions"
            );
            let request = cashu::Nut10SecretRequest::from(parsed);
            ensure!(
                request.tags.as_ref().is_some_and(|tags| tags.len()
                    == if self.refund_at.is_some() { 5 } else { 3 }
                    && tags.iter().all(|t| matches!(
                        t.first().map(String::as_str),
                        Some("n_sigs" | "pubkeys" | "sigflag")
                    ) || self.refund_at.is_some()
                        && matches!(t.first().map(String::as_str), Some("locktime" | "refund")))),
                "Unexpected escrow lock tags"
            );
            if let Some(expected) = &first {
                ensure!(
                    &request == expected,
                    "SIG_ALL inputs must have identical locking policies"
                );
            } else {
                first = Some(request);
            }
        }
        let info: MintInfo = response(client.get(format!("{endpoint}/v1/info"))).await?;
        ensure!(
            info.nuts.nut10.supported
                && info.nuts.nut11.supported
                && info.nuts.nut12.supported
                && info.nuts.nut07.supported,
            "Mint must support spending conditions, DLEQ and proof state checks"
        );
        let list: KeysetResponse = response(client.get(format!("{endpoint}/v1/keysets"))).await?;
        let proofs = token.proofs(&list.keysets)?;
        let ids: HashSet<_> = proofs.iter().map(|p| p.keyset_id).collect();
        ensure!(ids.len() <= 8, "Too many keysets");
        let mut keysets = HashMap::new();
        for id in ids {
            let info = list
                .keysets
                .iter()
                .find(|k| k.id == id && k.unit == CurrencyUnit::Sat)
                .context("Unknown sat keyset")?;
            let keys: KeysResponse =
                response(client.get(format!("{endpoint}/v1/keys/{id}"))).await?;
            let keys = keys
                .keysets
                .into_iter()
                .find(|k| k.id == id && k.unit == CurrencyUnit::Sat)
                .context("Missing sat keyset")?;
            keys.verify_id()?;
            keysets.insert(id, (keys.keys, info.input_fee_ppk));
        }
        let mut ppk = 0u64;
        let mut gross = 0u64;
        let mut ys = HashSet::new();
        for proof in &proofs {
            let (keys, fee) = &keysets[&proof.keyset_id];
            let key = keys
                .amount_key(proof.amount)
                .context("Invalid denomination")?;
            proof
                .verify_dleq(key)
                .context("Invalid or missing mint signature proof")?;
            ensure!(ys.insert(proof.y()?), "Repeated proof");
            ppk = ppk.checked_add(*fee).context("Invalid input fees")?;
            gross = gross
                .checked_add(proof.amount.to_u64())
                .context("Invalid total")?;
        }
        let fee = ppk.div_ceil(1000);
        let net = gross.checked_sub(fee).context("Fees exceed proof value")?;
        ensure!(
            net >= self.sats,
            "Net sats after mint fees are below the agreement"
        );
        let states: CheckStateResponse = response(
            client
                .post(format!("{endpoint}/v1/checkstate"))
                .json(&CheckStateRequest {
                    ys: ys.iter().copied().collect(),
                }),
        )
        .await?;
        ensure!(
            states
                .states
                .into_iter()
                .all(|s| s.state == State::Unspent && ys.remove(&s.y))
                && ys.is_empty(),
            "Mint did not confirm all escrow proofs unspent"
        );
        Ok(FundingCheck {
            sats: net,
            agreed_sats: self.sats,
            input_fee_sats: fee,
            checked_at: crate::listing::now(),
        })
    }
}

/// Whether somebody has used any part of an ordinary payment code. Asks only the mint that issued it.
pub async fn code_used(encoded: &str) -> Result<bool> {
    code_used_at(encoded, super::local_test_mint().as_deref()).await
}
pub(crate) async fn code_used_at(encoded: &str, developer_mint: Option<&str>) -> Result<bool> {
    ensure!(encoded.len() <= 256 * 1024, "Payment code is too large");
    let token: Token = encoded.trim().parse()?;
    let mint = token.mint_url()?.to_string();
    let mint = mint.trim_end_matches('/');
    let ys = token
        .token_secrets()
        .into_iter()
        .map(|secret| cashu::dhke::hash_to_curve(secret.as_bytes()))
        .collect::<Result<Vec<_>, _>>()?;
    ensure!(
        !ys.is_empty() && ys.len() <= 1000,
        "Unexpected payment code"
    );
    let client = if developer_mint == Some(mint) {
        &*CODE_CHECK_DEV_CLIENT
    } else {
        &*CODE_CHECK_HTTPS_CLIENT
    };
    let asked: HashSet<_> = ys.iter().copied().collect();
    let answer: CheckStateResponse = response(
        client
            .post(format!("{mint}/v1/checkstate"))
            .json(&CheckStateRequest { ys }),
    )
    .await?;
    Ok(answer
        .states
        .iter()
        .any(|state| state.state == State::Spent && asked.contains(&state.y)))
}

#[derive(Debug, Serialize)]
pub struct FundingCheck {
    pub sats: u64,
    pub agreed_sats: u64,
    pub input_fee_sats: u64,
    pub checked_at: u64,
}
pub(crate) async fn response<T: for<'a> Deserialize<'a>>(
    request: reqwest::RequestBuilder,
) -> Result<T> {
    let mut response = request.send().await?.error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len().saturating_add(chunk.len()) <= 512 * 1024,
            "Mint response too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).context("Invalid mint response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::escrow::Provider;
    use std::{
        io::{BufRead, BufReader, Write},
        process::{Command, Stdio},
    };

    #[tokio::test]
    #[ignore = "requires the pinned local CDK test mint and the locked web dependencies"]
    async fn real_mint_funding_single_signer_rejection_release_and_spent_replay() {
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/tests/fixtures/escrow-mint.mjs");
        let mut child = Command::new("node")
            .arg(fixture)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut read = || {
            serde_json::from_str::<serde_json::Value>(
                &output.next().expect("Wallet fixture exited").unwrap(),
            )
            .unwrap()
        };
        let ready = read();
        let endpoint = ready["endpoint"].as_str().unwrap();
        assert!(endpoint.starts_with("http://127.0.0.1:"));
        let key = |n: usize| ready["publicKeys"][n].as_str().unwrap().parse().unwrap();
        let trade_id = [0x42u8; 32];
        let t = Terms {
            mint: "https://mint.example".into(),
            sats: 63,
            buyer_key: key(0),
            seller_key: key(1),
            provider: Provider::authorize(&nostr::Keys::generate(), trade_id, key(2)),
            refund_at: None,
            refund_key: None,
        };
        let req = t.payment_request(EventId::all_zeros(), trade_id).unwrap();
        writeln!(input, "{req}").unwrap();
        let payment = read();
        let token = payment["token"].as_str().unwrap();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let check = t
            .check_at(trade_id, token, &client, endpoint)
            .await
            .unwrap();
        assert_eq!(check.agreed_sats, 63);
        assert!(check.sats >= check.agreed_sats);
        let mut wrong = t.clone();
        wrong.sats = check.sats + 1;
        assert!(
            wrong
                .check_at(trade_id, token, &client, endpoint)
                .await
                .unwrap_err()
                .to_string()
                .contains("Net sats")
        );
        writeln!(input, "release").unwrap();
        assert_eq!(read()["received"], check.sats);
        assert!(
            t.check_at(trade_id, token, &client, endpoint)
                .await
                .unwrap_err()
                .to_string()
                .contains("unspent")
        );
        drop(input);
        assert!(child.wait().unwrap().success());
    }
}
