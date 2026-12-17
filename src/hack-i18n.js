// Russian text for the ROM-hack catalogue's descriptions (hackdb/).
//
// The cheat panel's problem was a corpus of tens of thousands of formulaic
// phrases, so cheat-i18n.js templateizes them and translates by pattern. This
// one is the opposite: 2 465 descriptions of free prose, each written once by a
// different person on romhacking.net, median 164 characters. Nothing recurs, so
// there is no pattern to exploit — every description is translated whole, by
// hand, and looked up by its own text.
//
//   Source of truth   tools/hack-ru/*.tsv   (english<TAB>русский)
//   Compiled by       tools/build-hack-ru.mjs
//   Shipped as        src/hackdb/ru.json.gz, fetched when the panel opens
//
// Lookup is on a hash of the description, not on the description itself: the key
// is what every entry costs in the shipped file, and 10 hex characters beat 164
// bytes of English. `hackKey` is exported so the build computes keys with the
// exact function the runtime looks them up with.
//
// The hash also decides what happens when the catalogue is rebuilt and a
// description changes: the key changes with it, the lookup misses, and the card
// falls back to English. That is the failure everyone wants — a stale Russian
// text under a rewritten English one would be undetectable.

/**
 * Normalised form a key is computed over. Typographic punctuation is folded
 * because the source data is inconsistent about it — the same sentence arrives
 * with ’ in one entry and ' in another, and a key that changed with the quote
 * style would strand translations for no reason.
 */
function norm(desc) {
  return String(desc == null ? '' : desc)
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** FNV-1a, 32 bits. Two runs with different offset bases give the 40-bit key. */
function fnv(s, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Dictionary key for one description, or '' when there is nothing to key on.
 *
 * 40 bits for 2 465 entries puts the odds of any two colliding at about three in
 * a million — and the build checks for collisions outright, so the estimate is
 * not what the correctness rests on.
 */
export function hackKey(desc) {
  const s = norm(desc);
  if (!s) return '';
  return fnv(s, 0x811c9dc5).toString(16).padStart(8, '0')
    + (fnv(s, 0x01000193) & 0xff).toString(16).padStart(2, '0');
}

// The compiled dictionary, once patches.js has fetched it. Null until then, and
// after any failed fetch — the panel then shows the English it always had.
let DICT = null;

/** Install the compiled dictionary (hackdb/ru.json.gz). Idempotent. */
export function registerHackDict(obj) {
  DICT = obj && typeof obj === 'object' ? obj : null;
}

const own = Object.prototype.hasOwnProperty;

/**
 * Russian text for a description, or null when it is not translated yet (the
 * caller keeps the English original — a half-translated card is worse than an
 * English one).
 */
export function translateHack(desc) {
  if (!DICT) return null;
  const key = hackKey(desc);
  if (!key || !own.call(DICT, key)) return null;
  const ru = DICT[key];
  return typeof ru === 'string' && ru ? ru : null;
}
