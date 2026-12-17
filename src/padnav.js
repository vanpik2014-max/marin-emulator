// Picking and launching a game from the gamepad, on the library screen.
//
// Scope is deliberately narrow. Only two things genuinely need the pad: choosing
// what to play, and getting back out of a game (player.js watches a Start hold
// for that). The settings panels — control mapping, vibration, save shortcuts,
// cheats — are NOT navigable from the pad: they are mouse-and-keyboard work done
// once, and in the mapper in particular a pad cursor actively fights the panel,
// since every press there is meant to be RECORDED, not to move a selection.
//
// Nothing here runs while a game is playing. On the player screen this module is
// never even initialised, so every button belongs to the game.
//
// Focus is REAL DOM focus rather than a painted cursor: "A" is then just
// `el.click()`, and buttons, checkboxes and selects keep their native behaviour
// for free. Movement is spatial — the nearest candidate in the pressed direction
// — so the card grid works without anyone hand-authoring a navigation graph.

import { navigatorPads, padButtonState } from './hotkeys.js';
import { noteHatAxes, isHatAxis, hatStep } from './pad-hat.js';

// Standard-mapping indices. (A pad with no standard mapping reports its own
// numbering; F10 in-game prints what a given pad actually sends.)
const BTN = {
  A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, BACK: 8, START: 9,
  UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15,
};

const REPEAT_FIRST_MS = 400;  // before a held direction starts repeating
const REPEAT_MS = 120;        // between repeats after that
const AXIS_ON = 0.6;          // stick past this counts as a direction…
const AXIS_OFF = 0.35;        // …and must fall back under this to re-arm

// ---- what can be focused ---------------------------------------------------
// Text fields are deliberately NOT navigable: there is no way to type into one
// from a pad, so landing on it would be a dead end — and while a text field
// holds focus the hotkey engines mute themselves, which would silently kill the
// save shortcut. Number fields are skipped for the same reason; every one of
// them sits between a − and a + button that do the same job. Checkboxes (A
// toggles) and sliders (left/right adjusts, see move()) are kept.
const SKIP_INPUT = ['text', 'search', 'number', 'password', 'email', 'url', 'tel'];
const FOCUSABLE = [
  'button:not([disabled])',
  'select:not([disabled])',
  `input:not([disabled]):not([type="hidden"])${SKIP_INPUT.map((t) => `:not([type="${t}"])`).join('')}`,
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * `data-pad-skip`, on the element or any ancestor, keeps the cursor off it — the
 * screen decides what the pad has no business landing on. The title bar uses it:
 * everything up there (network play, adding games, the window buttons) either
 * opens a native dialog or needs typing, so pressing ↑ from the grid used to
 * strand the cursor on work the pad cannot finish — and one square away from
 * closing the app.
 */
function isSkipped(el) {
  return !!el.closest('[data-pad-skip]');
}

/** Laid out, on screen, and not inside a hidden container. */
function isVisible(el) {
  if (el.hidden || el.disabled) return false;
  if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  // Off the bottom of a scrolled list is fine (we scroll to it); off the window
  // entirely means it belongs to a panel that isn't really showing.
  return r.bottom > 0 && r.top < window.innerHeight + 2000;
}

/**
 * The region navigation is confined to. The topmost open modal wins, so focus
 * can't wander into the dimmed screen behind it. Panels that hide sub-views with
 * `hidden` are handled by isVisible(), not here.
 */
function currentScope(root) {
  const overlays = [...root.querySelectorAll('.ctl-overlay, .modal')].filter((o) => !o.hidden);
  if (overlays.length) return overlays[overlays.length - 1];
  return root;
}

function candidates(scope) {
  return [...scope.querySelectorAll(FOCUSABLE)].filter((el) => !isSkipped(el) && isVisible(el));
}

/**
 * Nearest candidate in `dir` from `fromRect`, scored so that "straight ahead"
 * beats "far to the side": distance along the axis of travel, plus the
 * perpendicular offset weighted heavily. Anything not actually in that direction
 * is discarded first.
 */
function pickInDirection(fromRect, list, dir) {
  const cx = fromRect.left + fromRect.width / 2;
  const cy = fromRect.top + fromRect.height / 2;
  let best = null;
  let bestScore = Infinity;
  for (const el of list) {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    let along;
    let across;
    if (dir === 'left') { along = -dx; across = Math.abs(dy); }
    else if (dir === 'right') { along = dx; across = Math.abs(dy); }
    else if (dir === 'up') { along = -dy; across = Math.abs(dx); }
    else { along = dy; across = Math.abs(dx); }
    if (along < 6) continue;                 // not in that direction at all
    // Overlap on the perpendicular axis means it is genuinely "in line"; reward it.
    const overlap = (dir === 'left' || dir === 'right')
      ? Math.min(fromRect.bottom, r.bottom) - Math.max(fromRect.top, r.top)
      : Math.min(fromRect.right, r.right) - Math.max(fromRect.left, r.left);
    const score = along + across * (overlap > 0 ? 0.25 : 3);
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

// ---- the controller --------------------------------------------------------
class PadNav {
  /**
   * @param {{root:Element, onStart?:()=>void}} opts
   *   onStart — Start pressed; the library launches the selected game
   */
  constructor(opts) {
    this.root = opts.root;
    this.onStart = opts.onStart || null;
    this.prev = [];
    this.axis = { x: 0, y: 0 };
    this.repeatDir = null;
    this.repeatAt = 0;
    this.raf = null;
    this.focused = null;
  }

  start() { if (this.raf == null) this.raf = requestAnimationFrame(() => this.tick()); }

  setFocus(el) {
    // Passing null clears the cursor — callers use that when the thing under it
    // was just removed, and leaving the class on a detached node would strand it.
    if (this.focused) this.focused.classList.remove('pad-focus');
    this.focused = el || null;
    if (!el) return;
    el.classList.add('pad-focus');
    try { el.focus({ preventScroll: true }); } catch { /* not focusable: the class still shows it */ }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** Keep focus honest when a modal closes or the grid re-renders. */
  ensureFocus() {
    const scope = currentScope(this.root);
    if (this.focused && isVisible(this.focused) && scope.contains(this.focused) && !isSkipped(this.focused)) return;
    const list = candidates(scope);
    this.setFocus(list[0] || null);
  }

  move(dir) {
    const scope = currentScope(this.root);
    const list = candidates(scope);
    if (!list.length) return;
    if (!this.focused || !scope.contains(this.focused) || !isVisible(this.focused)) {
      this.setFocus(list[0]);
      return;
    }
    // A focused slider is adjusted by left/right rather than jumped off — that
    // is the only way to move one without a pointer.
    const el = this.focused;
    if (el.tagName === 'INPUT' && el.type === 'range' && (dir === 'left' || dir === 'right')) {
      const step = Number(el.step) || 1;
      const min = Number(el.min) || 0;
      const max = el.max === '' ? 100 : Number(el.max);
      const next = Number(el.value) + (dir === 'right' ? step : -step);
      el.value = String(Math.min(max, Math.max(min, next)));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    const next = pickInDirection(this.focused.getBoundingClientRect(), list.filter((e) => e !== this.focused), dir);
    if (next) this.setFocus(next);
  }

  activate() {
    const el = this.focused;
    if (!el) return;
    // A select can't be opened from a pad, so step its value instead — that is
    // what the user means by "pressing" a dropdown with no pointer.
    if (el.tagName === 'SELECT') {
      el.selectedIndex = (el.selectedIndex + 1) % el.options.length;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      el.checked = !el.checked;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    el.click();
  }

  /** B: close the open modal. With none open there is nowhere further back. */
  back() {
    const scope = currentScope(this.root);
    if (scope === this.root) return;
    const closeBtn = [...scope.querySelectorAll('.ctl-close, .modal-x')].find(isVisible);
    if (closeBtn) { closeBtn.click(); this.ensureFocus(); }
  }

  /** Direction currently requested by d-pad or left stick, with hysteresis. */
  readDir(state, pads) {
    if (state[BTN.UP]) return 'up';
    if (state[BTN.DOWN]) return 'down';
    if (state[BTN.LEFT]) return 'left';
    if (state[BTN.RIGHT]) return 'right';
    // A pad with no standard mapping has no buttons 12..15 at all: its d-pad is
    // a hat switch on a high-numbered axis (see pad-hat.js). Without this the
    // library could only be walked with the stick — which on those pads is the
    // half that needs the ANALOG button pressed first.
    for (const p of pads) {
      noteHatAxes(p);
      for (let a = 0; a < p.axes.length; a++) {
        if (!isHatAxis(p, a)) continue;
        // Cardinals only. A diagonal crossed on the way from ↑ to → must not
        // fire a move of its own; in a menu that reads as the cursor jumping.
        const k = hatStep(p.axes[a]);
        if (k === 0) return 'up';
        if (k === 2) return 'right';
        if (k === 4) return 'down';
        if (k === 6) return 'left';
      }
    }
    let ax = 0;
    let ay = 0;
    for (const p of pads) {
      if (Math.abs(p.axes[0] || 0) > Math.abs(ax)) ax = p.axes[0];
      if (Math.abs(p.axes[1] || 0) > Math.abs(ay)) ay = p.axes[1];
    }
    // Re-arm only once the stick returns near centre, so one flick is one step.
    if (Math.abs(ax) < AXIS_OFF) this.axis.x = 0;
    if (Math.abs(ay) < AXIS_OFF) this.axis.y = 0;
    if (Math.abs(ax) > AXIS_ON && Math.abs(ax) > Math.abs(ay)) { this.axis.x = ax; return ax > 0 ? 'right' : 'left'; }
    if (Math.abs(ay) > AXIS_ON) { this.axis.y = ay; return ay > 0 ? 'down' : 'up'; }
    return null;
  }

  tick() {
    this.raf = requestAnimationFrame(() => this.tick());
    const pads = navigatorPads();
    if (!pads.length) { this.prev = []; return; }
    const state = padButtonState();
    const now = performance.now();
    const edge = (i) => !!state[i] && !this.prev[i];

    // A modal opened by mouse while we were idle: adopt focus rather than leave
    // the first press moving nothing.
    this.ensureFocus();

    const dir = this.readDir(state, pads);
    if (dir !== this.repeatDir) {
      this.repeatDir = dir;
      if (dir) { this.move(dir); this.repeatAt = now + REPEAT_FIRST_MS; }
    } else if (dir && now >= this.repeatAt) {
      this.move(dir);
      this.repeatAt = now + REPEAT_MS;
    }

    if (edge(BTN.A)) this.activate();
    if (edge(BTN.B)) this.back();
    if (edge(BTN.LB)) this.cycleTabs(-1);
    if (edge(BTN.RB)) this.cycleTabs(1);
    if (edge(BTN.START) && this.onStart) this.onStart();

    this.prev = state;
  }

  /**
   * LB/RB step through the row of console filters. Marked with `data-pad-tabs`
   * so the screen says which row that is instead of us guessing.
   */
  cycleTabs(delta) {
    const scope = currentScope(this.root);
    const row = [...scope.querySelectorAll('[data-pad-tabs]')].find(isVisible)
      || [...this.root.querySelectorAll('[data-pad-tabs]')].find(isVisible);
    if (!row) return;
    const tabs = candidates(row);
    if (!tabs.length) return;
    const cur = tabs.findIndex((t) => t.classList.contains('active') || t === this.focused);
    const next = tabs[((cur < 0 ? 0 : cur) + delta + tabs.length) % tabs.length];
    if (!next) return;
    const key = next.dataset.key || next.textContent.trim();
    next.click();
    // Clicking a tab usually re-renders the row, destroying the very node we
    // just clicked — so re-find it by identity afterwards instead of holding a
    // reference that is about to be replaced.
    setTimeout(() => {
      const fresh = [...this.root.querySelectorAll('[data-pad-tabs]')]
        .filter(isVisible)
        .flatMap((r) => candidates(r))
        .find((t) => (t.dataset.key || t.textContent.trim()) === key);
      this.setFocus(fresh || null);
    }, 0);
  }
}

let instance = null;
export function initPadNav(opts) {
  if (instance) return instance;
  instance = new PadNav(opts);
  instance.start();
  window.__marinPadNav = instance;
  return instance;
}
