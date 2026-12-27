//! Bounded, resumable public discovery. Each relay/filter owns its own cursor.
use crate::{State, listing};
use nostr::{Filter, JsonUtil, Kind, Timestamp};
use nostr_pubsub::{
    EventSource, HistoryCursor, HistoryPage, HistoryPageCompletion, HistoryPageStatus, QueryEvent,
    SOURCE_PRIORITY_RELAY, SourceId, VerifiedEvent,
};
use nostr_pubsub_relay::RelayEventBus;
use nostr_sdk::{RelayMessage, RelayPoolNotification};
use serde::Serialize;
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, Semaphore};

#[derive(Default)]
struct WakeProbe {
    #[cfg(test)]
    counter: Option<Arc<AtomicUsize>>,
}

impl WakeProbe {
    fn record(&self) {
        #[cfg(test)]
        if let Some(counter) = &self.counter {
            counter.fetch_add(1, Ordering::AcqRel);
        }
    }

    #[cfg(test)]
    fn counting(counter: Arc<AtomicUsize>) -> Self {
        Self {
            counter: Some(counter),
        }
    }
}

const PAGE_SIZE: usize = 300;
const DEFAULT_PAGE_TIMEOUT_MS: u64 = 2_000;
const MAX_EVENTS: usize = 1800;
const MAX_DELIVERIES: usize = 6000;
const MAX_BYTES: usize = 8 * 1024 * 1024;
const COMMIT_BATCH: usize = 32;

#[derive(Debug, Default, Clone, Serialize)]
pub struct Status {
    pub loading: bool,
    pub has_more: bool,
}
struct Entry {
    cursor: HistoryCursor,
    active: Option<HistoryPage>,
    done: bool,
}
pub(crate) struct Discovery {
    generation: u64,
    attempt: u64,
    stopped: bool,
    status: Status,
    cursors: HashMap<(String, String), Entry>,
    next_branch: HashMap<String, usize>,
    page_timeout_ms: u64,
    page_size: usize,
}
impl Default for Discovery {
    fn default() -> Self {
        Self {
            generation: 0,
            attempt: 0,
            stopped: false,
            status: Status::default(),
            cursors: HashMap::new(),
            next_branch: HashMap::new(),
            page_timeout_ms: DEFAULT_PAGE_TIMEOUT_MS,
            page_size: PAGE_SIZE,
        }
    }
}
impl Discovery {
    pub fn status(&self) -> Status {
        self.status.clone()
    }
    pub fn set_tuning(&mut self, page_timeout_ms: u64, page_size: usize) {
        self.page_timeout_ms = page_timeout_ms.max(20);
        self.page_size = page_size.clamp(1, PAGE_SIZE);
    }
    pub fn restart(&mut self, generation: u64, has_query: bool) {
        let page_timeout_ms = self.page_timeout_ms;
        let page_size = self.page_size;
        *self = Self {
            generation,
            attempt: 1,
            status: Status {
                loading: has_query,
                has_more: has_query,
            },
            page_timeout_ms,
            page_size,
            ..Self::default()
        };
    }
    fn finish_active(&mut self) {
        for entry in self.cursors.values_mut() {
            if let Some(page) = entry.active.take() {
                entry
                    .cursor
                    .finish_page(page.token, HistoryPageCompletion::Partial);
            }
        }
    }
    pub fn more(&mut self) {
        self.finish_active();
        self.attempt = self.attempt.wrapping_add(1);
        self.stopped = false;
        self.status.loading = true;
    }
    pub fn stop(&mut self) {
        self.finish_active();
        self.attempt = self.attempt.wrapping_add(1);
        self.stopped = true;
        self.status.loading = false;
    }
}
#[derive(Clone, PartialEq, Eq)]
struct Request {
    generation: u64,
    attempt: u64,
    query: String,
    relays: Vec<String>,
    terms: Vec<String>,
}
impl Request {
    fn current(&self, s: &State) -> bool {
        s.search_request == self.generation
            && s.search_discovery.generation == self.generation
            && s.search_discovery.attempt == self.attempt
            && !s.search_discovery.stopped
            && s.settings.relays == self.relays
    }
}
#[derive(Default)]
struct Budget {
    seen: HashSet<nostr::EventId>,
    bytes: usize,
    deliveries: usize,
    exhausted: bool,
}
#[cfg(test)]
fn ingest_locked(s: &mut State, budget: &mut Budget, event: &nostr::Event) {
    if budget.seen.contains(&event.id) {
        return;
    }
    budget.bytes = budget.bytes.saturating_add(event.as_json().len());
    if budget.bytes > MAX_BYTES || budget.seen.len() >= MAX_EVENTS {
        budget.exhausted = true;
        return;
    }
    budget.seen.insert(event.id);
    if let Ok(true) = s.store.ingest(event, listing::now(), false) {
        s.note_listings_changed();
    }
}
fn literal_tags(query: &str) -> Vec<String> {
    let mut tags = Vec::new();
    for word in query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
    {
        if !tags.iter().any(|tag| tag == word) {
            tags.push(word.to_owned());
        }
        if tags.len() == 6 {
            break;
        }
    }
    let services: Vec<_> = tags
        .iter()
        .filter_map(|word| crate::orders::transport_search_tag(word))
        .map(str::to_owned)
        .collect();
    for tag in services {
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    tags
}

type Spellings = HashMap<String, HashMap<String, usize>>;

/// Keep the original filter terms and their priority, then add bounded exact spellings.
fn extend_spellings(tags: &mut Vec<String>, keys: &[String], observed: &Spellings) {
    for key in keys {
        if let Some(counts) = observed.get(key) {
            let mut spellings: Vec<_> = counts.iter().collect();
            spellings.sort_by(|a, b| b.1.cmp(a.1).then(a.0.cmp(b.0)));
            for (spelling, _) in spellings.into_iter().take(3) {
                if tags.len() >= 16 {
                    return;
                }
                if !tags.contains(spelling) {
                    tags.push(spelling.clone());
                }
            }
        }
    }
}

fn filters(request: &Request, store: &crate::store::Store, page_size: usize) -> Vec<Filter> {
    let base = Filter::new()
        .kind(Kind::Custom(listing::LISTING_KIND))
        .limit(page_size);
    let normalized = request.query.trim().to_lowercase();
    let mut tags = literal_tags(&normalized);
    let mut literals = vec![normalized.clone()];
    literals.extend_from_slice(&tags);
    let planned: Vec<_> = request.terms.iter().map(|t| t.to_lowercase()).collect();
    let keys = literals.iter().chain(&planned).cloned().collect();
    let observed = store
        .relay_spellings(listing::now(), &keys)
        .unwrap_or_default();
    extend_spellings(&mut tags, &literals, &observed);
    let mut result = vec![base.clone()];
    if !tags.is_empty() {
        result.push(base.clone().hashtags(tags));
        result.push(base.clone().search(normalized));
    }
    if !request.terms.is_empty() {
        let mut terms = request.terms.clone();
        extend_spellings(&mut terms, &planned, &observed);
        result.push(base.hashtags(terms));
    }
    result
}
fn order_filter(page_size: usize) -> Filter {
    Filter::new()
        .kind(Kind::Custom(listing::P2P_KIND))
        .custom_tag(
            nostr::SingleLetterTag::lowercase(nostr::Alphabet::Z),
            "order",
        )
        .limit(page_size)
}
const ORDER_RELAY: &str = "wss://relay.mostro.network";

fn sources(
    request: &Request,
    classifieds: &[Filter],
    page_size: usize,
) -> Vec<(String, Arc<Vec<Filter>>)> {
    let latest = order_filter(page_size);
    let pending = latest.clone().custom_tag(
        nostr::SingleLetterTag::lowercase(nostr::Alphabet::S),
        "pending",
    );
    let orders = Arc::new(vec![pending, latest]);
    let mut normal = classifieds.to_vec();
    let bitcoin =
        crate::literal_search::matches_literal_search("bitcoin btc sats satoshis", &request.query);
    // Lead with current quotes on Bitcoin searches while preserving regular discovery on other queries.
    let position = if bitcoin { 0 } else { normal.len() };
    normal.splice(position..position, orders.iter().cloned());
    let normal = Arc::new(normal);
    let mut urls = HashSet::new();
    let mut sources: Vec<_> = request
        .relays
        .iter()
        .filter(|url| urls.insert(url.trim_end_matches('/')))
        .map(|url| (url.clone(), normal.clone()))
        .collect();
    let defaults = crate::model::Settings::default().relays;
    if urls.len() == defaults.len()
        && defaults
            .iter()
            .all(|r| urls.contains(r.trim_end_matches('/')))
    {
        // Only public order filters go to the additional relay, never the search text.
        sources.insert(0, (ORDER_RELAY.to_string(), orders));
    }
    sources
}
#[cfg(test)]
fn admit(
    state: &Arc<Mutex<State>>,
    request: &Request,
    key: &(String, String),
    page: &HistoryPage,
    budget: &Mutex<Budget>,
    event: VerifiedEvent,
) {
    let mut s = state.lock().unwrap();
    if !request.current(&s) {
        return;
    }
    let received = QueryEvent {
        event,
        source: EventSource::relay(key.0.clone()),
        priority: SOURCE_PRIORITY_RELAY,
    };
    let mut budget = budget.lock().unwrap();
    budget.deliveries += 1;
    if budget.deliveries > MAX_DELIVERIES {
        budget.exhausted = true;
        return;
    }
    let Some(entry) = s.search_discovery.cursors.get_mut(key) else {
        return;
    };
    // Record this relay's raw verified page evidence BEFORE global cache dedup.
    if !entry.cursor.observe(page.token, &received) {
        return;
    }
    ingest_locked(&mut s, &mut budget, received.event.as_event());
}

fn admit_batch(
    state: &Arc<Mutex<State>>,
    request: &Request,
    key: &(String, String),
    page: &HistoryPage,
    budget: &Mutex<Budget>,
    batch: &mut Vec<(VerifiedEvent, Option<crate::store::PreparedListing>)>,
) {
    if batch.is_empty() {
        return;
    }
    let mut s = state.lock().unwrap();
    if !request.current(&s) {
        batch.clear();
        return;
    }
    let mut to_ingest = Vec::with_capacity(batch.len());
    {
        let mut budget = budget.lock().unwrap();
        let Some(entry) = s.search_discovery.cursors.get_mut(key) else {
            batch.clear();
            return;
        };
        for (event, prepared) in batch.drain(..) {
            budget.deliveries += 1;
            if budget.deliveries > MAX_DELIVERIES {
                budget.exhausted = true;
                break;
            }
            let received = QueryEvent {
                event,
                source: EventSource::relay(key.0.clone()),
                priority: SOURCE_PRIORITY_RELAY,
            };
            // Record this relay's raw verified page evidence BEFORE global cache dedup.
            if !entry.cursor.observe(page.token, &received) {
                continue;
            }
            let inner = received.event.as_event();
            if budget.seen.contains(&inner.id) {
                continue;
            }
            let raw_len = prepared
                .as_ref()
                .map_or_else(|| inner.as_json().len(), |p| p.raw.len());
            budget.bytes = budget.bytes.saturating_add(raw_len);
            if budget.bytes > MAX_BYTES || budget.seen.len() >= MAX_EVENTS {
                budget.exhausted = true;
                break;
            }
            budget.seen.insert(inner.id);
            if let Some(prepared) = prepared {
                to_ingest.push(prepared);
            }
        }
    }
    if !to_ingest.is_empty() && s.store.ingest_batch(to_ingest).unwrap_or(0) > 0 {
        s.note_listings_changed();
    }
}

#[allow(clippy::too_many_arguments)]
async fn read_page(
    bus: &RelayEventBus,
    state: &Arc<Mutex<State>>,
    request: &Request,
    key: &(String, String),
    page: &HistoryPage,
    budget: &Mutex<Budget>,
    deadline: tokio::time::Instant,
    page_timeout: Duration,
    notify: &Notify,
    stopped: &AtomicBool,
) -> (HistoryPageCompletion, bool) {
    if !request.current(&state.lock().unwrap()) {
        return (HistoryPageCompletion::Partial, false);
    }
    let mut notifications = bus.client().notifications();
    let output = tokio::time::timeout_at(
        deadline,
        bus.client()
            .subscribe_to([key.0.as_str()], page.filter.clone(), None),
    )
    .await;
    let Ok(Ok(output)) = output else {
        return (HistoryPageCompletion::Partial, false);
    };
    if output.success.is_empty() {
        return (HistoryPageCompletion::Partial, false);
    }
    let id = output.val;
    let page_deadline = deadline.min(tokio::time::Instant::now() + page_timeout);
    let mut complete = HistoryPageCompletion::Partial;
    let mut unsupported = false;
    let mut pending: Vec<(VerifiedEvent, Option<crate::store::PreparedListing>)> =
        Vec::with_capacity(COMMIT_BATCH);
    let handle_notification = |received: RelayPoolNotification,
                               pending: &mut Vec<(
        VerifiedEvent,
        Option<crate::store::PreparedListing>,
    )>,
                               complete: &mut HistoryPageCompletion,
                               unsupported: &mut bool|
     -> bool {
        match received {
            RelayPoolNotification::Message {
                message:
                    RelayMessage::Event {
                        subscription_id,
                        event,
                    },
                ..
            } if subscription_id.as_ref() == &id => {
                if let Ok(verified) = VerifiedEvent::try_from(event.into_owned()) {
                    let prepared =
                        crate::store::PreparedListing::parse_verified(&verified, listing::now())
                            .ok();
                    pending.push((verified, prepared));
                }
                false
            }
            RelayPoolNotification::Message {
                message: RelayMessage::EndOfStoredEvents(subscription_id),
                ..
            } if subscription_id.as_ref() == &id => {
                *complete = HistoryPageCompletion::Complete;
                true
            }
            RelayPoolNotification::Message {
                message:
                    RelayMessage::Closed {
                        subscription_id, ..
                    },
                ..
            } if subscription_id.as_ref() == &id => {
                *unsupported = page.filter.search.is_some();
                true
            }
            _ => false,
        }
    };
    loop {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if stopped.load(Ordering::Acquire)
            || !request.current(&state.lock().unwrap())
            || budget.lock().unwrap().exhausted
        {
            break;
        }
        let finished = tokio::select! {
            _ = tokio::time::sleep_until(page_deadline) => true,
            _ = &mut notified => false,
            received = notifications.recv() => match received {
                Ok(msg) => {
                    let mut done = handle_notification(msg, &mut pending, &mut complete, &mut unsupported);
                    while !done && pending.len() < COMMIT_BATCH {
                        match notifications.try_recv() {
                            Ok(msg) => {
                                done = handle_notification(msg, &mut pending, &mut complete, &mut unsupported);
                            }
                            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                    admit_batch(state, request, key, page, budget, &mut pending);
                    done
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => false,
                Err(_) => true,
            }
        };
        if finished {
            break;
        }
    }
    admit_batch(state, request, key, page, budget, &mut pending);
    bus.client().unsubscribe(&id).await;
    (complete, unsupported)
}
#[allow(clippy::too_many_arguments)]
async fn relay_window(
    state: Arc<Mutex<State>>,
    request: Request,
    relay: String,
    branches: Arc<Vec<Filter>>,
    budget: Arc<Mutex<Budget>>,
    slots: Arc<Semaphore>,
    deadline: tokio::time::Instant,
    page_timeout: Duration,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
) {
    let Ok(bus) = RelayEventBus::new([relay.clone()], Duration::from_secs(2)).await else {
        return;
    };
    let _ = tokio::time::timeout_at(
        deadline,
        bus.client().wait_for_connection(Duration::from_secs(2)),
    )
    .await;
    // Three pages per source per window. Branch rotation persists across windows.
    for _ in 0..3 {
        if tokio::time::Instant::now() >= deadline
            || stopped.load(Ordering::Acquire)
            || budget.lock().unwrap().exhausted
        {
            break;
        }
        let selected = {
            let mut s = state.lock().unwrap();
            if !request.current(&s) {
                break;
            }
            let mut chosen = None;
            for _ in 0..branches.len() {
                let index = s
                    .search_discovery
                    .next_branch
                    .entry(relay.clone())
                    .or_default();
                let filter = branches[*index % branches.len()].clone();
                *index += 1;
                let key = (relay.clone(), filter.as_json());
                let entry = s
                    .search_discovery
                    .cursors
                    .entry(key.clone())
                    .or_insert_with(|| Entry {
                        cursor: HistoryCursor::new(
                            SourceId::new(relay.clone()),
                            filter,
                            Timestamp::now(),
                            1600,
                        )
                        .expect("bounded listing filter"),
                        active: None,
                        done: false,
                    });
                if entry.done {
                    continue;
                }
                if let Some(page) = entry.cursor.begin_page() {
                    entry.active = Some(page.clone());
                    chosen = Some((key, page));
                    break;
                }
            }
            chosen
        };
        let Some((key, page)) = selected else {
            break;
        };
        let permit = tokio::time::timeout_at(deadline, slots.acquire()).await;
        let outcome = if let Ok(Ok(_permit)) = permit {
            read_page(
                &bus,
                &state,
                &request,
                &key,
                &page,
                &budget,
                deadline,
                page_timeout,
                &notify,
                &stopped,
            )
            .await
        } else {
            (HistoryPageCompletion::Partial, false)
        };
        let mut s = state.lock().unwrap();
        if !request.current(&s) {
            break;
        }
        if let Some(entry) = s.search_discovery.cursors.get_mut(&key) {
            let result = entry.cursor.finish_page(page.token, outcome.0);
            entry.active = None;
            entry.done = outcome.1
                || matches!(
                    result.status,
                    HistoryPageStatus::Exhausted | HistoryPageStatus::Limited
                );
        }
    }
    bus.client().shutdown().await;
}
pub(crate) async fn run(state: Arc<Mutex<State>>, notify: Arc<Notify>, stopped: Arc<AtomicBool>) {
    run_inner(state, notify, stopped, WakeProbe::default()).await;
}

async fn run_inner(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    wake_count: WakeProbe,
) {
    let mut previous: Option<Request> = None;
    let mut branches = Arc::new(Vec::new());
    while !stopped.load(Ordering::Acquire) {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if stopped.load(Ordering::Acquire) {
            break;
        }
        wake_count.record();
        let (request, current, page_timeout, page_size) = {
            let s = state.lock().unwrap();
            let request = Request {
                generation: s.search_request,
                attempt: s.search_discovery.attempt,
                query: s.query.clone(),
                relays: s.settings.relays.clone(),
                terms: s.search_terms.clone(),
            };
            let current = request.current(&s);
            (
                request,
                current,
                Duration::from_millis(s.search_discovery.page_timeout_ms),
                s.search_discovery.page_size,
            )
        };
        if request.query.trim().is_empty()
            || request.relays.is_empty()
            || !current
            || previous.as_ref() == Some(&request)
        {
            notified.await;
            continue;
        }
        // Freeze each submitted query/plan across Load more windows so its cursor keys stay stable.
        if previous
            .as_ref()
            .is_none_or(|p| p.generation != request.generation || p.terms != request.terms)
        {
            branches = Arc::new(filters(&request, &state.lock().unwrap().store, page_size));
        }
        previous = Some(request.clone());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
        let budget = Arc::new(Mutex::new(Budget::default()));
        let slots = Arc::new(Semaphore::new(2));
        let mut jobs = tokio::task::JoinSet::new();
        let sources = sources(&request, &branches, page_size);
        for (relay, branches) in &sources {
            jobs.spawn(relay_window(
                state.clone(),
                request.clone(),
                relay.clone(),
                branches.clone(),
                budget.clone(),
                slots.clone(),
                deadline,
                page_timeout,
                notify.clone(),
                stopped.clone(),
            ));
        }
        while jobs.join_next().await.is_some() {}
        let mut s = state.lock().unwrap();
        if request.current(&s) {
            s.search_discovery.status.loading = false;
            s.search_discovery.status.has_more = sources.iter().any(|(relay, branches)| {
                branches.iter().any(|filter| {
                    s.search_discovery
                        .cursors
                        .get(&(relay.clone(), filter.as_json()))
                        .is_none_or(|entry| !entry.done)
                })
            });
            s.revision += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bitcoin_order_sources_preserve_relay_scope_and_private_query() {
        let mut request = Request {
            generation: 1,
            attempt: 1,
            query: "bitcoin".into(),
            relays: crate::model::Settings::default().relays,
            terms: vec![],
        };
        let regular = vec![
            Filter::new()
                .kind(Kind::Custom(listing::LISTING_KIND))
                .search("bitcoin"),
        ];
        let plan = sources(&request, &regular, PAGE_SIZE);
        let (_, orders) = plan.iter().find(|(url, _)| url == ORDER_RELAY).unwrap();
        assert_eq!(orders.len(), 2);
        assert!(orders.iter().all(|f| f.search.is_none() && serde_json::to_value(f).unwrap()["#z"][0]=="order"));
        assert_eq!(
            serde_json::to_value(&orders[0]).unwrap()["#s"][0],
            "pending"
        );
        request.relays = vec!["wss://custom.example".into()];
        let plan = sources(&request, &regular, PAGE_SIZE);
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].0, "wss://custom.example");
        assert!(plan[0].1.contains(&regular[0]) && plan[0].1.contains(&order_filter(PAGE_SIZE)));
    }

    #[test]
    fn relay_filters_add_verified_spellings_and_forget_replaced_tags() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = crate::store::Store::open(&dir.path().join("market.sqlite")).unwrap();
        let keys = nostr::Keys::generate();
        let now = listing::now();
        let owner = keys.public_key().to_hex();
        let request = Request {
            generation: 1,
            attempt: 1,
            query: "fine art".into(),
            relays: vec![],
            terms: vec!["prints".into()],
        };
        let offer = |at, topic: &str| {
            nostr::EventBuilder::new(Kind::Custom(listing::LISTING_KIND), "Signed offer")
                .tags([
                    nostr::Tag::identifier("sample"),
                    nostr::Tag::title("Etching"),
                    nostr::Tag::hashtag("Other"),
                    nostr::Tag::parse(["t", topic]).unwrap(),
                    nostr::Tag::parse(["t", "Prints"]).unwrap(),
                ])
                .custom_created_at(nostr::Timestamp::from_secs(at))
                .sign_with_keys(&keys)
                .unwrap()
        };
        store
            .ingest(&offer(now - 1, "Fine Art"), now, false)
            .unwrap();
        let _ = store.listings(&owner, now).unwrap();
        let result = filters(&request, &store, PAGE_SIZE);
        let json = |index: usize| serde_json::to_value(&result[index]).unwrap();
        assert_eq!(
            json(1)["#t"],
            serde_json::json!(["Fine Art", "art", "fine"])
        );
        assert_eq!(json(2)["search"], "fine art");
        assert_eq!(json(3)["#t"], serde_json::json!(["Prints", "prints"]));
        store.ingest(&offer(now, "Drawings"), now, false).unwrap();
        let result = filters(&request, &store, PAGE_SIZE);
        assert_eq!(
            serde_json::to_value(&result[1]).unwrap()["#t"],
            serde_json::json!(["art", "fine"])
        );
    }

    #[test]
    fn duplicate_wire_deliveries_still_exhaust_the_window_budget() {
        let dir = tempfile::tempdir().unwrap();
        let app = crate::Market::open(dir.path(), &crate::generate_secret_key(), true).unwrap();
        app.command(r#"{"type":"set_filter","query":"fixture","side":"all"}"#)
            .unwrap();
        let request = {
            let s = app.state.lock().unwrap();
            Request {
                generation: s.search_request,
                attempt: s.search_discovery.attempt,
                query: s.query.clone(),
                relays: s.settings.relays.clone(),
                terms: vec![],
            }
        };
        let filter = Filter::new()
            .kind(Kind::Custom(listing::LISTING_KIND))
            .limit(1);
        let key = ("test-source".to_owned(), filter.as_json());
        let mut cursor =
            HistoryCursor::new(SourceId::new(&key.0), filter, Timestamp::now(), 1600).unwrap();
        let page = cursor.begin_page().unwrap();
        app.state.lock().unwrap().search_discovery.cursors.insert(
            key.clone(),
            Entry {
                cursor,
                active: Some(page.clone()),
                done: false,
            },
        );
        let draft = crate::model::Draft {
            coordinates: None,
            title: "Fixture".into(),
            description: String::new(),
            side: "offer".into(),
            price: String::new(),
            currency: "EUR".into(),
            delivery_cost: String::new(),
            location: String::new(),
            category: "Other".into(),
            tags: vec![],
            escrow: None,
            service_areas: None,
            image_url: None,
            photos: Vec::new(),
            expires_at: None,
        };
        let event = listing::build(
            &nostr::Keys::generate(),
            &draft,
            "fixture",
            listing::now(),
            false,
        )
        .unwrap();
        let event = VerifiedEvent::try_from(event).unwrap();
        let budget = Mutex::new(Budget::default());
        for _ in 0..=MAX_DELIVERIES {
            admit(&app.state, &request, &key, &page, &budget, event.clone());
        }
        assert!(budget.lock().unwrap().exhausted);
        assert_eq!(budget.lock().unwrap().seen.len(), 1);
        app.shutdown();
    }

    #[tokio::test]
    async fn idle_search_discovery_does_not_spin_and_wakes_on_notify() {
        let dir = tempfile::tempdir().unwrap();
        let owner = nostr::Keys::generate();
        let app =
            crate::Market::open(dir.path(), &owner.secret_key().to_secret_hex(), true).unwrap();
        let wakes = Arc::new(AtomicUsize::new(0));
        let notify = Arc::new(Notify::new());
        let stopped = Arc::new(AtomicBool::new(false));
        let task = tokio::spawn(run_inner(
            app.state.clone(),
            notify.clone(),
            stopped.clone(),
            WakeProbe::counting(wakes.clone()),
        ));
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(
            wakes.load(Ordering::Acquire),
            1,
            "idle search_discovery loop must sleep on Notify instead of polling every 250ms"
        );
        stopped.store(true, Ordering::Release);
        notify.notify_waiters();
        tokio::time::timeout(Duration::from_millis(250), task)
            .await
            .expect("search_discovery must exit promptly on shutdown")
            .unwrap();
        app.shutdown();
    }
}
