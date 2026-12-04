//! The recipient's rule for files that arrive in parts: take them at once, or
//! wait for a tap. Decided from the offer alone (name and size), before any
//! part is sent. Legacy inline files are filtered before storage.
//!
//! The interface and the browser keep the same text format and category
//! table (`ui/src/app/download-policy.ts`); keep the two in step.

use super::MAX_FILE_BYTES;

/// `settings` key holding [`DownloadPolicy::encode`].
pub const SETTING_DOWNLOAD_POLICY: &str = "attachment_download_policy";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Category {
    Image,
    Audio,
    Video,
    Document,
    Archive,
    Other,
}

const IMAGE: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "avif", "tif", "tiff", "svg", "ico",
];
const AUDIO: &[&str] = &[
    "mp3", "m4a", "aac", "ogg", "oga", "opus", "wav", "flac", "weba", "amr", "mid", "midi",
];
const VIDEO: &[&str] = &[
    "mp4", "m4v", "mov", "mkv", "webm", "avi", "3gp", "wmv", "mpg", "mpeg", "ogv",
];
const DOCUMENT: &[&str] = &[
    "pdf", "doc", "docx", "odt", "rtf", "txt", "md", "xls", "xlsx", "ods", "csv", "ppt", "pptx",
    "odp", "epub",
];
const ARCHIVE: &[&str] = &["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst"];

impl Category {
    pub const ALL: [Category; 6] = [
        Category::Image,
        Category::Audio,
        Category::Video,
        Category::Document,
        Category::Archive,
        Category::Other,
    ];

    pub fn key(self) -> &'static str {
        match self {
            Category::Image => "image",
            Category::Audio => "audio",
            Category::Video => "video",
            Category::Document => "document",
            Category::Archive => "archive",
            Category::Other => "other",
        }
    }

    /// By the file name's extension only: nothing is read from the file.
    pub fn of(name: &str) -> Category {
        let Some((_, extension)) = name.rsplit_once('.') else {
            return Category::Other;
        };
        let extension = extension.to_ascii_lowercase();
        let known = |list: &[&str]| list.contains(&extension.as_str());
        if known(IMAGE) {
            Category::Image
        } else if known(AUDIO) {
            Category::Audio
        } else if known(VIDEO) {
            Category::Video
        } else if known(DOCUMENT) {
            Category::Document
        } else if known(ARCHIVE) {
            Category::Archive
        } else {
            Category::Other
        }
    }

    fn index(self) -> usize {
        self as usize
    }
}

/// Per category, the largest file taken without asking. 0 asks for every file
/// of the category; [`MAX_FILE_BYTES`] takes every file the protocol allows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadPolicy {
    auto_max: [u64; 6],
}

impl Default for DownloadPolicy {
    /// Nothing stored: every offer is taken at once, as before the setting.
    fn default() -> Self {
        Self {
            auto_max: [MAX_FILE_BYTES; 6],
        }
    }
}

impl DownloadPolicy {
    /// `image=1048576;audio=0;...`. Unknown keys and unreadable values are
    /// ignored, leaving that category at its default.
    pub fn parse(text: &str) -> Self {
        let mut policy = Self::default();
        for part in text.split(';') {
            let Some((key, value)) = part.split_once('=') else {
                continue;
            };
            let Some(category) = Category::ALL.iter().find(|c| c.key() == key.trim()) else {
                continue;
            };
            let value = value.trim();
            if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
                let limit = value.parse::<u64>().unwrap_or(u64::MAX);
                policy.auto_max[category.index()] = limit.min(MAX_FILE_BYTES);
            }
        }
        policy
    }

    pub fn from_setting(bytes: Option<&[u8]>) -> Self {
        bytes
            .and_then(|b| std::str::from_utf8(b).ok())
            .map(Self::parse)
            .unwrap_or_default()
    }

    pub fn encode(&self) -> String {
        Category::ALL
            .iter()
            .map(|c| format!("{}={}", c.key(), self.auto_max[c.index()]))
            .collect::<Vec<_>>()
            .join(";")
    }

    pub fn auto_max(&self, category: Category) -> u64 {
        self.auto_max[category.index()]
    }

    pub fn with(mut self, category: Category, limit: u64) -> Self {
        self.auto_max[category.index()] = limit.min(MAX_FILE_BYTES);
        self
    }

    /// True when the offer may be fetched without asking.
    pub fn auto(&self, name: &str, size: u64) -> bool {
        let limit = self.auto_max(Category::of(name));
        limit > 0 && size <= limit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn categories_come_from_the_extension() {
        assert_eq!(Category::of("photo.JPG"), Category::Image);
        assert_eq!(Category::of("voice.opus"), Category::Audio);
        assert_eq!(Category::of("clip.mp4"), Category::Video);
        assert_eq!(Category::of("report.pdf"), Category::Document);
        assert_eq!(Category::of("backup.tar.gz"), Category::Archive);
        assert_eq!(Category::of("setup.exe"), Category::Other);
        assert_eq!(Category::of("README"), Category::Other);
        assert_eq!(Category::of("photo.jpg.exe"), Category::Other);
    }

    #[test]
    fn nothing_stored_takes_everything_the_protocol_allows() {
        let policy = DownloadPolicy::from_setting(None);
        assert!(policy.auto("big.bin", MAX_FILE_BYTES));
        assert!(policy.auto("empty.bin", 0));
        assert_eq!(policy, DownloadPolicy::parse(""));
    }

    #[test]
    fn size_limit_and_ask_always_are_per_category() {
        let policy = DownloadPolicy::parse("image=1000;other=0;junk;video=x;audio=99999999999999");
        assert!(policy.auto("a.png", 1000));
        assert!(!policy.auto("a.png", 1001));
        assert!(!policy.auto("a.bin", 0), "0 asks even for an empty file");
        assert!(policy.auto("a.mp4", MAX_FILE_BYTES), "unreadable value keeps the default");
        assert_eq!(policy.auto_max(Category::Audio), MAX_FILE_BYTES, "clamped to the protocol bound");
    }

    #[test]
    fn encoding_round_trips() {
        let policy = DownloadPolicy::default()
            .with(Category::Video, 5 << 20)
            .with(Category::Other, 0);
        assert_eq!(DownloadPolicy::parse(&policy.encode()), policy);
    }
}
