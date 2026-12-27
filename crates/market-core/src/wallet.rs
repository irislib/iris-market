//! Optional native Cashu adapter. Account snapshots never contain wallet state.
//! Platform callers own the independent 64-byte seed in secure storage, scoped
//! by owner and device. This module never derives money keys from Nostr keys.
mod arriving;
mod browser;
mod counting;
mod escrow;
mod sending;
mod shortfall;
mod words;
use anyhow::{Context, Result, bail, ensure};
pub use browser::{Collected, is_browser_backup};
use cashu::{CurrencyUnit, Token};
use cashu_service::{CashuWalletSeedStore, CashuWalletService};
pub use counting::Checked;
use nostr::PublicKey;
use rand::{RngCore, rngs::OsRng};
pub use sending::BroughtBack;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    num::NonZeroU32,
    path::{Path, PathBuf},
    str::FromStr,
    sync::Arc,
};
pub use words::{mints_to_search, wallet_is_from_words, wallet_seed};
use zeroize::Zeroizing;

const MAX_TOKEN_BYTES: usize = 2 * 1024 * 1024;
/// How many seconds lie at least between two looks for a paid invoice, while a page asks for it.
const LOOK_AGAIN: u64 = 4;
pub const TEST_MINT: &str = "https://testnut.cashu.space";
fn test_mint(mint: &str) -> bool {
    mint.trim_end_matches('/') == TEST_MINT || mint.starts_with("http://127.0.0.1:")
}

#[derive(Serialize)]
pub struct Balance {
    pub mint: String,
    pub test_only: bool,
    pub unit: String,
    pub amount: u64,
}
#[derive(Clone, Serialize)]
pub struct Activity {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub mint: String,
    pub test_only: bool,
    pub amount: u64,
    pub fee: Option<u64>,
    pub created_at: u64,
    pub operation_id: Option<String>,
    /// How much of a payment that was taken back came in again, after fees.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub back: Option<u64>,
}
#[derive(Serialize)]
pub struct WalletSnapshot {
    pub balances: Vec<Balance>,
    pub total_sats: u64,
    pub test_sats: u64,
    pub activity: Vec<Activity>,
    pub warning_count: usize,
    pub review_required: bool,
    /// Why a backup cannot take this wallet's place, or none when nothing would be lost.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keeps: Option<Keeps>,
    /// Only in the answer to the refresh that checked a restored wallet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<Checked>,
}
/// What a wallet still holds that a restored backup would replace.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Keeps {
    Money,
    Unfinished,
    /// The keys of a protected order come from this wallet only.
    Protected,
}
/// A code for adding money that nobody paid holds nothing. A payment somebody can still use, or take back, does.
fn keeps(balances: &[Balance], activity: &[Activity], protected: bool) -> Option<Keeps> {
    if balances.iter().any(|balance| balance.amount > 0) {
        Some(Keeps::Money)
    } else if activity
        .iter()
        .any(|entry| entry.status == "pending" && entry.kind != "top_up")
    {
        Some(Keeps::Unfinished)
    } else {
        protected.then_some(Keeps::Protected)
    }
}
#[derive(Serialize)]
pub struct TokenPreview {
    pub mint: String,
    pub test_only: bool,
    pub amount: u64,
    pub unit: String,
}
#[derive(Serialize)]
pub struct TopUp {
    /// Names the entry in the activity that is complete once this money has arrived.
    pub id: Option<String>,
    pub mint: String,
    pub test_only: bool,
    pub amount: u64,
    pub invoice: String,
    pub expires_at: u64,
}
/// A private result of an explicit send action. Never include it in snapshots,
/// tracing, analytics or public Nostr events; only the user may share this token.
#[derive(Serialize)]
pub struct SentToken {
    pub mint: String,
    pub test_only: bool,
    pub amount: u64,
    pub fee: u64,
    pub operation_id: String,
    pub token: String,
}

fn redact_activity(entry: cashu_service::CashuWalletActivityEntry) -> Activity {
    use cashu_service::{CashuWalletActivityKind as Kind, CashuWalletActivityStatus as Status};
    Activity {
        id: entry.id,
        kind: match entry.kind {
            Kind::TopUp => "top_up",
            Kind::LightningPayment => "lightning_payment",
            Kind::TokenSend => "token_send",
            Kind::TokenReceive => "token_receive",
            // Market imports signed payment proofs only when completing an escrow payout.
            Kind::ChannelCollect => "escrow_received",
        }
        .into(),
        status: match entry.status {
            Status::Pending => "pending",
            Status::Complete => "complete",
            Status::Reclaimed => "reclaimed",
            Status::Expired => "expired",
        }
        .into(),
        test_only: test_mint(&entry.mint_url),
        mint: entry.mint_url,
        amount: entry.amount_sat,
        fee: entry.fee_sat,
        created_at: entry.created_at_unix,
        operation_id: entry.operation_id,
        back: None,
        // Never forward the service's token, invoice, quote ID or proofs.
    }
}

pub struct Wallet {
    service: CashuWalletService,
    database_path: PathBuf,
    escrow_database: tokio::sync::OnceCell<Arc<cdk_sqlite::WalletSqliteDatabase>>,
    // Serializes the core wallet and escrow CDK operations against the same database.
    operation: tokio::sync::Mutex<()>,
    // Serializes read-modify-write updates to shared KV blobs during concurrent mint checks.
    kv_update: tokio::sync::Mutex<()>,
    developer_mint: Option<String>,
    seed: Zeroizing<[u8; 64]>,
    /// Mints that were asked whether this wallet's count is behind.
    counted: tokio::sync::Mutex<std::collections::HashSet<String>>,
    /// Decrypted escrow funding summaries, invalidated on `escrow_save`.
    escrow_activity_cache: tokio::sync::Mutex<Option<Vec<Activity>>>,
}
struct FixedSeedStore(Zeroizing<[u8; 64]>);
impl CashuWalletSeedStore for FixedSeedStore {
    fn load_seed(&self) -> Result<Option<[u8; 64]>> {
        Ok(Some(*self.0))
    }
    fn store_seed(&self, seed: &[u8; 64]) -> Result<()> {
        ensure!(seed == &*self.0, "Wallet recovery key does not match");
        Ok(())
    }
}

pub fn wallet_directory(base: &Path, owner: &str, device: &str) -> Result<PathBuf> {
    let owner = PublicKey::parse(owner).context("Invalid wallet account")?;
    let device = PublicKey::parse(device).context("Invalid wallet device")?;
    Ok(base.join(owner.to_hex()).join(device.to_hex()))
}
/// Check before generating a seed. A missing secure seed for an existing wallet
/// must be a recovery error, never an opportunity to initialize over its funds.
pub fn has_wallet_data(directory: &Path) -> bool {
    cashu_service::cashu_wallet_database_exists(directory)
        || directory.join("cashu/seed-binding").exists()
}
pub fn generate_seed() -> String {
    let mut seed = Zeroizing::new([0u8; 64]);
    OsRng.fill_bytes(seed.as_mut());
    seed.iter().map(|byte| format!("{byte:02x}")).collect()
}
fn parse_seed(encoded: &str) -> Result<Zeroizing<[u8; 64]>> {
    ensure!(
        encoded.len() == 128 && encoded.is_ascii(),
        "Wallet recovery key must contain exactly 64 bytes"
    );
    let mut seed = Zeroizing::new([0u8; 64]);
    for (index, byte) in seed.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&encoded[index * 2..index * 2 + 2], 16)
            .context("Invalid wallet recovery key")?;
    }
    Ok(seed)
}
fn bind_seed(directory: &Path, seed: &[u8; 64]) -> Result<()> {
    let folder = directory.join("cashu");
    fs::create_dir_all(&folder)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700))?;
    }
    let mut hash = Sha256::new();
    hash.update(b"iris-market/cashu-seed-binding/v1");
    hash.update(seed);
    let expected = format!("{:x}", hash.finalize());
    let path = folder.join("seed-binding");
    if path.exists() {
        ensure!(
            fs::read_to_string(&path)? == expected,
            "Wallet recovery key does not match this wallet"
        );
        return Ok(());
    }
    ensure!(
        !cashu_service::cashu_wallet_database_exists(directory),
        "Existing wallet needs recovery; its seed binding is missing"
    );
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(mut file) => {
            file.write_all(expected.as_bytes())?;
            file.sync_data()?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            ensure!(
                fs::read_to_string(&path)? == expected,
                "Wallet recovery key does not match this wallet"
            );
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}
fn mint_url(value: &str) -> Result<String> {
    let url = url::Url::parse(value).context("Invalid mint address")?;
    ensure!(
        url.scheme() == "https"
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Use a secure mint address"
    );
    cashu_service::normalize_mint_url(value)
}
fn normalize_mint(value: &str, developer_mint: Option<&str>) -> Result<String> {
    if developer_mint == Some(value) {
        let url = url::Url::parse(value)?;
        ensure!(
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port().is_some()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none(),
            "Invalid local test mint"
        );
        return Ok(value.trim_end_matches('/').into());
    }
    mint_url(value)
}
/// The same payment code without the mint's extra signature proofs, which only matter offline, so its picture stays easy to scan.
pub fn short_token(encoded: &str) -> Result<String> {
    let mut token = Token::from_str(normalize_token(encoded)).context("Invalid ecash token")?;
    crate::messaging::shorten(&mut token);
    Ok(token.to_string())
}
/// The whole payment code in what somebody pasted or scanned, also from inside a message. One that was cut off does not count.
pub fn payment_code_in(text: &str) -> Option<String> {
    if text.len() > MAX_TOKEN_BYTES {
        return None;
    }
    text.match_indices("cashu").find_map(|(at, _)| {
        let rest = &text[at..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '=')))
            .unwrap_or(rest.len());
        Token::from_str(&rest[..end]).ok()?;
        Some(rest[..end].to_owned())
    })
}
/// The same for a Lightning invoice, whose own check digits tell whether it is whole.
pub fn invoice_in(text: &str) -> Option<String> {
    if text.len() > 16 * 1024 {
        return None;
    }
    let text = text.to_ascii_lowercase();
    text.match_indices("lnbc").find_map(|(at, _)| {
        let rest = &text[at..];
        let end = rest
            .find(|c: char| !c.is_ascii_alphanumeric())
            .unwrap_or(rest.len());
        let invoice = cashu::Bolt11Invoice::from_str(&rest[..end]).ok()?;
        Some(invoice.to_string())
    })
}
pub fn preview_token(encoded: &str) -> Result<TokenPreview> {
    // Only a development build knows a local test mint; a release always asks for a secure address.
    preview_token_with_mint(encoded, crate::escrow::local_test_mint().as_deref())
}
fn preview_token_with_mint(encoded: &str, developer_mint: Option<&str>) -> Result<TokenPreview> {
    ensure!(encoded.len() <= MAX_TOKEN_BYTES, "Ecash token is too large");
    let token = Token::from_str(normalize_token(encoded)).context("Invalid ecash token")?;
    ensure!(
        token
            .token_secrets()
            .iter()
            .all(|secret| !secret.to_string().trim_start().starts_with('[')),
        "Locked ecash spending conditions are not supported by this wallet"
    );
    ensure!(
        token.unit().unwrap_or_default() == CurrencyUnit::Sat,
        "This wallet accepts sats"
    );
    Ok(TokenPreview {
        test_only: test_mint(&token.mint_url()?.to_string()),
        mint: normalize_mint(&token.mint_url()?.to_string(), developer_mint)?,
        amount: token.value()?.to_u64(),
        unit: "sat".into(),
    })
}
impl Wallet {
    /// Seed was already saved/read back by Keychain or Keystore before this call.
    /// Opening alone does not recover quotes or contact a mint.
    pub async fn open(directory: &Path, encoded_seed: &str) -> Result<Self> {
        let seed = parse_seed(encoded_seed)?;
        bind_seed(directory, &seed)?;
        let backup_seed = Zeroizing::new(*seed);
        let service =
            CashuWalletService::open_with_seed_store(directory, Arc::new(FixedSeedStore(seed)))
                .await?;
        // Somebody waits while a payment goes on. Mints usually allow 60 requests a minute.
        let (at_once, per_minute) = (NonZeroU32::new(20), NonZeroU32::new(15));
        if let (Some(at_once), Some(per_minute)) = (at_once, per_minute) {
            service.set_request_budget(at_once, per_minute);
        }
        service.set_poll_interval(LOOK_AGAIN);
        Ok(Self {
            service,
            developer_mint: crate::escrow::local_test_mint(),
            database_path: cashu_service::cashu_wallet_db_path(directory),
            escrow_database: tokio::sync::OnceCell::new(),
            operation: tokio::sync::Mutex::new(()),
            kv_update: tokio::sync::Mutex::new(()),
            seed: backup_seed,
            counted: Default::default(),
            escrow_activity_cache: tokio::sync::Mutex::new(None),
        })
    }
    pub fn verify_seed(&self, encoded: &str) -> Result<()> {
        // Compare fingerprints instead of secret bytes when a second native screen reuses this wallet.
        let supplied = parse_seed(encoded)?;
        ensure!(
            Sha256::digest(&supplied[..]) == Sha256::digest(&self.seed[..]),
            "Wallet recovery key does not match this wallet"
        );
        Ok(())
    }
    pub async fn snapshot(&self, refresh: bool) -> Result<WalletSnapshot> {
        let _guard = self.operation.lock().await;
        // A refresh is an explicit Wallet action. CDK retains and recovers its
        // own durable operations; no separate generic Market outbox is used.
        let checked = if refresh {
            // The check after a restore says itself what is gone.
            let restored = self.service.restored_review_required();
            let mints = self.known_mints().await.unwrap_or_default();
            if mints.len() <= 1 {
                for mint in mints {
                    // Before the library lets go of what it does not know about. Without a connection it waits.
                    if restored {
                        let _ = Box::pin(self.settle(&mint, false)).await;
                    } else {
                        Box::pin(self.look_first(&mint)).await;
                    }
                }
            } else {
                // Run per-mint network checks concurrently (bounded) while shared KV writes serialize via `kv_update`.
                run_bounded(mints, 4, |mint| async move {
                    if restored {
                        let _ = Box::pin(self.settle(&mint, false)).await;
                    } else {
                        Box::pin(self.look_first(&mint)).await;
                    }
                })
                .await;
            }
            let checked = Box::pin(self.check_restored()).await?;
            Box::pin(self.keep_count()).await;
            checked
        } else {
            None
        };
        let recovery_warnings = if refresh {
            self.service.recover_startup_state().await.warnings.len()
        } else {
            0
        };
        let overview = self.service.load_wallet_overview(false).await?;
        let waiting = self.paid_only().await?;
        let mut activity: Vec<_> = self
            .service
            .load_wallet_activity()
            .await?
            .into_iter()
            .map(|entry| {
                // The invoice was paid, and the money is still on its way here.
                let waits = entry
                    .quote_id
                    .as_ref()
                    .is_some_and(|id| waiting.contains(id));
                let mut entry = redact_activity(entry);
                if waits && entry.kind == "top_up" {
                    entry.status = "pending".into();
                }
                entry
            })
            .collect();
        self.name_returned(&mut activity).await?;
        activity.extend(self.escrow_funding_activity().await?);
        activity.extend(self.used_activity().await?);
        activity.extend(self.held_activity().await?);
        activity.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        let balances: Vec<_> = overview
            .entries
            .iter()
            .filter(|entry| entry.unit == "sat")
            .map(|entry| Balance {
                test_only: test_mint(&entry.mint_url),
                mint: entry.mint_url.clone(),
                unit: entry.unit.clone(),
                amount: entry.balance,
            })
            .collect();
        Ok(WalletSnapshot {
            keeps: keeps(&balances, &activity, self.holds_escrow_keys(&[]).await?),
            total_sats: overview
                .entries
                .iter()
                .filter(|entry| entry.unit == "sat" && !test_mint(&entry.mint_url))
                .try_fold(0u64, |sum, entry| sum.checked_add(entry.balance))
                .context("Wallet balance is too large")?,
            test_sats: overview
                .entries
                .iter()
                .filter(|entry| entry.unit == "sat" && test_mint(&entry.mint_url))
                .try_fold(0u64, |sum, entry| sum.checked_add(entry.balance))
                .context("Test wallet balance is too large")?,
            balances,
            activity,
            warning_count: overview.warnings.len() + recovery_warnings,
            review_required: self.service.restored_review_required(),
            checked,
        })
    }
    pub async fn top_up(&self, mint: &str, amount: u64) -> Result<TopUp> {
        let _guard = self.operation.lock().await;
        ensure!(amount > 0, "Enter an amount");
        let quote = self
            .service
            .create_topup_quote(
                &normalize_mint(mint, self.developer_mint.as_deref())?,
                amount,
            )
            .await?;
        let entries = self.service.load_wallet_activity().await?;
        let mine = |entry: &&cashu_service::CashuWalletActivityEntry| {
            entry.quote_id.as_ref() == Some(&quote.quote_id)
        };
        Ok(TopUp {
            id: entries.iter().find(mine).map(|entry| entry.id.clone()),
            test_only: test_mint(&quote.mint_url),
            mint: quote.mint_url,
            amount: quote.amount,
            invoice: quote.payment_request,
            expires_at: quote.expiry_unix,
        })
    }
    pub async fn receive(&self, encoded: &str, approved_mint: &str) -> Result<TokenPreview> {
        let _guard = self.operation.lock().await;
        Box::pin(self.take_in(encoded, approved_mint)).await
    }
    async fn take_in(&self, encoded: &str, approved_mint: &str) -> Result<TokenPreview> {
        let preview = preview_token_with_mint(encoded, self.developer_mint.as_deref())?;
        ensure!(
            preview.mint == normalize_mint(approved_mint, self.developer_mint.as_deref())?,
            "Confirm the mint before receiving this token"
        );
        // New coins need secrets that no mint has seen, also before the owner has checked a restored wallet.
        if self.service.restored_review_required() {
            self.count_on().await?;
        }
        let token = normalize_token(encoded);
        let swap = async {
            let received = match self.service.receive_payment_token(token).await {
                // The same wallet was used somewhere else, so the mint has seen the next coins. Nothing has moved yet.
                Err(error) if signed_before(&error) => {
                    self.repair(&preview.mint).await?;
                    self.note_arriving(&preview.mint, token, true).await?;
                    self.service.receive_payment_token(token).await
                }
                other => other,
            };
            Ok(received.map_err(used)?.amount_sat)
        };
        let amount = Box::pin(self.arriving(&preview.mint, token, swap)).await?;
        Ok(TokenPreview { amount, ..preview })
    }
    pub async fn send(&self, mint: &str, amount: u64) -> Result<SentToken> {
        let _guard = self.operation.lock().await;
        ensure!(amount > 0, "Enter an amount");
        let mint = normalize_mint(mint, self.developer_mint.as_deref())?;
        Box::pin(self.look_first(&mint)).await;
        let payment = Box::pin(self.pay_whole(&mint, amount)).await?;
        Ok(SentToken {
            test_only: test_mint(&payment.mint_url),
            mint: payment.mint_url,
            amount: payment.amount_sat,
            fee: payment.send_fee_sat,
            operation_id: payment.operation_id,
            token: payment.token,
        })
    }
    pub async fn preview_send(
        &self,
        mint: &str,
        amount: u64,
        request_id: &str,
    ) -> Result<cashu_service::CashuSendReview> {
        let _guard = self.operation.lock().await;
        let mint = normalize_mint(mint, self.developer_mint.as_deref())?;
        Box::pin(self.look_first(&mint)).await;
        self.start_over(request_id).await?;
        match self
            .service
            .preview_payment_token_reviewed(&mint, amount, request_id)
            .await
        {
            Err(error) => Err(self.explain_shortfall(&mint, amount, error).await),
            review => review,
        }
    }
    /// Reviews sending money back: all of it, or what is left of it after payment fees.
    pub async fn preview_refund(
        &self,
        mint: &str,
        amount: u64,
        request_id: &str,
    ) -> Result<cashu_service::CashuSendReview> {
        let whole = match self.preview_send(mint, amount, request_id).await {
            Err(error) => error,
            review => return review,
        };
        let least = crate::orders::least_refund(amount);
        let text = format!("{whole:#}");
        if text.contains("different terms") {
            // Already started with another amount; looking that up asks nobody.
            for amount in (least..amount).rev() {
                match self.preview_send(mint, amount, request_id).await {
                    Err(error) if format!("{error:#}").contains("different terms") => {}
                    review => return review,
                }
            }
        }
        if !text.contains("Not enough money in this wallet") {
            return Err(whole);
        }
        let normal = normalize_mint(mint, self.developer_mint.as_deref())?;
        let affordable = self.spendable(&normal).await?.min(amount - 1);
        // Splitting the coins can cost a little more than spending them.
        for amount in (least.max(affordable.saturating_sub(2))..=affordable).rev() {
            if let Ok(review) = self.preview_send(mint, amount, request_id).await {
                return Ok(review);
            }
        }
        Err(whole)
    }
    pub async fn send_reviewed(
        &self,
        mint: &str,
        amount: u64,
        max_fee: u64,
        request_id: &str,
    ) -> Result<SentToken> {
        let _guard = self.operation.lock().await;
        let mint = normalize_mint(mint, self.developer_mint.as_deref())?;
        let payment = Box::pin(self.pay(&mint, amount, max_fee, request_id)).await?;
        Ok(SentToken {
            test_only: test_mint(&payment.mint_url),
            mint: payment.mint_url,
            amount: payment.amount_sat,
            fee: payment.send_fee_sat,
            operation_id: payment.operation_id,
            token: payment.token,
        })
    }
    pub async fn preview_lightning(
        &self,
        mint: &str,
        invoice: &str,
    ) -> Result<cashu_service::CashuLightningReview> {
        let _guard = self.operation.lock().await;
        ensure!(
            !test_mint(mint) || self.developer_mint.as_deref() == Some(mint),
            "Test invoices must not be paid with real Lightning funds"
        );
        let mint = normalize_mint(mint, self.developer_mint.as_deref())?;
        Box::pin(self.look_first(&mint)).await;
        self.service
            .preview_lightning_payment_reviewed(&mint, invoice)
            .await
    }
    pub async fn pay_lightning(
        &self,
        mint: &str,
        quote_id: &str,
        max_fee: u64,
    ) -> Result<cashu_service::CashuLightningResult> {
        let _guard = self.operation.lock().await;
        ensure!(
            !test_mint(mint) || self.developer_mint.as_deref() == Some(mint),
            "Test invoices cannot be paid as real Lightning payments"
        );
        let mint = normalize_mint(mint, self.developer_mint.as_deref())?;
        let pay = self
            .service
            .confirm_lightning_payment_reviewed(&mint, quote_id, max_fee);
        self.counted_on(&mint, pay).await
    }
    pub async fn export_backup(&self, owner: &str, password: &str) -> Result<String> {
        self.export_backup_with_rounds(owner, password, BACKUP_ROUNDS)
            .await
    }
    async fn export_backup_with_rounds(
        &self,
        owner: &str,
        password: &str,
        rounds: u32,
    ) -> Result<String> {
        let _guard = self.operation.lock().await;
        let money = self.money().await?;
        self.note_copy().await?;
        let database_path = self.database_path.clone();
        let owner = owner.to_owned();
        let seed = Zeroizing::new(*self.seed);
        let password = Zeroizing::new(password.to_owned());
        tokio::task::spawn_blocking(move || {
            let database = copy_database(&database_path)?;
            encrypt_native_backup_with_rounds(&owner, &seed, &database, money, &password, rounds)
        })
        .await
        .context("Wallet backup task cancelled")?
    }
    /// Pending bearer tokens remain recoverable after closing the share screen.
    /// This explicit private action is separate from the redacted history view.
    pub async fn pending_token(&self, operation_id: &str) -> Result<SentToken> {
        let _guard = self.operation.lock().await;
        ensure!(
            !self
                .service
                .payment_token_is_reclaiming(operation_id)
                .await?,
            "This payment is reclaiming or reclaimed"
        );
        ensure!(
            !self.service.restored_review_required(),
            "Refresh the restored wallet before sharing a saved token"
        );
        let entries = self.service.load_wallet_activity().await?;
        let entry = entries
            .into_iter()
            .find(|entry| entry.operation_id.as_deref() == Some(operation_id))
            .context("Payment is unavailable")?;
        ensure!(
            entry.status == cashu_service::CashuWalletActivityStatus::Pending,
            "Payment is no longer pending"
        );
        let Some(token) = entry.token else {
            bail!("Payment token is unavailable");
        };
        Ok(SentToken {
            test_only: test_mint(&entry.mint_url),
            mint: entry.mint_url,
            amount: entry.amount_sat,
            fee: entry.fee_sat.unwrap_or_default(),
            operation_id: operation_id.into(),
            token,
        })
    }
    /// Brings back money this person sent, from the code in their own message.
    pub async fn take_back(&self, encoded: &str, mint: &str) -> Result<u64> {
        use cashu_service::CashuWalletActivityStatus::Reclaimed;
        let token = normalize_token(encoded).to_owned();
        let sent = {
            let _guard = self.operation.lock().await;
            self.service.load_wallet_activity().await?
        }
        .into_iter()
        .find(|entry| entry.token.as_deref() == Some(token.as_str()));
        let amount = match sent {
            Some(entry) if entry.status == Reclaimed => {
                let came = match &entry.operation_id {
                    Some(id) => self.returned(id).await?,
                    None => None,
                };
                came.unwrap_or(entry.amount_sat)
            }
            Some(cashu_service::CashuWalletActivityEntry {
                operation_id: Some(id),
                ..
            }) => self.reclaim(mint, &id).await?,
            // Sent from another wallet of theirs: collecting it brings it here.
            _ => self.receive(encoded, mint).await?.amount,
        };
        ensure!(amount > 0, "This money was already spent");
        Ok(amount)
    }
    pub async fn reclaim(&self, mint: &str, operation_id: &str) -> Result<u64> {
        let _guard = self.operation.lock().await;
        if let Some(came) = self.returned(operation_id).await? {
            return Ok(came);
        }
        // Only an ordinary token issued through the wallet's Activity can be reclaimed here.
        // Escrow CDK send operations must go through the agreed settlement.
        let sent = self
            .service
            .load_wallet_activity()
            .await?
            .into_iter()
            .find(|entry| {
                entry.operation_id.as_deref() == Some(operation_id)
                    && entry.kind == cashu_service::CashuWalletActivityKind::TokenSend
            })
            .context("This wallet token cannot be reclaimed")?;
        let from = normalize_mint(mint, self.developer_mint.as_deref())?;
        let revoke = self.counted_on(
            &from,
            self.service.revoke_pending_payment(&from, operation_id),
        );
        let closed = |error: &anyhow::Error| format!("{error:#}").contains("Saga not found");
        let back = match &sent.token {
            Some(token) => {
                let swap = async { revoke.await.map_err(used) };
                match Box::pin(self.arriving(&from, token, swap)).await {
                    // The wallet has already closed this payment. Only the mint can say why.
                    Err(error) if closed(&error) => {
                        Box::pin(self.take_in(token, mint)).await?.amount
                    }
                    back => back?,
                }
            }
            None => revoke.await.map_err(used)?,
        };
        // The money is here by now, so a note that fails only leaves the older, rounder words.
        let _ = self.note_returned(operation_id, back).await;
        Ok(back)
    }
}

/// The mint has signed the coins this wallet asked for already.
fn signed_before(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        let cause = cause.to_string().to_lowercase();
        cause.contains("already signed") || cause.contains("duplicate outputs")
    })
}
/// The mint took the money in and has not said yet what became of it. A cut-off request can leave it like that for long.
const WORKING: &str = "The payment service is still working on this. Try again in a moment.";
const HELD: &str = "The payment service still holds this money. It isn’t lost. Try again later.";
/// Says in one way that somebody has used this money. Only the innermost reason tells that from a mint that is away.
fn used(error: anyhow::Error) -> anyhow::Error {
    let says = |words: &[&str]| {
        error.chain().any(|cause| {
            let cause = cause.to_string().to_lowercase();
            words.iter().any(|word| cause.contains(word))
        })
    };
    if says(&["already spent", "already claimed"]) {
        anyhow::anyhow!("This money was already spent")
    } else if says(&["token pending", "proofs are pending"]) {
        anyhow::anyhow!(HELD)
    } else {
        error
    }
}

const BACKUP_SCHEMA: &str = "iris-market-native-cashu-v1";
const BACKUP_ROUNDS: u32 = 600_000;
const MAX_BACKUP_BYTES: usize = 64 * 1024 * 1024;
#[derive(Serialize, Deserialize)]
struct BackupEnvelope {
    schema: String,
    rounds: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}
#[derive(Serialize, Deserialize)]
struct BackupPayload {
    owner: String,
    seed: String,
    database: String,
    /// The same money again, for a browser.
    #[serde(default)]
    money: Vec<browser::Money>,
}
impl Drop for BackupPayload {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.seed.zeroize();
        self.database.zeroize();
    }
}
fn backup_key(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    backup_key_with_rounds(password, salt, BACKUP_ROUNDS)
}
fn backup_key_with_rounds(password: &str, salt: &[u8], rounds: u32) -> Result<Zeroizing<[u8; 32]>> {
    ensure!(
        password.len() >= 12 && password.len() <= 1024,
        "Use a backup password between 12 and 1024 bytes"
    );
    pbkdf2_backup_key(password, salt, rounds)
}
fn pbkdf2_backup_key(password: &str, salt: &[u8], rounds: u32) -> Result<Zeroizing<[u8; 32]>> {
    use hmac::{Hmac, Mac};
    let base = <Hmac<Sha256> as Mac>::new_from_slice(password.as_bytes())
        .map_err(|_| anyhow::anyhow!("Invalid backup password"))?;
    let mut mac = base.clone();
    mac.update(salt);
    mac.update(&1u32.to_be_bytes());
    let mut block = Zeroizing::new(<[u8; 32]>::from(mac.finalize().into_bytes()));
    let mut key = Zeroizing::new(*block);
    for _ in 1..rounds {
        let mut mac = base.clone();
        mac.update(block.as_ref());
        *block = mac.finalize().into_bytes().into();
        for (value, byte) in key.iter_mut().zip(block.iter()) {
            *value ^= *byte;
        }
    }
    Ok(key)
}
/// Everything in the wallet at one moment. The wallet library's own export makes the file first and
/// then lets SQLite fill it, which SQLite refuses since 3.54: on current iPhones and Macs.
fn copy_database(source: &Path) -> Result<Zeroizing<Vec<u8>>> {
    let copy = source.with_file_name("backup.sqlite");
    let clear = || match std::fs::remove_file(&copy) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    };
    clear()?;
    let taken = (|| -> Result<_> {
        let database = rusqlite::Connection::open_with_flags(
            source,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        database.busy_timeout(std::time::Duration::from_secs(5))?;
        database.execute(
            "VACUUM INTO ?1",
            [copy.to_str().context("Invalid wallet backup destination")?],
        )?;
        Ok(Zeroizing::new(std::fs::read(&copy)?))
    })();
    clear()?;
    taken
}

#[cfg(test)]
fn encrypt_native_backup(
    owner: &str,
    seed: &[u8; 64],
    database: &[u8],
    money: Vec<browser::Money>,
    password: &str,
) -> Result<String> {
    encrypt_native_backup_with_rounds(owner, seed, database, money, password, BACKUP_ROUNDS)
}
fn encrypt_native_backup_with_rounds(
    owner: &str,
    seed: &[u8; 64],
    database: &[u8],
    money: Vec<browser::Money>,
    password: &str,
    rounds: u32,
) -> Result<String> {
    use base64::{Engine, engine::general_purpose::STANDARD as B64};
    use chacha20poly1305::{
        XChaCha20Poly1305, XNonce,
        aead::{Aead, KeyInit, Payload},
    };
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 24];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let key = backup_key_with_rounds(password, &salt, rounds)?;
    let seed: String = seed.iter().map(|b| format!("{b:02x}")).collect();
    let owner = PublicKey::parse(owner)
        .context("Invalid backup profile")?
        .to_hex();
    let payload = Zeroizing::new(serde_json::to_vec(&BackupPayload {
        owner,
        seed,
        database: B64.encode(database),
        money,
    })?);
    ensure!(
        payload.len() <= MAX_BACKUP_BYTES,
        "Wallet backup is too large"
    );
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
        .map_err(|_| anyhow::anyhow!("Could not encrypt backup"))?;
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &payload,
                aad: BACKUP_SCHEMA.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("Could not encrypt backup"))?;
    Ok(serde_json::to_string(&BackupEnvelope {
        schema: BACKUP_SCHEMA.into(),
        rounds,
        salt: B64.encode(salt),
        nonce: B64.encode(nonce),
        ciphertext: B64.encode(ciphertext),
    })?)
}
type DecryptedNativeBackup = (Zeroizing<[u8; 64]>, Zeroizing<Vec<u8>>);

fn decrypt_native_backup(
    backup: &str,
    password: &str,
    expected_owner: &str,
) -> Result<DecryptedNativeBackup> {
    decrypt_native_backup_with_rounds(backup, password, expected_owner, BACKUP_ROUNDS)
}
fn decrypt_native_backup_with_rounds(
    backup: &str,
    password: &str,
    expected_owner: &str,
    expected_rounds: u32,
) -> Result<DecryptedNativeBackup> {
    use base64::{Engine, engine::general_purpose::STANDARD as B64};
    use chacha20poly1305::{
        XChaCha20Poly1305, XNonce,
        aead::{Aead, KeyInit, Payload},
    };
    ensure!(
        backup.len() <= MAX_BACKUP_BYTES,
        "Wallet backup is too large"
    );
    let value: BackupEnvelope =
        serde_json::from_str(backup).context("Invalid native wallet backup")?;
    ensure!(
        value.schema == BACKUP_SCHEMA && value.rounds == expected_rounds,
        "Unsupported wallet backup format"
    );
    let salt = B64.decode(value.salt)?;
    let nonce = B64.decode(value.nonce)?;
    ensure!(
        salt.len() == 16 && nonce.len() == 24,
        "Invalid wallet backup"
    );
    let key = backup_key_with_rounds(password, &salt, expected_rounds)?;
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_ref())
        .map_err(|_| anyhow::anyhow!("Could not decrypt backup"))?;
    let ciphertext = Zeroizing::new(B64.decode(value.ciphertext)?);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &ciphertext,
                    aad: BACKUP_SCHEMA.as_bytes(),
                },
            )
            .map_err(|_| {
                anyhow::anyhow!("Backup password is incorrect or the backup was changed")
            })?,
    );
    let payload: BackupPayload = serde_json::from_slice(&plaintext)?;
    ensure!(
        payload.owner == PublicKey::parse(expected_owner)?.to_hex(),
        "This backup belongs to another profile; its wallet was preserved"
    );
    let seed = parse_seed(&payload.seed)?;
    let database = Zeroizing::new(B64.decode(&payload.database)?);
    ensure!(
        database.len() <= 32 * 1024 * 1024 && database.starts_with(b"SQLite format 3\0"),
        "Invalid wallet database backup"
    );
    Ok((seed, database))
}
/// Explicit private restore preview: platform writes/read-backs this seed in its
/// secure wallet store before installing database bytes. Never put it in a snapshot.
pub fn native_backup_seed(backup: &str, password: &str, expected_owner: &str) -> Result<String> {
    let (seed, _) = decrypt_native_backup(backup, password, expected_owner)?;
    Ok(seed.iter().map(|b| format!("{b:02x}")).collect())
}
/// Makes room for a backup where the wallet of this device holds nothing. A code for adding money may have been
/// paid meanwhile, so its mint is asked first. Every handle to this wallet must be closed.
/// `finished` names the protected orders whose money has arrived where it belongs.
pub async fn clear_empty_wallet(
    directory: &Path,
    saved_seed: &str,
    finished: &[String],
) -> Result<()> {
    let wallet = Wallet::open(directory, saved_seed).await?;
    let seen = wallet.snapshot(false).await?;
    let asked = seen
        .activity
        .iter()
        .any(|entry| entry.kind == "top_up" && entry.status != "complete");
    let seen = if asked && seen.keeps.is_none() {
        let checked = wallet.snapshot(true).await?;
        ensure!(
            checked.warning_count == 0,
            "This wallet could not be checked for new money"
        );
        checked
    } else {
        seen
    };
    ensure!(
        match seen.keeps {
            None => true,
            Some(Keeps::Protected) => !wallet.holds_escrow_keys(finished).await?,
            Some(_) => false,
        },
        "This wallet is still in use"
    );
    drop(wallet);
    fs::remove_dir_all(directory.join("cashu")).context("The empty wallet could not be replaced")
}
pub fn restore_native_backup(
    directory: &Path,
    expected_owner: &str,
    backup: &str,
    password: &str,
    saved_seed: &str,
) -> Result<()> {
    restore_native_backup_with_rounds(
        directory,
        expected_owner,
        backup,
        password,
        saved_seed,
        BACKUP_ROUNDS,
    )
}
fn restore_native_backup_with_rounds(
    directory: &Path,
    expected_owner: &str,
    backup: &str,
    password: &str,
    saved_seed: &str,
    expected_rounds: u32,
) -> Result<()> {
    let (seed, database) =
        decrypt_native_backup_with_rounds(backup, password, expected_owner, expected_rounds)?;
    ensure!(
        *seed == *parse_seed(saved_seed)?,
        "Save the imported recovery key securely before restoring"
    );
    // Validate an existing binding before installing any database. For a new
    // wallet, bind the already-secured seed first: bind_seed deliberately
    // refuses to create a binding beside an existing unbound database.
    bind_seed(directory, &seed)?;
    cashu_service::restore_wallet_database(directory, &database)?;
    Ok(())
}

/// Runs up to `limit` borrowed futures concurrently without requiring `'static` tasks.
pub(super) async fn run_bounded<T, F>(items: Vec<T>, limit: usize, mut f: impl FnMut(T) -> F)
where
    F: std::future::Future<Output = ()>,
{
    let cap = limit.max(1);
    let mut iter = items.into_iter();
    let mut active: Vec<std::pin::Pin<Box<F>>> = Vec::with_capacity(cap);
    std::future::poll_fn(|cx| {
        while active.len() < cap {
            let Some(item) = iter.next() else { break };
            active.push(Box::pin(f(item)));
        }
        let mut i = 0;
        while i < active.len() {
            if active[i].as_mut().poll(cx).is_ready() {
                active.swap_remove(i);
                if let Some(item) = iter.next() {
                    active.push(Box::pin(f(item)));
                }
            } else {
                i += 1;
            }
        }
        if active.is_empty() {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    const TEST_BACKUP_ROUNDS: u32 = 1_000;
    #[test]
    fn password_kdf_matches_pbkdf2_sha256_vectors() {
        let value = pbkdf2_backup_key("password", b"salt", 1).unwrap();
        assert_eq!(
            value.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let value = pbkdf2_backup_key("password", b"salt", 2).unwrap();
        assert_eq!(
            value.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        assert!(backup_key("short", b"salt").is_err());
    }
    #[test]
    fn default_backup_uses_production_600k_rounds() {
        let owner = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let seed = [7; 64];
        let database = b"SQLite format 3\0default-rounds";
        let password = "a private testing password";
        let backup = encrypt_native_backup(owner, &seed, database, Vec::new(), password).unwrap();
        let envelope: BackupEnvelope = serde_json::from_str(&backup).unwrap();
        assert_eq!(envelope.rounds, BACKUP_ROUNDS);
        assert_eq!(BACKUP_ROUNDS, 600_000);
        let (restored_seed, restored_database) =
            decrypt_native_backup(&backup, password, owner).unwrap();
        assert_eq!(*restored_seed, seed);
        assert_eq!(restored_database.as_slice(), database);
        // A backup encrypted with fewer rounds is always rejected by the production decryptor.
        let low = encrypt_native_backup_with_rounds(
            owner,
            &seed,
            database,
            Vec::new(),
            password,
            TEST_BACKUP_ROUNDS,
        )
        .unwrap();
        assert!(decrypt_native_backup(&low, password, owner).is_err());
    }
    #[test]
    fn encrypted_backup_is_authenticated_randomized_and_owner_bound() {
        let owner = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let other = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
        let seed = [42; 64];
        let database = b"SQLite format 3\0test-database";
        let password = "a private testing password";
        let backup = encrypt_native_backup_with_rounds(
            owner,
            &seed,
            database,
            Vec::new(),
            password,
            TEST_BACKUP_ROUNDS,
        )
        .unwrap();
        assert!(!backup.contains("test-database"));
        let (restored_seed, restored_database) =
            decrypt_native_backup_with_rounds(&backup, password, owner, TEST_BACKUP_ROUNDS)
                .unwrap();
        assert_eq!(*restored_seed, seed);
        assert_eq!(restored_database.as_slice(), database);
        assert!(
            decrypt_native_backup_with_rounds(&backup, password, other, TEST_BACKUP_ROUNDS)
                .is_err()
        );
        assert!(
            decrypt_native_backup_with_rounds(
                &backup,
                "a wrong testing password",
                owner,
                TEST_BACKUP_ROUNDS
            )
            .is_err()
        );
        let mut changed: serde_json::Value = serde_json::from_str(&backup).unwrap();
        changed["rounds"] = 1.into();
        assert!(
            decrypt_native_backup_with_rounds(
                &changed.to_string(),
                password,
                owner,
                TEST_BACKUP_ROUNDS
            )
            .is_err()
        );
        changed["rounds"] = TEST_BACKUP_ROUNDS.into();
        changed["ciphertext"] = "AAAAAAAA".into();
        assert!(
            decrypt_native_backup_with_rounds(
                &changed.to_string(),
                password,
                owner,
                TEST_BACKUP_ROUNDS
            )
            .is_err()
        );
    }
    #[tokio::test]
    async fn backup_restore_preflights_binding_and_supports_fresh_device() {
        let owner = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let password = "a private restore testing password";
        let source = tempfile::TempDir::new().unwrap();
        let seed = generate_seed();
        let wallet = Wallet::open(source.path(), &seed).await.unwrap();
        let backup = wallet
            .export_backup_with_rounds(owner, password, TEST_BACKUP_ROUNDS)
            .await
            .unwrap();
        let conflict = tempfile::TempDir::new().unwrap();
        bind_seed(conflict.path(), &parse_seed(&generate_seed()).unwrap()).unwrap();
        let original_binding = fs::read(conflict.path().join("cashu/seed-binding")).unwrap();
        assert!(
            restore_native_backup_with_rounds(
                conflict.path(),
                owner,
                &backup,
                password,
                &seed,
                TEST_BACKUP_ROUNDS,
            )
            .is_err()
        );
        assert!(!cashu_service::cashu_wallet_database_exists(
            conflict.path()
        ));
        assert!(!conflict.path().join("cashu/restore.pending").exists());
        assert_eq!(
            fs::read(conflict.path().join("cashu/seed-binding")).unwrap(),
            original_binding
        );
        let fresh = tempfile::TempDir::new().unwrap();
        restore_native_backup_with_rounds(
            fresh.path(),
            owner,
            &backup,
            password,
            &seed,
            TEST_BACKUP_ROUNDS,
        )
        .unwrap();
        let restored = Wallet::open(fresh.path(), &seed).await.unwrap();
        assert!(restored.snapshot(false).await.unwrap().review_required);
        drop(restored);
        let installed = fs::read(cashu_service::cashu_wallet_db_path(fresh.path())).unwrap();
        assert!(
            restore_native_backup_with_rounds(
                fresh.path(),
                owner,
                &backup,
                password,
                &seed,
                TEST_BACKUP_ROUNDS,
            )
            .is_err()
        );
        assert_eq!(
            fs::read(cashu_service::cashu_wallet_db_path(fresh.path())).unwrap(),
            installed
        );
    }
    #[test]
    fn only_a_wallet_that_holds_nothing_makes_room_for_a_backup() {
        let balance = |amount| Balance {
            test_only: false,
            mint: "https://mint.example".into(),
            unit: "sat".into(),
            amount,
        };
        let entry = |kind: &str, status: &str| Activity {
            id: "id".into(),
            kind: kind.into(),
            status: status.into(),
            test_only: false,
            mint: "https://mint.example".into(),
            amount: 5,
            fee: None,
            created_at: 0,
            operation_id: None,
            back: None,
        };
        let spent = [
            entry("top_up", "pending"),
            entry("top_up", "complete"),
            entry("token_send", "complete"),
        ];
        assert_eq!(keeps(&[balance(0)], &spent, false), None);
        assert_eq!(keeps(&[balance(1)], &[], false), Some(Keeps::Money));
        let sent = [entry("token_send", "pending")];
        assert_eq!(keeps(&[], &sent, false), Some(Keeps::Unfinished));
        assert_eq!(keeps(&[], &[], true), Some(Keeps::Protected));
    }
    #[tokio::test]
    async fn a_backup_replaces_a_wallet_that_was_only_looked_at() {
        let owner = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let password = "a private restore testing password";
        let source = tempfile::TempDir::new().unwrap();
        let seed = generate_seed();
        let wallet = Wallet::open(source.path(), &seed).await.unwrap();
        let backup = wallet
            .export_backup_with_rounds(owner, password, TEST_BACKUP_ROUNDS)
            .await
            .unwrap();
        let looked = tempfile::TempDir::new().unwrap();
        let old = generate_seed();
        let wallet = Wallet::open(looked.path(), &old).await.unwrap();
        assert_eq!(wallet.snapshot(false).await.unwrap().keeps, None);
        assert!(
            clear_empty_wallet(looked.path(), &old, &[]).await.is_err(),
            "another page still uses it"
        );
        drop(wallet);
        clear_empty_wallet(looked.path(), &old, &[]).await.unwrap();
        assert!(!has_wallet_data(looked.path()));
        restore_native_backup_with_rounds(
            looked.path(),
            owner,
            &backup,
            password,
            &seed,
            TEST_BACKUP_ROUNDS,
        )
        .unwrap();
        // The keys of a protected order make it worth keeping, also before any money.
        let wallet = Wallet::open(looked.path(), &seed).await.unwrap();
        let ask = serde_json::json!({"op":"key","trade_id":"00".repeat(32)}).to_string();
        wallet.escrow(&ask).await.unwrap();
        assert_eq!(
            wallet.snapshot(false).await.unwrap().keeps,
            Some(Keeps::Protected)
        );
        drop(wallet);
        assert!(
            clear_empty_wallet(looked.path(), &seed, &["11".repeat(32)])
                .await
                .is_err(),
            "another order is finished, not this one"
        );
        assert!(has_wallet_data(looked.path()));
        // Once every such order is finished, the keys open nothing anymore.
        clear_empty_wallet(looked.path(), &seed, &["00".repeat(32)])
            .await
            .unwrap();
        // Another wallet's keys may belong to any order.
        let wallet = Wallet::open(looked.path(), &seed).await.unwrap();
        wallet.adopt_escrow_keys(&seed, None).await.unwrap();
        drop(wallet);
        assert!(
            clear_empty_wallet(looked.path(), &seed, &["00".repeat(32)])
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn empty_wallet_seed_binding_and_writer_lock_fail_closed() {
        let dir = tempfile::TempDir::new().unwrap();
        let seed = generate_seed();
        assert!(!has_wallet_data(dir.path()));
        let wallet = Wallet::open(dir.path(), &seed).await.unwrap();
        assert!(has_wallet_data(dir.path()));
        assert_eq!(wallet.snapshot(false).await.unwrap().total_sats, 0);
        assert!(Wallet::open(dir.path(), &generate_seed()).await.is_err());
        assert!(Wallet::open(dir.path(), &seed).await.is_err());
        drop(wallet);
        assert!(Wallet::open(dir.path(), &seed).await.is_ok());
    }
    #[test]
    fn snapshot_schema_contains_no_bearer_material() {
        let activity = cashu_service::CashuWalletActivityEntry {
            id: "entry".into(),
            kind: cashu_service::CashuWalletActivityKind::TokenSend,
            status: cashu_service::CashuWalletActivityStatus::Pending,
            mint_url: "https://mint.example".into(),
            unit: "sat".into(),
            amount_sat: 1,
            fee_sat: None,
            created_at_unix: 0,
            expires_at_unix: None,
            operation_id: Some("operation".into()),
            quote_id: Some("private-quote".into()),
            payment_request: Some("private-invoice".into()),
            token: Some("private-bearer-token".into()),
        };
        let value = serde_json::to_string(&redact_activity(activity)).unwrap();
        for secret in ["private-quote", "private-invoice", "private-bearer-token"] {
            assert!(!value.contains(secret));
        }
        assert!(mint_url("http://mint.example").is_err());
        assert!(mint_url("https://secret@mint.example").is_err());
    }
}

fn normalize_token(encoded: &str) -> &str {
    let text = encoded.trim();
    if text
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("cashu:"))
    {
        text[6..].trim_start_matches("//").trim()
    } else {
        text
    }
}
#[derive(Serialize)]
pub struct InvoiceQr {
    pub invoice: String,
    pub uri: String,
    pub modules: Vec<Vec<bool>>,
}
/// Parse a pasted BOLT11 invoice before handing it to an external wallet or QR renderer.
pub fn lightning_invoice_qr(input: &str) -> Result<InvoiceQr> {
    ensure!(input.len() <= 8192, "Lightning invoice is too large");
    let text = input.trim();
    let text = if text
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("lightning:"))
    {
        &text[10..]
    } else {
        text
    };
    let invoice = cashu::Bolt11Invoice::from_str(text)
        .context("Invalid Lightning invoice")?
        .to_string();
    let code = qrcode::QrCode::new(invoice.to_uppercase().as_bytes())
        .context("Lightning invoice is too large for a QR code")?;
    let modules = (0..code.width())
        .map(|y| {
            (0..code.width())
                .map(|x| code[(x, y)] == qrcode::Color::Dark)
                .collect()
        })
        .collect();
    Ok(InvoiceQr {
        uri: format!("lightning:{invoice}"),
        invoice,
        modules,
    })
}

#[cfg(test)]
mod wallet_acceptance {
    use super::*;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    const INVOICE: &str = "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";
    #[test]
    fn normalized_invoice_qr_and_locked_ecash_fail_closed() {
        let qr =
            lightning_invoice_qr(&format!("  LIGHTNING:{}  ", INVOICE.to_uppercase())).unwrap();
        assert_eq!(qr.invoice, INVOICE);
        assert_eq!(qr.uri, format!("lightning:{INVOICE}"));
        assert!(qr.modules.len() > 20);
        assert!(qr.modules.iter().all(|row| row.len() == qr.modules.len()));
        assert!(lightning_invoice_qr("lightning:https://wallet.example").is_err());
        for text in [
            INVOICE.into(),
            format!("  LIGHTNING:{}\n", INVOICE.to_uppercase()),
            format!("bitcoin:bc1q?amount=1&lightning={INVOICE}&x=1"),
            format!("Please pay {INVOICE}, thanks"),
        ] {
            assert_eq!(invoice_in(&text).as_deref(), Some(INVOICE), "{text}");
        }
        for text in [
            "",
            "lnbc",
            &INVOICE[..INVOICE.len() - 1],
            "https://wallet.example",
        ] {
            assert_eq!(invoice_in(text), None, "{text}");
        }
        let secret = serde_json::json!(["P2PK",{"nonce":"fixture","data":"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}]);
        let token = serde_json::json!({"token":[{"mint":TEST_MINT,"proofs":[{"id":"009a1f293253e41e","amount":8,"secret":secret.to_string(),"C":"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}]}],"unit":"sat"});
        let encoded = format!("cashuA{}", URL_SAFE_NO_PAD.encode(token.to_string()));
        assert!(
            preview_token(&encoded)
                .err()
                .unwrap()
                .to_string()
                .contains("Locked ecash")
        );
        assert_eq!(normalize_token(&format!("cashu://{encoded}")), encoded);
        for text in [
            encoded.clone(),
            format!(" cashu:{encoded}\n"),
            format!("Here you go: {encoded}, enjoy"),
        ] {
            assert_eq!(payment_code_in(&text).as_ref(), Some(&encoded), "{text}");
        }
        for text in ["", "cashu", &encoded[..encoded.len() / 2], INVOICE] {
            assert_eq!(payment_code_in(text), None, "{text}");
        }
        assert!(mint_url("http://127.0.0.1:3338").is_err());
        assert!(test_mint(TEST_MINT));
        for mint in crate::mints::offered() {
            assert!(!test_mint(&mint));
            // Also when the mint lives under a path, capitals included.
            assert_eq!(normalize_mint(&mint, None).unwrap(), mint);
        }
    }
    /// Start a fresh owned CDK FakeWallet fixture, then explicitly opt into this test.
    #[tokio::test]
    #[ignore = "requires MARKET_TEST_MINT_URL pointing to an owned fresh loopback CDK test mint"]
    async fn local_mint_native_wallet_receive_reopen_and_reclaim_race() {
        let mint =
            std::env::var("MARKET_TEST_MINT_URL").expect("set the owned local CDK test mint URL");
        normalize_mint(&mint, Some(&mint)).unwrap();
        let source = tempfile::TempDir::new().unwrap();
        let recipient = tempfile::TempDir::new().unwrap();
        let seed = generate_seed();
        let mut sender = Wallet::open(source.path(), &seed).await.unwrap();
        sender.developer_mint = Some(mint.clone());
        let mut receiver = Wallet::open(recipient.path(), &generate_seed())
            .await
            .unwrap();
        receiver.developer_mint = Some(mint.clone());
        let quote = sender.top_up(&mint, 128).await.unwrap();
        assert!(quote.test_only);
        // Respect the service mint-poll budget instead of requiring issuance
        // to complete inside a four-second UI polling window.
        for attempt in 0..120 {
            if sender.snapshot(true).await.unwrap().test_sats == 128 {
                break;
            }
            assert!(attempt < 119, "local issuance did not complete");
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        let arrived = sender.snapshot(false).await.unwrap();
        assert_eq!(arrived.total_sats, 0);
        let entry = |e: &&Activity| Some(&e.id) == quote.id.as_ref() && e.status == "complete";
        assert_eq!(arrived.activity.iter().find(entry).unwrap().amount, 128);
        let review = sender
            .preview_send(&mint, 16, "native-order:reviewed")
            .await
            .unwrap();
        let sent = sender
            .send_reviewed(&mint, 16, review.fee_sat, "native-order:reviewed")
            .await
            .unwrap();
        assert_eq!(
            Token::from_str(&sent.token)
                .unwrap()
                .value()
                .unwrap()
                .to_u64(),
            16
        );
        drop(sender);
        let mut sender = Wallet::open(source.path(), &seed).await.unwrap();
        sender.developer_mint = Some(mint.clone());
        let resumed_review = sender
            .preview_send(&mint, 16, "native-order:reviewed")
            .await
            .unwrap();
        assert!(resumed_review.existing);
        let retried = sender
            .send_reviewed(&mint, 16, resumed_review.fee_sat, "native-order:reviewed")
            .await
            .unwrap();
        assert_eq!(retried.token, sent.token);
        assert_eq!(retried.operation_id, sent.operation_id);
        assert!(sent.test_only);
        assert!(
            sender
                .pending_token(&sent.operation_id)
                .await
                .unwrap()
                .token
                == sent.token
        );
        let received = receiver
            .receive(&format!("cashu://{}", sent.token), &mint)
            .await
            .unwrap();
        assert!(received.amount > 0 && received.amount <= 16);
        assert!(received.test_only);
        // Somebody who has only what they were paid still gets to send it back, less the fees.
        let refund = receiver
            .preview_refund(&mint, 16, "order-return:one")
            .await
            .unwrap();
        assert!((4..16).contains(&refund.amount_sat) && !refund.existing);
        assert!(refund.max_total_sat <= received.amount);
        let returned = receiver
            .send_reviewed(&mint, refund.amount_sat, refund.fee_sat, "order-return:one")
            .await
            .unwrap();
        let again = receiver
            .preview_refund(&mint, 16, "order-return:one")
            .await
            .unwrap();
        assert!(again.existing);
        assert_eq!(again.amount_sat, refund.amount_sat);
        assert!(sender.receive(&returned.token, &mint).await.unwrap().amount > 0);
        // Too little left is said as it is, and nothing is sent.
        let short = receiver
            .preview_refund(&mint, 1_000, "order-return:two")
            .await
            .err()
            .unwrap();
        assert!(short.to_string().contains("Not enough money"), "{short:#}");
        // Every try says that it was used, and the list doesn't call it waiting any more.
        for _ in 0..2 {
            let gone = sender.reclaim(&mint, &sent.operation_id).await;
            let gone = gone.err().unwrap();
            assert!(gone.to_string().contains("already spent"), "{gone:#}");
        }
        let listed = sender.snapshot(false).await.unwrap().activity;
        let listed = listed
            .iter()
            .find(|entry| entry.operation_id.as_deref() == Some(&sent.operation_id));
        assert_eq!(listed.unwrap().status, "complete");
        // From an order, the sender only has the code in their own message.
        let gone = sender.take_back(&sent.token, &mint).await.err().unwrap();
        assert!(gone.to_string().contains("already spent"), "{gone:#}");
        let waiting = sender.send(&mint, 8).await.unwrap();
        // The seller of an order finds out without trying to collect it.
        let used = async |token: &str| crate::escrow::code_used_at(token, Some(&mint)).await;
        assert!(!used(&waiting.token).await.unwrap());
        let back = sender.take_back(&waiting.token, &mint).await.unwrap();
        assert!(back > 0 && back <= 8);
        assert!(used(&waiting.token).await.unwrap());
        assert_eq!(sender.take_back(&waiting.token, &mint).await.unwrap(), back);
        let rows = sender.snapshot(false).await.unwrap().activity;
        let row = rows
            .iter()
            .find(|row| row.operation_id.as_ref() == Some(&waiting.operation_id))
            .unwrap();
        assert_eq!((row.amount, row.back), (8, Some(back)));
        let elsewhere = sender.send(&mint, 8).await.unwrap();
        // The scanned picture holds a shorter code for the same money.
        let scanned = short_token(&elsewhere.token).unwrap();
        assert!(scanned.len() < elsewhere.token.len());
        let worth = |code: &str| preview_token_with_mint(code, Some(&mint)).unwrap().amount;
        assert_eq!(worth(&scanned), worth(&elsewhere.token));
        assert!(receiver.take_back(&scanned, &mint).await.unwrap() > 0);
        let gone = sender
            .take_back(&elsewhere.token, &mint)
            .await
            .err()
            .unwrap();
        assert!(gone.to_string().contains("already spent"), "{gone:#}");
        let unclaimed = sender.send(&mint, 8).await.unwrap();
        let before = sender.snapshot(false).await.unwrap().test_sats;
        let returned = sender
            .reclaim(&mint, &unclaimed.operation_id)
            .await
            .unwrap();
        assert!(returned > 0 && returned <= 8);
        assert_eq!(
            sender.snapshot(false).await.unwrap().test_sats,
            before + returned
        );
        assert!(sender.pending_token(&unclaimed.operation_id).await.is_err());
        let gone = receiver.receive(&unclaimed.token, &mint).await;
        assert!(gone.err().unwrap().to_string().contains("already spent"));
        drop(sender);
        let mut sender = Wallet::open(source.path(), &seed).await.unwrap();
        sender.developer_mint = Some(mint.clone());
        assert_eq!(
            sender.snapshot(false).await.unwrap().test_sats,
            before + returned
        );
        let raced = sender.send(&mint, 8).await.unwrap();
        let (receive, reclaim) = tokio::join!(
            receiver.receive(&raced.token, &mint),
            sender.reclaim(&mint, &raced.operation_id)
        );
        assert_ne!(
            receive.is_ok(),
            reclaim.is_ok(),
            "only recipient or sender may claim the same proofs"
        );
        let backup_review = sender
            .preview_send(&mint, 4, "native-backup:pending")
            .await
            .unwrap();
        let backed_up_token = sender
            .send_reviewed(&mint, 4, backup_review.fee_sat, "native-backup:pending")
            .await
            .unwrap();
        let expected_balance = sender.snapshot(false).await.unwrap().test_sats;
        let owner = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
        let password = "a private local mint backup password";
        let backup = sender.export_backup(owner, password).await.unwrap();
        drop(sender); // Model explicit migration: stop using the original wallet.
        let target = tempfile::TempDir::new().unwrap();
        let imported_seed = native_backup_seed(&backup, password, owner).unwrap();
        assert_eq!(imported_seed, seed);
        restore_native_backup(target.path(), owner, &backup, password, &imported_seed).unwrap();
        let mut restored = Wallet::open(target.path(), &imported_seed).await.unwrap();
        restored.developer_mint = Some(mint.clone());
        assert!(restored.snapshot(false).await.unwrap().review_required);
        assert!(
            restored
                .preview_send(&mint, 1, "restore:blocked")
                .await
                .is_err()
        );
        restored.snapshot(true).await.unwrap();
        assert_eq!(
            restored.snapshot(false).await.unwrap().test_sats,
            expected_balance
        );
        let restored_retry = restored
            .send_reviewed(&mint, 4, backup_review.fee_sat, "native-backup:pending")
            .await
            .unwrap();
        assert_eq!(restored_retry.token, backed_up_token.token);
        assert!(
            restored
                .pending_token(&unclaimed.operation_id)
                .await
                .is_err()
        );
    }
}
