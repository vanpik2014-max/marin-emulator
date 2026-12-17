//! Self-update over a plain static manifest.
//!
//! The bucket hosts two files: an XML manifest naming the newest version, and
//! the installer it describes. At startup the app fetches the manifest, compares
//! the advertised version against its own, and — if the user agrees — downloads
//! the installer, checks its digest, launches it and quits so the installer can
//! replace files that would otherwise be locked.
//!
//! The running binary is the only source of truth for "which version am I".
//! Caching the manifest and diffing against the cached copy would desync the
//! moment someone reinstalls, rolls back, or has an update fail halfway: the
//! cache would claim a version the disk does not have and the app would stop
//! offering the update it actually needs. `package_info().version` cannot lie.
//!
//! The digest guards against a truncated or corrupted download, NOT against a
//! hostile bucket — an attacker who can rewrite the installer rewrites the
//! manifest in the same breath. Only a signature made with a key that never
//! touches the server would close that hole; see README-UPDATE.md.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use tauri::{AppHandle, Emitter};

/// Where the manifest lives. Placeholder host — set your own update server here,
/// or override at runtime with `MARIN_UPDATE_URL` (a dev build can point at a
/// local file server instead of shipping test releases to real users).
const DEFAULT_MANIFEST_URL: &str = "https://updates.example.com/update.xml";

const PROGRESS_EVENT: &str = "update://progress";
const NET_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

fn manifest_url() -> String {
    std::env::var("MARIN_UPDATE_URL").unwrap_or_else(|_| DEFAULT_MANIFEST_URL.to_string())
}

/// Whether this binary was built with self-update compiled out.
///
/// Building with `MARIN_NO_UPDATER=1` produces a release that never contacts
/// the update server at all: `check_update` answers "nothing new" before the
/// first network call, so a copy handed out by hand — a test build, a
/// mirror someone else hosts — cannot pull an installer down onto a machine whose
/// owner never asked for one. Compiling the check out rather than hiding the
/// dialog is what makes that a promise instead of a setting.
///
/// `option_env!` bakes the answer in when the crate is compiled; `build.rs`
/// tells Cargo to watch the variable, without which flipping it would reuse the
/// cached crate and quietly ship the old behaviour.
fn updater_disabled() -> bool {
    matches!(option_env!("MARIN_NO_UPDATER"), Some(v) if !v.is_empty() && v != "0")
}

/// An available update, as handed to the frontend.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    /// Version advertised by the manifest.
    pub version: String,
    /// Version of the binary that is running right now.
    pub current: String,
    /// Absolute https URL of the installer.
    pub url: String,
    /// Release notes, plain text; may be empty.
    pub notes: String,
    /// Lowercase hex SHA-256 of the installer; empty when the manifest omits it.
    pub sha256: String,
    /// Installer size in bytes; 0 when unknown. Only used to show progress.
    pub size: u64,
}

#[derive(Default)]
struct RawManifest {
    version: String,
    url: String,
    notes: String,
    sha256: String,
    size: String,
}

/// Pulls the known fields out of the manifest, ignoring anything else so the
/// file can grow new elements without breaking older clients.
fn parse_manifest(xml: &str) -> Result<RawManifest, String> {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut m = RawManifest::default();
    let mut tag = String::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                tag = String::from_utf8_lossy(e.local_name().as_ref()).to_ascii_lowercase();
            }
            Ok(Event::End(_)) => tag.clear(),
            Ok(Event::Text(e)) => {
                let text = e.unescape().map_err(|err| err.to_string())?.trim().to_string();
                store_field(&mut m, &tag, text);
            }
            Ok(Event::CData(e)) => {
                let text = String::from_utf8_lossy(e.as_ref()).trim().to_string();
                store_field(&mut m, &tag, text);
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Манифест обновления повреждён: {e}")),
            _ => {}
        }
    }

    if m.version.is_empty() {
        return Err("В манифесте нет элемента <version>".into());
    }
    if m.url.is_empty() {
        return Err("В манифесте нет элемента <url>".into());
    }
    Ok(m)
}

fn store_field(m: &mut RawManifest, tag: &str, text: String) {
    if text.is_empty() {
        return;
    }
    match tag {
        "version" => m.version = text,
        "url" => m.url = text,
        "notes" => m.notes = text,
        "sha256" => m.sha256 = text.to_ascii_lowercase(),
        "size" => m.size = text,
        _ => {}
    }
}

/// Parses a version leniently: `1.2` and `1.2.0` mean the same thing, and a
/// stray `v` prefix is tolerated because it is the single most common way to
/// typo a release manifest.
fn parse_version(raw: &str) -> Result<semver::Version, String> {
    let s = raw.trim().trim_start_matches(['v', 'V']);
    let core = s.split(['-', '+']).next().unwrap_or(s);
    let suffix = &s[core.len()..];
    let mut parts: Vec<&str> = core.split('.').collect();
    while parts.len() < 3 {
        parts.push("0");
    }
    let padded = format!("{}{}", parts[..3].join("."), suffix);
    semver::Version::parse(&padded).map_err(|e| format!("Некорректная версия «{raw}»: {e}"))
}

/// Fetches the manifest and reports an update only when the bucket is strictly
/// ahead of the running binary. Returns `None` when already current — an equal
/// or older manifest is a normal state, not an error.
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    if updater_disabled() {
        return Ok(None);
    }

    let current_raw = app.package_info().version.to_string();
    let current = parse_version(&current_raw)?;

    let client = reqwest::Client::builder()
        .timeout(NET_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;

    let xml = client
        .get(manifest_url())
        // Buckets and corporate proxies love to serve a stale manifest for
        // hours; without this a shipped release stays invisible to the people
        // who most need it.
        .header("Cache-Control", "no-cache")
        .header("Pragma", "no-cache")
        .send()
        .await
        .map_err(|e| format!("Не удалось получить манифест обновления: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Сервер обновлений ответил ошибкой: {e}"))?
        .text()
        .await
        .map_err(|e| format!("Не удалось прочитать манифест обновления: {e}"))?;

    let m = parse_manifest(&xml)?;
    let latest = parse_version(&m.version)?;
    if latest <= current {
        return Ok(None);
    }

    // A manifest is untrusted input. Refusing anything but https keeps a
    // tampered or typo'd manifest from downgrading the transport to plaintext.
    if !m.url.starts_with("https://") {
        return Err("Ссылка на установщик должна начинаться с https://".into());
    }

    Ok(Some(UpdateInfo {
        version: latest.to_string(),
        current: current_raw,
        url: m.url,
        notes: m.notes,
        sha256: m.sha256,
        size: m.size.parse().unwrap_or(0),
    }))
}

#[derive(Clone, Serialize)]
struct Progress {
    downloaded: u64,
    total: u64,
}

/// Downloads the installer, verifies it, runs it and quits.
///
/// The app must exit for the install to succeed: NSIS cannot overwrite the exe
/// it is replacing while that exe is running.
#[tauri::command]
pub async fn install_update(app: AppHandle, info: UpdateInfo) -> Result<(), String> {
    if updater_disabled() {
        return Err("Эта сборка собрана без автообновления.".into());
    }

    if !info.url.starts_with("https://") {
        return Err("Ссылка на установщик должна начинаться с https://".into());
    }

    let dir = std::env::temp_dir().join("MARIN-update");
    // Wipe rather than reuse: a partial file from an interrupted attempt would
    // otherwise sit there and fail the digest check on every future run.
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let safe_version: String = info
        .version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
        .collect();
    let file = dir.join(format!("MARIN-{safe_version}-setup.exe"));

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60 * 30))
        .build()
        .map_err(|e| e.to_string())?;

    let mut resp = client
        .get(&info.url)
        .send()
        .await
        .map_err(|e| format!("Не удалось скачать установщик: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Сервер вернул ошибку при скачивании: {e}"))?;

    let total = resp.content_length().unwrap_or(info.size);
    let mut out = std::fs::File::create(&file).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = std::time::Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Обрыв загрузки: {e}"))?
    {
        out.write_all(&chunk).map_err(|e| e.to_string())?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        // Throttled: a chunk-per-event flood makes the webview repaint the bar
        // more often than the screen refreshes and starves the download.
        if last_emit.elapsed() >= std::time::Duration::from_millis(100) {
            last_emit = std::time::Instant::now();
            let _ = app.emit(PROGRESS_EVENT, Progress { downloaded, total });
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    let _ = app.emit(PROGRESS_EVENT, Progress { downloaded, total: downloaded });

    // Cheap integrity floor for manifests that ship no digest: a proxy that
    // truncates the body, or a bucket still serving a half-uploaded file, hands
    // us a short exe that Windows will happily start and that fails somewhere
    // mid-install. Comparing against the declared length costs nothing and
    // catches exactly that.
    if total > 0 && downloaded != total {
        let _ = std::fs::remove_file(&file);
        return Err(format!(
            "Установщик скачан не полностью ({downloaded} из {total} байт) — обновление отменено."
        ));
    }

    if !info.sha256.is_empty() {
        let got = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        if got != info.sha256 {
            let _ = std::fs::remove_file(&file);
            return Err(
                "Контрольная сумма установщика не совпала — файл повреждён, обновление отменено."
                    .into(),
            );
        }
    }

    std::process::Command::new(&file)
        .spawn()
        .map_err(|e| format!("Не удалось запустить установщик: {e}"))?;

    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> semver::Version {
        parse_version(s).expect("должно разобраться")
    }

    #[test]
    fn compares_ordinary_releases() {
        assert!(v("0.2.0") > v("0.1.0"));
        assert!(v("1.0.0") > v("0.9.9"));
        // Lexicographic comparison would put 0.9 above 0.10 and strand every
        // user on 0.9 forever.
        assert!(v("0.10.0") > v("0.9.0"));
        assert!(v("0.1.0") == v("0.1.0"));
    }

    #[test]
    fn tolerates_sloppy_manifests() {
        assert_eq!(v("v0.2.0"), v("0.2.0"));
        assert_eq!(v("0.2"), v("0.2.0"));
        assert_eq!(v("1"), v("1.0.0"));
        assert_eq!(v("  0.3.1  "), v("0.3.1"));
    }

    #[test]
    fn prerelease_ranks_below_its_release() {
        assert!(v("0.2.0") > v("0.2.0-beta.1"));
        assert!(v("0.2.0-beta.2") > v("0.2.0-beta.1"));
    }

    #[test]
    fn rejects_nonsense_versions() {
        assert!(parse_version("").is_err());
        assert!(parse_version("latest").is_err());
    }

    #[test]
    fn reads_a_full_manifest() {
        let m = parse_manifest(
            r#"<?xml version="1.0" encoding="UTF-8"?>
               <marin>
                 <version>0.2.0</version>
                 <url>https://updates.example.com/MARIN-setup.exe</url>
                 <sha256>AABBCC</sha256>
                 <size>48234496</size>
                 <notes>Починили звук</notes>
               </marin>"#,
        )
        .unwrap();
        assert_eq!(m.version, "0.2.0");
        assert_eq!(m.url, "https://updates.example.com/MARIN-setup.exe");
        assert_eq!(m.sha256, "aabbcc"); // normalised, so case in the file is free
        assert_eq!(m.size, "48234496");
        assert_eq!(m.notes, "Починили звук");
    }

    #[test]
    fn optional_fields_may_be_absent() {
        let m = parse_manifest("<marin><version>0.2.0</version><url>https://x/y.exe</url></marin>")
            .unwrap();
        assert!(m.sha256.is_empty());
        assert!(m.size.is_empty());
        assert!(m.notes.is_empty());
    }

    #[test]
    fn unknown_elements_are_ignored() {
        // Forward compatibility: a newer manifest must not break older clients,
        // otherwise the update that fixes the parser can never be delivered.
        let m = parse_manifest(
            "<marin><channel>beta</channel><version>0.2.0</version>
             <url>https://x/y.exe</url><future><nested>1</nested></future></marin>",
        )
        .unwrap();
        assert_eq!(m.version, "0.2.0");
    }

    #[test]
    fn notes_survive_entities_and_cdata() {
        let m = parse_manifest(
            "<marin><version>1</version><url>https://x/y.exe</url>
             <notes>Sonic &amp; Mario</notes></marin>",
        )
        .unwrap();
        assert_eq!(m.notes, "Sonic & Mario");

        let m = parse_manifest(
            "<marin><version>1</version><url>https://x/y.exe</url>
             <notes><![CDATA[<b>жирный</b> текст]]></notes></marin>",
        )
        .unwrap();
        assert_eq!(m.notes, "<b>жирный</b> текст");
    }

    #[test]
    fn required_fields_are_enforced() {
        assert!(parse_manifest("<marin><url>https://x/y.exe</url></marin>").is_err());
        assert!(parse_manifest("<marin><version>0.2.0</version></marin>").is_err());
        assert!(parse_manifest("not xml at all <<<").is_err());
    }
}
