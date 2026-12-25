//! Platform inference only receives bounded public listing text. The core owns
//! the batch and checks context and signed revisions before storing decisions.
use crate::{
    State, ai, listing,
    model::{AiSettings, Listing, Relevance},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Candidate {
    pub listing: Listing,
    pub event_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Batch {
    pub id: String,
    pub interests: String,
    pub home_feed: bool,
    pub candidates: Vec<Candidate>,
}
#[derive(Debug, Deserialize)]
pub struct Decision {
    pub event_id: String,
    pub show: bool,
    pub reason: String,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub unavailable: bool,
}
pub(crate) struct Pending {
    pub batch: Batch,
    settings: AiSettings,
    query: String,
    side: String,
    ai_search: bool,
    started: u64,
}

pub(crate) fn begin(state: &mut State) -> Result<()> {
    ensure!(
        state.settings.ai.enabled && ai::is_local(&state.settings.ai),
        "Choose and enable an on-device model first"
    );
    let interests = state
        .curation_prompt()
        .context("Enable home-feed filtering or enter an AI search")?;
    let mut listings = state.filtered_listings(listing::now())?;
    listings.retain(|listing| listing.external_order.is_none() && listing.relevance.is_none());
    crate::search_plan::prioritize(&mut listings, &state.search_terms);
    let candidates = listings
        .into_iter()
        .take(24)
        .map(|listing| {
            let event_id = if !listing.event_id.is_empty() {
                listing.event_id.clone()
            } else {
                state.store.event(&listing.id)?.id.to_hex()
            };
            Ok(Candidate { listing, event_id })
        })
        .collect::<Result<Vec<_>>>()?;
    if !candidates.is_empty() {
        state.search_plan_locked = true;
    }
    state.local_curation = Some(Pending {
        batch: Batch {
            id: uuid::Uuid::new_v4().to_string(),
            interests: interests.clone(),
            home_feed: state.home_curation(),
            candidates,
        },
        settings: state.settings.ai.clone(),
        query: state.query.clone(),
        side: state.side.clone(),
        ai_search: state.ai_search,
        started: listing::now(),
    });
    Ok(())
}

pub(crate) fn apply(
    state: &mut State,
    id: &str,
    decisions: Vec<Decision>,
    partial: bool,
) -> Result<()> {
    let pending = state
        .local_curation
        .as_ref()
        .context("This search has changed; try again")?;
    ensure!(
        pending.batch.id == id
            && pending.settings == state.settings.ai
            && pending.query == state.query
            && pending.side == state.side
            && pending.ai_search == state.ai_search
            && listing::now().saturating_sub(pending.started) <= 300,
        "This search has changed; try again"
    );
    ensure!(
        decisions.len() <= 24
            && if partial {
                !decisions.is_empty() && decisions.len() <= pending.batch.candidates.len()
            } else {
                decisions.len() == pending.batch.candidates.len()
            },
        "Incomplete model response; listings remain visible"
    );
    let mut seen = HashSet::new();
    // Validate the entire supplied subset before writing any decision. Stale signed
    // revisions are omitted, never applied to their replacements.
    let mut accepted = Vec::new();
    for decision in decisions {
        ensure!(
            decision.reason.len() <= 720
                && (!decision.unavailable || (!decision.show && decision.score.is_none()))
                && seen.insert(decision.event_id.clone())
                && decision
                    .score
                    .is_none_or(|score| score.is_finite() && (0.0..=1.0).contains(&score)),
            "Invalid model response; listings remain visible"
        );
        let candidate = pending
            .batch
            .candidates
            .iter()
            .find(|candidate| candidate.event_id == decision.event_id)
            .context("Unknown model result; listings remain visible")?;
        let now = listing::now();
        if let Ok(Some(listing)) = state.store.verified_listing(&candidate.listing.id, now)
            && listing.event_id == candidate.event_id
            && listing.visible_at(now)
        {
            accepted.push((
                candidate.listing.id.clone(),
                candidate.event_id.clone(),
                Relevance {
                    show: decision.show && decision.score.is_none_or(|value| value >= 0.5),
                    reason: decision.reason.chars().take(180).collect(),
                    score: decision.score,
                    unavailable: decision.unavailable,
                },
            ));
        }
    }
    state.store.relevance_batch(&accepted)?;
    if partial {
        let pending = state.local_curation.as_mut().unwrap();
        pending
            .batch
            .candidates
            .retain(|candidate| !seen.contains(&candidate.event_id));
        if pending.batch.candidates.is_empty() {
            state.local_curation = None;
        }
    } else {
        state.local_curation = None;
    }
    state.status = format!("Reviewed {} listings", accepted.len());
    Ok(())
}
