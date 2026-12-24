//! The matchmaker's memory: who was asked, what they answered, and what happens next.
//!
//! Each step compares the private mailbox with this memory and returns the actions to take. The
//! caller saves the memory before acting, so a restart never repeats a suggestion.
use crate::{
    engine::{self, Mode, Rating, Service, Why, Window},
    text,
};
use anyhow::Result;
use iris_market_core::messaging::private_matches::Side;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

const DAY: u64 = 86_400;
/// Open requests one person can have at a time, so nobody ties up every courier.
const MAX_PER_PERSON: usize = 3;
/// The market keeps this many suggestions, each until its request or offer ends.
const MAX_PAIRS: usize = 128;
/// New suggestions in one step. Each is four messages, and the market queues 256.
const MAX_NEW: usize = 20;

const UNREADABLE: &str = "I can only match requests written in one fixed form. For example: \
    \"Delivery from ud9wr3 to ud9wq8, 2026-12-24 14:00 to 18:00 UTC, up to 12 EUR\" or \
    \"Courier near ud9wr3, 2026-12-24 09:00 to 20:00 UTC, share my listing\". \
    A request can span up to 24 hours. \
    I did not pass your text on to anyone.";
const NO_LISTING: &str = "I could not find your public courier or driver listing with service \
    areas. Post one, and I will start looking for requests for you.";
const CLOSED: &str = "That match did not go ahead. You have nothing more to do for it.";
const KEEP_LOOKING: &str =
    "I will keep looking until your request ends. You can withdraw it at any time.";

/// What the matchmaker's private mailbox holds. Other private data is never read.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Mailbox {
    pub received: BTreeMap<Uuid, Entry>,
    pub pairs: BTreeMap<Uuid, Pair>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct Entry {
    pub peer: String,
    pub side: Side,
    pub summary: String,
    pub expires_at: u64,
}
#[derive(Clone, Debug, Deserialize)]
pub struct Pair {
    pub entries: [Uuid; 2],
    pub votes: [Option<bool>; 2],
    pub introduced: bool,
}

/// What is publicly known about a provider who asked for help.
#[derive(Clone, Debug, Default)]
pub struct Known {
    pub listings: Vec<Listed>,
    pub rating: Option<Rating>,
    pub social_distance: Option<u32>,
}
/// A public listing and the service it offers.
#[derive(Clone, Debug)]
pub struct Listed {
    pub id: String,
    pub service: Service,
}

#[derive(Clone, Copy, Debug)]
pub struct Rules {
    /// How long both people have to answer before someone else is asked.
    pub answer_seconds: u64,
    /// How long to look before saying that nobody suitable is available.
    pub patience_seconds: u64,
}
impl Default for Rules {
    fn default() -> Self {
        Self {
            answer_seconds: 600,
            patience_seconds: 60,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    pub peer: String,
    pub text: String,
}
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    /// Ask both sides, then tell each why.
    Suggest {
        request: Uuid,
        offer: Uuid,
        notes: [Note; 2],
    },
    Introduce {
        proposal: Uuid,
    },
    /// Show the customer the provider's public listing, which the provider agreed to.
    ShowListing {
        job: String,
        request: Uuid,
        listing: String,
    },
    Tell(Note),
}

/// Safe to print or log: no names, keys, places or private text.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Report {
    pub open_requests: usize,
    pub available_providers: usize,
    pub unreadable: usize,
    pub without_listing: usize,
    pub not_looked_up_yet: usize,
    pub awaiting_answers: usize,
    /// No new suggestions fit until older requests or offers end.
    pub mailbox_full: bool,
    pub suggestions: Vec<Suggested>,
    pub introductions: Vec<Uuid>,
    pub waiting: Vec<engine::Waiting>,
}
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Suggested {
    pub request: Uuid,
    pub offer: Uuid,
    pub rank: usize,
    pub reason: String,
}

/// What to do now, and what to say about it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Step {
    pub actions: Vec<Action>,
    pub report: Report,
}
impl Step {
    fn tell(&mut self, entry: &Entry, text: &str) {
        self.actions.push(Action::Tell(Note {
            peer: entry.peer.clone(),
            text: text.to_owned(),
        }));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Stage {
    /// Saved before asking. After a crash the mailbox tells whether it was sent.
    Sending,
    Asked,
    Introduced,
    /// Declined, unanswered or withdrawn. A late answer does not reopen it.
    Closed,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    request: Uuid,
    offer: Uuid,
    provider: String,
    window: Window,
    asked_at: u64,
    stage: Stage,
    /// Customer first, then provider.
    agreed: [bool; 2],
    told: [bool; 2],
    listing_shown: bool,
}
impl Job {
    fn holds_provider(&self) -> bool {
        self.stage != Stage::Closed
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Topic {
    Unreadable,
    NoListing,
    Nobody,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    at: u64,
    told: BTreeSet<Topic>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Desk {
    seen: BTreeMap<Uuid, Seen>,
    /// By request and provider, so nobody is asked twice about the same request.
    jobs: BTreeMap<String, Job>,
}

fn job_key(request: &Uuid, provider: &str) -> String {
    format!("{request}/{provider}")
}

impl Desk {
    pub fn step(
        &mut self,
        mailbox: &Mailbox,
        known: &BTreeMap<String, Known>,
        now: u64,
        rules: Rules,
    ) -> Result<Step> {
        let mut step = Step::default();
        self.remember(mailbox, now);
        self.follow_up(mailbox, now, rules, &mut step);
        self.finish(mailbox, known, &mut step);
        let requests = self.open_requests(mailbox, now, &mut step);
        let (providers, offers) = self.open_providers(mailbox, known, now, &mut step);
        step.report.open_requests = requests.len();
        step.report.available_providers = providers.len();
        let plan = engine::plan(&engine::Input {
            now,
            asked: self
                .jobs
                .values()
                .map(|job| (job.request.to_string(), job.provider.clone()))
                .collect(),
            requests,
            providers,
        })?;
        let room = MAX_PAIRS.saturating_sub(mailbox.pairs.len());
        step.report.mailbox_full = room < plan.suggestions.len();
        for suggestion in plan.suggestions.iter().take(room.min(MAX_NEW)) {
            let entries = [suggestion.request.parse()?, offers[&suggestion.provider]];
            self.suggest(mailbox, entries, suggestion, now, &mut step);
        }
        for waiting in &plan.waiting {
            self.nobody(mailbox, waiting, now, rules, &mut step)?;
        }
        step.report.waiting = plan.waiting;
        step.report.awaiting_answers = self
            .jobs
            .values()
            .filter(|job| job.stage == Stage::Asked)
            .count();
        Ok(step)
    }

    /// The customer can now open the listing, so it is not sent again.
    pub fn listing_shown(&mut self, job: &str) {
        if let Some(job) = self.jobs.get_mut(job) {
            job.listing_shown = true;
        }
    }

    fn remember(&mut self, mailbox: &Mailbox, now: u64) {
        self.seen.retain(|id, _| mailbox.received.contains_key(id));
        for id in mailbox.received.keys() {
            self.seen.entry(*id).or_insert(Seen {
                at: now,
                told: BTreeSet::new(),
            });
        }
        // A promised time stays promised even when the request itself is gone.
        self.jobs.retain(|_, job| {
            mailbox.received.contains_key(&job.request)
                || now < job.asked_at.saturating_add(DAY)
                || job.holds_provider() && now < job.window.until
        });
        self.adopt(mailbox, now);
    }

    /// Pairs this memory does not hold: suggested by hand in the app, or its file was lost.
    fn adopt(&mut self, mailbox: &Mailbox, now: u64) {
        for pair in mailbox.pairs.values() {
            let find = |side: Side| {
                pair.entries
                    .iter()
                    .find_map(|id| Some((id, mailbox.received.get(id).filter(|e| e.side == side)?)))
            };
            let (Some((request, wanted)), Some((offer, provider))) =
                (find(Side::Request), find(Side::Offer))
            else {
                continue;
            };
            let Some(ask) = text::ask(&wanted.summary) else {
                continue;
            };
            let known = self
                .jobs
                .entry(job_key(request, &provider.peer))
                .or_insert(Job {
                    request: *request,
                    offer: *offer,
                    provider: provider.peer.clone(),
                    window: ask.window,
                    asked_at: now,
                    stage: Stage::Asked,
                    agreed: [false; 2],
                    told: [false; 2],
                    listing_shown: false,
                });
            if known.stage == Stage::Sending && known.offer == *offer {
                known.stage = Stage::Asked;
            }
        }
    }

    /// Reads the answers, and introduces two people once both agreed.
    fn follow_up(&mut self, mailbox: &Mailbox, now: u64, rules: Rules, step: &mut Step) {
        // Saved but never sent: both entries are still here, and the mailbox has no pair.
        self.jobs.retain(|_, job| {
            job.stage != Stage::Sending
                || !mailbox.received.contains_key(&job.request)
                || !mailbox.received.contains_key(&job.offer)
        });
        for job in self.jobs.values_mut() {
            let pair = mailbox
                .pairs
                .iter()
                .find(|(_, p)| p.entries.contains(&job.request) && p.entries.contains(&job.offer));
            let Some((proposal, pair)) = pair else {
                // Someone withdrew before the introduction.
                if job.stage != Stage::Introduced {
                    job.stage = Stage::Closed;
                }
                continue;
            };
            let votes = if pair.entries[0] == job.request {
                pair.votes
            } else {
                [pair.votes[1], pair.votes[0]]
            };
            job.agreed = votes.map(|vote| vote == Some(true));
            if job.stage != Stage::Asked {
                continue;
            }
            let waited = now.saturating_sub(job.asked_at);
            if pair.introduced {
                job.stage = Stage::Introduced;
            } else if now >= job.window.until || votes.contains(&Some(false)) {
                job.stage = Stage::Closed;
            } else if job.agreed == [true; 2] {
                // Introducing is retried for a while, because sending can fail.
                if waited < rules.answer_seconds.saturating_mul(2) {
                    step.actions.push(Action::Introduce {
                        proposal: *proposal,
                    });
                    step.report.introductions.push(job.request);
                } else {
                    job.stage = Stage::Closed;
                }
            } else if waited >= rules.answer_seconds {
                job.stage = Stage::Closed;
            }
        }
    }

    /// Tells each person once how it ended, and shows the listing they can order from.
    fn finish(&mut self, mailbox: &Mailbox, known: &BTreeMap<String, Known>, step: &mut Step) {
        for (key, job) in &mut self.jobs {
            let introduced = job.stage == Stage::Introduced;
            let entries = [job.request, job.offer].map(|id| mailbox.received.get(&id));
            let listing = match entries {
                [Some(request), Some(offer)] if introduced => shared_listing(request, offer, known),
                _ => None,
            };
            if let Some(listing) = &listing
                && !job.listing_shown
            {
                step.actions.push(Action::ShowListing {
                    job: key.clone(),
                    request: job.request,
                    listing: listing.clone(),
                });
            }
            for (side, entry) in entries.into_iter().enumerate() {
                let closed = job.stage == Stage::Closed && job.agreed[side];
                // Only people whose entry is still here want to hear more.
                if let Some(entry) = entry
                    && !job.told[side]
                    && (introduced || closed)
                {
                    job.told[side] = true;
                    let text = if introduced {
                        introduced_text(side == 0, listing.is_some())
                    } else {
                        CLOSED
                    };
                    step.tell(entry, text);
                }
            }
        }
    }

    fn open_requests(
        &mut self,
        mailbox: &Mailbox,
        now: u64,
        step: &mut Step,
    ) -> Vec<engine::Request> {
        let mut asks = Vec::new();
        for (id, entry) in current(mailbox, Side::Request, now) {
            match text::ask(&entry.summary) {
                Some(ask) => asks.push((self.seen[id].at, id, entry, ask)),
                None => self.unreadable(id, entry, step),
            }
        }
        asks.sort_by_key(|(at, id, ..)| (*at, *id));
        let mut per_person: BTreeMap<&str, usize> = BTreeMap::new();
        let mut open = Vec::new();
        for (at, id, entry, ask) in asks {
            let stage = self
                .jobs
                .values()
                .find(|job| job.request == *id && job.holds_provider())
                .map(|job| job.stage);
            if ask.window.until <= now || stage == Some(Stage::Introduced) {
                continue;
            }
            let count = per_person.entry(&entry.peer).or_default();
            *count += 1;
            let places = text::point(&ask.pickup).zip(text::point(&ask.destination));
            if *count > MAX_PER_PERSON || stage.is_some() {
                continue;
            }
            if let Some((pickup, destination)) = places {
                open.push(engine::Request {
                    id: id.to_string(),
                    customer: entry.peer.clone(),
                    mode: ask.mode,
                    pickup,
                    destination,
                    window: ask.window,
                    expires_at: entry.expires_at,
                    offered: ask.offered,
                    waiting_since: at,
                });
            }
        }
        open
    }

    /// Everyone who can be asked, and the entry each of them shared last.
    fn open_providers(
        &mut self,
        mailbox: &Mailbox,
        known: &BTreeMap<String, Known>,
        now: u64,
        step: &mut Step,
    ) -> (Vec<engine::Provider>, BTreeMap<String, Uuid>) {
        let mut latest: BTreeMap<&str, (u64, &Uuid, &Entry, text::Offer)> = BTreeMap::new();
        for (id, entry) in current(mailbox, Side::Offer, now) {
            let Some(offer) = text::offer(&entry.summary) else {
                self.unreadable(id, entry, step);
                continue;
            };
            let at = self.seen[id].at;
            let newer = latest
                .get(entry.peer.as_str())
                .is_none_or(|old| (old.0, old.1) < (at, id));
            if offer.window.until > now && newer {
                latest.insert(&entry.peer, (at, id, entry, offer));
            }
        }
        let (mut providers, mut offers) = (Vec::new(), BTreeMap::new());
        for (peer, (_, id, entry, offer)) in latest {
            let Some(facts) = known.get(peer) else {
                step.report.not_looked_up_yet += 1;
                continue;
            };
            let services: Vec<Service> =
                [(offer.delivers, Mode::Delivery), (offer.drives, Mode::Ride)]
                    .into_iter()
                    .filter(|(wanted, _)| *wanted)
                    .filter_map(|(_, mode)| Some(listing_for(facts, mode)?.service.clone()))
                    .collect();
            let Some(near) = text::point(&offer.near) else {
                continue;
            };
            if services.is_empty() {
                step.report.without_listing += 1;
                self.tell_once(id, entry, Topic::NoListing, NO_LISTING, step);
                continue;
            }
            let mine = || self.jobs.values().filter(|job| job.provider == peer);
            providers.push(engine::Provider {
                id: peer.to_owned(),
                services,
                near,
                available: offer.window,
                expires_at: entry.expires_at,
                free: true,
                rating: facts.rating,
                social_distance: facts.social_distance,
                jobs: mine()
                    .filter(|job| job.holds_provider() && job.window.until > now)
                    .map(|job| job.window)
                    .collect(),
                recent: mine()
                    .filter(|job| now < job.asked_at.saturating_add(DAY))
                    .count()
                    .try_into()
                    .unwrap_or(u32::MAX),
            });
            offers.insert(peer.to_owned(), *id);
        }
        (providers, offers)
    }

    /// `entries` are the request and the offer.
    fn suggest(
        &mut self,
        mailbox: &Mailbox,
        entries: [Uuid; 2],
        suggestion: &engine::Suggestion,
        now: u64,
        step: &mut Step,
    ) {
        let [request, offer] = entries;
        let [Some(wanted), Some(provider)] = entries.map(|id| mailbox.received.get(&id)) else {
            return;
        };
        let (Some(ask), Some(terms)) = (text::ask(&wanted.summary), text::offer(&provider.summary))
        else {
            return;
        };
        self.jobs.insert(
            job_key(&request, &provider.peer),
            Job {
                request,
                offer,
                provider: provider.peer.clone(),
                window: ask.window,
                asked_at: now,
                stage: Stage::Sending,
                agreed: [false; 2],
                told: [false; 2],
                listing_shown: false,
            },
        );
        let listing = if terms.share_listing {
            " If you both agree, I will also show them your public listing, so they can order."
        } else {
            ""
        };
        step.actions.push(Action::Suggest {
            request,
            offer,
            notes: [
                Note {
                    peer: wanted.peer.clone(),
                    text: format!("{} Please answer in Private matches.", suggestion.reason),
                },
                Note {
                    peer: provider.peer.clone(),
                    text: format!(
                        "{} Please answer in Private matches.{listing}",
                        suggestion.provider_reason
                    ),
                },
            ],
        });
        step.report.suggestions.push(Suggested {
            request,
            offer,
            rank: suggestion.rank,
            reason: suggestion.reason.clone(),
        });
    }

    fn nobody(
        &mut self,
        mailbox: &Mailbox,
        waiting: &engine::Waiting,
        now: u64,
        rules: Rules,
        step: &mut Step,
    ) -> Result<()> {
        let id: Uuid = waiting.request.parse()?;
        if now.saturating_sub(self.seen[&id].at) < rules.patience_seconds {
            return Ok(());
        }
        let why = match waiting.why {
            Why::NobodyYet => "Nobody offers this yet.",
            Why::OutsideAreas => "Nobody covers both places yet.",
            Why::NoTime => "Nobody can make it in that time.",
            Why::Busy => "Everyone suitable is busy at that time.",
            Why::AllAsked => "Everyone suitable was already asked.",
            Why::OthersFirst => "Everyone suitable is answering someone else.",
        };
        let text = format!("{why} {KEEP_LOOKING}");
        self.tell_once(&id, &mailbox.received[&id], Topic::Nobody, &text, step);
        Ok(())
    }

    fn unreadable(&mut self, id: &Uuid, entry: &Entry, step: &mut Step) {
        step.report.unreadable += 1;
        self.tell_once(id, entry, Topic::Unreadable, UNREADABLE, step);
    }

    fn tell_once(&mut self, id: &Uuid, entry: &Entry, topic: Topic, text: &str, step: &mut Step) {
        if self
            .seen
            .get_mut(id)
            .is_some_and(|seen| seen.told.insert(topic))
        {
            step.tell(entry, text);
        }
    }
}

fn current(mailbox: &Mailbox, side: Side, now: u64) -> impl Iterator<Item = (&Uuid, &Entry)> {
    mailbox
        .received
        .iter()
        .filter(move |(_, entry)| entry.side == side && entry.expires_at > now)
}

fn listing_for(known: &Known, mode: Mode) -> Option<&Listed> {
    known.listings.iter().find(|l| l.service.mode == mode)
}

/// The listing to order from, when the provider chose to share it.
fn shared_listing(
    request: &Entry,
    offer: &Entry,
    known: &BTreeMap<String, Known>,
) -> Option<String> {
    text::offer(&offer.summary).filter(|terms| terms.share_listing)?;
    let mode = text::ask(&request.summary)?.mode;
    Some(listing_for(known.get(&offer.peer)?, mode)?.id.clone())
}

fn introduced_text(customer: bool, listing: bool) -> &'static str {
    match (customer, listing) {
        (true, true) => {
            "You are introduced. Open their listing in Private matches to order, and pay with \
             protected payment. Give exact addresses only in the order, not to me."
        }
        (true, false) => {
            "You are introduced. Ask them for their listing in the private chat, then order and \
             pay with protected payment. Give exact addresses only in the order, not to me."
        }
        (false, true) => {
            "You are introduced. They can now see your public listing. Wait for their order and \
             the protected payment before you set off."
        }
        (false, false) => {
            "You are introduced. Send them your listing in the private chat so they can order. \
             Wait for the order and the protected payment before you set off."
        }
    }
}
