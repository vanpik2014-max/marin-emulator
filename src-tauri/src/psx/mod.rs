// Native PS1 backend for MARIN. Loads `swanstation_libretro.dll` at runtime
// through `libloading` and drives it from a dedicated game thread; MARIN's
// existing save/cheat panels talk to it over Tauri commands using the same
// libretro contract (`retro_serialize`, `retro_cheat_set`, …) they already
// speak through EmulatorJS on the other systems.
//
// Milestones (see memory: psx-performance-threads):
//   1. Rust loader + audio + input (this file, session.rs, libretro.rs).
//   2. Tauri commands for save-state and cheats (below).
//   3. IPC input from JS (below — `psx_set_input`).
//   4. Render into MARIN's #stage canvas (later; a minifb window is used until
//      then, so `session::run_thread` still opens one).

pub mod libretro;
pub mod glhost;
pub mod netlock;
pub mod session;
pub mod spectrum;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, State};

use crate::{blob_path, data_root};

pub use session::CheatEntry;
use session::Session;

/// Cross-platform DLL/dylib file name for SwanStation. Only Windows is wired at
/// the moment; the other names are here so the resolver's failure message
/// stays honest on any host the code might be built on later.
#[cfg(target_os = "windows")]
const CORE_FILE: &str = "swanstation_libretro.dll";
#[cfg(target_os = "linux")]
const CORE_FILE: &str = "swanstation_libretro.so";
#[cfg(target_os = "macos")]
const CORE_FILE: &str = "swanstation_libretro.dylib";

/// One PS1 game runs at a time. `None` while nothing is loaded; commands that
/// need a live session return an error saying so. `Arc<Session>` so async
/// command handlers can clone the handle under the lock and await on it after
/// the lock is dropped — safe against a concurrent `psx_shutdown`.
#[derive(Default)]
pub struct PsxState(pub Mutex<Option<Arc<Session>>>);

// ---- filesystem setup -----------------------------------------------------

/// Copy MARIN's stored BIOS blob (`bios/psx`, validated by inspect_bios) into
/// `<data_root>/psx-system/scph5501.bin` — SwanStation only accepts a fixed set
/// of canonical filenames. Idempotent: nothing is written when the bytes already
/// match.
fn ensure_system_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let bios_src = blob_path(app, "bios", "psx")?;
    let bios_bytes = std::fs::read(&bios_src)
        .map_err(|e| format!("read stored BIOS ({}): {e}", bios_src.display()))?;
    if bios_bytes.is_empty() {
        return Err(
            "PSX BIOS не выбран. Откройте PS1-игру в MARIN — там появится диалог выбора BIOS.".into(),
        );
    }
    let sys_dir = data_root(app)?.join("psx-system");
    std::fs::create_dir_all(&sys_dir)
        .map_err(|e| format!("create {}: {e}", sys_dir.display()))?;
    let target = sys_dir.join("scph5501.bin");
    let need_write = match std::fs::read(&target) {
        Ok(existing) => existing != bios_bytes,
        Err(_) => true,
    };
    if need_write {
        std::fs::write(&target, &bios_bytes)
            .map_err(|e| format!("write {}: {e}", target.display()))?;
    }
    Ok(sys_dir)
}

fn ensure_save_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = data_root(app)?.join("psx-save");
    std::fs::create_dir_all(&d).map_err(|e| format!("create {}: {e}", d.display()))?;
    Ok(d)
}

/// Look next to MARIN.exe for the vendored core DLL. Two locations are checked
/// so a developer can drop the DLL either next to the exe (dev/adhoc) or into
/// a `resources/` subfolder (the `tauri.conf.json bundle.resources` layout).
/// Look next to MARIN.exe (and in `resources/`) for a named libretro core DLL.
/// Shared by the PSX path (`resolve_core_dll`) and the generic native launch
/// (`native_launch`). `name` must be a bare file name — the caller validates it.
fn resolve_named_core(name: &str) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let dir = exe.parent().ok_or_else(|| "exe has no parent".to_string())?;
    let candidates = [dir.join(name), dir.join("resources").join(name)];
    for c in &candidates {
        if c.is_file() {
            return Ok(c.clone());
        }
    }
    Err(format!(
        "Не найдено ядро {name}. Положите файл рядом с MARIN.exe ({}) или в {}.",
        candidates[0].display(),
        candidates[1].display()
    ))
}

fn resolve_core_dll() -> Result<PathBuf, String> {
    resolve_named_core(CORE_FILE).map_err(|e| {
        format!(
            "{e} Скачать: \
             https://buildbot.libretro.com/nightly/windows/x86_64/latest/swanstation_libretro.dll.zip"
        )
    })
}

// ---- Tauri commands -------------------------------------------------------

/// Launch a PS1 ROM through the native core. If another game is already
/// running it is torn down first (the caller — typically player.js — is the one
/// that decided to switch).
#[tauri::command]
pub async fn psx_launch(
    app: AppHandle,
    state: State<'_, PsxState>,
    rom: String,
) -> Result<(), String> {
    eprintln!("[psx] psx_launch called for {rom}");
    let rom_path = PathBuf::from(&rom);
    if !rom_path.is_file() {
        return Err(format!("ROM не найден: {rom}"));
    }
    let sys_dir = ensure_system_dir(&app)?;
    let save_dir = ensure_save_dir(&app)?;
    let dll = resolve_core_dll()?;

    // Tear down any previous session first — Session::start does not.
    let prev = state.0.lock().unwrap().take();
    eprintln!("[psx] psx_launch: prev_session={}", if prev.is_some() { "Some" } else { "None" });
    if let Some(s) = prev {
        s.stop_and_join();
        eprintln!("[psx] psx_launch: prev session joined");
    }

    eprintln!("[psx] psx_launch: Session::start");
    let session = Arc::new(Session::start(rom_path, sys_dir, save_dir, dll, None)?);
    // Await the game thread's init before publishing the session — that way
    // psx_get_core_options and friends see a populated store the moment
    // psx_launch resolves in JS.
    let ready = session.clone();
    eprintln!("[psx] psx_launch: awaiting wait_ready");
    ready.wait_ready().await?;
    eprintln!("[psx] psx_launch: ready OK, publishing session");
    *state.0.lock().unwrap() = Some(session);
    Ok(())
}

/// Launch a cartridge ROM through an arbitrary native libretro core (fceumm,
/// nestopia, snes9x, genesis_plus_gx, picodrive, …) — the generic sibling of
/// `psx_launch` without the PS1 BIOS/system plumbing. Reuses the same Session /
/// PsxState / frame-pull / input / save-state / pause path the PSX host already
/// exposes, so from JS everything after launch is identical (`psx_pull_frame`,
/// `psx_set_input`, `psx_get_state`, …). This is the single-player foundation
/// the native netplay path builds on.
#[tauri::command]
pub async fn native_launch(
    app: AppHandle,
    state: State<'_, PsxState>,
    core: String,
    rom: String,
    net_role: Option<String>,
    net_peer: Option<String>,
    net_port: Option<u16>,
    net_delay: Option<u32>,
) -> Result<(), String> {
    eprintln!("[native] native_launch core={core} rom={rom} role={net_role:?}");
    let rom_path = PathBuf::from(&rom);
    if !rom_path.is_file() {
        return Err(format!("ROM не найден: {rom}"));
    }
    // Only a bare DLL file name is accepted — no path separators — so this can't
    // be steered at an arbitrary library elsewhere on disk. The file itself is
    // still resolved next to MARIN.exe / resources by `resolve_named_core`.
    if core.contains('/') || core.contains('\\') || !core.to_ascii_lowercase().ends_with(".dll") {
        return Err(format!("Некорректное имя ядра: {core}"));
    }
    let dll = resolve_named_core(&core)?;

    // Build the optional netplay config from the command args. Absent role =
    // solo. Host binds `net_port`; client dials `net_peer` (a default port is
    // appended if the caller passed a bare IP).
    let netplay = match net_role.as_deref() {
        Some("host") => Some(netlock::NetplayCfg {
            host: true,
            peer: String::new(),
            port: net_port.unwrap_or(netlock::DEFAULT_PORT),
            delay: net_delay.unwrap_or(2).max(1),
        }),
        Some("client") => {
            let mut peer = net_peer.ok_or("net_peer обязателен для client")?;
            if !peer.contains(':') {
                peer = format!("{peer}:{}", net_port.unwrap_or(netlock::DEFAULT_PORT));
            }
            Some(netlock::NetplayCfg {
                host: false,
                peer,
                port: net_port.unwrap_or(netlock::DEFAULT_PORT),
                delay: net_delay.unwrap_or(2).max(1),
            })
        }
        Some(other) => return Err(format!("неизвестная роль сети: {other}")),
        None => None,
    };

    // Cartridge cores need no BIOS; hand them a generic system + save dir so the
    // libretro GET_SYSTEM_DIRECTORY / GET_SAVE_DIRECTORY callbacks resolve.
    let sys_dir = data_root(&app)?.join("system");
    std::fs::create_dir_all(&sys_dir).map_err(|e| format!("create {}: {e}", sys_dir.display()))?;
    let save_dir = data_root(&app)?.join("native-save");
    std::fs::create_dir_all(&save_dir)
        .map_err(|e| format!("create {}: {e}", save_dir.display()))?;

    // Tear down any previous session first — Session::start does not.
    let prev = state.0.lock().unwrap().take();
    if let Some(s) = prev {
        s.stop_and_join();
    }

    let session = Arc::new(Session::start(rom_path, sys_dir, save_dir, dll, netplay)?);
    let ready = session.clone();
    ready.wait_ready().await?;
    *state.0.lock().unwrap() = Some(session);
    Ok(())
}

#[tauri::command]
pub async fn psx_shutdown(state: State<'_, PsxState>) -> Result<(), String> {
    let prev = state.0.lock().unwrap().take();
    eprintln!("[psx] psx_shutdown: prev_session={}", if prev.is_some() { "Some" } else { "None" });
    if let Some(s) = prev {
        s.stop_and_join();
        eprintln!("[psx] psx_shutdown: joined");
    }
    Ok(())
}

/// True while a PS1 session is live — JS uses this after `psx_launch` returns
/// to know whether the temporary native window actually opened, and after
/// switching back to the library to know whether shutdown is needed.
#[tauri::command]
pub fn psx_running(state: State<'_, PsxState>) -> bool {
    state.0.lock().unwrap().is_some()
}

/// Returns the save-state as an `application/octet-stream` response body —
/// same raw-IPC trick as write_blob/read_blob, so a multi-MB PSX state doesn't
/// hit a JSON-array serialize + parse on the game thread.
#[tauri::command]
pub async fn psx_get_state(state: State<'_, PsxState>) -> Result<Response, String> {
    let s = get_session(&state)?;
    let bytes = s.get_state().await?;
    Ok(Response::new(bytes))
}

/// PS1 save-state LOADING — resume AND manual slot-load both come through here
/// (NES/Sega netplay don't).
///
/// This used to be refused in debug builds over a "SwanStation unserialize
/// crash". The crash was ours: SwanStation asks GET_SAVESTATE_CONTEXT (env 72)
/// from inside `retro_unserialize`, and env_cb took it for SET_MESSAGE_EXT and
/// read a stack int as a string pointer. It hit whenever the neighbouring stack
/// bytes weren't zero — always in debug, and in release too once the game had
/// run a few seconds. `examples/psx_repro.rs --state FILE` reproduces it.
#[tauri::command]
pub async fn psx_load_state(
    state: State<'_, PsxState>,
    request: Request<'_>,
) -> Result<(), String> {
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.to_vec(),
        InvokeBody::Json(_) => return Err("psx_load_state ожидает бинарные данные".into()),
    };
    let s = get_session(&state)?;
    s.load_state(bytes).await
}

/// Synchronized save-state load for a native netplay session. Unlike
/// `psx_load_state` (a lone local unserialize that would desync the peers), this
/// hands the bytes to the game thread's lockstep loop, which runs a host-
/// authoritative barrier so BOTH cores load the same state at a coordinated
/// frame and re-prime lockstep from it. Host-initiated only — a client call
/// resolves with an error the UI turns into "only the host can load". Bytes ride
/// as the raw IPC body, same as `psx_load_state`, so a multi-KB state never gets
/// Array.from()+JSON.stringify'd. Outside netplay it degrades to a local load.
#[tauri::command]
pub async fn native_net_load(
    state: State<'_, PsxState>,
    request: Request<'_>,
) -> Result<(), String> {
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.to_vec(),
        InvokeBody::Json(_) => return Err("native_net_load ожидает бинарные данные".into()),
    };
    let s = get_session(&state)?;
    s.net_load(bytes).await
}

/// JS payload for a cheat set. `code` may hold multi-line codes joined by '+'
/// exactly as MARIN's cheats.js normalizes them for the libretro API.
#[derive(serde::Deserialize)]
pub struct CheatIn {
    pub code: String,
    pub enabled: bool,
}

#[tauri::command]
pub async fn psx_set_cheats(
    state: State<'_, PsxState>,
    cheats: Vec<CheatIn>,
) -> Result<(), String> {
    let s = get_session(&state)?;
    let list = cheats
        .into_iter()
        .map(|c| CheatEntry {
            code: c.code,
            enabled: c.enabled,
        })
        .collect();
    s.set_cheats(list).await
}

#[tauri::command]
pub async fn psx_reset(state: State<'_, PsxState>) -> Result<(), String> {
    let s = get_session(&state)?;
    s.reset().await
}

/// JS pushes the full input snapshot each frame — one IPC, zero channels, all
/// stored into shared atomics that the C callbacks read without a lock. `masks`
/// carries one entry per controller port in port order; bit layout matches the
/// libretro JOYPAD ids (0=B, 1=Y, 2=Select, 3=Start, 4=Up, 5=Down, 6=Left,
/// 7=Right, 8=A, 9=X, 10=L, 11=R, 12=L2, 13=R2, 14=L3, 15=R3). Analog values
/// are i16 in [-32768, 32767] with 0 = centred and belong to port 0 alone; the
/// JS side does the deadzone (see startPsxInput).
#[tauri::command]
pub fn psx_set_input(
    state: State<'_, PsxState>,
    masks: Vec<u32>,
    lx: i16,
    ly: i16,
    rx: i16,
    ry: i16,
) {
    if let Some(s) = state.0.lock().unwrap().as_ref() {
        // A list, one entry per controller port, so two pads cost the same one
        // round-trip per frame that one pad did. Extra entries past what the
        // host serves are dropped by set_input rather than being an error —
        // the JS side should not have to know how many ports Rust compiled in.
        s.set_input(&masks);
        s.set_analog(lx, ly, rx, ry);
    }
}

/// Freeze/unfreeze the core between frames. Called by `__marinMenuPause` for
/// PSX games so opening the save/cheat panel stalls the game the same way it
/// does under EJS. Idempotent — a redundant true/false is cheap.
#[tauri::command]
pub fn psx_pause(state: State<'_, PsxState>, paused: bool) {
    if let Some(s) = state.0.lock().unwrap().as_ref() {
        s.set_paused(paused);
    }
}

/// Snapshot the current frame for the JS side to blit into #psxCanvas. Header
/// layout (little-endian, so DataView(buf).getUint32(0, true) reads it back
/// straight): [width: u16, height: u16, revision: u64, then width*height*4
/// bytes of RGBA]. JS caches `revision` and skips putImageData when it hasn't
/// changed since the last rAF — cheap early-out for the common 60 Hz-in /
/// 60 Hz-out case.
#[tauri::command]
pub fn psx_pull_frame() -> Response {
    let (w, h, rev, rgba) = session::snapshot_frame();
    let mut out = Vec::with_capacity(12 + rgba.len());
    out.extend_from_slice(&(w as u16).to_le_bytes());
    out.extend_from_slice(&(h as u16).to_le_bytes());
    out.extend_from_slice(&rev.to_le_bytes());
    out.extend_from_slice(&rgba);
    Response::new(out)
}

/// List every option the currently-loaded core exposed through
/// SET_CORE_OPTIONS_V2, with its human label, allowed choices, default, and
/// current values. Empty when no PSX game is running (the option table lives
/// as long as the core does).
#[tauri::command]
pub fn psx_get_core_options() -> Vec<session::CoreOptionOut> {
    session::list_core_options()
}

/// Change one core option. Value must be one of the allowed choices from
/// `psx_get_core_options`; otherwise returns an error and no change is made.
/// Marks the store dirty so the core re-queries every option on its next
/// GET_VARIABLE_UPDATE cycle (typically the next retro_run).
#[tauri::command]
pub fn psx_set_core_option(key: String, value: String) -> Result<(), String> {
    session::set_core_option(&key, &value)
}

/// Stage the options a launch should start with. Call BEFORE `psx_launch`:
/// these are folded in the moment the core registers its option table, so they
/// are already in place for the values SwanStation only reads once at init
/// (renderer, PGXP, RAM size). Replaces the previous staged set; an empty map
/// clears it, which is how "reset to core defaults" is expressed.
///
/// Never fails: keys the core doesn't offer, or values outside its choices, are
/// logged and skipped — a core update must not be able to block a launch.
#[tauri::command]
pub fn psx_stage_core_options(values: std::collections::HashMap<String, String>) {
    session::stage_core_options(values);
}

/// Is the picture really being drawn by the GPU right now?
///
/// The renderer option says what was ASKED for; this says what happened. A
/// machine whose GL driver refuses the context keeps the software rasteriser
/// without failing the launch (see init_hw_render), and the picture panel needs
/// to know so it can say the resolution / PGXP rows are inert instead of
/// pretending they apply.
#[tauri::command]
pub fn psx_hw_active() -> bool {
    session::hw_render_active()
}

/// Tell the backend how large the picture is actually displayed, in device
/// pixels. Only the hardware-rendered path uses it: the core may be drawing at
/// 4x internal resolution, and reading all of that back only to have the canvas
/// shrink it wastes both GPU bandwidth and IPC. Scaling down on the GPU first
/// is also free antialiasing — the same trade RetroArch calls downsampling.
///
/// Called by JS whenever the canvas is resized; harmless with no session.
#[tauri::command]
pub fn psx_set_output_size(width: u32, height: u32) {
    session::set_output_size(width, height);
}

/// Drain any OSD messages the core has pushed since the last call. JS toasts
/// each entry — same channel MARIN uses for its own status text. Empty when
/// no session is running or the core has been quiet.
#[tauri::command]
pub fn psx_pull_osd() -> Vec<String> {
    session::drain_osd()
}

/// Latest rumble state the core requested via retro_rumble_interface as
/// (strong, weak) in [0..1]. Both are 0 when the core hasn't asked for any
/// vibration (or the session isn't running). JS polls on a timer and drives
/// `vibrationActuator.playEffect('dual-rumble', …)` from the returned
/// magnitudes — the poll is what turns a level into a series of preemptive
/// effects, so no explicit stop-motor call is needed.
/// Read a handful of console RAM addresses in one round-trip.
///
/// For rumble driven by what the GAME knows rather than by what it sounds like:
/// a health counter dropping is an unambiguous "you were hit", with none of the
/// audio detector's problems — music cannot mask it, and it is visible the frame
/// it happens instead of after an FFT window plus a confirmation delay.
///
/// Returns one entry per requested address: the byte, or -1 where the address is
/// past the end of RAM (or the core exposes none). A caller watching for a drop
/// must treat -1 as "no reading", not as a value.
#[tauri::command]
pub fn native_read_ram(addrs: Vec<u32>) -> Vec<i32> {
    addrs
        .iter()
        .map(|&a| session::read_ram(a as usize).map(|b| b as i32).unwrap_or(-1))
        .collect()
}

/// How much console RAM the running core exposes — 0 when it exposes none, which
/// is what the JS side checks before offering memory-driven rumble at all.
#[tauri::command]
pub fn native_ram_size() -> usize {
    session::ram_size()
}

/// One frame of spectrum for the audio-driven rumble detector, byte-scaled
/// exactly like `AnalyserNode.getByteFrequencyData` (see psx/spectrum.rs).
///
/// The native host plays through cpal, so nothing it makes ever touches an
/// AudioContext and the browser-side tap is blind to it. Rather than a second
/// detector, JS gets the same bytes it would have read from an analyser and
/// keeps every gate, threshold and per-game preset it already has.
#[tauri::command]
pub fn psx_pull_spectrum() -> Response {
    Response::new(session_spectrum())
}

fn session_spectrum() -> Vec<u8> {
    spectrum::snapshot()
}

#[tauri::command]
pub fn psx_pull_rumble() -> (f32, f32) {
    session::pull_rumble()
}

/// Current disc-tray state — number of discs, which one is inserted, whether
/// the tray is currently open, and a human label per disc for the UI. Empty
/// / error when the core hasn't exposed the disc-control interface (single-
/// disc ROMs, cores without multi-disc support).
#[tauri::command]
pub async fn psx_disc_status(
    state: State<'_, PsxState>,
) -> Result<session::DiscStatusOut, String> {
    let s = get_session(&state)?;
    s.disc_status().await
}

/// Simulate real-hardware disc swap: open the tray, replace the disc with the
/// one at `index`, close the tray. Games that watch for the close-tray
/// transition (basically every multi-disc PS1 title) then pick up the new
/// disc. Values of `index` must be < `count` from `psx_disc_status`.
#[tauri::command]
pub async fn psx_disc_swap(
    state: State<'_, PsxState>,
    index: u32,
) -> Result<(), String> {
    let s = get_session(&state)?;
    s.disc_swap(index).await
}

/// Clone the current Session's Arc under the lock so the await happens without
/// holding the Mutex guard — the guard isn't Send and would otherwise get
/// dragged across an await point (E0277). If shutdown races with a save-state
/// request, the Session survives via the extra Arc until the await returns.
fn get_session(state: &State<'_, PsxState>) -> Result<Arc<Session>, String> {
    state
        .0
        .lock()
        .unwrap()
        .as_ref()
        .cloned()
        .ok_or_else(|| "PSX-игра не запущена".into())
}
