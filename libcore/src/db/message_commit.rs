//! Publish messages and their file/control metadata in one transaction. Disk
//! preparation happens before this boundary; no network work runs under it.
use super::*;
use crate::files::{self, Received};
use crate::session::{WirePayload, CONSOLE_COMMAND};
use std::time::Duration;

const DEFAULT_MESSAGE_TTL: Duration = Duration::from_secs(30 * 86_400);
const MAX_MESSAGE_TTL: Duration = Duration::from_secs(90 * 86_400);

/// The composer supplies a duration. A forwarded message can instead carry
/// the source's absolute expiry so that preparing its files cannot extend it.
#[derive(Clone, Copy)]
pub enum MessageLifetime {
    For(Duration),
    Until(i64),
}

impl From<Option<Duration>> for MessageLifetime {
    fn from(ttl: Option<Duration>) -> Self {
        Self::For(ttl.unwrap_or(DEFAULT_MESSAGE_TTL))
    }
}

impl MessageLifetime {
    pub fn wire_ttl_ms(sent_at:i64, expires_at:Option<i64>)->Option<i64>{
        expires_at.map(|until|until.saturating_sub(sent_at).clamp(0, MAX_MESSAGE_TTL.as_millis() as i64))
    }
    pub fn expiry(self, sent_at: i64) -> Result<Option<i64>> {
        match self {
            Self::For(ttl) if ttl <= MAX_MESSAGE_TTL => sent_at
                .checked_add(ttl.as_millis() as i64)
                .map(Some)
                .ok_or(DbError::State),
            Self::Until(until) if until > sent_at => {
                Ok(Some(until.min(sent_at.saturating_add(MAX_MESSAGE_TTL.as_millis() as i64))))
            }
            _ => Err(DbError::State),
        }
    }
}

pub struct NewOutgoingDm<'a> {
    pub contact_id: i64,
    pub body: &'a str,
    pub sent_at: i64,
    pub expires_at: Option<i64>,
    pub reply_to: Option<i64>,
    pub buttons: Option<&'a [u8]>,
    pub notify_sound: Option<&'a [u8]>,
    pub console: Option<&'a [u8]>,
}

#[derive(Debug)]
pub struct IncomingCommit {
    pub id: i64,
    pub inserted: bool,
    pub pending: bool,
    pub deleted: bool,
}

impl Db {
    pub(super) fn rich_activity(body: &str) -> bool {
        let Some(json) = body.strip_prefix("GIPNY/1! ") else { return false };
        if json.len() > 128 * 1024 { return false; }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else { return false };
        let hex = |v: &str, len| v.len() == len && v.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if !value["seq"].as_u64().is_some_and(|seq| (1..9_007_199_254_740_991).contains(&seq))
            || !value["nonce"].as_str().is_some_and(|v| hex(v, 32)) {
            return false;
        }
        let item = value["item"].as_u64().is_some_and(|n| n < 24);
        match value["kind"].as_str() {
            Some("reaction") => matches!(value["emoji"].as_str(), Some("👍" | "❤️" | "😂" | "🎉" | "😮" | "😢"))
                && value["enabled"].is_boolean(),
            Some("check") => item && value["enabled"].is_boolean(),
            Some("vote") => item,
            Some("close") => value["votes"].as_array().is_some_and(|votes| votes.len() <= 2048 && votes.iter().all(|v| {
                let Some(stamp) = v.as_str() else { return false };
                let mut parts = stamp.split('/');
                parts.next().is_some_and(|p| hex(p, 64)) && parts.next().is_some_and(|p| hex(p, 32))
                    && parts.next().is_some_and(|p| (1..=2).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
                    && parts.next().is_some_and(|p| (1..=16).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()))
                    && parts.next().is_none()
            })),
            _ => false,
        }
    }

    pub(super) fn require_reply_target(
        tx: &Transaction<'_>, reply: Option<i64>, contact: Option<i64>, group: Option<&[u8]>,
    ) -> Result<()> {
        let Some(id) = reply else { return Ok(()); };
        let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM messages WHERE id=?1
            AND contact_id IS ?2 AND group_id IS ?3 AND deleted_at IS NULL
            AND (expires_at IS NULL OR expires_at>?4) AND rich_activity=0)",
            params![id,contact,group,now_ms()], |row| row.get(0))?;
        if valid { Ok(()) } else { Err(DbError::State) }
    }

    pub fn commit_outgoing_dm(
        &self,
        message: &NewOutgoingDm<'_>,
        attachments: &[NewGroupAttachment],
    ) -> Result<i64> {
        check_body(message.body)?;
        if attachments.len() > files::MAX_MESSAGE_FILES {
            return Err(DbError::TooLarge);
        }
        for staged in attachments {
            if staged.attachment.chunk_size.is_some() != staged.file_offer.is_some() {
                return Err(DbError::State);
            }
        }
        self.with_tx(|tx| {
            Self::require_reply_target(tx, message.reply_to, Some(message.contact_id), None)?;
            let allowed: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM contacts
                WHERE id=?1 AND trust!=2 AND request_state!=1)",
                params![message.contact_id],
                |r| r.get(0),
            )?;
            if !allowed {
                return Err(DbError::State);
            }
            tx.execute(
                "INSERT INTO messages(contact_id,direction,body,sent_at,expires_at,reply_to,rich_activity)
                VALUES(?1,1,?2,?3,?4,?5,?6)",
                params![
                    message.contact_id,
                    message.body,
                    message.sent_at,
                    message.expires_at,
                    message.reply_to,
                    message.reply_to.is_some() && Self::rich_activity(message.body)
                ],
            )?;
            let id = tx.last_insert_rowid();
            for (prefix, value) in [
                ("buttons", message.buttons),
                ("sound", message.notify_sound),
                ("console", message.console),
            ] {
                if let Some(value) = value {
                    tx.execute(
                        "INSERT INTO settings(k,v) VALUES(?1,?2)",
                        params![format!("{prefix}_{id}"), value],
                    )?;
                }
            }
            for staged in attachments {
                insert_attachments(tx, id, std::slice::from_ref(&staged.attachment))?;
                let attachment_id = tx.last_insert_rowid();
                if let Some((file_id, sha256)) = staged.file_offer {
                    tx.execute(
                        "INSERT INTO file_out(file_id,attachment_id,message_id,sha256,created_at)
                        VALUES(?1,?2,?3,?4,?5)",
                        params![
                            file_id.as_slice(),
                            attachment_id,
                            id,
                            sha256.as_slice(),
                            message.sent_at
                        ],
                    )?;
                    tx.execute(
                        "INSERT INTO file_out_peer(file_id,contact_id) VALUES(?1,?2)",
                        params![file_id.as_slice(), message.contact_id],
                    )?;
                }
            }
            Ok(id)
        })
    }

    /// Atomically keep a new incoming message, inline files, multipart offers,
    /// reply and control metadata. Pending contacts keep bounded offer metadata
    /// without creating a multipart file or receiving any parts. Their consent
    /// is rechecked by apply_file_chunk, including after restart.
    pub fn commit_incoming_message(
        &self,
        contact_id: i64,
        payload: &WirePayload,
        attachments: &[NewAttachment],
    ) -> Result<IncomingCommit> {
        self.commit_incoming_filtered(contact_id, payload, attachments, &[])
    }

    pub(crate) fn commit_incoming_filtered(
        &self, contact_id: i64, payload: &WirePayload, attachments: &[NewAttachment], declined_inline: &[(String,u64)],
    ) -> Result<IncomingCommit> {
        check_body(&payload.body)?;
        files::validate_message_files(payload)?;
        if attachments.len() + declined_inline.len() != payload.attachments.len()
            || attachments.iter().any(|a| a.chunk_size.is_some())
        {
            return Err(DbError::State);
        }
        let origin = i64::try_from(payload.origin_msg_id).map_err(|_| DbError::State)?;
        let buttons = payload
            .buttons
            .as_ref()
            .map(bincode::serialize)
            .transpose()
            .map_err(|_| DbError::State)?;
        let console = payload
            .console
            .as_ref()
            .map(bincode::serialize)
            .transpose()
            .map_err(|_| DbError::State)?;
        self.with_tx(|tx| {
            let (sender, trust, request): (Vec<u8>, i64, i64) = tx.query_row(
                "SELECT identity_sign,trust,request_state FROM contacts WHERE id=?1", params![contact_id],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            let pending = request == RequestState::Incoming.to_i64();
            if trust == TrustLevel::Blocked.to_i64() || (pending && !files::is_request_content(payload)) {
                return Err(DbError::State);
            }
            let group = payload.group.as_ref().map(|g| g.id.as_slice());
            let existing: Option<(i64, bool)> = if origin > 0 {
                match group {
                    Some(gid) => tx.query_row("SELECT id,deleted_at IS NOT NULL FROM messages
                        WHERE group_id=?1 AND sender_sign_pk=?2 AND origin_msg_id=?3 ORDER BY id DESC LIMIT 1",
                        params![gid,sender,origin], |r| Ok((r.get(0)?,r.get(1)?))).optional()?,
                    None => tx.query_row("SELECT id,deleted_at IS NOT NULL FROM messages
                        WHERE contact_id=?1 AND group_id IS NULL AND direction=0 AND origin_msg_id=?2 ORDER BY id DESC LIMIT 1",
                        params![contact_id,origin], |r| Ok((r.get(0)?,r.get(1)?))).optional()?,
                }
            } else { None };
            if let Some((id, deleted)) = existing {
                // New records are already complete. Replays never add files to
                // an old/deleted message, reset keys, or re-run a command.
                if !deleted {
                    Self::queue_stored_receipt(tx, contact_id, id, now_ms())?;
                }
                return Ok(IncomingCommit { id, inserted: false, pending, deleted });
            }
            // A replay after automatic history clearing must restore only its
            // receipt. The receiver already committed and cleared the body.
            if origin > 0 {
                if let Some(id) = Self::requeue_received_origin(tx, contact_id, origin, group, now_ms())? {
                    return Ok(IncomingCommit { id, inserted: false, pending, deleted: true });
                }
            }
            // Attachment staging and waiting for the DB lock can cross the TTL.
            if payload.content_expired(now_ms()) {
                return Err(DbError::State);
            }
            let expires_at = payload.ttl_ms.map(|ttl| payload.sent_at.saturating_add(ttl));
            if group.is_none() {
                let deleted: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM dm_tombstones
                    WHERE contact_id=?1 AND author=?2 AND origin=?3 AND sent_at=?4)",
                    params![contact_id,sender,origin,payload.sent_at], |r| r.get(0))?;
                if deleted { return Err(DbError::State); }
            }
            let reply = if let Some(reply) = &payload.reply_to {
                let reply_origin = i64::try_from(reply.origin_msg_id).map_err(|_| DbError::State)?;
                match group {
                    Some(gid) => tx.query_row("SELECT id FROM messages WHERE group_id=?1 AND sender_sign_pk=?2
                        AND ((direction=0 AND origin_msg_id=?3) OR (direction=1 AND id=?3)) ORDER BY id DESC LIMIT 1",
                        params![gid,reply.sender_sign_pk,reply_origin], |r| r.get::<_,i64>(0)).optional()?,
                    None => tx.query_row("SELECT id FROM messages WHERE contact_id=?1 AND group_id IS NULL AND sender_sign_pk=?2
                        AND ((direction=0 AND origin_msg_id=?3) OR (direction=1 AND id=?3)) ORDER BY id DESC LIMIT 1",
                        params![contact_id,reply.sender_sign_pk,reply_origin], |r| r.get::<_,i64>(0)).optional()?,
                }
            } else { None };
            tx.execute("INSERT INTO messages(contact_id,group_id,sender_sign_pk,direction,body,sent_at,expires_at,origin_msg_id,reply_to)
                VALUES(?1,?2,?3,0,?4,?5,?6,?7,?8)", params![group.is_none().then_some(contact_id),group,sender,
                payload.body,payload.sent_at,expires_at,origin,reply])?;
            let id = tx.last_insert_rowid();
            if payload.reply_to.is_some() && Self::rich_activity(&payload.body) {
                tx.execute("UPDATE messages SET rich_activity=1,read=1 WHERE id=?1", params![id])?;
            }
            if let Some(reference) = payload.reply_to.as_ref().filter(|_| reply.is_none()) {
                tx.execute("INSERT INTO pending_replies(message_id,author,origin) VALUES(?1,?2,?3)",
                    params![id, reference.sender_sign_pk, reference.origin_msg_id as i64])?;
            }
            if origin > 0 {
                tx.execute("UPDATE messages SET reply_to=?1 WHERE id IN
                    (SELECT message_id FROM pending_replies WHERE author=?2 AND origin=?3)
                    AND id!=?1 AND group_id IS ?4 AND contact_id IS ?5",
                    params![id,sender,origin,group,group.is_none().then_some(contact_id)])?;
                tx.execute("DELETE FROM pending_replies WHERE author=?1 AND origin=?2 AND
                    message_id IN (SELECT id FROM messages WHERE reply_to=?3)",params![sender,origin,id])?;
            }
            if origin > 0 {
                Self::queue_stored_receipt(tx, contact_id, id, now_ms())?;
            }
            insert_attachments(tx, id, attachments)?;
            for (name,size) in declined_inline {
                tx.execute("INSERT INTO file_failures(file_id,contact_id,message_id,name,size,status)
                    VALUES(randomblob(16),?1,?2,?3,?4,'cancelled')",params![contact_id,id,name,*size as i64])?;
            }
            for (prefix, value) in [("buttons", buttons.as_deref()), ("console", console.as_deref()),
                ("sound", payload.notify_sound.as_ref().map(|s| s.as_bytes()))] {
                if let Some(value) = value {
                    tx.execute("INSERT INTO settings(k,v) VALUES(?1,?2)", params![format!("{prefix}_{id}"),value])?;
                }
            }
            if group.is_none() && payload.console.as_ref().is_some_and(|c| c.kind == CONSOLE_COMMAND) {
                tx.execute("INSERT INTO settings(k,v) VALUES(?1,?2)", params![format!("console_pending_{id}"),b"1".as_slice()])?;
            }
            let (total, peer): (i64, i64) = tx.query_row("SELECT COUNT(*),COALESCE(SUM(contact_id=?1),0) FROM file_in",
                params![contact_id], |r| Ok((r.get(0)?,r.get(1)?)))?;
            let (mut total, mut peer) = (total as usize, peer as usize);
            // Read in this transaction: a part cannot slip in between the offer
            // and the decision to wait for the recipient.
            let policy = files::policy::DownloadPolicy::from_setting(tx.query_row(
                "SELECT v FROM settings WHERE k=?1",
                params![files::policy::SETTING_DOWNLOAD_POLICY],
                |r| r.get::<_, Vec<u8>>(0)).optional()?.as_deref());
            for offer in &payload.files {
                // A file id belongs to one message. Completed/cancelled files
                // cannot be resurrected with a new origin id.
                let used: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM file_in WHERE contact_id=?1 AND file_id=?2
                    UNION ALL SELECT 1 FROM file_completed WHERE contact_id=?1 AND file_id=?2
                    UNION ALL SELECT 1 FROM dm_deleted_files WHERE contact_id=?1 AND file_id=?2)",
                    params![contact_id,offer.file_id.as_slice()], |r| r.get(0))?;
                if used { return Err(DbError::State); }
                if total >= files::MAX_INCOMING_FILES || peer >= files::MAX_INCOMING_PER_CONTACT {
                    return Err(DbError::TooLarge);
                }
                let total_parts = files::chunk_count(offer.size, offer.chunk_size);
                let cipher = crate::crypto::AttachmentCipher::generate();
                let name: [u8;24] = crate::crypto::random_array();
                tx.execute("INSERT INTO file_in(file_id,contact_id,message_id,name,size,sha256,chunk_size,path,key,bits,created_at)
                    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)", params![offer.file_id.as_slice(),contact_id,id,offer.name,
                    offer.size as i64,offer.sha256.as_slice(),offer.chunk_size,hex(&name),cipher.key().as_slice(),Received::new(total_parts).bits(),now_ms()])?;
                if !policy.auto(&offer.name, offer.size) {
                    tx.execute("INSERT OR IGNORE INTO file_in_hold(file_id,contact_id) VALUES(?1,?2)",
                        params![offer.file_id.as_slice(),contact_id])?;
                    // Parts that raced their offer are not kept for a file nobody
                    // asked for yet; the sender resends after the tap.
                    tx.execute("DELETE FROM file_early WHERE contact_id=?1 AND file_id=?2",
                        params![contact_id,offer.file_id.as_slice()])?;
                }
                if group.is_none() {
                    let mismatched_early: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM dm_early_files
                        WHERE contact_id=?1 AND file_id=?2 AND (author!=?3 OR origin!=?4 OR sent_at!=?5))",
                        params![contact_id,offer.file_id.as_slice(),sender,origin,payload.sent_at], |r| r.get(0))?;
                    if mismatched_early {
                        tx.execute("DELETE FROM file_early WHERE contact_id=?1 AND file_id=?2", params![contact_id,offer.file_id.as_slice()])?;
                    }
                    tx.execute("INSERT INTO dm_message_files(message_id,contact_id,file_id) VALUES(?1,?2,?3)",
                        params![id,contact_id,offer.file_id.as_slice()])?;
                    tx.execute("DELETE FROM dm_early_files WHERE contact_id=?1 AND file_id=?2", params![contact_id,offer.file_id.as_slice()])?;
                }
                total += 1;
                peer += 1;
            }
            Ok(IncomingCommit { id, inserted: true, pending, deleted: false })
        })
    }

    pub fn can_receive_files(&self, contact_id: i64) -> Result<bool> {
        self.with_conn(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM contacts
            WHERE id=?1 AND trust!=2 AND request_state!=1)",
                params![contact_id],
                |r| r.get(0),
            )?)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::StagedAttachments;
    use crate::session::{WireAttachment, WireConsole, WireFileChunk, WireFileOffer};
    use sha2::{Digest, Sha256};

    #[test]
    fn message_lifetime_defaults_range_and_forwarded_deadline() {
        let sent = 1000;
        assert_eq!(MessageLifetime::from(None).expiry(sent).unwrap(), Some(sent + 30 * 86_400_000));
        assert_eq!(MessageLifetime::For(Duration::ZERO).expiry(sent).unwrap(), Some(sent));
        assert_eq!(MessageLifetime::For(MAX_MESSAGE_TTL).expiry(sent).unwrap(), Some(sent + 90 * 86_400_000));
        assert!(MessageLifetime::For(MAX_MESSAGE_TTL + Duration::from_secs(1)).expiry(sent).is_err());
        assert!(MessageLifetime::For(Duration::MAX).expiry(sent).is_err());
        assert_eq!(MessageLifetime::wire_ttl_ms(i64::MIN,Some(i64::MAX)), Some(90*86_400_000));
        assert_eq!(MessageLifetime::wire_ttl_ms(i64::MAX,Some(i64::MIN)), Some(0));
        assert_eq!(MessageLifetime::wire_ttl_ms(sent,None),None);
        assert_eq!(MessageLifetime::Until(sent + 1234).expiry(sent).unwrap(), Some(sent + 1234));
        assert!(MessageLifetime::Until(sent).expiry(sent).is_err());
        let letter = WirePayload::simple(7, String::from("message"), vec![], sent, Some(1234));
        assert!(!letter.content_expired(sent + 1233));
        assert!(letter.content_expired(sent + 1234));
        let control = WirePayload::simple(0, String::new(), vec![], sent, None);
        assert!(!control.content_expired(i64::MAX));
    }

    #[test]
    fn expired_inbound_file_offer_cannot_publish_message_or_file() {
        let directory = tempfile::tempdir().unwrap();
        let (db, peer) = database(&directory.path().join("history.db"));
        let mut payload = incoming("expired");
        payload.sent_at = now_ms() - 60_000;
        payload.ttl_ms = Some(60_000);
        assert!(matches!(db.commit_incoming_message(peer, &payload, &[]), Err(DbError::State)));
        assert_eq!(count(&db, "messages"), 0);
        assert_eq!(count(&db, "file_in"), 0);
    }

    fn database(path: &Path) -> (Db, i64) {
        let db = Db::open_plain(path).unwrap();
        db.configure_dm_identity(&[1; 32]).unwrap();
        let peer = db
            .add_contact(&[2; 32], &[3; 32], "", "peer", None)
            .unwrap();
        (db, peer)
    }

    fn incoming(body: &str) -> WirePayload {
        let mut payload = WirePayload::simple(77, body.into(), vec![], 1_800_000_000_000, None);
        payload.files.push(WireFileOffer {
            file_id: [4; 16],
            name: "document.bin".into(),
            size: 3,
            sha256: Sha256::digest(b"abc").into(),
            chunk_size: files::CHUNK_SIZE,
        });
        payload
    }

    fn count(db: &Db, table: &str) -> i64 {
        db.with_conn(|conn| {
            Ok(conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?)
        })
        .unwrap()
    }

    #[test]
    fn pending_file_only_and_text_file_survive_reopen_without_receiving_before_consent() {
        for body in ["", "text and a file"] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("receiver.db");
            let attachment_dir = dir.path().join("attachments");
            std::fs::create_dir(&attachment_dir).unwrap();
            let (db, peer) = database(&path);
            db.set_contact_request_state(peer, RequestState::Incoming)
                .unwrap();
            let payload = incoming(body);
            let saved = db.commit_incoming_message(peer, &payload, &[]).unwrap();
            assert!(saved.inserted && saved.pending);
            assert_eq!(db.get_message(saved.id).unwrap().unwrap().body, body);
            let chunk = WireFileChunk {
                file_id: [4; 16],
                index: 0,
                data: b"abc".to_vec(),
            };
            assert!(db
                .apply_file_chunk(peer, &chunk, None, &attachment_dir)
                .unwrap()
                .is_none());
            assert_eq!(count(&db, "file_early"), 0);
            assert_eq!(std::fs::read_dir(&attachment_dir).unwrap().count(), 0);
            let key = db.file_in(&chunk.file_id, peer).unwrap().unwrap().key;
            let duplicate = db.commit_incoming_message(peer, &payload, &[]).unwrap();
            assert!(!duplicate.inserted);
            assert_eq!(duplicate.id, saved.id);
            assert_eq!(db.file_in(&chunk.file_id, peer).unwrap().unwrap().key, key);
            drop(db);
            let db = Db::open_plain(&path).unwrap();
            assert!(!db.can_receive_files(peer).unwrap());
            db.set_contact_request_state(peer, RequestState::None)
                .unwrap();
            let update = db
                .apply_file_chunk(peer, &chunk, None, &attachment_dir)
                .unwrap()
                .unwrap();
            assert!(update.received.complete() && !update.broken);
            let attachment = db.list_attachments(saved.id).unwrap().remove(0);
            let bytes = files::read_attachment(
                &attachment_dir.join(&attachment.path),
                attachment.key.try_into().unwrap(),
                attachment.size as u64,
                attachment.chunk_size,
            )
            .unwrap();
            assert_eq!(bytes, b"abc");
            assert!(
                !db.commit_incoming_message(peer, &payload, &[])
                    .unwrap()
                    .inserted
            );
            assert!(
                db.file_in(&chunk.file_id, peer).unwrap().is_none(),
                "replay cannot restart a completed transfer"
            );
        }
    }

    fn held_chunk() -> WireFileChunk {
        WireFileChunk { file_id: [4; 16], index: 0, data: b"abc".to_vec() }
    }

    #[test]
    fn nothing_stored_takes_a_file_offer_at_once() {
        let directory = tempfile::tempdir().unwrap();
        let attachment_dir = directory.path().join("attachments");
        std::fs::create_dir(&attachment_dir).unwrap();
        let (db, peer) = database(&directory.path().join("receiver.db"));
        let saved = db.commit_incoming_message(peer, &incoming("plain"), &[]).unwrap();
        assert!(!db.file_in_held(&[4; 16], peer).unwrap());
        let update = db.apply_file_chunk(peer, &held_chunk(), None, &attachment_dir).unwrap().unwrap();
        assert!(update.received.complete());
        assert_eq!(db.list_attachments(saved.id).unwrap().len(), 1);
    }

    #[test]
    fn a_file_the_policy_holds_receives_nothing_until_the_recipient_taps() {
        let directory = tempfile::tempdir().unwrap();
        let attachment_dir = directory.path().join("attachments");
        std::fs::create_dir(&attachment_dir).unwrap();
        let path = directory.path().join("receiver.db");
        let (db, peer) = database(&path);
        // `document.bin` is "other": ask always. The part that raced its offer
        // must not be kept either.
        db.set_download_policy(&files::policy::DownloadPolicy::default().with(files::policy::Category::Other, 0)).unwrap();
        let chunk = held_chunk();
        assert!(db.apply_file_chunk(peer, &chunk, None, &attachment_dir).unwrap().is_none());
        assert_eq!(count(&db, "file_early"), 0);
        // Simulate data staged under the previous policy, before its offer.
        db.file_early_put(&chunk.file_id, peer, 0, &chunk.data).unwrap();
        let saved = db.commit_incoming_message(peer, &incoming("held"), &[]).unwrap();
        assert!(saved.inserted && !saved.pending);
        assert!(db.file_in_held(&chunk.file_id, peer).unwrap());
        assert_eq!(count(&db, "file_early"), 0);
        assert!(db.apply_file_chunk(peer, &chunk, None, &attachment_dir).unwrap().is_none());
        assert_eq!(count(&db, "file_early"), 0, "a held file stages nothing");
        assert_eq!(std::fs::read_dir(&attachment_dir).unwrap().count(), 0);
        assert_eq!(db.file_in(&chunk.file_id, peer).unwrap().unwrap().received, 0);
        // The hold survives a restart, and a replayed offer does not lift it.
        drop(db);
        let db = Db::open_plain(&path).unwrap();
        assert!(!db.commit_incoming_message(peer, &incoming("held"), &[]).unwrap().inserted);
        assert!(db.file_in_held(&chunk.file_id, peer).unwrap());
        assert_eq!(db.held_files_for_message(saved.id).unwrap().len(), 1);
        // The tap.
        let released = db.release_held_files(saved.id, &[4;16]).unwrap();
        assert_eq!(released.len(), 1);
        assert!(!db.file_in_held(&chunk.file_id, peer).unwrap());
        let update = db.apply_file_chunk(peer, &chunk, None, &attachment_dir).unwrap().unwrap();
        assert!(update.received.complete() && !update.broken);
        assert_eq!(db.list_attachments(saved.id).unwrap().len(), 1);
        assert!(db.held_files_for_message(saved.id).unwrap().is_empty());
    }

    #[test]
    fn accepting_one_attachment_does_not_release_its_siblings_or_expired_files() {
        let directory = tempfile::tempdir().unwrap();
        let (db, peer) = database(&directory.path().join("db"));
        db.set_download_policy(&files::policy::DownloadPolicy::parse("other=0")).unwrap();
        let mut letter = incoming("two files");
        let mut sibling = letter.files[0].clone();
        sibling.file_id = [5; 16];
        letter.files.push(sibling);
        let msg = db.commit_incoming_message(peer, &letter, &[]).unwrap().id;
        assert!(db.files_ready_to_resume(true).unwrap().is_empty());
        assert_eq!(db.release_held_files(msg, &[5; 16]).unwrap().len(), 1);
        assert_eq!(db.files_ready_to_resume(false).unwrap()[0].file_id, [5; 16]);
        assert!(db.file_in_held(&[4; 16], peer).unwrap());
        db.with_conn(|c| { c.execute("UPDATE messages SET expires_at=1 WHERE id=?1", [msg])?; Ok(()) }).unwrap();
        assert!(db.files_ready_to_resume(true).unwrap().is_empty());
        assert!(db.release_held_files(msg, &[4; 16]).unwrap().is_empty());
        assert!(db.apply_file_chunk(peer, &held_chunk(), None, directory.path()).unwrap().is_none());
    }

    #[test]
    fn older_inline_file_is_discarded_before_storage_without_losing_its_letter() {
        let directory = tempfile::tempdir().unwrap();
        let storage = directory.path().join("attachments");
        let (db, peer) = database(&directory.path().join("db"));
        db.set_download_policy(&files::policy::DownloadPolicy::parse("other=0")).unwrap();
        let mut letter = incoming("keep this text");
        letter.files.clear();
        letter.attachments.push(WireAttachment { name: "old.bin".into(), data: vec![7] });
        let mut staged = StagedAttachments::new(&storage).unwrap();
        staged.stage_received_inline(&db, &letter).unwrap();
        let msg = staged.publish_incoming(&db, peer, &letter).unwrap().id;
        assert_eq!(std::fs::read_dir(storage).unwrap().count(), 0);
        assert!(db.list_attachments(msg).unwrap().is_empty());
        assert_eq!(db.failed_files_for_message(msg).unwrap(), vec![("old.bin".into(), 1, "cancelled".into())]);
        assert_eq!(count(&db, "messages"), 1);
    }

    #[test]
    fn declining_a_held_file_drops_it_and_every_later_part() {
        let directory = tempfile::tempdir().unwrap();
        let attachment_dir = directory.path().join("attachments");
        std::fs::create_dir(&attachment_dir).unwrap();
        let (db, peer) = database(&directory.path().join("receiver.db"));
        db.set_download_policy(&files::policy::DownloadPolicy::parse("other=2")).unwrap();
        // 3 bytes against a 2-byte limit: ask.
        let saved = db.commit_incoming_message(peer, &incoming("too big"), &[]).unwrap();
        assert_eq!(db.held_files_for_message(saved.id).unwrap().len(), 1);
        let declined = db.decline_held_files(saved.id, &[4;16]).unwrap();
        assert_eq!(declined.len(), 1);
        assert_eq!(db.pending_file_declines().unwrap(), vec![([4; 16], peer)]);
        db.file_decline_sent(&[4; 16], peer).unwrap();
        assert!(db.pending_file_declines().unwrap().is_empty());
        assert!(db.file_in(&[4; 16], peer).unwrap().is_none());
        assert!(!db.file_in_held(&[4; 16], peer).unwrap());
        assert!(db.apply_file_chunk(peer, &held_chunk(), None, &attachment_dir).unwrap().is_none());
        assert!(db.list_attachments(saved.id).unwrap().is_empty());
        assert_eq!(db.failed_files_for_message(saved.id).unwrap().len(), 1);
        // Replay cannot bring it back.
        assert!(!db.commit_incoming_message(peer, &incoming("too big"), &[]).unwrap().inserted);
        assert!(db.file_in(&[4; 16], peer).unwrap().is_none());
    }

    #[test]
    fn a_file_within_the_limit_is_taken_without_asking() {
        let directory = tempfile::tempdir().unwrap();
        let (db, peer) = database(&directory.path().join("receiver.db"));
        db.set_download_policy(&files::policy::DownloadPolicy::parse("other=3")).unwrap();
        db.commit_incoming_message(peer, &incoming("small enough"), &[]).unwrap();
        assert!(!db.file_in_held(&[4; 16], peer).unwrap());
    }

    #[test]
    fn incoming_failure_at_each_table_rolls_back_message_offers_settings_and_staging() {
        for table in [
            "messages",
            "attachments",
            "settings",
            "file_in",
            "dm_message_files",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("receiver.db");
            let (db, peer) = database(&path);
            let attachment_dir = dir.path().join("attachments");
            let mut payload = incoming("atomic");
            payload.attachments.push(WireAttachment {
                name: "small".into(),
                data: b"inline".to_vec(),
            });
            payload.console = Some(WireConsole::new(CONSOLE_COMMAND));
            let injector = Connection::open(&path).unwrap();
            injector
                .execute_batch(&format!(
                    "CREATE TRIGGER injected BEFORE INSERT ON {table}
                BEGIN SELECT RAISE(ABORT,'injected storage failure'); END;"
                ))
                .unwrap();
            drop(injector);
            let mut staged = StagedAttachments::new(&attachment_dir).unwrap();
            staged.inline("small", b"inline").unwrap();
            assert!(
                staged.publish_incoming(&db, peer, &payload).is_err(),
                "{table}"
            );
            for table in ["messages", "attachments", "file_in", "dm_message_files"] {
                assert_eq!(count(&db, table), 0);
            }
            assert_eq!(std::fs::read_dir(&attachment_dir).unwrap().count(), 0);
            db.with_conn(|conn| {
                conn.execute_batch("DROP TRIGGER injected")?;
                Ok(())
            })
            .unwrap();
            // Retry the same origin after recovery; it must create a complete message.
            let mut staged = StagedAttachments::new(&attachment_dir).unwrap();
            staged.inline("small", b"inline").unwrap();
            let saved = staged.publish_incoming(&db, peer, &payload).unwrap();
            assert!(saved.inserted);
            assert_eq!(db.files_in_for_message(saved.id).unwrap().len(), 1);
            assert_eq!(
                db.get_setting(&format!("console_pending_{}", saved.id))
                    .unwrap(),
                Some(b"1".to_vec())
            );
        }
    }

    #[test]
    fn outgoing_failure_at_each_table_never_publishes_partial_message() {
        for table in [
            "messages",
            "attachments",
            "settings",
            "file_out",
            "file_out_peer",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("sender.db");
            let (db, peer) = database(&path);
            let attachment_dir = dir.path().join("attachments");
            let injector = Connection::open(&path).unwrap();
            injector
                .execute_batch(&format!(
                    "CREATE TRIGGER injected BEFORE INSERT ON {table}
                BEGIN SELECT RAISE(ABORT,'injected storage failure'); END;"
                ))
                .unwrap();
            drop(injector);
            let draft = NewOutgoingDm {
                contact_id: peer,
                body: "atomic",
                sent_at: 42,
                expires_at: None,
                reply_to: None,
                buttons: Some(b"buttons"),
                notify_sound: Some(b"ping"),
                console: Some(b"console"),
            };
            let mut staged = StagedAttachments::new(&attachment_dir).unwrap();
            staged.inline("small", b"inline").unwrap();
            staged.parts("large", &b"parts"[..]).unwrap();
            assert!(staged.publish_dm(&db, &draft).is_err(), "{table}");
            for table in ["messages", "attachments", "file_out", "file_out_peer"] {
                assert_eq!(count(&db, table), 0);
            }
            assert_eq!(std::fs::read_dir(&attachment_dir).unwrap().count(), 0);
            db.with_conn(|conn| {
                conn.execute_batch("DROP TRIGGER injected")?;
                Ok(())
            })
            .unwrap();
            let mut staged = StagedAttachments::new(&attachment_dir).unwrap();
            staged.parts("large", &b"parts"[..]).unwrap();
            let offer = staged.offers().remove(0);
            let id = staged.publish_dm(&db, &draft).unwrap();
            drop(db);
            let db = Db::open_plain(&path).unwrap();
            assert_eq!(
                db.files_out_for_message(id).unwrap()[0].file_id,
                offer.file_id
            );
            assert_eq!(db.file_peers_of(&offer.file_id).unwrap().len(), 1);
            assert_eq!(
                db.get_setting(&format!("console_{id}")).unwrap(),
                Some(b"console".to_vec())
            );
        }
    }

    #[test]
    fn deleted_and_cancelled_files_cannot_be_resurrected_or_attached_to_another_message() {
        let dir = tempfile::tempdir().unwrap();
        let (db, peer) = database(&dir.path().join("receiver.db"));
        let mut payload = incoming("delete");
        let saved = db.commit_incoming_message(peer, &payload, &[]).unwrap();
        db.delete_dm_message(saved.id).unwrap();
        let replay = db.commit_incoming_message(peer, &payload, &[]).unwrap();
        assert!(replay.deleted && !replay.inserted);
        assert!(db.files_in_for_message(saved.id).unwrap().is_empty());
        payload.origin_msg_id += 1;
        assert!(db.commit_incoming_message(peer, &payload, &[]).is_err());
        assert_eq!(count(&db, "messages"), 1);
    }

    #[test]
    fn upgrade_recognizes_supported_activity_and_preserves_ordinary_marked_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("receiver.db");
        let (db, peer) = database(&path);
        let vote = r#"GIPNY/1! {"kind":"vote","item":0,"seq":1,"nonce":"00000000000000000000000000000001"}"#;
        let root = db.insert_message(peer, Direction::In, "original", now_ms(), None, &[]).unwrap();
        let valid = db.insert_message(peer, Direction::In, vote, now_ms(), None, &[]).unwrap();
        let literal = db.insert_message(peer, Direction::In, "GIPNY/1! example", now_ms(), None, &[]).unwrap();
        db.set_reply_to(valid, Some(root)).unwrap();
        db.set_reply_to(literal, Some(root)).unwrap();
        drop(db);
        Connection::open(&path).unwrap().execute_batch("ALTER TABLE messages DROP COLUMN rich_activity").unwrap();
        let db = Db::open_plain(&path).unwrap();
        assert_eq!(db.interaction_replies(&[root]).unwrap()[0].id, valid);
        assert_eq!(db.list_messages(peer, 5, None).unwrap().iter().map(|m| m.id).collect::<Vec<_>>(), [literal, root]);
    }

    #[test]
    fn reply_before_parent_converges_and_activity_does_not_consume_history_slots() {
        let dir = tempfile::tempdir().unwrap();
        let (db, peer) = database(&dir.path().join("receiver.db"));
        let author = db.get_contact(peer).unwrap().unwrap().identity_sign;
        let payload = |origin, body: &str, parent: Option<u64>| {
            let mut p = WirePayload::simple(origin, body.to_owned(), vec![], now_ms(), None);
            p.reply_to = parent.map(|id| crate::session::WireReply {
                sender_sign_pk: author.clone(), origin_msg_id: id,
            });
            p
        };
        let change = payload(10, r#"GIPNY/1! {"kind":"vote","item":0,"seq":1,"nonce":"00000000000000000000000000000001"}"#, Some(20));
        let child = db.commit_incoming_message(peer, &change, &[]).unwrap().id;
        assert_eq!(count(&db, "pending_replies"), 1);
        let root = db.commit_incoming_message(peer, &payload(20, "root", None), &[]).unwrap().id;
        let reply = db.commit_incoming_message(peer, &payload(30, "reply", Some(20)), &[]).unwrap().id;
        assert_eq!(count(&db, "pending_replies"), 0);
        assert!(!db.try_update_message_body(child, "replacement").unwrap());
        assert!(!db.commit_incoming_message(peer, &change, &[]).unwrap().inserted);
        assert_eq!(db.interaction_replies(&[root]).unwrap().iter().map(|m|m.id).collect::<Vec<_>>(), [child]);
        assert_eq!(db.message_thread(reply, 0, 10).unwrap().iter().map(|m|m.id).collect::<Vec<_>>(), [root, reply]);
        assert_eq!(db.list_messages(peer, 10, None).unwrap().iter().map(|m|m.id).collect::<Vec<_>>(), [reply, root]);
        assert_eq!(db.message_position_dm(peer, root).unwrap(), Some(1));
        db.delete_dm_message(root).unwrap();
        assert!(db.interaction_replies(&[root]).unwrap().is_empty());
        assert!(db.message_thread(root, 0, 10).unwrap().is_empty());
    }

    #[test]
    fn pending_offer_quota_and_blocking_are_enforced_in_the_database() {
        let dir = tempfile::tempdir().unwrap();
        let (db, peer) = database(&dir.path().join("receiver.db"));
        db.set_contact_request_state(peer, RequestState::Incoming)
            .unwrap();
        for n in 0..files::MAX_INCOMING_PER_CONTACT {
            let mut payload = incoming("");
            payload.origin_msg_id += n as u64;
            payload.files[0].file_id = [n as u8; 16];
            db.commit_incoming_message(peer, &payload, &[]).unwrap();
        }
        let mut excess = incoming("");
        excess.origin_msg_id = 100;
        excess.files[0].file_id = [99; 16];
        assert!(matches!(
            db.commit_incoming_message(peer, &excess, &[]),
            Err(DbError::TooLarge)
        ));
        assert_eq!(
            count(&db, "messages"),
            files::MAX_INCOMING_PER_CONTACT as i64
        );
        db.update_contact(peer, "peer", TrustLevel::Blocked)
            .unwrap();
        assert!(!db.can_receive_files(peer).unwrap());
        let chunk = WireFileChunk {
            file_id: [0; 16],
            index: 0,
            data: b"abc".to_vec(),
        };
        assert!(db
            .apply_file_chunk(peer, &chunk, None, dir.path())
            .unwrap()
            .is_none());
        db.delete_contact(peer).unwrap();
        assert_eq!(count(&db, "file_in"), 0);
    }
}
