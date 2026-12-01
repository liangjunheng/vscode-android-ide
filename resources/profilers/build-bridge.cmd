@echo off
rem 功能点：使用本机 Android Studio JBR 25 编译官方 Profiler NDJSON Bridge。
rem 受影响对象：src/android-profiler-bridge/BridgeMain.java 与 resources/profilers/*.jar。
rem 复现路径：在仓库根目录执行本脚本；要求 ANDROID_STUDIO_JBR 或 ANDROID_STUDIO_HOME 指向包含 bin\javac.exe 的 JBR25。
rem 测试范围：只编译桥接器，不生成或修改任何 Logcat、Gradle、调试器产物。
rem 执行入口：resources\profilers\build-bridge.cmd；运行测试使用 node --test tests\profiler-parser-bridge.test.js。
rem 预期结果：target\profiler-bridge.jar 生成并可由同一 JBR25 启动。
rem 判据：javac 返回 0 且 jar 返回 0；缺少 JBR 或官方依赖时必须失败，不允许替代解析器。
setlocal EnableExtensions EnableDelayedExpansion
set "ROOT=%~dp0..\.."
if not defined ANDROID_STUDIO_JBR if defined ANDROID_STUDIO_HOME set "ANDROID_STUDIO_JBR=%ANDROID_STUDIO_HOME%\jbr"
if not defined ANDROID_STUDIO_JBR (
  echo ANDROID_STUDIO_JBR must point to Android Studio JBR 25. 1>&2
  exit /b 2
)
if not exist "%ANDROID_STUDIO_JBR%\bin\javac.exe" (
  echo Android Studio JBR javac.exe was not found: %ANDROID_STUDIO_JBR% 1>&2
  exit /b 2
)
set "OUT=%ROOT%\resources\profilers\target"
if not exist "%OUT%" mkdir "%OUT%"
set "CP=%ROOT%\resources\profilers\adt-ui.jar;%ROOT%\resources\profilers\android-profilers.jar;%ROOT%\resources\profilers\guava.jar;%ROOT%\resources\profilers\sdk-tools.jar;%ROOT%\resources\profilers\studio-grpc.jar;%ROOT%\resources\profilers\studio-proto.jar;%ROOT%\resources\profilers\transport_java_proto.jar;%ROOT%\resources\profilers\util-8.jar;%ROOT%\resources\profilers\perfetto-protos.jar"
for %%F in ("%ROOT%\src\android-profiler-bridge\*.java") do (
  "%ANDROID_STUDIO_JBR%\bin\javac.exe" --release 25 -encoding UTF-8 -cp "%CP%" -d "%OUT%" "%%~fF"
  if errorlevel 1 exit /b 1
)
"%ANDROID_STUDIO_JBR%\bin\jar.exe" --create --file "%ROOT%\resources\profilers\profiler-bridge.jar" --main-class android.profiler.bridge.BridgeMain -C "%OUT%" .
if errorlevel 1 exit /b %errorlevel%
endlocal
