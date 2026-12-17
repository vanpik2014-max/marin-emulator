//! OpenGL host for the PS1 core's hardware renderer.
//!
//! SwanStation can rasterise on the GPU, and that is the only way to get what
//! RetroArch users take for granted: internal resolution above 1x, MSAA, texture
//! filtering. Those are not post-processing — the core has to DRAW at 1280×960
//! for 4x to mean anything, which it will only do when the frontend hands it a
//! graphics context. MARIN declined that until now, so PS1 ran on the software
//! rasteriser at a fixed 1x.
//!
//! libretro's contract for this is small: we answer SET_HW_RENDER with two
//! function pointers, then before every frame the core asks
//! `get_current_framebuffer()` for an FBO to draw into and resolves its GL
//! entry points through `get_proc_address()`. After `retro_run` the picture is
//! in our FBO rather than in a memory buffer, so `video_refresh_cb` reads it
//! back and the rest of MARIN — the JS frame pump, the crop, the WebGL filter —
//! carries on unchanged.
//!
//! Why WGL by hand rather than a windowing crate: the context has to live on the
//! emulator thread inside a process whose event loop belongs to Tauri, and
//! `windows` is already in the dependency tree. Adding winit/glutin next to
//! Tauri's own tao would be a heavier answer to a ~200-line question.
//!
//! The context is created on, and stays current on, the `psx-core` thread —
//! the one that calls `retro_run`. GL contexts are thread-affine, so nothing
//! here may be touched from anywhere else.
#![cfg(windows)]

use std::ffi::{c_void, CStr, CString};
use std::ptr;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HMODULE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC, HDC};
use windows::Win32::Graphics::OpenGL::{
    wglCreateContext, wglDeleteContext, wglGetProcAddress, wglMakeCurrent, ChoosePixelFormat,
    SetPixelFormat, HGLRC, PFD_DEPTH_DONTCARE, PFD_DOUBLEBUFFER, PFD_DRAW_TO_WINDOW,
    PFD_MAIN_PLANE, PFD_SUPPORT_OPENGL, PFD_TYPE_RGBA, PIXELFORMATDESCRIPTOR,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress, LoadLibraryW};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, CS_OWNDC, HMENU,
    WINDOW_EX_STYLE, WNDCLASSW, WS_POPUP,
};

// ---- the slice of GL we call ourselves --------------------------------------
// Everything the CORE needs it resolves through get_proc_address; these are only
// what the host itself uses to own an FBO and read it back. The GL 1.1 entry
// points come straight from opengl32.dll, the FBO ones are extensions and must
// be resolved through wglGetProcAddress.
const GL_FRAMEBUFFER: u32 = 0x8D40;
const GL_COLOR_ATTACHMENT0: u32 = 0x8CE0;
const GL_DEPTH_STENCIL_ATTACHMENT: u32 = 0x821A;
const GL_RENDERBUFFER: u32 = 0x8D41;
const GL_DEPTH24_STENCIL8: u32 = 0x88F0;
const GL_FRAMEBUFFER_COMPLETE: u32 = 0x8CD5;
const GL_TEXTURE_2D: u32 = 0x0DE1;
const GL_RGBA: u32 = 0x1908;
const GL_RGBA8: u32 = 0x8058;
const GL_UNSIGNED_BYTE: u32 = 0x1401;
const GL_TEXTURE_MIN_FILTER: u32 = 0x2801;
const GL_TEXTURE_MAG_FILTER: u32 = 0x2800;
const GL_LINEAR: i32 = 0x2601;
const GL_VERSION: u32 = 0x1F02;
const GL_RENDERER: u32 = 0x1F01;
const GL_PACK_ALIGNMENT: u32 = 0x0D05;
// Asynchronous readback: glReadPixels into a buffer object returns without
// waiting for the GPU, and the data is picked up a frame later.
const GL_PIXEL_PACK_BUFFER: u32 = 0x88EB;
const GL_STREAM_READ: u32 = 0x88E1;
const GL_READ_ONLY: u32 = 0x88B8;
// Resolve pass: the core's frame is scaled down to what the window can actually
// show — and flipped on the way — before it is read back.
const GL_READ_FRAMEBUFFER: u32 = 0x8CA8;
const GL_DRAW_FRAMEBUFFER: u32 = 0x8CA9;
const GL_COLOR_BUFFER_BIT: u32 = 0x4000;

type GlGenFramebuffers = unsafe extern "system" fn(n: i32, ids: *mut u32);
type GlBindFramebuffer = unsafe extern "system" fn(target: u32, fb: u32);
type GlFramebufferTexture2D =
    unsafe extern "system" fn(target: u32, attachment: u32, textarget: u32, tex: u32, level: i32);
type GlGenRenderbuffers = unsafe extern "system" fn(n: i32, ids: *mut u32);
type GlBindRenderbuffer = unsafe extern "system" fn(target: u32, rb: u32);
type GlRenderbufferStorage =
    unsafe extern "system" fn(target: u32, internalformat: u32, w: i32, h: i32);
type GlFramebufferRenderbuffer =
    unsafe extern "system" fn(target: u32, attachment: u32, rbtarget: u32, rb: u32);
type GlCheckFramebufferStatus = unsafe extern "system" fn(target: u32) -> u32;
type GlDeleteFramebuffers = unsafe extern "system" fn(n: i32, ids: *const u32);
type GlDeleteRenderbuffers = unsafe extern "system" fn(n: i32, ids: *const u32);

type GlGenTextures = unsafe extern "system" fn(n: i32, ids: *mut u32);
type GlBindTexture = unsafe extern "system" fn(target: u32, tex: u32);
type GlTexImage2D = unsafe extern "system" fn(
    target: u32,
    level: i32,
    internalformat: i32,
    w: i32,
    h: i32,
    border: i32,
    format: u32,
    ty: u32,
    pixels: *const c_void,
);
type GlTexParameteri = unsafe extern "system" fn(target: u32, pname: u32, param: i32);
type GlDeleteTextures = unsafe extern "system" fn(n: i32, ids: *const u32);
type GlReadPixels = unsafe extern "system" fn(
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    format: u32,
    ty: u32,
    pixels: *mut c_void,
);
type GlPixelStorei = unsafe extern "system" fn(pname: u32, param: i32);
type GlGetString = unsafe extern "system" fn(name: u32) -> *const u8;
type GlGetError = unsafe extern "system" fn() -> u32;

type GlBlitFramebuffer = unsafe extern "system" fn(
    src_x0: i32,
    src_y0: i32,
    src_x1: i32,
    src_y1: i32,
    dst_x0: i32,
    dst_y0: i32,
    dst_x1: i32,
    dst_y1: i32,
    mask: u32,
    filter: u32,
);

type GlGenBuffers = unsafe extern "system" fn(n: i32, ids: *mut u32);
type GlBindBuffer = unsafe extern "system" fn(target: u32, buf: u32);
type GlBufferData =
    unsafe extern "system" fn(target: u32, size: isize, data: *const c_void, usage: u32);
type GlMapBuffer = unsafe extern "system" fn(target: u32, access: u32) -> *mut c_void;
type GlUnmapBuffer = unsafe extern "system" fn(target: u32) -> u8;
type GlDeleteBuffers = unsafe extern "system" fn(n: i32, ids: *const u32);

/// The buffer-object calls the async path needs. Kept apart from `Gl` because
/// they are optional: a driver without them (or a context too old) simply gets
/// the synchronous readback instead of failing to start.
struct GlPbo {
    gen_buffers: GlGenBuffers,
    bind_buffer: GlBindBuffer,
    buffer_data: GlBufferData,
    map_buffer: GlMapBuffer,
    unmap_buffer: GlUnmapBuffer,
    delete_buffers: GlDeleteBuffers,
}

struct Gl {
    gen_framebuffers: GlGenFramebuffers,
    bind_framebuffer: GlBindFramebuffer,
    framebuffer_texture_2d: GlFramebufferTexture2D,
    gen_renderbuffers: GlGenRenderbuffers,
    bind_renderbuffer: GlBindRenderbuffer,
    renderbuffer_storage: GlRenderbufferStorage,
    framebuffer_renderbuffer: GlFramebufferRenderbuffer,
    check_framebuffer_status: GlCheckFramebufferStatus,
    delete_framebuffers: GlDeleteFramebuffers,
    delete_renderbuffers: GlDeleteRenderbuffers,
    gen_textures: GlGenTextures,
    bind_texture: GlBindTexture,
    tex_image_2d: GlTexImage2D,
    tex_parameteri: GlTexParameteri,
    delete_textures: GlDeleteTextures,
    read_pixels: GlReadPixels,
    pixel_storei: GlPixelStorei,
    get_string: GlGetString,
    get_error: GlGetError,
    blit_framebuffer: GlBlitFramebuffer,
}

/// Resolve a GL symbol the way a GL loader must on Windows: modern entry points
/// live behind wglGetProcAddress (per-context), everything from GL 1.1 only in
/// opengl32.dll itself.
unsafe fn gl_proc(module: HMODULE, name: &str) -> Option<*const c_void> {
    let c = CString::new(name).ok()?;
    let pcstr = windows::core::PCSTR(c.as_ptr() as *const u8);
    if let Some(p) = wglGetProcAddress(pcstr) {
        return Some(p as *const c_void);
    }
    GetProcAddress(module, pcstr).map(|p| p as *const c_void)
}

macro_rules! load {
    ($module:expr, $name:literal) => {
        match gl_proc($module, $name) {
            Some(p) => std::mem::transmute(p),
            None => return Err(format!("GL: не нашёлся {}", $name)),
        }
    };
}

impl Gl {
    unsafe fn load(module: HMODULE) -> Result<Self, String> {
        Ok(Self {
            gen_framebuffers: load!(module, "glGenFramebuffers"),
            bind_framebuffer: load!(module, "glBindFramebuffer"),
            framebuffer_texture_2d: load!(module, "glFramebufferTexture2D"),
            gen_renderbuffers: load!(module, "glGenRenderbuffers"),
            bind_renderbuffer: load!(module, "glBindRenderbuffer"),
            renderbuffer_storage: load!(module, "glRenderbufferStorage"),
            framebuffer_renderbuffer: load!(module, "glFramebufferRenderbuffer"),
            check_framebuffer_status: load!(module, "glCheckFramebufferStatus"),
            delete_framebuffers: load!(module, "glDeleteFramebuffers"),
            delete_renderbuffers: load!(module, "glDeleteRenderbuffers"),
            gen_textures: load!(module, "glGenTextures"),
            bind_texture: load!(module, "glBindTexture"),
            tex_image_2d: load!(module, "glTexImage2D"),
            tex_parameteri: load!(module, "glTexParameteri"),
            delete_textures: load!(module, "glDeleteTextures"),
            read_pixels: load!(module, "glReadPixels"),
            pixel_storei: load!(module, "glPixelStorei"),
            get_string: load!(module, "glGetString"),
            get_error: load!(module, "glGetError"),
            blit_framebuffer: load!(module, "glBlitFramebuffer"),
        })
    }
}

impl GlPbo {
    /// None when any of the calls is missing — the caller then stays on the
    /// synchronous path rather than treating it as a failure to start.
    unsafe fn load(module: HMODULE) -> Option<Self> {
        Some(Self {
            gen_buffers: std::mem::transmute(gl_proc(module, "glGenBuffers")?),
            bind_buffer: std::mem::transmute(gl_proc(module, "glBindBuffer")?),
            buffer_data: std::mem::transmute(gl_proc(module, "glBufferData")?),
            map_buffer: std::mem::transmute(gl_proc(module, "glMapBuffer")?),
            unmap_buffer: std::mem::transmute(gl_proc(module, "glUnmapBuffer")?),
            delete_buffers: std::mem::transmute(gl_proc(module, "glDeleteBuffers")?),
        })
    }
}

// ---- the host ---------------------------------------------------------------

/// A GL context plus the render target the core draws into.
pub struct GlHost {
    hwnd: HWND,
    hdc: HDC,
    ctx: HGLRC,
    opengl32: HMODULE,
    gl: Gl,
    fbo: u32,
    color: u32,
    depth: u32,
    width: i32,
    height: i32,
    /// The core's own words for what it's running on, for the log line.
    pub renderer: String,

    // ---- asynchronous readback -------------------------------------------
    // Two buffer objects used in turn: this frame's glReadPixels goes into one
    // while the one issued LAST frame is mapped and copied out. By then the DMA
    // has long finished, so the copy costs a memcpy instead of a pipeline stall
    // — which is the entire difference between 4x being playable and not.
    //
    // The cost is one frame of latency on the picture. That is the standard
    // trade every emulator frontend makes here, and it beats spending a quarter
    // of the frame budget waiting for the GPU.
    pbo: Option<GlPbo>,
    pbo_ids: [u32; 2],
    pbo_size: usize,
    /// Which buffer holds a readback still in flight, and at what size.
    pending: Option<(usize, i32, i32)>,
    next_pbo: usize,

    // ---- resolve target ---------------------------------------------------
    // Everything the core draws is blitted through this before being read back.
    // Two jobs in one GPU pass:
    //   • scale down to what the window can show. At 4x the core renders about
    //     11 MB per frame and every byte would otherwise cross the IPC into the
    //     WebView; shrinking first is the difference between a smooth 4x and a
    //     stuttering one — and it doubles as downsampling antialiasing, so the
    //     picture gets BETTER, not worse.
    //   • flip vertically, which GL does for free by swapping the destination
    //     rectangle. That replaces a row-by-row copy of the whole frame on the
    //     CPU.
    resolve_fbo: u32,
    resolve_tex: u32,
    resolve_w: i32,
    resolve_h: i32,

    // GL error codes already written to the log this session. A broken frame
    // (e.g. MSAA at a scale the driver won't resolve) errors on every frame, so
    // logging each code once is the difference between a named cause and 60
    // identical lines a second.
    logged_gl_errors: std::collections::HashSet<u32>,
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    DefWindowProcW(hwnd, msg, w, l)
}

impl GlHost {
    /// Create a hidden window, a GL context on it, and an FBO of `width`×`height`.
    ///
    /// The window never shows: it exists because WGL has no way to make a
    /// context without a device context, and a device context needs an HWND.
    /// All drawing goes to the FBO, never to this window's back buffer.
    pub unsafe fn create(width: i32, height: i32) -> Result<Self, String> {
        let hinstance = GetModuleHandleW(None).map_err(|e| format!("GetModuleHandle: {e}"))?;
        let class_name: Vec<u16> = "MarinPsxGl\0".encode_utf16().collect();

        // CS_OWNDC: the DC must stay valid for the life of the context.
        let wc = WNDCLASSW {
            style: CS_OWNDC,
            lpfnWndProc: Some(wndproc),
            hInstance: hinstance.into(),
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        // A second launch re-registers the same class; that failure is expected
        // and harmless, so the result is deliberately not checked.
        RegisterClassW(&wc);

        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_name.as_ptr()),
            PCWSTR(class_name.as_ptr()),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            Some(HMENU(ptr::null_mut())),
            Some(hinstance.into()),
            None,
        )
        .map_err(|e| format!("CreateWindowEx: {e}"))?;

        let hdc = GetDC(Some(hwnd));
        if hdc.is_invalid() {
            let _ = DestroyWindow(hwnd);
            return Err("GetDC вернул пустой контекст устройства".into());
        }

        let pfd = PIXELFORMATDESCRIPTOR {
            nSize: std::mem::size_of::<PIXELFORMATDESCRIPTOR>() as u16,
            nVersion: 1,
            dwFlags: PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER,
            iPixelType: PFD_TYPE_RGBA,
            cColorBits: 32,
            // Depth/stencil live on the FBO's own renderbuffer, not here.
            dwLayerMask: PFD_DEPTH_DONTCARE.0,
            iLayerType: PFD_MAIN_PLANE.0 as u8,
            ..Default::default()
        };
        let format = ChoosePixelFormat(hdc, &pfd);
        if format == 0 {
            return Err("ChoosePixelFormat не подобрал формат".into());
        }
        SetPixelFormat(hdc, format, &pfd).map_err(|e| format!("SetPixelFormat: {e}"))?;

        let ctx = wglCreateContext(hdc).map_err(|e| format!("wglCreateContext: {e}"))?;
        wglMakeCurrent(hdc, ctx).map_err(|e| format!("wglMakeCurrent: {e}"))?;

        let opengl32 = LoadLibraryW(PCWSTR(
            "opengl32.dll\0".encode_utf16().collect::<Vec<u16>>().as_ptr(),
        ))
        .map_err(|e| format!("LoadLibrary(opengl32): {e}"))?;

        let gl = Gl::load(opengl32)?;

        let renderer = {
            let v = (gl.get_string)(GL_VERSION);
            let r = (gl.get_string)(GL_RENDERER);
            let s = |p: *const u8| -> String {
                if p.is_null() {
                    "?".into()
                } else {
                    CStr::from_ptr(p as *const i8).to_string_lossy().into_owned()
                }
            };
            format!("{} ({})", s(r), s(v))
        };

        let pbo = GlPbo::load(opengl32);
        if pbo.is_none() {
            eprintln!("[psx gl] буферные объекты недоступны — считывание будет синхронным");
        }

        let mut host = Self {
            hwnd,
            hdc,
            ctx,
            opengl32,
            gl,
            fbo: 0,
            color: 0,
            depth: 0,
            width: 0,
            height: 0,
            renderer,
            pbo,
            pbo_ids: [0, 0],
            pbo_size: 0,
            pending: None,
            next_pbo: 0,
            resolve_fbo: 0,
            resolve_tex: 0,
            resolve_w: 0,
            resolve_h: 0,
            logged_gl_errors: std::collections::HashSet::new(),
        };
        host.alloc_target(width, height)?;
        eprintln!(
            "[psx gl] контекст создан: {} | FBO {}×{}",
            host.renderer, width, height
        );
        Ok(host)
    }

    /// (Re)allocate the colour texture + depth/stencil buffer the core draws to.
    unsafe fn alloc_target(&mut self, width: i32, height: i32) -> Result<(), String> {
        let gl = &self.gl;
        if self.fbo != 0 {
            (gl.delete_framebuffers)(1, &self.fbo);
            (gl.delete_textures)(1, &self.color);
            (gl.delete_renderbuffers)(1, &self.depth);
        }

        let mut fbo = 0u32;
        (gl.gen_framebuffers)(1, &mut fbo);
        (gl.bind_framebuffer)(GL_FRAMEBUFFER, fbo);

        let mut color = 0u32;
        (gl.gen_textures)(1, &mut color);
        (gl.bind_texture)(GL_TEXTURE_2D, color);
        (gl.tex_image_2d)(
            GL_TEXTURE_2D,
            0,
            GL_RGBA8 as i32,
            width,
            height,
            0,
            GL_RGBA,
            GL_UNSIGNED_BYTE,
            ptr::null(),
        );
        (gl.tex_parameteri)(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        (gl.tex_parameteri)(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        (gl.framebuffer_texture_2d)(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, color, 0);

        let mut depth = 0u32;
        (gl.gen_renderbuffers)(1, &mut depth);
        (gl.bind_renderbuffer)(GL_RENDERBUFFER, depth);
        (gl.renderbuffer_storage)(GL_RENDERBUFFER, GL_DEPTH24_STENCIL8, width, height);
        (gl.framebuffer_renderbuffer)(
            GL_FRAMEBUFFER,
            GL_DEPTH_STENCIL_ATTACHMENT,
            GL_RENDERBUFFER,
            depth,
        );

        // Adopted before the completeness check on purpose: the objects exist
        // either way, and the old ones have already been deleted — leaving the
        // fields pointing at those deleted names would hand the core a dangling
        // FBO id, i.e. draw into the hidden 1×1 window. Better to own an
        // incomplete target and say so.
        self.fbo = fbo;
        self.color = color;
        self.depth = depth;
        self.width = width;
        self.height = height;

        let status = (gl.check_framebuffer_status)(GL_FRAMEBUFFER);
        if status != GL_FRAMEBUFFER_COMPLETE {
            return Err(format!("FBO неполный (status 0x{status:X})"));
        }
        Ok(())
    }

    /// How big the core's render target currently is. The caller compares it
    /// with the size the core is actually drawing at — anything larger is being
    /// clipped, see `ensure_size`.
    pub fn target_size(&self) -> (i32, i32) {
        (self.width, self.height)
    }

    /// Grow the target when the core asks for more than it currently has. The
    /// core picks its own size from the resolution scale, and that can change
    /// WITHIN a game — «Чёткость картинки» is applied to the running core — as
    /// well as between games without a session restart.
    pub unsafe fn ensure_size(&mut self, width: i32, height: i32) -> Result<(), String> {
        if width <= self.width && height <= self.height {
            return Ok(());
        }
        let w = width.max(self.width);
        let h = height.max(self.height);
        eprintln!("[psx gl] цель рендера растёт до {w}×{h}");
        self.alloc_target(w, h)
    }

    /// What `get_current_framebuffer` hands the core.
    pub fn framebuffer(&self) -> usize {
        self.fbo as usize
    }

    /// Pull `width`×`height` pixels out of the FBO as RGBA rows, top row first.
    ///
    /// `flip` comes from the core's `bottom_left_origin`: GL's origin is at the
    /// bottom, so a core drawing the GL way produces rows in the opposite order
    /// to what a canvas wants, and they are reversed during the copy rather than
    /// in a second pass. This readback is the price of keeping the picture
    /// inside the WebView — and the thing to watch as the resolution scale goes
    /// up, since it grows with the square of it.
    /// Size the resolve target to `cap` while keeping the frame's proportions.
    /// A cap of zero (nothing told us how big the window is yet) means 1:1.
    fn resolve_size(w: i32, h: i32, cap: (i32, i32)) -> (i32, i32) {
        let (cap_w, cap_h) = cap;
        if cap_w <= 0 || cap_h <= 0 || (w <= cap_w && h <= cap_h) {
            return (w, h);
        }
        // Scale by whichever axis is tighter; never scale UP, that would only
        // move work around without adding detail.
        let sx = cap_w as f64 / w as f64;
        let sy = cap_h as f64 / h as f64;
        let s = sx.min(sy).min(1.0);
        (((w as f64 * s) as i32).max(1), ((h as f64 * s) as i32).max(1))
    }

    /// Blit the core's frame into the resolve target, scaling and flipping in
    /// one GPU pass. Returns the size that ended up there.
    unsafe fn resolve(&mut self, w: i32, h: i32, flip: bool, cap: (i32, i32)) -> (i32, i32) {
        let (tw, th) = Self::resolve_size(w, h, cap);
        let gl = &self.gl;

        if self.resolve_fbo == 0 || self.resolve_w != tw || self.resolve_h != th {
            if self.resolve_fbo != 0 {
                (gl.delete_framebuffers)(1, &self.resolve_fbo);
                (gl.delete_textures)(1, &self.resolve_tex);
            }
            let mut fbo = 0u32;
            (gl.gen_framebuffers)(1, &mut fbo);
            (gl.bind_framebuffer)(GL_FRAMEBUFFER, fbo);
            let mut tex = 0u32;
            (gl.gen_textures)(1, &mut tex);
            (gl.bind_texture)(GL_TEXTURE_2D, tex);
            (gl.tex_image_2d)(
                GL_TEXTURE_2D,
                0,
                GL_RGBA8 as i32,
                tw,
                th,
                0,
                GL_RGBA,
                GL_UNSIGNED_BYTE,
                ptr::null(),
            );
            (gl.tex_parameteri)(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
            (gl.tex_parameteri)(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
            (gl.framebuffer_texture_2d)(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
            self.resolve_fbo = fbo;
            self.resolve_tex = tex;
            self.resolve_w = tw;
            self.resolve_h = th;
            if tw != w || th != h {
                eprintln!("[psx gl] уменьшение перед считыванием: {w}×{h} -> {tw}×{th}");
            }
        }

        (gl.bind_framebuffer)(GL_READ_FRAMEBUFFER, self.fbo);
        (gl.bind_framebuffer)(GL_DRAW_FRAMEBUFFER, self.resolve_fbo);
        // Swapping the destination's Y edges is the flip: no CPU pass over the
        // frame, the driver does it as part of the same blit.
        let (dy0, dy1) = if flip { (th, 0) } else { (0, th) };
        (gl.blit_framebuffer)(0, 0, w, h, 0, dy0, tw, dy1, GL_COLOR_BUFFER_BIT, GL_LINEAR as u32);
        (gl.bind_framebuffer)(GL_FRAMEBUFFER, self.resolve_fbo);
        (tw, th)
    }

    /// Returns false when nothing was written — the async path has no picture to
    /// give on its very first frame, and on the frame after a resolution change.
    /// The caller keeps showing what it already had.
    ///
    /// `cap` is the size the picture is actually displayed at, in device pixels;
    /// anything larger is scaled down before it leaves the GPU.
    pub unsafe fn read_frame(
        &mut self,
        width: i32,
        height: i32,
        flip: bool,
        cap: (i32, i32),
        out: &mut Vec<u8>,
    ) -> Option<(u32, u32)> {
        let (w, h) = (width.min(self.width), height.min(self.height));
        if w <= 0 || h <= 0 {
            return None;
        }
        // Drain whatever the CORE left in the error queue while drawing this
        // frame — before we add any of our own. This is the only place a failed
        // MSAA resolve or an out-of-range render surfaces: the core swallows its
        // own glGetError, so if its frame came out blank/untextured, the reason
        // is sitting here. Logged once per code (see the field) so a per-frame
        // failure names itself instead of flooding.
        self.drain_gl_errors("после кадра ядра");
        // After this the frame lives in the resolve target, already the right
        // way up — so the readback below never flips anything itself.
        let (tw, th) = self.resolve(w, h, flip, cap);
        self.drain_gl_errors("после resolve");
        let ok = if self.pbo.is_some() {
            self.read_frame_async(tw, th, out)
        } else {
            self.read_frame_sync(tw, th, out);
            true
        };
        ok.then_some((tw as u32, th as u32))
    }

    /// Empty the GL error queue, logging each distinct code once with `tag`.
    /// Quiet on a healthy frame; on a broken one it names the failure (e.g.
    /// GL_OUT_OF_MEMORY when an MSAA target won't allocate, GL_INVALID_OPERATION
    /// when a multisample resolve is mis-sized) exactly once instead of 60×/s.
    unsafe fn drain_gl_errors(&mut self, tag: &str) {
        for _ in 0..8 {
            let e = (self.gl.get_error)();
            if e == 0 {
                break;
            }
            if self.logged_gl_errors.insert(e) {
                let name = match e {
                    0x0500 => "GL_INVALID_ENUM",
                    0x0501 => "GL_INVALID_VALUE",
                    0x0502 => "GL_INVALID_OPERATION",
                    0x0503 => "GL_STACK_OVERFLOW",
                    0x0504 => "GL_STACK_UNDERFLOW",
                    0x0505 => "GL_OUT_OF_MEMORY",
                    0x0506 => "GL_INVALID_FRAMEBUFFER_OPERATION",
                    _ => "?",
                };
                eprintln!("[psx gl] GL-ошибка ({tag}): 0x{e:X} {name}");
            }
        }
    }

    /// The straightforward path: ask for the pixels and wait for them. Kept for
    /// drivers without buffer objects. Reads the resolve target, which is
    /// already the right way up.
    unsafe fn read_frame_sync(&self, w: i32, h: i32, out: &mut Vec<u8>) {
        let gl = &self.gl;
        let need = (w as usize) * 4 * h as usize;
        if out.len() != need {
            out.resize(need, 0);
        }
        (gl.pixel_storei)(GL_PACK_ALIGNMENT, 1);
        (gl.read_pixels)(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, out.as_mut_ptr() as *mut c_void);
        let err = (gl.get_error)();
        if err != 0 {
            eprintln!("[psx gl] glReadPixels: ошибка 0x{err:X}");
        }
    }

    /// Issue this frame's readback, then collect the one issued last frame.
    unsafe fn read_frame_async(&mut self, w: i32, h: i32, out: &mut Vec<u8>) -> bool {
        let gl = &self.gl;
        let pbo = self.pbo.as_ref().unwrap();
        let stride = (w as usize) * 4;
        let need = stride * h as usize;

        // A size change invalidates whatever is still in flight: it was captured
        // at the old geometry and would be copied out with the new stride.
        if self.pbo_size != need {
            if self.pbo_ids[0] == 0 {
                (pbo.gen_buffers)(2, self.pbo_ids.as_mut_ptr());
            }
            for id in self.pbo_ids {
                (pbo.bind_buffer)(GL_PIXEL_PACK_BUFFER, id);
                (pbo.buffer_data)(GL_PIXEL_PACK_BUFFER, need as isize, ptr::null(), GL_STREAM_READ);
            }
            self.pbo_size = need;
            self.pending = None;
            self.next_pbo = 0;
        }

        (gl.pixel_storei)(GL_PACK_ALIGNMENT, 1);

        // Start the transfer into this frame's buffer. With a buffer bound, the
        // last argument is an OFFSET into it, not a pointer — and the call
        // returns immediately.
        let issue = self.next_pbo;
        (pbo.bind_buffer)(GL_PIXEL_PACK_BUFFER, self.pbo_ids[issue]);
        (gl.read_pixels)(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, ptr::null_mut());

        // Collect the previous one.
        let mut filled = false;
        if let Some((slot, pw, ph)) = self.pending.take() {
            let pstride = (pw as usize) * 4;
            let pneed = pstride * ph as usize;
            (pbo.bind_buffer)(GL_PIXEL_PACK_BUFFER, self.pbo_ids[slot]);
            let mapped = (pbo.map_buffer)(GL_PIXEL_PACK_BUFFER, GL_READ_ONLY);
            if !mapped.is_null() {
                if out.len() != pneed {
                    out.resize(pneed, 0);
                }
                out.copy_from_slice(std::slice::from_raw_parts(mapped as *const u8, pneed));
                filled = true;
            }
            (pbo.unmap_buffer)(GL_PIXEL_PACK_BUFFER);
        }

        (pbo.bind_buffer)(GL_PIXEL_PACK_BUFFER, 0);
        self.pending = Some((issue, w, h));
        self.next_pbo ^= 1;

        let err = (gl.get_error)();
        if err != 0 {
            eprintln!("[psx gl] считывание: ошибка 0x{err:X}");
        }
        filled
    }

    /// Resolve a GL entry point for the CORE. Same rules as our own loader.
    pub unsafe fn proc_address(&self, name: &CStr) -> Option<*const c_void> {
        gl_proc(self.opengl32, &name.to_string_lossy())
    }
}

impl Drop for GlHost {
    fn drop(&mut self) {
        unsafe {
            if let (Some(pbo), true) = (self.pbo.as_ref(), self.pbo_ids[0] != 0) {
                (pbo.delete_buffers)(2, self.pbo_ids.as_ptr());
            }
            if self.fbo != 0 {
                (self.gl.delete_framebuffers)(1, &self.fbo);
                (self.gl.delete_textures)(1, &self.color);
                (self.gl.delete_renderbuffers)(1, &self.depth);
            }
            let _ = wglMakeCurrent(HDC(ptr::null_mut()), HGLRC(ptr::null_mut()));
            let _ = wglDeleteContext(self.ctx);
            ReleaseDC(Some(self.hwnd), self.hdc);
            let _ = DestroyWindow(self.hwnd);
        }
        eprintln!("[psx gl] контекст закрыт");
    }
}
