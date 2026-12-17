// MARIN save slots. The Rust blob store is generic (write_blob/read_blob keyed
// by kind + id), so slots are just distinct ids:
//   slot 0    -> id '<gameId>'      = the "Авто" slot, SHARED with the 30s autosave
//   slot 'a3' -> id '<gameId>-a3'   = the "Авто 3 мин" slot (player.js LONG_SLOT)
//   slot N    -> id '<gameId>-sN'   = manual slot N (1..SLOT_COUNT)
// Per-slot timestamps live in localStorage (seg.saves.<gameId>); slot existence
// is read straight from the store via has_blob so the panel never lies.

import {
  GpComboCapture, MODIFIER_CODES, bindingBlock, gpLabel, navigatorPads, wireBindingBlocks,
} from './hotkeys.js';
import {
  exportGameSaves, importSaves, isTransferOpen, memoryCardMenu, supportsMemoryCards,
} from './saves-transfer.js';

const SLOT_COUNT = 6;
// The dedicated manual slot: written ONLY by the 💾 button / F5 / the gamepad
// save combo, never by autosave or the exit save — so a deliberate checkpoint
// here can't be clobbered by "continue where you left off". Its blob id
// (`<gameId>-m`) is what player.js's autoSlotId('m') produces too.
const MANUAL_SLOT = 'm';
// Slot keys in panel order: the two autosaves, then the manual slot, then the
// numbered manual slots.
const SLOTS = [0, 'a3', MANUAL_SLOT, ...Array.from({ length: SLOT_COUNT }, (_, i) => i + 1)];

// --- Save / load hotkeys ---------------------------------------------------
// Two shortcuts that drive the manual slot without opening any menu, configured
// exactly like a cheat's hotkeys (see hotkeys.js): each one takes a keyboard key
// and/or a gamepad button combo, plus a gesture — нажать / зажать / несколько
// раз. Stored globally, so the shortcut is the same in every game.
//
// The factory setting is the pair MARIN used to hard-code: LT+RT tapped saves,
// LT+RT held loads. That still works because the engine resolves tap-vs-hold on
// a shared input by deferring the tap to release.
const HK_KEY = 'seg.savehotkeys';
const LEGACY_COMBO_KEY = 'seg.savecombo'; // pre-hotkeys: a bare array of buttons
export const DEFAULT_SAVE_HOTKEYS = {
  save: { kb: null, gp: [6, 7], mode: 'tap' },
  load: { kb: null, gp: [6, 7], mode: 'hold', ms: 700 },
};
const HK_ACTIONS = ['save', 'load'];
const cloneDefaults = () => JSON.parse(JSON.stringify(DEFAULT_SAVE_HOTKEYS));

export function getSaveHotkeys() {
  try {
    const v = JSON.parse(localStorage.getItem(HK_KEY));
    if (v && typeof v === 'object') {
      return { save: v.save || null, load: v.load || null };
    }
  } catch { /* fall through */ }
  // Carry over the old fixed combo: whatever buttons were bound keep their
  // meaning (tap = save, hold = load), now as editable bindings.
  try {
    const legacy = JSON.parse(localStorage.getItem(LEGACY_COMBO_KEY));
    if (Array.isArray(legacy) && legacy.length && legacy.every((n) => Number.isInteger(n) && n >= 0)) {
      return {
        save: { kb: null, gp: legacy, mode: 'tap' },
        load: { kb: null, gp: legacy, mode: 'hold', ms: 700 },
      };
    }
  } catch { /* fall through */ }
  return cloneDefaults();
}
function setSaveHotkeys(hk) {
  try { localStorage.setItem(HK_KEY, JSON.stringify(hk)); } catch { /* ignore */ }
  // Let player.js rebuild its engine now instead of on its next read.
  if (typeof window.__marinSaveComboChanged === 'function') window.__marinSaveComboChanged();
}

// Master on/off for the whole shortcut feature, independent of what is bound.
// Default on; only an explicit 'off' disables it, so a missing or garbled value
// never silently kills the shortcuts. The key name predates the rename and is
// left alone — it is a flag, and renaming it would reset everyone's choice.
const SAVE_COMBO_ON_KEY = 'seg.savecombo.on';
export function getSaveHotkeysEnabled() {
  return localStorage.getItem(SAVE_COMBO_ON_KEY) !== 'off';
}
function setSaveHotkeysEnabled(on) {
  try { localStorage.setItem(SAVE_COMBO_ON_KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
  if (typeof window.__marinSaveComboChanged === 'function') window.__marinSaveComboChanged();
}

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;
const em = () => window.EJS_emulator;

let overlay, listEl, gameId, ui = {};
// The panel has two views inside one modal, like the cheat panel: the slot list,
// and the shortcut editor behind the ⚙ button.
let mainEl, hkViewEl;
// Save/load hotkey config UI.
let hkBodyEl, hkHintEl, hkResetBtn, hkOpenBtn, hkBackBtn, hkCloseBtn, hkChipEl;
// The on/off flag has two checkboxes — one on the chip in the slot list, one
// inside the editor — kept in step by renderHkEnabled().
let hkToggleEls = [];
let hkListen = null;   // { action, kind:'kb'|'gp' } while capturing an input
let hkCapturing = '';  // live "LT + RT…" readout during a pad capture
const hkGpCapture = new GpComboCapture();
let thumbUrls = []; // object URLs created for the current render (revoked on re-render)
// Frame grabbed when the panel opened, just before it paused the game. The core is
// frozen for as long as the panel is up, so this single frame is the moment every
// slot saved from here contains — see open().
let pendingThumb = null;

const META_KEY = () => 'seg.saves.' + gameId;
function loadMeta() { try { return JSON.parse(localStorage.getItem(META_KEY())) || {}; } catch { return {}; } }
function saveMeta(m) { try { localStorage.setItem(META_KEY(), JSON.stringify(m)); } catch { /* ignore */ } }

// ---- which engine wrote a slot --------------------------------------------
// A save state is a dump of one core's internals, and the WASM fceumm and the
// native fceumm.dll are different builds that lay them out differently. Feeding
// one to the other is not a load that fails cleanly — retro_unserialize can walk
// off the end of a buffer it was handed under false pretences — so the mismatch
// has to be caught HERE, before the bytes reach a core.
//
// Slots written before this tag existed carry none, and what that silence means
// depends on the console: PS1 has only ever run natively, while NES and Mega
// Drive have only ever run on EmulatorJS. So an untagged slot is read as
// whichever engine was the only possibility for that system at the time.
export const ENGINE_NATIVE = 'native';
export const ENGINE_EJS = 'ejs';

const currentEngine = () => (nativeState() ? ENGINE_NATIVE : ENGINE_EJS);
const engineOfSlot = (meta, n) =>
  (meta[n] && meta[n].engine) || (ui.sys === 'psx' ? ENGINE_NATIVE : ENGINE_EJS);

const saveId = (n) => {
  if (n === 0) return gameId;
  if (n === 'a3') return gameId + '-a3';
  if (n === MANUAL_SLOT) return gameId + '-m'; // must match player.js autoSlotId('m')
  return gameId + '-s' + n;
};
const thumbId = (n) => saveId(n);
// Slot 0 is written every 30s on most systems, but on PS1 that timer is off
// (player.js onStart) and only the 💾 button and the exit save reach it — so name
// it after what actually fills it, or the panel promises a save that never comes.
const slotName = (n) => {
  // Slot 0 is the 30s autosave on solo EJS games, but PS1 and native netplay
  // (NES/Sega) only fill it on exit — name it for what actually writes it.
  if (n === 0) return (ui.sys === 'psx' || window.__marinNativeNet) ? 'Авто · при выходе' : 'Авто · 30 сек';
  if (n === 'a3') return 'Авто · 3 мин';
  if (n === MANUAL_SLOT) return 'Ручное · 💾 / геймпад';
  return 'Слот ' + n;
};
/** Short badge for an empty slot's placeholder tile. */
const slotBadge = (n) => (n === 0 ? 'АВТО' : n === 'a3' ? '3 МИН' : n === MANUAL_SLOT ? '💾' : n);

// Same raw-body IPC as player.js: the Uint8Array rides as the request payload so
// the save state is never Array.from()+JSON.stringify'd on the game thread.
function writeBlob(kind, id, bytes) { return invoke('write_blob', bytes, { headers: { kind, id } }); }
function readBlob(kind, id) { return invoke('read_blob', { kind, id }); }
function hasBlob(kind, id) { return invoke('has_blob', { kind, id }); }
function delBlob(kind, id) { return invoke('delete_blob', { kind, id }); }

function u8(buf) { return buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf || []); }

// PSX — and NES/Sega netplay — go through MARIN's native libretro loader
// (src-tauri/src/psx/) instead of EmulatorJS: the retro_serialize /
// retro_unserialize calls happen in Rust on the game thread. player.js sets
// `window.__marinNativeCore` for any game on that path (PS1 or a native netplay
// session), so state get/load routes to the psx_* IPC. The result comes back as
// a raw-body Response (ArrayBuffer in JS), same trick MARIN uses for read_blob.
const nativeState = () => window.__marinNativeCore === true || ui.sys === 'psx';
async function grabState() {
  if (nativeState()) return u8(await invoke('psx_get_state'));
  const e = em();
  return e && e.gameManager ? e.gameManager.getState() : null;
}
async function pushState(bytes) {
  // In a live native netplay session, a lone unserialize would desync the peers.
  // Route through the host-authoritative barrier instead (Rust keeps both cores
  // in step); see player.js __marinNativeNet.
  if (window.__marinNativeNet) { await invoke('native_net_load', bytes); return; }
  if (nativeState()) { await invoke('psx_load_state', bytes); return; }
  em().gameManager.loadState(bytes);
}

function timeText(ts) {
  if (!ts) return 'пусто';
  const d = new Date(ts);
  return d.toLocaleDateString('ru-RU') + ' ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

// ---- actions --------------------------------------------------------------
async function saveSlot(n) {
  if (!invoke) { ui.toast && ui.toast('Сохранение недоступно'); return; }
  if (!nativeState()) {
    const e = em();
    if (!e || !e.gameManager) { ui.toast && ui.toast('Сохранение недоступно'); return; }
  }
  try {
    const state = await grabState();
    if (!state || !state.length) { ui.toast && ui.toast('Не удалось получить состояние'); return; }
    await writeBlob('save', saveId(n), state);
    // Reuse the frame from open(): the game has been frozen since then, so it shows
    // exactly the state we just wrote. Capturing here is impossible — screenshot()
    // needs the main loop, which the menu pause stopped (see __marinCaptureFrame).
    // No frame -> clear any old one rather than leave a picture of another moment.
    try {
      if (pendingThumb && pendingThumb.length) await writeBlob('thumb', thumbId(n), pendingThumb);
      else await delBlob('thumb', thumbId(n));
    } catch { /* thumbnail optional */ }
    const m = loadMeta(); m[n] = { time: Date.now(), engine: currentEngine() }; saveMeta(m);
    ui.toast && ui.toast('💾 ' + slotName(n) + ' — сохранено');
    ui.rumble && ui.rumble(0.3, 0.3, 120);
    await render();
  } catch (err) { console.warn('saveSlot failed', err); ui.toast && ui.toast('Ошибка сохранения'); }
}

async function loadSlot(n) {
  if (!invoke) return;
  if (!nativeState()) {
    const e = em();
    if (!e || !e.gameManager) return;
  }
  // WASM/EmulatorJS netplay (window.__marinNet) has no synchronized load — a lone
  // loadState there desyncs the peers, so it stays blocked. Native netplay
  // (window.__marinNativeNet) DOES: the load rides a host-authoritative barrier
  // that keeps both cores in step. Only the host may drive it — the client owns
  // no authoritative checkpoint, and Rust would refuse anyway.
  if (window.__marinNet) { ui.toast && ui.toast('Недоступно в сетевой игре'); return; }
  const net = window.__marinNativeNet;
  if (net && !net.host) { ui.toast && ui.toast('В сетевой игре загружает только хост (игрок 1)'); return; }
  // Written by the other engine — see engineOfSlot. Refuse rather than hand a
  // core someone else's state, and say which switch puts it back in reach.
  const slotEngine = engineOfSlot(loadMeta(), n);
  if (slotEngine !== currentEngine()) {
    ui.toast && ui.toast(slotEngine === ENGINE_EJS
      ? '📂 Это сохранение сделано на старом движке — выключи «Нативный движок» в настройках, чтобы его открыть'
      : '📂 Это сохранение сделано на нативном движке — включи его в настройках, чтобы открыть');
    return;
  }
  try {
    const bytes = u8(await readBlob('save', saveId(n)));
    if (!bytes.length) { ui.toast && ui.toast('Слот пуст'); return; }
    await pushState(bytes);
    // Some cores clear cheats on a state load — re-assert ours if the panel exists.
    if (typeof window.__marinApplyCheats === 'function') window.__marinApplyCheats();
    ui.toast && ui.toast(net ? '📂 Загружено у обоих игроков — ' + slotName(n) : '📂 Загружено — ' + slotName(n));
    ui.rumble && ui.rumble(0.4, 0.3, 140);
    close();
  } catch (err) { console.warn('loadSlot failed', err); ui.toast && ui.toast('Ошибка загрузки'); }
}

async function deleteSlot(n) {
  if (!invoke) return;
  try {
    await delBlob('save', saveId(n));
    await delBlob('thumb', thumbId(n));
    const m = loadMeta(); delete m[n]; saveMeta(m);
    ui.toast && ui.toast('🗑 ' + slotName(n) + ' — очищено');
    await render();
  } catch (err) { console.warn('deleteSlot failed', err); }
}

// ---- rendering ------------------------------------------------------------
function revokeThumbs() { for (const u of thumbUrls) { try { URL.revokeObjectURL(u); } catch { /* ignore */ } } thumbUrls = []; }

async function render() {
  if (!listEl) return;
  const meta = loadMeta();
  // Probe every slot in parallel: does it have a state, and a thumbnail?
  const slots = await Promise.all(
    SLOTS.map(async (n) => {
      let exists = false, thumb = null;
      try { exists = await hasBlob('save', saveId(n)); } catch { /* ignore */ }
      if (exists) {
        try {
          const t = u8(await readBlob('thumb', thumbId(n)));
          if (t.length) thumb = URL.createObjectURL(new Blob([t], { type: 'image/png' }));
        } catch { /* no thumb */ }
      }
      // A slot the other engine wrote is present and dated, but not loadable
      // from here — mark it so the tile can say so instead of the player finding
      // out by clicking.
      const foreign = exists && engineOfSlot(meta, n) !== currentEngine();
      return { n, exists, thumb, foreign, time: meta[n] && meta[n].time };
    })
  );

  revokeThumbs();
  listEl.innerHTML = slots.map((s) => {
    if (s.thumb) thumbUrls.push(s.thumb);
    const cover = s.thumb
      ? `<img src="${s.thumb}" alt="">`
      : `<span class="slot-empty">${slotBadge(s.n)}</span>`;
    const dis = s.exists ? '' : 'disabled';
    // Deleting a foreign slot still works — it is the player's save, and the way
    // to reclaim the slot without switching engines back and forth.
    const loadDis = (s.exists && !s.foreign) ? '' : 'disabled';
    const when = s.foreign
      ? (s.time ? timeText(s.time) + ' · другой движок' : 'другой движок')
      : (s.time ? timeText(s.time) : (s.exists ? 'есть сохранение' : 'пусто'));
    return `<div class="slot-row${s.exists ? ' filled' : ''}${s.foreign ? ' foreign' : ''}" data-n="${s.n}">
        <div class="slot-thumb">${cover}</div>
        <div class="slot-info">
          <div class="slot-name">${slotName(s.n)}</div>
          <div class="slot-time">${when}</div>
        </div>
        <div class="slot-actions">
          <button class="btn slot-btn" data-act="save">Сохранить</button>
          <button class="btn slot-btn" data-act="load" ${loadDis}>Загрузить</button>
          <button class="btn slot-btn slot-del" data-act="del" title="Удалить" ${dis}>✕</button>
        </div>
      </div>`;
  }).join('');

  listEl.querySelectorAll('.slot-row').forEach((row) => {
    // Slot keys are numbers except the 3-minute autosave, whose key is 'a3'.
    const raw = row.dataset.n;
    const n = /^\d+$/.test(raw) ? +raw : raw;
    row.querySelector('[data-act="save"]').onclick = () => saveSlot(n);
    const loadBtn = row.querySelector('[data-act="load"]');
    if (!loadBtn.disabled) loadBtn.onclick = () => loadSlot(n);
    const delBtn = row.querySelector('[data-act="del"]');
    if (!delBtn.disabled) delBtn.onclick = () => deleteSlot(n);
  });
}

// ---- save / load hotkey config --------------------------------------------
const HK_TITLE = { save: '💾 Сохранить', load: '📂 Загрузить сохранение' };
const HK_NOTE = {
  save: 'Пишет в слот «Ручное» — автосохранение его не трогает.',
  load: 'Возвращает игру к тому, что лежит в слоте «Ручное».',
};
const HK_HINT = 'Тыкни поле и нажми клавишу (можно с Ctrl/Shift/Alt) или зажми кнопки на геймпаде. Esc — отмена. '
  + 'На одну и ту же комбинацию можно повесить оба действия: короткое нажатие — одно, удержание — другое.';

function renderHotkeys() {
  if (!hkBodyEl) return;
  const hk = getSaveHotkeys();
  hkBodyEl.innerHTML = HK_ACTIONS.map((a) => bindingBlock(a, hk[a], {
    title: HK_TITLE[a], note: HK_NOTE[a], listen: hkListen, capturing: hkCapturing,
  })).join('');
  wireBindingBlocks(hkBodyEl, {
    onCapture: startHkCapture,
    onClear: (act, kind) => { stopHkCapture(); updateHk(act, (b) => { b[kind] = null; }); },
    onMode: (act, mode) => updateHk(act, (b) => { b.mode = mode; }),
    onParam: (act, p, v) => updateHk(act, (b) => { b[p] = v; }),
  });
}

/** Mutate one action's binding, persist, repaint. */
function updateHk(act, fn) {
  const hk = getSaveHotkeys();
  const b = hk[act] || (hk[act] = { kb: null, gp: null, mode: 'tap' });
  fn(b);
  // Nothing bound and no gesture worth remembering: drop the action entirely so
  // the engine doesn't carry a dead entry.
  if (b.kb == null && b.gp == null && (!b.mode || b.mode === 'tap')) hk[act] = null;
  setSaveHotkeys(hk);
  renderHotkeys();
}

/**
 * Reflect the master on/off flag: sync the checkbox and dim the section. The
 * blocks stay readable while off so it is clear what would fire if turned back on.
 */
function renderHkEnabled() {
  const on = getSaveHotkeysEnabled();
  for (const el of hkToggleEls) el.checked = on;
  if (hkViewEl) hkViewEl.classList.toggle('off', !on);
  if (hkChipEl) hkChipEl.classList.toggle('off', !on);
}

// ---- views ----------------------------------------------------------------
const inHkView = () => !!(hkViewEl && !hkViewEl.hidden);
function showMain() {
  stopHkCapture();
  if (hkViewEl) hkViewEl.hidden = true;
  if (mainEl) mainEl.hidden = false;
}
function showHk() {
  if (mainEl) mainEl.hidden = true;
  if (hkViewEl) hkViewEl.hidden = false;
  renderHotkeys();
  renderHkEnabled();
}
function toggleHkEnabled(on) {
  if (!on) stopHkCapture(); // don't leave a capture running for a dead shortcut
  setSaveHotkeysEnabled(on);
  renderHkEnabled();
}

function startHkCapture(action, kind) {
  stopHkCapture();
  if (kind === 'gp' && !navigatorPads().length) {
    if (hkHintEl) hkHintEl.textContent = 'Геймпад не найден. Подключите его и нажмите любую кнопку.';
    return;
  }
  hkListen = { action, kind };
  hkCapturing = '';
  if (hkHintEl) {
    hkHintEl.textContent = kind === 'kb'
      ? 'Нажмите клавишу (можно с Ctrl/Shift/Alt). Esc — отмена.'
      : 'Зажмите кнопку или несколько кнопок сразу и отпустите. Esc — отмена.';
  }
  renderHotkeys();
  if (kind === 'gp') {
    hkGpCapture.start(
      (combo) => {
        stopHkCapture();
        updateHk(action, (b) => { b.gp = combo; if (!b.mode) b.mode = 'tap'; });
        ui.toast && ui.toast('🎮 ' + HK_TITLE[action] + ': ' + gpLabel(combo));
      },
      (combo) => {
        const next = combo.length ? gpLabel(combo) + '…' : '';
        if (next !== hkCapturing) { hkCapturing = next; renderHotkeys(); }
      },
    );
  }
}

function stopHkCapture() {
  hkGpCapture.stop();
  hkCapturing = '';
  if (hkListen) { hkListen = null; if (hkHintEl) hkHintEl.textContent = HK_HINT; }
}

/** Keydown while a keyboard bind is being captured. True if it was consumed. */
function hkOnKey(ev) {
  if (!hkListen || hkListen.kind !== 'kb') return false;
  ev.preventDefault(); ev.stopImmediatePropagation();
  if (ev.key === 'Escape') { stopHkCapture(); renderHotkeys(); return true; }
  if (MODIFIER_CODES.has(ev.keyCode)) return true;   // wait for the non-modifier key
  const action = hkListen.action;
  const bind = { code: ev.keyCode, ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey };
  stopHkCapture();
  updateHk(action, (b) => { b.kb = bind; if (!b.mode) b.mode = 'tap'; });
  return true;
}

function resetHotkeys() {
  stopHkCapture();
  setSaveHotkeys(cloneDefaults());
  renderHotkeys();
  ui.toast && ui.toast('🎮 Комбинации сброшены: LT + RT — нажать/зажать');
}

// ---- open/close -----------------------------------------------------------
const isOpen = () => overlay && !overlay.hidden;
// Pause the game while this menu is open (see player.js __marinMenuPause): solo
// that freezes the core, in LAN netplay it freezes BOTH peers cooperatively so
// the match doesn't run on for the other player.
// The frame has to be grabbed BEFORE the pause: screenshot() is served by the
// emulator's main loop, which the pause stops (see __marinCaptureFrame in
// player.js). So the panel shows up, the core keeps running for the frame or two
// the capture costs, and only then freezes — leaving the captured frame and the
// frozen state as the same moment. The short timeout bounds how long the game may
// run on past the click; losing the frame only costs a placeholder.
async function open() {
  overlay.hidden = false;
  pendingThumb = null;
  showMain();
  render();
  const png = window.__marinCaptureFrame ? await window.__marinCaptureFrame(400) : null;
  if (overlay.hidden) return; // closed again while we waited: leave the game running
  pendingThumb = png;
  window.__marinMenuPause?.(true, 'открыл меню сохранений', 'saves');
}
function close() {
  showMain();
  overlay.hidden = true;
  pendingThumb = null;
  window.__marinMenuPause?.(false, '', 'saves');
  revokeThumbs();
}

function onKey(ev) {
  if (!isOpen()) return;
  // The export/import dialog floats above this panel and runs its own Escape.
  // This handler was registered first, so without stepping aside it would
  // close the panel while that dialog stayed on screen.
  if (isTransferOpen()) return;
  // While a keyboard bind is being captured, the very next keypress IS the bind.
  if (hkOnKey(ev)) return;
  if (ev.key !== 'Escape') return;
  ev.preventDefault(); ev.stopImmediatePropagation();
  // Esc out of a focused stepper field first, then cancel a pending pad capture,
  // then step back to the slot list, and only then close the panel.
  if (/^(INPUT|TEXTAREA)$/.test(ev.target.tagName)) { ev.target.blur(); return; }
  if (hkListen) { stopHkCapture(); renderHotkeys(); return; }
  if (inHkView()) { showMain(); return; }
  close();
}

export function initSaveSlots(id, opts = {}) {
  gameId = id;
  ui = opts;
  overlay = document.getElementById('saveOverlay');
  listEl = document.getElementById('slotList');
  if (!overlay) return;
  document.getElementById('slotsBtn').onclick = () => (isOpen() ? close() : open());
  document.getElementById('saveClose').onclick = close;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  window.addEventListener('keydown', onKey, true);

  // Save/load hotkey view (present in the panel markup, behind the ⚙ button).
  mainEl = document.getElementById('saveMain');
  hkViewEl = document.getElementById('saveHkView');
  hkBodyEl = document.getElementById('saveHkBody');
  hkHintEl = document.getElementById('saveHkHint');
  hkChipEl = document.getElementById('saveHkChip');
  hkToggleEls = ['saveHkToggle', 'saveHkToggleView']
    .map((i) => document.getElementById(i)).filter(Boolean);
  hkResetBtn = document.getElementById('saveHkReset');
  hkOpenBtn = document.getElementById('saveHkBtn');
  hkBackBtn = document.getElementById('saveHkBack');
  hkCloseBtn = document.getElementById('saveHkClose');
  if (hkOpenBtn) hkOpenBtn.onclick = showHk;
  if (hkBackBtn) hkBackBtn.onclick = showMain;
  if (hkCloseBtn) hkCloseBtn.onclick = close;
  if (hkResetBtn) hkResetBtn.onclick = resetHotkeys;
  for (const el of hkToggleEls) el.onchange = () => toggleHkEnabled(el.checked);
  if (hkHintEl) hkHintEl.textContent = HK_HINT;
  renderHkEnabled();

  wireTransfer();

  // Let player.js repaint the slots if it saved (💾 button / combo) while the
  // panel is open, so a fresh manual save shows immediately.
  window.__marinSlotsRender = () => { if (isOpen()) render(); };
}

// ---- export / import ------------------------------------------------------
// Moving this game's slots to and from a `.marinsave` file (saves-transfer.js).
// Import is allowed during netplay: it only writes blobs into slots, which is
// nothing like loadSlot() pushing a state into a running, synchronised core.

function wireTransfer() {
  const game = ui.game;
  const exportBtn = document.getElementById('slotExport');
  const importBtn = document.getElementById('slotImport');
  const cardBtn = document.getElementById('slotCard');
  // Without the library entry there is no ROM path, and the bundle would carry
  // no way to recognise this game on another machine — so don't offer it.
  if (!game || !game.id) {
    for (const b of [exportBtn, importBtn, cardBtn]) if (b) b.hidden = true;
    return;
  }
  if (exportBtn) exportBtn.onclick = () => exportGameSaves(game, { toast: ui.toast });
  if (importBtn) {
    importBtn.onclick = async () => {
      await importSaves([game], { toast: ui.toast, onDone: () => render() });
    };
  }
  if (cardBtn) {
    cardBtn.hidden = !supportsMemoryCards(ui.sys);
    cardBtn.onclick = () => memoryCardMenu(game, { toast: ui.toast });
  }
}
