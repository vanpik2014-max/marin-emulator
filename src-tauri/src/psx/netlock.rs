//! Native LAN lockstep transport for MARIN netplay.
//!
//! The two native hosts (one per player) hold a direct TCP connection. Every
//! message is tagged so a fixed-size per-frame input can share the stream with
//! the occasional variable-length save-state transfer:
//!   * `Input(frame, mask)`  — one per frame, the hot path.
//!   * `Load(epoch, bytes)`  — host→client authoritative "load THIS state now"
//!     (an empty payload is the client's echo/ack that marks its cut point).
//! Loads are host-initiated only: the host (player 1) owns netplay checkpoints,
//! so the state only ever travels host→client. That keeps the client's uplink to
//! small fixed-size messages, so the two peers can never both be mid-transfer of
//! a large state at once (which a bidirectional design could deadlock on).
//! The host binds and accepts; the client connects to the host's LAN IP. The
//! per-frame `Input` half is what the headless proof (`examples/lockstep_smoke.rs`)
//! validated — two deterministic native cores driven by delay-based lockstep stay
//! bit-identical, which is exactly what the old WASM path could never do.
//!
//! Only the wire + connect handshake live here; the per-frame lockstep loop that
//! drives the core (and the synchronized save-load barrier) lives on the game
//! thread (see `session::run_thread`), because that is where the core can be
//! stepped one frame at a time — and unserialized at a coordinated frame — with
//! no JS/IPC in the critical path.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// One netplay session's parameters, handed from the Tauri command down to the
/// game thread. Plain data so it moves into the thread freely.
#[derive(Clone, Debug)]
pub struct NetplayCfg {
    /// true = this instance is the host / player 1 (binds); false = client / P2.
    pub host: bool,
    /// Client only: the host's `ip:port` to dial.
    pub peer: String,
    /// Host only: TCP port to bind.
    pub port: u16,
    /// Input-delay frames. 1 is the floor; 2 is a good LAN default (hides ~1
    /// frame of jitter). Both sides must use the same value, so the host's wins
    /// and travels with the connection is unnecessary here — the UI sets both.
    pub delay: u32,
}

/// The default lockstep TCP port — distinct from the socket.io relay (7777).
pub const DEFAULT_PORT: u16 = 7778;

/// How long to wait for the peer before giving up and falling back to solo.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);

/// Upper bound on a save-state transfer, so a corrupt/hostile length prefix
/// can't make us allocate the world. Real 2D-core states are tiny (fceumm NES
/// ~22 KB, genesis_plus_gx a few hundred KB at most); 64 MiB is astronomically
/// above that and still a hard cap.
const MAX_STATE_BYTES: usize = 64 * 1024 * 1024;

// Wire tags — the first byte of every message.
const TAG_INPUT: u8 = 0;
const TAG_LOAD: u8 = 1;

/// A message read off the wire by `Transport::recv`.
pub enum Incoming {
    /// Per-frame absolute button mask for a given frame number.
    Input(u32, u32),
    /// Authoritative load barrier (host→client). `epoch` monotonically
    /// increases per load so a stale marker can't be mistaken for a fresh one;
    /// an empty `Vec` is the client's echo/ack (it carries no state, only the
    /// epoch, marking where the client's pre-load input stream ends).
    Load(u32, Vec<u8>),
}

pub struct Transport {
    sock: TcpStream,
}

impl Transport {
    /// Establish the peer connection. Polls with `stop` so a never-arriving peer
    /// can't wedge the game thread forever, and gives up after `CONNECT_TIMEOUT`.
    pub fn connect(cfg: &NetplayCfg, stop: &AtomicBool) -> Result<Transport, String> {
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        if cfg.host {
            // Retry the bind within the deadline instead of failing on the first
            // error: on a quick "exit a game, then host again" the previous listen
            // port may not have been released by the OS yet, and a one-shot bind
            // failure would drop us straight to solo — which the other player sees
            // as "can't connect / keeps disconnecting from the host". Retrying makes
            // re-hosting back-to-back games reliable.
            let listener = loop {
                if stop.load(Ordering::Relaxed) {
                    return Err("отменено".into());
                }
                if Instant::now() >= deadline {
                    return Err(format!("не удалось открыть порт :{}", cfg.port));
                }
                match TcpListener::bind(("0.0.0.0", cfg.port)) {
                    Ok(l) => break l,
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            };
            listener
                .set_nonblocking(true)
                .map_err(|e| format!("set_nonblocking: {e}"))?;
            loop {
                if stop.load(Ordering::Relaxed) {
                    return Err("отменено".into());
                }
                if Instant::now() >= deadline {
                    return Err("игрок 2 не подключился".into());
                }
                match listener.accept() {
                    Ok((sock, _addr)) => {
                        sock.set_nonblocking(false).ok();
                        sock.set_nodelay(true).ok();
                        return Ok(Transport { sock });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    Err(e) => return Err(format!("accept: {e}")),
                }
            }
        } else {
            loop {
                if stop.load(Ordering::Relaxed) {
                    return Err("отменено".into());
                }
                if Instant::now() >= deadline {
                    return Err(format!("не удалось подключиться к {}", cfg.peer));
                }
                match TcpStream::connect(&cfg.peer) {
                    Ok(sock) => {
                        sock.set_nodelay(true).ok();
                        return Ok(Transport { sock });
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            }
        }
    }

    /// Send one player's absolute button mask for a given frame (the hot path).
    pub fn send_input(&mut self, frame: u32, mask: u32) -> std::io::Result<()> {
        let mut b = [0u8; 9];
        b[0] = TAG_INPUT;
        b[1..5].copy_from_slice(&frame.to_le_bytes());
        b[5..9].copy_from_slice(&mask.to_le_bytes());
        self.sock.write_all(&b)
    }

    /// Send an authoritative load barrier (host→client). Pass the full state
    /// bytes to command a load, or an empty slice as the client's echo/ack.
    pub fn send_load(&mut self, epoch: u32, state: &[u8]) -> std::io::Result<()> {
        let mut hdr = [0u8; 9];
        hdr[0] = TAG_LOAD;
        hdr[1..5].copy_from_slice(&epoch.to_le_bytes());
        hdr[5..9].copy_from_slice(&(state.len() as u32).to_le_bytes());
        self.sock.write_all(&hdr)?;
        if !state.is_empty() {
            self.sock.write_all(state)?;
        }
        Ok(())
    }

    /// Receive the peer's next message. Blocking; TCP preserves order, so the
    /// `Input` stream arrives as frames 0, 1, 2, … with the odd `Load` barrier
    /// interleaved exactly where the peer sent it.
    pub fn recv(&mut self) -> std::io::Result<Incoming> {
        let mut tag = [0u8; 1];
        self.sock.read_exact(&mut tag)?;
        match tag[0] {
            TAG_INPUT => {
                let mut b = [0u8; 8];
                self.sock.read_exact(&mut b)?;
                Ok(Incoming::Input(
                    u32::from_le_bytes(b[0..4].try_into().unwrap()),
                    u32::from_le_bytes(b[4..8].try_into().unwrap()),
                ))
            }
            TAG_LOAD => {
                let mut h = [0u8; 8];
                self.sock.read_exact(&mut h)?;
                let epoch = u32::from_le_bytes(h[0..4].try_into().unwrap());
                let bytes = self.read_blob(u32::from_le_bytes(h[4..8].try_into().unwrap()))?;
                Ok(Incoming::Load(epoch, bytes))
            }
            other => Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("неизвестный тип сетевого сообщения: {other}"),
            )),
        }
    }

    /// Graceful close: half-close our write end (sends FIN) and drain the peer's
    /// remaining bytes to EOF. Delay-based lockstep always has a few inputs in
    /// flight ahead of the frame being run, so a peer that just dropped the
    /// socket would leave those unread — on Windows that turns the close into an
    /// RST and the other side's next `recv` fails with 10054. Draining to EOF
    /// first lets both ends part cleanly. Best-effort; errors are ignored since
    /// we're tearing down anyway.
    pub fn finish(&mut self) {
        // Bound the drain: if the peer is still actively playing (e.g. only ONE
        // side is exiting), it keeps sending inputs and never sends EOF promptly,
        // so an unbounded read here would wedge our teardown. A read timeout caps
        // the wait — 500 ms is ample on a LAN — and any timeout/reset just stops
        // the drain (the `Err(_)` arm), still leaving both ends closed cleanly.
        let _ = self
            .sock
            .set_read_timeout(Some(Duration::from_millis(500)));
        let _ = self.sock.shutdown(std::net::Shutdown::Write);
        let mut buf = [0u8; 256];
        loop {
            match self.sock.read(&mut buf) {
                Ok(0) => break,    // peer's FIN — clean EOF
                Ok(_) => continue, // discard leftover in-flight inputs
                Err(_) => break,   // timeout or reset — stop draining
            }
        }
    }

    /// Read a length-prefixed payload of `len` bytes, guarding against an absurd
    /// length before allocating.
    fn read_blob(&mut self, len: u32) -> std::io::Result<Vec<u8>> {
        let len = len as usize;
        if len > MAX_STATE_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("состояние {len} Б превышает лимит {MAX_STATE_BYTES}"),
            ));
        }
        let mut bytes = vec![0u8; len];
        self.sock.read_exact(&mut bytes)?;
        Ok(bytes)
    }
}
