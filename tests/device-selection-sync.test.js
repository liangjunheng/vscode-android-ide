/**
 * 功能点：Device Tools 的设备选择与 Logcat 的设备状态同步。
 * 受影响对象：extension.activate、RunningDeviceView 设备消息及 LogcatView 的宿主选择、轮询和流。
 * 复现路径：Node >=22，加载真实入口与两侧视图，模拟 Device Tools 选择、打开指定设备日志、设备查询和断开。
 * 测试范围：切换、清空、隐藏、掉线、发现异常、重复选择及 Device Tools 下拉展开。
 * 执行入口：node --test tests/device-selection-sync.test.js。
 * 预期结果：选择和资源释放保持同步，不启动真实设备或调试会话。
 * 判据：既有消息、选择状态和调用次数断言全部满足。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');

/** 功能点：双视图设备选择同步；受影响对象：真实activate、RunningDeviceView及LogcatView；复现路径：切换、清空和隐藏设备；测试范围：幂等、错误与视频边界；执行入口：npm test；预期结果：选择双向同步且不启动真实视频；判据：真实消息与调用次数断言全部通过。 */
async function fixture() {
  const f = { devices: [{ serial: 'phone', state: 'device' }, { serial: 'two', state: 'device' }], views: {}, handlers: {}, commands: [], errors: [], streams: [], mirrors: [], intervals: new Map() };
  const vscode = {
    Uri: { file: p => p, joinPath: (...p) => p.join('/') },
    debug: { registerDebugAdapterDescriptorFactory: () => ({ dispose() {} }) },
    workspace: { findFiles: async () => [], onDidCreateFiles: () => ({ dispose() {} }), onDidDeleteFiles: () => ({ dispose() {} }), onDidRenameFiles: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }), getConfiguration: () => ({ get: (key, fallback) => key === 'nativeMirror' ? false : fallback, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) },
    commands: { registerCommand: (id, fn) => { f.handlers[id] = fn; }, executeCommand: async (id, arg) => { if (id !== 'setContext') f.commands.push([id, arg]); return f.handlers[id]?.(arg); } },
    window: { registerWebviewViewProvider: (id, view) => { f.views[id] = view; }, showErrorMessage: e => f.errors.push(e) },
  };
  // 功能：为真实激活提供内存文件监听；输入配置 glob；输出三个可释放订阅，不访问磁盘；验证：本文件双视图选择全部用例。
  vscode.workspace.createFileSystemWatcher = pattern => {
    assert.equal(pattern, '**/.vscode/android-ide.local.json');
    return { onDidCreate: () => ({ dispose() {} }), onDidChange: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }), dispose() {} };
  };
  let timerId = 0;
  const sdk = { listDevices: async () => { f.discoveries = (f.discoveries || 0) + 1; if (f.failure) throw f.failure; return f.devices; }, resolveOnlineDevice: async device => { await f.resolveName?.(device); return { ...device, name: device.name ?? f.names?.get(device.serial) ?? device.model ?? device.serial }; }, skinForAvd: () => undefined, adbPath: () => 'adb', sdkRoot: () => '' };
  const spawn = (exe, args) => {
    const proc = new EventEmitter(); proc.stdout = new EventEmitter(); proc.stdout.setEncoding = () => {};
    proc.kill = () => { proc.killed = true; }; f.streams.push({ args, proc }); return proc;
  };
  // 转译当前源码，确保回归运行实际消息处理、选择幂等和扩展接线，而非测试副本。
  function load(name, deps) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/' + name + '.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
      module, exports: module.exports, process, Buffer, AbortController, setTimeout, clearTimeout,
      setInterval: (fn, ms) => { const id = ++timerId; f.intervals.set(id, { fn, ms }); return id; }, clearInterval: id => f.intervals.delete(id),
      require: id => id === './scrcpy/mirrorController' ? require('./mirror-controller-loader.cjs')(deps) : id === './runtimeContext' ? require('./runtime-context-loader.cjs')() : Object.hasOwn(deps, id) ? deps[id] : require(id),
    });
    return module.exports;
  }
  const running = load('runningDevices', { vscode, './sdk': sdk, './scrcpy/emulatorGrpc': {}, './scrcpy/scrcpy': {}, './scrcpy/skin': sdk });
  // tracker 是独立传输依赖；选择测试仍执行真实 LogcatView 的启动、停止和消息处理。
  const parserModule = load('logcatParser', {});
  const logcat = load('logcat', { vscode, './sdk': sdk, './logcatParser': parserModule, child_process: { spawn }, './deviceExplorerProcesses': { DeviceExplorerProcesses: class { watch() { return async () => {}; } } } });
  // 隔离独立 Profiler 和 ADB 连接；通过真实激活注册的监听器驱动设备选择。
  class DeviceTracker {
    subscribe(listener) { f.emitDevices = () => listener(f.devices); return { dispose() {} }; }
    start() { f.trackerStarts = (f.trackerStarts || 0) + 1; }
  }
  await load('extension', { 'node:path': path, './deviceTracker': { DeviceTracker }, './profiler/profiler': { registerProfiler() {} }, './androidSdkSetting': { async selectAndroidSdkRoot() {} }, './android-debugger/debugging': { registerAndroidDebugging: () => ({ async dispose() {} }) }, './android-debugger/jvm-debugger/adapter': { registerJvmDebugger() {} }, './deviceExplorer': { DeviceExplorerController: class { async setContext() {} async handle() {} async dispose() {} } }, vscode, './runningDevices': running, './logcat': logcat, './android-compiler/androidBuild': { AndroidBuildController: class {
    // 功能：在无项目选择场景提供激活所需边界；输入无；输出未选择根，不触发真实配置读取；验证：本文件选择同步用例。
    currentProjectRoot() { return undefined; }
    // 功能：隔离未投递的本机事件；输入项目根；输出无副作用；验证：事件接线本身由 mirror-configuration.test.js 覆盖。
    onProjectLocalConfigChanged() {}
    async initialize() {} dispose() {} currentNativeDebugMetadata() {}
  } }, './deviceManager': { registerDeviceManager() {} }, './extendedControls': {}, './android-compiler/gradleJavaHome': { GradleJdkError: class extends Error {}, async ensureGradleJavaHome() {}, async selectGradleJavaHome() {} }, './adb-server/adb-server': { async ensureAdbServer() {} } }).activate({ extensionPath: path.join(__dirname, '..'), subscriptions: [] });
  f.running = f.views['android-ide.runningDevice']; f.logcat = f.views['android-ide.logcat'];
  f.running.mirrorController.pickMode = () => 'scrcpy';
  f.running.mirrorController.startScrcpy = () => { f.mirrors.push(f.running.serial); f.running.mirrorController.loop = {}; };
  // 创建实际 HTML 与宿主消息入口，默认均可见；可在测试中延迟创建或隐藏来覆盖生命周期。
  f.resolve = (provider) => {
    const messages = [], view = { visible: true, webview: { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => messages.push(m), onDidReceiveMessage: fn => { view.receive = fn; } }, onDidDispose() {}, onDidChangeVisibility: fn => { view.visibilityChanged = fn; } };
    provider.resolveWebviewView(view); return { view, messages };
  };
  return f;
}

// 由 Device Tools 下拉或宿主打开指定设备日志进行切换；重复选择不重启，清空释放旧流。
test('device selection sync is bidirectional and idempotent through actual activate', async () => {
  const f = await fixture(), r = f.resolve(f.running), l = f.resolve(f.logcat);
  await f.running.onMessage({ type: 'select', serial: 'phone' });
  assert.equal(f.logcat.serial, 'phone'); assert.equal(l.messages.at(-1).serial, 'phone');
  assert.equal(f.streams.length, 1); assert.deepEqual(f.mirrors, ['phone']);
  await f.handlers['android-ide.showLogcat']({ serial: 'two' });
  assert.equal(f.running.serial, 'two'); assert.equal(r.messages.findLast(m => m.type === 'devices').serial, 'two');
  assert.equal(f.streams[0].proc.killed, true); assert.equal(f.streams[1].args[1], 'two');
  assert.deepEqual(f.mirrors, ['phone', 'two']);
  await f.running.onMessage({ type: 'select', serial: 'two' });
  await f.logcat.show({ serial: 'two' });
  assert.equal(f.streams.length, 2); assert.equal(f.mirrors.length, 2);
  f.devices = [];
  await f.emitDevices();
  assert.equal(f.logcat.serial, undefined); assert.equal(f.streams[1].proc.killed, true);
  assert.equal(l.messages.findLast(m => m.type === 'devices').serial, undefined);
});

/**
 * 功能点：Logcat 的共享设备选择器与 Device Tools 双向同步。
 * 受影响对象：Logcat Webview 消息、RunningDeviceView 目录订阅、目录刷新和选择入口。
 * 复现路径：解析两侧真实视图，Logcat ready 后推动目录，分别从 Logcat 与 Device Tools 选择并触发加载变化。
 * 测试范围：目录/加载分离消息、双向选择、同值幂等、发现刷新及非法选择恢复。
 * 执行入口：node --test tests/device-selection-sync.test.js。
 * 预期结果：两侧始终展示同一目录和串号，选择只启动一次日志流，非法串号不改变共享选择。
 * 判据：快照、消息、采集次数、刷新次数和错误断言全部通过。
 */
test('Logcat shared device selector synchronizes both directions through one catalog', async () => {
  const f = await fixture(), running = f.resolve(f.running), logcat = f.resolve(f.logcat);
  await logcat.view.receive({ type: 'ready' });
  assert.equal(JSON.stringify(logcat.messages.findLast(message => message.type === 'deviceCatalog')), JSON.stringify({ type: 'deviceCatalog', devices: [], serial: undefined }));
  await f.emitDevices();
  assert.equal(logcat.messages.findLast(message => message.type === 'deviceCatalog').serial, 'phone');
  const catalogs = logcat.messages.filter(message => message.type === 'deviceCatalog').length;
  f.running.deviceCatalogOwner = {}; f.running.publishDeviceLoading();
  assert.equal(logcat.messages.at(-1).type, 'deviceLoading'); assert.equal(logcat.messages.at(-1).loading, true);
  assert.equal(logcat.messages.filter(message => message.type === 'deviceCatalog').length, catalogs);
  f.running.deviceCatalogOwner = undefined; f.running.publishDeviceLoading();
  assert.equal(logcat.messages.at(-1).loading, false);
  const streams = f.streams.length;
  await logcat.view.receive({ type: 'select', serial: 'two' });
  assert.equal(f.running.serial, 'two'); assert.equal(f.logcat.serial, 'two'); assert.equal(f.streams.length, streams + 1);
  assert.equal(running.messages.findLast(message => message.type === 'devices').serial, 'two');
  assert.equal(logcat.messages.findLast(message => message.type === 'deviceCatalog').serial, 'two');
  await f.running.onMessage({ type: 'select', serial: 'phone' });
  assert.equal(f.logcat.serial, 'phone'); assert.equal(logcat.messages.findLast(message => message.type === 'deviceCatalog').serial, 'phone');
  const discoveries = f.discoveries || 0;
  await logcat.view.receive({ type: 'discoverDevices' });
  assert.equal(f.discoveries, discoveries + 1);
  const before = f.streams.length;
  await logcat.view.receive({ type: 'select', serial: 'phone' });
  assert.equal(f.streams.length, before);
  const originalSelectionChanged = f.logcat.selectionChanged;
  f.logcat.selectionChanged = async () => { throw new Error('catalog selection failed'); };
  await logcat.view.receive({ type: 'select', serial: 'two' });
  assert.equal(f.running.serial, 'phone'); assert.equal(f.logcat.serial, 'phone'); assert.equal(f.streams.length, before);
  assert.match(f.errors.at(-1), /catalog selection failed/);
  assert.equal(logcat.messages.findLast(message => message.type === 'deviceCatalog').serial, 'phone');
  f.logcat.selectionChanged = originalSelectionChanged;
  await logcat.view.receive({ type: 'select', serial: 'two' });
  assert.equal(f.running.serial, 'two'); assert.equal(f.logcat.serial, 'two'); assert.equal(f.streams.length, before + 1);
  await logcat.view.receive({ type: 'select', serial: 'missing' });
  assert.equal(f.running.serial, 'two'); assert.match(f.errors.at(-1), /connected device/);
  assert.equal(logcat.messages.findLast(message => message.type === 'deviceCatalog').serial, 'two');
});

// 在未创建/隐藏视图时同步选择，不抢焦点或建立隐藏流；打开后仍使用同步后的设备。
test('device selection sync retains selection before views exist and while hidden', async () => {
  const f = await fixture();
  await f.handlers['android-ide.selectDevice']({ serial: 'two' });
  assert.equal(f.logcat.serial, 'two'); assert.equal(f.streams.length, 0); assert.equal(f.commands.length, 0);
  const l = f.resolve(f.logcat); l.view.visible = false;
  await f.running.applyMirrorVisibility(false);
  const r = f.resolve(f.running); r.view.visible = false;
  assert.ok(r.view.webview.html.includes('class="empty mirror-hidden" data-mirror-visible="false"'));
  await f.handlers['android-ide.showLogcat']({ serial: 'phone' });
  assert.equal(f.running.serial, 'phone'); assert.equal(f.mirrors.length, 0); assert.equal(f.streams.length, 0);
  l.view.visible = true;
  await f.logcat.show();
  assert.equal(f.streams.length, 1); assert.equal(f.streams[0].args[1], 'phone');
  await f.running.applyMirrorVisibility(false); r.view.visible = true;
  await f.logcat.select('two');
  assert.equal(f.running.serial, 'two'); assert.equal(f.mirrors.length, 0);
});

// 通过激活注册的真实事件接线触发首选、掉线切换和清空，不依赖下拉或 Logcat 轮询。
test('device selection sync handles pushed attach offline and disconnect snapshots', async () => {
  const f = await fixture(); const host = f.resolve(f.running); f.resolve(f.logcat);
  assert.equal(f.trackerStarts, 1);
  await f.emitDevices();
  assert.equal(f.running.serial, 'phone'); assert.equal(f.logcat.serial, 'phone');
  const oldStream = f.streams[0].proc;
  f.devices = [{ serial: 'phone', state: 'offline' }, { serial: 'two', state: 'device' }];
  await f.emitDevices();
  assert.equal(f.running.serial, 'two'); assert.equal(f.logcat.serial, 'two');
  assert.equal(oldStream.killed, true);
  assert.deepEqual(host.messages.filter(m => m.type === 'devices').slice(-2).map(m => m.serial), [undefined, 'two']);
  await f.emitDevices();
  assert.deepEqual(f.mirrors, ['phone', 'two']);
  f.devices = []; await f.emitDevices();
  assert.equal(f.running.serial, undefined); assert.equal(f.logcat.serial, undefined);
  assert.equal(f.streams.at(-1).proc.killed, true);
  assert.equal(f.discoveries || 0, 0);
  await f.running.dispose();
});

// Device Tools 的目录发现断开必须清空日志侧；同步连接失败不吞错且旧视频源先停止。
test('device selection sync clears invalid mirror device and exposes selection errors', async () => {
  const f = await fixture(); f.resolve(f.running); f.resolve(f.logcat);
  await f.running.select({ serial: 'phone' });
  f.devices = [{ serial: 'two', state: 'device' }]; await f.running.refresh();
  assert.equal(f.running.serial, 'two'); assert.equal(f.logcat.serial, 'two');
  f.running.selectionChanged = async () => { throw new Error('selection failed'); };
  let stops = 0; f.running.mirrorController.session = { stop: () => stops++ };
  await assert.rejects(f.running.select(), /selection failed/); assert.equal(stops, 1);
  f.logcat.selectionChanged = async () => { throw new Error('log selection failed'); };
  await assert.rejects(f.handlers['android-ide.showLogcat']({ serial: 'phone' }), /log selection failed/);
});

// 无设备的按钮消息必须到达实际 focus 命令，有设备仍携带所选串号；命令失败向调用方传播。
test('Logcat entry always opens without a device and preserves selected device', async () => {
  const f = await fixture(); f.resolve(f.running); f.resolve(f.logcat);
  await f.running.onMessage({ type: 'logcat' });
  assert.ok(f.commands.some(([id]) => id === 'android-ide.logcat.focus')); assert.equal(f.streams.length, 0);
  await f.handlers['android-ide.mirrorDevice']({ serial: 'two' });
  assert.equal(f.logcat.serial, 'two'); assert.equal(f.running.serial, 'two');
  await f.running.onMessage({ type: 'logcat' }); assert.equal(f.streams.length, 1);
  f.handlers['android-ide.showLogcat'] = async () => { throw new Error('focus failed'); };
  await assert.rejects(f.running.onMessage({ type: 'logcat' }), /focus failed/);
});

// 真实入口无硬件复现重复展开；npm test 断言查询次数、默认首台、在线保留、离线清空和查询失败。
test('device dropdown discovery refreshes every opening and respects selection lifecycle', async () => {
  const f = await fixture(), r = f.resolve(f.running); f.resolve(f.logcat);
  const provider = f.running;
  f.devices.unshift({ serial: 'offline', state: 'offline' });
  await provider.onMessage({ type: 'discoverDevices' });
  assert.equal(f.running.serial, 'phone'); assert.equal(f.logcat.serial, 'phone');
  const before = f.discoveries, mirrors = f.mirrors.length, streams = f.streams.length;
  f.devices.push({ serial: 'new', state: 'device' });
  await provider.onMessage({ type: 'discoverDevices' });
  await provider.onMessage({ type: 'discoverDevices' });
  assert.equal(f.discoveries, before + 2);
  assert.equal(f.mirrors.length, mirrors); assert.equal(f.streams.length, streams);
  const snapshot = r.messages.findLast(m => m.type === 'devices').devices;
  assert.ok(snapshot.some(d => d.serial === 'new'));
  assert.ok(snapshot.some(d => d.serial === 'offline' && d.state === 'offline'));
  await provider.onMessage({ type: 'select', serial: 'two' });
  await provider.onMessage({ type: 'discoverDevices' });
  assert.equal(f.running.serial, 'two'); assert.equal(f.logcat.serial, 'two');
  f.failure = new Error('discovery failed');
  await assert.rejects(provider.onMessage({ type: 'discoverDevices' }), /discovery failed/);
  assert.equal(provider.serial, 'two'); f.failure = undefined;
  f.devices = [{ serial: 'two', state: 'offline' }, { serial: 'phone', state: 'device' }];
  await provider.onMessage({ type: 'discoverDevices' });
  assert.equal(f.running.serial, 'phone'); assert.equal(f.logcat.serial, 'phone');
  assert.equal(f.streams.at(-2).proc.killed, true);
  await provider.onMessage({ type: 'discoverDevices' });
  assert.equal(f.running.serial, 'phone'); assert.equal(f.logcat.serial, 'phone');
  f.logcat.stopStream(); await f.running.dispose();
});

/// 功能点：设备重连无需展开下拉即可显示完整名称。
/// 受影响对象：共享设备目录、SDK 名称解析和设备面板消息。
/// 复现路径：Node >=22，先发现设备、推送空目录，再推送只有串号和在线状态的帧。
/// 测试范围：重连自动选择、显示名与完整查询一致、不依赖展开或重复枚举。
/// 执行入口：node --test --test-name-pattern="reconnect publishes" tests/device-selection-sync.test.js。
/// 预期结果：重连的第一条在线目录消息带完整名称。
/// 判据：不出现以串号充当名称的在线快照，且未查询完整目录。
test('reconnect publishes the resolved device name without opening the dropdown', async () => {
  const f = await fixture(), { messages } = f.resolve(f.running);
  f.names = new Map([['phone', 'Pixel API 35']]);
  f.devices = [{ serial: 'phone', state: 'device', name: 'Pixel API 35' }];
  await f.running.refresh();
  f.devices = []; await f.emitDevices();
  messages.length = 0;
  const discoveries = f.discoveries;
  f.devices = [{ serial: 'phone', state: 'device' }]; await f.emitDevices();
  const named = messages.filter(m => m.type === 'devices' && m.serial === 'phone');
  assert.ok(named.length);
  assert.ok(named.every(m => m.devices[0].label === 'Pixel API 35'), JSON.stringify(named));
  assert.equal(f.discoveries, discoveries);
  await f.running.dispose();
});

/// 功能点：名称查询挂起时处理离线。受影响对象：实时设备目录、名称解析和投屏选择。
/// 复现路径：Node >=22，选中在线设备，挂起名称解析，随后推送空目录，再结算旧查询。
/// 测试范围：离线清空及迟到名称；执行入口：node --test --test-name-pattern="slow device name" tests/device-selection-sync.test.js。
/// 预期结果：在名称返回之前清空选择；判据：旧查询结算不再发布设备快照或启动投屏。
test('offline snapshot clears selection while a slow device name resolves', { timeout: 3000 }, async () => {
  const f = await fixture(), { messages } = f.resolve(f.running);
  await f.running.refresh();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  f.resolveName = () => { entered(); return pending; };
  f.devices = [{ serial: 'phone', state: 'device' }];
  const old = f.emitDevices();
  try {
    await started;
    f.devices = []; await f.emitDevices();
    assert.equal(f.running.deviceCatalog().serial, undefined);
    assert.equal(messages.findLast(m => m.type === 'devices').devices.length, 0);
    messages.length = 0;
  } finally { release(); await old; }
  assert.equal(messages.some(m => m.type === 'devices'), false);
  assert.deepEqual(f.mirrors, ['phone']);
  await f.running.dispose();
});

// 执行真实页面/脚本绑定，主键每次展开及键盘展开都查询；右键和非展开键不查询。
test('device dropdown pointer and keyboard openings request fresh discovery', async () => {
  const f = await fixture(), { view } = f.resolve(f.running);
  assert.ok(view.webview.html.replaceAll('\\', '/').includes('scrcpy/main.js'));
  assert.match(view.webview.html, /device-selector\.js/);
  const script = fs.readFileSync(path.join(__dirname, '../media/device-selector.js'), 'utf8');
  const handlers = {}, sent = [];
  const dev = { querySelector: () => ({}), addEventListener(type, handler) { handlers[type] = handler; } };
  vm.runInNewContext(script + '\ninitDeviceSelector(tab, send);', { tab: { querySelector: id => id === '#dev' ? dev : {} }, send: m => sent.push(m) });
  handlers.pointerdown({ button: 0 }); handlers.pointerdown({ button: 0 });
  handlers.pointerdown({ button: 2 }); handlers.keydown({ key: 'Tab' });
  for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowUp', 'F4']) handlers.keydown({ key });
  assert.deepEqual(sent.map(m => m.type), Array(7).fill('discoverDevices'));
});

// 初始无在线设备不启动会话；随后查询或实时事件均可选择首台在线设备。
test('device discovery selects the first later connection after an empty snapshot', async () => {
  for (const side of ['query', 'tracker']) {
    const f = await fixture(); f.resolve(f.running); f.resolve(f.logcat);
    const discover = side === 'query' ? () => f.running.onMessage({ type: 'discoverDevices' }) : f.emitDevices;
    f.devices = [{ serial: 'offline', state: 'unauthorized' }];
    await discover();
    assert.ok(!f.running.serial && !f.logcat.serial); assert.equal(f.streams.length, 0); assert.equal(f.mirrors.length, 0);
    f.devices.push({ serial: 'first', state: 'device' });
    await discover();
    assert.equal(f.running.serial, 'first'); assert.equal(f.logcat.serial, 'first');
    await f.running.onMessage({ type: 'select', serial: '' });
    await discover();
    assert.equal(f.running.serial, 'first'); assert.equal(f.logcat.serial, 'first');
    f.logcat.stopStream(); await f.running.dispose();
  }
});
