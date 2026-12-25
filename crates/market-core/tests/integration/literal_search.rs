use crate::support;
use iris_market_core::{
    Market, listing,
    model::{Draft, Settings},
    store::Store,
};
use nostr::Keys;
use serde_json::{Value, json};

#[test]
fn native_and_web_share_single_term_matching_cases() {
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../web/tests/fixtures/single-term-search.json"
    )))
    .unwrap();
    for fixture in fixtures {
        assert_eq!(
            iris_market_core::literal_search::matches_single_term_search(
                fixture["text"].as_str().unwrap(),
                fixture["query"].as_str().unwrap()
            ),
            fixture["match"].as_bool().unwrap(),
            "{fixture}"
        );
    }
}

fn draft(title: &str, description: &str, side: &str, tags: &[&str]) -> Draft {
    Draft {
        coordinates: None,
        title: title.into(),
        description: description.into(),
        side: side.into(),
        price: String::new(),
        currency: "EUR".into(),
        delivery_cost: String::new(),
        location: "Helsinki".into(),
        category: "transport".into(),
        tags: tags.iter().map(|value| (*value).into()).collect(),
        escrow: None,
        service_areas: None,
        image_url: None,
        photos: Vec::new(),
        expires_at: None,
    }
}

fn filter(app: &Market, query: &str, side: &str, ai_search: bool) -> Value {
    serde_json::from_str(
        &app.command(
            &json!({"type":"set_filter","query":query,"side":side,"ai_search":ai_search})
                .to_string(),
        )
        .unwrap(),
    )
    .unwrap()
}

#[test]
fn verified_listing_words_and_tags_match_without_changing_ai_or_side_state() {
    let directory = tempfile::tempdir().unwrap();
    let mut settings = Settings {
        relays: vec![],
        ..Settings::default()
    };
    // No relay/publication/provider calls are used by this test.
    Store::open(&directory.path().join("market.sqlite"))
        .unwrap()
        .save_settings(&settings)
        .unwrap();
    let seller = Keys::generate();
    let viewer = Keys::generate();
    support::cache_follows(directory.path(), &viewer, &[seller.public_key()]);
    let app = Market::open(
        directory.path(),
        &viewer.secret_key().to_secret_hex(),
        false,
    )
    .unwrap();
    for (id, input) in [
        (
            "bike",
            draft(
                "Bicycle",
                "Bright red frame",
                "offer",
                &["vintage", "T-Shirt"],
            ),
        ),
        (
            "other",
            draft("Carpet", "A steak illustration", "offer", &[]),
        ),
        (
            "finnish",
            draft("TUORE LEIPÄ", "Paikallinen", "request", &[]),
        ),
    ] {
        let event = listing::build(&seller, &input, id, listing::now(), false).unwrap();
        assert!(app.ingest_event(&event).unwrap());
    }
    let reordered = filter(&app, "red bicycle vintage Helsinki", "all", false);
    assert_eq!(reordered["query"], "red bicycle vintage Helsinki");
    assert_eq!(reordered["ai_search"], false);
    assert_eq!(reordered["listings"].as_array().unwrap().len(), 1);
    assert_eq!(reordered["listings"][0]["title"], "Bicycle");
    assert_eq!(
        filter(&app, "t shirt", "all", false)["listings"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    for query in ["tea", "car", "electronics", "human edible products"] {
        assert!(
            filter(&app, query, "all", false)["listings"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
    let finnish = filter(&app, "leipä tuore", "all", false);
    assert_eq!(finnish["listings"].as_array().unwrap().len(), 1);
    assert_eq!(finnish["listings"][0]["title"], "TUORE LEIPÄ");
    assert!(
        filter(&app, "leipä tuore", "offer", false)["listings"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        filter(&app, "", "all", false)["listings"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    settings.ai.enabled = true;
    settings.ai.provider = "apple".into();
    settings.ai.model = "apple-system".into();
    app.command(&json!({"type":"set_settings","settings":settings}).to_string())
        .unwrap();
    for query in ["bicycle", "RED", "vintage", "transport"] {
        let state = filter(&app, query, "offer", true);
        let bike = state["listings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["title"] == "Bicycle")
            .unwrap();
        assert_eq!(bike["direct_match"], true, "{query}");
        assert!(
            bike["relevance"].is_null(),
            "{query}: keep literal evidence separate from AI"
        );
    }
    for query in ["Helsinki", "red bicycle", "car", "tea"] {
        let state = filter(&app, query, "offer", true);
        assert!(
            state["listings"]
                .as_array()
                .unwrap()
                .iter()
                .all(|l| l["direct_match"] == false),
            "{query}"
        );
    }
    let ai = filter(&app, "nonliteral unmatched query", "offer", true);
    assert_eq!(ai["ai_search"], true);
    assert_eq!(ai["query"], "nonliteral unmatched query");
    assert_eq!(ai["listings"].as_array().unwrap().len(), 2);
    assert!(
        ai["listings"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["relevance"].is_null())
    );
    assert!(
        filter(&app, "nonliteral unmatched query", "offer", false)["listings"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    app.shutdown();
}

#[test]
fn a_map_point_publishes_district_cells_and_survives_edits() {
    use iris_market_core::listing;
    let keys = nostr::Keys::generate();
    let mut d = draft("Pie", "Blueberry", "offer", &[]);
    d.location = "Kallio, Helsinki".into();
    d.coordinates = Some([24.9384, 60.1699]);
    let event = listing::build(&keys, &d, "pie", 1_000, false).unwrap();
    let cells: Vec<_> = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|k| k == "g"))
        .map(|t| t.as_slice()[1].clone())
        .collect();
    assert_eq!(cells, ["u", "ud", "ud9", "ud9w"]);
    let parsed = listing::parse(&event, 1_000).unwrap();
    assert_eq!(parsed.location, "Kallio, Helsinki");
    let edited = listing::build(&keys, &listing::draft_from(&parsed), "pie", 1_001, false).unwrap();
    assert!(edited.tags.iter().any(|t| t.as_slice() == ["g", "ud9w"]));
}
