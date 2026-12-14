/// Permission-scoped execution: deny by default, and prove each way it denies.
///
/// The three failures a permissive gate would produce, and the test for each:
///
///   - an UNDECLARED tool runs because "the allowlist must have meant something";
///   - a DECLARED tool runs for a card that was never granted it;
///   - a gate with NO POLICY allows everything, because absent read as "no restrictions".
///
/// Each refusal carries a receipt naming the tool and the reason, and the handler is
/// never entered. The handler that would prove otherwise is a `panic!`: if the
/// implementation ever called it first, the test would fail loudly rather than record
/// a side effect nobody noticed.
use spark_gatekeeper::permissions::{
    check, execute, Execution, Permission, ToolCatalogue, ToolPolicy, PERMISSION_RECEIPT_SCHEMA,
};
use spark_gatekeeper::types::ToolAllowlist;

const CATALOGUE: &str = include_str!("fixtures/tool_catalogue_v4.json");
const ALLOWLIST: &str = include_str!("fixtures/tool_allowlist_v4.json");

fn parts() -> (ToolCatalogue, ToolAllowlist) {
    (
        ToolCatalogue::from_json(CATALOGUE).expect("fixture catalogue must parse"),
        serde_json::from_str(ALLOWLIST).expect("fixture allowlist must parse"),
    )
}

fn policy<'a>(catalogue: &'a ToolCatalogue, granted: &'a ToolAllowlist) -> ToolPolicy<'a> {
    ToolPolicy::Loaded { catalogue, granted }
}

#[test]
fn an_undeclared_tool_is_refused_with_a_receipt_naming_the_tool_and_the_reason() {
    let (catalogue, granted) = parts();
    let receipt = match check(policy(&catalogue, &granted), "mcp.delete_everything") {
        Permission::Allowed => panic!("an undeclared tool must never be allowed"),
        Permission::Denied(receipt) => receipt,
    };
    assert_eq!(receipt.schema, PERMISSION_RECEIPT_SCHEMA);
    assert_eq!(receipt.code, "TOOL_UNDECLARED");
    assert_eq!(receipt.tool, "mcp.delete_everything");
    assert!(
        receipt.reason.contains("mcp.delete_everything"),
        "the receipt must name the tool: {}",
        receipt.reason
    );
    assert!(receipt.reason.contains("not declared"), "{}", receipt.reason);
    assert_eq!(receipt.policy, "loaded");
    assert_eq!(receipt.card_id.as_deref(), Some("dna_c1640d90"));
    assert!(!receipt.receipt_id.is_empty());
}

#[test]
fn a_declared_tool_that_was_not_granted_is_refused_before_the_handler_runs() {
    let (catalogue, granted) = parts();
    // email.bulk_send IS declared; this card was never granted it.
    assert!(catalogue.get("email.bulk_send").is_some());
    assert!(!granted.contains("email.bulk_send"));

    let outcome = execute(policy(&catalogue, &granted), "email.bulk_send", || {
        panic!("the handler ran for a tool the card was not granted")
    });
    match outcome {
        Execution::Executed(_) => panic!("execution should have been refused"),
        Execution::Refused(receipt) => {
            assert_eq!(receipt.code, "TOOL_NOT_GRANTED");
            assert!(receipt.reason.contains("email.bulk_send"), "{}", receipt.reason);
            assert!(receipt.reason.contains("not granted"), "{}", receipt.reason);
            assert_eq!(receipt.card_id.as_deref(), Some("dna_c1640d90"));
        }
    }
}

#[test]
fn a_refused_tool_leaves_no_side_effect_behind() {
    use std::cell::Cell;
    let (catalogue, granted) = parts();
    let calls = Cell::new(0);
    let outcome = execute(policy(&catalogue, &granted), "email.bulk_send", || {
        calls.set(calls.get() + 1)
    });
    assert!(matches!(outcome, Execution::Refused(_)));
    assert_eq!(calls.get(), 0, "the handler must not run on a refusal");
}

#[test]
fn with_no_policy_present_the_default_is_deny_not_allow() {
    let outcome = execute(ToolPolicy::Absent, "kb.search", || {
        panic!("no policy must not mean no restrictions")
    });
    match outcome {
        Execution::Executed(_) => panic!("absent policy must deny"),
        Execution::Refused(receipt) => {
            assert_eq!(receipt.code, "TOOL_NO_POLICY");
            assert_eq!(receipt.policy, "absent");
            assert!(receipt.card_id.is_none());
            assert!(receipt.reason.contains("refused rather than allowed"), "{}", receipt.reason);
        }
    }
}

#[test]
fn a_declared_and_granted_tool_runs_exactly_once() {
    use std::cell::Cell;
    let (catalogue, granted) = parts();
    let calls = Cell::new(0);
    let outcome = execute(policy(&catalogue, &granted), "kb.search", || {
        calls.set(calls.get() + 1);
        "answered"
    });
    match outcome {
        Execution::Executed(value) => assert_eq!(value, "answered"),
        Execution::Refused(receipt) => panic!("kb.search is declared and granted: {receipt:?}"),
    }
    assert_eq!(calls.get(), 1);
}

#[test]
fn an_empty_catalogue_denies_even_a_granted_tool() {
    let (_, granted) = parts();
    let empty = ToolCatalogue::empty();
    match check(policy(&empty, &granted), "kb.search") {
        Permission::Allowed => panic!("an empty catalogue must deny"),
        Permission::Denied(receipt) => {
            assert_eq!(receipt.code, "TOOL_UNDECLARED");
            assert!(receipt.reason.contains("0 declared"), "{}", receipt.reason);
        }
    }
}

#[test]
fn a_catalogue_that_cannot_be_read_faithfully_is_refused() {
    // Duplicate: one of the two would silently win.
    let dup = r#"{"tools":[{"tool":"a","purpose":"x","consequential":false},
                             {"tool":"a","purpose":"y","consequential":true}]}"#;
    assert!(ToolCatalogue::from_json(dup).is_err());

    // No purpose: a declaration nobody can review.
    let bare = r#"{"tools":[{"tool":"a","purpose":" ","consequential":false}]}"#;
    assert!(ToolCatalogue::from_json(bare).is_err());

    // Missing effect label is a parse error, not a default.
    let unlabelled = r#"{"tools":[{"tool":"a","purpose":"x"}]}"#;
    assert!(ToolCatalogue::from_json(unlabelled).is_err());

    // Unknown fields are refused rather than ignored: a typo in `granted` must not
    // silently produce a declaration with no grant semantics.
    let extra = r#"{"tools":[{"tool":"a","purpose":"x","consequential":false,"grant":true}]}"#;
    assert!(ToolCatalogue::from_json(extra).is_err());
}
