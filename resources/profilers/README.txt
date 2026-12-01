Profiler 官方解析 Bridge
=========================

本目录的 Bridge 只调用 Android Studio `android-profilers.jar` 中已经通过 `javap` 确认的 `ArtTraceParser.parse(File,long)` 和 `SimpleperfTraceParser.parse(File,long)`，不包含自写 trace 解析器。

构建与运行
----------

前置条件：Android Studio JBR 25，且 JBR 内包含 `javac.exe`、`jar.exe` 和 `java.exe`。

```bat
set ANDROID_STUDIO_JBR=C:\Program Files\Android\Android Studio\jbr
resources\profilers\build-bridge.cmd
"%ANDROID_STUDIO_JBR%\bin\java.exe" -jar resources\profilers\profiler-bridge.jar
```

测试入口：

```text
node --test tests/profiler-parser-bridge.test.js
```

NDJSON 协议
-----------

每行必须是严格扁平对象，字段只能为 `operation`、`input`、`traceId`：

```json
{"operation":"parseArt","input":"C:\\captures\\trace.art","traceId":1}
{"operation":"parseSimpleperf","input":"C:\\captures\\trace.data","traceId":2}
```

成功输出包含 `ok=true`、`type`、`traceId`、`threads`、`trees`、`start`、`duration`、`samples` 和 `lostSamples`。ART 的 sample 计数由官方 `CpuCapture` 没有提供，因此为 0；simpleperf 使用官方 parser 的 `getSampleCount()` 和 `getLostSampleCount()`。失败输出为 `ok=false`，诊断写 stderr，并以非零退出码终止：2 表示请求或路径错误，3 表示官方解析器或输出错误，4 表示桥接进程 IO 错误。JBR/JDK 的启动警告只能写 stderr，stdout 必须保持逐行 JSON；宿主会以至少 512 MiB 的 maxBuffer 接收真实 simpleperf 结果。

官方资源、来源和核验范围
------------------------

所有 JAR、设备二进制和 Windows report binary 都从 Android Studio `AI-261.26222.65.2614.16379836` 安装目录原样复制；`android-profilers-provenance.json` 记录官方相对来源、SHA256、已核对的类/API 以及资源大小可由校验脚本复算。provenance 不保留个人绝对路径。

会话临时文件与下载：

- 每次采集的 `daemon.config` 和设备 raw 临时文件位于系统临时目录下的唯一 `vscode-android-profiler-*` 目录；完成、失败或取消时都会删除。
- 完成采集后，raw 会复制到 `~/.vscode-android-tools/profiler-cache/`（Windows 为当前用户 home 下的同名目录），`result.rawFile` 指向该明确缓存路径供 UI 下载；失败或取消不会留下缓存 raw。该缓存由用户下载后自行管理，避免把临时会话目录当作长期存储。

设备端资源：

- `transport/<abi>/transport`：`arm64-v8a`、`armeabi-v7a`、`x86`、`x86_64`。官方真机 BOOT/RPC 已在 Windows Studio AI-261 与 Android Linux transport 上实测。
- `simpleperf/<abi>/simpleperf`：API 26–28 的官方 daemon，部署到 `CurrentProcess::dir()` 下的 `simpleperf_<arch>`。
- `simpleperf/windows-x86_64/`：官方宿主 `simpleperf.exe`、`libwinpthread-1.dll`、`libsimpleperf_report.dll`。

桥接所需 JAR：`android-profilers.jar`、`adt-ui.jar`、`sdk-tools.jar`、`util-8.jar`、`guava.jar`（原文件名 `intellij.libraries.guava.jar`）、`transport_java_proto.jar`、`studio-proto.jar`、`studio-grpc.jar` 和 `perfetto-protos.jar`。

许可与分发边界
--------------

目录内保留 Android Studio 原始 `LICENSE.txt`、`NOTICE.txt` 和 `license/third-party-libraries.*`。这些材料说明 Android Studio 的分发许可和第三方映射，但不能把独立专有组件或本目录全部 JAR/原生二进制笼统标为 Apache-2.0；当前 provenance 明确标记为 `restricted-pending-component-license-review`。在逐组件确认可再分发前，不应把这些官方原件作为公开发行承诺。若发布构建要求逐 JAR/二进制独立许可证，必须先补齐对应官方许可映射，不得用自写解析器、替代二进制或猜测许可。

能力声明
--------

当前只核验 Windows x64 宿主采集链；其他平台的解析和录制没有验证，不作支持或兼容性声称。资源校验命令为：

```text
node scripts/verify-profiler-resources.cjs
npx vsce list-files
```

生成的 `target/` 仅为本地编译目录，禁止进入生产资源；`build-bridge.cmd` 是本地构建入口，也不进入 VSIX。`profiler-bridge.jar` 是已存在的测试/运行产物，本次资源核验不改写它。
