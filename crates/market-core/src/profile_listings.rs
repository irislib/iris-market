//! A bounded public author feed, independent of Browse filters and private inboxes.
use crate::{State, image_proxy, listing, model::Listing, store::Store};
use anyhow::Result;
use nostr::{Event, Filter, JsonUtil, PublicKey};
use nostr_pubsub::{EventBus, NostrEventSubscriber, QueryOptions};
use nostr_pubsub_relay::RelayEventBus;
use serde::Serialize;
use std::{
    collections::HashSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{runtime::Runtime, sync::Notify};

mod collections;
pub(crate) use collections::open as open_collection;

const PAGE_SIZE: usize = 48;
const MAX_RECORDS: usize = 240;
const MAX_DELIVERIES: usize = 1024;
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct Page {
    pub author: String,
    pub listings: Vec<Listing>,
    pub collections: Vec<crate::collections::ProductCollection>,
    pub collections_error: Option<String>,
    pub loading: bool,
    pub can_load_more: bool,
    pub error: Option<String>,
}
#[derive(Default)]
struct Control {
    cancelled: AtomicBool,
    wake: Notify,
    updates: Notify,
}
pub(crate) struct Feed {
    pub author: String,
    limit: usize,
    loading: bool,
    has_more: bool,
    error: Option<String>,
    collections_error: Option<String>,
    control: Arc<Control>,
    selected: Option<(String, Arc<Control>)>,
    deliveries: usize,
    bytes: usize,
    seen: HashSet<nostr::EventId>,
}
impl Control {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.wake.notify_one();
    }
}
impl Feed {
    pub fn cancel(&self) {
        self.control.cancel();
        if let Some((_, member)) = &self.selected {
            member.cancel();
        }
    }
    fn owns(&self, token: &Arc<Control>) -> bool {
        Arc::ptr_eq(&self.control, token)
            || self
                .selected
                .as_ref()
                .is_some_and(|(_, c)| Arc::ptr_eq(c, token))
    }
    pub(crate) fn collection_changed(&self) {
        self.control.updates.notify_one();
        if let Some((_, member)) = &self.selected {
            member.updates.notify_one();
        }
    }
    pub fn snapshot(
        &self,
        store: &Store,
        owner: &str,
        signer: &image_proxy::ProxySigner,
        rates: &crate::rates::RateBook,
        currency: &str,
        now: u64,
    ) -> Result<(Page, Option<u64>)> {
        let mut listings =
            crate::variations::collapse(store.listings_for_author(owner, &self.author, now)?);
        let more_cached = listings.len() > self.limit;
        listings.truncate(self.limit);
        let (mut collections, next_collection_expiry) = store.profile_collections_with_expiry(
            &self.author,
            owner,
            self.selected.as_ref().map(|(id, _)| id.as_str()),
            now,
        )?;
        for listing in listings.iter_mut().chain(
            collections
                .iter_mut()
                .flat_map(|c| c.members.iter_mut().filter_map(|m| m.listing.as_mut())),
        ) {
            crate::rates::project(listing, rates, currency, now);
            crate::listing::present_photos(listing, signer);
        }
        Ok((
            Page {
                author: self.author.clone(),
                listings,
                collections,
                collections_error: self.collections_error.clone(),
                loading: self.loading,
                can_load_more: self.limit < MAX_RECORDS && (self.has_more || more_cached),
                error: self.error.clone(),
            },
            next_collection_expiry,
        ))
    }
}
pub(crate) fn start(
    runtime: &Runtime,
    state: Arc<Mutex<State>>,
    author: &str,
    more: bool,
) -> Result<()> {
    let (relays, control, limit, demo, selected) = {
        let mut s = state.lock().unwrap();
        let limit = if more {
            let feed = s
                .profile_listings
                .as_ref()
                .filter(|feed| feed.author == author)
                .ok_or_else(|| anyhow::anyhow!("Open this profile first"))?;
            if feed.loading || (feed.limit >= MAX_RECORDS && feed.error.is_none()) {
                return Ok(());
            }
            if feed.error.is_some() {
                feed.limit
            } else {
                (feed.limit + PAGE_SIZE).min(MAX_RECORDS)
            }
        } else {
            PAGE_SIZE
        };
        let selected = s.profile_listings.take().and_then(|feed| {
            feed.cancel();
            (feed.author == author)
                .then(|| feed.selected.map(|(id, _)| id))
                .flatten()
        });
        let control = Arc::new(Control::default());
        let demo = s.demo;
        let relays = s.settings.relays.clone();
        s.profile_listings = Some(Feed {
            author: author.into(),
            limit,
            loading: !demo && !relays.is_empty(),
            has_more: false,
            error: None,
            collections_error: None,
            control: control.clone(),
            selected: None,
            deliveries: 0,
            bytes: 0,
            seen: HashSet::new(),
        });
        s.revision += 1;
        (relays, control, limit, demo, selected)
    };
    if let Some(id) = selected {
        let _ = open_collection(runtime, state.clone(), author.into(), Some(id));
    }
    if !demo && !relays.is_empty() {
        runtime.spawn(run(
            state,
            relays,
            PublicKey::from_hex(author)?,
            control,
            limit,
        ));
    }
    Ok(())
}
fn ingest(state: &Arc<Mutex<State>>, control: &Arc<Control>, author: PublicKey, event: &Event) {
    if control.cancelled.load(Ordering::Acquire)
        || event.pubkey != author
        || !listing::kinds().contains(&event.kind)
    {
        return;
    }
    let mut s = state.lock().unwrap();
    let Some(feed) = s
        .profile_listings
        .as_mut()
        .filter(|feed| Arc::ptr_eq(&feed.control, control))
    else {
        return;
    };
    feed.deliveries += 1;
    if feed.deliveries > MAX_DELIVERIES {
        feed.loading = false;
        feed.error = Some("Some listings couldn’t be loaded. Try again.".into());
        feed.cancel();
        s.revision += 1;
        return;
    }
    if !feed.seen.insert(event.id) {
        return;
    }
    feed.bytes += event.as_json().len();
    if feed.bytes > MAX_BYTES || feed.seen.len() > MAX_RECORDS * 2 {
        feed.loading = false;
        feed.error = Some("Some listings couldn’t be loaded. Try again.".into());
        feed.cancel();
        s.revision += 1;
        return;
    }
    if let Ok(true) = s.store.ingest(event, listing::now(), false) {
        s.note_listings_changed();
    }
}
fn ingest_batch(
    state: &Arc<Mutex<State>>,
    control: &Arc<Control>,
    items: Vec<(nostr::EventId, usize, Option<crate::store::PreparedListing>)>,
) {
    if items.is_empty() || control.cancelled.load(Ordering::Acquire) {
        return;
    }
    let mut s = state.lock().unwrap();
    let mut admitted = Vec::with_capacity(items.len());
    let mut overflowed = false;
    {
        let Some(feed) = s
            .profile_listings
            .as_mut()
            .filter(|feed| Arc::ptr_eq(&feed.control, control))
        else {
            return;
        };
        for (id, raw_len, parsed) in items {
            feed.deliveries += 1;
            if feed.deliveries > MAX_DELIVERIES {
                feed.loading = false;
                feed.error = Some("Some listings couldn’t be loaded. Try again.".into());
                feed.cancel();
                overflowed = true;
                break;
            }
            if !feed.seen.insert(id) {
                continue;
            }
            feed.bytes += raw_len;
            if feed.bytes > MAX_BYTES || feed.seen.len() > MAX_RECORDS * 2 {
                feed.loading = false;
                feed.error = Some("Some listings couldn’t be loaded. Try again.".into());
                feed.cancel();
                overflowed = true;
                break;
            }
            if let Some(parsed) = parsed {
                admitted.push(parsed);
            }
        }
    }
    let changed = if admitted.is_empty() {
        0
    } else {
        s.store.ingest_batch(admitted).unwrap_or(0)
    };
    if changed > 0 {
        s.note_listings_changed();
    } else if overflowed {
        s.revision += 1;
    }
}
fn finish(state: &Arc<Mutex<State>>, control: &Arc<Control>, count: Option<usize>) {
    let mut s = state.lock().unwrap();
    if let Some(feed) = s
        .profile_listings
        .as_mut()
        .filter(|feed| Arc::ptr_eq(&feed.control, control))
    {
        if control.cancelled.load(Ordering::Acquire) && feed.error.is_some() {
            return;
        }
        feed.loading = false;
        feed.has_more = count.is_some_and(|count| count >= feed.limit);
        feed.error = if count.is_none() {
            Some("Couldn’t refresh listings. Try again.".into())
        } else {
            None
        };
        s.revision += 1;
    }
}
async fn run(
    state: Arc<Mutex<State>>,
    relays: Vec<String>,
    author: PublicKey,
    control: Arc<Control>,
    limit: usize,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let bus = match RelayEventBus::new(relays, Duration::from_secs(5)).await {
        Ok(bus) => bus,
        Err(_) => {
            collections::mark_error(&state, &control);
            finish(&state, &control, None);
            return;
        }
    };
    if control.cancelled.load(Ordering::Acquire) {
        bus.client().shutdown().await;
        return;
    }
    tokio::select! {
        _ = control.wake.notified() => { bus.client().shutdown().await; return; },
        _ = bus.client().wait_for_connection(Duration::from_secs(3)) => {}
    }
    let filter = Filter::new().author(author).limit(limit);
    let target = state.clone();
    let token = control.clone();
    let subscription = bus
        .subscribe(
            listing::filters(filter.clone()),
            Arc::new(move |received| ingest(&target, &token, author, received.event.as_event())),
        )
        .await;
    let subscription = match subscription {
        Ok(subscription) => subscription,
        Err(_) => {
            collections::mark_error(&state, &control);
            finish(&state, &control, None);
            bus.client().shutdown().await;
            return;
        }
    };
    // Streaming starts before this bounded historical query. Cached data and new
    // events are visible immediately; EOSE never gates opening the profile.
    let history = async {
        match tokio::time::timeout(
            Duration::from_secs(6),
            bus.query(
                listing::filters(filter),
                QueryOptions { limit: Some(limit) },
            ),
        )
        .await
        {
            Ok(Ok(report)) => {
                let count = report.events.len();
                let now = listing::now();
                let mut prepared = Vec::with_capacity(count);
                for received in report.events {
                    if control.cancelled.load(Ordering::Acquire) {
                        break;
                    }
                    let event = received.event.as_event();
                    if event.pubkey != author || !listing::kinds().contains(&event.kind) {
                        continue;
                    }
                    let parsed = crate::store::PreparedListing::parse(event, now).ok();
                    let raw_len = parsed
                        .as_ref()
                        .map_or_else(|| event.as_json().len(), |p| p.raw.len());
                    prepared.push((event.id, raw_len, parsed));
                }
                ingest_batch(&state, &control, prepared);
                finish(&state, &control, Some(count));
            }
            _ => finish(&state, &control, None),
        }
        tokio::time::sleep_until(deadline).await;
    };
    tokio::select! {
        _ = control.wake.notified() => {},
        _ = tokio::time::sleep_until(deadline) => {},
        _ = async { tokio::join!(history, collections::observe(&bus,&state,&control,author,None)); } => {},
    }
    let _ = subscription.close().await;
    bus.client().shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delivery_budget_stops_stream_and_preserves_retry_error() {
        let dir = tempfile::tempdir().unwrap();
        Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&crate::model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let app = crate::Market::open(dir.path(), &crate::generate_secret_key(), false).unwrap();
        let keys = nostr::Keys::generate();
        app.command(
            &serde_json::json!({"type":"load_profile","author":keys.public_key().to_hex()})
                .to_string(),
        )
        .unwrap();
        let token = app
            .state
            .lock()
            .unwrap()
            .profile_listings
            .as_ref()
            .unwrap()
            .control
            .clone();
        let draft = crate::model::Draft {
            coordinates: None,
            title: "Fixture".into(),
            description: String::new(),
            side: "offer".into(),
            price: "1".into(),
            currency: "EUR".into(),
            delivery_cost: String::new(),
            location: String::new(),
            category: "Other".into(),
            tags: Vec::new(),
            escrow: None,
            service_areas: None,
            image_url: None,
            photos: Vec::new(),
            expires_at: None,
        };
        let event = listing::build(&keys, &draft, "fixture", listing::now(), false).unwrap();
        for _ in 0..=MAX_DELIVERIES {
            ingest(&app.state, &token, keys.public_key(), &event);
        }
        assert!(token.cancelled.load(Ordering::Acquire));
        finish(&app.state, &token, Some(1));
        let state = app.state.lock().unwrap();
        let feed = state.profile_listings.as_ref().unwrap();
        assert!(!feed.loading);
        assert!(feed.error.is_some());
        assert_eq!(feed.seen.len(), 1);
        drop(state);
        app.shutdown();
    }
}
