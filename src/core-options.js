// The console half of the «Картинка» panel — the small, curated slice of the
// RUNNING core's options that actually changes how the picture looks, written
// in words a player can act on.
//
// It began as PlayStation's alone (psx-options.js) and is now every console the
// native libretro host runs, because nothing in the plumbing was ever
// PlayStation-specific: `psx_get_core_options` / `psx_set_core_option` /
// `psx_stage_core_options` talk to whatever core is loaded (session.rs). Only
// the LISTS below are per-console — which keys to show, in what words, and what
// MARIN ships as the default. A system with no list gets no section, and so does
// every EmulatorJS session: there is no core there to ask.
//
// Two rules shape every list.
//
// 1. Nothing that cannot move. Rows the shipped DLL's own hints mark as
//    hardware-only are listed but greyed out while the software renderer is
//    picked, so it is visible WHY a setting from a RetroArch guide isn't
//    available — and everything MARIN's path can't honour at all (the cores'
//    aspect/scaling options: Rust hands JS a raw framebuffer and CSS decides
//    the box) is simply absent.
//
// 2. Nothing a player can't judge. Chroma smoothing for 24-bit FMV, scaled
//    dithering, interlacing, the PGXP sub-family, the Mega Drive's sprite-limit
//    hack — all real settings, none of them a choice anyone can make without
//    knowing the hardware, and the cores' own defaults for them are already the
//    right answer. They were dropped from the panels rather than translated more
//    prettily.
//
// What's left gets MARIN's own name and hint (the `name` / `hint` fields below)
// instead of the core's English text, because the core describes the hardware
// and the panel has to describe the RESULT: "Выровнять дрожащую геометрию", not
// "PGXP Geometry Correction". psx-i18n.js still supplies the fallback for
// anything left unnamed here.
//
// Whether a value is remembered per GAME or per CONSOLE is decided per console,
// by what its rows are actually about. The cartridge consoles are per game: a
// palette or a signal filter is a look chosen for a title — the same kind of
// choice as the picture filter above it in the panel — and a player who picked
// one for Mario has said nothing about Contra. PlayStation is per console: its
// rows describe the machine MARIN is running on (draw with the CPU or the GPU,
// how sharp, how much antialiasing), and answering that again for every disc
// would be a chore with no upside.
import { translateOptKey, translateOptValue, translateOptInfo } from './psx-i18n.js';

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;

const BOOL_LABELS = { 'true': 'Включено', 'false': 'Выключено' };

// The highest internal-resolution scale the PS1 panel still offers. 8× was
// dropped (it only aliased once downscaled to the window — see the
// ResolutionScale row).
const MAX_SCALE = 4;

// ---- PlayStation (SwanStation) ---------------------------------------------
//
// `restart` — the core reads this once while loading the game, so a change only
//   lands on the next launch (a soft reset via ↻ is not enough: psx_reset calls
//   retro_reset, which does not re-run the option ingest). This is what the
//   staging in Rust exists for.
// `hw` — does nothing on the software rasteriser; greyed out rather than hidden
//   while that renderer is picked.
// `only` — narrow the core's own choice list. Two reasons: MARIN can host
//   neither Vulkan nor D3D11 (glhost.rs speaks WGL), so offering them would be
//   offering a silent fallback to software; and the resolution/MSAA ladders run
//   to 16× in steps nobody needs. A list that matches nothing the core offers is
//   ignored, so a core that renames its values loses the filter, not the row.
// `labels` — our wording for a value, by raw value. Anything unlisted falls
//   back to psx-i18n.js and then to the core's own label.
// `refresh` — changing this row rebuilds the whole section, because it decides
//   whether other rows are alive (see `gate` below).
const PSX_OPTIONS = [
  {
    key: 'swanstation_GPU_Renderer',
    name: 'Чем рисовать картинку',
    hint: 'Процессор — как на настоящей приставке: работает везде, это выбор по '
      + 'умолчанию. Видеокарта рисует чётче и включает улучшения ниже, но подходит '
      + 'сильным компьютерам с отдельной видеокартой — на встроенной может тормозить '
      + 'или рябить. Если после включения картинка испортилась и не чинится — '
      + 'полностью закрой MARIN и открой заново.',
    restart: true,
    refresh: true,
    only: ['Software', 'OpenGL'],
    labels: {
      'Software': 'Процессором — как на приставке (надёжно)',
      'OpenGL': 'Видеокартой — чётче (для мощных ПК)',
    },
  },
  {
    key: 'swanstation_GPU_ResolutionScale',
    name: 'Чёткость картинки',
    hint: 'Во сколько раз подробнее приставки считать трёхмерную сцену. Рисованные '
      + 'фоны и спрайты не изменятся — они нарисованы художником и чётче не станут. '
      + '4× уже с запасом покрывает экран 1080p.',
    hw: true,
    // Restart-only on purpose. Changing the internal resolution live makes
    // SwanStation tear down and rebuild its GL render targets under the running
    // hardware context, and our readback FBO can't re-sync with that cleanly —
    // that is what "textures vanish when I apply settings / press Reset" was.
    // Staged at launch, the target is sized right once and never reshuffled.
    restart: true,
    // No 8×: the core renders it ~4096 wide and our single-pass downscale to the
    // window (~3×) can only 2×2-sample, so a monitor that can't show that detail
    // anyway gets moiré striping instead. 4× already oversamples a 1080p window.
    only: ['1', '2', '3', '4'],
    labels: {
      '1': 'Как на PlayStation',
      '2': '2× — вдвое чётче',
      '3': '3× — под 720p',
      '4': '4× — под 1080p',
    },
  },
  {
    key: 'swanstation_GPU_MSAA',
    name: 'Сглаживание ступенек',
    hint: 'Убирает «лесенку» на краях трёхмерных моделей. Обходится дешевле, чем '
      + 'поднимать чёткость, но в отдельных играх может подпортить картинку.',
    hw: true,
    // Restart-only, same reason as resolution: switching the MSAA level rebuilds
    // the core's multisample targets live, and a mismatch with our readback FBO
    // is exactly what made textures disappear. Applied cleanly at launch instead.
    restart: true,
    only: ['1', '2', '4', '8'],
    labels: {
      '1': 'Выключено',
      '2': '2× — лёгкое',
      '4': '4× — заметное',
      '8': '8× — максимум',
    },
  },
  {
    key: 'swanstation_GPU_TextureFilter',
    name: 'Размытие текстур',
    hint: 'Что делать с квадратиками текстур вблизи: оставить честный пиксель или '
      + 'сгладить. Чем выше чёткость, тем заметнее разница.',
    hw: true,
    // Restart-only, keeping the rule simple: everything that only the hardware
    // renderer touches is staged and applied at launch, never pushed into the
    // live GL core. Only the two universal flags below (colour, crop) stay live.
    restart: true,
    only: ['Nearest', 'Bilinear', 'JINC2'],
    labels: {
      'Nearest': 'Оставить пиксели',
      'Bilinear': 'Мягкое размытие',
      'JINC2': 'Умное сглаживание',
    },
  },
  {
    key: 'swanstation_GPU_PGXPEnable',
    name: 'Выровнять дрожащую геометрию',
    hint: 'Главная примета PS1: она считала координаты целыми числами, поэтому модели '
      + 'и стены «плавают» и дёргаются при движении камеры. Это их выпрямляет.',
    hw: true,
    restart: true,
    labels: BOOL_LABELS,
  },
  {
    key: 'swanstation_GPU_TrueColor',
    name: 'Полный цвет вместо ряби',
    hint: 'Приставке не хватало оттенков, и она маскировала это точечной рябью. Здесь '
      + 'цвет считается целиком — небо и тени становятся гладкими. Редкие игры на этом '
      + 'рисуют не то, что задумывали.',
    labels: BOOL_LABELS,
  },
];

// ---- NES (fceumm) ----------------------------------------------------------
//
// Both rows are about the SIGNAL, not the scaler, and that is the point of
// having them: MARIN's picture filters (psx-video.js) only ever see the frame
// the core already finished, so anything that happens on the way out of the
// console — colours bleeding into each other, dither merging into a solid tone —
// can only be done here. It is also the one thing an upscaler cannot fake.
const NES_OPTIONS = [
  {
    key: 'fceumm_ntsc_filter',
    name: 'Сигнал телевизора',
    hint: 'Как игра выглядела бы через провод к телевизору тех лет. Композит слегка '
      + 'размывает соседние цвета друг в друга — именно на это рассчитывали художники, '
      + 'когда рисовали полупрозрачность и тени частой рябью из точек. Чем ниже по '
      + 'списку, тем чище сигнал и честнее пиксель.',
    // The filter changes the width of the frame the core sends (256 -> 602), and
    // that is fine: the frame loop re-measures the black border and re-fits the
    // canvas whenever the size changes, and the aspect box is a fixed 4:3 that
    // never consulted the pixel count in the first place.
    refresh: true,
    labels: {
      'disabled': 'Без обработки — чистый пиксель',
      'composite': 'Композит — как по «тюльпану» (сливает рябь)',
      'svideo': 'S-Video — чище, рябь сливается слабее',
      'rgb': 'RGB — почти чистый пиксель',
      'monochrome': 'Чёрно-белый телевизор',
    },
  },
  {
    key: 'fceumm_palette',
    name: 'Оттенки цветов',
    hint: 'У приставки не было «правильных» цветов: она выдавала телевизору сигнал, и '
      + 'каждый телевизор понимал его по-своему. Здесь выбирается, чьи оттенки '
      + 'повторять.',
    // Dead while the signal filter is on: fceumm synthesises the colours from the
    // raw NES levels in that mode and never looks at the palette. Saying so beats
    // a row that silently does nothing.
    gate: (value) => (value('fceumm_ntsc_filter') !== 'disabled'
      ? 'Пока включён «Сигнал телевизора», оттенки задаёт он — выключи его в строке выше.'
      : null),
    // A curated handful out of the core's ~25. The ones left out are either
    // duplicates of these, or the two that need a file on disk to mean anything
    // ('raw', 'custom').
    only: ['default', 'nes-classic-fbx-fs', 'wavebeam', 'digital-prime-fbx',
      'pvm-style-d93-fbx', 'nescap', 'pal'],
    labels: {
      'default': 'Обычные — как у большинства эмуляторов',
      'nes-classic-fbx-fs': 'Как на NES Classic Mini',
      'wavebeam': 'Wavebeam — мягкие, приглушённые',
      'digital-prime-fbx': 'Digital Prime — насыщенные',
      'pvm-style-d93-fbx': 'Как на студийном мониторе Sony PVM',
      'nescap': 'NESCAP — снято с живой приставки',
      'pal': 'PAL — как показывал европейский телевизор',
    },
  },
];

// ---- Mega Drive (Genesis Plus GX) ------------------------------------------
const MD_OPTIONS = [
  {
    key: 'genesis_plus_gx_blargg_ntsc_filter',
    name: 'Сигнал телевизора',
    hint: 'Sega рисовала полупрозрачность и градиенты частой шахматкой из точек — на '
      + 'телевизоре тех лет она сливалась в ровный цвет. Композит это повторяет: '
      + 'водопады в Sonic и «стеклянные» эффекты снова выглядят так, как их задумывали. '
      + 'Чем ниже по списку, тем чище сигнал и заметнее точки.',
    refresh: true,
    labels: {
      'disabled': 'Без обработки — чистый пиксель',
      'composite': 'Композит — как по «тюльпану» (сливает шахматку)',
      'svideo': 'S-Video — чище, шахматка сливается слабее',
      'rgb': 'RGB — почти чистый пиксель',
      'monochrome': 'Чёрно-белый телевизор',
    },
  },
  {
    key: 'genesis_plus_gx_render',
    name: 'Чересстрочные игры',
    hint: 'Горстка игр (например, экран на двоих в Sonic 2) рисует кадр через строку. '
      + 'По умолчанию берётся половина такого кадра — картинка ровная, но грубее, чем '
      + 'была на телевизоре. Полный кадр собирает обе половины: подробнее, но тонкие '
      + 'линии могут подрагивать. На остальные игры не влияет.',
    labels: {
      'single field': 'Половина кадра — ровно (как обычно)',
      'double field': 'Полный кадр — подробнее, может дрожать',
    },
  },
];

// Rows that used to be in a panel and no longer are. Dropping a row from the
// list hides it but does NOT stop the staging from sending a value the player
// saved while it existed — so anyone who once switched it on would keep the cost
// forever with no row left to switch it off. Listing the key here retires the
// saved value too.
//
// swanstation_GPU_UseSoftwareRendererForReadbacks — "Возвращать пропавшие
//   текстуры". Made the CPU redraw the frame alongside the GPU to satisfy
//   readbacks; the framerate it cost was worse than the missing-texture case it
//   fixed.
// swanstation_Display_CropMode — "Чёрные поля по краям". Not a choice a player
//   can make anything of: MARIN already trims the black rows a game leaves in
//   the frame (measurePsxCrop in player.js), so the row only ever offered ways
//   to see MORE border. Pinned to 'Borders' in the defaults instead, which is
//   what the row was left on anyway.
const PSX_RETIRED = [
  'swanstation_GPU_UseSoftwareRendererForReadbacks',
  'swanstation_Display_CropMode',
];

/**
 * One entry per console MARIN has a curated list for.
 *
 * `store` — where the choices live. On a `perGame` console the game's id is
 *   appended, so one key per title; otherwise the key is the whole store. PS1
 *   keeps its historical name so a player who set the panel up before this file
 *   was generalised doesn't lose it.
 * `perGame` — see the note at the top of the file. It is a property of the
 *   CONSOLE, not of a row: a panel where some rows follow the game and others
 *   don't could only be read by someone who had been told which is which.
 * `defaults` — what MARIN starts with when the player has chosen nothing, for
 *   the few keys where the core's own default isn't the right answer.
 * `renderer` — the key whose value decides whether the `hw` rows are alive.
 *   PS1's alone: it is the only core here that can draw with either the CPU or
 *   the GPU.
 */
const SYSTEMS = {
  psx: {
    title: 'Настройки PlayStation',
    store: 'seg.psx.opts',
    options: PSX_OPTIONS,
    retired: PSX_RETIRED,
    renderer: 'swanstation_GPU_Renderer',
    /**
     * SOFTWARE. The GPU renderer was briefly the default (the idea being that a
     * machine whose GL driver couldn't give us a context would fall back on its
     * own — "no risk"). Field testing killed that premise: on integrated GPUs
     * (Intel UHD, AMD Vega — i.e. most machines) the context DOES come up, so
     * the fallback never fires, and what the player gets instead is a laggy
     * picture, dither moiré from the downscale, on one laptop a driver crash,
     * and — on top of all that — SwanStation only honours the resolution scale
     * on the FIRST hardware init per process, so a second launch silently drops
     * to 1×. None of that is a good out-of-box default.
     *
     * So hardware is opt-in again. Everything else is left at the core's own
     * defaults (1×, no MSAA, no PGXP) — exactly MARIN's behaviour before this
     * path existed, and safe on every machine.
     *
     * The renderer is named here rather than left out, even though staging
     * nothing would run software anyway (wants_hw_render in session.rs consults
     * the STAGED map, so an unstaged renderer means the SET_HW_RENDER callback
     * is declined). SwanStation's own default for the key is "Auto" — a value
     * MARIN can't host and doesn't offer in the panel — so leaving it unstated
     * made the panel show a blank renderer row and the log claim a backend that
     * never ran.
     *
     * The crop mode is pinned here rather than offered as a row (see
     * PSX_RETIRED): 'Borders' hands JS a frame with the overscan border already
     * gone, and MARIN's own trim (measurePsxCrop in player.js) then drops
     * whatever rows the GAME left black inside it. Between the two there is
     * nothing left for a player to decide.
     */
    defaults: {
      swanstation_GPU_Renderer: 'Software',
      swanstation_Display_CropMode: 'Borders',
    },
  },
  nes: {
    title: 'Настройки Денди',
    store: 'seg.opts.nes',
    perGame: true,
    options: NES_OPTIONS,
    retired: [],
    // Nothing pinned: fceumm ships with the signal filter off and the ordinary
    // palette, which is the honest "as the cartridge draws it" starting point.
    defaults: {},
  },
  segaMD: {
    title: 'Настройки Mega Drive',
    store: 'seg.opts.segaMD',
    perGame: true,
    options: MD_OPTIONS,
    retired: [],
    defaults: {},
  },
};

/** Where this console's choices are written: one key per game where the console
 *  is per-game, the plain store otherwise. A per-game console asked about with
 *  no game in hand (which callers avoid) falls back to the shared key rather
 *  than losing the write. */
function storeKey(cfg, gameId) {
  return cfg.perGame && gameId != null ? cfg.store + '.' + gameId : cfg.store;
}

/** Does `sys` remember its settings for one game or for the whole console? The
 *  panel says so in words, and it is the only place the difference is visible. */
export function coreOptionsPerGame(sys) {
  const cfg = SYSTEMS[sys];
  return !!cfg && !!cfg.perGame;
}

/** The section heading for `sys`, or null when this console has no curated list
 *  — which is also the caller's test for whether to show the section at all. */
export function coreOptionsTitle(sys) {
  const cfg = SYSTEMS[sys];
  return cfg ? cfg.title : null;
}

/** Does any of this console's rows only take effect on the next launch? The
 *  player's «Сбросить» says so when it's true, and must not when it isn't —
 *  every cartridge-console setting here lands the moment it is picked. */
export function coreOptionsNeedRestart(sys) {
  const cfg = SYSTEMS[sys];
  return !!cfg && cfg.options.some((o) => o.restart);
}

// One-time heal: a value saved back when 8× was offered would keep launching at
// a scale the panel no longer lists (and no longer shows honestly). Clamp it to
// the new maximum, once, on load.
(function migrateDroppedScale() {
  try {
    const key = SYSTEMS.psx.store;
    const v = JSON.parse(localStorage.getItem(key)) || {};
    const s = parseInt(v.swanstation_GPU_ResolutionScale, 10);
    if (s > MAX_SCALE) {
      v.swanstation_GPU_ResolutionScale = String(MAX_SCALE);
      localStorage.setItem(key, JSON.stringify(v));
    }
  } catch { /* nothing stored or storage unavailable — nothing to heal */ }
})();

// The cartridge consoles were console-wide for one release before this, and the
// values from then would otherwise sit in the shared key applying to every game
// that hasn't been given its own — the exact behaviour that made this per-game
// in the first place. Dropped rather than migrated: there is no game to migrate
// them TO, and they are one dropdown each to set again where they are wanted.
(function retireSharedCartridgeStores() {
  for (const cfg of Object.values(SYSTEMS)) {
    if (!cfg.perGame) continue;
    try { localStorage.removeItem(cfg.store); } catch { /* storage unavailable */ }
  }
})();

/** Everything the player has changed here, `{key: value}` — for this game where
 *  the console is per-game, for the console otherwise. Missing keys mean "as
 *  MARIN ships it" (see effectiveOptions). Retired keys are dropped on the way
 *  out, and rewritten away on first read so the store doesn't keep them. */
function saved(cfg, gameId) {
  let raw;
  try { raw = JSON.parse(localStorage.getItem(storeKey(cfg, gameId))) || {}; }
  catch { return {}; }
  const stale = cfg.retired.filter((k) => k in raw);
  if (!stale.length) return raw;
  for (const k of stale) delete raw[k];
  save(cfg, gameId, raw);
  return raw;
}

/** What the next launch should actually run with: MARIN's defaults, with the
 *  player's own choices on top. */
function effectiveOptions(cfg, gameId) {
  return { ...cfg.defaults, ...saved(cfg, gameId) };
}

/** The value a row falls back to when nothing is saved — ours if we have an
 *  opinion, the core's otherwise. Deciding this per row is what lets "set it
 *  back to the default" drop the key instead of pinning it forever. */
function defaultFor(cfg, key, opt) {
  return cfg.defaults[key] !== undefined ? cfg.defaults[key] : opt.default;
}

function save(cfg, gameId, values) {
  try { localStorage.setItem(storeKey(cfg, gameId), JSON.stringify(values)); }
  catch { /* full disk — the values still apply to this session */ }
}

/**
 * Hand this console's values to Rust so the next launch starts with them. Must
 * be awaited BEFORE the launch; safe to call with nothing saved, which stages
 * MARIN's own defaults — that is how the PS1 renderer is chosen without every
 * player having to visit the panel.
 *
 * A system with no list of its own still calls this, and it matters: the staged
 * set is process-wide and survives until it is replaced, so launching NES after
 * a PS1 session would otherwise leave SwanStation's keys staged for fceumm.
 * Staging an empty map clears them.
 */
export async function stageCoreOptions(sys, gameId) {
  if (!invoke) return;
  const cfg = SYSTEMS[sys];
  const values = cfg ? effectiveOptions(cfg, gameId) : {};
  try { await invoke('psx_stage_core_options', { values }); }
  catch (err) { console.warn('MARIN: не удалось передать настройки ядра', err); }
}

/**
 * Forget this console's choices and go back to what MARIN ships. Staged straight
 * away so the next launch picks it up even if the panel is never opened again.
 *
 * The running core is then walked back too, row by row, or "сбросить" would
 * leave the picture exactly as it was and only take effect at some later launch
 * — which reads as a button that did nothing. Only the rows the core will accept
 * mid-game can move; PS1's renderer and PGXP are read once at init, so on those
 * the panel shows the reset value straight away under a "ждёт перезапуска игры"
 * chip (see render) rather than the value still on screen.
 */
export async function resetCorePicture(sys, gameId) {
  const cfg = SYSTEMS[sys];
  if (!cfg) return;
  save(cfg, gameId, {});
  await stageCoreOptions(sys, gameId);
  if (!invoke) return;
  let opts;
  try { opts = await invoke('psx_get_core_options'); }
  catch { return; }  // no live core — the staging above is all that's needed
  const byKey = new Map((opts || []).map((o) => [o.key, o]));
  for (const item of cfg.options) {
    if (item.restart) continue;
    const opt = byKey.get(item.key);
    if (!opt) continue;
    const want = defaultFor(cfg, item.key, opt);
    if (!want || want === opt.current) continue;
    try { await invoke('psx_set_core_option', { key: item.key, value: want }); }
    catch (err) { console.warn('MARIN: ядро не приняло сброс ' + item.key, err); }
  }
}

/** True when the settings ask for a GPU backend. Mirrors wants_hw_render() in
 *  session.rs — the same string test, on the same value. */
function isHw(value) {
  return !!value && value !== 'Software';
}

/**
 * Fill `body` with this console's rows, built from what the RUNNING core reports
 * — labels, choices and current values all come from `psx_get_core_options`, so
 * a core update can add or drop a choice without this file lying about it. A
 * curated key the core doesn't offer is simply skipped.
 *
 * Returns true when at least one row was rendered, so the caller can hide the
 * whole section rather than show an empty box.
 *
 * `hooks.toast` is player.js's own, so a rejected setting is reported the same
 * way as everything else in the player. `hooks.preview` is what makes a change
 * VISIBLE: the panel freezes the game, and a setting that the core applies while
 * it renders (a signal filter, a palette) has nothing to show until the core
 * draws again — see picPreviewNative in player.js.
 */
export async function renderCorePicture(sys, gameId, body, hooks = {}) {
  const toast = hooks.toast || (() => {});
  const preview = hooks.preview || (() => Promise.resolve());
  const cfg = SYSTEMS[sys];
  if (!body || !invoke || !cfg) return false;

  body.textContent = 'Читаю настройки ядра…';
  let opts;
  try { opts = await invoke('psx_get_core_options'); }
  catch (err) {
    body.textContent = 'Ядро не отвечает: ' + String(err);
    return true;
  }
  // What the GPU renderer is DOING, as opposed to what was asked for. Only PS1
  // has one; an older backend without the command answers with a throw, and
  // that counts as "no reason to doubt it" rather than crying wolf.
  let hwActive = null;
  if (cfg.renderer) {
    try { hwActive = await invoke('psx_hw_active'); }
    catch { /* command not available — skip the banner */ }
  }

  return render(cfg, gameId, opts || [], hwActive, body, toast, preview);
}

function render(cfg, gameId, opts, hwActive, body, toast, preview) {
  const byKey = new Map(opts.map((o) => [o.key, o]));
  const values = effectiveOptions(cfg, gameId);
  body.innerHTML = '';
  let shown = 0;
  // Set by the loop below when some row's value is waiting on a restart; the
  // line that says so goes ABOVE the rows, so they are built into a fragment
  // and attached at the end rather than straight into `body`.
  let restartPending = false;
  const rows = document.createDocumentFragment();

  // What a row is worth reading when another row asks about it: the value that
  // will be IN EFFECT, not the one the core happens to hold. They part company
  // for a moment after every live change — `opts` is the snapshot taken when the
  // panel opened, and a re-render reuses it — so consulting `current` here would
  // gate a row on the previous answer.
  const effective = (key) => {
    if (values[key] !== undefined) return values[key];
    const opt = byKey.get(key);
    return opt ? opt.default : '';
  };

  // Three different questions, and the panel is only honest if it keeps them
  // apart: what will run next launch, what this session actually loaded with,
  // and whether the GL context behind it came up at all. Only PS1 asks any of
  // them; on a cartridge console there is no renderer row and nothing is gated.
  const rendererOpt = cfg.renderer ? (byKey.get(cfg.renderer) || {}) : null;
  const chosenHw = rendererOpt ? isHw(values[cfg.renderer] || rendererOpt.current) : true;
  const liveHw = rendererOpt ? isHw(rendererOpt.current) : true;

  if (rendererOpt && chosenHw && liveHw && hwActive === false) {
    note(body, '⚠ Видеокарта не дала контекст — сейчас рисует процессор, '
      + 'а чёткость, сглаживание и геометрия ниже ни на что не влияют.');
  }

  for (const item of cfg.options) {
    const opt = byKey.get(item.key);
    if (!opt || !opt.choices || !opt.choices.length) continue;
    // An `only` list that matches nothing means the core renamed its values —
    // show them all rather than drop the row.
    const narrowed = item.only
      ? opt.choices.filter(([value]) => item.only.includes(value))
      : opt.choices;
    const choices = narrowed.length ? narrowed : opt.choices;
    const offers = (v) => choices.some(([value]) => value === v);
    shown++;

    // Two different answers, and a row that mixes them up lies. `live` is what
    // the core holds right now; `want` is what the NEXT launch will run with.
    // They part company on a `restart` row the moment a choice — or «Сбросить»
    // — lands, because the core only reads those while loading a game. Showing
    // `live` there is what made «Сбросить» look like a dead button: the store
    // went empty, the running core kept its values, and so every select stayed
    // exactly where it was.
    const live = opt.current || opt.default;
    let want = live;
    if (item.restart) {
      const next = values[opt.key] !== undefined
        ? values[opt.key]
        : defaultFor(cfg, opt.key, opt);
      if (offers(next)) want = next;
    }
    // A value outside the narrowed list would leave the select blank instead of
    // showing anything at all.
    if (!offers(want)) want = choices[0][0];
    const pending = item.restart && want !== live;
    if (pending) restartPending = true;

    const row = document.createElement('div');
    row.className = 'opt-row';
    // Greyed out only when the setting truly has nowhere to land — the hardware
    // rows without a GPU renderer, or a row another one has switched off. Once
    // hardware is CHOSEN the rows stay editable even before the restart, so the
    // whole picture can be set up in one visit to the panel.
    const gated = item.gate ? item.gate(effective) : null;
    const off = (item.hw && !chosenHw) || !!gated;
    if (off) row.classList.add('opt-off');

    const text = document.createElement('div');
    text.className = 'opt-text';
    const name = document.createElement('div');
    name.className = 'opt-name';
    name.textContent = item.name || translateOptKey(opt.key, opt.desc);
    // The chip is a footnote while the row agrees with the running core, and a
    // STATE once it doesn't — that flip is the immediate, on-screen answer to
    // "did my click do anything?" for settings whose effect is a launch away.
    if (item.restart) {
      const chip = document.createElement('span');
      chip.className = pending ? 'opt-chip opt-chip-pending' : 'opt-chip';
      chip.textContent = pending ? 'ждёт перезапуска игры' : 'после перезапуска игры';
      name.appendChild(chip);
    }
    const info = document.createElement('div');
    info.className = 'opt-info';
    info.textContent = gated
      || (item.hw && !chosenHw
        ? 'Работает, только когда картинку рисует видеокарта — переключи в строке выше.'
        : (item.hint || translateOptInfo(opt.info)));
    text.append(name, info);

    const label = (value, coreLabel) =>
      (item.labels && item.labels[value]) || translateOptValue(value, coreLabel);

    const sel = document.createElement('select');
    sel.className = 'tool-select opt-select';
    sel.disabled = off;
    for (const [value, coreLabel] of choices) {
      sel.appendChild(new Option(label(value, coreLabel), value));
    }
    // A staged value the core rejected must not show as active, so what the
    // core reports wins — except for a row it hasn't applied yet (PS1's renderer
    // and PGXP are read at load time), where the pending value computed above
    // is the honest answer.
    sel.value = want;

    sel.onchange = async () => {
      const value = sel.value;
      // An init-time option can't be pushed into a running core — it is only
      // saved, and the staging applies it on the next launch.
      if (!item.restart) {
        try {
          await invoke('psx_set_core_option', { key: opt.key, value });
        } catch (err) {
          console.warn('psx_set_core_option failed', err);
          toast('Ядро не приняло настройку: ' + String(err));
          sel.value = live;
          return;
        }
        // The core took it, so its option table now holds it — and `opts` is a
        // snapshot taken when the panel opened, which a re-render below reads
        // as the truth. Without this line a row that refreshes the section
        // (the signal filter) applies the change to the picture and then puts
        // its own select back on the value the snapshot still remembers.
        opt.current = value;
      }
      const next = saved(cfg, gameId);
      if (value === defaultFor(cfg, opt.key, opt) && !item.restart) delete next[opt.key];
      else next[opt.key] = value;
      save(cfg, gameId, next);
      // Let the core draw one with the new value — nothing on a `restart` row
      // to show yet, and running frames for it would only move the game.
      if (!item.restart) await preview();
      toast(item.restart
        ? '⚙ Сохранено — заработает при следующем запуске игры'
        : '⚙ ' + (item.name || translateOptKey(opt.key, opt.desc)) + ': '
          + label(value, ''));
      // A row that decides whether other rows are alive redraws the section (the
      // PS1 renderer flips half the panel between usable and not; the signal
      // filter takes the palette row with it) — and so does any restart row that
      // starts, or stops, disagreeing with the running core, because its chip
      // and the line above the rows both change.
      if (item.refresh || (item.restart && (value !== live) !== pending)) {
        render(cfg, gameId, opts, hwActive, body, toast, preview);
      }
    };

    row.append(text, sel);
    rows.appendChild(row);
  }

  if (!shown) {
    body.textContent = 'Ядро не сообщило ни одной из этих настроек — '
      + 'возможно, версия ядра сменилась.';
    return true;
  }

  // One line for everything the core will only pick up on the next launch. The
  // renderer gets its own wording because switching the GPU on is the change a
  // player most wants confirmed.
  //
  // No "нажми ↻" here: that button is a soft reset of the GAME (psx_reset →
  // retro_reset), which does not re-run the core's option ingest — it would
  // throw away the player's progress and still not apply anything. What these
  // rows wait for is the game being started again from the library.
  if (restartPending) {
    note(body, chosenHw && !liveHw
      ? 'Видеокарта возьмётся за дело, когда игра будет запущена заново.'
      : 'Отмеченные настройки заработают, когда игра будет запущена заново.');
  }
  body.appendChild(rows);
  return true;
}

/** A line above the rows about the state of the whole section (a pending
 *  restart, a GL context that didn't come up). */
function note(body, textContent) {
  const el = document.createElement('div');
  el.className = 'opt-note';
  el.textContent = textContent;
  body.appendChild(el);
}
