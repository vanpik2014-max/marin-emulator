//! Rumble for pads Windows itself cannot buzz.
//!
//! Chromium only exposes `gamepad.vibrationActuator` for pads it has a rumble
//! backend for — on Windows that means XInput, and the DualShock/DualSense HID
//! protocols. The cheap DirectInput pads sold under a dozen brands (DEXP G-2,
//! "PC TWIN SHOCK", "Generic USB Joystick" — all the same DragonRise 0079:0006
//! chip) do have two real motors, but they drive them with a VENDOR-specific
//! output report rather than HID force feedback. Windows' in-box HID driver has
//! no idea that report exists, so the pad arrives in the webview with no
//! actuator at all and `playEffect()` is a silent no-op: every gate in
//! `rumble-audio.js` can fire perfectly and nothing moves.
//!
//! The vendor driver that ships with these pads exists to translate DirectInput
//! force feedback into that report — which is why installing it is the usual
//! advice, and why it is a bad trade: it is a 2018 Win7-era package, unsigned
//! for modern x64, and it replaces the in-box driver for the whole device.
//!
//! None of that is necessary for us. The report is seven bytes on the interrupt
//! OUT endpoint, MARIN is a native app, and Windows lets any process write an
//! output report to a game controller. So we keep the pad open on our own
//! thread and turn `rumble(strong, weak, ms)` straight into those bytes, with
//! the in-box driver left exactly where it is.
//!
//! Protocol — matches the Linux kernel's `hid-dr.c` ("drff") and a USB capture
//! at <https://gist.github.com/Swyter/09b7090590efe4cab3ff66cafd526f15>:
//!
//! ```text
//!   51 00 WW 00 SS 00 00   set: WW = small/right motor, SS = big/left, 0..0xfe
//!   fa fe 00 00 00 00 00   commit — the motors do not move until this arrives
//!   f3 00 00 00 00 00 00   stop
//! ```

use std::collections::BTreeMap;
use std::ffi::{CStr, CString};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Pads known to speak the report above. 0079:0006 is a single chip sold under
/// a hundred brand names, so one entry covers most of the "no vibration on my
/// cheap pad" cases; add a pair here when another one turns up.
const KNOWN: &[(u16, u16)] = &[(0x0079, 0x0006)];

/// Report length, not counting the report-ID byte hidapi prepends.
const LEN: usize = 7;

/// Longest a single request may hold the motors. Callers pass their own
/// duration, but this caps a bad one: the deadline is the ONLY thing that stops
/// the pad, so an absurd `ms` would be a pad that buzzes until it is unplugged.
const MAX_MS: u64 = 5_000;

enum Cmd {
    /// `slot` is which of the pads we drive this is for — see `resolve`.
    Set { slot: usize, strong: u8, weak: u8, ms: u64 },
    /// `None` silences every pad; a slot silences that one.
    Stop { slot: Option<usize> },
    /// Is a pad we can drive plugged in right now? Answered on the worker
    /// thread because hidapi allows exactly one `HidApi` alive per process.
    Probe(Sender<bool>),
    /// Pads the user adopted by hand (see `scan`). Kept out of `KNOWN` because
    /// these are guesses that happened to work on someone's desk, not chips we
    /// have a capture for.
    Extra(Vec<(u16, u16)>),
    /// Which unrecognised game controllers would even accept our report.
    Scan(Sender<Vec<Candidate>>),
    /// Buzz one specific pad, whether or not it is in any list — the "did you
    /// feel that?" step of adopting one.
    Try { vid: u16, pid: u16, ms: u64, reply: Sender<bool> },
}

/// A pad that is not on any list but took a stop packet without complaining.
/// Accepting the packet only proves the OS let us write to it — whether motors
/// exist, and whether they answer to THIS protocol, is what the user's hand is
/// for.
#[derive(Clone, serde::Serialize)]
pub struct Candidate {
    pub vid: u16,
    pub pid: u16,
    pub name: String,
}

/// Duty below which these motors do not turn at all. An eccentric-mass motor
/// has to overcome its own stiction before the weight starts swinging, so the
/// bottom of the range is not "gentle vibration", it is silence — and the small
/// motor, being lighter, is the one that sits in it. That matters here because
/// every caller asks for the weak motor at 0.7 of the strong one, which put a
/// mid-strength hit under the threshold and made the small motor feel dead
/// rather than subtle.
const MIN_DUTY: f32 = 70.0;
const MAX_DUTY: f32 = 254.0; // the capture never shows the stock driver use 0xff

/// How long a rising effect is driven at FULL duty before it settles onto the
/// duty that was actually asked for.
///
/// A duty byte is not an amplitude, it is an acceleration. The eccentric mass
/// has to be spun up before it swings, which takes something in the order of 50
/// ms, and until then the pad is making noise rather than force. Every effect
/// MARIN authors on Sega and NES is around 150 ms long — so at the duty those
/// effects ask for, the motor spends most of its life climbing and stops before
/// it has arrived. The honest number in JS and the faint whine in the hand are
/// both correct; what was missing is that the hardware cannot follow a step.
///
/// So a rise starts at maximum and drops to the requested duty after this. It is
/// the overdrive every haptics driver converges on, and note what it does NOT
/// do: it changes how fast the motor reaches the level it was asked for, never
/// the level. That is why it is allowed to apply to PS1 as well, where the force
/// comes from the game and reshaping it would be overriding an author.
const KICK_MS: u64 = 45;

/// ...but only for a rise at least this big, and this bound is load-bearing for
/// two callers. PS1's rumble pump re-arms every 40 ms with whatever the game is
/// currently asking for, so with no floor here a request that ticked up by one
/// byte would restart the kick and pin the pad at maximum for as long as the
/// game asked for anything at all. And a hit's own decay steps (rumble-audio.js)
/// have to fall away to the tail, not be kicked back up on the way down.
/// Starting from rest always qualifies: MIN_DUTY is above this by construction.
const KICK_RISE: u8 = 60;

/// 0..1 from JS into the byte the pad wants, remapped onto the range where the
/// motor actually spins. Zero stays zero — "off" must remain off — so the curve
/// steps from nothing straight to MIN_DUTY, which is the quietest buzz the
/// hardware can produce anyway.
fn mag(v: f32) -> u8 {
    let v = v.clamp(0.0, 1.0);
    if v <= 0.0 {
        return 0;
    }
    (MIN_DUTY + v * (MAX_DUTY - MIN_DUTY)).round() as u8
}

fn send(dev: &hidapi::HidDevice, pkt: [u8; LEN]) -> bool {
    let mut buf = [0u8; LEN + 1];
    buf[1..].copy_from_slice(&pkt); // buf[0] = report ID; this pad numbers none
    // The capture shows the report on the interrupt OUT endpoint, which is what
    // hid_write uses. Clones of the same chip that expose no OUT endpoint only
    // answer SET_REPORT on the control pipe — try that before giving up on the
    // pad entirely.
    dev.write(&buf).is_ok() || dev.send_feature_report(&buf).is_ok()
}

fn motors(dev: &hidapi::HidDevice, strong: u8, weak: u8) -> bool {
    // hid-dr.c's one reverse-engineered quirk: a weak value of exactly 0x0a
    // makes the pad run the STRONG motor at near maximum, whatever it was
    // asked for. One step over is inaudible and sidesteps it.
    let weak = if weak == 0x0a { 0x0b } else { weak };
    send(dev, [0x51, 0x00, weak, 0x00, strong, 0x00, 0x00])
        && send(dev, [0xfa, 0xfe, 0x00, 0x00, 0x00, 0x00, 0x00])
}

const STOP: [u8; LEN] = [0xf3, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];

/// Only real joysticks and gamepads are ever written to. This is the guard that
/// makes adopting an unknown pad safe: the scan below writes a vendor report to
/// devices it has no descriptor for, and without this filter that set would
/// include every keyboard, mouse and vendor control interface on the machine.
/// Usage page 1 with usage 4 or 5 is the HID spec's own definition of the two.
fn is_pad(d: &hidapi::DeviceInfo) -> bool {
    d.usage_page() == 0x01 && (d.usage() == 0x04 || d.usage() == 0x05)
}

/// One pad we hold open: the deadline its current effect ends on, and what its
/// motors are doing until then.
struct PadDev {
    key: String,
    dev: hidapi::HidDevice,
    until: Option<Instant>,
    /// What the motors are being driven at right now. The baseline a new
    /// request is measured against to decide whether it is a rise worth
    /// kicking — without it every request would look like a start from rest.
    cur: (u8, u8),
    /// A kick in flight: when it ends, and the duty to fall back to then.
    settle: Option<(Instant, u8, u8)>,
}

/// What to write for a request, and what (if anything) to write once the kick
/// is over. Split out as a pure function because it is the one rule the whole
/// overdrive rests on, and it can be checked without a pad on the desk.
///
/// Decided PER MOTOR: a hit that only spins one of them up must not spin the
/// other, and the small motor is often the only one that rose.
fn kicked(cur: (u8, u8), want: (u8, u8), ms: u64) -> ((u8, u8), Option<(u8, u8)>) {
    let rose = |c: u8, w: u8| w >= c.saturating_add(KICK_RISE);
    let (ks, kw) = (rose(cur.0, want.0), rose(cur.1, want.1));
    // An effect shorter than the kick would be ALL kick — that is no longer a
    // spin-up allowance, it is just running the request at maximum.
    if ms <= KICK_MS || !(ks || kw) {
        return (want, None);
    }
    let full = mag(1.0);
    (
        (if ks { full } else { want.0 }, if kw { full } else { want.1 }),
        Some(want),
    )
}

/// Which PHYSICAL pad a HID path belongs to.
///
/// A controller often publishes several HID collections and only one of them
/// takes our report — with a single pad that only meant "try each path", but
/// with two plugged in those extra paths would look like extra controllers and
/// every ordinal below would point at the wrong hardware. On Windows the path is
/// `\\?\HID#VID_0079&PID_0006&Col01#7&1e7b3f2&0&0000#{guid}`: the collection
/// rides in the segment with the ids, and the SECOND segment is the device
/// instance — the one thing that differs between two pads of the same model.
/// A path we cannot parse falls back to itself, which at worst treats each
/// collection as its own pad, exactly as before.
fn device_key(path: &CStr) -> String {
    let s = path.to_string_lossy().to_lowercase();
    match s.split('#').nth(2) {
        Some(inst) if !inst.is_empty() => inst.to_string(),
        _ => s,
    }
}

#[cfg(test)]
mod tests {
    use super::{device_key, kicked, mag};
    use std::ffi::CString;

    /// The case the overdrive exists for: a hit landing on a still pad.
    #[test]
    fn a_hit_from_rest_is_kicked_and_settles_to_what_was_asked() {
        let want = (mag(0.7), mag(0.7));
        let (now, later) = kicked((0, 0), want, 150);
        assert_eq!(now, (mag(1.0), mag(1.0)), "the attack must leave at full duty");
        assert_eq!(later, Some(want), "...and land on the requested duty after");
    }

    /// The decay steps of that same hit. Kicking one of these would turn the
    /// staircase back into a flat block, which is what it was designed not to be.
    #[test]
    fn a_decay_step_is_never_kicked() {
        let peak = (mag(0.7), mag(0.7));
        let step = (mag(0.7 * 0.55), mag(0.7 * 0.55));
        assert_eq!(kicked(peak, step, 150), (step, None));
    }

    /// PS1's pump re-arms every 40 ms with whatever the game is asking for. A
    /// steady request, and a request creeping up by a hair, must both pass
    /// through untouched — otherwise the pad sits at maximum for the whole game.
    #[test]
    fn the_ps1_pump_is_not_kicked_by_its_own_re_arms() {
        let level = (mag(0.5), mag(0.5));
        assert_eq!(kicked(level, level, 60), (level, None));
        let nudged = (level.0 + 3, level.1 + 3);
        assert_eq!(kicked(level, nudged, 60), (nudged, None));
    }

    /// An effect no longer than the kick would be nothing BUT kick.
    #[test]
    fn an_effect_shorter_than_the_kick_is_left_alone() {
        let want = (mag(0.4), mag(0.4));
        assert_eq!(kicked((0, 0), want, super::KICK_MS), (want, None));
    }

    /// One motor rising must not spin the other up with it.
    #[test]
    fn only_the_motor_that_rose_is_kicked() {
        let (now, later) = kicked((0, 0), (mag(0.8), 0), 150);
        assert_eq!(now, (mag(1.0), 0));
        assert_eq!(later, Some((mag(0.8), 0)));
    }

    fn key(p: &str) -> String {
        device_key(&CString::new(p).unwrap())
    }

    /// The case this whole split exists for: two pads of one model, each with
    /// two collections. Four paths, two pads.
    #[test]
    fn two_identical_pads_are_two_keys() {
        let guid = "{4d1e55b2-f16f-11cf-88cb-001111000030}";
        let a1 = key(&format!(r"\\?\HID#VID_0079&PID_0006#7&1e7b3f2&0&0000#{guid}"));
        let a2 = key(&format!(r"\\?\HID#VID_0079&PID_0006&Col01#7&1e7b3f2&0&0000#{guid}"));
        let b1 = key(&format!(r"\\?\HID#VID_0079&PID_0006#7&2aa9c41&0&0000#{guid}"));
        assert_eq!(a1, a2, "two collections of one pad must share a key");
        assert_ne!(a1, b1, "two pads must not");
    }

    /// Case is not part of the identity — Windows is inconsistent about it.
    #[test]
    fn key_ignores_case() {
        assert_eq!(key(r"\\?\HID#VID_0079&PID_0006#7&1E7B3F2&0&0000#{g}"), key(r"\\?\hid#vid_0079&pid_0006#7&1e7b3f2&0&0000#{G}"));
    }

    /// A path in some other shape still has to produce SOMETHING stable, and
    /// two different paths must not collapse into one pad.
    #[test]
    fn unparseable_path_falls_back_to_itself() {
        assert_eq!(key("/dev/hidraw0"), "/dev/hidraw0");
        assert_ne!(key("/dev/hidraw0"), key("/dev/hidraw1"));
    }
}

/// Re-enumerate the pads we can drive, keeping the handles already open.
///
/// Sorted by device key rather than left in enumeration order, because JS
/// addresses these by ordinal (see `native_rumble`): a number that reshuffled
/// between refreshes would hand player 1's buzz to player 2 mid-game. The key
/// is per USB port, so the order holds until pads are physically moved.
fn refresh(api: &mut hidapi::HidApi, extra: &[(u16, u16)], pads: &mut Vec<PadDev>) {
    // refresh_devices() is what makes hotplug work at all: HidApi caches the
    // device list from when it was built, so without this a pad plugged in
    // after launch stays invisible for the rest of the session.
    if api.refresh_devices().is_err() {
        return;
    }
    let mut groups: BTreeMap<String, Vec<CString>> = BTreeMap::new();
    for d in api.device_list() {
        let id = (d.vendor_id(), d.product_id());
        if KNOWN.contains(&id) || extra.contains(&id) {
            groups.entry(device_key(d.path())).or_default().push(d.path().to_owned());
        }
    }

    let mut old = std::mem::take(pads);
    for (key, paths) in groups {
        // Still the same pad: keep its handle and its deadline, so a refresh in
        // the middle of an effect is invisible rather than a stuck motor.
        if let Some(i) = old.iter().position(|p| p.key == key) {
            pads.push(old.remove(i));
            continue;
        }
        // Try each of this pad's collections and keep the first that accepts a
        // stop packet. Probing with STOP rather than a real effect means it
        // never makes the pad twitch, and it also catches the read-only-handle
        // case (hidapi falls back to opening without write access when
        // something else holds the device) — which would otherwise look like a
        // working pad that stays still.
        let mut opened = None;
        for p in paths {
            if let Ok(dev) = api.open_path(&p) {
                if send(&dev, STOP) {
                    opened = Some(dev);
                    break;
                }
            }
        }
        if let Some(dev) = opened {
            pads.push(PadDev { key, dev, until: None, cur: (0, 0), settle: None });
        }
    }
    // Whatever is left in `old` was unplugged; dropping it closes the handle.
}

/// The pad an ordinal refers to.
///
/// JS counts the pads CHROMIUM can see; we count the HID devices we could open,
/// and the two lists can disagree — the webview hides a pad until its first
/// button press, and a pad can publish nothing we are allowed to write to. So
/// the ordinal is clamped rather than dropped: with one pad open, every request
/// lands on it exactly as it did before slots existed.
fn resolve(pads: &[PadDev], slot: usize) -> Option<usize> {
    (!pads.is_empty()).then(|| slot.min(pads.len() - 1))
}

/// Everything the clock owes the pads: stop the ones whose effect has run out,
/// and drop the ones whose kick is over onto the duty it was covering for. Any
/// pad that no longer takes the write (unplugged mid-effect) is forgotten, so
/// the next call re-enumerates.
fn service(pads: &mut Vec<PadDev>) {
    let now = Instant::now();
    pads.retain_mut(|p| {
        if p.until.is_some_and(|t| t <= now) {
            // The effect is over, so a kick still pending for it is moot — and
            // writing it after the stop would leave the motors running with
            // nothing left to switch them off.
            p.until = None;
            p.settle = None;
            p.cur = (0, 0);
            return send(&p.dev, STOP);
        }
        if let Some((t, s, w)) = p.settle {
            if t > now {
                return true;
            }
            p.settle = None;
            if !motors(&p.dev, s, w) {
                return false;
            }
            p.cur = (s, w);
        }
        true
    });
}

/// Unrecognised gamepads that accept the stop packet — the shortlist for "my
/// pad still doesn't buzz".
///
/// The probe is deliberately STOP and nothing else. It is the one packet in the
/// protocol that cannot start a motor, so a device that turns out to be
/// something else entirely is asked to do nothing at all; on a pad that does
/// speak this protocol the effect is equally invisible. What comes back is
/// therefore not "these pads rumble" but "these pads let us write" — the
/// difference is what the user's confirmation step resolves.
fn scan(api: &mut hidapi::HidApi, extra: &[(u16, u16)]) -> Vec<Candidate> {
    if api.refresh_devices().is_err() {
        return Vec::new();
    }
    let found: Vec<_> = api
        .device_list()
        .filter(|d| is_pad(d))
        .filter(|d| {
            let id = (d.vendor_id(), d.product_id());
            !KNOWN.contains(&id) && !extra.contains(&id)
        })
        .map(|d| {
            (
                d.vendor_id(),
                d.product_id(),
                d.path().to_owned(),
                d.product_string().unwrap_or_default().to_string(),
            )
        })
        .collect();

    let mut out: Vec<Candidate> = Vec::new();
    for (vid, pid, path, name) in found {
        // One entry per model, not per HID collection: a pad often publishes
        // several and the user should be offered "this controller" once.
        if out.iter().any(|c| c.vid == vid && c.pid == pid) {
            continue;
        }
        if let Ok(dev) = api.open_path(&path) {
            if send(&dev, STOP) {
                let name = if name.is_empty() { format!("{vid:04x}:{pid:04x}") } else { name };
                out.push(Candidate { vid, pid, name });
            }
        }
    }
    out
}

/// Longest a "did you feel that?" pulse may run. Short, because it blocks the
/// worker: the user is staring at a dialog waiting for the answer, but a game
/// asking for rumble in the same moment should not stall behind it.
const TRY_MAX_MS: u64 = 600;

/// Buzz one pad by id, both motors at full, then stop. Runs to completion here
/// rather than through the deadline loop so the caller learns whether the write
/// even landed, and so the pulse cannot outlive the question being asked.
fn try_pad(api: &mut hidapi::HidApi, vid: u16, pid: u16, ms: u64) -> bool {
    if api.refresh_devices().is_err() {
        return false;
    }
    let paths: Vec<_> = api
        .device_list()
        .filter(|d| is_pad(d) && d.vendor_id() == vid && d.product_id() == pid)
        .map(|d| d.path().to_owned())
        .collect();
    for p in paths {
        let Ok(dev) = api.open_path(&p) else { continue };
        if motors(&dev, mag(1.0), mag(1.0)) {
            std::thread::sleep(Duration::from_millis(ms.clamp(1, TRY_MAX_MS)));
            let _ = send(&dev, STOP);
            return true;
        }
    }
    false
}

fn worker(rx: Receiver<Cmd>) {
    let mut api = match hidapi::HidApi::new() {
        Ok(a) => a,
        Err(_) => return, // no HID backend: every later send just falls on the floor
    };
    let mut pads: Vec<PadDev> = Vec::new();
    // Adopted pads, pushed in from JS at startup and whenever one is added.
    let mut extra: Vec<(u16, u16)> = Vec::new();

    loop {
        // The nearest deadline across every pad, of either kind: an effect
        // ending, or a kick handing over to the duty it stood in for. Each one
        // is its own, so two pads buzzing for different lengths never cut each
        // other short — and a kick on one pad never ends an effect on another.
        let next = pads
            .iter()
            .flat_map(|p| [p.until, p.settle.map(|(t, _, _)| t)])
            .flatten()
            .min();
        let cmd = match next {
            // A Set is a request for `ms` of motor, not a level: the deadline is
            // what stops it, so a caller that dies mid-effect cannot leave the
            // pad buzzing. A new Set just moves the deadline, which reproduces
            // the preemptive behaviour `playEffect` has — the PS1 rumble pump
            // leans on exactly that, re-arming every 40 ms and simply going
            // quiet when the core stops asking.
            Some(t) => match rx.recv_timeout(t.saturating_duration_since(Instant::now())) {
                Ok(c) => c,
                Err(RecvTimeoutError::Timeout) => {
                    service(&mut pads);
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(c) => c,
                Err(_) => break,
            },
        };

        match cmd {
            Cmd::Probe(reply) => {
                // Always re-enumerate: this is asked on every pad change, and a
                // second pad arriving next to an open one has to get a slot now
                // rather than after the first is unplugged. Handles already open
                // are carried over, so the cost is one enumeration.
                refresh(&mut api, &extra, &mut pads);
                let _ = reply.send(!pads.is_empty());
            }
            Cmd::Extra(list) => {
                extra = list;
                // Drop the handles so the next call re-enumerates: a pad adopted
                // a second ago has to become findable now, not after a replug.
                pads.clear();
            }
            Cmd::Scan(reply) => {
                let _ = reply.send(scan(&mut api, &extra));
            }
            Cmd::Try { vid, pid, ms, reply } => {
                let _ = reply.send(try_pad(&mut api, vid, pid, ms));
            }
            Cmd::Stop { slot } => match slot.and_then(|s| resolve(&pads, s)) {
                Some(i) => {
                    pads[i].until = None;
                    pads[i].settle = None;
                    pads[i].cur = (0, 0);
                    if !send(&pads[i].dev, STOP) {
                        pads.remove(i);
                    }
                }
                None => pads.retain_mut(|p| {
                    p.until = None;
                    p.settle = None;
                    p.cur = (0, 0);
                    send(&p.dev, STOP)
                }),
            },
            Cmd::Set { slot, strong, weak, ms } => {
                // An ordinal past the end means JS can see a pad we have not
                // opened — worth one enumeration before falling back to
                // `resolve`'s clamp.
                if slot >= pads.len() {
                    refresh(&mut api, &extra, &mut pads);
                }
                let Some(i) = resolve(&pads, slot) else { continue };
                let ms = ms.clamp(1, MAX_MS);
                // Overdrive a motor being asked to speed up substantially: full
                // duty now, the requested duty once the mass is actually moving.
                let ((s, w), settle) = kicked(pads[i].cur, (strong, weak), ms);
                if motors(&pads[i].dev, s, w) {
                    let now = Instant::now();
                    pads[i].until = Some(now + Duration::from_millis(ms));
                    pads[i].cur = (s, w);
                    // Always overwritten, never merged: a request arriving mid
                    // kick replaces the whole plan, so an older settle can't
                    // land afterwards and drag the motors back to a level
                    // nobody is asking for any more.
                    pads[i].settle = settle.map(|(a, b)| (now + Duration::from_millis(KICK_MS), a, b));
                } else {
                    // Unplugged mid-effect, or never really there. Drop the
                    // handle so the next call re-enumerates instead of writing
                    // into a dead descriptor forever.
                    pads.remove(i);
                }
            }
        }
    }
}

fn tx() -> &'static Sender<Cmd> {
    static TX: OnceLock<Sender<Cmd>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        // If the spawn fails, `rx` is dropped with the closure and every later
        // send returns Err — which the callers already ignore.
        let _ = std::thread::Builder::new()
            .name("marin-rumble".into())
            .spawn(move || worker(rx));
        tx
    })
}

/// Whether MARIN can drive a pad's motors itself. JS asks once per pad change
/// so the UI can say "вибрация: есть" for a pad Chromium reports no actuator
/// for, and so `rumble()` knows whether to bother with the native path.
///
/// `async` so the enumeration (a few ms, and a device open) never runs on the
/// webview's main thread.
#[tauri::command(async)]
pub fn native_rumble_available() -> bool {
    let (reply, rx) = mpsc::channel();
    if tx().send(Cmd::Probe(reply)).is_err() {
        return false;
    }
    rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false)
}

/// Hand the worker the pads the user adopted by hand. Called once at startup
/// with whatever the frontend has stored, and again after each adoption.
#[tauri::command(async)]
pub fn native_rumble_extra(pads: Vec<(u16, u16)>) {
    let _ = tx().send(Cmd::Extra(pads));
}

/// Unrecognised gamepads that would at least accept our report. Empty is the
/// normal answer on a machine whose pads all rumble already.
#[tauri::command(async)]
pub fn native_rumble_scan() -> Vec<Candidate> {
    let (reply, rx) = mpsc::channel();
    if tx().send(Cmd::Scan(reply)).is_err() {
        return Vec::new();
    }
    rx.recv_timeout(Duration::from_secs(5)).unwrap_or_default()
}

/// Buzz one specific pad so the user can say whether they felt it. `true` only
/// means the write landed — the motors are the user's to judge.
#[tauri::command(async)]
pub fn native_rumble_try(vid: u16, pid: u16, ms: u64) -> bool {
    let (reply, rx) = mpsc::channel();
    if tx().send(Cmd::Try { vid, pid, ms, reply }).is_err() {
        return false;
    }
    rx.recv_timeout(Duration::from_secs(3)).unwrap_or(false)
}

/// Buzz for `ms` milliseconds at `strong`/`weak` (both 0..1) — the same shape
/// as `playEffect('dual-rumble')`, so JS can hand either backend the same call.
/// Returns immediately; the effect ends on its own.
///
/// `slot` picks WHICH pad, as an ordinal among the pads this backend drives —
/// two DragonRise pads on one desk are player 1 and player 2, and before this
/// existed only the first of them could ever move. The ordinal is the only
/// correspondence available: the Gamepad API exposes no device path to match a
/// browser pad to a HID one, so JS counts the pads with no actuator in navigator
/// order and we count our own devices in port order (see `refresh`). Two pads of
/// the SAME model can therefore come out swapped — which of them is #1 is a
/// guess — but each keeps its own motors, and the guess holds for as long as
/// they stay in their ports. Omitted means "the first one", which is what every
/// single-pad caller means.
#[tauri::command(async)]
pub fn native_rumble(strong: f32, weak: f32, ms: u64, slot: Option<u32>) {
    let slot = slot.unwrap_or(0) as usize;
    let _ = tx().send(if strong <= 0.0 && weak <= 0.0 {
        Cmd::Stop { slot: Some(slot) }
    } else {
        Cmd::Set { slot, strong: mag(strong), weak: mag(weak), ms }
    });
}
