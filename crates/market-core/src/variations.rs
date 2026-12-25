//! Read-only grouping and bounded relay lookup for GammaMarkets/Conduit NIP-99
//! variable products (`["type", "variable"]`) and variations (`["type", "variation"]`).

use crate::{State, image_proxy, listing, model::Listing, rates, store::Store};
use anyhow::Result;
use nostr::{Alphabet, Filter, JsonUtil, Kind, PublicKey, SingleLetterTag, Tags};
use nostr_pubsub::{EventBus, QueryOptions};
use nostr_pubsub_relay::RelayEventBus;
use serde::{Deserialize, Serialize};
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering as AtomicOrdering},
    },
    time::Duration,
};
use tokio::{runtime::Runtime, sync::Notify};

const MAX_SPECS: usize = 16;
const MAX_SPEC_NAME_CHARS: usize = 60;
const MAX_SPEC_VALUE_CHARS: usize = 120;
const MAX_FETCH_LIMIT: usize = 64;
const MAX_DELIVERIES: usize = 128;
const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_FETCHED_GROUPS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct ListingSpec {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ParsedVariation {
    pub is_variable: bool,
    pub variation_of: Option<String>,
    pub specs: Vec<ListingSpec>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VariationChoice {
    pub listing: Listing,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct VariationAxisOption {
    pub value: String,
    pub listing_id: String,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct VariationAxis {
    pub name: String,
    pub options: Vec<VariationAxisOption>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListingVariations {
    pub active_id: String,
    pub group_id: String,
    pub loading: bool,
    pub choices: Vec<VariationChoice>,
    pub axes: Vec<VariationAxis>,
}

#[derive(Default)]
struct Control {
    cancelled: AtomicBool,
    wake: Notify,
}

impl Control {
    fn cancel(&self) {
        self.cancelled.store(true, AtomicOrdering::Release);
        self.wake.notify_one();
    }
}

pub(crate) struct Session {
    pub active_id: String,
    pub group_id: String,
    pub author: String,
    loading: bool,
    control: Arc<Control>,
}

impl Session {
    pub fn cancel(&self) {
        self.control.cancel();
    }

    pub fn snapshot(
        &self,
        store: &Store,
        owner: &str,
        signer: &image_proxy::ProxySigner,
        rates: &rates::RateBook,
        currency: &str,
        now: u64,
    ) -> Result<Option<ListingVariations>> {
        let mut author_listings = store.listings_for_author(owner, &self.author, now)?;
        let Some(current) = author_listings
            .iter()
            .find(|l| l.id == self.active_id)
            .cloned()
        else {
            return Ok(None);
        };
        let Some(gid) = group_id(&current) else {
            return Ok(None);
        };
        if gid != self.group_id {
            return Ok(None);
        }
        for listing in &mut author_listings {
            if listing.id == self.group_id || listing.variation_of.as_deref() == Some(gid) {
                rates::project(listing, rates, currency, now);
                crate::listing::present_photos(listing, signer);
            }
        }
        let current = author_listings
            .iter()
            .find(|l| l.id == self.active_id)
            .cloned()
            .unwrap_or(current);
        let (choices, axes) = build_choices_and_axes(&current, author_listings);
        Ok(Some(ListingVariations {
            active_id: self.active_id.clone(),
            group_id: self.group_id.clone(),
            loading: self.loading,
            choices,
            axes,
        }))
    }
}

/// Parse variation tags strictly within the same author's kind-30402 namespace.
pub fn parse_tags(kind: u16, author: &str, identifier: &str, tags: &Tags) -> ParsedVariation {
    if kind != listing::LISTING_KIND {
        return ParsedVariation::default();
    }
    let type_value = tags
        .iter()
        .map(|tag| tag.as_slice())
        .find(|parts| parts.first().is_some_and(|name| name == "type"))
        .and_then(|parts| parts.get(1))
        .map(String::as_str);
    let is_variable = type_value == Some("variable");
    let is_variation = type_value == Some("variation");

    let variation_of = if is_variation {
        let prefix = format!("{}:{author}:", listing::LISTING_KIND);
        tags.iter().map(|tag| tag.as_slice()).find_map(|parts| {
            if parts.first().is_some_and(|name| name == "a") {
                let value = parts.get(1)?;
                let parent_id = value.strip_prefix(&prefix)?;
                if !parent_id.is_empty() && parent_id.len() <= 160 && parent_id != identifier {
                    return Some(format!("{author}:{parent_id}"));
                }
            }
            None
        })
    } else {
        None
    };

    let mut specs = Vec::new();
    for tag in tags.iter() {
        if specs.len() >= MAX_SPECS {
            break;
        }
        let parts = tag.as_slice();
        if parts.first().is_some_and(|name| name == "spec")
            && let (Some(raw_name), Some(raw_value)) = (parts.get(1), parts.get(2))
        {
            let name = sanitize_spec_field(raw_name, MAX_SPEC_NAME_CHARS);
            let value = sanitize_spec_field(raw_value, MAX_SPEC_VALUE_CHARS);
            if !name.is_empty() && !value.is_empty() {
                specs.push(ListingSpec { name, value });
            }
        }
    }

    ParsedVariation {
        is_variable,
        variation_of,
        specs,
    }
}

fn sanitize_spec_field(raw: &str, max_chars: usize) -> String {
    raw.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub fn group_id(listing: &Listing) -> Option<&str> {
    listing
        .variation_of
        .as_deref()
        .or_else(|| listing.is_variable.then_some(listing.id.as_str()))
}

fn prefer_representative(candidate: &Listing, current: &Listing) -> bool {
    let cand_photo = candidate.image_url.is_some();
    let curr_photo = current.image_url.is_some();
    if cand_photo != curr_photo {
        return cand_photo;
    }
    if candidate.created_at != current.created_at {
        return candidate.created_at > current.created_at;
    }
    candidate.id < current.id
}

/// Collapse child variations so each variable product appears once in browse,
/// search, and profile grids. Keeps the parent when present, or one deterministic
/// child variation otherwise.
pub fn collapse(listings: Vec<Listing>) -> Vec<Listing> {
    let present: HashSet<&str> = listings.iter().map(|item| item.id.as_str()).collect();
    let mut best_child: HashMap<&str, usize> = HashMap::new();
    for (idx, item) in listings.iter().enumerate() {
        let Some(group) = item.variation_of.as_deref() else {
            continue;
        };
        if present.contains(group) {
            continue;
        }
        match best_child.get(group).copied() {
            Some(best_idx) if !prefer_representative(item, &listings[best_idx]) => {}
            _ => {
                best_child.insert(group, idx);
            }
        }
    }

    let keep: Vec<bool> = listings
        .iter()
        .enumerate()
        .map(|(idx, item)| match item.variation_of.as_deref() {
            None => true,
            Some(group) if present.contains(group) => false,
            Some(group) => best_child.get(group).copied() == Some(idx),
        })
        .collect();

    listings
        .into_iter()
        .zip(keep)
        .filter_map(|(item, keep)| keep.then_some(item))
        .collect()
}

pub fn variation_label(variant: &Listing, parent: Option<&Listing>) -> String {
    if !variant.specs.is_empty() {
        let values: Vec<&str> = variant
            .specs
            .iter()
            .map(|spec| spec.value.as_str())
            .filter(|v| !v.is_empty())
            .collect();
        if !values.is_empty() {
            return values.join(" / ");
        }
    }
    if let Some(parent) = parent
        && !parent.title.is_empty()
        && let Some(rest) = variant.title.strip_prefix(&parent.title)
    {
        let trimmed = rest
            .trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, '-' | '–' | '—' | ':' | '|' | '/')
            })
            .trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    variant.title.clone()
}

fn size_rank(token: &str) -> Option<u8> {
    match token {
        "xxxs" | "3xs" => Some(1),
        "xxs" | "2xs" => Some(2),
        "xs" => Some(3),
        "s" | "sm" | "small" => Some(4),
        "m" | "md" | "medium" => Some(5),
        "l" | "lg" | "large" => Some(6),
        "xl" => Some(7),
        "2xl" | "xxl" => Some(8),
        "3xl" | "xxxl" => Some(9),
        "4xl" => Some(10),
        "5xl" => Some(11),
        "6xl" => Some(12),
        _ => None,
    }
}

/// Natural numeric, case-insensitive comparison matching JS `localeCompare(..., { numeric: true, sensitivity: 'base' })`.
fn compare_natural_ci(a: &str, b: &str) -> Ordering {
    let mut ai = a.char_indices().peekable();
    let mut bi = b.char_indices().peekable();
    while let (Some(&(_, ac)), Some(&(_, bc))) = (ai.peek(), bi.peek()) {
        if ac.is_ascii_digit() && bc.is_ascii_digit() {
            let a_start = ai.peek().unwrap().0;
            while ai.peek().is_some_and(|(_, c)| c.is_ascii_digit()) {
                ai.next();
            }
            let a_end = ai.peek().map_or(a.len(), |(idx, _)| *idx);

            let b_start = bi.peek().unwrap().0;
            while bi.peek().is_some_and(|(_, c)| c.is_ascii_digit()) {
                bi.next();
            }
            let b_end = bi.peek().map_or(b.len(), |(idx, _)| *idx);

            let a_num = a[a_start..a_end].trim_start_matches('0');
            let b_num = b[b_start..b_end].trim_start_matches('0');
            let cmp = a_num.len().cmp(&b_num.len()).then_with(|| a_num.cmp(b_num));
            if cmp != Ordering::Equal {
                return cmp;
            }
        } else {
            let cmp = ac.to_lowercase().cmp(bc.to_lowercase());
            if cmp != Ordering::Equal {
                return cmp;
            }
            ai.next();
            bi.next();
        }
    }
    ai.peek()
        .is_some()
        .cmp(&bi.peek().is_some())
        .then_with(|| a.cmp(b))
}

pub fn compare_option_label(a: &str, b: &str) -> Ordering {
    let tok_a = a
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let tok_b = b
        .split('/')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if let (Some(sa), Some(sb)) = (size_rank(&tok_a), size_rank(&tok_b))
        && sa != sb
    {
        return sa.cmp(&sb);
    }
    compare_natural_ci(a, b)
}

/// Collect sibling variation choices and optional multi-axis attribute rows for a listing.
pub fn build_choices_and_axes(
    current: &Listing,
    inventory: Vec<Listing>,
) -> (Vec<VariationChoice>, Vec<VariationAxis>) {
    let Some(gid) = group_id(current) else {
        return (Vec::new(), Vec::new());
    };
    let mut parent: Option<Listing> = if current.variation_of.is_none() {
        Some(current.clone())
    } else {
        None
    };
    let mut by_id: HashMap<String, Listing> = HashMap::new();
    for item in inventory {
        if item.author != current.author {
            continue;
        }
        if item.id == gid {
            parent = Some(item);
        } else if item.variation_of.as_deref() == Some(gid) {
            by_id.insert(item.id.clone(), item);
        }
    }
    if current.variation_of.as_deref() == Some(gid) {
        by_id
            .entry(current.id.clone())
            .or_insert_with(|| current.clone());
    }
    if by_id.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let mut choices: Vec<VariationChoice> = by_id
        .into_values()
        .map(|listing| {
            let label = variation_label(&listing, parent.as_ref());
            VariationChoice { listing, label }
        })
        .collect();
    choices.sort_by(|a, b| {
        compare_option_label(&a.label, &b.label).then_with(|| a.listing.id.cmp(&b.listing.id))
    });
    let axes = build_axes(current, &choices);
    (choices, axes)
}

fn build_axes(current: &Listing, choices: &[VariationChoice]) -> Vec<VariationAxis> {
    if choices.len() < 4 {
        return Vec::new();
    }
    let first_specs = &choices[0].listing.specs;
    if !(2..=4).contains(&first_specs.len()) {
        return Vec::new();
    }
    let names: Vec<&str> = first_specs.iter().map(|s| s.name.as_str()).collect();
    if names.iter().collect::<HashSet<_>>().len() != names.len() {
        return Vec::new();
    }
    let rows: Vec<(&Listing, HashMap<&str, &str>)> = choices
        .iter()
        .map(|choice| {
            let map: HashMap<&str, &str> = choice
                .listing
                .specs
                .iter()
                .map(|s| (s.name.as_str(), s.value.as_str()))
                .collect();
            (&choice.listing, map)
        })
        .collect();
    if rows
        .iter()
        .any(|(_, map)| names.iter().any(|name| !map.contains_key(name)))
    {
        return Vec::new();
    }

    let mut unique_by_axis: Vec<Vec<&str>> = Vec::with_capacity(names.len());
    for name in &names {
        let mut seen = HashSet::new();
        let mut values: Vec<&str> = rows
            .iter()
            .filter_map(|(_, map)| map.get(name).copied())
            .filter(|v| seen.insert(*v))
            .collect();
        values.sort_by(|a, b| compare_option_label(a, b));
        if values.len() < 2 {
            return Vec::new();
        }
        unique_by_axis.push(values);
    }
    let total_chips: usize = unique_by_axis.iter().map(Vec::len).sum();
    if total_chips >= choices.len() {
        return Vec::new();
    }

    let active: HashMap<&str, &str> = current
        .specs
        .iter()
        .map(|s| (s.name.as_str(), s.value.as_str()))
        .collect();

    names
        .iter()
        .enumerate()
        .map(|(axis_index, name)| {
            let options = unique_by_axis[axis_index]
                .iter()
                .map(|value| {
                    let mut best_listing = rows[0].0;
                    let mut best_score: isize = -1;
                    for (listing, map) in &rows {
                        if map.get(name).copied() != Some(*value) {
                            continue;
                        }
                        let mut score: isize = 0;
                        for other in &names {
                            if other != name
                                && let Some(active_val) = active.get(other)
                                && map.get(other) == Some(active_val)
                            {
                                score += 1;
                            }
                        }
                        if score > best_score {
                            best_score = score;
                            best_listing = listing;
                        }
                    }
                    VariationAxisOption {
                        value: (*value).to_owned(),
                        listing_id: best_listing.id.clone(),
                        selected: active.get(name).copied() == Some(*value),
                    }
                })
                .collect();
            VariationAxis {
                name: (*name).to_owned(),
                options,
            }
        })
        .collect()
}

pub(crate) fn start(runtime: &Runtime, state: Arc<Mutex<State>>, listing_id: &str) -> Result<()> {
    let fetch = {
        let mut s = state.lock().unwrap();
        let now = listing::now();
        let parsed = s
            .store
            .verified_listing(listing_id, now)
            .ok()
            .flatten()
            .filter(|l| l.visible_at(now));
        let Some(current) = parsed else {
            if let Some(prior) = s.variations.take() {
                prior.cancel();
                s.revision += 1;
            }
            return Ok(());
        };
        let Some(gid) = group_id(&current).map(str::to_owned) else {
            if let Some(prior) = s.variations.take() {
                prior.cancel();
                s.revision += 1;
            }
            return Ok(());
        };
        if let Some(existing) = s.variations.as_mut().filter(|v| v.group_id == gid) {
            if existing.active_id != current.id {
                existing.active_id = current.id;
                s.revision += 1;
            }
            return Ok(());
        }
        if let Some(prior) = s.variations.take() {
            prior.cancel();
        }
        let already_fetched = s.fetched_variation_groups.iter().any(|g| g == &gid);
        let should_fetch = !s.demo && !s.settings.relays.is_empty() && !already_fetched;
        let control = Arc::new(Control::default());
        let relays = s.settings.relays.clone();
        let author_hex = current.author.clone();
        s.variations = Some(Session {
            active_id: current.id,
            group_id: gid.clone(),
            author: author_hex.clone(),
            loading: should_fetch,
            control: control.clone(),
        });
        s.revision += 1;
        should_fetch.then_some((relays, author_hex, gid, control))
    };

    if let Some((relays, author_hex, gid, control)) = fetch
        && let Ok(author) = PublicKey::from_hex(&author_hex)
        && let Some((_, parent_d)) = gid.split_once(':')
    {
        let parent_d = parent_d.to_owned();
        runtime.spawn(run_fetch(state, relays, author, gid, parent_d, control));
    }
    Ok(())
}

pub(crate) fn close(state: &mut State, listing_id: Option<&str>) {
    let matches = match (&state.variations, listing_id) {
        (Some(_), None) => true,
        (Some(session), Some(id)) => session.active_id == id || session.group_id == id,
        (None, _) => false,
    };
    if matches && let Some(session) = state.variations.take() {
        session.cancel();
        state.revision += 1;
    }
}

fn remember_fetched(groups: &mut VecDeque<String>, group_id: String) {
    if groups.iter().any(|g| g == &group_id) {
        return;
    }
    while groups.len() >= MAX_FETCHED_GROUPS {
        groups.pop_front();
    }
    groups.push_back(group_id);
}

fn finish(state: &Arc<Mutex<State>>, control: &Arc<Control>, group_id: String, succeeded: bool) {
    let mut s = state.lock().unwrap();
    if let Some(session) = s
        .variations
        .as_mut()
        .filter(|session| Arc::ptr_eq(&session.control, control))
    {
        session.loading = false;
        if succeeded {
            remember_fetched(&mut s.fetched_variation_groups, group_id);
        }
        s.revision += 1;
    }
}

async fn run_fetch(
    state: Arc<Mutex<State>>,
    relays: Vec<String>,
    author: PublicKey,
    group_id: String,
    parent_d: String,
    control: Arc<Control>,
) {
    let bus = tokio::select! {
        _ = control.wake.notified() => return,
        res = RelayEventBus::new(relays, Duration::from_secs(5)) => match res {
            Ok(bus) => bus,
            Err(_) => {
                finish(&state, &control, group_id, false);
                return;
            }
        }
    };
    if control.cancelled.load(AtomicOrdering::Acquire) {
        bus.client().shutdown().await;
        return;
    }
    tokio::select! {
        _ = control.wake.notified() => {
            bus.client().shutdown().await;
            return;
        }
        _ = bus.client().wait_for_connection(Duration::from_secs(3)) => {}
    }

    let filters = vec![
        Filter::new()
            .kind(Kind::Custom(listing::LISTING_KIND))
            .author(author)
            .custom_tag(
                SingleLetterTag::lowercase(Alphabet::A),
                format!("{}:{group_id}", listing::LISTING_KIND),
            )
            .limit(MAX_FETCH_LIMIT),
        Filter::new()
            .kind(Kind::Custom(listing::LISTING_KIND))
            .author(author)
            .identifier(parent_d)
            .limit(1),
    ];

    let query_result = tokio::select! {
        _ = control.wake.notified() => {
            bus.client().shutdown().await;
            return;
        }
        res = tokio::time::timeout(
            Duration::from_secs(6),
            bus.query(filters, QueryOptions { limit: Some(MAX_FETCH_LIMIT + 1) }),
        ) => res,
    };

    let succeeded = match query_result {
        Ok(Ok(report)) => {
            let now = listing::now();
            let mut deliveries = 0;
            let mut bytes = 0;
            let mut seen = HashSet::new();
            let mut prepared = Vec::new();
            for received in report.events {
                if control.cancelled.load(AtomicOrdering::Acquire) {
                    break;
                }
                deliveries += 1;
                if deliveries > MAX_DELIVERIES {
                    break;
                }
                let event = received.event.as_event();
                if event.pubkey != author || event.kind != Kind::Custom(listing::LISTING_KIND) {
                    continue;
                }
                if !seen.insert(event.id) {
                    continue;
                }
                let parsed = crate::store::PreparedListing::parse(event, now).ok();
                let raw_len = parsed
                    .as_ref()
                    .map_or_else(|| event.as_json().len(), |p| p.raw.len());
                bytes += raw_len;
                if bytes > MAX_BYTES {
                    break;
                }
                if let Some(parsed) = parsed {
                    prepared.push(parsed);
                }
            }
            if !prepared.is_empty() {
                let mut s = state.lock().unwrap();
                if s.variations
                    .as_ref()
                    .is_some_and(|session| Arc::ptr_eq(&session.control, &control))
                    && s.store.ingest_batch(prepared).unwrap_or(0) > 0
                {
                    s.note_listings_changed();
                }
            }
            true
        }
        _ => false,
    };
    finish(&state, &control, group_id, succeeded);
    bus.client().shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{Event, EventBuilder, Keys, Tag, Timestamp};

    fn signed_listing(
        keys: &Keys,
        d: &str,
        title: &str,
        price: &str,
        created_at: u64,
        extra_tags: Vec<Vec<&str>>,
    ) -> Event {
        let mut raw_tags = vec![
            vec!["d", d],
            vec!["title", title],
            vec!["price", price, "SATS"],
            vec!["status", "active"],
            vec!["t", "clothing"],
        ];
        raw_tags.extend(extra_tags);
        let tags: Vec<Tag> = raw_tags
            .into_iter()
            .map(|t| Tag::parse(t).unwrap())
            .collect();
        EventBuilder::new(Kind::Custom(listing::LISTING_KIND), "Desc")
            .tags(tags)
            .custom_created_at(Timestamp::from(created_at))
            .sign_with_keys(keys)
            .unwrap()
    }

    #[test]
    fn parses_variable_and_variation_tags_and_rejects_cross_author_or_self_ref() {
        let merchant = Keys::generate();
        let other = Keys::generate();
        let now = listing::now();
        let pk = merchant.public_key().to_hex();
        let other_pk = other.public_key().to_hex();

        let parent_ev = signed_listing(
            &merchant,
            "hoodie",
            "Genesis Hoodie",
            "100000",
            now,
            vec![vec!["type", "variable", "physical"]],
        );
        let parent = listing::parse(&parent_ev, now).unwrap();
        assert!(parent.is_variable);
        assert_eq!(parent.variation_of, None);
        assert!(parent.specs.is_empty());

        let child_a = format!("30402:{pk}:hoodie");
        let child_ev = signed_listing(
            &merchant,
            "hoodie-m-black",
            "Genesis Hoodie - M - Black",
            "100000",
            now,
            vec![
                vec!["type", "variation", "physical"],
                vec!["a", &child_a],
                vec!["spec", "Size", "M"],
                vec!["spec", "Colour", "Black"],
            ],
        );
        let child = listing::parse(&child_ev, now).unwrap();
        assert!(!child.is_variable);
        assert_eq!(child.variation_of.as_deref(), Some(parent.id.as_str()));
        assert_eq!(
            child.specs,
            vec![
                ListingSpec {
                    name: "Size".into(),
                    value: "M".into()
                },
                ListingSpec {
                    name: "Colour".into(),
                    value: "Black".into()
                }
            ]
        );

        // Cross-author spoof rejected
        let spoof_a = format!("30402:{pk}:hoodie");
        let spoof_ev = signed_listing(
            &other,
            "spoof",
            "Spoof",
            "1",
            now,
            vec![vec!["type", "variation"], vec!["a", &spoof_a]],
        );
        assert_eq!(listing::parse(&spoof_ev, now).unwrap().variation_of, None);

        // Self-reference rejected (even with type=variation)
        let self_a = format!("30402:{other_pk}:self");
        let self_ev = signed_listing(
            &other,
            "self",
            "Self",
            "1",
            now,
            vec![vec!["type", "variation"], vec!["a", &self_a]],
        );
        assert_eq!(listing::parse(&self_ev, now).unwrap().variation_of, None);

        // Non-variation referencing another listing stays ungrouped
        let plain_ev = signed_listing(
            &merchant,
            "plain",
            "Plain",
            "1",
            now,
            vec![vec!["a", &child_a]],
        );
        assert_eq!(listing::parse(&plain_ev, now).unwrap().variation_of, None);
    }

    #[test]
    fn collapses_variations_with_parent_or_deterministic_representative() {
        let merchant = Keys::generate();
        let now = listing::now();
        let pk = merchant.public_key().to_hex();
        let parent_a = format!("30402:{pk}:hoodie");

        let parent = listing::parse(
            &signed_listing(
                &merchant,
                "hoodie",
                "Genesis Hoodie",
                "100000",
                now - 10,
                vec![vec!["type", "variable"]],
            ),
            now,
        )
        .unwrap();
        let child_no_photo = listing::parse(
            &signed_listing(
                &merchant,
                "hoodie-s",
                "Genesis Hoodie - S",
                "100000",
                now - 1,
                vec![
                    vec!["type", "variation"],
                    vec!["a", &parent_a],
                    vec!["spec", "Size", "S"],
                ],
            ),
            now,
        )
        .unwrap();
        let child_photo = listing::parse(
            &signed_listing(
                &merchant,
                "hoodie-m",
                "Genesis Hoodie - M",
                "100000",
                now - 5,
                vec![
                    vec!["type", "variation"],
                    vec!["a", &parent_a],
                    vec!["spec", "Size", "M"],
                    vec!["image", "https://example.com/m.jpg"],
                ],
            ),
            now,
        )
        .unwrap();

        let with_parent = collapse(vec![
            child_no_photo.clone(),
            parent.clone(),
            child_photo.clone(),
        ]);
        assert_eq!(with_parent.len(), 1);
        assert_eq!(with_parent[0].id, parent.id);

        let without_parent = collapse(vec![child_no_photo.clone(), child_photo.clone()]);
        assert_eq!(without_parent.len(), 1);
        assert_eq!(without_parent[0].id, child_photo.id);
    }

    #[test]
    fn builds_sorted_choices_and_multi_axis_rows_preserving_other_axes() {
        let merchant = Keys::generate();
        let now = listing::now();
        let pk = merchant.public_key().to_hex();
        let parent_a = format!("30402:{pk}:hoodie");
        let parent = listing::parse(
            &signed_listing(
                &merchant,
                "hoodie",
                "Genesis Hoodie",
                "100000",
                now,
                vec![vec!["type", "variable"]],
            ),
            now,
        )
        .unwrap();

        let mut inventory = vec![parent.clone()];
        for size in ["XL", "S", "2XL", "M", "L"] {
            for colour in ["White", "Black"] {
                let d = format!("hoodie-{size}-{colour}");
                let ev = signed_listing(
                    &merchant,
                    &d,
                    &format!("Genesis Hoodie - {size} - {colour}"),
                    "100000",
                    now,
                    vec![
                        vec!["type", "variation"],
                        vec!["a", &parent_a],
                        vec!["spec", "Size", size],
                        vec!["spec", "Colour", colour],
                    ],
                );
                inventory.push(listing::parse(&ev, now).unwrap());
            }
        }

        let m_white = inventory
            .iter()
            .find(|l| l.id == format!("{pk}:hoodie-M-White"))
            .unwrap()
            .clone();
        let (choices, axes) = build_choices_and_axes(&m_white, inventory);
        assert_eq!(choices.len(), 10);
        assert_eq!(axes.len(), 2);
        assert_eq!(axes[0].name, "Size");
        assert_eq!(
            axes[0]
                .options
                .iter()
                .map(|o| o.value.as_str())
                .collect::<Vec<_>>(),
            vec!["S", "M", "L", "XL", "2XL"]
        );
        // Switching Size from M -> L while Colour=White stays on White!
        let l_opt = axes[0].options.iter().find(|o| o.value == "L").unwrap();
        assert_eq!(l_opt.listing_id, format!("{pk}:hoodie-L-White"));
        assert!(!l_opt.selected);
        assert!(
            axes[0]
                .options
                .iter()
                .find(|o| o.value == "M")
                .unwrap()
                .selected
        );

        assert_eq!(axes[1].name, "Colour");
        let black_opt = axes[1].options.iter().find(|o| o.value == "Black").unwrap();
        assert_eq!(black_opt.listing_id, format!("{pk}:hoodie-M-Black"));
        assert!(
            axes[1]
                .options
                .iter()
                .find(|o| o.value == "White")
                .unwrap()
                .selected
        );
    }

    #[test]
    fn natural_sorting_orders_numeric_and_apparel_sizes() {
        let mut labels = vec!["EU 42", "EU 39", "EU 100", "EU 40"];
        labels.sort_by(|a, b| compare_option_label(a, b));
        assert_eq!(labels, vec!["EU 39", "EU 40", "EU 42", "EU 100"]);

        let mut apparel = vec!["3XL", "M", "XS", "2XL", "S", "XL", "L"];
        apparel.sort_by(|a, b| compare_option_label(a, b));
        assert_eq!(apparel, vec!["XS", "S", "M", "L", "XL", "2XL", "3XL"]);
    }

    #[test]
    fn market_snapshot_collapses_browse_and_profile_keeps_saved_and_projects_variations() {
        let dir = tempfile::tempdir().unwrap();
        Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&crate::model::Settings {
                relays: vec![],
                ..Default::default()
            })
            .unwrap();
        let app = crate::Market::open(dir.path(), &crate::generate_secret_key(), false).unwrap();
        // Disable network_only so synthetic merchant listings appear in browse.
        app.command(
            &serde_json::json!({"type":"set_filter","query":"","side":"all","ai_search":false,"network_only":false})
                .to_string(),
        )
        .unwrap();

        let merchant = Keys::generate();
        let pk = merchant.public_key().to_hex();
        let now = listing::now();
        let parent_a = format!("30402:{pk}:hoodie");

        let parent = signed_listing(
            &merchant,
            "hoodie",
            "Genesis Hoodie",
            "100000",
            now - 10,
            vec![vec!["type", "variable", "physical"]],
        );
        app.ingest_event(&parent).unwrap();
        for size in ["S", "M"] {
            for colour in ["Black", "Charcoal"] {
                let d = format!("hoodie-{size}-{colour}");
                let ev = signed_listing(
                    &merchant,
                    &d,
                    &format!("Genesis Hoodie - {size} - {colour}"),
                    "100000",
                    now - 5,
                    vec![
                        vec!["type", "variation", "physical"],
                        vec!["a", &parent_a],
                        vec!["spec", "Size", size],
                        vec!["spec", "Colour", colour],
                    ],
                );
                app.ingest_event(&ev).unwrap();
            }
        }
        // Save two specific child variations; Saved must stay uncollapsed.
        let s_black = format!("{pk}:hoodie-S-Black");
        let m_charcoal = format!("{pk}:hoodie-M-Charcoal");
        app.command(&serde_json::json!({"type":"save","id":s_black}).to_string())
            .unwrap();
        let raw = app
            .command(&serde_json::json!({"type":"save","id":m_charcoal}).to_string())
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(snap["listings"].as_array().unwrap().len(), 1);
        assert_eq!(snap["listings"][0]["id"], format!("{pk}:hoodie"));
        assert_eq!(snap["saved_listings"].as_array().unwrap().len(), 2);

        // Search for "Charcoal" matches only Charcoal children, collapsed to 1 representative.
        let raw = app
            .command(
                &serde_json::json!({"type":"set_filter","query":"Charcoal","side":"all","ai_search":false,"network_only":false})
                    .to_string(),
            )
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(snap["listings"].as_array().unwrap().len(), 1);
        assert!(
            snap["listings"][0]["id"]
                .as_str()
                .unwrap()
                .ends_with("-Charcoal")
        );

        // Profile listings also collapse to 1 card.
        let raw = app
            .command(&serde_json::json!({"type":"load_profile","author":pk}).to_string())
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            snap["profile_listings"]["listings"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Load variations on parent -> 4 choices, 0 axes (total chips 4 == choices 4 -> single row).
        // Add a 3rd size so 3x2 = 6 choices > 5 chips -> 2 compact axes!
        for colour in ["Black", "Charcoal"] {
            let ev = signed_listing(
                &merchant,
                &format!("hoodie-L-{colour}"),
                &format!("Genesis Hoodie - L - {colour}"),
                "100000",
                now - 5,
                vec![
                    vec!["type", "variation", "physical"],
                    vec!["a", &parent_a],
                    vec!["spec", "Size", "L"],
                    vec!["spec", "Colour", colour],
                ],
            );
            app.ingest_event(&ev).unwrap();
        }
        let raw = app
            .command(
                &serde_json::json!({"type":"load_variations","id":format!("{pk}:hoodie")})
                    .to_string(),
            )
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let vars = &snap["listing_variations"];
        assert_eq!(vars["group_id"], format!("{pk}:hoodie"));
        assert_eq!(vars["choices"].as_array().unwrap().len(), 6);
        assert_eq!(vars["axes"].as_array().unwrap().len(), 2);
        assert_eq!(vars["loading"], false);

        // Switch active_id to M-Charcoal -> Size=M and Colour=Charcoal selected, Size=L targets L-Charcoal.
        let raw = app
            .command(&serde_json::json!({"type":"load_variations","id":m_charcoal}).to_string())
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let axes = snap["listing_variations"]["axes"].as_array().unwrap();
        let size_opts = axes[0]["options"].as_array().unwrap();
        assert_eq!(size_opts[1]["value"], "M");
        assert_eq!(size_opts[1]["selected"], true);
        assert_eq!(size_opts[2]["value"], "L");
        assert_eq!(
            size_opts[2]["listing_id"],
            format!("{pk}:hoodie-L-Charcoal")
        );

        // Close variations clears snapshot field cleanly.
        let raw = app
            .command(&serde_json::json!({"type":"close_variations","id":m_charcoal}).to_string())
            .unwrap();
        let snap: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert!(snap.get("listing_variations").is_none());

        app.shutdown();
    }

    #[test]
    fn load_variations_fetches_scoped_siblings_from_relay_rejects_spoofs_and_caches_group() {
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio_tungstenite::{accept_async, tungstenite::Message};

        let merchant = Keys::generate();
        let attacker = Keys::generate();
        let pk = merchant.public_key().to_hex();
        let now = listing::now();
        let parent_a = format!("30402:{pk}:hoodie");

        let parent = signed_listing(
            &merchant,
            "hoodie",
            "Genesis Hoodie",
            "100000",
            now - 10,
            vec![vec!["type", "variable", "physical"]],
        );
        let remote_s = signed_listing(
            &merchant,
            "hoodie-s",
            "Genesis Hoodie - S",
            "100000",
            now - 5,
            vec![
                vec!["type", "variation", "physical"],
                vec!["a", &parent_a],
                vec!["spec", "Size", "S"],
            ],
        );
        let remote_m = signed_listing(
            &merchant,
            "hoodie-m",
            "Genesis Hoodie - M",
            "100000",
            now - 4,
            vec![
                vec!["type", "variation", "physical"],
                vec!["a", &parent_a],
                vec!["spec", "Size", "M"],
            ],
        );
        let spoof = signed_listing(
            &attacker,
            "hoodie-spoof",
            "Fake Hoodie",
            "1",
            now - 3,
            vec![
                vec!["type", "variation", "physical"],
                vec!["a", &parent_a],
                vec!["spec", "Size", "L"],
            ],
        );

        let rt = tokio::runtime::Runtime::new().unwrap();
        let (relay_url, req_count, server) = rt.block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("ws://{}", listener.local_addr().unwrap());
            let reqs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let reqs_task = reqs.clone();
            let reply_events = vec![remote_s.clone(), remote_m.clone(), spoof.clone()];
            let handle = tokio::spawn(async move {
                loop {
                    let Ok((stream, _)) = listener.accept().await else {
                        break;
                    };
                    let reqs = reqs_task.clone();
                    let events = reply_events.clone();
                    tokio::spawn(async move {
                        let Ok(mut ws) = accept_async(stream).await else {
                            return;
                        };
                        while let Some(Ok(msg)) = ws.next().await {
                            match msg {
                                Message::Ping(bytes) => {
                                    let _ = ws.send(Message::Pong(bytes)).await;
                                }
                                Message::Text(text) => {
                                    let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
                                    else {
                                        continue;
                                    };
                                    if val.get(0).and_then(|v| v.as_str()) == Some("REQ")
                                        && let Some(sub_id) = val.get(1).and_then(|v| v.as_str())
                                    {
                                        let has_a_filter = val
                                            .as_array()
                                            .into_iter()
                                            .flatten()
                                            .skip(2)
                                            .any(|f| f.get("#a").is_some());
                                        if has_a_filter {
                                            reqs.fetch_add(1, AtomicOrdering::SeqCst);
                                            for ev in &events {
                                                let msg = serde_json::json!(["EVENT", sub_id, ev]);
                                                let _ = ws
                                                    .send(Message::Text(msg.to_string().into()))
                                                    .await;
                                            }
                                        }
                                        let eose = serde_json::json!(["EOSE", sub_id]);
                                        let _ =
                                            ws.send(Message::Text(eose.to_string().into())).await;
                                    }
                                }
                                _ => {}
                            }
                        }
                    });
                }
            });
            (url, reqs, handle)
        });

        let dir = tempfile::tempdir().unwrap();
        Store::open(&dir.path().join("market.sqlite"))
            .unwrap()
            .save_settings(&crate::model::Settings {
                relays: vec![relay_url],
                ..Default::default()
            })
            .unwrap();
        let app = crate::Market::open(dir.path(), &crate::generate_secret_key(), false).unwrap();
        app.ingest_event(&parent).unwrap();

        let parent_id = format!("{pk}:hoodie");
        app.command(&serde_json::json!({"type":"load_variations","id":parent_id}).to_string())
            .unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let snap = loop {
            let raw = app.snapshot().unwrap();
            let s: serde_json::Value = serde_json::from_str(&raw).unwrap();
            if s["listing_variations"]["loading"] == false
                && s["listing_variations"]["choices"]
                    .as_array()
                    .is_some_and(|c| c.len() == 2)
            {
                break s;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for variation relay fetch: reqs={} snap={}",
                req_count.load(AtomicOrdering::SeqCst),
                s["listing_variations"]
            );
            std::thread::sleep(Duration::from_millis(50));
        };

        let choices = snap["listing_variations"]["choices"].as_array().unwrap();
        assert_eq!(choices.len(), 2);
        assert_eq!(choices[0]["label"], "S");
        assert_eq!(choices[1]["label"], "M");
        assert_eq!(req_count.load(AtomicOrdering::SeqCst), 1);

        // Switching to a fetched child variant must reuse cached group with zero extra relay queries.
        let child_id = format!("{pk}:hoodie-m");
        let raw = app
            .command(&serde_json::json!({"type":"load_variations","id":child_id}).to_string())
            .unwrap();
        let snap2: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(snap2["listing_variations"]["loading"], false);
        assert_eq!(snap2["listing_variations"]["active_id"], child_id);
        assert_eq!(req_count.load(AtomicOrdering::SeqCst), 1);

        // Re-opening after close also hits the fetched_variation_groups cache.
        app.command(&serde_json::json!({"type":"close_variations","id":parent_id}).to_string())
            .unwrap();
        let raw = app
            .command(&serde_json::json!({"type":"load_variations","id":parent_id}).to_string())
            .unwrap();
        let snap3: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(snap3["listing_variations"]["loading"], false);
        assert_eq!(req_count.load(AtomicOrdering::SeqCst), 1);

        app.shutdown();
        server.abort();
    }
}
