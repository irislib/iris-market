use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use iris_market_core::{
    messaging::{Messaging, cashu_content},
    model::Listing,
    orders::OrderStatus,
};
use nostr::{JsonUtil, Keys};
use serde_json::json;
use tempfile::TempDir;

fn listing(seller: &Keys) -> Listing {
    serde_json::from_value(json!({"id":format!("{}:delivery",seller.public_key().to_hex()),"author":seller.public_key().to_hex(),"title":"Delivery","description":"","side":"offer","price":"12","currency":"EUR","location":"","category":"transport","image_url":null,"created_at":nostr::Timestamp::now().as_secs(),"expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"sent","relevance":null})).unwrap()
}
fn exchange(a: &mut Messaging, b: &mut Messaging) {
    for _ in 0..10 {
        a.retry().unwrap();
        b.retry().unwrap();
        let outgoing_a = a.pending_outbound();
        let outgoing_b = b.pending_outbound();
        if outgoing_a.is_empty() && outgoing_b.is_empty() {
            break;
        }
        for event in outgoing_a {
            b.receive(&event).unwrap();
            a.acknowledge_published(&event.id.to_hex()).unwrap();
        }
        for event in outgoing_b {
            a.receive(&event).unwrap();
            b.acknowledge_published(&event.id.to_hex()).unwrap();
        }
    }
}

#[test]
fn unreachable_seller_does_not_block_another_order_after_restart() {
    let buyer_dir = TempDir::new().unwrap();
    let offline_dir = TempDir::new().unwrap();
    let ready_dir = TempDir::new().unwrap();
    let buyer_key = Keys::generate();
    let offline_key = Keys::generate();
    let ready_key = Keys::generate();
    let mut buyer = Messaging::open(buyer_dir.path(), buyer_key.clone()).unwrap();
    let mut ready = Messaging::open(ready_dir.path(), ready_key.clone()).unwrap();
    buyer.accept_invite(&ready.invite().unwrap()).unwrap();
    exchange(&mut buyer, &mut ready);

    let first = buyer
        .request_order(&listing(&offline_key), 1, "First")
        .unwrap();
    drop(buyer);
    let mut buyer = Messaging::open(buyer_dir.path(), buyer_key).unwrap();
    let second = buyer
        .request_order(&listing(&ready_key), 1, "Second")
        .unwrap();
    exchange(&mut buyer, &mut ready);
    assert_eq!(ready.orders().len(), 1);
    assert_eq!(ready.orders()[0].order.id, second);
    assert!(
        buyer
            .orders()
            .iter()
            .any(|view| view.order.id == first && view.sync == "queued")
    );

    let mut offline = Messaging::open(offline_dir.path(), offline_key).unwrap();
    buyer.accept_invite(&offline.invite().unwrap()).unwrap();
    exchange(&mut buyer, &mut offline);
    assert_eq!(offline.orders().len(), 1);
    assert_eq!(offline.orders()[0].order.id, first);
    assert!(buyer.orders().iter().all(|view| view.sync == "sent"));
    buyer.retry().unwrap();
    assert!(buyer.pending_outbound().is_empty());
}

#[test]
fn unreachable_order_retries_leave_the_database_idle() {
    let dir = TempDir::new().unwrap();
    let mut buyer = Messaging::open(dir.path(), Keys::generate()).unwrap();
    buyer
        .request_order(&listing(&Keys::generate()), 1, "Offline")
        .unwrap();
    let db =
        rusqlite::Connection::open(dir.path().join("private-messages/messages.sqlite3")).unwrap();
    let version = || {
        db.query_row("PRAGMA data_version", [], |row| row.get::<_, u64>(0))
            .unwrap()
    };
    let before = version();
    for _ in 0..3 {
        buyer.retry().unwrap();
        assert_eq!(version(), before);
    }
    assert_eq!(buyer.orders()[0].sync, "queued");
    assert!(buyer.pending_outbound().is_empty());
}

#[test]
fn order_retries_each_previously_authorized_seller_device_when_ready() {
    use iris_chat_protocol::{AppKeys, DeviceEntry};
    let buyer_dir = TempDir::new().unwrap();
    let primary_dir = TempDir::new().unwrap();
    let linked_dir = TempDir::new().unwrap();
    let seller = Keys::generate();
    let linked = Keys::generate();
    let at = nostr::Timestamp::now().as_secs();
    let roster = AppKeys::new(vec![
        DeviceEntry::new(seller.public_key(), at),
        DeviceEntry::new(linked.public_key(), at),
    ])
    .get_event_at(seller.public_key(), at)
    .sign_with_keys(&seller)
    .unwrap();
    let mut primary = Messaging::open(primary_dir.path(), seller.clone()).unwrap();
    primary.ingest_authorization(&roster).unwrap();
    let mut buyer = Messaging::open(buyer_dir.path(), Keys::generate()).unwrap();
    buyer.ingest_authorization(&roster).unwrap();
    let id = buyer
        .request_order(&listing(&seller), 1, "Two devices")
        .unwrap();
    buyer.retry().unwrap();
    assert!(buyer.pending_outbound().is_empty());
    buyer
        .receive(&primary.public_contact_event().unwrap())
        .unwrap();
    exchange(&mut buyer, &mut primary);
    assert_eq!(primary.orders()[0].order.id, id);

    let mut later = Messaging::open_identity(
        linked_dir.path(),
        seller.public_key(),
        None,
        linked,
        Some(&roster),
    )
    .unwrap();
    buyer
        .receive(&later.public_contact_event().unwrap())
        .unwrap();
    exchange(&mut buyer, &mut later);
    assert_eq!(later.orders()[0].order.id, id);
    buyer.retry().unwrap();
    assert!(buyer.pending_outbound().is_empty());
}

#[test]
fn an_order_reaches_a_seller_device_that_the_buyer_hears_of_late() {
    use iris_chat_protocol::{AppKeys, DeviceEntry};
    let dirs = [0; 4].map(|_| TempDir::new().unwrap());
    let (seller, lost) = (Keys::generate(), Keys::generate());
    let (linked, joined_after) = (Keys::generate(), Keys::generate());
    let at = nostr::Timestamp::now().as_secs() - 100;
    let list = |devices: &[(&Keys, u64)], signed: u64| {
        let devices = devices
            .iter()
            .map(|(device, at)| DeviceEntry::new(device.public_key(), *at))
            .collect();
        AppKeys::new(devices)
            .get_event_at(seller.public_key(), signed)
            .sign_with_keys(&seller)
            .unwrap()
    };
    // One of the devices on the older list never answers again.
    let older = list(&[(&seller, at), (&lost, at)], at);
    let mut primary = Messaging::open(dirs[0].path(), seller.clone()).unwrap();
    primary.ingest_authorization(&older).unwrap();
    let buyer_keys = Keys::generate();
    let mut buyer = Messaging::open(dirs[1].path(), buyer_keys.clone()).unwrap();
    buyer.ingest_authorization(&older).unwrap();
    let id = buyer.request_order(&listing(&seller), 1, "Hello").unwrap();
    buyer
        .receive(&primary.public_contact_event().unwrap())
        .unwrap();
    exchange(&mut buyer, &mut primary);
    assert_eq!(primary.orders()[0].order.id, id);

    // The app is closed in between.
    drop(buyer);
    let mut buyer = Messaging::open(dirs[1].path(), buyer_keys).unwrap();
    let open = |index: usize, device: &Keys, list: &nostr::Event| {
        let device = device.clone();
        let owner = seller.public_key();
        Messaging::open_identity(dirs[index].path(), owner, None, device, Some(list)).unwrap()
    };
    // One that joined after the order was sent gets it from the other devices, once somebody says yes there.
    let mut entries = vec![(&seller, at), (&lost, at), (&joined_after, at + 1000)];
    let newer = list(&entries, at + 20);
    buyer.ingest_authorization(&newer).unwrap();
    let mut third = open(3, &joined_after, &newer);
    buyer
        .receive(&third.public_contact_event().unwrap())
        .unwrap();
    exchange(&mut buyer, &mut third);
    assert!(third.orders().is_empty());
    // This one was there already.
    entries.push((&linked, at + 10));
    let newest = list(&entries, at + 30);
    buyer.ingest_authorization(&newest).unwrap();
    let mut second = open(2, &linked, &newest);
    buyer
        .receive(&second.public_contact_event().unwrap())
        .unwrap();
    exchange(&mut buyer, &mut second);
    assert_eq!(second.orders()[0].order.id, id);
    assert_eq!(second.conversations()[0].messages.len(), 1);
    exchange(&mut buyer, &mut primary);
    assert_eq!(primary.orders().len(), 1);
    assert_eq!(primary.conversations()[0].messages.len(), 1);
    assert_eq!(buyer.orders()[0].sync, "sent");
}

#[test]
fn durable_local_order_actual_ndr_seller_accept_and_courier_route() {
    let bd = TempDir::new().unwrap();
    let sd = TempDir::new().unwrap();
    let cd = TempDir::new().unwrap();
    let bk = Keys::generate();
    let sk = Keys::generate();
    let ck = Keys::generate();
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut s = Messaging::open(sd.path(), sk.clone()).unwrap();
    let mut c = Messaging::open(cd.path(), ck.clone()).unwrap();
    let id = b.request_order(&listing(&sk), 2, "Ring once").unwrap();
    assert_eq!(b.orders()[0].sync, "queued");
    assert!(b.pending_outbound().is_empty());
    drop(b);
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    assert_eq!(b.orders()[0].order.id, id);
    b.accept_invite(&s.invite().unwrap()).unwrap();
    exchange(&mut b, &mut s);
    assert_eq!(s.orders()[0].order.items[0].quantity, 2);
    assert_eq!(b.orders()[0].sync, "sent");
    assert_eq!(
        s.conversations()[0].messages[0].order_id.as_deref(),
        Some(id.as_str())
    );
    s.update_order(&id, json!({"status":"accepted"})).unwrap();
    exchange(&mut s, &mut b);
    assert_eq!(b.orders()[0].order.status, OrderStatus::Accepted);
    c.accept_invite(&s.invite().unwrap()).unwrap();
    exchange(&mut c, &mut s);
    c.accept_invite(&b.invite().unwrap()).unwrap();
    exchange(&mut c, &mut b);
    s.update_order(&id,json!({"shipment":{"stops":[{"id":"pickup","label":"Shop","address":"Private collection address","courierPubkey":ck.public_key().to_hex(),"coordinates":[24.94,60.17]}],"trackingUrl":"https://tracking.example/package"}})).unwrap();
    s.retry().unwrap();
    for event in s.pending_outbound() {
        assert!(!event.as_json().contains("Private collection address"));
        assert!(!event.as_json().contains(&id));
    }
    // Deliver relay envelopes to both subscriptions; only the intended session
    // can decrypt each event, matching a relay with independent receive scopes.
    for _ in 0..5 {
        for event in s.pending_outbound() {
            b.receive(&event).unwrap();
            c.receive(&event).unwrap();
            s.acknowledge_published(&event.id.to_hex()).unwrap();
        }
        b.retry().unwrap();
        c.retry().unwrap();
        s.retry().unwrap();
    }
    assert_eq!(c.orders()[0].role.as_deref(), Some("courier"));
    c.update_order(&id, json!({"stopId":"pickup","status":"arrived"}))
        .unwrap();
    c.retry().unwrap();
    for _ in 0..5 {
        for event in c.pending_outbound() {
            b.receive(&event).unwrap();
            s.receive(&event).unwrap();
            c.acknowledge_published(&event.id.to_hex()).unwrap();
        }
        b.retry().unwrap();
        c.retry().unwrap();
        s.retry().unwrap();
    }
    assert_eq!(
        b.orders()[0].order.shipment.stops[0].status,
        iris_market_core::orders::StopStatus::Arrived
    );
    assert!(c.update_order(&id, json!({"status":"delivered"})).is_err());
    let before = c
        .conversations()
        .iter()
        .map(|t| t.messages.len())
        .sum::<usize>();
    c.update_order(&id, json!({"location":null})).unwrap();
    assert_eq!(
        c.conversations()
            .iter()
            .map(|t| t.messages.len())
            .sum::<usize>(),
        before
    );
    c.archive_order(&id, true).unwrap();
    assert!(c.orders()[0].archived);
    let raw = std::fs::read(cd.path().join("private-messages/messages.sqlite3")).unwrap();
    assert!(!String::from_utf8_lossy(&raw).contains("Private collection address"));
    drop(c);
    let c = Messaging::open(cd.path(), ck).unwrap();
    assert!(c.orders()[0].archived);
}

#[test]
fn unsigned_device_can_durably_queue_but_cannot_publish_order() {
    let dir = TempDir::new().unwrap();
    let owner = Keys::generate();
    let device = Keys::generate();
    let seller = Keys::generate();
    let mut m =
        Messaging::open_identity(dir.path(), owner.public_key(), None, device.clone(), None)
            .unwrap();
    assert!(!m.can_send());
    m.request_order(&listing(&seller), 1, "").unwrap();
    m.retry().unwrap();
    assert!(m.pending_outbound().is_empty());
    assert_eq!(m.orders()[0].sync, "queued");
    drop(m);
    let m = Messaging::open_identity(dir.path(), owner.public_key(), None, device, None).unwrap();
    assert_eq!(m.orders().len(), 1);
    assert_eq!(m.orders()[0].sync, "queued");
}

#[test]
fn cashu_structural_metadata_is_unverified_and_bearer_is_hidden() {
    let token=format!("cashuA{}",URL_SAFE_NO_PAD.encode(json!({"token":[{"mint":"https://mint.example","proofs":[{"amount":8,"id":"009a1f293253e41e","secret":"synthetic-test-only","C":"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}]}],"unit":"sat"}).to_string()));
    let (text, parsed) = cashu_content(&format!("Here is {token}"));
    assert_eq!(text, "Here is Cashu payment");
    let parsed = parsed.unwrap();
    assert_eq!(parsed.amount, "8");
    // Compared with the order's own mint address, which has no slash at the end.
    assert_eq!(parsed.mint, "https://mint.example");
    assert_eq!(parsed.status, "unverified");
    assert_eq!(parsed.token, token);
    let (text, parsed) = cashu_content("cashuBmalformed");
    assert_eq!(text, "Cashu payment");
    assert!(parsed.is_none());
}

#[test]
fn actual_order_ids_keep_request_reply_context_and_reject_unrelated_peers() {
    use iris_market_core::conversation_context::MessageContext;
    let ad = TempDir::new().unwrap();
    let bd = TempDir::new().unwrap();
    let ak = Keys::generate();
    let bk = Keys::generate();
    let outsider = Keys::generate();
    let mut buyer = Messaging::open(ad.path(), ak.clone()).unwrap();
    let mut seller = Messaging::open(bd.path(), bk.clone()).unwrap();
    seller.accept_invite(&buyer.invite().unwrap()).unwrap();
    exchange(&mut buyer, &mut seller);
    let id = buyer
        .request_order(&listing(&bk), 1, "Synthetic order context")
        .unwrap();
    exchange(&mut buyer, &mut seller);
    let context = MessageContext::for_order(&id);
    context.validate().unwrap();
    assert_eq!(context.thread_id, id.split_once(':').unwrap().1);
    buyer
        .send_with_context(
            &bk.public_key().to_hex(),
            "Synthetic order inquiry",
            Some(context.clone()),
        )
        .unwrap();
    exchange(&mut buyer, &mut seller);
    let incoming = seller
        .conversations()
        .into_iter()
        .flat_map(|c| c.messages)
        .find(|m| m.text == "Synthetic order inquiry")
        .unwrap();
    assert_eq!(incoming.context, Some(context.clone()));
    seller
        .send_with_context(
            &ak.public_key().to_hex(),
            "Synthetic order reply",
            incoming.context,
        )
        .unwrap();
    exchange(&mut buyer, &mut seller);
    assert!(
        buyer
            .conversations()
            .iter()
            .flat_map(|c| &c.messages)
            .any(|m| m.text == "Synthetic order reply" && m.context == Some(context.clone()))
    );
    assert!(
        buyer
            .send_with_context(
                &outsider.public_key().to_hex(),
                "Must not escape the order",
                Some(context)
            )
            .unwrap_err()
            .contains("not shared")
    );
}

fn relay_three(buyer: &mut Messaging, merchant: &mut Messaging, courier: &mut Messaging) {
    for _ in 0..12 {
        buyer.retry().unwrap();
        merchant.retry().unwrap();
        courier.retry().unwrap();
        let mut count = 0;
        for event in buyer.pending_outbound() {
            merchant.receive(&event).unwrap();
            courier.receive(&event).unwrap();
            buyer.acknowledge_published(&event.id.to_hex()).unwrap();
            count += 1;
        }
        for event in merchant.pending_outbound() {
            buyer.receive(&event).unwrap();
            courier.receive(&event).unwrap();
            merchant.acknowledge_published(&event.id.to_hex()).unwrap();
            count += 1;
        }
        for event in courier.pending_outbound() {
            buyer.receive(&event).unwrap();
            merchant.receive(&event).unwrap();
            courier.acknowledge_published(&event.id.to_hex()).unwrap();
            count += 1;
        }
        if count == 0 {
            break;
        }
    }
}
fn metadata_token(amount: u64, mint: &str) -> String {
    named_token(amount, mint, "synthetic-metadata-only-not-redeemable")
}
fn named_token(amount: u64, mint: &str, secret: &str) -> String {
    format!("cashuA{}",URL_SAFE_NO_PAD.encode(json!({"token":[{"mint":mint,"proofs":[{"amount":amount,"id":"009a1f293253e41e","secret":secret,"C":"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"}]}],"unit":"sat"}).to_string()))
}
#[test]
fn private_separate_checkout_payment_send_boundary_and_live_location_actual_ndr() {
    use iris_market_core::{
        conversation_context::MessageContext,
        orders::{DeliveryPlace, PaymentStatus},
    };
    let bd = TempDir::new().unwrap();
    let md = TempDir::new().unwrap();
    let cd = TempDir::new().unwrap();
    let bk = Keys::generate();
    let mk = Keys::generate();
    let ck = Keys::generate();
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    let mut c = Messaging::open(cd.path(), ck.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    b.accept_invite(&c.invite().unwrap()).unwrap();
    exchange(&mut b, &mut c);
    let product = b
        .request_order(&listing(&mk), 1, "Private parcel contents")
        .unwrap();
    relay_three(&mut b, &mut m, &mut c);
    m.update_order(&product,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"requested"}})).unwrap();
    relay_three(&mut b, &mut m, &mut c);
    assert!(
        b.send_order_payment_token(&product, &metadata_token(9, "https://testnut.cashu.space"))
            .is_err()
    );
    assert!(
        b.send_order_payment_token(&product, &metadata_token(8, "https://other.example"))
            .is_err()
    );
    assert!(
        m.send_order_payment_token(&product, &metadata_token(8, "https://testnut.cashu.space"))
            .is_err()
    );
    let token = metadata_token(8, "https://testnut.cashu.space");
    b.send_order_payment_token(&product, &token).unwrap();
    let count = b
        .conversations()
        .iter()
        .flat_map(|thread| thread.messages.iter())
        .count();
    b.send_order_payment_token(&product, &token).unwrap();
    assert_eq!(
        count,
        b.conversations()
            .iter()
            .flat_map(|thread| thread.messages.iter())
            .count()
    );
    relay_three(&mut b, &mut m, &mut c);
    assert_eq!(
        m.orders()[0].order.payment.as_ref().unwrap().status,
        PaymentStatus::Requested,
        "token metadata and transport do not prove payment"
    );
    drop(b);
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let count = b
        .conversations()
        .iter()
        .flat_map(|thread| thread.messages.iter())
        .count();
    b.send_order_payment_token(&product, &token).unwrap();
    assert_eq!(
        count,
        b.conversations()
            .iter()
            .flat_map(|thread| thread.messages.iter())
            .count()
    );
    // This explicit seller assertion is a protocol fixture, not a claimed Cashu redemption.
    m.update_order(&product,json!({"payment":{"mint":"https://testnut.cashu.space","amount":"8","unit":"sat","status":"received"}})).unwrap();
    m.update_order(&product, json!({"status":"accepted"}))
        .unwrap();
    m.update_order(&product,json!({"shipment":{"stops":[{"id":"shop","label":"Shop","address":"Private pickup","coordinates":[24.,60.]}]}})).unwrap();
    relay_three(&mut b, &mut m, &mut c);
    let mut service = listing(&ck);
    service.tags = vec!["courier".into()];
    let delivery = b
        .request_delivery(
            &product,
            &service,
            DeliveryPlace {
                label: "Home".into(),
                address: "Private destination".into(),
                coordinates: Some([25., 61.]),
            },
        )
        .unwrap();
    relay_three(&mut b, &mut m, &mut c);
    assert_eq!(c.orders().len(), 1);
    assert_eq!(c.orders()[0].order.id, delivery);
    assert!(c.orders()[0].source_order_id.is_none());
    assert_eq!(m.orders().len(), 1);
    assert!(m.orders()[0].delivery_order_id.is_none());
    assert!(
        c.conversations()
            .iter()
            .flat_map(|thread| thread.messages.iter())
            .all(|message| !message.text.contains("Private parcel contents"))
    );
    assert!(
        b.send_with_context(
            &ck.public_key().to_hex(),
            "Do not leak",
            Some(MessageContext::for_order(&product))
        )
        .is_err()
    );
    c.update_order(&delivery, json!({"status":"accepted"}))
        .unwrap();
    c.update_order(&delivery,json!({"shipment":{"stops":[{"id":"pickup","label":"Shop","address":"Private pickup"},{"id":"home","label":"Home","address":"Private destination"}]}})).unwrap();
    relay_three(&mut b, &mut m, &mut c);
    c.update_order(
        &delivery,
        json!({"location":{"stopId":"pickup","coordinates":[111.12345,22.54321]}}),
    )
    .unwrap();
    c.retry().unwrap();
    let superseded = c.pending_outbound();
    assert!(!superseded.is_empty());
    c.update_order(
        &delivery,
        json!({"location":{"stopId":"pickup","coordinates":[112.12345,23.54321]}}),
    )
    .unwrap();
    assert!(superseded.iter().all(|event| {
        c.pending_outbound()
            .iter()
            .all(|pending| pending.id != event.id)
    }));
    relay_three(&mut b, &mut m, &mut c);
    let tracked = b
        .orders()
        .into_iter()
        .find(|view| view.order.id == delivery)
        .unwrap();
    assert!(tracked.location_fresh);
    assert_eq!(
        tracked.order.shipment.location.unwrap().coordinates,
        [112.12345, 23.54321]
    );
    for event in superseded {
        b.receive(&event).unwrap();
    }
    assert_eq!(
        b.orders()
            .into_iter()
            .find(|view| view.order.id == delivery)
            .unwrap()
            .order
            .shipment
            .location
            .unwrap()
            .coordinates,
        [112.12345, 23.54321]
    );
    c.update_order(&delivery, json!({"location":null})).unwrap();
    relay_three(&mut b, &mut m, &mut c);
    assert!(
        b.orders()
            .into_iter()
            .find(|view| view.order.id == delivery)
            .unwrap()
            .order
            .shipment
            .location
            .is_none()
    );
    assert!(m.orders()[0].order.shipment.location.is_none());
}

#[test]
fn a_basket_order_reaches_the_seller_with_every_line() {
    let bd = TempDir::new().unwrap();
    let sd = TempDir::new().unwrap();
    let bk = Keys::generate();
    let sk = Keys::generate();
    let other = Keys::generate();
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut s = Messaging::open(sd.path(), sk.clone()).unwrap();
    let mut scarf = listing(&sk);
    scarf.id = format!("{}:scarf", sk.public_key().to_hex());
    scarf.title = "Scarf".into();
    let mittens = listing(&sk);
    assert!(
        b.request_basket_order(&[(scarf.clone(), 1), (listing(&other), 1)], "")
            .is_err(),
        "one order holds one seller's listings"
    );
    assert!(b.request_basket_order(&[], "").is_err());
    let id = b
        .request_basket_order(&[(scarf, 1), (mittens, 3)], "Both please")
        .unwrap();
    b.accept_invite(&s.invite().unwrap()).unwrap();
    exchange(&mut b, &mut s);
    let order = &s.orders()[0].order;
    assert_eq!(order.id, id);
    assert_eq!(
        order
            .items
            .iter()
            .map(|item| (item.title.as_str(), item.quantity))
            .collect::<Vec<_>>(),
        [("Scarf", 1), ("Delivery", 3)]
    );
    assert_eq!(order.note, "Both please");
}

/// Money that left the wallet for an order stays in sight until the other person has it, or it is back.
#[test]
fn a_payment_that_never_arrived_is_never_lost_sight_of() {
    use iris_market_core::order_next_step::Unsent;
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let id = b.request_order(&listing(&mk), 1, "").unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let asks = |amount: &str| json!({"payment":{"mint":mint,"amount":amount,"unit":"sat","status":"requested"}});
    assert!(b.payment_started(&id, "nothing is asked yet").is_err());
    m.update_order(&id, json!({"status":"accepted"})).unwrap();
    m.update_order(&id, asks("16")).unwrap();
    exchange(&mut b, &mut m);
    let seen = |who: &Messaging| {
        let view = who.orders().remove(0);
        let back = view.unsent.into_iter().map(|unsent| unsent.request_id);
        (view.cut_off, back.collect::<Vec<_>>())
    };
    assert_eq!(seen(&b), (None, vec![]));
    assert!(m.payment_started(&id, "not the seller's").is_err());

    // On its way, then cut off: a restart makes it something to finish.
    b.payment_started(&id, "first").unwrap();
    assert_eq!(seen(&b), (Some(Unsent::Moving), vec![]));
    drop(b);
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    assert_eq!(seen(&b), (Some(Unsent::Due), vec![]));
    // Another amount is another payment, and the first one can come back.
    m.update_order(&id, asks("32")).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(seen(&b), (Some(Unsent::Other), vec!["first".into()]));
    b.payment_started(&id, "second").unwrap();
    b.payment_stopped("second", false).unwrap();
    assert_eq!(seen(&b), (Some(Unsent::Due), vec!["first".into()]));
    b.payment_stopped("first", true).unwrap();
    assert_eq!(seen(&b), (Some(Unsent::Due), vec![]));

    // Once the seller gets it nothing is left to finish.
    let token = named_token(32, mint, "second");
    b.send_order_payment_token(&id, &token).unwrap();
    assert_eq!(seen(&b), (None, vec![]));
    assert!(b.payment_started(&id, "second").is_err());
    b.send_order_payment_token(&id, &token).unwrap();
    assert_eq!(seen(&b), (None, vec![]), "also when it had arrived before");
    b.found_money(
        &token,
        iris_market_core::messaging::MoneyFound::Kept,
        Some(32),
        None,
    )
    .unwrap();

    // Cancelled while a payment is on its way: it is not sent, and its money can come back.
    b.payment_started(&id, "third").unwrap();
    m.update_order(&id, json!({"status":"cancelled"})).unwrap();
    exchange(&mut b, &mut m);
    let late = named_token(32, mint, "third");
    assert!(b.send_order_payment_token(&id, &late).is_err());
    assert_eq!(seen(&b), (None, vec![]), "not while the wallet works on it");
    b.payment_stopped("third", false).unwrap();
    assert_eq!(seen(&b), (Some(Unsent::Other), vec!["third".into()]));
    // It is nobody else's business.
    assert_eq!(seen(&m), (None, vec![]));
}

/// A direct payment is the buyer's until it is collected, and the seller's to give back afterwards.
#[test]
fn money_for_a_cancelled_order_finds_its_way_back() {
    use iris_market_core::{
        messaging::MoneyFound,
        order_next_step::{Money, direct_money},
    };
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let id = b.request_order(&listing(&mk), 1, "").unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let due = |status: &str| json!({"payment":{"mint":mint,"amount":"1024","unit":"sat","status":status}});
    m.update_order(&id, json!({"status":"accepted"})).unwrap();
    m.update_order(&id, due("requested")).unwrap();
    exchange(&mut b, &mut m);
    let money = |who: &Messaging, buyer: bool| {
        let peer = if buyer { &mk } else { &bk }.public_key().to_hex();
        let threads = who.conversations();
        let thread = threads.iter().find(|thread| thread.id == peer).unwrap();
        direct_money(&who.orders()[0].order, buyer, &thread.messages)
            .map(|direct| (direct.money, direct.message.is_some()))
    };
    assert_eq!((money(&b, true), money(&m, false)), (None, None));
    let token = named_token(1024, mint, "first payment");
    b.send_order_payment_token(&id, &token).unwrap();
    exchange(&mut b, &mut m);
    let waits = Some((Money::Sent, true));
    assert_eq!((money(&b, true), money(&m, false)), (waits, waits));
    // Nobody sends money back for an order that goes on.
    assert!(m.send_order_payment_token(&id, &token).is_err());
    // Another amount asked for meanwhile doesn't make the buyer pay twice.
    let changed = |amount: &str| json!({"payment":{"mint":mint,"amount":amount,"unit":"sat","status":"requested"}});
    m.update_order(&id, changed("2048")).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(money(&b, true), waits);
    m.update_order(&id, changed("1024")).unwrap();
    exchange(&mut b, &mut m);

    // Taken back: the buyer may pay again, and the seller finds nothing.
    assert_eq!(m.uncollected(&id), std::slice::from_ref(&token));
    assert_eq!(b.uncollected(&id), std::slice::from_ref(&token));
    b.found_money(&token, MoneyFound::Kept, Some(1019), None)
        .unwrap();
    // While the wallet of the seller has not told the end of its own try, a used code says nothing yet.
    m.collecting(&token).unwrap();
    drop(m);
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    m.found_used(&token).unwrap();
    assert_eq!(m.uncollected(&id), std::slice::from_ref(&token));
    m.found_money(&token, MoneyFound::Gone, None, None).unwrap();
    assert!(m.uncollected(&id).is_empty());
    assert_eq!(money(&b, true), Some((Money::Back, false)));
    assert_eq!(money(&m, false), Some((Money::Gone, false)));
    let came = |who: &Messaging| {
        let threads = who.conversations();
        let mut all = threads.iter().flat_map(|t| &t.messages);
        all.find(|m| m.cashu.as_ref().is_some_and(|paid| paid.token == token))
            .unwrap()
            .came
    };
    assert_eq!((came(&b), came(&m)), (Some(1019), None));
    b.found_money(&token, MoneyFound::Gone, None, None).unwrap();
    assert_eq!(came(&b), Some(1019));
    assert_eq!(
        money(&b, true),
        Some((Money::Back, false)),
        "a later failed try does not take away what is in the wallet"
    );
    drop(b);
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    assert_eq!(money(&b, true), Some((Money::Back, false)), "saved");

    // Collected, confirmed and cancelled: the seller sends it back, less a small payment fee.
    m.update_order(&id, due("received")).unwrap();
    m.update_order(&id, json!({"status":"cancelled"})).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(
        money(&m, false),
        None,
        "confirmed by hand, so no code is left"
    );
    let refund = named_token(1010, mint, "money back");
    let less = named_token(1000, mint, "too little");
    assert!(m.send_order_payment_token(&id, &less).is_err());
    m.send_order_payment_token(&id, &refund).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(money(&m, false), Some((Money::Returning, false)));
    assert_eq!(money(&b, true), Some((Money::Returning, true)));
    b.found_money(&refund, MoneyFound::Gone, None, None)
        .unwrap();
    assert_eq!(
        money(&b, true),
        Some((Money::ReturnedElsewhere, false)),
        "collected on another of the buyer's devices"
    );
    b.found_money(&refund, MoneyFound::Kept, Some(1001), None)
        .unwrap();
    assert_eq!(money(&b, true), Some((Money::Returned, false)));
    let refunded = |who: &Messaging, buyer: bool| {
        let threads = who.conversations();
        let about = threads
            .iter()
            .find(|t| t.messages.iter().any(|m| m.cashu.is_some()))
            .unwrap();
        direct_money(&who.orders()[0].order, buyer, &about.messages)
            .unwrap()
            .refunded
    };
    // The same code again brings nothing, also for another order.
    let paid = |who: &Messaging| -> Vec<_> {
        let threads = who.conversations();
        let all = threads.iter().flat_map(|t| &t.messages);
        let of = |m: &&iris_market_core::messaging::Message| {
            m.cashu.as_ref().is_some_and(|c| c.token == refund)
        };
        all.filter(of).map(|m| m.money).collect()
    };
    m.send(&bk.public_key().to_hex(), &refund).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(paid(&b), [Some(MoneyFound::Kept), Some(MoneyFound::Gone)]);
    assert_eq!(
        refunded(&b, true).as_deref(),
        Some("1001"),
        "what reached the wallet, not what the code was worth"
    );
    assert_eq!(
        refunded(&m, false).as_deref(),
        Some("1010"),
        "the seller sent this much"
    );
    let shown = |who: &Messaging, token: &str| {
        let threads = who.conversations();
        let mut paid = threads
            .iter()
            .flat_map(|thread| &thread.messages)
            .filter_map(|message| message.cashu.clone());
        paid.find(|paid| paid.token == token).unwrap().status
    };
    assert_eq!(shown(&b, &refund), "kept");
    assert_eq!(shown(&m, &refund), "unverified");
    assert_eq!(shown(&m, &token), "gone");
    // Only what covers the price is the money back, and a repeated code says so.
    let gift = named_token(5, mint, "sorry about that");
    m.send(&bk.public_key().to_hex(), &gift).unwrap();
    exchange(&mut b, &mut m);
    let codes = |who: &Messaging| -> Vec<_> {
        let threads = who.conversations();
        let all = threads.iter().flat_map(|t| &t.messages);
        let of = |m: &&iris_market_core::messaging::Message| {
            let code = m.cashu.as_ref().map(|c| c.token.as_str());
            [Some(refund.as_str()), Some(gift.as_str())].contains(&code)
        };
        all.filter(of)
            .map(|m| (m.cashu.clone().unwrap().status, m.refund))
            .collect()
    };
    let row = |status: &str, refund| (status.to_owned(), refund);
    assert_eq!(
        codes(&b),
        [
            row("kept", true),
            row("again", false),
            row("unverified", false)
        ]
    );
    assert_eq!(codes(&m)[1], row("again", false));
}

#[test]
fn one_payment_code_never_pays_two_orders() {
    use iris_market_core::{
        messaging::MoneyFound,
        order_next_step::{Money, direct_money},
    };
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let token = named_token(1024, mint, "the only payment");
    // Written another way, it still holds the same coins.
    let rewritten = {
        use std::str::FromStr;
        let mut code = cashu::Token::from_str(&token).unwrap();
        match &mut code {
            cashu::Token::TokenV3(code) => code.memo = Some("Another one".into()),
            cashu::Token::TokenV4(code) => code.memo = Some("Another one".into()),
        }
        code.to_string()
    };
    assert_ne!(token, rewritten);
    let ids = [&rewritten, &token].map(|token| {
        let id = b.request_order(&listing(&mk), 1, "").unwrap();
        exchange(&mut b, &mut m);
        m.update_order(&id, json!({"status":"accepted"})).unwrap();
        m.update_order(
            &id,
            json!({"payment":{"mint":mint,"amount":"1024","unit":"sat","status":"requested"}}),
        )
        .unwrap();
        exchange(&mut b, &mut m);
        b.send_order_payment_token(&id, token).unwrap();
        exchange(&mut b, &mut m);
        id
    });
    let money = |who: &Messaging, id: &str| {
        let orders = who.orders();
        let view = orders.iter().find(|o| o.order.id == id).unwrap();
        let (order, buyer) = (&view.order, view.role.as_deref() == Some("buyer"));
        let peer = if buyer { &order.seller } else { &order.buyer };
        let threads = who.conversations();
        let thread = threads.iter().find(|t| &t.id == peer).unwrap();
        direct_money(order, buyer, &thread.messages).map(|direct| direct.money)
    };
    // It can pay only one of them, so the other still has to be paid.
    assert_eq!(money(&b, &ids[0]), Some(Money::Sent));
    assert_eq!(money(&b, &ids[1]), None);
    m.found_money(&token, MoneyFound::Kept, Some(1019), Some(&ids[1]))
        .unwrap();
    assert_eq!(money(&m, &ids[1]), Some(Money::Taken));
    // The seller hears why there is nothing to collect here, and doesn't confirm one payment twice.
    assert_eq!(money(&m, &ids[0]), Some(Money::OtherOrder));
    // The buyer hears which one the seller took it for.
    m.update_order(
        &ids[1],
        json!({"payment":{"mint":mint,"amount":"1024","unit":"sat","status":"received"}}),
    )
    .unwrap();
    exchange(&mut b, &mut m);
    b.found_money(&token, MoneyFound::Gone, None, None).unwrap();
    assert_eq!(money(&b, &ids[1]), Some(Money::Taken));
    assert_eq!(money(&b, &ids[0]), None);
    // Another device of the seller only finds the code used, and knows from the order what it paid.
    let another_paid = |id: &str, received: &str| {
        let orders = m.orders();
        let order = &orders.iter().find(|o| o.order.id == id).unwrap().order;
        let received = [received.to_string()].into();
        iris_market_core::order_next_step::paid_another(
            order,
            &m.conversations()[0].messages,
            &received,
        )
    };
    assert!(another_paid(&ids[0], &ids[1]));
    assert!(!another_paid(&ids[0], &ids[0]) && !another_paid(&ids[0], "someone else's"));
    let another = named_token(1024, mint, "the second payment");
    b.send_order_payment_token(&ids[0], &another).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(money(&b, &ids[0]), Some(Money::Sent));
    assert_eq!(money(&m, &ids[0]), Some(Money::Sent));
    // An open chat asks only about codes that nobody is known to have collected.
    assert_eq!(b.sent_codes(&mk.public_key().to_hex()), [another]);
    assert!(m.sent_codes(&bk.public_key().to_hex()).is_empty());
}

#[test]
fn an_order_that_another_device_paid_is_not_paid_again() {
    use iris_market_core::{
        conversation_context::MessageContext,
        order_next_step::{Money, direct_money, twice},
    };
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let due =
        |status: &str| json!({"payment":{"mint":mint,"amount":"8","unit":"sat","status":status}});
    let mut order = || {
        let id = b.request_order(&listing(&mk), 1, "").unwrap();
        exchange(&mut b, &mut m);
        m.update_order(&id, json!({"status":"accepted"})).unwrap();
        m.update_order(&id, due("requested")).unwrap();
        exchange(&mut b, &mut m);
        id
    };
    let (first, both) = (order(), order());
    // Another device's payment comes here without its code.
    let copy = |b: &mut Messaging, id: &str| {
        let about = MessageContext {
            thread_id: id.split_once(':').unwrap().1.into(),
            order_id: Some(id.into()),
            listing: None,
        };
        b.send_with_context(&mk.public_key().to_hex(), "Cashu payment", Some(about))
            .unwrap();
    };
    b.payment_started(&first, "not yet").unwrap();
    b.payment_stopped("not yet", true).unwrap();
    copy(&mut b, &first);
    let refused = b.payment_started(&first, "again").unwrap_err();
    assert!(refused.contains("on another device"), "{refused}");
    // Also when the other one was faster while this one was at it.
    let late = named_token(8, mint, "too late");
    let refused = b.send_order_payment_token(&first, &late).unwrap_err();
    assert!(refused.contains("still yours"), "{refused}");
    // Both at the same moment: this device can still take its payment back.
    let extra = |b: &Messaging, id: &str| {
        let orders = b.orders();
        let order = &orders.iter().find(|o| o.order.id == id).unwrap().order;
        let messages = &b.conversations()[0].messages;
        let money = direct_money(order, true, messages).unwrap().money;
        let open = twice(order, true, messages).map_or(Vec::new(), |(_, open)| open);
        (money, open.first().map(|m| m.cashu.clone().unwrap().token))
    };
    let token = named_token(8, mint, "paid here, too");
    b.send_order_payment_token(&both, &token).unwrap();
    assert_eq!(extra(&b, &both), (Money::Sent, None));
    assert!(b.payment_started(&both, "again").is_err());
    let second = named_token(8, mint, "paid there");
    let there = Some(iris_market_core::conversation_context::MessageContext {
        thread_id: both.split_once(':').unwrap().1.into(),
        order_id: Some(both.clone()),
        listing: None,
    });
    b.send_with_context(&mk.public_key().to_hex(), &second, there)
        .unwrap();
    // Both devices offer the same one, and both codes are looked at.
    assert_eq!(extra(&b, &both), (Money::Sent, Some(second.clone())));
    assert_eq!(b.uncollected(&both), [second.clone(), token.clone()]);
    exchange(&mut b, &mut m);
    m.update_order(&both, due("received")).unwrap();
    exchange(&mut b, &mut m);
    use iris_market_core::messaging::MoneyFound;
    b.found_money(&second, MoneyFound::Gone, None, None)
        .unwrap();
    assert_eq!(extra(&b, &both), (Money::Taken, Some(token.clone())));
    b.found_money(&token, MoneyFound::Kept, Some(8), None)
        .unwrap();
    assert_eq!(extra(&b, &both).1, None, "it is back");

    m.found_money(&second, MoneyFound::Kept, Some(8), Some(&both))
        .unwrap();
    m.found_money(&token, MoneyFound::Gone, None, None).unwrap();

    // The seller sends the money back from two devices at the same moment.
    use iris_market_core::order_next_step::Twice;
    b.update_order(&both, json!({"status":"cancelled"}))
        .unwrap();
    exchange(&mut b, &mut m);
    let buyer = bk.public_key().to_hex();
    let returned = ["sent back here", "sent back there"].map(|secret| named_token(8, mint, secret));
    for code in &returned {
        let about = MessageContext {
            thread_id: both.split_once(':').unwrap().1.into(),
            order_id: Some(both.clone()),
            listing: None,
        };
        m.send_with_context(&buyer, code, Some(about)).unwrap();
        // Only looking tells the seller that it was collected.
        assert!(m.uncollected(&both).contains(code));
    }
    exchange(&mut b, &mut m);
    let seen = |who: &Messaging, buyer: bool| {
        let orders = who.orders();
        let order = &orders.iter().find(|o| o.order.id == both).unwrap().order;
        let messages = &who.conversations()[0].messages;
        let money = direct_money(order, buyer, messages).unwrap().money;
        let found = twice(order, buyer, messages);
        (money, found.map(|(kind, open)| (kind, open.len())))
    };
    let both_open = Some((Twice::Returned, 2));
    assert_eq!(seen(&m, false), (Money::Returning, both_open));
    assert_eq!(seen(&b, true), (Money::Returning, both_open));
    assert_eq!(m.uncollected(&both).len(), 2);
    b.found_money(&returned[0], MoneyFound::Kept, Some(8), None)
        .unwrap();
    m.found_money(&returned[0], MoneyFound::Gone, None, None)
        .unwrap();
    // Having it once is enough, and the seller can still take the other one back.
    assert_eq!(
        seen(&b, true),
        (Money::Returned, Some((Twice::Returned, 1)))
    );
    assert_eq!(
        seen(&m, false),
        (Money::Returning, Some((Twice::ReturnedOne, 1)))
    );
    m.found_money(&returned[1], MoneyFound::Kept, Some(8), None)
        .unwrap();
    assert_eq!(seen(&m, false), (Money::Returned, None));
    // The buyer hears that this one was taken back, and does not wait for it any more.
    exchange(&mut b, &mut m);
    assert_eq!(seen(&b, true), (Money::Returned, None));
    let chat = |who: &Messaging| who.conversations()[0].messages.clone();
    let told = |m: &&iris_market_core::messaging::Message| m.text == "Took the money back.";
    assert_eq!(chat(&b).iter().filter(told).count(), 2, "the payment, too");
}

/// A seller collects on one device. The code that the others still show holds nothing any more, unless there are two.
#[test]
fn a_payment_collected_on_another_device_is_not_offered_again() {
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let id = b.request_order(&listing(&mk), 1, "").unwrap();
    exchange(&mut b, &mut m);
    let due =
        |status: &str| json!({"payment":{"mint":mint,"amount":"8","unit":"sat","status":status}});
    m.update_order(&id, json!({"status":"accepted"})).unwrap();
    m.update_order(&id, due("requested")).unwrap();
    exchange(&mut b, &mut m);
    b.send_order_payment_token(&id, &named_token(8, mint, "first"))
        .unwrap();
    exchange(&mut b, &mut m);
    let shown = |who: &Messaging| -> Vec<String> {
        let threads = who.conversations();
        let all = threads.iter().flat_map(|thread| &thread.messages);
        all.filter_map(|message| Some(message.cashu.as_ref()?.status.clone()))
            .collect()
    };
    assert_eq!(shown(&m), ["unverified"]);
    // This device never collected it. The word that it came is all it has, as from the other device.
    m.update_order(&id, due("received")).unwrap();
    assert_eq!(shown(&m), ["received"]);
    exchange(&mut b, &mut m);
    assert_eq!(shown(&b), ["gone"], "the buyer reads that it was collected");
    b.send_order_payment_token(&id, &named_token(8, mint, "second"))
        .or_else(|_| {
            let about = iris_market_core::conversation_context::MessageContext {
                thread_id: id.split_once(':').unwrap().1.into(),
                order_id: Some(id.clone()),
                listing: None,
            };
            let code = named_token(8, mint, "second");
            b.send_with_context(&mk.public_key().to_hex(), &code, Some(about))
        })
        .unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(
        shown(&m),
        ["unverified", "unverified"],
        "one of them is still there"
    );
}

/// Two devices of a seller each sent the money back, and each took it back again before it heard of the other. Then it
/// is still owed, and everybody can see that.
#[test]
fn money_that_was_taken_back_twice_is_still_owed() {
    use iris_market_core::{
        conversation_context::MessageContext,
        messaging::MoneyFound,
        order_next_step::{Money, direct_money, twice},
    };
    let (bd, md) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let (bk, mk) = (Keys::generate(), Keys::generate());
    let mut b = Messaging::open(bd.path(), bk.clone()).unwrap();
    let mut m = Messaging::open(md.path(), mk.clone()).unwrap();
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let mint = "https://testnut.cashu.space";
    let id = b.request_order(&listing(&mk), 1, "").unwrap();
    exchange(&mut b, &mut m);
    let due =
        |status: &str| json!({"payment":{"mint":mint,"amount":"8","unit":"sat","status":status}});
    m.update_order(&id, json!({"status":"accepted"})).unwrap();
    m.update_order(&id, due("requested")).unwrap();
    m.update_order(&id, due("received")).unwrap();
    m.update_order(&id, json!({"status":"cancelled"})).unwrap();
    exchange(&mut b, &mut m);
    let refunds = ["here", "there"].map(|secret| named_token(8, mint, secret));
    for code in &refunds {
        let about = MessageContext {
            thread_id: id.split_once(':').unwrap().1.into(),
            order_id: Some(id.clone()),
            listing: None,
        };
        m.send_with_context(&bk.public_key().to_hex(), code, Some(about))
            .unwrap();
    }
    exchange(&mut b, &mut m);
    let seen = |who: &Messaging, buyer: bool| {
        let orders = who.orders();
        let view = orders.iter().find(|o| o.order.id == id).unwrap();
        let messages = &who.conversations()[0].messages;
        let money = direct_money(&view.order, buyer, messages).map(|direct| direct.money);
        (money, twice(&view.order, buyer, messages).is_some())
    };
    let ids = m.conversations()[0].messages.clone();
    let ids = refunds.each_ref().map(|code| {
        let sent = |m: &&iris_market_core::messaging::Message| {
            m.cashu.as_ref().is_some_and(|paid| paid.token == *code)
        };
        ids.iter().find(sent).unwrap().id.clone()
    });
    // The other device's word comes here after the mint said that the code was used.
    m.found_money(&refunds[0], MoneyFound::Gone, None, None)
        .unwrap();
    assert_eq!(seen(&m, false), (Some(Money::Returning), true));
    m.found_money(&refunds[1], MoneyFound::Kept, Some(8), None)
        .unwrap();
    assert_eq!(seen(&m, false), (Some(Money::Returned), false));
    m.update_order(&id, json!({"tookBack":[ids[0]]})).unwrap();
    assert_eq!(seen(&m, false), (None, false));
    // The buyer finds both codes used, before or after they hear why.
    b.found_money(&refunds[0], MoneyFound::Gone, None, None)
        .unwrap();
    b.found_money(&refunds[1], MoneyFound::Gone, None, None)
        .unwrap();
    assert_eq!(seen(&b, true), (Some(Money::ReturnedElsewhere), false));
    exchange(&mut b, &mut m);
    assert_eq!(seen(&b, true), (None, false));
    // Somebody can only say this about their own messages.
    b.update_order(&id, json!({"tookBack":[ids[0]]})).unwrap();
    let order = &b.orders()[0].order;
    assert_eq!(order.took_back.buyer, ids[..1]);
    assert_eq!(order.took_back.seller.len(), 2);
    assert!(b.update_order(&id, json!({"tookBack":["short"]})).is_err());
    assert!(b.update_order(&id, json!({"tookBack":[]})).is_err());
}

#[test]
fn a_code_that_somebody_else_got_before_pays_no_other_seller() {
    use iris_market_core::{
        messaging::MoneyFound,
        order_next_step::{Money, direct_money},
    };
    let dirs = [0, 1, 2].map(|_| TempDir::new().unwrap());
    let keys = [0, 1, 2].map(|_| Keys::generate());
    let mut b = Messaging::open(dirs[0].path(), keys[0].clone()).unwrap();
    let mint = "https://testnut.cashu.space";
    let token = named_token(1024, mint, "somebody has it already");
    let mut ids = Vec::new();
    for (dir, seller) in dirs.iter().zip(&keys).skip(1) {
        let mut m = Messaging::open(dir.path(), seller.clone()).unwrap();
        b.accept_invite(&m.invite().unwrap()).unwrap();
        exchange(&mut b, &mut m);
        let id = b.request_order(&listing(seller), 1, "").unwrap();
        exchange(&mut b, &mut m);
        m.update_order(&id, json!({"status":"accepted"})).unwrap();
        let due = json!({"mint":mint,"amount":"1024","unit":"sat","status":"requested"});
        m.update_order(&id, json!({"payment":due})).unwrap();
        exchange(&mut b, &mut m);
        b.send_order_payment_token(&id, &token).unwrap();
        b.found_money(&token, MoneyFound::Gone, None, None).unwrap();
        ids.push(id);
    }
    let money = |id: &String| {
        let orders = b.orders();
        let order = &orders.iter().find(|o| o.order.id == *id).unwrap().order;
        let threads = b.conversations();
        let thread = threads.iter().find(|t| t.id == order.seller).unwrap();
        let sent = thread.messages.iter().rev().find_map(|m| m.cashu.as_ref());
        let found = direct_money(order, true, &thread.messages).map(|direct| direct.money);
        (found, sent.unwrap().status.clone())
    };
    assert_eq!(money(&ids[0]), (Some(Money::Taken), "gone".into()));
    assert_eq!(money(&ids[1]), (None, "again".into()));
}

/// Somebody else can use a payment code before the seller collects it. The buyer never reads that it is paid, and
/// pays again once the seller asks.
#[test]
fn money_that_never_reached_the_seller_can_be_asked_for_again() {
    use iris_market_core::{
        messaging::MoneyFound,
        order_next_step::{Money, direct_money},
    };
    let dirs = [0, 1].map(|_| TempDir::new().unwrap());
    let keys = [0, 1].map(|_| Keys::generate());
    let mut b = Messaging::open(dirs[0].path(), keys[0].clone()).unwrap();
    let mut m = Messaging::open(dirs[1].path(), keys[1].clone()).unwrap();
    let mint = "https://testnut.cashu.space";
    let (first, second) = (
        named_token(1024, mint, "somebody else has it"),
        named_token(1024, mint, "the seller gets this one"),
    );
    b.accept_invite(&m.invite().unwrap()).unwrap();
    exchange(&mut b, &mut m);
    let id = b.request_order(&listing(&keys[1]), 1, "").unwrap();
    exchange(&mut b, &mut m);
    m.update_order(&id, json!({"status":"accepted"})).unwrap();
    let due = |status: &str| json!({"payment":{"mint":mint,"amount":"1024","unit":"sat","status":status}});
    m.update_order(&id, due("requested")).unwrap();
    exchange(&mut b, &mut m);
    b.send_order_payment_token(&id, &first).unwrap();
    exchange(&mut b, &mut m);
    let money = |who: &Messaging, buyer: bool| {
        let orders = who.orders();
        let order = &orders.iter().find(|o| o.order.id == id).unwrap().order;
        let threads = who.conversations();
        let other = if buyer { &order.seller } else { &order.buyer };
        let thread = threads.iter().find(|t| t.id == *other).unwrap();
        direct_money(order, buyer, &thread.messages).map(|direct| direct.money)
    };
    let missing = |who: &Messaging| {
        let orders = who.orders();
        let order = &orders.iter().find(|o| o.order.id == id).unwrap().order;
        order.payment.clone().unwrap().missing
    };
    assert_eq!(b.uncollected(&id), std::slice::from_ref(&first));
    assert_eq!(m.uncollected(&id), std::slice::from_ref(&first));
    m.found_money(&first, MoneyFound::Gone, None, None).unwrap();
    assert_eq!(money(&m, false), Some(Money::Gone));
    // The buyer needs not have noticed yet that the code was used.
    assert_eq!(money(&b, true), Some(Money::Sent));
    m.update_order(&id, due("requested")).unwrap();
    exchange(&mut b, &mut m);
    let sent = b.conversations()[0]
        .messages
        .iter()
        .find(|m| m.cashu.is_some())
        .unwrap()
        .id
        .clone();
    assert_eq!(missing(&b), std::slice::from_ref(&sent));
    assert_eq!(money(&m, false), None, "now it waits for the buyer");
    assert_eq!(money(&b, true), Some(Money::Again));
    b.found_money(&first, MoneyFound::Gone, None, None).unwrap();
    assert_eq!(money(&b, true), Some(Money::Again));
    let asked = |text: &str| b.conversations()[0].messages.iter().any(|m| m.text == text);
    assert!(asked("Payment requested.") && asked("Asked to pay again."));
    b.send_order_payment_token(&id, &second).unwrap();
    exchange(&mut b, &mut m);
    assert_eq!(money(&b, true), Some(Money::Sent));
    assert_eq!(m.uncollected(&id), std::slice::from_ref(&second));
    // Another amount still names what never came.
    m.update_order(&id, due("requested")).unwrap();
    assert_eq!(missing(&m), [sent]);
    m.found_money(&second, MoneyFound::Kept, Some(1000), Some(&id))
        .unwrap();
    m.update_order(&id, due("received")).unwrap();
    exchange(&mut b, &mut m);
    assert!(missing(&b).is_empty());
    // A stranger's list of messages is not taken in.
    let mut odd = due("requested");
    odd["payment"]["missing"] = json!(["not a message"]);
    assert!(m.update_order(&id, odd).is_err());
}
