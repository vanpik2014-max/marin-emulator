// Console metadata + EmulatorJS core mapping.
// `core` values are the identifiers EmulatorJS expects in window.EJS_core.

export const SYSTEMS = {
  nes:     { core: 'nes',     brand: 'Nintendo', label: 'NES',           full: 'Nintendo Entertainment System', color: '#e60012', exts: ['nes', 'fds', 'unf'] },
  snes:    { core: 'snes',    brand: 'Nintendo', label: 'SNES',          full: 'Super Nintendo',                color: '#6f4fd8', exts: ['sfc', 'smc', 'fig', 'swc'] },
  n64:     { core: 'n64',     brand: 'Nintendo', label: 'N64',           full: 'Nintendo 64',                   color: '#e0245e', exts: ['n64', 'z64', 'v64'] },
  gb:      { core: 'gb',      brand: 'Nintendo', label: 'Game Boy',      full: 'Game Boy / Color',              color: '#7ba417', exts: ['gb', 'gbc'] },
  gba:     { core: 'gba',     brand: 'Nintendo', label: 'GBA',           full: 'Game Boy Advance',              color: '#5b3fd0', exts: ['gba'] },
  segaMD:  { core: 'segaMD',  brand: 'Sega',     label: 'Genesis',       full: 'Sega Genesis / Mega Drive',     color: '#1e63d0', exts: ['md', 'gen', 'smd', 'bin'] },
  sega32x: { core: 'sega32x', brand: 'Sega',     label: '32X',           full: 'Sega 32X',                      color: '#0aa6b7', exts: ['32x'] },
  segaMS:  { core: 'segaMS',  brand: 'Sega',     label: 'Master System', full: 'Sega Master System',            color: '#16a3b8', exts: ['sms'] },
  segaGG:  { core: 'segaGG',  brand: 'Sega',     label: 'Game Gear',     full: 'Sega Game Gear',                color: '#e08a1e', exts: ['gg'] },
  psx:     { core: 'psx',     brand: 'Sony',     label: 'PS1',           full: 'Sony PlayStation',              color: '#003791', exts: ['chd', 'pbp', 'm3u', 'cue', 'img', 'iso'] },
};

export const BRANDS = ['Nintendo', 'Sega', 'Sony'];

/** Lowercase file extension (without dot) for a path or filename. */
export function extOf(name) {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

/** Display name: basename without directory and without extension. */
export function baseName(pathOrName) {
  const file = pathOrName.split(/[\\/]/).pop() || pathOrName;
  return file.replace(/\.[^.]+$/, '');
}

/** Guess the system key from a filename's extension. Returns null if unknown. */
export function detectSystem(name) {
  const ext = extOf(name);
  for (const [key, meta] of Object.entries(SYSTEMS)) {
    if (meta.exts.includes(ext)) return key;
  }
  return null;
}
