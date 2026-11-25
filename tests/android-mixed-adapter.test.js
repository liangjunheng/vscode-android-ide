/**
 * 功能点：Dual 的 JVM 根会话与直接 Native 子会话交接。
 * 受影响对象：registerAndroidDebugging、JVM/LLDB 只读 tracker、NativeConnection、宿主父子会话。
 * 复现路径：真实 provider 并行准备 Native 并返回 JVM；以门闩控制外部准备并发送 attach/configurationDone 观测。
 * 测试范围：双响应乱序、并行准备、准备失败延后整组失败、无库警告、暂停、stopOnEntry、子配置重入及启动失败。
 * 执行入口：node --test tests/android-mixed-adapter.test.js；所有等待有有限上限，不连接设备。
 * 预期结果：仅 JVM 附加和配置完成后交接一个精确所属 Native；暂停不失败且不自动 continue。
 * 判据：宿主精确对象、配置、错误原文、警告时机及资源清理全部符合断言；不伪造真实引擎响应。
 */
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const { fixture, turn, bounded } = require('./fixture/android-public.cjs');

/** 功能：为每个隔离场景限定执行时间；输入名称与步骤；输出原测试结果或超时失败。 */
function test(name, body) { return nodeTest(name, { timeout: 5000 }, t => bounded(Promise.resolve().then(() => body(t)), name, 4000)); }

/** 功能：生成单元测试宿主观测；输入命令；输出真实 tracker 接受的响应结构，不替代 JAR/设备响应。 */
function response(command) { return { type: 'response', command, success: true }; }

/** 功能：推进真实根 tracker；输入 tracker；输出 attach 与配置完成观测，不发送 continued。 */
function ready(tracker) { tracker.onDidSendMessage(response('attach')); tracker.onDidSendMessage(response('configurationDone')); }

// 功能：双响应乱序都必须满足屏障；输入 JVM 根和源码配置；输出唯一 Native 子及精确父对象。
for (const order of [['attach', 'configurationDone'], ['configurationDone', 'attach']]) test('Dual JVM→Native 交接顺序：' + order.join('/'), async t => {
  const f = fixture(); t.after(f.close);
  const config = await f.resolve({ mode: 'dual', java: { sourcePaths: ['src/main/java'] } });
  assert.equal(config.type, 'android-jvm'); assert.equal(config.port, 4500);
  const { session, tracker } = f.track(config);
  for (const command of order) { tracker.onDidSendMessage(response(command)); await turn(); assert.equal(f.starts.length, command === order.at(-1) ? 1 : 0); }
  const child = f.starts[0];
  assert.equal(child.settings.parentSession, session); assert.equal(child.config.type, 'lldb');
  assert.equal(child.config.pid, 42); assert.equal(child.config.serial, 'phone');
  assert.equal(child.config.name, config.name + ' · Native');
  assert.equal(child.config.androidLldbServerSocket, 'fixture-socket');
  const before = f.calls.length;
  assert.equal(await f.providers.get('lldb').resolveDebugConfigurationWithSubstitutedVariables(f.folder, child.config), child.config);
  assert.equal(f.calls.length, before);
  tracker.onDidSendMessage(response('attach')); await turn(); assert.equal(f.starts.length, 1);
});

// 功能：无 configurationDone 能力仍需实际 attach；输入 initialize 明确能力；输出一次 Native 交接而非虚构配置响应。
test('Dual JVM 明确无 configurationDone 能力时等待 attach 再交接', async t => {
  const f = fixture(); t.after(f.close);
  const { tracker } = f.track(await f.resolve({ mode: 'dual' }));
  tracker.onDidSendMessage({ type: 'response', command: 'initialize', success: true, body: { supportsConfigurationDoneRequest: false } });
  await turn(); assert.equal(f.starts.length, 0);
  tracker.onDidSendMessage(response('attach')); await turn(); assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0].config.type, 'lldb');
});

// 功能：根任务不得在 Native 子重复执行；输入相同顶层和嵌套任务；输出 JVM 保留任务且子配置去除重复任务。
test('Dual Native 子会话不重复根 preLaunchTask 和 postDebugTask', async t => {
  const f = fixture(); t.after(f.close);
  const config = await f.resolve({ mode: 'dual', preLaunchTask: '准备', postDebugTask: '清理',
    java: { preLaunchTask: '准备' }, native: { preLaunchTask: '准备', postDebugTask: '清理' } });
  assert.equal(config.preLaunchTask, '准备'); assert.equal(config.postDebugTask, '清理');
  const { tracker } = f.track(config); ready(tracker); await turn();
  assert.equal(f.starts[0].config.preLaunchTask, undefined); assert.equal(f.starts[0].config.postDebugTask, undefined);
});

// 功能：Native 准备不得阻塞 JVM 配置；输入未完成准备门闩；输出根配置先交付且交接等待真实准备结果。
test('Dual 并行 Native 准备不阻塞 JVM，交接仍等待连接', async t => {
  const gate = Promise.withResolvers();
  const connection = { config: { type: 'lldb', request: 'attach', pid: 42, androidLldbServerSocket: 'late-socket' }, close: async () => f.calls.push(['late-native-close']) };
  const f = fixture({ native: () => gate.promise }); t.after(f.close);
  try {
    const config = await bounded(f.resolve({ mode: 'dual' }), 'Native pending 时交付 JVM');
    assert.equal(config.type, 'android-jvm');
    const { tracker } = f.track(config);
    ready(tracker); await turn(); assert.equal(f.starts.length, 0);
    gate.resolve(connection); await turn();
    assert.equal(f.starts.length, 1); assert.equal(f.starts[0].config.androidLldbServerSocket, 'late-socket');
  } finally { gate.resolve(connection); }
});

// 功能：准备拒绝立即诊断但不能提前断开 JVM attach；输入原错误和未完成根响应；输出交接时失败整组。
test('Native 准备失败立即输出原文，JVM 双响应后才失败并清理整组', async t => {
  const failure = new Error('原始 Native 部署拒绝'), gate = Promise.withResolvers();
  const f = fixture({ native: () => gate.promise }); t.after(f.close);
  const startupConfig = { type: 'android-debug', name: '测试调试', serial: 'phone' };
  const unregister = f.startup.registerDebugStartup(startupConfig, new AbortController().signal); t.after(unregister);
  const rejected = assert.rejects(f.startup.waitDebugConnection(startupConfig), error => error === failure);
  try {
    const config = await f.resolve({ mode: 'dual', request: 'launch' });
    const { session, tracker } = f.track(config);
    gate.reject(failure); await turn();
    assert.ok(f.calls.some(row => row[0] === 'log' && row[1].includes('准备失败') && row[1].includes(failure.message)));
    assert.deepEqual(f.errors, []); assert.equal(f.stops.length, 0);
    assert.equal(f.calls.some(row => row[0] === 'forward-close'), false);
    tracker.onDidSendMessage(response('configurationDone')); await turn();
    assert.equal(f.stops.length, 0, 'attach 仍在途时不得断开根会话');
    tracker.onDidSendMessage(response('attach')); await rejected; await turn();
    await f.owner.dispose();
    assert.deepEqual(f.stops, [session]); assert.equal(f.starts.length, 0);
    assert.ok(f.errors.some(value => value.includes(failure.message)));
    for (const kind of ['forward-close', 'clear', 'stop']) assert.equal(f.calls.filter(row => row[0] === kind).length, 1, kind);
  } finally { gate.reject(failure); }
});

// 功能：无库结果不是准备失败；输入 Dual undefined；输出仅在 JVM 实际完成后出现 warn 和黄色控制台说明。
test('Dual 无库在 JVM 完成时黄色说明并不启动 Native', async t => {
  const f = fixture({ native: async () => undefined }); t.after(f.close);
  const startupConfig = { type: 'android-debug', name: '测试调试', serial: 'phone' };
  const unregister = f.startup.registerDebugStartup(startupConfig, new AbortController().signal); t.after(unregister);
  let connected = false;
  const completion = f.startup.waitDebugConnection(startupConfig).then(() => { connected = true; });
  const config = await f.resolve({ mode: 'dual' }); const { tracker } = f.track(config);
  assert.equal(f.calls.some(row => ['warn', 'console'].includes(row[0])), false);
  tracker.onDidSendMessage(response('attach')); await turn();
  assert.equal(connected, false);
  assert.equal(f.calls.some(row => ['warn', 'console'].includes(row[0])), false);
  tracker.onDidSendMessage(response('configurationDone')); await bounded(completion, '无库 Dual 实际连接完成');
  assert.equal(connected, true);
  assert.equal(f.starts.length, 0); assert.deepEqual(f.errors, []);
  const warnings = f.calls.filter(row => row[0] === 'warn'), consoleLines = f.calls.filter(row => row[0] === 'console');
  assert.equal(warnings.length, 1); assert.match(warnings[0][1], /Attach 完成.*JVM 已连接.*Native 调试器未启动/);
  assert.equal(consoleLines.length, 1); assert.match(consoleLines[0][1], /^\u001b\[33m\[Native\].*\u001b\[0m$/);
  ready(tracker); await turn(); assert.equal(f.calls.filter(row => row[0] === 'warn').length, 1);
});

// 功能：根和子暂停都不改变正常交接；输入 stopped 及成功响应；输出无错误、无自动 continue 的完整 Dual。
test('Dual JVM 和 Native 暂停不失败也不自动继续', async t => {
  const f = fixture(); t.after(f.close);
  const config = await f.resolve({ mode: 'dual' }); const { session, tracker } = f.track(config);
  tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 1 } });
  ready(tracker); await turn();
  const child = f.track(f.starts[0].config, 'native-child', session);
  child.tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'entry', threadId: 2 } });
  ready(child.tracker); await turn();
  assert.deepEqual(f.errors, []); assert.equal(f.stops.length, 0);
  assert.equal(f.calls.some(row => ['command', 'resume'].includes(row[0])), false);
  assert.equal(f.calls.filter(row => row[0] === 'log' && row[1].includes('Dual 成功')).length, 1);
});

// 功能：允许 Native 主动停在入口；输入嵌套 stopOnEntry；输出选项原样交付真实子配置且不等待 continued。
test('Dual 允许 Native stopOnEntry 并交付精确子配置', async t => {
  const f = fixture(); t.after(f.close);
  const config = await f.resolve({ mode: 'dual', native: { stopOnEntry: true } }); const { tracker } = f.track(config);
  assert.equal(config.type, 'android-jvm'); ready(tracker); await turn();
  assert.equal(f.starts.length, 1); assert.equal(f.starts[0].config.stopOnEntry, true);
  assert.equal(f.calls.filter(row => row[0] === 'forward').length, 1); assert.deepEqual(f.errors, []);
});

// 功能：Native 宿主拒绝不变成 Dual 成功；输入 start=false；输出原错误与 Launch 资源回滚。
test('Dual Native 宿主启动拒绝关闭本次 Native 和转发', async t => {
  const f = fixture({ start: async () => false }); t.after(f.close);
  const config = await f.resolve({ mode: 'dual', request: 'launch' }), { tracker } = f.track(config);
  ready(tracker); await turn(); await f.owner.dispose();
  assert.equal(f.starts.length, 1); assert.ok(f.errors.some(value => /Native debugger did not attach/.test(value)));
  for (const kind of ['forward-close', 'native-close', 'clear', 'stop']) assert.equal(f.calls.filter(row => row[0] === kind).length, 1, kind);
});

// 功能：外来根或子不可取得 tracker；输入错误名称、串号、PID 和 socket；输出 undefined，不混用所属连接。
test('外来 JVM 和 LLDB 会话不获得本次运行 tracker', async t => {
  const f = fixture(); t.after(f.close); const config = await f.resolve({ mode: 'dual' });
  for (const changes of [{ name: '外来' }, { serial: 'other' }]) assert.equal(f.track({ ...config, ...changes }, 'foreign').tracker, undefined);
  const { tracker } = f.track(config); ready(tracker); await turn();
  const child = f.starts[0].config;
  for (const changes of [{ name: '外来' }, { serial: 'other' }, { pid: 43 }, { androidLldbServerSocket: 'other' }]) assert.equal(f.track({ ...child, ...changes }, 'foreign-child').tracker, undefined);
});
