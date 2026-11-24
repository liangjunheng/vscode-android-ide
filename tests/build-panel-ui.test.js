/**
 * 功能点：构建面板行为、布局与扩展注册接线。
 * 受影响对象：extension.activate/deactivate、构建栏、RunningDeviceView、LogcatView。
 * 复现路径：Node>=22，执行真实页面脚本与activate，隔离调试注册边界。
 * 测试范围：UI消息与状态、双向接线、registerAndroidDebugging及registerJvmDebugger参数和停用释放。
 * 执行入口：node --test tests/build-panel-ui.test.js。
 * 预期结果：UI契约不变，包信息延迟读取，停用等待调试注册返回的dispose。
 * 判据：消息、布局、注册参数及释放断言全部满足。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const js = fs.readFileSync(path.join(__dirname, '../media/build-panel.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../media/build-panel.css'), 'utf8');

// 执行面板完整脚本并记录真实 DOM 状态与宿主消息；npm test 回归涵盖按钮、状态、选择及空列表。
function fixture(initialVisible = true, logcat = false) {
  const nodes = {}, sent = [];
  let receive;
  const get = id => nodes[id] ||= (() => {
    const button = { children: [], querySelector: () => null };
    return { value: '', children: [], textContent: '', disabled: false, hidden: false, title: '', classList: { toggle() {} }, setAttribute(k, v) { this[k] = v; }, querySelector: selector => selector === 'button' ? button : null, replaceChildren(...items) { this.children = items; }, appendChild(o) { this.children.push(o); } };
  })();
  vm.runInNewContext(js + ';initBuildPanel(send);', { document: { body: { dataset: { mirrorVisible: String(initialVisible) }, classList: { toggle() {} } }, getElementById: id => logcat && ['build-mirror', 'build-explorer', 'build-processes', 'build-logcat', 'device-explorer', 'build-project', 'build-target', 'build-project-loading', 'build-target-loading', 'build-status', 'build-root-count', 'build-progress', 'build-build', 'build-install', 'build-refresh', 'build-output', 'build-debug-mode', 'build-debug-launch', 'build-debug-attach'].includes(id) ? null : get(id), createElement: () => ({}) }, send: m => sent.push(m), addEventListener: (type, fn) => { receive = fn; } });
  return { get, sent, receive: data => receive({ data }) };
}

// 功能点：验证 Device Tools 的 variants 内 Run、调试模式选择、Launch 和 Attach 控件。
// 受影响对象：build-panel.js 状态渲染、模式选择消息、Run/Debug 动作消息和构建栏状态控件。
// 复现路径：创建包含 Debug 变体的 fixture，接收 buildState，选择 Native，点击 Run/Launch/Attach，再切换 busy、running、错误和空目标。
// 测试范围：覆盖默认 Dual、模式切换、三类启动动作、设备缺失、停止状态和既有 Build/Install/Logcat 回归。
// 执行入口：node --test tests/build-panel-ui.test.js --test-name-pattern="build panel UI renders"。
// 预期结果：模式和动作消息携带正确值，控件禁用状态跟随宿主快照，旧构建动作不回归。
// 判据：测试退出码为 0 且全部断言通过为成功；任一消息、状态或结构断言失败为失败。
test('build panel UI renders safe options and routes all commands', () => {
  const f = fixture(), get = f.get;
  assert.equal(f.sent[0].action, 'sync');
  assert.equal(f.sent[1].type, 'getMirrorVisibility');
  assert.equal(get('build-run').disabled, true);
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  assert.equal(get('build-device-loading').hidden, false);
  assert.equal(get('build-profiler').onclick, undefined);
  assert.equal(get('build-logcat').disabled, false);
  get('build-logcat').onclick();
  assert.equal(f.sent.at(-1).type, 'logcat');
  const state = { type: 'buildState', projects: [{ id: 'root', label: '<Project>' }], project: 'root', targets: [{ id: ':app:Debug', label: 'app | debug' }], target: ':app:Debug', targetVariant: 'Debug', debugMode: 'dual', busy: false, deviceLoading: false, status: 'Ready' };
  f.receive({ ...state, deviceLoading: true });
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  assert.equal(get('build-device-loading').hidden, false);
  f.receive(state);
  assert.equal(get('build-device-loading').hidden, true);
  assert.equal(get('build-project').children[1].textContent, '<Project>');
  assert.equal(get('build-target').value, ':app:Debug');
  assert.equal(get('build-build').disabled, false);
  assert.equal(get('build-install').disabled, true);
  f.receive({ type: 'devices', serial: 'phone' });
  f.receive({ type: 'deviceLoading', loading: false });
  assert.equal(get('build-device-loading').hidden, true);
  assert.equal(get('build-debug-mode').disabled, false);
  assert.equal(get('build-debug-launch').disabled, false);
  assert.equal(get('build-debug-attach').disabled, false);
  assert.equal(get('build-run').disabled, false);
  assert.equal(get('build-logcat').disabled, false);
  get('build-logcat').onclick();
  assert.equal(f.sent.at(-1).type, 'logcat');
  get('build-mirror').onclick();
  assert.equal(f.sent.at(-1).type, 'setDeviceViewMode');
  assert.equal(f.sent.at(-1).mode, 'hidden');
  f.receive({ type: 'mirrorVisibility', visible: false });
  assert.equal(get('build-mirror')['aria-pressed'], 'false');
  assert.equal(get('build-mirror').title, 'Show mirroring');
  get('build-mirror').onclick();
  assert.equal(f.sent.at(-1).mode, 'mirror');
  f.receive({ type: 'mirrorVisibility', visible: true });
  assert.equal(get('build-mirror')['aria-pressed'], 'true');
  get('build-project').onchange();
  assert.equal(f.sent.at(-1).value, 'root');
  get('build-target').onchange();
  assert.equal(f.sent.at(-1).action, 'target');
  assert.equal(get('build-debug-mode').value, 'dual');
  assert.equal(get('build-debug-mode').querySelector('selectedcontent')?.textContent || 'Dual', 'Dual');
  assert.match(css, /\.build-debug-controls\{[^}]*min-width:160px;[^}]*width:160px;[^}]*flex:0 0 160px/);
  assert.match(css, /\.build-debug-mode\{[^}]*width:90px!important;[^}]*min-width:90px!important;[^}]*flex:0 0 90px!important/);
  assert.equal(get('build-debug-launch-icon').className, 'codicon codicon-debug');
  assert.equal(get('build-debug-attach-image').hidden, false);
  assert.equal(get('build-debug-attach-icon').hidden, true);
  get('build-debug-mode').value = 'native';
  get('build-debug-mode').onchange();
  assert.equal(f.sent.at(-1).action, 'debugMode');
  assert.equal(f.sent.at(-1).value, 'native');
  f.receive({ ...state, debugMode: 'native' });
  assert.equal(get('build-debug-mode').value, 'native');
  assert.equal(get('build-debug-mode').querySelector('selectedcontent')?.textContent || 'Native', 'Native');
  for (const action of ['run', 'build', 'install', 'refresh', 'output']) { get('build-' + action).onclick(); assert.equal(f.sent.at(-1).action, action); }
  get('build-debug-launch').onclick(); assert.equal(f.sent.at(-1).action, 'debugLaunch'); assert.equal(f.sent.at(-1).value, 'native');
  get('build-debug-attach').onclick(); assert.equal(f.sent.at(-1).action, 'debugAttach'); assert.equal(f.sent.at(-1).value, 'native');
  f.receive({ ...state, activeAction: 'debugLaunch', busy: true, running: true });
  assert.equal(get('build-run').disabled, true);
  assert.equal(get('build-debug-launch').disabled, false);
  assert.equal(get('build-debug-attach').disabled, true);
  assert.match(get('build-debug-launch-icon').className, /debug-pause/);
  f.receive({ ...state, activeAction: 'debugAttach', busy: true, running: true });
  assert.equal(get('build-run').disabled, true);
  assert.equal(get('build-debug-launch').disabled, true);
  assert.equal(get('build-debug-attach').disabled, false);
  assert.equal(get('build-debug-attach-image').hidden, true);
  assert.equal(get('build-debug-attach-icon').hidden, false);
  assert.equal(get('build-debug-attach-icon').className, 'codicon codicon-debug-pause');
  assert.equal(get('build-wifi').onclick, undefined);
  assert.equal(f.sent.some(message => message.type === 'pairDevice'), false);
  f.receive({ type: 'error', text: 'ADB timeout' });
  assert.equal(get('build-status').textContent, 'ADB timeout');
  assert.equal(get('build-status').classList?.failed, undefined);
  f.receive({ ...state, activeAction: 'run', busy: true, gradleLoading: false, deviceLoading: false, status: 'Starting Android debugger' });
  assert.equal(get('build-project-loading').hidden, true);
  assert.equal(get('build-target-loading').hidden, true);
  assert.equal(get('build-refresh').disabled, false);
  f.receive({ ...state, activeAction: 'run', busy: true, gradleLoading: true, deviceLoading: false, status: 'Gradle :app:installDebug' });
  assert.equal(get('build-project-loading').hidden, false);
  assert.equal(get('build-target-loading').hidden, false);
  assert.equal(get('build-device-loading').hidden, true);
  assert.match(get('build-run-icon').className, /debug-pause/);
  assert.equal(get('build-run').disabled, false);
  assert.equal(get('build-target').disabled, true);
  assert.equal(get('build-logcat').disabled, false);
  get('build-run').onclick();
  assert.equal(f.sent.at(-1).action, 'stop');
  f.receive({ ...state, activeAction: 'run', busy: false, running: true });
  assert.match(get('build-run-icon').className, /debug-pause/);
  get('build-run').onclick();
  assert.equal(f.sent.at(-1).action, 'stop');
  f.receive({ ...state, error: 'Build failed' });
  for (const id of ['build-project-loading', 'build-target-loading', 'build-device-loading']) assert.equal(get(id).hidden, true);
  assert.equal(get('build-status').textContent, 'Build failed');
  f.receive({ type: 'devices', serial: undefined });
  assert.equal(get('build-logcat').disabled, false);
  get('build-logcat').onclick(); assert.equal(f.sent.at(-1).type, 'logcat');
  f.receive({ type: 'buildState', targets: [], projects: [], busy: false });
  assert.equal(get('build-target').children[1].textContent, 'No Android variants');
  assert.equal(get('build-run').disabled, true);
  f.receive({ ...state, target: ':app:Release', targetVariant: 'release' });
  assert.equal(get('build-debug-mode').disabled, true);
  assert.equal(get('build-debug-launch').disabled, true);
  assert.equal(get('build-debug-attach').disabled, true);
});

/** 功能点：停止中的按钮状态；受影响对象：共享构建栏；复现路径：Starting转为资源清理快照；测试范围：无设备、重复停止及禁止新启动；执行入口：本文件及真实浏览器回归；预期结果：停止按钮始终可用且只发送stop；判据：按钮和消息断言全部通过。 */
test('stopping state keeps only stop available without restoring running status', () => {
  for (const logcat of [false, true]) {
    const f = fixture(true, logcat);
    f.receive({ type: 'buildState', activeAction: logcat ? undefined : 'debugLaunch', busy: false, running: false, stopping: true, projects: [], targets: [], targetVariant: 'Debug', status: 'Stopping; resources are being released' });
    assert.equal(f.get('build-run').disabled, !logcat);
    assert.equal(f.get('build-run')['aria-label'], logcat ? 'Stop task or app' : 'Run app');
    assert.equal(f.get('build-run-icon').className, logcat ? 'codicon codicon-debug-pause' : 'codicon codicon-play');
    if (logcat) {
      assert.equal(f.get('build-run-mode').disabled, true);
      f.get('build-run').onclick(); f.get('build-run').onclick();
    } else {
      assert.equal(f.get('build-debug-mode').disabled, true);
      assert.equal(f.get('build-debug-launch').disabled, false);
      assert.equal(f.get('build-debug-attach').disabled, true);
      assert.equal(f.get('build-debug-launch-icon').className, 'codicon codicon-debug-pause');
      f.get('build-debug-launch').onclick(); f.get('build-debug-launch').onclick();
    }
    assert.deepEqual(f.sent.slice(-2).map(message => message.action), ['stop', 'stop']);
  }
});

// 缓存内容回显不代表真实查询完成；busy快照持续转圈并锁定操作，只有正式结果才解除loading。
test('build panel displays cached variants without ending the real refresh loading state', () => {
  const f = fixture();
  const cached = { type: 'buildState', projects: [{ id: 'root', label: 'Cached project' }], project: 'root',
    targets: [{ id: ':app:DemoDebug', label: 'app | DemoDebug' }], target: ':app:DemoDebug', busy: true, status: 'Discovering Gradle tasks' };
  for (let i = 0; i < 2; i++) {
    f.receive(cached);
    assert.equal(f.get('build-project').children[1].textContent, 'Cached project');
    assert.equal(f.get('build-target').value, ':app:DemoDebug');
    for (const id of ['build-project-loading', 'build-target-loading']) assert.equal(f.get(id).hidden, false);
    for (const id of ['build-project', 'build-target', 'build-build', 'build-install']) assert.equal(f.get(id).disabled, true);
    assert.equal(f.get('build-status').textContent, 'Discovering Gradle tasks');
  }
  f.receive({ ...cached, busy: false, targets: [{ id: ':app:PaidDebug', label: 'app | PaidDebug' }], target: ':app:PaidDebug', status: 'Ready' });
  assert.equal(f.get('build-target').value, ':app:PaidDebug');
  for (const id of ['build-project-loading', 'build-target-loading']) assert.equal(f.get(id).hidden, true);
  assert.equal(f.get('build-build').disabled, false);
  f.receive({ ...cached, busy: false, targets: [], target: '', status: 'Failed', error: 'Gradle refresh failed' });
  assert.equal(f.get('build-target-loading').hidden, true);
  assert.equal(f.get('build-status').textContent, 'Gradle refresh failed');
});

// npm test：Logcat 仅有模式和启停，删除控件必须不存在；严格断言共享状态回显、禁用、失败恢复和动作消息。
test('Logcat build panel shares controls without Device Tools-only nodes', () => {
  const f = fixture(true, true), get = f.get;
  assert.deepEqual(f.sent.map(m => m.action), ['sync']);
  const state = { type: 'buildState', projects: [{ id: 'root', label: '<Root>' }], project: 'root', targets: [{ id: ':app:Debug', label: 'app | Debug' }], target: ':app:Debug', runMode: 'debug-0', runModes: [{ id: 'run', label: 'app | Debug', action: 'run' }, { id: 'debug-0', label: 'Native', action: 'debug' }], busy: false, running: false, status: 'Ready' };
  f.receive(state);
  assert.equal(get('build-run-mode').value, 'debug-0');
  assert.equal(get('build-run').disabled, true);
  f.receive({ type: 'devices', serial: 'phone' });
  assert.equal(get('build-run').disabled, false);
  assert.equal(get('build-run-icon').className, 'codicon codicon-debug-alt');
  get('build-run').onclick(); assert.equal(f.sent.at(-1).action, 'run');
  for (const phase of [{ busy: true }, { running: true }]) {
    f.receive({ ...state, ...phase });
    assert.equal(get('build-run-mode').disabled, true);
    assert.equal(get('build-run-icon').className, 'codicon codicon-debug-pause');
    get('build-run').onclick(); assert.equal(f.sent.at(-1).action, 'stop');
  }
  f.receive({ ...state, status: 'Stopped', error: 'Gradle failed' });
  assert.equal(get('build-run-mode')?.disabled ?? false, false);
  assert.equal(get('build-run-icon').className, 'codicon codicon-debug-alt');
  f.receive({ type: 'buildState', targets: [], projects: [], busy: false });
  assert.equal(get('build-run').disabled, true);
  for (const id of ['build-project', 'build-target', 'build-status', 'build-build', 'build-install', 'build-refresh', 'build-output']) assert.equal(get(id).onclick, undefined);
});

// npm test：真实Logcat桥接带当前设备，异步错误交宿主；重建视图仍由脚本主动sync。
test('Logcat build bridge forwards current serial and exposes failures', async () => {
  const module = { exports: {} }, calls = [], errors = [];
  const vscode = { Uri: { file: p => p, joinPath: (...p) => p.join('/') }, window: { showErrorMessage: e => errors.push(e) } };
  const source = fs.readFileSync(path.join(__dirname, '../src/logcat.ts'), 'utf8');
  const deps = { vscode, './sdk': {}, './deviceExplorerProcesses': {}, './logcatParser': {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => Object.hasOwn(deps, id) ? deps[id] : require(id) });
  const provider = new module.exports.LogcatView('', undefined, async (message, serial) => { calls.push([message.action, serial]); if (message.action === 'run') throw new Error('build failed'); });
  provider.serial = 'phone';
  for (let repeat = 0; repeat < 2; repeat++) {
    let receive;
    const messages = [], webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => messages.push(m), onDidReceiveMessage: fn => { receive = fn; } };
    provider.resolveWebviewView({ webview, onDidDispose() {}, onDidChangeVisibility() {} });
    for (const action of ['sync', 'project', 'target', 'runMode', 'stop']) { await receive({ type: 'buildPanel', action }); assert.deepEqual(calls.at(-1), [action, 'phone']); }
    await receive({ type: 'buildPanel', action: 'run' }); assert.match(errors.at(-1), /build failed/);
    provider.publishBuildState({ type: 'buildState', runMode: 'debug-0', running: true });
    assert.equal(messages.at(-1).running, true);
    for (const id of ['build-run-mode', 'build-run']) assert.ok(webview.html.includes('id="' + id + '"'));
    for (const id of ['build-project', 'build-target', 'build-build', 'build-install', 'build-refresh', 'build-output', 'build-status', 'build-root-count', 'build-progress']) assert.equal(webview.html.includes('id="' + id + '"'), false, id);
    assert.ok(webview.html.indexOf('id="dev"') < webview.html.indexOf('id="logcat-build"'));
    assert.ok(webview.html.indexOf('id="logcat-build"') < webview.html.indexOf('id="fmt"'));
    assert.ok(webview.html.indexOf('build-panel.js') < webview.html.indexOf("logcat/main.js"));
  }
});

// npm test：真实模板断言构建栏仅七项且以Logcat结尾；保留设备视图、配对及构建宿主接线。
test('build panel bridge routes selected serial and publishes snapshots', async () => {
  const module = { exports: {} }, calls = [];
  const vscode = { Uri: { file: p => p, joinPath: (...p) => p.join('/') }, commands: { executeCommand: (...args) => { calls.push(args); } } };
  const deps = { vscode, './sdk': {}, './emulatorGrpc': {}, './scrcpy': {}, './skin': {} };
  const source = fs.readFileSync(path.join(__dirname, '../src/runningDevices.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, process, Buffer, require: id => Object.hasOwn(deps, id) ? deps[id] : require(id) });
  const view = new module.exports.RunningDeviceView('', async (m, serial) => { calls.push([m.action, serial]); });
  let receive;
  const webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => calls.push(m), onDidReceiveMessage: fn => { receive = fn; } };
  view.icons = () => ({});
  view.resolveWebviewView({ webview, onDidDispose() {}, onDidChangeVisibility() {} });
  view.serial = 'phone';
  await receive({ type: 'buildPanel', action: 'install' });
  assert.deepEqual(calls.at(-1), ['install', 'phone']);
  await receive({ type: 'pairDevice' });
  assert.equal(calls.at(-1)[0], 'android-ide.pairDevice');
  view.publishBuildState({ type: 'buildState', status: 'Ready' });
  assert.equal(calls.at(-1).status, 'Ready');
  for (const id of ['build-project', 'build-target', 'build-run', 'build-install', 'build-status', 'build-project-loading', 'build-target-loading', 'build-device-loading']) assert.ok(webview.html.includes('id="' + id + '"'));
  assert.ok(webview.html.includes('build-panel.js'));
  const output = webview.html.indexOf('id="build-output"'), logcat = webview.html.indexOf('id="build-logcat"'), mirror = webview.html.indexOf('id="build-mirror"');
  assert.ok(mirror < output && output < logcat);
  const deviceRow = webview.html.slice(webview.html.indexOf('<div class="build-device-row">'), webview.html.indexOf('<div class="build-actions">'));
  const actionRow = webview.html.slice(webview.html.indexOf('<div class="build-actions">'), webview.html.indexOf('<div class="build-status"'));
  assert.ok(deviceRow.indexOf('<selectedcontent></selectedcontent>') < deviceRow.indexOf('id="build-device-loading"'));
  const projectRow = webview.html.slice(webview.html.indexOf('<div class="build-project-row">'), webview.html.indexOf('<div class="build-surface">'));
  const targetRow = webview.html.slice(webview.html.indexOf('<div class="build-target-row">'), webview.html.indexOf('<div class="build-device-row">'));
  assert.ok(projectRow.indexOf('<selectedcontent></selectedcontent>') < projectRow.indexOf('id="build-project-loading"'));
  assert.ok(targetRow.indexOf('<selectedcontent></selectedcontent>') < targetRow.indexOf('id="build-target-loading"'));
  assert.ok(deviceRow.indexOf('id="dev"') < deviceRow.indexOf('id="build-mirror"'));
  for (const id of ['build-mirror', 'build-explorer', 'build-processes']) {
    assert.equal(deviceRow.split('id="' + id + '"').length, 2);
    assert.equal(actionRow.includes('id="' + id + '"'), false);
  }
  assert.equal(webview.html.includes('id="build-wifi"'), false);
  assert.equal(js.includes("get('build-wifi')"), false);
  assert.ok(css.includes('body.mirror-hidden #wrap'));
  assert.ok(css.includes('repeat(5,minmax(16px,26px))'));
  assert.ok(targetRow.includes('id="build-target"'));
  assert.ok(targetRow.includes('id="build-run"'));
  assert.ok(targetRow.includes('id="build-debug-mode"'));
  assert.ok(targetRow.includes('value="dual">Dual (Jvm + Native)'));
  assert.ok(targetRow.includes('value="jvm">Jvm Only'));
  assert.ok(targetRow.includes('value="native">Native Only'));
  assert.ok(targetRow.includes('class="build-debug-actions-separator"'));
  assert.ok(targetRow.includes('id="build-debug-launch-icon" class="codicon codicon-debug"'));
  assert.ok(targetRow.includes('id="build-debug-attach-image" class="build-debug-attach-image"'));
  const attachSvg = fs.readFileSync(path.join(__dirname, '../media/icons/debug-attach.svg'), 'utf8');
  assert.match(attachSvg, /viewBox="4 3 32 32"/);
  assert.match(attachSvg, /fill="currentColor"/);
  assert.match(attachSvg, /<path fill-opacity=/);
  assert.doesNotMatch(attachSvg, /<image|base64|<rect/);
  const buttons = [...actionRow.matchAll(/<button id="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(buttons, ['build-build', 'build-install', 'build-refresh', 'build-output', 'build-logcat']);
  assert.equal(webview.html.includes('build-profiler'), false);
  assert.ok(webview.html.includes('class="build-view-separator"'));
  assert.ok(webview.html.includes('class="build-view-modes"'));
  assert.ok(webview.html.includes('id="build-explorer"'));
  assert.ok(webview.html.indexOf('build-panel.css') > webview.html.indexOf('</style>'));
  assert.ok(css.includes('min-width:0'));
  assert.ok(css.includes('@media(max-width:260px)'));
});
// 执行真实activate/deactivate；保留构建双向接线，核对注册参数、延迟包读取与异步释放。
test('build panel integration owns controller and connects both directions', async () => {
  const calls = [], commandNames = [], module = { exports: {} }, subscriptions = [];
  let running, build, logcat, finishDisposal;
  class Running { constructor(ext, action) { running = this; this.action = action; } publishBuildState(m) { calls.push(m); } }
  // 模拟当前Gradle包信息，供调试注册按工作区延迟读取；本用例断言调用时序。
  class Build { constructor(post, ext, cache) { build = this; this.post = post; this.cache = cache; } async initialize() { calls.push(['initialize']); } async handle(m, serial) { calls.push([m.action, serial]); } currentApplicationId() { return this.applicationId; } currentNativeDebugMetadata(workspaceRoot) { calls.push(['selected-package', workspaceRoot]); if (this.metadataError) throw this.metadataError; return this.applicationId ? { packageName: this.applicationId } : undefined; } dispose() {} }
  const jvmRegistrations = [], debuggingContexts = [], packageResolvers = [];
  const extensionContext = { extensionPath: 'extension-root', subscriptions, workspaceState: { get() {}, async update() {} } };
  // 返回可控释放结果；停用必须调用返回对象并等待其完成，不启动调试引擎。
  const debugging = { dispose() { calls.push(['dispose-debugging', this]); return new Promise(resolve => { finishDisposal = resolve; }); } };
  const vscode = { workspace: { getConfiguration: () => ({ get: (key, fallback) => fallback, inspect: () => undefined }), onDidChangeConfiguration: () => ({ dispose() {} }) }, commands: { registerCommand(name) { commandNames.push(name); } }, window: { registerWebviewViewProvider() {} } };
  Object.assign(vscode.workspace, { findFiles: async () => [], onDidCreateFiles: () => ({ dispose() {} }), onDidDeleteFiles: () => ({ dispose() {} }), onDidRenameFiles: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }) });
  vscode.commands.executeCommand = async () => {};
  const deps = { './deviceExplorer': { DeviceExplorerController: class { async setContext() {} async handle() {} async dispose() {} } }, vscode, './androidBuild': { AndroidBuildController: Build }, './runningDevices': { RunningDeviceView: Running }, './deviceManager': { registerDeviceManager() {} }, './logcat': { LogcatView: class { constructor(ext, selection, action) { logcat = this; this.action = action; } publishBuildState(message) { this.message = message; } } }, './extendedControls': {}, './android-debugger/debugging': { registerAndroidDebugging: (context, selectedPackage) => { debuggingContexts.push(context); packageResolvers.push(selectedPackage); return debugging; } }, './android-debugger/jvm-debugger/adapter': { registerJvmDebugger: context => { jvmRegistrations.push(context); } }, './gradleJavaHome': { ensureGradleJavaHome: async () => {} } };
  const source = fs.readFileSync(path.join(__dirname, '../src/extension.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => id === './runtimeContext' ? require('./runtime-context-loader.cjs')() : deps[id] });
  module.exports.activate(extensionContext);
  assert.ok(subscriptions.includes(build));
  assert.equal(build.cache, extensionContext.workspaceState);
  assert.deepEqual(calls.filter(call => call[0] === 'initialize'), [['initialize']]);
  assert.equal(commandNames.includes('android-ide.openProfiler'), false);
  assert.ok(commandNames.includes('android-ide.showLogcat'));

  // 扩展只调用两个注册边界；公开配置与引擎工厂由调试模块自行管理。
  assert.deepEqual(debuggingContexts, [extensionContext]);
  assert.deepEqual(jvmRegistrations, [extensionContext]);
  assert.equal(packageResolvers.length, 1);
  assert.equal(typeof packageResolvers[0], 'function');
  assert.equal(calls.some(call => call[0] === 'selected-package'), false);
  build.applicationId = 'com.selected.gradle';
  assert.deepEqual(packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), { packageName: 'com.selected.gradle' });
  assert.deepEqual(calls.at(-1), ['selected-package', 'workspace-root']);
  build.applicationId = 'com.other.gradle';
  assert.deepEqual(packageResolvers[0]({ uri: { fsPath: 'other-root' } }), { packageName: 'com.other.gradle' });
  assert.deepEqual(calls.at(-1), ['selected-package', 'other-root']);
  const reads = calls.filter(call => call[0] === 'selected-package').length;
  assert.equal(packageResolvers[0](undefined), undefined);
  assert.equal(calls.filter(call => call[0] === 'selected-package').length, reads);
  build.applicationId = undefined;
  assert.equal(packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), undefined);
  build.metadataError = new Error('metadata unavailable');
  assert.throws(() => packageResolvers[0]({ uri: { fsPath: 'workspace-root' } }), error => error === build.metadataError);
  await running.action({ action: 'build' }, 'phone');
  assert.deepEqual(calls.at(-1), ['build', 'phone']);
  for (const side of [running, logcat]) {
    for (const [action, value] of [['target', ':app:Release'], ['runMode', 'debug-2'], ['run', 'debug-2'], ['stop', undefined], ['sync', undefined]]) {
      await side.action({ type: 'buildPanel', action, value }, 'phone');
      assert.deepEqual(calls.at(-1), [action, 'phone']);
      build.post({ type: 'buildState', target: ':app:Release', runMode: 'debug-2', busy: action === 'run', running: action === 'run', status: action });
      assert.equal(calls.at(-1).status, action);
      assert.equal(logcat.message, calls.at(-1));
    }
  }
  let deactivated = false;
  const closing = module.exports.deactivate().then(() => { deactivated = true; });
  assert.deepEqual(calls.at(-1), ['dispose-debugging', debugging]);
  await Promise.resolve();
  assert.equal(deactivated, false);
  finishDisposal();
  await closing;
  assert.equal(deactivated, true);
  await module.exports.deactivate();
  assert.equal(calls.filter(call => call[0] === 'dispose-debugging').length, 1);
});
// npm test：脚本尚未收到宿主消息时使用页面初始配置，隐藏状态不会在初始化期间错误显示选中。
test('build panel initial mirror state reflects restored markup before messages', () => {
  const f = fixture(false);
  assert.equal(f.get('build-mirror')['aria-pressed'], 'false');
  assert.equal(f.get('build-mirror').title, 'Show mirroring');
  assert.equal(f.sent.at(-1).type, 'getMirrorVisibility');
  f.receive({ type: 'mirrorVisibility', visible: true });
  assert.equal(f.get('build-mirror')['aria-pressed'], 'true');
});
