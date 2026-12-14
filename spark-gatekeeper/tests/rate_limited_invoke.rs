//! Rate limiting at POST /invoke (MASTER §13).
//!
//! The door charges the caller before permissions, gates, hold queue or
//! forwarding. Proven here against the real route with a tool-bus spy:
//! two allowed calls forward (control), the third from the same caller is
//! refused 429 by name and reaches NEITHER the bus NOR the hold queue, a
//! second caller is unaffected, and the refusal lands in execution history.
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use spark_gatekeeper::{
    api::{AppState, LoadedPolicy},
    gates::rhythm::{InMemoryRateLimitStore, RhythmGate},
    hold_queue::HoldQueue,
    permissions::ToolCatalogue,
    rate_limit::{RateLimiter, RateLimitConfig, RateLimitRule},
    types::{Card, PolicySeed, ToolAllowlist},
    SparkGatekeeper,
};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::thread::JoinHandle;
use std::time::Duration;
use tower::ServiceExt;

const CARD: &str = include_str!("fixtures/dna_c1640d90_v4.json");
const SEED: &str = include_str!("fixtures/policy_seed_v4.json");
const ALLOWLIST: &str = include_str!("fixtures/tool_allowlist_v4.json");
const CATALOGUE: &str = include_str!("fixtures/tool_catalogue_v4.json");

struct BusSpy {
    addr: String,
    hits: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl BusSpy {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind spy");
        let addr = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (h, s) = (Arc::clone(&hits), Arc::clone(&stop));
        let thread = std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        h.fetch_add(1, Ordering::SeqCst);
                        let mut buf = [0u8; 8192];
                        let _ = sock.read(&mut buf);
                        let _ = sock.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        Self { addr, hits, stop, thread: Some(thread) }
    }
    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }
}

impl Drop for BusSpy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn acting_hash() -> String {
    serde_json::from_str::<Card>(CARD).unwrap().acting_hash
}

fn app_with(bus_url: String, invoke_max: u32) -> (axum::Router, Arc<SparkGatekeeper>) {
    let queue = Arc::new(HoldQueue::in_memory().unwrap());
    let store = Arc::new(InMemoryRateLimitStore::default());
    let gk = Arc::new(SparkGatekeeper::new(RhythmGate::new(store), queue));
    let mut doors = HashMap::new();
    doors.insert(
        "invoke".to_string(),
        RateLimitRule { max_requests: invoke_max, window_seconds: 60 },
    );
    let mut state = AppState::with_policy(
        Arc::clone(&gk),
        "localhost",
        "http://localhost:9100",
        LoadedPolicy {
            card: serde_json::from_str(CARD).unwrap(),
            policy_seed: serde_json::from_str(SEED).unwrap(),
            tool_allowlist: serde_json::from_str(ALLOWLIST).unwrap(),
            catalogue: ToolCatalogue::from_json(CATALOGUE).unwrap(),
        },
        bus_url,
    )
    .unwrap();
    state.rate_limiter = Arc::new(RateLimiter::new(RateLimitConfig {
        defaults: RateLimitRule { max_requests: 600, window_seconds: 60 },
        doors,
        max_keys: 10_000,
    }));
    (spark_gatekeeper::api::router(Arc::new(state)), gk)
}

async fn post(app: axum::Router, body: &str) -> (StatusCode, serde_json::Value) {
    let resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/invoke")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| serde_json::Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, json)
}

async fn get_history(app: axum::Router) -> serde_json::Value {
    let resp = app
        .oneshot(Request::builder().method("GET").uri("/execution-history").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

fn invoke_body(acting: &str) -> String {
    serde_json::json!({ "kind": "birth", "tool": "kb.search", "acting_hash": acting }).to_string()
}

#[tokio::test]
async fn invoke_door_refuses_the_excess_before_forwarding_or_holding() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(spy.addr.clone(), 2);
    let me = acting_hash();

    // Control: two calls pass the door, run the gates and forward.
    for i in 0..2 {
        let (status, v) = post(app.clone(), &invoke_body(&me)).await;
        assert_eq!(status, StatusCode::OK, "control {i}: {v}");
        assert_eq!(v["forwarded"], true, "{v}");
    }
    assert_eq!(spy.hits(), 2);

    // The third is refused by name — and reaches nothing.
    let (status, v) = post(app.clone(), &invoke_body(&me)).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["status"], "rate_limited");
    assert_eq!(v["reason_code"], "rate_limit_exceeded");
    assert_eq!(v["door"], "invoke");
    std::thread::sleep(Duration::from_millis(120));
    assert_eq!(spy.hits(), 2, "a rate refusal must not reach the tool bus");
    assert!(
        gk.hold_queue.pending(None).unwrap().is_empty(),
        "a rate refusal must not queue itself for approval"
    );

    // A second caller is in a different bucket: admitted to the gates (and
    // denied there for the wrong acting_hash), not refused at the door.
    let (status, v) = post(app.clone(), &invoke_body("another-caller-entirely")).await;
    assert_ne!(status, StatusCode::TOO_MANY_REQUESTS, "second caller hit the first caller's limit: {v}");
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");

    // The refusal is counted in the execution-history ledger.
    let page = get_history(app).await;
    let text = page.to_string();
    assert!(text.contains("rate_limit_exceeded"), "history must name the refusal: {text}");
    assert!(text.contains("\"refused\""), "history must record the refusal outcome: {text}");
}

#[tokio::test]
async fn invoke_door_is_configured_by_the_state_not_hardcoded() {
    // A generous configured limit admits what a limit of 2 refused.
    let spy = BusSpy::start();
    let (app, _gk) = app_with(spy.addr.clone(), 50);
    let me = acting_hash();
    for i in 0..3 {
        let (status, v) = post(app.clone(), &invoke_body(&me)).await;
        assert_eq!(status, StatusCode::OK, "control {i}: {v}");
    }
    assert_eq!(spy.hits(), 3);
}
