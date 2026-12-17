// Extra picture filters, on top of the ones EmulatorJS carries inside
// emulator.min.js. Its `EJS_shaders` option is MERGED with the built-in
// `EJS_SHADERS`, so adding here takes nothing away.
//
// The two we add cover the gap in the built-in set. Everything vendored with
// EmulatorJS is either a CRT simulation or an old HQx/SABR scaler; neither of
// those is what you want when the goal is simply "the same picture, clean on a
// modern panel":
//
//   sharp-bilinear-simple — integer prescale + bilinear. Fixes the uneven pixel
//     sizes you get when a 256-wide console frame is stretched to an arbitrary
//     window width (some pixels land 3 screen-pixels wide, their neighbours 4),
//     without the wholesale blur of plain bilinear. Costs almost nothing.
//   xbr-lv2 — edge-aware upscale: smooths diagonals and curves while leaving
//     flat areas and text alone. The modern answer to HQ2x/4x.
//
// The .glsl files are vendored verbatim under vendor/shaders/ (headers, licence
// notices and all — see THIRD-PARTY-LICENSES.md) and fetched at boot rather
// than pasted into this file, so they stay diffable against upstream.
//
// The presets below are ours: upstream's .glslp points at `shaders/<name>.glsl`,
// but EmulatorJS' enableShader() writes every resource FLAT into the core's
// /shader directory, so the path has to lose that prefix. `filter_linear0` is
// copied from upstream and matters — sharp-bilinear is a prescale that relies on
// the hardware filter to do the smoothing half of its job.
// Resolved against THIS module rather than the page, so the files are found
// from wherever the module is imported — the player sits next to them, the
// probe page in tools/ does not.
const SHADER_DIR = new URL('./vendor/shaders/', import.meta.url).href;

// `linear` is upstream's `filter_linear0` — how the INPUT texture is sampled,
// and not a detail: sharp-bilinear is a prescale that leaves the smoothing half
// of its job to the hardware filter, so running it with NEAREST turns it into a
// plain integer scaler.
//
// Both consumers read this one list. EmulatorJS wants a .glslp preset plus the
// files it names (loadExtraShaders below); MARIN's own WebGL renderer for the
// native path wants the GLSL source and the filter flag (psx-video.js) — same
// shader, two runtimes. Only the native one can run the CHAINS further down:
// EmulatorJS' enableShader takes a single preset per pick, while psx-video.js
// renders pass by pass through its own framebuffers.
const EXTRA = [
  { key: 'sharp-bilinear-simple.glslp', file: 'sharp-bilinear-simple.glsl', linear: true },
  { key: 'xbr-lv2.glslp', file: 'xbr-lv2.glsl', linear: false },
];

/** Upstream's preset points at `shaders/<name>.glsl`; EmulatorJS writes every
 *  resource flat into the core's /shader directory, so ours cannot. */
const presetFor = (s) => `shaders = 1\n\nshader0 = "${s.file}"\nfilter_linear0 = ${s.linear}\n`;

// Multi-pass presets. MARIN's own renderer runs a CHAIN of passes (psx-video.js),
// and these are what that is for — the collection's two fixed-ratio scalers,
// followed by a clean scale to the window.
//
// The pairing is not decoration. HQ2x and HQ4x are 2× and 4× scalers: they were
// written to double or quadruple a frame, and everything they know about a pixel
// (which of its neighbours it should blend with) is expressed at that ratio.
// Run straight to a window that isn't an exact 2×/4× of the console — which it
// never is — and the shader spends its whole budget interpolating to an
// arbitrary size, which is the one thing it isn't good at: the result is soft,
// and the pixel grid comes out uneven. Given its own 2×/4× buffer to work in and
// sharp-bilinear to carry that buffer the rest of the way, each does only the
// job it was written for.
//
// `scale` is the pass's output size as a multiple of its INPUT (libretro's
// `scale_type = source`); the last pass has none — it draws to the window.
// `linear` is how that pass samples its input, i.e. upstream's `filter_linearN`.
const CHAINS = {
  'chain-hq2x-sharp': [
    { file: '2xScaleHQ.glsl', linear: false, scale: 2 },
    { file: 'sharp-bilinear-simple.glsl', linear: true },
  ],
  'chain-hq4x-sharp': [
    { file: '4xScaleHQ.glsl', linear: false, scale: 4 },
    { file: 'sharp-bilinear-simple.glsl', linear: true },
  ],
  // The two vendored from libretro (THIRD-PARTY-LICENSES.md). Their pass lists,
  // scales and float buffers are transcribed from upstream's .glslp — nothing
  // here reads that format, so the preset lives as data instead of as a file.
  //
  // Neither of these has a single-pass form: they are multi-pass BY DESIGN,
  // which is why MARIN could not offer them until the renderer could run a
  // chain, and why they are the reason it now can.
  'chain-super-xbr': [
    { file: 'super-xbr-pass0.glsl', linear: false, scale: 1 },
    { file: 'super-xbr-pass1.glsl', linear: false, scale: 2 },
    { file: 'custom-jinc2-sharper.glsl', linear: false },
  ],
  // ScaleFX's first two passes carry no picture at all — they pack edge metrics
  // into the colour channels, which eight bits per channel destroy (the result
  // is a black screen, which is exactly what it did before `float` was honoured).
  'chain-scalefx': [
    { file: 'scalefx-pass0.glsl', linear: false, scale: 1, float: true },
    { file: 'scalefx-pass1.glsl', linear: false, scale: 1, float: true },
    { file: 'scalefx-pass2.glsl', linear: false, scale: 1 },
    { file: 'scalefx-pass3.glsl', linear: false, scale: 1 },
    // Upstream gives the last pass a 3× buffer and lets RetroArch's video driver
    // stretch that to the window. Here the last pass IS the window, so it runs
    // at whatever size the picture is shown at and there is no second resample
    // — the same deviation the `chain-*-sharp` pairs make on purpose, arrived at
    // from the other direction.
    { file: 'scalefx-pass4.glsl', linear: false },
  ],
};

// Every shader available as a FILE, written by tools/extract-ejs-shaders.mjs:
// EmulatorJS' built-in collection unpacked out of emulator.min.js, plus the two
// above. MARIN's own PS1 renderer compiles GLSL itself, so files are what it
// needs; EmulatorJS keeps using its embedded copies either way.
//
// Loaded once and remembered — the picker asks for it on every game start.
let manifestPromise = null;

function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(SHADER_DIR + 'manifest.json')
      .then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .catch((err) => {
        console.warn('MARIN: не прочитался список шейдеров', err);
        return [];
      });
  }
  return manifestPromise;
}

/** Keys MARIN's own renderer may attempt: every file on disk, plus the chains
 *  above. Whether a given one actually COMPILES under WebGL is a separate
 *  question the renderer answers (probeShaders); this is just what exists. */
export async function nativeShaderKeys() {
  return [...(await loadManifest()).map((s) => s.key), ...Object.keys(CHAINS)];
}

async function fetchSource(file) {
  const res = await fetch(SHADER_DIR + file);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

/**
 * The passes behind `key`, in order, or null if it names nothing we can read.
 * Callers treat null as "stay on the plain blit".
 *
 * A single file is a chain of one, so the renderer has one shape to run and no
 * special case for the common thing.
 */
export async function fetchShaderChain(key) {
  const chain = CHAINS[key]
    || ((s) => (s ? [{ file: s.file, linear: !!s.linear }] : null))(
      (await loadManifest()).find((x) => x.key === key));
  if (!chain) return null;
  try {
    return await Promise.all(chain.map(async (pass) => ({
      source: await fetchSource(pass.file),
      linear: !!pass.linear,
      scale: pass.scale || null,
      float: !!pass.float,
    })));
  } catch (err) {
    // One unreadable file drops the whole chain: half a chain is not a filter,
    // it is a different one.
    console.warn('MARIN: не загрузился шейдер ' + key, err);
    return null;
  }
}

/**
 * Build the `EJS_shaders` object. Must be awaited BEFORE loader.js runs —
 * loader.js reads window.EJS_shaders once, while assembling its config.
 *
 * A missing or unreadable file drops that one filter and keeps the rest: the
 * player must still start, and the built-in shaders are unaffected either way.
 * The picker only lists what actually made it in (see initShaderPicker).
 */
export async function loadExtraShaders() {
  const out = {};
  await Promise.all(EXTRA.map(async (s) => {
    try {
      const res = await fetch(SHADER_DIR + s.file);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const source = await res.text();
      out[s.key] = {
        shader: { type: 'text', value: presetFor(s) },
        resources: [{ name: s.file, type: 'text', value: source }],
      };
    } catch (err) {
      console.warn('MARIN: не загрузился шейдер ' + s.file, err);
    }
  }));
  return out;
}
