//! Account/device boundaries and the standard Iris Chat device-link bootstrap.
//! Signer roster normalization follows Iris Chat (MIT; IRIS_CHAT_LICENSE.txt).
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use iris_chat_protocol::{AppKeys, DeviceEntry, Invite, app_keys_event_is_acceptable_for_owner};
use nostr::{
    Event, Filter, JsonUtil, Keys, Kind, PublicKey, SecretKey, Tags, nips::nip19::ToBech32,
};
use nostr_double_ratchet::{DeviceMembership, VerifiedAppKeysIndex};
use nostr_identity::{
    CreateNostrIdentityDeviceApprovalRequestOptions, NostrIdentityDeviceApprovalBootstrap,
    create_nostr_identity_device_approval_request, encode_nostr_identity_device_approval_bootstrap,
    nostr_identity_device_approval_bootstrap,
};
use nostr_pubsub::{EventBus, QueryOptions};
use nostr_pubsub_relay::{RelayEventBus, RelaySession, RelaySessionEvent};
use std::{path::Path, time::Duration};

pub fn public_key(secret: &str) -> Result<String> {
    // Said to whoever types their key in, without repeating any of it.
    let keys = Keys::parse(secret)
        .map_err(|_| anyhow::anyhow!("That key has a typing mistake. Copy it again."))?;
    Ok(keys.public_key().to_hex())
}

/// The form people save a profile's key in, and sign in with elsewhere.
pub fn backup_key(secret: &str) -> Result<String> {
    Ok(Keys::parse(secret)?.secret_key().to_bech32()?)
}

pub fn prepare_registration(
    owner: PublicKey,
    device: PublicKey,
    previous: &[Event],
    now: u64,
) -> Result<nostr::UnsignedEvent> {
    ensure!(previous.len() <= 16, "Device list is too large");
    let mut index = VerifiedAppKeysIndex::default();
    for event in previous {
        ensure!(
            app_keys_event_is_acceptable_for_owner(owner, event, now),
            "Invalid device authorization"
        );
        index.ingest(event.clone(), now)?;
    }
    let heads = index.events_for_owner(owner);
    ensure!(
        heads.len() <= 1,
        "Conflicting device authorizations; resolve them in Iris Chat first"
    );
    let mut keys = heads
        .first()
        .map(AppKeys::from_event)
        .transpose()?
        .unwrap_or_else(|| AppKeys::new(Vec::new()));
    let created = now.max(
        heads
            .first()
            .map_or(0, |event| event.created_at.as_secs().saturating_add(1)),
    );
    ensure!(
        created <= now.saturating_add(300),
        "Device list is dated too far ahead"
    );
    keys.add_device(DeviceEntry::new(device, now));
    ensure!(
        keys.get_all_devices().len() <= 64,
        "Too many linked devices"
    );
    let mut draft = keys.get_event_at(owner, created);
    let mut tags = draft.tags.iter().cloned().collect::<Vec<_>>();
    tags.push(nostr::Tag::public_key(owner));
    tags.sort_by(|a, b| a.as_slice().cmp(b.as_slice()));
    tags.dedup();
    draft.tags = Tags::from_list(tags);
    draft.id = None;
    draft.ensure_id();
    ensure!(
        serde_json::to_vec(&draft)?.len() < 32 * 1024 - 256,
        "Device list is too large"
    );
    Ok(draft)
}

/// Most servers must finish before an empty result can mean a new account: a missed
/// list would be replaced without the devices on it, yet one server that is down must
/// not keep a person out.
pub async fn fetch_authorization_complete(
    relays: &[String],
    owner: PublicKey,
) -> Result<Vec<Event>> {
    fetch_authorization_complete_with_timeout(
        relays,
        owner,
        Duration::from_secs(8),
        Duration::from_millis(1500),
    )
    .await
}

#[doc(hidden)]
pub async fn fetch_authorization_complete_with_timeout(
    relays: &[String],
    owner: PublicKey,
    timeout: Duration,
    grace: Duration,
) -> Result<Vec<Event>> {
    let filter = Filter::new()
        .author(owner)
        .kind(Kind::from(iris_chat_protocol::APP_KEYS_EVENT_KIND as u16))
        .limit(1024);
    let (events, complete, _) =
        fetch_owner_events_with_timing(relays, filter, false, timeout, grace).await?;
    let mut index = VerifiedAppKeysIndex::default();
    for event in events
        .into_iter()
        .filter(|event| event.pubkey == owner && iris_chat_protocol::is_app_keys_event(event))
    {
        index.ingest(event, crate::listing::now())?;
    }
    let heads = index.events_for_owner(owner);
    ensure!(
        if heads.is_empty() {
            most_answered(complete, relays.len())
        } else {
            complete > 0
        },
        "Could not check device authorization; try again"
    );
    Ok(heads)
}

/// Every device that this profile has ever listed, newest lists first. One that was removed since may still hold money.
pub async fn devices_ever(relays: &[String], owner: &str) -> Result<Vec<String>> {
    let owner = PublicKey::from_hex(owner).context("Invalid profile")?;
    let filter = Filter::new()
        .author(owner)
        .kind(Kind::from(iris_chat_protocol::APP_KEYS_EVENT_KIND as u16))
        .limit(1024);
    let (mut events, complete, _) = fetch_owner_events(relays, filter, false).await?;
    ensure!(
        complete > 0,
        "Your other devices could not be looked up. Check your connection and try again."
    );
    let now = crate::listing::now();
    events.retain(|event| app_keys_event_is_acceptable_for_owner(owner, event, now));
    events.sort_by_key(|event| std::cmp::Reverse(event.created_at));
    let mut devices = Vec::new();
    for event in &events {
        for device in AppKeys::from_event(event)?.get_all_devices() {
            let device = device.identity_pubkey.to_hex();
            if !devices.contains(&device) {
                devices.push(device);
            }
        }
    }
    Ok(devices)
}

fn most_answered(complete: usize, asked: usize) -> bool {
    complete * 2 > asked
}

/// Isolated, unsigned discovery. Return EOSE coverage separately from the records.
/// Unless every answer matters, the last few servers get only a moment more than most.
pub(crate) async fn fetch_owner_events(
    relays: &[String],
    filter: Filter,
    wait_for_all: bool,
) -> Result<(Vec<Event>, usize, bool)> {
    fetch_owner_events_with_timing(
        relays,
        filter,
        wait_for_all,
        Duration::from_secs(8),
        Duration::from_millis(1500),
    )
    .await
}

async fn fetch_owner_events_with_timing(
    relays: &[String],
    filter: Filter,
    wait_for_all: bool,
    timeout: Duration,
    grace: Duration,
) -> Result<(Vec<Event>, usize, bool)> {
    use nostr::{ClientMessage, RelayMessage, SubscriptionId};
    ensure!(!relays.is_empty(), "No message servers available");
    let mut jobs = tokio::task::JoinSet::new();
    for url in relays {
        let url = url.clone();
        let filter = filter.clone();
        jobs.spawn(async move {
            let mut events = Vec::new();
            let mut exceeded = false;
            let result = tokio::time::timeout(timeout, async {
                let mut session = RelaySession::connect(&url).await?;
                let subscription = SubscriptionId::generate();
                let mut asked = false;
                loop {
                    let message = match session
                        .next()
                        .await?
                        .context("Message server unavailable")?
                    {
                        RelaySessionEvent::Connection(true) if !asked => {
                            asked = true;
                            let request = ClientMessage::req(subscription.clone(), filter.clone());
                            session.send(request).await?;
                            continue;
                        }
                        RelaySessionEvent::Connection(_) => continue,
                        RelaySessionEvent::Lagged(_) => anyhow::bail!("Device lookup fell behind"),
                        RelaySessionEvent::Message(message) => *message,
                    };
                    match message {
                        RelayMessage::Event {
                            subscription_id,
                            event,
                        } if subscription_id.as_ref() == &subscription => {
                            if events.len() >= 1023 {
                                exceeded = true;
                                anyhow::bail!("Device list is too large");
                            }
                            events.push(event.into_owned());
                        }
                        RelayMessage::EndOfStoredEvents(id) if id.as_ref() == &subscription => {
                            return Ok::<_, anyhow::Error>(());
                        }
                        RelayMessage::Closed {
                            subscription_id, ..
                        } if subscription_id.as_ref() == &subscription => {
                            anyhow::bail!("Device lookup closed")
                        }
                        _ => {}
                    }
                }
            })
            .await;
            (events, matches!(result, Ok(Ok(()))), exceeded)
        });
    }
    let mut events = Vec::new();
    let mut complete = 0;
    let mut incomplete = false;
    let mut exceeded = false;
    let mut last_call = None;
    loop {
        let next = match last_call {
            Some(at) => match tokio::time::timeout_at(at, jobs.join_next()).await {
                Ok(next) => next,
                Err(_) => {
                    incomplete = true;
                    break;
                }
            },
            None => jobs.join_next().await,
        };
        let Some(result) = next else { break };
        match result {
            Ok((received, done, too_many)) => {
                events.extend(received);
                complete += usize::from(done);
                incomplete |= !done;
                exceeded |= too_many;
            }
            Err(_) => incomplete = true,
        }
        if !wait_for_all && last_call.is_none() && most_answered(complete, relays.len()) {
            last_call = Some(tokio::time::Instant::now() + grace);
        }
    }
    ensure!(!exceeded, "Device list is too large");
    Ok((events, complete, incomplete))
}

pub async fn register_device(
    owner_secret: &str,
    device_secret: &str,
    relays: &[String],
) -> Result<Event> {
    crate::network::validate_relays(relays)?;
    let owner = Keys::parse(owner_secret).context("Invalid profile secret")?;
    register_with_signer(owner.public_key(), device_secret, relays, async |draft| {
        Ok(draft.sign_with_keys(&owner)?)
    })
    .await
}

/// An explicit upgrade of an owner-key chat session. Adopt an existing approval
/// if present. A roster that excludes this device must go through regular sign-in.
pub(crate) async fn legacy_device_approval(keys: &Keys, relays: &[String]) -> Result<Event> {
    let owner = keys.public_key();
    let previous = fetch_authorization_complete(relays, owner).await?;
    if !previous.is_empty() {
        ensure!(
            previous.len() == 1,
            "Conflicting device authorizations; resolve them in Iris Chat first"
        );
        let proof = &previous[0];
        ensure!(
            AppKeys::from_event(proof)?.get_device(&owner).is_some(),
            "This device is absent from your signed device list. Sign in again to authorize it."
        );
        return Ok(proof.clone());
    }
    let proof =
        prepare_registration(owner, owner, &[], crate::listing::now())?.sign_with_keys(keys)?;
    ensure!(
        fetch_authorization_complete(relays, owner)
            .await?
            .is_empty(),
        "Your device list changed. Try again."
    );
    Ok(proof)
}

pub async fn register_with_signer(
    owner: PublicKey,
    device_secret: &str,
    relays: &[String],
    sign: impl AsyncFnOnce(nostr::UnsignedEvent) -> Result<Event>,
) -> Result<Event> {
    crate::network::validate_relays(relays)?;
    let device = Keys::parse(device_secret).context("Invalid device secret")?;
    let previous = fetch_authorization_complete(relays, owner).await?;
    let draft = prepare_registration(owner, device.public_key(), &previous, crate::listing::now())?;
    let event = sign(draft).await?;
    let current = fetch_authorization_complete(relays, owner).await?;
    ensure!(
        current.iter().map(|event| event.id).collect::<Vec<_>>()
            == previous.iter().map(|event| event.id).collect::<Vec<_>>(),
        "Your device list changed; sign in again"
    );
    let bus = RelayEventBus::new(relays.to_vec(), Duration::from_secs(5)).await?;
    bus.client()
        .wait_for_connection(Duration::from_secs(4))
        .await;
    let sent = tokio::time::timeout(Duration::from_secs(8), bus.client().send_event(&event)).await;
    bus.client().shutdown().await;
    ensure!(
        sent.is_ok_and(|result| result.is_ok_and(|output| !output.success.is_empty())),
        "Device authorization was not accepted by a message server"
    );
    Ok(event)
}

pub struct DeviceLinkPollQuery {
    recipient: PublicKey,
    relays: Vec<String>,
}

pub struct DeviceLink {
    device: Keys,
    bootstrap: NostrIdentityDeviceApprovalBootstrap,
    invite: Invite,
    relays: Vec<String>,
    responses: Vec<Event>,
    authorization: VerifiedAppKeysIndex,
    authorization_owners: Vec<PublicKey>,
}
impl DeviceLink {
    pub fn new(
        device_secret: &str,
        restored_bootstrap: Option<&str>,
        relays: Vec<String>,
    ) -> Result<Self> {
        crate::network::validate_relays(&relays)?;
        ensure!(!relays.is_empty(), "Choose a device approval server");
        let device = Keys::new(SecretKey::parse(device_secret)?);
        let mut authorization = VerifiedAppKeysIndex::default();
        let mut authorization_owners = Vec::new();
        let bootstrap = if let Some(raw) = restored_bootstrap {
            ensure!(raw.len() < 1_048_576, "Device link is too large");
            let stored: serde_json::Value = serde_json::from_str(raw)?;
            if let Some(proofs) = stored
                .get("authorization")
                .and_then(|value| value.as_array())
            {
                ensure!(proofs.len() <= 32, "Too many device authorizations");
                for proof in proofs {
                    let event: Event = serde_json::from_value(proof.clone())?;
                    authorization_owners.push(event.pubkey);
                    authorization.ingest(event, crate::listing::now())?;
                }
            }
            serde_json::from_value(stored.get("bootstrap").cloned().unwrap_or(stored))?
        } else {
            let request = create_nostr_identity_device_approval_request(
                &device,
                CreateNostrIdentityDeviceApprovalRequestOptions {
                    request_keys: None,
                    request_secret: None,
                    requested_at: crate::listing::now() as i64,
                    request_type: Some("device_link".into()),
                    resources: Vec::new(),
                    expires_at: None,
                    profile_id: None,
                    admin_app_key_pubkey: None,
                    label: Some("Iris Market".into()),
                },
            )?;
            nostr_identity_device_approval_bootstrap(&request.request)?
        };
        ensure!(
            PublicKey::parse(&bootstrap.device_app_key_npub)? == device.public_key(),
            "Device link does not match this device"
        );
        let secret = URL_SAFE_NO_PAD.decode(&bootstrap.request_secret)?;
        ensure!(secret.len() == 32, "Invalid device link secret");
        let secret_hex = secret
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let invite = nostr_double_ratchet::deterministic_link_invite_for_device(
            device.public_key(),
            &secret_hex,
        )?;
        Ok(Self {
            device,
            bootstrap,
            invite,
            relays,
            responses: Vec::new(),
            authorization,
            authorization_owners,
        })
    }
    /// This private capability belongs in platform secure storage, never the feed snapshot.
    pub fn bootstrap(&self) -> Result<String> {
        let mut proofs = Vec::new();
        for owner in &self.authorization_owners {
            proofs.extend(self.authorization.events_for_owner(*owner));
        }
        proofs.sort_by_key(|event| event.id);
        proofs.dedup_by_key(|event| event.id);
        Ok(serde_json::json!({"bootstrap":self.bootstrap,"authorization":proofs}).to_string())
    }
    pub fn invitation(&self) -> Result<String> {
        Ok(encode_nostr_identity_device_approval_bootstrap(
            &self.bootstrap,
            None,
        )?)
    }
    pub fn pairing_invite(&self) -> &Invite {
        &self.invite
    }
    pub fn receive_response(&mut self, event: Event) -> Result<()> {
        ensure!(
            event.as_json().len() <= 64 * 1024 && event.verify().is_ok(),
            "Invalid approval response"
        );
        if self.responses.iter().all(|known| known.id != event.id) {
            ensure!(
                self.responses.len() < 16,
                "Too many device approval responses"
            );
            self.responses.push(event);
        }
        Ok(())
    }
    pub fn apply_approval(
        &mut self,
        directory: &Path,
        authorization: &[Event],
    ) -> Result<Option<String>> {
        for event in &self.responses {
            let Ok(Some(response)) = nostr_double_ratchet::process_invite_response_event(
                &self.invite,
                event,
                self.device.secret_key().to_secret_bytes(),
            ) else {
                continue;
            };
            let owner = match (response.owner_public_key, response.invitee_owner_pubkey) {
                (Some(owner), Some(claim)) if owner.to_bytes() == claim.to_bytes() => owner,
                (None, None) => response.invitee_identity,
                _ => continue,
            };
            if !self.authorization_owners.contains(&owner) {
                self.authorization_owners.push(owner);
            }
            for proof in authorization.iter().filter(|proof| proof.pubkey == owner) {
                let _ = self
                    .authorization
                    .ingest(proof.clone(), crate::listing::now());
            }
            let index = &self.authorization;
            let approver = response.invitee_identity;
            if index.membership(owner, self.device.public_key()) != DeviceMembership::Authorized
                || (approver != owner
                    && index.membership(owner, approver) != DeviceMembership::Authorized)
            {
                continue;
            }
            let proofs = index.events_for_owner(owner);
            ensure!(proofs.len() == 1, "Conflicting device authorization");
            let proof = &proofs[0];
            let account_directory = directory.join(owner.to_hex());
            let mut messaging = crate::messaging::Messaging::open_identity(
                &account_directory,
                owner,
                None,
                self.device.clone(),
                Some(proof),
            )
            .map_err(anyhow::Error::msg)?;
            messaging
                .import_link_session(&event.id.to_hex(), owner, approver, response.session.state)
                .map_err(anyhow::Error::msg)?;
            return Ok(Some(
                serde_json::json!({"owner_public_key":owner.to_hex(),"authorization":proof})
                    .to_string(),
            ));
        }
        Ok(None)
    }
    pub fn poll_query(&self) -> Result<DeviceLinkPollQuery> {
        let recipient =
            PublicKey::from_slice(&self.invite.inviter_ephemeral_public_key.to_bytes())?;
        Ok(DeviceLinkPollQuery {
            recipient,
            relays: self.relays.clone(),
        })
    }
    pub async fn fetch_poll_responses(query: &DeviceLinkPollQuery) -> Result<Vec<Event>> {
        let bus = RelayEventBus::new(query.relays.clone(), Duration::from_secs(3)).await?;
        bus.client()
            .wait_for_connection(Duration::from_secs(3))
            .await;
        let fetched = bus
            .query(
                vec![
                    Filter::new()
                        .kind(Kind::from(iris_chat_protocol::INVITE_RESPONSE_KIND as u16))
                        .pubkey(query.recipient)
                        .limit(16),
                ],
                QueryOptions { limit: Some(16) },
            )
            .await;
        bus.client().shutdown().await;
        Ok(fetched?
            .events
            .into_iter()
            .map(|received| received.event.into_event())
            .collect())
    }
    pub fn ingest_poll_responses(&mut self, events: Vec<Event>) -> (Vec<PublicKey>, Vec<String>) {
        for event in events {
            let _ = self.receive_response(event);
        }
        let mut owners = Vec::new();
        for event in &self.responses {
            if let Ok(Some(response)) = nostr_double_ratchet::process_invite_response_event(
                &self.invite,
                event,
                self.device.secret_key().to_secret_bytes(),
            ) {
                owners.push(response.resolved_owner_pubkey());
            }
        }
        owners.sort();
        owners.dedup();
        (owners, self.relays.clone())
    }
    pub async fn fetch_owner_authorizations(
        relays: &[String],
        owners: &[PublicKey],
    ) -> Result<Vec<Event>> {
        let mut authorization = Vec::new();
        for owner in owners {
            authorization.extend(crate::network::discover_authorization(relays, *owner).await?);
        }
        Ok(authorization)
    }
    pub async fn poll(&mut self, directory: &Path) -> Result<Option<String>> {
        let query = self.poll_query()?;
        let events = Self::fetch_poll_responses(&query).await?;
        let (owners, relays) = self.ingest_poll_responses(events);
        let authorization = Self::fetch_owner_authorizations(&relays, &owners).await?;
        self.apply_approval(directory, &authorization)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_key_opens_the_same_profile_again() {
        let secret = Keys::generate().secret_key().to_secret_hex();
        let saved = backup_key(&secret).unwrap();
        assert!(saved.starts_with("nsec1"));
        assert_eq!(public_key(&saved).unwrap(), public_key(&secret).unwrap());
        assert!(backup_key("not a key").is_err());
        let last = if saved.ends_with('q') { 'p' } else { 'q' };
        let mistyped = format!("{}{last}", &saved[..saved.len() - 1]);
        let problem = public_key(&mistyped).unwrap_err().to_string();
        assert_eq!(problem, "That key has a typing mistake. Copy it again.");
    }
}
