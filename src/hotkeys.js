// Shared hotkey model for MARIN's in-game panels.
//
// One binding is one input plus one gesture:
//
//   { kb: { code, ctrl, shift, alt } | null,   // keyboard key + modifiers
//     gp: number[] | null,                     // pad buttons, all held together
//     mode: 'tap' | 'hold' | 'multi',
//     ms:  <hold duration>,                    // 'hold' only
//     n:   <tap count> }                       // 'multi' only
//
// The cheat panel binds three actions per cheat (on / off / toggle) and the save
// panel binds two (save / load); both get the same capture UI and the same
// runtime engine from here, so "нажать / зажать / несколько раз" means exactly
// the same thing in either place.
//
// `gp` is a LIST because a shortcut that shares the pad with the game has to be
// something the game itself won't press by accident — LT+RT together, not a
// bare button. A stored single number (the shape cheats used before) is accepted
// and normalised, so old bindings keep working.

export const GESTURES = { tap: 'Нажать', hold: 'Зажать', multi: 'Несколько раз' };
export const HOLD_MS = 600;       // default hold duration
export const MULTI_N = 2;         // default taps for "несколько раз"
export const MULTI_WINDOW = 500;  // max ms between taps of a multi gesture
/** Ranges for the two tunable params, shared by the stepper buttons and the input. */
export const PARAM = { ms: { min: 100, max: 5000, step: 100 }, n: { min: 2, max: 6, step: 1 } };
export const clampParam = (p, v) => Math.min(PARAM[p].max, Math.max(PARAM[p].min, v || PARAM[p].min));
export const MODIFIER_CODES = new Set([16, 17, 18, 91, 92, 93]); // Shift/Ctrl/Alt/Meta

const GP_LABEL = {
  0: 'A', 1: 'B', 2: 'X', 3: 'Y', 4: 'LB', 5: 'RB', 6: 'LT', 7: 'RT',
  8: 'Select', 9: 'Start', 10: 'L3', 11: 'R3', 12: '↑', 13: '↓', 14: '←', 15: '→', 16: 'Guide',
};

/** Normalise a stored `gp` value to a sorted list of button indices, or null. */
export function normGp(v) {
  if (v == null) return null;
  const arr = (Array.isArray(v) ? v : [v]).filter((n) => Number.isInteger(n) && n >= 0);
  return arr.length ? [...new Set(arr)].sort((a, b) => a - b) : null;
}

export function gpLabel(v) {
  const arr = normGp(v);
  return arr ? arr.map((i) => GP_LABEL[i] || ('Кн' + i)).join(' + ') : '—';
}

/** Human label for a keyboard binding, e.g. "CTRL+L". EmulatorJS' keyMap names
 *  the key when a core is loaded; without one we can only show the raw code. */
export function kbLabel(k) {
  if (!k) return '—';
  const e = window.EJS_emulator;
  const base = (e && e.keyMap && e.keyMap[k.code] !== undefined)
    ? String(e.keyMap[k.code]).toUpperCase() : ('#' + k.code);
  const mods = [];
  if (k.ctrl) mods.push('Ctrl');
  if (k.shift) mods.push('Shift');
  if (k.alt) mods.push('Alt');
  return mods.concat(base).join('+');
}

/** One binding as "⌨CTRL+L / 🎮LT + RT", or '' when nothing is bound. */
export function bindingLabel(b) {
  if (!b) return '';
  const parts = [];
  if (b.kb) parts.push('⌨' + kbLabel(b.kb));
  if (normGp(b.gp)) parts.push('🎮' + gpLabel(b.gp));
  return parts.join(' / ');
}

/** True when the binding would actually fire (something is bound to it). */
export const isBound = (b) => !!b && (b.kb != null || normGp(b.gp) != null);

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- config UI -------------------------------------------------------------
// The `cheat-*` class names are historical — this markup started life in the
// cheat panel and the save panel now reuses it verbatim, styling included.

/** `− [value] +` stepper (native number spinners look broken in WebView2). */
function stepField(act, p, value) {
  const r = PARAM[p];
  return `<span class="cheat-step">
    <button class="cheat-step-b" data-act="${act}" data-param="${p}" data-delta="${-r.step}" tabindex="-1">−</button>
    <input type="number" min="${r.min}" max="${r.max}" step="${r.step}" data-act="${act}" data-param="${p}" value="${value}">
    <button class="cheat-step-b" data-act="${act}" data-param="${p}" data-delta="${r.step}" tabindex="-1">+</button>
  </span>`;
}

/**
 * One action's configuration block.
 * @param {string} act    opaque action key, echoed back through the handlers
 * @param {object|null} b the stored binding
 * @param {{title:string, note?:string, listen?:{action:string,kind:'kb'|'gp'}|null,
 *          capturing?:string}} opts
 */
export function bindingBlock(act, b, opts = {}) {
  const mode = (b && b.mode) || 'tap';
  const listen = opts.listen;
  const listenKb = !!listen && listen.action === act && listen.kind === 'kb';
  const listenGp = !!listen && listen.action === act && listen.kind === 'gp';
  const gestures = Object.entries(GESTURES).map(([m, lbl]) =>
    `<button class="cheat-gest${mode === m ? ' active' : ''}" data-act="${act}" data-mode="${m}">${lbl}</button>`).join('');
  let param = '';
  if (mode === 'hold') {
    param = `<div class="cheat-param"><span>Удержание</span>${stepField(act, 'ms', (b && b.ms) || HOLD_MS)}<span>мс</span></div>`;
  } else if (mode === 'multi') {
    param = `<div class="cheat-param"><span>Нажатий</span>${stepField(act, 'n', (b && b.n) || MULTI_N)}</div>`;
  }
  // While a pad capture is running its live "LT + RT…" readout replaces the value.
  const gpText = listenGp ? (opts.capturing || 'зажмите кнопки…') : gpLabel(b && b.gp);
  return `
    <div class="cheat-cfg-block">
      <div class="cheat-cfg-title">${esc(opts.title || act)}</div>
      ${opts.note ? `<div class="cheat-cfg-note">${esc(opts.note)}</div>` : ''}
      <div class="cheat-cfg-inputs">
        <button class="cheat-cap${listenKb ? ' listening' : ''}" data-act="${act}" data-kind="kb">
          <span class="cheat-cap-lbl">⌨ Клавиатура</span><span class="cheat-cap-val">${listenKb ? 'жду…' : esc(kbLabel(b && b.kb))}</span>
        </button>
        <button class="cheat-cap-x" data-act="${act}" data-clear="kb" title="Сбросить">✕</button>
        <button class="cheat-cap${listenGp ? ' listening' : ''}" data-act="${act}" data-kind="gp">
          <span class="cheat-cap-lbl">🎮 Геймпад</span><span class="cheat-cap-val">${esc(gpText)}</span>
        </button>
        <button class="cheat-cap-x" data-act="${act}" data-clear="gp" title="Сбросить">✕</button>
      </div>
      <div class="cheat-gest-row">${gestures}</div>
      <div class="cheat-param-row">${param}</div>
    </div>`;
}

/**
 * Attach the block's controls to a consumer's handlers. Called after every
 * re-render (the blocks are rebuilt wholesale, so there is nothing to detach).
 * @param {Element} root
 * @param {{onCapture:(act,kind)=>void, onClear:(act,kind)=>void,
 *          onMode:(act,mode)=>void, onParam:(act,param,value)=>void}} h
 */
export function wireBindingBlocks(root, h) {
  root.querySelectorAll('.cheat-cap').forEach((btn) => {
    btn.onclick = () => h.onCapture(btn.dataset.act, btn.dataset.kind);
  });
  root.querySelectorAll('.cheat-cap-x').forEach((btn) => {
    btn.onclick = () => h.onClear(btn.dataset.act, btn.dataset.clear);
  });
  root.querySelectorAll('.cheat-gest').forEach((btn) => {
    btn.onclick = () => h.onMode(btn.dataset.act, btn.dataset.mode);
  });
  root.querySelectorAll('input[data-param]').forEach((inp) => {
    inp.onchange = () => h.onParam(inp.dataset.act, inp.dataset.param, clampParam(inp.dataset.param, parseInt(inp.value, 10)));
  });
  root.querySelectorAll('.cheat-step-b').forEach((btn) => {
    btn.onclick = () => {
      const { act, param } = btn.dataset;
      const inp = root.querySelector(`input[data-act="${act}"][data-param="${param}"]`);
      const cur = inp ? parseInt(inp.value, 10) : (param === 'ms' ? HOLD_MS : MULTI_N);
      h.onParam(act, param, clampParam(param, cur + Number(btn.dataset.delta)));
    };
  });
}

// ---- reading the pads ------------------------------------------------------
export function navigatorPads() {
  return [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter(Boolean);
}

/** OR of every connected pad's buttons, so any controller can drive a binding. */
export function padButtonState() {
  const out = [];
  for (const p of navigatorPads()) {
    for (let i = 0; i < p.buttons.length; i++) if (p.buttons[i] && p.buttons[i].pressed) out[i] = true;
  }
  return out;
}

/**
 * Capture a pad combo. Every button pressed while ANYTHING is held is collected,
 * and the whole set is committed the moment everything is released — so pressing
 * LT and then RT a beat later still records "LT + RT" rather than just "LT".
 */
export class GpComboCapture {
  constructor() { this.raf = null; this.held = null; }
  get active() { return this.raf !== null; }
  /**
   * @param {(combo:number[])=>void} onCommit fired once, on release
   * @param {(combo:number[])=>void} [onProgress] fired while buttons go down
   */
  start(onCommit, onProgress) {
    this.stop();
    this.held = new Set();
    const tick = () => {
      if (this.raf === null) return;
      const state = padButtonState();
      let anyDown = false;
      for (let i = 0; i < state.length; i++) {
        if (state[i]) { this.held.add(i); anyDown = true; }
      }
      const combo = [...this.held].sort((a, b) => a - b);
      if (!anyDown && combo.length) { this.stop(); onCommit(combo); return; }
      if (onProgress) onProgress(combo);
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stop() {
    if (this.raf !== null) { cancelAnimationFrame(this.raf); this.raf = null; }
    this.held = null;
  }
}

// ---- runtime engine --------------------------------------------------------

/** Stable identity of an input, so two bindings on the same key/combo can be
 *  recognised as competing gestures. */
function inputSig(b) {
  const kb = b.kb ? `k${b.kb.code}/${!!b.kb.ctrl}/${!!b.kb.shift}/${!!b.kb.alt}` : '';
  const gp = b.gp ? `g${b.gp.join(',')}` : '';
  return kb + '|' + gp;
}

/**
 * Watches the keyboard and every connected pad and reports which bound action
 * fired. Consumers hand it a flat list of `{ id, kb, gp, mode, ms, n }` and get
 * `onFire(id)` back; `id` is opaque (the cheat panel passes an object, the save
 * panel a string).
 *
 * Tap and hold on the SAME input are resolved rather than both firing: the tap
 * is deferred to release and dropped if the hold already went off. That is what
 * makes "коротко нажал — сохранить, зажал — загрузить" work on one combo, and it
 * fixes the same clash for a cheat bound with on=нажать / off=зажать.
 */
export class HotkeyEngine {
  /** @param {{isPaused?:()=>boolean, onFire:(id:any)=>void}} opts */
  constructor(opts) {
    this.isPaused = opts.isPaused || (() => false);
    this.onFire = opts.onFire;
    this.entries = [];
    this.groups = new Map();
    this.gpRAF = null;
    this.listening = false;
    this._onKeyDown = (ev) => this.handleKeyDown(ev);
    this._onKeyUp = (ev) => this.handleKeyUp(ev);
    this._onBlur = () => this.handleBlur();
  }

  start() {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener('keydown', this._onKeyDown, false);
    window.addEventListener('keyup', this._onKeyUp, false);
    window.addEventListener('blur', this._onBlur);
  }

  stop() {
    if (!this.listening) return;
    this.listening = false;
    window.removeEventListener('keydown', this._onKeyDown, false);
    window.removeEventListener('keyup', this._onKeyUp, false);
    window.removeEventListener('blur', this._onBlur);
    this.setBindings([]);
  }

  /** Replace the watched set. Transient timing state is dropped with it, so a
   *  list edited mid-hold can't strand a timer or a half-counted tap. */
  setBindings(list) {
    this.groups = new Map();
    this.entries = (list || [])
      .filter((b) => b && (b.kb != null || normGp(b.gp) != null))
      .map((b) => {
        const e = {
          id: b.id, kb: b.kb || null, gp: normGp(b.gp),
          mode: b.mode || 'tap', ms: b.ms || HOLD_MS, n: b.n || MULTI_N,
          kbTaps: 0, kbLast: 0, kbHold: null, kbDown: false,
          gpPrev: false, gpHoldStart: 0, gpFired: false, gpTaps: 0, gpLast: 0,
        };
        e.sig = inputSig(e);
        let g = this.groups.get(e.sig);
        if (!g) { g = { hasHold: false, holdFired: false }; this.groups.set(e.sig, g); }
        if (e.mode === 'hold') g.hasHold = true;
        e.group = g;
        return e;
      });
    // A tap that shares its input with a hold can't fire on the press — it has
    // to wait and see whether the press turns into a hold.
    for (const e of this.entries) e.deferred = e.mode === 'tap' && e.group.hasHold;
    this.updateGpPoll();
  }

  paused() {
    if (this.isPaused()) return true;
    const ao = document.activeElement;
    return !!(ao && /^(INPUT|TEXTAREA|SELECT)$/.test(ao.tagName));
  }

  fire(entry) { this.onFire(entry.id); }

  /** Register one tap of a multi gesture; true once the count is reached. */
  multiTap(entry, src) {
    const now = performance.now();
    const last = src === 'kb' ? entry.kbLast : entry.gpLast;
    let taps = src === 'kb' ? entry.kbTaps : entry.gpTaps;
    taps = (now - last <= MULTI_WINDOW) ? taps + 1 : 1;
    if (src === 'kb') { entry.kbTaps = taps; entry.kbLast = now; }
    else { entry.gpTaps = taps; entry.gpLast = now; }
    if (taps >= entry.n) {
      if (src === 'kb') entry.kbTaps = 0; else entry.gpTaps = 0;
      return true;
    }
    return false;
  }

  kbMatch(e, ev) {
    return !!e.kb && ev.keyCode === e.kb.code
      && !!e.kb.ctrl === ev.ctrlKey && !!e.kb.shift === ev.shiftKey && !!e.kb.alt === ev.altKey;
  }

  handleKeyDown(ev) {
    if (ev.repeat || this.paused()) return;
    // Reset each group's "the hold already fired" memory on a fresh press.
    for (const e of this.entries) if (this.kbMatch(e, ev) && !e.kbDown) e.group.holdFired = false;
    for (const e of this.entries) {
      if (!this.kbMatch(e, ev)) continue;
      e.kbDown = true;
      if (e.mode === 'multi') { if (this.multiTap(e, 'kb')) this.fire(e); }
      else if (e.mode === 'hold') {
        if (e.kbHold == null) {
          e.kbHold = setTimeout(() => { e.kbHold = null; e.group.holdFired = true; this.fire(e); }, e.ms);
        }
      } else if (!e.deferred) this.fire(e);
    }
  }

  handleKeyUp(ev) {
    // Modifier state is ignored on release: letting go of Ctrl before the letter
    // still ends a "hold Ctrl+L" gesture.
    for (const e of this.entries) {
      if (!e.kb || ev.keyCode !== e.kb.code) continue;
      if (e.kbHold != null) { clearTimeout(e.kbHold); e.kbHold = null; }
      const wasDown = e.kbDown;
      e.kbDown = false;
      if (wasDown && e.deferred && !e.group.holdFired && !this.paused()) this.fire(e);
    }
  }

  /** A key released while the window is unfocused never delivers keyup here, so
   *  wipe pending holds on blur rather than fire from a key let go elsewhere. */
  handleBlur() {
    for (const e of this.entries) {
      if (e.kbHold != null) { clearTimeout(e.kbHold); e.kbHold = null; }
      e.kbDown = false;
    }
  }

  updateGpPoll() {
    const want = this.entries.some((e) => e.gp);
    if (want && this.gpRAF == null) this.gpRAF = requestAnimationFrame(() => this.gpTick());
    if (!want && this.gpRAF != null) { cancelAnimationFrame(this.gpRAF); this.gpRAF = null; }
  }

  gpTick() {
    this.gpRAF = null;
    if (!this.entries.some((e) => e.gp)) return;
    const paused = this.paused();
    const state = padButtonState();
    const now = performance.now();
    for (const e of this.entries) {
      if (!e.gp) continue;
      const down = e.gp.every((i) => !!state[i]);
      // Keep gpPrev current even while paused, so a combo held across a menu
      // close isn't seen as a fresh press the moment gameplay resumes.
      if (paused) { e.gpPrev = down; e.gpFired = down; continue; }
      const edge = down && !e.gpPrev;
      if (edge) e.group.holdFired = false;
      if (e.mode === 'multi') { if (edge && this.multiTap(e, 'gp')) this.fire(e); }
      else if (e.mode === 'hold') {
        if (edge) { e.gpHoldStart = now; e.gpFired = false; }
        if (down && !e.gpFired && now - e.gpHoldStart >= e.ms) {
          e.gpFired = true; e.group.holdFired = true; this.fire(e);
        }
        if (!down) e.gpFired = false;
      } else if (edge && !e.deferred) this.fire(e);
      else if (!down && e.gpPrev && e.deferred && !e.group.holdFired) this.fire(e);
      e.gpPrev = down;
    }
    this.gpRAF = requestAnimationFrame(() => this.gpTick());
  }
}
