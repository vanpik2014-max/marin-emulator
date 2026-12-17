// MARIN: rumble driven by what the GAME knows, not by what it sounds like.
//
// The audio detector (rumble-audio.js) infers events from the soundtrack, and it
// pays for that in the two ways players actually notice: a hit mixed under busy
// music is starved by the adaptive bar, and every hit costs an FFT window plus a
// confirmation delay before it reaches the pad. Neither is a tuning failure —
// both are the price of guessing from a mix.
//
// Console RAM does not guess. When a health counter drops, the game has told us
// it was hit: no threshold, no music to compete with, and the change is visible
// the frame it happens. What it cannot do is cover events nobody wrote an
// address for — an explosion across the screen that costs you nothing has no
// memory to watch. So this does not replace the audio layer, it sits beside it.
//
// WHERE THE ADDRESSES COME FROM
//
// MARIN already ships them. `src/cheatdb/<sys>.json.gz` carries, per game, codes
// in two forms: Game Genie strings that patch ROM, and `AAAA:VV` pairs that poke
// RAM. The second kind is an address with a human label attached — "Infinite
// Lives", "Infinite Energy P1" — and that label is exactly the semantic mapping
// that would otherwise take a person a week per hundred games. Measured over the
// shipped catalogues: 943 NES games carry 2316 such addresses, 325 Mega Drive
// games carry 647.
//
// Note the labels describe what the CHEAT does, not what the address means —
// "Infinite Lives" marks the address holding lives. Filtering those out as
// "not a counter" was the first thing tried here, and it removed almost the
// entire corpus.

import { normalizeTitle, fetchCheatAsset } from './cheatdb.js';
import { hitLenMs } from './rumble-out.js';

const KEY = 'seg.rumble.mem';

// `AAAA:VV` with 4 to 8 hex digits of address. Anything else in the `c` array is
// a Game Genie / PAR string, which patches ROM and names no RAM address.
const RAM_CODE = /^([0-9A-Fa-f]{4,8}):([0-9A-Fa-f]{2})$/;
// Labels naming a quantity that can DROP. Deliberately broad on the noun and
// silent on the verb, per the note above.
const COUNTER = /\b(lives?|health|energy|hp|hit ?points?|stamina|shield|armou?r|hearts?)\b/i;
// ...but not the opponent's. Rumble is meant to say "that happened to YOU", and
// a catalogue that bothers to distinguish P1 from P2 usually says so in words.
const NOT_MINE = /\b(computer|enemy|boss|cpu|opponent|p2|player ?2)\b/i;

/**
 * Map a cheat's address onto an offset into RETRO_MEMORY_SYSTEM_RAM.
 *
 * This is the step that cannot be skipped, and it is invisible until it is
 * wrong: the two catalogues use different address spaces.
 *
 * Mega Drive codes are absolute 68000 addresses, and the console's 64 KB of work
 * RAM is mapped at $FF0000 — so `FF0213` is offset $0213, and handing $FF0213
 * to a 64 KB buffer reads nothing at all.
 *
 * NES codes are CPU addresses. Work RAM is the 2 KB at $0000-$07FF, mirrored up
 * to $1FFF; above that lives PPU/APU I/O and cartridge space, and an address
 * there (a cheat poking SRAM at $6000+, say) has no offset in SYSTEM_RAM to map
 * to at all. Those are dropped rather than folded, because folding them would
 * silently alias onto an unrelated byte of work RAM and watch the wrong thing.
 */
function toOffset(sys, addr) {
  if (sys === 'segaMD') return addr & 0xffff;
  if (sys === 'nes') return addr < 0x2000 ? addr & 0x07ff : -1;
  return -1;
}

/** Watch candidates for one game, or [] when the catalogue has nothing. */
export async function findWatches(sys, gameName) {
  let db;
  try { db = await fetchCheatAsset(`${sys}.json.gz`); } catch { return []; }
  const k = normalizeTitle(gameName);
  if (!k || !db || !Array.isArray(db.games)) return [];
  const entry = db.games.find((g) => g.k === k);
  if (!entry) return [];

  const out = [];
  const seen = new Set();
  for (const [label, code] of entry.c || []) {
    const m = RAM_CODE.exec(String(code).trim());
    if (!m) continue;
    if (!COUNTER.test(label) || NOT_MINE.test(label)) continue;
    const off = toOffset(sys, parseInt(m[1], 16));
    if (off < 0 || seen.has(off)) continue;
    seen.add(off);
    out.push({ off, label });
  }
  return out;
}

// ---- settings --------------------------------------------------------------
// Off by default, and that is not timidity. A label can be wrong, an address can
// be right only in one game mode, and a counter can be something that ticks down
// on its own — all of which read to a player as "the pad buzzes at random".
// Opt-in keeps that failure from being the first impression.
const DEFAULTS = { on: false };
let settings = { ...DEFAULTS };

export function loadMemSettings() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    settings = { ...DEFAULTS, ...(v && typeof v === 'object' ? v : {}) };
  } catch { settings = { ...DEFAULTS }; }
  return settings;
}
export function memEnabled() { return !!settings.on; }
export function setMemEnabled(on) {
  settings.on = !!on;
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* ignore */ }
  if (!settings.on) stopMemWatch();
}

// ---- the watch -------------------------------------------------------------
// One IPC per polled frame carrying every watched offset, which is a handful of
// bytes — cheap next to the frame pull that already runs at 60 Hz beside it.

const POLL_MS = 16;         // one console frame; a drop cannot hide between polls
const REFRACTORY_MS = 140;  // a counter draining continuously (poison, a timer
                            // mislabelled as energy) must not become a solid buzz
                            // — so it also has to clear the buzz's own length,
                            // which the player sets (see rumble-out.js)
const refractoryMs = () => Math.max(REFRACTORY_MS, hitLenMs() + 40);
const MAX_SANE_DROP = 32;   // a bigger fall is a reset, a level change or a state
                            // load — not damage. Ignore it and re-baseline.

let watches = [];
let last = [];              // previous reading per watch, -1 = none yet
let timer = 0;
let lastFire = 0;
let doRumble = null;
let readRam = null;

const stats = { polls: 0, fires: 0, label: '', armed: false };
export function memStats() { return stats; }

/**
 * Begin watching. `read(offsets)` resolves to one value per offset (-1 where the
 * address is out of range), `rumble(strong, weak, ms)` is the player's rumble().
 */
export function startMemWatch({ read, rumble, list }) {
  stopMemWatch();
  if (!settings.on || !list || !list.length) return false;
  watches = list;
  last = new Array(list.length).fill(-1);
  readRam = read;
  doRumble = rumble;
  stats.armed = true;
  stats.fires = 0;
  timer = setInterval(poll, POLL_MS);
  return true;
}

export function stopMemWatch() {
  clearInterval(timer);
  timer = 0;
  watches = [];
  last = [];
  stats.armed = false;
}

let polling = false;
async function poll() {
  if (polling || !watches.length || !readRam) return;
  polling = true;
  try {
    const vals = await readRam(watches.map((w) => w.off));
    stats.polls++;
    const now = performance.now();
    for (let i = 0; i < watches.length; i++) {
      const v = Array.isArray(vals) ? vals[i] : -1;
      const prev = last[i];
      // -1 means the core gave no reading; carry the old baseline rather than
      // treating "unknown" as a value that later "rose" back.
      if (v < 0) continue;
      if (prev < 0) { last[i] = v; continue; }
      const drop = prev - v;
      last[i] = v;
      if (drop <= 0 || drop > MAX_SANE_DROP) continue;
      if (now - lastFire < refractoryMs()) continue;
      lastFire = now;
      stats.fires++;
      stats.label = watches[i].label;
      // Scaled by how much was lost, floored so the smallest tick is still felt.
      // No spectral guesswork here and nothing to confirm — this IS the event, so
      // it goes out the moment it is seen.
      //
      // The floor sits well clear of the motor's stiction rather than just above
      // it, for the same reason the audio layer's does: losing one point of
      // health is not a quiet event that deserves a quiet buzz, it is the event
      // this whole module exists to report, and one that cannot be felt is
      // indistinguishable from none.
      //
      // The length is the player's setting, the same one the audio layer's
      // attack uses — a pad tuned once should not need tuning again per source
      // of hits. A flat block, though, because unlike a guessed hit this one
      // carries no shape worth inventing.
      const mag = Math.max(0.75, Math.min(1, 0.75 + drop / 12));
      if (doRumble) doRumble(mag, mag, hitLenMs());
      break; // one buzz per frame, however many counters moved together
    }
  } catch { /* session went away mid-poll; the next tick notices */ }
  finally { polling = false; }
}
