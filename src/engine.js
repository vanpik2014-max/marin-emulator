// Which emulator engine runs a system.
//
// MARIN has two. EmulatorJS (WASM cores, vendored under src/vendor) runs
// everything and is what the app shipped with. The native libretro host
// (src-tauri/src/psx/) loads a real .dll on a Rust game thread — it already owns
// PS1 and every netplay session, because only a native core is deterministic
// enough for lockstep.
//
// For NES and the Mega Drive both engines can run the same game, so which one
// does is a choice, and this module is where it lives. It is OPT-IN, and the
// reason is save states: they are a dump of a specific core build's internals,
// so a state written by the WASM fceumm will not load into the native fceumm or
// the other way round. Battery saves (SRAM) are plain cartridge memory and cross
// over fine. Switching the toggle back makes the old slots readable again — that
// is the whole migration story, and why this is a switch rather than a rewrite.
//
// Netplay does NOT consult this: a network session is native either way, since
// the WASM cores desync. Only solo play asks.

// Systems the native host has a core for, and the DLL each one loads. The file
// is resolved next to MARIN.exe (see resolve_named_core in src-tauri); a bare
// name is all `native_launch` will accept.
export const NATIVE_CORES = {
  nes: 'fceumm_libretro.dll',
  segaMD: 'genesis_plus_gx_libretro.dll',
};

const KEY = 'seg.engine';

function read() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    return (v && typeof v === 'object') ? v : {};
  } catch { return {}; }
}

/**
 * Does solo play of `sys` go through the native host? Yes, wherever there is a
 * native core for it.
 *
 * This used to be a per-console opt-in with a «Движок» button in the library
 * (the panel below, now unreachable). The switch is gone: the native cores are
 * what MARIN runs on every other path, and keeping the WASM ones as the default
 * meant the tested path was the one nobody was on. Save states written by the
 * WASM cores do not load here — that is the cost, and it is why the stored
 * choice is still read/written below rather than dropped: the panel can be put
 * back with one button in index.html if those slots have to be reachable again.
 *
 * A core that refuses to load still falls back to EmulatorJS (see player.js).
 */
export function nativeEnabled(sys) {
  return !!NATIVE_CORES[sys];
}

export function setNativeEnabled(sys, on) {
  if (!NATIVE_CORES[sys]) return;
  const v = read();
  if (on) v[sys] = true; else delete v[sys];
  try { localStorage.setItem(KEY, JSON.stringify(v)); } catch { /* ignore */ }
}

// ---- panel ----------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Wire the library's «Движок» button. `systems` is SYSTEMS from systems.js —
 *  passed in so this module stays free of an import cycle back into the app. */
export function initEngineModal(systems) {
  const modal = document.getElementById('engModal');
  const list = document.getElementById('engList');
  const btn = document.getElementById('engBtn');
  const close = document.getElementById('engClose');
  if (!modal || !list || !btn) return;

  const render = () => {
    list.innerHTML = Object.keys(NATIVE_CORES).map((sys) => {
      const meta = (systems && systems[sys]) || {};
      const on = nativeEnabled(sys);
      return `<label class="rmb-switch">
        <input type="checkbox" data-sys="${esc(sys)}"${on ? ' checked' : ''} />
        <span class="rmb-switch-text">
          <span class="rmb-switch-title">${esc(meta.full || sys)}</span>
          <span class="rmb-switch-sub">${on ? 'Нативное ядро' : 'Встроенный движок'}</span>
        </span>
      </label>`;
    }).join('');
    list.querySelectorAll('[data-sys]').forEach((el) => {
      el.onchange = () => { setNativeEnabled(el.dataset.sys, el.checked); render(); };
    });
  };

  const open = () => { render(); modal.hidden = false; };
  const hide = () => { modal.hidden = true; };
  btn.onclick = open;
  if (close) close.onclick = hide;
  modal.addEventListener('click', (e) => { if (e.target === modal) hide(); });
  window.addEventListener('keydown', (e) => {
    if (!modal.hidden && e.key === 'Escape') { e.preventDefault(); hide(); }
  });
}
