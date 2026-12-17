// Matching a library entry against the bundled ROM-hack catalogue.
//
// Split out of patches.js because the answer is now needed in two places: the
// panel that lists the hacks (patches.js) and the library card, which shows a
// badge for a game that HAS hacks before anything is opened (app.js). Same
// catalogue, same checksum rules — one copy of them, and one cache of the
// downloaded catalogues, so drawing a screenful of cards costs one fetch per
// console rather than one per game.
//
// Why checksums and not file names: 98% of the catalogue is IPS, a format that
// carries no checksum of the ROM it was built for, so flips cannot refuse a
// wrong dump the way it does for BPS. The catalogue match IS the check that
// stops a patch being applied to the wrong region and silently producing a
// broken game.

import { normalizeTitle } from './cheatdb.js';

/** Fetch and inflate one bundled asset (a console catalogue, or the ru dict). */
export async function fetchHackAsset(name) {
  const res = await fetch(`./hackdb/${name}.json.gz`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

// One in-flight promise per console, kept for the life of the page: the
// catalogues are small (170 KB gzipped at the largest) and the library draws
// every card from them at once.
const catalogues = new Map();

/** The catalogue for a console, or null when there is none bundled for it. */
export function loadCatalogue(sys) {
  if (!sys) return Promise.resolve(null);
  if (!catalogues.has(sys)) {
    catalogues.set(sys, fetchHackAsset(sys).catch(() => null));
  }
  return catalogues.get(sys);
}

/**
 * CRC32 of the ROM PROPER — the file with any copier header taken off.
 *
 * Catalogue digests come from No-Intro/GoodNES data, which hashes the cartridge
 * contents and ignores the header a dumper glued in front: `Super Mario Bros.
 * (World)` is d445f698 in the catalogue, while the .nes file on disk — the same
 * dump, with its 16-byte iNES header — is 393a432f. So `crc32_nohdr` is what
 * matches when there is a header, and `crc32` already IS the ROM proper when
 * there is none.
 */
export function romCrc(id) {
  return (id && (id.header ? id.crc32_nohdr : id.crc32)) || '';
}

/**
 * Every checksum this dump could be listed under, with what installing from that
 * listing needs done to the file first (the `prepare` argument of hack_apply).
 *
 * Two independent facts decide this, and conflating them is what made the panel
 * refuse everything:
 *
 *   WHAT THE CATALOGUE HASHED varies by where the entry came from. Its NES half
 *   is 1110 GoodNES entries, hashed WITH a header ending in nine zero bytes, and
 *   261 No-Intro entries, hashed with no header at all. Super Mario Bros. is in
 *   there twice: 3337ec46 (GoodNES) with 83 patches, d445f698 (No-Intro) with 39
 *   — same ROM, disjoint patch lists. A modern dump of it is neither: its NES 2.0
 *   header makes the file 393a432f.
 *
 *   WHAT THE PATCH EXPECTS is fixed per console. NES patches are cut against the
 *   headered file — 184 of 752 write inside the header itself, hack #87 putting
 *   `04 01 13` at offset 4 (new PRG/CHR counts, mapper 1). SNES patches are cut
 *   against the ROM proper, so a .smc has to lose its copier header first: 25 of
 *   119 sampled translations write inside the first 512 bytes, which is ROM data
 *   only once that header is gone.
 *
 * Earlier forms win, so the file is left alone whenever it already is what the
 * patch wants.
 */
export function keyForms(id, sys) {
  const forms = [];
  const add = (crc, fit) => { if (crc) forms.push([crc, fit]); };

  if (sys === 'nes') {
    // No iNES header at all: the ROM is right but no NES patch can be applied to
    // it, and mapper/mirroring cannot be invented to build one.
    if (!id.header) { add(id.crc32, 'header'); return forms; }
    add(id.crc32, 'ok');              // the file is exactly what was indexed
    add(id.crc32_nohdr, 'ok');        // No-Intro entry, headered file — offsets line up
    add(id.crc32_classic, 'classic'); // GoodNES entry: clear the NES 2.0 fields
    return forms;
  }
  if (sys === 'snes') {
    if (id.header) { add(id.crc32, 'strip'); add(id.crc32_nohdr, 'strip'); }
    else add(id.crc32, 'ok');
    return forms;
  }
  add(id.crc32, 'ok');
  return forms;
}

/**
 * Catalogue entries for this dump, each tagged with what installing it needs.
 *
 * `fit` is the whole decision, because an IPS patch writes at absolute offsets
 * and carries no checksum: applied to a file that is not shaped the way it was
 * cut against, it succeeds and silently produces a broken game.
 *
 *   'ok'      patch the copy as it is
 *   'classic' clear the iNES header's NES 2.0 fields first
 *   'strip'   drop the copier header first (SNES .smc)
 *   'header'  cannot install: the patch wants an iNES header this dump lacks
 */
export function matchesFor(catalogue, game) {
  if (!catalogue || !game) return [];
  const id = game.romId || {};
  const fit = new Map();
  for (const [crc, f] of keyForms(id, game.sys)) if (!fit.has(crc)) fit.set(crc, f);
  if (!fit.size) return [];
  return catalogue.hacks
    .filter((h) => fit.has(h.c))
    .map((h) => ({ ...h, fit: fit.get(h.c) }));
}

/** Group a list of catalogue entries by the dump they target. */
export function byDump(list) {
  const by = new Map();
  for (const h of list) {
    const seen = by.get(h.c);
    if (seen) seen.n++;
    else by.set(h.c, { c: h.c, r: h.r, n: 1 });
  }
  return [...by.values()].sort((a, b) => b.n - a.n);
}

// Catalogue entries bucketed by normalised title, built once per catalogue. The
// library asks "does this game have hacks under some other dump?" for every card
// on screen, and normalising 1371 file names per card is the one part of this
// that would actually be felt.
const titleIndexes = new WeakMap();
function titleIndex(catalogue) {
  let idx = titleIndexes.get(catalogue);
  if (idx) return idx;
  idx = new Map();
  for (const h of catalogue.hacks) {
    const key = normalizeTitle(h.r);
    if (!key) continue;
    const bucket = idx.get(key);
    if (bucket) bucket.push(h); else idx.set(key, [h]);
  }
  titleIndexes.set(catalogue, idx);
  return idx;
}

/**
 * Dumps of the same game the catalogue has patches for, minus the ones this copy
 * already matched. Matching is on the title, so this is a suggestion and not a
 * claim: "(Europe)" and "(USA)" normalise alike and are different ROMs. It is the
 * difference between "не нашлось" and knowing what to go and download.
 */
export function otherDumps(catalogue, game, matched) {
  if (!catalogue) return [];
  const key = normalizeTitle(game.name);
  if (!key) return [];
  const have = new Set((matched || []).map((h) => h.c));
  const same = (titleIndex(catalogue).get(key) || []).filter((h) => !have.has(h.c));
  return byDump(same).slice(0, 4);
}

/**
 * What the library card should say about this entry, in one call.
 *
 *   'ok'    patches exist for exactly this copy — n of them
 *   'wrong' the catalogue knows this game but not this file. `why` says which
 *           kind of mismatch: 'header' (right ROM, but the dump lacks the iNES
 *           header its patches were cut against) or 'dump' (another region or
 *           revision is the one with patches)
 *   'none'  nothing to offer — no badge
 *
 * A hack that is itself installed ({hackOf}) is 'none' on purpose: its ROM has
 * been rewritten, so it matches nothing, and offering to patch a patch is not a
 * thing this catalogue can honour.
 */
export async function hackStatus(game) {
  const none = { state: 'none', n: 0 };
  if (!game || !game.sys || game.hackOf) return none;
  const catalogue = await loadCatalogue(game.sys);
  if (!catalogue) return none;

  const rows = matchesFor(catalogue, game);
  const usable = rows.filter((h) => h.fit !== 'header');
  if (usable.length) return { state: 'ok', n: usable.length };
  if (rows.length) return { state: 'wrong', why: 'header', n: rows.length };

  const alts = otherDumps(catalogue, game, rows);
  if (alts.length) {
    return { state: 'wrong', why: 'dump', n: alts.reduce((s, a) => s + a.n, 0) };
  }
  return none;
}
