mod remote_signer;
#[cfg(feature = "cashu-wallet")]
mod wallet;
use nostr::{JsonUtil, Keys, PublicKey};
use std::{
    path::Path,
    sync::{Arc, LazyLock, Mutex},
};

uniffi::setup_scaffolding!();

static SHARED_RUNTIME: LazyLock<Result<tokio::runtime::Runtime, String>> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())
});

pub(crate) fn shared_runtime() -> Result<&'static tokio::runtime::Runtime, MarketError> {
    SHARED_RUNTIME.as_ref().map_err(error)
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum MarketError {
    #[error("{reason}")]
    Operation { reason: String },
}
// Keep errors intentionally simple at the native boundary.
fn error(e: impl std::fmt::Display) -> MarketError {
    MarketError::Operation {
        reason: e.to_string(),
    }
}

#[uniffi::export]
pub fn generate_secret_key() -> String {
    iris_market_core::generate_secret_key()
}

/// Twelve new words for a profile that does not exist yet. Keep them only in secure storage.
#[uniffi::export]
pub fn new_recovery_words() -> Result<String, MarketError> {
    iris_market_core::recovery::generate().map_err(error)
}
/// The words in what somebody typed or pasted, as they are kept. The error says what to look at.
#[uniffi::export]
pub fn read_recovery_words(text: String) -> Result<String, MarketError> {
    iris_market_core::recovery::read(&text).map_err(error)
}
/// Whether somebody is writing words, and not a backup key.
#[uniffi::export]
pub fn looks_like_recovery_words(text: String) -> bool {
    iris_market_core::recovery::looks_like_words(&text)
}
/// The secret key of the profile that belongs to the words.
#[uniffi::export]
pub fn profile_secret_from_words(words: String) -> Result<String, MarketError> {
    iris_market_core::recovery::profile_secret(&words).map_err(error)
}
/// Places of the two words that a person types back, counted from zero.
#[uniffi::export]
pub fn recovery_words_to_check() -> Vec<u32> {
    let (first, second) = iris_market_core::recovery::words_to_check();
    vec![first, second]
}

/// Apply message servers to a profile folder before its first open; existing profiles are unchanged.
#[uniffi::export]
pub fn seed_new_profile_relays(data_dir: String, relays: Vec<String>) -> Result<bool, MarketError> {
    iris_market_core::Market::seed_new_profile_relays(Path::new(&data_dir), &relays).map_err(error)
}

#[derive(uniffi::Object)]
pub struct MarketApp {
    inner: iris_market_core::Market,
}
#[uniffi::export]
impl MarketApp {
    #[uniffi::constructor]
    pub fn new(data_dir: String, secret_key: String, demo: bool) -> Result<Arc<Self>, MarketError> {
        Ok(Arc::new(Self {
            inner: iris_market_core::Market::open(Path::new(&data_dir), &secret_key, demo)
                .map_err(error)?,
        }))
    }
    /// Caller must use this only for a newly generated key, with a persisted bootstrap intent.
    #[uniffi::constructor]
    pub fn fresh_profile(data_dir: String, secret_key: String) -> Result<Arc<Self>, MarketError> {
        Ok(Arc::new(Self {
            inner: iris_market_core::Market::open_fresh(Path::new(&data_dir), &secret_key)
                .map_err(error)?,
        }))
    }
    #[uniffi::constructor]
    pub fn with_identity(
        data_dir: String,
        owner_public_key: String,
        owner_secret: Option<String>,
        device_secret: String,
        authorization: Option<String>,
    ) -> Result<Arc<Self>, MarketError> {
        Self::with_shared_private_store(
            data_dir.clone(),
            data_dir,
            owner_public_key,
            owner_secret,
            device_secret,
            authorization,
        )
    }
    pub fn private_match_candidates(&self, entry: String) -> Result<String, MarketError> {
        self.inner.private_match_candidates(&entry).map_err(error)
    }
    /// Gives an open profile the twelve words it was made from. The app keeps them; here they only live in memory,
    /// for the optional copy of orders and messages.
    pub fn use_recovery_words(&self, words: String) -> Result<(), MarketError> {
        self.inner.use_recovery_words(&words).map_err(error)
    }
    pub fn trade_steps(&self) -> Result<String, MarketError> {
        self.inner.trade_steps().map_err(error)
    }
    pub fn trade_listing(&self, id: String, refresh: bool) -> Result<String, MarketError> {
        self.inner.trade_listing(&id, refresh).map_err(error)
    }
    #[uniffi::constructor]
    pub fn local_test_profile(
        data_dir: String,
        secret_key: String,
        relay: String,
    ) -> Result<Arc<Self>, MarketError> {
        Ok(Arc::new(Self {
            inner: iris_market_core::Market::open_local_test_profile(
                Path::new(&data_dir),
                &secret_key,
                &relay,
            )
            .map_err(error)?,
        }))
    }
    pub fn merchant_notice(&self, listing_id: String, send: bool) -> Result<String, MarketError> {
        self.inner.merchant_notice(&listing_id, send).map_err(error)
    }
    pub fn escrow_price(&self, provider: String) -> Result<String, MarketError> {
        self.inner.escrow_price(&provider).map_err(error)
    }
    pub fn escrow_provider(&self, key: String, trade_id: String) -> Result<String, MarketError> {
        self.inner.escrow_provider(&key, &trade_id).map_err(error)
    }
    pub fn snapshot(&self) -> Result<String, MarketError> {
        self.inner.snapshot().map_err(error)
    }
    pub fn snapshot_if_changed(&self, since_revision: u64) -> Result<Option<String>, MarketError> {
        self.inner
            .snapshot_if_changed(since_revision)
            .map_err(error)
    }
    #[uniffi::constructor]
    pub fn with_shared_private_store(
        data_dir: String,
        private_data_dir: String,
        owner_public_key: String,
        owner_secret: Option<String>,
        device_secret: String,
        authorization: Option<String>,
    ) -> Result<Arc<Self>, MarketError> {
        let owner = PublicKey::parse(&owner_public_key).map_err(error)?;
        let owner_keys = owner_secret
            .map(|s| Keys::parse(&s))
            .transpose()
            .map_err(error)?;
        let keys = Keys::parse(&device_secret).map_err(error)?;
        let authorization = authorization
            .map(nostr::Event::from_json)
            .transpose()
            .map_err(error)?;
        Ok(Arc::new(Self {
            inner: iris_market_core::Market::open_identity_private(
                Path::new(&data_dir),
                Path::new(&private_data_dir),
                owner,
                owner_keys,
                keys,
                authorization,
                false,
            )
            .map_err(error)?,
        }))
    }
    pub fn push_snapshot(&self) -> Result<String, MarketError> {
        self.inner.push_snapshot().map_err(error)
    }
    pub fn ingest_push_payload(&self, payload: String) -> Result<(), MarketError> {
        self.inner.ingest_push_payload(&payload).map_err(error)
    }
    pub fn command(&self, request: String) -> Result<String, MarketError> {
        self.inner.command(&request).map_err(error)
    }
    pub fn upload_media(
        &self,
        bytes: Vec<u8>,
        name: String,
        mime: String,
    ) -> Result<String, MarketError> {
        self.inner.upload_media(bytes, name, mime).map_err(error)
    }
    /// Locks and uploads a photo for a private message. Returns the line that goes into the message.
    pub fn send_private_photo(&self, bytes: Vec<u8>, number: u32) -> Result<String, MarketError> {
        self.inner.send_private_photo(bytes, number).map_err(error)
    }
    /// The opened bytes of a file in a private message.
    pub fn open_private_file(&self, nhash: String) -> Result<Vec<u8>, MarketError> {
        self.inner.open_private_file(&nhash).map_err(error)
    }
    pub fn reviews(
        &self,
        target: String,
        product: bool,
        refresh: bool,
    ) -> Result<String, MarketError> {
        self.inner.reviews(target, product, refresh).map_err(error)
    }
    pub fn publish_review(
        &self,
        target: String,
        rating: u8,
        body: String,
    ) -> Result<String, MarketError> {
        self.inner
            .publish_review(target, rating, body)
            .map_err(error)
    }
    pub fn shutdown(&self) {
        self.inner.shutdown();
    }
}

/// Read-only detached preview; never opens the private store's writer.
#[uniffi::export]
pub fn push_event_id(payload: String) -> Option<String> {
    iris_market_core::mobile_push::payload_event(&payload).map(|event| event.id.to_hex())
}

#[uniffi::export]
pub fn resolve_push_preview(
    data_dir: String,
    owner_public_key: String,
    device_secret: String,
    payload: String,
) -> String {
    let resolution = match (
        PublicKey::parse(&owner_public_key),
        Keys::parse(&device_secret),
    ) {
        (Ok(owner), Ok(keys)) => iris_market_core::messaging::mobile_push::resolve(
            Path::new(&data_dir),
            owner,
            &keys,
            &payload,
        ),
        _ => iris_market_core::mobile_push::Resolution::default(),
    };
    serde_json::to_string(&resolution).unwrap_or_else(|_| "{\"show\":false}".into())
}

#[uniffi::export]
pub fn build_push_request(
    registration_secret: String,
    method: String,
    endpoint: String,
    subscription_id: Option<String>,
    delivery_json: Option<String>,
) -> Result<String, MarketError> {
    let delivery = delivery_json
        .map(|value| serde_json::from_str(&value))
        .transpose()
        .map_err(error)?;
    let request = iris_market_core::mobile_push::build_request(
        &registration_secret,
        &method,
        &endpoint,
        subscription_id.as_deref(),
        delivery,
    )
    .map_err(error)?;
    serde_json::to_string(&request).map_err(error)
}

/// The public page of a listing, for sharing.
#[uniffi::export]
pub fn listing_link(id: String) -> Option<String> {
    iris_market_core::listing::link(&id)
}

#[uniffi::export]
pub fn public_key_for_secret(secret: String) -> Result<String, MarketError> {
    iris_market_core::identity::public_key(&secret).map_err(error)
}

/// The profile's key in the form people save and restore it with.
#[uniffi::export]
pub fn secret_key_backup(secret: String) -> Result<String, MarketError> {
    iris_market_core::identity::backup_key(&secret).map_err(error)
}

#[uniffi::export]
pub fn register_identity_device(
    owner_secret: String,
    device_secret: String,
    relays_json: String,
) -> Result<String, MarketError> {
    let relays: Vec<String> = serde_json::from_str(&relays_json).map_err(error)?;
    let event = shared_runtime()?
        .block_on(iris_market_core::identity::register_device(
            &owner_secret,
            &device_secret,
            &relays,
        ))
        .map_err(error)?;
    Ok(event.as_json())
}

#[derive(uniffi::Object)]
pub struct MarketDeviceLink {
    inner: Mutex<iris_market_core::identity::DeviceLink>,
}
#[uniffi::export]
impl MarketDeviceLink {
    #[uniffi::constructor]
    pub fn new(
        device_secret: String,
        restored_bootstrap: Option<String>,
        approval_relay: String,
    ) -> Result<Arc<Self>, MarketError> {
        Ok(Arc::new(Self {
            inner: Mutex::new(
                iris_market_core::identity::DeviceLink::new(
                    &device_secret,
                    restored_bootstrap.as_deref(),
                    vec![approval_relay],
                )
                .map_err(error)?,
            ),
        }))
    }
    pub fn invitation(&self) -> Result<String, MarketError> {
        self.inner
            .lock()
            .map_err(error)?
            .invitation()
            .map_err(error)
    }
    pub fn bootstrap(&self) -> Result<String, MarketError> {
        self.inner.lock().map_err(error)?.bootstrap().map_err(error)
    }
    /// Imports the verified pairing under account_root/<owner>; returns only public account evidence.
    pub fn poll(&self, account_root: String) -> Result<Option<String>, MarketError> {
        let query = self
            .inner
            .lock()
            .map_err(error)?
            .poll_query()
            .map_err(error)?;
        let runtime = shared_runtime()?;
        let events = runtime
            .block_on(iris_market_core::identity::DeviceLink::fetch_poll_responses(&query))
            .map_err(error)?;
        let (owners, relays) = self
            .inner
            .lock()
            .map_err(error)?
            .ingest_poll_responses(events);
        let authorization = runtime
            .block_on(
                iris_market_core::identity::DeviceLink::fetch_owner_authorizations(
                    &relays, &owners,
                ),
            )
            .map_err(error)?;
        self.inner
            .lock()
            .map_err(error)?
            .apply_approval(Path::new(&account_root), &authorization)
            .map_err(error)
    }
}
mod updater;

/// A service that can hold people's money until they spend it.
#[derive(uniffi::Record)]
pub struct PaymentMint {
    pub url: String,
    /// New money can go in, and come out again later.
    pub open: bool,
    /// What people with money there should know; empty when all is well.
    pub notice: String,
}

/// The mints offered for new payments, best first, without asking them anything.
#[uniffi::export]
pub fn payment_mints() -> Vec<String> {
    iris_market_core::mints::offered()
}

/// Asks these mints whether they still take new money. Waits for the network: call off the main thread.
#[uniffi::export]
pub fn check_payment_mints(mints: Vec<String>) -> Result<Vec<PaymentMint>, MarketError> {
    Ok(shared_runtime()?
        .block_on(iris_market_core::mints::check(mints))
        .into_iter()
        .map(|mint| PaymentMint {
            url: mint.url,
            open: mint.open,
            notice: mint.notice,
        })
        .collect())
}

#[uniffi::export]
pub fn escrow_profile_key(value: String) -> Result<String, MarketError> {
    PublicKey::parse(value.trim())
        .map(|key| key.to_hex())
        .map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn market_app_snapshot_if_changed_skips_unchanged_revision() {
        let secret = generate_secret_key();
        let dir = std::env::temp_dir().join(format!("iris-market-app-snap-{}", &secret[..16]));
        std::fs::create_dir_all(&dir).unwrap();
        let app = MarketApp::new(dir.to_str().unwrap().into(), secret, true).unwrap();
        let initial = app.snapshot().unwrap();
        let rev = serde_json::from_str::<serde_json::Value>(&initial).unwrap()["revision"]
            .as_u64()
            .unwrap();
        assert!(app.snapshot_if_changed(rev).unwrap().is_none());
        let updated = app
            .command(r#"{"type":"set_sort","sort":"newest"}"#.into())
            .unwrap();
        let next_rev = serde_json::from_str::<serde_json::Value>(&updated).unwrap()["revision"]
            .as_u64()
            .unwrap();
        assert!(next_rev > rev);
        assert!(app.snapshot_if_changed(rev).unwrap().is_some());
        assert!(app.snapshot_if_changed(next_rev).unwrap().is_none());
        app.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
