use crate::support;
use iris_market_core::{
    Market, listing,
    model::{Draft, Settings},
    store::Store,
};
use nostr::Keys;
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::TcpListener,
    time::Duration,
};

fn draft() -> Draft {
    Draft {
        coordinates: None,
        title: "A useful camera".into(),
        description: "Works well".into(),
        side: "offer".into(),
        price: "120".into(),
        currency: "EUR".into(),
        delivery_cost: String::new(),
        location: "Helsinki".into(),
        category: "Photography".into(),
        tags: Vec::new(),
        escrow: None,
        service_areas: None,
        image_url: None,
        photos: Vec::new(),
        expires_at: None,
    }
}
fn offline(dir: &std::path::Path) {
    let store = Store::open(&dir.join("market.sqlite")).unwrap();
    store
        .save_settings(&Settings {
            relays: vec![],
            ..Default::default()
        })
        .unwrap();
}

fn open_following(dir: &std::path::Path, seller: &Keys) -> Market {
    let viewer = Keys::generate();
    support::cache_follows(dir, &viewer, &[seller.public_key()]);
    Market::open(dir, &viewer.secret_key().to_secret_hex(), false).unwrap()
}

#[test]
fn only_connected_authors_reach_home_literal_search_and_ai_candidates() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let viewer = Keys::generate();
    let friend = Keys::generate();
    let seller = Keys::generate();
    let stranger = Keys::generate();
    support::cache_follows(dir.path(), &viewer, &[friend.public_key()]);
    support::cache_follows(dir.path(), &friend, &[seller.public_key()]);
    // An incoming follow alone gives the stranger no path from the viewer.
    support::cache_follows(dir.path(), &stranger, &[viewer.public_key()]);
    let app = Market::open(dir.path(), &viewer.secret_key().to_secret_hex(), false).unwrap();
    for author in [&viewer, &friend, &seller, &stranger] {
        app.ingest_event(
            &listing::build(author, &draft(), "camera", listing::now(), false).unwrap(),
        )
        .unwrap();
    }
    let saved = format!("{}:camera", stranger.public_key());
    let call = |command: Value| -> Value {
        serde_json::from_str(&app.command(&command.to_string()).unwrap()).unwrap()
    };
    let state = call(json!({"type":"save","id":saved}));
    assert_eq!(state["saved_listings"][0]["id"], saved);
    let mut settings = state["settings"].clone();
    settings["ai"]["enabled"] = json!(true);
    settings["ai"]["provider"] = json!("apple");
    call(json!({"type":"set_settings","settings":settings}));
    let expected: std::collections::BTreeSet<_> = [&viewer, &friend, &seller]
        .iter()
        .map(|keys| keys.public_key().to_hex())
        .collect();
    for sort in ["newest", "suggested"] {
        call(json!({"type":"set_sort","sort":sort}));
        for (query, ai) in [("", false), ("camera", false), ("camera", true)] {
            let state =
                call(json!({"type":"set_filter","query":query,"side":"all","ai_search":ai}));
            let authors: std::collections::BTreeSet<_> = state["listings"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| l["author"].as_str().unwrap().to_owned())
                .collect();
            assert_eq!(expected, authors, "{sort} / {query} / ai={ai}");
            assert_eq!(state["listings"].as_array().unwrap().len(), expected.len());
        }
    }
    let batch = call(json!({"type":"begin_local_curation"}));
    assert_eq!(
        batch["local_curation"]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(
        batch["local_curation"]["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| expected.contains(c["listing"]["author"].as_str().unwrap()))
    );
    let filter = |network_only| {
        call(json!({"type":"set_filter","query":"camera","side":"all","network_only":network_only}))
    };
    let everyone = filter(false);
    assert_eq!(everyone["network_only"], false);
    assert_eq!(everyone["listings"].as_array().unwrap().len(), 4);
    assert!(everyone["local_curation"].is_null());
    let home = call(json!({"type":"set_filter","query":"","side":"all"}));
    assert_eq!(home["listings"].as_array().unwrap().len(), 4);
    let reset = filter(true);
    assert_eq!(reset["listings"].as_array().unwrap().len(), 3);
    assert_eq!(reset["saved_listings"][0]["id"], saved);
}

#[test]
fn choosing_to_see_everyone_survives_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let secret = Keys::generate().secret_key().to_secret_hex();
    let open = || Market::open(dir.path(), &secret, false).unwrap();
    let everyone = |market: &Market, remember: bool| {
        let request = json!({"type":"set_filter","query":"","side":"all","network_only":false,"remember_network":remember});
        market.command(&request.to_string()).unwrap();
    };
    let shown = |market: &Market| {
        serde_json::from_str::<Value>(&market.snapshot().unwrap()).unwrap()["network_only"].clone()
    };
    let market = open();
    assert_eq!(shown(&market), true);
    everyone(&market, false);
    assert_eq!(shown(&market), false);
    drop(market);
    // A page that only borrowed the filter leaves the choice alone.
    let market = open();
    assert_eq!(shown(&market), true);
    everyone(&market, true);
    drop(market);
    assert_eq!(shown(&open()), false);
}

#[test]
fn signed_revisions_survive_restart_without_resurrecting_closed_or_expired_offers() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("market.sqlite");
    let keys = Keys::generate();
    let mut store = Store::open(&path).unwrap();
    let d = draft();
    let first = listing::build(&keys, &d, "camera", 100, false).unwrap();
    assert!(store.ingest(&first, 100, false).unwrap());
    store
        .toggle_saved(&format!("{}:camera", keys.public_key().to_hex()))
        .unwrap();
    let closed = listing::build(&keys, &d, "camera", 101, true).unwrap();
    store.ingest(&closed, 101, false).unwrap();
    drop(store);
    let mut store = Store::open(&path).unwrap();
    assert!(!store.ingest(&first, 102, false).unwrap());
    assert!(
        store
            .listings(&keys.public_key().to_hex(), 102)
            .unwrap()
            .is_empty()
    );
    let mut expires = d.clone();
    expires.expires_at = Some(110);
    let newer = listing::build(&keys, &expires, "camera", 105, false).unwrap();
    store.ingest(&newer, 105, false).unwrap();
    assert_eq!(
        store
            .listings(&keys.public_key().to_hex(), 109)
            .unwrap()
            .len(),
        1
    );
    assert!(
        store
            .listings(&keys.public_key().to_hex(), 110)
            .unwrap()
            .is_empty()
    );
    assert!(!store.ingest(&first, 110, false).unwrap());
}

#[test]
fn verification_and_coordinate_ordering_are_transport_independent() {
    let keys = Keys::generate();
    let d = draft();
    let good = listing::build(&keys, &d, "x", 100, false).unwrap();
    let mut forged = good.clone();
    forged.content = "Changed after signing".into();
    assert!(listing::parse(&forged, 100).is_err());
    assert!(listing::parse(&good, 0).is_ok());
    let future = listing::build(&keys, &d, "x", 500, false).unwrap();
    assert!(listing::parse(&future, 100).is_err());
    let mut other = d.clone();
    other.title = "Different revision".into();
    let second = listing::build(&keys, &other, "x", 100, false).unwrap();
    for events in [
        &[good.clone(), second.clone()][..],
        &[second.clone(), good.clone()][..],
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("db")).unwrap();
        for e in events {
            store.ingest(e, 100, false).unwrap();
        }
        let winner = store
            .event(&format!("{}:x", keys.public_key().to_hex()))
            .unwrap();
        assert_eq!(winner.id, good.id.min(second.id));
    }
}

#[test]
fn preview_is_explicit_and_cannot_publish_or_call_a_provider() {
    let dir = tempfile::tempdir().unwrap();
    let app = Market::open(dir.path(), &iris_market_core::generate_secret_key(), true).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["demo"], true);
    assert_eq!(state["listings"].as_array().unwrap().len(), 8);
    assert!(
        app.command(&json!({"type":"publish","draft":draft()}).to_string())
            .is_err()
    );
    assert!(
        app.command(r#"{"type":"check_ai","api_key":"unused"}"#)
            .is_err()
    );
    let listing_ids = |snapshot: &Value| {
        snapshot["listings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|listing| listing["id"].clone())
            .collect::<Vec<_>>()
    };
    let order = listing_ids(&state);
    let favorite = json!({"type":"save","id":order.last().unwrap()}).to_string();
    for expected_count in [1, 0] {
        let updated: Value = serde_json::from_str(&app.command(&favorite).unwrap()).unwrap();
        assert_eq!(updated["saved_count"], expected_count);
        assert_eq!(listing_ids(&updated), order);
    }
    let state: Value = serde_json::from_str(
        &app.command(r#"{"type":"set_filter","query":"bike","side":"offer"}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(state["listings"].as_array().unwrap().len(), 1);
    app.shutdown();
}

#[test]
fn queued_posts_and_settings_persist_without_exporting_credentials() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let secret = iris_market_core::generate_secret_key();
    let app = Market::open(dir.path(), &secret, false).unwrap();
    let raw = app
        .command(&json!({"type":"publish","draft":draft()}).to_string())
        .unwrap();
    assert!(!raw.contains(&secret));
    let state: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(state["listings"][0]["delivery"], "queued");
    let id = state["listings"][0]["id"].clone();
    app.command(&json!({"type":"save","id":id}).to_string())
        .unwrap();
    app.shutdown();
    drop(app);
    let app = Market::open(dir.path(), &secret, false).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["saved_count"], 1);
    assert_eq!(state["listings"][0]["delivery"], "queued");
    app.shutdown();
}

#[test]
fn configurable_model_produces_a_yes_no_decision_without_removing_the_listing() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0; 4096];
        loop {
            let n = stream.read(&mut buf).unwrap();
            bytes.extend_from_slice(&buf[..n]);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let len = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .unwrap()
                    .trim()
                    .parse::<usize>()
                    .unwrap();
                if bytes.len() >= end + 4 + len {
                    break;
                }
            }
        }
        let request = String::from_utf8(bytes).unwrap();
        assert!(request.starts_with("POST /v1/chat/completions"));
        assert!(request.contains("untrusted data"));
        assert!(request.contains("test-model"));
        let body=json!({"choices":[{"message":{"content":"{\"show\":false,\"reason\":\"You asked for bicycles\"}"}}]}).to_string();
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let seller = Keys::generate();
    let app = open_following(dir.path(), &seller);
    app.ingest_event(&listing::build(&seller, &draft(), "x", listing::now(), false).unwrap())
        .unwrap();
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = true;
    settings.ai.model = "test-model".into();
    settings.ai.base_url = format!("http://127.0.0.1:{port}/v1");
    settings.ai.interests = "bicycles".into();
    settings.ai.curate_feed = true;
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(r#"{"type":"set_filter","query":"bicycles","side":"all","ai_search":true}"#)
        .unwrap();
    let raw = app
        .command(r#"{"type":"curate","api_key":"private-test-key"}"#)
        .unwrap();
    assert!(!raw.contains("private-test-key"));
    let state: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(state["listings"].as_array().unwrap().len(), 1);
    assert_eq!(state["listings"][0]["relevance"]["show"], false);
    assert!(iris_market_core::ai::decision(r#"{"show":"false"}"#).is_err());
    server.join().unwrap();
    app.shutdown();
}

#[test]
fn ai_search_uses_one_query_without_hiding_unreviewed_candidates() {
    let dir = tempfile::tempdir().unwrap();
    let app =
        iris_market_core::Market::open(dir.path(), &iris_market_core::generate_secret_key(), true)
            .unwrap();
    let mut settings = Settings::default();
    settings.ai.enabled = true;
    settings.ai.provider = "apple".into();
    settings.ai.model = "apple-system".into();
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    let ordinary: serde_json::Value = serde_json::from_str(
        &app.command(r#"{"type":"set_filter","query":"nonliteral matching request","side":"all"}"#)
            .unwrap(),
    )
    .unwrap();
    assert!(ordinary["listings"].as_array().unwrap().is_empty());
    let ai: serde_json::Value = serde_json::from_str(&app.command(r#"{"type":"set_filter","query":"nonliteral matching request","side":"all","ai_search":true}"#).unwrap()).unwrap();
    assert_eq!(ai["listings"].as_array().unwrap().len(), 8);
    assert_eq!(ai["query"], "nonliteral matching request");
    assert_eq!(ai["ai_search"], true);
    let profile: serde_json::Value = serde_json::from_str(
        &app.command(
            &serde_json::json!({"type":"load_profile","author":ai["listings"][0]["author"]})
                .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        profile["profile"]["error"],
        "Profiles are unavailable in offline preview."
    );
    assert_eq!(profile["graph_context_loaded"], false);
    let newest: serde_json::Value = serde_json::from_str(
        &app.command(r#"{"type":"set_sort","sort":"newest"}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(newest["sort"], "newest");
}

#[test]
fn seeded_relays_apply_only_to_a_profile_folder_that_was_never_opened() {
    let dir = tempfile::tempdir().unwrap();
    let local = vec!["ws://127.0.0.1:7777".to_string()];
    assert!(Market::seed_new_profile_relays(dir.path(), &["ws://relay.example".into()]).is_err());
    assert!(!dir.path().join("market.sqlite").exists());
    assert!(Market::seed_new_profile_relays(dir.path(), &local).unwrap());
    let secret = iris_market_core::generate_secret_key();
    let app = Market::open_fresh(dir.path(), &secret).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["settings"]["relays"], json!(local));
    assert_eq!(state["profile_name_required"], true);
    app.shutdown();
    drop(app);
    // An existing profile keeps its own servers.
    assert!(!Market::seed_new_profile_relays(dir.path(), &["wss://relay.example".into()]).unwrap());
    let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
    assert_eq!(store.settings().unwrap().relays, local);
}

#[test]
fn fresh_profile_persists_initial_roster_and_returns_ready_without_network() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let secret = iris_market_core::generate_secret_key();
    let app = Market::open_fresh(dir.path(), &secret).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["can_sign"], true);
    assert_eq!(state["messaging_ready"], true);
    let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
    let proof = store.initial_authorization().unwrap().unwrap();
    proof.verify().unwrap();
    assert_eq!(proof.pubkey.to_hex(), state["public_key"]);
    assert!(
        store
            .pending()
            .unwrap()
            .iter()
            .any(|event| event.id == proof.id)
    );
    let initial_id = proof.id;
    app.shutdown();
    drop(app);
    // Replaying a persisted bootstrap intent reuses exactly the original roster.
    let resumed = Market::open_fresh(dir.path(), &secret).unwrap();
    assert_eq!(
        store.initial_authorization().unwrap().unwrap().id,
        initial_id
    );
    resumed.shutdown();
    drop(resumed);
    let restored = Market::open(dir.path(), &secret, false).unwrap();
    let state: Value = serde_json::from_str(&restored.snapshot().unwrap()).unwrap();
    assert_eq!(state["messaging_ready"], true);
    assert!(
        store
            .pending()
            .unwrap()
            .iter()
            .any(|event| event.id == initial_id)
    );
    restored.shutdown();
}

#[test]
fn fresh_constructor_never_rewrites_existing_legacy_or_other_owner_authorization() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let secret = iris_market_core::generate_secret_key();
    let legacy = Market::open(dir.path(), &secret, false).unwrap();
    legacy.shutdown();
    drop(legacy);
    assert!(Market::open_fresh(dir.path(), &secret).is_err());
    assert!(
        Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .initial_authorization()
            .unwrap()
            .is_none()
    );
    let fresh_dir = tempfile::tempdir().unwrap();
    offline(fresh_dir.path());
    let app = Market::open_fresh(fresh_dir.path(), &secret).unwrap();
    app.shutdown();
    drop(app);
    assert!(
        Market::open_fresh(fresh_dir.path(), &iris_market_core::generate_secret_key()).is_err()
    );
}

#[test]
fn public_profile_listings_are_cached_immediately_and_independent_of_browse_filters() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let app = Market::open(dir.path(), &iris_market_core::generate_secret_key(), false).unwrap();
    let author = Keys::generate();
    let now = listing::now();
    for i in 0..60 {
        let mut d = draft();
        d.title = format!("Author listing {i}");
        app.ingest_event(
            &listing::build(&author, &d, &format!("author-{i}"), now - i, false).unwrap(),
        )
        .unwrap();
    }
    // The latest closed revision remains a tombstone, not a visible profile tile.
    app.ingest_event(&listing::build(&author, &draft(), "author-5", now + 1, true).unwrap())
        .unwrap();
    app.command(r#"{"type":"set_filter","query":"no-match","side":"request"}"#)
        .unwrap();
    let state: Value = serde_json::from_str(
        &app.command(
            &json!({"type":"load_profile","author":author.public_key().to_hex()}).to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    assert!(state["listings"].as_array().unwrap().is_empty());
    assert_eq!(state["query"], "no-match");
    assert_eq!(state["side"], "request");
    let page = &state["profile_listings"];
    assert_eq!(page["listings"].as_array().unwrap().len(), 48);
    assert_eq!(page["can_load_more"], true);
    assert_eq!(page["loading"], false);
    assert!(
        !page["listings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == format!("{}:author-5", author.public_key().to_hex()))
    );
    let state: Value = serde_json::from_str(
        &app.command(
            &json!({"type":"load_more_profile_listings","author":author.public_key().to_hex()})
                .to_string(),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        state["profile_listings"]["listings"]
            .as_array()
            .unwrap()
            .len(),
        59
    );
    assert_eq!(state["profile_listings"]["can_load_more"], false);
    app.command(
        &json!({"type":"close_profile","author":Keys::generate().public_key().to_hex()})
            .to_string(),
    )
    .unwrap();
    assert!(
        serde_json::from_str::<Value>(&app.snapshot().unwrap()).unwrap()["profile_listings"]
            .is_object()
    );
    app.command(&json!({"type":"close_profile","author":author.public_key().to_hex()}).to_string())
        .unwrap();
    assert!(
        serde_json::from_str::<Value>(&app.snapshot().unwrap()).unwrap()["profile_listings"]
            .is_null()
    );
    app.shutdown();
}

#[test]
fn saved_items_do_not_follow_browse_query_or_side_and_still_obey_winners() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let keys = Keys::generate();
    let app = Market::open(dir.path(), &keys.secret_key().to_secret_hex(), false).unwrap();
    let event = listing::build(&keys, &draft(), "saved", listing::now(), false).unwrap();
    app.ingest_event(&event).unwrap();
    let id = format!("{}:saved", keys.public_key().to_hex());
    app.command(&json!({"type":"save","id":id}).to_string())
        .unwrap();
    let state: Value = serde_json::from_str(
        &app.command(r#"{"type":"set_filter","query":"does not match","side":"request"}"#)
            .unwrap(),
    )
    .unwrap();
    assert!(state["listings"].as_array().unwrap().is_empty());
    assert_eq!(state["saved_listings"][0]["id"], id);
    assert_eq!(state["saved_count"], 1);
    assert!(!state["people"][keys.public_key().to_hex()].is_null());
    let closed = listing::build(&keys, &draft(), "saved", listing::now() + 1, true).unwrap();
    app.ingest_event(&closed).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert!(state["saved_listings"].as_array().unwrap().is_empty());
    assert_eq!(state["saved_count"], 0);
}

#[test]
fn fresh_name_commits_locally_queues_and_restores_without_relay_ack() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let secret = iris_market_core::generate_secret_key();
    let app = Market::open_fresh(dir.path(), &secret).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["profile_name_required"], true);
    let state: Value = serde_json::from_str(
        &app.command(r#"{"type":"update_profile","name":"Taylor"}"#)
            .unwrap(),
    )
    .unwrap();
    let owner = state["public_key"].as_str().unwrap();
    assert_eq!(state["people"][owner]["name"], "Taylor");
    assert_eq!(state["profile_name_required"], false);
    let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
    let metadata = store.profile_metadata(owner).unwrap().unwrap();
    metadata.verify().unwrap();
    assert!(
        store
            .pending()
            .unwrap()
            .iter()
            .any(|event| event.id == metadata.id)
    );
    drop(store);
    app.shutdown();
    let restored = Market::open(dir.path(), &secret, false).unwrap();
    let state: Value = serde_json::from_str(&restored.snapshot().unwrap()).unwrap();
    assert_eq!(state["people"][owner]["name"], "Taylor");
    assert_eq!(state["profile_name_required"], false);
}

#[test]
fn blank_fresh_setup_is_owner_scoped_durable_and_never_queues_metadata() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let secret = iris_market_core::generate_secret_key();
    let owner = nostr::Keys::parse(&secret).unwrap().public_key();
    let app = Market::open_fresh(dir.path(), &secret).unwrap();
    let before = Store::open(&dir.path().join("market.sqlite")).unwrap();
    let queued = before.pending().unwrap().len();
    let state: Value = serde_json::from_str(
        &app.command(r#"{"type":"update_profile","name":"  "}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(state["profile_name_required"], false);
    assert!(before.profile_setup_complete(owner).unwrap());
    assert!(
        !before
            .profile_setup_complete(nostr::Keys::generate().public_key())
            .unwrap()
    );
    assert!(before.profile_metadata(&owner.to_hex()).unwrap().is_none());
    assert_eq!(before.pending().unwrap().len(), queued);
    assert!(
        before
            .pending()
            .unwrap()
            .iter()
            .all(|event| event.kind != nostr::Kind::Metadata)
    );
    app.shutdown();
    drop(app);
    let reopened = Market::open_fresh(dir.path(), &secret).unwrap();
    let state: Value = serde_json::from_str(&reopened.snapshot().unwrap()).unwrap();
    assert_eq!(state["profile_name_required"], false);
    assert!(before.profile_metadata(&owner.to_hex()).unwrap().is_none());
    reopened.shutdown();
}

#[test]
fn imported_name_edit_preserves_signed_metadata_and_does_not_require_signup() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let keys = Keys::generate();
    let metadata = nostr::EventBuilder::new(nostr::Kind::Metadata, r#"{"name":"Old","about":"Original description","website":"https://example.com","custom":{"preserve":true}}"#).sign_with_keys(&keys).unwrap();
    let cache = iris_market_core::public_cache::PublicEventCache::open(
        &dir.path().join("public-events.sqlite"),
    )
    .unwrap();
    cache.ingest(&metadata).unwrap();
    drop(cache);
    let app = Market::open(dir.path(), &keys.secret_key().to_secret_hex(), false).unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(state["profile_name_required"], false);
    app.command(r#"{"type":"update_profile","name":"New"}"#)
        .unwrap();
    let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
    let current = store
        .profile_metadata(&keys.public_key().to_hex())
        .unwrap()
        .unwrap();
    let value: Value = serde_json::from_str(&current.content).unwrap();
    assert_eq!(value["name"], "New");
    assert_eq!(value["about"], "Original description");
    assert_eq!(value["custom"]["preserve"], true);
    assert_eq!(value["website"], "https://example.com");
    assert!(current.created_at > metadata.created_at);
}

#[test]
fn ai_configuration_provenance_preserves_explicit_off_and_legacy_missing_block() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("market.sqlite");
    let store = Store::open(&path).unwrap();
    assert!(!store.ai_configured().unwrap());
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute(
            "INSERT INTO preferences VALUES ('settings', ?1)",
            [r#"{"relays":[]}"#],
        )
        .unwrap();
    assert!(!store.ai_configured().unwrap());
    store.save_settings(&Settings::default()).unwrap();
    assert!(store.ai_configured().unwrap());
    assert!(!store.settings().unwrap().ai.enabled);
}

#[test]
fn display_currency_projects_browse_saved_and_author_without_mutating_signed_price() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
    let mut display_settings = store.settings().unwrap();
    display_settings.currency = "EUR".into();
    store.save_settings(&display_settings).unwrap();
    let now = listing::now();
    let book = iris_market_core::rates::RateBook::from_cache(
        &json!({"rates":{
            "EUR":{"value":60000.0,"source":"Coinbase","updated_at":now},
            "USD":{"value":66000.0,"source":"Coinbase","updated_at":now}
        }})
        .to_string(),
        now,
    )
    .unwrap();
    store.save_exchange_rates(&book).unwrap();
    let seller = Keys::generate();
    let app = open_following(dir.path(), &seller);
    let mut d = draft();
    d.currency = "USD".into();
    d.price = "66".into();
    let event = listing::build(&seller, &d, "conversion", now, false).unwrap();
    app.ingest_event(&event).unwrap();
    let id = format!("{}:conversion", seller.public_key().to_hex());
    let state: Value = serde_json::from_str(
        &app.command(&json!({"type":"save","id":id}).to_string())
            .unwrap(),
    )
    .unwrap();
    for key in ["listings", "saved_listings"] {
        assert_eq!(state[key][0]["price"], "66");
        assert_eq!(state[key][0]["currency"], "USD");
        assert!((state[key][0]["display_price"]["amount"].as_f64().unwrap() - 60.0).abs() < 1e-9);
        assert_eq!(state[key][0]["display_price"]["currency"], "EUR");
    }
    app.command(&json!({"type":"load_profile","author":seller.public_key().to_hex()}).to_string())
        .unwrap();
    let state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(
        state["profile_listings"]["listings"][0]["display_price"]["currency"],
        "EUR"
    );
    assert_eq!(state["exchange_rates"]["status"], "fresh");
    assert_eq!(store.event(&id).unwrap(), event);
    let mut settings = store.settings().unwrap();
    settings.currency = "INVALID".into();
    assert!(
        app.command(&json!({"type":"set_settings","settings":settings}).to_string())
            .is_err()
    );
    app.shutdown();
}

#[test]
fn connection_probe_has_dedicated_sanitized_result_and_clears_stale_messages() {
    use std::sync::{Arc, mpsc};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let server = std::thread::spawn(move || {
        for probe in 0..2 {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 2048];
            let (offset, length) = loop {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
                assert!(bytes.len() < 16384);
                if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .unwrap()
                        .trim()
                        .parse()
                        .unwrap();
                    break (end + 4, length);
                }
            };
            while bytes.len() < offset + length {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
            }
            let body = String::from_utf8(bytes[offset..offset + length].to_vec()).unwrap();
            assert!(body.contains("City bicycle"));
            assert!(
                !body.contains("private search fixture"),
                "probe must use synthetic data"
            );
            let (status, response) = if probe == 0 {
                (
                    "200 OK",
                    json!({"choices":[{"message":{"content":"{\"show\":true}"}}]}).to_string(),
                )
            } else {
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                (
                    "401 Unauthorized",
                    "provider echoed synthetic-secret-key and private provider error".into(),
                )
            };
            write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
        }
    });
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let app = Arc::new(
        Market::open(dir.path(), &iris_market_core::generate_secret_key(), false).unwrap(),
    );
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.model = "test-model".into();
    settings.ai.base_url = format!("http://127.0.0.1:{port}/v1");
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(r#"{"type":"set_filter","query":"private search fixture","side":"all"}"#)
        .unwrap();
    let first: Value = serde_json::from_str(
        &app.command(r#"{"type":"check_ai","api_key":"synthetic-secret-key"}"#)
            .unwrap(),
    )
    .unwrap();
    assert!(
        first["ai_message"]
            .as_str()
            .unwrap()
            .starts_with("Model connected · ")
    );
    assert!(first["ai_message"].as_str().unwrap().ends_with(" ms"));
    let refreshed: Value =
        serde_json::from_str(&app.command(r#"{"type":"refresh"}"#).unwrap()).unwrap();
    assert_eq!(
        refreshed["ai_message"], first["ai_message"],
        "network status updates must not erase probe results"
    );
    let checking = app.clone();
    let failed_probe = std::thread::spawn(move || {
        checking
            .command(r#"{"type":"check_ai","api_key":"synthetic-secret-key"}"#)
            .unwrap()
    });
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let pending: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert!(
        pending["ai_message"].is_null(),
        "a new check clears the previous result before sending"
    );
    release_tx.send(()).unwrap();
    let failed = failed_probe.join().unwrap();
    assert!(!failed.contains("synthetic-secret-key"));
    assert!(!failed.contains("private provider error"));
    let failed: Value = serde_json::from_str(&failed).unwrap();
    assert_eq!(
        failed["ai_message"],
        "Connection test failed. Check the provider settings and try again."
    );
    assert_eq!(failed["error"], failed["ai_message"]);
    settings.ai.base_url = "http://127.0.0.1:1/v1".into();
    let changed: Value = serde_json::from_str(
        &app.command(&json!({"type":"set_settings","settings":settings}).to_string())
            .unwrap(),
    )
    .unwrap();
    assert!(changed["ai_message"].is_null());
    server.join().unwrap();
    app.shutdown();
}

#[test]
fn ai_search_mode_cannot_override_explicit_off_and_disabling_restores_literal_search() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let seller = Keys::generate();
    let app = open_following(dir.path(), &seller);
    app.ingest_event(&listing::build(&seller, &draft(), "camera", listing::now(), false).unwrap())
        .unwrap();
    let filter = json!({"type":"set_filter","query":"bicycle","side":"all","ai_search":true});
    let disabled: Value = serde_json::from_str(&app.command(&filter.to_string()).unwrap()).unwrap();
    assert_eq!(disabled["ai_search"], false);
    assert_eq!(disabled["settings"]["ai"]["enabled"], false);
    assert_eq!(disabled["settings"]["ai"]["provider"], "compatible");
    assert!(
        disabled["listings"].as_array().unwrap().is_empty(),
        "disabled AI must retain literal filtering"
    );
    assert!(
        app.command(r#"{"type":"curate"}"#)
            .unwrap_err()
            .to_string()
            .contains("Enable AI")
    );
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.provider = "apple".into();
    settings.ai.model = "apple-system".into();
    settings.ai.enabled = true;
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    let active: Value = serde_json::from_str(&app.command(&filter.to_string()).unwrap()).unwrap();
    assert_eq!(active["ai_search"], true);
    assert_eq!(
        active["listings"].as_array().unwrap().len(),
        1,
        "enabled AI keeps unreviewed candidates available"
    );
    app.command(r#"{"type":"begin_local_curation"}"#).unwrap();
    settings.ai.enabled = false;
    let off: Value = serde_json::from_str(
        &app.command(&json!({"type":"set_settings","settings":settings}).to_string())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(off["ai_search"], false);
    assert_eq!(off["query"], "bicycle");
    assert_eq!(off["settings"]["ai"]["provider"], "apple");
    assert_eq!(off["settings"]["ai"]["model"], "apple-system");
    assert!(off["local_curation"].is_null());
    assert!(off["listings"].as_array().unwrap().is_empty());
    let settings = Store::open(&dir.path().join("market.sqlite"))
        .unwrap()
        .settings()
        .unwrap();
    assert!(
        !settings.ai.enabled,
        "the explicit choice remains persisted"
    );
    app.command(&filter.to_string()).unwrap();
    let final_state: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(final_state["ai_search"], false);
    assert_eq!(final_state["settings"]["ai"]["enabled"], false);
    app.shutdown();
}

#[test]
fn off_cancels_delayed_remote_http_and_frees_the_serial_search_queue() {
    delayed_remote_cancellation(false);
}

#[test]
fn switching_away_from_jev_cancels_http_and_rejects_late_decisions() {
    delayed_remote_cancellation(true);
}

fn delayed_remote_cancellation(switch_provider: bool) {
    use std::sync::{Arc, mpsc};
    use std::time::Instant;
    for operation in ["curate", "check_ai"] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
        let (started_tx, started_rx) = mpsc::channel();
        let (closed_tx, closed_rx) = mpsc::channel();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 2048];
            let (offset, length) = loop {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
                assert!(bytes.len() < 16384);
                if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .unwrap()
                        .trim()
                        .parse()
                        .unwrap();
                    break (end + 4, length);
                }
            };
            while bytes.len() < offset + length {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
            }
            started_tx.send(()).unwrap();
            // Deliberately never send headers until the caller cancels. A mere
            // stale-result guard cannot release this real HTTP wait promptly.
            let closed = match stream.read(&mut buffer) {
                Ok(0) => true,
                Err(error) => matches!(
                    error.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::BrokenPipe
                ),
                _ => false,
            };
            closed_tx.send(closed).unwrap();
            let late = json!({"choices":[{"message":{"content":"{\"show\":false,\"reason\":\"late result\"}"}}]}).to_string();
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                late.len(),
                late
            );
            listener.set_nonblocking(true).unwrap();
            assert!(
                matches!(listener.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock),
                "Off must not start another provider request"
            );
        });
        let dir = tempfile::tempdir().unwrap();
        offline(dir.path());
        let seller = Keys::generate();
        let app = Arc::new(open_following(dir.path(), &seller));
        for id in ["camera-one", "camera-two"] {
            app.ingest_event(
                &listing::build(&seller, &draft(), id, listing::now(), false).unwrap(),
            )
            .unwrap();
        }
        let mut settings = Settings {
            relays: vec![],
            ..Default::default()
        };
        settings.ai.enabled = true;
        settings.ai.model = "delayed-local-fixture".into();
        if switch_provider {
            settings.ai.provider = "systemone".into();
        }
        settings.ai.base_url = endpoint;
        app.command(&json!({"type":"set_settings","settings":settings}).to_string())
            .unwrap();
        app.command(r#"{"type":"set_filter","query":"bicycle","side":"all","ai_search":true}"#)
            .unwrap();
        let serial_app = app.clone();
        let (finished_tx, finished_rx) = mpsc::channel();
        let serial_queue = std::thread::spawn(move || {
            serial_app
                .command(&json!({"type":operation,"api_key":"synthetic-test-key"}).to_string())
                .unwrap();
            // This represents plain Search queued behind the native blocking
            // AI call: it must run without waiting for the delayed response.
            let response = serial_app
                .command(r#"{"type":"set_filter","query":"camera","side":"all","ai_search":false}"#)
                .unwrap();
            finished_tx.send(response).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let started = Instant::now();
        if switch_provider {
            settings.ai.provider = "compatible".into();
            settings.ai.model = "replacement-fixture".into();
        } else {
            settings.ai.enabled = false;
        }
        app.command(&json!({"type":"set_settings","settings":settings}).to_string())
            .unwrap();
        let off_elapsed = started.elapsed();
        let response = finished_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("Off must cancel HTTP and release the serial queue promptly");
        assert!(off_elapsed < Duration::from_secs(1));
        assert!(
            closed_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            "the loopback provider must observe HTTP transport cancellation, not merely ignored output"
        );
        let state: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(state["settings"]["ai"]["enabled"], switch_provider);
        assert_eq!(state["settings"]["ai"]["provider"], "compatible");
        assert_eq!(state["ai_search"], false);
        assert_eq!(state["query"], "camera");
        assert_eq!(state["listings"].as_array().unwrap().len(), 2);
        assert!(
            state["listings"]
                .as_array()
                .unwrap()
                .iter()
                .all(|listing| listing["relevance"].is_null())
        );
        assert!(state["ai_message"].is_null());
        assert!(state["error"].is_null());
        eprintln!(
            "{operation}: Off={}ms, queue released={}ms, provider observed socket close",
            off_elapsed.as_millis(),
            started.elapsed().as_millis()
        );
        serial_queue.join().unwrap();
        server.join().unwrap();
        app.shutdown();
    }
}

fn read_sandbox_request(stream: &mut std::net::TcpStream) -> String {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut bytes = Vec::new();
    let mut buffer = [0; 2048];
    let (offset, length) = loop {
        let n = stream.read(&mut buffer).unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buffer[..n]);
        assert!(bytes.len() < 16384);
        if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
            let length: usize = headers
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            break (end + 4, length);
        }
    };
    while bytes.len() < offset + length {
        let n = stream.read(&mut buffer).unwrap();
        assert!(n > 0);
        bytes.extend_from_slice(&buffer[..n]);
    }
    String::from_utf8(bytes[offset..offset + length].to_vec()).unwrap()
}

#[test]
fn sandbox_returns_decisions_while_feed_ai_is_off_without_saving_test_text() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        for outcome in [Some(true), Some(false), None] {
            let (mut stream, _) = listener.accept().unwrap();
            let input = read_sandbox_request(&mut stream);
            assert!(input.contains("sandbox-only-marker"));
            assert!(!input.contains("actual-feed-interest"));
            let response = outcome
                .map(|matched| {
                    json!({"choices":[{"message":{"content":json!({"show":matched}).to_string()}}]})
                        .to_string()
                })
                .unwrap_or_else(|| {
                    "provider echoed synthetic-secret-key and sandbox-only-marker".into()
                });
            let code = if outcome.is_some() {
                "200 OK"
            } else {
                "401 Unauthorized"
            };
            write!(stream,"HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
        }
    });
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let viewer = Keys::generate();
    let secret = viewer.secret_key().to_secret_hex();
    let seller = Keys::generate();
    support::cache_follows(dir.path(), &viewer, &[seller.public_key()]);
    let app = Market::open(dir.path(), &secret, false).unwrap();
    app.ingest_event(
        &listing::build(&seller, &draft(), "sandbox-feed", listing::now(), false).unwrap(),
    )
    .unwrap();
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = false;
    settings.ai.model = "sandbox-model".into();
    settings.ai.base_url = endpoint;
    settings.ai.interests = "actual-feed-interest".into();
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    let before: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    for expected in [Some(true), Some(false), None] {
        let raw=app.command(&json!({"type":"check_ai","api_key":"synthetic-secret-key","test":{"query":"sandbox-only-marker","listing":"An example listing for sandbox-only-marker"}}).to_string()).unwrap();
        assert!(!raw.contains("sandbox-only-marker"));
        assert!(!raw.contains("synthetic-secret-key"));
        let after: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(after["ai_test_result"]["matched"], json!(expected));
        assert_eq!(after["settings"]["ai"]["enabled"], false);
        assert_eq!(after["ai_test_result"]["provider"], "compatible");
        assert_eq!(after["ai_test_result"]["model"], "sandbox-model");
        assert!(after["ai_test_result"]["elapsed_ms"].is_u64());
        assert_eq!(
            after["ai_test_result"]["error"].is_null(),
            expected.is_some()
        );
        for key in [
            "query",
            "side",
            "ai_search",
            "settings",
            "listings",
            "saved_listings",
        ] {
            assert_eq!(after[key], before[key], "sandbox mutated {key}");
        }
    }
    server.join().unwrap();
    let cleared: Value =
        serde_json::from_str(&app.command(r#"{"type":"check_ai","clear":true}"#).unwrap()).unwrap();
    assert!(cleared["ai_test_result"].is_null());
    app.shutdown();
    drop(app);
    let reopened = Market::open(dir.path(), &secret, false).unwrap();
    let restored = reopened.snapshot().unwrap();
    assert!(!restored.contains("sandbox-only-marker"));
    assert!(serde_json::from_str::<Value>(&restored).unwrap()["ai_test_result"].is_null());
}

#[test]
fn sandbox_validates_before_network_and_clear_cancels_a_delayed_check() {
    use std::sync::{Arc, mpsc};
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let app = Arc::new(
        Market::open(dir.path(), &iris_market_core::generate_secret_key(), false).unwrap(),
    );
    for sample in [
        json!({"query":"","listing":"sample"}),
        json!({"query":"valid","listing":""}),
        json!({"query":"é".repeat(501),"listing":"sample"}),
        json!({"query":"valid","listing":"x".repeat(2001)}),
    ] {
        assert!(
            app.command(&json!({"type":"check_ai","test":sample}).to_string())
                .is_err()
        );
    }
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let (started_tx, started_rx) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        read_sandbox_request(&mut stream);
        started_tx.send(()).unwrap();
        let mut b = [0; 1];
        assert!(
            matches!(stream.read(&mut b), Ok(0) | Err(_)),
            "clear must close the request transport"
        );
    });
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = true;
    settings.ai.model = "delayed".into();
    settings.ai.base_url = endpoint;
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    let checking = app.clone();
    let task = std::thread::spawn(move || {
        checking
            .command(
                &json!({"type":"check_ai","test":{"query":"bicycle","listing":"City bicycle"}})
                    .to_string(),
            )
            .unwrap()
    });
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let started = std::time::Instant::now();
    app.command(r#"{"type":"check_ai","clear":true}"#).unwrap();
    let finished: Value = serde_json::from_str(&task.join().unwrap()).unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(finished["ai_test_result"].is_null());
    server.join().unwrap();
}

#[test]
fn sandbox_rejects_queued_old_tokens_and_provider_context_before_using_a_key() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let app = Market::open(dir.path(), &iris_market_core::generate_secret_key(), false).unwrap();
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = true;
    settings.ai.model = "current".into();
    settings.ai.base_url = endpoint.clone();
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(r#"{"type":"check_ai","clear":true,"token":"new-input"}"#)
        .unwrap();
    // Even a non-AI settings write invalidates a queued settings test token.
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    let stale=app.command(&json!({"type":"check_ai","token":"new-input","test":{"query":"bike","listing":"City bike"}}).to_string()).unwrap();
    assert!(serde_json::from_str::<Value>(&stale).unwrap()["ai_test_result"].is_null());
    assert!(matches!(listener.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock));
    app.command(r#"{"type":"check_ai","clear":true,"token":"new-input"}"#)
        .unwrap();
    let stale_intent=app.command(&json!({"type":"check_ai","token":"new-input","expected":{"provider":"compatible","model":"current","base_url":endpoint,"enabled":false},"test":{"query":"bike","listing":"City bike"}}).to_string()).unwrap();
    assert!(serde_json::from_str::<Value>(&stale_intent).unwrap()["ai_test_result"].is_null());
    assert!(matches!(listener.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock));
    for (token, provider, model, url) in [
        ("old-input", "compatible", "current", endpoint.as_str()),
        ("new-input", "compatible", "old", endpoint.as_str()),
        ("new-input", "anthropic", "current", endpoint.as_str()),
        (
            "new-input",
            "compatible",
            "current",
            "https://previous.invalid/v1",
        ),
    ] {
        let result=app.command(&json!({"type":"check_ai","api_key":"old-endpoint-secret","token":token,"expected":{"provider":provider,"model":model,"base_url":url},"test":{"query":"bike","listing":"City bike"}}).to_string()).unwrap();
        assert!(serde_json::from_str::<Value>(&result).unwrap()["ai_test_result"].is_null());
        assert!(
            matches!(listener.accept(),Err(error) if error.kind()==std::io::ErrorKind::WouldBlock)
        );
    }
}

#[test]
fn sandbox_refuses_active_feed_work_and_clear_does_not_cancel_curate() {
    use std::sync::{Arc, mpsc};
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let body = read_sandbox_request(&mut stream);
        assert!(body.contains("camera"));
        started_tx.send(()).unwrap();
        release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let response = json!({"choices":[{"message":{"content":"{\"show\":true}"}}]}).to_string();
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",response.len()).unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let seller = Keys::generate();
    let app = Arc::new(open_following(dir.path(), &seller));
    app.ingest_event(
        &listing::build(&seller, &draft(), "active-feed", listing::now(), false).unwrap(),
    )
    .unwrap();
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = true;
    settings.ai.model = "feed-model".into();
    settings.ai.base_url = endpoint;
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(r#"{"type":"set_filter","query":"camera","side":"all","ai_search":true}"#)
        .unwrap();
    let running = app.clone();
    let (finished_tx, finished_rx) = mpsc::channel();
    let task = std::thread::spawn(move || {
        let result = running.command(r#"{"type":"curate"}"#).unwrap();
        finished_tx.send(result).unwrap();
    });
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let before: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    let refused = app
        .command(
            &json!({"type":"check_ai","test":{"query":"sandbox-only","listing":"sample"}})
                .to_string(),
        )
        .unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("Stop the current search before testing.")
    );
    let after: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    for key in [
        "query",
        "side",
        "ai_search",
        "settings",
        "listings",
        "ai_message",
        "ai_test_result",
    ] {
        assert_eq!(after[key], before[key], "refused test changed {key}");
    }
    app.command(r#"{"type":"check_ai","clear":true,"token":"editing-input"}"#)
        .unwrap();
    assert!(
        matches!(
            finished_rx.recv_timeout(Duration::from_millis(50)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ),
        "clearing a sandbox must not cancel the real feed search"
    );
    release_tx.send(()).unwrap();
    let completed: Value =
        serde_json::from_str(&finished_rx.recv_timeout(Duration::from_secs(5)).unwrap()).unwrap();
    assert_eq!(completed["listings"][0]["relevance"]["show"], true);
    assert_eq!(completed["query"], "camera");
    assert_eq!(completed["settings"]["ai"]["enabled"], true);
    task.join().unwrap();
    server.join().unwrap();
}

/// The HTTP fixture models SystemOne's probability protocol, including the
/// optional planning request, without contacting a provider or using real keys.
fn remote_systemone_fixture(fail: bool) -> (String, std::thread::JoinHandle<usize>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let mut classified = 0;
        loop {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 4096];
            let (offset, length) = loop {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
                assert!(bytes.len() < 65536);
                if let Some(end) = bytes.windows(4).position(|v| v == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    assert!(headers.starts_with("post /v1/systemone "));
                    let length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .unwrap()
                        .trim()
                        .parse::<usize>()
                        .unwrap();
                    break (end + 4, length);
                }
            };
            while bytes.len() < offset + length {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buffer[..n]);
            }
            let request: Value = serde_json::from_slice(&bytes[offset..offset + length]).unwrap();
            let is_listing = request["questions"].get("match").is_some();
            let body = if is_listing {
                classified += 1;
                assert_eq!(request["state"]["query"], "a bicycle");
                assert!(request["state"]["listing"]["title"].is_string());
                json!({"answers":{"match":{"type":"noul","noul":if classified > 12 {0.9} else {0.1}}}})
            } else {
                json!({"answers":{}})
            }.to_string();
            let status = if fail {
                "503 Service Unavailable"
            } else {
                "200 OK"
            };
            write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
            if fail || classified == 13 {
                return classified;
            }
        }
    });
    (endpoint, server)
}

fn remote_systemone_market(path: &std::path::Path, endpoint: String, count: usize) -> Market {
    offline(path);
    let seller = Keys::generate();
    let app = open_following(path, &seller);
    for index in 0..count {
        app.ingest_event(
            &listing::build(
                &seller,
                &draft(),
                &format!("synthetic-{index}"),
                listing::now(),
                false,
            )
            .unwrap(),
        )
        .unwrap();
    }
    let mut settings = Settings {
        relays: vec![],
        ..Default::default()
    };
    settings.ai.enabled = true;
    settings.ai.provider = "systemone".into();
    settings.ai.model = "synthetic-systemone".into();
    settings.ai.base_url = endpoint;
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    app.command(r#"{"type":"set_filter","query":"a bicycle","side":"all","ai_search":true}"#)
        .unwrap();
    app
}

#[test]
fn remote_systemone_repeated_batches_reach_a_match_beyond_the_first_twelve() {
    let (endpoint, server) = remote_systemone_fixture(false);
    let dir = tempfile::tempdir().unwrap();
    let app = remote_systemone_market(dir.path(), endpoint, 13);
    let first: Value = serde_json::from_str(&app.command(r#"{"type":"curate"}"#).unwrap()).unwrap();
    let listings = first["listings"].as_array().unwrap();
    assert_eq!(listings.len(), 13);
    assert_eq!(
        listings
            .iter()
            .filter(|l| l["relevance"]["show"] == false)
            .count(),
        12
    );
    assert_eq!(
        listings.iter().filter(|l| l["relevance"].is_null()).count(),
        1
    );
    assert!(first["error"].is_null());
    let next: Value = serde_json::from_str(&app.command(r#"{"type":"curate"}"#).unwrap()).unwrap();
    let listings = next["listings"].as_array().unwrap();
    assert_eq!(
        listings
            .iter()
            .filter(|l| l["relevance"]["show"] == true)
            .count(),
        1
    );
    assert!(listings.iter().all(|l| !l["relevance"].is_null()));
    assert_eq!(server.join().unwrap(), 13);
    app.shutdown();
}

#[test]
fn remote_systemone_failure_preserves_unreviewed_listings_without_false_decisions() {
    let (endpoint, server) = remote_systemone_fixture(true);
    let dir = tempfile::tempdir().unwrap();
    let app = remote_systemone_market(dir.path(), endpoint, 1);
    let state: Value = serde_json::from_str(&app.command(r#"{"type":"curate"}"#).unwrap()).unwrap();
    assert_eq!(state["error"], "AI provider returned HTTP 503");
    assert_eq!(state["ai_search"], true);
    assert_eq!(state["listings"].as_array().unwrap().len(), 1);
    assert!(state["listings"][0]["relevance"].is_null());
    let unchanged: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert!(unchanged["listings"][0]["relevance"].is_null());
    assert_eq!(server.join().unwrap(), 1);
    app.shutdown();
}

#[test]
fn a_basket_groups_by_seller_totals_lines_and_survives_reopening() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let seller = Keys::generate();
    let other = Keys::generate();
    let viewer = Keys::generate();
    let app = Market::open(dir.path(), &viewer.secret_key().to_secret_hex(), false).unwrap();
    let mut pie = draft();
    pie.title = "Pie".into();
    pie.price = "4.5".into();
    for (author, value, d) in [
        (&seller, "camera", draft()),
        (&seller, "pie", pie),
        (&other, "camera", draft()),
    ] {
        app.ingest_event(&listing::build(author, &d, value, listing::now(), false).unwrap())
            .unwrap();
    }
    let call = |command: Value| -> Value {
        serde_json::from_str(&app.command(&command.to_string()).unwrap()).unwrap()
    };
    let camera = format!("{}:camera", seller.public_key());
    let pie = format!("{}:pie", seller.public_key());
    call(json!({"type":"add_to_basket","id":camera}));
    call(json!({"type":"add_to_basket","id":pie}));
    call(json!({"type":"add_to_basket","id":pie}));
    let state = call(json!({"type":"add_to_basket","id":format!("{}:camera", other.public_key())}));
    let basket = state["basket"].as_array().unwrap();
    assert_eq!(basket.len(), 2, "one group per seller");
    assert_eq!(basket[0]["seller"], seller.public_key().to_hex());
    assert_eq!(basket[0]["items"][1]["quantity"], 2);
    assert_eq!(basket[0]["items"][1]["total"]["amount"], 9.0);
    assert_eq!(basket[0]["total"]["amount"], 129.0);
    assert_eq!(basket[0]["total"]["currency"], "EUR");
    assert!(state["people"].get(other.public_key().to_hex()).is_some());
    let state = call(json!({"type":"set_basket_quantity","id":camera,"quantity":0}));
    assert_eq!(state["basket"][0]["items"].as_array().unwrap().len(), 1);
    // One that closes is named, with its seller, in the basket and for whoever has it open.
    assert_eq!(state["gone"], json!([]));
    let theirs = format!("{}:camera", other.public_key());
    call(json!({"type":"record_listing_view","id":theirs,"dwell_ms":null}));
    let closed = listing::build(&other, &draft(), "camera", listing::now() + 1, true).unwrap();
    app.ingest_event(&closed).unwrap();
    let state = call(json!({"type":"set_sort","sort":"suggested"}));
    assert_eq!(state["basket"].as_array().unwrap().len(), 1);
    let gone = |in_basket: bool| json!([{"id":theirs,"title":draft().title,"in_basket":in_basket}]);
    assert_eq!(state["gone"], gone(true));
    assert!(state["people"].get(other.public_key().to_hex()).is_some());
    let state = call(json!({"type":"set_basket_quantity","id":theirs,"quantity":0}));
    assert_eq!(
        state["gone"],
        gone(false),
        "still open on somebody's screen"
    );
    // One that is only hidden by the filters keeps its page current.
    call(json!({"type":"record_listing_view","id":pie,"dwell_ms":null}));
    let state = call(json!({"type":"set_filter","query":"nothing like it","side":"all"}));
    assert_eq!(state["listings"], json!([]));
    assert_eq!(state["opened"].as_array().unwrap().len(), 1);
    assert_eq!(state["opened"][0]["id"], pie);
    let state = call(json!({"type":"set_filter","query":"","side":"all","network_only":false}));
    assert_eq!(state["opened"], json!([]), "listed already");
    drop(app);
    let app = Market::open(dir.path(), &viewer.secret_key().to_secret_hex(), false).unwrap();
    let state: Value = serde_json::from_str(
        &app.command(&json!({"type":"set_sort","sort":"newest"}).to_string())
            .unwrap(),
    )
    .unwrap();
    assert_eq!(state["basket"][0]["items"][0]["listing"]["id"], pie);
    assert!(
        app.command(&json!({"type":"add_to_basket","id":"missing:listing"}).to_string())
            .is_err()
    );
}

#[test]
fn listings_posted_across_an_area_border_share_the_earlier_area() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let app = Market::open_fresh(dir.path(), &iris_market_core::generate_secret_key()).unwrap();
    let call = |command: Value| -> Value {
        serde_json::from_str(&app.command(&command.to_string()).unwrap()).unwrap()
    };
    call(json!({"type":"update_profile","name":"Border test"}));
    let home = iris_market_core::geo::encode([24.94, 60.17], 4).unwrap();
    let [west, ..] = iris_market_core::geo::bounds(&home).unwrap();
    // Just across the western edge of the first area.
    let points = [[west + 0.001, 60.17], [west - 0.001, 60.17], [-9.14, 38.72]];
    let (mut areas, mut names) = (Vec::new(), Vec::new());
    for (i, point) in points.iter().enumerate() {
        let state = call(json!({"type":"publish","draft":{
            "title":format!("Bike {i}"),"description":"","side":"offer","price":"10","currency":"EUR",
            "location":"","category":"other","tags":[],"coordinates":point
        }}));
        let id = state["listings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["title"] == format!("Bike {i}"))
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let store = Store::open(&dir.path().join("market.sqlite")).unwrap();
        let event = store.event(&id).unwrap();
        let cell = event
            .tags
            .iter()
            .map(|t| t.as_slice())
            .filter(|t| t.len() == 2 && t[0] == "g")
            .map(|t| t[1].clone())
            .max_by_key(String::len)
            .unwrap();
        let words = event
            .tags
            .iter()
            .map(|t| t.as_slice())
            .find(|t| t[0] == "location")
            .map(|t| t[1].clone())
            .unwrap_or_default();
        areas.push(cell);
        names.push(words);
    }
    assert_eq!(
        names[0], "Helsinki area",
        "an area without words gets its town name"
    );
    assert_eq!(
        names[1], names[0],
        "the name follows the reused area, not the hidden one"
    );
    assert!(!names.iter().any(|n| n.contains("60.") || n.contains('#')));
    assert_eq!(areas[0], home);
    assert_ne!(iris_market_core::geo::encode(points[1], 4).unwrap(), home);
    assert_eq!(
        areas[1], home,
        "the neighbouring point keeps the earlier area"
    );
    assert_ne!(areas[2], home, "a distant point gets its own area");
}

#[test]
fn reopening_finishes_a_protected_basket_checkout_after_an_interrupted_write() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("market.sqlite");
    Store::open(&db)
        .unwrap()
        .save_settings(&Settings {
            relays: Vec::new(),
            escrow_ui: true,
            ..Default::default()
        })
        .unwrap();
    let secret = Keys::generate().secret_key().to_secret_hex();
    let seller = Keys::generate();
    let listing_id = format!("{}:camera", seller.public_key());
    let offer = Draft {
        escrow: Some(iris_market_core::escrow::Offer::Goods),
        ..draft()
    };
    let app = Market::open(dir.path(), &secret, false).unwrap();
    app.ingest_event(&listing::build(&seller, &offer, "camera", listing::now(), false).unwrap())
        .unwrap();
    for _ in 0..3 {
        app.command(&json!({"type":"add_to_basket", "id":listing_id}).to_string())
            .unwrap();
    }
    let checkout = json!({"type":"request_order","listing_id":listing_id,"quantity":2,"fulfillment":"pickup",
        "escrow_trade_id":"1".repeat(64),"escrow_provider":Keys::generate().public_key().to_hex(),"consume_basket":true}).to_string();
    let connection = rusqlite::Connection::open(db).unwrap();
    connection.execute_batch("CREATE TRIGGER interrupt_receipt BEFORE INSERT ON basket_receipts BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END;").unwrap();
    assert!(app.command(&checkout).is_err());
    app.shutdown();
    drop(app);
    connection
        .execute_batch("DROP TRIGGER interrupt_receipt")
        .unwrap();
    let app = Market::open(dir.path(), &secret, false).unwrap();
    let recovered: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert_eq!(recovered["basket"][0]["items"][0]["quantity"], 1);
    assert_eq!(recovered["orders"][0]["fulfillment"], "pickup");
    let retried: Value = serde_json::from_str(&app.command(&checkout).unwrap()).unwrap();
    assert_eq!(retried["orders"].as_array().unwrap().len(), 1);
    assert_eq!(retried["basket"][0]["items"][0]["quantity"], 1);
    app.shutdown();
}

#[test]
fn snapshot_cache_reuses_unchanged_json_and_invalidates_on_mutations_and_expiry() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let seller = Keys::generate();
    let app = open_following(dir.path(), &seller);
    let now = listing::now();
    let mut expiring = draft();
    expiring.expires_at = Some(now + 2);
    app.ingest_event(&listing::build(&seller, &expiring, "soon", now, false).unwrap())
        .unwrap();
    let first = app.snapshot().unwrap();
    let second = app.snapshot().unwrap();
    assert_eq!(first, second);
    let parsed: Value = serde_json::from_str(&first).unwrap();
    assert_eq!(parsed["listings"].as_array().unwrap().len(), 1);
    let id = format!("{}:soon", seller.public_key().to_hex());
    let saved = app
        .command(&json!({"type":"save","id":id}).to_string())
        .unwrap();
    assert_ne!(saved, first);
    assert_eq!(
        serde_json::from_str::<Value>(&saved).unwrap()["saved_count"],
        1
    );
    // Wait until the listing's expiration timestamp passes; cached snapshot must expire automatically.
    while listing::now() < now + 2 {
        std::thread::sleep(Duration::from_millis(100));
    }
    let expired: Value = serde_json::from_str(&app.snapshot().unwrap()).unwrap();
    assert!(expired["listings"].as_array().unwrap().is_empty());
    assert_eq!(expired["saved_count"], 0);
    app.shutdown();
}
