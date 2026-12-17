import { SYSTEMS, BRANDS, baseName, detectSystem } from './systems.js';
import { initPadNav } from './padnav.js';
import { hackStatus } from './hackmatch.js';
import { openPatches } from './patches.js';
import { initEngineModal } from './engine.js';

const STORE_KEY = 'seg.games';
// «Недавние» — это короткий список последних запусков, а не вся сыгранная
// библиотека: восемь карточек умещаются в пару рядов и не превращают вкладку
// в дубль «Все игры».
const RECENT_LIMIT = 8;
const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;

/**
 * A library entry. `path` always points at the copy MARIN owns (see library.rs);
 * `origin` remembers the file it was imported FROM, which is only used to notice
 * that the same download was added twice — the original is never read again, so
 * deleting it out of ~/Downloads leaves the library intact.
 * `romId` is how the game is looked up in a ROM-hack catalogue (see hacks.rs):
 * CRC32 of the file, plus the CRC32 of it without its copier header, because
 * NES and SNES dumps circulate both ways and catalogues index hacks against
 * either. Empty strings mean "not matchable" — disc content, which is keyed on
 * a boot serial instead.
 * @type {{id:string,name:string,path:string,origin?:string,lib?:boolean,sys:string|null,
 *         addedAt?:number,lastPlayed?:number,playSeconds?:number,cover?:string,
 *         romId?:{crc32:string,crc32_nohdr:string,header:number,size:number}}[]}
 */
let games = load();
// Стартуем на «Недавних»: чаще всего возвращаются к тому, во что уже играли.
// Пока ни одного запуска не было, такой вкладки в сайдбаре нет — открываем
// «Все игры», иначе первый экран был бы пустым без объяснений.
let activeFilter = recentGames().length ? 'recent' : 'all';
let query = '';
let renderToken = 0;
const imgCache = new Map(); // id -> objectURL (custom cover or thumbnail)

const el = {
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty'),
  filters: document.getElementById('filters'),
  search: document.getElementById('search'),
  addBtn: document.getElementById('addBtn'),
  emptyAdd: document.getElementById('emptyAdd'),
  importBar: document.getElementById('importBar'),
  importText: document.getElementById('importText'),
};

function showImport(text) {
  if (!el.importBar) return;
  el.importText.textContent = text;
  el.importBar.hidden = false;
}
function hideImport() { if (el.importBar) el.importBar.hidden = true; }

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; }
}
function save() { localStorage.setItem(STORE_KEY, JSON.stringify(games)); }

// True when at least one auto-save slot (30-sec "" or 3-min "a3") has been
// written for this game. Driven by the same `seg.saves.<id>` localStorage that
// player.js writes on save and resetSave clears — so a reset instantly flips
// the card back to "Играть" without waiting for the async has_blob round-trip.
function hasAutoSave(id) {
  try {
    const m = JSON.parse(localStorage.getItem('seg.saves.' + id)) || {};
    return !!(m[0] || m.a3);
  } catch { return false; }
}
function uid() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// ---------- Add ROMs -------------------------------------------------------
/**
 * Which console a file on disk belongs to. Signature detection first (it is the
 * only thing that can separate a Genesis `.bin` from a PlayStation one), falling
 * back to the extension for headerless carts — a Game Boy dump has nothing to
 * sniff. Runs on the file inside MARIN's catalogue, i.e. after an archive has
 * been unpacked, so the answer is read from real ROM bytes rather than guessed
 * from a name inside a zip.
 */
async function detectFor(path) {
  let sys = null;
  try { sys = await invoke('detect_rom_system', { path }); } catch { /* ignore */ }
  return sys || detectSystem(path);
}

/** Files already imported, so picking the same download twice is a no-op. */
function importedSources() {
  return new Set(games.map((g) => (g.origin || g.path).toLowerCase()));
}

async function addRoms() {
  if (!invoke) { alert('Приложение должно быть запущено в окне Tauri.'); return; }
  let paths = [];
  try { paths = await invoke('pick_roms'); } catch (e) { console.error(e); return; }
  if (!paths.length) return;

  const existing = importedSources();
  const failed = [];
  let added = 0;
  try {
    for (let i = 0; i < paths.length; i++) {
      const src = paths[i];
      if (existing.has(src.toLowerCase())) continue;
      const id = uid();
      const count = paths.length > 1 ? ` (${i + 1} из ${paths.length})` : '';
      showImport(`Копирую в библиотеку${count}: ${baseName(src)}`);
      // The copy (and, for archives, the unpack) happens in Rust — see library.rs.
      // From here on the entry points at MARIN's own copy, so the source file is
      // free to be deleted.
      let imported;
      try {
        imported = await invoke('import_rom', { id, path: src });
      } catch (e) {
        console.warn('import_rom failed', src, e);
        failed.push(`${baseName(src)} — ${e}`);
        continue;
      }
      games.push({
        id,
        // An archive's inner name is the accurate one: "Crash Bandicoot (USA).bin"
        // beats "crash_ps1_rus_repack.zip".
        name: baseName(imported.name),
        path: imported.path,
        origin: src,
        lib: true,
        sys: await detectFor(imported.path),
        // Когда игра попала в библиотеку — этим она сортируется во «Всех играх»
        // и попадает в «Недавние» ещё до первого запуска.
        addedAt: Date.now(),
        // Computed by the importer while the file is still warm in the OS cache,
        // so the mod catalogue never has to hash a 64 MB cart on demand.
        romId: imported.romId,
      });
      existing.add(src.toLowerCase());
      added++;
    }
  } finally { hideImport(); }

  if (added) { save(); render(); }
  if (failed.length) alert('Не удалось добавить:\n\n' + failed.join('\n'));
}

/**
 * One-time move of entries added before MARIN owned a ROM catalogue: they still
 * point at wherever the user's file happened to live. Copy each one in so the
 * library stops depending on paths it does not control.
 *
 * Console detection is re-run on the imported file. That is not cosmetic: an
 * entry added from a zip was tagged from the NAME inside the archive, which
 * cannot tell a PlayStation `.bin` from a Genesis one, so a mis-tagged game
 * fixes itself here. Only a positive signature match overrides the stored value
 * — the detector stays silent when it isn't sure, and a manual console pick is
 * left alone in that case.
 */
async function migrateToLibrary() {
  if (!invoke) return;
  const pending = games.filter((g) => !g.lib && g.path);
  if (!pending.length) return;

  let moved = 0;
  try {
    for (let i = 0; i < pending.length; i++) {
      const g = pending[i];
      showImport(`Переношу игры в каталог MARIN (${i + 1} из ${pending.length}): ${g.name}`);
      // A missing original can't be copied. Leave the entry exactly as it is —
      // it is already broken, and rewriting it would only hide that.
      let exists = false;
      try { exists = await invoke('rom_exists', { path: g.path }); } catch { /* ignore */ }
      if (!exists) continue;
      try {
        const imported = await invoke('import_rom', { id: g.id, path: g.path });
        g.origin = g.path;
        g.path = imported.path;
        g.lib = true;
        g.romId = imported.romId;
        let sig = null;
        try { sig = await invoke('detect_rom_system', { path: imported.path }); } catch { /* ignore */ }
        if (sig) g.sys = sig; else if (!g.sys) g.sys = detectSystem(imported.path);
        moved++;
      } catch (e) { console.warn('migrate failed', g.name, e); }
    }
  } finally { hideImport(); }

  if (moved) { save(); render(); }
}

/**
 * Fill in `romId` for games that were imported before the field existed.
 *
 * Quiet and unhurried on purpose: nothing on screen depends on it, hashing a
 * cartridge takes a few milliseconds, and a game that can't be read right now
 * simply keeps its turn for the next launch. The result is stored even when it
 * comes back empty (disc content, which has no useful CRC32) so the same files
 * aren't re-examined on every start.
 */
async function backfillRomIds() {
  if (!invoke) return;
  const pending = games.filter((g) => g.lib && g.path && !g.romId);
  if (!pending.length) return;

  let done = 0;
  for (const g of pending) {
    try {
      g.romId = await invoke('rom_crc32', { path: g.path });
      done++;
    } catch (e) { console.warn('rom_crc32 failed', g.name, e); }
  }
  if (done) save();
}

// ---------- Actions --------------------------------------------------------
function launch(game) {
  if (!game.sys) { alert('Сначала выбери консоль для этой игры.'); return; }
  location.href = `player.html?id=${encodeURIComponent(game.id)}`;
}
/** Every blob id this game owns: the two autosaves, the manual slot, slots 1..6. */
function blobIds(id) {
  return [id, id + '-a3', id + '-m', ...Array.from({ length: 6 }, (_, i) => `${id}-s${i + 1}`)];
}

function removeGame(id) {
  games = games.filter((g) => g.id !== id);
  save();
  if (invoke) {
    for (const sid of blobIds(id)) {
      invoke('delete_blob', { kind: 'save', id: sid });
      invoke('delete_blob', { kind: 'thumb', id: sid });
    }
    localStorage.removeItem('seg.saves.' + id);
    // Removing a game removes its files too — that is the other half of owning
    // the copy. A no-op for entries that were never imported (no such folder).
    invoke('delete_rom_dir', { id }).catch(() => { /* nothing stored for it */ });
  }
  render();
}
function setSystem(id, sys) {
  const g = games.find((x) => x.id === id);
  if (g) { g.sys = sys || null; save(); render(); }
}
async function setCover(id) {
  if (!invoke) return;
  const path = await invoke('pick_image');
  if (!path) return;
  const g = games.find((x) => x.id === id);
  if (g) { g.cover = path; save(); imgCache.delete(id); render(); }
}
async function resetSave(id) {
  if (!invoke) return;
  // Two autosave slots — slot 0 (blob id = gameId) is the "Авто · при выходе"
  // / 30-sec autosave, and 'a3' (blob id = gameId + '-a3') is the 3-minute
  // autosave that PSX uses instead. Clearing just slot 0 (the old body) left
  // the 3-minute save behind, so "Продолжить" on the card kept restoring from
  // it. No `window.confirm` — Tauri v2's WebView2 sometimes returns undefined
  // for it without showing a dialog, and a silent-return was the "reset
  // button does nothing" the user reported.
  const ids = [id, id + '-a3'];
  for (const sid of ids) {
    try {
      await invoke('delete_blob', { kind: 'save', id: sid });
      await invoke('delete_blob', { kind: 'thumb', id: sid });
    } catch { /* ignore — slot may not exist */ }
  }
  // Drop the auto-slot entries from the per-game meta, leave manual slots.
  try {
    const key = 'seg.saves.' + id;
    const m = JSON.parse(localStorage.getItem(key)) || {};
    delete m[0]; delete m['a3'];
    localStorage.setItem(key, JSON.stringify(m));
  } catch { /* ignore */ }
  imgCache.delete(id);
  render();
}

// ---------- Formatting -----------------------------------------------------
function formatRelative(ts) {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'только что';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин назад`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} ч назад`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d} дн назад`;
  return new Date(ts).toLocaleDateString('ru-RU');
}
function formatDuration(sec) {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return `${h} ч ${m % 60} мин`;
}

// ---------- Filters --------------------------------------------------------
/**
 * Библиотека в порядке «сначала новые». `games` хранится в порядке добавления
 * (новая запись всегда уходит в конец массива), поэтому достаточно перевернуть
 * — и работает это одинаково для игр с `addedAt` и для записей, добавленных до
 * появления этого поля.
 */
function byNewest() { return games.slice().reverse(); }
/**
 * Насколько «свежая» игра для вкладки «Недавние»: позднейшее из «добавили» и
 * «запускали». Только что импортированная игра — ровно то, что человек сейчас
 * собирается открыть, так что ждать первого запуска, чтобы её показать, незачем;
 * при этом запуск давно лежащей игры всё равно поднимает её над импортом.
 */
function recency(g) { return Math.max(g.lastPlayed || 0, g.addedAt || 0); }
function recentGames() {
  // Сортируем уже перевёрнутый список: у пачки игр, добавленных одним импортом,
  // отметки времени совпадают, и стабильная сортировка оставит их в том же
  // «сначала новые» порядке, что и во «Всех играх».
  return byNewest()
    .filter((g) => recency(g))
    .sort((a, b) => recency(b) - recency(a))
    .slice(0, RECENT_LIMIT);
}
function counts() {
  const c = { all: games.length, recent: recentGames().length };
  for (const g of games) if (g.sys) c[g.sys] = (c[g.sys] || 0) + 1;
  return c;
}
function renderFilters() {
  const c = counts();
  const rows = [];
  if (c.recent) rows.push(filterBtn('recent', '⏱ Недавние', '#f59e0b', c.recent, true));
  rows.push(filterBtn('all', 'Все игры', '#8a93a8', c.all));
  // Only surface consoles that actually have games — an empty section is noise
  // when the library is small, and a brand header with nothing under it reads as
  // broken. The active filter still gets pinned (even at 0) so a user who just
  // removed the last game of a system can see where they were.
  for (const brand of BRANDS) {
    const systems = Object.entries(SYSTEMS)
      .filter(([key, meta]) => meta.brand === brand && ((c[key] || 0) > 0 || activeFilter === key));
    if (!systems.length) continue;
    rows.push(`<div class="filter group-head">${brand}</div>`);
    for (const [key, meta] of systems) {
      rows.push(filterBtn(key, meta.label, meta.color, c[key] || 0));
    }
  }
  el.filters.innerHTML = rows.join('');
  el.filters.querySelectorAll('.filter[data-key]').forEach((b) => {
    b.onclick = () => { activeFilter = b.dataset.key; render(); };
  });
}
function filterBtn(key, label, color, count, noDot = false) {
  const active = activeFilter === key ? ' active' : '';
  const dot = noDot ? '' : `<span class="dot" style="background:${color || '#8a93a8'}"></span>`;
  return `<button class="filter${active}" data-key="${key}">${dot}<span>${label}</span><span class="count">${count}</span></button>`;
}

function visibleGames() {
  // Срез берём до поиска, иначе запрос вытянул бы в «Недавние» игру, которая в
  // восьмёрку последних не входит.
  const base = activeFilter === 'recent' ? recentGames() : byNewest();
  return base.filter((g) => {
    if (query && !g.name.toLowerCase().includes(query)) return false;
    if (activeFilter === 'all' || activeFilter === 'recent') return true;
    return g.sys === activeFilter;
  });
}

// ---------- Rendering ------------------------------------------------------
function glyphFor(sys) {
  const map = { nes: '🎮', snes: '🎮', n64: '🕹️', gb: '🟩', gba: '🎮', segaMD: '🔵', sega32x: '🔷', segaMS: '🟦', segaGG: '🟧' };
  return (sys && map[sys]) || '💾';
}

function render() {
  const token = ++renderToken;
  renderFilters();
  const list = visibleGames();
  const isEmpty = games.length === 0;
  el.empty.hidden = !isEmpty;
  el.grid.style.display = isEmpty ? 'none' : 'grid';

  el.grid.innerHTML = list.map(cardHtml).join('');

  el.grid.querySelectorAll('[data-play]').forEach((b) => {
    b.onclick = () => launch(games.find((g) => g.id === b.dataset.play));
  });
  el.grid.querySelectorAll('[data-remove]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); removeGame(b.dataset.remove); };
  });
  el.grid.querySelectorAll('[data-cover]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); setCover(b.dataset.cover); };
  });
  el.grid.querySelectorAll('[data-reset]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); resetSave(b.dataset.reset); };
  });
  el.grid.querySelectorAll('[data-sysfor]').forEach((s) => {
    s.onchange = () => setSystem(s.dataset.sysfor, s.value);
  });

  // Async: load cover art + save indicator for each visible card.
  if (invoke) list.forEach((g) => enhanceCard(g, token));
  // Independent of Tauri (it is a fetch of a bundled file), so it runs either way.
  list.forEach((g) => markHacks(g, token));
}

// Hack-catalogue verdicts, keyed on what they depend on: the game's file (its
// id) and the console it is tagged with, which the card lets the user change.
// The catalogues themselves are cached in hackmatch.js, so this only saves the
// filtering — but render() runs on every keystroke in the search box.
const hackCache = new Map();

/**
 * The patch badge, added once the catalogue for this console has been read.
 *
 * Deliberately not part of cardHtml: the answer needs a fetch, and a card that
 * pops a badge in a moment later is better than a grid that waits for one.
 */
async function markHacks(g, token) {
  const key = `${g.id}:${g.sys || ''}`;
  let st = hackCache.get(key);
  if (!st) {
    try { st = await hackStatus(g); } catch { return; }
    hackCache.set(key, st);
  }
  if (st.state === 'none' || token !== renderToken) return;

  const art = el.grid.querySelector(`.card[data-id="${g.id}"] .card-art`);
  if (!art || art.querySelector('.card-hack')) return;

  const ok = st.state === 'ok';
  const btn = document.createElement('button');
  btn.className = `card-hack${ok ? '' : ' warn'}`;
  btn.innerHTML = ok
    ? `<span class="card-hack-plus">＋</span>${st.n}`
    : '<span class="card-hack-plus">!</span>';
  btn.title = ok
    ? `Модификаций и переводов для этой копии: ${st.n}`
    : st.why === 'header'
      ? 'Модификации для этой игры есть, но ваш файл без заголовка iNES — нажмите, чтобы узнать подробности'
      : 'Модификации есть, но для другого дампа этой игры — нажмите, чтобы посмотреть какого';
  btn.onclick = (e) => {
    e.stopPropagation();
    // Installing a hack adds a library entry — but it is added to localStorage by
    // patches.js, so the in-memory `games` here is a version behind and redrawing
    // alone would show the same grid as before (which is why the new game only
    // turned up after a restart). Re-read, then redraw.
    openPatches(g, { onChange: () => { games = load(); render(); } });
  };
  art.appendChild(btn);
}

async function enhanceCard(g, token) {
  const card = el.grid.querySelector(`.card[data-id="${g.id}"]`);
  if (!card) return;

  // Save indicator
  try {
    const hasSave = await invoke('has_blob', { kind: 'save', id: g.id });
    if (token !== renderToken) return;
    if (hasSave) card.classList.add('has-save');
  } catch { /* ignore */ }

  // Cover: custom image first, then auto thumbnail from last play.
  try {
    let url = imgCache.get(g.id);
    if (!url) {
      if (g.cover) {
        const buf = await invoke('read_rom', { path: g.cover });
        const bytes = new Uint8Array(buf);
        if (bytes.length) url = URL.createObjectURL(new Blob([bytes]));
      } else if (await invoke('has_blob', { kind: 'thumb', id: g.id })) {
        const buf = await invoke('read_blob', { kind: 'thumb', id: g.id });
        const bytes = new Uint8Array(buf);
        if (bytes.length) url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      }
      if (url) imgCache.set(g.id, url);
    }
    if (url && token === renderToken) {
      const img = card.querySelector('.card-cover');
      if (img) { img.src = url; img.hidden = false; card.classList.add('has-cover'); }
    }
  } catch { /* ignore */ }
}

function cardHtml(g) {
  const meta = g.sys ? SYSTEMS[g.sys] : null;
  const color = meta ? meta.color : '#3a4256';
  const art = `linear-gradient(145deg, ${color}, ${shade(color, -38)})`;
  const badge = meta ? meta.label : '?';
  const savable = hasAutoSave(g.id);
  const sub = savable && g.lastPlayed ? formatRelative(g.lastPlayed) : '';
  const dur = formatDuration(g.playSeconds);

  const footer = meta
    ? `<button class="play-btn" data-play="${g.id}">▶ ${savable ? 'Продолжить' : 'Играть'}</button>`
    : `<select class="sys-select" data-sysfor="${g.id}">
         <option value="">— выбери консоль —</option>
         ${Object.entries(SYSTEMS).map(([k, m]) => `<option value="${k}"${k === g.sys ? ' selected' : ''}>${m.full}</option>`).join('')}
       </select>`;

  const metaLine = meta
    ? `<div class="card-meta">${escapeHtml(meta.full)}${dur ? ` · ${dur}` : ''}</div>`
    : `<div class="card-meta">Консоль не определена</div>`;

  return `<div class="card" data-id="${g.id}">
    <div class="card-art" style="background:${art}">
      <img class="card-cover" hidden alt="" />
      <span class="card-badge">${badge}</span>
      <span class="save-badge" title="Есть быстрое сохранение">💾</span>
      <div class="card-hover">
        <button class="mini" data-cover="${g.id}" title="Сменить обложку">🖼</button>
        <button class="mini reset" data-reset="${g.id}" title="Сбросить сохранение">⟲</button>
        <button class="mini" data-remove="${g.id}" title="Убрать из библиотеки">×</button>
      </div>
      <span class="card-glyph">${glyphFor(g.sys)}</span>
    </div>
    <div class="card-body">
      <div class="card-name">${escapeHtml(g.name)}</div>
      ${metaLine}
      <div class="card-foot">
        ${footer}
        ${sub ? `<div class="card-sub">${sub}</div>` : ''}
      </div>
    </div>
  </div>`;
}

// ---------- Helpers --------------------------------------------------------
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function shade(hex, percent) {
  const n = parseInt(hex.slice(1), 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const t = percent < 0 ? 0 : 255;
  const p = Math.abs(percent) / 100;
  r = Math.round((t - r) * p) + r;
  g = Math.round((t - g) * p) + g;
  b = Math.round((t - b) * p) + b;
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

// ---------- Wire up --------------------------------------------------------
el.addBtn.onclick = addRoms;
el.emptyAdd.onclick = addRoms;
el.search.oninput = () => { query = el.search.value.trim().toLowerCase(); render(); };

render();
// Migration first: it re-imports entries that predate the catalogue and gets
// their romId along the way, so the backfill afterwards only has the entries
// migration doesn't cover left to do.
migrateToLibrary().then(backfillRomIds);

// Pad navigation, for picking what to play. Live from the moment the screen
// opens — no game is running here, so nothing else wants the controller.
//
// Start launches. It is a separate button from A on purpose: A presses whatever
// the cursor is on (a filter, a cover button, the ✕), while Start always means
// "играть", from anywhere on the card.
function padStart() {
  // A modal owns the screen while it is open (netplay, update, the patch list).
  // Start there would launch a game from under it — or, with the cursor inside
  // the modal, throw focus out to the grid behind it.
  if (document.querySelector('.modal:not([hidden])')) return;
  const nav = window.__marinPadNav;
  const focused = nav && nav.focused;
  const card = focused && focused.closest ? focused.closest('.card') : null;
  const play = card && card.querySelector('[data-play]');
  if (play) { play.click(); return; }
  // Cursor isn't on a game yet (or nothing is focused at all): move it to the
  // first card rather than launch something the player never pointed at.
  const first = el.grid.querySelector('[data-play]');
  if (first && nav) nav.setFocus(first);
}
initPadNav({ root: document.body, onStart: padStart });
initEngineModal(SYSTEMS);
