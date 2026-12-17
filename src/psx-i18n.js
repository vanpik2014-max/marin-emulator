// Russian labels for SwanStation core options. Keys / values are the strings
// the libretro core sends over SET_CORE_OPTIONS_V2_INTL — MARIN only touches
// what's presented in the UI, so anything unknown falls back to the core's
// English text. Growing this dictionary re-labels already-imported options
// with no migration.
//
// The `key` translations here are keyed by the libretro option key (stable
// across languages / core versions). Value labels are keyed by the raw value
// string ("Enabled", "Auto", "1x"…) so the same "Enabled" → "Включено" rule
// works across every option that uses it.

/** libretro key → Russian label (short, fits the ⚙ panel row). */
export const OPT_KEYS = {
  // ---- Console / BIOS ----
  'swanstation_BIOS_PatchFastBoot': 'Быстрая загрузка BIOS',
  'swanstation_BIOS_PatchTTYEnable': 'BIOS: включить TTY-лог',
  'swanstation_BIOS_PathNTSCJ': 'BIOS: путь NTSC-J',
  'swanstation_BIOS_PathNTSCU': 'BIOS: путь NTSC-U',
  'swanstation_BIOS_PathPAL': 'BIOS: путь PAL',
  'swanstation_Console_Region': 'Регион консоли',
  'swanstation_Console_Enable8MBRAM': 'Расширенная RAM 8 МБ (dev-консоль)',

  // ---- CPU ----
  'swanstation_CPU_ExecutionMode': 'Режим CPU',
  'swanstation_CPU_Overclock': 'Разгон CPU',
  'swanstation_CPU_RecompilerICache': 'Кэш инструкций (dynarec)',
  'swanstation_CPU_RecompilerBlockLinking': 'Связывание блоков (dynarec)',
  'swanstation_CPU_FastmemMode': 'Быстрый доступ к памяти (fastmem)',
  'swanstation_CPU_FastmemRewrite': 'Переписывание кода fastmem',

  // ---- Video / GPU ----
  'swanstation_GPU_Renderer': 'Рендерер',
  'swanstation_GPU_ResolutionScale': 'Внутреннее разрешение',
  'swanstation_GPU_MSAA': 'Сглаживание (MSAA)',
  'swanstation_GPU_TrueColor': 'Полный цвет (24 бита)',
  'swanstation_GPU_ScaledDithering': 'Масштабируемый дизеринг',
  'swanstation_GPU_DisableInterlacing': 'Отключить чересстрочность',
  'swanstation_GPU_ForceNTSCTimings': 'Принудительные NTSC-тайминги',
  'swanstation_GPU_ChromaSmoothing24Bit': 'Сглаживание цветности (24 бит)',
  'swanstation_GPU_DownsampleMode': 'Режим даунсэмплинга',
  'swanstation_GPU_PGXPEnable': 'PGXP: точная геометрия',
  'swanstation_GPU_PGXPCPU': 'PGXP: режим CPU',
  'swanstation_GPU_PGXPCulling': 'PGXP: отсечение',
  'swanstation_GPU_PGXPTextureCorrection': 'PGXP: коррекция текстур',
  'swanstation_GPU_PGXPColorCorrection': 'PGXP: коррекция цвета',
  'swanstation_GPU_PGXPVertexCache': 'PGXP: кэш вершин',
  'swanstation_GPU_PGXPPreserveProjFP': 'PGXP: сохранять проекцию',
  'swanstation_GPU_PGXPPreserveProjPrecision': 'PGXP: сохранять проекцию',
  'swanstation_GPU_PGXPDepthBuffer': 'PGXP: буфер глубины',
  'swanstation_GPU_PGXPDepthClearThreshold': 'PGXP: порог очистки буфера глубины',
  'swanstation_GPU_PGXPTolerance': 'PGXP: порог отклонения',
  'swanstation_GPU_TextureFilter': 'Фильтрация текстур',
  'swanstation_GPU_WidescreenHack': 'Широкий экран (16:9-хак)',
  'swanstation_GPU_UseSoftwareRendererForReadbacks': 'Читать GPU через софт-рендер',
  'swanstation_GPU_UseThread': 'Многопоточный рендер (софт)',
  'swanstation_GPU_ThreadedPresentation': 'Отдельный поток отображения',
  'swanstation_GPU_ShaderPrecompile': 'Прекомпиляция шейдеров',

  // ---- Display ----
  'swanstation_Display_AspectRatio': 'Соотношение сторон',
  'swanstation_Display_CropMode': 'Обрезка кадра',
  'swanstation_Display_LinearFiltering': 'Билинейный вывод',
  'swanstation_Display_IntegerScaling': 'Целочисленное масштабирование',
  'swanstation_Display_ShowOSDMessages': 'Показывать OSD-сообщения',
  'swanstation_Display_Force4_3For24Bit': 'Принудительно 4:3 для 24-битных сцен',
  'swanstation_Display_ActiveStartOffset': 'Смещение начала кадра',
  'swanstation_Display_ActiveEndOffset': 'Смещение конца кадра',
  'swanstation_Display_LineStartOffset': 'Смещение начальной линии',
  'swanstation_Display_LineEndOffset': 'Смещение конечной линии',
  'swanstation_Display_CustomAspectRatioNumerator': 'Свой аспект: числитель',
  'swanstation_Display_CustomAspectRatioDenominator': 'Свой аспект: знаменатель',

  // ---- CD-ROM ----
  'swanstation_CDROM_ReadThread': 'CD: отдельный поток чтения',
  'swanstation_CDROM_ReadaheadSectors': 'CD: секторов упреждающего чтения',
  'swanstation_CDROM_RegionCheck': 'Проверка региона диска',
  'swanstation_CDROM_LoadImageToRAM': 'Загружать образ в RAM',
  'swanstation_CDROM_LoadImagePatches': 'Автоприменение патчей (.ppf)',
  'swanstation_CDROM_MuteCDAudio': 'Заглушить CD-аудио',
  'swanstation_CDROM_ReadSpeedup': 'Ускорение чтения',
  'swanstation_CDROM_SeekSpeedup': 'Ускорение поиска',
  'swanstation_CDROM_PreCacheCHD': 'Пре-кеш CHD',

  // ---- Audio ----
  'swanstation_Audio_FastHook': 'Быстрая передача звука (по кадру)',
  'swanstation_Audio_Backend': 'Аудио-бэкенд',
  'swanstation_Audio_ResamplingMode': 'Ресемплинг звука',
  'swanstation_Audio_BufferSize': 'Размер буфера',
  'swanstation_Audio_OutputMuted': 'Полная тишина',

  // ---- Controllers (общие) ----
  'swanstation_Controller': 'Тип контроллера',
  'swanstation_Controller_AnalogCombo': 'Комбо переключения Analog',
  'swanstation_Controller_EnableRumble': 'Включить вибрацию',
  'swanstation_Controller_ShowCrosshair': 'Показывать прицел (GunCon)',

  // ---- Controllers (совместимость со старой схемой) ----
  'swanstation_Controller1_ControllerType': 'Игрок 1: тип контроллера',
  'swanstation_Controller2_ControllerType': 'Игрок 2: тип контроллера',
  'swanstation_ControllerPorts_MultitapMode': 'Мультитап',

  // ---- Memory cards ----
  'swanstation_MemoryCards_Card1Type': 'Карта памяти 1: тип',
  'swanstation_MemoryCards_Card2Type': 'Карта памяти 2: тип',
  'swanstation_MemoryCards_UsePlaylistTitle': 'Имя карты по названию плейлиста',
  'swanstation_MemoryCards_LoadFromSaveStates': 'Карты памяти в сейв-стейтах',
  'swanstation_MemoryCard1_Type': 'Карта памяти 1: тип',
  'swanstation_MemoryCard2_Type': 'Карта памяти 2: тип',

  // ---- Text ures ----
  'swanstation_TextureReplacements_EnableVRAMWriteReplacements': 'Замена текстур VRAM',
  'swanstation_TextureReplacements_PreloadTextures': 'Предзагрузка текстур замены',

  // ---- Main / advanced ----
  'swanstation_Main_RunaheadFrameCount': 'Runahead: количество кадров',
  'swanstation_Main_ApplyGameSettings': 'Применять настройки для игр',
  'swanstation_Main_EnableCheats': 'Включить читы',
  'swanstation_Hacks_OldMDECRoutines': 'MDEC: старые процедуры',
  'swanstation_Hacks_UseOldMDECRoutines': 'MDEC: старые процедуры',
  'swanstation_Hacks_DMAMaxSliceTicks': 'DMA: максимум тактов на слайс',
  'swanstation_Hacks_DMAHaltTicks': 'DMA: тактов на остановку',
  'swanstation_Hacks_GPUFIFOSize': 'GPU: размер FIFO',
  'swanstation_Hacks_GPUMaxRunAhead': 'GPU: run-ahead',
  'swanstation_Hacks_GPUPGXPVertexCache': 'GPU PGXP: кэш вершин',

  // ---- Logging (debug) ----
  'swanstation_Logging_LogLevel': 'Уровень логирования',
  'swanstation_Logging_LogToConsole': 'Лог в консоль',
};

// Per-port controller tuning (портов до 8, ключи одинаковые по шаблону —
// клеим один раз, чтобы не расписывать 8×7 строк вручную).
for (let i = 1; i <= 8; i++) {
  OPT_KEYS[`swanstation_Controller${i}_AnalogDPadInDigitalMode`] = `Игрок ${i}: стики как D-Pad в цифровом режиме`;
  OPT_KEYS[`swanstation_Controller${i}_AxisScale`] = `Игрок ${i}: чувствительность стиков`;
  OPT_KEYS[`swanstation_Controller${i}_ForceAnalog`] = `Игрок ${i}: принудительный Analog`;
  OPT_KEYS[`swanstation_Controller${i}_VibrationBias`] = `Игрок ${i}: смещение вибрации`;
  // Не все порты имеют эти опции (только 1–4), но лишние записи безобидны.
  OPT_KEYS[`swanstation_Controller${i}_SteeringDeadzone`] = `Игрок ${i}: мёртвая зона руля (NeGcon)`;
  OPT_KEYS[`swanstation_Controller${i}_TwistResponse`] = `Игрок ${i}: отклик поворота (NeGcon)`;
  OPT_KEYS[`swanstation_Controller${i}_XScale`] = `Игрок ${i}: масштаб X (лайтган)`;
  OPT_KEYS[`swanstation_Controller${i}_YScale`] = `Игрок ${i}: масштаб Y (лайтган)`;
}

/** Raw value → Russian label. These are shared across many options so we
 *  translate by value; the more specific per-option table isn't needed. */
export const OPT_VALUES = {
  'Enabled': 'Включено', 'enabled': 'Включено',
  'Disabled': 'Выключено', 'disabled': 'Выключено',
  'true': 'Да', 'false': 'Нет',
  'Auto': 'Авто', 'auto': 'Авто',
  'Auto-Detect': 'Автоопределение',
  'None': 'Нет', 'none': 'Нет',
  'Off': 'Выкл', 'off': 'Выкл',
  'On': 'Вкл', 'on': 'Вкл',
  'Default': 'По умолчанию',

  // Precompile shader values (шейдерный кеш)
  'Disabled (compile on first use)': 'Выключено (компилировать при первом использовании)',
  'Enabled (block until done, like old behaviour)': 'Включено (ждать компиляции, как раньше)',

  // Renderer. These are the option's raw VALUES; the core's own labels read
  // "Hardware (OpenGL)" and never reach translateOptValue, so the hardware part
  // has to be spelled out here or the row reads as a bare API name.
  'Software': 'Программный',
  'Hardware': 'Аппаратный',
  'OpenGL': 'Аппаратный (OpenGL)',
  'Vulkan': 'Аппаратный (Vulkan)',
  'D3D11': 'Аппаратный (Direct3D 11)',
  'D3D12': 'Direct3D 12',

  // Texture filters
  'Nearest': 'Ближайший',
  'Bilinear': 'Билинейный',
  'Bilinear (No Edge Blending)': 'Билинейный (без размытия краёв)',
  'BilinearBinAlpha': 'Билинейный (бинарная α)',
  'JINC2': 'JINC2',
  'JINC2BinAlpha': 'JINC2 (бинарная α)',
  'xBR': 'xBR',
  'xBRBinAlpha': 'xBR (бинарная α)',

  // Downsample modes
  'Box (Downsample 3D/Smooth All)': 'Box (даунсэмпл 3D / сглаживание всего)',
  'Adaptive (Preserve 3D/Smooth 2D)': 'Adaptive (3D как есть, 2D сглажен)',

  // CPU exec modes
  'Interpreter': 'Интерпретатор',
  'CachedInterpreter': 'Кэш-интерпретатор',
  'Recompiler': 'Рекомпилятор (dynarec)',

  // Controller types
  'DigitalController': 'Цифровой пад',
  'Digital Controller (Gamepad)': 'Цифровой пад',
  'AnalogController': 'DualShock',
  'Analog Controller (DualShock)': 'DualShock',
  'AnalogJoystick': 'Analog Joystick',
  'GunCon': 'GunCon',
  'PlayStationMouse': 'Мышь PlayStation',
  'NeGcon': 'NeGcon',

  // Aspect ratio
  '4:3': '4:3',
  '16:9': '16:9',
  '16:10': '16:10',
  '19:9': '19:9',
  '20:9': '20:9',
  '21:9': '21:9',
  '32:9': '32:9',
  '8:7': '8:7',
  '5:4': '5:4',
  'PAR 1:1': '1:1 пиксель',
  'Core Provided Aspect Ratio': 'Как решает ядро',
  'Corrected (Region Native)': 'С поправкой (родное для региона)',
  'Custom': 'Свой',

  // Crop. These are the raw VALUES the core sends ('None' / 'Overscan' /
  // 'Borders'); its own labels ("Only Overscan Area", "All Borders") never
  // reach translateOptValue, which looks the value up first.
  'Overscan': 'Только оверскан',
  'Borders': 'Все чёрные поля',

  // Region
  'NTSC-U': 'NTSC-U (США)',
  'NTSC-J': 'NTSC-J (Япония)',
  'PAL': 'PAL (Европа)',

  // Multitap
  'BothPorts': 'Оба порта',
  'Port1Only': 'Только порт 1',
  'Port2Only': 'Только порт 2',

  // Memory card
  'Shared': 'Общая',
  'PerGame': 'Отдельно на игру',
  'PerGameTitle': 'По названию игры',
  'Libretro': 'Libretro (.srm)',
  'Separate Card Per Game (Game Code)': 'Отдельно на игру (по коду игры)',
  'Separate Card Per Game (Game Title)': 'Отдельно на игру (по названию)',

  // Audio backend
  'Cubeb': 'Cubeb',
  'Null': 'Отключён',
  'SDL': 'SDL',

  // Audio resampling
  'LinearInterpolation': 'Линейная интерполяция',
  'CubicInterpolation': 'Кубическая интерполяция',
  'GaussianInterpolation': 'Гауссова интерполяция',

  // Log levels (also human strings). SwanStation иногда шлёт значения с
  // висячим пробелом — заводим оба варианта, чтобы не промахнуться.
  'None ': 'Нет',
  'Error': 'Ошибки',
  'Warning': 'Предупреждения',
  'Info': 'Инфо',
  'Verbose': 'Подробно',
  'Debug': 'Отладка',
  'Trace': 'Трассировка',
};

// Пресеты разрешения "Nx" (1x…16x) — простое механическое пополнение,
// чтобы селект внутреннего разрешения показывался единообразно.
for (let n = 1; n <= 16; n++) OPT_VALUES[`${n}x`] = `${n}×`;

/** Option `info` (the tooltip / underline hint) → Russian translation. Keyed
 *  by the trimmed English string — SwanStation reuses phrases across cores so
 *  a single entry covers every option with the same info line. Long strings
 *  are the ones that most benefit from translation; short one-liners fall back
 *  to English if not listed. */
export const OPT_INFOS = {
  'Drains all SPU samples to the frontend once per emulated frame, instead of pushing each chunk as the SPU produces it. This is faster and produces more even audio batching, and is the right choice for almost every game. A small number of titles (notably Formula 1 / Formula 1 \'97) hang at boot if audio is not delivered to the frontend mid-frame; the core auto-disables this option for those known titles, but if a game freezes at startup with audio enabled, try disabling this manually.':
    'Отдаёт весь звук фронтенду одним пакетом на кадр вместо потоковой передачи. Быстрее и стабильнее по темпу — подходит почти для всех игр. Единицы (Formula 1 / F1 \'97) виснут на загрузке, если звук не приходит в середине кадра; для них ядро выключает опцию само. Если игра зависает на старте — попробуйте отключить вручную.',

  'Determines how far the CD-ROM thread will read ahead. Can reduce hitches on slow storage mediums or with compressed games.':
    'Насколько далеко поток CD-ROM читает вперёд. Уменьшает подтормаживания на медленных дисках и сжатых образах.',

  'Uses page faults to determine hardware memory accesses at runtime. Can provide a significant performance improvement in some games, but make the core more difficult to debug.':
    'Определяет обращения к «железной» памяти через page-faults. Заметно ускоряет часть игр, но усложняет отладку ядра.',

  'Enables rewrites when CPU Recompiler Fast Memory Access is enabled. Can provide a measurable speed boost, but may cause the core to segfault on certain platforms.':
    'Разрешает переписывание кода при включённом fastmem. Даёт заметный прирост скорости, но на некоторых платформах может уронить ядро.',

  'Runs the emulated CPU faster or slower than native speed, which can improve framerates in some games. Will break other games and increase system requirements, use with caution.':
    'Разгоняет или замедляет эмуляцию CPU. Часть игр разгоняются до нормального fps, часть — ломаются. Используйте с осторожностью.',

  'Enables the generated code to directly jump between blocks without going through the dispatcher. Provides a measurable speed boost.':
    'Позволяет сгенерированному коду прыгать между блоками напрямую, минуя диспетчер. Заметно ускоряет эмуляцию.',

  'Enables PGXP for CPU registers. Slower but improves geometry for games that rely on it (notably JRPGs with pre-rendered backgrounds).':
    'Включает PGXP на регистрах CPU. Медленнее, но точнее геометрия — особенно полезно в JRPG с пре-рендерными фонами.',

  'Increases the internal render resolution. Higher settings look sharper but need more GPU power.':
    'Внутренняя разрешающая способность рендера. Выше — острее картинка, но нужнее GPU.',

  'Renders games in true 24-bit colour instead of the PS1\'s native 15-bit output.':
    'Рендер в честном 24-битном цвете вместо родных 15 бит.',

  'Changes how much of the image is cropped. Some games display garbage in the overscan area which is typically hidden.':
    'Сколько краёв кадра обрезать. В зоне оверскана игры нередко оставляют мусор — на телевизоре его не было видно.',

  'Smooths out the blockyness of magnified textures on 3D object by using bilinear filtering. Will have a greater effect on higher resolution scales. Only applies to the hardware renderers.':
    'Сглаживает «кубики» растянутых текстур на 3D-объектах билинейной фильтрацией. Чем выше внутреннее разрешение, тем заметнее. Только для аппаратных рендеров.',

  'Smooths out blockyness between colour transitions in 24-bit content, usually FMVs. Only applies to the hardware renderers.':
    'Сглаживает переходы цвета в 24-битном видео (обычно это ролики FMV). Только для аппаратных рендеров.',

  'Force the aspect ratio of the display, useful for games that render at a non-4:3 aspect ratio.':
    'Принудительное соотношение сторон — полезно для игр, рендерящих не 4:3.',

  // ---- Новые переводы (из строк, вытащенных из swanstation_libretro.dll) ----

  'Which mode to use for CPU emulation. Recompiler provides the best performance.':
    'Способ эмуляции CPU. Рекомпилятор (dynarec) — самый быстрый.',

  'Which renderer to use to emulate the GPU.':
    'Какой рендерер использовать для GPU.',

  'Determines which region/hardware to emulate. Auto-Detect will use the region of the disc inserted.':
    'Какой регион/железо эмулировать. «Авто» — берёт регион вставленного диска.',

  'Determines whether the CPU\'s instruction cache is simulated in the recompiler. Improves accuracy at a small cost to performance. If games are running too fast, try enabling this option.':
    'Симулировать ли кэш инструкций CPU в dynarec. Повышает точность ценой небольшого падения скорости. Если игры идут слишком быстро — попробуйте включить.',

  'Scales internal VRAM resolution by the specified multiplier for the hardware renderer. Larger values are slower.  Some games require 1x VRAM resolution or they will have rendering issues.':
    'Множитель внутреннего разрешения VRAM (только для аппаратного рендера). Чем выше — тем медленнее. Некоторые игры работают корректно только при 1×.',

  'Uses multisample antialiasing for rendering 3D objects. Can smooth out jagged edges on polygons at a lower cost to performance compared to increasing the resolution scale, but may be more likely to cause rendering errors in some games.':
    'MSAA — сглаживает края 3D-полигонов дешевле, чем повышение разрешения, но в некоторых играх может ломать рендер.',

  'Disables dithering and uses the full 8 bits per channel of color information. May break rendering in some games.':
    'Отключает дизеринг и использует полные 8 бит на канал. В части игр может нарушить рендер.',

  'Scales the dithering pattern with the internal rendering resolution, making it less noticeable. Usually safe to enable.':
    'Масштабирует паттерн дизеринга под внутреннее разрешение — становится менее заметен. Обычно можно смело включать.',

  'Disables interlaced rendering and display in the GPU. Some games can render in 480p this way, but others will break.':
    'Отключает чересстрочный рендер и вывод в GPU. Часть игр начнёт рисовать в 480p, часть — сломается.',

  'Forces PAL games to run at NTSC timings, i.e. 60hz. Some PAL games will run at their "normal" speeds, while others will break.':
    'Заставляет PAL-игры работать в NTSC-таймингах (60 Гц). Часть игр пойдёт в «нормальной» скорости, часть — сломается.',

  'Downsamples the rendered image prior to displaying it. Can improve overall image quality in mixed 2D/3D games, but should be disabled for pure 3D games. Only applies to the hardware renderers.':
    'Даунсэмпл рендера перед выводом. Помогает в смешанных 2D/3D-играх; в чисто 3D — выключайте. Работает только на аппаратных рендерах.',

  'Increases the field of view from 4:3 to the chosen display aspect ratio in 3D games. For 2D games, or games which use pre-rendered backgrounds, this enhancement will not work as expected.':
    'Расширяет поле зрения в 3D-играх с 4:3 до выбранного соотношения. В 2D-играх и играх с пре-рендерными фонами эффект будет некорректным.',

  'Increases the precision of polygon culling, reducing the number of holes in geometry. Requires geometry correction enabled.':
    'Повышает точность отсечения полигонов — меньше «дыр» в геометрии. Требует включённой PGXP-геометрии.',

  'Uses perspective-correct interpolation for texture coordinates, straightening out warped textures. Requires geometry correction enabled.':
    'Перспективно-корректная интерполяция UV — выпрямляет «плывущие» текстуры. Требует включённой PGXP-геометрии.',

  'Uses perspective-correct interpolation for vertex colors, which can improve visuals in some games, but cause rendering errors in others. Requires geometry correction enabled.':
    'Перспективно-корректная интерполяция цвета вершин. В части игр улучшает картинку, в других может ломать рендер. Требует включённой PGXP-геометрии.',

  'Uses screen coordinates as a fallback when tracking vertices through memory fails. May improve PGXP compatibility.':
    'Использует экранные координаты, когда отследить вершину через память не удалось. Повышает совместимость PGXP.',

  'Reduces "wobbly" polygons by attempting to preserve the fractional component through memory transfers. Only works with the hardware renderers, and may not be compatible with all games.':
    'Уменьшает «дёрганье» полигонов, сохраняя дробную часть координат при передаче через память. Только для аппаратных рендеров, совместимо не со всеми играми.',

  'Attempts to reduce polygon Z-fighting by testing pixels against the depth values from PGXP. Low compatibility, but can work well in some games. Requires geometry correction enabled.':
    'Пытается устранить Z-fighting, сравнивая пиксели с буфером глубины PGXP. Совместимость невысокая, но в отдельных играх работает отлично. Требует включённой PGXP-геометрии.',

  'Sets the threshold for the PGXP Depth Buffer.':
    'Порог для PGXP Depth Buffer.',

  'Ignores precise positions if the difference exceeds this threshold.':
    'Игнорировать «точные» координаты PGXP, если отклонение больше порога.',

  'Enables additional precision for PGXP. May improve visuals in some games but break others.':
    'Дополнительная точность PGXP. В части игр улучшает картинку, в других — ломает.',

  'Tries to track vertex manipulation through the CPU. Some games require this option for PGXP to be effective. Very slow, and incompatible with the recompiler.':
    'Отслеживает вершины через CPU. Некоторым играм PGXP работает только с этой опцией. Очень медленно, несовместимо с dynarec.',

  'Runs the software renderer in parallel for VRAM readbacks. Some games may require this to be enabled to produce proper framebuffer effects (e.g. motion blur, battle swirls ect.), or otherwise fix corrupted textures when using the hardware renderers. Requires the core to be restarted to apply.':
    'Параллельный софт-рендер для чтения VRAM. Нужен ряду игр для правильных эффектов кадрового буфера (motion blur, «вихри» в боях и т.п.) или чтобы устранить артефакты текстур на аппаратном рендере. Требует перезапуска ядра.',

  'Uses a second thread for drawing graphics. Currently only available for the software renderer.':
    'Отдельный поток для отрисовки. Пока доступно только для программного рендера.',

  'Shows on-screen messages generated by the core.':
    'Показывать OSD-сообщения ядра.',

  'Enable haptic feedback when using a rumble-equipped gamepad with a supported input device.':
    'Включает вибрацию на совместимых геймпадах.',

  'Show a crosshair when the input device is set to \'Namco GunCon\'.':
    'Показывать прицел, если выбран Namco GunCon.',

  'Allows you to use the analog sticks to control the d-pad in digital mode, as well as the buttons.':
    'Разрешает управлять D-Pad стиками в цифровом режиме — вместе с кнопками.',

  'Forces analog mode to be always on. May cause issues with some games. Only use this option for games that support analog mode but do not automatically enable it themselves. When disabled, analog mode can be toggled by pressing and holding the DualShock Analog Mode Combo.':
    'Постоянно включённый Analog. Может ломать часть игр — используйте только если игра поддерживает Analog, но не включает его сама. Когда опция выключена — Analog переключается длинным нажатием комбо DualShock.',

  'Sets the analog stick axis scaling factor.':
    'Коэффициент чувствительности стиков.',

  'Applies an offset to vibration intensities, higher values will make smaller vibrations more noticable.':
    'Смещение интенсивности вибрации: выше значение — заметнее слабые вибрации.',

  'Sets the combo used to toggle analog mode.':
    'Комбо кнопок для переключения Analog-режима.',

  'Sets deadzone size for steering axis.':
    'Мёртвая зона руля (для NeGcon).',

  'Sets the twist response type for the left analog stick. \'Quadratic\' allows for greater precision than \'Linear\' when making small movements, and is more suited for modern controllers, While \'Cubic\' further increases small movement precision, but \'exaggerates\' larger movements. \'Linear\' is generally only useful when using racing wheel peripherals.':
    'Кривая отклика поворота левого стика. Quadratic — точнее Linear на малых движениях, подходит современным геймпадам. Cubic — ещё точнее на малых, но «утрирует» большие. Linear пригодится в основном для рулей.',

  'Scales X coordinates relative to the center of the screen.':
    'Масштаб координат X относительно центра экрана.',

  'Scales Y coordinates relative to the center of the screen.':
    'Масштаб координат Y относительно центра экрана.',

  'Sets the mode for the multitap.':
    'Режим мультитапа (какие порты расширяются).',

  'Sets the type of memory card for Slot 1. Restart the core when switching formats. \'Shared Between All Games\' and both \'Separate Card Per Game\' options may be used for legacy purposes, and are unsupported. \'Libretro\' (.srm) and \'Separate Card Per Game (Game Title)\' (.mcd) saves have internally identical formats and can be converted between one another via renaming the extension and removing/adding the slot number (_1)':
    'Тип карты памяти в слоте 1. При смене формата перезапустите ядро. «Shared…» и «Separate Card Per Game» — устаревшие, без поддержки. «Libretro» (.srm) и «Separate Card Per Game (Game Title)» (.mcd) внутренне идентичны — конвертируются переименованием файла и снятием/добавлением суффикса слота (_1).',

  'Sets the type of memory card for Slot 2.':
    'Тип карты памяти в слоте 2.',

  'Sets the preferred aspect ratio. Will only work when the \'Core Provided\' aspect ratio is selected inside RetroArch\'s Video settings. Will be forced to \'Corrected (NTSC)\' when using a Namco GunCon controller':
    'Предпочтительное соотношение сторон. Действует только если в настройках видео выбрано «Как решает ядро». Для Namco GunCon принудительно применяется «Corrected (NTSC)».',

  'Sets the numerator for the custom aspect ratio, e.g. 4 in 4:3.':
    'Числитель произвольного соотношения (например, 4 в 4:3).',

  'Sets the denominator for the custom aspect ratio, e.g. 3 in 4:3.':
    'Знаменатель произвольного соотношения (например, 3 в 4:3).',

  'Sets the level of information logged by the core.':
    'Уровень детализации логов ядра.',

  'Loads the disc image to RAM before starting emulation. May reduce hitching if you are running off a network share, at a cost of a greater startup time. As libretro provides no way to draw overlays, the emulator will appear to lock up while the image is preloaded.':
    'Загружает образ диска в ОЗУ перед стартом. Убирает подтормаживания при запуске с сетевого диска, но старт дольше. Пока идёт загрузка, эмулятор будет выглядеть подвисшим (libretro не даёт нарисовать оверлей).',

  'Reads CD-ROM sectors ahead asynchronously, reducing the risk of frame time spikes.':
    'Асинхронное упреждающее чтение секторов CD-ROM — уменьшает риск пиков времени кадра.',

  'Automatically applies patches to disc images when they are present in the same directory. Currently only PPF patches are supported with this option. Requires the core to be restarted to apply.':
    'Автоматически применяет патчи к образам, если они лежат рядом. Поддерживается только формат PPF. Требует перезапуска ядра.',

  'Speeds up CD-ROM reads by the specified factor. Only applies to double-speed reads, and is ignored when audio is playing. May improve loading speeds in some games, at the cost of breaking others.':
    'Ускоряет чтение CD-ROM в указанное количество раз. Работает только для двойной скорости и игнорируется во время воспроизведения аудио. Ускоряет загрузку одних игр и ломает другие.',

  'Speeds up CD-ROM seeks by the specified factor. May improve loading speeds in some game, at the cost of breaking others.':
    'Ускоряет позиционирование CD-ROM в указанное количество раз. Ускоряет загрузку одних игр и ломает другие.',

  'Prevents discs from incorrect regions being read by the emulator. Usually safe to disable.':
    'Не даёт запускать диски чужого региона. Обычно можно спокойно выключить.',

  'Enabled an additional 6MB of RAM, usually present on dev consoles. Games have to use a larger heap size for this additional RAM to be usable, and may break games which rely on memory mirroring, so it should only be used with compatible mods.':
    'Добавляет 6 МБ RAM как на dev-консолях. Игра должна использовать увеличенную кучу, чтобы задействовать эту память; несовместимо с играми, полагающимися на зеркалирование памяти. Использовать только с совместимыми модами.',

  'Skips the BIOS shell/intro, booting directly into the game. Usually safe to enable, but some games break.':
    'Пропускает BIOS-шелл/интро и грузит игру напрямую. Обычно безопасно, но часть игр может сломаться.',

  'Automatically disables enhancements on games which are incompatible.':
    'Автоматически отключает улучшения на несовместимых играх.',

  'Use old routines for MDEC content. The newer routines may look better with some games, worse with others. As VRAM write texture replacements require either the old or new routines to function, it\'s adviced to toggle this setting to the routines required.':
    'Использовать старые процедуры MDEC. Новые где-то выглядят лучше, где-то хуже. Замена текстур VRAM-write требует конкретных (старых или новых) — переключайте под нужный набор.',

  'Replace \'VRAM write textures\' with DuckStation-formatted texture packs from the \'swanstation/textures\' folder inside the frontend\'s system directory. This only works with the Vulkan and D3D11 (where available) renderers.':
    'Заменяет «VRAM write»-текстуры паками формата DuckStation из папки system\\swanstation\\textures. Работает только на рендерах Vulkan и D3D11 (где доступен).',

  'Preload VRAM write replacement textures to RAM':
    'Предзагружает текстуры-замены в ОЗУ.',
};

/** Fallback for options where we don't yet know the libretro key: match on the
 *  English `desc` the core supplies. Populated from things that turn up in real
 *  runs (screenshot 2026-07-21 flagged four). */
export const OPT_DESCS = {
  'Use Per-Frame Audio Batching (Restart)': 'Пакетная выдача звука (перезапуск)',
  'CD-ROM Async Readahead': 'Упреждающее чтение CD',
  'CPU Recompiler Fast Memory Access': 'Быстрый доступ к памяти (fastmem)',
  'CPU Recompiler Fast Memory Access Rewrite': 'Переписывание кода fastmem',
  'CPU Recompiler Block Linking': 'Связывание блоков (dynarec)',
  'Threaded Presentation': 'Отдельный поток отображения',
  'Threaded Rendering (Software)': 'Многопоточный рендер (софт)',
  'Enable Widescreen Rendering': 'Широкий экран (16:9-хак)',
  'Downsample Mode': 'Режим даунсэмплинга',
  'Disable Interlacing': 'Отключить чересстрочность',
  'Force NTSC Timings': 'Принудительные NTSC-тайминги',
  'Enable Cheats': 'Включить читы',
  'Enable 8MB RAM': 'Расширить RAM до 8 МБ',
  'Enable 8MB RAM (Dev Console)': 'Расширенная RAM 8 МБ (dev-консоль)',
  'Bilinear Filtering': 'Билинейная фильтрация',
  'Integer Scaling': 'Целочисленное масштабирование',
  'Aspect Ratio': 'Соотношение сторон',
  'Runahead': 'Runahead: количество кадров',
  'Show OSD Messages': 'Показывать OSD-сообщения',
  'Confine Mouse to Window': 'Ограничить мышь окном',
  'Enable Vibration': 'Включить вибрацию',
  'DMA Max Slice Ticks': 'DMA: максимум тактов на слайс',
  'DMA Halt Ticks': 'DMA: тактов на остановку',
  'Chroma Smoothing For 24-Bit Display': 'Сглаживание цветности (24 бит)',
  'Force 4:3 For 24-Bit Display': 'Принудительно 4:3 для 24-битных сцен',
  'Display Active Start Offset': 'Смещение начала кадра',
  'Display Active End Offset': 'Смещение конца кадра',
  'Display Line Start Offset': 'Смещение начальной линии',
  'Display Line End Offset': 'Смещение конечной линии',
  'Custom Aspect Ratio Numerator': 'Свой аспект: числитель',
  'Custom Aspect Ratio Denominator': 'Свой аспект: знаменатель',
  'Preload CD-ROM Image To RAM': 'Загружать образ в RAM',
  'Preload Texture Replacements': 'Предзагрузка текстур замены',
  'Enable VRAM Write Texture Replacement': 'Замена текстур VRAM',
  'Memory Card 1 Type (Restart)': 'Карта памяти 1: тип (перезапуск)',
  'Memory Card 2 Type (Restart)': 'Карта памяти 2: тип (перезапуск)',
  'PGXP Depth Clear Threshold': 'PGXP: порог очистки буфера глубины',
  'PGXP Perspective Correct Colors': 'PGXP: коррекция цвета',
  'PGXP Perspective Correct Textures': 'PGXP: коррекция текстур',
  'PGXP Preserve Projection Precision': 'PGXP: сохранять проекцию',
  'Core Provided Aspect Ratio': 'Как решает ядро',
  'Controller 1 Analog Axis Scale': 'Игрок 1: чувствительность стиков',
  'Controller 2 Analog Axis Scale': 'Игрок 2: чувствительность стиков',
  'Controller 1 Force Analog Mode': 'Игрок 1: принудительный Analog',
  'Controller 2 Force Analog Mode': 'Игрок 2: принудительный Analog',
  'Controller 1 Vibration Bias': 'Игрок 1: смещение вибрации',
  'Controller 2 Vibration Bias': 'Игрок 2: смещение вибрации',
  'Controller 1 Use Analog Sticks for D-Pad in Digital Mode': 'Игрок 1: стики как D-Pad в цифровом режиме',
  'Controller 2 Use Analog Sticks for D-Pad in Digital Mode': 'Игрок 2: стики как D-Pad в цифровом режиме',
  'Controller 1 NeGcon Steering Axis Deadzone': 'Игрок 1: мёртвая зона руля (NeGcon)',
  'Controller 2 NeGcon Steering Axis Deadzone': 'Игрок 2: мёртвая зона руля (NeGcon)',
  'Controller 1 NeGcon Twist Response': 'Игрок 1: отклик поворота (NeGcon)',
  'Controller 2 NeGcon Twist Response': 'Игрок 2: отклик поворота (NeGcon)',
  'Controller 1 Lightgun X Scale': 'Игрок 1: масштаб X (лайтган)',
  'Controller 1 Lightgun Y Scale': 'Игрок 1: масштаб Y (лайтган)',
  'Controller 2 Lightgun X Scale': 'Игрок 2: масштаб X (лайтган)',
  'Controller 2 Lightgun Y Scale': 'Игрок 2: масштаб Y (лайтган)',
  'Use Software Renderer For Readbacks (Restart)': 'Читать GPU через софт-рендер (перезапуск)',
};

/** libretro category key → Russian label. SwanStation groups options into a
 *  few broad buckets; unknowns fall through to the raw string (case-insensitive
 *  lookup because cores freely mix 'Advanced' / 'advanced' / 'ADVANCED'). */
const CATS_RAW = {
  'console': 'Консоль',
  'video': 'Видео',
  'hacks': 'Продвинутые хаки',
  'advanced': 'Продвинутые',
  'enhancements': 'Улучшения',
  'pgxp': 'PGXP (геометрия)',
  'gpu': 'Видео',
  'display': 'Экран',
  'audio': 'Звук',
  'cdrom': 'CD-ROM',
  'cd-rom': 'CD-ROM',
  'input': 'Ввод',
  'controllers': 'Контроллеры',
  'controller': 'Контроллеры',
  'memcards': 'Карты памяти',
  'memory cards': 'Карты памяти',
  'memorycards': 'Карты памяти',
  'runahead': 'Runahead',
  'logging': 'Логирование',
  'main': 'Основное',
  'bios': 'BIOS',
  'cheats': 'Читы',
  'texturereplacements': 'Замена текстур',
  'texture replacements': 'Замена текстур',
  'cpu': 'CPU',
};
export const OPT_CATEGORIES = CATS_RAW;

export function translateOptKey(key, fallback) {
  // Order: exact libretro key → English `desc` fallback → the raw fallback the
  // caller supplied. Every level below OPT_KEYS is optional so a partial hit
  // is still better than untranslated.
  if (OPT_KEYS[key]) return OPT_KEYS[key];
  if (fallback && OPT_DESCS[fallback]) return OPT_DESCS[fallback];
  return fallback || key;
}
export function translateOptValue(value, fallbackLabel) {
  return OPT_VALUES[value] || fallbackLabel || value;
}
export function translateOptCategory(cat) {
  if (!cat) return '';
  return CATS_RAW[String(cat).toLowerCase()] || cat;
}

/** Translate a long `info` string. Unknown strings return the original so the
 *  core's own English hint still shows through — nothing gets hidden. */
export function translateOptInfo(info) {
  if (!info) return '';
  const key = info.trim();
  return OPT_INFOS[key] || info;
}
