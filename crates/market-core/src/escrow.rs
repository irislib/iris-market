//! Public escrow advertisements and private, revision-bound Cashu agreements.
pub(crate) mod funding;
use crate::{listing, model::Draft};
use anyhow::{Context, Result, bail, ensure};
use cashu::{Conditions, PublicKey, SigFlag, SpendingConditions};
#[cfg(test)]
#[cfg(feature = "cashu-wallet")]
pub(crate) use funding::code_used_at;
pub use funding::{FundingCheck, code_used};
use nostr::{Event, EventId, Tag, UnsignedEvent};
use serde::{Deserialize, Serialize};

pub const PROTOCOL: &str = "cashu-2of3-v1";
pub const AGREEMENT_PROTOCOL: &str = "cashu-2of3-v2";
const PROVIDER_CERTIFICATE_CONTEXT: &[u8] = b"iris-market/escrow-provider/cashu-2of3-v2\0";
const TAG: &str = "iris-escrow";

pub(crate) fn parse_trade_id(id: &str) -> Result<[u8; 32]> {
    ensure!(
        id.len() == 64
            && id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "Invalid trade ID"
    );
    Ok(EventId::from_hex(id)
        .context("Invalid trade ID")?
        .to_bytes())
}
/// A locally selected no-value mint in a development build. Relay input cannot enable it.
pub(crate) fn local_test_mint() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let value = std::env::var("MARKET_ESCROW_TEST_MINT").ok()?;
    let url = url::Url::parse(&value).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.origin().ascii_serialization() == value)
        .then_some(value)
}
const MAX_SATS: u64 = 1_000_000_000_000;

/// The provider suggested at checkout, from the file the shared escrow screen also uses.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DefaultProvider {
    pub profile: String,
    pub name: String,
    /// Shown to the buyer and the seller before either of them agrees.
    pub notice: String,
}
pub fn default_provider() -> Option<&'static DefaultProvider> {
    static PROVIDER: std::sync::LazyLock<Option<DefaultProvider>> =
        std::sync::LazyLock::new(|| {
            let test = cfg!(debug_assertions)
                .then(|| std::env::var("MARKET_ESCROW_TEST_PROVIDER").ok())
                .flatten();
            read_provider(include_str!("../data/escrow-default-provider.js"), test)
        });
    PROVIDER.as_ref()
}
fn read_provider(source: &str, test: Option<String>) -> Option<DefaultProvider> {
    let json = &source[source.find('{')?..=source.rfind('}')?];
    let mut provider: DefaultProvider = serde_json::from_str(json).ok()?;
    if let Some(profile) = test {
        provider.profile = profile;
    }
    let key = nostr::PublicKey::from_hex(&provider.profile).ok()?;
    (key.to_hex() == provider.profile).then_some(provider)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FiatMethod {
    BankTransfer,
    Cash,
}
impl FiatMethod {
    fn wire(self) -> &'static str {
        match self {
            Self::BankTransfer => "bank transfer",
            Self::Cash => "cash in person",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "trade", rename_all = "snake_case", deny_unknown_fields)]
pub enum Offer {
    Goods,
    BitcoinFiat { sats: u64, method: FiatMethod },
}

impl Offer {
    pub(crate) fn validate(self, draft: &Draft) -> Result<()> {
        if let Self::BitcoinFiat { sats, .. } = self {
            ensure!(
                (1..=MAX_SATS).contains(&sats),
                "Choose a positive, fixed number of sats"
            );
            ensure!(
                crate::rates::CURRENCIES.contains(&draft.currency.to_ascii_uppercase().as_str())
                    && draft.currency.len() == 3
                    && !draft.currency.eq_ignore_ascii_case("BTC"),
                "Choose a supported fiat currency"
            );
            let (whole, fraction) = draft.price.split_once('.').unwrap_or((&draft.price, ""));
            ensure!(
                !whole.is_empty()
                    && whole.len() <= 12
                    && fraction.len() <= 2
                    && !draft.price.ends_with('.')
                    && whole
                        .bytes()
                        .chain(fraction.bytes())
                        .all(|b| b.is_ascii_digit())
                    && whole.bytes().chain(fraction.bytes()).any(|b| b != b'0'),
                "Use a positive fixed fiat price"
            );
            ensure!(draft.expires_at.is_some(), "Bitcoin offers need an expiry");
        }
        Ok(())
    }
    pub(crate) fn write_tags(
        self,
        tags: &mut Vec<Vec<String>>,
        draft: &Draft,
        closed: bool,
    ) -> Result<u16> {
        tags.push(vec![TAG.into(), PROTOCOL.into()]);
        let Self::BitcoinFiat { sats, method } = self else {
            return Ok(listing::LISTING_KIND);
        };
        tags.retain(|t| !matches!(t[0].as_str(), "price" | "status"));
        let expires = draft
            .expires_at
            .context("Bitcoin offers need an expiry")?
            .to_string();
        for (k, v) in [
            ("s", if closed { "canceled" } else { "pending" }),
            ("amt", &sats.to_string()),
            ("f", &draft.currency.to_uppercase()),
            ("fa", &draft.price),
            ("pm", method.wire()),
            ("premium", "0"),
            ("bond", "0"),
            ("network", "mainnet"),
            ("layer", "cashu"),
            ("y", "iris-market"),
            ("z", "order"),
            ("expires_at", &expires),
        ] {
            tags.push(vec![k.into(), v.into()]);
        }
        Ok(listing::P2P_KIND)
    }

    pub(crate) fn from_event(event: &Event) -> Result<Option<Self>> {
        if !event.tags.iter().any(|tag| tag.as_slice()[0] == TAG)
            && event.kind.as_u16() == listing::LISTING_KIND
        {
            return Ok(None);
        }
        ensure!(
            value(event, TAG)? == PROTOCOL,
            "Unsupported escrow protocol"
        );
        if event.kind.as_u16() == listing::LISTING_KIND {
            return Ok(Some(Self::Goods));
        }
        let sats = value(event, "amt")?
            .parse::<u64>()
            .context("Invalid bitcoin amount")?;
        let method = match value(event, "pm")? {
            "bank transfer" => FiatMethod::BankTransfer,
            "cash in person" => FiatMethod::Cash,
            _ => bail!("Unsupported fiat payment method"),
        };
        Ok(Some(Self::BitcoinFiat { sats, method }))
    }
}

fn value<'a>(event: &'a Event, name: &str) -> Result<&'a str> {
    let mut tags = event
        .tags
        .iter()
        .map(Tag::as_slice)
        .filter(|t| t[0] == name);
    match (tags.next(), tags.next()) {
        (Some([_, value]), None) => Ok(value),
        _ => bail!("Missing or ambiguous {name} tag"),
    }
}

pub(crate) fn read_bitcoin_quote(event: &Event, draft: &mut Draft) -> Result<String> {
    for (k, v) in [
        ("network", "mainnet"),
        ("layer", "cashu"),
        ("y", "iris-market"),
        ("z", "order"),
        ("premium", "0"),
        ("bond", "0"),
    ] {
        ensure!(value(event, k)? == v, "Unsupported bitcoin offer terms");
    }
    draft.side = match value(event, "k")? {
        "buy" => "request",
        "sell" => "offer",
        _ => bail!("Invalid bitcoin offer side"),
    }
    .into();
    draft.price = value(event, "fa")?.into();
    draft.currency = value(event, "f")?.into();
    let expires = value(event, "expires_at")?.parse::<u64>()?;
    draft.expires_at = Some(draft.expires_at.unwrap_or(expires).min(expires));
    Ok(match value(event, "s")? {
        "pending" => "active",
        "canceled" | "expired" | "in-progress" | "success" => "sold",
        _ => bail!("Unknown bitcoin offer status"),
    }
    .into())
}
/// Private delegation of a Cashu signing key by a rateable market profile.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub profile: nostr::PublicKey,
    pub key: PublicKey,
    pub signature: nostr::secp256k1::schnorr::Signature,
}
impl Provider {
    fn digest(trade_id: [u8; 32], key: PublicKey) -> nostr::secp256k1::Message {
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        hash.update(PROVIDER_CERTIFICATE_CONTEXT);
        hash.update(trade_id);
        hash.update(key.to_bytes());
        nostr::secp256k1::Message::from_digest(hash.finalize().into())
    }
    pub fn authorize(profile: &nostr::Keys, trade_id: [u8; 32], key: PublicKey) -> Self {
        Self {
            profile: profile.public_key(),
            key,
            signature: profile.sign_schnorr(&Self::digest(trade_id, key)),
        }
    }
    fn verify(&self, trade_id: [u8; 32]) -> Result<()> {
        nostr::SECP256K1
            .verify_schnorr(
                &self.signature,
                &Self::digest(trade_id, self.key),
                &self.profile.xonly()?,
            )
            .context("Invalid escrow provider key authorization")
    }
}

/// Keys are fresh, compressed Cashu spending keys, exchanged privately.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Terms {
    pub mint: String,
    pub sats: u64,
    pub buyer_key: PublicKey,
    pub seller_key: PublicKey,
    pub provider: Provider,
    /// From this time the payer can take the money back alone. Agreements from
    /// before this rule have neither field and keep their original lock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refund_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refund_key: Option<PublicKey>,
}
impl Terms {
    #[cfg(feature = "cashu-wallet")]
    pub(crate) fn has(&self, key: &PublicKey) -> bool {
        [&self.buyer_key, &self.seller_key, &self.provider.key].contains(&key)
    }
    /// True once `key` may take the money back without a second signature.
    #[cfg(feature = "cashu-wallet")]
    pub(crate) fn refund_open(&self, key: PublicKey, now: u64) -> bool {
        self.refund_key == Some(key) && self.refund_at.is_some_and(|at| now > at)
    }
    pub fn conditions(&self, trade_id: [u8; 32]) -> Result<SpendingConditions> {
        ensure!((1..=MAX_SATS).contains(&self.sats), "Invalid escrow amount");
        let mint = url::Url::parse(&self.mint).context("Invalid escrow mint")?;
        ensure!(
            self.mint.len() <= 2048
                && (mint.scheme() == "https"
                    || local_test_mint().as_deref() == Some(self.mint.as_str()))
                && mint.host_str().is_some()
                && mint.username().is_empty()
                && mint.password().is_none()
                && mint.query().is_none()
                && mint.fragment().is_none()
                && mint.as_str().trim_end_matches('/') == self.mint,
            "Use a canonical HTTPS mint URL without credentials, query or trailing slash"
        );
        self.provider.verify(trade_id)?;
        ensure!(
            match (self.refund_at, self.refund_key) {
                (None, None) => true,
                (Some(at), Some(key)) => at > 0 && [self.buyer_key, self.seller_key].contains(&key),
                _ => false,
            },
            "Invalid escrow refund time"
        );
        let lock = SpendingConditions::new_p2pk(
            self.buyer_key,
            Some(Conditions {
                pubkeys: Some(vec![self.seller_key, self.provider.key]),
                num_sigs: Some(2),
                sig_flag: SigFlag::SigAll,
                locktime: self.refund_at,
                refund_keys: self.refund_key.map(|key| vec![key]),
                ..Default::default()
            }),
        );
        lock.validate()
            .context("Escrow requires three distinct spending keys")?;
        Ok(lock)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub trade_id: EventId,
    pub listing_id: String,
    pub revision: EventId,
    pub funder: nostr::PublicKey,
    pub beneficiary: nostr::PublicKey,
    pub terms: Terms,
}

impl Proposal {
    pub fn for_event(
        event: &Event,
        trade_id: EventId,
        terms: Terms,
        taker: nostr::PublicKey,
        now: u64,
    ) -> Result<Self> {
        let listing = listing::parse(event, now)?;
        let offer = listing
            .escrow
            .context("This listing does not offer escrow")?;
        ensure!(
            listing.status == "active" && listing.expires_at.is_none_or(|t| t > now),
            "This listing has closed or expired"
        );
        terms.conditions(trade_id.to_bytes())?;
        if let Offer::BitcoinFiat { sats, .. } = offer {
            ensure!(
                terms.sats == sats,
                "The escrow amount must equal the bitcoin offer"
            );
        }
        let maker = event.pubkey;
        ensure!(
            maker != taker && terms.provider.profile != maker && terms.provider.profile != taker,
            "Choose an independent escrow provider"
        );
        for key in [terms.buyer_key, terms.seller_key, terms.provider.key] {
            let x = key.x_only_public_key().serialize();
            ensure!(
                [maker, taker, terms.provider.profile]
                    .iter()
                    .all(|identity| identity.as_bytes() != &x),
                "Use fresh spending keys separate from market profiles"
            );
        }
        let (buyer, seller) = if listing.side == "request" {
            (maker, taker)
        } else {
            (taker, maker)
        };
        let (funder, beneficiary) = match offer {
            Offer::Goods => (buyer, seller),
            Offer::BitcoinFiat { .. } => (seller, buyer),
        };
        Ok(Self {
            trade_id,
            listing_id: listing.id,
            revision: event.id,
            funder,
            beneficiary,
            terms,
        })
    }
}

/// Only appears inside an authenticated double-ratchet message. Acceptances
/// reference the exact proposal rumor and therefore all of its spending keys.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum AgreementMessage {
    Propose(Box<Proposal>),
    Accept { proposal_id: EventId },
}
impl AgreementMessage {
    pub(crate) fn tag(&self) -> Result<Tag> {
        Ok(Tag::parse([
            TAG,
            AGREEMENT_PROTOCOL,
            &serde_json::to_string(self)?,
        ])?)
    }

    pub(crate) fn from_rumor(rumor: &UnsignedEvent) -> Option<Self> {
        let mut tags = rumor.tags.iter().map(Tag::as_slice).filter(|t| t[0] == TAG);
        let [_, version, data] = tags.next()? else {
            return None;
        };
        if tags.next().is_some() || version != AGREEMENT_PROTOCOL || data.len() > 4096 {
            return None;
        }
        let message: Self = serde_json::from_str(data).ok()?;
        if let Self::Propose(p) = &message {
            if p.listing_id.len() > 260 {
                return None;
            }
            p.terms.conditions(p.trade_id.to_bytes()).ok()?;
        }
        Some(message)
    }
}

async fn fetch_trade_listing(relays: Vec<String>, id: &str) -> Result<Vec<Event>> {
    use nostr::{Filter, Kind};
    let (kind, coordinate) = id
        .strip_prefix("38383:")
        .map_or((listing::LISTING_KIND, id), |value| {
            (listing::P2P_KIND, value)
        });
    let (author, identifier) = coordinate.split_once(':').context("Invalid listing")?;
    ensure!(
        !identifier.is_empty() && identifier.len() <= 160,
        "Invalid listing"
    );
    let filter = Filter::new()
        .kind(Kind::Custom(kind))
        .author(nostr::PublicKey::from_hex(author)?)
        .identifier(identifier)
        .limit(16);
    query_public(relays, vec![filter], 16).await
}

async fn query_public(
    relays: Vec<String>,
    filters: Vec<nostr::Filter>,
    limit: usize,
) -> Result<Vec<Event>> {
    use nostr_pubsub::{EventBus, QueryOptions};
    use nostr_pubsub_relay::RelayEventBus;
    use std::time::Duration;
    let bus = RelayEventBus::new(relays, Duration::from_secs(3)).await?;
    let report = tokio::time::timeout(
        Duration::from_secs(5),
        bus.query(filters, QueryOptions { limit: Some(limit) }),
    )
    .await;
    bus.client().shutdown().await;
    Ok(report
        .context("Public lookup timed out. Reconnect and retry.")??
        .events
        .into_iter()
        .map(|entry| entry.event.as_event().clone())
        .collect())
}

impl crate::State {
    /// The signed listing, with today's estimate in sats when it is priced in another currency.
    fn trade_listing_json(&self, event: &Event, at: u64) -> Result<serde_json::Value> {
        let listing = listing::parse(event, at)?;
        let sats = |price: &str, currency: &str| {
            self.rates
                .convert(price, currency, "SATS", at)
                .map(|price| price.amount.round())
                .filter(|sats| (1.0..=MAX_SATS as f64).contains(sats))
        };
        let estimate = sats(&listing.price, &listing.currency);
        let delivery = listing.delivery_cost.as_ref().map(|cost| {
            let sats = sats(&cost.price, &cost.currency).map(|sats| sats as u64);
            serde_json::json!({"price": cost.price, "sats_estimate": sats})
        });
        let trip = crate::orders::is_transport(&listing);
        let mut result = serde_json::to_value(listing)?;
        // The page means what bringing it costs, not whether the listing was sent.
        result["delivery"] = delivery.into();
        result["trip"] = trip.into();
        if let Some(sats) = estimate {
            result["sats_estimate"] = (sats as u64).into();
        }
        Ok(result)
    }
}

impl crate::State {
    /// Everyone with a public escrow service, and the price in it.
    fn escrow_services(
        &self,
        at: u64,
    ) -> Result<std::collections::BTreeMap<String, serde_json::Value>> {
        let mut services = self.store.listings(&self.owner.to_hex(), at)?;
        services.retain(|listing| {
            listing.status == "active"
                && listing.side == "offer"
                && listing.expires_at.is_none_or(|end| end > at)
                && listing.tags.iter().any(|tag| tag == "escrow-provider")
        });
        services.sort_by_key(|listing| listing.created_at);
        Ok(services
            .into_iter()
            .map(|service| {
                let asks =
                    serde_json::json!({"price": service.price, "currency": service.currency});
                (service.author, asks)
            })
            .collect())
    }
}

impl crate::Market {
    /// The price in a provider's public service. It is not part of the protected payment.
    pub fn escrow_price(&self, provider: &str) -> Result<String> {
        let Ok(key) = nostr::PublicKey::from_hex(provider) else {
            return Ok("null".into());
        };
        if key.to_hex() != provider {
            return Ok("null".into());
        }
        let state = self.state.lock().unwrap();
        let at = listing::now();
        let mut services = state
            .store
            .listings_for_author(&state.owner.to_hex(), provider, at)?;
        services.retain(|listing| {
            listing.status == "active"
                && listing.side == "offer"
                && listing.expires_at.is_none_or(|end| end > at)
                && listing.tags.iter().any(|tag| tag == "escrow-provider")
        });
        services.sort_by_key(|listing| listing.created_at);
        Ok(services.into_iter().last().map_or_else(
            || "null".into(),
            |service| {
                serde_json::json!({"price": service.price, "currency": service.currency})
                    .to_string()
            },
        ))
    }
    pub(crate) fn discover_escrow_providers(&self) -> Result<()> {
        use nostr::{Filter, Kind};
        let relays = {
            let s = self.state.lock().unwrap();
            ensure!(
                s.settings.escrow_ui && !s.demo,
                "Enable escrow in Settings to find providers"
            );
            ensure!(
                !s.settings.relays.is_empty(),
                "Connect to look for public escrow services"
            );
            s.settings.relays.clone()
        };
        let runtime = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("Market is closed")?
            .handle()
            .clone();
        // Only public service ads and the profiles advertising them go into relay filters.
        let events = runtime.block_on(query_public(
            relays.clone(),
            vec![
                Filter::new()
                    .kind(Kind::Custom(listing::LISTING_KIND))
                    .hashtag("escrow-provider")
                    .limit(48),
            ],
            48,
        ))?;
        let at = listing::now();
        let mut authors = std::collections::BTreeSet::new();
        let mut prepared = Vec::new();
        for e in events {
            if e.kind.as_u16() != listing::LISTING_KIND
                || !e
                    .tags
                    .iter()
                    .any(|t| matches!(t.as_slice(),[k,v,..] if k=="t" && v=="escrow-provider"))
            {
                continue;
            }
            if let Ok(parsed) = crate::store::PreparedListing::parse(&e, at) {
                authors.insert(e.pubkey);
                prepared.push(parsed);
            }
        }
        {
            let mut s = self.state.lock().unwrap();
            ensure!(
                s.settings.escrow_ui && s.settings.relays == relays,
                "Provider search settings changed"
            );
            if !prepared.is_empty() && s.store.ingest_batch(prepared).unwrap_or(0) > 0 {
                s.note_listings_changed();
            }
        }
        if !authors.is_empty() {
            // Profile names are optional. Verified ads remain usable by address when names are unavailable.
            let profiles = runtime.block_on(query_public(
                relays.clone(),
                vec![
                    Filter::new()
                        .kind(Kind::Metadata)
                        .authors(authors.iter().copied())
                        .limit(48),
                ],
                48,
            ));
            let mut s = self.state.lock().unwrap();
            ensure!(
                s.settings.escrow_ui && s.settings.relays == relays,
                "Provider search settings changed"
            );
            for e in profiles
                .into_iter()
                .flatten()
                .filter(|e| e.kind == Kind::Metadata && authors.contains(&e.pubkey))
            {
                if s.profiles.ingest_public(e).unwrap_or(false) {
                    s.revision += 1;
                }
            }
        }
        Ok(())
    }

    /// Navigation uses the verified local copy. Consent and funding check the
    /// public listing separately, without revealing a private trade or its participants.
    pub fn trade_listing(&self, id: &str, refresh: bool) -> Result<String> {
        let relays = {
            let mut state = self.state.lock().unwrap();
            if !refresh {
                let event = state
                    .store
                    .event(id)
                    .context("Open the listing and retry")?;
                let at = listing::now();
                let mut result = state.trade_listing_json(&event, at)?;
                if state.settings.escrow_ui && !state.demo {
                    state.profiles.refresh_public_cache();
                    let owner = state.owner;
                    let services = state.escrow_services(at)?;
                    let advertised = services.keys().cloned().collect();
                    let mut candidates =
                        state
                            .profiles
                            .escrow_candidates(owner, event.pubkey, advertised);
                    for candidate in &mut candidates {
                        if let Some(asks) = candidate["id"].as_str().and_then(|id| services.get(id))
                        {
                            candidate["asks"] = asks.clone();
                        }
                    }
                    result["escrow_candidates"] = candidates.into();
                }
                return Ok(serde_json::to_string(&result)?);
            }
            ensure!(
                !state.demo && !state.settings.relays.is_empty(),
                "Connect to check the current listing"
            );
            state.settings.relays.clone()
        };
        let handle = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("Market is closed")?
            .handle()
            .clone();
        let events = handle.block_on(fetch_trade_listing(relays, id))?;
        let at = listing::now();
        let prepared: Vec<_> = events
            .into_iter()
            .filter_map(|event| {
                crate::store::PreparedListing::parse(&event, at)
                    .ok()
                    .filter(|parsed| parsed.listing.id == id)
            })
            .collect();
        ensure!(
            !prepared.is_empty(),
            "No relay could confirm this listing. Reconnect and retry."
        );
        let mut state = self.state.lock().unwrap();
        if state.store.ingest_batch(prepared)? > 0 {
            state.note_listings_changed();
        }
        let current = state.store.event(id)?;
        Ok(state.trade_listing_json(&current, at)?.to_string())
    }
    /// Resolve only the private agreement explicitly selected by the caller.
    pub fn escrow_proposal(&self, peer: &str, proposal: EventId) -> Result<Proposal> {
        let s = self.state.lock().unwrap();
        let p = s
            .messaging
            .as_ref()
            .context("Private messaging unavailable")?
            .agreed_escrow(peer, proposal)
            .map_err(anyhow::Error::msg)?;
        Ok(p.clone())
    }
    /// Resolve only the private agreement explicitly selected by the caller.
    pub fn escrow_terms(&self, peer: &str, proposal: EventId) -> Result<Terms> {
        Ok(self.escrow_proposal(peer, proposal)?.terms)
    }
    pub fn check_escrow_funding(
        &self,
        peer: &str,
        proposal: EventId,
        encoded: &str,
    ) -> Result<FundingCheck> {
        let agreed = self.escrow_proposal(peer, proposal)?;
        let handle = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("Market is closed")?
            .handle()
            .clone();
        handle.block_on(
            agreed
                .terms
                .check_funding(agreed.trade_id.to_bytes(), encoded),
        )
    }
}

pub fn authorize_provider_key(
    profile_secret: &str,
    spending_key: &str,
    trade_id: &str,
) -> Result<Provider> {
    let profile = nostr::Keys::parse(profile_secret).context("Invalid profile key")?;
    let trade = parse_trade_id(trade_id)?;
    Ok(Provider::authorize(&profile, trade, spending_key.parse()?))
}

#[cfg(test)]
mod default_provider_tests {
    use super::read_provider;

    #[test]
    fn a_configured_provider_is_suggested_with_its_notice() {
        let source = include_str!("../data/escrow-default-provider.js");
        let key = nostr::Keys::generate().public_key().to_hex();
        let provider = read_provider(source, Some(key.clone())).expect("suggested provider");
        assert_eq!(provider.profile, key);
        assert!(!provider.name.is_empty() && !provider.notice.is_empty());
        assert!(read_provider(source, Some("not a key".into())).is_none());
        assert!(read_provider(source, Some(String::new())).is_none());
    }
}
