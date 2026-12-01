/**
 * 功能点：完整扩展资源检查的聚合与失败阻断，不运行真实资源、调试器或编译器。
 * 受影响对象：verify-extension-resources.cjs，JVM/Gradle JAR、ADB 委托、scrcpy、许可、CodeLLDB 声明和 .vscodeignore 白名单。
 * 复现路径：Node>=22，在 VM 中隔离资源读取、归档和 ADB 校验，并用临时文件夹运行 VSCE 文件收集器。
 * 测试范围：必需文件、JAR 主类与运行类、路径边界、外部依赖、原始错误传播、实际打包缺项和冲突放行。
 * 执行入口：node --test tests/extension-resources.test.js；也由 npm test 发现。
 * 预期结果：完整资源通过，缺项、意外收录及原始 IO/归档/ADB/VSCE 错误使检查失败。
 * 判据：精确诊断缺失或误收录路径，所有原始异常保持原样；验证无需运行目标应用或构建归档。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const vsce = require('@vscode/vsce');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'scripts/verify-extension-resources.cjs'), 'utf8');
const virtualRoot = path.join(root, 'tests/fixtures/virtual-extension');
const runtimeRule = '!resources/!(lldb|profilers)/**';
const profilerRules = ['!resources/profilers/*.jar', '!resources/profilers/*.json', '!resources/profilers/*.txt', '!resources/profilers/*.html', '!resources/profilers/transport/**', '!resources/profilers/simpleperf/**', 'resources/profilers/build-bridge.cmd', 'resources/profilers/target/**'];
const packagingRules = ['**', runtimeRule, ...profilerRules, ''].join('\n');
const jars = [
  {
    relative: 'resources/jvm-debugger/kotlin-debug-adapter.jar', main: 'dev.ktdebug.MainKt',
    entries: ['dev/ktdebug/dap/KotlinDebugServer.class', 'dev/ktdebug/session/VmConnector.class',
      'kotlin/jvm/internal/Intrinsics.class', 'org/eclipse/lsp4j/debug/launch/DSPLauncher.class',
      'org/eclipse/lsp4j/jsonrpc/Launcher.class', 'com/google/gson/Gson.class'],
  },
  {
    relative: 'resources/gradle-tooling-server.jar', main: 'android.tools.gradle.GradleToolingServer',
    entries: ['android/tools/gradle/GradleToolingServer.class', 'org/gradle/tooling/GradleConnector.class',
      'org/slf4j/Logger.class', 'org/slf4j/simple/SimpleServiceProvider.class'],
  },
];
const adbManifestPath = 'resources/platform-tools/runtime-manifest.json';
const adbFile = 'resources/platform-tools/win32-x64/adb.exe';
const profilerManifestPath = 'resources/profilers/android-profilers-provenance.json';
const profilerFiles = [
  'resources/profilers/android-profilers.jar',
  'resources/profilers/transport/arm64-v8a/transport',
  'resources/profilers/simpleperf/windows-x86_64/simpleperf.exe',
];
const profilerLicense = 'resources/profilers/Android-Studio-LICENSE.txt';
const shipped = [
  ...jars.map(jar => jar.relative),
  'resources/jvm-debugger/LICENSE', 'resources/gradle-tooling-LICENSE.txt',
  'resources/scrcpy/scrcpy-server.jar', 'resources/scrcpy/scrcpy-LICENSE.txt',
  'resources/licenses/Apache-2.0/legalcode.txt',
  adbManifestPath, 'resources/platform-tools/adb-runtime-provenance.json', adbFile,
  profilerManifestPath, 'resources/profilers/profiler-bridge.jar', 'resources/profilers/README.txt',
  ...profilerFiles, profilerLicense,
];
const required = [
  ...jars.map(jar => jar.relative), '.vscodeignore',
  'resources/jvm-debugger/LICENSE', 'resources/gradle-tooling-LICENSE.txt',
  'resources/scrcpy/scrcpy-server.jar', 'resources/scrcpy/scrcpy-LICENSE.txt',
  'resources/licenses/Apache-2.0/legalcode.txt', adbManifestPath,
  profilerManifestPath, 'src/android-debugger/native-debugger/upstream/LICENSE', 'package.json',
];

/** 功能：构造完全内存化的完整资源；输入可选故障替身；输出 API、资源及调用记录；验证：只允许声明 IO，未声明依赖直接失败。 */
function resourceFixture({ coreFailure, archiveFailure, readFailure, packagingFailure, list = async () => shipped } = {}) {
  const files = new Map(required.map(relative => [path.join(virtualRoot, relative), Buffer.from('测试资源，不可执行')]));
  const archives = new Map();
  files.set(path.join(virtualRoot, '.vscodeignore'), Buffer.from(packagingRules));
  files.set(path.join(virtualRoot, adbManifestPath), Buffer.from(JSON.stringify({
    hosts: { 'win32-x64': { dependencies: { platformTools: { files: [{ path: 'adb.exe' }] } } } },
  })));
  files.set(path.join(virtualRoot, profilerManifestPath), Buffer.from(JSON.stringify({
    dependencies: profilerFiles.map(target => ({ target })), license: { files: [profilerLicense] },
  })));
  const savePackage = value => files.set(path.join(virtualRoot, 'package.json'), Buffer.from(JSON.stringify(value)));
  savePackage({ extensionDependencies: ['vadimcn.vscode-lldb'] });
  for (const jar of jars) archives.set(path.join(virtualRoot, jar.relative), [
    { path: 'META-INF/MANIFEST.MF', async buffer() { return Buffer.from('Manifest-Version: 1.0\r\nMain-Class: ' + jar.main + '\r\n'); } },
    ...jar.entries.map(entry => ({ path: entry })),
  ]);
  const scrcpyPath = path.join(virtualRoot, 'resources/scrcpy/scrcpy-server.jar');
  archives.set(scrcpyPath, [{ path: 'classes.dex' }]);
  const coreCalls = [], archiveCalls = [], reads = [];
  const redirects = new Map(), directories = new Set();
  const module = { exports: {} };
  const missing = file => Object.assign(new Error('缺少模拟资源：' + file), { code: 'ENOENT' });
  vm.runInNewContext(source, { module, exports: module.exports, Buffer, console,
    __dirname: path.join(root, 'scripts'), require(id) {
      if (id === 'node:path') return path;
      if (id === 'node:fs/promises') return {
        async realpath(file) {
          if (redirects.has(file)) return redirects.get(file);
          if (file === virtualRoot || files.has(file)) return file;
          throw missing(file);
        },
        async stat(file) {
          if (!files.has(file)) throw missing(file);
          return { isFile: () => !directories.has(file) };
        },
        async readFile(file) {
          reads.push(file);
          if (readFailure) throw readFailure;
          if (!files.has(file)) throw missing(file);
          return files.get(file);
        },
      };
      if (id === '@vscode/vsce') return { async listFiles(options) {
        assert.equal(options.cwd, virtualRoot);
        assert.equal(options.dependencies, false);
        assert.equal(options.prepublish, false);
        if (packagingFailure) throw packagingFailure;
        return list(options);
      } };
      if (id === 'unzipper') return { Open: { async file(file) {
        archiveCalls.push(file);
        if (archiveFailure) throw archiveFailure;
        assert.ok(archives.has(file), '禁止读取未声明归档：' + file);
        return { files: archives.get(file) };
      } } };
      if (id === './verify-core-runtime.cjs') return { verifyCoreRuntime(directory) {
        coreCalls.push(directory); assert.equal(directory, virtualRoot);
        if (coreFailure) throw coreFailure;
      } };
      throw new Error('禁止未声明的资源检查依赖：' + id);
    },
  }, { filename: path.join(root, 'scripts/verify-extension-resources.cjs') });
  return { api: module.exports, files, archives, savePackage,
    coreCalls, archiveCalls, reads, redirects, directories, scrcpyPath };
}

/** 功能：检查完整聚合调用；输入内存资源；输出全部资源读取、双 JAR/scrcpy 解包及其他声明校验；验证：ADB 四平台及许可由独立检查器负责。 */
test('完整资源检查委托 ADB 并检查双聚合 JAR scrcpy 许可和 CodeLLDB', async () => {
  const f = resourceFixture();
  await f.api.verifyExtensionResources(virtualRoot);
  assert.deepEqual(f.coreCalls, [virtualRoot]);
  assert.deepEqual(f.archiveCalls, [...jars.map(jar => path.join(virtualRoot, jar.relative)), f.scrcpyPath]);
  assert.ok([...new Set(f.reads)].length > 0);
});

/** 功能：用 VSCE 实际文件清单阻止旧宽泛规则造成开发文件误收录；输入冲突清单或缺失运行资源，输出精确失败。 */
test('实际 VSIX 清单拒绝 Profiler 构建脚本并要求主题资源', async () => {
  const included = resourceFixture({ list: async () => [...shipped, 'resources/profilers/build-bridge.cmd'] });
  await assert.rejects(included.api.verifyExtensionResources(virtualRoot), /exclude development or external runtime files/);
  const missing = resourceFixture({ list: async () => shipped.filter(file => file !== profilerFiles[0]) });
  await assert.rejects(missing.api.verifyExtensionResources(virtualRoot), /include all bundled runtime resources: missing/);
});

/** 功能：每份聚合 JAR 都必须有正确主类及全部必需运行类；输入单点缺项；输出对应归档错误而不启动 Java。 */
for (const jar of jars) {
  for (const fault of ['manifest-missing', 'main-class', ...jar.entries]) {
    test('聚合 JAR 拒绝 ' + jar.relative + '：' + fault, async () => {
      const f = resourceFixture(), filename = path.join(virtualRoot, jar.relative);
      const entries = f.archives.get(filename);
      if (fault === 'main-class') entries[0] = { path: 'META-INF/MANIFEST.MF', async buffer() { return Buffer.from('Main-Class: wrong.Main\n'); } };
      else f.archives.set(filename, entries.filter(entry => entry.path !== (fault === 'manifest-missing' ? 'META-INF/MANIFEST.MF' : fault)));
      await assert.rejects(f.api.verifyExtensionResources(virtualRoot), fault === 'main-class' || fault === 'manifest-missing' ? /Invalid JAR main class/ : /Missing runtime class/);
    });
  }
}

/** 功能：每个必需资源必须为根内非空普通文件；输入逐文件缺失、空文件和目录；输出明确失败，不能用占位资源通过。 */
for (const relative of required) {
  test('完整资源拒绝缺失 空文件或目录：' + relative, async () => {
    for (const fault of ['missing', 'empty', 'directory']) {
      const f = resourceFixture(), filename = path.join(virtualRoot, relative);
      if (fault === 'missing') f.files.delete(filename);
      if (fault === 'empty') f.files.set(filename, Buffer.alloc(0));
      if (fault === 'directory') f.directories.add(filename);
      await assert.rejects(f.api.verifyExtensionResources(virtualRoot), fault === 'missing' ? /缺少模拟资源|VSIX packaging must include/ : fault === 'empty' ? /Empty extension resource/ : /Extension resource is not a file/);
    }
  });
}

/** 功能：拒绝资源链接越界、scrcpy 缺 DEX 及缺少强制 CodeLLDB；输入单点声明或路径故障；输出对应错误。 */
test('资源检查拒绝路径越界 scrcpy 缺 DEX 和缺少强制 CodeLLDB', async () => {
  const escaped = resourceFixture();
  escaped.redirects.set(path.join(virtualRoot, jars[0].relative), path.resolve(virtualRoot, '..', 'outside.jar'));
  await assert.rejects(escaped.api.verifyExtensionResources(virtualRoot), /Extension resource escapes root/);
  const noDex = resourceFixture(); noDex.archives.set(noDex.scrcpyPath, []);
  await assert.rejects(noDex.api.verifyExtensionResources(virtualRoot), /scrcpy server lacks classes.dex/);
  for (const value of [{}, { extensionDependencies: [] }, { extensionDependencies: ['other.extension'] }, { extensionPack: ['vadimcn.vscode-lldb'] }]) {
    const f = resourceFixture(); f.savePackage(value);
    await assert.rejects(f.api.verifyExtensionResources(virtualRoot), /CodeLLDB must remain a mandatory extension dependency/);
  }
});

/** 功能：用 VSCE 实际收录结果校验运行资源包含/排除边界；输入冲突放行或缺项清单，输出精确失败；验证：本文件定向入口。 */
test('VSIX 实际清单拒绝开发文件并要求 Profiler 运行资源', async () => {
  const valid = resourceFixture({ list: async () => shipped });
  await valid.api.verifyExtensionResources(virtualRoot);
  const included = resourceFixture({ list: async () => [...shipped, 'resources/profilers/build-bridge.cmd'] });
  await assert.rejects(included.api.verifyExtensionResources(virtualRoot), /exclude development or external runtime files/);
  const missing = resourceFixture({ list: async () => shipped.filter(file => file !== profilerFiles[0]) });
  await assert.rejects(missing.api.verifyExtensionResources(virtualRoot), /include all bundled runtime resources: missing/);
});

/** 功能：各外部边界的原错误必须传播；输入 ADB、归档和读取故障；输出同一错误，ADB 失败时不读取其他资源。 */
test('资源检查传播 ADB 归档和读取错误且不执行资源程序', async () => {
  for (const boundary of ['coreFailure', 'archiveFailure', 'readFailure']) {
    const failure = new Error('模拟资源边界失败：' + boundary);
    const f = resourceFixture({ [boundary]: failure });
    await assert.rejects(f.api.verifyExtensionResources(virtualRoot), error => error === failure);
    if (boundary === 'coreFailure') {
      assert.deepEqual(f.reads, []); assert.deepEqual(f.archiveCalls, []);
    }
  }
});
