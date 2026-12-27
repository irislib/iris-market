//! Pairs open requests with available couriers and drivers.
//!
//! Pure: no clock, network, storage or randomness. The same input always gives the same plan.
//! Nothing here reads a title or description, so listing text can never steer a match.
use crate::area::{Area, distance_km, valid_point};
use anyhow::{Result, ensure};
use iris_market_core::service_area::{Point, ServiceAreas};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashSet};

/// The most requests, and the most providers, in one plan.
pub const MAX_PEOPLE: usize = 2_000;
const MAX_ID: usize = 200;
const MAX_JOBS: usize = 64;
const MAX_AMOUNT: f64 = 1e12;
/// The end of the year 9999: later times are mistakes.
const MAX_TIME: u64 = 253_402_300_799;
/// A straight line at this speed is generous, so only impossible trips are ruled out.
const SPEED_KMH: f64 = 60.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Delivery,
    Ride,
}
impl Mode {
    fn provider(self) -> &'static str {
        match self {
            Self::Delivery => "courier",
            Self::Ride => "driver",
        }
    }
}

/// Unix seconds; `until` is not included.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Window {
    pub from: u64,
    pub until: u64,
}
impl Window {
    pub fn overlaps(self, other: Self) -> bool {
        self.from < other.until && other.from < self.until
    }
    fn valid(self) -> bool {
        self.from < self.until && self.until <= MAX_TIME
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Price {
    pub amount: f64,
    pub currency: String,
}
impl Price {
    pub fn valid(&self) -> bool {
        self.amount.is_finite()
            && (0.0..=MAX_AMOUNT).contains(&self.amount)
            && (3..=12).contains(&self.currency.len())
            && self.currency.bytes().all(|b| b.is_ascii_alphabetic())
    }
}
impl std::fmt::Display for Price {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.amount, self.currency.to_ascii_uppercase())
    }
}

/// Someone who needs a delivery or a ride. Points are approximate, as `[longitude, latitude]`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: String,
    pub customer: String,
    pub mode: Mode,
    pub pickup: Point,
    pub destination: Point,
    pub window: Window,
    pub expires_at: u64,
    #[serde(default)]
    pub offered: Option<Price>,
    /// When they first asked. Whoever waited longer goes first when providers are few.
    pub waiting_since: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Service {
    pub mode: Mode,
    pub areas: ServiceAreas,
    #[serde(default)]
    pub price: Option<Price>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rating {
    /// From 1 to 5.
    pub average: f64,
    pub count: u32,
}

/// Someone who delivers or drives.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub services: Vec<Service>,
    pub near: Point,
    pub available: Window,
    pub expires_at: u64,
    #[serde(default = "yes")]
    pub free: bool,
    #[serde(default)]
    pub rating: Option<Rating>,
    /// Steps away in the public follow graph, when known.
    #[serde(default)]
    pub social_distance: Option<u32>,
    /// Times already promised or offered to someone.
    #[serde(default)]
    pub jobs: Vec<Window>,
    /// Suggestions they got lately. Others go first when all else is equal.
    #[serde(default)]
    pub recent: u32,
}
fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub now: u64,
    pub requests: Vec<Request>,
    pub providers: Vec<Provider>,
    /// `(request, provider)` pairs that were already asked: declined, unanswered or pending.
    #[serde(default)]
    pub asked: BTreeSet<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Suggestion {
    pub request: String,
    pub provider: String,
    /// 1 is this request's best option; higher when the better ones went to others.
    pub rank: usize,
    /// Why the customer gets this provider.
    pub reason: String,
    /// What the provider needs to know to answer.
    pub provider_reason: String,
}

/// How far the most suitable provider got before a rule excluded them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    NobodyYet,
    OutsideAreas,
    NoTime,
    Busy,
    AllAsked,
    OthersFirst,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Waiting {
    pub request: String,
    pub why: Why,
}

/// Unusable input is left out and named; it never stops the plan for others.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SetAside {
    pub id: String,
    pub why: &'static str,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Plan {
    /// Best first.
    pub suggestions: Vec<Suggestion>,
    pub waiting: Vec<Waiting>,
    pub set_aside: Vec<SetAside>,
}

/// Suggests at most one new job per provider and one provider per request.
pub fn plan(input: &Input) -> Result<Plan> {
    ensure!(
        input.requests.len() <= MAX_PEOPLE && input.providers.len() <= MAX_PEOPLE,
        "Plan up to {MAX_PEOPLE} requests and {MAX_PEOPLE} providers at once"
    );
    let mut plan = Plan::default();
    let requests = usable_requests(input, &mut plan.set_aside);
    let providers = usable_providers(input, &mut plan.set_aside);
    let asked: HashSet<(&str, &str)> = input
        .asked
        .iter()
        .map(|(request, provider)| (request.as_str(), provider.as_str()))
        .collect();
    let rows: Vec<Row> = requests
        .iter()
        .map(|request| Row::new(request, &providers, &asked, input.now))
        .collect();
    let chosen = choose(&rows, providers.len());
    let mut taken = vec![false; providers.len()];
    for fit in chosen.iter().flatten() {
        taken[fit.provider] = true;
    }
    let mut suggestions = Vec::new();
    for (row, fit) in rows.iter().zip(&chosen) {
        match fit {
            Some(fit) => suggestions.push(row.suggest(fit, &providers, &taken)),
            None => plan.waiting.push(Waiting {
                request: row.request.id.clone(),
                why: row.why,
            }),
        }
    }
    suggestions.sort_by(|a, b| (a.0, &a.1.request).cmp(&(b.0, &b.1.request)));
    plan.suggestions = suggestions.into_iter().map(|(_, s)| s).collect();
    Ok(plan)
}

fn usable_requests<'a>(input: &'a Input, aside: &mut Vec<SetAside>) -> Vec<&'a Request> {
    let mut found = BTreeMap::new();
    for request in &input.requests {
        let why = request_problem(request, input.now).or_else(|| {
            found
                .contains_key(request.id.as_str())
                .then_some("Repeated request")
        });
        match why {
            Some(why) => aside.push(set_aside(&request.id, why)),
            None => {
                found.insert(request.id.as_str(), request);
            }
        }
    }
    found.into_values().collect()
}

fn usable_providers<'a>(input: &'a Input, aside: &mut Vec<SetAside>) -> Vec<Candidate<'a>> {
    let mut found = BTreeMap::new();
    for provider in &input.providers {
        let candidate = provider_problem(provider, input.now)
            .map_or_else(|| Candidate::new(provider), Err)
            .and_then(|candidate| {
                if found.contains_key(provider.id.as_str()) {
                    Err("Repeated provider")
                } else {
                    Ok(candidate)
                }
            });
        match candidate {
            Ok(candidate) => {
                found.insert(provider.id.as_str(), candidate);
            }
            Err(why) => aside.push(set_aside(&provider.id, why)),
        }
    }
    found.into_values().collect()
}

fn set_aside(id: &str, why: &'static str) -> SetAside {
    SetAside {
        id: id.chars().take(MAX_ID).collect(),
        why,
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID && !id.chars().any(char::is_control)
}

fn request_problem(request: &Request, now: u64) -> Option<&'static str> {
    if !valid_id(&request.id) || !valid_id(&request.customer) {
        Some("Invalid name")
    } else if !valid_point(request.pickup) || !valid_point(request.destination) {
        Some("Invalid place")
    } else if !request.window.valid() {
        Some("Invalid time")
    } else if request.offered.as_ref().is_some_and(|p| !p.valid()) {
        Some("Invalid price")
    } else if request.expires_at <= now || request.window.until <= now {
        Some("Expired")
    } else {
        None
    }
}

fn provider_problem(provider: &Provider, now: u64) -> Option<&'static str> {
    let modes: BTreeSet<Mode> = provider.services.iter().map(|s| s.mode).collect();
    if !valid_id(&provider.id) {
        Some("Invalid name")
    } else if !valid_point(provider.near) {
        Some("Invalid place")
    } else if !provider.available.valid()
        || provider.jobs.len() > MAX_JOBS
        || provider.jobs.iter().any(|job| !job.valid())
    {
        Some("Invalid time")
    } else if modes.len() != provider.services.len() {
        Some("Choose one service of each kind")
    } else if provider
        .services
        .iter()
        .any(|s| s.price.as_ref().is_some_and(|p| !p.valid()))
    {
        Some("Invalid price")
    } else if provider
        .rating
        .is_some_and(|r| !r.average.is_finite() || !(1.0..=5.0).contains(&r.average))
    {
        Some("Invalid rating")
    } else if provider.expires_at <= now || provider.available.until <= now {
        Some("Expired")
    } else {
        None
    }
}

struct Offer<'a> {
    mode: Mode,
    pickup: Area<'a>,
    destination: Area<'a>,
    price: Option<&'a Price>,
}

/// A provider whose areas were checked once, so each request only tests its two points.
struct Candidate<'a> {
    provider: &'a Provider,
    offers: Vec<Offer<'a>>,
    /// Points that do not depend on the request.
    standing: i64,
}
impl<'a> Candidate<'a> {
    fn new(provider: &'a Provider) -> std::result::Result<Self, &'static str> {
        let offers = provider
            .services
            .iter()
            .map(|service| {
                Some(Offer {
                    mode: service.mode,
                    pickup: Area::new(&service.areas.pickup)?,
                    destination: Area::new(&service.areas.destination)?,
                    price: service.price.as_ref(),
                })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or("Invalid service area")?;
        Ok(Self {
            provider,
            offers,
            standing: standing(provider),
        })
    }

    /// Every hard rule, cheapest first. `index` is this candidate's place in the list.
    fn fit(
        &self,
        index: usize,
        request: &Request,
        asked: &HashSet<(&str, &str)>,
        now: u64,
    ) -> std::result::Result<Fit<'a>, Why> {
        let provider = self.provider;
        if provider.id == request.customer {
            return Err(Why::NobodyYet);
        }
        let offer = self
            .offers
            .iter()
            .find(|offer| offer.mode == request.mode)
            .ok_or(Why::NobodyYet)?;
        if !offer.pickup.contains(request.pickup)
            || !offer.destination.contains(request.destination)
        {
            return Err(Why::OutsideAreas);
        }
        let km = distance_km(provider.near, request.pickup);
        let trip = distance_km(request.pickup, request.destination);
        if !in_time(request.window, provider.available, now, km, trip) {
            return Err(Why::NoTime);
        }
        if !provider.free || provider.jobs.iter().any(|j| j.overlaps(request.window)) {
            return Err(Why::Busy);
        }
        if asked.contains(&(request.id.as_str(), provider.id.as_str())) {
            return Err(Why::AllAsked);
        }
        Ok(Fit {
            provider: index,
            cost: 0,
            km,
            price: offer.price,
        })
    }
}

/// Whether the provider can reach the pickup and finish the trip inside both time windows.
fn in_time(wanted: Window, available: Window, now: u64, km: f64, trip: f64) -> bool {
    let seconds = |km: f64| (km / SPEED_KMH * 3600.0).ceil() as u64;
    let pickup = now
        .max(available.from)
        .saturating_add(seconds(km))
        .max(wanted.from);
    pickup.saturating_add(seconds(trip)) <= wanted.until.min(available.until)
}

/// Costs are in metres: every other signal says how much extra distance it is worth.
fn standing(provider: &Provider) -> i64 {
    // A few average ratings are assumed, so one review cannot make or break anyone.
    let (total, count) = provider.rating.map_or((0.0, 0.0), |r| {
        (r.average * f64::from(r.count), f64::from(r.count))
    });
    let rating = ((5.0 - (total + 4.0 * 3.0) / (count + 3.0)) * 1000.0).round() as i64;
    let social = match provider.social_distance {
        Some(0 | 1) => 0,
        Some(2) => 500,
        Some(3) => 1000,
        _ => 1500,
    };
    rating + social + i64::from(provider.recent.min(10)) * 300
}

/// The price asked compared with a reference: the same price is worth two kilometres.
fn price_points(asked: Option<&Price>, references: &BTreeMap<String, f64>) -> i64 {
    let compared = asked.and_then(|asked| {
        references
            .get(&asked.currency.to_ascii_uppercase())
            .map(|reference| match (asked.amount, *reference) {
                (0.0, _) => 0.0,
                (_, 0.0) => 5.0,
                (asked, reference) => (asked / reference).min(5.0),
            })
    });
    // Unknown or in another currency: neither good nor bad.
    (compared.unwrap_or(1.0) * 2000.0).round() as i64
}

/// Each minute of waiting is worth 100 metres, for up to twelve hours.
fn patience(request: &Request, now: u64) -> i64 {
    (now.saturating_sub(request.waiting_since) / 60).min(720) as i64 * 100
}

struct Fit<'a> {
    provider: usize,
    cost: i64,
    km: f64,
    price: Option<&'a Price>,
}

/// One request and everyone who could take it.
struct Row<'a> {
    request: &'a Request,
    fits: Vec<Fit<'a>>,
    patience: i64,
    why: Why,
}
impl<'a> Row<'a> {
    fn new(
        request: &'a Request,
        candidates: &[Candidate<'a>],
        asked: &HashSet<(&str, &str)>,
        now: u64,
    ) -> Self {
        let (mut fits, mut why) = (Vec::new(), Why::NobodyYet);
        for (index, candidate) in candidates.iter().enumerate() {
            match candidate.fit(index, request, asked, now) {
                Ok(fit) => {
                    why = Why::OthersFirst;
                    fits.push(fit);
                }
                Err(reached) => why = why.max(reached),
            }
        }
        let references = references(request, &fits);
        for fit in &mut fits {
            // Service areas can span thousands of kilometres.
            let metres = (fit.km * 1000.0).round().min(200_000.0) as i64;
            fit.cost =
                metres + candidates[fit.provider].standing + price_points(fit.price, &references);
        }
        Self {
            request,
            fits,
            patience: patience(request, now),
            why,
        }
    }

    fn suggest(&self, fit: &Fit, candidates: &[Candidate], taken: &[bool]) -> (i64, Suggestion) {
        let chosen = &candidates[fit.provider];
        let rank = 1 + self
            .fits
            .iter()
            .filter(|other| (other.cost, other.provider) < (fit.cost, fit.provider))
            .count();
        // "Closest" is only true among people who did not just get another job.
        let rivals: Vec<(&Candidate, &Fit)> = self
            .fits
            .iter()
            .filter(|other| !taken[other.provider])
            .map(|other| (&candidates[other.provider], other))
            .collect();
        let suggestion = Suggestion {
            request: self.request.id.clone(),
            provider: chosen.provider.id.clone(),
            rank,
            reason: customer_reason(self.request, chosen, fit, &rivals),
            provider_reason: provider_reason(self.request, fit.km),
        };
        (fit.cost, suggestion)
    }
}

/// What prices are compared with: the customer's offer, or else the cheapest one in each currency.
fn references(request: &Request, fits: &[Fit]) -> BTreeMap<String, f64> {
    if let Some(offered) = &request.offered {
        return [(offered.currency.to_ascii_uppercase(), offered.amount)].into();
    }
    let mut cheapest = BTreeMap::new();
    for price in fits.iter().filter_map(|fit| fit.price) {
        let lowest = cheapest
            .entry(price.currency.to_ascii_uppercase())
            .or_insert(price.amount);
        *lowest = price.amount.min(*lowest);
    }
    cheapest
}

fn customer_reason(
    request: &Request,
    chosen: &Candidate,
    fit: &Fit,
    rivals: &[(&Candidate, &Fit)],
) -> String {
    let cheapest = fit.price.is_some_and(|own| {
        rivals.iter().all(|(_, rival)| {
            rival.price.is_some_and(|p| {
                p.currency.eq_ignore_ascii_case(&own.currency) && own.amount < p.amount
            })
        })
    });
    let rated = |c: &Candidate| c.provider.rating.map_or(0.0, |r| r.average);
    let word = if rivals.iter().all(|(_, rival)| fit.km <= rival.km) {
        "Closest free"
    } else if cheapest {
        "Cheapest free"
    } else if rivals.iter().all(|(c, _)| rated(c) < rated(chosen)) {
        "Best rated free"
    } else {
        "Free"
    };
    let who = request.mode.provider();
    let mut reason = format!("{word} {who}, {} away.", about(fit.km));
    if let Some(price) = fit.price {
        reason += &format!(" Asks {price}");
        if let Some(offered) = &request.offered
            && offered.currency.eq_ignore_ascii_case(&price.currency)
            && price.amount > offered.amount
        {
            reason += &format!(", more than the {offered} you offered");
        }
        reason.push('.');
    }
    reason
}

fn provider_reason(request: &Request, km: f64) -> String {
    let trip = about(distance_km(request.pickup, request.destination));
    let mut reason = format!("Pickup is {} away. The trip is {trip}.", about(km));
    if let Some(offered) = &request.offered {
        reason += &format!(" They offer up to {offered}.");
    }
    reason
}

/// Points are only approximate, so distances are whole kilometres.
fn about(km: f64) -> String {
    if km < 1.0 {
        "less than 1 km".into()
    } else {
        format!("about {} km", km.round())
    }
}

/// Costs more than any possible saving elsewhere, so as many requests as possible get someone.
const UNMATCHED: i64 = 1_000_000_000;

/// The cheapest way to give everyone someone, instead of everyone the same best person.
/// Decomposes the bipartite graph into connected components first so regional/disjoint
/// subgraphs solve independently with identical global optimum and deterministic ordering.
fn choose<'a>(rows: &'a [Row<'a>], providers: usize) -> Vec<Option<&'a Fit<'a>>> {
    let mut chosen = vec![None; rows.len()];
    if rows.is_empty() || providers == 0 {
        return chosen;
    }
    let mut provider_rows: Vec<Vec<usize>> = vec![Vec::new(); providers];
    for (row_idx, row) in rows.iter().enumerate() {
        for fit in &row.fits {
            provider_rows[fit.provider].push(row_idx);
        }
    }
    let mut visited_row = vec![false; rows.len()];
    let mut visited_col = vec![false; providers];
    let mut col_map = vec![usize::MAX; providers];
    let mut comp_rows = Vec::new();
    let mut comp_cols = Vec::new();
    let mut row_queue = Vec::new();
    let mut col_queue = Vec::new();

    for start in 0..rows.len() {
        if visited_row[start] || rows[start].fits.is_empty() {
            continue;
        }
        comp_rows.clear();
        comp_cols.clear();
        row_queue.clear();
        col_queue.clear();
        visited_row[start] = true;
        row_queue.push(start);
        while !row_queue.is_empty() || !col_queue.is_empty() {
            while let Some(r) = row_queue.pop() {
                comp_rows.push(r);
                for fit in &rows[r].fits {
                    if !visited_col[fit.provider] {
                        visited_col[fit.provider] = true;
                        col_queue.push(fit.provider);
                    }
                }
            }
            while let Some(c) = col_queue.pop() {
                comp_cols.push(c);
                for &r in &provider_rows[c] {
                    if !visited_row[r] {
                        visited_row[r] = true;
                        row_queue.push(r);
                    }
                }
            }
        }
        comp_rows.sort_unstable();
        comp_cols.sort_unstable();
        // Trivial 1-row component: pick cheapest fit, breaking ties by ascending provider index.
        if comp_rows.len() == 1 {
            let r = comp_rows[0];
            chosen[r] = rows[r]
                .fits
                .iter()
                .min_by_key(|fit| (fit.cost, fit.provider));
            continue;
        }
        // Trivial 1-provider component: pick cheapest (cost - patience) row, breaking ties by row index.
        if comp_cols.len() == 1 {
            let p = comp_cols[0];
            let best = comp_rows
                .iter()
                .filter_map(|&r| {
                    rows[r]
                        .fits
                        .iter()
                        .find(|fit| fit.provider == p)
                        .map(|fit| (fit.cost - rows[r].patience, r, fit))
                })
                .min_by_key(|(score, r, _)| (*score, *r));
            if let Some((_, r, fit)) = best {
                chosen[r] = Some(fit);
            }
            continue;
        }
        let r_len = comp_rows.len();
        let c_len = comp_cols.len();
        for (local_c, &provider) in comp_cols.iter().enumerate() {
            col_map[provider] = local_c;
        }
        let mut costs = vec![UNMATCHED; r_len * c_len];
        let place = |r: usize, c: usize| r * c_len + c;
        for (local_r, &row_idx) in comp_rows.iter().enumerate() {
            let row = &rows[row_idx];
            for fit in &row.fits {
                let local_c = col_map[fit.provider];
                costs[place(local_r, local_c)] = fit.cost - row.patience;
            }
        }
        let mut picked = vec![None; r_len];
        if r_len <= c_len {
            for (r, c) in assign(r_len, c_len, |r, c| costs[place(r, c)])
                .into_iter()
                .enumerate()
            {
                picked[r] = Some(c);
            }
        } else {
            for (c, r) in assign(c_len, r_len, |c, r| costs[place(r, c)])
                .into_iter()
                .enumerate()
            {
                picked[r] = Some(c);
            }
        }
        for (&row_idx, picked_col) in comp_rows.iter().zip(picked) {
            if let Some(local_c) = picked_col {
                let provider = comp_cols[local_c];
                chosen[row_idx] = rows[row_idx]
                    .fits
                    .iter()
                    .find(|fit| fit.provider == provider);
            }
        }
        for &provider in &comp_cols {
            col_map[provider] = usize::MAX;
        }
    }
    chosen
}

/// The Hungarian method: one column for every row at the lowest total cost.
/// Needs `rows <= columns`. Index 0 is a sentinel, so people count from 1.
fn assign(rows: usize, columns: usize, cost: impl Fn(usize, usize) -> i64) -> Vec<usize> {
    let mut row_potential = vec![0i64; rows + 1];
    let mut column_potential = vec![0i64; columns + 1];
    let mut owner = vec![0usize; columns + 1];
    let mut previous = vec![0usize; columns + 1];
    for row in 1..=rows {
        owner[0] = row;
        let mut lowest = vec![i64::MAX; columns + 1];
        let mut visited = vec![false; columns + 1];
        let mut current = 0;
        while current == 0 || owner[current] != 0 {
            visited[current] = true;
            let from = owner[current];
            let (mut step, mut next) = (i64::MAX, 0);
            for column in 1..=columns {
                if visited[column] {
                    continue;
                }
                let reduced =
                    cost(from - 1, column - 1) - row_potential[from] - column_potential[column];
                if reduced < lowest[column] {
                    lowest[column] = reduced;
                    previous[column] = current;
                }
                if lowest[column] < step {
                    step = lowest[column];
                    next = column;
                }
            }
            for column in 0..=columns {
                if visited[column] {
                    row_potential[owner[column]] += step;
                    column_potential[column] -= step;
                } else {
                    lowest[column] -= step;
                }
            }
            current = next;
        }
        while current != 0 {
            owner[current] = owner[previous[current]];
            current = previous[current];
        }
    }
    let mut chosen = vec![0; rows];
    for (column, row) in owner.iter().enumerate().skip(1) {
        if *row != 0 {
            chosen[*row - 1] = column - 1;
        }
    }
    chosen
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cheapest(costs: &[Vec<i64>], row: usize, used: &mut Vec<bool>) -> i64 {
        if row == costs.len() {
            return 0;
        }
        (0..used.len())
            .filter_map(|column| {
                if used[column] {
                    return None;
                }
                used[column] = true;
                let total = costs[row][column] + cheapest(costs, row + 1, used);
                used[column] = false;
                Some(total)
            })
            .min()
            .unwrap()
    }

    #[test]
    fn assignment_is_as_cheap_as_trying_every_combination() {
        let mut seed = 7u64;
        for round in 0..300 {
            let (rows, columns) = (1 + round % 5, 1 + round % 5 + round % 3);
            let costs: Vec<Vec<i64>> = (0..rows)
                .map(|_| {
                    (0..columns)
                        .map(|_| {
                            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
                            match seed >> 60 {
                                0..=4 => UNMATCHED,
                                _ => (seed >> 40) as i64 % 2000 - 1000,
                            }
                        })
                        .collect()
                })
                .collect();
            let chosen = assign(rows, columns, |r, c| costs[r][c]);
            let distinct: BTreeSet<_> = chosen.iter().collect();
            assert_eq!(distinct.len(), rows);
            let total: i64 = chosen.iter().enumerate().map(|(r, c)| costs[r][*c]).sum();
            assert_eq!(total, cheapest(&costs, 0, &mut vec![false; columns]));
        }
    }

    fn choose_dense<'a>(rows: &'a [Row<'a>], providers: usize) -> Vec<Option<&'a Fit<'a>>> {
        let active: Vec<usize> = (0..rows.len())
            .filter(|row| !rows[*row].fits.is_empty())
            .collect();
        let mut column = vec![None; providers];
        let mut columns = 0;
        for fit in rows.iter().flat_map(|row| &row.fits) {
            column[fit.provider].get_or_insert_with(|| {
                columns += 1;
                columns - 1
            });
        }
        let mut costs = vec![UNMATCHED; active.len() * columns];
        let place = |r: usize, c: usize| r * columns + c;
        for (r, row) in active.iter().map(|row| &rows[*row]).enumerate() {
            for fit in &row.fits {
                if let Some(c) = column[fit.provider] {
                    costs[place(r, c)] = fit.cost - row.patience;
                }
            }
        }
        let mut picked = vec![None; active.len()];
        if active.len() <= columns {
            for (r, c) in assign(active.len(), columns, |r, c| costs[place(r, c)])
                .into_iter()
                .enumerate()
            {
                picked[r] = Some(c);
            }
        } else {
            for (c, r) in assign(columns, active.len(), |c, r| costs[place(r, c)])
                .into_iter()
                .enumerate()
            {
                picked[r] = Some(c);
            }
        }
        let mut chosen = vec![None; rows.len()];
        for (row, picked) in active.into_iter().zip(picked) {
            chosen[row] = rows[row]
                .fits
                .iter()
                .find(|fit| picked.is_some() && column[fit.provider] == picked);
        }
        chosen
    }

    #[test]
    fn connected_component_choose_matches_dense_assignment() {
        let dummy_req = Request {
            id: "r".into(),
            customer: "c".into(),
            mode: Mode::Delivery,
            pickup: [24.94, 60.17],
            destination: [24.95, 60.18],
            window: Window {
                from: 100,
                until: 200,
            },
            expires_at: 300,
            offered: None,
            waiting_since: 100,
        };
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            seed
        };
        for round in 0..250 {
            let n_rows = 2 + (round % 14);
            let n_providers = 2 + ((round * 3) % 14);
            let groups = 1 + (round % 4);
            let mut rows = Vec::with_capacity(n_rows);
            for r in 0..n_rows {
                let mut fits = Vec::new();
                // Cluster rows & providers into disconnected groups with varying densities,
                // including empty rows, 1-row/1-col components, and Hall-violating components.
                let group = r % groups;
                for p in 0..n_providers {
                    if p % groups != group {
                        continue;
                    }
                    if (next() >> 58) < 20 {
                        fits.push(Fit {
                            provider: p,
                            cost: ((next() >> 48) % 5000) as i64,
                            km: 1.0,
                            price: None,
                        });
                    }
                }
                rows.push(Row {
                    request: &dummy_req,
                    fits,
                    patience: ((next() >> 54) % 500) as i64,
                    why: Why::OthersFirst,
                });
            }
            let fast = choose(&rows, n_providers);
            let dense = choose_dense(&rows, n_providers);
            let stats = |sol: &[Option<&Fit>]| -> (usize, i64) {
                let mut used = HashSet::new();
                let mut count = 0;
                let mut score = 0;
                for (r, fit) in sol.iter().enumerate() {
                    if let Some(fit) = fit {
                        assert!(used.insert(fit.provider), "duplicate provider assigned");
                        assert!(
                            rows[r].fits.iter().any(|f| f.provider == fit.provider),
                            "assigned invalid edge"
                        );
                        count += 1;
                        score += fit.cost - rows[r].patience;
                    }
                }
                (count, score)
            };
            assert_eq!(stats(&fast), stats(&dense), "mismatch at round {round}");
            // Repeatability check
            let fast_again = choose(&rows, n_providers);
            let ids = |sol: &[Option<&Fit>]| -> Vec<Option<usize>> {
                sol.iter().map(|f| f.map(|fit| fit.provider)).collect()
            };
            assert_eq!(ids(&fast), ids(&fast_again));
        }
    }
}
