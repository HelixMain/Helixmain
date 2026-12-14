/// HTTP approval surface for the SparkGatekeeper hold queue.
///
/// Routes:
///   GET  /held                   — list pending held operations
///   GET  /held/:id               — single held operation
///   GET  /receipts/:id           — fetch a signed GovernanceReceipt by id
///   POST /setup/challenge        — begin approver passkey registration
///   POST /setup/finish           — complete registration and store passkey
///   POST /held/:id/challenge     — generate WebAuthn challenge for a specific hold
///   POST /held/:id/approve       — verify assertion + approve + mint receipt (atomic)
///   POST /held/:id/deny          — deny without ceremony (denial is safe; bypass is not)
///
/// No-bypass invariant: the approve route performs WebAuthn verification in Rust
/// before calling HoldQueue::approve(). Minting the receipt is atomic with approval.
/// Anyone who can POST to /held/:id/approve must first win a WebAuthn ceremony
/// against a registered passkey — there is no other code path to approval.
use crate::execution_history::{ExecutionHistory, HistoryQuery, NewEntry, OUTCOMES};
use crate::hold_queue::HeldOperation;
use crate::permissions::{self, Permission, ToolCatalogue, ToolPolicy};
use crate::rate_limit::RateLimiter;
use crate::receipt_signer::ReceiptSigner;
use crate::sidecar::{self, SidecarResponse};
use crate::types::{Action, ActionRequest, Card, GateContext, PolicySeed, ToolAllowlist};
use crate::SparkGatekeeper;
use chrono::Utc;
use uuid::Uuid;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tower_http::cors::CorsLayer;
use url::Url;
use webauthn_rs::prelude::*;

// ── AppState ──────────────────────────────────────────────────────────────────

/// The card policy the gate engine judges against. Loaded once at startup so an
/// agent cannot supply its own policy on the request it is being judged for.
pub struct LoadedPolicy {
    pub card: Card,
    pub policy_seed: PolicySeed,
    pub tool_allowlist: ToolAllowlist,
    /// The tools that exist at all. A grant without a declaration is a name nobody
    /// checked, so this is part of the policy rather than an optional extra: an empty
    /// catalogue denies every tool, loudly, instead of letting the allowlist decide
    /// alone.
    pub catalogue: ToolCatalogue,
}

pub struct AppState {
    pub gatekeeper: Arc<SparkGatekeeper>,
    pub webauthn: Arc<Webauthn>,
    /// Ed25519 signer for GovernanceReceipt minting.
    pub signer: ReceiptSigner,
    /// Card policy for POST /invoke. `None` = no policy configured; the approval
    /// surface still works, but /invoke answers 503 until a card is loaded.
    pub policy: Option<Arc<LoadedPolicy>>,
    /// MCP tool bus an `allow` verdict forwards to. Empty = no bus configured.
    pub tool_bus_url: String,
    /// Short-lived authentication states: hold_id → PasskeyAuthentication.
    /// Populated by /held/:id/challenge, consumed by /held/:id/approve.
    auth_states: Mutex<HashMap<String, PasskeyAuthentication>>,
    /// Short-lived registration states: user_id → PasskeyRegistration.
    /// Populated by /setup/challenge, consumed by /setup/finish.
    reg_states: Mutex<HashMap<String, PasskeyRegistration>>,
    /// The append-only ledger every judged call is written to. Readable over
    /// `GET /execution-history`; there is no route that writes it.
    pub history: Arc<ExecutionHistory>,
    /// How long one forward to the tool bus may take before it is reported as
    /// `downstream_timeout`. There is exactly one attempt: retries belong to the
    /// caller, so the gate never re-executes a consequential tool on its own.
    pub forward_timeout: Duration,
    /// Admission control for POST /invoke (rate_limit.rs), loaded from
    /// SPARK_RATE_LIMITS at startup. Charged before permissions, gates,
    /// hold queue or forwarding, so a flooded caller is refused by name
    /// without spending anything.
    pub rate_limiter: Arc<RateLimiter>,
}

impl AppState {
    pub fn new(gatekeeper: Arc<SparkGatekeeper>, rp_id: &str, rp_origin: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let origin = Url::parse(rp_origin)?;
        let webauthn = WebauthnBuilder::new(rp_id, &origin)?
            .rp_name("SparkGatekeeper")
            .build()?;
        Ok(Self {
            gatekeeper,
            webauthn: Arc::new(webauthn),
            signer: ReceiptSigner::from_env_or_generate(),
            policy: None,
            tool_bus_url: String::new(),
            auth_states: Mutex::new(HashMap::new()),
            reg_states: Mutex::new(HashMap::new()),
            // Tests and `serve` replace this: `serve*` opens `SPARK_HISTORY_DB`.
            history: Arc::new(ExecutionHistory::in_memory().expect("in-memory history")),
            forward_timeout: Duration::from_secs(3),
            rate_limiter: Arc::new(RateLimiter::from_env()?),
        })
    }

    /// Append to the ledger. A ledger failure is reported on stderr and never
    /// changes the verdict: the gate already decided, and turning a storage error
    /// into a different verdict would make the answer depend on disk health.
    /// `docs/execution-history.md` names this as a limit rather than hiding it.
    pub fn record(&self, entry: NewEntry) {
        if let Err(e) = self.history.record(entry) {
            eprintln!("execution history: append failed: {e}");
        }
    }

    /// Like [`AppState::new`], but with a card policy loaded, enabling `/invoke`.
    pub fn with_policy(
        gatekeeper: Arc<SparkGatekeeper>,
        rp_id: &str,
        rp_origin: &str,
        policy: LoadedPolicy,
        tool_bus_url: String,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let mut state = Self::new(gatekeeper, rp_id, rp_origin)?;
        state.policy = Some(Arc::new(policy));
        state.tool_bus_url = tool_bus_url;
        Ok(state)
    }
}

// ── Error type ────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub enum ApiError {
    NotFound,
    NoChallengeForHold,
    NoPasskeyRegistered,
    WebAuthn(WebauthnError),
    Queue(rusqlite::Error),
    Json(serde_json::Error),
    BadRequest(String),
    NoPolicyLoaded,
}

impl From<WebauthnError> for ApiError {
    fn from(e: WebauthnError) -> Self { ApiError::WebAuthn(e) }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self { ApiError::Queue(e) }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self { ApiError::Json(e) }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            ApiError::NotFound => (StatusCode::NOT_FOUND, "not found".to_string()),
            ApiError::NoChallengeForHold => (
                StatusCode::CONFLICT,
                "no challenge pending for this hold_id — call /held/:id/challenge first".to_string(),
            ),
            ApiError::NoPasskeyRegistered => (
                StatusCode::PRECONDITION_FAILED,
                "no approver passkey registered — call /setup/challenge and /setup/finish".to_string(),
            ),
            ApiError::WebAuthn(e) => (StatusCode::UNAUTHORIZED, format!("webauthn error: {e}")),
            ApiError::Queue(e) => (StatusCode::INTERNAL_SERVER_ERROR, format!("queue error: {e}")),
            ApiError::Json(e) => (StatusCode::INTERNAL_SERVER_ERROR, format!("json error: {e}")),
            ApiError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg),
            ApiError::NoPolicyLoaded => (
                StatusCode::SERVICE_UNAVAILABLE,
                "no card policy loaded — set SPARK_CARD / SPARK_POLICY_SEED / SPARK_TOOL_ALLOWLIST".to_string(),
            ),
        };
        (status, body).into_response()
    }
}

// ── Request / response bodies ─────────────────────────────────────────────────

#[derive(Deserialize)]
pub struct SetupChallengeRequest {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Deserialize)]
pub struct SetupFinishRequest {
    pub user_id: String,
    pub credential: RegisterPublicKeyCredential,
}

#[derive(Deserialize)]
pub struct ApproveRequest {
    pub credential: PublicKeyCredential,
}

#[derive(Serialize)]
pub struct DenyResponse {
    pub denied: bool,
}

// ── Router ────────────────────────────────────────────────────────────────────

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/invoke", post(invoke))
        .route("/held", get(list_held))
        .route("/held/:id", get(get_held))
        .route("/receipts/:id", get(get_receipt))
        .route("/execution-history", get(execution_history))
        .route("/setup/challenge", post(setup_challenge))
        .route("/setup/finish", post(setup_finish))
        .route("/held/:id/challenge", post(held_challenge))
        .route("/held/:id/approve", post(held_approve))
        .route("/held/:id/deny", post(held_deny))
        .with_state(state)
        .layer(CorsLayer::permissive())
}

// ── Handlers ──────────────────────────────────────────────────────────────────

/// Liveness probe. The old `spark-gatekeeper-server` served `/health`; the port to
/// the compiled-gates binary dropped it, which broke health checks that expect it.
async fn health(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "service": "spark-gatekeeper",
        "version": env!("CARGO_PKG_VERSION"),
        "signer_key": state.signer.verifying_key_hex,
    }))
}

/// POST /invoke — the sidecar contract described in `sidecar.rs`.
///
/// An agent submits an action; the 7 gates run; the answer is exactly one of:
///   200  allowed  — forwarded to the tool bus (if one is configured)
///   202  held     — `{"hold_id": ...}`; escalated, awaiting human approval
///   403  denied   — the denial receipt
///
/// The card, policy seed and tool allowlist come from server state, never from
/// the request — a caller must not be able to choose the policy judging it.
async fn invoke(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ActionRequest>,
) -> Result<Response, ApiError> {
    let policy = state.policy.as_ref().ok_or(ApiError::NoPolicyLoaded)?;

    let action = Action {
        id: req.action_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
        session_id: req.session_id,
        kind: req.kind,
        tool: req.tool,
        payload: req.payload,
        acting_hash: req.acting_hash,
        initiated_at: Utc::now(),
    };
    let action_id = action.id.clone();
    // One id for one dispatch. A caller that retries sends a second request and gets
    // a second id, which is how the ledger distinguishes a replay from a retry that
    // actually happened. The gate itself never retries.
    let dispatch_id = Uuid::new_v4().to_string();

    // Admission control first: charge this caller against doors.invoke
    // before permissions, gates, hold queue or forwarding can spend anything.
    // The key is the caller's acting_hash claim (else session_id, else
    // "anonymous") — flood friction keyed per caller, not authentication.
    let caller_key = if !action.acting_hash.is_empty() {
        action.acting_hash.clone()
    } else if !action.session_id.is_empty() {
        action.session_id.clone()
    } else {
        "anonymous".to_string()
    };
    let ctx = GateContext {
        card: policy.card.clone(),
        policy_seed: policy.policy_seed.clone(),
        tool_allowlist: policy.tool_allowlist.clone(),
        session: req.session,
        action,
    };

    // The row every branch starts from: identifiers only, never card content or
    // payload. Each branch fills in its own outcome and reason.
    let base = || {
        NewEntry::new(action_id.clone(), "", "", "")
            .tool(ctx.action.tool.clone())
            .acting_hash(NewEntry::maybe(Some(ctx.action.acting_hash.clone())))
            .session_id(NewEntry::maybe(Some(ctx.action.session_id.clone())))
            .org_id(NewEntry::maybe(Some(policy.card.organization_id.clone())))
            .dispatch_id(Some(dispatch_id.clone()))
    };

    if let Err(refusal) = state.rate_limiter.check("invoke", &caller_key, Utc::now()) {
        let mut entry = base();
        entry.outcome = "refused".into();
        entry.reason_code = refusal.code.to_string();
        entry.reason = format!(
            "rate limit exceeded on door {} (limit {} per {}s); retry after {}s",
            refusal.door, refusal.limit, refusal.window_seconds, refusal.retry_after_seconds
        );
        state.record(entry);
        return Ok((
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({
                "status": "rate_limited",
                "action_id": action_id,
                "dispatch_id": dispatch_id,
                "reason_code": refusal.code,
                "door": refusal.door,
                "retry_after_seconds": refusal.retry_after_seconds,
                "limit": refusal.limit,
                "window_seconds": refusal.window_seconds,
            })),
        )
            .into_response());
    }

    // Permission scope first: does this tool exist, and was this card granted it?
    // Checked before the 7 gates so an undeclared name cannot borrow a gate trail,
    // and before any forward, so a refusal costs nothing and changes nothing. An
    // action with no tool (birth/think) is not scoped here: there is no tool to scope,
    // and the gates still judge it.
    if let Some(tool) = &ctx.action.tool {
        let decision = permissions::check(
            ToolPolicy::Loaded {
                catalogue: &policy.catalogue,
                granted: &policy.tool_allowlist,
            },
            tool,
        );
        if let Permission::Denied(receipt) = decision {
            let mut entry = base();
            entry.outcome = "refused".into();
            entry.reason_code = receipt.code.to_lowercase();
            entry.reason = receipt.reason.clone();
            entry.receipt_ref = Some(receipt.receipt_id.clone());
            state.record(entry);
            return Ok((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "status": "denied",
                    "action_id": action_id,
                    "dispatch_id": dispatch_id,
                    "reason": "permission",
                    "permission_receipt": receipt,
                })),
            )
                .into_response());
        }
    }

    match sidecar::dispatch(&state.gatekeeper, &ctx) {
        SidecarResponse::Forwarded { body } => {
            let forwarded =
                forward_to_tool_bus(&state.tool_bus_url, &body, state.forward_timeout).await;
            let (outcome, code, reason) = match &forwarded.failure {
                None => (
                    "allowed",
                    "tool_bus_ok".to_string(),
                    format!(
                        "the tool bus answered with status {}",
                        forwarded.status.unwrap_or(0)
                    ),
                ),
                Some(f) => ("failed", f.code.clone(), f.message.clone()),
            };
            let mut entry = base();
            entry.outcome = outcome.into();
            entry.reason_code = code;
            entry.reason = reason;
            state.record(entry);

            Ok((
                StatusCode::OK,
                Json(serde_json::json!({
                    "status": "allowed",
                    "action_id": action_id,
                    "dispatch_id": dispatch_id,
                    "tool_bus": state.tool_bus_url,
                    "forwarded": forwarded.failure.is_none(),
                    "forward_status": forwarded.status,
                    "failure": forwarded.failure,
                })),
            )
                .into_response())
        }
        SidecarResponse::Held { hold_id, reason } => {
            let mut entry = base();
            entry.outcome = "held".into();
            entry.reason_code = "escalated".into();
            entry.reason = reason;
            entry.hold_ref = Some(hold_id.clone());
            state.record(entry);
            Ok((
                StatusCode::ACCEPTED,
                Json(serde_json::json!({
                    "status": "held",
                    "action_id": action_id,
                    "dispatch_id": dispatch_id,
                    "hold_id": hold_id,
                })),
            )
                .into_response())
        }
        SidecarResponse::Denied { receipt_json } => {
            let receipt =
                serde_json::from_str(&receipt_json).unwrap_or(serde_json::Value::Null);
            let mut entry = base();
            entry.outcome = "refused".into();
            entry.reason_code = "gate_denied".into();
            entry.reason = receipt
                .pointer("/final_verdict/Deny/reason")
                .and_then(|v| v.as_str())
                .unwrap_or("the gates denied the action")
                .to_string();
            entry.receipt_ref = receipt
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            state.record(entry);
            Ok((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "status": "denied",
                    "action_id": action_id,
                    "dispatch_id": dispatch_id,
                    "receipt": receipt,
                })),
            )
                .into_response())
        }
        SidecarResponse::Failed { reason_code, reason } => {
            let mut entry = base();
            entry.outcome = "failed".into();
            entry.reason_code = reason_code.clone();
            entry.reason = reason.clone();
            state.record(entry);
            Ok((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "status": "failed",
                    "action_id": action_id,
                    "dispatch_id": dispatch_id,
                    "failure": { "code": reason_code, "message": reason },
                })),
            )
                .into_response())
        }
    }
}

/// What one forward attempt produced. Deliberately not `Result<(), String>`: a
/// generic error cannot tell an operator whether the bus was down, slow, or answered
/// something that was not HTTP, and those need different responses.
#[derive(Debug, Clone, Serialize)]
pub struct ForwardFailure {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct ForwardResult {
    pub status: Option<u16>,
    pub failure: Option<ForwardFailure>,
}

impl ForwardResult {
    fn failed(code: &str, message: impl Into<String>) -> Self {
        Self {
            status: None,
            failure: Some(ForwardFailure {
                code: code.to_string(),
                message: message.into(),
            }),
        }
    }
}

/// Best-effort forward of an allowed action to the MCP tool bus.
///
/// Exactly one attempt, bounded by `timeout`. Retries are the caller's decision:
/// this process cannot know whether a timeout means "never ran" or "ran and the
/// answer was lost", and a silent second execution of a consequential tool is worse
/// than a named failure. The ledger records `attempt: 1` and one dispatch id per
/// request, which is the proof that a failure was not retried behind the caller's back.
async fn forward_to_tool_bus(bus: &str, body: &str, timeout: Duration) -> ForwardResult {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    if bus.is_empty() {
        return ForwardResult::failed(
            "no_tool_bus",
            "no tool bus configured (TOOL_BUS_URL unset), so the allowed action did not run",
        );
    }
    let hostport = bus.trim_start_matches("http://").trim_end_matches('/');
    let mut stream = match tokio::time::timeout(timeout, tokio::net::TcpStream::connect(hostport)).await {
        Err(_) => {
            return ForwardResult::failed(
                "downstream_timeout",
                format!("connecting to {hostport} exceeded {} ms", timeout.as_millis()),
            )
        }
        Ok(Err(e)) => {
            return ForwardResult::failed(
                "downstream_unreachable",
                format!("cannot connect to {hostport}: {e}"),
            )
        }
        Ok(Ok(s)) => s,
    };
    let req = format!(
        "POST /invoke HTTP/1.1\r\nHost: {hostport}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    match tokio::time::timeout(timeout, stream.write_all(req.as_bytes())).await {
        Err(_) => {
            return ForwardResult::failed(
                "downstream_timeout",
                format!("writing to {hostport} exceeded {} ms", timeout.as_millis()),
            )
        }
        Ok(Err(e)) => {
            return ForwardResult::failed(
                "downstream_write_failed",
                format!("the connection to {hostport} failed while writing: {e}"),
            )
        }
        Ok(Ok(())) => {}
    }

    // Read until the header block ends. A body is not required: a 204 is a valid
    // answer, and this layer does not reinterpret the bus's payload.
    let read = async {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 2048];
        loop {
            let n = stream.read(&mut chunk).await?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
                break;
            }
        }
        Ok::<Vec<u8>, std::io::Error>(buf)
    };
    let head = match tokio::time::timeout(timeout, read).await {
        Err(_) => {
            return ForwardResult::failed(
                "downstream_timeout",
                format!("the tool bus did not answer within {} ms", timeout.as_millis()),
            )
        }
        Ok(Err(e)) => {
            return ForwardResult::failed(
                "downstream_unreachable",
                format!("the connection to {hostport} failed while reading: {e}"),
            )
        }
        Ok(Ok(buf)) => buf,
    };

    let text = String::from_utf8_lossy(&head);
    let status_line = text.lines().next().unwrap_or("");
    let mut parts = status_line.split_whitespace();
    let protocol = parts.next().unwrap_or("");
    let code = parts.next().and_then(|s| s.parse::<u16>().ok());
    match (protocol.starts_with("HTTP/"), code) {
        (true, Some(code)) if (200..300).contains(&code) => ForwardResult {
            status: Some(code),
            failure: None,
        },
        (true, Some(code)) => ForwardResult::failed(
            "downstream_error_status",
            format!("the tool bus answered with status {code}"),
        ),
        _ => ForwardResult::failed(
            "downstream_malformed_result",
            "the tool bus answer had no HTTP status line",
        ),
    }
}

#[derive(Deserialize)]
pub struct HeldQuery {
    pub org: Option<String>,
}

async fn list_held(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HeldQuery>,
) -> Result<impl IntoResponse, ApiError> {
    let pending = state.gatekeeper.hold_queue.pending(q.org.as_deref())?;
    Ok(Json(pending))
}

async fn get_held(
    State(state): State<Arc<AppState>>,
    Path(hold_id): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    let all = state.gatekeeper.hold_queue.pending(None)?;
    let item = all
        .into_iter()
        .find(|h| h.id == hold_id)
        .ok_or(ApiError::NotFound)?;
    Ok(Json(item))
}

/// Begin approver passkey registration. Call once during initial setup.
async fn setup_challenge(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SetupChallengeRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let user_uuid = uuid::Uuid::new_v4();
    let (ccr, reg_state) = state.webauthn.start_passkey_registration(
        user_uuid,
        &body.user_id,
        &body.display_name,
        None,
    )?;
    state
        .reg_states
        .lock()
        .unwrap()
        .insert(body.user_id, reg_state);
    Ok(Json(ccr))
}

/// Complete registration and persist the passkey.
async fn setup_finish(
    State(state): State<Arc<AppState>>,
    Json(body): Json<SetupFinishRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let reg_state = state
        .reg_states
        .lock()
        .unwrap()
        .remove(&body.user_id)
        .ok_or_else(|| ApiError::BadRequest("no pending registration for that user_id".into()))?;
    let passkey = state
        .webauthn
        .finish_passkey_registration(&body.credential, &reg_state)?;
    let passkey_json = serde_json::to_string(&passkey)?;
    state
        .gatekeeper
        .hold_queue
        .store_approver_passkey(&passkey_json)?;
    Ok(StatusCode::OK)
}

/// Generate a WebAuthn challenge for a specific held operation.
/// The challenge is bound to hold_id; /held/:id/approve consumes it.
async fn held_challenge(
    State(state): State<Arc<AppState>>,
    Path(hold_id): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    // Verify the hold exists and is still pending.
    let pending = state.gatekeeper.hold_queue.pending(None)?;
    if !pending.iter().any(|h| h.id == hold_id) {
        return Err(ApiError::NotFound);
    }
    let passkey_json = state
        .gatekeeper
        .hold_queue
        .load_approver_passkey()?
        .ok_or(ApiError::NoPasskeyRegistered)?;
    let passkey: Passkey = serde_json::from_str(&passkey_json)?;
    let (rcr, auth_state) = state.webauthn.start_passkey_authentication(&[passkey])?;
    state
        .auth_states
        .lock()
        .unwrap()
        .insert(hold_id, auth_state);
    Ok(Json(rcr))
}

/// Verify the WebAuthn assertion, then atomically approve + mint receipt.
/// This is the no-bypass point: minting only happens after Rust verifies the ceremony.
async fn held_approve(
    State(state): State<Arc<AppState>>,
    Path(hold_id): Path<String>,
    Json(body): Json<ApproveRequest>,
) -> Result<impl IntoResponse, ApiError> {
    // Consume the challenge — one-time use prevents replay.
    let auth_state = state
        .auth_states
        .lock()
        .unwrap()
        .remove(&hold_id)
        .ok_or(ApiError::NoChallengeForHold)?;

    // Verify the ceremony. WebauthnError returned here means the assertion is invalid.
    let auth_result = state
        .webauthn
        .finish_passkey_authentication(&body.credential, &auth_state)?;

    // Update the stored passkey sign counter (prevents sign-counter rollback attacks).
    if let Some(passkey_json) = state.gatekeeper.hold_queue.load_approver_passkey()? {
        let mut passkey: Passkey = serde_json::from_str(&passkey_json)?;
        passkey.update_credential(&auth_result);
        let updated_json = serde_json::to_string(&passkey)?;
        state
            .gatekeeper
            .hold_queue
            .store_approver_passkey(&updated_json)?;
    }

    // Derive parent hash from the last signed receipt in the DB — the chain is
    // server-controlled, not client-supplied, so the caller cannot forge a link.
    let parent = state.gatekeeper.hold_queue.latest_receipt_body_hash()?;
    let parent_receipt_hash = parent.as_ref().map(|(_, h)| h.clone());
    let previous_receipt_id = parent.map(|(id, _)| id);

    // Approve and mint the base receipt. Read the hold first: once approved it is no
    // longer pending, and its identity still belongs in the ledger.
    let hold = state.gatekeeper.hold_queue.get_hold(&hold_id)?;
    let receipt = state
        .gatekeeper
        .hold_queue
        .approve(&hold_id, previous_receipt_id.clone())?
        .ok_or(ApiError::NotFound)?;

    // Sign to produce the GovernanceReceipt, then persist the signature fields.
    let governance_receipt = state.signer.sign(&receipt, parent_receipt_hash);
    let body_hash = ReceiptSigner::receipt_hash(&governance_receipt);
    state.gatekeeper.hold_queue.persist_receipt_signature(
        &governance_receipt.id,
        &governance_receipt.signer_key,
        &governance_receipt.signature,
        &body_hash,
        governance_receipt.parent_receipt_hash.as_deref(),
        previous_receipt_id.as_deref(),
    )?;

    if let Some(h) = &hold {
        let mut entry = history_for_hold(
            h,
            "allowed",
            "hold_approved",
            "a person approved the held action",
        );
        entry.receipt_ref = Some(governance_receipt.id.clone());
        state.record(entry);
    }

    Ok(Json(governance_receipt))
}

/// Fetch a signed GovernanceReceipt by id. Returns 404 if not found or unsigned.
/// The returned receipt is offline-verifiable: call ReceiptSigner::verify() with
/// signer_key=`signer_key` from /health or the known public key.
async fn get_receipt(
    State(state): State<Arc<AppState>>,
    Path(receipt_id): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    let receipt = state
        .gatekeeper
        .hold_queue
        .fetch_governance_receipt(&receipt_id)?
        .ok_or(ApiError::NotFound)?;
    Ok(Json(receipt))
}

#[derive(Deserialize)]
pub struct HistoryPageQuery {
    pub limit: Option<usize>,
    /// Exclusive: return rows with `seq` below this. Pass the last `seq` you saw.
    pub before: Option<i64>,
    pub tool: Option<String>,
    pub outcome: Option<String>,
}

/// GET /execution-history — the append-only ledger, newest first.
///
/// Read-only by construction: no route writes here, and the store refuses UPDATE
/// and DELETE. Rows carry identifiers and named reasons, never Card content or
/// payloads, so this page is safe to show an operator without a second redaction
/// pass.
async fn execution_history(
    State(state): State<Arc<AppState>>,
    Query(q): Query<HistoryPageQuery>,
) -> Result<impl IntoResponse, ApiError> {
    if let Some(outcome) = &q.outcome {
        if !OUTCOMES.contains(&outcome.as_str()) {
            return Err(ApiError::BadRequest(format!(
                "unknown outcome '{outcome}': expected one of {}",
                OUTCOMES.join(", ")
            )));
        }
    }
    let entries = state.history.list(&HistoryQuery {
        limit: q.limit,
        before_seq: q.before,
        tool: q.tool,
        outcome: q.outcome,
    })?;
    let latest_seq = state.history.latest_seq()?;
    Ok(Json(serde_json::json!({
        "entries": entries,
        "count": entries.len(),
        "latest_seq": latest_seq,
        "order": "seq_desc",
    })))
}

/// Deny a held operation. No ceremony required — denying is the safe path.
async fn held_deny(
    State(state): State<Arc<AppState>>,
    Path(hold_id): Path<String>,
) -> Result<impl IntoResponse, ApiError> {
    let denied = state.gatekeeper.hold_queue.deny(&hold_id)?;
    if denied {
        // A replay lands in the `else` branch (the hold is no longer pending) and
        // records nothing new: one decision, one row.
        if let Some(h) = state.gatekeeper.hold_queue.get_hold(&hold_id)? {
            state.record(history_for_hold(
                &h,
                "refused",
                "hold_denied",
                "a person denied the held action",
            ));
        }
        Ok(Json(DenyResponse { denied: true }))
    } else {
        Err(ApiError::NotFound)
    }
}

/// Ledger row for a hold decision, built from the stored hold rather than the
/// request body: a caller cannot describe itself into the record.
fn history_for_hold(
    hold: &HeldOperation,
    outcome: &str,
    reason_code: &str,
    reason: &str,
) -> NewEntry {
    let action: Option<Action> = serde_json::from_str(&hold.action_json).ok();
    NewEntry::new(hold.action_id.clone(), outcome, reason_code, reason)
        .tool(action.as_ref().and_then(|a| a.tool.clone()))
        .acting_hash(NewEntry::maybe(Some(hold.acting_hash.clone())))
        .session_id(NewEntry::maybe(
            action.as_ref().map(|a| a.session_id.clone()),
        ))
        .org_id(NewEntry::maybe(Some(hold.org_id.clone())))
        .hold_ref(Some(hold.id.clone()))
}
