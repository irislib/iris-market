use super::*;

#[derive(Deserialize)]
struct Example {
    device: String,
    note: Event,
    blocks: HashMap<String, String>,
}
#[derive(Deserialize)]
struct Shared {
    words: String,
    records: Vec<(String, Value)>,
    web: Example,
    app: Example,
}
fn shared() -> Shared {
    serde_json::from_str(include_str!("../../../../shared/server-copy.json")).unwrap()
}
type Blocks = Arc<Mutex<BTreeMap<String, Vec<u8>>>>;
/// A file server on this computer.
async fn serve(blocks: Blocks) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (mut data, mut buffer) = (Vec::new(), [0; 16384]);
            let (head, text) = loop {
                let count = stream.read(&mut buffer).await.unwrap();
                data.extend_from_slice(&buffer[..count]);
                if let Some(end) = data.windows(4).position(|part| part == b"\r\n\r\n") {
                    break (end + 4, String::from_utf8(data[..end].to_vec()).unwrap());
                }
            };
            let header = |name: &str| {
                text.lines().find_map(|line| {
                    let (key, value) = line.split_once(": ")?;
                    key.eq_ignore_ascii_case(name).then(|| value.to_owned())
                })
            };
            let (method, path) = text.split_once(' ').unwrap();
            let (status, body) = match method {
                "PUT" => {
                    let length: usize = header("content-length").unwrap().parse().unwrap();
                    while data.len() < head + length {
                        let count = stream.read(&mut buffer).await.unwrap();
                        data.extend_from_slice(&buffer[..count]);
                    }
                    let name = header("x-sha-256").unwrap();
                    blocks.lock().unwrap().insert(name, data[head..].to_vec());
                    ("201 Created", Vec::new())
                }
                _ => match blocks.lock().unwrap().get(&path[1..65]) {
                    Some(body) => ("200 OK", body.clone()),
                    None => ("404 Not Found", Vec::new()),
                },
            };
            let length = body.len();
            let mut answer = format!(
                "HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n"
            )
            .into_bytes();
            answer.extend(body);
            stream.write_all(&answer).await.unwrap();
        }
    });
    address
}
fn records(rows: &[(String, Value)]) -> Vec<CopyRecord> {
    rows.iter()
        .map(|(scope, value)| CopyRecord {
            id: digest(scope.as_bytes()),
            scope: if scope == "orders" {
                "orders"
            } else {
                "messages"
            },
            value: value.clone(),
        })
        .collect()
}

#[tokio::test]
async fn copies_of_the_website_and_the_apps_open_on_either_side() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let shared = shared();
    let key = crate::recovery::copy_keys(&shared.words).unwrap();
    for example in [shared.web, shared.app] {
        example.note.verify().unwrap();
        assert_eq!(example.note.pubkey, key.public_key());
        assert_eq!(
            example.note.tags.identifier().unwrap(),
            crate::recovery::copy_entry(&shared.words, &example.device).unwrap()
        );
        let index = read_index(&key, &example.note).unwrap();
        let blocks: BTreeMap<_, _> = example
            .blocks
            .into_iter()
            .map(|(name, data)| (name, STANDARD.decode(data).unwrap()))
            .collect();
        let files = OwnFiles::new(
            Keys::generate(),
            Some(serve(Arc::new(Mutex::new(blocks))).await),
        );
        let mut found = Vec::new();
        for file in &index.files {
            found.extend(read_text(&files.open(file).await.unwrap().unwrap()).unwrap());
        }
        found.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(found, shared.records);
    }
}

#[tokio::test]
async fn a_damaged_or_missing_file_is_given_up_and_one_out_of_reach_is_not() {
    let blocks = Blocks::default();
    let files = OwnFiles::new(Keys::generate(), Some(serve(blocks.clone()).await));
    let address = files.lock(b"an order").await.unwrap();
    assert_eq!(files.open(&address).await.unwrap().unwrap(), b"an order");
    blocks
        .lock()
        .unwrap()
        .values_mut()
        .for_each(|data| data[0] ^= 1);
    assert_eq!(files.open(&address).await.unwrap(), None, "damaged");
    blocks.lock().unwrap().clear();
    assert_eq!(files.open(&address).await.unwrap(), None, "gone");
    let away = OwnFiles::new(Keys::generate(), Some("http://127.0.0.1:1".into()));
    assert!(away.open(&address).await.is_err(), "it may come later");
}

#[test]
fn what_should_disappear_is_left_out_and_order_does_not_matter() {
    let mut rows = vec![
        ("orders".to_owned(), json!({"note": "a"})),
        ("messages".to_owned(), json!({"text": "b", "expires": null})),
    ];
    let one = texts("me", records(&rows));
    rows.reverse();
    assert_eq!(texts("me", records(&rows)), one);
    assert_eq!(
        one.values()
            .map(|text| read_text(text).unwrap().len())
            .sum::<usize>(),
        2
    );
    rows[0].1 = json!({"text": "b", "expires": 5});
    assert_eq!(texts("me", records(&rows)).len(), 1);
    assert_ne!(texts("you", records(&rows)), texts("me", records(&rows)));
}

/// Makes the app's half of `shared/server-copy.json`.
#[tokio::test]
#[ignore = "writes the shared examples"]
async fn write_the_shared_example() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let (shared, device, blocks) = (shared(), "44".repeat(32), Blocks::default());
    let key = crate::recovery::copy_keys(&shared.words).unwrap();
    let files = OwnFiles::new(Keys::generate(), Some(serve(blocks.clone()).await));
    let entry = crate::recovery::copy_entry(&shared.words, &device).unwrap();
    let mut index = Index {
        v: 1,
        at: 1_790_000_000,
        ..Index::default()
    };
    for text in texts(&entry, records(&shared.records)).values() {
        index.files.push(files.lock(text).await.unwrap());
    }
    let blocks: BTreeMap<_, _> = blocks
        .lock()
        .unwrap()
        .iter()
        .map(|(name, data)| (name.clone(), STANDARD.encode(data)))
        .collect();
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../shared/server-copy.json");
    let mut all: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    all["app"] = json!({
        "device": device,
        "note": sign_index(&key, &entry, &index, 1_790_000_000).unwrap(),
        "blocks": blocks,
    });
    std::fs::write(path, serde_json::to_string_pretty(&all).unwrap() + "\n").unwrap();
}
