// Per-gamepad settings: which pad button does what, and how hard that pad is
// driven — stored against the CONTROLLER, not only against the game.
//
// A mapping is a property of the hardware. A DragonRise "PC TWIN SHOCK" reports
// its face buttons under indices no standard pad uses, so binds made for it are
// wrong for an Xbox pad and vice versa. Before this the two shared one blob
// (`seg.controls.<game>`), which meant swapping pads re-did every button — and
// re-doing them broke the first pad again. Same story for rumble strength: the
// number that makes a cheap pad noticeable hammers a DualSense.
//
// So the split is: the control blob keeps what belongs to the GAME (keyboard and
// mouse binds, plus pad binds for a controller we have never seen), and each pad
// model keeps its own gamepad binds here — in the same two scopes the blob has:
//
//   seg.padbinds.<model>.<gameId>        — this pad, this game
//   seg.padbinds.<model>.default.<sys>   — this pad, every game on this console
//
// `<model>` is the pad's vendor:product pair when the driver reports one (two
// identical pads share a profile on purpose — same hardware, same layout), and a
// slug of its name otherwise. Never the pad's index: that is a plug order, so
// keying by it would hand a profile to whatever was plugged in first next time.

const PREFIX = 'seg.padbinds.';

/**
 * Stable per-model key for a pad. Chromium reports either
 * "Generic USB Joystick (Vendor: 0079 Product: 0006)" or, for pads it has a
 * standard mapping for, "Xbox 360 Controller (XInput STANDARD GAMEPAD)".
 * Deliberately contains no dot, so scope keys stay unambiguous to parse back.
 */
export function padModelKey(padId) {
  const s = String(padId || '');
  const m = /vendor:?\s*([0-9a-f]{4})[^]*?product:?\s*([0-9a-f]{4})/i.exec(s);
  if (m) return (m[1] + '-' + m[2]).toLowerCase();
  const slug = s.toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug.slice(0, 48) || 'pad';
}

/** The pad id inside an `id_index` selection key (EmulatorJS' gamepadSelection). */
const padIdFromKey = (key) => String(key || '').replace(/_\d+$/, '');

/** Model key straight from a selection entry, or '' for an empty slot. */
const modelFromSelection = (key) => (key ? padModelKey(padIdFromKey(key)) : '');

/** `{ gameId, sys, scope }` -> the storage suffix that scope writes under. */
const scopeSuffix = (ctx, scope) =>
  (scope === 'default' ? 'default.' + (ctx.sys || 'unknown') : String(ctx.gameId || 'unknown'));
const scopeKey = (model, ctx, scope) => PREFIX + model + '.' + scopeSuffix(ctx, scope);

function read(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return (v && typeof v === 'object' && Object.keys(v).length) ? v : null;
  } catch { return null; }
}

/**
 * This pad's binds for the scope being used: its own for this game, else the
 * console-wide set it has, else null (meaning "no profile — use the blob").
 * `ctx.scope === 'default'` looks only at the console-wide set, which is what the
 * mapper previews on the «Все игры консоли» tab.
 */
export function readPadBinds(model, ctx) {
  if (!model) return null;
  if (ctx.scope !== 'default') {
    const own = read(scopeKey(model, ctx, 'game'));
    if (own) return own;
  }
  return read(scopeKey(model, ctx, 'default'));
}

/** Does this pad have binds of its OWN at this scope (rather than inherited)? */
export function hasOwnPadBinds(model, ctx) {
  return !!(model && read(scopeKey(model, ctx, ctx.scope)));
}

export function writePadBinds(model, ctx, binds) {
  if (!model) return;
  try { localStorage.setItem(scopeKey(model, ctx, ctx.scope), JSON.stringify(binds || {})); } catch { /* ignore */ }
}

/**
 * Drop EVERY pad's profile at this scope — what «Сбросить» and «Как у всех игр»
 * mean for the pad half of the settings. Matches the scope suffix exactly rather
 * than with endsWith, so clearing the game `nes` can't take `default.nes` with it.
 */
export function clearPadBinds(ctx) {
  const suffix = scopeSuffix(ctx, ctx.scope);
  const doomed = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith(PREFIX)) continue;
    const rest = k.slice(PREFIX.length);
    const dot = rest.indexOf('.');
    if (dot > 0 && rest.slice(dot + 1) === suffix) doomed.push(k);
  }
  for (const k of doomed) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
}

/** The gamepad half of one player slot, as a profile: `{ buttonId: value2 }`. */
export function snapshotSlot(slot) {
  const out = {};
  for (const [id, c] of Object.entries(slot || {})) if (c && c.value2) out[id] = c.value2;
  return out;
}

const sameBinds = (a, b) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

/**
 * Overlay each assigned pad's profile onto the player slot that pad drives, and
 * report whether anything actually changed (the 1.5 s pad poll calls this, so a
 * no-op must stay a no-op — re-arming the input handlers every tick would be
 * both wasteful and a way to lose a press mid-frame).
 */
export function applyPadProfiles(e, ctx) {
  if (!e || !e.controls || !Array.isArray(e.gamepadSelection)) return false;
  let changed = false;
  e.gamepadSelection.forEach((key, p) => {
    const model = modelFromSelection(key);
    if (!model) return;
    const binds = readPadBinds(model, ctx);
    if (!binds) return;
    const slot = e.controls[p] || (e.controls[p] = {});
    if (sameBinds(snapshotSlot(slot), binds)) return;
    // A profile is a COMPLETE snapshot of that slot's pad binds, so a button
    // missing from it was unbound on purpose — clear first, or a binding from
    // whatever was loaded before would survive as a phantom.
    for (const c of Object.values(slot)) if (c) delete c.value2;
    for (const [id, v] of Object.entries(binds)) slot[id] = Object.assign(slot[id] || {}, { value2: v });
    changed = true;
  });
  return changed;
}
