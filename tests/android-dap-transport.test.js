/**
 * 功能点：公开配置直接交给JVM executable或Native引擎，无主DAP代理。
 * 受影响对象：registerAndroidDebugging、registerJvmDebugger及宿主descriptor注册。
 * 复现路径：真实provider准备内存设备，调用已注册JVM descriptor或读取Native返回配置。
 * 测试范围：JVM 直接 JAR 命令、统一 Attach 协议诊断、descriptor 失败清理、Native 配置选项、只读 tracker 与非 Android LLDB 隔离。
 * 执行入口：node --test tests/android-dap-transport.test.js。
 * 预期结果：返回真实引擎配置或Executable，不创建inline wrapper，不虚构DAP响应。
 * 判据：注册类型、命令、参数与原消息不变，只有Dual允许宿主子启动。
 */
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fixture, jvmFixture, source, bounded, turn, root } = require('./fixture/android-public.cjs');

/** 功能：限定公开传输边界等待；输入名称和步骤；输出原结果或明确超时。 */
function test(name, body) { return nodeTest(name, { timeout: 5000 }, t => bounded(Promise.resolve().then(() => body(t)), name, 4000)); }

// 功能：真实注册descriptor直接交付JAR；输入准备后的JVM会话；输出Executable而不是inline实现。
test('JVM公开配置直接进入注册的Executable descriptor', async t => {
  const f = jvmFixture(); t.after(f.close);
  const config = await f.resolve({ java: { adapterJvmArgs: ['-Xmx768m'], logLevel: 'TRACE' } });
  const descriptor = await f.descriptor.createDebugAdapterDescriptor({ id: 'direct', configuration: config, workspaceFolder: f.folder });
  assert.ok(descriptor instanceof f.vscode.DebugAdapterExecutable);
  assert.equal(descriptor.implementation, undefined);
  assert.equal(descriptor.command, path.join(root, 'fixture-jdk', 'bin', 'java'));
  assert.deepEqual(Array.from(descriptor.args), ['-Xmx768m', '-jar', path.join(root, 'resources/jvm-debugger/kotlin-debug-adapter.jar'), '--log-file', path.join(f.context.logUri.fsPath, 'jvm-direct.log'), '--log-level', 'TRACE']);
  assert.deepEqual([...f.factories.keys()], ['android-jvm']);
  assert.equal(f.starts.length, 0);
});

// 功能：Native直接使用LLDB返回配置；输入用户选项；输出原语义及只读tracker。
test('Native交付直接LLDB配置，tracker不写协议或改能力', async t => {
  const f = fixture(); t.after(f.close);
  const config = await f.resolve({ mode: 'native', native: { initCommands: ['settings set target.x 1'], sourceMap: { '/remote': '/local' } } });
  assert.equal(config.type, 'lldb'); assert.equal(config.request, 'attach');
  assert.equal(config.pid, 42); assert.equal(config.serial, 'phone');
  assert.deepEqual(Array.from(config.initCommands), ['settings set target.x 1']);
  const { tracker } = f.track(config);
  const messages = [Object.freeze({ type: 'response', command: 'initialize', success: true, body: Object.freeze({ supportsReadMemoryRequest: true }) }), Object.freeze({ type: 'event', event: 'output', body: Object.freeze({ output: '中文' }) }), Object.freeze({ type: 'request', command: 'runInTerminal', seq: 7 })];
  const before = JSON.stringify(messages);
  for (const value of messages) tracker.onDidSendMessage(value);
  assert.equal(JSON.stringify(messages), before); assert.equal(f.starts.length, 0);
  assert.equal(f.factories.size, 0); assert.equal(tracker.handleMessage, undefined);
});

// 功能：在真实 Native 准备入口区分无库策略；输入相同空扫描及两种模式；输出 Dual 不部署、Native-only 仍连接，不改 Native runtime。
test('真实 Native 准备入口无库时 Dual 不启用而 Native-only 仍可连接', async () => {
  const calls = [], diagnostics = [], signal = new AbortController().signal;
  const api = source('src/android-debugger/native-debugger/adapter.ts', {
    vscode: {},
    './upstream/src/android': {
      getDeviceAdb(target) { calls.push(['backend', target.udid]); return {}; },
      async startLldbServer(_backend, pkg, abi) { calls.push(['server', pkg, abi]); return { socket: 'no-symbol-server', stop: async () => calls.push(['server-stop']) }; },
    },
    './nativeToolchain': {
      nativeToolchainOverrides: () => ({}), validateNativeAbis() {},
      resolveNativeToolchain(projectRoot) { calls.push(['toolchain', projectRoot]); return {}; },
    },
    './nativeSymbols': {
      async selectNativeLibraries(paths, options) { calls.push(['symbols', Array.from(paths), options.abi]); return []; },
      nativeLibraryCommands(libraries) { assert.equal(libraries.length, 0); return []; },
    },
    './forwardLease': { NativeForwardLease: { async create(serial) { calls.push(['lease', serial]); return { command: 'script fixture_forward()', close: async () => calls.push(['lease-close']) }; } } },
    // 功能：隔离本机配置读取并记录准确 Android 根；输入设备项目根；输出空符号配置；验证：Dual/Native-only 无库策略不加载真实 vscode 或写宿主。
    '../../projectLocalConfig': { readProjectLocalConfig(projectRoot) { assert.equal(projectRoot, root); calls.push(['local-config', projectRoot]); return {}; } },
  });
  const device = { serial: 'phone', projectRoot: root, async processAbi(pkg, pid, observedSignal) {
    assert.equal(pkg, 'com.example.app'); assert.equal(pid, 42); assert.equal(observedSignal, signal); return 'arm64-v8a';
  } };
  const input = { type: 'android-debug', name: '无库', request: 'attach', serial: 'phone', packageName: 'com.example.app', mode: 'dual' };
  assert.equal(await api.prepareNativeConnection(input, 42, device, signal, undefined, message => diagnostics.push(message)), undefined);
  assert.equal(calls.some(row => ['toolchain', 'server', 'lease'].includes(row[0])), false);
  const connection = await api.prepareNativeConnection({ ...input, mode: 'native' }, 42, device, signal, undefined, message => diagnostics.push(message));
  assert.equal(connection.config.type, 'lldb'); assert.equal(connection.config.pid, 42);
  assert.equal(connection.config.androidLldbServerSocket, 'no-symbol-server');
  assert.ok(diagnostics.some(line => line.includes('Native-only 仍附加实际进程')));
  assert.equal(calls.filter(row => row[0] === 'server').length, 1);
  assert.deepEqual(calls.filter(row => row[0] === 'local-config'), [['local-config', root], ['local-config', root]]);
  await connection.close(); await connection.close();
  for (const kind of ['server-stop', 'lease-close']) assert.equal(calls.filter(row => row[0] === kind).length, 1);
});

// 功能：协议诊断和生命周期观测同时存在；输入冻结响应与 traceProtocol；输出统一 Attach 日志且真实根仍能完成连接。
test('JVM 协议追踪与 DebugRun 共享 Android Attach 而不覆盖生命周期 tracker', async t => {
  const f = jvmFixture({ settings: { traceProtocol: true } }); t.after(f.close);
  const config = await f.resolve(); const { session, tracker } = f.track(config);
  await f.descriptor.createDebugAdapterDescriptor(session);
  const request = Object.freeze({ type: 'request', command: 'threads', seq: 10 });
  const attached = Object.freeze({ type: 'response', command: 'attach', success: true });
  tracker.onWillReceiveMessage(request); tracker.onDidSendMessage(attached);
  tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true });
  await turn();
  const logs = f.calls.filter(row => row[0] === 'log').map(row => row[1]);
  assert.ok(logs.some(line => line.includes('[JVM]') && line.includes('[session=root]') && line.includes('--> ' + JSON.stringify(request))));
  assert.ok(logs.some(line => line.includes('[session=root]') && line.includes('<-- ' + JSON.stringify(attached))));
  assert.ok(logs.some(line => line.includes('[JVM] ========== 附加成功')));
  tracker.onError(new Error('统一 tracker 原始传输错误')); await turn();
  assert.ok(f.errors.some(line => line.includes('统一 tracker 原始传输错误')));
  await f.owner.dispose();
  assert.deepEqual(f.stops, [session]);
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
});

// 功能：descriptor 尚未产生进程时失败不得等待不存在的退出；输入真实 JVM 准备错误；输出原错误及本运行转发关闭。
test('JVM descriptor 启动失败通知所属 DebugRun 并释放转发', async t => {
  const failure = new Error('原始 JDI 不可用'), f = jvmFixture({ javaError: failure }); t.after(f.close);
  const config = await f.resolve(); const { session } = f.track(config);
  await assert.rejects(f.descriptor.createDebugAdapterDescriptor(session), error => error === failure);
  await f.owner.dispose();
  assert.deepEqual(f.stops, [], '未产生适配器时不得等待 termination');
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
  assert.ok(f.errors.some(line => line.includes(failure.message)));
  assert.ok(f.calls.some(row => row[0] === 'log' && row[1].includes('[session=root]') && row[1].includes('JVM 启动准备失败')));
});

// 功能：普通LLDB不进入Android路径；输入非Android配置；输出相同对象且零设备操作。
test('普通LLDB配置保持对象身份并不访问设备', async t => {
  const f = fixture(); t.after(f.close);
  const config = Object.freeze({ type: 'lldb', request: 'launch', name: '本地C++', program: '/local/app' });
  assert.equal(await f.providers.get('lldb').resolveDebugConfigurationWithSubstitutedVariables(f.folder, config), config);
  assert.deepEqual(f.calls, []);
});
