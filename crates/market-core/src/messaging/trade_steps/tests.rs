use super::super::ProtocolDecryptedMessage;
use super::*;
use nostr::{JsonUtil, Keys};

fn id(n: u32) -> EventId {
    let mut bytes = [0u8; 32];
    bytes[..4].copy_from_slice(&n.to_be_bytes());
    EventId::from_byte_array(bytes)
}

struct Trade {
    chat: Messaging,
    buyer: PublicKey,
    provider: PublicKey,
    deal: Value,
    dir: tempfile::TempDir,
}

impl Trade {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let chat = Messaging::open(dir.path(), Keys::generate()).unwrap();
        let buyer = Keys::generate().public_key();
        let provider = Keys::generate().public_key();
        let deal = json!({
            "title":"Lamp","sats":120,"buyer":buyer,"funder":buyer,"taker":buyer,
            "seller":chat.owner,"beneficiary":chat.owner,"maker":chat.owner,"provider":provider,
            "listing_id":"lamp","revision":id(73),"mint":"https://mint.example",
        });
        Self {
            chat,
            buyer,
            provider,
            deal,
            dir,
        }
    }

    fn step(&self, action: &str) -> Value {
        let mut step = json!({"v":1,"trade_id":id(0),"action":action});
        if action == "invite" {
            step["deal"] = self.deal.clone();
        } else {
            step["deal_hash"] = invitation_hash(&self.deal).into();
        }
        step
    }

    fn send_join(&mut self) {
        self.chat
            .send_trade_step([self.buyer, self.provider].into(), id(2), self.step("join"))
            .unwrap();
    }

    fn receive(&mut self, actor: PublicKey, op: u32, step: &Value) {
        let rumor = rumor(actor, self.chat.owner, id(op), step);
        self.chat
            .transaction(|chat| {
                chat.receive_trade_step(actor, &rumor);
                Ok(())
            })
            .unwrap();
    }

    fn rows(&self) -> usize {
        self.chat.state.trade_steps.len()
    }
}

fn rumor(author: PublicKey, recipient: PublicKey, op: EventId, step: &Value) -> UnsignedEvent {
    let mut event = EventBuilder::new(Kind::from(14), "Private escrow update")
        .tags([
            Tag::public_key(recipient),
            Tag::parse([TAG, "1", &op.to_hex(), &step.to_string()]).unwrap(),
        ])
        .build(author);
    event.ensure_id();
    event
}

#[test]
fn trade_fanout_is_durable_and_retries_do_not_reassign_an_operation() {
    let mut t = Trade::new();
    let step = t.step("join");
    let peers = BTreeSet::from([t.buyer, t.provider]);
    t.send_join();
    let rows = t.chat.trade_steps(true);
    assert_eq!(rows.len(), 2);
    for record in &t.chat.state.trade_steps {
        let queued = &t.chat.state.pending_contact_messages[&record.id.to_hex()];
        assert!(peers.contains(&record.peer));
        assert_eq!(queued.peer_id, record.peer.to_hex());
        assert_eq!(queued.rumor.pubkey, t.chat.owner);
        assert!(queued.rumor.tags.public_keys().copied().eq([record.peer]));
        assert!(queued.rumor.verify_id().is_ok());
    }
    let keys = t.chat.keys.clone();
    drop(t.chat);
    let mut chat = Messaging::open(t.dir.path(), keys).unwrap();
    chat.send_trade_step(peers.clone(), id(2), step.clone())
        .unwrap();
    assert!(
        chat.send_trade_step([t.buyer].into(), id(2), step.clone())
            .is_err()
    );
    let mut changed = step;
    changed["action"] = "approve".into();
    assert!(chat.send_trade_step(peers, id(2), changed).is_err());
    assert_eq!(chat.trade_steps(true), rows);
    assert_eq!(chat.state.pending_contact_messages.len(), 2);
}

#[test]
fn an_incoming_trade_requires_the_authenticated_author_and_its_intended_recipient() {
    let mut t = Trade::new();
    let outsider = Keys::generate().public_key();
    let invitation = t.step("invite");
    let receive = |chat: &mut Messaging, event: &UnsignedEvent, sender: PublicKey| {
        chat.apply_delivery(ProtocolDecryptedMessage {
            sender,
            sender_device: Some(sender),
            conversation_owner: None,
            created_at_secs: event.created_at.as_secs(),
            content: event.as_json(),
            event_id: None,
        })
    };
    let valid = rumor(t.buyer, t.chat.owner, id(1), &invitation);
    assert!(receive(&mut t.chat, &valid, outsider).is_err());
    let wrong_recipient = rumor(t.buyer, outsider, id(1), &invitation);
    receive(&mut t.chat, &wrong_recipient, t.buyer).unwrap();
    t.receive(outsider, 1, &invitation);
    assert_eq!(t.rows(), 0);
    receive(&mut t.chat, &valid, t.buyer).unwrap();
    receive(&mut t.chat, &valid, t.buyer).unwrap();
    assert_eq!(t.rows(), 1);
}

#[test]
fn joined_trade_admits_out_of_order_keys_and_only_pinned_participants_and_funder() {
    let mut t = Trade::new();
    let outsider = Keys::generate().public_key();
    let join = t.step("join");
    let mut funding = t.step("funded");
    funding["token"] = "synthetic confidential payment".into();
    t.receive(t.provider, 1, &join);
    t.receive(t.buyer, 3, &funding);
    assert_eq!(t.rows(), 1);
    let mut fake = t.step("invite");
    for role in ["taker", "buyer", "funder"] {
        fake["deal"][role] = json!(outsider);
    }
    t.receive(outsider, 4, &fake);
    t.receive(t.buyer, 5, &t.step("invite"));
    t.send_join();
    let joined = t.rows();
    assert_eq!(joined, 5);
    t.receive(outsider, 6, &funding);
    t.receive(t.provider, 7, &funding);
    let mut other_commitment = funding.clone();
    other_commitment["deal_hash"] = json!(invitation_hash(&fake["deal"]));
    t.receive(t.buyer, 8, &other_commitment);
    let mut amended = t.step("invite");
    amended["deal"]["sats"] = 121.into();
    t.receive(t.buyer, 9, &amended);
    assert_eq!(t.rows(), joined);
    t.receive(t.buyer, 10, &funding);
    t.receive(t.buyer, 10, &funding);
    t.receive(t.buyer, 11, &funding); // Same payload re-sent under a fresh operation.
    assert_eq!(t.rows(), joined + 1);
    assert_eq!(t.chat.trade_steps(true).last().unwrap()["step"], funding);
    assert!(
        !t.chat
            .trade_steps(false)
            .iter()
            .any(|r| r["step"].get("token").is_some())
    );
    assert!(
        t.chat
            .state
            .trade_steps
            .iter()
            .any(|r| r.peer == t.provider && r.step == join)
    );
}

#[test]
fn summary_omits_private_fields_and_malformed_or_oversized_deal_values() {
    let mut t = Trade::new();
    let mut invite = t.step("invite");
    invite["deal"]["listing_id"] = json!({"proof":"private"});
    invite["deal"]["revision"] = json!(10);
    invite["deal"]["mint"] = json!("x".repeat(2049));
    invite["deal"]["sats"] = json!(1_000_000_000_001u64);
    invite["deal"]["extra"] = json!({"proof":"private"});
    invite["swap"] = json!({"proof":"private"});
    // Older journal rows can predate current validation. They still need a safe summary.
    t.chat.state.trade_steps.push(Record {
        id: id(1),
        operation_id: id(2),
        peer: t.buyer,
        mine: false,
        elsewhere: false,
        created_at: now(),
        step: invite.clone(),
        deal_hash_cache: Default::default(),
    });
    let summary = t.chat.trade_steps(false).remove(0);
    let deal = &summary["step"]["deal"];
    assert_eq!(deal["title"], "Lamp");
    assert_eq!(deal["seller"], json!(t.chat.owner));
    for key in ["listing_id", "revision", "mint", "sats", "extra"] {
        assert!(deal.get(key).is_none());
    }
    assert!(summary["step"].get("swap").is_none());
    assert_eq!(t.chat.trade_steps(true)[0]["step"], invite);
}

#[test]
fn pending_admission_bounds_size_and_evicts_by_arrival_without_removing_joined_trades() {
    let mut t = Trade::new();
    t.receive(t.buyer, 1, &t.step("invite"));
    t.send_join();
    let joined_rows = t.chat.trade_steps(true);
    let mut join = t.step("join");
    join["trade_id"] = json!(id(5));
    join["padding"] = json!("x".repeat(MAX_PENDING_STEP));
    t.receive(t.buyer, 10, &join);
    assert_eq!(t.rows(), joined_rows.len());
    join.as_object_mut().unwrap().remove("padding");
    for n in 0..=MAX_PENDING_ROWS as u32 {
        join["trade_id"] = json!(id(n + 10));
        t.receive(t.buyer, n + 10, &join);
    }
    let rows = t.chat.trade_steps(true);
    assert_eq!(&rows[..joined_rows.len()], &joined_rows);
    assert_eq!(rows.len(), joined_rows.len() + MAX_PENDING_ROWS);
    assert_eq!(rows[joined_rows.len()]["step"]["trade_id"], json!(id(11)));
    assert_eq!(rows.last().unwrap()["step"], join);
}

#[test]
fn receipt_hint_requires_recipient_and_corroborating_dispute_signature() {
    let mut t = Trade::new();
    t.receive(t.buyer, 1, &t.step("invite"));
    t.send_join();
    let local = [t.buyer, t.provider].into();
    let action = |name: &str| {
        let mut s = t.step(name);
        s["terms_hash"] = id(11).to_hex().into();
        s
    };
    let approve = action("approve");
    let funded = action("funded");
    let dispute = action("dispute");
    let directed = |name: &str| {
        let mut s = action(name);
        s["direction"] = "refund".into();
        s
    };
    let payout = directed("payout");
    let settled = directed("settled");
    let cosign = directed("cosign");
    t.chat.send_trade_step(local, id(3), approve).unwrap();
    t.receive(t.buyer, 4, &funded);
    t.receive(t.buyer, 5, &payout);
    t.receive(t.provider, 6, &settled);
    t.receive(t.provider, 7, &cosign);
    assert!(t.chat.trade_steps(false)[0]["step"]["outcome"].is_null());
    t.receive(t.buyer, 9, &dispute);
    assert_eq!(t.chat.trade_steps(false)[0]["step"]["outcome"], "disputed");
    t.receive(t.buyer, 8, &settled);
    assert_eq!(t.chat.trade_steps(false)[0]["step"]["outcome"], "refund");
}

#[test]
fn backing_out_ends_the_job_until_the_money_is_locked() {
    let mut t = Trade::new();
    t.receive(t.buyer, 1, &t.step("invite"));
    t.send_join();
    let mut approve = t.step("approve");
    approve["terms_hash"] = id(11).to_hex().into();
    let mut funded = approve.clone();
    funded["action"] = "funded".into();
    let outcome = |t: &Trade| t.chat.trade_steps(false)[0]["step"]["outcome"].clone();
    t.receive(t.buyer, 5, &approve);
    t.receive(t.buyer, 9, &t.step("decline"));
    assert_eq!(outcome(&t), "declined");
    t.receive(t.buyer, 13, &funded);
    assert!(outcome(&t).is_null(), "locked money is never written off");
}

#[test]
fn provider_declines_and_discussion_stay_with_the_exact_trade() {
    let mut t = Trade::new();
    let invitation = t.step("invite");
    t.receive(t.buyer, 90, &invitation);
    let outsider = Keys::generate().public_key();
    let decline = t.step("decline");
    t.receive(outsider, 91, &decline);
    assert!(t.chat.trade_steps(false)[0]["step"]["outcome"].is_null());
    t.receive(t.provider, 92, &decline);
    assert_eq!(t.chat.trade_steps(false)[0]["step"]["outcome"], "declined");

    let mut t = Trade::new();
    let invitation = t.step("invite");
    t.receive(t.buyer, 90, &invitation);
    t.send_join();
    let mut comment = t.step("comment");
    comment["text"] = json!("When can we collect the lamp?");
    comment["message_id"] = json!(id(55));
    let peers = BTreeSet::from([t.buyer, t.provider]);
    assert!(
        t.chat
            .send_trade_step(peers.clone(), id(9), comment.clone())
            .is_err()
    );
    t.receive(t.provider, 93, &t.step("join"));
    t.receive(t.buyer, 94, &t.step("join"));
    assert!(
        t.chat
            .send_trade_step([outsider, t.buyer].into(), id(9), comment.clone())
            .is_err()
    );
    t.chat
        .send_trade_step(peers, id(9), comment.clone())
        .unwrap();
    let count = t.rows();
    t.receive(outsider, 95, &comment);
    assert_eq!(t.rows(), count);
    for i in 0..3 {
        comment["message_id"] = json!(id(100 + i));
        t.receive(t.provider, 100 + i, &comment);
    }
    t.receive(t.provider, 111, &comment);
    assert_eq!(t.rows(), count + 3);
    assert!(
        !json!(t.chat.trade_steps(false))
            .to_string()
            .contains("collect the lamp")
    );
    assert!(
        json!(t.chat.trade_steps(true))
            .to_string()
            .contains("collect the lamp")
    );
}

#[test]
fn three_ratchets_keep_the_trade_room_and_private_provider_dm_separate() {
    let dirs = [
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
        tempfile::tempdir().unwrap(),
    ];
    let mut chats = dirs
        .each_ref()
        .map(|dir| Messaging::open(dir.path(), Keys::generate()).unwrap());
    let owners = chats.each_ref().map(|c| c.owner);
    let flush = |chats: &mut [Messaging; 3]| {
        for _ in 0..20 {
            let mut events = Vec::new();
            for (sender, c) in chats.iter_mut().enumerate() {
                c.retry().unwrap();
                events.extend(c.pending_outbound().into_iter().map(|e| (sender, e)));
            }
            if events.is_empty() {
                return;
            }
            for (sender, e) in events {
                for secret in ["shared collection time", "private access code"] {
                    assert!(!e.as_json().contains(secret));
                }
                for (i, c) in chats.iter_mut().enumerate() {
                    if i != sender {
                        c.receive(&e).unwrap();
                    }
                }
                chats[sender].acknowledge_published(&e.id.to_hex()).unwrap();
            }
        }
        panic!("Local ratchet delivery did not settle");
    };
    for (a, b) in [(0, 1), (0, 2), (1, 2)] {
        let invite = chats[b].invite().unwrap();
        chats[a].accept_invite(&invite).unwrap();
        flush(&mut chats);
    }
    let deal = json!({"buyer":owners[0],"seller":owners[1],"provider":owners[2],"funder":owners[0],"beneficiary":owners[1],"taker":owners[0],"maker":owners[1]});
    let request = json!({"v":1,"action":"invite","trade_id":id(444),"deal":deal});
    let others = |i: usize| {
        owners
            .into_iter()
            .filter(|p| *p != owners[i])
            .collect::<BTreeSet<_>>()
    };
    chats[0]
        .send_trade_step(others(0), id(401), request)
        .unwrap();
    flush(&mut chats);
    for (i, c) in chats.iter_mut().enumerate() {
        c.send_trade_step(
            others(i),
            id(402 + i as u32),
            json!({"v":1,"action":"join","trade_id":id(444),"deal_hash":invitation_hash(&deal)}),
        )
        .unwrap();
    }
    flush(&mut chats);
    let comment = json!({"v":1,"action":"comment","trade_id":id(444),"deal_hash":invitation_hash(&deal),"message_id":id(499),"text":"shared collection time"});
    chats[1]
        .send_trade_step(others(1), id(410), comment)
        .unwrap();
    chats[0]
        .send(&owners[2].to_hex(), "private access code")
        .unwrap();
    flush(&mut chats);
    for (i, c) in chats.iter().enumerate() {
        assert!(
            json!(c.trade_steps(true))
                .to_string()
                .contains("shared collection time")
        );
        assert!(
            !json!(c.trade_steps(false))
                .to_string()
                .contains("shared collection time")
        );
        let ordinary = json!(c.conversations()).to_string();
        assert!(!ordinary.contains("shared collection time"));
        assert_eq!(ordinary.contains("private access code"), i != 1);
        // Conversations that only carry trades stay out of the inbox. A real message brings one back.
        for conversation in c.conversations() {
            assert_eq!(
                c.only_trades_with(&conversation),
                !json!(conversation)
                    .to_string()
                    .contains("private access code")
            );
        }
    }
}

#[test]
fn own_steps_from_another_device_are_kept_and_that_device_stays_in_charge() {
    let mut t = Trade::new();
    let (me, phone) = (t.chat.owner, Keys::generate().public_key());
    t.deal["order_id"] = "order".into();
    let order = serde_json::from_value(json!({
        "id":"order","buyer":t.buyer,"seller":me,"items":[],"status":"accepted",
        "createdAt":1,"updatedAt":1,"shipment":{"stops":[]},
        "escrowTradeId":id(0),"escrowProvider":t.provider,
    }))
    .unwrap();
    // Without any payment step, only the order itself tells that another device took part.
    assert!(t.chat.protected_payment(&order, true).elsewhere);
    assert!(!t.chat.protected_payment(&order, false).elsewhere);
    t.receive(t.buyer, 1, &t.step("invite"));
    assert!(!t.chat.protected_payment(&order, true).elsewhere);
    let copy = |t: &mut Trade, op: u32, peer: PublicKey, step: &Value| {
        let rumor = rumor(phone, peer, id(op), step);
        t.chat
            .transaction(|chat| {
                chat.receive_trade_step(me, &rumor);
                Ok(())
            })
            .unwrap();
    };
    let join = t.step("join");
    for peer in [t.buyer, t.provider, me, t.buyer] {
        copy(&mut t, 2, peer, &join);
    }
    assert_eq!(
        t.rows(),
        3,
        "one copy for each recipient, and none for oneself"
    );
    let copies: Vec<_> = t.chat.trade_steps(false);
    assert_eq!(copies.iter().filter(|r| r["elsewhere"] == true).count(), 2);
    let mut funded = t.step("funded");
    funded["terms_hash"] = id(11).to_hex().into();
    t.receive(t.buyer, 4, &funded);
    let money = t.chat.protected_payment(&order, true);
    assert!(money.elsewhere && money.locked && money.checking);
    let mut payout = funded.clone();
    payout["action"] = "payout".into();
    payout["direction"] = "release".into();
    let buyer = t.buyer;
    copy(&mut t, 5, buyer, &payout);
    assert!(!t.chat.protected_payment(&order, true).checking);
}

#[test]
fn an_order_knows_when_its_money_is_locked_released_argued_over_and_returned() {
    let trade = || {
        let mut t = Trade::new();
        t.deal["order_id"] = "order".into();
        t.receive(t.buyer, 1, &t.step("invite"));
        t.send_join();
        t.receive(t.buyer, 20, &t.step("join"));
        t.receive(t.provider, 21, &t.step("join"));
        t
    };
    let step = |t: &Trade, name: &str, direction: &str| {
        let mut s = t.step(name);
        s["terms_hash"] = id(11).to_hex().into();
        if !direction.is_empty() {
            s["direction"] = direction.into();
        }
        s
    };
    let money_when = |t: &Trade, status: &str, how: &str| {
        let order = serde_json::from_value(json!({
            "id":"order","buyer":t.buyer,"seller":t.chat.owner,"items":[],"status":status,
            "createdAt":1,"updatedAt":1,"shipment":{"stops":[]},"fulfillment":how,
            "escrowTradeId":id(0),"escrowProvider":t.provider,
        }))
        .unwrap();
        t.chat.protected_payment(&order, false)
    };
    let money = |t: &Trade| money_when(t, "accepted", "merchant-delivery");
    let state = |t: &Trade| {
        let money = money(t);
        (money.locked, money.released, money.stopped, money.trouble)
    };
    let mut t = trade();
    let everyone = [t.buyer, t.provider].into();
    let approve = step(&t, "approve", "");
    t.chat.send_trade_step(everyone, id(3), approve).unwrap();
    assert_eq!(state(&t), (false, false, false, None));
    let pay = money(&t).pay.unwrap();
    assert_eq!(json!(pay.sats), t.deal["sats"]);
    assert_eq!(json!(pay.mint), t.deal["mint"]);
    t.receive(t.buyer, 4, &step(&t, "funded", ""));
    assert_eq!(state(&t), (true, false, false, None));
    // The buyer's word is not enough: this device has to check the money before anything is handed over.
    let checking = |t: &Trade| money(t).checking;
    assert!(checking(&t));
    t.receive(t.buyer, 41, &step(&t, "payout", "release"));
    assert!(checking(&t));
    let everyone = [t.buyer, t.provider].into();
    let payout = step(&t, "payout", "release");
    t.chat.send_trade_step(everyone, id(42), payout).unwrap();
    assert!(!checking(&t));
    // Only the buyer can ask for the buyer's money.
    t.receive(t.provider, 5, &step(&t, "return", ""));
    assert_eq!(state(&t), (true, false, false, None));
    t.receive(t.buyer, 6, &step(&t, "return", ""));
    // Nothing is handed over while the buyer asks for the money back, but what left can still arrive.
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Return)));
    assert!(!money_when(&t, "in-transit", "merchant-delivery").stopped);
    assert!(money_when(&t, "in-transit", "pickup").stopped);
    t.receive(t.buyer, 7, &step(&t, "dispute", ""));
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Tell)));
    // What is on its way can still arrive, and its codes show whether it did.
    assert!(!money_when(&t, "in-transit", "merchant-delivery").stopped);
    let mut comment = step(&t, "comment", "");
    comment["text"] = "It was fine when it left.".into();
    comment["message_id"] = json!(id(55));
    // Someone else's words are not this person's side.
    t.receive(t.buyer, 8, &comment);
    assert_eq!(state(&t).3, Some(Trouble::Tell));
    let everyone = [t.buyer, t.provider].into();
    t.chat.send_trade_step(everyone, id(9), comment).unwrap();
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Wait)));
    t.receive(t.buyer, 10, &step(&t, "payout", "refund"));
    t.receive(t.provider, 11, &step(&t, "cosign", "refund"));
    // Nobody hands anything over while the money is on its way back.
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Returning)));
    t.receive(t.buyer, 12, &step(&t, "settled", "refund"));
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Refunded)));
    assert!(!money(&t).given_back, "the buyer had asked for it");

    // The seller gives the money back, and the buyer is not there to collect it.
    let mut t = trade();
    let everyone: std::collections::BTreeSet<_> = [t.buyer, t.provider].into();
    let approve = step(&t, "approve", "");
    t.chat
        .send_trade_step(everyone.clone(), id(3), approve)
        .unwrap();
    t.receive(t.buyer, 4, &step(&t, "funded", ""));
    t.receive(t.provider, 5, &step(&t, "cosign", "refund"));
    let giving = step(&t, "cosign", "refund");
    t.chat
        .send_trade_step(everyone.clone(), id(6), giving)
        .unwrap();
    assert_eq!(
        state(&t),
        (true, false, false, None),
        "the buyer has not asked for it"
    );
    t.receive(t.buyer, 7, &step(&t, "payout", "refund"));
    assert_eq!(state(&t), (true, false, true, Some(Trouble::Returning)));
    assert!(money(&t).given_back, "nobody had asked the seller for it");

    // The provider decides that the seller gets the money, which only counts after a call for help.
    let mut t = trade();
    let approve = step(&t, "approve", "");
    t.chat
        .send_trade_step(everyone.clone(), id(3), approve)
        .unwrap();
    t.receive(t.buyer, 4, &step(&t, "funded", ""));
    let payout = step(&t, "payout", "release");
    t.chat
        .send_trade_step(everyone.clone(), id(5), payout)
        .unwrap();
    t.receive(t.provider, 6, &step(&t, "cosign", "release"));
    assert_eq!(state(&t), (true, false, false, None));
    t.receive(t.buyer, 7, &step(&t, "dispute", ""));
    // Whoever got the money still owes the order, so it goes on.
    assert_eq!(state(&t), (true, false, false, Some(Trouble::Decided)));
    let settled = step(&t, "settled", "release");
    t.chat.send_trade_step(everyone, id(8), settled).unwrap();
    assert_eq!(state(&t), (true, true, false, Some(Trouble::Decided)));

    // Letting the money go ends an earlier request to get it back.
    let mut t = trade();
    let everyone = [t.buyer, t.provider].into();
    let approve = step(&t, "approve", "");
    t.chat.send_trade_step(everyone, id(3), approve).unwrap();
    t.receive(t.buyer, 4, &step(&t, "funded", ""));
    t.receive(t.buyer, 5, &step(&t, "return", ""));
    t.receive(t.buyer, 6, &step(&t, "cosign", "release"));
    assert_eq!(state(&t), (true, true, false, None));
}

#[test]
fn steps_handed_over_by_another_device_leave_that_device_in_charge() {
    let mut t = Trade::new();
    t.receive(t.buyer, 1, &t.step("invite"));
    t.send_join();
    let shared: Vec<_> = t
        .chat
        .shared_steps()
        .map(|(_, _, row)| json!(row))
        .collect();
    let dir = tempfile::tempdir().unwrap();
    let mut laptop =
        Messaging::open_identity(dir.path(), t.chat.owner, None, Keys::generate(), None).unwrap();
    let mut forged = shared[0].clone();
    forged["peer"] = json!(t.provider);
    assert!(!laptop.import_step(&forged), "only the buyer can invite");
    for row in shared.iter().rev() {
        assert!(laptop.import_step(row) && !laptop.import_step(row));
    }
    let rows = laptop.trade_steps(false);
    assert_eq!(rows.len(), 3);
    for row in &rows {
        assert_eq!(row["elsewhere"] == true, row["mine"] == true);
    }
    let times: Vec<_> = rows.iter().map(|r| r["created_at"].as_u64()).collect();
    assert!(times.is_sorted());
}

/// The browser checks the same table in `web/tests/escrow-order-page.test.js`.
#[test]
fn a_trade_says_what_it_waits_for_this_person_to_do() {
    let table: Value =
        serde_json::from_str(include_str!("../../../../../shared/escrow/needs.json")).unwrap();
    let people = [(); 3].map(|()| Keys::generate().public_key());
    let [buyer, seller, provider] = people;
    let deal = json!({"buyer":buyer,"funder":buyer,"taker":seller,"seller":seller,"beneficiary":seller,"provider":provider});
    let who = |name: &Value| match name.as_str().unwrap() {
        "buyer" => buyer,
        "seller" => seller,
        _ => provider,
    };
    for case in table["cases"].as_array().unwrap() {
        for (place, owner) in people.into_iter().enumerate() {
            let record = |n: usize, actor: PublicKey, step: Value| Record {
                id: id(n as u32),
                peer: if actor == owner { provider } else { actor },
                mine: actor == owner,
                elsewhere: false,
                created_at: n as u64,
                step,
                operation_id: id(n as u32),
                deal_hash_cache: Default::default(),
            };
            let invite = json!({"v":1,"trade_id":id(0),"action":"invite","deal":deal});
            let mut rows = vec![record(1, seller, invite)];
            for (n, step) in case["steps"].as_array().unwrap().iter().enumerate() {
                let mut value = json!({"v":1,"trade_id":id(0),"action":step[1]});
                if let Some(way) = step.get(2) {
                    value["direction"] = way.clone();
                }
                rows.push(record(n + 2, who(&step[0]), value));
            }
            let needs = TradeStepIndex::new(&rows, owner).needs(&rows[0]);
            assert_eq!(json!(needs), case["needs"][place], "{case} for {place}");
            let awaits = TradeStepIndex::new(&rows, owner).awaits(&rows[0]);
            assert_eq!(json!(awaits), case["awaits"][place], "{case} for {place}");
            for row in rows.iter_mut().filter(|row| row.mine) {
                row.elsewhere = true;
            }
            if rows.iter().any(|row| row.mine) {
                assert_eq!(TradeStepIndex::new(&rows, owner).needs(&rows[0]), None);
            }
        }
    }
}
