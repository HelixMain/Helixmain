//! Config-driven admission control for POST /invoke (MASTER §13).
//!
//! The invoke door is where an agent's action can spend, execute (forward to
//! the tool bus) or queue itself for a human approval. Before any of that —
//! before the permission check, the gates, the hold queue or the forward —
//! the caller's attempt is charged `doors.invoke`. Over the limit, the answer
//! is a named, counted refusal (`rate_limit_exceeded`, HTTP 429) and a
//! `refused` row in the execution-history ledger. Nothing is forwarded,
//! queued or approved on a refused attempt.
//!
//! Config is the same JSON shape the API uses (`docs/rate-limits.md`):
//!   { "version": 1,
//!     "defaults": { "max_requests": N, "window_seconds": S },
//!     "doors":    { "invoke": { "max_requests": N, "window_seconds": S } },
//!     "max_keys": N }
//! pointed to by SPARK_RATE_LIMITS. A missing env var or file means the
//! stated defaults below; a file that is present but invalid fails startup
//! naming the file and field — silently running unlimited because the limits
//! file is broken would defeat the door. The default numbers are shipping
//! defaults, NOT decided policy; changing them is a config edit.
//!
//! State is in-process, per-instance, fixed-window counters in a bounded map
//! (expired windows reset on access; the map never exceeds max_keys). A
//! restart clears it. The caller key is the request's acting_hash when
//! present, else session_id, else "anonymous" — acting_hash is a claim, not
//! a credential, so this is flood friction, not authentication; the card
//! policy and gates still judge every admitted call.

use chrono::{DateTime, Utc};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitRule {
    pub max_requests: u32,
    pub window_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitConfig {
    pub defaults: RateLimitRule,
    pub doors: HashMap<String, RateLimitRule>,
    pub max_keys: usize,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        // Stated shipping defaults — flagged undecided policy (see header).
        let mut doors = HashMap::new();
        doors.insert(
            "invoke".to_string(),
            RateLimitRule { max_requests: 120, window_seconds: 60 },
        );
        Self {
            defaults: RateLimitRule { max_requests: 600, window_seconds: 60 },
            doors,
            max_keys: 10_000,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    version: u32,
    #[serde(default)]
    defaults: Option<FileRule>,
    #[serde(default)]
    doors: HashMap<String, FileRule>,
    #[serde(default)]
    max_keys: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileRule {
    max_requests: u32,
    window_seconds: u64,
}

fn check_rule(file: &str, field: &str, r: &FileRule) -> Result<RateLimitRule, String> {
    if r.max_requests == 0 || r.max_requests > 1_000_000 {
        return Err(format!(
            "rate-limit config {file}: field \"{field}.max_requests\" must be a positive integer"
        ));
    }
    if r.window_seconds == 0 || r.window_seconds > 31_536_000 {
        return Err(format!(
            "rate-limit config {file}: field \"{field}.window_seconds\" must be a positive integer"
        ));
    }
    Ok(RateLimitRule { max_requests: r.max_requests, window_seconds: r.window_seconds })
}

pub fn parse_rate_limit_config(raw: &str, file: &str) -> Result<RateLimitConfig, String> {
    let parsed: FileConfig = serde_json::from_str(raw)
        .map_err(|e| format!("rate-limit config {file}: not valid rate-limit JSON ({e})"))?;
    if parsed.version != 1 {
        return Err(format!(
            "rate-limit config {file}: field \"version\" must be 1, got {}",
            parsed.version
        ));
    }
    let base = RateLimitConfig::default();
    let defaults = match &parsed.defaults {
        Some(r) => check_rule(file, "defaults", r)?,
        None => base.defaults.clone(),
    };
    let mut doors = HashMap::new();
    for (name, rule) in &parsed.doors {
        if name.is_empty()
            || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err(format!(
                "rate-limit config {file}: field \"doors.{name}\" door names are lowercase words with hyphens"
            ));
        }
        doors.insert(name.clone(), check_rule(file, &format!("doors.{name}"), rule)?);
    }
    let max_keys = parsed.max_keys.unwrap_or(base.max_keys);
    if max_keys == 0 || max_keys > 1_000_000 {
        return Err(format!(
            "rate-limit config {file}: field \"max_keys\" must be a positive integer"
        ));
    }
    Ok(RateLimitConfig { defaults, doors, max_keys })
}

pub fn load_rate_limit_config_file(path: &str) -> Result<RateLimitConfig, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("rate-limit config {path}: cannot read file ({e})"))?;
    parse_rate_limit_config(&raw, path)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    pub code: &'static str,
    pub door: String,
    pub retry_after_seconds: u64,
    pub limit: u32,
    pub window_seconds: u64,
}

#[derive(Debug, Clone)]
struct Bucket {
    count: u32,
    window_start: DateTime<Utc>,
}

#[derive(Debug)]
pub struct RateLimiter {
    config: RateLimitConfig,
    buckets: Mutex<HashMap<String, Bucket>>,
    refusals: AtomicU64,
}

impl RateLimiter {
    pub fn new(config: RateLimitConfig) -> Self {
        Self {
            config,
            buckets: Mutex::new(HashMap::new()),
            refusals: AtomicU64::new(0),
        }
    }

    /// Production constructor: SPARK_RATE_LIMITS points at the config file.
    /// Unset env or missing file = stated defaults. Present-but-invalid = Err.
    pub fn from_env() -> Result<Self, String> {
        match std::env::var("SPARK_RATE_LIMITS") {
            Ok(path) if !path.is_empty() => {
                if std::path::Path::new(&path).exists() {
                    Ok(Self::new(load_rate_limit_config_file(&path)?))
                } else {
                    // Explicitly pointed at a missing file: named, not silent.
                    Err(format!(
                        "rate-limit config {path}: SPARK_RATE_LIMITS points at a file that does not exist"
                    ))
                }
            }
            _ => Ok(Self::new(RateLimitConfig::default())),
        }
    }

    pub fn refusals(&self) -> u64 {
        self.refusals.load(Ordering::Relaxed)
    }

    pub fn keys_tracked(&self) -> usize {
        self.buckets.lock().unwrap().len()
    }

    fn evict(&self, buckets: &mut HashMap<String, Bucket>, now: DateTime<Utc>) {
        if buckets.len() < self.config.max_keys {
            return;
        }
        let default_window = chrono::Duration::seconds(self.config.defaults.window_seconds as i64);
        buckets.retain(|_, b| now.signed_duration_since(b.window_start) < default_window);
        if buckets.len() < self.config.max_keys {
            return;
        }
        let mut oldest: Vec<(String, DateTime<Utc>)> =
            buckets.iter().map(|(k, b)| (k.clone(), b.window_start)).collect();
        oldest.sort_by_key(|(_, t)| *t);
        for (k, _) in oldest {
            if buckets.len() < self.config.max_keys {
                break;
            }
            buckets.remove(&k);
        }
    }

    /// Charge one attempt against (door, key) at `now`. Err = refused by name,
    /// counted; the caller must not proceed to any execution.
    pub fn check(&self, door: &str, key: &str, now: DateTime<Utc>) -> Result<(), Refusal> {
        let rule = self
            .config
            .doors
            .get(door)
            .cloned()
            .unwrap_or_else(|| self.config.defaults.clone());
        let window = chrono::Duration::seconds(rule.window_seconds as i64);
        let id = format!("{door}\0{key}");
        let mut buckets = self.buckets.lock().unwrap();
        let expired = match buckets.get(&id) {
            Some(b) => now.signed_duration_since(b.window_start) >= window,
            None => true,
        };
        if expired {
            self.evict(&mut buckets, now);
            buckets.insert(id.clone(), Bucket { count: 0, window_start: now });
        }
        let b = buckets.get_mut(&id).unwrap();
        b.count += 1;
        if b.count > rule.max_requests {
            self.refusals.fetch_add(1, Ordering::Relaxed);
            let retry = (b.window_start + window - now).num_seconds().max(1) as u64;
            return Err(Refusal {
                code: "rate_limit_exceeded",
                door: door.to_string(),
                retry_after_seconds: retry,
                limit: rule.max_requests,
                window_seconds: rule.window_seconds,
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(max: u32, window: u64, max_keys: usize) -> RateLimitConfig {
        RateLimitConfig {
            defaults: RateLimitRule { max_requests: 600, window_seconds: 60 },
            doors: HashMap::from([(
                "invoke".to_string(),
                RateLimitRule { max_requests: max, window_seconds: window },
            )]),
            max_keys,
        }
    }

    #[test]
    fn counts_window_and_second_caller_is_unaffected() {
        let l = RateLimiter::new(cfg(2, 60, 100));
        let t0 = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        assert!(l.check("invoke", "caller-a", t0).is_ok());
        assert!(l.check("invoke", "caller-a", t0).is_ok());
        let r = l.check("invoke", "caller-a", t0).unwrap_err();
        assert_eq!(r.code, "rate_limit_exceeded");
        assert_eq!(r.retry_after_seconds, 60);
        assert_eq!(l.refusals(), 1);
        assert!(l.check("invoke", "caller-b", t0).is_ok());
        let t1 = t0 + chrono::Duration::seconds(61);
        assert!(l.check("invoke", "caller-a", t1).is_ok());
    }

    #[test]
    fn state_is_bounded_by_max_keys() {
        let l = RateLimiter::new(cfg(5, 60, 3));
        let t0 = DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z").unwrap().with_timezone(&Utc);
        for k in ["a", "b", "c", "d", "e"] {
            l.check("invoke", k, t0).unwrap();
        }
        assert!(l.keys_tracked() <= 3, "tracked {}", l.keys_tracked());
    }

    #[test]
    fn bad_config_is_refused_by_name() {
        let e = parse_rate_limit_config(r#"{"version":2}"#, "/x/rate-limits.json").unwrap_err();
        assert!(e.contains("\"version\""), "{e}");
        let e = parse_rate_limit_config(
            r#"{"version":1,"defaults":{"max_requests":1,"window_seconds":1,"bogus":2}}"#,
            "/x/rate-limits.json",
        )
        .unwrap_err();
        assert!(e.contains("bogus") || e.contains("unknown field"), "{e}");
        let e = parse_rate_limit_config(
            r#"{"version":1,"defaults":{"max_requests":0,"window_seconds":1}}"#,
            "/x/rate-limits.json",
        )
        .unwrap_err();
        assert!(e.contains("defaults.max_requests"), "{e}");
    }
}
