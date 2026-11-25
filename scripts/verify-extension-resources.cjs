/** 构建产物完整性检查；属于编译资源检查，不运行测试、目标应用或调试器。 */
const fs = require('node:fs/promises');
const path = require('node:path');
const unzipper = require('unzipper');
const { verifyCoreRuntime } = require('./verify-core-runtime.cjs');
const ROOT = path.resolve(__dirname, '..');

/** 功能：读取扩展内非空普通资源；输入相对路径；输出真实字节，缺失、越界和空文件直接阻断构建。 */
async function resource(root, relative) {
  const file = path.join(root, relative);
  const actual = await fs.realpath(file);
  const extension = await fs.realpath(root);
  const difference = path.relative(extension, actual);
  if (path.isAbsolute(difference) || difference === '..' || difference.startsWith('..' + path.sep)) throw new Error('Extension resource escapes root: ' + file);
  if (!(await fs.stat(actual)).isFile()) throw new Error('Extension resource is not a file: ' + file);
  const bytes = await fs.readFile(actual);
  if (!bytes.length) throw new Error('Empty extension resource: ' + file);
  return bytes;
}

/** 功能：确认聚合 JAR 的主类和必需运行类；输入资源路径及归档条目；输出缺依赖时失败，不执行 Java 进程。 */
async function jar(root, relative, main, entries) {
  await resource(root, relative);
  const archive = await unzipper.Open.file(path.join(root, relative));
  const files = new Map(archive.files.map(entry => [entry.path, entry]));
  const manifest = files.get('META-INF/MANIFEST.MF');
  if (!manifest || !(await manifest.buffer()).toString('utf8').split(/\r?\n/).includes('Main-Class: ' + main)) throw new Error('Invalid JAR main class: ' + relative);
  for (const entry of entries) if (!files.has(entry)) throw new Error('Missing runtime class ' + entry + ' in ' + relative);
}

/**
 * 功能：核对当前扩展全部必需内置资源及独立外部调试扩展声明。
 * 输入：扩展仓库；输出完整资源就绪或明确构建错误，缺少必需资源时不得生成可启动 bundle。
 * 范围：四宿主 ADB 及 DLL/许可、JVM 和 Gradle 聚合 JAR、scrcpy 服务与版权。
 * 验证：tests/extension-resources.test.js 覆盖聚合、缺项、路径边界及原始错误传播。
 */
async function verifyExtensionResources(root = ROOT) {
  verifyCoreRuntime(root);
  await jar(root, 'resources/jvm-debugger/kotlin-debug-adapter.jar', 'dev.ktdebug.MainKt', [
    'dev/ktdebug/dap/KotlinDebugServer.class', 'dev/ktdebug/session/VmConnector.class',
    'kotlin/jvm/internal/Intrinsics.class', 'org/eclipse/lsp4j/debug/launch/DSPLauncher.class',
    'org/eclipse/lsp4j/jsonrpc/Launcher.class', 'com/google/gson/Gson.class',
  ]);
  await jar(root, 'resources/gradle-tooling-server.jar', 'android.tools.gradle.GradleToolingServer', [
    'android/tools/gradle/GradleToolingServer.class', 'org/gradle/tooling/GradleConnector.class',
    'org/slf4j/Logger.class', 'org/slf4j/simple/SimpleServiceProvider.class',
  ]);
  for (const relative of [
    'resources/jvm-debugger/LICENSE', 'resources/gradle-tooling-LICENSE.txt',
    'resources/scrcpy/scrcpy-server.jar', 'resources/scrcpy/scrcpy-LICENSE.txt',
    'src/android-debugger/native-debugger/upstream/LICENSE',
    'resources/licenses/Apache-2.0/legalcode.txt',
  ]) await resource(root, relative);
  const scrcpy = await unzipper.Open.file(path.join(root, 'resources/scrcpy/scrcpy-server.jar'));
  if (!scrcpy.files.some(entry => entry.path === 'classes.dex')) throw new Error('scrcpy server lacks classes.dex');
  const extension = JSON.parse((await resource(root, 'package.json')).toString('utf8'));
  if (!extension.extensionDependencies?.includes('vadimcn.vscode-lldb')) throw new Error('CodeLLDB must remain a mandatory extension dependency');
  const packaging = (await resource(root, '.vscodeignore')).toString('utf8');
  if (!packaging.split(/\r?\n/).some(line => line.trim() === '!resources/!(lldb)/**')) throw new Error('VSIX packaging must include all bundled runtime resources');
}

if (require.main === module) verifyExtensionResources().then(() => console.log('Extension runtime resources are complete')).catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { verifyExtensionResources };
