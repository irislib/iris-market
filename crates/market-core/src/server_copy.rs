//! An optional copy of a person's orders and messages on our file server, which only their twelve words open.
//! Nothing is kept there until somebody turns it on, and each device has a copy of its own. Signing in with the
//! words brings the records back by itself. The website does the same, see `web/src/messaging/server-copy.ts`,
//! where the format is described; `shared/server-copy.json` holds the shared examples.
use crate::{State, messaging::CopyRecord, private_files::OwnFiles};
use anyhow::{Context, Result, ensure};
use nostr::{
    Event, EventBuilder, Filter, Keys, Kind, Tag, Timestamp,
    nips::nip44::{self, Version},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::Notify;

const KIND: u16 = 30078;
/// A server may drop files nobody asked for in a while, so they go out again.
const REFRESH: u64 = 7 * 86_400;
/// How long a device trusts that nobody deleted its copy from another one.
const CHECK: u64 = 3600;
const LATER: u64 = 6 * 3600;
const RETRY: Duration = Duration::from_secs(300);
const SOON: Duration = Duration::from_secs(10);
const MAX_COPIES: usize = 32;
const LOST: &str = "No answer from the server.";

/// What the person sees about their copies.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ServerCopy {
    pub on: bool,
    pub saving: bool,
    pub saved_at: Option<u64>,
    /// The last try did not work. The next one comes by itself.
    pub failed: bool,
    /// Turned off, but its note is still there.
    pub leaving: bool,
    /// Earlier orders and messages are coming in from a copy.
    pub reading: bool,
    /// A copy brought this person's history here, and nobody has said yet whether this device goes on keeping one.
    pub offer: bool,
    /// Copies of the person's other devices.
    pub others: Vec<OtherCopy>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OtherCopy {
    pub entry: String,
    pub at: u64,
    pub removing: bool,
}

/// Lists the files of one copy: the address of each, and then the names of its blocks.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Index {
    v: u32,
    at: u64,
    files: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    off: bool,
}
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct File {
    digest: String,
    address: String,
    at: u64,
}
/// Kept with the private messages, because the addresses open the files.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Saved {
    on: bool,
    leaving: bool,
    read: bool,
    at: Option<u64>,
    /// When the note was signed. The next one has to be newer.
    signed: u64,
    files: BTreeMap<String, File>,
    /// Another device had a copy when somebody signed in here.
    offer: bool,
    /// Records came from a copy before this device had seen the list of the person's devices.
    pub(crate) came_first: bool,
}

pub(crate) struct Copier {
    key: Keys,
    entry: String,
    /// The words were made on this device, so there is nothing to bring back.
    made_here: bool,
    busy: Option<Busy>,
    failed: bool,
    look: bool,
    remove: BTreeSet<String>,
    others: Vec<(String, u64)>,
    wake: Arc<Notify>,
    pace: Duration,
    files: Arc<OwnFiles>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Busy {
    Saving,
    Reading,
}

impl State {
    fn saved_copy(&self) -> Saved {
        self.messaging
            .as_ref()
            .map(|m| m.saved_copy().clone())
            .unwrap_or_default()
    }
    pub(crate) fn server_copy_view(&self) -> Option<ServerCopy> {
        let copier = self.server_copy.as_ref()?;
        let saved = self.messaging.as_ref()?.saved_copy();
        Some(ServerCopy {
            on: saved.on,
            saving: copier.busy == Some(Busy::Saving)
                || saved.on && saved.at.is_none() && !copier.failed,
            saved_at: saved.at,
            failed: copier.failed,
            leaving: saved.leaving,
            reading: copier.busy == Some(Busy::Reading),
            offer: saved.offer && !saved.on,
            others: copier
                .others
                .iter()
                .map(|(entry, at)| OtherCopy {
                    entry: entry.clone(),
                    at: *at,
                    removing: copier.remove.contains(entry),
                })
                .collect(),
        })
    }
    fn copier(&mut self) -> Result<&mut Copier> {
        self.server_copy
            .as_mut()
            .context("This profile has no 12 words")
    }
    pub(crate) fn set_server_copy(&mut self, on: bool) -> Result<()> {
        self.copier()?.failed = false;
        let mut saved = self.saved_copy();
        if saved.on != on {
            saved.on = on;
            saved.leaving = !on;
            saved.offer = false;
            self.messaging
                .as_mut()
                .context("Private storage unavailable")?
                .save_copy(saved)
                .map_err(anyhow::Error::msg)?;
        }
        self.copier()?.wake.notify_one();
        Ok(())
    }
    pub(crate) fn decline_server_copy(&mut self) -> Result<()> {
        let mut saved = self.saved_copy();
        saved.offer = false;
        self.messaging
            .as_mut()
            .context("Private storage unavailable")?
            .save_copy(saved)
            .map_err(anyhow::Error::msg)
    }
    pub(crate) fn look_for_copies(&mut self) {
        if let Ok(copier) = self.copier() {
            copier.look = true;
            copier.wake.notify_one();
        }
    }
    pub(crate) fn remove_server_copy(&mut self, entry: String) -> Result<()> {
        let copier = self.copier()?;
        if copier.others.iter().any(|(other, _)| *other == entry) {
            copier.remove.insert(entry);
            copier.wake.notify_one();
        }
        Ok(())
    }
}

impl crate::Market {
    /// Gives an open profile the twelve words it was made from. They only live in memory here, and are what the
    /// optional copy is locked with.
    pub fn use_recovery_words(&self, words: &str) -> Result<()> {
        self.start_server_copy(words, SOON, None)
    }
    #[doc(hidden)]
    pub fn use_recovery_words_for_test(
        &self,
        words: &str,
        pace: Duration,
        files: String,
    ) -> Result<()> {
        self.start_server_copy(words, pace, Some(files))
    }
    fn start_server_copy(&self, words: &str, pace: Duration, files: Option<String>) -> Result<()> {
        let owner = Keys::parse(&crate::recovery::profile_secret(words)?)?;
        let mut state = self.state.lock().unwrap();
        ensure!(
            owner.public_key() == state.owner,
            "These words belong to another profile"
        );
        let device = state
            .messaging
            .as_ref()
            .context("Private storage unavailable")?
            .device_key()
            .to_hex();
        let wake = Arc::new(Notify::new());
        let key = crate::recovery::copy_keys(words)?;
        state.server_copy = Some(Copier {
            files: Arc::new(OwnFiles::new(owner, files)),
            key,
            entry: crate::recovery::copy_entry(words, &device)?,
            made_here: device == state.owner.to_hex(),
            busy: None,
            failed: false,
            look: false,
            remove: BTreeSet::new(),
            others: Vec::new(),
            wake: wake.clone(),
            pace,
        });
        state.revision += 1;
        let demo = state.demo;
        drop(state);
        if !demo && let Some(runtime) = self.runtime.lock().unwrap().as_ref() {
            runtime.spawn(run(self.state.clone(), wake, self.stopped.clone()));
        }
        Ok(())
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn is_hex(text: &str, length: usize) -> bool {
    text.len() == length
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The records of all kinds in one text per file. The same records always make the same text.
fn texts(entry: &str, records: Vec<CopyRecord>) -> BTreeMap<String, Vec<u8>> {
    let mut parts: BTreeMap<String, Vec<CopyRecord>> = BTreeMap::new();
    for record in records {
        // What should disappear is not put away anywhere else.
        if record.value.get("expires").is_some_and(|at| !at.is_null()) {
            continue;
        }
        parts.entry(record.id[..1].into()).or_default().push(record);
    }
    parts
        .into_iter()
        .map(|(part, mut records)| {
            records.sort_by(|a, b| a.id.cmp(&b.id));
            let records: Vec<_> = records
                .into_iter()
                .map(|record| json!([record.scope, record.value]))
                .collect();
            let text = json!({"v": 1, "from": entry, "records": records}).to_string();
            (part, text.into_bytes())
        })
        .collect()
}
fn read_text(bytes: &[u8]) -> Result<Vec<(String, Value)>> {
    #[derive(Deserialize)]
    struct Text {
        v: u32,
        records: Vec<Value>,
    }
    let text: Text = serde_json::from_slice(bytes)?;
    ensure!(text.v == 1, "This copy is from a newer version");
    Ok(text
        .records
        .into_iter()
        .filter_map(|record| serde_json::from_value(record).ok())
        .collect())
}
fn sign_index(key: &Keys, entry: &str, index: &Index, at: u64) -> Result<Event> {
    let content = nip44::encrypt(
        key.secret_key(),
        &key.public_key(),
        serde_json::to_string(index)?,
        Version::V2,
    )?;
    Ok(EventBuilder::new(Kind::Custom(KIND), content)
        .tags([Tag::identifier(entry)])
        .custom_created_at(Timestamp::from(at))
        .sign_with_keys(key)?)
}
fn read_index(key: &Keys, event: &Event) -> Option<Index> {
    let text = nip44::decrypt(key.secret_key(), &key.public_key(), &event.content).ok()?;
    let index: Index = serde_json::from_str(&text).ok()?;
    let valid = |address: &String| address.starts_with("nhash1") && address.len() <= 400;
    (index.v == 1 && index.files.len() <= 64 && index.files.iter().all(valid)).then_some(index)
}

type Notes = HashMap<String, (u64, Index)>;
/// One round of work, with what it needs from the profile.
struct Work {
    state: Arc<Mutex<State>>,
    stopped: Arc<AtomicBool>,
    relays: Vec<String>,
    key: Keys,
    entry: String,
    files: Arc<OwnFiles>,
}
impl Work {
    fn with<T>(&self, run: impl FnOnce(&mut State) -> T) -> Result<T> {
        ensure!(!self.stopped.load(Ordering::Acquire), "Closed");
        Ok(run(&mut self.state.lock().unwrap()))
    }
    fn saved(&self) -> Result<Saved> {
        self.with(|state| state.saved_copy())
    }
    /// The switch may have moved meanwhile: only what this round changed is written.
    fn keep(&self, change: impl FnOnce(&mut Saved)) -> Result<Saved> {
        self.with(|state| {
            let mut saved = state.saved_copy();
            let before = saved.clone();
            change(&mut saved);
            if saved != before {
                state
                    .messaging
                    .as_mut()
                    .context("Private storage unavailable")?
                    .save_copy(saved.clone())
                    .map_err(anyhow::Error::msg)?;
                state.revision += 1;
            }
            Ok(saved)
        })?
    }
    fn show(&self, busy: Option<Busy>) -> Result<()> {
        self.with(|state| {
            if let Ok(copier) = state.copier()
                && copier.busy != busy
            {
                copier.busy = busy;
                state.revision += 1;
            }
        })
    }
    /// The newest note of every device. Fails when hardly any server answered.
    async fn notes(&self, entry: Option<&str>) -> Result<Notes> {
        let mut filter = Filter::new()
            .author(self.key.public_key())
            .kind(Kind::Custom(KIND));
        if let Some(entry) = entry {
            filter = filter.identifier(entry);
        }
        let (events, answered, _) =
            crate::identity::fetch_owner_events(&self.relays, filter, false).await?;
        ensure!(answered * 2 > self.relays.len(), LOST);
        let mut notes = Notes::new();
        for event in events {
            let Some(name) = event.tags.identifier().filter(|name| is_hex(name, 32)) else {
                continue;
            };
            if event.pubkey != self.key.public_key() || event.verify().is_err() {
                continue;
            }
            let signed = event.created_at.as_secs();
            if notes.get(name).is_none_or(|(at, _)| signed > *at)
                && let Some(index) = read_index(&self.key, &event)
            {
                notes.insert(name.into(), (signed, index));
            }
        }
        Ok(notes)
    }
    async fn publish(&self, entry: &str, index: &Index, after: u64) -> Result<u64> {
        let signed = crate::listing::now().max(after + 1);
        let event = sign_index(&self.key, entry, index, signed)?;
        ensure!(
            crate::network::publish_isolated(self.relays.clone(), &event).await,
            LOST
        );
        Ok(signed)
    }
    /// Puts an empty note in place of the one that holds the keys of the files, so nothing opens them any more.
    /// The files themselves may stay online.
    async fn withdraw(&self, entry: &str, after: u64) -> Result<u64> {
        let Some((signed, index)) = self.notes(Some(entry)).await?.remove(entry) else {
            return Ok(after);
        };
        if index.off {
            return Ok(after.max(signed));
        }
        let gone = Index {
            v: 1,
            at: crate::listing::now(),
            files: Vec::new(),
            off: true,
        };
        self.publish(entry, &gone, after.max(signed)).await
    }
    async fn leave(&self) -> Result<()> {
        let signed = self.withdraw(&self.entry, self.saved()?.signed).await?;
        self.keep(|saved| {
            saved.files.clear();
            saved.at = None;
            saved.signed = signed;
            saved.leaving = false;
        })?;
        Ok(())
    }
    async fn remove(&self, entry: &str) -> Result<()> {
        self.withdraw(entry, 0).await?;
        self.with(|state| {
            if let Ok(copier) = state.copier() {
                copier.others.retain(|(other, _)| other != entry);
                state.revision += 1;
            }
        })
    }
    async fn look(&self) -> Result<()> {
        let mut others: Vec<_> = self
            .notes(None)
            .await?
            .into_iter()
            .filter(|(entry, (_, index))| *entry != self.entry && !index.off)
            .map(|(entry, (_, index))| (entry, index.at))
            .collect();
        others.sort_by_key(|(_, at)| std::cmp::Reverse(*at));
        // Turned off meanwhile, so there is nothing to go on with.
        if others.is_empty() {
            self.keep(|saved| saved.offer = false)?;
        }
        self.with(|state| {
            if let Ok(copier) = state.copier()
                && copier.others != others
            {
                copier.others = others;
                state.revision += 1;
            }
        })
    }
    async fn save(&self, checked: &mut u64) -> Result<()> {
        let records = self.with(|state| {
            state
                .messaging
                .as_ref()
                .map(|messaging| messaging.copy_records())
                .unwrap_or_default()
        })?;
        let (saved, at) = (self.saved()?, crate::listing::now());
        let texts: Vec<_> = texts(&self.entry, records)
            .into_iter()
            .map(|(part, bytes)| (part, digest(&bytes), bytes))
            .collect();
        let gone = saved
            .files
            .keys()
            .any(|part| !texts.iter().any(|(other, _, _)| other == part));
        let still = |part: &str, digest: &str| {
            saved
                .files
                .get(part)
                .filter(|file| file.digest == digest && at.saturating_sub(file.at) < REFRESH)
        };
        if saved.at.is_some()
            && !gone
            && at.saturating_sub(*checked) < CHECK
            && texts
                .iter()
                .all(|(part, digest, _)| still(part, digest).is_some())
        {
            return Ok(());
        }
        let mine = self.notes(Some(&self.entry)).await?.remove(&self.entry);
        *checked = at;
        if let Some((signed, index)) = &mine
            && index.off
            && *signed > saved.signed
        {
            // Turned off from another device.
            self.keep(|saved| {
                *saved = Saved {
                    read: saved.read,
                    signed: *signed,
                    came_first: saved.came_first,
                    ..Saved::default()
                }
            })?;
            return Ok(());
        }
        // Without its note on the servers, nobody knows whether the files are still there either.
        let known = mine.as_ref().is_some_and(|(_, index)| !index.off);
        let mut news = gone || !known;
        let mut files = BTreeMap::new();
        for (part, digest, bytes) in &texts {
            if known && let Some(file) = still(part, digest) {
                files.insert(part.clone(), file.clone());
                continue;
            }
            self.show(Some(Busy::Saving))?;
            let address = self.files.lock(bytes).await?;
            news = true;
            files.insert(
                part.clone(),
                File {
                    digest: digest.clone(),
                    address,
                    at,
                },
            );
        }
        // It may have been turned off while the files went out.
        if !news || !self.saved()?.on {
            return Ok(());
        }
        let index = Index {
            v: 1,
            at,
            files: files.values().map(|file| file.address.clone()).collect(),
            off: false,
        };
        let after = saved.signed.max(mine.map_or(0, |(signed, _)| signed));
        let signed = self.publish(&self.entry, &index, after).await?;
        self.keep(|saved| {
            saved.files = files;
            saved.at = Some(at);
            saved.signed = signed;
        })?;
        Ok(())
    }
    async fn read(&self) -> Result<()> {
        self.show(Some(Busy::Reading))?;
        let mut copies: Vec<_> = self
            .notes(None)
            .await?
            .into_iter()
            .filter(|(entry, _)| *entry != self.entry)
            .map(|(_, note)| note)
            .collect();
        copies.sort_by_key(|(_, index)| std::cmp::Reverse(index.at));
        let kept = copies.iter().any(|(_, index)| !index.off);
        let (mut found, mut missing) = (BTreeMap::<String, Vec<Value>>::new(), false);
        for (_, index) in copies.iter().take(MAX_COPIES) {
            for file in &index.files {
                match self.files.open(file).await {
                    Ok(Some(bytes)) => {
                        // One that is damaged stays that way.
                        for (scope, value) in read_text(&bytes).unwrap_or_default() {
                            found.entry(scope).or_default().push(value);
                        }
                    }
                    Ok(None) => {}
                    Err(_) => missing = true,
                }
            }
        }
        self.with(|state| {
            let messaging = state
                .messaging
                .as_mut()
                .context("Private storage unavailable")?;
            if !found.is_empty() && messaging.take_copy(found).map_err(anyhow::Error::msg)? > 0 {
                state.revision += 1;
            }
            anyhow::Ok(())
        })??;
        ensure!(!missing, LOST);
        self.keep(|saved| {
            saved.read = true;
            saved.offer = kept && !saved.on;
        })?;
        Ok(())
    }
}

async fn run(state: Arc<Mutex<State>>, wake: Arc<Notify>, stopped: Arc<AtomicBool>) {
    let (mut seen, mut looked, mut checked) = (None, 0, 0);
    loop {
        let (work, saved, made_here, look, remove, pace, written) = {
            let mut state_now = state.lock().unwrap();
            let (saved, relays, written) = (
                state_now.saved_copy(),
                state_now.settings.relays.clone(),
                state_now.messaging.as_ref().and_then(|m| m.written()),
            );
            let Some(copier) = state_now.server_copy.as_mut() else {
                return;
            };
            // Other words belong to another task.
            if stopped.load(Ordering::Acquire) || !Arc::ptr_eq(&copier.wake, &wake) {
                return;
            }
            let work = Work {
                state: state.clone(),
                stopped: stopped.clone(),
                relays,
                key: copier.key.clone(),
                entry: copier.entry.clone(),
                files: copier.files.clone(),
            };
            (
                work,
                saved,
                copier.made_here,
                std::mem::take(&mut copier.look),
                copier.remove.clone(),
                copier.pace,
                written,
            )
        };
        let now = crate::listing::now();
        // What another device kept may be out of reach for a while. This device's own copy doesn't wait for it.
        let missed = !made_here && !saved.read && work.read().await.is_err();
        let mut result = Ok(());
        if saved.leaving {
            result = work.leave().await;
        }
        if result.is_ok()
            && saved.on
            && (seen != Some(written) || now.saturating_sub(looked) >= LATER)
        {
            result = work.save(&mut checked).await;
            if result.is_ok() {
                (seen, looked) = (Some(written), now);
            }
        }
        for entry in remove {
            let failed = work.remove(&entry).await.is_err();
            let done = work.with(|state| {
                if let Ok(copier) = state.copier() {
                    copier.remove.remove(&entry);
                }
                if failed {
                    state.error = Some(
                        "The copy could not be turned off. Check your connection and try again."
                            .into(),
                    );
                }
                state.revision += 1;
            });
            if done.is_err() {
                return;
            }
        }
        if look {
            // The list is not needed to turn the copy on or off.
            let _ = work.look().await;
        }
        let failed = result.is_err();
        let settled = work.with(|state| {
            let Ok(copier) = state.copier() else { return };
            if copier.busy.is_some() || copier.failed != failed {
                copier.busy = None;
                copier.failed = failed;
                state.revision += 1;
            }
        });
        if settled.is_err() {
            return;
        }
        let on = work.saved().is_ok_and(|saved| saved.on);
        let wait = if failed || missed {
            Some(RETRY.min(pace * 10))
        } else {
            on.then_some(pace)
        };
        match wait {
            Some(wait) => {
                let _ = tokio::time::timeout(wait, wake.notified()).await;
            }
            None => wake.notified().await,
        }
    }
}

#[cfg(test)]
mod tests;
