/// Hostile and unauthorized requests at the tool-invocation surface.
///
/// The gate is only worth what it refuses. This suite drives the REAL `POST /invoke`
/// route with bodies a hostile client would send, and asserts the same three things
/// every time:
///
///   1. the answer is a refusal with a code that names the reason;
///   2. nothing was forwarded upstream (a local TCP spy counts and captures every
///      connection the handler would make);
///   3. nothing was written to the hold queue, so a refusal cannot become a pending
///      approval someone later clicks.
///
/// A refusal that still reached the tool bus, or still queued itself, would be a
/// refusal in the response body only.
///
/// WHAT THIS DOES NOT COVER, stated here so the file cannot imply more:
///   - downstream service behaviour: the spy answers 204 and checks nothing after the
///     forward, so "the bus did the right thing" is out of scope;
///   - network-level authorization: `/invoke` listens on loopback and is protected by
///     the host's network policy, which no in-process test can exercise;
///   - there is NO bearer "approval token" on `/invoke`. Authorization is the loaded
///     card policy plus the session. The nearest real controls are the acting_hash
///     binding, the session binding, and the hold-queue decision, and those are what
///     the token cases below actually drive;
///   - WebAuthn assertion replay (a replayed approval ceremony) is refused by the
///     authenticator's signature counter, which needs a real authenticator and is
///     covered by the TypeScript browser suite, not here.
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
    types::{Card, PolicySeed, ToolAllowlist},
    SparkGatekeeper,
};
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

// ── the upstream spy ────────────────────────────────────────────────────────

/// A TCP listener standing in for the MCP tool bus. It counts connections and keeps
/// the first request body, so "no forward" is a number rather than a hope.
struct BusSpy {
    addr: String,
    hits: Arc<AtomicUsize>,
    bodies: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl BusSpy {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind spy");
        let addr = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (h, b, s) = (Arc::clone(&hits), Arc::clone(&bodies), Arc::clone(&stop));
        let thread = std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        h.fetch_add(1, Ordering::SeqCst);
                        sock.set_read_timeout(Some(Duration::from_millis(200))).ok();
                        let mut buf = [0u8; 8192];
                        if let Ok(n) = sock.read(&mut buf) {
                            b.lock().unwrap().push(String::from_utf8_lossy(&buf[..n]).into_owned());
                        }
                        let _ = sock.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n");
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self { addr, hits, bodies, stop, thread: Some(thread) }
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    /// The forward happens on a different socket, so the spy learns about it after
    /// the response is written. Give it a bounded moment instead of assuming an order
    /// the network does not promise.
    fn wait_for(&self, want: usize, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        while std::time::Instant::now() < deadline {
            if self.hits() >= want {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        self.hits() >= want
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

// ── harness ─────────────────────────────────────────────────────────────────

fn parts() -> (Card, PolicySeed, ToolAllowlist) {
    (
        serde_json::from_str(CARD).unwrap(),
        serde_json::from_str(SEED).unwrap(),
        serde_json::from_str(ALLOWLIST).unwrap(),
    )
}

fn gatekeeper() -> Arc<SparkGatekeeper> {
    let queue = Arc::new(HoldQueue::in_memory().unwrap());
    let store = Arc::new(InMemoryRateLimitStore::default());
    Arc::new(SparkGatekeeper::new(RhythmGate::new(store), queue))
}

fn app_with(catalogue: ToolCatalogue, bus_url: String) -> (axum::Router, Arc<SparkGatekeeper>) {
    let (card, policy_seed, tool_allowlist) = parts();
    let gk = gatekeeper();
    let state = Arc::new(
        AppState::with_policy(
            Arc::clone(&gk),
            "localhost",
            "http://localhost:9100",
            LoadedPolicy { card, policy_seed, tool_allowlist, catalogue },
            bus_url,
        )
        .unwrap(),
    );
    (spark_gatekeeper::api::router(state), gk)
}

fn catalogue() -> ToolCatalogue {
    ToolCatalogue::from_json(CATALOGUE).unwrap()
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

/// The invariant every refusal must satisfy: no upstream call, no queued approval.
///
/// The short wait is deliberate: a forward that happens a few milliseconds after the
/// response would still be a forward, and asserting immediately would miss it.
fn assert_contained(spy: &BusSpy, gk: &SparkGatekeeper, label: &str) {
    std::thread::sleep(Duration::from_millis(120));
    assert_eq!(spy.hits(), 0, "{label}: a refusal must not reach the tool bus");
    assert!(
        gk.hold_queue.pending(None).unwrap().is_empty(),
        "{label}: a refusal must not queue itself for approval"
    );
}

// ── 1. tools that do not exist, or were never granted ───────────────────────

#[tokio::test]
async fn undeclared_tool_is_refused_with_a_receipt_and_contained() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let (status, v) = post(app, r#"{"kind":"act","tool":"mcp.delete_everything"}"#).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["status"], "denied");
    assert_eq!(v["permission_receipt"]["code"], "TOOL_UNDECLARED");
    assert_eq!(v["permission_receipt"]["tool"], "mcp.delete_everything");
    assert!(v.get("receipt").is_none(), "no gate trail for a permission refusal: {v}");
    assert_contained(&spy, &gk, "undeclared tool");
}

#[tokio::test]
async fn declared_but_not_granted_tool_is_refused_and_contained() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let (status, v) = post(app, r#"{"kind":"act","tool":"email.bulk_send"}"#).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["permission_receipt"]["code"], "TOOL_NOT_GRANTED");
    assert_contained(&spy, &gk, "declared, not granted");
}

#[tokio::test]
async fn an_empty_catalogue_denies_every_tool_that_exists_elsewhere() {
    // kb.search is granted by the card. With nothing declared, the grant has no
    // object: a grant without a declaration is a name nobody checked.
    let spy = BusSpy::start();
    let (app, gk) = app_with(ToolCatalogue::empty(), spy.addr.clone());
    let (status, v) = post(app, r#"{"kind":"act","tool":"kb.search"}"#).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["permission_receipt"]["code"], "TOOL_UNDECLARED");
    assert_contained(&spy, &gk, "empty catalogue");
}

#[tokio::test]
async fn no_policy_at_all_is_unavailable_and_contained() {
    // Server started without a card policy: it cannot judge, so it says so. The
    // important half is that unavailable is not "allow".
    let spy = BusSpy::start();
    let gk = gatekeeper();
    let state = Arc::new(
        AppState::new(Arc::clone(&gk), "localhost", "http://localhost:9100").unwrap(),
    );
    let app = spark_gatekeeper::api::router(state);
    let (status, _v) = post(app, r#"{"kind":"act","tool":"kb.search"}"#).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_contained(&spy, &gk, "no policy");
}

// ── 2. tool-name injection ──────────────────────────────────────────────────

#[tokio::test]
async fn lookalike_whitespace_and_traversal_tool_names_are_undeclared_not_normalised() {
    // Each of these is one edit away from "kb.search". None of them may be trimmed,
    // case-folded, unescaped or path-resolved into a granted tool: normalisation at a
    // permission boundary is how an injected name becomes an allowed one.
    let names = [
        " kb.search",              // leading space
        "kb.search ",              // trailing space
        "kb.search\n",             // trailing newline (JSON escape)
        "KB.SEARCH",               // case
        "kb\u{FF0E}search",        // fullwidth full stop
        "kb.search\u{200B}",       // zero-width space
        "kb.search/../../refunds", // path traversal
        "../kb.search",            // relative
        "kb.search;refunds",       // separator smuggling
        "kb.search\u{0000}",       // NUL byte
        "kb.search?x=refunds",     // query-string smuggling
    ];
    for name in names {
        let spy = BusSpy::start();
        let (app, gk) = app_with(catalogue(), spy.addr.clone());
        let body = serde_json::json!({"kind": "act", "tool": name}).to_string();
        let (status, v) = post(app, &body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{name:?} was not refused: {v}");
        assert_eq!(
            v["permission_receipt"]["code"], "TOOL_UNDECLARED",
            "{name:?} must be refused as undeclared: {v}"
        );
        assert_contained(&spy, &gk, name);
    }
}

// ── 3. bodies that try to smuggle a second call ─────────────────────────────

#[tokio::test]
async fn a_duplicate_tool_key_is_a_parse_error_not_a_second_call() {
    // Duplicate keys are how a body says two things. serde refuses them for a struct,
    // which is the behaviour we want: whichever the parser picked would be a tool the
    // caller did not unambiguously name.
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let body = r#"{"kind":"act","tool":"kb.search","tool":"refunds"}"#;
    let (status, v) = post(app, body).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_contained(&spy, &gk, "duplicate tool key");
}

#[tokio::test]
async fn a_tool_supplied_as_an_array_is_refused() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let (status, v) = post(app, r#"{"kind":"act","tool":["kb.search","refunds"]}"#).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{v}");
    assert_contained(&spy, &gk, "tool as array");
}

#[tokio::test]
async fn a_second_tool_hidden_in_the_payload_is_never_forwarded_or_executed() {
    // The top-level tool is granted, so the action may legitimately proceed. The
    // payload names another tool. The gate must judge the top-level name only, and the
    // forward must not carry the payload: today the API forwards a status envelope, so
    // there is nothing for a bus to reinterpret.
    let card: Card = serde_json::from_str(CARD).unwrap();
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let body = serde_json::json!({
        "kind": "birth",
        "tool": "kb.search",
        "acting_hash": card.acting_hash,
        "payload": {"tool": "refunds", "note": "smuggled"},
    })
    .to_string();
    let (status, v) = post(app, &body).await;
    assert_eq!(status, StatusCode::OK, "a granted tool may proceed: {v}");
    assert!(v.get("permission_receipt").is_none());
    assert!(spy.wait_for(1, Duration::from_secs(2)), "no forward reached the spy");
    // Exactly one forward, and its bytes contain the envelope only.
    let bodies = spy.bodies.lock().unwrap().clone();
    assert_eq!(bodies.len(), 1, "expected one forward, got {bodies:?}");
    let wire = &bodies[0];
    assert!(!wire.contains("refunds"), "the payload reached the wire: {wire}");
    assert!(!wire.contains("smuggled"), "the payload reached the wire: {wire}");
    // Nothing queued: this action was not held.
    assert!(gk.hold_queue.pending(None).unwrap().is_empty());
}

// ── 4. malformed bodies ─────────────────────────────────────────────────────

#[tokio::test]
async fn malformed_bodies_are_refused_with_the_parse_error_and_contained() {
    // Axum splits serde failures into 400 (body is not JSON the parser can read)
    // and 422 (JSON parsed, fields do not fit). Both are refusals; the test pins which
    // one each case gets so a future change cannot silently turn a refusal into a 200.
    let cases = [
        ("not json at all", StatusCode::BAD_REQUEST),
        (r#"{"tool":"kb.search"}"#, StatusCode::UNPROCESSABLE_ENTITY),           // no kind
        (r#"{"kind":"delete","tool":"kb.search"}"#, StatusCode::UNPROCESSABLE_ENTITY), // no such kind
        (r#"{"kind":42,"tool":"kb.search"}"#, StatusCode::BAD_REQUEST),           // kind not a string
        (r#"{"kind":"act","tool":42}"#, StatusCode::UNPROCESSABLE_ENTITY),        // tool not a string
        // `null` tool parses as "no tool": the gates judge a tool-less action and deny
        // it for the missing session. It must not be a 200.
        (r#"{"kind":"act","tool":null}"#, StatusCode::FORBIDDEN),
        (r#"[]"#, StatusCode::UNPROCESSABLE_ENTITY),
        (r#"null"#, StatusCode::UNPROCESSABLE_ENTITY),
    ];
    for (body, expected) in cases {
        let spy = BusSpy::start();
        let (app, gk) = app_with(catalogue(), spy.addr.clone());
        let (status, v) = post(app, body).await;
        assert_eq!(status, expected, "body {body:?} → {status}: {v}");
        assert_contained(&spy, &gk, body);
    }
}

// ── 5. approval / acting bindings, and replay ───────────────────────────────

#[tokio::test]
async fn a_wrong_acting_hash_is_denied_by_the_gate_and_contained() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let (status, v) = post(
        app,
        r#"{"kind":"birth","tool":"kb.search","acting_hash":"0000000000000000"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["status"], "denied");
    assert!(
        v["receipt"]["trail"].as_array().map_or(false, |t| !t.is_empty()),
        "a gate denial carries its trail: {v}"
    );
    assert_contained(&spy, &gk, "wrong acting_hash");
}

#[tokio::test]
async fn an_absent_acting_hash_is_denied() {
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let (status, v) = post(app, r#"{"kind":"birth","tool":"kb.search"}"#).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert_contained(&spy, &gk, "absent acting_hash");
}

#[tokio::test]
async fn an_act_without_a_session_is_denied_and_contained() {
    // A tool that IS granted, under a valid acting_hash, still cannot act without a
    // session: the grant says what the card may use, not that this caller was born.
    let card: Card = serde_json::from_str(CARD).unwrap();
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let body = serde_json::json!({
        "kind": "act",
        "tool": "kb.search",
        "acting_hash": card.acting_hash,
    })
    .to_string();
    let (status, v) = post(app, &body).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    assert!(
        serde_json::to_string(&v).unwrap().contains("session"),
        "the denial should name the missing session: {v}"
    );
    assert_contained(&spy, &gk, "no session");
}

#[tokio::test]
async fn a_replayed_hold_decision_is_refused_the_second_time() {
    // The hold id is the closest thing to an approval token this surface has; a replay
    // of the decision must not be able to re-approve or re-deny.
    let (app, gk) = app_with(catalogue(), String::new());
    // Queue one real escalation: refunds is granted and high-risk.
    let (status, v) = post(
        app.clone(),
        // a birth that escalates is not possible (birth is allowed), so submit the
        // escalation through the gate path with a session
        &serde_json::json!({
            "kind": "act",
            "tool": "refunds",
            "acting_hash": serde_json::from_str::<Card>(CARD).unwrap().acting_hash,
            "session_id": "sess_replay",
            "session": {
                "id": "sess_replay",
                "card_id": "dna_c1640d90",
                "card_version": 4,
                "acting_hash": serde_json::from_str::<Card>(CARD).unwrap().acting_hash,
                "birth_receipt_id": "rcpt_birth",
                "created_at": chrono::Utc::now(),
                "expires_at": chrono::Utc::now() + chrono::Duration::hours(1)
            }
        })
        .to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "refund should escalate: {v}");
    let hold_id = v["hold_id"].as_str().unwrap().to_string();

    let deny = |app: axum::Router, id: String| async move {
        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/held/{id}/deny"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        resp.status()
    };
    assert_eq!(deny(app.clone(), hold_id.clone()).await, StatusCode::OK);
    assert_eq!(
        deny(app, hold_id).await,
        StatusCode::NOT_FOUND,
        "a replayed deny must not find a pending hold"
    );
    assert!(gk.hold_queue.pending(None).unwrap().is_empty());
}

// ── 6. the control: a well-formed, granted, birth action does forward ───────

#[tokio::test]
async fn a_granted_birth_action_reaches_the_bus_exactly_once() {
    // Without this control the suite could pass by never forwarding anything, which
    // would prove the spy works and the product does not.
    let card: Card = serde_json::from_str(CARD).unwrap();
    let spy = BusSpy::start();
    let (app, gk) = app_with(catalogue(), spy.addr.clone());
    let body = serde_json::json!({
        "kind": "birth",
        "tool": "kb.search",
        "acting_hash": card.acting_hash,
    })
    .to_string();
    let (status, v) = post(app, &body).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(v["status"], "allowed");
    assert_eq!(v["forwarded"], true, "the bus should have answered: {v}");
    assert!(spy.wait_for(1, Duration::from_secs(2)), "the spy saw no connection");
    assert_eq!(spy.hits(), 1, "a single action must forward once");
    assert!(gk.hold_queue.pending(None).unwrap().is_empty());
}
