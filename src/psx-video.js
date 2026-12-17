// Rendering for the native PS1 path — the piece that lets PlayStation have the
// same picture filters as every other console in MARIN.
//
// Everywhere else the filter runs inside the emulator: EmulatorJS' cores carry
// RetroArch's own shader stage, so picking one is a call into the core. PS1 has
// no such stage to borrow. Rust owns the emulator, hands JS a raw RGBA frame per
// `video_refresh_cb`, and JS used to `putImageData` it into a 2D canvas — a path
// with nowhere to put a shader, and one that also left the upscale to the
// browser's default (blurry) stretch.
//
// So the blit moves to WebGL, and with it comes a small runner for libretro's
// GLSL format. That format is simple enough to host directly:
//
//   • one file holds both stages, split by `#if defined(VERTEX)` / `FRAGMENT`,
//     so each is compiled from the same source with the matching #define;
//   • the shaders carry their own GLES/desktop compatibility macros, keyed on
//     `__VERSION__` — compiled as GLSL ES 1.00 (what `__VERSION__ == 100`
//     selects) they take the `varying` / `texture2D` / `gl_FragColor` branch,
//     which is exactly what WebGL wants;
//   • the uniform and attribute names are fixed by the format (MVPMatrix,
//     Texture, InputSize…), so binding them needs no preset parsing.
//
// Two liberties are taken deliberately. `#version` lines are stripped (xbr-lv2
// opens with `#version 130`, meaningless in WebGL — RetroArch strips them too),
// and `#pragma parameter` uniforms are left undefined, which makes the shaders
// fall through to their own baked-in defaults instead of reading zeros.
//
// A filter may also be a CHAIN — several passes, each drawing into a buffer the
// next one samples (libretro's multi-pass presets; shaders.js holds the ones
// MARIN ships). It is what fixed-ratio scalers need to be any good: HQ2x and
// HQ4x were written to double or quadruple a frame, so they get a buffer at
// exactly that size and a second pass carries it to the window. A single file is
// simply a chain of one, so there is one path here and no special case for it.
//
// One thing the format asks for that a single texture cannot give is HISTORY:
// `PrevTexture` is the frame before this one, and a shader that samples it
// (mix_frames — the answer to the flickering sprites both cartridge consoles use
// for transparency) needs the last upload kept alive rather than overwritten.
// So the frame lives in a PAIR of textures used in turn: the new one is bound as
// `Texture`, the one it didn't overwrite as `PrevTexture`. Costs one upload a
// frame either way, which is what it cost before.
//
// The 2D path stays as the fallback: no WebGL, or a shader that won't compile,
// and PS1 still draws — just without a filter.
import { fetchShaderChain } from './shaders.js';

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;

/**
 * Tell the backend how big the picture is really shown.
 *
 * Only the hardware-rendered PS1 path acts on it, and there it matters a lot:
 * the core can be drawing at 4x internal resolution — ~11 MB a frame — and
 * every byte of that would otherwise be read back and pushed through the IPC
 * only for the canvas to shrink it here. Scaling down on the GPU instead costs
 * nothing and doubles as antialiasing.
 */
function reportOutputSize(w, h) {
  if (!invoke) return;
  invoke('psx_set_output_size', { width: w, height: h })
    .catch(() => { /* no session yet, or a build without the hardware path */ });
}

// A shader that does nothing but sample the frame. Used for «Без фильтра» so the
// pipeline (and therefore the sizing, the crop and the aspect box) is identical
// whether or not a filter is on — the only difference is which program is bound.
// Written with the same `__VERSION__` guards the libretro shaders use, so it
// compiles under both dialects the builder tries (see buildProgram).
const PASSTHROUGH = `
#if __VERSION__ >= 130
#define COMPAT_IN in
#define COMPAT_OUT out
#define COMPAT_TEXTURE texture
#else
#define COMPAT_IN attribute
#define COMPAT_OUT varying
#define COMPAT_TEXTURE texture2D
#endif

#if defined(VERTEX)
COMPAT_IN vec4 VertexCoord;
COMPAT_IN vec4 TexCoord;
uniform mat4 MVPMatrix;
COMPAT_OUT vec2 tc;
void main() {
  gl_Position = MVPMatrix * VertexCoord;
  tc = TexCoord.xy;
}
#elif defined(FRAGMENT)
#ifdef GL_ES
precision mediump float;
#endif
uniform sampler2D Texture;
#if __VERSION__ >= 130
in vec2 tc;
out vec4 FragColor;
#else
varying vec2 tc;
#define FragColor gl_FragColor
#endif
void main() {
  FragColor = COMPAT_TEXTURE(Texture, tc);
}
#endif
`;

const IDENTITY = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);

// Clip-space quad as a triangle strip, with texture coords whose V axis is
// already flipped: row 0 of the upload is the TOP of the frame, and GL's origin
// is the bottom. Doing it here rather than via UNPACK_FLIP_Y_WEBGL keeps the
// behaviour identical for typed-array uploads across drivers.
const QUAD_POS = new Float32Array([
  -1, -1, 0, 1,
   1, -1, 0, 1,
  -1,  1, 0, 1,
   1,  1, 0, 1,
]);
const QUAD_TEX = new Float32Array([
  0, 1, 0, 0,
  1, 1, 0, 0,
  0, 0, 0, 0,
  1, 0, 0, 0,
]);
// The same quad upside down, used to draw INTO a pass buffer.
//
// Every texture a shader can sample here — the frame, its history, an earlier
// pass's output — has to store the picture the same way up, or a shader that
// reads two of them at once composes one against the other's mirror image.
// (2xbr-lv1-c's second pass does exactly that: it samples `Original` alongside
// what pass 0 made of it.) The frame arrives top row first, so that is the
// convention, and a pass buffer joins it by being drawn into flipped: GL's first
// row is the BOTTOM of what it draws, so writing the picture upside down puts
// the top row first, exactly like the upload. Sampling is then the same for all
// of them, and only the last pass — the one going to the screen — is drawn the
// right way up.
const QUAD_POS_FLIP = new Float32Array([
  -1,  1, 0, 1,
   1,  1, 0, 1,
  -1, -1, 0, 1,
   1, -1, 0, 1,
]);

// Two ceilings, because they are two different costs.
//
// MAX_READBACK caps what the hardware-rendered PS1 path is asked to hand back:
// every one of those pixels is read out of the GPU and pushed through the IPC
// sixty times a second (see reportCap), so the number is a bandwidth budget.
// It also caps a chain's intermediate buffers, which are GPU memory.
//
// MAX_CANVAS caps the drawing buffer — the picture itself — and is deliberately
// larger. It used to be the same 2560, and on a 4K screen that was the ceiling
// doing harm rather than good: the filter ran at 2560 and the browser then
// stretched THAT to 3840 with its own bilinear, i.e. every sharp-pixel and
// scanline filter was resampled by the one thing it exists to avoid. Drawing at
// the screen's own resolution costs GPU time on the heaviest CRT shaders and
// nothing at all on the rest — and «CRT lite» is in the menu for exactly the
// machine where that matters.
const MAX_READBACK = 2560;
const MAX_CANVAS = 3840;

// Where the "which shaders compile here" answer is remembered (see probeShaders).
const PROBE_KEY = 'seg.psx.shaderProbe';

/** Enough to notice that the GPU or driver changed — a probe result from the
 *  old one may be wrong on the new. The debug extension is the precise answer
 *  and is normally available in WebView2; VENDOR/VERSION is the fallback. */
function fingerprint(gl) {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) return String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL));
  } catch { /* blocked by the browser — fall through */ }
  return String(gl.getParameter(gl.VENDOR)) + ' ' + String(gl.getParameter(gl.VERSION));
}

// How far back a pass may reach with PassPrevN. Eight covers every chain worth
// hosting here (ScaleFX, the deepest, reaches five) and keeps the lookup below
// to a fixed, one-off cost at build time rather than a string per frame.
const MAX_PREV = 8;

/** The PassPrevN uniform slots a program declares, indexed 1..MAX_PREV. Most
 *  shaders declare none, and an absent one is simply never bound. */
function prevLocations(gl, prog) {
  const out = [];
  for (let k = 1; k <= MAX_PREV; k++) {
    out[k] = {
      tex: gl.getUniformLocation(prog, `PassPrev${k}Texture`),
      texSize: gl.getUniformLocation(prog, `PassPrev${k}TextureSize`),
      inSize: gl.getUniformLocation(prog, `PassPrev${k}InputSize`),
    };
  }
  return out;
}

function compile(gl, type, source, errors) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    errors.push(gl.getShaderInfoLog(sh));
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

/**
 * Compile one libretro GLSL file into a program, or null if it won't build.
 *
 * Two dialects are tried, because the collection needs both. The shaders carry
 * `#if __VERSION__ >= 130` branches, and which branch is CORRECT depends on the
 * shader: xbr-lv2 uses `mat4x3`, a type GLSL ES 1.00 does not have (hence its
 * `#version 130` line), so it only builds on the modern branch — while an older
 * ES2-era shader with no guards at all only builds on the legacy one. Asking
 * WebGL2 for ES 3.00 first and falling back to ES 1.00 covers both without
 * having to classify shaders by hand.
 */
function buildProgram(gl, source, name) {
  // Both stages come from the same text; the #define picks which half survives
  // preprocessing. Upstream's own #version line goes first — it names a desktop
  // GLSL version that means nothing here, and the directive must be ours.
  const body = source.replace(/^[ \t]*#version[^\n]*$/gm, '');
  const isGl2 = typeof WebGL2RenderingContext !== 'undefined'
    && gl instanceof WebGL2RenderingContext;
  const dialects = isGl2 ? ['#version 300 es\n', ''] : [''];

  const errors = [];
  let prog = null;
  for (const header of dialects) {
    const vs = compile(gl, gl.VERTEX_SHADER, header + '#define VERTEX\n' + body, errors);
    if (!vs) continue;
    const fs = compile(gl, gl.FRAGMENT_SHADER, header + '#define FRAGMENT\n' + body, errors);
    if (!fs) { gl.deleteShader(vs); continue; }

    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (gl.getProgramParameter(p, gl.LINK_STATUS)) { prog = p; break; }
    errors.push(gl.getProgramInfoLog(p));
    gl.deleteProgram(p);
  }
  if (!prog) {
    console.warn(`MARIN: шейдер ${name} не собрался\n` + errors.join('\n'));
    return null;
  }

  return {
    prog,
    attrs: {
      // COLOR is the per-vertex tint the Cg-era shaders multiply into their
      // output. Unset attributes read (0,0,0,1) — i.e. a black picture — so it
      // is always fed a constant white below.
      vertex: gl.getAttribLocation(prog, 'VertexCoord'),
      tex: gl.getAttribLocation(prog, 'TexCoord'),
      color: gl.getAttribLocation(prog, 'COLOR'),
    },
    uniforms: {
      mvp: gl.getUniformLocation(prog, 'MVPMatrix'),
      // `Texture` is the modern name; the shaders ported from Cg (xbr among
      // them) still call their sampler `decal`. Whichever exists gets unit 0.
      texture: gl.getUniformLocation(prog, 'Texture'),
      decal: gl.getUniformLocation(prog, 'decal'),
      // The frame before this one, on unit 1. Absent from every shader in the
      // collection but mix_frames — and leaving it unbound is not harmless: an
      // unset sampler reads unit 0, so the 50:50 blend would be the frame mixed
      // with itself, i.e. a filter that quietly does nothing.
      prevTexture: gl.getUniformLocation(prog, 'PrevTexture'),
      // The frame as the core sent it, on unit 2 — what a later pass in a chain
      // asks for when it needs the original alongside what the pass before it
      // made of it. Bound with its sizes or not at all: a shader that reads
      // OrigTexture and gets a zero OrigTextureSize divides by it.
      origTexture: gl.getUniformLocation(prog, 'OrigTexture'),
      origTextureSize: gl.getUniformLocation(prog, 'OrigTextureSize'),
      origInputSize: gl.getUniformLocation(prog, 'OrigInputSize'),
      // PassPrevN: the output N passes back, counting the original frame as the
      // last step (so PassPrev1 is this pass's own input, and PassPrev<i+1> is
      // the frame). A chain is not a pipeline of one value — ScaleFX's third
      // pass wants what its FIRST pass produced, and its last wants the
      // untouched frame — and without these it renders black.
      passPrev: prevLocations(gl, prog),
      inputSize: gl.getUniformLocation(prog, 'InputSize'),
      textureSize: gl.getUniformLocation(prog, 'TextureSize'),
      outputSize: gl.getUniformLocation(prog, 'OutputSize'),
      frameCount: gl.getUniformLocation(prog, 'FrameCount'),
      frameDirection: gl.getUniformLocation(prog, 'FrameDirection'),
    },
  };
}

/** The plain 2D blitter — MARIN's behaviour before this module, kept whole as
 *  the fallback. Canvas is sized in SOURCE pixels and CSS does the scaling. */
function create2dRenderer(canvas) {
  // `desynchronized` lets the blit skip the webview compositor's extra buffered
  // frame — up to ~1 frame less input-to-photon latency, which is the whole
  // point on the native cores where the game thread, the input pump and this
  // present loop are three unsynced 60 Hz cycles. Safe here: nothing reads the
  // canvas back (thumbnails come from the Rust framebuffer via psx_pull_frame).
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = false;
  let image = null;
  let lastW = 0;
  let lastH = 0;

  return {
    kind: '2d',
    supportsShaders: false,
    setShader: async () => false,
    probeShaders: async () => [],
    setAspect() { /* nothing is read back on this path */ },
    resize() { /* the canvas follows the source, not the window */ },
    draw(px, w, h, crop) {
      const shown = Math.max(1, h - crop.top - crop.bottom);
      if (canvas.width !== w || canvas.height !== shown) {
        canvas.width = w;
        canvas.height = shown;
        ctx.imageSmoothingEnabled = false;
      }
      if (!image || lastW !== w || lastH !== h) {
        image = ctx.createImageData(w, h);
        lastW = w;
        lastH = h;
      }
      image.data.set(px);
      // Negative offset: the trimmed rows land above the canvas and are clipped.
      ctx.putImageData(image, 0, -crop.top);
    },
    dispose() {},
  };
}

/**
 * WebGL blitter with a libretro-GLSL filter stage.
 *
 * Unlike the 2D path the drawing buffer is sized to the DISPLAYED box, not to
 * the frame: a filter has to run at output resolution to do anything at all
 * (sharp-bilinear compares the two sizes, a CRT draws scanlines per output
 * pixel). The source size still reaches the shader — as InputSize/TextureSize,
 * which is how it knows what it is upscaling.
 */
function createGlRenderer(canvas) {
  // `desynchronized`: same latency win as the 2D path — bypass the compositor's
  // extra buffered frame. preserveDrawingBuffer is already off, so nothing here
  // depends on the canvas holding its contents between frames.
  const opts = { alpha: false, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: false, powerPreference: 'high-performance',
    desynchronized: true };
  const gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts);
  if (!gl) return null;

  const passthrough = buildProgram(gl, PASSTHROUGH, 'passthrough');
  if (!passthrough) return null;

  const posBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_POS, gl.STATIC_DRAW);
  const texBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, texBuf);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_TEX, gl.STATIC_DRAW);
  const posBufFlip = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, posBufFlip);
  gl.bufferData(gl.ARRAY_BUFFER, QUAD_POS_FLIP, gl.STATIC_DRAW);

  // Two frames kept alive at once: `frames[cur]` is what just arrived, the other
  // one is what a shader gets as PrevTexture. They swap every draw, so neither
  // is ever the one being overwritten while it is being read.
  const frames = [gl.createTexture(), gl.createTexture()];
  for (const t of frames) {
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }
  let cur = 0;

  /** A half-float render target, or null where this GPU/driver has none. WebGL2
   *  needs the extension enabled before RGBA16F becomes renderable; WebGL1 has
   *  its own pair of extensions and its own enum for the type. */
  const floatFmt = (() => {
    const isGl2 = typeof WebGL2RenderingContext !== 'undefined'
      && gl instanceof WebGL2RenderingContext;
    if (isGl2) {
      return gl.getExtension('EXT_color_buffer_float')
        ? { internal: gl.RGBA16F, type: gl.HALF_FLOAT } : null;
    }
    const half = gl.getExtension('OES_texture_half_float');
    if (!half || !gl.getExtension('WEBGL_color_buffer_float')) return null;
    return { internal: gl.RGBA, type: half.HALF_FLOAT_OES };
  })();

  // The passes in use, in order. Never empty: with no filter picked it holds the
  // passthrough program alone, so the sizing, the crop and the aspect box are
  // identical whether or not a filter is on — the only difference is which
  // program is bound. `keep` marks the one program that outlives a shader change.
  const PLAIN = [{ built: passthrough, linear: false, scale: null, keep: true }];
  let chain = PLAIN;
  let linear = false;            // how the frame textures are sampled
  let texW = 0;
  let texH = 0;
  let frame = 0;

  // Re-fitting the drawing buffer needs the element's real size, and reading
  // that forces a layout flush — not something to do 60 times a second. An
  // observer flags it instead, so the measurement happens only on the frames
  // where the box actually moved (window resize, fullscreen, aspect toggle).
  let needsResize = true;
  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { needsResize = true; })
    : null;
  if (observer) observer.observe(canvas);

  /**
   * Tell the backend how large a frame is worth reading back.
   *
   * Computed from the STAGE and the chosen aspect MODE — never from the canvas.
   *
   * The canvas is the obvious thing to measure, and it is a trap. Its size comes
   * from the picture's aspect, and that aspect is corrected by the black bars
   * MARIN trims off the frame — so measuring it closes a loop: a different
   * readback size shifts where the bars are measured, which reshapes the canvas,
   * which changes the readback again. That loop is not theoretical; it oscillated
   * every single frame (1600×750 ↔ 1472×690) until the input was changed to
   * something the frame cannot influence.
   *
   * So: the stage (window-driven) narrowed by the aspect the player picked
   * (a constant — 4:3, or the whole stage for «растянуть»). The bar correction
   * can make the real box a little wider than that, which HEADROOM covers
   * without letting the actual measurement back in.
   *
   * Quantised on top, because every distinct value reallocates a texture and an
   * FBO on the GL side and a few pixels of layout drift must not cost that.
   */
  const CAP_QUANTUM = 64;
  const CAP_HEADROOM = 1.15;  // covers the widening from a trimmed black bar
  let aspect = null;          // ratio the player chose; null = fill the stage
  let lastCap = '';
  function reportCap() {
    const stage = (canvas.parentElement || canvas).getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const stageW = stage.width * dpr;
    const stageH = stage.height * dpr;
    let w = stageW;
    let h = stageH;
    if (aspect) {
      // The same letterbox fit the CSS does. Headroom goes on the width alone:
      // trimming a black bar makes the picture WIDER for the same height, never
      // taller — the stage's height is the ceiling either way.
      w = Math.min(Math.min(stageW, stageH * aspect) * CAP_HEADROOM, stageW);
      h = Math.min(stageH, stageW / aspect);
    }
    const step = (v) => Math.min(MAX_READBACK, Math.max(CAP_QUANTUM,
      Math.ceil(v / CAP_QUANTUM) * CAP_QUANTUM));
    const key = step(w) + 'x' + step(h);
    if (key === lastCap) return;
    lastCap = key;
    reportOutputSize(step(w), step(h));
  }

  function setFilter(useLinear) {
    if (linear === useLinear) return;
    linear = useLinear;
    const mode = useLinear ? gl.LINEAR : gl.NEAREST;
    for (const t of frames) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mode);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mode);
    }
  }

  /**
   * The buffer a non-final pass draws into, sized `w`×`h` and sampled the way
   * the NEXT pass asked for (upstream's filter_linearN describes how a pass
   * reads its input, so it lands on the texture feeding it).
   *
   * Returns null when the GPU won't give us a complete framebuffer — the caller
   * then drops back to the plain blit rather than drawing into nothing.
   */
  function ensureTarget(pass, w, h, nextLinear) {
    if (!pass.fbo) {
      pass.fbo = gl.createFramebuffer();
      pass.tex = gl.createTexture();
      pass.w = 0;
      pass.h = 0;
      pass.inLinear = null;
    }
    if (pass.w !== w || pass.h !== h) {
      gl.bindTexture(gl.TEXTURE_2D, pass.tex);
      // `float` passes do not carry a picture: ScaleFX's first two passes pack
      // edge metrics into the channels, and eight bits of [0,1] quantise that
      // into a black screen. A half-float target keeps them. Where the GPU
      // hasn't got one the chain is refused outright (see floatOk) rather than
      // shown as the mush an 8-bit buffer makes of it.
      if (pass.float && floatFmt) {
        gl.texImage2D(gl.TEXTURE_2D, 0, floatFmt.internal, w, h, 0, gl.RGBA, floatFmt.type, null);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      pass.inLinear = null;   // the parameters above were just reset
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pass.tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!ok) {
        console.warn('MARIN: не вышло сделать буфер прохода ' + w + '×' + h);
        return null;
      }
      pass.w = w;
      pass.h = h;
    }
    if (pass.inLinear !== nextLinear) {
      const mode = nextLinear ? gl.LINEAR : gl.NEAREST;
      gl.bindTexture(gl.TEXTURE_2D, pass.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mode);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mode);
      pass.inLinear = nextLinear;
    }
    return pass.fbo;
  }

  /** Can this GPU run the chain at all? A chain whose passes hand each other
   *  packed data needs somewhere to put it — without a half-float target the
   *  honest answer is no, so the picker leaves it out instead of offering a
   *  filter that renders black. */
  function floatOk(passes) {
    return !!floatFmt || !passes.some((p) => p.float);
  }

  /** Give back everything the loaded filter holds. The passthrough program is
   *  marked `keep` and survives — it is the fallback, not part of any filter. */
  function disposeChain() {
    for (const pass of chain) {
      if (!pass.keep) gl.deleteProgram(pass.built.prog);
      if (pass.fbo) gl.deleteFramebuffer(pass.fbo);
      if (pass.tex) gl.deleteTexture(pass.tex);
    }
    chain = PLAIN;
  }

  /**
   * One pass: bind its program, its inputs and the sizes it reasons about.
   *
   * `history[i]` is what pass `i` reads — the frame for pass 0, the pass before
   * it for everyone else — so the whole chain so far is addressable, which is
   * what PassPrevN needs. `toScreen` picks which way up it is drawn (see
   * QUAD_POS_FLIP).
   */
  function drawPass(pass, history, index, outW, outH, toScreen) {
    const p = pass.built;
    const src = history[index];
    const inW = src.w;
    const inH = src.h;
    const input = src.tex;
    gl.useProgram(p.prog);
    gl.viewport(0, 0, outW, outH);

    if (p.attrs.vertex >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, toScreen ? posBuf : posBufFlip);
      gl.enableVertexAttribArray(p.attrs.vertex);
      gl.vertexAttribPointer(p.attrs.vertex, 4, gl.FLOAT, false, 0, 0);
    }
    if (p.attrs.tex >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, texBuf);
      gl.enableVertexAttribArray(p.attrs.tex);
      gl.vertexAttribPointer(p.attrs.tex, 4, gl.FLOAT, false, 0, 0);
    }
    if (p.attrs.color >= 0) {
      gl.disableVertexAttribArray(p.attrs.color);
      gl.vertexAttrib4f(p.attrs.color, 1, 1, 1, 1);
    }

    if (p.uniforms.mvp) gl.uniformMatrix4fv(p.uniforms.mvp, false, IDENTITY);
    if (p.uniforms.texture) gl.uniform1i(p.uniforms.texture, 0);
    if (p.uniforms.decal) gl.uniform1i(p.uniforms.decal, 0);
    if (p.uniforms.inputSize) gl.uniform2f(p.uniforms.inputSize, inW, inH);
    if (p.uniforms.textureSize) gl.uniform2f(p.uniforms.textureSize, inW, inH);
    if (p.uniforms.outputSize) gl.uniform2f(p.uniforms.outputSize, outW, outH);
    // Animated shaders (the CRT beam ones) count frames rather than seconds.
    if (p.uniforms.frameCount) gl.uniform1i(p.uniforms.frameCount, frame & 0xffff);
    if (p.uniforms.frameDirection) gl.uniform1i(p.uniforms.frameDirection, 1);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input);
    // The two extra samplers are bound only when the shader named them — one
    // texture unit less to leave dangling for everything that didn't.
    if (p.uniforms.prevTexture) {
      gl.uniform1i(p.uniforms.prevTexture, 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, frames[cur ^ 1]);
    }
    if (p.uniforms.origTexture) {
      gl.uniform1i(p.uniforms.origTexture, 2);
      if (p.uniforms.origTextureSize) gl.uniform2f(p.uniforms.origTextureSize, texW, texH);
      if (p.uniforms.origInputSize) gl.uniform2f(p.uniforms.origInputSize, texW, texH);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, frames[cur]);
    }
    // Everything further back this pass asked for, one unit each from 3 up.
    // Only what it declared: in practice that is one or two textures, never the
    // whole history.
    let unit = 3;
    for (let k = 1; k <= MAX_PREV && k <= index + 1; k++) {
      const slot = p.uniforms.passPrev[k];
      const back = history[index + 1 - k];
      if (!slot || !slot.tex || !back) continue;
      gl.uniform1i(slot.tex, unit);
      if (slot.texSize) gl.uniform2f(slot.texSize, back.w, back.h);
      if (slot.inSize) gl.uniform2f(slot.inSize, back.w, back.h);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, back.tex);
      unit++;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  return {
    kind: 'gl',
    supportsShaders: true,

    /** Load and bind `key`, or drop back to the plain blit when key is falsy.
     *  Returns false if the filter could not be built — the caller then knows
     *  the picture is unfiltered and can say so. A chain is all-or-nothing: one
     *  pass that won't compile means the filter isn't the one that was asked
     *  for, so none of it is used. */
    async setShader(key) {
      if (!key) {
        disposeChain();
        setFilter(false);
        // Same reason as below: a new chain must not read the old one's textures.
        texW = 0;
        texH = 0;
        return true;
      }
      const loaded = await fetchShaderChain(key);
      if (!loaded || !floatOk(loaded)) return false;
      const built = [];
      for (const pass of loaded) {
        const prog = buildProgram(gl, pass.source, key);
        if (!prog) {
          for (const done of built) gl.deleteProgram(done.built.prog);
          return false;
        }
        built.push({
          built: prog, linear: pass.linear, scale: pass.scale, float: pass.float,
        });
      }
      disposeChain();
      chain = built;
      setFilter(!!chain[0].linear);
      // The chain that is about to read the frame textures is a different one, so
      // the textures it will read are re-created rather than updated in place.
      //
      // It is not tidiness: a texture carries whatever the previous chain left
      // in it — including a filter that mixes the frame with the one before it
      // (PrevTexture). One chain's leftovers are not the next chain's input, and
      // a frame drawn from them is not the frame the player picked a filter
      // for: the picture came apart into pieces while the menu kept saying which
      // filter was on. A fresh texture costs one upload of the same frame — the
      // picture the player is looking at anyway — and leaves nothing to inherit.
      texW = 0;
      texH = 0;
      return true;
    },

    /** The shape the player chose for the picture: a ratio, or null for
     *  «растянуть». It is one of the two inputs to the readback cap, so the
     *  toolbar's aspect button has to say when it changes. */
    setAspect(ratio) {
      aspect = ratio || null;
      lastCap = '';   // the shape changed; re-report even at the same stage size
      reportCap();
    },

    /**
     * Which of `keys` this GPU can actually build. Compiles each and throws the
     * program away — the point is the answer, not the program.
     *
     * The picker uses it so a filter that cannot run never appears in the menu.
     * That matters because the shader collection is not uniform: most of it is
     * written for GLES and builds anywhere, while a few (xbr-lv2, crt-geom) need
     * desktop GLSL features WebGL has no dialect for.
     *
     * Compiling the whole collection costs the better part of a second, which is
     * why the answer is cached. It can only change when the GPU/driver changes
     * or the shader list does, so both are part of the cache key; anything else
     * (a new game, a new session) reuses it.
     */
    async probeShaders(keys) {
      const stamp = fingerprint(gl) + '|' + keys.join(',');
      try {
        const hit = JSON.parse(localStorage.getItem(PROBE_KEY) || 'null');
        if (hit && hit.stamp === stamp && Array.isArray(hit.ok)) return hit.ok;
      } catch { /* unreadable cache — just measure again */ }

      const ok = [];
      for (const key of keys) {
        const loaded = await fetchShaderChain(key);
        if (!loaded || !floatOk(loaded)) continue;
        // Every pass has to build, for the same reason setShader insists on it:
        // a chain missing a pass is a different filter, not a lesser one.
        const built = [];
        for (const pass of loaded) {
          const prog = buildProgram(gl, pass.source, key);
          if (!prog) break;
          built.push(prog);
        }
        for (const prog of built) gl.deleteProgram(prog.prog);
        if (built.length === loaded.length) ok.push(key);
      }
      try { localStorage.setItem(PROBE_KEY, JSON.stringify({ stamp, ok })); }
      catch { /* full disk — we just re-probe next time */ }
      return ok;
    },

    /** Match the drawing buffer to the box CSS gave the canvas. Callers may
     *  fire this freely — without a pending resize it returns immediately. */
    resize(force) {
      if (!force && !needsResize) return;
      needsResize = false;
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.min(MAX_CANVAS, Math.round(rect.width * dpr)));
      const h = Math.max(1, Math.min(MAX_CANVAS, Math.round(rect.height * dpr)));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      reportCap();
    },

    draw(px, w, h, crop) {
      const shown = Math.max(1, h - crop.top - crop.bottom);
      // Rows are contiguous, and the crop only ever trims whole rows, so the
      // visible part of the frame is one subarray — no per-pixel copying to
      // hand the shader exactly what should be on screen.
      const from = crop.top * w * 4;
      const view = px.subarray(from, from + shown * w * 4);

      this.resize();
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      if (texW !== w || texH !== shown) {
        // A new video mode: both textures are reallocated and BOTH get this
        // frame. The alternative is a history texture still holding the old
        // resolution, which a blend would show as one torn frame every time a
        // game changes mode.
        for (const t of frames) {
          gl.bindTexture(gl.TEXTURE_2D, t);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, shown, 0, gl.RGBA, gl.UNSIGNED_BYTE, view);
        }
        texW = w;
        texH = shown;
      } else {
        // Into the texture that is NOT about to be read as PrevTexture.
        cur ^= 1;
        gl.bindTexture(gl.TEXTURE_2D, frames[cur]);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, shown, gl.RGBA, gl.UNSIGNED_BYTE, view);
      }

      frame++;
      // Walk the chain: every pass but the last draws into its own buffer, and
      // the last one draws where it always did — the canvas. With a single-file
      // filter (or none) the loop runs once and does exactly what it used to.
      const last = chain.length - 1;
      // What each pass reads, grown as the chain runs: the frame first, then
      // every pass's output. A pass reaching further back (PassPrevN) indexes
      // into this same list.
      const history = [{ tex: frames[cur], w, h: shown }];
      for (let i = 0; i <= last; i++) {
        const pass = chain[i];
        if (i === last) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          drawPass(pass, history, i, canvas.width, canvas.height, true);
          break;
        }
        // `scale` is a multiple of the pass's input; without one the pass draws
        // at window size. A 4× prescale of a PS1 frame already rendered at 4×
        // internal resolution asks for a 4096-wide buffer to be squeezed into a
        // 1080p window, so there is a ceiling — and it takes BOTH axes down by
        // the same factor. Clamping them separately would hand a scaler a
        // buffer that is 4× tall and 2.5× wide, which is not a smaller version
        // of what it asked for but a distorted one.
        const wantW = pass.scale ? history[i].w * pass.scale : canvas.width;
        const wantH = pass.scale ? history[i].h * pass.scale : canvas.height;
        const over = Math.max(wantW / MAX_READBACK, wantH / MAX_READBACK, 1);
        const outW = Math.max(1, Math.round(wantW / over));
        const outH = Math.max(1, Math.round(wantH / over));
        const fbo = ensureTarget(pass, outW, outH, chain[i + 1].linear);
        if (!fbo) {
          // No buffer, no chain. Fall back to the plain blit for this frame and
          // every one after it, rather than showing nothing.
          disposeChain();
          setFilter(false);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          drawPass(PLAIN[0], [{ tex: frames[cur], w, h: shown }], 0,
            canvas.width, canvas.height, true);
          return;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        drawPass(pass, history, i, outW, outH, false);
        history.push({ tex: pass.tex, w: outW, h: outH });
      }
    },

    dispose() {
      if (observer) observer.disconnect();
      disposeChain();
      gl.deleteProgram(passthrough.prog);
      gl.deleteBuffer(posBuf);
      gl.deleteBuffer(posBufFlip);
      gl.deleteBuffer(texBuf);
      for (const t of frames) gl.deleteTexture(t);
    },
  };
}

/**
 * Pick a renderer for the PS1 canvas: WebGL when the browser gives us one (the
 * normal case in WebView2), the old 2D blit otherwise. Callers use one
 * interface and only read `supportsShaders` to decide whether to offer the
 * filter picker at all.
 */
export function createPsxRenderer(canvas) {
  const gl = createGlRenderer(canvas);
  if (gl) return gl;
  console.warn('MARIN: WebGL недоступен, PS1 рисуется через 2D-канвас без фильтров');
  return create2dRenderer(canvas);
}
