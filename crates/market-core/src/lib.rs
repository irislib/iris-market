pub mod ai;
mod bitcoin_order;
pub mod collections;
pub mod conversation_context;
pub mod delivery_cost;
pub mod escrow;
mod feed_history;
pub mod geo;
pub mod home_linear;
pub mod identity;
pub mod image_proxy;
pub mod listing;
pub mod literal_search;
pub mod live_delivery;
pub mod local_ai;
mod merchant_notice;
pub mod messaging;
pub mod mints;
pub mod mobile_push;
pub mod model;
pub mod network;
pub mod order_next_step;
pub mod orders;
pub mod places;
pub mod private_files;
pub mod profile_listings;
mod profile_names;
pub mod profiles;
pub mod public_cache;
mod public_reconcile;
pub mod ranking;
pub mod rates;
pub mod recovery;
pub mod remote_signer;
pub mod reviews;
mod search_discovery;
mod search_plan;
pub mod server_copy;
pub mod service_area;
pub mod store;
pub mod uploads;
pub mod variations;
#[cfg(feature = "cashu-wallet")]
pub mod wallet;

use anyhow::{Context, Result, bail, ensure};
use model::*;
use nostr::{Keys, SecretKey};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::{runtime::Runtime, sync::Notify};

/// So long a message with a payment code waits for the word whether the code was used.
const CODE_CHECK: std::time::Duration = std::time::Duration::from_secs(5);

struct CachedSnapshot {
    revision: u64,
    public_cache_revision: u64,
    valid_until: u64,
    json: String,
}

pub(crate) struct State {
    store: store::Store,
    owner: nostr::PublicKey,
    owner_keys: Option<Keys>,
    remote_signer: Option<(remote_signer::RemoteSigner, remote_signer::Approval)>,
    settings: Settings,
    rates: rates::RateBook,
    ai_configured: bool,
    approving_chat_device: bool,
    profile_name_required: bool,
    demo: bool,
    query: String,
    side: String,
    ai_search: bool,
    sort: String,
    status: String,
    error: Option<String>,
    ai_message: Option<String>,
    ai_test_result: Option<ai::TestResult>,
    ai_test_token: Option<String>,
    ai_check: u64,
    revision: u64,
    listings_generation: u64,
    rates_notify: Arc<Notify>,
    proxy_signer: image_proxy::ProxySigner,
    cached_snapshot: Option<CachedSnapshot>,
    messaging: Option<messaging::Messaging>,
    server_copy: Option<server_copy::Copier>,
    invite: Option<String>,
    profiles: profiles::Profiles,
    public_cache: Option<public_cache::PublicEventCache>,
    profile: Option<profiles::Profile>,
    profile_request: u64,
    followers_request: u64,
    followers_cancel: Option<Arc<Notify>>,
    local_curation: Option<local_ai::Pending>,
    remote_ai_cancel: Option<Arc<Notify>>,
    remote_ai_is_check: bool,
    buying_request: u64,
    /// Counts requests for a fresh list; `feed_order` also counts the answers that brought something.
    feed_request: u64,
    feed_order: u64,
    browse_limit: usize,
    map_cells: Vec<String>,
    search_request: u64,
    search_terms: Vec<String>,
    show_all_results: bool,
    network_only: bool,
    search_plan_applied: bool,
    search_plan_locked: bool,
    search_discovery: search_discovery::Discovery,
    profile_listings: Option<profile_listings::Feed>,
    just_published: Option<String>,
    variations: Option<variations::Session>,
    fetched_variation_groups: VecDeque<String>,
    home_linear: home_linear::HomeLinearTracker,
    /// The listings opened last, so an open page hears when one closes.
    opened: VecDeque<String>,
}
impl State {
    /// Runs a messaging change. A device approved by it says at once how others can write to it:
    /// a restored profile opens before its approval arrives.
    fn with_registration<T>(
        &mut self,
        change: impl FnOnce(&mut messaging::Messaging) -> messaging::MessagingResult<T>,
    ) -> messaging::MessagingResult<T> {
        let chat = self
            .messaging
            .as_mut()
            .ok_or_else(|| "Private chat unavailable".to_string())?;
        let registered = chat.is_registered();
        let done = change(chat)?;
        if !registered && let Some(contact) = chat.registered_contact_event()? {
            self.store
                .queue_event(&contact)
                .map_err(|error| error.to_string())?;
        }
        Ok(done)
    }
    /// Takes in a private event, and says whether it changed anything.
    pub(crate) fn receive_private(&mut self, event: &nostr::Event) -> bool {
        self.with_registration(|chat| chat.receive(event)).is_ok()
    }

    fn home_linear_scope(&self) -> String {
        if self.demo {
            "preview".into()
        } else {
            self.owner.to_hex()
        }
    }
    fn persist_home_linear(&self) {
        let scope = self.home_linear_scope();
        let json = self.home_linear.to_json();
        let _ = self.store.save_home_linear_json(&scope, json.as_deref());
    }
    fn record_home_signal(
        &mut self,
        listing: &Listing,
        kind: home_linear::MarketSignalKind,
        dwell_ms: Option<u64>,
        now: u64,
    ) {
        if self.settings.personalize_home && self.home_linear.record(listing, kind, dwell_ms, now) {
            self.persist_home_linear();
        }
    }
    fn can_discover_search(&self) -> bool {
        // Preview has no network worker; an empty relay list is local-only.
        !self.demo && !self.query.trim().is_empty() && !self.settings.relays.is_empty()
    }
    fn reset_search_plan(&mut self) {
        self.search_terms.clear();
        self.search_plan_applied = false;
        self.search_plan_locked = false;
    }
    fn cancel_remote_ai(&mut self) {
        self.remote_ai_is_check = false;
        if let Some(cancel) = self.remote_ai_cancel.take() {
            // Retain a permit if invalidation happens before select starts.
            cancel.notify_one();
        }
    }
    fn remote_ai_current(&self, cancel: &Arc<Notify>) -> bool {
        self.remote_ai_cancel
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, cancel))
    }
    fn home_curation(&self) -> bool {
        self.settings.ai.enabled
            && !self.show_all_results
            && self.settings.ai.provider != "compact"
            && self.settings.ai.curate_feed
            && self.query.trim().is_empty()
    }
    fn curation_prompt(&self) -> Option<String> {
        if !self.settings.ai.enabled {
            return None;
        }
        if self.ai_search && !self.query.trim().is_empty() {
            return Some(self.query.clone());
        }
        self.home_curation()
            .then(|| self.settings.ai.home_feed_prompt())
    }
    /// An open page keeps showing what its listing says, also when it closes or the filters hide it.
    fn note_opened(&mut self, id: &str) {
        self.opened.retain(|opened| opened != id);
        self.opened.push_front(id.to_owned());
        self.opened.truncate(8);
    }
    pub(crate) fn note_listings_changed(&mut self) {
        self.revision += 1;
        self.listings_generation = self.listings_generation.wrapping_add(1);
        self.rates_notify.notify_one();
    }
    pub(crate) fn set_status(&mut self, status: &str) {
        if self.status != status {
            self.status.clear();
            self.status.push_str(status);
            self.revision += 1;
        }
    }
    fn snapshot(&mut self) -> Result<Snapshot> {
        Ok(self.build_snapshot(listing::now())?.0)
    }
    pub(crate) fn filtered_listings(&mut self, now: u64) -> Result<Vec<Listing>> {
        self.profiles.refresh_public_cache();
        let owner_hex = self.owner.to_hex();
        let mut listings = self.store.listings(&owner_hex, now)?;
        let mut home_linear_changed = false;
        if self.sort == "suggested"
            && self.settings.personalize_home
            && self.query.trim().is_empty()
            && !self.demo
        {
            let orders = self
                .messaging
                .as_ref()
                .map(messaging::Messaging::orders)
                .unwrap_or_default();
            home_linear_changed = self.home_linear.ingest_orders(&orders, &listings, now);
        }
        self.filter_and_rank_listings(&mut listings, now, home_linear_changed);
        Ok(listings)
    }
    fn filter_and_rank_listings(
        &mut self,
        listings: &mut Vec<Listing>,
        now: u64,
        home_linear_changed: bool,
    ) {
        let query = self.query.to_lowercase();
        // Snapshots repeat for every update. Normalize the search once and
        // each listing's text only when the search or that text changes.
        let phrase = literal_search::normalize(&query);
        listings.retain(|l| {
            (!self.network_only
                || self.demo
                || l.mine
                || self.profiles.in_listing_network(&l.author))
                && (self.side == "all" || l.side == self.side)
                && (l.external_order.is_none() || !query.is_empty())
                && (self.ai_search && l.external_order.is_none()
                    || phrase.is_empty()
                    || l.search_text_cache.literal(l, &self.query, || {
                        let specs: Vec<&str> = l.specs.iter().map(|s| s.value.as_str()).collect();
                        literal_search::matches_normalized(
                            &literal_search::normalize(&format!(
                                "{} {} {} {} {} {} {}",
                                l.title,
                                l.description,
                                l.location,
                                l.category,
                                l.tags.join(" "),
                                orders::transport_words(&l.tags),
                                specs.join(" ")
                            )),
                            &phrase,
                        )
                    }))
        });
        *listings = variations::collapse(std::mem::take(listings));
        for listing in listings.iter_mut() {
            listing.direct_match = self.ai_search
                && listing.search_text_cache.direct(listing, &self.query, || {
                    std::iter::once(&listing.title)
                        .chain(std::iter::once(&listing.description))
                        .chain(std::iter::once(&listing.category))
                        .chain(listing.tags.iter())
                        .chain(listing.specs.iter().map(|s| &s.value))
                        .any(|text| literal_search::matches_single_term_search(text, &self.query))
                });
        }
        if self.sort == "suggested" {
            let use_ai = self.ai_search || self.home_curation();
            if self.settings.personalize_home && self.query.trim().is_empty() {
                let (scores, trained) = self.home_linear.scores_for(listings, &self.profiles, now);
                let changed = home_linear_changed || trained;
                ranking::rank_with_personal(
                    listings,
                    &self.profiles,
                    &self.query,
                    now,
                    use_ai,
                    (!scores.is_empty()).then_some(scores),
                );
                if changed {
                    self.persist_home_linear();
                }
            } else {
                ranking::rank(listings, &self.profiles, &self.query, now, use_ai);
            }
        }
    }
    fn build_snapshot(&mut self, now: u64) -> Result<(Snapshot, u64)> {
        // Guest profiles do not run the NDR retry loop, but their local inbox
        // must still erase expired notice history when it is opened.
        if self.profile_name_required
            && let Some(chat) = self.messaging.as_mut()
            && chat.expire_history().map_err(anyhow::Error::msg)?
        {
            self.revision += 1;
        }
        self.profiles.refresh_public_cache();
        if let Some(profile) = self.profile.as_mut() {
            let mut refreshed = self.profiles.profile(&profile.person.author);
            refreshed.loading = profile.loading;
            refreshed.error = profile.error.clone();
            refreshed.followers_loaded = profile.followers_loaded;
            refreshed.followers_loading = profile.followers_loading;
            refreshed.followers_error = profile.followers_error.clone();
            *profile = refreshed;
        }
        let owner_hex = self.owner.to_hex();
        let (mut listings, next_listing_expiry) =
            self.store.listings_with_expiry(&owner_hex, now)?;
        let listings_by_id: HashMap<&str, usize> = listings
            .iter()
            .enumerate()
            .map(|(idx, l)| (l.id.as_str(), idx))
            .collect();
        let mut saved_listings: Vec<_> = listings.iter().filter(|l| l.saved).cloned().collect();
        let saved_count = saved_listings.len();
        let in_basket = self.store.basket()?;
        let basket_ids: HashSet<&str> = in_basket.iter().map(|(id, _)| id.as_str()).collect();
        let mut missing_gone_ids: Vec<&str> = Vec::new();
        let mut seen_missing_gone: HashSet<&str> = HashSet::new();
        for id in in_basket
            .iter()
            .map(|(id, _)| id.as_str())
            .chain(self.opened.iter().map(String::as_str))
        {
            if !listings_by_id.contains_key(id) && seen_missing_gone.insert(id) {
                missing_gone_ids.push(id);
            }
        }
        let mut gone: Vec<GoneListing> = Vec::new();
        if !missing_gone_ids.is_empty() {
            let fetched_gone = self.store.verified_listings_batch(&missing_gone_ids, now)?;
            for id in missing_gone_ids {
                if let Some(listing) = fetched_gone.get(id)
                    && !listing.visible_at(now)
                {
                    gone.push(GoneListing {
                        id: id.to_owned(),
                        title: listing.title.clone(),
                        in_basket: basket_ids.contains(id),
                    });
                }
            }
        }
        let opened_set: HashSet<&str> = self.opened.iter().map(String::as_str).collect();
        let mut opened: Vec<_> = if opened_set.is_empty() {
            Vec::new()
        } else {
            listings
                .iter()
                .filter(|listing| opened_set.contains(listing.id.as_str()))
                .cloned()
                .collect()
        };
        // Lines nobody can order any more are named separately.
        let mut basket_lines: Vec<(Listing, u16)> = in_basket
            .into_iter()
            .filter_map(|(id, quantity)| {
                listings_by_id
                    .get(id.as_str())
                    .map(|&idx| (listings[idx].clone(), quantity))
            })
            .collect();
        drop(listings_by_id);
        let mut orders = self
            .messaging
            .as_ref()
            .map(messaging::Messaging::orders)
            .unwrap_or_default();
        // Collect this person's active listings before filtering/collapsing to avoid a second DB scan.
        let sells = orders
            .iter()
            .any(|view| view.order.seller == owner_hex && view.order.delivery_request.is_none());
        let on_sale: BTreeSet<String> = if sells {
            let owner_prefix = format!("{owner_hex}:");
            listings
                .iter()
                .filter(|listing| listing.mine && listing.id.starts_with(&owner_prefix))
                .map(|listing| listing.id.clone())
                .collect()
        } else {
            BTreeSet::new()
        };
        let mut home_linear_changed = false;
        if self.sort == "suggested"
            && self.settings.personalize_home
            && self.query.trim().is_empty()
            && !self.demo
        {
            home_linear_changed = self.home_linear.ingest_orders(&orders, &listings, now);
        }
        self.filter_and_rank_listings(&mut listings, now, home_linear_changed);
        if !opened.is_empty() {
            let visible_ids: HashSet<&str> = listings.iter().map(|l| l.id.as_str()).collect();
            opened.retain(|open| !visible_ids.contains(open.id.as_str()));
        }
        let used = orders::used(&orders, &owner_hex, now);
        // Whoever just dropped a trip comes last when somebody looks for the next one, and nobody books themselves.
        if !self.query.trim().is_empty() {
            listings.sort_by_key(|l| {
                (l.mine || used.dropped.contains(&l.author)) && orders::is_transport(l)
            });
        }
        let raw_conversations = self
            .messaging
            .as_ref()
            .map(messaging::Messaging::conversations)
            .unwrap_or_default();
        let mut people = std::collections::BTreeMap::new();
        let mut add_person = |key: &str| {
            if !people.contains_key(key) {
                people.insert(key.to_owned(), self.profiles.person(key));
            }
        };
        add_person(&owner_hex);
        for l in listings
            .iter()
            .chain(saved_listings.iter())
            .chain(basket_lines.iter().map(|(l, _)| l))
        {
            add_person(&l.author);
        }
        // Whoever closed it keeps their name on the page somebody still has open.
        for listing in &gone {
            add_person(listing.id.split(':').next().unwrap_or_default());
        }
        for c in &raw_conversations {
            if !messaging::is_match_chat(&c.id) {
                add_person(&c.id);
            }
        }
        if let Some(messaging) = &self.messaging {
            for key in messaging.revealed_profiles() {
                add_person(&key.to_hex());
            }
        }
        for view in &orders {
            add_person(&view.order.buyer);
            add_person(&view.order.seller);
            if let Some(provider) = &view.order.escrow.escrow_provider {
                add_person(provider);
            }
            for stop in &view.order.shipment.stops {
                if let Some(courier) = &stop.courier_pubkey {
                    add_person(courier);
                }
            }
            if let Some(pickup) = &view.order.pickup_authorization {
                add_person(&pickup.courier_pubkey);
            }
        }
        if let Some(session) = &self.variations {
            add_person(&session.author);
        }
        if !self.proxy_signer.matches(&self.settings.image_proxy) {
            self.proxy_signer = image_proxy::ProxySigner::new(&self.settings.image_proxy);
        }
        let signer = &self.proxy_signer;
        for listing in listings
            .iter_mut()
            .chain(saved_listings.iter_mut())
            .chain(opened.iter_mut())
            .chain(basket_lines.iter_mut().map(|(l, _)| l))
        {
            rates::project(listing, &self.rates, &self.settings.currency, now);
            listing::present_photos(listing, signer);
        }
        let mut basket: Vec<BasketGroup> = Vec::new();
        for (item, quantity) in basket_lines {
            let total = rates::total(
                [(item.price.as_str(), item.currency.as_str(), quantity)],
                &self.rates,
                &self.settings.currency,
                now,
            );
            let line = BasketLine {
                listing: item,
                quantity,
                total,
            };
            match basket
                .iter_mut()
                .find(|group| group.seller == line.listing.author)
            {
                Some(group) => group.items.push(line),
                None => basket.push(BasketGroup {
                    seller: line.listing.author.clone(),
                    items: vec![line],
                    total: None,
                    delivery_cost: None,
                    display_delivery: None,
                    delivered_total: None,
                }),
            }
        }
        for group in &mut basket {
            let shown = &self.settings.currency;
            let delivery = delivery_cost::DeliveryCost::of(group.items.iter().map(|l| &l.listing));
            let lines = || {
                group.items.iter().map(|line| {
                    (
                        line.listing.price.as_str(),
                        line.listing.currency.as_str(),
                        line.quantity,
                    )
                })
            };
            let cost = delivery
                .as_ref()
                .map(|cost| (cost.price.as_str(), cost.currency.as_str(), 1));
            let total = rates::total(lines(), &self.rates, shown, now);
            group.delivered_total =
                cost.and_then(|cost| rates::total(lines().chain([cost]), &self.rates, shown, now));
            group.display_delivery =
                cost.and_then(|(price, from, _)| self.rates.convert(price, from, shown, now));
            group.total = total;
            group.delivery_cost = delivery;
        }
        for person in people.values_mut() {
            signer.person(person);
        }
        let mut profile = self.profile.clone();
        if let Some(profile) = &mut profile {
            signer.profile(profile);
        }
        let profile_listings_result = self
            .profile_listings
            .as_ref()
            .map(|feed| {
                feed.snapshot(
                    &self.store,
                    &owner_hex,
                    signer,
                    &self.rates,
                    &self.settings.currency,
                    now,
                )
            })
            .transpose()?;
        let (profile_listings, next_collection_expiry) = match profile_listings_result {
            Some((page, expiry)) => (Some(page), expiry),
            None => (None, None),
        };
        let listing_variations = self
            .variations
            .as_ref()
            .and_then(|session| {
                session
                    .snapshot(
                        &self.store,
                        &owner_hex,
                        signer,
                        &self.rates,
                        &self.settings.currency,
                        now,
                    )
                    .transpose()
            })
            .transpose()?;
        // Keep all results in the snapshot: UI can offer a curated view without making hidden items inaccessible.
        let valid_until = [
            Some(now.saturating_add(300)),
            next_listing_expiry,
            next_collection_expiry,
            self.profiles.next_expiration().filter(|&t| t > now),
            self.rates.next_change_at(now),
            self.messaging.as_ref().and_then(|m| m.next_expiry(now)),
        ]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(now);
        let couriers: BTreeMap<String, orders::OrderStatus> = orders
            .iter()
            .map(|view| (view.order.id.clone(), view.order.status.clone()))
            .collect();
        let declined: BTreeSet<String> = orders
            .iter()
            .filter(|job| job.order.status == orders::OrderStatus::Cancelled)
            .filter_map(|job| job.source_order_id.clone())
            .collect();
        let trade_index = self
            .messaging
            .as_ref()
            .map(messaging::Messaging::trade_step_index);
        let over = orders
            .iter()
            .filter(|sale| {
                let back = trade_index.as_ref().and_then(|index| {
                    index
                        .protected_payment(&sale.order, sale.other_device)
                        .trouble
                });
                sale.order.status == orders::OrderStatus::Cancelled
                    || sale.order.escrow.escrow_trade_id.is_some()
                        && matches!(
                            back,
                            Some(
                                order_next_step::Trouble::Returning
                                    | order_next_step::Trouble::Refunded
                            )
                        )
            })
            .map(|sale| sale.order.id.clone())
            .collect();
        let conv_by_id: HashMap<&str, &messaging::Conversation> = raw_conversations
            .iter()
            .map(|thread| (thread.id.as_str(), thread))
            .collect();
        let mut owing: BTreeMap<String, (String, order_next_step::CourierMoney)> = BTreeMap::new();
        let owed = orders
            .iter()
            .filter(|job| job.role.as_deref() == Some("buyer"))
            .filter_map(|job| {
                let thread = conv_by_id.get(job.order.seller.as_str()).copied();
                let money = thread.and_then(|thread| {
                    order_next_step::direct_money(&job.order, true, &thread.messages)
                });
                let twice = thread
                    .and_then(|thread| order_next_step::twice(&job.order, true, &thread.messages));
                let owes = order_next_step::courier_money(
                    &job.order,
                    money.map(|direct| direct.money),
                    job.cut_off,
                    twice.map(|(kind, _)| kind),
                )?;
                Some((job.source_order_id.clone()?, (job.order.id.clone(), owes)))
            });
        for (sale, job) in owed {
            // Whoever is to be paid now comes before one who dropped out.
            // Money that is settled comes last.
            let open = owing.get(&sale).is_some_and(|(_, had)| !had.settled());
            if job.1 == order_next_step::CourierMoney::Asked
                || !owing.contains_key(&sale)
                || !open && !job.1.settled()
            {
                owing.insert(sale, job);
            }
        }
        let known = Known {
            replaced: order_next_step::replaced(orders.iter().map(|view| &view.order)),
            statuses: couriers,
            declined,
            over,
            owing,
            received: (orders.iter())
                .filter(|view| {
                    let due = view.order.payment.as_ref();
                    due.is_some_and(|due| due.status == orders::PaymentStatus::Received)
                })
                .map(|view| view.order.id.clone())
                .collect(),
        };
        // Index listings & batch-fetch missing order listings once (no N+1 SQLite lookups).
        let active_listings_by_id: HashMap<&str, &Listing> = saved_listings
            .iter()
            .chain(listings.iter())
            .map(|l| (l.id.as_str(), l))
            .collect();
        let mut missing_order_listing_ids: Vec<&str> = Vec::new();
        for view in &orders {
            let needs_image = view
                .order
                .items
                .first()
                .is_some_and(|item| item.image.is_none());
            let needs_people = view
                .order
                .delivery_request
                .as_ref()
                .is_some_and(|job| job.passengers.is_none() && job.collection.is_none());
            if (needs_image || needs_people)
                && let Some(item) = view.order.items.first()
                && !active_listings_by_id.contains_key(item.id.as_str())
            {
                missing_order_listing_ids.push(item.id.as_str());
            }
        }
        let fetched_order_listings = if missing_order_listing_ids.is_empty() {
            HashMap::new()
        } else {
            self.store
                .verified_listings_batch(&missing_order_listing_ids, now)
                .unwrap_or_default()
        };
        for view in &mut orders {
            // Older orders have no stored photo: borrow the listing's, which is already proxied.
            view.display_image = view.order.items.first().and_then(|item| {
                item.image
                    .as_deref()
                    .and_then(|url| signer.url(url, 160, 160, true))
                    .or_else(|| {
                        active_listings_by_id
                            .get(item.id.as_str())
                            .and_then(|listing| listing.image_url.clone())
                    })
                    .or_else(|| {
                        fetched_order_listings
                            .get(&item.id)
                            .and_then(|listing| listing.image_url.as_deref())
                            .and_then(|url| signer.url(url, 160, 160, true))
                    })
            });
            self.guide_order(
                view,
                &conv_by_id,
                &known,
                trade_index.as_ref(),
                &active_listings_by_id,
                &fetched_order_listings,
                now,
            );
            if let [item] = view.order.items.as_slice()
                && on_sale.contains(&item.id)
            {
                order_next_step::offer_take_down(view);
            }
            if view.actions.iter().any(|action| {
                matches!(
                    action.id.as_str(),
                    "accept" | "request-payment" | "change-payment"
                )
            }) {
                view.ask_sats = rates::sats(view.order.lines(), &self.rates, now);
                order_next_step::offer_ask(view);
            }
            view.display_delivery = view.order.delivery_cost.as_ref().and_then(|cost| {
                self.rates
                    .convert(&cost.price, &cost.currency, &self.settings.currency, now)
            });
            // A basket, or an order with delivery, shows its total when everything shares a currency.
            if view.order.lines().count() > 1 {
                view.display_price = rates::total(
                    view.order.lines(),
                    &self.rates,
                    &self.settings.currency,
                    now,
                );
            } else if let Some(item) = view.order.items.first() {
                view.display_price =
                    self.rates
                        .convert(&item.price, &item.currency, &self.settings.currency, now);
            }
        }
        drop(conv_by_id);
        drop(active_listings_by_id);
        let conversations = raw_conversations
            .into_iter()
            .filter(|c| {
                !trade_index
                    .as_ref()
                    .is_some_and(|idx| idx.only_trades_with(c))
            })
            .map(|c| {
                let private_match = messaging::is_match_chat(&c.id);
                Conversation {
                    timer_seconds: self.messaging.as_ref().and_then(|m| m.chat_timer(&c.id)),
                    // An alias chat keeps its match label; it has no profile.
                    name: if private_match {
                        c.name
                    } else {
                        people
                            .get(&c.id)
                            .map(|p| p.name.clone())
                            .unwrap_or_else(|| self.profiles.person(&c.id).name)
                    },
                    id: c.id,
                    messages: c
                        .messages
                        .into_iter()
                        .map(|m| {
                            let collected = m.is_collected();
                            let (text, files) = if m.cashu.is_some() || m.escrow.is_some() {
                                (m.text, Vec::new())
                            } else {
                                private_files::split(&m.text)
                            };
                            Message {
                                // Reading is not recorded for match chats.
                                unread: !m.mine
                                    && !private_match
                                    && !collected
                                    && !m.read
                                    && self
                                        .messaging
                                        .as_ref()
                                        .is_some_and(|msg| !msg.is_message_read(&m.id)),
                                update: m.update,
                                context: m.context,
                                id: m.id,
                                text,
                                files,
                                mine: m.mine,
                                created_at: m.created_at,
                                created_at_ms: m.created_at_ms,
                                delivery: m.delivery,
                                reactions: m.reactions,
                                order_id: m.order_id,
                                escrow: m.escrow,
                                cashu: m.cashu,
                                refund: m.refund,
                            }
                        })
                        .collect(),
                }
            })
            .collect();
        let trade_steps = trade_index
            .as_ref()
            .map(messaging::TradeStepIndex::summaries)
            .unwrap_or_default();
        let plan_pending = self.ai_search && !self.search_plan_applied && !self.search_plan_locked;
        Ok((
            Snapshot {
                chat_retention: self
                    .messaging
                    .as_ref()
                    .map(|m| m.retention())
                    .unwrap_or_default(),
                private_matching: self.messaging.as_ref().and_then(|m| m.matching_view()),
                search_discovery: self.search_discovery.status(),
                search_generation: self.search_request,
                search_plan_tags: if plan_pending && listings.len() > 24 {
                    search_plan::catalog(&listings)
                } else {
                    Vec::new()
                },
                search_plan_pending: plan_pending,
                related_search_terms: search_plan::related_terms(&self.query, &self.search_terms),
                show_all_results: self.show_all_results,
                network_only: self.network_only,
                exchange_rates: self.rates.snapshot(now),
                sats_display_price: self
                    .rates
                    .convert("1", "SATS", &self.settings.currency, now),
                supported_currencies: rates::CURRENCIES
                    .iter()
                    .map(|code| (*code).to_owned())
                    .collect(),
                local_curation: self
                    .local_curation
                    .as_ref()
                    .map(|pending| pending.batch.clone()),
                public_key: owner_hex.clone(),
                can_sign: self.owner_keys.is_some() || self.remote_signer.is_some(),
                ai_configured: self.ai_configured,
                profile_name_required: self.profile_name_required,
                messaging_ready: self
                    .messaging
                    .as_ref()
                    .is_some_and(|messaging| messaging.can_send()),
                other_devices: self
                    .messaging
                    .as_ref()
                    .is_some_and(|messaging| messaging.has_other_devices()),
                device_history: self
                    .messaging
                    .as_ref()
                    .and_then(|messaging| messaging.device_history()),
                server_copy: self.server_copy_view(),
                needs_chat_device_approval: self.owner_keys.is_some()
                    && !self.profile_name_required
                    && self
                        .messaging
                        .as_ref()
                        .is_some_and(|m| m.needs_legacy_device_approval()),
                approving_chat_device: self.approving_chat_device,
                live_location_supported: true,
                demo: self.demo,
                status: self.status.clone(),
                error: self.error.clone(),
                ai_message: self.ai_message.clone(),
                ai_test_result: self.ai_test_result.clone(),
                query: self.query.clone(),
                side: self.side.clone(),
                ai_search: self.ai_search,
                sort: self.sort.clone(),
                people,
                revision: self.revision,
                feed_order: self.feed_order,
                listings,
                saved_count,
                saved_listings,
                basket,
                gone,
                opened,
                trade_steps,
                settings: self.settings.clone(),
                conversations,
                used,
                orders,
                invite: self.invite.clone(),
                invite_qr: self.invite.as_deref().and_then(qr_modules),
                handoff_pass: None,
                published: None,
                escrow_default: (!self.demo).then(escrow::default_provider).flatten(),
                profile,
                profile_listings,
                listing_variations,
                graph_context_loaded: self.profiles.context_loaded,
                personal_home: Some(self.home_linear.summary()),
            },
            valid_until,
        ))
    }
}

/// What an order's page needs to know about the other orders.
struct Known {
    statuses: BTreeMap<String, orders::OrderStatus>,
    /// Orders whose courier could not take the job.
    declined: BTreeSet<String>,
    /// Sales that ended without the goods being sold.
    over: BTreeSet<String>,
    /// Cancelled orders whose buyer ordered the same again right away.
    replaced: BTreeSet<String>,
    /// Orders, each with the cancelled delivery whose courier still has the money.
    owing: BTreeMap<String, (String, order_next_step::CourierMoney)>,
    /// Orders whose seller says that the money came.
    received: BTreeSet<String>,
}

impl State {
    /// People are going, not a parcel. Older apps don't say how many, but the listing may take only people.
    fn takes_people(
        &self,
        order: &orders::Order,
        active_listings: &HashMap<&str, &Listing>,
        fetched_listings: &HashMap<String, Listing>,
    ) -> bool {
        let Some(job) = &order.delivery_request else {
            return false;
        };
        job.passengers.is_some()
            || job.collection.is_none()
                && order.items.first().is_some_and(|item| {
                    active_listings
                        .get(item.id.as_str())
                        .copied()
                        .or_else(|| fetched_listings.get(&item.id))
                        .is_some_and(orders::only_people)
                })
    }
    /// Fills in what this person does or waits for next, from the order, its messages and its payment, and the
    /// buttons for it.
    #[allow(clippy::too_many_arguments)]
    fn guide_order(
        &self,
        view: &mut orders::OrderView,
        conversations: &HashMap<&str, &messaging::Conversation>,
        known: &Known,
        trade_index: Option<&messaging::TradeStepIndex<'_>>,
        active_listings: &HashMap<&str, &Listing>,
        fetched_listings: &HashMap<String, Listing>,
        now: u64,
    ) {
        let Some(role) = view.role.clone() else {
            return;
        };
        let order = &view.order;
        let buyer = role == "buyer";
        let peer = if buyer { &order.seller } else { &order.buyer };
        let messaging::ProtectedPayment {
            elsewhere,
            helper,
            locked,
            checking,
            stopped,
            released,
            trouble,
            given_back,
            decided_back,
            pay,
        } = trade_index
            .map(|index| index.protected_payment(order, view.other_device))
            .unwrap_or_default();
        let thread = conversations.get(peer.as_str()).copied();
        let direct =
            thread.and_then(|thread| order_next_step::direct_money(order, buyer, &thread.messages));
        let mut money = direct.as_ref().map(|direct| direct.money);
        // Another device of this seller may have collected it, for the other order.
        if money == Some(order_next_step::Money::Gone)
            && thread.is_some_and(|thread| {
                order_next_step::paid_another(order, &thread.messages, &known.received)
            })
        {
            money = Some(order_next_step::Money::OtherOrder);
        }
        let twice = thread
            .filter(|_| buyer || role == "seller")
            .and_then(|thread| order_next_step::twice(order, buyer, &thread.messages));
        let receipt = view.pickup_receipt.as_ref();
        let confirmed = receipt.is_some_and(|r| r.confirmed_at.is_some());
        let asked = order
            .payment
            .as_ref()
            .filter(|due| buyer && due.status == orders::PaymentStatus::Requested)
            .and_then(|due| due.amount.parse().ok());
        view.agreed_sats =
            asked.and_then(|asked| rates::asked_more(view.order.lines(), asked, &self.rates, now));
        view.whole_sats = order
            .payment
            .as_ref()
            .filter(|due| {
                due.status == orders::PaymentStatus::Requested
                    && order.status != orders::OrderStatus::Cancelled
                    && order.escrow.escrow_trade_id.is_none()
                    && (buyer || role == "seller")
            })
            .and_then(|due| due.amount.parse().ok())
            .and_then(|asked| rates::asked_less(view.order.lines(), asked, &self.rates, now));
        let owes = known.owing.get(&view.order.id);
        view.courier_owes =
            (owes.filter(|(_, money)| !money.settled())).map(|(job, _)| job.clone());
        let facts = order_next_step::Facts {
            unsent: view.cut_off,
            twice: twice.as_ref().map(|(kind, _)| *kind),
            reused: thread.is_some_and(|thread| {
                let id = Some(&view.order.id);
                let mut sent = thread.messages.iter();
                buyer && sent.any(|m| m.mine && m.other_order && m.order_id.as_ref() == id)
            }),
            replaced: known.replaced.contains(&order.id),
            trouble,
            given_back,
            decided_back,
            helper,
            locked,
            elsewhere,
            checking,
            released,
            money,
            asks_more: view.agreed_sats.is_some(),
            cost: order_next_step::Cost::of(order),
            ride: self.takes_people(order, active_listings, fetched_listings),
            declined: view.declined,
            left: view.left,
            reported: view.reported,
            courier_booked: view.delivery_order_id.is_some(),
            courier: view
                .delivery_order_id
                .as_ref()
                .and_then(|id| known.statuses.get(id).cloned()),
            courier_declined: known.declined.contains(&order.id),
            sale_over: (view.source_order_id.as_ref()).is_some_and(|id| known.over.contains(id)),
            courier_money: owes.map(|(_, money)| *money),
            stranded: view.stranded,
            cancelled_by_other: role != "courier" && view.cancelled_by.as_ref() == Some(peer),
            acknowledged: receipt.is_some_and(|r| confirmed || r.collected_at + 120 > now),
            confirmed,
        };
        let name = self.profiles.called(peer);
        view.next_step = order_next_step::next_step(&view.order, &role, facts.clone(), &name);
        let held = order_next_step::uncollected(&view.order, view.next_step.as_ref())
            || order.escrow.escrow_trade_id.is_some() && (!locked || checking || stopped);
        view.held = held;
        view.protected_pay = pay;
        (view.money_message, view.refunded) =
            direct.map_or((None, None), |direct| (direct.message, direct.refunded));
        // Whoever sent it twice can take one payment back.
        if let Some((_, open)) = &twice {
            let extra = open.iter().find(|message| message.mine);
            view.money_message =
                (view.money_message.take()).or(extra.map(|message| message.id.clone()));
        }
        // What came back earlier is not what is waiting now.
        if facts.unsettled(&view.order, role == "buyer") != facts.money {
            view.refunded = None;
        }
        view.taken_back = thread.map_or(0, |thread| {
            let id = Some(&view.order.id);
            let about = |m: &&messaging::Message| m.order_id.as_ref() == id;
            let missing = view.order.payment.as_ref().map(|due| &due.missing);
            let back = |m: &&messaging::Message| {
                let lost = missing.is_some_and(|ids| ids.contains(&m.id));
                let kept = m.money == Some(messaging::MoneyFound::Kept);
                m.mine && (lost || kept || m.other_order)
            };
            thread.messages.iter().filter(about).filter(back).count()
        });
        view.payment_title =
            order_next_step::payment_title(&view.order, &role, &facts).map(String::from);
        view.cancel_question = order_next_step::cancel_question(&view.order, &role, &facts, &name);
        view.finish_question = order_next_step::finish_question(&view.order, &role, &facts, &name);
        view.archive_question =
            order_next_step::archive_question(&view.order, view.next_step.as_ref(), &name);
        view.pickup_code = order_next_step::pickup_code(view, held, facts.courier.as_ref());
        if let Some(hint) =
            order_next_step::unpaid_scan(view).or_else(|| order_next_step::compare_code(view))
        {
            view.code_hint = Some(hint.into());
        }
        view.actions = order_next_step::actions(view, &facts, held);
    }
}

pub struct Market {
    state: Arc<Mutex<State>>,
    runtime: Mutex<Option<Runtime>>,
    public_feed_notify: Arc<Notify>,
    public_outbox_notify: Arc<Notify>,
    reconcile_notify: Arc<Notify>,
    search_notify: Arc<Notify>,
    private_notify: Arc<Notify>,
    notice_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    /// Locked copies of the photos in this profile's messages.
    private_files: std::path::PathBuf,
}
impl Market {
    pub(crate) fn notify_public_feed(&self) {
        self.public_feed_notify.notify_waiters();
    }
    pub(crate) fn notify_public_outbox(&self) {
        self.public_outbox_notify.notify_waiters();
    }
    pub(crate) fn notify_search(&self) {
        self.search_notify.notify_waiters();
    }
    pub(crate) fn notify_private(&self) {
        self.private_notify.notify_waiters();
    }
    pub(crate) fn notify_notice(&self) {
        self.notice_notify.notify_waiters();
    }
    fn notify_all(&self) {
        self.public_feed_notify.notify_waiters();
        self.public_outbox_notify.notify_waiters();
        self.reconcile_notify.notify_waiters();
        self.search_notify.notify_waiters();
        self.private_notify.notify_waiters();
        self.notice_notify.notify_waiters();
    }
    #[doc(hidden)]
    pub fn set_search_tuning_for_test(&self, page_timeout_ms: u64, page_size: usize) {
        self.state
            .lock()
            .unwrap()
            .search_discovery
            .set_tuning(page_timeout_ms, page_size);
    }
    #[doc(hidden)]
    pub fn set_browse_limit_for_test(&self, limit: usize) {
        self.state.lock().unwrap().browse_limit = limit.clamp(1, 300);
    }
    pub fn push_snapshot(&self) -> Result<String> {
        let state = self.state.lock().unwrap();
        let snapshot = if state.profile_name_required || state.demo {
            mobile_push::PushSnapshot::default()
        } else {
            state
                .messaging
                .as_ref()
                .map(|m| m.push_snapshot().map_err(anyhow::Error::msg))
                .transpose()?
                .unwrap_or_default()
        };
        Ok(serde_json::to_string(&snapshot)?)
    }
    pub fn ingest_push_payload(&self, payload: &str) -> Result<()> {
        let event = mobile_push::payload_event(payload).context("Invalid private notification")?;
        let mut state = self.state.lock().unwrap();
        if state.profile_name_required || state.demo {
            return Ok(());
        }
        if let Some(messaging) = state.messaging.as_mut() {
            messaging.receive(&event).map_err(anyhow::Error::msg)?;
            state.revision += 1;
        }
        Ok(())
    }
    pub fn open(data_dir: &Path, secret: &str, demo: bool) -> Result<Self> {
        let keys = Keys::new(SecretKey::parse(secret).context("Invalid profile secret")?);
        Self::open_identity(
            data_dir,
            keys.public_key(),
            Some(keys.clone()),
            keys,
            None,
            demo,
        )
    }
    #[doc(hidden)]
    pub fn open_with_browse_limit_for_test(
        data_dir: &Path,
        secret: &str,
        browse_limit: usize,
    ) -> Result<Self> {
        let keys = Keys::new(SecretKey::parse(secret).context("Invalid profile secret")?);
        store::protect_dir(data_dir)?;
        let mut state = Self::build_state(
            data_dir,
            data_dir,
            keys.public_key(),
            Some(keys.clone()),
            keys,
            None,
            false,
        )?;
        state.browse_limit = browse_limit.clamp(1, 300);
        Self::start_market(data_dir, state, false)
    }
    /// Isolated UI acceptance uses fresh, disposable identities and one explicit loopback relay.
    pub fn open_local_test_profile(data_dir: &Path, secret: &str, relay: &str) -> Result<Self> {
        anyhow::ensure!(
            cfg!(debug_assertions),
            "Local test profiles require a debug build"
        );
        anyhow::ensure!(
            data_dir.ends_with("application-support/IrisMarket"),
            "Invalid UI test profile folder"
        );
        let root = data_dir
            .parent()
            .and_then(Path::parent)
            .context("Missing isolated storage")?;
        let root = root.canonicalize()?;
        anyhow::ensure!(
            root.parent() == Some(std::env::temp_dir().canonicalize()?.as_path())
                && root
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|s| s.starts_with("iris-market-ui-"))
                && root.join("ui-test-storage-v1").is_file(),
            "Use private UI test storage"
        );
        let url = url::Url::parse(relay)?;
        anyhow::ensure!(
            url.scheme() == "ws"
                && url.host_str() == Some("127.0.0.1")
                && url.port().is_some()
                && url.origin().ascii_serialization() == relay,
            "Select one loopback test relay"
        );
        store::protect_dir(data_dir)?;
        let store = store::Store::open(&data_dir.join("market.sqlite"))?;
        let mut settings = store.settings()?;
        settings.relays = vec![relay.into()];
        store.save_settings(&settings)?;
        drop(store);
        Self::open_fresh(data_dir, secret)
    }
    /// Give a profile folder that has never been opened its message servers, so its first
    /// connection uses them instead of the defaults. An existing profile keeps its own
    /// saved servers. Returns whether the list was applied.
    pub fn seed_new_profile_relays(data_dir: &Path, relays: &[String]) -> Result<bool> {
        network::validate_relays(relays)?;
        let path = data_dir.join("market.sqlite");
        if path.exists() {
            return Ok(false);
        }
        store::protect_dir(data_dir)?;
        let store = store::Store::open(&path)?;
        let mut settings = store.settings()?;
        settings.relays = relays.to_vec();
        store.save_settings(&settings)?;
        Ok(true)
    }
    /// Only for a key just generated by this app, never an imported/existing owner.
    /// Persist the signed first roster and outbox before opening any network task.
    pub fn open_fresh(data_dir: &Path, secret: &str) -> Result<Self> {
        let keys = Keys::new(SecretKey::parse(secret).context("Invalid profile secret")?);
        store::protect_dir(data_dir)?;
        let mut store = store::Store::open(&data_dir.join("market.sqlite"))?;
        let authorization = if let Some(event) = store.initial_authorization()? {
            event.verify()?;
            anyhow::ensure!(
                event.pubkey == keys.public_key(),
                "Initial authorization belongs to a different profile"
            );
            event
        } else {
            anyhow::ensure!(
                !data_dir.join("private-messages/messages.sqlite3").exists(),
                "Existing profiles must use profile restoration"
            );
            let event = identity::prepare_registration(
                keys.public_key(),
                keys.public_key(),
                &[],
                listing::now(),
            )?
            .sign_with_keys(&keys)?;
            store.queue_initial_authorization(&event)?;
            event
        };
        drop(store);
        Self::open_identity(
            data_dir,
            keys.public_key(),
            Some(keys.clone()),
            keys,
            Some(authorization),
            false,
        )
    }
    pub fn open_identity(
        data_dir: &Path,
        owner: nostr::PublicKey,
        owner_keys: Option<Keys>,
        device_keys: Keys,
        authorization: Option<nostr::Event>,
        demo: bool,
    ) -> Result<Self> {
        Self::open_identity_private(
            data_dir,
            data_dir,
            owner,
            owner_keys,
            device_keys,
            authorization,
            demo,
        )
    }
    /// The public database stays local; only private state may use a platform-shared directory.
    pub fn open_identity_private(
        data_dir: &Path,
        private_data_dir: &Path,
        owner: nostr::PublicKey,
        owner_keys: Option<Keys>,
        device_keys: Keys,
        authorization: Option<nostr::Event>,
        demo: bool,
    ) -> Result<Self> {
        store::protect_dir(data_dir)?;
        let state = Self::build_state(
            data_dir,
            private_data_dir,
            owner,
            owner_keys,
            device_keys,
            authorization,
            demo,
        )?;
        Self::start_market(private_data_dir, state, demo)
    }

    fn start_market(private_data_dir: &Path, state: State, demo: bool) -> Result<Self> {
        let rates_notify = state.rates_notify.clone();
        let public_outbox_notify = state.store.outbox_wake();
        let state = Arc::new(Mutex::new(state));
        let public_feed_notify = Arc::new(Notify::new());
        let reconcile_notify = Arc::new(Notify::new());
        let search_notify = Arc::new(Notify::new());
        let private_notify = Arc::new(Notify::new());
        let notice_notify = Arc::new(Notify::new());
        let stopped = Arc::new(AtomicBool::new(false));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        if !demo {
            runtime.spawn(rates::run(state.clone(), rates_notify, stopped.clone()));
            runtime.spawn(network::run(
                state.clone(),
                public_feed_notify.clone(),
                public_outbox_notify.clone(),
                stopped.clone(),
            ));
            runtime.spawn(public_reconcile::run(
                state.clone(),
                reconcile_notify.clone(),
                stopped.clone(),
            ));
            runtime.spawn(search_discovery::run(
                state.clone(),
                search_notify.clone(),
                stopped.clone(),
            ));
            runtime.spawn(merchant_notice::deliver_pending(
                state.clone(),
                stopped.clone(),
                notice_notify.clone(),
            ));
            runtime.spawn(network::run_private(
                state.clone(),
                private_notify.clone(),
                stopped.clone(),
            ));
        }
        if !demo {
            Self::spawn_profiles(&runtime, state.clone(), None);
        }
        Ok(Self {
            state,
            runtime: Mutex::new(Some(runtime)),
            public_feed_notify,
            public_outbox_notify,
            reconcile_notify,
            search_notify,
            private_notify,
            notice_notify,
            stopped,
            private_files: private_data_dir.join("private-files"),
        })
    }

    #[cfg(test)]
    pub(crate) fn test_state(
        data_dir: &Path,
        keys: &Keys,
        relays: Vec<String>,
    ) -> Result<Arc<Mutex<State>>> {
        let store = store::Store::open(&data_dir.join("market.sqlite"))?;
        store.save_settings(&Settings {
            relays,
            ..Default::default()
        })?;
        drop(store);
        let state = Self::build_state(
            data_dir,
            data_dir,
            keys.public_key(),
            Some(keys.clone()),
            keys.clone(),
            None,
            false,
        )?;
        Ok(Arc::new(Mutex::new(state)))
    }

    fn build_state(
        data_dir: &Path,
        private_data_dir: &Path,
        owner: nostr::PublicKey,
        owner_keys: Option<Keys>,
        device_keys: Keys,
        authorization: Option<nostr::Event>,
        demo: bool,
    ) -> Result<State> {
        if owner_keys
            .as_ref()
            .is_some_and(|keys| keys.public_key() != owner)
        {
            bail!("The profile key does not match this profile");
        }
        let mut store = store::Store::open(&data_dir.join(if demo {
            "preview.sqlite"
        } else {
            "market.sqlite"
        }))?;
        let settings = store.settings()?;
        // Decisions belong to an in-memory query or home preference context.
        // No context survives reopening the app, so old decisions cannot leak
        // from a previous search into the home feed.
        store.clear_relevance()?;
        let rates = store.exchange_rates().unwrap_or_default();
        let ai_configured = store.ai_configured()?;
        let local_profile = store.profile_metadata(&owner.to_hex())?;
        let profile_name_required = !demo
            && owner_keys.is_some()
            && local_profile.is_none()
            && !store.profile_setup_complete(owner)?
            && store
                .initial_authorization()?
                .is_some_and(|event| event.pubkey == owner);

        let mut messaging = if demo {
            None
        } else {
            Some(
                messaging::Messaging::open_identity(
                    private_data_dir,
                    owner,
                    owner_keys.clone(),
                    device_keys,
                    authorization.as_ref(),
                )
                .map_err(anyhow::Error::msg)?,
            )
        };
        if let Some(messaging) = messaging.as_mut() {
            // A debug build's orders may use the same loopback mint as its wallet.
            if let Some(mint) = escrow::local_test_mint() {
                messaging
                    .set_developer_mint(Some(&mint))
                    .map_err(anyhow::Error::msg)?;
            }
            messaging
                .finish_basket_checkout(&mut store)
                .map_err(anyhow::Error::msg)?;
            messaging
                .set_receipt_preferences(
                    settings.send_delivery_receipts,
                    settings.send_read_receipts,
                )
                .map_err(anyhow::Error::msg)?;
        }
        if let Some(messaging) = messaging.as_mut()
            && let Some(contact) = messaging
                .registered_contact_event()
                .map_err(anyhow::Error::msg)?
        {
            store.queue_event(&contact)?;
            if let Some(list) = messaging.registered_device_list() {
                store.queue_event(&list)?;
            }
        }
        let public_cache = if demo {
            None
        } else {
            public_cache::PublicEventCache::open(&data_dir.join("public-events.sqlite")).ok()
        };
        let mut profiles = profiles::Profiles::from_public_cache(public_cache.clone());
        profiles.set_viewer(owner.to_hex());
        if let Some(event) = local_profile {
            let _ = profiles.ingest_public(event);
        }
        for event in messaging.iter().flat_map(messaging::Messaging::names) {
            let _ = profiles.ingest(event.clone());
        }
        let home_linear_scope = if demo {
            "preview".to_owned()
        } else {
            owner.to_hex()
        };
        let home_linear_stored = store.home_linear_json(&home_linear_scope).ok().flatten();
        let home_linear = home_linear::HomeLinearTracker::load(
            &owner.to_hex(),
            home_linear_stored.as_deref(),
            listing::now(),
        );
        let proxy_signer = image_proxy::ProxySigner::new(&settings.image_proxy);
        let mut state = State {
            show_all_results: store.show_all_results()?,
            network_only: store.network_only()?,
            store,
            owner,
            owner_keys,
            remote_signer: None,
            settings,
            rates,
            ai_configured,
            approving_chat_device: false,
            profile_name_required,
            demo,
            query: String::new(),
            side: "all".into(),
            ai_search: false,
            sort: "suggested".into(),
            status: if demo {
                "Preview · sample listings"
            } else {
                "Connecting"
            }
            .into(),
            error: None,
            ai_message: None,
            ai_test_result: None,
            ai_test_token: None,
            ai_check: 0,
            revision: 0,
            listings_generation: 0,
            rates_notify: Arc::new(Notify::new()),
            proxy_signer,
            cached_snapshot: None,
            messaging,
            invite: None,
            profiles,
            public_cache,
            profile: None,
            profile_request: 0,
            followers_request: 0,
            followers_cancel: None,
            local_curation: None,
            server_copy: None,
            remote_ai_cancel: None,
            remote_ai_is_check: false,
            buying_request: 0,
            feed_request: 0,
            feed_order: 0,
            browse_limit: 300,
            map_cells: Vec::new(),
            search_request: 0,
            search_terms: Vec::new(),
            search_plan_applied: false,
            search_plan_locked: false,
            search_discovery: search_discovery::Discovery::default(),
            profile_listings: None,
            just_published: None,
            variations: None,
            fetched_variation_groups: VecDeque::new(),
            home_linear,
            opened: VecDeque::new(),
        };
        if demo {
            seed_preview(&mut state)?;
        }
        Ok(state)
    }
    /// Keep origin-to-listing links and private posting rules out of ordinary snapshots.
    pub fn attach_remote_signer(
        &self,
        signer: remote_signer::RemoteSigner,
        approval: remote_signer::Approval,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        anyhow::ensure!(
            state.owner == signer.owner(),
            "Signer does not match this profile"
        );
        state.remote_signer = Some((signer, approval));
        state.revision += 1;
        Ok(())
    }

    /// Sign outside the state lock so incoming events and snapshots keep working
    /// while the user reviews a request in their signer.
    fn sign_owner_event(&self, draft: nostr::UnsignedEvent) -> Result<nostr::Event> {
        let remote = {
            let state = self.state.lock().unwrap();
            anyhow::ensure!(
                state.owner == draft.pubkey && !state.demo,
                "Invalid signing profile"
            );
            if let Some(keys) = &state.owner_keys {
                return Ok(draft.sign_with_keys(keys)?);
            }
            state
                .remote_signer
                .clone()
                .context("Connect a signer to approve this action")?
        };
        let handle = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("Profile is closed")?
            .handle()
            .clone();
        let event = handle.block_on(remote.0.sign(draft, &remote.1))?;
        anyhow::ensure!(!self.stopped.load(Ordering::Acquire), "Profile is closed");
        Ok(event)
    }

    pub fn private_match_candidates(&self, entry: &str) -> Result<String> {
        let s = self.state.lock().unwrap();
        let messaging = s
            .messaging
            .as_ref()
            .context("Private messaging unavailable")?;
        let items = s.store.listings(&s.owner.to_hex(), listing::now())?;
        let results = messaging
            .match_candidates(entry.parse()?, &items)
            .map_err(anyhow::Error::msg)?;
        Ok(serde_json::to_string(&results)?)
    }
    pub fn trade_steps(&self) -> Result<String> {
        let s = self.state.lock().unwrap();
        let m = s
            .messaging
            .as_ref()
            .context("Sign in to review private trades")?;
        Ok(serde_json::to_string(&m.trade_steps(true))?)
    }
    pub fn escrow_provider(&self, key: &str, trade_id: &str) -> Result<String> {
        let s = self.state.lock().unwrap();
        let keys = s
            .owner_keys
            .as_ref()
            .context("Your profile signer is needed to offer escrow")?;
        let trade = escrow::parse_trade_id(trade_id)?;
        Ok(serde_json::to_string(&escrow::Provider::authorize(
            keys,
            trade,
            key.parse()?,
        ))?)
    }
    pub fn friend_posts(&self) -> Result<serde_json::Value> {
        let s = self.state.lock().unwrap();
        s.messaging
            .as_ref()
            .context("Private messaging unavailable")?
            .friend_posts(&s.store)
    }

    pub fn snapshot(&self) -> Result<String> {
        let now = listing::now();
        let (view, valid_until, rev, cache_rev) = {
            let mut s = self.state.lock().unwrap();
            let cache_rev = s
                .public_cache
                .as_ref()
                .map(public_cache::PublicEventCache::revision)
                .unwrap_or(0);
            if let Some(cached) = &s.cached_snapshot
                && cached.revision == s.revision
                && cached.public_cache_revision == cache_rev
                && now < cached.valid_until
            {
                return Ok(cached.json.clone());
            }
            let (view, valid_until) = s.build_snapshot(now)?;
            let rev = s.revision;
            (view, valid_until, rev, cache_rev)
        };
        let json = serde_json::to_string(&view)?;
        let mut s = self.state.lock().unwrap();
        let current_cache_rev = s
            .public_cache
            .as_ref()
            .map(public_cache::PublicEventCache::revision)
            .unwrap_or(0);
        if s.revision == rev && current_cache_rev == cache_rev {
            s.cached_snapshot = Some(CachedSnapshot {
                revision: rev,
                public_cache_revision: cache_rev,
                valid_until,
                json: json.clone(),
            });
        }
        Ok(json)
    }
    pub fn snapshot_if_changed(&self, since_revision: u64) -> Result<Option<String>> {
        let now = listing::now();
        let (view, valid_until, rev, cache_rev) = {
            let mut s = self.state.lock().unwrap();
            let cache_rev = s
                .public_cache
                .as_ref()
                .map(public_cache::PublicEventCache::revision)
                .unwrap_or(0);
            if let Some(cached) = &s.cached_snapshot
                && cached.revision == s.revision
                && cached.public_cache_revision == cache_rev
                && now < cached.valid_until
            {
                return Ok((cached.revision != since_revision).then(|| cached.json.clone()));
            }
            let (view, valid_until) = s.build_snapshot(now)?;
            let rev = s.revision;
            (view, valid_until, rev, cache_rev)
        };
        let json = serde_json::to_string(&view)?;
        let mut s = self.state.lock().unwrap();
        let current_cache_rev = s
            .public_cache
            .as_ref()
            .map(public_cache::PublicEventCache::revision)
            .unwrap_or(0);
        let unchanged = rev == since_revision
            && s.revision == rev
            && s.cached_snapshot
                .as_ref()
                .is_some_and(|cached| cached.json == json);
        if s.revision == rev && current_cache_rev == cache_rev {
            if unchanged {
                s.cached_snapshot = Some(CachedSnapshot {
                    revision: rev,
                    public_cache_revision: cache_rev,
                    valid_until,
                    json,
                });
                return Ok(None);
            }
            s.cached_snapshot = Some(CachedSnapshot {
                revision: rev,
                public_cache_revision: cache_rev,
                valid_until,
                json: json.clone(),
            });
        } else if unchanged {
            return Ok(None);
        }
        Ok(Some(json))
    }
    pub fn command(&self, request: &str) -> Result<String> {
        if request.len() > 128 * 1024 {
            bail!("Request is too large");
        }
        let command: Command = serde_json::from_str(request).context("Invalid request")?;
        if request.len() > 32768 && !matches!(command, Command::SendTradeStep { .. }) {
            bail!("Request is too large");
        }
        if matches!(
            command,
            Command::ShowOrderHandoff { .. }
                | Command::AcknowledgeOrderPickup { .. }
                | Command::ShowPickupReceipt { .. }
        ) {
            let mut state = self.state.lock().unwrap();
            ensure!(
                !self.stopped.load(Ordering::Acquire)
                    && !state.profile_name_required
                    && !state.demo,
                "Open your market profile first"
            );
            let messages = state
                .messaging
                .as_mut()
                .context("Private orders unavailable")?;
            let pass = match &command {
                Command::ShowOrderHandoff { order_id, kind } => {
                    messages.show_order_handoff(order_id, *kind)
                }
                Command::ShowPickupReceipt {
                    order_id,
                    reference,
                } => messages.show_recorded_pickup_receipt(order_id, reference.as_deref()),
                Command::AcknowledgeOrderPickup { order_id } => {
                    messages.acknowledge_order_pickup(order_id)
                }
                _ => unreachable!(),
            }
            .map_err(anyhow::Error::msg)?;
            if matches!(command, Command::AcknowledgeOrderPickup { .. }) {
                state.revision += 1;
                self.notify_private();
            }
            let mut view = state.snapshot()?;
            drop(state);
            view.handoff_pass = Some(pass);
            return Ok(serde_json::to_string(&view)?);
        }
        // Stale asynchronous results still fail their caller's generation check,
        // but must not become an error on the replacement screen.
        let background_review = matches!(
            command,
            Command::ApplySearchPlan { .. } | Command::ApplyLocalCuration { .. }
        );
        let outcome = self.apply(command);
        if let Err(error) = outcome {
            if background_review {
                return Err(error);
            }
            let mut state = self.state.lock().unwrap();
            state.error = Some(error.to_string());
            state.revision += 1;
            return Err(error);
        }
        let mut state = self.state.lock().unwrap();
        let Some(id) = state.just_published.take() else {
            drop(state);
            return self.snapshot();
        };
        let mut view = state.snapshot()?;
        drop(state);
        // The current filters may hide it, and its owner still wants to see it.
        view.published = view
            .listings
            .iter()
            .chain(&view.opened)
            .find(|listing| listing.id == id)
            .cloned()
            .map(Box::new);
        Ok(serde_json::to_string(&view)?)
    }
    fn apply(&self, command: Command) -> Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            bail!("Profile is closed");
        }
        if let Command::SendMessage { text, .. } = &command {
            self.refuse_used_code(text)?;
        }
        match command {
            Command::ApproveChatDevice => return self.approve_chat_device(),
            Command::CheckMoney { order_id } => {
                return self.check_money(|chat| chat.uncollected(&order_id));
            }
            Command::CheckSent { peer } => {
                return self.check_money(|chat| chat.sent_codes(&peer));
            }
            Command::Curate { api_key } => return self.curate(&api_key, false, None, None, None),
            Command::CheckAi {
                api_key,
                test,
                expected,
                token,
                clear,
            } => {
                if let Some(token) = &token {
                    anyhow::ensure!(
                        !token.is_empty()
                            && token.len() <= 64
                            && token
                                .bytes()
                                .all(|c| c.is_ascii_alphanumeric() || c == b'-'),
                        "Invalid test token"
                    );
                }
                if clear {
                    let mut s = self.state.lock().unwrap();
                    if s.remote_ai_is_check {
                        s.cancel_remote_ai();
                    }
                    s.ai_test_token = token;
                    s.ai_test_result = None;
                    s.ai_message = None;
                    s.ai_check += 1;
                    s.revision += 1;
                    return Ok(());
                }
                return self.curate(&api_key, true, test, expected, token);
            }
            Command::Contact { author, listing_id } => {
                return self.contact(&author, listing_id.as_deref());
            }
            Command::AcceptInvite { invite } => return self.accept_invite(&invite),
            Command::DiscoverEscrowProviders => return self.discover_escrow_providers(),
            Command::OpenCollection { author, identifier } => {
                let runtime = self.runtime.lock().unwrap();
                return profile_listings::open_collection(
                    runtime.as_ref().context("App has closed")?,
                    self.state.clone(),
                    author,
                    identifier,
                );
            }
            Command::LoadProfile { author } => return self.load_profile(Some(author)),
            Command::LoadProfileFollowers { author } => {
                return self.load_profile_followers(&author);
            }
            Command::CancelProfileFollowers { author } => {
                let author = nostr::PublicKey::parse(&author)?.to_hex();
                let mut s = self.state.lock().unwrap();
                if s.profile
                    .as_ref()
                    .is_some_and(|p| p.person.author == author)
                {
                    Self::cancel_followers(&mut s);
                    s.revision += 1;
                }
                return Ok(());
            }
            Command::LoadMoreProfileListings { author } => {
                return self.load_profile_listings(&author, true);
            }
            Command::CloseProfile { author } => {
                let mut s = self.state.lock().unwrap();
                if s.profile_listings
                    .as_ref()
                    .is_some_and(|feed| feed.author == author)
                {
                    if let Some(feed) = s.profile_listings.take() {
                        feed.cancel();
                    }
                    Self::cancel_followers(&mut s);
                    s.profile = None;
                    s.profile_request += 1;
                    s.revision += 1;
                }
                return Ok(());
            }
            Command::LoadVariations { id } => {
                let runtime = self.runtime.lock().unwrap();
                return variations::start(
                    runtime.as_ref().context("App has closed")?,
                    self.state.clone(),
                    &id,
                );
            }
            Command::CloseVariations { id } => {
                let mut s = self.state.lock().unwrap();
                variations::close(&mut s, id.as_deref());
                return Ok(());
            }
            Command::LoadContext => return self.load_profile(None),
            _ => {}
        }
        let mut s = self.state.lock().unwrap();
        s.error = None;
        match command {
            Command::BeginLocalCuration => local_ai::begin(&mut s)?,
            Command::ApplySearchPlan { generation, terms } => {
                search_plan::apply(&mut s, generation, terms)?;
                if !s.search_terms.is_empty() {
                    s.search_discovery.more();
                }
                self.notify_search();
            }
            Command::ApplyLocalCuration {
                id,
                decisions,
                partial,
            } => local_ai::apply(&mut s, &id, decisions, partial)?,
            Command::CancelLocalCuration { id } => {
                if s.local_curation
                    .as_ref()
                    .is_some_and(|pending| pending.batch.id == id)
                {
                    s.local_curation = None;
                }
            }
            Command::SetFilter {
                query,
                side,
                ai_search,
                show_all_results,
                network_only,
                remember_network,
            } => {
                if query.len() > 300 || !["all", "offer", "request"].contains(&side.as_str()) {
                    bail!("Invalid search");
                }
                // Search mode cannot bypass the durable provider opt-in. Native
                // clients separately gate platform model availability.
                let network_only = network_only.unwrap_or(s.network_only);
                if remember_network {
                    s.store.set_network_only(network_only)?;
                }
                let show_all = show_all_results.unwrap_or(s.show_all_results);
                let ai_search =
                    ai_search && !show_all && s.settings.ai.enabled && !query.trim().is_empty();
                if s.query != query
                    || s.ai_search != ai_search
                    || s.side != side
                    || s.show_all_results != show_all
                    || s.network_only != network_only
                {
                    if s.show_all_results != show_all {
                        s.store.change_result_view(show_all)?;
                        s.show_all_results = show_all;
                    } else {
                        s.store.clear_relevance()?;
                    }
                    s.cancel_remote_ai();
                    s.local_curation = None;
                    if side == "request" {
                        s.buying_request += 1;
                        self.notify_public_feed();
                    }
                }
                s.network_only = network_only;
                s.home_linear.set_defer_rerank(false);
                if !query.trim().is_empty()
                    && s.settings.personalize_home
                    && s.home_linear.record_search(&query, listing::now())
                {
                    s.persist_home_linear();
                }
                s.query = query;
                s.side = side;
                s.ai_search = ai_search;
                // A submitted query may retrieve older public inventory even
                // when its local filter did not change (explicit retry).
                s.search_request = s.search_request.wrapping_add(1);
                s.reset_search_plan();
                let generation = s.search_request;
                let has_query = s.can_discover_search();
                s.search_discovery.restart(generation, has_query);
                self.notify_search();
            }
            Command::SetMapArea { mut cells } => {
                if cells.len() > 256
                    || cells
                        .iter()
                        .any(|cell| cell.len() > 8 || crate::geo::decode(cell).is_none())
                {
                    bail!("Invalid map area");
                }
                for cell in &mut cells {
                    cell.make_ascii_lowercase();
                }
                cells.sort();
                cells.dedup();
                if cells != s.map_cells {
                    s.map_cells = cells;
                    self.notify_public_feed();
                }
            }
            Command::ContinueSearch => {
                if s.can_discover_search() {
                    s.search_discovery.more();
                    self.notify_search();
                }
            }
            Command::CancelSearch => {
                s.cancel_remote_ai();
                s.search_discovery.stop();
                self.notify_search();
            }
            Command::SetSort { sort } => {
                if !["suggested", "newest"].contains(&sort.as_str()) {
                    bail!("Choose Suggested or Newest");
                }
                s.home_linear.set_defer_rerank(false);
                s.sort = sort;
            }
            Command::Save { id } => {
                s.store.toggle_saved(&id)?;
                let now = listing::now();
                // Keep the visible Browse order stable while toggling hearts;
                // the learned save applies on the next filter, detail view, or reload.
                s.home_linear.set_defer_rerank(true);
                if s.store.is_saved(&id)? {
                    if let Ok(Some(parsed)) = s.store.verified_listing(&id, now) {
                        s.record_home_signal(
                            &parsed,
                            home_linear::MarketSignalKind::Save,
                            None,
                            now,
                        );
                    }
                } else if s.home_linear.unsave(&id, now) {
                    s.persist_home_linear();
                }
            }
            Command::RecordListingView { id, dwell_ms } => {
                let now = listing::now();
                s.home_linear.set_defer_rerank(false);
                s.note_opened(&id);
                if let Ok(Some(parsed)) = s.store.verified_listing(&id, now) {
                    s.record_home_signal(
                        &parsed,
                        home_linear::MarketSignalKind::Open,
                        dwell_ms,
                        now,
                    );
                }
            }
            Command::ResetPersonalization => {
                s.home_linear.reset(listing::now());
                s.persist_home_linear();
                s.status = "Learned taste reset".into();
            }
            Command::AddToBasket { id } => {
                let now = listing::now();
                s.store.add_to_basket(&id, now)?;
                s.home_linear.set_defer_rerank(false);
                if let Ok(Some(parsed)) = s.store.verified_listing(&id, now) {
                    s.record_home_signal(&parsed, home_linear::MarketSignalKind::Basket, None, now);
                }
            }
            Command::SetBasketQuantity { id, quantity } => {
                s.store.set_basket_quantity(&id, quantity)?
            }
            Command::RequestBasketOrder {
                seller,
                note,
                fulfillment,
                deliver_to,
            } => {
                let now = listing::now();
                let lines: Vec<(Listing, u16)> = s
                    .store
                    .basket()?
                    .into_iter()
                    .filter(|(id, _)| id.starts_with(&format!("{seller}:")))
                    .filter_map(|(id, quantity)| {
                        let listing = listing::parse(&s.store.event(&id).ok()?, now).ok()?;
                        (listing.status == "active" && listing.expires_at.is_none_or(|at| at > now))
                            .then_some((listing, quantity))
                    })
                    .collect();
                ensure!(!lines.is_empty(), "These listings are no longer available");
                s.messaging
                    .as_mut()
                    .context("Leave Preview to request an order")?
                    .request_basket_with_fulfillment(&lines, &note, fulfillment, deliver_to)
                    .map_err(anyhow::Error::msg)?;
                s.store.clear_basket_seller(&seller)?;
                for (listing, _) in &lines {
                    s.record_home_signal(listing, home_linear::MarketSignalKind::Order, None, now);
                }
                self.notify_private();
            }
            Command::UpdateProfile { name } => {
                anyhow::ensure!(!s.demo, "Leave Preview to create your profile");
                let name = name.trim();
                anyhow::ensure!(
                    name.chars().count() <= 100 && !name.chars().any(char::is_control),
                    "Enter a name of up to 100 characters"
                );
                if name.is_empty() {
                    anyhow::ensure!(
                        s.profile_name_required,
                        "Enter a name of up to 100 characters"
                    );
                    s.store.complete_profile_setup(s.owner)?;
                } else {
                    let owner = s.owner.to_hex();
                    let previous = s.profiles.metadata_event(&owner).cloned();
                    anyhow::ensure!(
                        s.profile_name_required
                            || previous.is_some()
                            || s.store.profile_setup_complete(s.owner)?,
                        "Load your profile before editing its name"
                    );
                    let mut metadata = match &previous {
                        Some(event) => serde_json::from_str::<serde_json::Value>(&event.content)?
                            .as_object()
                            .cloned()
                            .context("Existing profile metadata cannot be edited")?,
                        None => serde_json::Map::new(),
                    };
                    metadata.insert("name".into(), name.into());
                    metadata.insert("display_name".into(), name.into());
                    let at = listing::now().max(
                        previous
                            .as_ref()
                            .map(|event| event.created_at.as_secs().saturating_add(1))
                            .unwrap_or(0),
                    );
                    anyhow::ensure!(
                        at <= listing::now() + 600,
                        "The latest profile date is ahead. Try again later"
                    );
                    let event = nostr::EventBuilder::new(
                        nostr::Kind::Metadata,
                        serde_json::to_string(&metadata)?,
                    )
                    .custom_created_at(nostr::Timestamp::from(at))
                    .build(s.owner);
                    drop(s);
                    let event = self.sign_owner_event(event)?;
                    s = self.state.lock().unwrap();
                    anyhow::ensure!(
                        s.profiles.metadata_event(&owner).map(|event| event.id)
                            == previous.map(|event| event.id),
                        "Your profile changed. Reopen it before editing"
                    );
                    s.store.queue_profile_metadata(&event)?;
                    let _ = s.profiles.ingest_public(event);
                }
                s.profile_name_required = false;
                s.status = "Profile saved".into();
                self.notify_all();
            }
            Command::SaveCollection {
                identifier,
                previous_event_id,
                title,
                listing_ids,
            } => {
                let (draft, previous) =
                    collections::prepare(&s, identifier, previous_event_id, &title, &listing_ids)?;
                drop(s);
                let event = self.sign_owner_event(draft)?;
                s = self.state.lock().unwrap();
                anyhow::ensure!(
                    s.store
                        .ingest_collection(&event, listing::now(), true, previous)?,
                    "The collection changed. Reopen it before editing"
                );
                s.status = "Collection saved · queued".into();
                if let Some(feed) = &s.profile_listings {
                    feed.collection_changed();
                }
                self.notify_public_outbox();
            }
            Command::Publish { mut draft } => {
                if s.demo {
                    bail!("Leave Preview to publish your own listing");
                }
                anyhow::ensure!(
                    s.messaging.as_ref().is_some_and(|m| m.can_send()),
                    "Approve this device before publishing a listing"
                );
                draft.price = listing::typed_price(&draft.price)?;
                draft.delivery_cost = listing::typed_price(&draft.delivery_cost)?;
                // An area next to one this profile used before stays that earlier area.
                let area = draft
                    .coordinates
                    .and_then(|point| geo::encode(point, 4))
                    .map(|cell| geo::sticky(&cell, &s.store.listing_areas().unwrap_or_default()));
                if let Some(area) = &area {
                    draft.coordinates = geo::decode(area);
                    // An area without words gets the name of its largest town; never the point itself.
                    if listing::location_label(&draft.location).is_empty()
                        && let Some(name) = geo::bounds(area).and_then(places::area_name)
                    {
                        draft.location = format!("{name} area");
                    }
                }
                let draft = listing::builder(
                    &draft,
                    &uuid::Uuid::new_v4().to_string(),
                    listing::now(),
                    false,
                )?
                .build(s.owner);
                drop(s);
                let event = self.sign_owner_event(draft)?;
                s = self.state.lock().unwrap();

                let contact = s
                    .messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .public_contact_event()
                    .map_err(anyhow::Error::msg)?;
                let changed = s
                    .store
                    .ingest_with_contact(&event, listing::now(), &contact)?;
                if changed {
                    s.listings_generation = s.listings_generation.wrapping_add(1);
                    s.rates_notify.notify_one();
                }
                if let Some(area) = &area {
                    s.store.remember_listing_area(area)?;
                }
                let id = listing::parse(&event, listing::now())?.id;
                // Its page opens next, and shows when the listing has gone out.
                s.note_opened(&id);
                s.just_published = Some(id);
                s.status = "Saved · publishing".into();
                self.notify_public_outbox();
                // A first listing also names where buyers can write to.
                self.notify_private();
            }
            Command::Close { id } => {
                if s.demo {
                    bail!("Preview listings cannot be changed");
                }
                let previous = s.store.event(&id)?;
                if previous.pubkey != s.owner {
                    bail!("Only your own listings can be closed");
                }
                let l = listing::parse(&previous, listing::now())?;
                anyhow::ensure!(
                    l.external_order.is_none(),
                    "Only the order coordinator can close this quote"
                );
                let identifier = previous.tags.identifier().context("Invalid listing")?;
                let draft = listing::builder(
                    &listing::draft_from(&l),
                    identifier,
                    listing::now().max(l.created_at + 1),
                    true,
                )?
                .build(s.owner);
                drop(s);
                let event = self.sign_owner_event(draft)?;
                s = self.state.lock().unwrap();
                anyhow::ensure!(
                    s.store.event(&id)?.id == previous.id,
                    "This listing changed. Reopen it before closing"
                );

                if s.store.ingest(&event, listing::now(), true)? {
                    s.listings_generation = s.listings_generation.wrapping_add(1);
                    s.rates_notify.notify_one();
                }
                self.notify_public_outbox();
            }
            Command::Edit { id, change } => {
                if s.demo {
                    bail!("Preview listings cannot be changed");
                }
                let previous = s.store.event(&id)?;
                if previous.pubkey != s.owner {
                    bail!("Only your own listings can be changed");
                }
                let draft = listing::revise(&previous, change, listing::now())?.build(s.owner);
                drop(s);
                let event = self.sign_owner_event(draft)?;
                s = self.state.lock().unwrap();
                anyhow::ensure!(
                    s.store.event(&id)?.id == previous.id,
                    "This listing changed. Reopen it before editing"
                );
                if s.store.ingest(&event, listing::now(), true)? {
                    s.listings_generation = s.listings_generation.wrapping_add(1);
                    s.rates_notify.notify_one();
                }
                self.notify_public_outbox();
            }
            Command::Refresh => {
                if !s.demo {
                    let discover_search = s.can_discover_search();
                    if discover_search {
                        s.search_discovery.more();
                    }
                    if s.side == "request" {
                        s.buying_request += 1;
                    }
                    s.feed_request += 1;
                    s.feed_order += 1;
                    s.status = "Refreshing".into();
                    self.notify_public_feed();
                    // Lost message connections are tried again at once too.
                    self.notify_private();
                    if discover_search {
                        self.notify_search();
                    }
                }
            }
            Command::InitializeCurrency { currency } => {
                if !s.settings.currency_initialized {
                    let currency = currency.trim().to_ascii_uppercase();
                    rates::validate_currency(&currency)?;
                    let mut settings = s.settings.clone();
                    settings.currency = currency;
                    settings.currency_initialized = true;
                    s.store.save_settings(&settings)?;
                    s.settings = settings;
                    s.rates_notify.notify_waiters();
                }
            }
            Command::SetSettings { mut settings } => {
                settings.currency_initialized = true;
                // Before a provider is suggested, off is only the starting point.
                settings.escrow_off = !settings.escrow_ui && escrow::default_provider().is_some();
                network::validate_relays(&settings.relays)?;
                ai::validate(&settings.ai)?;
                image_proxy::validate(&settings.image_proxy)?;
                rates::validate_currency(&settings.currency)?;
                if let Some(messaging) = s.messaging.as_mut() {
                    messaging
                        .set_receipt_preferences(
                            settings.send_delivery_receipts,
                            settings.send_read_receipts,
                        )
                        .map_err(anyhow::Error::msg)?;
                }
                let changed_relays = s.settings.relays != settings.relays;
                if s.settings.personalize_home != settings.personalize_home {
                    s.home_linear.set_defer_rerank(false);
                }
                if s.settings.ai != settings.ai {
                    s.store.clear_relevance()?;
                }
                s.store.save_settings(&settings)?;
                s.cancel_remote_ai();
                s.ai_message = None;
                s.ai_test_result = None;
                s.ai_test_token = None;
                s.ai_check += 1;
                s.search_request = s.search_request.wrapping_add(1);
                s.reset_search_plan();
                s.ai_configured = true;
                s.local_curation = None;
                if !settings.ai.enabled {
                    s.ai_search = false;
                }
                s.settings = settings;
                let generation = s.search_request;
                let has_query = s.can_discover_search();
                s.search_discovery.restart(generation, has_query);
                s.status = "Settings saved".into();
                s.rates_notify.notify_waiters();
                self.notify_all();
                if changed_relays {
                    Self::cancel_followers(&mut s);
                    if let Some(feed) = s.profile_listings.take() {
                        feed.cancel();
                    }
                    if let Some(session) = s.variations.take() {
                        session.cancel();
                    }
                    s.fetched_variation_groups.clear();
                    s.profiles = profiles::Profiles::from_public_cache(s.public_cache.clone());
                    let owner = s.owner.to_hex();
                    s.profiles.set_viewer(owner);
                    s.profile = None;
                    s.revision += 1;
                    drop(s);
                    return self.load_profile(None);
                }
            }
            Command::CreateInvite => {
                s.invite = Some(
                    s.messaging
                        .as_ref()
                        .context("Leave Preview to create an invitation")?
                        .invite()
                        .map_err(anyhow::Error::msg)?,
                );
            }
            Command::ToggleReaction {
                peer_id,
                message_id,
                emoji,
            } => {
                s.messaging
                    .as_mut()
                    .context("Leave Preview to react")?
                    .toggle_reaction(&peer_id, &message_id, &emoji)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::MarkMessagesRead { message_ids } => {
                if let Some(messaging) = s.messaging.as_mut() {
                    messaging
                        .mark_messages_read(&message_ids)
                        .map_err(anyhow::Error::msg)?;
                    self.notify_private();
                }
            }
            Command::SetPushEnabled { enabled } => {
                if let Some(messaging) = s.messaging.as_mut() {
                    messaging
                        .set_push_enabled(enabled)
                        .map_err(anyhow::Error::msg)?;
                }
            }
            Command::MarkNotificationsPresented { event_ids } => {
                if let Some(messaging) = s.messaging.as_mut() {
                    messaging
                        .mark_notifications_presented(&event_ids)
                        .map_err(anyhow::Error::msg)?;
                }
            }
            Command::SetChatRetention { policy } => {
                s.messaging
                    .as_mut()
                    .context("Private storage unavailable")?
                    .set_retention(policy)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::ShareHistory { device, share } => {
                s.messaging
                    .as_mut()
                    .context("Private storage unavailable")?
                    .share_history(&device, share)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::SetServerCopy { on } => s.set_server_copy(on)?,
            Command::DeclineServerCopy => s.decline_server_copy()?,
            Command::LookForCopies => s.look_for_copies(),
            Command::RemoveServerCopy { entry } => s.remove_server_copy(entry)?,
            Command::SetChatTimer { peer_id, seconds } => {
                anyhow::ensure!(
                    !s.demo && !s.profile_name_required,
                    "Set up private messaging first"
                );
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .set_chat_timer(&peer_id, seconds)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::SendMessage {
                peer_id,
                text,
                context,
            } => {
                s.messaging
                    .as_mut()
                    .context("Leave Preview to send messages")?
                    .send_with_context(&peer_id, &text, context)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::PrivateMatch { action } => {
                let item =
                    if let messaging::private_matches::Action::SendPublic { listing, .. } = &action
                    {
                        Some(listing::parse(&s.store.event(listing)?, listing::now())?)
                    } else {
                        None
                    };
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .matching_action(action, item.as_ref())
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::SetFriendPostPolicy { policy } => {
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .set_friend_post_policy(policy)?;
            }
            Command::RequestFriendPost { helper, request } => {
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .request_friend_post(helper, request)?;
                s.status = "Private posting request queued".into();
                self.notify_private();
            }
            Command::AcceptFriendPost { id, vouches } => {
                let draft = s
                    .messaging
                    .as_ref()
                    .context("Private messaging unavailable")?
                    .prepare_friend_post(&s.store, &id, &vouches)?;
                if let Some(draft) = draft {
                    drop(s);
                    let event = self.sign_owner_event(draft)?;
                    s = self.state.lock().unwrap();
                    let current = s
                        .messaging
                        .as_ref()
                        .context("Private messaging unavailable")?
                        .prepare_friend_post(&s.store, &id, &vouches)?;
                    if let Some(current) = current {
                        anyhow::ensure!(
                            current.tags == event.tags
                                && current.content == event.content
                                && current.kind == event.kind,
                            "This request changed. Review it again"
                        );
                        let contact = s
                            .messaging
                            .as_mut()
                            .unwrap()
                            .public_contact_event()
                            .map_err(anyhow::Error::msg)?;
                        if s.store
                            .ingest_with_contact(&event, listing::now(), &contact)?
                        {
                            s.listings_generation = s.listings_generation.wrapping_add(1);
                            s.rates_notify.notify_one();
                        }
                    }
                }
                s.status = "Friend post accepted".into();
                self.notify_public_outbox();
                self.notify_private();
            }
            Command::DeclineFriendPost { id } => {
                let State {
                    messaging, store, ..
                } = &mut *s;
                messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .decline_friend_post(store, &id)?;
            }
            Command::SendTradeStep {
                peers,
                operation_id,
                step,
            } => {
                ensure!(
                    s.settings.escrow_ui
                        || !matches!(step["action"].as_str(), Some("invite" | "join"))
                        // An order in Orders keeps its payment usable whatever the setting says.
                        || s.messaging
                            .as_ref()
                            .is_some_and(|m| m.trade_has_order(&step["trade_id"])),
                    "Enable escrow in Settings to start or join a trade"
                );
                s.messaging
                    .as_mut()
                    .context("Sign in to use escrow")?
                    .send_trade_step(peers, operation_id, step)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::ProposeEscrow {
                listing_id,
                trade_id,
                terms,
            } => {
                let event = s.store.event(&listing_id)?;
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .propose_escrow(&event, trade_id, terms)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::AcceptEscrow {
                peer_id,
                proposal_id,
            } => {
                let proposal = s
                    .messaging
                    .as_ref()
                    .context("Private messaging unavailable")?
                    .escrow_proposal(&peer_id, proposal_id)
                    .map_err(anyhow::Error::msg)?;
                let event = s.store.event(&proposal.listing_id)?;
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .accept_escrow(&peer_id, proposal_id, &event)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::RateEscrowProvider {
                peer_id,
                proposal_id,
                rating,
                body,
            } => {
                let provider = s
                    .messaging
                    .as_ref()
                    .context("Private messaging unavailable")?
                    .agreed_escrow(&peer_id, proposal_id)
                    .map_err(anyhow::Error::msg)?
                    .terms
                    .provider
                    .profile;
                drop(s);
                self.publish_review(provider.to_hex(), rating, body)?;
                return Ok(());
            }
            Command::RequestOrder {
                listing_id,
                fulfillment,
                deliver_to,
                consume_basket,
                quantity,
                note,
                delivery_request,
                escrow_trade_id,
                escrow_provider,
            } => {
                ensure!(
                    s.settings.escrow_ui
                        || (escrow_trade_id.is_none() && escrow_provider.is_none()),
                    "Enable escrow in Settings to request an escrow order"
                );
                ensure!(
                    !consume_basket || escrow_trade_id.is_some(),
                    "Choose escrow to check out one basket item"
                );
                let escrow = orders::OrderEscrow {
                    escrow_trade_id,
                    escrow_provider,
                };
                let event = s.store.event(&listing_id)?;
                let listing = listing::parse(&event, listing::now())?;
                let State {
                    messaging, store, ..
                } = &mut *s;
                let messaging = messaging
                    .as_mut()
                    .context("Leave Preview to request an order")?;
                // Complete any interrupted basket write before accepting a new checkout.
                messaging
                    .finish_basket_checkout(store)
                    .map_err(anyhow::Error::msg)?;
                messaging
                    .request_order_with_escrow(
                        &listing,
                        quantity,
                        &note,
                        delivery_request,
                        escrow,
                        fulfillment,
                        deliver_to,
                        consume_basket,
                    )
                    .map_err(anyhow::Error::msg)?;
                messaging
                    .finish_basket_checkout(store)
                    .map_err(anyhow::Error::msg)?;
                s.record_home_signal(
                    &listing,
                    home_linear::MarketSignalKind::Order,
                    None,
                    listing::now(),
                );
                self.notify_private();
            }
            Command::RequestDelivery {
                source_order_id,
                pickup,
                listing_id,
                destination,
                note,
            } => {
                let event = s.store.event(&listing_id)?;
                let listing = listing::parse(&event, listing::now())?;
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .book_delivery(&source_order_id, &listing, destination, pickup, note)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::ShowOrderHandoff { .. }
            | Command::AcknowledgeOrderPickup { .. }
            | Command::ShowPickupReceipt { .. } => {
                unreachable!("presentation is a direct response")
            }
            Command::ConfirmOrderPickup { order_id } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .confirm_order_pickup(&order_id)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::VerifyPickupReceipt { order_id, receipt } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .verify_pickup_receipt(&order_id, &receipt)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::VerifyOrderHandoff {
                order_id,
                kind,
                pass,
            } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .verify_order_handoff(&order_id, kind, &pass)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::SendOrderPaymentToken { order_id, token } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .send_order_payment_token(&order_id, &token)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::PaymentStarted {
                order_id,
                request_id,
            } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .payment_started(&order_id, &request_id)
                    .map_err(anyhow::Error::msg)?;
            }
            Command::PaymentStopped { request_id, over } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .payment_stopped(&request_id, over)
                    .map_err(anyhow::Error::msg)?;
            }
            Command::CollectingMoney { token } => {
                s.messaging
                    .as_mut()
                    .context("Private messaging unavailable")?
                    .collecting(&token)
                    .map_err(anyhow::Error::msg)?;
            }
            Command::FoundMoney {
                token,
                found,
                came,
                order_id,
            } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .found_money(&token, found, came, order_id.as_deref())
                    .map_err(anyhow::Error::msg)?;
                // Whoever took money back says so at once.
                self.notify_private();
            }
            Command::UpdateOrder { order_id, patch } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .update_order(&order_id, patch)
                    .map_err(anyhow::Error::msg)?;
                self.notify_private();
            }
            Command::ArchiveOrder { order_id, archived } => {
                s.messaging
                    .as_mut()
                    .context("Private orders unavailable")?
                    .archive_order(&order_id, archived)
                    .map_err(anyhow::Error::msg)?;
            }
            Command::ApproveChatDevice
            | Command::CheckMoney { .. }
            | Command::CheckSent { .. }
            | Command::Contact { .. }
            | Command::AcceptInvite { .. }
            | Command::DiscoverEscrowProviders
            | Command::OpenCollection { .. }
            | Command::LoadProfile { .. }
            | Command::LoadContext
            | Command::LoadProfileFollowers { .. }
            | Command::CancelProfileFollowers { .. }
            | Command::LoadMoreProfileListings { .. }
            | Command::CloseProfile { .. }
            | Command::LoadVariations { .. }
            | Command::CloseVariations { .. } => {
                unreachable!()
            }
            Command::Curate { .. } | Command::CheckAi { .. } => unreachable!(),
        }
        s.revision += 1;
        Ok(())
    }
    /// Says nothing when it can't be found out: collecting it still tells.
    fn check_money(&self, codes: impl Fn(&messaging::Messaging) -> Vec<String>) -> Result<()> {
        let runtime = self.runtime.lock().unwrap();
        let runtime = runtime.as_ref().context("App has closed")?;
        let s = self.state.lock().unwrap();
        for token in s.messaging.as_ref().map(codes).unwrap_or_default() {
            let state = self.state.clone();
            let stopped = self.stopped.clone();
            runtime.spawn(async move {
                if !matches!(escrow::code_used(&token).await, Ok(true)) {
                    return;
                }
                let mut s = state.lock().unwrap();
                if stopped.load(Ordering::Acquire) {
                    return;
                }
                // Another profile opened meanwhile has no such message, so nothing changes there.
                if let Some(chat) = s.messaging.as_mut()
                    && chat.found_used(&token).is_ok()
                {
                    s.revision += 1;
                }
            });
        }
        Ok(())
    }
    /// A payment code that was used before would look like a payment to whoever sends it. Without an answer the
    /// message goes out as it is.
    fn refuse_used_code(&self, text: &str) -> Result<()> {
        let Some(code) = messaging::cashu_content(text).1 else {
            return Ok(());
        };
        let runtime = self.runtime.lock().unwrap();
        let handle = runtime.as_ref().context("App has closed")?.handle().clone();
        drop(runtime);
        let used = handle.block_on(async {
            tokio::time::timeout(CODE_CHECK, escrow::code_used(&code.token)).await
        });
        ensure!(
            !matches!(used, Ok(Ok(true))),
            "This payment code was already used, so it holds no money. It was not sent."
        );
        Ok(())
    }
    fn approve_chat_device(&self) -> Result<()> {
        let runtime = self.runtime.lock().unwrap();
        let runtime = runtime.as_ref().context("App has closed")?;
        let mut s = self.state.lock().unwrap();
        ensure!(
            !s.profile_name_required
                && s.messaging
                    .as_ref()
                    .is_some_and(|m| m.needs_legacy_device_approval()),
            "This profile does not need legacy chat approval"
        );
        if s.approving_chat_device {
            return Ok(());
        }
        let keys = s.owner_keys.clone().context("Profile signer unavailable")?;
        let relays = s.settings.relays.clone();
        let state = self.state.clone();
        let public_outbox_notify = self.public_outbox_notify.clone();
        let private_notify = self.private_notify.clone();
        let stopped = self.stopped.clone();
        s.approving_chat_device = true;
        s.error = None;
        s.revision += 1;
        runtime.spawn(async move {
            let result = identity::legacy_device_approval(&keys, &relays).await;
            let mut s = state.lock().unwrap();
            if stopped.load(Ordering::Acquire) {
                return;
            }
            s.approving_chat_device = false;
            let result = result.and_then(|proof| {
                ensure!(
                    relays == s.settings.relays,
                    "Message servers changed. Try again."
                );
                let chat = s.messaging.as_mut().context("Private chat unavailable")?;
                if !chat.needs_legacy_device_approval() {
                    ensure!(chat.can_send(), "This chat device has been removed");
                    return Ok(());
                }
                // Keep the exact proof queued across restarts before updating the
                // private engine. Delivery and relay acknowledgements run separately.
                s.store.queue_event(&proof)?;
                s.with_registration(|chat| chat.ingest_authorization(&proof))
                    .map_err(anyhow::Error::msg)
            });
            let succeeded = result.is_ok();
            if let Err(error) = result {
                s.error = Some(error.to_string());
            }
            s.revision += 1;
            drop(s);
            if succeeded {
                public_outbox_notify.notify_waiters();
                private_notify.notify_waiters();
            }
        });
        Ok(())
    }
    fn load_profile(&self, author: Option<String>) -> Result<()> {
        let author = author
            .map(|p| nostr::PublicKey::parse(&p).map(|p| p.to_hex()))
            .transpose()?;
        let runtime = self.runtime.lock().unwrap();
        let runtime = runtime.as_ref().context("App has closed")?;
        if let Some(author) = &author {
            profile_listings::start(runtime, self.state.clone(), author, false)?;
        }
        Self::spawn_profiles(runtime, self.state.clone(), author);
        Ok(())
    }
    fn cancel_followers(state: &mut State) {
        state.followers_request += 1;
        if let Some(cancel) = state.followers_cancel.take() {
            cancel.notify_one();
        }
        if let Some(profile) = state.profile.as_mut() {
            profile.followers_loading = false;
        }
    }
    fn load_profile_followers(&self, author: &str) -> Result<()> {
        let author = nostr::PublicKey::parse(author)?.to_hex();
        let runtime = self.runtime.lock().unwrap();
        let runtime = runtime.as_ref().context("App has closed")?;
        let (relays, cache, cancel, request) = {
            let mut s = self.state.lock().unwrap();
            anyhow::ensure!(!s.demo, "Followers are unavailable in offline preview");
            let profile = s.profile.as_ref().context("Open this profile first")?;
            anyhow::ensure!(profile.person.author == author, "This profile has changed");
            if profile.followers_loaded || profile.followers_loading {
                return Ok(());
            }
            Self::cancel_followers(&mut s);
            let cancel = Arc::new(Notify::new());
            s.followers_cancel = Some(cancel.clone());
            let profile = s.profile.as_mut().unwrap();
            profile.followers_loading = true;
            profile.followers_error = None;
            s.revision += 1;
            (
                s.settings.relays.clone(),
                s.profiles.clone(),
                cancel,
                s.followers_request,
            )
        };
        let state = self.state.clone();
        runtime.spawn(async move {
            let result = profiles::fetch_followers(relays, author.clone(), cache, cancel).await;
            let mut s = state.lock().unwrap();
            if s.followers_request != request
                || s.profile
                    .as_ref()
                    .is_none_or(|profile| profile.person.author != author)
            {
                return;
            }
            s.followers_cancel = None;
            match result {
                Ok(cache) => {
                    s.profiles.retain_from(&cache);
                    let previous = s.profile.as_ref().unwrap();
                    let mut profile = s.profiles.profile(&author);
                    profile.loading = previous.loading;
                    profile.error = previous.error.clone();
                    profile.followers_loaded = true;
                    s.profile = Some(profile);
                }
                Err(_) => {
                    let profile = s.profile.as_mut().unwrap();
                    profile.followers_loading = false;
                    profile.followers_error =
                        Some("Could not refresh followers. Try again when connected.".into());
                }
            }
            s.revision += 1;
        });
        Ok(())
    }
    fn load_profile_listings(&self, author: &str, more: bool) -> Result<()> {
        let author = nostr::PublicKey::parse(author)?.to_hex();
        let runtime = self.runtime.lock().unwrap();
        let runtime = runtime.as_ref().context("App has closed")?;
        profile_listings::start(runtime, self.state.clone(), &author, more)
    }
    fn spawn_profiles(runtime: &Runtime, state: Arc<Mutex<State>>, author: Option<String>) {
        let (relays, request, demo, public_cache, viewer) = {
            let mut s = state.lock().unwrap();
            s.profile_request += 1;
            Self::cancel_followers(&mut s);
            if let Some(author) = author.as_deref() {
                let mut profile = s.profiles.profile(author);
                profile.loading = !s.demo;
                if s.demo {
                    profile.error = Some("Profiles are unavailable in offline preview.".into());
                }
                s.profile = Some(profile);
            }
            s.revision += 1;
            (
                s.settings.relays.clone(),
                s.profile_request,
                s.demo,
                s.public_cache.clone(),
                s.owner,
            )
        };
        if demo {
            return;
        }
        runtime.spawn(async move {
            let result =
                profiles::fetch_viewer_context(relays, author.clone(), public_cache, Some(viewer))
                    .await;
            let mut s = state.lock().unwrap();
            if s.profile_request != request {
                return;
            }
            match result {
                Ok(cache) => {
                    s.profiles.retain_from(&cache);
                    if let Some(author) = author {
                        let mut profile = s.profiles.profile(&author);
                        if let Some(previous) = &s.profile {
                            profile.followers_loaded = previous.followers_loaded;
                            profile.followers_loading = previous.followers_loading;
                            profile.followers_error = previous.followers_error.clone();
                        }
                        s.profile = Some(profile);
                    }
                }
                Err(_) => {
                    if let Some(profile) = s.profile.as_mut() {
                        profile.loading = false;
                        profile.error = Some(
                            "Could not refresh this profile. Loaded connections may be incomplete."
                                .into(),
                        );
                    }
                }
            }
            s.revision += 1;
        });
    }
    fn contact(&self, author: &str, listing_id: Option<&str>) -> Result<()> {
        let author = nostr::PublicKey::parse(author)?;
        let mut s = self.state.lock().unwrap();
        if s.demo {
            bail!("Leave Preview to contact someone");
        }
        let mut enquired_listing = None;
        if let Some(listing_id) = listing_id {
            let event = s.store.event(listing_id)?;
            let parsed = listing::parse(&event, listing::now())?;
            anyhow::ensure!(
                parsed.external_order.is_none(),
                "The coordinator is not the buyer or seller"
            );
            if event.pubkey != author {
                bail!("Listing author does not match");
            }
            enquired_listing = Some(parsed);
        }
        s.messaging
            .as_mut()
            .context("Private messaging unavailable")?
            .open_contact(&author.to_hex())
            .map_err(anyhow::Error::msg)?;
        if let Some(parsed) = enquired_listing {
            s.record_home_signal(
                &parsed,
                home_linear::MarketSignalKind::Enquiry,
                None,
                listing::now(),
            );
        }
        // The existing anonymous private pump discovers signed owner/device
        // evidence. Opening a local conversation never waits for relay replies.
        s.error = None;
        s.status = "Private conversation opened".into();
        s.revision += 1;
        self.notify_private();
        Ok(())
    }
    fn accept_invite(&self, invite: &str) -> Result<()> {
        let mut s = self.state.lock().unwrap();
        if s.demo {
            bail!("Leave Preview to connect");
        }
        let accepted = s
            .messaging
            .as_mut()
            .context("Private messaging unavailable")?
            .accept_invite_locally(invite)
            .map_err(anyhow::Error::msg)?;
        s.error = None;
        s.status = if accepted {
            "Private conversation ready"
        } else {
            "Invitation saved · waiting for device approval"
        }
        .into();
        s.revision += 1;
        self.notify_private();
        Ok(())
    }

    fn plan_remote_search(&self, key: &str) -> Result<bool> {
        let (settings, generation, query, catalog, cancel) = {
            let mut s = self.state.lock().unwrap();
            if s.demo
                || !s.ai_search
                || s.query.trim().is_empty()
                || !s.settings.ai.enabled
                || ai::is_local(&s.settings.ai)
                || s.search_plan_applied
                || s.search_plan_locked
            {
                return Ok(true);
            }
            let visible = s.filtered_listings(listing::now())?;
            if visible.len() <= 12 {
                return Ok(true);
            }
            let catalog = search_plan::catalog(&visible);
            s.cancel_remote_ai();
            let cancel = Arc::new(Notify::new());
            s.remote_ai_cancel = Some(cancel.clone());
            (
                s.settings.ai.clone(),
                s.search_request,
                s.query.clone(),
                catalog,
                cancel,
            )
        };
        let handle = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("App has closed")?
            .handle()
            .clone();
        let result = handle.block_on(async {
            tokio::select! { biased;
                _ = cancel.notified() => None,
                value = tokio::time::timeout(std::time::Duration::from_secs(8), ai::plan(&settings,key,&query,&catalog)) => Some(value)
            }
        });
        let mut s = self.state.lock().unwrap();
        if s.search_request != generation
            || s.settings.ai != settings
            || !s.remote_ai_current(&cancel)
        {
            return Ok(false);
        }
        s.remote_ai_cancel = None;
        let terms = result
            .and_then(|result| result.ok())
            .and_then(|result| result.ok())
            .unwrap_or_default();
        if search_plan::apply(&mut s, generation, terms).is_err() {
            search_plan::apply(&mut s, generation, Vec::new())?;
        }
        if !s.search_terms.is_empty() && s.can_discover_search() {
            s.search_discovery.more();
        }
        s.revision += 1;
        self.notify_search();
        Ok(true)
    }

    fn curate(
        &self,
        key: &str,
        check: bool,
        sample: Option<ai::TestInput>,
        expected: Option<ai::TestProvider>,
        token: Option<String>,
    ) -> Result<()> {
        if !check && !self.plan_remote_search(key)? {
            return Ok(());
        }
        let (settings, original_settings, search, candidates, ai_check, cancel) = {
            let mut s = self.state.lock().unwrap();
            if check
                && sample.is_some()
                && (token
                    .as_ref()
                    .is_some_and(|value| s.ai_test_token.as_ref() != Some(value))
                    || expected
                        .as_ref()
                        .is_some_and(|value| !value.matches(&s.settings.ai)))
            {
                return Ok(());
            }
            if check && sample.is_some() && s.remote_ai_cancel.is_some() && !s.remote_ai_is_check {
                bail!("Stop the current search before testing.");
            }
            if check {
                s.ai_message = None;
                s.ai_test_result = None;
                if sample.is_none() {
                    s.error = None;
                }
                s.ai_check += 1;
                s.revision += 1;
            }
            if s.demo {
                bail!("Leave Preview to connect an AI provider");
            }
            if let Some(sample) = &sample {
                sample.validate()?;
                anyhow::ensure!(
                    !ai::is_local(&s.settings.ai),
                    "Use the on-device model in the native app"
                );
            }
            if !check && !s.settings.ai.enabled {
                bail!("Enable AI in settings first");
            }
            if !check && s.curation_prompt().is_none() {
                bail!("Enable home-feed filtering or enter an AI search");
            }
            let listings = if check {
                Vec::new()
            } else {
                s.filtered_listings(listing::now())?
            };
            let mut listings = listings;
            if !check {
                s.search_plan_locked = true;
                listings.retain(|listing| {
                    listing.external_order.is_none() && listing.relevance.is_none()
                });
                search_plan::prioritize(&mut listings, &s.search_terms);
            }
            let candidates = listings
                .into_iter()
                .take(12)
                .map(|l| {
                    let event_id = if !l.event_id.is_empty() {
                        l.event_id.clone()
                    } else {
                        s.store.event(&l.id)?.id.to_hex()
                    };
                    Ok((l, event_id))
                })
                .collect::<Result<Vec<_>>>()?;
            let mut ai = s.settings.ai.clone();
            ai.interests = s.curation_prompt().unwrap_or_default();
            ai.curate_feed = s.home_curation();
            if check {
                ai.enabled = true;
            }
            s.cancel_remote_ai();
            let cancel = Arc::new(Notify::new());
            s.remote_ai_cancel = Some(cancel.clone());
            s.remote_ai_is_check = check;
            (
                ai,
                s.settings.ai.clone(),
                (s.query.clone(), s.side.clone(), s.ai_search),
                candidates,
                s.ai_check,
                cancel,
            )
        };
        let handle = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("App has closed")?
            .handle()
            .clone();
        if check {
            let started = std::time::Instant::now();
            let result = handle.block_on(async {
                tokio::select! { biased;
                    _ = cancel.notified() => None,
                    result = async {
                        if let Some(sample) = &sample { ai::test(&settings,key,sample).await.map(Some) }
                        else { ai::probe(&settings,key).await.map(|()| None) }
                    } => Some(result)
                }
            });
            let Some(result) = result else {
                return Ok(());
            };
            let mut s = self.state.lock().unwrap();
            if s.settings.ai != original_settings
                || s.ai_check != ai_check
                || !s.remote_ai_current(&cancel)
            {
                return Ok(());
            }
            s.remote_ai_cancel = None;
            s.remote_ai_is_check = false;
            if sample.is_some() {
                s.ai_test_result = Some(ai::TestResult {
                    matched: result.as_ref().ok().copied().flatten(),
                    elapsed_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
                    provider: settings.provider.clone(),
                    model: settings.model.clone(),
                    error: result.is_err().then(|| {
                        "Test failed. Check the provider settings and try again.".to_owned()
                    }),
                });
                s.revision += 1;
                return Ok(());
            }
            match result {
                Ok(_) => {
                    let message = format!("Model connected · {} ms", started.elapsed().as_millis());
                    s.ai_message = Some(message.clone());
                    s.status = message;
                    s.error = None;
                }
                Err(_) => {
                    // Provider responses and validation errors may contain user
                    // input. Keep the durable UI result independent and generic.
                    let message =
                        "Connection test failed. Check the provider settings and try again."
                            .to_owned();
                    s.ai_message = Some(message.clone());
                    s.error = Some(message);
                }
            }
            s.revision += 1;
            return Ok(());
        }
        if settings.interests.trim().is_empty() {
            bail!("Type what you are looking for in the search field");
        }
        let mut count = 0;
        let mut reviews = ai::ReviewBatch::default();
        for (l, event_id) in candidates {
            let result = handle.block_on(async {
                tokio::select! { biased; _ = cancel.notified() => None, result = reviews.classify(&settings, key, &l) => Some(result) }
            });
            let Some(result) = result else {
                return Ok(());
            };
            let mut s = self.state.lock().unwrap();
            // A settings change invalidates in-flight decisions.
            if s.settings.ai != original_settings
                || (s.query.clone(), s.side.clone(), s.ai_search) != search
                || !s.remote_ai_current(&cancel)
            {
                return Ok(());
            }
            match result {
                Ok(decision) => {
                    s.store.relevance(&l.id, &event_id, &decision)?;
                    count += 1;
                }
                Err(error) => {
                    s.remote_ai_cancel = None;
                    s.error = Some(error.to_string());
                    s.status = "Curation paused · all listings remain available".into();
                    s.revision += 1;
                    return Ok(());
                }
            }
        }
        let mut s = self.state.lock().unwrap();
        if !s.remote_ai_current(&cancel) {
            return Ok(());
        }
        s.remote_ai_cancel = None;
        s.status = format!("Reviewed {count} listings");
        s.error = None;
        s.revision += 1;
        Ok(())
    }
    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        {
            let mut s = self.state.lock().unwrap();
            s.cancel_remote_ai();
            Self::cancel_followers(&mut s);
            s.rates_notify.notify_waiters();
            if let Some(feed) = s.profile_listings.as_ref() {
                feed.cancel();
            }
            if let Some(session) = s.variations.as_ref() {
                session.cancel();
            }
        }
        self.notify_all();
        if let Some(runtime) = self.runtime.lock().unwrap().take() {
            runtime.shutdown_background();
        }
        // Release the private writer lock before opening another secure account.
        self.state.lock().unwrap().messaging = None;
    }
    pub fn ingest_event(&self, event: &nostr::Event) -> Result<bool> {
        let mut s = self.state.lock().unwrap();
        let is_collection = matches!(event.kind.as_u16(), collections::KIND | 5);
        let changed = match event.kind.as_u16() {
            collections::KIND => s
                .store
                .ingest_collection(event, listing::now(), false, None)?,
            5 => s.store.ingest_collection_deletion(event, listing::now())?,
            _ => s.store.ingest(event, listing::now(), false)?,
        };
        if changed {
            if is_collection {
                s.revision += 1;
                if let Some(feed) = &s.profile_listings {
                    feed.collection_changed();
                }
            } else {
                s.note_listings_changed();
            }
        }
        Ok(changed)
    }
}
impl Drop for Market {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn generate_secret_key() -> String {
    Keys::generate().secret_key().to_secret_hex()
}

fn seed_preview(state: &mut State) -> Result<()> {
    let samples = [
        (
            "A little more green",
            "Large monstera, happy and healthy. Comes with its terracotta pot.",
            "offer",
            "24",
            "Home",
            "Helsinki",
        ),
        (
            "The everyday camera",
            "A well-loved mirrorless camera. Ready for its next adventure.",
            "offer",
            "280",
            "Photography",
            "Espoo",
        ),
        (
            "A ride across town",
            "Looking for someone to bring a small desk home this Saturday.",
            "request",
            "35",
            "Transport",
            "Helsinki",
        ),
        (
            "Music, everywhere",
            "Comfortable wireless headphones with the original case.",
            "offer",
            "85",
            "Electronics",
            "Tampere",
        ),
        (
            "Made for slow Sundays",
            "A comfortable reading chair in warm oak and woven fabric.",
            "offer",
            "120",
            "Home",
            "Turku",
        ),
        (
            "Your next city bike",
            "A simple city bicycle, recently serviced and ready to go.",
            "offer",
            "160",
            "Outdoors",
            "Helsinki",
        ),
        (
            "An extra pair of hands",
            "Need help putting together a bookshelf. Tools provided.",
            "request",
            "45",
            "Help",
            "Espoo",
        ),
        (
            "Coffee worth waking for",
            "Manual coffee grinder in excellent condition.",
            "offer",
            "40",
            "Home",
            "Helsinki",
        ),
    ];
    let preview_keys = Keys::new(SecretKey::from_slice(&[1u8; 32])?);
    let now = listing::now();
    let mut prepared = Vec::with_capacity(samples.len());
    for (i, (title, description, side, price, category, location)) in samples.iter().enumerate() {
        let d = Draft {
            coordinates: None,
            title: (*title).into(),
            description: (*description).into(),
            side: (*side).into(),
            price: (*price).into(),
            currency: "EUR".into(),
            delivery_cost: String::new(),
            location: (*location).into(),
            category: (*category).into(),
            tags: Vec::new(),
            escrow: None,
            service_areas: None,
            image_url: None,
            photos: Vec::new(),
            expires_at: None,
        };
        let event = listing::build(
            &preview_keys,
            &d,
            &format!("preview-{i}"),
            now - i as u64 * 600,
            false,
        )?;
        prepared.push(store::PreparedListing::parse(&event, now)?);
    }
    state.store.ingest_batch(prepared)?;
    Ok(())
}
#[cfg(not(target_os = "ios"))]
pub mod updater;

/// QR modules for short text such as an invitation link; `None` without QR support or when too long.
fn qr_modules(text: &str) -> Option<Vec<Vec<bool>>> {
    #[cfg(feature = "cashu-wallet")]
    {
        let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
        Some(
            (0..code.width())
                .map(|y| {
                    (0..code.width())
                        .map(|x| code[(x, y)] == qrcode::Color::Dark)
                        .collect()
                })
                .collect(),
        )
    }
    #[cfg(not(feature = "cashu-wallet"))]
    {
        let _ = text;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{Kind, PublicKey};

    #[test]
    fn a_restored_profile_can_be_reached_as_soon_as_its_device_is_approved() {
        let (owner, device) = (Keys::generate(), Keys::generate());
        let directory = tempfile::tempdir().unwrap();
        store::Store::open(&directory.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let app = Market::open_identity(
            directory.path(),
            owner.public_key(),
            Some(owner.clone()),
            device.clone(),
            None,
            false,
        )
        .unwrap();
        let contacts = |state: &State| {
            let invite = Kind::from(iris_chat_protocol::INVITE_EVENT_KIND as u16);
            let queued = state.store.pending().unwrap();
            queued
                .into_iter()
                .filter(|e| e.kind == invite)
                .collect::<Vec<_>>()
        };
        let roster = |devices: &[PublicKey], at| {
            identity::prepare_registration(owner.public_key(), devices[0], &[], at)
                .unwrap()
                .sign_with_keys(&owner)
                .unwrap()
        };
        let mut state = app.state.lock().unwrap();
        let time = nostr::Timestamp::now().as_secs();
        assert!(state.receive_private(&roster(&[Keys::generate().public_key()], time - 1)));
        assert!(
            contacts(&state).is_empty(),
            "this device is not approved yet"
        );
        let approval = roster(&[device.public_key()], time);
        let sender = app.public_outbox_notify.clone();
        let woken = sender.notified();
        tokio::pin!(woken);
        assert!(!woken.as_mut().enable());
        assert!(state.receive_private(&approval));
        assert!(woken.enable(), "it goes out now, not after a restart");
        let queued = contacts(&state);
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].pubkey, device.public_key());
        state.store.acknowledge(&queued[0].id.to_hex()).unwrap();
        state.receive_private(&approval);
        assert!(contacts(&state).is_empty(), "said once");
        assert!(!state.messaging.as_ref().unwrap().has_other_devices());
        let both = identity::prepare_registration(
            owner.public_key(),
            Keys::generate().public_key(),
            std::slice::from_ref(&approval),
            time,
        )
        .unwrap()
        .sign_with_keys(&owner)
        .unwrap();
        assert!(state.receive_private(&both));
        assert!(state.messaging.as_ref().unwrap().has_other_devices());
        drop(state);
        app.shutdown();
    }

    #[test]
    fn whoever_takes_money_back_tells_the_others_at_once() {
        let dir = tempfile::tempdir().unwrap();
        store::Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let app = Market::open_fresh(dir.path(), &generate_secret_key()).unwrap();
        let call = |value: serde_json::Value| app.command(&value.to_string()).unwrap();
        call(serde_json::json!({"type":"update_profile","name":"Bea"}));
        let sender = app.private_notify.clone();
        let woken = sender.notified();
        tokio::pin!(woken);
        assert!(!woken.as_mut().enable());
        call(
            serde_json::json!({"type":"found_money","token":"cashuBcode","found":"kept","came":9}),
        );
        assert!(
            woken.enable(),
            "it goes out now, not when something else does"
        );
        app.shutdown();
    }

    #[test]
    fn a_new_listing_that_the_filters_hide_still_says_when_it_has_gone_out() {
        let dir = tempfile::tempdir().unwrap();
        store::Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let app = Market::open_fresh(dir.path(), &generate_secret_key()).unwrap();
        let call = |value: serde_json::Value| -> serde_json::Value {
            serde_json::from_str(&app.command(&value.to_string()).unwrap()).unwrap()
        };
        call(serde_json::json!({"type":"update_profile","name":"Bea"}));
        call(serde_json::json!({"type":"set_filter","query":"","side":"offer"}));
        let publish = |title: &str, side: &str, category: &str| {
            call(
                serde_json::json!({"type":"publish","draft":{"title":title,"description":"","side":side,
                "price":"20","currency":"EUR","location":"","category":category,"image_url":"","tags":[]}}),
            )
        };
        let state = publish("Garden chair", "request", "other");
        let id = state["published"]["id"].clone();
        assert_eq!(
            state["listings"],
            serde_json::json!([]),
            "Home shows what is for sale"
        );
        assert_eq!(state["opened"][0]["id"], id);
        assert_eq!(state["opened"][0]["delivery"], "queued");
        {
            let mut state = app.state.lock().unwrap();
            for event in state.store.pending().unwrap() {
                state.store.acknowledge(&event.id.to_hex()).unwrap();
            }
            state.revision += 1;
        }
        let state: serde_json::Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
        assert_eq!(state["opened"][0]["delivery"], "published");
        app.shutdown();
    }

    #[test]
    fn whoever_looks_for_a_driver_finds_their_own_service_last() {
        let dir = tempfile::tempdir().unwrap();
        store::Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let (me, driver) = (Keys::generate(), Keys::generate());
        let app = Market::open(dir.path(), &me.secret_key().to_secret_hex(), false).unwrap();
        for (who, at) in [(&driver, 1), (&me, 2)] {
            let draft: Draft = serde_json::from_value(
                serde_json::json!({"title":"Rides in town","description":"",
                "side":"offer","price":"20","currency":"EUR","location":"","category":"transport",
                "image_url":"","tags":["passenger"]}),
            )
            .unwrap();
            let event =
                listing::build(who, &draft, "rides", listing::now() - 10 + at, false).unwrap();
            app.ingest_event(&event).unwrap();
        }
        let found = |query: &str| -> Vec<bool> {
            let filter = serde_json::json!({"type":"set_filter","query":query,"side":"all","network_only":false});
            app.command(&filter.to_string()).unwrap();
            app.command(&serde_json::json!({"type":"set_sort","sort":"newest"}).to_string())
                .unwrap();
            let mut state = app.state.lock().unwrap();
            let listings = state.snapshot().unwrap().listings;
            listings.iter().map(|listing| listing.mine).collect()
        };
        assert_eq!(found("ride"), [false, true]);
        assert_eq!(found(""), [true, false], "elsewhere the newest comes first");
        app.shutdown();
    }

    #[test]
    #[ignore = "local performance harness"]
    fn perf_baseline_snapshot_and_ingest() {
        use std::time::Instant;
        let dir = tempfile::tempdir().unwrap();
        store::Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let owner = Keys::generate();
        let sellers: Vec<Keys> = (0..30).map(|_| Keys::generate()).collect();
        let now = listing::now();
        let mut events = Vec::with_capacity(300);
        for i in 0..300usize {
            let seller = &sellers[i % sellers.len()];
            let mut tags = vec!["vintage".to_owned(), "handmade".to_owned()];
            if i == 0 {
                tags.push("escrow-provider".to_owned());
            }
            let d = Draft {
                coordinates: Some([24.94, 60.17]),
                title: format!("Item number {} oak lamp", i % 150),
                description: format!("Well kept item {i} available for local pickup."),
                side: "offer".into(),
                price: format!("{}", 10 + (i % 90)),
                currency: if i % 2 == 0 { "EUR" } else { "USD" }.into(),
                delivery_cost: "5".into(),
                location: "Helsinki".into(),
                category: "Home".into(),
                tags,
                escrow: None,
                service_areas: None,
                image_url: Some(format!("https://cdn.example.com/photo-{}.jpg", i % 60)),
                photos: vec![format!("https://cdn.example.com/extra-{}.jpg", i % 60)],
                expires_at: None,
            };
            events.push(
                listing::build(
                    seller,
                    &d,
                    &format!("item-{i}"),
                    now - (i as u64) * 60,
                    false,
                )
                .unwrap(),
            );
        }

        let t_ingest = Instant::now();
        {
            let mut store = store::Store::open(&dir.path().join("market.sqlite")).unwrap();
            let mut settings = store.settings().unwrap();
            settings.relays.clear();
            store.save_settings(&settings).unwrap();
            for event in &events {
                store.ingest(event, now, false).unwrap();
            }
        }
        let ingest_ms = t_ingest.elapsed().as_secs_f64() * 1000.0;

        let app = Market::open(dir.path(), &owner.secret_key().to_secret_hex(), false).unwrap();
        {
            let mut s = app.state.lock().unwrap();
            s.network_only = false;
            for (idx, seller) in sellers.iter().enumerate() {
                let meta = nostr::EventBuilder::new(
                    Kind::Metadata,
                    format!(
                        r#"{{"name":"Seller {idx}","picture":"https://cdn.example.com/avatar-{idx}.jpg"}}"#
                    ),
                )
                .sign_with_keys(seller)
                .unwrap();
                let _ = s.profiles.ingest(meta);
            }
            s.revision += 1;
        }

        // Let offline startup tasks settle before timing so the benchmark runs under quiet conditions.
        let settle = Instant::now();
        while settle.elapsed() < std::time::Duration::from_millis(500) {
            if app.state.lock().unwrap().status.starts_with("Offline") {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        std::thread::sleep(std::time::Duration::from_millis(20));

        // Cold snapshot (populates caches)
        let t_cold = Instant::now();
        let first_json = app.snapshot().unwrap();
        let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

        // 20 warm snapshot rebuilds (forcing rebuild via revision bump)
        let t_rebuild = Instant::now();
        for _ in 0..20 {
            app.state.lock().unwrap().revision += 1;
            let _ = app.snapshot().unwrap();
        }
        let rebuild_ms = t_rebuild.elapsed().as_secs_f64() * 1000.0;

        // 100 unchanged polls (snapshot vs snapshot_if_changed)
        let current_json = app.snapshot().unwrap();
        let current_val: serde_json::Value = serde_json::from_str(&current_json).unwrap();
        let rev = current_val["revision"].as_u64().unwrap();
        let t_poll = Instant::now();
        for _ in 0..100 {
            let _ = app.snapshot().unwrap();
        }
        let poll_ms = t_poll.elapsed().as_secs_f64() * 1000.0;

        let t_poll_if = Instant::now();
        for _ in 0..100 {
            assert!(app.snapshot_if_changed(rev).unwrap().is_none());
        }
        let poll_if_ms = t_poll_if.elapsed().as_secs_f64() * 1000.0;

        // 20 escrow_price lookups
        let provider_hex = sellers[0].public_key().to_hex();
        let t_escrow = Instant::now();
        for _ in 0..20 {
            let p = app.escrow_price(&provider_hex).unwrap();
            assert!(p.contains("price"));
        }
        let escrow_ms = t_escrow.elapsed().as_secs_f64() * 1000.0;

        // Batch ingest 300 listings into a fresh Store in one transaction + warm snapshot
        let batch_dir = tempfile::tempdir().unwrap();
        let t_batch_parse = Instant::now();
        let prepared: Vec<_> = events
            .iter()
            .map(|e| store::PreparedListing::parse(e, now).unwrap())
            .collect();
        let batch_parse_ms = t_batch_parse.elapsed().as_secs_f64() * 1000.0;
        let t_batch_db = Instant::now();
        {
            let mut bstore = store::Store::open(&batch_dir.path().join("market.sqlite")).unwrap();
            let inserted = bstore.ingest_batch(prepared).unwrap();
            assert_eq!(inserted, events.len());
            // Cache is already warm immediately after ingest_batch:
            assert_eq!(
                bstore
                    .listings(&owner.public_key().to_hex(), now)
                    .unwrap()
                    .len(),
                events.len()
            );
        }
        let batch_db_ms = t_batch_db.elapsed().as_secs_f64() * 1000.0;

        eprintln!(
            "PERF_AFTER: json_bytes={} ingest_300={:.2}ms batch_db_300={:.2}ms (parse={:.2}ms) cold_snap={:.2}ms rebuild_20x={:.2}ms ({:.2}ms/ea) poll_100x={:.2}ms poll_if_changed_100x={:.4}ms escrow_price_20x={:.2}ms",
            first_json.len(),
            ingest_ms,
            batch_db_ms,
            batch_parse_ms,
            cold_ms,
            rebuild_ms,
            rebuild_ms / 20.0,
            poll_ms,
            poll_if_ms,
            escrow_ms,
        );
        app.shutdown();
    }

    #[test]
    fn snapshot_if_changed_skips_unchanged_and_returns_on_mutation() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Keys::generate();
        let app = Market::open(dir.path(), &owner.secret_key().to_secret_hex(), true).unwrap();
        let first = app.snapshot().unwrap();
        let rev = serde_json::from_str::<serde_json::Value>(&first).unwrap()["revision"]
            .as_u64()
            .unwrap();
        // Same revision while cache is valid: returns None with no JSON clone.
        assert!(app.snapshot_if_changed(rev).unwrap().is_none());
        // Different revision while cache is valid: returns cached JSON immediately.
        assert_eq!(
            app.snapshot_if_changed(rev.wrapping_add(1))
                .unwrap()
                .as_deref(),
            Some(first.as_str())
        );
        // Mutation bumps revision: returns fresh JSON.
        let updated = app
            .command(r#"{"type":"set_sort","sort":"newest"}"#)
            .unwrap();
        let next_rev = serde_json::from_str::<serde_json::Value>(&updated).unwrap()["revision"]
            .as_u64()
            .unwrap();
        assert!(next_rev > rev);
        let returned = app.snapshot_if_changed(rev).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&returned).unwrap()["sort"],
            "newest"
        );
        assert!(app.snapshot_if_changed(next_rev).unwrap().is_none());
        // Cache validity expiry without any effective JSON change still returns None.
        app.state
            .lock()
            .unwrap()
            .cached_snapshot
            .as_mut()
            .unwrap()
            .valid_until = 0;
        assert!(app.snapshot_if_changed(next_rev).unwrap().is_none());

        // Expiring listing: cached snapshot caps valid_until at expires_at,
        // Save invalidates cache, and evaluating at expires_at removes it without sleeping.
        let seller = Keys::generate();
        let now = listing::now();
        let expiring = Draft {
            coordinates: None,
            title: "Short-lived lamp".into(),
            description: "Expires soon".into(),
            side: "offer".into(),
            price: "15".into(),
            currency: "EUR".into(),
            delivery_cost: String::new(),
            location: "Helsinki".into(),
            category: "Home".into(),
            tags: Vec::new(),
            escrow: None,
            service_areas: None,
            image_url: None,
            photos: Vec::new(),
            expires_at: Some(now + 10),
        };
        {
            let mut s = app.state.lock().unwrap();
            s.network_only = false;
            s.revision += 1;
        }
        app.ingest_event(&listing::build(&seller, &expiring, "soon", now, false).unwrap())
            .unwrap();
        let before = app.snapshot().unwrap();
        assert_eq!(before, app.snapshot().unwrap());
        let id = format!("{}:soon", seller.public_key().to_hex());
        let before_val: serde_json::Value = serde_json::from_str(&before).unwrap();
        assert!(
            before_val["listings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|l| l["id"] == id)
        );
        let valid_until = app
            .state
            .lock()
            .unwrap()
            .cached_snapshot
            .as_ref()
            .unwrap()
            .valid_until;
        assert!(valid_until <= now + 10);
        let saved = app
            .command(&serde_json::json!({"type":"save","id":id}).to_string())
            .unwrap();
        assert_ne!(saved, before);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&saved).unwrap()["saved_count"],
            1
        );
        let (expired_view, _) = app.state.lock().unwrap().build_snapshot(now + 10).unwrap();
        assert!(!expired_view.listings.iter().any(|l| l.id == id));
        assert_eq!(expired_view.saved_count, 0);
        app.shutdown();
    }
}
