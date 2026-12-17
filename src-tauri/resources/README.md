# Нативные ядра эмуляции (не входят в исходники)

В этой папке при сборке должны лежать три libretro-ядра, которые
`tauri.conf.json` встраивает в приложение как ресурсы:

- `fceumm_libretro.dll` — NES (ядро FCEUmm)
- `genesis_plus_gx_libretro.dll` — Sega Genesis / Mega Drive и др.
- `swanstation_libretro.dll` — Sony PlayStation

Это отдельные проекты libretro (GPL-2.0+/GPL-3.0), они **не** являются частью
исходного кода MARIN и в эту публичную выгрузку не включены. Скачай готовые
сборки под Windows x86_64 с официального билдбота libretro:

<https://buildbot.libretro.com/nightly/windows/x86_64/latest/>

Файлы там лежат в виде `<имя>_libretro.dll.zip` — распакуй и положи сюда под
именами выше. Лицензии и первоисточники ядер перечислены в
`../../THIRD-PARTY-LICENSES.md`.
