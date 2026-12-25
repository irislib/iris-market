use crate::support;
use iris_market_core::{
    Market, home_linear, listing,
    model::{Draft, Settings},
    profiles::Profiles,
    store::Store,
};
use nostr::Keys;
use serde_json::{Value, json};

fn listing_draft(
    title: &str,
    description: &str,
    category: &str,
    tags: &[&str],
    location: &str,
) -> Draft {
    Draft {
        coordinates: None,
        title: title.into(),
        description: description.into(),
        side: "offer".into(),
        price: "50".into(),
        currency: "EUR".into(),
        delivery_cost: String::new(),
        location: location.into(),
        category: category.into(),
        tags: tags.iter().map(|t| (*t).to_owned()).collect(),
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

#[test]
fn market_core_home_linear_learns_from_explicit_views_saves_and_persists_reset_and_toggle() {
    let dir = tempfile::tempdir().unwrap();
    offline(dir.path());
    let viewer = Keys::generate();
    let wood_a = Keys::generate();
    let wood_b = Keys::generate();
    let bike_a = Keys::generate();
    let bike_b = Keys::generate();
    support::cache_follows(
        dir.path(),
        &viewer,
        &[
            wood_a.public_key(),
            wood_b.public_key(),
            bike_a.public_key(),
            bike_b.public_key(),
        ],
    );

    let now = listing::now();
    let open_app =
        || Market::open(dir.path(), &viewer.secret_key().to_secret_hex(), false).unwrap();
    let app = open_app();

    let w1 = listing::build(
        &wood_a,
        &listing_draft(
            "Hand-cut walnut dovetail cabinet",
            "Traditional woodworking joinery finished with linseed oil.",
            "Home",
            &["woodworking", "furniture", "walnut"],
            "Helsinki",
        ),
        "wood-1",
        now - 3600 * 48,
        false,
    )
    .unwrap();
    let w2 = listing::build(
        &wood_b,
        &listing_draft(
            "Restored vintage smoothing plane",
            "Cast-iron woodworking hand plane with honed chisel blade.",
            "Home",
            &["woodworking", "furniture", "tools"],
            "Helsinki",
        ),
        "wood-2",
        now - 3600 * 44,
        false,
    )
    .unwrap();
    let w_unseen = listing::build(
        &wood_a,
        &listing_draft(
            "Walnut chisel box with dovetails",
            "Hand-built woodworking bench cabinet and joinery chest.",
            "Home",
            &["woodworking", "furniture", "walnut"],
            "Helsinki",
        ),
        "wood-unseen",
        now - 3600 * 40,
        false,
    )
    .unwrap();
    let b1 = listing::build(
        &bike_a,
        &listing_draft(
            "Steel gravel bicycle 56cm",
            "Chromoly bike with disc brakes.",
            "Outdoors",
            &["cycling", "bicycle"],
            "Berlin",
        ),
        "bike-1",
        now - 600,
        false,
    )
    .unwrap();
    let b2 = listing::build(
        &bike_b,
        &listing_draft(
            "Carbon commuter road bike",
            "Lightweight city bicycle.",
            "Outdoors",
            &["cycling", "bicycle"],
            "Lisbon",
        ),
        "bike-2",
        now - 1200,
        false,
    )
    .unwrap();

    for ev in [&w1, &w2, &w_unseen, &b1, &b2] {
        app.ingest_event(ev).unwrap();
    }

    let snap = |m: &Market| -> Value { serde_json::from_str(&m.snapshot().unwrap()).unwrap() };
    let call = |m: &Market, cmd: Value| -> Value {
        serde_json::from_str(&m.command(&cmd.to_string()).unwrap()).unwrap()
    };

    // 1. Cold start & idle polls: fresher bike leads; zero personal signals recorded.
    let initial = snap(&app);
    assert_eq!(initial["personal_home"]["stage"], "insufficient-data");
    assert_eq!(initial["personal_home"]["has_data"], false);
    let baseline_first = initial["listings"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(baseline_first, format!("{}:bike-1", bike_a.public_key()));

    // Repeated idle snapshot polls must never invent viewing signals.
    for _ in 0..4 {
        let idle = snap(&app);
        assert_eq!(idle["personal_home"]["engaged"], 0);
        assert_eq!(idle["listings"][0]["id"], baseline_first);
    }

    // 2. Explicit detail views (with active dwell) activate prior and push unseen woodworking to #1.
    let w1_id = format!("{}:wood-1", wood_a.public_key());
    let w2_id = format!("{}:wood-2", wood_b.public_key());
    let w_unseen_id = format!("{}:wood-unseen", wood_a.public_key());
    let after_one = call(
        &app,
        json!({"type": "record_listing_view", "id": w1_id, "dwell_ms": 14000}),
    );
    assert_eq!(after_one["personal_home"]["stage"], "insufficient-data");
    assert_eq!(after_one["listings"][0]["id"], baseline_first);

    let after_two = call(
        &app,
        json!({"type": "record_listing_view", "id": w2_id, "dwell_ms": 18000}),
    );
    assert_eq!(after_two["personal_home"]["stage"], "prior");
    assert_eq!(after_two["personal_home"]["engaged"], 2);
    assert_eq!(after_two["listings"][0]["id"], w_unseen_id);

    // 3. Search stays strictly query-first despite active woodworking taste.
    let search_snap = call(
        &app,
        json!({"type": "set_filter", "query": "gravel bicycle", "side": "all", "ai_search": false}),
    );
    assert_eq!(
        search_snap["listings"][0]["id"],
        format!("{}:bike-1", bike_a.public_key())
    );
    let back_home = call(
        &app,
        json!({"type": "set_filter", "query": "", "side": "all", "ai_search": false}),
    );
    assert_eq!(back_home["listings"][0]["id"], w_unseen_id);

    // 4. Restarting Market preserves learned taste from SQLite.
    drop(app);
    let reopened = open_app();
    let persisted = snap(&reopened);
    assert_eq!(persisted["personal_home"]["stage"], "prior");
    assert_eq!(persisted["listings"][0]["id"], w_unseen_id);

    // 5. Turning personalize_home off restores exact baseline immediately.
    let mut settings = persisted["settings"].clone();
    settings["personalize_home"] = json!(false);
    let disabled = call(
        &reopened,
        json!({"type": "set_settings", "settings": settings}),
    );
    assert_eq!(disabled["settings"]["personalize_home"], false);
    assert_eq!(disabled["listings"][0]["id"], baseline_first);

    // 6. Re-enabling and resetting clears learned taste cleanly.
    settings["personalize_home"] = json!(true);
    let reenabled = call(
        &reopened,
        json!({"type": "set_settings", "settings": settings}),
    );
    assert_eq!(reenabled["listings"][0]["id"], w_unseen_id);

    let after_reset = call(&reopened, json!({"type": "reset_personalization"}));
    assert_eq!(after_reset["personal_home"]["has_data"], false);
    assert_eq!(after_reset["personal_home"]["stage"], "insufficient-data");
    assert_eq!(after_reset["listings"][0]["id"], baseline_first);

    // 7. Saving on Browse records taste without jumping cards immediately; next Home refresh applies it.
    let after_save = call(&reopened, json!({"type": "save", "id": w1_id}));
    assert_eq!(after_save["personal_home"]["engaged"], 1);
    assert_eq!(after_save["personal_home"]["stage"], "prior");
    assert_eq!(after_save["listings"][0]["id"], baseline_first);
    let after_refresh = call(
        &reopened,
        json!({"type": "set_filter", "query": "", "side": "all", "ai_search": false}),
    );
    assert_eq!(after_refresh["listings"][0]["id"], w_unseen_id);
}

#[test]
fn rust_and_web_cross_language_ridge_parity() {
    // Matches the exact 36-listing scenario in web/tests/home-linear.test.js.
    let now = 1_770_000_000u64;
    let viewer = format!("{:064x}", 9999);
    let mut catalog = Vec::new();
    for i in 0..12u64 {
        let author = format!("{:064x}", i + 1);
        catalog.push(
            serde_json::from_value(json!({
                "id": format!("{author}:bike-{i}"),
                "author": author,
                "title": format!("Gravel bicycle frame {i}"),
                "description": "Chromoly steel road bike commuter with disc brakes.",
                "side": "offer",
                "price": "50",
                "currency": "EUR",
                "location": "Helsinki",
                "category": "Outdoors",
                "tags": ["outdoors", "cycling", "bicycle"],
                "image_url": null,
                "created_at": now - (i + 1) * 3600 * 12,
                "expires_at": null,
                "status": "active",
                "saved": false,
                "mine": false,
                "delivery": "published",
                "relevance": null
            }))
            .unwrap(),
        );
    }
    for i in 0..24u64 {
        let author = format!("{:064x}", i + 100);
        catalog.push(
            serde_json::from_value(json!({
                "id": format!("{author}:home-{i}"),
                "author": author,
                "title": format!("Wooden dining chair {i}"),
                "description": "Solid oak furniture for living rooms.",
                "side": "offer",
                "price": "50",
                "currency": "EUR",
                "location": "Berlin",
                "category": "Home",
                "tags": ["home", "furniture"],
                "image_url": null,
                "created_at": now - (i + 1) * 600,
                "expires_at": null,
                "status": "active",
                "saved": false,
                "mine": false,
                "delivery": "published",
                "relevance": null
            }))
            .unwrap(),
        );
    }
    let mut signals = Vec::new();
    for (i, item) in catalog.iter().enumerate().take(8) {
        let f = home_linear::extract_listing_features(item);
        let kind = if i == 0 {
            home_linear::MarketSignalKind::Order
        } else if i < 4 {
            home_linear::MarketSignalKind::Save
        } else {
            home_linear::MarketSignalKind::Open
        };
        signals.push(home_linear::LocalMarketSignal {
            listing_id: item.id.clone(),
            author: item.author.clone(),
            kind,
            at: now - (8 - i as u64) * 3600,
            dwell_ms: Some(16_000),
            was_opened: kind == home_linear::MarketSignalKind::Open,
            topics: f.topics,
            keywords: f.keywords,
            location_tokens: f.location_tokens,
            coord: None,
        });
    }
    let profiles = Profiles::default();
    let model =
        home_linear::train_home_linear_model(&viewer, &signals, &[], &catalog, &profiles, now);
    assert_eq!(model.stage, home_linear::HomeLinearStage::Personalized);
    assert!(model.weights[4] > 0.10, "categoryAff={}", model.weights[4]);
    assert!(model.weights[5] > 0.05, "keywordAff={}", model.weights[5]);
    let scores = home_linear::score_home_linear_listings(&model, &catalog, &profiles);
    let mut ranked = catalog.clone();
    iris_market_core::ranking::rank_with_personal(
        &mut ranked,
        &profiles,
        "",
        now,
        false,
        Some(&scores),
    );
    let top4: Vec<_> = ranked.iter().take(4).map(|l| l.id.as_str()).collect();
    for id in &top4 {
        assert!(
            ["bike-8", "bike-9", "bike-10", "bike-11"]
                .iter()
                .any(|suffix| id.ends_with(suffix)),
            "unexpected top4: {top4:?}"
        );
    }
}
