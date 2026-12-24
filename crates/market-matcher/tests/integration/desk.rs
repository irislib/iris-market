//! What the matchmaker does over time, with a stand-in for the private mailbox.
use iris_market_core::{messaging::private_matches::Side, service_area};
use iris_market_matcher::{
    desk::{Action, Desk, Entry, Known, Listed, Mailbox, Note, Pair, Report, Rules},
    engine::{Mode, Price, Service},
    text,
};
use std::collections::BTreeMap;
use uuid::Uuid;

/// 2026-12-24 12:00 UTC.
const NOON: u64 = 1_798_113_600;
const MINUTE: u64 = 60;
const REQUEST: &str = "Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR";
const LATER: &str = "Delivery from ud9wr3 to ud9wq8, 2026-12-24 18:00 to 20:00 UTC";
const NEAR: &str = "Courier near ud9wr3, 2026-12-24 12:00 to 22:00 UTC, share my listing";
const FARTHER: &str = "Courier near ud9wqb, 2026-12-24 12:00 to 22:00 UTC";

struct World {
    desk: Desk,
    mailbox: Mailbox,
    known: BTreeMap<String, Known>,
    now: u64,
    notes: Vec<Note>,
    /// Every pair that was really asked, as people.
    asked: Vec<(String, String)>,
    shown: Vec<(Uuid, String)>,
}
impl World {
    fn new() -> Self {
        Self {
            desk: Desk::default(),
            mailbox: Mailbox::default(),
            known: BTreeMap::new(),
            now: NOON,
            notes: vec![],
            asked: vec![],
            shown: vec![],
        }
    }
    fn share(&mut self, peer: &str, side: Side, summary: &str) -> Uuid {
        let id = Uuid::new_v4();
        self.mailbox.received.insert(
            id,
            Entry {
                peer: peer.into(),
                side,
                summary: summary.into(),
                expires_at: self.now + 7 * 86_400,
            },
        );
        id
    }
    fn ask(&mut self, peer: &str, summary: &str) -> Uuid {
        self.share(peer, Side::Request, summary)
    }
    /// A courier with a public listing that covers the whole city.
    fn offer(&mut self, peer: &str, summary: &str) -> Uuid {
        let area = service_area::circle(text::point("ud9wr3").unwrap(), 30.0).unwrap();
        let service = Service {
            mode: Mode::Delivery,
            areas: service_area::ServiceAreas {
                pickup: area.clone(),
                destination: area,
            },
            price: Some(Price {
                amount: 8.0,
                currency: "EUR".into(),
            }),
        };
        self.known.insert(
            peer.into(),
            Known {
                listings: vec![Listed {
                    id: format!("{peer}:listing"),
                    service,
                }],
                ..Known::default()
            },
        );
        self.share(peer, Side::Offer, summary)
    }
    fn withdraw(&mut self, id: Uuid) {
        self.mailbox.received.remove(&id);
        self.mailbox.pairs.retain(|_, p| !p.entries.contains(&id));
    }
    fn vote(&mut self, entry: Uuid, accept: bool) {
        let pair = self
            .mailbox
            .pairs
            .values_mut()
            .find(|p| p.entries.contains(&entry) && p.votes[side(p, entry)].is_none())
            .expect("a suggestion to answer");
        let side = side(pair, entry);
        pair.votes[side] = Some(accept);
    }
    fn plan(&mut self) -> (Vec<Action>, Report) {
        let step = self
            .desk
            .step(&self.mailbox, &self.known, self.now, Rules::default())
            .unwrap();
        self.restart();
        (step.actions, step.report)
    }
    /// Only what was saved survives.
    fn restart(&mut self) {
        let saved = serde_json::to_string(&self.desk).unwrap();
        self.desk = serde_json::from_str(&saved).unwrap();
    }
    /// Behaves like the core: refuses repeated pairs and early introductions.
    fn act(&mut self, actions: Vec<Action>) {
        for action in actions {
            match action {
                Action::Suggest {
                    request,
                    offer,
                    notes,
                } => {
                    let entries = [request, offer];
                    assert!(
                        !self.mailbox.pairs.values().any(|p| p.entries == entries),
                        "the same suggestion twice"
                    );
                    let [customer, provider] =
                        entries.map(|id| self.mailbox.received[&id].peer.clone());
                    assert_eq!([&notes[0].peer, &notes[1].peer], [&customer, &provider]);
                    self.asked.push((customer, provider));
                    self.mailbox.pairs.insert(
                        Uuid::new_v4(),
                        Pair {
                            entries,
                            votes: [None, None],
                            introduced: false,
                        },
                    );
                    self.notes.extend(notes);
                }
                Action::Introduce { proposal } => {
                    let pair = self.mailbox.pairs.get_mut(&proposal).unwrap();
                    assert_eq!(pair.votes, [Some(true), Some(true)]);
                    assert!(!pair.introduced);
                    pair.introduced = true;
                }
                Action::ShowListing {
                    job,
                    request,
                    listing,
                } => {
                    self.shown.push((request, listing));
                    self.desk.listing_shown(&job);
                }
                Action::Tell(note) => self.notes.push(note),
            }
        }
    }
    fn step(&mut self) -> Report {
        let (actions, report) = self.plan();
        self.act(actions);
        report
    }
    fn wait(&mut self, minutes: u64) -> Report {
        self.now += minutes * MINUTE;
        self.step()
    }
    fn asked(&self) -> Vec<(&str, &str)> {
        self.asked
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect()
    }
    fn told(&self, peer: &str, words: &str) -> usize {
        self.notes
            .iter()
            .filter(|n| n.peer == peer && n.text.contains(words))
            .count()
    }
}
fn side(pair: &Pair, entry: Uuid) -> usize {
    usize::from(pair.entries[1] == entry)
}

#[test]
fn a_decline_moves_on_and_two_yeses_introduce() {
    let mut w = World::new();
    let request = w.ask("customer", REQUEST);
    let first = w.offer("near", NEAR);
    let second = w.offer("farther", FARTHER);
    let report = w.step();
    assert_eq!(w.asked(), [("customer", "near")]);
    assert_eq!(report.suggestions[0].rank, 1);
    assert_eq!(w.told("customer", "Closest free courier"), 1);
    assert_eq!(w.told("near", "show them your public listing"), 1);
    // Waiting for answers changes nothing and says nothing.
    let quiet = w.notes.len();
    assert_eq!(w.wait(1).awaiting_answers, 1);
    assert_eq!(w.notes.len(), quiet);

    w.vote(request, true);
    w.vote(first, false);
    w.step();
    assert_eq!(w.asked(), [("customer", "near"), ("customer", "farther")]);
    assert_eq!(w.told("customer", "did not go ahead"), 1);
    assert_eq!(w.told("near", "did not go ahead"), 0);
    assert_eq!(w.told("farther", "listing"), 0);

    w.vote(second, true);
    assert!(w.step().introductions.is_empty());
    // One yes is not enough, and an old yes to someone else does not count.
    w.vote(request, true);
    assert_eq!(w.step().introductions, [request]);
    for _ in 0..3 {
        w.wait(20);
    }
    assert_eq!(w.told("customer", "You are introduced"), 1);
    assert_eq!(w.told("farther", "You are introduced"), 1);
    // This courier did not agree to share a listing.
    assert!(w.shown.is_empty());
    assert_eq!(w.told("customer", "Ask them for their listing"), 1);
    assert_eq!(w.asked.len(), 2);
}

#[test]
fn a_listing_is_shown_once_and_only_after_both_agree() {
    let mut w = World::new();
    let request = w.ask("customer", REQUEST);
    let offer = w.offer("near", NEAR);
    w.step();
    w.vote(offer, true);
    w.vote(request, true);
    w.step();
    assert!(w.shown.is_empty());
    for _ in 0..3 {
        w.step();
    }
    assert_eq!(w.shown, [(request, "near:listing".to_string())]);
    assert_eq!(w.told("customer", "Open their listing"), 1);
}

#[test]
fn no_answer_in_time_asks_someone_else_and_a_late_yes_changes_nothing() {
    let mut w = World::new();
    let request = w.ask("customer", REQUEST);
    let slow = w.offer("near", NEAR);
    w.offer("farther", FARTHER);
    w.step();
    w.vote(request, true);
    w.wait(9);
    assert_eq!(w.asked.len(), 1);
    w.wait(1);
    assert_eq!(w.asked(), [("customer", "near"), ("customer", "farther")]);
    w.vote(slow, true);
    let report = w.step();
    assert!(report.introductions.is_empty());
    assert!(w.mailbox.pairs.values().all(|p| !p.introduced));
    assert_eq!(w.told("near", "did not go ahead"), 1);
    // Everyone suitable was asked. The customer hears that once.
    w.wait(10);
    w.wait(10);
    assert_eq!(w.told("customer", "Everyone suitable was already asked"), 1);
    assert_eq!(w.asked.len(), 2);
}

#[test]
fn a_crash_before_or_after_sending_never_asks_twice() {
    let mut w = World::new();
    w.ask("customer", REQUEST);
    w.offer("near", NEAR);
    // Saved, then stopped before anything was sent: it is sent after the restart.
    let (unsent, _) = w.plan();
    assert_eq!(unsent.len(), 1);
    let (actions, _) = w.plan();
    assert_eq!(actions, unsent);
    // Sent, then stopped before anything else was saved.
    w.act(actions);
    for _ in 0..3 {
        w.restart();
        w.step();
    }
    assert_eq!(w.asked, [("customer".to_string(), "near".to_string())]);
    // Even without its file, the mailbox shows what is pending.
    w.desk = Desk::default();
    let report = w.step();
    assert_eq!((report.awaiting_answers, w.asked.len()), (1, 1));
}

#[test]
fn sharing_again_does_not_bring_back_a_declined_match() {
    let mut w = World::new();
    w.ask("customer", REQUEST);
    let offer = w.offer("near", NEAR);
    w.step();
    w.vote(offer, false);
    w.step();
    w.withdraw(offer);
    w.offer("near", FARTHER);
    w.wait(1);
    w.wait(60);
    assert_eq!(w.asked.len(), 1);
    // A new request is a new question.
    w.ask("someone else", REQUEST);
    w.step();
    assert_eq!(w.asked[1], ("someone else".into(), "near".into()));
}

#[test]
fn a_provider_never_gets_overlapping_jobs_even_after_the_request_is_gone() {
    let mut w = World::new();
    let request = w.ask("first", REQUEST);
    let offer = w.offer("near", NEAR);
    w.step();
    w.ask("second", REQUEST);
    w.wait(1);
    assert_eq!(w.asked(), [("first", "near")]);
    w.vote(offer, true);
    w.vote(request, true);
    w.step();
    w.step();
    w.withdraw(request);
    w.withdraw(offer);
    w.offer("near", NEAR);
    w.wait(30);
    assert_eq!(w.asked.len(), 1);
    assert_eq!(w.told("second", "busy at that time"), 1);
    // The next free time is fine.
    w.ask("third", LATER);
    w.step();
    assert_eq!(w.asked[1], ("third".into(), "near".into()));
}

#[test]
fn withdrawing_closes_the_question_and_frees_the_courier() {
    let mut w = World::new();
    let request = w.ask("first", REQUEST);
    let offer = w.offer("near", NEAR);
    w.step();
    w.vote(offer, true);
    w.step();
    w.withdraw(request);
    let next = w.ask("second", REQUEST);
    let report = w.step();
    assert_eq!(report.suggestions[0].request, next);
    assert_eq!(w.told("near", "did not go ahead"), 1);
    // Whoever withdrew hears nothing more.
    assert_eq!(w.told("first", ""), 1);
}

#[test]
fn nobody_suitable_is_said_once_and_a_later_courier_is_still_found() {
    let mut w = World::new();
    let ride = w.ask(
        "customer",
        "Ride from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC",
    );
    w.offer("near", NEAR);
    let report = w.step();
    assert_eq!(report.waiting[0].request, ride.to_string());
    assert!(w.notes.is_empty(), "too early to say so");
    for _ in 0..5 {
        w.wait(1);
    }
    assert_eq!(w.told("customer", "Nobody offers this yet."), 1);
    assert_eq!(w.notes.len(), 1);
    let driver = w.offer("driver", &NEAR.replace("Courier", "Driver"));
    // Known only as a courier: the public listing decides, not the shared line.
    w.step();
    assert!(w.asked.is_empty());
    assert_eq!(w.told("driver", "could not find your public"), 1);
    let listed = &mut w.known.get_mut("driver").unwrap().listings[0];
    listed.service.mode = Mode::Ride;
    w.step();
    assert_eq!(w.asked(), [("customer", "driver")]);
    assert!(w.mailbox.received.contains_key(&driver));
}

#[test]
fn private_words_are_neither_passed_on_nor_reported() {
    let mut w = World::new();
    let secret = "Delivery from 12 Example Street to ud9wq8, ring Alex";
    w.ask("customer", secret);
    w.share("near", Side::Offer, "Courier, call +358 40 000 0000");
    w.offer("farther", FARTHER);
    let mut reports = String::new();
    for _ in 0..4 {
        reports += &serde_json::to_string(&w.wait(5)).unwrap();
    }
    assert!(w.asked.is_empty());
    assert_eq!(w.told("customer", "one fixed form"), 1);
    assert_eq!(w.told("near", "one fixed form"), 1);
    assert_eq!(w.notes.len(), 2);
    let saved = serde_json::to_string(&w.desk).unwrap();
    for text in [&reports, &saved] {
        for private in ["Example", "Alex", "+358", "customer", "ud9w", "farther"] {
            assert!(!text.contains(private), "{private} in {text}");
        }
    }
}

#[test]
fn one_person_cannot_tie_up_every_courier() {
    let mut w = World::new();
    for _ in 0..10 {
        w.ask("greedy", REQUEST);
    }
    for n in 0..10 {
        w.offer(&format!("courier {n}"), NEAR);
    }
    w.step();
    w.step();
    assert_eq!(w.asked.len(), 3);
    w.ask("patient", REQUEST);
    w.step();
    assert_eq!(w.asked[3].0, "patient");
}

#[test]
fn a_crowd_is_asked_a_few_at_a_time_and_a_full_mailbox_is_reported() {
    let mut w = World::new();
    for n in 0..60 {
        w.ask(&format!("customer {n}"), REQUEST);
        w.offer(&format!("courier {n}"), NEAR);
    }
    for expected in [20, 40, 60, 60] {
        assert!(!w.step().mailbox_full);
        assert_eq!(w.asked.len(), expected);
    }
    // Unanswered suggestions stay in the market's mailbox until the entries end.
    for _ in 0..20 {
        w.wait(10);
    }
    assert!(w.wait(10).mailbox_full);
    assert_eq!(w.mailbox.pairs.len(), 128);
    assert_eq!(w.asked.len(), 128);
}

#[test]
fn finished_requests_are_forgotten() {
    let mut w = World::new();
    let request = w.ask("customer", REQUEST);
    let offer = w.offer("near", NEAR);
    w.step();
    w.vote(offer, true);
    w.vote(request, true);
    w.step();
    w.step();
    w.withdraw(request);
    w.withdraw(offer);
    w.wait(3 * 24 * 60);
    assert_eq!(w.desk, Desk::default());
}
