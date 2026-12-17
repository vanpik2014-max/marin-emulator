# MARIN — Retro Emulator

**Десктопный эмулятор консолей Sega и Nintendo для Windows.**
Modern desktop emulator for Sega, Nintendo and Sony consoles — native Windows app on [Tauri](https://tauri.app) (Rust + WebView2) with [EmulatorJS](https://emulatorjs.org) (libretro) cores.

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)](https://www.microsoft.com/windows)
[![Tauri](https://img.shields.io/badge/tauri-2.0-FFC131?logo=tauri&logoColor=black)](https://tauri.app)
[![Rust](https://img.shields.io/badge/rust-stable-orange.svg)](https://www.rust-lang.org)

## Возможности

- 📚 Библиотека игр с обложками, поиском и фильтрами по консолям
- 🎮 Поддерживаемые системы: NES, SNES, N64, Game Boy / Color, GBA,
  Sega Genesis / Mega Drive, Master System, Game Gear, 32X, Sony PlayStation
- 💾 Сейв-стейты, перемотка, шейдеры (CRT-фильтры), геймпады — из коробки (UI EmulatorJS)
- 🌐 Игра по локальной сети (netplay): встроенный сервер «Создать / Подключиться», в т.ч. через Hamachi/Radmin VPN
- 🖥️ Нативное окно Windows, не браузер
- 🔒 ROM-файлы читаются локально с диска, никуда не отправляются
- 📴 Игра полностью офлайн: ядра вшиты, читы/хаки/шейдеры читаются с диска.
  В сеть приложение ходит только ради проверки обновлений (в сборке из этого
  репозитория её адрес — заглушка) и, если включён netplay, — до сервера
  в твоей локальной сети

> ⚠️ Приложение — это движок и оболочка. ROM-файлы игр в комплект не входят;
> используй образы игр, которыми владеешь легально. Ядра эмуляции работают
> полностью офлайн — интернет не требуется.

## Скачать

Сборки выкладываются в разделе **Releases** этого репозитория (ссылка
появится после первого релиза).

## Требования для разработки

- [Node.js](https://nodejs.org) 18+
- [Rust](https://rustup.rs) (toolchain `stable-x86_64-pc-windows-msvc`)
- Visual Studio C++ Build Tools (MSVC + Windows SDK)
- WebView2 Runtime (предустановлен в Windows 11)

## Сборка из исходников

```bash
npm install
npm run dev      # запуск в режиме разработки
npm run build    # сборка установщика (.msi / .exe)
```

Ядра NES и Mega Drive лежат рядом с `MARIN.exe` (`resources/` в установленной
версии), и нативный хост ищет их именно там. В собранной, но ещё не
установленной сборке этой папки нет — `cargo build` кладёт exe в
`src-tauri/target/release`, а ресурсы уезжают в установщик. Без них запуск
молча падает на встроенный движок, поэтому для локальных проверок положи
`src-tauri/resources/*.dll` в `src-tauri/target/release/resources/`.

## Ядра эмуляции

Ядра — это отдельные проекты libretro, они **не** являются частью исходного
кода MARIN и в репозиторий не включены. Что понадобится:

| Что | Куда класть | Откуда взять |
|---|---|---|
| `fceumm_libretro.dll` (NES), `genesis_plus_gx_libretro.dll` (Genesis/MS/GG), `swanstation_libretro.dll` (PS1) | `src-tauri/resources/` | [libretro buildbot](https://buildbot.libretro.com/nightly/windows/x86_64/latest/) |
| `<ядро>-wasm.data` для остальных систем (SNES, N64, GB, GBA, 32X, PS1-fallback) | `src/vendor/emulatorjs/data/cores/` | [EmulatorJS](https://github.com/EmulatorJS/EmulatorJS) или [CDN](https://cdn.emulatorjs.org/stable/data/cores/) |

Подробности — в [`src-tauri/resources/README.md`](src-tauri/resources/README.md)
и [`src/vendor/emulatorjs/data/cores/README.md`](src/vendor/emulatorjs/data/cores/README.md).
Полный список ядер и их лицензий — в
[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md).

## Самодоставление (updater)

`src-tauri/src/updater.rs` умеет проверять обновления и ставить новую версию
по HTTPS-манифесту. В **этом** репозитории адрес — заглушка
(`https://updates.example.com/update.xml`): чтобы собрать рабочее обновление,
пропиши свой сервер в `DEFAULT_MANIFEST_URL` (или задай переменную окружения
`MARIN_UPDATE_URL` на запуске). Чтобы приложение вообще не ходило в сеть,
собери его с `MARIN_NO_UPDATER=1` — тогда проверка обновлений не компилируется.

## Структура

```
src/            фронтенд (библиотека + хост эмулятора)
  index.html    экран библиотеки
  player.html   экран запуска игры (EmulatorJS)
  app.js        логика библиотеки
  player.js     инициализация ядра эмулятора
  systems.js    метаданные консолей и маппинг ядер
src-tauri/      нативный бэкенд на Rust (выбор и чтение ROM-файлов)
```

## Лицензия

**GPL-3.0.** MARIN встраивает и модифицирует EmulatorJS (GPL-3.0), поэтому
и собственный код MARIN распространяется под GPL-3.0. Полный текст лицензии —
в файле [`LICENSE`](LICENSE).

**Copyright (C) 2026 MARIN contributors.** Программу можно свободно
использовать, изменять и распространять — при условии, что сохраняются эта
лицензия, уведомления об изменениях и текст GPL-3.0. Программа распространяется
«как есть», без гарантий пригодности.

Список всех вшитых компонентов и их лицензий — в
[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md). Правки вендорённого
EmulatorJS зафиксированы в
[`src/vendor/emulatorjs/MARIN-CHANGES.md`](src/vendor/emulatorjs/MARIN-CHANGES.md)
(требование GPL §5(a)); исходники самого EmulatorJS 4.2.3 доступны в
[upstream-репозитории](https://github.com/EmulatorJS/EmulatorJS).

> ⚠️ **Только бесплатное распространение.** Некоторые вшитые ядра
> (snes9x, Genesis Plus GX, PicoDrive) лицензированы для **некоммерческого**
> использования. MARIN можно свободно раздавать бесплатно, но **нельзя
> продавать** в текущей комплектации. Игровые ROM/BIOS в релиз не входят и
> входить не должны.

## Contributing

Issues и pull request'ы приветствуются. Перед правками посмотрите
`THIRD-PARTY-LICENSES.md` — часть кода пришла из EmulatorJS, и её правки
нужно отмечать в `src/vendor/emulatorjs/MARIN-CHANGES.md`.

Эмуляторы сами по себе легальны; ответственность за наличие ROM-файлов у
пользователя лежит на пользователе.
