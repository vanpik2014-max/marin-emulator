// Library-side LAN netplay controls: "Создать сервер" / "Подключиться".
// Stores the host/client role under `seg.netplay`; player.js reads it and routes
// supported consoles (NES, Sega Genesis) to the native deterministic-lockstep
// host (src-tauri/src/psx/). The host also starts the small relay server — it
// conveniently opens the firewall and reports the LAN IP — but the native path
// connects peer-to-peer over its own TCP port (see psx::netlock).

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;
const KEY = 'seg.netplay';
const RECENTS_KEY = 'seg.netplay.recents'; // last host addresses the client used, persists
// A live client link for THIS app session. sessionStorage dies with the process,
// so the host address carries across the return to the library between games, yet
// a fresh launch still starts OFF (see the launch block at the bottom).
const CLIENT_LIVE_KEY = 'seg.netplay.clientLive';
const MAX_RECENTS = 6;
const PORT = 7777;

const modal = document.getElementById('netModal');
const statusEl = document.getElementById('netStatus');
const hostInput = document.getElementById('netHost');
const offBtn = document.getElementById('netOff');
const recentsEl = document.getElementById('netRecents');

function getCfg() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; }
}
function setCfg(c) {
  if (c) {
    localStorage.setItem(KEY, JSON.stringify(c));
    // A client config just remembers which host to dial — stash the URL so it
    // survives the return to the library between games. Switching to host clears
    // it (the host case is re-derived from netplay_status instead).
    if (c.mode === 'client' && c.url) sessionStorage.setItem(CLIENT_LIVE_KEY, c.url);
    else if (c.mode === 'host') sessionStorage.removeItem(CLIENT_LIVE_KEY);
  } else {
    localStorage.removeItem(KEY);
  }
  refresh();
}

function open() { modal.hidden = false; refresh(); }
function close() { modal.hidden = true; }

function addrRows(c) {
  const list = (c.addrs && c.addrs.length) ? c.addrs : (c.share ? [{ ip: c.share.split(':')[0], name: '' }] : []);
  if (!list.length) return `<code>${(c.share || '?').split(':')[0]}</code>`;
  return list.map((a) => `<div class="net-addr"><code>${a.ip}</code>${a.name ? `<span class="net-if">${a.name}</span>` : ''}</div>`).join('');
}

function refresh() {
  const c = getCfg();
  if (c && c.mode === 'host') {
    statusEl.hidden = false;
    statusEl.innerHTML = `✅ <b>Сервер запущен.</b> Продиктуй второму игроку один из адресов (для Hamachi/VPN — с адаптера VPN):${addrRows(c)}`
      + (c.firewall ? `<div class="net-fw">🛡 ${c.firewall}</div>` : '');
    offBtn.hidden = false;
  } else if (c && c.mode === 'client') {
    statusEl.hidden = false;
    statusEl.innerHTML = `✅ <b>Подключение настроено</b> к <code>${c.url.replace(/^https?:\/\//, '').replace(/:\d+$/, '')}</code>. Запусти ту же игру.`;
    offBtn.hidden = false;
  } else {
    statusEl.hidden = true;
    statusEl.textContent = '';
    offBtn.hidden = true;
  }
}

async function create() {
  if (!invoke) { alert('Доступно только в приложении.'); return; }
  statusEl.hidden = false;
  statusEl.textContent = 'Запускаю сервер…';
  try {
    const info = await invoke('netplay_start', { port: PORT, addFirewall: true });
    setCfg({ mode: 'host', url: info.local_url, port: info.port, addrs: info.addrs, share: `${info.ip}:${info.port}`, firewall: info.firewall });
  } catch (e) {
    statusEl.hidden = false;
    statusEl.innerHTML = `⚠️ ${e}`;
  }
}

function connect() { submitConnect(hostInput.value); }

function submitConnect(raw) {
  let v = String(raw).trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!v) { hostInput.focus(); return; }
  addRecent(v);
  if (!/:\d+$/.test(v)) v += ':' + PORT;
  setCfg({ mode: 'client', url: `http://${v}` });
}

// ---- recent host addresses (client-side; persists across launches) ------------
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function getRecents() {
  try { const a = JSON.parse(localStorage.getItem(RECENTS_KEY)); return Array.isArray(a) ? a : []; } catch { return []; }
}
function saveRecents(a) { localStorage.setItem(RECENTS_KEY, JSON.stringify(a.slice(0, MAX_RECENTS))); }
function addRecent(v) {
  v = v.replace(new RegExp(':' + PORT + '$'), ''); // hide default port for a tidy list
  if (!v) return;
  const a = getRecents().filter((x) => x.toLowerCase() !== v.toLowerCase());
  a.unshift(v);
  saveRecents(a);
  renderRecents();
}
function removeRecent(v) {
  saveRecents(getRecents().filter((x) => x !== v));
  renderRecents();
}
function renderRecents() {
  if (!recentsEl) return;
  const a = getRecents();
  if (!a.length) { recentsEl.hidden = true; recentsEl.innerHTML = ''; return; }
  recentsEl.hidden = false;
  recentsEl.innerHTML = '<span class="net-recent-lbl">Недавние:</span>' + a.map((ip) => {
    const e = escapeHtml(ip);
    return `<span class="net-recent"><span class="net-recent-ip" data-ip="${e}" role="button" tabindex="0" title="Подключиться к ${e}">${e}</span>`
      + `<button class="net-recent-del" data-del="${e}" aria-label="Убрать из списка" title="Убрать из списка">×</button></span>`;
  }).join('');
}
if (recentsEl) {
  recentsEl.addEventListener('click', (e) => {
    const del = e.target.closest('.net-recent-del');
    if (del) { removeRecent(del.dataset.del); return; }
    const ip = e.target.closest('.net-recent-ip');
    if (ip) { hostInput.value = ip.dataset.ip; submitConnect(ip.dataset.ip); }
  });
  recentsEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const ip = e.target.closest('.net-recent-ip');
    if (ip) { e.preventDefault(); hostInput.value = ip.dataset.ip; submitConnect(ip.dataset.ip); }
  });
}
renderRecents();

async function off() {
  const c = getCfg();
  if (c && c.mode === 'host' && invoke) {
    try { await invoke('netplay_stop'); } catch { /* ignore */ }
  }
  sessionStorage.removeItem(CLIENT_LIVE_KEY); // explicit off — don't auto-restore next game
  setCfg(null);
}

// The toolbar "Сетевая игра" button opens the modal (replaces the old hidden
// Shift+G entry point).
const netBtn = document.getElementById('netBtn');
if (netBtn) netBtn.onclick = () => (modal.hidden ? open() : close());

document.getElementById('netClose').onclick = close;
document.getElementById('netCreate').onclick = create;
document.getElementById('netConnect').onclick = connect;
hostInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
offBtn.onclick = off;
modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) close(); });

// Netplay always starts OFF on a FRESH process: it has no relay server and no
// live client link, so any localStorage state is stale. Within one app session
// it carries across the return to the library between games, from two signals:
//  - HOST: a relay server genuinely still running in THIS process (netplay_status).
//  - CLIENT: the host address stashed in sessionStorage (dies with the process),
//    restored only when we're not hosting.
if (invoke) {
  const clientUrl = sessionStorage.getItem(CLIENT_LIVE_KEY);
  const restoreClient = () => { if (clientUrl) setCfg({ mode: 'client', url: clientUrl }); };
  setCfg(null);
  invoke('netplay_status').then((info) => {
    if (info) setCfg({ mode: 'host', url: info.local_url, port: info.port, addrs: info.addrs, share: `${info.ip}:${info.port}`, firewall: '' });
    else restoreClient();
  }).catch(restoreClient);
} else {
  setCfg(null);
}

refresh();
