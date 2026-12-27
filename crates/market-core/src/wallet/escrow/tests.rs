use super::*;
use crate::escrow::Provider;
use serde_json::Value;

async fn call(w: &Wallet, op: &str, fields: Value) -> Result<Value> {
    call_for(w, &"ab".repeat(32), op, fields).await
}
async fn call_for(w: &Wallet, trade: &str, op: &str, fields: Value) -> Result<Value> {
    let mut v = fields;
    v["op"] = op.into();
    v["trade_id"] = trade.into();
    Ok(serde_json::from_str(&w.escrow(&v.to_string()).await?)?)
}
/// The way to the mint, which can be cut while a payment is on it.
struct Line {
    cut: std::sync::Arc<std::sync::atomic::AtomicU8>,
    hold: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
/// The mint gets the payment and its answer is lost.
const ANSWER: u8 = 1;
/// The payment never gets to the mint.
const PAYMENT: u8 = 2;
impl Line {
    async fn new(url: &str, mint: &str) -> Result<Self> {
        use std::sync::atomic::Ordering::Relaxed;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let at = |url: &str| -> Result<String> {
            let port = url::Url::parse(url)?.port().context("mint port")?;
            Ok(format!("127.0.0.1:{port}"))
        };
        let there = at(mint)?;
        let here = tokio::net::TcpListener::bind(at(url)?).await?;
        let cut = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let state = cut.clone();
        let hold = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let holds = hold.clone();
        tokio::spawn(async move {
            while let Ok((mut from, _)) = here.accept().await {
                let (state, holds, there) = (state.clone(), holds.clone(), there.clone());
                tokio::spawn(async move {
                    let mut asked = Vec::new();
                    let body = loop {
                        let mut some = [0; 8192];
                        let read = from.read(&mut some).await.ok().filter(|n| *n > 0)?;
                        asked.extend(&some[..read]);
                        if let Some(at) = asked.windows(4).position(|w| w == b"\r\n\r\n") {
                            break at + 4;
                        }
                    };
                    let head = String::from_utf8_lossy(&asked[..body]).into_owned();
                    let long = head
                        .lines()
                        .filter_map(|line| line.split_once(':'))
                        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                        .and_then(|(_, long)| long.trim().parse().ok())
                        .unwrap_or(0);
                    while asked.len() < body + long {
                        let mut some = [0; 8192];
                        let read = from.read(&mut some).await.ok().filter(|n| *n > 0)?;
                        asked.extend(&some[..read]);
                    }
                    let paying = head.contains(" /v1/swap ");
                    if paying && state.load(Relaxed) == PAYMENT {
                        return None;
                    }
                    let mut to = tokio::net::TcpStream::connect(there).await.ok()?;
                    let first = head.find("\r\n")? + 2;
                    to.write_all(&asked[..first]).await.ok()?;
                    to.write_all(b"connection: close\r\n").await.ok()?;
                    to.write_all(&asked[first..]).await.ok()?;
                    let mut answer = Vec::new();
                    to.read_to_end(&mut answer).await.ok()?;
                    let restore = head.contains(" /v1/restore ");
                    if (restore || head.contains(" /v1/checkstate ")) && holds.load(Relaxed) {
                        let text = String::from_utf8(answer).ok()?;
                        let (head, body) = text.split_once("\r\n\r\n")?;
                        let body = if restore {
                            r#"{"outputs":[],"signatures":[]}"#.into()
                        } else {
                            body.replace("UNSPENT", "PENDING")
                                .replace("SPENT", "PENDING")
                        };
                        let mut head: Vec<_> = (head.lines())
                            .filter(|line| !line.to_lowercase().starts_with("content-length"))
                            .map(String::from)
                            .collect();
                        head.push(format!("content-length: {}", body.len()));
                        answer = format!("{}\r\n\r\n{body}", head.join("\r\n")).into();
                    }
                    if !(paying && state.load(Relaxed) == ANSWER) {
                        from.write_all(&answer).await.ok()?;
                    }
                    Some(())
                });
            }
        });
        Ok(Self { cut, hold })
    }
    /// A mint that took coins in and does not say what became of them.
    fn hold(&self, on: bool) {
        self.hold.store(on, std::sync::atomic::Ordering::Relaxed);
    }
    fn cut(&self, what: u8) {
        self.cut.store(what, std::sync::atomic::Ordering::Relaxed);
    }
}
async fn public(w: &Wallet) -> Result<PublicKey> {
    Ok(serde_json::from_value(
        call(w, "key", json!({})).await?["key"].clone(),
    )?)
}
struct BrowserPeer {
    child: std::process::Child,
    input: std::process::ChildStdin,
    output: std::io::BufReader<std::process::ChildStdout>,
}
impl BrowserPeer {
    fn start() -> Result<Self> {
        use std::process::{Command, Stdio};
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/tests/fixtures/escrow-wallet-peer.mjs");
        let mut child = Command::new("node")
            .arg(fixture)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        Ok(Self {
            input: child.stdin.take().context("wallet fixture stdin")?,
            output: std::io::BufReader::new(child.stdout.take().context("wallet fixture stdout")?),
            child,
        })
    }
    fn action(&mut self, op: &str, mut data: Value, id: &str) -> Result<Value> {
        use std::io::{BufRead, Write};
        data["op"] = op.into();
        data["trade_id"] = id.into();
        writeln!(self.input, "{data}")?;
        let mut line = String::new();
        ensure!(
            self.output.read_line(&mut line)? > 0,
            "Browser wallet closed early"
        );
        let result: Value = serde_json::from_str(&line)?;
        ensure!(
            result.get("error").is_none(),
            "Browser wallet {op} failed: {}",
            result["error"].as_str().unwrap_or("invalid response")
        );
        Ok(result)
    }
}
impl Drop for BrowserPeer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
#[tokio::test]
#[ignore = "requires a loopback CDK mint"]
async fn adding_the_missing_amount_is_enough_to_pay() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose an isolated test mint")?;
    let dir = tempfile::tempdir()?;
    let buyer = Wallet::open(dir.path(), &super::super::generate_seed()).await?;
    let trade = crate::escrow::parse_trade_id(&"ab".repeat(32))?;
    let terms = Terms {
        mint: mint.clone(),
        sats: 24,
        buyer_key: public(&buyer).await?,
        seller_key: SecretKey::generate().public_key(),
        provider: Provider::authorize(
            &nostr::Keys::generate(),
            trade,
            SecretKey::generate().public_key(),
        ),
        refund_at: None,
        refund_key: None,
    };
    let missing = |error: anyhow::Error| -> Result<u64> {
        let text = error.to_string();
        let sats = text
            .strip_prefix("Not enough money in this wallet. Add ")
            .and_then(|rest| rest.strip_suffix(" sats"))
            .with_context(|| format!("Unexpected error: {text}"))?;
        Ok(sats.parse()?)
    };
    let preview = || call(&buyer, "preview_fund", json!({"terms":terms}));
    let sats = missing(preview().await.expect_err("an empty wallet cannot pay"))?;
    let direct = missing(
        buyer
            .preview_send(&mint, 24, "native-order:short")
            .await
            .err()
            .context("an empty wallet cannot send")?,
    )?;
    ensure!(sats == direct, "Both ways to pay need the same balance");
    // Money added in two rounds leaves the most small coins, which cost the most.
    let first = buyer.top_up(&mint, 11).await?.amount;
    for amount in [first, 0] {
        let have = if amount == 0 {
            let more = missing(preview().await.expect_err("eleven sats are not enough"))?;
            buyer.top_up(&mint, more).await?;
            first + more
        } else {
            first
        };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        while buyer.snapshot(true).await?.test_sats < have {
            ensure!(
                tokio::time::Instant::now() < deadline,
                "Test funds unavailable"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    }
    let review = preview().await?;
    ensure!(
        review["max_total"].as_u64().context("total")? >= 24,
        "Invalid review"
    );
    Ok(())
}
#[tokio::test]
#[ignore = "requires a loopback CDK mint and the locked browser dependencies"]
async fn native_wallet_escrow_interoperates_with_browser_both_directions() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose an isolated test mint")?;
    let dir = tempfile::tempdir()?;
    let mut web = BrowserPeer::start()?;
    let native = Wallet::open(dir.path(), &super::super::generate_seed()).await?;
    let id = "ab".repeat(32);
    web.action("topup_fixture", json!({"amount":256}), &id)?;
    native.top_up(&mint, 256).await?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while native.snapshot(true).await?.test_sats < 256 {
        ensure!(
            tokio::time::Instant::now() < deadline,
            "Test funds unavailable"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    for browser_is_funder in [true, false] {
        let id = if browser_is_funder { "cd" } else { "ef" }.repeat(32);
        let native_action = |op: &str, mut data: Value| {
            data["op"] = op.into();
            data["trade_id"] = id.clone().into();
            let w = &native;
            async move {
                Ok::<Value, anyhow::Error>(serde_json::from_str(
                    &w.escrow(&data.to_string()).await?,
                )?)
            }
        };
        let wk = serde_json::from_value(web.action("key", json!({}), &id)?["key"].clone())?;
        let nk = serde_json::from_value(native_action("key", json!({})).await?["key"].clone())?;
        let trade_bytes = crate::escrow::parse_trade_id(&id)?;
        let provider = Provider::authorize(
            &nostr::Keys::generate(),
            trade_bytes,
            SecretKey::generate().public_key(),
        );
        let terms = Terms {
            mint: mint.clone(),
            sats: 27,
            buyer_key: if browser_is_funder { wk } else { nk },
            seller_key: if browser_is_funder { nk } else { wk },
            provider,
            refund_at: None,
            refund_key: None,
        };
        let fund = json!({"terms":terms,"max_fee":7});
        let payment = if browser_is_funder {
            web.action("fund", fund, &id)?
        } else {
            native_action("fund", fund).await?
        };
        let mut data = json!({"terms":terms,"token":payment["token"],"direction":"release","recipient_key":terms.seller_key});
        let claiming = if browser_is_funder {
            native_action("prepare", data.clone()).await?
        } else {
            web.action("prepare", data.clone(), &id)?
        };
        data["swap"] = claiming["swap"].clone();
        let second = if browser_is_funder {
            web.action("cosign", data.clone(), &id)?
        } else {
            native_action("cosign", data.clone()).await?
        };
        data["swap"] = second["swap"].clone();
        let received = if browser_is_funder {
            native_action("complete", data).await?
        } else {
            web.action("complete", data, &id)?
        };
        ensure!(
            received["received"].as_u64().is_some_and(|s| s >= 27),
            "Cross-wallet payment failed"
        );
    }
    // A return the seller agrees to after asking for the payout, then a payer
    // who takes the money back alone once the agreed time has passed.
    for returned in [true, false] {
        let id = if returned { "a1" } else { "b2" }.repeat(32);
        let native_action = |op: &str, mut data: Value| {
            data["op"] = op.into();
            data["trade_id"] = id.clone().into();
            let w = &native;
            async move {
                Ok::<Value, anyhow::Error>(serde_json::from_str(
                    &w.escrow(&data.to_string()).await?,
                )?)
            }
        };
        let web_key: PublicKey =
            serde_json::from_value(web.action("key", json!({}), &id)?["key"].clone())?;
        let native_key: PublicKey =
            serde_json::from_value(native_action("key", json!({})).await?["key"].clone())?;
        let payer = if returned { web_key } else { native_key };
        let refund_at = crate::listing::now() + if returned { 3600 } else { 6 };
        let terms = Terms {
            mint: mint.clone(),
            sats: 21,
            buyer_key: payer,
            seller_key: if returned { native_key } else { web_key },
            provider: Provider::authorize(
                &nostr::Keys::generate(),
                crate::escrow::parse_trade_id(&id)?,
                SecretKey::generate().public_key(),
            ),
            refund_at: Some(refund_at),
            refund_key: Some(payer),
        };
        let fund = json!({"terms":terms,"max_fee":7});
        let payment = if returned {
            web.action("fund", fund, &id)?
        } else {
            native_action("fund", fund).await?
        };
        let action = |direction: &str, recipient: PublicKey| json!({"terms":terms,"token":payment["token"],"direction":direction,"recipient_key":recipient});
        let received = if returned {
            native_action("prepare", action("release", native_key)).await?;
            let mut data = action("refund", web_key);
            data["swap"] = web.action("prepare", data.clone(), &id)?["swap"].clone();
            data["swap"] = native_action("cosign", data.clone()).await?["swap"].clone();
            ensure!(
                native_action("prepare", action("release", native_key))
                    .await
                    .is_err(),
                "The seller kept a claim after agreeing to the return"
            );
            web.action("complete", data, &id)?
        } else {
            web.action("check", action("release", web_key), &id)?;
            let mut data = action("refund", native_key);
            data["swap"] = native_action("prepare", data.clone()).await?["swap"].clone();
            ensure!(
                native_action("complete", data.clone()).await.is_err(),
                "The payer took the money back early"
            );
            while crate::listing::now() <= refund_at + 1 {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            native_action("complete", data).await?
        };
        ensure!(received["received"].as_u64().is_some_and(|s| s >= 21));
    }
    Ok(())
}
#[tokio::test]
#[ignore = "requires an explicitly selected and freshly started loopback test mint"]
async fn native_wallet_escrow_fund_reopen_release_and_replay() -> Result<()> {
    let mint = crate::escrow::local_test_mint()
        .context("Select MARKET_ESCROW_TEST_MINT for this isolated test")?;
    let buy = tempfile::tempdir()?;
    let sell = tempfile::tempdir()?;
    let admin = tempfile::tempdir()?;
    let seed = super::super::generate_seed();
    let sellseed = super::super::generate_seed();
    let buyer = Wallet::open(buy.path(), &seed).await?;
    let seller = Wallet::open(sell.path(), &sellseed).await?;
    let provider = Wallet::open(admin.path(), &super::super::generate_seed()).await?;
    let t = Terms {
        mint: mint.clone(),
        sats: 63,
        buyer_key: public(&buyer).await?,
        seller_key: public(&seller).await?,
        provider: Provider::authorize(
            &nostr::Keys::generate(),
            [0xabu8; 32],
            public(&provider).await?,
        ),
        refund_at: None,
        refund_key: None,
    };
    buyer.top_up(&mint, 256).await?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while buyer.snapshot(true).await?.test_sats < 256 {
        ensure!(
            tokio::time::Instant::now() < deadline,
            "Test invoice was not credited"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let review = call(&buyer, "preview_fund", json!({"terms":t})).await?;
    ensure!(
        call(&provider, "fund", json!({"terms":t,"max_fee":10}))
            .await
            .is_err(),
        "Provider was allowed to fund"
    );
    ensure!(call(&buyer, "recover_funding", json!({"terms":t})).await? == json!({"token":null}));
    let args = json!({"terms":t,"max_fee":review["fee"]});
    let (first, retry, snapshot) = tokio::join!(
        call(&buyer, "fund", args.clone()),
        call(&buyer, "fund", args.clone()),
        buyer.snapshot(true)
    );
    let paid = first?;
    ensure!(retry? == paid);
    snapshot?;
    let token = paid["token"].as_str().context("Missing funded token")?;
    drop(buyer);
    let buyer = Wallet::open(buy.path(), &seed).await?;
    ensure!(
        call(&buyer, "fund", args).await? == paid,
        "Retry created another payment"
    );
    ensure!(call(&buyer, "recover_funding", json!({"terms":t})).await? == paid);
    let debit = 256 - buyer.snapshot(false).await?.test_sats;
    ensure!(
        debit
            <= review["max_total"]
                .as_u64()
                .context("Missing approved total")?,
        "Debit exceeded reviewed fee limit"
    );
    let check = call(&seller, "check", json!({"terms":t,"token":token})).await?;
    ensure!(check["amount"].as_u64().unwrap_or_default() >= 63);
    let base = json!({"terms":t,"token":token,"direction":"release"});
    let unsigned = call(&seller, "prepare", base.clone()).await?;
    let mut sig = base.clone();
    sig["swap"] = unsigned["swap"].clone();
    sig["recipient_key"] = json!(t.seller_key);
    ensure!(
        call(&seller, "complete", sig.clone()).await.is_err(),
        "A single signer spent the payment"
    );
    let mut wrong = sig.clone();
    wrong["recipient_key"] = json!(t.buyer_key);
    ensure!(
        call(&provider, "cosign", wrong).await.is_err(),
        "Signer ignored intended recipient"
    );
    let signed = call(&buyer, "cosign", sig.clone()).await?;
    sig["swap"] = signed["swap"].clone();
    drop(seller);
    let seller = Wallet::open(sell.path(), &sellseed).await?;
    let (first, retry, snapshot) = tokio::join!(
        call(&seller, "complete", sig.clone()),
        call(&seller, "complete", sig.clone()),
        seller.snapshot(true)
    );
    let done = first?;
    ensure!(retry? == done);
    snapshot?;
    let credited = done["received"].as_u64().context("No settled amount")?;
    let seller_wallet = seller.snapshot(false).await?;
    ensure!(credited >= 63 && seller_wallet.test_sats == credited);
    ensure!(seller_wallet.balances.len() == 1 && seller_wallet.balances[0].unit == "sat");
    ensure!(
        seller_wallet
            .activity
            .iter()
            .filter(|row| row.kind == "escrow_received"
                && row.amount == credited
                && row.operation_id.is_none())
            .count()
            == 1
    );
    let buyer_activity = buyer.snapshot(false).await?.activity;
    let deposits: Vec<_> = buyer_activity
        .iter()
        .filter(|row| row.kind == "escrow_funded")
        .collect();
    ensure!(
        deposits.len() == 1 && deposits[0].amount == t.sats && deposits[0].operation_id.is_none()
    );
    let operation = deposits[0].id.strip_prefix("escrow-").unwrap();
    ensure!(buyer.pending_token(operation).await.is_err());
    ensure!(buyer.reclaim(&mint, operation).await.is_err());
    ensure!(
        call(&buyer, "check", json!({"terms":t,"token":token}))
            .await
            .is_err(),
        "Spent token was accepted"
    );
    let outgoing = seller.send(&mint, 16).await?;
    ensure!(outgoing.amount == 16);
    drop(seller);
    let seller = Wallet::open(sell.path(), &sellseed).await?;
    let before = seller.snapshot(false).await?.test_sats;
    ensure!(
        call(&seller, "complete", sig).await? == done
            && seller.snapshot(false).await?.test_sats == before,
        "Settlement replay changed the balance"
    );
    Ok(())
}

/// The payment stands open on this device while the money moves to another one with the 12 words.
#[tokio::test]
#[ignore = "requires an explicitly selected and freshly started loopback test mint"]
async fn native_wallet_escrow_never_locks_money_that_moved() -> Result<()> {
    use super::super::words::wallet_seed;
    let mint = crate::escrow::local_test_mint().context("Select MARKET_ESCROW_TEST_MINT")?;
    let words = crate::recovery::generate()?;
    let [owner, phone] = [(); 2].map(|()| nostr::Keys::generate().public_key().to_hex());
    let folders = [(); 4].map(|()| tempfile::tempdir().unwrap());
    let open = async |at: usize, seed: &str| Wallet::open(folders[at].path(), seed).await;
    let old = open(0, &wallet_seed(&words, &owner, &owner)?).await?;
    let new = open(1, &wallet_seed(&words, &owner, &phone)?).await?;
    let provider = open(2, &super::super::generate_seed()).await?;
    let seller = open(3, &super::super::generate_seed()).await?;
    old.top_up(&mint, 128).await?;
    for _ in 0..150 {
        if old.snapshot(true).await?.test_sats == 128 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let terms = Terms {
        mint: mint.clone(),
        sats: 63,
        buyer_key: public(&old).await?,
        seller_key: public(&seller).await?,
        provider: Provider::authorize(
            &nostr::Keys::generate(),
            [0xab; 32],
            public(&provider).await?,
        ),
        refund_at: None,
        refund_key: None,
    };
    let review = call(&old, "preview_fund", json!({"terms":terms})).await?;
    let came = new.collect_from_words(&words, &[owner], &[mint]).await?;
    ensure!(came.amount > 100, "{came:?}");
    let args = json!({"terms":terms,"max_fee":review["max_total"]});
    let refused = call(&old, "fund", args).await.err().context("Locked")?;
    let refused = format!("{refused:#}");
    ensure!(refused.contains("used on another device"), "{refused}");
    ensure!(old.snapshot(false).await?.test_sats == 0);
    // Nothing was started, so there is nothing to bring back.
    let left = call(&old, "recover_funding", json!({"terms":terms})).await?;
    ensure!(left == json!({"token":null}), "{left}");
    Ok(())
}

/// A phone that goes offline, or an app that is closed, while the money is being locked.
#[tokio::test]
#[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint, and MARKET_ESCROW_TEST_MINT to a free loopback port"]
async fn local_mint_locked_payment_survives_a_lost_answer() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose a free loopback port")?;
    let line = Line::new(&mint, &std::env::var("MARKET_TEST_MINT_URL")?).await?;
    let dir = tempfile::tempdir()?;
    let seed = super::super::generate_seed();
    let buyer = Wallet::open(dir.path(), &seed).await?;
    buyer.top_up(&mint, 256).await?;
    for _ in 0..120 {
        if buyer.snapshot(true).await?.test_sats == 256 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    ensure!(buyer.snapshot(false).await?.test_sats == 256);
    let agreed = async |wallet: &Wallet, trade: &str| -> Result<Value> {
        let key = call_for(wallet, trade, "key", json!({})).await?;
        Ok(json!(Terms {
            mint: mint.clone(),
            // With this mint's fee 23 would do for two coins, but it takes four: 24 have to be locked.
            sats: 22,
            buyer_key: serde_json::from_value(key["key"].clone())?,
            seller_key: SecretKey::generate().public_key(),
            provider: Provider::authorize(
                &nostr::Keys::generate(),
                crate::escrow::parse_trade_id(trade)?,
                SecretKey::generate().public_key(),
            ),
            refund_at: None,
            refund_key: None,
        }))
    };
    // The mint locked the money, and nobody heard of it before the app was closed.
    let trade = "ab".repeat(32);
    let terms = agreed(&buyer, &trade).await?;
    let review = call(&buyer, "preview_fund", json!({"terms":terms})).await?;
    ensure!(review["started"].is_null());
    line.cut(ANSWER);
    let pay = call(
        &buyer,
        "fund",
        json!({"terms":terms,"max_fee":review["fee"]}),
    );
    let lost = tokio::time::timeout(Duration::from_secs(20), pay).await;
    ensure!(!matches!(lost, Ok(Ok(_))), "The answer was not lost");
    drop(buyer);
    line.cut(0);
    let buyer = Wallet::open(dir.path(), &seed).await?;
    buyer.snapshot(true).await?;
    let started = call(&buyer, "preview_fund", json!({"terms":terms})).await?;
    ensure!(started["started"] == true && started["max_total"] == review["max_total"]);
    let found = call(&buyer, "recover_funding", json!({"terms":terms})).await?;
    let token: Token = found["token"]
        .as_str()
        .context("The locked payment is lost")?
        .parse()?;
    ensure!(token.value()?.to_u64() == 24);
    let left = 256 - review["max_total"].as_u64().context("total")?;
    ensure!(buyer.snapshot(true).await?.test_sats == left);
    ensure!(call(&buyer, "recover_funding", json!({"terms":terms})).await? == found);
    let args = json!({"terms":terms,"max_fee":review["fee"]});
    ensure!(call(&buyer, "fund", args).await? == found, "Paid twice");

    // This one never got there. Pressing again pays it once; calling it off frees the money.
    let trade = "cd".repeat(32);
    let terms = agreed(&buyer, &trade).await?;
    let review = call_for(&buyer, &trade, "preview_fund", json!({"terms":terms})).await?;
    let args = json!({"terms":terms,"max_fee":review["fee"]});
    line.cut(PAYMENT);
    let pay = call_for(&buyer, &trade, "fund", args.clone());
    let lost = tokio::time::timeout(Duration::from_secs(20), pay).await;
    ensure!(!matches!(lost, Ok(Ok(_))), "The payment went out");
    drop(buyer);
    line.cut(0);
    let buyer = Wallet::open(dir.path(), &seed).await?;
    let open_trade = json!({"terms":terms});
    let none = call_for(&buyer, &trade, "recover_funding", open_trade).await?;
    ensure!(none == json!({"token":null}));
    ensure!(
        buyer.snapshot(true).await?.test_sats < left,
        "Still set aside"
    );
    let over = json!({"terms":terms,"over":true});
    let soon = call_for(&buyer, &trade, "recover_funding", over.clone()).await?;
    ensure!(soon == json!({"token":null,"waiting":true}), "{soon}");
    let mut row = buyer.escrow_load(&trade).await?;
    let request = row.funding.as_mut().and_then(|f| f.request.as_mut());
    request.context("No saved payment")?.sent_at -= 120;
    buyer.escrow_save(&trade, &row).await?;
    let freed = call_for(&buyer, &trade, "recover_funding", over).await?;
    ensure!(freed == json!({"token":null}));
    ensure!(buyer.snapshot(true).await?.test_sats == left, "Money kept");
    // The same trade can be paid after all, with new coins.
    let again = call_for(&buyer, &trade, "fund", args).await?;
    ensure!(again["token"].is_string());
    let rest = left - review["max_total"].as_u64().context("total")?;
    ensure!(buyer.snapshot(true).await?.test_sats == rest);
    Ok(())
}

/// The same for an ordinary payment of an order, which has a name so that pressing again never pays twice.
#[tokio::test]
#[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint, and MARKET_ESCROW_TEST_MINT to a free loopback port"]
async fn local_mint_direct_payment_survives_a_lost_answer() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose a free loopback port")?;
    let line = Line::new(&mint, &std::env::var("MARKET_TEST_MINT_URL")?).await?;
    let dir = tempfile::tempdir()?;
    let seed = super::super::generate_seed();
    let mut buyer = Wallet::open(dir.path(), &seed).await?;
    buyer.top_up(&mint, 4096).await?;
    for _ in 0..120 {
        if buyer.snapshot(true).await?.test_sats == 4096 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    // Earlier versions of the app left all of it to the wallet library.
    for (turn, (cut, restart, earlier)) in [
        (ANSWER, true, false),
        (ANSWER, false, false),
        (PAYMENT, true, false),
        (PAYMENT, false, false),
        (ANSWER, true, true),
        (PAYMENT, true, true),
    ]
    .into_iter()
    .enumerate()
    {
        let order = format!("order-{turn}");
        let had = buyer.snapshot(true).await?.test_sats;
        // Coins that fit are handed over as they are. Without small ones, the mint has to change a big one first.
        let wallet = buyer.mint_wallet(&mint).await?;
        let coins = wallet.get_unspent_proofs().await?;
        let (small, big): (Vec<_>, Vec<_>) =
            (coins.into_iter()).partition(|coin| coin.amount.to_u64() < 32);
        assert!(!big.is_empty());
        let small = small.iter().map(|coin| coin.y());
        let small: Vec<_> = small.collect::<Result<_, _>>()?;
        let store = &wallet.localstore;
        if !small.is_empty() {
            store
                .update_proofs_state(small.clone(), cashu::State::Reserved)
                .await?;
        }
        let review = buyer.preview_send(&mint, 20, &order).await?;
        line.cut(cut);
        if earlier {
            let service = &buyer.service;
            let pay = service.send_payment_token_reviewed(&mint, 20, review.fee_sat, &order);
            pay.await.unwrap_err();
        } else {
            let paid = buyer.send_reviewed(&mint, 20, review.fee_sat, &order).await;
            // The coins that came are enough to pay with, so nobody has to press again.
            assert_eq!(paid.is_ok(), cut == ANSWER, "turn {turn}");
        }
        if restart {
            drop(buyer);
            buyer = Wallet::open(dir.path(), &seed).await?;
        }
        line.cut(0);
        // Nothing is lost, and the order can be paid, once.
        buyer.snapshot(true).await?;
        let review = buyer.preview_send(&mint, 20, &order).await?;
        let pay = || buyer.send_reviewed(&mint, 20, review.fee_sat, &order);
        let (paid, again) = (pay().await?, pay().await?);
        assert_eq!((paid.amount, &paid.token), (20, &again.token));
        let aside = wallet.get_proofs_with(Some(vec![cashu::State::Reserved]), None);
        let aside = aside.await?;
        let aside = aside.iter().map(|coin| coin.y());
        let mut aside: Vec<_> = aside.collect::<Result<_, _>>()?;
        aside.retain(|y| small.contains(y));
        if !aside.is_empty() {
            store
                .update_proofs_state(aside, cashu::State::Unspent)
                .await?;
        }
        let left = buyer.snapshot(true).await?.test_sats;
        assert!(left < had && left + 24 >= had, "turn {turn}: {had} {left}");
        let shop = tempfile::tempdir()?;
        let shop = Wallet::open(shop.path(), &super::super::generate_seed()).await?;
        assert!(shop.receive(&paid.token, &mint).await?.amount > 15);
    }
    // All that is left is real money, less the fees for its many small coins.
    let all = buyer.snapshot(true).await?.test_sats;
    let sent = buyer.send(&mint, all - 60).await?;
    let shop = tempfile::tempdir()?;
    let shop = Wallet::open(shop.path(), &super::super::generate_seed()).await?;
    assert!(shop.receive(&sent.token, &mint).await?.amount + 100 > all);
    Ok(())
}

/// A payment of an order that was cancelled, or got another price, before anybody was given its code.
#[tokio::test]
#[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint, and MARKET_ESCROW_TEST_MINT to a free loopback port"]
async fn local_mint_unsent_payment_survives_a_lost_answer() -> Result<()> {
    use crate::wallet::BroughtBack::{Came, Here};
    let mint = crate::escrow::local_test_mint().context("Choose a free loopback port")?;
    let line = Line::new(&mint, &std::env::var("MARKET_TEST_MINT_URL")?).await?;
    for cut in [0, ANSWER, PAYMENT] {
        let dir = tempfile::tempdir()?;
        let seed = super::super::generate_seed();
        let mut buyer = Wallet::open(dir.path(), &seed).await?;
        assert!(!buyer.is_unsent("order").await?);
        assert_eq!(buyer.bring_back("order").await?, Here);
        for had in [4096, 8192] {
            buyer.top_up(&mint, 4096).await?;
            for _ in 0..120 {
                if buyer.snapshot(true).await?.test_sats == had {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
        // Without small coins the mint has to change a big one.
        let wallet = buyer.mint_wallet(&mint).await?;
        let mut small = wallet.get_unspent_proofs().await?;
        small.retain(|coin| coin.amount.to_u64() < 1024);
        let small: Vec<_> = small
            .iter()
            .map(|coin| coin.y())
            .collect::<Result<_, _>>()?;
        let store = &wallet.localstore;
        store
            .update_proofs_state(small.clone(), cashu::State::Reserved)
            .await?;
        let review = buyer.preview_send(&mint, 700, "order").await?;
        assert!(!buyer.is_unsent("order").await?);
        line.cut(cut);
        let service = &buyer.service;
        let pay = service.send_payment_token_reviewed(&mint, 700, review.fee_sat, "order");
        assert_eq!(pay.await.is_ok(), cut == 0);
        store
            .update_proofs_state(small, cashu::State::Unspent)
            .await?;
        drop(buyer);
        buyer = Wallet::open(dir.path(), &seed).await?;
        assert!(buyer.is_unsent("order").await?);
        // Looking for lost coins needs nothing that is cut off here.
        if cut == 0 {
            line.cut(PAYMENT);
            assert!(buyer.bring_back("order").await.is_err());
            assert!(buyer.is_unsent("order").await?);
            line.cut(0);
        }
        match buyer.bring_back("order").await? {
            Came(back) => assert!(cut == 0 && back > 690, "{cut} {back}"),
            other => assert!(cut != 0 && other == Here, "{cut} {other:?}"),
        }
        line.cut(0);
        assert!(!buyer.is_unsent("order").await?);
        assert_eq!(buyer.bring_back("order").await?, Here);
        let has = buyer.snapshot(true).await?.test_sats;
        assert!((8176..=8192).contains(&has), "{cut}: {has}");
        // All of it is real, and the order can still be paid.
        let review = buyer.preview_send(&mint, 700, "order").await?;
        assert!(!review.existing);
        let paid = (buyer.send_reviewed(&mint, 700, review.fee_sat, "order")).await?;
        let rest = buyer.send(&mint, has - 760).await?;
        let shop = tempfile::tempdir()?;
        let shop = Wallet::open(shop.path(), &super::super::generate_seed()).await?;
        assert!(shop.receive(&paid.token, &mint).await?.amount > 690);
        assert!(shop.receive(&rest.token, &mint).await?.amount + 800 > has);
        // Money that somebody has does not come back.
        assert!(buyer.bring_back("order").await.is_err());
    }
    Ok(())
}

/// Money that came although the answer got lost is never called somebody else's.
#[tokio::test]
#[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint, and MARKET_ESCROW_TEST_MINT to a free loopback port"]
async fn local_mint_collecting_survives_a_lost_answer() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose a free loopback port")?;
    let line = Line::new(&mint, &std::env::var("MARKET_TEST_MINT_URL")?).await?;
    let (one, two) = (tempfile::tempdir()?, tempfile::tempdir()?);
    let (seed, other) = (super::super::generate_seed(), super::super::generate_seed());
    let mut buyer = Wallet::open(one.path(), &seed).await?;
    let mut shop = Wallet::open(two.path(), &other).await?;
    buyer.top_up(&mint, 4096).await?;
    for _ in 0..120 {
        if buyer.snapshot(true).await?.test_sats == 4096 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    for (cut, restart) in [(ANSWER, false), (ANSWER, true), (PAYMENT, true)] {
        let turn = format!("cut {cut} restart {restart}");
        // The seller collects.
        let had = shop.snapshot(true).await?.test_sats;
        let sent = buyer.send(&mint, 100).await?;
        line.cut(cut);
        let first = shop.receive(&sent.token, &mint).await;
        if restart {
            drop(shop);
            shop = Wallet::open(two.path(), &other).await?;
        }
        line.cut(0);
        if restart {
            shop.snapshot(true).await?;
        }
        let came = match first {
            Ok(got) => got.amount,
            Err(_) => shop.receive(&sent.token, &mint).await?.amount,
        };
        assert!(came > 90 && came <= 100, "{turn}: {came}");
        assert_eq!(shop.snapshot(true).await?.test_sats, had + came, "{turn}");
        // A code that somebody else used stays used, also after a try that was cut off.
        let lost = shop.receive(&sent.token, &mint).await.err();
        let lost = lost.context("Collected twice")?.to_string();
        assert!(lost.contains("already spent"), "{turn}: {lost}");
        let lost = buyer.take_back(&sent.token, &mint).await.err();
        assert!(lost.is_some_and(|lost| lost.to_string().contains("already spent")));
        let sent = buyer.send(&mint, 60).await?;
        line.cut(PAYMENT);
        assert!(shop.receive(&sent.token, &mint).await.is_err());
        line.cut(0);
        let third = tempfile::tempdir()?;
        let third = Wallet::open(third.path(), &super::super::generate_seed()).await?;
        third.receive(&sent.token, &mint).await?;
        let lost = shop.receive(&sent.token, &mint).await.err();
        let lost = lost.context("Took somebody else's money")?.to_string();
        assert!(lost.contains("already spent"), "{turn}: {lost}");
        assert_eq!(shop.snapshot(true).await?.test_sats, had + came, "{turn}");

        // The buyer takes a payment back.
        let had = buyer.snapshot(true).await?.test_sats;
        let sent = buyer.send(&mint, 200).await?;
        line.cut(cut);
        let first = buyer.take_back(&sent.token, &mint).await;
        if restart {
            drop(buyer);
            buyer = Wallet::open(one.path(), &seed).await?;
        }
        line.cut(0);
        if restart {
            buyer.snapshot(true).await?;
        }
        let back = match first {
            Ok(back) => back,
            Err(_) => buyer.take_back(&sent.token, &mint).await?,
        };
        assert!(back > 185 && back <= 200, "{turn}: {back}");
        assert_eq!(buyer.take_back(&sent.token, &mint).await?, back, "{turn}");
        let now = buyer.snapshot(true).await?;
        assert!(now.test_sats <= had && now.test_sats + 24 > had, "{turn}");
        let row = now.activity.iter().find(|row| row.amount == 200);
        let row = row.context("The payment is not listed")?;
        assert_eq!((row.status.as_str(), row.back), ("reclaimed", Some(back)));
    }
    // All of it is real.
    let rest = buyer.snapshot(true).await?.test_sats - 60;
    let sent = buyer.send(&mint, rest).await?;
    assert!(shop.receive(&sent.token, &mint).await?.amount + 60 > rest);
    Ok(())
}

/// Coins that the mint holds on to make room for another payment, and come back when it lets go of them.
#[tokio::test]
#[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint, and MARKET_ESCROW_TEST_MINT to a free loopback port"]
async fn local_mint_held_payment_survives_a_lost_answer() -> Result<()> {
    let mint = crate::escrow::local_test_mint().context("Choose a free loopback port")?;
    let line = Line::new(&mint, &std::env::var("MARKET_TEST_MINT_URL")?).await?;
    for cut in [PAYMENT, ANSWER] {
        let dir = tempfile::tempdir()?;
        let buyer = Wallet::open(dir.path(), &super::super::generate_seed()).await?;
        for had in [4096, 8192] {
            buyer.top_up(&mint, 4096).await?;
            for _ in 0..120 {
                if buyer.snapshot(true).await?.test_sats == had {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
        // Without small coins the mint has to change a big one first.
        let wallet = buyer.mint_wallet(&mint).await?;
        let mut small = wallet.get_unspent_proofs().await?;
        small.retain(|coin| coin.amount.to_u64() < 1024);
        let small: Vec<_> = small
            .iter()
            .map(|coin| coin.y())
            .collect::<Result<_, _>>()?;
        let store = &wallet.localstore;
        store
            .update_proofs_state(small, cashu::State::Reserved)
            .await?;
        let had = buyer.snapshot(true).await?.test_sats;
        let review = buyer.preview_send(&mint, 700, "one").await?;
        line.cut(cut);
        line.hold(true);
        let pay = || buyer.send_reviewed(&mint, 700, review.fee_sat, "one");
        assert!(pay().await.is_err());
        line.cut(0);
        let error = pay().await.err().context("Paid with held coins")?;
        let error = error.to_string();
        assert!(error.contains("still working on this"), "{error}");
        buyer.a_minute_later(&mint).await?;
        let review = buyer.preview_send(&mint, 700, "one").await?;
        let pay = || buyer.send_reviewed(&mint, 700, review.fee_sat, "one");
        let (paid, again) = (pay().await?, pay().await?);
        assert_eq!((paid.amount, &paid.token), (700, &again.token));
        let held = buyer.snapshot(true).await?;
        let rows = held.activity.iter().filter(|row| row.kind == "held");
        assert_eq!(rows.map(|row| row.amount).collect::<Vec<_>>(), [700]);
        line.hold(false);
        let free = buyer.snapshot(true).await?;
        assert!(free.activity.iter().all(|row| row.kind != "held"));
        let fees = had - 700 - free.test_sats;
        assert!(
            free.test_sats > held.test_sats && fees < 48,
            "{cut}: {fees}"
        );
        let shop = tempfile::tempdir()?;
        let shop = Wallet::open(shop.path(), &super::super::generate_seed()).await?;
        assert!(shop.receive(&paid.token, &mint).await?.amount > 650);
    }
    Ok(())
}
