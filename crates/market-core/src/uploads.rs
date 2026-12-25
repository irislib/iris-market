//! Explicit public listing uploads. Platforms re-encode photos to strip EXIF/GPS.
use anyhow::{Context, Result, ensure};
use base64::Engine;
use nostr::{Event, EventBuilder, JsonUtil, Kind, Tag};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{sync::LazyLock, time::Duration};

pub const MAX_BYTES: usize = 8 * 1024 * 1024;

// The approval goes nowhere else. When reading, a server may point to its storage.
static UPLOAD_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("upload http client")
});
static READ_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()
        .expect("upload verification http client")
});

/// Where files go, and where everybody then reads them. The first one only takes files from people it knows.
/// One with `blocks` takes locked photos from everybody, and Market opens them at `media`.
#[derive(Deserialize)]
pub(crate) struct Server {
    pub upload: String,
    pub media: String,
    blocks: Option<String>,
}
static SERVERS: LazyLock<Vec<Server>> = LazyLock::new(|| {
    let mut servers: Vec<Server> = serde_json::from_str(include_str!("../data/media-servers.json"))
        .expect("bundled media servers are valid");
    if let Some(demo) = crate::private_files::demo_server() {
        servers.retain(|server| server.blocks.is_some());
        for server in &mut servers {
            (server.upload, server.blocks) = (demo.clone(), Some(demo.clone()));
        }
    }
    servers
});
pub(crate) fn own_server() -> &'static Server {
    SERVERS.first().expect("one media server")
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUpload {
    pub url: String,
    pub nhash: String,
    pub file_link: String,
    pub name: String,
    pub mime: String,
    pub size: usize,
    pub is_image: bool,
}
pub fn describe(bytes: &[u8], name: &str, mime: &str) -> Result<MediaUpload> {
    Ok(describe_with_hash(bytes, name, mime)?.0)
}

fn describe_with_hash(
    bytes: &[u8],
    name: &str,
    mime: &str,
) -> Result<(MediaUpload, [u8; 32], String)> {
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_BYTES,
        "Choose a file between 1 byte and 8 MiB."
    );
    let (mime, extension, is_image) = match mime {
        "image/jpeg" => {
            ensure!(bytes.starts_with(&[0xff, 0xd8, 0xff]), "Invalid photo.");
            (mime, "jpg", true)
        }
        "image/png" => {
            ensure!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "Invalid photo.");
            (mime, "png", true)
        }
        "image/webp" => {
            ensure!(
                bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                "Invalid photo."
            );
            (mime, "webp", true)
        }
        "application/pdf" => (mime, "pdf", false),
        "text/plain" => (mime, "txt", false),
        "application/zip" => (mime, "zip", false),
        _ => ("application/octet-stream", "bin", false),
    };
    let hash: [u8; 32] = Sha256::digest(bytes).into();
    let hex: String = hash.iter().map(|v| format!("{v:02x}")).collect();
    let nhash = hashtree_core::nhash_encode(&hash)?;
    let name: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect();
    let name = if name.trim().is_empty() {
        format!("file.{extension}")
    } else {
        name.trim().to_owned()
    };
    let file_link = file_link(&nhash, &name)?;
    Ok((
        MediaUpload {
            url: format!("{}/{hex}.{extension}", SERVERS[0].media),
            nhash,
            file_link,
            name,
            mime: mime.into(),
            size: bytes.len(),
            is_image,
        },
        hash,
        hex,
    ))
}
fn file_link(nhash: &str, name: &str) -> Result<String> {
    let mut link = url::Url::parse(&format!("htree://{nhash}/"))?;
    link.path_segments_mut()
        .map_err(|_| anyhow::anyhow!("Invalid file link"))?
        .push(name);
    Ok(link.to_string())
}
/// Uploads to the first server that takes the file, and says where it can be read.
async fn upload(
    servers: &[Server],
    event: &Event,
    bytes: Vec<u8>,
    expected_hash: [u8; 32],
    hash_hex: &str,
    media: &mut MediaUpload,
) -> Result<()> {
    let expected_len = bytes.len();
    let authorization = format!(
        "Nostr {}",
        base64::engine::general_purpose::STANDARD.encode(event.as_json())
    );
    // Move the upload buffer into a single reqwest::Body-backed Request once so retries
    // across fallback servers clone its refcounted Bytes handle in O(1) without copying.
    let template = UPLOAD_CLIENT
        .put("https://upload.invalid/")
        .timeout(Duration::from_secs(60))
        .header(reqwest::header::AUTHORIZATION, &authorization)
        .header(reqwest::header::CONTENT_TYPE, &media.mime)
        .header("X-SHA-256", hash_hex)
        .body(bytes)
        .build()?;
    let raw = template
        .body()
        .and_then(|body| body.as_bytes())
        .context("Upload buffer must stay in memory")?;
    let mut problem = anyhow::anyhow!("No server takes files");
    for server in servers {
        // Market opens locked photos only, no other files.
        if server.blocks.is_some() && !media.is_image {
            continue;
        }
        let sent = if server.blocks.is_some() {
            let extension = media
                .url
                .rsplit_once('.')
                .context("Invalid file address")?
                .1;
            crate::private_files::lock_public(&server.upload, raw)
                .await
                .map(|nhash| (format!("{}/{nhash}.{extension}", server.media), Some(nhash)))
        } else {
            upload_to(
                &UPLOAD_CLIENT,
                server,
                &authorization,
                &template,
                expected_len,
                hash_hex,
                media,
            )
            .await
            .map(|url| (url, None))
        };
        match sent {
            Ok((url, nhash)) => match read_back(
                &READ_CLIENT,
                &crate::private_files::demo_photo(&url).unwrap_or(url.clone()),
                expected_len,
                &expected_hash,
            )
            .await
            {
                Ok(()) => {
                    media.url = url;
                    if let Some(nhash) = nhash {
                        media.file_link = file_link(&nhash, &media.name)?;
                        media.nhash = nhash;
                    }
                    return Ok(());
                }
                Err(reason) => problem = reason,
            },
            Err(reason) => problem = reason,
        }
    }
    Err(problem.context("Could not upload the file. Your draft is still here."))
}
async fn upload_to(
    http: &reqwest::Client,
    server: &Server,
    authorization: &str,
    template: &reqwest::Request,
    byte_len: usize,
    hash: &str,
    media: &MediaUpload,
) -> Result<String> {
    let endpoint = format!("{}/upload", server.upload);
    // Ask before sending a whole photo. Not every server can answer that.
    let answer = http
        .head(&endpoint)
        .timeout(Duration::from_secs(8))
        .header(reqwest::header::AUTHORIZATION, authorization)
        .header(reqwest::header::CONTENT_TYPE, &media.mime)
        .header("X-SHA-256", hash)
        .header("X-Content-Type", &media.mime)
        .header("X-Content-Length", byte_len)
        .send()
        .await?
        .status();
    ensure!(
        !answer.is_client_error() || matches!(answer.as_u16(), 404 | 405),
        "The server does not take this file"
    );
    let mut put = template
        .try_clone()
        .context("Upload buffer must be cloneable")?;
    *put.url_mut() = endpoint.parse()?;
    http.execute(put).await?.error_for_status()?;
    let (_, name) = media.url.rsplit_once('/').context("Invalid file address")?;
    Ok(format!("{}/{name}", server.media))
}
/// An answer alone does not prove that people can see the file.
async fn read_back(
    http: &reqwest::Client,
    url: &str,
    expected_len: usize,
    expected_hash: &[u8; 32],
) -> Result<()> {
    for wait in [250, 500] {
        if verify(http, url, expected_len, expected_hash).await.is_ok() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
    verify(http, url, expected_len, expected_hash).await
}
async fn verify(
    http: &reqwest::Client,
    url: &str,
    expected_len: usize,
    expected_hash: &[u8; 32],
) -> Result<()> {
    let mut response = http
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?;
    ensure!(
        response.content_length().unwrap_or(0) <= MAX_BYTES as u64,
        "Uploaded file is too large"
    );
    let mut digest = Sha256::new();
    let mut length = 0;
    while let Some(chunk) = response.chunk().await? {
        length += chunk.len();
        ensure!(length <= MAX_BYTES, "Uploaded file is too large");
        digest.update(&chunk);
    }
    ensure!(
        length == expected_len && digest.finalize().as_slice() == expected_hash.as_slice(),
        "Could not verify the uploaded file. Retry before publishing."
    );
    Ok(())
}
impl crate::Market {
    /// Called off the UI thread. No listing is published by uploading a selected file.
    pub fn upload_media(&self, bytes: Vec<u8>, name: String, mime: String) -> Result<String> {
        let (mut media, expected_hash, hash) = describe_with_hash(&bytes, &name, &mime)?;
        let owner = {
            let s = self.state.lock().unwrap();
            ensure!(!s.demo, "Leave Preview to upload a file.");
            s.owner
        };
        let expiry = (crate::listing::now() + 300).to_string();
        let draft = EventBuilder::new(Kind::Custom(24242), format!("upload {hash}"))
            .tags([
                Tag::parse(["t", "upload"])?,
                Tag::parse(["x", &hash])?,
                Tag::parse(["expiration", &expiry])?,
            ])
            .build(owner);
        let approval = self.sign_owner_event(draft)?;
        let runtime = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .context("App is closed")?
            .handle()
            .clone();
        runtime.block_on(upload(
            &SERVERS,
            &approval,
            bytes,
            expected_hash,
            &hash,
            &mut media,
        ))?;
        Ok(serde_json::to_string(&media)?)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_leaf_matches_hashtree_and_sanitizes_name() {
        let media = describe(b"hello", "/private/person/hello.txt", "text/plain").unwrap();
        assert_eq!(media.name, "hello.txt");
        assert!(media.url.starts_with("https://cdn.iris.to/2cf24dba"));
        let cid = hashtree_core::nhash_decode(&media.nhash).unwrap();
        assert_eq!(cid.hash, <[u8; 32]>::from(Sha256::digest(b"hello")));
        assert!(cid.decrypt_key.is_none());
        assert!(!media.file_link.contains("private"));
        assert!(!media.is_image);
        assert!(describe(b"bad", "a.jpg", "image/jpeg").is_err());
        assert!(describe(&[], "a", "text/plain").is_err());
    }

    /// Answers uploads the way real servers do, and remembers what it was asked.
    fn server(answer: u16) -> (Server, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            let mut stored = Vec::new();
            for stream in listener.incoming() {
                let mut stream = BufReader::new(stream.unwrap());
                let (mut first, mut length) = (String::new(), 0);
                stream.read_line(&mut first).unwrap();
                let method = first.split(' ').next().unwrap().to_owned();
                loop {
                    let mut line = String::new();
                    stream.read_line(&mut line).unwrap();
                    let line = line.trim().to_lowercase();
                    if let Some(value) = line.strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                    if line.is_empty() {
                        break;
                    }
                }
                let mut body = vec![0; length];
                stream.read_exact(&mut body).unwrap();
                log.lock().unwrap().push(method.clone());
                if method == "PUT" {
                    stored = body;
                }
                let (status, body) = match method.as_str() {
                    "GET" => (200, stored.as_slice()),
                    "PUT" if answer == 405 => (200, &b"{}"[..]),
                    _ => (answer, &b""[..]),
                };
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let stream = stream.get_mut();
                stream.write_all(head.as_bytes()).unwrap();
                stream.write_all(body).unwrap();
            }
        });
        let media = address.clone();
        let upload = address;
        let blocks = None;
        (
            Server {
                upload,
                media,
                blocks,
            },
            asked,
        )
    }
    #[tokio::test]
    async fn a_photo_goes_to_the_first_server_that_takes_it() {
        let photo = [0xff, 0xd8, 0xff, 1, 2, 3];
        let (mut media, digest, hex) = describe_with_hash(&photo, "a.jpg", "image/jpeg").unwrap();
        let event = EventBuilder::text_note("x")
            .sign_with_keys(&nostr::Keys::generate())
            .unwrap();
        let ((strangers, refused), (old, sent), (last, unused)) =
            (server(403), server(405), server(200));
        let expected = format!("{}/{}", old.media, media.url.rsplit_once('/').unwrap().1);
        let servers = [strangers, old, last];
        upload(&servers, &event, photo.to_vec(), digest, &hex, &mut media)
            .await
            .unwrap();
        assert_eq!(media.url, expected);
        // The one that takes files only from people it knows never got the photo.
        assert_eq!(*refused.lock().unwrap(), ["HEAD"]);
        assert_eq!(*sent.lock().unwrap(), ["HEAD", "PUT", "GET"]);
        assert!(unused.lock().unwrap().is_empty());
        let failed = upload(
            &servers[..1],
            &event,
            photo.to_vec(),
            digest,
            &hex,
            &mut media,
        )
        .await;
        assert!(failed.is_err());
    }
    #[tokio::test]
    async fn a_new_sellers_photo_is_locked_and_its_link_opens_it() {
        let photo = [0xff, 0xd8, 0xff, 1, 2, 3];
        let event = EventBuilder::text_note("x")
            .sign_with_keys(&nostr::Keys::generate())
            .unwrap();
        let (mut locked, sent) = server(200);
        locked.blocks = Some(locked.media.clone());
        let (mut media, digest, hex) =
            describe_with_hash(&photo, "my bike.jpg", "image/jpeg").unwrap();
        // The test server hands back the locked file, so reading the photo there fails.
        let servers = [locked];
        assert!(
            upload(&servers, &event, photo.to_vec(), digest, &hex, &mut media,)
                .await
                .is_err()
        );
        assert_eq!(sent.lock().unwrap()[..2], ["PUT", "GET"]);
        let nhash = crate::private_files::lock_public(&servers[0].upload, &photo)
            .await
            .unwrap();
        let cid = hashtree_core::nhash_decode(&nhash).unwrap();
        assert!(cid.decrypt_key.is_some());
        assert_eq!(
            file_link(&nhash, "my bike.jpg").unwrap(),
            format!("htree://{nhash}/my%20bike.jpg")
        );
        // Market opens photos only, so another file never goes there.
        let (mut guide, guide_digest, guide_hex) =
            describe_with_hash(b"guide", "guide.pdf", "application/pdf").unwrap();
        let before = sent.lock().unwrap().len();
        assert!(
            upload(
                &servers,
                &event,
                b"guide".to_vec(),
                guide_digest,
                &guide_hex,
                &mut guide,
            )
            .await
            .is_err()
        );
        assert_eq!(sent.lock().unwrap().len(), before);
    }
}
