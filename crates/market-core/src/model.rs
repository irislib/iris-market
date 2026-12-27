use serde::{Deserialize, Serialize};
use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    sync::{Arc, Mutex},
};

/// Query-local text evidence shared across clones of a verified listing. Scores
/// from a model are never cached here. Changed text/query invalidates both slots.
#[derive(Debug, Clone, Default)]
pub struct SearchTextCache(Arc<Mutex<SearchTextEvidence>>);
#[derive(Debug, Default)]
struct SearchTextEvidence {
    key: Option<(u64, String)>,
    direct: Option<bool>,
    lexical: Option<f64>,
    literal: Option<bool>,
}
impl SearchTextCache {
    fn evidence(
        &self,
        listing: &Listing,
        query: &str,
    ) -> std::sync::MutexGuard<'_, SearchTextEvidence> {
        let mut hash = DefaultHasher::new();
        (
            &listing.title,
            &listing.description,
            &listing.category,
            &listing.tags,
            &listing.location,
            &listing.specs,
        )
            .hash(&mut hash);
        let text_hash = hash.finish();
        let mut cache = self.0.lock().unwrap();
        let hit = matches!(&cache.key, Some((h, q)) if *h == text_hash && q.as_str() == query);
        if !hit {
            *cache = SearchTextEvidence {
                key: Some((text_hash, query.to_owned())),
                ..Default::default()
            };
        }
        cache
    }
    pub(crate) fn direct(
        &self,
        listing: &Listing,
        query: &str,
        compute: impl FnOnce() -> bool,
    ) -> bool {
        *self
            .evidence(listing, query)
            .direct
            .get_or_insert_with(compute)
    }
    pub(crate) fn literal(
        &self,
        listing: &Listing,
        query: &str,
        compute: impl FnOnce() -> bool,
    ) -> bool {
        *self
            .evidence(listing, query)
            .literal
            .get_or_insert_with(compute)
    }
    pub(crate) fn lexical(
        &self,
        listing: &Listing,
        query: &str,
        compute: impl FnOnce() -> f64,
    ) -> f64 {
        *self
            .evidence(listing, query)
            .lexical
            .get_or_insert_with(compute)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Draft {
    pub title: String,
    pub description: String,
    pub side: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow: Option<crate::escrow::Offer>,
    #[serde(default)]
    pub price: String,
    #[serde(default = "eur")]
    pub currency: String,
    /// What delivery costs, in the listing currency. "0" is free; empty is agreed with the buyer.
    #[serde(
        default,
        alias = "deliveryCost",
        skip_serializing_if = "String::is_empty"
    )]
    pub delivery_cost: String,
    #[serde(default)]
    pub location: String,
    /// A point chosen on the map as `[longitude, latitude]`; published as district-level geohash cells.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinates: Option<[f64; 2]>,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(
        default,
        alias = "serviceAreas",
        skip_serializing_if = "Option::is_none"
    )]
    pub service_areas: Option<crate::service_area::ServiceAreas>,
    #[serde(default)]
    pub image_url: Option<String>,
    /// More photos, shown after `image_url`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub photos: Vec<String>,
    #[serde(default)]
    pub expires_at: Option<u64>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ListingChange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Empty means that the price is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price: Option<String>,
    /// Of the price and of the delivery cost.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,
    /// "0" is free; empty is agreed with the buyer.
    #[serde(
        default,
        alias = "deliveryCost",
        skip_serializing_if = "Option::is_none"
    )]
    pub delivery_cost: Option<String>,
    /// Adds protected payment to a listing that never offered it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub protect: bool,
}
fn eur() -> String {
    "EUR".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Relevance {
    pub show: bool,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    /// A failed review is not a negative decision and never has a score.
    #[serde(default)]
    pub unavailable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Listing {
    #[serde(skip)]
    pub search_text_cache: SearchTextCache,
    #[serde(skip)]
    pub(crate) normalized_title: Option<(Arc<str>, Arc<str>)>,
    #[serde(default)]
    pub event_id: String,
    pub id: String,
    pub author: String,
    pub title: String,
    pub description: String,
    pub side: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow: Option<crate::escrow::Offer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_order: Option<crate::bitcoin_order::Quote>,
    pub price: String,
    pub currency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_price: Option<crate::rates::DisplayPrice>,
    /// What the seller charges to bring it. Nothing means they agree on it with the buyer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_cost: Option<crate::delivery_cost::DeliveryCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_delivery: Option<crate::rates::DisplayPrice>,
    pub location: String,
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_areas: Option<crate::service_area::ServiceAreas>,
    pub image_url: Option<String>,
    /// More photos, shown after `image_url`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub photos: Vec<String>,
    pub created_at: u64,
    pub expires_at: Option<u64>,
    pub status: String,
    pub saved: bool,
    pub mine: bool,
    pub delivery: String,
    pub relevance: Option<Relevance>,
    /// Query-local inclusion evidence; never a model score or signed event field.
    #[serde(default)]
    pub direct_match: bool,
    #[serde(default)]
    pub coordinates: Option<[f64; 2]>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_variable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variation_of: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub specs: Vec<crate::variations::ListingSpec>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl Listing {
    pub(crate) fn visible_at(&self, at: u64) -> bool {
        self.status == "active" && self.expires_at.is_none_or(|expires| expires > at)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AiSettings {
    pub enabled: bool,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub interests: String,
    pub curate_feed: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomeRanking {
    pub graph_weight: f64,
    pub relevance_weight: f64,
    pub repeat_title_penalty: f64,
    pub author_repeat_decay: f64,
    pub author_repeat_steps: usize,
    pub personal_weight: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomePersonalSignalMap {
    pub order: f64,
    pub basket: f64,
    pub enquiry: f64,
    pub save: f64,
    pub open: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomePersonalDefaults {
    pub version: u32,
    pub intercept: f64,
    pub weights: Vec<f64>,
    pub means: Vec<f64>,
    pub stds: Vec<f64>,
    pub min_signals_for_prior: usize,
    pub min_weight_for_prior: f64,
    pub min_train_positives: usize,
    pub min_train_negatives: usize,
    pub ridge_lambda: f64,
    pub half_life_days: f64,
    pub keyword_half_life_days: f64,
    pub search_half_life_days: f64,
    pub revisit_discount: f64,
    pub signal_weights: HomePersonalSignalMap,
    pub signal_targets: HomePersonalSignalMap,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomeDefaults {
    prompt: String,
    previous_prompt: String,
    pub ranking: HomeRanking,
    pub personal: HomePersonalDefaults,
}
pub(crate) fn home_defaults() -> &'static HomeDefaults {
    static DEFAULTS: std::sync::LazyLock<HomeDefaults> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("../data/home-feed.json"))
            .expect("valid home preferences")
    });
    &DEFAULTS
}
pub fn default_home_feed_prompt() -> String {
    home_defaults().prompt.clone()
}
impl AiSettings {
    pub fn home_feed_prompt(&self) -> String {
        if self.interests.trim().is_empty()
            || self.interests.trim() == home_defaults().previous_prompt
        {
            default_home_feed_prompt()
        } else {
            self.interests.trim().to_owned()
        }
    }
}
impl Default for AiSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: "compatible".into(),
            base_url: "https://api.openai.com/v1".into(),
            model: String::new(),
            interests: default_home_feed_prompt(),
            curate_feed: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ImageProxySettings {
    pub enabled: bool,
    pub url: String,
}
impl Default for ImageProxySettings {
    fn default() -> Self {
        Self {
            enabled: true,
            url: crate::image_proxy::DEFAULT_URL.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub relays: Vec<String>,
    pub ai: AiSettings,
    pub image_proxy: ImageProxySettings,
    #[serde(default = "eur")]
    pub currency: String,
    // Missing in an existing saved record means preserve that user's choice.
    #[serde(default = "currency_already_initialized")]
    pub currency_initialized: bool,
    #[serde(default = "receipts_enabled")]
    pub send_delivery_receipts: bool,
    #[serde(default = "receipts_enabled")]
    pub send_read_receipts: bool,
    #[serde(default = "personalize_home_default")]
    pub personalize_home: bool,
    pub escrow_ui: bool,
    /// Protected payment was switched off by this person, which outlasts a suggested provider.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub escrow_off: bool,
}
impl Settings {
    /// Protected payment is on by default once a provider is suggested.
    pub(crate) fn with_default_escrow(mut self, suggested: bool) -> Self {
        self.escrow_ui |= suggested && !self.escrow_off;
        self
    }
}
fn currency_already_initialized() -> bool {
    true
}
fn receipts_enabled() -> bool {
    true
}
fn personalize_home_default() -> bool {
    true
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            relays: vec![
                "wss://temp.iris.to".into(),
                "wss://vault.iris.to".into(),
                "wss://relay.damus.io".into(),
                "wss://relay.snort.social".into(),
                "wss://relay.primal.net".into(),
                "wss://nos.lol".into(),
            ],
            ai: AiSettings::default(),
            image_proxy: ImageProxySettings::default(),
            currency: "USD".into(),
            currency_initialized: false,
            send_delivery_receipts: true,
            send_read_receipts: true,
            personalize_home: true,
            escrow_ui: false,
            escrow_off: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<crate::conversation_context::MessageContext>,
    pub id: String,
    /// What was written, without the addresses of `files`.
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<crate::private_files::PrivateFile>,
    pub mine: bool,
    pub created_at: u64,
    #[serde(default)]
    pub created_at_ms: u64,
    pub delivery: String,
    /// Someone else's message this profile has not opened yet, on any of its devices.
    #[serde(default)]
    pub unread: bool,
    /// Written by an order as it moves along, not typed by a person.
    #[serde(default)]
    pub update: bool,
    #[serde(default)]
    pub reactions: Vec<crate::messaging::Reaction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow: Option<crate::escrow::AgreementMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cashu: Option<crate::messaging::CashuPayment>,
    /// The seller of a cancelled order sends its money back with this.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refund: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Conversation {
    pub timer_seconds: Option<u64>,
    pub id: String,
    pub name: String,
    pub messages: Vec<Message>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PersonalHomeSummary {
    pub stage: String,
    pub engaged: usize,
    pub purchases: usize,
    pub categories: usize,
    pub train_ms: f64,
    pub has_data: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Snapshot {
    /// The escrow provider suggested at checkout, once one is configured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub escrow_default: Option<&'static crate::escrow::DefaultProvider>,
    /// Addresses and couriers from this person's own orders, to choose again.
    pub used: crate::orders::Used,
    /// Populated only in the response to an explicit request to show a handoff.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_pass: Option<String>,
    /// The listing that was just posted, only in the response to posting it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published: Option<Box<Listing>>,
    pub chat_retention: crate::messaging::Retention,
    pub private_matching: Option<serde_json::Value>,
    pub search_discovery: crate::search_discovery::Status,
    pub search_generation: u64,
    pub search_plan_tags: Vec<String>,
    pub related_search_terms: Vec<String>,
    pub show_all_results: bool,
    pub network_only: bool,
    pub search_plan_pending: bool,
    pub exchange_rates: crate::rates::RateSnapshot,
    pub sats_display_price: Option<crate::rates::DisplayPrice>,
    pub supported_currencies: Vec<String>,
    pub local_curation: Option<crate::local_ai::Batch>,
    pub public_key: String,
    pub can_sign: bool,
    pub ai_configured: bool,
    pub profile_name_required: bool,
    pub messaging_ready: bool,
    /// This profile is used on other devices too, which keep their own earlier orders.
    pub other_devices: bool,
    /// Whether this person's other devices have, or lack, earlier orders and messages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_history: Option<crate::messaging::DeviceHistory>,
    /// The optional copy of orders and messages on our server. Only for a profile with twelve words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_copy: Option<crate::server_copy::ServerCopy>,
    pub needs_chat_device_approval: bool,
    pub approving_chat_device: bool,
    pub live_location_supported: bool,
    pub demo: bool,
    pub status: String,
    pub error: Option<String>,
    pub ai_message: Option<String>,
    pub ai_test_result: Option<crate::ai::TestResult>,
    pub query: String,
    pub side: String,
    pub ai_search: bool,
    pub sort: String,
    pub people: std::collections::BTreeMap<String, crate::profiles::Person>,
    pub revision: u64,
    /// Lists keep the places of cards already shown. A new number means the person asked for a fresh list: put it in order again.
    pub feed_order: u64,
    pub listings: Vec<Listing>,
    pub saved_count: usize,
    pub trade_steps: Vec<serde_json::Value>,
    pub saved_listings: Vec<Listing>,
    /// This device's basket, one group per seller; each group becomes one order request.
    pub basket: Vec<BasketGroup>,
    /// Listings somebody has open or in the basket that nobody can order any more.
    pub gone: Vec<GoneListing>,
    /// Listings somebody has open that the current filters keep out of `listings`.
    pub opened: Vec<Listing>,
    pub settings: Settings,
    pub conversations: Vec<Conversation>,
    pub orders: Vec<crate::orders::OrderView>,
    pub invite: Option<String>,
    /// QR modules for the invitation, so every client can show it in person.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite_qr: Option<Vec<Vec<bool>>>,
    pub profile: Option<crate::profiles::Profile>,
    pub profile_listings: Option<crate::profile_listings::Page>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listing_variations: Option<crate::variations::ListingVariations>,
    pub graph_context_loaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_home: Option<PersonalHomeSummary>,
}

/// A listing its seller closed, or whose time ran out, while this person was still interested in it.
#[derive(Debug, Clone, Serialize)]
pub struct GoneListing {
    pub id: String,
    pub title: String,
    pub in_basket: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct BasketLine {
    pub listing: Listing,
    pub quantity: u16,
    /// Unit price times count, converted when a rate is known.
    pub total: Option<crate::rates::DisplayPrice>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BasketGroup {
    pub seller: String,
    pub items: Vec<BasketLine>,
    /// The sum when every item has a numeric price in one currency.
    pub total: Option<crate::rates::DisplayPrice>,
    /// What the seller charges to bring all of it, when they have named that.
    pub delivery_cost: Option<crate::delivery_cost::DeliveryCost>,
    pub display_delivery: Option<crate::rates::DisplayPrice>,
    /// The sum with delivery.
    pub delivered_total: Option<crate::rates::DisplayPrice>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Command {
    ApproveChatDevice,
    /// Sends another of this person's devices what came before it joined, or does not.
    ShareHistory {
        device: String,
        share: bool,
    },
    /// Keeps a locked copy of orders and messages on our server, or deletes it.
    SetServerCopy {
        on: bool,
    },
    /// Finds the copies of the person's other devices.
    /// This device keeps no copy of its own, and need not ask again.
    DeclineServerCopy,
    LookForCopies,
    RemoveServerCopy {
        entry: String,
    },
    PrivateMatch {
        action: crate::messaging::private_matches::Action,
    },
    SetFilter {
        query: String,
        side: String,
        #[serde(default)]
        ai_search: bool,
        #[serde(default)]
        show_all_results: Option<bool>,
        network_only: Option<bool>,
        /// The person chose `network_only` themselves, so the next start keeps it.
        #[serde(default)]
        remember_network: bool,
    },
    SetSort {
        sort: String,
    },
    Save {
        id: String,
    },
    RecordListingView {
        id: String,
        #[serde(default)]
        dwell_ms: Option<u64>,
    },
    ResetPersonalization,
    AddToBasket {
        id: String,
    },
    SetBasketQuantity {
        id: String,
        quantity: u16,
    },
    RequestBasketOrder {
        #[serde(default)]
        fulfillment: Option<crate::orders::Fulfillment>,
        /// Where the seller brings the order; shared only with them.
        #[serde(default)]
        deliver_to: Option<crate::orders::DeliveryPlace>,
        seller: String,
        #[serde(default)]
        note: String,
    },
    OpenCollection {
        author: String,
        identifier: Option<String>,
    },
    SaveCollection {
        identifier: Option<String>,
        previous_event_id: Option<String>,
        title: String,
        listing_ids: Vec<String>,
    },
    Publish {
        draft: Draft,
    },
    Close {
        id: String,
    },
    /// Changes the words and prices of an own listing. What is left out stays as it is.
    Edit {
        id: String,
        #[serde(flatten)]
        change: ListingChange,
    },
    Refresh,
    DiscoverEscrowProviders,
    LoadProfile {
        author: String,
    },
    LoadContext,
    LoadProfileFollowers {
        author: String,
    },
    CancelProfileFollowers {
        author: String,
    },
    UpdateProfile {
        name: String,
    },
    LoadMoreProfileListings {
        author: String,
    },
    CloseProfile {
        author: String,
    },
    LoadVariations {
        id: String,
    },
    CloseVariations {
        #[serde(default)]
        id: Option<String>,
    },
    SetSettings {
        settings: Settings,
    },
    InitializeCurrency {
        currency: String,
    },
    BeginLocalCuration,
    ContinueSearch,
    SetMapArea {
        cells: Vec<String>,
    },
    CancelSearch,
    ApplySearchPlan {
        generation: u64,
        terms: Vec<String>,
    },
    ApplyLocalCuration {
        id: String,
        decisions: Vec<crate::local_ai::Decision>,
        #[serde(default)]
        partial: bool,
    },
    CancelLocalCuration {
        id: String,
    },
    Curate {
        #[serde(default)]
        api_key: String,
    },
    CheckAi {
        #[serde(default)]
        api_key: String,
        #[serde(default)]
        test: Option<crate::ai::TestInput>,
        #[serde(default)]
        expected: Option<crate::ai::TestProvider>,
        #[serde(default)]
        token: Option<String>,
        #[serde(default)]
        clear: bool,
    },
    Contact {
        author: String,
        #[serde(default)]
        listing_id: Option<String>,
    },
    CreateInvite,
    AcceptInvite {
        invite: String,
    },
    ToggleReaction {
        peer_id: String,
        message_id: String,
        emoji: String,
    },
    MarkMessagesRead {
        message_ids: Vec<String>,
    },
    SetPushEnabled {
        enabled: bool,
    },
    MarkNotificationsPresented {
        event_ids: Vec<String>,
    },
    SetChatRetention {
        policy: crate::messaging::Retention,
    },
    SetChatTimer {
        peer_id: String,
        seconds: Option<u32>,
    },
    SendMessage {
        peer_id: String,
        text: String,
        #[serde(default)]
        context: Option<crate::conversation_context::MessageContext>,
    },
    SetFriendPostPolicy {
        policy: crate::messaging::friend_posts::Policy,
    },
    RequestFriendPost {
        helper: nostr::PublicKey,
        request: crate::messaging::friend_posts::Request,
    },
    AcceptFriendPost {
        id: String,
        #[serde(default)]
        vouches: std::collections::BTreeSet<crate::messaging::friend_posts::Vouch>,
    },
    DeclineFriendPost {
        id: String,
    },
    SendTradeStep {
        peers: std::collections::BTreeSet<nostr::PublicKey>,
        operation_id: nostr::EventId,
        step: serde_json::Value,
    },
    ProposeEscrow {
        listing_id: String,
        trade_id: nostr::EventId,
        terms: crate::escrow::Terms,
    },
    AcceptEscrow {
        peer_id: String,
        proposal_id: nostr::EventId,
    },
    RateEscrowProvider {
        peer_id: String,
        proposal_id: nostr::EventId,
        rating: u8,
        #[serde(default)]
        body: String,
    },
    RequestOrder {
        #[serde(default)]
        fulfillment: Option<crate::orders::Fulfillment>,
        /// Where the seller brings the order; shared only with them.
        #[serde(default)]
        deliver_to: Option<crate::orders::DeliveryPlace>,
        #[serde(default)]
        consume_basket: bool,
        listing_id: String,
        #[serde(default = "one")]
        quantity: u16,
        #[serde(default)]
        note: String,
        #[serde(default)]
        delivery_request: Option<crate::orders::DeliveryRequest>,
        #[serde(default)]
        escrow_trade_id: Option<String>,
        #[serde(default)]
        escrow_provider: Option<String>,
    },
    ShowOrderHandoff {
        order_id: String,
        kind: crate::orders::HandoffKind,
    },
    AcknowledgeOrderPickup {
        order_id: String,
    },
    ConfirmOrderPickup {
        order_id: String,
    },
    ShowPickupReceipt {
        order_id: String,
        #[serde(default)]
        reference: Option<String>,
    },
    VerifyPickupReceipt {
        order_id: String,
        receipt: String,
    },
    VerifyOrderHandoff {
        order_id: String,
        kind: crate::orders::HandoffKind,
        pass: String,
    },
    RequestDelivery {
        #[serde(default)]
        pickup: Option<crate::orders::DeliveryPlace>,
        source_order_id: String,
        listing_id: String,
        destination: crate::orders::DeliveryPlace,
        /// What the courier carries. Only they see it.
        #[serde(default)]
        note: String,
    },
    SendOrderPaymentToken {
        order_id: String,
        token: String,
    },
    /// The wallet is about to make a payment for an order. Sending its code ends it.
    PaymentStarted {
        order_id: String,
        /// The name the wallet knows it by.
        request_id: String,
    },
    /// It is not on its way any more. `over` when nothing of it is left to finish or to bring back.
    PaymentStopped {
        request_id: String,
        #[serde(default)]
        over: bool,
    },
    /// Whether the codes this person sent in an open chat were collected.
    CheckSent {
        peer: String,
    },
    /// Asks where the money is, in case the buyer took it back or it was collected elsewhere.
    CheckMoney {
        order_id: String,
    },
    /// The wallet begins to collect a payment code from a message, or to take it back.
    CollectingMoney {
        token: String,
    },
    /// What the wallet found out about a payment code from a message.
    FoundMoney {
        token: String,
        found: crate::messaging::MoneyFound,
        /// How much of it reached the wallet, after fees.
        #[serde(default)]
        came: Option<u64>,
        /// The order it was collected for.
        #[serde(default)]
        order_id: Option<String>,
    },
    UpdateOrder {
        order_id: String,
        patch: serde_json::Value,
    },
    ArchiveOrder {
        order_id: String,
        archived: bool,
    },
}
fn one() -> u16 {
    1
}

#[cfg(test)]
mod marketplace_feature_flags {
    use super::Settings;

    #[test]
    fn escrow_defaults_to_off_and_opt_in_persists() {
        let mut settings: Settings = serde_json::from_str("{}").unwrap();
        assert!(!settings.escrow_ui);
        settings.escrow_ui = true;
        let restored: Settings =
            serde_json::from_value(serde_json::to_value(settings).unwrap()).unwrap();
        assert!(restored.escrow_ui);
        // A suggested provider turns it on, unless this person switched it off.
        let fresh = || serde_json::from_str::<Settings>(r#"{"escrow_ui":false}"#).unwrap();
        assert!(fresh().with_default_escrow(true).escrow_ui);
        assert!(!fresh().with_default_escrow(false).escrow_ui);
        let mut off = fresh();
        off.escrow_off = true;
        assert!(!off.with_default_escrow(true).escrow_ui);
    }

    #[test]
    fn packaged_data_matches_workspace_sources() {
        let crate_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        for (packaged, shared) in [
            ("data/home-feed.json", "../../shared/home-feed.json"),
            (
                "data/escrow-default-provider.js",
                "../../shared/escrow/default-provider.js",
            ),
            (
                "data/order-next-step.json",
                "../../shared/order-next-step/steps.json",
            ),
            ("data/mints.json", "../../shared/mints.json"),
            ("data/media-servers.json", "../../shared/media-servers.json"),
            (
                "data/social-graph.bin",
                "../../web/src/data/social-graph.bin",
            ),
        ] {
            let shared_path = crate_dir.join(shared);
            if shared_path.is_file() {
                assert_eq!(
                    std::fs::read(crate_dir.join(packaged)).unwrap(),
                    std::fs::read(&shared_path).unwrap(),
                    "{packaged} drifted from {shared}",
                );
            }
        }
    }
}
