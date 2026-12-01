/**
 * 功能点：官方 Profiler ART/simpleperf parser 的 Java 25 NDJSON Bridge。
 * 受影响对象：BridgeMain、官方 parser JAR、官方运行时依赖、资源 provenance 和 Bridge 构建入口。
 * 复现路径：先用 Android Studio JBR25 执行 resources/profilers/build-bridge.cmd；再向 profiler-bridge.jar 发送 NDJSON。
 * 测试范围：资源 SHA256、JBR25 编译、解析协议与错误退出，以及官方 gRPC 满块和尾块的下载完整性。
 * 执行入口：node --test tests/profiler-parser-bridge.test.js；真实 ART/simpleperf 样本存在时由 BRIDGE_ART_FIXTURE/BRIDGE_SIMPLEPERF_FIXTURE 传入。
 * 预期结果：Bridge 只调用官方 ArtTraceParser/SimpleperfTraceParser；成功输出完整统一 JSON，失败输出 ok=false、stderr 诊断和非零退出码。
 * 判据：测试中的资源、构建、协议和错误断言全部通过；没有样本时明确跳过真实 parser 成功用例，不以伪造输入冒充通过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const resources = path.join(root, 'resources', 'profilers');
const provenance = JSON.parse(fs.readFileSync(path.join(resources, 'android-profilers-provenance.json'), 'utf8'));
const bridge = path.join(resources, 'profiler-bridge.jar');
const javaHomes = [
  process.env.ANDROID_STUDIO_JBR,
  process.env.ANDROID_STUDIO_HOME && path.join(process.env.ANDROID_STUDIO_HOME, 'jbr'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Android Studio', 'jbr'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.jdks', 'jbrsdk_jcef-25.0.5.1'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.jdks', 'ms-25.0.5.1'),
  'C:\\Program Files\\Android\\Android Studio\\jbr',
].filter(Boolean);
const javaHome = javaHomes.find(home => fs.existsSync(path.join(home, 'bin', 'java.exe')) || fs.existsSync(path.join(home, 'bin', 'java')));
const java = javaHome ? path.join(javaHome, process.platform === 'win32' ? 'bin/java.exe' : 'bin/java') : null;
const javac = javaHome ? path.join(javaHome, process.platform === 'win32' ? 'bin/javac.exe' : 'bin/javac') : null;

// 功能：读取资源并计算 SHA256；输入资源文件和 provenance；输出十六进制摘要；验证：资源完整性用例。
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 功能：校验官方节点的源码定位字段；输入任意解析树节点；输出无副作用断言；验证：ART/simpleperf 定位字段回归。
function assertLocationShape(node) {
  if (node.location) {
    if (node.location.native === false) {
      assert.equal(typeof node.location.className, 'string');
      assert.equal(typeof node.location.methodName, 'string');
      assert.equal(typeof node.location.signature, 'string');
    } else {
      assert.equal(node.location.native, true);
      assert.equal(typeof node.location.classOrNamespace, 'string');
      assert.equal(typeof node.location.name, 'string');
      assert.ok(Array.isArray(node.location.parameters));
      assert.ok(node.location.parameters.every(parameter => typeof parameter === 'string'));
      assert.equal(typeof node.location.fileName, 'string');
      assert.match(node.location.vAddress, /^-?\d+$/);
      assert.equal(typeof node.location.isUserCode, 'boolean');
    }
  }
  for (const child of node.children ?? []) assertLocationShape(child);
}

// 功能：启动 Bridge 并收集单请求结果；输入请求对象；输出进程状态、stdout 和 stderr；验证：协议和错误用例。
function runBridge(request) {
  assert.ok(java, '未找到 Android Studio JBR25；先设置 ANDROID_STUDIO_JBR');
  assert.ok(fs.existsSync(bridge), '先执行 resources/profilers/build-bridge.cmd');
  return spawnSync(java, ['-cp', bridge + path.delimiter + path.join(resources, '*'), 'android.profiler.bridge.BridgeMain'], { input: JSON.stringify(request) + '\n', encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 120000 });
}

// 功能：用本地 gRPC 服务验证实际运行 JAR 的下载边界；输出完整下载或进程错误；验证：ProfilerDownloadProbe.java。
test('桥接器接收 4 MiB 与 6 MiB 数据块，录制间隔不消耗启停预算', { skip: !java || !javac }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-download-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dependencies = path.join(resources, '*');
  const compilation = spawnSync(javac, ['-encoding', 'UTF-8', '-cp', dependencies, '-d', directory, path.join(__dirname, 'ProfilerDownloadProbe.java')], { encoding: 'utf8', timeout: 15000 });
  assert.ifError(compilation.error);
  assert.equal(compilation.status, 0, compilation.stderr);
  const result = spawnSync(java, ['-cp', directory + path.delimiter + dependencies, 'android.profiler.bridge.ProfilerDownloadProbe', path.join(directory, 'capture.trace')], { encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

// 功能：确认 provenance 中的官方 JAR 与仓库资源逐项一致；输入 provenance 文件；输出无副作用校验；验证：资源校验入口。
test('官方 Profiler 资源与 provenance SHA256 一致', () => {
  assert.equal(provenance.version, 'AI-261.26222.65.2614.16379836');
  assert.ok(Array.isArray(provenance.dependencies));
  for (const dependency of provenance.dependencies) {
    const file = path.join(root, dependency.target);
    assert.ok(fs.statSync(file).isFile(), dependency.target);
    assert.equal(sha256(file), dependency.sha256, dependency.target);
    assert.ok(dependency.source);
    assert.ok(dependency.licenseSource);
  }
});

// 功能：确认源码以 Java 25 构建并且没有旧 class 缺失；输入 Bridge 源码和 JBR；输出编译校验；验证：构建回归。
test('Bridge 使用 Android Studio JBR25 编译', { skip: !javac || !java }, () => {
  const version = spawnSync(java, ['-version'], { encoding: 'utf8' });
  assert.match((version.stderr || '') + (version.stdout || ''), /version "25\./);
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-bridge-'));
  const result = spawnSync(javac, ['--release', '25', '-encoding', 'UTF-8', '-cp', path.join(resources, '*'), '-d', output, path.join(root, 'src/android-profiler-bridge/BridgeMain.java')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(path.join(output, 'android/profiler/bridge/BridgeMain.class')));
});

// 功能：确认输入错误严格返回 ok=false、stderr 诊断和退出码 2；输入不存在 trace；输出错误协议；验证：异常请求路径。
test('Bridge 拒绝不存在的输入并返回严格错误协议', { skip: !java }, () => {
  const result = runBridge({ operation: 'parseArt', input: path.join(root, 'does-not-exist.trace'), traceId: 1 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /existing regular file/);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, type: 'input', error: result.stderr.trim().replace(/^Profiler bridge: /, '') });
});

// 功能：确认协议字段、数值和 operation 校验不能绕过；输入三类非法请求；输出统一输入错误及退出码 2；验证：边界协议。
test('Bridge 拒绝未知 operation、缺字段和负 traceId', { skip: !java }, () => {
  for (const request of [
    { operation: 'other', input: __filename, traceId: 1 },
    { operation: 'parseArt', input: __filename },
    { operation: 'parseArt', input: __filename, traceId: -1 },
  ]) {
    const result = runBridge(request);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, false);
  }
});

// 功能：调用官方 ART parser 的真实成功路径；输入 AOSP/Studio .art 样本路径；输出统一树和时间字段；验证：可选真实 fixture。
test('Bridge 解析官方 ART 样本', { skip: !process.env.BRIDGE_ART_FIXTURE || !java }, () => {
  const result = runBridge({ operation: 'parseArt', input: path.resolve(process.env.BRIDGE_ART_FIXTURE), traceId: 42 });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.type, 'art');
  assert.equal(output.traceId, 42);
  assert.ok(Array.isArray(output.threads));
  assert.ok(Array.isArray(output.trees));
  assert.equal(typeof output.start, 'number');
  assert.equal(typeof output.duration, 'number');
  assert.ok(Number.isFinite(output.start));
  assert.ok(Number.isFinite(output.duration));
  assert.ok(output.duration >= 0);
  assert.equal(typeof output.samples, 'number');
  assert.ok(Number.isFinite(output.samples));
  assert.equal(typeof output.lostSamples, 'number');
  assert.ok(output.trees.length > 0);
  for (const root of output.trees) {
    assert.equal(Number.isInteger(root.threadId), true);
    assert.ok(root.threadId > 0);
    assert.match(root.startGlobalNs, /^-?\d+$/);
    assert.match(root.endGlobalNs, /^-?\d+$/);
    assert.match(root.startThreadNs, /^-?\d+$/);
    assert.match(root.endThreadNs, /^-?\d+$/);
    assert.ok(Array.isArray(root.children));
    assertLocationShape(root);
  }
});

// 功能：调用官方 simpleperf parser 的真实成功路径；输入官方 simpleperf 样本路径；输出样本计数和树；验证：可选真实 fixture。
test('Bridge 解析官方 simpleperf 样本', { skip: !process.env.BRIDGE_SIMPLEPERF_FIXTURE || !java }, () => {
  const result = runBridge({ operation: 'parseSimpleperf', input: path.resolve(process.env.BRIDGE_SIMPLEPERF_FIXTURE), traceId: 43 });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.type, 'simpleperf');
  assert.equal(output.traceId, 43);
  assert.ok(Array.isArray(output.threads));
  assert.ok(Array.isArray(output.trees));
  assert.ok(Number.isInteger(output.samples));
  assert.ok(output.samples > 0);
  assert.ok(Number.isInteger(output.lostSamples));
  assert.ok(output.trees.length > 0);
  for (const root of output.trees) {
    assert.equal(Number.isInteger(root.threadId), true);
    assert.ok(root.threadId > 0);
    assert.match(root.startGlobalNs, /^-?\d+$/);
    assert.match(root.endGlobalNs, /^-?\d+$/);
    assert.match(root.startThreadNs, /^-?\d+$/);
    assert.match(root.endThreadNs, /^-?\d+$/);
    assertLocationShape(root);
  }
});
