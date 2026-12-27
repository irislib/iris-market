use super::*;
use nostr::filter::MatchEventOptions;

struct Device {
    chat: Messaging,
    read: std::collections::HashSet<nostr::EventId>,
    _dir: tempfile::TempDir,
}
#[derive(Default)]
struct Net {
    events: Vec<Event>,
    devices: Vec<Device>,
}
impl Net {
    /// Signs a new device in to `owner`, the way a restored profile does.
    fn sign_in(&mut self, owner: &Keys) -> usize {
        self.sign_in_at(owner, now())
    }
    fn sign_in_at(&mut self, owner: &Keys, at: u64) -> usize {
        self.sign_in_with(owner, at, Default::default())
    }
    /// `copy` comes from the servers before the list of the person's devices does.
    fn sign_in_with(&mut self, owner: &Keys, at: u64, copy: BTreeMap<String, Vec<Value>>) -> usize {
        let device = if self
            .devices
            .iter()
            .any(|d| d.chat.owner == owner.public_key())
        {
            Keys::generate()
        } else {
            owner.clone()
        };
        let lists: Vec<_> = self
            .events
            .iter()
            .filter(|e| {
                e.pubkey == owner.public_key() && e.kind.as_u16() as u32 == APP_KEYS_EVENT_KIND
            })
            .cloned()
            .collect();
        let list = crate::identity::prepare_registration(
            owner.public_key(),
            device.public_key(),
            &lists,
            at,
        )
        .unwrap()
        .sign_with_keys(owner)
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let mut chat = Messaging::open_identity(
            dir.path(),
            owner.public_key(),
            Some(owner.clone()),
            device,
            Some(&list),
        )
        .unwrap();
        if !copy.is_empty() {
            chat.take_copy(copy).unwrap();
        }
        chat.ingest_authorization(&list).unwrap();
        self.events.push(list);
        self.events
            .push(chat.registered_contact_event().unwrap().unwrap());
        self.devices.push(Device {
            chat,
            read: Default::default(),
            _dir: dir,
        });
        self.devices.len() - 1
    }
    /// Lets every device send and read until nobody has anything to say. A message server
    /// also hands out what it stored before somebody asked for it.
    fn settle(&mut self) {
        for _ in 0..400 {
            let before = self.events.len();
            for device in &mut self.devices {
                device.chat.retry().unwrap();
                for event in device.chat.pending_outbound() {
                    self.events.push(event.clone());
                    let id = event.id.to_hex();
                    device.chat.acknowledge_published(&id).unwrap();
                }
            }
            let mut moved = self.events.len() != before;
            for device in &mut self.devices {
                for event in &self.events {
                    let list = event.kind.as_u16() as u32 == APP_KEYS_EVENT_KIND;
                    let options = MatchEventOptions::default();
                    if device.read.contains(&event.id)
                        || !list
                            && !device
                                .chat
                                .subscriptions()
                                .iter()
                                .any(|s| s.filter.match_event(event, options))
                    {
                        continue;
                    }
                    device.read.insert(event.id);
                    moved = true;
                    if list {
                        device.chat.ingest_authorization(event).unwrap();
                    } else {
                        device.chat.receive(event).unwrap();
                    }
                }
            }
            if !moved {
                return;
            }
        }
        panic!("The devices never got quiet");
    }
    fn chat(&mut self, device: usize) -> &mut Messaging {
        &mut self.devices[device].chat
    }
    fn texts(&mut self, device: usize) -> Vec<String> {
        let chat = self.chat(device);
        let messages = chat.state.conversations.values().flat_map(|c| &c.messages);
        messages.map(|m| m.text.clone()).collect()
    }
    fn history(&mut self, device: usize) -> DeviceHistory {
        self.chat(device).device_history().unwrap()
    }
    /// Everything on this device happened before anybody else joined.
    fn age(&mut self, device: usize) {
        // Whatever the others sent to this person was written then, too.
        for other in &mut self.devices {
            for sent in &mut other.chat.state.sent_lately {
                sent.rumor.created_at =
                    nostr::Timestamp::from(sent.rumor.created_at.as_secs() - 1_000);
            }
        }
        self.chat(device)
            .transaction(|chat| {
                for message in chat
                    .state
                    .conversations
                    .values_mut()
                    .flat_map(|c| &mut c.messages)
                {
                    message.created_at -= 1_000;
                    message.created_at_ms = message.created_at * 1_000;
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn earlier_chats_move_to_a_new_device_after_a_yes_and_never_as_news() {
    let (bea, sam) = (Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let (phone, shop) = (net.sign_in(&bea), net.sign_in(&sam));
    let invite = net.chat(shop).invite().unwrap();
    net.chat(phone).accept_invite(&invite).unwrap();
    net.settle();
    let (bea_id, sam_id) = (bea.public_key().to_hex(), sam.public_key().to_hex());
    net.chat(phone).send(&sam_id, "Is it still there?").unwrap();
    net.settle();
    net.chat(shop).send(&bea_id, "Yes, come by").unwrap();
    net.settle();
    assert_eq!(net.texts(phone).len(), 2);
    assert_eq!(net.chat(phone).device_history(), None);
    net.age(phone);

    let laptop = net.sign_in(&bea);
    assert!(net.history(laptop).waiting);
    net.settle();
    assert!(net.texts(laptop).is_empty(), "nobody has said yes");
    let laptop_key = net.chat(laptop).keys.public_key().to_hex();
    assert_eq!(net.history(phone).asking, std::slice::from_ref(&laptop_key));
    assert_eq!(
        net.history(laptop),
        DeviceHistory {
            waiting: true,
            ..Default::default()
        }
    );
    // "Not now" can still become a yes later.
    net.chat(phone).share_history(&laptop_key, false).unwrap();
    net.settle();
    assert!(net.texts(laptop).is_empty());
    assert_eq!(
        net.history(phone).declined,
        std::slice::from_ref(&laptop_key)
    );
    net.chat(phone).share_history(&laptop_key, true).unwrap();
    net.settle();
    assert_eq!(net.texts(laptop), net.texts(phone));
    assert_eq!(net.history(laptop), DeviceHistory::default());
    assert_eq!(net.history(phone), DeviceHistory::default());
    for device in [phone, laptop] {
        let chats = &net.chat(device).state.conversations;
        assert!(!chats.contains_key(&bea_id), "no chat with oneself");
    }
    let old = &net.chat(laptop).state.conversations[&sam_id].messages;
    assert!(old.iter().all(|m| m.mine || m.read), "history, not news");
    assert!(
        net.chat(laptop).state.controls.jobs.is_empty(),
        "Sam hears nothing about messages that were delivered long ago"
    );
    assert!(net.chat(phone).share_history("not a device", true).is_err());
}

#[test]
fn a_yes_holds_against_what_was_said_before_it() {
    let (bea, sam) = (Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let (phone, shop) = (net.sign_in(&bea), net.sign_in(&sam));
    let invite = net.chat(shop).invite().unwrap();
    net.chat(phone).accept_invite(&invite).unwrap();
    net.settle();
    let sam_id = sam.public_key().to_hex();
    net.chat(phone).send(&sam_id, "Is it still there?").unwrap();
    net.settle();
    net.age(phone);
    let laptop = net.sign_in(&bea);
    net.settle();
    let phone_key = net.chat(phone).keys.public_key();
    let laptop_key = net.chat(laptop).keys.public_key().to_hex();
    let chat = net.chat(phone);
    let old = Packet::Hello {
        v: 1,
        since: chat.grants(&laptop_key),
        scopes: SCOPES.map(Into::into).to_vec(),
        ask: false,
    };
    let written = nostr::Timestamp::now();
    // An answer to the laptop's greeting is still waiting to go out when the person says yes.
    chat.exchange
        .queue
        .push_back((laptop_key.clone(), old.clone()));
    chat.share_history(&laptop_key, true).unwrap();
    net.settle();
    assert_eq!(net.texts(laptop), net.texts(phone));
    // And one that was sent before the yes arrives after it.
    let late = nostr::EventBuilder::new(Kind::from(DEVICE_SYNC_KIND as u16), old.to_json())
        .custom_created_at(written - 1)
        .build(phone_key);
    net.chat(laptop).receive_packet(phone_key, &late);
    assert_eq!(net.history(laptop), DeviceHistory::default());
}

#[test]
fn a_greeting_that_arrives_with_the_yes_does_not_swallow_it() {
    let (bea, sam) = (Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let (phone, shop) = (net.sign_in(&bea), net.sign_in(&sam));
    let invite = net.chat(shop).invite().unwrap();
    net.chat(phone).accept_invite(&invite).unwrap();
    net.settle();
    let sam_id = sam.public_key().to_hex();
    net.chat(phone).send(&sam_id, "Is it still there?").unwrap();
    net.settle();
    net.age(phone);
    let laptop = net.sign_in(&bea);
    net.settle();
    let phone_key = net.chat(phone).keys.public_key().to_hex();
    let laptop_key = net.chat(laptop).keys.public_key();
    let hello = Packet::Hello {
        v: 1,
        since: net.chat(laptop).grants(&phone_key),
        scopes: SCOPES.map(Into::into).to_vec(),
        ask: false,
    };
    let answer = nostr::EventBuilder::new(Kind::from(DEVICE_SYNC_KIND as u16), hello.to_json())
        .custom_created_at(nostr::Timestamp::now() + 1)
        .build(laptop_key);
    let chat = net.chat(phone);
    chat.share_history(&laptop_key.to_hex(), true).unwrap();
    chat.receive_packet(laptop_key, &answer);
    net.settle();
    assert_eq!(net.texts(laptop), net.texts(phone));
}

#[test]
fn a_packet_that_is_handed_over_twice_is_answered_once() {
    let bea = Keys::generate();
    let mut net = Net::default();
    let phone = net.sign_in(&bea);
    let laptop = net.sign_in(&bea);
    net.settle();
    let laptop_key = net.chat(laptop).keys.public_key();
    let hello = Packet::Hello {
        v: 1,
        since: 0,
        scopes: SCOPES.map(Into::into).to_vec(),
        ask: true,
    };
    let mut packet = nostr::EventBuilder::new(Kind::from(DEVICE_SYNC_KIND as u16), hello.to_json())
        .custom_created_at(nostr::Timestamp::now() + 1)
        .build(laptop_key);
    packet.ensure_id();
    let chat = net.chat(phone);
    chat.receive_packet(laptop_key, &packet);
    let answers = chat.exchange.queue.len();
    assert!(answers > 0);
    chat.receive_packet(laptop_key, &packet);
    assert_eq!(chat.exchange.queue.len(), answers);
}

#[test]
fn a_device_that_was_off_catches_up_and_payment_strings_stay_where_they_are() {
    let (bea, sam) = (Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let phone = net.sign_in(&bea);
    let laptop = net.sign_in(&bea);
    net.settle();
    let peer = sam.public_key().to_hex();
    let mut told = |device: usize, id: u8, text: &str, mine: bool| {
        let mut message = Message {
            expires_at: None,
            context: None,
            id: format!("{id:02x}").repeat(32),
            text: text.into(),
            mine,
            created_at: now(),
            created_at_ms: 0,
            delivery: if mine { "sent" } else { "received" }.into(),
            reactions: Vec::new(),
            order_id: None,
            escrow: None,
            cashu: None,
            update: false,
            read: false,
            money: None,
            came: None,
            refund: false,
            other_order: false,
            took_back: false,
        };
        if text == "still going out" {
            message.delivery = "pending".into();
        }
        let chat = net.chat(device);
        chat.transaction(|chat| chat.append(&peer, message))
            .unwrap();
    };
    told(phone, 1, "Here you go: cashuAsecret-token", true);
    told(phone, 2, "Thanks!", false);
    told(phone, 3, "still going out", true);
    told(laptop, 4, "Written at home", true);
    for device in [phone, laptop] {
        net.chat(device).exchange = Exchange::default();
        assert!(!net.chat(device).follow_devices(), "nothing new to save");
    }
    net.settle();
    let mut texts = net.texts(laptop);
    texts.sort();
    assert_eq!(
        texts,
        ["Here you go: Cashu payment", "Thanks!", "Written at home"]
    );
    assert!(net.texts(phone).contains(&"Written at home".to_owned()));
    let unread = &net.chat(laptop).state.conversations[&peer].messages;
    assert!(
        unread.iter().any(|m| !m.mine && !m.read),
        "this one is news"
    );
}

#[test]
fn chats_this_device_no_longer_keeps_are_not_sent_to_it_again() {
    let bea = Keys::generate();
    let mut net = Net::default();
    let phone = net.sign_in(&bea);
    let laptop = net.sign_in(&bea);
    net.settle();
    let old = json!({
        "chat": Keys::generate().public_key().to_hex(), "id": "ab".repeat(32),
        "mine": true, "at": now() - 5_000, "text": "Long ago",
    });
    assert_eq!(net.chat(phone).import_messages(vec![old], 0), 1);
    net.chat(laptop)
        .set_retention(Retention::Expire { seconds: 600 })
        .unwrap();
    for device in [phone, laptop] {
        let other = net.chat(1 - device).keys.public_key().to_hex();
        net.chat(device).share_history(&other, true).unwrap();
    }
    net.settle();
    assert!(net.texts(laptop).is_empty());
    let from_phone = net.chat(phone).keys.public_key().to_hex();
    let sync = net.chat(laptop).exchange.sync.as_ref().unwrap();
    let outcome = sync.outcome(&from_phone, MESSAGES);
    assert!(outcome.complete && outcome.received == 0 && outcome.since > 0);
}

#[test]
fn a_message_that_came_before_its_order_belongs_to_it_later() {
    let (bea, sam, eve) = (Keys::generate(), Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let earlier = now().saturating_sub(10);
    let (phone, shop) = (net.sign_in_at(&bea, earlier), net.sign_in_at(&sam, earlier));
    let other = net.sign_in_at(&eve, earlier);
    for from in [shop, other] {
        let invite = net.chat(from).invite().unwrap();
        net.chat(phone).accept_invite(&invite).unwrap();
        net.settle();
    }
    let (bea_id, sam_id) = (bea.public_key().to_hex(), sam.public_key().to_hex());
    let lamp: crate::model::Listing = serde_json::from_value(json!({
        "id":format!("{sam_id}:lamp"),"author":sam_id,"title":"Lamp","description":"","side":"offer",
        "price":"6","currency":"TESTSAT","location":"","category":"Home","image_url":null,"created_at":1,
        "expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"","relevance":null
    }))
    .unwrap();
    let id = net.chat(phone).request_order(&lamp, 1, "").unwrap();
    net.settle();
    // Place the pre-existing order strictly before the laptop joins without sleeping.
    net.chat(phone).state.orders.backdate_for_test(5);
    net.chat(shop).state.orders.backdate_for_test(5);
    let laptop = net.sign_in(&bea);
    net.settle();
    let about = crate::conversation_context::MessageContext::for_order(&id);
    net.chat(shop)
        .send_with_context(&bea_id, "Your money is on its way", Some(about.clone()))
        .unwrap();
    net.settle();
    let named = |net: &mut Net, device: usize| -> Vec<_> {
        let chats = net.chat(device).conversations();
        let mut messages = chats.into_iter().flat_map(|c| c.messages);
        let found = messages.find(|m| m.text.starts_with("Your money"));
        found.map(|m| (m.order_id, m.context)).into_iter().collect()
    };
    let linked = vec![(Some(id.clone()), Some(about.clone()))];
    assert_eq!(named(&mut net, phone), linked);
    // The laptop has no such order yet, so there is nothing to open or to count it for.
    assert_eq!(named(&mut net, laptop), [(None, None)]);
    let key = net.chat(laptop).keys.public_key().to_hex();
    net.chat(phone).share_history(&key, true).unwrap();
    net.settle();
    assert_eq!(net.chat(laptop).orders().len(), 1);
    assert_eq!(named(&mut net, laptop), linked);
    // Somebody who has nothing to do with an order can't add to it, whenever they say so.
    let chat = net.chat(laptop);
    let (owner, eve_id) = (chat.owner.to_hex(), eve.public_key().to_hex());
    let mut claimed = Some(about);
    assert_eq!(
        chat.state.orders.named_by(&mut claimed, &owner, &eve_id),
        None
    );
    assert_eq!(claimed, None);
}

#[test]
fn a_device_that_got_its_history_from_the_copy_online_knows_that_the_others_were_first() {
    let (bea, sam) = (Keys::generate(), Keys::generate());
    let mut net = Net::default();
    let (phone, shop) = (net.sign_in(&bea), net.sign_in(&sam));
    let invite = net.chat(shop).invite().unwrap();
    net.chat(phone).accept_invite(&invite).unwrap();
    net.settle();
    let sam_id = sam.public_key().to_hex();
    net.chat(phone).send(&sam_id, "Is it still there?").unwrap();
    net.settle();
    net.age(phone);
    let mut copy = BTreeMap::<String, Vec<Value>>::new();
    for record in net.chat(phone).copy_records() {
        copy.entry(record.scope.into())
            .or_default()
            .push(record.value);
    }
    let laptop = net.sign_in_with(&bea, now(), copy);
    net.settle();
    assert_eq!(net.texts(laptop), net.texts(phone));
    assert!(net.history(laptop).asking.is_empty(), "the phone was first");
    // Whoever joins after that is a newcomer to both.
    let tablet = net.sign_in(&bea);
    net.settle();
    let key = net.chat(tablet).keys.public_key().to_hex();
    assert!(net.history(laptop).asking.contains(&key));
    assert!(net.history(phone).asking.contains(&key));
}
