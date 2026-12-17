// MARIN: how hard the pad is actually driven, and the panel behind «Управление».
//
// This is deliberately NOT part of rumble-audio.js. That module decides WHEN to
// buzz from a Sega/NES soundtrack; this one decides HOW HARD any buzz comes out,
// whoever asked for it — the audio detector, a PS1 game through SwanStation, or
// a save confirmation. Keeping them apart is what makes the numbers survive a
// change of pad: sensitivity belongs to a game's soundtrack, strength belongs to
// the hardware in your hands.
//
// Hence the split by PAD, with a per-backend pair underneath it. A DirectInput
// pad driven over raw HID (see src-tauri/src/rumble.rs) and an XInput pad driven
// by Chromium have nothing in common physically — motors of different sizes, and
// two completely different drive paths — and even two browser pads differ enough
// that one number cannot serve both. Turning the cheap pad up to where it can be
// felt used to mean an Xbox pad would later hammer at the same number, which is
// exactly the surprise this avoids: every controller keeps its own pair, created
// from its backend's the first time that pad is tuned.

import { padModelKey } from './pad-profile.js';

const KEY = 'seg.rumble.out';
const LEGACY_KEY = 'seg.rumble'; // pre-split: one `strength` for everything

// Pads the user adopted by hand, as [[vid, pid], …]. The Rust side matches pads
// by USB id (see KNOWN in rumble.rs), which covers the one chip we have a
// capture for and nothing else — so a pad that speaks the same protocol under a
// different id stays silent with no way to say otherwise. This list is that way:
// tested on the user's own desk, confirmed by their own hand, and kept here
// rather than in Rust because it is their finding, not ours.
const ADOPTED_KEY = 'seg.rumble.adopted';

export function adoptedPads() {
  try {
    const v = JSON.parse(localStorage.getItem(ADOPTED_KEY));
    if (!Array.isArray(v)) return [];
    return v.filter((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isInteger(n)));
  } catch { return []; }
}

function addAdopted(vid, pid) {
  const list = adoptedPads();
  if (!list.some(([a, b]) => a === vid && b === pid)) list.push([vid, pid]);
  try { localStorage.setItem(ADOPTED_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}

// Separate multipliers per motor, because they are not interchangeable: the
// small one is lighter, spins up on less mass and is the one that disappears
// first when a game asks for a gentle effect. Both start at 100% — "as the game
// asked", the honest starting point to judge a pad from — and are turned down
// or up from there.
const DEFAULTS = {
  enabled: true,
  native: { big: 1.0, small: 1.0 },
  browser: { big: 1.0, small: 1.0 },
};

// How long one hit drives the motors. This used to be a per-pad slider («Длина
// удара»), on the reasoning that spinning up an eccentric mass is a property of
// the controller and only the person holding it can judge it. What killed the
// slider is that nothing left in MARIN reads it. It was written for the authors
// of a hit — the audio detector and the memory watcher — and both are dormant
// now: rumble runs on PS1 alone (RUMBLE_SYSTEMS in player.js), where the length
// is not ours to pick. There the core says when to buzz and for how long, and
// startPsxRumblePump holds each poll for a fixed span that has to stay longer
// than its own 40 ms interval or a continuous effect would stutter. So the knob
// moved nothing but its own test button, and a control whose only effect is its
// preview is worse than no control. The constant stays because the dormant
// detectors still ask for a length — put a console back in RUMBLE_SYSTEMS and
// they get the same 100 ms the slider defaulted to.
const HIT_LEN_MS = 100;

// Gain can go past 1.0, because 100% is not the ceiling of the hardware, it is
// the ceiling of what the GAME asks for. A Sega hit at 0.5 leaves half the
// motor unused; 180% lifts that hit to where it can be felt. What it cannot do
// is push a full-force effect any further — those already sit at the motor's
// maximum and simply clip, which is why the panel says so out loud.
const MAX_GAIN = 2;

const clamp01 = (v) => Math.max(0, Math.min(1, +v || 0));
const clampGain = (v) => Math.max(0, Math.min(MAX_GAIN, +v || 0));
// A stored `len` from before the slider was removed is dropped here rather than
// migrated: there is nothing left to feed it to.
const pair = (raw, def) => ({
  big: clampGain(raw?.big ?? def.big),
  small: clampGain(raw?.small ?? def.small),
});

function read() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
  if (!raw || typeof raw !== 'object') {
    // First run after the split: carry over whatever single strength was tuned
    // before, so nobody's setting silently resets to a default.
    let legacy = null;
    try { legacy = JSON.parse(localStorage.getItem(LEGACY_KEY)); } catch { /* ignore */ }
    const s = legacy && typeof legacy.strength === 'number' ? clamp01(legacy.strength) : null;
    return s === null ? { ...DEFAULTS, pads: {} } : {
      ...DEFAULTS,
      browser: { big: s, small: s * 0.7 },
      pads: {},
    };
  }
  // `pads` is keyed by controller model (pad-profile.js), so a pad keeps its
  // strength across replugs and across which player is holding it.
  const pads = {};
  for (const [model, v] of Object.entries(raw.pads || {})) {
    if (v && typeof v === 'object') pads[model] = pair(v, DEFAULTS.browser);
  }
  return {
    enabled: raw.enabled !== false,
    native: pair(raw.native, DEFAULTS.native),
    browser: pair(raw.browser, DEFAULTS.browser),
    pads,
  };
}

let settings = read();
function write() {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}

/** Is rumble switched on at all? Checked before any work is done. */
export function rumbleEnabled() { return settings.enabled; }

const backendPair = (b) => (b === 'native' ? settings.native : settings.browser);
/**
 * This pad's own pair. `create` makes one on the first edit, seeded from the
 * backend's — so a pad tuned today doesn't drag every other pad with it, and a
 * pad tuned before this existed doesn't jump back to factory now.
 */
function padPair(model, backend, create) {
  if (!model) return null;
  if (settings.pads[model]) return settings.pads[model];
  if (!create) return null;
  const src = backendPair(backend);
  settings.pads[model] = { big: src.big, small: src.small };
  return settings.pads[model];
}

/**
 * Scale a request onto the pad that will carry it.
 * `strong`/`weak` are the CALLER's intent in 0..1 — for PS1 that is what the
 * game itself asked for through the core, for Sega/NES what the audio detector
 * made of a hit. A pad with no settings of its own falls back to its backend's
 * pair. Returns null when rumble is off, so callers skip the work.
 */
export function scaleForPad(strong, weak, padId, backend) {
  if (!settings.enabled) return null;
  const m = padPair(padId ? padModelKey(padId) : '', backend, false) || backendPair(backend);
  // Clamped after the gain, not before: a boost above 100% is allowed to lift a
  // quiet effect, and only saturates once it reaches what the motor can do.
  return { strong: clamp01(clamp01(strong) * m.big), weak: clamp01(clamp01(weak) * m.small) };
}

/**
 * How long a hit should drive the motors, in milliseconds.
 *
 * Read by whoever AUTHORS a hit — the audio detector and the memory watcher —
 * rather than passed in: the caller knows that something happened in the game,
 * it has no business knowing how long a controller needs to say so. Both those
 * callers are dormant today; see HIT_LEN_MS for why this stopped being a
 * setting and became a constant.
 */
export function hitLenMs() { return HIT_LEN_MS; }

// ---- panel ----------------------------------------------------------------
// Lives inside «Управление» as a second view (the same shape as the save
// panel's ⚙ shortcut editor): the chip in the header switches rumble off and
// on, its button opens this.

let mainEl, viewEl, chipEl, toggleEl, toggleViewEl;
let bigEl, bigVal, smallEl, smallVal, whoEl, noteEl;
let doRumble = null, isNative = () => false, sysName = '';
// Supplied by player.js: which controller the panel edits, how it is driven, and
// its `id_index` key so a test buzzes that pad alone.
let activePad = () => null, padBackendOf = null, keyOfPad = null;
// The adoption wizard's way out to the native side, and its one precondition.
let scanPads = null, tryPad = null, onAdopt = null, noRumbleNow = () => false;

const pct = (v) => Math.round(v * 100) + '%';
/** Mark anything past 100% — that is the point where strong effects start to
 *  clip, so it should look different from turning the pad down. */
const showVal = (el, v) => { el.textContent = pct(v); el.classList.toggle('over', v > 1); };
const padOf = () => { try { return activePad(); } catch { return null; } };
const backend = () => {
  const p = padOf();
  if (p && padBackendOf) return padBackendOf(p);
  return isNative() ? 'native' : 'browser';
};
const modelOf = () => { const p = padOf(); return p ? padModelKey(p.id) : ''; };
/** The pair shown on the sliders: this pad's own, else its backend's. */
const current = () => padPair(modelOf(), backend(), false) || backendPair(backend());
/** The pair a drag writes to — the first edit gives the pad settings of its own. */
const edited = () => padPair(modelOf(), backend(), true) || backendPair(backend());

/** Test one motor on its own — the only way to tell "the small motor is weak"
 *  from "the small motor never gets asked". Sent as a FULL-force hit (1.0) and
 *  left for the normal path to scale, so what you feel is exactly what the
 *  hardest moment in a game will feel like at these settings. Passing the
 *  slider value here instead would apply the gain twice — squaring it below
 *  100%, and hiding the clipping above. Only the pad being edited buzzes, not
 *  every controller in the room. */
function test(big, small) {
  if (!doRumble) return;
  const p = padOf();
  doRumble(big ? 1 : 0, small ? 1 : 0, HIT_LEN_MS, (p && keyOfPad) ? keyOfPad(p) : '');
}

/** "Xbox 360 Controller (XInput STANDARD GAMEPAD)" -> "Xbox 360 Controller". */
const shortName = (id) => String(id || '').replace(/\s*\(.*\)\s*/g, '').trim() || 'Геймпад';

const NOTE_PSX = 'На PS1 силу задаёт сама игра — ядро передаёт её из кода игры. '
  + 'Эти ползунки работают как общая громкость поверх: 100% — как просит игра, меньше — тише.';
const NOTE_AUDIO = 'На Sega и Денди вибрации в железе не существует — её целиком задаём мы, '
  + 'по звуку игры. Здесь сила удара, а то, ЧТО считать ударом, настраивается кнопкой '
  + '«Вибрация от звука» в верхней панели.';

function syncPanel() {
  if (!viewEl) return;
  const m = current();
  toggleEl.checked = settings.enabled;
  toggleViewEl.checked = settings.enabled;
  chipEl.classList.toggle('off', !settings.enabled);
  viewEl.classList.toggle('off', !settings.enabled);
  bigEl.value = Math.round(m.big * 100);
  smallEl.value = Math.round(m.small * 100);
  showVal(bigVal, m.big);
  showVal(smallVal, m.small);
  syncWho();
  noteEl.textContent = sysName === 'psx' ? NOTE_PSX : NOTE_AUDIO;
  renderAdopt();
}

function syncWho() {
  if (!whoEl) return;
  // Name the controller these numbers belong to: every pad keeps its own pair,
  // so without this the sliders look global and moving them looks like it
  // changed nothing once the other pad is picked up.
  const p = padOf();
  const own = !!(p && settings.pads[padModelKey(p.id)]);
  whoEl.textContent = p
    ? `Сила для «${shortName(p.id)}»`
      + (own ? ' — своя у этого геймпада. ' : ' — пока общая, но первая же правка станет его личной. ')
      + 'Другой геймпад хранит свою силу отдельно.'
    : (backend() === 'native'
      ? 'Геймпада сейчас нет. Это значения для пада, который MARIN крутит напрямую, — '
        + 'с ними начнёт любой новый геймпад без вибрации через браузер.'
      : 'Геймпада сейчас нет. Это значения по умолчанию для падов с вибрацией от браузера '
        + '(XInput, DualShock, DualSense) — с них начнёт любой новый геймпад.');
}

// ---- adoption wizard ------------------------------------------------------
// Shown ONLY when the pad in hand has no rumble at all — neither Chromium's nor
// ours. A pad that already buzzes has nothing to gain here and would only be
// poked with a protocol that isn't its own, so the offer stays hidden rather
// than becoming one more setting to wonder about.

let adoptEl = null;
let adoptState = 'idle'; // idle | scanning | ask | none | done | failed
let adoptList = [], adoptIdx = 0;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const ADOPT_INTRO =
  'Эта проверка нужна, только если вибрация не работает. Если геймпад уже вибрирует — ничего здесь трогать не надо.'
  + '<br><br>MARIN узнаёт такие геймпады по модели, и этот ему незнаком. Можно проверить наугад: '
  + 'MARIN пошлёт короткий импульс, а вы скажете, почувствовали его или нет. Проверяются только геймпады '
  + 'и джойстики, и до вашего ответа ничего не запоминается.';

function renderAdopt() {
  if (!adoptEl) return;
  if (!noRumbleNow() && adoptState === 'idle') { adoptEl.hidden = true; return; }
  adoptEl.hidden = false;
  const cand = adoptList[adoptIdx];
  const head = '<div class="cheat-cfg-title">Геймпад не вибрирует?</div>';
  if (adoptState === 'scanning') {
    adoptEl.innerHTML = head + '<div class="cheat-cfg-note">Ищу геймпады…</div>';
    return;
  }
  if (adoptState === 'ask' && cand) {
    adoptEl.innerHTML = head
      + `<div class="cheat-cfg-note">Импульс отправлен на «${esc(cand.name)}». Почувствовали вибрацию?</div>`
      + '<div class="rmb-tests">'
      + '<button class="btn" id="ctlRmbYes">Да, почувствовал</button>'
      + `<button class="btn" id="ctlRmbNo">${adoptIdx + 1 < adoptList.length ? 'Нет, дальше' : 'Нет'}</button>`
      + '<button class="btn" id="ctlRmbAgain">Ещё раз</button>'
      + '</div>';
    adoptEl.querySelector('#ctlRmbYes').onclick = () => {
      addAdopted(cand.vid, cand.pid);
      adoptState = 'done';
      renderAdopt();
      onAdopt?.();
    };
    adoptEl.querySelector('#ctlRmbNo').onclick = () => { adoptIdx += 1; pulse(); };
    adoptEl.querySelector('#ctlRmbAgain').onclick = () => pulse(adoptIdx);
    return;
  }
  if (adoptState === 'done' && cand) {
    adoptEl.innerHTML = head
      + `<div class="cheat-cfg-note">Готово: «${esc(cand.name)}» запомнен, вибрация для него включена. `
      + 'Настроить силу можно ползунками выше.</div>'
      + '<div class="rmb-tests"><button class="btn" id="ctlRmbRetry">Проверить другой</button></div>';
    adoptEl.querySelector('#ctlRmbRetry').onclick = startAdopt;
    return;
  }
  if (adoptState === 'none' || adoptState === 'failed') {
    adoptEl.innerHTML = head + '<div class="cheat-cfg-note">'
      + (adoptState === 'none'
        ? 'Подходящих геймпадов не нашлось — этот управляется другим протоколом, и напрямую MARIN его не раскрутит.'
        : 'Ни один из найденных геймпадов не отозвался. Скорее всего, вибрация у него устроена иначе.')
      + '</div><div class="rmb-tests"><button class="btn" id="ctlRmbRetry">Проверить ещё раз</button></div>';
    adoptEl.querySelector('#ctlRmbRetry').onclick = startAdopt;
    return;
  }
  adoptEl.innerHTML = head
    + `<div class="cheat-cfg-note">${ADOPT_INTRO}</div>`
    + '<div class="rmb-tests"><button class="btn" id="ctlRmbFind">Проверить геймпад</button></div>';
  adoptEl.querySelector('#ctlRmbFind').onclick = startAdopt;
}

/** Buzz candidate `i` and ask about it. Candidates that refuse the write are
 *  skipped silently — there is nothing for the user to judge on those. */
async function pulse(i = adoptIdx) {
  adoptIdx = i;
  while (adoptIdx < adoptList.length) {
    const c = adoptList[adoptIdx];
    let ok = false;
    try { ok = await tryPad(c.vid, c.pid, 450); } catch { ok = false; }
    if (ok) { adoptState = 'ask'; renderAdopt(); return; }
    adoptIdx += 1;
  }
  adoptState = adoptList.length ? 'failed' : 'none';
  renderAdopt();
}

async function startAdopt() {
  if (!scanPads || !tryPad) return;
  adoptState = 'scanning';
  adoptList = []; adoptIdx = 0;
  renderAdopt();
  try { adoptList = (await scanPads()) || []; } catch { adoptList = []; }
  if (!adoptList.length) { adoptState = 'none'; renderAdopt(); return; }
  await pulse(0);
}

function setEnabled(on) {
  settings.enabled = !!on;
  write();
  syncPanel();
  if (settings.enabled) test(true, true);
}

export const rumbleViewOpen = () => !!(viewEl && !viewEl.hidden);

export function showRumbleMain() {
  if (!viewEl) return;
  viewEl.hidden = true;
  if (mainEl) mainEl.hidden = false;
}
function showRumbleView() {
  if (!viewEl) return;
  if (mainEl) mainEl.hidden = true;
  viewEl.hidden = false;
  // Reopen on the offer, not on last visit's verdict — including a successful
  // one. If the adoption worked the block is hidden anyway (the pad now has
  // rumble); if the user answered "да" on the wrong pad, this is what lets them
  // come back and try another instead of facing a permanent "Готово".
  adoptState = 'idle';
  syncPanel();
}

/**
 * Wire the panel. `rumbleFn` is player.js's rumble(); `isNativeBackend` reports
 * whether the native HID backend is the one in use when no pad is around;
 * `activePad`/`padBackend`/`padKey` name the controller being edited (its
 * strength is stored per pad); `sys` picks the wording (PS1 gets its force from
 * the game, Sega/NES from our own detector).
 */
export function initRumbleOut({
  rumble: rumbleFn, isNativeBackend, activePad: activePadFn, padBackend, padKey, sys = '', onClose,
  scan, tryPad: tryPadFn, onAdopted, noRumble,
} = {}) {
  doRumble = rumbleFn || null;
  if (typeof isNativeBackend === 'function') isNative = isNativeBackend;
  if (typeof activePadFn === 'function') activePad = activePadFn;
  if (typeof padBackend === 'function') padBackendOf = padBackend;
  if (typeof padKey === 'function') keyOfPad = padKey;
  if (typeof scan === 'function') scanPads = scan;
  if (typeof tryPadFn === 'function') tryPad = tryPadFn;
  if (typeof onAdopted === 'function') onAdopt = onAdopted;
  if (typeof noRumble === 'function') noRumbleNow = noRumble;
  sysName = sys;

  mainEl = document.getElementById('ctlMain');
  viewEl = document.getElementById('ctlRmbView');
  chipEl = document.getElementById('ctlRmbChip');
  toggleEl = document.getElementById('ctlRmbToggle');
  toggleViewEl = document.getElementById('ctlRmbToggleView');
  bigEl = document.getElementById('ctlRmbBig');
  bigVal = document.getElementById('ctlRmbBigVal');
  smallEl = document.getElementById('ctlRmbSmall');
  smallVal = document.getElementById('ctlRmbSmallVal');
  whoEl = document.getElementById('ctlRmbWho');
  noteEl = document.getElementById('ctlRmbNote');
  adoptEl = document.getElementById('ctlRmbAdopt');
  if (!viewEl) return;

  document.getElementById('ctlRmbBtn').onclick = showRumbleView;
  document.getElementById('ctlRmbBack').onclick = showRumbleMain;
  document.getElementById('ctlRmbClose').onclick = () => { showRumbleMain(); onClose?.(); };

  toggleEl.onchange = () => setEnabled(toggleEl.checked);
  toggleViewEl.onchange = () => setEnabled(toggleViewEl.checked);

  const slider = (el, valEl, key) => {
    el.oninput = () => {
      const m = edited();
      m[key] = el.value / 100;
      showVal(valEl, m[key]);
      write();
      // The first drag turns "inherited from the backend" into this pad's own
      // pair, and the note above says which of the two you are looking at.
      syncWho();
    };
    // Preview on release, not on every pixel of the drag: one effect per drag
    // instead of a queue of them lagging behind the thumb.
    el.onchange = () => test(key === 'big', key === 'small');
  };
  slider(bigEl, bigVal, 'big');
  slider(smallEl, smallVal, 'small');

  document.getElementById('ctlRmbTestBig').onclick = () => test(true, false);
  document.getElementById('ctlRmbTestSmall').onclick = () => test(false, true);
  document.getElementById('ctlRmbTestBoth').onclick = () => test(true, true);
  document.getElementById('ctlRmbReset').onclick = () => {
    // Factory values for THIS pad — not "inherit the backend's again", which
    // would silently hand it whatever another pad left in the shared pair.
    Object.assign(edited(), backend() === 'native' ? DEFAULTS.native : DEFAULTS.browser);
    write();
    syncPanel();
  };

  syncPanel();
}
