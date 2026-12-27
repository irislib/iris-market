//! Marketplace relevance uses the same lexical/AI weights as web/src/ranking.ts.
use crate::{literal_search::normalize, model::Listing, profiles::Profiles};
use std::{
    borrow::Cow,
    collections::{BinaryHeap, HashMap, HashSet, VecDeque},
};

struct Head {
    score: f64,
    order: usize,
    author: usize,
}
impl PartialEq for Head {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}
impl Eq for Head {}
impl PartialOrd for Head {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Head {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.score
            .total_cmp(&other.score)
            .then_with(|| other.order.cmp(&self.order))
    }
}

fn words(text: &str, max: usize) -> Vec<String> {
    normalize(&text.chars().take(max).collect::<String>())
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}
fn query_terms(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    words(query, 500)
        .into_iter()
        .filter(|word| {
            !matches!(
                word.as_str(),
                "a" | "an"
                    | "the"
                    | "and"
                    | "or"
                    | "for"
                    | "with"
                    | "to"
                    | "in"
                    | "on"
                    | "at"
                    | "of"
                    | "from"
                    | "by"
                    | "near"
                    | "under"
                    | "over"
                    | "my"
                    | "me"
                    | "i"
                    | "want"
                    | "looking"
                    | "find"
                    | "show"
                    | "please"
            ) && seen.insert(word.clone())
        })
        .take(16)
        .collect()
}
fn lexical(listing: &Listing, terms: &[String]) -> f64 {
    if terms.is_empty() {
        return 0.0;
    }
    let title = words(&listing.title, 300);
    let tags = words(
        &std::iter::once(listing.category.as_str())
            .chain(listing.tags.iter().take(16).map(String::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        1200,
    );
    let body = words(&listing.description, 2000);
    let coverage = |values: &[String]| {
        terms.iter().filter(|term| values.contains(term)).count() as f64 / terms.len() as f64
    };
    let phrase = format!(" {} ", title.join(" ")).contains(&format!(" {} ", terms.join(" ")));
    (0.65 * coverage(&title)
        + 0.2 * coverage(&tags)
        + 0.1 * coverage(&body)
        + if phrase { 0.25 } else { 0.0 })
    .min(1.0)
}
fn relevance(listing: &Listing, terms: &[String], query: &str, use_ai: bool) -> f64 {
    let literal = if terms.is_empty() {
        0.0
    } else {
        listing
            .search_text_cache
            .lexical(listing, query, || lexical(listing, terms))
    };
    let score = use_ai
        .then_some(listing.relevance.as_ref())
        .flatten()
        .and_then(|r| r.score)
        .filter(|score| score.is_finite() && (0.0..=1.0).contains(score));
    score.map_or(literal, |score| {
        if terms.is_empty() {
            score
        } else {
            0.85 * score + 0.15 * literal
        }
    })
}

pub fn rank(listings: &mut Vec<Listing>, profiles: &Profiles, query: &str, now: u64, use_ai: bool) {
    rank_with_personal(listings, profiles, query, now, use_ai, None);
}

pub fn rank_with_personal(
    listings: &mut Vec<Listing>,
    profiles: &Profiles,
    query: &str,
    now: u64,
    use_ai: bool,
    personal_scores: Option<&HashMap<String, f64>>,
) {
    let home = query.trim().is_empty();
    let weights = &crate::model::home_defaults().ranking;
    let terms = if home { Vec::new() } else { query_terms(query) };
    let mut relations: HashMap<String, (Option<u32>, usize)> = HashMap::new();
    let mut scored: Vec<_> = listings
        .drain(..)
        .map(|listing| {
            let (distance, known_followers) = if let Some(&cached) = relations.get(&listing.author)
            {
                cached
            } else {
                let rel = if home {
                    profiles.home_relation(&listing.author)
                } else {
                    let c = profiles.connection(&listing.author);
                    (c.follow_distance, c.followed_by_friends)
                };
                relations.insert(listing.author.clone(), rel);
                rel
            };
            let trust = match distance {
                Some(0 | 1) => 2.5,
                Some(2) => 1.5,
                Some(3) => 0.75,
                _ => 0.0,
            };
            let known = (((known_followers + 1) as f64).log2() / 4.0).min(1.25);
            let freshness = 2.5
                * 0.5_f64.powf(now.saturating_sub(listing.created_at) as f64 / (14.0 * 86400.0));
            let relevance = relevance(&listing, &terms, query, use_ai);
            let graph = trust + known;
            let personal = if home {
                personal_scores
                    .and_then(|scores| scores.get(&listing.id).copied())
                    .filter(|v| v.is_finite() && *v > 0.0)
                    .map_or(0.0, |v| v.min(1.0))
            } else {
                0.0
            };
            let priority = if home {
                weights.graph_weight * graph
                    + weights.relevance_weight * relevance
                    + weights.personal_weight * personal
            } else {
                graph + 32.0 * relevance
            };
            (listing, priority + freshness)
        })
        .collect();
    let by_priority = |(a, sa): &(Listing, f64), (b, sb): &(Listing, f64)| {
        sb.total_cmp(sa)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.id.cmp(&b.id))
    };
    scored.sort_by(by_priority);
    if home {
        {
            let mut titles: HashSet<Cow<'_, str>> = HashSet::new();
            for (listing, score) in &mut scored {
                let title: Cow<'_, str> = match &listing.normalized_title {
                    Some((raw, norm)) if raw.as_ref() == listing.title.as_str() => {
                        Cow::Borrowed(norm.as_ref())
                    }
                    _ => Cow::Owned(normalize(&listing.title)),
                };
                if !title.is_empty() && !titles.insert(title) {
                    *score -= weights.repeat_title_penalty;
                }
            }
        }
        scored.sort_by(by_priority);
    }
    // Bound the diversity pass; older cached inventory remains accessible afterward.
    let remainder = if scored.len() > 1000 {
        scored.split_off(1000)
    } else {
        Vec::new()
    };
    // Only the next listing from each seller can win: every item in that
    // seller's queue has the same diversity penalty. Updating one heap head
    // preserves the greedy order without rescanning the catalogue per result.
    let mut author_indices: HashMap<String, usize> = HashMap::new();
    let mut queues: Vec<VecDeque<(Listing, f64, usize)>> = Vec::new();
    for (order, (listing, score)) in scored.into_iter().enumerate() {
        let author = if let Some(&idx) = author_indices.get(&listing.author) {
            idx
        } else {
            let next = queues.len();
            queues.push(VecDeque::new());
            author_indices.insert(listing.author.clone(), next);
            next
        };
        queues[author].push_back((listing, score, order));
    }
    let mut emitted = vec![0; queues.len()];
    let mut heads: BinaryHeap<_> = queues
        .iter()
        .enumerate()
        .map(|(author, queue)| {
            let (_, score, order) = queue.front().unwrap();
            Head {
                score: *score,
                order: *order,
                author,
            }
        })
        .collect();
    // On Home each further listing from a seller keeps a shrinking share of its score (as in
    // nostreddit), and a seller never appears twice in a row while another seller is waiting
    // (as in iris-client). Search keeps its gentler, capped penalty so relevance decides.
    let ranking = &crate::model::home_defaults().ranking;
    let repeated = |score: f64, shown: usize| {
        if !home {
            return score - (1.5 * shown as f64).min(3.0);
        }
        let factor = ranking
            .author_repeat_decay
            .powi(shown.min(ranking.author_repeat_steps) as i32);
        if score >= 0.0 {
            score * factor
        } else {
            score / factor
        }
    };
    let mut previous = None;
    while let Some(mut head) = heads.pop() {
        if home && previous == Some(head.author) && !heads.is_empty() {
            let next = heads.pop().expect("another seller is waiting");
            heads.push(head);
            head = next;
        }
        let queue = &mut queues[head.author];
        let (listing, _, _) = queue.pop_front().unwrap();
        listings.push(listing);
        emitted[head.author] += 1;
        previous = Some(head.author);
        if let Some((_, score, order)) = queue.front() {
            heads.push(Head {
                score: repeated(*score, emitted[head.author]),
                order: *order,
                author: head.author,
            });
        }
    }
    listings.extend(remainder.into_iter().map(|(listing, _)| listing));
}

#[cfg(test)]
mod tests {
    use super::*;
    fn listing(id: &str, author: &str, at: u64) -> Listing {
        serde_json::from_value(serde_json::json!({"id":id,"author":author,"title":"Bicycle","description":"","side":"offer","price":"0","currency":"EUR","location":"","category":"Transport","image_url":null,"created_at":at,"expires_at":null,"status":"active","saved":false,"mine":false,"delivery":"published","relevance":null})).unwrap()
    }
    #[test]
    fn home_prefers_a_distinct_offer_over_a_duplicate_title() {
        let mut items = vec![
            listing("a", "a", 100000),
            listing("b", "b", 100000),
            listing("c", "c", 13600),
        ];
        items[1].title = " BICYCLE! ".into();
        items[2].title = "Guitar".into();
        rank(&mut items, &Profiles::default(), "", 100000, false);
        assert_eq!(
            items.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(),
            ["a", "c", "b"]
        );
    }
    #[test]
    fn cached_text_evidence_survives_snapshots_but_not_query_or_text_changes() {
        let original = listing("cache", &"a".repeat(64), 100);
        assert!(
            original
                .search_text_cache
                .direct(&original, "bicycle", || true)
        );
        assert_eq!(
            original
                .search_text_cache
                .lexical(&original, "bicycle", || 0.75),
            0.75
        );
        let mut next = original.clone();
        for _ in 0..20 {
            assert!(
                next.search_text_cache
                    .direct(&next, "bicycle", || panic!("Repeated direct normalization"))
            );
            assert_eq!(
                next.search_text_cache
                    .lexical(&next, "bicycle", || panic!("Repeated lexical scoring")),
                0.75
            );
        }
        assert!(next.search_text_cache.literal(&next, "bicycle", || true));
        assert!(
            next.search_text_cache
                .literal(&next, "bicycle", || panic!("Repeated literal matching"))
        );
        next.location = "Helsinki".into();
        assert!(!next.search_text_cache.literal(&next, "bicycle", || false));
        assert!(!next.search_text_cache.direct(&next, "desk", || false));
        next.title = "Desk".into();
        assert!(next.search_text_cache.direct(&next, "desk", || true));
        next.tags.push("bicycle".into());
        assert_eq!(next.search_text_cache.lexical(&next, "desk", || 0.5), 0.5);
        assert!(
            serde_json::to_value(&next)
                .unwrap()
                .get("search_text_cache")
                .is_none()
        );
    }
    #[test]
    fn diverse_authors_remain_visible_and_order_is_deterministic() {
        let p = Profiles::default();
        let now = 1000000;
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let c = "c".repeat(64);
        let mut items = vec![
            listing("a1", &a, now),
            listing("a2", &a, now),
            listing("b", &b, now),
            listing("c", &c, now),
        ];
        let mut reversed = items.iter().rev().cloned().collect();
        rank(&mut items, &p, "", now, false);
        rank(&mut reversed, &p, "", now, false);
        assert_eq!(
            items
                .iter()
                .take(3)
                .map(|l| &l.author)
                .collect::<std::collections::BTreeSet<_>>()
                .len(),
            3
        );
        assert_eq!(
            items.iter().map(|l| &l.id).collect::<Vec<_>>(),
            reversed.iter().map(|l| &l.id).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_prolific_seller_cannot_take_over_home() {
        let p = Profiles::default();
        let now = 2_000_000;
        let painter = "a".repeat(64);
        let mut items: Vec<_> = (0..40)
            .map(|i| listing(&format!("p{i}"), &painter, now - i * 60))
            .collect();
        for i in 0..8u8 {
            let author = format!("{:064x}", i + 1);
            items.push(listing(&format!("o{i}"), &author, now - 3 * 86_400));
        }
        rank(&mut items, &p, "", now, false);
        let first: Vec<_> = items.iter().take(9).map(|l| l.author == painter).collect();
        // The painter's newest listing leads, then every other seller before its second.
        assert_eq!(first.iter().filter(|p| **p).count(), 1, "{first:?}");
        assert_eq!(items.len(), 48);
    }

    #[test]
    fn thousand_listing_catalogue_preserves_seller_diversity_and_stable_ties() {
        let source: Vec<_> = (0..1000)
            .map(|index| {
                listing(
                    &format!("{index:04}"),
                    &format!("b8d31f{:058x}", index / 50),
                    1000,
                )
            })
            .collect();
        let mut first = source.clone();
        let mut reversed: Vec<_> = source.into_iter().rev().collect();
        for values in [&mut first, &mut reversed] {
            rank(values, &Profiles::default(), "", 1000, false);
            assert_eq!(values.len(), 1000);
            assert_eq!(
                values
                    .iter()
                    .take(20)
                    .map(|l| &l.author)
                    .collect::<HashSet<_>>()
                    .len(),
                20
            );
        }
        assert_eq!(
            first.iter().map(|l| &l.id).collect::<Vec<_>>(),
            reversed.iter().map(|l| &l.id).collect::<Vec<_>>()
        );
    }
    #[test]
    fn favorites_and_price_do_not_change_priority() {
        let p = Profiles::default();
        let mut items = vec![
            listing("a", &"a".repeat(64), 100),
            listing("b", &"b".repeat(64), 100),
        ];
        items[0].category = "Home".into();
        items[0].price = "1000000".into();
        items[1].saved = true;
        rank(&mut items, &p, "", 100, false);
        assert_eq!(items[0].id, "a");
    }
    #[test]
    fn real_scores_rank_matches_without_turning_direct_hits_into_perfect_scores() {
        let mut direct = listing("direct", &"a".repeat(64), 100);
        direct.direct_match = true;
        direct.relevance = Some(crate::model::Relevance {
            show: false,
            reason: String::new(),
            score: Some(0.05),
            unavailable: false,
        });
        let mut semantic = listing("semantic", &"b".repeat(64), 100);
        semantic.title = "City cycle".into();
        semantic.relevance = Some(crate::model::Relevance {
            show: true,
            reason: String::new(),
            score: Some(0.95),
            unavailable: false,
        });
        let mut items = vec![direct, semantic];
        rank(&mut items, &Profiles::default(), "bicycle", 100, true);
        assert_eq!(items[0].id, "semantic");
        assert_eq!(items[1].relevance.as_ref().unwrap().score, Some(0.05));
        rank(&mut items, &Profiles::default(), "bicycle", 100, false);
        assert_eq!(items[0].id, "direct", "Text mode does not use AI decisions");
        let terms = query_terms("bicycle");
        assert!((lexical(&items[0], &terms) - 0.9).abs() < 1e-12);
        assert!(
            (relevance(&items[0], &terms, "bicycle", true) - (0.85 * 0.05 + 0.15 * 0.9)).abs()
                < 1e-12
        );
    }

    #[test]
    fn empty_query_relevance_short_circuits_fast_path() {
        let item = listing("home-item", &"c".repeat(64), 100);
        // Empty query returns 0.0 immediately without evaluating lexical/literal search.
        assert_eq!(relevance(&item, &[], "", false), 0.0);
        let mut with_ai = item.clone();
        with_ai.relevance = Some(crate::model::Relevance {
            show: true,
            reason: String::new(),
            score: Some(0.8),
            unavailable: false,
        });
        assert!((relevance(&with_ai, &[], "", true) - 0.8).abs() < 1e-12);
    }
}
