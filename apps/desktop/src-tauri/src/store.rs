//! Local SQLite cache: accounts, folders, message summaries, raw bodies and
//! sync cursors. Messages map to folders many-to-many because Gmail labels
//! allow a message to live in several "folders" at once.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::accounts::{Account, ImapSettings};
use crate::error::{AppError, AppResult};
use crate::providers::{
    Address, Folder, FolderRole, MessageSummary, ProviderKind, SyncBatch, SyncCursor,
};

const SCHEMA: &str = r#"
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  email         TEXT NOT NULL,
  display_name  TEXT,
  imap_json     TEXT,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS folders (
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL,
  PRIMARY KEY (account_id, id)
);
CREATE TABLE IF NOT EXISTS messages (
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  id          TEXT NOT NULL,
  thread_id   TEXT,
  from_name   TEXT,
  from_email  TEXT NOT NULL,
  subject     TEXT NOT NULL,
  snippet     TEXT NOT NULL,
  date        TEXT NOT NULL,
  unread      INTEGER NOT NULL,
  flagged     INTEGER NOT NULL,
  raw         BLOB,
  PRIMARY KEY (account_id, id)
);
CREATE INDEX IF NOT EXISTS messages_date ON messages(date DESC);
CREATE TABLE IF NOT EXISTS message_folders (
  account_id  TEXT NOT NULL,
  folder_id   TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  PRIMARY KEY (account_id, folder_id, message_id),
  FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE,
  FOREIGN KEY (account_id, folder_id) REFERENCES folders(account_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS message_folders_msg ON message_folders(account_id, message_id);
CREATE TABLE IF NOT EXISTS sync_state (
  account_id  TEXT NOT NULL,
  folder_id   TEXT NOT NULL,
  cursor      TEXT,
  PRIMARY KEY (account_id, folder_id),
  FOREIGN KEY (account_id, folder_id) REFERENCES folders(account_id, id) ON DELETE CASCADE
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  subject, snippet, from_name, from_email,
  content='messages', content_rowid='rowid', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, subject, snippet, from_name, from_email)
  VALUES (new.rowid, new.subject, new.snippet, new.from_name, new.from_email);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, snippet, from_name, from_email)
  VALUES ('delete', old.rowid, old.subject, old.snippet, old.from_name, old.from_email);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF subject, snippet, from_name, from_email ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, subject, snippet, from_name, from_email)
  VALUES ('delete', old.rowid, old.subject, old.snippet, old.from_name, old.from_email);
  INSERT INTO messages_fts(rowid, subject, snippet, from_name, from_email)
  VALUES (new.rowid, new.subject, new.snippet, new.from_name, new.from_email);
END;
"#;

/// Schema changes after the first release, applied in order (PRAGMA user_version).
const MIGRATIONS: &[&str] = &[
    // 1: multimail sign-in and cross-device sync.
    r#"
    ALTER TABLE accounts ADD COLUMN needs_auth INTEGER NOT NULL DEFAULT 0;
    -- Small app state: settings JSON, sync cursor, signed-in user.
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    -- Composer drafts. `data` is the UI's draft object, opaque to Rust.
    CREATE TABLE drafts (
      id          TEXT PRIMARY KEY,
      data        TEXT NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    -- Local changes not yet pushed. The payload is read at push time, so a
    -- missing row means the item was deleted.
    CREATE TABLE sync_outbox (
      kind        TEXT NOT NULL,
      item_id     TEXT NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (kind, item_id)
    );
    "#,
    // 2: AI results, kept on this device only.
    r#"
    CREATE TABLE ai_labels (
      account_id     TEXT NOT NULL,
      message_id     TEXT NOT NULL,
      category       TEXT NOT NULL,
      priority       INTEGER NOT NULL,
      reason         TEXT NOT NULL,
      classified_at  INTEGER NOT NULL,
      PRIMARY KEY (account_id, message_id),
      FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE
    );
    CREATE INDEX ai_labels_category ON ai_labels(category);
    CREATE TABLE ai_summaries (
      account_id  TEXT NOT NULL,
      message_id  TEXT NOT NULL,
      locale      TEXT NOT NULL,
      data        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (account_id, message_id, locale),
      FOREIGN KEY (account_id, message_id) REFERENCES messages(account_id, id) ON DELETE CASCADE
    );
    "#,
];

/// A message's AI classification, shown as a chip in the list.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
pub struct AiLabel {
    pub category: String,
    pub priority: u8,
    pub reason: String,
}

/// A message as the AI sees it: headers plus whatever body text is cached.
#[derive(Debug, Clone, PartialEq)]
pub struct AiCandidate {
    pub account_id: String,
    pub id: String,
    pub from: Address,
    pub subject: String,
    pub snippet: String,
    pub date: String,
    pub raw: Option<Vec<u8>>,
}

/// A composer draft as stored locally and synced.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub id: String,
    /// Milliseconds since the epoch.
    pub updated_at: i64,
    pub data: serde_json::Value,
}

/// One pending change in the sync outbox.
#[derive(Debug, Clone, PartialEq)]
pub struct OutboxEntry {
    pub kind: String,
    pub item_id: String,
    pub updated_at: i64,
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FolderView {
    pub account_id: String,
    pub id: String,
    pub name: String,
    pub role: FolderRole,
    pub unread: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct MessageListItem {
    pub account_id: String,
    pub id: String,
    pub thread_id: Option<String>,
    pub from: Address,
    pub subject: String,
    pub snippet: String,
    pub date: String,
    pub unread: bool,
    pub flagged: bool,
    pub ai: Option<AiLabel>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageQuery {
    pub account_id: Option<String>,
    pub folder_id: Option<String>,
    /// Filters by folder role across accounts, e.g. `inbox` for the unified inbox.
    pub role: Option<FolderRole>,
    pub search: Option<String>,
    /// Only messages the AI put in this category.
    pub category: Option<String>,
    /// Only messages the AI rated at least this urgent (1-5).
    pub min_priority: Option<u8>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

pub struct Store {
    conn: Mutex<Connection>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

impl Store {
    pub fn open(path: &Path) -> AppResult<Self> {
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> AppResult<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> AppResult<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.execute_batch(SCHEMA)?;
        let version: usize = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(version) {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", i + 1)?;
            tx.commit()?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().expect("store mutex poisoned")
    }

    // ---- accounts --------------------------------------------------------

    pub fn insert_account(&self, a: &Account) -> AppResult<()> {
        let imap_json = a
            .imap
            .as_ref()
            .map(|s| serde_json::to_string(s).expect("serializable"));
        self.conn().execute(
            "INSERT INTO accounts (id, kind, email, display_name, imap_json, needs_auth, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                a.id,
                a.kind.as_str(),
                a.email,
                a.display_name,
                imap_json,
                a.needs_auth,
                now()
            ],
        )?;
        Ok(())
    }

    pub fn list_accounts(&self) -> AppResult<Vec<Account>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT id, kind, email, display_name, imap_json, needs_auth FROM accounts ORDER BY created_at",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, bool>(5)?,
            ))
        })?;
        let mut out = vec![];
        for row in rows {
            let (id, kind, email, display_name, imap_json, needs_auth) = row?;
            let kind = ProviderKind::parse(&kind)
                .ok_or_else(|| AppError::Other(format!("unknown provider kind {kind}")))?;
            let imap = imap_json
                .map(|j| serde_json::from_str::<ImapSettings>(&j))
                .transpose()
                .map_err(|e| AppError::Other(e.to_string()))?;
            out.push(Account {
                id,
                kind,
                email,
                display_name,
                imap,
                needs_auth,
            });
        }
        Ok(out)
    }

    pub fn get_account(&self, id: &str) -> AppResult<Account> {
        self.list_accounts()?
            .into_iter()
            .find(|a| a.id == id)
            .ok_or_else(|| AppError::NotFound(format!("account {id}")))
    }

    pub fn delete_account(&self, id: &str) -> AppResult<()> {
        self.conn()
            .execute("DELETE FROM accounts WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn set_needs_auth(&self, id: &str, needs_auth: bool) -> AppResult<()> {
        self.conn().execute(
            "UPDATE accounts SET needs_auth = ?2 WHERE id = ?1",
            params![id, needs_auth],
        )?;
        Ok(())
    }

    /// Updates the synced, credential-free parts of an account.
    pub fn update_account_info(
        &self,
        id: &str,
        display_name: Option<&str>,
        imap: Option<&ImapSettings>,
    ) -> AppResult<()> {
        let imap_json = imap.map(|s| serde_json::to_string(s).expect("serializable"));
        self.conn().execute(
            "UPDATE accounts SET display_name = ?2, imap_json = ?3 WHERE id = ?1",
            params![id, display_name, imap_json],
        )?;
        Ok(())
    }

    // ---- key/value -------------------------------------------------------

    pub fn kv_get(&self, key: &str) -> AppResult<Option<String>> {
        Ok(self
            .conn()
            .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn kv_set(&self, key: &str, value: &str) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO kv (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn kv_delete(&self, key: &str) -> AppResult<()> {
        self.conn()
            .execute("DELETE FROM kv WHERE key = ?1", [key])?;
        Ok(())
    }

    // ---- drafts ----------------------------------------------------------

    pub fn list_drafts(&self) -> AppResult<Vec<DraftRecord>> {
        let conn = self.conn();
        let mut stmt =
            conn.prepare("SELECT id, data, updated_at FROM drafts ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        let mut out = vec![];
        for row in rows {
            let (id, data, updated_at) = row?;
            out.push(DraftRecord {
                id,
                updated_at,
                data: serde_json::from_str(&data).map_err(|e| AppError::Other(e.to_string()))?,
            });
        }
        Ok(out)
    }

    pub fn get_draft(&self, id: &str) -> AppResult<Option<DraftRecord>> {
        Ok(self.list_drafts()?.into_iter().find(|d| d.id == id))
    }

    /// Writes the draft unless the stored copy is newer. Returns whether it was written.
    pub fn put_draft(&self, d: &DraftRecord) -> AppResult<bool> {
        let n = self.conn().execute(
            "INSERT INTO drafts (id, data, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
             WHERE excluded.updated_at >= drafts.updated_at",
            params![d.id, d.data.to_string(), d.updated_at],
        )?;
        Ok(n > 0)
    }

    pub fn delete_draft(&self, id: &str) -> AppResult<()> {
        self.conn()
            .execute("DELETE FROM drafts WHERE id = ?1", [id])?;
        Ok(())
    }

    // ---- sync outbox -----------------------------------------------------

    pub fn enqueue(&self, kind: &str, item_id: &str, updated_at: i64) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO sync_outbox (kind, item_id, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(kind, item_id) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)",
            params![kind, item_id, updated_at],
        )?;
        Ok(())
    }

    pub fn outbox(&self, limit: u32) -> AppResult<Vec<OutboxEntry>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT kind, item_id, updated_at FROM sync_outbox ORDER BY updated_at LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit], |r| {
            Ok(OutboxEntry {
                kind: r.get(0)?,
                item_id: r.get(1)?,
                updated_at: r.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn pending_since(&self, kind: &str, item_id: &str) -> AppResult<Option<i64>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT updated_at FROM sync_outbox WHERE kind = ?1 AND item_id = ?2",
                params![kind, item_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Drops an outbox entry unless it changed again after `updated_at`.
    pub fn dequeue(&self, kind: &str, item_id: &str, updated_at: i64) -> AppResult<()> {
        self.conn().execute(
            "DELETE FROM sync_outbox WHERE kind = ?1 AND item_id = ?2 AND updated_at <= ?3",
            params![kind, item_id, updated_at],
        )?;
        Ok(())
    }

    pub fn clear_outbox(&self) -> AppResult<()> {
        self.conn().execute("DELETE FROM sync_outbox", [])?;
        Ok(())
    }

    // ---- folders ---------------------------------------------------------

    /// Replace the folder list for an account, keeping rows (and their
    /// messages/cursors) for folders that still exist.
    pub fn replace_folders(&self, account_id: &str, folders: &[Folder]) -> AppResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        {
            let mut upsert = tx.prepare(
                "INSERT INTO folders (account_id, id, name, role) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(account_id, id) DO UPDATE SET name = excluded.name, role = excluded.role",
            )?;
            for f in folders {
                upsert.execute(params![account_id, f.id, f.name, f.role.as_str()])?;
            }
            let existing: Vec<String> = tx
                .prepare("SELECT id FROM folders WHERE account_id = ?1")?
                .query_map([account_id], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            for id in existing {
                if !folders.iter().any(|f| f.id == id) {
                    tx.execute(
                        "DELETE FROM folders WHERE account_id = ?1 AND id = ?2",
                        params![account_id, id],
                    )?;
                }
            }
        }
        Self::gc_orphans(&tx, account_id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_folders(&self, account_id: &str) -> AppResult<Vec<FolderView>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT f.account_id, f.id, f.name, f.role,
                    COALESCE(SUM(m.unread), 0), COUNT(m.id)
             FROM folders f
             LEFT JOIN message_folders mf ON mf.account_id = f.account_id AND mf.folder_id = f.id
             LEFT JOIN messages m ON m.account_id = mf.account_id AND m.id = mf.message_id
             WHERE f.account_id = ?1
             GROUP BY f.account_id, f.id
             ORDER BY CASE f.role
               WHEN 'inbox' THEN 0 WHEN 'drafts' THEN 1 WHEN 'sent' THEN 2
               WHEN 'archive' THEN 3 WHEN 'spam' THEN 4 WHEN 'trash' THEN 5 ELSE 6 END,
               f.name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([account_id], |r| {
            Ok(FolderView {
                account_id: r.get(0)?,
                id: r.get(1)?,
                name: r.get(2)?,
                role: FolderRole::parse(&r.get::<_, String>(3)?),
                unread: r.get(4)?,
                total: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn get_folder(&self, account_id: &str, folder_id: &str) -> AppResult<Folder> {
        self.conn()
            .query_row(
                "SELECT id, name, role FROM folders WHERE account_id = ?1 AND id = ?2",
                params![account_id, folder_id],
                |r| {
                    Ok(Folder {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        role: FolderRole::parse(&r.get::<_, String>(2)?),
                    })
                },
            )
            .optional()?
            .ok_or_else(|| AppError::NotFound(format!("folder {folder_id}")))
    }

    pub fn folder_by_role(&self, account_id: &str, role: FolderRole) -> AppResult<Option<Folder>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT id, name FROM folders WHERE account_id = ?1 AND role = ?2 LIMIT 1",
                params![account_id, role.as_str()],
                |r| {
                    Ok(Folder {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        role,
                    })
                },
            )
            .optional()?)
    }

    /// Folders of a message, used to pick the source folder for a move.
    pub fn folders_of_message(&self, account_id: &str, message_id: &str) -> AppResult<Vec<Folder>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT f.id, f.name, f.role FROM message_folders mf
             JOIN folders f ON f.account_id = mf.account_id AND f.id = mf.folder_id
             WHERE mf.account_id = ?1 AND mf.message_id = ?2",
        )?;
        let rows = stmt.query_map(params![account_id, message_id], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                role: FolderRole::parse(&r.get::<_, String>(2)?),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    // ---- sync ------------------------------------------------------------

    pub fn cursor(&self, account_id: &str, folder_id: &str) -> AppResult<SyncCursor> {
        let c: Option<Option<String>> = self
            .conn()
            .query_row(
                "SELECT cursor FROM sync_state WHERE account_id = ?1 AND folder_id = ?2",
                params![account_id, folder_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(SyncCursor(c.flatten()))
    }

    pub fn reset_cursor(&self, account_id: &str, folder_id: &str) -> AppResult<()> {
        self.conn().execute(
            "DELETE FROM sync_state WHERE account_id = ?1 AND folder_id = ?2",
            params![account_id, folder_id],
        )?;
        Ok(())
    }

    /// Apply a provider sync batch atomically, then store the next cursor.
    pub fn apply_batch(&self, account_id: &str, folder_id: &str, b: &SyncBatch) -> AppResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        {
            let mut upsert = tx.prepare(
                "INSERT INTO messages
                   (account_id, id, thread_id, from_name, from_email, subject, snippet, date, unread, flagged)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(account_id, id) DO UPDATE SET
                   thread_id = excluded.thread_id, from_name = excluded.from_name,
                   from_email = excluded.from_email, subject = excluded.subject,
                   snippet = CASE WHEN excluded.snippet = '' THEN messages.snippet ELSE excluded.snippet END,
                   date = excluded.date, unread = excluded.unread, flagged = excluded.flagged",
            )?;
            let mut link = tx.prepare(
                "INSERT OR IGNORE INTO message_folders (account_id, folder_id, message_id) VALUES (?1, ?2, ?3)",
            )?;
            for m in &b.upserted {
                upsert.execute(params![
                    account_id,
                    m.id,
                    m.thread_id,
                    m.from.name,
                    m.from.email,
                    m.subject,
                    m.snippet,
                    m.date,
                    m.unread,
                    m.flagged
                ])?;
                link.execute(params![account_id, folder_id, m.id])?;
            }
            for (id, f) in &b.flag_updates {
                tx.execute(
                    "UPDATE messages SET unread = ?3, flagged = ?4 WHERE account_id = ?1 AND id = ?2",
                    params![account_id, id, f.unread, f.flagged],
                )?;
            }
            for id in &b.removed {
                tx.execute(
                    "DELETE FROM message_folders WHERE account_id = ?1 AND folder_id = ?2 AND message_id = ?3",
                    params![account_id, folder_id, id],
                )?;
            }
            if let Some(present) = &b.present {
                let stored: Vec<String> = tx
                    .prepare(
                        "SELECT message_id FROM message_folders WHERE account_id = ?1 AND folder_id = ?2",
                    )?
                    .query_map(params![account_id, folder_id], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                let present: std::collections::HashSet<&str> =
                    present.iter().map(String::as_str).collect();
                for id in stored.iter().filter(|id| !present.contains(id.as_str())) {
                    tx.execute(
                        "DELETE FROM message_folders WHERE account_id = ?1 AND folder_id = ?2 AND message_id = ?3",
                        params![account_id, folder_id, id],
                    )?;
                }
            }
            tx.execute(
                "INSERT INTO sync_state (account_id, folder_id, cursor) VALUES (?1, ?2, ?3)
                 ON CONFLICT(account_id, folder_id) DO UPDATE SET cursor = excluded.cursor",
                params![account_id, folder_id, b.next.0],
            )?;
        }
        Self::gc_orphans(&tx, account_id)?;
        tx.commit()?;
        Ok(())
    }

    /// Remove messages no longer in any folder.
    fn gc_orphans(conn: &Connection, account_id: &str) -> rusqlite::Result<()> {
        conn.execute(
            "DELETE FROM messages WHERE account_id = ?1 AND NOT EXISTS (
               SELECT 1 FROM message_folders mf WHERE mf.account_id = messages.account_id AND mf.message_id = messages.id)",
            [account_id],
        )?;
        Ok(())
    }

    // ---- messages --------------------------------------------------------

    pub fn list_messages(&self, q: &MessageQuery) -> AppResult<Vec<MessageListItem>> {
        let mut sql = String::from(
            "SELECT DISTINCT m.account_id, m.id, m.thread_id, m.from_name, m.from_email,
                    m.subject, m.snippet, m.date, m.unread, m.flagged,
                    l.category, l.priority, l.reason
             FROM messages m
             JOIN message_folders mf ON mf.account_id = m.account_id AND mf.message_id = m.id
             JOIN folders f ON f.account_id = mf.account_id AND f.id = mf.folder_id
             LEFT JOIN ai_labels l ON l.account_id = m.account_id AND l.message_id = m.id
             WHERE 1 = 1",
        );
        let mut args: Vec<Box<dyn rusqlite::ToSql>> = vec![];
        if let Some(a) = &q.account_id {
            args.push(Box::new(a.clone()));
            sql += &format!(" AND m.account_id = ?{}", args.len());
        }
        if let Some(fid) = &q.folder_id {
            args.push(Box::new(fid.clone()));
            sql += &format!(" AND f.id = ?{}", args.len());
        }
        if let Some(role) = q.role {
            args.push(Box::new(role.as_str()));
            sql += &format!(" AND f.role = ?{}", args.len());
        }
        if let Some(c) = &q.category {
            args.push(Box::new(c.clone()));
            sql += &format!(" AND l.category = ?{}", args.len());
        }
        if let Some(p) = q.min_priority {
            args.push(Box::new(p));
            sql += &format!(" AND l.priority >= ?{}", args.len());
        }
        if let Some(s) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            // Trigram FTS needs >= 3 chars; fall back to LIKE for short queries.
            if s.chars().count() >= 3 {
                args.push(Box::new(format!("\"{}\"", s.replace('"', "\"\""))));
                sql += &format!(
                    " AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?{})",
                    args.len()
                );
            } else {
                args.push(Box::new(format!("%{s}%")));
                let n = args.len();
                sql += &format!(
                    " AND (m.subject LIKE ?{n} OR m.snippet LIKE ?{n} OR m.from_name LIKE ?{n} OR m.from_email LIKE ?{n})"
                );
            }
        }
        args.push(Box::new(q.limit.unwrap_or(100).min(500)));
        sql += &format!(" ORDER BY m.date DESC LIMIT ?{}", args.len());
        args.push(Box::new(q.offset.unwrap_or(0)));
        sql += &format!(" OFFSET ?{}", args.len());

        let conn = self.conn();
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), |r| {
            Ok(MessageListItem {
                account_id: r.get(0)?,
                id: r.get(1)?,
                thread_id: r.get(2)?,
                from: Address {
                    name: r.get(3)?,
                    email: r.get(4)?,
                },
                subject: r.get(5)?,
                snippet: r.get(6)?,
                date: r.get(7)?,
                unread: r.get(8)?,
                flagged: r.get(9)?,
                ai: match r.get::<_, Option<String>>(10)? {
                    Some(category) => Some(AiLabel {
                        category,
                        priority: r.get(11)?,
                        reason: r.get(12)?,
                    }),
                    None => None,
                },
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    // ---- AI results ------------------------------------------------------

    fn candidate(r: &rusqlite::Row<'_>) -> rusqlite::Result<AiCandidate> {
        Ok(AiCandidate {
            account_id: r.get(0)?,
            id: r.get(1)?,
            from: Address {
                name: r.get(2)?,
                email: r.get(3)?,
            },
            subject: r.get(4)?,
            snippet: r.get(5)?,
            date: r.get(6)?,
            raw: r.get(7)?,
        })
    }

    /// Messages in the same thread as `id` (itself included), oldest first, at most `limit`
    /// of the newest. Without a thread id, just the message.
    pub fn thread_messages(
        &self,
        account_id: &str,
        id: &str,
        limit: u32,
    ) -> AppResult<Vec<AiCandidate>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT account_id, id, from_name, from_email, subject, snippet, date, raw FROM messages
             WHERE account_id = ?1 AND (id = ?2 OR thread_id = (
               SELECT thread_id FROM messages WHERE account_id = ?1 AND id = ?2 AND thread_id IS NOT NULL))
             ORDER BY date DESC LIMIT ?3",
        )?;
        let mut rows = stmt
            .query_map(params![account_id, id, limit], Self::candidate)?
            .collect::<Result<Vec<_>, _>>()?;
        rows.reverse();
        Ok(rows)
    }

    /// The given messages, in the order asked; unknown ids are skipped.
    pub fn candidates(&self, ids: &[(String, String)]) -> AppResult<Vec<AiCandidate>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT account_id, id, from_name, from_email, subject, snippet, date, raw FROM messages
             WHERE account_id = ?1 AND id = ?2",
        )?;
        let mut out = vec![];
        for (a, id) in ids {
            if let Some(c) = stmt.query_row(params![a, id], Self::candidate).optional()? {
                out.push(c);
            }
        }
        Ok(out)
    }

    /// Unclassified inbox messages dated on or after `since` (RFC 3339), newest first.
    pub fn unclassified_inbox(&self, since: &str, limit: u32) -> AppResult<Vec<AiCandidate>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT m.account_id, m.id, m.from_name, m.from_email, m.subject, m.snippet, m.date, m.raw
             FROM messages m
             JOIN message_folders mf ON mf.account_id = m.account_id AND mf.message_id = m.id
             JOIN folders f ON f.account_id = mf.account_id AND f.id = mf.folder_id
             JOIN accounts a ON a.id = m.account_id
             LEFT JOIN ai_labels l ON l.account_id = m.account_id AND l.message_id = m.id
             WHERE f.role = 'inbox' AND l.message_id IS NULL AND m.date >= ?1 AND a.needs_auth = 0
             ORDER BY m.date DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![since, limit], Self::candidate)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn set_label(&self, account_id: &str, id: &str, label: &AiLabel) -> AppResult<()> {
        // Ignore messages deleted while the request was in flight.
        self.conn().execute(
            "INSERT INTO ai_labels (account_id, message_id, category, priority, reason, classified_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM messages WHERE account_id = ?1 AND id = ?2)
             ON CONFLICT (account_id, message_id) DO UPDATE SET
               category = excluded.category, priority = excluded.priority,
               reason = excluded.reason, classified_at = excluded.classified_at",
            params![account_id, id, label.category, label.priority, label.reason, now_ms()],
        )?;
        Ok(())
    }

    pub fn summary_cache(
        &self,
        account_id: &str,
        id: &str,
        locale: &str,
    ) -> AppResult<Option<serde_json::Value>> {
        let data: Option<String> = self
            .conn()
            .query_row(
                "SELECT data FROM ai_summaries WHERE account_id = ?1 AND message_id = ?2 AND locale = ?3",
                params![account_id, id, locale],
                |r| r.get(0),
            )
            .optional()?;
        Ok(data.and_then(|d| serde_json::from_str(&d).ok()))
    }

    pub fn set_summary_cache(
        &self,
        account_id: &str,
        id: &str,
        locale: &str,
        data: &serde_json::Value,
    ) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO ai_summaries (account_id, message_id, locale, data, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM messages WHERE account_id = ?1 AND id = ?2)
             ON CONFLICT (account_id, message_id, locale) DO UPDATE SET
               data = excluded.data, created_at = excluded.created_at",
            params![account_id, id, locale, data.to_string(), now_ms()],
        )?;
        Ok(())
    }

    pub fn get_summary(&self, account_id: &str, id: &str) -> AppResult<MessageSummary> {
        self.conn()
            .query_row(
                "SELECT id, thread_id, from_name, from_email, subject, snippet, date, unread, flagged
                 FROM messages WHERE account_id = ?1 AND id = ?2",
                params![account_id, id],
                |r| {
                    Ok(MessageSummary {
                        id: r.get(0)?,
                        thread_id: r.get(1)?,
                        from: Address { name: r.get(2)?, email: r.get(3)? },
                        subject: r.get(4)?,
                        snippet: r.get(5)?,
                        date: r.get(6)?,
                        unread: r.get(7)?,
                        flagged: r.get(8)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| AppError::NotFound(format!("message {id}")))
    }

    pub fn raw(&self, account_id: &str, id: &str) -> AppResult<Option<Vec<u8>>> {
        Ok(self
            .conn()
            .query_row(
                "SELECT raw FROM messages WHERE account_id = ?1 AND id = ?2",
                params![account_id, id],
                |r| r.get::<_, Option<Vec<u8>>>(0),
            )
            .optional()?
            .flatten())
    }

    pub fn set_raw(&self, account_id: &str, id: &str, raw: &[u8], snippet: &str) -> AppResult<()> {
        self.conn().execute(
            "UPDATE messages SET raw = ?3,
               snippet = CASE WHEN snippet = '' THEN ?4 ELSE snippet END
             WHERE account_id = ?1 AND id = ?2",
            params![account_id, id, raw, snippet],
        )?;
        Ok(())
    }

    pub fn set_flags(
        &self,
        account_id: &str,
        id: &str,
        unread: Option<bool>,
        flagged: Option<bool>,
    ) -> AppResult<()> {
        self.conn().execute(
            "UPDATE messages SET unread = COALESCE(?3, unread), flagged = COALESCE(?4, flagged)
             WHERE account_id = ?1 AND id = ?2",
            params![account_id, id, unread, flagged],
        )?;
        Ok(())
    }

    /// Reflect a move locally until the next sync confirms it.
    pub fn move_local(&self, account_id: &str, id: &str, from: &str, to: &str) -> AppResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM message_folders WHERE account_id = ?1 AND folder_id = ?2 AND message_id = ?3",
            params![account_id, from, id],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO message_folders (account_id, folder_id, message_id) VALUES (?1, ?2, ?3)",
            params![account_id, to, id],
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::FlagUpdate;

    fn account(id: &str) -> Account {
        Account {
            id: id.into(),
            kind: ProviderKind::Imap,
            email: format!("{id}@example.com"),
            display_name: None,
            imap: None,
            needs_auth: false,
        }
    }

    fn msg(id: &str, date: &str, subject: &str) -> MessageSummary {
        MessageSummary {
            id: id.into(),
            thread_id: None,
            from: Address {
                name: Some("山田".into()),
                email: "y@example.jp".into(),
            },
            subject: subject.into(),
            snippet: String::new(),
            date: date.into(),
            unread: true,
            flagged: false,
        }
    }

    fn folders() -> Vec<Folder> {
        vec![
            Folder {
                id: "INBOX".into(),
                name: "Inbox".into(),
                role: FolderRole::Inbox,
            },
            Folder {
                id: "Archive".into(),
                name: "Archive".into(),
                role: FolderRole::Archive,
            },
        ]
    }

    fn setup() -> Store {
        let s = Store::open_in_memory().unwrap();
        for id in ["a", "b"] {
            s.insert_account(&account(id)).unwrap();
            s.replace_folders(id, &folders()).unwrap();
        }
        s
    }

    #[test]
    fn ai_labels_threads_and_summaries() {
        let s = setup();
        let mut m1 = msg("1", "2026-12-01T09:00:00+09:00", "見積もり");
        m1.thread_id = Some("t".into());
        let mut m2 = msg("2", "2026-12-02T09:00:00+09:00", "Re: 見積もり");
        m2.thread_id = Some("t".into());
        let m3 = msg("3", "2026-12-03T09:00:00+09:00", "別件");
        let batch = SyncBatch {
            upserted: vec![m1.clone(), m2, m3],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &batch).unwrap();

        let thread = s.thread_messages("a", "2", 10).unwrap();
        assert_eq!(
            thread.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["1", "2"]
        );
        assert_eq!(s.thread_messages("a", "3", 10).unwrap().len(), 1);
        assert_eq!(s.thread_messages("a", "2", 1).unwrap()[0].id, "2");

        let pending = s
            .unclassified_inbox("2026-12-02T00:00:00+00:00", 10)
            .unwrap();
        assert_eq!(
            pending.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["3", "2"]
        );

        let label = AiLabel {
            category: "action".into(),
            priority: 4,
            reason: "依頼".into(),
        };
        s.set_label("a", "3", &label).unwrap();
        // Unknown messages are ignored.
        s.set_label("a", "nope", &label).unwrap();
        assert_eq!(
            s.unclassified_inbox("2026-12-02T00:00:00+00:00", 10)
                .unwrap()
                .len(),
            1
        );

        let q = MessageQuery {
            category: Some("action".into()),
            ..Default::default()
        };
        let listed = s.list_messages(&q).unwrap();
        assert_eq!(listed.len(), 1);
        let urgent = |p| MessageQuery {
            min_priority: Some(p),
            ..Default::default()
        };
        assert_eq!(s.list_messages(&urgent(4)).unwrap().len(), 1);
        assert_eq!(s.list_messages(&urgent(5)).unwrap().len(), 0);
        assert_eq!(listed[0].ai.as_ref(), Some(&label));

        // A re-sync keeps the label; deleting the message drops it.
        s.apply_batch(
            "a",
            "INBOX",
            &SyncBatch {
                upserted: vec![msg("3", "2026-12-03T09:00:00+09:00", "別件")],
                ..Default::default()
            },
        )
        .unwrap();
        assert!(s.list_messages(&q).unwrap()[0].ai.is_some());

        let data = serde_json::json!({ "summary": "S", "actionItems": [], "deadline": null });
        s.set_summary_cache("a", "1", "ja", &data).unwrap();
        assert_eq!(s.summary_cache("a", "1", "ja").unwrap(), Some(data));
        assert_eq!(s.summary_cache("a", "1", "en").unwrap(), None);

        s.delete_account("a").unwrap();
        let n: i64 = s
            .conn()
            .query_row("SELECT COUNT(*) FROM ai_labels", [], |r| r.get(0))
            .unwrap();
        let m: i64 = s
            .conn()
            .query_row("SELECT COUNT(*) FROM ai_summaries", [], |r| r.get(0))
            .unwrap();
        assert_eq!((n, m), (0, 0));
    }

    #[test]
    fn unified_inbox_merges_accounts_newest_first() {
        let s = setup();
        let b1 = SyncBatch {
            upserted: vec![msg("1", "2026-12-01T09:00:00+09:00", "古い")],
            next: SyncCursor(Some("c1".into())),
            ..Default::default()
        };
        let b2 = SyncBatch {
            upserted: vec![msg("9", "2026-12-02T09:00:00+09:00", "新しい")],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b1).unwrap();
        s.apply_batch("b", "INBOX", &b2).unwrap();

        let q = MessageQuery {
            role: Some(FolderRole::Inbox),
            ..Default::default()
        };
        let items = s.list_messages(&q).unwrap();
        assert_eq!(
            items.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(),
            ["新しい", "古い"]
        );
        assert_eq!(
            s.cursor("a", "INBOX").unwrap(),
            SyncCursor(Some("c1".into()))
        );

        let inbox = &s.list_folders("a").unwrap()[0];
        assert_eq!(
            (inbox.role, inbox.unread, inbox.total),
            (FolderRole::Inbox, 1, 1)
        );
    }

    #[test]
    fn flags_removals_and_present_set() {
        let s = setup();
        let b = SyncBatch {
            upserted: vec![
                msg("1", "2026-12-01T00:00:00Z", "one"),
                msg("2", "2026-12-02T00:00:00Z", "two"),
                msg("3", "2026-12-03T00:00:00Z", "three"),
            ],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b).unwrap();
        let b = SyncBatch {
            flag_updates: vec![(
                "1".into(),
                FlagUpdate {
                    unread: false,
                    flagged: true,
                },
            )],
            removed: vec!["2".into()],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b).unwrap();
        let b = SyncBatch {
            present: Some(vec!["1".into()]),
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b).unwrap();

        let items = s.list_messages(&MessageQuery::default()).unwrap();
        assert_eq!(items.len(), 1);
        assert!(!items[0].unread && items[0].flagged);
        // Orphaned messages are deleted, not just unlinked.
        assert!(s.get_summary("a", "2").is_err());
    }

    #[test]
    fn search_uses_fts_and_like() {
        let s = setup();
        let b = SyncBatch {
            upserted: vec![
                msg("1", "2026-12-01T00:00:00Z", "見積もりのご依頼"),
                msg("2", "2026-12-02T00:00:00Z", "Weekly newsletter"),
            ],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b).unwrap();
        let search = |q: &str| {
            s.list_messages(&MessageQuery {
                search: Some(q.into()),
                ..Default::default()
            })
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect::<Vec<_>>()
        };
        assert_eq!(search("見積もり"), ["1"]);
        assert_eq!(search("newsletter"), ["2"]);
        assert_eq!(search("見積"), ["1"]); // 2 chars -> LIKE
    }

    #[test]
    fn migrates_a_first_release_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mail.sqlite3");
        {
            // A database written by the first release: base schema, version 0.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(SCHEMA).unwrap();
            conn.execute(
                "INSERT INTO accounts (id, kind, email, created_at) VALUES ('a', 'imap', 'a@example.com', 0)",
                [],
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let accounts = store.list_accounts().unwrap();
        assert_eq!(accounts.len(), 1);
        assert!(!accounts[0].needs_auth);
        store.kv_set("k", "v").unwrap();
        drop(store);
        // Reopening does not re-run migrations.
        let store = Store::open(&path).unwrap();
        assert_eq!(store.kv_get("k").unwrap().as_deref(), Some("v"));
    }

    #[test]
    fn drafts_keep_the_newest_and_outbox_dequeues_only_unchanged() {
        let s = Store::open_in_memory().unwrap();
        let d = |t: i64, v: &str| DraftRecord {
            id: "d".into(),
            updated_at: t,
            data: serde_json::json!({ "v": v }),
        };
        assert!(s.put_draft(&d(2, "new")).unwrap());
        assert!(!s.put_draft(&d(1, "old")).unwrap());
        assert_eq!(s.get_draft("d").unwrap().unwrap().data["v"], "new");

        s.enqueue("draft", "d", 5).unwrap();
        s.enqueue("draft", "d", 3).unwrap(); // never moves backwards
        assert_eq!(s.pending_since("draft", "d").unwrap(), Some(5));
        s.dequeue("draft", "d", 4).unwrap(); // edited again after the push started
        assert_eq!(s.outbox(10).unwrap().len(), 1);
        s.dequeue("draft", "d", 5).unwrap();
        assert!(s.outbox(10).unwrap().is_empty());
    }

    #[test]
    fn raw_move_and_account_delete() {
        let s = setup();
        let b = SyncBatch {
            upserted: vec![msg("1", "2026-12-01T00:00:00Z", "x")],
            ..Default::default()
        };
        s.apply_batch("a", "INBOX", &b).unwrap();
        s.set_raw("a", "1", b"raw", "preview").unwrap();
        assert_eq!(s.raw("a", "1").unwrap().as_deref(), Some(&b"raw"[..]));
        assert_eq!(s.get_summary("a", "1").unwrap().snippet, "preview");

        s.move_local("a", "1", "INBOX", "Archive").unwrap();
        assert_eq!(s.folders_of_message("a", "1").unwrap()[0].id, "Archive");

        s.delete_account("a").unwrap();
        assert!(s
            .list_messages(&MessageQuery::default())
            .unwrap()
            .is_empty());
        assert_eq!(s.list_accounts().unwrap().len(), 1);
    }
}
