// MARIN: rumble driven by the game's own audio.
//
// The Mega Drive and the NES have no rumble at all — their controller ports are
// read-only from the console's side (the console clocks a shift register and
// reads buttons back; there is no "spin the motor" command in the protocol), so
// no ROM ever asks for it and there is nothing inside a core to hook. The only
// honest source of a "something just hit you" signal is what the game already
// tells the player: the sound.
//
// Three gates have to agree before we buzz the pad.
//
// 1. FLUX — "did anything just happen". Per frame we sum how much every FFT bin
//    ROSE since the previous frame. A sustained note contributes nothing (it
//    isn't rising); only attacks spike. The bar floats on a rolling mean of
//    recent flux, so a loud game and a quiet one both behave with no user input.
//    A soundtrack that SLIDES — vibrato, portamento, arpeggio — does spike this
//    (see the `slide` phase in the harnesses), which raises the bar for
//    everything else; gate 2 is what stops that becoming a false buzz.
//
// 2. FILL — "was it a noise, or a note". The share of bins sitting within 20 dB
//    of the spectral peak, i.e. a cheap spectral-flatness proxy. Explosions and
//    drums are the noise channel and smear energy across the whole spectrum;
//    a pulse/square lead is a COMB of harmonics with deep valleys between them,
//    so only a few percent of its bins are near the peak.
//
// 3. SUSTAIN — "was it a drum, or a blast". Passing gates 1+2 only ARMS a hit;
//    it fires when the spectrum has STAYED noise-like for SUSTAIN_MS more, and
//    is cancelled if fill collapses first. A hi-hat in the soundtrack is,
//    frame for frame, a small explosion — same channel, same spectrum, and if
//    it's mixed loud it sails through gates 1+2 — but it cannot fake DURATION:
//    its noise dies with its ~20ms envelope, while even the smallest explosion
//    holds the spectrum full for twice that. The cost is SUSTAIN_MS of extra
//    latency on real hits, which is under a motor spin-up and imperceptible.
//
// Gates 2 and 3 do the real work, and neither is the gate this started with.
// The first cut tried "how many bins rose at once", on the theory that music is
// narrowband — which is flat wrong for chiptune, where the channels are
// literally square waves whose harmonics reach Nyquist and all shift together
// on a note change. Measured against a synthetic square-wave melody, hi-hats
// (quiet and loud) and noise bursts (tools/rumble-probe.html re-runs the
// measurement): flux and rise-count overlapped across the board, FILL separated
// music from noise (melody never passed 0.08; noise events reached 0.6-0.9)
// but NOT loud hats from explosions (hat onsets hit 0.63-0.86) — while the
// noise-RUN length separated those with an empty gap: loud hats held fill high
// for 16-18ms, 60ms bursts for ~50ms. Hence SUSTAIN_MS 30 parked between hat and
// blast — and 60ms bursts are the SMALL end of explosion SFX, so the margin only
// grows from there.
//
// The fill BAR that came out of the same measurement, however, was wrong, and it
// took a live game to see why: every one of those numbers was taken with the
// noise event setting the spectral peak itself. In a game the soundtrack keeps
// playing through the explosion and keeps the peak, so a real hit lands near
// 0.30 rather than 0.6-0.9 and the bar sat above every hit there was. See
// `gates()`; the separation from music survived intact, only the threshold moved.
//
// One caveat the probe makes visible and no amount of tuning removes: a run is
// counted in PROCESSED FRAMES, so both ends of that gap are quantised to
// TICK_MS. It is not an artefact of the FFT window — halving the window does not
// move either end (see `fftSize`) — and it is why SUSTAIN_MS has a floor.
//
// What this still cannot do, in the order the harnesses expose it:
//
// - Percussion that genuinely SUSTAINS its noise — open hats, long snares,
//   shakers — is physically an explosion to any spectral test, and will buzz.
// - A soundtrack that slides constantly roughly DOUBLES the bar it leaves in the
//   flux history (thr ~17 -> ~35 on rumble-test's phase 3), and a hit mixed near
//   that bar is starved. Sliding music is not a corner case, it is most chiptune.
//   The obvious fix — a max-filtered flux that ignores slides — was measured and
//   backfired (see the flux loop); the bar height is still an open problem.
//
// That is why sensitivity is a slider, per game, and why the panel draws the
// gates live: both failures are audible to the player long before they are
// diagnosable from here.

// Two stores, same shape as the control mapper's: `seg.rumble` is the setting
// every game inherits, `seg.rumble.<id>` is one game's own override. Per-game
// matters here because the gates are tuned against a specific soundtrack — a
// game with a busy percussion track needs a lower sensitivity than a quiet
// platformer, and before this the two fought over one slider.
// Strength deliberately does NOT live here any more (see rumble-out.js): how
// hard the motors are driven is a property of the pad in your hands, while
// sensitivity is a property of this game's soundtrack. They used to share one
// slider, which meant re-tuning a game after swapping pads and vice versa.
// What this module produces is the INTENT of a hit in 0..1; rumble-out.js
// decides what that turns into on the hardware — including, now, how long it
// lasts, which is the one number from over there this module has to read back
// (see `fireHit`). Not a cycle: rumble-out knows nothing about this file.
import { hitLenMs } from './rumble-out.js';

const DEFAULT_KEY = 'seg.rumble';
// `tex` is how hard the bass layer hums, `texSens` is how much bass it takes to
// start. They are genuinely two questions — a game with a constant low drone
// wants a high threshold and any strength, a game with rare heavy moments wants
// the opposite — and one dial could only ever answer one of them.
const DEFAULTS = { on: true, sens: 0.5, tex: 0, texSens: 0.5 };

const HIST = 48;            // ~0.8s at 60fps: the adaptive baseline window
const REFRACTORY_MS = 110;  // min gap between hits, else a burst becomes one long buzz
const REFRACTORY_PAD_MS = 40; // ...and the gap can never be shorter than the hit
                            // itself plus this. A hit landing inside the
                            // previous one's attack preempts it at the same full
                            // force, so the two do not read as two hits — they
                            // read as one drive that never lets go, which is the
                            // exact failure REFRACTORY_MS exists to prevent.
                            // Since the attack is now the player's to set (see
                            // rumble-out.js), the floor has to follow it rather
                            // than sit at a number chosen for one length.
/** The real gap a hit must clear: the constant above, or this pad's own hit
 *  length plus a margin, whichever is longer. */
const refractoryMs = () => Math.max(REFRACTORY_MS, hitLenMs() + REFRACTORY_PAD_MS);
const TICK_MS = 14;         // min spacing between processed frames. The loop rides
                            // rAF, but flux is a PER-FRAME rise: on a 120/144Hz
                            // display each rise splits across 2-3x more frames and
                            // every threshold tuned at 60fps silently shrinks.
                            // Skipping frames closer than ~14ms pins the effective
                            // rate to ~60Hz on any display (flux integrates over
                            // the gap for free, since prev keeps the older frame).
const SUSTAIN_MS = 30;      // gate 3: noise must hold this long past the attack.
                            // Measured (see header): loud hats die by 18ms, 60ms
                            // bursts hold ~50ms — 30 splits that gap. It must not
                            // go lower, and the reason is not the typical case
                            // but the QUANTISATION: a run is counted in processed
                            // frames, so a burst whose attack lands just after a
                            // tick measures one tick short. Probe runs show that
                            // as an occasional 34-36ms burst — already only 1.15x
                            // over this bar, on the same corpus whose median is
                            // 50ms. Anything under 30 starts eating real hits on
                            // frame alignment alone.
const HOLD_FRAC = 0.75;     // ...holding means fill ≥ fillMin*this: hysteresis so
                            // one byte-quantisation dip doesn't cancel a real hit
const MIN_BIN = 2;          // skip DC / sub-bass bins (they wander and carry no
                            // onsets) — ~94 Hz at fftSize 1024 / 48 kHz
const FILL_SPAN = 73;       // "near the peak" = within 73 bytes ≈ 20 dB of it
const FILL_FLOOR = 24;      // ...but never count bins at the noise floor: in near
                            // silence `max` collapses and every bin would qualify
// Fill at which "this is noise, not music" is settled beyond argument, used to
// discount gate 1's bar (see `fillConf`). It was 0.75 — a number taken from
// noise bursts measured in ISOLATION, where the burst itself sets the spectral
// peak. It cannot be reached by a hit in a real game, for the same reason the
// gate below had to move: the music keeps playing through the explosion and
// keeps owning the peak. Anchored to where real hits actually land instead, or
// the discount is a mechanism that never fires.
const FILL_SURE = 0.45;
const FLUX_METER_MAX = 60;  // flux value the meter bar treats as full scale
// Bins in one spectrum frame — fftSize 1024 halved. Both sources produce this
// many (see MAX/BINS in src-tauri/src/psx/spectrum.rs for the native one).
const BINS = 512;

// ---- settings -------------------------------------------------------------
let settings = { ...DEFAULTS };
let gameId = '';
// 'game' edits this game's own preset; 'default' edits the shared one. While
// 'default' is selected the live detector runs on it, so the meter previews
// what the change does before you commit to it everywhere.
let target = 'game';

const gameKey = () => 'seg.rumble.' + gameId;
const storeKey = () => (target === 'default' || !gameId ? DEFAULT_KEY : gameKey());
const hasOverride = () => !!(gameId && readStore(gameKey()));

function readStore(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return (v && typeof v === 'object') ? v : null;
  } catch { return null; }
}
/** What the running game actually uses: its own preset over the shared one. */
function effective() {
  return { ...DEFAULTS, ...(readStore(DEFAULT_KEY) || {}), ...(hasOverride() ? readStore(gameKey()) : {}) };
}
/** Settings for whichever store the panel is editing right now. */
function editing() {
  return target === 'default' ? { ...DEFAULTS, ...(readStore(DEFAULT_KEY) || {}) } : effective();
}

export function loadSettings() {
  settings = effective();
  return settings;
}
function saveSettings() {
  try { localStorage.setItem(storeKey(), JSON.stringify(settings)); } catch { /* ignore */ }
  syncStoreUi(); // the first edit creates this game's preset — say so on the tab
}

function switchTarget(t) {
  if (t === target) return;
  target = t;
  settings = editing();
  syncPanel();
  syncDetector();
}

/** Drop the store being edited and fall back to what it inherits from. */
function resetTarget() {
  try { localStorage.removeItem(storeKey()); } catch { /* ignore */ }
  settings = editing();
  syncPanel();
  syncDetector();
}

/** Sensitivity (0..1) fans out into the knobs that gate a hit; higher = lower bar. */
function gates() {
  const s = Math.max(0, Math.min(1, settings.sens));
  return {
    mult: 3.2 - 2.0 * s,      // flux must beat the rolling baseline by this factor
    floor: 10 - 6 * s,        // ...and clear this absolute floor (kills hiss/silence)
    fillMin: 0.40 - 0.22 * s, // ...and the spectrum must be this noise-like
  };
}
// The fill range was 0.55 - 0.30·s (0.40 at the default sensitivity), and it was
// calibrated on material that does not occur in a game. The harness measured
// noise bursts where the BURST sets the spectral peak, and they reached 0.6-0.9.
// A real explosion plays UNDER the soundtrack, which goes on owning the peak —
// and `fill` asks how many bins sit within 20 dB of that peak. Broadband energy
// spread across 512 bins is, per bin, far below a square-wave lead's harmonic,
// so a real hit never climbs to where the bar was waiting.
//
// Measured in a live game on 2026-08-05, and the instrument was the bass layer:
// it runs off the same `fill` at HOLD_FRAC of the bar (0.30 at the time) and it
// hummed on explosions while staying silent through the music. Together with the
// hit counter reading zero, that brackets a real hit at 0.30 ≤ fill < 0.40 —
// against a melody the harnesses never measured past 0.08. So the separation was
// never the problem; the bar was simply parked on the wrong side of the hits,
// and there is a wide empty gap (0.08 to 0.30) to park it in instead. 0.29 at
// the default sensitivity sits in that gap with roughly 3.5x margin over music.
//
// What this costs, honestly: a loud hi-hat reaches the bar more often now, so
// gate 3 gets more candidates to throw away. That is the gate built for exactly
// this, it separates hats from blasts by DURATION, and duration does not care
// where fillMin sits.

// ---- audio tap ------------------------------------------------------------
// An AudioContext.destination can't be rerouted after the fact, so we patch
// AudioNode.connect ONCE, before the core wires up its audio: whenever any
// node connects to the
// destination we also connect it to our AnalyserNode. Real playback is
// untouched (the destination is still connected too).
//
// The analyser has no output connected, which is fine and deliberate: Chromium
// registers an output-less AnalyserNode as an "automatic pull node", so it is
// still driven every render quantum. (Verified: the analyser returns live data
// with nothing downstream of it.) Connecting it onward to the destination would
// be the usual alternative, but that re-enters this very patch.
const tap = { ctx: null, analyser: null, data: null, prev: null };

export function installRumbleTap() {
  if (window.__marinRumbleTap) return window.__marinRumbleTap;
  const proto = window.AudioNode && window.AudioNode.prototype;
  if (!proto || !proto.connect || !window.AudioDestinationNode) return tap;
  const orig = proto.connect;
  proto.connect = function (target, ...rest) {
    try {
      if (this !== tap.analyser && target instanceof window.AudioDestinationNode) {
        const ctx = target.context;
        if (tap.ctx !== ctx) {
          tap.ctx = ctx;
          const an = ctx.createAnalyser();
          // 1024 = a 21.3ms window at 48 kHz. 512 was tried and reverted, and
          // the reason is worth keeping: the window is NOT what limits gate 3.
          // A noise run is measured by counting processed frames, so its
          // resolution is TICK_MS (~16ms in the harness), not the window —
          // halving the window left both sides of the gap exactly where they
          // were (hats 17.7 -> 17.6ms, bursts ~50ms either way) while widening
          // `fill` on the melody from 0.027 to 0.059 and letting quiet hats
          // reach the fill gate they had never reached before. It bought ~10ms
          // of latency and cost margin on the gate that does the real work.
          an.fftSize = 1024;
          // No smoothing: smoothing is a low-pass over time, which is precisely
          // the transient we are trying to see.
          an.smoothingTimeConstant = 0;
          an.minDecibels = -90;
          an.maxDecibels = -20;
          tap.analyser = an;
          tap.data = new Uint8Array(an.frequencyBinCount);
          tap.prev = new Uint8Array(an.frequencyBinCount);
        }
        orig.call(this, tap.analyser);
      }
    } catch { /* never break real audio */ }
    return orig.call(this, target, ...rest);
  };
  window.__marinRumbleTap = tap;
  return tap;
}

// ---- native spectrum source ------------------------------------------------
// The native libretro host plays through cpal, so nothing it produces ever
// reaches an AudioContext and the tap above is blind to it. Rather than a second
// detector with its own tuning, Rust hands over the SAME bytes an AnalyserNode
// would have given (src-tauri/src/psx/spectrum.rs) and everything below this
// point — all three gates, the meter, the per-game presets — runs unchanged.
//
// The pull is IPC, so it cannot be read inside the synchronous tick. It runs as
// a pump instead, and the tick processes only when a NEW spectrum has landed:
// comparing a frame against itself would read as zero flux and quietly swallow
// every hit if the IPC ever fell behind the loop.
const nat = { pull: null, data: null, prev: null, seq: 0, lastSeq: -1, busy: false };

/** Feed the detector from the native host. `pull` returns the spectrum bytes. */
export function useNativeSpectrum(pull) {
  nat.pull = pull || null;
  nat.data = new Uint8Array(BINS);
  nat.prev = new Uint8Array(BINS);
  nat.seq = 0;
  nat.lastSeq = -1;
  nat.busy = false;
}

// The pump runs on its OWN clock, not the detector's. Kicking a pull from inside
// the tick means the spectrum in hand is always one round-trip stale, and that
// staleness lands as jitter on WHEN an onset gets sampled — which costs the hits
// sitting near the bar, since those are decided by a frame or two. Chasing the
// next pull the moment one lands keeps a fresh frame waiting for every tick.
//
// Worth knowing before re-tuning against it: the measurement this was chosen on
// (tools/rumble-test.html `?src=native`, phase 3c — bursts at gain 0.7, close
// enough to the bar to be marginal) is NOISY. Observed 4/6 tick-driven, 5/6
// twice self-chained, and 5/6 and 6/6 on the synchronous tap across runs. So the
// honest reading is parity within run-to-run spread, not a repaired deficit —
// one run of that phase proves nothing either way.
const PUMP_GAP_MS = 5;  // floor between pulls, so a cheap IPC can't spin the loop

function pumpNative() {
  if (!nat.pull || nat.busy) return;
  nat.busy = true;
  const started = performance.now();
  Promise.resolve(nat.pull()).then((buf) => {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf || []);
    if (bytes.length === BINS) { nat.data.set(bytes); nat.seq++; }
    nat.busy = false;
    if (running && nat.pull) {
      const wait = Math.max(0, PUMP_GAP_MS - (performance.now() - started));
      setTimeout(pumpNative, wait);
    }
  }).catch(() => { nat.busy = false; });
}

// ---- detector -------------------------------------------------------------
const hist = new Float32Array(HIST);
let histAt = 0, histN = 0, histSum = 0;
let lastFire = 0, running = false, rafId = 0;
let lastTick = 0;           // when the last PROCESSED frame ran (TICK_MS throttle)
let armedAt = 0;            // gate 3: when gates 1+2 passed; 0 = nothing armed
let armedOver = 0;          // flux overshoot captured at the attack frame
let doRumble = null;

// Live state for the panel's meter. arms/cancels/lastHold are gate-3
// diagnostics: how often gates 1+2 arm a candidate, how often the sustain
// check throws it away, and how long the last cancelled one had held (ms) —
// the number to stare at when tuning SUSTAIN_MS against a real game.
const meter = { flux: 0, thr: 0, fill: 0, fillMin: 0, flash: 0, hits: 0,
                arms: 0, cancels: 0, lastHold: 0, tex: 0, texOn: false, alive: false };
export function meterState() { return meter; }

// ---- texture (the constant layer) ------------------------------------------
// Everything above this point answers "did something just HAPPEN". That misses
// the other half of what a pad can say: an engine idling, a tank rolling, a boss
// walking, a waterfall. Those are not events — nothing about them is transient,
// so every gate up there correctly ignores them — they are a level that persists
// while the sound does.
//
// So it is measured the opposite way: not the rise, but the standing energy in
// the bass, smoothed with a fast attack and a slow release (the shape every
// audio-to-haptics implementation converges on — DS5Dongle uses 1 ms / 80 ms).
// No spectral test and no threshold-beating; the only question is how much low
// end is present right now.
//
// It reuses the same spectrum the gates read, which is what makes it free on
// both paths — no second analyser on the browser side, no second IPC on the
// native one. Bin width is ~47 Hz (fftSize 1024 at 48 kHz), so bins 1..5 cover
// roughly 47-280 Hz: the register a motor can actually render, and below the
// square-wave leads that carry chiptune melody.
//
// Off at zero on purpose. A hum that follows the music is a taste, not an
// improvement, and on a busy soundtrack it never stops — which is precisely why
// it gets its own slider instead of riding the sensitivity one.
const TEX_BIN_LO = 1;
const TEX_BIN_HI = 6;       // exclusive
const TEX_RELEASE = 0.82;   // per processed frame (~14 ms) ≈ 80 ms to decay
// How much bass it takes to start humming — the «чувствительность по басу»
// slider, not a constant. 0.18 was one number for every game, and on these
// consoles the bass IS the music, so the level that means "a tank is rolling"
// in one game is the level the bassline sits at all the time in another.
const TEX_FLOOR_HI = 0.30;  // hardest to trigger, at sensitivity 0
const TEX_FLOOR_LO = 0.06;  // ...and easiest, at 1. The old 0.18 is the middle.
const texFloor = () => TEX_FLOOR_HI - (TEX_FLOOR_HI - TEX_FLOOR_LO)
  * Math.max(0, Math.min(1, settings.texSens ?? 0.5));

// The band the hum comes out in. The bottom is not zero on purpose: below it an
// eccentric mass turns without swinging, which is a whine rather than a quiet
// hum, and that is what "«фон» еле слышно" meant every time it was reported.
//
// But the FIRST correction for that overshot, and the way it overshot is worth
// keeping. It set the level to `TEX_MIN + over·amount·(TEX_MAX - TEX_MIN)`, so
// the strength dial moved only the ceiling — and since an ordinary bassline sits
// around over ≈ 0.27, every position of the dial landed within a few percent of
// the floor. A dial with no authority is not better than a dial whose bottom
// half is silence; it is the same failure wearing the opposite mask. So the dial
// now sets the LEVEL, and the bass modulates around it.
const TEX_MIN = 0.20;
const TEX_MAX = 0.65;       // ceiling, so texture can never out-shout a hit —
                            // hits run 0.7..1.0 (see the intensity below), and
                            // this stays under them by construction
const TEX_SWING = 0.25;     // how far `over` moves the level either way, ±25%
const TEX_EMIT_MS = 40;     // motor refresh cadence; effects preempt each other

let texEnv = 0;             // smoothed 0..1
let texLastEmit = 0;
let texOn = false;          // is the motor currently held by texture?

/** Standing bass level for this frame, 0..1. */
function texLevel(data) {
  let sum = 0;
  for (let i = TEX_BIN_LO; i < TEX_BIN_HI; i++) sum += data[i];
  return sum / ((TEX_BIN_HI - TEX_BIN_LO) * 255);
}

/**
 * Follow `lvl` with a fast attack and slow release, then drive the motors.
 *
 * Gated on FILL, not on level, and that is the whole design. The first cut
 * hummed off bass energy alone and buzzed continuously against anything but
 * silence — correctly, because on these consoles the bass IS the music. A
 * chiptune bassline sits in exactly the 47-280 Hz the motors can render, so a
 * level follower pointed at that band is a music follower with extra steps.
 *
 * What separates an engine, a waterfall or a rolling boulder from a bassline is
 * the same thing that separates an explosion from a lead: timbre. Sustained
 * rumble is NOISE — broadband, spectrum full — while a bassline is a pulse
 * channel, a comb of harmonics with deep valleys between them. `fill` already
 * measures exactly that for gate 2, so texture costs nothing extra to gate on
 * it: hum while the spectrum stays noise-like, release the moment it does not.
 *
 * Looser than gate 2's own bar (`HOLD_FRAC` of it) on purpose — gate 2 is
 * deciding whether to fire a discrete hit and should be strict, while this only
 * decides whether a quiet hum continues, where a brief dip below the line should
 * not chop it in half.
 */
function texUpdate(lvl, fill, fillMin, now) {
  const amount = Math.max(0, Math.min(1, settings.tex || 0));
  if (!amount) {
    // Turned off mid-hum: release the motors once rather than leave them held.
    if (texOn) { texOn = false; texEnv = 0; if (doRumble) doRumble(0, 0, 1); }
    meter.tex = texEnv;
    meter.texOn = false;
    return;
  }
  // A tonal frame contributes nothing — the envelope is driven toward zero and
  // decays there at the same rate it decays after a real rumble stops.
  const target = fill >= fillMin * HOLD_FRAC ? lvl : 0;
  // Attack is instant, release is exponential: a sound that stops should fade,
  // a sound that starts should already be there.
  texEnv = target > texEnv ? target : texEnv * TEX_RELEASE + target * (1 - TEX_RELEASE);
  meter.tex = texEnv;

  // The event layer owns the motors while a hit is in flight — a hum underneath
  // an impact just blunts it.
  //
  // Bounded by the gap between hits, and that bound is not decoration. This used
  // to be a flat 260 ms, written when hits were rare; hits may legitimately
  // arrive every `refractoryMs()`, which at the default hit length is 140 ms, so
  // a fixed 260 ms window silences the hum COMPLETELY the moment a game starts
  // producing hits steadily. That is not "the event layer owns the motors while
  // an impact runs", it is the hum never getting them back — and it presents as
  // the bass layer being dead rather than as anything to do with hits. Whatever
  // else changes, one emit has to fit between two hits.
  const busy = Math.min(hitLenMs() + 60, refractoryMs() - TEX_EMIT_MS);
  if (now - lastFire < busy) return;
  if (now - texLastEmit < TEX_EMIT_MS) return;
  texLastEmit = now;

  // Rescale above the floor rather than clipping at it, so the hum follows the
  // bass instead of snapping between silence and full strength.
  const floor = texFloor();
  const over = Math.min(1, (texEnv - floor) / (1 - floor));
  if (over <= 0) {
    if (texOn) { texOn = false; if (doRumble) doRumble(0, 0, 1); }
    meter.texOn = false;
    return;
  }
  // The dial picks the level; the bass swings ±TEX_SWING around it. That way the
  // whole travel of the slider is felt — quiet at the bottom, but never under
  // the motor — instead of the level being pinned near one end by whichever
  // factor happens to dominate.
  const level = TEX_MIN + amount * (TEX_MAX - TEX_MIN);
  const mag = Math.min(TEX_MAX, level * (1 - TEX_SWING + 2 * TEX_SWING * over));
  texOn = true;
  meter.texOn = true;
  // Slightly longer than the cadence so consecutive effects overlap: a gap
  // between them is a motor stopping and restarting, which is felt as a stutter.
  if (doRumble) doRumble(mag, mag, TEX_EMIT_MS + 25);
}

// ---- hit shape -------------------------------------------------------------
// A hit used to be one flat block of magnitude for its whole length, which is
// what a motor does when you ask it for a constant: it spins up, holds, and
// stops dead. That reads as a buzz. An impact in the world decays, and the
// cheapest way to say so is to hand the pad a descending staircase instead —
// full force, then roughly half, then a tail.
//
// Chaining works because `dual-rumble` is preemptive on one actuator (the
// WebRumble spec): a later playEffect REPLACES whatever is running rather than
// queueing behind it, which is the same property the PS1 pump relies on to get
// continuous rumble out of repeated fixed-length calls. The native HID path
// behaves the same way — each call just overwrites the motor target.
//
// The ATTACK is measured in milliseconds and the decay in fractions, and that
// asymmetry is the whole correction. Every step used to be a fraction of the
// hit's length, so a modest hit (90 ms) held full force for 31 ms — and an
// eccentric-mass motor takes something like 50 ms to accelerate into its
// amplitude. The pad was told to stop climbing before it had arrived, which is
// felt as a faint whine and reads as "the vibration is there but tiny". How
// long the mass needs is a property of the hardware; how long the impact should
// ring out is a property of the impact. Only the second one may scale.
//
// Deliberately NOT applied to PS1: rumble there comes from the game through the
// core, already carrying whatever envelope its designers wanted. Reshaping it
// would be us overriding an author. This runs only where MARIN is the author.
// (The spin-up compensation itself is not a reshaping and DOES apply there —
// see KICK_MS in src-tauri/src/rumble.rs, which changes how fast the motor
// reaches the level asked for and never the level.)
//
// Note for anyone re-tuning: the harnesses cannot see this. They count hits, and
// the staircase changes none of them — it changes how one feels. It has to be
// judged with a pad in hand.
//
// The attack length itself is NOT a constant here, and the attempt to make one
// is worth recording so nobody repeats it. It was set from a measurement on the
// user's pad — pulses at full duty, 40 ms through 450 ms — expecting to find the
// length below which an eccentric mass has not yet moved. There was no such
// knee: every pulse from 40 ms up was noticeable. So the number that decides
// whether a hit feels like a hit is a matter of the pad and the hand holding it,
// and it lives with the strength sliders in rumble-out.js where a person can
// turn it.
const DECAY_STEPS = [       // fractions, of the decay length that follows the attack
  { at: 0.00, gain: 0.55 },
  { at: 0.45, gain: 0.25 },
];
let hitTimers = [];

function fireHit(intensity, decayMs) {
  if (!doRumble) return;
  // A new hit owns the motors — drop any tail still scheduled from the last one,
  // or its decay would land on top of this attack and mush the two together.
  for (const t of hitTimers) clearTimeout(t);
  hitTimers = [];
  const attackMs = hitLenMs();
  const total = attackMs + decayMs;
  // Each step runs until the next one preempts it; every span is quoted to the
  // END of the hit rather than to the next step. Slightly over-long on purpose —
  // an effect that expires a hair before its replacement arrives leaves an
  // audible gap in the motor.
  doRumble(intensity, intensity, total + 20);
  for (const step of DECAY_STEPS) {
    const mag = intensity * step.gain;
    const at = attackMs + Math.round(decayMs * step.at);
    hitTimers.push(setTimeout(() => doRumble(mag, mag, total - at + 20), at));
  }
}

function pushHist(v) {
  if (histN === HIST) histSum -= hist[histAt];
  else histN++;
  hist[histAt] = v;
  histSum += v;
  histAt = (histAt + 1) % HIST;
}
function resetHist() { histAt = 0; histN = 0; histSum = 0; lastFire = 0; lastTick = 0; armedAt = 0; }

function tick() {
  if (!running) return;
  rafId = requestAnimationFrame(tick);
  const now = performance.now();
  if (now - lastTick < TICK_MS) return;       // 120/144Hz display: not our frame
  lastTick = now;

  let data, prev;
  if (nat.pull) {
    pumpNative();  // restarts the chain if a failed pull broke it
    // Nothing has come back yet — same "жду звук игры…" state the browser path
    // shows before the core wires up its audio.
    if (nat.seq === 0) { meter.alive = false; return; }
    // Nothing NEW since the last processed frame — a repeat would measure a rise
    // of exactly zero against itself and cancel any armed hit.
    if (nat.seq === nat.lastSeq) return;
    nat.lastSeq = nat.seq;
    data = nat.data; prev = nat.prev;
  } else {
    const an = tap.analyser;
    if (!an) { meter.alive = false; return; } // core hasn't wired up audio yet
    data = tap.data; prev = tap.prev;
    an.getByteFrequencyData(data);
  }
  meter.alive = true;
  const n = data.length;

  // Pass 1: flux (how much rose) and the spectral peak.
  //
  // Each bin rises against ITS OWN old value. SuperFlux — rising against the MAX
  // of the old neighbourhood, so a partial that merely slid in frequency stops
  // counting as new energy — is the textbook improvement here, and it was tried
  // against the sliding melody it was picked for. It did lower the bar (thr 35
  // -> 27 under that melody), and it did not pay: on rumble-test's phase 3c, the
  // bursts mixed to sit ON the bar, it caught 12 of 18 across runs where plain
  // flux caught 18 of 21. The reason generalises — max-filtering compares new
  // broadband energy against the tallest nearby PEAK, and under a chiptune those
  // peaks are the music's own harmonics, so a blast that doesn't out-shout them
  // is suppressed exactly when we most need to hear it. Phase 3c is noisy by
  // construction, so read that as "no gain, probably a small loss", not as a
  // precise ratio; either way it is not an improvement worth shipping.
  let flux = 0, max = 0;
  for (let i = MIN_BIN; i < n; i++) {
    const d = data[i] - prev[i];
    if (d > 0) flux += d;
    if (data[i] > max) max = data[i];
  }
  const bins = n - MIN_BIN;
  flux /= bins;               // mean positive rise per bin, 0..255
  // Read BEFORE prev is overwritten below — texture wants this frame's standing
  // level, and it deliberately looks at the sub-bass bins MIN_BIN skips.
  const lvl = texLevel(data);

  // Pass 2: fill (how much of the spectrum is near that peak).
  const cut = Math.max(FILL_FLOOR, max - FILL_SPAN);
  let filled = 0;
  for (let i = MIN_BIN; i < n; i++) if (data[i] >= cut) filled++;
  const fill = filled / bins;

  prev.set(data);

  const g = gates();
  // A MEAN, not a median. The onset-detection textbooks say median — the mean is
  // dragged up by the very peaks being detected — and it was tried here: the bar
  // does drop, hard (thr 13.5 -> 7.0 on sparse music, 36 -> 30 on sliding), with
  // no false positive at any sensitivity. But not one burst in the harness
  // changed verdict because of it, at any level, so all it bought was a 48-float
  // sort per frame. Kept in mean form until a case exists that it actually
  // rescues — rumble-test's phase 3c is where that case would show up.
  const mean = histN ? histSum / histN : 0;
  // Spend gate 2's certainty on gate 1's bar.
  //
  // The two gates were independent: flux had to clear a bar computed purely from
  // recent flux, and fill had to clear its own line, and a hit needed both. That
  // wastes the best separation we have. Fill's margin is enormous — a chiptune
  // melody has never been measured past 0.08 while noise events land at 0.6-0.9
  // — so once fill is WELL past its line, "this is music" is already excluded on
  // evidence far stronger than anything flux could add.
  //
  // And that is exactly the case that was failing. Under a sliding soundtrack
  // the flux baseline roughly doubles (thr ~17 -> ~35), which starves a quiet
  // explosion — but a quiet explosion still FILLS the spectrum, because filling
  // it is what an explosion does regardless of how loud it was mixed. So the
  // sound carries the proof; the bar was just asking for it in the wrong
  // currency.
  //
  // Only the confident end of fill buys anything: at the gate itself the
  // discount is zero (that is the marginal case, where both gates should still
  // have to agree), rising to 60% off once fill reaches FILL_SURE, which no
  // music in any harness has approached. The absolute floor is never
  // discounted — it is
  // what keeps hiss and silence out, and no amount of spectral flatness should
  // buy a buzz out of a quiet room.
  const fillConf = Math.max(0, Math.min(1, (fill - g.fillMin) / Math.max(0.05, FILL_SURE - g.fillMin)));
  const thr = Math.max(g.floor, mean * g.mult * (1 - 0.6 * fillConf));

  meter.flux = flux;
  meter.thr = thr;
  meter.fill = fill;
  meter.fillMin = g.fillMin;
  if (meter.flash > 0) meter.flash--;

  if (armedAt) {
    // Gate 3 in progress: fire once the noise has held long enough, cancel the
    // moment it collapses. (A hat's fill is gone by the next processed frame.)
    if (fill < g.fillMin * HOLD_FRAC) {
      meter.cancels++;
      meter.lastHold = Math.round(now - armedAt);
      armedAt = 0;
    } else if (now - armedAt >= SUSTAIN_MS) {
      armedAt = 0;
      lastFire = now;
      meter.flash = 8;
      meter.hits++;
      // A near-miss taps, a real blast kicks — and both motors get the same
      // number, because an explosion has no "weak component": splitting it was
      // our invention, and the split now belongs to the per-motor sliders.
      //
      // The floor was 0.4, and that was a number with nothing behind it. On PS1
      // the force comes from the game and 40% means the author asked for 40%;
      // here nobody authored anything, and an event that cleared all three gates
      // IS an impact — there is no gentle version of one in the material. So the
      // range starts where the motor is unambiguously felt and keeps just enough
      // headroom above it to tell a near-miss from a blast. A player who wants
      // less has a slider for the pad in their hands (rumble-out.js), which is
      // where "quieter" belongs: it is a property of the hardware, not of what
      // just happened in the game.
      const i = Math.max(0, Math.min(1, 0.7 + 0.3 * armedOver));
      fireHit(i, 60 + Math.round(armedOver * 90));
    }
  } else if (flux > thr && fill >= g.fillMin && now - lastFire >= refractoryMs()) {
    armedAt = now;
    meter.arms++;
    // How far past the bar it went, 0..1 — a near-miss taps, a real blast kicks.
    armedOver = Math.min(1, (flux - thr) / Math.max(thr, 1));
  }

  // Pushed after the threshold is computed, so a hit doesn't raise its own bar —
  // but it does raise the next few, which is what makes busy scenes calm down.
  pushHist(flux);

  // Last, and reading `lastFire` set above: texture has to know whether a hit
  // just took the motors.
  texUpdate(lvl, fill, g.fillMin, now);
}

export function startDetector() {
  if (running || !settings.on) return;
  running = true;
  resetHist();
  rafId = requestAnimationFrame(tick);
  pumpNative();  // no-op on the browser path; self-chains on the native one
}
export function stopDetector() {
  running = false;
  cancelAnimationFrame(rafId);
  // A scheduled tail outlives the detector otherwise: switch rumble off mid-hit
  // and the pad would buzz once more afterwards, from a feature that is now off.
  for (const t of hitTimers) clearTimeout(t);
  hitTimers = [];
  // Same for the constant layer, which would otherwise hold the motors forever:
  // nothing else is going to come along and tell them to stop.
  if (texOn && doRumble) doRumble(0, 0, 1);
  texOn = false;
  texEnv = 0;
  meter.flux = meter.thr = meter.fill = meter.flash = meter.tex = 0;
  meter.texOn = false;
}
function syncDetector() { settings.on ? startDetector() : stopDetector(); }

// ---- panel ----------------------------------------------------------------
let overlay, onEl, sensEl, sensVal, texEl, texVal, texSensEl, texSensVal, targetsEl, resetEl, hintEl;
let fluxFill, fluxThr, fillFill, fillThr, texFill, texThr, hitsEl, statusEl;
let panelRaf = 0;

const pct = (v) => Math.round(v * 100) + '%';
const clamp100 = (v) => Math.max(0, Math.min(100, v));

function drawMeter() {
  if (!overlay || overlay.hidden) { panelRaf = 0; return; }
  panelRaf = requestAnimationFrame(drawMeter);

  const fluxPct = clamp100((meter.flux / FLUX_METER_MAX) * 100);
  const thrPct = clamp100((meter.thr / FLUX_METER_MAX) * 100);
  fluxFill.style.width = fluxPct + '%';
  fluxThr.style.left = thrPct + '%';
  fluxFill.classList.toggle('pass', meter.flux > meter.thr);

  fillFill.style.width = clamp100(meter.fill * 100) + '%';
  fillThr.style.left = clamp100(meter.fillMin * 100) + '%';
  fillFill.classList.toggle('pass', meter.fill >= meter.fillMin);

  if (texFill) {
    // Level against the floor it has to clear. `pass` follows whether the hum is
    // actually holding the motors, not just whether the level is high enough —
    // it is also gated on noisiness and stands down while a hit runs, and a bar
    // that ignored those would report a hum nobody can feel.
    texFill.style.width = clamp100(meter.tex * 100) + '%';
    texThr.style.left = clamp100(texFloor() * 100) + '%';
    texFill.classList.toggle('pass', !!meter.texOn);
  }

  const hit = meter.flash > 0;
  fluxFill.classList.toggle('hit', hit);
  fillFill.classList.toggle('hit', hit);

  hitsEl.textContent = 'срабатываний: ' + meter.hits;
  if (!settings.on) statusEl.textContent = 'выключено';
  else if (!meter.alive) statusEl.textContent = 'жду звук игры…';
  else statusEl.textContent = '';
}

const HINT_GAME = 'Игра продолжает идти. Крути чувствительность, пока полоса не станет перебивать '
  + 'метку только на ударах и взрывах, но не на музыке. Эти настройки — только для этой игры.';
const HINT_DEFAULT = 'Игра продолжает идти, и вибрация сейчас идёт по общим настройкам — так их '
  + 'слышно на живом звуке. Их получат все игры, у которых нет своих.';

/** Everything that depends on WHICH store is being edited, not on its values. */
function syncStoreUi() {
  if (targetsEl) {
    // The dot says "this game already has its own preset", so it's obvious
    // whether you're looking at inherited values or at your own.
    targetsEl.innerHTML =
      `<button class="ctl-mode${target === 'game' ? ' active' : ''}" data-t="game">`
      + `🎮 Эта игра${hasOverride() ? ' •' : ''}</button>`
      + `<button class="ctl-mode${target === 'default' ? ' active' : ''}" data-t="default">🌐 Для всех игр</button>`;
    targetsEl.querySelectorAll('[data-t]').forEach((b) => { b.onclick = () => switchTarget(b.dataset.t); });
  }
  if (hintEl) hintEl.textContent = target === 'default' ? HINT_DEFAULT : HINT_GAME;
  if (resetEl) {
    resetEl.textContent = target === 'default' ? 'Сбросить общие' : 'Как у всех игр';
    // Nothing to reset when the store being edited is empty anyway.
    resetEl.disabled = target === 'game' ? !hasOverride() : !readStore(DEFAULT_KEY);
  }
}

function syncPanel() {
  onEl.checked = settings.on;
  sensEl.value = Math.round(settings.sens * 100);
  sensVal.textContent = pct(settings.sens);
  if (texEl) {
    texEl.value = Math.round((settings.tex || 0) * 100);
    texVal.textContent = pct(settings.tex || 0);
  }
  if (texSensEl) {
    const v = settings.texSens ?? DEFAULTS.texSens;
    texSensEl.value = Math.round(v * 100);
    texSensVal.textContent = pct(v);
  }
  overlay.classList.toggle('rmb-off', !settings.on);
  syncStoreUi();
}

const isOpen = () => overlay && !overlay.hidden;
function open() {
  overlay.hidden = false;
  meter.hits = 0;
  // Always open on the game's own settings — the panel is reached from inside a
  // game, so that is what the player means to change.
  target = 'game';
  settings = editing();
  syncPanel();
  syncDetector();
  // Deliberately NOT calling __marinMenuPause: every other MARIN panel freezes
  // the core while it's up, but a paused game makes no sound, and with no sound
  // both meters are flat and there is nothing to tune the slider against. The
  // game keeps running behind this panel on purpose. (player.js `menusOpen()`
  // counts any visible .ctl-overlay, this one included, so mouse and key input
  // still doesn't leak through to the core.)
  if (!panelRaf) panelRaf = requestAnimationFrame(drawMeter);
}
function close() {
  overlay.hidden = true;
  cancelAnimationFrame(panelRaf);
  panelRaf = 0;
  // We may have been previewing the shared settings — put this game's back.
  target = 'game';
  settings = effective();
  syncDetector();
}

function onKey(ev) {
  if (!isOpen() || ev.key !== 'Escape') return;
  ev.preventDefault();
  ev.stopImmediatePropagation();
  close();
}

/**
 * Wire the rumble panel. `rumbleFn(strong, weak, ms)` is player.js's rumble() —
 * passed in rather than imported so this module stays free of a cycle back into
 * the player.
 */
export function initRumble(rumbleFn, id = '') {
  doRumble = rumbleFn;
  gameId = id;
  loadSettings();

  overlay = document.getElementById('rumbleOverlay');
  targetsEl = document.getElementById('rumbleTargets');
  resetEl = document.getElementById('rumbleReset');
  hintEl = document.getElementById('rumbleHint');
  onEl = document.getElementById('rumbleOn');
  sensEl = document.getElementById('rumbleSens');
  sensVal = document.getElementById('rumbleSensVal');
  texEl = document.getElementById('rumbleTex');
  texVal = document.getElementById('rumbleTexVal');
  texSensEl = document.getElementById('rumbleTexSens');
  texSensVal = document.getElementById('rumbleTexSensVal');
  fluxFill = document.getElementById('rumbleFluxFill');
  fluxThr = document.getElementById('rumbleFluxThr');
  fillFill = document.getElementById('rumbleFillFill');
  fillThr = document.getElementById('rumbleFillThr');
  texFill = document.getElementById('rumbleTexFill');
  texThr = document.getElementById('rumbleTexThr');
  hitsEl = document.getElementById('rumbleHits');
  statusEl = document.getElementById('rumbleStatus');
  if (!overlay) return;

  document.getElementById('rumbleBtn').onclick = () => (isOpen() ? close() : open());
  document.getElementById('rumbleClose').onclick = close;
  if (resetEl) resetEl.onclick = resetTarget;
  // Without a game id there is only one store to edit, so the switcher would be
  // a choice between the same thing twice.
  if (targetsEl && !gameId) targetsEl.hidden = true;

  onEl.onchange = () => {
    settings.on = onEl.checked;
    saveSettings();
    syncPanel();
    syncDetector();
    // Confirm the switch with a buzz at a typical hit's intensity — the actual
    // force it comes out at is the pad's own setting, over in «Управление».
    if (settings.on) doRumble(0.8, 0.8, 140);
  };
  sensEl.oninput = () => {
    settings.sens = sensEl.value / 100;
    sensVal.textContent = pct(settings.sens);
    saveSettings();
  };
  if (texEl) {
    texEl.oninput = () => {
      settings.tex = texEl.value / 100;
      texVal.textContent = pct(settings.tex);
      saveSettings();
      // Dragging to zero has to release the motors now, not whenever the next
      // frame happens to notice — otherwise turning it off leaves a hum running.
      if (!settings.tex && doRumble) { texOn = false; texEnv = 0; doRumble(0, 0, 1); }
    };
  }
  if (texSensEl) {
    texSensEl.oninput = () => {
      settings.texSens = texSensEl.value / 100;
      texSensVal.textContent = pct(settings.texSens);
      saveSettings();
      // Raising the bar past the level currently humming releases the motors on
      // the drag rather than up to a cadence later. The emit path would get
      // there on its own; a hum that keeps running while you drag the slider
      // that just silenced it simply reads as the slider not working.
      if (texOn && texEnv <= texFloor() && doRumble) { texOn = false; doRumble(0, 0, 1); }
    };
  }

  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  window.addEventListener('keydown', onKey, true);
  syncPanel();
}
