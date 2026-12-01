const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { transformSync } = require('esbuild');
const os = require('node:os');
const { performance } = require('node:perf_hooks');

// 功能点：同次 Tooling API 模型的任务与真实应用/库变体能力传输，禁止名称猜测和协议降级。
// 受影响对象：GradleToolingServer.query/readVariants、GradleToolingClient.query、VariantTask、validateAndroidVariants/validateVariantTasks 及缓存使用者。
// 复现路径：安装项目依赖；单元入口替换 Java 进程，真实入口额外提供已打包 JAR、JDK 和下述环境变量。
// 测试范围：项目 JDK/SDK 的精确进程路径、子进程环境隔离及切换关闭屏障、刷新、大包分片、取消、变体/完整任务能力、签名候选隔离、严格协议与真实 Gradle JVM。
// 自检入口：node --check tests/gradle-tooling.test.js、esbuild.transformSync 解析 src/android-compiler/gradleTooling.ts 与 git diff --check；只检查语法与差异，不执行测试或落盘。
// 执行入口：npm test（package.json 声明的测试入口）；真实环境配置见各可选入口。
// 预期结果：能力布尔值与模型完全一致，目标标记唯一，失败不返回空模型或执行回落。
// 判据：断言全部通过才成功；真实入口跳过不代表真实 Gradle/AGP 验证通过。

/**
 * 功能：核对 Tooling action 显式接收服务进程的项目 SDK 环境。
 * 输入：当前 Java 服务源码；输出缺少环境传递时拒绝，防止只给宿主服务设置而漏给 Gradle。
 * 验证：本文件定向入口；此静态断言不替代真实 Gradle 环境验证。
 */
test('Tooling action passes the service project environment to Gradle', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradle-tooling/GradleToolingServer.java'), 'utf8');
  assert.match(source, /\.setJavaHome\(new File\(System\.getProperty\("java\.home"\)\)\)\s*\.setEnvironmentVariables\(System\.getenv\(\)\)/);
});

/// 功能：加载当前生产客户端及共享校验器，不复制协议实现。
/// 输入：可选依赖替换表，未替换依赖直接使用当前 Node.js 模块。
/// 输出：编译后的生产模块导出。
/// 验证：本文件全部客户端和共享校验用例。
function loadClient(deps = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleTooling.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, Buffer, process, require: id => deps[id] || require(id) });
  return module.exports;
}

/// 功能：创建使用真实文件系统、Java 进程和打包服务的客户端。
/// 输入：项目已完成服务打包，当前环境具备 JDK 与 Gradle 分发包访问条件。
/// 输出：真实 GradleToolingClient 实例。
/// 验证：本文件两个可选真实工程入口。
function realClient() {
  return new (loadClient().GradleToolingClient)(path.resolve(__dirname, '..'));
}

/// 功能：为显式启用的真实工程入口提供必需的 JDK 参数，不依赖 PATH 或客户端回落。
/// 输入：运行入口前设置的绝对 JAVA_HOME，目录中必须有平台对应的 Java 可执行文件。
/// 输出：真实查询所需的 home/java；缺失、相对路径或文件无效时立即失败。
/// 验证：本文件两个可选真实工程入口。
function realRuntime() {
  assert.ok(process.env.JAVA_HOME && path.isAbsolute(process.env.JAVA_HOME), '真实入口必须提供绝对 JAVA_HOME');
  const home = path.resolve(process.env.JAVA_HOME);
  const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  assert.ok(fs.statSync(java).isFile(), java);
  return { home, java };
}

/// 功能：将模型编码为三字段成功响应，允许调用方主动构造非法 JSON 字段。
/// 输入：canonical root 及含 variants/variantTasks 的原始元数据 JSON 字符串；非法用例可传坏结构。
/// 输出：带换行的真实服务协议行。
/// 验证：刷新、能力传递、大包分片及非法协议用例。
function response(root, variantsJson) {
  return 'S\t' + [root, variantsJson].map(value => Buffer.from(value).toString('base64url')).join('\t') + '\n';
}

/// 功能：仅替换 Java 进程和文件系统入口，保留真实客户端、协议及严格校验。
/// 输入：可选 canonical root 映射，用于复现路径别名规范化。
/// 输出：客户端、进程事件、请求记录、响应入口和生产共享校验器。
/// 验证：本文件全部无真实 Gradle 依赖的协议用例。
function fixture(canonicalize = root => root) {
  const children = [], writes = [];
  const deps = {
    'node:fs': { statSync: () => ({ isFile: () => true }), realpathSync: { native: canonicalize } },
    'node:child_process': { spawn: (...args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = new Writable({ write(chunk, _encoding, done) { writes.push(chunk.toString()); done(); } });
      child.args = args;
      child.exitCode = null; child.signalCode = null;
      child.finish = (code = 0) => { child.exitCode = code; child.stdout.end(); child.stderr.end(); child.emit('close', code); };
      children.push(child); return child;
    } },
  };
  const exports = loadClient(deps);
  const client = new exports.GradleToolingClient('/extension');
  // 功能：发送合法结构的模型；输入允许空任务或空变体，输出交给真实客户端校验。
  const reply = (root, variants = [], variantTasks = []) => children.at(-1).stdout.write(response(root, JSON.stringify({ variants, variantTasks })));
  const runtime = { home: path.resolve('/selected jdk'), java: path.resolve('/selected jdk/bin/java') };
  // 功能：以精确 JDK 和可选 SDK 发起生产查询；输入根、信号和路径；输出模型 Promise；验证：复用、环境隔离及关闭屏障用例。
  const query = (root, signal, selected = runtime, sdk) => client.query(root, signal, selected, sdk);
  return { client, query, runtime, children, writes, reply, validateAndroidVariants: exports.validateAndroidVariants };
}

// 功能点：每次查询都刷新完整模型，大响应分片不丢字段，关闭等待进程完成。
// 受影响对象：客户端 query/dispose、任务和变体数组及进程所有权。
// 复现路径：连续返回两个不同模型，再分片发送超过 256 KiB 的任务和变体响应。
// 测试范围：连接复用、真实布尔刷新、空变体、大包分片、关闭后拒绝查询。
// 执行入口：npm test，测试名称 Tooling API reuses one process。
// 预期结果：每次收到最新完整结构且只启动一个进程，dispose 等待 close。
// 判据：字段与输入逐项相等，请求次数为三，关闭前不提前完成。
test('Tooling API reuses one process and requests a fresh model on every query', async () => {
  const f = fixture();
  for (const [name, installable] of [['debug', false], ['release', true]]) {
    const variants = [variant(':app', name, { debuggable: installable, buildable: !installable, installable })];
    const variantTasks = [task(installable ? ':app:deployArtifact' : ':app:compileArtifact', ':app', name,
      installable ? 'install' : 'assemble', installable)];
    const pending = f.query('/project', new AbortController().signal);
    f.reply('/project', variants, variantTasks);
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { variants, variantTasks, tasks: variantTasks.map(row => row.path) });
  }
  const variants = Array.from({ length: 5000 }, (_, i) => variant(':app', 'variant' + i, { debuggable: i % 2 === 0 }));
  const variantTasks = variants.map((row, i) => task(':app:compileArtifact' + i, ':app', row.name, 'assemble', row.debuggable));
  const large = { tasks: variantTasks.map(row => row.path), variants, variantTasks };
  assert.ok(JSON.stringify(large).length > 256 * 1024);
  const pending = f.query('/project', new AbortController().signal);
  const line = response('/project', JSON.stringify({ variants: large.variants, variantTasks: large.variantTasks }));
  for (let offset = 0; offset < line.length; offset += 16384) f.children[0].stdout.write(line.slice(offset, offset + 16384));
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), large);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].args[0], f.runtime.java);
  assert.deepEqual(Array.from(f.children[0].args[1]), ['-jar', path.join('/extension', 'resources', 'gradle-tooling-server.jar')]);
  assert.equal(f.writes.filter(line => line.startsWith('Q\t')).length, 3);
  let closed = false;
  const disposal = f.client.dispose().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  f.children[0].finish(); await disposal;
  await assert.rejects(f.query('/project', new AbortController().signal), /disposed/);
});

// 功能点：项目 SDK 只覆盖所属 Tooling 子进程环境，未指定 SDK 保持原 spawn 选项。
// 受影响对象：GradleToolingClient.query/start、process.env 和子进程 options。
// 复现路径：分别使用未提供、空字符串和含空格 SDK 查询，再用相同路径查询另一根。
// 测试范围：两个 Android 环境变量、继承变量、无 SDK 不新增 env、同路径复用及宿主不变。
// 执行入口：node --test tests/gradle-tooling.test.js。
// 预期结果：项目覆盖仅存在于独立 env 对象，相同 JDK/SDK 跨根复用一个服务。
// 判据：完整环境、options 自有字段、进程/请求次数和原宿主环境均精确匹配。
for (const sdk of [undefined, '', path.resolve('/project sdk with spaces')]) test(`Tooling API isolates the child SDK environment for ${sdk === undefined ? 'unset' : sdk === '' ? 'empty' : 'configured'} SDK`, async () => {
  const inherited = { ...process.env };
  const f = fixture();
  const first = f.query('/first-project', new AbortController().signal, f.runtime, sdk);
  f.reply('/first-project'); await first;
  const options = f.children[0].args[2];
  assert.equal(options.stdio, 'pipe');
  assert.equal(options.windowsHide, true);
  if (sdk) {
    assert.notEqual(options.env, process.env);
    assert.deepEqual({ ...options.env }, { ...inherited, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk });
  } else {
    assert.deepEqual(Object.keys(options).sort(), ['stdio', 'windowsHide']);
    assert.equal(Object.hasOwn(options, 'env'), false);
  }
  const second = f.query('/second-project', new AbortController().signal, f.runtime, sdk);
  f.reply('/second-project');
  assert.deepEqual(Array.from((await second).tasks), []);
  assert.equal(f.children.length, 1);
  assert.equal(f.writes.filter(line => line.startsWith('Q\t')).length, 2);
  assert.deepEqual({ ...process.env }, inherited);
  const closing = f.client.dispose(); f.children[0].finish(); await closing;
});

// 功能点：JDK 或 SDK 变化时先关闭旧 Tooling 服务，再用项目新路径启动下一次查询。
// 受影响对象：GradleToolingClient.query、closeSession、dispose 和服务子进程。
// 复现路径：完成第一次查询，挂起旧进程 close，发起 JDK 切换或 SDK 新增/切换/移除请求。
// 测试范围：Java 路径、SDK 环境、真实 close 前禁止启动或写新请求，取消及停用不创建替换进程。
// 执行入口：node --test tests/gradle-tooling.test.js。
// 预期结果：收到旧服务 close 后才启动新服务，提前取消或停用则不启动。
// 判据：查询结果、EOF、启动/请求次数、环境、退出等待和错误均与输入一致。
for (const change of ['JDK', 'SDK-add', 'SDK-switch', 'SDK-remove']) for (const mode of ['switch', 'cancel', 'dispose']) test(`Tooling API waits for the old ${change} service before ${mode}`, async () => {
  const inherited = { ...process.env };
  const f = fixture();
  const sdk = change === 'SDK-switch' || change === 'SDK-remove' ? path.resolve('/old sdk') : undefined;
  const nextSdk = change === 'JDK' || change === 'SDK-remove' ? undefined : path.resolve('/new sdk');
  const first = f.query('/project', new AbortController().signal, f.runtime, sdk);
  f.reply('/project'); await first;
  const next = change === 'JDK' ? { home: path.resolve('/new jdk'), java: path.resolve('/new jdk/bin/java') } : f.runtime;
  const controller = new AbortController();
  const waiting = f.query('/project', controller.signal, next, nextSdk);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].stdin.writableEnded, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.children.length, 1);
  assert.equal(f.writes.filter(line => line.startsWith('Q\t')).length, 1);
  await assert.rejects(f.query('/project', new AbortController().signal, next, nextSdk), /already running/);
  if (mode === 'switch') {
    f.children[0].finish(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.children.length, 2);
    assert.equal(f.children[1].args[0], next.java);
    if (nextSdk) assert.deepEqual({ ...f.children[1].args[2].env }, { ...inherited, ANDROID_HOME: nextSdk, ANDROID_SDK_ROOT: nextSdk });
    else assert.equal(Object.hasOwn(f.children[1].args[2], 'env'), false);
    f.reply('/project');
    assert.deepEqual(Array.from((await waiting).tasks), []);
    assert.equal(f.writes.filter(line => line.startsWith('Q\t')).length, 2);
    const closing = f.client.dispose(); f.children[1].finish(); await closing;
  } else {
    const rejected = assert.rejects(waiting, mode === 'cancel' ? /cancelled/ : /disposed/);
    if (mode === 'cancel') controller.abort(new Error('cancelled'));
    const closing = mode === 'dispose' ? f.client.dispose() : undefined;
    f.children[0].finish(); await rejected; await closing;
    assert.equal(f.children.length, 1);
    assert.equal(f.writes.filter(line => line.startsWith('Q\t')).length, 1);
    await f.client.dispose();
  }
  assert.deepEqual({ ...process.env }, inherited);
});

// 功能点：能力不依据 debug/release 名称推断，并以 canonical root 核对响应。
// 受影响对象：query、validateAndroidVariants、路径规范化和模型调用者。
// 复现路径：别名目录映射到 canonical root，任务包含 application 和 library，返回库的 raw debuggable=true、buildable=true、installable=false。
// 测试范围：application/library、buildable 与 debuggable/installable 能力组合、大小写、根/嵌套模块、同名跨模块、非 Android 空数组。
// 执行入口：npm test，测试名称 Tooling API preserves actual。
// 预期结果：kind、buildable、debuggable、installable 和模块身份原样传递，任务不能生成额外变体。
// 判据：完整结构相等、library 变体保留且不可安装、请求使用 canonical root。
test('Tooling API preserves actual debuggable and installable values and canonical root without name inference', async () => {
  const f = fixture(() => '/canonical/project');
  const variants = [
    { modulePath: ':app', name: 'debug', debuggable: false, kind: 'application', buildable: true, installable: false },
    { modulePath: ':app', name: 'release', debuggable: true, kind: 'application', buildable: true, installable: true },
    { modulePath: ':app', name: 'DebugCallstack', debuggable: true, kind: 'application', buildable: true, installable: false },
    { modulePath: ':nested:app', name: 'release', debuggable: false, kind: 'application', buildable: true, installable: true },
    { modulePath: ':', name: 'rootVariant', debuggable: true, kind: 'application', buildable: true, installable: true },
    { modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: false },
  ];
  const variantTasks = variants.flatMap((row, index) => {
    const prefix = row.modulePath === ':' ? ':' : row.modulePath + ':';
    return (row.installable ? ['assemble', 'install'] : ['assemble']).map(action =>
      task(prefix + action + 'Artifact' + index, row.modulePath, row.name, action, row.kind === 'application' && row.debuggable));
  });
  const pending = f.query('/alias', new AbortController().signal);
  f.reply('/canonical/project', variants, variantTasks);
  const model = await pending;
  assert.deepEqual(JSON.parse(JSON.stringify(model)), { tasks: variantTasks.map(row => row.path), variants, variantTasks });
  // application 的能力组合以及 library 的 raw debuggable 必须逐项保留，不能按名称重算。
  assert.deepEqual(Array.from(model.variants.slice(0, 4), variant => [variant.debuggable, variant.kind, variant.buildable, variant.installable]),
    [[false, 'application', true, false], [true, 'application', true, true], [true, 'application', true, false], [false, 'application', true, true]]);
  assert.deepEqual(JSON.parse(JSON.stringify(model.variants.at(-1))), { modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: false });
  assert.equal(f.writes[0], 'Q\t' + Buffer.from('/canonical/project').toString('base64url') + '\n');
  const empty = f.query('/alias', new AbortController().signal);
  f.reply('/canonical/project');
  assert.deepEqual(JSON.parse(JSON.stringify(await empty)), { tasks: [], variants: [], variantTasks: [] });
  const disposal = f.client.dispose(); f.children[0].finish(); await disposal;
});

// 功能点：共享校验器用于服务与缓存，严格拒绝缺字段、坏布尔、非法路径和重复身份。
// 受影响对象：validateAndroidVariants 及其所有模型/缓存调用者。
// 复现路径：直接传入合法数组、非数组、非法记录及重复模块/名称组合。
// 测试范围：根模块、嵌套模块、跨模块同名、kind/buildable/debuggable/installable 各自缺失/非法/继承字段、库禁止安装、分隔符、控制字符和名称注入。
// 执行入口：npm test，测试名称 Android variants validator。
// 预期结果：合法布尔原样返回，非法输入抛错，不转型、不回落。
// 判据：所有非法样本均抛 Invalid，合法结果完全相等。
test('Android variants validator strictly checks model and cache values', () => {
  const { validateAndroidVariants } = loadClient();
  const valid = { modulePath: ':app', name: 'release', debuggable: true, kind: 'application', buildable: true, installable: true };
  const invalid = [null, {}, '[]', [null], [[]], [false], [{}], Array(1), [Object.create(valid)],
    // 每次只删一个字段或移到原型，避免同时缺字段掩盖实际校验分支。
    ...Object.keys(valid).map(field => [Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field))]),
    ...Object.keys(valid).map(field => [Object.assign(Object.create({ [field]: valid[field] }),
      Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field)))]),
    [valid, valid], [valid, { ...valid, kind: 'library', installable: false }],
    [{ ...valid, extra: true }], [{ ...valid, kind: 'library' }],
    ...[undefined, '', 'other', 'APPLICATION', 'Library', true, 1, null, {}, [], new String('application')].map(kind => [{ ...valid, kind }]),
    ...[undefined, 'true', 'false', 0, 1, null, {}, [], new Boolean(true)].map(buildable => [{ ...valid, buildable }]),
    ...[undefined, 'true', 'false', 0, 1, null, {}, [], new Boolean(true)].map(debuggable => [{ ...valid, debuggable }]),
    ...[undefined, 'true', 'false', 0, 1, null, {}, [], new Boolean(false)].map(installable => [{ ...valid, installable }]),
    ...['app', '', '::app', ':app:', ':a::b', ':a/b', ':a\\b', ':a\tb', ':a\nb', ':a\0b', ':a?b', ':a|b', ':a<b', ':.', ':a:..', ': ']
      .map(modulePath => [{ ...valid, modulePath }]),
    ...['', 'paid-debug', 'paid.debug', '1debug', ' debug', 'debug\n', 'debug:release', null, 1]
      .map(name => [{ ...valid, name }]),
  ];
  for (const input of invalid) assert.throws(() => validateAndroidVariants(input), /Invalid/, JSON.stringify(input));
  const expected = [valid,
    { ...valid, modulePath: ':', installable: false },
    { ...valid, modulePath: ':nested:app', debuggable: false, installable: true },
    { ...valid, modulePath: ':other:app', debuggable: false, buildable: false, installable: false },
    { modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: false }];
  assert.deepEqual(JSON.parse(JSON.stringify(validateAndroidVariants(expected))), expected);
  assert.deepEqual(Array.from(validateAndroidVariants([])), []);
});

function variant(modulePath, name, options = {}) {
  return { modulePath, name, debuggable: false, kind: 'application', buildable: true, installable: false, ...options };
}
function task(pathname, modulePath, variantName, action, debuggable = false) {
  return { path: pathname, modulePath, variant: variantName, action, debuggable };
}

/// 功能：验证任务角色、关联和能力严格来自 provider 元数据。
/// 输入：任务名刻意不含变体名，及应用/库合法与非法模型。
/// 输出：合法模型通过，错误关联、重复角色和能力矛盾拒绝。
/// 验证：node --test tests/gradle-tooling.test.js。
test('variant task validation requires exact non-empty association and unique assemble bundle install roles', () => {
  const { validateVariantTasks } = loadClient();
  const app = variant(':app', 'GoogleDebugCallstack', { debuggable: false, installable: true });
  const lib = variant(':lib', 'release', { kind: 'library', buildable: true, installable: false });
  const rows = [task(':app:assembleProvider', ':app', app.name, 'assemble'), task(':app:bundleProvider', ':app', app.name, 'bundle'), task(':app:installProvider', ':app', app.name, 'install')];
  assert.deepEqual(JSON.parse(JSON.stringify(validateVariantTasks([...rows, task(':lib:assembleProvider', ':lib', lib.name, 'assemble')], [app, lib]))), [...rows, task(':lib:assembleProvider', ':lib', lib.name, 'assemble')]);
  for (const bad of [
    [...rows, task(':app:anotherAssembleProvider', ':app', app.name, 'assemble')],
    [...rows, task(':app:bad', ':app', '', 'assemble')],
    [...rows, task(':app:bad', ':other', app.name, 'assemble')],
    [...rows, task(':lib:installProvider', ':lib', lib.name, 'install')],
  ]) assert.throws(() => validateVariantTasks(bad, [app, lib]), /Invalid/);
  const noBuild = variant(':app', 'debug', { buildable: false });
  assert.deepEqual(Array.from(validateVariantTasks([], [noBuild])), []);
});

/// 功能：验证库只允许 assemble，buildable/installable 与 provider 是否存在一致。
/// 输入：应用缺 install、应用有 install、库含 assemble 的三组模型。
/// 输出：一致模型通过，不一致模型拒绝。
/// 验证：node --test tests/gradle-tooling.test.js。
test('variant capabilities equal provider existence and libraries are assemble-only', () => {
  const { validateVariantTasks } = loadClient();
  const app = variant(':app', 'release', { buildable: true, installable: false });
  const assemble = task(':app:assembleProvider', ':app', 'release', 'assemble');
  assert.deepEqual(JSON.parse(JSON.stringify(validateVariantTasks([assemble], [app]))), [assemble]);
  assert.throws(() => validateVariantTasks([], [app]), /build capability/);
  const lib = variant(':lib', 'release', { kind: 'library', buildable: true, installable: false });
  const libAssemble = task(':lib:libraryProvider', ':lib', 'release', 'assemble');
  assert.deepEqual(JSON.parse(JSON.stringify(validateVariantTasks([libAssemble], [lib]))), [libAssemble]);
  assert.throws(() => validateVariantTasks([task(':lib:installProvider', ':lib', 'release', 'install')], [lib]), /capability/);
});

// 功能点：取消仅发服务取消请求，直到完整模型响应才释放独占所有权。
// 受影响对象：query、取消源、会话 pending 与后续模型。
// 复现路径：发起查询后取消，响应前尝试重入，响应后再查询。
// 测试范围：取消原因、未提前结算、重入拒绝、取消后的模型恢复。
// 执行入口：npm test，测试名称 Tooling API cancellation。
// 预期结果：取消请求保留所有权，下一次模型仍包含完整能力。
// 判据：响应前未结算、重入报错、响应后可复用同一进程。
test('Tooling API cancellation holds ownership until the model response', async () => {
  const f = fixture(), controller = new AbortController();
  let settled = false;
  const pending = f.query('/project', controller.signal);
  const rejected = assert.rejects(pending, /cancelled/).then(() => { settled = true; });
  controller.abort(new Error('cancelled'));
  assert.equal(f.writes.at(-1), 'C\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  await assert.rejects(f.query('/project', new AbortController().signal), /already running/);
  f.reply('/project'); await rejected;
  const next = f.query('/project', new AbortController().signal);
  const variants = [variant(':app', 'release', { debuggable: true, buildable: false, installable: true })];
  const variantTasks = [task(':app:deployArtifact', ':app', 'release', 'install', true)];
  f.reply('/project', variants, variantTasks);
  const recovered = await next;
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.variants)), variants);
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.variantTasks)), variantTasks);
  const disposal = f.client.dispose(); f.children[0].finish(); await disposal;
});

// 功能点：坏协议、Gradle 异常和进程错误直接失败，没有名称猜测或旧协议回落。
// 受影响对象：客户端解码、JSON 解析、共享校验、进程错误通道和模型所有权。
// 复现路径：每种非法输入分别启动客户端并发送一条异常响应或进程事件。
// 测试范围：协议缺列/多列、非法 JSON、kind/buildable/debuggable/installable 缺失或非法、库安装为 true、重复变体、错误根、坏编码及进程失败。
// 执行入口：npm test，测试名称 Tooling API reports query。
// 预期结果：全部拒绝且不额外启动服务，不伪造空模型。
// 判据：每个样本触发对应异常，进程数始终为一。
test('Tooling API reports query protocol and process errors without fallback', async () => {
  for (const mode of ['gradle', 'root', 'task', 'missing', 'extra', 'json', 'boolean', 'kind', 'buildable-missing', 'buildable-string', 'installable-missing', 'installable-string', 'installable-number', 'installable-null', 'library-installable', 'duplicate', 'array', 'encoding', 'exit', 'spawn', 'pipe']) {
    const f = fixture();
    const pending = f.query('/project', new AbortController().signal);
    const rejected = assert.rejects(pending, /plugin failure|Invalid|JSON|exited|spawn failure|pipe failure/);
    const child = f.children[0];
    if (mode === 'gradle') child.stdout.write('E\t' + Buffer.from('plugin failure').toString('base64url') + '\n');
    if (mode === 'root') f.reply('/wrong');
    if (mode === 'task') f.reply('/project', [], ['not-a-task']);
    if (mode === 'missing') child.stdout.write(response('/project', '{"variants":[],"variantTasks":[]}').split('\t').slice(0, 2).join('\t') + '\n');
    if (mode === 'extra') child.stdout.write(response('/project', '{"variants":[],"variantTasks":[]}').trimEnd() + '\textra\n');
    if (mode === 'json') child.stdout.write(response('/project', '{invalid'));
    if (mode === 'boolean') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: 'true', kind: 'application', buildable: true, installable: true }]);
    if (mode === 'kind') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'other', buildable: true, installable: false }]);
    if (mode === 'buildable-missing') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', installable: false }]);
    if (mode === 'buildable-string') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: 'true', installable: false }]);
    if (mode === 'installable-missing') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true }]);
    if (mode === 'installable-string') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: 'false' }]);
    if (mode === 'installable-number') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: 0 }]);
    if (mode === 'installable-null') f.reply('/project', [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: null }]);
    if (mode === 'library-installable') f.reply('/project', [{ modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: true }]);
    if (mode === 'duplicate') f.reply('/project', Array(2).fill({ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: true }));
    if (mode === 'array') child.stdout.write(response('/project', '{}'));
    if (mode === 'encoding') child.stdout.write(response('/project', '{"variants":[],"variantTasks":[]}').trimEnd() + '!\n');
    if (mode === 'exit') { child.stderr.write('plugin failure'); child.finish(1); }
    if (mode === 'spawn') { child.emit('error', new Error('spawn failure')); child.finish(1); }
    if (mode === 'pipe') child.stdin.emit('error', new Error('pipe failure'));
    await rejected;
    assert.equal(f.children.length, 1);
    const disposal = f.client.dispose(); if (child.exitCode === null) child.finish(); await disposal;
  }
});

// 功能点：严格元数据对象不接受旧数组协议，任务必须精确关联同次变体。
// 受影响对象：客户端 query、validateVariantTasks 及三字段协议。
// 复现路径：夹具分别发送缺失任务数组、额外字段、旧数组、坏任务能力和能力缺项和旧 tasks 字段。
// 测试范围：结构、重复、枚举、布尔、模块错配、未关联却可调试及 provider 能力一致性。
// 执行入口：npm test，测试名称 Tooling API rejects invalid variant task metadata。
// 预期结果：每个坏模型均拒绝，不接受旧协议或缺省空数组。
// 判据：全部抛 Invalid，且关闭后不遗留所属进程。
test('Tooling API rejects invalid variant task metadata without legacy protocol fallback', async () => {
  const variant = { modulePath: ':app', name: 'release', kind: 'application', debuggable: true, buildable: true, installable: true };
  const task = { path: ':app:installRelease', modulePath: ':app', variant: 'release', action: 'install', debuggable: true };
  for (const metadata of [[], [variant], null, {}, { variants: [variant] }, { variantTasks: [task] },
    { variants: [], variantTasks: [], tasks: [] },
    ...[null, {}, [task, task], [{ ...task, variant: '' }], [{ ...task, modulePath: ':other' }], [{ ...task, action: 'run' }], [{ ...task, debuggable: 'true' }], [task]]
      .map(variantTasks => ({ variants: [variant], variantTasks }))]) {
    const f = fixture();
    const rejected = assert.rejects(f.query('/project', new AbortController().signal), /Invalid/);
    f.children[0].stdout.write(response('/project', JSON.stringify(metadata)));
    await rejected;
    const disposal = f.client.dispose(); f.children[0].finish(); await disposal;
  }
});

// 功能点：打包服务在真实非 Android 工程中重新配置、隔离构建标记、清理脚本并从失败和取消恢复。
// 受影响对象：Java query/readVariants、临时 init.gradle、buildSrc/复合构建输出和客户端完整模型。
// 复现路径：提供绝对 JAVA_HOME、DSH_GRADLE_TEST_WRAPPER_PROPERTIES 指向已安装分发包的 Wrapper properties，先重新打包当前 Java 服务。
// 测试范围：空变体、buildSrc/复合构建的非空伪记录隔离、目标重复标记、根目录迁移后的合法空模型、清理、插件异常、取消和缺Wrapper。根projectDir可由Gradle规范化，不将合法迁移误判为标记缺失。
// 执行入口：设置上述环境后 npm test，测试名称 packaged Tooling API service。
// 预期结果：只返回目标构建空变体，重复标记明确失败，合法根目录迁移仍隔离外部记录，模型结束不遗留临时脚本。
// 判据：配置标记刷新、标记隔离、异常和清理断言全部通过；缺环境则明确跳过。
test('packaged Tooling API service queries fresh models and recovers from Gradle errors', { skip: !process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES }, async t => {
  const runtime = realRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gradle tooling real '));
  const client = realClient();
  t.after(async () => { try { await client.dispose(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const wrapper = path.join(root, 'gradle', 'wrapper');
  fs.mkdirSync(wrapper, { recursive: true });
  fs.copyFileSync(process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES, path.join(wrapper, 'gradle-wrapper.properties'));
  const settings = path.join(root, 'settings.gradle');
  const settingsText = "rootProject.name = 'tooling-check'\ninclude ':app', ':feature'\nincludeBuild 'included'\n";
  fs.writeFileSync(settings, settingsText);
  for (const module of ['app', 'feature', 'buildSrc', 'included']) fs.mkdirSync(path.join(root, module));
  fs.writeFileSync(path.join(root, 'buildSrc', 'settings.gradle'), "rootProject.name = 'tooling-check-buildSrc'\n");
  fs.writeFileSync(path.join(root, 'included', 'settings.gradle'), "rootProject.name = 'tooling-check-included'\n");
  const foreign = "gradle.projectsEvaluated { g ->\n  def r = java.util.Base64.urlEncoder.withoutPadding().encodeToString(g.rootProject.projectDir.canonicalPath.getBytes('UTF-8'))\n  println('ANDROID_TOOLS_VARIANTS\\t' + r + '\\t{\"variants\":[{\"modulePath\":\":foreign\",\"name\":\"release\",\"debuggable\":true,\"kind\":\"application\",\"buildable\":true,\"installable\":false}],\"variantTasks\":[]}')\n}\n";
  fs.writeFileSync(path.join(root, 'buildSrc', 'build.gradle'), foreign);
  fs.writeFileSync(path.join(root, 'included', 'build.gradle'), foreign);
  const build = path.join(root, 'build.gradle');
  const probe = path.join(root, 'observed-init-path.txt');
  const valid = "def injected = gradle.startParameter.initScripts.find { it.name.startsWith('android-tools-variants-') }\nfile('observed-init-path.txt').text = injected.canonicalPath\nsubprojects {\n  tasks.register('assemblePaidDebug')\n  tasks.register('installPaidDebug')\n}\n";
  // 功能：原子替换构建脚本；输入脚本文本，输出供下次真实模型请求重新配置的文件。
  const save = text => { fs.writeFileSync(build + '.tmp', text); fs.renameSync(build + '.tmp', build); };
  // 功能：通过生产客户端请求当前真实模型，输入固定临时 root，输出完整模型 Promise。
  const query = () => client.query(root, new AbortController().signal, runtime);
  // 功能：核对最近一次请求的临时脚本已经删除；输入工程内记录的 init 路径，输出严格断言。
  const assertCleaned = () => { assert.equal(fs.existsSync(fs.readFileSync(probe, 'utf8')), false, '临时 init 脚本必须清理'); };
  const configured = path.join(root, 'configured.txt');
  // 功能：以 Gradle 配置阶段写出的版本和完整空模型分别验证刷新与任务过滤。
  // 验证：本入口的首次查询、刷新以及异常后的恢复。
  const assertEmpty = model => assert.deepEqual(JSON.parse(JSON.stringify(model)), { tasks: [], variants: [], variantTasks: [] });
  const firstScript = valid + "file('configured.txt').text = 'first'\n";
  const revisedScript = valid + "file('configured.txt').text = 'revised'\ntasks.register('assembleNewDebug')\n";
  save(firstScript);
  const first = await query();
  assertEmpty(first); assertCleaned();
  assert.match(fs.readFileSync(configured, 'utf8'), /first/);
  save(revisedScript);
  assertEmpty(await query()); assertCleaned();
  assert.match(fs.readFileSync(configured, 'utf8'), /revised/);
  save(firstScript + "throw new GradleException('fixture plugin failure')\n");
  await assert.rejects(query(), /fixture plugin failure/); assertCleaned();
  assert.equal(fs.readFileSync(configured, 'utf8'), 'first');
  save(valid + foreign);
  await assert.rejects(query(), /Duplicate Android variants marker/); assertCleaned();
  save(valid);
  const relocated = path.join(root, 'relocated'); fs.mkdirSync(relocated);
  fs.writeFileSync(path.join(relocated, 'build.gradle'), "tasks.register('relocatedTask')\n");
  fs.writeFileSync(settings, "rootProject.name = 'relocated-check'\nrootProject.projectDir = file('relocated')\n");
  const relocatedClient = realClient();
  try {
    const relocatedModel = await relocatedClient.query(root, new AbortController().signal, runtime);
    assertEmpty(relocatedModel);
  } finally { await relocatedClient.dispose(); }
  fs.writeFileSync(settings, settingsText); save(revisedScript);
  assertEmpty(await query()); assertCleaned();
  assert.match(fs.readFileSync(configured, 'utf8'), /revised/);
  const controller = new AbortController();
  const cancelled = client.query(root, controller.signal, runtime);
  const rejected = assert.rejects(cancelled, /cancelled/);
  controller.abort(new Error('cancelled'));
  await rejected; assertCleaned();
  save(firstScript);
  assertEmpty(await query()); assertCleaned();
  assert.equal(fs.readFileSync(configured, 'utf8'), 'first');
  const missing = path.join(root, 'no-wrapper'); fs.mkdirSync(missing);
  await assert.rejects(client.query(missing, new AbortController().signal, runtime), /Wrapper properties missing/);
  await client.dispose();
});

// 功能点：真实 Gradle 配置阶段使用 variant.taskContainer 的真实 TaskProvider，且不探测 sign2install 候选。
// 受影响对象：GradleToolingServer 变体元数据、assemble/bundle/install provider 和客户端 tasks 派生。
// 复现路径：提供绝对 JAVA_HOME、DSH_GRADLE_TEST_WRAPPER_PROPERTIES，运行本文件真实入口。
// 测试范围：任务名不含变体名、应用三类 provider、候选依赖抛错、不探测不返回、无 Android 工程零 tasks。
// 执行入口：JAVA_HOME=... DSH_GRADLE_TEST_WRAPPER_PROPERTIES=... node --test tests/gradle-tooling.test.js。
// 预期结果：只返回三个真实 provider 任务，sign2install 候选不触发；通用工程返回空任务模型。
// 判据：模型和错误传播断言通过；缺环境跳过不代表真实 Gradle 验收通过。
test('packaged Tooling API uses real TaskProviders without probing sign2install candidates', { skip: !process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES }, async t => {
  const runtime = realRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gradle provider fixture '));
  const client = realClient();
  t.after(async () => { try { await client.dispose(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  fs.mkdirSync(path.join(root, 'gradle', 'wrapper'), { recursive: true });
  fs.copyFileSync(process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES, path.join(root, 'gradle', 'wrapper', 'gradle-wrapper.properties'));
  fs.writeFileSync(path.join(root, 'settings.gradle'), "rootProject.name = 'provider-fixture'\n");
  fs.mkdirSync(path.join(root, 'buildSrc', 'src', 'main', 'groovy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'buildSrc', 'settings.gradle'), "rootProject.name = 'provider-plugin'\n");
  fs.writeFileSync(path.join(root, 'buildSrc', 'build.gradle'), "plugins { id 'groovy'; id 'java-gradle-plugin' }\ngradlePlugin { plugins { app { id = 'com.android.application'; implementationClass = 'ProviderFixturePlugin' } } }\n");
  fs.writeFileSync(path.join(root, 'buildSrc', 'src', 'main', 'groovy', 'ProviderFixturePlugin.groovy'), `
import org.gradle.api.Plugin
import org.gradle.api.Project
class ProviderFixturePlugin implements Plugin<Project> {
  void apply(Project p) {
    def component = new Expando(selector: { -> new Expando(all: { -> true }) }, onVariants: { selector, callback ->
      callback.call(new Expando(name: 'oddName', debuggable: true, taskContainer: [
        assembleTask: p.tasks.register('assembleProvider'), bundleTask: p.tasks.register('bundleProvider'), installTask: p.tasks.register('installProvider')]))
    })
    p.extensions.add('androidComponents', component)
  }
}
  `);
  fs.writeFileSync(path.join(root, 'build.gradle'), `
    apply plugin: 'com.android.application'
    tasks.register('sign2installCandidate') { dependsOn providers.provider { throw new GradleException('candidate must not be probed') } }
  `);
  const model = await client.query(root, new AbortController().signal, runtime);
  assert.deepEqual(Array.from(model.tasks).sort(), [':assembleProvider', ':bundleProvider', ':installProvider'].sort());
  assert.ok(model.variantTasks.every(row => !row.path.includes('sign2install')));
});

// 功能点：使用真实工程独立核对完整变体能力，并将 buildable/installable 与同次模型中的精确任务路径交叉比对。
// 受影响对象：应用/库插件 onVariants、Component.getDebuggable()、variant.taskContainer、Java 同次成功协议和客户端共享校验。
// 复现路径：提供绝对 JAVA_HOME、DSH_GRADLE_TEST_ANDROID_ROOT、EXPECTED_TASKS、EXPECTED_VARIANTS 和 LIBRARY_MODULES（后三者均为同前缀 DSH_GRADLE_TEST_ 的 JSON 数组）；可选 EXPECTED_VARIANT_TASKS。
// 期望来源：根据工程配置独立准备完整 EXPECTED_VARIANTS；EXPECTED_TASKS 仍是子集，不要求扩成全量。可选 EXPECTED_VARIANT_TASKS 必须独立准备，不可由生产查询结果生成。
// 测试范围：完整任务路径、根/嵌套模块、库 build-only、非名称能力及六次查询；未给任务独立期望时，仅交叉核对服务返回的 provider 角色，不按任务名推断。
// 执行入口：准备工程所需 SDK、分发包与当前打包服务后设置上述环境，npm test；Android 工程分别覆盖 AGP 8.5、8.10、9。
// 预期结果：完整 application/library 变体与独立环境期望严格相等；每项 buildable 等于同次 provider 角色中 assemble 是否存在，application 的 installable 等于对应 install 任务，library 永不安装。
// 判据：必需期望合法完整且六次变体独立比对与任务交叉断言均通过才成功；未给可选任务期望须诊断标明仅交叉核对；缺实际 root 跳过不代表验收，缺必需期望直接失败。
test('packaged Tooling API returns tasks and actual debuggable/installable variants from the actual project', { skip: !process.env.DSH_GRADLE_TEST_ANDROID_ROOT }, async t => {
  const expectedTasks = JSON.parse(process.env.DSH_GRADLE_TEST_EXPECTED_TASKS);
  const expectedVariants = JSON.parse(process.env.DSH_GRADLE_TEST_EXPECTED_VARIANTS);
  const libraryModules = JSON.parse(process.env.DSH_GRADLE_TEST_LIBRARY_MODULES);
  const expectedVariantTasks = process.env.DSH_GRADLE_TEST_EXPECTED_VARIANT_TASKS === undefined ? undefined
    : JSON.parse(process.env.DSH_GRADLE_TEST_EXPECTED_VARIANT_TASKS);
  assert.ok(Array.isArray(expectedTasks) && expectedTasks.length > 0);
  loadClient().validateAndroidVariants(expectedVariants);
  if (expectedVariantTasks !== undefined) loadClient().validateVariantTasks(expectedVariantTasks, expectedVariants);
  assert.ok(Array.isArray(libraryModules) && libraryModules.every(module => typeof module === 'string'));
  for (const module of libraryModules) {
    const rows = expectedVariants.filter(variant => variant.modulePath === module);
    assert.ok(rows.length > 0, '独立期望缺少库模块 ' + module);
    assert.ok(rows.every(variant => variant.kind === 'library'), '独立期望库模块类型错误 ' + module);
  }
  const runtime = realRuntime();
  const client = realClient(); t.after(() => client.dispose());
  // 功能：以模块和名称确定唯一排序键，输入已校验变体，输出与 AGP 回调顺序无关的比较数组。
  const sorted = variants => variants.slice().sort((a, b) => (a.modulePath + ':' + a.name).localeCompare(b.modulePath + ':' + b.name));
  const samples = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const model = await client.query(process.env.DSH_GRADLE_TEST_ANDROID_ROOT, new AbortController().signal, runtime);
    samples.push(Math.round(performance.now() - start));
    for (const task of expectedTasks) assert.ok(model.tasks.includes(task), task);
    assert.deepEqual(sorted(JSON.parse(JSON.stringify(model.variants))), sorted(expectedVariants));
    if (expectedVariantTasks !== undefined) {
      // 功能：按完整路径比较独立提供的任务全集，输入已校验的条目，输出稳定排序。
      const sortedTasks = tasks => tasks.slice().sort((a, b) => a.path.localeCompare(b.path));
      assert.deepEqual(sortedTasks(JSON.parse(JSON.stringify(model.variantTasks))), sortedTasks(expectedVariantTasks));
    }
    assert.deepEqual(Array.from(model.tasks), Array.from(model.variantTasks, row => row.path));
    for (const row of model.variants) {
      const linked = model.variantTasks.filter(task => task.modulePath === row.modulePath && task.variant === row.name);
      const roles = new Set(linked.map(task => task.action));
      assert.equal(roles.size, linked.length, row.name);
      assert.equal(row.buildable, roles.has('assemble'), row.name);
      assert.equal(row.installable, roles.has('install'), row.name);
      if (row.kind === 'library') assert.ok(linked.every(task => task.action === 'assemble'), row.name);
      for (const task of linked) {
        assert.equal(task.debuggable, row.kind === 'application' && row.debuggable, task.path);
        assert.doesNotMatch(task.path.split(':').at(-1), /^sign2install/);
      }
    }
    for (const module of libraryModules) {
      const rows = model.variants.filter(variant => variant.modulePath === module);
      assert.ok(rows.length > 0, module);
      assert.ok(rows.every(variant => variant.kind === 'library' && !variant.installable), module);
    }
  }
  t.diagnostic(JSON.stringify({ firstMs: samples[0], stableMs: samples.slice(1),
    variantTasksEvidence: expectedVariantTasks === undefined ? '仅角色与能力交叉核对，非任务全集独立期望' : '完整独立任务期望' }));
});
