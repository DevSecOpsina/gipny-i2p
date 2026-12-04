//! Signed Pages snapshot format. Both publisher and client use the same wire bytes.
use super::{expected_digest, require_min_routers, MAX_RECORDS};
use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(not(target_arch = "wasm32"))]
use emissary_core::crypto::SigningPrivateKey;
use emissary_core::crypto::SigningPublicKey;
use serde::{Deserialize, Serialize};

pub const MAX_MANIFEST_AGE_SECONDS: u64 = 24 * 60 * 60;
const MAX_CLOCK_SKEW_SECONDS: u64 = 10 * 60;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Key {
    id: String,
    public_key: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Keys {
    current: Option<Key>,
    next: Option<Key>,
}

impl Keys {
    pub fn compiled() -> Self {
        serde_json::from_str(include_str!("../../snapshot-keys.json"))
            .expect("snapshot trust slots")
    }

    fn slots(&self) -> impl Iterator<Item = &Key> {
        self.current.iter().chain(&self.next)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    version: u8,
    created: u64,
    pub(super) records: usize,
    pub(super) sha256: String,
    pub url: String,
    sig: String,
    key: String,
}

impl Manifest {
    fn payload(&self) -> Vec<u8> {
        let mut bytes = b"gipny/snapshot/v1\0".to_vec();
        bytes.extend_from_slice(&self.created.to_be_bytes());
        bytes.extend_from_slice(self.sha256.as_bytes());
        bytes.extend_from_slice(&(self.records as u64).to_be_bytes());
        bytes
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn sign(
        created: u64,
        records: usize,
        sha256: String,
        signer: &SigningPrivateKey,
        keys: &Keys,
    ) -> Result<Self, String> {
        let public = STANDARD.encode(signer.public().as_ref());
        let slot = keys
            .slots()
            .find(|slot| slot.public_key == public)
            .ok_or("signing seed matches neither compiled snapshot key")?;
        let mut manifest = Self {
            version: 1,
            created,
            records,
            url: format!("{sha256}.tar.gz"),
            sha256,
            sig: String::new(),
            key: slot.id.clone(),
        };
        manifest.sig = STANDARD.encode(signer.sign(&manifest.payload()));
        manifest.verify(created, keys)?;
        Ok(manifest)
    }

    pub(super) fn verify(&self, now: u64, keys: &Keys) -> Result<(), String> {
        require_min_routers(self.records)?;
        if self.version != 1
            || self.records > MAX_RECORDS
            || expected_digest(&self.sha256).is_err()
            || self.sha256.bytes().any(|b| b.is_ascii_uppercase())
            || self.url != format!("{}.tar.gz", self.sha256)
        {
            return Err("invalid snapshot manifest fields".into());
        }
        if now.saturating_sub(self.created) > MAX_MANIFEST_AGE_SECONDS
            || self.created.saturating_sub(now) > MAX_CLOCK_SKEW_SECONDS
        {
            return Err("snapshot manifest timestamp outside freshness window".into());
        }
        let slot = keys
            .slots()
            .find(|slot| slot.id == self.key)
            .ok_or("unknown snapshot signing key")?;
        let public = STANDARD
            .decode(&slot.public_key)
            .ok()
            .and_then(|bytes| SigningPublicKey::from_bytes(&bytes.try_into().ok()?))
            .ok_or("invalid snapshot public key")?;
        let sig = STANDARD
            .decode(&self.sig)
            .map_err(|_| "invalid snapshot signature encoding")?;
        public
            .verify(&self.payload(), &sig)
            .map_err(|_| "invalid snapshot signature".into())
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::bootstrap::{
        source::{Archive, MAX_MANIFEST_BYTES},
        MAX_DOWNLOAD_BYTES,
    };
    use futures::executor::block_on;
    use std::cell::RefCell;

    #[allow(dead_code)]
    mod fixture {
        use crate as gipny_browser_router;
        include!("../../tests/common/bootstrap.rs");
    }

    const NOW: u64 = 1_800_000_000;
    const URL: &str = "https://pages.example/project/app/snapshots/latest.json";

    fn keypair(id: &str) -> (Key, SigningPrivateKey) {
        let signer = SigningPrivateKey::random(rand::rng());
        let key = Key {
            id: id.into(),
            public_key: STANDARD.encode(signer.public().as_ref()),
        };
        (key, signer)
    }

    #[test]
    fn signature_binds_fields_and_accepts_either_rotation_key() {
        let (current, first) = keypair("one");
        let (next, second) = keypair("two");
        let keys = Keys {
            current: Some(current),
            next: Some(next),
        };
        for signer in [&first, &second] {
            let manifest = Manifest::sign(NOW, 16, "a".repeat(64), signer, &keys).unwrap();
            let value = serde_json::to_value(manifest).unwrap();
            let parse = |value| serde_json::from_value::<Manifest>(value).unwrap();
            assert!(parse(value.clone()).verify(NOW, &keys).is_ok());
            for field in [
                "version", "created", "sha256", "records", "sig", "url", "key",
            ] {
                let mut missing = value.clone();
                missing.as_object_mut().unwrap().remove(field);
                assert!(serde_json::from_value::<Manifest>(missing).is_err());
            }
            for (field, changed) in [
                ("created", (NOW - 1).into()),
                ("records", 17.into()),
                ("sha256", "b".repeat(64).into()),
                ("url", "../archive.tar.gz".into()),
                (
                    "key",
                    (if value["key"] == "one" { "two" } else { "one" }).into(),
                ),
                ("sig", STANDARD.encode([0; 64]).into()),
            ] {
                let mut edited = value.clone();
                edited[field] = changed;
                if field == "sha256" {
                    edited["url"] = format!("{}.tar.gz", "b".repeat(64)).into();
                }
                assert!(
                    parse(edited).verify(NOW, &keys).is_err(),
                    "accepted changed {field}"
                );
            }
        }
        let (_, unknown) = keypair("untrusted");
        assert!(Manifest::sign(NOW, 16, "a".repeat(64), &unknown, &keys).is_err());
    }

    #[test]
    fn publishing_and_reading_enforce_count_and_time_boundaries() {
        let (current, signer) = keypair("current");
        let keys = Keys {
            current: Some(current),
            next: None,
        };
        for count in [0, 15, MAX_RECORDS + 1] {
            assert!(Manifest::sign(NOW, count, "a".repeat(64), &signer, &keys).is_err());
        }
        let manifest = Manifest::sign(NOW, 16, "a".repeat(64), &signer, &keys).unwrap();
        for (now, ok) in [
            (NOW + MAX_MANIFEST_AGE_SECONDS, true),
            (NOW + MAX_MANIFEST_AGE_SECONDS + 1, false),
            (NOW - MAX_CLOCK_SKEW_SECONDS, true),
            (NOW - MAX_CLOCK_SKEW_SECONDS - 1, false),
        ] {
            assert_eq!(manifest.verify(now, &keys).is_ok(), ok);
        }
    }

    #[test]
    fn downloads_verified_manifest_then_its_digest_named_sibling() {
        let (current, signer) = keypair("current");
        let keys = Keys {
            current: Some(current),
            next: None,
        };
        let records: Vec<_> = (0..16)
            .map(|_| fixture::signed_info("8.8.8.8", 2))
            .collect();
        let bytes = fixture::archive(&records);
        let hash = fixture::digest(&bytes);
        let sibling = URL.replace("latest.json", &format!("{hash}.tar.gz"));
        for (count, now, corrupt) in [
            (16, NOW, false),
            (17, NOW, false),
            (16, NOW, true),
            (16, NOW + 86401, false),
        ] {
            let manifest = Manifest::sign(NOW, count, hash.clone(), &signer, &keys).unwrap();
            let calls = RefCell::new(Vec::new());
            let fetch = async |url: &str, limit: usize| {
                calls.borrow_mut().push(url.to_owned());
                if url == URL {
                    assert_eq!(limit, MAX_MANIFEST_BYTES);
                    return Ok(serde_json::to_vec(&manifest).unwrap());
                }
                assert_eq!(url, sibling);
                assert_eq!(limit, MAX_DOWNLOAD_BYTES);
                Ok(if corrupt { vec![0] } else { bytes.clone() })
            };
            let result = block_on(async {
                let archive = Archive::resolve(URL, "", &keys, &fetch, || now).await?;
                archive.download(&fetch).await
            });
            if now != NOW {
                assert!(result.err().unwrap().contains("freshness"));
                assert_eq!(*calls.borrow(), [URL]);
            } else {
                assert_eq!(*calls.borrow(), [URL, &sibling]);
                if corrupt {
                    assert!(result.err().unwrap().contains("SHA256"));
                } else if count != 16 {
                    assert!(result.err().unwrap().contains("record count"));
                } else {
                    assert_eq!(result.unwrap().0.routers.len(), 16);
                }
            }
        }
    }
}
