//! Reserve before sending so restarts and failed responses consume the same budget.
use crate::schedule::Error;
use rusqlite::{Connection, TransactionBehavior, params};
use std::path::PathBuf;

pub async fn reserve(
    dir: PathBuf,
    source: &'static str,
    limit: u32,
    spacing: i64,
) -> Result<u64, Error> {
    if limit == 0 {
        return Ok(86400);
    }
    tokio::task::spawn_blocking(move || reserve_sync(&dir, source, limit, spacing)).await?
}
fn reserve_sync(
    dir: &std::path::Path,
    source: &str,
    limit: u32,
    spacing: i64,
) -> Result<u64, Error> {
    let mut db = Connection::open(dir.join("usage.sqlite"))?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS attempt(source TEXT NOT NULL,at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS history ON attempt(source,at)")?;
    let t = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let now = chrono::Utc::now().timestamp();
    t.execute("DELETE FROM attempt WHERE at<=?", [now - 86400])?;
    // Both CTA feeds spend the same key's budget. Spacing is per feed.
    let sibling = match source {
        "cta" => "cta_positions",
        "cta_positions" => "cta",
        _ => source,
    };
    let (count, first, last): (u32, i64, i64) = t.query_row(
        "SELECT count(*),coalesce(min(at),0),coalesce(max(at) FILTER (WHERE source=?1),0) FROM attempt WHERE source IN (?1,?2)",
        [source, sibling],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let until = if count >= limit {
        first + 86400
    } else {
        last + spacing
    };
    if until > now {
        return Ok((until - now) as u64);
    }
    t.execute("INSERT INTO attempt VALUES (?,?)", params![source, now])?;
    t.commit()?;
    Ok(0)
}
