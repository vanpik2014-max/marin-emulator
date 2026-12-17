// One PS1 session: a dedicated thread owning the loaded libretro core, feeding
// audio to cpal, presenting the framebuffer in a temporary minifb window, and
// servicing IPC commands (save-state, cheats, input) between frames.
//
// Everything the core touches must run on the game thread — libretro is single-
// threaded by contract. Tauri command handlers send `Cmd` through the channel;
// the thread services them once per frame and returns results over oneshot
// senders. Input is the exception: the JS side writes a bit-mask straight into
// an atomic that the input_state_cb reads without a lock.
//
// The minifb window is transitional. Once the render moves into MARIN's
// #stage canvas (milestone 4 in the PSX plan), this file loses the minifb
// dependency and the audio + input threads stay.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use libloading::Library;
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_uint, c_void};
use std::path::PathBuf;
use std::sync::atomic::{
    AtomicBool, AtomicI16, AtomicPtr, AtomicU16, AtomicU32, AtomicU64, AtomicUsize, Ordering,
};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

use crate::psx::glhost;
use crate::psx::libretro::*;
use crate::psx::netlock::{Incoming, NetplayCfg, Transport};

// ---- globals reached by the C callbacks -----------------------------------

/// Canvas-ready RGBA byte layout (imageData.data.set()-compatible), so the JS
/// side blits with a single putImageData and no per-pixel work. `revision`
/// increments on each `video_refresh_cb`, letting the JS frame loop skip a
/// redraw when the core produced no new frame.
pub struct FrameBuf {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

static FRAME: OnceLock<Mutex<FrameBuf>> = OnceLock::new();
static FRAME_REV: OnceLock<AtomicU64> = OnceLock::new();
static AUDIO_QUEUE: OnceLock<Arc<Mutex<VecDeque<i16>>>> = OnceLock::new();
// How many controller ports the native host serves. Two, because that is what
// an unmodified NES or Mega Drive has sockets for; four-player adapters (Four
// Score, Team Player) are a separate device the cores must be told about, not
// just more masks. Widening this is an array size and a loop bound — but the
// wire format already carries a list, so JS does not change with it.
pub const MAX_PORTS: usize = 2;
// What JS sends via `psx_set_input` — one mask per port, bit i corresponding to
// libretro JOYPAD id i (0=B, 1=Y, 2=Select, 3=Start, 4-7=D-pad, 8=A, 9=X, 10=L,
// 11=R, 12=L2, 13=R2). input_state_cb reads them directly; there is no separate
// "final" mask now that the native minifb window (and its keyboard fallback) is
// gone. Port 0 is also what the netplay lockstep samples as the LOCAL player, so
// it has to keep meaning "this machine's player 1" whatever else is plugged in.
static IPC_INPUT: OnceLock<Arc<[AtomicU32; MAX_PORTS]>> = OnceLock::new();
// DualShock analog stick values, i16 in [-32768, 32767], updated alongside the
// digital mask in the same `psx_set_input` IPC — one round-trip per frame.
static ANALOG_LX: OnceLock<AtomicI16> = OnceLock::new();
static ANALOG_LY: OnceLock<AtomicI16> = OnceLock::new();
static ANALOG_RX: OnceLock<AtomicI16> = OnceLock::new();
static ANALOG_RY: OnceLock<AtomicI16> = OnceLock::new();
// ---- netplay (native lockstep) --------------------------------------------
// While NETPLAY is set, input_state_cb serves BOTH controller ports from these
// two masks (port 0 = P1, port 1 = P2) instead of the single local IPC_INPUT
// mask. The lockstep loop on the game thread fills them each frame from the
// local live input plus the peer's input received over the wire. Plain atomics
// (const-constructible); reset in reset_between_sessions.
static NET_P1: AtomicU32 = AtomicU32::new(0);
static NET_P2: AtomicU32 = AtomicU32::new(0);
static NETPLAY: AtomicBool = AtomicBool::new(false);

// ---- console RAM ----------------------------------------------------------
// `retro_get_memory_data` hands back a pointer INTO the core's live memory, not
// a copy, so it is only valid between load_game and unload_game. Cached here
// once after load and cleared before unload — a stale pointer read after the
// core is gone is a use-after-free, and the window is exactly that pair.
//
// Reads happen off the game thread, which races retro_run by construction. That
// is deliberate and safe for what this feeds: a single byte cannot tear, so the
// worst case is seeing a value one frame early or late. The consumer is a
// change detector watching for a health bar to drop — it does not care which
// side of a frame boundary it learned that on, and taking a lock per read would
// put a UI poll in the way of the emulator's frame deadline.
static MEM_PTR: AtomicPtr<u8> = AtomicPtr::new(std::ptr::null_mut());
static MEM_LEN: AtomicUsize = AtomicUsize::new(0);

/// Read one byte of console RAM, or `None` when there is no RAM mapped or the
/// address is past its end.
pub fn read_ram(addr: usize) -> Option<u8> {
    let ptr = MEM_PTR.load(Ordering::Acquire);
    if ptr.is_null() || addr >= MEM_LEN.load(Ordering::Acquire) {
        return None;
    }
    // SAFETY: `ptr` is non-null and `addr` is in bounds per the check above, and
    // the pointer is only ever non-null between load_game and unload_game (both
    // on the game thread, with Release stores pairing the Acquire loads here).
    Some(unsafe { *ptr.add(addr) })
}

/// How much console RAM the loaded core exposes, 0 if none.
pub fn ram_size() -> usize {
    if MEM_PTR.load(Ordering::Acquire).is_null() { 0 } else { MEM_LEN.load(Ordering::Acquire) }
}
// Menu-driven pause. Set by `psx_pause`; the game thread checks it once per
// frame and skips retro_run while set, keeping the AV pace but stalling the
// core. Audio drains to silence via the existing underrun path.
static PAUSED: OnceLock<AtomicBool> = OnceLock::new();
// libretro hands us these as `const char*` in env_cb and holds on to them for
// the rest of the session; the pinned CString lives for the whole process.
static SYSTEM_DIR: OnceLock<CString> = OnceLock::new();
static SAVE_DIR: OnceLock<CString> = OnceLock::new();
// Pixel format last accepted by env_cb. Cores may re-request between games (a
// state load can flip 0RGB1555 ↔ RGB565), so this is Mutex-guarded, not
// OnceLock.
static PIXEL_FORMAT: OnceLock<Mutex<c_uint>> = OnceLock::new();

// OSD messages the core has surfaced through SET_MESSAGE / SET_MESSAGE_EXT.
// JS drains this queue every rAF and toasts each entry. Capped so a chatty
// core can't grow it unboundedly; oldest wins on overflow.
static OSD: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();
const OSD_CAP: usize = 32;

// Latest motor state the core asked for via retro_rumble_interface. We only
// track port 0 — MARIN is single-player. JS polls these values on a timer and
// hands them to the Web Gamepad `dual-rumble` actuator; the poll pattern
// mirrors psx_pull_osd rather than event-emitting since the values change
// often and the tokio round-trip is cheaper than an event per motor tick.
static RUMBLE_STRONG: OnceLock<AtomicU16> = OnceLock::new();
static RUMBLE_WEAK: OnceLock<AtomicU16> = OnceLock::new();

// ---- disc control (multi-disc PS1 games) ---------------------------------

/// Copy of the fn-pointer set the core handed us in SET_DISK_CONTROL_INTERFACE
/// or its EXT variant. `Copy` so we can pull the whole record out of the
/// Mutex on the game thread and drop the guard before we start calling the
/// pointers — the callbacks re-enter the core, and holding a lock across that
/// would deadlock any concurrent env_cb (e.g. GET_VARIABLE from inside the
/// disc swap).
#[derive(Copy, Clone, Default)]
struct DiscControl {
    set_eject_state: Option<retro_set_eject_state_fn>,
    get_eject_state: Option<retro_get_eject_state_fn>,
    get_image_index: Option<retro_get_image_index_fn>,
    set_image_index: Option<retro_set_image_index_fn>,
    get_num_images: Option<retro_get_num_images_fn>,
    // Ext-only.
    get_image_path: Option<retro_get_image_path_fn>,
    get_image_label: Option<retro_get_image_label_fn>,
}
static DISC: OnceLock<Mutex<Option<DiscControl>>> = OnceLock::new();

// ---- controller info (SET_CONTROLLER_INFO) -------------------------------
// The core lists every device it supports per port, with its subclass id.
// We remember the list so `pick_port_device` can find SwanStation's actual
// DualShock subclass (a `SUBCLASS(ANALOG, N)` value, not plain 5) — plain
// `RETRO_DEVICE_ANALOG` fails to activate DualShock; using the subclass id
// the core declared here is what unlocks the analog sticks.
static CONTROLLER_INFO: OnceLock<Mutex<HashMap<u32, Vec<(String, u32)>>>> = OnceLock::new();

// ---- core options store --------------------------------------------------

/// A single tunable the loaded core exposed via `SET_CORE_OPTIONS_V2`.
pub struct OptionEntry {
    pub desc: String,
    pub info: String,
    /// (raw value, human label) — the label the core supplies; falls back to
    /// the raw value when no label was given.
    pub choices: Vec<(String, String)>,
    /// Indices into the arena — never invalidated (the arena only grows).
    pub default_idx: usize,
    pub current_idx: usize,
    pub category: Option<String>,
}

/// One PSX-wide store of every option the currently-loaded core sent us.
///
/// `arena` holds every `CString` we ever handed to the core through
/// `env_cb(GET_VARIABLE)`. We NEVER remove from it — libretro contract allows
/// the core to hold the returned ptr until the next `env` call, and there's no
/// tidy sync point, so it is simpler to keep the memory alive for the whole
/// session than to reason about the (small) race with `set_option`. Each
/// `set_option` push adds ~10 bytes; a whole PSX game session sees < 200
/// changes even for a tinker.
pub struct OptionsStore {
    pub arena: Vec<CString>,
    pub entries: HashMap<String, OptionEntry>,
    /// Reported through `GET_VARIABLE_UPDATE` and cleared on read. Cores that
    /// honour the libretro contract poll this once per retro_run and re-query
    /// every option whenever it flips.
    pub dirty: bool,
    /// Keys already written to the log on their first `GET_VARIABLE`. The core
    /// re-reads some options every frame, so without this the diagnostic line
    /// below would flood marin.log; we only want to SEE that the core pulled a
    /// value and WHICH value it got, once per launch. Cleared on each ingest.
    pub logged_reads: std::collections::HashSet<String>,
}

/// The picture-relevant options worth tracing to marin.log — the exact set a
/// "textures went missing on the hardware renderer" report needs: what renderer
/// and scale the core actually latched, and whether the software-readback
/// workaround was in force. Kept small so the log stays readable.
const TRACED_GPU_KEYS: &[&str] = &[
    "swanstation_GPU_Renderer",
    "swanstation_GPU_ResolutionScale",
    "swanstation_GPU_MSAA",
    "swanstation_GPU_TextureFilter",
    "swanstation_GPU_PGXPEnable",
    "swanstation_GPU_TrueColor",
    "swanstation_GPU_UseSoftwareRendererForReadbacks",
    "swanstation_GPU_DisableInterlacing",
    "swanstation_Display_CropMode",
];

/// One line summarising what the core will actually read for the picture keys —
/// logged right after ingest+staging, so the log shows the effective setup a
/// launch starts with, not just the count of staged overrides.
fn log_picture_setup(store: &OptionsStore) {
    let val = |k: &str| -> String {
        store
            .entries
            .get(k)
            .map(|e| store.arena[e.current_idx].to_string_lossy().into_owned())
            .unwrap_or_else(|| "—".into())
    };
    eprintln!(
        "[psx opts] картинка: renderer={} res={} msaa={} texfilter={} pgxp={} \
         truecolor={} sw_readbacks={} interlace_off={} crop={}",
        val("swanstation_GPU_Renderer"),
        val("swanstation_GPU_ResolutionScale"),
        val("swanstation_GPU_MSAA"),
        val("swanstation_GPU_TextureFilter"),
        val("swanstation_GPU_PGXPEnable"),
        val("swanstation_GPU_TrueColor"),
        val("swanstation_GPU_UseSoftwareRendererForReadbacks"),
        val("swanstation_GPU_DisableInterlacing"),
        val("swanstation_Display_CropMode"),
    );
}

static OPTIONS: OnceLock<Mutex<OptionsStore>> = OnceLock::new();

/// Values MARIN wants in place the FIRST time the core reads its options.
///
/// `set_core_option` is only usable once the option table exists, i.e. after
/// `retro_load_game` — too late for everything SwanStation latches at init
/// (renderer, PGXP, 8MB RAM…), which would then need a restart to take effect.
/// So JS stages its saved values before `psx_launch`, and they are folded in
/// the moment the core registers its table, before it ever calls GET_VARIABLE.
///
/// Kept across sessions on purpose: launching a second game re-runs the ingest
/// and picks the same overrides up again. Unknown keys and values the core
/// doesn't offer are dropped with a log line rather than failing the launch —
/// a core update that renames an option must not make a game unstartable.
static STAGED: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();

/// Replace the staged set (empty map clears it). Safe to call with no session.
pub fn stage_core_options(values: HashMap<String, String>) {
    let m = STAGED.get_or_init(|| Mutex::new(HashMap::new()));
    *m.lock().unwrap() = values;
}

/// Does the player want the GPU renderer for this launch?
///
/// The answer has to be available before the core has asked anything, because
/// SET_HW_RENDER arrives while the core is still loading the game — so it is
/// read from the staged options rather than from the live option table. No
/// staged renderer means software, i.e. exactly MARIN's behaviour before the
/// hardware path existed.
/// The option's VALUES are backend names ("OpenGL", "Vulkan", "D3D11", "Auto",
/// "Software") — only their labels read "Hardware (…)", so the test is against
/// Software rather than for a prefix. Anything else means the player asked for
/// a GPU backend; whether we can actually host the one the core then requests
/// is decided in the SET_HW_RENDER handler, which falls back to software on its
/// own if not.
fn wants_hw_render() -> bool {
    let Some(m) = STAGED.get() else { return false };
    m.lock()
        .unwrap()
        .get("swanstation_GPU_Renderer")
        .map(|v| !v.is_empty() && !v.eq_ignore_ascii_case("Software"))
        .unwrap_or(false)
}

// The GL context and the callback the core handed us both belong to the game
// thread: a GL context is thread-affine, and every libretro callback that
// touches them (environment, video_refresh, and retro_run itself) runs there.
// Thread-locals say that in the type system instead of in a comment, and drop
// the context when the thread ends.
thread_local! {
    static GL_HOST: RefCell<Option<glhost::GlHost>> = const { RefCell::new(None) };
    static HW_RENDER: RefCell<Option<HwRender>> = const { RefCell::new(None) };
}

// Running totals behind the readback log line in video_refresh_cb.
static READBACK_NS: AtomicU64 = AtomicU64::new(0);
static READBACK_FRAMES: AtomicU64 = AtomicU64::new(0);

/// Is the GPU renderer REALLY running right now?
///
/// Asking for it is not the same as getting it: the request lives in the staged
/// options, but the context is only created on the game thread once the core has
/// loaded, and a machine whose GL driver won't give us one silently keeps the
/// software rasteriser (init_hw_render). That fallback is the whole reason the
/// hardware path can be the default — and the reason the UI has to be able to
/// tell the two apart, or a panel full of "hardware only" settings would look
/// live while doing nothing.
///
/// Written on the game thread, read from Tauri command threads.
static HW_ACTIVE: AtomicBool = AtomicBool::new(false);

/// True while the core is drawing through our GL context. False when it never
/// asked, when we declined, when the context failed to come up, and after the
/// session ends.
pub fn hw_render_active() -> bool {
    HW_ACTIVE.load(Ordering::Relaxed)
}

/// How big the picture is actually shown, in device pixels, packed as
/// `w << 32 | h`. JS owns this number — it is the one side that knows the size
/// of the canvas — and pushes it on every resize. Zero means "not told yet",
/// which reads back at full size, i.e. the behaviour before this existed.
///
/// An atomic rather than a lock: it is written from a Tauri command thread and
/// read on the game thread once per frame, and a torn read is impossible when
/// both halves live in one u64.
static OUTPUT_CAP: AtomicU64 = AtomicU64::new(0);

pub fn set_output_size(width: u32, height: u32) {
    OUTPUT_CAP.store(((width as u64) << 32) | height as u64, Ordering::Relaxed);
}

fn output_cap() -> (i32, i32) {
    let v = OUTPUT_CAP.load(Ordering::Relaxed);
    ((v >> 32) as i32, (v & 0xFFFF_FFFF) as i32)
}

/// The parts of the core's `retro_hw_render_callback` the frontend has to keep.
#[derive(Clone, Copy)]
struct HwRender {
    context_reset: Option<RetroHwContextResetFn>,
    context_destroy: Option<RetroHwContextResetFn>,
    bottom_left_origin: bool,
}

/// Handed to the core as `get_current_framebuffer`: which FBO to draw into.
/// Returning 0 would mean the window's back buffer, which is not what we want —
/// the picture has to end up somewhere we can read back.
unsafe extern "C" fn hw_get_framebuffer() -> usize {
    GL_HOST.with(|h| h.borrow().as_ref().map(|g| g.framebuffer()).unwrap_or(0))
}

/// Handed to the core as `get_proc_address`: how it resolves GL entry points.
unsafe extern "C" fn hw_get_proc_address(sym: *const c_char) -> Option<RetroProcAddressFn> {
    if sym.is_null() {
        return None;
    }
    let name = CStr::from_ptr(sym);
    GL_HOST.with(|h| {
        h.borrow()
            .as_ref()
            .and_then(|g| g.proc_address(name))
            .map(|p| std::mem::transmute::<*const c_void, RetroProcAddressFn>(p))
    })
}

/// Bring up the GL context and tell the core it may use it. Called once, right
/// after `retro_load_game` returns — the core has set its callback by then, and
/// nothing may call `retro_run` until `context_reset` has run.
///
/// A failure here is not fatal: the core keeps its software renderer, the
/// picture still appears, and the log says why. That matters because this path
/// depends on the machine's GL driver, which we cannot test for in advance.
unsafe fn init_hw_render(max_width: u32, max_height: u32) {
    HW_ACTIVE.store(false, Ordering::Relaxed);
    let Some(cb) = HW_RENDER.with(|h| *h.borrow()) else {
        return;
    };
    // The core renders at up to the resolution scale it was configured with;
    // max_width/max_height from retro_get_system_av_info already account for it.
    let w = max_width.max(640) as i32;
    let h = max_height.max(480) as i32;
    match glhost::GlHost::create(w, h) {
        Ok(host) => {
            GL_HOST.with(|slot| *slot.borrow_mut() = Some(host));
            if let Some(reset) = cb.context_reset {
                reset();
            }
            HW_ACTIVE.store(true, Ordering::Relaxed);
            eprintln!("[psx gl] аппаратный рендерер включён");
        }
        Err(e) => {
            eprintln!("[psx gl] не удалось поднять контекст ({e}); остаёмся на программном рендерере");
            HW_RENDER.with(|slot| *slot.borrow_mut() = None);
        }
    }
}

/// Make sure the target the core draws into holds at least `width`×`height`.
///
/// The core picks that size from its internal resolution scale, and the picture
/// panel changes that scale on the RUNNING core — «Чёткость картинки» is not one
/// of the restart-only rows. SwanStation then rebuilds its own render targets and
/// starts drawing bigger, still into our framebuffer; one still sized for the old
/// scale simply clips the frame to its corner. That is what "поднял чёткость и
/// картинка уехала за край" was: at 1× the target is 1024×512, and a 4× frame is
/// 2048×960, so three quarters of it fell outside.
///
/// Returns true when the target actually changed — the frame currently in it was
/// drawn clipped and is not worth publishing. A failure to grow returns false so
/// the caller carries on with the clamped picture instead of freezing on the last
/// good frame.
unsafe fn grow_hw_target(width: i32, height: i32) -> bool {
    GL_HOST.with(|h| {
        let mut host = h.borrow_mut();
        let Some(host) = host.as_mut() else { return false };
        let (tw, th) = host.target_size();
        if width <= tw && height <= th {
            return false;
        }
        match host.ensure_size(width, height) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[psx gl] цель рендера не выросла до {width}×{height}: {e}");
                false
            }
        }
    })
}

/// Tear the context down in the right order: the core frees its GL objects in
/// `context_destroy`, and only then may the context itself go.
unsafe fn shutdown_hw_render() {
    HW_ACTIVE.store(false, Ordering::Relaxed);
    if let Some(cb) = HW_RENDER.with(|h| *h.borrow()) {
        if let Some(destroy) = cb.context_destroy {
            destroy();
        }
    }
    GL_HOST.with(|slot| *slot.borrow_mut() = None);
    HW_RENDER.with(|slot| *slot.borrow_mut() = None);
}

/// Fold the staged values into a freshly-ingested table. Caller holds the lock.
fn apply_staged(store: &mut OptionsStore) {
    let Some(staged) = STAGED.get() else {
        return;
    };
    let staged = staged.lock().unwrap();
    let mut applied = 0usize;
    for (key, value) in staged.iter() {
        let Some(entry) = store.entries.get(key) else {
            eprintln!("[psx opts] staged key not offered by core, ignored: {key}");
            continue;
        };
        if !entry.choices.is_empty() && !entry.choices.iter().any(|(v, _)| v == value) {
            eprintln!("[psx opts] staged value {value:?} not valid for {key}, ignored");
            continue;
        }
        let Ok(cs) = CString::new(value.as_bytes()) else {
            continue;
        };
        store.arena.push(cs);
        let idx = store.arena.len() - 1;
        if let Some(e) = store.entries.get_mut(key) {
            e.current_idx = idx;
        }
        // Per-key, not just a count: the whole point when a resolution or
        // renderer override "doesn't take" is seeing which keys carried which
        // value INTO the core — the count alone hid exactly that.
        eprintln!("[psx opts]   staged {key} = {value}");
        applied += 1;
    }
    if applied > 0 {
        eprintln!("[psx opts] applied {applied} staged option(s) before core init");
    }
}

fn init_globals(system_dir: &std::path::Path, save_dir: &std::path::Path) -> Result<(), String> {
    FRAME.get_or_init(|| {
        Mutex::new(FrameBuf {
            rgba: vec![0; 320 * 240 * 4],
            width: 320,
            height: 240,
        })
    });
    FRAME_REV.get_or_init(|| AtomicU64::new(0));
    AUDIO_QUEUE.get_or_init(|| Arc::new(Mutex::new(VecDeque::with_capacity(44_100))));
    IPC_INPUT.get_or_init(|| Arc::new([const { AtomicU32::new(0) }; MAX_PORTS]));
    ANALOG_LX.get_or_init(|| AtomicI16::new(0));
    ANALOG_LY.get_or_init(|| AtomicI16::new(0));
    ANALOG_RX.get_or_init(|| AtomicI16::new(0));
    ANALOG_RY.get_or_init(|| AtomicI16::new(0));
    PAUSED.get_or_init(|| AtomicBool::new(false));
    PIXEL_FORMAT.get_or_init(|| Mutex::new(RETRO_PIXEL_FORMAT_XRGB8888));
    OPTIONS.get_or_init(|| {
        Mutex::new(OptionsStore {
            arena: Vec::new(),
            entries: HashMap::new(),
            dirty: false,
            logged_reads: std::collections::HashSet::new(),
        })
    });
    OSD.get_or_init(|| Mutex::new(VecDeque::with_capacity(OSD_CAP)));
    RUMBLE_STRONG.get_or_init(|| AtomicU16::new(0));
    RUMBLE_WEAK.get_or_init(|| AtomicU16::new(0));
    DISC.get_or_init(|| Mutex::new(None));
    CONTROLLER_INFO.get_or_init(|| Mutex::new(HashMap::new()));

    if SYSTEM_DIR.get().is_none() {
        let s = CString::new(system_dir.to_string_lossy().as_bytes())
            .map_err(|e| format!("SYSTEM_DIR CString: {e}"))?;
        let _ = SYSTEM_DIR.set(s);
    }
    if SAVE_DIR.get().is_none() {
        let s = CString::new(save_dir.to_string_lossy().as_bytes())
            .map_err(|e| format!("SAVE_DIR CString: {e}"))?;
        let _ = SAVE_DIR.set(s);
    }
    Ok(())
}

fn reset_between_sessions() {
    if let Some(m) = FRAME.get() {
        let mut b = m.lock().unwrap();
        b.rgba.fill(0);
        b.width = 320;
        b.height = 240;
    }
    if let Some(r) = FRAME_REV.get() {
        r.store(0, Ordering::Relaxed);
    }
    if let Some(q) = AUDIO_QUEUE.get() {
        lock_audio(q).clear();
    }
    crate::psx::spectrum::clear();
    if let Some(m) = IPC_INPUT.get() {
        for port in m.iter() {
            port.store(0, Ordering::Relaxed);
        }
    }
    for a in [ANALOG_LX.get(), ANALOG_LY.get(), ANALOG_RX.get(), ANALOG_RY.get()]
        .into_iter()
        .flatten()
    {
        a.store(0, Ordering::Relaxed);
    }
    if let Some(p) = PAUSED.get() {
        p.store(false, Ordering::Relaxed);
    }
    NET_P1.store(0, Ordering::Relaxed);
    NET_P2.store(0, Ordering::Relaxed);
    NETPLAY.store(false, Ordering::Relaxed);
    if let Some(m) = PIXEL_FORMAT.get() {
        *m.lock().unwrap() = RETRO_PIXEL_FORMAT_XRGB8888;
    }
    if let Some(m) = OPTIONS.get() {
        let mut s = m.lock().unwrap();
        s.arena.clear();
        s.entries.clear();
        s.dirty = false;
    }
    if let Some(m) = OSD.get() {
        m.lock().unwrap().clear();
    }
    // A previous game may have left a motor spinning right before it exited;
    // zero here so the first frame of the next game doesn't inherit a buzz
    // that no one asked for.
    if let Some(a) = RUMBLE_STRONG.get() {
        a.store(0, Ordering::Relaxed);
    }
    if let Some(a) = RUMBLE_WEAK.get() {
        a.store(0, Ordering::Relaxed);
    }
    if let Some(m) = DISC.get() {
        *m.lock().unwrap() = None;
    }
    if let Some(m) = CONTROLLER_INFO.get() {
        m.lock().unwrap().clear();
    }
}

// ---- disc-control ingest + public API ------------------------------------

unsafe fn ingest_disc_control_v1(data: *const c_void) {
    if data.is_null() {
        return;
    }
    let cb = &*(data as *const retro_disk_control_callback);
    let dc = DiscControl {
        set_eject_state: cb.set_eject_state,
        get_eject_state: cb.get_eject_state,
        get_image_index: cb.get_image_index,
        set_image_index: cb.set_image_index,
        get_num_images: cb.get_num_images,
        get_image_path: None,
        get_image_label: None,
    };
    if let Some(m) = DISC.get() {
        *m.lock().unwrap() = Some(dc);
    }
    eprintln!("[psx] disc-control interface (v1) received");
}

unsafe fn ingest_disc_control_ext(data: *const c_void) {
    if data.is_null() {
        return;
    }
    let cb = &*(data as *const retro_disk_control_ext_callback);
    let dc = DiscControl {
        set_eject_state: cb.set_eject_state,
        get_eject_state: cb.get_eject_state,
        get_image_index: cb.get_image_index,
        set_image_index: cb.set_image_index,
        get_num_images: cb.get_num_images,
        get_image_path: cb.get_image_path,
        get_image_label: cb.get_image_label,
    };
    if let Some(m) = DISC.get() {
        *m.lock().unwrap() = Some(dc);
    }
    eprintln!("[psx] disc-control interface (ext) received");
}

#[derive(serde::Serialize, Default, Clone)]
pub struct DiscStatusOut {
    pub count: u32,
    pub current: u32,
    pub ejected: bool,
    /// Human-friendly per-disc label. Uses `get_image_label` when the ext
    /// interface is available, otherwise the basename from `get_image_path`,
    /// otherwise a plain "Диск N".
    pub labels: Vec<String>,
}

/// Snapshot the current disc-tray state. Must be called ON the game thread
/// (the core's callbacks aren't reentrant), so this is only exposed through
/// the `Cmd::DiscStatus` channel — see `Session::disc_status`.
unsafe fn read_disc_status(cb: DiscControl) -> DiscStatusOut {
    let count = cb.get_num_images.map(|f| f()).unwrap_or(0);
    let current = cb.get_image_index.map(|f| f()).unwrap_or(0);
    let ejected = cb.get_eject_state.map(|f| f()).unwrap_or(false);
    let mut labels = Vec::with_capacity(count as usize);
    for i in 0..count {
        // Prefer the label from the ext interface; fall back to the path's
        // last path component; last resort is a plain index.
        let mut got = false;
        if let Some(get_label) = cb.get_image_label {
            let mut buf = vec![0u8; 512];
            if get_label(i, buf.as_mut_ptr() as *mut c_char, buf.len()) {
                if let Ok(s) = CStr::from_ptr(buf.as_ptr() as *const c_char).to_str() {
                    let s = s.trim();
                    if !s.is_empty() {
                        labels.push(s.to_string());
                        got = true;
                    }
                }
            }
        }
        if !got {
            if let Some(get_path) = cb.get_image_path {
                let mut buf = vec![0u8; 1024];
                if get_path(i, buf.as_mut_ptr() as *mut c_char, buf.len()) {
                    if let Ok(s) = CStr::from_ptr(buf.as_ptr() as *const c_char).to_str() {
                        let base = std::path::Path::new(s)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(s);
                        if !base.is_empty() {
                            labels.push(base.to_string());
                            got = true;
                        }
                    }
                }
            }
        }
        if !got {
            labels.push(format!("Диск {}", i + 1));
        }
    }
    DiscStatusOut { count, current, ejected, labels }
}

// ---- controller-info parsing + port-device pick --------------------------

unsafe fn ingest_controller_info(data: *const c_void) {
    if data.is_null() {
        return;
    }
    let Some(store) = CONTROLLER_INFO.get() else {
        return;
    };
    let mut store = store.lock().unwrap();
    store.clear();

    let mut ptr = data as *const retro_controller_info;
    let mut port: u32 = 0;
    loop {
        let info = &*ptr;
        // Terminator: null types AND zero count.
        if info.types.is_null() || info.num_types == 0 {
            break;
        }
        let mut types: Vec<(String, u32)> = Vec::with_capacity(info.num_types as usize);
        for i in 0..info.num_types {
            let d = info.types.add(i as usize);
            let id = (*d).id;
            let desc = if (*d).desc.is_null() {
                String::new()
            } else {
                CStr::from_ptr((*d).desc).to_string_lossy().into_owned()
            };
            types.push((desc, id));
        }
        eprintln!("[psx] controller info port {port}: {} types — {:?}", types.len(), types);
        store.insert(port, types);
        port += 1;
        ptr = ptr.add(1);
    }
}

/// Pick the best device to assign to `port`. Preference: DualShock → any
/// "Analog" (but not "AnalogJoystick") → plain JOYPAD. The DualShock hunt is
/// what enables the analog sticks on SwanStation — plain `RETRO_DEVICE_ANALOG`
/// (5) is a different device (analog-only, no DualShock features), and passing
/// it disabled the digital button reads too.
fn pick_port_device(port: u32) -> c_uint {
    let Some(m) = CONTROLLER_INFO.get() else {
        return RETRO_DEVICE_JOYPAD;
    };
    let map = m.lock().unwrap();
    let Some(types) = map.get(&port) else {
        return RETRO_DEVICE_JOYPAD;
    };
    for (desc, id) in types {
        if desc.to_lowercase().contains("dualshock") {
            return *id;
        }
    }
    for (desc, id) in types {
        let low = desc.to_lowercase();
        if low.contains("analog") && !low.contains("joystick") {
            return *id;
        }
    }
    RETRO_DEVICE_JOYPAD
}

/// Push a UTF-8 status line for the JS side to toast. Silently drops the
/// oldest entry when the queue is at capacity — the more recent message is
/// almost always the more relevant one.
fn push_osd(msg: String) {
    if msg.is_empty() {
        return;
    }
    let Some(q) = OSD.get() else { return };
    let mut g = q.lock().unwrap();
    if g.len() >= OSD_CAP {
        g.pop_front();
    }
    g.push_back(msg);
}

/// Drain and return every pending OSD message. Called by the JS frame loop
/// every rAF; empty result is the fast path.
pub fn drain_osd() -> Vec<String> {
    let Some(q) = OSD.get() else { return Vec::new() };
    let mut g = q.lock().unwrap();
    if g.is_empty() {
        return Vec::new();
    }
    g.drain(..).collect()
}

// ---- rumble interface (RETRO_ENVIRONMENT_GET_RUMBLE_INTERFACE) -----------
// The core calls `set_rumble_state_cb(port, effect, strength)` whenever it
// wants a motor to change. We just latch strong/weak for port 0 into the
// atomics `pull_rumble` returns to JS; anything else is ignored (MARIN is
// single-player, so ports 1..3 have no pad to buzz).
unsafe extern "C" fn set_rumble_state_cb(
    port: c_uint,
    effect: c_uint,
    strength: u16,
) -> bool {
    if port != 0 {
        return true;
    }
    let slot = match effect {
        RETRO_RUMBLE_STRONG => RUMBLE_STRONG.get(),
        RETRO_RUMBLE_WEAK => RUMBLE_WEAK.get(),
        _ => None,
    };
    if let Some(a) = slot {
        a.store(strength, Ordering::Relaxed);
    }
    true
}

/// Snapshot the last motor strengths the core requested for port 0, as
/// normalized [0..1] floats — the shape `vibrationActuator.playEffect`
/// takes. Reading is lock-free; called by JS on a ~25 Hz timer.
pub fn pull_rumble() -> (f32, f32) {
    let s = RUMBLE_STRONG
        .get()
        .map(|a| a.load(Ordering::Relaxed))
        .unwrap_or(0);
    let w = RUMBLE_WEAK
        .get()
        .map(|a| a.load(Ordering::Relaxed))
        .unwrap_or(0);
    (s as f32 / 65535.0, w as f32 / 65535.0)
}

// ---- core-options plumbing (env_cb + public API) --------------------------

/// Copy a libretro `const char*` into a Rust `String`; NULL → empty.
unsafe fn cstr_str(p: *const c_char) -> String {
    if p.is_null() {
        String::new()
    } else {
        CStr::from_ptr(p).to_string_lossy().into_owned()
    }
}

/// Parse a `SET_CORE_OPTIONS_V2` payload. Every subsequent `GET_VARIABLE` for
/// a listed key returns the current value; unknown keys return NULL. Setting
/// an option pushes a new `CString` to the arena and moves `current_idx`.
unsafe fn ingest_core_options_v2(data: *const c_void) {
    if data.is_null() {
        return;
    }
    let opts = &*(data as *const retro_core_options_v2);
    let Some(store_mutex) = OPTIONS.get() else {
        return;
    };
    let mut store = store_mutex.lock().unwrap();
    store.arena.clear();
    store.entries.clear();
    store.logged_reads.clear();

    let mut def_ptr = opts.definitions;
    if def_ptr.is_null() {
        store.dirty = true;
        return;
    }
    loop {
        let def = &*def_ptr;
        if def.key.is_null() {
            break;
        }
        let key = cstr_str(def.key);
        let desc = cstr_str(def.desc);
        let info = cstr_str(def.info);
        let category = if def.category_key.is_null() {
            None
        } else {
            let c = cstr_str(def.category_key);
            if c.is_empty() {
                None
            } else {
                Some(c)
            }
        };

        let mut choices: Vec<(String, String)> = Vec::new();
        for v in def.values.iter() {
            if v.value.is_null() {
                break;
            }
            let value_s = cstr_str(v.value);
            let label_s = if v.label.is_null() {
                value_s.clone()
            } else {
                cstr_str(v.label)
            };
            choices.push((value_s, label_s));
        }

        // Pick a default: what the core said, else the first choice, else
        // empty (which the core will translate to its baked-in default).
        let default_str = {
            let d = cstr_str(def.default_value);
            if d.is_empty() && !choices.is_empty() {
                choices[0].0.clone()
            } else {
                d
            }
        };
        let cs = CString::new(default_str.as_bytes()).unwrap_or_default();
        store.arena.push(cs);
        let idx = store.arena.len() - 1;

        store.entries.insert(
            key.clone(),
            OptionEntry {
                desc,
                info,
                choices,
                default_idx: idx,
                current_idx: idx,
                category,
            },
        );

        def_ptr = def_ptr.add(1);
    }
    apply_staged(&mut store);
    store.dirty = true;
    eprintln!("[psx opts] ingested {} core options (v2)", store.entries.len());
    log_picture_setup(&store);
}

/// Parse a v1 `SET_CORE_OPTIONS` payload (no categories). Same shape as v2
/// minus the categorized fields.
unsafe fn ingest_core_options_v1(data: *const c_void) {
    if data.is_null() {
        return;
    }
    let Some(store_mutex) = OPTIONS.get() else {
        return;
    };
    let mut store = store_mutex.lock().unwrap();
    store.arena.clear();
    store.entries.clear();
    store.logged_reads.clear();

    let mut def_ptr = data as *const retro_core_option_definition;
    if def_ptr.is_null() {
        store.dirty = true;
        return;
    }
    loop {
        let def = &*def_ptr;
        if def.key.is_null() {
            break;
        }
        let key = cstr_str(def.key);
        let desc = cstr_str(def.desc);
        let info = cstr_str(def.info);

        let mut choices: Vec<(String, String)> = Vec::new();
        for v in def.values.iter() {
            if v.value.is_null() {
                break;
            }
            let value_s = cstr_str(v.value);
            let label_s = if v.label.is_null() {
                value_s.clone()
            } else {
                cstr_str(v.label)
            };
            choices.push((value_s, label_s));
        }

        let default_str = {
            let d = cstr_str(def.default_value);
            if d.is_empty() && !choices.is_empty() {
                choices[0].0.clone()
            } else {
                d
            }
        };
        let cs = CString::new(default_str.as_bytes()).unwrap_or_default();
        store.arena.push(cs);
        let idx = store.arena.len() - 1;

        store.entries.insert(
            key.clone(),
            OptionEntry {
                desc,
                info,
                choices,
                default_idx: idx,
                current_idx: idx,
                category: None,
            },
        );

        def_ptr = def_ptr.add(1);
    }
    apply_staged(&mut store);
    store.dirty = true;
    eprintln!("[psx opts] ingested {} core options (v1)", store.entries.len());
    log_picture_setup(&store);
}

/// Public snapshot of a core option in a JSON-friendly shape — mirrors
/// `OptionEntry` but with the current value inlined as a string rather than an
/// arena index (JS doesn't care about the arena).
#[derive(serde::Serialize, Clone)]
pub struct CoreOptionOut {
    pub key: String,
    pub desc: String,
    pub info: String,
    pub choices: Vec<(String, String)>,
    pub default: String,
    pub current: String,
    pub category: Option<String>,
}

pub fn list_core_options() -> Vec<CoreOptionOut> {
    let Some(store_mutex) = OPTIONS.get() else {
        return Vec::new();
    };
    let store = store_mutex.lock().unwrap();
    let mut out: Vec<CoreOptionOut> = store
        .entries
        .iter()
        .map(|(k, e)| CoreOptionOut {
            key: k.clone(),
            desc: e.desc.clone(),
            info: e.info.clone(),
            choices: e.choices.clone(),
            default: store.arena[e.default_idx]
                .to_str()
                .unwrap_or("")
                .to_string(),
            current: store.arena[e.current_idx]
                .to_str()
                .unwrap_or("")
                .to_string(),
            category: e.category.clone(),
        })
        .collect();
    // Stable order for the UI: by category (None last), then by key.
    out.sort_by(|a, b| match (&a.category, &b.category) {
        (Some(ca), Some(cb)) => ca.cmp(cb).then_with(|| a.key.cmp(&b.key)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.key.cmp(&b.key),
    });
    out
}

pub fn set_core_option(key: &str, value: &str) -> Result<(), String> {
    let store_mutex = OPTIONS.get().ok_or("options not initialised")?;
    let mut store = store_mutex.lock().unwrap();
    let entry = store
        .entries
        .get(key)
        .ok_or_else(|| format!("unknown option: {key}"))?;
    let valid = entry.choices.iter().any(|(v, _)| v == value);
    if !valid && !entry.choices.is_empty() {
        return Err(format!("value {value:?} not in choices for {key}"));
    }
    let cs = CString::new(value.as_bytes()).map_err(|e| format!("bad value: {e}"))?;
    store.arena.push(cs);
    let idx = store.arena.len() - 1;
    if let Some(e) = store.entries.get_mut(key) {
        e.current_idx = idx;
    }
    store.dirty = true;
    Ok(())
}

/// Snapshot of the current frame plus the revision at capture time. JS asks for
/// this once per rAF; the revision lets it skip putImageData when the core
/// produced no new frame.
pub fn snapshot_frame() -> (u32, u32, u64, Vec<u8>) {
    let rev = FRAME_REV
        .get()
        .map(|r| r.load(Ordering::Relaxed))
        .unwrap_or(0);
    if let Some(m) = FRAME.get() {
        let g = m.lock().unwrap();
        (g.width, g.height, rev, g.rgba.clone())
    } else {
        (0, 0, 0, Vec::new())
    }
}

// ---- Windows multimedia timer (same reason as the PoC) -------------------
#[cfg(windows)]
#[link(name = "winmm")]
extern "system" {
    fn timeBeginPeriod(uPeriod: u32) -> u32;
    fn timeEndPeriod(uPeriod: u32) -> u32;
}

struct TimerResolutionGuard;
impl TimerResolutionGuard {
    fn set() -> Self {
        #[cfg(windows)]
        unsafe {
            timeBeginPeriod(1);
        }
        Self
    }
}
impl Drop for TimerResolutionGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            timeEndPeriod(1);
        }
    }
}

// ---- C-ABI trampolines ----------------------------------------------------

unsafe extern "C" fn env_cb(raw_cmd: c_uint, data: *mut c_void) -> bool {
    // Strip the EXPERIMENTAL / PRIVATE bit flags so we match the same command
    // number regardless of which era of libretro headers the core was built
    // against. `SET_CORE_OPTIONS_V2` in particular used to be
    // (67 | EXPERIMENTAL) = 65603 and is plain 67 in modern cores.
    let cmd = raw_cmd & !RETRO_ENVIRONMENT_EXPERIMENTAL & !RETRO_ENVIRONMENT_PRIVATE;
    match cmd {
        RETRO_ENVIRONMENT_GET_CAN_DUPE => {
            if !data.is_null() {
                *(data as *mut bool) = true;
            }
            true
        }
        RETRO_ENVIRONMENT_SET_PIXEL_FORMAT => {
            let fmt = *(data as *const c_uint);
            let ok = matches!(
                fmt,
                RETRO_PIXEL_FORMAT_XRGB8888
                    | RETRO_PIXEL_FORMAT_RGB565
                    | RETRO_PIXEL_FORMAT_0RGB1555
            );
            if ok {
                if let Some(m) = PIXEL_FORMAT.get() {
                    *m.lock().unwrap() = fmt;
                }
            }
            ok
        }
        RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY => {
            if let Some(s) = SYSTEM_DIR.get() {
                *(data as *mut *const c_char) = s.as_ptr();
                true
            } else {
                false
            }
        }
        RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY | RETRO_ENVIRONMENT_GET_CORE_ASSETS_DIRECTORY => {
            if let Some(s) = SAVE_DIR.get() {
                *(data as *mut *const c_char) = s.as_ptr();
                true
            } else {
                false
            }
        }
        RETRO_ENVIRONMENT_GET_LOG_INTERFACE => false, // C-variadic printf — see PoC notes
        RETRO_ENVIRONMENT_GET_LANGUAGE => {
            *(data as *mut c_uint) = 0; // ENGLISH
            true
        }
        RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION => {
            *(data as *mut c_uint) = 2;
            true
        }
        RETRO_ENVIRONMENT_GET_VARIABLE => {
            let v = &mut *(data as *mut retro_variable);
            if v.key.is_null() {
                v.value = std::ptr::null();
                return false;
            }
            let key = CStr::from_ptr(v.key).to_string_lossy();
            let Some(store) = OPTIONS.get() else {
                v.value = std::ptr::null();
                return false;
            };
            let mut store = store.lock().unwrap();
            match store.entries.get(key.as_ref()) {
                Some(e) => {
                    // as_ptr() is stable for the lifetime of the CString; the
                    // arena never drops elements, so this ptr stays valid past
                    // any subsequent set_core_option.
                    let idx = e.current_idx;
                    v.value = store.arena[idx].as_ptr();
                    // Trace the FIRST time the core actually reads each picture
                    // key — proof it saw the staged value (or didn't), and with
                    // what. Guarded so a per-frame re-read doesn't flood the log.
                    if TRACED_GPU_KEYS.contains(&key.as_ref())
                        && store.logged_reads.insert(key.to_string())
                    {
                        let value = store.arena[idx].to_string_lossy().into_owned();
                        eprintln!("[psx opts] core прочитало {key} = {value}");
                    }
                    true
                }
                None => {
                    v.value = std::ptr::null();
                    false
                }
            }
        }
        RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE => {
            let was = OPTIONS
                .get()
                .map(|s| {
                    let mut g = s.lock().unwrap();
                    let d = g.dirty;
                    g.dirty = false;
                    d
                })
                .unwrap_or(false);
            *(data as *mut bool) = was;
            true
        }
        RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2 => {
            ingest_core_options_v2(data);
            true
        }
        RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2_INTL => {
            // {us, local} — parse the US table; a real localisation pass is a
            // later milestone. Cores like SwanStation ship an INTL table even
            // for English, so this is where their options actually arrive.
            if !data.is_null() {
                let intl = &*(data as *const retro_core_options_v2_intl);
                if !intl.us.is_null() {
                    ingest_core_options_v2(intl.us as *const c_void);
                }
            }
            true
        }
        RETRO_ENVIRONMENT_SET_CORE_OPTIONS => {
            ingest_core_options_v1(data);
            true
        }
        RETRO_ENVIRONMENT_SET_CORE_OPTIONS_INTL => {
            if !data.is_null() {
                let intl = &*(data as *const retro_core_options_intl);
                if !intl.us.is_null() {
                    ingest_core_options_v1(intl.us as *const c_void);
                }
            }
            true
        }
        // These carry option sets in a shape we don't parse (SET_VARIABLES:
        // the pre-v1 string-encoded form; SET_CORE_OPTIONS_DISPLAY: per-option
        // hide/show toggles). Returning true keeps the core from re-declaring
        // them; the V2/V2_INTL/V1/V1_INTL branches above are where actual
        // parsing happens.
        RETRO_ENVIRONMENT_SET_VARIABLES
        | RETRO_ENVIRONMENT_SET_CORE_OPTIONS_DISPLAY
        | RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS
        | RETRO_ENVIRONMENT_SET_PERFORMANCE_LEVEL
        | RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME => true,
        // The core is re-declaring its geometry in the middle of a session —
        // what SwanStation does the moment the resolution scale changes. The
        // size of the render target is the half that is ours to act on; the
        // timing half stays as launched (a scale change touches neither the
        // frame rate nor the audio clock), and JS re-fits the canvas by itself
        // when the frame it pulls comes back a different shape.
        RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO => {
            if data.is_null() {
                return false;
            }
            let g = (*(data as *const retro_system_av_info)).geometry;
            eprintln!(
                "[psx] новая геометрия: {}×{}, максимум {}×{}",
                g.base_width, g.base_height, g.max_width, g.max_height
            );
            // Deliberately NOT growing the render target from `max_*` here.
            //
            // The max is a conservative upper bound the core announces but does
            // not actually draw into (SwanStation reports up to 8192×4096 even at
            // 4× internal, where its frames never exceed 4096×2048). Reallocating
            // our FBO to that phantom size while the core keeps rendering at the
            // real size breaks MSAA specifically: the core resolves its
            // multisample buffer into our FBO with a blit that — for a multisample
            // resolve — the GL spec requires to be SAME-SIZE. A plain non-MSAA
            // blit may scale, so it survived a size mismatch; a resolve raises
            // GL_INVALID_OPERATION and writes nothing, and the picture comes out
            // untextured. Growth that is genuinely needed (the core really renders
            // a bigger frame, i.e. it has already resized its own targets to
            // match) is handled from video_refresh_cb against the ACTUAL frame
            // size, where our size and the core's stay in step.
            true
        }
        // Base size and aspect only; libretro says the max here is ignored, and
        // SwanStation resends it on every crop-mode change. Nothing to do — same
        // reason as SET_SYSTEM_AV_INFO above (do not regrow off an announced max).
        RETRO_ENVIRONMENT_SET_GEOMETRY => {
            if data.is_null() {
                return false;
            }
            true
        }
        RETRO_ENVIRONMENT_GET_INPUT_BITMASKS => false,
        RETRO_ENVIRONMENT_SET_HW_RENDER => {
            // Declining leaves the core on its software rasteriser — which is
            // still the default, and the only thing that happens unless the
            // player asked for the GPU renderer in the picture settings.
            if data.is_null() || !wants_hw_render() {
                return false;
            }
            let cb = &mut *(data as *mut retro_hw_render_callback);
            // Desktop GL is what glhost can provide. Vulkan and D3D11 need their
            // own negotiation interfaces (GET_HW_RENDER_INTERFACE); saying no
            // sends the core back to software rather than into a crash.
            if cb.context_type != RETRO_HW_CONTEXT_OPENGL
                && cb.context_type != RETRO_HW_CONTEXT_OPENGL_CORE
            {
                eprintln!(
                    "[psx gl] ядро просит контекст типа {} — такой не поддерживаем",
                    cb.context_type
                );
                return false;
            }
            cb.get_current_framebuffer = Some(hw_get_framebuffer);
            cb.get_proc_address = Some(hw_get_proc_address);
            HW_RENDER.with(|slot| {
                *slot.borrow_mut() = Some(HwRender {
                    context_reset: cb.context_reset,
                    context_destroy: cb.context_destroy,
                    bottom_left_origin: cb.bottom_left_origin,
                });
            });
            eprintln!(
                "[psx gl] ядро просит OpenGL {}.{} (depth={}, stencil={}, bottom_left={})",
                cb.version_major, cb.version_minor, cb.depth, cb.stencil, cb.bottom_left_origin
            );
            true
        }
        RETRO_ENVIRONMENT_SHUTDOWN => {
            eprintln!("[psx] core requested shutdown");
            true
        }
        RETRO_ENVIRONMENT_SET_MESSAGE => {
            if !data.is_null() {
                let m = &*(data as *const retro_message);
                if !m.msg.is_null() {
                    push_osd(CStr::from_ptr(m.msg).to_string_lossy().into_owned());
                }
            }
            true
        }
        // Richer payload with priority/level/type flags. We only surface the
        // text; MARIN's toast has its own styling and cadence.
        RETRO_ENVIRONMENT_SET_MESSAGE_EXT => {
            if !data.is_null() {
                let m = &*(data as *const retro_message_ext);
                if !m.msg.is_null() {
                    push_osd(CStr::from_ptr(m.msg).to_string_lossy().into_owned());
                }
            }
            true
        }
        // Asked from inside serialize/unserialize. Every save/load MARIN does —
        // slots, autosave, resume, the netplay sync — is an ordinary one: no
        // run-ahead, no rollback.
        RETRO_ENVIRONMENT_GET_SAVESTATE_CONTEXT => {
            if data.is_null() {
                return false;
            }
            *(data as *mut c_int) = RETRO_SAVESTATE_CONTEXT_NORMAL;
            true
        }
        // Version queries — we support v1 of both interfaces.
        RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION => {
            *(data as *mut c_uint) = 1;
            true
        }
        RETRO_ENVIRONMENT_GET_DISK_CONTROL_INTERFACE_VERSION => {
            *(data as *mut c_uint) = 1;
            true
        }
        // Explicit-decline optional interfaces. Cores have fallbacks; naming
        // them here keeps the debug log honest — anything left in the "_"
        // arm's `log_unhandled_env` is genuinely something new we might want
        // to look at later.
        RETRO_ENVIRONMENT_SET_CONTROLLER_INFO => {
            ingest_controller_info(data);
            true
        }
        RETRO_ENVIRONMENT_SET_DISK_CONTROL_INTERFACE => {
            ingest_disc_control_v1(data);
            true
        }
        RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE => {
            ingest_disc_control_ext(data);
            true
        }
        RETRO_ENVIRONMENT_GET_RUMBLE_INTERFACE => {
            // Caller passes a `retro_rumble_interface*`; we fill in the fn
            // ptr in place and return true. Cores gate the whole rumble
            // subsystem on this envelope, so returning false here silently
            // disables `swanstation_Controller_EnableRumble` no matter what
            // the option is set to.
            if data.is_null() {
                return false;
            }
            let out = &mut *(data as *mut retro_rumble_interface);
            out.set_rumble_state = set_rumble_state_cb;
            true
        }
        RETRO_ENVIRONMENT_GET_CURRENT_SOFTWARE_FRAMEBUFFER => false,
        RETRO_ENVIRONMENT_GET_VFS_INTERFACE => false,
        RETRO_ENVIRONMENT_GET_LED_INTERFACE => false,
        RETRO_ENVIRONMENT_GET_PREFERRED_HW_RENDER => false,
        RETRO_ENVIRONMENT_SET_CORE_OPTIONS_UPDATE_DISPLAY_CALLBACK => false,
        _ => {
            // Log unhandled commands ONCE each so we see what the core wants
            // without spamming a per-frame line. `data` is not printed — its
            // shape is command-specific and reading unknown-shape memory is
            // exactly how a frontend gets a crash on the next core update.
            log_unhandled_env(raw_cmd);
            false
        }
    }
}

fn log_unhandled_env(cmd: c_uint) {
    use std::sync::Mutex;
    static SEEN: OnceLock<Mutex<std::collections::HashSet<c_uint>>> = OnceLock::new();
    let seen = SEEN.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    let mut g = seen.lock().unwrap();
    if g.insert(cmd) {
        let base = cmd & !RETRO_ENVIRONMENT_EXPERIMENTAL & !RETRO_ENVIRONMENT_PRIVATE;
        eprintln!(
            "[psx env] unhandled cmd {cmd} (base {base}, {}{})",
            if cmd & RETRO_ENVIRONMENT_EXPERIMENTAL != 0 { "EXPERIMENTAL " } else { "" },
            if cmd & RETRO_ENVIRONMENT_PRIVATE != 0 { "PRIVATE" } else { "" },
        );
    }
}

unsafe extern "C" fn video_refresh_cb(
    data: *const c_void,
    width: c_uint,
    height: c_uint,
    pitch: usize,
) {
    if data.is_null() {
        // libretro allows a NULL data to mean "same frame as last" (used with
        // GET_CAN_DUPE); bump the revision anyway so the JS side keeps a steady
        // 60 Hz present cadence.
        if let Some(r) = FRAME_REV.get() {
            r.fetch_add(1, Ordering::Relaxed);
        }
        return;
    }
    // Hardware renderer: there are no pixels to copy — the frame is already
    // drawn in our FBO, and `data` is just a marker. Read it back so everything
    // downstream (JS pump, crop, WebGL filter) sees the same RGBA it always did.
    if data as usize == RETRO_HW_FRAME_BUFFER_VALID {
        // A frame bigger than the target it was drawn into means the core
        // changed its internal resolution without our having resized first —
        // either it never announced the new geometry, or it announced it after
        // drawing. Growing here costs this one frame (what is in the target is
        // the clipped corner of it, and showing that is the bug) and the next
        // one arrives whole.
        if grow_hw_target(width as i32, height as i32) {
            return;
        }
        let flip = HW_RENDER.with(|h| h.borrow().map(|c| c.bottom_left_origin).unwrap_or(true));
        let started = Instant::now();
        let cap = output_cap();
        let read = GL_HOST.with(|h| {
            let mut host = h.borrow_mut();
            let Some(host) = host.as_mut() else { return None };
            let mut buf = FRAME.get().unwrap().lock().unwrap();
            // None means the asynchronous readback has nothing ready yet (first
            // frame, or the one after a resolution change) — leave the previous
            // picture alone rather than publishing a half-sized buffer.
            let (rw, rh) = host.read_frame(width as i32, height as i32, flip, cap, &mut buf.rgba)?;
            // The frame may have been scaled down on the way out, so what JS
            // gets told is the RESOLVED size, not what the core rendered.
            buf.width = rw;
            buf.height = rh;
            Some((rw, rh))
        });
        // Readback is the known risk of this path: it grows with the square of
        // the resolution scale, and every byte then crosses the IPC to the
        // WebView. Report it periodically so the cost is measured rather than
        // guessed — at 60 fps this is one line per five seconds.
        if let Some((rw, rh)) = read {
            READBACK_NS.fetch_add(started.elapsed().as_nanos() as u64, Ordering::Relaxed);
            // Roughly once a minute. Often enough to catch a regression in a
            // shared log, rare enough not to bury everything else in it.
            const REPORT_EVERY: u64 = 3600;
            let n = READBACK_FRAMES.fetch_add(1, Ordering::Relaxed) + 1;
            if n % REPORT_EVERY == 0 {
                let total = READBACK_NS.swap(0, Ordering::Relaxed);
                READBACK_FRAMES.store(0, Ordering::Relaxed);
                let avg_ms = total as f64 / REPORT_EVERY as f64 / 1e6;
                let mb_s = (rw as f64 * rh as f64 * 4.0 * 60.0) / (1024.0 * 1024.0);
                eprintln!(
                    "[psx gl] кадр {}×{} -> считывание {}×{}: {:.2} мс (~{:.0} МБ/с при 60 fps)",
                    width, height, rw, rh, avg_ms, mb_s
                );
            }
        }
        if read.is_some() {
            if let Some(r) = FRAME_REV.get() {
                r.fetch_add(1, Ordering::Relaxed);
            }
        }
        return;
    }
    let w = width as usize;
    let h = height as usize;
    let fmt = *PIXEL_FORMAT.get().unwrap().lock().unwrap();
    let mut buf = FRAME.get().unwrap().lock().unwrap();
    if buf.rgba.len() != w * h * 4 {
        buf.rgba.resize(w * h * 4, 0);
    }
    buf.width = w as u32;
    buf.height = h as u32;
    let src = data as *const u8;
    let dst = buf.rgba.as_mut_ptr();
    // Output layout is RGBA byte-order, exactly what a Canvas2D ImageData
    // expects (`imageData.data[i*4+0..+3] = R,G,B,A`).
    match fmt {
        RETRO_PIXEL_FORMAT_XRGB8888 => {
            // Source is u32 native-endian XRGB. On little-endian (x86_64) the
            // memory bytes are [B, G, R, X]; canvas wants [R, G, B, A].
            for y in 0..h {
                let row = src.add(y * pitch) as *const u32;
                let out = dst.add(y * w * 4);
                for x in 0..w {
                    let v = *row.add(x);
                    *out.add(x * 4) = ((v >> 16) & 0xFF) as u8;      // R
                    *out.add(x * 4 + 1) = ((v >> 8) & 0xFF) as u8;    // G
                    *out.add(x * 4 + 2) = (v & 0xFF) as u8;           // B
                    *out.add(x * 4 + 3) = 0xFF;                       // A
                }
            }
        }
        RETRO_PIXEL_FORMAT_RGB565 => {
            for y in 0..h {
                let row = src.add(y * pitch) as *const u16;
                let out = dst.add(y * w * 4);
                for x in 0..w {
                    let v = *row.add(x) as u32;
                    let r = (v >> 11) & 0x1F;
                    let g = (v >> 5) & 0x3F;
                    let b = v & 0x1F;
                    // Replicate top bits into low bits so pure white (0xFFFF)
                    // becomes 0xFFFFFF, not 0xF8FCF8.
                    *out.add(x * 4) = ((r << 3) | (r >> 2)) as u8;
                    *out.add(x * 4 + 1) = ((g << 2) | (g >> 4)) as u8;
                    *out.add(x * 4 + 2) = ((b << 3) | (b >> 2)) as u8;
                    *out.add(x * 4 + 3) = 0xFF;
                }
            }
        }
        RETRO_PIXEL_FORMAT_0RGB1555 => {
            for y in 0..h {
                let row = src.add(y * pitch) as *const u16;
                let out = dst.add(y * w * 4);
                for x in 0..w {
                    let v = *row.add(x) as u32;
                    let r = (v >> 10) & 0x1F;
                    let g = (v >> 5) & 0x1F;
                    let b = v & 0x1F;
                    *out.add(x * 4) = ((r << 3) | (r >> 2)) as u8;
                    *out.add(x * 4 + 1) = ((g << 3) | (g >> 2)) as u8;
                    *out.add(x * 4 + 2) = ((b << 3) | (b >> 2)) as u8;
                    *out.add(x * 4 + 3) = 0xFF;
                }
            }
        }
        _ => {}
    }
    drop(buf);
    if let Some(r) = FRAME_REV.get() {
        r.fetch_add(1, Ordering::Relaxed);
    }
}

unsafe extern "C" fn audio_sample_cb(l: i16, r: i16) {
    crate::psx::spectrum::push_samples(&[l, r]);
    if let Some(q) = AUDIO_QUEUE.get() {
        let mut g = lock_audio(q);
        g.push_back(l);
        g.push_back(r);
    }
}

unsafe extern "C" fn audio_sample_batch_cb(data: *const i16, frames: usize) -> usize {
    if data.is_null() || frames == 0 {
        return 0;
    }
    let n = frames * 2;
    let slice = std::slice::from_raw_parts(data, n);
    // Feed the rumble detector's window BEFORE the output queue's overflow trim
    // below: what we want is what the core produced, not what survived a hitched
    // output device.
    crate::psx::spectrum::push_samples(slice);
    if let Some(q) = AUDIO_QUEUE.get() {
        let mut g = lock_audio(q);
        // Cap at ~200 ms so a hitched output device can't grow the queue
        // forever.
        const CAP: usize = 44_100 * 2 / 5;
        if g.len() > CAP {
            let drop = g.len() - CAP;
            g.drain(..drop);
        }
        g.extend(slice.iter().copied());
    }
    frames
}

unsafe extern "C" fn input_poll_cb() {}

unsafe extern "C" fn input_state_cb(
    port: c_uint,
    device: c_uint,
    index: c_uint,
    id: c_uint,
) -> i16 {
    // Netplay: serve BOTH controller ports from the lockstep masks (digital
    // joypad only — v1 targets 2D systems like NES; analog isn't synced yet).
    if NETPLAY.load(Ordering::Relaxed) {
        if device == RETRO_DEVICE_JOYPAD && id < 16 {
            let mask = match port {
                0 => NET_P1.load(Ordering::Relaxed),
                1 => NET_P2.load(Ordering::Relaxed),
                _ => 0,
            };
            return ((mask >> id) & 1) as i16;
        }
        return 0;
    }
    if port as usize >= MAX_PORTS {
        return 0;
    }
    let local = |p: c_uint| {
        IPC_INPUT
            .get()
            .map(|m| m[p as usize].load(Ordering::Relaxed))
            .unwrap_or(0)
    };
    match device {
        RETRO_DEVICE_JOYPAD => {
            if id >= 16 {
                return 0;
            }
            if (local(port) >> id) & 1 == 1 {
                1
            } else {
                0
            }
        }
        RETRO_DEVICE_ANALOG => {
            if index == RETRO_DEVICE_INDEX_ANALOG_BUTTON {
                // Pressure / digital-state query for a JOYPAD button id via
                // the ANALOG device. Return ~full pressure for a pressed
                // button, 0 for released. Same digital mask backs it.
                if id >= 16 {
                    return 0;
                }
                if (local(port) >> id) & 1 == 1 { 0x7FFF } else { 0 }
            } else {
                // Sticks are port 0 only: the one system here with analog is PS1,
                // which MARIN runs single-player, so there is exactly one set of
                // axes to keep. A second pad still gets its digital mask above.
                if port != 0 {
                    return 0;
                }
                let a = match (index, id) {
                    (RETRO_DEVICE_INDEX_ANALOG_LEFT, RETRO_DEVICE_ID_ANALOG_X) => ANALOG_LX.get(),
                    (RETRO_DEVICE_INDEX_ANALOG_LEFT, RETRO_DEVICE_ID_ANALOG_Y) => ANALOG_LY.get(),
                    (RETRO_DEVICE_INDEX_ANALOG_RIGHT, RETRO_DEVICE_ID_ANALOG_X) => ANALOG_RX.get(),
                    (RETRO_DEVICE_INDEX_ANALOG_RIGHT, RETRO_DEVICE_ID_ANALOG_Y) => ANALOG_RY.get(),
                    _ => return 0,
                };
                a.map(|v| v.load(Ordering::Relaxed)).unwrap_or(0)
            }
        }
        _ => 0,
    }
}

// ---- audio thread ---------------------------------------------------------
//
// Everything below obeys one rule: the cpal callback NEVER waits and NEVER
// panics.
//
// It runs on a WASAPI thread with a realtime deadline of a few ms, and the
// queue it reads is written by the emulator thread in audio_sample_batch_cb,
// which runs at normal priority and burns the tail of every frame spinning in
// `pace`. A blocking `lock()` in the callback therefore parks a realtime thread
// behind a preemptible one — a priority inversion. The missed deadlines don't
// stay ours: shared-mode WASAPI mixes through `audiodg.exe`, the one graph
// EVERY app on the machine shares, so overrunning it crackles the whole
// system's sound, browser and all, and a panic inside that thread leaves the
// endpoint wedged until the audio service restarts.

/// Take the queue if it's free, skip this turn if it isn't. Never blocks.
///
/// Missing a turn costs at most one callback's worth of freshness, and the
/// staging buffer in `spawn_audio` is there to absorb exactly that; blocking
/// would cost every app on the machine. A poisoned mutex is recovered rather
/// than propagated — the panic that poisoned it happened on the other thread,
/// and unwrapping here would kill audio for the rest of the process.
fn try_take_audio(q: &Mutex<VecDeque<i16>>) -> Option<std::sync::MutexGuard<'_, VecDeque<i16>>> {
    match q.try_lock() {
        Ok(g) => Some(g),
        Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}

/// Blocking counterpart for the emulator thread, which may wait but must not
/// panic: a queue poisoned by a hiccup in the callback would otherwise take the
/// game thread down with it on the next frame.
fn lock_audio(q: &Mutex<VecDeque<i16>>) -> std::sync::MutexGuard<'_, VecDeque<i16>> {
    q.lock().unwrap_or_else(|e| e.into_inner())
}

/// Resample `src` into `out` — `step` source frames per output frame, linearly
/// interpolated — and drop what was consumed.
///
/// An output frame the queue can't cover yet is written as silence instead of
/// reaching past the end. That bound is the point: on the realtime thread an
/// out-of-range index is not a stack trace, it's a dead audio device.
fn mix_into(
    out: &mut [f32],
    channels: usize,
    src: &mut VecDeque<i16>,
    position: &mut f64,
    step: f64,
) {
    for frame in out.chunks_mut(channels) {
        let idx = *position as usize;
        if (idx + 2) * 2 > src.len() {
            for c in frame.iter_mut() {
                *c = 0.0;
            }
            continue;
        }
        let frac = position.fract() as f32;
        let l0 = src[idx * 2] as f32 / 32768.0;
        let l1 = src[(idx + 1) * 2] as f32 / 32768.0;
        let r0 = src[idx * 2 + 1] as f32 / 32768.0;
        let r1 = src[(idx + 1) * 2 + 1] as f32 / 32768.0;
        frame[0] = l0 * (1.0 - frac) + l1 * frac;
        if channels > 1 {
            frame[1] = r0 * (1.0 - frac) + r1 * frac;
        }
        for c in frame.iter_mut().skip(2) {
            *c = 0.0;
        }
        *position += step;
    }
    let consumed_frames = *position as usize;
    if consumed_frames > 0 {
        let drain = (consumed_frames * 2).min(src.len());
        src.drain(..drain);
        *position -= consumed_frames as f64;
    }
}

/// Pick the output format, preferring what the device is ALREADY mixing at.
///
/// `default_output_config` is the WASAPI mix format, so opening the stream with
/// it lets the shared-mode mixer pass our buffer through untouched. The old
/// code asked for the highest rate the device would report, which left audiodg
/// resampling us for the entire length of the game — permanent extra work
/// inside the process every app's sound flows through. `mix_into` covers the
/// core -> device difference on our own thread instead, and when the two rates
/// already agree its interpolation collapses to a copy.
fn pick_output_config(device: &cpal::Device) -> Result<(cpal::StreamConfig, usize), String> {
    if let Ok(def) = device.default_output_config() {
        if def.sample_format() == cpal::SampleFormat::F32 && def.channels() >= 2 {
            let channels = def.channels() as usize;
            return Ok((def.config(), channels));
        }
    }
    // The device's own mix format isn't something we can write: fall back to the
    // best f32 stereo config it will admit to supporting.
    let supported = device
        .supported_output_configs()
        .map_err(|e| e.to_string())?
        .filter(|c| c.channels() >= 2 && c.sample_format() == cpal::SampleFormat::F32)
        .max_by_key(|c| c.max_sample_rate().0)
        .ok_or_else(|| "no f32 stereo output config".to_string())?;
    let rate = supported.max_sample_rate().0.min(48_000);
    let cfg = supported.with_sample_rate(cpal::SampleRate(rate)).config();
    let channels = cfg.channels as usize;
    Ok((cfg, channels))
}

/// Build the cpal output stream. Returned Stream MUST be kept alive; drop
/// stops audio.
fn spawn_audio(source_rate: u32) -> Result<cpal::Stream, String> {
    let host = cpal::default_host();
    let device = host
        .default_output_device()
        .ok_or_else(|| "no default audio output device".to_string())?;
    let (cfg, channels) = pick_output_config(&device)?;
    let target_rate = cfg.sample_rate.0.max(1);
    eprintln!(
        "[psx] audio: core {source_rate} Hz -> device {target_rate} Hz ({channels} ch)"
    );

    let queue = AUDIO_QUEUE.get().unwrap().clone();
    let step = source_rate as f64 / target_rate as f64;
    let mut position: f64 = 0.0;
    // Callback-owned, so the resampling below touches no shared state at all.
    // It holds whatever was drained from the queue and not yet played, which is
    // what lets a skipped try_lock pass unheard.
    let stage_cap = (target_rate as usize / 5) * 2;
    let mut staged: VecDeque<i16> = VecDeque::with_capacity(stage_cap);

    let stream = device
        .build_output_stream(
            &cfg,
            move |out: &mut [f32], _| {
                if let Some(mut q) = try_take_audio(&queue) {
                    staged.extend(q.drain(..));
                }
                // Same ~200 ms ceiling the producer keeps, for the same reason:
                // a device that hitches must not turn into unbounded latency.
                if staged.len() > stage_cap {
                    let excess = staged.len() - stage_cap;
                    staged.drain(..excess);
                }
                mix_into(out, channels, &mut staged, &mut position, step);
            },
            |err| eprintln!("[psx] audio error: {err}"),
            None,
        )
        .map_err(|e| e.to_string())?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(stream)
}

// ---- command channel ------------------------------------------------------

#[derive(Debug, Clone)]
pub struct CheatEntry {
    pub code: String,
    pub enabled: bool,
}

pub enum Cmd {
    GetState(oneshot::Sender<Result<Vec<u8>, String>>),
    LoadState(Vec<u8>, oneshot::Sender<Result<(), String>>),
    /// Synchronized load during a netplay session. The netplay loop intercepts
    /// this and drives the host-authoritative barrier (both peers unserialize
    /// the same bytes at a coordinated frame, then re-prime lockstep); outside a
    /// netplay session it degrades to a plain local load. Distinct from
    /// `LoadState` so the netplay loop can tell "the user pressed load" from the
    /// desync-causing raw local load.
    NetLoad(Vec<u8>, oneshot::Sender<Result<(), String>>),
    SetCheats(Vec<CheatEntry>, oneshot::Sender<Result<(), String>>),
    Reset(oneshot::Sender<Result<(), String>>),
    DiscStatus(oneshot::Sender<Result<DiscStatusOut, String>>),
    DiscSwap(u32, oneshot::Sender<Result<(), String>>),
    Shutdown,
}

pub struct Session {
    tx: mpsc::UnboundedSender<Cmd>,
    input_mask: Arc<[AtomicU32; MAX_PORTS]>,
    stop: Arc<AtomicBool>,
    // JoinHandle behind a Mutex so `stop_and_join` can take `&self` — the
    // outer PsxState holds `Arc<Session>` (see psx/mod.rs) and can't hand out
    // `self` by value while Tauri command handlers may still be borrowing it.
    thread: Mutex<Option<JoinHandle<()>>>,
    /// One-shot fired by the game thread once retro_init + retro_load_game
    /// have returned — so `psx_launch` can await this and know the core-option
    /// table has been populated before it returns to JS.
    ready: Mutex<Option<oneshot::Receiver<Result<(), String>>>>,
}

impl Session {
    pub fn start(
        rom: PathBuf,
        bios_dir: PathBuf,
        save_dir: PathBuf,
        core_dll: PathBuf,
        netplay: Option<NetplayCfg>,
    ) -> Result<Self, String> {
        init_globals(&bios_dir, &save_dir)?;
        reset_between_sessions();

        let input_mask = IPC_INPUT.get().unwrap().clone();
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::unbounded_channel();
        let (ready_tx, ready_rx) = oneshot::channel();

        let stop_c = stop.clone();
        let thread = std::thread::Builder::new()
            .name("psx-core".into())
            // Give the core thread a generous stack — libretro cores can recurse
            // deep and run_thread's frame is large. 16 MiB is virtual until touched;
            // cheap insurance against a stack overflow on a heavy core.
            .stack_size(16 * 1024 * 1024)
            .spawn(move || {
                if let Err(e) = run_thread(rom, core_dll, rx, stop_c, ready_tx, netplay) {
                    eprintln!("[psx] session ended with error: {e}");
                }
            })
            .map_err(|e| e.to_string())?;

        Ok(Self {
            tx,
            input_mask,
            stop,
            thread: Mutex::new(Some(thread)),
            ready: Mutex::new(Some(ready_rx)),
        })
    }

    /// Await the game thread's ready signal — resolves once retro_init +
    /// retro_load_game have returned, so the caller knows options are parsed
    /// and IPC is safe to use. Idempotent: subsequent calls return Ok(())
    /// immediately.
    pub async fn wait_ready(&self) -> Result<(), String> {
        let rx = self.ready.lock().unwrap().take();
        match rx {
            Some(rx) => match rx.await {
                Ok(r) => r,
                Err(_) => Err("PSX thread dropped before signaling ready".into()),
            },
            None => Ok(()),
        }
    }

    /// One mask per controller port, in port order. A short list only sets the
    /// ports it covers and leaves the rest alone — so a caller that still knows
    /// about one pad cannot silently zero player 2 every frame.
    pub fn set_input(&self, masks: &[u32]) {
        for (port, mask) in masks.iter().enumerate().take(MAX_PORTS) {
            self.input_mask[port].store(*mask, Ordering::Relaxed);
        }
    }

    pub fn set_analog(&self, lx: i16, ly: i16, rx: i16, ry: i16) {
        if let Some(a) = ANALOG_LX.get() { a.store(lx, Ordering::Relaxed); }
        if let Some(a) = ANALOG_LY.get() { a.store(ly, Ordering::Relaxed); }
        if let Some(a) = ANALOG_RX.get() { a.store(rx, Ordering::Relaxed); }
        if let Some(a) = ANALOG_RY.get() { a.store(ry, Ordering::Relaxed); }
    }

    pub fn set_paused(&self, on: bool) {
        if let Some(p) = PAUSED.get() {
            p.store(on, Ordering::Relaxed);
        }
    }

    pub async fn get_state(&self) -> Result<Vec<u8>, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::GetState(tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    pub async fn load_state(&self, bytes: Vec<u8>) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::LoadState(bytes, tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    /// Load a save-state during a netplay session, keeping both peers in sync.
    /// The game thread runs a host-authoritative barrier: the bytes travel over
    /// the lockstep link so BOTH cores unserialize the same state at a
    /// coordinated frame, then lockstep re-primes from it. Outside netplay this
    /// falls back to a plain local load. Resolves once the barrier (or the
    /// request to the host) has been handed off.
    pub async fn net_load(&self, bytes: Vec<u8>) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::NetLoad(bytes, tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    pub async fn set_cheats(&self, list: Vec<CheatEntry>) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::SetCheats(list, tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    pub async fn reset(&self) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::Reset(tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    pub async fn disc_status(&self) -> Result<DiscStatusOut, String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::DiscStatus(tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    pub async fn disc_swap(&self, index: u32) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.tx
            .send(Cmd::DiscSwap(index, tx))
            .map_err(|_| "PSX session gone".to_string())?;
        rx.await.map_err(|_| "PSX session dropped".to_string())?
    }

    /// Signal the game thread to exit and wait for it. Idempotent — a second
    /// call after the thread already joined is a no-op.
    pub fn stop_and_join(&self) {
        eprintln!("[psx] stop_and_join: setting stop");
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.tx.send(Cmd::Shutdown);
        let handle = self.thread.lock().unwrap().take();
        if let Some(t) = handle {
            eprintln!("[psx] stop_and_join: joining thread");
            let res = t.join();
            eprintln!("[psx] stop_and_join: joined ({})", if res.is_ok() { "ok" } else { "panicked" });
        } else {
            eprintln!("[psx] stop_and_join: no thread to join (already taken)");
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop_and_join();
    }
}

// ---- shared game-loop helpers ---------------------------------------------

/// Sleep-then-spin until `next_frame`, then advance it by one `frame_time`. A
/// hitch that overruns resyncs to `now` so it doesn't compound into permanent
/// lag. Shared by the solo and netplay loops so both pace identically.
fn pace(next_frame: &mut Instant, frame_time: Duration) {
    let now = Instant::now();
    if *next_frame > now {
        let delta = *next_frame - now;
        if delta > Duration::from_millis(2) {
            std::thread::sleep(delta - Duration::from_millis(1));
        }
        while Instant::now() < *next_frame {
            std::hint::spin_loop();
        }
        *next_frame += frame_time;
    } else {
        *next_frame = now + frame_time;
    }
}

/// Service one IPC command on the game thread. The core's serialize / cheat /
/// reset / disc entry points are not reentrant and must only ever be called
/// here, so both the solo and netplay loops route through this one function.
///
/// # Safety
/// Must run on the game thread with the core loaded; calls into the core vtable.
unsafe fn service_command(cmd: Cmd, core: &CoreVtable, stop: &AtomicBool) {
    match cmd {
        Cmd::GetState(tx) => {
            let size = (core.serialize_size)();
            let mut buf = vec![0u8; size];
            let ok = (core.serialize)(buf.as_mut_ptr() as *mut c_void, size);
            // The state carries the PS1's VRAM, so its size is a fingerprint: a
            // save written while the hardware readback was misbehaving is the
            // suspect for "textures gone after resuming". Log it on the way out.
            eprintln!(
                "[psx state] сохранение: {} байт, hw_render={}, ok={ok}",
                size,
                HW_ACTIVE.load(Ordering::Relaxed)
            );
            let _ = tx.send(if ok {
                Ok(buf)
            } else {
                Err("retro_serialize returned false".into())
            });
        }
        // A raw local load, and — outside a netplay session — the fallback for a
        // NetLoad too (the netplay loop intercepts NetLoad before this point, so
        // reaching here means we're solo and a plain unserialize is correct).
        Cmd::LoadState(bytes, tx) | Cmd::NetLoad(bytes, tx) => {
            let len = bytes.len();
            let ok = (core.unserialize)(bytes.as_ptr() as *const c_void, len);
            eprintln!(
                "[psx state] загрузка: {len} байт, hw_render={}, ok={ok}",
                HW_ACTIVE.load(Ordering::Relaxed)
            );
            let _ = tx.send(if ok {
                Ok(())
            } else {
                Err("retro_unserialize returned false".into())
            });
        }
        Cmd::SetCheats(list, tx) => {
            (core.cheat_reset)();
            for (i, c) in list
                .iter()
                .filter(|c| c.enabled && !c.code.is_empty())
                .enumerate()
            {
                if let Ok(cs) = CString::new(c.code.as_bytes()) {
                    (core.cheat_set)(i as c_uint, true, cs.as_ptr());
                }
            }
            let _ = tx.send(Ok(()));
        }
        Cmd::Reset(tx) => {
            (core.reset)();
            let _ = tx.send(Ok(()));
        }
        Cmd::DiscStatus(tx) => {
            // Pull the callbacks out under the lock, then release before we call
            // them — the core may reenter env_cb during a callback and would
            // deadlock on a held DISC mutex.
            let cb = DISC.get().and_then(|m| *m.lock().unwrap());
            let out = match cb {
                Some(cb) => Ok(read_disc_status(cb)),
                None => Err("disc control not exposed by core".into()),
            };
            let _ = tx.send(out);
        }
        Cmd::DiscSwap(idx, tx) => {
            let cb = DISC.get().and_then(|m| *m.lock().unwrap());
            let out = match cb {
                Some(cb) => match (cb.set_eject_state, cb.set_image_index) {
                    (Some(eject), Some(set_img)) => {
                        // Real-hardware sequence: open tray, swap the disc, close
                        // tray. Games watch for the close-tray transition.
                        eject(true);
                        let ok = set_img(idx);
                        eject(false);
                        if ok {
                            Ok(())
                        } else {
                            Err(format!("set_image_index({idx}) returned false"))
                        }
                    }
                    _ => Err("disc control interface incomplete".into()),
                },
                None => Err("disc control not exposed by core".into()),
            };
            let _ = tx.send(out);
        }
        Cmd::Shutdown => {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

// ---- synchronized netplay load barrier ------------------------------------
// A save-state load during a lockstep session can't just unserialize locally —
// that instantly desyncs the two cores. Instead the load is a barrier through
// the ordered TCP stream: the host announces the authoritative bytes, both
// peers unserialize the SAME state, and both flush their in-flight input pipe
// and re-prime lockstep from frame 0. Because unserialize fully replaces the
// core state, it doesn't matter that the two peers may be a frame or two apart
// when they load — the shared bytes overwrite everything; only the cut point in
// the byte stream has to agree, which the `Load` marker + epoch pin down.

/// Host side of the barrier. Announce the authoritative state to the client,
/// apply it locally, then drain the client's now-stale pre-load input up to its
/// echo for this epoch — that echo is where the client's fresh input stream
/// begins, so after it both peers re-enter lockstep from the same point.
///
/// # Safety
/// Must run on the game thread with the core loaded.
unsafe fn host_barrier_load(
    tr: &mut Transport,
    core: &CoreVtable,
    epoch: &mut u32,
    bytes: &[u8],
    stop: &AtomicBool,
) -> Result<(), String> {
    *epoch = epoch.wrapping_add(1);
    let e = *epoch;
    // 1. Tell the client which state to load (this message carries the bytes).
    tr.send_load(e, bytes).map_err(|err| format!("отправка загрузки: {err}"))?;
    // 2. Apply it to our own core.
    if !(core.unserialize)(bytes.as_ptr() as *const c_void, bytes.len()) {
        return Err("retro_unserialize вернул false".into());
    }
    // 3. Discard the client's stale pre-load messages until its echo for THIS
    //    epoch. We keep reading (so the client never blocks writing) and drop
    //    everything else: leftover inputs, or an old-epoch echo from a prior load.
    loop {
        if stop.load(Ordering::Relaxed) {
            return Err("остановлено".into());
        }
        match tr.recv().map_err(|err| format!("барьер приём: {err}"))? {
            Incoming::Load(ce, _) if ce == e => return Ok(()),
            _ => continue,
        }
    }
}

/// Client side of the barrier. Echo the marker (empty payload) so the host knows
/// where our pre-load stream ends, then apply the authoritative bytes.
///
/// # Safety
/// Must run on the game thread with the core loaded.
unsafe fn client_barrier_load(
    tr: &mut Transport,
    core: &CoreVtable,
    epoch: u32,
    bytes: &[u8],
) -> Result<(), String> {
    tr.send_load(epoch, &[]).map_err(|err| format!("отправка эха: {err}"))?;
    if !(core.unserialize)(bytes.as_ptr() as *const c_void, bytes.len()) {
        return Err("retro_unserialize вернул false".into());
    }
    Ok(())
}

// ---- the game thread ------------------------------------------------------

fn run_thread(
    rom: PathBuf,
    core_dll: PathBuf,
    mut rx: mpsc::UnboundedReceiver<Cmd>,
    stop: Arc<AtomicBool>,
    ready_tx: oneshot::Sender<Result<(), String>>,
    netplay: Option<NetplayCfg>,
) -> Result<(), String> {
    // If we fail before signalling ready, the receiver hangs — so pack the
    // ready_tx into an Option and wrap init in a scope that guarantees a
    // signal is sent on any early return path.
    let mut ready_tx = Some(ready_tx);
    let signal_fail = |slot: &mut Option<oneshot::Sender<Result<(), String>>>, msg: String| {
        if let Some(tx) = slot.take() {
            let _ = tx.send(Err(msg));
        }
    };

    eprintln!("[psx] run_thread: loading DLL {}", core_dll.display());
    let lib = match unsafe { Library::new(&core_dll) } {
        Ok(l) => l,
        Err(e) => {
            let m = format!("load {}: {e}", core_dll.display());
            signal_fail(&mut ready_tx, m.clone());
            return Err(m);
        }
    };
    eprintln!("[psx] run_thread: DLL loaded, resolving vtable");
    let core = match load_vtable(&lib) {
        Ok(v) => v,
        Err(e) => {
            let m = format!("resolve exports: {e}");
            signal_fail(&mut ready_tx, m.clone());
            return Err(m);
        }
    };
    eprintln!("[psx] run_thread: vtable resolved");

    unsafe {
        eprintln!("[psx] run_thread: set_environment");
        (core.set_environment)(env_cb);
        (core.set_video_refresh)(video_refresh_cb);
        (core.set_audio_sample)(audio_sample_cb);
        (core.set_audio_sample_batch)(audio_sample_batch_cb);
        (core.set_input_poll)(input_poll_cb);
        (core.set_input_state)(input_state_cb);
        eprintln!("[psx] run_thread: calling retro_init");
        (core.init)();
        eprintln!("[psx] run_thread: retro_init returned");

        // Log which core actually loaded — useful when swapping vendor DLLs.
        let mut info: retro_system_info = std::mem::zeroed();
        (core.get_system_info)(&mut info);
        if !info.library_name.is_null() {
            let name = CStr::from_ptr(info.library_name).to_string_lossy();
            let ver = if info.library_version.is_null() {
                "".into()
            } else {
                CStr::from_ptr(info.library_version).to_string_lossy()
            };
            eprintln!("[psx] loaded {name} {ver}");
        }

        let rom_c = match CString::new(rom.to_string_lossy().as_bytes()) {
            Ok(c) => c,
            Err(e) => {
                let m = format!("rom path: {e}");
                signal_fail(&mut ready_tx, m.clone());
                (core.deinit)();
                return Err(m);
            }
        };
        // How content reaches the core depends on the core. `need_fullpath` cores
        // (SwanStation and other disc/BIOS-based cores) open the file themselves
        // from `path`. Most cartridge cores (fceumm, nestopia, snes9x,
        // genesis_plus_gx, picodrive) set need_fullpath=false and expect the
        // frontend to hand them the ROM bytes in `data`/`size`. Passing only a
        // path to such a core makes retro_load_game fail — this is what unblocks
        // the non-PSX systems. `rom_bytes` must outlive the load_game call, so it
        // stays a live local for the rest of the game thread.
        let need_fullpath = info.need_fullpath;
        let rom_bytes: Vec<u8> = if need_fullpath {
            Vec::new()
        } else {
            match std::fs::read(&rom) {
                Ok(b) => b,
                Err(e) => {
                    let m = format!("read ROM {}: {e}", rom.display());
                    signal_fail(&mut ready_tx, m.clone());
                    (core.deinit)();
                    return Err(m);
                }
            }
        };
        let game = retro_game_info {
            path: rom_c.as_ptr(),
            data: if need_fullpath {
                std::ptr::null()
            } else {
                rom_bytes.as_ptr() as *const c_void
            },
            size: if need_fullpath { 0 } else { rom_bytes.len() },
            meta: std::ptr::null(),
        };
        eprintln!(
            "[psx] run_thread: calling retro_load_game (need_fullpath={need_fullpath}, {} bytes)",
            rom_bytes.len()
        );
        if !(core.load_game)(&game) {
            let m: String = if need_fullpath {
                "retro_load_game failed. For PS1, check the BIOS is present in the system \
                 directory with a canonical name (scph5501.bin / scph5500.bin / scph5502.bin / \
                 scph7001.bin)."
                    .into()
            } else {
                format!("retro_load_game failed for {}.", rom.display())
            };
            signal_fail(&mut ready_tx, m.clone());
            (core.deinit)();
            return Err(m);
        }
        eprintln!("[psx] run_thread: retro_load_game returned true");

        // Cache the console RAM window now that the game is loaded — this is the
        // only stretch in which the core's pointer is valid (cleared before
        // unload_game below). Release ordering so `read_ram`'s Acquire load on
        // another thread cannot observe the pointer before the length.
        {
            let data = (core.get_memory_data)(crate::psx::libretro::RETRO_MEMORY_SYSTEM_RAM);
            let len = (core.get_memory_size)(crate::psx::libretro::RETRO_MEMORY_SYSTEM_RAM);
            if data.is_null() || len == 0 {
                MEM_LEN.store(0, Ordering::Release);
                MEM_PTR.store(std::ptr::null_mut(), Ordering::Release);
                eprintln!("[psx] system RAM: not exposed by this core");
            } else {
                MEM_LEN.store(len, Ordering::Release);
                MEM_PTR.store(data as *mut u8, Ordering::Release);
                eprintln!("[psx] system RAM: {len} bytes");
            }
        }

        // Prefer whatever DualShock / Analog subclass the core declared via
        // SET_CONTROLLER_INFO — that's the id that actually activates both
        // digital buttons AND analog sticks in SwanStation. Falls back to
        // plain JOYPAD (1) if the core never told us the specific id, which
        // is what the milestones-3-to-6 build shipped and what still works
        // for digital-only pads.
        // Every port gets a device, not just port 0. A core that is never told
        // about port 1 leaves it as RETRO_DEVICE_NONE and simply does not poll
        // it — player 2 would be silently dead no matter what masks we store.
        for port in 0..MAX_PORTS as c_uint {
            let dev = pick_port_device(port);
            eprintln!("[psx] port {port} device = {dev}");
            (core.set_controller_port_device)(port, dev);
        }

        let mut av: retro_system_av_info = std::mem::zeroed();
        (core.get_system_av_info)(&mut av);
        eprintln!(
            "[psx] AV: {}x{} @ {:.3} fps, audio {:.0} Hz",
            av.geometry.base_width,
            av.geometry.base_height,
            av.timing.fps,
            av.timing.sample_rate
        );

        // If the core accepted our SET_HW_RENDER answer it is waiting for a GL
        // context before the first retro_run. Size the target from the geometry
        // it just reported — max_width/max_height already include the internal
        // resolution scale, which is the whole point of this path.
        init_hw_render(av.geometry.max_width, av.geometry.max_height);

        // No native window — video_refresh_cb fills FRAME, JS pulls it each rAF
        // via `psx_pull_frame` and blits into #psxCanvas.
        let _timer = TimerResolutionGuard::set();
        let _audio = spawn_audio(av.timing.sample_rate as u32)?;

        let frame_time = Duration::from_secs_f64(1.0 / av.timing.fps.max(30.0));
        let mut next_frame = Instant::now() + frame_time;

        // Init done — JS is now free to list options, load state, apply cheats
        // etc. All the env callbacks the core will make from here on run on
        // this same thread, so no races.
        if let Some(tx) = ready_tx.take() {
            let _ = tx.send(Ok(()));
        }

        // ---- netplay: deterministic lockstep --------------------------------
        // If a session was requested, connect to the peer and run the lockstep
        // loop. Any failure (no peer, dropped link) clears NETPLAY and falls
        // through to the normal solo loop below, so the game never hard-locks.
        // Both sides load the SAME ROM fresh, so frame 0 is bit-identical
        // (proven in examples/fceumm_determinism.rs) — no initial state transfer
        // is needed for a co-op start.
        if let Some(cfg) = netplay.as_ref() {
            NETPLAY.store(true, Ordering::Relaxed);
            push_osd(if cfg.host {
                "Сеть: ждём игрока 2…".into()
            } else {
                "Сеть: подключаемся к хосту…".into()
            });
            match Transport::connect(cfg, &stop) {
                Ok(mut tr) => {
                    push_osd("Сеть: игрок 2 на связи".into());
                    let is_host = cfg.host;
                    let delay = cfg.delay.max(1);
                    let ring_sz = delay as usize + 1;
                    // Port 0 is this machine's player, whatever port the PEER ends
                    // up driving on the other side.
                    let sample = || {
                        IPC_INPUT
                            .get()
                            .map(|m| m[0].load(Ordering::Relaxed))
                            .unwrap_or(0)
                            & 0xFFFF
                    };
                    // Bumped by the host on every synchronized load, adopted by the
                    // client — tells a fresh load barrier from a stale one.
                    let mut epoch: u32 = 0;

                    // Each pass of 'session is one lockstep run that begins from the
                    // CURRENT core state at frame 0: the fresh co-op start lands
                    // here, and so does every re-prime after a synchronized load.
                    'session: loop {
                        // (Re)prime the pipe: send our inputs for frames 0..delay so
                        // the peer can start. Fresh ring each pass so a load never
                        // drags a stale in-flight input across the barrier.
                        //
                        // Ring holds our own inputs buffered `delay` frames deep: we
                        // sample live input now and it applies `delay` frames later,
                        // so we must remember what we sent (size delay+1 — the slot
                        // we overwrite each frame was already consumed).
                        let mut ring = vec![0u32; ring_sz];
                        for sf in 0..delay {
                            let m = sample();
                            ring[sf as usize % ring_sz] = m;
                            if tr.send_input(sf, m).is_err() {
                                break 'session;
                            }
                        }

                        let mut f: u32 = 0;
                        loop {
                            // Service IPC. NetLoad drives the synchronized barrier
                            // (host only); a raw LoadState is refused mid-session
                            // because a lone unserialize would desync the peers.
                            let mut load_req: Option<(Vec<u8>, oneshot::Sender<Result<(), String>>)> =
                                None;
                            while let Ok(cmd) = rx.try_recv() {
                                match cmd {
                                    Cmd::NetLoad(bytes, ack) => {
                                        // Keep only the most recent request this tick.
                                        if let Some((_, old)) = load_req.take() {
                                            let _ = old.send(Err("заменено более новой загрузкой".into()));
                                        }
                                        load_req = Some((bytes, ack));
                                    }
                                    Cmd::LoadState(_, ack) => {
                                        let _ = ack.send(Err("во время сетевой игры загрузка идёт через \
                                                              синхронный барьер (Cmd::NetLoad)".into()));
                                    }
                                    other => service_command(other, &core, &stop),
                                }
                            }
                            if stop.load(Ordering::Relaxed) {
                                break 'session;
                            }

                            // A locally-requested synchronized load. Host drives the
                            // barrier; the client isn't allowed to initiate (it owns
                            // no authoritative checkpoint), so we refuse politely.
                            if let Some((bytes, ack)) = load_req.take() {
                                if is_host {
                                    let r = host_barrier_load(&mut tr, &core, &mut epoch, &bytes, &stop);
                                    let ok = r.is_ok();
                                    let _ = ack.send(r);
                                    if ok {
                                        push_osd("Сеть: загрузка сохранения".into());
                                        continue 'session; // re-prime from the loaded state
                                    }
                                    break 'session;
                                }
                                let _ = ack.send(Err("В сетевой игре сохранение загружает только хост \
                                                      (игрок 1).".into()));
                            }

                            // Send our input for frame f+delay.
                            let sf = f + delay;
                            let m = sample();
                            ring[sf as usize % ring_sz] = m;
                            if tr.send_input(sf, m).is_err() {
                                break 'session;
                            }

                            // Consume the peer's next message for frame f.
                            match tr.recv() {
                                Ok(Incoming::Input(pf, pmask)) => {
                                    if pf != f {
                                        push_osd("Сеть: сбой синхронизации".into());
                                        break 'session;
                                    }
                                    let local = ring[f as usize % ring_sz];
                                    let (p1, p2) =
                                        if is_host { (local, pmask) } else { (pmask, local) };
                                    NET_P1.store(p1, Ordering::Relaxed);
                                    NET_P2.store(p2, Ordering::Relaxed);
                                    (core.run)();
                                    f += 1;
                                    pace(&mut next_frame, frame_time);
                                }
                                // Client received the host's authoritative load.
                                Ok(Incoming::Load(e, bytes)) => {
                                    match client_barrier_load(&mut tr, &core, e, &bytes) {
                                        Ok(()) => {
                                            epoch = e;
                                            push_osd("Сеть: загрузка сохранения".into());
                                            continue 'session;
                                        }
                                        Err(_) => break 'session,
                                    }
                                }
                                Err(_) => break 'session,
                            }
                        }
                    }
                    // Half-close and drain to EOF so the peer parts cleanly instead
                    // of taking a Windows RST (10054) on its next recv — an abrupt
                    // reset is what leaves the other player "disconnected from the
                    // host" mid-play and destabilises the next reconnect.
                    tr.finish();
                    push_osd("Сеть: сессия завершена — играем соло".into());
                }
                Err(e) => {
                    push_osd(format!("Сеть: {e} — играем соло"));
                }
            }
            // Back to solo: clear the flag + any held netplay input, restart pace.
            NETPLAY.store(false, Ordering::Relaxed);
            NET_P1.store(0, Ordering::Relaxed);
            NET_P2.store(0, Ordering::Relaxed);
            next_frame = Instant::now() + frame_time;
        }

        while !stop.load(Ordering::Relaxed) {
            // Drain any pending IPC commands BEFORE running the frame — cores
            // aren't reentrant, and we want a save-state or cheat set to take
            // effect on the next presented frame, not the one that just went.
            while let Ok(cmd) = rx.try_recv() {
                service_command(cmd, &core, &stop);
            }
            if stop.load(Ordering::Relaxed) {
                break;
            }

            // Menu pause: keep the AV cadence (JS still expects to poll frames
            // at 60 Hz) but skip the emulation step, so the core freezes on the
            // current frame and the audio queue drains to a clean silence.
            let paused = PAUSED
                .get()
                .map(|p| p.load(Ordering::Relaxed))
                .unwrap_or(false);
            if !paused {
                (core.run)();
            }

            pace(&mut next_frame, frame_time);
        }

        eprintln!("[psx] shutting down core");
        // Retire the RAM pointer BEFORE unload_game frees what it points at —
        // after this a concurrent read_ram sees null and declines, rather than
        // dereferencing memory the core has handed back.
        MEM_PTR.store(std::ptr::null_mut(), Ordering::Release);
        MEM_LEN.store(0, Ordering::Release);
        // Before unload_game: the core still owns GL objects living in our
        // context, and context_destroy is its chance to release them.
        shutdown_hw_render();
        (core.unload_game)();
        (core.deinit)();
    }

    drop(lib);
    Ok(())
}

/// Audio mixing tests.
///
/// These exist because the bug they guard against is nearly impossible to
/// reproduce by hand: a starved or ragged queue crackles the whole machine's
/// sound once in a blue moon, so "it sounded fine" proves nothing. What CAN be
/// pinned down is the property that matters — `mix_into` fills the buffer it was
/// given, stays inside the queue it was given, and never panics, for every
/// shape of queue and rate the callback can meet.
#[cfg(test)]
mod tests {
    use super::mix_into;
    use std::collections::VecDeque;

    fn q(samples: &[i16]) -> VecDeque<i16> {
        samples.iter().copied().collect()
    }

    /// Interleaved stereo ramp, `frames` frames long: L = n, R = -n.
    fn ramp(frames: usize) -> VecDeque<i16> {
        let mut v = VecDeque::new();
        for n in 0..frames as i16 {
            v.push_back(n);
            v.push_back(-n);
        }
        v
    }

    const fn s(n: i16) -> f32 {
        n as f32 / 32768.0
    }

    /// Core and device at the same rate is the common case and must be exact:
    /// step 1.0 puts `frac` at zero, so interpolation collapses to a copy. A
    /// resampler that "almost" passes audio through would colour every game.
    #[test]
    fn matched_rates_pass_samples_through_untouched() {
        let mut src = ramp(8);
        let mut pos = 0.0;
        let mut out = [0.0f32; 6]; // 3 stereo frames
        mix_into(&mut out, 2, &mut src, &mut pos, 1.0);
        assert_eq!(out, [s(0), s(-0), s(1), s(-1), s(2), s(-2)]);
        // Three frames consumed, and the fractional carry is back to zero.
        assert_eq!(src.len(), (8 - 3) * 2);
        assert_eq!(pos, 0.0);
    }

    /// An empty queue is the underrun the whole guard clause exists for: the
    /// game thread hasn't produced yet, or a try_lock was skipped. Silence is
    /// the only right answer — indexing would panic on the realtime thread and
    /// take the device down with it.
    #[test]
    fn empty_queue_is_silence_not_a_panic() {
        let mut src = q(&[]);
        let mut pos = 0.0;
        let mut out = [1.0f32; 8];
        mix_into(&mut out, 2, &mut src, &mut pos, 1.0);
        assert!(out.iter().all(|&x| x == 0.0), "underrun must write silence");
        assert_eq!(pos, 0.0, "nothing consumed means no carry");
    }

    /// The interpolator always needs the frame AFTER the one it's on, so a
    /// queue holding a single frame cannot be played yet. It must be kept, not
    /// read past and not dropped.
    #[test]
    fn one_frame_is_not_enough_to_interpolate() {
        let mut src = ramp(1);
        let mut pos = 0.0;
        let mut out = [1.0f32; 4];
        mix_into(&mut out, 2, &mut src, &mut pos, 1.0);
        assert!(out.iter().all(|&x| x == 0.0));
        assert_eq!(src.len(), 2, "the frame must still be there for next time");
    }

    /// A queue that runs dry mid-buffer: the frames it can cover play, the rest
    /// is silence, and the tail that couldn't be interpolated stays queued.
    #[test]
    fn partial_queue_plays_what_it_covers() {
        let mut src = ramp(3);
        let mut pos = 0.0;
        let mut out = [1.0f32; 10]; // asks for 5 frames, only 2 are playable
        mix_into(&mut out, 2, &mut src, &mut pos, 1.0);
        assert_eq!(&out[..4], &[s(0), s(-0), s(1), s(-1)]);
        assert!(out[4..].iter().all(|&x| x == 0.0), "the rest is silence");
    }

    /// 44.1 kHz core into a 48 kHz device — the mismatch this resampler exists
    /// for, and now the normal case since we follow the device's mix format.
    /// Output must be fully filled, and consumption must lag the output rate.
    #[test]
    fn upsampling_fills_the_buffer_and_consumes_less() {
        let mut src = ramp(64);
        let mut pos = 0.0;
        let mut out = [0.0f32; 20]; // 10 frames out
        mix_into(&mut out, 2, &mut src, &mut pos, 44_100.0 / 48_000.0);
        assert!(out.iter().any(|&x| x != 0.0), "buffer must not be silent");
        let consumed = 64 - src.len() / 2;
        assert!(consumed < 10, "upsampling consumes fewer frames than it writes");
        assert!(pos >= 0.0 && pos < 1.0, "carry must stay a fraction, got {pos}");
    }

    /// The other direction: a device slower than the core drains the queue
    /// faster than it fills the buffer.
    ///
    /// Measured over a run of calls, not one. A single call consumes
    /// `floor(frames * step)` and carries the remainder, so at 48k/44.1k ten
    /// frames out consume exactly ten in — the extra appears only once the
    /// carry has accumulated, which is also the only way it matters: the queue
    /// has to keep shrinking faster than it's filled.
    #[test]
    fn downsampling_consumes_more_than_it_writes() {
        let mut src = ramp(600);
        let mut pos = 0.0;
        let step = 48_000.0 / 44_100.0;
        let calls = 20;
        let frames_out = 10;
        for _ in 0..calls {
            let mut out = [0.0f32; 20]; // 10 frames out
            mix_into(&mut out, 2, &mut src, &mut pos, step);
            assert!(pos >= 0.0 && pos < 1.0, "carry must stay a fraction, got {pos}");
        }
        let consumed = 600 - src.len() / 2;
        let written = calls * frames_out;
        assert!(
            consumed > written,
            "downsampling must outpace the output: consumed {consumed}, wrote {written}"
        );
    }

    /// Channel counts other than stereo are whatever the device reported, not
    /// something we choose. Mono must not write a second channel that isn't
    /// there, and 5.1 must leave the extra channels silent rather than
    /// smearing the front pair across them.
    #[test]
    fn odd_channel_counts_stay_inside_the_frame() {
        let mut src = ramp(8);
        let mut pos = 0.0;
        let mut mono = [1.0f32; 3];
        mix_into(&mut mono, 1, &mut src, &mut pos, 1.0);
        assert_eq!(mono, [s(0), s(1), s(2)], "mono takes the left channel");

        let mut src = ramp(8);
        let mut pos = 0.0;
        let mut surround = [1.0f32; 12]; // 2 frames of 5.1
        mix_into(&mut surround, 6, &mut src, &mut pos, 1.0);
        assert_eq!(&surround[..2], &[s(0), s(-0)]);
        assert!(surround[2..6].iter().all(|&x| x == 0.0), "rear/centre silent");
        assert_eq!(&surround[6..8], &[s(1), s(-1)]);
    }

    /// The callback meets queue lengths we don't control — every parity, every
    /// odd length (a mid-frame split), against rates from a core that reports
    /// its own. None of it may panic or leave the carry unbounded, because the
    /// cost of being wrong is a wedged audio device on a machine we'll never
    /// see.
    #[test]
    fn no_queue_shape_can_panic() {
        for len in 0..40usize {
            for &step in &[0.5, 1.0, 1.0001, 44_100.0 / 48_000.0, 48_000.0 / 44_100.0, 2.0] {
                for &channels in &[1usize, 2, 6] {
                    let mut src: VecDeque<i16> =
                        (0..len).map(|n| (n as i16).wrapping_mul(37)).collect();
                    let mut pos = 0.0;
                    let mut out = vec![0.0f32; channels * 7];
                    mix_into(&mut out, channels, &mut src, &mut pos, step);
                    assert!(
                        pos >= 0.0 && pos < 1.0,
                        "carry escaped: len {len}, step {step}, ch {channels}, pos {pos}"
                    );
                    assert!(
                        out.iter().all(|x| x.is_finite() && x.abs() <= 1.0),
                        "sample out of range: len {len}, step {step}, ch {channels}"
                    );
                }
            }
        }
    }

    /// Called back to back the way the device calls it, the queue must keep
    /// draining and the buffer must keep filling — no state left behind that
    /// slowly starves the stream.
    #[test]
    fn repeated_calls_keep_draining() {
        let mut src = ramp(600);
        let mut pos = 0.0;
        let mut before = src.len();
        for _ in 0..20 {
            let mut out = [0.0f32; 32];
            mix_into(&mut out, 2, &mut src, &mut pos, 44_100.0 / 48_000.0);
            assert!(src.len() < before, "each call must consume something");
            before = src.len();
        }
    }
}
