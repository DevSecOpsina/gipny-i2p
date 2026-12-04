use super::{
    expected_digest,
    manifest::{Keys, Manifest},
    verify_counted_archive, Snapshot, MAX_DOWNLOAD_BYTES,
};
use url::Url;

pub(super) const MAX_MANIFEST_BYTES: usize = 4096;

pub(crate) fn validate_source(url: &str, digest: &str) -> Result<Url, String> {
    let parsed = Url::parse(url).map_err(|_| "invalid snapshot URL")?;
    let loopback = matches!(parsed.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(parsed.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback())
        || parsed.host_str() == Some("localhost");
    let authority = url
        .split_once("://")
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case(parsed.scheme()))
        .map(|(_, rest)| rest.split('/').next().unwrap_or(""));
    if authority.is_none_or(|host| host.is_empty() || host.contains('@'))
        || url.contains('\\')
        || url.bytes().any(|b| b <= b' ' || b == 127)
        || !(parsed.scheme() == "https"
            || (!digest.is_empty() && parsed.scheme() == "http" && loopback))
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "invalid snapshot URL: HTTPS without credentials, query or fragment required".into(),
        );
    }
    if parsed.path().ends_with("/latest.json") != digest.is_empty() {
        return Err("latest.json requires signed mode; an archive URL requires a digest".into());
    }
    if !digest.is_empty() {
        expected_digest(digest)?;
    }
    Ok(parsed)
}

pub(crate) struct Archive {
    pub url: Url,
    pub digest: String,
    records: Option<usize>,
}

impl Archive {
    pub async fn resolve(
        url: &str,
        digest: &str,
        keys: &Keys,
        fetch: impl AsyncFn(&str, usize) -> Result<Vec<u8>, String>,
        now: impl FnOnce() -> u64,
    ) -> Result<Self, String> {
        let url = validate_source(url, digest)?;
        if !digest.is_empty() {
            return Ok(Self {
                url,
                digest: digest.into(),
                records: None,
            });
        }
        let bytes = fetch(url.as_str(), MAX_MANIFEST_BYTES).await?;
        if bytes.len() > MAX_MANIFEST_BYTES {
            return Err("snapshot manifest size limit".into());
        }
        let manifest: Manifest =
            serde_json::from_slice(&bytes).map_err(|_| "invalid snapshot manifest JSON")?;
        manifest.verify(now(), keys)?;
        Ok(Self {
            url: url
                .join(&manifest.url)
                .map_err(|_| "invalid snapshot archive URL")?,
            digest: manifest.sha256,
            records: Some(manifest.records),
        })
    }

    pub async fn verify(&self, bytes: &[u8]) -> Result<Snapshot, String> {
        verify_counted_archive(bytes, Some(&self.digest), self.records).await
    }

    pub async fn download(
        &self,
        fetch: impl AsyncFn(&str, usize) -> Result<Vec<u8>, String>,
    ) -> Result<(Snapshot, Vec<u8>), String> {
        let started = web_time::Instant::now();
        let bytes = fetch(self.url.as_str(), MAX_DOWNLOAD_BYTES).await?;
        let download_ms = started.elapsed().as_millis();
        let mut snapshot = self.verify(&bytes).await?;
        snapshot.receipt.download_ms = download_ms;
        snapshot.receipt.source = "download".into();
        Ok((snapshot, bytes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_clean_https_manifest_urls_select_signed_mode() {
        let manifest = "https://pages.example/app/snapshots/latest.json";
        let digest = "A".repeat(64);
        assert!(validate_source(manifest, "").is_ok());
        assert!(validate_source(manifest, &digest).is_err());
        for url in [
            "http://127.0.0.1/latest.json",
            "https://pages.example/archive.tar.gz",
            "https://user:pw@pages.example/latest.json",
            "https://@pages.example/latest.json",
            "https://pages.example/latest.json?",
            "https://pages.example/latest.json#",
        ] {
            assert!(validate_source(url, "").is_err(), "accepted {url}");
        }
        assert!(validate_source("http://127.0.0.1/fixture", &digest).is_ok());
    }
}
