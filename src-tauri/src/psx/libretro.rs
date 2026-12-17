// libretro C ABI — just the constants + structs + function-pointer typedefs the
// PSX host actually touches. Kept in sync with the PoC at tools/psx-poc/ so a
// change here should be mirrored there (or vice versa).
#![allow(non_camel_case_types, dead_code)]

use std::os::raw::{c_char, c_int, c_uint, c_void};

// ---- rumble interface (SET/GET RUMBLE_INTERFACE, env 23) -----------------
// A `struct retro_rumble_interface *` — the frontend fills the caller's
// buffer with a `set_rumble_state` fn ptr, then the core calls that ptr
// once per state change. `port` is the controller index (0..3, MARIN uses
// 0 only); `effect` is which motor (STRONG=heavy, WEAK=high-frequency);
// `strength` is 0..0xffff (0 = motor off, 0xffff = full spin).
pub const RETRO_RUMBLE_STRONG: c_uint = 0;
pub const RETRO_RUMBLE_WEAK: c_uint = 1;

pub type retro_set_rumble_state_fn =
    unsafe extern "C" fn(port: c_uint, effect: c_uint, strength: u16) -> bool;

#[repr(C)]
pub struct retro_rumble_interface {
    pub set_rumble_state: retro_set_rumble_state_fn,
}

pub const RETRO_PIXEL_FORMAT_0RGB1555: c_uint = 0;
pub const RETRO_PIXEL_FORMAT_XRGB8888: c_uint = 1;
pub const RETRO_PIXEL_FORMAT_RGB565: c_uint = 2;

pub const RETRO_ENVIRONMENT_GET_OVERSCAN: c_uint = 2;
pub const RETRO_ENVIRONMENT_GET_CAN_DUPE: c_uint = 3;
pub const RETRO_ENVIRONMENT_SET_MESSAGE: c_uint = 6;
pub const RETRO_ENVIRONMENT_SHUTDOWN: c_uint = 7;
pub const RETRO_ENVIRONMENT_SET_PERFORMANCE_LEVEL: c_uint = 8;
pub const RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY: c_uint = 9;
pub const RETRO_ENVIRONMENT_SET_PIXEL_FORMAT: c_uint = 10;
pub const RETRO_ENVIRONMENT_SET_INPUT_DESCRIPTORS: c_uint = 11;
pub const RETRO_ENVIRONMENT_SET_DISK_CONTROL_INTERFACE: c_uint = 13;
pub const RETRO_ENVIRONMENT_SET_HW_RENDER: c_uint = 14;
pub const RETRO_ENVIRONMENT_GET_VARIABLE: c_uint = 15;
pub const RETRO_ENVIRONMENT_SET_VARIABLES: c_uint = 16;
pub const RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE: c_uint = 17;
pub const RETRO_ENVIRONMENT_SET_SUPPORT_NO_GAME: c_uint = 18;
pub const RETRO_ENVIRONMENT_GET_RUMBLE_INTERFACE: c_uint = 23;
pub const RETRO_ENVIRONMENT_GET_LOG_INTERFACE: c_uint = 27;
pub const RETRO_ENVIRONMENT_GET_CORE_ASSETS_DIRECTORY: c_uint = 30;
pub const RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY: c_uint = 31;
pub const RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO: c_uint = 32;
pub const RETRO_ENVIRONMENT_SET_CONTROLLER_INFO: c_uint = 35;
/// Base size / aspect only — the cheap half of SET_SYSTEM_AV_INFO, sent by
/// SwanStation whenever the displayed area changes (crop mode, PAL/NTSC).
pub const RETRO_ENVIRONMENT_SET_GEOMETRY: c_uint = 37;
pub const RETRO_ENVIRONMENT_GET_LANGUAGE: c_uint = 39;
pub const RETRO_ENVIRONMENT_GET_CURRENT_SOFTWARE_FRAMEBUFFER: c_uint = 40;
pub const RETRO_ENVIRONMENT_GET_VFS_INTERFACE: c_uint = 45;
pub const RETRO_ENVIRONMENT_GET_LED_INTERFACE: c_uint = 46;
pub const RETRO_ENVIRONMENT_GET_INPUT_BITMASKS: c_uint = 51;
pub const RETRO_ENVIRONMENT_GET_CORE_OPTIONS_VERSION: c_uint = 52;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS: c_uint = 53;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS_INTL: c_uint = 54;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS_DISPLAY: c_uint = 55;
pub const RETRO_ENVIRONMENT_GET_PREFERRED_HW_RENDER: c_uint = 56;
pub const RETRO_ENVIRONMENT_GET_DISK_CONTROL_INTERFACE_VERSION: c_uint = 57;
pub const RETRO_ENVIRONMENT_GET_MESSAGE_INTERFACE_VERSION: c_uint = 59;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2: c_uint = 67;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS_V2_INTL: c_uint = 68;
pub const RETRO_ENVIRONMENT_SET_CORE_OPTIONS_UPDATE_DISPLAY_CALLBACK: c_uint = 69;
pub const RETRO_ENVIRONMENT_SET_MESSAGE_EXT: c_uint = 60;
/// `int *` out — which kind of save-state operation is in progress. SwanStation
/// asks this from inside `retro_serialize` / `retro_unserialize`. It used to be
/// matched as SET_MESSAGE_EXT (which was wrongly numbered 72), so the host read
/// the core's stack int plus the 4 bytes next to it as a string pointer — the
/// "PS1 crashes on state load" bug, which fired whenever those bytes weren't 0.
pub const RETRO_ENVIRONMENT_GET_SAVESTATE_CONTEXT: c_uint = 72;
pub const RETRO_SAVESTATE_CONTEXT_NORMAL: c_int = 0;
/// Extended disc-control interface (adds set_initial_image, get_image_path,
/// get_image_label to the v1 callback set). SwanStation implements this.
pub const RETRO_ENVIRONMENT_SET_DISK_CONTROL_EXT_INTERFACE: c_uint = 58;

pub const RETRO_DEVICE_JOYPAD: c_uint = 1;
/// Dual-analog controller. Enabled via `set_controller_port_device(port, 5)`,
/// after which the core queries `input_state_cb(port, ANALOG, index, id)` for
/// stick axes and (on cores that support pressure) buttons.
pub const RETRO_DEVICE_ANALOG: c_uint = 5;

pub const RETRO_DEVICE_INDEX_ANALOG_LEFT: c_uint = 0;
pub const RETRO_DEVICE_INDEX_ANALOG_RIGHT: c_uint = 1;
/// Some cores (SwanStation is one) query digital buttons through ANALOG with
/// this index and the JOYPAD `id`, expecting an i16 pressure/state (0 or
/// ~32767 for a fully-pressed digital button). If we ignore this index, the
/// core reads all buttons as 0 and the game feels dead.
pub const RETRO_DEVICE_INDEX_ANALOG_BUTTON: c_uint = 2;
pub const RETRO_DEVICE_ID_ANALOG_X: c_uint = 0;
pub const RETRO_DEVICE_ID_ANALOG_Y: c_uint = 1;

/// The `SET_CORE_OPTIONS_V2` / `V2_INTL` commands were originally marked
/// experimental in libretro, so cores built against pre-2022 headers OR ~=
/// `(67 | 0x10000)`. env_cb strips these flag bits before dispatching so we
/// pick up either encoding.
pub const RETRO_ENVIRONMENT_EXPERIMENTAL: c_uint = 0x10000;
pub const RETRO_ENVIRONMENT_PRIVATE: c_uint = 0x20000;

pub const JOYPAD_B: c_uint = 0;
pub const JOYPAD_Y: c_uint = 1;
pub const JOYPAD_SELECT: c_uint = 2;
pub const JOYPAD_START: c_uint = 3;
pub const JOYPAD_UP: c_uint = 4;
pub const JOYPAD_DOWN: c_uint = 5;
pub const JOYPAD_LEFT: c_uint = 6;
pub const JOYPAD_RIGHT: c_uint = 7;
pub const JOYPAD_A: c_uint = 8;
pub const JOYPAD_X: c_uint = 9;
pub const JOYPAD_L: c_uint = 10;
pub const JOYPAD_R: c_uint = 11;
pub const JOYPAD_L2: c_uint = 12;
pub const JOYPAD_R2: c_uint = 13;
pub const JOYPAD_L3: c_uint = 14;
pub const JOYPAD_R3: c_uint = 15;

#[repr(C)]
pub struct retro_system_info {
    pub library_name: *const c_char,
    pub library_version: *const c_char,
    pub valid_extensions: *const c_char,
    pub need_fullpath: bool,
    pub block_extract: bool,
}

// ---- hardware rendering ----------------------------------------------------
// Context types a core may ask for. MARIN hosts the two desktop-GL ones (see
// psx/glhost.rs); Vulkan and D3D11 need their own negotiation interfaces, and
// declining them makes the core fall back to its software rasteriser rather
// than fail — exactly the behaviour we want for a backend we can't host.
pub const RETRO_HW_CONTEXT_NONE: c_uint = 0;
pub const RETRO_HW_CONTEXT_OPENGL: c_uint = 1;
pub const RETRO_HW_CONTEXT_OPENGLES2: c_uint = 2;
pub const RETRO_HW_CONTEXT_OPENGL_CORE: c_uint = 3;
pub const RETRO_HW_CONTEXT_OPENGLES3: c_uint = 4;
pub const RETRO_HW_CONTEXT_OPENGLES_VERSION: c_uint = 5;
pub const RETRO_HW_CONTEXT_VULKAN: c_uint = 6;
pub const RETRO_HW_CONTEXT_D3D11: c_uint = 7;

/// What `video_refresh_cb` receives instead of a pixel pointer when the frame
/// was drawn into the frontend's framebuffer: `(void*)-1`.
pub const RETRO_HW_FRAME_BUFFER_VALID: usize = usize::MAX;

pub type RetroHwContextResetFn = unsafe extern "C" fn();
pub type RetroHwGetCurrentFramebufferFn = unsafe extern "C" fn() -> usize;
pub type RetroProcAddressFn = unsafe extern "C" fn();
pub type RetroHwGetProcAddressFn =
    unsafe extern "C" fn(sym: *const c_char) -> Option<RetroProcAddressFn>;

/// Field order is load-bearing — the CORE writes this and we read it back, so
/// it has to match libretro.h exactly.
#[repr(C)]
pub struct retro_hw_render_callback {
    pub context_type: c_uint,
    /// Called by the frontend once the context exists, and again after a loss.
    pub context_reset: Option<RetroHwContextResetFn>,
    /// Filled in by the frontend: which FBO to draw this frame into.
    pub get_current_framebuffer: Option<RetroHwGetCurrentFramebufferFn>,
    /// Filled in by the frontend: how the core resolves its GL entry points.
    pub get_proc_address: Option<RetroHwGetProcAddressFn>,
    pub depth: bool,
    pub stencil: bool,
    /// GL's origin is bottom-left; a core that renders that way says so here.
    pub bottom_left_origin: bool,
    pub version_major: c_uint,
    pub version_minor: c_uint,
    pub cache_context: bool,
    pub context_destroy: Option<RetroHwContextResetFn>,
    pub debug_context: bool,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct retro_game_geometry {
    pub base_width: c_uint,
    pub base_height: c_uint,
    pub max_width: c_uint,
    pub max_height: c_uint,
    pub aspect_ratio: f32,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct retro_system_timing {
    pub fps: f64,
    pub sample_rate: f64,
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
pub struct retro_system_av_info {
    pub geometry: retro_game_geometry,
    pub timing: retro_system_timing,
}

#[repr(C)]
pub struct retro_game_info {
    pub path: *const c_char,
    pub data: *const c_void,
    pub size: usize,
    pub meta: *const c_char,
}

#[repr(C)]
pub struct retro_variable {
    pub key: *const c_char,
    pub value: *const c_char,
}

// ---- core options (v2) ----------------------------------------------------
// libretro caps values-per-option at 128 including the terminating {NULL,NULL};
// we walk the array until we see a NULL `value` pointer, so the cap is only a
// storage detail.
pub const RETRO_NUM_CORE_OPTION_VALUES_MAX: usize = 128;

#[repr(C)]
pub struct retro_core_option_value {
    pub value: *const c_char,
    pub label: *const c_char, // may be NULL — use `value` as the label
}

#[repr(C)]
pub struct retro_core_option_v2_category {
    pub key: *const c_char,
    pub desc: *const c_char,
    pub info: *const c_char,
}

#[repr(C)]
pub struct retro_core_option_v2_definition {
    pub key: *const c_char,
    pub desc: *const c_char,
    pub desc_categorized: *const c_char,
    pub info: *const c_char,
    pub info_categorized: *const c_char,
    pub category_key: *const c_char,
    pub values: [retro_core_option_value; RETRO_NUM_CORE_OPTION_VALUES_MAX],
    pub default_value: *const c_char,
}

#[repr(C)]
pub struct retro_core_options_v2 {
    pub categories: *mut retro_core_option_v2_category,
    pub definitions: *mut retro_core_option_v2_definition,
}

/// v2 localized variant — `us` is always non-NULL and carries the fallback
/// English strings we can parse; `local` is a translation the core supplies
/// for the user's language and may be NULL. Cores built with a translation
/// baked in typically call `SET_CORE_OPTIONS_V2_INTL` even for English users,
/// so a frontend that ignores this misses their whole option table.
#[repr(C)]
pub struct retro_core_options_v2_intl {
    pub us: *mut retro_core_options_v2,
    pub local: *mut retro_core_options_v2,
}

/// v1 layout (older cores) — same as v2 without categories/desc_categorized.
#[repr(C)]
pub struct retro_core_option_definition {
    pub key: *const c_char,
    pub desc: *const c_char,
    pub info: *const c_char,
    pub values: [retro_core_option_value; RETRO_NUM_CORE_OPTION_VALUES_MAX],
    pub default_value: *const c_char,
}

/// v1 localized variant — analogous to v2 INTL.
#[repr(C)]
pub struct retro_core_options_intl {
    pub us: *mut retro_core_option_definition,
    pub local: *mut retro_core_option_definition,
}

// ---- OSD messages ---------------------------------------------------------
// Cores routinely surface status text ("BIOS loaded", "Cheat applied",
// "Disk swap failed") through these. Ignoring them removes a whole layer of
// user-visible feedback; a two-line handler pipes each into MARIN's toast().

#[repr(C)]
pub struct retro_message {
    pub msg: *const c_char,
    pub frames: c_uint,
}

/// SET_MESSAGE_EXT payload — SwanStation prefers this over plain SET_MESSAGE.
/// Only `msg` is surfaced; MARIN's toast has its own display timing and
/// severity styling, so `duration`, `priority`, `level`, `target`, `type`,
/// `progress` are read but unused.
#[repr(C)]
pub struct retro_message_ext {
    pub msg: *const c_char,
    pub duration: c_uint,
    pub priority: c_uint,
    pub level: c_uint,
    pub target: c_uint,
    pub kind: c_uint,
    pub progress: i8,
}

// ---- disc-control interface (multi-disc PS1 games) ------------------------
// SwanStation exposes these callbacks so the frontend can eject the emulated
// CD tray and swap discs mid-run — the way real PS1 games like Final Fantasy
// VII or Metal Gear Solid ask the player to do between disc 1 and disc 2.

pub type retro_set_eject_state_fn = unsafe extern "C" fn(ejected: bool) -> bool;
pub type retro_get_eject_state_fn = unsafe extern "C" fn() -> bool;
pub type retro_get_image_index_fn = unsafe extern "C" fn() -> c_uint;
pub type retro_set_image_index_fn = unsafe extern "C" fn(index: c_uint) -> bool;
pub type retro_get_num_images_fn = unsafe extern "C" fn() -> c_uint;
pub type retro_replace_image_index_fn =
    unsafe extern "C" fn(index: c_uint, info: *const retro_game_info) -> bool;
pub type retro_add_image_index_fn = unsafe extern "C" fn() -> bool;
pub type retro_set_initial_image_fn =
    unsafe extern "C" fn(index: c_uint, path: *const c_char) -> bool;
pub type retro_get_image_path_fn =
    unsafe extern "C" fn(index: c_uint, path: *mut c_char, len: usize) -> bool;
pub type retro_get_image_label_fn =
    unsafe extern "C" fn(index: c_uint, label: *mut c_char, len: usize) -> bool;

/// v1 disk-control callback set. `Option` for each fn pointer so a NULL slot
/// (the core hasn't wired it) is None instead of an invalid function call.
#[repr(C)]
pub struct retro_disk_control_callback {
    pub set_eject_state: Option<retro_set_eject_state_fn>,
    pub get_eject_state: Option<retro_get_eject_state_fn>,
    pub get_image_index: Option<retro_get_image_index_fn>,
    pub set_image_index: Option<retro_set_image_index_fn>,
    pub get_num_images: Option<retro_get_num_images_fn>,
    pub replace_image_index: Option<retro_replace_image_index_fn>,
    pub add_image_index: Option<retro_add_image_index_fn>,
}

/// v2/ext — same as v1 plus three query helpers so the frontend can name each
/// disc in the UI ("Диск 1 из 3 · Spyro-D2.chd" etc.).
#[repr(C)]
pub struct retro_disk_control_ext_callback {
    pub set_eject_state: Option<retro_set_eject_state_fn>,
    pub get_eject_state: Option<retro_get_eject_state_fn>,
    pub get_image_index: Option<retro_get_image_index_fn>,
    pub set_image_index: Option<retro_set_image_index_fn>,
    pub get_num_images: Option<retro_get_num_images_fn>,
    pub replace_image_index: Option<retro_replace_image_index_fn>,
    pub add_image_index: Option<retro_add_image_index_fn>,
    pub set_initial_image: Option<retro_set_initial_image_fn>,
    pub get_image_path: Option<retro_get_image_path_fn>,
    pub get_image_label: Option<retro_get_image_label_fn>,
}

// ---- controller-info (SET_CONTROLLER_INFO) --------------------------------
// The core lists every controller "device" it supports per port, with its
// subclass id — that's how we find SwanStation's actual DualShock id (which
// is a SUBCLASS(ANALOG, N) value, not plain RETRO_DEVICE_ANALOG=5).

#[repr(C)]
pub struct retro_controller_description {
    pub desc: *const c_char,
    pub id: c_uint,
}

#[repr(C)]
pub struct retro_controller_info {
    pub types: *const retro_controller_description,
    pub num_types: c_uint,
}

pub type retro_environment_t = unsafe extern "C" fn(cmd: c_uint, data: *mut c_void) -> bool;
pub type retro_video_refresh_t =
    unsafe extern "C" fn(data: *const c_void, width: c_uint, height: c_uint, pitch: usize);
pub type retro_audio_sample_t = unsafe extern "C" fn(left: i16, right: i16);
pub type retro_audio_sample_batch_t =
    unsafe extern "C" fn(data: *const i16, frames: usize) -> usize;
pub type retro_input_poll_t = unsafe extern "C" fn();
pub type retro_input_state_t =
    unsafe extern "C" fn(port: c_uint, device: c_uint, index: c_uint, id: c_uint) -> i16;

/// Exports we resolve from the core DLL. Everything the session ever calls
/// lives on this vtable — nothing hits the raw symbol lookup after startup.
pub struct CoreVtable {
    pub set_environment: unsafe extern "C" fn(retro_environment_t),
    pub set_video_refresh: unsafe extern "C" fn(retro_video_refresh_t),
    pub set_audio_sample: unsafe extern "C" fn(retro_audio_sample_t),
    pub set_audio_sample_batch: unsafe extern "C" fn(retro_audio_sample_batch_t),
    pub set_input_poll: unsafe extern "C" fn(retro_input_poll_t),
    pub set_input_state: unsafe extern "C" fn(retro_input_state_t),
    pub init: unsafe extern "C" fn(),
    pub deinit: unsafe extern "C" fn(),
    pub api_version: unsafe extern "C" fn() -> c_uint,
    pub get_system_info: unsafe extern "C" fn(*mut retro_system_info),
    pub get_system_av_info: unsafe extern "C" fn(*mut retro_system_av_info),
    pub set_controller_port_device: unsafe extern "C" fn(c_uint, c_uint),
    pub reset: unsafe extern "C" fn(),
    pub run: unsafe extern "C" fn(),
    pub load_game: unsafe extern "C" fn(*const retro_game_info) -> bool,
    pub unload_game: unsafe extern "C" fn(),
    pub serialize_size: unsafe extern "C" fn() -> usize,
    pub serialize: unsafe extern "C" fn(*mut c_void, usize) -> bool,
    pub unserialize: unsafe extern "C" fn(*const c_void, usize) -> bool,
    pub cheat_reset: unsafe extern "C" fn(),
    pub cheat_set: unsafe extern "C" fn(index: c_uint, enabled: bool, code: *const c_char),
    /// Console RAM, for watching what the GAME thinks is happening rather than
    /// what it sounds like. Returns a pointer into the core's live memory (not a
    /// copy) and its length; both are only valid while the game is loaded, and
    /// `data` is null for cores or memory ids that expose nothing.
    pub get_memory_data: unsafe extern "C" fn(id: c_uint) -> *mut c_void,
    pub get_memory_size: unsafe extern "C" fn(id: c_uint) -> usize,
}

/// `RETRO_MEMORY_SYSTEM_RAM` — the console's work RAM. On the NES that is the
/// 2 KB at $0000-$07FF, which is where a cheat's `AAAA:VV` address points.
pub const RETRO_MEMORY_SYSTEM_RAM: c_uint = 2;

pub fn load_vtable(lib: &libloading::Library) -> Result<CoreVtable, libloading::Error> {
    unsafe {
        Ok(CoreVtable {
            set_environment: *lib.get::<unsafe extern "C" fn(retro_environment_t)>(
                b"retro_set_environment",
            )?,
            set_video_refresh: *lib.get::<unsafe extern "C" fn(retro_video_refresh_t)>(
                b"retro_set_video_refresh",
            )?,
            set_audio_sample: *lib.get::<unsafe extern "C" fn(retro_audio_sample_t)>(
                b"retro_set_audio_sample",
            )?,
            set_audio_sample_batch: *lib
                .get::<unsafe extern "C" fn(retro_audio_sample_batch_t)>(
                    b"retro_set_audio_sample_batch",
                )?,
            set_input_poll: *lib.get::<unsafe extern "C" fn(retro_input_poll_t)>(
                b"retro_set_input_poll",
            )?,
            set_input_state: *lib.get::<unsafe extern "C" fn(retro_input_state_t)>(
                b"retro_set_input_state",
            )?,
            init: *lib.get::<unsafe extern "C" fn()>(b"retro_init")?,
            deinit: *lib.get::<unsafe extern "C" fn()>(b"retro_deinit")?,
            api_version: *lib.get::<unsafe extern "C" fn() -> c_uint>(b"retro_api_version")?,
            get_system_info: *lib
                .get::<unsafe extern "C" fn(*mut retro_system_info)>(b"retro_get_system_info")?,
            get_system_av_info: *lib
                .get::<unsafe extern "C" fn(*mut retro_system_av_info)>(
                    b"retro_get_system_av_info",
                )?,
            set_controller_port_device: *lib
                .get::<unsafe extern "C" fn(c_uint, c_uint)>(b"retro_set_controller_port_device")?,
            reset: *lib.get::<unsafe extern "C" fn()>(b"retro_reset")?,
            run: *lib.get::<unsafe extern "C" fn()>(b"retro_run")?,
            load_game: *lib
                .get::<unsafe extern "C" fn(*const retro_game_info) -> bool>(b"retro_load_game")?,
            unload_game: *lib.get::<unsafe extern "C" fn()>(b"retro_unload_game")?,
            serialize_size: *lib.get::<unsafe extern "C" fn() -> usize>(b"retro_serialize_size")?,
            serialize: *lib
                .get::<unsafe extern "C" fn(*mut c_void, usize) -> bool>(b"retro_serialize")?,
            unserialize: *lib
                .get::<unsafe extern "C" fn(*const c_void, usize) -> bool>(b"retro_unserialize")?,
            cheat_reset: *lib.get::<unsafe extern "C" fn()>(b"retro_cheat_reset")?,
            cheat_set: *lib
                .get::<unsafe extern "C" fn(c_uint, bool, *const c_char)>(b"retro_cheat_set")?,
            get_memory_data: *lib
                .get::<unsafe extern "C" fn(c_uint) -> *mut c_void>(b"retro_get_memory_data")?,
            get_memory_size: *lib
                .get::<unsafe extern "C" fn(c_uint) -> usize>(b"retro_get_memory_size")?,
        })
    }
}
