//! A small message server on this machine. Tests never use a public one.
use futures_util::{SinkExt, StreamExt};
use nostr::{Event, Filter, JsonUtil};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::{
    net::{TcpListener, TcpStream},
    runtime::Runtime,
    sync::broadcast,
};
use tokio_tungstenite::{WebSocketStream, accept_async, tungstenite::Message};

#[derive(Default)]
struct Log {
    events: Vec<Event>,
    /// Everything anyone sent, as the server sees it.
    frames: Vec<String>,
}

pub struct Relay {
    pub url: String,
    log: Arc<Mutex<Log>>,
    runtime: Option<Runtime>,
}
impl Relay {
    pub fn start() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let listener = runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let log = Arc::new(Mutex::new(Log::default()));
        let (news, _) = broadcast::channel(4096);
        let shared = log.clone();
        runtime.spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, shared.clone(), news.clone()));
            }
        });
        Self {
            url,
            log,
            runtime: Some(runtime),
        }
    }
    pub fn saw(&self, text: &str) -> bool {
        let log = self.log.lock().unwrap();
        log.frames.iter().any(|frame| frame.contains(text))
    }
}
impl Drop for Relay {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

async fn reply(socket: &mut WebSocketStream<TcpStream>, value: Value) -> bool {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .is_ok()
}

fn matches(filters: &[Filter], event: &Event) -> bool {
    filters
        .iter()
        .any(|f| f.match_event(event, Default::default()))
}

async fn serve(stream: TcpStream, log: Arc<Mutex<Log>>, news: broadcast::Sender<Event>) {
    let Ok(mut socket) = accept_async(stream).await else {
        return;
    };
    let mut updates = news.subscribe();
    let mut subscriptions: HashMap<String, Vec<Filter>> = HashMap::new();
    loop {
        tokio::select! {
            incoming = socket.next() => {
                let text = match incoming {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                    Some(Ok(_)) => continue,
                };
                log.lock().unwrap().frames.push(text.to_string());
                let frame: Value = serde_json::from_str(&text).unwrap();
                match frame[0].as_str() {
                    Some("REQ") => {
                        let id = frame[1].as_str().unwrap().to_owned();
                        let filters: Vec<Filter> = frame.as_array().unwrap()[2..]
                            .iter()
                            .map(|f| serde_json::from_value(f.clone()).unwrap())
                            .collect();
                        let stored = log.lock().unwrap().events.clone();
                        for event in stored.iter().filter(|e| matches(&filters, e)) {
                            reply(&mut socket, json!(["EVENT", id, event])).await;
                        }
                        reply(&mut socket, json!(["EOSE", id])).await;
                        subscriptions.insert(id, filters);
                    }
                    Some("EVENT") => {
                        let event = Event::from_json(frame[1].to_string()).unwrap();
                        event.verify().unwrap();
                        {
                            let mut log = log.lock().unwrap();
                            if !log.events.iter().any(|e| e.id == event.id) {
                                log.events.push(event.clone());
                            }
                        }
                        reply(&mut socket, json!(["OK", event.id.to_hex(), true, ""])).await;
                        let _ = news.send(event);
                    }
                    Some("CLOSE") => {
                        subscriptions.remove(frame[1].as_str().unwrap());
                    }
                    _ => {}
                }
            }
            Ok(event) = updates.recv() => {
                for (id, filters) in &subscriptions {
                    if matches(filters, &event)
                        && !reply(&mut socket, json!(["EVENT", id, event])).await
                    {
                        return;
                    }
                }
            }
        }
    }
}
