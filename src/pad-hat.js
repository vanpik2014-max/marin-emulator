// Hat switches ("POV", the d-pad of every no-name USB pad) and half-axis binds.
//
// A hat is NOT a stick, even though the Gamepad API hands it over as a plain
// axis, and every assumption a stick bind makes about an axis is wrong for it:
//
//   * it has nine discrete values — the eight compass directions and "centred";
//   * "centred" is not 0. Chromium normalises the hat's logical range (0..7)
//     onto [-1, 1], and the HID null value falls far OUTSIDE it: 3.2857 for the
//     DragonRise family (the DEXP G-2 and friends), ±1.2857 elsewhere. Such a
//     pad reports |axis| ≈ 3.29 while nobody is touching it;
//   * two of the four cardinals sit under the 0.6 threshold a stick bind uses —
//     right is -0.43, down is +0.14.
//
// Together those made the d-pad of a no-name pad impossible to bind AND made the
// mapper claim it was being held: the capture pass disqualified the axis because
// its resting value was nowhere near zero, while the live highlight read that
// same resting 3.2857 as "pushed positive" and sat on «Ось9+ — не назначено»
// forever. So a hat is bound to its exact DIRECTION here, never to an axis sign.
//
// The bind format is EmulatorJS' own axis name plus a compass step:
// `EXTRA_STICK_9:H2`. It cannot collide with the `:+1` / `:-1` half-axis binds
// that real sticks and triggers still use.

/** Past this an axis is showing a hat's "centred" value — no stick ever can. */
const HAT_REST = 1.2;
/** Half a hat step (2/7 ≈ 0.286) less drift. */
const HAT_TOL = 0.12;
/** A stick pushed this far counts as a direction, for `:+1` / `:-1` binds. */
const AXIS_ON = 0.6;

const ARROW = ['↑', '↗', '→', '↘', '↓', '↙', '←', '↖'];

/** Human arrow for a compass step. */
export const hatArrow = (step) => ARROW[step] || '?';

/**
 * Compass step 0..7 (↑ ↗ → ↘ ↓ ↙ ← ↖) for a hat reading, or -1 when the hat is
 * centred — or when the value doesn't quantise like an 8-way hat at all, which
 * is how an ordinary axis that slipped in here answers.
 */
export function hatStep(v) {
  if (!Number.isFinite(v)) return -1;
  const k = Math.round((v + 1) * 3.5);
  if (k < 0 || k > 7) return -1;
  return Math.abs(v - (k / 3.5 - 1)) < HAT_TOL ? k : -1;
}

// Which axes of which pad are hats. Learned by watching, not declared: an axis
// that has ever reported a value outside a stick's range is a hat, and it says
// so the moment nobody is touching it — which is nearly always. Keyed the same
// way player assignments are (`id_index`), so two identical pads stay apart.
const hats = new Map();
const key = (pad) => pad.id + '_' + pad.index;

/** Learn `pad`'s hat axes from its current reading. Cheap; call it from polls. */
export function noteHatAxes(pad) {
  if (!pad || !pad.axes) return;
  let set = hats.get(key(pad));
  for (let a = 0; a < pad.axes.length; a++) {
    if (!(Math.abs(pad.axes[a]) > HAT_REST)) continue;
    if (!set) { set = new Set(); hats.set(key(pad), set); }
    set.add(a);
  }
}

/** Is axis `a` of `pad` a hat, as far as we have seen? */
export function isHatAxis(pad, a) {
  const set = pad && hats.get(key(pad));
  return !!(set && set.has(a));
}

/** The bind string for one hat direction. */
export const hatBind = (axisName, step) => `${axisName}:H${step}`;

/** `EXTRA_STICK_9:H2` -> `{ axis: 'EXTRA_STICK_9', step: 2 }`, else null. */
export function parseHatBind(value2) {
  const m = /^(.+):H([0-7])$/.exec(String(value2 || ''));
  return m ? { axis: m[1], step: +m[2] } : null;
}

const AXIS_INDEX = { LEFT_STICK_X: 0, LEFT_STICK_Y: 1, RIGHT_STICK_X: 2, RIGHT_STICK_Y: 3 };

/** Axis index behind an EmulatorJS axis name, or -1 if that name isn't an axis. */
export function axisIndex(name) {
  if (AXIS_INDEX[name] !== undefined) return AXIS_INDEX[name];
  const m = /^EXTRA_STICK_(\d+)$/.exec(String(name || ''));
  return m ? +m[1] : -1;
}

/**
 * Does the binding `bind` answer the direction `held` the pad is reporting?
 *
 * Exact for everything except a CARDINAL hat bind, which also answers its two
 * diagonals — on real hardware ↗ presses up and right at once, and a d-pad that
 * cannot walk diagonally is useless in half the PS1 catalogue. A bind made ON a
 * diagonal stays exact: it is a deliberate "this corner", not a cardinal.
 */
export function bindMatches(bind, held) {
  if (!bind || !held) return false;
  if (bind === held) return true;
  const b = parseHatBind(bind);
  const h = parseHatBind(held);
  if (!b || !h || b.axis !== h.axis || (b.step % 2)) return false;
  const d = Math.abs(b.step - h.step);
  return Math.min(d, 8 - d) === 1;
}

/**
 * Is this axis binding pressed on `pad` right now? Returns null when `value2`
 * is not an axis binding at all (a plain button name), so callers can tell
 * "not mine" from "not pressed".
 *
 * Used by the native-host input pump, which polls the pad itself and until now
 * resolved button names only — so every axis bind, hat or stick, was silently
 * dead on PSX no matter what the mapper showed.
 */
export function axisBindPressed(pad, value2) {
  const s = String(value2 || '');
  const at = s.lastIndexOf(':');
  if (!pad || !pad.axes || at < 0) return null;
  const name = s.slice(0, at), dir = s.slice(at + 1);
  const a = axisIndex(name);
  if (a < 0) return null;
  const v = pad.axes[a];
  if (!Number.isFinite(v)) return false;
  if (dir[0] === 'H') {
    const k = hatStep(v);
    return k >= 0 && bindMatches(s, hatBind(name, k));
  }
  // A half-axis bind on what turns out to be a hat: an old binding from before
  // hats were understood, or a stray one. Its resting value is past anything a
  // stick can reach, so honouring the sign would jam the button down forever.
  if (Math.abs(v) > HAT_REST) return false;
  return dir[0] === '+' ? v > AXIS_ON : v < -AXIS_ON;
}
