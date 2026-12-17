// Custom window controls for the frameless (decorations:false) window.
const appWindow = window.__TAURI__?.window?.getCurrentWindow?.();

function wire() {
  document.querySelectorAll('[data-win]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!appWindow) return;
      try {
        switch (btn.dataset.win) {
          case 'min': await appWindow.minimize(); break;
          case 'max':
            if (await appWindow.isMaximized()) await appWindow.unmaximize();
            else await appWindow.maximize();
            break;
          case 'close': await appWindow.close(); break;
        }
      } catch (err) { console.error('window control failed', err); }
    });
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', wire);
} else {
  wire();
}
