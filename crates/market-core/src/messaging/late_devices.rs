//! A message can go out before the newest list of somebody's devices has arrived, so a device that is missing from the
//! older list would never see it. Messages are kept for a day, and go out again when a list shows a device that joined
//! before they were written. Whoever has them already ignores the second copy. A device that joined later is no
//! reason to send anything again: what came before it takes a yes on the other device. The browser app follows the same rule.
use super::*;

const KEEP: u64 = 24 * 60 * 60;
const MOST: usize = 64;
/// The engine sees a second copy as a chat of its own. It would otherwise join the first one while that still waits for
/// another device, and leave the new device out.
const AGAIN: &str = "again:";

pub(super) fn chat_of(chat: String) -> String {
    match chat.strip_prefix(AGAIN) {
        Some(chat) => chat.to_owned(),
        None => chat,
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Sent {
    peer: PublicKey,
    pub(super) rumor: UnsignedEvent,
    devices: Vec<PublicKey>,
    at: u64,
}

impl Messaging {
    pub(super) fn send_out(
        &mut self,
        peer: PublicKey,
        rumor: UnsignedEvent,
    ) -> MessagingResult<iris_chat_protocol::ProtocolDirectSendResult> {
        let at = now();
        let result = self
            .engine
            .send_direct_unsigned_event(peer, &peer.to_hex(), rumor.clone(), UnixSeconds(at))
            .map_err(protocol_error)?;
        let devices = self.engine.known_device_identity_pubkeys_for_owner(peer);
        self.state.sent_lately.push(Sent {
            peer,
            rumor,
            devices,
            at,
        });
        self.forget_sent();
        Ok(result)
    }

    fn forget_sent(&mut self) {
        let at = now();
        let lately = &mut self.state.sent_lately;
        lately.retain(|sent| {
            let ends = sent.rumor.tags.expiration().map(|end| end.as_secs());
            sent.at.saturating_add(KEEP) > at && ends.is_none_or(|end| end > at)
        });
        let extra = lately.len().saturating_sub(MOST);
        lately.drain(..extra);
    }

    /// Somebody's list of devices has arrived.
    pub(super) fn reach_late_devices(&mut self, peer: PublicKey) -> MessagingResult<()> {
        if !self.state.sent_lately.iter().any(|sent| sent.peer == peer) {
            return Ok(());
        }
        self.forget_sent();
        let snapshot = self.engine.session_manager_snapshot();
        let known = self
            .engine
            .known_device_identity_pubkeys_for_owner_with_snapshot(&snapshot, peer);
        let joined: BTreeMap<PublicKey, u64> = (snapshot.users.iter())
            .filter(|user| user.owner_pubkey.to_bytes() == peer.to_bytes())
            .filter_map(|user| user.roster.as_ref())
            .flat_map(|roster| roster.devices())
            .filter_map(|device| {
                let key = PublicKey::from_slice(&device.device_pubkey.to_bytes()).ok()?;
                Some((key, device.created_at.get()))
            })
            .filter(|(key, _)| known.contains(key))
            .collect();
        for index in 0..self.state.sent_lately.len() {
            let sent = &self.state.sent_lately[index];
            let written = sent.rumor.created_at.as_secs();
            let missed = joined
                .iter()
                .any(|(device, at)| *at <= written && !sent.devices.contains(device));
            let id = sent.rumor.id.as_ref().map(|id| id.to_hex());
            if sent.peer != peer
                || !missed
                || !id.is_some_and(|id| self.state.orders.can_publish(&id))
                || self.state.outbox.len() >= MAX_OUTBOX.saturating_sub(16)
            {
                continue;
            }
            let rumor = sent.rumor.clone();
            // Without a device to reach right now, the next list or message tries again.
            let Ok(result) = self.engine.send_direct_unsigned_event_to_peer_only(
                peer,
                &format!("{AGAIN}{}", peer.to_hex()),
                rumor,
                UnixSeconds(now()),
            ) else {
                continue;
            };
            self.queue_effects(result.effects)?;
            self.state.sent_lately[index].devices = joined.keys().copied().collect();
        }
        Ok(())
    }
}
