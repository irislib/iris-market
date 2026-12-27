//! Photos and files in private messages. Each is locked on this device, and only the message holds its key.
use anyhow::{Context, Result, ensure};
use async_trait::async_trait;
use base64::Engine;
use hashtree_core::{
    Cid, Hash, HashTree, HashTreeConfig, NHashData, Store, StoreError, nhash_decode,
    nhash_encode_full,
};
use nostr::{EventBuilder, JsonUtil, Keys, Kind, Tag};
use serde::{Deserialize, Serialize};

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use unicode_normalization::UnicodeNormalization;

static HTTP_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("private files http client")
});

static KEPT_SIZES: LazyLock<Mutex<HashMap<PathBuf, u64>>> = LazyLock::new(Default::default);

const MAX_BYTES: usize = 16 * 1024 * 1024;
/// Locked copies kept for reading without a connection. The oldest make room.
const MAX_KEPT: u64 = 100 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PrivateFile {
    /// Where it is and the key that opens it.
    pub nhash: String,
    pub name: String,
    pub image: bool,
}

/// The words of a message, and the files in it. Iris Chat and the web app write them the same way.
pub fn split(message: &str) -> (String, Vec<PrivateFile>) {
    let (mut words, mut files, mut rest) = (String::new(), Vec::new(), message);
    while let Some(at) = rest.find("nhash1") {
        let end = rest[at..]
            .find(char::is_whitespace)
            .map_or(rest.len(), |length| at + length);
        let Some(file) = parse(&rest[at..end]) else {
            words.push_str(&rest[..at + 6]);
            rest = &rest[at + 6..];
            continue;
        };
        let before = &rest[..at];
        words.push_str(
            ["htree://", "nhash://"]
                .iter()
                .find_map(|scheme| before.strip_suffix(scheme))
                .unwrap_or(before),
        );
        if files.len() < 20 {
            files.push(file);
        }
        rest = &rest[end..];
    }
    if files.is_empty() {
        return (message.to_owned(), files);
    }
    words.push_str(rest);
    let mut lines: Vec<&str> = Vec::new();
    for line in words
        .split('\n')
        .map(|line| line.trim_end_matches([' ', '\t']))
    {
        // Where the files were, no gap stays behind.
        if !(line.is_empty() && lines.last() == Some(&"")) {
            lines.push(line);
        }
    }
    (lines.join("\n").trim().to_owned(), files)
}
fn parse(link: &str) -> Option<PrivateFile> {
    let (nhash, encoded) = link.split_once('/')?;
    ensure_locked(nhash).ok()?;
    let name = readable(encoded);
    if encoded.is_empty() || encoded.len() > 600 {
        return None;
    }
    let extension = name.rsplit_once('.').map(|(_, end)| end.to_lowercase());
    let image = extension
        .is_some_and(|end| matches!(end.as_str(), "jpg" | "jpeg" | "png" | "webp" | "gif"));
    Some(PrivateFile {
        nhash: nhash.to_owned(),
        name,
        image,
    })
}
fn ensure_locked(nhash: &str) -> Result<Cid> {
    let NHashData { hash, decrypt_key } = nhash_decode(nhash)?;
    ensure!(decrypt_key.is_some(), "This file is not locked.");
    Ok(Cid {
        hash,
        key: decrypt_key,
    })
}
fn readable(encoded: &str) -> String {
    let mut bytes = Vec::with_capacity(encoded.len());
    let raw = encoded.as_bytes();
    let mut at = 0;
    while at < raw.len() {
        let hex = (raw[at] == b'%')
            .then(|| encoded.get(at + 1..at + 3))
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        bytes.push(hex.unwrap_or(raw[at]));
        at += if hex.is_some() { 3 } else { 1 };
    }
    let name = String::from_utf8(bytes).unwrap_or_else(|_| encoded.to_owned());
    // Direction marks could make one file type look like another.
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{ad}' | '\u{61c}' | '\u{feff}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}')
    };
    let name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .nfc()
        .filter(|c| !hidden(*c))
        .collect();
    let name: String = name.trim().chars().take(120).collect();
    if name.is_empty() { "File".into() } else { name }
}

/// One line for a list of chats, when a message has no words of its own.
pub fn in_words(files: &[PrivateFile]) -> String {
    let photos = files.iter().all(|file| file.image);
    match (files.len(), photos) {
        (0, _) => String::new(),
        (1, true) => "Photo".into(),
        (1, false) => "File".into(),
        (count, true) => format!("{count} photos"),
        (count, false) => format!("{count} files"),
    }
}

struct Files {
    upload: String,
    media: String,
    /// Where locked copies stay, for files worth opening offline.
    kept: Option<PathBuf>,
    /// Signs what is sent, so a server can keep files of people it knows. Without it the server doesn't learn who sends them.
    sender: Option<Keys>,
    /// What one file may still load.
    left: AtomicUsize,
}
impl Files {
    fn new(kept: &Path) -> Result<Self> {
        let (upload, media) = server();
        Self::at(upload, media, Some(kept.to_owned()))
    }
    fn at(upload: String, media: String, kept: Option<PathBuf>) -> Result<Self> {
        Ok(Self {
            upload,
            media,
            kept,
            sender: None,
            left: AtomicUsize::new(MAX_BYTES + 1024 * 1024),
        })
    }
    fn build_send_request(&self, hash: &Hash, data: Vec<u8>) -> Result<reqwest::Request> {
        let name = hashtree_core::to_hex(hash);
        let expiry = (crate::listing::now() + 300).to_string();
        // Else a key used only for this block: the server learns neither who sends a photo nor who it is for.
        let sender = self.sender.clone().unwrap_or_else(Keys::generate);
        let approval = EventBuilder::new(Kind::Custom(24242), format!("upload {name}"))
            .tags([
                Tag::parse(["t", "upload"])?,
                Tag::parse(["x", &name])?,
                Tag::parse(["expiration", &expiry])?,
            ])
            .sign_with_keys(&sender)?;
        let approval = base64::engine::general_purpose::STANDARD.encode(approval.as_json());
        Ok(HTTP_CLIENT
            .put(format!("{}/upload", self.upload))
            .timeout(Duration::from_secs(60))
            .header(reqwest::header::AUTHORIZATION, format!("Nostr {approval}"))
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .header("X-SHA-256", &name)
            .body(data)
            .build()?)
    }
    async fn send_request(&self, request: reqwest::Request) -> Result<()> {
        HTTP_CLIENT.execute(request).await?.error_for_status()?;
        Ok(())
    }
    async fn load(&self, hash: &Hash) -> Result<Option<Vec<u8>>> {
        let name = hashtree_core::to_hex(hash);
        let path = self.kept.as_ref().map(|kept| kept.join(&name));
        if let Some(path) = path {
            let expected = *hash;
            let cached = tokio::task::spawn_blocking(move || match std::fs::read(&path) {
                Ok(data) => {
                    if hashtree_core::sha256(&data) == expected {
                        Some(data)
                    } else {
                        let _ = std::fs::remove_file(&path);
                        None
                    }
                }
                Err(_) => None,
            })
            .await
            .ok()
            .flatten();
            if let Some(data) = cached {
                return Ok(Some(data));
            }
        }
        let mut response = HTTP_CLIENT
            .get(format!("{}/{name}.bin", self.media))
            .timeout(Duration::from_secs(45))
            .send()
            .await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        response = response.error_for_status()?;
        let cap = response
            .content_length()
            .and_then(|len| usize::try_from(len).ok())
            .map(|len| {
                len.min(self.left.load(Ordering::Relaxed))
                    .min(4 * 1024 * 1024)
            })
            .unwrap_or(0);
        let mut data = Vec::with_capacity(cap);
        while let Some(chunk) = response.chunk().await? {
            let before = self.left.fetch_sub(chunk.len(), Ordering::Relaxed);
            if before < chunk.len() {
                self.left.store(0, Ordering::Relaxed);
                anyhow::bail!("This file is too large.");
            }
            data.extend_from_slice(&chunk);
        }
        ensure!(hashtree_core::sha256(&data) == *hash, "{DAMAGED}");
        if let Some(folder) = self.kept.clone() {
            data = tokio::task::spawn_blocking(move || {
                let _ = keep_sync(&folder, &name, &data);
                data
            })
            .await
            .context("Failed to cache private file")?;
        }
        Ok(Some(data))
    }
    /// Keeping a copy is a convenience: a full disk never stops a photo.
    async fn keep_request(&self, name: String, request: reqwest::Request) {
        let Some(folder) = self.kept.clone() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            let Some(data) = request.body().and_then(|body| body.as_bytes()) else {
                return;
            };
            let _ = keep_sync(&folder, &name, data);
        })
        .await;
    }
}
fn keep_sync(folder: &Path, name: &str, data: &[u8]) -> Result<()> {
    crate::store::protect_dir(folder)?;
    let part = folder.join(format!("{name}.part"));
    std::fs::write(&part, data)?;
    std::fs::rename(&part, folder.join(name))?;
    let added = data.len() as u64;
    let should_evict = {
        let mut sizes = KEPT_SIZES.lock().unwrap();
        if let Some(total) = sizes.get_mut(folder) {
            *total = total.saturating_add(added);
            *total > MAX_KEPT
        } else {
            true
        }
    };
    if should_evict {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(folder)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            files.push((meta.modified()?, meta.len(), entry.path()));
        }
        files.sort();
        let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
        for (_, size, path) in files {
            if total <= MAX_KEPT {
                break;
            }
            if std::fs::remove_file(path).is_ok() {
                total = total.saturating_sub(size);
            }
        }
        let mut sizes = KEPT_SIZES.lock().unwrap();
        if sizes.len() >= 64 {
            sizes.clear();
        }
        sizes.insert(folder.to_path_buf(), total);
    }
    Ok(())
}
fn failed(error: anyhow::Error) -> StoreError {
    StoreError::Other(error.to_string())
}
#[async_trait]
impl Store for Files {
    async fn put(&self, hash: Hash, data: Vec<u8>) -> Result<bool, StoreError> {
        let request = self.build_send_request(&hash, data).map_err(failed)?;
        let kept = self.kept.is_some().then(|| request.try_clone()).flatten();
        self.send_request(request).await.map_err(failed)?;
        if let Some(kept) = kept {
            self.keep_request(hashtree_core::to_hex(&hash), kept).await;
        }
        Ok(true)
    }
    async fn get(&self, hash: &Hash) -> Result<Option<Vec<u8>>, StoreError> {
        self.load(hash).await.map_err(failed)
    }
    async fn has(&self, _: &Hash) -> Result<bool, StoreError> {
        Ok(false)
    }
    async fn delete(&self, _: &Hash) -> Result<bool, StoreError> {
        Ok(false)
    }
}

const DAMAGED: &str = "This file is damaged.";
/// The demo on this computer, which a development build may use in place of the real servers.
pub(crate) fn demo_server() -> Option<String> {
    let address = cfg!(debug_assertions)
        .then(|| std::env::var("MARKET_TEST_FILE_SERVER").ok())
        .flatten()?;
    let url = url::Url::parse(&address).ok()?;
    (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")).then_some(address)
}
/// Where to load a listing photo from. The demo has its own.
pub(crate) fn demo_photo(url: &str) -> Option<String> {
    let path = url.strip_prefix("https://market.iris.to/photo/")?;
    let demo = url::Url::parse(&demo_server()?).ok()?;
    Some(demo.join(&format!("/photo/{path}")).ok()?.into())
}
/// Our own server takes locked files from everybody.
fn server() -> (String, String) {
    if let Some(demo) = demo_server() {
        return (demo.clone(), demo);
    }
    let first = crate::uploads::own_server();
    (first.upload.clone(), first.media.clone())
}

/// Locks and uploads a file. The address returned also opens it.
async fn lock(files: Files, bytes: &[u8]) -> Result<String> {
    let (cid, _) = HashTree::new(HashTreeConfig::new(Arc::new(files)))
        .put(bytes)
        .await?;
    Ok(nhash_encode_full(&NHashData {
        hash: cid.hash,
        decrypt_key: cid.key,
    })?)
}
/// The same for a photo in a public listing, whose key everybody gets with the listing.
pub(crate) async fn lock_public(upload: &str, bytes: &[u8]) -> Result<String> {
    lock(Files::at(upload.into(), String::new(), None)?, bytes).await
}
/// Files of a person's own copy of their orders and messages, sent with their own key.
pub(crate) struct OwnFiles {
    owner: Keys,
    upload: String,
    media: String,
}
impl OwnFiles {
    pub(crate) fn new(owner: Keys, at: Option<String>) -> Self {
        let (upload, media) = at.map_or_else(server, |at| (at.clone(), at));
        Self {
            owner,
            upload,
            media,
        }
    }
    /// The address returned also opens the file.
    pub(crate) async fn lock(&self, bytes: &[u8]) -> Result<String> {
        ensure!(bytes.len() <= MAX_BYTES, "This file is too large.");
        let mut files = Files::at(self.upload.clone(), String::new(), None)?;
        files.sender = Some(self.owner.clone());
        lock(files, bytes).await
    }
    /// Nothing when the file is gone or damaged; an error when it may come later.
    pub(crate) async fn open(&self, nhash: &str) -> Result<Option<Vec<u8>>> {
        let cid = ensure_locked(nhash)?;
        let files = Arc::new(Files::at(String::new(), self.media.clone(), None)?);
        match HashTree::new(HashTreeConfig::new(files))
            .get(&cid, Some(MAX_BYTES as u64))
            .await
        {
            Ok(bytes) => Ok(bytes),
            Err(hashtree_core::HashTreeError::Store(error)) if !error.contains(DAMAGED) => {
                anyhow::bail!(error)
            }
            Err(_) => Ok(None),
        }
    }
}
async fn send(files: Files, bytes: &[u8], number: u32) -> Result<String> {
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_BYTES,
        "This photo is too large to send."
    );
    let extension = match bytes {
        [0xff, 0xd8, 0xff, ..] => "jpg",
        [0x89, b'P', b'N', b'G', ..] => "png",
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => "webp",
        _ => anyhow::bail!("Choose a JPEG, PNG or WebP photo."),
    };
    let nhash = lock(files, bytes)
        .await
        .ok()
        .context("Could not send the photo. It is still here, so try again.")?;
    // The name says nothing about the person's own files.
    let name = if number > 1 {
        format!("photo-{number}")
    } else {
        "photo".into()
    };
    Ok(format!("{nhash}/{name}.{extension}"))
}
async fn open(files: Files, nhash: &str) -> Result<Vec<u8>> {
    let cid = ensure_locked(nhash)?;
    HashTree::new(HashTreeConfig::new(Arc::new(files)))
        .get(&cid, Some(MAX_BYTES as u64))
        .await?
        .context("This file is no longer available.")
}

impl crate::Market {
    fn private_files(&self) -> Result<(tokio::runtime::Handle, Files)> {
        ensure!(
            !self.state.lock().unwrap().demo,
            "Leave Preview to open or send photos."
        );
        let runtime = self.runtime.lock().unwrap();
        let handle = runtime.as_ref().context("App is closed")?.handle().clone();
        Ok((handle, Files::new(&self.private_files)?))
    }
    /// Locks and uploads a photo, and returns the line that goes into the message. Called off the UI thread.
    pub fn send_private_photo(&self, bytes: Vec<u8>, number: u32) -> Result<String> {
        let (runtime, files) = self.private_files()?;
        runtime.block_on(send(files, &bytes, number))
    }
    /// Loads and opens a file of a private message. Called off the UI thread.
    pub fn open_private_file(&self, nhash: &str) -> Result<Vec<u8>> {
        let (runtime, files) = self.private_files()?;
        runtime.block_on(open(files, nhash))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{collections::HashMap, sync::Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Deserialize)]
    struct Shared {
        text: String,
        files: Vec<SharedFile>,
        messages: Vec<SharedMessage>,
    }
    #[derive(Deserialize)]
    struct SharedFile {
        link: String,
        blocks: HashMap<String, String>,
    }
    #[derive(Deserialize)]
    struct SharedMessage {
        message: String,
        text: String,
        files: Vec<String>,
        line: String,
    }
    fn shared() -> Shared {
        serde_json::from_str(include_str!("../../../shared/private-files.json")).unwrap()
    }
    type Blobs = Arc<Mutex<HashMap<String, Vec<u8>>>>;
    /// A file server on this computer that keeps what it gets and remembers who asked.
    async fn serve(blobs: Blobs, senders: Arc<Mutex<Vec<String>>>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let (blobs, senders) = (blobs.clone(), senders.clone());
                tokio::spawn(async move {
                    let (mut data, mut buffer) = (Vec::new(), [0; 16384]);
                    let head = loop {
                        let count = stream.read(&mut buffer).await.unwrap();
                        data.extend_from_slice(&buffer[..count]);
                        if let Some(at) = data.windows(4).position(|part| part == b"\r\n\r\n") {
                            break at;
                        }
                        assert!(count > 0);
                    };
                    let text = String::from_utf8(data[..head].to_vec()).unwrap();
                    let header = |name: &str| {
                        text.lines()
                            .find_map(|line| {
                                line.to_lowercase()
                                    .starts_with(&format!("{name}:"))
                                    .then(|| line[name.len() + 1..].trim().to_owned())
                            })
                            .unwrap_or_default()
                    };
                    let answer = if text.starts_with("PUT /upload ") {
                        let length: usize = header("content-length").parse().unwrap();
                        while data.len() < head + 4 + length {
                            let count = stream.read(&mut buffer).await.unwrap();
                            data.extend_from_slice(&buffer[..count]);
                        }
                        let approval = base64::engine::general_purpose::STANDARD
                            .decode(header("authorization").strip_prefix("Nostr ").unwrap())
                            .unwrap();
                        let event = nostr::Event::from_json(approval).unwrap();
                        event.verify().unwrap();
                        senders.lock().unwrap().push(event.pubkey.to_hex());
                        let body = data[head + 4..].to_vec();
                        assert_eq!(format!("{:x}", Sha256::digest(&body)), header("x-sha-256"));
                        blobs.lock().unwrap().insert(header("x-sha-256"), body);
                        b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .to_vec()
                    } else {
                        let name = text[5..69].to_owned();
                        match blobs.lock().unwrap().get(&name) {
                            Some(body) => [
                                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes(),
                                body.clone(),
                            ]
                            .concat(),
                            None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                        }
                    };
                    stream.write_all(&answer).await.unwrap();
                });
            }
        });
        address
    }
    fn files(server: &str, kept: &Path) -> Files {
        let mut files = Files::new(kept).unwrap();
        (files.upload, files.media) = (server.into(), server.into());
        files
    }

    #[test]
    fn messages_split_like_on_the_web() {
        for SharedMessage {
            message,
            text,
            files,
            line,
        } in shared().messages
        {
            let (words, found) = split(&message);
            assert_eq!(words, text, "{message}");
            assert_eq!(
                found
                    .iter()
                    .map(|file| format!("{} {}", file.name, file.image))
                    .collect::<Vec<_>>(),
                files,
                "{message}"
            );
            assert_eq!(
                if words.is_empty() {
                    in_words(&found)
                } else {
                    words
                },
                line
            );
        }
    }

    #[tokio::test]
    async fn a_persons_own_copy_is_sent_with_their_own_key() {
        let senders = Arc::new(Mutex::new(Vec::new()));
        let server = serve(Blobs::default(), senders.clone()).await;
        let owner = Keys::generate();
        let files = OwnFiles::new(owner.clone(), Some(server));
        files.lock(b"an order").await.unwrap();
        assert_eq!(*senders.lock().unwrap(), [owner.public_key().to_hex()]);
    }

    #[tokio::test]
    async fn a_photo_leaves_locked_and_opens_on_the_other_device_even_without_a_connection() {
        let (blobs, senders) = (Blobs::default(), Arc::new(Mutex::new(Vec::new())));
        let server = serve(blobs.clone(), senders.clone()).await;
        let (mine, theirs) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let mut photo: Vec<u8> = (0..5_000_000u32).map(|v| (v * 31 % 251) as u8).collect();
        photo[..4].copy_from_slice(&[0xff, 0xd8, 0xff, 0xe0]);
        let link = send(files(&server, mine.path()), &photo, 1).await.unwrap();
        assert!(link.ends_with("/photo.jpg"));
        {
            let (blobs, senders) = (blobs.lock().unwrap(), senders.lock().unwrap());
            assert!(blobs.len() > 2, "a large photo goes in several blocks");
            assert!(
                blobs
                    .values()
                    .all(|data| !data.windows(64).any(|part| part == &photo[300..364]))
            );
            let mut unique = senders.clone();
            unique.sort();
            unique.dedup();
            assert_eq!(
                unique.len(),
                senders.len(),
                "blocks cannot be connected by their sender"
            );
        }
        let (_, found) = split(&link);
        let read = |dir: PathBuf| {
            let (server, nhash) = (server.clone(), found[0].nhash.clone());
            async move { open(files(&server, &dir), &nhash).await }
        };
        assert_eq!(read(theirs.path().join("a")).await.unwrap(), photo);
        blobs.lock().unwrap().clear();
        assert_eq!(
            read(theirs.path().join("a")).await.unwrap(),
            photo,
            "a kept copy opens later"
        );
        assert_eq!(
            read(mine.path().to_owned()).await.unwrap(),
            photo,
            "also for the sender"
        );
        assert!(read(theirs.path().join("b")).await.is_err());
        assert!(
            send(files(&server, mine.path()), b"<svg/>", 1)
                .await
                .is_err()
        );
        assert!(
            send(files("http://127.0.0.1:1", mine.path()), &photo, 1)
                .await
                .unwrap_err()
                .to_string()
                .contains("still here")
        );
    }

    #[tokio::test]
    async fn files_from_the_web_app_and_iris_chat_open_and_damaged_ones_do_not() {
        let blobs = Blobs::default();
        let server = serve(blobs.clone(), Default::default()).await;
        let shared = shared();
        for file in shared.files {
            for (name, data) in file.blocks {
                let data = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .unwrap();
                blobs.lock().unwrap().insert(name, data);
            }
            let kept = tempfile::tempdir().unwrap();
            let (_, found) = split(&file.link);
            let opened = open(files(&server, kept.path()), &found[0].nhash)
                .await
                .unwrap();
            assert_eq!(String::from_utf8(opened).unwrap(), shared.text);
            for data in blobs.lock().unwrap().values_mut() {
                data[0] ^= 1;
            }
            let fresh = tempfile::tempdir().unwrap();
            assert!(
                open(files(&server, fresh.path()), &found[0].nhash)
                    .await
                    .is_err()
            );
        }
    }
}
