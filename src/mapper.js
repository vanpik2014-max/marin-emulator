// Visual gamepad control mapper: a schematic RetroPad where you click a button
// and press a key OR a gamepad button to bind it.
//
// Two stores, because a binding belongs to two different things. Keyboard and
// mouse binds are the GAME's (seg.controls.<id>, same key the player uses for
// per-game presets, with seg.controls.default.<console> underneath). Gamepad
// binds are the PAD's and live in pad-profile.js, keyed by the controller model
// — so plugging in a second, differently-wired pad no longer overwrites the
// first one's mapping. The pad profile is overlaid onto the game's blob to make
// the live mapping; see loadInto().

import { showRumbleMain } from './rumble-out.js';
import {
  padModelKey, readPadBinds, writePadBinds, hasOwnPadBinds, clearPadBinds,
  snapshotSlot, applyPadProfiles,
} from './pad-profile.js';
import {
  noteHatAxes, isHatAxis, hatStep, hatBind, hatArrow, parseHatBind, bindMatches,
} from './pad-hat.js';

// Per-console pad layouts. The old code drew a single generic RetroPad for every
// system, so Genesis lost its C/Z/Mode buttons (and even showed wrong labels,
// because EmulatorJS's control-bar has no `segaMD` case and falls back to the
// generic A/B/X/Y/L/R/L2/R2/SELECT set), and NES/GB showed a SNES-style diamond.
//
// Instead we lay out each console from its real hardware. Each button carries the
// libretro RetroPad `id` — identical to EmulatorJS's own virtual-pad `input_value`,
// so a bind on id 8 for Genesis really presses C in the core — plus an on-screen
// position (% of the pad area), a style class, and a label.
const dpad = (x, y, dx = 11, dy = 17) => ([
  { id: 4, x, y: y - dy, cls: 'dp', label: 'ВВЕРХ' },
  { id: 5, x, y: y + dy, cls: 'dp', label: 'ВНИЗ' },
  { id: 6, x: x - dx, y, cls: 'dp', label: 'ВЛЕВО' },
  { id: 7, x: x + dx, y, cls: 'dp', label: 'ВПРАВО' },
]);

// An analog stick (and the N64 C-cluster, which uses the same id block) is four
// INDEPENDENT half-axis binds, not two axes: EJS stores base+0/+1 as X +/− and
// base+2/+3 as Y +/− with its own key for each. Drawing them as "Стик X"/"Стик Y"
// hid two directions of every stick — you could bind right/down but never
// left/up. So each direction gets its own key, drawn where it actually points,
// with the stick-click hub in the middle and a ring + caption grouping them so
// it reads as one stick instead of four loose buttons.
const cluster = (x, y, base, hub, name, capDy = -22) => ([
  { deco: 'ring', x, y },
  { id: base + 3, x, y: y - 11, cls: 'st', label: '↑' },
  { id: base + 2, x, y: y + 11, cls: 'st', label: '↓' },
  { id: base + 1, x: x - 8, y, cls: 'st', label: '←' },
  { id: base + 0, x: x + 8, y, cls: 'st', label: '→' },
  ...(hub ? [{ id: hub.id, x, y, cls: 'st hub', label: hub.label }] : []),
  { deco: 'cap', x, y: y + capDy, label: name },
]);

const LAYOUTS = {
  // Nintendo — 2 face buttons in a row; disk buttons (Famicom Disk System) shown
  // apart as auxiliary controls since they aren't on a real Dendy pad.
  nes: [
    ...dpad(20, 57),
    { id: 2, x: 44, y: 60, cls: 'ct', label: 'SELECT' },
    { id: 3, x: 56, y: 60, cls: 'ct', label: 'START' },
    { id: 0, x: 72, y: 57, cls: 'fc', label: 'B' },
    { id: 8, x: 87, y: 57, cls: 'fc', label: 'A' },
    { id: 10, x: 73, y: 18, cls: 'aux', label: 'СМЕНИТЬ ДИСК' },
    { id: 11, x: 89, y: 18, cls: 'aux', label: 'ИЗВЛЕЧЬ ДИСК' },
  ],
  gb: [
    ...dpad(20, 57),
    { id: 2, x: 45, y: 74, cls: 'ct', label: 'SELECT' },
    { id: 3, x: 58, y: 74, cls: 'ct', label: 'START' },
    { id: 0, x: 70, y: 61, cls: 'fc', label: 'B' },
    { id: 8, x: 87, y: 50, cls: 'fc', label: 'A' },
  ],
  gba: [
    { id: 10, x: 11, y: 14, cls: 'sh', label: 'L' },
    { id: 11, x: 89, y: 14, cls: 'sh', label: 'R' },
    ...dpad(20, 58),
    { id: 2, x: 45, y: 76, cls: 'ct', label: 'SELECT' },
    { id: 3, x: 58, y: 76, cls: 'ct', label: 'START' },
    { id: 0, x: 72, y: 55, cls: 'fc', label: 'B' },
    { id: 8, x: 88, y: 49, cls: 'fc', label: 'A' },
  ],
  snes: [
    { id: 10, x: 13, y: 13, cls: 'sh', label: 'L' },
    { id: 11, x: 87, y: 13, cls: 'sh', label: 'R' },
    ...dpad(21, 60),
    { id: 2, x: 44, y: 63, cls: 'ct', label: 'SELECT' },
    { id: 3, x: 56, y: 63, cls: 'ct', label: 'START' },
    { id: 9, x: 82, y: 45, cls: 'fc', label: 'X' },
    { id: 1, x: 71, y: 61, cls: 'fc', label: 'Y' },
    { id: 8, x: 93, y: 61, cls: 'fc', label: 'A' },
    { id: 0, x: 82, y: 77, cls: 'fc', label: 'B' },
  ],
  // N64 — d-pad, analog stick, C-buttons, A/B, and L/R/Z triggers. Dense, so the
  // d-pad uses the smaller `sm` size and the pad itself grows (see `.tall`).
  n64: [
    { id: 10, x: 12, y: 8, cls: 'sh', label: 'L' },
    { id: 12, x: 50, y: 6, cls: 'sh', label: 'Z' },
    { id: 11, x: 88, y: 8, cls: 'sh', label: 'R' },
    { id: 4, x: 14, y: 30, cls: 'dp sm', label: '↑' },
    { id: 5, x: 14, y: 54, cls: 'dp sm', label: '↓' },
    { id: 6, x: 5,  y: 42, cls: 'dp sm', label: '←' },
    { id: 7, x: 23, y: 42, cls: 'dp sm', label: '→' },
    { deco: 'cap', x: 14, y: 66, label: 'Крестовина' },
    ...cluster(40, 42, 16, null, 'Аналоговый стик', 22),
    ...cluster(86, 42, 20, null, 'C-кнопки', 22),
    { id: 1, x: 60, y: 45, cls: 'fc', label: 'B' },
    { id: 0, x: 71, y: 63, cls: 'fc', label: 'A' },
    { id: 3, x: 40, y: 80, cls: 'ct', label: 'START' },
  ],
  // Sega Genesis / Mega Drive 6-button — A B C (bottom row), X Y Z (top row),
  // Mode + Start in the centre. No shoulders, no Select.
  segaMD: [
    ...dpad(19, 59),
    { id: 2, x: 42, y: 60, cls: 'ct', label: 'MODE' },
    { id: 3, x: 56, y: 60, cls: 'ct', label: 'START' },
    { id: 10, x: 64, y: 45, cls: 'fc', label: 'X' },
    { id: 9,  x: 78, y: 42, cls: 'fc', label: 'Y' },
    { id: 11, x: 92, y: 45, cls: 'fc', label: 'Z' },
    { id: 1,  x: 64, y: 72, cls: 'fc', label: 'A' },
    { id: 0,  x: 78, y: 75, cls: 'fc', label: 'B' },
    { id: 8,  x: 92, y: 72, cls: 'fc', label: 'C' },
  ],
  // Master System — 2 buttons; button 1 doubles as Start in the core.
  segaMS: [
    ...dpad(21, 59),
    { id: 0, x: 72, y: 59, cls: 'fc', label: '1' },
    { id: 8, x: 88, y: 59, cls: 'fc', label: '2' },
  ],
  segaGG: [
    ...dpad(20, 57),
    { id: 3, x: 50, y: 74, cls: 'ct', label: 'START' },
    { id: 0, x: 72, y: 57, cls: 'fc', label: '1' },
    { id: 8, x: 88, y: 57, cls: 'fc', label: '2' },
  ],
  // PlayStation DualShock face buttons form the same diamond as SNES:
  // △ (id 9) on top, □ (1) left, ○ (8) right, × (0) bottom. Four shoulders
  // (L1/R1/L2/R2 = 10/11/12/13), Select/Start (2/3), and two analog sticks —
  // each drawn as a 4-direction cluster (16..19 left, 20..23 right) around its
  // click button (L3 = 14, R3 = 15), the way it sits on the real pad.
  psx: [
    { id: 12, x: 12, y: 5,  cls: 'sh', label: 'L2' },
    { id: 10, x: 12, y: 15, cls: 'sh', label: 'L1' },
    { id: 13, x: 88, y: 5,  cls: 'sh', label: 'R2' },
    { id: 11, x: 88, y: 15, cls: 'sh', label: 'R1' },
    ...dpad(22, 41, 11, 14),
    { id: 2,  x: 43, y: 45, cls: 'ct', label: 'SELECT' },
    { id: 3,  x: 57, y: 45, cls: 'ct', label: 'START' },
    { id: 9,  x: 82, y: 31, cls: 'fc', label: '△' },
    { id: 1,  x: 71, y: 43, cls: 'fc', label: '□' },
    { id: 8,  x: 93, y: 43, cls: 'fc', label: '○' },
    { id: 0,  x: 82, y: 55, cls: 'fc', label: '×' },
    ...cluster(33, 80, 16, { id: 14, label: 'L3' }, 'Левый стик'),
    ...cluster(67, 80, 20, { id: 15, label: 'R3' }, 'Правый стик'),
  ],
};
LAYOUTS.sega32x = LAYOUTS.segaMD; // 32X shares the Genesis 6-button pad

/** The button layout for the game's console (EJS_core is the system key). */
function currentLayout() {
  const e = em();
  const sys = window.EJS_core || (e && e.config && e.config.system) || '';
  return LAYOUTS[sys] || LAYOUTS.snes;
}

// Gamepad API button index -> EmulatorJS gamepad name (W3C standard mapping).
const GP_BUTTON = {
  0: 'BUTTON_1', 1: 'BUTTON_2', 2: 'BUTTON_3', 3: 'BUTTON_4',
  4: 'LEFT_TOP_SHOULDER', 5: 'RIGHT_TOP_SHOULDER',
  6: 'LEFT_BOTTOM_SHOULDER', 7: 'RIGHT_BOTTOM_SHOULDER',
  8: 'SELECT', 9: 'START', 10: 'LEFT_STICK', 11: 'RIGHT_STICK',
  12: 'DPAD_UP', 13: 'DPAD_DOWN', 14: 'DPAD_LEFT', 15: 'DPAD_RIGHT',
};
const GP_AXIS = { 0: 'LEFT_STICK_X', 1: 'LEFT_STICK_Y', 2: 'RIGHT_STICK_X', 3: 'RIGHT_STICK_Y' };

// Pads without a standard mapping — an original Xbox pad on an adapter, most
// no-name USB pads — report buttons and axes under arbitrary indices, and
// Chromium exposes them verbatim (no "(STANDARD GAMEPAD)" suffix). Their d-pad
// is usually a hat switch on a high-numbered axis, and they often have more than
// 16 buttons. Capping the tables at 15 buttons / 4 axes made every one of those
// controls impossible to bind, which is what "the pad is detected but does
// nothing" actually was.
//
// The fallback names MUST match what EmulatorJS itself generates, or a binding
// would never match the event it is supposed to answer:
//   buttons -> GamepadHandler.getButtonLabel: `GAMEPAD_${i}`
//   axes    -> the axischanged dispatch:      `EXTRA_STICK_${i}`
const gpButtonName = (i) => GP_BUTTON[i] || `GAMEPAD_${i}`;
const gpAxisName = (a) => GP_AXIS[a] || `EXTRA_STICK_${a}`;
// Short human labels for gamepad names shown on the pad.
const GP_LABEL = {
  BUTTON_1: 'A', BUTTON_2: 'B', BUTTON_3: 'X', BUTTON_4: 'Y',
  LEFT_TOP_SHOULDER: 'L1', RIGHT_TOP_SHOULDER: 'R1',
  LEFT_BOTTOM_SHOULDER: 'L2', RIGHT_BOTTOM_SHOULDER: 'R2',
  SELECT: 'SEL', START: 'STA', LEFT_STICK: 'L3', RIGHT_STICK: 'R3',
  DPAD_UP: '↑', DPAD_DOWN: '↓', DPAD_LEFT: '←', DPAD_RIGHT: '→',
  LEFT_STICK_X: 'ЛСтикX', LEFT_STICK_Y: 'ЛСтикY',
  RIGHT_STICK_X: 'ПСтикX', RIGHT_STICK_Y: 'ПСтикY',
};
// A half-axis bind is a *direction*, so name it as one ("левый стик вправо")
// rather than as an axis plus a sign ("ЛСтикX+"), which reads as gibberish on
// the pad. Y is positive downwards, matching EJS's own defaults (t=up, g=down).
// Short form fits inside a 42px stick button; long form goes in the hint line.
const AXIS_LABEL = {
  'LEFT_STICK_X:-1':  ['Л←', 'левый стик ←'],
  'LEFT_STICK_X:+1':  ['Л→', 'левый стик →'],
  'LEFT_STICK_Y:-1':  ['Л↑', 'левый стик ↑'],
  'LEFT_STICK_Y:+1':  ['Л↓', 'левый стик ↓'],
  'RIGHT_STICK_X:-1': ['П←', 'правый стик ←'],
  'RIGHT_STICK_X:+1': ['П→', 'правый стик →'],
  'RIGHT_STICK_Y:-1': ['П↑', 'правый стик ↑'],
  'RIGHT_STICK_Y:+1': ['П↓', 'правый стик ↓'],
};

const HINT = {
  kb: 'Тыкни кнопку на схеме, затем нажми клавишу или кнопку мыши (Esc — отмена)',
  gp: 'Тыкни кнопку на схеме, затем нажми кнопку на геймпаде (Esc — отмена)',
};

// A confirmation on the hint line has to survive the live-highlight repaint,
// which otherwise puts HINT[mode] back on the very next frame.
let hintHold = 0;
function say(msg, ms = 3000) {
  if (!hintEl) return;
  hintEl.textContent = msg;
  hintHold = performance.now() + ms;
}
const hintBusy = () => performance.now() < hintHold;

// event.button (mouse) -> short label.
const MOUSE_LABEL = { 0: 'ЛКМ', 1: 'СКМ', 2: 'ПКМ', 3: 'Мышь4', 4: 'Мышь5' };
const mouseName = (b) => MOUSE_LABEL[b] || ('Мышь' + b);

let overlay, pad, playersEl, modesEl, hintEl, titleEl, targetsEl, padsEl, padNoteEl, inheritEl;
let gameId = null;
let player = 0;
let mode = 'kb';
let listening = null;
let gpRAF = null;
let gpBaseline = null;
let gpLiveRAF = null;
let gpLiveKey = null;
// Kb-mode live highlight: which keyboard keys / mouse buttons are physically
// held right now. Populated by capture-phase keydown/mousedown; cleared on
// keyup/mouseup, mode switch, close, and window blur (so a release outside our
// window can't strand a button lit).
const kbHeldKeys = new Set();
const kbHeldMouse = new Set();
// 'game' edits this game's own preset; 'default' edits the shared default for all games.
let target = 'game';
// The blob as it sits in storage, BEFORE the pad profiles are overlaid onto it.
// `e.controls` is the live, overlaid mapping; writing that back would stamp one
// controller's gamepad binds into the game preset every keyboard edit, which is
// exactly the leak the pad profiles exist to stop.
let base = null;

const GAME_KEY = () => 'seg.controls.' + gameId;

const em = () => window.EJS_emulator;
// The "all games" default is PER-CONSOLE now: a Genesis default shouldn't leak
// onto NES (different pads). Keyed by the console = window.EJS_core (the same key
// currentLayout() uses); player.js applyControls / installNativeShim read the
// identical key.
const sysKey = () => window.EJS_core || (em() && em().config && em().config.system) || 'unknown';
const DEFAULT_KEY = () => 'seg.controls.default.' + sysKey();
const storeKey = () => (target === 'default' ? DEFAULT_KEY() : GAME_KEY());
const isOpen = () => overlay && !overlay.hidden;

// ---- pad <-> player assignment (owned by player.js, exposed on window) ----
const padApi = () => window.__marinPads || null;
const padKey = (p) => p.id + '_' + p.index;
const livePads = () => [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter(Boolean);
function padSelection() {
  const api = padApi();
  if (api) return api.selection();
  const e = em();
  return (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection.slice() : [];
}
/** `[{ key, name }]` for the picker — player.js shortens the driver's pad names. */
function padList() {
  const api = padApi();
  if (api) return api.list();
  return livePads().map((p) => ({ key: padKey(p), name: p.id }));
}
/** Re-seed player 2's pad bindings after we replaced e.controls wholesale. */
function reseedPads() {
  const api = padApi();
  if (api && typeof api.reseed === 'function') api.reseed();
}

function readStore(key) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch { return null; }
}
function factoryControls() {
  const e = em();
  return e && e.defaultControllers ? JSON.parse(JSON.stringify(e.defaultControllers)) : { 0: {}, 1: {}, 2: {}, 3: {} };
}
/** Effective controls for the current game: per-game preset → global default → factory. */
function gameControls() {
  return readStore(GAME_KEY()) || readStore(DEFAULT_KEY()) || factoryControls();
}
/** The blob for whichever target is being edited right now. */
function targetControls() {
  return target === 'default' ? (readStore(DEFAULT_KEY()) || factoryControls()) : gameControls();
}
/** Which game / console / scope the pad profiles are read and written for. */
const padCtx = () => ({ gameId, sys: sysKey(), scope: target });
/** The pad model driving the player tab being edited, or '' if that slot is empty. */
function playerModel() {
  const gp = padForPlayer();
  return gp ? padModelKey(gp.id) : '';
}
/**
 * Load a mapping into the live emulator and re-arm key/gamepad handlers.
 * `base` keeps the blob as stored; each assigned pad's own profile is then
 * overlaid on top, so what the schematic shows in gamepad mode is what that
 * particular controller will really do.
 */
function loadInto(controls) {
  const e = em();
  if (!e) return;
  base = JSON.parse(JSON.stringify(controls || factoryControls()));
  e.controls = JSON.parse(JSON.stringify(base));
  applyPadProfiles(e, padCtx());
  // Only then seed player 2 from player 1: a pad WITH a profile is already
  // mapped and must not be overwritten, one without still needs the fallback.
  reseedPads();
  if (typeof e.setupKeys === 'function') e.setupKeys();
  if (typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
}
function switchTarget(t) {
  if (t === target) return;
  target = t;
  window.__marinControlScope = target;
  stopGp();
  listening = null;
  loadInto(targetControls());
  render();
}

function keyName(val) {
  const e = em();
  if (val === undefined || val === 0 || val === '') return '—';
  if (e && e.keyMap && e.keyMap[val] !== undefined) return String(e.keyMap[val]).toUpperCase();
  return String(val).toUpperCase();
}
function gpName(val, long) {
  if (!val) return '—';
  const s = String(val);
  if (AXIS_LABEL[s]) return AXIS_LABEL[s][long ? 1 : 0];
  const [base, dir] = s.split(':');
  // Controls on a pad with no standard mapping have no friendly name — show the
  // raw number instead of the internal token, so "Кн14" is at least something the
  // player can recognise when they look at what they just pressed.
  let label = GP_LABEL[base];
  if (!label) {
    const btn = /^GAMEPAD_(\d+)$/.exec(base);
    const axis = /^EXTRA_STICK_(\d+)$/.exec(base);
    label = btn ? `Кн${btn[1]}` : axis ? `Ось${axis[1]}` : base;
  }
  if (!dir) return label;
  // A hat bind is a compass direction, not a sign — "Ось9−" said nothing about
  // which way the d-pad was pushed, and two different directions printed the
  // same thing. Show the arrow the player actually pressed.
  const hat = parseHatBind(s);
  if (hat) return label + hatArrow(hat.step);
  return label + (dir[0] === '+' ? '+' : '−');
}

/** Console buttons for the current game, laid out like the real controller. */
function readButtons() {
  return currentLayout();
}

/** Save the game/console blob — keyboard and mouse binds. Never `e.controls`:
 *  that one carries the connected pad's own binds on top (see `base`). */
function persist() {
  if (!base) return;
  try { localStorage.setItem(storeKey(), JSON.stringify(base)); } catch { /* ignore */ }
}

/** Save the pad binds of the slot being edited into that controller's profile. */
function persistPad() {
  const e = em();
  const model = playerModel();
  if (!e || !model) return;
  writePadBinds(model, padCtx(), snapshotSlot(e.controls[player]));
}

/** Has this game anything of its own — a blob, or binds for a pad in your hands? */
function hasGameOverride() {
  if (readStore(GAME_KEY())) return true;
  const ctx = { gameId, sys: sysKey(), scope: 'game' };
  return livePads().some((p) => hasOwnPadBinds(padModelKey(p.id), ctx));
}

function bindingText(b) {
  const e = em();
  const c = e && e.controls[player] && e.controls[player][b.id];
  if (!c) return '—';
  if (mode === 'gp') return gpName(c.value2);
  return c.mouse !== undefined ? mouseName(c.mouse) : keyName(c.value);
}

function render() {
  const own = hasGameOverride();
  // The dot says "this game already has settings of its own", so it is obvious
  // whether what's on screen is inherited or yours — and whether the button
  // below has anything to throw away.
  targetsEl.innerHTML =
    `<button class="ctl-mode${target === 'game' ? ' active' : ''}" data-t="game">🎮 Эта игра${own ? ' •' : ''}</button>` +
    `<button class="ctl-mode${target === 'default' ? ' active' : ''}" data-t="default">🌐 Все игры консоли</button>`;
  targetsEl.querySelectorAll('[data-t]').forEach((t) => { t.onclick = () => switchTarget(t.dataset.t); });
  if (inheritEl) {
    // Only ever an option while editing THIS game: on the console-wide tab there
    // is no "everyone else" left to copy from.
    inheritEl.hidden = target !== 'game';
    inheritEl.disabled = !own;
    inheritEl.title = own
      ? 'Убрать личные настройки этой игры — она будет играться так же, как все остальные игры консоли'
      : 'У этой игры и так настройки, как у всех игр консоли';
  }

  modesEl.innerHTML =
    `<button class="ctl-mode${mode === 'kb' ? ' active' : ''}" data-m="kb">⌨ Клав/Мышь</button>` +
    `<button class="ctl-mode${mode === 'gp' ? ' active' : ''}" data-m="gp">🎮 Геймпад</button>`;
  modesEl.querySelectorAll('[data-m]').forEach((t) => {
    t.onclick = () => {
      mode = t.dataset.m;
      stopGp(); listening = null;
      hintHold = 0;
      hintEl.textContent = HINT[mode];
      // Any keys/mouse held during a gp-mode session mean nothing in kb mode
      // and vice-versa; clear so the fresh mode starts with an accurate paint.
      kbHeldKeys.clear(); kbHeldMouse.clear();
      render();
      if (mode === 'gp') startLive(); else { stopLive(); paintKbLive(); }
    };
  });

  playersEl.innerHTML = [0, 1].map((p) =>
    `<button class="ctl-tab${p === player ? ' active' : ''}" data-p="${p}">Игрок ${p + 1}</button>`).join('');
  playersEl.querySelectorAll('[data-p]').forEach((t) => {
    t.onclick = () => { player = +t.dataset.p; stopGp(); listening = null; render(); };
  });

  renderPadPicker();

  const items = readButtons();
  // Stick layouts need the extra vertical room the clusters take up.
  pad.classList.toggle('tall', items.some((b) => b.deco === 'ring'));
  pad.innerHTML = items.map((b) => {
    const pos = `left:${b.x}%;top:${b.y}%`;
    if (b.deco === 'ring') return `<div class="pad-ring" style="${pos}"></div>`;
    if (b.deco === 'cap') return `<div class="pad-cap" style="${pos}">${b.label}</div>`;
    const active = listening && listening.id === b.id;
    return `<button class="pad-btn ${b.cls}${active ? ' listening' : ''}" style="${pos}" data-id="${b.id}">
      <span class="pad-label">${b.label}</span>
      <span class="pad-key">${active ? '…' : bindingText(b)}</span>
    </button>`;
  }).join('');
  pad.querySelectorAll('[data-id]').forEach((btn) => {
    btn.onclick = () => startListen(+btn.dataset.id);
  });
  gpLiveKey = null; // fresh DOM: drop the cache so the next tick repaints held buttons
}

/**
 * "Игрок 1: <pad>  Игрок 2: <pad>" — who holds which controller, changeable on
 * the spot. Pads are auto-assigned in plug order, which is right most of the
 * time and wrong exactly when the two players sit down on the wrong sides; this
 * is the one control that fixes it without unplugging anything. Picking a pad
 * that belongs to the other player SWAPS them (see assignPad in player.js), so
 * a single click trades the controllers instead of leaving somebody padless.
 */
function renderPadPicker() {
  if (!padsEl) return;
  const pads = padList();
  padsEl.hidden = pads.length === 0;
  renderPadNote(pads);
  if (!pads.length) { padsEl.innerHTML = ''; return; }
  const sel = padSelection();
  padsEl.innerHTML = [0, 1].map((p) => {
    const mine = sel[p] || '';
    const opts = pads.map((g) =>
      `<option value="${g.key}"${g.key === mine ? ' selected' : ''}>${g.name}</option>`).join('');
    // No pad on this slot is a real state (one pad, two tabs) and has to be
    // selectable-from, not hidden — otherwise the select would silently show
    // somebody else's controller as if it were this player's.
    const none = `<option value=""${mine ? '' : ' selected'}>— нет геймпада</option>`;
    return `<label class="ctl-padpick${p === player ? ' active' : ''}">
      <span>Игрок ${p + 1}</span>
      <select data-gp-p="${p}">${mine ? '' : none}${opts}</select>
    </label>`;
  }).join('');
  padsEl.querySelectorAll('[data-gp-p]').forEach((s) => {
    s.onchange = () => {
      const api = padApi();
      if (api) api.assign(+s.dataset.gpP, s.value);
      stopGp(); listening = null;
      render();
    };
  });
}

/**
 * Say out loud whose bindings are being edited in gamepad mode. Without it the
 * per-pad store is invisible: two people with two different controllers see the
 * same schematic and no hint that what they bind lands in two separate places
 * (which is the whole point — a no-name pad's numbering means nothing to an
 * Xbox pad).
 */
function renderPadNote(pads) {
  if (!padNoteEl) return;
  const gp = mode === 'gp' ? padForPlayer() : null;
  padNoteEl.hidden = !gp;
  if (!gp) return;
  const name = (pads.find((p) => p.key === padKey(gp)) || {}).name || gp.id;
  // The store is keyed by MODEL, so a second pad of the same model shares this
  // profile — binding here changes that player's buttons too. Which is right
  // (same hardware, same numbering) but invisible, and "другой геймпад не
  // тронет" would be a straight lie in the one case where it matters.
  const twin = livePads().some((p) => p !== gp && padModelKey(p.id) === padModelKey(gp.id));
  padNoteEl.textContent = `🎮 Кнопки геймпада сохраняются отдельно для «${name}»`
    + (target === 'default' ? ' — для всех игр консоли.' : ' — только для этой игры.')
    + (twin
      ? ' Второй такой же геймпад играет по этим же кнопкам: они одинаковые по железу,'
        + ' и раскладка у них общая. Геймпад другой модели получит свою.'
      : ' Другой геймпад получит свои и этот не тронет.');
}

/** Why gamepad capture can't work for this player right now. */
function noPadHint() {
  if (!livePads().length) {
    return 'Геймпад не подключён. Если он воткнут, но не виден — нажмите на нём любую кнопку.';
  }
  return `У «Игрок ${player + 1}» нет геймпада — выберите его в списке сверху.`;
}

function startListen(id) {
  // Refuse the bind instead of arming a capture loop that can never fire: with
  // no pad on this slot the button would sit on "…" until Esc with no reason given.
  if (mode === 'gp' && !padForPlayer()) { hintEl.textContent = noPadHint(); return; }
  listening = { id };
  hintHold = 0;
  hintEl.textContent = mode === 'kb' ? 'Нажмите клавишу или кнопку мыши…' : 'Нажмите кнопку на геймпаде…';
  render();
  if (mode === 'gp') startGp();
}

function cancel() {
  listening = null;
  stopGp();
  hintHold = 0;
  hintEl.textContent = HINT[mode];
  render();
}

/** Write one binding into a mapping. A key and a mouse button share the slot, so
 *  whichever was just bound evicts the other. */
function applyPatch(slot, id, patch) {
  const c = slot[id] || (slot[id] = {});
  Object.assign(c, patch);
  if ('value' in patch) delete c.mouse;
  if ('mouse' in patch) delete c.value;
}

/**
 * Bind the button being listened on, and file it where it belongs: a gamepad
 * press goes to that controller's own profile, a key or mouse button to the
 * game's blob. Both go into the live mapping either way, so the press works on
 * the very next frame.
 */
function bind(patch) {
  const e = em();
  if (e && listening && e.controls[player]) {
    applyPatch(e.controls[player], listening.id, patch);
    if (mode === 'gp') {
      persistPad();
      if (typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
    } else {
      applyPatch(base[player] || (base[player] = {}), listening.id, patch);
      persist();
      if (typeof e.setupKeys === 'function') e.setupKeys();
    }
  }
  cancel();
}

// ---- keyboard capture ----
function onKey(ev) {
  if (listening && mode === 'kb') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (ev.key === 'Escape') { cancel(); return; }
    bind({ value: ev.keyCode });
    return;
  }
  if (listening && ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); cancel(); return; }
  if (isOpen() && ev.key === 'Escape') { ev.preventDefault(); ev.stopImmediatePropagation(); close(); return; }
  // Live highlight: while the mapper is open in kb mode, a held key lights up
  // every pad button bound to it. Skip OS keyrepeats — the Set dedupes anyway,
  // but the guard also skips a wasteful repaint.
  if (isOpen() && mode === 'kb' && !kbHeldKeys.has(ev.keyCode)) {
    kbHeldKeys.add(ev.keyCode);
    paintKbLive();
  }
}
function onKeyUp(ev) {
  if (kbHeldKeys.delete(ev.keyCode) && isOpen() && mode === 'kb') paintKbLive();
}

// ---- mouse-button capture (keyboard mode) ----
// While a pad button is "listening" in kb mode, a mousedown on that same button
// binds the pressed mouse button. A trailing left-click would otherwise re-arm
// the button, so we swallow exactly the one click that follows a left bind.
let swallowClick = false;
function onMouseDown(ev) {
  if (listening && mode === 'kb') {
    const btn = ev.target.closest('.pad-btn');
    if (btn && +btn.dataset.id === listening.id) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.button === 0) swallowClick = true;
      bind({ mouse: ev.button });
      return;
    }
  }
  // Live highlight (kb mode): a physical hold lights bound pad buttons up. Runs
  // for clicks on the pad itself too — the click either binds (branch above) or
  // falls through here, so a mouse-bound button still lights on its own press.
  if (isOpen() && mode === 'kb' && !kbHeldMouse.has(ev.button)) {
    kbHeldMouse.add(ev.button);
    paintKbLive();
  }
}
function onMouseUp(ev) {
  if (kbHeldMouse.delete(ev.button) && isOpen() && mode === 'kb') paintKbLive();
}
function onClickCapture(ev) {
  if (swallowClick) { swallowClick = false; ev.preventDefault(); ev.stopImmediatePropagation(); }
}

// ---- gamepad capture ----
/**
 * The pad driving the player tab being edited. Every capture below used to read
 * the FIRST connected pad, so binding "Игрок 2" silently listened to player 1's
 * controller. The player -> pad assignment lives in EmulatorJS' gamepadSelection
 * (keyed `id_index`, maintained by syncEjsGamepads in player.js).
 *
 * When this slot has no pad, fall back only to a pad nobody else owns — never to
 * another player's controller. Falling back to `pads[0]` was the original bug in
 * a narrower form: it read player 1's pad while claiming to configure player 2.
 * With nothing free we return null and the UI says the slot has no pad, which is
 * at least the truth and is fixable right there in the picker.
 */
function padForPlayer() {
  const pads = livePads();
  const sel = padSelection();
  const key = sel[player];
  if (key) {
    const match = pads.find((p) => padKey(p) === key);
    if (match) return match;
  }
  return pads.find((p) => !sel.includes(padKey(p))) || null;
}

function snapshotGp() {
  const gp = padForPlayer();
  if (!gp) return null;
  noteHatAxes(gp);
  return { buttons: gp.buttons.map((b) => b.pressed), axes: gp.axes.slice() };
}
function detectGp(base) {
  const gp = padForPlayer();
  if (!gp) return null;
  noteHatAxes(gp);
  for (let i = 0; i < gp.buttons.length; i++) {
    if (gp.buttons[i].pressed && (!base || !base.buttons[i])) return { value2: gpButtonName(i) };
  }
  // All axes, not just the first four: on a pad with no standard mapping the
  // d-pad is typically a hat switch on a high-numbered axis. The baseline check
  // also keeps axes that REST at a non-zero value (common for triggers) from
  // binding themselves the moment capture starts.
  for (let a = 0; a < gp.axes.length; a++) {
    const v = gp.axes[a];
    const bv = base ? (base.axes[a] || 0) : 0;
    // A hat rests FAR outside a stick's range (3.2857 on the DragonRise pads),
    // so the baseline guard below disqualified the whole axis and the d-pad
    // captured nothing at all. Bind the direction it is pointing instead —
    // which is also the only thing that can tell ← from ↓ on a hat, since both
    // are just "some value on axis 9". See pad-hat.js.
    if (isHatAxis(gp, a)) {
      const k = hatStep(v);
      if (k >= 0 && k !== hatStep(bv)) return { value2: hatBind(gpAxisName(a), k) };
      continue;
    }
    if (Math.abs(v) > 0.6 && Math.abs(bv) < 0.4) {
      return { value2: `${gpAxisName(a)}:${v > 0 ? '+1' : '-1'}` };
    }
  }
  return null;
}
// ---- live highlight (gamepad mode) ----
// Bindings run button-id -> gamepad name, so to light up the schematic we invert
// them: poll which gamepad names are held right now, then paint every pad button
// bound to one of them. Only in `gp` mode — in kb mode the pad shows keys, and a
// gamepad press lighting them up would say nothing about the keyboard mapping.
/** Gamepad names currently held, in the same `value2` form bindings are stored in. */
function pressedNames() {
  const out = new Set();
  const gp = padForPlayer();
  if (!gp) return out;
  noteHatAxes(gp);
  for (let i = 0; i < gp.buttons.length; i++) {
    if (gp.buttons[i].pressed) out.add(gpButtonName(i));
  }
  for (let a = 0; a < gp.axes.length; a++) {
    const v = gp.axes[a];
    // A hat only ever holds ONE of nine positions, and its centred one reads as
    // a hard push to a sign test — which is why an untouched pad used to sit on
    // «Ось9+ — не назначено». Report the direction, or nothing when centred.
    if (isHatAxis(gp, a)) {
      const k = hatStep(v);
      if (k >= 0) out.add(hatBind(gpAxisName(a), k));
      continue;
    }
    if (Math.abs(v) > 0.6) out.add(`${gpAxisName(a)}:${v > 0 ? '+1' : '-1'}`);
  }
  return out;
}
/** Paint the held buttons onto the existing DOM (never re-render: 60fps innerHTML would flicker). */
function paintLive(names) {
  const e = em();
  const ctrls = (e && e.controls[player]) || {};
  // Not a plain `names.has`: a hat bound to ← is genuinely held while the pad
  // reports ↖, and both the highlight and the "not bound" line have to agree
  // with the core about that (see bindMatches).
  const held = [...names];
  const answers = (v) => !!v && held.some((n) => bindMatches(v, n));
  pad.querySelectorAll('.pad-btn').forEach((btn) => {
    const c = ctrls[+btn.dataset.id];
    // The button awaiting a rebind is showing "…" — leave it to the capture loop.
    const on = !!(c && answers(c.value2)) && !(listening && listening.id === +btn.dataset.id);
    btn.classList.toggle('pressed', on);
  });
  if (listening || hintBusy()) return; // the hint belongs to the prompt / a confirmation
  if (!padForPlayer()) { hintEl.textContent = noPadHint(); return; }
  const unbound = held.find((n) => !Object.values(ctrls).some((c) => c && bindMatches(c.value2, n)));
  hintEl.textContent = unbound ? `${gpName(unbound, true)} — не назначено` : HINT[mode];
}

// ---- live highlight (keyboard/mouse mode) ----
// Same visual as the gamepad path: press a key or mouse button while the mapper
// is open and every pad button bound to it lights up. Event-driven (no rAF)
// because kb/mouse only fire on state change, unlike gamepad polling.
function paintKbLive() {
  if (!pad) return;
  const e = em();
  const ctrls = (e && e.controls[player]) || {};
  pad.querySelectorAll('.pad-btn').forEach((btn) => {
    const c = ctrls[+btn.dataset.id];
    const held = !!c && (
      (c.mouse !== undefined && kbHeldMouse.has(c.mouse)) ||
      (c.value !== undefined && c.value !== 0 && kbHeldKeys.has(c.value))
    );
    const on = held && !(listening && listening.id === +btn.dataset.id);
    btn.classList.toggle('pressed', on);
  });
  if (listening || hintBusy()) return;
  // Feature-match the gp path: if the player is pressing a key or mouse button
  // that isn't bound to anything, say so — otherwise a missing highlight reads
  // as "the highlight is broken" instead of "this input goes nowhere."
  const boundKey = (v) => Object.values(ctrls).some((c) => c && c.value === v && c.mouse === undefined);
  const boundMouse = (b) => Object.values(ctrls).some((c) => c && c.mouse === b);
  const unboundKey = [...kbHeldKeys].find((k) => !boundKey(k));
  const unboundMouse = [...kbHeldMouse].find((b) => !boundMouse(b));
  if (unboundKey !== undefined) hintEl.textContent = `${keyName(unboundKey)} — не назначено`;
  else if (unboundMouse !== undefined) hintEl.textContent = `${mouseName(unboundMouse)} — не назначено`;
  else hintEl.textContent = HINT[mode];
}

function clearHeld() {
  if (!kbHeldKeys.size && !kbHeldMouse.size) return;
  kbHeldKeys.clear();
  kbHeldMouse.clear();
  if (isOpen() && mode === 'kb') paintKbLive();
}
function liveTick() {
  if (!isOpen() || mode !== 'gp') { gpLiveRAF = null; gpLiveKey = null; return; }
  const names = pressedNames();
  const key = [...names].sort().join(',');
  if (key !== gpLiveKey) { gpLiveKey = key; paintLive(names); }
  gpLiveRAF = requestAnimationFrame(liveTick);
}
function startLive() {
  if (gpLiveRAF || mode !== 'gp') return;
  gpLiveKey = null;
  gpLiveRAF = requestAnimationFrame(liveTick);
}
function stopLive() {
  if (gpLiveRAF) cancelAnimationFrame(gpLiveRAF);
  gpLiveRAF = null;
  gpLiveKey = null;
}

function startGp() {
  gpBaseline = snapshotGp();
  const tick = () => {
    if (!listening || mode !== 'gp') { gpRAF = null; return; }
    const found = detectGp(gpBaseline);
    if (found) { bind(found); return; }
    gpRAF = requestAnimationFrame(tick);
  };
  gpRAF = requestAnimationFrame(tick);
}
function stopGp() {
  if (gpRAF) { cancelAnimationFrame(gpRAF); gpRAF = null; }
  gpBaseline = null;
}

function open() {
  const e = em();
  if (!e) return;
  const sysName = document.getElementById('gameSys')?.textContent || '';
  titleEl.textContent = sysName ? `Управление · ${sysName}` : 'Управление';
  listening = null;
  target = 'game';
  // player.js re-derives the live mapping when pads come and go; tell it which
  // scope is on screen so its refresh doesn't drop the console-wide preview.
  window.__marinControlScope = target;
  loadInto(gameControls());
  hintEl.textContent = HINT[mode];
  overlay.hidden = false;
  // Pause the game. In LAN netplay this freezes BOTH peers cooperatively and
  // shows the other player a framed overlay (see player.js __marinMenuPause),
  // instead of EmulatorJS pause() which would halt only this side and desync.
  try {
    if (window.__marinMenuPause) window.__marinMenuPause(true, 'настраивает управление', 'controls');
    else if (typeof e.pause === 'function') e.pause();
  } catch { /* ignore */ }
  render();
  startLive();
  if (mode === 'kb') paintKbLive();
}

/**
 * «Сбросить к стандартным» for the pad half. Dropping the profiles is not enough
 * on the per-game tab: with them gone the pad would fall back to its console-wide
 * profile, which is somebody's custom mapping and not "заводские". So for a pad
 * that has one, write the factory binds over it at this scope to shadow it.
 */
function resetPadProfiles(factory) {
  const ctx = padCtx();
  clearPadBinds(ctx);
  if (ctx.scope !== 'game') return;
  const snap = snapshotSlot(factory[0]);
  for (const gp of livePads()) {
    const model = padModelKey(gp.id);
    if (readPadBinds(model, { ...ctx, scope: 'default' })) writePadBinds(model, ctx, snap);
  }
}

/**
 * «Как у всех игр» — throw away everything this game holds on its own (its blob
 * AND every pad's per-game binds) so it plays exactly like the rest of the
 * console. Mirrors the same button in the audio-rumble panel: nothing is copied,
 * the game simply stops having an opinion, so later changes to the console-wide
 * settings reach it too.
 */
function inheritDefaults() {
  if (target !== 'game') return;
  try { localStorage.removeItem(GAME_KEY()); } catch { /* ignore */ }
  clearPadBinds({ gameId, sys: sysKey(), scope: 'game' });
  loadInto(gameControls());
  render();
  say('Готово: эта игра теперь настроена как все игры консоли');
}

/** Close the whole window. Exported so the rumble view's ✕ can shut the panel
 *  it lives inside rather than only stepping back to the bindings. */
export function closeControlMapper() { close(); }

function close() {
  listening = null;
  stopGp();
  stopLive();
  kbHeldKeys.clear(); kbHeldMouse.clear();
  // Always reopen on the bindings, never on whichever sub-view was last up.
  showRumbleMain();
  overlay.hidden = true;
  // Restore this game's effective mapping (we may have been previewing the default).
  target = 'game';
  window.__marinControlScope = '';
  loadInto(gameControls());
  try {
    if (window.__marinMenuPause) window.__marinMenuPause(false, '', 'controls');
    else { const e = em(); if (e && typeof e.play === 'function') e.play(); }
  } catch { /* ignore */ }
}

export function initControlMapper(id) {
  gameId = id;
  overlay = document.getElementById('ctlOverlay');
  pad = document.getElementById('ctlPad');
  playersEl = document.getElementById('ctlPlayers');
  modesEl = document.getElementById('ctlModes');
  hintEl = document.getElementById('ctlHint');
  titleEl = document.getElementById('ctlTitle');
  targetsEl = document.getElementById('ctlTargets');
  padsEl = document.getElementById('ctlPads');
  padNoteEl = document.getElementById('ctlPadNote');
  inheritEl = document.getElementById('ctlInherit');
  if (!overlay) return;

  // player.js calls this when a pad is plugged in, unplugged, or reassigned, so
  // the picker and the capture target follow the hardware without reopening the
  // dialog (or restarting the game). Reload as well as redraw: the pad that just
  // arrived brings its own bindings, and the one that left takes its own away.
  window.__marinPadsChanged = () => {
    if (!isOpen()) return;
    loadInto(targetControls());
    render();
  };
  // The rumble view lives inside this window, and its strength is per pad too —
  // so it edits the controller of whichever player tab is up here.
  window.__marinActivePad = () => padForPlayer();

  document.getElementById('ctlBtn').onclick = () => (isOpen() ? close() : open());
  document.getElementById('ctlClose').onclick = close;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.getElementById('ctlReset').onclick = () => {
    const e = em();
    if (!e || !e.defaultControllers) return;
    const factory = factoryControls();
    resetPadProfiles(factory);
    // loadInto() re-seeds player 2 (factory defaults are player-1-only, so
    // without it "Сбросить" silently kills the second controller) and re-arms
    // the handlers; persist() then writes the blob it just built.
    loadInto(factory);
    persist();
    render();
  };
  if (inheritEl) inheritEl.onclick = inheritDefaults;
  // Capture-phase so a rebind keypress never leaks into gameplay.
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('mouseup', onMouseUp, true);
  window.addEventListener('click', onClickCapture, true);
  // A key released while our window doesn't have focus (Alt-Tab, dialog steals
  // focus) never produces a keyup here, so wipe held state on blur — otherwise
  // that button stays lit until the user presses-and-releases the same key.
  window.addEventListener('blur', clearHeld);
  // Keep the OS context menu from popping when binding the right mouse button.
  overlay.addEventListener('contextmenu', (e) => { if (isOpen()) e.preventDefault(); });
}
