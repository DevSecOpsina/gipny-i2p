//! Personal records belong to the currently unlocked encrypted profile.
use crate::{base64_decode, base64_encode, err, parse_group_id, AppCtx};
use gipny_libcore::db::{Db, PersonalItem, PERSONAL_FILE_LIMIT};
use tauri::State;

async fn with_profile<T>(
    ctx: &State<'_, AppCtx>,
    profile: &str,
    action: impl FnOnce(&Db) -> Result<T, String>,
) -> Result<T, String> {
    // Keep the active core fixed while checking its owner and applying the
    // operation. Vault locking can wait here instead of failing its try-lock.
    let slot = ctx.core.lock().await;
    let core = slot.as_ref().ok_or("locked")?;
    if ctx.profile.lock().await.as_deref() != Some(profile) {
        return Err("profile changed".into());
    }
    action(core.db())
}

#[tauri::command]
pub(crate) async fn save_personal_note(
    profile: String,
    body: String,
    file_name: Option<String>,
    data: Option<String>,
    ctx: State<'_, AppCtx>,
) -> Result<i64, String> {
    with_profile(&ctx, &profile, |db| {
        let file = match (file_name.as_deref(), data.as_deref()) {
            (None, None) => None,
            (Some(name), Some(encoded)) if encoded.len() <= 4 * PERSONAL_FILE_LIMIT.div_ceil(3) => {
                Some((
                    name,
                    zeroize::Zeroizing::new(base64_decode(encoded).ok_or("invalid file")?),
                ))
            }
            _ => return Err("invalid personal file".into()),
        };
        db.save_note(
            &body,
            file.as_ref().map(|(name, bytes)| (*name, bytes.as_slice())),
        )
        .map_err(err)
    })
    .await
}

#[tauri::command]
pub(crate) async fn read_personal_file(
    id: i64,
    profile: String,
    ctx: State<'_, AppCtx>,
) -> Result<String, String> {
    with_profile(&ctx, &profile, |db| {
        Ok(base64_encode(&zeroize::Zeroizing::new(
            db.personal_file(id).map_err(err)?,
        )))
    })
    .await
}
#[tauri::command]
pub(crate) async fn list_personal_items(
    section: String,
    profile: String,
    ctx: State<'_, AppCtx>,
) -> Result<Vec<PersonalItem>, String> {
    with_profile(&ctx, &profile, |db| {
        db.list_personal_items(&section).map_err(err)
    })
    .await
}
#[tauri::command]
pub(crate) async fn remove_personal_item(
    id: i64,
    profile: String,
    ctx: State<'_, AppCtx>,
) -> Result<(), String> {
    with_profile(&ctx, &profile, |db| {
        db.remove_personal_item(id).map_err(err)
    })
    .await
}
#[tauri::command]
pub(crate) async fn save_message_reference(
    message_id: i64,
    due_at: Option<i64>,
    profile: String,
    ctx: State<'_, AppCtx>,
) -> Result<(), String> {
    with_profile(&ctx, &profile, |db| {
        db.save_message_reference(message_id, due_at).map_err(err)
    })
    .await
}
#[tauri::command]
pub(crate) async fn schedule_text(
    contact_id: Option<i64>,
    group_id: Option<String>,
    body: String,
    due_at: i64,
    ttl_secs: i64,
    profile: String,
    ctx: State<'_, AppCtx>,
) -> Result<(), String> {
    with_profile(&ctx, &profile, |db| {
        let group = group_id.as_deref().map(parse_group_id).transpose()?;
        db.schedule_text(contact_id, group.as_deref(), &body, due_at, ttl_secs)
            .map_err(err)
    })
    .await
}

#[tauri::command]
pub(crate) async fn export_personal_file(
    id: i64,
    dest_path: String,
    profile: String,
    app: tauri::AppHandle,
    ctx: State<'_, AppCtx>,
) -> Result<(), String> {
    use std::io::Write;
    use std::str::FromStr;
    use tauri_plugin_fs::FsExt;
    with_profile(&ctx, &profile, |db| {
        let bytes = zeroize::Zeroizing::new(db.personal_file(id).map_err(err)?);
        let path = tauri_plugin_fs::FilePath::from_str(&dest_path).map_err(err)?;
        let mut options = tauri_plugin_fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        let mut file = app.fs().open(path, options).map_err(err)?;
        file.write_all(&bytes).map_err(err)?;
        file.flush().map_err(err)
    })
    .await
}
