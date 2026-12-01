/**
 * 功能点：设备选择器、镜像与标题栏UI契约。
 * 受影响对象：RunningDeviceView、设备命令、SDK 发现、extension.activate、package.json 图标声明及 Logcat 浅色和深色 SVG。
 * 复现路径：Node>=22，加载真实入口、清单和 Logcat 主题资源，隔离设备和调试注册边界。
 * 测试范围：选择、掉线、错误传播、布局、刷新、两个调试注册入口参数、清单不暴露旧调试命令、Logcat 面板与标题栏的图标引用、正方形画布和等比完整显示。
 * 执行入口：node --test tests/device-manager-ui.test.js。
 * 预期结果：有设备时设备选择器只显示设备项，无设备时仅显示 No devices；其余 UI 行为和布局不变，仅调用 registerAndroidDebugging 与 registerJvmDebugger；标题栏按主题选图，面板复用浅色图标，两套 SVG 均为正方形画布且保持原图比例。
 * 判据：既有UI断言、图标资源断言及注册边界断言全部满足，不加载原生适配器。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const pkg = require('../package.json');
const selectorMarkup = fs.readFileSync(path.join(__dirname, '../media/device-selector.html'), 'utf8');
const selectorCss = fs.readFileSync(path.join(__dirname, '../media/dropdowns.css'), 'utf8');
const runningSource = fs.readFileSync(path.join(__dirname, '../src/runningDevices.ts'), 'utf8');
const mirrorScript = fs.readFileSync(path.join(__dirname, '../media/scrcpy/main.js'), 'utf8');
const selectorScript = fs.readFileSync(path.join(__dirname, '../media/device-selector.js'), 'utf8');

// 在现有 Node 运行器中转译实际 TS 模块；只替换宿主/设备依赖，不新增生产导出。
function load(name, dependencies) {
  const src = fs.readFileSync(path.join(__dirname, '../src/' + name + '.ts'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(transformSync(src, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, console, process, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    require: id => id === './scrcpy/mirrorController' ? require('./mirror-controller-loader.cjs')(dependencies) : id === './autoConfig' || id === '../autoConfig' ? require('./auto-config-loader.cjs')() : id.endsWith('/runtimeContext') ? require('./runtime-context-loader.cjs')(dependencies) : id === './profiler/profiler' ? { registerProfiler: ctx => ctx.subscriptions.push(dependencies.vscode.window.registerWebviewViewProvider('android-ide.profiler', {})) } : id === './deviceTracker' ? { DeviceTracker: class { subscribe() { return { dispose() {} }; } start() {} } } : Object.hasOwn(dependencies, id) ? dependencies[id] : require(id),
  });
  return module.exports;
}


// npm test：执行真实 select/restart/refreshDevices，替换流启动依赖；断言旧流停止、所选串号、空选择、掉线和错误传播。
test('mirror selection clears previous frames before selecting another online phone', async () => {
  let devices = [{ serial: 'phone', state: 'device' }, { serial: 'other', state: 'device' }], failure;
  const { RunningDeviceView } = load('runningDevices', { vscode: { commands: { executeCommand: async (...args) => commands.push(args) }, workspace: { getConfiguration: () => ({ get: () => 150 }) } }, './sdk': { listDevices: async () => { if (failure) throw failure; return devices; } }, './scrcpy/emulatorGrpc': {}, './scrcpy/scrcpy': {}, './scrcpy/skin': { skinForAvd: () => undefined } });
  const mirror = new RunningDeviceView('');
  const messages = [], started = [], commands = [];
  let stopped = 0;
  mirror.view = { visible: true, webview: { postMessage: (m) => messages.push(m) } };
  mirror.mirrorController.pickMode = () => 'screencap';
  mirror.mirrorController.startScrcpy = () => { started.push(mirror.serial); mirror.mirrorController.loop = {}; };
  mirror.mirrorController.session = { stop: () => stopped++ };
  await mirror.select({ serial: 'phone' });
  assert.equal(stopped, 1);
  assert.equal(messages.find((m) => m.type === 'devices').devices.length, 0);
  assert.equal(started.at(-1), 'phone');
  assert.equal(messages.find((m) => m.devices?.length).devices.length, 2);
  assert.deepEqual(messages.filter((m) => m.type === 'deviceLoading').map((m) => m.loading), [true, false]);
  devices = [{ serial: 'phone', state: 'offline' }, { serial: 'other', state: 'device' }];
  await mirror.refresh();
  assert.equal(mirror.serial, 'other');
  assert.deepEqual(started, ['phone', 'other']);
  assert.deepEqual(messages.filter(m => m.type === 'devices').slice(-2).map(m => m.serial), [undefined, 'other']);
  devices = [];
  await mirror.refresh();
  assert.equal(mirror.serial, undefined);
  failure = new Error('adb unavailable');
  await assert.rejects(mirror.select({ serial: 'phone' }), /adb unavailable/);
  await assert.rejects(mirror.show({ serial: 'phone' }), /adb unavailable/);
  await assert.rejects(mirror.refresh(), /adb unavailable/);
  await mirror.onMessage({ type: 'openDM' });
  assert.deepEqual(commands.at(-1), ['android-ide.addDevice']);
  mirror.view.visible = false;
  await mirror.select({ serial: 'other' });
  assert.equal(mirror.serial, 'other');
  assert.equal(started.length, 2);
});


// npm test：无设备验证标题栏布局、Wi-Fi 深浅主题资源及创建后顺序；断言注册项和刷新错误提示。
test('title selector replaces device list and registers only the mirror view', async () => {
  assert.deepEqual(pkg.contributes.views.androidTools.map(v => v.id), ['android-ide.runningDevice']);
  assert.equal(pkg.contributes.views.androidTools[0].name, 'Device Tools');
  const menus = pkg.contributes.menus['view/title'];
  assert.ok(menus.every(m => m.when === 'view == android-ide.runningDevice'));
  const pair = pkg.contributes.commands.find(c => c.command === 'android-ide.pairDevice');
  for (const theme of ['light', 'dark']) {
    assert.equal(pair.icon[theme], 'media/icons/pair-over-wifi-' + theme + '.svg');
    const svg = fs.readFileSync(path.join(__dirname, '..', pair.icon[theme]), 'utf8');
    assert.ok(svg.includes('<svg') && !svg.includes('currentColor'));
  }
  assert.equal(menus.find(m => m.command === 'android-ide.createAvd').group, 'navigation@1');
  assert.equal(menus.find(m => m.command === 'android-ide.pairDevice').group, 'navigation@2');
  const logcat = pkg.contributes.commands.find(c => c.command === 'android-ide.showLogcat');
  assert.deepEqual(logcat.icon, { light: 'media/icons/logcat-light.svg', dark: 'media/icons/logcat-dark.svg' });
  const themeColors = { light: '#424242', dark: '#C5C5C5' };
  for (const theme of ['light', 'dark']) {
    const svg = fs.readFileSync(path.join(__dirname, '..', logcat.icon[theme]), 'utf8');
    assert.match(svg, /<svg width="22" height="22" viewBox="1\.5625 1\.5625 18\.875 18\.875"/);
    assert.ok(svg.includes(themeColors[theme]));
    assert.doesNotMatch(svg, /currentColor|preserveAspectRatio=|transform=|scale\(/);
  }
  assert.equal(pkg.contributes.viewsContainers.panel.find(item => item.id === 'androidLogcat').icon, logcat.icon.light);
  assert.equal(menus.find(m => m.command === 'android-ide.showProfiler').group, 'navigation@3');
  assert.equal(menus.find(m => m.command === 'android-ide.showLogcat').group, 'navigation@4');
  assert.equal(menus.find(m => m.command === 'android-ide.refresh').group, 'navigation@5');
  assert.match(runningSource, /id=\"open-dm\"/);
  assert.match(mirrorScript, /send\(\{type:'openDM'\}\)/);
  assert.match(selectorCss, /#tab\{[^}]*height:29px[^}]*border:1px solid var\(--vscode-dropdown-border[^}]*border-radius:4px/);
  assert.match(selectorCss, /#dev::picker\(select\)\{position-anchor:--device-row;width:anchor-size\(width\)/);
  assert.match(selectorCss, /#tab #dev\{border:0;background:transparent/);
  assert.match(selectorCss, /#tab #dev>button:hover,#tab #dev>button:active\{background:transparent\}/);
  assert.doesNotMatch(selectorMarkup, /id="tdot"/);
  assert.ok(selectorMarkup.includes('id="tic-d"') && selectorMarkup.includes('id="tic-l"'), 'leading device icons remain');
  const dropdowns = fs.readFileSync(path.join(__dirname, '../media/dropdowns.css'), 'utf8');
  assert.match(dropdowns, /select::picker\(select\)\{[^}]*min-width:anchor-size\(width\)/);
  const handlers = {}, views = [], errors = [], debuggingRegistrations = [], jvmRegistrations = [], buildActions = [];
  const vscode = { workspace: { findFiles: async () => [], getConfiguration: () => ({ get: (key, fallback) => fallback, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }), createFileSystemWatcher: () => ({ dispose() {}, onDidCreate: () => ({ dispose() {} }), onDidChange: () => ({ dispose() {} }), onDidDelete: () => ({ dispose() {} }) }), onDidCreateFiles: () => ({ dispose() {} }), onDidDeleteFiles: () => ({ dispose() {} }), onDidRenameFiles: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }) }, commands: { registerCommand: (id, fn) => { handlers[id] = fn; }, executeCommand: async () => undefined }, window: { registerWebviewViewProvider: id => views.push(id), showErrorMessage: e => errors.push(e) } };
  class Running { async refresh() { throw new Error('adb unavailable'); } }
  const context = { extensionPath: '', subscriptions: [] };
  // UI只观察注册边界；公开配置和引擎连接交调试模块独立覆盖，不加载原生适配器。
  const debugging = { registerAndroidDebugging: (ctx, selectedPackage) => { debuggingRegistrations.push([ctx, selectedPackage]); return { async dispose() {} }; } };
  await load('extension', { './deviceExplorer': { DeviceExplorerController: class { async setContext() {} async handle() {} async dispose() {} } }, './android-compiler/androidBuild': { AndroidBuildController: class { constructor() { this.refreshes = 0; } async initialize() {} async handle(message) { buildActions.push(message.action); if (message.action === 'refresh') this.refreshes++; } dispose() {} currentNativeDebugMetadata() {} currentProjectRoot() { return undefined; } } }, vscode, './android-debugger/debugging': debugging, './android-debugger/jvm-debugger/adapter': { registerJvmDebugger: ctx => { jvmRegistrations.push(ctx); } }, './deviceManager': { registerDeviceManager() {} }, './runningDevices': { RunningDeviceView: Running }, './logcat': { LogcatView: class {} }, './extendedControls': {}, './androidSdkSetting': { async selectAndroidSdkRoot() {} }, './android-compiler/gradleJavaHome': { async ensureGradleJavaHome() {}, async selectGradleJavaHome() {}, GradleJdkError: class extends Error {} }, './adb-server/adb-server': { async ensureAdbServer() {} } }).activate(context);
  assert.deepEqual(views, ['android-ide.profiler', 'android-ide.runningDevice', 'android-ide.logcat']);
  assert.deepEqual(pkg.contributes.debuggers.map(debuggerContribution => debuggerContribution.type), ['android-jvm', 'android-debug']);
  for (const command of pkg.contributes.commands) assert.ok(!command.command.startsWith('android-tools.'), command.command);
  assert.ok(Object.keys(handlers).every(command => !command.startsWith('android-tools.')));
  assert.equal(debuggingRegistrations.length, 1);
  assert.equal(debuggingRegistrations[0][0], context);
  assert.equal(typeof debuggingRegistrations[0][1], 'function');
  assert.deepEqual(jvmRegistrations, [context]);
  await handlers['android-ide.refresh']();
  assert.deepEqual(buildActions, ['refresh']);
  assert.match(errors[0], /adb unavailable/);
});

// npm test：执行实际注册的设备选择器，覆盖真机/无本地 AVD 模拟器/授权/离线/取消/配对/启动和发现异常。
test('picker includes connected devices and exposes unavailable states', async () => {
  const handlers = {}, calls = [], warnings = [], errors = [];
  let choose, items, failure, devices = [{ serial: 'usb', name: 'Phone', state: 'device' }, { serial: 'emulator-5554', state: 'device' }, { serial: 'locked', state: 'unauthorized' }, { serial: 'gone', state: 'offline' }];
  const avd = { name: 'Pixel', config: {} };
  const vscode = { Uri: { file: p => p }, QuickPickItemKind: { Separator: -1 }, commands: { registerCommand: (id, fn) => { handlers[id] = fn; }, executeCommand: (...args) => { calls.push(args); } }, window: { showQuickPick: async list => { items = list; return choose?.(list); }, showWarningMessage: async m => warnings.push(m), showErrorMessage: m => errors.push(m) } };
  const sdk = { listDevices: async () => { if (failure) throw failure; return devices; }, listAvds: () => [avd] };
  load('deviceManager', { vscode, './sdk': sdk }).registerDeviceManager({ extensionPath: '', subscriptions: [] }, () => {});
  choose = list => list.find(i => i.device?.serial === 'usb');
  await handlers['android-ide.addDevice']();
  assert.equal(items.filter(i => i.device).length, 4);
  assert.equal(calls.at(-1)[0], 'android-ide.mirrorDevice');
  assert.equal(calls.at(-1)[1].serial, 'usb');
  choose = list => list.find(i => i.device?.state === 'unauthorized');
  await handlers['android-ide.addDevice']();
  assert.match(warnings.at(-1), /allow USB debugging/);
  choose = list => list.find(i => i.device?.state === 'offline');
  await handlers['android-ide.addDevice']();
  assert.match(warnings.at(-1), /offline/);
  const count = calls.length;
  choose = undefined;
  await handlers['android-ide.addDevice']();
  assert.equal(calls.length, count);
  choose = list => list.find(i => i.pair);
  await handlers['android-ide.addDevice']();
  assert.equal(calls.at(-1)[0], 'android-ide.pairDevice');
  choose = list => list.find(i => i.avd);
  await handlers['android-ide.addDevice']();
  assert.equal(calls.at(-1)[0], 'android-ide.startAvd');
  devices = [{ serial: 'emulator-5554', avdName: 'Pixel', state: 'device' }];
  await handlers['android-ide.addDevice']();
  assert.equal(calls.at(-1)[0], 'android-ide.mirrorDevice');
  failure = new Error('ADB discovery failed');
  await handlers['android-ide.addDevice']();
  assert.match(errors.at(-1), /ADB discovery failed/);
});

// npm test：执行实际 SDK 路径和设备发现，模拟 execFile 输出；断言无 SDK 使用 PATH、已配置 SDK 优先及错误不伪装空设备。
test('SDK discovers PATH adb and preserves device states and errors', async () => {
  let configured = '', failure = false;
  const commands = [];
  const sdk = load('sdk', {
    vscode: { workspace: { getConfiguration: () => { throw new Error('SDK path must not read VS Code settings'); } } },
    './projectLocalConfig': {
      projectLocalRoot: root => { assert.equal(root, undefined); return undefined; },
      readProjectLocalConfig: root => { assert.equal(root, undefined); return { sdkPath: configured || undefined }; },
    },
    fs: { statSync: p => {
      if (configured && p === configured) return { isDirectory: () => true, isFile: () => false };
      if (configured && p === path.join(configured, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')) return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('missing fixture path'), { code: 'ENOENT' });
    } },
    child_process: { execFile: (cmd, args, options, callback) => {
      commands.push(cmd);
      if (failure) callback(new Error('ENOENT'), '', 'adb missing');
      else callback(null, args[0] === 'devices' ? 'List of devices attached\r\nusb device model:Phone\r\nlocked unauthorized\r\ngone offline\r\n' : 'Phone\n', '');
      return {};
    } },
  });
  assert.equal(sdk.adbPath(), process.platform === 'win32' ? 'adb.exe' : 'adb');
  const devices = await sdk.listDevices();
  assert.deepEqual(Array.from(devices, d => d.state), ['device', 'unauthorized', 'offline']);
  assert.ok(devices[0].name.includes('Phone'));
  configured = path.resolve('test-sdk');
  assert.equal(sdk.adbPath(), path.join(configured, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'));
  failure = true;
  await assert.rejects(sdk.listDevices(), /ADB discovery failed.*adb missing/);
});


// 功能点：直接执行公共设备选择器的快照渲染与选择事件。
// 受影响对象：原生设备选项、主题图标、加载标记、选择桥接和 Device Manager 入口。
// 复现路径：在 Node VM 注入真实共享脚本，渲染在线物理、虚拟、离线及空目录，触发切换。
// 测试范围：选项标签、串号、离线禁用、空态、图标切换、加载和宿主消息。
// 执行入口：node --test tests/device-manager-ui.test.js。
// 预期结果：选项保持原顺序，图标匹配在线选择，用户动作产生一次消息。
// 判据：逐项断言标签、禁用状态、图标类别与消息。
test('device dropdown renders all devices and selection bridge', () => {
  const options = [], sent = [], handlers = {};
  const button = {}, placeholder = {}, spinner = {};
  let physical;
  const dev = { querySelector: () => button, addEventListener(type, handler) { handlers[type] = handler; },
    replaceChildren(value) { assert.equal(value, button); options.length = 0; }, appendChild(option) { options.push(option); } };
  const tab = { querySelector: id => ({ '#dev': dev, '#device-placeholder': placeholder, '#build-device-loading': spinner })[id],
    classList: { toggle(name, on) { assert.equal(name, 'physical'); physical = on; } } };
  const nodes = { 'open-dm': {} };
  const ctx = { tab, send: m => sent.push(m), document: { createElement: () => ({}), getElementById: id => nodes[id] } };
  const selector = vm.runInNewContext(selectorScript + '\ninitDeviceSelector(tab, send);', ctx);
  const devices = [
    { serial: 'phone', label: 'Phone', state: 'device', physical: true },
    { serial: 'offline', label: 'Old Phone', state: 'offline', physical: true },
    { serial: 'emu', label: 'Pixel', state: 'device', physical: false },
  ];
  assert.equal(selector.render({ devices, serial: 'phone' }), devices[0]);
  assert.deepEqual(options.map(o => o.textContent), ['Phone (phone)', 'Old Phone (offline) (offline)', 'Pixel (emu)']);
  assert.equal(options[1].disabled, true);
  assert.equal(options[1].title, 'offline');
  assert.equal(dev.value, 'phone');
  assert.equal(dev.title, 'Phone (phone)');
  assert.equal(physical, true);
  dev.value = 'emu';
  handlers.change();
  assert.equal(sent.at(-1).type, 'select');
  assert.equal(sent.at(-1).serial, 'emu');
  selector.render({ devices, serial: 'emu' });
  assert.equal(dev.title, 'Pixel (emu)');
  assert.equal(physical, false);
  assert.equal(selector.render({ devices: [] }), undefined);
  assert.deepEqual(options.map(o => o.textContent), ['No devices']);
  assert.equal(dev.value, '');
  assert.equal(placeholder.hidden, true);
  selector.render({ devices: [devices[1]], serial: 'offline' });
  assert.deepEqual(options.map(o => o.textContent), ['Old Phone (offline) (offline)']);
  assert.equal(options[0].disabled, true);
  assert.equal(placeholder.hidden, false);
  assert.equal(dev.title, 'No available devices');
  selector.setLoading(true);
  assert.equal(spinner.hidden, false);
  selector.setLoading(false);
  assert.equal(spinner.hidden, true);
  selector.setLocked(true);
  assert.equal(dev.disabled, true);
  selector.setLocked(false);
  assert.equal(dev.disabled, false);
  const link = mirrorScript.match(/document\.getElementById\('open-dm'\)\.onclick=[^;]+;/)[0];
  vm.runInNewContext(link, ctx);
  nodes['open-dm'].onclick();
  assert.equal(sent.at(-1).type, 'openDM');
});

// npm test：实际执行后台选择消息，断言切换到指定设备及空选择后自动选首台在线设备。
test('dropdown selection messages switch the actual mirrored serial', async () => {
  const { RunningDeviceView } = load('runningDevices', { vscode: {}, './sdk': { listDevices: async () => [{ serial: 'one', state: 'device' }, { serial: 'two', state: 'device' }] }, './scrcpy/emulatorGrpc': {}, './scrcpy/scrcpy': {}, './scrcpy/skin': { skinForAvd: () => undefined } });
  const mirror = new RunningDeviceView('');
  const started = [], messages = [];
  mirror.view = { visible: true, webview: { postMessage: m => messages.push(m) } };
  mirror.mirrorController.pickMode = () => 'screencap';
  mirror.mirrorController.startScrcpy = () => { started.push(mirror.serial); mirror.mirrorController.loop = {}; };
  await mirror.onMessage({ type: 'select', serial: 'one' });
  await mirror.onMessage({ type: 'select', serial: 'two' });
  assert.deepEqual(started, ['one', 'two']);
  assert.equal(messages.filter(m => m.type === 'devices').at(-1).serial, 'two');
  assert.deepEqual(messages.filter((m) => m.type === 'deviceLoading').at(-2)?.loading, true);
  assert.equal(messages.filter((m) => m.type === 'deviceLoading').at(-1)?.loading, false);
  await mirror.onMessage({ type: 'select', serial: '' });
  assert.equal(mirror.serial, 'one');
  assert.deepEqual(started, ['one', 'two', 'one']);
});
