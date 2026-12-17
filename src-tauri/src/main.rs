// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Redirect the process's STDERR to <exe_dir>/marin.log BEFORE anything else
/// runs, so every `eprintln!` in the app (Tauri init, psx game thread, cpal
/// audio errors) ends up in a file the user can share. Release builds are a
/// "windows" subsystem — stderr is disconnected — otherwise those logs go
/// nowhere. Debug builds keep the terminal (they have a console attached).
///
/// Runs as the very first statement of `main()` and must precede any Rust
/// code that touches `io::stderr()`, because Windows Rust caches the raw
/// handle nowhere but reads it via `GetStdHandle(STD_ERROR_HANDLE)` on each
/// write — swapping it here means every later write lands in the file.
#[cfg(all(windows, not(debug_assertions)))]
fn redirect_stderr_to_log_file() {
    use std::fs::OpenOptions;
    use std::os::windows::io::IntoRawHandle;

    let Ok(exe) = std::env::current_exe() else { return };
    let Some(dir) = exe.parent() else { return };
    let path = dir.join("marin.log");
    let Ok(file) = OpenOptions::new().create(true).write(true).truncate(true).open(&path) else { return };
    let handle = file.into_raw_handle();

    extern "system" {
        fn SetStdHandle(nStdHandle: u32, hHandle: *mut std::ffi::c_void) -> i32;
    }
    const STD_ERROR_HANDLE: u32 = 0xFFFFFFF4; // -12 as u32
    unsafe { SetStdHandle(STD_ERROR_HANDLE, handle as *mut std::ffi::c_void) };
}

fn main() {
    #[cfg(all(windows, not(debug_assertions)))]
    redirect_stderr_to_log_file();
    seg_emulator_lib::run()
}
