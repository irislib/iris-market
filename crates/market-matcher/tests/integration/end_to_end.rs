//! Real profiles with new keys, talking through a message server on this machine.
use crate::relay::Relay;
use iris_market_core::{
    Market, listing,
    model::Settings,
    service_area::{self, ServiceAreas},
    store::Store,
};
use iris_market_matcher::{
    desk::Rules,
    engine::{Mode, Price, Window},
    runner::{self, Outcome, Runner},
    text::{self, Ask, Offer},
};
use nostr::{Keys, nips::nip19::ToBech32};
use serde_json::{Value, json};
use std::{
    process::Command,
    time::{Duration, Instant},
};
use tempfile::TempDir;

const PICKUP: &str = "ud9wr3";
const DESTINATION: &str = "ud9wq8";
const HOME: &str = "Synthetic Lane 7, door code 1234";

struct Person {
    dir: TempDir,
    keys: Keys,
    market: Market,
}
impl Person {
    fn join(relay: &Relay) -> Self {
        let (dir, keys) = profile(relay);
        let market = Market::open_fresh(dir.path(), &secret(&keys)).unwrap();
        let person = Self { dir, keys, market };
        person.command(json!({"type":"update_profile","name":""}));
        person.matching(json!({"op":"enable","enabled":true}));
        person
    }
    fn command(&self, request: Value) {
        self.market.command(&request.to_string()).unwrap();
    }
    fn matching(&self, action: Value) {
        self.command(json!({"type":"private_match","action":action}));
    }
    fn state(&self) -> Value {
        serde_json::from_str(&self.market.snapshot().unwrap()).unwrap()
    }
    fn share(&self, helper: &str, side: &str, summary: String) {
        self.matching(json!({"op":"share","helper":helper,"side":side,"summary":summary}));
    }
    /// Suggestions not answered yet, as `(proposal, what the other person shared)`.
    fn questions(&self) -> Vec<(String, String)> {
        self.state()["private_matching"]["interests"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(_, interest)| interest["vote"].is_null())
            .map(|(id, interest)| (id.clone(), interest["summary"].as_str().unwrap().into()))
            .collect()
    }
    fn answer(&self, proposal: &str, accept: bool) {
        self.matching(json!({"op":"vote","proposal":proposal,"accept":accept}));
    }
    fn was_told(&self, words: &str) -> bool {
        self.state()["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|chat| chat["messages"].as_array().unwrap())
            .any(|m| m["mine"] == false && m["text"].as_str().unwrap().contains(words))
    }
    fn post_courier_listing(&self, price: &str) -> String {
        let area = service_area::circle(text::point(PICKUP).unwrap(), 20.0).unwrap();
        let areas = ServiceAreas {
            pickup: area.clone(),
            destination: area,
        };
        let draft = json!({"title":"Bike courier","description":"Test fixture","side":"offer",
            "price":price,"currency":"EUR","category":"transport","tags":["courier","parcel"],
            "service_areas":areas});
        self.command(json!({"type":"publish","draft":draft}));
        self.state()["listings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["mine"] == true)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .into()
    }
}

fn secret(keys: &Keys) -> String {
    keys.secret_key().to_secret_hex()
}
/// Prices are in this currency too, so no profile looks up exchange rates.
fn profile(relay: &Relay) -> (TempDir, Keys) {
    let dir = tempfile::tempdir().unwrap();
    Store::open(&dir.path().join("market.sqlite"))
        .unwrap()
        .save_settings(&Settings {
            relays: vec![relay.url.clone()],
            currency: "EUR".into(),
            currency_initialized: true,
            ..Settings::default()
        })
        .unwrap();
    (dir, Keys::generate())
}
fn window() -> Window {
    let now = listing::now() / 60 * 60;
    Window {
        from: now,
        until: now + 6 * 3600,
    }
}
fn request(mode: Mode) -> String {
    Ask {
        mode,
        pickup: PICKUP.into(),
        destination: DESTINATION.into(),
        window: window(),
        offered: Some(Price {
            amount: 12.0,
            currency: "EUR".into(),
        }),
    }
    .to_string()
}
fn courier(near: &str) -> String {
    Offer {
        delivers: true,
        drives: false,
        near: near.into(),
        window: window(),
        share_listing: true,
    }
    .to_string()
}
fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(60);
    while !done() {
        assert!(Instant::now() < end, "Timed out: {what}");
        std::thread::sleep(Duration::from_millis(100));
    }
}
fn pass(runner: &mut Runner) -> Outcome {
    let outcome = runner.pass().unwrap();
    assert!(outcome.problems.is_empty(), "{:?}", outcome.problems);
    outcome
}

#[test]
fn a_customer_and_a_second_courier_are_introduced_and_order_as_usual() {
    let relay = Relay::start();
    let (home, keys) = profile(&relay);
    let helper = runner::set_up(home.path(), &secret(&keys), &[]).unwrap();
    assert_eq!(helper, keys.public_key().to_bech32().unwrap());
    let open = |send| Runner::open(home.path(), &secret(&keys), send, Rules::default()).unwrap();

    let [customer, first, second] = [(); 3].map(|_| Person::join(&relay));
    first.post_courier_listing("8");
    let listing = second.post_courier_listing("9");
    let (wanted, near, farther) = (
        request(Mode::Delivery),
        courier("ud9wr6"),
        courier("ud9wqb"),
    );
    customer.share(&helper, "request", wanted.clone());
    first.share(&helper, "offer", near.clone());
    second.share(&helper, "offer", farther.clone());

    // A dry run shows the plan, and asks nobody.
    let mut dry = open(false);
    assert!(
        Runner::open(home.path(), &secret(&keys), true, Rules::default()).is_err(),
        "one matchmaker per profile"
    );
    until("a plan with both couriers", || {
        let outcome = pass(&mut dry);
        assert!(outcome.dry_run);
        outcome.report.available_providers == 2 && outcome.report.suggestions.len() == 1
    });
    dry.close();
    assert!(!home.path().join("matchmaker.json").exists());
    for person in [&customer, &first, &second] {
        assert!(person.questions().is_empty());
        assert!(!person.was_told(""));
    }

    // The closest courier is asked first, and declines.
    let mut matchmaker = open(true);
    until("the first suggestion", || {
        pass(&mut matchmaker);
        !customer.questions().is_empty() && !first.questions().is_empty()
    });
    assert_eq!(customer.questions()[0].1, near);
    assert_eq!(first.questions()[0].1, wanted);
    until("the reasons", || {
        customer.was_told("Closest free courier") && first.was_told("They offer up to 12 EUR")
    });
    assert!(second.questions().is_empty());
    first.answer(&first.questions()[0].0, false);

    // A restart in between asks nobody twice.
    matchmaker.close();
    let mut matchmaker = open(true);
    until("the second suggestion", || {
        pass(&mut matchmaker);
        !second.questions().is_empty() && customer.questions().len() == 2
    });
    let (proposal, seen) = second.questions().remove(0);
    assert_eq!(seen, wanted);
    let offered: Vec<_> = customer.questions();
    assert!(offered.contains(&(proposal.clone(), farther)));

    // Nothing happens until both agree.
    second.answer(&proposal, true);
    until("one answer", || {
        assert!(pass(&mut matchmaker).report.introductions.is_empty());
        second.state()["private_matching"]["interests"][&proposal]["vote"] == true
    });
    customer.answer(&proposal, true);
    let chat = |person: &Person| {
        person.state()["private_matching"]["interests"][&proposal]["connected"] == true
    };
    let lead = |person: &Person| {
        person.state()["private_matching"]["public_leads"]
            .as_object()
            .unwrap()
            .values()
            .map(|lead| lead["listing"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    until("the introduction", || {
        pass(&mut matchmaker);
        chat(&customer) && chat(&second) && lead(&customer) == [format!("30402:{listing}")]
    });
    until("the last message", || {
        customer.was_told("You are introduced") && second.was_told("You are introduced")
    });
    assert!(!first.was_told("You are introduced"));
    assert_eq!(first.questions().len(), 0);
    let quiet = pass(&mut matchmaker);
    assert_eq!(quiet.report.open_requests, 0);
    assert!(quiet.report.suggestions.is_empty() && quiet.report.introductions.is_empty());

    // From here on it is a normal order. The matchmaker has no part in it.
    customer.market.trade_listing(&listing, true).unwrap();
    let place = |address: &str| json!({"label":"","address":address});
    customer.command(json!({"type":"request_order","listing_id":listing,
        "delivery_request":{"pickup":place("Synthetic Shop 1"),"destination":place(HOME)}}));
    until("the order", || {
        second.state()["orders"][0]["deliveryRequest"]["destination"]["address"] == HOME
    });
    pass(&mut matchmaker);
    matchmaker.close();
    let matchmaker = Market::open(home.path(), &secret(&keys), false).unwrap();
    let everything: Value = serde_json::from_str(&matchmaker.snapshot().unwrap()).unwrap();
    assert_eq!(everything["orders"], json!([]));
    assert!(!everything.to_string().contains("Synthetic"));
    matchmaker.shutdown();
    let memory = std::fs::read_to_string(home.path().join("matchmaker.json")).unwrap();
    assert!(!memory.contains(PICKUP) && !memory.contains(&secret(&keys)));

    // The server between them saw none of it either.
    for private in [
        PICKUP,
        DESTINATION,
        "Synthetic",
        "Closest free",
        "private-match",
    ] {
        assert!(!relay.saw(private), "{private}");
    }
    for person in [customer, first, second] {
        person.market.shutdown();
        assert!(!relay.saw(&secret(&person.keys)));
        drop(person.dir);
    }
}

#[test]
fn a_customer_hears_when_nobody_suitable_is_available() {
    let relay = Relay::start();
    let (home, keys) = profile(&relay);
    let helper = runner::set_up(home.path(), &secret(&keys), &[]).unwrap();
    let [customer, courier_only] = [(); 2].map(|_| Person::join(&relay));
    courier_only.post_courier_listing("8");
    customer.share(&helper, "request", request(Mode::Ride));
    courier_only.share(&helper, "offer", courier("ud9wr6"));
    let rules = Rules {
        patience_seconds: 3,
        ..Rules::default()
    };
    let mut matchmaker = Runner::open(home.path(), &secret(&keys), true, rules).unwrap();
    until("an honest answer", || {
        let outcome = pass(&mut matchmaker);
        assert!(outcome.report.suggestions.is_empty());
        customer.was_told("Nobody offers this yet.") && outcome.report.available_providers == 1
    });
    assert!(customer.questions().is_empty());
    assert!(courier_only.questions().is_empty());
    assert!(!courier_only.was_told(""));
    matchmaker.close();
    customer.market.shutdown();
    courier_only.market.shutdown();
}

#[test]
fn the_command_line_sets_up_a_profile_and_defaults_to_a_dry_run() {
    let relay = Relay::start();
    let folder = tempfile::tempdir().unwrap();
    let dir = folder.path().join("matchmaker");
    let keys = Keys::generate();
    let run = |args: &[&str], key: Option<&Keys>| {
        let mut program = Command::new(env!("CARGO_BIN_EXE_iris-market-matcher"));
        program.args(args).env_remove("IRIS_MARKET_SECRET_KEY");
        if let Some(key) = key {
            program.env("IRIS_MARKET_SECRET_KEY", secret(key));
        }
        let output = program.output().unwrap();
        assert!(!String::from_utf8_lossy(&output.stderr).contains(&secret(&keys)));
        (
            output.status.success(),
            serde_json::from_slice::<Value>(&output.stdout).unwrap_or_default(),
        )
    };
    let profile = dir.to_str().unwrap();
    assert!(!run(&["setup", profile, "--server", &relay.url], None).0);
    assert!(!run(&["run", profile, "--wait", "0"], Some(&keys)).0);
    let (_, made) = run(&["setup", profile, "--server", &relay.url], Some(&keys));
    let name = keys.public_key().to_bech32().unwrap();
    assert_eq!(made, json!({"matchmaker":name}));
    let (done, outcome) = run(&["run", profile, "--wait", "0"], Some(&keys));
    assert!(done);
    assert_eq!(outcome["dry_run"], true);
    assert_eq!(outcome["open_requests"], 0);
    let (_, sent) = run(&["run", profile, "--send", "--wait", "0"], Some(&keys));
    assert_eq!(sent["dry_run"], false);
    let (_, area) = run(&["area", "60.1699", "24.9384"], None);
    assert_eq!(area, json!({"area":"ud9wr3"}));
}

#[test]
fn servers_are_chosen_once_for_a_new_profile() {
    let relay = Relay::start();
    let dir = tempfile::tempdir().unwrap();
    let key = secret(&Keys::generate());
    let servers = [relay.url.clone()];
    assert!(Runner::open(dir.path(), &key, false, Rules::default()).is_err());
    assert!(runner::set_up(dir.path(), &key, &["ws://relay.example".into()]).is_err());
    runner::set_up(dir.path(), &key, &servers).unwrap();
    assert!(runner::set_up(dir.path(), &key, &servers).is_err());
    // Without servers it can be repeated, for example after a failed first try.
    runner::set_up(dir.path(), &key, &[]).unwrap();
    let market = Market::open(dir.path(), &key, false).unwrap();
    let state: Value = serde_json::from_str(&market.snapshot().unwrap()).unwrap();
    assert_eq!(state["settings"]["relays"], json!(servers));
    assert_eq!(state["settings"]["send_read_receipts"], false);
    assert!(state["private_matching"].is_object());
    market.shutdown();
}
