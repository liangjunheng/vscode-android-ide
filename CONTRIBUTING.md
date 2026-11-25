# Contributing

Thanks for helping! Please read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) first.

## Prerequisites

- **Node.js 22+** and npm (`.nvmrc` pins 22; required by `@vscode/vsce` 4).
- **VS Code 1.85+**.
- **Android SDK** with `platform-tools`, `emulator`, `cmdline-tools` and at least one system image, to test against real emulators. 在 Device Tools → More → Android SDK Setting 中确认路径后保存项目 `.vscode/android-ide.local.json` 的 `sdkPath`；未配置仍自动发现环境和标准目录。Gradle Setting 将共享 JDK 保存到同文件的 `gradleJavaHome`，未配置使用 `JAVA_HOME`，不写 VS Code 全局路径设置。
- Native 设备调试需要 **CodeLLDB 与已安装 Android NDK 中对应 ABI 的 lldb-server**；不编译自定义设备程序。`compile`、`watch` 与 F5 预任务会使用 Maven/JDK 构建内置 JVM 和 Gradle Tooling 聚合 JAR，并检查必需资源；构建链不执行或编译测试。
- Optional: a physical Android device with USB debugging, to test the scrcpy path.

## Getting started

```bash
git clone <your fork>
cd vscode-android-ide
npm install
npm run compile      # bundle src/ into dist/ with esbuild
```

Press **F5** in VS Code ("Run Extension") to open an Extension Development Host. `npm run watch` rebuilds on save; reload the host window to pick up changes.

| Command | Purpose |
|---|---|
| `npm run compile` / `npm run watch` | 生成必需 Java 运行资源、检查内置依赖并用 esbuild 打包或监听 |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests (Node's built-in runner) |
| `npx vsce package` | Build the `.vsix` (also typechecks and minifies) |
| `code --install-extension *.vsix --force` | Install it locally |

## Project layout

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Guidelines

- TypeScript strict mode; webview UIs are plain JS/CSS in `media/` (no framework, no build step).
- Keep platform code portable (macOS, Linux, Windows paths and `.exe`/`.bat` suffixes live in `src/sdk.ts`).
- Add unit tests for pure logic (for example `media/logcat/filter.js`). UI and emulator behaviour is tested manually; say what you tested in the PR.
- Never commit secrets, personal paths, device logs or screenshots containing private data.

## Licensing of contributions and assets

- Contributions are accepted under the project's [MIT license](LICENSE).
- **Do not copy code or assets from Android Studio, IntelliJ or other products unless their license allows redistribution** (Apache-2.0 assets are fine). Do not add Google/JetBrains logos or product artwork.
- Any new third-party file or dependency must be recorded in `NOTICE` and `THIRD_PARTY_NOTICES.md` with its license. Avoid GPL/AGPL/LGPL dependencies.
- The Android emulator `.proto` files and device skins are read from the user's SDK at runtime. They must not be bundled.

## Releasing (maintainers)

1. Update `version` in `package.json` and `CHANGELOG.md`.
2. Tag `vX.Y.Z` and push the tag. The `Release` workflow publishes to the VS Code Marketplace (`VSCE_PAT` secret) and Open VSX (`OVSX_PAT` secret) and attaches the `.vsix` to a GitHub release.
3. First time only: create the `liangjunheng` publisher at https://marketplace.visualstudio.com/manage (it must match the `publisher` field in `package.json`).
