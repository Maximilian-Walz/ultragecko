//! Self-signed certificate for the HTTPS (phone) listener.
//!
//! Phones only grant microphone access in a secure context, and a LAN IP is
//! not one without TLS. We generate a self-signed certificate covering
//! `localhost` and every current LAN IP, and keep it on disk so the phone's
//! "accept the warning" decision survives restarts. It is regenerated only if
//! a current LAN IP is not covered or it is close to expiry.
//!
//! Apple platforms reject TLS server certificates (even user-accepted ones)
//! valid for more than 825 days or without the serverAuth EKU, so we stay
//! within those rules.

use std::{
    collections::BTreeSet,
    fs,
    net::IpAddr,
    path::{Path, PathBuf},
};

use rcgen::{
    CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose,
};
use serde::{Deserialize, Serialize};
use time::{Duration, OffsetDateTime};

const VALIDITY_DAYS: i64 = 800;
const RENEW_BEFORE_DAYS: i64 = 30;

pub struct CertFiles {
    pub cert_pem: Vec<u8>,
    pub key_pem: Vec<u8>,
    pub cert_path: PathBuf,
    /// True if generated during this call.
    pub generated: bool,
}

/// Sidecar describing what the stored certificate covers, so we do not need
/// an X.509 parser to decide whether to regenerate.
#[derive(Serialize, Deserialize)]
struct Meta {
    sans: BTreeSet<String>,
    not_after_unix: i64,
}

/// Loads the certificate from `dir`, or (re)generates it if missing, expiring
/// or not covering all of `ips`.
pub fn load_or_generate(dir: &Path, ips: &[IpAddr]) -> anyhow::Result<CertFiles> {
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    let meta_path = dir.join("cert-meta.json");

    let mut wanted: BTreeSet<String> = ips.iter().map(ToString::to_string).collect();
    wanted.insert("localhost".into());
    wanted.insert("127.0.0.1".into());

    if let (Ok(cert_pem), Ok(key_pem), Ok(meta)) = (
        fs::read(&cert_path),
        fs::read(&key_path),
        fs::read(&meta_path),
    ) && let Ok(meta) = serde_json::from_slice::<Meta>(&meta)
    {
        let renew_at = meta.not_after_unix - RENEW_BEFORE_DAYS * 86_400;
        let fresh = OffsetDateTime::now_utc().unix_timestamp() < renew_at;
        if fresh && meta.sans.is_superset(&wanted) {
            return Ok(CertFiles {
                cert_pem,
                key_pem,
                cert_path,
                generated: false,
            });
        }
    }

    // Keep previously covered names too, so switching networks back and forth
    // does not force the phone to re-accept every time.
    if let Ok(meta) = fs::read(&meta_path)
        && let Ok(meta) = serde_json::from_slice::<Meta>(&meta)
    {
        wanted.extend(meta.sans);
    }

    let mut params = CertificateParams::new(wanted.iter().cloned().collect::<Vec<_>>())?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "ultragecko local server");
    dn.push(DnType::OrganizationName, "ultragecko");
    params.distinguished_name = dn;
    let now = OffsetDateTime::now_utc();
    params.not_before = now - Duration::days(1);
    params.not_after = now + Duration::days(VALIDITY_DAYS);
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let key = KeyPair::generate()?; // ECDSA P-256 / SHA-256
    let cert = params.self_signed(&key)?;

    fs::create_dir_all(dir)?;
    let cert_pem = cert.pem().into_bytes();
    let key_pem = key.serialize_pem().into_bytes();
    // The metadata is written last: without it the next start regenerates.
    ultragecko_server::fsutil::write_atomic(&cert_path, &cert_pem)?;
    write_private(&key_path, &key_pem)?;
    let meta = Meta {
        sans: wanted,
        not_after_unix: params.not_after.unix_timestamp(),
    };
    ultragecko_server::fsutil::write_atomic(&meta_path, &serde_json::to_vec_pretty(&meta)?)?;
    Ok(CertFiles {
        cert_pem,
        key_pem,
        cert_path,
        generated: true,
    })
}

fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(data)?;
        f.sync_all()
    }
    #[cfg(not(unix))]
    fs::write(path, data)
}
