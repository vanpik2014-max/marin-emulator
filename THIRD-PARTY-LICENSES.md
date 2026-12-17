# Third-Party Licenses

MARIN is a native shell (Tauri + Rust) around **EmulatorJS** and a set of
**libretro** emulation cores. This file lists every third-party component
that is bundled into the MARIN distribution and its license. Verified
2026-07-09.

> **MARIN ships no game ROMs and no console BIOS/firmware.** It only opens
> files the user already has on disk. Do not add ROM or BIOS files to any
> release.

---

## ⚠️ Non-commercial restriction (read this before distributing)

Three bundled cores are licensed for **non-commercial use only**:
**snes9x**, **Genesis Plus GX**, and **PicoDrive**. Therefore the MARIN
distribution **as bundled** may be shared **free of charge only** — it must
**not be sold** or included in a paid product. If you ever want to sell
MARIN, you must first remove these three cores (which drops SNES, Sega
Genesis/Mega Drive, Master System via Genesis Plus GX, Game Gear via
Genesis Plus GX, and 32X support unless replaced).

---

## EmulatorJS

| | |
|---|---|
| Component | EmulatorJS **4.2.3** |
| Location | `src/vendor/emulatorjs/` |
| License | **GPL-3.0** (see `LICENSE` at repo root) |
| Copyright | © 2022–2024 Ethan O'Brien |
| Upstream | https://github.com/EmulatorJS/EmulatorJS |

**Modifications by MARIN** (GPL-3.0 §5a — modifications must be marked):
the vendored `src/vendor/emulatorjs/data/emulator.min.js` was patched to
(1) disable the startup update/version-check network request
(`checkForUpdates` early-return) so the app makes zero network calls, and
(2) wrap settings-section header strings in `localization(...)`. See
`src/vendor/emulatorjs/MARIN-CHANGES.md`.

---

## Picture filters (GLSL shaders)

Most of the filters MARIN offers are the ones EmulatorJS already embeds in
`emulator.min.js` and are covered by its entry above. The rest are vendored
separately, verbatim from libretro's shader collection
(https://github.com/libretro/glsl-shaders):

| Shader (file) | Shown in MARIN as | License | Copyright |
|---|---|---|---|
| `sharp-bilinear-simple.glsl` | «Ровные пиксели» | Public domain | rsn8887 (based on TheMaister) |
| `xbr-lv2.glsl` | «xBR lv2» | MIT | © 2011–2016 Hyllian (sergiogdb@gmail.com) |
| `scalefx-pass0.glsl` … `scalefx-pass4.glsl` | «ScaleFX» | MIT | © 2016 Sp00kyFox (ScaleFX@web.de) |
| `super-xbr-pass0.glsl`, `super-xbr-pass1.glsl` | «Super xBR» | MIT | © 2015 Hyllian (sergiogdb@gmail.com) |
| `custom-jinc2-sharper.glsl` | «Super xBR» (last pass) | GPL-2.0-or-later | © 2011–2014 Hyllian/Jararaca (sergiogdb@gmail.com) |

All of them live in `src/vendor/shaders/` with their original headers and
license notices intact, and are unmodified. `custom-jinc2-sharper.glsl` is the
only one that is not permissive: GPL-2.0-**or-later** allows it to be used under
GPL-3.0, which is MARIN's own license, so the combination is fine — but it does
mean that pass cannot be relicensed more loosely than the app itself.

The last three rows are MULTI-PASS: upstream ships them as a `.glslp` preset
naming several files, and MARIN's own renderer (`src/psx-video.js`) runs them
pass by pass through its framebuffers. The pass list, the per-pass scale and
which passes need a floating-point buffer are transcribed from upstream's preset
into the `CHAINS` table in `src/shaders.js` — the `.glslp` files themselves are
not vendored, since nothing here reads that format. For the single-pass two,
MARIN supplies its own one-line `.glslp` presets (also in `src/shaders.js`)
purely because EmulatorJS writes shader resources into a flat directory, so
upstream's `shaders/…` path prefix cannot be used as-is.

The same directory also holds EmulatorJS' own shader collection unpacked into
files (`tools/extract-ejs-shaders.mjs` decodes them out of `emulator.min.js`
byte-for-byte, and `manifest.json` indexes the result). That is a repackaging of
material already covered by the EmulatorJS entry above, not a new dependency —
MARIN's native PS1 renderer compiles GLSL itself and needs files rather than
base64 blobs. Each file keeps the copyright and license header its author wrote
(the collection is a mix of GPL, MIT and public-domain shaders from
libretro's `common-shaders` / `glsl-shaders`).

---

## Emulation cores (libretro)

Two flavours ship with MARIN:

- **WebAssembly cores** — WASM builds loaded by EmulatorJS, shipped under
  `src/vendor/emulatorjs/data/cores/`. Used for every system except PSX.
- **Native cores** — Windows DLLs bundled by the installer into
  `resources/` next to `MARIN.exe`, loaded by MARIN's Rust backend
  through `libloading`. Currently just SwanStation (native PSX).

| Core (file) | Flavour | System(s) in MARIN | License | Upstream |
|---|---|---|---|---|
| `fceumm` | WASM | NES | GPLv2 | https://github.com/libretro/libretro-fceumm |
| `gambatte` | WASM | Game Boy / Color | GPLv2 | https://github.com/libretro/gambatte-libretro |
| `mgba` | WASM | Game Boy Advance | MPL-2.0 | https://github.com/libretro/mgba |
| `mupen64plus_next` | WASM | Nintendo 64 | GPLv3 | https://github.com/libretro/mupen64plus-libretro-nx |
| `snes9x` | WASM | SNES | **Non-commercial** | https://github.com/snes9xgit/snes9x |
| `genesis_plus_gx` | WASM | Genesis / Mega Drive, Master System, Game Gear | **Non-commercial** | https://github.com/libretro/Genesis-Plus-GX |
| `picodrive` | WASM | Sega 32X | **Non-commercial** | https://github.com/libretro/picodrive |
| `smsplus` | WASM | Master System / Game Gear (SMS Plus GX) | GPLv2 | https://github.com/libretro/smsplus-gx |
| `pcsx_rearmed` | WASM | Sony PlayStation (fallback / web build) | GPLv2+ | https://github.com/libretro/pcsx_rearmed |
| `swanstation_libretro.dll` | Native | Sony PlayStation (default on Windows) | **GPL-3.0** | https://github.com/libretro/swanstation |

Notes:
- The "Non-commercial" cores use custom licenses (snes9x license;
  Genesis Plus GX `LICENSE.txt`; PicoDrive `COPYING`) that permit free
  redistribution but forbid commercial use. Read each upstream license
  file for exact terms.
- GPLv2/GPLv3 cores require that their corresponding source be made
  available to recipients. The source lives in the upstream repos linked
  above (the bundled cores are unmodified libretro builds); keep these
  links in the release so users can obtain the source.
- **SwanStation** is bundled unmodified from libretro's nightly
  buildbot (`https://buildbot.libretro.com/nightly/windows/x86_64/latest/swanstation_libretro.dll.zip`).
  GPL-3.0 is compatible with MARIN's own GPL-3.0 license. Keep the
  upstream link in the release so users can obtain the corresponding
  source.
- Both PSX cores (`pcsx_rearmed`, `swanstation_libretro.dll`) require a
  PlayStation BIOS ROM (e.g. `SCPH5501.BIN` / `SCPH1001.BIN`) at
  runtime. MARIN does **not** ship a BIOS — the PlayStation BIOS is
  proprietary firmware owned by Sony Interactive Entertainment and its
  redistribution is prohibited. Users must supply their own copy (dumped
  from a console they own, or otherwise legally obtained); MARIN prompts
  for the file on the first PS1 launch and stores it locally.

---

## Cheat database (libretro-database)

| | |
|---|---|
| Component | libretro-database — `cht/` cheat collection |
| Location | `src/cheatdb/*.json.gz` (generated) |
| License | **CC-BY-SA-4.0** |
| Copyright | © libretro contributors |
| Upstream | https://github.com/libretro/libretro-database |

MARIN bundles the RetroArch cheat-code collection so the cheat panel can
offer ready-made codes (12 564 games / 422 120 codes across the nine
supported systems). `tools/build-cheatdb.mjs` converts the upstream `.cht`
files into one gzipped JSON per system; the codes themselves are
reproduced verbatim, only reformatted.

It has a second consumer: `src/rumble-mem.js` reads the same files for the
RAM addresses inside them (codes of the form `AAAA:VV`, whose labels name
what the address holds) and watches a health or lives counter so the pad
can respond to damage. That is a new *use* of the data, not a new copy of
it — nothing is extracted into a separate shipped file, and CC-BY-SA-4.0
places no restriction on the field of use.

**Attribution and share-alike are required.** CC-BY-SA-4.0 is one-way
compatible with GPL-3.0, so bundling it in MARIN is fine, but note:

- The database stays under **CC-BY-SA-4.0** — it is *not* relicensed to
  GPL-3.0 by being shipped here. Keep it in its own `src/cheatdb/`
  directory, keep this attribution in the release, and license any
  modified/extended database under CC-BY-SA-4.0.
- This is data distributed *alongside* MARIN, not a derivative of it.

To rebuild (see the header of `tools/build-cheatdb.mjs` for the exact
sparse-checkout invocation — some libretro folders contain file names
Windows rejects and must be excluded):

```
node tools/build-cheatdb.mjs <path-to-libretro-database>/cht
```

---

## Native backend (Rust crates)

MARIN's Tauri/Rust backend depends on permissively licensed crates
(MIT and/or Apache-2.0). Principal ones:

| Crate | License | Purpose |
|---|---|---|
| tauri | MIT OR Apache-2.0 | app framework / WebView2 host |
| socketioxide | MIT | native Socket.IO relay for LAN netplay |
| axum | MIT | HTTP layer for the netplay `/list` endpoint |
| tokio | MIT | async runtime |
| local-ip-address | MIT OR Apache-2.0 | enumerate local IPv4 for netplay |
| rfd | MIT | native "open ROMs" file dialog |
| windows | MIT OR Apache-2.0 | Win32 bindings — WGL context for the PS1 hardware renderer, HID rumble |

The complete, authoritative dependency tree with exact versions is in
`src-tauri/Cargo.lock`. To regenerate a full crate-by-crate license
report, run `cargo install cargo-about` then
`cargo about generate about.hbs` in `src-tauri/`.

---

*This file is informational and not legal advice. If in doubt about a
particular use (especially commercial), consult the upstream license
files linked above.*
