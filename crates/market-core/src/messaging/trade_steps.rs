//! Authenticated private wallet coordination. Keep proof material out of general snapshots.
use super::{Messaging, MessagingResult, PendingContactMessage, now};
use crate::order_next_step::{Helper, Trouble};
use nostr::{EventBuilder, EventId, Kind, PublicKey, Tag, Timestamp, UnsignedEvent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
mod receipts;

const TAG: &str = "iris-market/escrow-trade";
pub(crate) const MAX_STEP: usize = 64 * 1024;
const MAX_PENDING_STEP: usize = 4 * 1024;
const MAX_PENDING_ROWS: usize = 128;
const MAX_ROWS: usize = 2048;
const ACTIONS: &[&str] = &[
    "invite", "join", "approve", "funded", "payout", "cosign", "settled", "dispute", "rated",
    "decline", "comment", "return",
];

#[derive(Clone, Serialize, Deserialize)]
pub struct Record {
    id: EventId,
    peer: PublicKey,
    mine: bool,
    /// This person did it on another of their devices, whose copy arrived here.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    elsewhere: bool,
    pub(super) created_at: u64,
    operation_id: EventId,
    step: Value,
    #[serde(skip)]
    deal_hash_cache: std::sync::OnceLock<String>,
}

impl Record {
    pub(super) fn deal_hash(&self) -> &str {
        self.deal_hash_cache
            .get_or_init(|| invitation_hash(&self.step["deal"]))
            .as_str()
    }
}

fn shared_text(id: &EventId) -> String {
    format!("step\n{id}")
}
/// What makes a step from another of this person's devices the same step, and its time.
pub(super) fn shared_identity(value: &Value) -> Option<(String, u64)> {
    let row: Record = serde_json::from_value(value.clone()).ok()?;
    Some((shared_text(&row.id), row.created_at))
}

pub fn is_trade(event: &UnsignedEvent) -> bool {
    event.kind == Kind::from(14) && event.tags.iter().any(|tag| tag.as_slice()[0] == TAG)
}
fn valid(step: &Value) -> bool {
    if step["action"] == "comment"
        && !(step["text"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 2000)
            && ["message_id", "deal_hash"].iter().all(|k| {
                step[*k]
                    .as_str()
                    .is_some_and(|id| EventId::from_hex(id).is_ok())
            }))
    {
        return false;
    }
    step["v"].as_u64() == Some(1)
        && step["trade_id"]
            .as_str()
            .is_some_and(|id| EventId::from_hex(id).is_ok())
        && step["action"]
            .as_str()
            .is_some_and(|a| ACTIONS.contains(&a))
}
impl Record {
    fn summary(&self, outcome: Option<&str>, needs: Option<&str>, awaits: Option<&str>) -> Value {
        let mut step =
            json!({"v":1, "trade_id":self.step["trade_id"], "action":self.step["action"]});
        if self.step["action"] == "invite" {
            let deal = &self.step["deal"];
            let mut public = json!({});
            for key in [
                "order_id",
                "listing_id",
                "revision",
                "title",
                "maker",
                "taker",
                "buyer",
                "seller",
                "funder",
                "beneficiary",
                "provider",
                "mint",
            ] {
                if let Some(text) = deal[key].as_str().filter(|s| s.len() <= 2048) {
                    public[key] = Value::from(text);
                }
            }
            if let Some(sats) = deal["sats"]
                .as_u64()
                .filter(|n| (1..=1_000_000_000_000).contains(n))
            {
                public["sats"] = sats.into();
            }
            if let Some(at) = deal["refund_at"].as_u64().filter(|at| *at > 0) {
                public["refund_at"] = at.into();
            }
            if let Some(q) = deal["quantity"].as_u64().filter(|n| (1..=999).contains(n)) {
                public["quantity"] = q.into();
            }
            step["deal"] = public;
            if let Some(outcome) = outcome {
                step["outcome"] = outcome.into();
            } else {
                for (name, value) in [("needs", needs), ("awaits", awaits)] {
                    if let Some(value) = value {
                        step[name] = value.into();
                    }
                }
            }
        }
        let mut row = json!({"id":self.id,"peer":self.peer,"mine":self.mine,"created_at":self.created_at,"operation_id":self.operation_id,"step":step});
        if self.elsewhere {
            row["elsewhere"] = true.into();
        }
        row
    }
}

fn invite_matches(step: &Value, actor: &str, participant: &str) -> bool {
    let deal = &step["deal"];
    let parties = ["buyer", "seller", "provider"].map(|key| deal[key].as_str().unwrap_or(""));
    let funder = deal["funder"].as_str().unwrap_or("");
    let beneficiary = deal["beneficiary"].as_str().unwrap_or("");
    deal["taker"] == actor
        && parties[..2].contains(&actor)
        && parties.contains(&participant)
        && parties[..2].contains(&funder)
        && parties[..2].contains(&beneficiary)
        && funder != beneficiary
        && parties.iter().all(|key| PublicKey::from_hex(key).is_ok())
        && parties.iter().collect::<BTreeSet<_>>().len() == 3
}

// Matches the canonical JSON digest used by the shared trade screen.
fn invitation_hash(deal: &Value) -> String {
    use sha2::{Digest, Sha256};
    let mut sorted = deal.clone();
    sorted.sort_all_objects();
    format!("{:x}", Sha256::digest(sorted.to_string().as_bytes()))
}

/// The state of an order's protected money, as this device knows it.
#[derive(Default)]
pub(crate) struct ProtectedPayment {
    /// Another of this person's devices started or joined it, so paying and collecting happen there.
    pub elsewhere: bool,
    /// What is still missing from the escrow provider before anything can be locked.
    pub helper: Option<Helper>,
    pub locked: bool,
    /// The buyer says it is locked, but this device has not confirmed it.
    pub checking: bool,
    /// Someone asked for help or the money goes back: hand nothing over.
    /// Asking for the money back stops it too, unless the order is already on its way.
    pub stopped: bool,
    /// The buyer let the money go, even if the seller has not collected it yet.
    pub released: bool,
    pub trouble: Option<Trouble>,
    /// The seller gave the money back though nobody had asked for it: they cancelled.
    pub given_back: bool,
    /// The escrow provider decided that the money goes back.
    pub decided_back: bool,
    pub pay: Option<crate::orders::ProtectedPay>,
}

/// Per-snapshot index over private trade steps, built once instead of per order.
pub(crate) struct TradeStepIndex<'a> {
    owner: PublicKey,
    owner_hex: String,
    rows: &'a [Record],
    by_trade: HashMap<&'a str, Vec<&'a Record>>,
    receipts: receipts::Receipts<'a>,
    peers: HashSet<String>,
}

impl<'a> TradeStepIndex<'a> {
    fn new(rows: &'a [Record], owner: PublicKey) -> Self {
        let mut by_trade: HashMap<&'a str, Vec<&'a Record>> = HashMap::new();
        let mut peers = HashSet::new();
        for row in rows {
            if let Some(trade_id) = row.step["trade_id"].as_str() {
                by_trade.entry(trade_id).or_default().push(row);
            }
            peers.insert(row.peer.to_hex());
        }
        Self {
            owner,
            owner_hex: owner.to_hex(),
            rows,
            by_trade,
            receipts: receipts::Receipts::new(rows, owner),
            peers,
        }
    }

    pub(crate) fn protected_payment(
        &self,
        order: &crate::orders::Order,
        other_device: bool,
    ) -> ProtectedPayment {
        let none = ProtectedPayment {
            elsewhere: other_device && order.escrow.escrow_trade_id.is_some(),
            ..Default::default()
        };
        let Some(trade) = order.escrow.escrow_trade_id.as_deref() else {
            return none;
        };
        let Some(rows) = self.by_trade.get(trade) else {
            return none;
        };
        let Some(&invite) = rows.iter().find(|r| {
            let deal = &r.step["deal"];
            r.step["action"] == "invite"
                && deal["order_id"] == order.id.as_str()
                && deal["buyer"] == order.buyer.as_str()
                && deal["seller"] == order.seller.as_str()
                && deal["provider"].as_str() == order.escrow.escrow_provider.as_deref()
        }) else {
            return none;
        };
        let outcome = self.receipts.for_invite(invite, &self.owner_hex);
        let role_key = |who: &str| {
            invite.step["deal"][who]
                .as_str()
                .and_then(|hex| PublicKey::from_hex(hex).ok())
        };
        let funder_key = role_key("funder");
        let beneficiary_key = role_key("beneficiary");
        let provider_key = role_key("provider");
        let did_key = |expected: Option<PublicKey>, action: &str, direction: Option<&str>| {
            let Some(expected) = expected else {
                return false;
            };
            rows.iter().any(|r| {
                let actor = if r.mine { self.owner } else { r.peer };
                actor == expected
                    && r.step["action"] == action
                    && direction.is_none_or(|way| r.step["direction"] == way)
            })
        };
        let payer_did =
            |action: &str, direction: Option<&str>| did_key(funder_key, action, direction);
        // Who signed for the money to go one way, once the person who gets it had asked for it.
        let asked = payer_did("dispute", None) || did_key(beneficiary_key, "dispute", None);
        let signed =
            |way: &str, payee: Option<PublicKey>, other: Option<PublicKey>, label: &'static str| {
                match did_key(payee, "payout", Some(way)) {
                    true if did_key(other, "cosign", Some(way)) => Some(label),
                    true if asked && did_key(provider_key, "cosign", Some(way)) => Some("provider"),
                    _ => None,
                }
            };
        let paid = signed("release", beneficiary_key, funder_key, "funder");
        let back = signed("refund", funder_key, beneficiary_key, "beneficiary");
        let given_back = back.is_some();
        let released = outcome == Some("release") || payer_did("cosign", Some("release"));
        let when = |action: &'static str, mine: Option<bool>| {
            rows.iter()
                .filter(move |r| {
                    r.step["action"] == action && mine.is_none_or(|mine| r.mine == mine)
                })
                .map(|r| r.created_at)
        };
        let trouble = match outcome {
            Some("refund") => Some(Trouble::Refunded),
            None | Some("disputed") if paid.is_none() && given_back => Some(Trouble::Returning),
            _ if paid == Some("provider") => Some(Trouble::Decided),
            Some("disputed") => {
                let asked = when("dispute", None).min();
                let told = when("comment", Some(true)).max();
                Some(if told >= asked {
                    Trouble::Wait
                } else {
                    Trouble::Tell
                })
            }
            None if !released && payer_did("return", None) => Some(Trouble::Return),
            _ => None,
        };
        let locked =
            payer_did("funded", None) || matches!(outcome, Some("release" | "refund" | "disputed"));
        let said = |action: &str| {
            let expected = provider_key?;
            rows.iter()
                .filter(|r| {
                    let actor = if r.mine { self.owner } else { r.peer };
                    actor == expected && r.step["action"] == action
                })
                .map(|r| r.created_at)
                .max()
        };
        let (approved, declined) = (said("approve"), said("decline"));
        let helper = if locked {
            None
        } else if declined.is_some() && declined >= approved {
            Some(Helper::Declined)
        } else {
            approved.is_none().then_some(Helper::Awaited)
        };
        // A device asks for its share of the money only after checking it at the mint.
        let checked = rows
            .iter()
            .any(|r| r.mine && r.step["action"] == "payout" && r.step["direction"] == "release");
        let mine = || rows.iter().filter(|r| r.mine);
        ProtectedPayment {
            elsewhere: mine().any(|r| r.elsewhere)
                && !mine().any(|r| {
                    !r.elsewhere && matches!(r.step["action"].as_str(), Some("invite" | "join"))
                }),
            pay: invite.step["deal"]["sats"].as_u64().map(|sats| {
                let mint = invite.step["deal"]["mint"].as_str().unwrap_or_default();
                crate::orders::ProtectedPay {
                    mint: mint.into(),
                    sats,
                }
            }),
            trouble,
            given_back: given_back && !asked && !payer_did("return", None),
            decided_back: back == Some("provider"),
            helper,
            locked,
            checking: locked
                && !checked
                && !matches!(outcome, Some("release" | "refund"))
                && beneficiary_key == Some(self.owner),
            stopped: trouble.is_some_and(|trouble| {
                let left = order.status == crate::orders::OrderStatus::InTransit
                    && order.fulfillment != Some(crate::orders::Fulfillment::Pickup);
                match trouble {
                    Trouble::Decided => false,
                    Trouble::Refunded | Trouble::Returning => true,
                    Trouble::Tell | Trouble::Wait | Trouble::Return => !left,
                }
            }),
            released,
        }
    }

    /// What a trade waits for this person to do: "pay", "deliver" or answer a "return".
    /// Another device of theirs does its own.
    fn needs(&self, invite: &Record) -> Option<&'static str> {
        if invite.step["action"] != "invite" {
            return None;
        }
        let rows = self.by_trade.get(invite.step["trade_id"].as_str()?)?;
        let here = |r: &&&Record| matches!(r.step["action"].as_str(), Some("invite" | "join"));
        let mut mine = rows.iter().filter(|r| r.mine);
        if mine.clone().any(|r| r.elsewhere) && !mine.any(|r| !r.elsewhere && here(&r)) {
            return None;
        }
        let deal = &invite.step["deal"];
        let did = self.did(rows, deal);
        let mine = |who: &str| deal[who] == self.owner_hex.as_str();
        if !did("funder", "funded", None) {
            let agreed = ["buyer", "seller", "provider"]
                .iter()
                .all(|who| did(who, "approve", None));
            return (mine("funder") && agreed).then_some("pay");
        }
        if !mine("beneficiary")
            || did("funder", "cosign", Some("release"))
            || did("beneficiary", "cosign", Some("refund"))
        {
            return None;
        }
        if did("funder", "return", None) {
            return Some("return");
        }
        did("beneficiary", "payout", Some("release")).then_some("deliver")
    }

    /// Whether the buyer, seller, payer, receiver or provider of a trade has taken a step.
    fn did<'b>(
        &'b self,
        rows: &'b [&Record],
        deal: &'b Value,
    ) -> impl Fn(&str, &str, Option<&str>) -> bool + 'b {
        move |who, action, direction| {
            let Some(expected) = deal[who]
                .as_str()
                .and_then(|hex| PublicKey::from_hex(hex).ok())
            else {
                return false;
            };
            rows.iter().any(|r| {
                let actor = if r.mine { self.owner } else { r.peer };
                actor == expected
                    && r.step["action"] == action
                    && direction.is_none_or(|way| r.step["direction"] == way)
            })
        }
    }

    /// Whom a trade waits for when it is nobody's turn here: "buyer", "seller" or "provider".
    /// "locked" and "settling" tell where its money is.
    fn awaits(&self, invite: &Record) -> Option<&'static str> {
        const PEOPLE: [&str; 3] = ["buyer", "seller", "provider"];
        if invite.step["action"] != "invite" {
            return None;
        }
        let rows = self.by_trade.get(invite.step["trade_id"].as_str()?)?;
        let deal = &invite.step["deal"];
        let did = self.did(rows, deal);
        let mine = |who: &str| deal[who] == self.owner_hex.as_str();
        // The payer and the receiver are the buyer and the seller, one way or the other.
        let named = |who: &str| {
            PEOPLE
                .into_iter()
                .find(|&p| deal[p] == deal[who] && !mine(p))
        };
        if !did("funder", "funded", None) {
            // Whoever has not accepted yet comes first. After that everybody's app agrees by itself.
            let joined = |who: &str| {
                ["invite", "join", "approve"]
                    .iter()
                    .any(|step| did(who, step, None))
            };
            let all = PEOPLE.into_iter().all(joined);
            let mut missing = PEOPLE.into_iter().filter(|who| {
                if all {
                    !did(who, "approve", None)
                } else {
                    !joined(who)
                }
            });
            return match missing.clone().next() {
                Some(_) => missing.find(|who| !mine(who)),
                None => named("funder"),
            };
        }
        if did("funder", "cosign", Some("release")) || did("beneficiary", "cosign", Some("refund"))
        {
            return Some("settling");
        }
        if did("funder", "return", None) {
            return named("beneficiary");
        }
        (!mine("beneficiary")).then_some("locked")
    }

    pub(crate) fn summaries(&self) -> Vec<Value> {
        self.rows
            .iter()
            .map(|row| {
                row.summary(
                    self.receipts.for_invite(row, &self.owner_hex),
                    self.needs(row),
                    self.awaits(row),
                )
            })
            .collect()
    }

    pub(crate) fn only_trades_with(&self, conversation: &super::Conversation) -> bool {
        conversation.messages.is_empty() && self.peers.contains(&conversation.id)
    }
}

impl Messaging {
    pub(crate) fn trade_step_index(&self) -> TradeStepIndex<'_> {
        TradeStepIndex::new(&self.state.trade_steps, self.owner)
    }
    pub(crate) fn trade_has_order(&self, trade: &Value) -> bool {
        self.orders().iter().any(|view| {
            view.order.escrow.escrow_trade_id.as_deref() == trade.as_str() && !trade.is_null()
        })
    }
    /// `other_device`: another of this person's devices has taken part in the order.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn protected_payment(
        &self,
        order: &crate::orders::Order,
        other_device: bool,
    ) -> ProtectedPayment {
        self.trade_step_index()
            .protected_payment(order, other_device)
    }
    /// Someone who only takes part in a trade, with nothing to read yet, is no conversation.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn only_trades_with(&self, conversation: &super::Conversation) -> bool {
        conversation.messages.is_empty()
            && self
                .state
                .trade_steps
                .iter()
                .any(|row| row.peer.to_hex() == conversation.id)
    }
    pub(crate) fn trade_steps(&self, private: bool) -> Vec<Value> {
        let rows = &self.state.trade_steps;
        if private {
            return rows.iter().map(|row| json!(row)).collect();
        }
        self.trade_step_index().summaries()
    }
    pub(crate) fn send_trade_step(
        &mut self,
        peers: BTreeSet<PublicKey>,
        operation_id: EventId,
        step: Value,
    ) -> MessagingResult<()> {
        self.require_authorization()?;
        let payload = serde_json::to_string(&step).map_err(|_| "Invalid trade step")?;
        if !valid(&step)
            || payload.len() > MAX_STEP
            || !(1..=2).contains(&peers.len())
            || peers.contains(&self.owner)
            || peers.contains(&self.keys.public_key())
        {
            return Err("Invalid escrow action or recipients".into());
        }
        self.transaction(|this| {
            let previous: Vec<_> = this
                .state
                .trade_steps
                .iter()
                .filter(|r| r.mine && r.operation_id == operation_id)
                .collect();
            if !previous.is_empty() {
                if previous.iter().all(|r| r.step == step)
                    && previous.iter().map(|r| r.peer).collect::<BTreeSet<_>>() == peers
                {
                    return Ok(());
                }
                return Err("This escrow action was already used for different terms".into());
            }
            if step["action"] == "comment" {
                let rows = &this.state.trade_steps;
                let history: Vec<_> = rows
                    .iter()
                    .filter(|r| r.step["trade_id"] == step["trade_id"])
                    .collect();
                let invitation = history
                    .iter()
                    .find(|r| {
                        let actor = if r.mine { this.owner } else { r.peer };
                        r.step["action"] == "invite"
                            && invite_matches(&r.step, &actor.to_hex(), &this.owner.to_hex())
                            && step["deal_hash"].as_str() == Some(r.deal_hash())
                    })
                    .ok_or("Open the discussion for the trade you joined.")?;
                let deal = &invitation.step["deal"];
                let members: BTreeSet<_> = ["buyer", "seller", "provider"]
                    .iter()
                    .filter_map(|role| PublicKey::from_hex(deal[*role].as_str()?).ok())
                    .collect();
                let joined: BTreeSet<_> = history
                    .iter()
                    .filter(|r| {
                        r.step["action"] == "join" && r.step["deal_hash"] == step["deal_hash"]
                    })
                    .map(|r| if r.mine { this.owner } else { r.peer })
                    .collect();
                if !members.is_subset(&joined)
                    || members != peers.iter().copied().chain([this.owner]).collect()
                {
                    return Err("Open the discussion for the trade you joined.".into());
                }
                if history
                    .iter()
                    .filter(|r| r.mine && r.step["action"] == "comment")
                    .count()
                    >= 96
                    || rows
                        .iter()
                        .filter(|r| r.step["action"] == "comment")
                        .count()
                        + 2
                        > 512
                    || rows.len() + 2 > MAX_ROWS - 128
                    || this.state.outbox.len() + this.state.pending_contact_messages.len() + 2
                        > super::MAX_OUTBOX - 16
                {
                    return Err(
                        "The trade discussion is full. Use private messages to continue.".into(),
                    );
                }
            }
            if this.state.trade_steps.len() + peers.len() > MAX_ROWS
                || this.state.outbox.len() + this.state.pending_contact_messages.len() + peers.len()
                    > super::MAX_OUTBOX
            {
                return Err("Private trade queue is full".into());
            }
            for peer in &peers {
                let peer_id = peer.to_hex();
                this.ensure_conversation(&peer_id)?;
                let ms = this.next_message_millis();
                let mut rumor = EventBuilder::new(Kind::from(14), "Private escrow update")
                    .tags([
                        Tag::public_key(*peer),
                        Tag::parse(["ms", &ms.to_string()]).map_err(super::protocol_error)?,
                        Tag::parse([TAG, "1", &operation_id.to_hex(), &payload])
                            .map_err(super::protocol_error)?,
                    ])
                    .custom_created_at(Timestamp::from(ms / 1000))
                    .build(this.keys.public_key());
                rumor.ensure_id();
                let id = rumor.id.ok_or("Missing escrow action identifier")?;
                this.state.trade_steps.push(Record {
                    id,
                    peer: *peer,
                    mine: true,
                    elsewhere: false,
                    created_at: ms / 1000,
                    operation_id,
                    step: step.clone(),
                    deal_hash_cache: std::sync::OnceLock::new(),
                });
                this.state.pending_contact_messages.insert(
                    id.to_hex(),
                    PendingContactMessage {
                        peer_id,
                        rumor,
                        expires_at: None,
                    },
                );
            }
            Ok(())
        })
    }
    pub(super) fn shared_steps(&self) -> impl Iterator<Item = (String, u64, &Record)> {
        self.state
            .trade_steps
            .iter()
            .map(|row| (shared_text(&row.id), row.created_at, row))
    }
    /// Takes over a step another of this person's devices has kept. That device judged it
    /// when it arrived. Returns whether it was news.
    pub(super) fn import_step(&mut self, value: &Value) -> bool {
        let Ok(mut row) = serde_json::from_value::<Record>(value.clone()) else {
            return false;
        };
        let owner = self.owner.to_hex();
        let (actor, participant) = if row.mine {
            (owner.clone(), owner)
        } else {
            (row.peer.to_hex(), owner)
        };
        let rows = &mut self.state.trade_steps;
        if !valid(&row.step)
            || row.peer == self.owner
            || row.created_at > now() + 300
            || row.step["action"] == "invite" && !invite_matches(&row.step, &actor, &participant)
            || rows.len() >= MAX_ROWS
            || rows.iter().any(|r| {
                r.id == row.id
                    || r.mine == row.mine
                        && r.peer == row.peer
                        && r.operation_id == row.operation_id
            })
        {
            return false;
        }
        // Whoever did it holds the keys, so only that device goes on with it.
        row.elsewhere = row.mine;
        let at = rows.partition_point(|r| r.created_at <= row.created_at);
        rows.insert(at, row);
        true
    }
    pub(super) fn receive_trade_step(&mut self, sender: PublicKey, rumor: &UnsignedEvent) {
        // A copy of what this person did on another of their devices names the recipient.
        let own = sender == self.owner;
        let peers: Vec<_> = rumor.tags.public_keys().copied().collect();
        let [recipient] = peers[..] else { return };
        if own == (recipient == self.owner) || rumor.created_at.as_secs() > now() + 300 {
            return;
        }
        let mut tags = rumor.tags.iter().map(Tag::as_slice).filter(|t| t[0] == TAG);
        let Some([_, version, operation, payload]) = tags.next() else {
            return;
        };
        if version != "1" || payload.len() > MAX_STEP || tags.next().is_some() {
            return;
        }
        let (Ok(step), Ok(operation_id), Some(id)) = (
            serde_json::from_str::<Value>(payload),
            EventId::from_hex(operation),
            rumor.id,
        ) else {
            return;
        };
        let rows = &mut self.state.trade_steps;
        let owner = self.owner.to_hex();
        if own {
            if valid(&step)
                && (step["action"] != "invite" || invite_matches(&step, &owner, &owner))
                && rows.len() < MAX_ROWS
                && !rows.iter().any(|r| {
                    r.id == id || r.mine && r.peer == recipient && r.operation_id == operation_id
                })
            {
                rows.push(Record {
                    id,
                    peer: recipient,
                    mine: true,
                    elsewhere: true,
                    created_at: rumor.created_at.as_secs(),
                    operation_id,
                    step,
                    deal_hash_cache: std::sync::OnceLock::new(),
                });
            }
            return;
        }
        let peer = sender.to_hex();
        let trade = &step["trade_id"];
        let action = step["action"].as_str().unwrap_or("");
        if !valid(&step)
            || (action == "invite" && !invite_matches(&step, &peer, &owner))
            || rows.iter().any(|r| {
                !r.mine && r.peer == sender && (r.operation_id == operation_id || r.step == step)
            })
        {
            return;
        }
        // Relay replay can deliver a provider's key before the invitation. Keep a
        // bounded set of small pending records until this device chooses to join.
        let joined: BTreeSet<_> = rows
            .iter()
            .filter(|r| r.mine && r.step["action"] == "join")
            .filter_map(|r| r.step["trade_id"].as_str())
            .map(str::to_owned)
            .collect();
        let pinned = rows
            .iter()
            .find(|r| r.mine && r.step["trade_id"] == *trade && r.step["action"] == "join");
        if let Some(join) = pinned {
            let expected = &join.step["deal_hash"];
            if (action == "invite" && invitation_hash(&step["deal"]) != *expected)
                || (action != "invite" && step["deal_hash"] != *expected)
            {
                return;
            }
            // Pick the invitation approved by this wallet even if a stranger reuses the trade ID.
            let authorized = rows.iter().any(|r| {
                if r.step["trade_id"] != *trade || r.step["action"] != "invite" {
                    return false;
                }
                let taker = if r.mine { &owner } else { &r.peer.to_hex() };
                invite_matches(&r.step, taker, &peer)
                    && join.step["deal_hash"].as_str() == Some(r.deal_hash())
                    && (action != "funded" || r.step["deal"]["funder"] == peer)
            });
            if !authorized {
                return;
            }
        } else if !matches!(action, "invite" | "join" | "decline")
            || payload.len() > MAX_PENDING_STEP
        {
            return;
        }
        // Two distinct copies are sufficient to detect conflicting keys or proposals.
        let variants = rows.iter().filter(|r| {
            !r.mine
                && r.peer == sender
                && r.step["trade_id"] == *trade
                && r.step["action"] == action
                && r.step["direction"].as_str().filter(|d| *d == "refund")
                    == step["direction"].as_str().filter(|d| *d == "refund")
        });
        if action == "comment" {
            if pinned.is_none()
                || rows.len() >= MAX_ROWS - 128
                || rows
                    .iter()
                    .filter(|r| r.step["action"] == "comment")
                    .count()
                    >= 512
                || variants.clone().count() >= 48
                || variants
                    .into_iter()
                    .any(|r| r.step["message_id"] == step["message_id"])
            {
                return;
            }
        } else if variants.take(2).count() == 2 {
            return;
        }
        let pending =
            |r: &Record| !r.mine && !joined.contains(r.step["trade_id"].as_str().unwrap_or(""));
        if rows.len() >= MAX_ROWS
            || (pinned.is_none() && rows.iter().filter(|r| pending(r)).count() >= MAX_PENDING_ROWS)
        {
            if let Some(first) = rows.iter().position(pending) {
                rows.remove(first);
            } else {
                return;
            }
        }
        self.state.trade_steps.push(Record {
            id,
            peer: sender,
            mine: false,
            elsewhere: false,
            created_at: rumor.created_at.as_secs(),
            operation_id,
            step,
            deal_hash_cache: std::sync::OnceLock::new(),
        });
    }
}

#[cfg(test)]
mod tests;
