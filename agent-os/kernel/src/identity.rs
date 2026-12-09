//! sid/0.1 and the unified sid/0.2 identity verification — the kernel's own
//! implementation.
//!
//! The third implementation of the verifier (after Python and TypeScript in
//! github.com/cryptonomicsed-byte/sid), kept rule for rule with
//! `spec/sid-0.2.md` there and tested against the same shared vectors. The
//! kernel never takes another component's word that an identity is trusted:
//! it re-verifies.
//!
//! Two verdicts. `ok` means well formed and internally consistent; `trusted`
//! additionally means the issuer's signature verified under a trust anchor the
//! kernel was configured with, the agent is `live`, and (when the caller knows
//! the newest version) this is that version. The kernel acts only on
//! `trusted`.

use std::collections::HashSet;

use regex::Regex;
use serde_json::{json, Map, Value};

use crate::canonical::{canonical_json, hash_without, sha256_hex};
use crate::sigs;

pub const FORMAT: &str = "sid/0.2";
pub const RUNTIME_FORMAT: &str = "sid-runtime/0.2";
pub const LEGACY_FORMAT: &str = "sid/0.1";
/// sid/0.1 acting keys.
const ACTING_KEYS_0_1: [&str; 5] = ["identity", "capabilities", "memory", "lifecycle", "status"];
/// Unified sid/0.2 adds `character`, `bindings` (hashed contact/payment references)
/// and `keys` (typed public keys with proof of possession). Absent keys are skipped.
const ACTING_KEYS_0_2: [&str; 8] =
    ["identity", "capabilities", "memory", "lifecycle", "status", "character", "bindings", "keys"];
const STATUSES: [&str; 4] = ["cast", "live", "suspended", "retired"];
const UNHASHED: [&str; 2] = ["hash", "proof"];
const ENDPOINT_TYPES: [&str; 6] = ["nostr", "meshenger-lan", "sip", "a2a", "mcp", "https"];
const SECRET_KEYS: [&str; 6] = ["seed", "mnemonic", "private_key", "nsec", "secret", "secret_key"];

fn key_alg(kind: &str) -> Option<&'static str> {
    match kind {
        "nostr" => Some("bip340"),
        "meshenger" => Some("ed25519"),
        _ => None,
    }
}

fn endpoint_key_type(kind: &str) -> Option<&'static str> {
    match kind {
        "nostr" => Some("nostr"),
        "meshenger-lan" => Some("meshenger"),
        _ => None,
    }
}

struct Patterns {
    hex64: Regex,
    hex128: Regex,
    id: Regex,
    slug: Regex,
    time: Regex,
}

fn patterns() -> &'static Patterns {
    use std::sync::OnceLock;
    static P: OnceLock<Patterns> = OnceLock::new();
    P.get_or_init(|| Patterns {
        hex64: Regex::new(r"^[0-9a-f]{64}$").unwrap(),
        hex128: Regex::new(r"^[0-9a-f]{128}$").unwrap(),
        id: Regex::new(r"^sid_[a-z0-9][a-z0-9-]*$").unwrap(),
        slug: Regex::new(r"^[a-z0-9][a-z0-9-]*$").unwrap(),
        time: Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$").unwrap(),
    })
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Verdict {
    pub ok: bool,
    pub trusted: bool,
    pub errors: Vec<String>,
    pub untrusted: Vec<String>,
    /// The chain link: None for v1, "verified" when the previous version was
    /// supplied (and the link holds), "unchecked" when it was not supplied.
    pub chain: Option<String>,
    /// `time.anchored == true` on the document.
    pub anchored: bool,
}

#[derive(Debug, Default, Clone)]
pub struct VerifyOptions<'a> {
    /// Trust anchors: `{"issuers": {id: {"keys": [...]}}}`. Never read from a certificate.
    pub trust: Option<&'a Value>,
    pub previous: Option<&'a Value>,
    /// `{"version", "hash"}` of the newest version the caller knows.
    pub head: Option<&'a Value>,
    /// Treat an unanchored document as untrusted.
    pub require_anchor: bool,
}

// ── small JSON helpers ───────────────────────────────────────────────────────
fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(key))
}
fn gstr<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    get(v, key).and_then(Value::as_str)
}
fn is_int(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Number(n)) if n.is_i64() || n.is_u64())
}
fn int(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_i64)
}
fn is_time(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).map_or(false, |s| patterns().time.is_match(s))
}
fn is_obj(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)))
}
fn is_hex64(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).map_or(false, |s| patterns().hex64.is_match(s))
}
fn nonempty_str(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).map_or(false, |s| !s.is_empty())
}
/// Python's `cert.get(k) == value` for strings and null.
fn same(a: Option<&Value>, b: Option<&Value>) -> bool {
    a.unwrap_or(&Value::Null) == b.unwrap_or(&Value::Null)
}

fn body(doc: &Value) -> Value {
    let mut out = Map::new();
    if let Some(m) = doc.as_object() {
        for (k, v) in m {
            if !UNHASHED.contains(&k.as_str()) && !k.starts_with('_') {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    Value::Object(out)
}

pub fn acting_hash(cert: &Value) -> String {
    let keys: &[&str] = if gstr(cert, "format") == Some(FORMAT) { &ACTING_KEYS_0_2 } else { &ACTING_KEYS_0_1 };
    let mut acting = Map::new();
    for k in keys {
        if let Some(v) = get(cert, k) {
            acting.insert(k.to_string(), v.clone());
        }
    }
    sha256_hex(&canonical_json(&Value::Object(acting)).unwrap_or_default())
}

/// Hash of a certificate or runtime statement: everything except hash, proof and "_" keys.
pub fn sid_hash(doc: &Value) -> String {
    hash_without(doc, &UNHASHED).unwrap_or_default()
}

pub fn issue_message(format: &str, doc_hash: &str) -> String {
    format!("{format}\nissue\n{doc_hash}")
}

fn find_secrets(node: &Value, path: &str, out: &mut Vec<String>) {
    match node {
        Value::Object(map) => {
            for (k, v) in map {
                let here = if path.is_empty() { k.clone() } else { format!("{path}.{k}") };
                if SECRET_KEYS.contains(&k.as_str()) {
                    out.push(here.clone());
                }
                find_secrets(v, &here, out);
            }
        }
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                find_secrets(v, &format!("{path}[{i}]"), out);
            }
        }
        _ => {}
    }
}

// ── the certificate: structural rules (sid.py in the sid repo) ──────────────
const SUPPORTED_PROFILES: [&str; 3] = ["eco", "studio/agency", "game/npc"];
/// profile name -> the top-level fields that need it declared
const PROFILE_FIELDS: [(&str, &[&str]); 3] =
    [("eco", &["eco"]), ("studio/agency", &["studio"]), ("game/npc", &["npc"])];
const CHARACTER_HASH_FIELDS: [&str; 2] = ["manifest_hash", "voice_profile_hash"];
const BINDING_KINDS: [&str; 2] = ["contact", "payment"];
/// sid/0.1 secret names (its check is shallow: genesis and identity only).
const SECRETS_0_1: [&str; 5] = ["seed", "mnemonic", "private_key", "nsec", "secret"];

/// The message a key signs to prove possession:
/// `sid/0.2\nbind\n<sid id>\n<key id>\n<alg>\n<public_key>`.
pub fn key_message(sid_id: &str, key: &Value) -> String {
    let field = |k: &str| match get(key, k) {
        // String(undefined) in TypeScript; JSON null also reads as missing there.
        None | Some(Value::Null) => "undefined".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    format!("{FORMAT}\nbind\n{sid_id}\n{}\n{}\n{}", field("id"), field("alg"), field("public_key"))
}

/// String(v) as TypeScript would print it, so messages match exactly.
fn js_str(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// Every forbidden key name found anywhere inside a section (nested included).
fn forbidden_leaves(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Array(items) => items.iter().for_each(|x| forbidden_leaves(x, out)),
        Value::Object(map) => {
            for (k, val) in map {
                if SECRETS_0_1.contains(&k.as_str()) {
                    out.push(k.clone());
                } else {
                    forbidden_leaves(val, out);
                }
            }
        }
        _ => {}
    }
}

fn validate_keys(sid_id: Option<&Value>, keys: &Value, errors: &mut Vec<String>) {
    let p = patterns();
    let Some(keys) = keys.as_array() else {
        errors.push("keys must be an array".into());
        return;
    };
    let sid_text = match sid_id {
        None | Some(Value::Null) => "undefined".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    let mut seen: HashSet<String> = HashSet::new();
    for (i, k) in keys.iter().enumerate() {
        let w = format!("keys[{i}]");
        if !k.is_object() {
            errors.push(format!("{w} must be an object"));
            continue;
        }
        match gstr(k, "id").filter(|s| p.slug.is_match(s)) {
            None => errors.push(format!("{w}.id must be a slug")),
            Some(id) => {
                if !seen.insert(id.to_string()) {
                    errors.push(format!("{w}.id {id} is used twice"));
                }
            }
        }
        let t = gstr(k, "type");
        if !t.map_or(false, |s| p.slug.is_match(s)) {
            errors.push(format!("{w}.type must be a slug"));
        }
        let alg = gstr(k, "alg");
        if !alg.map_or(false, |a| sigs::ALGS.contains(&a)) {
            errors.push(format!("{w}.alg must be one of {}", sigs::ALGS.join("|")));
        } else if let Some(required) = t.and_then(key_alg) {
            if Some(required) != alg {
                errors.push(format!("{w}: a {} key must use {required}", t.unwrap()));
            }
        }
        if !is_hex64(get(k, "public_key")) {
            errors.push(format!("{w}.public_key must be 64-hex"));
        }
        if !is_time(get(k, "added_at")) {
            errors.push(format!("{w}.added_at must be RFC 3339 UTC"));
        }
        if let Some(purposes) = get(k, "purposes").filter(|v| !v.is_null()) {
            if !purposes.as_array().map_or(false, |a| a.iter().all(Value::is_string)) {
                errors.push(format!("{w}.purposes must be an array of strings"));
            }
        }
        match gstr(k, "proof").filter(|s| p.hex128.is_match(s)) {
            None => errors.push(format!("{w}.proof must be a 128-hex signature")),
            Some(proof) => {
                let alg_text = alg.unwrap_or("None");
                let key_text = gstr(k, "public_key").unwrap_or("None");
                if !sigs::verify(alg_text, key_text, &key_message(&sid_text, k), proof) {
                    errors.push(format!("{w}: proof of possession does not verify"));
                }
            }
        }
    }
}

fn validate_character(c: &Value, errors: &mut Vec<String>) {
    if !c.is_object() {
        errors.push("character must be an object".into());
        return;
    }
    if !is_int(get(c, "genome_version")) || int(get(c, "genome_version")).map_or(true, |n| n < 1) {
        errors.push("character.genome_version must be a positive integer".into());
    }
    if !is_hex64(get(c, "genome_hash")) {
        errors.push("character.genome_hash must be 64-hex".into());
    }
    for k in CHARACTER_HASH_FIELDS {
        if let Some(v) = get(c, k).filter(|v| !v.is_null()) {
            if !is_hex64(Some(v)) {
                errors.push(format!("character.{k} must be 64-hex"));
            }
        }
    }
    if let Some(rb) = get(c, "renderer_bindings").filter(|v| !v.is_null()) {
        match rb.as_object() {
            None => errors.push("character.renderer_bindings must be an object".into()),
            Some(m) => {
                for (name, h) in m {
                    if !is_hex64(Some(h)) {
                        errors.push(format!("character.renderer_bindings.{name} must be 64-hex"));
                    }
                }
            }
        }
    }
    if let Some(v) = get(c, "reference_sheet_hashes") {
        match v.as_array() {
            None => errors.push("character.reference_sheet_hashes must be an array of 64-hex hashes".into()),
            Some(items) => {
                for (i, h) in items.iter().enumerate() {
                    if !is_hex64(Some(h)) {
                        errors.push(format!("character.reference_sheet_hashes[{i}] must be 64-hex"));
                    }
                }
            }
        }
    }
}

fn validate_bindings(b: &Value, errors: &mut Vec<String>) {
    let Some(map) = b.as_object() else {
        errors.push("bindings must be an object".into());
        return;
    };
    for kind in BINDING_KINDS {
        let Some(refs) = map.get(kind) else { continue };
        let Some(refs) = refs.as_array() else {
            errors.push(format!("bindings.{kind} must be an array of binding references"));
            continue;
        };
        for (i, r) in refs.iter().enumerate() {
            if !r.is_object() {
                errors.push(format!("bindings.{kind}[{i}] must be an object"));
                continue;
            }
            if !nonempty_str(get(r, "kind")) {
                errors.push(format!("bindings.{kind}[{i}].kind must be a non-empty string"));
            }
            if !is_hex64(get(r, "hash")) {
                errors.push(format!("bindings.{kind}[{i}].hash must be 64-hex"));
            }
            if let Some(pv) = get(r, "provider").filter(|v| !v.is_null()) {
                if !pv.is_string() {
                    errors.push(format!("bindings.{kind}[{i}].provider must be a string"));
                }
            }
        }
    }
}

fn validate_profiles(cert: &Value, errors: &mut Vec<String>) {
    let p = get(cert, "profiles");
    if let Some(p) = p {
        match p.as_object() {
            None => errors.push("profiles must be an object".into()),
            Some(m) => {
                if m.is_empty() {
                    errors.push("profiles must declare at least one profile".into());
                }
                for (name, decl) in m {
                    if !SUPPORTED_PROFILES.contains(&name.as_str()) {
                        errors.push(format!("unknown profile \"{name}\""));
                        continue;
                    }
                    if !decl.is_object() || !nonempty_str(get(decl, "version")) {
                        errors.push(format!("profiles.{name}.version is required"));
                    }
                }
            }
        }
    }
    for (profile, fields) in PROFILE_FIELDS {
        let declared = p.and_then(|p| get(p, profile)).map_or(false, Value::is_object);
        for field in fields {
            if get(cert, field).is_some() && !declared {
                errors.push(format!("profile-specific field \"{field}\" requires declared profile \"{profile}\""));
            }
        }
    }
}

fn issuer_shape_ok(iss: Option<&Value>) -> bool {
    iss.map_or(false, |i| i.is_object() && nonempty_str(get(i, "id")) && nonempty_str(get(i, "kid")))
}

fn proof_shape_ok(pr: Option<&Value>) -> bool {
    let p = patterns();
    pr.map_or(false, |pf| {
        pf.is_object()
            && gstr(pf, "alg").map_or(false, |a| sigs::ALGS.contains(&a))
            && gstr(pf, "signature").map_or(false, |s| p.hex128.is_match(s))
    })
}

/// Structural verification of a sid/0.1 or sid/0.2 certificate (well formed and
/// internally consistent). Trust is decided by [`verify_sid`].
fn structural(cert: &Value, previous: Option<&Value>) -> Vec<String> {
    let mut errors: Vec<String> = vec![];
    let p = patterns();
    macro_rules! add {
        ($($arg:tt)*) => { errors.push(format!($($arg)*)) };
    }
    let fmt = gstr(cert, "format");
    let is_02 = fmt == Some(FORMAT);
    let has_prev = previous.map_or(false, Value::is_object);

    if !matches!(fmt, Some(FORMAT) | Some(LEGACY_FORMAT)) {
        add!("format must be one of {LEGACY_FORMAT}, {FORMAT}");
    }
    if !gstr(cert, "id").map_or(false, |s| p.id.is_match(s)) {
        add!("id must match sid_<slug>");
    }
    let version = int(get(cert, "version"));
    if !is_int(get(cert, "version")) || version.map_or(true, |v| v < 1) {
        add!("version must be an integer >= 1");
    }
    if !gstr(cert, "status").map_or(false, |s| STATUSES.contains(&s)) {
        add!("status must be cast|live|suspended|retired");
    }
    if !nonempty_str(get(cert, "born_at")) {
        add!("born_at is required");
    }

    match get(cert, "identity") {
        Some(ident) if ident.is_object() => {
            if gstr(ident, "type") != Some("agent") {
                add!("identity.type must be \"agent\"");
            }
            // sid/0.1: the Odu fields are required. sid/0.2: optional, but
            // all-or-nothing and still consistent.
            let prim = get(ident, "odu_primary");
            let sec = get(ident, "odu_secondary");
            let odu_present = ["odu_primary", "odu_secondary", "odu_link"]
                .iter()
                .any(|k| get(ident, k).map_or(false, |v| !v.is_null()));
            let in_range = |v: Option<&Value>| is_int(v) && int(v).map_or(false, |n| (0..=255).contains(&n));
            if !is_02 || odu_present {
                if !in_range(prim) {
                    add!("identity.odu_primary must be 0-255");
                }
                if !in_range(sec) {
                    add!("identity.odu_secondary must be 0-255");
                }
                if is_int(prim) && is_int(sec) {
                    let expected = (int(prim).unwrap() << 8) | int(sec).unwrap();
                    if int(get(ident, "odu_link")) != Some(expected) {
                        add!("identity.odu_link {} != (odu_primary<<8|odu_secondary) {expected}", js_str(get(ident, "odu_link")));
                    }
                }
            }
            if let Some(cal) = get(ident, "calabash").filter(|v| !v.is_null()) {
                if !cal.is_object() {
                    add!("identity.calabash must be an object");
                } else {
                    if !["id", "top", "bottom"].iter().all(|k| is_int(get(cal, k))) {
                        add!("identity.calabash id/top/bottom must be integers");
                    } else if (int(get(cal, "id")), int(get(cal, "top")), int(get(cal, "bottom")))
                        != (int(get(ident, "odu_link")), int(prim), int(sec))
                    {
                        add!(
                            "identity.calabash {}/{}/{} disagrees with the Odu fields {}/{}/{}",
                            int(get(cal, "id")).unwrap(), int(get(cal, "top")).unwrap(), int(get(cal, "bottom")).unwrap(),
                            js_str(get(ident, "odu_link")), js_str(prim), js_str(sec)
                        );
                    }
                    if !nonempty_str(get(cal, "vessel")) {
                        add!("identity.calabash.vessel must name one of the 16 Action Vessels");
                    }
                }
            }
        }
        _ => add!("identity is required"),
    }

    if is_02 {
        if let Some(c) = get(cert, "character") {
            validate_character(c, &mut errors);
        }
        if let Some(b) = get(cert, "bindings") {
            validate_bindings(b, &mut errors);
        }
        validate_profiles(cert, &mut errors);
        verify_02(cert, previous.filter(|v| v.is_object()), &mut errors);
    } else if has_prev && gstr(previous.unwrap(), "format") == Some(FORMAT) {
        add!("a sid/0.1 version cannot follow a sid/0.2 version");
    }

    match gstr(cert, "hash") {
        Some(h) if p.hex64.is_match(h) => {
            if sid_hash_for_format(cert) != h {
                add!("hash does not match the canonical body");
            }
        }
        _ => add!("hash must be 64-hex"),
    }
    match gstr(cert, "acting_hash") {
        Some(a) if p.hex64.is_match(a) => {
            if acting_hash(cert) != a {
                add!("acting_hash does not match the acting keys");
            }
        }
        _ => add!("acting_hash must be 64-hex"),
    }

    if version == Some(1) {
        if get(cert, "previous_version").map_or(false, |v| !v.is_null()) {
            add!("v1 must have previous_version = null");
        }
        if !matches!(get(cert, "previous_hash"), None | Some(Value::Null)) && gstr(cert, "previous_hash") != Some("none") {
            add!("v1 must have previous_hash = \"none\"");
        }
    } else if let Some(v) = version {
        if int(get(cert, "previous_version")) != Some(v - 1) {
            add!("previous_version must be version - 1");
        }
        if !gstr(cert, "previous_hash").map_or(false, |h| p.hex64.is_match(h)) {
            add!("previous_hash must be 64-hex for v>1");
        }
    }

    if has_prev {
        let prev = previous.unwrap();
        if !same(get(cert, "previous_hash"), get(prev, "hash")) {
            add!("previous_hash does not match the hash of the supplied previous version");
        }
        if version != Some(int(get(prev, "version")).unwrap_or(0) + 1) {
            add!("version is not previous.version + 1");
        }
    }

    let life = get(cert, "lifecycle");
    if let Some(l) = life.filter(|l| l.is_object()) {
        if let Some(state) = get(l, "state").filter(|s| !s.is_null()) {
            if Some(state) != get(cert, "status") {
                add!("lifecycle.state must equal status");
            }
        }
    }

    if let Some(t) = get(cert, "time").filter(|t| t.is_object()) {
        if get(t, "anchored") == Some(&Value::Bool(true)) {
            let proof_present = get(t, "ots_proof").map_or(false, |v| v.as_str().map_or(!v.is_null(), |s| !s.is_empty()));
            if !proof_present {
                add!("time.anchored = true requires time.ots_proof");
            }
            if gstr(t, "ots_status") != Some("complete") {
                add!("time.anchored = true requires time.ots_status = \"complete\"");
            }
            if gstr(t, "clock_source") != Some("okf") {
                add!("time.anchored = true requires time.clock_source = \"okf\"");
            }
        }
        if let Some(cal) = get(t, "calendar").filter(|v| !v.is_null()) {
            if !cal.is_object() {
                add!("time.calendar must be an object");
            } else {
                for k in ["epoch", "cycle", "phase"] {
                    if !int(get(cal, k)).map_or(false, |n| n >= 0) {
                        add!("time.calendar.{k} must be a non-negative integer");
                    }
                }
            }
        }
    }

    for forbidden in SECRETS_0_1 {
        for section in ["genesis", "identity"] {
            if get(cert, section).and_then(Value::as_object).map_or(false, |m| m.contains_key(forbidden)) {
                add!("{section} must not carry {forbidden}");
            }
        }
    }
    // sid/0.2: no key material anywhere in character or bindings either.
    if is_02 {
        for section in ["character", "bindings"] {
            let mut leaves = vec![];
            if let Some(v) = get(cert, section) {
                forbidden_leaves(v, &mut leaves);
            }
            for leaf in leaves {
                add!("{section} must not carry {leaf}");
            }
        }
    }
    errors
}

/// The structural rules sid/0.2 adds (only the shape of `issuer`/`proof`).
fn verify_02(cert: &Value, previous: Option<&Value>, errors: &mut Vec<String>) {
    let i = get(cert, "identity").filter(|i| i.is_object());
    if let Some(i) = i {
        if !nonempty_str(get(i, "name")) {
            errors.push("identity.name is required".into());
        }
        if let Some(par) = get(i, "parent").filter(|v| !v.is_null()) {
            if !par.as_str().map_or(false, |s| patterns().id.is_match(s)) {
                errors.push("identity.parent must be a sid id or null".into());
            }
        }
    }
    if !is_time(get(cert, "born_at")) {
        errors.push("born_at must be RFC 3339 UTC (YYYY-MM-DDTHH:MM:SSZ)".into());
    }
    if !is_time(get(cert, "updated")) {
        errors.push("updated must be RFC 3339 UTC (YYYY-MM-DDTHH:MM:SSZ)".into());
    } else if is_time(get(cert, "born_at")) && gstr(cert, "updated") < gstr(cert, "born_at") {
        errors.push("updated must not be before born_at".into());
    }

    let life = get(cert, "lifecycle");
    match life.filter(|l| l.is_object()) {
        None => errors.push("lifecycle is required".into()),
        Some(l) => {
            if get(l, "state").is_none() {
                errors.push("lifecycle.state is required".into());
            }
            let h = get(l, "history");
            let bad = match h {
                None => false,
                Some(Value::Array(h)) => h.iter().any(|e| {
                    !(e.is_object() && gstr(e, "state").map_or(false, |s| STATUSES.contains(&s)) && is_time(get(e, "at")))
                }),
                Some(_) => true,
            };
            if bad {
                errors.push("lifecycle.history must be an array of {state, at}".into());
            }
        }
    }

    if get(cert, "issuer").is_some() || get(cert, "proof").is_some() {
        let iss = get(cert, "issuer");
        if !issuer_shape_ok(iss) {
            errors.push("issuer must be {id, kid}".into());
        }
        if !proof_shape_ok(get(cert, "proof")) {
            errors.push("proof must be {alg, signature} with a supported alg and a 128-hex signature".into());
        }
        if iss.map_or(false, Value::is_object) {
            if let Some(ii) = i.and_then(|i| gstr(i, "issuer")).filter(|s| !s.is_empty()) {
                if Some(ii) != gstr(iss.unwrap(), "id") {
                    errors.push("identity.issuer must equal issuer.id when both are present".into());
                }
            }
        }
    }

    if let Some(keys) = get(cert, "keys") {
        validate_keys(get(cert, "id"), keys, errors);
    }

    let mut secrets = vec![];
    find_secrets(&body(cert), "", &mut secrets);
    for path in secrets {
        errors.push(format!("{path} must not be present: a SID carries no secrets"));
    }

    if let Some(prev) = previous {
        if !same(get(prev, "id"), get(cert, "id")) {
            errors.push("id differs from the previous version".into());
        }
        if !same(get(prev, "born_at"), get(cert, "born_at")) {
            errors.push("born_at differs from the previous version".into());
        }
        if gstr(prev, "status") == Some("retired") {
            errors.push("the previous version is retired; nothing may follow it".into());
        }
        if get(prev, "issuer").map_or(false, Value::is_object) {
            if !get(cert, "issuer").map_or(false, Value::is_object) {
                errors.push("a signed chain cannot drop its issuer".into());
            } else if !same(get(cert, "issuer").and_then(|i| get(i, "id")), get(prev, "issuer").and_then(|i| get(i, "id"))) {
                errors.push("issuer.id differs from the previous version".into());
            }
        }
        if is_time(get(prev, "updated")) && is_time(get(cert, "updated")) && gstr(cert, "updated") < gstr(prev, "updated") {
            errors.push("updated is before the previous version's".into());
        }
        let hist = |d: &Value| -> Vec<Value> {
            get(d, "lifecycle").and_then(|l| get(l, "history")).and_then(Value::as_array).cloned().unwrap_or_default()
        };
        let ph = hist(prev);
        let ch = hist(cert);
        if ph.len() > ch.len() || ph.iter().zip(ch.iter()).any(|(a, b)| a != b) {
            errors.push("lifecycle.history does not extend the previous version's history".into());
        }
    }
}

/// sid.sid_hash: canonical hash, except that for sid/0.2 the issuer's `proof`
/// is left out (it signs this hash).
fn sid_hash_for_format(cert: &Value) -> String {
    if gstr(cert, "format") == Some(FORMAT) && get(cert, "proof").is_some() {
        hash_without(cert, &["hash", "proof"]).unwrap_or_default()
    } else {
        hash_without(cert, &["hash"]).unwrap_or_default()
    }
}

// ── issuer authority ─────────────────────────────────────────────────────────
struct IssuerCheck {
    errors: Vec<String>,
    untrusted: Vec<String>,
    verified: bool,
}

fn issuer_check(doc: &Value, trust: Option<&Value>, signed_at: Option<&Value>) -> IssuerCheck {
    let mut r = IssuerCheck { errors: vec![], untrusted: vec![], verified: false };
    let p = patterns();
    let issuer = get(doc, "issuer");
    let proof = get(doc, "proof");
    let issuer_ok = issuer.map_or(false, |i| is_obj(Some(i)) && nonempty_str(get(i, "id")) && nonempty_str(get(i, "kid")));
    if !issuer_ok {
        r.errors.push("issuer must be {id, kid}".into());
        return r;
    }
    let issuer = issuer.unwrap();
    let proof_ok = proof.map_or(false, |pf| {
        is_obj(Some(pf))
            && gstr(pf, "alg").map_or(false, |a| sigs::ALGS.contains(&a))
            && gstr(pf, "signature").map_or(false, |s| p.hex128.is_match(s))
    });
    if !proof_ok {
        r.errors.push("proof must be {alg, signature} with a supported alg and a 128-hex signature".into());
        return r;
    }
    let proof = proof.unwrap();
    let issuers = trust.and_then(|t| get(t, "issuers")).filter(|i| i.is_object());
    let Some(issuers) = issuers else {
        r.untrusted.push("no trust anchors supplied".into());
        return r;
    };
    let issuer_id = gstr(issuer, "id").unwrap();
    let kid = gstr(issuer, "kid").unwrap();
    let Some(anchor) = issuers.get(issuer_id).filter(|a| a.is_object()) else {
        r.untrusted.push(format!("issuer {issuer_id} is not a trust anchor"));
        return r;
    };
    let key = get(anchor, "keys")
        .and_then(Value::as_array)
        .and_then(|keys| keys.iter().find(|k| gstr(k, "kid") == Some(kid)));
    let Some(key) = key else {
        r.untrusted.push(format!("issuer {issuer_id} has no key {kid}"));
        return r;
    };
    if gstr(key, "alg") != gstr(proof, "alg") {
        r.errors.push("proof.alg does not match the issuer key".into());
        return r;
    }
    let message = issue_message(gstr(doc, "format").unwrap_or("None"), gstr(doc, "hash").unwrap_or("None"));
    if !sigs::verify(
        gstr(proof, "alg").unwrap(),
        gstr(key, "public_key").unwrap_or(""),
        &message,
        gstr(proof, "signature").unwrap(),
    ) {
        r.errors.push("issuer signature does not verify".into());
        return r;
    }
    // The signature is genuine; is the key allowed to have made it?
    if get(key, "compromised") == Some(&Value::Bool(true)) {
        r.untrusted.push(format!("issuer key {kid} is marked compromised"));
        return r;
    }
    if let Some(at) = signed_at.and_then(Value::as_str).filter(|_| is_time(signed_at)) {
        let bound = |name: &str| get(key, name).filter(|v| is_time(Some(v))).and_then(Value::as_str);
        if bound("not_before").map_or(false, |b| at < b) {
            r.untrusted.push(format!("signed before issuer key {kid} was valid"));
            return r;
        }
        if bound("not_after").map_or(false, |b| at >= b) {
            r.untrusted.push(format!("signed after issuer key {kid} expired"));
            return r;
        }
        if bound("revoked_at").map_or(false, |b| at >= b) {
            r.untrusted.push(format!("signed after issuer key {kid} was revoked"));
            return r;
        }
    }
    r.verified = true;
    r
}

/// The outcome of checking a signed document that is not a certificate.
pub struct SignedCheck {
    pub errors: Vec<String>,
    pub untrusted: Vec<String>,
}

/// Check any document that follows the sid signing scheme (a `hash` over the
/// canonical body without `hash`/`proof`, and an issuer `proof` over
/// `<format>\nissue\n<hash>`) against the trust anchors, at the document's own
/// `issued_at`. Used for plugin manifests. Errors mean tampered or malformed;
/// `untrusted` means well formed but not anchored, or anchored under a key that
/// was not valid when it was signed.
pub fn check_signed_document(doc: &Value, trust: Option<&Value>) -> SignedCheck {
    let mut out = SignedCheck { errors: vec![], untrusted: vec![] };
    if gstr(doc, "hash") != Some(sid_hash(doc).as_str()) {
        out.errors.push("hash does not match the document".into());
        return out;
    }
    let r = issuer_check(doc, trust, get(doc, "issued_at"));
    out.errors = r.errors;
    out.untrusted = r.untrusted;
    out
}

// ── the certificate: trust layer (trust.py in the sid repo) ─────────────────
/// Verify a sid/0.1 or sid/0.2 certificate and decide whether it is trusted.
///
/// `ok`      no structural error, and the issuer signature verified if present.
/// `trusted` `ok`, AND the issuer signature verified against a trust anchor the
///           READER supplied, with a key that was valid when it signed, AND
///           status is `live`, AND (if the reader knows the newest version)
///           this is that version. The kernel acts only on `trusted`.
/// A sid/0.1 document, or an unsigned sid/0.2 document, can be ok but never trusted.
pub fn verify_sid(cert: &Value, opts: &VerifyOptions) -> Verdict {
    let mut errors: Vec<String> = vec![];
    let mut untrusted: Vec<String> = vec![];
    if !cert.is_object() {
        return Verdict { errors: vec!["not an object".into()], ..Default::default() };
    }
    let previous = opts.previous.filter(|v| v.is_object());
    errors.extend(structural(cert, previous));
    // A supplied previous version must itself be intact, or the link proves nothing.
    if let Some(prev) = previous {
        if gstr(prev, "hash") != Some(sid_hash_for_format(prev).as_str()) {
            errors.push("the supplied previous version does not match its own hash".into());
        }
    }

    let mut verified = false;
    let fmt = gstr(cert, "format");
    if fmt == Some(LEGACY_FORMAT) {
        untrusted.push("sid/0.1 has no issuer signature".into());
    } else if fmt == Some(FORMAT) {
        if get(cert, "issuer").is_none() && get(cert, "proof").is_none() {
            untrusted.push("not signed by an issuer".into());
        } else {
            let r = issuer_check(cert, opts.trust, get(cert, "updated"));
            for x in r.errors {
                if !errors.contains(&x) {
                    errors.push(x);
                }
            }
            untrusted.extend(r.untrusted);
            verified = r.verified;
        }
    }
    if gstr(cert, "status") != Some("live") {
        untrusted.push(format!("status is {}, not live", js_str(get(cert, "status"))));
    }
    if let Some(head) = opts.head.filter(|h| h.is_object()) {
        if !(same(get(head, "version"), get(cert, "version")) && same(get(head, "hash"), get(cert, "hash"))) {
            untrusted.push("a newer version of this certificate is known".into());
        }
    }
    let anchored = get(cert, "time").and_then(|t| get(t, "anchored")) == Some(&Value::Bool(true));
    if opts.require_anchor && !anchored {
        untrusted.push("not anchored (time.anchored is not true)".into());
    }
    let mut chain: Option<String> = if int(get(cert, "version")) == Some(1) && is_int(get(cert, "version")) {
        None
    } else if previous.is_some() {
        Some("verified".into())
    } else {
        Some("unchecked".into())
    };

    let ok = errors.is_empty();
    if !ok && chain.as_deref() == Some("verified") {
        chain = None;
    }
    let trusted = ok && verified && untrusted.is_empty();
    Verdict { ok, trusted, errors, untrusted, chain, anchored }
}

// ── runtime statement ────────────────────────────────────────────────────────
pub fn verify_runtime(stmt: &Value, cert: &Value, trust: Option<&Value>, now: Option<&str>, head: Option<&Value>) -> Verdict {
    let mut errors: Vec<String> = vec![];
    let mut untrusted: Vec<String> = vec![];
    let p = patterns();
    macro_rules! add {
        ($($arg:tt)*) => { errors.push(format!($($arg)*)) };
    }
    if !stmt.is_object() {
        return Verdict { errors: vec!["not an object".into()], ..Default::default() };
    }
    let cert_result = verify_sid(cert, &VerifyOptions { trust, head, ..Default::default() });
    if !cert_result.ok {
        let first: Vec<&str> = cert_result.errors.iter().take(2).map(String::as_str).collect();
        return Verdict { errors: vec![format!("the certificate does not verify: {}", first.join("; "))], ..Default::default() };
    }
    untrusted.extend(cert_result.untrusted);

    if gstr(stmt, "format") != Some(RUNTIME_FORMAT) {
        add!("format must be {RUNTIME_FORMAT}");
    }
    if !same(get(stmt, "sid"), get(cert, "id")) {
        add!("sid does not name this certificate");
    }
    if !gstr(stmt, "runtime_id").map_or(false, |s| p.slug.is_match(s)) {
        add!("runtime_id must be a slug");
    }
    if !get(stmt, "adapter").map_or(false, |a| a.is_object() && nonempty_str(get(a, "kind"))) {
        add!("adapter must be {{kind, version?}}");
    }
    if !is_time(get(stmt, "issued_at")) || !is_time(get(stmt, "expires_at")) {
        add!("issued_at and expires_at must be RFC 3339 UTC");
    } else if gstr(stmt, "expires_at") <= gstr(stmt, "issued_at") {
        add!("expires_at must be after issued_at");
    }
    if let Some(tenant) = get(stmt, "tenant").filter(|v| !v.is_null()) {
        if !nonempty_str(Some(tenant)) {
            add!("tenant must be a non-empty string or null");
        }
    }
    if !get(cert, "issuer").map_or(false, Value::is_object)
        || !get(stmt, "issuer").map_or(false, Value::is_object)
        || !same(get(stmt, "issuer").and_then(|i| get(i, "id")), get(cert, "issuer").and_then(|i| get(i, "id")))
    {
        add!("a runtime statement must be signed by the certificate's issuer");
    }

    let by_id: std::collections::HashMap<&str, &Value> = get(cert, "keys")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|b| gstr(b, "id").map(|id| (id, b))).collect())
        .unwrap_or_default();
    let endpoints = get(stmt, "endpoints").and_then(Value::as_array).filter(|a| !a.is_empty());
    match endpoints {
        None => add!("endpoints must be a non-empty array"),
        Some(eps) => {
            for (i, ep) in eps.iter().enumerate() {
                let w = format!("endpoints[{i}]");
                let etype = gstr(ep, "type").filter(|t| ENDPOINT_TYPES.contains(t));
                if !(ep.is_object() && etype.is_some() && nonempty_str(get(ep, "address"))) {
                    add!("{w} must be {{type, address}} with a known type");
                    continue;
                }
                let etype = etype.unwrap();
                let reference = get(ep, "key").filter(|v| !v.is_null());
                let needs = endpoint_key_type(etype);
                if let (Some(n), None) = (needs, reference) {
                    add!("{w}: a {etype} endpoint must name a {n} key");
                }
                if let Some(r) = reference {
                    let rname = r.as_str().unwrap_or("");
                    match by_id.get(rname) {
                        None => add!("{w}: key {} is not in the certificate", js_str(Some(r))),
                        Some(bound) => {
                            if let Some(n) = needs {
                                if gstr(bound, "type") != Some(n) {
                                    add!("{w}: a {etype} endpoint cannot use a {} key", js_str(get(bound, "type")));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let declared: HashSet<&str> = get(cert, "capabilities")
        .and_then(|c| get(c, "permissions"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    match get(stmt, "capabilities") {
        None => {}
        Some(Value::Array(caps)) if caps.iter().all(Value::is_string) => {
            let mut extra: Vec<&str> = caps.iter().filter_map(Value::as_str).filter(|c| !declared.contains(c)).collect();
            extra.sort();
            extra.dedup();
            if !extra.is_empty() {
                add!("capabilities exceed the certificate's permissions: {}", extra.join(", "));
            }
        }
        Some(_) => add!("capabilities must be an array of strings"),
    }

    match gstr(stmt, "hash") {
        Some(h) if p.hex64.is_match(h) => {
            if sid_hash(stmt) != h {
                add!("hash does not match the canonical body");
            }
        }
        _ => add!("hash must be 64-hex"),
    }
    let mut secrets = vec![];
    find_secrets(&body(stmt), "", &mut secrets);
    for path in secrets {
        add!("{path} must not be present: statements carry no secrets");
    }

    let issuer = issuer_check(stmt, trust, get(stmt, "issued_at"));
    errors.extend(issuer.errors);
    untrusted.extend(issuer.untrusted);

    match now {
        None => untrusted.push("no current time supplied; expiry not checked".into()),
        Some(n) if !patterns().time.is_match(n) => add!("now must be RFC 3339 UTC"),
        Some(n) => {
            if is_time(get(stmt, "issued_at")) && is_time(get(stmt, "expires_at")) {
                if n < gstr(stmt, "issued_at").unwrap() {
                    untrusted.push("the statement is not valid yet".into());
                } else if n >= gstr(stmt, "expires_at").unwrap() {
                    untrusted.push("the statement has expired".into());
                }
            }
        }
    }

    let ok = errors.is_empty();
    let trusted = ok && issuer.verified && untrusted.is_empty();
    Verdict { ok, trusted, errors, untrusted, ..Default::default() }
}

/// A fixed example used by documentation and tests.
pub fn example_trust(issuer_id: &str, kid: &str, alg: &str, public_key: &str) -> Value {
    json!({"issuers": {issuer_id: {"keys": [{"kid": kid, "alg": alg, "public_key": public_key}]}}})
}
