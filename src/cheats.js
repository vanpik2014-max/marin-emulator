// MARIN native cheat panel. Replaces EmulatorJS's built-in cheat menu (which is
// buried in the bottom bar and — the real "doesn't work" bug — passes the raw
// multi-line textarea straight to the core, while libretro's retro_cheat_set
// wants a single index per cheat with sub-codes joined by '+'). We apply cheats
// directly through the same core entry points (gameManager.resetCheat/setCheat),
// normalise the code, persist per game (seg.cheats.<gameId>) and re-apply on
// every start / toggle / edit so a cheat actually takes effect.

import { normalizeTitle, fetchCheatAsset } from './cheatdb.js';
import { translateCheat, registerCheatDict } from './cheat-i18n.js';
import {
  HOLD_MS, MULTI_N, MODIFIER_CODES, GpComboCapture, HotkeyEngine,
  bindingBlock, bindingLabel, gpLabel, navigatorPads, normGp, wireBindingBlocks,
} from './hotkeys.js';

let overlay, listEl, descEl, codeEl, gameId, gameSys, gameName;

const em = () => window.EJS_emulator;
const KEY = () => 'seg.cheats.' + gameId;

function load() { try { return JSON.parse(localStorage.getItem(KEY())) || []; } catch { return []; } }
function store(list) { try { localStorage.setItem(KEY(), JSON.stringify(list)); } catch { /* ignore */ } }

// Stable per-cheat id. The hotkey engine (below) keeps timers/press-counters keyed
// by id so they survive the list shifting when cheats are added or removed; older
// saves predate the field, so ensureIds backfills them on first load.
function uid() { return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
function ensureIds(list) {
  let changed = false;
  for (const c of list) if (!c.id) { c.id = uid(); changed = true; }
  return changed;
}

// libretro: one cheat per index; a multi-line cheat is its sub-codes joined by
// '+'. Trim, drop blank lines, strip a leading list of spaces/tabs.
function normalize(code) {
  return String(code || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean).join('+');
}

/**
 * Push every enabled cheat into the running core (dense indices from 0).
 *
 * For PSX, MARIN's native path (src-tauri/src/psx/) owns the core, so instead
 * of EJS's gameManager we ship the whole list to Rust in one IPC call and let
 * it call retro_cheat_reset + retro_cheat_set. player.js installs the sink hook
 * when it boots a PS1 game; other systems keep the direct-libretro path below.
 */
export function applyCheats() {
  const list = load();
  const psxSink = window.__marinPsxCheatSink;
  if (typeof psxSink === 'function') {
    psxSink(list);
    return;
  }
  const e = em();
  const gm = e && e.gameManager;
  if (!gm || typeof gm.resetCheat !== 'function' || typeof gm.setCheat !== 'function') return;
  try {
    gm.resetCheat();
    let idx = 0;
    for (const c of list) {
      if (!c.on) continue;
      const code = normalize(c.code);
      if (code) { gm.setCheat(idx, true, code); idx++; }
    }
  } catch (err) { console.warn('applyCheats failed', err); }
}

// ---- mutations ------------------------------------------------------------
function addCheat() {
  const desc = (descEl.value || '').trim();
  const code = (codeEl.value || '').trim();
  if (!code) { descEl.focus(); return; }
  const list = load();
  list.push({ id: uid(), desc: desc || 'Чит ' + (list.length + 1), code, on: true });
  store(list);
  descEl.value = ''; codeEl.value = '';
  applyCheats();
  showMain();   // back to the list so the freshly added cheat is visible
  render();
  toastish('Чит добавлен и включён.');
}
function toggleCheat(i) {
  const list = load();
  if (!list[i]) return;
  list[i].on = !list[i].on;
  store(list);
  applyCheats();
  render();
}
function removeCheat(i) {
  const list = load();
  list.splice(i, 1);
  store(list);
  applyCheats();
  rebuildEngine(); // the removed cheat may have held a hotkey binding
  render();
}

// ---- rendering ------------------------------------------------------------
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/**
 * Display label for a cheat: Russian where cheat-i18n.js covers the phrase,
 * otherwise the untouched English (the dictionary reaches the common core, not
 * the game-specific tail). Storage always keeps the original English `desc`, so
 * growing the dictionary re-labels already-imported cheats with no migration.
 * Returns the original as `orig` when translated, for a hover tooltip.
 */
function label(desc) {
  const ru = translateCheat(desc);
  return ru ? { text: ru, orig: desc } : { text: desc, orig: '' };
}

function render() {
  if (!listEl) return;
  const list = load();
  if (!list.length) {
    listEl.innerHTML = '<div class="cheat-empty">Пока нет читов. Добавьте код ниже.</div>';
    return;
  }
  listEl.innerHTML = list.map((c, i) => {
    const { text, orig } = label(c.desc);
    const hk = hkSummary(c);
    return `
    <div class="cheat-row${c.on ? ' on' : ''}" data-i="${i}">
      <label class="cheat-toggle">
        <input type="checkbox" ${c.on ? 'checked' : ''} data-act="toggle">
        <span class="cheat-info">
          <span class="cheat-desc"${orig ? ` title="${esc(orig)}"` : ''}>${esc(text)}</span>
          <span class="cheat-code">${esc(c.code).replace(/\n/g, ' · ')}</span>
          ${hk ? `<span class="cheat-hk">${hk}</span>` : ''}
        </span>
      </label>
      <button class="cheat-cfg-btn${hk ? ' set' : ''}" data-act="cfg" title="Горячие клавиши">⚙</button>
      <button class="cheat-del" data-act="del" title="Удалить">✕</button>
    </div>`;
  }).join('');
  listEl.querySelectorAll('.cheat-row').forEach((row) => {
    const i = +row.dataset.i;
    row.querySelector('[data-act="toggle"]').onchange = () => toggleCheat(i);
    row.querySelector('[data-act="cfg"]').onclick = () => showCfg(i);
    row.querySelector('[data-act="del"]').onclick = () => removeCheat(i);
  });
}

// ---- hotkeys: model + labels --------------------------------------------
// Each cheat may carry `hk = { on?, off?, tg? }`, where each action is a binding:
//   { kb: {code,ctrl,shift,alt}|null, gp: <gamepad button index>|null,
//     mode: 'tap'|'hold'|'multi', ms: <hold ms>, n: <tap count> }
// "on" turns the cheat on, "off" turns it off — independent, so L can enable and
// K disable. "tg" is one binding for BOTH: it flips whatever state the cheat is
// in, so a single button press turns the cheat on and the next press cancels it.
// The engine at the bottom of this file watches the keyboard and every connected
// pad and flips c.on when a binding fires.
// Toggle first: one button for both directions is what most people want, so it
// is the block they see before the separate on/off pair.
const ACTIONS = ['tg', 'on', 'off'];
const ACTION_TITLE = {
  on: '✔ Включить чит',
  off: '✘ Выключить чит',
  tg: '⇄ Включить и выключить — одной кнопкой',
};
// The gesture vocabulary, the capture UI and the runtime watcher all live in
// hotkeys.js — the save-slot panel binds its save/load shortcuts the same way.

/** Compact one-line summary shown under a cheat in the list. */
function hkSummary(c) {
  if (!c.hk) return '';
  const bits = [];
  const tg = bindingLabel(c.hk.tg);
  if (tg) bits.push('вкл/выкл ' + tg);
  const on = bindingLabel(c.hk.on);
  const off = bindingLabel(c.hk.off);
  if (on) bits.push('вкл ' + on);
  if (off) bits.push('выкл ' + off);
  return bits.length ? esc(bits.join('  ·  ')) : '';
}

// ---- bundled cheat database ----------------------------------------------
// src/cheatdb/<sys>.json.gz, built by tools/build-cheatdb.mjs out of
// libretro-database (CC-BY-SA-4.0, see THIRD-PARTY-LICENSES.md). Fetched on
// first use only — N64 is 1.6 MB gzipped / 9 MB inflated, not something to pay
// for on every boot of a game that may never open this panel.

let mainEl, dbEl, dbBodyEl, dbSearchEl, dbFootEl, dbHintEl, dbTitleEl;
let cfgEl, cfgBodyEl, cfgTitleEl, cfgHintEl, manualEl;
let cfgId = null;         // id of the cheat whose hotkeys are being edited
let cfgListen = null;     // { action, kind:'kb'|'gp' } while capturing an input
let cfgCapturing = '';    // live "LT + RT…" readout during a pad capture
let db = null, dbSys = null;  // parsed database + the system it belongs to
let dbGame = null;        // database entry currently expanded (null = game list)
let dbPick = new Set();   // selected indices within dbGame.c

// A single database set can hold thousands of cheats (GoldenEye: 14k), so the
// cheat view renders a window and asks the user to narrow instead of building
// that many rows.
const MAX_ROWS = 300;

async function loadDb() {
  if (db && dbSys === gameSys) return db;   // keyed by system: initCheats can be re-run
  db = await fetchCheatAsset(`${gameSys}.json.gz`);
  dbSys = gameSys;
  return db;
}

// The Russian overlay (cheatdb/ru.json.gz, built by tools/build-cheat-ru.mjs)
// holds the game-specific tail of the translations — far too much to bundle, so
// it is fetched the first time the panel opens and handed to cheat-i18n.js.
// Rendering never waits on it: the in-bundle core already labels the common
// cheats, and whatever is on screen is re-rendered once the overlay lands. A
// failed fetch is not an error worth showing — it costs Russian labels for the
// long tail, nothing else.
let ruLoad = null;
function loadRuDict() {
  if (ruLoad) return ruLoad;
  ruLoad = fetchCheatAsset('ru.json.gz').then((obj) => {
    registerCheatDict(obj);
    if (listEl && !mainEl?.hidden) render();
    if (dbEl && !dbEl.hidden) renderDb();
  }).catch(() => {});
  return ruLoad;
}

/** Database entries whose title matches this ROM's file name. */
function autoMatches() {
  const k = normalizeTitle(gameName);
  return k ? db.games.filter((g) => g.k === k) : [];
}

function dbQuery() {
  const raw = dbSearchEl.value.trim().toLowerCase();
  if (!raw) return autoMatches();
  // Match the normalized key OR the raw title. The raw pass is what makes
  // region tags ("japan"), punctuation, and non-Latin titles searchable — those
  // are exactly what normalizeTitle throws away.
  const q = normalizeTitle(dbSearchEl.value);
  return db.games.filter((g) => (q && g.k.includes(q)) || g.t.toLowerCase().includes(raw));
}

function renderDbGames() {
  const typed = !!normalizeTitle(dbSearchEl.value);
  const hits = dbQuery();
  dbFootEl.hidden = true;

  if (!hits.length) {
    dbBodyEl.innerHTML = `<div class="cheat-empty">${typed
      ? 'Ничего не нашлось. Попробуйте часть названия латиницей.'
      : `Для «${esc(gameName)}» готовых читов не нашлось.<br>Поищите игру в базе вручную — имя файла могло не совпасть с названием в базе.`}</div>`;
    dbHintEl.textContent = `В базе ${db.count} игр для этой консоли.`;
    return;
  }

  dbBodyEl.innerHTML = hits.slice(0, MAX_ROWS).map((g) => {
    const i = db.games.indexOf(g);
    return `<button class="cheat-db-game" data-g="${i}">
      <span class="cheat-db-name">${esc(g.t)}</span>
      <span class="cheat-db-n">${g.c.length}</span>
    </button>`;
  }).join('');
  dbBodyEl.querySelectorAll('.cheat-db-game').forEach((b) => {
    b.onclick = () => { dbGame = db.games[+b.dataset.g]; dbPick = new Set(); renderDb(); };
  });
  dbHintEl.textContent = hits.length > MAX_ROWS
    ? `Показаны первые ${MAX_ROWS} из ${hits.length}. Уточните запрос.`
    : (typed ? `Найдено: ${hits.length}.` : 'Совпадения по имени файла. Проверьте регион — код от другого региона может не сработать.');
}

function renderDbCheats() {
  const q = dbSearchEl.value.trim().toLowerCase();
  const all = dbGame.c.map((c, i) => ({ ...label(c[0]), code: c[1], i }));
  // Match the shown label AND the English original, so "жизни" and "lives" both
  // find the same row regardless of which one is displayed.
  const hits = q
    ? all.filter((c) => c.text.toLowerCase().includes(q) || c.orig.toLowerCase().includes(q))
    : all;

  dbBodyEl.innerHTML = hits.slice(0, MAX_ROWS).map((c) => `
    <label class="cheat-db-row${dbPick.has(c.i) ? ' on' : ''}">
      <input type="checkbox" data-c="${c.i}" ${dbPick.has(c.i) ? 'checked' : ''}>
      <span class="cheat-info">
        <span class="cheat-desc"${c.orig ? ` title="${esc(c.orig)}"` : ''}>${esc(c.text)}</span>
        <span class="cheat-code">${esc(c.code)}</span>
      </span>
    </label>`).join('') || '<div class="cheat-empty">Ничего не нашлось.</div>';

  dbBodyEl.querySelectorAll('input[data-c]').forEach((cb) => {
    cb.onchange = () => {
      const i = +cb.dataset.c;
      if (cb.checked) dbPick.add(i); else dbPick.delete(i);
      cb.closest('.cheat-db-row').classList.toggle('on', cb.checked);
      renderDbFoot();
    };
  });
  renderDbFoot();
  dbHintEl.textContent = hits.length > MAX_ROWS
    ? `Показаны первые ${MAX_ROWS} из ${hits.length}. Уточните запрос.`
    : `Читов в наборе: ${dbGame.c.length}. Добавленные читы выключены — включите их галочкой в списке.`;
}

function renderDbFoot() {
  dbFootEl.hidden = !dbPick.size;
  document.getElementById('cheatDbAdd').textContent = `Добавить выбранные (${dbPick.size})`;
}

function renderDb() {
  dbTitleEl.textContent = dbGame ? dbGame.t : 'Готовые читы';
  dbSearchEl.placeholder = dbGame ? 'Поиск чита в наборе…' : 'Поиск игры в базе…';
  dbSearchEl.value = '';
  if (dbGame) renderDbCheats(); else renderDbGames();
}

function importPicked() {
  const list = load();
  const seen = new Set(list.map((c) => normalize(c.code)));
  let added = 0;
  for (const i of [...dbPick].sort((a, b) => a - b)) {
    const [desc, code] = dbGame.c[i];
    if (seen.has(normalize(code))) continue;   // already in the list
    seen.add(normalize(code));
    // Imported off: these codes are region-specific and untested against THIS
    // dump, so enabling 40 of them at once is a good way to wedge the game.
    list.push({ id: uid(), desc, code, on: false });
    added++;
  }
  store(list);
  dbPick = new Set();
  showMain();
  render();
  dbHintEl.textContent = '';
  if (added) toastish(`Добавлено читов: ${added}. Включите нужные галочкой.`);
}

function toastish(msg) {
  const el = document.getElementById('cheatMainHint');
  if (el) { el.textContent = msg; el.classList.add('ok'); setTimeout(() => el.classList.remove('ok'), 2500); }
}

function showMain() {
  stopCfgCapture();
  mainEl.hidden = false; dbEl.hidden = true; if (cfgEl) cfgEl.hidden = true; if (manualEl) manualEl.hidden = true;
  dbGame = null; cfgId = null;
}

/** Manual code entry — its own sub-view now, opened from the "＋ Свой чит" button. */
function showManual() {
  stopCfgCapture();
  mainEl.hidden = true; dbEl.hidden = true; if (cfgEl) cfgEl.hidden = true; manualEl.hidden = false;
  cfgId = null; dbGame = null;
  descEl.value = ''; codeEl.value = '';
  setTimeout(() => descEl.focus(), 0);
}

async function showDb() {
  stopCfgCapture();
  mainEl.hidden = true; dbEl.hidden = false; if (cfgEl) cfgEl.hidden = true; if (manualEl) manualEl.hidden = true;
  cfgId = null;
  dbGame = null; dbPick = new Set(); dbFootEl.hidden = true;
  dbTitleEl.textContent = 'Готовые читы';
  dbBodyEl.innerHTML = '<div class="cheat-empty">Загружаем базу…</div>';
  dbHintEl.textContent = '';
  try {
    await loadDb();
  } catch (err) {
    console.warn('cheat db load failed', err);
    dbBodyEl.innerHTML = '<div class="cheat-empty">Не удалось загрузить базу читов.</div>';
    dbHintEl.textContent = String(err);
    return;
  }
  renderDb();
}

// ---- hotkey settings sub-view ---------------------------------------------
function cfgCheat() { return load().find((c) => c.id === cfgId) || null; }

/** Mutate the current cheat's hk, persist, rebuild the engine, repaint. */
function updateCfg(fn) {
  const list = load();
  const c = list.find((x) => x.id === cfgId);
  if (!c) return;
  if (!c.hk) c.hk = {};
  fn(c.hk);
  // Drop an action only when it holds nothing worth keeping — no key, no pad, and
  // still the default gesture. A user-picked hold/multi is kept even before a key
  // is bound, so choosing the gesture first (then the key) actually sticks. The
  // ⚙ badge and summary key off real bindings (hkSummary), so a mode-only action
  // stays invisible in the list and inert in the engine.
  for (const act of ACTIONS) {
    const b = c.hk[act];
    if (b && b.kb == null && b.gp == null && (!b.mode || b.mode === 'tap')) delete c.hk[act];
  }
  if (!ACTIONS.some((a) => c.hk[a])) delete c.hk;
  store(list);
  rebuildEngine();
  renderCfg();
}

const ACTION_NOTE = {
  tg: 'Одна кнопка на оба действия: нажал — чит включился, нажал ещё раз — отключился. '
    + 'Задавать «Включить» и «Выключить» отдельно при этом не нужно.',
};

function renderCfg() {
  const c = cfgCheat();
  if (!c) { showMain(); render(); return; }
  cfgTitleEl.textContent = 'Горячие клавиши: ' + label(c.desc).text;
  cfgBodyEl.innerHTML = ACTIONS.map((a) => bindingBlock(a, c.hk && c.hk[a], {
    title: ACTION_TITLE[a],
    note: ACTION_NOTE[a],
    listen: cfgListen,
    capturing: cfgCapturing,
  })).join('');

  wireBindingBlocks(cfgBodyEl, {
    onCapture: (act, kind) => startCfgCapture(act, kind),
    onClear: (act, kind) => { stopCfgCapture(); updateCfg((hk) => { if (hk[act]) hk[act][kind] = null; }); },
    onMode: (act, mode) => updateCfg((hk) => { (hk[act] = hk[act] || {}).mode = mode; }),
    onParam: (act, p, v) => updateCfg((hk) => { (hk[act] = hk[act] || {})[p] = v; }),
  });
}

function showCfg(i) {
  const c = load()[i];
  if (!c) return;
  stopCfgCapture();
  cfgId = c.id;
  mainEl.hidden = true; dbEl.hidden = true; if (manualEl) manualEl.hidden = true; cfgEl.hidden = false;
  renderCfg();
}

// ---- capturing a key / pad combo in the settings view ---------------------
function startCfgCapture(action, kind) {
  stopCfgCapture();
  if (kind === 'gp' && !navigatorPads().length) {
    cfgHintEl.textContent = 'Геймпад не найден. Подключи его и нажми любую кнопку.';
    return;
  }
  cfgListen = { action, kind };
  cfgCapturing = '';
  cfgHintEl.textContent = kind === 'kb'
    ? 'Нажми клавишу (можно с Ctrl/Shift/Alt). Esc — отмена.'
    : 'Зажми кнопку или несколько кнопок сразу и отпусти. Esc — отмена.';
  renderCfg();
  if (kind === 'gp') {
    gpCapture.start(
      (combo) => {
        const act = action;
        stopCfgCapture();
        updateCfg((hk) => { (hk[act] = hk[act] || {}).gp = combo; if (!hk[act].mode) hk[act].mode = 'tap'; });
      },
      (combo) => {
        // Live readout while buttons go down, so a two-button combo is visibly
        // being built rather than looking like nothing is happening.
        const next = combo.length ? gpLabel(combo) + '…' : '';
        if (next !== cfgCapturing) { cfgCapturing = next; renderCfg(); }
      },
    );
  }
}

function stopCfgCapture() {
  gpCapture.stop();
  cfgCapturing = '';
  if (cfgListen) { cfgListen = null; if (cfgHintEl) cfgHintEl.textContent = CFG_HINT; }
}
const CFG_HINT = 'Тыкни поле и нажми клавишу (можно с Ctrl/Shift/Alt) или кнопки на геймпаде. Esc — отмена.';

/** Keydown while capturing a keyboard bind in the settings view. Returns true if consumed. */
function cfgOnKey(ev) {
  if (!cfgListen || cfgListen.kind !== 'kb') return false;
  ev.preventDefault(); ev.stopImmediatePropagation();
  if (ev.key === 'Escape') { stopCfgCapture(); renderCfg(); return true; }
  if (MODIFIER_CODES.has(ev.keyCode)) return true;   // wait for the non-modifier key
  const bind = { code: ev.keyCode, ctrl: ev.ctrlKey, shift: ev.shiftKey, alt: ev.altKey };
  const act = cfgListen.action;
  stopCfgCapture();
  updateCfg((hk) => { (hk[act] = hk[act] || {}).kb = bind; if (!hk[act].mode) hk[act].mode = 'tap'; });
  return true;
}

const gpCapture = new GpComboCapture();

// ---- runtime hotkey engine ------------------------------------------------
// The watcher itself is shared (hotkeys.js); this end only decides WHICH
// bindings are live and what firing one means.
let engine = null;

/** Whether two bindings would fire on exactly the same input and gesture. */
function sameBinding(a, b) {
  if (!a || !b) return false;
  const kb = (x) => (x.kb ? `${x.kb.code}/${!!x.kb.ctrl}/${!!x.kb.shift}/${!!x.kb.alt}` : '');
  const gp = (x) => (normGp(x.gp) || []).join(',');
  return kb(a) === kb(b) && gp(a) === gp(b)
    && (a.mode || 'tap') === (b.mode || 'tap')
    && (a.ms || HOLD_MS) === (b.ms || HOLD_MS)
    && (a.n || MULTI_N) === (b.n || MULTI_N);
}

function rebuildEngine() {
  if (!engine) return;
  const bindings = [];
  const add = (c, action, b) => {
    if (b) bindings.push({ ...b, id: { cheat: c.id, action } });
  };
  for (const c of load()) {
    if (!c.hk) continue;
    // Binding the SAME input to both "on" and "off" is the natural way to ask for
    // a toggle, but taken literally it fires both actions on one press and the
    // cheat just ends up off. Read that pair as the toggle it was meant to be.
    if (sameBinding(c.hk.on, c.hk.off)) {
      add(c, 'tg', c.hk.on);
    } else {
      add(c, 'on', c.hk.on);
      add(c, 'off', c.hk.off);
    }
    add(c, 'tg', c.hk.tg);
  }
  engine.setBindings(bindings);
}

/** Apply an action to the cheat: on→enable, off→disable, tg→flip. */
function fireAction(id, action) {
  const list = load();
  const c = list.find((x) => x.id === id);
  if (!c) return;
  const want = action === 'tg' ? !c.on : action === 'on';
  if (!!c.on === want) return;
  c.on = want;
  store(list);
  applyCheats();
  if (isOpen() && !mainEl.hidden) render();
  const nm = label(c.desc).text;
  const msg = (want ? '✔ Чит включён: ' : '✘ Чит выключен: ') + nm;
  if (typeof window.__marinToast === 'function') window.__marinToast(msg);
}

/** Hotkeys are muted while any settings overlay is open (a text field focused
 *  anywhere is handled by the engine itself). */
function enginePaused() {
  if (isOpen()) return true; // our own panel (incl. capture) is up
  const ctl = document.getElementById('ctlOverlay');
  return !!(ctl && !ctl.hidden); // control mapper is capturing keys/pad
}

function startEngine() {
  if (!engine) {
    engine = new HotkeyEngine({
      isPaused: enginePaused,
      onFire: ({ cheat, action }) => fireAction(cheat, action),
    });
    engine.start();
  }
  rebuildEngine();
}

// ---- open/close -----------------------------------------------------------
const isOpen = () => overlay && !overlay.hidden;
// Pause the game while this menu is open (see player.js __marinMenuPause): solo
// that freezes the core, in LAN netplay it freezes BOTH peers cooperatively so
// the match doesn't run on for the other player.
function open() { overlay.hidden = false; window.__marinMenuPause?.(true, 'открыл читы', 'cheats'); loadRuDict(); showMain(); render(); }
function close() { stopCfgCapture(); overlay.hidden = true; window.__marinMenuPause?.(false, '', 'cheats'); }

function onKey(ev) {
  if (!isOpen()) return;
  // While a keyboard bind is being captured, the very next keypress IS the bind.
  if (cfgOnKey(ev)) return;
  if (ev.key !== 'Escape') return;
  ev.preventDefault(); ev.stopImmediatePropagation();
  // Esc out of a focused field first (keeps typed text); then cancel a pending
  // gamepad capture; then step back through the sub-views; only then close.
  if (/^(INPUT|TEXTAREA)$/.test(ev.target.tagName)) { ev.target.blur(); return; }
  if (cfgListen) { stopCfgCapture(); renderCfg(); return; }
  if (cfgEl && !cfgEl.hidden) { showMain(); render(); return; }
  if (manualEl && !manualEl.hidden) { showMain(); render(); return; }
  if (!dbEl.hidden && dbGame) { dbGame = null; renderDb(); return; }
  if (!dbEl.hidden) { showMain(); return; }
  close();
}

/**
 * @param {{id:string,sys:string,name:string}} entry The library entry of the
 *   running game. Takes the whole entry rather than the three scalars it uses,
 *   so a caller never has to know which fields the panel happens to read.
 */
export function initCheats(entry) {
  const { id, sys, name } = entry;
  gameId = id; gameSys = sys; gameName = name;
  overlay = document.getElementById('cheatOverlay');
  listEl = document.getElementById('cheatList');
  descEl = document.getElementById('cheatDesc');
  codeEl = document.getElementById('cheatCode');
  mainEl = document.getElementById('cheatMain');
  dbEl = document.getElementById('cheatDb');
  dbBodyEl = document.getElementById('cheatDbBody');
  dbSearchEl = document.getElementById('cheatDbSearch');
  dbFootEl = document.getElementById('cheatDbFoot');
  dbHintEl = document.getElementById('cheatDbHint');
  dbTitleEl = document.getElementById('cheatDbTitle');
  cfgEl = document.getElementById('cheatCfg');
  cfgBodyEl = document.getElementById('cheatCfgBody');
  cfgTitleEl = document.getElementById('cheatCfgTitle');
  cfgHintEl = document.getElementById('cheatCfgHint');
  manualEl = document.getElementById('cheatManual');
  window.__marinApplyCheats = applyCheats; // saves.js re-asserts cheats after a state load
  if (!overlay) return;
  // Backfill ids on saves that predate them, then arm the runtime hotkey engine.
  const l = load(); if (ensureIds(l)) store(l);
  startEngine();
  document.getElementById('cheatBtn').onclick = () => (isOpen() ? close() : open());
  document.getElementById('cheatClose').onclick = close;
  document.getElementById('cheatManualBtn').onclick = showManual;
  document.getElementById('cheatManualBack').onclick = () => { showMain(); render(); };
  document.getElementById('cheatManualClose').onclick = close;
  document.getElementById('cheatAdd').onclick = addCheat;
  document.getElementById('cheatDbBtn').onclick = showDb;
  document.getElementById('cheatDbClose').onclick = close;
  document.getElementById('cheatDbAdd').onclick = importPicked;
  document.getElementById('cheatDbBack').onclick = () => {
    if (dbGame) { dbGame = null; renderDb(); } else showMain();
  };
  document.getElementById('cheatCfgClose').onclick = close;
  document.getElementById('cheatCfgBack').onclick = () => { showMain(); render(); };
  dbSearchEl.oninput = () => (dbGame ? renderDbCheats() : renderDbGames());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  window.addEventListener('keydown', onKey, true);
}
