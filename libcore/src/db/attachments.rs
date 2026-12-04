//! Attachment metadata queries and removal.

use super::*;

/// One gallery entry: the file and what the gallery shows of its message.
pub struct MediaRow {
    pub attachment: Attachment,
    pub spoiler: bool,
    pub sent_at: i64,
    pub outgoing: bool,
    pub sender_sign_pk: Option<Vec<u8>>,
    pub expires_at: Option<i64>,
}

/// Available files of one chat, direct (`contact_id`) or group (`group_id`).
pub struct ChatStorage {
    pub contact_id: Option<i64>,
    pub group_id: Option<Vec<u8>>,
    pub files: i64,
    pub bytes: i64,
}

/// Outcome of removing local attachment content: `(attachment, message)` of
/// each removed file, how many were skipped, and the plaintext bytes freed.
#[derive(Default)]
pub struct RemovedAttachments {
    pub removed: Vec<(i64, i64)>,
    pub skipped: u32,
    pub freed: i64,
}

impl Db {
    pub fn list_attachments(&self, message_id: i64) -> Result<Vec<Attachment>> {
        self.with_conn(|c| c.prepare_cached(
            "SELECT id, message_id, name, size, key, path, chunk_size FROM attachments WHERE message_id = ?1")?
            .query_map(params![message_id], map_attachment)?.collect_rows())
    }

    pub fn list_attachments_for_messages(
        &self,
        ids: &[i64],
    ) -> Result<HashMap<i64, Vec<Attachment>>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let placeholders = (0..ids.len()).map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!("SELECT id, message_id, name, size, key, path, chunk_size FROM attachments WHERE message_id IN ({})", placeholders);
        self.with_conn(|c| {
            let mut s = c.prepare(&sql)?;
            let mut out: HashMap<i64, Vec<Attachment>> = HashMap::new();
            for row in s.query_map(rusqlite::params_from_iter(ids.iter()), map_attachment)? {
                let a = row?;
                out.entry(a.message_id).or_default().push(a);
            }
            Ok(out)
        })
    }

    /// Files of a direct chat that are still available: a deleted or expired
    /// message no longer lists its files, even before its own cleanup runs.
    pub fn list_attachments_for_contact(
        &self,
        contact_id: i64,
        limit: i64,
        by_size: bool,
        now: i64,
    ) -> Result<Vec<MediaRow>> {
        self.media_rows("m.contact_id = ?1 AND m.group_id IS NULL", contact_id, limit, by_size, now)
    }

    pub fn list_attachments_for_group(
        &self,
        group_id: &[u8],
        limit: i64,
        by_size: bool,
        now: i64,
    ) -> Result<Vec<MediaRow>> {
        self.media_rows("m.group_id = ?1", group_id, limit, by_size, now)
    }

    fn media_rows(
        &self,
        scope: &str,
        scope_arg: impl rusqlite::ToSql,
        limit: i64,
        by_size: bool,
        now: i64,
    ) -> Result<Vec<MediaRow>> {
        let order = if by_size {
            "a.size DESC, a.id DESC"
        } else {
            "m.id DESC, a.id DESC"
        };
        let sql = format!(
            "SELECT a.id, a.message_id, a.name, a.size, a.key, a.path, a.chunk_size,
                    m.sent_at, m.direction, m.sender_sign_pk, m.expires_at,
                    CASE WHEN substr(m.body,1,8)='GIPNY/1 ' AND json_valid(substr(m.body,9))
                       THEN COALESCE(json_extract(substr(m.body,9),'$.kind')='spoiler',0) ELSE 0 END
             FROM attachments a JOIN messages m ON m.id = a.message_id
             WHERE {scope} AND m.deleted_at IS NULL
               AND (m.expires_at IS NULL OR m.expires_at > ?2)
             ORDER BY {order} LIMIT ?3"
        );
        self.with_conn(|c| {
            c.prepare(&sql)?
                .query_map(params![scope_arg, now, limit], |r| {
                    Ok(MediaRow {
                        attachment: map_attachment(r)?,
                        sent_at: r.get(7)?,
                        outgoing: r.get::<_, i64>(8)? == 1,
                        sender_sign_pk: r.get(9)?,
                        expires_at: r.get(10)?,
                        spoiler: r.get(11)?,
                    })
                })?
                .collect_rows()
        })
    }

    /// What every chat's available files add up to, largest chat first.
    /// Sizes are the plaintext lengths the interface shows beside each file.
    pub fn storage_by_chat(&self, now: i64) -> Result<Vec<ChatStorage>> {
        self.with_conn(|c| {
            c.prepare_cached(
                "SELECT CASE WHEN m.group_id IS NULL THEN m.contact_id END, m.group_id, COUNT(*), COALESCE(SUM(a.size), 0)
                 FROM attachments a JOIN messages m ON m.id = a.message_id
                 WHERE m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?1)
                 GROUP BY 1, 2
                 ORDER BY 4 DESC, 3 DESC",
            )?
            .query_map(params![now], |r| {
                Ok(ChatStorage {
                    contact_id: r.get(0)?,
                    group_id: r.get(1)?,
                    files: r.get(2)?,
                    bytes: r.get(3)?,
                })
            })?
            .collect_rows()
        })
    }

    /// Drop the local content of chosen attachments and keep everything else
    /// of their messages: text, other files, replies, pins.
    ///
    /// A file still moving in parts is skipped; cancel it first. The sender's
    /// file ids stay blocked, so a late part or a repeated offer cannot bring
    /// the file back. Encrypted bytes are unlinked after the commit, and a
    /// failed unlink stays queued in `deleted_file_cleanup`.
    pub fn remove_attachment_content(
        &self,
        ids: &[i64],
        now: i64,
        attachment_dir: &Path,
    ) -> Result<RemovedAttachments> {
        let removed = {
            let _files = self.file_mutations.lock().map_err(|_| DbError::State)?;
            self.with_tx(|tx| {
                let mut out = RemovedAttachments::default();
                for &id in ids {
                    let row = tx
                        .query_row(
                            "SELECT a.message_id, a.size FROM attachments a
                             JOIN messages m ON m.id = a.message_id
                             WHERE a.id = ?1 AND m.deleted_at IS NULL
                               AND (m.expires_at IS NULL OR m.expires_at > ?2)",
                            params![id, now],
                            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                        )
                        .optional()?;
                    let Some((message_id, size)) = row else {
                        out.skipped += 1;
                        continue;
                    };
                    let moving: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM file_out f
                             JOIN file_out_peer p USING(file_id)
                             JOIN attachments a ON a.id = f.attachment_id
                             WHERE f.attachment_id = ?1 AND f.cancelled = 0 AND p.failed = 0
                               AND p.acked < ((a.size + a.chunk_size - 1) / a.chunk_size))",
                        params![id],
                        |r| r.get(0),
                    )?;
                    if moving {
                        out.skipped += 1;
                        continue;
                    }
                    tx.execute(
                        "INSERT OR IGNORE INTO deleted_file_cleanup(path)
                         SELECT path FROM attachments WHERE id = ?1
                           AND NOT EXISTS(SELECT 1 FROM attachments o
                                          WHERE o.path = attachments.path AND o.id != ?1)",
                        params![id],
                    )?;
                    tx.execute(
                        "INSERT OR IGNORE INTO dm_deleted_files(contact_id, file_id)
                         SELECT contact_id, file_id FROM file_completed WHERE attachment_id = ?1",
                        params![id],
                    )?;
                    tx.execute(
                        "DELETE FROM file_out_peer WHERE file_id IN
                         (SELECT file_id FROM file_out WHERE attachment_id = ?1)",
                        params![id],
                    )?;
                    tx.execute("DELETE FROM file_out WHERE attachment_id = ?1", params![id])?;
                    tx.execute("DELETE FROM attachments WHERE id = ?1", params![id])?;
                    out.freed += size;
                    out.removed.push((id, message_id));
                }
                Ok(out)
            })?
        };
        self.cleanup_deleted_files(attachment_dir)?;
        Ok(removed)
    }

    pub fn get_attachment(&self, id: i64) -> Result<Option<Attachment>> {
        self.with_conn(|c| c.prepare_cached(
            "SELECT id, message_id, name, size, key, path, chunk_size FROM attachments WHERE id = ?1")?
            .query_row(params![id], map_attachment).optional().map_err(Into::into))
    }

    pub fn delete_attachment(&self, id: i64) -> Result<()> {
        self.with_conn(|c| {
            c.execute("DELETE FROM attachments WHERE id = ?1", params![id])?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod gallery_tests {
    use super::*;

    fn file(name: &str, size: i64) -> NewAttachment {
        NewAttachment {
            name: name.into(),
            size,
            key: vec![1; 32],
            path: format!("{name}.bin"),
            chunk_size: None,
        }
    }

    #[test]
    fn gallery_hides_expired_files_and_removal_keeps_text_and_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open_plain(&dir.path().join("gallery.db")).unwrap();
        db.create_group(b"group", "group").unwrap();
        for name in ["big.bin", "small.bin", "old.bin"] {
            std::fs::write(dir.path().join(name), [1]).unwrap();
        }
        let live = db
            .insert_group_message(
                b"group",
                Some(&[3; 32]),
                Direction::In,
                "two files",
                100,
                Some(10_000),
                &[file("big", 900), file("small", 10)],
            )
            .unwrap();
        db.insert_group_message(
            b"group",
            Some(&[3; 32]),
            Direction::In,
            "gone",
            50,
            Some(200),
            &[file("old", 5000)],
        )
        .unwrap();

        let now = 500;
        let by_date = db.list_attachments_for_group(b"group", 10, false, now).unwrap();
        assert_eq!(by_date.len(), 2, "an expired message lists no files");
        assert!(by_date.iter().all(|row| row.attachment.message_id == live && !row.outgoing));
        assert_eq!(by_date[0].sender_sign_pk.as_deref(), Some(&[3u8; 32][..]));
        let by_size = db.list_attachments_for_group(b"group", 10, true, now).unwrap();
        assert_eq!(by_size[0].attachment.name, "big");

        let usage = db.storage_by_chat(now).unwrap();
        assert_eq!(usage.len(), 1);
        assert_eq!((usage[0].files, usage[0].bytes), (2, 910));
        assert_eq!(usage[0].group_id.as_deref(), Some(&b"group"[..]));

        let big = by_size[0].attachment.id;
        let outcome = db.remove_attachment_content(&[big, 9999], now, dir.path()).unwrap();
        assert_eq!(outcome.removed, vec![(big, live)]);
        assert_eq!((outcome.skipped, outcome.freed), (1, 900));
        assert!(!dir.path().join("big.bin").exists());
        assert!(dir.path().join("small.bin").exists());
        let message = db.get_message(live).unwrap().expect("text stays");
        assert_eq!(message.body, "two files");
        assert_eq!(db.list_attachments(live).unwrap().len(), 1);
        assert_eq!(db.storage_by_chat(now).unwrap()[0].bytes, 10);
    }
}
