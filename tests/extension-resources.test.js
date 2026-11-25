/**
 * 功能点：完整扩展资源检查的聚合与失败阻断，不运行真实资源、调试器或编译器。
 * 受影响对象：verify-extension-resources.cjs，JVM/Gradle JAR、ADB 委托、scrcpy、许可、CodeLLDB 声明和 .vscodeignore 白名单。
 * 复现路径：Node>=22，读取检查脚本后在 VM 中替换 fs、unzipper 和 ADB 检查；所有资源只存在内存中。
 * 测试范围：正常聚合、JAR 主类与全部必需类、许可/类型/空文件/路径越界、scrcpy、外部扩展声明及白名单精确行。
 * 执行入口：node --test tests/extension-resources.test.js；也由 npm test 发现。
 * 预期结果：完整资源通过，任一缺项或原始 IO/归档/ADB 错误严格传播；不调用真实资源检查或设备进程。
 * 判据：检查缺项、错误吞没、访问未声明资源/模块或调用真实资源程序均失败；本测试不证明真实产物已构建或运行。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'scripts/verify-extension-resources.cjs'), 'utf8');
const virtualRoot = path.join(root, 'tests/fixtures/virtual-extension');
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
const required = [
  ...jars.map(jar => jar.relative), '.vscodeignore',
  'resources/jvm-debugger/LICENSE', 'resources/gradle-tooling-LICENSE.txt',
  'resources/scrcpy/scrcpy-server.jar', 'resources/scrcpy/scrcpy-LICENSE.txt',
  'src/android-debugger/native-debugger/upstream/LICENSE', 'resources/licenses/Apache-2.0/legalcode.txt', 'package.json',
];

/** 功能：构造完全内存化的完整资源；输入可选故障替身；输出 API、资源及调用记录；验证：只允许声明 IO，未声明依赖直接失败。 */
function resourceFixture({ coreFailure, archiveFailure, readFailure } = {}) {
  const files = new Map(required.map(relative => [path.join(virtualRoot, relative), Buffer.from('测试资源，不可执行')]));
  const archives = new Map();
  files.set(path.join(virtualRoot, '.vscodeignore'), Buffer.from('**\n!resources/!(lldb)/**\n'));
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
  assert.deepEqual([...new Set(f.reads)].sort(), [...f.files.keys()].sort());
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
      await assert.rejects(f.api.verifyExtensionResources(virtualRoot), fault === 'missing' ? /缺少模拟资源/ : fault === 'empty' ? /Empty extension resource/ : /Extension resource is not a file/);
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
  const excluded = resourceFixture();
  excluded.files.set(path.join(virtualRoot, '.vscodeignore'), Buffer.from('**\n!package.json\n'));
  await assert.rejects(excluded.api.verifyExtensionResources(virtualRoot), /VSIX packaging must include/);
  for (const value of [{}, { extensionDependencies: [] }, { extensionDependencies: ['other.extension'] }, { extensionPack: ['vadimcn.vscode-lldb'] }]) {
    const f = resourceFixture(); f.savePackage(value);
    await assert.rejects(f.api.verifyExtensionResources(virtualRoot), /CodeLLDB must remain a mandatory extension dependency/);
  }
});

/** 功能：打包白名单必须为独立精确行；输入注释、近似白名单及 CRLF；输出拒绝错误声明或正常通过，无真实资源访问。 */
test('VSIX 白名单只接受精确行', async () => {
  for (const line of ['# !resources/!(lldb)/**', '!resources/**', '!resources/!(lldb)/*', '!resources/!(lldb)/**/extra', '!resources/!(lldb)/** # 注释']) {
    const f = resourceFixture();
    f.files.set(path.join(virtualRoot, '.vscodeignore'), Buffer.from('**\n' + line + '\n'));
    await assert.rejects(f.api.verifyExtensionResources(virtualRoot), /VSIX packaging must include/);
  }
  const valid = resourceFixture();
  valid.files.set(path.join(virtualRoot, '.vscodeignore'), Buffer.from('**\r\n  !resources/!(lldb)/**  \r\n'));
  await valid.api.verifyExtensionResources(virtualRoot);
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
