//! Only a validated candidate can replace an operator's active edition.
use super::{Error, Feed, Operator, ScheduleInfo, import};
use crate::{catalog, service::AppState};
use chrono::{DateTime, Utc};
use reqwest::{Client, StatusCode, header};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tempfile::NamedTempFile;
use tokio::io::AsyncWriteExt;

pub const DEFAULT_DIR: &str = "server/data/runtime";
pub struct Staged;
pub struct Validated(Arc<Feed>);
pub struct Candidate<S> {
    file: NamedTempFile,
    operator: Operator,
    state: S,
}
/// Child process entry point. The caller owns the temporary database and archive.
pub fn build_database(
    path: &Path,
    operator: Operator,
    reader: impl Read + Seek,
    now: DateTime<Utc>,
) -> Result<(), Error> {
    let mut db = Connection::open(path)?;
    import::build(&mut db, reader, operator, &catalog::load()?)?;
    let (first, last, until): (String, String, i64) =
        db.query_row("SELECT first,last,until FROM metadata", [], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
    let info = ScheduleInfo {
        version: format!("{}-{}", operator.name(), now.timestamp_micros()),
        imported_at: now,
        coverage_start: first.parse()?,
        coverage_end: last.parse()?,
        valid_until: DateTime::from_timestamp(until, 0).ok_or("invalid coverage")?,
    };
    db.execute_batch("CREATE TABLE edition(operator TEXT,info TEXT)")?;
    db.execute(
        "INSERT INTO edition VALUES (?,?)",
        [operator.name(), &serde_json::to_string(&info)?],
    )?;
    Ok(())
}
impl Candidate<Staged> {
    pub fn build(
        dir: &Path,
        operator: Operator,
        reader: impl Read + Seek,
        now: DateTime<Utc>,
    ) -> Result<Self, Error> {
        fs::create_dir_all(dir)?;
        let file = NamedTempFile::new_in(dir)?;
        build_database(file.path(), operator, reader, now)?;
        Ok(Self {
            file,
            operator,
            state: Staged,
        })
    }
    pub fn validate(
        self,
        now: DateTime<Utc>,
        min_stops: usize,
        min_calls: usize,
    ) -> Result<Candidate<Validated>, Error> {
        let feed = Feed::open(self.file.path(), self.operator)?;
        let calls: u32 = feed.reader(false, |db| {
            Ok(db.query_row("SELECT count(*) FROM departure", [], |r| r.get(0))?)
        })?;
        if !feed.covers(now) || feed.places.len() < min_stops || (calls as usize) < min_calls {
            return Err("insufficient current schedule coverage".into());
        }
        self.file.as_file().sync_all()?;
        Ok(Candidate {
            file: self.file,
            operator: self.operator,
            state: Validated(Arc::new(feed)),
        })
    }
}
impl Candidate<Validated> {
    pub fn publish(self, dir: &Path) -> Result<Arc<Feed>, Error> {
        let active = dir.join(format!("{}.sqlite", self.operator.name()));
        // Keep a usable backup if startup recovered from a corrupt active file.
        if Feed::open(&active, self.operator).is_ok() {
            let stage = tempfile::tempdir_in(dir)?;
            let link = stage.path().join("previous");
            fs::hard_link(&active, &link)?;
            fs::rename(
                link,
                dir.join(format!("{}.previous.sqlite", self.operator.name())),
            )?;
        }
        self.file.persist(active)?;
        File::open(dir)?.sync_all()?;
        Ok(self.state.0)
    }
}
pub fn install(
    dir: &Path,
    operator: Operator,
    reader: impl Read + Seek,
) -> Result<Arc<Feed>, Error> {
    let now = Utc::now();
    Candidate::build(dir, operator, reader, now)?.install(dir)
}
impl Candidate<Staged> {
    fn install(self, dir: &Path) -> Result<Arc<Feed>, Error> {
        let stops = match self.operator {
            Operator::Cta => 1000,
            Operator::Metra => 50,
        };
        self.validate(Utc::now(), stops, 1000)?.publish(dir)
    }
}
#[derive(Default, Deserialize, Serialize)]
struct Validators {
    checked: i64,
    etag: Option<String>,
    modified: Option<String>,
    digest: String,
    edition: String,
}
async fn check(state: &AppState, client: &Client, dir: &Path, op: Operator) -> Result<(), Error> {
    let path = dir.join(format!("{}.json", op.name()));
    let mut old: Validators = tokio::fs::read(&path)
        .await
        .ok()
        .and_then(|v| serde_json::from_slice(&v).ok())
        .unwrap_or_default();
    let edition = state.cache.read().await.schedules.0.get(&op).cloned();
    let usable = edition
        .as_ref()
        .is_some_and(|f| f.info.version == old.edition && f.covers(Utc::now()));
    let now = Utc::now().timestamp();
    if usable && (0..86400).contains(&(now - old.checked)) {
        return Ok(());
    }
    let mut request = client.get(op.source());
    if usable {
        if let Some(v) = &old.etag {
            request = request.header(header::IF_NONE_MATCH, v)
        }
        if let Some(v) = &old.modified {
            request = request.header(header::IF_MODIFIED_SINCE, v)
        }
    }
    let mut res = request.send().await?;
    if res.status() != StatusCode::NOT_MODIFIED || !usable {
        if res.status() != StatusCode::OK {
            return Err("schedule download failed".into());
        }
        let h = |key| {
            res.headers()
                .get(key)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned)
        };
        old.etag = h(header::ETAG);
        old.modified = h(header::LAST_MODIFIED);
        let file = NamedTempFile::new_in(dir)?;
        let mut out = tokio::fs::File::from_std(file.reopen()?);
        let mut hash = Sha256::new();
        let mut size = 0;
        while let Some(chunk) = res.chunk().await? {
            size += chunk.len();
            if size > 150_000_000 {
                return Err("schedule archive too large".into());
            }
            hash.update(&chunk);
            out.write_all(&chunk).await?;
        }
        out.flush().await?;
        drop(out);
        let digest = format!("{:x}", hash.finalize());
        if !usable || digest != old.digest {
            // Parent owns staging files. Dropping this future also kills its child.
            let stage = tempfile::tempdir_in(dir)?;
            let output = NamedTempFile::new_in(stage.path())?;
            let status = tokio::time::timeout(
                Duration::from_secs(615),
                tokio::process::Command::new(std::env::current_exe()?)
                    .arg("--stage")
                    .arg(op.name())
                    .arg(output.path())
                    .arg(file.path())
                    .env_clear()
                    .env("SQLITE_TMPDIR", stage.path())
                    .kill_on_drop(true)
                    .status(),
            )
            .await??;
            if !status.success() {
                return Err("import process failed".into());
            }
            let root = dir.to_owned();
            let feed = tokio::task::spawn_blocking(move || {
                Candidate {
                    file: output,
                    operator: op,
                    state: Staged,
                }
                .install(&root)
            })
            .await??;
            old.edition = feed.info.version.clone();
            state.install(op, feed).await?;
            old.digest = digest;
        }
    }
    old.checked = now;
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(&serde_json::to_vec(&old)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
pub async fn run(state: AppState, dir: PathBuf) -> Result<(), Error> {
    let client = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(180))
        .connect_timeout(Duration::from_secs(10))
        .build()?;
    loop {
        for op in Operator::ALL {
            let result = check(&state, &client, &dir, op).await;
            if result.is_err() {
                eprintln!("schedule_refresh_failed operator={}", op.name());
            }
            state.cache.write().await.imports.insert(
                op,
                if result.is_ok() {
                    super::ImportState::Current
                } else {
                    super::ImportState::Unavailable
                },
            );
        }
        tokio::time::sleep(Duration::from_secs(900)).await;
    }
}
