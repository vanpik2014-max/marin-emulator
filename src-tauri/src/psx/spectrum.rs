//! A byte spectrum shaped exactly like `AnalyserNode.getByteFrequencyData`.
//!
//! The audio-driven rumble detector (src/rumble-audio.js) reads one thing: 512
//! bytes of spectrum per frame, with the Web Audio meaning of "byte" — a dB
//! value mapped across a fixed floor and ceiling. Every threshold in it was
//! measured against that scale, so the cheapest way to give the native host
//! rumble is to hand it the SAME bytes rather than reimplement the gates here.
//! What lives in Rust is the FFT; what stays in JS is every decision.
//!
//! The parameters below are not free choices — they mirror the AnalyserNode the
//! browser path configures in `installRumbleTap`, and changing one silently
//! invalidates the tuning on the other side.

use std::f32::consts::PI;
use std::sync::Mutex;

/// Matches `an.fftSize = 1024`.
pub const FFT_SIZE: usize = 1024;
/// ...so the spectrum is half that, like `frequencyBinCount`.
pub const BINS: usize = FFT_SIZE / 2;
/// Matches `an.minDecibels` / `an.maxDecibels`.
const MIN_DB: f32 = -90.0;
const MAX_DB: f32 = -20.0;

/// The most recent FFT_SIZE mono samples, oldest first. A plain ring: the audio
/// callback writes, the IPC reads, and a torn read costs one odd spectrum on a
/// detector that already requires two agreeing frames to act.
struct Window {
    buf: [f32; FFT_SIZE],
    at: usize,
}

static WINDOW: Mutex<Window> = Mutex::new(Window {
    buf: [0.0; FFT_SIZE],
    at: 0,
});

/// Feed interleaved stereo i16 — exactly what the libretro audio callback hands
/// over. Mixed to mono, because the detector only ever looked at the mix.
pub fn push_samples(interleaved: &[i16]) {
    let Ok(mut w) = WINDOW.lock() else { return };
    for frame in interleaved.chunks_exact(2) {
        let mono = (frame[0] as f32 + frame[1] as f32) * 0.5 / 32768.0;
        let at = w.at;
        w.buf[at] = mono;
        w.at = (at + 1) % FFT_SIZE;
    }
}

pub fn clear() {
    if let Ok(mut w) = WINDOW.lock() {
        w.buf = [0.0; FFT_SIZE];
        w.at = 0;
    }
}

/// Blackman window, the one Web Audio applies before its transform.
fn blackman(n: usize) -> f32 {
    let a = 0.16f32;
    let x = 2.0 * PI * n as f32 / (FFT_SIZE - 1) as f32;
    (1.0 - a) / 2.0 - 0.5 * x.cos() + a / 2.0 * (2.0 * x).cos()
}

/// In-place iterative radix-2 Cooley-Tukey. Small enough at 1024 points that a
/// dependency would cost more than it saves.
fn fft(re: &mut [f32; FFT_SIZE], im: &mut [f32; FFT_SIZE]) {
    // Bit-reversal permutation.
    let mut j = 0usize;
    for i in 1..FFT_SIZE {
        let mut bit = FFT_SIZE >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2usize;
    while len <= FFT_SIZE {
        let ang = -2.0 * PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        let mut i = 0usize;
        while i < FFT_SIZE {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (ur, ui) = (re[i + k], im[i + k]);
                let (vr, vi) = (
                    re[i + k + len / 2] * cr - im[i + k + len / 2] * ci,
                    re[i + k + len / 2] * ci + im[i + k + len / 2] * cr,
                );
                re[i + k] = ur + vr;
                im[i + k] = ui + vi;
                re[i + k + len / 2] = ur - vr;
                im[i + k + len / 2] = ui - vi;
                let ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
            i += len;
        }
        len <<= 1;
    }
}

/// One spectrum frame, byte-scaled the way `getByteFrequencyData` scales it.
pub fn snapshot() -> Vec<u8> {
    let mut re = [0.0f32; FFT_SIZE];
    let mut im = [0.0f32; FFT_SIZE];
    {
        let Ok(w) = WINDOW.lock() else {
            return vec![0; BINS];
        };
        // Unroll the ring into time order, oldest sample first, windowing as we
        // go — `at` is where the NEXT sample lands, i.e. the oldest one now.
        for n in 0..FFT_SIZE {
            re[n] = w.buf[(w.at + n) % FFT_SIZE] * blackman(n);
        }
    }
    fft(&mut re, &mut im);

    let mut out = vec![0u8; BINS];
    let scale = 1.0 / FFT_SIZE as f32;
    for k in 0..BINS {
        let mag = (re[k] * re[k] + im[k] * im[k]).sqrt() * scale;
        // 20*log10(0) is -inf; the floor below turns that into byte 0 anyway,
        // but log10 of exactly zero is worth not evaluating.
        let db = if mag > 0.0 { 20.0 * mag.log10() } else { MIN_DB };
        let t = (db - MIN_DB) / (MAX_DB - MIN_DB);
        out[k] = (t * 255.0).clamp(0.0, 255.0) as u8;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feed a pure tone and check it lands in the bin its frequency belongs to,
    /// well clear of the noise floor. This is the property the detector depends
    /// on — energy in the right place, on a scale where quiet is near 0 and loud
    /// is near 255 — not the exact byte, which is why the assertion is a band.
    #[test]
    fn tone_lands_in_its_own_bin() {
        clear();
        let sr = 48_000.0f32;
        let freq = 3_000.0f32;
        let mut pcm = Vec::with_capacity(FFT_SIZE * 2);
        for n in 0..FFT_SIZE {
            let v = (2.0 * PI * freq * n as f32 / sr).sin() * 0.5;
            let s = (v * 32767.0) as i16;
            pcm.push(s);
            pcm.push(s);
        }
        push_samples(&pcm);
        let spec = snapshot();

        let expect = (freq / (sr / FFT_SIZE as f32)).round() as usize;
        let peak = spec
            .iter()
            .enumerate()
            .max_by_key(|(_, v)| **v)
            .map(|(i, _)| i)
            .unwrap();
        assert!(
            peak.abs_diff(expect) <= 1,
            "peak at bin {peak}, expected ~{expect}"
        );
        assert!(spec[peak] > 150, "tone too quiet: byte {}", spec[peak]);
        // Far from the tone the spectrum must be back near the floor, or `fill`
        // would read every tone as broadband noise.
        let far = (expect + BINS / 2) % BINS;
        assert!(spec[far] < 40, "floor too high: byte {}", spec[far]);
    }

    /// Silence must read as byte 0 everywhere — the detector's absolute floor
    /// (`FILL_FLOOR`) assumes it.
    #[test]
    fn silence_is_zero() {
        clear();
        push_samples(&vec![0i16; FFT_SIZE * 2]);
        assert!(snapshot().iter().all(|&b| b == 0));
    }
}
