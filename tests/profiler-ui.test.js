/**
 * 功能点：Profiler 视图的四张卡片和 ART/simpleperf 真实任务准备区。
 * 受影响对象：Profiler 清单、registerProfiler、renderProfiler、Webview 消息白名单、会话状态和结果树资源。
 * 复现路径：Node>=22；加载实际扩展模块，在无设备宿主夹具中呈现视图，点击第三/第四卡片并发送刷新、Start/Stop 消息。
 * 测试范围：入口顺序、资源/CSP、四卡片、真实准备区域、设备/进程消息、Start/Stop、状态/错误/结果字段、无效消息和销毁释放；不模拟真实采集成功。
 * 执行入口：node --test tests/profiler-ui.test.js；全量入口为 npm test。
 * 预期结果：第三/第四卡片打开真实准备区域并调用会话控制器，页面不包含“功能待实现”；前两张卡片不触发伪造采集。
 * 判据：清单、HTML、白名单消息、状态结果和资源路径断言全部通过，且无 Logcat/Gradle/SDK 文件改动。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const manifest = require('../package.json');

const root = path.resolve(__dirname, '..');
const expected = [
  ['system-trace', 'Capture System Activities', 'System Trace', 'system-trace-large_dark.svg', '#DB5C5C'],
  ['live-telemetry', 'View Live Telemetry', '', 'live-view-large_dark.svg', '#C77D55'],
  ['method-recording', 'Find CPU Hotspots', 'Java/Kotlin Method<br>Recording', 'java-kotlin-method-trace-large_dark.svg', '#DB5C5C'],
  ['callstack-sample', 'Find CPU Hotspots', 'Callstack Sample', 'callstack-sample-large_dark.svg', '#DB5C5C'],
];

/** 功能：读取生产资源；输入仓库相对路径；输出 UTF-8 文本；验证：本文件所有资源断言。 */
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('Profiler sits directly before Logcat and keeps the four task resources', () => {
  assert.deepEqual(manifest.contributes.viewsContainers.panel.map(item => item.id), ['androidProfiler', 'androidLogcat']);
  assert.deepEqual(manifest.contributes.views.androidProfiler, [{ type: 'webview', id: 'android-ide.profiler', name: 'Profiler' }]);
  const actions = manifest.contributes.menus['view/title'];
  const profiler = actions.findIndex(item => item.command === 'android-ide.showProfiler');
  assert.ok(profiler >= 0);
  assert.equal(actions[profiler].when, 'view == android-ide.runningDevice');
  assert.equal(actions[profiler + 1].command, 'android-ide.showLogcat');
  assert.ok(Number(actions[profiler].group.split('@')[1]) < Number(actions[profiler + 1].group.split('@')[1]));
  assert.equal(manifest.contributes.viewsContainers.panel[0].icon, 'media/icons/profiler-light.svg');
  assert.equal(fs.existsSync(path.join(root, 'media/profiler/profiler.svg')), false);
  for (const [, , , filename, color] of expected) {
    const svg = read('media/profiler/' + filename);
    assert.match(svg, /viewBox="0 0 48 48"/);
    assert.ok(svg.includes(color), filename);
  }
  assert.match(read('src/extension.ts'), /registerProfiler\(ctx, running\)/);
});

/**
 * 功能点：Profiler 进程表的整行选中高亮。
 * 受影响对象：main.css 的进程行和包名按钮样式。
 * 复现路径：打开 Profiler，选中左栏应用并移入鼠标；测试直接读取生产 CSS。
 * 测试范围：选中、选中后悬停、包名按钮独立背景。
 * 执行入口：node --test tests/profiler-ui.test.js。
 * 预期结果：主题选中色应用于整行，包名按钮不单独着色或偏移。
 * 判据：行颜色取自 VS Code 列表选中变量，包名悬停透明且无单独选中样式。
 */
test('Profiler highlights the selected process row without a separate package background', () => {
  const css = read('media/profiler/main.css');
  assert.match(css, /\.process-row\[aria-selected="true"\],\s*\.process-row\[aria-selected="true"\]:hover\s*\{[^}]*background:\s*var\(--vscode-list-activeSelectionBackground\);[^}]*color:\s*var\(--vscode-list-activeSelectionForeground\);/);
  assert.match(css, /\.process-row button\s*\{[^}]*background:\s*transparent;/);
  assert.match(css, /\.process-row button:not\(:disabled\):hover\s*\{\s*background:\s*transparent;/);
  assert.doesNotMatch(css, /\.process-row\[aria-selected="true"\]\s+button/);
});

test('Profiler opens real ART/simpleperf preparation and reports session messages', async () => {
  const module = { exports: {} };
  const commands = [];
  let provider;
  let show;
  let receive;
  let dispose;
  const sessionCalls = [];
  class FakeSession {
    constructor(options) { sessionCalls.push(['construct', options]); this.options = options; }
    async listAvailableDevices() { sessionCalls.push(['devices']); return [{ serial: 'serial-A', state: 'device', name: 'Device A' }]; }
    async listProcesses(serial) { sessionCalls.push(['processes', serial]); return [{ serial, pid: 1234, name: 'com.example.app', packageName: 'com.example.app', manifestConfiguration: 'Debuggable' }]; }
    async start(...args) { sessionCalls.push(['start', ...args]); this.options.onState({ state: 'recording', mode: args[0], serial: args[1], pid: args[2], packageName: args[3] }); }
    async stop() { sessionCalls.push(['stop']); this.options.onState({ state: 'completed', mode: 'art', serial: 'serial-A', pid: 1234, packageName: 'com.example.app', result: { type: 'art', threads: [], trees: [{ name: 'root', fullName: 'root', start: 1, end: 2, children: [] }], samples: 1, lostSamples: 0, duration: 1 } }); }
    async cleanup() { sessionCalls.push(['cleanup']); }
  }
  const vscode = {
    Uri: { joinPath: (...parts) => parts.join('/') },
    window: {
      registerWebviewViewProvider(id, value) { assert.equal(id, 'android-ide.profiler'); provider = value; return { dispose() {} }; },
      showSaveDialog: async () => undefined,
    },
    commands: {
      registerCommand(id, callback) { assert.equal(id, 'android-ide.showProfiler'); show = callback; return { dispose() {} }; },
      executeCommand(...args) { commands.push(args); },
    },
  };
  const source = transformSync(read('src/profiler/profiler.ts'), { loader: 'ts', format: 'cjs' }).code;
  vm.runInNewContext(source, {
    module, exports: module.exports, AbortController, require: id => {
      if (id === 'vscode') return vscode;
      if (id === 'node:fs' || id === 'node:path') return require(id);
      if (id === 'node:fs/promises') return { copyFile: async () => {} };
      if (id === './profilerSession') return { ProfilerSessionController: FakeSession };
      if (id === './sourceNavigation') return { buildSourceRegistry: () => new Map(), jumpToProfilerSource: async () => {} };
      throw new Error(`unexpected require ${id}`);
    },
  });
  const subscriptions = [];
  const devices = [{ serial: 'serial-A', label: 'Device A', state: 'device' }, { serial: 'serial-B', label: 'Device B', state: 'device' }];
  let serial = 'serial-B';
  let loading = false;
  let onCatalog;
  const deviceSource = {
    deviceCatalog: () => ({ devices, serial, loading }),
    onDeviceCatalogChanged(listener) { onCatalog = listener; return { dispose() { onCatalog = undefined; } }; },
    async refreshDeviceCatalog() { sessionCalls.push(['devices']); loading = true; onCatalog(); loading = false; onCatalog(); },
    async select(device) { serial = device?.serial; onCatalog(); },
  };
  module.exports.registerProfiler({ extensionUri: { fsPath: root, toString: () => 'extension-root' }, subscriptions }, deviceSource);
  assert.equal(subscriptions.length, 2);
  await show();
  assert.deepEqual(commands, [['android-ide.profiler.focus']]);
  const posted = [];
  const webview = {
    cspSource: 'https://test.invalid',
    asWebviewUri: uri => uri,
    postMessage(message) { posted.push(message); return Promise.resolve(true); },
    onDidReceiveMessage(callback) { receive = callback; return { dispose() { receive = undefined; } }; },
  };
  provider.resolveWebviewView({ webview, onDidDispose(callback) { dispose = callback; } });
  assert.equal(webview.options.enableScripts, true);
  assert.deepEqual(Array.from(webview.options.localResourceRoots), ['extension-root/media']);
  assert.match(webview.html, /media\/dropdowns\.css/);
  assert.match(webview.html, /media\/device-selector\.js[^]*media\/profiler\/main\.js/);
  assert.doesNotMatch(webview.html, /media\/scrcpy\//);
  const sharedMarkup = read('media/device-selector.html').replace(/\{\{([\w-]+)\}\}/g, (_, name) => read(`media/icons/${name}.svg`));
  assert.ok(webview.html.includes(sharedMarkup));
  assert.match(webview.html, /<aside[^>]+class="process-panel"[\s\S]*id="dev"[\s\S]*id="process-list"[\s\S]*<\/aside>/);
  assert.match(webview.html, /<section[^>]+class="task-panel"[\s\S]*class="task-scroll"[\s\S]*<footer[^>]+class="controls"/);
  assert.match(webview.html, /profiler-home/);
  assert.match(webview.html, /process-panel/);
  assert.match(webview.html, /task-panel/);
  assert.match(webview.html, /id="process-list"/);
  assert.match(webview.html, /profiler-home/);
  assert.match(webview.html, /process-panel/);
  assert.match(webview.html, /task-panel/);
  assert.match(webview.html, /process-list/);
  assert.match(webview.html, /recording-origin/);
  assert.match(webview.html, /id="start"/);
  assert.match(webview.html, /id="stop"/);
  assert.doesNotMatch(webview.html, /功能待实现/);
  const cards = [...webview.html.matchAll(/data-task="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(cards, expected.map(task => task[0]));
  assert.match(read('media/profiler/main.js'), /profilerStart/);
  assert.match(read('media/profiler/main.js'), /profilerStop/);
  assert.match(read('media/profiler/main.js'), /lostSamples/);

  await receive({ type: 'profilerRefresh' });
  assert.equal(posted.findLast(message => message.type === 'devices').serial, 'serial-B');
  assert.equal(posted.filter(message => message.type === 'devices').length, 1);
  await receive({ type: 'select', serial: 'serial-A' });
  assert.equal(serial, 'serial-A');
  assert.equal(posted.filter(message => message.type === 'devices').length, 2);
  await receive({ type: 'profilerProcesses', serial: 'serial-A' });
  await receive({ type: 'profilerStart', task: 'method-recording', origin: 'running', serial: 'serial-A', pid: 1234, packageName: 'com.example.app' });
  await receive({ type: 'profilerStop' });
  assert.equal(sessionCalls[0][0], 'construct');
  assert.deepEqual(sessionCalls.filter(call => call[0] !== 'construct').map(call => call[0]), ['devices', 'processes', 'start', 'stop']);
  assert.equal(sessionCalls.find(call => call[0] === 'start')[1], 'art');
  assert.ok(posted.some(message => message.type === 'devices'));
  assert.ok(posted.some(message => message.type === 'profilerState' && message.snapshot.state === 'completed'));
  assert.match(JSON.stringify(posted), /root/);

  const catalogCount = posted.filter(message => message.type === 'devices').length;
  const beforeDiscover = posted.length;
  await receive({ type: 'discoverDevices' });
  assert.deepEqual(posted.slice(beforeDiscover).map(message => [message.type, message.loading]), [['deviceLoading', true], ['deviceLoading', false]]);
  assert.equal(posted.filter(message => message.type === 'devices').length, catalogCount);
  await deviceSource.select({ serial: 'serial-B' });
  assert.equal(posted.findLast(message => message.type === 'devices').serial, 'serial-B');
  await receive({ type: 'profilerStart', task: 'method-recording', origin: 'running', serial: 'serial-A', pid: 1234, packageName: 'com.example.app' });
  assert.equal(posted.at(-1).type, 'profilerError');
  assert.equal(sessionCalls.filter(call => call[0] === 'start').length, 1);
  await receive({ type: 'profilerProcesses', serial: 'serial-B' });
  await receive({ type: 'profilerStart', task: 'callstack-sample', origin: 'running', serial: 'serial-B', pid: 1234, packageName: 'com.example.app' });
  assert.deepEqual(sessionCalls.findLast(call => call[0] === 'start').slice(1, 4), ['simpleperf', 'serial-B', 1234]);
  await receive({ type: 'profilerStop' });
  await receive({ type: 'select', serial: '' });
  assert.equal(serial, undefined);
  assert.equal(posted.findLast(message => message.type === 'devices').serial, undefined);
  await receive(null);
  await receive({ type: 'command', task: 'method-recording' });
  assert.equal(sessionCalls.filter(call => call[0] === 'start').length, 2);
  dispose();
  assert.equal(receive, undefined);
  assert.equal(onCatalog, undefined);
});
