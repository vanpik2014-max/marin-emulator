// ROM hacks and fan translations for a game — the "Модификации" modal of the
// library. ("Хак" is what the source data and this code call them; the panel
// says "модификация", which is the same thing said to someone who has never
// browsed romhacking.net.)
//
// Lives next to the cheat database because it is the same idea: a bundled
// catalogue (src/hackdb/<sys>.json.gz, built by tools/build-hackdb.mjs) filtered
// down to what applies to THIS game, one click to use it. The differences are
// where the interesting decisions are:
//
//   * A hack cannot be applied to a running game — it rewrites the ROM. So the
//     panel belongs to the library card and not to the cheat panel inside the
//     player: the action is "установить и запустить", which creates a separate
//     library entry and opens it. The original stays exactly as it was, and
//     because saves are keyed on the library entry's id, the hack gets its own
//     save slots for free.
//
//   * The catalogue has no name for a hack (see the header of build-hackdb.mjs).
//     A card is identified by its title screen and description instead, which
//     for a ROM hack is arguably the better label anyway.
//
//   * Matching is on CRC32, not on the file name — see hackmatch.js, which owns
//     that half and is shared with the library card's badge.

import { translateHack, registerHackDict } from './hack-i18n.js';
import {
  fetchHackAsset, loadCatalogue, romCrc, matchesFor, byDump, otherDumps,
} from './hackmatch.js';

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;
const STORE_KEY = 'seg.games';

let game = null;      // the library entry the modal was opened for
let onChange = null;  // told when a hack was installed, so the library can redraw
let db = null;
let rows = [];        // catalogue entries that apply to this game
let busy = false;
let el = null;

const MAX_ROWS = 200;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function uid() {
  return (crypto.randomUUID && crypto.randomUUID())
    || Date.now().toString(36) + Math.random().toString(36).slice(2);
}
function loadGames() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || []; } catch { return []; }
}

// The Russian descriptions (hackdb/ru.json.gz, built by tools/build-hack-ru.mjs).
// Fetched beside the catalogue and never waited on: the cards render in English
// and re-render once it lands, so a slow or failed fetch costs Russian text and
// nothing else.
let ruLoad = null;
function loadRuDict() {
  if (ruLoad) return ruLoad;
  ruLoad = fetchHackAsset('ru').then((obj) => {
    registerHackDict(obj);
    if (el && !el.modal.hidden) render();
  }).catch(() => {});
  return ruLoad;
}

/** Path of a patch inside its archive — verified for all 1371 NES entries. */
function entryPath(h) {
  return `${h.a.replace(/\.(zip|7z)$/i, '')}/${h.i}/${h.p}`;
}

/** Already installed as its own library entry? */
function installed(h) {
  return loadGames().some((g) => g.hackOf === game.id && g.hack && g.hack.i === h.i && g.hack.k === h.k);
}

// ---- rendering -------------------------------------------------------------

/**
 * The dump's file name, as something the player can click to copy and go search.
 * The name is what a search engine takes; the checksum next to it is only there
 * to be read back off the screen once the file is found — so the name is the
 * button and the checksum is prose.
 */
function nameHtml(name) {
  return `<button class="patch-name" data-copy="${esc(name)}"
    title="Скопировать название">${esc(name)}</button>`;
}

function crcHtml(crc) {
  return `<span class="patch-crc">CRC32 ${esc(crc)}</span>`;
}

const plural = (n, one, few, many) => (
  n % 10 === 1 && n % 100 !== 11 ? one
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many
);
const mods = (n) => `${n} ${plural(n, 'модификация', 'модификации', 'модификаций')}`;

/**
 * Which dump the list is for, said once above the cards instead of on each of
 * them. This is the line that answers "and what should I have downloaded?" — and
 * with a game the catalogue lists twice, it is also where the player finds out
 * that both listings are theirs.
 */
function dumpHtml(rows) {
  const dumps = byDump(rows);
  if (rows[0].fit === 'header') {
    const h = rows[0];
    return `<div class="patch-dump warn">
      Модификации собраны под ${nameHtml(h.r)} — файл с 16-байтовым заголовком
      iNES. В вашей копии заголовка нет: изменения легли бы со сдвигом на 16 байт
      и молча испортили игру. Нужен тот же ROM (${crcHtml(h.c)}), но в файле с
      заголовком — его добавляют почти все наборы дампов, кроме «headerless».
    </div>`;
  }

  const tail = rows.some((h) => h.fit === 'strip')
    ? '<div class="patch-note">Копир-заголовок вашего файла снимется при установке.</div>'
    : '';
  // More than one listing means the same ROM is in the catalogue twice, under two
  // dumping conventions, with different patches under each. Both work here, and
  // saying so is what explains where the extra cards came from.
  const many = dumps.length > 1
    ? `<div class="patch-note">Один и тот же ROM записан в каталоге дважды —
       по старому набору дампов и по новому. Модификации из обоих ставятся на вашу
       копию.</div>`
    : '';

  return `<div class="patch-dump">
    Ваша копия подходит${dumps.length > 1 ? ' под все записи каталога:' : ':'}
    ${dumps.map((d) => `<div class="patch-alt">${nameHtml(d.r)} · ${crcHtml(d.c)}
      · ${mods(d.n)}</div>`).join('')}
    ${many}${tail}
  </div>`;
}

/** Nothing matched: say what this copy IS, and which dump does have patches. */
function emptyHtml() {
  const id = (game && game.romId) || {};
  const crc = romCrc(id);
  if (!crc) {
    return `<div class="cheat-empty">Для этой игры каталог модификаций недоступен —
      контрольная сумма не посчитана (так бывает у дисковых игр).</div>`;
  }

  let out = `<div class="cheat-empty">Для этой копии модификаций нет.<br>Каталог
    опознаёт игру по контрольной сумме, так что дамп другого региона или другой
    ревизии сюда не попадёт.</div>
    <div class="patch-dump">Ваш файл: ${nameHtml(game.name)} · ${crcHtml(crc)}</div>`;

  // The catalogue stores the file name of every target dump, so when the player
  // has the wrong region it can name the right one instead of leaving them to
  // guess — which is the difference between "не нашлось" and a shopping list.
  const alts = otherDumps(db, game, []);
  if (alts.length) {
    out += '<div class="patch-dump">Модификации есть для других дампов этой игры:'
      + alts.map((a) => `<div class="patch-alt">${nameHtml(a.r)} · ${crcHtml(a.c)}
        · ${mods(a.n)}</div>`).join('')
      + '<div class="patch-note">Нажмите на имя, чтобы скопировать его для поиска —'
      + ' искать нужно как есть, а сумму сверить с той, что показана рядом.</div></div>';
  }
  return out;
}

function cardHtml(h, i) {
  const kind = h.k === 't' ? 'Перевод' : 'Модификация';
  const done = installed(h);

  let action;
  if (done) {
    action = '<span class="patch-tag">Установлен</span>';
  } else if (h.fit === 'header') {
    action = '<span class="patch-tag" title="Нужен дамп с заголовком iNES">Не тот файл</span>';
  } else {
    action = `<button class="btn btn-primary" data-install="${i}">Установить</button>`;
  }

  // The card clamps the description to three lines, so the tooltip is where a
  // long one is read in full — in the same language the card is showing. It used
  // to carry the English original instead, which read as an untranslated card to
  // anyone who hovered one.
  const ru = translateHack(h.d);
  const desc = ru || h.d || 'Без описания.';
  const full = ` title="${esc(desc)}"`;

  // `data-im` and not `src`: the title screens are fetched by loadShots() a few
  // at a time — see there for why the browser cannot be left to do it.
  return `<div class="patch-card">
    <img class="patch-shot" data-im="${esc(h.im)}" alt="" referrerpolicy="no-referrer">
    <div class="patch-info">
      <div class="patch-desc"${full}>${esc(desc)}</div>
      <div class="patch-meta">
        <span class="patch-tag ${h.k}">${kind}</span>
        <span>${esc(h.f.toUpperCase())}</span>
        <span class="patch-src">${esc((h.u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))}</span>
      </div>
    </div>
    <div class="patch-actions">${action}</div>
  </div>`;
}

// ---- title screens ---------------------------------------------------------
//
// The catalogue has no name for a hack, so the title screen is half of what
// identifies a card — and for a long while the arrangement here was a queue
// three wide against romhacking.net, because hotlinking a hundred images at once
// got some of them refused by Cloudflare.
//
// That stopped working entirely: the site now answers an INTERACTIVE Cloudflare
// challenge for every request, static images included (403, `cf-mitigated:
// challenge`), so the panel went from a few holes to no pictures at all. There
// is no request shape that gets around it, which is why the images now come from
// the Wayback Machine and go through Rust — hack_shot in hacks.rs caches each
// one on disk, so archive.org is asked for a given picture exactly once and the
// panel works offline afterwards. See the comment there.
//
// The queue stays, for a different reason than it was built for: not a rate
// limit now but a courtesy one, since archive.org is a donation-funded archive
// being asked for a hundred files by every player who opens this panel.
//
// A queue and not `loading="lazy"`, which sounds like the same idea and is not:
// lazy loading caps nothing, it only delays — a flick of the scroll wheel still
// fires a screenful of requests at once, which is the case that was failing.

const SHOT_PARALLEL = 3;
const SHOT_RETRY_MS = [800, 2600];
// An unreachable archive does not always fail, it stalls — and a stalled slot is
// a slot the rows behind it never get. Give up on one and move on.
const SHOT_TIMEOUT_MS = 12000;
// `id_` asks the archive for the capture's own bytes rather than its viewer
// chrome; the year is an anchor, not a requirement — the nearest capture wins,
// and 2023 is the one that dodges the captures made after Cloudflare closed the
// site (see SHOT_MIRRORS in hacks.rs). Only used without Tauri
// (tools/patches-preview.html); in the app the Rust side builds the same URL,
// sniffs what came back and caches it.
const SHOT_MIRROR = 'https://web.archive.org/web/2023id_/';

let shotQueue = [];
let shotActive = 0;

function pumpShots() {
  while (shotActive < SHOT_PARALLEL && shotQueue.length) {
    const img = shotQueue.shift();
    if (!img.isConnected || !img.dataset.im) continue; // list was re-rendered
    shotActive++;
    fetchShot(img);
  }
}

/**
 * The image's bytes as something assignable to `src`, or '' when there is no
 * copy to be had. Rejects only on a failure worth retrying.
 */
function shotSrc(url) {
  if (invoke) return invoke('hack_shot', { url });

  // No Tauri: the preview harness. Load it straight off the archive through a
  // probe, so a refusal is an error here rather than a broken image in the row.
  return new Promise((resolve, reject) => {
    const probe = new Image();
    probe.onload = () => resolve(probe.src);
    probe.onerror = () => reject(new Error('image'));
    probe.referrerPolicy = 'no-referrer';
    probe.src = SHOT_MIRROR + url;
  });
}

function fetchShot(img) {
  const url = img.dataset.im;
  const tries = +img.dataset.tries || 0;
  let settled = false;

  const finish = (src) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    shotActive--;
    if (src && img.isConnected) {
      img.src = src;
      img.classList.add('ready');
      delete img.dataset.im;
    } else if (src === '') {
      // Not in the archive either. Nothing to retry — the row keeps the
      // placeholder that .patch-shot draws underneath.
      img.classList.add('missing');
    } else if (tries < SHOT_RETRY_MS.length && img.isConnected) {
      img.dataset.tries = tries + 1;
      // Back of the queue, after a pause: the rows still waiting are more
      // likely to succeed than the one that just got turned away.
      setTimeout(() => { shotQueue.push(img); pumpShots(); }, SHOT_RETRY_MS[tries]);
    } else {
      img.classList.add('missing');
    }
    pumpShots();
  };

  // A request that timed out is left to finish on its own — `settled` makes its
  // late resolution a no-op.
  const timer = setTimeout(() => finish(null), SHOT_TIMEOUT_MS);
  shotSrc(url).then((src) => finish(src || ''), () => finish(null));
}

/** Queue every rendered row's title screen, top of the list first. */
function loadShots() {
  shotQueue = [...el.body.querySelectorAll('img.patch-shot[data-im]')];
  pumpShots();
}

function render() {
  const q = el.search.value.trim().toLowerCase();
  // Searched in both languages: the card may be showing Russian while the player
  // types an English title, or the other way round.
  const hits = q
    ? rows.filter((h) => `${translateHack(h.d) || ''} ${h.d}`.toLowerCase().includes(q))
    : rows;

  if (!rows.length) {
    el.body.innerHTML = emptyHtml();
    el.hint.textContent = db ? `В каталоге ${mods(db.count)} для этой консоли.` : '';
    wireCrc();
    return;
  }

  el.body.innerHTML = dumpHtml(rows) + (hits.length
    ? hits.slice(0, MAX_ROWS).map((h) => cardHtml(h, rows.indexOf(h))).join('')
    : '<div class="cheat-empty">Ничего не нашлось.</div>');

  el.body.querySelectorAll('[data-install]').forEach((b) => {
    b.onclick = () => install(rows[+b.dataset.install], b);
  });
  wireCrc();
  loadShots();

  el.hint.textContent = 'Модификация ставится отдельной игрой — оригинал и его сохранения остаются на месте.';
}

/** Dump names are for pasting into a search — so make them copy on click. */
function wireCrc() {
  el.body.querySelectorAll('[data-copy]').forEach((b) => {
    b.onclick = async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy);
        const was = b.textContent;
        b.textContent = 'Скопировано';
        setTimeout(() => { b.textContent = was; }, 1200);
      } catch { /* clipboard denied — the value is on screen anyway */ }
    };
  });
}

// ---- installing ------------------------------------------------------------

/** Say something in the hint line, brightened, for a few seconds. */
function note(msg) {
  el.hint.textContent = msg;
  el.hint.classList.add('ok');
  setTimeout(() => el.hint.classList.remove('ok'), 6000);
}

/**
 * Download the patch, copy the ROM, patch the copy and add it to the library.
 *
 * It is NOT launched afterwards: the panel lists a hundred-odd hacks and picking
 * one is browsing, not choosing what to play — being thrown into the game after
 * every install would end the browsing. The new entry appears in the grid behind
 * the modal (that is what `onChange` is for) and is started from there like any
 * other game.
 *
 * The copy comes from `import_rom`, the same command the library uses, so the
 * new entry owns its files and `delete_rom_dir` cleans them up when it is
 * removed. On any failure the half-made folder is removed rather than left for
 * the library to show as a game that cannot boot.
 */
async function install(h, btn) {
  if (busy || !invoke) return;
  busy = true;
  const label = btn.textContent;
  btn.disabled = true;

  let newId = null;
  let unlisten = null;
  try {
    // The first install for a system pulls the whole archive (17.5 MB for NES,
    // 67 MB for SNES hacks), which is long enough that a static label looks like
    // a hang. Later installs hit the cache and emit nothing at all — which is
    // why a .7z starts at "Распаковываю…": its solid block costs ~3 s to inflate
    // whether or not anything was downloaded, and that is the step the player is
    // actually waiting on.
    const slow = /\.7z$/i.test(h.a);
    btn.textContent = slow ? 'Распаковываю…' : 'Скачиваю…';
    const listen = tauri && tauri.event && tauri.event.listen;
    if (listen) {
      unlisten = await listen('hack://progress', (ev) => {
        const p = ev.payload || {};
        if (!p.total) return;
        btn.textContent = p.downloaded >= p.total
          ? 'Распаковываю…'
          : `Скачиваю ${Math.round((p.downloaded / p.total) * 100)}%`;
      });
    }

    const patch = await invoke('hack_fetch', {
      archive: h.a, entry: entryPath(h), crc: h.pc,
    });
    if (unlisten) { unlisten(); unlisten = null; }

    btn.textContent = 'Ставлю…';
    newId = uid();
    const imported = await invoke('import_rom', { id: newId, path: game.path });
    // `prepare` is decided by WHICH checksum matched (see keyForms), so the copy
    // is reshaped into exactly the file this patch was cut against. `id` is what
    // lets the backend refuse to write anywhere but this new entry's own folder.
    await invoke('hack_apply', {
      id: newId, rom: imported.path, patch, prepare: h.fit,
    });

    const games = loadGames();
    const name = `${game.name} · ${h.k === 't' ? 'перевод' : 'модификация'} #${h.i}`;
    games.push({
      id: newId,
      name,
      path: imported.path,
      lib: true,
      sys: game.sys,
      // Такая же отметка, как у обычного импорта: пропатченная копия — тоже
      // только что добавленная игра, и место ей в начале списка.
      addedAt: Date.now(),
      // Where it came from, so the card can say so and the same hack is not
      // offered twice.
      hackOf: game.id,
      hack: { i: h.i, k: h.k, u: h.u },
      // The ROM changed under it, so the imported CRC32 is stale by now.
      romId: await invoke('rom_crc32', { path: imported.path }),
    });
    localStorage.setItem(STORE_KEY, JSON.stringify(games));

    // Swap the button in place rather than re-rendering the list: a re-render
    // would throw the scroll position back to the top of a hundred cards, and
    // "Установлен" is the only thing about this row that changed.
    const done = document.createElement('span');
    done.className = 'patch-tag';
    done.textContent = 'Установлен';
    btn.replaceWith(done);
    note(`Готово: «${name}» — в библиотеке.`);
    if (onChange) onChange();
  } catch (e) {
    console.warn('hack install failed', e);
    if (newId) invoke('delete_rom_dir', { id: newId }).catch(() => {});
    btn.disabled = false;
    btn.textContent = label;
    note(String(e && e.message ? e.message : e));
  } finally {
    if (unlisten) unlisten();
    busy = false;
  }
}

// ---- modal plumbing --------------------------------------------------------

export function closePatches() {
  if (el) el.modal.hidden = true;
  onChange = null;
  // Nothing on screen is waiting for them any more, and a closed panel has no
  // business holding a share of the connection budget.
  shotQueue = [];
}

function onKey(ev) {
  if (ev.key !== 'Escape' || !el || el.modal.hidden) return;
  ev.preventDefault();
  ev.stopImmediatePropagation();
  // Esc out of the search field first — it keeps what was typed and leaves the
  // list where it is, which is what a second Esc is then free to close.
  if (document.activeElement === el.search) { el.search.blur(); return; }
  closePatches();
}

/** Grab the modal's elements and wire it up. Idempotent — first open only. */
function ensureUi() {
  if (el) return !!el.modal;
  el = {
    modal: document.getElementById('patchModal'),
    body: document.getElementById('patchBody'),
    search: document.getElementById('patchSearch'),
    hint: document.getElementById('patchHint'),
    title: document.getElementById('patchTitle'),
  };
  if (!el.modal) { el = null; return false; }
  el.search.oninput = render;
  document.getElementById('patchClose').onclick = closePatches;
  el.modal.addEventListener('click', (e) => { if (e.target === el.modal) closePatches(); });
  window.addEventListener('keydown', onKey, true);
  return true;
}

/**
 * Open the panel for one library entry.
 *
 * @param {{id:string,sys:string,name:string,path:string,romId?:object}} entry
 * @param {{onChange?:Function}} [hooks] `onChange` fires once a hack has been
 *   installed, so the library can redraw — it is a new entry in the grid.
 */
export async function openPatches(entry, hooks) {
  if (!ensureUi()) return;
  game = entry;
  onChange = hooks && hooks.onChange;

  el.modal.hidden = false;
  el.title.textContent = entry.name;
  el.search.value = '';
  el.body.innerHTML = '<div class="cheat-empty">Загружаем каталог…</div>';
  el.hint.textContent = '';
  rows = [];
  db = null;

  loadRuDict();
  db = await loadCatalogue(game.sys);
  if (!db) {
    el.body.innerHTML = '<div class="cheat-empty">Для этой консоли каталога модификаций нет.</div>';
    el.hint.textContent = '';
    return;
  }
  rows = matchesFor(db, game);
  // Translations first (they are what most players come here for), then by
  // catalogue id so the list is the same on every open.
  rows.sort((a, b) => (a.k === b.k ? a.i - b.i : a.k < b.k ? 1 : -1));
  render();
}
