// MARIN's own LAN netplay: a symmetric, delay-based lockstep run directly
// against the libretro core. It deliberately bypasses EmulatorJS' built-in
// netplay (which cannot work here: EmulatorJS' pause() calls
// gameManager.toggleMainLoop(0), fully halting the emscripten main loop, so its
// lockstep can never *wait* for a lagging peer without deadlocking).
//
// The unlock: the core's loop runs each frame through MainLoop.runIter ->
//   for (pre of MainLoop.preMainLoop) if (pre() === false) return;  // skip frame
//   callUserCallback(func);                                         // one emulated frame
//   for (post of MainLoop.postMainLoop) post();
// A preMainLoop that returns false SKIPS the frame but keeps the rAF loop and
// socket traffic alive — the stall primitive we need. player.js installs stable
// Module.preMainLoop / Module.postMainLoop stubs that delegate to the live
// NetplaySync instance (window.__marinNet).
//
// INPUT MODEL: per-frame *button-mask snapshot* (not edge events). Each frame a
// peer sends the ABSOLUTE state of its buttons for frame f+delay. The receiver
// applies, per player, only the bits that changed vs the last applied mask. This
// is robust: a late/duplicated packet can't leave a key stuck "held" — the next
// frame's mask re-asserts the correct absolute state. (Edge events could lose a
// "release" and make the character run forever.)
//
// Transport is the same tiny socket.io contract the in-app Rust relay speaks
// (src-tauri/src/netplay.rs): open-room / join-room / data-message + /list.

const DEFAULT_DELAY = 1;   // input-delay frames. 1 (~16 ms) is the practical floor:
                           // deterministic lockstep can't apply an input on the SAME
                           // frame on both machines with any network latency, so 0
                           // desyncs. Higher = more jitter/stall headroom. Host-
                           // authoritative, tunable via the "Сеть" slider (seg.netplay.delay).
const DEFAULT_AUTOSYNC_S = 15;  // periodic host state-resync interval (seconds). Even under
                                // deterministic lockstep a core can slowly drift (audio RNG,
                                // FP rounding), so the host re-ships its state on this cadence
                                // to snap both peers back together. 0 = off. Host-authoritative,
                                // tunable via the "Сеть" slider (seg.netplay.autosync).
const BTN_BITS = 24;       // gameplay RetroPad buttons 0..23 (24+ are state hotkeys)
const ROOM_NAME = 'MARIN';
const JOIN_RETRY_MS = 1000;
const SYNC_TIMEOUT_MS = 10000;   // give up waiting for host state -> play solo
const DISCONNECT_GRACE_MS = 8000; // freeze this long on a dropped link before going solo
const CHECK_FRAMES = 30;   // desync detector: both peers hash core state every N
                           // frames (at the same frame#) and compare. 0 = off.
                           // TEMPORARY diagnostic — hashing serializes the state
                           // (a small hitch), so keep the cadence coarse-ish.
const CK_CHUNKS = 16;      // hash the state in N chunks so a mismatch localizes:
                           // a single differing chunk = one volatile buffer (audio,
                           // counters, padding) i.e. a FALSE desync; all chunks
                           // differing = the cores genuinely diverged.

function uid() {
  const r = () => (65536 * (1 + Math.random()) | 0).toString(16).slice(1);
  return r() + r() + '-' + r() + '-' + r() + '-' + r() + '-' + r() + r() + r();
}

export class NetplaySync {
  /**
   * @param {object} E       window.EJS_emulator (EmulatorJS instance)
   * @param {object} cfg      { mode: 'host'|'client', url, delay }  (from `seg.netplay`)
   * @param {number} gameId   stable per-ROM id (must match on both peers)
   */
  constructor(E, cfg, gameId) {
    this.E = E;
    this.gm = E.gameManager;
    this.url = String(cfg.url).replace(/\/+$/, '');
    this.host = cfg.mode === 'host';
    this.gameId = gameId;
    this.domain = window.location.host;
    // Input delay (frames). Must be identical on both peers, so the HOST's value
    // is authoritative and is sent to the client in the sync handshake.
    this.delay = Number.isFinite(cfg.delay) ? Math.max(1, cfg.delay | 0) : DEFAULT_DELAY;
    // Periodic auto-resync interval, in ms (0 = off). Host-only: the host drives
    // every state resync, so only its value matters. Stored in seconds by the UI.
    this.autoSyncMs = (Number.isFinite(cfg.autoSync) ? Math.max(0, cfg.autoSync) : DEFAULT_AUTOSYNC_S) * 1000;

    this.myIndex = this.host ? 0 : 1;
    this.peerIndex = this.myIndex ^ 1;
    this.userId = uid();
    this.sessionId = this.host ? uid() : null;

    this.socket = null;
    this.players = null;
    this.active = false;      // room established
    this.status = 'connecting';

    // lockstep state
    this.base = null;         // getFrameNum() that maps to local frame 0
    this._lastSyncAt = 0;     // performance.now() of the last state (re)sync; drives autoSync
    this.syncing = false;     // true => hold the emulator (preMainLoop returns false)
    this.epoch = 0;           // bumped on every (re)sync; stale messages are dropped
    this.peerFrame = 0;       // highest local frame the peer has confirmed
    this.lastSent = -1;       // last frame we've planned/sent a mask for

    // input: absolute button-mask snapshots
    this.myButtons = 0;                 // my currently-held buttons (bitmask)
    this.myFrames = {};                 // frame -> my mask (planned delay frames ahead)
    this.peerFrames = {};               // frame -> peer's mask
    this.lastApplied = { 0: 0, 1: 0 };  // player -> last mask pushed into the core
    this._needInputReset = false;       // release all core buttons after a (re)sync

    this.stalled = false;
    this.resyncs = 0;         // full state resyncs applied (diagnostic)
    this._syncTimer = null;
    this._dcTimer = null;     // grace timer after a dropped link before going solo

    // Desync detector (diagnostic): per-frame state hashes compared across peers.
    this._myCk = {};          // frame -> my state hash
    this._peerCk = {};        // frame -> peer's state hash
    this._ckOK = 0;           // highest frame confirmed identical on both peers
    this._ckDesync = 0;       // first frame found to differ (0 = still in sync)
    this._ckChecks = 0;       // comparisons made

    // Cooperative menu pause: lockstep can't pause a single side without
    // desyncing, so a modal menu freezes BOTH peers (see setMenuPause / pre()).
    this.localMenu = false;   // a modal (control mapper, …) is open on this machine
    this.peerMenu = false;    // the peer signalled its menu is open
    this.peerMenuLabel = '';  // short text for the peer's on-screen overlay

    this._installInputHook();
  }

  get armed() { return this.status === 'playing' && this.base !== null; }

  // ---- connection ---------------------------------------------------------

  connect() {
    const io = window.io;
    if (!io) { this.status = 'no-socketio'; return; }
    this.socket = io(this.url, { transports: ['websocket', 'polling'] });
    this.socket.on('connect', () => this._onConnect());
    this.socket.on('disconnect', () => this._onDisconnect());
    this.socket.on('data-message', (m) => this._onMessage(m));
    this.socket.on('users-updated', (p) => this._onUsers(p));
  }

  _extra(sid) {
    return {
      domain: this.domain, game_id: this.gameId, room_name: ROOM_NAME,
      player_name: this.host ? 'P1' : 'P2', userid: this.userId, sessionid: sid,
    };
  }

  _onConnect() {
    clearTimeout(this._dcTimer); // (re)connected: cancel the go-solo fallback
    if (this.host) {
      this.socket.emit('open-room', { extra: this._extra(this.sessionId), maxPlayers: 2, password: '' }, (err) => {
        if (err) { this.status = 'err:' + err; return; }
        this.active = true;
        this.status = 'waiting'; // for a peer to join
      });
    } else {
      this._joinFirstRoom();
    }
  }

  async _joinFirstRoom() {
    // Find the room hosting THIS ROM (game_id). Domain is intentionally omitted
    // from the query: the relay treats an empty `domain=` as "match nothing".
    try {
      const res = await fetch(this.url + '/list?game_id=' + encodeURIComponent(String(this.gameId)));
      const rooms = JSON.parse(await res.text());
      const sids = Object.keys(rooms);
      if (!sids.length) { this.status = 'no-room'; setTimeout(() => this._joinFirstRoom(), JOIN_RETRY_MS); return; }
      this.sessionId = sids[0];
      this.socket.emit('join-room', { extra: this._extra(this.sessionId) }, (err, players) => {
        if (err) { this.status = 'err:' + err; setTimeout(() => this._joinFirstRoom(), JOIN_RETRY_MS); return; }
        this.active = true;
        this._setIndex(players);
        // Freeze and wait for the host's state; fall back to solo if it never comes.
        this.syncing = true;
        this.status = 'joined';
        clearTimeout(this._syncTimer);
        this._syncTimer = setTimeout(() => {
          if (this.status !== 'playing') { this.syncing = false; this.status = 'sync-timeout'; }
        }, SYNC_TIMEOUT_MS);
      });
    } catch (e) {
      this.status = 'list-fail'; setTimeout(() => this._joinFirstRoom(), JOIN_RETRY_MS);
    }
  }

  _setIndex(players) {
    this.players = players;
    const i = Object.keys(players || {}).indexOf(this.userId);
    if (i >= 0) { this.myIndex = i; this.peerIndex = i ^ 1; }
  }

  _onUsers(players) {
    this._setIndex(players);
    // A peer joined OR re-joined after a reconnect: (re)ship our state so it
    // starts from the exact same frame. Guarded by !syncing so a burst of
    // users-updated events can't kick off overlapping resyncs.
    if (this.host && Object.keys(players || {}).length >= 2 && !this.syncing) {
      this._sendStateSync();
    }
  }

  _onDisconnect() {
    // Don't sprint ahead solo while the link is momentarily down — that is exactly
    // how the two games drift into separate timelines ("his fight ended, mine's
    // still going"). Freeze and wait for a reconnect; only fall back to solo play
    // if the peer is really gone (no reconnect within the grace period).
    this.active = false;
    this.peerMenu = false; // don't stay frozen waiting on a menu from a gone peer
    clearTimeout(this._dcTimer);
    if (this.armed) {
      this.syncing = true;      // hold the emulator (pre() returns false)
      this.status = 'link-lost';
      this._dcTimer = setTimeout(() => {
        this.syncing = false;
        this.base = null;
        this.status = 'solo';
      }, DISCONNECT_GRACE_MS);
    } else {
      this.syncing = false;
      this.base = null;
      this.status = 'disconnected';
    }
  }

  // ---- state sync (host authoritative) ------------------------------------

  /** Host: freeze, snapshot state, and ship it. Used for the initial sync, for a
   *  peer that re-joins after a reconnect (_onUsers), and for manual resync
   *  (requestResync / F8). Two rAFs guarantee the loop is actually frozen first,
   *  so the snapshot and `base` line up on an unchanging frame. */
  _sendStateSync() {
    this.syncing = true;
    this.status = 'syncing';
    // Push the next auto-resync a full interval out from THIS sync, whatever
    // triggered it (initial / reconnect / manual F8 / auto) — so a manual resync
    // resets the clock too and we never double up.
    this._lastSyncAt = performance.now();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const state = this.gm.getState();
      this.epoch++;
      this.base = this.gm.functions.getFrameNum();
      this._resetQueues();
      // `delay` travels with the state so both peers schedule inputs identically.
      this._send({ state: Array.from(state), ep: this.epoch, delay: this.delay });
      // stays syncing until the peer acks {ready}
    }));
  }

  _resetQueues() {
    this.myFrames = {};
    this.peerFrames = {};
    this.peerFrame = 0;
    this.lastSent = -1;
    this._needInputReset = true; // release stale held buttons, rebuild from masks
    // A (re)sync forces both cores identical again and restarts frame# from base,
    // so clear the desync detector's per-frame hashes and its verdict.
    this._myCk = {};
    this._peerCk = {};
    this._ckOK = 0;
    this._ckDesync = 0;
  }

  // ---- cooperative menu pause & manual resync -----------------------------

  /** A local modal (control mapper, cheats, …) opened or closed. In lockstep we
   *  cannot pause just one side without desyncing, so freeze BOTH: pre() stalls
   *  while either side's menu is open, and the peer shows a framed overlay. Both
   *  resume from the same frame, so the session stays in sync. */
  setMenuPause(open, label = '') {
    open = !!open;
    if (this.localMenu === open) return;
    this.localMenu = open;
    this._send({ menu: open ? 1 : 0, label: String(label || '') });
  }

  /** Force the session back into sync (manual recovery for core drift). The host
   *  re-ships its state; a client asks the host to do so. */
  requestResync() {
    if (!this.active) return false;
    if (this.host) { if (!this.syncing) this._sendStateSync(); }
    else this._send({ resyncReq: 1 });
    return true;
  }

  // ---- message pump -------------------------------------------------------

  _send(obj) { if (this.socket) this.socket.emit('data-message', obj); }

  _onMessage(m) {
    if (!m || typeof m !== 'object') return;

    // Client: adopt host state (initial sync).
    if (m.state) {
      clearTimeout(this._syncTimer);
      this.syncing = true;
      if (this.status === 'playing') this.resyncs++;
      requestAnimationFrame(() => {
        this.gm.loadState(new Uint8Array(m.state));
        this.epoch = m.ep || 0;
        if (typeof m.delay === 'number') this.delay = Math.max(1, m.delay | 0); // adopt host's
        this.base = this.gm.functions.getFrameNum();
        this._resetQueues();
        this.status = 'playing';
        this.syncing = false;
        this._send({ ready: 1, ep: this.epoch });
      });
      return;
    }

    // Host: peer finished loading -> resume in lockstep.
    if (m.ready) {
      if (this.host && m.ep === this.epoch) { this.status = 'playing'; this.syncing = false; }
      return;
    }

    // Peer opened/closed a modal menu (control mapper, …). Not epoch-scoped: we
    // must honour it regardless of sync state. pre() freezes while peerMenu is set;
    // the UI shows an overlay. (See setMenuPause.)
    if (m.menu !== undefined) {
      this.peerMenu = !!m.menu;
      this.peerMenuLabel = typeof m.label === 'string' ? m.label : '';
      return;
    }

    // Peer asked us to re-sync (manual recovery). Only the host is authoritative.
    if (m.resyncReq) {
      if (this.host && this.active && !this.syncing) this._sendStateSync();
      return;
    }

    // Epoch-scoped; ignore stragglers from before a (re)sync.
    if (m.ep !== this.epoch) return;

    // Per-frame button-mask snapshot: hb = peer's current frame, fr = the frame
    // this mask applies to (= hb + delay), m = absolute button bitmask.
    if (m.fr !== undefined) {
      if (m.hb > this.peerFrame) this.peerFrame = m.hb;
      this.peerFrames[m.fr] = m.m | 0;
    }

    // Peer's state chunk hashes for a check frame (desync detector): [f, size, chunks].
    if (m.ck) {
      this._peerCk[m.ck[0]] = { size: m.ck[1], chunks: m.ck[2] };
      this._compareCk(m.ck[0]);
    }
  }

  // ---- input interception -------------------------------------------------

  _installInputHook() {
    const gm = this.gm;
    const orig = gm.simulateInput.bind(gm);
    this._origInput = orig;
    gm.simulateInput = (player, btn, val) => {
      // Not yet in a synced game: behave exactly like single-player.
      if (!this.armed) { if (!this.syncing) orig(player, btn, val); return; }
      if (btn >= BTN_BITS) return; // 24+ are save/load-state hotkeys: never sync
      // Track only the absolute held state of my buttons; the mask is planned and
      // applied in pre(). (A nonzero value = pressed; analog is coarse, 2D-only.)
      const bit = 1 << btn;
      if (val) this.myButtons |= bit; else this.myButtons &= ~bit;
    };
  }

  /** Push an absolute button mask for `player` into the core, touching only the
   *  bits that changed since last time (deterministic bit order on both peers). */
  _applyMask(player, mask) {
    const prev = this.lastApplied[player] || 0;
    if (mask === prev) return;
    for (let b = 0; b < BTN_BITS; b++) {
      const cur = (mask >> b) & 1, old = (prev >> b) & 1;
      if (cur !== old) this.gm.functions.simulateInput(player, b, cur);
    }
    this.lastApplied[player] = mask;
  }

  _resetCoreInput() {
    this._needInputReset = false;
    for (const p of [0, 1]) {
      for (let b = 0; b < BTN_BITS; b++) this.gm.functions.simulateInput(p, b, 0);
      this.lastApplied[p] = 0;
    }
  }

  // ---- the frame gate (called from Module.preMainLoop every rAF tick) ------

  /** @returns {boolean} false => skip this emulated frame (stall), else run it. */
  pre() {
    if (this.syncing) { this.stalled = true; return false; }
    // A modal menu is open on either side: freeze the game on BOTH peers so no one
    // advances a frame (the rAF loop + socket stay alive, so we resume together
    // from the same frame — this never desyncs, unlike EmulatorJS pause() which
    // halts the whole main loop and strands the other peer).
    if (this.localMenu || this.peerMenu) { this.stalled = true; return false; }
    if (!this.armed) return true; // pre-room / solo: run normally
    if (this._needInputReset) this._resetCoreInput();

    // Host: periodic full-state resync to correct any accumulated core drift.
    // Only with a peer actually present (2 in the room) and not mid-sync — which
    // is guaranteed here, since a live `syncing` already returned false up top.
    if (this.host && this.autoSyncMs > 0 && this.active
        && Object.keys(this.players || {}).length >= 2
        && performance.now() - this._lastSyncAt >= this.autoSyncMs) {
      this._sendStateSync();
      this.stalled = true;
      return false;
    }

    const f = this.gm.functions.getFrameNum() - this.base;

    // Plan + send my button mask for frame f+delay (once per frame). This doubles
    // as the heartbeat (hb=f => I've sent everything through f+delay).
    const target = f + this.delay;
    if (target > this.lastSent) {
      this.lastSent = target;
      this.myFrames[target] = this.myButtons;
      this._send({ hb: f, fr: target, m: this.myButtons, ep: this.epoch });
    }

    // Gate: don't run ahead of the frames the peer has confirmed.
    if (f > this.peerFrame + this.delay) { this.stalled = true; return false; }
    this.stalled = false;

    // Apply both players' absolute button state for THIS frame, then run it.
    this._applyMask(this.myIndex, this._maskAt(this.myFrames, f, this.myIndex));
    this._applyMask(this.peerIndex, this._maskAt(this.peerFrames, f, this.peerIndex));

    // Desync detector: both peers hash state at the SAME frame f (inputs 0..f-1
    // applied, frame f about to run) and compare. Diagnostic only.
    if (CHECK_FRAMES > 0 && f > 0 && f % CHECK_FRAMES === 0) this._checkSync(f);

    if (f % 120 === 0) this._prune(f);
    return true;
  }

  post() { /* reserved; all logic lives in pre() */ }

  /** Mask for frame f; if missing (start-up gap), hold the last applied state. */
  _maskAt(frames, f, player) {
    const v = frames[f];
    return v === undefined ? (this.lastApplied[player] || 0) : v;
  }

  _prune(f) {
    for (const k in this.myFrames) if (+k < f - 8) delete this.myFrames[k];
    for (const k in this.peerFrames) if (+k < f - 8) delete this.peerFrames[k];
  }

  // ---- desync detector (diagnostic) ---------------------------------------

  /** FNV-1a hash of the core's serialized state, in CK_CHUNKS pieces, read straight
   *  from the WASM heap (no copy). saveStateInfo() returns "size|ptr|ok"; the bytes
   *  live at HEAPU8[ptr..ptr+size]. Serializing has a cost, so this runs only every
   *  CHECK_FRAMES. Chunking localizes a mismatch (see CK_CHUNKS). */
  _stateChunks() {
    try {
      const info = this.gm.functions.saveStateInfo().split('|');
      if (info[2] !== '1') return null;
      const size = parseInt(info[0], 10), ptr = parseInt(info[1], 10);
      const heap = this.gm.Module.HEAPU8;
      const per = Math.ceil(size / CK_CHUNKS);
      const chunks = new Array(CK_CHUNKS);
      for (let c = 0; c < CK_CHUNKS; c++) {
        const s = ptr + c * per, e = Math.min(ptr + size, s + per);
        let h = 0x811c9dc5 >>> 0;
        for (let i = s; i < e; i++) { h ^= heap[i]; h = Math.imul(h, 0x01000193) >>> 0; }
        chunks[c] = h >>> 0;
      }
      return { size, chunks };
    } catch { return null; }
  }

  /** Compare my chunk hashes and the peer's for the same frame once both are in.
   *  Records the FIRST divergence: which frame, which chunks, and both sizes. */
  _compareCk(f) {
    const mine = this._myCk[f], peer = this._peerCk[f];
    if (!mine || !peer) return;
    this._ckChecks++;
    let mask = 0;
    for (let i = 0; i < CK_CHUNKS; i++) if (mine.chunks[i] !== peer.chunks[i]) mask |= (1 << i);
    if (!mask && mine.size === peer.size) { if (f > this._ckOK) this._ckOK = f; return; }
    if (!this._ckDesync) {
      this._ckDesync = f;
      this._ckMask = mask;
      this._ckSizes = mine.size + '/' + peer.size;
    }
  }

  /** Emit + compare state chunk hashes at frame f (called from pre() on cadence). */
  _checkSync(f) {
    if (this._myCk[f] !== undefined) return;
    const c = this._stateChunks();
    if (!c) return;
    this._myCk[f] = c;
    this._send({ ck: [f, c.size, c.chunks], ep: this.epoch });
    this._compareCk(f);
    const cutoff = f - 4 * CHECK_FRAMES;
    for (const k in this._myCk) if (+k < cutoff) delete this._myCk[k];
    for (const k in this._peerCk) if (+k < cutoff) delete this._peerCk[k];
  }

  // ---- HUD ----------------------------------------------------------------

  statusLine() {
    const role = this.host ? 'HOST' : 'PEER';
    const f = this.armed ? this.gm.functions.getFrameNum() - this.base : 0;
    const menu = this.localMenu ? ' MENU' : (this.peerMenu ? ' PMENU' : '');
    const as = this.host ? (this.autoSyncMs ? ` as${this.autoSyncMs / 1000}` : ' as-off') : '';
    // Desync detector: syncOK<lastConfirmedFrame> while identical; on divergence
    // DESYNC@<frame> ch:<bitmask of differing chunks> sz:<mySize/peerSize>.
    // A single ch bit = one volatile buffer (false alarm); ch:0xffff = real drift.
    const ck = this._ckDesync
      ? ` DESYNC@${this._ckDesync} ch:0x${(this._ckMask >>> 0).toString(16).padStart(4, '0')} sz:${this._ckSizes}`
      : ` syncOK${this._ckOK}(${this._ckChecks})`;
    return `net ${role} p${this.myIndex} ${this.status} f${f} pf${this.peerFrame}`
      + ` d${this.delay}` + as + (this.stalled ? ' STALL' : '') + menu + ` rs${this.resyncs}` + ck;
  }

  destroy() {
    try { if (this._origInput) this.gm.simulateInput = this._origInput; } catch { /* ignore */ }
    try { if (this.socket) this.socket.disconnect(); } catch { /* ignore */ }
    clearTimeout(this._syncTimer);
    clearTimeout(this._dcTimer);
  }
}
