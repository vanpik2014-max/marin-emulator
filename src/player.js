import { SYSTEMS } from './systems.js';
import { initControlMapper, closeControlMapper } from './mapper.js';
import { initRumbleOut, scaleForPad, adoptedPads } from './rumble-out.js';
import { applyPadProfiles } from './pad-profile.js';
import {
  noteHatAxes, isHatAxis, hatStep, hatBind, hatArrow, bindMatches, axisIndex, axisBindPressed,
} from './pad-hat.js';
import { initSaveSlots, getSaveHotkeys, getSaveHotkeysEnabled } from './saves.js';
import { HotkeyEngine } from './hotkeys.js';
import { initCheats, applyCheats } from './cheats.js';
import { installRumbleTap, initRumble, startDetector, useNativeSpectrum } from './rumble-audio.js';
import {
  findWatches, loadMemSettings, memEnabled, setMemEnabled, startMemWatch, stopMemWatch,
} from './rumble-mem.js';
import { loadExtraShaders, nativeShaderKeys } from './shaders.js';
import { createPsxRenderer } from './psx-video.js';
import { renderCorePicture, resetCorePicture, stageCoreOptions,
  coreOptionsTitle, coreOptionsNeedRestart, coreOptionsPerGame } from './core-options.js';
import { waitUntil, createPreviewRunner, createShaderApplier } from './picture-preview.js';
import { NetplaySync } from './netplay-core.js';
import { NATIVE_CORES, nativeEnabled } from './engine.js';

// Fully local, offline EmulatorJS bundle (cores vendored under src/vendor).
const DATA = './vendor/emulatorjs/data/';
const STORE_KEY = 'seg.games';
// Two independent autosaves, each with its own slot in the panel:
//   every 30s  -> the "Авто" slot (id `<gameId>`, shared with manual slot 0)
//   every 3min -> the "Авто 3 мин" slot (id `<gameId>-a3`)
// The slow one is a safety net: a bad 30s save (you just died, you just walked
// into the boss) is followed a few minutes back by a state that is still good.
const AUTOSAVE_MS = 30000;
const AUTOSAVE_LONG_MS = 180000;
const LONG_SLOT = 'a3';
// The dedicated manual-save slot — written ONLY by the 💾 button, F5, and the
// gamepad save combo (see manualSave). Autosave and the exit save never touch
// it, so a deliberate checkpoint here can't be clobbered by "continue where you
// left off". autoSlotId('m') yields `<gameId>-m`, matching saves.js's MANUAL_SLOT.
const MANUAL_SLOT = 'm';

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;

const overlay = document.getElementById('overlay');
const statusEl = document.getElementById('status');
const toastEl = document.getElementById('toast');
const stage = document.getElementById('stage');

let game = null;
let playStart = 0;
let autosaveTimer = null;
let autosaveLongTimer = null;
let started = false;
let exiting = false;

// LAN netplay (our own lockstep client — see netplay-core.js).
let netCfg = null;      // { mode, url, transport } from `seg.netplay`, if configured
let netGameId = 0;      // stable per-ROM id, shared by both peers
let netSync = null;     // the live NetplaySync instance (lockstep transport)

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- helpers --------------------------------------------------------
function fail(msg) {
  overlay.innerHTML = `<div class="err">${msg}</div>
    <button class="back-btn" onclick="location.href='index.html'">← Вернуться в библиотеку</button>`;
}

let toastTimer = null;
function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 1600);
}
// cheats.js shows this when a cheat hotkey toggles a cheat mid-game.
window.__marinToast = toast;

function loadGames() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; }
}
function findGame(id) { return loadGames().find((g) => g.id === id) || null; }

function u8FromBuffer(buf) {
  return buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf || []);
}

/**
 * Make sure a VALID PS1 BIOS is stored and hand back a blob URL for EmulatorJS.
 * Returns null if the user closed the dialog (boot() then aborts without
 * touching EJS globals).
 *
 * Every candidate goes through `inspect_bios` in Rust (exactly 512 KiB + Sony's
 * copyright string) before it is stored, because pcsx_rearmed does not reject a
 * wrong file — it boots to a black screen, which reads as "the emulator broke"
 * and cannot be undone from the UI. The already-stored BIOS is re-checked too,
 * so a bad file saved by an older build gets replaced instead of poisoning every
 * PS1 launch forever.
 */
async function ensurePsxBios() {
  let warning = '';
  if (await invoke('has_blob', { kind: 'bios', id: 'psx' })) {
    const stored = await invoke('inspect_stored_bios');
    if (!stored.ok) {
      await invoke('delete_blob', { kind: 'bios', id: 'psx' });
      warning = 'Сохранённый ранее файл BIOS не прошёл проверку и был удалён. ' + stored.reason;
    }
  }
  if (!(await invoke('has_blob', { kind: 'bios', id: 'psx' }))) {
    if (!(await promptForBios(warning))) return null;
  }
  const bytes = u8FromBuffer(await invoke('read_blob', { kind: 'bios', id: 'psx' }));
  return URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
}

/**
 * Show #biosOverlay until a valid BIOS has been stored. Resolves true once one
 * is saved, false if the user gave up (we then return to the library).
 * A rejected pick keeps the dialog open with the reason spelled out, so the
 * mistake costs one more click instead of a broken install.
 */
function promptForBios(initialWarning) {
  return new Promise((resolve) => {
    const modal = document.getElementById('biosOverlay');
    const pick = document.getElementById('biosPick');
    const cancel = document.getElementById('biosCancel');
    const warn = document.getElementById('biosWarn');
    const showWarn = (text) => { warn.textContent = text || ''; warn.hidden = !text; };

    showWarn(initialWarning);
    modal.hidden = false;
    const finish = (value) => {
      modal.hidden = true;
      pick.onclick = null;
      cancel.onclick = null;
      showWarn('');
      resolve(value);
    };
    pick.onclick = async () => {
      const path = await invoke('pick_bios');
      if (!path) return; // OS picker cancelled — stay in the modal so they can retry
      pick.disabled = true;
      try {
        const verdict = await invoke('inspect_bios', { path });
        if (!verdict.ok) { showWarn(verdict.reason + ' Выберите другой файл.'); return; }
        statusEl.textContent = 'Читаем BIOS…';
        const biosBytes = u8FromBuffer(await invoke('read_rom', { path }));
        if (!biosBytes.length) { showWarn('Файл пустой. Выберите другой файл.'); return; }
        await writeBlob('bios', 'psx', biosBytes);
        finish(true);
      } catch (e) {
        showWarn('Не удалось прочитать файл: ' + e);
      } finally {
        pick.disabled = false;
      }
    };
    cancel.onclick = () => {
      finish(false);
      location.href = 'index.html';
    };
  });
}

/** Stable per-ROM id (same bytes -> same id on every machine) for netplay matching.
 *  Returns a NUMBER: EmulatorJS only shows its netplay button when
 *  `typeof config.gameId === "number"` (config.gameId = window.EJS_gameID). */
function romHash(bytes) {
  let h = 0x811c9dc5 >>> 0;
  const step = Math.max(1, Math.floor(bytes.length / 8192));
  for (let i = 0; i < bytes.length; i += step) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= bytes.length; h = Math.imul(h, 0x01000193) >>> 0; // fold in length to cut collisions
  return h >>> 0; // 0 .. 2^32-1, a safe integer
}

// ---------- gamepad + rumble ----------------------------------------------
const gpText = document.getElementById('gpText');
const gpIndicator = document.getElementById('gpIndicator');

function connectedPads() {
  return (navigator.getGamepads ? [...navigator.getGamepads()] : []).filter(Boolean);
}
/** The identity string EmulatorJS keys its player assignments by. */
function padKey(pad) { return pad.id + '_' + pad.index; }

function shortPadName(id) {
  // "Xbox 360 Controller (XInput STANDARD GAMEPAD)" -> "Xbox 360 Controller"
  return id.replace(/\s*\(.*\)\s*/g, '').trim() || 'Геймпад';
}

/** 1 геймпад / 2 геймпада / 5 геймпадов. */
function padWord(n) {
  const teen = n % 100, last = n % 10;
  if (teen >= 11 && teen <= 14) return 'геймпадов';
  if (last === 1) return 'геймпад';
  if (last >= 2 && last <= 4) return 'геймпада';
  return 'геймпадов';
}

const NO_PAD_HINT = 'Геймпад не подключён. Если он воткнут, но не появляется — нажмите на нём '
  + 'любую кнопку: Windows показывает геймпад приложению только после первого нажатия.';

/** A pad Chromium could not match to the standard layout. Its buttons arrive
 *  under arbitrary numbers, so the factory bindings (which assume 0=A, 1=B, …)
 *  land on the wrong controls or on nothing — the pad looks dead even though it
 *  is detected. Binding it by hand in the mapper is the fix. */
const isNonStandard = (pad) => pad.mapping !== 'standard';
const NON_STANDARD_HINT = 'У этого геймпада нет стандартной раскладки, поэтому заводские '
  + 'привязки ему не подходят. Откройте «Управление» и назначьте кнопки вручную — '
  + 'после этого он будет работать без всяких обёрток вроде x360ce.';

// The mapper's pad picker has to follow pads being plugged in, unplugged or
// reassigned — but `updateGamepads` also runs on a 1.5 s poll, and redrawing the
// mapper on every tick would flicker the pad and drop the held-button highlight.
// So notify it only when the pad list or the player assignment actually changed.
let padSignature = '';
function notifyPadsChanged(pads) {
  const e = em();
  const sel = (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection : [];
  const sig = pads.map(padKey).join('|') + '#' + sel.join('|');
  if (sig === padSignature) return;
  padSignature = sig;
  // Same trigger, same reason: a pad appearing or leaving is exactly when the
  // native rumble answer can change. The badge below reads the cached value and
  // so trails this by one poll tick, which nobody can see.
  refreshNativeRumble();
  // Bindings travel with the controller (pad-profile.js), so a pad arriving,
  // leaving or changing seats changes which ones are live. Re-derive the whole
  // mapping — unless the mapper is open, in which case it does that itself: only
  // it knows whether the console-wide preset is being previewed on screen.
  if (!window.__marinControlScope) applyControls();
  if (typeof window.__marinPadsChanged === 'function') {
    try { window.__marinPadsChanged(); } catch { /* the mapper is optional */ }
  }
}

function updateGamepads() {
  const pads = connectedPads();
  // Learn which axes are hats while the pads are sitting still — which is what
  // this poll mostly catches them doing, and a centred hat is exactly what gives
  // one away (see pad-hat.js).
  pads.forEach(noteHatAxes);
  notifyPadsChanged(pads);
  if (!pads.length) {
    gpText.textContent = 'Геймпад не подключён';
    gpIndicator.classList.remove('connected', 'rumble', 'needs-mapping');
    gpIndicator.title = NO_PAD_HINT;
    return;
  }
  // One pad: name it. Several: two full names never fit the chip (they used to be
  // chopped to 16 characters each and then clipped again by the box, so both came
  // out as unreadable stumps) — so show the count plus which player each pad
  // drives, which is the thing a second player actually needs to know, and leave
  // the names to the tooltip.
  const e = em();
  const sel = (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection : [];
  const slot = (p) => sel.indexOf(padKey(p));
  if (pads.length === 1) {
    gpText.textContent = shortPadName(pads[0].id);
  } else {
    const tags = pads.map((p) => (slot(p) >= 0 ? `И${slot(p) + 1}` : '—')).join(', ');
    gpText.textContent = `${pads.length} ${padWord(pads.length)} · ${tags}`;
  }
  gpIndicator.classList.add('connected');
  // The green ring says "this pad can buzz, and it will". On a console where
  // rumble is switched off (see RUMBLE_SYSTEMS) the second half is untrue, so it
  // stays plain no matter what the pad can do.
  gpIndicator.classList.toggle(
    'rumble',
    !rumbleOff() && (nativeRumbleOk || pads.some((p) => p.vibrationActuator)),
  );
  const odd = pads.filter(isNonStandard);
  gpIndicator.classList.toggle('needs-mapping', odd.length > 0);
  gpIndicator.title = pads.map((p) => {
    const n = slot(p);
    return (n >= 0 ? `Игрок ${n + 1}` : 'Без слота') + `: ${p.id}`
      + (isNonStandard(p) ? ' — нестандартная раскладка' : '');
  }).join('\n') + (odd.length ? '\n\n' + NON_STANDARD_HINT : '');
}
// Whether the Rust side found a pad it can buzz over raw HID (see
// src-tauri/src/rumble.rs). Cached because it costs a device enumeration;
// refreshed whenever the pad list changes, which is also the only moment the
// answer can change.
let nativeRumbleOk = false;
// Pads adopted by hand are stored on this side, so Rust has to be told about
// them before it can find one. Only re-sent when the list actually changed:
// handing it over drops the open handle (see Cmd::Extra), and this runs on
// every pad event.
let sentAdopted = null;
async function pushAdopted() {
  const pads = adoptedPads();
  const key = JSON.stringify(pads);
  if (key === sentAdopted) return;
  sentAdopted = key;
  try { await invoke('native_rumble_extra', { pads }); } catch { /* ignore */ }
}
async function refreshNativeRumble() {
  if (!invoke) return;
  await pushAdopted();
  try {
    nativeRumbleOk = await invoke('native_rumble_available');
  } catch { nativeRumbleOk = false; }
}
// Probe once up front rather than waiting for the first pad event: Chromium
// hides a pad until the player presses a button on it (see NO_PAD_HINT), while
// the native path can see and buzz it immediately — so without this, the rumble
// panel's test button would sit dead on a pad that is plugged in and working.
refreshNativeRumble();

// The only console that vibrates: PlayStation, where the game itself asks for it
// and SwanStation hands the request over through retro_rumble_interface (see
// startPsxRumblePump). Everything else in MARIN's library predates rumble in
// hardware — the motors were driven off the game's soundtrack instead
// (rumble-audio.js), and guessing a hit from the audio never read as the game
// hitting you, so the whole substitute is switched off (user, 2026-08-05).
//
// Off means off everywhere: the panels are hidden (see boot), the detector and
// the audio tap are never started, and rumble() below returns before it touches
// a motor. Nothing is deleted — a console added to this set gets the audio
// detector back exactly as it was.
const RUMBLE_SYSTEMS = new Set(['psx']);
const rumbleOff = () => !!game && !RUMBLE_SYSTEMS.has(game.sys);

/**
 * Fire a dual-rumble effect on every connected pad that can do one.
 *
 * Two backends, because Chromium's covers fewer pads than people expect: it
 * exposes `vibrationActuator` for XInput and DualShock/DualSense only, so the
 * cheap DirectInput pads (DEXP G-2 and the rest of the DragonRise 0079:0006
 * family) arrive with no actuator and every effect here was a silent no-op.
 * Those we drive ourselves from Rust over raw HID. Which backend carries a pad
 * is decided PER PAD, not once for the whole call: when Chromium has an actuator
 * it is already talking to the right pad with the right protocol and the native
 * path would double up on it, but a pad it cannot buzz still has to be reached
 * even when the pad beside it just answered.
 */
function rumble(strong = 0.6, weak = 0.4, duration = 200, onlyKey = '') {
  // One gate for every caller — the detector, the save panel, the test buttons.
  // Cheaper to keep here than to teach each of them about the console.
  if (rumbleOff()) return;
  // `strong`/`weak` are the caller's INTENT — what the PS1 game asked the core
  // for, or what the audio detector made of a hit. The user's own strength lives
  // in rumble-out.js and is applied PER PAD, so turning the cheap pad up cannot
  // come back as a hammering Xbox pad later. A null means rumble is switched off
  // outright. `onlyKey` restricts the effect to one controller — the strength
  // panel's test buttons, which would otherwise buzz a pad they don't edit.
  const pads = connectedPads();
  const targets = onlyKey ? pads.filter((p) => padKey(p) === onlyKey) : pads;
  for (const gp of targets) {
    const act = gp.vibrationActuator;
    if (!act || typeof act.playEffect !== 'function') continue;
    const b = scaleForPad(strong, weak, gp.id, 'browser');
    if (!b) return;
    try {
      act.playEffect('dual-rumble', {
        startDelay: 0, duration,
        strongMagnitude: b.strong, weakMagnitude: b.weak,
      });
    } catch { /* ignore */ }
  }
  if (!nativeRumbleOk || !invoke) return;
  // The native path drives whatever Rust could open over raw HID: in practice
  // the pads Chromium gave no actuator for. Which is also why the choice is per
  // pad rather than "did anything play": with an Xbox pad and a DragonRise on
  // the same desk, the Xbox pad answering must not silence the other one, and a
  // pad that already buzzed through Chromium must not be driven twice.
  const native = pads.filter((p) => !p.vibrationActuator);
  for (const gp of targets) {
    if (gp.vibrationActuator) continue;
    // Naming the pad is what lets it keep its own strength; the ordinal is what
    // gets the buzz to that controller and not to the one beside it (see the
    // `slot` note on native_rumble in src-tauri/src/rumble.rs).
    const n = scaleForPad(strong, weak, gp.id, 'native');
    if (!n) return;
    fireNative(n, duration, native.indexOf(gp));
  }
  // Chromium hides a pad until its first button press (see NO_PAD_HINT), so on a
  // fresh launch the list above can be empty while the native side is holding a
  // perfectly good controller — which is exactly when the strength panel's test
  // button is pressed. Fall back to the first pad Rust has.
  if (!pads.length && !onlyKey) {
    const n = scaleForPad(strong, weak, '', 'native');
    if (n) fireNative(n, duration, 0);
  }
}

/** Fire-and-forget: the effect stops on its own after `duration`, so a dropped
 *  call costs one missed buzz and never a stuck motor. */
function fireNative(n, duration, slot) {
  invoke('native_rumble', { strong: n.strong, weak: n.weak, ms: Math.round(duration), slot })
    .catch(() => { /* pad went away mid-effect; the next probe notices */ });
}
window.addEventListener('gamepadconnected', (ev) => {
  syncEjsGamepads();
  updateGamepads();
  rumble(0.5, 0.5, 160);
  // Say up front when a pad will need manual binding, instead of letting the
  // player discover it by pressing buttons that do nothing.
  toast(ev.gamepad && isNonStandard(ev.gamepad)
    ? '🎮 Геймпад подключён — нужна настройка в «Управление»'
    : '🎮 Геймпад подключён');
});
window.addEventListener('gamepaddisconnected', () => { syncEjsGamepads(); updateGamepads(); });

// ---------- gamepad -> player assignment (MARIN owns it) ---------------------
// EmulatorJS assigns pads to players itself, and its version breaks in ways that
// look exactly like "the second controller doesn't work":
//
//  * its "connected" handler is a one-shot that does nothing unless the control
//    menu already exists, so a pad present before the menu was built never gets
//    a player slot at all;
//  * every one of its gamepad handlers dereferences `gamepads[event.gamepadIndex]`
//    — indexing a COMPACTED array by the pad's navigator index. Unplug player 1
//    and that read is `undefined`; the TypeError escapes through the handler's
//    10 ms polling loop, which never re-arms its timer, and ALL pad input dies
//    until the game is restarted.
//
// So MARIN takes over both halves: it re-derives the assignment from the live
// pad list (below), and routes each event with the pad that actually fired it.

/** Install MARIN's handlers over EmulatorJS's. Idempotent — safe to call often. */
function installGamepadRouting(e) {
  const handler = e.gamepad;
  // The native PSX path installs a shim EJS_emulator (see installPsxEjsShim) with
  // a stub `gamepad` that has no .on()/gamepadEvent — startPsxInput reads pads
  // directly from navigator.getGamepads(), so there's nothing to route here.
  if (!handler || handler.__marinRouted || typeof handler.on !== 'function' || typeof e.gamepadEvent !== 'function') return;
  const orig = e.gamepadEvent.bind(e);
  // EmulatorJS reads `gamepads[ev.gamepadIndex]` to identify the source pad. We
  // hand it an array where that exact slot holds the pad that really fired, so
  // its lookup is correct even when the indices have gaps, then put the real
  // array straight back — the dispatch is synchronous and touches nothing else.
  const route = (ev) => {
    const real = handler.gamepads;
    const pad = Array.isArray(real) && real.find((g) => g && g.index === ev.gamepadIndex);
    if (!pad) return;
    if (ev.type === 'axischanged' && routeHatAxis(e, ev, pad)) return;
    const aligned = [];
    aligned[ev.gamepadIndex] = pad;
    handler.gamepads = aligned;
    try { orig(ev); } catch (err) { console.warn('gamepadEvent failed', err); } finally { handler.gamepads = real; }
  };
  handler.on('buttondown', route);
  handler.on('buttonup', route);
  handler.on('axischanged', route);
  handler.on('connected', () => { syncEjsGamepads(); updateGamepads(); });
  handler.on('disconnected', () => { syncEjsGamepads(); updateGamepads(); });
  handler.__marinRouted = true;
}

/**
 * Deliver a hat ("POV") axis to the core ourselves, and tell the caller we did.
 *
 * EmulatorJS boils every axis down to a sign — `value > .5 ? +1 : value < -.5 ?
 * -1 : 0` — which is meaningless for a hat: its nine positions are discrete
 * values, its CENTRED reading is 3.2857 on the common DragonRise pads (so EJS
 * would hold a `:+1` bind down while nobody touches the pad), and right/down sit
 * under the threshold entirely. So hats bypass EJS's dispatch and go straight to
 * `simulateInput`, matched by direction (pad-hat.js). Ordinary sticks and
 * triggers are left to EmulatorJS untouched.
 */
function routeHatAxis(e, ev, pad) {
  noteHatAxes(pad);
  const a = axisIndex(ev.axis);
  if (a < 0 || !isHatAxis(pad, a)) return false;
  const sel = Array.isArray(e.gamepadSelection) ? e.gamepadSelection : [];
  const slot = sel.indexOf(padKey(pad));
  const ctrls = (slot >= 0 && e.controls && e.controls[slot]) || null;
  if (!ctrls || !e.gameManager || typeof e.gameManager.simulateInput !== 'function') return false;
  const k = hatStep(ev.value);
  const held = k >= 0 ? hatBind(ev.axis, k) : '';
  const prefix = ev.axis + ':H';
  for (const [id, c] of Object.entries(ctrls)) {
    if (!c || typeof c.value2 !== 'string' || !c.value2.startsWith(prefix)) continue;
    // Every hat bind on this axis is refreshed on every move, releases included:
    // a hat leaves ← for ↑ in one event, with no "up" for the direction it left.
    try { e.gameManager.simulateInput(slot, +id, bindMatches(c.value2, held) ? 1 : 0); }
    catch { /* the core may be between games */ }
  }
  return true;
}

/**
 * EmulatorJS ships bindings for player 1 ONLY — `defaultControllers` is literally
 * `{0: {…30 controls…}, 1: {}, 2: {}, 3: {}}`. So a second pad was detected, got
 * a player slot, and then did nothing: `gamepadEvent` resolved the slot fine and
 * then walked `controls[1]`, which was empty, so not one press ever reached the
 * core. "Второй геймпад подключён и не реагирует" was this, not the routing.
 *
 * Seed the slot from player 1's pad mapping as soon as a pad lands on it.
 * `value2` (the gamepad binding) only — copying `value` as well would give
 * player 2 player 1's KEYBOARD keys, so one key press would move both players.
 * A slot that already has any pad binding of its own is left untouched.
 */
function seedPlayerControls(slot) {
  const e = em();
  if (!e || !e.controls || !slot) return false;
  const src = e.controls[0] || {};
  const dst = e.controls[slot] || (e.controls[slot] = {});
  if (Object.values(dst).some((c) => c && c.value2)) return false;
  let seeded = false;
  for (const [id, c] of Object.entries(src)) {
    if (!c || !c.value2) continue;
    dst[id] = Object.assign({}, dst[id], { value2: c.value2 });
    seeded = true;
  }
  return seeded;
}

/** Seed every slot that has a pad but no pad bindings. Returns true if anything changed. */
function reseedAssignedSlots() {
  const e = em();
  const sel = (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection : [];
  let seeded = false;
  for (let i = 0; i < sel.length; i++) {
    if (sel[i] && seedPlayerControls(i)) seeded = true;
  }
  return seeded;
}

/**
 * Give every connected pad a player slot, in the order the pads were plugged in.
 * Assignments already in place are kept (so nobody's controller jumps to another
 * player mid-game) and slots whose pad is gone are released for the next one.
 * Called on connect/disconnect and from the 1.5 s poll, so a controller plugged
 * in mid-game is picked up without restarting the game.
 */
function syncEjsGamepads() {
  const e = em();
  if (!e || !e.gamepad || !Array.isArray(e.gamepadSelection) || !e.gamepadSelection.length) return;
  installGamepadRouting(e);

  const sel = e.gamepadSelection;
  const keys = connectedPads().map(padKey);
  let changed = false;
  let seeded = false;
  for (let i = 0; i < sel.length; i++) {
    if (sel[i] && !keys.includes(sel[i])) { sel[i] = ''; changed = true; }
  }
  for (const key of keys) {
    if (sel.includes(key)) continue;
    const free = sel.indexOf('');
    if (free === -1) break; // more pads than player slots
    sel[free] = key;
    changed = true;
  }
  // Each pad's own bindings first: a controller with a profile is already mapped
  // and must not be seeded over with another pad's layout.
  if (applyPadProfiles(e, padCtx())) seeded = true;
  // Seeding is its own pass over every occupied slot, not a side effect of the
  // assignment above: `applyControls`, "Сбросить к стандартным" and preset
  // switching all replace `e.controls` wholesale, which wipes a seeded slot
  // whose assignment never changed. seedPlayerControls no-ops on a slot that
  // already has pad bindings, so re-running it on the poll costs nothing.
  if (reseedAssignedSlots()) seeded = true;
  if (seeded && typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
  if (changed && typeof e.updateGamepadLabels === 'function') {
    try { e.updateGamepadLabels(); } catch { /* the dropdown is cosmetic */ }
  }
}

/**
 * The pad holding `slot`'s player seat, or null if that seat is empty.
 *
 * The native host (PSX / NES / Sega) has no EmulatorJS input path to route
 * through, so its pump resolves the pad itself — and it has to resolve it HERE,
 * through the same `gamepadSelection` the mapper's picker edits. Taking "the
 * first pad the browser lists" instead made swapping the two players in the
 * mapper a purely cosmetic change: the labels moved, the game kept answering to
 * the controller it started with.
 *
 * @param {number} slot player index (0 = «Игрок 1»)
 * @param {Array<Gamepad|null>} [pads] live pad list, to save a getGamepads() call
 *        in a per-frame caller
 */
function padForSlot(slot, pads) {
  const e = em();
  const sel = (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection : [];
  const key = sel[slot];
  if (!key) return null;
  return (pads || connectedPads()).find((p) => p && padKey(p) === key) || null;
}

/**
 * Hand a pad to a player from the control mapper's picker. The pad's previous
 * owner gets whatever this player was holding — a SWAP, not a steal, so two
 * players trading controllers never leaves one of them without a pad (and never
 * leaves an empty slot for the auto-assign above to immediately refill).
 */
function assignPad(player, key) {
  const e = em();
  if (!e || !Array.isArray(e.gamepadSelection)) return;
  const sel = e.gamepadSelection;
  if (player < 0 || player >= sel.length || !key || sel[player] === key) return;
  const other = sel.indexOf(key);
  if (other >= 0) sel[other] = sel[player] || '';
  sel[player] = key;
  let seeded = seedPlayerControls(player);
  if (other >= 0 && sel[other] && seedPlayerControls(other)) seeded = true;
  if (seeded && typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
  if (typeof e.updateGamepadLabels === 'function') {
    try { e.updateGamepadLabels(); } catch { /* the dropdown is cosmetic */ }
  }
  updateGamepads();
}

// The mapper lives in its own module and needs the pad list, the player -> pad
// assignment, and a way to change it; same window-hook pattern as the netplay
// pause bridge.
window.__marinPads = {
  // Two pads of the same model report the same name, and the picker below is
  // where that becomes a real problem: «Игрок 1» and «Игрок 2» would offer two
  // identical lines with no way to tell which is which. Number them — only when
  // there is actually a clash, so the ordinary one-pad case stays clean. The
  // number is the order Windows hands the pads over, which is also the order
  // they were plugged in, and it is the same thing the pad's slot label shows.
  list: () => {
    const pads = connectedPads();
    const names = pads.map((p) => shortPadName(p.id));
    return pads.map((p, i) => {
      const twins = names.filter((n) => n === names[i]).length;
      const nth = names.slice(0, i + 1).filter((n) => n === names[i]).length;
      return {
        key: padKey(p),
        name: twins > 1 ? `${names[i]} #${nth}` : names[i],
        standard: !isNonStandard(p),
      };
    });
  },
  selection: () => {
    const e = em();
    return (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection.slice() : [];
  },
  assign: assignPad,
  // The mapper replaces `e.controls` when it switches preset or resets to
  // factory, which empties player 2 again; it calls this straight after so the
  // second pad keeps working instead of dying until the next poll.
  reseed: () => {
    const e = em();
    if (reseedAssignedSlots() && e && typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
  },
};

// ---------- save state / autosave / thumbnail ------------------------------
function em() { return window.EJS_emulator; }

/**
 * Persist raw bytes to the Rust store. Passing the Uint8Array as the invoke
 * payload sends it as a raw IPC body (application/octet-stream); kind/id go in
 * headers. This avoids Array.from()+JSON.stringify of the whole save state on
 * every autosave, which stalled the game thread for a moment each time.
 */
function writeBlob(kind, id, bytes) {
  return invoke('write_blob', bytes, { headers: { kind, id } });
}

/**
 * Grab the current frame as PNG bytes, or null if one can't be produced.
 *
 * gameManager.screenshot() only *queues* a RetroArch command (cmd_take_screenshot)
 * and then polls MEMFS for /screenshot.png — the file is written by the emulator's
 * own main loop. So a frame can only be captured while the core is RUNNING: with
 * the loop stopped (setCorePaused, i.e. any open menu) the file never appears and
 * the poll spins forever, which is what the timeout race guards against. Callers
 * that need a frame for a paused moment must capture it before pausing.
 */
function captureFrame(timeoutMs = 1000) {
  // Any native-core game (PS1, or NES/Sega netplay) renders through #psxCanvas
  // via psx_pull_frame — grab the thumbnail from there. The EJS screenshot path
  // below needs a gameManager the native shim doesn't have.
  if (window.__marinNativeCore) {
    return capturePsxFrame(timeoutMs);
  }
  const e = em();
  if (!e || !e.gameManager) return Promise.resolve(null);
  try {
    return Promise.race([e.gameManager.screenshot(), delay(timeoutMs).then(() => null)])
      .then((png) => (png && png.length ? png : null), () => null);
  } catch { return Promise.resolve(null); }
}
window.__marinCaptureFrame = captureFrame;

/**
 * PSX-side captureFrame: pull the current RGBA framebuffer from Rust, paint it
 * onto an OffscreenCanvas, and turn it into PNG bytes for the blob store —
 * same PNG shape saves.js already writes for EJS games, so nothing downstream
 * has to change. Bounded by `timeoutMs` so a stalled core (or a video canvas
 * the browser refuses to decode) can't wedge the save-slots panel.
 */
async function capturePsxFrame(timeoutMs = 1000) {
  try {
    return await Promise.race([psxFrameToPng(), delay(timeoutMs).then(() => null)]);
  } catch { return null; }
}

async function psxFrameToPng() {
  const buf = new Uint8Array(await invoke('psx_pull_frame'));
  if (buf.length < 12) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, 12);
  const w = view.getUint16(0, true);
  const h = view.getUint16(2, true);
  if (w === 0 || h === 0 || buf.length < 12 + w * h * 4) return null;
  // OffscreenCanvas keeps the encode off the DOM so the panel's fade-in isn't
  // blocked by a 640×480 PNG deflate.
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // ImageData wants a Uint8ClampedArray view; the RGBA byte order in Rust
  // (video_refresh_cb) already matches, so no per-pixel work here.
  const pixels = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 12, w * h * 4);
  ctx.putImageData(new ImageData(pixels, w, h), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

/** True while the core is frozen (our menus, or EmulatorJS' own pause button). */
function isCoreFrozen() {
  const e = em();
  return openMenus.size > 0 || !!(e && e.paused);
}

/** Blob id for an autosave slot: '' -> the "Авто" slot, 'a3' -> "Авто 3 мин". */
function autoSlotId(slot) { return slot ? game.id + '-' + slot : game.id; }

// Stamp an autosave slot with a fresh timestamp so the panel shows when it last
// ran — same localStorage key/shape as saves.js's saveMeta(). Without this the
// "Авто" row froze at the time of the last MANUAL save (or read "есть
// сохранение" forever), even though the blob itself was fresh.
function markAutoSlotSaved(slot) {
  try {
    const key = 'seg.saves.' + game.id;
    const m = JSON.parse(localStorage.getItem(key)) || {};
    // Tag which engine's core produced these bytes — saves.js refuses to feed a
    // state to the other one, and an untagged slot has to be guessed at.
    m[slot || 0] = { time: Date.now(), engine: window.__marinNativeCore ? 'native' : 'ejs' };
    localStorage.setItem(key, JSON.stringify(m));
  } catch { /* localStorage is best-effort */ }
}

async function saveState({ thumb, slot = '' } = {}) {
  if (!started) return false;
  // The native host has no gameManager — the state comes over IPC instead (same
  // split saves.js draws in nativeState()). Everything downstream of `state` is
  // identical, which is what lets the slots panel, the thumbnails and both
  // autosave cadences work on either engine with no path of their own.
  const native = window.__marinNativeCore === true;
  const e = em();
  if (!native && (!e || !e.gameManager)) return false;
  const id = autoSlotId(slot);
  let ok = false;
  try {
    const state = native
      ? u8FromBuffer(await invoke('psx_get_state'))
      : e.gameManager.getState();
    if (state && state.length) {
      await writeBlob('save', id, state);
      ok = true;
    }
  } catch (err) { console.warn('getState failed', err); }
  if (thumb) {
    const png = await captureFrame();
    // A stale thumbnail next to a fresh state is worse than none: the panel would
    // show a moment that is not the one you'd get by loading the slot. If no frame
    // could be captured, drop the old one and let the slot fall back to its
    // placeholder.
    try {
      if (png) await writeBlob('thumb', id, png);
      else await invoke('delete_blob', { kind: 'thumb', id });
    } catch (err) { /* thumbnail optional */ }
  }
  if (ok) markAutoSlotSaved(slot);
  return ok;
}

/**
 * Schedule a save off the render path. getState() is a synchronous WASM call and
 * stalls the JS thread for the length of the state serialisation — on
 * pcsx_rearmed the state is a few MB and the stall eats a frame, showing up as a
 * micro-stutter. requestIdleCallback lets the browser place it in a low-work gap
 * between frames; the timeout is the safety net on a busy core.
 */
const scheduleSave = (typeof window.requestIdleCallback === 'function')
  ? (fn) => window.requestIdleCallback(fn, { timeout: 4000 })
  : (fn) => setTimeout(fn, 0);

/** Run an autosave on an interval, skipping ticks while the core is frozen: the
 *  state hasn't moved since the last one, and no frame can be captured with the
 *  main loop stopped, so a tick there would only trade a good thumbnail for none. */
function startAutosave(intervalMs, opts) {
  return setInterval(() => {
    if (isCoreFrozen()) return;
    scheduleSave(() => { if (!isCoreFrozen()) saveState(opts); });
  }, intervalMs);
}

/**
 * Rumble driven by the game's own memory (see rumble-mem.js). Native path only —
 * it needs `native_read_ram`, which reads a pointer the libretro core hands over
 * and EmulatorJS exposes no equivalent of.
 *
 * The toggle is disabled, with a reason, when this game has no known address:
 * an switch that silently does nothing is worse than one that says why.
 */
async function initMemRumble() {
  const box = document.getElementById('rumbleMem');
  const sub = document.getElementById('rumbleMemSub');
  if (!box) return;
  loadMemSettings();
  box.checked = memEnabled();

  let list = [];
  try { list = await findWatches(game.sys, game.name); } catch { list = [] }

  const arm = () => {
    stopMemWatch();
    if (!memEnabled() || !list.length) return;
    startMemWatch({
      list,
      read: (offs) => invoke('native_read_ram', { addrs: offs }),
      rumble,
    });
  };

  if (!list.length) {
    box.checked = false;
    box.disabled = true;
    if (sub) {
      sub.textContent = 'Для этой игры адрес здоровья неизвестен — в каталоге на неё только '
        + 'коды Game Genie, а они правят ROM и адреса в памяти не называют.';
    }
  } else if (sub) {
    sub.textContent = `Точнее звука: музыка не заглушает, срабатывает мгновенно. `
      + `Для этой игры известно: ${list.map((w) => w.label).join(', ')}.`;
  }

  box.onchange = () => {
    setMemEnabled(box.checked);
    arm();
    if (box.checked) rumble(0.7, 0.7, 140); // confirm the switch with a buzz
  };
  arm();
}

/** Bytes of the most recently written autosave (30s slot vs 3-minute slot), or
 *  null if neither exists. Timestamps come from the same meta the panel shows;
 *  with no meta at all the 30s slot wins, which is the pre-3-minute behaviour.
 *
 *  A slot the OTHER engine wrote is skipped rather than resumed: this runs on
 *  the way into a game, before the player has touched anything, so handing a
 *  foreign state to a core here would turn a routine launch into a crash with
 *  nothing on screen to explain it. Starting fresh is the recoverable outcome —
 *  the state is still on disk for whenever that engine is switched back on. */
async function newestAutosave() {
  let meta = {};
  try { meta = JSON.parse(localStorage.getItem('seg.saves.' + game.id)) || {}; } catch { /* none */ }
  const want = window.__marinNativeCore ? 'native' : 'ejs';
  // Untagged slots predate the tag: PS1 only ever ran native, everything else
  // only ever ran on EmulatorJS. Same rule as saves.js engineOfSlot.
  const engineOf = (m) => (m && m.engine) || (game.sys === 'psx' ? 'native' : 'ejs');
  const candidates = [
    { id: autoSlotId(''), time: (meta[0] && meta[0].time) || 0, engine: engineOf(meta[0]) },
    { id: autoSlotId(LONG_SLOT), time: (meta[LONG_SLOT] && meta[LONG_SLOT].time) || 0, engine: engineOf(meta[LONG_SLOT]) },
  ].filter((c) => c.engine === want).sort((a, b) => b.time - a.time);
  for (const c of candidates) {
    try {
      if (!(await invoke('has_blob', { kind: 'save', id: c.id }))) continue;
      const bytes = u8FromBuffer(await invoke('read_blob', { kind: 'save', id: c.id }));
      if (bytes.length) return bytes;
    } catch { /* try the other one */ }
  }
  return null;
}

function recordPlaytime() {
  if (!playStart) return;
  const games = loadGames();
  const g = games.find((x) => x.id === game.id);
  if (g) {
    g.lastPlayed = Date.now();
    g.playSeconds = (g.playSeconds || 0) + Math.round((Date.now() - playStart) / 1000);
    localStorage.setItem(STORE_KEY, JSON.stringify(games));
  }
  playStart = 0;
}

// ---------- control presets: per-game override → global default → factory ----
const controlsKey = () => 'seg.controls.' + game.id;
// Per-console default (matches mapper.js DEFAULT_KEY): a Genesis default must not
// leak onto NES. `sys` defaults to the live console (window.EJS_core), which is
// set before EJS loads and by installNativeShim for the native path.
const defaultControlsKey = (sys) =>
  'seg.controls.default.' + (sys || window.EJS_core || (game && game.sys) || 'unknown');
// Which per-pad profiles apply right now (pad-profile.js). Normally this game's;
// while the mapper previews «Все игры консоли» it publishes that scope, so a pad
// poll can't quietly swap the preview back to the per-game bindings.
const padCtx = () => ({
  gameId: game && game.id,
  sys: window.EJS_core || (game && game.sys) || 'unknown',
  scope: window.__marinControlScope === 'default' ? 'default' : 'game',
});

/**
 * EJS ships no defaultControllers for `psx`, so a fresh install has no analog
 * stick bindings and the physical stick does nothing on DualShock titles. Fill
 * ids 16 (LX) / 18 (LY) / 20 (RX) / 22 (RY) with the standard axis names IF
 * the current `controls[0]` slot is empty — this way any user-set binding wins
 * and only unbound stick slots get a sensible default. EJS pairs each ID with
 * its negative half from the axis value's sign, so only the "+" halves matter.
 */
function ensurePsxAnalogDefaults() {
  const e = em();
  if (!e || !e.controls) return;
  const c0 = e.controls[0] || (e.controls[0] = {});
  const defs = { 16: 'LEFT_STICK_X', 18: 'LEFT_STICK_Y', 20: 'RIGHT_STICK_X', 22: 'RIGHT_STICK_Y' };
  let changed = false;
  for (const [id, name] of Object.entries(defs)) {
    if (!c0[id] || !c0[id].value2) {
      c0[id] = Object.assign(c0[id] || {}, { value2: name });
      changed = true;
    }
  }
  if (changed && typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
}

/** Apply the effective mapping: this game's own preset, else the user's global
 *  default, else EmulatorJS's factory defaults — then each connected pad's own
 *  bindings on top, since those belong to the controller and not to the game. */
function applyControls() {
  const e = em();
  if (!e) return;
  try {
    const perGame = localStorage.getItem(controlsKey());
    const def = localStorage.getItem(defaultControlsKey());
    if (perGame) {
      e.controls = JSON.parse(perGame);
    } else if (def) {
      e.controls = JSON.parse(def);
    } else if (e.defaultControllers) {
      e.controls = JSON.parse(JSON.stringify(e.defaultControllers));
    }
    applyPadProfiles(e, padCtx());
    // Replacing `e.controls` wholesale empties any slot that was only ever
    // seeded from player 1, so re-seed here rather than waiting for the 1.5 s
    // poll — otherwise the second pad is dead for a moment on every pad change.
    reseedAssignedSlots();
    if (typeof e.setupKeys === 'function') e.setupKeys();
    if (typeof e.checkGamepadInputs === 'function') e.checkGamepadInputs();
  } catch (err) { console.warn('applyControls failed', err); }
}

async function exitToLibrary() {
  if (exiting) return;
  exiting = true;
  // Before the core goes away: the RAM watch polls a pointer that psx_shutdown
  // is about to retire, and a poll in flight past that point is answered with
  // -1 forever rather than anything meaningful.
  stopMemWatch();
  if (netSync) { try { netSync.destroy(); } catch { /* ignore */ } window.__marinNet = null; }
  clearInterval(autosaveTimer);
  clearInterval(autosaveLongTimer);
  toast('💾 Сохранение…');
  // Never let a hung/exited core block the return to the library.
  try {
    if (game.sys === 'psx') {
      // Exit save into slot 0 (the "Авто · при выходе" row on PS1), then
      // ask Rust to unload the game and join the game thread — a bounded
      // 1.2 s race so a stuck native window can't strand the user here.
      await Promise.race([saveStatePsxOnExit(), delay(1200)]);
      try { await Promise.race([invoke('psx_shutdown'), delay(1200)]); } catch { /* ignore */ }
    } else if (nativeMode) {
      // Native netplay (NES/Sega) via the native host: save THIS peer's state to
      // the exit slot first (each peer keeps its own copy — a co-op launch never
      // auto-resumes, so the two never need to match), then unload + join the
      // game thread (bounded, so a stuck peer can't strand us).
      try { await Promise.race([saveStatePsxOnExit(), delay(1200)]); } catch { /* ignore */ }
      try { await Promise.race([invoke('psx_shutdown'), delay(1200)]); } catch { /* ignore */ }
    } else {
      await Promise.race([saveState({ thumb: true }), delay(1200)]);
    }
  } catch { /* ignore */ }
  recordPlaytime();
  location.href = 'index.html';
}

/** Grab a save state from the native core and drop it into the exit slot
 *  (slot 0). Also captures a PNG thumbnail so the library card gets its cover
 *  and the slots panel shows a picture — same pair `saveState({thumb:true})`
 *  writes for EJS games. Frame first, state second — mirrors how saveState()
 *  does it, so slot 0's state and thumb are ~1 frame apart. */
async function saveStatePsxOnExit() {
  if (!started) return false;
  // Capture the frame BEFORE psx_pause / shutdown so the FRAME buffer still
  // holds the live gameplay pixels, not the last-drawn-and-frozen one.
  let png = null;
  try { png = await captureFrame(600); } catch { /* thumb optional */ }
  try {
    const bytes = u8FromBuffer(await invoke('psx_get_state'));
    if (bytes.length) {
      await writeBlob('save', game.id, bytes);
      markAutoSlotSaved();
      if (png && png.length) {
        try { await writeBlob('thumb', game.id, png); } catch { /* thumb optional */ }
      }
      return true;
    }
  } catch (err) { console.warn('psx exit save failed', err); }
  return false;
}

/**
 * Save to the dedicated manual slot (`<gameId>-m`) — the one autosave and the
 * exit save never overwrite. Backs the 💾 button, F5, and the gamepad save
 * combo. Works for both the EmulatorJS path (gameManager.getState) and native
 * PSX (psx_get_state), and grabs a thumbnail first, while the core is still
 * running (a quick save happens live, so nothing has paused yet).
 */
async function manualSave() {
  if (!started || !invoke) return false;
  const id = autoSlotId(MANUAL_SLOT);
  let png = null;
  try { png = await captureFrame(600); } catch { /* thumbnail optional */ }
  let state = null;
  try {
    // The native libretro path (PS1 and NES/Sega netplay) has no EJS
    // gameManager — pull the state over IPC. In a netplay session this grabs
    // THIS peer's state at its current frame (each peer keeps its own copy).
    if (window.__marinNativeCore) state = u8FromBuffer(await invoke('psx_get_state'));
    else { const e = em(); state = e && e.gameManager ? e.gameManager.getState() : null; }
  } catch (err) { console.warn('manualSave getState failed', err); }
  if (!state || !state.length) return false;
  try {
    await writeBlob('save', id, state);
    try {
      if (png && png.length) await writeBlob('thumb', id, png);
      else await invoke('delete_blob', { kind: 'thumb', id });
    } catch { /* thumbnail optional */ }
    markAutoSlotSaved(MANUAL_SLOT);
    // If the slots panel is open, let it show the fresh save right away.
    if (typeof window.__marinSlotsRender === 'function') window.__marinSlotsRender();
    return true;
  } catch (err) { console.warn('manualSave failed', err); return false; }
}

/**
 * Load the dedicated manual slot (`<gameId>-m`) back into the running core — the
 * counterpart to manualSave, driven by *holding* the gamepad save combo. Mirrors
 * saves.js loadSlot's netplay guards: WASM/EJS netplay (window.__marinNet) has no
 * synchronized load and stays blocked; a native netplay session routes through the
 * host-authoritative barrier and only the host (player 1) may drive it. Returns
 * false (no throw) so the combo poller can toast a plain "nothing to load".
 */
async function manualLoad() {
  if (!started || !invoke) return false;
  if (window.__marinNet) return false;            // WASM netplay: no synced load
  const net = window.__marinNativeNet;
  if (net && !net.host) return false;             // native netplay: host drives it
  const id = autoSlotId(MANUAL_SLOT);
  try {
    if (!(await invoke('has_blob', { kind: 'save', id }))) return false;
    const bytes = u8FromBuffer(await invoke('read_blob', { kind: 'save', id }));
    if (!bytes.length) return false;
    if (net) await invoke('native_net_load', bytes);
    else if (window.__marinNativeCore) await invoke('psx_load_state', bytes);
    else {
      const e = em();
      if (!e || !e.gameManager) return false;
      e.gameManager.loadState(bytes);
    }
    // Some cores drop cheats on a state load — re-assert ours if the panel exists.
    if (typeof window.__marinApplyCheats === 'function') window.__marinApplyCheats();
    return true;
  } catch (err) { console.warn('manualLoad failed', err); return false; }
}

// Best-effort save if the window is closed directly.
window.addEventListener('beforeunload', () => {
  try {
    const e = em();
    if (started && e && e.gameManager) {
      const state = e.gameManager.getState();
      if (state && state.length && invoke) {
        writeBlob('save', game.id, state);
        // The IPC may or may not complete before the window dies, but the
        // localStorage write here is synchronous and does — so if the blob DID
        // land, the panel will show an accurate timestamp on next launch.
        markAutoSlotSaved();
      }
    }
  } catch { /* ignore */ }
  recordPlaytime();
});

// ---------- fullscreen -----------------------------------------------------
// We always fullscreen #stage (never the EmulatorJS inner div): #stage holds the
// game AND every MARIN overlay, so the netplay plaque, control mapper, etc. all
// stay visible. In fullscreen we hide the cursor and keep the bottom bar down for
// a clean, immersive view — ESC exits (handled in the keydown listener).
const playerEl = document.querySelector('.player');
function toggleFullscreen() {
  if (!document.fullscreenElement) stage.requestFullscreen?.();
  else document.exitFullscreen?.();
}
document.addEventListener('fullscreenchange', () => {
  const fs = document.fullscreenElement === stage;
  playerEl.classList.toggle('is-fullscreen', fs);
  // Drop any stray text selection — a selection extending into the game surface
  // paints a pale strip at the bottom edge in fullscreen (see styles.css).
  if (fs) window.getSelection?.()?.removeAllRanges();
  // A window that was MAXIMIZED when it went fullscreen keeps its client area
  // clamped to the work area, leaving a taskbar-tall black band under the game.
  // Rust drops the maximized state to give that strip back — see fullscreen.rs.
  if (fs) invoke?.('unclamp_fullscreen').catch(() => {});
});

// The bottom-edge "reveal the EmulatorJS control bar" machinery lived here. The
// bar is hidden outright now (styles.css) and nothing in it survives, so there
// is nothing left to reveal.

// ---------- netplay loop hooks --------------------------------------------
/**
 * Give the core a preMainLoop / postMainLoop that delegate to the live
 * NetplaySync (window.__marinNet). preMainLoop returning false skips the frame
 * while keeping the loop alive — the stall primitive our lockstep needs.
 *
 * These MUST already be on the emscripten Module *before* the core's preRun,
 * because the runtime snapshots Module.preMainLoop / Module.postMainLoop into
 * its MainLoop.* arrays exactly once, inside Browser.init(). Browser.init() runs
 * during preRun (the core preloads its packaged FS files, and FS_createPreloadedFile
 * calls Browser.init()) — i.e. BEFORE onRuntimeInitialized and before EmulatorJS
 * even assigns `this.Module`. So hooking Module after the fact is hopelessly
 * late. The one place early enough is the runtime factory itself: EmulatorJS
 * calls `window.EJS_Runtime(configObject)` and the factory does `Module = configObject`.
 * We wrap EJS_Runtime so the dispatchers are baked into that config before the
 * core initialises. (EJS_Runtime is a global `var` defined when the decompressed
 * core glue runs; we install an accessor now so we catch its assignment.)
 */
// How many frames the EmulatorJS core has RENDERED. postMainLoop runs once per
// emscripten frame, so this is the same kind of counter as psxDrawCount on the
// native path — and the picture panel needs it for the same reason: a filter
// only shows if the core actually drew a frame with it.
let ejsFrameCount = 0;

function marinModuleConfig(config) {
  config = config || {};
  config.preMainLoop = () => (window.__marinNet ? window.__marinNet.pre() : undefined);
  config.postMainLoop = () => {
    ejsFrameCount++;
    if (window.__marinNet && window.__marinNet.post) window.__marinNet.post();
  };
  window.__marinHookOK = true;
  return config;
}
function wrapRuntime(factory) {
  if (typeof factory !== 'function' || factory.__marinWrapped) return factory;
  const wrapped = function (config, ...rest) { return factory.call(this, marinModuleConfig(config), ...rest); };
  wrapped.__marinWrapped = true;
  return wrapped;
}
function installLoopHooks() {
  if (typeof window.EJS_Runtime === 'function') { window.EJS_Runtime = wrapRuntime(window.EJS_Runtime); return; }
  let real;
  Object.defineProperty(window, 'EJS_Runtime', {
    configurable: true,
    get() { return real; },
    set(v) { real = wrapRuntime(v); },
  });
}

/**
 * Freeze/unfreeze the core itself. EmulatorJS' pause()/play() are a thin wrapper
 * around togglePlaying(), which flips its own `paused` flag, swaps the bar's
 * pause/play buttons AND stops the emscripten main loop — but the flag and the
 * loop can drift apart (anything that leaves `paused` true while the core still
 * runs turns pause() into a silent no-op, since it is `this.paused || toggle()`).
 * So we call EmulatorJS first, to keep its flag and bar buttons honest, then hit
 * gameManager.toggleMainLoop() ourselves — the primitive that actually stops the
 * core. Both calls are idempotent, so the belt-and-braces pair is safe.
 */
function setCorePaused(on) {
  const e = em();
  if (!e || !e.gameManager) return;
  try { if (on) e.pause?.(); else e.play?.(); } catch { /* keep going: the loop is what matters */ }
  try { e.gameManager.toggleMainLoop(on ? 0 : 1); } catch { /* ignore */ }
}

/**
 * Pause/resume the game for a modal menu (control mapper, save slots, cheats).
 * Menus overlap, so each caller passes a stable `key` and we stay paused until
 * the last one closes; `label` describes what the local player is doing (shown
 * to the netplay peer). Callers may fire open/close more than once — keying off
 * a Map keeps that idempotent.
 *
 * In LAN netplay we must NOT use the local pause: it halts the whole emscripten
 * main loop, so the peer freezes and the session desyncs. Route through the
 * netplay layer instead, which freezes BOTH peers cooperatively (loop + socket
 * stay alive) and shows the peer a framed overlay.
 */
const openMenus = new Map(); // key -> label
function marinMenuPause(open, label, key = 'menu') {
  if (open) openMenus.set(key, label || '');
  else openMenus.delete(key);
  const active = openMenus.size > 0;
  const n = window.__marinNet;
  if (n) { n.setMenuPause(active, active ? [...openMenus.values()].pop() : ''); return; }
  // The native host runs off Rust's game thread — the EJS pause() path doesn't
  // reach it, and setCorePaused() below would poke the shim EJS_emulator and
  // report success while the core kept running. Route the flag through IPC
  // instead; retro_run stops on the next iteration. The check is the ENGINE, not
  // the console: since the engine switch (engine.js) NES and the Mega Drive boot
  // here too, and a native core that failed to load clears the flag and lands on
  // EmulatorJS, which is exactly when the EJS path below is the right one.
  if (window.__marinNativeCore) {
    try { invoke('psx_pause', { paused: active }); } catch { /* session gone */ }
    return;
  }
  setCorePaused(active);
}
window.__marinMenuPause = marinMenuPause;

/**
 * Re-apply the menu pause to a session that has just come up.
 *
 * «Управление» opens before the core does — deliberately, so the mapper is
 * reachable while a big PS1 disc is still loading — and a panel opened back
 * then called psx_pause with nothing to set it on: Rust holds no session yet,
 * so the flag was dropped and the core would start running under an open menu.
 * Called at the end of each native boot, where a session finally exists.
 */
function resyncNativePause() {
  if (!openMenus.size || window.__marinNet) return;
  try { invoke('psx_pause', { paused: true }); } catch { /* session gone */ }
}

// ---------- native PSX (SwanStation via libretro) --------------------------
// The whole PSX path is separate from the EJS flow below: no ROM read into JS
// memory, no EJS_* config, no gameManager. Instead we install a cheat-sink
// hook that cheats.js's applyCheats() delegates to, call `psx_launch` on the
// Rust side, and then run a 3-min autosave timer + a keyboard/gamepad input
// pump that pushes an input mask through `psx_set_input` every frame.
//
// The native minifb window (session.rs) keeps its own keyboard fallback, so
// input works even when MARIN's WebView doesn't have focus — until the render
// moves into #stage (milestone 4), both drivers coexist by OR-ing the mask.

/** Translate MARIN's cheats.js entries into the shape psx_set_cheats expects
 *  and push them to Rust. Bound to `window.__marinPsxCheatSink` while PSX runs. */
async function pushPsxCheats(list) {
  const cheats = (list || [])
    .map((c) => ({
      code: String(c.code || '')
        .split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean).join('+'),
      enabled: !!c.on,
    }))
    .filter((c) => c.code);
  try { await invoke('psx_set_cheats', { cheats }); }
  catch (err) { console.warn('psx_set_cheats failed', err); }
}

// Factory PSX bindings (keyCode + gamepad name), same shape mapper.js uses for
// every other console — {value: keyCode, value2: 'BUTTON_1'}. Ids match libretro
// JOYPAD (0=Cross, 1=Square, 2=Select, 3=Start, 4-7=D-pad, 8=Circle, 9=Triangle,
// 10-11=L1/R1, 12-13=L2/R2, 14-15=L3/R3, 16-23=analog half-axes).
//
// keyCode is what MARIN's existing mapper writes when the user presses a key,
// so keeping the same code lets the same store — `seg.controls.<gameId>` /
// `seg.controls.default` — cover every console. Muscle memory from the
// hard-coded PSX_KEYMAP is preserved: X=Cross, S=Circle, Z=Square, A=Triangle.
function buildPsxFactoryP1() {
  return {
    0:  { value: 88, value2: 'BUTTON_1' },              // × Cross     — X
    1:  { value: 90, value2: 'BUTTON_3' },              // □ Square    — Z
    2:  { value: 16, value2: 'SELECT' },                // Select      — Shift
    3:  { value: 13, value2: 'START' },                 // Start       — Enter
    4:  { value: 38, value2: 'DPAD_UP' },
    5:  { value: 40, value2: 'DPAD_DOWN' },
    6:  { value: 37, value2: 'DPAD_LEFT' },
    7:  { value: 39, value2: 'DPAD_RIGHT' },
    8:  { value: 83, value2: 'BUTTON_2' },              // ○ Circle    — S
    9:  { value: 65, value2: 'BUTTON_4' },              // △ Triangle  — A
    10: { value: 81, value2: 'LEFT_TOP_SHOULDER' },     // L1          — Q
    11: { value: 87, value2: 'RIGHT_TOP_SHOULDER' },    // R1          — W
    12: { value: 49, value2: 'LEFT_BOTTOM_SHOULDER' },  // L2          — 1
    13: { value: 50, value2: 'RIGHT_BOTTOM_SHOULDER' }, // R2          — 2
    14: { value2: 'LEFT_STICK' },                       // L3 (click)
    15: { value2: 'RIGHT_STICK' },                      // R3 (click)
    16: { value2: 'LEFT_STICK_X:-1' },
    17: { value2: 'LEFT_STICK_X:+1' },
    18: { value2: 'LEFT_STICK_Y:-1' },
    19: { value2: 'LEFT_STICK_Y:+1' },
    20: { value2: 'RIGHT_STICK_X:-1' },
    21: { value2: 'RIGHT_STICK_X:+1' },
    22: { value2: 'RIGHT_STICK_Y:-1' },
    23: { value2: 'RIGHT_STICK_Y:+1' },
  };
}

/** keyCode → visible label for mapper.js's `keyMap[value]`. Covers the range
 *  a PSX player realistically binds; unmatched codes render as themselves. */
function buildPsxKeyMap() {
  const m = {};
  m[8] = 'Backspace'; m[9] = 'Tab'; m[13] = 'Enter'; m[16] = 'Shift';
  m[17] = 'Ctrl'; m[18] = 'Alt'; m[27] = 'Esc'; m[32] = 'Space';
  m[37] = '←'; m[38] = '↑'; m[39] = '→'; m[40] = '↓';
  for (let i = 48; i <= 57; i++) m[i] = String(i - 48);          // 0..9
  for (let i = 65; i <= 90; i++) m[i] = String.fromCharCode(i);  // A..Z
  for (let i = 112; i <= 123; i++) m[i] = 'F' + (i - 111);       // F1..F12
  return m;
}

/**
 * Give MARIN's control mapper (mapper.js) something to talk to: it looks up
 * `window.EJS_emulator.controls / keyMap / defaultControllers / setupKeys()`
 * to do its job. For non-PSX games EmulatorJS itself provides those; for the
 * native PSX path we synthesise the same object so the WHOLE mapper — schematic
 * DualShock, per-game / global-default targets, keyboard + gamepad + mouse
 * capture, "Сбросить к стандартным" — works without a single mapper.js edit.
 *
 * The shape is intentionally the same as EmulatorJS's, keyed by libretro id.
 * `startPsxInput` reads every player's `controls[slot]` on each rAF, so a rebind
 * persists to localStorage and takes effect on the next tick — no reload needed.
 */
// Default P1 bindings for the NES pad, keyed by libretro id (see LAYOUTS.nes in
// mapper.js). B=0, A=8, Select=2, Start=3, D-pad=4..7, FDS disk swap/eject=10/11.
// Fully rebindable in the mapper — these are just the out-of-the-box keys.
function buildNesFactoryP1() {
  return {
    0:  { value: 90, value2: 'BUTTON_2' },            // B      — Z
    8:  { value: 88, value2: 'BUTTON_1' },            // A      — X
    2:  { value: 16, value2: 'SELECT' },              // Select — Shift
    3:  { value: 13, value2: 'START' },               // Start  — Enter
    4:  { value: 38, value2: 'DPAD_UP' },
    5:  { value: 40, value2: 'DPAD_DOWN' },
    6:  { value: 37, value2: 'DPAD_LEFT' },
    7:  { value: 39, value2: 'DPAD_RIGHT' },
    10: { value: 81, value2: 'LEFT_TOP_SHOULDER' },   // сменить диск (FDS) — Q
    11: { value: 87, value2: 'RIGHT_TOP_SHOULDER' },  // извлечь диск (FDS) — W
  };
}

// Default P1 bindings for the Sega Genesis 6-button pad, keyed by libretro id
// (see LAYOUTS.segaMD in mapper.js). B=0, A=1, C=8, X=10, Y=9, Z=11, Start=3,
// Mode=2, D-pad=4..7. Keyboard defaults: A/B/C on the ASD row, X/Y/Z on QWE.
function buildSegaMdFactoryP1() {
  return {
    4:  { value: 38, value2: 'DPAD_UP' },
    5:  { value: 40, value2: 'DPAD_DOWN' },
    6:  { value: 37, value2: 'DPAD_LEFT' },
    7:  { value: 39, value2: 'DPAD_RIGHT' },
    1:  { value: 65, value2: 'BUTTON_3' },            // A — A
    0:  { value: 83, value2: 'BUTTON_1' },            // B — S
    8:  { value: 68, value2: 'BUTTON_2' },            // C — D
    10: { value: 81, value2: 'LEFT_TOP_SHOULDER' },   // X — Q
    9:  { value: 87, value2: 'BUTTON_4' },            // Y — W
    11: { value: 69, value2: 'RIGHT_TOP_SHOULDER' },  // Z — E
    3:  { value: 13, value2: 'START' },               // Start — Enter
    2:  { value: 16, value2: 'SELECT' },              // Mode  — Shift
  };
}

// Which default-controls factory to synthesise for each native-host system.
const NATIVE_FACTORY = {
  psx: buildPsxFactoryP1,
  nes: buildNesFactoryP1,
  segaMD: buildSegaMdFactoryP1,
};

/**
 * Install the control-mapper shim for a native-host `system` (psx, nes, …).
 * mapper.js drives its whole UI off `window.EJS_emulator.controls /
 * defaultControllers / keyMap / setupKeys()` and picks the on-screen pad from
 * `window.EJS_core`; synthesising the same object here makes the entire mapper —
 * schematic, per-game / global-default targets, keyboard + gamepad capture,
 * "Сбросить к стандартным" — work for the native path with no mapper.js edit.
 * `startPsxInput` reads `controls[0]` every rAF, so a rebind takes effect on the
 * next tick with no reload.
 */
/**
 * Player 2's defaults: player 1's layout with the KEYBOARD half stripped out.
 *
 * Same buttons in the same places, so a second pad plugged into a two-player
 * game works without opening the mapper at all — which is the whole couch case.
 * No keys, deliberately: every second key cluster worth having (WASD, IJKL) is
 * either already player 1's or someone's hotkey, and a default that quietly eats
 * keystrokes is worse than one the player fills in themselves. The mapper shows
 * player 2 the same as player 1, so adding them is two clicks.
 */
function stripKeyboard(layout) {
  const out = {};
  for (const [id, cfg] of Object.entries(layout)) {
    if (cfg && cfg.value2) out[id] = { value2: cfg.value2 };
  }
  return out;
}

function installNativeShim(system) {
  const build = NATIVE_FACTORY[system] || buildPsxFactoryP1;
  const p1 = build();
  const factory = { 0: p1, 1: stripKeyboard(p1), 2: {}, 3: {} };
  let controls;
  try {
    const perGame = localStorage.getItem('seg.controls.' + game.id);
    const def = localStorage.getItem(defaultControlsKey(system));
    controls = perGame
      ? JSON.parse(perGame)
      : def
      ? JSON.parse(def)
      : JSON.parse(JSON.stringify(factory));
  } catch { controls = JSON.parse(JSON.stringify(factory)); }
  // Ensure every player slot exists (mapper.js indexes into e.controls[p]).
  for (const p of [0, 1, 2, 3]) if (!controls[p]) controls[p] = {};

  window.EJS_core = system;
  window.EJS_emulator = {
    controls,
    defaultControllers: factory,
    keyMap: buildPsxKeyMap(),
    config: { system },
    // MARIN's own player.js gamepad plumbing keeps navigator.getGamepads() in
    // sync; mapper reads through the __marinPads bridge so the fields here are
    // only stubs for the code paths that touch them directly.
    gamepad: { gamepads: navigator.getGamepads ? [...navigator.getGamepads()] : [] },
    gamepadSelection: ['', ''],
    // Bind path stubs — startPsxInput picks up the new binding on the next
    // rAF straight from `controls`, so nothing needs re-arming.
    setupKeys: () => {},
    checkGamepadInputs: () => {},
    updateGamepadLabels: () => {},
    settingsMenuOpen: false,
    paused: false,
  };
}

/** PSX entry point kept for readability; both go through the shared shim. */
function installPsxEjsShim() { installNativeShim('psx'); }

/** Reverse of mapper.js's GP_BUTTON — gamepad-name → button index in the W3C
 *  standard mapping. Used by startPsxInput to resolve a rebound value2. */
const PSX_GP_NAME_INDEX = {
  BUTTON_1: 0, BUTTON_2: 1, BUTTON_3: 2, BUTTON_4: 3,
  LEFT_TOP_SHOULDER: 4, RIGHT_TOP_SHOULDER: 5,
  LEFT_BOTTOM_SHOULDER: 6, RIGHT_BOTTOM_SHOULDER: 7,
  SELECT: 8, START: 9, LEFT_STICK: 10, RIGHT_STICK: 11,
  DPAD_UP: 12, DPAD_DOWN: 13, DPAD_LEFT: 14, DPAD_RIGHT: 15,
};

/** Is this keyCode bound anywhere in the current mapping? If not, we let the
 *  browser handle the key normally (Ctrl+F, F12 devtools etc.) instead of
 *  eating every keypress the moment the game window is focused. */
function psxKeyIsBound(keyCode) {
  const controls = window.EJS_emulator && window.EJS_emulator.controls;
  if (!controls) return false;
  for (const p of Object.values(controls)) {
    for (const c of Object.values(p || {})) {
      if (c && c.value === keyCode) return true;
    }
  }
  return false;
}

/** Is this mouse button (event.button) bound to any control? The mapper stores a
 *  mouse binding as `cfg.mouse`; EmulatorJS' mouse choke point (mouseInput) needs
 *  a gameManager the native shim never creates, so the native path resolves mouse
 *  buttons here instead — see startPsxInput. */
function psxMouseIsBound(button) {
  const controls = window.EJS_emulator && window.EJS_emulator.controls;
  if (!controls) return false;
  for (const p of Object.values(controls)) {
    for (const c of Object.values(p || {})) {
      if (c && c.mouse === button) return true;
    }
  }
  return false;
}

// One remembered mask per controller port (see NATIVE_PORTS), so the pump can
// skip the IPC on a frame where nothing moved on EITHER pad.
let psxLastMasks = [0, 0];
let psxLastLX = 0, psxLastLY = 0, psxLastRX = 0, psxLastRY = 0;
let psxInputStarted = false;

// How many controller ports the native host serves — must match MAX_PORTS in
// src-tauri/src/psx/session.rs. Two, because that is what an unmodified NES or
// Mega Drive has sockets for.
const NATIVE_PORTS = 2;

/** Under this the stick is considered centred (drift + fake-thumb-brush). */
const STICK_DEADZONE = 0.15;
function axisToI16(v) {
  if (!Number.isFinite(v) || Math.abs(v) < STICK_DEADZONE) return 0;
  // libretro wants [-32768, 32767]; clamp defensively — some pads report >1
  // outside the axis range (broken sticks) and int16 overflow is UB in Rust.
  return Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
}

/** Has the player bound a stick direction themselves in this port's layout?
 *
 *  Half-axis binds only (`LEFT_STICK_X:-1`, `EXTRA_STICK_5:+1`). A hat bind
 *  (`…:H0`) is the D-PAD of a pad with no standard mapping — it says nothing
 *  about the sticks and must not count, or every no-name pad would lose the
 *  fallback below the moment its d-pad was bound. */
function stickIsBound(controls) {
  for (const id in controls) {
    const v2 = controls[id] && controls[id].value2;
    if (typeof v2 !== 'string') continue;
    const at = v2.lastIndexOf(':');
    if (at < 0 || v2[at + 1] === 'H') continue;
    if (axisIndex(v2.slice(0, at)) >= 0) return true;
  }
  return false;
}

/** This pad's axis `a` as a stick reading. A hat reports a direction on a scale
 *  no stick reaches, so treating one as an axis would jam a direction down for
 *  good — report centred instead. */
const stickAxis = (pad, a) => (isHatAxis(pad, a) ? 0 : (pad.axes[a] || 0));

function pushPsxInput(masks, lx, ly, rx, ry) {
  psxLastMasks = masks.slice();
  psxLastLX = lx; psxLastLY = ly; psxLastRX = rx; psxLastRY = ry;
  try { invoke('psx_set_input', { masks, lx, ly, rx, ry }); }
  catch { /* the session may already be gone */ }
}

/** Start the WebView-side input pump. Idempotent. Reads bindings live from
 *  `EJS_emulator.controls[slot]` — the same store the mapper writes to — so a
 *  rebind takes effect on the very next rAF with no explicit reload. One mask
 *  per controller port goes over in a single IPC, so a second pad costs no
 *  extra round-trip. */
function startPsxInput() {
  if (psxInputStarted) return;
  psxInputStarted = true;
  // Track keys by keyCode (mapper.js's `value` is a keyCode), so a bound key
  // matches with a single `.has()` lookup in the tick.
  const heldKeyCodes = new Set();
  // Mouse buttons can be bound as controls too (mapper writes cfg.mouse). The
  // native host has no EmulatorJS gameManager for the usual mouseInput() choke
  // point, so track held buttons here and fold them into the mask in the tick —
  // that way they cross the lockstep wire exactly like a keyboard/pad button.
  const heldMouseButtons = new Set();
  window.addEventListener('keydown', (e) => {
    if (menusOpen && menusOpen()) return; // input while a MARIN menu is up would leak into the game
    if (!psxKeyIsBound(e.keyCode)) return; // not a gameplay key — let the browser handle it
    heldKeyCodes.add(e.keyCode);
    e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    if (heldKeyCodes.delete(e.keyCode)) e.preventDefault();
  });
  window.addEventListener('mousedown', (e) => {
    if (menusOpen && menusOpen()) return;   // a press while a MARIN menu is up must not reach the game
    if (!psxMouseIsBound(e.button)) return; // not a gameplay button — leave the click alone
    heldMouseButtons.add(e.button);
    e.preventDefault();
  });
  // Always honour a release (never gated on menus) so a button held when a menu
  // opened can't stay stuck down in the core.
  window.addEventListener('mouseup', (e) => { heldMouseButtons.delete(e.button); });
  // A held key/button surviving a blur is the classic "character keeps running" bug.
  window.addEventListener('blur', () => {
    heldKeyCodes.clear();
    heldMouseButtons.clear();
    pushPsxInput(new Array(NATIVE_PORTS).fill(0), 0, 0, 0, 0);
  });

  /** Which controller drives each port this frame, in port order.
   *
   *  The mapper's explicit picker wins (padForSlot). Failing that: player 1 gets
   *  any connected pad, so a lone controller parked on «Игрок 2» still plays the
   *  game rather than nothing; player 2 gets the first pad that ISN'T already
   *  player 1's, so plugging in a second controller is all two-player games need
   *  — and one pad can never drive both ports and fake co-op input. */
  const padsForPorts = (pads) => {
    const out = [];
    for (let slot = 0; slot < NATIVE_PORTS; slot++) {
      const taken = out.filter(Boolean).map(padKey);
      out.push(padForSlot(slot, pads)
        || pads.find((p) => p && !taken.includes(padKey(p)))
        || null);
    }
    return out;
  };

  /** Fold this port's bindings into a libretro button mask. `controls[slot]` is
   *  the same store the mapper writes to, read live, so a rebind takes effect on
   *  the very next frame with no reload. */
  const maskForPort = (slot, pad) => {
    const controls = (window.EJS_emulator && window.EJS_emulator.controls
      && window.EJS_emulator.controls[slot]) || {};
    let mask = 0;
    for (const idStr in controls) {
      const id = +idStr;
      if (id < 0 || id > 15) continue; // digital buttons only in the mask
      const cfg = controls[idStr];
      if (!cfg) continue;
      const bit = 1 << id;
      // Keyboard binding
      if (cfg.value && heldKeyCodes.has(cfg.value)) { mask |= bit; continue; }
      // Mouse-button binding (mapper `cfg.mouse` = event.button)
      if (cfg.mouse !== undefined && heldMouseButtons.has(cfg.mouse)) { mask |= bit; continue; }
      // Gamepad button binding — resolve the value2 name to an index in the
      // standard mapping; fall back to the mapper's `GAMEPAD_<n>` synthetic
      // name for non-standard pads.
      if (pad && cfg.value2) {
        let bi = PSX_GP_NAME_INDEX[cfg.value2];
        if (bi === undefined && typeof cfg.value2 === 'string' && cfg.value2.startsWith('GAMEPAD_')) {
          const n = +cfg.value2.slice(8);
          if (Number.isInteger(n)) bi = n;
        }
        if (bi !== undefined) {
          if (pad.buttons[bi] && pad.buttons[bi].pressed) mask |= bit;
          continue;
        }
        // Not a button name — an AXIS bind: a hat direction (the d-pad of every
        // no-name pad) or a half-axis like «левый стик ←». This pump resolved
        // button names only, so every one of those was dead on the native path
        // however carefully it had been bound in the mapper.
        if (axisBindPressed(pad, cfg.value2)) mask |= bit;
      }
    }

    // A 2D core reads no analog axis, so on those systems a stick bound to
    // nothing would simply be dead. Fold the LEFT stick into the D-pad bits
    // (up=4 down=5 left=6 right=7, the libretro ids every native pad layout
    // uses) so it moves the player like the D-pad — and, in netplay, crosses
    // the lockstep wire, which carries the digital mask only. PSX has a real
    // DualShock and keeps its axes instead.
    //
    // It is a FALLBACK, so it steps aside the moment the player binds a stick
    // themselves: otherwise a stick put on, say, B fired B *and* walked the
    // character — one press landing twice, with the D-pad half impossible to
    // get rid of however the mapper was set.
    if (pad && game && game.sys !== 'psx' && !stickIsBound(controls)) {
      const ax = stickAxis(pad, 0), ay = stickAxis(pad, 1);
      if (ay < -STICK_DEADZONE) mask |= 1 << 4; // up
      if (ay >  STICK_DEADZONE) mask |= 1 << 5; // down
      if (ax < -STICK_DEADZONE) mask |= 1 << 6; // left
      if (ax >  STICK_DEADZONE) mask |= 1 << 7; // right
    }
    return mask;
  };

  const tick = () => {
    const pads = navigator.getGamepads ? [...navigator.getGamepads()] : [];
    const portPads = padsForPorts(pads);
    const masks = portPads.map((pad, slot) => maskForPort(slot, pad));

    // Analog sticks belong to port 0 alone — the one system with them is PS1,
    // which MARIN runs single-player, and Rust keeps a single set of axes.
    let lx = 0, ly = 0, rx = 0, ry = 0;
    const pad0 = portPads[0];
    if (pad0) {
      lx = axisToI16(pad0.axes[0] || 0);
      ly = axisToI16(pad0.axes[1] || 0);
      rx = axisToI16(pad0.axes[2] || 0);
      ry = axisToI16(pad0.axes[3] || 0);
    }

    if (
      masks.some((m, i) => m !== psxLastMasks[i]) ||
      lx !== psxLastLX || ly !== psxLastLY ||
      rx !== psxLastRX || ry !== psxLastRY
    ) pushPsxInput(masks, lx, ly, rx, ry);
    // rAF gets throttled while MARIN's window is in the background; that's OK,
    // input can't reach the game while the window has no focus anyway.
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// Frame pump — pulls the current PSX frame from Rust every rAF and hands it to
// the renderer (psx-video.js: WebGL with a filter stage, or a plain 2D blit).
// Rust bumps a revision counter each `video_refresh_cb`; we skip the draw when
// it hasn't moved, so a browser rAF that fires between core frames costs one
// small IPC + a comparison of two u64s, not a repaint.
//
// Header layout (produced by psx::psx_pull_frame): [w:u16 LE][h:u16 LE]
// [rev:u64 LE][RGBA bytes], so the pixel view is just `subarray(12)`.
let psxFrameStarted = false;
let psxLastRev = 0n;
let psxRenderer = null;
let psxLastW = 0;
let psxLastH = 0;
// How many frames have been handed to the screen. The picture panel watches it
// to know that what it asked for has actually been PAINTED: a filter that was
// applied but never drawn looks exactly like a filter that does not work.
let psxDrawCount = 0;
// Makes the pump redraw the frame it already holds, through whatever the
// renderer is set up to do now. A flag rather than a fake revision — the
// revision is a u64 counter and 0 is a value it can genuinely hold.
let psxForceRedraw = false;
// The pump's "draw the frame that is on the screen right now" — the picture
// panel asks for it when a filter changes. Set by startPsxFrameLoop.
let psxRedrawNow = null;

// ---- black-bar trim -------------------------------------------------------
// Plenty of PSX games leave a few permanently black rows at the top and bottom
// of their display area — Spyro is one, and no core-side crop setting touches
// them, because the game itself drew those pixels. The core hands them over as
// part of the frame, so the only place they can be dropped is right here,
// before the blit. Rows only: side columns are left alone.
//
// PS1 ONLY, and that is not a default — it is the whole point. A PlayStation
// game letterboxes ITSELF inside a display area whose size it chose, so black
// rows there are packaging. On a cartridge console they are picture: the NES and
// the Mega Drive hand over a fixed raster every frame, and a black band in it is
// something the game drew — a status bar, a fade, a level that opens on a dark
// room. Trimming those means the image silently changes shape and aspect between
// scenes, which is worse than the bars ever were.
const CROP_LEVEL = 8;          // R/G/B at or below this counts as black
const CROP_MAX_SHARE = 0.15;   // never hide more than this much of one side
const CROP_PROBE_FRAMES = 20;  // ~1/3 s between measurements

/** Does this system get the trim at all? */
const cropEnabled = () => !!game && game.sys === 'psx';

function psxRowIsBlack(px, w, y) {
  const base = y * w * 4;
  // Every 4th pixel is enough — these bars are flat black all the way across,
  // and real artwork almost never happens to be black on exactly that grid.
  for (let x = 0; x < w; x += 4) {
    const i = base + x * 4;
    if (px[i] > CROP_LEVEL || px[i + 1] > CROP_LEVEL || px[i + 2] > CROP_LEVEL) return false;
  }
  return true;
}

/** Count the black rows at each end of the frame. Returns null when the frame
 *  says nothing useful — an all-black frame is a fade, and a band deeper than
 *  CROP_MAX_SHARE is a letterboxed cutscene, not a border. In both cases the
 *  previous measurement stands, so the picture doesn't jump around. */
function measurePsxCrop(px, w, h) {
  let top = 0;
  while (top < h && psxRowIsBlack(px, w, top)) top++;
  if (top >= h) return null;
  let bottom = 0;
  while (bottom < h && psxRowIsBlack(px, w, h - 1 - bottom)) bottom++;
  const limit = Math.floor(h * CROP_MAX_SHARE);
  if (top > limit || bottom > limit) return null;
  return { top, bottom };
}

let psxCrop = { top: 0, bottom: 0 };
let psxCropPending = null;  // a measurement waiting for a second, matching one
let psxProbeIn = 0;         // frames left until the next measurement

/** Ignore a measurement that only moved by a row or two.
 *
 *  On the hardware path the frame reaching us has been scaled down on the GPU
 *  with a linear filter, so the boundary row of a black band is a blend of the
 *  band and the picture — and whether it reads as "black" can flip between
 *  frames. Acting on that would resize the picture a couple of times a second
 *  for no visible reason. Real borders appear and disappear in whole bands, far
 *  larger than this. */
const CROP_HYSTERESIS = 2;
function cropMoved(a, b) {
  return Math.abs(a.top - b.top) > CROP_HYSTERESIS
    || Math.abs(a.bottom - b.bottom) > CROP_HYSTERESIS;
}

/** Tell CSS what shape the visible part has to be shown as, then let the
 *  renderer re-fit its drawing buffer to the box that produced. Which way round
 *  those two go matters: the WebGL renderer measures the element. */
function sizePsxCanvas() {
  refreshPsxCanvasBox();
  if (psxRenderer) psxRenderer.resize();
}

function startPsxFrameLoop() {
  if (psxFrameStarted) return;
  psxFrameStarted = true;  const canvas = document.getElementById('psxCanvas');
  if (!canvas) return;
  // WebGL when it's available (that's what carries the picture filters), the
  // old 2D blit when it isn't — see psx-video.js.
  psxRenderer = createPsxRenderer(canvas);
  // initPsxAspect() ran before this (it owns the toolbar button), so the
  // renderer missed that call and has to be told the current shape now.
  psxRenderer.setAspect(psxAspect.ratio);

  // The picture that has been fetched but not put on the screen yet. The newest
  // one wins: a frame that arrives while the previous one is waiting for its
  // turn is simply the newer picture.
  let pendingPaint = null;
  let paintQueued = false;
  // The frame that is on the screen — the one a preview repaints.
  let lastFrame = null;

  /**
   * Put the picture on the screen — inside the frame the browser paints.
   *
   *  A WebGL canvas reaches the glass through the compositor, and the compositor
   *  takes what the canvas holds when it paints a frame. Drawing in the middle
   *  of a task — which is what an awaited IPC leaves us with — puts the picture
   *  on the canvas AFTER that frame has been painted, so the picture waits for
   *  the next one. Drawing inside the frame puts it on the glass with it.
   */
  const schedulePaint = () => {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => {
      paintQueued = false;
      const job = pendingPaint;
      pendingPaint = null;
      if (job) job();
    });
  };

  const paintFrame = (px, w, h, crop, rev) => {
    pendingPaint = () => {
      psxRenderer.draw(px, w, h, crop);
      psxLastRev = rev;
      psxForceRedraw = false;
      psxDrawCount++;
    };
    schedulePaint();
  };

  /**
   * Draw the frame that is on the screen right now, with whatever the renderer
   * is set up to do — at once, without waiting for the pump's next turn.
   *
   *  The pump runs on the page's animation frames, and those stop when the page
   *  is not being painted: the native dropdown of the filter row takes the
   *  focus away from the window, and the page is left alone until the player
   *  clicks the game back. A preview that waits for the pump waits for that
   *  click — which is exactly the "the filter only shows up when you come back
   *  to the game" the picture panel exists to end.
   */
  function redrawNow() {
    if (!lastFrame || !psxRenderer) return false;
    psxRenderer.draw(lastFrame.px, lastFrame.w, lastFrame.h, lastFrame.crop);
    psxDrawCount++;
    return true;
  }
  psxRedrawNow = redrawNow;

  const tick = async () => {
    if (exiting || !started) { requestAnimationFrame(tick); return; }
    try {
      const buf = new Uint8Array(await invoke('psx_pull_frame'));
      if (buf.length >= 12) {
        const view = new DataView(buf.buffer, buf.byteOffset, 12);
        const w = view.getUint16(0, true);
        const h = view.getUint16(2, true);
        const rev = view.getBigUint64(4, true);
        if ((psxForceRedraw || rev !== psxLastRev) && w > 0 && h > 0 && buf.length >= 12 + w * h * 4) {
          const px = buf.subarray(12, 12 + w * h * 4);
          if (w !== psxLastW || h !== psxLastH) {
            psxLastW = w;
            psxLastH = h;
            // A new video mode is a new border — measure it from scratch.
            psxCrop = { top: 0, bottom: 0 };
            psxCropPending = null;
            psxProbeIn = 0;
            sizePsxCanvas();
          }
          // Re-measure on a slow cadence: a game can change its border between
          // scenes without changing resolution. Two matching reads in a row are
          // required before anything moves, so a single odd frame can't resize
          // the picture under the player.
          if (!cropEnabled()) {
            // Nothing to measure: psxCrop stays {0,0} and the whole raster the
            // core produced reaches the screen.
          } else if (psxProbeIn > 0) {
            psxProbeIn--;
          } else {
            psxProbeIn = CROP_PROBE_FRAMES;
            const m = measurePsxCrop(px, w, h);
            if (m) {
              if (psxCropPending && !cropMoved(psxCropPending, m)) {
                if (cropMoved(psxCrop, m)) {
                  psxCrop = m;
                  sizePsxCanvas();
                }
              } else {
                psxCropPending = m;
              }
            }
          }
          lastFrame = { px, w, h, crop: psxCrop };
          paintFrame(px, w, h, psxCrop, rev);
        }
      }
    } catch (err) { console.warn('MARIN: кадр не забрался', err); }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/**
 * Populate the multi-disc dropdown from `psx_disc_status`. If the ROM has one
 * disc (or the core hasn't wired the disc-control interface) the dropdown
 * stays hidden — this is what the vast majority of PS1 titles look like.
 *
 * The dropdown is populated with one option per disc in the loaded playlist,
 * labelled with whatever the core reports (filename or `get_image_label`
 * text). Selecting an entry fires `psx_disc_swap(index)` which drives the
 * real-hardware sequence eject → swap → close on the game thread.
 */
async function refreshPsxDiscUi() {
  const sel = document.getElementById('psxDiscSelect');
  if (!sel) return;
  let status;
  try { status = await invoke('psx_disc_status'); }
  catch { sel.hidden = true; return; }
  if (!status || !status.count || status.count < 2) {
    sel.hidden = true;
    return;
  }
  const labels = Array.isArray(status.labels) ? status.labels : [];
  sel.innerHTML = '';
  for (let i = 0; i < status.count; i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    const raw = labels[i] || ('Диск ' + (i + 1));
    opt.textContent = `Диск ${i + 1}/${status.count} · ${raw}`;
    if (i === status.current) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.hidden = false;
  sel.onchange = async () => {
    const idx = +sel.value;
    if (Number.isNaN(idx)) return;
    try {
      await invoke('psx_disc_swap', { index: idx });
      toast(`💿 Вставлен диск ${idx + 1}/${status.count}`);
    } catch (err) {
      console.warn('psx_disc_swap failed', err);
      toast('Не удалось сменить диск: ' + String(err));
      // Roll the select back to whatever the core actually has now.
      await refreshPsxDiscUi();
    }
  };
}

// Pull the core's latest motor request and translate it into a Web Gamepad
// dual-rumble effect. SwanStation calls set_rumble_state whenever a game's
// force-feedback state changes (Vibration in Metal Gear Solid, Twisted Metal
// hits, DDR foot pads); the Rust side latches strong/weak into atomics that
// this pump reads on a ~25 Hz timer. Each poll fires playEffect for slightly
// longer than the poll interval — dual-rumble is preemptive on the same
// actuator (WebRumble spec), so back-to-back calls REPLACE the previous
// effect, giving smooth continuous rumble while the core is asking for it and
// letting the last effect expire on its own the moment the core stops (no
// explicit "motor off" IPC needed). 40 ms is fast enough for the pad's spin-
// up latency and slow enough that we're nowhere near saturating the tokio
// worker.
//
// The audio-driven detector (rumble-audio.js) does not run on PS1 — its tap
// is only wired in bootEjs(). PS1 gets the real thing from the core.
let psxRumbleStarted = false;
function startPsxRumblePump() {
  if (psxRumbleStarted) return;
  psxRumbleStarted = true;
  const INTERVAL_MS = 40;
  const DURATION_MS = 100;
  setInterval(async () => {
    if (exiting || !started) return;
    try {
      const r = await invoke('psx_pull_rumble');
      // Tauri returns tuples as arrays: [strong, weak], both in [0..1].
      const strong = Array.isArray(r) ? +r[0] || 0 : 0;
      const weak = Array.isArray(r) ? +r[1] || 0 : 0;
      if (strong > 0 || weak > 0) rumble(strong, weak, DURATION_MS);
    } catch { /* session went away — the pump idles until the next launch */ }
  }, INTERVAL_MS);
}

// Poll SwanStation's OSD queue and toast each entry. 500 ms is slow enough not
// to burn the tokio worker on the fast path (Rust returns an empty Vec cheap),
// and fast enough that a "BIOS not found" line reaches the player before the
// game silently black-screens on them. Idempotent — a second call is a no-op.
let psxOsdStarted = false;
function startPsxOsdPump() {
  if (psxOsdStarted) return;
  psxOsdStarted = true;
  setInterval(async () => {
    if (exiting || !started) return;
    try {
      const lines = await invoke('psx_pull_osd');
      if (Array.isArray(lines)) {
        for (const line of lines) if (line) toast(line);
      }
    } catch { /* session went away — the pump will just idle */ }
  }, 500);
}

// Picture format for the native PSX canvas. Rust hands JS a raw framebuffer
// and CSS decides the box it lands in, so the core's own aspect/scaling
// options are no-ops on this path — this is the one knob that actually moves
// pixels. Cycled by the toolbar button, remembered between launches.
const PSX_ASPECT_KEY = 'seg.psx.aspect';
// Two modes only. 4:3 is what a PS1 actually put on a TV — its pixels are
// non-square and every video mode it renders in (320×240, 512×240, 640×480 …)
// was stretched to that same frame — so anything else is a distortion, not an
// alternative "original". 16:9 would only make sense for the rare PS1 game
// with its own widescreen mode, and none of that is worth a third click.
const PSX_ASPECT_MODES = [
  { id: '4:3', label: 'Оригинальные пропорции (4:3)', ratio: 4 / 3 },
  // No ratio at all: the picture takes the whole stage and gets stretched.
  { id: 'fill', label: 'Растянуть на весь экран', ratio: null },
];
let psxAspect = PSX_ASPECT_MODES[0];

function loadPsxAspect() {
  try {
    const saved = localStorage.getItem(PSX_ASPECT_KEY);
    const m = PSX_ASPECT_MODES.find((x) => x.id === saved);
    if (m) return m;
  } catch { /* storage unavailable — fall through to the default */ }
  return PSX_ASPECT_MODES[0];
}

/** Hand CSS the shape the visible picture should be shown as.
 *
 *  The chosen ratio describes the WHOLE frame the core sends. Once
 *  the black rows are trimmed off the top and bottom, the same width covers
 *  fewer rows, so the box has to get proportionally wider — otherwise dropping
 *  the bars would come out as vertical stretching. The picture keeps its
 *  proportions and simply grows to fill more of the stage. */
function refreshPsxCanvasBox() {
  const canvas = document.getElementById('psxCanvas');
  if (!canvas) return;
  canvas.dataset.aspect = psxAspect.id;
  if (!psxAspect.ratio) return;  // "fill" sizes off the stage, ratio unused
  const shown = psxLastH - psxCrop.top - psxCrop.bottom;
  const ar = psxLastH > 0 && shown > 0
    ? psxAspect.ratio * (psxLastH / shown)
    : psxAspect.ratio;
  canvas.style.setProperty('--psx-ar', ar.toFixed(4));
}

/** Switch to `mode`, re-shape the canvas box and say so in the tooltip, so
 *  hovering tells you where the cycle currently stands. */
function applyPsxAspect(mode) {
  psxAspect = mode;
  refreshPsxCanvasBox();
  // The renderer sizes its readback from the stage and this ratio, so it has to
  // hear about the change (see reportCap in psx-video.js).
  if (psxRenderer) psxRenderer.setAspect(mode.ratio);
  // "Соотношение сторон", not "картинка": everything about how the picture is
  // DRAWN lives in the picture panel now, and this button only decides the
  // shape of the box it lands in.
  const btn = document.getElementById('aspectBtn');
  if (btn) btn.title = `Соотношение сторон: ${mode.label} (нажми, чтобы сменить)`;
}

/** Show the toolbar button and hang the cycle off it. Called once the native
 *  canvas is up. */
function initPsxAspect() {
  const btn = document.getElementById('aspectBtn');
  if (!btn) return;
  btn.hidden = false;
  applyPsxAspect(loadPsxAspect());
  btn.onclick = () => {
    const at = PSX_ASPECT_MODES.indexOf(psxAspect);
    const next = PSX_ASPECT_MODES[(at + 1) % PSX_ASPECT_MODES.length];
    try { localStorage.setItem(PSX_ASPECT_KEY, next.id); }
    catch { /* not fatal — the mode still applies to this session */ }
    applyPsxAspect(next);
    toast('🖥 ' + next.label);
  };
}

/** Same "is the stored BIOS good?" gate MARIN already uses for the EJS PSX
 *  path — just returns bool instead of a blob URL, since Rust re-reads the
 *  blob itself. */
async function ensurePsxBiosStored() {
  let warning = '';
  if (await invoke('has_blob', { kind: 'bios', id: 'psx' })) {
    const stored = await invoke('inspect_stored_bios');
    if (!stored.ok) {
      await invoke('delete_blob', { kind: 'bios', id: 'psx' });
      warning = 'Сохранённый ранее файл BIOS не прошёл проверку и был удалён. ' + stored.reason;
    }
  }
  if (!(await invoke('has_blob', { kind: 'bios', id: 'psx' }))) {
    if (!(await promptForBios(warning))) return false;
  }
  return true;
}

async function bootPsxNative() {
  if (!(await ensurePsxBiosStored())) return;

  // Install the shim BEFORE psx_launch so mapper.js can open its DualShock
  // layout the moment initControlMapper's «🎮 Управление» button is clicked
  // — even before the core is up. Setting EJS_core = 'psx' also lets
  // currentLayout() in mapper.js pick LAYOUTS.psx directly.
  installPsxEjsShim();
  // Tell saves.js / cheats.js this game runs on the native libretro path, so
  // state get/load routes to the psx_* IPC instead of a (non-existent) EJS
  // gameManager. See saves.js nativeState().
  window.__marinNativeCore = true;

  // Hook cheats.js's applyCheats() BEFORE launch so the first frame reflects the
  // saved cheat list (Rust ignores set_cheats with no live session anyway — the
  // hook is what tells cheats.js not to try `gameManager.*`).
  window.__marinPsxCheatSink = pushPsxCheats;

  // Neutral wording on purpose: the name of the libretro core MARIN happens to
  // load is an implementation detail, not something to greet the player with.
  statusEl.textContent = 'Запускаем игру…';
  // Picture settings go in BEFORE the core boots: SwanStation reads PGXP and the
  // CPU mode once at init, so staging is the only way to have them take effect
  // on this launch rather than the next one (see core-options.js).
  await stageCoreOptions(game.sys, game.id);
  try {
    await invoke('psx_launch', { rom: game.path });
  } catch (err) {
    fail('Не удалось запустить нативное PSX-ядро.<br><small>' + String(err) + '</small>');
    return;
  }

  overlay.style.display = 'none';
  // Show the render surface — Rust owns the emulator, JS owns the pixels-to-
  // canvas blit path that starts below in startPsxFrameLoop().
  const psxCanvas = document.getElementById('psxCanvas');
  if (psxCanvas) psxCanvas.hidden = false;
  // MARIN-side toolbar buttons that only make sense for PSX (EJS's bottom bar,
  // which normally hosts reset, isn't loaded for the native path).
  const resetBtn = document.getElementById('restartBtn');
  if (resetBtn) {
    resetBtn.hidden = false;
    resetBtn.onclick = () => confirmRestart(async () => {
      try { await invoke('psx_reset'); toast('🔁 Игра сброшена'); }
      catch (err) { console.warn('psx_reset failed', err); toast('Ошибка сброса'); }
    });
  }
  // Picture format button: applies the remembered mode to the canvas that was
  // just unhidden, before the first blit lands in it.
  initPsxAspect();
  // Picture panel — the filter plus the core's own renderer settings. Its rows
  // are read from the live option table each time it opens, so the button can go
  // up now that the core is running.
  initPicturePanel();

  // Multi-disc: query the disk-control interface and populate the swap
  // dropdown. Silent no-op for single-disc games (dropdown stays hidden).
  await refreshPsxDiscUi();

  startPsxFrameLoop();
  // Needs the renderer the loop just built, so it can't move above this line.
  initPsxShaderPicker();
  startPsxOsdPump();
  startPsxRumblePump();
  started = true;
  playStart = Date.now();

  // Resume from the newest autosave — 30-sec slot vs 3-min slot, whichever is
  // fresher. Same rule the EJS path uses (newestAutosave), just fed to the
  // native core through IPC instead of window.EJS_loadStateURL.
  try {
    const saveBytes = await newestAutosave();
    if (saveBytes) {
      await invoke('psx_load_state', saveBytes);
      document.getElementById('resumeNote').hidden = false;
    }
  } catch (err) { console.warn('psx resume failed', err); }

  // Push any saved cheats through the sink we installed above.
  applyCheats();

  // Same 3-min autosave cadence MARIN already uses on PS1 — one big getState
  // every 180 s. The 30-sec slot is written on exit only (see exitToLibrary).
  autosaveLongTimer = setInterval(async () => {
    if (openMenus.size > 0) return;
    try {
      const bytes = u8FromBuffer(await invoke('psx_get_state'));
      if (bytes.length) {
        await writeBlob('save', game.id + '-' + LONG_SLOT, bytes);
        markAutoSlotSaved(LONG_SLOT);
      }
    } catch { /* transient */ }
  }, AUTOSAVE_LONG_MS);

  startPsxInput();
  resyncNativePause();
}

// ---------- native host (NES / Sega Genesis) -------------------------------
// `NATIVE_CORES` (engine.js) says which systems the native libretro host has a
// core for, and both paths now run every one of them on it: netplay because
// only a native core is deterministic enough for lockstep, solo because
// `nativeEnabled` says yes wherever a core exists (the «Движок» opt-in is
// gone). EmulatorJS stays as the fallback for a core that will not load.
const NATIVE_NETPLAY_PORT = 7778; // the lockstep TCP port (relay is 7777)

// Set once a native-host game is running, so exitToLibrary tears it down through
// psx_shutdown (same native path as PS1) instead of the EmulatorJS exit.
let nativeMode = false;

function getNetplayCfg() {
  try { return JSON.parse(localStorage.getItem('seg.netplay')) || null; }
  catch { return null; }
}

// Boot an NES game into a native netplay session. `net` is the seg.netplay
// config set by the library's "Сеть" (Shift+G) modal: host or client + the
// host's address. Both peers must launch the SAME ROM; frame 0 is bit-identical
// so no state transfer is needed for a co-op start.
async function bootNativeNetplay(net) {
  const core = NATIVE_CORES[game.sys];
  if (!core) { fail('Сетевая игра пока не поддержана для этой консоли.'); return; }

  const role = net.mode === 'host' ? 'host' : 'client';
  let peer = null;
  if (role === 'client') {
    peer = String(net.url || '').replace(/^https?:\/\//, '').replace(/:\d+$/, '').replace(/\/+$/, '');
    if (!peer) { fail('Не указан адрес хоста для подключения. Открой «Сеть» (Shift+G) и введи адрес.'); return; }
  }

  // Install the control-mapper shim so «🎮 Управление» works with the NES pad and
  // startPsxInput reads live bindings from controls[*]. Done before launch so the
  // mapper is usable even while we wait for the second player.
  installNativeShim(game.sys);
  // Route saves.js state get/load through the native IPC (as for PS1), and mark
  // this as a LIVE netplay session so loadSlot uses the host-authoritative
  // synchronized barrier (native_net_load) that keeps both peers in step —
  // rather than a lone psx_load_state that would desync them.
  window.__marinNativeCore = true;
  window.__marinNativeNet = { host: role === 'host' };

  statusEl.textContent = role === 'host'
    ? 'Сеть: ждём второго игрока…'
    : `Сеть: подключаемся к ${peer}…`;
  // Safe to stage in a lockstep session, and deliberately so: every row in this
  // console's list changes how the finished frame LOOKS (the signal filter, the
  // palette, which half of an interlaced frame is drawn) and none of them
  // changes what the emulated machine computes. Two peers may therefore run
  // different picture settings and stay bit-identical — which is also why
  // anything that touches emulation (the sprite-limit hack) is kept out of that
  // list. See core-options.js.
  await stageCoreOptions(game.sys, game.id);
  try {
    await invoke('native_launch', {
      core,
      rom: game.path,
      netRole: role,
      netPeer: peer,
      netPort: NATIVE_NETPLAY_PORT,
      netDelay: 2,
    });
  } catch (err) {
    fail('Не удалось запустить сетевую игру.<br><small>' + String(err) + '</small>');
    return;
  }

  nativeMode = true;
  overlay.style.display = 'none';
  const psxCanvas = document.getElementById('psxCanvas');
  if (psxCanvas) psxCanvas.hidden = false;
  startPsxFrameLoop();   // reused: pulls native frames -> #psxCanvas
  startPsxOsdPump();     // surfaces the Rust "Сеть: …" status toasts
  startPsxInput();       // reused: reads mapper controls[*] -> psx_set_input
  started = true;
  playStart = Date.now();
  // Rumble from the game's sound, same as solo. This path used to get none at
  // all and not say so: it returns before the EJS `onStart` hook that calls
  // startDetector, and the tap it would have read is blind to cpal audio — so
  // the panel sat at "жду звук игры…" for the whole session while its toggle
  // still buzzed the pad once on click, which read as working. Dormant now —
  // netplay runs NES and Sega, and neither is in RUMBLE_SYSTEMS.
  if (!rumbleOff()) {
    useNativeSpectrum(() => invoke('psx_pull_spectrum'));
    startDetector();
  }
}

/**
 * Boot a NES / Mega Drive game SOLO through the native libretro host — the same
 * Rust game thread PS1 and every netplay session already run on. The default
 * path for both consoles now (engine.js); EmulatorJS only catches a core that
 * fails to launch.
 *
 * Deliberately the same shape as bootPsxNative, minus the two things that are
 * PS1's alone: there is no BIOS to vet and no disc to swap. Everything after the
 * launch is the shared native machinery — one frame pump, one shader picker, one
 * input pump — so a cartridge console gets the picture panel, the slots panel,
 * the mapper and the cheat sink without a second implementation of any of them.
 */
async function bootNativeSolo() {
  const core = NATIVE_CORES[game.sys];
  if (!core) return false;

  installNativeShim(game.sys);
  window.__marinNativeCore = true;
  window.__marinPsxCheatSink = pushPsxCheats;

  statusEl.textContent = 'Запускаем игру…';
  // The console's own picture settings, in before the core boots — same reason
  // as PS1 (core-options.js): a core reads its options while loading the game,
  // so staging is what makes the saved choice apply from the first frame rather
  // than from the next launch.
  await stageCoreOptions(game.sys, game.id);
  try {
    // No net* args at all: an absent role is what tells Rust this is solo (see
    // native_launch), and it is the same call the netplay path makes.
    await invoke('native_launch', { core, rom: game.path });
  } catch (err) {
    // Fall back rather than dead-end: the built-in engine can still run this
    // game, and a missing or unloadable core should not cost the player their
    // evening. The toast says which engine they ended up on.
    console.warn('native_launch failed, falling back to EmulatorJS', err);
    window.__marinNativeCore = false;
    window.__marinPsxCheatSink = null;
    toast('Нативное ядро не запустилось — играем на встроенном движке');
    return false;
  }

  nativeMode = true;
  overlay.style.display = 'none';
  const psxCanvas = document.getElementById('psxCanvas');
  if (psxCanvas) psxCanvas.hidden = false;

  // EJS's bottom bar (which normally hosts reset) is not loaded on this path.
  const resetBtn = document.getElementById('restartBtn');
  if (resetBtn) {
    resetBtn.hidden = false;
    resetBtn.onclick = () => confirmRestart(async () => {
      try { await invoke('psx_reset'); toast('🔁 Игра сброшена'); }
      catch (err) { console.warn('psx_reset failed', err); toast('Ошибка сброса'); }
    });
  }
  initPsxAspect();
  startPsxFrameLoop();
  // Order matters here in a way it does not for PS1. The picture panel opens
  // unconditionally for PS1 (it holds the renderer's own settings too), but on a
  // cartridge console the filter row is ALL it holds — so the panel refuses to
  // build until a picker has put something in that row, and the picker needs the
  // renderer the frame loop just created. Hence: loop, picker, then panel.
  await initPsxShaderPicker();
  initPicturePanel();
  startPsxOsdPump();
  started = true;
  playStart = Date.now();

  // Rumble from the game's own sound. Neither of these consoles has vibration in
  // hardware, and the native host makes its audio in Rust where the browser tap
  // cannot see it — so the detector is pointed at the spectrum Rust computes
  // instead (psx_pull_spectrum). Same gates, same sliders, same meter.
  //
  // Dormant: nothing that reaches this path is in RUMBLE_SYSTEMS. Left wired so
  // putting a console back is a one-line edit rather than a reconstruction.
  if (!rumbleOff()) {
    useNativeSpectrum(() => invoke('psx_pull_spectrum'));
    startDetector();
    initMemRumble();
  }

  // Resume where the player left off, same rule as both other paths (newest of
  // the two autosave slots). A state written by the OTHER engine cannot load
  // here — psx_load_state rejects it and we carry on from the start of the game
  // rather than pretending.
  try {
    const saveBytes = await newestAutosave();
    if (saveBytes) {
      await invoke('psx_load_state', saveBytes);
      document.getElementById('resumeNote').hidden = false;
    }
  } catch (err) { console.warn('native resume failed', err); }

  applyCheats();

  // Both cadences, as under EmulatorJS: a cartridge state is tens of kilobytes,
  // so the 30-second autosave costs nothing here (PS1 skips it because its
  // states run to megabytes and serialising one eats a frame).
  autosaveTimer = startAutosave(AUTOSAVE_MS, { thumb: true });
  autosaveLongTimer = startAutosave(AUTOSAVE_LONG_MS, { thumb: true, slot: LONG_SLOT });

  startPsxInput();
  resyncNativePause();
  return true;
}

// ---------- boot -----------------------------------------------------------
async function boot() {
  if (!invoke) { fail('Запусти приложение через окно эмулятора, а не в обычном браузере.'); return; }

  const id = new URLSearchParams(location.search).get('id');
  game = id && findGame(id);
  if (!game) { fail('Игра не найдена. Вернись в библиотеку и запусти заново.'); return; }

  const meta = game.sys && SYSTEMS[game.sys];
  if (!meta) { fail('Для этой игры не выбрана консоль.'); return; }

  document.getElementById('gameTitle').textContent = game.name;
  document.getElementById('gameSys').textContent = meta.full;
  initControlMapper(game.id);
  // Strength and per-motor tests live inside «Управление» — one place for
  // everything about the pad in your hands. Which backend it edits follows
  // whichever one would actually carry a buzz right now.
  initRumbleOut({
    rumble,
    isNativeBackend: () => nativeRumbleOk && !connectedPads().some((p) => p.vibrationActuator),
    // Strength is stored per controller, so the panel has to edit ONE pad: the
    // one driving the player tab the mapper is on, else whatever is plugged in.
    activePad: () => (window.__marinActivePad && window.__marinActivePad()) || connectedPads()[0] || null,
    padBackend: (p) => (p && p.vibrationActuator ? 'browser' : (nativeRumbleOk ? 'native' : 'browser')),
    padKey,
    sys: game.sys,
    onClose: closeControlMapper,
    // Adoption wizard. Offered only when the pad in hand has no rumble from
    // either backend — the one case where guessing at an unknown protocol has
    // something to gain and nothing to break.
    noRumble: () => {
      const p = (window.__marinActivePad && window.__marinActivePad()) || connectedPads()[0] || null;
      return !!p && !p.vibrationActuator && !nativeRumbleOk;
    },
    scan: () => (invoke ? invoke('native_rumble_scan') : Promise.resolve([])),
    tryPad: (vid, pid, ms) => (invoke ? invoke('native_rumble_try', { vid, pid, ms }) : Promise.resolve(false)),
    onAdopted: async () => { await refreshNativeRumble(); updateGamepads(); },
  });
  // `game` rides along for the export/import buttons: a bundle identifies its
  // games by ROM fingerprint and name, not by the local id.
  initSaveSlots(game.id, { toast, rumble, sys: game.sys, game });
  // PS1 runs the 3-minute autosave only (see onStart) — say so, so the "Авто ·
  // 30 сек" row sitting there empty doesn't look broken.
  if (game.sys === 'psx') {
    const hint = document.getElementById('slotsHint');
    if (hint) {
      hint.textContent = 'Слоты хранятся отдельно для каждой игры. На PlayStation автосохранение '
        + 'идёт раз в 3 минуты — частое сохранение здесь заметно подтормаживает игру. '
        + '«Авто · при выходе» пишется при выходе из игры, а кнопка 💾, клавиша F5 и своя '
        + 'комбинация (настраивается выше) сохраняют в отдельный слот «Ручное», который '
        + 'автосохранение не трогает.';
    }
  }
  initCheats(game);
  initRumble(rumble, game.id);
  // «Вибрация от звука» is hidden on EVERY console now, for two different
  // reasons that happen to cover the whole library. On PS1 the panel never had
  // anything to show: rumble comes straight from SwanStation through
  // retro_rumble_interface (startPsxRumblePump), while the audio fallback would
  // tap an AudioContext the native cpal path never creates, leaving it stuck at
  // "жду звук игры…". Everywhere else the panel worked and the buzz it produced
  // was not worth having, so the feature is off (see RUMBLE_SYSTEMS) — and with
  // it the strength chip inside «Управление» just below, which on a console
  // that cannot vibrate would only tune silence.
  {
    const btn = document.getElementById('rumbleBtn');
    if (btn) btn.hidden = true;
  }
  if (rumbleOff()) {
    const chip = document.getElementById('ctlRmbChip');
    if (chip) chip.hidden = true;
  }

  // PSX runs through MARIN's native libretro path (src-tauri/src/psx/) — the
  // core does its own disc I/O, so we skip the "read the whole 700 MB CHD into
  // a Uint8Array" pipeline that reads-as-a-hang for large PS1 ROMs, and skip
  // EmulatorJS entirely (native SwanStation has a MIPS dynarec, WASM pcsx_rearmed
  // does not — see [[psx-performance-threads]]). Only the render path stays
  // outside MARIN for now: a temporary native window opens alongside the
  // player.html shell; the shell keeps owning the save / cheat panels, which
  // talk to the core over `psx_*` IPC.
  if (game.sys === 'psx') {
    return bootPsxNative();
  }

  // Native netplay: when the library's "Сеть" modal has a session configured and
  // this console has a native core, run it through the deterministic native host
  // (lockstep) instead of EmulatorJS. Not optional — the WASM cores desync.
  {
    const net = getNetplayCfg();
    if (net && (net.mode === 'host' || net.mode === 'client') && NATIVE_CORES[game.sys]) {
      return bootNativeNetplay(net);
    }
  }

  // Native solo — every console the host has a core for (engine.js). Falls
  // through to EmulatorJS below when the core refuses to load, so a bad DLL
  // costs a toast rather than the game.
  if (nativeEnabled(game.sys) && await bootNativeSolo()) return;

  // Read ROM from disk.
  statusEl.textContent = 'Читаем ROM с диска…';
  let romBytes;
  try {
    romBytes = u8FromBuffer(await invoke('read_rom', { path: game.path }));
  } catch (e) {
    fail(`Не удалось прочитать ROM.<br><small>${game.path}</small><br>${e}`);
    return;
  }
  const romUrl = URL.createObjectURL(new Blob([romBytes], { type: 'application/octet-stream' }));

  // Resume from the newest autosave. The 30s and 3-minute autosaves are separate
  // blobs, and on PS1 only the 3-minute one is ever written, so "the" save state
  // is whichever of the two is fresher.
  try {
    const saveBytes = await newestAutosave();
    if (saveBytes) {
      window.EJS_loadStateURL = URL.createObjectURL(new Blob([saveBytes]));
      document.getElementById('resumeNote').hidden = false;
    }
  } catch { /* no save */ }

  // PlayStation cores need a BIOS ROM; MARIN can't legally bundle it, so we
  // ask the user to point at their own dump once and keep it in the blob store.
  if (game.sys === 'psx') {
    const biosUrl = await ensurePsxBios();
    if (!biosUrl) return; // user cancelled — fail() or exit was already called
    window.EJS_biosUrl = biosUrl;
    // PS1 in the browser has no dynarec (WASM can't JIT), so pcsx_rearmed's MIPS
    // core runs in the interpreter — heavy on desktop-class 3D games. The threaded
    // core build moves the software GPU onto a Web Worker via pthreads, so the
    // main thread only has to feed it. That needs crossOriginIsolated (COOP/COEP
    // headers, set in tauri.conf.json) and the -thread- core files. Only PS1 is
    // switched over — other cores run fine on one thread and don't ship threaded
    // builds in our vendored bundle anyway.
    if (typeof window.SharedArrayBuffer === 'function') window.EJS_threads = true;
  }

  statusEl.textContent = 'Загружаем ядро эмулятора…';

  // EmulatorJS configuration (all local / offline).
  window.EJS_player = '#game';
  window.EJS_core = meta.core;
  window.EJS_gameUrl = romUrl;
  window.EJS_gameName = game.name;
  window.EJS_pathtodata = DATA;
  window.EJS_startOnLoaded = true;
  window.EJS_language = 'ru-RU';
  window.EJS_color = '#e11d48';
  window.EJS_backgroundColor = '#000000';
  window.EJS_alignStartButton = 'center';
  // Use the WebGL2 core builds. EmulatorJS normally decides this per core from
  // `cores/reports/<core>.json`, which our offline bundle doesn't ship — the
  // fetch fails, the flag defaults to false, and every core silently loaded its
  // `-legacy` (WebGL1) build. With WebGL2 on, the frame reaches the screen
  // through the GPU instead of a software blit. (The emulated CPU still runs in
  // WASM on the CPU — that part cannot move to the GPU.) The vendored bundle has
  // both builds of every core, so this only changes which file is loaded; the
  // gear menu's "WebGL2" row can still switch it back per game.
  window.EJS_defaultOptions = { webgl2Enabled: 'enabled' };
  // PS1: turn on pcsx_rearmed's threaded GPU renderer. Combined with EJS_threads,
  // this moves the software rasteriser off the main thread. 'sync' waits for the
  // frame before vsync (no tearing, tight pacing); 'async' is a bit faster but
  // can drop frames. Users can flip it in the settings gear if a title prefers async.
  if (game.sys === 'psx') {
    window.EJS_defaultOptions.pcsx_rearmed_gpu_thread_rendering = 'sync';
  }
  // EmulatorJS's whole bottom control bar is gone on every console. MARIN's top
  // toolbar already owns saves, save-states, control mapping, cheats, fullscreen
  // and restart, so a second row of controls appearing when the mouse nears the
  // bottom edge was duplicated clutter over the game.
  //
  // `settings` is hidden too, and that one is a correctness fix rather than
  // tidying: its menu let the player switch the libretro CORE, which MARIN
  // cannot honour — exactly one core per system is vendored so the app works
  // offline. Choosing nestopia for NES made the loader 404 and the game died
  // with "Error loading EmulatorJS runtime". A menu whose entries can break the
  // emulator does not belong in front of the player; the settings that DO work
  // (WebGL2, rewind, speed) are set from EJS_defaultOptions here, and its one
  // genuinely useful row — the shader picker — is reimplemented in MARIN's own
  // toolbar (initShaderPicker). See sanitizeEjsSettings() for the cleanup of
  // choices made while the menu still existed.
  //
  // Hiding EJS's fullscreen button also unifies fullscreen on a single path: MARIN
  // fullscreens #stage (which contains the game AND the overlays), whereas EJS's
  // own button fullscreened its inner div and hid our overlays.
  // (EmulatorJS's right-click context menu is suppressed separately, in a
  // capture-phase contextmenu handler below — its `rightClick` config flag is
  // dropped by buildButtonOptions and doesn't work.)
  window.EJS_Buttons = {
    exitEmulation: false, // "Библиотека" (top bar) is the single exit
    cheat: false,         // MARIN cheat panel (cheats.js)
    gamepad: false,       // MARIN control mapper (mapper.js)
    saveState: false,     // MARIN save slots (saves.js / F5)
    loadState: false,
    quickSave: false,
    quickLoad: false,
    saveSavFiles: false,  // MARIN owns SRAM saves
    loadSavFiles: false,
    netplay: false,       // MARIN's own LAN netplay (netplay-core.js)
    fullscreen: false,    // use MARIN's fullscreen (fsBtn / F11) -> #stage
    cacheManager: false,  // no ROM-cache UI — MARIN loads ROMs straight from disk
    contextMenu: false,   // NOTE: no-op (buildButtonOptions skips contextMenu) —
                          // the hamburger button is hidden in pruneEjsUi() instead
    volumeSlider: false,  // unreliable on these cores; also hidden via CSS
    restart: false,       // moved to the top toolbar (#restartBtn)
    playPause: false,     // menus pause the core; there is no idle "pause" need
    play: false,
    pause: false,
    mute: false,          // volume is the OS mixer's job in a native app
    unmute: false,
    screenshot: false,
    screenRecord: false,
    diskButton: false,
    settings: false,      // its core/shader rows can only break the emulator
  };
  window.EJS_ready = onReady;
  window.EJS_onGameStart = onStart;
  // Two filters EmulatorJS doesn't carry (sharp-bilinear, xBR). loader.js reads
  // this once while building its config and merges it with the built-in set, so
  // it has to be in place before the script tag below — hence the await.
  window.EJS_shaders = await loadExtraShaders();

  // Netplay for EmulatorJS (non-native) consoles is not supported: the native
  // deterministic-lockstep path (NES, Sega Genesis) is routed in boot() before we
  // reach here, and the old WASM streaming/lockstep transports were retired. If a
  // session is configured for an unsupported console, say so and continue solo.
  // (The legacy netCfg/NetplaySync machinery below stays inert since
  // netCfg is never set — the code is kept in the tree, just not wired up.)
  try {
    const net = JSON.parse(localStorage.getItem('seg.netplay') || 'null');
    if (net && (net.mode === 'host' || net.mode === 'client')) {
      toast('🌐 Сетевая игра пока доступна только для NES и Sega Genesis — запускаю соло.');
    }
  } catch { /* netplay optional */ }

  // Tap the core's audio for the rumble detector. Like the netplay tap above,
  // this MUST be installed before the core loads: it patches AudioNode.connect
  // to catch the master mix on its way to the destination, and a destination
  // connection made before the patch is in place can't be intercepted later.
  // Skipped where rumble is off, so the patch isn't in the audio path of a
  // console that has nothing to do with it.
  if (!rumbleOff()) installRumbleTap();

  // Must run before loader.js: EJS reads its saved settings during startup.
  sanitizeEjsSettings();

  const script = document.createElement('script');
  script.src = DATA + 'loader.js';
  script.onerror = () => fail('Не удалось загрузить локальное ядро эмулятора (vendor/emulatorjs).');
  document.body.appendChild(script);
}

function onReady() {
  overlay.style.display = 'none';
  syncEjsGamepads();
  updateGamepads();
}

// EmulatorJS' settings (gear) menu still lists "Save State Slot" / "Save State
// Location", but MARIN disabled EJS's built-in save-states in favour of its own
// slots (saves.js), so those two rows control nothing — prune them. EmulatorJS
// has no per-item hide API, and the rows carry no stable id, so we match them by
// their rendered label (both the ru-RU strings and the English fallback). The
// rows are built once at start and only toggled via display, so a couple of
// passes after onStart is enough; the function is idempotent.
const DEAD_SETTING_LABELS = [
  'Слот сохранения состояния', 'Расположение сохраненного состояния',
  'Save State Slot', 'Save State Location',
];
// The bottom-bar "Context Menu" (hamburger) button is redundant in MARIN, but its
// EJS_Buttons flag is a no-op: buildButtonOptions() has a hard `"contextMenu"!==n`
// skip, so `EJS_Buttons.contextMenu=false` never hides it. Hide it here instead —
// matched by its unique FontAwesome "bars" icon path (locale-proof) with the
// localized label as a fallback.
const CTX_ICON_PREFIX = 'M0 96C0 78.3';
const CTX_LABELS = ['Контекстное меню', 'Context Menu'];
/**
 * Strip settings EmulatorJS saved that MARIN cannot honour.
 *
 * Its gear menu offered a "Core" row listing every core libretro publishes for
 * the system — but MARIN vendors exactly ONE per system so the app works
 * offline. Picking `nestopia` for NES makes the loader fetch a
 * `nestopia-wasm.data` that isn't there, which surfaces as "Error loading
 * EmulatorJS runtime" and breaks that game on every launch from then on.
 *
 * `shader` is cleared for a different reason: shaders DO work (see
 * initShaderPicker), but MARIN keeps that choice in its own `seg.shader` key.
 * Leaving EJS's per-game copy in place would give the picture two owners, and
 * whichever one EJS applied at start would silently disagree with the toolbar.
 *
 * The menu itself is gone now (EJS_Buttons.settings below), but a choice made
 * before that keeps breaking the game, so it has to be cleared here — before
 * loader.js reads it, since preGetSetting() prefers the saved value over
 * EJS_defaultOptions. EJS stores per game under `<gameId>-<system>[-<name>]`;
 * rather than reconstruct that key we recognise the blob by its shape.
 */
const UNSUPPORTED_EJS_SETTINGS = ['retroarch_core', 'shader'];
function sanitizeEjsSettings() {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    let blob;
    try { blob = JSON.parse(localStorage.getItem(key)); } catch { continue; }
    if (!blob || typeof blob !== 'object') continue;
    if (!blob.settings || typeof blob.settings !== 'object'
      || !('controlSettings' in blob) || !Array.isArray(blob.cheats)) continue;
    let changed = false;
    for (const k of UNSUPPORTED_EJS_SETTINGS) {
      if (k in blob.settings) { delete blob.settings[k]; changed = true; }
    }
    if (!changed) continue;
    // Rewriting an existing key doesn't shift the index we're iterating.
    try { localStorage.setItem(key, JSON.stringify(blob)); } catch { /* full disk */ }
    console.warn('MARIN: сброшена несовместимая настройка EmulatorJS в', key);
  }
}

function pruneEjsUi() {
  const root = document.getElementById('game');
  if (!root) return;
  for (const row of root.querySelectorAll('.ejs_setting_menu')) {
    const label = (row.textContent || '').trim();
    if (DEAD_SETTING_LABELS.some((d) => label.includes(d))) row.style.display = 'none';
  }
  for (const btn of root.querySelectorAll('.ejs_menu_bar .ejs_menu_button')) {
    const d = btn.querySelector('svg path')?.getAttribute('d') || '';
    const txt = (btn.querySelector('.ejs_menu_text')?.textContent || '').trim();
    if (d.startsWith(CTX_ICON_PREFIX) || CTX_LABELS.includes(txt)) {
      btn.style.display = 'none';
    }
  }
}

// ---------- picture filter (EmulatorJS shaders) ----------------------------
//
// EmulatorJS ships its whole shader collection INSIDE emulator.min.js — the
// global `EJS_SHADERS` holds each .glslp preset plus every .glsl it references,
// base64-encoded — and loader.js merges that object into `config.shaders`
// unconditionally. So this costs no extra files and works with the network off,
// like everything else in MARIN.
//
// Applying one is `EJS_emulator.enableShader(key)`: it writes the preset and its
// resources into the core's MEMFS under /shader, then flips RetroArch's
// `shader_enable`. That is exactly what EJS's own gear menu did — and the gear
// menu stays hidden, because its other rows switch the libretro CORE, which
// MARIN cannot honour (see sanitizeEjsSettings). The one row that DOES work is
// lifted out here instead of bringing the whole menu back.
//
// The choice belongs to MARIN, not to EJS: MARIN keeps it under its own key and
// sanitizeEjsSettings keeps clearing EJS's own per-game copy — so exactly one
// place decides which shader is on. That key is PER GAME (`seg.shader.<id>`, like
// saves and controls): a filter that flatters a pixel-art platformer wrecks a
// pre-rendered 3D game, so the pick is remembered against the game it was made
// for rather than applied app-wide. The old app-wide `seg.shader` is still read
// as the default for a game with no pick of its own, so upgrading keeps whatever
// filter was already on until the player chooses per game.
const SHADER_KEY_LEGACY = 'seg.shader';   // pre-per-game global pick; read-only fallback
const shaderKey = () =>
  (game && game.id != null) ? 'seg.shader.' + game.id : SHADER_KEY_LEGACY;
const SHADER_OFF = 'disabled';   // the literal EmulatorJS uses for "no shader"
// Keys are EJS_SHADERS keys verbatim — some carry the .glslp suffix, some don't,
// and enableShader looks them up by exact string.
// The two forms of HQ2x/HQ4x below are the SAME entry to a player — same label,
// and never both in one menu. MARIN's own renderer runs them as a chain (the
// shader in its own 2×/4× buffer, then a clean scale to the window: what these
// scalers were written for), and EmulatorJS, whose shader stage takes one preset
// per pick, runs the single-pass form. Each picker filters the list to what it
// can actually run — see NATIVE_SUPERSEDED and initShaderPicker.
const SHADER_GROUPS = [
  ['Чёткость и сглаживание', [
    ['sharp-bilinear-simple.glslp', 'Ровные пиксели — чёткий скейл (лучший выбор по умолчанию)'],
    // Multi-pass, so MARIN's own renderer only — the EmulatorJS stage takes one
    // preset per pick and never sees these (initShaderPicker filters by what
    // that instance really has).
    ['chain-scalefx', 'ScaleFX — для пиксель-арта, без новых цветов'],
    ['chain-super-xbr', 'Super xBR — мягкие диагонали и кривые'],
    ['xbr-lv2.glslp', 'xBR lv2 — умное сглаживание диагоналей'],
    ['chain-hq2x-sharp', 'HQ2x — сглаживание пиксель-арта'],
    ['2xScaleHQ.glslp', 'HQ2x — сглаживание пиксель-арта'],
    ['chain-hq4x-sharp', 'HQ4x — сглаживание посильнее'],
    ['4xScaleHQ.glslp', 'HQ4x — сглаживание посильнее'],
    ['sabr', 'SABR — умное сглаживание контуров'],
    ['bicubic', 'Бикубическое — мягкое размытие'],
  ]],
  ['Экран ЭЛТ (CRT)', [
    ['crt-zfast', 'CRT lite — для слабых компьютеров'],
    ['crt-easymode.glslp', 'CRT easymode — чёткие скан-линии'],
    ['crt-aperture.glslp', 'CRT aperture — апертурная решётка'],
    ['crt-lottes', 'CRT lottes — телевизор 90-х'],
    ['crt-caligari', 'CRT caligari — мягкий'],
    ['crt-geom.glslp', 'CRT geom — с изгибом экрана'],
    ['crt-mattias.glslp', 'CRT mattias'],
    ['crt-beam', 'CRT beam'],
    ['crt-yeetron', 'CRT yeetron — самый тяжёлый'],
  ]],
  ['Прочее', [
    ['mix-frames', 'Смешивание кадров — против мерцания спрайтов'],
  ]],
];

// Single-pass key -> the chain that replaces it on MARIN's own renderer. Read
// both ways: the native picker drops the key and offers the chain, the
// EmulatorJS picker does the opposite, and a filter saved on one path is
// therefore honoured on the other as the best form that path can run.
const NATIVE_SUPERSEDED = {
  '2xScaleHQ.glslp': 'chain-hq2x-sharp',
  '4xScaleHQ.glslp': 'chain-hq4x-sharp',
};
const CHAIN_BASE = Object.fromEntries(
  Object.entries(NATIVE_SUPERSEDED).map(([base, chain]) => [chain, base]));

function shaderLabel(key) {
  for (const [, list] of SHADER_GROUPS) {
    for (const [k, label] of list) if (k === key) return label;
  }
  return null;
}

/** The saved pick, or "off" when nothing valid is stored. A key that vanished
 *  from the list (renamed upstream) falls back to off rather than being handed
 *  to enableShader, which would toggle the stage on with no preset behind it. */
function loadShaderChoice() {
  try {
    // Prefer this game's own pick; fall back to the old app-wide key so a game
    // that predates the per-game split inherits whatever filter was globally on.
    const perGame = localStorage.getItem(shaderKey());
    const saved = perGame != null ? perGame : localStorage.getItem(SHADER_KEY_LEGACY);
    if (saved === SHADER_OFF || (saved && shaderLabel(saved))) return saved;
  } catch { /* storage unavailable — fall through to the default */ }
  return SHADER_OFF;
}

/** Push `key` into the running core. Returns false when the core refused it:
 *  `shader_enable` is a core export and cwrap resolves it lazily, so a build
 *  without the shader stage throws on the first call, not at startup. */
function applyShader(key) {
  const e = em();
  if (!e || !e.gameManager || typeof e.enableShader !== 'function') return false;
  try { e.enableShader(key); return true; }
  catch (err) { console.warn('MARIN: шейдер не применился', err); return false; }
}

/** The filter row lives inside the picture panel, and is hidden until one of the
 *  pickers below has something to put in it — an EmulatorJS core without a
 *  shader stage has nothing to filter and gets no row at all. */
function showShaderRow(on) {
  const row = document.getElementById('picShaderRow');
  if (row) row.hidden = !on;
  // Outside PS1 the filter is the only thing in the panel, so a core that turns
  // out not to support one leaves nothing to open — take the button (and the
  // window, if the refusal happened while it was open) with it.
  if (on || (game && game.sys === 'psx')) return;
  const btn = document.getElementById('picBtn');
  if (btn) btn.hidden = true;
  const overlay = document.getElementById('picOverlay');
  if (overlay && !overlay.hidden) {
    overlay.hidden = true;
    marinMenuPause(false, '', 'picture');
  }
}

// ---------- the filter picker -----------------------------------------------
//
// A plain dropdown, and the two things that keep it from being the blind pick it
// used to be are elsewhere: the plate around it doesn't dim or cover the game
// (styles.css), and every change repaints the frozen frame under it
// (repaintPicture). What is left here is not blurring the select afterwards —
// with focus on it the arrow keys step through the filters one by one, and the
// picture answers each step. On a pad, A does the same (padnav.activate).
//
// No toast per change: with the picture itself answering, a toast would only
// cover the thing being judged.
//
// `shaderApply` is installed by whichever picker is live (EmulatorJS' own shader
// stage, or MARIN's WebGL blit on PS1) and answers with the key that ENDED UP
// applied: the same key on success, SHADER_OFF when the renderer fell back, and
// null when the row is being taken away entirely.
let shaderApply = null;
let shaderValue = SHADER_OFF;
let shaderWired = false;

const shaderSelectEl = () => document.getElementById('shaderSelect');

/** Fill the dropdown with the keys this instance can really run, «Без фильтра»
 *  first. Returns how many entries there are, so a picker with nothing to offer
 *  can bow out instead of showing a list of one. */
function fillShaderSelect(usable) {
  const sel = shaderSelectEl();
  if (!sel) return 0;
  sel.innerHTML = '';
  sel.appendChild(new Option('Без фильтра', SHADER_OFF));
  let n = 1;
  for (const [group, rows] of SHADER_GROUPS) {
    const avail = rows.filter(([key]) => usable(key));
    if (!avail.length) continue;
    const g = document.createElement('optgroup');
    g.label = group;
    for (const [key, label] of avail) { g.appendChild(new Option(label, key)); n++; }
    sel.appendChild(g);
  }
  wireShaderSelect();
  return n;
}

/** Which filter the picture on screen belongs to. Visual only — the change
 *  itself goes through pickShader, so this stays honest when an apply failed. */
function markShader(key) {
  const sel = shaderSelectEl();
  if (!sel) return;
  sel.value = key;
  // The closed select still truncates the longest names, so hovering is how the
  // full name of what's currently on gets read.
  sel.title = 'Сглаживание картинки: ' + (shaderLabel(key) || 'без фильтра');
}

function wireShaderSelect() {
  const sel = shaderSelectEl();
  if (!sel || shaderWired) return;
  shaderWired = true;
  // Deliberately NOT blurred afterwards, unlike the toolbar select this grew
  // out of: that one had to hand focus back or it would have eaten the arrow
  // keys mid-play. Here the game is frozen and the hotkeys are muted while the
  // plate is open (hotkeys.js counts a focused select as paused), so the arrows
  // are free to be what they should be — a walk through the filters, one
  // repaint per step.
  sel.onchange = () => pickShader(sel.value);
}

/**
 * Apply `key`, remember it, and show it — in that order, because each step
 * depends on the one before having been accepted by the renderer.
 *
 * The applier lives in picture-preview.js and is created once, so that a pick
 * which arrives while another one is still being applied cannot race it: the
 * newest pick is the one that ends up applied AND painted. It used to be the
 * other way round — the loser won the renderer, the menu said one filter, the
 * screen showed another, and neither appeared until the game was left and
 * came back.
 */
const applyShaderPick = createShaderApplier(
  (key) => shaderApply(key),
  async (eff) => {
    shaderValue = eff;
    markShader(eff);
    try { localStorage.setItem(shaderKey(), eff); }
    catch { /* not fatal — the filter still applies to this session */ }
    await repaintPicture();
  },
);

async function pickShader(key) {
  if (!shaderApply || key == null || key === shaderValue) return;
  await applyShaderPick(key);
}

/**
 * Show the change on the frame that is ALREADY on the screen.
 *
 * Both renderers only paint on a NEW frame, and the picture panel has the core
 * paused — so without this a filter change is stored, applied, and invisible
 * until the panel closes. That is precisely the blind pick this panel exists to
 * end.
 *
 * The native path costs nothing: the frame pump skips the draw while the frame
 * revision hasn't moved (startPsxFrameLoop), so asking it to redraw makes the
 * next rAF draw the same pixels through the new shader — the game does not
 * advance by a single frame. EmulatorJS has no such seam: its shader lives
 * inside the core's own video chain, so the core has to RUN to present it, and
 * the honest cheap answer is to let it run for a few frames.
 *
 * Either way the call now RESOLVES only once the new picture is on the glass.
 * A filter that was applied but never painted is indistinguishable from a
 * filter that does not work — and the player cannot tell them apart either:
 * they just see that they have to leave the game and come back to find out.
 */
async function repaintPicture() {
  if (psxFrameStarted) {
    const before = psxDrawCount;
    psxForceRedraw = true;
    // Draw it here and now: the pump will redraw the same frame on its next
    // turn too, but that turn comes on the page's animation frames — and those
    // stop while the native dropdown of the filter row holds the focus. Waiting
    // for them is what made a filter change visible only after the player
    // clicked the game back.
    if (psxRedrawNow) psxRedrawNow();
    await waitUntil(() => psxDrawCount > before, 600);
    return;
  }
  return ejsStepFrames();
}

// ---- previewing on EmulatorJS without moving the game ----------------------
//
// Letting the core run to present a filter has a price the panel must not
// charge the player: every pick nudges the game forward, so after a walk down
// the list Contra has run half a second on its own — and each filter is judged
// on a DIFFERENT frame, which is exactly the comparison this panel exists to
// make possible.
//
// So the moment the panel opens is saved, and every preview replays from it:
// load the state, run the same handful of frames, present. Same input (none),
// same frames, same picture — only the filter differs. Closing the panel loads
// it one last time, so the game is where it was left, frozen mid-jump.
//
// A core that refuses a state round-trip loses this and nothing else: the
// previews still work, they just creep forward the way they did before.
let picBaseState = null;   // the moment the panel was opened at
let picStateOk = true;     // cleared the first time the core refuses
let picStepped = false;    // has any preview run frames since it was taken?

/** Is a preview allowed to touch the core at all? Not in a lockstep session:
 *  there the loop belongs to both peers, and a local rewind is a desync. */
function picPreviewable() {
  return picStateOk && !window.__marinNet && !window.__marinNativeNet;
}

/**
 * Take the moment to replay from.
 *
 * On the native path this is LAZY — see picPreviewNative. A filter there costs
 * no frames, so opening the panel to try one must not pay for a state; only a
 * console setting needs the core to run, and it takes the moment itself.
 */
async function picBaseCapture(force) {
  picBaseState = null;
  picStepped = false;
  if (!picPreviewable()) return;
  if (window.__marinNativeCore) {
    if (!force) return;
    try {
      const st = u8FromBuffer(await invoke('psx_get_state'));
      picBaseState = st && st.length ? st : null;
    } catch (err) {
      // A core that won't hand back a state loses the rewind and nothing else:
      // previews still show the change, they just creep the game forward a few
      // frames each.
      console.warn('MARIN: картинка — состояние не снялось', err);
      picStateOk = false;
    }
    return;
  }
  if (psxFrameStarted) return;
  const e = em();
  if (!e || !e.gameManager) return;
  try {
    const st = e.gameManager.getState();
    picBaseState = st && st.length ? st : null;
  } catch (err) {
    console.warn('MARIN: картинка — состояние не снялось', err);
    picStateOk = false;
  }
}

/** Put the core back on that moment. False when there is nothing to go back to
 *  (no state taken, or the core just refused one). */
async function picBaseRestore() {
  if (!picBaseState) return false;
  if (window.__marinNativeCore) {
    try { await invoke('psx_load_state', picBaseState); return true; }
    catch (err) {
      console.warn('MARIN: картинка — состояние не вернулось', err);
      picStateOk = false;
      picBaseState = null;
      return false;
    }
  }
  const e = em();
  if (!e || !e.gameManager) return false;
  try { e.gameManager.loadState(picBaseState); return true; }
  catch (err) {
    console.warn('MARIN: картинка — состояние не вернулось', err);
    picStateOk = false;
    picBaseState = null;
    return false;
  }
}

/**
 * Show a CONSOLE setting on the native path.
 *
 * A filter change only needs the frame already on screen drawn again
 * (repaintPicture); a console setting needs the core to MAKE a frame with it —
 * the signal filter and the palette are applied while the core renders, and the
 * panel has it frozen. So the brake comes off for a handful of frames and goes
 * back on, replaying from the same moment every time, which is what the
 * EmulatorJS path already does for its filters.
 *
 * The moment is taken on the first preview rather than when the panel opens: a
 * PS1 state is megabytes, and nobody who came here to change a filter should pay
 * for one.
 */
async function picPreviewNative(frames = 2) {
  if (!window.__marinNativeCore) return;
  // Lockstep is the one session where this must not happen at all: the loop
  // belongs to both peers and a local rewind — or a local unpause — is a desync.
  if (window.__marinNet || window.__marinNativeNet) return;
  await picNativePreview(frames);
}

/**
 * One lap of the native preview at a time, and the newest request wins.
 *
 * A preview that arrived while another one was still running used to be
 * dropped on the floor: the setting landed, the picture never showed it, and
 * the player had to leave the game and come back to find out what they had
 * picked. The runner remembers it instead — it is simply run next.
 */
const picNativePreview = createPreviewRunner(async (frames) => {
  try {
    // The rewind is the nicety, the frames are the point. A core that won't
    // round-trip a state still gets to show the change; it just creeps forward
    // a few frames per pick.
    if (picStateOk) {
      if (!picBaseState) await picBaseCapture(true);
      else await picBaseRestore();
    }
    picStepped = true;
    const before = psxDrawCount;
    await invoke('psx_pause', { paused: false });
    // The brake comes off until the core has actually PRESENTED frames with the
    // new setting. Counting rAFs instead would be a guess — and a guess that
    // loses on a busy machine is a setting that is applied but never shown.
    await waitUntil(() => psxDrawCount >= before + frames, 900);
  } catch (err) {
    console.warn('MARIN: картинка — предпросмотр не вышел', err);
  } finally {
    // Freeze again only if a panel is still open: it may have closed while the
    // frames were running, and marinMenuPause has then already had its say.
    if (openMenus.size) {
      try { await invoke('psx_pause', { paused: true }); } catch { /* gone */ }
    }
  }
});

let stepTarget = 0;
let stepping = false;
/** Let the EmulatorJS core run `frames` frames and freeze it again — that is
 *  what a repaint costs on this path, since its shader lives inside the core's
 *  own video chain. Overlapping calls (arrowing down the list faster than a step
 *  finishes) extend the running step rather than fighting over the main loop. */
async function ejsStepFrames(frames = 3) {
  // Netplay drives the loop cooperatively for both peers, so that loop is not
  // ours to start: there the change simply shows when the panel closes.
  if (window.__marinNet) return;
  const e = em();
  if (!e || !e.gameManager) return;
  stepTarget = Math.max(stepTarget, ejsFrameCount + frames);
  if (stepping) return;
  // Rewind first, so every filter is presented on the very same frame. Only on
  // a fresh step: a step already in flight is mid-replay from that same moment.
  await picBaseRestore();
  // A state load can take the filter down with it — the core rebuilds its
  // video chain on a load — so the filter is put back BEFORE the frames that
  // are supposed to show it. Otherwise the preview shows the old picture and
  // looks like a broken one.
  if (shaderValue !== SHADER_OFF && shaderApply) {
    try { await shaderApply(shaderValue); } catch { /* the row reports it */ }
  }
  picStepped = true;
  stepping = true;
  try { e.gameManager.toggleMainLoop(1); } catch { stepping = false; return; }
  // Wait for the core to have RENDERED the frames, not for the clock to pass:
  // three rAFs are three frames only on a machine that keeps up, and a filter
  // applied to a frame nobody rendered is a filter that does not show.
  await waitUntil(() => ejsFrameCount >= stepTarget, 900);
  stepTarget = 0;
  stepping = false;
  // Freeze again only if a menu is still open: the panel may have closed while
  // we were stepping, and marinMenuPause has already resumed the core for good.
  if (openMenus.size) { try { e.gameManager.toggleMainLoop(0); } catch { /* gone */ } }
}

/** Fill the dropdown in the picture plate, apply the remembered pick and keep
 *  the two in step. Called from onStart, i.e. once the core is running —
 *  enableShader needs gameManager and the /shader directory initShaders() made. */
function initShaderPicker() {
  if (!shaderSelectEl()) return;
  const e = em();
  // The native path installs a shim EJS_emulator with no enableShader — there is
  // nothing here to filter (it gets initPsxShaderPicker instead).
  if (!e || typeof e.enableShader !== 'function') return;

  // List only what the running instance really has: the built-ins are always
  // there, but shaders.js drops any of its own that failed to load, and an
  // entry with no preset behind it would quietly turn the picture off instead.
  const available = (e.config && e.config.shaders) || {};
  fillShaderSelect((key) => key in available);

  shaderApply = async (key) => {
    if (applyShader(key)) return key;
    // A core that can't honour a filter at all: drop the row rather than leave
    // a menu whose every entry does nothing. (Same reasoning as the gear menu.)
    showShaderRow(false);
    toast('Это ядро не поддерживает фильтры изображения');
    return null;
  };

  // A remembered pick this instance can't offer (its file went missing) falls
  // back to off, rather than leaving the select on an entry that isn't there.
  // A chain saved by the native renderer comes back as its single-pass form:
  // same filter, the only version this stage can run.
  const stored = loadShaderChoice();
  const saved = CHAIN_BASE[stored] || stored;
  const choice = (saved === SHADER_OFF || saved in available) ? saved : SHADER_OFF;
  shaderValue = choice;
  markShader(choice);
  showShaderRow(true);
  if (choice !== SHADER_OFF && !applyShader(choice)) {
    shaderValue = SHADER_OFF;
    markShader(SHADER_OFF);
    showShaderRow(false);
    toast('Это ядро не поддерживает фильтры изображения');
  }
}

/**
 * The same picker for the native PS1 path.
 *
 * PS1 has no core-side shader stage to call into, so the filter runs in MARIN's
 * own WebGL blit (psx-video.js) against the shader FILES under vendor/shaders —
 * the same collection EmulatorJS uses, unpacked out of its bundle by
 * tools/extract-ejs-shaders.mjs.
 *
 * The list is then narrowed to what this GPU can compile, because the collection
 * isn't uniform: nearly all of it is GLES-friendly, but a shader written for
 * desktop GLSL (xbr-lv2) has no WebGL dialect to build in. Probing keeps that
 * out of the menu instead of letting a player pick a filter that can't run.
 *
 * Everything else is shared with the EmulatorJS picker on purpose — same
 * dropdown, same labels, same per-game `seg.shader.<id>` key — so a game's
 * remembered filter is honoured whichever renderer ends up drawing it.
 */
async function initPsxShaderPicker() {
  if (!shaderSelectEl() || !psxRenderer || !psxRenderer.supportsShaders) return;

  const known = new Set(await nativeShaderKeys());
  const wanted = [];
  for (const [, list] of SHADER_GROUPS) {
    // A superseded key is skipped outright: this renderer offers the chain that
    // replaces it, and both in one menu would be the same filter twice.
    for (const [key] of list) if (known.has(key) && !NATIVE_SUPERSEDED[key]) wanted.push(key);
  }
  const usable = new Set(await psxRenderer.probeShaders(wanted));
  if (!usable.size) return;

  fillShaderSelect((key) => usable.has(key));

  shaderApply = async (key) => {
    if (await psxRenderer.setShader(key === SHADER_OFF ? null : key)) return key;
    // A shader that won't build here would leave the picture unfiltered while
    // the select claims otherwise — say so and answer with what really ran.
    await psxRenderer.setShader(null);
    toast('Этот фильтр не заработал — вернул без фильтра');
    return SHADER_OFF;
  };

  // A single-pass pick made on the EmulatorJS path (or before the chains
  // existed) comes back as the chain that replaced it — same filter, run the way
  // this renderer can run it.
  const saved0 = loadShaderChoice();
  const saved = NATIVE_SUPERSEDED[saved0] || saved0;
  const choice = (saved === SHADER_OFF || usable.has(saved)) ? saved : SHADER_OFF;
  shaderValue = choice;
  markShader(choice);
  showShaderRow(true);
  if (choice !== SHADER_OFF) {
    const eff = await shaderApply(choice);
    if (eff !== choice) { shaderValue = eff; markShader(eff); }
  }
}

// ---------- picture panel ---------------------------------------------------
//
// One button, one plate for everything about how the picture looks: the filter
// that runs over the finished frame (every console) and, on PS1, the settings of
// the core that draws it.
//
// It stays a PLATE and not a window on purpose. What is being chosen here is on
// the screen behind it, so it takes one edge, dims nothing, and leaves the game
// visible — the filter row is one dropdown, and only the PS1 section (a dozen
// core settings) makes it tall.
//
// Called after the pickers above have had their say, so the button only appears
// when there is something behind it. On PS1 that is always true; on the
// EmulatorJS path it depends on the core having a shader stage.
let picPanelReady = false;
function initPicturePanel() {
  if (picPanelReady) return;
  const btn = document.getElementById('picBtn');
  const overlay = document.getElementById('picOverlay');
  if (!btn || !overlay) return;
  const coreSect = document.getElementById('picCoreSect');
  const coreTitle = document.getElementById('picCoreTitle');
  const coreBody = document.getElementById('coreOptBody');
  const shaderRow = document.getElementById('picShaderRow');
  const hint = document.getElementById('picHint');

  // The console section belongs to whoever has BOTH a live core to ask and a
  // curated list of its options (core-options.js). That is the native host —
  // PS1, NES and the Mega Drive; an EmulatorJS session keeps its core's options
  // inside the WASM build where nothing here can reach them, and gets the filter
  // row alone.
  const sysTitle = window.__marinNativeCore && game ? coreOptionsTitle(game.sys) : null;
  if (!sysTitle && (!shaderRow || shaderRow.hidden)) return;
  picPanelReady = true;

  if (coreSect) coreSect.hidden = !sysTitle;
  if (coreTitle && sysTitle) coreTitle.textContent = sysTitle;
  if (hint) {
    // "Настройки Денди" -> "настройки Денди": the same words the section is
    // headed with, so the two lines can't drift apart. Whether they follow the
    // game or the console is core-options.js's call, and this is the only place
    // a player can find it out — so it says which, rather than assuming.
    const lower = sysTitle ? sysTitle[0].toLowerCase() + sysTitle.slice(1) : '';
    if (!sysTitle) hint.textContent = 'Свой у каждой игры.';
    else if (coreOptionsPerGame(game.sys)) {
      hint.textContent = 'Фильтр и ' + lower + ' — свои у каждой игры.';
    } else {
      hint.textContent = 'Фильтр — свой у каждой игры, ' + lower + ' — общие.';
    }
  }

  const close = async () => {
    overlay.hidden = true;
    // Give back whatever the previews ran (see picBaseCapture): the panel
    // promised a frozen game, so it hands one back. Cheats don't survive a
    // state load in every core — same re-assert the restart button does.
    //
    // The unpause goes LAST on purpose: the state load is a queued command on
    // the native path, and letting the core run before it lands would play a
    // few frames of the preview the player just left behind.
    const rewound = picStepped && await picBaseRestore();
    if (rewound) applyCheats();
    picBaseState = null;
    picStepped = false;
    marinMenuPause(false, '', 'picture');
  };

  const open = async () => {
    marinMenuPause(true, 'Настраивает картинку', 'picture');
    overlay.hidden = false;
    // The moment every preview replays from. Taken after the pause, so it is
    // exactly the frame left on screen. On the native path this only resets the
    // bookkeeping — the state itself is taken by the first console-setting
    // preview, if there is one (picPreviewNative).
    await picBaseCapture();
    // Focus the dropdown, so the arrow keys step through the filters (and
    // repaint the picture) from the first keypress rather than after a click.
    if (shaderRow && !shaderRow.hidden) shaderSelectEl()?.focus();
    // Rebuilt on every open: the rows show what the RUNNING core reports, and a
    // value it refused must not linger on screen as if it had been accepted.
    // Nothing to report at all (no IPC) drops the section rather than leaving an
    // empty box under its heading.
    if (sysTitle && coreBody) {
      const ok = await renderCorePicture(game.sys, game.id, coreBody,
        { toast, preview: picPreviewNative });
      if (coreSect) coreSect.hidden = !ok;
    }
  };

  btn.hidden = false;
  btn.onclick = open;
  const closeBtn = document.getElementById('picClose');
  if (closeBtn) closeBtn.onclick = close;

  // The plate leaves the rest of the stage alone, so a click out there means
  // "done" — the same dismissal every other panel has.
  overlay.onclick = (e) => { if (e.target === overlay) close(); };

  const resetBtn = document.getElementById('picReset');
  if (resetBtn) resetBtn.onclick = async () => {
    // The filter goes back through pickShader, so whichever renderer is behind
    // it (EmulatorJS' shader stage or psx-video's blit) is told about it exactly
    // the way a manual pick would be — and the frame on screen is repainted
    // without the filter, so «Сбросить» is as visible as every other change.
    let moved = false;
    if (shaderRow && !shaderRow.hidden && shaderValue !== SHADER_OFF) {
      await pickShader(SHADER_OFF);
      moved = true;
    }
    if (sysTitle && coreBody) {
      await resetCorePicture(game.sys, game.id);
      // Same preview a single row gets: «Сбросить» changes the picture, so the
      // picture has to change on screen rather than at some later close.
      await picPreviewNative();
      // Rebuilt from the emptied store, so the rows drop to the default values
      // on the spot — the ones the core only reads at load time under a chip
      // saying they are waiting for the restart.
      await renderCorePicture(game.sys, game.id, coreBody,
        { toast, preview: picPreviewNative });
      // Deliberately last: this is the message worth leaving on screen. The
      // second half is only true where a row waits for a relaunch (PS1); on a
      // cartridge console every setting has already landed by the time this
      // toast is on screen, and saying otherwise would send the player to
      // restart a game for nothing.
      toast('⚙ Вернул настройки картинки к стандартным'
        + (coreOptionsNeedRestart(game.sys)
          ? ' — отмеченные заработают при следующем запуске игры' : ''));
    } else {
      // A filter change doesn't toast on its own (the picture is the answer),
      // so the one click that changes several things at once still has to say
      // what it did.
      toast(moved ? '🖼 Фильтр выключен' : '🖼 Картинка и так настроена по умолчанию');
    }
  };
}

// ---------- restart confirmation -------------------------------------------
// The top-left restart button is deliberately kept apart from the save/slots
// cluster AND gated by a plain confirm (#restartConfirm) so a stray click never
// throws away progress. Both restart paths — native-PSX psx_reset and
// EmulatorJS gameManager.restart — funnel through confirmRestart(); the dialog
// registers as a menu (key 'restart'), which pauses the game and mutes hotkeys
// while it is open, exactly like the other panels.
let restartAction = null;
let restartWired = false;

function closeRestartConfirm() {
  const ov = document.getElementById('restartConfirm');
  if (ov) ov.hidden = true;
  restartAction = null;
  marinMenuPause(false, '', 'restart');
}

function wireRestartConfirm() {
  if (restartWired) return;
  const ov = document.getElementById('restartConfirm');
  if (!ov) return;
  restartWired = true;
  const ok = document.getElementById('restartOk');
  const cancel = document.getElementById('restartCancel');
  if (ok) ok.onclick = () => {
    const run = restartAction;
    // Resume first: the reset paths expect the running state the button had
    // before this dialog paused it, then run() restarts from there.
    closeRestartConfirm();
    try { run?.(); } catch (err) { console.warn('restart action failed', err); }
  };
  if (cancel) cancel.onclick = closeRestartConfirm;
  // Backdrop click and Escape both cancel — same affordances as the panels.
  ov.addEventListener('click', (e) => { if (e.target === ov) closeRestartConfirm(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !ov.hidden) { e.preventDefault(); closeRestartConfirm(); }
  });
}

/** Open the guard dialog; `action` runs only if the player confirms. */
function confirmRestart(action) {
  const ov = document.getElementById('restartConfirm');
  if (!ov) { action?.(); return; } // dialog missing from DOM: fail open, don't strand the button
  wireRestartConfirm();
  restartAction = action;
  ov.hidden = false;
  marinMenuPause(true, 'начать игру сначала', 'restart');
  // Default focus to the safe choice, so Enter/A cancels rather than resets.
  document.getElementById('restartCancel')?.focus();
}

/**
 * Wire the top toolbar's restart button for an EmulatorJS game — the same
 * `gameManager.restart()` the hidden bottom bar used to call. Cheats are pushed
 * again afterwards: a restart re-initialises the core, and libretro cheats do
 * not survive that.
 */
function setupEjsRestart() {
  const btn = document.getElementById('restartBtn');
  if (!btn) return;
  btn.hidden = false;
  btn.onclick = () => confirmRestart(() => {
    const e = em();
    if (!e || !e.gameManager) { toast('Перезапуск недоступен'); return; }
    try {
      e.gameManager.restart();
      applyCheats();
      // No shader re-apply here, unlike the cheats above: restart() rebuilds the
      // core but leaves RetroArch's video chain (and /shader/shader.glslp with
      // it) in place — verified with crt-lottes on, tools/shader-probe.html.
      toast('🔁 Игра начата сначала');
    } catch (err) { console.warn('restart failed', err); toast('Не удалось перезапустить'); }
  });
}

function onStart() {
  overlay.style.display = 'none';
  if (started) return;
  started = true;
  playStart = Date.now();
  // Each autosave IS a slot in the panel, so both refresh their thumbnail too —
  // otherwise a slot pairs a fresh state with the picture from whenever someone
  // last hit Save, which is a different moment entirely.
  //
  // PS1 gets ONLY the 3-minute autosave. A pcsx_rearmed save state is several MB
  // and getState() blocks the game thread while it serialises them; even off the
  // render path that lands as a stutter every 30 seconds. At 3-minute spacing the
  // same hitch is rare enough not to be felt, and the exit/F5 saves still cover
  // the moments that matter.
  if (game.sys !== 'psx') autosaveTimer = startAutosave(AUTOSAVE_MS, { thumb: true });
  autosaveLongTimer = startAutosave(AUTOSAVE_LONG_MS, { thumb: true, slot: LONG_SLOT });
  requestAnimationFrame(pruneEjsUi);
  setTimeout(pruneEjsUi, 1200);
  setupEjsRestart();
  initShaderPicker();
  // Needs the picker above to have decided whether there is a filter row, since
  // that is all this panel holds outside PS1.
  initPicturePanel();
  applyControls();
  if (game.sys === 'psx') ensurePsxAnalogDefaults();
  applyCheats(); // push saved cheats into the freshly started core
  syncEjsGamepads();
  setTimeout(() => { syncEjsGamepads(); updateGamepads(); }, 800);
  rumble(0.6, 0.4, 180);
  // no-ops while the feature is off; idles until audio appears
  if (!rumbleOff()) startDetector();

  // Start our LAN netplay (host waits for a peer, client joins & connects).
  if (netCfg && !netSync) {
    try {
      // Deterministic lockstep (the older input-relay client).
      netSync = new NetplaySync(em(), netCfg, netGameId);
      window.__marinNet = netSync;
      netSync.connect();
    } catch (err) { console.warn('netplay init failed', err); }
  }
}

// ---------- wire up UI -----------------------------------------------------
document.getElementById('back').onclick = exitToLibrary;
document.getElementById('fsBtn').onclick = toggleFullscreen;
document.getElementById('saveBtn').onclick = async () => {
  const ok = await manualSave();
  toast(ok ? '💾 Сохранено в «Ручное»' : 'Сохранение недоступно');
  if (ok) rumble(0.3, 0.3, 120);
};

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(e.target.tagName);
  if (e.key === 'F11') { e.preventDefault(); toggleFullscreen(); }
  else if (e.key === 'F5' && !typing) { e.preventDefault(); document.getElementById('saveBtn').click(); }
  else if (e.key === 'Escape' && document.fullscreenElement) { /* let fullscreen exit */ }
  else if (e.key === 'Escape' && !typing) { e.preventDefault(); exitToLibrary(); }
  else if (e.key === 'F8' && !typing) { e.preventDefault(); requestNetResync(); }
  else if (e.key === 'F10' && !typing) { e.preventDefault(); dumpGamepadReport(); }
});

/**
 * F10 — gamepad diagnostic. Reports what each pad actually looks like: whether
 * Chromium matched it to the standard layout, how many buttons and axes it has,
 * which player slot it drives, and what is held down right now. That last part
 * makes it a live tester — press a button, hit F10, and see the number it really
 * sends, which is what a pad with no standard mapping has to be bound by.
 * Report goes to the clipboard, like the netplay dump on F9.
 */
async function dumpGamepadReport() {
  const lines = ['=== Диагностика геймпадов MARIN ==='];
  const pads = connectedPads();
  const e = em();
  const sel = (e && Array.isArray(e.gamepadSelection)) ? e.gamepadSelection : [];

  lines.push('', `Подключено геймпадов: ${pads.length}`);
  if (!pads.length) lines.push('  (пусто — нажмите кнопку на геймпаде, Windows показывает его только после этого)');

  for (const p of pads) {
    const slot = sel.indexOf(padKey(p));
    noteHatAxes(p);
    lines.push('', `[${p.index}] ${p.id}`);
    lines.push(`  раскладка: ${p.mapping === 'standard' ? 'стандартная' : 'НЕСТАНДАРТНАЯ — нужна ручная настройка'}`);
    lines.push(`  кнопок: ${p.buttons.length}, осей: ${p.axes.length}`);
    const hatAxes = p.axes.map((_, a) => a).filter((a) => isHatAxis(p, a));
    if (hatAxes.length) {
      lines.push(`  крестовина: ось ${hatAxes.join(', ')} — hat switch (8 направлений одной осью, не кнопки)`);
    }
    lines.push(`  игрок: ${slot >= 0 ? slot + 1 : 'не назначен'}`);
    lines.push(`  вибрация: ${p.vibrationActuator ? 'есть (через браузер)'
      : nativeRumbleOk ? 'есть (напрямую по HID)' : 'нет'}`);
    const held = p.buttons
      .map((b, i) => (b.pressed ? i : -1)).filter((i) => i >= 0);
    // A hat reports a DIRECTION, and its resting value is off the scale a sign
    // test uses — printing "9:+" for an untouched pad was actively misleading.
    const moved = p.axes
      .map((v, a) => {
        if (isHatAxis(p, a)) {
          const k = hatStep(v);
          return k >= 0 ? `${a}: ${hatArrow(k)}` : null;
        }
        return Math.abs(v) > 0.6 ? `${a}:${v > 0 ? '+' : '−'}` : null;
      }).filter(Boolean);
    lines.push(`  сейчас нажато: ${held.length ? 'кнопки ' + held.join(', ') : '—'}`
      + `${moved.length ? '; оси ' + moved.join(', ') : ''}`);
  }

  const odd = pads.filter(isNonStandard);
  if (odd.length) {
    lines.push('', `ВЫВОД: ${odd.length} пад(ов) без стандартной раскладки. Заводские привязки им `
      + 'не подходят — назначьте кнопки в «Управление». Обёртка вроде x360ce для этого не нужна.');
  } else if (pads.length) {
    lines.push('', 'ВЫВОД: у всех падов стандартная раскладка, заводские привязки должны работать.');
  }

  const text = lines.join('\n');
  console.log(text);
  try {
    await navigator.clipboard.writeText(text);
    toast('📋 Диагностика скопирована — вставьте её в чат');
  } catch {
    toast('Диагностика выведена в консоль (F12)');
  }
}

/** Force both peers back into sync (manual drift recovery). No-op when solo. */
function requestNetResync() {
  const n = window.__marinNet;
  if (n && n.requestResync()) toast('🔄 Синхронизация…');
}

// ---------- mouse buttons as game controls ---------------------------------
// The mapper can bind a mouse button (control `.mouse` = event.button) as an
// alternative to a key. EmulatorJS only wires keyChange for the keyboard, so we
// mirror it here for the mouse, routing through the same gameManager.simulateInput
// choke point (which netplay-core.js intercepts — so mouse input syncs like keys).
const ANALOG_IDS = new Set([16, 17, 18, 19, 20, 21, 22, 23]);

/** True while any MARIN overlay or EmulatorJS menu is up (input must not leak). */
function menusOpen() {
  const e = em();
  // Every panel carries .ctl-overlay, so ask for the class rather than listing
  // ids: a named list silently omits each new panel, and the omission is not
  // visible until someone tries to use one. That is exactly what happened to the
  // picture panel — its <select> lives inside #stage, so a click on it bubbled
  // into the mouse-as-gamepad handler, which called preventDefault() and stopped
  // the drop-down from ever opening.
  //
  // The rule holds even for a panel that does NOT pause the core (rumbleOverlay
  // keeps the game running so its meter can hear the audio): the game running on
  // behind a panel makes blocking stray clicks matter more, not less.
  if (document.querySelector('.ctl-overlay:not([hidden])')) return true;
  return !!(e && (e.settingsMenuOpen || (typeof e.isPopupOpen === 'function' && e.isPopupOpen())));
}

/** Drive any control bound to this mouse button. Returns true if one matched. */
function mouseInput(button, down) {
  const e = em();
  if (!started || !e || !e.gameManager || !e.controls) return false;
  // Block new presses while a menu/overlay is up, but always let a release
  // through — a button held when a menu opened must not stay stuck in the core.
  if (down && menusOpen()) return false;
  let hit = false;
  for (let p = 0; p < 4; p++) {
    const pc = e.controls[p];
    if (!pc) continue;
    for (const id in pc) {
      if (pc[id] && pc[id].mouse === button) {
        e.gameManager.simulateInput(p, +id, down ? (ANALOG_IDS.has(+id) ? 32767 : 1) : 0);
        hit = true;
      }
    }
  }
  return hit;
}

stage.addEventListener('mousedown', (e) => { if (mouseInput(e.button, true)) e.preventDefault(); });
window.addEventListener('mouseup', (e) => { mouseInput(e.button, false); });
// Kill EmulatorJS's own right-click context menu (Screenshot / Record / Quick
// save-load popup). Capture phase so we run BEFORE EmulatorJS's listener on the
// canvas and stop the event from ever reaching it; that also frees the right
// mouse button to be bound as a game control. Its `rightClick` config flag can't
// do this — buildButtonOptions drops unknown keys. Text fields keep their native
// menu so paste-a-cheat-code still works.
window.addEventListener('contextmenu', (e) => {
  if (/^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

// Poll gamepads periodically: Chromium only exposes a pad after a button press
// on it, so a controller plugged in mid-game can appear with no event at all.
setInterval(() => { syncEjsGamepads(); updateGamepads(); }, 1500);

// ---- save / load shortcuts ------------------------------------------------
// Two user-configurable bindings drive the manual slot without opening a menu.
// Both are edited in the slots panel (saves.js) with the same key/pad + gesture
// editor the cheat panel uses, and both are watched by the shared engine
// (hotkeys.js) — which is also what makes the factory setting work: tap LT+RT to
// save, hold LT+RT to load, one combo, two gestures, resolved by the engine
// deferring the tap until it knows the press wasn't a hold.
let comboBusy = false; // a save/load is in flight (don't overlap)

async function fireComboSave() {
  if (comboBusy) return;
  comboBusy = true;
  try {
    const ok = await manualSave();
    toast(ok ? '💾 Сохранено в «Ручное»' : 'Сохранение недоступно');
    if (ok) rumble(0.4, 0.4, 160);
  } finally { comboBusy = false; }
}

async function fireComboLoad() {
  if (comboBusy) return;
  comboBusy = true;
  try {
    const ok = await manualLoad();
    toast(ok ? '📂 Загружено из «Ручное»' : 'Нет сохранения для загрузки');
    if (ok) rumble(0.5, 0.4, 220);
  } finally { comboBusy = false; }
}

const saveHotkeys = new HotkeyEngine({
  // Muted before the game starts, on the way out, and while any menu is up — the
  // binding capture in saves.js reads the same pad, and saving or loading a
  // paused state would be pointless.
  isPaused: () => !started || exiting || openMenus.size > 0
    || !getSaveHotkeysEnabled(),
  onFire: (id) => (id === 'load' ? fireComboLoad() : fireComboSave()),
});
function refreshSaveHotkeys() {
  const hk = getSaveHotkeys();
  saveHotkeys.setBindings(
    ['save', 'load'].map((a) => (hk[a] ? { ...hk[a], id: a } : null)).filter(Boolean),
  );
}
window.__marinSaveComboChanged = refreshSaveHotkeys;
refreshSaveHotkeys();
saveHotkeys.start();

// ---- leaving a game from the pad -------------------------------------------
// This is the ONLY thing the pad drives outside the game itself. There is no
// interface navigation here: while a game runs every button belongs to it, and
// the settings panels are mouse-and-keyboard work — in the mapper especially, a
// pad cursor would fight the panel, whose whole job is to RECORD presses.
//
// A hold, not a press: Start is a live game button (pause on most consoles), so
// a tap has to keep reaching the game untouched. Holding it for most of a second
// is not something a game asks for, which makes it free to mean "выйти".
const EXIT_HOLD_KEY = 'seg.padnav.exit';
const DEFAULT_EXIT_HOLD = { gp: [9], mode: 'hold', ms: 900 }; // Start
function getExitHold() {
  try {
    const v = JSON.parse(localStorage.getItem(EXIT_HOLD_KEY));
    if (v && (v.kb || Array.isArray(v.gp))) return v;
  } catch { /* fall through */ }
  return { ...DEFAULT_EXIT_HOLD };
}
const exitHotkey = new HotkeyEngine({
  // Not while a menu is open — the mouse is already in hand there, and a panel
  // that reads the pad for a binding must not have Start yanked out from under it.
  isPaused: () => !started || exiting || openMenus.size > 0,
  onFire: () => exitToLibrary(),
});
exitHotkey.setBindings([{ ...getExitHold(), id: 'exit' }]);
exitHotkey.start();
document.getElementById('gpIndicator')?.setAttribute(
  'title', 'Состояние геймпада. Зажмите Start, чтобы выйти в библиотеку',
);

// Keep the netplay in-game UI (sync button + peer-menu overlay) in step with the
// live session. The on-screen debug line (net status/frame counters) was removed
// now that sync is confirmed; statusLine() stays on NetplaySync for logging.
setInterval(updateNetUI, 200);

// ---- netplay in-game UI: peer "menu open" overlay + manual resync button ----
const netPauseEl = document.getElementById('netPause');
const netPauseTitle = document.getElementById('netPauseTitle');
const syncBtn = document.getElementById('syncBtn');
if (syncBtn) syncBtn.onclick = requestNetResync;

const netDiagEl = document.getElementById('netDiag');

function updateNetUI() {
  const n = window.__marinNet;
  if (netDiagEl) {
    if (n && typeof n.statusLine === 'function') {
      netDiagEl.textContent = n.statusLine();
      netDiagEl.hidden = false;
    } else {
      netDiagEl.hidden = true;
    }
  }
  // Manual-resync button only makes sense while a session is live.
  if (syncBtn) syncBtn.hidden = !(n && n.active);
  // Framed overlay while the other player has a menu open (game is paused).
  if (netPauseEl) {
    if (n && n.peerMenu) {
      netPauseTitle.textContent = n.peerMenuLabel ? 'Соперник ' + n.peerMenuLabel : 'Соперник открыл меню';
      netPauseEl.hidden = false;
    } else {
      netPauseEl.hidden = true;
    }
  }
}

boot();
