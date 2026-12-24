//! NIP-46 requests use isolated relay sessions. The account credential is saved
//! only by the native secure store. RPC handling follows Iris Chat (MIT).
use anyhow::{Context, Result, ensure};
use nostr::nips::nip44;
use nostr::{
    ClientMessage, Event, EventBuilder, Filter, JsonUtil, Keys, Kind, PublicKey, RelayMessage,
    SubscriptionId, Tag, UnsignedEvent,
};
use nostr_pubsub_relay::{RelaySession, RelaySessionEvent};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc;
use url::Url;

const SIGNED_KINDS: [u16; 7] = [0, 7368, 24242, 30402, 30405, 37368, 38383];

pub type Approval = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Clone, Serialize, Deserialize)]
pub struct RemoteSigner {
    server: PublicKey,
    relays: Vec<String>,
    client_key: String,
    owner: PublicKey,
}

struct Channel {
    server: PublicKey,
    relays: Vec<String>,
    keys: Keys,
}

enum Heard {
    Taken,
    Refused,
    Reply(Box<Event>),
}

/// Sends a request to one relay and passes on whether the relay took it, then every reply.
/// Ends when nobody listens any more.
async fn ask(
    relay: String,
    filter: Filter,
    event: Event,
    heard: mpsc::Sender<Heard>,
) -> Result<()> {
    let mut session = RelaySession::connect(&relay).await?;
    let subscription = SubscriptionId::generate();
    let (mut listening, mut answered) = (false, false);
    while let Some(news) = session.next().await? {
        match news {
            RelaySessionEvent::Connection(true) => {
                if !listening {
                    listening = true;
                    let request = ClientMessage::req(subscription.clone(), filter.clone());
                    session.send(request).await?;
                }
                if !answered {
                    session.send(ClientMessage::event(event.clone())).await?;
                }
            }
            RelaySessionEvent::Message(message) => match *message {
                RelayMessage::Ok {
                    event_id, status, ..
                } if event_id == event.id && !answered => {
                    answered = true;
                    let answer = if status { Heard::Taken } else { Heard::Refused };
                    heard.send(answer).await?;
                }
                RelayMessage::Event {
                    subscription_id,
                    event,
                } if subscription_id.as_ref() == &subscription => {
                    heard
                        .send(Heard::Reply(Box::new(event.into_owned())))
                        .await?;
                }
                _ => {}
            },
            _ => {}
        }
    }
    Ok(())
}

impl Channel {
    async fn request(
        &self,
        method: &str,
        params: Vec<String>,
        approval: &Approval,
    ) -> Result<String> {
        let filter = Filter::new()
            .kind(Kind::NostrConnect)
            .author(self.server)
            .pubkey(self.keys.public_key())
            .limit(0);
        let id = uuid::Uuid::new_v4().to_string();
        let content = nip44::encrypt(
            self.keys.secret_key(),
            &self.server,
            json!({"id":id, "method":method, "params":params}).to_string(),
            nip44::Version::V2,
        )?;
        let event = EventBuilder::new(Kind::NostrConnect, content)
            .tag(Tag::public_key(self.server))
            .sign_with_keys(&self.keys)?;
        // A slow second relay must not keep a fast signer's reply waiting.
        let (heard, mut hears) = mpsc::channel(64);
        let mut lines = tokio::task::JoinSet::new();
        for relay in &self.relays {
            lines.spawn(ask(
                relay.clone(),
                filter.clone(),
                event.clone(),
                heard.clone(),
            ));
        }
        drop(heard);
        let result = tokio::time::timeout(Duration::from_secs(90), async {
            let unreachable = tokio::time::sleep(Duration::from_secs(10));
            tokio::pin!(unreachable);
            let (mut accepted, mut refused) = (false, 0);
            loop {
                let heard = tokio::select! {
                    heard = hears.recv() => heard.context("Could not reach the signer")?,
                    () = &mut unreachable, if !accepted => anyhow::bail!("Could not reach the signer"),
                };
                let event = match heard {
                    Heard::Reply(event) => event,
                    Heard::Taken => {
                        accepted = true;
                        continue;
                    }
                    Heard::Refused => {
                        refused += 1;
                        ensure!(refused < self.relays.len(), "Could not reach the signer");
                        continue;
                    }
                };
                if event.pubkey != self.server
                    || event.kind != Kind::NostrConnect
                    || event.content.len() > 128_000
                    || !event
                        .tags
                        .public_keys()
                        .any(|pk| *pk == self.keys.public_key())
                    || event.verify().is_err()
                {
                    continue;
                }
                let Ok(clear) =
                    nip44::decrypt(self.keys.secret_key(), &self.server, &event.content)
                else {
                    continue;
                };
                let Ok(reply) = serde_json::from_str::<serde_json::Value>(&clear) else {
                    continue;
                };
                if reply.get("method").is_some() || reply["id"].as_str() != Some(&id) {
                    continue;
                }
                if reply["result"].as_str() == Some("auth_url") {
                    let url = Url::parse(reply["error"].as_str().unwrap_or_default())?;
                    ensure!(
                        url.scheme() == "https"
                            && url.host().is_some()
                            && url.username().is_empty()
                            && url.password().is_none(),
                        "Invalid approval link"
                    );
                    approval(url.to_string());
                    continue;
                }
                ensure!(
                    reply["error"].as_str().unwrap_or_default().is_empty(),
                    "Signer declined the request"
                );
                return reply["result"]
                    .as_str()
                    .map(String::from)
                    .context("Invalid signer reply");
            }
        })
        .await;
        result.context("The signer did not respond. Open it and try again.")?
    }
}

impl RemoteSigner {
    pub async fn pair(input: &str, approval: &Approval) -> Result<Self> {
        let url = Url::parse(input.trim()).context("Paste a bunker:// link from your signer")?;
        ensure!(
            input.len() <= 8192
                && url.scheme() == "bunker"
                && url.path().is_empty()
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && url.fragment().is_none(),
            "Invalid signer link"
        );
        let server = PublicKey::from_hex(url.host_str().unwrap_or_default())
            .context("Invalid signer link")?;
        let relays = url
            .query_pairs()
            .filter(|(name, _)| name == "relay")
            .map(|(_, v)| v.into_owned())
            .collect::<Vec<_>>();
        validate_relays(&relays, true)?;
        let secrets = url
            .query_pairs()
            .filter(|(name, _)| name == "secret")
            .map(|(_, v)| v.into_owned())
            .collect::<Vec<_>>();
        ensure!(secrets.len() <= 1, "Invalid signer link");
        let secret = secrets.into_iter().next().unwrap_or_default();
        let mut channel = Channel {
            server,
            relays,
            keys: Keys::generate(),
        };
        let confirmation = channel
            .request(
                "connect",
                vec![
                    server.to_hex(),
                    secret.clone(),
                    SIGNED_KINDS
                        .iter()
                        .map(|kind| format!("sign_event:{kind}"))
                        .collect::<Vec<_>>()
                        .join(","),
                    json!({"name":"Iris Market","url":"https://market.iris.to"}).to_string(),
                ],
                approval,
            )
            .await?;
        ensure!(
            confirmation == "ack" || (!secret.is_empty() && confirmation == secret),
            "Invalid signer confirmation"
        );
        // A signer may move this client from public pairing relays to private relays.
        // Older signers may ignore the optional request.
        if let Ok(Ok(value)) = tokio::time::timeout(
            Duration::from_secs(3),
            channel.request("switch_relays", vec![], approval),
        )
        .await
            && value != "null"
        {
            let next: Vec<String> =
                serde_json::from_str(&value).context("Invalid signer relay list")?;
            let allow_loopback_ws = channel
                .relays
                .iter()
                .any(|relay| relay.starts_with("ws://"));
            validate_relays(&next, allow_loopback_ws)?;
            channel.relays = next;
        }
        let owner =
            PublicKey::from_hex(&channel.request("get_public_key", vec![], approval).await?)
                .context("Invalid profile from signer")?;
        Ok(Self {
            server,
            relays: channel.relays,
            client_key: channel.keys.secret_key().to_secret_hex(),
            owner,
        })
    }
    pub fn owner(&self) -> PublicKey {
        self.owner
    }
    pub async fn sign(&self, mut draft: UnsignedEvent, approval: &Approval) -> Result<Event> {
        ensure!(
            draft.pubkey == self.owner,
            "Signer does not match this profile"
        );
        ensure!(
            SIGNED_KINDS.contains(&draft.kind.as_u16()),
            "This action cannot use the Market signer"
        );
        validate_relays(&self.relays, true)?;
        let channel = Channel {
            server: self.server,
            relays: self.relays.clone(),
            keys: Keys::parse(&self.client_key)?,
        };
        let expected = draft.id();
        let raw = channel
            .request("sign_event", vec![draft.as_json()], approval)
            .await?;
        let event = Event::from_json(raw)?;
        ensure!(
            event.pubkey == self.owner && event.id == expected && event.verify().is_ok(),
            "Signer returned a different event"
        );
        Ok(event)
    }
}

fn validate_relays(relays: &[String], allow_loopback_ws: bool) -> Result<()> {
    ensure!(
        !relays.is_empty() && relays.len() <= 8,
        "Invalid signer relays"
    );
    for relay in relays {
        let url = Url::parse(relay)?;
        let local_ws = allow_loopback_ws
            && url.scheme() == "ws"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        ensure!(
            (url.scheme() == "wss" || local_ws)
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Invalid signer relay"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::validate_relays;

    #[test]
    fn remote_signer_relays_require_wss_except_explicit_loopback_ws() {
        assert!(validate_relays(&["wss://relay.example".into()], false).is_ok());
        assert!(validate_relays(&["ws://127.0.0.1:4785".into()], true).is_ok());
        assert!(validate_relays(&["ws://127.0.0.1:4785".into()], false).is_err());
        assert!(validate_relays(&["ws://remote.example".into()], true).is_err());
        assert!(validate_relays(&["wss://relay.example/?token=secret".into()], true).is_err());
    }
}
