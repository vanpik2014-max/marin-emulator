use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};

pub mod fullscreen;
pub mod hacks;
pub mod library;
pub mod netplay;
pub mod psx;
pub mod rumble;
pub mod transfer;
pub mod updater;

/// Extensions offered in the native "open ROM" dialog.
const ROM_EXTS: &[&str] = &[
    "nes", "fds", "unf", "sfc", "smc", "fig", "swc", "gb", "gbc", "gba", "n64", "z64", "v64", "md",
    "gen", "smd", "bin", "32x", "sms", "gg", "pce", "ngp", "ngc", "ws", "wsc", "chd", "pbp", "zip",
    "7z",
    // Multi-disc PS1 games ship as a `.m3u` playlist listing each disc — the
    // core walks that itself. `.cue` also lets SwanStation load a raw `.bin`
    // track via its sheet. `.img` and `.iso` are the other raw single-track
    // dump formats SwanStation opens directly (no companion sheet needed).
    "m3u", "cue", "img", "iso",
];

// ---- ROM picking & reading -------------------------------------------------

/// Opens a native file picker and returns the selected ROM paths.
#[tauri::command]
async fn pick_roms() -> Vec<String> {
    let files = rfd::AsyncFileDialog::new()
        .set_title("Выберите ROM-файлы")
        .add_filter("ROM-файлы консолей", ROM_EXTS)
        .add_filter("Все файлы", &["*"])
        .pick_files()
        .await;

    match files {
        Some(list) => list
            .iter()
            .map(|f| f.path().to_string_lossy().to_string())
            .collect(),
        None => Vec::new(),
    }
}

/// Opens a native picker for a single image file (custom cover art).
#[tauri::command]
async fn pick_image() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Выберите обложку")
        .add_filter("Изображения", &["png", "jpg", "jpeg", "webp", "gif", "bmp"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

/// Opens a native picker for a console BIOS ROM (e.g. PS1 SCPH*.BIN).
#[tauri::command]
async fn pick_bios() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Выберите файл BIOS")
        .add_filter("BIOS-файлы", &["bin", "rom", "img"])
        .add_filter("Все файлы", &["*"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

// ---- BIOS validation -------------------------------------------------------
// A PS1 BIOS dump is exactly 512 KiB and carries Sony's copyright string in the
// kernel image. Checking both catches every realistic mis-pick — a game ISO, a
// PS2/PSP BIOS, a .cue, a renamed ROM — BEFORE the bytes are stored and handed
// to pcsx_rearmed, which otherwise boots into a black screen or a crash loop
// that looks like "the emulator is broken" rather than "wrong file".

const PSX_BIOS_SIZE: u64 = 512 * 1024;
const PSX_BIOS_MARKER: &[u8] = b"Sony Computer Entertainment Inc";

/// Verdict for a candidate BIOS file. `reason` is empty when `ok` is true.
#[derive(serde::Serialize)]
struct BiosCheck {
    ok: bool,
    reason: String,
    size: u64,
}

fn ok_bios() -> BiosCheck {
    BiosCheck { ok: true, reason: String::new(), size: PSX_BIOS_SIZE }
}

fn bad_bios(reason: impl Into<String>, size: u64) -> BiosCheck {
    BiosCheck { ok: false, reason: reason.into(), size }
}

/// Shared rule for both the freshly-picked file and the already-stored blob.
fn check_psx_bios(path: &std::path::Path) -> BiosCheck {
    let size = match std::fs::metadata(path) {
        Ok(m) => m.len(),
        Err(_) => return bad_bios("Файл не найден или недоступен для чтения.", 0),
    };
    if size != PSX_BIOS_SIZE {
        let mb = size as f64 / (1024.0 * 1024.0);
        let shown = if size >= 1024 * 1024 {
            format!("{mb:.1} МБ")
        } else {
            format!("{} КБ", size / 1024)
        };
        return bad_bios(
            format!(
                "Это не BIOS PlayStation: размер {shown}, а должен быть ровно 512 КБ. \
                 Похоже, выбран образ игры или BIOS от другой консоли."
            ),
            size,
        );
    }
    let data = match std::fs::read(path) {
        Ok(d) => d,
        Err(_) => return bad_bios("Не удалось прочитать файл.", size),
    };
    if !contains_bytes(&data, PSX_BIOS_MARKER) {
        return bad_bios(
            "Размер подходит, но внутри нет подписи Sony — это не образ BIOS PlayStation.",
            size,
        );
    }
    ok_bios()
}

/// Validates a file the user just picked, without shipping its bytes to JS —
/// a mis-picked 700 MB disc image must not be loaded into the webview at all.
#[tauri::command]
fn inspect_bios(path: String) -> BiosCheck {
    check_psx_bios(std::path::Path::new(&path))
}

/// Re-validates the BIOS already in the store, so a bad file saved by an older
/// build (before this check existed) is caught and re-asked for instead of
/// silently breaking every PS1 launch.
#[tauri::command]
fn inspect_stored_bios(app: AppHandle) -> BiosCheck {
    match blob_path(&app, "bios", "psx") {
        Ok(p) => check_psx_bios(&p),
        Err(e) => bad_bios(e, 0),
    }
}

/// Reads any file from disk and returns its raw bytes (ArrayBuffer on JS side).
#[tauri::command]
fn read_rom(path: String) -> Result<Response, String> {
    std::fs::read(&path)
        .map(Response::new)
        .map_err(|e| format!("Не удалось прочитать файл: {e}"))
}

/// Whether a path still exists (ROMs may be moved/deleted between runs).
#[tauri::command]
fn rom_exists(path: String) -> bool {
    std::path::Path::new(&path).is_file()
}

fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || hay.len() < needle.len() {
        return false;
    }
    hay.windows(needle.len()).any(|w| w == needle)
}

/// Peek the first ~128 KB of a ROM and guess the MARIN system key.
/// Returns `null` when nothing matches — the JS side then falls back to the
/// extension-based `detectSystem()` (e.g. for headerless GB/NES cartridges).
/// The point is to disambiguate the extensions that collide across consoles:
/// `.bin` is Genesis and 32X, but also a raw PlayStation CD image; a bare
/// Sega ROM header is under 4 MB, a PS1 disc is 500–700 MB, so a naive
/// extension lookup always mis-tags PS1 rips as Sega.
#[tauri::command]
fn detect_rom_system(path: String) -> Option<String> {
    use std::io::Read;
    let p = std::path::Path::new(&path);
    let mut f = std::fs::File::open(p).ok()?;
    let mut buf = vec![0u8; 131_072];
    let n = f.read(&mut buf).ok()?;
    let head = &buf[..n];

    // Nintendo Entertainment System — iNES / NES 2.0 header.
    if head.len() >= 4 && &head[..4] == b"NES\x1A" {
        return Some("nes".into());
    }

    // Sega Genesis / Mega Drive / 32X — signature at 0x100.
    if head.len() >= 0x110 && &head[0x100..0x104] == b"SEGA" {
        if head.len() >= 0x108 && &head[0x100..0x108] == b"SEGA 32X" {
            return Some("sega32x".into());
        }
        return Some("segaMD".into());
    }

    // Sega Master System / Game Gear — "TMR SEGA" at 0x7FF0.
    if head.len() >= 0x7FF8 && &head[0x7FF0..0x7FF8] == b"TMR SEGA" {
        return Some("segaMS".into());
    }

    // Sony PlayStation raw CD image — the ISO9660 "CD001" volume descriptor
    // AND the "PLAYSTATION" boot record are both present in the first tracks.
    // Requiring both keeps random .iso / Sega CD images from matching.
    if contains_bytes(head, b"CD001") && contains_bytes(head, b"PLAYSTATION") {
        return Some("psx".into());
    }

    // Last resort for the extension that genuinely collides across consoles.
    // A `.bin` with no Sega header and no readable PlayStation boot record is
    // still a PS1 disc if it is disc-sized: the largest Genesis/32X cartridge
    // ever pressed is 8 MB, so anything past ~48 MB cannot be a cart. Without
    // this a scrambled or unusual PS1 rip falls through to the extension table,
    // where `.bin` means Genesis — the "эмулятор не понимает, bin это Сега или
    // PS" case. Sheets (`.cue`) and containers (`.chd`) are unambiguous by
    // extension and never reach here.
    const CART_CEILING: u64 = 48 * 1024 * 1024;
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(ext.as_str(), "bin" | "img" | "iso") {
        let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        if size > CART_CEILING {
            return Some("psx".into());
        }
    }

    None
}

// Archives used to be sniffed in place (`archive_first_rom` returned the inner
// file NAME and JS guessed the console from its extension). That could never
// tell a Genesis `.bin` from a PlayStation `.bin`. Imports now unpack into the
// catalogue first (see library.rs) and detection runs on the real bytes.

// ---- Persistent blobs (save states, thumbnails) ----------------------------
// Stored under the data root: %APPDATA%\MARIN Emulator\<kind>\<id>.bin

fn is_safe_kind(k: &str) -> bool {
    !k.is_empty() && k.len() <= 32 && k.chars().all(|c| c.is_ascii_alphanumeric())
}

pub(crate) fn is_safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// User-visible name of the data folder. Tauri's own `app_data_dir()` is named
/// after the bundle identifier (`com.seg.emulator`), which is opaque in Explorer
/// and still carries the pre-rebrand name. We keep the identifier as-is — it is
/// the installer's upgrade key — and only change the folder people actually see.
const DATA_DIR_NAME: &str = "MARIN Emulator";

/// Root for saves/thumbnails/BIOS: `%APPDATA%\MARIN Emulator`.
pub(crate) fn data_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .data_dir()
        .map(|base| base.join(DATA_DIR_NAME))
        .map_err(|e| e.to_string())
}

/// Move every file from `from` into `to`, keeping the newer copy when both sides
/// have the same name. Returns true when `from` was emptied completely.
///
/// Merging rather than renaming the whole folder matters: if the destination
/// already exists — a half-finished migration, a folder made by an earlier
/// build — a plain rename refuses and silently leaves the real save history
/// stranded under the old name, which looks exactly like "the emulator lost my
/// saves". Keeping the newer file means no run of the app can lose progress.
fn merge_move(from: &std::path::Path, to: &std::path::Path) -> bool {
    if std::fs::create_dir_all(to).is_err() {
        return false;
    }
    let Ok(entries) = std::fs::read_dir(from) else {
        return false;
    };
    let mut emptied = true;
    for entry in entries.flatten() {
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if src.is_dir() {
            if !merge_move(&src, &dst) {
                emptied = false;
            }
            let _ = std::fs::remove_dir(&src); // only succeeds once it is empty
            continue;
        }
        let newer_at_dst = match (std::fs::metadata(&src), std::fs::metadata(&dst)) {
            (Ok(s), Ok(d)) => match (s.modified(), d.modified()) {
                (Ok(st), Ok(dt)) => dt >= st,
                _ => true, // no timestamps to compare: don't touch what's already there
            },
            (_, Err(_)) => false, // nothing at the destination yet
            _ => true,
        };
        if newer_at_dst {
            let _ = std::fs::remove_file(&src); // the destination copy wins
        } else if std::fs::rename(&src, &dst).is_err() {
            emptied = false;
        }
    }
    emptied
}

/// One-time move of the old identifier-named folder (`com.seg.emulator`) onto the
/// new, human-readable one, so save states, thumbnails and the stored BIOS
/// survive the rename. Runs at startup, before anything can touch a blob.
fn migrate_data_dir(app: &AppHandle) {
    let (Ok(new_dir), Ok(old_dir)) = (data_root(app), app.path().app_data_dir()) else {
        return;
    };
    if !old_dir.is_dir() || old_dir == new_dir {
        return;
    }
    if merge_move(&old_dir, &new_dir) {
        let _ = std::fs::remove_dir(&old_dir);
    } else {
        eprintln!("MARIN: часть данных осталась в {old_dir:?} — перенос не завершён");
    }
}

pub(crate) fn blob_path(app: &AppHandle, kind: &str, id: &str) -> Result<std::path::PathBuf, String> {
    if !is_safe_kind(kind) || !is_safe_id(id) {
        return Err("Некорректный kind/id".into());
    }
    let base = data_root(app)?;
    let dir = base.join(kind);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{id}.bin")))
}

/// Writes a blob (e.g. a save state or thumbnail) to persistent storage.
///
/// The payload arrives as a raw IPC body (`application/octet-stream`), NOT a
/// JSON number array — otherwise every autosave would stringify the whole save
/// state on the game thread and cause a momentary freeze. `kind`/`id` ride in
/// request headers since the body is the binary data itself.
#[tauri::command]
fn write_blob(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| format!("Отсутствует заголовок {name}"))
    };
    let kind = header("kind")?;
    let id = header("id")?;
    let p = blob_path(&app, kind, id)?;
    match request.body() {
        InvokeBody::Raw(data) => std::fs::write(p, data).map_err(|e| e.to_string()),
        InvokeBody::Json(_) => Err("write_blob ожидает бинарные данные".into()),
    }
}

/// Reads a blob back. Returns empty bytes if it does not exist.
#[tauri::command]
fn read_blob(app: AppHandle, kind: String, id: String) -> Result<Response, String> {
    let p = blob_path(&app, &kind, &id)?;
    Ok(Response::new(std::fs::read(&p).unwrap_or_default()))
}

/// Whether a blob exists.
#[tauri::command]
fn has_blob(app: AppHandle, kind: String, id: String) -> bool {
    blob_path(&app, &kind, &id)
        .map(|p| p.is_file())
        .unwrap_or(false)
}

/// Deletes a blob (best effort).
#[tauri::command]
fn delete_blob(app: AppHandle, kind: String, id: String) -> Result<(), String> {
    if let Ok(p) = blob_path(&app, &kind, &id) {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            migrate_data_dir(&app.handle().clone());
            Ok(())
        })
        .manage(netplay::NetState::default())
        .manage(psx::PsxState::default())
        .invoke_handler(tauri::generate_handler![
            pick_roms, pick_image, pick_bios, inspect_bios, inspect_stored_bios,
            read_rom, rom_exists, detect_rom_system,
            library::import_rom, library::delete_rom_dir,
            hacks::hack_apply, hacks::rom_crc32, hacks::hack_fetch, hacks::hack_shot,
            write_blob, read_blob, has_blob, delete_blob,
            transfer::rom_fingerprint, transfer::saved_slots,
            transfer::export_saves, transfer::scan_save_bundle,
            transfer::import_saves, transfer::list_memory_cards, transfer::export_memory_card,
            transfer::import_memory_card, transfer::pick_save_bundle,
            transfer::pick_save_bundle_dest, transfer::pick_memory_card,
            transfer::pick_memory_card_dest,
            fullscreen::unclamp_fullscreen,
            netplay::netplay_start, netplay::netplay_stop, netplay::netplay_status,
            netplay::get_lan_ip,
            updater::check_update, updater::install_update,
            psx::psx_launch, psx::native_launch, psx::psx_shutdown, psx::psx_running,
            psx::psx_get_state, psx::psx_load_state, psx::native_net_load, psx::psx_set_cheats,
            psx::psx_reset, psx::psx_set_input, psx::psx_pull_frame,
            psx::psx_pause, psx::psx_get_core_options, psx::psx_set_core_option,
            psx::psx_stage_core_options, psx::psx_set_output_size, psx::psx_hw_active,
            psx::psx_pull_osd, psx::psx_pull_rumble, psx::psx_pull_spectrum,
            psx::native_read_ram, psx::native_ram_size,
            psx::psx_disc_status, psx::psx_disc_swap,
            rumble::native_rumble, rumble::native_rumble_available,
            rumble::native_rumble_extra, rumble::native_rumble_scan, rumble::native_rumble_try
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
