//! Turn signed RouterInfos into a short-lived forwarder allowlist and browser
//! input. Public netDb records only: no router.keys or local private keys.
#[cfg(not(target_arch = "wasm32"))]
fn main() {
    use emissary_core::crypto::{base64_encode, sha256::Sha256};
    use gipny_browser_router::{
        bootstrap::{is_public_ipv4, require_min_routers},
        ntcp2::{
            freshest_endpoints, is_allowed_ntcp2_port, verified_peer, Ranked, MAX_PUBLIC_TARGETS,
            MAX_TARGET_ROWS,
        },
    };
    use std::{fs, path::Path};

    fn files(path: &Path, output: &mut Vec<std::path::PathBuf>) {
        if path.is_dir() {
            for entry in std::fs::read_dir(path).expect("netDb directory").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    files(&path, output);
                } else if path
                    .file_name()
                    .and_then(|p| p.to_str())
                    .is_some_and(|name| name.starts_with("routerInfo-") && name.ends_with(".dat"))
                {
                    output.push(path);
                }
            }
        }
    }
    let args: Vec<_> = std::env::args().collect();
    assert!(
        args.len() == 4 || (args.len() == 5 && args[4] != "--publish") || (args.len() == 6 && args[4] == "--publish"),
        "prepare-netdb <native datadir> <candidates.tsv> <max public peers> [snapshot.tar.gz | --publish directory]"
    );
    let root = Path::new(&args[1]);
    let limit: usize = args[3].parse().expect("max peers");
    assert!((1..=MAX_PUBLIC_TARGETS).contains(&limit));
    let snapshot_mode = args.len() >= 5;
    let mut paths = if snapshot_mode {
        Vec::new()
    } else {
        vec![root.join("router.info")]
    };
    files(&root.join("netDb"), &mut paths);
    paths.sort();
    // Every verified public peer is collected first and ranked afterwards:
    // cutting at `limit` while walking the hash-ordered netDb kept an arbitrary
    // slice of the 36 h window instead of the freshest peers.
    let mut ranked = Vec::new();
    let mut candidates = Vec::new();
    let mut fixture_row = None;
    let mut rejected = std::collections::BTreeMap::<String, usize>::new();
    let row = |address, bytes: &[u8], hash: &str, kind, published_ms: u64| {
        format!(
            "{}\t{}\t{}\t{}\t{}",
            address,
            base64_encode(bytes),
            hash,
            kind,
            published_ms / 1000
        )
    };
    for path in paths {
        let Ok(bytes) = fs::read(&path) else { continue };
        let peer = match verified_peer(&bytes) {
            Ok(peer) => peer,
            Err(error) => {
                *rejected.entry(format!("{error:?}")).or_default() += 1;
                continue;
            }
        };
        // verified_peer already applies the port policy; keep the forwarder's
        // allowlist invariant explicit at the point where rows are emitted.
        assert!(is_allowed_ntcp2_port(peer.address.port()));
        let fixture = path == root.join("router.info");
        if fixture && !peer.address.ip().is_loopback() {
            panic!("fixture must publish loopback");
        }
        if !fixture && !is_public_ipv4(peer.address.ip()) {
            continue;
        }
        let hash = base64_encode(peer.router.identity.hash());
        let published_ms = *peer.router.published.date();
        if fixture {
            fixture_row = Some(row(peer.address, &bytes, &hash, "fixture", published_ms));
            continue;
        }
        ranked.push(Ranked {
            published_ms,
            address: peer.address,
            hash,
        });
        candidates.push(bytes);
    }
    let selected = freshest_endpoints(&ranked, limit);
    let public = selected.len();
    if snapshot_mode {
        if let Err(error) = require_min_routers(public) {
            eprintln!("NETDB_NOT_READY {error}; rejected={rejected:?}");
            std::process::exit(2);
        }
    }
    if (!snapshot_mode && fixture_row.is_none()) || public == 0 {
        eprintln!(
            "NETDB_NOT_READY public={public} verified={} rejected={rejected:?}",
            ranked.len()
        );
        std::process::exit(2);
    }
    let mut rows = Vec::new();
    let mut records = Vec::new();
    for &index in &selected {
        let peer = &ranked[index];
        rows.push(row(
            peer.address,
            &candidates[index],
            &peer.hash,
            "netdb",
            peer.published_ms,
        ));
        records.push((peer.hash.clone(), candidates[index].clone()));
    }
    rows.extend(fixture_row);
    // At most MAX_PUBLIC_TARGETS public rows plus the single router.info
    // fixture row: exactly what the forwarder's load_targets accepts.
    assert!(rows.len() <= MAX_TARGET_ROWS);
    fs::write(&args[2], rows.join("\n") + "\n").expect("candidates TSV");
    if snapshot_mode {
        let gzip = flate2::GzBuilder::new()
            .mtime(0)
            .write(Vec::new(), flate2::Compression::fast());
        let mut archive = tar::Builder::new(gzip);
        for (hash, bytes) in &records {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_mtime(0);
            header.set_cksum();
            archive
                .append_data(
                    &mut header,
                    format!("r{}/routerInfo-{hash}.dat", &hash[..1]),
                    bytes.as_slice(),
                )
                .expect("snapshot entry");
        }
        let bytes = archive
            .into_inner()
            .expect("finish tar")
            .finish()
            .expect("finish gzip");
        assert!(bytes.len() <= gipny_browser_router::bootstrap::MAX_DOWNLOAD_BYTES);
        let digest = Sha256::new()
            .update(&bytes)
            .finalize_new()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let created = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        if let Some(directory) = args.get(5) {
            use base64::{engine::general_purpose::STANDARD, Engine};
            use emissary_core::crypto::SigningPrivateKey;
            use gipny_browser_router::bootstrap::manifest::{Keys, Manifest};
            use zeroize::Zeroizing;
            let encoded = Zeroizing::new(
                std::env::var("GIPNY_SNAPSHOT_SIGNING_KEY")
                    .expect("GIPNY_SNAPSHOT_SIGNING_KEY is required for Pages"),
            );
            assert!(!encoded.is_empty(), "GIPNY_SNAPSHOT_SIGNING_KEY is missing");
            let seed = Zeroizing::new(
                STANDARD
                    .decode(encoded.as_bytes())
                    .expect("invalid signing key base64"),
            );
            let signer = SigningPrivateKey::from_bytes(&seed)
                .expect("Ed25519 signing seed must be 32 bytes");
            let signed = Manifest::sign(created, public, digest, &signer, &Keys::compiled())
                .expect("cannot sign Pages snapshot");
            let directory = Path::new(directory);
            fs::create_dir_all(directory).expect("Pages snapshot directory");
            fs::write(directory.join(&signed.url), &bytes).expect("Pages archive");
            fs::write(
                directory.join("latest.json"),
                serde_json::to_vec_pretty(&signed).unwrap(),
            )
            .expect("signed Pages manifest");
        } else {
            fs::write(&args[4], &bytes).expect("snapshot tar.gz");
            let manifest = serde_json::json!({
                "sha256": digest, "compressed_bytes": bytes.len(), "records": records.len(),
                "created_unix": created,
                "i2pd_revision": env!("GIPNY_BROWSER_I2PD_REVISION"),
            });
            fs::write(
                format!("{}.json", args[4]),
                serde_json::to_vec_pretty(&manifest).unwrap(),
            )
            .expect("snapshot manifest");
            println!("SNAPSHOT_PACKED {manifest}");
        }
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let age_minutes = |index: usize| now_ms.saturating_sub(ranked[index].published_ms) / 60_000;
    println!(
        "prepared {} verified RouterInfos ({public} public candidates of {} verified, \
         published {}..{} min ago)",
        rows.len(),
        ranked.len(),
        age_minutes(selected[0]),
        age_minutes(selected[public - 1])
    );
}

#[cfg(target_arch = "wasm32")]
fn main() {}
