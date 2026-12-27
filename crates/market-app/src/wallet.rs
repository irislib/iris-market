//! Feature-gated private wallet boundary; not part of MarketApp snapshots.
use super::{MarketError, error};
use iris_market_core::wallet::{self, Wallet};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, Weak},
};

#[uniffi::export]
pub fn generate_wallet_seed() -> String {
    wallet::generate_seed()
}
#[uniffi::export]
pub fn wallet_has_data(
    base_dir: String,
    owner_public_key: String,
    device_public_key: String,
) -> Result<bool, MarketError> {
    let path =
        wallet::wallet_directory(Path::new(&base_dir), &owner_public_key, &device_public_key)
            .map_err(error)?;
    Ok(wallet::has_wallet_data(&path))
}
#[uniffi::export]
pub fn preview_cashu_token(token: String) -> Result<String, MarketError> {
    serde_json::to_string(&wallet::preview_token(&token).map_err(error)?).map_err(error)
}
/// The whole payment code in what somebody pasted or scanned, also from inside a message.
#[uniffi::export]
pub fn payment_code_in(text: String) -> Option<String> {
    wallet::payment_code_in(&text)
}
/// The whole Lightning invoice in what somebody pasted or scanned.
#[uniffi::export]
pub fn invoice_in(text: String) -> Option<String> {
    wallet::invoice_in(&text)
}
/// A shorter form of a payment code for its picture. Worth the same.
#[uniffi::export]
pub fn short_payment_code(code: String) -> String {
    wallet::short_token(&code).unwrap_or(code)
}
/// The key for a new wallet on this device, made from the profile's words.
#[uniffi::export]
pub fn recovery_wallet_seed(
    words: String,
    owner_public_key: String,
    device_public_key: String,
) -> Result<String, MarketError> {
    wallet::wallet_seed(&words, &owner_public_key, &device_public_key).map_err(error)
}
/// Whether a backup was made in a browser. Its money is collected into the wallet here instead of replacing it.
#[uniffi::export]
pub fn is_browser_wallet_backup(backup: String) -> bool {
    wallet::is_browser_backup(&backup)
}
/// These explicit private backup operations never participate in Market snapshots.
#[uniffi::export]
pub fn native_wallet_backup_seed(
    backup: String,
    password: String,
    expected_owner: String,
) -> Result<String, MarketError> {
    wallet::native_backup_seed(&backup, &password, &expected_owner).map_err(error)
}
#[uniffi::export]
pub fn restore_native_wallet_backup(
    base_dir: String,
    owner_public_key: String,
    device_public_key: String,
    backup: String,
    password: String,
    saved_seed: String,
) -> Result<(), MarketError> {
    let directory =
        wallet::wallet_directory(Path::new(&base_dir), &owner_public_key, &device_public_key)
            .map_err(error)?;
    wallet::restore_native_backup(
        &directory,
        &owner_public_key,
        &backup,
        &password,
        &saved_seed,
    )
    .map_err(error)
}
/// Removes a wallet that holds nothing, so that a backup can take its place. Checks that again first.
#[uniffi::export]
pub fn clear_empty_native_wallet(
    base_dir: String,
    owner_public_key: String,
    device_public_key: String,
    seed: String,
    finished_trades: Vec<String>,
) -> Result<(), MarketError> {
    let path =
        wallet::wallet_directory(Path::new(&base_dir), &owner_public_key, &device_public_key)
            .and_then(|path| Ok(path.canonicalize()?))
            .map_err(error)?;
    // A page that just closed may hold its handle a moment longer.
    let started = std::time::Instant::now();
    let _wallets = loop {
        let wallets = OPEN_WALLETS
            .lock()
            .map_err(|_| error("Wallet registry is unavailable"))?;
        if wallets
            .get(&path)
            .is_none_or(|wallet| wallet.strong_count() == 0)
        {
            break wallets;
        }
        drop(wallets);
        if started.elapsed().as_secs() >= 3 {
            return Err(error("This wallet is still in use"));
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let runtime = wallet_runtime()?;
    once_released(|| {
        let (path, seed, finished) = (path.clone(), seed.clone(), finished_trades.clone());
        on_worker(runtime, async move {
            wallet::clear_empty_wallet(&path, &seed, &finished).await
        })
    })
}
#[derive(uniffi::Object)]
pub struct MarketWallet {
    owner_public_key: String,
    inner: Arc<Wallet>,
}
// Keep one service and operation lock per native wallet. The service retains
// its exclusive filesystem lock against other processes until the last handle closes.
static OPEN_WALLETS: LazyLock<Mutex<HashMap<PathBuf, Weak<MarketWallet>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
// Share one multi-thread worker runtime with 4 MiB stacks across all wallet handles.
static WALLET_RUNTIME: LazyLock<Result<tokio::runtime::Runtime, String>> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_stack_size(4 * 1024 * 1024)
        .enable_all()
        .build()
        .map_err(|err| err.to_string())
});

#[uniffi::export]
impl MarketWallet {
    #[uniffi::constructor]
    pub fn new(
        base_dir: String,
        owner_public_key: String,
        device_public_key: String,
        seed: String,
    ) -> Result<Arc<Self>, MarketError> {
        let path =
            wallet::wallet_directory(Path::new(&base_dir), &owner_public_key, &device_public_key)
                .map_err(error)?;
        std::fs::create_dir_all(&path).map_err(error)?;
        let path = path.canonicalize().map_err(error)?;
        let mut wallets = OPEN_WALLETS
            .lock()
            .map_err(|_| error("Wallet registry is unavailable"))?;
        wallets.retain(|_, wallet| wallet.strong_count() > 0);
        if let Some(wallet) = wallets.get(&path).and_then(Weak::upgrade) {
            wallet.inner.verify_seed(&seed).map_err(error)?;
            return Ok(wallet);
        }
        let runtime = wallet_runtime()?;
        let inner = once_released(|| {
            let (path, seed) = (path.clone(), seed.clone());
            on_worker(runtime, async move { Wallet::open(&path, &seed).await })
        })?;
        let wallet = Arc::new(Self {
            owner_public_key,
            inner: Arc::new(inner),
        });
        wallets.insert(path, Arc::downgrade(&wallet));
        Ok(wallet)
    }
    /// Private wallet action. Never add the response or submitted payment data to app snapshots.
    pub fn escrow(&self, request: String) -> Result<String, MarketError> {
        self.run(|wallet| async move { wallet.escrow(&request).await })
    }
    pub fn snapshot(&self, refresh: bool) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.snapshot(refresh).await })
    }
    pub fn top_up(&self, mint: String, amount: u64) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.top_up(&mint, amount).await })
    }
    pub fn receive(&self, token: String, approved_mint: String) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.receive(&token, &approved_mint).await })
    }
    pub fn send(&self, mint: String, amount: u64) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.send(&mint, amount).await })
    }
    pub fn preview_send(
        &self,
        mint: String,
        amount: u64,
        request_id: String,
    ) -> Result<String, MarketError> {
        self.json(
            move |wallet| async move { wallet.preview_send(&mint, amount, &request_id).await },
        )
    }
    pub fn preview_refund(
        &self,
        mint: String,
        amount: u64,
        request_id: String,
    ) -> Result<String, MarketError> {
        self.json(
            move |wallet| async move { wallet.preview_refund(&mint, amount, &request_id).await },
        )
    }
    pub fn send_reviewed(
        &self,
        mint: String,
        amount: u64,
        max_fee: u64,
        request_id: String,
    ) -> Result<String, MarketError> {
        self.json(move |wallet| async move {
            wallet
                .send_reviewed(&mint, amount, max_fee, &request_id)
                .await
        })
    }
    pub fn preview_lightning(&self, mint: String, invoice: String) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.preview_lightning(&mint, &invoice).await })
    }
    pub fn pay_lightning(
        &self,
        mint: String,
        quote_id: String,
        max_fee: u64,
    ) -> Result<String, MarketError> {
        self.json(
            move |wallet| async move { wallet.pay_lightning(&mint, &quote_id, max_fee).await },
        )
    }
    pub fn export_backup(&self, password: String) -> Result<String, MarketError> {
        let owner = self.owner_public_key.clone();
        self.run(move |wallet| async move { wallet.export_backup(&owner, &password).await })
    }
    pub fn collect_browser_backup(
        &self,
        backup: String,
        password: String,
    ) -> Result<String, MarketError> {
        self.json(
            move |wallet| async move { wallet.collect_browser_backup(&backup, &password).await },
        )
    }
    /// Brings the money of this person's other devices here, found with nothing but their words.
    pub fn collect_from_words(
        &self,
        words: String,
        relays: Vec<String>,
    ) -> Result<String, MarketError> {
        let owner = self.owner_public_key.clone();
        self.json(move |wallet| async move {
            let devices = iris_market_core::identity::devices_ever(&relays, &owner).await?;
            wallet
                .collect_from_words(&words, &devices, &wallet::mints_to_search())
                .await
        })
    }
    pub fn pending_token(&self, operation_id: String) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.pending_token(&operation_id).await })
    }
    pub fn is_unsent(&self, request_id: String) -> Result<bool, MarketError> {
        self.run(move |wallet| async move { wallet.is_unsent(&request_id).await })
    }
    pub fn bring_back(&self, request_id: String) -> Result<String, MarketError> {
        self.json(move |wallet| async move { wallet.bring_back(&request_id).await })
    }
    pub fn take_back(&self, token: String, mint: String) -> Result<u64, MarketError> {
        self.run(move |wallet| async move { wallet.take_back(&token, &mint).await })
    }
    pub fn reclaim(&self, mint: String, operation_id: String) -> Result<u64, MarketError> {
        self.run(move |wallet| async move { wallet.reclaim(&mint, &operation_id).await })
    }
}

/// A page that just closed still holds the wallet's file lock for a moment.
fn once_released<T>(
    mut operation: impl FnMut() -> Result<T, MarketError>,
) -> Result<T, MarketError> {
    let started = std::time::Instant::now();
    loop {
        match operation() {
            Err(reason)
                if reason.to_string().contains("already in use")
                    && started.elapsed().as_secs() < 3 =>
            {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            result => return result,
        }
    }
}

fn wallet_runtime() -> Result<&'static tokio::runtime::Runtime, MarketError> {
    WALLET_RUNTIME.as_ref().map_err(error)
}
/// Native UI executors can have a 512 KiB stack, too small for wallet operations.
/// Every one runs on a wallet worker with its own larger stack.
fn on_worker<T, E>(
    runtime: &tokio::runtime::Runtime,
    operation: impl Future<Output = Result<T, E>> + Send + 'static,
) -> Result<T, MarketError>
where
    T: Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    let operation = runtime.spawn(operation);
    runtime.block_on(operation).map_err(error)?.map_err(error)
}

impl MarketWallet {
    fn run<T, E, F>(&self, operation: impl FnOnce(Arc<Wallet>) -> F) -> Result<T, MarketError>
    where
        T: Send + 'static,
        E: std::fmt::Display + Send + 'static,
        F: Future<Output = Result<T, E>> + Send + 'static,
    {
        on_worker(wallet_runtime()?, operation(Arc::clone(&self.inner)))
    }
    fn json<T, E, F>(&self, operation: impl FnOnce(Arc<Wallet>) -> F) -> Result<String, MarketError>
    where
        T: serde::Serialize + Send + 'static,
        E: std::fmt::Display + Send + 'static,
        F: Future<Output = Result<T, E>> + Send + 'static,
    {
        serde_json::to_string(&self.run(operation)?).map_err(error)
    }
}

#[uniffi::export]
pub fn lightning_invoice_qr(invoice: String) -> Result<String, MarketError> {
    serde_json::to_string(&wallet::lightning_invoice_qr(&invoice).map_err(error)?).map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_native_handles_share_the_wallet_and_verify_its_seed() {
        let owner = nostr::Keys::generate().public_key().to_hex();
        let dir = std::env::temp_dir().join(format!("iris-market-wallet-handles-{owner}"));
        let base = dir.to_str().unwrap();
        let seed = wallet::generate_seed();
        let open =
            |seed: &str| MarketWallet::new(base.into(), owner.clone(), owner.clone(), seed.into());
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                barrier.wait();
                open(&seed).unwrap()
            });
            barrier.wait();
            let regular = open(&seed).unwrap();
            let escrow = worker.join().unwrap();
            assert!(Arc::ptr_eq(&regular, &escrow));
            assert!(open(&wallet::generate_seed()).is_err());
            let key = scope.spawn(move || {
                escrow
                    .escrow(serde_json::json!({"op":"key", "trade_id":"00".repeat(32)}).to_string())
            });
            regular.snapshot(true).unwrap();
            assert!(key.join().unwrap().is_ok());
        });
        let clear = || {
            clear_empty_native_wallet(
                base.into(),
                owner.clone(),
                owner.clone(),
                seed.clone(),
                Vec::new(),
            )
        };
        let held = open(&seed).unwrap();
        assert!(clear().is_err(), "it holds the key of a protected order");
        drop(held);
        assert!(clear().is_err(), "it holds the key of a protected order");
        // Another page is just closing: its lock lasts a moment longer than its handle.
        let path = wallet::wallet_directory(Path::new(base), &owner, &owner).unwrap();
        let runtime = wallet_runtime().unwrap();
        let closing = runtime.block_on(Wallet::open(&path, &seed)).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(300));
                drop(closing);
            });
            drop(open(&seed).unwrap());
        });
        drop(open(&seed).unwrap()); // The last handle releases the service's filesystem lock.
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Phones call these from threads with small stacks; paying used to crash the app there.
    #[test]
    #[ignore = "needs MARKET_ESCROW_TEST_MINT, a local test mint"]
    fn every_payment_works_from_a_phone_sized_stack() {
        let mint = std::env::var("MARKET_ESCROW_TEST_MINT").unwrap();
        let owner = nostr::Keys::generate().public_key().to_hex();
        let dir = std::env::temp_dir().join(format!("iris-market-wallet-stack-{owner}"));
        let base = dir.to_str().unwrap().to_owned();
        let seed = wallet::generate_seed();
        std::thread::Builder::new()
            .stack_size(192 * 1024)
            .spawn(move || {
                let read = |text: String| serde_json::from_str::<serde_json::Value>(&text).unwrap();
                let wallet = MarketWallet::new(base, owner.clone(), owner, seed).unwrap();
                wallet.top_up(mint.clone(), 100).unwrap();
                let started = std::time::Instant::now();
                while !read(wallet.snapshot(true).unwrap())["balances"]
                    .to_string()
                    .contains("100")
                {
                    assert!(started.elapsed().as_secs() < 30, "the test mint never paid");
                    std::thread::sleep(std::time::Duration::from_millis(300));
                }
                let review = read(
                    wallet
                        .preview_send(mint.clone(), 5, "order-payment:test".into())
                        .unwrap(),
                );
                let fee = review["max_total_sat"].as_u64().unwrap() - 5;
                let sent = read(
                    wallet
                        .send_reviewed(mint.clone(), 5, fee, "order-payment:test".into())
                        .unwrap(),
                );
                wallet
                    .receive(sent["token"].as_str().unwrap().into(), mint.clone())
                    .unwrap();
                let sent = read(wallet.send(mint.clone(), 7).unwrap());
                let id = sent["operation_id"].as_str().unwrap().to_owned();
                wallet.pending_token(id.clone()).unwrap();
                wallet.reclaim(mint, id).unwrap();
            })
            .unwrap()
            .join()
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
}
