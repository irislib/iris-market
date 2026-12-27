//! Resource-optimized local Non-Negative Bayesian Ridge personalization model
//! for Iris Market's Home (`Suggested`) feed.
//!
//! Shares its calibrated prior and constants with `web/src/home-linear.ts` via
//! `shared/home-feed.json` (`data/home-feed.json`). All signals remain strictly
//! local to the device and are recorded only from explicit user actions (orders,
//! basket additions, enquiries, saves, explicit detail-page views with active
//! dwell, and submitted search queries) — never passive Home-feed idling.

use crate::{
    model::{HomePersonalDefaults, Listing, PersonalHomeSummary, home_defaults},
    profiles::Profiles,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
use unicode_normalization::UnicodeNormalization;

const MAX_FEATURE_CACHE: usize = 6_000;

pub const HOME_LINEAR_FEATURE_COUNT: usize = 9;
pub const MIN_DWELL_MS: u64 = 4_000;
pub const MAX_DWELL_MS: u64 = 45_000;
pub const MAX_LOCAL_SIGNALS: usize = 64;
pub const MAX_SEARCH_SIGNALS: usize = 16;
pub const MAX_STORED_SELLERS: usize = 48;
pub const MAX_STORED_TOPICS: usize = 48;
pub const MAX_STORED_KEYWORDS: usize = 64;
pub const MAX_STORED_SEARCH_TERMS: usize = 32;
pub const MAX_STORED_LOCATIONS: usize = 24;
pub const MAX_STORED_COORDS: usize = 16;

const MAX_TRAIN_POSITIVES: usize = 64;
const MAX_TRAIN_NEGATIVES: usize = 192;
const COORDINATE_DESCENT_SWEEPS: usize = 60;
const RETRAIN_MIN_INTERVAL_SECS: u64 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarketSignalKind {
    Open,
    Save,
    Enquiry,
    Basket,
    Order,
}

impl MarketSignalKind {
    fn priority(self) -> u8 {
        match self {
            Self::Open => 1,
            Self::Save => 2,
            Self::Enquiry => 3,
            Self::Basket => 4,
            Self::Order => 5,
        }
    }

    fn is_commercial(self) -> bool {
        matches!(self, Self::Order | Self::Basket | Self::Enquiry)
    }

    fn code(self) -> u8 {
        match self {
            Self::Open => 0,
            Self::Save => 1,
            Self::Enquiry => 2,
            Self::Basket => 3,
            Self::Order => 4,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::Open),
            1 => Some(Self::Save),
            2 => Some(Self::Enquiry),
            3 => Some(Self::Basket),
            4 => Some(Self::Order),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HomeLinearStage {
    InsufficientData,
    Prior,
    Personalized,
}

impl HomeLinearStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InsufficientData => "insufficient-data",
            Self::Prior => "prior",
            Self::Personalized => "personalized",
        }
    }
}

#[derive(Debug, Clone)]
pub struct LocalMarketSignal {
    pub listing_id: String,
    pub author: String,
    pub kind: MarketSignalKind,
    pub at: u64,
    pub dwell_ms: Option<u64>,
    pub was_opened: bool,
    pub topics: Vec<String>,
    pub keywords: Vec<String>,
    pub location_tokens: Vec<String>,
    pub coord: Option<[f64; 2]>,
}

#[derive(Debug, Clone)]
pub struct LocalSearchSignal {
    pub terms: Vec<String>,
    pub at: u64,
}

#[derive(Debug, Clone, Default)]
pub struct SellerAffinity {
    pub p: f64,
    pub s: f64,
    pub v: f64,
    pub w: f64,
    pub n: usize,
}

#[derive(Debug, Clone)]
pub struct GeoAnchor {
    pub lon: f64,
    pub lat: f64,
    pub w: f64,
    listing_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SelfContribution {
    pub kind: MarketSignalKind,
    pub p: f64,
    pub s: f64,
    pub v: f64,
    pub w: f64,
    pub topic_step: f64,
    pub kw_step: f64,
    pub loc_step: f64,
}

#[derive(Debug, Clone, Default)]
pub struct HomeLinearStats {
    pub engaged: usize,
    pub purchases: usize,
    pub saves: usize,
    pub views: usize,
    pub searches: usize,
    pub sellers: usize,
    pub categories: usize,
    pub keywords: usize,
    pub positives: usize,
    pub negatives: usize,
    pub train_ms: f64,
}

#[derive(Debug, Clone)]
pub struct HomeLinearModelState {
    pub version: u32,
    pub viewer: String,
    pub stage: HomeLinearStage,
    pub updated_at: u64,
    pub intercept: f64,
    pub weights: [f64; HOME_LINEAR_FEATURE_COUNT],
    pub means: [f64; HOME_LINEAR_FEATURE_COUNT],
    pub stds: [f64; HOME_LINEAR_FEATURE_COUNT],
    pub sellers: HashMap<String, SellerAffinity>,
    pub topics: HashMap<String, f64>,
    pub keywords: HashMap<String, f64>,
    pub search_terms: HashMap<String, f64>,
    pub locations: HashMap<String, f64>,
    pub coords: Vec<GeoAnchor>,
    pub ordered_ids: HashSet<String>,
    pub self_contrib: HashMap<String, SelfContribution>,
    pub stats: HomeLinearStats,
}

#[derive(Debug, Clone)]
pub struct ListingTextFeatures {
    pub topics: Vec<String>,
    pub keywords: Vec<String>,
    pub location_tokens: Vec<String>,
    pub search_match_terms: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct LinearExample {
    pub features: [f64; HOME_LINEAR_FEATURE_COUNT],
    pub is_positive: bool,
    pub target: f64,
    pub sample_weight: f64,
}

fn cfg() -> &'static HomePersonalDefaults {
    &home_defaults().personal
}

fn is_generic_topic(word: &str) -> bool {
    matches!(
        word,
        "other"
            | "general"
            | "misc"
            | "miscellaneous"
            | "listing"
            | "listings"
            | "market"
            | "marketplace"
            | "nostr"
            | "forsale"
            | "sale"
            | "sell"
            | "buy"
            | "offer"
            | "request"
            | "item"
            | "items"
            | "product"
            | "products"
            | "shop"
            | "store"
            | "shopstr"
            | "plebchain"
            | "classified"
            | "classifieds"
    )
}

fn is_keyword_stopword(word: &str) -> bool {
    matches!(
        word,
        "the"
            | "and"
            | "for"
            | "are"
            | "but"
            | "not"
            | "you"
            | "all"
            | "can"
            | "had"
            | "her"
            | "was"
            | "one"
            | "our"
            | "out"
            | "day"
            | "get"
            | "has"
            | "him"
            | "his"
            | "how"
            | "its"
            | "may"
            | "new"
            | "now"
            | "old"
            | "see"
            | "two"
            | "way"
            | "who"
            | "did"
            | "let"
            | "put"
            | "say"
            | "she"
            | "too"
            | "use"
            | "this"
            | "that"
            | "with"
            | "from"
            | "have"
            | "your"
            | "about"
            | "just"
            | "more"
            | "what"
            | "when"
            | "where"
            | "which"
            | "their"
            | "there"
            | "they"
            | "them"
            | "then"
            | "than"
            | "been"
            | "were"
            | "will"
            | "would"
            | "could"
            | "should"
            | "into"
            | "onto"
            | "over"
            | "under"
            | "some"
            | "such"
            | "only"
            | "very"
            | "also"
            | "here"
            | "even"
            | "most"
            | "much"
            | "many"
            | "make"
            | "made"
            | "like"
            | "time"
            | "know"
            | "take"
            | "year"
            | "good"
            | "come"
            | "back"
            | "after"
            | "first"
            | "well"
            | "work"
            | "want"
            | "give"
            | "look"
            | "think"
            | "really"
            | "still"
            | "being"
            | "going"
            | "doing"
            | "these"
            | "those"
            | "because"
            | "through"
            | "before"
            | "while"
            | "without"
            | "every"
            | "always"
            | "never"
            | "today"
            | "tonight"
            | "item"
            | "items"
            | "product"
            | "products"
            | "listing"
            | "listings"
            | "offer"
            | "offers"
            | "request"
            | "requests"
            | "sell"
            | "selling"
            | "sold"
            | "buy"
            | "buying"
            | "price"
            | "free"
            | "sale"
            | "forsale"
            | "used"
            | "mint"
            | "condition"
            | "great"
            | "nice"
            | "excellent"
            | "working"
            | "clean"
            | "available"
            | "local"
            | "ship"
            | "shipping"
            | "pickup"
            | "delivery"
            | "original"
            | "included"
            | "includes"
            | "comes"
            | "ready"
            | "eur"
            | "usd"
            | "gbp"
            | "sat"
            | "sats"
            | "btc"
            | "obo"
            | "contact"
            | "message"
            | "details"
            | "photo"
            | "photos"
            | "picture"
            | "pictures"
            | "size"
            | "small"
            | "medium"
            | "large"
            | "color"
            | "brand"
            | "piece"
            | "set"
            | "box"
            | "pack"
            | "bundle"
            | "lot"
            | "http"
            | "https"
            | "www"
            | "com"
            | "org"
            | "net"
            | "nostr"
            | "market"
            | "marketplace"
            | "other"
            | "general"
            | "misc"
    )
}

fn is_generic_location(word: &str) -> bool {
    matches!(
        word,
        "online"
            | "worldwide"
            | "global"
            | "anywhere"
            | "remote"
            | "shipping"
            | "ship"
            | "virtual"
            | "digital"
            | "internet"
            | "everywhere"
            | "none"
            | "unknown"
            | "international"
            | "earth"
            | "world"
    )
}

pub fn stem_market_word(word: &str) -> String {
    if !word
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return word.to_owned();
    }
    if word.len() > 4 && word.ends_with("ies") {
        let mut out = String::with_capacity(word.len() - 2);
        out.push_str(&word[..word.len() - 3]);
        out.push('y');
        return out;
    }
    if word.len() > 4
        && word.ends_with("es")
        && (word.ends_with("ches")
            || word.ends_with("shes")
            || word.ends_with("xes")
            || word.ends_with("zes")
            || word.ends_with("sses")
            || word.ends_with("oes"))
    {
        return word[..word.len() - 2].to_owned();
    }
    if word.len() > 3
        && word.ends_with('s')
        && !word.ends_with("ss")
        && !word.ends_with("us")
        && !word.ends_with("is")
    {
        return word[..word.len() - 1].to_owned();
    }
    word.to_owned()
}

fn strip_urls_and_nostr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for token in input.split_whitespace() {
        let lower = token.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            out.push(' ');
            continue;
        }
        let body = lower.strip_prefix("nostr:").unwrap_or(&lower);
        let is_nostr_ref = [
            "npub1",
            "nsec1",
            "note1",
            "nprofile1",
            "nevent1",
            "naddr1",
            "nhash1",
        ]
        .iter()
        .any(|prefix| {
            body.starts_with(prefix)
                && body.len() > prefix.len() + 8
                && body
                    .trim_end_matches(|c: char| !c.is_alphanumeric())
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        });
        if is_nostr_ref {
            out.push(' ');
        } else {
            out.push_str(token);
            out.push(' ');
        }
    }
    out
}

fn normalize_words(text: &str, max_chars: usize) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let slice: String = text.chars().take(max_chars).collect();
    let stripped = strip_urls_and_nostr(&slice);
    let lowered: String = stripped.nfkc().collect::<String>().to_lowercase();
    let mut words = Vec::new();
    let mut current = String::new();
    for ch in lowered.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn clean_topic_slug(raw: &str) -> Option<String> {
    let slice: String = raw.chars().take(60).collect();
    let lowered: String = slice.nfkc().collect::<String>().to_lowercase();
    let trimmed = lowered.trim().trim_start_matches('#');
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in trimmed.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_matches('-');
    let char_len = slug.chars().count();
    if !(2..=40).contains(&char_len) || slug.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let stemmed = if slug.contains('-') || slug.contains('_') {
        slug.to_owned()
    } else {
        stem_market_word(slug)
    };
    if is_generic_topic(slug) || is_generic_topic(&stemmed) {
        return None;
    }
    Some(stemmed)
}

pub fn extract_listing_features(listing: &Listing) -> ListingTextFeatures {
    extract_text_features(
        &listing.title,
        &listing.description,
        &listing.category,
        &listing.tags,
        &listing.location,
    )
}

pub fn extract_text_features(
    title: &str,
    description: &str,
    category: &str,
    tags: &[String],
    location: &str,
) -> ListingTextFeatures {
    let mut topics = Vec::new();
    let mut seen_topics = HashSet::new();
    let mut add_topic = |raw: &str| {
        if topics.len() >= 6 {
            return;
        }
        if let Some(slug) = clean_topic_slug(raw)
            && seen_topics.insert(slug.clone())
        {
            topics.push(slug);
        }
    };
    if !category.is_empty() {
        add_topic(category);
    }
    for tag in tags.iter().take(12) {
        add_topic(tag);
    }

    let mut keywords = Vec::new();
    let mut seen_kw = HashSet::new();
    let mut add_keywords = |text: &str, max_chars: usize, limit: usize| {
        if text.is_empty() {
            return;
        }
        let mut added = 0;
        for part in normalize_words(text, max_chars) {
            let len = part.chars().count();
            if !(3..=24).contains(&len) || part.chars().all(|c| c.is_ascii_digit()) {
                continue;
            }
            let stemmed = stem_market_word(&part);
            if is_keyword_stopword(&part)
                || is_keyword_stopword(&stemmed)
                || !seen_kw.insert(stemmed.clone())
            {
                continue;
            }
            keywords.push(stemmed);
            added += 1;
            if added >= limit || keywords.len() >= 10 {
                break;
            }
        }
    };
    add_keywords(title, 200, 6);
    add_keywords(description, 400, 10);

    let mut location_tokens = Vec::new();
    let mut seen_loc = HashSet::new();
    for part in normalize_words(location, 120) {
        let len = part.chars().count();
        if !(2..=32).contains(&len)
            || part.chars().all(|c| c.is_ascii_digit())
            || is_generic_location(&part)
            || !seen_loc.insert(part.clone())
        {
            continue;
        }
        location_tokens.push(part);
        if location_tokens.len() >= 3 {
            break;
        }
    }

    let mut search_set = HashSet::new();
    let mut search_match_terms = Vec::new();
    for k in &keywords {
        if search_set.insert(k.clone()) {
            search_match_terms.push(k.clone());
        }
    }
    for t in &topics {
        if search_set.insert(t.clone()) {
            search_match_terms.push(t.clone());
        }
        if t.contains('-') || t.contains('_') {
            for piece in t.split(['-', '_']) {
                let s = stem_market_word(piece);
                if s.chars().count() >= 2
                    && !is_keyword_stopword(&s)
                    && search_set.insert(s.clone())
                {
                    search_match_terms.push(s);
                }
            }
        }
    }
    for loc in &location_tokens {
        if search_set.insert(loc.clone()) {
            search_match_terms.push(loc.clone());
        }
    }

    ListingTextFeatures {
        topics,
        keywords,
        location_tokens,
        search_match_terms,
    }
}

pub fn extract_search_query_terms(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for part in normalize_words(query, 200) {
        let len = part.chars().count();
        if !(2..=24).contains(&len) || part.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let stemmed = stem_market_word(&part);
        if is_keyword_stopword(&part)
            || is_keyword_stopword(&stemmed)
            || !seen.insert(stemmed.clone())
        {
            continue;
        }
        out.push(stemmed);
        if out.len() >= 6 {
            break;
        }
    }
    out
}

pub fn dwell_multiplier(dwell_ms: Option<u64>) -> f64 {
    let Some(ms) = dwell_ms else { return 1.0 };
    if ms < MIN_DWELL_MS {
        return 1.0;
    }
    let clamped = ms.min(MAX_DWELL_MS) as f64;
    let ratio = ((clamped - MIN_DWELL_MS as f64) / 5_000.0).ln_1p()
        / (((MAX_DWELL_MS - MIN_DWELL_MS) as f64) / 5_000.0).ln_1p();
    1.0 + 0.6 * ratio.clamp(0.0, 1.0)
}

pub fn signal_weight(kind: MarketSignalKind, dwell_ms: Option<u64>) -> f64 {
    let w = &cfg().signal_weights;
    match kind {
        MarketSignalKind::Open => w.open * dwell_multiplier(dwell_ms),
        MarketSignalKind::Save => w.save,
        MarketSignalKind::Enquiry => w.enquiry,
        MarketSignalKind::Basket => w.basket,
        MarketSignalKind::Order => w.order,
    }
}

pub fn signal_target(kind: MarketSignalKind, dwell_ms: Option<u64>) -> f64 {
    let t = &cfg().signal_targets;
    match kind {
        MarketSignalKind::Open => {
            let bonus = ((dwell_multiplier(dwell_ms) - 1.0) / 0.6).clamp(0.0, 1.0);
            t.open + 0.12 * bonus
        }
        MarketSignalKind::Save => t.save,
        MarketSignalKind::Enquiry => t.enquiry,
        MarketSignalKind::Basket => t.basket,
        MarketSignalKind::Order => t.order,
    }
}

pub fn recency_decay(at: u64, now: u64, half_life_days: f64) -> f64 {
    let age_days = now.saturating_sub(at) as f64 / 86_400.0;
    0.5_f64.powf(age_days / half_life_days)
}

fn round3(v: f64) -> f64 {
    (v * 1_000.0).round() / 1_000.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn valid_coord(coord: [f64; 2]) -> bool {
    coord[0].is_finite()
        && coord[1].is_finite()
        && coord[0].abs() <= 180.0
        && coord[1].abs() <= 90.0
}

fn haversine_km(lon1: f64, lat1: f64, lon2: f64, lat2: f64) -> f64 {
    let rad = std::f64::consts::PI / 180.0;
    let dlat = (lat2 - lat1) * rad;
    let dlon = (lon2 - lon1) * rad;
    let h = (dlat / 2.0).sin().powi(2)
        + (lat1 * rad).cos() * (lat2 * rad).cos() * (dlon / 2.0).sin().powi(2);
    12_742.0 * h.min(1.0).sqrt().asin()
}

fn graph_score_of(distance: Option<u32>, known_followers: usize) -> f64 {
    let trust = match distance {
        Some(0 | 1) => 2.5,
        Some(2) => 1.5,
        Some(3) => 0.75,
        _ => 0.0,
    };
    let known = (((known_followers + 1) as f64).log2() / 4.0).min(1.25);
    trust + known
}

fn top_k_mean<F: Fn(&str) -> f64>(values: &[String], lookup: F, k: usize) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let (mut s0, mut s1, mut s2) = (0.0_f64, 0.0_f64, 0.0_f64);
    for value in values {
        let v = lookup(value);
        if v <= 0.0 {
            continue;
        }
        if v >= s0 {
            s2 = s1;
            s1 = s0;
            s0 = v;
        } else if v >= s1 {
            s2 = s1;
            s1 = v;
        } else if v > s2 {
            s2 = v;
        }
    }
    if s0 <= 0.0 {
        return 0.0;
    }
    if k <= 1 || s1 <= 0.0 {
        return s0;
    }
    if k == 2 || s2 <= 0.0 {
        return (s0 + s1) / 2.0;
    }
    (s0 + s1 + s2) / 3.0
}

fn top_n_map<V: Clone>(
    map: HashMap<String, V>,
    score: impl Fn(&V) -> f64,
    max: usize,
    transform: impl Fn(V) -> V,
) -> HashMap<String, V> {
    let mut items: Vec<(String, V)> = map.into_iter().filter(|(_, v)| score(v) > 0.0).collect();
    items.sort_by(|a, b| {
        score(&b.1)
            .total_cmp(&score(&a.1))
            .then_with(|| a.0.cmp(&b.0))
    });
    items.truncate(max);
    items.into_iter().map(|(k, v)| (k, transform(v))).collect()
}

pub fn fit_non_negative_bayesian_ridge(
    examples: &[LinearExample],
    lambda: f64,
    prior_weights: &[f64; HOME_LINEAR_FEATURE_COUNT],
) -> (
    f64,
    [f64; HOME_LINEAR_FEATURE_COUNT],
    [f64; HOME_LINEAR_FEATURE_COUNT],
    [f64; HOME_LINEAR_FEATURE_COUNT],
) {
    let d = HOME_LINEAR_FEATURE_COUNT;
    let n = examples.len();
    let mut means = [0.0; HOME_LINEAR_FEATURE_COUNT];
    let mut stds = [1.0; HOME_LINEAR_FEATURE_COUNT];
    if n > 0 {
        let nf = n as f64;
        for j in 0..d {
            let sum: f64 = examples.iter().map(|e| e.features[j]).sum();
            let mean = sum / nf;
            means[j] = mean;
            let var: f64 = examples
                .iter()
                .map(|e| (e.features[j] - mean).powi(2))
                .sum::<f64>()
                / nf;
            let std = var.sqrt();
            stds[j] = if std > 1e-6 { std } else { 1.0 };
        }
    }

    const P: usize = HOME_LINEAR_FEATURE_COUNT + 1;
    let mut prior = [0.0; P];
    for j in 0..d {
        prior[j + 1] = prior_weights[j].max(0.0);
    }

    let mut pos_weight_sum = 0.0;
    let mut neg_weight_sum = 0.0;
    for ex in examples {
        if ex.is_positive {
            pos_weight_sum += ex.sample_weight;
        } else {
            neg_weight_sum += ex.sample_weight;
        }
    }
    let neg_scale = if pos_weight_sum > 0.0 && neg_weight_sum > 0.0 {
        pos_weight_sum / neg_weight_sum
    } else {
        1.0
    };

    let mut g = [0.0; P * P];
    let mut rhs = [0.0; P];
    g[0] = 1e-4;
    for j in 1..P {
        g[j * P + j] = lambda;
        rhs[j] = lambda * prior[j];
    }

    let mut z = [0.0; P];
    z[0] = 1.0;
    for ex in examples {
        let sw = if ex.is_positive {
            ex.sample_weight
        } else {
            ex.sample_weight * neg_scale
        };
        for j in 0..d {
            z[j + 1] = (ex.features[j] - means[j]) / stds[j];
        }
        for r in 0..P {
            let zr = z[r] * sw;
            rhs[r] += zr * ex.target;
            let row = r * P;
            for c in r..P {
                g[row + c] += zr * z[c];
            }
        }
    }
    for r in 0..P {
        for c in 0..r {
            g[r * P + c] = g[c * P + r];
        }
    }

    let mut theta = prior;
    theta[0] = cfg().intercept;
    for _ in 0..COORDINATE_DESCENT_SWEEPS {
        let mut max_delta = 0.0_f64;
        for j in 0..P {
            let mut acc = rhs[j];
            let row = j * P;
            for k in 0..P {
                if k != j {
                    acc -= g[row + k] * theta[k];
                }
            }
            let mut next = acc / g[row + j];
            if j > 0 && next < 0.0 {
                next = 0.0;
            }
            max_delta = max_delta.max((next - theta[j]).abs());
            theta[j] = next;
        }
        if max_delta < 1e-9 {
            break;
        }
    }

    let mut weights = [0.0; HOME_LINEAR_FEATURE_COUNT];
    weights.copy_from_slice(&theta[1..]);
    (theta[0], weights, means, stds)
}

fn prior_arrays() -> (
    f64,
    [f64; HOME_LINEAR_FEATURE_COUNT],
    [f64; HOME_LINEAR_FEATURE_COUNT],
    [f64; HOME_LINEAR_FEATURE_COUNT],
) {
    let c = cfg();
    let mut w = [0.0; HOME_LINEAR_FEATURE_COUNT];
    let mut m = [0.0; HOME_LINEAR_FEATURE_COUNT];
    let mut s = [1.0; HOME_LINEAR_FEATURE_COUNT];
    for j in 0..HOME_LINEAR_FEATURE_COUNT {
        w[j] = c.weights.get(j).copied().unwrap_or(0.0);
        m[j] = c.means.get(j).copied().unwrap_or(0.0);
        let sd = c.stds.get(j).copied().unwrap_or(1.0);
        s[j] = if sd > 1e-6 { sd } else { 1.0 };
    }
    (c.intercept, w, m, s)
}

pub fn create_empty_model(viewer: &str, now: u64) -> HomeLinearModelState {
    let (intercept, weights, means, stds) = prior_arrays();
    HomeLinearModelState {
        version: cfg().version,
        viewer: viewer.to_owned(),
        stage: HomeLinearStage::InsufficientData,
        updated_at: now,
        intercept,
        weights,
        means,
        stds,
        sellers: HashMap::new(),
        topics: HashMap::new(),
        keywords: HashMap::new(),
        search_terms: HashMap::new(),
        locations: HashMap::new(),
        coords: Vec::new(),
        ordered_ids: HashSet::new(),
        self_contrib: HashMap::new(),
        stats: HomeLinearStats::default(),
    }
}

pub fn is_model_active(model: &HomeLinearModelState) -> bool {
    model.version == cfg().version && model.stage != HomeLinearStage::InsufficientData
}

struct AggregatedSignal {
    listing_id: String,
    author: String,
    kind: MarketSignalKind,
    at: u64,
    purchase: f64,
    save: f64,
    view: f64,
    weight: f64,
    target: f64,
    topics: Vec<String>,
    keywords: Vec<String>,
    location_tokens: Vec<String>,
    coord: Option<[f64; 2]>,
}

fn get_or_extract_features(
    cache: &mut HashMap<String, Arc<ListingTextFeatures>>,
    listing: &Listing,
) -> Arc<ListingTextFeatures> {
    if !listing.event_id.is_empty() {
        if let Some(cached) = cache.get(&listing.event_id) {
            return Arc::clone(cached);
        }
        let extracted = Arc::new(extract_listing_features(listing));
        if cache.len() >= MAX_FEATURE_CACHE {
            cache.clear();
        }
        cache.insert(listing.event_id.clone(), Arc::clone(&extracted));
        extracted
    } else {
        Arc::new(extract_listing_features(listing))
    }
}

pub fn train_home_linear_model(
    viewer: &str,
    local_signals: &[LocalMarketSignal],
    searches: &[LocalSearchSignal],
    listings: &[Listing],
    profiles: &Profiles,
    now: u64,
) -> HomeLinearModelState {
    let mut cache = HashMap::new();
    train_home_linear_model_with_cache(
        viewer,
        local_signals,
        searches,
        listings,
        profiles,
        now,
        &mut cache,
    )
}

fn train_home_linear_model_with_cache(
    viewer: &str,
    local_signals: &[LocalMarketSignal],
    searches: &[LocalSearchSignal],
    listings: &[Listing],
    profiles: &Profiles,
    now: u64,
    feature_cache: &mut HashMap<String, Arc<ListingTextFeatures>>,
) -> HomeLinearModelState {
    let started = std::time::Instant::now();
    let c = cfg();
    let listing_by_id: HashMap<&str, &Listing> =
        listings.iter().map(|l| (l.id.as_str(), l)).collect();

    // 1. Aggregate deduplicated explicit viewer signals per listing.
    let mut agg_map: HashMap<String, AggregatedSignal> = HashMap::new();
    for s in local_signals {
        if s.listing_id.is_empty() || s.author.is_empty() || s.author == viewer {
            continue;
        }
        let listing = listing_by_id.get(s.listing_id.as_str()).copied();
        let extracted = listing.map(|l| get_or_extract_features(feature_cache, l));
        let topics = if !s.topics.is_empty() {
            s.topics.clone()
        } else {
            extracted
                .as_ref()
                .map(|e| e.topics.clone())
                .unwrap_or_default()
        };
        let keywords = if !s.keywords.is_empty() {
            s.keywords.clone()
        } else {
            extracted
                .as_ref()
                .map(|e| e.keywords.clone())
                .unwrap_or_default()
        };
        let location_tokens = if !s.location_tokens.is_empty() {
            s.location_tokens.clone()
        } else {
            extracted
                .as_ref()
                .map(|e| e.location_tokens.clone())
                .unwrap_or_default()
        };
        let coord = s.coord.or_else(|| {
            listing
                .and_then(|l| l.coordinates)
                .filter(|pt| valid_coord(*pt))
                .map(|pt| [round2(pt[0]), round2(pt[1])])
        });
        let w = signal_weight(s.kind, s.dwell_ms);
        let t = signal_target(s.kind, s.dwell_ms);

        match agg_map.get_mut(&s.listing_id) {
            None => {
                agg_map.insert(
                    s.listing_id.clone(),
                    AggregatedSignal {
                        listing_id: s.listing_id.clone(),
                        author: s.author.clone(),
                        kind: s.kind,
                        at: s.at,
                        purchase: if s.kind.is_commercial() { w } else { 0.0 },
                        save: if s.kind == MarketSignalKind::Save {
                            w
                        } else {
                            0.0
                        },
                        view: if s.kind == MarketSignalKind::Open {
                            w
                        } else {
                            0.0
                        },
                        weight: w,
                        target: t,
                        topics,
                        keywords,
                        location_tokens,
                        coord,
                    },
                );
            }
            Some(prev) => {
                prev.at = prev.at.max(s.at);
                if s.kind.priority() > prev.kind.priority() {
                    prev.kind = s.kind;
                }
                if s.kind.is_commercial() {
                    prev.purchase = prev.purchase.max(w);
                } else if s.kind == MarketSignalKind::Save {
                    prev.save = prev.save.max(w);
                } else {
                    prev.view = prev.view.max(w);
                }
                prev.weight = prev.weight.max(w);
                prev.target = prev.target.max(t);
                if prev.topics.is_empty() && !topics.is_empty() {
                    prev.topics = topics;
                }
                if prev.keywords.is_empty() && !keywords.is_empty() {
                    prev.keywords = keywords;
                }
                if prev.location_tokens.is_empty() && !location_tokens.is_empty() {
                    prev.location_tokens = location_tokens;
                }
                if prev.coord.is_none() && coord.is_some() {
                    prev.coord = coord;
                }
            }
        }
    }

    // 2. Recency-decayed seller, topic, keyword, location, and search affinities + LOO deltas.
    let mut seller_map: HashMap<String, SellerAffinity> = HashMap::new();
    let mut topic_map: HashMap<String, f64> = HashMap::new();
    let mut kw_map: HashMap<String, f64> = HashMap::new();
    let mut loc_map: HashMap<String, f64> = HashMap::new();
    let mut coord_list: Vec<GeoAnchor> = Vec::new();
    let mut self_contrib: HashMap<String, SelfContribution> = HashMap::new();
    let mut ordered_ids: HashSet<String> = HashSet::new();

    let mut purchase_count = 0usize;
    let mut save_count = 0usize;
    let mut view_count = 0usize;
    let mut total_raw_weight = 0.0_f64;

    for item in agg_map.values() {
        total_raw_weight += item.weight;
        if item.kind.is_commercial() {
            purchase_count += 1;
        } else if item.kind == MarketSignalKind::Save {
            save_count += 1;
        } else {
            view_count += 1;
        }
        if item.kind == MarketSignalKind::Order {
            ordered_ids.insert(item.listing_id.clone());
        }

        let dec = recency_decay(item.at, now, c.half_life_days);
        let dec_kw = recency_decay(item.at, now, c.keyword_half_life_days);
        let p_c = dec * item.purchase;
        let s_c = dec * item.save;
        let v_c = dec * item.view;
        let w_c = dec * item.weight;

        let seller = seller_map.entry(item.author.clone()).or_default();
        seller.p += p_c;
        seller.s += s_c;
        seller.v += v_c;
        seller.w += w_c;

        let topic_step = w_c.min(3.0);
        for tag in &item.topics {
            *topic_map.entry(tag.clone()).or_insert(0.0) += topic_step;
        }

        let kw_step = (dec_kw * item.weight).min(2.5) * 0.75;
        for kw in &item.keywords {
            *kw_map.entry(kw.clone()).or_insert(0.0) += kw_step;
        }

        let loc_step = w_c.min(2.0) * 0.6;
        for tok in &item.location_tokens {
            *loc_map.entry(tok.clone()).or_insert(0.0) += loc_step;
        }

        if let Some([lon, lat]) = item.coord {
            coord_list.push(GeoAnchor {
                lon,
                lat,
                w: w_c.min(2.0) * 0.5,
                listing_id: Some(item.listing_id.clone()),
            });
        }

        self_contrib.insert(
            item.listing_id.clone(),
            SelfContribution {
                kind: item.kind,
                p: round3(p_c),
                s: round3(s_c),
                v: round3(v_c),
                w: round3(w_c),
                topic_step: round3(topic_step),
                kw_step: round3(kw_step),
                loc_step: round3(loc_step),
            },
        );
    }

    let mut search_map: HashMap<String, f64> = HashMap::new();
    for q in searches {
        let dec_s = recency_decay(q.at, now, c.search_half_life_days);
        let step = dec_s * 1.1;
        if step <= 0.01 {
            continue;
        }
        for term in &q.terms {
            let entry = search_map.entry(term.clone()).or_insert(0.0);
            *entry = (*entry + step).min(3.0);
        }
    }

    let mut seen_by_seller: HashMap<&str, usize> = HashMap::new();
    for l in listings {
        if l.author != viewer {
            *seen_by_seller.entry(l.author.as_str()).or_insert(0) += 1;
        }
    }
    for (pk, entry) in &mut seller_map {
        entry.n = seen_by_seller.get(pk.as_str()).copied().unwrap_or(0);
    }

    coord_list.sort_by(|a, b| b.w.total_cmp(&a.w));
    coord_list.truncate(MAX_STORED_COORDS);

    let mut relation_cache: HashMap<String, f64> = HashMap::new();
    let mut get_graph = |author: &str| -> f64 {
        if let Some(&val) = relation_cache.get(author) {
            return val;
        }
        let (dist, known) = profiles.home_relation(author);
        let val = graph_score_of(dist, known);
        relation_cache.insert(author.to_owned(), val);
        val
    };

    // 3. Leave-one-listing-out training examples.
    let mut positives: Vec<(&Listing, &AggregatedSignal)> = Vec::new();
    let mut negatives: Vec<&Listing> = Vec::new();
    for l in listings {
        if l.author == viewer {
            continue;
        }
        if let Some(agg) = agg_map.get(&l.id) {
            positives.push((l, agg));
        } else {
            negatives.push(l);
        }
    }
    positives.sort_by(|a, b| {
        b.0.created_at
            .cmp(&a.0.created_at)
            .then_with(|| a.0.id.cmp(&b.0.id))
    });
    positives.truncate(MAX_TRAIN_POSITIVES);

    negatives.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    let selected_neg: Vec<&Listing> = if negatives.len() <= MAX_TRAIN_NEGATIVES {
        negatives
    } else {
        (0..MAX_TRAIN_NEGATIVES)
            .map(|i| negatives[(i * negatives.len()) / MAX_TRAIN_NEGATIVES])
            .collect()
    };

    let geo_score_for = |coord: Option<[f64; 2]>, exclude_id: &str| -> f64 {
        let Some([lon, lat]) = coord else {
            return 0.0;
        };
        if !valid_coord([lon, lat]) || coord_list.is_empty() {
            return 0.0;
        }
        let mut sum = 0.0;
        for anchor in &coord_list {
            if anchor.listing_id.as_deref() == Some(exclude_id) {
                continue;
            }
            if (lat - anchor.lat).abs() > 0.6 {
                continue;
            }
            let km = haversine_km(lon, lat, anchor.lon, anchor.lat);
            if km < 60.0 {
                sum += anchor.w * (1.0 - km / 60.0);
            }
        }
        sum.min(3.0)
    };

    let mut build_features = |listing: &Listing| -> [f64; HOME_LINEAR_FEATURE_COUNT] {
        let aff = seller_map.get(&listing.author);
        let loo = self_contrib.get(&listing.id);
        let s_p = (aff.map_or(0.0, |a| a.p) - loo.map_or(0.0, |l| l.p)).max(0.0);
        let s_s = (aff.map_or(0.0, |a| a.s) - loo.map_or(0.0, |l| l.s)).max(0.0);
        let s_v = (aff.map_or(0.0, |a| a.v) - loo.map_or(0.0, |l| l.v)).max(0.0);
        let s_w = (aff.map_or(0.0, |a| a.w) - loo.map_or(0.0, |l| l.w)).max(0.0);
        let seen = seen_by_seller
            .get(listing.author.as_str())
            .copied()
            .unwrap_or(0);
        let eng_rate = s_w / (seen.saturating_sub(1) as f64 + 4.0);

        let extracted = get_or_extract_features(feature_cache, listing);
        let t_step = loo.map_or(0.0, |l| l.topic_step);
        let k_step = loo.map_or(0.0, |l| l.kw_step);
        let l_step = loo.map_or(0.0, |l| l.loc_step);

        let topic_score = top_k_mean(
            &extracted.topics,
            |t| (topic_map.get(t).copied().unwrap_or(0.0) - t_step).max(0.0),
            2,
        );
        let kw_score = top_k_mean(
            &extracted.keywords,
            |k| (kw_map.get(k).copied().unwrap_or(0.0) - k_step).max(0.0),
            3,
        );
        let search_score = top_k_mean(
            &extracted.search_match_terms,
            |t| search_map.get(t).copied().unwrap_or(0.0),
            2,
        );
        let loc_token_score = top_k_mean(
            &extracted.location_tokens,
            |t| (loc_map.get(t).copied().unwrap_or(0.0) - l_step).max(0.0),
            2,
        );
        let geo_score = geo_score_for(listing.coordinates, &listing.id);
        let graph = get_graph(&listing.author);

        [
            s_p.ln_1p(),
            s_s.ln_1p(),
            s_v.ln_1p(),
            eng_rate.ln_1p(),
            topic_score.ln_1p(),
            kw_score.ln_1p(),
            search_score.ln_1p(),
            ((loc_token_score + geo_score) * 0.75).ln_1p(),
            graph.ln_1p(),
        ]
    };

    // 4. Readiness gate & Non-Negative Bayesian Ridge fit.
    let engaged = agg_map.len();
    let ready_for_prior =
        engaged >= c.min_signals_for_prior || total_raw_weight >= c.min_weight_for_prior;
    let (mut intercept, mut weights, mut means, mut stds) = prior_arrays();
    let mut stage = HomeLinearStage::InsufficientData;

    if ready_for_prior
        && positives.len() >= c.min_train_positives
        && selected_neg.len() >= c.min_train_negatives
    {
        let mut examples = Vec::with_capacity(positives.len() + selected_neg.len());
        for (l, agg) in &positives {
            examples.push(LinearExample {
                features: build_features(l),
                is_positive: true,
                target: agg.target,
                sample_weight: agg.weight.min(5.0),
            });
        }
        for l in &selected_neg {
            examples.push(LinearExample {
                features: build_features(l),
                is_positive: false,
                target: 0.0,
                sample_weight: 1.0,
            });
        }
        let (fit_b, fit_w, fit_m, fit_s) =
            fit_non_negative_bayesian_ridge(&examples, c.ridge_lambda, &weights);
        if fit_w.iter().sum::<f64>() > 1e-4 {
            stage = HomeLinearStage::Personalized;
            intercept = fit_b;
            weights = fit_w;
            means = fit_m;
            stds = fit_s;
        } else {
            stage = HomeLinearStage::Prior;
        }
    } else if ready_for_prior {
        stage = HomeLinearStage::Prior;
    }

    let sellers_count = seller_map.len();
    let categories_count = topic_map.len();
    let keywords_count = kw_map.len();

    let sellers = top_n_map(
        seller_map,
        |v| v.w,
        MAX_STORED_SELLERS,
        |v| SellerAffinity {
            p: round3(v.p),
            s: round3(v.s),
            v: round3(v.v),
            w: round3(v.w),
            n: v.n,
        },
    );
    let topics = top_n_map(topic_map, |v| *v, MAX_STORED_TOPICS, round3);
    let keywords = top_n_map(kw_map, |v| *v, MAX_STORED_KEYWORDS, round3);
    let search_terms = top_n_map(search_map, |v| *v, MAX_STORED_SEARCH_TERMS, round3);
    let locations = top_n_map(loc_map, |v| *v, MAX_STORED_LOCATIONS, round3);
    let coords = coord_list
        .into_iter()
        .map(|a| GeoAnchor {
            lon: round2(a.lon),
            lat: round2(a.lat),
            w: round3(a.w),
            listing_id: None,
        })
        .collect();

    for j in 0..HOME_LINEAR_FEATURE_COUNT {
        weights[j] = round3(weights[j]);
        means[j] = round3(means[j]);
        stds[j] = round3(if stds[j] > 1e-6 { stds[j] } else { 1.0 });
    }

    let train_ms = (started.elapsed().as_secs_f64() * 1_000.0 * 100.0).round() / 100.0;
    HomeLinearModelState {
        version: c.version,
        viewer: viewer.to_owned(),
        stage,
        updated_at: now,
        intercept: round3(intercept),
        weights,
        means,
        stds,
        sellers,
        topics,
        keywords,
        search_terms,
        locations,
        coords,
        ordered_ids,
        self_contrib,
        stats: HomeLinearStats {
            engaged,
            purchases: purchase_count,
            saves: save_count,
            views: view_count,
            searches: searches.len(),
            sellers: sellers_count,
            categories: categories_count,
            keywords: keywords_count,
            positives: positives.len(),
            negatives: selected_neg.len(),
            train_ms,
        },
    }
}

struct ScoreContext {
    scaled_weights: [f64; HOME_LINEAR_FEATURE_COUNT],
    denom: f64,
    revisit_discount: f64,
    use_graph: bool,
}

impl ScoreContext {
    fn new(model: &HomeLinearModelState) -> Self {
        let mut scaled_weights = [0.0; HOME_LINEAR_FEATURE_COUNT];
        let mut baseline = model.intercept;
        for (j, slot) in scaled_weights.iter_mut().enumerate() {
            let std = if model.stds[j] > 1e-6 {
                model.stds[j]
            } else {
                1.0
            };
            let sw = model.weights[j] / std;
            *slot = sw;
            baseline -= sw * model.means[j];
        }
        Self {
            scaled_weights,
            denom: (1.0 - baseline).max(0.25),
            revisit_discount: cfg().revisit_discount,
            use_graph: scaled_weights[8] > 1e-9,
        }
    }
}

fn score_single_listing(
    model: &HomeLinearModelState,
    ctx: &ScoreContext,
    listing: &Listing,
    extracted: &ListingTextFeatures,
    profiles: &Profiles,
    graph_cache: &mut HashMap<String, f64>,
) -> f64 {
    if listing.author == model.viewer || model.ordered_ids.contains(&listing.id) {
        return 0.0;
    }
    let aff = model.sellers.get(&listing.author);
    let self_c = model.self_contrib.get(&listing.id);
    let s_p = aff.map_or(0.0, |a| (a.p - self_c.map_or(0.0, |s| s.p)).max(0.0));
    let s_s = aff.map_or(0.0, |a| (a.s - self_c.map_or(0.0, |s| s.s)).max(0.0));
    let s_v = aff.map_or(0.0, |a| (a.v - self_c.map_or(0.0, |s| s.v)).max(0.0));
    let s_w = aff.map_or(0.0, |a| (a.w - self_c.map_or(0.0, |s| s.w)).max(0.0));
    let eng_rate = aff.map_or(0.0, |a| {
        let n = if self_c.is_some() {
            a.n.saturating_sub(1)
        } else {
            a.n
        };
        s_w / (n as f64 + 4.0)
    });

    let t_step = self_c.map_or(0.0, |s| s.topic_step);
    let k_step = self_c.map_or(0.0, |s| s.kw_step);
    let l_step = self_c.map_or(0.0, |s| s.loc_step);

    let topic_score = top_k_mean(
        &extracted.topics,
        |t| (model.topics.get(t).copied().unwrap_or(0.0) - t_step).max(0.0),
        2,
    );
    let kw_score = top_k_mean(
        &extracted.keywords,
        |k| (model.keywords.get(k).copied().unwrap_or(0.0) - k_step).max(0.0),
        3,
    );
    let search_score = top_k_mean(
        &extracted.search_match_terms,
        |t| model.search_terms.get(t).copied().unwrap_or(0.0),
        2,
    );
    let loc_token_score = top_k_mean(
        &extracted.location_tokens,
        |t| (model.locations.get(t).copied().unwrap_or(0.0) - l_step).max(0.0),
        2,
    );

    let mut geo_score = 0.0;
    if let Some([lon, lat]) = listing.coordinates
        && !model.coords.is_empty()
        && valid_coord([lon, lat])
    {
        let mut sum = 0.0;
        for anchor in &model.coords {
            if (lat - anchor.lat).abs() > 0.6 {
                continue;
            }
            let km = haversine_km(lon, lat, anchor.lon, anchor.lat);
            if km < 60.0 {
                sum += anchor.w * (1.0 - km / 60.0);
            }
        }
        geo_score = sum.min(3.0);
    }

    let has_personal = s_w > 0.0
        || topic_score > 0.0
        || kw_score > 0.0
        || search_score > 0.0
        || loc_token_score > 0.0
        || geo_score > 0.0;
    if !has_personal && model.stage == HomeLinearStage::Prior {
        return 0.0;
    }

    let graph = if ctx.use_graph {
        if let Some(&cached) = graph_cache.get(&listing.author) {
            cached
        } else {
            let (dist, known) = profiles.home_relation(&listing.author);
            let val = graph_score_of(dist, known);
            graph_cache.insert(listing.author.clone(), val);
            val
        }
    } else {
        0.0
    };

    let features = [
        if s_p > 0.0 { s_p.ln_1p() } else { 0.0 },
        if s_s > 0.0 { s_s.ln_1p() } else { 0.0 },
        if s_v > 0.0 { s_v.ln_1p() } else { 0.0 },
        if eng_rate > 0.0 {
            eng_rate.ln_1p()
        } else {
            0.0
        },
        if topic_score > 0.0 {
            topic_score.ln_1p()
        } else {
            0.0
        },
        if kw_score > 0.0 {
            kw_score.ln_1p()
        } else {
            0.0
        },
        if search_score > 0.0 {
            search_score.ln_1p()
        } else {
            0.0
        },
        if loc_token_score + geo_score > 0.0 {
            ((loc_token_score + geo_score) * 0.75).ln_1p()
        } else {
            0.0
        },
        if graph > 0.0 { graph.ln_1p() } else { 0.0 },
    ];

    let mut delta = 0.0;
    for (&feature, &weight) in features.iter().zip(&ctx.scaled_weights) {
        if feature > 0.0 {
            delta += weight * feature;
        }
    }
    let mut lift = (delta / ctx.denom).clamp(0.0, 1.0);
    if self_c.is_some() {
        lift *= ctx.revisit_discount;
    }
    if lift > 0.005 { lift } else { 0.0 }
}

pub fn score_home_linear_listings(
    model: &HomeLinearModelState,
    listings: &[Listing],
    profiles: &Profiles,
) -> HashMap<String, f64> {
    let mut out = HashMap::new();
    if !is_model_active(model) || listings.is_empty() {
        return out;
    }
    let ctx = ScoreContext::new(model);
    let mut graph_cache: HashMap<String, f64> = HashMap::new();
    for listing in listings {
        let extracted = extract_listing_features(listing);
        let lift =
            score_single_listing(model, &ctx, listing, &extracted, profiles, &mut graph_cache);
        if lift > 0.005 {
            out.insert(listing.id.clone(), lift);
        }
    }
    out
}

// --- Compact persistence + stateful runtime for MarketCore ------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSignal(
    String, // listing_id
    String, // author ("" if embedded in listing_id)
    u8,     // kind code
    u64,    // at
    u16,    // dwell seconds
    u8,     // was_opened
    String, // topics csv
    String, // keywords csv
    String, // location csv
    String, // coord "lon,lat"
);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSearch(String, u64);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredFitted {
    v: u32,
    stage: HomeLinearStage,
    u: u64,
    b: f64,
    w: Vec<f64>,
    m: Vec<f64>,
    sd: Vec<f64>,
    p: usize,
    n: usize,
    ms: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct StoredBucket {
    #[serde(default)]
    s: Vec<StoredSignal>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    q: Vec<StoredSearch>,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    r: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    f: Option<StoredFitted>,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

fn embedded_author(listing_id: &str) -> &str {
    let body = listing_id.strip_prefix("38383:").unwrap_or(listing_id);
    body.split_once(':').map_or("", |(author, _)| author)
}

fn encode_signal(s: &LocalMarketSignal) -> StoredSignal {
    let compact_author = if embedded_author(&s.listing_id) == s.author {
        String::new()
    } else {
        s.author.clone()
    };
    let dwell_sec = s
        .dwell_ms
        .map(|ms| (ms as f64 / 1_000.0).round() as u16)
        .unwrap_or(0);
    let topics_csv = s
        .topics
        .iter()
        .take(3)
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    let kw_csv = s
        .keywords
        .iter()
        .take(5)
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    let loc_csv = s
        .location_tokens
        .iter()
        .take(2)
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    let coord_csv = s
        .coord
        .map(|[lon, lat]| format!("{},{}", round2(lon), round2(lat)))
        .unwrap_or_default();
    StoredSignal(
        s.listing_id.clone(),
        compact_author,
        s.kind.code(),
        s.at,
        dwell_sec,
        u8::from(s.was_opened),
        topics_csv,
        kw_csv,
        loc_csv,
        coord_csv,
    )
}

fn decode_signal(raw: &StoredSignal) -> Option<LocalMarketSignal> {
    if raw.0.is_empty() || raw.0.len() > 256 || raw.3 == 0 {
        return None;
    }
    let author = if !raw.1.is_empty() {
        raw.1.clone()
    } else {
        embedded_author(&raw.0).to_owned()
    };
    if author.is_empty() || author.len() > 128 {
        return None;
    }
    let kind = MarketSignalKind::from_code(raw.2)?;
    let dwell_ms = {
        let ms = raw.4 as u64 * 1_000;
        (ms >= MIN_DWELL_MS).then_some(ms.min(MAX_DWELL_MS))
    };
    let split_csv = |s: &str, max: usize| -> Vec<String> {
        s.split(',')
            .filter(|v| !v.is_empty())
            .take(max)
            .map(str::to_owned)
            .collect()
    };
    let coord = raw.9.split_once(',').and_then(|(lon_s, lat_s)| {
        let lon: f64 = lon_s.parse().ok()?;
        let lat: f64 = lat_s.parse().ok()?;
        valid_coord([lon, lat]).then_some([lon, lat])
    });
    Some(LocalMarketSignal {
        listing_id: raw.0.clone(),
        author,
        kind,
        at: raw.3,
        dwell_ms,
        was_opened: raw.5 == 1 || kind == MarketSignalKind::Open,
        topics: split_csv(&raw.6, 3),
        keywords: split_csv(&raw.7, 5),
        location_tokens: split_csv(&raw.8, 2),
        coord,
    })
}

pub struct HomeLinearTracker {
    viewer: String,
    signals: Vec<LocalMarketSignal>,
    searches: Vec<LocalSearchSignal>,
    reset_at: u64,
    model: Option<HomeLinearModelState>,
    model_version: u64,
    last_trained_at: u64,
    changes_since_train: usize,
    cached_scores_key: Option<(u64, u64, u64)>,
    cached_scores: HashMap<String, f64>,
    cached_score_epoch: Option<(u64, u64)>,
    cached_event_scores: HashMap<String, f64>,
    feature_cache: HashMap<String, Arc<ListingTextFeatures>>,
    defer_rerank: bool,
}

impl HomeLinearTracker {
    pub fn load(viewer: &str, stored_json: Option<&str>, now: u64) -> Self {
        let mut tracker = Self {
            viewer: viewer.to_owned(),
            signals: Vec::new(),
            searches: Vec::new(),
            reset_at: 0,
            model: None,
            model_version: 0,
            last_trained_at: 0,
            changes_since_train: 0,
            cached_scores_key: None,
            cached_scores: HashMap::new(),
            cached_score_epoch: None,
            cached_event_scores: HashMap::new(),
            feature_cache: HashMap::new(),
            defer_rerank: false,
        };
        let Some(raw) = stored_json else {
            return tracker;
        };
        let Ok(bucket) = serde_json::from_str::<StoredBucket>(raw) else {
            return tracker;
        };
        tracker.reset_at = bucket.r;
        for entry in bucket.s.iter().take(MAX_LOCAL_SIGNALS) {
            if let Some(decoded) = decode_signal(entry)
                && decoded.author != viewer
            {
                tracker.signals.push(decoded);
            }
        }
        for entry in bucket.q.iter().take(MAX_SEARCH_SIGNALS) {
            let terms: Vec<String> = entry
                .0
                .split(',')
                .filter(|v| !v.is_empty())
                .take(5)
                .map(str::to_owned)
                .collect();
            if !terms.is_empty() && entry.1 > 0 {
                tracker
                    .searches
                    .push(LocalSearchSignal { terms, at: entry.1 });
            }
        }
        if !tracker.signals.is_empty() {
            let empty_profiles = Profiles::default();
            let mut model = train_home_linear_model(
                viewer,
                &tracker.signals,
                &tracker.searches,
                &[],
                &empty_profiles,
                now,
            );
            if let Some(f) = bucket.f
                && f.v == cfg().version
                && f.stage == HomeLinearStage::Personalized
                && model.stage != HomeLinearStage::InsufficientData
                && f.w.len() == HOME_LINEAR_FEATURE_COUNT
                && f.m.len() == HOME_LINEAR_FEATURE_COUNT
                && f.sd.len() == HOME_LINEAR_FEATURE_COUNT
                && f.b.is_finite()
                && f.w.iter().all(|v| v.is_finite() && *v >= 0.0)
                && f.m.iter().all(|v| v.is_finite())
                && f.sd.iter().all(|v| v.is_finite())
            {
                model.stage = HomeLinearStage::Personalized;
                model.updated_at = f.u;
                model.intercept = f.b;
                for j in 0..HOME_LINEAR_FEATURE_COUNT {
                    model.weights[j] = f.w[j];
                    model.means[j] = f.m[j];
                    model.stds[j] = if f.sd[j] > 1e-6 { f.sd[j] } else { 1.0 };
                }
                model.stats.positives = f.p;
                model.stats.negatives = f.n;
                model.stats.train_ms = f.ms;
                tracker.last_trained_at = f.u;
            }
            tracker.model = Some(model);
            tracker.model_version = 1;
        }
        tracker
    }

    pub fn to_json(&self) -> Option<String> {
        if self.signals.is_empty() && self.searches.is_empty() && self.reset_at == 0 {
            return None;
        }
        let fitted = self
            .model
            .as_ref()
            .filter(|m| m.stage == HomeLinearStage::Personalized)
            .map(|m| StoredFitted {
                v: m.version,
                stage: m.stage,
                u: m.updated_at,
                b: m.intercept,
                w: m.weights.to_vec(),
                m: m.means.to_vec(),
                sd: m.stds.to_vec(),
                p: m.stats.positives,
                n: m.stats.negatives,
                ms: m.stats.train_ms,
            });
        let bucket = StoredBucket {
            s: self
                .signals
                .iter()
                .take(MAX_LOCAL_SIGNALS)
                .map(encode_signal)
                .collect(),
            q: self
                .searches
                .iter()
                .take(MAX_SEARCH_SIGNALS)
                .map(|q| {
                    StoredSearch(
                        q.terms
                            .iter()
                            .take(5)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(","),
                        q.at,
                    )
                })
                .collect(),
            r: self.reset_at,
            f: fitted,
        };
        serde_json::to_string(&bucket).ok()
    }

    fn invalidate(&mut self) {
        self.model_version = self.model_version.wrapping_add(1);
        self.cached_scores_key = None;
        self.cached_score_epoch = None;
        self.cached_event_scores.clear();
    }

    /// Freeze the current Browse score projection so saving/unsaving a heart
    /// never jumps cards under the user's finger until the next navigation/filter.
    pub fn set_defer_rerank(&mut self, defer: bool) {
        self.defer_rerank = defer;
    }

    pub fn record(
        &mut self,
        listing: &Listing,
        kind: MarketSignalKind,
        dwell_ms: Option<u64>,
        now: u64,
    ) -> bool {
        if listing.id.is_empty() || listing.author.is_empty() || listing.author == self.viewer {
            return false;
        }
        let clamped_dwell = (kind == MarketSignalKind::Open)
            .then_some(dwell_ms)
            .flatten()
            .filter(|ms| *ms >= MIN_DWELL_MS)
            .map(|ms| ms.min(MAX_DWELL_MS));
        let extracted = extract_listing_features(listing);
        let coord = listing
            .coordinates
            .filter(|pt| valid_coord(*pt))
            .map(|pt| [round2(pt[0]), round2(pt[1])]);

        if let Some(idx) = self.signals.iter().position(|s| s.listing_id == listing.id) {
            let prev = &self.signals[idx];
            let prev_w = signal_weight(prev.kind, prev.dwell_ms);
            let next_kind = if kind.priority() > prev.kind.priority() {
                kind
            } else {
                prev.kind
            };
            let next_dwell = match (clamped_dwell, prev.dwell_ms) {
                (Some(new_ms), Some(old_ms)) if new_ms > old_ms + 2_000 => Some(new_ms),
                (Some(new_ms), None) => Some(new_ms),
                (_, old) => old,
            };
            if signal_weight(next_kind, next_dwell) <= prev_w + 0.02 {
                return false;
            }
            let prev = self.signals.remove(idx);
            self.signals.insert(
                0,
                LocalMarketSignal {
                    listing_id: listing.id.clone(),
                    author: listing.author.clone(),
                    kind: next_kind,
                    at: now,
                    dwell_ms: next_dwell,
                    was_opened: prev.was_opened || kind == MarketSignalKind::Open,
                    topics: if extracted.topics.is_empty() {
                        prev.topics
                    } else {
                        extracted.topics
                    },
                    keywords: if extracted.keywords.is_empty() {
                        prev.keywords
                    } else {
                        extracted.keywords
                    },
                    location_tokens: if extracted.location_tokens.is_empty() {
                        prev.location_tokens
                    } else {
                        extracted.location_tokens
                    },
                    coord: coord.or(prev.coord),
                },
            );
        } else {
            self.signals.insert(
                0,
                LocalMarketSignal {
                    listing_id: listing.id.clone(),
                    author: listing.author.clone(),
                    kind,
                    at: now,
                    dwell_ms: clamped_dwell,
                    was_opened: kind == MarketSignalKind::Open,
                    topics: extracted.topics,
                    keywords: extracted.keywords,
                    location_tokens: extracted.location_tokens,
                    coord,
                },
            );
            self.signals.truncate(MAX_LOCAL_SIGNALS);
        }

        self.rebuild_fast_prior(now);
        self.changes_since_train += 1;
        self.invalidate();
        true
    }

    pub fn unsave(&mut self, listing_id: &str, now: u64) -> bool {
        let Some(idx) = self.signals.iter().position(|s| s.listing_id == listing_id) else {
            return false;
        };
        if self.signals[idx].kind != MarketSignalKind::Save {
            return false;
        }
        if self.signals[idx].was_opened {
            self.signals[idx].kind = MarketSignalKind::Open;
        } else {
            self.signals.remove(idx);
        }
        if self.signals.is_empty() {
            self.model = None;
        } else {
            self.rebuild_fast_prior(now);
        }
        self.changes_since_train += 1;
        self.invalidate();
        true
    }

    pub fn record_search(&mut self, query: &str, now: u64) -> bool {
        let terms = extract_search_query_terms(query);
        if terms.is_empty() {
            return false;
        }
        if let Some(idx) = self.searches.iter().position(|q| q.terms == terms) {
            if now.saturating_sub(self.searches[idx].at) < 3_600 {
                return false;
            }
            self.searches.remove(idx);
        }
        self.searches
            .insert(0, LocalSearchSignal { terms, at: now });
        self.searches.truncate(MAX_SEARCH_SIGNALS);
        if !self.signals.is_empty() {
            self.rebuild_fast_prior(now);
        }
        self.changes_since_train += 1;
        self.invalidate();
        true
    }

    pub fn ingest_orders(
        &mut self,
        orders: &[crate::orders::OrderView],
        listings: &[Listing],
        now: u64,
    ) -> bool {
        if orders.is_empty() {
            return false;
        }
        let listing_by_id: HashMap<&str, &Listing> =
            listings.iter().map(|l| (l.id.as_str(), l)).collect();
        let mut changed = false;
        for view in orders {
            let order = &view.order;
            if order.buyer != self.viewer
                || order.seller.is_empty()
                || order.seller == self.viewer
                || order.created_at <= self.reset_at
            {
                continue;
            }
            for item in &order.items {
                if item.id.is_empty() {
                    continue;
                }
                if let Some(existing) = self.signals.iter().find(|s| s.listing_id == item.id)
                    && existing.kind == MarketSignalKind::Order
                {
                    continue;
                }
                let full = listing_by_id.get(item.id.as_str()).copied();
                let extracted = full
                    .map(extract_listing_features)
                    .unwrap_or_else(|| extract_text_features(&item.title, "", "", &[], ""));
                let coord = full
                    .and_then(|l| l.coordinates)
                    .filter(|pt| valid_coord(*pt))
                    .map(|pt| [round2(pt[0]), round2(pt[1])]);
                let prev_opened =
                    if let Some(idx) = self.signals.iter().position(|s| s.listing_id == item.id) {
                        self.signals.remove(idx).was_opened
                    } else {
                        false
                    };
                self.signals.insert(
                    0,
                    LocalMarketSignal {
                        listing_id: item.id.clone(),
                        author: order.seller.clone(),
                        kind: MarketSignalKind::Order,
                        at: order.created_at,
                        dwell_ms: None,
                        was_opened: prev_opened,
                        topics: extracted.topics,
                        keywords: extracted.keywords,
                        location_tokens: extracted.location_tokens,
                        coord,
                    },
                );
                changed = true;
            }
        }
        if !changed {
            return false;
        }
        self.signals.truncate(MAX_LOCAL_SIGNALS);
        self.rebuild_fast_prior(now);
        self.changes_since_train += 1;
        self.invalidate();
        true
    }

    pub fn reset(&mut self, now: u64) {
        self.signals.clear();
        self.searches.clear();
        self.reset_at = now;
        self.model = None;
        self.last_trained_at = 0;
        self.changes_since_train = 0;
        self.defer_rerank = false;
        self.cached_scores.clear();
        self.invalidate();
    }

    fn rebuild_fast_prior(&mut self, now: u64) {
        let prev_fitted = self.model.as_ref().and_then(|m| {
            (m.stage == HomeLinearStage::Personalized).then_some((
                m.intercept,
                m.weights,
                m.means,
                m.stds,
                m.stats.positives,
                m.stats.negatives,
                m.stats.train_ms,
            ))
        });
        let empty_profiles = Profiles::default();
        let mut next = train_home_linear_model(
            &self.viewer,
            &self.signals,
            &self.searches,
            &[],
            &empty_profiles,
            now,
        );
        if let Some((b, w, m, sd, pos, neg, ms)) = prev_fitted
            && next.stage != HomeLinearStage::InsufficientData
        {
            next.stage = HomeLinearStage::Personalized;
            next.intercept = b;
            next.weights = w;
            next.means = m;
            next.stds = sd;
            next.stats.positives = pos;
            next.stats.negatives = neg;
            next.stats.train_ms = ms;
        }
        self.model = Some(next);
    }

    /// Ensure trained if stale/upgradable, and return memoized personal lift scores
    /// with zero redundant work across idle snapshot polls.
    pub fn scores_for(
        &mut self,
        listings: &[Listing],
        profiles: &Profiles,
        now: u64,
    ) -> (&HashMap<String, f64>, bool) {
        if self.defer_rerank {
            return (&self.cached_scores, false);
        }
        let mut trained_now = false;
        if !self.signals.is_empty() {
            let c = cfg();
            let stale = now.saturating_sub(self.last_trained_at) >= RETRAIN_MIN_INTERVAL_SECS;
            let enough_new = self.changes_since_train >= 2;
            let can_upgrade = self
                .model
                .as_ref()
                .is_none_or(|m| m.stage != HomeLinearStage::Personalized)
                && listings.len() >= c.min_train_positives + c.min_train_negatives
                && self.signals.len() >= c.min_train_positives;
            let needs_train = self.model.is_none() || (stale && (enough_new || can_upgrade));
            if needs_train {
                let trained = train_home_linear_model_with_cache(
                    &self.viewer,
                    &self.signals,
                    &self.searches,
                    listings,
                    profiles,
                    now,
                    &mut self.feature_cache,
                );
                self.model = Some(trained);
                self.last_trained_at = now;
                self.changes_since_train = 0;
                self.invalidate();
                trained_now = true;
            }
        }

        let Some(model) = self.model.as_ref().filter(|m| is_model_active(m)) else {
            self.cached_scores.clear();
            self.cached_scores_key = None;
            return (&self.cached_scores, trained_now);
        };

        let graph_gen = profiles.home_graph_generation();
        // Compact fingerprint of the current listing set + graph state so repeated
        // identical snapshots reuse the exact HashMap in O(1).
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        listings.len().hash(&mut hasher);
        profiles.context_loaded.hash(&mut hasher);
        for l in listings {
            l.id.hash(&mut hasher);
            l.event_id.hash(&mut hasher);
        }
        let key = (self.model_version, graph_gen, hasher.finish());
        if self.cached_scores_key != Some(key) {
            let epoch = (self.model_version, graph_gen);
            if self.cached_score_epoch != Some(epoch) {
                self.cached_event_scores.clear();
                self.cached_score_epoch = Some(epoch);
            }
            let ctx = ScoreContext::new(model);
            let mut graph_cache: HashMap<String, f64> = HashMap::new();
            let mut out = HashMap::with_capacity(listings.len().min(512));
            for listing in listings {
                let lift = if !listing.event_id.is_empty() {
                    if let Some(&cached) = self.cached_event_scores.get(&listing.event_id) {
                        cached
                    } else {
                        let extracted = get_or_extract_features(&mut self.feature_cache, listing);
                        let lift = score_single_listing(
                            model,
                            &ctx,
                            listing,
                            &extracted,
                            profiles,
                            &mut graph_cache,
                        );
                        if self.cached_event_scores.len() >= MAX_FEATURE_CACHE {
                            self.cached_event_scores.clear();
                        }
                        self.cached_event_scores
                            .insert(listing.event_id.clone(), lift);
                        lift
                    }
                } else {
                    let extracted = extract_listing_features(listing);
                    score_single_listing(
                        model,
                        &ctx,
                        listing,
                        &extracted,
                        profiles,
                        &mut graph_cache,
                    )
                };
                if lift > 0.005 {
                    out.insert(listing.id.clone(), lift);
                }
            }
            self.cached_scores = out;
            self.cached_scores_key = Some(key);
        }
        (&self.cached_scores, trained_now)
    }

    pub fn summary(&self) -> PersonalHomeSummary {
        let m = self.model.as_ref();
        let engaged = m.map_or(0, |x| x.stats.engaged).max(self.signals.len());
        let purchases = m.map_or_else(
            || {
                self.signals
                    .iter()
                    .filter(|s| s.kind.is_commercial())
                    .count()
            },
            |x| x.stats.purchases,
        );
        PersonalHomeSummary {
            stage: m
                .map_or(HomeLinearStage::InsufficientData, |x| x.stage)
                .as_str()
                .to_owned(),
            engaged,
            purchases,
            categories: m.map_or(0, |x| x.stats.categories),
            train_ms: m.map_or(0.0, |x| x.stats.train_ms),
            has_data: !self.signals.is_empty()
                || !self.searches.is_empty()
                || m.is_some_and(|x| x.stats.engaged > 0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ranking;

    #[allow(clippy::too_many_arguments)]
    fn make_listing(
        id: &str,
        author: &str,
        title: &str,
        description: &str,
        category: &str,
        tags: &[&str],
        location: &str,
        at: u64,
    ) -> Listing {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "author": author,
            "title": title,
            "description": description,
            "side": "offer",
            "price": "50",
            "currency": "EUR",
            "location": location,
            "category": category,
            "tags": tags,
            "image_url": null,
            "created_at": at,
            "expires_at": null,
            "status": "active",
            "saved": false,
            "mine": false,
            "delivery": "published",
            "relevance": null
        }))
        .unwrap()
    }

    #[test]
    fn explicit_orders_and_views_boost_unseen_similar_listings_without_self_echo() {
        let now = 1_770_000_000;
        let viewer = "f".repeat(64);
        let baker = "1".repeat(64);
        let other = "2".repeat(64);
        let bike_seller = "3".repeat(64);

        let ordered_bread = make_listing(
            &format!("{baker}:sourdough"),
            &baker,
            "Country sourdough loaf",
            "Naturally leavened sourdough baked fresh.",
            "Food",
            &["food", "bakery", "sourdough"],
            "Helsinki",
            now - 3600,
        );
        let unseen_rye = make_listing(
            &format!("{baker}:rye"),
            &baker,
            "Fresh seeded rye loaf",
            "Crisp crust sourdough rye bread.",
            "Food",
            &["food", "bakery", "sourdough"],
            "Helsinki",
            now - 86_400 * 3,
        );
        let coffee = make_listing(
            &format!("{other}:coffee"),
            &other,
            "Dark roast espresso beans",
            "Single-origin coffee beans roasted locally.",
            "Food",
            &["food", "bakery", "coffee"],
            "Helsinki",
            now - 86_400 * 4,
        );
        let fresh_bike = make_listing(
            &format!("{bike_seller}:bike"),
            &bike_seller,
            "Commuter road bicycle",
            "Lightweight city bicycle.",
            "Outdoors",
            &["outdoors", "cycling"],
            "Berlin",
            now - 600,
        );

        let mut tracker = HomeLinearTracker::load(&viewer, None, now);
        assert_eq!(tracker.summary().stage, "insufficient-data");
        assert!(tracker.record(&ordered_bread, MarketSignalKind::Order, None, now - 1200));
        assert_eq!(tracker.summary().stage, "prior");

        let profiles = Profiles::default();
        let mut items = vec![
            fresh_bike.clone(),
            ordered_bread.clone(),
            unseen_rye.clone(),
            coffee.clone(),
        ];
        let (scores, _) = tracker.scores_for(&items, &profiles, now);
        // Already-ordered listing receives 0 lift; unseen rye loaf gets strong lift.
        assert!(!scores.contains_key(&ordered_bread.id));
        assert!(scores.get(&unseen_rye.id).copied().unwrap_or(0.0) > 0.4);

        ranking::rank_with_personal(&mut items, &profiles, "", now, false, Some(scores));
        assert_eq!(items[0].id, unseen_rye.id);
        assert!(
            items.iter().position(|l| l.id == coffee.id).unwrap()
                < items.iter().position(|l| l.id == fresh_bike.id).unwrap()
        );

        // Search remains strictly query-first even with an active bakery model.
        let mut search_items = items.clone();
        ranking::rank_with_personal(
            &mut search_items,
            &profiles,
            "bicycle",
            now,
            false,
            Some(scores),
        );
        assert_eq!(search_items[0].id, fresh_bike.id);
    }

    #[test]
    fn single_open_stays_inactive_and_unsave_and_reset_clear_taste() {
        let now = 1_770_000_000;
        let viewer = "f".repeat(64);
        let seller = "a".repeat(64);
        let l1 = make_listing(
            &format!("{seller}:cam1"),
            &seller,
            "Mirrorless camera lens",
            "Prime 35mm lens.",
            "Photography",
            &["photography", "camera"],
            "Helsinki",
            now - 100,
        );
        let l2 = make_listing(
            &format!("{seller}:cam2"),
            &seller,
            "Vintage film camera",
            "35mm SLR camera body.",
            "Photography",
            &["photography", "camera"],
            "Helsinki",
            now - 200,
        );

        let mut tracker = HomeLinearTracker::load(&viewer, None, now);
        assert!(tracker.record(&l1, MarketSignalKind::Open, None, now - 60));
        assert_eq!(tracker.summary().stage, "insufficient-data");

        assert!(tracker.record(&l1, MarketSignalKind::Save, None, now - 30));
        assert_eq!(tracker.summary().stage, "prior");
        assert!(tracker.unsave(&l1.id, now - 10));
        // Downgraded back to open since was_opened=true -> insufficient-data again!
        assert_eq!(tracker.summary().stage, "insufficient-data");

        // Round-trip persistence stays compact and resets cleanly.
        assert!(tracker.record(&l2, MarketSignalKind::Open, Some(15_000), now));
        assert_eq!(tracker.summary().stage, "prior");
        let saved_json = tracker.to_json().unwrap();
        assert!(saved_json.len() < 2_000);
        let reloaded = HomeLinearTracker::load(&viewer, Some(&saved_json), now + 10);
        assert_eq!(reloaded.summary().stage, "prior");
        assert_eq!(reloaded.summary().engaged, 2);

        tracker.reset(now + 20);
        assert_eq!(tracker.summary().stage, "insufficient-data");
        assert!(!tracker.summary().has_data);
    }

    #[test]
    fn personalized_ridge_stage_activates_and_improves_cycling_ranking() {
        let now = 1_770_000_000;
        let viewer = "f".repeat(64);
        let profiles = Profiles::default();
        let mut catalog = Vec::new();
        for i in 0..12 {
            let author = format!("{:064x}", i + 1);
            catalog.push(make_listing(
                &format!("{author}:bike-{i}"),
                &author,
                &format!("Gravel bicycle frame {i}"),
                "Chromoly steel road bike commuter with disc brakes.",
                "Outdoors",
                &["outdoors", "cycling", "bicycle"],
                "Helsinki",
                now - (i as u64 + 1) * 3600 * 12,
            ));
        }
        for i in 0..24 {
            let author = format!("{:064x}", i + 100);
            catalog.push(make_listing(
                &format!("{author}:home-{i}"),
                &author,
                &format!("Wooden dining chair {i}"),
                "Solid oak furniture for living rooms.",
                "Home",
                &["home", "furniture"],
                "Berlin",
                now - (i as u64 + 1) * 600,
            ));
        }
        let mut tracker = HomeLinearTracker::load(&viewer, None, now);
        for (i, item) in catalog.iter().enumerate().take(8) {
            let kind = if i == 0 {
                MarketSignalKind::Order
            } else if i < 4 {
                MarketSignalKind::Save
            } else {
                MarketSignalKind::Open
            };
            tracker.record(item, kind, Some(16_000), now - (8 - i as u64) * 3600);
        }
        let (scores, trained) = tracker.scores_for(&catalog, &profiles, now);
        assert!(trained);
        let scores = scores.clone();
        assert_eq!(tracker.summary().stage, "personalized");
        let fitted = tracker.model.as_ref().unwrap();
        assert!(
            fitted.weights[4] > 0.10,
            "categoryAff={}",
            fitted.weights[4]
        );
        assert!(fitted.weights[5] > 0.05, "keywordAff={}", fitted.weights[5]);
        let mut ranked = catalog.clone();
        ranking::rank_with_personal(&mut ranked, &profiles, "", now, false, Some(&scores));
        // Unseen bikes (indices 8..12) should rise into the top 4 ahead of fresher chairs and seen bikes!
        let top4_unseen_bikes = ranked
            .iter()
            .take(4)
            .filter(|l| {
                l.id.contains(":bike-") && (8..12).any(|i| l.id.ends_with(&format!("bike-{i}")))
            })
            .count();
        assert_eq!(
            top4_unseen_bikes,
            4,
            "top4={:?}",
            ranked.iter().take(4).map(|l| &l.id).collect::<Vec<_>>()
        );
    }
}
