// Export and import of save progress as a single `.marinsave` file — the JS
// half of src-tauri/src/transfer.rs, shared by the library (app.js) and the
// in-game save panel (saves.js).
//
// The whole design turns on one fact: a game's id is a random UUID minted when
// the ROM was added (app.js `uid()`), so the SAME game has a different id in
// every install. Saves therefore travel with a manifest describing the game —
// name, console, ROM size and a hash of its first 4 MiB — and coming back in
// they are matched against the local library:
//
//   exact  the ROM fingerprint matches      -> preselected, nothing to decide
//   near   only the name and console match  -> preselected, but flagged as a
//          different dump (a state from another revision usually won't load)
//   none   nothing matched                  -> the user picks a game or skips
//
// Nothing is ever written without the mapping screen being shown, because
// importing onto the wrong game silently destroys the save that was there.

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;

/** Cached ROM fingerprints, so a 700 MB PS1 rip is hashed once, not per import. */
const PRINT_KEY = 'seg.romprints';

const readJson = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
};
const writeJson = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* quota — non-fatal */ }
};

/** Per-slot timestamps, the same `seg.saves.<id>` shape saves.js writes. */
const timesKey = (id) => 'seg.saves.' + id;
function readTimes(id) {
  const meta = readJson(timesKey(id), {});
  const out = {};
  for (const [slot, v] of Object.entries(meta)) {
    if (v && typeof v.time === 'number') out[slot] = v.time;
  }
  return out;
}
/** Merge imported timestamps into a game's meta without touching other slots. */
function mergeTimes(id, times) {
  const meta = readJson(timesKey(id), {});
  for (const [slot, time] of Object.entries(times || {})) meta[slot] = { time };
  writeJson(timesKey(id), meta);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

/**
 * A game name reduced to what two dumps of the same title have in common:
 * no extension, no `(USA)` / `[!]` tags, no punctuation. Used only as the
 * fallback match when the ROM fingerprints differ.
 */
const normName = (s) => String(s || '')
  .toLowerCase()
  .replace(/\.[a-z0-9]{2,4}$/, '')
  .replace(/[([][^)\]]*[)\]]/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const plural = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
};
const slotsWord = (n) => `${n} ${plural(n, 'слот', 'слота', 'слотов')}`;
const gamesWord = (n) => `${n} ${plural(n, 'игра', 'игры', 'игр')}`;
const cardsWord = (n) => `${n} ${plural(n, 'карта', 'карты', 'карт')} памяти`;

function humanBytes(n) {
  if (!n) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Slot key -> the label the save panel shows, so both screens agree. */
const SLOT_LABEL = { 0: 'Авто', a3: 'Авто · 3 мин', m: 'Ручное' };
const slotLabel = (s) => SLOT_LABEL[s] || 'Слот ' + String(s).replace(/^s/, '');

/** A file name that says what is inside without needing the manifest open. */
function bundleName(label) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const safe = String(label || 'MARIN').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60);
  return `${safe} — сохранения ${stamp}.marinsave`;
}

// ---- ROM fingerprints ------------------------------------------------------

/**
 * Fingerprint one library game, caching by ROM path: the cache is keyed on the
 * path it was computed from, so replacing a game's file invalidates it.
 */
async function fingerprint(game, cache) {
  if (!game || !game.path) return null;
  const hit = cache[game.id];
  if (hit && hit.path === game.path) return hit;
  try {
    const fp = await invoke('rom_fingerprint', { path: game.path });
    cache[game.id] = { ...fp, path: game.path };
    return cache[game.id];
  } catch {
    return null; // ROM moved or unreadable — name matching still works
  }
}

// ---- the modal shell -------------------------------------------------------
// Built in JS rather than in both index.html and player.html: the two pages
// share styles.css but no markup, and duplicating a dialog is how the two
// copies drift apart. In the player it mounts inside #stage so it survives
// fullscreen (which fullscreens #stage, not the document).

let overlay = null, cardEl = null, escHandler = null;

function ensureOverlay() {
  if (overlay) return overlay;
  overlay = document.createElement('div');
  overlay.className = 'xfer-overlay';
  overlay.hidden = true;
  cardEl = document.createElement('div');
  cardEl.className = 'xfer-card';
  overlay.appendChild(cardEl);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeDialog(); });
  (document.getElementById('stage') || document.body).appendChild(overlay);
  return overlay;
}

/**
 * True while the transfer dialog is up. Panels that own a global Escape
 * handler ask this before acting: saves.js registers its capture-phase handler
 * at startup, so it would otherwise swallow the key first and close the panel
 * out from under this dialog.
 */
export const isTransferOpen = () => !!overlay && !overlay.hidden;

function closeDialog() {
  if (!overlay) return;
  overlay.hidden = true;
  cardEl.innerHTML = '';
  if (escHandler) { window.removeEventListener('keydown', escHandler, true); escHandler = null; }
  if (closeDialog.onClose) { const fn = closeDialog.onClose; closeDialog.onClose = null; fn(); }
}

/**
 * Show `html` in the shared modal and resolve once the dialog is dismissed.
 * `wire` receives the card element and a `done(value)` callback.
 */
function showDialog(html, wire) {
  ensureOverlay();
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      closeDialog.onClose = null;
      closeDialog();
      resolve(value);
    };
    closeDialog.onClose = () => { if (!settled) { settled = true; resolve(null); } };
    cardEl.innerHTML = html;
    overlay.hidden = false;
    escHandler = (ev) => {
      if (ev.key !== 'Escape' || overlay.hidden) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      done(null);
    };
    window.addEventListener('keydown', escHandler, true);
    cardEl.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => done(null); });
    wire(cardEl, done);
  });
}

// ---- export ----------------------------------------------------------------

/** Build the payload transfer.rs expects for one library game. */
const exportPayload = (game, cards) => ({
  id: game.id,
  name: game.name || 'Без названия',
  sys: game.sys || null,
  romPath: game.path || null,
  times: readTimes(game.id),
  cards: !!cards,
});

async function runExport(payload, label, toast) {
  const dest = await invoke('pick_save_bundle_dest', { name: bundleName(label) });
  if (!dest) return null;
  const res = await invoke('export_saves', { games: payload, dest });
  const bits = [gamesWord(res.games), slotsWord(res.slots)];
  if (res.cards) bits.push(cardsWord(res.cards));
  toast?.(`💾 Выгружено: ${bits.join(', ')} · ${humanBytes(res.bytes)}`);
  return res;
}

/**
 * Export one game's slots straight to a file — no picker screen, there is
 * nothing to choose. Called from the in-game save panel.
 */
export async function exportGameSaves(game, { toast } = {}) {
  if (!invoke || !game) return null;
  try {
    return await runExport([exportPayload(game, true)], game.name, toast);
  } catch (err) {
    console.warn('exportGameSaves failed', err);
    toast?.('Ошибка экспорта: ' + (err?.message || err));
    return null;
  }
}

// ---- import ----------------------------------------------------------------

/**
 * Decide, for every game in the bundle, which local game it should land on.
 * Returns one row per bundle entry with the proposed target and how sure we
 * are about it.
 */
async function matchBundle(manifest, games) {
  const cache = readJson(PRINT_KEY, {});
  const rows = [];
  for (let i = 0; i < manifest.games.length; i++) {
    const rec = manifest.games[i];
    // Only same-console games can be a match, and hashing is the expensive
    // part — so the candidate set is narrowed before any ROM is read. An entry
    // with no console recorded falls back to the whole library.
    const pool = games.filter((g) => !rec.sys || !g.sys || g.sys === rec.sys);
    let target = null, how = 'none';
    if (rec.rom && rec.rom.hash) {
      for (const g of pool) {
        const fp = await fingerprint(g, cache);
        if (fp && fp.hash === rec.rom.hash && fp.size === rec.rom.size) { target = g; how = 'exact'; break; }
      }
    }
    if (!target) {
      const want = normName(rec.name);
      const byName = want && pool.find((g) => normName(g.name) === want);
      if (byName) { target = byName; how = 'near'; }
    }
    rows.push({ index: i, rec, target, how });
  }
  // Drop entries for games that have left the library, so the cache tracks it
  // instead of growing for the life of the install.
  const live = {};
  for (const g of games) if (cache[g.id]) live[g.id] = cache[g.id];
  writeJson(PRINT_KEY, live);
  return rows;
}

const HOW_TEXT = {
  exact: ['xfer-ok', '✓ игра найдена'],
  near: ['xfer-warn', '~ похоже по названию, но файл игры другой'],
  none: ['xfer-none', 'выберите игру вручную'],
};

function importRowHtml(row, games, present) {
  const { rec, target, how } = row;
  const [cls, text] = HOW_TEXT[how];
  const options = [`<option value="">— пропустить —</option>`]
    .concat(games.map((g) => `<option value="${esc(g.id)}"${target && g.id === target.id ? ' selected' : ''}>${esc(g.name)}</option>`))
    .join('');
  const slots = rec.slots.map((s) => slotLabel(s.slot)).join(', ');
  const has = target ? (present[target.id] || []).length : 0;
  return `
    <div class="xfer-row xfer-imp" data-row="${row.index}">
      <div class="xfer-row-main">
        <div class="xfer-row-name">${esc(rec.name)}</div>
        <div class="xfer-row-note">${esc(rec.sys || 'система не указана')} · ${slotsWord(rec.slots.length)}${rec.cards.length ? ' · ' + cardsWord(rec.cards.length) : ''}</div>
        <div class="xfer-row-note xfer-slots">${esc(slots)}</div>
      </div>
      <div class="xfer-row-pick">
        <div class="xfer-status ${cls}" data-status>${text}</div>
        <select class="tool-select xfer-select" data-target>${options}</select>
        <div class="xfer-warn xfer-overwrite" data-overwrite ${has ? '' : 'hidden'}>Перезапишет ${slotsWord(has)} этой игры</div>
        ${rec.cards.length ? `<label class="xfer-check xfer-check-sm"><input type="checkbox" data-cards checked /><span>карты памяти</span></label>` : ''}
      </div>
    </div>`;
}

/**
 * Full import flow: pick a file, read its manifest, let the user map every
 * entry onto a library game, then apply. `games` is the library array;
 * `onDone` runs after a successful import so the caller can repaint.
 */
export async function importSaves(games, { toast, onDone } = {}) {
  if (!invoke) return null;
  let path, manifest;
  try {
    path = await invoke('pick_save_bundle');
    if (!path) return null;
    manifest = await invoke('scan_save_bundle', { path });
  } catch (err) {
    console.warn('scan_save_bundle failed', err);
    toast?.(String(err?.message || err));
    return null;
  }
  if (!manifest.games || !manifest.games.length) {
    toast?.('В файле нет сохранений');
    return null;
  }
  if (!games.length) {
    toast?.('Сначала добавьте игры в библиотеку — сохранениям некуда лечь');
    return null;
  }

  let present = {};
  try { present = await invoke('saved_slots', { ids: games.map((g) => g.id) }); } catch { /* advisory only */ }

  const rows = await matchBundle(manifest, games);
  const when = manifest.created ? new Date(manifest.created).toLocaleDateString('ru-RU') : '';
  const html = `
    <div class="xfer-head">
      <div class="xfer-title">Импорт сохранений</div>
      <button class="ctl-close" data-close title="Закрыть">✕</button>
    </div>
    <div class="xfer-sub">В файле ${gamesWord(manifest.games.length)}${when ? ` · создан ${esc(when)}` : ''}. Проверьте, куда всё ляжет — импорт перезаписывает слоты выбранной игры.</div>
    <div class="xfer-list">${rows.map((r) => importRowHtml(r, games, present)).join('')}</div>
    <div class="ctl-hint">Сохранение состояния привязано к ядру эмулятора: снимок от другого дампа или другой версии ядра может не загрузиться. Слоты, которые вы не трогаете, остаются на месте.</div>
    <div class="xfer-foot">
      <div class="ctl-hint" id="xferCount"></div>
      <div class="xfer-btns">
        <button class="btn" data-close>Отмена</button>
        <button class="btn btn-primary" id="xferGo">Импортировать</button>
      </div>
    </div>`;

  const mapping = await showDialog(html, (root, done) => {
    const rowEls = [...root.querySelectorAll('[data-row]')];
    const count = root.querySelector('#xferCount');
    const go = root.querySelector('#xferGo');
    const collect = () => rowEls.map((el) => {
      const id = el.querySelector('[data-target]').value;
      if (!id) return null;
      const cardsBox = el.querySelector('[data-cards]');
      const game = games.find((g) => g.id === id);
      return {
        index: +el.dataset.row,
        targetId: id,
        romPath: game?.path || null,
        cards: !!(cardsBox && cardsBox.checked),
      };
    }).filter(Boolean);
    const refresh = () => {
      // Both the overwrite note and the match status describe the CURRENT
      // selection, so they are recomputed on every change — leaving "✓ игра
      // найдена" next to a game the user just picked by hand would vouch for a
      // match nobody made.
      for (const el of rowEls) {
        const row = rows[+el.dataset.row];
        const id = el.querySelector('[data-target]').value;
        const note = el.querySelector('[data-overwrite]');
        const n = id ? (present[id] || []).length : 0;
        note.hidden = !n;
        note.textContent = `Перезапишет ${slotsWord(n)} этой игры`;
        const status = el.querySelector('[data-status]');
        const [cls, text] = !id
          ? ['xfer-none', 'выберите игру вручную']
          : (row.target && id === row.target.id ? HOW_TEXT[row.how] : ['xfer-none', 'выбрано вручную']);
        status.className = 'xfer-status ' + cls;
        status.textContent = text;
      }
      const n = collect().length;
      count.textContent = n ? `Будет перенесено: ${gamesWord(n)}` : 'Ничего не выбрано';
      go.disabled = !n;
    };
    rowEls.forEach((el) => { el.querySelector('[data-target]').onchange = refresh; });
    refresh();
    go.onclick = () => done(collect());
  });
  if (!mapping || !mapping.length) return null;

  try {
    const res = await invoke('import_saves', { path, mapping });
    for (const g of res.games) mergeTimes(g.targetId, g.times);
    const bits = [gamesWord(res.games.length), slotsWord(res.slots)];
    if (res.cards) bits.push(cardsWord(res.cards));
    toast?.(`📂 Перенесено: ${bits.join(', ')}`);
    if (res.skipped.length) {
      console.warn('import_saves skipped:', res.skipped);
      toast?.(`Не удалось перенести: ${res.skipped.length} — подробности в консоли`);
    }
    onDone?.(res);
    return res;
  } catch (err) {
    console.warn('import_saves failed', err);
    toast?.('Ошибка импорта: ' + (err?.message || err));
    return null;
  }
}

// ---- raw memory cards ------------------------------------------------------
// A PS1 memory card is portable in a way a save state is not — the same file
// opens in DuckStation or any libretro frontend — so it moves on its own, with
// no MARIN wrapper around it.

export async function exportMemoryCard(game, { toast } = {}) {
  if (!invoke || !game?.path) return null;
  let cards = [];
  try { cards = await invoke('list_memory_cards', { romPath: game.path }); } catch { /* none */ }
  if (!cards.length) {
    toast?.('У этой игры пока нет карты памяти');
    return null;
  }
  // One card is the normal case; only ask when there is genuinely a choice.
  let card = cards[0];
  if (cards.length > 1) {
    const html = `
      <div class="xfer-head">
        <div class="xfer-title">Какую карту сохранить?</div>
        <button class="ctl-close" data-close title="Закрыть">✕</button>
      </div>
      <div class="xfer-list">
        ${cards.map((c, i) => `<button class="btn xfer-pick-btn" data-card="${i}">${esc(c.name)} · ${humanBytes(c.bytes)}</button>`).join('')}
      </div>`;
    const picked = await showDialog(html, (root, done) => {
      root.querySelectorAll('[data-card]').forEach((b) => {
        b.onclick = () => done(cards[+b.dataset.card]);
      });
    });
    if (!picked) return null;
    card = picked;
  }
  try {
    const dest = await invoke('pick_memory_card_dest', { name: card.name });
    if (!dest) return null;
    await invoke('export_memory_card', { name: card.name, dir: card.dir, dest });
    toast?.('💾 Карта памяти сохранена');
    return dest;
  } catch (err) {
    console.warn('exportMemoryCard failed', err);
    toast?.('Ошибка: ' + (err?.message || err));
    return null;
  }
}

export async function importMemoryCard(game, { toast } = {}) {
  if (!invoke || !game?.path) return null;
  try {
    const src = await invoke('pick_memory_card');
    if (!src) return null;
    const name = await invoke('import_memory_card', { romPath: game.path, src, slot: null });
    toast?.(`📂 Карта памяти подставлена как ${name} — перезапустите игру`);
    return name;
  } catch (err) {
    console.warn('importMemoryCard failed', err);
    toast?.('Ошибка: ' + (err?.message || err));
    return null;
  }
}

/**
 * The two directions a memory card can move, behind one button — the save
 * panel has no room for a pair, and the choice is clearer spelled out than
 * hidden in two similar-looking icons.
 */
export async function memoryCardMenu(game, opts = {}) {
  if (!invoke || !game?.path) return null;
  let cards = [];
  try { cards = await invoke('list_memory_cards', { romPath: game.path }); } catch { /* none yet */ }
  const total = cards.reduce((n, c) => n + c.bytes, 0);
  const html = `
    <div class="xfer-head">
      <div class="xfer-title">Карта памяти</div>
      <button class="ctl-close" data-close title="Закрыть">✕</button>
    </div>
    <div class="xfer-sub">
      ${cards.length
        ? `Сейчас у игры ${cardsWord(cards.length)} · ${humanBytes(total)}.`
        : 'У этой игры пока нет карты памяти — она появится, когда игра запишет на неё сохранение.'}
      Формат <b>.srm</b> понимают DuckStation и другие libretro-эмуляторы.
    </div>
    <div class="xfer-list">
      <button class="btn xfer-pick-btn" id="cardOut" ${cards.length ? '' : 'disabled'}>⬆ Сохранить карту в файл</button>
      <button class="btn xfer-pick-btn" id="cardIn">⬇ Подставить карту из файла</button>
    </div>
    <div class="ctl-hint">Подставленная карта читается ядром при запуске игры — если игра уже идёт, перезапустите её.</div>`;

  const action = await showDialog(html, (root, done) => {
    root.querySelector('#cardOut').onclick = () => done('out');
    root.querySelector('#cardIn').onclick = () => done('in');
  });
  if (action === 'out') return exportMemoryCard(game, opts);
  if (action === 'in') return importMemoryCard(game, opts);
  return null;
}

/** True when a game can have memory cards at all (native-core systems). */
export const supportsMemoryCards = (sys) => sys === 'psx';
