fn main() {
    // Self-update is compiled out when MARIN_NO_UPDATER is set — see
    // updater_disabled() in src/updater.rs. Cargo only reacts to an env var it
    // was told to watch: without this line, flipping the flag would reuse the
    // cached crate and quietly ship a build with the opposite behaviour.
    println!("cargo:rerun-if-env-changed=MARIN_NO_UPDATER");
    tauri_build::build()
}
