// Applying ROM hacks and fan translations to a game in the library.
//
// A patch is a list of differences, not a copy of the game: a full translation
// of an SNES title is ~200 KB against a 2 MB ROM. That is what makes hacks
// distributable at all, and it is why MARIN downloads/accepts patches but never
// patched ROMs.
//
// The patched game is a SEPARATE library entry, not a mode of the original one.
// That falls out of how saves are keyed: `seg.saves.<id>` and every blob id in
// app.js `blobIds()` hang off the library entry's uid, so a new entry gets its
// own save slots for free — and a hack can't overwrite a playthrough of the
// original. `delete_rom_dir` then cleans the copy up when the entry is removed.
// So the flow the UI follows is:
//
//     import_rom(newId, original.path)   ← library.rs makes the copy
//     hack_apply(imported.path, patch)   ← this module patches that copy in place
//     games.push({ id: newId, hackOf: original.id, ... })
//
// Only cartridge content is handled here. Disc games are loaded by path rather
// than from memory (SwanStation sets need_fullpath), their patches come as PPF
// or xdelta rather than IPS/BPS, and a 600 MB copy per hack is a different
// storage problem — see the `.cue`/`.chd` refusal in `check_patchable`.

use std::path::{Path, PathBuf};

use flips::{BpsPatch, IpsPatch, UpsPatch};
use tauri::AppHandle;

use crate::library::game_dir_of;

/// Largest ROM this will patch. The whole file goes through memory twice (source
/// plus output), which is nothing for a 64 MB N64 cart and unacceptable for a
/// disc image — the cap is what stops someone pointing this at a PS1 rip and
/// getting an out-of-memory instead of the "discs aren't supported yet" that
/// `check_patchable` is there to say.
const MAX_ROM_BYTES: u64 = 128 * 1024 * 1024;

/// A patch file bigger than this is not a patch. Real ones run from a few
/// hundred bytes to a couple of megabytes; the cap only exists so a mis-picked
/// file can't be read into memory whole before it is rejected.
const MAX_PATCH_BYTES: u64 = 64 * 1024 * 1024;

/// Content that is loaded by path, not from memory. Patching the sheet of a
/// two-file rip would corrupt the library entry without touching the game data.
const DISC_EXTS: &[&str] = &["cue", "m3u", "chd", "pbp", "iso", "img"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Format {
    Ips,
    Bps,
    Ups,
}

impl Format {
    fn from_path(p: &Path) -> Option<Self> {
        match ext_of(p).as_str() {
            "ips" => Some(Format::Ips),
            "bps" => Some(Format::Bps),
            "ups" => Some(Format::Ups),
            _ => None,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Format::Ips => "IPS",
            Format::Bps => "BPS",
            Format::Ups => "UPS",
        }
    }

    /// Whether the format carries a checksum of the ROM it was built against.
    ///
    /// BPS and UPS do, so flips refuses a mismatched ROM by itself. IPS does
    /// NOT: it is a bare list of "write these bytes at this offset", so applying
    /// one to the wrong dump succeeds and silently produces a broken game. For
    /// IPS the caller has to check the ROM's CRC32 against the catalogue before
    /// getting here — this flag is what tells it to.
    pub(crate) fn self_verifying(self) -> bool {
        self != Format::Ips
    }
}

fn ext_of(p: &Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

// ---- identifying a ROM -----------------------------------------------------

/// How a ROM is identified against a hack catalogue.
///
/// Not to be confused with `transfer::rom_fingerprint`, which is a sha256 of the
/// file's FIRST few megabytes used to recognise a game when saves are moved
/// between installs. Hack catalogues are keyed on CRC32 of the whole ROM, so the
/// two cannot share an implementation.
#[derive(serde::Serialize, Debug, Default, PartialEq)]
pub struct RomId {
    /// CRC32 of the file exactly as it sits on disk, lowercase hex.
    pub crc32: String,
    /// CRC32 of the same file with its copier header skipped. Empty when there
    /// is no header.
    ///
    /// Both are reported because NES and SNES dumps circulate in headered and
    /// headerless form, catalogues index some hacks against one and some against
    /// the other, and "your ROM has a header and the patch does not" is the
    /// classic reason a NES patch refuses to apply. Trying both keys costs
    /// nothing and removes a whole class of "why doesn't it work".
    pub crc32_nohdr: String,
    /// CRC32 of the same file with its iNES header normalised to the classic
    /// form — bytes 7..16 zeroed. Empty for anything that is not a headered NES
    /// dump.
    ///
    /// This is the key that unlocks most of the NES catalogue. 1110 of its 1371
    /// entries were indexed from GoodNES, which hashes the file INCLUDING a
    /// header whose trailing bytes are all zero; a modern No-Intro dump of the
    /// same game carries NES 2.0 fields there instead, so it hashes differently
    /// and matches nothing. Super Mario Bros. is the plain example: the ROM is
    /// d445f698, the GoodNES file is 3337ec46, the No-Intro file is 393a432f —
    /// three digests, one game.
    pub crc32_classic: String,
    /// Bytes of header that were skipped: 0, 16 (iNES) or 512 (SNES copier).
    pub header: u64,
    /// Size of the file on disk.
    pub size: u64,
}

/// Size of the copier header in front of the ROM proper, if any.
///
/// iNES is self-describing — the first four bytes are `NES\x1A` — so it is
/// detected from content. An SNES copier header has no signature at all; the
/// only tell is that it makes the file 512 bytes longer than a whole number of
/// kilobytes, which is why the check is on the size and is limited to the
/// extensions where such headers actually occur.
fn header_len(path: &Path, size: u64, first: &[u8]) -> u64 {
    match ext_of(path).as_str() {
        "nes" | "unf" | "fds" if first.starts_with(b"NES\x1a") => 16,
        "sfc" | "smc" | "fig" | "swc" if size % 1024 == 512 => 512,
        _ => 0,
    }
}

fn hex32(v: u32) -> String {
    format!("{v:08x}")
}

/// Whether hashing this file is worth the read.
///
/// A disc rip is hundreds of megabytes and its CRC32 identifies nothing useful —
/// two dumps of the same game differ. Discs get matched by their boot serial
/// instead, which is a job for when PPF/xdelta patches land.
///
/// The extension list alone is not enough: a PlayStation rip is routinely a bare
/// `.bin` with no sheet beside it (that is what `library::detect_rom_system`
/// falls back on when a `.bin` is too big to be a cartridge), and `.bin` also
/// means Genesis. The size cap is what separates the two without opening the
/// file — no cartridge this app emulates comes close to it.
fn hashable(path: &Path, size: u64) -> bool {
    !DISC_EXTS.contains(&ext_of(path).as_str()) && size <= MAX_ROM_BYTES
}

fn rom_id_of(path: &Path) -> Result<RomId, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("Не удалось прочитать игру: {e}"))?;
    let size = meta.len();
    if !hashable(path, size) {
        return Ok(RomId::default());
    }

    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("Не удалось открыть игру: {e}"))?;

    use std::io::Read;
    let mut buf = vec![0u8; 64 * 1024];

    // First chunk does double duty: it is what the header sniffer looks at, and
    // it is already the head of the stream both hashers need.
    let first = file
        .read(&mut buf)
        .map_err(|e| format!("Ошибка чтения игры: {e}"))?;
    let header = header_len(path, size, &buf[..first]);

    let mut full = crc32fast::Hasher::new();
    let mut nohdr = crc32fast::Hasher::new();
    let mut classic = crc32fast::Hasher::new();
    let mut consumed = 0u64;

    // The classic digest is the same ROM behind a header whose NES 2.0 fields are
    // cleared, so it is seeded with that header and then fed the body alongside
    // the headerless digest.
    let ines = header == 16 && first >= 16;
    if ines {
        classic.update(&buf[..7]);
        classic.update(&[0u8; 9]);
    }

    let mut feed = |chunk: &[u8], consumed: &mut u64| {
        full.update(chunk);
        // Everything past `header` also goes into the headerless digest. The
        // split can only land mid-chunk on the very first read, since a header is
        // at most 512 bytes. Skipped entirely when there is no header, since then
        // the second digest is thrown away anyway.
        if header > 0 {
            let body = if *consumed >= header {
                Some(chunk)
            } else if *consumed + chunk.len() as u64 > header {
                Some(&chunk[(header - *consumed) as usize..])
            } else {
                None
            };
            if let Some(body) = body {
                nohdr.update(body);
                if ines {
                    classic.update(body);
                }
            }
        }
        *consumed += chunk.len() as u64;
    };

    feed(&buf[..first], &mut consumed);
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Ошибка чтения игры: {e}"))?;
        if n == 0 {
            break;
        }
        feed(&buf[..n], &mut consumed);
    }

    Ok(RomId {
        crc32: hex32(full.finalize()),
        crc32_nohdr: if header > 0 {
            hex32(nohdr.finalize())
        } else {
            String::new()
        },
        crc32_classic: if ines {
            hex32(classic.finalize())
        } else {
            String::new()
        },
        header,
        size,
    })
}

/// Identify a ROM the way ROM-hack catalogues do.
///
/// Blocking thread: an N64 cart is 64 MB, and hashing it on the async runtime
/// would stall the library UI mid-import.
#[tauri::command]
pub async fn rom_crc32(path: String) -> Result<RomId, String> {
    tauri::async_runtime::spawn_blocking(move || rom_id_of(Path::new(&path)))
        .await
        .map_err(|e| format!("Прервано: {e}"))?
}

/// Same thing, for callers already on a blocking thread (the importer).
pub(crate) fn rom_id_blocking(path: &Path) -> RomId {
    rom_id_of(path).unwrap_or_default()
}

/// Turn a flips error into something worth showing a player.
///
/// `NotThis` is the one that matters: "patch is not made for the input" is the
/// single most common patching failure (wrong region, wrong revision), and every
/// other tool reports it as a black screen or nothing at all.
fn human(fmt: Format, e: flips::Error) -> String {
    match e {
        flips::Error::NotThis => format!(
            "Патч рассчитан на другую версию игры. Обычно это другой регион \
             (USA/Europe/Japan) или другая ревизия дампа — нужен тот файл, под \
             который патч собирали."
        ),
        flips::Error::ToOutput => {
            "Этот файл уже пропатчен — патч нужно применять к оригинальной игре.".into()
        }
        flips::Error::Invalid | flips::Error::Scrambled => {
            format!("Файл патча повреждён или это не патч формата {}.", fmt.label())
        }
        flips::Error::TooBig | flips::Error::OutOfMem => {
            "Не хватило памяти, чтобы применить патч.".into()
        }
        other => format!("Не удалось применить патч: {other}"),
    }
}

fn apply_bytes(fmt: Format, patch: &[u8], rom: &[u8]) -> Result<Vec<u8>, String> {
    let out = match fmt {
        Format::Ips => IpsPatch::new(patch).apply(rom).map(|o| o.as_ref().to_vec()),
        Format::Bps => BpsPatch::new(patch).apply(rom).map(|o| o.as_ref().to_vec()),
        Format::Ups => UpsPatch::new(patch).apply(rom).map(|o| o.as_ref().to_vec()),
    };
    out.map_err(|e| human(fmt, e))
}

/// Refuse, with a reason, anything this module should not touch.
fn check_patchable(rom: &Path) -> Result<u64, String> {
    let ext = ext_of(rom);
    if DISC_EXTS.contains(&ext.as_str()) {
        return Err(
            "Патчи для дисковых игр (PlayStation) пока не поддерживаются — там нужны \
             форматы PPF/xdelta."
                .into(),
        );
    }
    let meta = std::fs::metadata(rom)
        .map_err(|e| format!("Не удалось прочитать игру: {e}"))?;
    if meta.len() > MAX_ROM_BYTES {
        return Err("Игра слишком большая для патча.".into());
    }
    Ok(meta.len())
}

/// What the library stores after a hack is applied.
#[derive(serde::Serialize, Debug)]
pub struct PatchedRom {
    /// Size of the patched file. A hack routinely changes it (BPS and UPS can
    /// grow a ROM), so the library entry's stored size has to be refreshed.
    pub bytes: u64,
    /// Which format was applied, for the entry's "версия" line.
    pub format: String,
    /// False when the format cannot verify the ROM itself (IPS), i.e. the result
    /// is only as trustworthy as the CRC32 check the caller did beforehand.
    pub verified: bool,
}

/// What the ROM has to be reshaped into before a patch's offsets line up with it.
///
/// A patch is a list of writes at absolute offsets against one exact file. The
/// catalogue says which file that is; this says how to get there from the dump
/// the player happens to own. The caller picks the variant from WHICH of the
/// digests in `RomId` matched the catalogue entry, so the choice is a lookup
/// result, not a guess.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Prep {
    /// The file as it lies is already what the patch expects.
    AsIs,
    /// Drop the copier header first — SNES patches are cut against the ROM proper.
    Strip,
    /// Clear the iNES header's NES 2.0 fields, turning a modern No-Intro dump into
    /// the GoodNES-shaped file the patch was cut against.
    Classic,
}

impl Prep {
    fn parse(name: Option<&str>) -> Self {
        match name.unwrap_or("") {
            "strip" => Prep::Strip,
            "classic" => Prep::Classic,
            _ => Prep::AsIs,
        }
    }
}

/// Patch `rom` in place, replacing it with the hacked version.
///
/// In place is safe here because `rom` is MARIN's own copy inside
/// `roms/<newId>/` — made moments earlier by `import_rom` for this hack alone.
/// The player's original entry points at a different folder and is untouched.
fn apply_to_file(rom: &Path, patch: &Path, prep: Prep) -> Result<PatchedRom, String> {
    let Some(fmt) = Format::from_path(patch) else {
        return Err(format!(
            "Неизвестный формат патча: {}. Поддерживаются IPS, BPS и UPS.",
            patch
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
        ));
    };
    check_patchable(rom)?;

    let patch_meta = std::fs::metadata(patch)
        .map_err(|e| format!("Не удалось прочитать патч: {e}"))?;
    if patch_meta.len() > MAX_PATCH_BYTES {
        return Err("Файл патча подозрительно большой — это вряд ли патч.".into());
    }

    let mut rom_bytes =
        std::fs::read(rom).map_err(|e| format!("Не удалось прочитать игру: {e}"))?;
    let patch_bytes =
        std::fs::read(patch).map_err(|e| format!("Не удалось прочитать патч: {e}"))?;

    // Both reshapings touch the hack's own copy and never the player's original.
    match prep {
        Prep::AsIs => {}
        // Dropping a copier header for good is safe: it holds nothing an emulator
        // reads — snes9x and bsnes both skip it — and leaving it on would shift
        // every offset in the patch by 512 bytes, which IPS cannot notice.
        Prep::Strip => {
            let n = header_len(rom, rom_bytes.len() as u64, &rom_bytes) as usize;
            if n > 0 && n < rom_bytes.len() {
                rom_bytes.drain(..n);
            }
        }
        // The NES 2.0 fields say nothing this ROM needs — mapper, PRG and CHR
        // counts live in bytes 4..7 and stay — but they are what makes the file
        // hash differently from the dump the patch was built against.
        Prep::Classic => {
            if rom_bytes.len() > 16 && rom_bytes.starts_with(b"NES\x1a") {
                rom_bytes[7..16].fill(0);
            }
        }
    }

    let out = apply_bytes(fmt, &patch_bytes, &rom_bytes)?;

    // Write beside the target and rename over it: a crash or a full disk halfway
    // through leaves the unpatched copy intact instead of a half-written ROM that
    // looks like a game and boots to garbage. `fs::rename` replaces the
    // destination on Windows.
    let tmp = rom.with_extension(format!("{}.marin-tmp", ext_of(rom)));
    std::fs::write(&tmp, &out).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Не удалось записать пропатченную игру: {e}")
    })?;
    std::fs::rename(&tmp, rom).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Не удалось заменить файл игры: {e}")
    })?;

    Ok(PatchedRom {
        bytes: out.len() as u64,
        format: fmt.label().to_string(),
        verified: fmt.self_verifying(),
    })
}

/// Apply a hack to a game MARIN owns.
///
/// Runs on a blocking thread for the same reason `import_rom` does: the file is
/// read, patched and written whole, and doing that on the async runtime would
/// stall the UI that is showing the progress.
#[tauri::command]
pub async fn hack_apply(
    app: AppHandle,
    id: String,
    rom: String,
    patch: String,
    prepare: Option<String>,
) -> Result<PatchedRom, String> {
    let rom_path = PathBuf::from(&rom);
    let patch_path = PathBuf::from(&patch);

    // Only ever write inside the folder of the entry being created — never the
    // catalogue at large. The narrower check is the one that matters: a patch
    // aimed at a path belonging to ANOTHER entry rewrites a game the player still
    // wants unpatched, which is exactly what happened while `import_rom` was
    // handing back the original's own path instead of a copy.
    let dir = game_dir_of(&app, &id)?;
    let dir = dir.canonicalize().unwrap_or(dir);
    let canonical = rom_path
        .canonicalize()
        .map_err(|e| format!("Не удалось открыть файл игры: {e}"))?;
    if !canonical.starts_with(&dir) {
        return Err(
            "Патчить можно только собственную копию игры — исходная игра не трогается.".into(),
        );
    }

    let prep = Prep::parse(prepare.as_deref());
    tauri::async_runtime::spawn_blocking(move || apply_to_file(&canonical, &patch_path, prep))
        .await
        .map_err(|e| format!("Патч прерван: {e}"))?
}

// ---- getting the patch bytes -----------------------------------------------

/// Where the patch archives are published.
///
/// One archive per system and kind, each holding every patch for it, because
/// individually addressable patches no longer exist anywhere: romhacking.net
/// answers a Cloudflare challenge instead of files, and the official database
/// export on archive.org has been darkened. So an archive is downloaded once,
/// cached, and every later install for that system is offline.
const HACK_REPO: &str = "https://raw.githubusercontent.com/zach-morris/romhack_db/HEAD/";

const FETCH_PROGRESS: &str = "hack://progress";

#[derive(Clone, serde::Serialize)]
struct FetchProgress {
    downloaded: u64,
    total: u64,
}

fn hacks_root(app: &AppHandle) -> Result<PathBuf, String> {
    crate::data_root(app).map(|d| d.join("hacks"))
}

/// The archive name is validated rather than trusted: it is concatenated into
/// both a URL and a file path, and this command is reachable from the web layer.
fn check_archive(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.');
    if !ok {
        return Err("Недопустимое имя архива патчей.".into());
    }
    if !name.ends_with(".zip") && !name.ends_with(".7z") {
        return Err("Архив патчей должен быть .zip или .7z.".into());
    }
    Ok(())
}

/// One entry's bytes, out of whichever container it was published in.
///
/// The .7z path is slow and there is no fixing it here: the published SNES
/// archive is one solid LZMA block (947 files, 1 block), so pulling a 14-byte
/// patch out of it inflates all 67 MB and takes ~3 s — the same 3 s a 650 KB
/// patch takes. Extracting everything once instead would cost 233 MB on disk,
/// which is worse. So the cost is paid per install, and the UI says
/// "Распаковываю…" while it happens.
fn read_entry(archive: &Path, entry: &str) -> Result<Vec<u8>, String> {
    if ext_of(archive) == "7z" {
        let file = std::fs::File::open(archive)
            .map_err(|e| format!("Не удалось открыть набор патчей: {e}"))?;
        let mut reader =
            sevenz_rust2::ArchiveReader::new(file, sevenz_rust2::Password::empty())
                .map_err(|e| format!("Набор патчей повреждён: {e}"))?;
        return reader
            .read_file(entry)
            .map_err(|_| "В наборе нет этого патча — каталог разошёлся с архивом.".to_string());
    }

    let file = std::fs::File::open(archive)
        .map_err(|e| format!("Не удалось открыть набор патчей: {e}"))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("Набор патчей повреждён: {e}"))?;
    let mut item = zip
        .by_name(entry)
        .map_err(|_| "В наборе нет этого патча — каталог разошёлся с архивом.".to_string())?;
    let mut bytes = Vec::with_capacity(item.size() as usize);
    std::io::Read::read_to_end(&mut item, &mut bytes)
        .map_err(|e| format!("Ошибка распаковки патча: {e}"))?;
    Ok(bytes)
}

async fn download(app: &AppHandle, url: &str, dest: &Path) -> Result<(), String> {
    use std::io::Write;
    use tauri::Emitter;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60 * 20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Не удалось скачать набор патчей: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Сервер вернул ошибку: {e}"))?;

    let total = resp.content_length().unwrap_or(0);
    // Downloaded beside the target and renamed on success, so an interrupted
    // attempt cannot leave a truncated archive that every later install would
    // fail to open.
    let tmp = dest.with_extension("part");
    let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut downloaded = 0u64;
    let mut last = std::time::Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Обрыв загрузки: {e}"))?
    {
        out.write_all(&chunk).map_err(|e| e.to_string())?;
        downloaded += chunk.len() as u64;
        if last.elapsed() >= std::time::Duration::from_millis(120) {
            last = std::time::Instant::now();
            let _ = app.emit(FETCH_PROGRESS, FetchProgress { downloaded, total });
        }
    }
    out.flush().map_err(|e| e.to_string())?;
    drop(out);
    let _ = app.emit(
        FETCH_PROGRESS,
        FetchProgress { downloaded, total: downloaded },
    );

    if total > 0 && downloaded != total {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Набор патчей скачан не полностью ({downloaded} из {total} байт)."
        ));
    }
    std::fs::rename(&tmp, dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Не удалось сохранить набор патчей: {e}")
    })
}

/// Pull one patch out of a cached archive and verify it byte for byte.
fn extract(archive: &Path, entry: &str, crc: &str, dest_dir: &Path) -> Result<PathBuf, String> {
    let want = u32::from_str_radix(crc, 16)
        .map_err(|_| "Каталог патчей повреждён: неверная контрольная сумма.".to_string())?;
    let ext = entry
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if Format::from_path(Path::new(entry)).is_none() {
        return Err(format!("Патч в формате {ext} не поддерживается."));
    }

    let bytes = read_entry(archive, entry)?;

    let mut h = crc32fast::Hasher::new();
    h.update(&bytes);
    if h.finalize() != want {
        return Err("Контрольная сумма патча не совпала — файл повреждён.".into());
    }

    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Не удалось создать папку патчей: {e}"))?;
    // Named by its own checksum: no user-controlled string reaches the file
    // system, and the same patch fetched twice lands on the same file.
    let out = dest_dir.join(format!("{crc}.{ext}"));
    std::fs::write(&out, &bytes).map_err(|e| format!("Не удалось сохранить патч: {e}"))?;
    Ok(out)
}

/// Make one patch available on disk and return its path.
///
/// The archive is cached under `%APPDATA%\MARIN Emulator\hacks\`, so only the
/// first install for a system pays the download.
#[tauri::command]
pub async fn hack_fetch(
    app: AppHandle,
    archive: String,
    entry: String,
    crc: String,
) -> Result<String, String> {
    check_archive(&archive)?;
    if crc.len() != 8 || !crc.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Каталог патчей повреждён: неверная контрольная сумма.".into());
    }

    let root = hacks_root(&app)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("Не удалось создать папку патчей: {e}"))?;
    let archive_path = root.join(&archive);

    if !archive_path.is_file() {
        download(&app, &format!("{HACK_REPO}{archive}"), &archive_path).await?;
    }

    let patches = root.join("patches");
    let crc = crc.to_ascii_lowercase();
    tauri::async_runtime::spawn_blocking(move || {
        extract(&archive_path, &entry, &crc, &patches).map(|p| p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Прервано: {e}"))?
}

// ---- title screens ---------------------------------------------------------
//
// A catalogue entry has no name (see the header of build-hackdb.mjs), so its
// title screen is half of how a card is identified. `im` points at
// romhacking.net, and until recently that worked: the site's PAGES were behind
// a Cloudflare challenge while its static images were served to anyone.
//
// That is no longer true. Every request to the origin — images included — now
// comes back 403 with `cf-mitigated: challenge` and an interactive challenge
// page, so the panel went from showing most of its pictures to showing none.
// Solving the challenge is not something this app is going to do.
//
// The Wayback Machine has the images, so they are fetched from there and cached
// on disk, which is the same bargain the patch archives strike above: pay once,
// then the panel is offline and archive.org is asked for a given picture exactly
// one time ever.

/// Prefixes that turn a romhacking.net image URL into an archived one, best
/// first.
///
/// `id_` asks for the capture's own bytes rather than the archive's viewer
/// chrome, and the year is an ANCHOR rather than a requirement: the archive
/// answers with whichever capture is nearest it, in either direction. So this is
/// not a list of years to try, it is "aim here, then aim further back".
///
/// 2023 because it sits inside the window where the site was both complete and
/// open — submissions ran until Aug 2024, and Cloudflare started turning
/// crawlers away after that. Aim at 2024 instead and some entries come back as a
/// capture OF THE CHALLENGE PAGE, stored under the image's own name and content
/// type: that is how 1011titlescreen.png, archived every year since 2016, reads
/// as a picture that was never there.
///
/// The second anchor is for exactly that case and costs a request only when the
/// first came back as something that is not an image.
const SHOT_MIRRORS: &[&str] = &[
    "https://web.archive.org/web/2023id_/",
    "https://web.archive.org/web/2019id_/",
];

/// Bigger than any title screen (the largest in the catalogue is ~110 KB).
const MAX_SHOT_BYTES: u64 = 4 * 1024 * 1024;

/// How long a "the archive does not have this one" marker is believed before
/// the image is tried again. Long enough that a dead entry is not re-fetched
/// every time the panel opens, short enough that an archive.org outage does not
/// blank a card permanently.
const SHOT_MISS_TTL: std::time::Duration = std::time::Duration::from_secs(3 * 24 * 60 * 60);

/// The URL is validated rather than trusted: it arrives from the web layer, and
/// it is concatenated into a request this process then makes. Pinning the origin
/// is what keeps `hack_shot` from being a general-purpose fetcher for whatever
/// the page asks for.
fn check_shot_url(url: &str) -> Result<(), String> {
    let ok = url.starts_with("https://www.romhacking.net/")
        && url.len() <= 256
        && !url.contains("..")
        && url
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/:._-".contains(c));
    if ok {
        Ok(())
    } else {
        Err("Недопустимый адрес картинки.".into())
    }
}

/// What the bytes actually are, or `None` if they are not an image at all.
///
/// Sniffed rather than taken from the URL or the response header because a
/// capture can be of an error page: archive.org will happily serve back the
/// challenge HTML romhacking.net returned to the crawler, under the image's own
/// name and content type. Checking the first bytes is what stops that being
/// handed to the webview as a picture.
fn shot_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn shot_data_url(bytes: &[u8]) -> Option<String> {
    use base64::Engine;
    let mime = shot_mime(bytes)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:{mime};base64,{b64}"))
}

/// Cache file for one image, named by the digest of its original URL: no
/// user-controlled string reaches the file system, and the same picture asked
/// for twice lands on the same file.
fn shot_paths(dir: &Path, url: &str) -> (PathBuf, PathBuf) {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(url.as_bytes());
    let name = digest[..16].iter().fold(String::new(), |mut s, b| {
        use std::fmt::Write;
        let _ = write!(s, "{b:02x}");
        s
    });
    (dir.join(format!("{name}.img")), dir.join(format!("{name}.none")))
}

fn miss_is_fresh(marker: &Path) -> bool {
    std::fs::metadata(marker)
        .and_then(|m| m.modified())
        .and_then(|t| t.elapsed().map_err(|_| std::io::ErrorKind::Other.into()))
        .map(|age| age < SHOT_MISS_TTL)
        .unwrap_or(false)
}

/// One hack's title screen, as a `data:` URL ready for an `<img>`.
///
/// An empty string means the archive has no usable copy — the card draws its
/// placeholder and does not ask again for a few days. An `Err` means the fetch
/// itself failed (offline, archive.org unreachable), which the caller retries.
#[tauri::command]
pub async fn hack_shot(app: AppHandle, url: String) -> Result<String, String> {
    check_shot_url(&url)?;
    let dir = hacks_root(&app)?.join("shots");
    fetch_shot(&url, &dir).await
}

/// The body of `hack_shot`, with the cache directory passed in rather than
/// resolved from an `AppHandle` — which is what lets it be tested without
/// standing up a Tauri app around it.
async fn fetch_shot(url: &str, dir: &Path) -> Result<String, String> {
    let (cached, marker) = shot_paths(dir, url);

    if let Ok(bytes) = std::fs::read(&cached) {
        if let Some(data) = shot_data_url(&bytes) {
            return Ok(data);
        }
        let _ = std::fs::remove_file(&cached); // corrupt or half-written
    }
    if miss_is_fresh(&marker) {
        return Ok(String::new());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    // A capture the archive does not have, or one that is not a picture, is a
    // miss and not an error — there is nothing to retry. A fetch that FAILED is
    // the opposite, so it is remembered and reported even if a later anchor
    // merely came back empty: an offline player must not have every card marked
    // permanently missing.
    let mut failed = None;
    for prefix in SHOT_MIRRORS {
        match load_capture(&client, prefix, url).await {
            Ok(Some(bytes)) => {
                let data = shot_data_url(&bytes).expect("load_capture only returns images");
                std::fs::create_dir_all(dir)
                    .map_err(|e| format!("Не удалось создать папку картинок: {e}"))?;
                // Written beside the target and renamed, so two rows racing on
                // the same picture — or a fetch cut off half way — cannot leave
                // a truncated file that every later open would read, reject and
                // download again.
                let tmp = cached.with_extension("part");
                if std::fs::write(&tmp, &bytes).is_ok() && std::fs::rename(&tmp, &cached).is_err() {
                    let _ = std::fs::remove_file(&tmp);
                }
                let _ = std::fs::remove_file(&marker);
                return Ok(data);
            }
            Ok(None) => {}
            Err(e) => failed = Some(e),
        }
    }
    if let Some(e) = failed {
        return Err(e);
    }

    std::fs::create_dir_all(dir).map_err(|e| format!("Не удалось создать папку картинок: {e}"))?;
    let _ = std::fs::write(&marker, "no capture");
    Ok(String::new())
}

/// One attempt at one anchor: the bytes if the archive has a real picture there,
/// `None` if it has nothing usable, `Err` if the request itself did not complete.
async fn load_capture(
    client: &reqwest::Client,
    prefix: &str,
    url: &str,
) -> Result<Option<Vec<u8>>, String> {
    let resp = client
        .get(format!("{prefix}{url}"))
        .send()
        .await
        .map_err(|e| format!("Не удалось загрузить картинку: {e}"))?;

    if !resp.status().is_success() {
        // 404 is "no capture"; 403/451 is the archive refusing to replay one.
        // Neither is retryable and neither is this app's problem to fix.
        return Ok(None);
    }
    if resp.content_length().unwrap_or(0) > MAX_SHOT_BYTES {
        return Ok(None); // not a title screen, whatever else it is
    }

    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Обрыв загрузки картинки: {e}"))?;
    if bytes.len() as u64 > MAX_SHOT_BYTES || shot_mime(&bytes).is_none() {
        return Ok(None);
    }
    Ok(Some(bytes.to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flips::{BpsDeltaBuilder, IpsBuilder};

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("marin-hacks-test-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A stand-in cartridge and a "hacked" version of it.
    fn rom_pair() -> (Vec<u8>, Vec<u8>) {
        let original: Vec<u8> = (0u8..=255).cycle().take(64 * 1024).collect();
        let mut hacked = original.clone();
        hacked[0x100..0x110].copy_from_slice(b"HACKED BY EUCLID");
        (original, hacked)
    }

    fn write_bps(dir: &Path, src: &[u8], dst: &[u8]) -> PathBuf {
        let patch = BpsDeltaBuilder::new()
            .source(src)
            .target(dst)
            .build()
            .unwrap();
        let p = dir.join("hack.bps");
        std::fs::write(&p, patch.as_ref()).unwrap();
        p
    }

    #[test]
    fn bps_patch_produces_the_hacked_rom() {
        let dir = tmp("bps-ok");
        let (original, hacked) = rom_pair();
        let rom = dir.join("game.nes");
        std::fs::write(&rom, &original).unwrap();
        let patch = write_bps(&dir, &original, &hacked);

        let out = apply_to_file(&rom, &patch, Prep::AsIs).unwrap();
        assert_eq!(out.format, "BPS");
        assert!(out.verified);
        assert_eq!(out.bytes, hacked.len() as u64);
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);
        // The temp file must not survive a successful run.
        assert!(!dir.join("game.nes.marin-tmp").exists());
    }

    /// The common failure: right game, wrong dump. BPS carries the source's
    /// checksum, so this has to be caught and explained rather than applied.
    #[test]
    fn a_patch_for_another_dump_is_refused() {
        let dir = tmp("bps-wrong");
        let (original, hacked) = rom_pair();
        let mut other_region = original.clone();
        other_region[0x20] = 0xFF;

        let rom = dir.join("game.nes");
        std::fs::write(&rom, &other_region).unwrap();
        let patch = write_bps(&dir, &original, &hacked);

        let err = apply_to_file(&rom, &patch, Prep::AsIs).unwrap_err();
        assert!(err.contains("другую версию"), "unhelpful message: {err}");
        // And the file it refused to patch is left exactly as it was.
        assert_eq!(std::fs::read(&rom).unwrap(), other_region);
    }

    #[test]
    fn patching_an_already_patched_rom_is_refused() {
        let dir = tmp("bps-twice");
        let (original, hacked) = rom_pair();
        let rom = dir.join("game.nes");
        std::fs::write(&rom, &hacked).unwrap();
        let patch = write_bps(&dir, &original, &hacked);

        let err = apply_to_file(&rom, &patch, Prep::AsIs).unwrap_err();
        assert!(err.contains("уже пропатчен"), "unhelpful message: {err}");
    }

    /// IPS holds no checksum, so flips cannot reject a mismatched ROM — the
    /// result is a silently broken game. `verified` is how the UI learns it must
    /// lean on its own CRC32 check instead.
    #[test]
    fn ips_applies_but_reports_that_it_cannot_verify() {
        let dir = tmp("ips");
        let (original, hacked) = rom_pair();
        let patch_mem = IpsBuilder::new()
            .source(&original)
            .target(&hacked)
            .build()
            .unwrap();
        let patch = dir.join("hack.ips");
        std::fs::write(&patch, patch_mem.as_ref()).unwrap();

        let rom = dir.join("game.nes");
        std::fs::write(&rom, &original).unwrap();

        let out = apply_to_file(&rom, &patch, Prep::AsIs).unwrap();
        assert_eq!(out.format, "IPS");
        assert!(!out.verified, "IPS can never be self-verifying");
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);
    }

    /// SNES patches are built against the ROM proper, but plenty of dumps in
    /// circulation are `.smc` files with a 512-byte copier header glued in front.
    /// Every offset in the patch then points 512 bytes too early, and IPS cannot
    /// notice — so the header comes off first and stays off.
    #[test]
    fn a_copier_header_is_dropped_before_patching() {
        let dir = tmp("snes-hdr");
        let (original, hacked) = rom_pair();
        let patch_mem = IpsBuilder::new()
            .source(&original)
            .target(&hacked)
            .build()
            .unwrap();
        let patch = dir.join("hack.ips");
        std::fs::write(&patch, patch_mem.as_ref()).unwrap();

        let mut headered = vec![0xA5u8; 512];
        headered.extend_from_slice(&original);
        let rom = dir.join("game.smc");
        std::fs::write(&rom, &headered).unwrap();

        let out = apply_to_file(&rom, &patch, Prep::Strip).unwrap();
        assert_eq!(out.bytes, hacked.len() as u64, "header is gone for good");
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);

        // Without the flag the same patch lands 512 bytes off and the copy is
        // silently wrong — which is the failure the flag exists to prevent.
        std::fs::write(&rom, &headered).unwrap();
        apply_to_file(&rom, &patch, Prep::AsIs).unwrap();
        assert_ne!(std::fs::read(&rom).unwrap(), hacked);
    }

    /// A NES dump is the other way round: the patch wants the iNES header in
    /// place, so nothing may be stripped even when one is detected.
    #[test]
    fn an_ines_header_is_kept_when_stripping_is_not_asked_for() {
        let dir = tmp("nes-hdr");
        let (original, _) = rom_pair();
        let mut file = b"NES\x1a".to_vec();
        file.extend_from_slice(&[2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        file.extend_from_slice(&original);

        let mut hacked = file.clone();
        hacked[0x100..0x110].copy_from_slice(b"HACKED BY EUCLID");
        let patch_mem = IpsBuilder::new()
            .source(&file)
            .target(&hacked)
            .build()
            .unwrap();
        let patch = dir.join("hack.ips");
        std::fs::write(&patch, patch_mem.as_ref()).unwrap();

        let rom = dir.join("game.nes");
        std::fs::write(&rom, &file).unwrap();
        apply_to_file(&rom, &patch, Prep::AsIs).unwrap();
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);
    }

    /// The GoodNES case: the patch was cut against a file whose header ends in
    /// nine zero bytes, the player owns the same ROM behind a NES 2.0 header.
    /// Clearing those bytes makes the two files identical again — and the digest
    /// `crc32_classic` reports is the one that predicted it would.
    #[test]
    fn a_nes_2_header_is_normalised_to_the_classic_form() {
        let dir = tmp("nes-classic");
        let (original, _) = rom_pair();

        let classic = |body: &[u8]| {
            let mut f = b"NES\x1a".to_vec();
            f.extend_from_slice(&[2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            f.extend_from_slice(body);
            f
        };
        let goodnes = classic(&original);
        let mut hacked = goodnes.clone();
        hacked[0x200..0x210].copy_from_slice(b"HACKED BY EUCLID");
        let patch_mem = IpsBuilder::new()
            .source(&goodnes)
            .target(&hacked)
            .build()
            .unwrap();
        let patch = dir.join("hack.ips");
        std::fs::write(&patch, patch_mem.as_ref()).unwrap();

        // The player's file: same ROM, NES 2.0 fields in bytes 7..16.
        let mut modern = goodnes.clone();
        modern[7] = 0x08;
        modern[12] = 0x02;
        modern[15] = 0x01;
        let rom = dir.join("game.nes");
        std::fs::write(&rom, &modern).unwrap();

        let id = rom_id_of(&rom).unwrap();
        assert_ne!(id.crc32, id.crc32_classic, "the two files differ as they lie");
        assert_eq!(
            id.crc32_classic,
            rom_id_of(&{
                let p = dir.join("goodnes.nes");
                std::fs::write(&p, &goodnes).unwrap();
                p
            })
            .unwrap()
            .crc32,
            "classic digest must equal the CRC32 of the GoodNES-shaped file",
        );

        apply_to_file(&rom, &patch, Prep::Classic).unwrap();
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);
    }

    #[test]
    fn a_file_that_is_not_a_patch_is_refused() {
        let dir = tmp("garbage");
        let (original, _) = rom_pair();
        let rom = dir.join("game.nes");
        std::fs::write(&rom, &original).unwrap();

        // Right extension, wrong contents.
        let patch = dir.join("hack.bps");
        std::fs::write(&patch, b"this is a readme, not a patch").unwrap();
        let err = apply_to_file(&rom, &patch, Prep::AsIs).unwrap_err();
        assert!(err.contains("повреждён"), "unhelpful message: {err}");
        assert_eq!(std::fs::read(&rom).unwrap(), original, "rom untouched");

        // Wrong extension entirely.
        let readme = dir.join("readme.txt");
        std::fs::write(&readme, b"hi").unwrap();
        let err = apply_to_file(&rom, &readme, Prep::AsIs).unwrap_err();
        assert!(err.contains("Неизвестный формат"), "unhelpful message: {err}");
    }

    // ---- identifying a ROM --------------------------------------------------

    /// The check value every CRC32 implementation is published against. If this
    /// ever fails, the catalogue keys are being computed with a different
    /// polynomial and nothing will ever match.
    #[test]
    fn crc32_agrees_with_the_reference_check_value() {
        let dir = tmp("crc-ref");
        let rom = dir.join("game.gb");
        std::fs::write(&rom, b"123456789").unwrap();

        let id = rom_id_of(&rom).unwrap();
        assert_eq!(id.crc32, "cbf43926");
        assert_eq!(id.header, 0);
        assert_eq!(id.crc32_nohdr, "", "no header means no second digest");
        assert_eq!(id.size, 9);
    }

    /// A headered NES dump. Both digests are reported because catalogues index
    /// some hacks against the headered file and some against the ROM proper —
    /// the caller tries both keys.
    #[test]
    fn ines_header_is_detected_and_hashed_around() {
        let dir = tmp("crc-nes");
        // Larger than the 64 KB read buffer, so the multi-chunk path runs and the
        // header offset has to survive across reads.
        let payload: Vec<u8> = (0u8..=255).cycle().take(128 * 1024).collect();
        let mut file = b"NES\x1a".to_vec();
        file.extend_from_slice(&[2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]); // rest of the 16-byte header
        file.extend_from_slice(&payload);

        let rom = dir.join("game.nes");
        std::fs::write(&rom, &file).unwrap();
        let id = rom_id_of(&rom).unwrap();

        assert_eq!(id.header, 16);
        assert_eq!(id.size, file.len() as u64);
        assert_ne!(id.crc32, id.crc32_nohdr);

        // The headerless digest must equal the digest of the payload on its own.
        let bare = dir.join("bare.nes");
        std::fs::write(&bare, &payload).unwrap();
        assert_eq!(rom_id_of(&bare).unwrap().crc32, id.crc32_nohdr);
    }

    #[test]
    fn a_nes_file_without_the_magic_has_no_header() {
        let dir = tmp("crc-nes-bare");
        let rom = dir.join("game.nes");
        std::fs::write(&rom, vec![0xAAu8; 4096]).unwrap();
        let id = rom_id_of(&rom).unwrap();
        assert_eq!(id.header, 0);
        assert_eq!(id.crc32_nohdr, "");
    }

    /// An SNES copier header has no signature — the only tell is that it makes
    /// the file 512 bytes longer than a whole number of KB.
    #[test]
    fn snes_copier_header_is_detected_by_size() {
        let dir = tmp("crc-snes");
        let payload = vec![0x5Au8; 64 * 1024];

        let headered = dir.join("game.smc");
        let mut with = vec![0u8; 512];
        with.extend_from_slice(&payload);
        std::fs::write(&headered, &with).unwrap();
        let id = rom_id_of(&headered).unwrap();
        assert_eq!(id.header, 512);

        let bare = dir.join("bare.sfc");
        std::fs::write(&bare, &payload).unwrap();
        assert_eq!(rom_id_of(&bare).unwrap().header, 0, "clean size, no header");
        assert_eq!(rom_id_of(&bare).unwrap().crc32, id.crc32_nohdr);
    }

    /// Disc content is skipped by extension, and — the case the extension list
    /// misses — a PlayStation rip that is a bare `.bin` is skipped by size.
    #[test]
    fn disc_sized_content_is_not_hashed() {
        let dir = tmp("crc-disc");

        let cue = dir.join("game.cue");
        std::fs::write(&cue, "FILE \"game.bin\" BINARY\n").unwrap();
        assert_eq!(rom_id_of(&cue).unwrap(), RomId::default());

        // Same call without touching the disk, since making a 128 MB file in a
        // test is not worth the seconds.
        assert!(!hashable(Path::new("rip.bin"), MAX_ROM_BYTES + 1));
        assert!(hashable(Path::new("cart.bin"), 4 * 1024 * 1024));
        assert!(!hashable(Path::new("game.chd"), 1024));
    }

    // ---- fetching a patch ---------------------------------------------------

    /// The archive name is concatenated into a URL and a path, and the command
    /// is callable from the web layer, so it is validated rather than trusted.
    #[test]
    fn archive_names_are_validated() {
        assert!(check_archive("NES_romhacks.zip").is_ok());
        assert!(check_archive("../../../windows/system32/evil.zip").is_err());
        assert!(check_archive("a/b.zip").is_err());
        assert!(check_archive("").is_err());
        assert!(check_archive("NES_romhacks.exe").is_err());
        assert!(check_archive("SNES_romhacks.7z").is_ok());
    }

    // ---- title screens ------------------------------------------------------

    /// Same reasoning as the archive name: it comes from the web layer and this
    /// process then requests it, so the origin is pinned.
    #[test]
    fn shot_urls_are_validated() {
        assert!(check_shot_url("https://www.romhacking.net/hacks/nes/images/titles/1801titlescreen.png").is_ok());
        assert!(check_shot_url("https://www.romhacking.net/translations/snes/images/2037titlescreen.PNG").is_ok());
        assert!(check_shot_url("http://www.romhacking.net/x.png").is_err());
        assert!(check_shot_url("https://evil.example/x.png").is_err());
        assert!(check_shot_url("https://www.romhacking.net/../../etc/passwd").is_err());
        assert!(check_shot_url("https://www.romhacking.net/x.png?a=b").is_err());
        assert!(check_shot_url("").is_err());
    }

    /// The archive can serve back whatever romhacking.net answered its crawler
    /// with, under the image's own name — so what came down is sniffed, and a
    /// challenge page is a miss rather than a broken `<img>`.
    #[test]
    fn only_real_images_become_data_urls() {
        assert_eq!(shot_mime(b"\x89PNG\r\n\x1a\n\x00\x00"), Some("image/png"));
        assert_eq!(shot_mime(b"GIF89a...."), Some("image/gif"));
        assert_eq!(shot_mime(b"\xff\xd8\xff\xe0JFIF"), Some("image/jpeg"));
        assert_eq!(shot_mime(b"<!DOCTYPE html><title>Just a moment"), None);
        assert_eq!(shot_mime(b""), None);

        let png = shot_data_url(b"\x89PNG\r\n\x1a\n\x01\x02\x03").unwrap();
        assert!(png.starts_with("data:image/png;base64,"));
        assert!(shot_data_url(b"Just a moment...").is_none());
    }

    /// A miss is remembered for a few days and no longer: a card must not stay
    /// blank forever because archive.org was down the one time it was asked.
    #[test]
    fn a_missing_shot_is_remembered_but_not_for_ever() {
        let dir = tmp("shot-miss");
        let marker = dir.join("deadbeef.none");
        assert!(!miss_is_fresh(&marker)); // never asked
        std::fs::write(&marker, "404").unwrap();
        assert!(miss_is_fresh(&marker));
    }

    const URL: &str = "https://www.romhacking.net/hacks/nes/images/titles/1801titlescreen.png";
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";

    /// The point of the cache: a picture already on disk is answered without
    /// touching the network at all. The test proves it by running with no
    /// network available to it — if the fetch were reached, it would fail.
    #[tokio::test]
    async fn a_cached_shot_is_served_from_disk() {
        let dir = tmp("shot-cache");
        let (cached, _) = shot_paths(&dir, URL);
        std::fs::write(&cached, PNG).unwrap();

        let got = fetch_shot(URL, &dir).await.unwrap();
        assert!(got.starts_with("data:image/png;base64,"));
    }

    /// A half-written or truncated cache file must not be handed to the webview
    /// as a picture — it is dropped and fetched again.
    #[tokio::test]
    async fn a_corrupt_cache_file_is_discarded() {
        let dir = tmp("shot-corrupt");
        let (cached, marker) = shot_paths(&dir, URL);
        std::fs::write(&cached, b"<html>Just a moment").unwrap();
        // The marker stops it going to the network, so the call returns "no
        // copy" — what matters is that the junk file is gone, not kept.
        std::fs::write(&marker, "404").unwrap();

        assert_eq!(fetch_shot(URL, &dir).await.unwrap(), "");
        assert!(!cached.exists());
    }

    /// The real thing, against the real archive. Ignored by default — it is the
    /// check that the mirror still answers, not a check of this code, and a test
    /// run must not depend on someone else's server being up.
    ///
    ///     cargo test --lib the_archive_still_has -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "hits web.archive.org"]
    async fn the_archive_still_has_the_title_screens() {
        let dir = tmp("shot-live");
        let got = fetch_shot(URL, &dir).await.unwrap();
        assert!(got.starts_with("data:image/png;base64,"), "got {:.60}", got);

        let (cached, _) = shot_paths(&dir, URL);
        assert!(cached.is_file(), "the fetch should have cached it");
        assert_eq!(fetch_shot(URL, &dir).await.unwrap(), got, "cache must agree");
    }

    /// The entry that made the anchor matter: its captures either side of 2024
    /// are of the Cloudflare challenge page, so aiming there produces "missing"
    /// for a picture the archive has held since 2016.
    ///
    ///     cargo test --lib a_capture_of_the_challenge -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "hits web.archive.org"]
    async fn a_capture_of_the_challenge_page_is_not_mistaken_for_the_picture() {
        let dir = tmp("shot-challenge");
        let url = "https://www.romhacking.net/hacks/nes/images/titles/1011titlescreen.png";
        let got = fetch_shot(url, &dir).await.unwrap();
        assert!(got.starts_with("data:image/png;base64,"), "got {:.60}", got);
    }

    /// The .7z reader must fail like the zip one — with a sentence, not a panic
    /// — when handed something that is not an archive.
    #[test]
    fn a_corrupt_7z_fails_cleanly() {
        let dir = tmp("sevenz-bad");
        let fake = dir.join("SNES_romhacks.7z");
        std::fs::write(&fake, b"7z\xbc\xaf\x27\x1c not really an archive").unwrap();

        let err = extract(&fake, "SNES_romhacks/1/x.ips", "00000000", &dir.join("patches"))
            .unwrap_err();
        assert!(
            err.contains("повреждён") || err.contains("нет этого патча"),
            "unhelpful message: {err}"
        );
    }

    /// Building a zip that looks like the published one, then pulling a patch
    /// out of it exactly the way `hack_fetch` does.
    fn patch_zip(dir: &Path, entry: &str, body: &[u8]) -> PathBuf {
        use std::io::Write;
        let p = dir.join("NES_romhacks.zip");
        let f = std::fs::File::create(&p).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts: zip::write::FileOptions<()> = zip::write::FileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        w.start_file(entry, opts).unwrap();
        w.write_all(body).unwrap();
        w.finish().unwrap();
        p
    }

    #[test]
    fn a_patch_is_extracted_and_checksummed() {
        let dir = tmp("fetch-ok");
        let (original, hacked) = rom_pair();
        let ips = IpsBuilder::new().source(&original).target(&hacked).build().unwrap();
        let body = ips.as_ref().to_vec();

        let entry = "NES_romhacks/10/Legend of Zelda, The (U) (PRG0) [!].ips";
        let zip_path = patch_zip(&dir, entry, &body);

        let mut h = crc32fast::Hasher::new();
        h.update(&body);
        let crc = hex32(h.finalize());

        let out = extract(&zip_path, entry, &crc, &dir.join("patches")).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), body);
        // Named by its own checksum, so nothing user-controlled reaches the
        // file system and the same patch always lands on the same file.
        assert_eq!(out.file_name().unwrap(), format!("{crc}.ips").as_str());

        // The extracted patch is a real patch: it applies to the ROM it was
        // built for. This is the end-to-end check that the fetch path and the
        // apply path agree.
        let rom = dir.join("game.nes");
        std::fs::write(&rom, &original).unwrap();
        apply_to_file(&rom, &out, Prep::AsIs).unwrap();
        assert_eq!(std::fs::read(&rom).unwrap(), hacked);
    }

    #[test]
    fn a_tampered_patch_is_refused() {
        let dir = tmp("fetch-crc");
        let entry = "NES_romhacks/10/x.ips";
        let zip_path = patch_zip(&dir, entry, b"PATCH-ish bytes");

        let err = extract(&zip_path, entry, "deadbeef", &dir.join("patches")).unwrap_err();
        assert!(err.contains("не совпала"), "unhelpful message: {err}");
        assert!(!dir.join("patches").join("deadbeef.ips").exists(), "nothing written");
    }

    #[test]
    fn a_missing_entry_says_the_catalogue_drifted() {
        let dir = tmp("fetch-missing");
        let zip_path = patch_zip(&dir, "NES_romhacks/10/x.ips", b"whatever");
        let err = extract(&zip_path, "NES_romhacks/99/gone.ips", "00000000", &dir.join("patches"))
            .unwrap_err();
        assert!(err.contains("разошёлся"), "unhelpful message: {err}");
    }

    #[test]
    fn disc_content_is_refused_with_a_reason() {
        let dir = tmp("disc");
        let cue = dir.join("game.cue");
        std::fs::write(&cue, "FILE \"game.bin\" BINARY\n").unwrap();
        let patch = dir.join("hack.bps");
        std::fs::write(&patch, b"whatever").unwrap();

        let err = apply_to_file(&cue, &patch, Prep::AsIs).unwrap_err();
        assert!(err.contains("дисковых"), "unhelpful message: {err}");
    }
}
