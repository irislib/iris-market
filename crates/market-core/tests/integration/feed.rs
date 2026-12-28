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

fn offer(seller: &Keys, title: &str, at: u64) -> Event {
    let draft = serde_json::from_value(json!({
        "title": title, "description": "Works well", "side": "offer", "price": "120",
        "currency": "EUR", "location": "Helsinki", "category": "Photography"
    }))
    .unwrap();
    listing::build(seller, &draft, title, at, false).unwrap()
}

/// How a server answers what it is asked.
#[derive(Clone, Copy, PartialEq)]
enum Answers {
    AtOnce,
    /// Sends what it has, but never says that this was all.
    WithoutEnd,
    /// Is hard to reach at first.
    After(Duration),
    Never,
}

/// Answers questions from `stored`, but never pushes anything by itself:
/// like a live subscription that was lost without anybody noticing.
async fn silent_relay(
    listener: TcpListener,
    stored: Arc<Mutex<Vec<Event>>>,
    asked: Arc<Mutex<Vec<Value>>>,
    answers: Answers,
) {
    while let Ok((stream, _)) = listener.accept().await {
        let (stored, asked) = (stored.clone(), asked.clone());
        tokio::spawn(async move {
            if let Answers::After(time) = answers {
                tokio::time::sleep(time).await;
            }
            let Ok(mut socket) = accept_async(stream).await else {
                return;
            };
            while let Some(Ok(message)) = socket.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let frame: Value = serde_json::from_str(&text).unwrap();
                let mut replies = Vec::new();
                if frame[0] == "REQ" && answers != Answers::Never {
                    for filter in &frame.as_array().unwrap()[2..] {
                        asked.lock().unwrap().push(filter.clone());
                        let filter = Filter::from_json(filter.to_string()).unwrap();
                        for event in stored.lock().unwrap().iter() {
                            if filter.match_event(event, MatchEventOptions::default()) {
                                replies.push(json!(["EVENT", frame[1], event]));
                            }
                        }
                    }
                    if answers != Answers::WithoutEnd {
                        replies.push(json!(["EOSE", frame[1]]));
                    }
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

fn open(dir: &std::path::Path, relays: Vec<String>) -> Market {
    Store::open(&dir.join("market.sqlite"))
        .unwrap()
        .save_settings(&Settings {
            relays,
            ..Default::default()
        })
        .unwrap();
    let app = Market::open(dir, &iris_market_core::generate_secret_key(), false).unwrap();
    app.command(r#"{"type":"set_filter","query":"","side":"offer","network_only":false}"#)
        .unwrap();
    app
}

/// Opens a new profile on servers that each hold one listing, named after its place in `servers`.
/// Says when each listing showed, and when the list counted as loaded.
fn first_open(servers: &[Answers], watch: Duration) -> (Vec<Option<Duration>>, Option<Duration>) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let relays = servers
        .iter()
        .enumerate()
        .map(|(place, answers)| {
            let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
            let relay = format!("ws://{}", listener.local_addr().unwrap());
            // Too old for the live subscription, which only covers the last minutes.
            let yesterday = listing::now() - 24 * 60 * 60;
            let stored = vec![offer(&Keys::generate(), &place.to_string(), yesterday)];
            runtime.spawn(silent_relay(
                listener,
                Arc::new(Mutex::new(stored)),
                Arc::default(),
                *answers,
            ));
            relay
        })
        .collect();
    let dir = tempfile::tempdir().unwrap();
    let app = open(dir.path(), relays);
    let started = Instant::now();
    let (mut shown, mut loaded) = (vec![None; servers.len()], None);
    while started.elapsed() < watch && (loaded.is_none() || shown.contains(&None)) {
        let view: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
        for listing in view["listings"].as_array().unwrap() {
            let place: usize = listing["title"].as_str().unwrap().parse().unwrap();
            shown[place].get_or_insert(started.elapsed());
        }
        if view["status"] == "Connected" {
            loaded.get_or_insert(started.elapsed());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    app.shutdown();
    runtime.shutdown_background();
    (shown, loaded)
}

#[test]
fn a_silent_server_holds_up_no_listing_of_the_others() {
    let (shown, loaded) = first_open(
        &[Answers::AtOnce, Answers::WithoutEnd, Answers::Never],
        Duration::from_secs(3),
    );
    assert!(shown[0].is_some(), "{shown:?}");
    assert!(shown[1].is_some(), "shown while it arrives: {shown:?}");
    assert_eq!(shown[2], None);
    assert_eq!(loaded, None, "most servers still have something to say");
}

#[test]
fn most_servers_are_enough_and_a_late_one_still_adds_its_listings() {
    let late = Duration::from_millis(3500);
    let (shown, loaded) = first_open(
        &[Answers::AtOnce, Answers::AtOnce, Answers::After(late)],
        Duration::from_secs(8),
    );
    let loaded = loaded.expect("two of three servers are enough");
    assert!(loaded < late, "{loaded:?}");
    assert!(shown[2].is_some_and(|at| at > loaded), "{shown:?}");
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
    let stored = Arc::new(Mutex::new(vec![offer(
        &seller,
        "First lamp",
        listing::now(),
    )]));
    let asked = Arc::new(Mutex::new(Vec::new()));
    runtime.spawn(silent_relay(
        listener,
        stored.clone(),
        asked.clone(),
        Answers::AtOnce,
    ));

    let dir = tempfile::tempdir().unwrap();
    let app = open(dir.path(), vec![relay]);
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

    stored
        .lock()
        .unwrap()
        .push(offer(&seller, "Second lamp", listing::now()));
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
