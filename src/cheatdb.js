// Shared helpers for the bundled cheat database (see tools/build-cheatdb.mjs).
// Imported by BOTH the browser (cheats.js) and the Node build script, so keep it
// free of DOM/Node specifics at module scope.

// Which libretro-database cht/ folders feed each MARIN system key (systems.js).
// A couple of systems merge two folders: MARIN treats gb/gbc as one console and
// accepts .fds under `nes`, exactly as SYSTEMS.exts declares.
export const CHT_DIRS = {
  nes: ['Nintendo - Nintendo Entertainment System', 'Nintendo - Family Computer Disk System'],
  snes: ['Nintendo - Super Nintendo Entertainment System'],
  n64: ['Nintendo - Nintendo 64'],
  gb: ['Nintendo - Game Boy', 'Nintendo - Game Boy Color'],
  gba: ['Nintendo - Game Boy Advance'],
  segaMD: ['Sega - Mega Drive - Genesis'],
  sega32x: ['Sega - 32X'],
  segaMS: ['Sega - Master System - Mark III'],
  segaGG: ['Sega - Game Gear'],
  psx: ['Sony - PlayStation'],
};

/**
 * Match key for a ROM/database title. Library names come from the user's file
 * name (app.js: baseName of the path), database names follow No-Intro, so the
 * key has to survive region tags, dump flags, punctuation and the No-Intro
 * trailing-article convention:
 *   "The Legend of Zelda - A Link to the Past (USA) [!]"  ┐
 *   "Legend of Zelda, The - A Link to the Past (USA)"     ┴─> legendofzeldaalinktothepast
 * Returns '' when nothing identifying is left (caller must fall back to search).
 */
/** Fetch and parse one gzipped JSON asset out of cheatdb/.
 *
 *  Lives here rather than in cheats.js because the catalogue has a second
 *  consumer now: rumble-mem.js mines the same file for RAM addresses. Whether
 *  the asset handler inflates for us depends on the Content-Encoding it chooses
 *  to send, so sniff the gzip magic rather than assume either way. */
export async function fetchCheatAsset(file) {
  const res = await fetch(`./cheatdb/${file}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function normalizeTitle(name) {
  let s = String(name || '');
  s = s.replace(/\.[a-z0-9]{1,4}$/i, '');      // extension, if any
  s = s.replace(/\([^()]*\)|\[[^\]]*\]/g, ' '); // (USA, Europe), (Code Breaker), [!]
  s = s.toLowerCase();
  s = s.replace(/&/g, ' and ');
  s = s.replace(/\s+/g, ' ').trim();
  // No-Intro moves the article to the end of the title, or of a sub-title:
  // "Legend of Zelda, The - Oracle of Ages". Drop it in either position.
  s = s.replace(/,\s*(the|a|an)\b/g, '');
  s = s.replace(/^(the|a|an)\s+/, '');
  const key = s.replace(/[^a-z0-9]/g, '');
  // A title written in a non-Latin script loses every letter above and would be
  // keyed on its stray digits alone ("Ромчик 12345" -> "12345"), which could
  // collide with an unrelated database entry. Refuse to key it; the caller falls
  // back to manual search.
  if (/\p{L}/u.test(s) && !/[a-z]/.test(key)) return '';
  return key;
}

// Some upstream .cht descriptions carry HTML entities from wherever the codes
// were scraped ("Inf. &amp; Max Fuel", 'Must Be &quot;USED&quot;') — ~1.5k of
// them. Left alone they'd render literally in the panel, so decode at build
// time rather than shipping the artifact.
const ENTITIES = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ',
  eacute: 'é', acirc: 'â', Acirc: 'Â', Atilde: 'Ã', copy: '©', reg: '®', not: '¬',
};
function decodeEntities(s) {
  return String(s).replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return body in ENTITIES ? ENTITIES[body] : m;   // unknown entity: leave as-is
  });
}

/**
 * Parse one RetroArch .cht file into [{desc, code}].
 *
 * Only the `cheatN_code` form is usable here: MARIN pushes cheats through
 * gameManager.setCheat -> retro_cheat_set, i.e. the CORE applies them. The newer
 * `cheatN_address`/`cheatN_value` form is RetroArch poking emulated RAM itself,
 * which has no equivalent in EmulatorJS — those entries are dropped at build
 * time rather than shipped as codes that silently do nothing.
 */
export function parseCht(text) {
  const out = [];
  const re = /cheat(\d+)_(desc|code)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
  const by = new Map();
  let m;
  while ((m = re.exec(text))) {
    const i = +m[1];
    if (!by.has(i)) by.set(i, {});
    by.get(i)[m[2]] = decodeEntities(m[3].replace(/\\(.)/g, '$1')).trim();
  }
  for (const i of [...by.keys()].sort((a, b) => a - b)) {
    const { desc, code } = by.get(i);
    if (!code) continue;                       // address/value-only entry
    const clean = code.replace(/\s+/g, '').replace(/\++/g, '+').replace(/^\+|\+$/g, '');
    if (!clean) continue;
    out.push({ desc: (desc || `Cheat ${i + 1}`).replace(/\s+/g, ' '), code: clean });
  }
  return out;
}
