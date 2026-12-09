/// POST /hold: the DNA Foundry API's hand-off for actions that need a human (HM-2).
use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
};
use http_body_util::BodyExt;
use spark_gatekeeper::{
    api::{AppState, LoadedPolicy},
    gates::rhythm::{InMemoryRateLimitStore, RhythmGate},
    hold_queue::HoldQueue,
    types::{Card, PolicySeed, ToolAllowlist},
    SparkGatekeeper,
};
use std::sync::Arc;
use tower::ServiceExt;

const CARD: &str = include_str!("fixtures/dna_c1640d90_v4.json");
const SEED: &str = include_str!("fixtures/policy_seed_v4.json");
const TOOLS: &str = include_str!("fixtures/tool_allowlist_v4.json");

fn gatekeeper() -> Arc<SparkGatekeeper> {
    let queue = Arc::new(HoldQueue::in_memory().unwrap());
    Arc::new(SparkGatekeeper::new(
        RhythmGate::new(Arc::new(InMemoryRateLimitStore::default())),
        queue,
    ))
}

fn app(gk: Arc<SparkGatekeeper>, with_policy: bool) -> axum::Router {
    let state = if with_policy {
        let card: Card = serde_json::from_str(CARD).unwrap();
        let policy_seed: PolicySeed = serde_json::from_str(SEED).unwrap();
        let tool_allowlist: ToolAllowlist = serde_json::from_str(TOOLS).unwrap();
        AppState::with_policy(
            gk,
            "localhost",
            "http://localhost:9100",
            LoadedPolicy { card, policy_seed, tool_allowlist },
            String::new(),
        )
        .unwrap()
    } else {
        AppState::new(gk, "localhost", "http://localhost:9100").unwrap()
    };
    spark_gatekeeper::api::router(Arc::new(state))
}

fn proposal(org: &str) -> serde_json::Value {
    serde_json::json!({
        "id": "act_0123abcd4567",
        "organization_id": org,
        "agent_id": "dna-foundry-api",
        "task_id": "tsk_0123abcd",
        "capability": "email.send",
        "tool": "email.send",
        "target": "email",
        "operation": "send",
        "risk": "medium",
        "arguments": { "to": "owner@example.com", "subject": "Hi", "body": "Test" }
    })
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
async fn hold_queues_proposal_and_it_shows_in_held() {
    let gk = gatekeeper();
    let (status, body) =
        call(app(gk.clone(), false), Method::POST, "/hold", Some(proposal("org_test"))).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    assert_eq!(body["status"], "held");
    assert_eq!(body["action_id"], "act_0123abcd4567");
    let hold_id = body["hold_id"].as_str().unwrap().to_string();

    let (status, held) = call(app(gk.clone(), false), Method::GET, "/held", None).await;
    assert_eq!(status, StatusCode::OK);
    let items = held.as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["id"], hold_id.as_str());
    assert_eq!(items[0]["org_id"], "org_test");
    assert_eq!(items[0]["action_id"], "act_0123abcd4567");
    let action: serde_json::Value =
        serde_json::from_str(items[0]["action_json"].as_str().unwrap()).unwrap();
    assert_eq!(action["tool"], "email.send");
    assert_eq!(action["arguments"]["to"], "owner@example.com");
    // Nothing was supplied for the card, so nothing is invented.
    assert_eq!(items[0]["card_id"], "");
    assert_eq!(items[0]["acting_hash"], "");

    let (_, filtered) =
        call(app(gk, false), Method::GET, "/held?org=someone_else", None).await;
    assert_eq!(filtered.as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn hold_rejects_bad_action_id() {
    let mut p = proposal("org_test");
    p["id"] = "not-an-act-id".into();
    let (status, _) = call(app(gatekeeper(), false), Method::POST, "/hold", Some(p)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn hold_rejects_missing_required_field() {
    let mut p = proposal("org_test");
    p.as_object_mut().unwrap().remove("tool");
    let (status, _) = call(app(gatekeeper(), false), Method::POST, "/hold", Some(p)).await;
    assert!(status.is_client_error(), "got {status}");
}

#[tokio::test]
async fn hold_with_policy_uses_card_and_refuses_other_org() {
    let card: Card = serde_json::from_str(CARD).unwrap();
    let gk = gatekeeper();

    let (status, _) =
        call(app(gk.clone(), true), Method::POST, "/hold", Some(proposal("org_wrong"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = call(
        app(gk.clone(), true),
        Method::POST,
        "/hold",
        Some(proposal(&card.organization_id)),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{body}");
    let pending = gk.hold_queue.pending(None).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].card_id, card.id);
    assert_eq!(pending[0].acting_hash, card.acting_hash);
}
