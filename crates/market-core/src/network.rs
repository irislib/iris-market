use crate::{State, listing};
use anyhow::{Result, bail};
use nostr::{Filter, JsonUtil, Kind, Timestamp};
use nostr_pubsub::{EventBus, NostrEventSubscriber, QueryOptions};
use nostr_pubsub_relay::RelayEventBus;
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
use tokio::{
    sync::{Notify, Semaphore, mpsc},
    time::Instant,
};

const OUTBOUND_LEASE_TTL: Duration = Duration::from_secs(8);
const PUBLIC_OUTBOX_BATCH: usize = 16;
const PRIVATE_OUTBOX_MAX_CONCURRENT: usize = 8;

#[derive(Clone, Copy)]
struct RetryState {
    attempts: u32,
    next_at: Instant,
}

fn retry_backoff(attempt: u32) -> Duration {
    let shift = attempt.saturating_sub(1).min(3);
    Duration::from_secs(10u64.saturating_mul(1u64 << shift).min(60))
}

struct CancelSignal {
    cancelled: AtomicBool,
    notify: Notify,
}

impl CancelSignal {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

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

pub fn validate_relays(relays: &[String]) -> Result<()> {
    if relays.len() > 8 {
        bail!("Choose up to eight message servers");
    }
    for value in relays {
        let u = url::Url::parse(value)?;
        let local = u
            .host_str()
            .is_some_and(|h| h == "localhost" || h == "127.0.0.1" || h == "[::1]");
        if u.host_str().is_none()
            || !(u.scheme() == "wss" || u.scheme() == "ws" && local)
            || !u.username().is_empty()
            || u.password().is_some()
        {
            bail!("Use secure wss:// server URLs (ws:// is allowed for localhost tests)");
        }
    }
    Ok(())
}

/// How far live and refreshed listings reach back, in seconds.
const FEED_OVERLAP: u64 = 600;

pub(crate) async fn run(
    state: Arc<Mutex<State>>,
    feed_notify: Arc<Notify>,
    outbox_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
) {
    tokio::spawn(run_public_outbox(
        state.clone(),
        outbox_notify,
        stopped.clone(),
    ));
    let notify = feed_notify;
    while !stopped.load(Ordering::Acquire) {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if stopped.load(Ordering::Acquire) {
            break;
        }
        let (relays, browse_limit) = {
            let s = state.lock().unwrap();
            (s.settings.relays.clone(), s.browse_limit)
        };
        if relays.is_empty() {
            state
                .lock()
                .unwrap()
                .set_status("Offline · saved listings available");
            notified.await;
            continue;
        }
        let bus = match RelayEventBus::new(relays.clone(), Duration::from_secs(5)).await {
            Ok(bus) => bus,
            Err(_) => {
                state
                    .lock()
                    .unwrap()
                    .set_status("Could not connect · retrying");
                tokio::select! { _ = &mut notified => {}, _ = tokio::time::sleep(Duration::from_secs(15)) => {} }
                continue;
            }
        };
        let consumer = state.clone();
        let filter = Filter::new().limit(browse_limit);
        let live_since = Timestamp::now();
        // The overlap joins bounded history with new live events, and lets in
        // sellers whose clock is behind or whose post waited for a connection.
        let subscription = bus
            .subscribe(
                listing::filters(filter.clone().since(live_since - FEED_OVERLAP)),
                Arc::new(move |received| {
                    if let Ok(prepared) = crate::store::PreparedListing::parse_verified(
                        &received.event,
                        listing::now(),
                    ) {
                        let mut s = consumer.lock().unwrap();
                        if let Ok(true) = s.store.ingest_prepared(prepared, false, None) {
                            s.note_listings_changed();
                        }
                    }
                }),
            )
            .await;
        let subscription = match subscription {
            Ok(subscription) => subscription,
            Err(_) => {
                bus.client().shutdown().await;
                state.lock().unwrap().set_status("Offline · reconnecting");
                tokio::select! { _ = &mut notified => {}, _ = tokio::time::sleep(Duration::from_secs(10)) => {} }
                continue;
            }
        };
        if let Ok(report) = bus
            .query(
                listing::filters(filter.until(live_since)),
                QueryOptions {
                    limit: Some(browse_limit),
                },
            )
            .await
        {
            let now = listing::now();
            let prepared: Vec<_> = report
                .events
                .into_iter()
                .filter_map(|event| {
                    crate::store::PreparedListing::parse_verified(&event.event, now).ok()
                })
                .collect();
            if !prepared.is_empty() {
                let mut s = state.lock().unwrap();
                if s.store.ingest_batch(prepared).unwrap_or(0) > 0 {
                    s.note_listings_changed();
                }
            }
        }
        let mut metadata_queried = std::collections::HashSet::new();
        let mut metadata_listings_gen: Option<u64> = None;
        let mut buying_request = 0;
        // Whatever was asked for before this connection is covered by the history above.
        let mut feed_request = state.lock().unwrap().feed_request;
        let mut feed_since = live_since;
        let mut queried_cells = Vec::new();
        loop {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if stopped.load(Ordering::Acquire) {
                break;
            }
            if state.lock().unwrap().settings.relays != relays {
                break;
            }
            let request = state.lock().unwrap().buying_request;
            if request != buying_request {
                buying_request = request;
                backfill_buying(&bus, &state, &relays, request, browse_limit, &stopped).await;
            }
            let request = state.lock().unwrap().feed_request;
            if request != feed_request {
                feed_request = request;
                if refresh_feed(
                    &bus,
                    &state,
                    &relays,
                    feed_since - FEED_OVERLAP,
                    browse_limit,
                )
                .await
                {
                    feed_since = Timestamp::now();
                }
            }
            let cells = state.lock().unwrap().map_cells.clone();
            if queried_cells != cells {
                queried_cells = cells;
                if !queried_cells.is_empty() {
                    let filter = Filter::new()
                        .custom_tags(
                            nostr::SingleLetterTag::lowercase(nostr::Alphabet::G),
                            queried_cells.clone(),
                        )
                        .limit(128);
                    if let Ok(report) = bus
                        .query(listing::filters(filter), QueryOptions { limit: Some(128) })
                        .await
                    {
                        let now = listing::now();
                        let prepared: Vec<_> = report
                            .events
                            .into_iter()
                            .take(128)
                            .filter(|received| {
                                received.event.as_event().tags.iter().any(|tag| {
                                    let parts = tag.as_slice();
                                    parts[0] == "g"
                                        && parts.get(1).is_some_and(|cell| {
                                            queried_cells.binary_search(cell).is_ok()
                                        })
                                })
                            })
                            .filter_map(|received| {
                                crate::store::PreparedListing::parse_verified(&received.event, now)
                                    .ok()
                            })
                            .collect();
                        if !prepared.is_empty() {
                            let mut s = state.lock().unwrap();
                            if s.map_cells == queried_cells
                                && s.settings.relays == relays
                                && s.store.ingest_batch(prepared).unwrap_or(0) > 0
                            {
                                s.note_listings_changed();
                            }
                        }
                    }
                }
            }
            // These are authors of the public marketplace feed, never inbox peers.
            let (authors, public_cache) = {
                let s = state.lock().unwrap();
                let current_gen = s.listings_generation;
                if metadata_listings_gen == Some(current_gen) {
                    (Vec::new(), None)
                } else {
                    let authors = s
                        .store
                        .listing_authors()
                        .unwrap_or_default()
                        .into_iter()
                        .filter_map(|author| nostr::PublicKey::from_hex(&author).ok())
                        .filter(|author| metadata_queried.insert(*author))
                        .take(64)
                        .collect::<Vec<_>>();
                    if authors.len() < 64 {
                        metadata_listings_gen = Some(current_gen);
                    }
                    (authors, s.public_cache.clone())
                }
            };
            if !authors.is_empty()
                && let Ok(report) = bus
                    .query(
                        vec![
                            Filter::new()
                                .kinds([Kind::Metadata, Kind::EventDeletion])
                                .authors(authors.clone())
                                .limit(128),
                        ],
                        QueryOptions { limit: Some(128) },
                    )
                    .await
            {
                let matching: Vec<_> = report
                    .events
                    .into_iter()
                    .map(|received| received.event.into_event())
                    .filter(|event| {
                        matches!(event.kind, Kind::Metadata | Kind::EventDeletion)
                            && authors.contains(&event.pubkey)
                    })
                    .collect();
                if !matching.is_empty() {
                    let has_deletion = matching.iter().any(|e| e.kind == Kind::EventDeletion);
                    // Verify and commit to disk outside the global state mutex so
                    // snapshots and UI commands stay responsive during metadata sync.
                    let cache_result = public_cache
                        .as_ref()
                        .map(|cache| cache.ingest_batch_with_revision(&matching));
                    let persisted = cache_result
                        .as_ref()
                        .and_then(|res| res.as_ref().ok().map(|(count, _, _)| *count))
                        .unwrap_or(0);
                    let mut s = state.lock().unwrap();
                    let accepted = s.profiles.ingest_batch(
                        matching
                            .into_iter()
                            .filter(|event| event.kind == Kind::Metadata),
                    );
                    match cache_result {
                        Some(Ok((_, pre_rev, post_rev))) => {
                            s.profiles
                                .sync_public_cache(pre_rev, post_rev, has_deletion);
                        }
                        Some(Err(_)) => {
                            s.profiles.refresh_public_cache();
                        }
                        None => {}
                    }
                    if accepted > 0 || persisted > 0 {
                        s.revision += 1;
                    }
                }
            }
            let connected = bus
                .client()
                .relays()
                .await
                .values()
                .any(|r| r.is_connected());
            state.lock().unwrap().set_status(if connected {
                "Connected"
            } else {
                "Offline · changes queued"
            });
            let changed = {
                let s = state.lock().unwrap();
                s.buying_request != buying_request
                    || s.feed_request != feed_request
                    || s.map_cells != queried_cells
            };
            if changed {
                continue;
            }
            tokio::select! { _ = &mut notified => {}, _ = tokio::time::sleep(Duration::from_secs(20)) => {} }
        }
        drop(subscription);
        bus.client().shutdown().await;
    }
}

/// Asks again for what was posted since the last answer, so that "Refresh"
/// also finds what the live subscription missed. Returns whether anybody answered.
async fn refresh_feed(
    bus: &RelayEventBus,
    state: &Arc<Mutex<State>>,
    relays: &[String],
    since: Timestamp,
    limit: usize,
) -> bool {
    let filter = Filter::new().since(since).limit(limit);
    let Ok(report) = bus
        .query(
            listing::filters(filter),
            QueryOptions { limit: Some(limit) },
        )
        .await
    else {
        return false;
    };
    let now = listing::now();
    let prepared: Vec<_> = report
        .events
        .into_iter()
        .take(limit)
        .filter_map(|event| crate::store::PreparedListing::parse_verified(&event.event, now).ok())
        .collect();
    let mut s = state.lock().unwrap();
    if s.settings.relays == relays && s.store.ingest_batch(prepared).unwrap_or(0) > 0 {
        s.feed_order += 1;
        s.note_listings_changed();
    }
    true
}

/// An explicit Buying refresh retrieves indexed requests, then a finite lookback
/// for requests from clients with unindexed type tags. It never sends a user's search text or imports unsigned fixtures.
async fn backfill_buying(
    bus: &RelayEventBus,
    state: &Arc<Mutex<State>>,
    relays: &[String],
    request: u64,
    page_limit: usize,
    stopped: &AtomicBool,
) {
    let mut until = None;
    let mut bytes = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    for page in 0..5 {
        {
            let s = state.lock().unwrap();
            if stopped.load(Ordering::Acquire)
                || s.settings.relays != relays
                || s.buying_request != request
                || s.side != "request"
            {
                return;
            }
        }
        let mut filter = Filter::new().limit(page_limit);
        if page == 0 {
            filter =
                filter.custom_tag(nostr::SingleLetterTag::lowercase(nostr::Alphabet::K), "buy");
        }
        if let Some(cursor) = until {
            filter = filter.until(Timestamp::from(cursor));
        }
        let Ok(Ok(report)) = tokio::time::timeout_at(
            deadline,
            bus.query(
                listing::filters(filter),
                QueryOptions {
                    limit: Some(page_limit),
                },
            ),
        )
        .await
        else {
            return;
        };
        let count = report.events.len();
        let mut oldest = None;
        let now = listing::now();
        let mut prepared = Vec::with_capacity(count.min(page_limit));
        let mut exceeded = false;
        for received in report.events.into_iter().take(page_limit) {
            let event = received.event.as_event();
            oldest = Some(oldest.map_or(event.created_at.as_secs(), |at: u64| {
                at.min(event.created_at.as_secs())
            }));
            if let Ok(parsed) = crate::store::PreparedListing::parse_verified(&received.event, now)
            {
                bytes = bytes.saturating_add(parsed.raw.len());
                if bytes > 8 * 1024 * 1024 {
                    exceeded = true;
                    break;
                }
                prepared.push(parsed);
            } else {
                bytes = bytes.saturating_add(event.as_json().len());
                if bytes > 8 * 1024 * 1024 {
                    exceeded = true;
                    break;
                }
            }
        }
        {
            let mut s = state.lock().unwrap();
            if s.settings.relays != relays || s.buying_request != request || s.side != "request" {
                return;
            }
            if !prepared.is_empty() && s.store.ingest_batch(prepared).unwrap_or(0) > 0 {
                s.note_listings_changed();
            }
        }
        if exceeded {
            return;
        }
        if page == 0 {
            continue;
        }
        if count < page_limit {
            return;
        }
        let Some(oldest) = oldest else {
            return;
        };
        // Inclusive boundary preserves same-second records. Stop if a relay's
        // dense second prevents progress, rather than skip unseen revisions.
        if until.is_some_and(|previous| oldest >= previous) {
            return;
        }
        until = Some(oldest);
    }
}

pub(crate) async fn discover_authorization(
    relays: &[String],
    owner: nostr::PublicKey,
) -> Result<Vec<nostr::Event>> {
    crate::identity::fetch_authorization_complete(relays, owner).await
}

pub(crate) async fn run_private(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
) {
    let private_outbox_notify = Arc::new(Notify::new());
    tokio::spawn(run_private_outbox(
        state.clone(),
        notify.clone(),
        private_outbox_notify.clone(),
        stopped.clone(),
    ));
    run_private_inner(
        state,
        notify,
        stopped,
        private_outbox_notify,
        WakeProbe::default(),
    )
    .await;
}

async fn run_private_inner(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    private_outbox_notify: Arc<Notify>,
    wake_count: WakeProbe,
) {
    use nostr_pubsub::NostrEventSubscription;
    let mut connections: HashMap<String, (RelayEventBus, Box<dyn NostrEventSubscription>)> =
        HashMap::new();
    let mut previous_relays = Vec::new();
    let mut reconnect_backoff_secs = 0u64;
    while !stopped.load(Ordering::Acquire) {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if stopped.load(Ordering::Acquire) {
            break;
        }
        wake_count.record();
        // A generated local identity is still a visitor until explicit setup.
        // Preserve its journal, but create no private subscriptions or sends.
        if state.lock().unwrap().profile_name_required {
            for (_, (bus, _sub)) in connections.drain() {
                bus.client().shutdown().await;
            }
            reconnect_backoff_secs = 0;
            notified.await;
            continue;
        }
        let (relays, scopes, retry_delay, outbound_added) = {
            let mut s = state.lock().unwrap();
            let relays = s.settings.relays.clone();
            if let Some(m) = s.messaging.as_mut() {
                let before_gen = m.outbox_generation();
                if m.retry().is_err() {
                    // The protocol adapter preserves its journal on failure.
                    // Surface this below without including any private payload.
                }
                let outbound_added = m.outbox_generation() != before_gen;
                (
                    relays,
                    m.subscriptions(),
                    m.next_retry_delay(),
                    outbound_added,
                )
            } else {
                break;
            }
        };
        if outbound_added {
            private_outbox_notify.notify_one();
        }
        if relays != previous_relays {
            for (_, (bus, _sub)) in connections.drain() {
                bus.client().shutdown().await;
            }
            previous_relays = relays.clone();
            reconnect_backoff_secs = 0;
        }
        if relays.is_empty() {
            reconnect_backoff_secs = 0;
            notified.await;
            continue;
        }
        let wanted: HashSet<_> = scopes.iter().map(|s| s.scope.clone()).collect();
        let retired: Vec<_> = connections
            .keys()
            .filter(|key| !wanted.contains(*key))
            .cloned()
            .collect();
        for key in retired {
            if let Some((bus, _sub)) = connections.remove(&key) {
                bus.client().shutdown().await;
            }
        }
        let missing_scopes: Vec<_> = scopes
            .into_iter()
            .filter(|scope| !connections.contains_key(&scope.scope))
            .collect();
        if !missing_scopes.is_empty() && !stopped.load(Ordering::Acquire) {
            let connect_slots = Arc::new(Semaphore::new(6));
            let mut connect_jobs = tokio::task::JoinSet::new();
            for scope in missing_scopes {
                let relays = relays.clone();
                let receiver = state.clone();
                let wake = notify.clone();
                let stopped = stopped.clone();
                let slots = connect_slots.clone();
                connect_jobs.spawn(async move {
                    let Ok(_permit) = slots.acquire_owned().await else {
                        return None;
                    };
                    if stopped.load(Ordering::Acquire) {
                        return None;
                    }
                    let Ok(bus) = RelayEventBus::new(relays, Duration::from_secs(4)).await else {
                        return None;
                    };
                    if stopped.load(Ordering::Acquire) {
                        bus.client().shutdown().await;
                        return None;
                    }
                    let subscription = bus
                        .subscribe(
                            vec![scope.filter],
                            Arc::new(move |q| {
                                let mut s = receiver.lock().unwrap();
                                if q.event.as_event().kind == Kind::Metadata {
                                    let event = q.event.as_event();
                                    if s.profiles.ingest(event.clone()).is_ok() {
                                        s.revision += 1;
                                        // Without a connection the last known name still shows.
                                        if let Some(messaging) = s.messaging.as_mut() {
                                            let _ = messaging.remember_name(event);
                                        }
                                    }
                                } else if s.receive_private(q.event.as_event()) {
                                    s.revision += 1;
                                    wake.notify_waiters();
                                }
                            }),
                        )
                        .await;
                    match subscription {
                        Ok(sub) => Some((scope.scope, bus, sub)),
                        Err(_) => {
                            bus.client().shutdown().await;
                            None
                        }
                    }
                });
            }
            while let Some(joined) = connect_jobs.join_next().await {
                if let Ok(Some((scope_key, bus, sub))) = joined {
                    if stopped.load(Ordering::Acquire) || !wanted.contains(&scope_key) {
                        drop(sub);
                        bus.client().shutdown().await;
                    } else {
                        connections.insert(scope_key, (bus, sub));
                    }
                }
            }
        }
        if stopped.load(Ordering::Acquire) {
            break;
        }
        let reconnect_delay = if connections.len() < wanted.len() {
            reconnect_backoff_secs = if reconnect_backoff_secs == 0 {
                5
            } else {
                (reconnect_backoff_secs * 2).min(60)
            };
            Some(Duration::from_secs(reconnect_backoff_secs))
        } else {
            reconnect_backoff_secs = 0;
            None
        };
        let sleep_delay = match (reconnect_delay, retry_delay) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        if let Some(delay) = sleep_delay {
            tokio::select! {
                _ = &mut notified => { reconnect_backoff_secs = 0; }
                _ = tokio::time::sleep(delay) => {}
            }
        } else {
            notified.await;
        }
    }
    for (_, (bus, _sub)) in connections {
        bus.client().shutdown().await;
    }
}

// Durable queues are drained independently of discovery and browsing. Dispatch
// queues EVENT locally; relay OK notifications are background bookkeeping only.
// Public outbound events reuse one bounded RelayEventBus pool. Private outbound
// events stay strictly isolated on fresh, send-only anonymous connections.
struct PublicSender {
    relays: Vec<String>,
    bus: RelayEventBus,
    responses: tokio::sync::broadcast::Receiver<nostr_sdk::RelayPoolNotification>,
    in_flight: HashMap<nostr::EventId, Instant>,
}

async fn run_public_outbox(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
) {
    run_public_outbox_inner(state, notify, stopped, WakeProbe::default()).await;
}

async fn run_public_outbox_inner(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    wake_count: WakeProbe,
) {
    let mut sender: Option<PublicSender> = None;
    let mut retry_state: HashMap<nostr::EventId, RetryState> = HashMap::new();
    let mut previous_relays = Vec::new();
    let mut accepted_ids: Vec<nostr::EventId> = Vec::new();
    let mut sender_broken = false;
    let mut connect_retry_at: Option<Instant> = None;

    while !stopped.load(Ordering::Acquire) {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if stopped.load(Ordering::Acquire) {
            break;
        }
        wake_count.record();

        if let Some(active) = sender.as_mut()
            && drain_acceptances(&mut active.responses, &active.in_flight, &mut accepted_ids)
        {
            sender_broken = true;
        }

        let (relays, profile_name_required, mut pending) = {
            let mut s = state.lock().unwrap();
            for id in accepted_ids.drain(..) {
                if s.store.acknowledge(&id.to_hex()).is_ok() {
                    s.revision += 1;
                }
                retry_state.remove(&id);
                if let Some(active) = sender.as_mut() {
                    active.in_flight.remove(&id);
                }
            }
            let relays = s.settings.relays.clone();
            let profile_name_required = s.profile_name_required;
            let pending = if profile_name_required || relays.is_empty() {
                Vec::new()
            } else {
                s.store.pending().unwrap_or_default()
            };
            (relays, profile_name_required, pending)
        };

        if relays != previous_relays {
            retry_state.clear();
            connect_retry_at = None;
            previous_relays = relays.clone();
        }

        let queued: HashSet<_> = pending.iter().map(|event| event.id).collect();
        retry_state.retain(|id, _| queued.contains(id));

        let drop_sender = sender.as_ref().is_some_and(|active| {
            sender_broken
                || active.relays != relays
                || profile_name_required
                || relays.is_empty()
                || pending.is_empty()
        });
        if drop_sender {
            if let Some(old) = sender.take() {
                old.bus.client().shutdown().await;
            }
            sender_broken = false;
        }

        let now = Instant::now();
        if let Some(active) = sender.as_mut() {
            active
                .in_flight
                .retain(|id, expires| queued.contains(id) && *expires > now);
        }

        if relays.is_empty() || profile_name_required || pending.is_empty() {
            connect_retry_at = None;
            notified.await;
            continue;
        }

        // New work precedes retries; silent relays cannot starve the tail.
        pending.sort_by_key(|event| retry_state.get(&event.id).map(|r| (r.attempts, r.next_at)));

        let ready_indices: Vec<usize> = pending
            .iter()
            .enumerate()
            .filter(|(_, event)| {
                let in_flight = sender
                    .as_ref()
                    .is_some_and(|active| active.in_flight.contains_key(&event.id));
                !in_flight
                    && retry_state
                        .get(&event.id)
                        .is_none_or(|retry| retry.next_at <= now)
            })
            .map(|(index, _)| index)
            .collect();

        let mut has_more_ready = false;
        if !ready_indices.is_empty() && connect_retry_at.is_none_or(|at| at <= now) {
            connect_retry_at = None;
            if sender.is_none() {
                match RelayEventBus::new(relays.clone(), Duration::from_secs(4)).await {
                    Ok(bus) => {
                        let responses = bus.client().notifications();
                        sender = Some(PublicSender {
                            relays: relays.clone(),
                            bus,
                            responses,
                            in_flight: HashMap::new(),
                        });
                    }
                    Err(_) => {
                        connect_retry_at = Some(Instant::now() + Duration::from_secs(10));
                    }
                }
            }
            if let Some(active) = sender.as_mut() {
                let dispatch_count = ready_indices.len().min(PUBLIC_OUTBOX_BATCH);
                has_more_ready = ready_indices.len() > dispatch_count;
                for &index in &ready_indices[..dispatch_count] {
                    if stopped.load(Ordering::Acquire) {
                        break;
                    }
                    let event = &pending[index];
                    let id = event.id;
                    let attempt = retry_state
                        .get(&id)
                        .map_or(1, |r| r.attempts.saturating_add(1));
                    let sent_at = Instant::now();
                    retry_state.insert(
                        id,
                        RetryState {
                            attempts: attempt,
                            next_at: sent_at + retry_backoff(attempt),
                        },
                    );
                    if enqueue_outbound(&active.bus, event).await {
                        active.in_flight.insert(id, sent_at + OUTBOUND_LEASE_TTL);
                    }
                }
            }
        }

        if stopped.load(Ordering::Acquire) {
            break;
        }
        if has_more_ready {
            tokio::task::yield_now().await;
            continue;
        }

        let mut next_deadline = connect_retry_at;
        if let Some(active) = sender.as_ref() {
            for &expires in active.in_flight.values() {
                next_deadline = Some(next_deadline.map_or(expires, |d| d.min(expires)));
            }
        }
        for event in &pending {
            let in_flight = sender
                .as_ref()
                .is_some_and(|active| active.in_flight.contains_key(&event.id));
            if !in_flight && let Some(retry) = retry_state.get(&event.id) {
                next_deadline = Some(next_deadline.map_or(retry.next_at, |d| d.min(retry.next_at)));
            }
        }

        if let Some(active) = sender.as_mut()
            && !active.in_flight.is_empty()
        {
            let deadline = next_deadline.unwrap_or_else(|| Instant::now() + OUTBOUND_LEASE_TTL);
            let PublicSender {
                responses,
                in_flight,
                ..
            } = active;
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {}
                accepted = wait_for_any_acceptance(responses, in_flight) => {
                    match accepted {
                        Some(id) => accepted_ids.push(id),
                        None => sender_broken = true,
                    }
                }
            }
        } else if let Some(deadline) = next_deadline {
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {}
            }
        } else {
            notified.await;
        }
    }

    if let Some(active) = sender {
        active.bus.client().shutdown().await;
    }
}

async fn run_private_outbox(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    local_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
) {
    run_private_outbox_inner(state, notify, local_notify, stopped, WakeProbe::default()).await;
}

async fn run_private_outbox_inner(
    state: Arc<Mutex<State>>,
    notify: Arc<Notify>,
    local_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    wake_count: WakeProbe,
) {
    let semaphore = Arc::new(Semaphore::new(PRIVATE_OUTBOX_MAX_CONCURRENT));
    let (done_tx, mut done_rx) = mpsc::unbounded_channel::<(nostr::EventId, bool, u64)>();
    let mut in_flight: HashMap<nostr::EventId, u64> = HashMap::new();
    let mut retry_state: HashMap<nostr::EventId, RetryState> = HashMap::new();
    let mut previous_relays = Vec::new();
    let mut generation = 0u64;
    let mut generation_cancel = Arc::new(CancelSignal::new());
    let mut completed: Vec<(nostr::EventId, bool, u64)> = Vec::new();

    while !stopped.load(Ordering::Acquire) {
        let notified = notify.notified();
        let local_notified = local_notify.notified();
        tokio::pin!(notified);
        tokio::pin!(local_notified);
        notified.as_mut().enable();
        local_notified.as_mut().enable();
        if stopped.load(Ordering::Acquire) {
            break;
        }
        wake_count.record();

        while let Ok(item) = done_rx.try_recv() {
            completed.push(item);
        }

        let (has_messaging, relays, profile_name_required, mut pending) = {
            let mut s = state.lock().unwrap();
            let mut accepted_ids = Vec::new();
            for (id, accepted, task_gen) in completed.drain(..) {
                if in_flight.get(&id) == Some(&task_gen) {
                    in_flight.remove(&id);
                }
                if accepted {
                    accepted_ids.push(id);
                }
            }
            if !accepted_ids.is_empty() {
                let hex_ids: Vec<String> = accepted_ids.iter().map(|id| id.to_hex()).collect();
                if s.messaging
                    .as_mut()
                    .and_then(|m| m.acknowledge_published_batch(&hex_ids).ok())
                    .is_some_and(|count| count > 0)
                {
                    s.revision += 1;
                }
                for id in accepted_ids {
                    retry_state.remove(&id);
                }
            }
            let relays = s.settings.relays.clone();
            let profile_name_required = s.profile_name_required;
            let Some(messaging) = s.messaging.as_ref() else {
                break;
            };
            let pending = if profile_name_required || relays.is_empty() {
                Vec::new()
            } else {
                messaging.pending_outbound()
            };
            (true, relays, profile_name_required, pending)
        };
        if !has_messaging {
            break;
        }

        let relays_changed = relays != previous_relays;
        if relays_changed || profile_name_required || relays.is_empty() {
            if !in_flight.is_empty() {
                generation = generation.wrapping_add(1);
                generation_cancel.cancel();
                generation_cancel = Arc::new(CancelSignal::new());
            }
            if relays_changed {
                retry_state.clear();
                previous_relays = relays.clone();
            }
        }

        let queued: HashSet<_> = pending.iter().map(|event| event.id).collect();
        retry_state.retain(|id, _| queued.contains(id));

        if !relays.is_empty() && !profile_name_required && !pending.is_empty() {
            let now = Instant::now();
            // New work precedes retries; silent relays cannot starve the tail.
            pending
                .sort_by_key(|event| retry_state.get(&event.id).map(|r| (r.attempts, r.next_at)));
            for event in &pending {
                if stopped.load(Ordering::Acquire) {
                    break;
                }
                if in_flight.contains_key(&event.id)
                    || retry_state
                        .get(&event.id)
                        .is_some_and(|retry| retry.next_at > now)
                {
                    continue;
                }
                let Ok(permit) = semaphore.clone().try_acquire_owned() else {
                    break;
                };
                let id = event.id;
                let attempt = retry_state
                    .get(&id)
                    .map_or(1, |r| r.attempts.saturating_add(1));
                retry_state.insert(
                    id,
                    RetryState {
                        attempts: attempt,
                        next_at: Instant::now() + retry_backoff(attempt),
                    },
                );
                let task_gen = generation;
                in_flight.insert(id, task_gen);
                let state = state.clone();
                let relays = relays.clone();
                let event = event.clone();
                let cancel = generation_cancel.clone();
                let stopped = stopped.clone();
                let done_tx = done_tx.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let accepted =
                        publish_private_isolated(&state, relays, &event, &cancel, &stopped).await;
                    let _ = done_tx.send((id, accepted, task_gen));
                });
            }
        }

        if stopped.load(Ordering::Acquire) {
            break;
        }

        let mut next_retry: Option<Instant> = None;
        if !relays.is_empty() && !profile_name_required {
            for event in &pending {
                if !in_flight.contains_key(&event.id)
                    && let Some(retry) = retry_state.get(&event.id)
                {
                    next_retry = Some(next_retry.map_or(retry.next_at, |d| d.min(retry.next_at)));
                }
            }
        }

        if !in_flight.is_empty() {
            if let Some(wake_at) = next_retry {
                tokio::select! {
                    _ = &mut notified => {}
                    _ = &mut local_notified => {}
                    _ = tokio::time::sleep_until(wake_at) => {}
                    Some(item) = done_rx.recv() => { completed.push(item); }
                }
            } else {
                tokio::select! {
                    _ = &mut notified => {}
                    _ = &mut local_notified => {}
                    Some(item) = done_rx.recv() => { completed.push(item); }
                }
            }
        } else if let Some(wake_at) = next_retry {
            tokio::select! {
                _ = &mut notified => {}
                _ = &mut local_notified => {}
                _ = tokio::time::sleep_until(wake_at) => {}
            }
        } else {
            tokio::select! {
                _ = &mut notified => {}
                _ = &mut local_notified => {}
            }
        }
    }

    generation_cancel.cancel();
    if !in_flight.is_empty() {
        let drain_deadline = Instant::now() + Duration::from_secs(2);
        while !in_flight.is_empty() {
            match tokio::time::timeout_at(drain_deadline, done_rx.recv()).await {
                Ok(Some((id, _, task_gen))) => {
                    if in_flight.get(&id) == Some(&task_gen) {
                        in_flight.remove(&id);
                    }
                }
                _ => break,
            }
        }
    }
}

/// Every private outbound event uses a fresh, send-only anonymous RelayEventBus,
/// strictly isolated from public connections and receive scopes.
async fn publish_private_isolated(
    state: &Arc<Mutex<State>>,
    relays: Vec<String>,
    event: &nostr::Event,
    cancel: &CancelSignal,
    stopped: &AtomicBool,
) -> bool {
    let cancelled = cancel.notify.notified();
    tokio::pin!(cancelled);
    cancelled.as_mut().enable();
    if stopped.load(Ordering::Acquire) || cancel.is_cancelled() {
        return false;
    }
    let sender = tokio::select! {
        _ = &mut cancelled => return false,
        bus = RelayEventBus::new(relays, Duration::from_secs(4)) => match bus {
            Ok(bus) => bus,
            Err(_) => return false,
        }
    };
    let mut responses = sender.client().notifications();
    let id = event.id;
    let allowed = !stopped.load(Ordering::Acquire) && !cancel.is_cancelled() && {
        let s = state.lock().unwrap();
        !s.profile_name_required
            && s.messaging
                .as_ref()
                .is_some_and(|m| m.pending_outbound().iter().any(|queued| queued.id == id))
    };
    let accepted = if allowed && enqueue_outbound(&sender, event).await {
        tokio::select! {
            _ = &mut cancelled => false,
            ok = observe_acceptance(&mut responses, id, OUTBOUND_LEASE_TTL) => ok,
        }
    } else {
        false
    };
    sender.client().shutdown().await;
    accepted
}

fn drain_acceptances(
    responses: &mut tokio::sync::broadcast::Receiver<nostr_sdk::RelayPoolNotification>,
    in_flight: &HashMap<nostr::EventId, Instant>,
    accepted: &mut Vec<nostr::EventId>,
) -> bool {
    loop {
        match responses.try_recv() {
            Ok(nostr_sdk::RelayPoolNotification::Message {
                message:
                    nostr::RelayMessage::Ok {
                        event_id,
                        status: true,
                        ..
                    },
                ..
            }) if in_flight.contains_key(&event_id) => accepted.push(event_id),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty) => return false,
            Err(tokio::sync::broadcast::error::TryRecvError::Closed) => return true,
            _ => {}
        }
    }
}

async fn wait_for_any_acceptance(
    responses: &mut tokio::sync::broadcast::Receiver<nostr_sdk::RelayPoolNotification>,
    in_flight: &HashMap<nostr::EventId, Instant>,
) -> Option<nostr::EventId> {
    loop {
        match responses.recv().await {
            Ok(nostr_sdk::RelayPoolNotification::Message {
                message:
                    nostr::RelayMessage::Ok {
                        event_id,
                        status: true,
                        ..
                    },
                ..
            }) if in_flight.contains_key(&event_id) => return Some(event_id),
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return None,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            _ => {}
        }
    }
}

/// Sends one event that belongs to nobody known, on connections of its own. True once a server took it.
pub(crate) async fn publish_isolated(relays: Vec<String>, event: &nostr::Event) -> bool {
    let Ok(sender) = RelayEventBus::new(relays, Duration::from_secs(4)).await else {
        return false;
    };
    let mut responses = sender.client().notifications();
    let accepted = enqueue_outbound(&sender, event).await
        && observe_acceptance(&mut responses, event.id, OUTBOUND_LEASE_TTL).await;
    sender.client().shutdown().await;
    accepted
}

async fn enqueue_outbound(sender: &RelayEventBus, event: &nostr::Event) -> bool {
    sender
        .client()
        .send_msg_to(
            sender.relays().iter().map(String::as_str),
            nostr::ClientMessage::Event(std::borrow::Cow::Borrowed(event)),
        )
        .await
        .is_ok_and(|output| !output.success.is_empty())
}

async fn observe_acceptance(
    responses: &mut tokio::sync::broadcast::Receiver<nostr_sdk::RelayPoolNotification>,
    id: nostr::EventId,
    lifetime: Duration,
) -> bool {
    tokio::time::timeout(lifetime, async {
        loop {
            match responses.recv().await {
                Ok(nostr_sdk::RelayPoolNotification::Message {
                    message:
                        nostr::RelayMessage::Ok {
                            event_id,
                            status: true,
                            ..
                        },
                    ..
                }) if event_id == id => return true,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return false,
                _ => {}
            }
        }
    })
    .await
    .unwrap_or(false)
}
#[cfg(test)]
mod private_publish_tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use nostr::{EventBuilder, Keys};
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tokio_tungstenite::{accept_async, tungstenite::Message};

    type RelayAcceptance = Arc<Mutex<Option<bool>>>;

    async fn relay(accept: Option<bool>) -> (String, tokio::task::JoinHandle<()>, RelayAcceptance) {
        let acceptance = Arc::new(Mutex::new(accept));
        let mode = acceptance.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_async(stream).await.unwrap();
            while let Some(Ok(message)) = socket.next().await {
                match message {
                    Message::Text(text) => {
                        let frame: Value = serde_json::from_str(&text).unwrap();
                        if frame[0] == "EVENT" {
                            let accepted = *mode.lock().unwrap();
                            if let Some(accepted) = accepted {
                                let _ = socket
                                    .send(Message::Text(
                                        json!(["OK", frame[1]["id"], accepted, ""])
                                            .to_string()
                                            .into(),
                                    ))
                                    .await;
                            }
                        }
                    }
                    Message::Ping(bytes) => {
                        let _ = socket.send(Message::Pong(bytes)).await;
                    }
                    _ => {}
                }
            }
        });
        (url, task, acceptance)
    }

    async fn publish_with(accept: Option<bool>) -> bool {
        let (first, first_task, _) = relay(accept).await;
        let (silent, silent_task, _) = relay(None).await;
        let sender = RelayEventBus::new([first, silent], Duration::from_secs(1))
            .await
            .unwrap();
        let event = EventBuilder::new(Kind::Custom(1059), "synthetic ciphertext")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        let mut responses = sender.client().notifications();
        assert!(
            tokio::time::timeout(
                Duration::from_millis(100),
                enqueue_outbound(&sender, &event)
            )
            .await
            .unwrap()
        );
        let accepted =
            observe_acceptance(&mut responses, event.id, Duration::from_millis(300)).await;
        sender.client().shutdown().await;
        first_task.abort();
        silent_task.abort();
        accepted
    }

    #[test]
    fn seventeenth_envelope_dispatches_without_any_relay_response_and_shutdown_closes_clients() {
        use crate::{Market, model::Settings, store::Store};
        use std::sync::atomic::AtomicUsize;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(std::collections::HashSet::new()));
        let seen = received.clone();
        let live = Arc::new(AtomicUsize::new(0));
        let connections = live.clone();
        let server = runtime.spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let seen = seen.clone();
                let connections = connections.clone();
                tokio::spawn(async move {
                    let Ok(mut socket) = accept_async(stream).await else {
                        return;
                    };
                    connections.fetch_add(1, Ordering::AcqRel);
                    while let Some(Ok(message)) = socket.next().await {
                        if let Message::Text(text) = message {
                            let frame: Value = serde_json::from_str(&text).unwrap();
                            if frame[0] == "EVENT" {
                                seen.lock()
                                    .unwrap()
                                    .insert(frame[1]["id"].as_str().unwrap().to_string());
                            }
                            // Deliberately no OK, EOSE, AUTH, or other response.
                        }
                    }
                    connections.fetch_sub(1, Ordering::AcqRel);
                });
            }
        });
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(&directory.path().join("market.sqlite")).unwrap();
        store
            .save_settings(&Settings {
                relays: vec![url],
                ..Default::default()
            })
            .unwrap();
        let keys = Keys::generate();
        let expected = (0..17)
            .map(|index| {
                let event = EventBuilder::new(Kind::TextNote, format!("synthetic backlog {index}"))
                    .sign_with_keys(&keys)
                    .unwrap();
                store.queue_event(&event).unwrap();
                event.id.to_hex()
            })
            .collect::<std::collections::HashSet<_>>();
        let market =
            Market::open(directory.path(), &keys.secret_key().to_secret_hex(), false).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(7);
        while !expected.is_subset(&received.lock().unwrap()) {
            assert!(
                std::time::Instant::now() < deadline,
                "A later envelope waited for a relay reply/timeout"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            store.pending().unwrap().len(),
            17,
            "Local dispatch is not relay acceptance"
        );
        market.shutdown();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while live.load(Ordering::Acquire) != 0 {
            assert!(
                std::time::Instant::now() < deadline,
                "Stopped outbox leaked relay clients"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        server.abort();
    }

    #[tokio::test]
    async fn outbound_dispatch_never_waits_for_connection_or_reply() {
        // TCP endpoint intentionally never completes a WebSocket handshake.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sender = RelayEventBus::new(
            [format!("ws://{}", listener.local_addr().unwrap())],
            Duration::from_secs(1),
        )
        .await
        .unwrap();
        for index in 0..3 {
            let event = EventBuilder::new(Kind::Custom(1059), format!("synthetic queued {index}"))
                .sign_with_keys(&Keys::generate())
                .unwrap();
            assert!(
                tokio::time::timeout(
                    Duration::from_millis(100),
                    enqueue_outbound(&sender, &event)
                )
                .await
                .unwrap()
            );
        }
        sender.client().shutdown().await;
    }

    #[tokio::test]
    async fn private_publish_accepts_one_relay_without_waiting_for_silent_relay() {
        assert!(publish_with(Some(true)).await);
    }

    #[tokio::test]
    async fn private_publish_retries_the_same_event_after_silence() {
        let (url, task, mode) = relay(None).await;
        let sender = RelayEventBus::new([url], Duration::from_secs(1))
            .await
            .unwrap();
        let event = EventBuilder::new(Kind::Custom(1059), "synthetic retry ciphertext")
            .sign_with_keys(&Keys::generate())
            .unwrap();
        let mut responses = sender.client().notifications();
        assert!(
            tokio::time::timeout(
                Duration::from_millis(100),
                enqueue_outbound(&sender, &event)
            )
            .await
            .unwrap()
        );
        assert!(!observe_acceptance(&mut responses, event.id, Duration::from_millis(150)).await);
        *mode.lock().unwrap() = Some(true);
        assert!(
            tokio::time::timeout(
                Duration::from_millis(100),
                enqueue_outbound(&sender, &event)
            )
            .await
            .unwrap()
        );
        assert!(observe_acceptance(&mut responses, event.id, Duration::from_millis(300)).await);
        sender.client().shutdown().await;
        task.abort();
    }

    #[tokio::test]
    async fn private_publish_does_not_acknowledge_rejection_or_silence() {
        assert!(!publish_with(Some(false)).await);
        assert!(!publish_with(None).await);
    }

    #[tokio::test]
    async fn idle_and_empty_relay_loops_do_not_spin_and_wake_immediately_on_notify() {
        use crate::Market;
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let state = Market::test_state(dir.path(), &keys, Vec::new()).unwrap();
        let notify = Arc::new(Notify::new());
        let local_notify = Arc::new(Notify::new());
        let stopped = Arc::new(AtomicBool::new(false));

        let public_wakes = Arc::new(AtomicUsize::new(0));
        let private_outbox_wakes = Arc::new(AtomicUsize::new(0));
        let private_wakes = Arc::new(AtomicUsize::new(0));

        let public_task = tokio::spawn(run_public_outbox_inner(
            state.clone(),
            notify.clone(),
            stopped.clone(),
            WakeProbe::counting(public_wakes.clone()),
        ));
        let private_outbox_task = tokio::spawn(run_private_outbox_inner(
            state.clone(),
            notify.clone(),
            local_notify.clone(),
            stopped.clone(),
            WakeProbe::counting(private_outbox_wakes.clone()),
        ));
        let private_task = tokio::spawn(run_private_inner(
            state.clone(),
            notify.clone(),
            stopped.clone(),
            local_notify.clone(),
            WakeProbe::counting(private_wakes.clone()),
        ));

        // 1. With relays.is_empty(), all loops check once and sleep on Notify with zero spin.
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(public_wakes.load(Ordering::Acquire), 1);
        assert_eq!(private_outbox_wakes.load(Ordering::Acquire), 1);
        assert_eq!(private_wakes.load(Ordering::Acquire), 1);

        // Start a local accepting relay that tracks connection IDs per received event.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let event_connections: Arc<Mutex<HashMap<String, usize>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let event_conns_server = event_connections.clone();
        let total_connections = Arc::new(AtomicUsize::new(0));
        let total_conns_server = total_connections.clone();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let conn_id = total_conns_server.fetch_add(1, Ordering::AcqRel) + 1;
                let seen = event_conns_server.clone();
                tokio::spawn(async move {
                    let Ok(mut socket) = accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(message)) = socket.next().await {
                        match message {
                            Message::Text(text) => {
                                let frame: Value = serde_json::from_str(&text).unwrap();
                                if frame[0] == "EVENT" {
                                    let id = frame[1]["id"].as_str().unwrap().to_string();
                                    seen.lock().unwrap().insert(id.clone(), conn_id);
                                    let _ = socket
                                        .send(Message::Text(
                                            json!(["OK", id, true, ""]).to_string().into(),
                                        ))
                                        .await;
                                } else if frame[0] == "REQ" {
                                    let sub_id = frame[1].as_str().unwrap().to_string();
                                    let _ = socket
                                        .send(Message::Text(
                                            json!(["EOSE", sub_id]).to_string().into(),
                                        ))
                                        .await;
                                }
                            }
                            Message::Ping(bytes) => {
                                let _ = socket.send(Message::Pong(bytes)).await;
                            }
                            _ => {}
                        }
                    }
                });
            }
        });

        // 2. Configure relay and wake; once idle with empty outboxes, loops do not spin.
        {
            let mut s = state.lock().unwrap();
            s.settings.relays = vec![url.clone()];
        }
        notify.notify_waiters();
        tokio::time::sleep(Duration::from_millis(150)).await;
        let idle_public = public_wakes.load(Ordering::Acquire);
        let idle_private_outbox = private_outbox_wakes.load(Ordering::Acquire);
        let idle_private = private_wakes.load(Ordering::Acquire);
        assert!(idle_public >= 2);
        assert!(idle_private_outbox >= 2);
        assert!(idle_private >= 2);

        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            public_wakes.load(Ordering::Acquire),
            idle_public,
            "Idle public outbox must not poll"
        );
        assert_eq!(
            private_outbox_wakes.load(Ordering::Acquire),
            idle_private_outbox,
            "Idle private outbox must not poll"
        );
        assert_eq!(
            private_wakes.load(Ordering::Acquire),
            idle_private,
            "Idle private scope loop must not poll"
        );

        // 3. Enqueue 6 public events + Notify: wakes immediately (<400ms) and reuses ONE connection.
        let public_ids: Vec<String> = {
            let s = state.lock().unwrap();
            (0..6)
                .map(|index| {
                    let event =
                        EventBuilder::new(Kind::TextNote, format!("public batch item {index}"))
                            .sign_with_keys(&keys)
                            .unwrap();
                    s.store.queue_event(&event).unwrap();
                    event.id.to_hex()
                })
                .collect()
        };
        let started = Instant::now();
        notify.notify_waiters();
        let deadline = Instant::now() + Duration::from_millis(450);
        loop {
            let remaining = state.lock().unwrap().store.pending().unwrap().len();
            if remaining == 0 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "Public outbox did not wake immediately on Notify (elapsed {:?}, remaining {remaining})",
                started.elapsed()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let used_public_conns: HashSet<usize> = {
            let map = event_connections.lock().unwrap();
            public_ids
                .iter()
                .map(|id| *map.get(id).expect("public event received by relay"))
                .collect()
        };
        assert_eq!(
            used_public_conns.len(),
            1,
            "Public outbox should reuse one RelayEventBus pool instead of opening per-event pools"
        );

        // After draining, public outbox stays idle without spinning.
        tokio::time::sleep(Duration::from_millis(60)).await;
        let post_public = public_wakes.load(Ordering::Acquire);
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(public_wakes.load(Ordering::Acquire), post_public);

        // 4. Enqueue private outbound events + Notify: wakes immediately and isolates each event
        // onto its own fresh send-only connection distinct from public and other private sends.
        let peer_dir = tempfile::tempdir().unwrap();
        let peer_keys = Keys::generate();
        let peer_id = peer_keys.public_key().to_hex();
        let peer_messaging = crate::messaging::Messaging::open(peer_dir.path(), peer_keys).unwrap();
        let invite_url = peer_messaging.invite().unwrap();
        let private_ids: Vec<String> = {
            let mut s = state.lock().unwrap();
            let m = s.messaging.as_mut().unwrap();
            assert!(m.accept_invite_locally(&invite_url).unwrap());
            m.send(&peer_id, "first isolated private note").unwrap();
            m.send(&peer_id, "second isolated private note").unwrap();
            m.pending_outbound()
                .into_iter()
                .map(|e| e.id.to_hex())
                .collect()
        };
        assert!(
            private_ids.len() >= 2,
            "Expected multiple queued private envelopes"
        );
        let private_started = Instant::now();
        notify.notify_waiters();
        let private_deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let remaining = state
                .lock()
                .unwrap()
                .messaging
                .as_ref()
                .unwrap()
                .pending_outbound()
                .len();
            if remaining == 0 {
                break;
            }
            assert!(
                Instant::now() < private_deadline,
                "Private outbox did not wake and flush on Notify (elapsed {:?}, remaining {remaining})",
                private_started.elapsed()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let used_private_conns: Vec<usize> = {
            let map = event_connections.lock().unwrap();
            private_ids
                .iter()
                .map(|id| *map.get(id).expect("private event received by relay"))
                .collect()
        };
        let unique_private_conns: HashSet<usize> = used_private_conns.iter().copied().collect();
        assert_eq!(
            unique_private_conns.len(),
            private_ids.len(),
            "Each private outbound event must use its own isolated anonymous connection"
        );
        assert!(
            unique_private_conns.is_disjoint(&used_public_conns),
            "Private outbound connections must never share the public outbox connection"
        );

        stopped.store(true, Ordering::Release);
        notify.notify_waiters();
        let _ = tokio::time::timeout(Duration::from_secs(2), public_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), private_outbox_task).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), private_task).await;
        server.abort();
    }
}
