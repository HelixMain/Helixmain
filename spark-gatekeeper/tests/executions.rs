/// Executions: approved holds → one claimed, recorded action each (HM-3).
/// The WebAuthn ceremony is browser-only, so these tests approve through
/// HoldQueue::approve + persist_receipt_signature, the same calls the
/// /held/:id/approve route makes after the ceremony succeeds.
use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use spark_gatekeeper::{
    api::AppState,
    gates::rhythm::{InMemoryRateLimitStore, RhythmGate},
    hold_queue::HoldQueue,
    types::HoldProposal,
    SparkGatekeeper,
};
use std::sync::Arc;
use tower::ServiceExt;

fn gatekeeper() -> Arc<SparkGatekeeper> {
    Arc::new(SparkGatekeeper::new(
        RhythmGate::new(Arc::new(InMemoryRateLimitStore::default())),
        Arc::new(HoldQueue::in_memory().unwrap()),
    ))
}

fn app(gk: Arc<SparkGatekeeper>) -> axum::Router {
    spark_gatekeeper::api::router(Arc::new(
        AppState::new(gk, "localhost", "http://localhost:9100").unwrap(),
    ))
}

fn hold(gk: &SparkGatekeeper, id: &str) -> String {
    let p: HoldProposal = serde_json::from_value(serde_json::json!({
        "id": id, "organization_id": "org_test", "agent_id": "dna-foundry-api",
        "task_id": "tsk_00000001", "capability": "email.send", "tool": "email.send",
        "target": "email", "operation": "send", "risk": "medium",
        "arguments": {"to": "owner@example.com", "subject": "Hi", "body": "Test"}
    }))
    .unwrap();
    gk.hold_queue.enqueue_proposal(&p, None).unwrap()
}

fn approve(gk: &SparkGatekeeper, hold_id: &str, signed: bool) {
    let r = gk.hold_queue.approve(hold_id, None).unwrap().unwrap();
    if signed {
        gk.hold_queue
            .persist_receipt_signature(&r.id, "key", "sig", "hash", None, None)
            .unwrap();
    }
}

async fn call(app: axum::Router, method: Method, uri: &str, body: Option<serde_json::Value>)
    -> (StatusCode, serde_json::Value)
{
    let mut req = Request::builder().method(method).uri(uri);
    let body = match body {
        Some(b) => {
            req = req.header("content-type", "application/json");
            Body::from(b.to_string())
        }
        None => Body::empty(),
    };
    let resp = app.oneshot(req.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let v = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| serde_json::Value::String(String::from_utf8_lossy(&bytes).into()));
    (status, v)
}

#[tokio::test]
async fn pending_or_unsigned_holds_cannot_be_claimed() {
    let gk = gatekeeper();
    let pending = hold(&gk, "act_pending0001");
    let unsigned = hold(&gk, "act_unsigned001");
    approve(&gk, &unsigned, false);

    let (_, list) = call(app(gk.clone()), Method::GET, "/executions/pending", None).await;
    assert_eq!(list.as_array().unwrap().len(), 0);

    for id in [&pending, &unsigned] {
        let (status, _) = call(
            app(gk.clone()),
            Method::POST,
            &format!("/held/{id}/claim"),
            Some(serde_json::json!({"worker_id": "w1"})),
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
    }
}

#[tokio::test]
async fn approved_hold_is_claimed_once_and_recorded_once() {
    let gk = gatekeeper();
    let id = hold(&gk, "act_approved001");
    approve(&gk, &id, true);

    let (_, list) = call(app(gk.clone()), Method::GET, "/executions/pending", None).await;
    let list = list.as_array().unwrap().clone();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], id.as_str());
    assert!(list[0]["approval_receipt_id"].as_str().unwrap().len() > 0);

    let claim = serde_json::json!({"worker_id": "w1"});
    let (s1, rec) =
        call(app(gk.clone()), Method::POST, &format!("/held/{id}/claim"), Some(claim.clone())).await;
    assert_eq!(s1, StatusCode::OK, "{rec}");
    assert_eq!(rec["status"], "claimed");
    assert!(rec["execution_id"].as_str().unwrap().starts_with("exec_"));
    let (s2, _) = call(app(gk.clone()), Method::POST, &format!("/held/{id}/claim"), Some(claim)).await;
    assert_eq!(s2, StatusCode::CONFLICT, "second claim must fail");

    let (_, list) = call(app(gk.clone()), Method::GET, "/executions/pending", None).await;
    assert_eq!(list.as_array().unwrap().len(), 0, "claimed hold leaves the pending list");

    // "sent" needs a real provider id.
    let (s, _) = call(
        app(gk.clone()),
        Method::POST,
        &format!("/held/{id}/execution"),
        Some(serde_json::json!({"status": "sent", "provider": "resend"})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);
    let (s, _) = call(
        app(gk.clone()),
        Method::POST,
        &format!("/held/{id}/execution"),
        Some(serde_json::json!({"status": "pretend"})),
    )
    .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    let (s, done) = call(
        app(gk.clone()),
        Method::POST,
        &format!("/held/{id}/execution"),
        Some(serde_json::json!({"status": "sent", "provider": "resend", "provider_message_id": "msg_123"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{done}");
    assert_eq!(done["status"], "sent");
    assert_eq!(done["provider_message_id"], "msg_123");

    let (s, _) = call(
        app(gk.clone()),
        Method::POST,
        &format!("/held/{id}/execution"),
        Some(serde_json::json!({"status": "failed"})),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "an outcome is written once");

    let (s, got) = call(app(gk), Method::GET, &format!("/held/{id}/execution"), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(got["status"], "sent");
}
