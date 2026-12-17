// The machinery behind the picture panel's live preview, kept out of player.js
// so it can be exercised without an emulator — tools/picture-preview-test.html
// imports THIS module, not a copy of it, so the test cannot drift away from
// the code that runs.
//
// Everything here is deliberately free of the DOM, of Tauri and of the emulators:
// the panel's job is to put a change on the screen and to leave the game where
// it found it, and both are worth pinning down on their own.
//
// The three rules these helpers exist to enforce:
//
//   1. A preview is done when the new picture is ON THE SCREEN, not when the
//      clock says it should be. Counting frames instead of waiting for them was
//      a guess, and a guess that loses is a filter that is applied but never
//      shown — which the player can only tell apart from "the filter does not
//      work" by leaving the game and coming back.
//
//   2. A request that arrives while another one is running is not dropped. It
//      used to be: the setting landed, the picture never showed it, and the
//      player had to go back into the game to find out what they had picked.
//
//   3. The newest request is the one that ends up applied AND painted. Two
//      overlapping applies used to race, and the loser won the renderer: the
//      menu said one filter, the screen showed another, and neither appeared
//      until the game was left and came back.

/**
 * Wait until `pred` is true, or until `timeoutMs` is up.
 *
 * Resolves with whether the condition was met — a preview that ran out of time
 * still has to put the brake back on, so "false" is an answer, not an error.
 */
export function waitUntil(pred, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let settled = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const step = () => {
      if (settled) return;
      let ok = false;
      try { ok = !!pred(); } catch { ok = false; }
      if (ok) return settle(true);
      if (now() - t0 >= timeoutMs) return settle(false);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(step);
      else setTimeout(step, 16);
    };
    step();
    // The backstop. The timeout is checked inside the animation frame, and the
    // animation frames stop when the page is not being painted — the native
    // dropdown of the filter row takes the focus away from the window and the
    // page is left alone. A promise that never settles is worse than one that
    // settles late: every later change queues behind it, so nothing happens
    // until the player clicks the game back.
    setTimeout(() => settle(false), timeoutMs + 50);
  });
}

/**
 * One preview at a time; the newest request wins.
 *
 * `run` is one lap: rewind, let the core draw with the new setting, put the
 * brake back on. A request that comes in while a lap is running is remembered
 * and run next — it is never dropped, and it is never run twice.
 */
export function createPreviewRunner(run) {
  let running = false;
  let queued = false;
  return async function request(...args) {
    if (running) { queued = true; return; }
    running = true;
    try {
      do {
        queued = false;
        await run(...args);
      } while (queued);
    } finally {
      running = false;
    }
  };
}

/**
 * Applies come one at a time, and the newest pick is the one that ends up on
 * the screen.
 *
 * `apply(key)` does the work and answers with the key that ENDED UP applied
 * (the same key on success, a fallback when the renderer had to give up, and
 * null when the row is being taken away). `onApplied(key)` is called for the
 * pick that was actually kept — that is where the picture is repainted.
 */
export function createShaderApplier(apply, onApplied) {
  let wanted = null;
  let applying = false;
  return async function pick(key) {
    if (!apply || key == null) return;
    wanted = key;
    // An apply is already in flight: it will pick the newest key up when it
    // gets there, so this one does not start a second apply of its own.
    if (applying) return;
    applying = true;
    try {
      while (wanted != null) {
        const want = wanted;
        wanted = null;
        const eff = await apply(want);
        // The row is going away (this renderer cannot filter at all) — there is
        // nothing left to mark, and nothing left for a newer pick to wait for.
        if (eff == null) { wanted = null; break; }
        // A newer pick arrived while this one was being applied: it goes next,
        // and the picture is repainted for it — not for this one.
        if (wanted != null) continue;
        await onApplied(eff);
      }
    } finally {
      applying = false;
    }
  };
}
