/** 功能点：独立 Native 连接的配置、命令与资源契约。
 * 受影响对象：prepareNativeConnection、contracts、工具链校验、nativeSymbols、NativeForwardLease。
 * 复现路径：Node>=22，临时项目提供 SDK/NDK 和真实库文件，只替换宿主、设备部署及项目库发现边界，直接调用公开连接函数。
 * 测试范围：目标进程 ELF ABI、显式 ABI 断言与支持列表、Native-only/Dual 无库、诊断及其异常、取消、失败聚合及幂等回收。
 * 执行入口：node --test tests/native-codelldb.test.js。
 * 预期结果：配置指向确定目标，未知引擎字段保留，信号不泄露，关闭只回收自有 server 和转发。
 * 判据：全部断言成立；不包含配置 provider、应用生命周期、实际 CodeLLDB 连接或真机验收。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '..');

/** 功能：复制跨 VM 配置；输入纯配置；输出本地断言值。 */
function plain(value) { return JSON.parse(JSON.stringify(value)); }

/** 功能：读取实际日志命令；输入引擎配置；输出反转义的日志文件路径。 */
function logFile(config) { return /^log enable -f "(.*)" lldb platform$/.exec(config.initCommands[0])[1].replace(/\\(["\\])/g, '$1'); }

/** 功能：装配真实连接、校验和租约；输入测试上下文；输出可控设备边界及临时工具链。 */
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-connection-test-'));
  const sdk = path.join(directory, 'sdk'), ndk = path.join(directory, 'ndk');
  fs.mkdirSync(sdk);
  fs.mkdirSync(path.join(ndk, 'toolchains', 'llvm'), { recursive: true });
  const adb = path.join(directory, process.platform === 'win32' ? 'adb.exe' : 'adb');
  fs.writeFileSync(adb, 'unused-device-boundary');
  const library = path.join(directory, 'libproject.so');
  fs.writeFileSync(library, 'project-library');
  const f = { directory, sdk, ndk, adb, library, calls: [], servers: [], stopped: [], removed: [], forwards: [], libraries: [library], processAbi: 'arm64-v8a', connections: [], expectedCloseErrors: new Set() };
  // 同一个同步 ADB 边界同时交给部署和真实转发租约，避免测试异步 mock 改变生产调用契约。
  const backend = {
    /** 功能：提供当前转发快照；输入无；输出受控列表或错误；验证：迟到取消与精确回收用例。 */
    async getForwardList() {
      if (f.forwardFailure) throw f.forwardFailure;
      const pending = f.forwardGate;
      f.forwardGate = undefined;
      f.forwardEntered?.resolve();
      if (pending) await pending.promise;
      return f.forwards;
    },
    /** 功能：删除当前串号的精确转发；输入自有端口；输出保留其他映射的快照；验证：命令和资源用例。 */
    async removePortForward(port) {
      f.removed.push(port);
      f.forwards = f.forwards.filter(row => !row.startsWith('serial tcp:' + port + ' '));
    },
  };
  const mocks = {
    vscode: {},
    sdk: { sdkRoot: () => sdk, adbPath: () => adb },
    projectLocalConfig: { readProjectLocalConfig: () => ({ sdkPath: sdk, debugger: { ndkPath: ndk, adbPath: adb } }) },
    runtimeContext: { getRuntimeContext: () => undefined },
    projectLibraries: {
      // 项目产物发现仍由真实符号算法分组和生成命令。
      async discoverProjectLibraries(projectRoot, abi) { f.calls.push(['libraries', projectRoot, abi]); if (f.libraryFailure) throw f.libraryFailure; return f.libraries; },
      /** 功能：隔离显式目录发现边界；输入唯一搜索路径与进程 ABI；输出受控库列表；验证：源码根和显式路径用例。 */
      async discoverExplicitLibraries(paths, abi) { f.calls.push(['explicit.libraries', paths, abi]); if (f.libraryFailure) throw f.libraryFailure; return f.libraries; },
    },
    android: {
      /** 功能：模拟本轮部署；输入共享 ADB、包名、进程 ABI、工具链和诊断；输出明确 server 所有者；验证：配置、取消及失败回收用例。 */
      async startLldbServer(adbBackend, packageName, abi, toolchain, diagnostic, signal) {
        assert.ok(signal instanceof AbortSignal);
        signal.throwIfAborted();
        assert.equal(adbBackend, backend);
        assert.equal(typeof diagnostic, 'function');
        f.calls.push(['server', adbBackend, packageName, abi, toolchain]);
        if (f.serverFailure) throw f.serverFailure;
        const socket = f.socket ?? 'platform-' + f.servers.length;
        const server = { socket,
          // 保留每次停止及原始错误，供幂等与聚合断言。
          async stop() { f.stopped.push(socket); if (f.stopFailure) throw f.stopFailure; },
        };
        f.servers.push(server);
        f.serverEntered?.resolve();
        if (f.serverGate) await f.serverGate.promise;
        return server;
      },
      /** 功能：同步返回当前设备的 ADB；输入已确认 target 和工具链；输出共享边界；验证：部署与租约使用同一 backend。 */
      getDeviceAdb(target, toolchain) {
        f.calls.push(['adb', target, toolchain]);
        if (f.adbFailure) throw f.adbFailure;
        return backend;
      },
    },
  };
  const bundle = await build({ stdin: { contents: "export * from './src/android-debugger/native-debugger/adapter';", resolveDir: root, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', plugins: [{ name: 'native-connection-boundaries',
    // 只替换外部宿主和发现来源，不替换连接、结构校验、工具链选择、符号命令及租约。
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'mock:vscode', external: true }));
      builder.onResolve({ filter: /(?:^|\/)(?:android|sdk|projectLocalConfig|runtimeContext|projectLibraries)$/ }, args => ({ path: 'mock:' + args.path.split('/').at(-1), external: true }));
    },
  }] });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: id => id.startsWith('mock:') ? mocks[id.slice(5)] : require(id), process, console, Buffer, AbortController, AbortSignal });
  f.api = module.exports;
  f.folder = { uri: { fsPath: directory } };
  f.device = { serial: 'serial', projectRoot: directory,
    /** 功能：读取已确认 PID 的 ELF 架构；输入包名、PID 和信号；输出单个进程 ABI 或受控错误；验证：ABI、发现和取消用例。 */
    async processAbi(packageName, pid, signal) {
      assert.equal(packageName, 'com.example.app');
      assert.equal(pid, 42);
      assert.ok(signal instanceof AbortSignal);
      f.calls.push(['processAbi', packageName, pid, signal]);
      f.abiEntered?.resolve();
      if (f.abiGate) await f.abiGate.promise;
      signal.throwIfAborted();
      if (f.abiFailure) throw f.abiFailure;
      return f.processAbi;
    },
  };
  // 提供最终已替换配置，不注册旧 provider 或生命周期管理器。
  f.config = overrides => ({ type: 'android-debug', name: 'Native', request: 'attach', mode: 'native', pid: 42, packageName: 'com.example.app', native: { abi: 'arm64-v8a' }, ...overrides });
  /** 功能：调用真实公开连接函数；输入 canonical 配置、取消信号和诊断；输出连接或 Dual 无库结果，登记实际资源；验证：本文件全部用例。 */
  f.connect = async (config = f.config(), signal = new AbortController().signal, diagnostic = () => {}) => {
    const connection = await f.api.prepareNativeConnection(config, 42, f.device, signal, f.folder, diagnostic);
    if (connection) f.connections.push(connection);
    return connection;
  };
  // 清理本用例资源；预期之外的关闭失败仍使测试失败。
  t.after(async () => {
    const results = await Promise.allSettled(f.connections.map(connection => connection.close()));
    for (const connection of f.connections) fs.rmSync(path.dirname(logFile(connection.config)), { recursive: true, force: true });
    fs.rmSync(directory, { recursive: true, force: true });
    for (let index = 0; index < results.length; index++) if (results[index].status === 'rejected' && !f.expectedCloseErrors.has(f.connections[index])) throw results[index].reason;
  });
  return f;
}

// 前置：目标 PID 为 42；数字字符串须规范化，所有用户别名及已解析身份须一致。
test('一、规范化数字字符串 PID 并严格拒绝冲突与非法身份', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.api), ['prepareNativeConnection']);
  for (const pid of [42, '42', '0042']) {
    const connection = await f.connect(f.config({ pid, processId: '42', native: { pid: '42', processId: 42 } }));
    assert.equal(connection.config.pid, 42);
    assert.equal(connection.config.processId, 42);
    await connection.close();
  }
  const before = f.calls.length;
  for (const value of ['', ' 42 ', '4.2e1', '0x2a', '42.0', '0', '-42', '9007199254740993', '${command:pid}', true, null, 42.5, Infinity]) {
    await assert.rejects(f.connect(f.config({ pid: value })), /PID/);
  }
  for (const overrides of [{ processId: '43' }, { native: { pid: '43' } }, { native: { processId: '43' } }, { serial: 'other' }, { packageName: 'invalid' }, { type: 'android-jvm' }, { mode: 'java' }, { native: [] }]) await assert.rejects(f.connect(f.config(overrides)));
  await assert.rejects(f.api.prepareNativeConnection(f.config(), '42', f.device, new AbortController().signal, f.folder), /positive integer PID/);
  assert.equal(f.calls.length, before);
});

// 前置：Android、公共源码、Java 与 Native 可各有项目根；只校验 Android 根与设备归属一致。
test('二、保留显式源码项目根语义并校验路径和命令结构', async t => {
  const f = await fixture(t);
  const input = f.config({ androidProjectRoot: f.directory, projectRoot: 'common', java: { projectRoot: 'java' }, native: { projectRoot: 'native', sourcePaths: ['src'], symbolSearchPaths: ['obj'], sourceMap: { old: 'new' }, sdkRoot: f.sdk, ndkRoot: f.ndk } });
  const original = plain(input), connection = await f.connect(input);
  const nativeRoot = path.join(f.directory, 'native');
  assert.equal(connection.config.projectRoot, nativeRoot);
  assert.equal(connection.config.androidProjectRoot, f.directory);
  assert.deepEqual(plain(connection.config.sourcePaths), [path.join(nativeRoot, 'src')]);
  assert.deepEqual(plain(connection.config.symbolSearchPaths), [path.join(nativeRoot, 'obj')]);
  assert.deepEqual(plain(connection.config.sourceMap), { [path.join(nativeRoot, 'old')]: path.join(nativeRoot, 'new') });
  assert.deepEqual(plain(f.calls.find(call => call[0] === 'explicit.libraries').slice(1)), [[path.join(nativeRoot, 'obj')], 'arm64-v8a']);
  const [, device, toolchain] = f.calls.find(call => call[0] === 'adb');
  assert.deepEqual(plain(device), { udid: connection.config.serial, state: 'device' });
  assert.equal(toolchain.sdkRoot, f.sdk);
  assert.equal(toolchain.ndkRoot, f.ndk);
  assert.deepEqual(plain(input), original);
  await connection.close();
  const common = await f.connect(f.config({ projectRoot: 'common', java: { projectRoot: 'java' }, native: {} }));
  assert.equal(common.config.projectRoot, path.join(f.directory, 'common'));
  await common.close();
  const before = f.servers.length;
  for (const overrides of [{ androidProjectRoot: 'other' }, { native: { androidProjectRoot: 'other' } }, { projectRoot: '${workspaceFolder}' }, { native: { sourcePaths: ['bad\npath'] } }, { native: { sourceMap: [] } }, { native: { sourceMap: { old: 7 } } }, { initCommands: 'not-array' }, { native: { exitCommands: ['bad\ncommand'] } }, { native: { stopOnEntry: 'false' } }]) await assert.rejects(f.connect(f.config(overrides)));
  await assert.rejects(f.api.prepareNativeConnection(f.config({ projectRoot: 'relative' }), 42, { ...f.device, projectRoot: undefined }, new AbortController().signal), /absolute project root/);
  assert.equal(f.servers.length, before);
});

// 前置：真实文件系统工具链检查与进程 ABI 校验保持启用；配置及发现失败不部署 server。
test('三、ABI 仅断言真实进程架构及支持列表，发现失败不创建资源', async t => {
  const f = await fixture(t);
  for (const native of [{ sdkRoot: '' }, { ndkRoot: 7 }, { sdkRoot: path.join(f.directory, 'missing-sdk') }, { ndkRoot: path.join(f.directory, 'missing-ndk') }, { abi: 'invalid' }, { abi: 'select' }, { abiSupported: [] }, { abiSupported: ['arm64-v8a', 'invalid'] }]) await assert.rejects(f.connect(f.config({ native })));
  for (const abi of [undefined, 'invalid']) { f.processAbi = abi; await assert.rejects(f.connect()); }
  f.processAbi = 'x86';
  await assert.rejects(f.connect(), /does not match/);
  await assert.rejects(f.connect(f.config({ native: { abiSupported: ['arm64-v8a'] } })), /does not match/);
  assert.equal(f.servers.length, 0);
  const connection = await f.connect(f.config({ native: { abiSupported: ['x86'] } }));
  assert.equal(connection.config.androidAbi, 'x86');
  assert.equal(f.calls.find(call => call[0] === 'server')[3], 'x86');
  assert.deepEqual(plain(f.calls.find(call => call[0] === 'server')[4]), { adb: f.adb, sdkRoot: f.sdk, ndkRoot: f.ndk });
  await connection.close();
  const before = f.servers.length, stoppedBefore = f.stopped.length;
  f.abiFailure = new Error('process ELF read failed');
  await assert.rejects(f.connect(), error => error === f.abiFailure);
  f.abiFailure = undefined;
  f.processAbi = 'arm64-v8a';
  f.libraryFailure = new Error('project library read failed');
  await assert.rejects(f.connect(), error => error === f.libraryFailure);
  assert.equal(f.servers.length, before);
  assert.equal(f.stopped.length, stoppedBefore);
});

// 前置：直接输入最终配置；真实符号算法和租约生成 CodeLLDB 命令，目标字段不可被 Native 选项替换。
test('四、生成真实 CodeLLDB 命令并保留未知选项且不泄露信号', async t => {
  const f = await fixture(t), controller = new AbortController();
  f.forwards = ['serial tcp:4000 localabstract:old', 'other tcp:5000 localabstract:foreign'];
  const input = f.config({ signal: controller.signal, target: 'serial', android: true, androidSourceRoots: [f.directory], vendorTop: 7, native: { type: 'other', request: 'launch', platform: 'host', serial: 'intruder', packageName: 'com.intruder.app', signal: controller.signal, vendorOption: { keep: true }, stopOnEntry: true, initCommands: ['custom init'], postRunCommands: ['custom post'], exitCommands: ['custom exit'] } });
  const connection = await f.connect(input, controller.signal), config = connection.config;
  assert.equal(config.type, 'lldb');
  assert.equal(config.request, 'attach');
  assert.equal(config.platform, 'remote-android');
  assert.equal(config.serial, 'serial');
  assert.equal(config.packageName, 'com.example.app');
  assert.equal(Object.hasOwn(config, 'androidPackageName'), false);
  assert.equal(config.stopOnEntry, true);
  assert.equal(config.vendorTop, 7);
  assert.deepEqual(plain(config.vendorOption), { keep: true });
  for (const key of ['signal', 'native', 'java', 'android', 'target', 'androidSourceRoots', 'sdkRoot', 'ndkRoot', 'mode', 'abi', 'abiSupported']) assert.equal(Object.hasOwn(config, key), false);
  assert.equal(JSON.stringify(config).includes('signal'), false);
  assert.equal(f.calls.find(call => call[0] === 'processAbi')[3], controller.signal);
  assert.equal(config.initCommands[1], 'platform select remote-android');
  assert.equal(config.initCommands[2], 'platform connect unix-abstract-connect://[serial]platform-0');
  assert.deepEqual(Array.from(config.initCommands).slice(3), ['settings set plugin.jit-loader.gdb.enable off', 'custom init']);
  assert.deepEqual(Array.from(config.preRunCommands), ['process handle SIGBUS SIGSEGV --pass true --stop false --notify false']);
  const escaped = f.library.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  assert.deepEqual(Array.from(config.postRunCommands), ['target modules add -- "' + escaped + '"', 'custom post']);
  assert.deepEqual(Array.from(config.exitCommands), ['custom exit', 'log disable lldb platform']);
  f.forwards.push('serial tcp:41873 localabstract:platform-0');
  fs.writeFileSync(logFile(config), 'Connected to Android device "serial"\nForwarding remote socket "platform-0" to local TCP port 41873\n');
  const closing = connection.close();
  assert.equal(connection.close(), closing);
  await closing;
  assert.deepEqual(f.stopped, ['platform-0']);
  assert.deepEqual(f.removed, [41873]);
  assert.deepEqual(f.forwards, ['serial tcp:4000 localabstract:old', 'other tcp:5000 localabstract:foreign']);
  assert.equal(fs.existsSync(logFile(config)), false);
});

// 前置：项目无库；Native-only 仍生成实际进程配置，Dual 不部署 Native；准备结果不代表真实附加成功。
for (const mode of ['native', 'dual']) test('五、无库时 ' + mode + ' 保留明确模式语义且不冒充连接成功', async t => {
  const f = await fixture(t);
  f.libraries = [];
  const diagnostics = [];
  const connection = await f.connect(f.config({ mode, native: {} }), new AbortController().signal, message => diagnostics.push(message));
  assert.ok(diagnostics.some(message => message.includes('进程 ABI：arm64-v8a')));
  assert.ok(diagnostics.some(message => message.includes('项目符号发现完成：0')));
  assert.ok(!diagnostics.some(message => /附加成功|Dual 成功|均已连接/.test(message)));
  if (mode === 'dual') {
    assert.equal(connection, undefined);
    assert.equal(f.calls.filter(call => call[0] === 'adb').length, 0);
    assert.equal(f.servers.length, 0);
    assert.deepEqual(f.stopped, []);
    assert.deepEqual(f.removed, []);
  } else {
    assert.ok(diagnostics.some(message => message.includes('Native-only 仍附加实际进程')));
    assert.equal(connection.config.pid, 42);
    assert.equal(connection.config.packageName, 'com.example.app');
    assert.equal(connection.config.stopOnEntry, false);
    assert.deepEqual(Array.from(connection.config.postRunCommands), []);
    assert.equal(f.servers.length, 1);
    await connection.close();
    assert.deepEqual(f.stopped, ['platform-0']);
    assert.deepEqual(f.removed, []);
  }
});

// 前置：以门闩控制 ABI、部署和转发迟到；取消后不得返回配置或遗留本次资源。
test('六、取消传播至进程 ELF 架构读取并回滚迟到 server 与转发', async t => {
  const f = await fixture(t), early = new AbortController();
  early.abort(new Error('cancel before preparation'));
  await assert.rejects(f.connect(f.config(), early.signal), /cancel before preparation/);
  assert.equal(f.calls.length, 0);
  const abi = new AbortController();
  f.abiEntered = Promise.withResolvers(); f.abiGate = Promise.withResolvers();
  const reading = f.connect(f.config(), abi.signal);
  await f.abiEntered.promise;
  abi.abort(new Error('cancel ABI read')); f.abiGate.resolve();
  await assert.rejects(reading, /cancel ABI read/);
  assert.equal(f.servers.length, 0);
  f.abiGate = undefined;
  const late = new AbortController();
  f.serverEntered = Promise.withResolvers(); f.serverGate = Promise.withResolvers();
  const deploying = f.connect(f.config(), late.signal);
  await f.serverEntered.promise;
  late.abort(new Error('cancel late server')); f.serverGate.resolve();
  await assert.rejects(deploying, /cancel late server/);
  assert.deepEqual(f.stopped, ['platform-0']);
  f.serverGate = undefined;
  const forwarding = new AbortController();
  f.forwardEntered = Promise.withResolvers(); f.forwardGate = Promise.withResolvers();
  const pendingGate = f.forwardGate, preparing = f.connect(f.config(), forwarding.signal);
  await f.forwardEntered.promise;
  forwarding.abort(new Error('cancel late forward')); pendingGate.resolve();
  await assert.rejects(preparing, /cancel late forward/);
  assert.deepEqual(f.stopped, ['platform-0', 'platform-1']);
  assert.deepEqual(f.removed, []);
  assert.equal(f.connections.length, 0);
});

/** 功能：覆盖原评审复现的租约回调故障；输入每个阶段均抛错的诊断；输出真实连接和精确回收；验证：真实租约目录、server 与 W 日志。 */
test('八、诊断输出异常不丢失 Native 转发所有权或影响关闭', async t => {
  const f = await fixture(t);
  const failure = new Error('模拟 Output 写入失败');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args);
  t.after(() => { console.warn = originalWarn; });
  const connection = await f.connect(f.config(), new AbortController().signal, () => { throw failure; });
  const ownedLog = logFile(connection.config);
  assert.equal(fs.existsSync(ownedLog), true);
  f.forwards.push('serial tcp:41873 localabstract:platform-0');
  fs.writeFileSync(ownedLog, 'Connected to Android device "serial"\nForwarding remote socket "platform-0" to local TCP port 41873\n');
  await connection.close();
  assert.equal(fs.existsSync(ownedLog), false);
  assert.deepEqual(f.stopped, ['platform-0']);
  assert.deepEqual(f.removed, [41873]);
  assert.ok(warnings.length >= 4);
  assert.ok(warnings.every(args => String(args[0]).startsWith('W:') && args[1] === failure));
});

// 前置：逐个注入部署、转发与关闭错误；原始错误必须保留，任一清理失败不得跳过另一资源。
test('七、并行准备失败显式回滚且幂等关闭聚合全部资源错误', async t => {
  const f = await fixture(t);
  f.serverFailure = new Error('server deployment failed');
  await assert.rejects(f.connect(), error => {
    assert.equal(error.message, 'Native preparation failed');
    assert.deepEqual(Array.from(error.errors), [f.serverFailure]);
    return true;
  });
  assert.deepEqual(f.stopped, []);
  f.serverFailure = undefined;
  f.adbFailure = new Error('forward preparation failed');
  await assert.rejects(f.connect(), error => error === f.adbFailure);
  assert.equal(f.servers.length, 0);
  assert.deepEqual(f.stopped, []);
  f.adbFailure = undefined;
  f.socket = 'bad;socket';
  await assert.rejects(f.connect(), /Invalid Native server socket/);
  assert.deepEqual(f.stopped, ['bad;socket']);
  f.socket = undefined;
  f.forwardFailure = new Error('baseline read failed');
  await assert.rejects(f.connect(), error => {
    assert.equal(error.message, 'Native preparation failed');
    assert.deepEqual(Array.from(error.errors), [f.forwardFailure]);
    return true;
  });
  assert.deepEqual(f.stopped, ['bad;socket', 'platform-1']);
  f.forwardFailure = undefined;
  const connection = await f.connect();
  // 关闭失败必须先有日志证明和仍匹配的自有转发，不能用空日志伪造回收错误。
  f.forwards.push('serial tcp:41873 localabstract:platform-2');
  fs.writeFileSync(logFile(connection.config), 'Connected to Android device "serial"\nForwarding remote socket "platform-2" to local TCP port 41873\n');
  f.stopFailure = new Error('server stop failed');
  f.forwardFailure = new Error('forward close failed');
  f.expectedCloseErrors.add(connection);
  const first = connection.close();
  assert.equal(connection.close(), first);
  await assert.rejects(first, error => {
    assert.match(error.message, /server and forward cleanup/);
    assert.equal(error.errors[0], f.stopFailure);
    assert.match(error.errors[1].message, /Native forward cleanup failed/);
    assert.deepEqual(Array.from(error.errors[1].errors), [f.forwardFailure]);
    return true;
  });
  assert.deepEqual(f.removed, []);
  assert.equal(fs.existsSync(logFile(connection.config)), true);
  f.forwardFailure = new Error('rollback trigger');
  await assert.rejects(f.connect(), error => {
    assert.match(error.message, /preparation and rollback/);
    assert.equal(error.errors[0].message, 'Native preparation failed');
    assert.deepEqual(Array.from(error.errors[0].errors), [f.forwardFailure]);
    assert.deepEqual(Array.from(error.errors[1].errors), [f.stopFailure]);
    return true;
  });
  assert.deepEqual(f.stopped, ['bad;socket', 'platform-1', 'platform-2', 'platform-3']);
});
