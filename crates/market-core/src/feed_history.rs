//! Stored listings, shown while the servers still send them.
use crate::{State, listing, store::PreparedListing};
use nostr::{Filter, RelayMessage, RelayUrl, SubscriptionId};
use nostr_pubsub::EventVerificationCache;
use nostr_pubsub_relay::RelayEventBus;
use nostr_sdk::RelayPoolNotification;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{broadcast::error::RecvError, oneshot},
    time::{Instant, sleep_until},
};

/// Once most servers have answered, the others get this long, as on the web.
const REST_OF_SERVERS: Duration = Duration::from_millis(1500);
/// The longest wait before the list counts as loaded. Phones can take many seconds to connect,
/// and nobody should read that they are offline meanwhile.
const ANSWER_TIME: Duration = Duration::from_secs(10);
/// A server that connects late can still send what it has.
const OPEN_TIME: Duration = Duration::from_secs(60);
/// Listings that arrive close together appear together.
const TOGETHER: Duration = Duration::from_millis(150);

/// Asks every server at once and shows each listing soon after it arrives, so that a silent
/// server holds nothing up. `enough` hears when the list counts as loaded.
pub(crate) async fn load(
    bus: RelayEventBus,
    state: Arc<Mutex<State>>,
    filters: Vec<Filter>,
    enough: oneshot::Sender<()>,
) {
    let started = Instant::now();
    let mut messages = bus.client().notifications();
    let mut asked = Vec::new();
    // Who still has to answer what. Nothing else is taken from a server, so it can't flood.
    let mut waiting = HashSet::new();
    for filter in filters {
        if let Ok(sent) = bus
            .client()
            .subscribe_to(bus.relays().iter().map(String::as_str), filter, None)
            .await
        {
            let id = sent.val;
            waiting.extend(sent.success.into_iter().map(|relay| (relay, id.clone())));
            asked.push(id);
        }
    }
    let servers = unanswered(&waiting);
    let closes = started + OPEN_TIME;
    let mut enough = Some(enough);
    let mut enough_at = started + ANSWER_TIME;
    let mut verification = EventVerificationCache::default();
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    let mut show_at = None;
    while !waiting.is_empty() {
        tokio::select! {
            message = messages.recv() => match message {
                Ok(RelayPoolNotification::Message { relay_url, message }) => match message {
                    RelayMessage::Event { subscription_id, event }
                        if waiting.iter().any(|(relay, id)| *relay == relay_url && id == subscription_id.as_ref()) =>
                    {
                        if let Ok(event) = verification.verify(event.into_owned())
                            && seen.insert(event.as_event().id)
                            && let Ok(listing) = PreparedListing::parse_verified(&event, listing::now())
                        {
                            found.push(listing);
                            show_at.get_or_insert_with(|| Instant::now() + TOGETHER);
                        }
                    }
                    RelayMessage::EndOfStoredEvents(id)
                    | RelayMessage::Closed { subscription_id: id, .. } => {
                        if waiting.remove(&(relay_url, id.into_owned()))
                            && unanswered(&waiting) * 2 < servers
                        {
                            enough_at = enough_at.min(Instant::now() + REST_OF_SERVERS);
                        }
                    }
                    _ => {}
                },
                Ok(RelayPoolNotification::Shutdown) | Err(RecvError::Closed) => break,
                Ok(_) | Err(RecvError::Lagged(_)) => {}
            },
            () = sleep_until(show_at.unwrap_or(closes)), if show_at.is_some() => {
                show_at = None;
                show(&state, &mut found);
            }
            () = sleep_until(enough_at), if enough.is_some() => {
                show(&state, &mut found);
                if let Some(enough) = enough.take() {
                    let _ = enough.send(());
                }
            }
            () = sleep_until(closes) => break,
        }
    }
    show(&state, &mut found);
    if let Some(enough) = enough {
        let _ = enough.send(());
    }
    for id in &asked {
        bus.client().unsubscribe(id).await;
    }
}

/// How many servers haven't answered everything yet.
fn unanswered(waiting: &HashSet<(RelayUrl, SubscriptionId)>) -> usize {
    waiting
        .iter()
        .map(|(relay, _)| relay)
        .collect::<HashSet<_>>()
        .len()
}

fn show(state: &Mutex<State>, found: &mut Vec<PreparedListing>) {
    if found.is_empty() {
        return;
    }
    let mut s = state.lock().unwrap();
    if s.store.ingest_batch(std::mem::take(found)).unwrap_or(0) > 0 {
        s.note_listings_changed();
    }
}
