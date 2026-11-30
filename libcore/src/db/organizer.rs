//! Local notebook, message references, and future deliveries in the encrypted profile.
use super::*;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalItem {
    pub id: i64,
    pub kind: String,
    pub body: String,
    pub created_at: i64,
    pub due_at: Option<i64>,
    pub message_id: Option<i64>,
    pub contact_id: Option<i64>,
    pub group_id: Option<String>,
    pub file_name: Option<String>,
    pub size: i64,
}

pub const PERSONAL_FILE_LIMIT: usize = 32 * 1024 * 1024;

impl Db {
    pub(super) fn migrate_organizer(conn: &Connection) -> Result<()> {
        conn.execute_batch("
        CREATE TABLE IF NOT EXISTS personal_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK(kind IN ('note','file','bookmark','reminder','scheduled')),
          body TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, due_at INTEGER,
          contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
          group_id BLOB REFERENCES groups(id) ON DELETE CASCADE,
          message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
          ttl_secs INTEGER, file_name TEXT, file_bytes BLOB
        );
        CREATE INDEX IF NOT EXISTS personal_due ON personal_items(kind,due_at);
        CREATE UNIQUE INDEX IF NOT EXISTS personal_source ON personal_items(kind,message_id) WHERE message_id IS NOT NULL;
        CREATE TRIGGER IF NOT EXISTS personal_message_deleted AFTER UPDATE OF deleted_at ON messages
          WHEN NEW.deleted_at IS NOT NULL BEGIN DELETE FROM personal_items WHERE message_id=NEW.id; END;
        ")?;
        Ok(())
    }

    pub fn save_note(&self, body: &str, file: Option<(&str, &[u8])>) -> Result<i64> {
        check_body(body)?;
        if body.trim().is_empty() && file.is_none() {
            return Err(DbError::State);
        }
        if let Some((name, data)) = file {
            if name.is_empty() || name.len() > 1024 || data.len() > PERSONAL_FILE_LIMIT {
                return Err(DbError::TooLarge);
            }
        }
        self.with_conn(|c| {
            c.execute("INSERT INTO personal_items(kind,body,created_at,file_name,file_bytes) VALUES(?1,?2,?3,?4,?5)",
                params![if file.is_some() { "file" } else { "note" },body,now_ms(),file.map(|v|v.0),file.map(|v|v.1)])?;
            Ok(c.last_insert_rowid())
        })
    }

    pub fn personal_file(&self, id: i64) -> Result<Vec<u8>> {
        self.with_conn(|c| {
            Ok(c.query_row(
                "SELECT file_bytes FROM personal_items WHERE id=?1 AND kind='file'",
                [id],
                |r| r.get(0),
            )?)
        })
    }

    pub fn save_message_reference(&self, message: i64, due: Option<i64>) -> Result<()> {
        let now = now_ms();
        if due.is_some_and(|v| v <= now || v > 8_640_000_000_000_000) {
            return Err(DbError::State);
        }
        self.with_tx(|tx| {
            let kind = if due.is_some() { "reminder" } else { "bookmark" };
            let (cid,gid): (Option<i64>,Option<Vec<u8>>) = tx.query_row(
                "SELECT contact_id,group_id FROM messages WHERE id=?1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?2)",
                params![message,now],|r| Ok((r.get(0)?,r.get(1)?)))?;
            tx.execute("INSERT INTO personal_items(kind,created_at,due_at,message_id,contact_id,group_id)
                VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(kind,message_id) WHERE message_id IS NOT NULL
                DO UPDATE SET due_at=excluded.due_at",params![kind,now,due,message,cid,gid])?;
            Ok(())
        })
    }

    pub fn schedule_text(
        &self,
        contact: Option<i64>,
        group: Option<&[u8]>,
        body: &str,
        due: i64,
        ttl_secs: i64,
    ) -> Result<()> {
        let now = now_ms();
        check_body(body)?;
        if contact.is_some() == group.is_some()
            || due <= now
            || due > 8_640_000_000_000_000
            || body.trim().is_empty()
            || !(0..=90 * 86_400).contains(&ttl_secs)
        {
            return Err(DbError::State);
        }
        self.with_tx(|tx| {
            if let Some(cid) = contact {
                let allowed: bool = tx.query_row("SELECT trust!=2 AND request_state!=1 FROM contacts WHERE id=?1",[cid],|r|r.get(0))?;
                if !allowed { return Err(DbError::State); }
            }
            tx.execute("INSERT INTO personal_items(kind,body,created_at,due_at,contact_id,group_id,ttl_secs)
                VALUES('scheduled',?1,?2,?3,?4,?5,?6)",params![body,now,due,contact,group,ttl_secs])?;
            Ok(())
        })
    }

    /// Conversion and removal of the scheduled record commit together. Starting the
    /// message lifetime here preserves the selected TTL even after a long lock.
    pub fn enqueue_due_texts(
        &self,
        own_sign: &[u8],
        now: i64,
    ) -> Result<Vec<(Option<i64>, Option<Vec<u8>>)>> {
        self.with_tx(|tx| {
            let mut query = tx.prepare("SELECT p.id,p.body,p.contact_id,p.group_id,p.ttl_secs
                FROM personal_items p LEFT JOIN contacts c ON c.id=p.contact_id WHERE p.kind='scheduled'
                AND p.due_at<=?1 AND (p.group_id IS NOT NULL OR (c.trust!=2 AND c.request_state!=1)) ORDER BY p.due_at,p.id LIMIT 64")?;
            let rows = query.query_map([now],|r| Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<i64>>(2)?,r.get::<_,Option<Vec<u8>>>(3)?,r.get::<_,u32>(4)?)))?.collect_rows()?;
            drop(query);
            let mut chats = Vec::new();
            for (id,body,contact,group,ttl) in rows {
                let expiry = MessageLifetime::For(std::time::Duration::from_secs(u64::from(ttl))).expiry(now)?;
                tx.execute("INSERT INTO messages(contact_id,group_id,sender_sign_pk,direction,body,sent_at,expires_at)
                    VALUES(?1,?2,?3,1,?4,?5,?6)",params![contact,group,group.as_ref().map(|_|own_sign),body,now,expiry])?;
                let message = tx.last_insert_rowid();
                if let Some(gid) = group.as_deref() {
                    tx.execute("INSERT INTO pending_outbound(msg_id,recipient_contact_id,send_attempts,created_at)
                        SELECT ?1,c.id,0,?2 FROM group_members m JOIN contacts c ON c.identity_dh=m.dh_pk
                        WHERE m.group_id=?3 AND m.is_self=0 AND c.trust!=2 AND c.request_state!=1",params![message,now,gid])?;
                }
                tx.execute("DELETE FROM personal_items WHERE id=?1",[id])?;
                chats.push((contact,group));
            }
            Ok(chats)
        })
    }

    pub fn list_personal_items(&self, section: &str) -> Result<Vec<PersonalItem>> {
        if !matches!(section, "notebook" | "reminder" | "scheduled") {
            return Err(DbError::State);
        }
        self.with_conn(|c| c.prepare_cached("SELECT p.id,p.kind,COALESCE(m.body,p.body),p.created_at,p.due_at,p.message_id,
            p.contact_id,p.group_id,p.file_name,COALESCE(length(p.file_bytes),0) FROM personal_items p
            LEFT JOIN messages m ON p.message_id=m.id WHERE (p.kind=?1 OR (?1='notebook' AND p.kind IN ('note','file','bookmark')))
            AND (p.message_id IS NULL OR (m.id IS NOT NULL AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>?2)))
            ORDER BY COALESCE(p.due_at,-p.created_at),p.id DESC")?
            .query_map(params![section,now_ms()], |r| Ok(PersonalItem {
                id:r.get(0)?,kind:r.get(1)?,body:r.get(2)?,created_at:r.get(3)?,due_at:r.get(4)?,message_id:r.get(5)?,
                contact_id:r.get(6)?,group_id:r.get::<_,Option<Vec<u8>>>(7)?.map(|v|hex(&v)),file_name:r.get(8)?,size:r.get(9)?,
            }))?.collect_rows())
    }

    pub fn remove_personal_item(&self, id: i64) -> Result<()> {
        self.with_conn(|c| {
            c.execute("DELETE FROM personal_items WHERE id=?1", [id])?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_binding::{self as binding, BindingError, DeviceKeyProvider};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use zeroize::Zeroizing;

    struct MemoryCredentials(Mutex<HashMap<String, [u8; 32]>>);
    impl DeviceKeyProvider for MemoryCredentials {
        fn kind(&self) -> &'static str { "organizer-test-memory-v2" }
        fn seal(&self, id: &str, secret: &[u8; 32]) -> binding::Result<Vec<u8>> {
            self.0.lock().unwrap().insert(id.to_string(), *secret);
            Ok(Vec::new())
        }
        fn unseal(&self, id: &str, wrapped: &[u8]) -> binding::Result<Zeroizing<[u8; 32]>> {
            if !wrapped.is_empty() { return Err(BindingError::InvalidMetadata); }
            self.0.lock().unwrap().get(id).map(|key| Zeroizing::new(*key)).ok_or(BindingError::MissingCredential)
        }
        fn delete(&self, id: &str) -> binding::Result<()> {
            self.0.lock().unwrap().remove(id);
            Ok(())
        }
    }

    #[test]
    fn notebook_and_references_survive_unlock_and_follow_the_source() {
        // Vault creation needs a device-credential provider; use the crate's
        // thread-local test provider so the test is independent of the host OS
        // keychain (macOS CI has none).
        binding::with_test_provider(
            Arc::new(MemoryCredentials(Mutex::new(HashMap::new()))),
            || {
                let dir = tempfile::tempdir().unwrap();
                let vault = crate::Vault::create_with_params(
                    dir.path(),
                    "organizer password",
                    None,
                    crate::DuressMode::Wipe,
                    10,
                    crate::security::ArgonParams {
                        m: 8192,
                        t: 1,
                        p: 1,
                    },
                )
                .unwrap();
                let crate::UnlockOutcome::Primary(key) = vault.unlock("organizer password").unwrap() else {
                    panic!()
                };
                let path = dir.path().join("profile.db");
                let db = Db::open(&path, &key).unwrap();
                db.configure_dm_identity(&[9; 32]).unwrap();
                let peer = db
                    .add_contact(&[1; 32], &[2; 32], "", "Alice", None)
                    .unwrap();
                let attachment = db
                    .save_note(
                        "private file caption",
                        Some(("offline.txt", b"offline file content")),
                    )
                    .unwrap();
                db.save_note("https://example.org/private", None).unwrap();
                // An incoming letter carries the sender's origin; deletion needs it.
                let msg = db
                    .insert_message_with_origin(
                        peer,
                        Direction::In,
                        "private source",
                        now_ms(),
                        None,
                        &[],
                        Some(41),
                    )
                    .unwrap();
                db.save_message_reference(msg, None).unwrap();
                db.save_message_reference(msg, None).unwrap();
                db.save_message_reference(msg, Some(now_ms() + 60_000))
                    .unwrap();
                drop(db);
                let bytes = std::fs::read(&path).unwrap();
                assert!(!bytes.windows(7).any(|w| w == b"private" || w == b"offline"));
                let db = Db::open(&path, &key).unwrap();
                assert_eq!(
                    db.personal_file(attachment).unwrap(),
                    b"offline file content"
                );
                assert_eq!(db.list_personal_items("notebook").unwrap().len(), 3);
                assert_eq!(
                    db.list_personal_items("reminder").unwrap()[0].message_id,
                    Some(msg)
                );
                db.delete_dm_message(msg).unwrap();
                assert_eq!(db.list_personal_items("notebook").unwrap().len(), 2);
                assert!(db.list_personal_items("reminder").unwrap().is_empty());
                assert!(db.save_message_reference(msg, None).is_err());
            },
        );
    }

    #[test]
    fn overdue_messages_are_promoted_once_after_reopen_with_the_full_ttl() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("profile.db");
        let db = Db::open_plain(&path).unwrap();
        let peer = db
            .add_contact(&[1; 32], &[2; 32], "", "Alice", None)
            .unwrap();
        db.configure_dm_identity(&[9; 32]).unwrap();
        db.create_group(&[8; 32], "G").unwrap();
        db.add_group_member(&[8; 32], &[1; 32], &[2; 32], "", "Alice", false)
            .unwrap();
        let due = now_ms() + 60_000;
        db.schedule_text(Some(peer), None, "direct", due, 60)
            .unwrap();
        db.schedule_text(None, Some(&[8; 32]), "group", due, 65)
            .unwrap();
        assert!(db.enqueue_due_texts(&[9; 32], due - 1).unwrap().is_empty());
        drop(db);
        let db = Db::open_plain(&path).unwrap();
        let late = due + 120_000;
        assert_eq!(db.enqueue_due_texts(&[9; 32], late).unwrap().len(), 2);
        assert!(db.enqueue_due_texts(&[9; 32], late).unwrap().is_empty());
        assert!(db.list_personal_items("scheduled").unwrap().is_empty());
        let direct = db.list_unsent_outgoing(peer, 50).unwrap();
        assert_eq!(direct.len(), 1);
        assert_eq!(direct[0].expires_at, Some(late + 60_000));
        assert!(direct[0].dm_seq.is_some());
        let pending = db
            .pending_outbound_for_recipient(peer, late, 100, 1000, 10)
            .unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(
            db.get_message(pending[0]).unwrap().unwrap().expires_at,
            Some(late + 65_000)
        );
    }
}
