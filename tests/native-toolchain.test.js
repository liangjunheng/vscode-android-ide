/**
 * 功能点：Native 工具链来源、ABI 断言及 lldb-server 路径解析。
 * 受影响对象：resolveNativeToolchain、nativeToolchainOverrides、validateNativeAbis、findLldbServer。
 * 复现路径：Node>=22，加载真实模块并构造临时 SDK/NDK，仅隔离配置和文件权限边界，不执行二进制。
 * 测试范围：显式覆盖、项目配置、local.properties、运行时、环境和 SDK 布局、权限错误、canonical ABI 与宿主映射。
 * 执行入口：node --test tests/native-toolchain.test.js。
 * 预期结果：选择明确来源，非法配置和读取错误直接失败，不用其他 ABI 替代目标进程架构。
 * 判据：路径、错误和读取范围断言全部成立；符号发现由 native-project-libraries.test.js 与 native-symbol-selection.test.js 覆盖。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const source = fs.readFileSync(path.join(__dirname, '../src/android-debugger/native-debugger/nativeToolchain.ts'), 'utf8');

/** 功能：加载真实工具链模块；输入测试上下文；输出隔离的配置、目录读取账本及权限故障边界；验证：本文件全部工具链用例。 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-toolchain-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { local: {}, runtime: undefined, sdk: '', adb: 'adb', env: {}, reads: [], denied: undefined };
  const module = { exports: {} };
  const disk = new Proxy(fs, { get(target, key) { if (key === 'readdirSync') return (directory, options) => { state.reads.push(directory); if (directory === state.denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); return fs.readdirSync(directory, options); }; if (key !== 'statSync') return target[key]; return file => { if (file === 'forbidden') throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); return fs.statSync(file); }; } });
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, process: { platform: process.platform, env: state.env }, require(id) {
    if (id === 'node:fs') return disk;
    if (id === '../../sdk') return { sdkRoot: () => state.sdk, adbPath: () => state.adb };
    if (id === '../../projectLocalConfig') return { readProjectLocalConfig: () => state.local };
    if (id === '../../runtimeContext') return { getRuntimeContext: () => state.runtime };
    return require(id);
  } });
  return { root, state, api: module.exports };
}

/** 构造真实 NDK LLVM 标记；输入测试根和版本名，返回绝对目录。 */
function ndk(root, name) { const result = path.join(root, name); fs.mkdirSync(path.join(result, 'toolchains', 'llvm'), { recursive: true }); return result; }
/** 构造普通可执行文件占位，不执行伪二进制；路径验证只关心文件归属与类型。 */
function file(filename, content = '') { fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, content); return filename; }

test('Native toolchain honors project local then runtime and environment', t => {
  const f = fixture(t), localNdk = ndk(f.root, 'local'), bundled = ndk(f.root, 'runtime'), env = ndk(f.root, 'environment');
  const localAdb = file(path.join(f.root, 'local-adb')), runtimeAdb = file(path.join(f.root, 'runtime-adb'));
  f.state.local = { sdkPath: f.root, debugger: { ndkPath: localNdk, adbPath: localAdb } };
  f.state.runtime = { dependencies: { ndkRoot: bundled, adb: runtimeAdb } }; f.state.env.ANDROID_NDK_ROOT = env;
  let result = f.api.resolveNativeToolchain(f.root);
  assert.equal(result.ndkRoot, localNdk); assert.equal(result.adb, localAdb); assert.equal(result.sdkRoot, f.root);
  f.state.local = {}; result = f.api.resolveNativeToolchain(); assert.equal(result.ndkRoot, bundled); assert.equal(result.adb, runtimeAdb); assert.equal(result.sdkRoot, '');
  f.state.runtime = undefined; result = f.api.resolveNativeToolchain(); assert.equal(result.ndkRoot, env); assert.equal(result.adb, 'adb'); assert.equal(result.sdkRoot, '');
});

test('Native toolchain reads Android local.properties for SDK and NDK before runtime fallback', t => {
  const f = fixture(t); const sdk = path.join(f.root, 'android-sdk'); const ndkRoot = ndk(f.root, 'android-ndk');
  fs.mkdirSync(sdk); fs.writeFileSync(path.join(f.root, 'local.properties'), 'sdk.dir=android-sdk\nndk.dir=android-ndk\n');
  const result = f.api.resolveNativeToolchain(f.root);
  assert.equal(result.sdkRoot, sdk); assert.equal(result.ndkRoot, ndkRoot);
});

/**
 * 功能：验证 SDK 菜单保存后的项目值与 Native 既有自动来源共存。
 * 输入：同一项目 JSON、local.properties 和自动发现 SDK，逐项提供不同路径。
 * 输出：项目手动值优先，缺失后使用 sdk.dir，再使用通用自动发现；不创建或改写配置文件。
 * 验证：本文件定向入口；断言每步的完整 SDK 身份及原文件字节。
 */
test('Native SDK keeps project manual priority and local.properties plus automatic discovery', t => {
  const f = fixture(t);
  const manual = path.join(f.root, 'manual-sdk'), gradle = path.join(f.root, 'gradle-sdk'), automatic = path.join(f.root, 'automatic-sdk');
  for (const root of [manual, gradle, automatic]) fs.mkdirSync(root);
  const ndkRoot = ndk(f.root, 'runtime-ndk');
  f.state.env.ANDROID_NDK_ROOT = ndkRoot;
  f.state.sdk = automatic;
  const properties = path.join(f.root, 'local.properties');
  const original = 'sdk.dir=gradle-sdk\n';
  fs.writeFileSync(properties, original);
  f.state.local = { sdkPath: manual };
  assert.equal(f.api.resolveNativeToolchain(f.root).sdkRoot, manual);
  f.state.local = {};
  assert.equal(f.api.resolveNativeToolchain(f.root).sdkRoot, gradle);
  assert.equal(fs.readFileSync(properties, 'utf8'), original);
  fs.rmSync(properties);
  assert.equal(f.api.resolveNativeToolchain(f.root).sdkRoot, automatic);
  assert.equal(fs.existsSync(properties), false);
});

// 符号发现已独立到 projectLibraries/nativeSymbols；本文件只核对真实工具链契约，不调用已删除的目录扫描 API。

test('Native discovery keeps upstream SDK ndk and ndk-bundle layout with PATH ADB fallback', t => {
  const f = fixture(t); f.state.sdk = f.root;
  const older = ndk(f.root, 'ndk/25.2'), latest = ndk(f.root, 'ndk/27.1');
  assert.equal(f.api.resolveNativeToolchain().ndkRoot, latest);
  const sdkAdb = file(path.join(f.root, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'));
  assert.equal(f.api.resolveNativeToolchain().adb, sdkAdb);
  fs.rmSync(path.join(f.root, 'ndk'), { recursive: true });
  const legacy = ndk(f.root, 'ndk-bundle'); assert.equal(f.api.resolveNativeToolchain().ndkRoot, legacy);
  fs.rmSync(legacy, { recursive: true }); assert.throws(() => f.api.resolveNativeToolchain(), /NDK root/);
  assert.notEqual(older, latest);
  f.state.denied = path.join(f.root, 'ndk');
  fs.mkdirSync(f.state.denied);
  assert.throws(() => f.api.resolveNativeToolchain(), { code: 'EACCES' });
  assert.ok(f.state.reads.includes(f.state.denied));
});

test('Native explicit invalid paths and permission errors fail instead of silently falling back', t => {
  const f = fixture(t); const valid = ndk(f.root, 'valid'); f.state.env.ANDROID_NDK_ROOT = valid;
  assert.throws(() => f.api.resolveNativeToolchain(undefined, { ndkRoot: path.join(f.root, 'missing') }), /valid Android NDK/);
  assert.throws(() => f.api.resolveNativeToolchain(undefined, { sdkRoot: path.join(f.root, 'missing') }), /SDK root/);
  assert.throws(() => f.api.resolveNativeToolchain(undefined, { sdkRoot: 'forbidden' }), /permission denied/);
  f.state.local = { debugger: { adbPath: path.join(f.root, 'missing-adb') } }; assert.throws(() => f.api.resolveNativeToolchain(), /ENOENT/);
  f.state.local.debugger.adbPath = f.root; assert.throws(() => f.api.resolveNativeToolchain(), /Invalid Android ADB/);
});

test('Native launch overrides take precedence and ABI fields are validated before runtime use', t => {
  const f = fixture(t); const local = ndk(f.root, 'local'); const override = ndk(f.root, 'override');
  const localSdk = path.join(f.root, 'local-sdk'); const overrideSdk = path.join(f.root, 'override-sdk'); fs.mkdirSync(localSdk); fs.mkdirSync(overrideSdk);
  f.state.local = { sdkPath: localSdk, debugger: { ndkPath: local } };
  const resolved = f.api.resolveNativeToolchain(f.root, { sdkRoot: overrideSdk, ndkRoot: override }); assert.equal(resolved.sdkRoot, overrideSdk); assert.equal(resolved.ndkRoot, override);
  const parsed = f.api.nativeToolchainOverrides({ sdkRoot: overrideSdk, ndkRoot: override }); assert.equal(parsed.sdkRoot, overrideSdk); assert.equal(parsed.ndkRoot, override);
  assert.throws(() => f.api.nativeToolchainOverrides({ sdkRoot: '' }), /non-empty path/);
  for (const abi of ['armeabi', 'armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64']) {
    assert.doesNotThrow(() => f.api.validateNativeAbis({ abiSupported: [abi], abi }));
  }
  assert.doesNotThrow(() => f.api.validateNativeAbis({}));
  for (const abiSupported of [[], ['mips'], 'arm64-v8a', [false]]) assert.throws(() => f.api.validateNativeAbis({ abiSupported }), /abiSupported/);
  for (const abi of ['mips', 'select', 'auto', '', false, null]) assert.throws(() => f.api.validateNativeAbis({ abi }), /Invalid Native ABI/);
});

test('Native lldb-server matches all upstream ABI host tags and clang layouts in original order', t => {
  const f = fixture(t); const root = ndk(f.root, 'ndk');
  for (const [abi, arch] of [['armeabi', 'arm'], ['armeabi-v7a', 'arm'], ['arm64-v8a', 'aarch64'], ['x86', 'i386'], ['x86_64', 'x86_64']]) assert.equal(f.api.lldbServerArch(abi), arch);
  assert.throws(() => f.api.lldbServerArch('mips'), /Unsupported Android ABI/);
  for (const [platform, host] of [['win32', 'windows-x86_64'], ['darwin', 'darwin-x86_64'], ['linux', 'linux-x86_64']]) {
    const llvm = path.join(root, 'toolchains', 'llvm', 'prebuilt', host);
    file(path.join(llvm, 'AndroidVersion.txt'), '18.0.1\r\n');
    const candidates = ['lib64/clang/18.0.1', 'lib/clang/18.0.1', 'lib/clang/18'].map(base => file(path.join(llvm, base, 'lib/linux/aarch64/lldb-server')));
    for (const candidate of candidates) { assert.equal(f.api.findLldbServer(root, 'arm64-v8a', platform), candidate); fs.rmSync(candidate); }
    assert.throws(() => f.api.findLldbServer(root, 'arm64-v8a', platform), /Could not locate/);
  }
  assert.throws(() => f.api.findLldbServer(path.join(f.root, 'absent'), 'arm64-v8a'), /ENOENT/);
});
