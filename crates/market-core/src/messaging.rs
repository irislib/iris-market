//! Private marketplace conversations over the shared Iris Chat NDR engine.
//!
//! Transport deliberately lives outside this module. `PrivateSubscription::scope`
//! identifies an isolated receive-only anonymous connection. Outbound events must
//! use fresh, send-only anonymous connections, never those used for public Market
//! listings or for receiving. Only acknowledge an outbound event after a relay OK.

mod controls;
mod device_sync;
mod late_devices;
mod pickup_receipt;
mod retention;
pub use retention::Retention;
mod escrow;
pub mod friend_posts;
mod match_chats;
mod names;
/// Private-match alias chats are keyed by match, never by a person.
pub(crate) fn is_match_chat(id: &str) -> bool {
    id.starts_with(match_chats::PREFIX)
}
pub mod mobile_push;
pub mod private_matches;
mod trade_steps;
pub use controls::Reaction;
pub(crate) use device_sync::CopyRecord;
pub use device_sync::DeviceHistory;
pub(crate) use trade_steps::{ProtectedPayment, TradeStepIndex};

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use iris_chat_protocol::{
    APP_KEYS_EVENT_KIND, INVITE_EVENT_KIND, INVITE_LIST_LABEL, INVITE_RESPONSE_KIND, Invite,
    MESSAGE_EVENT_KIND, ProtocolAcceptInviteOutcome, ProtocolDecryptedMessage, ProtocolEffect,
    ProtocolEngine, ProtocolInviteSessionImportOutcome, ProtocolRetryBatch, StorageAdapter,
    StorageError, StorageResult, UnixSeconds, app_keys_event_is_acceptable_for_owner,
    invite_unsigned_event, invite_url, parse_invite_event, parse_invite_response_event,
    parse_invite_url,
};
use nostr::{
    Alphabet, Event, Filter, JsonUtil, Keys, Kind, PublicKey, SingleLetterTag, UnsignedEvent,
};
use nostr_double_ratchet::{
    DeviceMembership, ProtocolContext, SessionManagerSnapshot, VerifiedAppKeysIndex,
};
use rand::{RngCore, rngs::OsRng};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub type MessagingResult<T> = Result<T, String>;
const APP_STATE: &str = "market/private-state-v1";
const MAX_STORED_VALUE: usize = 16 * 1024 * 1024;
/// What every app can read. Older ones drop anything longer without a word.
const MAX_MESSAGE_BYTES: usize = 8 * 1024;
/// What the browser sends at most, counted the way it counts.
const LONGEST_MESSAGE: usize = 16_000;

fn too_long(text: &str) -> bool {
    text.len() > LONGEST_MESSAGE && text.encode_utf16().count() > LONGEST_MESSAGE
}
/// Without the mint's extra signature proofs, which only matter offline.
pub(crate) fn shorten(token: &mut cashu::Token) {
    if let cashu::Token::TokenV4(token) = token {
        for proof in token.token.iter_mut().flat_map(|part| &mut part.proofs) {
            proof.dleq = None;
        }
    }
}
/// A long message as it is sent: its payment codes are written as short as they can be.
fn fitting(text: &str) -> MessagingResult<String> {
    use std::str::FromStr;
    let text = text.trim();
    if text.len() <= MAX_MESSAGE_BYTES {
        return Ok(text.into());
    }
    let (mut short, mut rest, mut code) = (String::new(), text, false);
    while let Some(start) = rest.find("cashu") {
        short.push_str(&rest[..start]);
        rest = &rest[start..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '=')))
            .unwrap_or(rest.len());
        if let Ok(mut token) = cashu::Token::from_str(&rest[..end]) {
            shorten(&mut token);
            short.push_str(&token.to_string());
            code = true;
        } else {
            short.push_str(&rest[..end]);
        }
        rest = &rest[end..];
    }
    short.push_str(rest);
    match too_long(&short) {
        false => Ok(short),
        true if code => Err("This payment code is too long for a message. Add it to your wallet and send the money from there.".into()),
        true => Err("This message is too long. Send it in two parts.".into()),
    }
}
const MAX_OUTBOX: usize = 256;
const MAX_THREADS: usize = 256;
const MAX_THREAD_MESSAGES: usize = 10_000;
const MAX_SEEN: usize = 8192;
/// Codes in one chat whose money is asked about at once.
const LOOK_FOR: usize = 4;
const MOST_COLLECTING: usize = 64;
const INVITE_PREFIX: &str = "double-ratchet/invites/";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Message {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<crate::conversation_context::MessageContext>,
    pub id: String,
    pub text: String,
    pub mine: bool,
    pub created_at: u64,
    #[serde(default)]
    pub created_at_ms: u64,
    pub delivery: String,
    #[serde(default)]
    pub reactions: Vec<Reaction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow: Option<crate::escrow::AgreementMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cashu: Option<CashuPayment>,
    /// Written by an order as it moves along, not typed by a person.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub update: bool,
    /// From before this device joined: history, never news.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read: bool,
    /// What became of the money in it, once this device has found out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub money: Option<MoneyFound>,
    /// How much of it reached this person's wallet, after fees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub came: Option<u64>,
    /// The seller of a cancelled order sends its money back with this.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refund: bool,
    /// The code in it was sent for more than one order, and pays another one of them.
    #[serde(skip)]
    pub other_order: bool,
    /// Its sender said that they took the money back.
    #[serde(skip)]
    pub took_back: bool,
}

impl Message {
    /// Nothing but money, which is in this person's wallet already: there is nothing left to read.
    pub(crate) fn is_collected(&self) -> bool {
        self.money == Some(MoneyFound::Kept) && self.text == PAYMENT_COPY
    }
    /// A payment another device of this person has: copies leave the code itself out.
    pub(crate) fn is_payment_copy(&self) -> bool {
        self.cashu.is_none() && self.text == PAYMENT_COPY
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum MoneyFound {
    /// In this person's wallet: collected, or taken back.
    Kept,
    /// Somebody had used the code before.
    Gone,
}

/// Parsing establishes structure and amount, not mint solvency or unspentness.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CashuPayment {
    pub token: String,
    pub amount: String,
    pub mint: String,
    pub unit: String,
    pub status: String,
    /// The coins in it. The same ones can be written as another code, which holds no other money.
    #[serde(skip)]
    pub coins: Vec<String>,
}

impl CashuPayment {
    pub fn same_money(&self, other: &Self) -> bool {
        self.token == other.token || self.coins.iter().any(|coin| other.coins.contains(coin))
    }
}
/// The coins inside an already-parsed token. Falls back to the raw token string if empty.
fn coins_from_token(token: &cashu::Token, raw: &str) -> Vec<String> {
    let read: Vec<String> = token
        .token_secrets()
        .iter()
        .map(|coin| coin.to_string())
        .collect();
    if read.is_empty() {
        vec![raw.trim().to_owned()]
    } else {
        read
    }
}
/// The coins that a code consists of. One that cannot be read stands for itself.
fn coins(token: &str) -> Vec<String> {
    use std::str::FromStr;
    match cashu::Token::from_str(token.trim()) {
        Ok(code) => coins_from_token(&code, token),
        Err(_) => vec![token.trim().to_owned()],
    }
}
/// Whether a message holds this code, or another one made of the same coins.
fn holds(text: &str, token: &str, coins: &[String]) -> bool {
    text.contains(token)
        || (text.contains("cashu")
            && cashu_content(text)
                .1
                .is_some_and(|sent| sent.coins.iter().any(|coin| coins.contains(coin))))
}

/// Written the way orders write it, without a slash at the end.
fn bare_url(url: &url::Url) -> String {
    url.as_str().trim_end_matches('/').to_owned()
}
/// Stands in the text where a payment code was. Other devices of this person know it.
const PAYMENT_COPY: &str = "Cashu payment";
pub fn cashu_content(text: &str) -> (String, Option<CashuPayment>) {
    use std::str::FromStr;
    if !text.contains("cashu") {
        return (text.to_owned(), None);
    }
    let mut clean = String::with_capacity(text.len());
    let mut payment = None;
    let mut rest = text;
    while let Some(start) = rest.find("cashu") {
        clean.push_str(&rest[..start]);
        rest = &rest[start..];
        if !rest.starts_with("cashuA") && !rest.starts_with("cashuB") {
            clean.push_str("cashu");
            rest = &rest[5..];
            continue;
        }
        let end = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || b"_-=+/".contains(b))
            .count();
        let candidate = &rest[..end];
        if payment.is_none()
            && candidate.len() <= LONGEST_MESSAGE
            && let Ok(token) = cashu::Token::from_str(candidate)
            && let (Ok(amount), Ok(mint)) = (token.value(), token.mint_url())
            && let Ok(url) = url::Url::parse(&mint.to_string())
            && (url.scheme() == "https"
                || crate::escrow::local_test_mint().as_deref() == Some(bare_url(&url).as_str()))
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
        {
            payment = Some(CashuPayment {
                token: candidate.into(),
                amount: amount.to_string(),
                mint: bare_url(&url),
                unit: token
                    .unit()
                    .map(|u| u.to_string())
                    .unwrap_or_else(|| "sat".into()),
                status: "unverified".into(),
                coins: coins_from_token(&token, candidate),
            });
        }
        // Never render bearer material, including malformed payment strings.
        clean.push_str(PAYMENT_COPY);
        rest = &rest[end..];
    }
    clean.push_str(rest);
    (clean, payment)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub name: String,
    pub messages: Vec<Message>,
}

/// A scope MUST NOT share a connection/authentication context with other scopes,
/// public listing traffic, or publishing. No account keys are needed by transport.
#[derive(Clone, Debug)]
pub struct PrivateSubscription {
    pub scope: String,
    pub filter: Filter,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct QueuedPublish {
    #[serde(default)]
    expires_at: Option<u64>,
    event: Event,
    inner_id: Option<String>,
    peer_id: String,
    #[serde(default)]
    recipient_device_owner: Option<PublicKey>,
    #[serde(default)]
    recipient_device: Option<PublicKey>,
}

impl QueuedPublish {
    fn obsolete_message(&self) -> bool {
        self.event.kind.as_u16() as u32 == MESSAGE_EVENT_KIND
            && (self.recipient_device.is_none() || self.event.tags.public_keys().next().is_some())
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct PendingContactMessage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
    peer_id: String,
    rumor: UnsignedEvent,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct PrivateState {
    #[serde(default)]
    retention: Retention,
    #[serde(default)]
    timers: BTreeMap<String, retention::Timer>,
    #[serde(default)]
    notice_history: BTreeMap<String, Vec<u64>>,
    #[serde(default)]
    controls: controls::Controls,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    merchant_notices: BTreeMap<PublicKey, crate::merchant_notice::Notice>,
    #[serde(default)]
    last_message_ms: u64,
    conversations: BTreeMap<String, Conversation>,
    outbox: BTreeMap<String, QueuedPublish>,
    seen: Vec<String>,
    #[serde(default)]
    public_invite: Option<Invite>,
    #[serde(default)]
    authorization_heads: BTreeMap<String, Vec<Event>>,
    #[serde(default)]
    orders: crate::orders::OrderBook,
    // Written with the private order, cleared after the basket has its durable receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_basket_order: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sent_lately: Vec<late_devices::Sent>,
    #[serde(default)]
    friend_posts: friend_posts::Inbox,
    #[serde(default)]
    matches: private_matches::Book,
    #[serde(default)]
    aliases: match_chats::Aliases,
    #[serde(default)]
    trade_steps: Vec<trade_steps::Record>,
    #[serde(default)]
    device_access: nostr_double_ratchet_sync::DeviceAccess,
    #[serde(default)]
    server_copy: crate::server_copy::Saved,
    #[serde(default)]
    pending_invites: BTreeMap<String, Invite>,
    #[serde(default)]
    pending_contact_messages: BTreeMap<String, PendingContactMessage>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    names: BTreeMap<String, Event>,
    /// Codes that the wallet here began to collect and has not told the end of.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    collecting: Vec<String>,
}

struct VerifiedSingleAuth {
    devices: HashSet<PublicKey>,
    non_empty_app_keys: bool,
    min_valid_at: u64,
    expires_at: Option<u64>,
}

struct CachedOwnerAuth {
    single_valid: Option<VerifiedSingleAuth>,
    has_other_devices: bool,
    conflict_or_has_devices: bool,
}

impl CachedOwnerAuth {
    fn is_device_authorized(&self, device: PublicKey) -> bool {
        self.single_valid
            .as_ref()
            .is_some_and(|valid| valid.devices.contains(&device))
    }
}

/// The state needs to know a code again, not to hold a second copy of the money.
fn code_name(token: &str) -> String {
    use sha2::Digest;
    format!("{:x}", Sha256::digest(token.trim()))
}

const MAX_CASHU_CACHE: usize = 1024;

fn state_hash(json: &str) -> [u8; 32] {
    use sha2::Digest;
    Sha256::digest(json.as_bytes()).into()
}

fn cashu_content_hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    crate::escrow::local_test_mint().hash(&mut hasher);
    hasher.finish()
}

/// All protocol keys, plaintext messages and queued ciphertext are encrypted at
/// rest. SQLite transaction boundaries cover both the protocol checkpoint and the
/// user-visible state/outbox, including rollback/reload on failed mutations.
type CashuCacheMap = HashMap<(String, u64), (String, Option<CashuPayment>)>;

pub struct Messaging {
    keys: Keys,
    owner: PublicKey,
    owner_keys: Option<Keys>,
    store: Arc<EncryptedStore>,
    engine: ProtocolEngine,
    state: PrivateState,
    exchange: device_sync::Exchange,
    seen_index: HashSet<String>,
    read_index: HashSet<String>,
    auth_cache: RefCell<HashMap<String, Arc<CachedOwnerAuth>>>,
    handoff_pubkeys: RefCell<HashMap<String, String>>,
    cashu_cache: RefCell<CashuCacheMap>,
    #[cfg(test)]
    cashu_decodes: std::cell::Cell<usize>,
    outbox_generation: u64,
    last_saved_state_hash: Option<[u8; 32]>,
}

impl Messaging {
    pub fn open(data_dir: &Path, keys: Keys) -> MessagingResult<Self> {
        Self::open_identity(data_dir, keys.public_key(), Some(keys.clone()), keys, None)
    }

    pub fn open_identity(
        data_dir: &Path,
        owner: PublicKey,
        owner_keys: Option<Keys>,
        device_keys: Keys,
        authorization: Option<&Event>,
    ) -> MessagingResult<Self> {
        if owner_keys
            .as_ref()
            .is_some_and(|keys| keys.public_key() != owner)
        {
            return Err("The profile key does not match this profile".into());
        }
        // The existing key remains the at-rest key for legacy profiles. New
        // accounts use their stable device key, independent of owner signing.
        let store = Arc::new(EncryptedStore::open(data_dir, &device_keys)?);
        let owner_binding = "market/account-owner-v1";
        match store.get(owner_binding).map_err(storage_error)? {
            Some(stored) if stored != owner.to_hex() => {
                return Err("Existing conversations belong to a different profile".into());
            }
            Some(_) => {}
            None => {
                if owner != device_keys.public_key()
                    && !store.list("").map_err(storage_error)?.is_empty()
                {
                    return Err("Existing conversations belong to a different profile".into());
                }
                store
                    .put(owner_binding, owner.to_hex())
                    .map_err(storage_error)?;
            }
        }
        let mut engine = make_engine(Arc::clone(&store), owner, &device_keys)?;
        if let Some(keys) = &owner_keys {
            engine
                .authenticate_local_owner_for_sending(keys)
                .map_err(protocol_error)?;
        }
        let (mut state, last_saved_state_hash) = read_state_with_hash(&store)?;
        // Earlier versions opened an empty chat with oneself for every further device.
        let own = owner.to_hex();
        let mut last_saved_state_hash = last_saved_state_hash;
        if (state.conversations.get(&own)).is_some_and(|chat| chat.messages.is_empty()) {
            state.conversations.remove(&own);
            last_saved_state_hash = None;
        }
        let mut seen_index = HashSet::with_capacity(state.seen.len());
        state.seen.retain(|id| seen_index.insert(id.clone()));
        let mut read_index = HashSet::with_capacity(state.controls.read.len());
        state
            .controls
            .read
            .retain(|id| read_index.insert(id.clone()));
        let mut this = Self {
            owner,
            owner_keys,
            keys: device_keys,
            store,
            engine,
            state,
            exchange: device_sync::Exchange::default(),
            seen_index,
            read_index,
            auth_cache: RefCell::default(),
            handoff_pubkeys: RefCell::default(),
            cashu_cache: RefCell::default(),
            #[cfg(test)]
            cashu_decodes: std::cell::Cell::new(0),
            outbox_generation: 0,
            last_saved_state_hash,
        };
        if this.follow_devices() {
            this.transaction(|_| Ok(()))?;
        }
        let obsolete = this
            .state
            .outbox
            .values()
            .any(QueuedPublish::obsolete_message);
        if obsolete
            || this.history_due(now())
            || this
                .state
                .merchant_notices
                .values()
                .any(|n| n.needs_history())
        {
            this.transaction(|this| {
                if obsolete {
                    let mut affected = std::collections::BTreeSet::new();
                    this.state.outbox.retain(|_, queued| {
                        if !queued.obsolete_message() {
                            return true;
                        }
                        affected.extend(queued.inner_id.iter().cloned());
                        false
                    });
                    for queued in this.state.outbox.values() {
                        if let Some(id) = &queued.inner_id {
                            affected.remove(id);
                        }
                    }
                    for thread in this.state.conversations.values_mut() {
                        for msg in &mut thread.messages {
                            if msg.mine && msg.delivery == "pending" && affected.contains(&msg.id) {
                                msg.delivery = "failed".into();
                            }
                        }
                    }
                }
                for (seller, row) in &mut this.state.merchant_notices {
                    if row.needs_history() {
                        this.state
                            .notice_history
                            .entry(seller.to_hex())
                            .or_default()
                            .push(row.created());
                        row.recorded = true;
                    }
                }
                this.prune_history(now());
                Ok(())
            })?;
        }
        if let Some(event) = authorization {
            if event.pubkey != owner {
                return Err("Device authorization belongs to a different profile".into());
            }
            this.ingest_authorization(event)?;
        }
        Ok(this)
    }

    pub fn can_send(&self) -> bool {
        match self.engine.signed_local_device_authorization() {
            Some(authorized) => authorized,
            None => self.owner == self.keys.public_key(),
        }
    }
    pub fn needs_legacy_device_approval(&self) -> bool {
        self.owner == self.keys.public_key()
            && self.engine.signed_local_device_authorization().is_none()
    }
    pub fn import_link_session(
        &mut self,
        event_id: &str,
        owner: PublicKey,
        approver: PublicKey,
        session: iris_chat_protocol::SessionState,
    ) -> MessagingResult<()> {
        self.require_authorization()?;
        if owner != self.owner {
            return Err("Device link belongs to a different profile".into());
        }
        self.transaction(|this| {
            match this
                .engine
                .import_private_invite_session_once(
                    event_id,
                    owner,
                    approver,
                    session,
                    UnixSeconds(now()),
                )
                .map_err(protocol_error)?
            {
                ProtocolInviteSessionImportOutcome::Imported(batch) => this.apply_batch(batch),
                ProtocolInviteSessionImportOutcome::AlreadyImported => Ok(()),
                ProtocolInviteSessionImportOutcome::Blocked(_) => {
                    Err("Approving device is not authorized".into())
                }
            }
        })
    }
    pub fn device_public_key(&self) -> PublicKey {
        self.keys.public_key()
    }
    fn require_authorization(&self) -> MessagingResult<()> {
        if self.can_send() {
            Ok(())
        } else {
            Err("This device needs account approval before messaging".into())
        }
    }

    #[cfg(test)]
    pub(crate) fn write_count(&self) -> usize {
        self.store.writes.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn outbox_generation(&self) -> u64 {
        self.outbox_generation
    }

    pub(super) fn bump_outbox_generation(&mut self) {
        self.outbox_generation = self.outbox_generation.wrapping_add(1);
    }

    fn cashu_content_cached(&self, message_id: &str, text: &str) -> (String, Option<CashuPayment>) {
        if !text.contains("cashu") {
            return (text.to_owned(), None);
        }
        let hash = cashu_content_hash(text);
        if let Some(cached) = self
            .cashu_cache
            .borrow()
            .get(&(message_id.to_owned(), hash))
        {
            return cached.clone();
        }
        #[cfg(test)]
        self.cashu_decodes.set(self.cashu_decodes.get() + 1);
        let parsed = cashu_content(text);
        let mut cache = self.cashu_cache.borrow_mut();
        if cache.len() >= MAX_CASHU_CACHE {
            cache.clear();
        }
        cache.insert((message_id.to_owned(), hash), parsed.clone());
        parsed
    }

    pub(crate) fn is_message_read(&self, id: &str) -> bool {
        if self.read_index.len() == self.state.controls.read.len() {
            self.read_index.contains(id)
        } else {
            self.state.controls.read.iter().any(|r| r == id)
        }
    }

    pub(super) fn record_seen(&mut self, id: String) {
        if self.seen_index.len() != self.state.seen.len() {
            self.seen_index = self.state.seen.iter().cloned().collect();
        }
        if self.seen_index.insert(id.clone()) {
            self.state.seen.push(id);
            if self.state.seen.len() > MAX_SEEN {
                let excess = self.state.seen.len() - MAX_SEEN;
                for removed in self.state.seen.drain(..excess) {
                    self.seen_index.remove(&removed);
                }
            }
        }
    }

    fn cached_owner_auth(&self, owner: PublicKey, at: u64) -> Option<Arc<CachedOwnerAuth>> {
        let owner_hex = owner.to_hex();
        let heads = self.state.authorization_heads.get(&owner_hex)?;
        if let Some(cached) = self.auth_cache.borrow().get(&owner_hex) {
            let still_valid = cached.single_valid.as_ref().is_none_or(|valid| {
                at >= valid.min_valid_at && valid.expires_at.is_none_or(|exp| at < exp)
            });
            if still_valid {
                return Some(Arc::clone(cached));
            }
        }
        let has_other_devices = heads.iter().any(|event| {
            iris_chat_protocol::AppKeys::from_event(event)
                .is_ok_and(|keys| keys.get_all_devices().len() > 1)
        });
        let conflict_or_has_devices = heads.len() > 1
            || heads.iter().any(|event| {
                iris_chat_protocol::AppKeys::from_event(event)
                    .is_ok_and(|keys| !keys.get_all_devices().is_empty())
            });
        let single_valid = if heads.len() == 1 {
            let head = &heads[0];
            let parsed = iris_chat_protocol::AppKeys::from_event(head).ok();
            let non_empty_app_keys = parsed
                .as_ref()
                .is_some_and(|keys| !keys.get_all_devices().is_empty());
            let mut verified = VerifiedAppKeysIndex::default();
            if verified.ingest(head.clone(), at).is_ok() {
                let devices = parsed
                    .into_iter()
                    .flat_map(|keys| keys.get_all_devices())
                    .map(|entry| entry.identity_pubkey)
                    .filter(|device| {
                        verified.membership(owner, *device) == DeviceMembership::Authorized
                    })
                    .collect();
                Some(VerifiedSingleAuth {
                    devices,
                    non_empty_app_keys,
                    min_valid_at: head.created_at.as_secs().saturating_sub(300),
                    expires_at: head.tags.expiration().map(|t| t.as_secs()),
                })
            } else {
                None
            }
        } else {
            None
        };
        let entry = Arc::new(CachedOwnerAuth {
            single_valid,
            has_other_devices,
            conflict_or_has_devices,
        });
        let mut cache = self.auth_cache.borrow_mut();
        if cache.len() >= 512 {
            cache.clear();
        }
        cache.insert(owner_hex, Arc::clone(&entry));
        Some(entry)
    }

    pub(crate) fn knows_merchant_chat(&self, merchant: PublicKey) -> bool {
        self.engine.has_usable_direct_session_for_owner(merchant)
            || self
                .cached_owner_auth(merchant, now())
                .is_some_and(|auth| auth.conflict_or_has_devices)
    }

    pub(crate) fn merchant_notices(&self) -> &BTreeMap<PublicKey, crate::merchant_notice::Notice> {
        &self.state.merchant_notices
    }

    pub(crate) fn save_merchant_notice(
        &mut self,
        merchant: PublicKey,
        mut notice: crate::merchant_notice::Notice,
    ) -> MessagingResult<()> {
        self.transaction(|this| {
            this.state
                .merchant_notices
                .retain(|_, row| row.until > now());
            if this.state.merchant_notices.len() >= 128
                && !this.state.merchant_notices.contains_key(&merchant)
            {
                return Err("Too many recent seller notifications".into());
            }
            if notice.needs_history() {
                let history = this
                    .state
                    .notice_history
                    .entry(merchant.to_hex())
                    .or_default();
                if !history.contains(&notice.created()) {
                    history.push(notice.created());
                }
                notice.recorded = true;
                this.prune_history(now());
            }
            this.state.merchant_notices.insert(merchant, notice);
            Ok(())
        })
    }

    /// The returned link is a private capability; never publish it as a listing
    /// tag, put it in analytics, or append it to a download-site URL.
    pub fn invite(&self) -> MessagingResult<String> {
        self.require_authorization()?;
        let invite = self
            .engine
            .local_invite()
            .ok_or("Messaging invitation is unavailable")?;
        invite_url(&invite, "https://market.iris.to/invite").map_err(protocol_error)
    }

    /// Deliberate public-contact opt-in, normally paired with publishing a listing.
    /// This uses a different capability from the privately shared invitation.
    /// The caller publishes the returned standard contact record as public data;
    /// it must never put private invitation URLs into listing tags.
    pub fn public_contact_event(&mut self) -> MessagingResult<Event> {
        self.require_authorization()?;
        if let Some(invite) = self.state.public_invite.as_ref() {
            return invite_unsigned_event(invite)
                .map_err(protocol_error)?
                .sign_with_keys(&self.keys)
                .map_err(protocol_error);
        }
        self.transaction(|this| {
            let mut invite = Invite::create_new(
                this.keys.public_key(),
                Some(this.keys.public_key().to_hex()),
                None,
            )
            .map_err(protocol_error)?;
            invite.owner_public_key = Some(this.owner);
            let event = invite_unsigned_event(&invite)
                .map_err(protocol_error)?
                .sign_with_keys(&this.keys)
                .map_err(protocol_error)?;
            this.state.public_invite = Some(invite);
            Ok(event)
        })
    }

    /// Approved devices advertise the canonical public contact capability on
    /// account open, including linked devices that cannot publish listings.
    /// Legacy owner=device profiles remain private until an explicit action.
    pub fn registered_contact_event(&mut self) -> MessagingResult<Option<Event>> {
        if !self.is_registered() {
            return Ok(None);
        }
        self.public_contact_event().map(Some)
    }
    /// The newest signed device list known here, while it names this device. Nobody can reach a
    /// device without it, so it is announced along with the contact: servers may have lost it.
    pub fn registered_device_list(&self) -> Option<Event> {
        match self
            .state
            .authorization_heads
            .get(&self.owner.to_hex())?
            .as_slice()
        {
            [list] if self.is_registered() => Some(list.clone()),
            _ => None,
        }
    }
    /// The owner uses more than this device. Orders stay on the device that made them.
    pub(crate) fn has_other_devices(&self) -> bool {
        self.cached_owner_auth(self.owner, now())
            .is_some_and(|auth| auth.has_other_devices)
    }
    /// The owner's signed device list names this device.
    pub(crate) fn is_registered(&self) -> bool {
        self.engine.signed_local_device_authorization() == Some(true)
    }

    /// Fetch this filter through its own anonymous discovery connection. The
    /// expected seller identity comes from the verified listing, never a model.
    pub fn contact_discovery_filter(author: &str) -> MessagingResult<PrivateSubscription> {
        let author = PublicKey::parse(author).map_err(|_| "Invalid listing author".to_string())?;
        Ok(PrivateSubscription {
            scope: format!("private-contact-discovery-{}", author.to_hex()),
            filter: Filter::new()
                .kind(Kind::from(INVITE_EVENT_KIND as u16))
                .author(author)
                .custom_tag(SingleLetterTag::lowercase(Alphabet::L), INVITE_LIST_LABEL)
                .limit(16),
        })
    }

    pub fn accept_public_contact_event(
        &mut self,
        event: &Event,
        expected_author: &str,
    ) -> MessagingResult<String> {
        if event.as_json().len() > 64 * 1024 {
            return Err("Contact invitation is too large".into());
        }
        let expected =
            PublicKey::parse(expected_author).map_err(|_| "Invalid listing author".to_string())?;
        event
            .verify()
            .map_err(|_| "Contact invitation signature is invalid".to_string())?;
        if event.kind.as_u16() as u32 != INVITE_EVENT_KIND {
            return Err("Contact invitation does not belong to this listing's author".into());
        }
        let mut invite = parse_invite_event(event).map_err(protocol_error)?;
        let claimed = invite.owner_public_key.is_some() || invite.inviter_owner_pubkey.is_some();
        if invite.inviter_device_pubkey.to_bytes() != event.pubkey.to_bytes()
            || (claimed && invite_owner(&invite)? != expected)
        {
            return Err("Contact invitation identity could not be verified".into());
        }
        if !event.tags.iter().any(|tag| {
            let values = tag.as_slice();
            values.len() == 2 && values[0] == "d" && values[1].starts_with(INVITE_PREFIX)
        }) {
            return Err("This is not an Iris Chat contact invitation".into());
        }
        // Public JS device invites deliberately omit an owner tag. The listing
        // identifies the expected owner; the engine must verify its signed roster.
        invite.owner_public_key = Some(expected);
        invite.inviter_owner_pubkey = Some(nostr_double_ratchet::OwnerPubkey::from_bytes(
            expected.to_bytes(),
        ));
        self.accept_invite(
            &invite_url(&invite, "https://market.iris.to/invite").map_err(protocol_error)?,
        )
    }

    pub fn accept_invite(&mut self, input: &str) -> MessagingResult<String> {
        self.accept_invite_inner(input, false).map(|(peer, _)| peer)
    }

    /// Explicit user invitation acceptance is durable before any discovery.
    /// Missing signed owner evidence queues the capability encrypted at rest;
    /// the normal isolated roster subscription wakes verified acceptance.
    pub fn accept_invite_locally(&mut self, input: &str) -> MessagingResult<bool> {
        self.accept_invite_inner(input, true)
            .map(|(_, accepted)| accepted)
    }

    fn accept_invite_inner(
        &mut self,
        input: &str,
        queue_missing: bool,
    ) -> MessagingResult<(String, bool)> {
        self.require_authorization()?;
        if input.len() > 64 * 1024 {
            return Err("Invitation is too large".into());
        }
        let invite = parse_invite_url(input.trim())
            .map_err(|_| "This invitation is not valid".to_string())?;
        let peer = invite_owner(&invite)?;
        if invite.inviter_device_pubkey.to_bytes() == self.keys.public_key().to_bytes() {
            return Err("This is this device’s own invitation".into());
        }
        self.transaction(move |this| this.accept_parsed_invite(&invite, peer, queue_missing))
    }

    fn accept_parsed_invite(
        &mut self,
        invite: &Invite,
        peer: PublicKey,
        queue_missing: bool,
    ) -> MessagingResult<(String, bool)> {
        let outcome = self
            .engine
            .accept_invite(invite, Some(peer))
            .map_err(protocol_error)?;
        match outcome {
            ProtocolAcceptInviteOutcome::Accepted(result) => {
                let id = result.owner_pubkey.to_hex();
                if result.owner_pubkey != self.owner {
                    self.ensure_conversation(&id)?;
                }
                self.queue_effects(result.effects)?;
                self.state.pending_invites.remove(&id);
                Ok((id, true))
            }
            ProtocolAcceptInviteOutcome::Blocked(
                iris_chat_protocol::ProtocolAcceptInviteBlock::MissingOwnerRoster { .. },
            ) => {
                if !queue_missing {
                    return Err(
                        "Load this person's signed device authorization before connecting".into(),
                    );
                }
                let id = peer.to_hex();
                if self.state.pending_invites.len() >= 32
                    && !self.state.pending_invites.contains_key(&id)
                {
                    return Err("Too many invitations are waiting for device approval".into());
                }
                if peer != self.owner {
                    self.ensure_conversation(&id)?;
                }
                self.state
                    .pending_invites
                    .insert(id.clone(), invite.clone());
                Ok((id, false))
            }
            ProtocolAcceptInviteOutcome::Blocked(
                iris_chat_protocol::ProtocolAcceptInviteBlock::UnauthorizedDevice { .. },
            ) => Err("This device is no longer authorized by its account".into()),
        }
    }

    fn retry_invitations(&mut self) -> MessagingResult<()> {
        if !self.can_send() {
            return Ok(());
        }
        for (id, invite) in self.state.pending_invites.clone() {
            let peer = PublicKey::from_hex(&id).map_err(protocol_error)?;
            let outcome = self
                .engine
                .accept_invite(&invite, Some(peer))
                .map_err(protocol_error)?;
            if let ProtocolAcceptInviteOutcome::Accepted(result) = outcome {
                self.queue_effects(result.effects)?;
                self.state.pending_invites.remove(&id);
            }
            // Missing, conflicting and revoked owner evidence never authorizes
            // a connection. Keep the encrypted intent for a later valid roster.
        }
        Ok(())
    }

    /// Public authorization is accepted only as exact signed evidence. The
    /// shared engine owns timestamp conflicts, revocations and persisted proofs.
    pub fn ingest_authorization(&mut self, event: &Event) -> MessagingResult<()> {
        if !app_keys_event_is_acceptable_for_owner(event.pubkey, event, now()) {
            return Err("Invalid signed device authorization".into());
        }
        self.transaction(|this| {
            let owner_hex = event.pubkey.to_hex();
            this.auth_cache.borrow_mut().remove(&owner_hex);
            let heads = this.state.authorization_heads.entry(owner_hex).or_default();
            let newest = heads.first().map(|head| head.created_at);
            if newest.is_none_or(|time| event.created_at > time) {
                *heads = vec![event.clone()];
            } else if newest == Some(event.created_at)
                && !heads.iter().any(|head| head.id == event.id)
                && heads.len() < 2
            {
                // Two differing latest heads suffice to retain a conflict. Never
                // discard one in favor of arrival order or a cached roster.
                heads.push(event.clone());
            }
            let before = this
                .engine
                .known_device_identity_pubkeys_for_owner(event.pubkey);
            let batch = this
                .engine
                .ingest_app_keys_event(event)
                .map_err(protocol_error)?;
            let after = this
                .engine
                .known_device_identity_pubkeys_for_owner(event.pubkey);
            if before.iter().any(|device| !after.contains(device)) {
                // Already sealed envelopes cannot be retargeted. Preserve their
                // visible messages, but never retry a removed device's copies.
                let peer = event.pubkey.to_hex();
                this.state.outbox.retain(|_, queued| queued.peer_id != peer);
                this.state
                    .pending_contact_messages
                    .retain(|_, queued| queued.peer_id != peer);
                if let Some(thread) = this.state.conversations.get_mut(&peer) {
                    for message in &mut thread.messages {
                        if message.mine && message.delivery == "pending" {
                            message.delivery = "failed".into();
                        }
                    }
                }
            }
            if event.pubkey == this.owner {
                this.follow_devices();
            }
            this.apply_batch(batch)?;
            this.reach_late_devices(event.pubkey)
        })
    }

    pub fn authorization_filter(owner: PublicKey) -> Filter {
        Filter::new()
            .kind(Kind::from(APP_KEYS_EVENT_KIND as u16))
            .author(owner)
            .limit(16)
    }

    pub fn invitation_owner(input: &str) -> MessagingResult<PublicKey> {
        if input.len() > 64 * 1024 {
            return Err("Invitation is too large".into());
        }
        invite_owner(&parse_invite_url(input.trim()).map_err(protocol_error)?)
    }

    /// An explicit contact action saves only local intent. The protocol engine
    /// still requires device approval and verified peer evidence before delivery.
    pub fn open_contact(&mut self, author: &str) -> MessagingResult<()> {
        let peer = PublicKey::parse(author).map_err(|_| "Invalid contact".to_string())?;
        if peer == self.owner || peer == self.keys.public_key() {
            return Err("Choose another person to contact".into());
        }
        self.transaction(|this| this.ensure_conversation(&peer.to_hex()))
    }

    fn next_message_millis(&mut self) -> u64 {
        let clock = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        let next = clock.max(self.state.last_message_ms.saturating_add(1));
        self.state.last_message_ms = next;
        next
    }

    pub fn send(&mut self, peer_id: &str, text: &str) -> MessagingResult<()> {
        self.send_with_context(peer_id, text, None)
    }

    pub fn send_with_context(
        &mut self,
        peer_id: &str,
        text: &str,
        context: Option<crate::conversation_context::MessageContext>,
    ) -> MessagingResult<()> {
        self.send_private(peer_id, text, context, None)
    }

    fn send_private(
        &mut self,
        peer_id: &str,
        text: &str,
        context: Option<crate::conversation_context::MessageContext>,
        escrow: Option<crate::escrow::AgreementMessage>,
    ) -> MessagingResult<()> {
        if peer_id.starts_with(match_chats::PREFIX) {
            if context.is_some() || escrow.is_some() {
                return Err("Private match chats carry text only".into());
            }
            return self.send_alias_text(peer_id, text);
        }
        self.require_authorization()?;
        if let Some(value) = &context {
            value.validate().map_err(str::to_string)?;
        }

        let peer = PublicKey::parse(peer_id).map_err(|_| "Invalid conversation".to_string())?;
        let id = peer.to_hex();
        if let Some(order_id) = context.as_ref().and_then(|c| c.order_id.as_ref())
            && !self
                .state
                .orders
                .context_participant(order_id, &self.owner.to_hex(), &id)
        {
            return Err("This order is not shared with this person".into());
        }
        let text = fitting(text)?;
        if text.is_empty() {
            return Err("Write a message first".into());
        }
        if !self.state.conversations.contains_key(&id)
            && !self.state.notice_history.contains_key(&id)
        {
            return Err("Accept a private invitation first".into());
        }
        self.transaction(move |this| {
            this.ensure_conversation(&id)?;
            if this.state.outbox.len() + this.state.pending_contact_messages.len() >= MAX_OUTBOX {
                return Err("Connect to send queued messages before sending more".into());
            }
            let millis = this.next_message_millis();
            let now = millis / 1000;
            let mut rumor = UnsignedEvent::from_json(serde_json::json!({"pubkey":this.keys.public_key(),"kind":14,"created_at":now,"content":text,"tags":[["p",id],["ms",millis.to_string()]]}).to_string()).map_err(protocol_error)?;
            if let Some(value) = &context { rumor.tags.push(value.tag()?); }
            if let Some(value) = &escrow { rumor.tags.push(value.tag().map_err(|e|e.to_string())?); }
            let expires_at = if escrow.is_none() {
                this.chat_timer(&id).map(|ttl| now.saturating_add(ttl))
            } else { None };
            if let Some(end) = expires_at {
                rumor.tags.push(nostr::Tag::expiration(nostr::Timestamp::from(end)));
            }
            rumor.ensure_id();
            if !this.contact_recipient_ready(peer) {
                let message_id = rumor.id.as_ref().ok_or("Private message identity is unavailable")?.to_hex();
                this.state.pending_contact_messages.insert(message_id.clone(), PendingContactMessage { peer_id: id.clone(), rumor, expires_at });
                return this.append(&id, Message { expires_at, id:message_id, took_back:false, order_id:context.as_ref().and_then(|value|value.order_id.clone()), context, text, mine:true, created_at:now, created_at_ms:millis, delivery:"pending".into(), escrow, cashu:None, money:None,came:None, refund:false, other_order:false, reactions:Vec::new(), update:false, read:false });
            }
            let result = this.send_out(peer, rumor)?;
            let effects = result.effects;
            this.append(
                &id,
                Message {
                    expires_at,
                    id: result.message_id,
                    order_id: context.as_ref().and_then(|c| c.order_id.clone()),
                    context,
                    text,
                    mine: true,
                    created_at: now,
                    created_at_ms: millis,
                    delivery: "pending".into(),
                    escrow,
                    cashu: None,
                    money: None,
                    came: None, refund: false, other_order: false,
 took_back: false,
                reactions: Vec::new(),
                update: false,
                read: false,
                },
            )?;
            this.queue_effects(effects)
        })
    }

    pub fn receive(&mut self, event: &Event) -> MessagingResult<()> {
        if event.as_json().len() > 128 * 1024 {
            return Err("Private event is too large".into());
        }
        event
            .verify()
            .map_err(|_| "Private event signature is invalid".to_string())?;
        if let Some(result) = self.receive_alias(event) {
            return result;
        }
        if event.kind.as_u16() as u32 == APP_KEYS_EVENT_KIND {
            if event.pubkey != self.owner && !self.wants_private_peer(event.pubkey) {
                return Err("Unrequested device authorization".into());
            }
            return self.ingest_authorization(event);
        }
        if event.kind.as_u16() as u32 == INVITE_EVENT_KIND {
            let invite = parse_invite_event(event).map_err(protocol_error)?;
            let owner =
                if invite.owner_public_key.is_some() || invite.inviter_owner_pubkey.is_some() {
                    invite_owner(&invite)?
                } else if self
                    .state
                    .conversations
                    .contains_key(&event.pubkey.to_hex())
                {
                    // A locally requested legacy owner may sign its own public
                    // invitation without a separate device-roster announcement.
                    event.pubkey
                } else {
                    let owners = self
                        .engine
                        .known_verified_peer_owner_pubkeys()
                        .into_iter()
                        .filter(|owner| {
                            self.engine
                                .owner_device_binding_is_verified(*owner, event.pubkey)
                        })
                        .collect::<Vec<_>>();
                    if owners.len() != 1 {
                        return Err("Device invitation has no unique verified account".into());
                    }
                    owners[0]
                };
            if let Some(auth) = self.cached_owner_auth(owner, now())
                && !auth.is_device_authorized(event.pubkey)
            {
                return Err("Device invitation is not authorized by its owner".into());
            }
            if owner != self.owner
                && event.pubkey == owner
                && self.wants_private_peer(owner)
                && !self.state.authorization_heads.contains_key(&owner.to_hex())
                && !self.contact_recipient_ready(owner)
            {
                // Reuse signature, invitation ownership, roster/revocation and
                // local authorization checks; never treat discovery as approval.
                return self
                    .accept_public_contact_event(event, &owner.to_hex())
                    .map(|_| ());
            }
            if (owner != self.owner && !self.wants_private_peer(owner))
                || !self
                    .engine
                    .owner_device_binding_is_verified(owner, event.pubkey)
            {
                return Err("Unrequested device invitation".into());
            }
            return self.transaction(|this| {
                let batch = this
                    .engine
                    .observe_invite_event(event)
                    .map_err(protocol_error)?;
                this.apply_batch(batch)
            });
        }
        if !matches!(
            event.kind.as_u16() as u32,
            INVITE_RESPONSE_KIND | MESSAGE_EVENT_KIND
        ) {
            return Err("Unsupported private event".into());
        }
        let id = event.id.to_hex();
        if self.seen_index.contains(&id) {
            return Ok(());
        }
        self.transaction(|this| {
            if event.kind.as_u16() as u32 == INVITE_RESPONSE_KIND {
                let envelope = parse_invite_response_event(event).map_err(protocol_error)?;
                let is_public_contact = this.state.public_invite.as_ref().is_some_and(|invite| {
                    invite.inviter_ephemeral_public_key == envelope.recipient
                });
                if is_public_contact {
                    this.receive_public_contact_response(event)?;
                } else {
                    let batch = this
                        .engine
                        .observe_invite_response_event(event)
                        .map_err(protocol_error)?;
                    this.apply_batch(batch)?;
                }
            } else if let Some(message) = this
                .engine
                .process_direct_message_event(event)
                .map_err(protocol_error)?
            {
                this.apply_delivery(message)?;
            }
            let batch = this
                .engine
                .retry_pending_protocol(iris_chat_protocol::NdrUnixSeconds(now()))
                .map_err(protocol_error)?;
            this.apply_batch(batch)?;
            this.engine
                .ack_pending_decrypted_deliveries()
                .map_err(protocol_error)?;
            this.record_seen(id);
            Ok(())
        })
    }

    /// Call on reconnect or a paced retry tick; it never performs network I/O.
    pub fn retry(&mut self) -> MessagingResult<()> {
        let orders = self.ready_order_jobs()?;
        if !self
            .engine
            .has_due_pending_retry_work(iris_chat_protocol::NdrUnixSeconds(now()))
            && orders.is_empty()
            && !self
                .state
                .orders
                .jobs
                .iter()
                .any(|job| job.action == "location" && !self.state.orders.can_publish(&job.id))
            && self.state.pending_invites.is_empty()
            && !self.state.matches.expired(now())
            && !self.history_due(now())
            && !self.has_control_work()
            && self.next_sync(now()).is_none_or(|due| due > now())
            && !self.state.pending_contact_messages.values().any(|queued| {
                queued.expires_at.is_some_and(|deadline| deadline <= now())
                    || PublicKey::from_hex(&queued.peer_id)
                        .is_ok_and(|peer| self.contact_recipient_ready(peer))
            })
        {
            return Ok(());
        }
        self.transaction(|this| {
            this.prune_history(now());
            this.state.matches.prune(now());
            this.send_control_jobs()?;
            this.retry_invitations()?;
            this.send_pending_contacts()?;
            this.prepare_order_threads()?;
            this.send_order_jobs(orders)?;
            let batch = this
                .engine
                .retry_pending_protocol(iris_chat_protocol::NdrUnixSeconds(now()))
                .map_err(protocol_error)?;
            this.apply_batch(batch)?;
            this.sync_devices()?;
            this.engine
                .ack_pending_decrypted_deliveries()
                .map_err(protocol_error)
        })
    }

    /// Return how long background private loops should sleep before checking
    /// timed protocol retries or message/order expiry, or `None` when fully idle.
    pub(crate) fn next_retry_delay(&self) -> Option<std::time::Duration> {
        let at = now();
        if self.engine.has_pending_retry_work()
            || !self.state.pending_invites.is_empty()
            || self.has_control_work()
            || self.state.orders.jobs.iter().any(|job| !job.handed)
        {
            return Some(std::time::Duration::from_secs(5));
        }
        if self.state.matches.expired(at)
            || self.history_due(at)
            || self.state.pending_contact_messages.values().any(|queued| {
                queued.expires_at.is_some_and(|deadline| deadline <= at)
                    || PublicKey::from_hex(&queued.peer_id)
                        .is_ok_and(|peer| self.contact_recipient_ready(peer))
            })
        {
            return Some(std::time::Duration::from_secs(1));
        }
        let next_contact_expiry = self
            .state
            .pending_contact_messages
            .values()
            .filter_map(|queued| queued.expires_at)
            .filter(|&deadline| deadline > at)
            .min();
        [
            self.next_expiry(at),
            next_contact_expiry,
            self.next_sync(at),
        ]
        .into_iter()
        .flatten()
        .min()
        .map(|deadline| std::time::Duration::from_secs(deadline.saturating_sub(at).max(1)))
    }

    fn contact_recipient_ready(&self, peer: PublicKey) -> bool {
        self.contact_ready_with_snapshot(peer, &self.engine.session_manager_snapshot())
    }

    fn contact_ready_with_snapshot(
        &self,
        peer: PublicKey,
        snapshot: &SessionManagerSnapshot,
    ) -> bool {
        let Some(user) = snapshot
            .users
            .iter()
            .find(|user| user.owner_pubkey.to_bytes() == peer.to_bytes())
        else {
            return false;
        };
        let Some(roster) = &user.roster else {
            return false;
        };
        let verified_devices = self
            .engine
            .known_device_identity_pubkeys_for_owner_with_snapshot(snapshot, peer);
        let cached_auth = self.cached_owner_auth(peer, now());
        if cached_auth
            .as_ref()
            .is_some_and(|auth| auth.single_valid.is_none())
        {
            return false;
        }
        // Preserve prepared legacy private-invitation handshakes, even before
        // their roster appears in the engine's signed-device projection. A
        // locally opened unknown profile has neither this roster nor a target.
        user.devices.iter().any(|device| {
            let key = PublicKey::from_slice(&device.device_pubkey.to_bytes()).ok();
            device.authorized
                && !device.is_stale
                && roster
                    .devices()
                    .iter()
                    .any(|entry| entry.device_pubkey == device.device_pubkey)
                && key.is_some_and(|key| {
                    if let Some(auth) = cached_auth.as_ref() {
                        auth.is_device_authorized(key)
                    } else {
                        key == peer || verified_devices.contains(&key)
                    }
                })
                && (device.public_invite.as_ref().is_some_and(|invite| {
                    invite.max_uses.is_none_or(|max| invite.used_by.len() < max)
                        || invite.used_by.contains(&snapshot.local_device_pubkey)
                }) || device
                    .active_session
                    .iter()
                    .chain(&device.inactive_sessions)
                    .any(|session| {
                        // Match NDR Session::can_send without cloning ratchet keys.
                        session.metadata_privacy_version
                            == nostr_double_ratchet::METADATA_PRIVACY_VERSION
                            && session.their_next_nostr_public_key.is_some()
                            && session.our_current_nostr_key.is_some()
                    }))
        })
    }

    fn send_pending_contacts(&mut self) -> MessagingResult<()> {
        let at = now();
        self.state
            .pending_contact_messages
            .retain(|_, queued| queued.expires_at.is_none_or(|deadline| deadline > at));
        if !self.can_send() {
            return Ok(());
        }
        for (id, queued) in self.state.pending_contact_messages.clone() {
            if self.state.outbox.len() >= MAX_OUTBOX.saturating_sub(16) {
                break;
            }
            let peer = PublicKey::from_hex(&queued.peer_id).map_err(protocol_error)?;
            if !self.contact_recipient_ready(peer) {
                continue;
            }
            if let Some(context) = crate::conversation_context::from_rumor(&queued.rumor)
                && let Some(order) = context.order_id
                && !self.state.orders.context_participant(
                    &order,
                    &self.owner.to_hex(),
                    &queued.peer_id,
                )
            {
                continue;
            }
            let result = self.send_out(peer, queued.rumor)?;
            self.queue_effects(result.effects)?;
            self.state.pending_contact_messages.remove(&id);
        }
        Ok(())
    }

    fn project_thread(
        &self,
        conversation: &mut Conversation,
        at: u64,
        mine: &str,
        reactions: Option<&HashMap<(&str, &str), Vec<Reaction>>>,
    ) {
        // Nothing to open or to group by until that order is here.
        for message in conversation.messages.iter_mut() {
            let names_order =
                |c: &mut crate::conversation_context::MessageContext| c.order_id.is_some();
            if message.order_id.is_none() {
                message.context.take_if(names_order);
            }
            // The word of whoever sent it counts more than a guess at what became of it, but not more than money
            // that is here.
            let here = !message.mine && message.money == Some(MoneyFound::Kept);
            let order = (message.order_id.as_ref()).and_then(|id| self.state.orders.get(id));
            message.took_back = !here
                && order.is_some_and(|order| {
                    order.took_back(&message.id, (order.buyer == mine) == message.mine)
                });
            if message.took_back {
                message.money = Some(if message.mine {
                    MoneyFound::Kept
                } else {
                    MoneyFound::Gone
                });
            }
        }
        conversation
            .messages
            .retain(|m| self.retention().visible(m.created_at, m.expires_at, at));
        // One payment settles an order. Another code sent about it is not that payment.
        let mut settled = std::collections::HashSet::new();
        // The same code sent again holds no more money.
        let mut codes = std::collections::HashSet::new();
        // The only code a buyer sent about each order, if there is just one.
        let mut only_code: HashMap<String, Option<usize>> = HashMap::new();
        for (index, message) in conversation.messages.iter_mut().enumerate() {
            if message.mine
                && message.delivery == "pending"
                && message.expires_at.is_some_and(|t| t <= at)
            {
                message.delivery = "failed".into();
            }
            if let Some(reactions) = reactions {
                message.reactions = reactions
                    .get(&(conversation.id.as_str(), message.id.as_str()))
                    .cloned()
                    .unwrap_or_default();
            }
            if message.text.contains("cashu") {
                let (text, payment) = self.cashu_content_cached(&message.id, &message.text);
                message.text = text;
                if message.cashu.is_none() {
                    message.cashu = payment;
                }
            }
            if let (Some(payment), Some(found)) = (&mut message.cashu, message.money) {
                if message.mine && found == MoneyFound::Gone {
                    settled.insert(message.order_id.clone());
                }
                payment.status = match found {
                    MoneyFound::Kept => "kept",
                    MoneyFound::Gone => "gone",
                }
                .into();
            } else if let Some(payment) = &mut message.cashu
                && message.mine
                && message
                    .order_id
                    .as_ref()
                    .and_then(|id| self.state.orders.get(id))
                    .is_some_and(|order| order.buyer == mine && order.has_received(payment))
                && settled.insert(message.order_id.clone())
            {
                payment.status = "gone".into();
            }
            message.refund = !message.mine
                && message
                    .order_id
                    .as_ref()
                    .and_then(|id| self.state.orders.get(id))
                    .is_some_and(|order| {
                        let due = order.payment.as_ref().zip(message.cashu.as_ref());
                        order.buyer == mine
                            && order.status == crate::orders::OrderStatus::Cancelled
                            && due.is_some_and(|(due, sent)| due.is_returned_by(sent))
                    });
            if let Some(payment) = &mut message.cashu
                && message.delivery != "failed"
                && !codes.insert((message.mine, payment.token.clone()))
                && message.money != Some(MoneyFound::Kept)
            {
                payment.status = "again".into();
            }
            if let (Some(_), false, Some(id)) = (&message.cashu, message.mine, &message.order_id) {
                (only_code.entry(id.clone()))
                    .and_modify(|only| *only = None)
                    .or_insert(Some(index));
            }
        }
        // The seller collected it on another of their devices, so there is nothing to open here.
        for (id, index) in only_code {
            let message = index.and_then(|index| conversation.messages.get_mut(index));
            if let Some(message) = message
                && message.money.is_none()
                && let Some(payment) = &mut message.cashu
                && (self.state.orders.get(&id))
                    .is_some_and(|order| order.seller == mine && order.has_received(payment))
            {
                payment.status = "received".into();
            }
        }
    }

    fn single_conversation(&self, peer: &str) -> Option<Conversation> {
        let at = now();
        let mine = self.owner.to_hex();
        let mut thread = self.state.conversations.get(peer)?.clone();
        if let Some(dates) = self.state.notice_history.get(peer) {
            let mut added = false;
            for &created in dates
                .iter()
                .filter(|&&t| self.retention().visible(t, None, at))
            {
                added = true;
                thread.messages.push(Message {
                    id: format!("notice-{created}"),
                    text: crate::merchant_notice::MESSAGE.into(),
                    mine: true,
                    created_at: created,
                    created_at_ms: created.saturating_mul(1000),
                    delivery: "sent".into(),
                    expires_at: None,
                    context: None,
                    order_id: None,
                    cashu: None,
                    money: None,
                    came: None,
                    refund: false,
                    other_order: false,
                    took_back: false,
                    escrow: None,
                    reactions: vec![],
                    update: false,
                    read: false,
                });
            }
            if added {
                thread.messages.sort_by_key(message_sort_millis);
            }
        }
        self.project_thread(&mut thread, at, &mine, None);
        self.settle_once_single(&mut thread, at, &mine);
        Some(thread)
    }

    pub fn conversations(&self) -> Vec<Conversation> {
        let at = now();
        let mut threads = self.state.conversations.clone();
        // Local-only notices are projected into the inbox, never into the
        // engine's list of peers to discover or initiate sessions with.
        for (peer, dates) in &self.state.notice_history {
            for &created in dates
                .iter()
                .filter(|&&t| self.retention().visible(t, None, at))
            {
                let thread = threads.entry(peer.clone()).or_insert_with(|| Conversation {
                    id: peer.clone(),
                    name: "Private conversation".into(),
                    messages: vec![],
                });
                thread.messages.push(Message {
                    id: format!("notice-{created}"),
                    text: crate::merchant_notice::MESSAGE.into(),
                    mine: true,
                    created_at: created,
                    created_at_ms: created.saturating_mul(1000),
                    delivery: "sent".into(),
                    expires_at: None,
                    context: None,
                    order_id: None,
                    cashu: None,
                    money: None,
                    came: None,
                    refund: false,
                    other_order: false,
                    took_back: false,
                    escrow: None,
                    reactions: vec![],
                    update: false,
                    read: false,
                });
            }
            if let Some(thread) = threads.get_mut(peer) {
                thread.messages.sort_by_key(message_sort_millis);
            }
        }
        let mut items = threads
            .into_values()
            .chain(self.alias_conversations())
            .collect::<Vec<_>>();
        let mine = self.owner.to_hex();
        let reactions = self.reaction_index(&mine);
        for conversation in &mut items {
            self.project_thread(conversation, at, &mine, Some(&reactions));
        }
        self.settle_once(&mut items, &mine);
        items.sort_by(|a, b| {
            b.messages
                .last()
                .map(message_sort_millis)
                .cmp(&a.messages.last().map(message_sort_millis))
                .then(a.id.cmp(&b.id))
        });
        items
    }

    pub fn orders(&self) -> Vec<crate::orders::OrderView> {
        let owner = self.owner.to_hex();
        let device = self.keys.public_key().to_hex();
        let mut views = self.state.orders.views(&owner, &device, now());
        let account = self.owner_keys.as_ref();
        (self.state.orders).own_codes(
            &mut views,
            &owner,
            &self.keys,
            account,
            &self.handoff_pubkeys,
        );
        views
    }

    pub(crate) fn show_order_handoff(
        &self,
        id: &str,
        kind: crate::orders::HandoffKind,
    ) -> MessagingResult<String> {
        self.state.orders.show_handoff(
            id,
            &self.owner.to_hex(),
            kind,
            &self.keys,
            self.owner_keys.as_ref(),
            now(),
        )
    }

    /// A valid code says the goods changed hands, so nobody has to say that once more.
    pub fn verify_order_handoff(
        &mut self,
        id: &str,
        kind: crate::orders::HandoffKind,
        pass: &str,
    ) -> MessagingResult<()> {
        if kind == crate::orders::HandoffKind::Pickup && pass.starts_with("iris-handoff:2:") {
            let proof = crate::orders::pickup_receipt::Statement::from_qr(pass, false)?;
            self.transaction(|this| {
                this.state
                    .orders
                    .accept_pickup(Some(id), &this.owner.to_hex(), None, &proof, now())
            })?;
            // Only a device that holds the profile key can sign the receipt.
            return match self.owner_keys {
                Some(_) => self.confirm_order_pickup(id),
                None => Ok(()),
            };
        }
        self.transaction(|this| {
            this.state
                .orders
                .verify_handoff(id, &this.owner.to_hex(), kind, pass, now())?;
            this.prepare_order_threads()
        })
    }

    pub fn request_order(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
    ) -> MessagingResult<String> {
        self.request_order_with_delivery(listing, quantity, note, None)
    }
    pub fn request_order_with_delivery(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
        delivery: Option<crate::orders::DeliveryRequest>,
    ) -> MessagingResult<String> {
        self.request_order_with_escrow(
            listing,
            quantity,
            note,
            delivery,
            crate::orders::OrderEscrow::default(),
            None,
            None,
            false,
        )
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn request_order_with_escrow(
        &mut self,
        listing: &crate::model::Listing,
        quantity: u16,
        note: &str,
        delivery: Option<crate::orders::DeliveryRequest>,
        escrow: crate::orders::OrderEscrow,
        fulfillment: Option<crate::orders::Fulfillment>,
        deliver_to: Option<crate::orders::DeliveryPlace>,
        consume_basket: bool,
    ) -> MessagingResult<String> {
        self.transaction(|this| {
            let handoff = fulfillment
                .map(|_| crate::orders::RecipientHandoff::create(&this.keys))
                .transpose()?;
            let id = this.state.orders.request_with_escrow(
                listing,
                quantity,
                note,
                delivery,
                escrow,
                fulfillment,
                deliver_to,
                handoff,
                &this.owner.to_hex(),
                &this.keys.public_key().to_hex(),
                now(),
            )?;
            if consume_basket {
                this.state.pending_basket_order = Some(id.clone());
            }
            this.prepare_order_threads()?;
            Ok(id)
        })
    }
    pub(crate) fn finish_basket_checkout(
        &mut self,
        store: &mut crate::store::Store,
    ) -> MessagingResult<()> {
        let Some(id) = &self.state.pending_basket_order else {
            return Ok(());
        };
        let item = self
            .state
            .orders
            .get(id)
            .and_then(|order| order.items.first())
            .ok_or("Missing saved basket order")?;
        store
            .consume_basket_order(id, &item.id, item.quantity)
            .map_err(|error| error.to_string())?;
        self.transaction(|this| {
            this.state.pending_basket_order = None;
            Ok(())
        })
    }
    pub fn request_basket_order(
        &mut self,
        lines: &[(crate::model::Listing, u16)],
        note: &str,
    ) -> MessagingResult<String> {
        self.request_basket_with_fulfillment(lines, note, None, None)
    }
    pub(crate) fn request_basket_with_fulfillment(
        &mut self,
        lines: &[(crate::model::Listing, u16)],
        note: &str,
        fulfillment: Option<crate::orders::Fulfillment>,
        deliver_to: Option<crate::orders::DeliveryPlace>,
    ) -> MessagingResult<String> {
        self.transaction(|this| {
            let handoff = fulfillment
                .map(|_| crate::orders::RecipientHandoff::create(&this.keys))
                .transpose()?;
            let id = this.state.orders.request_basket(
                lines,
                note,
                fulfillment,
                deliver_to,
                handoff,
                &this.owner.to_hex(),
                &this.keys.public_key().to_hex(),
                now(),
            )?;
            this.prepare_order_threads()?;
            Ok(id)
        })
    }
    pub fn request_delivery(
        &mut self,
        source_id: &str,
        listing: &crate::model::Listing,
        destination: crate::orders::DeliveryPlace,
    ) -> MessagingResult<String> {
        self.book_delivery(source_id, listing, destination, None, String::new())
    }
    pub(crate) fn book_delivery(
        &mut self,
        source_id: &str,
        listing: &crate::model::Listing,
        destination: crate::orders::DeliveryPlace,
        pickup: Option<crate::orders::DeliveryPlace>,
        note: String,
    ) -> MessagingResult<String> {
        self.transaction(|this| {
            let id = this.state.orders.book_delivery(
                source_id,
                listing,
                destination,
                pickup,
                note,
                &this.owner.to_hex(),
                &this.keys.public_key().to_hex(),
                now(),
            )?;
            this.prepare_order_threads()?;
            Ok(id)
        })
    }
    /// Only explicit isolated Rust fixtures opt into a numeric loopback mint.
    pub fn set_developer_mint(&mut self, mint: Option<&str>) -> MessagingResult<()> {
        self.state.orders.set_developer_mint(mint)
    }

    /// Shifts stored message timestamps backward to test expiry without wall-clock sleeps.
    #[doc(hidden)]
    pub fn backdate_messages_for_test(&mut self, seconds: u64) -> MessagingResult<()> {
        let delta_ms = seconds.saturating_mul(1000);
        self.transaction(|this| {
            for thread in this.state.conversations.values_mut() {
                for message in &mut thread.messages {
                    message.created_at = message.created_at.saturating_sub(seconds);
                    message.created_at_ms = message.created_at_ms.saturating_sub(delta_ms);
                    if let Some(exp) = message.expires_at.as_mut() {
                        *exp = exp.saturating_sub(seconds);
                    }
                }
            }
            Ok(())
        })
    }
    /// Money on its way to an order is noted before it leaves the wallet, so that it is never lost sight of.
    pub fn payment_started(&mut self, id: &str, request_id: &str) -> MessagingResult<()> {
        self.transaction(|this| {
            let owner = this.owner.to_hex();
            if let Some(done) = this.paid_already(id) {
                return Err(done.into());
            }
            this.state.orders.payment_started(id, request_id, &owner)
        })
    }
    /// The money for this order is out already, maybe from another of this person's devices.
    fn paid_already(&self, id: &str) -> Option<&'static str> {
        use crate::order_next_step::{Money, direct_money};
        let owner = self.owner.to_hex();
        let order = self.state.orders.get(id)?;
        let buyer = order.buyer == owner;
        let peer = if buyer { &order.seller } else { &order.buyer };
        let thread = self.single_conversation(peer)?;
        match direct_money(order, buyer, &thread.messages)?.money {
            Money::Sent | Money::Elsewhere | Money::Taken if buyer => {
                Some("You already paid for this order, here or on another device.")
            }
            Money::Returning | Money::Returned if !buyer => {
                Some("You already sent this money back, here or on another device.")
            }
            _ => None,
        }
    }
    pub fn payment_stopped(&mut self, request_id: &str, over: bool) -> MessagingResult<()> {
        self.transaction(|this| {
            this.state.orders.payment_stopped(request_id, over);
            Ok(())
        })
    }

    /// Metadata validation is not redemption. Only a seller confirmation changes payment status.
    pub fn send_order_payment_token(&mut self, id: &str, encoded: &str) -> MessagingResult<()> {
        use std::str::FromStr;
        let owner = self.owner.to_hex();
        let order = self.state.orders.get(id).ok_or("Order not found")?;
        // A seller sends money only to give back what a cancelled order was paid with.
        let returning = order.seller == owner;
        if order.buyer != owner && !returning {
            return Err("Only the buyer can send this order payment".into());
        }
        let token = fitting(encoded)?;
        let token = token.as_str();
        if token.is_empty() {
            return Err("Invalid payment token size".into());
        }
        let peer = if returning {
            order.buyer.clone()
        } else {
            order.seller.clone()
        };
        if self.state.conversations.get(&peer).is_some_and(|thread| {
            thread.messages.iter().any(|message| {
                message.mine
                    && message.delivery != "failed"
                    && message
                        .context
                        .as_ref()
                        .is_some_and(|context| context.order_id.as_deref() == Some(id))
                    && message.text == token
            })
        }) {
            return self.payment_arrived(id);
        }
        // Another device was faster. What this one has ready did not go anywhere.
        if let Some(done) = self.paid_already(id) {
            return Err(format!(
                "{done} This second payment did not go out, so its money is still yours."
            ));
        }
        let request = if returning {
            self.state.orders.returned_payment(id, &owner)?
        } else {
            self.state.orders.buyer_payment_request(id, &owner)?
        };
        let parsed = cashu::Token::from_str(token).map_err(|_| "Invalid payment token")?;
        if parsed.unit().unwrap_or_default() != cashu::CurrencyUnit::Sat {
            return Err("Payment token unit does not match the order".into());
        }
        let mint = url::Url::parse(
            &parsed
                .mint_url()
                .map_err(|_| "Invalid payment mint")?
                .to_string(),
        )
        .map_err(|_| "Invalid payment mint")?;
        let mint = mint.as_str().strip_suffix('/').unwrap_or(mint.as_str());
        let amount = parsed
            .value()
            .map_err(|_| "Invalid payment amount")?
            .to_u64();
        let due: u64 = request
            .amount
            .parse()
            .map_err(|_| "Invalid payment amount")?;
        let least = if returning {
            crate::orders::least_refund(due)
        } else {
            due
        };
        if mint != request.mint || !(least..=due).contains(&amount) {
            return Err(
                "Payment token mint and amount must match the current order request".into(),
            );
        }
        self.send_with_context(
            &peer,
            token,
            Some(crate::conversation_context::MessageContext::for_order(id)),
        )?;
        self.payment_arrived(id)
    }
    fn payment_arrived(&mut self, id: &str) -> MessagingResult<()> {
        self.transaction(|this| {
            let owner = this.owner.to_hex();
            this.state.orders.payment_arrived(id, &owner);
            Ok(())
        })
    }

    pub fn update_order(&mut self, id: &str, mut patch: serde_json::Value) -> MessagingResult<()> {
        // What never reached this seller is named, so that the buyer can pay again.
        if patch["payment"]["status"] == "requested" {
            let missing = self.missing_money(id);
            if !missing.is_empty() {
                patch["payment"]["missing"] = missing.into();
            }
        }
        self.transaction(|this| {
            this.state.orders.update(
                id,
                patch,
                &this.owner.to_hex(),
                &this.keys.public_key().to_hex(),
                now(),
            )?;
            this.prepare_order_threads()
        })
    }

    /// The buyer's payments for an order that never reached this seller.
    fn missing_money(&self, order_id: &str) -> Vec<String> {
        let Some(order) = self.state.orders.get(order_id) else {
            return Vec::new();
        };
        let before = order.payment.iter().flat_map(|due| due.missing.clone());
        let mut missing: Vec<String> = before.collect();
        for message in (self.state.conversations.get(&order.buyer).into_iter())
            .flat_map(|thread| &thread.messages)
        {
            let about = message.context.as_ref();
            let about = about.and_then(|context| context.order_id.as_deref());
            if !message.mine
                && about == Some(order_id)
                && message.money == Some(MoneyFound::Gone)
                && cashu_content(&message.text).1.is_some()
                && !missing.contains(&message.id)
            {
                missing.push(message.id.clone());
            }
        }
        missing.drain(..missing.len().saturating_sub(20));
        missing
    }

    /// The payment code of an order that waits to be collected, for whoever has the order open.
    pub fn uncollected(&self, order_id: &str) -> Vec<String> {
        use crate::order_next_step::{Money, direct_money, twice};
        let owner = self.owner.to_hex();
        let Some(order) = self.state.orders.get(order_id) else {
            return Vec::new();
        };
        let buyer = order.buyer == owner;
        if !buyer && order.seller != owner {
            return Vec::new();
        }
        let other = if buyer { &order.seller } else { &order.buyer };
        let Some(thread) = self.single_conversation(other) else {
            return Vec::new();
        };
        let messages = &thread.messages;
        let found = direct_money(order, buyer, messages);
        // A seller whose refund waits hears that it was collected.
        let returning = found.as_ref().is_some_and(|f| f.money == Money::Returning);
        let sent = found.filter(|found| matches!(found.money, Money::Sent | Money::Returning));
        let sent = sent.and_then(|found| found.message);
        let refund = |message: &Message| {
            !buyer
                && returning
                && message.mine
                && message.money.is_none()
                && (message.context.as_ref())
                    .is_some_and(|about| about.order_id.as_ref() == Some(&order.id))
        };
        let mut codes: Vec<String> = Vec::new();
        for message in (messages.iter())
            .filter(|message| Some(&message.id) == sent.as_ref() || refund(message))
            .chain(twice(order, buyer, messages).map_or(Vec::new(), |(_, open)| open))
        {
            if let Some(code) = &message.cashu
                && !codes.contains(&code.token)
            {
                codes.push(code.token.clone());
            }
        }
        codes
    }

    /// The newest codes this person sent in a chat that nobody is known to have collected.
    pub fn sent_codes(&self, peer: &str) -> Vec<String> {
        let Some(thread) = self.single_conversation(peer) else {
            return Vec::new();
        };
        thread
            .messages
            .iter()
            .rev()
            .filter(|message| message.mine && message.money.is_none())
            .filter_map(|message| message.cashu.as_ref())
            .filter(|sent| sent.status == "unverified")
            .take(LOOK_FOR)
            .map(|sent| sent.token.clone())
            .collect()
    }

    /// Single-thread equivalent of `settle_once` that avoids cloning or decoding unrelated chats.
    fn settle_once_single(&self, target: &mut Conversation, at: u64, mine: &str) {
        let has_ours = target.messages.iter().any(|m| {
            m.mine
                && m.money != Some(MoneyFound::Kept)
                && m.delivery != "failed"
                && m.cashu.is_some()
        });
        if !has_ours {
            return;
        }
        let rank_to = |peer: &str, message: &Message| {
            let order = (message.order_id.as_ref())
                .and_then(|id| self.state.orders.get(id))
                .filter(|order| order.buyer == mine);
            match order {
                Some(order) => {
                    let received = order
                        .payment
                        .as_ref()
                        .is_some_and(|due| due.status == crate::orders::PaymentStatus::Received);
                    let over = order.status == crate::orders::OrderStatus::Cancelled;
                    (u8::from(!received) * (1 + u8::from(over)), order.id.clone())
                }
                None => (1, peer.to_owned()),
            }
        };
        let mut sent = Vec::new();
        for message in &target.messages {
            if message.mine
                && message.money != Some(MoneyFound::Kept)
                && message.delivery != "failed"
                && let Some(payment) = &message.cashu
            {
                let (rank, to) = rank_to(&target.id, message);
                sent.push((
                    message_sort_millis(message),
                    message.id.clone(),
                    (payment.coins.clone(), rank, to),
                ));
            }
        }
        for (peer_id, chat) in &self.state.conversations {
            if peer_id == &target.id {
                continue;
            }
            for message in &chat.messages {
                if !message.mine
                    || message.money == Some(MoneyFound::Kept)
                    || message.delivery == "failed"
                    || (message.delivery == "pending"
                        && message.expires_at.is_some_and(|t| t <= at))
                    || !self
                        .retention()
                        .visible(message.created_at, message.expires_at, at)
                {
                    continue;
                }
                let payment = if let Some(p) = &message.cashu {
                    Some(p.clone())
                } else if message.text.contains("cashu") {
                    self.cashu_content_cached(&message.id, &message.text).1
                } else {
                    None
                };
                if let Some(payment) = payment {
                    let (rank, to) = rank_to(peer_id, message);
                    sent.push((
                        message_sort_millis(message),
                        message.id.clone(),
                        (payment.coins, rank, to),
                    ));
                }
            }
        }
        sent.sort_by_key(|(at, ..)| *at);
        let mut first: BTreeMap<usize, String> = BTreeMap::new();
        let mut pays: BTreeMap<usize, (u8, String)> = BTreeMap::new();
        let mut money: BTreeMap<String, usize> = BTreeMap::new();
        for (_, id, (coins, rank, to)) in sent {
            let same = coins.iter().find_map(|coin| money.get(coin).copied());
            let name = same.unwrap_or(first.len());
            for coin in coins {
                money.entry(coin).or_insert(name);
            }
            first.entry(name).or_insert(id);
            match pays.get(&name) {
                Some((best, _)) if *best <= rank => {}
                _ => drop(pays.insert(name, (rank, to))),
            }
        }
        for message in &mut target.messages {
            if !message.mine
                || message.money == Some(MoneyFound::Kept)
                || message.delivery == "failed"
            {
                continue;
            }
            let Some(payment) = &message.cashu else {
                continue;
            };
            let Some(token) = payment.coins.iter().find_map(|coin| money.get(coin)) else {
                continue;
            };
            let (_, to) = rank_to(&target.id, message);
            let paid = pays.get(token).map(|(_, paid)| paid);
            message.other_order =
                to != target.id && paid.is_some_and(|paid| *paid != to && *paid != target.id);
            if first.get(token).is_some_and(|id| *id != message.id)
                && let Some(payment) = &mut message.cashu
            {
                payment.status = "again".into();
            }
        }
    }

    /// A code that this buyer sent for several orders pays one of them: the one whose seller says that the
    /// money came, else the first that is still open. The others still have to be paid. Whoever got the code in
    /// another chat before has that money, too.
    fn settle_once(&self, items: &mut [Conversation], mine: &str) {
        let code = |peer: &str, message: &Message| {
            let ours = message.mine
                && message.money != Some(MoneyFound::Kept)
                && message.delivery != "failed";
            let sent = message.cashu.as_ref().filter(|_| ours)?;
            let order = (message.order_id.as_ref())
                .and_then(|id| self.state.orders.get(id))
                .filter(|order| order.buyer == mine);
            let (rank, to) = match order {
                Some(order) => {
                    let received = order
                        .payment
                        .as_ref()
                        .is_some_and(|due| due.status == crate::orders::PaymentStatus::Received);
                    let over = order.status == crate::orders::OrderStatus::Cancelled;
                    (u8::from(!received) * (1 + u8::from(over)), order.id.clone())
                }
                None => (1, peer.to_owned()),
            };
            Some((sent.coins.clone(), rank, to))
        };
        let mut sent = Vec::new();
        for chat in items.iter() {
            for message in &chat.messages {
                if let Some(code) = code(&chat.id, message) {
                    sent.push((message_sort_millis(message), message.id.clone(), code));
                }
            }
        }
        sent.sort_by_key(|(at, ..)| *at);
        let mut first: BTreeMap<usize, String> = BTreeMap::new();
        let mut pays: BTreeMap<usize, (u8, String)> = BTreeMap::new();
        // Codes made of the same coins are the same money, in whatever order those are written.
        let mut money: BTreeMap<String, usize> = BTreeMap::new();
        for (_, id, (coins, rank, to)) in sent {
            let same = coins.iter().find_map(|coin| money.get(coin).copied());
            let name = same.unwrap_or(first.len());
            for coin in coins {
                money.entry(coin).or_insert(name);
            }
            first.entry(name).or_insert(id);
            match pays.get(&name) {
                Some((best, _)) if *best <= rank => {}
                _ => drop(pays.insert(name, (rank, to))),
            }
        }
        for chat in items {
            for message in &mut chat.messages {
                let Some((coins, _, to)) = code(&chat.id, message) else {
                    continue;
                };
                let Some(token) = coins.iter().find_map(|coin| money.get(coin)) else {
                    continue;
                };
                // What this seller got before the order was about that order as well.
                let paid = pays.get(token).map(|(_, paid)| paid);
                message.other_order =
                    to != chat.id && paid.is_some_and(|paid| *paid != to && *paid != chat.id);
                if first.get(token).is_some_and(|id| *id != message.id)
                    && let Some(payment) = &mut message.cashu
                {
                    payment.status = "again".into();
                }
            }
        }
    }

    /// Remembers what became of a payment code, so that nobody is asked to collect it again. Money comes in once: when
    /// somebody sent the same code twice, only the message it was collected from says so, and the others are used up.
    /// The wallet begins to collect or to take back a code. Until it tells what came of it, a code that looks used
    /// may have been used right here.
    pub fn collecting(&mut self, token: &str) -> MessagingResult<()> {
        let token = token.trim();
        if token.is_empty() || token.len() > LONGEST_MESSAGE {
            return Err("Invalid payment token size".into());
        }
        let name = code_name(token);
        self.transaction(|this| {
            let collecting = &mut this.state.collecting;
            collecting.retain(|other| *other != name);
            collecting.push(name);
            let extra = collecting.len().saturating_sub(MOST_COLLECTING);
            collecting.drain(..extra);
            Ok(())
        })
    }
    /// The mint says that a code was used, which only the wallet can tell apart from its own doing.
    pub fn found_used(&mut self, token: &str) -> MessagingResult<()> {
        let name = code_name(token);
        if self.state.collecting.contains(&name) {
            return Ok(());
        }
        self.found_money(token, MoneyFound::Gone, None, None)
    }
    pub fn found_money(
        &mut self,
        token: &str,
        found: MoneyFound,
        came: Option<u64>,
        order_id: Option<&str>,
    ) -> MessagingResult<()> {
        let token = token.trim();
        if token.is_empty() || token.len() > LONGEST_MESSAGE {
            return Err("Invalid payment token size".into());
        }
        let name = code_name(token);
        let coins = coins(token);
        self.transaction(|this| {
            this.state.collecting.retain(|other| *other != name);
            let came_with = this
                .codes_from_others(token)
                .min_by_key(|message| {
                    let other = order_id.is_some() && message.order_id.as_deref() != order_id;
                    let before = message.money == Some(MoneyFound::Kept);
                    (!before, other, message_sort_millis(message))
                })
                .map(|message| message.id.clone());
            let mut back: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for thread in this.state.conversations.values_mut() {
                for message in &mut thread.messages {
                    // What is known to be in the wallet stays known, whatever a later try says.
                    if message.money == Some(MoneyFound::Kept)
                        || !holds(&message.text, token, &coins)
                    {
                        continue;
                    }
                    let kept = found == MoneyFound::Kept
                        && (message.mine || came_with.as_ref() == Some(&message.id));
                    message.money = Some(if kept { found } else { MoneyFound::Gone });
                    message.came = came.filter(|_| kept);
                    if let Some(id) = message.order_id.as_ref().filter(|_| kept && message.mine) {
                        back.entry(id.clone()).or_default().push(message.id.clone());
                    }
                }
            }
            if back.is_empty() {
                return Ok(());
            }
            // Nobody else can tell money that was taken back from money that was collected: the mint only says that
            // it is gone.
            let (owner, device) = (this.owner.to_hex(), this.keys.public_key().to_hex());
            for (id, messages) in back {
                let patch = serde_json::json!({ "tookBack": messages });
                let _ = (this.state.orders).update(&id, patch, &owner, &device, now());
            }
            this.prepare_order_threads()
        })
    }

    fn codes_from_others<'a>(&'a self, token: &'a str) -> impl Iterator<Item = &'a Message> {
        let (threads, coins) = (self.state.conversations.values(), coins(token));
        threads
            .flat_map(|thread| &thread.messages)
            .filter(move |message| !message.mine && holds(&message.text, token, &coins))
    }

    pub fn archive_order(&mut self, id: &str, archived: bool) -> MessagingResult<()> {
        self.transaction(|this| this.state.orders.archive(id, archived))
    }

    /// Messages that named an order before it was here belong to it from now on.
    fn link_order_messages(&mut self) {
        let owner = self.owner.to_hex();
        let orders = &self.state.orders;
        for chat in self.state.conversations.values_mut() {
            for message in chat.messages.iter_mut().filter(|m| m.order_id.is_none()) {
                message.order_id = orders.named_by(&mut message.context, &owner, &chat.id);
            }
        }
    }
    fn prepare_order_threads(&mut self) -> MessagingResult<()> {
        self.state
            .orders
            .resolve_pending_pickups(&self.owner.to_hex(), now());
        // State decides what is left to do, so a full queue only delays this until the next update.
        let _ = self.state.orders.follow_deliveries(
            &self.owner.to_hex(),
            &self.keys.public_key().to_hex(),
            now(),
        );
        self.state.orders.prune(now());
        let orders = &self.state.orders;
        self.engine
            .retire_pending_local_sibling_events(|_, event| {
                event
                    .id
                    .as_ref()
                    .is_some_and(|id| !orders.can_publish(&id.to_hex()))
            })
            .map_err(protocol_error)?;
        self.state.outbox.retain(|_, queued| {
            queued
                .inner_id
                .as_deref()
                .is_none_or(|id| orders.can_publish(id))
        });
        for job in self.state.orders.jobs.clone() {
            if job.handed {
                continue;
            }
            self.ensure_conversation(&job.recipient)?;
            if job.action != "location" {
                let created_at_ms = message_millis(&job.rumor);
                self.append(
                    &job.recipient,
                    Message {
                        expires_at: None,
                        id: job.id,
                        context: Some(crate::conversation_context::MessageContext::for_order(
                            &job.order_id,
                        )),
                        text: job.rumor.content,
                        mine: true,
                        created_at: job.rumor.created_at.as_secs(),
                        created_at_ms,
                        delivery: "pending".into(),
                        order_id: Some(job.order_id),
                        escrow: None,
                        cashu: None,
                        money: None,
                        came: None,
                        refund: false,
                        other_order: false,
                        took_back: false,
                        reactions: Vec::new(),
                        update: true,
                        read: false,
                    },
                )?;
            }
        }
        self.link_order_messages();
        Ok(())
    }

    fn ready_order_jobs(&self) -> MessagingResult<Vec<(crate::orders::Job, PublicKey, usize)>> {
        let mut ready = Vec::new();
        let mut pending = self
            .state
            .orders
            .jobs
            .iter()
            .filter(|job| !job.handed)
            .peekable();
        if pending.peek().is_none()
            || !self.can_send()
            || self.state.outbox.len() >= MAX_OUTBOX.saturating_sub(16)
        {
            return Ok(ready);
        }
        let snapshot = self.engine.session_manager_snapshot();
        let mut recipients = BTreeMap::new();
        for job in pending.filter(|job| self.state.orders.can_publish(&job.id)) {
            let peer = PublicKey::from_hex(&job.recipient).map_err(protocol_error)?;
            let location = job.action == "location";
            let targets = *recipients.entry((peer, location)).or_insert_with(|| {
                if location {
                    all_location_targets(&snapshot, peer)
                } else {
                    usize::from(self.contact_ready_with_snapshot(peer, &snapshot))
                }
            });
            if targets != 0 {
                ready.push((job.clone(), peer, targets));
            }
        }
        Ok(ready)
    }

    fn send_order_jobs(
        &mut self,
        jobs: Vec<(crate::orders::Job, PublicKey, usize)>,
    ) -> MessagingResult<()> {
        for (job, peer, targets) in jobs {
            if self.state.outbox.len() >= MAX_OUTBOX.saturating_sub(16) {
                break;
            }
            if job.action == "location" {
                let at = UnixSeconds(now());
                if !self.state.orders.can_publish(&job.id) {
                    continue;
                }
                let result = self
                    .engine
                    .send_direct_unsigned_event_to_peer_only(
                        peer,
                        &job.recipient,
                        job.rumor.clone(),
                        at,
                    )
                    .map_err(protocol_error)?;
                if result.event_ids.len() != targets {
                    return Err(
                        "Location sharing waits for every authorized recipient ratchet".into(),
                    );
                }
                self.queue_effects(result.effects)?;
                let siblings = self
                    .engine
                    .send_local_sibling_unsigned_event(
                        peer,
                        &job.recipient,
                        job.rumor,
                        UnixSeconds(now()),
                    )
                    .map_err(protocol_error)?;
                self.queue_effects(siblings.effects)?;
                let id = job.id.clone();
                self.engine
                    .retire_pending_local_sibling_events(|_, event| {
                        event
                            .id
                            .as_ref()
                            .is_some_and(|event_id| event_id.to_hex() == id)
                    })
                    .map_err(protocol_error)?;
            } else {
                let result = self.send_out(peer, job.rumor)?;
                self.queue_effects(result.effects)?;
            }
            if let Some(pending) = self
                .state
                .orders
                .jobs
                .iter_mut()
                .find(|pending| pending.id == job.id)
            {
                pending.handed = true;
            }
        }
        Ok(())
    }

    pub fn subscriptions(&self) -> Vec<PrivateSubscription> {
        let mut result = Vec::new();
        if let Some(key) = self.engine.local_invite_response_pubkey() {
            result.push(PrivateSubscription {
                scope: "private-invitations".into(),
                filter: Filter::new()
                    .kind(Kind::from(INVITE_RESPONSE_KIND as u16))
                    .pubkey(key)
                    .limit(128),
            });
        }
        if let Some(invite) = &self.state.public_invite
            && let Ok(key) = PublicKey::from_slice(&invite.inviter_ephemeral_public_key.to_bytes())
        {
            result.push(PrivateSubscription {
                scope: "private-public-contact-responses".into(),
                filter: Filter::new()
                    .kind(Kind::from(INVITE_RESPONSE_KIND as u16))
                    .pubkey(key)
                    .limit(128),
            });
        }
        let pickup_peers = self.pickup_discovery_peers();
        for owner in std::iter::once(self.owner).chain(
            self.state
                .conversations
                .keys()
                .chain(
                    pickup_peers
                        .iter()
                        .filter(|id| !self.state.conversations.contains_key(*id)),
                )
                .filter_map(|id| PublicKey::from_hex(id).ok()),
        ) {
            result.push(PrivateSubscription {
                scope: format!("private-authorization-{}", owner.to_hex()),
                filter: Filter::new()
                    .kinds([Kind::from(APP_KEYS_EVENT_KIND as u16), Kind::Metadata])
                    .author(owner)
                    .limit(20),
            });
            let mut devices = self.engine.known_device_identity_pubkeys_for_owner(owner);
            if owner != self.owner && !devices.contains(&owner) {
                devices.push(owner);
            }
            for device in devices {
                result.push(PrivateSubscription {
                    scope: format!("private-device-invites-{}", device.to_hex()),
                    filter: Self::contact_discovery_filter(&device.to_hex())
                        .expect("valid device")
                        .filter,
                });
            }
        }
        let existing: std::collections::BTreeSet<_> = self
            .state
            .conversations
            .keys()
            .cloned()
            .chain(std::iter::once(self.owner.to_hex()))
            .collect();
        for id in self
            .state
            .orders
            .people()
            .into_iter()
            .filter(|id| !existing.contains(id))
            .take(MAX_THREADS)
        {
            if let Ok(owner) = PublicKey::from_hex(&id) {
                result.push(PrivateSubscription {
                    scope: format!("private-order-profile-{id}"),
                    filter: Filter::new().kind(Kind::Metadata).author(owner).limit(1),
                });
            }
        }
        for author in self.engine.known_message_author_pubkeys() {
            result.push(PrivateSubscription {
                scope: format!("private-session-{}", author.to_hex()),
                filter: Filter::new()
                    .kind(Kind::from(MESSAGE_EVENT_KIND as u16))
                    .author(author)
                    .limit(256),
            });
        }
        self.alias_subscriptions(&mut result);
        result
    }

    pub fn pending_outbound(&self) -> Vec<Event> {
        if !self.can_send() {
            return Vec::new();
        }
        self.state
            .outbox
            .values()
            .filter(|queued| {
                queued.expires_at.is_none_or(|end| end > now())
                    && self.outbound_is_authorized(queued)
            })
            .filter(|queued| {
                queued
                    .inner_id
                    .as_deref()
                    .is_none_or(|id| self.state.orders.can_publish(id))
            })
            .map(|queued| queued.event.clone())
            .chain(self.alias_outbound())
            .collect()
    }

    fn outbound_is_authorized(&self, queued: &QueuedPublish) -> bool {
        let Ok(peer) = PublicKey::from_hex(&queued.peer_id) else {
            return false;
        };
        if queued.obsolete_message() {
            return false;
        }
        let recipient = queued.recipient_device;
        let owner = queued.recipient_device_owner.unwrap_or(peer);
        if let Some(auth) = self.cached_owner_auth(owner, now()) {
            let Some(valid) = auth.single_valid.as_ref() else {
                return false;
            };
            if let Some(device) = recipient {
                return valid.devices.contains(&device);
            }
            // A hot session may have no destination tag, but an empty or
            // conflicting peer roster still cannot authorize a retransmission.
            return valid.non_empty_app_keys;
        }
        true // Legacy checkpoints retain their original engine authorization.
    }

    /// Relay acknowledgement means stored by a relay, not read by the peer.
    pub fn acknowledge_published(&mut self, event_id: &str) -> MessagingResult<()> {
        self.acknowledge_published_batch(&[event_id.to_owned()])
            .map(|_| ())
    }

    /// Acknowledge multiple published outbound events in one encrypted transaction.
    pub fn acknowledge_published_batch(&mut self, event_ids: &[String]) -> MessagingResult<usize> {
        if event_ids.is_empty() {
            return Ok(0);
        }
        if !event_ids
            .iter()
            .any(|id| self.state.outbox.contains_key(id) || self.has_alias_outbound(id))
        {
            return Ok(0);
        }
        self.transaction(|this| {
            let mut acknowledged = 0usize;
            for id in event_ids {
                if this.alias_published(id) {
                    acknowledged += 1;
                    continue;
                }
                if let Some(queued) = this.state.outbox.remove(id) {
                    acknowledged += 1;
                    if let Some(inner_id) = queued.inner_id {
                        let delivered_to_peer = queued
                            .recipient_device_owner
                            .is_some_and(|owner| owner.to_hex() == queued.peer_id);
                        if delivered_to_peer {
                            this.state.orders.sent(&inner_id, &queued.peer_id);
                        }
                        let remaining = this
                            .state
                            .outbox
                            .values()
                            .any(|other| other.inner_id.as_ref() == Some(&inner_id));
                        if !remaining
                            && delivered_to_peer
                            && let Some(thread) = this.state.conversations.get_mut(&queued.peer_id)
                            && let Some(message) = thread
                                .messages
                                .iter_mut()
                                .find(|message| message.id == inner_id)
                        {
                            controls::advance_delivery(message, "sent");
                        }
                    }
                }
            }
            if acknowledged > 0 {
                this.bump_outbox_generation();
            }
            Ok(acknowledged)
        })
    }

    fn receive_public_contact_response(&mut self, event: &Event) -> MessagingResult<()> {
        let mut invite = self
            .state
            .public_invite
            .clone()
            .ok_or("Public contact invitation is unavailable")?;
        let envelope = parse_invite_response_event(event).map_err(protocol_error)?;
        let mut rng = OsRng;
        let mut context = ProtocolContext::new(iris_chat_protocol::NdrUnixSeconds(now()), &mut rng);
        let response = invite
            .process_response(
                &mut context,
                &envelope,
                self.keys.secret_key().to_secret_bytes(),
            )
            .map_err(protocol_error)?;
        let device = PublicKey::from_slice(&response.invitee_device_pubkey.to_bytes())
            .map_err(protocol_error)?;
        let owner = response.resolved_owner_pubkey();
        let proof = self
            .engine
            .ingest_invite_response_owner_proof(&invite, event, owner, device)
            .map_err(protocol_error)?;
        self.apply_batch(proof)?;
        // This person's other device introducing itself is not a chat.
        if owner != self.owner {
            self.ensure_conversation(&owner.to_hex())?;
        }
        let outcome = self
            .engine
            .import_private_invite_session_once(
                &event.id.to_hex(),
                owner,
                device,
                response.session.state,
                UnixSeconds(now()),
            )
            .map_err(protocol_error)?;
        match outcome {
            ProtocolInviteSessionImportOutcome::Imported(batch) => self.apply_batch(batch)?,
            ProtocolInviteSessionImportOutcome::AlreadyImported => {}
            ProtocolInviteSessionImportOutcome::Blocked(_) => {
                return Err("Contact identity could not be verified".into());
            }
        }
        self.state.public_invite = Some(invite);
        Ok(())
    }

    fn ensure_conversation(&mut self, id: &str) -> MessagingResult<()> {
        if !self.state.conversations.contains_key(id) {
            if self.state.conversations.len() >= MAX_THREADS {
                return Err("Conversation limit reached".into());
            }
            self.state.conversations.insert(
                id.into(),
                Conversation {
                    id: id.into(),
                    name: "Private conversation".into(),
                    messages: Vec::new(),
                },
            );
        }
        Ok(())
    }

    fn append(&mut self, peer: &str, mut message: Message) -> MessagingResult<()> {
        self.ensure_conversation(peer)?;
        // A code that was used before brings nothing the second time.
        if !message.mine
            && let Some(code) = cashu_content(&message.text).1
            && self
                .codes_from_others(&code.token)
                .any(|m| m.id != message.id && m.money.is_some())
        {
            message.money = Some(MoneyFound::Gone);
        }
        let thread = self
            .state
            .conversations
            .get_mut(peer)
            .ok_or("Conversation is unavailable")?;
        if thread
            .messages
            .iter()
            .any(|existing| existing.id == message.id)
        {
            return Ok(());
        }
        if thread.messages.len() >= MAX_THREAD_MESSAGES {
            return Err(
                "Conversation storage limit reached; existing messages were preserved".into(),
            );
        }
        thread.messages.push(message.clone());
        thread.messages.sort_by_key(message_sort_millis);
        self.controls_after_append(peer, &message)?;
        Ok(())
    }

    fn queue_effects(&mut self, effects: Vec<ProtocolEffect>) -> MessagingResult<()> {
        for effect in effects {
            let ProtocolEffect::Publish(mut publish) = effect;
            publish.chat_id = late_devices::chat_of(publish.chat_id);
            let recipient_device = publish.carrier.pairwise_device();
            if !publish.is_publishable()
                || (publish.event.kind.as_u16() as u32 == MESSAGE_EVENT_KIND
                    && recipient_device.is_none())
            {
                return Err("Refusing an invalid direct message carrier".into());
            }
            let event = publish.event;
            event
                .verify()
                .map_err(|_| "Invalid outgoing private event".to_string())?;
            if event.pubkey == self.keys.public_key() || event.pubkey == self.owner {
                return Err("Refusing identity-signed private publication".into());
            }
            if !matches!(
                event.kind.as_u16() as u32,
                INVITE_RESPONSE_KIND | MESSAGE_EVENT_KIND
            ) {
                return Err("Refusing unsupported private publication".into());
            }
            let id = event.id.to_hex();
            if publish
                .inner_event_id
                .as_deref()
                .is_some_and(|id| !self.state.orders.can_publish(id))
            {
                continue;
            }
            if !self.state.outbox.contains_key(&id) && self.state.outbox.len() >= MAX_OUTBOX {
                return Err("Private message queue is full".into());
            }
            // Own-device copies have the conversation peer in chat_id. Retain
            // the actual destination owner before a later revocation removes
            // that device from the current roster.
            let recipient_device_owner = if recipient_device.is_some_and(|device| {
                device == self.keys.public_key()
                    || self
                        .engine
                        .known_device_identity_pubkeys_for_owner(self.owner)
                        .contains(&device)
            }) {
                Some(self.owner)
            } else {
                PublicKey::from_hex(&publish.chat_id).ok()
            };
            self.state.outbox.insert(
                id,
                QueuedPublish {
                    expires_at: publish.inner_event_id.as_ref().and_then(|id| {
                        self.state
                            .pending_contact_messages
                            .get(id)
                            .and_then(|q| q.expires_at)
                            .or_else(|| {
                                self.state
                                    .conversations
                                    .get(&publish.chat_id)?
                                    .messages
                                    .iter()
                                    .find(|m| m.id == *id)?
                                    .expires_at
                            })
                    }),
                    event,
                    inner_id: publish.inner_event_id,
                    peer_id: publish.chat_id,
                    recipient_device_owner,
                    recipient_device,
                },
            );
            self.bump_outbox_generation();
        }
        Ok(())
    }

    fn apply_batch(&mut self, batch: ProtocolRetryBatch) -> MessagingResult<()> {
        self.queue_effects(batch.effects)?;
        self.queue_effects(batch.group_result.effects)?;
        for message in batch.direct_messages {
            self.apply_delivery(message)?;
        }
        Ok(())
    }

    fn apply_delivery(&mut self, message: ProtocolDecryptedMessage) -> MessagingResult<()> {
        let mut inner = UnsignedEvent::from_json(&message.content)
            .map_err(|_| "Invalid private message".to_string())?;
        inner.ensure_id();
        inner
            .verify_id()
            .map_err(|_| "Invalid private message identity".to_string())?;
        // Iris Chat JS writes the authenticated device key into kind-14 rumors.
        // The shared engine has already resolved that device to its signed owner.
        if inner.pubkey != message.sender && Some(inner.pubkey) != message.sender_device {
            return Err("Private message author does not match the authenticated sender".into());
        }
        if u32::from(inner.kind.as_u16()) == nostr_double_ratchet_sync::DEVICE_SYNC_KIND {
            if message.sender == self.owner
                && let Ok(device) = self.verify_sender_device(message.sender, message.sender_device)
            {
                self.receive_packet(device, &inner);
            }
            return Ok(());
        }
        let friend_request = friend_posts::is_request(&inner);
        let private_match = private_matches::is_match(&inner);
        let trade_step = trade_steps::is_trade(&inner);
        let pickup = pickup_receipt::has_tag(&inner);
        let chat_setting = inner.kind.as_u16() as u32 == iris_chat_protocol::CHAT_SETTINGS_KIND;
        if friend_request
            || private_match
            || trade_step
            || pickup
            || chat_setting
            || matches!(inner.kind.as_u16(), 7 | 15)
        {
            let device = self.verify_sender_device(message.sender, message.sender_device)?;
            if chat_setting {
                let target = inner.tags.public_keys().next().copied();
                if inner
                    .tags
                    .iter()
                    .any(|t| t.as_slice().first().is_some_and(|k| k == "l"))
                    || message.sender != self.owner
                        && target.is_some_and(|target| target != self.owner)
                {
                    return Ok(());
                }
                let peer = if message.sender == self.owner {
                    message
                        .conversation_owner
                        .or_else(|| inner.tags.public_keys().next().copied())
                } else {
                    Some(message.sender)
                };
                if let Some(peer) = peer {
                    self.apply_timer(peer, &inner)?;
                }
                return Ok(());
            }
            if pickup {
                self.receive_pickup_proof(message.sender, &inner);
                return Ok(());
            }
            if private_match {
                self.receive_match(message.sender, &inner);
                return Ok(());
            }
            if trade_step {
                self.receive_trade_step(message.sender, &inner);
                return Ok(());
            }
            if friend_request {
                self.receive_friend_post(message.sender, device, &inner);
                return Ok(());
            }
            let peer = if message.sender == self.owner {
                message.conversation_owner.or_else(|| {
                    let targets = inner
                        .tags
                        .iter()
                        .filter(|tag| tag.as_slice().first().is_some_and(|key| key == "e"))
                        .filter_map(|tag| tag.as_slice().get(1))
                        .collect::<Vec<_>>();
                    if targets.len() != 1 {
                        return None;
                    }
                    let peers = self
                        .state
                        .conversations
                        .values()
                        .filter(|thread| {
                            thread
                                .messages
                                .iter()
                                .any(|stored| stored.id == *targets[0])
                        })
                        .filter_map(|thread| PublicKey::from_hex(&thread.id).ok())
                        .collect::<Vec<_>>();
                    if peers.len() == 1 {
                        Some(peers[0])
                    } else {
                        None
                    }
                })
            } else {
                Some(message.sender)
            };
            if let Some(peer) = peer {
                return self.accept_control(&peer.to_hex(), &message.sender.to_hex(), &inner);
            }
            return Ok(());
        }
        if inner.kind != Kind::from(14) {
            return Ok(());
        }
        if too_long(&inner.content) {
            return Err("Received message is too long".into());
        }
        let mine = message.sender == self.owner;
        // A phone names the conversation around the message, a browser only inside it.
        let peer = if mine {
            message
                .conversation_owner
                .or_else(|| inner.tags.public_keys().next().copied())
                .unwrap_or(message.sender)
        } else {
            message.sender
        };
        let id = inner.id.ok_or("Private message has no ID")?.to_hex();
        let mut context = crate::conversation_context::from_rumor(&inner);
        let update = crate::orders::is_order_message(&inner);
        let order_id = if update {
            let sender_device = self.verify_sender_device(message.sender, message.sender_device)?;
            let Some((order_id, location)) = self.state.orders.receive(
                &inner,
                &message.sender.to_hex(),
                &sender_device.to_hex(),
                &self.owner.to_hex(),
                now(),
            ) else {
                return Ok(());
            };
            self.prepare_order_threads()?;
            if location {
                return Ok(());
            }
            context = Some(crate::conversation_context::MessageContext::for_order(
                &order_id,
            ));
            Some(order_id)
        } else {
            self.state
                .orders
                .named_by(&mut context, &self.owner.to_hex(), &peer.to_hex())
        };
        let created_at_ms = message_millis(&inner);
        let escrow = crate::escrow::AgreementMessage::from_rumor(&inner);
        if escrow.is_some() {
            let _ = self.verify_sender_device(message.sender, message.sender_device)?;
        }
        let expires_at = inner.tags.expiration().map(|t| t.as_secs());
        if !self
            .retention()
            .visible(inner.created_at.as_secs(), expires_at, now())
        {
            return Ok(());
        }
        let stored = Message {
            expires_at,
            id,
            context,
            // Retain the exact received text encrypted, including additional
            // payment tokens. conversations() hides bearer text in the UI.
            text: inner.content,
            mine,
            created_at: inner.created_at.as_secs(),
            created_at_ms,
            delivery: if mine { "sent" } else { "received" }.into(),
            order_id,
            escrow,
            cashu: None,
            money: None,
            came: None,
            refund: false,
            other_order: false,
            took_back: false,
            reactions: Vec::new(),
            update,
            read: false,
        };
        self.append(&peer.to_hex(), stored.clone())?;
        // Optional notification caching must never roll back a valid private message.
        let _ = self.cache_notification(message.event_id.as_deref(), &peer.to_hex(), &stored);
        Ok(())
    }

    fn verify_sender_device(
        &self,
        sender: PublicKey,
        sender_device: Option<PublicKey>,
    ) -> MessagingResult<PublicKey> {
        let device = sender_device.unwrap_or(sender);
        if device != sender && !self.engine.owner_device_binding_is_verified(sender, device) {
            return Err("Private control device is not bound to its authenticated owner".into());
        }
        if let Some(auth) = self.cached_owner_auth(sender, now())
            && !auth.is_device_authorized(device)
        {
            return Err("Private control device is not authorized".into());
        }
        Ok(device)
    }

    fn transaction<T>(
        &mut self,
        mutate: impl FnOnce(&mut Self) -> MessagingResult<T>,
    ) -> MessagingResult<T> {
        self.store.sql("BEGIN IMMEDIATE")?;
        let result = mutate(self).and_then(|result| {
            let state = serde_json::to_string(&self.state)
                .map_err(|_| "Unable to save conversations".to_string())?;
            let hash = state_hash(&state);
            if self.last_saved_state_hash != Some(hash) {
                self.store.put(APP_STATE, state).map_err(storage_error)?;
                self.last_saved_state_hash = Some(hash);
            }
            self.store.sql("COMMIT")?;
            Ok(result)
        });
        self.invalidate_oldest_history();
        if result.is_err() {
            let _ = self.store.sql("ROLLBACK");
            // Protocol operations may have mutated memory before SQLite failed.
            // Reload the committed snapshot instead of continuing a divergent ratchet.
            let mint = self.state.orders.developer_mint().map(str::to_owned);
            let (state, hash) = read_state_with_hash(&self.store)?;
            self.state = state;
            self.last_saved_state_hash = hash;
            self.state.orders.set_developer_mint(mint.as_deref())?;
            self.seen_index = self.state.seen.iter().cloned().collect();
            self.read_index = self.state.controls.read.iter().cloned().collect();
            self.auth_cache.borrow_mut().clear();
            self.cashu_cache.borrow_mut().clear();
            self.bump_outbox_generation();
            self.engine = make_engine(Arc::clone(&self.store), self.owner, &self.keys)?;
            if let Some(keys) = &self.owner_keys {
                self.engine
                    .authenticate_local_owner_for_sending(keys)
                    .map_err(protocol_error)?;
            }
        }
        result
    }
}

fn invite_owner(invite: &Invite) -> MessagingResult<PublicKey> {
    let device =
        PublicKey::from_slice(&invite.inviter_device_pubkey.to_bytes()).map_err(protocol_error)?;
    let tagged = invite
        .inviter_owner_pubkey
        .map(|owner| PublicKey::from_slice(&owner.to_bytes()))
        .transpose()
        .map_err(protocol_error)?;
    if let (Some(first), Some(second)) = (invite.owner_public_key, tagged)
        && first != second
    {
        return Err("Invitation owner claims do not match".into());
    }
    Ok(invite.owner_public_key.or(tagged).unwrap_or(device))
}

fn make_engine(
    store: Arc<EncryptedStore>,
    owner: PublicKey,
    keys: &Keys,
) -> MessagingResult<ProtocolEngine> {
    ProtocolEngine::load_or_create_for_local_device(store, owner, keys).map_err(protocol_error)
}
fn read_state_with_hash(
    store: &EncryptedStore,
) -> MessagingResult<(PrivateState, Option<[u8; 32]>)> {
    match store.get(APP_STATE).map_err(storage_error)? {
        Some(json) => {
            let hash = state_hash(&json);
            let state: PrivateState = serde_json::from_str(&json).map_err(|_| {
                "Saved conversations could not be read; existing data was preserved".to_owned()
            })?;
            Ok((state, Some(hash)))
        }
        None => Ok((PrivateState::default(), None)),
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
// Never put superseded coordinates in the engine's deferred remote plaintext queue.
fn all_location_targets(snapshot: &SessionManagerSnapshot, peer: PublicKey) -> usize {
    let Some(user) = snapshot
        .users
        .iter()
        .find(|user| user.owner_pubkey.to_bytes() == peer.to_bytes())
    else {
        return 0;
    };
    let Some(roster) = &user.roster else { return 0 };
    let targets = roster.devices();
    if targets.iter().all(|target| {
        user.devices.iter().any(|device| {
            device.device_pubkey == target.device_pubkey
                && device.authorized
                && !device.is_stale
                && device
                    .active_session
                    .as_ref()
                    .is_some_and(|session| session.their_current_nostr_public_key.is_some())
        })
    }) {
        targets.len()
    } else {
        0
    }
}

fn protocol_error(error: impl std::fmt::Display) -> String {
    format!("Private messaging: {error}")
}
fn storage_error(_: StorageError) -> String {
    "Private message storage is unavailable; existing data was preserved".into()
}

struct EncryptedStore {
    conn: Mutex<Connection>,
    cipher: XChaCha20Poly1305,
    _lock: fs::File,
    #[cfg(test)]
    writes: std::sync::atomic::AtomicUsize,
}
impl EncryptedStore {
    fn open(data_dir: &Path, keys: &Keys) -> MessagingResult<Self> {
        let directory = data_dir.join("private-messages");
        fs::create_dir_all(&directory).map_err(|_| "Unable to create private message storage")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
                .map_err(|_| "Unable to protect private message storage")?;
        }
        let mut lock_options = fs::OpenOptions::new();
        lock_options.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_options.mode(0o600);
        }
        let lock = lock_options
            .open(directory.join(".writer-lock"))
            .map_err(|_| "Unable to open private message storage lock")?;
        crate::public_cache::lock_exclusive_briefly(&lock)
            .map_err(|_| "This profile is already open in another process")?;
        let db_path = directory.join("messages.sqlite3");
        let conn =
            Connection::open(&db_path).map_err(|_| "Unable to open private message storage")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&db_path, fs::Permissions::from_mode(0o600));
        }
        conn.busy_timeout(std::time::Duration::from_secs(3))
            .map_err(|_| "Unable to configure private message storage")?;
        conn.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS sealed_state (key TEXT PRIMARY KEY, value BLOB NOT NULL);").map_err(|_| "Unable to initialise private message storage")?;
        let hkdf = Hkdf::<Sha256>::new(
            Some(b"iris-market-private-store-v1"),
            &keys.secret_key().to_secret_bytes(),
        );
        let mut key = [0u8; 32];
        hkdf.expand(keys.public_key().as_bytes(), &mut key)
            .map_err(|_| "Unable to initialise private message encryption")?;
        let cipher = XChaCha20Poly1305::new((&key).into());
        key.fill(0);
        Ok(Self {
            conn: Mutex::new(conn),
            cipher,
            _lock: lock,
            #[cfg(test)]
            writes: std::sync::atomic::AtomicUsize::new(0),
        })
    }
    fn sql(&self, command: &str) -> MessagingResult<()> {
        self.conn
            .lock()
            .map_err(|_| "Private message storage is busy")?
            .execute_batch(command)
            .map_err(|_| "Private message storage could not be updated".into())
    }
    fn seal(&self, name: &str, value: &str) -> StorageResult<Vec<u8>> {
        if value.len() > MAX_STORED_VALUE {
            return Err(StorageError::new("Private state size limit reached"));
        }
        let mut nonce = [0u8; 24];
        OsRng.fill_bytes(&mut nonce);
        let encrypted = self
            .cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: value.as_bytes(),
                    aad: name.as_bytes(),
                },
            )
            .map_err(|_| StorageError::new("Private state encryption failed"))?;
        let mut sealed = vec![1];
        sealed.extend(nonce);
        sealed.extend(encrypted);
        Ok(sealed)
    }
    fn unseal(&self, name: &str, value: &[u8]) -> StorageResult<String> {
        if value.len() < 41 || value.len() > MAX_STORED_VALUE + 41 || value[0] != 1 {
            return Err(StorageError::new("Invalid private state"));
        }
        let plain = self
            .cipher
            .decrypt(
                XNonce::from_slice(&value[1..25]),
                Payload {
                    msg: &value[25..],
                    aad: name.as_bytes(),
                },
            )
            .map_err(|_| StorageError::new("Private state could not be unlocked"))?;
        String::from_utf8(plain).map_err(|_| StorageError::new("Invalid private state encoding"))
    }
}
fn prefix_upper_bound(prefix: &str) -> Option<String> {
    for (idx, ch) in prefix.char_indices().rev() {
        let code = ch as u32;
        let next = if code == 0xD7FF {
            Some('\u{E000}')
        } else if code < 0x10FFFF {
            char::from_u32(code + 1)
        } else {
            None
        };
        if let Some(next_char) = next {
            let mut upper = String::with_capacity(idx + next_char.len_utf8());
            upper.push_str(&prefix[..idx]);
            upper.push(next_char);
            return Some(upper);
        }
    }
    None
}
impl StorageAdapter for EncryptedStore {
    fn get(&self, key: &str) -> StorageResult<Option<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::new("Storage lock failed"))?;
        let mut stmt = conn
            .prepare_cached("SELECT value FROM sealed_state WHERE key=?1")
            .map_err(|_| StorageError::new("Storage read failed"))?;
        let bytes: Option<Vec<u8>> = stmt
            .query_row([key], |row| row.get(0))
            .optional()
            .map_err(|_| StorageError::new("Storage read failed"))?;
        bytes.map(|value| self.unseal(key, &value)).transpose()
    }
    fn put(&self, key: &str, value: String) -> StorageResult<()> {
        let sealed = self.seal(key, &value)?;
        self.conn
            .lock()
            .map_err(|_| StorageError::new("Storage lock failed"))?
            .prepare_cached("INSERT INTO sealed_state(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .map_err(|_| StorageError::new("Storage write failed"))?
            .execute(params![key, sealed])
            .map_err(|_| StorageError::new("Storage write failed"))?;
        #[cfg(test)]
        self.writes
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Ok(())
    }
    fn del(&self, key: &str) -> StorageResult<()> {
        self.conn
            .lock()
            .map_err(|_| StorageError::new("Storage lock failed"))?
            .prepare_cached("DELETE FROM sealed_state WHERE key=?1")
            .map_err(|_| StorageError::new("Storage removal failed"))?
            .execute([key])
            .map_err(|_| StorageError::new("Storage removal failed"))?;
        Ok(())
    }
    fn list(&self, prefix: &str) -> StorageResult<Vec<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| StorageError::new("Storage lock failed"))?;
        if prefix.is_empty() {
            let mut statement = conn
                .prepare_cached("SELECT key FROM sealed_state ORDER BY key")
                .map_err(|_| StorageError::new("Storage list failed"))?;
            let keys = statement
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|_| StorageError::new("Storage list failed"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| StorageError::new("Storage list failed"))?;
            return Ok(keys);
        }
        if let Some(upper) = prefix_upper_bound(prefix) {
            let mut statement = conn
                .prepare_cached(
                    "SELECT key FROM sealed_state WHERE key >= ?1 AND key < ?2 ORDER BY key",
                )
                .map_err(|_| StorageError::new("Storage list failed"))?;
            let keys = statement
                .query_map(params![prefix, upper], |row| row.get::<_, String>(0))
                .map_err(|_| StorageError::new("Storage list failed"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| StorageError::new("Storage list failed"))?;
            return Ok(keys);
        }
        let mut statement = conn
            .prepare_cached("SELECT key FROM sealed_state WHERE key >= ?1 ORDER BY key")
            .map_err(|_| StorageError::new("Storage list failed"))?;
        let keys = statement
            .query_map([prefix], |row| row.get::<_, String>(0))
            .map_err(|_| StorageError::new("Storage list failed"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| StorageError::new("Storage list failed"))?;
        Ok(keys
            .into_iter()
            .filter(|key| key.starts_with(prefix))
            .collect())
    }
}

fn message_sort_millis(message: &Message) -> u64 {
    if message.created_at_ms == 0 {
        message.created_at.saturating_mul(1000)
    } else {
        message.created_at_ms
    }
}
fn message_millis(rumor: &UnsignedEvent) -> u64 {
    let values = rumor
        .tags
        .iter()
        .filter(|tag| tag.as_slice().first().is_some_and(|key| key == "ms"))
        .collect::<Vec<_>>();
    if values.len() == 1
        && values[0].as_slice().len() == 2
        && let Ok(ms) = values[0].as_slice()[1].parse::<u64>()
    {
        // Preserve private subsecond precision; malformed/implausible tags fall back to the signed second.
        let wall_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        if ms <= wall_ms.saturating_add(300_000)
            && ms.abs_diff(rumor.created_at.as_secs().saturating_mul(1000)) <= 300_000
        {
            return ms;
        }
    }
    rumor.created_at.as_secs().saturating_mul(1000)
}

#[cfg(test)]
mod chronology_tests {
    use super::*;
    #[test]
    fn upgrade_retires_legacy_ciphertext_and_keeps_the_pending_message_in_history() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let peer = Keys::generate().public_key();
        let mut chat = Messaging::open(dir.path(), owner.clone()).unwrap();
        let mut message = fixture_message("legacy-id", "saved locally", 100);
        message.mine = true;
        message.delivery = "pending".into();
        let event = nostr::EventBuilder::new(Kind::from(1060), "old ciphertext")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        chat.transaction(|chat| {
            chat.ensure_conversation(&peer.to_hex())?;
            chat.state
                .conversations
                .get_mut(&peer.to_hex())
                .unwrap()
                .messages
                .push(message);
            chat.state.outbox.insert(
                event.id.to_hex(),
                QueuedPublish {
                    event,
                    expires_at: None,
                    inner_id: Some("legacy-id".into()),
                    peer_id: peer.to_hex(),
                    recipient_device_owner: Some(peer),
                    recipient_device: None,
                },
            );
            Ok(())
        })
        .unwrap();
        drop(chat);
        let reopened = Messaging::open(dir.path(), owner).unwrap();
        assert!(reopened.state.outbox.is_empty());
        let stored = &reopened.state.conversations[&peer.to_hex()].messages[0];
        assert_eq!(
            (stored.text.as_str(), stored.delivery.as_str()),
            ("saved locally", "failed")
        );
    }

    fn fixture_message(id: &str, text: &str, seconds: u64) -> Message {
        Message {
            expires_at: None,
            id: id.into(),
            context: None,
            text: text.into(),
            mine: false,
            created_at: seconds,
            created_at_ms: 0,
            delivery: "received".into(),
            order_id: None,
            escrow: None,
            cashu: None,
            money: None,
            came: None,
            refund: false,
            other_order: false,
            took_back: false,
            reactions: Vec::new(),
            update: false,
            read: false,
        }
    }
    #[test]
    fn millisecond_rows_and_legacy_ties_survive_out_of_order_delivery_and_restart() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let peer = Keys::generate();
        let p = peer.public_key().to_hex();
        let seconds = now();
        let mut chat = Messaging::open(dir.path(), owner.clone()).unwrap();
        for (offset, text) in [(800, "later"), (100, "earlier")] {
            let mut rumor=UnsignedEvent::from_json(serde_json::json!({"pubkey":peer.public_key(),"kind":14,"created_at":seconds,"content":text,"tags":[["ms",(seconds*1000+offset).to_string()]]}).to_string()).unwrap();
            rumor.ensure_id();
            chat.transaction(|chat| {
                chat.apply_delivery(ProtocolDecryptedMessage {
                    sender: peer.public_key(),
                    sender_device: None,
                    conversation_owner: None,
                    created_at_secs: seconds,
                    content: rumor.as_json(),
                    event_id: None,
                })
            })
            .unwrap();
        }
        let rows = &chat.conversations()[0].messages;
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            vec!["earlier", "later"]
        );
        assert_eq!(rows[0].created_at_ms, seconds * 1000 + 100);
        let legacy_peer = Keys::generate().public_key().to_hex();
        chat.transaction(|chat| {
            chat.append(
                &legacy_peer,
                fixture_message(&"ff".repeat(32), "legacy-first", seconds),
            )?;
            chat.append(
                &legacy_peer,
                fixture_message(&"00".repeat(32), "legacy-second", seconds),
            )
        })
        .unwrap();
        drop(chat);
        let chat = Messaging::open(dir.path(), owner).unwrap();
        let rows = chat
            .conversations()
            .into_iter()
            .find(|thread| thread.id == p)
            .unwrap()
            .messages;
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            vec!["earlier", "later"]
        );
        let rows = chat
            .conversations()
            .into_iter()
            .find(|thread| thread.id == legacy_peer)
            .unwrap()
            .messages;
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            vec!["legacy-first", "legacy-second"]
        );
    }
    #[test]
    fn rapid_identical_outgoing_messages_keep_unique_monotonic_ms_across_restart() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let peer = Keys::generate().public_key().to_hex();
        let mut chat = Messaging::open(dir.path(), owner.clone()).unwrap();
        chat.open_contact(&peer).unwrap();
        // Keep every allocation in one synthetic second even if the wall clock ticks.
        chat.transaction(|chat| {
            chat.state.last_message_ms = (now() + 2) * 1000;
            Ok(())
        })
        .unwrap();
        for _ in 0..20 {
            chat.send(&peer, "identical fast message").unwrap();
        }
        let rows = chat.conversations()[0].messages.clone();
        assert_eq!(rows.len(), 20);
        assert!(
            rows.windows(2)
                .all(|pair| pair[0].created_at_ms < pair[1].created_at_ms
                    && pair[0].id != pair[1].id)
        );
        let last = rows.last().unwrap().created_at_ms;
        drop(chat);
        let mut chat = Messaging::open(dir.path(), owner).unwrap();
        chat.send(&peer, "identical fast message").unwrap();
        let rows = chat.conversations()[0].messages.clone();
        assert_eq!(rows.len(), 21);
        assert!(rows.last().unwrap().created_at_ms > last);
        for message in rows {
            let queued = &chat.state.pending_contact_messages[&message.id];
            assert_eq!(message_millis(&queued.rumor), message.created_at_ms);
        }
    }

    #[test]
    fn cashu_content_memoizes_parsed_tokens_and_handles_plain_text() {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let token_json = serde_json::json!({
            "token": [{
                "mint": "https://mint.example",
                "proofs": [{
                    "id": "009a1f293253e41e",
                    "amount": 21,
                    "secret": "a-plain-test-secret",
                    "C": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
                }]
            }],
            "unit": "sat"
        });
        let encoded = format!("cashuA{}", URL_SAFE_NO_PAD.encode(token_json.to_string()));
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let peer = Keys::generate().public_key().to_hex();
        let mut chat = Messaging::open(dir.path(), owner).unwrap();
        chat.open_contact(&peer).unwrap();
        chat.send(&peer, "Plain hello without tokens").unwrap();
        chat.send(&peer, &format!("Payment: {encoded} thanks"))
            .unwrap();
        assert!(chat.cashu_cache.borrow().is_empty());

        let first = chat.conversations();
        assert_eq!(first[0].messages.len(), 2);
        assert!(first[0].messages[0].cashu.is_none());
        assert_eq!(first[0].messages[1].text, "Payment: Cashu payment thanks");
        let payment = first[0].messages[1]
            .cashu
            .as_ref()
            .expect("parsed cashu payment");
        assert_eq!(payment.amount, "21");
        assert_eq!(payment.mint, "https://mint.example");
        // Plain messages skip the cache; token-bearing messages populate exactly one entry.
        assert_eq!(chat.cashu_cache.borrow().len(), 1);
        assert_eq!(chat.cashu_decodes.get(), 1);

        // Second snapshot rebuild hits the memoized entry without re-decoding CBOR.
        let second = chat.conversations();
        assert_eq!(chat.cashu_cache.borrow().len(), 1);
        assert_eq!(chat.cashu_decodes.get(), 1);
        assert_eq!(second[0].messages[1].text, "Payment: Cashu payment thanks");
        assert_eq!(second[0].messages[1].cashu.as_ref().unwrap().amount, "21");
    }

    #[test]
    fn acknowledge_published_batch_clears_multiple_outbox_events_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let a_keys = Keys::generate();
        let b_keys = Keys::generate();
        let b_dir = tempfile::tempdir().unwrap();
        let mut a = Messaging::open(dir.path(), a_keys.clone()).unwrap();
        let mut b = Messaging::open(b_dir.path(), b_keys.clone()).unwrap();
        let b_pub = b_keys.public_key().to_hex();
        a.accept_invite(&b.invite().unwrap()).unwrap();
        for ev in a.pending_outbound() {
            b.receive(&ev).unwrap();
        }
        let ids: Vec<String> = a.pending_outbound().iter().map(|e| e.id.to_hex()).collect();
        assert!(!ids.is_empty());
        a.acknowledge_published_batch(&ids).unwrap();
        assert!(a.pending_outbound().is_empty());

        a.send(&b_pub, "msg 1").unwrap();
        a.send(&b_pub, "msg 2").unwrap();
        a.send(&b_pub, "msg 3").unwrap();
        let out_ids: Vec<String> = a.pending_outbound().iter().map(|e| e.id.to_hex()).collect();
        assert!(out_ids.len() >= 3);
        let gen_before = a.outbox_generation();
        a.acknowledge_published_batch(&out_ids).unwrap();
        assert!(a.pending_outbound().is_empty());
        assert!(a.outbox_generation() > gen_before);
        drop(a);
        let reopened = Messaging::open(dir.path(), a_keys).unwrap();
        assert!(reopened.pending_outbound().is_empty());
    }
}
