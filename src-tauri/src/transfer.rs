// MARIN save transfer: export and import of everything that counts as "my
// progress" — save states, their thumbnails, the per-slot timestamps, and the
// memory cards / SRAM the native cores write.
//
// A `.marinsave` file is an ordinary zip:
//
//   manifest.json         format + version + one record per game
//   g0/slots/<slot>.bin   save states (slot = 0 | a3 | m | s1..s6)
//   g0/thumbs/<slot>.png  the slot previews shown in the panel
//   g0/cards/<name>       memory cards / SRAM exactly as the core wrote them
//
// Why a manifest instead of just handing out `<gameId>.bin`: the library's game
// id is a random UUID minted when the ROM is added (app.js `uid()`), so the very
// same game carries a different id on another machine — and a bare blob would
// have nothing to attach itself to on the way in. The manifest therefore stores
// what identifies a game ACROSS installs: display name, console, ROM size and a
// hash of the ROM's first few megabytes. Import matches on that and asks the
// user whenever the answer isn't obvious; nothing is ever guessed silently.
//
// Note the asymmetry with library.rs's `extract_zip`: this importer never uses
// a path taken from the archive. Every destination is rebuilt from the manifest
// through `blob_path` (which validates kind/id) or from a sanitised file name,
// so a crafted bundle has no path to write through.

use std::fmt::Write as _;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use crate::{blob_path, data_root, is_safe_id};

/// Bundle format marker + version, written into every manifest and checked on
/// the way back in. A future breaking change bumps the version and old MARINs
/// then say so instead of importing garbage.
const FORMAT: &str = "marin-saves";
const FORMAT_VERSION: u32 = 1;

/// Slot keys in panel order, matching saves.js `SLOTS`:
/// `0` = the "Авто" slot, `a3` = the 3-minute autosave, `m` = the manual slot,
/// `s1..s6` = the numbered manual slots.
const SLOT_KEYS: &[&str] = &["0", "a3", "m", "s1", "s2", "s3", "s4", "s5", "s6"];

/// Folders the native libretro host points cores at for SRAM and memory cards
/// (see psx/mod.rs `ensure_save_dir` and the native netplay launch).
const CARD_DIRS: &[&str] = &["psx-save", "native-save"];

/// How much of a ROM goes into its fingerprint. A PS1 rip is hundreds of
/// megabytes and hashing all of it would stall an export for minutes for no
/// gain — the first chunk plus the exact byte size already separates dumps that
/// are actually different.
const FINGERPRINT_BYTES: u64 = 4 * 1024 * 1024;

/// Refuse absurd memory-card entries rather than unpacking them. A real card is
/// 128 KiB; the ceiling only exists so a crafted bundle can't fill a disk.
const MAX_CARD_BYTES: u64 = 64 * 1024 * 1024;

/// Blob id for one slot of one game — the mapping saves.js `saveId()` uses:
/// slot `0` is the game id itself, everything else is suffixed.
fn blob_id(game_id: &str, slot: &str) -> String {
    if slot == "0" {
        game_id.to_string()
    } else {
        format!("{game_id}-{slot}")
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        // Writing into a String cannot fail.
        let _ = write!(s, "{b:02x}");
    }
    s
}

// ---- ROM fingerprint -------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct RomPrint {
    /// Exact size of the ROM file in bytes.
    pub size: u64,
    /// Lowercase hex sha256 of its first `FINGERPRINT_BYTES` bytes.
    pub hash: String,
    /// File name of the ROM, used as a last-resort hint in the UI.
    pub name: String,
}

fn fingerprint_of(path: &Path) -> Result<RomPrint, String> {
    let meta =
        std::fs::metadata(path).map_err(|e| format!("Не удалось прочитать {}: {e}", path.display()))?;
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("Не удалось открыть {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    let mut left = FINGERPRINT_BYTES;
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = file
            .read(&mut buf[..want])
            .map_err(|e| format!("Ошибка чтения {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        left -= n as u64;
    }
    Ok(RomPrint {
        size: meta.len(),
        hash: hex(&hasher.finalize()),
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string(),
    })
}

/// Identify a ROM well enough to recognise it in another install. Used by the
/// export side and by the library when it needs to match an incoming bundle.
#[tauri::command]
pub async fn rom_fingerprint(path: String) -> Result<RomPrint, String> {
    tauri::async_runtime::spawn_blocking(move || fingerprint_of(Path::new(&path)))
        .await
        .map_err(|e| format!("Прервано: {e}"))?
}

// ---- memory cards ----------------------------------------------------------

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}

/// Memory-card / SRAM files belonging to one ROM, as (path, folder, suffix).
///
/// Cores name these after the content file, so `Game.cue` yields `Game.srm` —
/// and SwanStation's per-slot cards add `_1`/`_2` before the extension. The
/// suffix (everything after the ROM's stem, e.g. `_1.srm`) is what makes the
/// file re-nameable on the way into a library where the ROM is called something
/// else.
fn cards_for(app: &AppHandle, rom: &Path) -> Vec<(PathBuf, &'static str, String)> {
    let stem = stem_of(rom);
    let mut out = Vec::new();
    if stem.is_empty() {
        return out;
    }
    let Ok(root) = data_root(app) else {
        return out;
    };
    for dir in CARD_DIRS {
        let Ok(entries) = std::fs::read_dir(root.join(dir)) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_ascii_lowercase();
            let Some(rest) = lower.strip_prefix(&stem) else {
                continue;
            };
            // `Game.srm` and `Game_1.mcd` belong to `Game.cue`; `Game 2.srm`
            // (a different dump) does not.
            if !(rest.starts_with('.') || rest.starts_with('_') || rest.starts_with('-')) {
                continue;
            }
            if std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) > MAX_CARD_BYTES {
                continue;
            }
            let suffix = name[stem.len()..].to_string();
            out.push((p, dir, suffix));
        }
    }
    out
}

/// A card file name rebuilt for the target ROM: `<target stem><suffix>`. The
/// suffix comes from the manifest and is scrubbed of anything that could steer
/// the write out of the folder.
fn card_name_for(rom: &Path, suffix: &str) -> Option<String> {
    let clean: String = suffix
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '\0'))
        .collect();
    if clean.is_empty() || clean.contains("..") {
        return None;
    }
    let stem = rom.file_stem()?.to_string_lossy().to_string();
    if stem.is_empty() {
        return None;
    }
    Some(format!("{stem}{clean}"))
}

/// Which slots actually exist on disk, per game id.
///
/// The library needs this to offer "export everything worth exporting" without
/// firing nine `has_blob` round-trips per game. One directory listing answers
/// it for the whole library at once.
#[tauri::command]
pub async fn saved_slots(
    app: AppHandle,
    ids: Vec<String>,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = data_root(&app)?.join("save");
        let mut present = std::collections::HashSet::new();
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if let Some(stem) = name.strip_suffix(".bin") {
                    // A slot that exists but is empty is not a save.
                    if e.metadata().map(|m| m.len()).unwrap_or(0) > 0 {
                        present.insert(stem.to_string());
                    }
                }
            }
        }
        let mut out = std::collections::HashMap::new();
        for id in ids {
            if !is_safe_id(&id) {
                continue;
            }
            let slots: Vec<String> = SLOT_KEYS
                .iter()
                .filter(|s| present.contains(&blob_id(&id, s)))
                .map(|s| (*s).to_string())
                .collect();
            if !slots.is_empty() {
                out.insert(id, slots);
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

// ---- manifest --------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct SlotRecord {
    /// Slot key: `0`, `a3`, `m`, `s1`..`s6`.
    pub slot: String,
    pub bytes: u64,
    /// Milliseconds since the epoch, from the `seg.saves.<id>` timestamps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time: Option<f64>,
    #[serde(default)]
    pub thumb: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct CardRecord {
    /// Name the file had at export time (shown in the UI).
    pub name: String,
    /// Which of `CARD_DIRS` it came from.
    pub dir: String,
    /// Part of the name after the ROM's stem, e.g. `_1.mcd`.
    pub suffix: String,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct GameRecord {
    /// Folder inside the archive: `g0`, `g1`, …
    pub dir: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sys: Option<String>,
    /// What identifies this game in another install. Absent when the ROM file
    /// was gone at export time — then only name and console can be matched on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rom: Option<RomPrint>,
    pub slots: Vec<SlotRecord>,
    #[serde(default)]
    pub cards: Vec<CardRecord>,
}

#[derive(Serialize, Deserialize)]
pub struct Manifest {
    pub format: String,
    pub version: u32,
    /// Export time, ms since the epoch.
    pub created: f64,
    /// MARIN version that wrote the bundle.
    pub app: String,
    pub games: Vec<GameRecord>,
}

// ---- export ----------------------------------------------------------------

/// One game the front-end wants exported. `rom_path` and `meta` come straight
/// from the library entry and the `seg.saves.<id>` timestamps.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportGame {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub sys: Option<String>,
    #[serde(default)]
    pub rom_path: Option<String>,
    /// Slot -> unix ms, as stored in localStorage. Slots missing from here are
    /// still exported; they simply show up without a timestamp.
    #[serde(default)]
    pub times: std::collections::HashMap<String, f64>,
    /// Whether to include this game's memory cards / SRAM.
    #[serde(default)]
    pub cards: bool,
}

#[derive(Serialize)]
pub struct ExportSummary {
    pub path: String,
    pub games: usize,
    pub slots: usize,
    pub cards: usize,
    pub bytes: u64,
}

fn zip_write(
    zip: &mut zip::ZipWriter<std::fs::File>,
    name: &str,
    data: &[u8],
    compress: bool,
) -> Result<(), String> {
    // Save states are RAM dumps and deflate well; PNG thumbnails and memory
    // cards are already compact, so storing them saves time and gains nothing.
    let method = if compress {
        zip::CompressionMethod::Deflated
    } else {
        zip::CompressionMethod::Stored
    };
    let opts = zip::write::SimpleFileOptions::default().compression_method(method);
    zip.start_file(name, opts)
        .map_err(|e| format!("Не удалось записать {name} в архив: {e}"))?;
    zip.write_all(data)
        .map_err(|e| format!("Ошибка записи {name}: {e}"))
}

fn export_blocking(
    app: &AppHandle,
    games: Vec<ExportGame>,
    dest: PathBuf,
) -> Result<ExportSummary, String> {
    if games.is_empty() {
        return Err("Нечего экспортировать".into());
    }
    // Write beside the destination and rename at the end, so an interrupted
    // export can't leave a half-written file wearing the real name.
    let part = dest.with_extension("marinsave.part");
    if let Some(parent) = part.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Не удалось создать папку: {e}"))?;
    }
    let file = std::fs::File::create(&part)
        .map_err(|e| format!("Не удалось создать {}: {e}", part.display()))?;
    let mut zip = zip::ZipWriter::new(file);

    let mut records = Vec::new();
    let mut n_slots = 0usize;
    let mut n_cards = 0usize;

    for (i, g) in games.iter().enumerate() {
        if !is_safe_id(&g.id) {
            continue;
        }
        let dir = format!("g{i}");
        let mut slots = Vec::new();
        for slot in SLOT_KEYS {
            let id = blob_id(&g.id, slot);
            let Ok(p) = blob_path(app, "save", &id) else {
                continue;
            };
            let Ok(state) = std::fs::read(&p) else {
                continue; // empty slot
            };
            if state.is_empty() {
                continue;
            }
            let mut thumb = false;
            if let Ok(tp) = blob_path(app, "thumb", &id) {
                if let Ok(png) = std::fs::read(&tp) {
                    if !png.is_empty() {
                        zip_write(&mut zip, &format!("{dir}/thumbs/{slot}.png"), &png, false)?;
                        thumb = true;
                    }
                }
            }
            slots.push(SlotRecord {
                slot: (*slot).to_string(),
                bytes: state.len() as u64,
                time: g.times.get(*slot).copied(),
                thumb,
            });
            zip_write(&mut zip, &format!("{dir}/slots/{slot}.bin"), &state, true)?;
            n_slots += 1;
        }

        let rom = g.rom_path.as_deref().map(PathBuf::from);
        let print = rom.as_deref().and_then(|p| fingerprint_of(p).ok());

        let mut cards = Vec::new();
        if g.cards {
            if let Some(rom) = rom.as_deref() {
                for (path, from, suffix) in cards_for(app, rom) {
                    let Ok(bytes) = std::fs::read(&path) else {
                        continue;
                    };
                    let name = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string();
                    zip_write(&mut zip, &format!("{dir}/cards/{name}"), &bytes, false)?;
                    cards.push(CardRecord {
                        name,
                        dir: (*from).to_string(),
                        suffix,
                        bytes: bytes.len() as u64,
                    });
                    n_cards += 1;
                }
            }
        }

        // A game with no save states and no cards would just be noise in the
        // manifest — and on the way back in, a row that can do nothing.
        if slots.is_empty() && cards.is_empty() {
            continue;
        }
        records.push(GameRecord {
            dir,
            name: g.name.clone(),
            sys: g.sys.clone(),
            rom: print,
            slots,
            cards,
        });
    }

    if records.is_empty() {
        drop(zip);
        let _ = std::fs::remove_file(&part);
        return Err("Ни в одной из выбранных игр нет сохранений".into());
    }

    let manifest = Manifest {
        format: FORMAT.to_string(),
        version: FORMAT_VERSION,
        created: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0),
        app: env!("CARGO_PKG_VERSION").to_string(),
        games: records,
    };
    let json = serde_json::to_vec_pretty(&manifest).map_err(|e| format!("Манифест: {e}"))?;
    zip_write(&mut zip, "manifest.json", &json, true)?;
    zip.finish()
        .map_err(|e| format!("Не удалось закрыть архив: {e}"))?;

    // Replacing an existing bundle: remove first, `rename` will not overwrite
    // on Windows.
    let _ = std::fs::remove_file(&dest);
    std::fs::rename(&part, &dest).map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("Не удалось сохранить {}: {e}", dest.display())
    })?;

    Ok(ExportSummary {
        path: dest.to_string_lossy().to_string(),
        games: manifest.games.len(),
        slots: n_slots,
        cards: n_cards,
        bytes: std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0),
    })
}

/// Write the selected games' saves into a `.marinsave` bundle at `dest`.
#[tauri::command]
pub async fn export_saves(
    app: AppHandle,
    games: Vec<ExportGame>,
    dest: String,
) -> Result<ExportSummary, String> {
    tauri::async_runtime::spawn_blocking(move || export_blocking(&app, games, PathBuf::from(dest)))
        .await
        .map_err(|e| format!("Экспорт прерван: {e}"))?
}

// ---- import ----------------------------------------------------------------

fn open_bundle(path: &Path) -> Result<zip::ZipArchive<std::fs::File>, String> {
    let file = std::fs::File::open(path)
        .map_err(|e| format!("Не удалось открыть {}: {e}", path.display()))?;
    zip::ZipArchive::new(file).map_err(|e| format!("Файл повреждён или это не .marinsave: {e}"))
}

fn read_manifest(zip: &mut zip::ZipArchive<std::fs::File>) -> Result<Manifest, String> {
    let mut entry = zip
        .by_name("manifest.json")
        .map_err(|_| "В файле нет manifest.json — это не бэкап сохранений MARIN".to_string())?;
    let mut buf = String::new();
    entry
        .read_to_string(&mut buf)
        .map_err(|e| format!("Не удалось прочитать манифест: {e}"))?;
    let m: Manifest =
        serde_json::from_str(&buf).map_err(|e| format!("Манифест повреждён: {e}"))?;
    if m.format != FORMAT {
        return Err("Это не бэкап сохранений MARIN".into());
    }
    if m.version > FORMAT_VERSION {
        return Err(format!(
            "Бэкап создан более новой версией MARIN (формат {}). Обновите приложение.",
            m.version
        ));
    }
    Ok(m)
}

/// Read a bundle's manifest without touching anything on disk, so the UI can
/// show what is inside and let the user map it onto their library.
#[tauri::command]
pub async fn scan_save_bundle(path: String) -> Result<Manifest, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut zip = open_bundle(Path::new(&path))?;
        read_manifest(&mut zip)
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

/// One decision made in the import dialog: bundle entry `index` goes into the
/// library game `target_id`. `rom_path` is that game's ROM, needed to name the
/// memory cards; `slots` narrows the import to specific slots when given.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportMap {
    pub index: usize,
    pub target_id: String,
    #[serde(default)]
    pub rom_path: Option<String>,
    #[serde(default)]
    pub slots: Option<Vec<String>>,
    #[serde(default)]
    pub cards: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedGame {
    pub target_id: String,
    pub name: String,
    pub slots: usize,
    pub cards: usize,
    /// Slot -> unix ms, for the caller to merge into `seg.saves.<target_id>`.
    pub times: std::collections::HashMap<String, f64>,
}

#[derive(Serialize)]
pub struct ImportSummary {
    pub games: Vec<ImportedGame>,
    pub slots: usize,
    pub cards: usize,
    /// Human-readable notes about what could not be applied.
    pub skipped: Vec<String>,
}

fn read_entry(
    zip: &mut zip::ZipArchive<std::fs::File>,
    name: &str,
    limit: u64,
) -> Option<Vec<u8>> {
    let mut entry = zip.by_name(name).ok()?;
    if entry.size() > limit {
        return None;
    }
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn import_blocking(
    app: &AppHandle,
    path: PathBuf,
    mapping: Vec<ImportMap>,
) -> Result<ImportSummary, String> {
    let mut zip = open_bundle(&path)?;
    let manifest = read_manifest(&mut zip)?;
    let mut out = ImportSummary {
        games: Vec::new(),
        slots: 0,
        cards: 0,
        skipped: Vec::new(),
    };

    for map in &mapping {
        let Some(rec) = manifest.games.get(map.index) else {
            out.skipped.push(format!("Запись #{} не найдена", map.index));
            continue;
        };
        if !is_safe_id(&map.target_id) {
            out.skipped
                .push(format!("{}: некорректный идентификатор игры", rec.name));
            continue;
        }
        let mut done = ImportedGame {
            target_id: map.target_id.clone(),
            name: rec.name.clone(),
            slots: 0,
            cards: 0,
            times: std::collections::HashMap::new(),
        };

        for slot in &rec.slots {
            if let Some(wanted) = &map.slots {
                if !wanted.contains(&slot.slot) {
                    continue;
                }
            }
            // Slot keys come from a file we did not write; only the known set
            // may be turned into a blob id.
            if !SLOT_KEYS.contains(&slot.slot.as_str()) {
                continue;
            }
            let name = format!("{}/slots/{}.bin", rec.dir, slot.slot);
            let Some(state) = read_entry(&mut zip, &name, 512 * 1024 * 1024) else {
                out.skipped
                    .push(format!("{} — слот {}: нет данных", rec.name, slot.slot));
                continue;
            };
            if state.is_empty() {
                continue;
            }
            let id = blob_id(&map.target_id, &slot.slot);
            let p = blob_path(app, "save", &id)?;
            if let Err(e) = std::fs::write(&p, &state) {
                out.skipped
                    .push(format!("{} — слот {}: {e}", rec.name, slot.slot));
                continue;
            }
            // The thumbnail must follow the state or the panel would show the
            // previous save's picture next to the new one.
            let tp = blob_path(app, "thumb", &id)?;
            let png = if slot.thumb {
                read_entry(&mut zip, &format!("{}/thumbs/{}.png", rec.dir, slot.slot), 32 * 1024 * 1024)
            } else {
                None
            };
            match png {
                Some(png) if !png.is_empty() => {
                    let _ = std::fs::write(&tp, &png);
                }
                _ => {
                    let _ = std::fs::remove_file(&tp);
                }
            }
            if let Some(t) = slot.time {
                done.times.insert(slot.slot.clone(), t);
            }
            done.slots += 1;
            out.slots += 1;
        }

        if map.cards && !rec.cards.is_empty() {
            match map.rom_path.as_deref() {
                None => out
                    .skipped
                    .push(format!("{}: карты памяти пропущены — нет ROM", rec.name)),
                Some(rom) => {
                    let rom = Path::new(rom);
                    for card in &rec.cards {
                        if !CARD_DIRS.contains(&card.dir.as_str()) {
                            continue;
                        }
                        let Some(target_name) = card_name_for(rom, &card.suffix) else {
                            continue;
                        };
                        let Some(bytes) =
                            read_entry(&mut zip, &format!("{}/cards/{}", rec.dir, card.name), MAX_CARD_BYTES)
                        else {
                            continue;
                        };
                        let dir = data_root(app)?.join(&card.dir);
                        if std::fs::create_dir_all(&dir).is_err() {
                            continue;
                        }
                        if let Err(e) = std::fs::write(dir.join(&target_name), &bytes) {
                            out.skipped
                                .push(format!("{} — {target_name}: {e}", rec.name));
                            continue;
                        }
                        done.cards += 1;
                        out.cards += 1;
                    }
                }
            }
        }

        out.games.push(done);
    }

    Ok(out)
}

/// Apply the decisions made in the import dialog.
#[tauri::command]
pub async fn import_saves(
    app: AppHandle,
    path: String,
    mapping: Vec<ImportMap>,
) -> Result<ImportSummary, String> {
    tauri::async_runtime::spawn_blocking(move || import_blocking(&app, PathBuf::from(path), mapping))
        .await
        .map_err(|e| format!("Импорт прерван: {e}"))?
}

// ---- raw memory cards ------------------------------------------------------
// Unlike a save state, a PS1 memory card is a portable format: the same `.srm`
// / `.mcd` opens in DuckStation or any libretro frontend. So it gets its own
// pair of commands that move the file as-is, with no MARIN wrapper around it.

#[derive(Serialize)]
pub struct CardFile {
    pub name: String,
    pub dir: String,
    pub suffix: String,
    pub bytes: u64,
    pub path: String,
}

/// Memory cards / SRAM currently on disk for one ROM.
#[tauri::command]
pub async fn list_memory_cards(app: AppHandle, rom_path: String) -> Result<Vec<CardFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        Ok(cards_for(&app, Path::new(&rom_path))
            .into_iter()
            .map(|(path, dir, suffix)| CardFile {
                name: path
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string(),
                dir: dir.to_string(),
                suffix,
                bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
                path: path.to_string_lossy().to_string(),
            })
            .collect())
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

/// Copy a card file out of the data folder, as-is.
#[tauri::command]
pub async fn export_memory_card(app: AppHandle, name: String, dir: String, dest: String) -> Result<(), String> {
    if !CARD_DIRS.contains(&dir.as_str()) {
        return Err("Неизвестная папка карт памяти".into());
    }
    // The name comes from list_memory_cards, but it is still a string out of
    // the front-end — keep it to a bare file name.
    if name.contains(['/', '\\', ':']) || name.contains("..") {
        return Err("Некорректное имя файла".into());
    }
    let src = data_root(&app)?.join(&dir).join(&name);
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::copy(&src, &dest)
            .map(|_| ())
            .map_err(|e| format!("Не удалось сохранить карту памяти: {e}"))
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

/// Bring a `.srm`/`.mcd` in from outside, renamed to what this game's core will
/// look for. Returns the name it was stored under.
#[tauri::command]
pub async fn import_memory_card(
    app: AppHandle,
    rom_path: String,
    src: String,
    slot: Option<u8>,
) -> Result<String, String> {
    let root = data_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(src);
        let meta = std::fs::metadata(&src)
            .map_err(|e| format!("Не удалось прочитать файл карты: {e}"))?;
        if meta.len() > MAX_CARD_BYTES {
            return Err("Файл слишком велик для карты памяти".into());
        }
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|| "srm".into());
        // SwanStation reads slot 2 from a `_2`-suffixed file; slot 1 has no
        // suffix in the Libretro (.srm) layout.
        let suffix = match slot {
            Some(n) if n >= 2 => format!("_{n}.{ext}"),
            _ => format!(".{ext}"),
        };
        let rom = PathBuf::from(&rom_path);
        let name = card_name_for(&rom, &suffix)
            .ok_or_else(|| "Не удалось определить имя файла для этой игры".to_string())?;
        // PS1 is the only system with memory cards today, and its host points
        // the core at `psx-save`.
        let dir = root.join("psx-save");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку: {e}"))?;
        std::fs::copy(&src, dir.join(&name))
            .map_err(|e| format!("Не удалось скопировать карту памяти: {e}"))?;
        Ok(name)
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

// ---- file dialogs ----------------------------------------------------------

#[tauri::command]
pub async fn pick_save_bundle() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Выберите файл с сохранениями")
        .add_filter("Сохранения MARIN", &["marinsave"])
        .add_filter("Все файлы", &["*"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

#[tauri::command]
pub async fn pick_save_bundle_dest(name: String) -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Куда сохранить бэкап")
        .add_filter("Сохранения MARIN", &["marinsave"])
        .set_file_name(name)
        .save_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

#[tauri::command]
pub async fn pick_memory_card() -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Выберите карту памяти")
        .add_filter("Карты памяти", &["srm", "mcd", "mcr", "sav", "gme", "vgs", "vmp"])
        .add_filter("Все файлы", &["*"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

#[tauri::command]
pub async fn pick_memory_card_dest(name: String) -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_title("Куда сохранить карту памяти")
        .add_filter("Карты памяти", &["srm", "mcd", "mcr"])
        .set_file_name(name)
        .save_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slot_zero_is_the_bare_game_id() {
        assert_eq!(blob_id("abc", "0"), "abc");
        assert_eq!(blob_id("abc", "a3"), "abc-a3");
        assert_eq!(blob_id("abc", "m"), "abc-m");
        assert_eq!(blob_id("abc", "s4"), "abc-s4");
    }

    #[test]
    fn card_names_follow_the_target_rom() {
        let rom = Path::new("C:\\games\\id\\Final Fantasy VII.cue");
        assert_eq!(
            card_name_for(rom, ".srm").as_deref(),
            Some("Final Fantasy VII.srm")
        );
        assert_eq!(
            card_name_for(rom, "_2.mcd").as_deref(),
            Some("Final Fantasy VII_2.mcd")
        );
    }

    #[test]
    fn card_names_refuse_to_escape_the_folder() {
        let rom = Path::new("C:\\games\\id\\Game.cue");
        // A suffix that tries to climb out, or to name another folder, is
        // rejected outright rather than sanitised into something plausible.
        assert_eq!(card_name_for(rom, "/../../evil.exe"), None);
        assert_eq!(card_name_for(rom, ".."), None);
        assert_eq!(card_name_for(rom, ""), None);
        // Separators alone are stripped, and what remains must still be a name.
        assert_eq!(card_name_for(rom, "\\x.srm").as_deref(), Some("Gamex.srm"));
    }

    /// The bundle is only useful if what `export_blocking` writes is what
    /// `read_manifest` + `read_entry` get back — including the deflate path,
    /// which depends on a zip feature that is easy to lose from Cargo.toml.
    #[test]
    fn bundle_round_trips_through_zip() {
        let dir = std::env::temp_dir().join("marin-bundle-test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("b.marinsave");

        let manifest = Manifest {
            format: FORMAT.to_string(),
            version: FORMAT_VERSION,
            created: 1.0,
            app: "test".into(),
            games: vec![GameRecord {
                dir: "g0".into(),
                name: "Игра".into(),
                sys: Some("nes".into()),
                rom: Some(RomPrint { size: 8, hash: "abc".into(), name: "g.nes".into() }),
                slots: vec![SlotRecord { slot: "m".into(), bytes: 4, time: Some(7.0), thumb: true }],
                cards: vec![],
            }],
        };
        let state = vec![9u8; 4096];
        {
            let f = std::fs::File::create(&path).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            zip_write(&mut zip, "g0/slots/m.bin", &state, true).unwrap();
            zip_write(&mut zip, "g0/thumbs/m.png", b"png", false).unwrap();
            zip_write(&mut zip, "manifest.json", &serde_json::to_vec(&manifest).unwrap(), true)
                .unwrap();
            zip.finish().unwrap();
        }

        let mut zip = open_bundle(&path).unwrap();
        let back = read_manifest(&mut zip).unwrap();
        assert_eq!(back.games.len(), 1);
        assert_eq!(back.games[0].name, "Игра");
        assert_eq!(back.games[0].slots[0].slot, "m");
        assert_eq!(back.games[0].rom.as_ref().unwrap().hash, "abc");
        assert_eq!(read_entry(&mut zip, "g0/slots/m.bin", 1 << 20).unwrap(), state);
        assert_eq!(read_entry(&mut zip, "g0/thumbs/m.png", 1 << 20).unwrap(), b"png");
        // An entry past the caller's ceiling is refused rather than unpacked.
        assert!(read_entry(&mut zip, "g0/slots/m.bin", 16).is_none());
        assert!(read_entry(&mut zip, "nope.bin", 1 << 20).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A file that is not ours must be turned away with an explanation, not
    /// parsed into an empty import that silently does nothing.
    #[test]
    fn foreign_archives_are_rejected() {
        let dir = std::env::temp_dir().join("marin-bundle-foreign");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("x.zip");
        {
            let f = std::fs::File::create(&path).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            zip_write(&mut zip, "readme.txt", b"hello", true).unwrap();
            zip.finish().unwrap();
        }
        let mut zip = open_bundle(&path).unwrap();
        assert!(read_manifest(&mut zip).is_err());

        // …and so must a manifest from a format version we cannot read.
        let newer = dir.join("newer.marinsave");
        {
            let f = std::fs::File::create(&newer).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            let json = format!(
                r#"{{"format":"{FORMAT}","version":{},"created":0,"app":"x","games":[]}}"#,
                FORMAT_VERSION + 1
            );
            zip_write(&mut zip, "manifest.json", json.as_bytes(), true).unwrap();
            zip.finish().unwrap();
        }
        let mut zip = open_bundle(&newer).unwrap();
        let err = match read_manifest(&mut zip) {
            Err(e) => e,
            Ok(_) => panic!("манифест из будущего должен быть отклонён"),
        };
        assert!(err.contains("более новой"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_is_stable_and_size_aware() {
        let dir = std::env::temp_dir().join("marin-transfer-test");
        let _ = std::fs::create_dir_all(&dir);
        let a = dir.join("a.nes");
        let b = dir.join("b.nes");
        std::fs::write(&a, b"NES\x1a-rom-bytes").unwrap();
        std::fs::write(&b, b"NES\x1a-rom-bytes").unwrap();
        let fa = fingerprint_of(&a).unwrap();
        let fb = fingerprint_of(&b).unwrap();
        assert_eq!(fa.hash, fb.hash);
        assert_eq!(fa.size, fb.size);
        assert_eq!(fa.name, "a.nes");

        std::fs::write(&b, b"NES\x1a-other-bytes").unwrap();
        assert_ne!(fingerprint_of(&b).unwrap().hash, fa.hash);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
