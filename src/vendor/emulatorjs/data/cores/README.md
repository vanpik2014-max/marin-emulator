# WASM-ядра EmulatorJS (не входят в исходники)

Сюда EmulatorJS подгружает скомпилированные под WebAssembly ядра эмуляции
(файлы вида `<ядро>-wasm.data` и `<ядро>-legacy-wasm.data`). Это отдельные
проекты libretro, а не исходный код MARIN, поэтому в публичную выгрузку они
не включены.

Взять их можно из официальной сборки EmulatorJS (каталог `data/cores/`):

- CDN:  <https://cdn.emulatorjs.org/stable/data/cores/>
- Репозиторий: <https://github.com/EmulatorJS/EmulatorJS>

Положи нужные `*.data` в эту папку рядом с `../loader.js`. Список
использованных ядер и их лицензии — в корневом `THIRD-PARTY-LICENSES.md`.
