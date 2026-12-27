//! Keeps a person's own devices level. An order, a payment step or a chat that one of them
//! missed comes over from another, on the same private channel as their messages.
//! What came before a device joined needs a yes on the device that has it.
use super::*;
use nostr_double_ratchet_sync::{
    DEVICE_SYNC_KIND, DeviceSync, Entry, Host, Limits, Packet, Window,
};
use serde_json::{Value, json};
use std::collections::VecDeque;

const ORDERS: &str = "orders";
const STEPS: &str = "steps";
const MESSAGES: &str = "messages";
const SCOPES: [&str; 3] = [ORDERS, STEPS, MESSAGES];
/// A packet older than this belongs to a comparison that is over.
const FRESH: u64 = 600;
const EXPIRES: u64 = 120;
const GREET_EVERY: u64 = 30 * 60;
const POLL_EVERY: u64 = 5;
/// Room left in the outbox for what the person writes.
const OUTBOX_SHARE: usize = MAX_OUTBOX / 4;

/// What the person sees and decides about their other devices.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DeviceHistory {
    /// Other devices of this person that lack what this one has from before they joined.
    pub asking: Vec<String>,
    /// The same, after a "not now".
    pub declined: Vec<String>,
    /// Earlier orders and messages are on another device, which has not sent them yet.
    pub waiting: bool,
    pub receiving: bool,
}

#[derive(Default)]
struct Greeting {
    at: u64,
    wait: u64,
}
/// Only lives as long as the app is open: a comparison cut short simply starts again.
pub(super) struct Exchange {
    sync: Option<DeviceSync>,
    queue: VecDeque<(String, Packet)>,
    /// The shared engine hands a new message over twice before it is settled.
    handled: VecDeque<nostr::EventId>,
    greetings: BTreeMap<String, Greeting>,
    polled: u64,
    /// Cached `(valid_until, oldest_timestamp)` across orders, trade steps, and messages.
    oldest_history: std::cell::Cell<Option<(u64, Option<u64>)>>,
}
impl Default for Exchange {
    fn default() -> Self {
        Self {
            sync: Some(DeviceSync::new(SCOPES, Limits::default())),
            queue: VecDeque::new(),
            handled: VecDeque::new(),
            greetings: BTreeMap::new(),
            polled: 0,
            oldest_history: std::cell::Cell::new(None),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct SharedMessage {
    chat: String,
    id: String,
    mine: bool,
    at: u64,
    #[serde(default)]
    ms: u64,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    order: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context: Option<crate::conversation_context::MessageContext>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    update: bool,
}
impl SharedMessage {
    fn valid(&self) -> bool {
        is_key(&self.chat)
            && is_key(&self.id)
            && !too_long(&self.text)
            && self.at <= now() + 300
            && self.order.as_ref().is_none_or(|id| id.len() <= 128)
            && self.context.as_ref().is_none_or(|c| c.validate().is_ok())
    }
}

fn is_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn identity(text: &str) -> String {
    use sha2::Digest;
    format!("{:x}", Sha256::digest(text.as_bytes()))
}
fn message_identity(chat: &str, id: &str) -> String {
    identity(&format!("message\n{chat}\n{id}"))
}

impl Host for Messaging {
    fn authorized(&self, device: &str) -> bool {
        self.state.device_access.grants(device).is_some()
    }
    fn grants(&self, device: &str) -> u64 {
        self.state.device_access.grants(device).unwrap_or(u64::MAX)
    }
    fn accepts(&self, device: &str, scope: &str) -> u64 {
        let since = self.state.device_access.accepts(device).unwrap_or(u64::MAX);
        match self.retention() {
            // Chats this device has already deleted stay deleted.
            Retention::Expire { seconds } if scope == MESSAGES => {
                since.max(now().saturating_sub(seconds.into()))
            }
            _ => since,
        }
    }
    fn list(&self, _device: &str, scope: &str, window: Window) -> Vec<Entry> {
        let entry = |(id, at): (String, u64)| Entry { id, at };
        match scope {
            ORDERS => self
                .state
                .orders
                .shared_entries()
                .filter(|(_, at, _)| window.contains(*at))
                .map(|(text, at, _)| entry((identity(&text), at)))
                .collect(),
            STEPS => self
                .shared_steps()
                .filter(|(_, at, _)| window.contains(*at))
                .map(|(text, at, _)| entry((identity(&text), at)))
                .collect(),
            MESSAGES => self
                .shared_messages()
                .filter(|(_, m)| window.contains(m.created_at))
                .map(|(chat, m)| entry((message_identity(chat, &m.id), m.created_at)))
                .collect(),
            _ => Vec::new(),
        }
    }
    fn load(&self, _device: &str, scope: &str, ids: &[String]) -> Vec<Value> {
        let wanted: std::collections::HashSet<_> = ids.iter().map(String::as_str).collect();
        match scope {
            ORDERS => self
                .state
                .orders
                .shared_entries()
                .filter(|(text, _, _)| wanted.contains(identity(text).as_str()))
                .filter_map(|(_, _, id)| self.state.orders.shared_order(id))
                .collect(),
            STEPS => self
                .shared_steps()
                .filter(|(text, _, _)| wanted.contains(identity(text).as_str()))
                .map(|(_, _, step)| json!(step))
                .collect(),
            MESSAGES => self
                .shared_messages()
                .filter(|(chat, m)| wanted.contains(message_identity(chat, &m.id).as_str()))
                .map(|(chat, m)| {
                    json!(SharedMessage {
                        chat: chat.into(),
                        id: m.id.clone(),
                        mine: m.mine,
                        at: m.created_at,
                        ms: m.created_at_ms,
                        // Whoever holds a payment string can spend it, so it stays here.
                        text: cashu_content(&m.text).0,
                        expires: m.expires_at,
                        order: m.order_id.clone(),
                        context: m.context.clone(),
                        update: m.update,
                    })
                })
                .collect(),
            _ => Vec::new(),
        }
    }
    fn identify(&self, scope: &str, record: &Value) -> Option<Entry> {
        let (text, at) = match scope {
            ORDERS => crate::orders::OrderBook::shared_identity(record)?,
            STEPS => trade_steps::shared_identity(record)?,
            MESSAGES => {
                let m: SharedMessage = serde_json::from_value(record.clone()).ok()?;
                if !m.valid() || m.chat == self.owner.to_hex() {
                    return None;
                }
                return Some(Entry {
                    id: message_identity(&m.chat, &m.id),
                    at: m.at,
                });
            }
            _ => return None,
        };
        Some(Entry {
            id: identity(&text),
            at,
        })
    }
    fn save(&mut self, device: &str, scope: &str, records: Vec<Value>) -> usize {
        let owner = self.owner.to_hex();
        match scope {
            ORDERS => {
                let book = &mut self.state.orders;
                let news = records
                    .iter()
                    .filter(|record| book.import(record, &owner, now()))
                    .count();
                // The conversations of these orders. Without room for one, the order still counts.
                let _ = self.prepare_order_threads();
                news
            }
            STEPS => records
                .iter()
                .filter(|record| self.import_step(record))
                .count(),
            MESSAGES => {
                let joined = self.state.device_access.since(device).unwrap_or(u64::MAX);
                self.import_messages(records, joined)
            }
            _ => 0,
        }
    }
}

/// A record for the optional copy on our server, named the same way as between devices.
pub(crate) struct CopyRecord {
    pub id: String,
    pub scope: &'static str,
    pub value: Value,
}

impl Messaging {
    pub(crate) fn device_key(&self) -> PublicKey {
        self.keys.public_key()
    }
    /// Changes whenever something private was written.
    pub(crate) fn written(&self) -> Option<[u8; 32]> {
        self.last_saved_state_hash
    }
    pub(crate) fn saved_copy(&self) -> &crate::server_copy::Saved {
        &self.state.server_copy
    }
    pub(crate) fn save_copy(&mut self, saved: crate::server_copy::Saved) -> MessagingResult<()> {
        self.transaction(|this| {
            this.state.server_copy = saved;
            Ok(())
        })
    }
    /// What the person's devices share with each other. Money codes are never part of it.
    pub(crate) fn copy_records(&self) -> Vec<CopyRecord> {
        let all = Window {
            since: 0,
            until: u64::MAX,
        };
        SCOPES
            .into_iter()
            .flat_map(|scope| {
                let ids: Vec<_> = self
                    .list("", scope, all)
                    .into_iter()
                    .map(|entry| entry.id)
                    .collect();
                self.load("", scope, &ids)
                    .into_iter()
                    .filter_map(move |value| {
                        let id = self.identify(scope, &value)?.id;
                        Some(CopyRecord { id, scope, value })
                    })
            })
            .collect()
    }
    /// Orders come first: messages and steps belong to them. All of it is history, so nothing alerts.
    pub(crate) fn take_copy(
        &mut self,
        mut found: BTreeMap<String, Vec<Value>>,
    ) -> MessagingResult<usize> {
        self.transaction(|this| {
            if !this.follows_devices() && !this.has_history_before(u64::MAX) {
                this.state.server_copy.came_first = true;
            }
            Ok(SCOPES
                .into_iter()
                .filter_map(|scope| Some((scope, found.remove(scope)?)))
                .map(|(scope, records)| this.save("", scope, records))
                .sum())
        })
    }

    /// Messages another device can use. What is still being sent arrives there by itself, and
    /// an older kind of agreement only works with keys that stay on this device.
    fn shared_messages(&self) -> impl Iterator<Item = (&str, &Message)> {
        let at = now();
        let policy = self.retention();
        self.state.conversations.values().flat_map(move |chat| {
            chat.messages
                .iter()
                .filter(move |m| {
                    is_key(&m.id)
                        && m.escrow.is_none()
                        && !(m.mine && matches!(m.delivery.as_str(), "pending" | "failed"))
                        && policy.visible(m.created_at, m.expires_at, at)
                })
                .map(|m| (chat.id.as_str(), m))
        })
    }

    fn import_messages(&mut self, records: Vec<Value>, joined: u64) -> usize {
        let (at, policy) = (now(), self.retention());
        let mut chats: BTreeMap<String, Vec<Message>> = BTreeMap::new();
        for record in records {
            let Ok(m) = serde_json::from_value::<SharedMessage>(record) else {
                continue;
            };
            if !m.valid() || !policy.visible(m.at, m.expires, at) {
                continue;
            }
            chats.entry(m.chat).or_default().push(Message {
                expires_at: m.expires,
                context: m.context,
                id: m.id,
                text: m.text,
                mine: m.mine,
                created_at: m.at,
                created_at_ms: if m.ms / 1000 == m.at { m.ms } else { 0 },
                delivery: if m.mine { "sent" } else { "received" }.into(),
                reactions: Vec::new(),
                order_id: m.order,
                escrow: None,
                cashu: None,
                money: None,
                came: None,
                refund: false,
                other_order: false,
                took_back: false,
                update: m.update,
                read: !m.mine && m.at < joined,
            });
        }
        let mut news = 0;
        for (chat, messages) in chats {
            if self.ensure_conversation(&chat).is_err() {
                continue;
            }
            let Some(thread) = self.state.conversations.get_mut(&chat) else {
                continue;
            };
            let known: std::collections::HashSet<_> =
                thread.messages.iter().map(|m| m.id.clone()).collect();
            let room = MAX_THREAD_MESSAGES.saturating_sub(thread.messages.len());
            let fresh: Vec<_> = messages
                .into_iter()
                .filter(|m| !known.contains(&m.id))
                .take(room)
                .collect();
            news += fresh.len();
            thread.messages.extend(fresh);
            thread.messages.sort_by_key(message_sort_millis);
        }
        if news > 0 {
            self.link_order_messages();
            // A reaction can arrive before the message it belongs to.
            let _ = self.apply_waiting_controls();
        }
        news
    }

    pub(super) fn invalidate_oldest_history(&self) {
        self.exchange.oldest_history.set(None);
    }

    fn oldest_history_at(&self, at: u64) -> Option<u64> {
        if let Some((valid_until, oldest)) = self.exchange.oldest_history.get()
            && at < valid_until
        {
            return oldest;
        }
        let mut oldest = self.state.orders.oldest_created_at();
        if let Some(step_min) = self.state.trade_steps.iter().map(|r| r.created_at).min() {
            oldest = Some(oldest.map_or(step_min, |o| o.min(step_min)));
        }
        let policy = self.retention();
        let mut valid_until = u64::MAX;
        for chat in self.state.conversations.values() {
            for m in &chat.messages {
                if is_key(&m.id)
                    && m.escrow.is_none()
                    && !(m.mine && matches!(m.delivery.as_str(), "pending" | "failed"))
                    && policy.visible(m.created_at, m.expires_at, at)
                {
                    oldest = Some(oldest.map_or(m.created_at, |o| o.min(m.created_at)));
                    if let Some(deadline) = policy.deadline(m.created_at, m.expires_at) {
                        valid_until = valid_until.min(deadline);
                    }
                }
            }
        }
        self.exchange
            .oldest_history
            .set(Some((valid_until, oldest)));
        oldest
    }

    fn has_history_before(&self, since: u64) -> bool {
        self.oldest_history_at(now())
            .is_some_and(|oldest| oldest < since)
    }

    fn listed_devices(&self) -> Option<Vec<PublicKey>> {
        let heads = self.state.authorization_heads.get(&self.owner.to_hex())?;
        let [head] = heads.as_slice() else {
            return None;
        };
        let devices: Vec<_> = iris_chat_protocol::AppKeys::from_event(head)
            .ok()?
            .get_all_devices()
            .iter()
            .map(|device| device.identity_pubkey)
            .collect();
        devices.contains(&self.keys.public_key()).then_some(devices)
    }
    fn follows_devices(&self) -> bool {
        self.listed_devices().is_some()
    }

    /// Follows the signed device list. An unclear list, or one without this device, says nothing.
    /// Returns whether there is something new to save.
    pub(super) fn follow_devices(&mut self) -> bool {
        let Some(devices) = self.listed_devices() else {
            return false;
        };
        let me = self.keys.public_key();
        let others: Vec<_> = devices
            .into_iter()
            .filter(|device| *device != me)
            .map(|device| device.to_hex())
            .collect();
        // What came from the copy online says nothing about who was here first.
        let came_first = std::mem::take(&mut self.state.server_copy.came_first);
        let empty = came_first || !self.has_history_before(u64::MAX);
        let changed = self.state.device_access.follow(&others, empty, now()) || came_first;
        let exchange = &mut self.exchange;
        exchange
            .greetings
            .retain(|device, _| others.contains(device));
        exchange.queue.retain(|(device, _)| others.contains(device));
        for device in others {
            exchange.greetings.entry(device).or_default();
        }
        changed
    }

    /// What the person sees about their other devices, or nothing while there are none.
    pub fn device_history(&self) -> Option<DeviceHistory> {
        let access = &self.state.device_access;
        let others: Vec<_> = self.exchange.greetings.keys().cloned().collect();
        if others.is_empty() {
            return None;
        }
        let missing = |device: &str| {
            access
                .since(device)
                .is_some_and(|since| self.has_history_before(since))
        };
        let receiving = self.exchange.sync.as_ref().is_some_and(|sync| {
            others.iter().any(|device| {
                SCOPES.iter().any(|scope| {
                    let outcome = sync.outcome(device, scope);
                    outcome.running && outcome.received > 0
                })
            })
        });
        Some(DeviceHistory {
            asking: access
                .asking()
                .into_iter()
                .filter(|(_, since)| self.has_history_before(*since))
                .map(|(device, _)| device.into())
                .collect(),
            declined: access
                .declined()
                .into_iter()
                .filter(|device| missing(device))
                .map(Into::into)
                .collect(),
            waiting: access.waiting(),
            receiving,
        })
    }

    /// The person's answer to whether `device` gets what came before it joined.
    pub fn share_history(&mut self, device: &str, share: bool) -> MessagingResult<()> {
        self.require_authorization()?;
        self.transaction(|this| {
            if !this.state.device_access.answer(device, share) {
                return Err("That device is not signed in to your profile".into());
            }
            Ok(())
        })?;
        self.exchange
            .greetings
            .insert(device.into(), Greeting::default());
        Ok(())
    }

    pub(super) fn receive_packet(&mut self, device: PublicKey, inner: &UnsignedEvent) {
        let (device, at) = (device.to_hex(), now());
        if self.state.device_access.grants(&device).is_none()
            || inner.created_at.as_secs().abs_diff(at) > FRESH
        {
            return;
        }
        let handled = &mut self.exchange.handled;
        if inner.id.is_some_and(|id| handled.contains(&id)) {
            return;
        }
        handled.extend(inner.id);
        if handled.len() > 64 {
            handled.pop_front();
        }
        let Some(packet) = Packet::parse(&inner.content) else {
            return;
        };
        if let Packet::Hello {
            since, scopes, ask, ..
        } = &packet
        {
            if !scopes.iter().any(|scope| SCOPES.contains(&scope.as_str())) {
                return;
            }
            let written = message_millis(inner);
            if !self.state.device_access.heard(&device, *since, written) {
                return;
            }
            // The answer that goes out now says all there is to say. Without one, a greeting
            // that is due, such as after a yes, still has to go out.
            if *ask {
                self.greeted(&device, at);
            }
        }
        self.with_sync(|sync, this| {
            let replies = sync.receive(this, &device, packet, at);
            replies.into_iter().map(|p| (device.clone(), p)).collect()
        });
    }

    fn with_sync(&mut self, run: impl FnOnce(&mut DeviceSync, &mut Self) -> Vec<(String, Packet)>) {
        if let Some(mut sync) = self.exchange.sync.take() {
            let packets = run(&mut sync, self);
            self.exchange.sync = Some(sync);
            self.exchange.queue.extend(packets);
        }
    }

    fn greeted(&mut self, device: &str, at: u64) {
        self.exchange.greetings.insert(
            device.into(),
            Greeting {
                at: at + GREET_EVERY,
                wait: 0,
            },
        );
    }

    fn comparing(&self) -> bool {
        self.exchange.sync.as_ref().is_some_and(DeviceSync::running)
    }

    /// When this device next has something to say to the person's other ones.
    pub(super) fn next_sync(&self, at: u64) -> Option<u64> {
        if self.exchange.greetings.is_empty() || !self.can_send() || !self.is_registered() {
            return None;
        }
        let greeting = self.exchange.greetings.values().map(|g| g.at).min();
        let poll = self
            .comparing()
            .then_some(self.exchange.polled + POLL_EVERY);
        let queued = (!self.exchange.queue.is_empty()).then_some(
            if self.state.outbox.len() < OUTBOX_SHARE {
                at
            } else {
                at + 2
            },
        );
        [greeting, poll, queued].into_iter().flatten().min()
    }

    pub(super) fn sync_devices(&mut self) -> MessagingResult<()> {
        let at = now();
        if self.next_sync(at).is_none_or(|due| due > at) {
            return Ok(());
        }
        let due: Vec<_> = self
            .exchange
            .greetings
            .iter()
            .filter(|(_, greeting)| greeting.at <= at)
            .map(|(device, _)| device.clone())
            .collect();
        for device in due {
            let hello = self
                .exchange
                .sync
                .as_ref()
                .map(|sync| sync.hello(self, &device, true));
            let Some(hello) = hello else { continue };
            // One still waiting to go out may say what no longer holds.
            self.exchange
                .queue
                .retain(|(other, p)| *other != device || !matches!(p, Packet::Hello { .. }));
            if self.send_packet(&device, &hello)? {
                self.greeted(&device, at);
            } else if let Some(greeting) = self.exchange.greetings.get_mut(&device) {
                // Not reachable yet. A device that is gone for good should cost next to nothing.
                greeting.wait = (greeting.wait * 2).clamp(5, GREET_EVERY);
                greeting.at = at + greeting.wait;
            }
        }
        if self.comparing() && self.exchange.polled + POLL_EVERY <= at {
            self.exchange.polled = at;
            self.with_sync(|sync, this| sync.poll(this, at));
        }
        while self.state.outbox.len() < OUTBOX_SHARE {
            let Some((device, packet)) = self.exchange.queue.pop_front() else {
                break;
            };
            if !self.send_packet(&device, &packet)? {
                self.exchange.queue.retain(|(other, _)| *other != device);
            }
        }
        Ok(())
    }

    /// Goes to this one device only. The person's others may not have been approved for it.
    fn send_packet(&mut self, device: &str, packet: &Packet) -> MessagingResult<bool> {
        let target = PublicKey::from_hex(device).map_err(protocol_error)?;
        let ms = self.next_message_millis();
        let rumor = nostr::EventBuilder::new(Kind::from(DEVICE_SYNC_KIND as u16), packet.to_json())
            .tags([
                nostr::Tag::public_key(self.owner),
                nostr::Tag::parse(["ms", &ms.to_string()]).map_err(protocol_error)?,
            ])
            .custom_created_at(nostr::Timestamp::from(ms / 1000))
            .build(self.keys.public_key());
        let Some(sent) = self
            .engine
            .send_to_own_device(target, rumor, UnixSeconds(now()))
            .map_err(protocol_error)?
        else {
            return Ok(false);
        };
        self.queue_effects(sent.effects)?;
        for id in &sent.event_ids {
            if let Some(queued) = self.state.outbox.get_mut(id) {
                queued.expires_at = Some(now() + EXPIRES);
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests;
