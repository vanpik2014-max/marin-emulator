// MARIN's own ROM catalogue.
//
// A game added to the library is COPIED into
// `%APPDATA%\MARIN Emulator\roms\<gameId>\`, and the library entry points at
// that copy. Two things follow from that: deleting the download the ROM came
// from no longer breaks the library, and removing a game from the library
// really removes its files instead of leaving an orphaned copy behind.
//
// Archives are UNPACKED at import time rather than handed to the emulator as a
// zip. That is what makes console detection honest: the name inside the archive
// cannot tell a Genesis `.bin` from a PlayStation `.bin`, but the extracted
// file's header can (see `detect_rom_system` in lib.rs). The native PS1 core
// cannot open a zip at all, so unpacking is required there regardless.

use std::path::{Path, PathBuf};

use tauri::AppHandle;

use crate::{data_root, is_safe_id};

/// Sub-folder of the data root that holds the imported games.
const ROMS_DIR: &str = "roms";

/// File extensions that count as "the game" inside an imported folder. Union of
/// SYSTEMS.exts in systems.js, plus the disc containers PS1 titles ship as.
const ROM_EXTS: &[&str] = &[
    "nes", "fds", "unf", "sfc", "smc", "fig", "swc", "n64", "z64", "v64", "gb", "gbc", "gba", "md",
    "gen", "smd", "bin", "32x", "sms", "gg", "chd", "pbp", "m3u", "cue", "iso", "img",
];

/// Which file to open when a folder holds several ROM-ish files. Lower wins.
/// A playlist beats the sheets it lists, and a sheet beats the raw track it
/// points at — otherwise a two-file PS1 rip (`game.cue` + `game.bin`) would be
/// opened as a headerless `.bin` and mis-detected as Genesis.
fn rom_rank(ext: &str) -> u8 {
    match ext {
        "m3u" => 0,
        "cue" => 1,
        "chd" | "pbp" => 2,
        _ => 3,
    }
}

fn ext_of(p: &Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// `%APPDATA%\MARIN Emulator\roms`.
pub(crate) fn roms_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_root(app)?.join(ROMS_DIR))
}

/// Per-game folder, for callers outside this module (hacks.rs checks a patch is
/// aimed at the entry's own copy).
pub(crate) fn game_dir_of(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    game_dir(app, id)
}

/// Per-game folder. The id comes from the library's `uid()`, so it is validated
/// with the same rule the blob store uses before it is turned into a path.
fn game_dir(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !is_safe_id(id) {
        return Err("Некорректный идентификатор игры".into());
    }
    Ok(roms_root(app)?.join(id))
}

/// Destination for an archive entry, with the entry name sanitised: absolute
/// roots, drive letters and `..` are refused outright rather than clamped, so a
/// crafted archive can't write a single byte outside the game's own folder.
fn safe_join(root: &Path, name: &str) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    let mut pushed = false;
    for part in name.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return None;
        }
        out.push(part);
        pushed = true;
    }
    if pushed {
        Some(out)
    } else {
        None
    }
}

fn extract_zip(src: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(src).map_err(|e| format!("Не удалось открыть архив: {e}"))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("Архив повреждён или не поддерживается: {e}"))?;
    for i in 0..zip.len() {
        let mut entry = match zip.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.is_dir() {
            continue;
        }
        let Some(out) = safe_join(dest, entry.name()) else {
            continue;
        };
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Не удалось создать папку при распаковке: {e}"))?;
        }
        let mut f = std::fs::File::create(&out)
            .map_err(|e| format!("Не удалось записать {}: {e}", out.display()))?;
        std::io::copy(&mut entry, &mut f)
            .map_err(|e| format!("Ошибка распаковки {}: {e}", entry.name()))?;
    }
    Ok(())
}

/// Unpack a `.7z` the same way `extract_zip` handles a zip. `sevenz-rust2` is
/// already in the tree for the ROM-hack catalogue (see hacks.rs), so a 7z ROM
/// pack costs nothing extra to open. Every entry name is sanitised through
/// `safe_join`, so a crafted archive cannot write outside the game's own folder;
/// io failures inside the callback convert to `sevenz_rust2::Error` via its
/// `From<io::Error>` and surface through the outer message.
fn extract_7z(src: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(src).map_err(|e| format!("Не удалось открыть архив: {e}"))?;
    let mut reader = sevenz_rust2::ArchiveReader::new(file, sevenz_rust2::Password::empty())
        .map_err(|e| format!("Архив повреждён или не поддерживается: {e}"))?;
    reader
        .for_each_entries(|entry, rd| {
            if entry.is_directory() {
                return Ok(true);
            }
            let Some(out) = safe_join(dest, entry.name()) else {
                return Ok(true);
            };
            if let Some(parent) = out.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut f = std::fs::File::create(&out)?;
            std::io::copy(rd, &mut f)?;
            Ok(true)
        })
        .map_err(|e| format!("Ошибка распаковки 7z: {e}"))?;
    Ok(())
}

/// Files a disc image references, by name, relative to its own folder.
/// A `.m3u` lists one disc per line; a `.cue` names its tracks in `FILE "…" BINARY`
/// lines. Copying the sheet without the tracks it points at would import a game
/// that cannot boot, which is exactly the failure "the ROM is in the library but
/// won't start" looks like.
fn referenced_files(path: &Path) -> Vec<String> {
    let ext = ext_of(path);
    if ext != "cue" && ext != "m3u" {
        return Vec::new();
    }
    // Sheets are ASCII in practice; a lossy read keeps a stray non-UTF-8 byte in
    // a comment from throwing the whole import away.
    let Ok(raw) = std::fs::read(path) else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&raw);
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if ext == "m3u" {
            out.push(line.to_string());
            continue;
        }
        // FILE "Some Game (Track 01).bin" BINARY  — or unquoted, single token.
        let upper = line.to_ascii_uppercase();
        if !upper.starts_with("FILE ") {
            continue;
        }
        let rest = line[5..].trim();
        let name = if let Some(stripped) = rest.strip_prefix('"') {
            match stripped.find('"') {
                Some(end) => stripped[..end].to_string(),
                None => continue,
            }
        } else {
            match rest.split_whitespace().next() {
                Some(tok) => tok.to_string(),
                None => continue,
            }
        };
        out.push(name);
    }
    out
}

/// Copy one ROM plus everything it references into `dest`, keeping the names the
/// sheets use so the references still resolve. Recurses one playlist deep
/// (`.m3u` → `.cue` → `.bin`); `seen` stops a self-referencing sheet from
/// looping forever.
fn copy_with_companions(
    src: &Path,
    dest: &Path,
    seen: &mut Vec<PathBuf>,
    depth: u8,
) -> Result<(), String> {
    if depth > 3 || seen.iter().any(|p| p == src) {
        return Ok(());
    }
    seen.push(src.to_path_buf());

    let Some(file_name) = src.file_name() else {
        return Err("У файла нет имени".into());
    };
    let out = dest.join(file_name);
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Не удалось создать папку: {e}"))?;
    }
    std::fs::copy(src, &out).map_err(|e| {
        format!(
            "Не удалось скопировать {}: {e}",
            src.file_name().unwrap_or_default().to_string_lossy()
        )
    })?;

    let base = src.parent().unwrap_or_else(|| Path::new("."));
    for name in referenced_files(src) {
        // Sheets normally reference a bare file name next to themselves. Anything
        // that escapes that folder is treated as a broken reference and skipped
        // rather than followed out into the file system.
        let Some(child) = safe_join(base, &name) else {
            continue;
        };
        let Some(child_dest) = safe_join(dest, &name).and_then(|p| p.parent().map(Path::to_path_buf))
        else {
            continue;
        };
        if child.is_file() {
            copy_with_companions(&child, &child_dest, seen, depth + 1)?;
        }
    }
    Ok(())
}

/// Every file under `dir`, depth-first.
fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            walk(&p, out);
        } else {
            out.push(p);
        }
    }
}

/// The file the emulator should open out of an imported folder: best `rom_rank`,
/// largest file as the tie-break (a zip holding the game plus a readme and box
/// art still resolves to the game).
fn pick_primary(dir: &Path) -> Option<PathBuf> {
    let mut files = Vec::new();
    walk(dir, &mut files);
    files
        .into_iter()
        .filter_map(|p| {
            let ext = ext_of(&p);
            if !ROM_EXTS.contains(&ext.as_str()) {
                return None;
            }
            let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            Some((rom_rank(&ext), size, p))
        })
        .min_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)))
        .map(|(_, _, p)| p)
}

fn dir_size(dir: &Path) -> u64 {
    let mut files = Vec::new();
    walk(dir, &mut files);
    files
        .iter()
        .filter_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .sum()
}

/// What the library stores after an import.
#[derive(serde::Serialize)]
pub struct ImportedRom {
    /// Absolute path of the file to hand to the emulator.
    path: String,
    /// Its file name — used as the library's display name when the archive's
    /// inner name is more accurate than the archive's own.
    name: String,
    /// True when the source was an archive that we unpacked.
    unpacked: bool,
    /// Bytes now stored under this game's folder.
    bytes: u64,
    /// CRC32 of the ROM, for matching it against ROM-hack catalogues. Computed
    /// here because the file has just been written and is still in the OS cache,
    /// so it costs nothing on top of the copy — and doing it at import means the
    /// library never has to hash a 64 MB cart while the player is waiting on a
    /// panel to open. Empty for disc content (see `hacks::rom_id_of`).
    #[serde(rename = "romId")]
    rom_id: crate::hacks::RomId,
}

fn import_blocking(src: &Path, dir: &Path) -> Result<ImportedRom, String> {
    if !src.is_file() {
        return Err(format!("Файл не найден: {}", src.display()));
    }
    // A retry (or an id reused after a failed attempt) must not leave stale files
    // behind for pick_primary to latch onto.
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| format!("Не удалось создать каталог игры: {e}"))?;

    let ext = ext_of(src);
    let unpacked = ext == "zip" || ext == "7z";
    let result = match ext.as_str() {
        "zip" => extract_zip(src, dir),
        "7z" => extract_7z(src, dir),
        _ => copy_with_companions(src, dir, &mut Vec::new(), 0),
    };
    if let Err(e) = result {
        let _ = std::fs::remove_dir_all(dir);
        return Err(e);
    }

    // For a plain file the copy IS the game; only an archive needs its contents
    // ranked (a zip may hold a sheet, its tracks, a readme and box art).
    let primary = if unpacked {
        pick_primary(dir)
    } else {
        src.file_name().map(|n| dir.join(n))
    };
    let Some(primary) = primary else {
        let _ = std::fs::remove_dir_all(dir);
        return Err("В архиве не нашлось файла игры".into());
    };

    Ok(ImportedRom {
        rom_id: crate::hacks::rom_id_blocking(&primary),
        path: primary.to_string_lossy().to_string(),
        name: primary
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .to_string(),
        unpacked,
        bytes: dir_size(dir),
    })
}

/// Whether `src` is already the copy that belongs to this entry, so importing it
/// would be copying a file onto itself.
fn adopts(src: &Path, dir: &Path) -> bool {
    let norm = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    src.starts_with(dir) || norm(src).starts_with(norm(dir))
}

/// Copy (or unpack) a ROM into the library's own folder for `id` and report
/// where the emulator should open it from.
///
/// Runs on a blocking thread: a PS1 rip is several hundred megabytes, and doing
/// that copy on the async runtime would stall every other command — including
/// the ones the library UI needs to keep painting progress.
#[tauri::command]
pub async fn import_rom(app: AppHandle, id: String, path: String) -> Result<ImportedRom, String> {
    let dir = game_dir(&app, &id)?;
    let src = PathBuf::from(&path);

    // Already in THIS entry's own folder (the library migrating an entry that has
    // been imported before): adopt it as it lies instead of copying a folder onto
    // itself.
    //
    // The test is against the entry's folder and not the catalogue root, which is
    // what it used to be: a file elsewhere under the root belongs to a DIFFERENT
    // entry, and handing its path back as if it were a copy is how installing a
    // hack ended up patching the original game in place — same file, two library
    // entries, one of them now rewritten.
    if adopts(&src, &dir) {
        let bytes = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        let rom_id = crate::hacks::rom_id_blocking(&src);
        return Ok(ImportedRom {
            path,
            name: src
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            unpacked: false,
            bytes,
            rom_id,
        });
    }

    tauri::async_runtime::spawn_blocking(move || import_blocking(&src, &dir))
        .await
        .map_err(|e| format!("Импорт прерван: {e}"))?
}

/// Delete a game's folder in the catalogue. Called when the game is removed from
/// the library — that is the whole point of owning the copy.
#[tauri::command]
pub fn delete_rom_dir(app: AppHandle, id: String) -> Result<(), String> {
    let dir = game_dir(&app, &id)?;
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("Не удалось удалить файлы игры: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("marin-lib-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn safe_join_refuses_escapes() {
        let root = Path::new("C:\\games\\id");
        assert!(safe_join(root, "../../evil.exe").is_none());
        assert!(safe_join(root, "sub/../../evil.exe").is_none());
        assert!(safe_join(root, "C:/Windows/evil.exe").is_none());
        assert!(safe_join(root, "").is_none());
        assert_eq!(
            safe_join(root, "disc1/game.bin").unwrap(),
            root.join("disc1").join("game.bin")
        );
        // Leading separators are stripped rather than treated as a root.
        assert_eq!(safe_join(root, "/game.nes").unwrap(), root.join("game.nes"));
    }

    /// The rule that decides whether import_rom copies. Getting it wrong is not a
    /// cosmetic failure: a hack install imports the original's path under a NEW
    /// id, and adopting it there means the patch lands on the original game.
    #[test]
    fn only_the_entrys_own_folder_is_adopted() {
        let root = tmp("adopt");
        let mine = root.join("aaa");
        let other = root.join("bbb");
        std::fs::create_dir_all(&mine).unwrap();
        std::fs::create_dir_all(&other).unwrap();

        assert!(adopts(&mine.join("game.nes"), &mine), "our own copy");
        assert!(
            !adopts(&other.join("game.nes"), &mine),
            "another entry's copy must be copied, not adopted",
        );
        assert!(!adopts(&root.join("loose.nes"), &mine), "outside any entry");
    }

    #[test]
    fn cue_sheet_lists_its_tracks() {
        let dir = tmp("cue");
        let cue = dir.join("game.cue");
        std::fs::write(
            &cue,
            "FILE \"Game (Track 01).bin\" BINARY\n  TRACK 01 MODE2/2352\n\
             FILE \"Game (Track 02).bin\" BINARY\n  TRACK 02 AUDIO\n",
        )
        .unwrap();
        assert_eq!(
            referenced_files(&cue),
            vec!["Game (Track 01).bin", "Game (Track 02).bin"]
        );
    }

    #[test]
    fn m3u_playlist_lists_its_discs() {
        let dir = tmp("m3u");
        let m3u = dir.join("game.m3u");
        std::fs::write(&m3u, "# comment\ndisc1.cue\n\ndisc2.cue\n").unwrap();
        assert_eq!(referenced_files(&m3u), vec!["disc1.cue", "disc2.cue"]);
    }

    #[test]
    fn cue_wins_over_the_raw_track_it_points_at() {
        let dir = tmp("primary");
        // The .bin is far bigger, but opening it directly would hand a headerless
        // track to the emulator instead of the sheet that describes it.
        std::fs::write(dir.join("game.cue"), "FILE \"game.bin\" BINARY\n").unwrap();
        std::fs::write(dir.join("game.bin"), vec![0u8; 4096]).unwrap();
        std::fs::write(dir.join("readme.txt"), "hi").unwrap();
        assert_eq!(pick_primary(&dir).unwrap(), dir.join("game.cue"));
    }

    #[test]
    fn largest_rom_wins_when_ranks_tie() {
        let dir = tmp("largest");
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        std::fs::write(dir.join("inner").join("game.nes"), vec![0u8; 4096]).unwrap();
        std::fs::write(dir.join("intro.nes"), vec![0u8; 16]).unwrap();
        assert_eq!(
            pick_primary(&dir).unwrap(),
            dir.join("inner").join("game.nes")
        );
    }

    #[test]
    fn folder_with_no_rom_has_no_primary() {
        let dir = tmp("empty");
        std::fs::write(dir.join("readme.txt"), "no game here").unwrap();
        assert!(pick_primary(&dir).is_none());
    }

    /// The reported bug: a zipped PlayStation rip whose game file is a bare
    /// `.bin`. Guessing from the name inside the archive would call it Genesis
    /// (`.bin` is a Genesis extension); unpacking first and reading the header
    /// gets it right.
    #[test]
    fn zipped_bin_is_detected_from_its_contents_not_its_name() {
        use std::io::Write;
        let src_dir = tmp("zip-src");
        let dest = tmp("zip-dest");

        let mut disc = vec![0u8; 40_000];
        disc[0x8000..0x8005].copy_from_slice(b"CD001");
        disc[0x8028..0x8033].copy_from_slice(b"PLAYSTATION");

        let zip_path = src_dir.join("Some Game (RUS).zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut w = zip::ZipWriter::new(file);
            let opts: zip::write::FileOptions<()> =
                zip::write::FileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            w.start_file("Some Game.bin", opts).unwrap();
            w.write_all(&disc).unwrap();
            w.start_file("readme.txt", opts).unwrap();
            w.write_all(b"scene notes").unwrap();
            w.finish().unwrap();
        }

        let out = import_blocking(&zip_path, &dest).unwrap();
        assert!(out.unpacked);
        assert_eq!(out.name, "Some Game.bin");
        assert!(dest.join("readme.txt").is_file(), "everything is unpacked");
        assert_eq!(crate::detect_rom_system(out.path).as_deref(), Some("psx"));
    }

    /// The same reported bug, but the container is a `.7z` — the format the file
    /// picker now accepts alongside `.zip`. A bare `.bin` PS1 disc packed in 7z
    /// must still be unpacked and detected from its header, not its
    /// Genesis-looking extension. The encoder used to build the fixture is a
    /// dev-only feature (see Cargo.toml); the shipped build reads 7z only.
    #[test]
    fn sevenz_bin_is_detected_from_its_contents_not_its_name() {
        let src_dir = tmp("7z-src");
        let dest = tmp("7z-dest");

        let mut disc = vec![0u8; 40_000];
        disc[0x8000..0x8005].copy_from_slice(b"CD001");
        disc[0x8028..0x8033].copy_from_slice(b"PLAYSTATION");

        let bin = src_dir.join("Some Game.bin");
        std::fs::write(&bin, &disc).unwrap();
        let readme = src_dir.join("readme.txt");
        std::fs::write(&readme, b"scene notes").unwrap();

        let archive = src_dir.join("Some Game (RUS).7z");
        {
            let mut w = sevenz_rust2::ArchiveWriter::create(&archive).unwrap();
            w.push_archive_entry(
                sevenz_rust2::ArchiveEntry::from_path(&bin, "Some Game.bin".to_string()),
                Some(std::fs::File::open(&bin).unwrap()),
            )
            .unwrap();
            w.push_archive_entry(
                sevenz_rust2::ArchiveEntry::from_path(&readme, "readme.txt".to_string()),
                Some(std::fs::File::open(&readme).unwrap()),
            )
            .unwrap();
            w.finish().unwrap();
        }

        let out = import_blocking(&archive, &dest).unwrap();
        assert!(out.unpacked);
        assert_eq!(out.name, "Some Game.bin");
        assert!(dest.join("readme.txt").is_file(), "everything is unpacked");
        assert_eq!(crate::detect_rom_system(out.path).as_deref(), Some("psx"));
    }

    /// The same `.bin` collision without a readable boot record: only the size
    /// separates a PS1 disc from a Genesis cartridge.
    #[test]
    fn oversized_bin_falls_back_to_playstation() {
        let dir = tmp("bin-size");
        let big = dir.join("mystery.bin");
        std::fs::write(&big, vec![0u8; 50 * 1024 * 1024]).unwrap();
        assert_eq!(
            crate::detect_rom_system(big.to_string_lossy().to_string()).as_deref(),
            Some("psx")
        );

        // A cartridge-sized one is left for the extension table to name.
        let small = dir.join("cart.bin");
        std::fs::write(&small, vec![0u8; 512 * 1024]).unwrap();
        assert_eq!(
            crate::detect_rom_system(small.to_string_lossy().to_string()),
            None
        );
    }

    /// app.js reads `imported.romId` when it builds the library entry, and serde
    /// is the only thing that makes that name exist. A rename typo here would
    /// hand JS `undefined`, which is not an error anywhere — the entry would just
    /// quietly lose its catalogue key and fall into the slow backfill on every
    /// launch. Assert the wire name rather than trust it.
    #[test]
    fn imported_rom_exposes_romid_to_the_web_layer() {
        let src_dir = tmp("serde-src");
        let dest = tmp("serde-dest");
        std::fs::write(src_dir.join("game.nes"), vec![7u8; 2048]).unwrap();

        let out = import_blocking(&src_dir.join("game.nes"), &dest).unwrap();
        let json = serde_json::to_value(&out).unwrap();

        let rom_id = json.get("romId").unwrap_or_else(|| {
            panic!("field must reach JS as `romId`, got: {json}");
        });
        let crc = rom_id["crc32"].as_str().unwrap();
        assert_eq!(crc.len(), 8, "crc32 is 8 hex digits, got {crc:?}");
        assert_eq!(rom_id["header"], 0);
        assert_eq!(rom_id["size"], 2048);
    }

    #[test]
    fn importing_a_cue_brings_its_tracks_along() {
        let src_dir = tmp("import-src");
        let dest = tmp("import-dest");
        std::fs::write(
            src_dir.join("game.cue"),
            "FILE \"game (Track 01).bin\" BINARY\n",
        )
        .unwrap();
        std::fs::write(src_dir.join("game (Track 01).bin"), vec![7u8; 2048]).unwrap();
        // A file the sheet does NOT mention must stay behind.
        std::fs::write(src_dir.join("unrelated.bin"), vec![0u8; 8]).unwrap();

        let out = import_blocking(&src_dir.join("game.cue"), &dest).unwrap();
        assert_eq!(out.name, "game.cue");
        assert!(dest.join("game (Track 01).bin").is_file());
        assert!(!dest.join("unrelated.bin").exists());
        assert_eq!(out.bytes, 2048 + std::fs::metadata(src_dir.join("game.cue")).unwrap().len());
    }
}
