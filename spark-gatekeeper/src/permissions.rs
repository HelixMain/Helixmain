//! Permission-scoped tool execution. Deny by default, in three ways.
//!
//! The 7 gates answer "may this action happen under this card?". They do not answer
//! "does this tool exist, and was THIS card given it?". A card's tool allowlist is a
//! grant, and a grant is only meaningful against a declaration: without one, a typo or
//! an injected name in an allowlist would be an unknown tool that every gate waves
//! through, and the refusal would arrive later as a 404 from the tool bus — after the
//! action was already judged allowed.
//!
//! So a tool runs only when all three hold:
//!
//!   1. a policy is loaded            (no policy        → TOOL_NO_POLICY)
//!   2. the tool is DECLARED          (not declared     → TOOL_UNDECLARED)
//!   3. the card was GRANTED the tool (not granted      → TOOL_NOT_GRANTED)
//!
//! Every refusal is a receipt that names the tool and the reason, and the handler is
//! never entered. That last part is a type-level guarantee, not a convention:
//! [`execute`] only moves the handler into the `Allowed` branch, so a future refactor
//! cannot call it first and check afterwards.
//!
//! Effect (`consequential` vs read-only) is recorded, not enforced here. The gates and
//! the hold queue decide escalation; this module decides existence and grant. Keeping
//! those separate is what stops a permission check from quietly becoming a policy.

use crate::types::ToolAllowlist;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

pub const PERMISSION_RECEIPT_SCHEMA: &str = "helix.tool-permission/1";

#[derive(Debug, thiserror::Error)]
pub enum PermissionError {
    #[error("tool catalogue is not valid: {0}")]
    Invalid(String),
}

/// One tool the platform knows how to run.
///
/// All three fields are REQUIRED: a declaration without a stated effect is a
/// declaration someone will read as harmless.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ToolDeclaration {
    pub tool: String,
    pub purpose: String,
    /// True when the tool can change state a person cares about (spend, write,
    /// publish, call someone). Informational here; escalation stays with the gates.
    pub consequential: bool,
}

/// The declared tool set. Empty is a legitimate, loud state: it denies every tool.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolCatalogue {
    pub tools: Vec<ToolDeclaration>,
}

impl ToolCatalogue {
    pub fn empty() -> Self {
        Self { tools: Vec::new() }
    }

    /// Parse a catalogue fail-closed: unknown fields, duplicates, empty names and
    /// missing purposes are refused, because each of them turns a declaration into an
    /// accident waiting for a later reader.
    pub fn from_json(raw: &str) -> Result<Self, PermissionError> {
        let parsed: Self = serde_json::from_str(raw)
            .map_err(|e| PermissionError::Invalid(format!("did not parse: {e}")))?;
        let mut seen = HashSet::new();
        for tool in &parsed.tools {
            let name = tool.tool.trim();
            if name.is_empty() {
                return Err(PermissionError::Invalid("a declaration has an empty tool name".into()));
            }
            if tool.purpose.trim().is_empty() {
                return Err(PermissionError::Invalid(format!(
                    "tool '{name}' has no purpose; a declaration must say what it is for"
                )));
            }
            if !seen.insert(name.to_string()) {
                return Err(PermissionError::Invalid(format!(
                    "tool '{name}' is declared twice; one of the two would silently win"
                )));
            }
        }
        Ok(parsed)
    }

    pub fn get(&self, tool: &str) -> Option<&ToolDeclaration> {
        self.tools.iter().find(|d| d.tool == tool)
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }
}

/// What the gate knows about a call. `Absent` is a first-class state, not a panic and
/// not an allow: a gate that was started without a policy must say so per call.
#[derive(Debug, Clone, Copy)]
pub enum ToolPolicy<'a> {
    Loaded { catalogue: &'a ToolCatalogue, granted: &'a ToolAllowlist },
    Absent,
}

/// A refusal is a receipt, because a refusal nobody can show a customer is a rumour.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PermissionReceipt {
    pub schema: String,
    pub receipt_id: String,
    pub tool: String,
    /// Stable, machine-readable: TOOL_NO_POLICY | TOOL_UNDECLARED | TOOL_NOT_GRANTED
    pub code: String,
    /// One sentence, safe to show a person: it names the tool and never a secret.
    pub reason: String,
    /// loaded | absent — which state the decision was made in.
    pub policy: String,
    pub card_id: Option<String>,
    pub at: DateTime<Utc>,
}

impl PermissionReceipt {
    fn deny(policy: ToolPolicy<'_>, tool: &str, code: &str, reason: String) -> Self {
        let (policy_state, card_id) = match policy {
            ToolPolicy::Loaded { granted, .. } => ("loaded", Some(granted.card_id.clone())),
            ToolPolicy::Absent => ("absent", None),
        };
        Self {
            schema: PERMISSION_RECEIPT_SCHEMA.to_string(),
            receipt_id: Uuid::new_v4().to_string(),
            tool: tool.to_string(),
            code: code.to_string(),
            reason,
            policy: policy_state.to_string(),
            card_id,
            at: Utc::now(),
        }
    }
}

#[derive(Debug)]
pub enum Permission {
    Allowed,
    Denied(PermissionReceipt),
}

/// The whole decision. Public so a caller can report it without executing anything.
pub fn check(policy: ToolPolicy<'_>, tool: &str) -> Permission {
    match policy {
        ToolPolicy::Absent => Permission::Denied(PermissionReceipt::deny(
            policy,
            tool,
            "TOOL_NO_POLICY",
            format!(
                "no tool permission policy is loaded, so '{tool}' is refused rather than allowed"
            ),
        )),
        ToolPolicy::Loaded { catalogue, granted } => {
            if catalogue.get(tool).is_none() {
                return Permission::Denied(PermissionReceipt::deny(
                    policy,
                    tool,
                    "TOOL_UNDECLARED",
                    format!(
                        "tool '{tool}' is not declared in the tool catalogue ({} declared)",
                        catalogue.len()
                    ),
                ));
            }
            if !granted.contains(tool) {
                return Permission::Denied(PermissionReceipt::deny(
                    policy,
                    tool,
                    "TOOL_NOT_GRANTED",
                    format!(
                        "tool '{tool}' is declared but not granted to card '{}'",
                        granted.card_id
                    ),
                ));
            }
            Permission::Allowed
        }
    }
}

/// The outcome of a scoped execution.
#[derive(Debug)]
pub enum Execution<T> {
    Executed(T),
    Refused(PermissionReceipt),
}

/// Run `handler` only if the permission check allows it.
///
/// The handler is an `FnOnce` moved into the allowed branch exclusively, so "refused
/// before any handler runs" is enforced by the compiler rather than by care.
pub fn execute<T, F>(policy: ToolPolicy<'_>, tool: &str, handler: F) -> Execution<T>
where
    F: FnOnce() -> T,
{
    match check(policy, tool) {
        Permission::Allowed => Execution::Executed(handler()),
        Permission::Denied(receipt) => Execution::Refused(receipt),
    }
}
