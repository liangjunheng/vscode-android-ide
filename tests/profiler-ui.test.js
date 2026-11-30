/**
 * 功能点：底部 Profiler 视图的四张占位任务卡片。
 * 受影响对象：Profiler 清单、registerProfiler、renderProfiler、Webview 脚本、样式及本地 SVG。
 * 复现路径：Node>=22；加载实际扩展模块，在无设备的宿主夹具中执行命令、呈现视图、触发四次点击并销毁视图。
 * 测试范围：两个入口顺序、资源/CSP、卡片内容、一次点击一次通知、无效消息、销毁释放；不测试真实性能采集。
 * 执行入口：npm test；定向入口 node --test tests/profiler-ui.test.js。
 * 预期结果：Profiler 在两个入口均早于 Logcat；点击四张卡片只弹出通知。
 * 判据：真实模块渲染的顺序、资源、消息和宿主调用与预期逐项相等。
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

// 功能：读取指定生产资源；输入仓库相对路径；输出 UTF-8 文件正文；验证：本文件全部用例。
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

// 功能：核对独立面板贡献、官方图标几何/配色和标题栏位置；验证：本文件定向入口。
test('Profiler sits directly before Logcat in both native entry points', () => {
  assert.deepEqual(manifest.contributes.viewsContainers.panel.map(item => item.id), ['androidProfiler', 'androidLogcat']);
  assert.deepEqual(manifest.contributes.views.androidProfiler, [{ type: 'webview', id: 'android-ide.profiler', name: 'Profiler' }]);
  const actions = manifest.contributes.menus['view/title'];
  const profiler = actions.findIndex(item => item.command === 'android-ide.showProfiler');
  assert.ok(profiler >= 0);
  assert.equal(actions[profiler].when, 'view == android-ide.runningDevice');
  assert.equal(actions[profiler + 1].command, 'android-ide.showLogcat');
  assert.ok(Number(actions[profiler].group.split('@')[1]) < Number(actions[profiler + 1].group.split('@')[1]));
  const icon = manifest.contributes.commands.find(item => item.command === 'android-ide.showProfiler').icon;
  assert.equal(icon, manifest.contributes.viewsContainers.panel[0].icon);
  assert.match(read(icon), /viewBox="0 0 22 22"/);
  assert.match(read(icon), /#3871E1/);
  for (const [, , , filename, color] of expected) {
    const svg = read('media/profiler/' + filename);
    assert.match(svg, /viewBox="0 0 48 48"/);
    assert.ok(svg.includes(color), filename);
  }
  assert.match(read('src/extension.ts'), /registerProfiler\(ctx\)/);
});

// 功能：执行真实注册、渲染和前端点击；输入宿主/DOM 夹具；输出通知、资源和释放断言。
// 验证：本文件定向入口；包含未声明任务、自带命令的无效消息，以及释放后不再接收消息。
test('Profiler renders four tasks and only posts a placeholder notification', async () => {
  const module = { exports: {} };
  const notifications = [], commands = [];
  let provider, show, receive, dispose;
  const vscode = {
    Uri: { joinPath: (...parts) => parts.join('/') },
    window: {
      registerWebviewViewProvider(id, value) { assert.equal(id, 'android-ide.profiler'); provider = value; return { dispose() {} }; },
      showInformationMessage(message) { notifications.push(message); },
    },
    commands: {
      registerCommand(id, callback) { assert.equal(id, 'android-ide.showProfiler'); show = callback; return { dispose() {} }; },
      executeCommand(...args) { commands.push(args); },
    },
  };
  const source = transformSync(read('src/profiler/profiler.ts'), { loader: 'ts', format: 'cjs' }).code;
  vm.runInNewContext(source, { module, exports: module.exports, require: id => { assert.equal(id, 'vscode'); return vscode; } });
  const subscriptions = [];
  module.exports.registerProfiler({ extensionUri: 'extension-root', subscriptions });
  assert.equal(subscriptions.length, 2);
  await show();
  assert.deepEqual(commands, [['android-ide.profiler.focus']]);
  const webview = {
    cspSource: 'https://test.invalid',
    asWebviewUri: uri => uri,
    onDidReceiveMessage(callback) { receive = callback; return { dispose() { receive = undefined; } }; },
  };
  provider.resolveWebviewView({ webview, onDidDispose(callback) { dispose = callback; } });
  assert.equal(webview.options.enableScripts, true);
  assert.deepEqual(Array.from(webview.options.localResourceRoots), ['extension-root/media/profiler']);
  assert.match(webview.html, /default-src 'none'; style-src https:\/\/test.invalid; script-src https:\/\/test.invalid; img-src https:\/\/test.invalid;/);
  assert.match(webview.html, /media\/profiler\/main\.css/);
  assert.match(webview.html, /media\/profiler\/main\.js/);
  const cards = [...webview.html.matchAll(/<button class="(task(?: selected)?)" type="button" data-task="([^"]+)">([\s\S]*?)<\/button>/g)];
  assert.equal((webview.html.match(/<button\b/g) || []).length, 4);
  assert.deepEqual(cards.map(card => card[2]), expected.map(task => task[0]));
  assert.deepEqual(cards.map(card => card[1]), ['task selected', 'task', 'task', 'task']);
  for (const [index, [, title, subtitle, filename]] of expected.entries()) {
    assert.ok(cards[index][3].includes(`width="60" height="60" src="extension-root/media/profiler/${filename}" alt=""`));
    assert.ok(cards[index][3].includes(`class="task-title">${title}</span>`));
    assert.equal(cards[index][3].includes('class="task-subtitle"'), Boolean(subtitle));
    if (subtitle) assert.ok(cards[index][3].includes(`class="task-subtitle">${subtitle}</span>`));
  }
  const sent = [];
  const buttons = cards.map(card => ({ dataset: { task: card[2] }, addEventListener(type, callback) { assert.equal(type, 'click'); this.click = callback; } }));
  vm.runInNewContext(read('media/profiler/main.js'), {
    acquireVsCodeApi: () => ({ postMessage(message) { sent.push([message.type, message.task]); receive(message); } }),
    document: { querySelectorAll(selector) { assert.equal(selector, '[data-task]'); return buttons; } },
  });
  assert.deepEqual(notifications, []);
  for (const button of buttons) button.click();
  assert.deepEqual(sent, expected.map(task => ['profilerTask', task[0]]));
  assert.deepEqual(notifications, Array(4).fill('Profiler 功能待实现'));
  for (const message of [null, 'profilerTask', { type: 'profilerTask' }, { type: 'profilerTask', task: 'unknown' }, { type: 'command', task: 'system-trace' }]) receive(message);
  assert.equal(notifications.length, 4);
  buttons[0].click();
  assert.equal(notifications.length, 5);
  assert.deepEqual(commands, [['android-ide.profiler.focus']]);
  dispose();
  assert.equal(receive, undefined);
});
