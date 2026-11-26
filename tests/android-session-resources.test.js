/**
 * 功能点：直接调试会话的资源归属与清理。
 * 受影响对象：registerAndroidDebugging返回owner、真实tracker及DebugDevice资源边界。
 * 复现路径：内存设备准备真实provider配置，以宿主termination或owner关闭结束。
 * 测试范围：独立转发、重复关闭、精确宿主停止、用户断开去重、根子并行关闭、迟到资源、真实退出屏障及清理错误与应用策略。
 * 执行入口：node --test tests/android-session-resources.test.js。
 * 预期结果：只关闭本次资源，等待指定会话termination，错误不被吞掉。
 * 判据：端口关闭次数、应用操作及Promise结算顺序精确一致。
 */
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const { fixture, turn, bounded } = require('./fixture/android-public.cjs');

/** 功能：限定资源关闭场景等待；输入名称及步骤；输出原结果或明确超时，不代发退出事件。 */
function test(name, body) { return nodeTest(name, { timeout: 5000 }, t => bounded(Promise.resolve().then(() => body(t)), name, 4000)); }

// 功能：资源独立归属；输入两个运行；输出各自关闭一次且不停止Attach目标。
test('独立运行各持有一次转发且重复dispose不重复释放', async () => {
  const f = fixture();
  f.rows.push({ pid: 43, packageName: 'com.example.app' });
  await f.resolve({ name: '甲' }); await f.resolve({ name: '乙', pid: 43 });
  await f.owner.dispose(); await f.owner.dispose();
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 2);
  assert.equal(f.calls.some(row => ['stop', 'clear'].includes(row[0])), false);
  await f.close(); assert.equal(f.ended.listeners.size, 0);
});

// 功能：关闭等待宿主实际termination；输入延后终止；输出资源不提前回收。
test('stopDebugging返回不等于宿主termination', async () => {
  const f = fixture({ stop: async () => undefined });
  const config = await f.resolve(), { session } = f.track(config);
  let settled = false; const closing = f.owner.dispose().then(() => { settled = true; });
  await turn(); assert.equal(settled, false); assert.equal(f.stops[0], session);
  assert.equal(f.calls.some(row => row[0] === 'forward-close'), false);
  f.ended.fire({ id: 'foreign' }); await turn(); assert.equal(settled, false);
  f.ended.fire(session); await closing;
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
  await f.close();
});

// 功能：清理错误保留身份；输入转发关闭错误；输出聚合错误并继续清除Launch状态。
test('资源关闭失败聚合原错误且仍清理应用', async () => {
  const failure = new Error('端口关闭失败'), f = fixture({ closeError: failure });
  await f.resolve({ request: 'launch' });
  await assert.rejects(f.owner.dispose(), error => error.errors[0].errors.includes(failure));
  assert.equal(f.calls.filter(row => row[0] === 'clear').length, 1);
  assert.equal(f.calls.filter(row => row[0] === 'stop').length, 1);
  await f.close();
});

// 功能：Dual子会话退出归属于本次运行；输入真实子tracker及termination；输出只停止自有根并释放两项资源。
test('Dual子会话退出只清理所属运行不接管foreign会话', async () => {
  const f = fixture(), config = await f.resolve({ mode: 'dual' }), { session, tracker } = f.track(config);
  tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
  tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true });
  tracker.onDidSendMessage({ type: 'event', event: 'continued' }); await turn();
  assert.equal(f.starts.length, 1);
  const child = f.track(f.starts[0].config, 'owned-child', session); assert.ok(child.tracker);
  assert.equal(session.type, 'android-jvm'); assert.equal(child.session.type, 'lldb');
  assert.equal(child.session.name, session.name + ' · Native');
  f.ended.fire({ id: 'foreign' }); await turn(); assert.equal(f.stops.length, 0);
  f.ended.fire(child.session); await f.owner.dispose();
  assert.deepEqual(f.stops, [session]);
  assert.equal(f.calls.filter(row => row[0] === 'native-close').length, 1);
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
  await f.close();
});

// 功能：用户根或子已发送的断开不能重复发送；输入 disconnect 和未退出会话；输出只停止另一侧且等待请求方真实退出。
for (const side of ['root', 'child']) for (const exit of ['termination', 'adapter-exit']) test('Dual ' + side + ' 用户 disconnect 去重并等待 ' + exit, async t => {
  const f = fixture({ stop: async () => undefined }); t.after(f.close);
  const config = await f.resolve({ mode: 'dual' }), parent = f.track(config);
  parent.tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
  parent.tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true }); await turn();
  const child = f.track(f.starts[0].config, 'native-child', parent.session);
  child.tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
  child.tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true }); await turn();
  const requested = side === 'root' ? parent : child, peer = side === 'root' ? child : parent;
  requested.tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect', arguments: { terminateDebuggee: false } });
  requested.tracker.onWillReceiveMessage({ type: 'request', command: 'disconnect', arguments: { terminateDebuggee: false } });
  let settled = false; const closing = f.owner.dispose().then(() => { settled = true; });
  await turn(); assert.deepEqual(f.stops, [peer.session]);
  peer.tracker.onExit(0); await turn(); assert.equal(settled, false);
  assert.equal(f.calls.some(row => ['forward-close', 'native-close'].includes(row[0])), false);
  f.ended.fire({ id: 'foreign' }); await turn(); assert.equal(settled, false);
  if (exit === 'termination') f.ended.fire(requested.session); else requested.tracker.onExit(0);
  await closing;
  assert.deepEqual(f.stops, [peer.session]);
  for (const kind of ['forward-close', 'native-close']) assert.equal(f.calls.filter(row => row[0] === kind).length, 1);
});

// 功能：并行发送精确根子停止；输入延迟 termination；输出两者退出前不释放共享资源，重复关闭不多发停止。
test('Dual 根子并行 stopDebugging 并等待各自真实退出', async t => {
  const f = fixture({ stop: async () => undefined }); t.after(f.close);
  const config = await f.resolve({ mode: 'dual' }), parent = f.track(config);
  parent.tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
  parent.tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true }); await turn();
  const child = f.track(f.starts[0].config, 'native-child', parent.session);
  child.tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
  child.tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true }); await turn();
  let settled = false; const closing = f.owner.dispose().then(() => { settled = true; });
  const repeated = f.owner.dispose(); await turn();
  assert.deepEqual(f.stops, [child.session, parent.session]);
  assert.equal(settled, false);
  f.ended.fire(child.session); await turn(); assert.equal(settled, false);
  assert.equal(f.calls.some(row => ['forward-close', 'native-close'].includes(row[0])), false);
  parent.tracker.onExit(0); await Promise.all([closing, repeated]);
  assert.deepEqual(f.stops, [child.session, parent.session]);
  for (const kind of ['forward-close', 'native-close']) assert.equal(f.calls.filter(row => row[0] === kind).length, 1);
});

// 功能：关闭时 Native 准备尚在途仍须等待并归还所得连接；输入准备门闩；输出 JVM 退出后资源仍保留直到准备结算。
test('Dual 关闭等待迟到 Native 准备资源且不启动子会话', async t => {
  const gate = Promise.withResolvers(); let nativeClosed = 0;
  const connection = { config: { type: 'lldb', request: 'attach', pid: 42, androidLldbServerSocket: 'late' }, close: async () => { nativeClosed++; } };
  const f = fixture({ native: () => gate.promise }); t.after(f.close);
  try {
    const config = await f.resolve({ mode: 'dual' }); const parent = f.track(config);
    let settled = false; const closing = f.owner.dispose().then(() => { settled = true; });
    await turn(); assert.deepEqual(f.stops, [parent.session]); assert.equal(settled, false);
    assert.equal(f.calls.some(row => row[0] === 'forward-close'), false);
    gate.resolve(connection); await closing;
    assert.equal(nativeClosed, 1); assert.equal(f.starts.length, 0);
    assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
  } finally { gate.resolve(connection); }
});

// 功能：宿主启动已经在途时关闭仍须等待迟到子会话真实退出；输入 start 门闩；输出迟到子被精确停止后才释放资源。
test('Dual 关闭等待宿主迟到 Native 子会话及 adapter exit', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const f = fixture({ stop: async () => undefined, start: async () => { entered.resolve(); return gate.promise; } }); t.after(f.close);
  try {
    const parent = f.track(await f.resolve({ mode: 'dual' }));
    parent.tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true });
    parent.tracker.onDidSendMessage({ type: 'response', command: 'configurationDone', success: true });
    await bounded(entered.promise, 'Native start 已进入');
    let settled = false; const closing = f.owner.dispose().then(() => { settled = true; });
    await turn(); assert.deepEqual(f.stops, [parent.session]);
    parent.tracker.onExit(0); await turn(); assert.equal(settled, false);
    const child = f.track(f.starts[0].config, 'late-native', parent.session);
    gate.resolve(true); await turn();
    assert.deepEqual(f.stops, [parent.session, child.session]); assert.equal(settled, false);
    assert.equal(f.calls.some(row => ['forward-close', 'native-close'].includes(row[0])), false);
    child.tracker.onExit(0); await closing;
    for (const kind of ['forward-close', 'native-close']) assert.equal(f.calls.filter(row => row[0] === kind).length, 1);
  } finally { gate.resolve(true); }
});

// 功能：断开与销毁策略由真实tracker观察；输入公开disconnect/terminate；输出仅显式销毁才停止Attach。
for (const [command, args, stops] of [['disconnect', { terminateDebuggee: false }, 0], ['disconnect', { terminateDebuggee: true }, 1], ['terminate', {}, 1]]) test('Attach清理策略：' + command + JSON.stringify(args), async () => {
  const f = fixture(), config = await f.resolve(), { session, tracker } = f.track(config);
  tracker.onWillReceiveMessage({ type: 'request', command, arguments: args });
  f.ended.fire(session); await f.owner.dispose();
  assert.equal(f.calls.filter(row => row[0] === 'stop').length, stops);
  assert.equal(f.calls.some(row => row[0] === 'clear'), false);
  assert.equal(f.calls.filter(row => row[0] === 'forward-close').length, 1);
  await f.close();
});
