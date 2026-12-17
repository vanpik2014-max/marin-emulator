//! In-app LAN netplay server.
//!
//! Reimplements the tiny socket.io contract that EmulatorJS' bundled netplay
//! client expects, so a MARIN instance can *host* a room-relay server on the
//! local network (no Node.js, no external service — everything stays native).
//!
//! Client contract (from vendor/emulatorjs/data/emulator.min.js):
//!   HTTP  GET /list?domain=<host>&game_id=<id>
//!         -> { "<sessionid>": { room_name, current, max }, ... }
//!   IO    emit "open-room" { extra, maxPlayers, password }  ack(err)
//!         emit "join-room" { extra }                        ack(err, players)
//!         emit "data-message" <payload>                     (relayed to peers)
//!         on   "users-updated" <playersMap>
//!         on   "data-message"  <payload>
//!   `extra` = { domain, game_id, room_name, player_name, userid, sessionid }
//!   Players are keyed by `userid`; iteration order == controller-port order,
//!   the room owner first — so insertion order must be preserved.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::{extract::Query, extract::State as AxState, routing::get, Json, Router};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use socketioxide::{
    extract::{AckSender, Data, SocketRef, State},
    SocketIo,
};
use tauri::State as TauriState;
use tokio::sync::oneshot;
use tower_http::cors::CorsLayer;

const DEFAULT_PORT: u16 = 7777;

// ---- room registry ---------------------------------------------------------

struct Room {
    room_name: String,
    domain: String,
    game_id: String,
    max: usize,
    owner: String,                    // userid of the host
    players: IndexMap<String, Value>, // userid -> `extra`, insertion-ordered
}

#[derive(Clone, Default)]
struct Rooms(Arc<Mutex<HashMap<String, Room>>>); // key = sessionid

/// Which room/user a given socket belongs to (stored in socket extensions).
#[derive(Clone)]
struct Ident {
    sessionid: String,
    userid: String,
}

fn gid_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn players_to_value(players: &IndexMap<String, Value>) -> Value {
    // Relies on serde_json's `preserve_order` feature to keep owner-first order.
    let mut m = serde_json::Map::new();
    for (k, v) in players {
        m.insert(k.clone(), v.clone());
    }
    Value::Object(m)
}

fn str_field(extra: &Value, key: &str) -> String {
    extra
        .get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Broadcast the current players map to everyone in the room (incl. sender).
fn emit_users(socket: &SocketRef, rooms: &Rooms, sessionid: &str) {
    let players = {
        let map = rooms.0.lock().unwrap();
        match map.get(sessionid) {
            Some(r) => players_to_value(&r.players),
            None => return,
        }
    };
    let _ = socket
        .within(sessionid.to_string())
        .emit("users-updated", &players);
}

fn on_connect(socket: SocketRef) {
    // Host opens a new room.
    socket.on(
        "open-room",
        |socket: SocketRef, State(rooms): State<Rooms>, ack: AckSender, Data(data): Data<Value>| {
            let extra = data.get("extra").cloned().unwrap_or(Value::Null);
            let max = data
                .get("maxPlayers")
                .and_then(|v| v.as_u64())
                .unwrap_or(2)
                .max(2) as usize;
            let sessionid = str_field(&extra, "sessionid");
            let userid = str_field(&extra, "userid");
            if sessionid.is_empty() || userid.is_empty() {
                let _ = ack.send(&json!("bad request"));
                return;
            }
            {
                let mut map = rooms.0.lock().unwrap();
                let mut players = IndexMap::new();
                players.insert(userid.clone(), extra.clone());
                map.insert(
                    sessionid.clone(),
                    Room {
                        room_name: str_field(&extra, "room_name"),
                        domain: str_field(&extra, "domain"),
                        game_id: extra.get("game_id").map(gid_to_string).unwrap_or_default(),
                        max,
                        owner: userid.clone(),
                        players,
                    },
                );
            }
            socket.extensions.insert(Ident {
                sessionid: sessionid.clone(),
                userid,
            });
            let _ = socket.join(sessionid.clone());
            let _ = ack.send(&Value::Null); // falsy => success on the client
            emit_users(&socket, &rooms, &sessionid);
        },
    );

    // Peer joins an existing room.
    socket.on(
        "join-room",
        |socket: SocketRef, State(rooms): State<Rooms>, ack: AckSender, Data(data): Data<Value>| {
            let extra = data.get("extra").cloned().unwrap_or(Value::Null);
            let sessionid = str_field(&extra, "sessionid");
            let userid = str_field(&extra, "userid");
            let players_json = {
                let mut map = rooms.0.lock().unwrap();
                let Some(room) = map.get_mut(&sessionid) else {
                    let _ = ack.send(&json!("Room not found"));
                    return;
                };
                if room.players.len() >= room.max && !room.players.contains_key(&userid) {
                    let _ = ack.send(&json!("Room is full"));
                    return;
                }
                room.players.insert(userid.clone(), extra.clone());
                players_to_value(&room.players)
            };
            socket.extensions.insert(Ident {
                sessionid: sessionid.clone(),
                userid,
            });
            let _ = socket.join(sessionid.clone());
            // Client ack is (err, players): send two positional args via a tuple.
            let _ = ack.send(&(Value::Null, players_json));
            emit_users(&socket, &rooms, &sessionid);
        },
    );

    // Relay game input / sync payloads to the rest of the room.
    socket.on("data-message", |socket: SocketRef, Data(data): Data<Value>| {
        if let Some(id) = socket.extensions.get::<Ident>() {
            let _ = socket.to(id.sessionid.clone()).emit("data-message", &data);
        }
    });

    socket.on_disconnect(|socket: SocketRef, State(rooms): State<Rooms>| {
        let Some(id) = socket.extensions.get::<Ident>() else {
            return;
        };
        let mut room_closed = false;
        {
            let mut map = rooms.0.lock().unwrap();
            if let Some(room) = map.get_mut(&id.sessionid) {
                if room.owner == id.userid {
                    room_closed = true;
                } else {
                    room.players.shift_remove(&id.userid);
                    if room.players.is_empty() {
                        room_closed = true;
                    }
                }
            }
            if room_closed {
                map.remove(&id.sessionid);
            }
        }
        if room_closed {
            // Kick the remaining peers so their client returns to the lobby
            // (emitting a reserved "disconnect" event wouldn't reach them).
            let _ = socket.to(id.sessionid.clone()).disconnect();
        } else {
            emit_users(&socket, &rooms, &id.sessionid);
        }
    });
}

// ---- HTTP room list ---------------------------------------------------------

#[derive(Deserialize)]
struct ListQuery {
    domain: Option<String>,
    game_id: Option<String>,
}

async fn list_handler(AxState(rooms): AxState<Rooms>, Query(q): Query<ListQuery>) -> Json<Value> {
    let map = rooms.0.lock().unwrap();
    let mut out = serde_json::Map::new();
    for (sid, room) in map.iter() {
        if let Some(d) = &q.domain {
            if &room.domain != d {
                continue;
            }
        }
        if let Some(g) = &q.game_id {
            if &room.game_id != g {
                continue;
            }
        }
        out.insert(
            sid.clone(),
            json!({ "room_name": room.room_name, "current": room.players.len(), "max": room.max }),
        );
    }
    Json(Value::Object(out))
}

/// Build the netplay router (socket.io relay + `/list`) over a bound listener.
/// Shared by the Tauri command and the `netplay_smoke` example.
fn build_app() -> Router {
    let rooms = Rooms::default();
    let (layer, io) = SocketIo::builder().with_state(rooms.clone()).build_layer();
    io.ns("/", on_connect);
    Router::new()
        .route("/list", get(list_handler))
        .with_state(rooms)
        .layer(layer)
        .layer(CorsLayer::permissive())
}

/// Run the server until the process exits — for standalone testing only.
pub async fn serve_forever(port: u16) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    axum::serve(listener, build_app()).await
}

// ---- Tauri commands ---------------------------------------------------------

#[derive(Default)]
pub struct NetState {
    inner: Mutex<Option<Running>>,
}

struct Running {
    port: u16,
    ip: String,
    shutdown: Option<oneshot::Sender<()>>,
    firewall_done: bool,
}

#[derive(Serialize, Clone)]
pub struct AddrInfo {
    ip: String,
    /// Network interface name (helps spot a VPN adapter like Hamachi / Radmin).
    name: String,
}

#[derive(Serialize, Clone)]
pub struct NetInfo {
    /// Primary LAN address other players type into "Подключиться".
    ip: String,
    port: u16,
    /// URL the host's own webview points EJS_netplayServer at.
    local_url: String,
    firewall: String,
    /// Every local IPv4 (physical LAN + VPN adapters), so the host can pick the
    /// right one — e.g. a Hamachi `25.x.x.x` when playing over a virtual LAN.
    addrs: Vec<AddrInfo>,
}

fn lan_ip() -> String {
    local_ip_address::local_ip()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|_| "127.0.0.1".to_string())
}

/// All non-loopback, non-link-local IPv4 addresses with their interface names.
fn list_local_ipv4() -> Vec<AddrInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            if let std::net::IpAddr::V4(v4) = ip {
                if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
                    continue;
                }
                if seen.insert(v4) {
                    out.push(AddrInfo {
                        ip: v4.to_string(),
                        name,
                    });
                }
            }
        }
    }
    out
}

/// Best-effort inbound firewall rule (needs elevation; may be blocked by GPO).
/// Returns a short human-readable status.
#[cfg(windows)]
fn ensure_firewall(port: u16) -> String {
    // Two inbound rules, added idempotently (removed-then-added) in ONE elevated
    // pass (one UAC prompt):
    //  1. TCP on the relay port — the socket.io room server (signaling + lockstep).
    //  2. UDP for the WebView2 runtime, LAN-scoped — WebRTC streaming carries BOTH
    //     video/audio (SRTP) and the input DataChannel (SCTP) over ephemeral UDP,
    //     bound by msedgewebview2.exe (NOT our exe), so a port/app rule on our
    //     process wouldn't cover it. RemoteAddress LocalSubnet keeps it LAN-only.
    // Delivered via a temp .ps1 in the user's own %TEMP% (not world-writable),
    // elevated with -File, to avoid nested-quoting hell for the Get-ChildItem glob.
    // The native lockstep host binds this TCP port (see psx::netlock); open it so
    // a second machine can connect. Kept in sync with netlock::DEFAULT_PORT.
    let lockstep_port = crate::psx::netlock::DEFAULT_PORT;
    let script = format!(
        "$ErrorActionPreference='SilentlyContinue'\r\n\
         $n1='MARIN Netplay (TCP {port})'\r\n\
         Remove-NetFirewallRule -DisplayName $n1\r\n\
         New-NetFirewallRule -DisplayName $n1 -Direction Inbound -Action Allow -Protocol TCP -LocalPort {port} -Profile Any | Out-Null\r\n\
         $n1b='MARIN Netplay lockstep (TCP {lockstep_port})'\r\n\
         Remove-NetFirewallRule -DisplayName $n1b\r\n\
         New-NetFirewallRule -DisplayName $n1b -Direction Inbound -Action Allow -Protocol TCP -LocalPort {lockstep_port} -Profile Any | Out-Null\r\n\
         $n2='MARIN WebRTC (UDP LAN)'\r\n\
         Remove-NetFirewallRule -DisplayName $n2\r\n\
         $exes = Get-ChildItem 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\*\\msedgewebview2.exe','C:\\Program Files\\Microsoft\\EdgeWebView\\Application\\*\\msedgewebview2.exe' | Select-Object -ExpandProperty FullName -Unique\r\n\
         foreach ($e in $exes) {{ New-NetFirewallRule -DisplayName $n2 -Direction Inbound -Action Allow -Protocol UDP -Program $e -Profile Any -RemoteAddress LocalSubnet | Out-Null }}\r\n"
    );

    let mut path = std::env::temp_dir();
    path.push(format!("marin_fw_{}.ps1", std::process::id()));
    if std::fs::write(&path, script).is_err() {
        return "Не удалось подготовить правило брандмауэра".to_string();
    }
    let path_str = path.to_string_lossy().replace('\'', "''");
    let outer = format!(
        "Start-Process -FilePath powershell -Verb RunAs -WindowStyle Hidden -ArgumentList \
         @('-NoProfile','-ExecutionPolicy','Bypass','-File','{path_str}')"
    );
    match std::process::Command::new("powershell")
        .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &outer])
        .spawn()
    {
        Ok(_) => "Запрошены правила брандмауэра TCP+UDP (подтвердите UAC)".to_string(),
        Err(e) => format!("Не удалось добавить правила брандмауэра: {e}"),
    }
}

#[cfg(not(windows))]
fn ensure_firewall(_port: u16) -> String {
    "Правило брандмауэра не требуется".to_string()
}

#[tauri::command]
pub fn netplay_start(
    state: TauriState<'_, NetState>,
    port: Option<u16>,
    add_firewall: Option<bool>,
) -> Result<NetInfo, String> {
    let port = port.unwrap_or(DEFAULT_PORT);
    let mut guard = state.inner.lock().unwrap();

    // Already running: just hand back the current info.
    if let Some(run) = guard.as_ref() {
        return Ok(NetInfo {
            ip: run.ip.clone(),
            port: run.port,
            local_url: format!("http://127.0.0.1:{}", run.port),
            firewall: if run.firewall_done {
                "Правило брандмауэра уже добавлено".into()
            } else {
                "Сервер уже запущен".into()
            },
            addrs: list_local_ipv4(),
        });
    }

    // Bind synchronously so a busy port surfaces as an error right away.
    let listener = tauri::async_runtime::block_on(async move {
        tokio::net::TcpListener::bind(("0.0.0.0", port)).await
    })
    .map_err(|e| format!("Не удалось открыть порт {port}: {e}"))?;

    let app = build_app();

    let (tx, rx) = oneshot::channel::<()>();
    tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });

    let mut firewall = "Правило брандмауэра не добавлялось".to_string();
    let mut firewall_done = false;
    if add_firewall.unwrap_or(false) {
        firewall = ensure_firewall(port);
        firewall_done = true;
    }

    let ip = lan_ip();
    *guard = Some(Running {
        port,
        ip: ip.clone(),
        shutdown: Some(tx),
        firewall_done,
    });

    Ok(NetInfo {
        ip,
        port,
        local_url: format!("http://127.0.0.1:{port}"),
        firewall,
        addrs: list_local_ipv4(),
    })
}

#[tauri::command]
pub fn netplay_stop(state: TauriState<'_, NetState>) -> Result<(), String> {
    if let Some(mut run) = state.inner.lock().unwrap().take() {
        if let Some(tx) = run.shutdown.take() {
            let _ = tx.send(());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn netplay_status(state: TauriState<'_, NetState>) -> Option<NetInfo> {
    state.inner.lock().unwrap().as_ref().map(|run| NetInfo {
        ip: run.ip.clone(),
        port: run.port,
        local_url: format!("http://127.0.0.1:{}", run.port),
        firewall: String::new(),
        addrs: list_local_ipv4(),
    })
}

#[tauri::command]
pub fn get_lan_ip() -> String {
    lan_ip()
}
