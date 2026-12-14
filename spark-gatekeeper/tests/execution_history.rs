/// Execution-history tests: the ledger records one row per call, names a failure
/// instead of flattening it, and cannot be rewritten by a caller.
///
/// Each test drives the real `POST /invoke` route and reads the real
/// `GET /execution-history` page, so the assertions are about the surface a person
/// uses, not about an internal helper agreeing with itself.
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use serde_json::Value;
use spark_gatekeeper::{
    api::{AppState, LoadedPolicy},
    execution_history::{ExecutionHistory, HistoryQuery, NewEntry},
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
use std::time::Duration;
use tower::ServiceExt;

const CARD: &str = include_str!("fixtures/dna_c1640d90_v4.json");
const SEED: &str = include_str!("fixtures/policy_seed_v4.json");
const ALLOWLIST: &str = include_str!("fixtures/tool_allowlist_v4.json");
const CATALOGUE: &str = include_str!("fixtures/tool_catalogue_v4.json");

// ── the bus spy ─────────────────────────────────────────────────────────────

#[derive(Clone, Copy)]
enum Reply {
    NoContent,
    Status(u16),
    Garbage,
    /// Accept and hang up without a byte — a bus that crashed mid-answer.
    HangUp,
    /// Accept, read the request, never answer — the timeout case.
    Silent,
}

struct BusSpy {
    addr: String,
    hits: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    keep: Arc<Mutex<Vec<std::net::TcpStream>>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl BusSpy {
    fn start(reply: Reply) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind spy");
        let addr = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let keep = Arc::new(Mutex::new(Vec::new()));
        let (h, s, k) = (Arc::clone(&hits), Arc::clone(&stop), Arc::clone(&keep));
        let thread = std::thread::spawn(move || {
            while !s.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut sock, _)) => {
                        h.fetch_add(1, Ordering::SeqCst);
                        sock.set_read_timeout(Some(Duration::from_millis(200))).ok();
                        let mut buf = [0u8; 8192];
                        let _ = sock.read(&mut buf);
                        if matches!(reply, Reply::HangUp) {
                            drop(sock);
                            continue;
                        }
                        match reply {
                            Reply::NoContent => {
                                let _ = sock.write_all(
                                    b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n",
                                );
                            }
                            Reply::Status(code) => {
                                let _ = sock.write_all(
                                    format!(
                                        "HTTP/1.1 {code} Nope\r\nContent-Length: 0\r\n\r\n"
                                    )
                                    .as_bytes(),
                                );
                            }
                            Reply::Garbage => {
                                let _ = sock.write_all(b"NOT-HTTP\r\n\r\n");
                            }
                            Reply::HangUp => unreachable!(),
                            Reply::Silent => k.lock().unwrap().push(sock),
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self { addr, hits, stop, keep, thread: Some(thread) }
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
        self.keep.lock().unwrap().clear();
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

fn app_with(bus_url: &str, timeout: Duration) -> axum::Router {
    let (card, policy_seed, tool_allowlist) = parts();
    let gk = Arc::new(SparkGatekeeper::new(
        RhythmGate::new(Arc::new(InMemoryRateLimitStore::default())),
        Arc::new(HoldQueue::in_memory().unwrap()),
    ));
    let mut state = AppState::with_policy(
        gk,
        "localhost",
        "http://localhost:9100",
        LoadedPolicy {
            card,
            policy_seed,
            tool_allowlist,
            catalogue: ToolCatalogue::from_json(CATALOGUE).unwrap(),
        },
        bus_url.to_string(),
    )
    .unwrap();
    state.forward_timeout = timeout;
    spark_gatekeeper::api::router(Arc::new(state))
}

async fn post(app: axum::Router, body: &str) -> (StatusCode, Value) {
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
    read(resp).await
}

async fn get(app: axum::Router, uri: &str) -> (StatusCode, Value) {
    let resp = app
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    read(resp).await
}

async fn read(resp: axum::http::Response<Body>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, json)
}

fn entries(v: &Value) -> &Vec<Value> {
    v["entries"].as_array().expect("entries array")
}

/// The card's acting hash, from the fixture the gate is judging against.
fn acting_hash() -> String {
    serde_json::from_str::<Card>(CARD).unwrap().acting_hash
}

fn refunds_with_session(action_id: &str) -> String {
    serde_json::json!({
        "kind": "act",
        "tool": "refunds",
        "action_id": action_id,
        "acting_hash": acting_hash(),
        "session_id": "sess_hist",
        "session": {
            "id": "sess_hist",
            "card_id": "dna_c1640d90",
            "card_version": 4,
            "acting_hash": acting_hash(),
            "birth_receipt_id": "rcpt_birth",
            "created_at": chrono::Utc::now(),
            "expires_at": chrono::Utc::now() + chrono::Duration::hours(1)
        }
    })
    .to_string()
}

// ── 1. one row per call, with a named reason ────────────────────────────────

#[tokio::test]
async fn a_refused_call_is_recorded_once_with_the_permission_code() {
    let app = app_with("", Duration::from_millis(300));
    let (status, body) = post(
        app.clone(),
        r#"{"kind":"act","tool":"mcp.delete_everything","action_id":"act_refused"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let (status, page) = get(app, "/execution-history").await;
    assert_eq!(status, StatusCode::OK);
    let rows = entries(&page);
    assert_eq!(rows.len(), 1, "one call, one row: {page}");
    let row = &rows[0];
    assert_eq!(row["action_id"], "act_refused");
    assert_eq!(row["tool"], "mcp.delete_everything");
    assert_eq!(row["outcome"], "refused");
    assert_eq!(row["reason_code"], "tool_undeclared");
    assert_eq!(row["attempt"], 1);
    assert!(row["receipt_ref"].as_str().is_some(), "a permission receipt id: {row}");
    assert!(row["hold_ref"].is_null());
    assert!(row["reason"].as_str().unwrap().contains("not declared"), "{row}");
}

#[tokio::test]
async fn a_gate_denial_carries_the_receipt_it_minted() {
    let app = app_with("", Duration::from_millis(300));
    // The fixture card is a draft, so deploy is denied by the gates (not permission).
    let (status, body) = post(
        app.clone(),
        r#"{"kind":"deploy","action_id":"act_deploy","payload":{"private":"SECRET-PAYLOAD"}}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let receipt_id = body["receipt"]["id"].as_str().unwrap().to_string();

    let (_, page) = get(app, "/execution-history").await;
    let row = &entries(&page)[0];
    assert_eq!(row["outcome"], "refused");
    assert_eq!(row["reason_code"], "gate_denied");
    assert_eq!(row["receipt_ref"], receipt_id);
    assert!(row["reason"].as_str().unwrap().len() > 10, "{row}");
}

#[tokio::test]
async fn an_allowed_call_that_reaches_the_bus_is_recorded_as_allowed() {
    let spy = BusSpy::start(Reply::NoContent);
    let app = app_with(&spy.addr, Duration::from_secs(2));
    let (status, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth",
            "tool": "kb.search",
            "action_id": "act_allowed",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["forwarded"], true, "{body}");
    assert_eq!(spy.hits(), 1);

    let (_, page) = get(app, "/execution-history").await;
    let row = &entries(&page)[0];
    assert_eq!(row["outcome"], "allowed");
    assert_eq!(row["reason_code"], "tool_bus_ok");
    assert_eq!(row["attempt"], 1);
    assert!(row["dispatch_id"].as_str().is_some());
}

// ── 2. failure handling names the failure, and never retries ────────────────

#[tokio::test]
async fn an_unreachable_bus_is_named_and_contacted_exactly_once() {
    // Bind then drop, so the address is real but nothing listens on it.
    let addr = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        format!("http://{}", l.local_addr().unwrap())
    };
    let app = app_with(&addr, Duration::from_millis(300));
    let (status, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth", "tool": "kb.search", "action_id": "act_down",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    // The gate's verdict stands; the failure is reported, not hidden.
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["forwarded"], false, "{body}");
    assert_eq!(body["failure"]["code"], "downstream_unreachable", "{body}");

    let (_, page) = get(app, "/execution-history").await;
    assert_eq!(entries(&page).len(), 1);
    let row = &entries(&page)[0];
    assert_eq!(row["outcome"], "failed");
    assert_eq!(row["reason_code"], "downstream_unreachable");
    assert_eq!(row["attempt"], 1, "a failure is not retried behind the caller");
}

#[tokio::test]
async fn a_bus_that_hangs_up_is_malformed_not_a_success() {
    let spy = BusSpy::start(Reply::HangUp);
    let app = app_with(&spy.addr, Duration::from_millis(500));
    let (status, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth", "tool": "kb.search", "action_id": "act_hangup",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["failure"]["code"], "downstream_malformed_result", "{body}");
    assert_eq!(spy.hits(), 1, "one attempt, not two");

    let (_, page) = get(app, "/execution-history").await;
    assert_eq!(entries(&page).len(), 1);
    assert_eq!(entries(&page)[0]["outcome"], "failed");
}

#[tokio::test]
async fn a_non_http_answer_is_malformed() {
    let spy = BusSpy::start(Reply::Garbage);
    let app = app_with(&spy.addr, Duration::from_millis(500));
    let (_, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth", "tool": "kb.search", "action_id": "act_garbage",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    assert_eq!(body["failure"]["code"], "downstream_malformed_result", "{body}");
    assert_eq!(spy.hits(), 1);
}

#[tokio::test]
async fn a_bus_error_status_is_named_not_reported_as_allowed() {
    let spy = BusSpy::start(Reply::Status(500));
    let app = app_with(&spy.addr, Duration::from_millis(500));
    let (_, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth", "tool": "kb.search", "action_id": "act_500",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    assert_eq!(body["forwarded"], false, "{body}");
    assert_eq!(body["failure"]["code"], "downstream_error_status", "{body}");
    assert_eq!(spy.hits(), 1, "a 500 is not retried silently");

    let (_, page) = get(app, "/execution-history").await;
    assert_eq!(entries(&page)[0]["reason_code"], "downstream_error_status");
    assert!(entries(&page)[0]["reason"]
        .as_str()
        .unwrap()
        .contains("500"));
}

#[tokio::test]
async fn a_slow_bus_times_out_within_the_deadline() {
    let spy = BusSpy::start(Reply::Silent);
    let app = app_with(&spy.addr, Duration::from_millis(150));
    let started = std::time::Instant::now();
    let (_, body) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "birth", "tool": "kb.search", "action_id": "act_timeout",
            "acting_hash": acting_hash(),
        })
        .to_string(),
    )
    .await;
    assert_eq!(body["failure"]["code"], "downstream_timeout", "{body}");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "the deadline must bound the call, took {:?}",
        started.elapsed()
    );

    let (_, page) = get(app, "/execution-history").await;
    assert_eq!(entries(&page)[0]["reason_code"], "downstream_timeout");
    assert_eq!(spy.hits(), 1);
}

// ── 3. hold decisions: one row per decision, replay adds nothing ────────────

#[tokio::test]
async fn a_held_call_and_its_denial_are_recorded_once_each_and_replay_adds_nothing() {
    let app = app_with("", Duration::from_millis(300));
    let (status, body) = post(app.clone(), &refunds_with_session("act_held")).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let hold_id = body["hold_id"].as_str().unwrap().to_string();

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
        deny(app.clone(), hold_id.clone()).await,
        StatusCode::NOT_FOUND,
        "a replayed deny must not find a pending hold"
    );

    let (_, page) = get(app, "/execution-history").await;
    let rows = entries(&page);
    assert_eq!(rows.len(), 2, "held + one decision, replay adds nothing: {page}");
    assert_eq!(rows[1]["outcome"], "held");
    assert_eq!(rows[1]["hold_ref"], hold_id);
    assert_eq!(rows[1]["reason_code"], "escalated");
    assert_eq!(rows[0]["outcome"], "refused");
    assert_eq!(rows[0]["reason_code"], "hold_denied");
    assert_eq!(rows[0]["tool"], "refunds");
    assert_eq!(rows[0]["session_id"], "sess_hist");
    assert_eq!(rows[0]["hold_ref"], hold_id);
    assert_eq!(
        rows.iter()
            .filter(|r| r["reason_code"] == "hold_denied")
            .count(),
        1
    );
}

// ── 4. order, paging, and no private Card content ───────────────────────────

#[tokio::test]
async fn history_is_ordered_and_pageable_without_repeats() {
    let app = app_with("", Duration::from_millis(300));
    for id in ["act_1", "act_2", "act_3"] {
        let body = serde_json::json!({"kind": "act", "tool": "nope", "action_id": id}).to_string();
        let (status, _) = post(app.clone(), &body).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let (_, first) = get(app.clone(), "/execution-history?limit=2").await;
    let rows = entries(&first);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["action_id"], "act_3");
    assert_eq!(rows[1]["action_id"], "act_2");
    assert!(rows[0]["seq"].as_i64() > rows[1]["seq"].as_i64());

    let before = rows[1]["seq"].as_i64().unwrap();
    let (_, second) = get(app, &format!("/execution-history?limit=2&before={before}")).await;
    let older = entries(&second);
    assert_eq!(older.len(), 1);
    assert_eq!(older[0]["action_id"], "act_1");
    assert!(older.iter().all(|o| rows.iter().all(|r| r["seq"] != o["seq"])));
}

#[tokio::test]
async fn an_unknown_outcome_filter_is_refused_with_the_valid_values() {
    let app = app_with("", Duration::from_millis(300));
    let (status, body) = get(app, "/execution-history?outcome=error").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body.as_str().unwrap_or_default().contains("allowed"), "{body}");
}

#[tokio::test]
async fn the_page_never_carries_card_content_or_a_payload() {
    let app = app_with("", Duration::from_millis(300));
    // A denied deploy keeps the payload out of the receipt, and the ledger must not
    // copy it either.
    let (_, _) = post(
        app.clone(),
        &serde_json::json!({
            "kind": "deploy",
            "action_id": "act_private",
            "payload": {"email": "ceo@private.example", "note": "do not leak"},
        })
        .to_string(),
    )
    .await;
    let (_, page) = get(app, "/execution-history").await;
    let text = serde_json::to_string(&page).unwrap();
    for forbidden in [
        "Santino",
        "721-3163",
        "hand-tossed",
        "Parlin",
        "ceo@private.example",
        "do not leak",
    ] {
        assert!(!text.contains(forbidden), "history leaked {forbidden:?}: {text}");
    }
    // Identifiers are still there: the row is useful, not emptied.
    assert_eq!(entries(&page)[0]["action_id"], "act_private");
}

// ── 5. the store itself cannot be rewritten ─────────────────────────────────

#[test]
fn raw_sql_cannot_rewrite_or_delete_a_recorded_verdict() {
    let path = std::env::temp_dir().join(format!(
        "spark_history_{}.db",
        uuid::Uuid::new_v4()
    ));
    let path_s = path.to_string_lossy().to_string();
    {
        let h = ExecutionHistory::new(&path_s).unwrap();
        h.record(NewEntry::new("act_raw", "refused", "tool_undeclared", "no"))
            .unwrap();
    }
    // A second connection stands in for any later caller with the file path.
    let conn = rusqlite::Connection::open(&path_s).unwrap();
    let update = conn
        .execute("UPDATE execution_history SET outcome = 'allowed'", [])
        .unwrap_err();
    assert!(update.to_string().contains("append-only"), "{update}");
    let delete = conn
        .execute("DELETE FROM execution_history", [])
        .unwrap_err();
    assert!(delete.to_string().contains("append-only"), "{delete}");

    // The row survived both attempts unchanged.
    let h = ExecutionHistory::new(&path_s).unwrap();
    let rows = h.list(&HistoryQuery::default()).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].outcome, "refused");
    drop(conn);
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn the_history_route_is_read_only() {
    let app = app_with("", Duration::from_millis(300));
    let resp = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/execution-history")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"outcome":"allowed"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::METHOD_NOT_ALLOWED);
}
