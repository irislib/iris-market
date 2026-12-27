//! The matching rules, without any profile or network.
use iris_market_core::service_area::{self, Geometry, Point, ServiceAreas};
use iris_market_matcher::engine::*;
use std::{collections::BTreeSet, time::Instant};

const NOW: u64 = 1_800_000_000;
const HOUR: u64 = 3600;
const CENTRE: Point = [24.94, 60.17];

/// Kilometres east and north of the centre.
fn at(east: f64, north: f64) -> Point {
    [CENTRE[0] + east / 55.3, CENTRE[1] + north / 111.2]
}
fn hours(from: u64, until: u64) -> Window {
    Window {
        from: NOW + from * HOUR,
        until: NOW + until * HOUR,
    }
}
fn eur(amount: f64) -> Option<Price> {
    Some(Price {
        amount,
        currency: "EUR".into(),
    })
}
fn around(point: Point, km: f64) -> ServiceAreas {
    let area = service_area::circle(point, km).unwrap();
    ServiceAreas {
        pickup: area.clone(),
        destination: area,
    }
}
fn request(id: &str) -> Request {
    Request {
        id: id.into(),
        customer: format!("customer of {id}"),
        mode: Mode::Delivery,
        pickup: CENTRE,
        destination: at(3.0, 0.0),
        window: hours(0, 4),
        expires_at: NOW + 48 * HOUR,
        offered: eur(10.0),
        waiting_since: NOW,
    }
}
fn provider(id: &str, east: f64) -> Provider {
    Provider {
        id: id.into(),
        services: vec![Service {
            mode: Mode::Delivery,
            areas: around(CENTRE, 20.0),
            price: eur(10.0),
        }],
        near: at(east, 0.0),
        available: hours(0, 12),
        expires_at: NOW + 48 * HOUR,
        free: true,
        rating: None,
        social_distance: None,
        jobs: vec![],
        recent: 0,
    }
}
fn input(requests: Vec<Request>, providers: Vec<Provider>) -> Input {
    Input {
        now: NOW,
        requests,
        providers,
        asked: BTreeSet::new(),
    }
}
fn pairs(plan: &Plan) -> Vec<(&str, &str)> {
    let mut pairs: Vec<_> = plan
        .suggestions
        .iter()
        .map(|s| (s.request.as_str(), s.provider.as_str()))
        .collect();
    pairs.sort();
    pairs
}
/// Who one request gets out of these providers.
fn winner(providers: Vec<Provider>) -> (String, String) {
    let plan = plan(&input(vec![request("r")], providers)).unwrap();
    let best = &plan.suggestions[0];
    assert_eq!(best.rank, 1);
    (best.provider.clone(), best.reason.clone())
}

#[test]
fn the_closest_free_courier_is_suggested_with_a_plain_reason() {
    let plan = plan(&input(
        vec![request("r")],
        vec![provider("far", 6.0), provider("near", 2.0)],
    ))
    .unwrap();
    assert_eq!(plan.suggestions.len(), 1);
    let best = &plan.suggestions[0];
    assert_eq!((best.provider.as_str(), best.rank), ("near", 1));
    assert_eq!(
        best.reason,
        "Closest free courier, about 2 km away. Asks 10 EUR."
    );
    assert_eq!(
        best.provider_reason,
        "Pickup is about 2 km away. The trip is about 3 km. They offer up to 10 EUR."
    );
}

#[test]
fn every_hard_rule_excludes_a_provider_and_explains_the_wait() {
    type Change = fn(&mut Request, &mut Provider);
    let cases: [(&str, Why, Change); 11] = [
        ("wrong mode", Why::NobodyYet, |r, _| r.mode = Mode::Ride),
        ("themselves", Why::NobodyYet, |r, p| {
            r.customer = p.id.clone()
        }),
        ("pickup outside", Why::OutsideAreas, |r, _| {
            r.pickup = at(30.0, 0.0)
        }),
        ("destination outside", Why::OutsideAreas, |r, _| {
            r.destination = at(0.0, 30.0)
        }),
        ("different times", Why::NoTime, |_, p| {
            p.available = hours(5, 9)
        }),
        ("too little time", Why::NoTime, |r, _| {
            r.window.until = NOW + 120
        }),
        ("leaves too early", Why::NoTime, |r, p| {
            r.window = hours(3, 6);
            p.available = Window {
                from: NOW,
                until: NOW + 3 * HOUR + 60,
            }
        }),
        ("busy", Why::Busy, |_, p| p.free = false),
        ("overlapping job", Why::Busy, |_, p| {
            p.jobs = vec![hours(3, 6)]
        }),
        ("one second of overlap", Why::Busy, |r, p| {
            p.jobs = vec![Window {
                from: r.window.until - 1,
                until: r.window.until + HOUR,
            }]
        }),
        (
            "price unknown is fine but asked is not",
            Why::AllAsked,
            |_, p| p.services[0].price = None,
        ),
    ];
    for (name, why, change) in cases {
        let (mut r, mut p) = (request("r"), provider("p", 1.0));
        change(&mut r, &mut p);
        let mut input = input(vec![r], vec![p]);
        if why == Why::AllAsked {
            assert_eq!(plan(&input).unwrap().suggestions.len(), 1);
            input.asked.insert(("r".into(), "p".into()));
        }
        let plan = plan(&input).unwrap();
        assert!(plan.suggestions.is_empty(), "{name}");
        assert_eq!(plan.waiting[0].why, why, "{name}");
        assert!(plan.set_aside.is_empty(), "{name}");
    }
    // A job that ends exactly when the next one starts is not an overlap.
    let mut p = provider("p", 1.0);
    p.jobs = vec![hours(4, 8)];
    let plan = plan(&input(vec![request("r")], vec![p])).unwrap();
    assert_eq!(plan.suggestions.len(), 1);
}

#[test]
fn expired_requests_and_offers_are_left_out() {
    let mut old = request("old");
    old.window = Window {
        from: NOW - 10,
        until: NOW,
    };
    let mut gone = provider("gone", 1.0);
    gone.expires_at = NOW;
    let plan = plan(&input(vec![old, request("r")], vec![gone])).unwrap();
    assert!(plan.suggestions.is_empty());
    let aside: Vec<_> = plan.set_aside.iter().map(|s| (&*s.id, s.why)).collect();
    assert_eq!(aside, [("old", "Expired"), ("gone", "Expired")]);
}

#[test]
fn price_rating_trust_and_a_fair_share_break_near_ties() {
    let with = |change: fn(&mut Provider)| {
        let mut other = provider("other", 2.2);
        change(&mut other);
        winner(vec![provider("a", 2.0), other])
    };
    assert_eq!(with(|_| {}).0, "a");
    let (who, reason) = with(|p| p.services[0].price = eur(6.0));
    assert_eq!(who, "other");
    assert_eq!(
        reason,
        "Cheapest free courier, about 2 km away. Asks 6 EUR."
    );
    let (who, reason) = with(|p| {
        p.rating = Some(Rating {
            average: 5.0,
            count: 40,
        })
    });
    assert_eq!(who, "other");
    assert!(reason.starts_with("Best rated free courier"), "{reason}");
    assert_eq!(with(|p| p.social_distance = Some(1)).0, "other");
    let mut often = provider("a", 2.0);
    often.recent = 3;
    assert_eq!(winner(vec![often, provider("other", 2.2)]).0, "other");
    // One perfect review is not worth a long detour.
    let mut far = provider("far", 9.0);
    far.rating = Some(Rating {
        average: 5.0,
        count: 1,
    });
    assert_eq!(winner(vec![provider("a", 2.0), far]).0, "a");
    // A higher price than offered is allowed, and said plainly.
    let mut dear = provider("dear", 0.5);
    dear.services[0].price = eur(12.5);
    assert_eq!(
        winner(vec![dear]).1,
        "Closest free courier, less than 1 km away. Asks 12.5 EUR, more than the 10 EUR you offered."
    );
}

#[test]
fn prices_in_different_currencies_are_not_compared() {
    let mut other = provider("other", 2.1);
    other.services[0].price = Some(Price {
        amount: 0.001,
        currency: "BTC".into(),
    });
    assert_eq!(winner(vec![provider("a", 2.0), other]).0, "a");
}

#[test]
fn everyone_gets_someone_instead_of_the_same_best_courier() {
    let requests = ["r1", "r2", "r3"].map(request).to_vec();
    let providers = vec![
        provider("c1", 0.5),
        provider("c2", 3.0),
        provider("c3", 6.0),
    ];
    let plan = plan(&input(requests.clone(), providers)).unwrap();
    let couriers: BTreeSet<_> = plan.suggestions.iter().map(|s| &s.provider).collect();
    assert_eq!(couriers.len(), 3);
    // Whoever did not get their best option still gets a true reason.
    let last = plan.suggestions.last().unwrap();
    assert_eq!(last.rank, 3);
    assert!(last.reason.starts_with("Closest free courier, about 6 km"));

    // The only courier who can help one person is not given to somebody with a choice.
    let mut remote = request("remote");
    remote.pickup = at(28.0, 0.0);
    remote.destination = at(26.0, 0.0);
    let mut both = provider("both", 0.1);
    both.services[0].areas = around(CENTRE, 40.0);
    let plan = plan_of(
        vec![request("r"), remote],
        vec![both, provider("city", 5.0)],
    );
    assert_eq!(pairs(&plan), [("r", "city"), ("remote", "both")]);
}
fn plan_of(requests: Vec<Request>, providers: Vec<Provider>) -> Plan {
    plan(&input(requests, providers)).unwrap()
}

#[test]
fn a_provider_gets_one_new_job_and_the_longest_wait_goes_first() {
    let mut patient = request("z");
    patient.waiting_since = NOW - 20 * 60;
    patient.pickup = at(1.5, 0.0);
    let plan = plan_of(vec![request("a"), patient], vec![provider("only", 0.0)]);
    assert_eq!(pairs(&plan), [("z", "only")]);
    assert_eq!(plan.waiting.len(), 1);
    assert_eq!(plan.waiting[0].request, "a");
    assert_eq!(plan.waiting[0].why, Why::OthersFirst);
}

#[test]
fn a_driver_and_courier_can_be_the_same_person_but_do_one_thing_at_a_time() {
    let mut p = provider("p", 1.0);
    p.services.push(Service {
        mode: Mode::Ride,
        areas: around(CENTRE, 20.0),
        price: eur(20.0),
    });
    let mut ride = request("ride");
    ride.mode = Mode::Ride;
    let plan = plan_of(vec![ride.clone()], vec![p.clone()]);
    assert_eq!(
        plan.suggestions[0].reason,
        "Closest free driver, about 1 km away. Asks 20 EUR, more than the 10 EUR you offered."
    );
    assert_eq!(
        plan_of(vec![ride, request("r")], vec![p]).suggestions.len(),
        1
    );
}

#[test]
fn the_same_people_in_any_order_give_the_same_plan() {
    let mut requests: Vec<_> = (0..12)
        .map(|n| {
            let mut r = request(&format!("r{n}"));
            r.pickup = at(f64::from(n % 4), f64::from(n % 3));
            r
        })
        .collect();
    let mut providers: Vec<_> = (0..9)
        .map(|n| provider(&format!("p{n}"), f64::from(n % 5)))
        .collect();
    let first = plan_of(requests.clone(), providers.clone());
    assert_eq!(first.suggestions.len(), 9);
    for _ in 0..5 {
        requests.rotate_left(5);
        providers.rotate_left(2);
        providers.swap(0, 3);
        assert_eq!(plan_of(requests.clone(), providers.clone()), first);
    }
}

#[test]
fn bad_input_is_set_aside_and_never_stops_the_others() {
    let bad_request = |id: &str, change: fn(&mut Request)| {
        let mut r = request(id);
        change(&mut r);
        r
    };
    let bad_provider = |id: &str, change: fn(&mut Provider)| {
        let mut p = provider(id, 0.0);
        change(&mut p);
        p
    };
    let requests = vec![
        request("good"),
        request("good"),
        bad_request("nan", |r| r.pickup = [f64::NAN, 60.0]),
        bad_request("infinite", |r| r.destination = [f64::INFINITY, 60.0]),
        bad_request("off the map", |r| r.pickup = [24.0, 91.0]),
        bad_request("backwards", |r| r.window = hours(4, 1)),
        bad_request("endless", |r| r.window.until = u64::MAX),
        bad_request("negative", |r| r.offered = eur(-1.0)),
        bad_request("nan price", |r| r.offered = eur(f64::NAN)),
        bad_request("huge price", |r| r.offered = eur(1e300)),
        bad_request("odd money", |r| {
            r.offered.as_mut().unwrap().currency = "E\u{202e}R".into()
        }),
        bad_request("nobody", |r| r.customer = String::new()),
        bad_request("\n", |_| {}),
    ];
    let square = |points: &[Point]| Geometry::Polygon(vec![points.to_vec()]);
    let mut broken = provider("broken area", 0.0);
    broken.services[0].areas.pickup = square(&[[24.0, 60.0], [f64::NAN, 60.0], [24.0, 60.0]]);
    let mut crossed = provider("crossed area", 0.0);
    crossed.services[0].areas.destination = square(&[
        [24.0, 60.0],
        [25.0, 61.0],
        [25.0, 60.0],
        [24.0, 61.0],
        [24.0, 60.0],
    ]);
    let providers = vec![
        provider("good", 1.0),
        broken,
        crossed,
        bad_provider("nowhere", |p| p.near = [f64::NAN, f64::NAN]),
        bad_provider("rated 900", |p| {
            p.rating = Some(Rating {
                average: 900.0,
                count: u32::MAX,
            })
        }),
        bad_provider("twice", |p| p.services.push(p.services[0].clone())),
        bad_provider("free money", |p| p.services[0].price = eur(-5.0)),
        bad_provider("too many jobs", |p| p.jobs = vec![hours(20, 21); 1000]),
        bad_provider("strange job", |p| p.jobs = vec![hours(2, 1)]),
    ];
    let (all_requests, all_providers) = (requests.len(), providers.len());
    let plan = plan_of(requests, providers);
    assert_eq!(pairs(&plan), [("good", "good")]);
    assert_eq!(
        plan.set_aside.len(),
        all_requests - 1 + all_providers - 1,
        "{:?}",
        plan.set_aside
    );
    assert!(plan.waiting.is_empty());

    // Extreme but valid numbers neither overflow nor win unfairly.
    let mut extreme = provider("extreme", 1.0);
    extreme.recent = u32::MAX;
    extreme.social_distance = Some(u32::MAX);
    extreme.services[0].price = eur(1e12);
    extreme.rating = Some(Rating {
        average: 1.0,
        count: u32::MAX,
    });
    let mut ancient = request("r");
    ancient.waiting_since = 0;
    ancient.offered = None;
    let providers = vec![extreme, provider("p", 9.0)];
    let plan = plan_of(vec![ancient.clone()], providers.clone());
    assert_eq!(pairs(&plan), [("r", "p")]);
    ancient.offered = eur(0.0);
    assert_eq!(plan_of(vec![ancient], providers).suggestions.len(), 1);
    assert!(plan_of(vec![], vec![]).suggestions.is_empty());
}

#[test]
fn too_many_people_are_refused_instead_of_blocking_the_machine() {
    let crowd: Vec<_> = (0..=MAX_PEOPLE).map(|n| request(&n.to_string())).collect();
    assert!(plan(&input(crowd, vec![])).is_err());
}

/// A small repeatable generator, so the load is the same every time.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, max: f64) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % 1_000_000) as f64 / 1_000_000.0 * max
    }
}

#[test]
fn a_hundred_requests_and_a_hundred_providers() {
    for (name, spread, radius, mostly_everyone) in [
        ("a region", 100.0, 25.0, 45),
        ("one city, everyone suits everyone", 20.0, 40.0, 100),
    ] {
        let mut dice = Dice(42);
        let place = |dice: &mut Dice| at(dice.roll(spread), dice.roll(spread));
        let requests: Vec<_> = (0..100)
            .map(|n| {
                let mut r = request(&format!("r{n}"));
                r.pickup = place(&mut dice);
                r.destination = [r.pickup[0] + 0.02, r.pickup[1] + 0.01];
                r.waiting_since = NOW - dice.roll(3600.0) as u64;
                r
            })
            .collect();
        let providers: Vec<_> = (0..100)
            .map(|n| {
                let mut p = provider(&format!("p{n}"), 0.0);
                p.near = place(&mut dice);
                p.services[0].areas = around(p.near, radius);
                p.services[0].price = eur(5.0 + dice.roll(10.0));
                p
            })
            .collect();
        let input = input(requests, providers);
        let plan = plan(&input).unwrap();
        let couriers: BTreeSet<_> = plan.suggestions.iter().map(|s| &s.provider).collect();
        assert_eq!(couriers.len(), plan.suggestions.len());
        assert_eq!(plan.suggestions.len() + plan.waiting.len(), 100);
        assert!(plan.suggestions.len() >= mostly_everyone, "{name}");
    }
}

#[test]
#[ignore = "large 1000x1000 matcher scale benchmark"]
fn a_thousand_requests_and_a_thousand_providers() {
    for (name, spread, radius, mostly_everyone) in [
        ("a region", 100.0, 15.0, 700),
        ("one city, everyone suits everyone", 20.0, 40.0, 1000),
    ] {
        let mut dice = Dice(42);
        let place = |dice: &mut Dice| at(dice.roll(spread), dice.roll(spread));
        let requests: Vec<_> = (0..1000)
            .map(|n| {
                let mut r = request(&format!("r{n}"));
                r.pickup = place(&mut dice);
                r.destination = [r.pickup[0] + 0.02, r.pickup[1] + 0.01];
                r.waiting_since = NOW - dice.roll(3600.0) as u64;
                r
            })
            .collect();
        let providers: Vec<_> = (0..1000)
            .map(|n| {
                let mut p = provider(&format!("p{n}"), 0.0);
                p.near = place(&mut dice);
                p.services[0].areas = around(p.near, radius);
                p.services[0].price = eur(5.0 + dice.roll(10.0));
                p
            })
            .collect();
        let input = input(requests, providers);
        let started = Instant::now();
        let plan = plan(&input).unwrap();
        let took = started.elapsed();
        let couriers: BTreeSet<_> = plan.suggestions.iter().map(|s| &s.provider).collect();
        assert_eq!(couriers.len(), plan.suggestions.len());
        assert_eq!(plan.suggestions.len() + plan.waiting.len(), 1000);
        assert!(plan.suggestions.len() >= mostly_everyone, "{name}");
        println!(
            "{name}: {} suggestions from 1000 requests and 1000 providers in {took:?}",
            plan.suggestions.len()
        );
        // Generous: an unoptimised build on a busy machine.
        assert!(took.as_secs() < 120, "{name} took {took:?}");
    }
}
