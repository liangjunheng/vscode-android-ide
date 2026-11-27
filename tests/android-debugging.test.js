/**
 * 功能点：Android 真实调试会话的配置转换、tracker 就绪与资源所有权单元测试。
 * 受影响对象：debugging.ts、device.ts 的设备边界、index.ts、autoConfig.ts、startup.ts 和 NativeConnection 边界。
 * 复现路径：Node>=22、已安装 esbuild；内存加载当前生产模块，注册真实 provider/tracker，手动发送宿主会话事件及 DAP 观测。
 * 测试范围：canonical 配置与字符串 target、两种根 provider/只读 LLDB tracker、六模式、JVM 根/Native 子、并行准备门闩、真实双端就绪、暂停与 stopOnEntry、失败取消、重复断开、迟到资源及并行停止后的退出屏障。
 * 执行入口：node --test tests/android-debugging.test.js；完整回归使用npm test，不连接设备。
 * 预期结果：所有业务流程执行真实函数，仅替换 DebugDevice、NativeConnection、APK 元数据查询和 vscode 宿主边界，无 DAP 代理。
 * 判据：逐项严格断言配置、事件时序、资源账本和 termination 等待；当前缺陷保持失败，不使用 skip、todo 或放宽断言。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Module } = require('node:module');
const { transformSync } = require('esbuild');
const { bounded } = require('./fixture/android-public.cjs');

const root = path.resolve(__dirname, '..');
const sourceRoot = path.join(root, 'src', 'android-debugger');
const serial = 'unit-device-50';
const packageName = 'test.android.debugging';
const pid = 501;

/** 功能：建立可控异步边界；输入无；输出完成和拒绝入口，不使用计时等待。 */
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** 功能：排空当前异步任务；输入无；输出一个宿主事件循环检查点。 */
async function flush() { await new Promise(resolve => setImmediate(resolve)); }

/** 功能：记录 Promise 是否结算；输入业务 Promise；输出不改变其结果的观测。 */
function observe(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(value => { state.settled = true; state.value = value; }, error => { state.settled = true; state.error = error; });
  return state;
}

/** 功能：创建可同步发送的宿主事件；输入无；输出订阅和发送入口。 */
function eventSource() {
  const listeners = new Set();
  return {
    event(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    fire(value) { for (const listener of [...listeners]) listener(value); },
  };
}

/** 功能：搭建独占设备和宿主边界；输入测试上下文；输出真实生产模块及可审计资源账本。 */
function fixture(t) {
  const calls = [], providers = new Map(), trackers = new Map(), cache = new Map();
  const started = eventSource(), terminated = eventSource(), cancelled = eventSource();
  const sessions = new Set(), errors = [], warnings = [];
  const hooks = {};
  const folder = { uri: { fsPath: root } };
  const context = { subscriptions: [], workspaceState: { get: (_key, value) => value, update: async () => undefined, keys: () => [] } };
  let sequence = 0, port = 45000;
  const state = { autoTerminate: true, cancelled: false };
  /** 功能：登记边界调用；输入操作名和参数；输出可精确计数的记录。 */
  function record(name, ...args) { calls.push({ name, args }); }
  /** 功能：建立资源租约；输入明确所有者；输出关闭次数可观测且不隐藏重复关闭的租约。 */
  function lease(name, extra = {}) { return { ...extra, async close() { record(name + '.close'); } }; }
  const nativeServer = lease('native.server');
  const nativeForward = lease('native.forward');
  const native = {
    config: { type: 'lldb', request: 'attach', pid, processId: pid, stopOnEntry: false, androidLldbServerSocket: '/unit/server-50' },
    /** 功能：模拟 NativeConnection 的资源边界；输入无；输出只回收本连接的 server 与 forward。 */
    async close() { record('native.close'); await nativeServer.close(); await nativeForward.close(); },
  };
  class DebugDevice {
    /** 功能：保存设备身份；输入解析后的串号和根目录；输出边界对象。 */
    constructor(value, projectRoot) { this.serial = value; this.projectRoot = projectRoot; record('device.new', value, projectRoot); }
    /** 功能：返回 OS 设备列表；输入取消信号；输出受控枚举结果。 */
    static async devices(signal) { record('devices', signal); return hooks.devices ? hooks.devices(signal) : [{ serial, state: 'device' }, { serial: 'offline-device', state: 'offline' }]; }
    /** 功能：模拟唯一应用启动；输入真实业务传入参数；输出 PID。 */
    async launch(...args) { record('launch', ...args); return hooks.launch ? hooks.launch(...args) : pid; }
    /** 功能：模拟设备进程表；输入取消信号；输出现存目标。 */
    async clients(signal) { record('clients', signal); return hooks.clients ? hooks.clients(signal) : [{ pid, packageName }]; }
    /** 功能：模拟自有 JDWP 转发；输入目标和取消信号；输出独占端口租约。 */
    async forward(...args) { record('forward', ...args); return hooks.forward ? hooks.forward(...args) : lease('java.forward', { port: ++port }); }
    /** 功能：模拟 Native 恢复连接；输入目标和取消信号；输出长寿命恢复租约。 */
    async resume(...args) { record('resume', ...args); return hooks.resume ? hooks.resume(...args) : lease('resume'); }
    /** 功能：记录清除调试应用；输入无；输出设备副作用记录。 */
    async clearDebugApp() { record('clearDebugApp'); if (hooks.clearDebugApp) await hooks.clearDebugApp(); }
    /** 功能：记录强停目标；输入包名；输出设备副作用记录。 */
    async stop(value) { record('app.stop', value); if (hooks.stop) await hooks.stop(value); }
  }
  const vscode = {
    DebugConfigurationProviderTriggerKind: { Dynamic: 2 },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    commands: { registerCommand: (...args) => { record('command.register', ...args); return { dispose() {} }; }, executeCommand: async (...args) => { record('command', ...args); } },
    window: {
      showQuickPick: async (...args) => { record('pick', ...args); return hooks.pick ? hooks.pick(...args) : args[0][0]; },
      createOutputChannel: (name, settings) => { assert.equal(name, 'Android Attach'); assert.equal(settings.log, true); return { clear: () => { record('output.clear'); }, appendLine: line => { record('output', name, line); if (hooks.output) hooks.output(line); }, warn: line => { record('output.warn', name, line); if (hooks.outputWarn) hooks.outputWarn(line); }, show: () => { record('output.show'); if (hooks.outputShow) hooks.outputShow(); }, dispose() {} }; },
      showErrorMessage: async value => { errors.push(value); },
    },
    debug: {
      activeDebugConsole: { appendLine: line => { record('console.output', line); } },
      onDidStartDebugSession: started.event,
      onDidTerminateDebugSession: terminated.event,
      registerDebugConfigurationProvider(type, provider, trigger) {
        record('provider.register', type, trigger);
        if (trigger === undefined) providers.set(type, provider);
        return { dispose() {} };
      },
      registerDebugAdapterTrackerFactory(type, factory) { trackers.set(type, factory); return { dispose() {} }; },
      async startDebugging(...args) { record('session.start', ...args); return hooks.start ? hooks.start(...args) : true; },
      async stopDebugging(session) { record('session.stop', session); if (hooks.sessionStop) await hooks.sessionStop(session); if (state.autoTerminate) end(session); },
    },
  };
  /** 功能：发送精确会话退出；输入自有或无关会话；输出真实生产订阅收到 termination。 */
  function end(session) { sessions.delete(session); terminated.fire(session); }
  /** 功能：内存加载真实 TS；输入已知模块名；输出夹具内共享的真实业务导出。 */
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    const filename = path.join(sourceRoot, name + '.ts');
    const loaded = new Module(filename, module);
    cache.set(name, loaded);
    loaded.filename = filename;
    loaded.paths = Module._nodeModulePaths(root);
    loaded.require = id => {
      if (id === 'vscode') return vscode;
      if (id === './device') return { DebugDevice };
      if (id === './native-debugger/adapter') return {
        prepareNativeConnection: async (...args) => {
          record('native.prepare', ...args);
          assert.equal(args.length, 6); assert.equal(typeof args[5], 'function');
          if (hooks.native) return hooks.native(...args);
          native.config.stopOnEntry = args[0].native?.stopOnEntry ?? args[0].stopOnEntry ?? false;
          return native;
        },
      };
      if (id === './native-debugger/upstream/src/android') return {
        getPackageNameFromApk: async (...args) => { record('apk.package', ...args); return packageName; },
      };
      if (['./debugging', './index', './autoConfig', './startup', './errors'].includes(id)) return load(id.slice(2));
      if (id === '../adb-server/adb-server') return { ensureAdbServer: async () => 5037 };
      assert.ok(id.startsWith('node:'), '禁止意外加载未隔离的 OS 或设备依赖：' + id);
      return require(id);
    };
    const code = transformSync(fs.readFileSync(filename, 'utf8'), { loader: 'ts', format: 'cjs', target: 'node22' }).code;
    // 只替换日志宿主，不替换真实错误聚合和业务错误路径。
    const consoleBoundary = { warn: (...args) => warnings.push(args) };
    const wrapper = new Function('exports', 'require', 'module', '__filename', '__dirname', 'console', code);
    wrapper(loaded.exports, loaded.require, loaded, filename, path.dirname(filename), consoleBoundary);
    return loaded.exports;
  }
  const api = load('index'), startup = load('startup');
  const owner = load('debugging').registerAndroidDebugging(context, () => ({ packageName }));
  const token = {
    get isCancellationRequested() { return state.cancelled; },
    onCancellationRequested: cancelled.event,
  };
  /** 功能：按生产最终 provider 解析；输入配置及可选令牌；输出真实引擎配置。 */
  function resolve(config, cancellation = token, workspace = folder) {
    return providers.get(config.type).resolveDebugConfigurationWithSubstitutedVariables(workspace, config, cancellation);
  }
  /** 功能：构造宿主实际会话并取得真实 tracker；输入引擎配置和父会话；输出会话与 tracker。 */
  function session(config, parentSession) {
    const value = { id: 'session-' + ++sequence, type: config.type, name: config.name, configuration: config, parentSession, workspaceFolder: folder,
      async customRequest() { assert.fail('必须通过 stopDebugging 精确停止会话，禁止 customRequest'); } };
    const tracker = trackers.get(config.type)?.createDebugAdapterTracker(value);
    sessions.add(value);
    started.fire(value);
    return { session: value, tracker };
  }
  t.after(async () => {
    state.autoTerminate = true;
    for (const value of [...sessions]) end(value);
    await bounded(owner.dispose(), '独占调试夹具清理');
    for (const subscription of context.subscriptions) if (subscription !== owner) await subscription.dispose();
  });
  return {
    api, startup, owner, providers, trackers, vscode, context, folder, hooks, state, token, native, calls, errors, warnings,
    lease, resolve, session, end,
    count: name => calls.filter(value => value.name === name).length,
    entries: name => calls.filter(value => value.name === name),
    cancel() { state.cancelled = true; cancelled.fire(); },
  };
}

/** 功能：生成明确身份的输入；输入模式、请求及覆盖；输出不依赖真机的外部配置。 */
function config(mode = 'native', request = 'launch', extra = {}) {
  return { type: 'android-debug', name: '任务50-' + mode + '-' + request, mode, request, serial, packageName,
    ...(request === 'attach' ? { pid } : {}), ...extra };
}

/** 功能：向真实 tracker 交付响应；输入命令及响应覆盖；输出生产状态变化。 */
function response(tracker, command, extra = {}) { tracker.onDidSendMessage({ type: 'response', command, success: true, ...extra }); }

/** 功能：向真实 tracker 交付事件；输入事件名；输出生产状态变化。 */
function event(tracker, name) { tracker.onDidSendMessage({ type: 'event', event: name, body: {} }); }

/** 功能：交付完整引擎就绪序列；输入 tracker 和是否继续；输出实际业务推进。 */
function ready(tracker, continued = false) {
  response(tracker, 'initialize', { body: { supportsConfigurationDoneRequest: true } });
  response(tracker, 'attach');
  response(tracker, 'configurationDone');
  if (continued) event(tracker, 'continued');
}

/** 功能：声明隔离场景；输入中文名称与步骤；输出带超时诊断的独立真实业务测试。 */
function scenario(name, body) { test(name, { timeout: 5000 }, async t => bounded(Promise.resolve().then(() => body(fixture(t), t)), name, 4000)); }

/**
 * 功能点：公开调试启动清空Output，同一引擎配置重入不重复清空。
 * 受影响对象：Android provider、Android Attach通道与DebugRun准备诊断。
 * 复现路径：运行Java Attach，把返回引擎配置再次交给provider，再清理并启动另一个调试请求。
 * 测试范围：连续调试及同一引擎重入。
 * 执行入口：node --test --test-name-pattern="output fresh operation" tests/android-debugging.test.js。
 * 预期结果：新请求各清空一次并追加诊断，重入返回同一配置不重复清空。
 * 判据：清空次数为两次，新请求各有一条开始日志，重入返回同一配置。
 */
// 功能：验证Attach通道清空与provider重入边界；验证：上述入口。
scenario('output fresh operation clears Attach and preserves engine reentry', async h => {
  const input = config('java', 'attach');
  const engine = await h.resolve(input);
  assert.equal(await h.resolve(engine), engine);
  await h.owner.dispose();
  await h.resolve(input);
  assert.equal(h.count('output.clear'), 2);
  assert.equal(h.entries('output').filter(call => call.args[1].includes('Attach 开始')).length, 2);
});

/**
 * 功能点：不同配置名附加同一设备和 PID 时只建立一条 JDWP 连接。
 * 受影响对象：Android provider、DebugRun 目标占用和自有转发清理。
 * 复现路径：以 Node>=22 加载生产协调器，首次附加暂停在转发分配中，以不同配置名再次附加；退出首个会话并等待清理后重附加。
 * 测试范围：准备中、活动、清理中与清理后的目标占用；并行 Launch 无设备副作用、宿主拒绝停止不提前释放、外部端口配置不可冒充重入。
 * 执行入口：node --test --test-name-pattern='同PID防重' tests/android-debugging.test.js。
 * 预期结果：重复请求报本扩展占用，释放后重新分配转发。
 * 判据：重复请求不产生转发，不关闭首个会话；清理后成功附加。
 */
scenario('同PID防重：不同配置名不得二次连接，清理完成后可重附加', async h => {
  const input = config('java', 'attach');
  const other = { ...input, name: '另一个 JVM 配置' };
  const pending = deferred(), closing = deferred();
  let cleanupStarted = false;
  h.hooks.forward = () => pending.promise;
  const first = h.resolve(input);
  await flush();
  assert.equal(h.count('forward'), 1);
  try { await assert.rejects(h.resolve(other), /本扩展已在调试该进程/); }
  finally { pending.resolve({ port: 45001, close() { cleanupStarted = true; return closing.promise; } }); }
  const active = h.session(await first);
  try {
    assert.equal(h.count('forward'), 1);
    ready(active.tracker);
    await assert.rejects(h.resolve(other), /本扩展已在调试该进程/);
    h.end(active.session);
    await flush();
    assert.equal(cleanupStarted, true);
    await assert.rejects(h.resolve(other), /本扩展已在调试该进程/);
  } finally { closing.resolve(); }
  await flush();
  h.hooks.forward = undefined;
  await h.resolve(other);
  assert.equal(h.count('forward'), 2);
});

scenario('同PID防重：并行 Launch 不得停止已有附加目标', async h => {
  const active = h.session(await h.resolve(config('java', 'attach')));
  ready(active.tracker);
  await assert.rejects(h.resolve(config('dual', 'launch')), /拒绝并行启动或附加/);
  assert.equal(h.count('launch'), 0);
  assert.equal(h.count('session.stop'), 0);
  assert.equal(h.count('app.stop'), 0);
});

scenario('同PID防重：宿主拒绝停止时等待真实退出再释放转发', async h => {
  const input = config('java', 'attach');
  const active = h.session(await h.resolve(input));
  ready(active.tracker);
  h.hooks.sessionStop = async () => { throw new Error('宿主停止失败'); };
  const closed = assert.rejects(h.owner.dispose(), /Android debugger shutdown failed/);
  try {
    await flush();
    assert.equal(h.count('session.stop'), 1);
    await assert.rejects(h.resolve({ ...input, name: '另一个调试请求' }), /本扩展已在调试该进程/);
    assert.equal(h.count('java.forward.close'), 0);
  } finally { h.end(active.session); await closed; }
  await h.resolve({ ...input, name: '退出后附加' });
  assert.equal(h.count('forward'), 2);
});

scenario('同PID防重：独立外部端口配置不能复用当前引擎配置', async h => {
  const input = { ...config('java', 'attach'), type: 'android-jvm', android: true, port: 47001, preLaunchTask: '自有转发' };
  const engine = await h.resolve(input);
  assert.equal(await h.resolve(engine), engine);
  await assert.rejects(h.resolve({ ...input }), /already running/);
  await assert.rejects(h.resolve({ ...input, name: '另一个外部端口配置' }), /本扩展已在调试该进程/);
  assert.equal(h.count('forward'), 0);
});

/**
 * 功能点：JDWP EOF 提示标明目标而不误判外部占用。
 * 受影响对象：DebugRun 的 DAP tracker、错误提示和失败清理。
 * 复现路径：以 Node>=22 解析 Java Attach；向真实 tracker 交付失败响应，分别使用握手 EOF 和其他错误。
 * 测试范围：错误原文、目标身份、不重试及精确清理。
 * 执行入口：node --test --test-name-pattern='EOF诊断' tests/android-debugging.test.js。
 * 预期结果：仅 EOF 增补原因边界，其他错误原样显示。
 * 判据：不把 EOF 写成已占用；每轮只分配和清理一次转发。
 */
for (const eof of [true, false]) scenario(`EOF诊断：${eof ? '握手 EOF' : '其他错误'}`, async h => {
  const engine = await h.resolve(config('java', 'attach'));
  const active = h.session(engine);
  const reason = eof ? 'JDWP handshake failed at 127.0.0.1 (java.io.IOException:handshake failed - connection prematurally closed)' : 'Connection reset';
  response(active.tracker, 'attach', { success: false, message: reason });
  await h.owner.dispose();
  const diagnostic = h.errors.join('\n');
  if (eof) {
    assert.ok(diagnostic.startsWith(`Error: ${reason}`));
    assert.ok(diagnostic.includes(`设备=${serial}，包=${packageName}，PID=${pid}，地址=127.0.0.1:${engine.port}`));
    assert.match(diagnostic, /仅凭 EOF 无法确认/);
    assert.doesNotMatch(diagnostic, /本扩展已在调试|Android Studio/);
  } else assert.equal(diagnostic, `Error: ${reason}`);
  assert.equal(h.count('forward'), 1);
  assert.equal(h.count('java.forward.close'), 1);
});

scenario('Attach 输出标记双端就绪与调试器原始输出', async h => {
  const parent = h.session(await h.resolve(config('dual', 'attach')));
  assert.equal(parent.session.type, 'android-jvm');
  parent.tracker.onDidSendMessage({ type: 'event', event: 'output', body: { output: 'jvm diagnostic\n' } });
  ready(parent.tracker);
  await flush();
  assert.ok(h.entries('output').some(value => value.args[1].includes('[JVM] ========== 附加成功')));
  assert.ok(!h.entries('output').some(value => value.args[1].includes('Dual 成功')));
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  assert.equal(child.session.type, 'lldb');
  child.tracker.onDidSendMessage({ type: 'event', event: 'output', body: { output: 'native diagnostic\n' } });
  ready(child.tracker);
  assert.ok(h.entries('output').some(value => value.args[1].includes('[Native] native diagnostic')));
  assert.ok(h.entries('output').some(value => value.args[1].includes('[JVM] jvm diagnostic')));
  assert.ok(h.entries('output').some(value => value.args[1].includes('[Native] ========== 附加成功')));
  assert.equal(h.entries('output').filter(value => value.args[1].includes('Dual 成功')).length, 1);
});

scenario('Attach 输出标记 Native 子会话失败且不标记 Dual 成功', async h => {
  const parent = h.session(await h.resolve(config('dual', 'attach')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  response(child.tracker, 'attach', { success: false, message: '模拟连接失败' });
  await flush();
  assert.ok(h.entries('output').some(value => value.args[1].includes('[Native] attach：========== 失败 ==========')));
  assert.ok(!h.entries('output').some(value => value.args[1].includes('Dual 成功')));
});

scenario('Attach 取消输出明确标记且不标记成功', async h => {
  const gate = deferred();
  h.hooks.clients = () => gate.promise;
  const pending = h.resolve(config('native', 'attach'));
  await flush();
  h.cancel();
  gate.resolve([{ pid, packageName }]);
  await assert.rejects(pending, /cancelled/i);
  assert.ok(h.entries('output').some(value => value.args[1].includes('已取消')));
  assert.ok(!h.entries('output').some(value => value.args[1].includes('附加成功')));
});

scenario('Native 单侧成功输出来源和运行编号', async h => {
  const parent = h.session(await h.resolve(config('native', 'attach')));
  ready(parent.tracker);
  await flush();
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => line.includes('[Native] ========== 附加成功')));
  assert.ok(lines.some(line => /\[运行 \d+\]/.test(line)));
});

/** 功能：验证日志的多行身份及常见凭据过滤；输入 DAP 输出而非变量响应；输出逐行带身份且不泄露凭据；验证：本场景。 */
scenario('Attach 多行诊断逐行关联且不打印变量协议', async h => {
  const parent = h.session(await h.resolve(config('native', 'attach')));
  const from = h.entries('output').length;
  parent.tracker.onDidSendMessage({ type: 'event', event: 'output', body: { output: '第一行\npassword=private-value\ntoken=private-token\n{"password":"json-private"}\nAuthorization: Bearer bearer-private\nhttps://user:pass@host.test\n最后一行\n' } });
  parent.tracker.onDidSendMessage({ type: 'response', command: 'variables', success: true, body: { variables: [{ name: 'secret', value: 'variable-value' }] } });
  const lines = h.entries('output').slice(from).map(value => value.args[1]);
  assert.equal(lines.length, 7);
  assert.ok(lines.every(line => /\[运行 \d+\].*\[Native\]/.test(line)));
  assert.ok(lines.some(line => line.includes('第一行')) && lines.some(line => line.includes('最后一行')));
  assert.ok(!lines.join('\n').includes('private-value'));
  assert.ok(!lines.join('\n').includes('private-token'));
  for (const secret of ['json-private', 'bearer-private', 'user:pass@']) assert.ok(!lines.join('\n').includes(secret));
  const sensitive = [
    'Authorization: Basic basic-private',
    JSON.stringify({ password: 'prefix"escaped-private-suffix' }),
    JSON.stringify({ token: 'slash\\private-token-suffix' }),
  ];
  const secretFrom = h.entries('output').length;
  for (const output of sensitive) parent.tracker.onDidSendMessage({ type: 'event', event: 'output', body: { output } });
  const secretLines = h.entries('output').slice(secretFrom).map(value => value.args[1]).join('\n');
  for (const value of ['basic-private', 'escaped-private-suffix', 'private-token-suffix']) assert.ok(!secretLines.includes(value));
  assert.ok(!lines.join('\n').includes('variable-value'));
});

/** 功能：验证取消设备/进程选择均有结果；输入选择取消；输出已取消，不创建调试资源；验证：本场景。 */
for (const choice of ['device', 'process']) scenario('Attach ' + choice + ' 选择取消输出结果', async h => {
  h.hooks.pick = async () => undefined;
  if (choice === 'process') h.hooks.clients = async () => [{ pid, packageName }, { pid: pid + 1, packageName }];
  const input = choice === 'device' ? config('native', 'attach', { serial: undefined, target: 'select' }) : config('native', 'attach', { pid: undefined });
  assert.equal(await h.resolve(input), undefined);
  assert.ok(h.entries('output').some(value => value.args[1].includes('已取消')));
  assert.equal(h.count('native.prepare'), 0);
  assert.equal(h.count('forward'), 0);
});

/** 功能：验证配置错误也实时输出；输入非法 PID；输出失败原因和运行身份，无设备调用；验证：本场景。 */
scenario('Attach 早期配置失败输出身份和原因', async h => {
  await assert.rejects(h.resolve(config('native', 'attach', { pid: -1 })), /process id/);
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => /\[运行 \d+\].*准备失败.*process id/.test(line)));
  assert.equal(h.count('devices'), 0);
});

/** 功能：验证适配器错误及清理失败来源；输入 JVM 适配器错误和独占资源关闭失败；输出归属与完整清理原因；验证：本场景。 */
scenario('Attach JVM 适配器失败和资源清理错误保留完整原因', async h => {
  h.hooks.forward = async () => ({ port: 45001, async close() { throw new Error('测试转发关闭失败'); } });
  const parent = h.session(await h.resolve(config('java', 'attach')));
  parent.tracker.onError(new Error('测试 JVM 传输失败'));
  await flush(); await flush();
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => line.includes('[JVM]') && line.includes('适配器失败') && line.includes('测试 JVM 传输失败')));
  assert.ok(lines.some(line => line.includes('清理失败') && line.includes('测试转发关闭失败')));
  assert.ok(!lines.some(line => line.includes('附加成功')));
  await h.owner.dispose();
});

/** 功能：验证 descriptor 诊断只归属当前真实会话；输入双端会话和异步准备消息；输出同一运行的分引擎日志；验证：本场景。 */
scenario('Attach 接收所属 JVM descriptor 的准备诊断', async h => {
  const parent = h.session(await h.resolve(config('dual', 'attach')));
  ready(parent.tracker, true); await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  h.owner.diagnostic(parent.session, '正在检查 Java');
  h.owner.diagnostic(child.session, '正在检查 Native');
  h.owner.diagnostic({ ...child.session, configuration: { name: '无关配置', serial: 'other' } }, '不可输出的无关消息');
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => line.includes('[JVM]') && line.includes('正在检查 Java')));
  assert.ok(lines.some(line => line.includes('[Native]') && line.includes('正在检查 Native')));
  assert.ok(!lines.some(line => line.includes('不可输出的无关消息')));
});

/** 功能：验证主动断开后输送的适配器读错误不被标成连接失败；输入真实 disconnect 请求及迟到 onError；输出 W 诊断且继续回收；验证：本场景。 */
scenario('Attach 正常断开后的 read error 保留为退出警告而非失败', async h => {
  const parent = h.session(await h.resolve(config('java', 'attach')));
  ready(parent.tracker); await flush();
  parent.tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect', arguments: { terminateDebuggee: false } });
  parent.tracker.onError(new Error('read error'));
  h.end(parent.session); await h.owner.dispose();
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => line.includes('[WARN] 断开过程诊断') && line.includes('read error')));
  assert.ok(lines.some(line => line.includes('资源回收完成')));
  assert.ok(!lines.some(line => line.includes('调试失败')));
  assert.deepEqual(h.errors, []);
});

scenario('Attach Dual JDWP 在途取消只输出取消', async h => {
  const source = new AbortController();
  const input = config('dual', 'attach');
  const unregister = h.startup.registerDebugStartup(input, source.signal);
  const gate = deferred();
  h.hooks.forward = () => gate.promise;
  const pending = h.resolve(input);
  await flush();
  source.abort(new Error('用户取消 JDWP 转发'));
  gate.resolve(h.lease('cancelled.forward', { port: 45001 }));
  await assert.rejects(pending, /用户取消 JDWP 转发|Android debugging ended/);
  await h.owner.dispose(); unregister();
  const lines = h.entries('output').map(value => value.args[1]);
  assert.ok(lines.some(line => line.includes('已取消')));
  assert.ok(!lines.some(line => line.includes('启动失败')));
  assert.ok(!lines.some(line => line.includes('Dual 成功')));
  assert.equal(h.count('cancelled.forward.close'), 1);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

/** 功能：复现退出和关闭日志抛错；输入受控输出通道及真实 tracker 事件；输出状态推进、W 诊断与精确资源回收；验证：本场景。 */
scenario('Attach Output 异常不阻断适配器退出和资源释放', async h => {
  const failure = new Error('模拟 Output 写入失败');
  h.hooks.outputShow = () => { throw failure; };
  const parent = h.session(await h.resolve(config('dual', 'attach')));
  ready(parent.tracker, true); await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  ready(child.tracker); await flush();
  h.hooks.output = () => { throw failure; };
  parent.tracker.onExit(0);
  await flush(); await h.owner.dispose();
  assert.deepEqual(h.entries('session.stop').map(value => value.args[0].id), [child.session.id]);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('java.forward.close'), 1);
  assert.equal(h.count('app.stop'), 0);
  assert.ok(h.warnings.some(args => String(args[0]).startsWith('W:') && args[1] === failure));
});

/** 功能：核对真实注册表与六模式模板副本；输入夹具注册结果；输出仅两个根 provider、只读 tracker 且无旧命令；验证：本场景逐项比对注册次序与模板独立性。 */
scenario('注册真实最终 provider/tracker，不注册 DAP 代理，模板独立且包含六模式', async h => {
  assert.deepEqual([...h.providers.keys()], ['android-debug', 'android-jvm']);
  assert.deepEqual([...h.trackers.keys()], ['lldb', 'android-jvm']);
  assert.equal(h.count('provider.register'), 3);
  assert.equal(h.providers.has('lldb'), false);
  assert.deepEqual(h.entries('provider.register').map(value => value.args), [
    ['android-debug', undefined], ['android-jvm', undefined], ['android-debug', h.vscode.DebugConfigurationProviderTriggerKind.Dynamic],
  ]);
  assert.equal(h.count('command.register'), 0);
  const provider = h.providers.get('android-debug');
  const first = provider.provideDebugConfigurations(), second = provider.provideDebugConfigurations();
  assert.deepEqual(first.map(value => value.mode + '/' + value.request), ['native/launch', 'native/attach', 'java/launch', 'java/attach', 'dual/launch', 'dual/attach']);
  assert.ok(first.every(value => value.type === 'android-debug'));
  first[0].native.symbolSearchPaths.push('changed');
  assert.deepEqual(second[0].native.symbolSearchPaths, []);
  assert.equal(second[0].native.abi, undefined);
  const input = config();
  assert.deepEqual(provider.resolveDebugConfiguration(h.folder, input), input);
  assert.notEqual(provider.resolveDebugConfiguration(h.folder, input), input);
  assert.equal(h.trackers.get('lldb').createDebugAdapterTracker({ configuration: { name: 'unrelated', serial } }), undefined);
});

for (const mode of ['native', 'java', 'dual']) for (const request of ['launch', 'attach']) {
  scenario('六模式 ' + mode + '/' + request + '：真实转换、单次目标管理与资源归属', async h => {
    const input = config(mode, request), before = structuredClone(input);
    const engine = await h.resolve(input);
    assert.deepEqual(input, before);
    assert.equal(engine.type, mode === 'native' ? 'lldb' : 'android-jvm');
    assert.equal(engine.request, 'attach');
    assert.equal(engine.pid, pid);
    assert.equal(engine.serial, serial);
    assert.equal(engine.packageName, packageName);
    assert.equal(h.count('launch'), request === 'launch' ? 1 : 0);
    assert.equal(h.count('clients'), request === 'attach' ? 1 : 0);
    assert.equal(h.count('native.prepare'), mode === 'java' ? 0 : 1);
    assert.equal(h.count('forward'), mode === 'native' ? 0 : 1);
    if (mode === 'dual') assert.equal(h.count('session.start'), 0);
    if (request === 'launch') assert.deepEqual(h.entries('launch')[0].args.slice(0, 3), [packageName, undefined, undefined]);
    if (mode !== 'java') {
      const args = h.entries('native.prepare')[0].args;
      assert.equal(args[1], pid);
      assert.equal(args[2].serial, serial);
      assert.equal(args[4], h.folder);
      assert.equal(args.length, 6);
      assert.equal(typeof args[5], 'function');
      args[5]('测试 Native 阶段诊断');
      assert.ok(h.entries('output').some(value => value.args[1].includes('[Native] 测试 Native 阶段诊断')));
    }
    const rootSession = h.session(engine);
    ready(rootSession.tracker, mode === 'dual');
    await flush();
    if (mode === 'dual') {
      assert.equal(h.count('session.start'), 1);
      const childConfig = h.entries('session.start')[0].args[1];
      assert.equal(childConfig.type, 'lldb');
      assert.equal(childConfig.name, input.name + ' · Native');
      assert.equal(childConfig.request, 'attach');
      assert.equal(childConfig.pid, pid);
      assert.equal(h.entries('session.start')[0].args[2].parentSession, rootSession.session);
      const child = h.session(childConfig, rootSession.session);
      ready(child.tracker);
    }
    await flush();
    assert.equal(h.count('launch'), request === 'launch' ? 1 : 0);
    assert.equal(h.count('resume'), mode === 'native' && request === 'launch' ? 1 : 0);
    assert.equal(h.count('forward'), mode === 'native' ? 0 : 1);
    await h.owner.dispose();
    await h.owner.dispose();
    assert.equal(h.count('native.close'), mode === 'java' ? 0 : 1);
    assert.equal(h.count('native.server.close'), mode === 'java' ? 0 : 1);
    assert.equal(h.count('native.forward.close'), mode === 'java' ? 0 : 1);
    assert.equal(h.count('java.forward.close'), mode === 'native' ? 0 : 1);
    assert.equal(h.count('resume.close'), mode === 'native' && request === 'launch' ? 1 : 0);
    assert.equal(h.count('clearDebugApp'), request === 'launch' ? 1 : 0);
    assert.equal(h.count('app.stop'), 0, '正常 detach 不强停已就绪应用');
    assert.deepEqual(h.errors, []);
  });
}

scenario('Native 必须等 attach 和 configurationDone；重复事件只恢复一次且不代理消息', async h => {
  const { tracker } = h.session(await h.resolve(config()));
  const message = { type: 'request', command: 'setBreakpoints', arguments: { source: { path: 'Main.kt' }, breakpoints: [{ line: 10 }] } };
  const before = structuredClone(message);
  tracker.onWillReceiveMessage(message);
  assert.deepEqual(message, before);
  response(tracker, 'initialize', { body: { supportsConfigurationDoneRequest: true } });
  response(tracker, 'attach');
  event(tracker, 'continued');
  await flush();
  assert.equal(h.count('resume'), 0);
  response(tracker, 'configurationDone');
  await flush();
  assert.equal(h.count('resume'), 1);
  ready(tracker, true);
  await flush();
  assert.equal(h.count('resume'), 1);
  assert.equal(h.count('session.start'), 0);
});

scenario('initialize 明确不支持 configurationDone 时，attach 后即可恢复', async h => {
  const { tracker } = h.session(await h.resolve(config()));
  response(tracker, 'initialize', { body: { supportsConfigurationDoneRequest: false } });
  await flush();
  assert.equal(h.count('resume'), 0);
  response(tracker, 'attach');
  await flush();
  assert.equal(h.count('resume'), 1);
});

for (const resumeProcess of [false, true]) scenario('Native Attach 的 resumeProcess=' + resumeProcess + ' 被准确保留', async h => {
  const { tracker } = h.session(await h.resolve(config('native', 'attach', { resumeProcess })));
  ready(tracker);
  await flush();
  assert.equal(h.count('resume'), Number(resumeProcess));
  assert.equal(h.count('launch'), 0);
});

scenario('Dual 必须在 JVM attach 和 configurationDone 后启动 Native，continued 不阻塞交接', async h => {
  const { tracker } = h.session(await h.resolve(config('dual')));
  ready(tracker);
  await flush();
  assert.equal(h.count('session.start'), 1);
  event(tracker, 'continued');
  await flush();
  assert.equal(h.count('session.start'), 1);
  assert.equal(h.count('native.prepare'), 1);
  assert.equal(h.count('forward'), 1);
  assert.equal(h.count('launch'), 1);
});

/** 功能：暂停属于引擎正常状态；输入根或子会话 stopped；输出可完成 Dual 且不发送 continue；验证：本场景。 */
for (const phase of ['before', 'during']) scenario('Dual 在交接' + phase + '暂停保持正常状态且不自动继续', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  if (phase === 'before') event(parent.tracker, 'stopped');
  ready(parent.tracker);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  if (phase === 'during') event(child.tracker, 'stopped');
  ready(child.tracker);
  await flush();
  assert.deepEqual(h.errors, []);
  assert.equal(h.count('resume'), 0);
  assert.equal(h.count('command'), 0);
  assert.equal(h.entries('output').filter(value => value.args[1].includes('Dual 成功')).length, 1);
  await h.owner.dispose();
  assert.equal(h.count('app.stop'), 0);
});

/** 功能：允许顶层和 Native 嵌套 stopOnEntry；输入真实 Dual 准备；输出传给 Native 的原选项与可完成的暂停子会话；验证：本场景。 */
for (const extra of [{ stopOnEntry: true }, { native: { stopOnEntry: true } }]) scenario('Dual 允许 stopOnEntry：' + JSON.stringify(extra), async h => {
  const input = config('dual', 'attach', extra);
  const parent = h.session(await h.resolve(input));
  assert.equal(parent.session.type, 'android-jvm');
  assert.deepEqual(h.entries('native.prepare')[0].args[0].native, input.native);
  assert.equal(h.entries('native.prepare')[0].args[0].stopOnEntry, input.stopOnEntry);
  ready(parent.tracker); await flush();
  const childConfig = h.entries('session.start')[0].args[1];
  assert.equal(childConfig.stopOnEntry, true);
  const child = h.session(childConfig, parent.session);
  event(child.tracker, 'stopped'); ready(child.tracker); await flush();
  assert.deepEqual(h.errors, []);
  assert.equal(h.count('resume'), 0);
  await h.owner.dispose();
  assert.equal(h.count('app.stop'), 0);
});

for (const childState of ['start-true', 'attach-only', 'configured']) scenario('Dual Native 完成判据：' + childState + '，退出必须区分是否真正就绪', async h => {
  const input = config('dual');
  const rootSession = h.session(await h.resolve(input));
  ready(rootSession.tracker, true);
  await flush();
  assert.equal(h.count('session.start'), 1);
  if (childState !== 'start-true') {
    const child = h.session(h.entries('session.start')[0].args[1], rootSession.session);
    response(child.tracker, 'attach');
    if (childState === 'configured') response(child.tracker, 'configurationDone');
  }
  await flush();
  h.end(rootSession.session);
  await flush();
  await h.owner.dispose();
  assert.equal(h.count('app.stop'), childState === 'configured' ? 0 : 1,
    'startDebugging=true 或仅 attach 不是 Native 完成；未完成 Launch 必须回滚');
  assert.equal(h.count('java.forward.close'), 1);
  assert.equal(h.count('native.server.close'), 1);
});

for (const command of ['initialize', 'attach', 'configurationDone']) scenario('Dual 子 Native ' + command + '失败触发真实失败和清理', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  response(child.tracker, command, { success: false, message: '任务26 Native 拒绝' });
  await flush();
  await h.owner.dispose();
  assert.ok(h.errors.some(value => value.includes('任务26 Native 拒绝')));
  assert.equal(h.count('app.stop'), 1);
  assert.equal(h.count('java.forward.close'), 1);
  assert.equal(h.count('native.close'), 1);
});

scenario('Dual 子 Native start=false 必须报错而非变为就绪', async h => {
  h.hooks.start = async () => false;
  const { tracker } = h.session(await h.resolve(config('dual')));
  ready(tracker, true);
  await flush();
  await h.owner.dispose();
  assert.ok(h.errors.some(value => /Native debugger did not attach/.test(value)));
  assert.equal(h.count('app.stop'), 1);
});

for (const command of ['attach', 'configurationDone']) scenario('主 tracker ' + command + '失败保留原诊断并回滚 Launch', async h => {
  const { tracker } = h.session(await h.resolve(config()));
  response(tracker, command, { success: false, message: '任务50 主引擎拒绝' });
  await flush();
  await h.owner.dispose();
  assert.ok(h.errors.some(value => value.includes('任务50 主引擎拒绝')));
  assert.equal(h.count('resume'), 0);
  assert.equal(h.count('app.stop'), 1);
  assert.equal(h.count('native.close'), 1);
});

scenario('provider 已取消不得访问设备', async h => {
  h.cancel();
  await assert.rejects(h.resolve(config()), /cancelled/i);
  assert.equal(h.count('devices'), 0);
  assert.equal(h.count('launch'), 0);
});

scenario('provider 等待设备枚举期间取消：迟到列表不得再启动应用', async h => {
  const gate = deferred();
  h.hooks.devices = () => gate.promise;
  const pending = h.resolve(config());
  const rejected = assert.rejects(pending, /cancelled/i);
  await flush();
  h.cancel();
  gate.resolve([{ serial, state: 'device' }]);
  await rejected;
  assert.equal(h.count('launch'), 0, '取消必须在枚举结束与创建 DebugRun 之间重新检查');
  assert.equal(h.count('native.prepare'), 0);
});

for (const kind of ['forward', 'server']) scenario('provider pending 取消后迟到 ' + kind + ' 必须回收一次并拒绝配置', async h => {
  const gate = deferred();
  const input = config(kind === 'forward' ? 'java' : 'native');
  if (kind === 'forward') h.hooks.forward = () => gate.promise;
  else h.hooks.native = () => gate.promise;
  const pending = h.resolve(input);
  const rejected = assert.rejects(pending, /cancelled/i);
  await flush();
  h.cancel();
  gate.resolve(kind === 'forward' ? h.lease('late.forward', { port: 47001 }) : h.native);
  await rejected;
  assert.equal(h.count(kind === 'forward' ? 'late.forward.close' : 'native.close'), 1);
  if (kind === 'server') {
    assert.equal(h.count('native.server.close'), 1);
    assert.equal(h.count('native.forward.close'), 1);
  }
  assert.equal(h.count('app.stop'), 1);
  assert.equal(h.count('clearDebugApp'), 1);
});

scenario('启动源取消发生在 Native server pending：迟到连接不能逃逸既有 close', async h => {
  const gate = deferred(), controller = new AbortController(), input = config();
  const unregister = h.startup.registerDebugStartup(input, controller.signal);
  h.hooks.native = () => gate.promise;
  const pending = h.resolve(input);
  const rejected = assert.rejects(pending, /Android debugging ended|用户取消|startup failed/);
  try {
    await flush();
    controller.abort(new Error('用户取消'));
    await flush();
    gate.resolve(h.native);
    await rejected;
    assert.equal(h.count('native.close'), 1, '取消时 close 已开始，也必须等待迟到 NativeConnection');
    assert.equal(h.count('native.server.close'), 1);
    assert.equal(h.count('native.forward.close'), 1);
  } finally { gate.resolve(h.native); unregister(); }
});

scenario('provider Attach clients pending 取消不得调用 Native 准备或强停外部应用', async h => {
  const gate = deferred();
  h.hooks.clients = () => gate.promise;
  const pending = h.resolve(config('native', 'attach'));
  const rejected = assert.rejects(pending, /cancelled/i);
  await flush();
  h.cancel();
  gate.resolve([{ pid, packageName }]);
  await rejected;
  assert.equal(h.count('native.prepare'), 0);
  assert.equal(h.count('launch'), 0);
  assert.equal(h.count('app.stop'), 0);
});

for (const endsFirst of ['root', 'child']) scenario('正常 Dual ' + endsFirst + ' termination 只结束另一会话并清理所有者', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  ready(child.tracker);
  await flush();
  h.end(endsFirst === 'root' ? parent.session : child.session);
  await flush();
  await h.owner.dispose();
  const stopped = h.entries('session.stop').map(value => value.args[0].id);
  assert.deepEqual(stopped, [endsFirst === 'root' ? child.session.id : parent.session.id]);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('java.forward.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

/** 功能：复现真实适配器先退出且宿主未发 termination；输入 Dual 任一侧 onExit；输出整组清理且迟到通知幂等；验证：本文件定向运行。 */
for (const side of ['root', 'child']) scenario('Dual ' + side + ' adapter exit 在无宿主 termination 时结束整组', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  ready(child.tracker);
  await flush();
  const exited = side === 'root' ? parent : child;
  const peer = side === 'root' ? child : parent;
  exited.tracker.onExit(0);
  await flush();
  assert.deepEqual(h.entries('session.stop').map(value => value.args[0].id), [peer.session.id]);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('java.forward.close'), 1);
  h.end(exited.session);
  exited.tracker.onExit(0);
  await h.owner.dispose();
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

/** 功能：清理期间另一适配器仅报告退出也须结束等待；输入无宿主 termination 的退出；输出资源不悬挂；验证：本文件。 */
scenario('Dual 清理等待以真实 adapter exit 结算且不依赖宿主 termination', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  ready(child.tracker);
  await flush();
  h.state.autoTerminate = false;
  parent.tracker.onExit(0);
  await flush();
  assert.equal(h.count('session.stop'), 1);
  child.tracker.onExit(0);
  await h.owner.dispose();
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('java.forward.close'), 1);
});

for (const action of [
  { command: 'disconnect', args: { terminateDebuggee: false }, destroy: false },
  { command: 'disconnect', args: { terminateDebuggee: true }, destroy: true },
  { command: 'terminate', args: {}, destroy: true },
]) scenario('就绪会话 ' + action.command + '/' + action.destroy + '：destroy 与 detach 分离', async h => {
  const value = h.session(await h.resolve(config()));
  ready(value.tracker);
  await flush();
  value.tracker.onWillReceiveMessage({ type: 'request', command: action.command, arguments: action.args });
  h.end(value.session);
  await flush();
  await h.owner.dispose();
  assert.equal(h.count('app.stop'), Number(action.destroy));
  assert.equal(h.count('clearDebugApp'), 1);
  assert.equal(h.count('session.stop'), 0);
  assert.equal(h.count('resume.close'), 1);
});

scenario('真实会话 stop 必须等待匹配 termination；重复 dispose 不重复 stop 或提前关闭资源', async h => {
  const value = h.session(await h.resolve(config()));
  ready(value.tracker);
  await flush();
  h.state.autoTerminate = false;
  const first = h.owner.dispose(), second = h.owner.dispose();
  const a = observe(first), b = observe(second);
  await flush();
  assert.equal(h.count('session.stop'), 1);
  assert.equal(a.settled, false);
  assert.equal(b.settled, false);
  assert.equal(h.count('native.close'), 0);
  assert.equal(h.count('resume.close'), 0);
  h.end({ id: 'unrelated-termination' });
  await flush();
  assert.equal(a.settled, false);
  h.end(value.session);
  await Promise.all([first, second]);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('resume.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

scenario('Dual 两个真实会话都 termination 后才能完成 dispose，stop 返回不能提前释放', async h => {
  const parent = h.session(await h.resolve(config('dual')));
  ready(parent.tracker, true);
  await flush();
  const child = h.session(h.entries('session.start')[0].args[1], parent.session);
  ready(child.tracker);
  await flush();
  h.state.autoTerminate = false;
  const closing = h.owner.dispose(), status = observe(closing);
  await flush();
  assert.equal(status.settled, false);
  assert.deepEqual(h.entries('session.stop').map(value => value.args[0]), [child.session, parent.session], '根子 stop 必须并行发出，不能等子 termination 后才停止根');
  assert.equal(h.count('native.close'), 0);
  assert.equal(h.count('java.forward.close'), 0);
  assert.ok(h.entries('session.stop').some(value => value.args[0] === child.session));
  h.end(child.session);
  await flush();
  assert.equal(status.settled, false);
  assert.ok(h.entries('session.stop').some(value => value.args[0] === parent.session));
  assert.equal(h.count('native.close'), 0);
  h.end(parent.session);
  await closing;
  assert.equal(h.count('session.stop'), 2);
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('java.forward.close'), 1);
});

scenario('外部 JVM 端口和 preLaunchTask 不归运行所有，不创建或删除 forward', async h => {
  const engine = await h.resolve(config('java', 'attach', { java: { port: 5005, hostName: 'localhost', preLaunchTask: 'external-jdwp' } }));
  assert.equal(engine.port, 5005);
  assert.equal(engine.hostName, 'localhost');
  assert.equal(engine.preLaunchTask, 'external-jdwp');
  ready(h.session(engine).tracker);
  await flush();
  await h.owner.dispose();
  assert.equal(h.count('forward'), 0);
  assert.equal(h.count('java.forward.close'), 0);
  assert.equal(h.count('app.stop'), 0);
});

scenario('仅配置 JVM port 而无外部任务仍由本次运行分配并拥有动态 forward', async h => {
  const engine = await h.resolve(config('java', 'attach', { java: { port: 5005 } }));
  assert.notEqual(engine.port, 5005);
  assert.equal(h.count('forward'), 1);
  await h.owner.dispose();
  assert.equal(h.count('java.forward.close'), 1);
});

/** 功能：证明 Native 最终配置只由只读 tracker 绑定；输入已准备的 LLDB 根配置；输出真实就绪及唯一资源回收；验证：本场景，不调用不存在的 LLDB provider。 */
scenario('Native 最终 LLDB 配置只绑定 tracker，不重复准备设备资源', async h => {
  const engine = await h.resolve(config('native', 'attach'));
  assert.equal(h.providers.has(engine.type), false);
  const parent = h.session(engine);
  assert.ok(parent.tracker);
  ready(parent.tracker);
  await flush();
  assert.equal(h.count('devices'), 1);
  assert.equal(h.count('clients'), 1);
  assert.equal(h.count('native.prepare'), 1);
  assert.equal(h.count('session.start'), 0);
  assert.ok(h.entries('output').some(value => value.args[1].includes('[Native] ========== 附加成功')));
  await h.owner.dispose();
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('native.server.close'), 1);
  assert.equal(h.count('native.forward.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

for (const kind of ['java', 'external-java']) scenario('JVM 最终 provider 重入 ' + kind + ' 必须原样返回且不重复 prepare', async h => {
  const input = config('java', 'attach', kind === 'external-java' ? { java: { port: 5005, preLaunchTask: 'external-jdwp' } } : {});
  const engine = await h.resolve(input), counts = h.calls.length;
  assert.equal(await h.resolve(engine), engine);
  assert.equal(h.calls.length, counts, 'JVM 最终 provider 重入不得重新枚举设备或分配资源');
});

/** 功能：确认外部 LLDB 不被接管；输入普通 LLDB 配置；输出无 provider、无所属 tracker 且配置不变；验证：本场景的注册、输入和资源断言。 */
scenario('外部 LLDB 无配置 provider 且只读 tracker 不接管无关会话', async h => {
  const input = { type: 'lldb', name: '普通 LLDB', request: 'attach', pid: 10 };
  const before = structuredClone(input), counts = h.calls.length;
  assert.equal(h.providers.has('lldb'), false);
  assert.ok(h.trackers.has('lldb'));
  assert.equal(h.session(input).tracker, undefined);
  assert.deepEqual(input, before);
  assert.equal(h.calls.length, counts);
  assert.equal(h.count('devices'), 0);
  assert.equal(h.count('native.prepare'), 0);
  assert.equal(h.count('session.stop'), 0);
});

scenario('同身份原始配置再次启动必须拒绝，不能重复管理应用', async h => {
  const input = config();
  await h.resolve(input);
  await assert.rejects(h.resolve(input), /already running/);
  assert.equal(h.count('launch'), 1);
  assert.equal(h.count('native.prepare'), 1);
});

/** 功能：解析现役字段及相对源码路径；输入 mode、packageName、串号字符串 target 和数字字符串 PID；输出原配置不变的 JVM 目标；验证：本场景的身份、路径和启动次数断言。 */
/** 功能：保留 Android 工具链所属根，避免独立源码根改变 JVM 的项目 JDK；输入分离的 Android/源码根；输出两根分别传给引擎；验证：本场景。 */
scenario('JVM 源码根与 Android 本机 JDK 配置根分别保留', async h => {
  const androidRoot = path.join(root, 'android-project');
  const sourceRoot = path.join(root, 'separate-sources');
  const engine = await h.resolve(config('java', 'attach', { androidProjectRoot: androidRoot, projectRoot: sourceRoot }));
  assert.equal(engine.androidProjectRoot, androidRoot);
  assert.equal(engine.projectRoot, sourceRoot);
  assert.equal(h.entries('device.new')[0].args[1], androidRoot);
  assert.equal(h.count('native.prepare'), 0);
});

scenario('配置 canonical mode、package、target 字符串与相对路径通过真实解析，原始配置不变', async h => {
  const input = config('java', 'attach', {
    serial: 'auto', target: serial, mode: 'java',
    packageName, pid: undefined, processId: String(pid),
    projectRoot: 'app', sourcePaths: ['src/main/java'], java: { sourcePaths: ['app/src/main/kotlin'] },
  });
  const before = structuredClone(input), engine = await h.resolve(input);
  assert.deepEqual(input, before);
  assert.equal(engine.type, 'android-jvm');
  assert.equal(engine.pid, pid);
  assert.equal(engine.processId, pid);
  assert.equal(engine.serial, serial);
  assert.equal(engine.packageName, packageName);
  assert.equal(engine.android, true);
  assert.equal(engine.projectRoot, path.resolve(root, 'app'));
  assert.deepEqual(engine.sourcePaths, [path.resolve(root, 'app', 'app/src/main/kotlin')]);
  assert.equal(h.entries('device.new')[0].args[1], path.resolve(root, 'app'));
  assert.equal(h.count('launch'), 0);
});

/** 功能：覆盖两个现役根入口；输入 canonical Native 配置及 android:true 的 JVM 配置；输出同一目标和资源所有权；验证：本场景。 */
scenario('android-debug Native 和 android-jvm 直接入口使用同一真实业务', async h => {
  const native = await h.resolve(config('native', 'attach', { name: 'native' }));
  const java = await h.resolve(config('java', 'attach', { type: 'android-jvm', android: true, mode: undefined, name: 'jvm', port: 5005, preLaunchTask: 'external' }));
  assert.equal(native.type, 'lldb');
  assert.equal(java.type, 'android-jvm');
  assert.equal(java.android, true);
  assert.equal(java.port, 5005);
  for (const engine of [native, java]) {
    assert.equal(engine.pid, pid);
    assert.equal(engine.serial, serial);
    assert.equal(engine.packageName, packageName);
  }
  assert.equal(h.count('native.prepare'), 1);
  assert.equal(h.count('forward'), 0);
  assert.equal(h.count('launch'), 0);
  await h.owner.dispose();
  assert.equal(h.count('native.close'), 1);
  assert.equal(h.count('app.stop'), 0);
});

scenario('target=last-selected 复用上次在线设备而不是再次弹选', async h => {
  await h.resolve(config('java', 'attach', { serial: undefined, target: 'select', name: 'first' }));
  // 先释放首次附加；本用例验证的是设备复用，不是同 PID 并发附加。
  await h.owner.dispose();
  await h.resolve(config('java', 'attach', { serial: undefined, target: 'last-selected', name: 'second' }));
  assert.equal(h.count('pick'), 1);
  assert.deepEqual(h.entries('device.new').map(value => value.args[0]), [serial, serial]);
});

scenario('无 PID 的 Attach 从真实 clients 选定目标而不启动应用', async h => {
  const engine = await h.resolve(config('java', 'attach', { pid: 'auto' }));
  assert.equal(engine.pid, pid);
  assert.equal(h.count('clients'), 2, 'provider 选定目标后 prepare 必须重新确认目标仍存在');
  assert.equal(h.count('launch'), 0);
});

scenario('用户取消设备选择返回 undefined，不创建运行', async h => {
  h.hooks.pick = async () => undefined;
  assert.equal(await h.resolve(config('java', 'attach', { serial: undefined, target: 'select' })), undefined);
  assert.equal(h.count('launch'), 0);
  assert.equal(h.count('forward'), 0);
  assert.equal(h.count('device.new'), 0);
});

const invalid = [
  ['非法模式', { mode: 'mixed' }, /Unsupported Android debug mode/],
  ['JVM 根缺少 Android 标记', { type: 'android-jvm' }, /android-jvm requires android: true/],
  ['target 对象不是串号字符串', { serial: undefined, target: { udid: serial } }, /target must be a serial string/],
  ['target 数字不是串号字符串', { serial: undefined, target: 123 }, /target must be a serial string/],
  ['包名注入', { packageName: 'bad;stop' }, /valid Android packageName/],
  ['离线设备', { serial: 'offline-device' }, /not online/],
  ['非法 sourcePaths', { sourcePaths: 'bad' }, /sourcePaths must be a string array/],
  ['sourcePaths 非字符串元素', { sourcePaths: [false] }, /sourcePaths must be a string array/],
  ['嵌套 sourcePaths 非法', { java: { sourcePaths: [1] } }, /sourcePaths must be a string array/],
  ...[-1, 65536, 1.5, '5005', NaN, Infinity].map(port => ['非法 JVM 端口 ' + port, { mode: 'java', java: { port } }, /Invalid JVM debug port/]),
];
for (const [label, extra, expected] of invalid) scenario('非法配置：' + label, async h => {
  await assert.rejects(h.resolve(config('native', 'attach', extra)), expected);
  assert.equal(h.count('launch'), 0);
  assert.equal(h.count('native.prepare'), 0);
  assert.equal(h.count('forward'), 0);
});

scenario('不可信工作区拒绝 provider 和公开启动，不读取设备', async h => {
  h.vscode.workspace.isTrusted = false;
  await assert.rejects(h.resolve(config()), /not trusted/);
  await assert.rejects(h.api.startAndroidDebugging(h.folder, config(), { serial }), /not trusted/);
  assert.equal(h.count('devices'), 0);
  assert.equal(h.count('session.start'), 0);
});

scenario('无工作区的相对路径和非文件 APK 被真实路径/文件边界拒绝', async h => {
  await assert.rejects(h.resolve(config('native', 'attach', { projectRoot: 'relative' }), h.token, null), /Relative path requires/);
  await assert.rejects(h.resolve(config('native', 'attach', { apkPath: root })), /APK is not a file/);
  assert.equal(h.count('launch'), 0);
});

scenario('Attach 目标消失或同 PID 包名不符必须拒绝，不强停外部应用', async h => {
  h.hooks.clients = async () => [{ pid, packageName: 'another.package' }];
  await assert.rejects(h.resolve(config('native', 'attach')), error =>
    error instanceof h.api.AndroidAttachTargetUnavailable && /target process is not running/.test(error.message));
  assert.equal(h.count('native.prepare'), 0);
  assert.equal(h.count('app.stop'), 0);
});

scenario('真实 createAndroidDebugConfiguration 拒绝非法 PID 和冲突 alias', async h => {
  for (const target of [{ serial, pid: 0 }, { serial, pid: 1.5 }, { serial, pid: NaN }, { serial, pid: -1 }, { serial, pid: 1, processId: 2 }]) {
    assert.throws(() => h.api.createAndroidDebugConfiguration(config(), target), /Invalid Android process id/);
  }
  assert.throws(() => h.api.createAndroidDebugConfiguration(config(), { serial: 'bad serial' }), /Invalid Android device serial/);
  assert.throws(() => h.api.createAndroidDebugConfiguration(config('native', 'invalid'), { serial }), /Invalid Android debug configuration/);
  const original = config('native', 'launch', { packageName: 'auto' });
  const mapped = h.api.createAndroidDebugConfiguration(original, { serial, processId: pid, packageName });
  assert.equal(mapped.request, 'attach');
  assert.equal(mapped.pid, pid);
  assert.equal(mapped.processId, pid);
  assert.equal(mapped.packageName, packageName);
  assert.equal(original.request, 'launch');
  assert.equal(original.packageName, 'auto');
});

scenario('清理失败聚合全部原因，同时继续回收后续资源并只执行一次', async h => {
  const { tracker } = h.session(await h.resolve(config()));
  ready(tracker);
  await flush();
  h.native.close = async () => { h.calls.push({ name: 'native.close', args: [] }); throw new AggregateError([new Error('server-close-error'), new Error('forward-close-error')], 'native cleanup'); };
  h.hooks.clearDebugApp = async () => { throw new Error('clear-debug-error'); };
  await assert.rejects(h.owner.dispose(), error => {
    assert.ok(error instanceof AggregateError);
    const text = JSON.stringify(error, (_key, value) => value instanceof Error ? { message: value.message, errors: value.errors } : value);
    assert.match(text, /server-close-error/);
    assert.match(text, /forward-close-error/);
    assert.match(text, /clear-debug-error/);
    return true;
  });
  assert.equal(h.count('resume.close'), 1);
  assert.equal(h.count('clearDebugApp'), 1);
  await h.owner.dispose();
  assert.equal(h.count('native.close'), 1);
});

for (const mode of ['native', 'java', 'dual']) scenario('公开 startAndroidDebugging ' + mode + '：宿主 start=true 不等于引擎连接完成', async h => {
  let parent, child;
  h.hooks.start = async (_folder, input, options) => {
    if (options?.parentSession) { child = h.session(input, options.parentSession); return true; }
    parent = h.session(await h.resolve(input));
    return true;
  };
  const pending = h.api.startAndroidDebugging(h.folder, config(mode), { serial, packageName });
  const status = observe(pending);
  await flush();
  const premature = status.settled;
  const viewPremature = h.count('command');
  ready(parent.tracker, mode === 'dual');
  await flush();
  if (mode === 'dual') ready(child.tracker);
  assert.equal((await pending).id, parent.session.id);
  assert.equal(premature, false, '公开启动 Promise 必须等实际 tracker 就绪，不能仅有宿主 start 事件');
  assert.equal(viewPremature, 0, '调试视图成功交付不得早于引擎连接完成');
});

scenario('公开 start=true 却没有实际会话 start 事件必须拒绝', async h => {
  await assert.rejects(h.api.startAndroidDebugging(h.folder, config(), { serial }), /did not report a live start/);
});

scenario('公开启动取消后的迟到真实会话必须 stop，并等 termination 才结束 startup cleanup', async h => {
  const gate = deferred(), controller = new AbortController();
  let cleanup, late;
  h.state.autoTerminate = false;
  h.hooks.start = async (_folder, input) => {
    await gate.promise;
    // 只模拟宿主迟到交付会话；取消登记、归属判断、stop 和退出等待均执行真实 index.ts。
    late = h.session({ ...input, type: 'lldb', request: 'attach' });
    return true;
  };
  const pending = h.api.startAndroidDebugging(h.folder, config('native', 'attach'), {
    serial, pid, packageName, signal: controller.signal, onStartupCleanup: value => { cleanup = value; },
  });
  const rejected = assert.rejects(pending, /用户取消/);
  await flush();
  controller.abort(new Error('用户取消'));
  await rejected;
  const status = observe(cleanup);
  gate.resolve();
  await flush();
  assert.ok(late?.session);
  assert.equal(h.count('session.stop'), 1);
  assert.equal(status.settled, false);
  h.end(late.session);
  await cleanup;
  assert.equal(h.count('command'), 0);
  assert.equal(h.count('app.stop'), 0);
});
