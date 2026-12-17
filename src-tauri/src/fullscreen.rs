//! Fullscreen that actually covers the screen when the window was maximized.
//!
//! MARIN's window is undecorated, so tao fakes the whole frame in WM_NCCALCSIZE
//! — and that handler has one branch it never exempts fullscreen from: while
//! `GetWindowPlacement` reports the window as maximized it forces the client
//! area to the monitor's WORK area, "so a maximized borderless window doesn't
//! cover the taskbar". Going fullscreen (tao's `set_fullscreen`) resizes the
//! window to the full monitor and strips WS_OVERLAPPEDWINDOW, but it leaves
//! WS_MAXIMIZE and the maximized placement alone — so the client area, and with
//! it the WebView2 child, stays exactly one taskbar shorter than the window.
//! The page renders into that short client rect and the strip the window covers
//! below it is painted by nobody: the black band under the game that only ever
//! shows up when the window was maximized BEFORE the game went fullscreen.
//!
//! The fix is to take the window out of the maximized STATE without moving it:
//! its restored bounds are rewritten to the monitor rect it already occupies, so
//! SW_SHOWNORMAL is invisible on screen, and WM_NCCALCSIZE then hands the strip
//! back to the client area. tao's own saved placement — captured before any of
//! this runs — still holds the real restore rect and the maximized showCmd, and
//! that is what it puts back when fullscreen ends, so leaving fullscreen still
//! returns a properly maximized window with the user's restore size intact.

use std::time::Duration;

use tauri::{AppHandle, Manager};

/// How long to keep watching for the window to actually turn fullscreen.
/// WebView2 fires the page's `fullscreenchange` first and asks the host to go
/// fullscreen after, so the first look is normally too early.
const POLL_STEP: Duration = Duration::from_millis(25);
const POLL_TRIES: u32 = 60;

/// Called by the player the moment it enters fullscreen (`fullscreenchange`).
#[tauri::command]
pub async fn unclamp_fullscreen(app: AppHandle) {
    let mut fixed = false;
    for _ in 0..POLL_TRIES {
        match unclamp_once(&app).await {
            // Fullscreen hasn't landed yet — keep watching.
            None => {}
            Some(applied) => {
                // One extra pass after a fix: tao posts its own fullscreen
                // SetWindowPos with SWP_ASYNCWINDOWPOS, so it can land after
                // ours and is worth re-checking once.
                if fixed || !applied {
                    return;
                }
                fixed = true;
            }
        }
        tokio::time::sleep(POLL_STEP).await;
    }
}

/// Runs one attempt on the UI thread — window state is only safe to poke from
/// the thread that owns the window.
async fn unclamp_once(app: &AppHandle) -> Option<bool> {
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(try_unclamp(&handle));
    })
    .ok()?;
    rx.recv_timeout(Duration::from_secs(1)).ok().flatten()
}

/// `None` — not fullscreen (yet). `Some(true)` — the clamp was undone.
/// `Some(false)` — fullscreen with nothing to fix.
#[cfg(windows)]
fn try_unclamp(app: &AppHandle) -> Option<bool> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongW, GetWindowPlacement, SetWindowPlacement, SetWindowPos, GWL_STYLE,
        SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOZORDER, SW_SHOWMAXIMIZED, SW_SHOWNORMAL,
        WINDOWPLACEMENT, WS_CAPTION,
    };

    // Tauri hands back an HWND from whichever `windows` version it links against;
    // go through the raw handle so this doesn't depend on the two matching.
    let raw = app.get_webview_window("main")?.hwnd().ok()?.0 as isize;
    let hwnd = HWND(raw as *mut _);

    unsafe {
        // An undecorated window still carries WS_CAPTION — the missing frame is
        // an NCCALCSIZE trick, not a style. tao drops WS_OVERLAPPEDWINDOW (and
        // with it the caption bits) exactly when it switches to fullscreen, so
        // no caption means fullscreen has landed.
        if GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_CAPTION.0 != 0 {
            return None;
        }

        let mut placement = WINDOWPLACEMENT {
            length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
            ..Default::default()
        };
        if GetWindowPlacement(hwnd, &mut placement).is_err()
            || placement.showCmd != SW_SHOWMAXIMIZED.0 as u32
        {
            // Fullscreen from a normal window — never clamped in the first place.
            return Some(false);
        }

        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if !GetMonitorInfoW(
            MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
            &mut info,
        )
        .as_bool()
        {
            return Some(false);
        }
        let full = info.rcMonitor;

        // Restored bounds = the monitor we already fill, so dropping the
        // maximized state moves nothing the player can see. (rcNormalPosition is
        // documented as workspace-relative; the SetWindowPos below states the
        // position in plain screen coordinates anyway, so any offset is moot.)
        placement.showCmd = SW_SHOWNORMAL.0 as u32;
        placement.rcNormalPosition = full;
        let _ = SetWindowPlacement(hwnd, &placement);
        // SWP_FRAMECHANGED is the point of this call: it re-runs WM_NCCALCSIZE,
        // which now yields the whole monitor as client area, and the WM_SIZE that
        // follows is what stretches the WebView2 child over the black strip.
        let _ = SetWindowPos(
            hwnd,
            None,
            full.left,
            full.top,
            full.right - full.left,
            full.bottom - full.top,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
        Some(true)
    }
}

#[cfg(not(windows))]
fn try_unclamp(_app: &AppHandle) -> Option<bool> {
    Some(false) // nothing clamps the client area anywhere else
}
