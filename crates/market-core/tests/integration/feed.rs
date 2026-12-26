//! Home over a real loopback relay: "Refresh" really asks again.
use futures_util::{SinkExt, StreamExt};
use iris_market_core::{Market, listing, model::Settings, store::Store};
use nostr::{Event, Filter, JsonUtil, Keys, filter::MatchEventOptions};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

fn offer(seller: &Keys, title: &str) -> Event {
    let draft = serde_json::from_value(json!({
        "title": title, "description": "Works well", "side": "offer", "price": "120",
        "currency": "EUR", "location": "Helsinki", "category": "Photography"
    }))
    .unwrap();
    listing::build(seller, &draft, title, listing::now(), false).unwrap()
}

/// Answers questions from `stored`, but never pushes anything by itself:
/// like a live subscription that was lost without anybody noticing.
async fn silent_relay(
    listener: TcpListener,
    stored: Arc<Mutex<Vec<Event>>>,
    asked: Arc<Mutex<Vec<Value>>>,
) {
    while let Ok((stream, _)) = listener.accept().await {
        let (stored, asked) = (stored.clone(), asked.clone());
        tokio::spawn(async move {
            let Ok(mut socket) = accept_async(stream).await else {
                return;
            };
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let frame: Value = serde_json::from_str(&text).unwrap();
                let mut replies = Vec::new();
                if frame[0] == "REQ" {
                    for filter in &frame.as_array().unwrap()[2..] {
                        asked.lock().unwrap().push(filter.clone());
                        let filter = Filter::from_json(filter.to_string()).unwrap();
                        for event in stored.lock().unwrap().iter() {
                            if filter.match_event(event, MatchEventOptions::default()) {
                                replies.push(json!(["EVENT", frame[1], event]));
                            }
                        }
                    }
                    replies.push(json!(["EOSE", frame[1]]));
                } else if frame[0] == "EVENT" {
                    replies.push(json!(["OK", frame[1]["id"], true, ""]));
                }
                for reply in replies {
                    let _ = socket.send(Message::Text(reply.to_string().into())).await;
                }
            }
        });
    }
}

#[test]
fn refresh_asks_again_and_puts_the_list_in_a_new_order() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
    let relay = format!("ws://{}", listener.local_addr().unwrap());
    let seller = Keys::generate();
    let stored = Arc::new(Mutex::new(vec![offer(&seller, "First lamp")]));
    let asked = Arc::new(Mutex::new(Vec::new()));
    runtime.spawn(silent_relay(listener, stored.clone(), asked.clone()));

    let dir = tempfile::tempdir().unwrap();
    Store::open(&dir.path().join("market.sqlite"))
        .unwrap()
        .save_settings(&Settings {
            relays: vec![relay],
            ..Default::default()
        })
        .unwrap();
    let app = Market::open(dir.path(), &iris_market_core::generate_secret_key(), false).unwrap();
    app.command(r#"{"type":"set_filter","query":"","side":"offer","network_only":false}"#)
        .unwrap();
    let view = || serde_json::from_str::<Value>(&app.snapshot().unwrap()).unwrap();
    let wait_for = |title: &str| {
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let view = view();
            if view["status"] == "Connected"
                && view["listings"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["title"] == title)
            {
                return view;
            }
            assert!(Instant::now() < deadline, "{title} never reached Home");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let before = wait_for("First lamp")["feed_order"].as_u64().unwrap();
    // Sellers with a slow clock, or whose post waited for a connection, still come in live.
    let now = listing::now();
    assert!(asked.lock().unwrap().iter().any(|filter| {
        filter["kinds"] == json!([30402])
            && filter["since"]
                .as_u64()
                .is_some_and(|since| (now - 700..=now - 590).contains(&since))
    }));

    stored.lock().unwrap().push(offer(&seller, "Second lamp"));
    let refreshing: Value =
        serde_json::from_str(&app.command(r#"{"type":"refresh"}"#).unwrap()).unwrap();
    assert!(
        refreshing["feed_order"].as_u64().unwrap() > before,
        "what is already here is put in order at once"
    );
    let after = wait_for("Second lamp")["feed_order"].as_u64().unwrap();
    assert_eq!(after, before + 2, "and again when the answer brings more");
    app.shutdown();
    runtime.shutdown_background();
}
