// Startup update check.
//
// Deliberately quiet: the check runs in the background a few seconds after the
// window is up, and a failure (offline, bucket down, malformed manifest) leaves
// no trace beyond a console line. Someone who launched the app to play a game
// should never be shown a dialog about our web server.

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : null;
const listen = tauri && tauri.event ? tauri.event.listen : null;

/** Version the user explicitly asked us to stop nagging about. */
const SKIP_KEY = 'marin.update.skip';
/** Delay before checking, so the library finishes rendering first. */
const CHECK_DELAY_MS = 3000;

const el = {
  modal: document.getElementById('updModal'),
  close: document.getElementById('updClose'),
  version: document.getElementById('updVersion'),
  notes: document.getElementById('updNotes'),
  error: document.getElementById('updError'),
  progress: document.getElementById('updProgress'),
  bar: document.getElementById('updBar'),
  status: document.getElementById('updStatus'),
  actions: document.getElementById('updActions'),
  install: document.getElementById('updInstall'),
  later: document.getElementById('updLater'),
  skip: document.getElementById('updSkip'),
};

/** @type {any} */
let pending = null;
let installing = false;

function fmtSize(bytes) {
  if (!bytes) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} ГБ` : `${mb.toFixed(1)} МБ`;
}

function close() {
  if (installing) return; // closing mid-download would orphan the installer
  el.modal.hidden = true;
}

function show(info) {
  pending = info;
  el.version.textContent = `${info.current} → ${info.version}`;
  el.notes.textContent = info.notes || '';
  el.notes.hidden = !info.notes;
  el.error.hidden = true;
  el.progress.hidden = true;
  el.actions.hidden = false;
  el.modal.hidden = false;
}

function fail(message) {
  installing = false;
  el.error.textContent = message;
  el.error.hidden = false;
  el.progress.hidden = true;
  el.actions.hidden = false;
  el.install.disabled = false;
  el.install.textContent = 'Повторить';
}

async function install() {
  if (!pending || installing) return;
  installing = true;
  el.error.hidden = true;
  el.actions.hidden = true;
  el.progress.hidden = false;
  el.bar.style.width = '0%';
  el.status.textContent = 'Загрузка…';

  try {
    // Resolves only if something went wrong: on success the backend launches
    // the installer and exits the process out from under us.
    await invoke('install_update', { info: pending });
  } catch (e) {
    fail(String(e));
  }
}

async function check() {
  if (!invoke) return;
  let info = null;
  try {
    info = await invoke('check_update');
  } catch (e) {
    console.warn('Проверка обновлений не удалась:', e);
    return;
  }
  if (!info) return;
  if (localStorage.getItem(SKIP_KEY) === info.version) return;
  show(info);
}

if (el.modal) {
  el.close.addEventListener('click', close);
  el.later.addEventListener('click', close);
  el.skip.addEventListener('click', () => {
    if (pending) localStorage.setItem(SKIP_KEY, pending.version);
    close();
  });
  el.install.addEventListener('click', install);
  el.modal.addEventListener('click', (e) => { if (e.target === el.modal) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.modal.hidden) close();
  });

  if (listen) {
    listen('update://progress', ({ payload }) => {
      const { downloaded, total } = payload;
      if (total > 0) {
        const pct = Math.min(100, (downloaded / total) * 100);
        el.bar.style.width = `${pct}%`;
        el.status.textContent = `${fmtSize(downloaded)} из ${fmtSize(total)} — ${pct.toFixed(0)}%`;
      } else {
        // No Content-Length: show motion without lying about how far along we are.
        el.bar.style.width = '100%';
        el.status.textContent = `Загружено ${fmtSize(downloaded)}`;
      }
    });
  }

  setTimeout(check, CHECK_DELAY_MS);
}
