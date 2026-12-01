# Third-party notices

The table below records the original device-tool dependency set. The complete current bundled npm closure, including the Android Debug dependencies, is generated as `dist/runtime-js-dependencies.json`; full npm and debugger-source license texts are included in `dist/THIRD_PARTY_NOTICES.txt`. The generated index is authoritative for the current build.

| Package | Version | License |
|---|---|---|
| @grpc/grpc-js | 1.14.7 | Apache-2.0 |
| @grpc/proto-loader | 0.8.1 | Apache-2.0 |
| @js-sdsl/ordered-map | 4.4.2 | MIT |
| @protobufjs/aspromise | 1.1.2 | BSD-3-Clause |
| @protobufjs/base64 | 1.1.2 | BSD-3-Clause |
| @protobufjs/codegen | 2.0.5 | BSD-3-Clause |
| @protobufjs/eventemitter | 1.1.1 | BSD-3-Clause |
| @protobufjs/fetch | 1.1.1 | BSD-3-Clause |
| @protobufjs/float | 1.0.2 | BSD-3-Clause |
| @protobufjs/path | 1.1.2 | BSD-3-Clause |
| @protobufjs/pool | 1.1.0 | BSD-3-Clause |
| @protobufjs/utf8 | 1.1.2 | BSD-3-Clause |
| @types/node | 20.19.43 | MIT |
| ansi-regex | 5.0.1 | MIT |
| ansi-styles | 4.3.0 | MIT |
| cliui | 8.0.1 | ISC |
| color-convert | 2.0.1 | MIT |
| color-name | 1.1.4 | MIT |
| emoji-regex | 8.0.0 | MIT |
| escalade | 3.2.0 | MIT |
| get-caller-file | 2.0.5 | ISC |
| is-fullwidth-code-point | 3.0.0 | MIT |
| lodash.camelcase | 4.3.0 | MIT |
| long | 5.3.2 | Apache-2.0 |
| protobufjs | 7.6.6 | BSD-3-Clause |
| require-directory | 2.1.1 | MIT |
| string-width | 4.2.3 | MIT |
| strip-ansi | 6.0.1 | MIT |
| undici-types | 6.21.0 | MIT |
| wrap-ansi | 7.0.0 | MIT |
| y18n | 5.0.8 | ISC |
| yargs | 17.7.3 | MIT |
| yargs-parser | 21.1.1 | ISC |

## Bundled Android Platform-Tools

The extension includes Android Platform-Tools 37.0.1 ADB host payloads under
`resources/platform-tools/<host>/` for Windows x64, Linux x64, macOS x64, and macOS arm64.
Windows includes the required AdbWinApi.dll and AdbWinUsbApi.dll companions.

Source: [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools).
Each platform directory contains the complete upstream NOTICE.txt, source.properties
version metadata, and adb-provenance.json with archive source URLs and payload hashes.
The components retain their respective licenses reproduced in those NOTICE files;
the extension MIT license does not replace upstream component terms.
`resources/platform-tools/runtime-manifest.json` records each shipped file and its SHA-256 digest.

## Other bundled assets

| Asset | Source | License |
|---|---|---|
| `media/icons/*` (except `lc-*`, `profiler-*`, `icon.png`), `media/scrcpy/*.svg` and `media/scrcpy/*.png` | Android Studio `artwork.jar`, Copyright (C) The Android Open Source Project | Apache-2.0 |
| `media/profiler/*_dark.svg` | [Android Studio Profiler task artwork](https://android.googlesource.com/platform/tools/adt/idea/+/mirror-goog-studio-main/artwork/resources/studio/icons/profiler/taskslarge/), Copyright The Android Open Source Project | Apache-2.0 |
| `media/icons/lc-*.svg` | [IntelliJ Platform `expui` icons](https://github.com/JetBrains/intellij-community/tree/master/platform/icons/src/expui), Copyright JetBrains s.r.o. and contributors | Apache-2.0 |
| `media/icons/profiler-light.svg`, `media/icons/profiler-dark.svg` | [IntelliJ Platform Profiler icon](https://github.com/JetBrains/intellij-community/blob/master/platform/icons/src/expui/toolwindows/profiler.svg), Copyright JetBrains s.r.o. and contributors. Adapted for the Profiler panel and Device Tools toolbar themes. | Apache-2.0 |
| `media/codicons/` | [@vscode/codicons](https://github.com/microsoft/vscode-codicons), Copyright Microsoft | Icons CC-BY-4.0, code MIT (see `media/codicons/LICENSE*`) |
| `media/logcat/fonts/` | [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | SIL OFL 1.1 (see `media/logcat/fonts/OFL.txt`) |
| `resources/scrcpy/scrcpy-server.jar` | [scrcpy](https://github.com/Genymobile/scrcpy) 3.3.3, Copyright (C) Genymobile | Apache-2.0 (see `resources/scrcpy/scrcpy-LICENSE.txt`) |
| `resources/profilers/*` | Android Studio `AI-261.26222.65.2614.16379836` official Profiler JARs, transport/simpleperf binaries and report libraries, Copyright notices retained from the Android Studio distribution | **Restricted pending component-level license review; do not label the standalone payload set Apache-2.0.** See `resources/profilers/README.txt` and `android-profilers-provenance.json` for exact source, SHA-256 and preserved Android Studio license materials. |

Apache-2.0 text: https://www.apache.org/licenses/LICENSE-2.0

## Debugger Sources

- Android Debug: https://github.com/nisargjhaveri/vscode-android-debug, MIT; source and original license retained under `src/android-debugger/native-debugger/upstream`. Local lifecycle adaptations are recorded in the source lock.
- Only the Native integration is active. CodeLLDB is installed as an external VS Code extension dependency; no Java/Kotlin debug engine or JVM runtime is built or bundled by this integration.
