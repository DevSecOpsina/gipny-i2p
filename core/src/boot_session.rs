//! A boot identity supplied by the host, never a client-provided timestamp.
//! If unavailable, a fresh process identity requires the password sooner.
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

static SESSION: OnceLock<[u8; 32]> = OnceLock::new();

pub(crate) fn id() -> &'static [u8; 32] {
    SESSION.get_or_init(|| {
        native_id().map(|bytes| Sha256::digest(bytes).into())
            .unwrap_or_else(gipny_libcore::crypto::random_array)
    })
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn native_id() -> Option<Vec<u8>> {
    let text = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    uuid_bytes(&text)
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn uuid_bytes(text: &str) -> Option<Vec<u8>> {
    let text = text.trim().as_bytes();
    (text.len() == 36 && text.iter().enumerate().all(|(i, b)| {
        if matches!(i, 8 | 13 | 18 | 23) { *b == b'-' } else { b.is_ascii_hexdigit() }
    })).then(|| text.to_vec())
}

#[cfg(target_os = "android")]
pub(crate) fn set_android_boot_count(count: i32) {
    if count >= 0 {
        let _ = SESSION.set(Sha256::digest(count.to_be_bytes()).into());
    }
}

#[cfg(target_vendor = "apple")]
fn native_id() -> Option<Vec<u8>> {
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    let status = unsafe {
        libc::sysctlbyname(c"kern.bootsessionuuid".as_ptr(), buf.as_mut_ptr().cast(),
            &mut len, std::ptr::null_mut(), 0)
    };
    if status != 0 || len > buf.len() { return None; }
    uuid_bytes(std::str::from_utf8(&buf[..len]).ok()?.trim_end_matches('\0'))
}

#[cfg(windows)]
fn native_id() -> Option<Vec<u8>> {
    use windows_sys::Wdk::System::SystemInformation::NtQuerySystemInformation;
    // SYSTEM_BOOT_ENVIRONMENT_INFORMATION begins with the 16-byte BootIdentifier.
    // Reading the aligned full record also tolerates the older, shorter shape.
    let mut record = [0u64; 4];
    let mut used = 0;
    let status = unsafe {
        NtQuerySystemInformation(90, record.as_mut_ptr().cast(),
            std::mem::size_of_val(&record) as u32, &mut used)
    };
    if status < 0 || used < 16 || (record[0] == 0 && record[1] == 0) { return None; }
    Some([record[0].to_le_bytes(), record[1].to_le_bytes()].concat())
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple", windows)))]
fn native_id() -> Option<Vec<u8>> { None }
