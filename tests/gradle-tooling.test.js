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
// 测试范围：项目 JDK/SDK 的精确进程路径、子进程环境隔离及切换关闭屏障、刷新、大包分片、取消、变体/完整任务能力、签名依赖闭包、严格协议与真实 Gradle JVM。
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

/// 功能：将模型编码为四字段成功响应，允许调用方主动构造非法 JSON 字段。
/// 输入：canonical root、任务数组及含 variants/variantTasks 的原始元数据 JSON 字符串；非法用例可传坏结构。
/// 输出：带换行的真实服务协议行。
/// 验证：刷新、能力传递、大包分片及非法协议用例。
function response(root, tasks, variantsJson) {
  return 'S\t' + [root, tasks.join('\n'), variantsJson].map(value => Buffer.from(value).toString('base64url')).join('\t') + '\n';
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
  const reply = (root, tasks, variants = [], variantTasks = []) => children.at(-1).stdout.write(response(root, tasks, JSON.stringify({ variants, variantTasks })));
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
  for (const model of [
    { tasks: [':app:assembleDebug'], variants: [{ modulePath: ':app', name: 'debug', debuggable: false, kind: 'application', buildable: true, installable: false }] },
    { tasks: [':feature:installRelease'], variants: [{ modulePath: ':feature', name: 'release', debuggable: true, kind: 'application', buildable: true, installable: true }] },
  ]) {
    const pending = f.query('/project', new AbortController().signal);
    f.reply('/project', model.tasks, model.variants);
    assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { ...model, variantTasks: [] });
  }
  const large = {
    tasks: [':app:assembleCnPhoneDebug', ':app:installCnPhoneDebug', ...Array.from({ length: 8000 }, (_, i) => ':module:generateAndroidResourceTask' + i),
      ...Array.from({ length: 5000 }, (_, i) => ':app:sign2installOriginalCASE' + i)],
    variants: Array.from({ length: 5000 }, (_, i) => ({ modulePath: ':app', name: 'variant' + i, debuggable: i % 2 === 0, kind: 'application', buildable: true, installable: i % 4 < 2 })),
    variantTasks: Array.from({ length: 5000 }, (_, i) => ({ path: ':app:sign2installOriginalCASE' + i, modulePath: ':app', variant: 'variant' + i, action: 'install', debuggable: i % 2 === 0 })),
  };
  assert.ok(JSON.stringify(large).length > 256 * 1024);
  const pending = f.query('/project', new AbortController().signal);
  const line = response('/project', large.tasks, JSON.stringify({ variants: large.variants, variantTasks: large.variantTasks }));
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
  f.reply('/first-project', [':help']); await first;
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
  f.reply('/second-project', [':other']);
  assert.deepEqual(Array.from((await second).tasks), [':other']);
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
  f.reply('/project', [':help']); await first;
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
    f.reply('/project', [':newTask']);
    assert.deepEqual(Array.from((await waiting).tasks), [':newTask']);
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
  const tasks = [':app:assembleDebug', ':app:installRelease', ':nested:app:installRelease', ':installRootVariant', ':library:assembleDebug'];
  const pending = f.query('/alias', new AbortController().signal);
  f.reply('/canonical/project', tasks, variants);
  const model = await pending;
  assert.deepEqual(JSON.parse(JSON.stringify(model)), { tasks, variants, variantTasks: [] });
  // application 的能力组合以及 library 的 raw debuggable 必须逐项保留，不能按名称重算。
  assert.deepEqual(Array.from(model.variants.slice(0, 4), variant => [variant.debuggable, variant.kind, variant.buildable, variant.installable]),
    [[false, 'application', true, false], [true, 'application', true, true], [true, 'application', true, false], [false, 'application', true, true]]);
  assert.deepEqual(JSON.parse(JSON.stringify(model.variants.at(-1))), { modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: false });
  assert.equal(f.writes[0], 'Q\t' + Buffer.from('/canonical/project').toString('base64url') + '\n');
  const empty = f.query('/alias', new AbortController().signal);
  f.reply('/canonical/project', [':help'], []);
  assert.deepEqual(JSON.parse(JSON.stringify(await empty)), { tasks: [':help'], variants: [], variantTasks: [] });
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

// 功能点：完整任务按独立条目传输；签名任务不裁剪名称，库及无唯一关联任务不可调试。
// 受影响对象：VariantTask、validateVariantTasks、query 与缓存共享校验。
// 复现路径：传入根/嵌套模块、同变体 assemble/bundle/install/sign2install 及签名聚合条目。
// 测试范围：完整路径与大小写、非名称能力、库 build-only、空关联、缺字段/枚举/布尔/路径/重复/不实能力。
// 执行入口：npm test，测试名称 variant tasks preserve / variant tasks validator。
// 预期结果：合法条目逐项不合并；非法元数据全部拒绝。
// 判据：完整结构严格相等，所有坏样本抛 Invalid；服务算法由下方可选真实服务夹具单独覆盖。
test('variant tasks preserve full paths and actual application capability without merging', async () => {
  const f = fixture();
  const variants = [
    { modulePath: ':app', name: 'GoogleDebugCallstack', kind: 'application', debuggable: false, buildable: true, installable: true },
    { modulePath: ':app', name: 'release', kind: 'application', debuggable: true, buildable: true, installable: true },
    { modulePath: ':nested:lib', name: 'debug', kind: 'library', debuggable: true, buildable: true, installable: false },
    { modulePath: ':', name: 'root', kind: 'application', debuggable: true, buildable: true, installable: false },
  ];
  const variantTasks = [
    ...['assemble', 'bundle', 'install', 'sign2install'].map(verb => ({ path: ':app:' + verb + 'GoogleDebugCallstack', modulePath: ':app', variant: 'GoogleDebugCallstack', action: verb.includes('install') ? 'install' : 'build', debuggable: false })),
    { path: ':app:sign2installReleaseWithCustomSIGN', modulePath: ':app', variant: 'release', action: 'install', debuggable: true },
    { path: ':app:sign2installAggregate', modulePath: ':app', variant: '', action: 'install', debuggable: false },
    { path: ':app:sign2installUnassociated', modulePath: ':app', variant: '', action: 'install', debuggable: false },
    { path: ':nested:lib:assembleDebug', modulePath: ':nested:lib', variant: 'debug', action: 'build', debuggable: false },
    { path: ':assembleRoot', modulePath: ':', variant: 'root', action: 'build', debuggable: true },
  ];
  const tasks = variantTasks.map(row => row.path).concat(':app:clean', ':app:uninstallRelease', ':build');
  const pending = f.query('/project', new AbortController().signal);
  f.reply('/project', tasks, variants, variantTasks);
  assert.deepEqual(JSON.parse(JSON.stringify(await pending)), { tasks, variants, variantTasks });
  const disposal = f.client.dispose(); f.children[0].finish(); await disposal;
});

test('variant tasks validator strictly checks cache and service task metadata', () => {
  const { validateVariantTasks } = loadClient();
  const variants = [
    { modulePath: ':app', name: 'release', kind: 'application', debuggable: true, buildable: true, installable: true },
    { modulePath: ':library', name: 'debug', kind: 'library', debuggable: true, buildable: true, installable: false },
  ];
  const valid = { path: ':app:sign2installCustomSIGN', modulePath: ':app', variant: 'release', action: 'install', debuggable: true };
  const invalid = [null, {}, '[]', [null], [[]], [false], [{}], Array(1), [Object.create(valid)], [valid, valid],
    ...Object.keys(valid).map(field => [Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field))]),
    ...Object.keys(valid).map(field => [Object.assign(Object.create({ [field]: valid[field] }), Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field)))]),
    [{ ...valid, extra: true }],
    ...['app', '', '::app', ':app:', ':a::b', ':a/b', ':a\\b', ':a\tb', ':a\nb', ':a\0b', ':a?b', ':a|b', ':a<b', ':.', ':a:..', ': '].map(modulePath => [{ ...valid, modulePath }]),
    ...['sign2installCustomSIGN', ':other:sign2installCustomSIGN', ':app:nested:sign2installCustomSIGN', ':app:', ':app:sign2install/Bad', ':app:sign2install\nBad', ':app:sign2install..\\Bad', ':app:sign2installAndroidTest', ':app:clean', ':app:test', ':app:uninstallRelease', ':app:build', ':app:installMissing'].map(taskPath => [{ ...valid, path: taskPath }]),
    ...[undefined, null, 1, 'missing', 'paid-debug', 'release\n', 'release:bad'].map(variant => [{ ...valid, variant }]),
    ...[undefined, null, 1, true, 'BUILD', 'uninstall', ''].map(action => [{ ...valid, action }]),
    ...[undefined, null, 0, 1, 'true', new Boolean(true)].map(debuggable => [{ ...valid, debuggable }]),
    [{ ...valid, variant: '' }], [{ ...valid, debuggable: false }],
    [{ ...valid, path: ':app:assembleRelease' }],
    [{ ...valid, path: ':library:installDebug', modulePath: ':library', variant: 'debug', debuggable: false }],
    [{ ...valid, path: ':library:sign2installDebug', modulePath: ':library', variant: '', debuggable: false }],
    [{ ...valid, path: ':library:assembleDebug', modulePath: ':library', variant: 'debug', action: 'build' }],
    [{ ...valid, path: ':missing:sign2installCustomSIGN', modulePath: ':missing', variant: '', debuggable: false }],
  ];
  for (const input of invalid) assert.throws(() => validateVariantTasks(input, variants), /Invalid/, JSON.stringify(input));
  const expected = [valid, { ...valid, path: ':app:sign2installUnknown', variant: '', debuggable: false },
    { path: ':library:assembleDebug', modulePath: ':library', variant: 'debug', action: 'build', debuggable: false }];
  assert.deepEqual(JSON.parse(JSON.stringify(validateVariantTasks(expected, variants))), expected);
  assert.deepEqual(Array.from(validateVariantTasks([], variants)), []);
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
  f.reply('/project', [':app:assembleDebug'], [{ modulePath: ':app', name: 'debug', debuggable: false, kind: 'application', buildable: true, installable: false }]); await rejected;
  const next = f.query('/project', new AbortController().signal);
  const variants = [{ modulePath: ':app', name: 'release', debuggable: true, kind: 'application', buildable: true, installable: true }];
  const variantTasks = [{ path: ':app:installRelease', modulePath: ':app', variant: 'release', action: 'install', debuggable: true }];
  f.reply('/project', [':app:installRelease'], variants, variantTasks);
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
    if (mode === 'root') f.reply('/wrong', [':app:assembleDebug']);
    if (mode === 'task') f.reply('/project', ['not-a-task']);
    if (mode === 'missing') child.stdout.write(response('/project', [], '{"variants":[],"variantTasks":[]}').split('\t').slice(0, 3).join('\t') + '\n');
    if (mode === 'extra') child.stdout.write(response('/project', [], '{"variants":[],"variantTasks":[]}').trimEnd() + '\textra\n');
    if (mode === 'json') child.stdout.write(response('/project', [], '{invalid'));
    if (mode === 'boolean') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: 'true', kind: 'application', buildable: true, installable: true }]);
    if (mode === 'kind') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'other', buildable: true, installable: false }]);
    if (mode === 'buildable-missing') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', installable: false }]);
    if (mode === 'buildable-string') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: 'true', installable: false }]);
    if (mode === 'installable-missing') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true }]);
    if (mode === 'installable-string') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: 'false' }]);
    if (mode === 'installable-number') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: 0 }]);
    if (mode === 'installable-null') f.reply('/project', [], [{ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: null }]);
    if (mode === 'library-installable') f.reply('/project', [], [{ modulePath: ':library', name: 'debug', debuggable: true, kind: 'library', buildable: true, installable: true }]);
    if (mode === 'duplicate') f.reply('/project', [], Array(2).fill({ modulePath: ':app', name: 'debug', debuggable: true, kind: 'application', buildable: true, installable: true }));
    if (mode === 'array') child.stdout.write(response('/project', [], '{}'));
    if (mode === 'encoding') child.stdout.write(response('/project', [], '{"variants":[],"variantTasks":[]}').trimEnd() + '!\n');
    if (mode === 'exit') { child.stderr.write('plugin failure'); child.finish(1); }
    if (mode === 'spawn') { child.emit('error', new Error('spawn failure')); child.finish(1); }
    if (mode === 'pipe') child.stdin.emit('error', new Error('pipe failure'));
    await rejected;
    assert.equal(f.children.length, 1);
    const disposal = f.client.dispose(); if (child.exitCode === null) child.finish(); await disposal;
  }
});

// 功能点：严格元数据对象不接受旧数组协议，任务必须属于同次真实任务列表。
// 受影响对象：客户端 query、validateVariantTasks 及四字段协议。
// 复现路径：夹具分别发送缺失任务数组、额外字段、旧数组、坏任务能力和任务列表缺项。
// 测试范围：结构、重复、枚举、布尔、模块错配、未关联却可调试及任务真实性。
// 执行入口：npm test，测试名称 Tooling API rejects invalid variant task metadata。
// 预期结果：每个坏模型均拒绝，不接受旧协议或缺省空数组。
// 判据：全部抛 Invalid，且关闭后不遗留所属进程。
test('Tooling API rejects invalid variant task metadata without legacy protocol fallback', async () => {
  const variant = { modulePath: ':app', name: 'release', kind: 'application', debuggable: true, buildable: true, installable: true };
  const task = { path: ':app:installRelease', modulePath: ':app', variant: 'release', action: 'install', debuggable: true };
  for (const metadata of [[], [variant], null, {}, { variants: [variant] }, { variantTasks: [task] },
    { variants: [variant], variantTasks: [], extra: true },
    ...[null, {}, [task, task], [{ ...task, variant: '' }], [{ ...task, modulePath: ':other' }], [{ ...task, action: 'run' }], [{ ...task, debuggable: 'true' }], [task]]
      .map(variantTasks => ({ variants: [variant], variantTasks }))]) {
    const f = fixture();
    const rejected = assert.rejects(f.query('/project', new AbortController().signal), /Invalid/);
    f.children[0].stdout.write(response('/project', [], JSON.stringify(metadata)));
    await rejected;
    const disposal = f.client.dispose(); f.children[0].finish(); await disposal;
  }
});

// 功能点：打包服务在真实非 Android 工程中刷新任务、隔离构建标记、清理脚本并从失败和取消恢复。
// 受影响对象：Java query/readVariants、临时 init.gradle、buildSrc/复合构建输出和客户端完整模型。
// 复现路径：提供绝对 JAVA_HOME、DSH_GRADLE_TEST_WRAPPER_PROPERTIES 指向已安装分发包的 Wrapper properties，先重新打包当前 Java 服务。
// 测试范围：空变体、buildSrc/复合构建的非空伪记录隔离、目标重复标记、根目录迁移后的合法空模型、清理、插件异常、取消和缺Wrapper。根projectDir可由Gradle规范化，不将合法迁移误判为标记缺失。
// 执行入口：设置上述环境后 npm test，测试名称 packaged Tooling API service。
// 预期结果：只返回目标构建空变体，重复标记明确失败，合法根目录迁移仍隔离外部记录，模型结束不遗留临时脚本。
// 判据：任务刷新、标记隔离、异常和清理断言全部通过；缺环境则明确跳过。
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
  save(valid);
  const first = await query();
  for (const module of ['app', 'feature']) for (const task of ['assemblePaidDebug', 'installPaidDebug']) assert.ok(first.tasks.includes(':' + module + ':' + task));
  assert.deepEqual(Array.from(first.variants), []);
  assert.deepEqual(Array.from(first.variantTasks), []); assertCleaned();
  save(valid + "tasks.register('assembleNewDebug')\n");
  const refreshed = await query();
  assert.ok(refreshed.tasks.includes(':assembleNewDebug'));
  assert.deepEqual(Array.from(refreshed.variants), []);
  assert.deepEqual(Array.from(refreshed.variantTasks), []); assertCleaned();
  save(valid + "throw new GradleException('fixture plugin failure')\n");
  await assert.rejects(query(), /fixture plugin failure/); assertCleaned();
  save(valid + foreign);
  await assert.rejects(query(), /Duplicate Android variants marker/); assertCleaned();
  save(valid);
  const relocated = path.join(root, 'relocated'); fs.mkdirSync(relocated);
  fs.writeFileSync(path.join(relocated, 'build.gradle'), "tasks.register('relocatedTask')\n");
  fs.writeFileSync(settings, "rootProject.name = 'relocated-check'\nrootProject.projectDir = file('relocated')\n");
  const relocatedClient = realClient();
  try {
    const relocatedModel = await relocatedClient.query(root, new AbortController().signal, runtime);
    assert.deepEqual(Array.from(relocatedModel.variants), []);
    assert.deepEqual(Array.from(relocatedModel.variantTasks), []);
    assert.ok(relocatedModel.tasks.every(task => !task.includes(':foreign:')));
  } finally { await relocatedClient.dispose(); }
  fs.writeFileSync(settings, settingsText); save(valid);
  assert.ok((await query()).tasks.includes(':app:installPaidDebug')); assertCleaned();
  const controller = new AbortController();
  const cancelled = client.query(root, controller.signal, runtime);
  const rejected = assert.rejects(cancelled, /cancelled/);
  controller.abort(new Error('cancelled'));
  await rejected; assertCleaned();
  assert.ok((await query()).tasks.includes(':app:assemblePaidDebug')); assertCleaned();
  const missing = path.join(root, 'no-wrapper'); fs.mkdirSync(missing);
  await assert.rejects(client.query(missing, new AbortController().signal, runtime), /Wrapper properties missing/);
  await client.dispose();
});

// 功能点：真实 Gradle 配置阶段用可控插件回调核对签名安装依赖闭包；本夹具不是实际 AGP 能力验收。
// 受影响对象：Java INIT_SCRIPT/QueryAction、逐项目 ToolingModelBuilder、依赖闭包、canonical root、临时脚本清理与任务协议。
// 复现路径：设置绝对 JAVA_HOME 和 DSH_GRADLE_TEST_WRAPPER_PROPERTIES，重新打包服务；临时 buildSrc 注册应用/库回调夹具。
// 测试范围：同模块package终点不解析其资源/编译图、多级签名依赖、循环、跨模块不读取依赖也不关联、多变体/无关联、完整大小写、库build-only、非候选排除及签名链真实失败传播。
// 执行入口：npm test，测试名称 packaged Tooling API resolves signature install task dependencies。
// 预期结果：任务完全匹配手写独立期望；不执行任何任务，依赖异常直接报错，临时脚本清理。
// 判据：完整任务列表与能力相等、异常及清理断言通过；缺环境跳过不表示实际 AGP 验收通过。
test('packaged Tooling API resolves signature install task dependencies without executing tasks', { skip: !process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES }, async t => {
  const runtime = realRuntime();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gradle signature model '));
  const client = realClient();
  t.after(async () => { try { await client.dispose(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  fs.mkdirSync(path.join(root, 'gradle', 'wrapper'), { recursive: true });
  fs.copyFileSync(process.env.DSH_GRADLE_TEST_WRAPPER_PROPERTIES, path.join(root, 'gradle', 'wrapper', 'gradle-wrapper.properties'));
  fs.writeFileSync(path.join(root, 'settings.gradle'), "rootProject.name = 'signature-model'\ninclude ':app', ':library'\n");
  for (const module of ['app', 'library']) fs.mkdirSync(path.join(root, module));
  fs.mkdirSync(path.join(root, 'buildSrc', 'src', 'main', 'groovy'), { recursive: true });
  fs.writeFileSync(path.join(root, 'buildSrc', 'settings.gradle'), "rootProject.name = 'signature-fixture-plugins'\n");
  fs.writeFileSync(path.join(root, 'buildSrc', 'build.gradle'), `
plugins { id 'groovy'; id 'java-gradle-plugin' }
gradlePlugin {
    plugins {
        app { id = 'com.android.application'; implementationClass = 'FixtureApplicationPlugin' }
        lib { id = 'com.android.library'; implementationClass = 'FixtureLibraryPlugin' }
    }
}
`);
  fs.writeFileSync(path.join(root, 'buildSrc', 'src', 'main', 'groovy', 'FixtureAndroidPlugin.groovy'), `
import org.gradle.api.Plugin
import org.gradle.api.Project
class FixtureApplicationPlugin extends FixtureAndroidPlugin {}
class FixtureLibraryPlugin extends FixtureAndroidPlugin {}
class FixtureAndroidPlugin implements Plugin<Project> {
    // 功能：为真实 Gradle 依赖解析提供确定的回调夹具，能力来自手写记录，不伪称实际 AGP。
    void apply(Project p) {
        def variants = p.name == 'library' ? [[name: 'debug', debuggable: true]] :
            [[name: 'GoogleDebugCallstack', debuggable: false], [name: 'release', debuggable: true]]
        p.extensions.add('androidComponents', new Expando(
            selector: { -> new Expando(all: { -> true }) },
            onVariants: { selected, callback -> variants.each { callback.call(it) } }))
        variants.each { variant ->
            def suffix = variant.name.substring(0, 1).toUpperCase() + variant.name.substring(1)
            ['package', 'assemble', 'bundle', 'install'].each { verb ->
                if (verb != 'install' || p.name != 'library') p.tasks.register(verb + suffix) {
                    doLast { throw new org.gradle.api.GradleException('model query must not execute tasks') }
                }
            }
        }
    }
}
`);
  const build = `
def injected = gradle.startParameter.initScripts.find { it.name.startsWith('android-tools-variants-') }
file('observed-init-path.txt').text = injected.canonicalPath
project(':library') {
    apply plugin: 'com.android.library'
    tasks.named('packageDebug') { dependsOn providers.provider { throw new org.gradle.api.GradleException('foreign producer dependency graph must not be resolved') } }
}
project(':app') {
    apply plugin: 'com.android.application'
    // 模拟AGP producer背后的延迟资源依赖；模型关联必须在producer终止，不能解析这段编译图。
    tasks.named('packageGoogleDebugCallstack') { dependsOn providers.provider { throw new org.gradle.api.GradleException('producer dependency graph must not be resolved') } }
    tasks.register('signGoogleDebugCallstack') { dependsOn 'packageGoogleDebugCallstack' }
    tasks.register('sign2installGoogleDebugCallstack') { dependsOn 'signGoogleDebugCallstack', 'packageGoogleDebugCallstack' }
    tasks.register('sign2installReleaseWithCustomSIGN') { dependsOn 'packageRelease' }
    tasks.register('sign2installAggregate') { dependsOn 'packageRelease', 'packageGoogleDebugCallstack' }
    tasks.register('sign2installUnassociated')
    tasks.register('sign2installCrossModule') { dependsOn ':library:packageDebug' }
    tasks.register('cycleA') { dependsOn 'cycleB', 'packageRelease' }
    tasks.register('cycleB') { dependsOn 'cycleA' }
    tasks.register('sign2installCycle') { dependsOn 'cycleA' }
    ['clean', 'test', 'uninstallRelease', 'assembleGoogleDebugCallstackAndroidTest',
     'installGoogleDebugCallstackAndroidTest', 'sign2installGoogleDebugCallstackAndroidTest', 'build'].each { name -> tasks.register(name) }
}
`;
  fs.writeFileSync(path.join(root, 'build.gradle'), build);
  const model = await client.query(root, new AbortController().signal, runtime);
  const expected = [
    ...['assemble', 'bundle', 'install'].flatMap(verb => [
      { path: ':app:' + verb + 'GoogleDebugCallstack', modulePath: ':app', variant: 'GoogleDebugCallstack', action: verb === 'install' ? 'install' : 'build', debuggable: false },
      { path: ':app:' + verb + 'Release', modulePath: ':app', variant: 'release', action: verb === 'install' ? 'install' : 'build', debuggable: true },
    ]),
    { path: ':app:sign2installGoogleDebugCallstack', modulePath: ':app', variant: 'GoogleDebugCallstack', action: 'install', debuggable: false },
    { path: ':app:sign2installReleaseWithCustomSIGN', modulePath: ':app', variant: 'release', action: 'install', debuggable: true },
    { path: ':app:sign2installCycle', modulePath: ':app', variant: 'release', action: 'install', debuggable: true },
    ...['Aggregate', 'Unassociated', 'CrossModule'].map(suffix => ({ path: ':app:sign2install' + suffix, modulePath: ':app', variant: '', action: 'install', debuggable: false })),
    ...['assemble', 'bundle'].map(verb => ({ path: ':library:' + verb + 'Debug', modulePath: ':library', variant: 'debug', action: 'build', debuggable: false })),
  ];
  // 功能：按完整路径排序，不根据生产输出生成期望能力；验证当前入口的全部独立条目。
  const sorted = tasks => tasks.slice().sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(sorted(JSON.parse(JSON.stringify(model.variantTasks))), sorted(expected));
  for (const task of expected) assert.ok(model.tasks.includes(task.path), task.path);
  assert.equal(fs.existsSync(fs.readFileSync(path.join(root, 'observed-init-path.txt'), 'utf8')), false);
  fs.writeFileSync(path.join(root, 'build.gradle'), build + `
project(':app') {
    tasks.register('sign2installBroken') { dependsOn providers.provider { throw new org.gradle.api.GradleException('fixture dependency resolution failure') } }
}
`);
  await assert.rejects(client.query(root, new AbortController().signal, runtime), /fixture dependency resolution failure/);
  assert.equal(fs.existsSync(fs.readFileSync(path.join(root, 'observed-init-path.txt'), 'utf8')), false);
});

// 功能点：使用真实工程独立核对完整变体能力，并将 buildable/installable 与同次模型中的精确任务路径交叉比对。
// 受影响对象：应用/库插件 onVariants、Component.getDebuggable()、projectsEvaluated 中 project.tasks.names、Java 同次成功协议和客户端共享校验。
// 复现路径：提供绝对 JAVA_HOME、DSH_GRADLE_TEST_ANDROID_ROOT、EXPECTED_TASKS、EXPECTED_VARIANTS 和 LIBRARY_MODULES（后三者均为同前缀 DSH_GRADLE_TEST_ 的 JSON 数组）；可选 EXPECTED_VARIANT_TASKS。
// 期望来源：根据工程配置独立准备完整 EXPECTED_VARIANTS；EXPECTED_TASKS 仍是子集，不要求扩成全量。可选 EXPECTED_VARIANT_TASKS 必须独立准备，不可由生产查询结果生成。
// 测试范围：完整任务路径、根/嵌套模块、库 build-only、非名称能力及六次查询；未给任务独立期望时，另用工程 Wrapper 配置期探针读取签名真实依赖链，仅作能力交叉核对，不冒充独立期望。
// 执行入口：准备工程所需 SDK、分发包与当前打包服务后设置上述环境，npm test；Android 工程分别覆盖 AGP 8.5、8.10、9。
// 预期结果：完整 application/library 变体与独立环境期望严格相等；每项 buildable 等于同次 model.tasks 中对应 assemble 任务是否存在，application 的 installable 等于对应 install 任务，library 永不安装。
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
  const dependencyPaths = new Map();
  // 功能：独立 Wrapper 探针读取签名任务真实依赖路径；输入完整任务，不执行构建/安装动作，不读取生产 marker。
  // 输出：真实依赖路径集合；解析失败直接断言，不以空集合回落；跨构建仅目标 canonical root 输出结果。
  // 验证：本真实工程入口未提供 EXPECTED_VARIANT_TASKS 时的签名 producer 关联交叉核对。
  const signatureDependencies = taskPath => {
    if (!dependencyPaths.has(taskPath)) {
      const root = fs.realpathSync.native(process.env.DSH_GRADLE_TEST_ANDROID_ROOT);
      const wrapperJar = path.join(root, 'gradle', 'wrapper', 'gradle-wrapper.jar');
      assert.ok(fs.statSync(wrapperJar).isFile(), wrapperJar);
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-dependency-probe-'));
      try {
        const script = path.join(temp, 'probe.init.gradle');
        fs.writeFileSync(script, `
gradle.projectsEvaluated { g ->
    def decode = { value -> new String(java.util.Base64.decoder.decode(value), 'UTF-8') }
    if (g.rootProject.projectDir.canonicalPath == decode('${Buffer.from(root).toString('base64')}')) {
        def target = g.rootProject.tasks.getByPath(decode('${Buffer.from(taskPath).toString('base64')}'))
        def paths = new TreeSet()
        def queue = [target]
        while (!queue.isEmpty()) {
            def current = queue.remove(0)
            if (paths.add(current.path)) queue.addAll(current.taskDependencies.getDependencies(current))
        }
        println('VARIANT_DEPENDENCY_PROBE\\t' + groovy.json.JsonOutput.toJson(paths))
    }
}
`);
        const result = require('node:child_process').spawnSync(runtime.java,
          ['-cp', wrapperJar, 'org.gradle.wrapper.GradleWrapperMain', '--console=plain', '--no-configuration-cache', '--init-script', script, 'help'],
          { cwd: root, env: { ...process.env, JAVA_HOME: runtime.home }, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
        const lines = result.stdout.split(/\r?\n/).filter(line => line.startsWith('VARIANT_DEPENDENCY_PROBE\t'));
        assert.equal(lines.length, 1, result.stdout);
        const paths = new Set(JSON.parse(lines[0].slice('VARIANT_DEPENDENCY_PROBE\t'.length)));
        assert.ok(paths.has(taskPath), '依赖探针必须包含目标任务 ' + taskPath);
        dependencyPaths.set(taskPath, paths);
      } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    }
    return dependencyPaths.get(taskPath);
  };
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
    const byPath = new Map(model.variantTasks.map(task => [task.path, task]));
    for (const task of model.variantTasks) {
      assert.ok(model.tasks.includes(task.path), task.path);
      const linked = model.variants.find(variant => variant.modulePath === task.modulePath && variant.name === task.variant);
      assert.equal(task.debuggable, Boolean(linked && linked.kind === 'application' && linked.debuggable), task.path);
      if (task.action === 'install' && linked) assert.equal(linked.kind, 'application', task.path);
      const prefix = task.modulePath === ':' ? ':' : task.modulePath + ':';
      if (expectedVariantTasks === undefined && task.path.slice(prefix.length()).startsWith('sign2install')) {
        const paths = signatureDependencies(task.path);
        const associated = model.variants.filter(variant => {
          if (variant.modulePath !== task.modulePath) return false;
          const suffix = variant.name.charAt(0).toUpperCase() + variant.name.slice(1);
          return ['package', 'assemble', 'bundle', 'install'].some(verb => paths.has(prefix + verb + suffix));
        });
        assert.equal(task.variant, associated.length === 1 ? associated[0].name : '', '实际依赖链交叉核对 ' + task.path);
      }
    }
    for (const variant of model.variants) {
      const prefix = variant.modulePath === ':' ? ':' : variant.modulePath + ':';
      const suffix = variant.name.charAt(0).toUpperCase() + variant.name.slice(1);
      for (const verb of ['assemble', 'bundle', ...(variant.kind === 'application' ? ['install'] : [])]) {
        const taskPath = prefix + verb + suffix;
        if (model.tasks.includes(taskPath) && !taskPath.includes('AndroidTest')) assert.ok(byPath.has(taskPath), taskPath);
      }
      if (variant.kind === 'application') for (const taskPath of model.tasks) {
        if (taskPath.startsWith(prefix + 'sign2install') && !taskPath.slice(prefix.length()).includes(':') && !taskPath.includes('AndroidTest')) assert.ok(byPath.has(taskPath), taskPath);
      }
    }
    // 独立期望比对之外，再按模块精确核对同次 assemble/install 任务；仅大写首字符，不改变名称其余部分。
    for (const variant of model.variants) {
      const prefix = variant.modulePath === ':' ? ':' : variant.modulePath + ':';
      const variantName = variant.name.charAt(0).toUpperCase() + variant.name.slice(1);
      assert.equal(variant.buildable, model.tasks.includes(prefix + 'assemble' + variantName), prefix + 'assemble' + variantName);
      assert.equal(variant.installable, variant.kind === 'application' && model.tasks.includes(prefix + 'install' + variantName), prefix + 'install' + variantName);
    }
    for (const module of libraryModules) {
      const rows = model.variants.filter(variant => variant.modulePath === module);
      assert.ok(rows.length > 0, module);
      assert.ok(rows.every(variant => variant.kind === 'library' && !variant.installable), module);
    }
  }
  t.diagnostic(JSON.stringify({ firstMs: samples[0], stableMs: samples.slice(1),
    variantTasksEvidence: expectedVariantTasks === undefined ? '仅实际依赖链与能力交叉核对，非任务全集独立期望' : '完整独立任务期望' }));
});
