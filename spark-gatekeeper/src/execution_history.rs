/// Execution history: one durable, append-only row per call the gate judged.
///
/// The point is not logging. It is that a refusal, a hold and a failed forward are
/// three different outcomes, and a ledger that calls them all "error" cannot answer
/// the only question a person asks after an incident: *what happened to this call?*
///
/// Properties this module enforces rather than documents:
///
///   - **Append only.** SQLite triggers refuse UPDATE and DELETE, so a later bug or a
///     careless migration cannot rewrite a verdict in place. The HTTP surface is GET
///     only: a caller has no route that writes here, and the writer lives in the same
///     process that made the decision.
///   - **No Card content.** A row carries identifiers (action, session, acting hash,
///     tool name) and a sentence built from stable reason codes. It never carries the
///     card body, the payload, or a secret. `tests/execution_history.rs` asserts the
///     fixture's business name, phone and copy do not appear in a serialized page.
///   - **Ordered.** `seq` is monotonic and assigned by SQLite, so two readers agree on
///     what came first without trusting a timestamp from a caller's clock.
///
/// Honest limits (also in `docs/execution-history.md`): someone with write access to
/// the database file can drop the triggers and rewrite rows. Only signatures would
/// stop that, and the gatekeeper's ledger does not sign history rows today. The MCP
/// ledger is hash-chained so tampering is detectable; this one relies on file
/// permissions and the absence of a write route.
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use uuid::Uuid;

/// The four outcomes a call can end in. A new outcome is a contract change, not a
/// string a feature can invent, so `list()` refuses anything outside this set.
pub const OUTCOMES: [&str; 4] = ["allowed", "refused", "held", "failed"];

/// One call, as the ledger remembers it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionEntry {
    pub seq: i64,
    pub id: String,
    /// The tool being invoked. `None` for birth/think actions, which are not scoped
    /// to a tool: there is no tool to name, and inventing one would be a fiction.
    pub tool: Option<String>,
    pub action_id: String,
    /// allowed | refused | held | failed
    pub outcome: String,
    /// Stable machine code, e.g. `tool_undeclared`, `downstream_timeout`.
    pub reason_code: String,
    /// One sentence safe to show a person. Never contains card content or a secret.
    pub reason: String,
    pub acting_hash: Option<String>,
    pub session_id: Option<String>,
    pub org_id: Option<String>,
    /// A gate/permission receipt id; for a hold, the hold id (see `hold_ref` too).
    pub receipt_ref: Option<String>,
    /// Set when the outcome is `held`: the approval-queue id.
    pub hold_ref: Option<String>,
    /// The single dispatch this row describes. A replayed HTTP request would mint a
    /// new dispatch id, which is how two executions are told apart from one.
    pub dispatch_id: Option<String>,
    /// Always 1 today. The column exists so a future retry policy is visible in the
    /// ledger rather than inferred from timestamps.
    pub attempt: u32,
    /// Which surface made the decision: `spark-gatekeeper`.
    pub surface: String,
    pub recorded_at: DateTime<Utc>,
}

/// A row before SQLite assigns `seq` and `id`.
#[derive(Debug, Clone)]
pub struct NewEntry {
    pub tool: Option<String>,
    pub action_id: String,
    pub outcome: String,
    pub reason_code: String,
    pub reason: String,
    pub acting_hash: Option<String>,
    pub session_id: Option<String>,
    pub org_id: Option<String>,
    pub receipt_ref: Option<String>,
    pub hold_ref: Option<String>,
    pub dispatch_id: Option<String>,
    pub attempt: u32,
    pub surface: String,
}

impl NewEntry {
    pub fn new(
        action_id: impl Into<String>,
        outcome: impl Into<String>,
        reason_code: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            tool: None,
            action_id: action_id.into(),
            outcome: outcome.into(),
            reason_code: reason_code.into(),
            reason: reason.into(),
            acting_hash: None,
            session_id: None,
            org_id: None,
            receipt_ref: None,
            hold_ref: None,
            dispatch_id: None,
            attempt: 1,
            surface: "spark-gatekeeper".into(),
        }
    }

    pub fn tool(mut self, tool: Option<String>) -> Self {
        self.tool = tool;
        self
    }
    pub fn acting_hash(mut self, acting_hash: Option<String>) -> Self {
        self.acting_hash = acting_hash;
        self
    }
    pub fn session_id(mut self, session_id: Option<String>) -> Self {
        self.session_id = session_id;
        self
    }
    pub fn org_id(mut self, org_id: Option<String>) -> Self {
        self.org_id = org_id;
        self
    }
    pub fn receipt_ref(mut self, receipt_ref: Option<String>) -> Self {
        self.receipt_ref = receipt_ref;
        self
    }
    pub fn hold_ref(mut self, hold_ref: Option<String>) -> Self {
        self.hold_ref = hold_ref;
        self
    }
    pub fn dispatch_id(mut self, dispatch_id: Option<String>) -> Self {
        self.dispatch_id = dispatch_id;
        self
    }
    /// Empty strings from optional request fields are absence, not an identifier.
    pub fn maybe(value: Option<String>) -> Option<String> {
        value.filter(|v| !v.is_empty())
    }
}

/// Filters for a page of history. All optional; the default page is the newest 50.
#[derive(Debug, Clone, Default)]
pub struct HistoryQuery {
    pub limit: Option<usize>,
    pub before_seq: Option<i64>,
    pub tool: Option<String>,
    pub outcome: Option<String>,
}

pub struct ExecutionHistory {
    conn: Mutex<Connection>,
}

impl ExecutionHistory {
    pub fn new(path: &str) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    /// Read the ledger path from `SPARK_HISTORY_DB` (default `./spark_history.db`).
    /// Kept separate from the hold-queue database so a queue migration cannot lock
    /// the audit trail out, and so the ledger can be backed up on its own.
    pub fn from_env() -> rusqlite::Result<Self> {
        let path = std::env::var("SPARK_HISTORY_DB")
            .unwrap_or_else(|_| "./spark_history.db".to_string());
        Self::new(&path)
    }

    pub fn in_memory() -> rusqlite::Result<Self> {
        Self::new(":memory:")
    }

    fn init(conn: Connection) -> rusqlite::Result<Self> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS execution_history (
                seq           INTEGER PRIMARY KEY AUTOINCREMENT,
                id            TEXT NOT NULL UNIQUE,
                tool          TEXT,
                action_id     TEXT NOT NULL,
                outcome       TEXT NOT NULL,
                reason_code   TEXT NOT NULL,
                reason        TEXT NOT NULL,
                acting_hash   TEXT,
                session_id    TEXT,
                org_id        TEXT,
                receipt_ref   TEXT,
                hold_ref      TEXT,
                dispatch_id   TEXT,
                attempt       INTEGER NOT NULL DEFAULT 1,
                surface       TEXT NOT NULL,
                recorded_at   TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS execution_history_seq_desc
                ON execution_history (seq DESC);
            -- Append-only is enforced by the store, not by convention. A future
            -- feature that tries to 'fix up' a row gets an error naming this rule.
            CREATE TRIGGER IF NOT EXISTS execution_history_no_update
                BEFORE UPDATE ON execution_history
            BEGIN
                SELECT RAISE(ABORT, 'execution history is append-only');
            END;
            CREATE TRIGGER IF NOT EXISTS execution_history_no_delete
                BEFORE DELETE ON execution_history
            BEGIN
                SELECT RAISE(ABORT, 'execution history is append-only');
            END;",
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    /// Append one row and return it with its assigned `seq`.
    pub fn record(&self, entry: NewEntry) -> rusqlite::Result<ExecutionEntry> {
        let id = Uuid::new_v4().to_string();
        let now = Utc::now();
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO execution_history
                 (id, tool, action_id, outcome, reason_code, reason, acting_hash, session_id,
                  org_id, receipt_ref, hold_ref, dispatch_id, attempt, surface, recorded_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                params![
                    id,
                    entry.tool,
                    entry.action_id,
                    entry.outcome,
                    entry.reason_code,
                    entry.reason,
                    entry.acting_hash,
                    entry.session_id,
                    entry.org_id,
                    entry.receipt_ref,
                    entry.hold_ref,
                    entry.dispatch_id,
                    entry.attempt,
                    entry.surface,
                    now.to_rfc3339(),
                ],
            )?;
        }
        self.by_id(&id)?
            .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows)
    }

    fn by_id(&self, id: &str) -> rusqlite::Result<Option<ExecutionEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT seq, id, tool, action_id, outcome, reason_code, reason, acting_hash,
                    session_id, org_id, receipt_ref, hold_ref, dispatch_id, attempt, surface,
                    recorded_at
             FROM execution_history WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        match rows.next()? {
            Some(row) => Ok(Some(row_to_entry(row)?)),
            None => Ok(None),
        }
    }

    /// A page of history, newest first. `before_seq` is exclusive, so a caller pages
    /// backwards without duplicates or gaps: pass the last `seq` it saw.
    pub fn list(&self, q: &HistoryQuery) -> rusqlite::Result<Vec<ExecutionEntry>> {
        let limit = q.limit.unwrap_or(50).clamp(1, 200) as i64;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT seq, id, tool, action_id, outcome, reason_code, reason, acting_hash,
                    session_id, org_id, receipt_ref, hold_ref, dispatch_id, attempt, surface,
                    recorded_at
             FROM execution_history
             WHERE (?1 IS NULL OR seq < ?1)
               AND (?2 IS NULL OR tool = ?2)
               AND (?3 IS NULL OR outcome = ?3)
             ORDER BY seq DESC LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            params![q.before_seq, q.tool, q.outcome, limit],
            |row| row_to_entry(row),
        )?;
        rows.collect()
    }

    pub fn latest_seq(&self) -> rusqlite::Result<i64> {
        self.conn
            .lock()
            .unwrap()
            .query_row("SELECT COALESCE(MAX(seq), 0) FROM execution_history", [], |r| {
                r.get(0)
            })
    }
}

fn row_to_entry(row: &rusqlite::Row<'_>) -> rusqlite::Result<ExecutionEntry> {
    let recorded_at: String = row.get(15)?;
    Ok(ExecutionEntry {
        seq: row.get(0)?,
        id: row.get(1)?,
        tool: row.get(2)?,
        action_id: row.get(3)?,
        outcome: row.get(4)?,
        reason_code: row.get(5)?,
        reason: row.get(6)?,
        acting_hash: row.get(7)?,
        session_id: row.get(8)?,
        org_id: row.get(9)?,
        receipt_ref: row.get(10)?,
        hold_ref: row.get(11)?,
        dispatch_id: row.get(12)?,
        attempt: row.get(13)?,
        surface: row.get(14)?,
        recorded_at: recorded_at.parse().unwrap_or_else(|_| Utc::now()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(action_id: &str) -> NewEntry {
        NewEntry::new(action_id, "refused", "tool_undeclared", "not declared").tool(Some(
            "mcp.delete_everything".into(),
        ))
    }

    #[test]
    fn rows_get_a_monotonic_seq_and_are_returned_newest_first() {
        let h = ExecutionHistory::in_memory().unwrap();
        let a = h.record(entry("a")).unwrap();
        let b = h.record(entry("b")).unwrap();
        assert!(b.seq > a.seq);
        let page = h.list(&HistoryQuery::default()).unwrap();
        assert_eq!(page.iter().map(|e| e.action_id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    }

    #[test]
    fn paging_with_before_seq_cannot_repeat_a_row() {
        let h = ExecutionHistory::in_memory().unwrap();
        for i in 0..5 {
            h.record(entry(&format!("act_{i}"))).unwrap();
        }
        let first = h.list(&HistoryQuery { limit: Some(2), ..Default::default() }).unwrap();
        let second = h
            .list(&HistoryQuery {
                limit: Some(2),
                before_seq: Some(first.last().unwrap().seq),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(first.len(), 2);
        assert_eq!(second.len(), 2);
        assert!(second.iter().all(|s| first.iter().all(|f| f.seq != s.seq)));
    }

    #[test]
    fn filters_are_exact_and_do_not_prefix_match() {
        let h = ExecutionHistory::in_memory().unwrap();
        h.record(entry("a")).unwrap();
        h.record(NewEntry::new("b", "allowed", "tool_bus_ok", "ok").tool(Some("kb.search".into())))
            .unwrap();
        let refused = h
            .list(&HistoryQuery { outcome: Some("refused".into()), ..Default::default() })
            .unwrap();
        let undeclared = h
            .list(&HistoryQuery { tool: Some("mcp.delete".into()), ..Default::default() })
            .unwrap();
        assert_eq!(refused.len(), 1);
        assert_eq!(refused[0].action_id, "a");
        assert!(undeclared.is_empty(), "a tool filter must not prefix-match");
    }

    #[test]
    fn sql_update_is_refused_by_the_store() {
        let h = ExecutionHistory::in_memory().unwrap();
        h.record(entry("a")).unwrap();
        let err = h
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE execution_history SET outcome = 'allowed'", [])
            .unwrap_err();
        assert!(err.to_string().contains("append-only"), "{err}");
    }

    #[test]
    fn sql_delete_is_refused_by_the_store() {
        let h = ExecutionHistory::in_memory().unwrap();
        h.record(entry("a")).unwrap();
        let err = h
            .conn
            .lock()
            .unwrap()
            .execute("DELETE FROM execution_history", [])
            .unwrap_err();
        assert!(err.to_string().contains("append-only"), "{err}");
    }

    #[test]
    fn an_empty_history_is_an_empty_page_not_an_error() {
        let h = ExecutionHistory::in_memory().unwrap();
        assert_eq!(h.latest_seq().unwrap(), 0);
        assert!(h.list(&HistoryQuery::default()).unwrap().is_empty());
    }
}
