//! Receipt hints for the inbox. Money actions always revalidate the full private journal.
use super::{Record, invitation_hash, invite_matches};
use nostr::PublicKey;
use std::collections::{HashMap, HashSet};

type Marker<'a> = (&'a str, &'a str, &'a str, &'a str, PublicKey, &'a str);

pub(super) struct Receipts<'a> {
    approved: HashMap<(&'a str, &'a str), &'a str>,
    observed: HashSet<Marker<'a>>,
    updated: HashSet<&'a str>,
    /// When each person last said they took a refund.
    refunded: HashMap<(&'a str, &'a str, &'a str, PublicKey), u64>,
    /// When each person last declined, and last agreed to the terms.
    declined: HashMap<(&'a str, &'a str, PublicKey), u64>,
    consented: HashMap<(&'a str, &'a str, PublicKey), u64>,
    paid: HashSet<(&'a str, &'a str, PublicKey)>,
}
impl<'a> Receipts<'a> {
    pub(super) fn new(rows: &'a [Record], owner: PublicKey) -> Self {
        let mut receipts = Self {
            approved: HashMap::new(),
            observed: HashSet::new(),
            updated: HashSet::new(),
            refunded: HashMap::new(),
            declined: HashMap::new(),
            consented: HashMap::new(),
            paid: HashSet::new(),
        };
        for r in rows {
            let s = &r.step;
            let actor = if r.mine { owner } else { r.peer };
            let (Some(id), Some(deal), Some(action)) = (
                s["trade_id"].as_str(),
                s["deal_hash"].as_str(),
                s["action"].as_str(),
            ) else {
                continue;
            };
            if action == "decline" {
                let at = receipts.declined.entry((id, deal, actor)).or_default();
                *at = r.created_at.max(*at);
            }
            let Some(terms) = s["terms_hash"]
                .as_str()
                .filter(|s| nostr::EventId::from_hex(s).is_ok())
            else {
                continue;
            };
            if action == "approve" {
                let at = receipts.consented.entry((id, deal, actor)).or_default();
                *at = r.created_at.max(*at);
            }
            if action == "funded" {
                receipts.paid.insert((id, deal, actor));
            }
            if matches!(action, "settled" | "dispute") {
                receipts.updated.insert(id);
            }
            if r.mine && action == "approve" {
                receipts.approved.insert((id, deal), terms);
            }
            let direction = s["direction"]
                .as_str()
                .filter(|d| matches!(*d, "release" | "refund"))
                .unwrap_or("");
            if action == "settled" && direction == "refund" {
                receipts
                    .refunded
                    .insert((id, deal, terms, actor), r.created_at);
            }
            receipts
                .observed
                .insert((id, deal, terms, action, actor, direction));
        }
        receipts
    }
    pub(super) fn for_invite(&self, r: &Record, owner_hex: &str) -> Option<&'static str> {
        let s = &r.step;
        if s["action"] != "invite"
            || (self.declined.is_empty() && !self.updated.contains(s["trade_id"].as_str()?))
        {
            return None;
        }
        let actor_hex = if r.mine {
            std::borrow::Cow::Borrowed(owner_hex)
        } else {
            std::borrow::Cow::Owned(r.peer.to_hex())
        };
        if !invite_matches(s, &actor_hex, owner_hex) {
            return None;
        }
        let d = &s["deal"];
        let id = s["trade_id"].as_str()?;
        let digest = invitation_hash(d);
        let key = |field: &str| PublicKey::from_hex(d[field].as_str()?).ok();
        let funder = key("funder")?;
        let beneficiary = key("beneficiary")?;
        let provider = key("provider")?;
        // Someone who had agreed can still back out, until the money is locked.
        let paid = self.paid.contains(&(id, digest.as_str(), funder));
        if [funder, beneficiary, provider].iter().any(|actor| {
            let key = (id, digest.as_str(), *actor);
            self.declined.get(&key).is_some_and(|no| {
                self.consented
                    .get(&key)
                    .is_none_or(|yes| !paid && no >= yes)
            })
        }) {
            return Some("declined");
        }
        let terms = self.approved.get(&(id, digest.as_str()))?;
        let has = |action: &str, actor: PublicKey, direction: &str| {
            self.observed
                .contains(&(id, digest.as_str(), *terms, action, actor, direction))
        };
        if !has("funded", funder, "") {
            return None;
        }
        let disputed = has("dispute", funder, "") || has("dispute", beneficiary, "");
        for (direction, payee, other) in [
            ("release", beneficiary, funder),
            ("refund", funder, beneficiary),
        ] {
            if has("payout", payee, direction)
                && has("settled", payee, direction)
                && (has("cosign", other, direction)
                    || disputed && has("cosign", provider, direction)
                    // After the refund date the payer needs no second signature.
                    || direction == "refund"
                        && d["refund_at"].as_u64().is_some_and(|end| {
                            self.refunded
                                .get(&(id, digest.as_str(), *terms, funder))
                                .is_some_and(|at| *at > end)
                        }))
            {
                return Some(direction);
            }
        }
        disputed.then_some("disputed")
    }
}
