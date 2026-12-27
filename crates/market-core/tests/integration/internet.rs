//! Two independent app profiles communicate through a real WebSocket Nostr relay.
use crate::support;
use futures_util::{SinkExt, StreamExt};
use iris_market_core::{
    Market,
    model::{Draft, Settings},
    store::Store,
};
use nostr::{Event, Filter, JsonUtil, Keys};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::broadcast};
use tokio_tungstenite::{accept_async, tungstenite::Message};

fn wait_until(mut predicate: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(25);
    while Instant::now() < end {
        if predicate() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("Timed out waiting for relay exchange");
}
fn snapshot(app: &Market) -> Value {
    serde_json::from_str(&app.snapshot().unwrap()).unwrap()
}

#[test]
fn two_profiles_publish_discover_and_exchange_private_enquiries_over_internet_transport() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let relay = format!("ws://{}", listener.local_addr().unwrap());
    let events: Arc<Mutex<Vec<Event>>> = Arc::new(Mutex::new(vec![]));
    let wire: Arc<Mutex<Vec<(usize, Value)>>> = Arc::new(Mutex::new(vec![]));
    let (broadcast, _) = broadcast::channel::<Event>(1000);
    let pool = events.clone();
    let log = wire.clone();
    let server=runtime.spawn(async move{
        let mut next=0;
        while let Ok((stream,_))=listener.accept().await{
            let id=next;next+=1;let pool=pool.clone();let log=log.clone();let tx=broadcast.clone();let mut rx=tx.subscribe();
            tokio::spawn(async move{
                let Ok(ws)=accept_async(stream).await else{return;};let (mut send,mut receive)=ws.split();
                let mut subscriptions:HashMap<String,Vec<Filter>>=HashMap::new();
                loop{tokio::select!{
                    incoming=receive.next()=>{
                        let text=match incoming{Some(Ok(Message::Text(text)))=>text,Some(Ok(Message::Ping(data)))=>{let _=send.send(Message::Pong(data)).await;continue;},Some(Ok(Message::Pong(_)))=>continue,Some(Ok(Message::Close(_)))|None|Some(Err(_))=>break,_=>continue};
                        let Ok(value)=serde_json::from_str::<Value>(&text) else{continue;};log.lock().unwrap().push((id,value.clone()));
                        match value[0].as_str(){
                            Some("REQ")=>{
                                let sub=value[1].as_str().unwrap().to_string();
                                let filters:Vec<Filter>=value.as_array().unwrap()[2..].iter().map(|v|serde_json::from_value(v.clone()).unwrap()).collect();
                                let stored=pool.lock().unwrap().clone();
                                for event in stored{if filters.iter().any(|f|f.match_event(&event,Default::default())){let _=send.send(Message::Text(json!(["EVENT",sub,event]).to_string().into())).await;}}
                                let _=send.send(Message::Text(json!(["EOSE",sub]).to_string().into())).await;subscriptions.insert(sub,filters);
                            },
                            Some("EVENT")=>{
                                let event=Event::from_json(value[1].to_string()).unwrap();event.verify().unwrap();
                                {let mut store=pool.lock().unwrap();if !store.iter().any(|e|e.id==event.id){store.push(event.clone());}}
                                let _=send.send(Message::Text(json!(["OK",event.id.to_hex(),true,""]).to_string().into())).await;
                                let _=tx.send(event);
                            },
                            Some("CLOSE")=>{subscriptions.remove(value[1].as_str().unwrap());},
                            _=>{}
                        }
                    },
                    event=rx.recv()=>{if let Ok(event)=event{for (sub,filters) in &subscriptions{if filters.iter().any(|f|f.match_event(&event,Default::default()))&& send.send(Message::Text(json!(["EVENT",sub,event]).to_string().into())).await.is_err(){return;}}}}
                }}
            });
        }
    });
    let a_dir = tempfile::tempdir().unwrap();
    let b_dir = tempfile::tempdir().unwrap();
    for dir in [&a_dir, &b_dir] {
        Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&Settings {
                relays: vec![relay.clone()],
                ..Default::default()
            })
            .unwrap();
    }
    let alice_keys = Keys::generate();
    let bob_keys = Keys::generate();
    support::cache_follows(b_dir.path(), &bob_keys, &[alice_keys.public_key()]);
    let alice = Market::open(
        a_dir.path(),
        &alice_keys.secret_key().to_secret_hex(),
        false,
    )
    .unwrap();
    let bob = Market::open(b_dir.path(), &bob_keys.secret_key().to_secret_hex(), false).unwrap();
    let d = Draft {
        coordinates: None,
        title: "A real signed listing".into(),
        description: "Relay integration fixture".into(),
        side: "offer".into(),
        price: "20".into(),
        currency: "EUR".into(),
        delivery_cost: String::new(),
        location: "Test neighbourhood".into(),
        category: "Other".into(),
        tags: Vec::new(),
        escrow: None,
        service_areas: None,
        image_url: None,
        photos: Vec::new(),
        expires_at: None,
    };
    alice
        .command(&json!({"type":"publish","draft":d}).to_string())
        .unwrap();
    wait_until(|| {
        snapshot(&bob)["listings"]
            .as_array()
            .is_some_and(|l| l.len() == 1)
    });
    wait_until(|| snapshot(&alice)["listings"][0]["delivery"] == "published");
    let listing = snapshot(&bob)["listings"][0].clone();
    wait_until(|| {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.kind.as_u16() == 30078)
    });
    bob.command(
        &json!({"type":"contact","author":listing["author"],"listing_id":listing["id"]})
            .to_string(),
    )
    .unwrap();
    wait_until(|| {
        !snapshot(&alice)["conversations"]
            .as_array()
            .unwrap()
            .is_empty()
    });
    let peer = snapshot(&bob)["conversations"][0]["id"].clone();
    bob.command(
        &json!({"type":"send_message","peer_id":peer,"text":"Is this still available?"})
            .to_string(),
    )
    .unwrap();
    wait_until(|| {
        snapshot(&alice)["conversations"][0]["messages"]
            .as_array()
            .is_some_and(|m| m.iter().any(|v| v["text"] == "Is this still available?"))
    });
    let origin = snapshot(&bob)["public_key"].clone();
    alice
        .command(
            &json!({"type":"set_friend_post_policy","policy":{
                "allowed_senders":[origin],"sides":["request"]
            }})
            .to_string(),
        )
        .unwrap();
    bob.command(
        &json!({"type":"request_friend_post","helper":peer,"request":{"draft":{
            "title":"Wanted: a longtail bike","description":"For the school run","side":"request"
        }}})
        .to_string(),
    )
    .unwrap();
    wait_until(|| {
        !alice.friend_posts().unwrap()["requests"]
            .as_array()
            .unwrap()
            .is_empty()
    });
    assert!(
        !wire
            .lock()
            .unwrap()
            .iter()
            .any(|(_, v)| v.to_string().contains("longtail bike"))
    );
    let id = alice.friend_posts().unwrap()["requests"][0]["id"].clone();
    alice
        .command(&json!({"type":"accept_friend_post","id":id}).to_string())
        .unwrap();
    wait_until(|| {
        snapshot(&bob)["listings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|listing| {
                listing["title"] == "Wanted: a longtail bike"
                    && listing["side"] == "request"
                    && listing["author"] == peer
                    && listing["description"] == "Posted for a friend.\n\nFor the school run"
            })
    });
    let records = wire.lock().unwrap().clone();
    // A private send-only connection never carries subscriptions (nor public listing traffic).
    for (connection, value) in &records {
        if value[0] == "EVENT"
            && value[1]["kind"]
                .as_u64()
                .is_some_and(|k| k == 1060 || k == 1059)
        {
            assert!(
                !records
                    .iter()
                    .any(|(id, v)| id == connection && v[0] == "REQ")
            );
        }
        assert!(!value.to_string().contains("Is this still available?"));
    }
    alice.shutdown();
    bob.shutdown();
    server.abort();
    runtime.shutdown_background();
}

#[test]
fn buying_backfills_typed_requests_beyond_latest_three_hundred() {
    use iris_market_core::listing;
    use nostr::{EventBuilder, Keys, Timestamp};
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let relay = format!("ws://{}", listener.local_addr().unwrap());
    let seller = Keys::generate();
    let now = listing::now();
    let mut draft:Draft=serde_json::from_value(json!({"title":"Older request","description":"A signed public fixture","side":"request","currency":"EUR"})).unwrap();
    let indexed = listing::build(&seller, &draft, "wanted-property", now - 400, false).unwrap();
    assert!(
        indexed
            .tags
            .iter()
            .any(|tag| tag.as_slice() == ["k", "buy"])
    );
    let property = EventBuilder::new(indexed.kind, indexed.content.clone())
        .tags(
            indexed
                .tags
                .iter()
                .filter(|tag| tag.as_slice()[0] != "k")
                .cloned()
                .chain([nostr::Tag::parse(["type", "want_buy"]).unwrap()]),
        )
        .custom_created_at(Timestamp::from(now - 400))
        .sign_with_keys(&seller)
        .unwrap();
    draft.side = "offer".into();
    draft.title = "Newer offer".into();
    let mut events = vec![property];
    for n in 0..15 {
        events.push(
            listing::build(&seller, &draft, &format!("offer-{n}"), now - 15 + n, false).unwrap(),
        );
    }
    // The provider's service is older than the normal browse window.
    let provider = Keys::generate();
    let service:Draft=serde_json::from_value(json!({"title":"Escrow services","description":"Public service","side":"offer","tags":["escrow-provider"]})).unwrap();
    events.push(listing::build(&provider, &service, "escrow-service", now - 600, false).unwrap());
    events.push(
        EventBuilder::new(nostr::Kind::Metadata, r#"{"name":"Rowan"}"#)
            .sign_with_keys(&provider)
            .unwrap(),
    );
    events.sort_by_key(|event| std::cmp::Reverse(event.created_at));
    let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let log = frames.clone();
    let server = runtime.spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let events = events.clone();
            let log = log.clone();
            tokio::spawn(async move {
                let Ok(mut socket) = accept_async(stream).await else {
                    return;
                };
                while let Some(Ok(message)) = socket.next().await {
                    if let Message::Ping(bytes) = message {
                        let _ = socket.send(Message::Pong(bytes)).await;
                        continue;
                    }
                    let Message::Text(text) = message else {
                        continue;
                    };
                    let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    log.lock().unwrap().push(frame.clone());
                    if frame[0] == "REQ" {
                        let sub = frame[1].as_str().unwrap();
                        for raw in &frame.as_array().unwrap()[2..] {
                            let filter: Filter = serde_json::from_value(raw.clone()).unwrap();
                            let limit = raw["limit"].as_u64().unwrap_or(300) as usize;
                            for event in events
                                .iter()
                                .filter(|event| filter.match_event(event, Default::default()))
                                .take(limit)
                            {
                                if socket
                                    .send(Message::Text(
                                        json!(["EVENT", sub, event]).to_string().into(),
                                    ))
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                            }
                        }
                        if socket
                            .send(Message::Text(json!(["EOSE", sub]).to_string().into()))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                }
            });
        }
    });
    let dir = tempfile::tempdir().unwrap();
    Store::open(&dir.path().join("market.sqlite"))
        .unwrap()
        .save_settings(&Settings {
            relays: vec![relay],
            ..Default::default()
        })
        .unwrap();
    let viewer = Keys::generate();
    support::cache_follows(dir.path(), &viewer, &[seller.public_key()]);
    let app = Market::open_with_browse_limit_for_test(
        dir.path(),
        &viewer.secret_key().to_secret_hex(),
        12,
    )
    .unwrap();
    wait_until(|| {
        snapshot(&app)["listings"]
            .as_array()
            .is_some_and(|items| items.len() == 12)
    });
    assert!(
        !snapshot(&app)["listings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|listing| listing["side"] == "request")
    );
    app.command(r#"{"type":"set_filter","query":"","side":"request"}"#)
        .unwrap();
    wait_until(|| {
        snapshot(&app)["listings"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|listing| listing["title"] == "Older request")
        })
    });
    let lookup = r#"{"type":"discover_escrow_providers"}"#;
    assert!(
        app.command(lookup)
            .unwrap_err()
            .to_string()
            .contains("Enable escrow")
    );
    let mut settings = snapshot(&app)["settings"].clone();
    settings["escrow_ui"] = json!(true);
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(lookup).unwrap();
    let local: Value = serde_json::from_str(
        &app.trade_listing(&format!("{}:offer-14", seller.public_key()), false)
            .unwrap(),
    )
    .unwrap();
    assert!(
        local["escrow_candidates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == provider.public_key().to_hex()
                && p["advertised"] == true
                && p["name"] == "Rowan")
    );
    let frames = frames.lock().unwrap();
    let filters: Vec<_> = frames
        .iter()
        .filter(|frame| frame[0] == "REQ")
        .flat_map(|frame| frame.as_array().unwrap()[2..].iter())
        .filter(|filter| filter["kinds"] == json!([30402]))
        .collect();
    let directory = filters
        .iter()
        .find(|f| f["#t"] == json!(["escrow-provider"]))
        .expect("public service lookup");
    assert!(
        directory.get("authors").is_none()
            && directory.get("#p").is_none()
            && directory.get("search").is_none()
    );
    assert!(filters.iter().any(|filter| filter["#k"] == json!(["buy"])));
    assert!(filters.iter().any(|filter| filter.get("until").is_some()));
    assert!(
        filters.len() <= 7,
        "one subscription, one latest query and at most five Buying reads"
    );
    app.shutdown();
    server.abort();
}
