use iris_market_core::{listing, model::Draft};
use nostr::{EventBuilder, Keys, Tag, Timestamp};
use serde_json::json;

#[test]
fn explicit_location_publishes_legacy_geohash_prefixes() {
    let draft: Draft = serde_json::from_value(
        json!({"title":"Desk","description":"","side":"offer","location":"Pickup area #U60G"}),
    )
    .unwrap();
    let event = listing::build(&Keys::generate(), &draft, "desk", 100, false).unwrap();
    let cells: Vec<_> = event
        .tags
        .iter()
        .map(Tag::as_slice)
        .filter(|t| t[0] == "g")
        .map(|t| t[1].as_str())
        .collect();
    assert_eq!(cells, ["u", "u6", "u60", "u60g"]);
    assert_eq!(
        listing::parse(&event, 100).unwrap().coordinates,
        iris_market_core::geo::decode("u60g")
    );
    // The code stays in the map tags; people see only the words.
    let location: Vec<_> = event
        .tags
        .iter()
        .map(Tag::as_slice)
        .filter(|t| t[0] == "location")
        .map(|t| t[1].as_str())
        .collect();
    assert_eq!(location, ["Pickup area"]);
    assert_eq!(listing::parse(&event, 100).unwrap().location, "Pickup area");
    let older = EventBuilder::new(nostr::Kind::Custom(30402), "")
        .tags([
            Tag::parse(["d", "old"]).unwrap(),
            Tag::parse(["title", "Old desk"]).unwrap(),
            Tag::parse(["location", "Old shop #u60g"]).unwrap(),
        ])
        .custom_created_at(Timestamp::from(100))
        .sign_with_keys(&Keys::generate())
        .unwrap();
    let parsed = listing::parse(&older, 100).unwrap();
    assert_eq!(parsed.location, "Old shop");
    assert_eq!(parsed.coordinates, iris_market_core::geo::decode("u60g"));
}

#[test]
fn explicit_courier_topics_round_trip_in_signed_listings_and_closed_revisions() {
    let keys = Keys::generate();
    let draft: Draft = serde_json::from_value(json!({"title":"Parcel delivery","description":"Small parcels","side":"offer","category":"transport","tags":["#Courier","parcel","COURIER","Transport"]})).unwrap();
    let event = listing::build(&keys, &draft, "delivery", 100, false).unwrap();
    let tags: Vec<_> = event
        .tags
        .iter()
        .filter(|tag| tag.as_slice()[0] == "t")
        .map(|tag| tag.as_slice()[1].clone())
        .collect();
    assert_eq!(tags, ["transport", "courier", "parcel"]);
    let parsed = listing::parse(&event, 100).unwrap();
    assert_eq!(parsed.tags, tags);
    let closed =
        listing::build(&keys, &listing::draft_from(&parsed), "delivery", 101, true).unwrap();
    assert_eq!(listing::parse(&closed, 101).unwrap().tags, tags);
}

#[test]
fn older_drafts_need_no_tags_and_invalid_or_excess_topics_are_rejected() {
    let mut draft: Draft =
        serde_json::from_value(json!({"title":"Old listing","description":"","side":"offer"}))
            .unwrap();
    assert!(draft.tags.is_empty());
    assert!(draft.service_areas.is_none());
    assert!(listing::validate(&draft).is_ok());
    draft.tags = vec!["courier".into(); 25];
    assert!(listing::validate(&draft).is_err());
    for bad in [
        "",
        "two words",
        "courier\npassenger",
        "https://private.example",
    ] {
        draft.tags = vec![bad.into()];
        assert!(listing::validate(&draft).is_err());
    }
}

#[test]
fn courier_area_indexes_are_not_displayed_as_listing_point_locations() {
    let keys = Keys::generate();
    let draft: Draft = serde_json::from_value(json!({"title":"Delivery service","description":"Parcels","side":"offer","tags":["courier","parcel"]})).unwrap();
    let base = listing::build(&keys, &draft, "courier", 100, false).unwrap();
    let tags: Vec<Tag> = base
        .tags
        .iter()
        .cloned()
        .chain([
            Tag::parse(["g", "u60", "pickup"]).unwrap(),
            Tag::parse(["g", "u601", "destination"]).unwrap(),
        ])
        .collect();
    let area = EventBuilder::new(base.kind, base.content.clone())
        .tags(tags.clone())
        .custom_created_at(Timestamp::from(100))
        .sign_with_keys(&keys)
        .unwrap();
    assert!(listing::parse(&area, 100).unwrap().coordinates.is_none());
    let point = EventBuilder::new(base.kind, base.content)
        .tags(tags.into_iter().chain([Tag::parse(["g", "u60"]).unwrap()]))
        .custom_created_at(Timestamp::from(101))
        .sign_with_keys(&keys)
        .unwrap();
    assert_eq!(
        listing::parse(&point, 101).unwrap().coordinates,
        iris_market_core::geo::decode("u60")
    );
}

#[test]
fn signed_service_areas_survive_listing_and_closed_revision_roundtrips() {
    let fixtures: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/fixtures/service-areas-v1.json"
    )))
    .unwrap();
    let areas: iris_market_core::service_area::ServiceAreas =
        serde_json::from_value(fixtures["cases"][0]["areas"].clone()).unwrap();
    let keys = Keys::generate();
    let draft: Draft = serde_json::from_value(json!({"title":"Parcel courier","description":"Within the advertised areas","side":"offer","category":"transport","tags":["courier","parcel"],"serviceAreas":areas})).unwrap();
    let event = listing::build(&keys, &draft, "areas", 100, false).unwrap();
    let parsed = listing::parse(&event, 100).unwrap();
    assert_eq!(parsed.service_areas.as_ref(), Some(&areas));
    assert!(parsed.coordinates.is_none());
    let tags: Vec<_> = event
        .tags
        .iter()
        .map(|tag| tag.as_slice().to_vec())
        .collect();
    assert_eq!(
        iris_market_core::service_area::parse_tags(&tags),
        Some(areas.clone())
    );
    assert!(
        tags.iter()
            .filter(|tag| tag[0] == "g")
            .all(|tag| tag.len() == 3)
    );
    let closed = listing::build(&keys, &listing::draft_from(&parsed), "areas", 101, true).unwrap();
    let closed = listing::parse(&closed, 101).unwrap();
    assert_eq!(closed.service_areas, Some(areas));
    assert_eq!(closed.status, "sold");
}

#[test]
fn publisher_rejects_invalid_area_geometry_and_oversized_signed_payloads() {
    let keys = Keys::generate();
    let mut draft: Draft = serde_json::from_value(json!({"title":"Courier","description":"","side":"offer","service_areas":{"pickup":{"type":"Polygon","coordinates":[[[0,0],[1,1],[1,0],[0,1],[0,0]]]},"destination":{"type":"Polygon","coordinates":[[[0,0],[1,1],[1,0],[0,1],[0,0]]]}}})).unwrap();
    assert!(listing::build(&keys, &draft, "invalid", 100, false).is_err());
    draft.service_areas = None;
    // The plain description fits its input bound but JSON escaping exceeds the signed-event limit.
    draft.description = "\0".repeat(12_000);
    assert!(listing::validate(&draft).is_ok());
    assert!(
        listing::build(&keys, &draft, "oversized", 100, false)
            .unwrap_err()
            .to_string()
            .contains("too large")
    );
}

#[test]
fn classified_directions_preserve_topics_and_import_wanted_types() {
    let keys = Keys::generate();
    let draft:Draft=serde_json::from_value(json!({"title":"Wanted bicycle","description":"","side":"request","category":"transport","tags":["bicycle"]})).unwrap();
    let indexed = listing::build(&keys, &draft, "wanted", 100, false).unwrap();
    let parsed = listing::parse(&indexed, 100).unwrap();
    assert_eq!(parsed.side, "request");
    assert_eq!(parsed.category, "transport");
    assert_eq!(parsed.tags, ["transport", "bicycle"]);
    assert!(
        indexed
            .tags
            .iter()
            .any(|tag| tag.as_slice() == ["k", "buy"])
    );
    assert!(!indexed.tags.iter().any(|tag| tag.as_slice()[0] == "market"));
    let with_tags = |extra: Vec<Tag>| {
        EventBuilder::new(indexed.kind, indexed.content.clone())
            .tags(
                indexed
                    .tags
                    .iter()
                    .filter(|tag| tag.as_slice()[0] != "k")
                    .cloned()
                    .chain(extra),
            )
            .custom_created_at(Timestamp::from(100))
            .sign_with_keys(&keys)
            .unwrap()
    };
    for wanted in ["want_buy", "want_rent"] {
        let request = with_tags(vec![Tag::parse(["type", wanted]).unwrap()]);
        assert_eq!(listing::parse(&request, 100).unwrap().side, "request");
    }
    let sell = with_tags(vec![
        Tag::parse(["type", "want_buy"]).unwrap(),
        Tag::parse(["k", "sell"]).unwrap(),
    ]);
    assert_eq!(listing::parse(&sell, 100).unwrap().side, "offer");
    let other = with_tags(vec![
        Tag::parse(["k", "consulting"]).unwrap(),
        Tag::parse(["k", "jobs"]).unwrap(),
    ]);
    assert_eq!(listing::parse(&other, 100).unwrap().side, "offer");
    let conflict = with_tags(vec![
        Tag::parse(["k", "buy"]).unwrap(),
        Tag::parse(["k", "sell"]).unwrap(),
    ]);
    assert!(listing::parse(&conflict, 100).is_err());
}
