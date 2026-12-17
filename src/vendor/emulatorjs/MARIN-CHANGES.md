# Modifications to EmulatorJS in MARIN

EmulatorJS is licensed GPL-3.0. GPL-3.0 §5(a) requires that a modified
copy "carry prominent notices stating that you modified it, and giving a
relevant date." This file records MARIN's changes to the vendored copy.

Bundled version: **EmulatorJS 4.2.3**
Upstream: https://github.com/EmulatorJS/EmulatorJS

## Changes (as of 2026-07-09)

`data/emulator.min.js`
- **Disabled the startup update/version-check network request.**
  `checkForUpdates()` was patched to return immediately so the app makes
  zero network calls and runs fully offline.
- **Localization of settings-section headers.** Settings section header
  strings (e.g. `"Graphics Settings"`) were wrapped in `localization(...)`
  so they honor the localization path like other UI strings.
- **Enabled the netplay button without debug mode.** The netplay button is
  gated on `this.netplayEnabled = (window.EJS_DEBUG_XX === true) && (window.EJS_EXPERIMENTAL_NETPLAY === true)`.
  The `EJS_DEBUG_XX` requirement was removed so the button can be shown in a
  release build via `EJS_EXPERIMENTAL_NETPLAY` alone (set by the app only when
  a LAN netplay server is configured).
- **Netplay save-state sync sent as JSON, not binary.** On join, the room owner
  sends the emulator save state to the joiner via `sendMessage({state: t})`
  where `t` is a `Uint8Array`. socket.io encodes that as a *binary* event with a
  nested attachment, which our native relay (socketioxide 0.14) does not support
  — it only detects binary placeholders at the top level of the args array, so
  the bytes were dropped and the joiner loaded an empty state and froze. Changed
  the send to `sendMessage({state: Array.from(t)})` so the state travels as a
  plain JSON number array; the receiver already does `new Uint8Array(t.state)`,
  which reconstructs it unchanged.
- **Netplay lockstep rewritten to a symmetric delay model.** Upstream's
  experimental lockstep was asymmetric and structurally unable to keep the two
  emulators in sync: the host applied its own input immediately (frame F) while
  the joiner applied that same input at frame F+10, and the joiner tracked
  frames with its own free-running counter — so the joiner's picture diverged
  and "lived its own life". Replaced the frame-sync in `Module.postMainLoop`,
  `netplay.simulateInput`, `netplay.reset` and the `sync-control` receive
  handler with a standard symmetric delay-based lockstep (both peers identical):
  any input pressed at local frame F is scheduled and applied on BOTH peers at
  frame F+10 (never applied immediately); every frame each peer emits a
  `sync-control` heartbeat marker for `currentFrame+10`; each peer advances only
  while `currentFrame <= peerFrame` (the highest frame the other peer has
  confirmed) and otherwise pauses, resuming when the peer's markers arrive. Also
  removed the per-frame `console.log` calls from the hot path. Net effect:
  deterministic, continuously-synced 2-player play on a LAN (input has a fixed
  ~10-frame delay, which is imperceptible at LAN latency).

No other EmulatorJS source files were modified. The libretro cores under
`data/cores/` are unmodified upstream libretro WebAssembly builds.
