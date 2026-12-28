use crate::{
    listing,
    model::{Listing, Relevance, Settings},
};
use anyhow::{Context, Result};
use nostr::{Event, JsonUtil};
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    sync::Arc,
};

#[cfg(test)]
mod snapshot_cpu_tests {
    use super::*;
    use crate::model::Draft;
    use nostr::Keys;

    #[test]
    fn escrow_basket_retry_preserves_new_quantities_and_other_items() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("market.sqlite");
        let mut store = Store::open(&path).unwrap();
        store
            .db
            .execute(
                "INSERT INTO basket VALUES ('scarf',3,1),('mittens',1,2)",
                [],
            )
            .unwrap();
        store.consume_basket_order("first", "scarf", 2).unwrap();
        assert_eq!(
            store.basket().unwrap(),
            vec![("scarf".into(), 1), ("mittens".into(), 1)]
        );
        drop(store);
        let mut store = Store::open(&path).unwrap();
        store.set_basket_quantity("scarf", 3).unwrap();
        store.consume_basket_order("first", "scarf", 2).unwrap();
        assert_eq!(store.basket().unwrap()[0].1, 3);
        store.consume_basket_order("second", "scarf", 3).unwrap();
        assert_eq!(store.basket().unwrap(), vec![("mittens".into(), 1)]);
    }
    #[test]
    fn metadata_uses_only_signed_authors_of_visible_listings() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("market.sqlite")).unwrap();
        let at = listing::now() - 600;
        let draft: Draft = serde_json::from_value(serde_json::json!({
            "title":"Chair", "description":"Wooden chair", "side":"offer"
        }))
        .unwrap();
        let active = Keys::generate();
        for id in ["chair", "table"] {
            store
                .ingest(
                    &listing::build(&active, &draft, id, at, false).unwrap(),
                    at,
                    false,
                )
                .unwrap();
        }
        let sold = listing::build(&Keys::generate(), &draft, "sold", at, true).unwrap();
        store.ingest(&sold, at, false).unwrap();
        let timed = Draft {
            expires_at: Some(at + 10),
            ..draft
        };
        let expired = listing::build(&Keys::generate(), &timed, "old", at, false).unwrap();
        store.ingest(&expired, at, false).unwrap();
        assert_eq!(
            store.listing_authors().unwrap(),
            vec![active.public_key().to_hex()]
        );
    }

    #[test]
    fn ingest_batch_dedups_tiebreaks_warms_cache_and_matches_single_ingest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("market.sqlite");
        let mut store = Store::open(&path).unwrap();
        let seller = Keys::generate();
        let owner = seller.public_key().to_hex();
        let at = listing::now();
        let make = |title: &str, d: &str, ts: u64| {
            let draft: Draft = serde_json::from_value(serde_json::json!({
                "title": title, "description": "Batch test", "side": "offer"
            }))
            .unwrap();
            listing::build(&seller, &draft, d, ts, false).unwrap()
        };

        // Older + newer revision for the same coordinate in one batch, plus equal-ts tie-break.
        let older = make("Old Bike", "bike", at - 20);
        let newer = make("New Bike", "bike", at - 5);
        let tie_a = make("Tie A", "lamp", at - 10);
        let tie_b = make("Tie B", "lamp", at - 10);
        let expected_tie_id = tie_a.id.to_hex().min(tie_b.id.to_hex());

        let batch = [&older, &newer, &tie_a, &tie_b]
            .into_iter()
            .map(|e| PreparedListing::parse(e, at).unwrap())
            .collect();
        let inserted = store.ingest_batch(batch).unwrap();
        assert_eq!(inserted, 2);

        // Cache was warmed by ingest_batch: listings() and verified_listing() do 0 extra verifies.
        let verifications_after_batch = store.verified_listings.borrow().verifications;
        assert_eq!(verifications_after_batch, 2);
        let all = store.listings(&owner, at).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(
            store.verified_listings.borrow().verifications,
            verifications_after_batch
        );
        let bike_coord = format!("{owner}:bike");
        let bike = store.verified_listing(&bike_coord, at).unwrap().unwrap();
        assert_eq!(bike.title, "New Bike");
        assert_eq!(
            store.verified_listings.borrow().verifications,
            verifications_after_batch
        );
        let lamp_coord = format!("{owner}:lamp");
        let lamp = store.verified_listing(&lamp_coord, at).unwrap().unwrap();
        assert_eq!(lamp.event_id, expected_tie_id);

        // Re-ingesting older/equal revisions returns 0 changes.
        let stale = vec![PreparedListing::parse(&older, at).unwrap()];
        assert_eq!(store.ingest_batch(stale).unwrap(), 0);
    }

    #[test]
    fn one_stored_listing_that_cannot_be_read_does_not_hide_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("market.sqlite")).unwrap();
        let seller = Keys::generate();
        let owner = seller.public_key().to_hex();
        let at = listing::now();
        let draft: Draft = serde_json::from_value(serde_json::json!({
            "title": "Bike", "description": "", "side": "offer"
        }))
        .unwrap();
        let bike = listing::build(&seller, &draft, "bike", at, false).unwrap();
        store.ingest(&bike, at, false).unwrap();
        // Stored by a version with other rules, damaged, or from before the clock was set back.
        let later = listing::build(&seller, &draft, "later", at + 9000, false).unwrap();
        for (id, raw) in [
            ("other:rules", "{}".to_owned()),
            ("other:later", later.as_json()),
        ] {
            store
                .db
                .execute(
                    "INSERT INTO events VALUES (?1,?1,?2,?3)",
                    rusqlite::params![id, at, raw],
                )
                .unwrap();
        }
        let shown = store.listings(&owner, at).unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].title, "Bike");
        assert!(store.verified_listing("other:rules", at).unwrap().is_none());
        assert_eq!(store.listing_authors().unwrap(), [owner]);
        store.has_foreign_currency_listing("EUR", at).unwrap();
    }

    #[test]
    fn warm_listing_polls_do_not_repeat_signature_verification() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("market.sqlite");
        let mut store = Store::open(&path).unwrap();
        let keys = Keys::generate();
        let at = listing::now();
        let draft: Draft = serde_json::from_value(serde_json::json!({"title":"CPU fixture", "description":"Public synthetic listing", "side":"offer"})).unwrap();
        let count = 48usize;
        for index in 0..count {
            store
                .ingest(
                    &listing::build(&keys, &draft, &index.to_string(), at, false).unwrap(),
                    at,
                    false,
                )
                .unwrap();
        }
        let owner = keys.public_key().to_hex();
        let first = store.listings(&owner, at).unwrap();
        assert_eq!(first.len(), count);
        assert_eq!(store.verified_listings.borrow().verifications, count);
        for _ in 0..5 {
            assert_eq!(store.listings(&owner, at).unwrap().len(), count);
        }
        assert_eq!(
            store.verified_listings.borrow().verifications,
            count,
            "Idle polls must reuse verified event projections"
        );
        store.toggle_saved(&first[0].id).unwrap();
        assert!(
            store
                .listings(&owner, at)
                .unwrap()
                .iter()
                .any(|l| l.id == first[0].id && l.saved)
        );
        let updated = Draft {
            title: "Updated fixture".into(),
            expires_at: Some(at + 10),
            ..draft
        };
        store
            .ingest(
                &listing::build(&keys, &updated, "0", at + 1, false).unwrap(),
                at + 1,
                false,
            )
            .unwrap();
        assert!(
            store
                .listings(&owner, at + 1)
                .unwrap()
                .iter()
                .any(|l| l.title == "Updated fixture")
        );
        assert_eq!(store.verified_listings.borrow().verifications, count + 1);
        assert_eq!(
            store.listings(&owner, at + 10).unwrap().len(),
            count - 1,
            "Warm cache must still enforce expiry"
        );
        // Tamper the signature without changing the claimed event ID. Disk data
        // must be reverified; an ID-only cache would incorrectly accept it.
        let coordinate = &first[1].id;
        let mut raw: serde_json::Value =
            serde_json::from_str(&store.event(coordinate).unwrap().as_json()).unwrap();
        raw["sig"] = serde_json::json!("0".repeat(128));
        store
            .db
            .execute(
                "UPDATE events SET raw=?1 WHERE coordinate=?2",
                params![raw.to_string(), coordinate],
            )
            .unwrap();
        let shown = store.listings(&owner, at + 1).unwrap();
        assert_eq!(shown.len(), count - 1, "Only the changed one is left out");
        assert!(shown.iter().all(|listing| listing.id != *coordinate));
    }
}

/// Cache only verified, immutable public event projections. Match the complete
/// stored bytes (including signature), not just the claimed event ID. Mutable
/// saved/outbox/relevance state and expiry are still read on every snapshot.
#[derive(Default)]
struct VerifiedListings {
    entries: HashMap<Arc<str>, Arc<VerifiedListing>>,
    order: VecDeque<Arc<str>>,
    bytes: usize,
    #[cfg(test)]
    verifications: usize,
}
struct VerifiedListing {
    kind: nostr::Kind,
    listing: Listing,
    // The UI uses normalized topics. Nostr filters require the exact signed spelling.
    relay_tags: Vec<String>,
}

pub(crate) struct PreparedListing {
    pub(crate) raw: String,
    pub(crate) kind: nostr::Kind,
    pub(crate) listing: Listing,
    pub(crate) relay_tags: Vec<String>,
}

fn extract_relay_tags(event: &Event) -> Vec<String> {
    event
        .tags
        .iter()
        .map(|tag| tag.as_slice())
        .filter(|tag| tag.first().is_some_and(|name| name == "t"))
        .filter_map(|tag| tag.get(1))
        .filter(|tag| tag.trim() == tag.as_str() && crate::search_plan::valid(tag))
        .take(24)
        .cloned()
        .collect()
}

fn populate_normalized_title(listing: &mut Listing) {
    let normalized = crate::literal_search::normalize(&listing.title);
    listing.normalized_title = Some((
        Arc::from(listing.title.as_str()),
        Arc::from(normalized.as_str()),
    ));
}

impl PreparedListing {
    pub(crate) fn parse(event: &Event, at: u64) -> Result<Self> {
        let raw = event.as_json();
        let mut listing = listing::parse_with_raw(event, &raw, at)?;
        populate_normalized_title(&mut listing);
        let relay_tags = extract_relay_tags(event);
        Ok(Self {
            raw,
            kind: event.kind,
            listing,
            relay_tags,
        })
    }

    pub(crate) fn parse_verified(event: &nostr_pubsub::VerifiedEvent, at: u64) -> Result<Self> {
        let inner = event.as_event();
        let raw = inner.as_json();
        let mut listing = listing::parse_verified_with_raw(inner, &raw, at)?;
        populate_normalized_title(&mut listing);
        let relay_tags = extract_relay_tags(inner);
        Ok(Self {
            raw,
            kind: inner.kind,
            listing,
            relay_tags,
        })
    }
}

impl VerifiedListings {
    fn insert_verified(
        &mut self,
        raw: &str,
        kind: nostr::Kind,
        listing: Listing,
        relay_tags: Vec<String>,
    ) -> Arc<VerifiedListing> {
        if let Some(existing) = self.entries.get(raw) {
            return existing.clone();
        }
        #[cfg(test)]
        {
            self.verifications += 1;
        }
        let verified = Arc::new(VerifiedListing {
            kind,
            listing,
            relay_tags,
        });
        let size = raw.len();
        while self.entries.len() >= 5000 || self.bytes + size > 32 * 1024 * 1024 {
            if let Some(old) = self.order.pop_front() {
                if self.entries.remove(&old).is_some() {
                    self.bytes -= old.len();
                }
            } else {
                break;
            }
        }
        self.bytes += size;
        let key: Arc<str> = raw.into();
        self.order.push_back(key.clone());
        self.entries.insert(key, verified.clone());
        verified
    }

    fn parse(&mut self, raw: &str, at: u64) -> Result<Arc<VerifiedListing>> {
        if let Some(listing) = self.entries.get(raw) {
            anyhow::ensure!(
                listing.listing.created_at <= at.saturating_add(300),
                "Listing timestamp is too far in the future"
            );
            return Ok(listing.clone());
        }
        let event = Event::from_json(raw)?;
        let mut listing = listing::parse_with_raw(&event, raw, at)?;
        populate_normalized_title(&mut listing);
        let relay_tags = extract_relay_tags(&event);
        Ok(self.insert_verified(raw, event.kind, listing, relay_tags))
    }
}

mod collections;

struct WarmListingRow {
    verified: Arc<VerifiedListing>,
    saved: bool,
    queued: bool,
    relevance: Option<Relevance>,
}

struct WarmListingIndex {
    token: (i64, i64),
    /// Every stored listing was looked at, so one that is missing here is not to be had.
    complete: bool,
    rows: Vec<WarmListingRow>,
    by_coordinate: HashMap<String, usize>,
}

pub struct Store {
    db: Connection,
    /// Whoever queues a public event wakes the sender, so that nothing waits for the next restart.
    outbox_wake: Arc<tokio::sync::Notify>,
    verified_listings: RefCell<VerifiedListings>,
    warm_listings: RefCell<Option<WarmListingIndex>>,
    verified_collections: RefCell<HashMap<String, collections::VerifiedCollection>>,
}
pub(crate) fn protect_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

pub(crate) fn protect_file(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        protect_file(path);
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=3000; PRAGMA cache_size=-8000; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS events (coordinate TEXT PRIMARY KEY, event_id TEXT NOT NULL, created_at INTEGER NOT NULL, raw TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS events_created_at ON events(created_at DESC, event_id);
            CREATE TABLE IF NOT EXISTS saved (coordinate TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS outbox (event_id TEXT PRIMARY KEY, raw TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS relevance (coordinate TEXT PRIMARY KEY, event_id TEXT NOT NULL, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS basket_receipts (digest BLOB PRIMARY KEY) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS basket (coordinate TEXT PRIMARY KEY, quantity INTEGER NOT NULL, added_at INTEGER NOT NULL);")?;
        collections::schema(&db)?;
        Ok(Self {
            db,
            outbox_wake: Arc::default(),
            verified_collections: RefCell::default(),
            verified_listings: RefCell::default(),
            warm_listings: RefCell::default(),
        })
    }
    fn db_version_token(&self) -> Result<(i64, i64)> {
        let data_version: i64 = self
            .db
            .prepare_cached("PRAGMA data_version")?
            .query_row([], |r| r.get(0))?;
        let total_changes: i64 = self
            .db
            .prepare_cached("SELECT total_changes()")?
            .query_row([], |r| r.get(0))?;
        Ok((data_version, total_changes))
    }
    fn ensure_warm_listings(&self, at: u64) -> Result<()> {
        let token = self.db_version_token()?;
        if self
            .warm_listings
            .borrow()
            .as_ref()
            .is_some_and(|warm| warm.token == token)
        {
            return Ok(());
        }
        let mut stmt = self.db.prepare_cached(
            "SELECT e.raw, s.coordinate IS NOT NULL, EXISTS(SELECT 1 FROM outbox o WHERE o.event_id=e.event_id), r.value FROM events e LEFT JOIN saved s ON s.coordinate=e.coordinate LEFT JOIN relevance r ON r.coordinate=e.coordinate AND r.event_id=e.event_id ORDER BY e.created_at DESC,e.event_id LIMIT 5000",
        )?;
        let rows_iter = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, bool>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?;
        let mut cache = self.verified_listings.borrow_mut();
        let mut rows = Vec::new();
        let mut by_coordinate = HashMap::new();
        let mut stored = 0;
        for row in rows_iter {
            let (raw, saved, queued, relevance) = row?;
            stored += 1;
            // One listing that can't be read must never keep the others, or the app, from opening.
            let Ok(verified) = cache.parse(&raw, at) else {
                continue;
            };
            let relevance = relevance.and_then(|r| serde_json::from_str(&r).ok());
            let idx = rows.len();
            by_coordinate.insert(verified.listing.id.clone(), idx);
            rows.push(WarmListingRow {
                verified,
                saved,
                queued,
                relevance,
            });
        }
        *self.warm_listings.borrow_mut() = Some(WarmListingIndex {
            token,
            complete: stored < 5000,
            rows,
            by_coordinate,
        });
        Ok(())
    }
    #[cfg(test)]
    pub(crate) fn total_changes(&self) -> u64 {
        self.db
            .query_row("SELECT total_changes()", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as u64
    }
    pub fn settings(&self) -> Result<Settings> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key='settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        let mut settings: Settings = raw
            .map(|v| serde_json::from_str(&v).context("Read settings"))
            .unwrap_or_else(|| Ok(Settings::default()))?;
        settings.ai.interests = settings.ai.home_feed_prompt();
        Ok(settings.with_default_escrow(crate::escrow::default_provider().is_some()))
    }
    /// Existing explicit Off is a choice too; never infer intent from default values.
    pub fn ai_configured(&self) -> Result<bool> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key='settings'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw
            .map(|raw| {
                serde_json::from_str::<serde_json::Value>(&raw)
                    .map(|value| value.get("ai").is_some())
            })
            .transpose()?
            .unwrap_or(false))
    }
    /// Local setup consent is independent of optional public profile metadata.
    pub fn profile_setup_complete(&self, owner: nostr::PublicKey) -> Result<bool> {
        Ok(self
            .db
            .query_row(
                "SELECT value='true' FROM preferences WHERE key=?1",
                [format!("profile-setup-complete:{}", owner.to_hex())],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(false))
    }
    pub fn complete_profile_setup(&self, owner: nostr::PublicKey) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO preferences VALUES (?1,'true')",
            [format!("profile-setup-complete:{}", owner.to_hex())],
        )?;
        Ok(())
    }
    pub fn profile_metadata(&self, owner: &str) -> Result<Option<Event>> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key=?1",
                [format!("profile-metadata:{owner}")],
                |r| r.get(0),
            )
            .optional()?;
        raw.map(|raw| {
            let event = Event::from_json(raw)?;
            event.verify()?;
            anyhow::ensure!(
                event.kind == nostr::Kind::Metadata && event.pubkey.to_hex() == owner,
                "Invalid local profile metadata"
            );
            Ok(event)
        })
        .transpose()
    }
    /// Local name and exact publication intent commit together before network work.
    pub fn queue_profile_metadata(&mut self, event: &Event) -> Result<()> {
        event.verify()?;
        anyhow::ensure!(
            event.kind == nostr::Kind::Metadata,
            "Expected profile metadata"
        );
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO preferences VALUES (?1,?2)",
            params![
                format!("profile-metadata:{}", event.pubkey.to_hex()),
                event.as_json()
            ],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO outbox VALUES (?1,?2)",
            params![event.id.to_hex(), event.as_json()],
        )?;
        tx.commit()?;
        self.outbox_wake.notify_waiters();
        Ok(())
    }
    pub fn exchange_rates(&self) -> Result<crate::rates::RateBook> {
        let raw: Option<String> = self.db.query_row("SELECT value FROM preferences WHERE key='exchange_rates' AND length(value)<=262144", [], |row| row.get(0)).optional()?;
        raw.map(|raw| crate::rates::RateBook::from_cache(&raw, crate::listing::now()))
            .unwrap_or_else(|| Ok(crate::rates::RateBook::default()))
    }
    pub fn save_exchange_rates(&self, book: &crate::rates::RateBook) -> Result<()> {
        let raw = book.cache_json()?;
        self.db.execute(
            "INSERT OR REPLACE INTO preferences VALUES ('exchange_rates', ?1)",
            [raw],
        )?;
        Ok(())
    }
    pub fn save_settings(&self, settings: &Settings) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO preferences VALUES ('settings', ?1)",
            [serde_json::to_string(settings)?],
        )?;
        self.db.execute("DELETE FROM relevance", [])?;
        Ok(())
    }
    pub(crate) fn review_events(&self, target: &str) -> Result<Vec<Event>> {
        let mut stmt = self.db.prepare_cached(
            "SELECT value FROM preferences WHERE key=?1 AND length(value)<=1048576",
        )?;
        let raw: Option<String> = stmt
            .query_row([format!("reviews:{target}")], |row| row.get(0))
            .optional()?;
        Ok(raw
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default())
    }
    pub(crate) fn save_review_events(&self, target: &str, events: &[Event]) -> Result<()> {
        let raw = serde_json::to_string(events)?;
        anyhow::ensure!(raw.len() <= 1048576, "Review cache is full");
        self.db
            .prepare_cached("INSERT OR REPLACE INTO preferences VALUES (?1,?2)")?
            .execute(params![format!("reviews:{target}"), raw])?;
        self.db
            .prepare_cached(
                "DELETE FROM preferences WHERE key >= 'reviews:' AND key < 'reviews;' AND rowid NOT IN (SELECT rowid FROM preferences WHERE key >= 'reviews:' AND key < 'reviews;' ORDER BY rowid DESC LIMIT 16)",
            )?
            .execute([])?;
        Ok(())
    }
    pub(crate) fn show_all_results(&self) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM preferences WHERE key='result_view' AND value='all')",
            [],
            |row| row.get(0),
        )?)
    }

    /// Browsing starts with people in your network, until someone chooses to see everyone.
    pub(crate) fn network_only(&self) -> Result<bool> {
        Ok(self.db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM preferences WHERE key='audience' AND value='everyone')",
            [],
            |row| row.get(0),
        )?)
    }

    pub(crate) fn set_network_only(&self, network_only: bool) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO preferences VALUES ('audience', ?1)",
            [if network_only { "network" } else { "everyone" }],
        )?;
        Ok(())
    }

    pub(crate) fn change_result_view(&mut self, show_all: bool) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO preferences VALUES ('result_view', ?1)",
            [if show_all { "all" } else { "ai" }],
        )?;
        tx.execute("DELETE FROM relevance", [])?;
        tx.commit()?;
        Ok(())
    }

    pub fn clear_relevance(&self) -> Result<()> {
        self.db.execute("DELETE FROM relevance", [])?;
        Ok(())
    }
    pub fn ingest(&mut self, event: &Event, at: u64, outgoing: bool) -> Result<bool> {
        let prepared = PreparedListing::parse(event, at)?;
        self.ingest_prepared(prepared, outgoing, None)
    }

    pub(crate) fn ingest_with_contact(
        &mut self,
        event: &Event,
        at: u64,
        contact: &Event,
    ) -> Result<bool> {
        contact.verify()?;
        let prepared = PreparedListing::parse(event, at)?;
        self.ingest_prepared(prepared, true, Some(contact))
    }

    pub(crate) fn ingest_prepared(
        &mut self,
        prepared: PreparedListing,
        outgoing: bool,
        contact: Option<&Event>,
    ) -> Result<bool> {
        anyhow::ensure!(
            !outgoing || prepared.listing.external_order.is_none(),
            "External Bitcoin quotes are read-only"
        );
        let tx = self.db.transaction()?;
        let previous: Option<(u64, String)> = {
            let mut stmt =
                tx.prepare_cached("SELECT created_at,event_id FROM events WHERE coordinate=?1")?;
            stmt.query_row([&prepared.listing.id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?
        };
        if let Some((created, previous_id)) = previous
            && (created > prepared.listing.created_at
                || (created == prepared.listing.created_at
                    && previous_id <= prepared.listing.event_id))
        {
            return Ok(false);
        }
        tx.prepare_cached("INSERT OR REPLACE INTO events VALUES (?1,?2,?3,?4)")?
            .execute(params![
                prepared.listing.id,
                prepared.listing.event_id,
                prepared.listing.created_at,
                prepared.raw
            ])?;
        tx.prepare_cached("DELETE FROM relevance WHERE coordinate=?1")?
            .execute([&prepared.listing.id])?;
        if outgoing {
            tx.prepare_cached("INSERT OR REPLACE INTO outbox VALUES (?1,?2)")?
                .execute(params![prepared.listing.event_id, prepared.raw])?;
        }
        if let Some(contact) = contact {
            tx.prepare_cached("INSERT OR REPLACE INTO outbox VALUES (?1,?2)")?
                .execute(params![contact.id.to_hex(), contact.as_json()])?;
        }
        tx.commit()?;
        if outgoing || contact.is_some() {
            self.outbox_wake.notify_waiters();
        }
        self.verified_listings.borrow_mut().insert_verified(
            &prepared.raw,
            prepared.kind,
            prepared.listing,
            prepared.relay_tags,
        );
        Ok(true)
    }

    /// Persist a batch of pre-verified public listings in a single SQLite transaction
    /// and warm the verified-listing projection cache for accepted winners.
    pub(crate) fn ingest_batch(&mut self, prepared: Vec<PreparedListing>) -> Result<usize> {
        if prepared.is_empty() {
            return Ok(0);
        }
        let mut winners: HashMap<String, PreparedListing> = HashMap::with_capacity(prepared.len());
        for item in prepared {
            match winners.entry(item.listing.id.clone()) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(item);
                }
                std::collections::hash_map::Entry::Occupied(mut slot) => {
                    let current = slot.get();
                    if item.listing.created_at > current.listing.created_at
                        || (item.listing.created_at == current.listing.created_at
                            && item.listing.event_id < current.listing.event_id)
                    {
                        slot.insert(item);
                    }
                }
            }
        }
        let tx = self.db.transaction()?;
        let mut accepted = Vec::with_capacity(winners.len());
        {
            let mut select_prev =
                tx.prepare_cached("SELECT created_at,event_id FROM events WHERE coordinate=?1")?;
            let mut upsert_event =
                tx.prepare_cached("INSERT OR REPLACE INTO events VALUES (?1,?2,?3,?4)")?;
            let mut delete_relevance =
                tx.prepare_cached("DELETE FROM relevance WHERE coordinate=?1")?;
            for (_, item) in winners {
                let previous: Option<(u64, String)> = select_prev
                    .query_row([&item.listing.id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                if let Some((created, previous_id)) = previous
                    && (created > item.listing.created_at
                        || (created == item.listing.created_at
                            && previous_id <= item.listing.event_id))
                {
                    continue;
                }
                upsert_event.execute(params![
                    item.listing.id,
                    item.listing.event_id,
                    item.listing.created_at,
                    item.raw
                ])?;
                delete_relevance.execute([&item.listing.id])?;
                accepted.push(item);
            }
        }
        tx.commit()?;
        let count = accepted.len();
        if count > 0 {
            let mut cache = self.verified_listings.borrow_mut();
            for item in accepted {
                cache.insert_verified(&item.raw, item.kind, item.listing, item.relay_tags);
            }
        }
        Ok(count)
    }
    pub(crate) fn has_listing(&self, coordinate: &str) -> Result<bool> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM events WHERE coordinate=?1)")?;
        Ok(stmt.query_row([coordinate], |r| r.get(0))?)
    }
    pub(crate) fn verified_listing(&self, coordinate: &str, at: u64) -> Result<Option<Listing>> {
        if let Ok(token) = self.db_version_token()
            && let Some(warm) = self.warm_listings.borrow().as_ref()
            && warm.token == token
        {
            if let Some(&idx) = warm.by_coordinate.get(coordinate) {
                let listing = &warm.rows[idx].verified.listing;
                anyhow::ensure!(
                    listing.created_at <= at.saturating_add(300),
                    "Listing timestamp is too far in the future"
                );
                return Ok(Some(listing.clone()));
            }
            if warm.complete {
                return Ok(None);
            }
        }
        let mut stmt = self
            .db
            .prepare_cached("SELECT raw FROM events WHERE coordinate=?1")?;
        let raw: Option<String> = stmt.query_row([coordinate], |r| r.get(0)).optional()?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        Ok(Some(
            self.verified_listings
                .borrow_mut()
                .parse(&raw, at)?
                .listing
                .clone(),
        ))
    }
    /// Batch-fetch verified listings for a set of coordinates, hitting the warm
    /// in-memory index first and falling back to a single SQLite query for any misses.
    pub(crate) fn verified_listings_batch(
        &self,
        coordinates: &[&str],
        at: u64,
    ) -> Result<HashMap<String, Listing>> {
        let mut found = HashMap::with_capacity(coordinates.len());
        if coordinates.is_empty() {
            return Ok(found);
        }
        let mut missing: Vec<&str> = Vec::new();
        let token = self.db_version_token()?;
        {
            let warm_ref = self.warm_listings.borrow();
            if let Some(warm) = warm_ref.as_ref().filter(|w| w.token == token) {
                let complete = warm.complete;
                for &coord in coordinates {
                    if found.contains_key(coord) {
                        continue;
                    }
                    if let Some(&idx) = warm.by_coordinate.get(coord) {
                        let listing = &warm.rows[idx].verified.listing;
                        if listing.created_at <= at.saturating_add(300) {
                            found.insert(coord.to_owned(), listing.clone());
                        }
                    } else if !complete {
                        missing.push(coord);
                    }
                }
            } else {
                missing.extend_from_slice(coordinates);
            }
        }
        if missing.is_empty() {
            return Ok(found);
        }
        missing.sort_unstable();
        missing.dedup();
        let mut cache = self.verified_listings.borrow_mut();
        for chunk in missing.chunks(256) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql =
                format!("SELECT coordinate, raw FROM events WHERE coordinate IN ({placeholders})");
            let mut stmt = self.db.prepare(&sql)?;
            let params_iter = rusqlite::params_from_iter(chunk.iter().copied());
            let rows = stmt.query_map(params_iter, |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (coord, raw) = row?;
                if let Ok(verified) = cache.parse(&raw, at) {
                    found.insert(coord, verified.listing.clone());
                }
            }
        }
        Ok(found)
    }
    /// Lightweight check used by background exchange-rate sync without cloning any `Listing`.
    pub(crate) fn has_foreign_currency_listing(&self, preferred: &str, at: u64) -> Result<bool> {
        self.ensure_warm_listings(at)?;
        let warm_ref = self.warm_listings.borrow();
        let warm = warm_ref.as_ref().expect("warm listings populated");
        for row in &warm.rows {
            let listing = &row.verified.listing;
            anyhow::ensure!(
                listing.created_at <= at.saturating_add(300),
                "Listing timestamp is too far in the future"
            );
            if listing.visible_at(at)
                && !listing.price.is_empty()
                && crate::rates::normalize_currency(&listing.currency).as_deref() != Some(preferred)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub fn listings(&self, owner: &str, at: u64) -> Result<Vec<Listing>> {
        Ok(self.listings_for_scope(owner, at, None)?.0)
    }
    pub(crate) fn listings_with_expiry(
        &self,
        owner: &str,
        at: u64,
    ) -> Result<(Vec<Listing>, Option<u64>)> {
        self.listings_for_scope(owner, at, None)
    }
    /// Select metadata peers from the same verified, visible winners as the feed.
    pub(crate) fn listing_authors(&self) -> Result<Vec<String>> {
        let at = listing::now();
        self.ensure_warm_listings(at)?;
        let warm_ref = self.warm_listings.borrow();
        let warm = warm_ref.as_ref().expect("warm listings populated");
        let mut seen = HashSet::new();
        let mut authors = Vec::new();
        for row in &warm.rows {
            let listing = &row.verified.listing;
            anyhow::ensure!(
                listing.created_at <= at.saturating_add(300),
                "Listing timestamp is too far in the future"
            );
            if listing.visible_at(at) && seen.insert(listing.author.as_str()) {
                authors.push(listing.author.clone());
            }
        }
        Ok(authors)
    }
    /// Only already-verified projections can add spellings. Read the winning IDs,
    /// so stale revisions cannot teach the next search tags that sellers removed.
    pub(crate) fn relay_spellings(
        &self,
        at: u64,
        keys: &std::collections::HashSet<String>,
    ) -> Result<HashMap<String, HashMap<String, usize>>> {
        let mut counts: HashMap<String, HashMap<String, usize>> = HashMap::new();
        let mut stmt = self.db.prepare_cached(
            "SELECT event_id FROM events ORDER BY created_at DESC,event_id LIMIT 5000",
        )?;
        let winners = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::HashSet<_>>>()?;
        let cache = self.verified_listings.borrow();
        let mut seller_votes = std::collections::HashSet::new();
        for item in cache.entries.values() {
            if !winners.contains(&item.listing.event_id) {
                continue;
            }
            if !item.listing.visible_at(at) {
                continue;
            }
            for tag in &item.relay_tags {
                let key = tag.to_lowercase();
                if keys.contains(&key) && seller_votes.insert((&item.listing.author, tag)) {
                    *counts
                        .entry(key)
                        .or_default()
                        .entry(tag.clone())
                        .or_default() += 1;
                }
            }
        }
        Ok(counts)
    }
    pub fn listings_for_author(&self, owner: &str, author: &str, at: u64) -> Result<Vec<Listing>> {
        let author = nostr::PublicKey::from_hex(author)?.to_hex();
        Ok(self.listings_for_scope(owner, at, Some(&author))?.0)
    }
    fn listings_for_scope(
        &self,
        owner: &str,
        at: u64,
        author: Option<&str>,
    ) -> Result<(Vec<Listing>, Option<u64>)> {
        self.ensure_warm_listings(at)?;
        let use_warm = {
            let warm_ref = self.warm_listings.borrow();
            warm_ref
                .as_ref()
                .is_some_and(|warm| author.is_none() || warm.complete)
        };
        if use_warm {
            let warm_ref = self.warm_listings.borrow();
            let warm = warm_ref.as_ref().expect("warm listings populated");
            let mut listings = Vec::with_capacity(if author.is_some() {
                16
            } else {
                warm.rows.len()
            });
            let mut next_expiration: Option<u64> = None;
            for row in &warm.rows {
                let base = &row.verified.listing;
                anyhow::ensure!(
                    base.created_at <= at.saturating_add(300),
                    "Listing timestamp is too far in the future"
                );
                if author.is_some_and(|target| base.author != target) || !base.visible_at(at) {
                    continue;
                }
                if let Some(exp) = base.expires_at {
                    next_expiration = Some(next_expiration.map_or(exp, |cur| cur.min(exp)));
                }
                let mut l = base.clone();
                l.saved = row.saved;
                l.mine = l.author == owner;
                if row.queued {
                    l.delivery = "queued".into();
                }
                l.relevance = row.relevance.clone();
                listings.push(l);
            }
            return Ok((listings, next_expiration));
        }
        let author = author.expect("fallback only for author scope with full warm table");
        let mut listings = Vec::new();
        let mut next_expiration: Option<u64> = None;
        let mut cache = self.verified_listings.borrow_mut();
        let lower = format!("{author}:");
        let upper = format!("{author};");
        let mut stmt = self.db.prepare_cached(
            "SELECT e.raw, s.coordinate IS NOT NULL, EXISTS(SELECT 1 FROM outbox o WHERE o.event_id=e.event_id), r.value FROM events e LEFT JOIN saved s ON s.coordinate=e.coordinate LEFT JOIN relevance r ON r.coordinate=e.coordinate AND r.event_id=e.event_id WHERE e.coordinate >= ?1 AND e.coordinate < ?2 ORDER BY e.created_at DESC,e.event_id LIMIT 5000",
        )?;
        let rows = stmt.query_map(params![lower, upper], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, bool>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?;
        for row in rows {
            let (raw, saved, queued, relevance) = row?;
            let Ok(verified) = cache.parse(&raw, at) else {
                continue;
            };
            if !verified.listing.visible_at(at) {
                continue;
            }
            let mut l = verified.listing.clone();
            if let Some(exp) = l.expires_at {
                next_expiration = Some(next_expiration.map_or(exp, |cur| cur.min(exp)));
            }
            l.saved = saved;
            l.mine = l.author == owner;
            if queued {
                l.delivery = "queued".into();
            }
            l.relevance = relevance.and_then(|r| serde_json::from_str(&r).ok());
            listings.push(l);
        }
        Ok((listings, next_expiration))
    }
    /// Verified NIP-77 records reusing `VerifiedListings` for warm rows so
    /// periodic reconciliation does not re-run 4,096 Schnorr verifications.
    pub(crate) fn reconciliation_records(
        &self,
        since: u64,
        until: u64,
        max_records: usize,
        max_bytes: usize,
    ) -> Result<Vec<nostr_pubsub_reconcile::Record>> {
        let mut statement = self.db.prepare_cached(
            "SELECT raw FROM events WHERE coordinate NOT LIKE '38383:%' AND created_at>=?1 AND created_at<=?2 ORDER BY created_at,event_id LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![since, until, max_records.saturating_add(1)],
            |row| row.get::<_, String>(0),
        )?;
        let mut cache = self.verified_listings.borrow_mut();
        let mut records = Vec::new();
        let mut bytes = 0usize;
        for raw in rows {
            let raw = raw?;
            bytes = bytes.saturating_add(raw.len());
            anyhow::ensure!(
                records.len() < max_records && bytes <= max_bytes,
                "Public reconciliation snapshot exceeds its budget"
            );
            let Ok(verified) = cache.parse(&raw, until) else {
                continue;
            };
            anyhow::ensure!(
                verified.listing.created_at >= since && verified.listing.created_at <= until,
                "Public snapshot is outside its budget/window"
            );
            let id = nostr::EventId::from_hex(&verified.listing.event_id)?;
            records.push(nostr_pubsub_reconcile::Record {
                timestamp: verified.listing.created_at,
                id: id.to_bytes(),
            });
        }
        Ok(records)
    }
    /// Raw local winning public events, including sold and expired authority.
    /// No outbox, keys, messages or derived visible-feed projection enters sync.
    #[cfg(test)]
    pub(crate) fn reconciliation_snapshot(
        &self,
        since: u64,
        until: u64,
        max_records: usize,
        max_bytes: usize,
    ) -> Result<Vec<Event>> {
        let mut statement = self.db.prepare(
            // NIP-77 repairs the kind-30402 feed. NIP-69 has its own platform-filtered subscription.
            "SELECT raw FROM events WHERE coordinate NOT LIKE '38383:%' AND created_at>=?1 AND created_at<=?2 ORDER BY created_at,event_id LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![since, until, max_records.saturating_add(1)],
            |row| row.get::<_, String>(0),
        )?;
        let mut events = Vec::new();
        let mut bytes = 0usize;
        for raw in rows {
            let raw = raw?;
            bytes = bytes.saturating_add(raw.len());
            anyhow::ensure!(
                events.len() < max_records && bytes <= max_bytes,
                "Public reconciliation snapshot exceeds its budget"
            );
            events.push(Event::from_json(raw)?);
        }
        Ok(events)
    }

    pub fn event(&self, coordinate: &str) -> Result<Event> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT raw FROM events WHERE coordinate=?1")?;
        let raw: String = stmt.query_row([coordinate], |r| r.get(0))?;
        Ok(Event::from_json(raw)?)
    }
    /// Basket lines in the order they were added. Nothing here is published.
    pub fn basket(&self) -> Result<Vec<(String, u16)>> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT coordinate, quantity FROM basket ORDER BY added_at, rowid")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u16>(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    /// Adds one more of a stored listing; a seller's basket holds at most `MAX_ITEMS` listings.
    pub fn add_to_basket(&self, coordinate: &str, now: u64) -> Result<()> {
        self.event(coordinate)?;
        let seller = coordinate.split(':').next().unwrap_or_default();
        let lines: usize = self.db.query_row(
            "SELECT COUNT(*) FROM basket WHERE coordinate >= ?1 AND coordinate < ?2 AND coordinate != ?3",
            params![format!("{seller}:"), format!("{seller};"), coordinate],
            |r| r.get(0),
        )?;
        anyhow::ensure!(
            lines < crate::orders::MAX_ITEMS,
            "That seller's basket is full"
        );
        self.db.execute(
            "INSERT INTO basket VALUES (?1, 1, ?2) ON CONFLICT(coordinate) DO UPDATE SET quantity=MIN(999, quantity + 1)",
            params![coordinate, now as i64],
        )?;
        Ok(())
    }
    /// Zero removes the line.
    pub fn set_basket_quantity(&self, coordinate: &str, quantity: u16) -> Result<()> {
        if quantity == 0 {
            self.db
                .execute("DELETE FROM basket WHERE coordinate=?1", [coordinate])?;
        } else {
            self.db.execute(
                "UPDATE basket SET quantity=?2 WHERE coordinate=?1",
                params![coordinate, quantity.min(999)],
            )?;
        }
        Ok(())
    }
    /// The private order is already durable. A retry must never consume an item added later.
    pub fn consume_basket_order(
        &mut self,
        order_id: &str,
        coordinate: &str,
        quantity: u16,
    ) -> Result<()> {
        use sha2::{Digest, Sha256};
        let receipt = Sha256::digest(order_id.as_bytes());
        let tx = self.db.transaction()?;
        if tx.execute(
            "INSERT OR IGNORE INTO basket_receipts VALUES (?1)",
            [receipt.as_slice()],
        )? == 1
        {
            tx.execute(
                "UPDATE basket SET quantity=quantity-?2 WHERE coordinate=?1",
                params![coordinate, quantity],
            )?;
            tx.execute(
                "DELETE FROM basket WHERE coordinate=?1 AND quantity<=0",
                [coordinate],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn clear_basket_seller(&self, seller: &str) -> Result<()> {
        self.db.execute(
            "DELETE FROM basket WHERE coordinate >= ?1 AND coordinate < ?2",
            params![format!("{seller}:"), format!("{seller};")],
        )?;
        Ok(())
    }
    /// Recent public listing areas of this profile; kept only on this device.
    pub fn listing_areas(&self) -> Result<Vec<String>> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key='listing-areas'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(raw
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|area| crate::geo::decode(area).is_some())
            .take(4)
            .collect())
    }
    pub fn remember_listing_area(&self, area: &str) -> Result<()> {
        let mut areas = vec![area.to_owned()];
        areas.extend(self.listing_areas()?.into_iter().filter(|a| a != area));
        areas.truncate(4);
        self.db.execute(
            "INSERT INTO preferences VALUES ('listing-areas', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(&areas)?],
        )?;
        Ok(())
    }
    pub fn toggle_saved(&self, coordinate: &str) -> Result<()> {
        self.event(coordinate)?;
        let removed = self
            .db
            .execute("DELETE FROM saved WHERE coordinate=?1", [coordinate])?;
        if removed == 0 {
            self.db
                .execute("INSERT INTO saved VALUES (?1)", [coordinate])?;
        }
        Ok(())
    }
    pub fn is_saved(&self, coordinate: &str) -> Result<bool> {
        let mut stmt = self
            .db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM saved WHERE coordinate=?1)")?;
        Ok(stmt.query_row([coordinate], |r| r.get(0))?)
    }
    pub(crate) fn home_linear_json(&self, scope: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key=?1 AND length(value)<=65536",
                [format!("home_linear:{scope}")],
                |r| r.get(0),
            )
            .optional()?)
    }
    pub(crate) fn save_home_linear_json(&self, scope: &str, json: Option<&str>) -> Result<()> {
        let key = format!("home_linear:{scope}");
        if let Some(value) = json
            && value.len() <= 65536
        {
            self.db.execute(
                "INSERT OR REPLACE INTO preferences VALUES (?1,?2)",
                params![key, value],
            )?;
        } else {
            self.db
                .execute("DELETE FROM preferences WHERE key=?1", [key])?;
        }
        Ok(())
    }
    pub fn initial_authorization(&self) -> Result<Option<Event>> {
        let raw: Option<String> = self
            .db
            .query_row(
                "SELECT value FROM preferences WHERE key='initial-owner-authorization'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        raw.map(|raw| Event::from_json(raw).map_err(Into::into))
            .transpose()
    }
    /// One durable transaction preserves both fresh-profile proof and publication intent.
    pub fn queue_initial_authorization(&mut self, event: &Event) -> Result<()> {
        event.verify()?;
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT INTO preferences VALUES ('initial-owner-authorization', ?1)",
            [event.as_json()],
        )?;
        tx.execute(
            "INSERT INTO outbox VALUES (?1, ?2)",
            params![event.id.to_hex(), event.as_json()],
        )?;
        tx.commit()?;
        self.outbox_wake.notify_waiters();
        Ok(())
    }
    pub fn queue_event(&self, event: &Event) -> Result<()> {
        event.verify()?;
        self.db.execute(
            "INSERT OR REPLACE INTO outbox VALUES (?1,?2)",
            params![event.id.to_hex(), event.as_json()],
        )?;
        self.outbox_wake.notify_waiters();
        Ok(())
    }
    pub(crate) fn outbox_wake(&self) -> Arc<tokio::sync::Notify> {
        self.outbox_wake.clone()
    }
    pub fn pending(&self) -> Result<Vec<Event>> {
        let mut stmt = self.db.prepare_cached("SELECT raw FROM outbox LIMIT 100")?;
        let raws = stmt.query_map([], |r| r.get::<_, String>(0))?;
        raws.map(|r| Ok(Event::from_json(r?)?)).collect()
    }
    pub fn acknowledge(&self, event_id: &str) -> Result<()> {
        self.db
            .prepare_cached("DELETE FROM outbox WHERE event_id=?1")?
            .execute([event_id])?;
        Ok(())
    }
    pub fn relevance(&self, coordinate: &str, event_id: &str, decision: &Relevance) -> Result<()> {
        self.db.execute(
            "INSERT OR REPLACE INTO relevance VALUES (?1,?2,?3)",
            params![coordinate, event_id, serde_json::to_string(decision)?],
        )?;
        Ok(())
    }
    /// A platform response is one batch. A write failure must not persist only
    /// the first few decisions and hide some listings after an interrupted run.
    pub fn relevance_batch(&mut self, decisions: &[(String, String, Relevance)]) -> Result<()> {
        let tx = self.db.transaction()?;
        for (coordinate, event_id, decision) in decisions {
            tx.execute(
                "INSERT OR REPLACE INTO relevance VALUES (?1,?2,?3)",
                params![coordinate, event_id, serde_json::to_string(decision)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}
