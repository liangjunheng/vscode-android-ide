/**
 * 功能点：真实投屏 Webview 的工具栏、导航、输入、传输和状态交互回归。
 * 受影响对象：src/scrcpy/mirrorController.ts 的视频背压、录屏进程、重启生命周期，src/runningDevices.ts 的宿主接线，media/scrcpy/main.js、main.css 及投屏图标。
 * 复现路径：Node>=22，转译真实投屏类并替换 VS Code、子进程和设备依赖，模拟 ACK 堵塞、录屏启动错误及设备切换。
 * 测试范围：视频端到端有序背压、所有 H.264 包保留与绘制确认、录屏错误清理及工具栏、布局、状态和交互回归；电源保留开口环，重启采用荣耀电源菜单的八向圆头短线，留空中心，与电源保持同线宽，保留原视口、主题配色和消息接线；分隔符位于重启与音量、音量与旋转、旋转与截图之间，录屏与更多之间不设分隔符。
 * 执行入口：node --test tests/mirror-interaction.test.js。
 * 预期结果：宿主和 socket 严格按 ACK 逐包推进，解码端不跳过增量帧；录屏错误可见且状态清理；两个图标清晰、等大、语义明确，既有交互保持不变。
 * 判据：所有状态、事件、所有权、视频消息、图标结构和交互断言均通过，否则不通过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../src/runningDevices.ts'), 'utf8');
const script = fs.readFileSync(path.join(__dirname, '../media/scrcpy/main.js'), 'utf8');
const mirrorCss = fs.readFileSync(path.join(__dirname, '../media/scrcpy/main.css'), 'utf8');
const restartDeviceIcon = fs.readFileSync(path.join(__dirname, '../media/scrcpy/restart-device.svg'), 'utf8');
const powerDeviceIcon = fs.readFileSync(path.join(__dirname, '../media/scrcpy/power.svg'), 'utf8');

// 功能：转译真实投屏类并创建 Webview 入口，保留生产图标加载，仅替换 VS Code 和设备依赖。
// 输入：生产源码、仓库中的 SVG 资源及模拟设备依赖，需要 Node>=22。
// 输出：真实页面、消息入口与 ADB 调用记录，供各交互断言执行。
// 验证：node --test tests/mirror-interaction.test.js。
function fixture(options = {}) {
  const calls = [], messages = [], errors = [], processes = [], module = { exports: {} };
  let receive, failure, packetHandler;
  const receives = [];
  const sdk = { adb: async (...args) => { calls.push(args); if (failure) throw failure; }, listDevices: async () => [{ serial: 'phone', state: 'device' }], grpcSupported: () => false, grpcPortFor: () => undefined, grpcTokenFor: () => undefined, adbPath: () => 'adb', sdkRoot: () => 'sdk', runBuffer: async () => Buffer.alloc(0) };
  const vscode = { Uri: { file: p => p, joinPath: (...p) => p.join('/') }, window: { showErrorMessage: message => errors.push(message) } };
  class Scrcpy {
    constructor(serial, jar, handlers) { packetHandler = handlers; this.connected = true; this.events = []; }
    async start() {}
    stop() {}
    touch(...args) { this.events.push(['touch', ...args]); }
    scroll(...args) { this.events.push(['scroll', ...args]); }
    key(...args) { this.events.push(['key', ...args]); }
    text(...args) { this.events.push(['text', ...args]); }
  }
  const dependencies = { vscode, './sdk': sdk, child_process: { spawn: () => { const proc = new EventEmitter(); processes.push(proc); return proc; } }, './scrcpy/emulatorGrpc': { grpcSupported: () => false, grpcPortFor: () => undefined }, './scrcpy/scrcpy': { ScrcpySession: Scrcpy, bundledJar: () => 'jar' }, './scrcpy/skin': { skinForAvd: () => undefined } };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, process, console, AbortController,
    require: id => id === './scrcpy/mirrorController' ? require('./mirror-controller-loader.cjs')(dependencies) : Object.hasOwn(dependencies, id) ? dependencies[id] : require(id),
  });
  const mirror = new module.exports.RunningDeviceView(path.join(__dirname, '..'));
  const webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage: m => options.postMessage ? options.postMessage(m, messages) : (messages.push(m), Promise.resolve(true)), onDidReceiveMessage: fn => { receive = fn; receives.push(fn); } };
  mirror.resolveWebviewView({ visible: true, webview, onDidChangeVisibility() {}, onDidDispose() {} });
  return { mirror, calls, messages, errors, processes, sdk, receives, webview, html: webview.html, receive: m => receive(m), fail: e => { failure = e; }, packet: (kind, data) => packetHandler.onPacket(kind, Buffer.from(data)) };
}

/// 功能点：投屏 Webview 外部资源接线。
/// 受影响对象：RunningDeviceView 的 CSP、资源根、CSS 顺序、图标注入及投屏与构建栏的脚本顺序。
/// 复现路径：Node>=22，生成实际 Webview HTML，解析其中的本地资源链接及内联图标。
/// 测试范围：正常资源可读、授权根覆盖、旧目录资源不再引用及共享构建脚本初始化顺序。
/// 执行入口：node --test tests/mirror-interaction.test.js。
/// 预期结果：投屏脚本、样式和空态图像都从新目录加载，且宿主在启动脚本前注入设备图标。
/// 判据：实际资源路径、授权根、CSP 和 HTML 中的加载次序均符合断言。
test('mirror webview loads its relocated assets and keeps build initialization order', () => {
  const { html, webview } = fixture();
  const root = path.join(__dirname, '..');
  const assets = ['main.css', 'main.js', 'devices-lineup-dark.png', 'devices-lineup-light.png'];
  const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
  for (const name of assets) {
    const asset = path.join(root, 'media/scrcpy', name);
    assert.equal(references.filter(uri => path.normalize(uri) === asset).length, 1, name);
    assert.ok(webview.options.localResourceRoots.some(dir => {
      const relative = path.relative(dir, asset);
      return relative && !path.isAbsolute(relative) && !relative.startsWith('..');
    }), name);
    const former = path.join(root, 'media/icons', name);
    assert.ok(!references.some(uri => path.normalize(uri) === former), name);
    assert.equal(fs.existsSync(former), false, name);
    assert.ok(fs.statSync(asset).size > 0, name);
  }
  assert.match(html, /style-src 'unsafe-inline' test:;[^\n]*script-src 'unsafe-inline' test:/);
  const positions = ['scrcpy/main.css', 'build-panel.css', 'const deviceIcons=', 'scrcpy/main.js', 'build-panel.js', 'initBuildPanel(send);']
    .map(fragment => html.replaceAll('\\', '/').indexOf(fragment));
  assert.ok(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])), positions.join(', '));
});

// 读取生产 CSS 的导航参数，供真实 layout 的 getComputedStyle 使用；避免测试仍模拟旧固定栏高。
function navigationStyle() {
  const values = Object.fromEntries(mirrorCss.match(/#navigation\{([^}]+)\}/)[1].split(';').filter(Boolean).map(d => { const i = d.indexOf(':'); return [d.slice(0, i), d.slice(i + 1)]; }));
  return { getPropertyValue: name => values[name] };
}

// 保留实际布局写入的图标大小，供窄窗、横竖屏和加载占位的断言读取。
function navigationElement() {
  const svgs = [{ style: {} }, { style: {} }, { style: {} }];
  return { style: { setProperty(name, value) { this[name] = value; } }, svgs, querySelectorAll: () => svgs };
}

// 按输出几何独立断言约束、比例、图标大小及上下 4px 留白；至少宽度或总高度必须贴合可用边界。
function assertNavigationFit(c, width, height, ratio) {
  const w = parseFloat(c.frame.style.width), h = parseFloat(c.frame.style.height);
  const icon = parseFloat(c.navigation.style['--nav-icon-size']);
  const W = Math.max(0, width - 16), H = Math.max(0, height - 8 - c.barEl.offsetHeight);
  assert.equal(c.stage.style.width, c.frame.style.width);
  assert.ok(Math.abs(icon - w * 0.064) < 0.001);
  assert.ok(c.navigation.svgs.every(svg => svg.style.width === `${icon}px` && svg.style.height === `${icon}px`));
  assert.ok(w >= 0 && w <= W + 0.001);
  assert.ok(h >= 0 && h + icon + 8 <= Math.max(H, 8) + 0.001);
  assert.ok(Math.abs(w - W) < 0.001 || Math.abs(h + icon + 8 - H) < 0.001);
  if (h) assert.ok(Math.abs(w / h - ratio) < 0.001);
  return { w, h, icon };
}

// 无设备/三种传输模式下调用真实消息入口，断言只对所选设备发送 WAKEUP，重复点击不使用电源切换，错误可见。
test('mirror wake routes idempotent wake independently of transport and reports failures', async () => {
  const f = fixture();
  await f.receive({ type: 'wake' });
  assert.equal(f.calls.length, 0);
  f.mirror.serial = 'selected-phone';
  for (const mode of ['emulator', 'scrcpy', 'screencap']) {
    f.mirror.mirrorController.emu = mode === 'emulator' ? {} : undefined;
    f.mirror.mirrorController.session = mode === 'scrcpy' ? {} : undefined;
    await f.receive({ type: 'wake' });
    await f.receive({ type: 'wake' });
  }
  assert.equal(f.calls.length, 6);
  for (const call of f.calls) assert.deepEqual(call, ['selected-phone', 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
  f.fail(new Error('device offline'));
  await f.receive({ type: 'wake' });
  assert.equal(f.messages.at(-1).type, 'error');
  assert.equal(f.messages.at(-1).text, 'device offline');
});

// 嵌入式scrcpy的触摸、滚轮、按键和文本消息必须统一进入当前session，不能落入截图ADB分支。
test('embedded scrcpy input events dispatch to the active session', async () => {
  const f = fixture(), events = [];
  f.mirror.serial = 'phone';
  f.mirror.mirrorController.session = {
    touch: (...args) => events.push(['touch', ...args]),
    scroll: (...args) => events.push(['scroll', ...args]),
    key: (...args) => events.push(['key', ...args]),
    text: (...args) => events.push(['text', ...args]),
  };
  await f.receive({ type: 'touch', action: 2, x: 0.25, y: 0.5, w: 1000, h: 2000 });
  await f.receive({ type: 'scroll', x: 0.25, y: 0.5, v: -1, w: 1000, h: 2000 });
  await f.receive({ type: 'key', code: '3' });
  await f.receive({ type: 'text', text: 'abc' });
  assert.deepEqual(events, [
    ['touch', 2, 250, 1000, 1000, 2000],
    ['scroll', 250, 1000, 1000, 2000, -1],
    ['key', 3],
    ['text', 'abc'],
  ]);
});

// 旧Webview重建后继续发送的输入事件不得进入当前投屏session，避免事件错发到新设备。
test('stale webview events are ignored after the view is replaced', async () => {
  const f = fixture(), first = f.receives[0];
  const events = [];
  f.mirror.serial = 'phone';
  f.mirror.mirrorController.session = { touch: (...args) => events.push(args) };
  const webview = { cspSource: 'test:', asWebviewUri: p => p, postMessage() {}, onDidReceiveMessage: fn => f.receives.push(fn) };
  f.mirror.resolveWebviewView({ visible: true, webview, onDidChangeVisibility() {}, onDidDispose() {} });
  await first({ type: 'touch', action: 0, x: 0.5, y: 0.5, w: 100, h: 200 });
  assert.deepEqual(events, []);
});

/// 功能点：嵌入式 Scrcpy 视频包的有序端到端背压。
/// 受影响对象：MirrorController 的视频消息确认、ScrcpySession 的视频包顺序和 Webview 解码确认。
/// 复现路径：Node>=22，创建嵌入式 scrcpy 投屏，依次注入 config、key、delta 包，在每个 Webview ACK 前检查宿主处理任务。
/// 测试范围：ACK 前任务保持未完成、ACK 后继续，以及 config/key/delta 消息不被宿主替换。
/// 执行入口：node --test tests/mirror-interaction.test.js。
/// 预期结果：未收到 ACK 时不会交付下一个包，收到 ACK 后严格按输入顺序交付所有包。
/// 判据：消息顺序和每个 ACK 边界均符合预期，否则失败。
test('scrcpy video flow preserves packet order with end-to-end backpressure', async () => {
  const f = fixture();
  f.mirror.serial = 'phone';
  f.mirror.mirrorController.pickMode = () => 'scrcpy';
  await f.mirror.restart();
  await new Promise(resolve => setImmediate(resolve));
  f.messages.length = 0;

  for (const [kind, byte] of [['config', 1], ['key', 2], ['delta', 3], ['delta', 4]]) {
    let completed = false;
    const packet = Promise.resolve(f.packet(kind, [byte])).then(() => { completed = true; });
    await Promise.resolve();
    assert.equal(completed, false);
    assert.deepEqual(f.messages.map(m => [m.type, m.kind]), [
      ['video', 'config'],
      ...kind === 'config' ? [] : [['video', 'key'], ['video', 'delta'], ['video', 'delta']].slice(0, byte - 1),
    ]);
    await f.receive({ type: 'videoAck' });
    await packet;
    assert.equal(completed, true);
  }
});

// 功能：验证录屏进程错误归属，迟到退出不能清除新的录屏状态。
// 输入：两个录屏子进程及第一个进程的 error、迟到 exit。
// 输出：关闭录屏界面、显示错误，并保持第二个录屏的所有权。
// 验证：node --test tests/mirror-interaction.test.js。
test('recording spawn error clears its state and cannot clear a later recording', async () => {
  const f = fixture();
  await f.mirror.toggleRecording('phone');
  f.processes[0].emit('error', new Error('spawn failed'));
  assert.equal(f.mirror.mirrorController.rec, undefined);
  assert.equal(f.messages.at(-1).on, false);
  assert.match(f.errors[0], /spawn failed/);
  await f.mirror.toggleRecording('phone');
  f.processes[0].emit('exit');
  assert.equal(f.mirror.mirrorController.rec.proc, f.processes[1]);
  assert.equal(f.messages.at(-1).on, true);
});

// 执行生成页面的真实 bind/rel 函数；canvas 和 img 分别覆盖主键点击、拖动、右键和释放消息。
test('mirror wake preserves click and drag input in every rendering mode', () => {
  const input = script.slice(script.indexOf('const rel='), script.indexOf('bind(img);bind(cv);'));
  for (const mode of ['emulator', 'scrcpy', 'screencap']) {
    for (const tag of ['canvas', 'img']) {
      const sent = [];
      const el = { tag, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 400 }) };
      const context = { mode, target: el, fw: 1000, fh: 2000, requestAnimationFrame: f => { f(); return 1; }, cancelAnimationFrame: () => {}, send: m => sent.push(JSON.parse(JSON.stringify(m))) };
      vm.runInNewContext(input + ';this.bindElement=bind;', context);
      context.bindElement(el);
      const event = { button: 0, buttons: 1, clientX: 100, clientY: 200, preventDefault() {} };
      el.onmousedown({ ...event, button: 2 });
      el.onmouseup(event);
      assert.equal(sent.length, 0);
      el.onmousedown(event);
      el.onmouseup(event);
      assert.equal(sent[0].type, 'wake');
      if (mode === 'screencap') assert.deepEqual(sent[1], { type: 'tap', x: 0.5, y: 0.5 });
      else assert.deepEqual(sent.slice(1).map(m => [m.type, m.action, m.x, m.y, m.w, m.h]), [['touch', 0, 0.5, 0.5, 1000, 2000], ['touch', 1, 0.5, 0.5, 1000, 2000]]);
      sent.length = 0;
      el.onmousedown(event);
      el.onmousemove({ ...event, clientY: 300 });
      el.onmouseup({ ...event, clientY: 300 });
      assert.equal(sent.filter(m => m.type === 'wake').length, 1);
      if (mode === 'screencap') {
        assert.equal(sent[1].type, 'swipe');
        assert.equal(sent[1].y2, 0.75);
      } else assert.deepEqual(sent.slice(1).map(m => m.action), [0, 2, 1]);
    }
  }
});

// 从真实页面断言响应式图标与上下 4px 留白、上方图标不变，并验证画面与导航共用边界。
test('mirror layout keeps controls immediately above a top-centered screen', () => {
  const html = fixture().html;
  const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>')) + mirrorCss;
  // 当前样式为平面规则，按声明读取最终属性，避免只匹配到被后续声明覆盖的值。
  const rule = selector => Object.fromEntries(css.split('}').filter(s => s.slice(0, s.indexOf('{')).trim() === selector).flatMap(s => s.slice(s.indexOf('{') + 1).split(';').filter(Boolean).map(d => { const i = d.indexOf(':'); return [d.slice(0, i), d.slice(i + 1)]; })));
  assert.equal(rule('body').gap, '0');
  assert.equal(rule('#bar')['justify-content'], 'space-between');
  assert.equal(rule('#bar')['flex-wrap'], 'nowrap');
  assert.equal(rule('#bar').flex, 'none');
  assert.equal(rule('#bar').width, '100%');
  assert.equal(rule('#bar').padding, '6px 0');
  assert.equal(rule('#bar').height, '43px');
  assert.equal(rule('#bar button').flex, '0 1 30px');
  assert.equal(rule('#bar .tool-group').gap, '2px');
  assert.equal(rule('#bar .tool-group').flex, '0 1 auto');
  assert.equal(rule('#bar .sep').width, '1px');
  assert.equal(rule('#bar .sep').flex, 'none');
  assert.ok(2 * parseFloat(rule('#bar').gap) + parseFloat(rule('#bar .sep').width) > parseFloat(rule('#bar .tool-group').gap));
  assert.equal(rule('#bar button')['min-width'], '0');
  assert.equal(rule('#tabs').flex, 'none');
  assert.equal(rule('#wrap')['align-items'], 'flex-start');
  assert.equal(rule('#wrap')['justify-content'], 'center');
  assert.equal(rule('#wrap').padding, '0 8px 8px');
  assert.equal(rule('#screen,#cv')['object-position'], 'top center');
  assert.equal(rule('#stage')['flex-direction'], 'column');
  assert.equal(rule('#stage').gap, '0');
  assert.equal(rule('#navigation')['grid-template-columns'], 'repeat(3,minmax(0,1fr))');
  assert.equal(rule('#navigation').width, '100%');
  assert.equal(rule('#navigation').height, 'auto');
  assert.equal(rule('#navigation')['--nav-icon-ratio'], '0.064');
  assert.equal(parseFloat(rule('#navigation')['--nav-padding']), 6 * 2 / 3);
  assert.equal(rule('#navigation button').padding, 'var(--nav-padding) 0');
  assert.equal(rule('#navigation button svg').width, 'var(--nav-icon-size)');
  assert.equal(rule('#navigation button svg').height, 'var(--nav-icon-size)');
  assert.equal(rule('button svg').width, '20px');
  assert.equal(rule('button svg').height, '20px');
  assert.equal(rule('#navigation button').width, '100%');
  assert.ok(html.indexOf('id="wrap"') < html.indexOf('id="bar"'));
  assert.ok(html.indexOf('id="bar"') < html.indexOf('id="frame"'));
  const layout = script.slice(script.indexOf('function layout(){'), script.indexOf('let vpT;'));
  for (const [width, height] of [[320, 600], [1200, 900], [600, 240]]) {
    const style = { removeProperty() {}, setProperty() {} };
    const context = { wrapEl: { getBoundingClientRect: () => ({ width, height }) }, skin: null, frameOn: true, skinOn: false, fw: 100, fh: 200, stage: { style: {} }, barEl: { offsetHeight: 43 }, navigation: navigationElement(), getComputedStyle: navigationStyle, frame: { dataset: { state: 'live' }, style: {}, classList: { toggle() {} } }, cv: { width: 100, height: 200, style }, img: { style }, fg: {}, mode: 'emulator', devicePixelRatio: 1, place() {} };
    vm.runInNewContext(layout + ';this.runLayout=layout;', context);
    let result = context.runLayout();
    const plain = assertNavigationFit(context, width, height, 0.5);
    assert.equal(result.w, width - 16);
    assert.ok(Math.abs(result.h - (height - 8 - context.barEl.offsetHeight - 8 - plain.icon)) < 0.001);
    context.skin = { lw: 200, lh: 400, dx: 10, dy: 20, dw: 180, dh: 360, radius: 8 };
    result = context.runLayout();
    const skinned = assertNavigationFit(context, width, height, 0.5);
    assert.ok(Math.abs(result.w - skinned.w * 0.9) < 0.001);
    assert.ok(Math.abs(result.h - skinned.h * 0.9) < 0.001);
    context.frameOn = false;
    context.runLayout();
    assertNavigationFit(context, width, height, 0.5);
  }
});

// 从真实页面提取导航和既有按键绑定，断言三键只出现在画面后、无重复，且发送正确 Android 键码。
test('mirror navigation sits below the frame and retains key commands', async () => {
  const f = fixture(), html = f.html;
  const top = html.slice(html.indexOf('<div id="bar">'), html.indexOf('<div id="frame"'));
  const nav = html.slice(html.indexOf('<div id="navigation"'), html.indexOf('<div id="msg">'));
  const buttons = Array.from(nav.matchAll(/<button data-k="(\d+)"/g), m => ({ dataset: { k: m[1] } }));
  assert.deepEqual(buttons.map(b => b.dataset.k), ['4', '3', '187']);
  for (const b of buttons) {
    assert.ok(!top.includes('data-k="' + b.dataset.k + '"'));
    assert.equal(html.split('data-k="' + b.dataset.k + '"').length - 1, 1);
  }
  assert.match(html, /id="fg"[^>]*><\/div><div id="navigation"/);
  const sent = [];
  const binding = script.split('\n').find(line => line.startsWith("document.querySelectorAll('[data-k]')"));
  vm.runInNewContext(binding, { document: { querySelectorAll: () => buttons }, send: m => sent.push(m) });
  buttons.forEach(b => b.onclick());
  assert.deepEqual(sent.map(m => [m.type, m.code]), [['key', '4'], ['key', '3'], ['key', '187']]);
  f.mirror.serial = 'phone';
  for (const message of sent) await f.receive(message);
  assert.deepEqual(f.calls, ['4', '3', '187'].map(code => ['phone', 'shell', 'input', 'keyevent', code]));
  f.mirror.mirrorController.emu = {};
  for (const message of sent) await f.receive(message);
  assert.equal(f.calls.length, 6);
  f.mirror.mirrorController.emu = undefined;
  const keys = [];
  f.mirror.mirrorController.session = { key: code => keys.push(code) };
  for (const message of sent) await f.receive(message);
  assert.deepEqual(keys, [4, 3, 187]);
});

// 执行三个真实帧入口，验证画面尺寸改变及方向切换都会同步布局，而非等窗口缩放后才更新导航。
test('mirror navigation frame updates follow emulator, video and screenshot dimensions', () => {
  let layouts = 0, viewports = 0, output, listener;
  const context = {
    fw: 0, fh: 0, cv: { width: 0, height: 0 }, img: {}, msg: {}, decoder: undefined, videoAckPending: true, setPresentation() {},
    ctx: { putImageData() {}, drawImage() {} }, layout: () => layouts++, sendVp: () => viewports++, send() {},
    ImageData: class {}, VideoDecoder: class { constructor(options) { output = options.output; } },
    addEventListener: (event, fn) => { listener = fn; },
  };
  vm.runInNewContext(script.slice(script.indexOf('function onRgba(m){'), script.indexOf("addEventListener('message',")) + ';this.rgba=onRgba;', context);
  context.rgba({ w: 2, h: 4, data: new Uint8Array(32) });
  assert.equal(layouts, 1);
  context.rgba({ w: 4, h: 2, data: new Uint8Array(32) });
  assert.equal(layouts, 2);
  assert.equal(viewports, 1);
  context.rgba({ w: 4, h: 2, data: new Uint8Array(32) });
  assert.equal(layouts, 2);
  vm.runInNewContext('let videoAckPending=true;' + script.slice(script.indexOf('function newDecoder(){'), script.indexOf('function onConfig(d){')) + ';newDecoder();', context);
  output({ displayWidth: 8, displayHeight: 4, close() {} });
  assert.equal(context.fw, 8);
  assert.equal(layouts, 3);
  vm.runInNewContext(script.slice(script.indexOf("addEventListener('message',"), script.indexOf("send({type:'ready'});")), context);
  listener({ data: { type: 'frame', w: 3, h: 6, data: 'png' } });
  assert.equal(context.fw, 3);
  assert.equal(context.fh, 6);
  assert.equal(context.img.src, 'data:image/png;base64,png');
  assert.equal(layouts, 4);
});


// 真实布局在每种模式和横竖屏下保留导航高度，极小容器不产生负尺寸，皮肤关闭后恢复帧比例。
test('mirror navigation shares exact screen width across rotations and small viewports', () => {
  const layout = script.slice(script.indexOf('function layout(){'), script.indexOf('let vpT;'));
  for (const mode of ['emulator', 'scrcpy', 'screencap']) {
    for (const [width, height, fw, fh, skin] of [[320, 600, 1080, 2400, null], [600, 240, 2400, 1080, null], [100, 120, 1080, 2400, { lw: 200, lh: 400, dx: 10, dy: 20, dw: 180, dh: 360, radius: 8 }], [8, 20, 2400, 1080, null]]) {
      const style = { removeProperty() {}, setProperty() {} };
      const context = { wrapEl: { getBoundingClientRect: () => ({ width, height }) }, skin, frameOn: true, skinOn: false, fw, fh, frame: { dataset: { state: 'live' }, style: {}, classList: { toggle() {} } }, stage: { style: {} }, barEl: { offsetHeight: 43 }, navigation: navigationElement(), getComputedStyle: navigationStyle, cv: { style }, img: { style }, fg: {}, mode, place() {} };
      vm.runInNewContext(layout + ';this.runLayout=layout;', context);
      context.runLayout();
      assertNavigationFit(context, width, height, skin ? skin.lw / skin.lh : fw / fh);
      context.frameOn = false;
      context.runLayout();
      assertNavigationFit(context, width, height, fw / fh);
    }
  }
});


// 在 VM 中执行真实布局、状态函数和帧入口，返回可观察 DOM 与回调；仅替换浏览器绘图和宿主。
function loadingFixture() {
  const html = fixture().html;
  const nodes = { placeholder: { hidden: false }, 'placeholder-text': { textContent: '' } };
  const style = { removeProperty() {}, setProperty() {} };
  let output, listener, decoderInstance;
  const decoderState = { queue: 0, decoded: [] };
  const context = {
    document: { getElementById: id => nodes[id] },
    frame: { dataset: { state: 'loading' }, style: {}, classList: { toggle() {} } }, stage: { style: {} },
    barEl: { offsetHeight: 43 }, navigation: navigationElement(), getComputedStyle: navigationStyle, wrapEl: { getBoundingClientRect: () => ({ width: 800, height: 600 }) },
    skin: { lw: 200, lh: 400, dw: 180, dh: 360, dx: 10, dy: 20, radius: 8 }, frameOn: true, skinOn: false,
    fw: 0, fh: 0, cv: { width: 300, height: 150, style }, img: { style }, fg: {}, msg: {}, mode: 'emulator', videoAckPending: true,
    ctx: { putImageData() {}, drawImage() {} }, sent: [], send: m => context.sent.push(m), sendVp() {}, place() {},
    ImageData: class {}, EncodedVideoChunk: class { constructor(value) { Object.assign(this, value); } }, performance: { now: () => 1 }, decoder: undefined,
    VideoDecoder: class { constructor(options) { output = options.output; decoderInstance = this; this.state = 'unconfigured'; } configure() { this.state = 'configured'; } close() { this.state = 'closed'; } get decodeQueueSize() { return decoderState.queue; } decode(chunk) { decoderState.decoded.push(chunk); } },
    addEventListener: (event, fn) => { listener = fn; },
  };
  vm.createContext(context);
  vm.runInContext(script.slice(script.indexOf('function layout(){'), script.indexOf('let vpT;')), context);
  vm.runInContext(script.slice(script.indexOf('function setMode(m){'), script.indexOf("addEventListener('message',")), context);
  vm.runInContext(script.slice(script.indexOf('function newDecoder(){'), script.indexOf('function onConfig(d){')), context);
  vm.runInContext(script.slice(script.indexOf('function onConfig(d){'), script.indexOf('// ---- 设备输入')), context);
  vm.runInContext(script.slice(script.indexOf("addEventListener('message',"), script.indexOf("send({type:'ready'});")), context);
  return { html, context, nodes, output: f => output(f), message: m => listener({ data: m }), decoder: () => decoderInstance, decoderState };
}

// 加载占位须为黑底、居中图标/文案、1080x1920比例，已有皮肤和上次帧尺寸不得影响占位。
test('mirror loading placeholder is black, centered and fits 1080x1920', () => {
  const f = loadingFixture(), c = f.context;
  assert.match(f.html, /id="frame" data-state="loading"/);
  assert.match(f.html, /codicon-loading codicon-modifier-spin/);
  assert.match(f.html, /id="placeholder-text">正在加载\.\.\./);
  assert.match(mirrorCss, /#placeholder\{[^}]*background:#000/);
  assert.match(mirrorCss, /#placeholder\{[^}]*align-items:center;justify-content:center/);
  assert.match(mirrorCss, /#placeholder\[hidden\]\{display:none\}/);
  for (const mode of ['emulator', 'scrcpy', 'screencap']) {
    c.fw = 1080; c.fh = 2400;
    c.setMode(mode);
    assert.equal(c.frame.dataset.state, 'loading');
    assert.equal(f.nodes.placeholder.hidden, false);
    assert.equal(f.nodes['placeholder-text'].textContent, '正在加载...');
    assert.equal(c.fw, 0);
    assert.equal(c.fh, 0);
    assert.equal(c.skinOn, false);
    assert.equal(parseFloat(c.frame.style.width) / parseFloat(c.frame.style.height), 1080 / 1920);
    assert.equal(c.frame.style.width, c.stage.style.width);
    assertNavigationFit(c, 800, 600, 1080 / 1920);
  }
});

// 只有实际绘制/图片onload可退出占位；未加载及失败不能伪装首帧成功，重连恢复loading，正常首帧恢复皮肤与比例。
test('mirror loading ends on actual first frames and handles errors and reconnects', () => {
  const f = loadingFixture(), c = f.context;
  c.setMode('emulator');
  c.ctx.putImageData = () => assert.equal(c.frame.dataset.state, 'loading');
  c.onRgba({ w: 2, h: 4, data: new Uint8Array(32) });
  assert.equal(c.frame.dataset.state, 'live');
  assert.equal(f.nodes.placeholder.hidden, true);
  assert.equal(c.skinOn, true);
  c.setMode('scrcpy');
  c.newDecoder();
  c.ctx.drawImage = () => assert.equal(c.frame.dataset.state, 'loading');
  f.output({ displayWidth: 4, displayHeight: 2, close() {} });
  assert.equal(c.frame.dataset.state, 'live');
  assert.equal(c.skinOn, false);
  assert.equal(parseFloat(c.frame.style.width) / parseFloat(c.frame.style.height), 2);
  c.setMode('screencap');
  f.message({ type: 'frame', w: 4, h: 2, data: 'png' });
  assert.equal(c.frame.dataset.state, 'loading');
  c.img.onload();
  assert.equal(c.frame.dataset.state, 'live');
  assert.equal(f.nodes.placeholder.hidden, true);
  c.setMode('screencap');
  c.img.onerror();
  assert.equal(c.frame.dataset.state, 'error');
  assert.equal(f.nodes['placeholder-text'].textContent, '投屏画面加载失败');
  assert.equal(f.nodes.placeholder.hidden, false);
  c.setMode('emulator');
  f.message({ type: 'error', text: 'connection failed' });
  assert.equal(c.frame.dataset.state, 'error');
  assert.equal(f.nodes['placeholder-text'].textContent, 'connection failed');
  assert.match(mirrorCss, /#frame\[data-state="error"\] #placeholder \.codicon\{display:none\}/);
  c.setMode('emulator');
  assert.equal(c.frame.dataset.state, 'loading');
  assert.equal(f.nodes['placeholder-text'].textContent, '正在加载...');
  f.message({ type: 'loading' });
  assert.equal(c.frame.dataset.state, 'loading');
  assert.equal(f.nodes.placeholder.hidden, false);
});

/// 功能点：Webview 视频 ACK 的异常收束和单次结算。
/// 受影响对象：VideoDecoder configure/decode/output/error、Canvas 绘制、videoAck 发送和 Webview postMessage 失败。
/// 复现路径：Node>=22，模拟 configure/decode/drawImage 同步抛错、output/error 迟到及 postMessage Promise 拒绝。
/// 测试范围：每个输入最多一个 ACK，异常仍能释放宿主等待，消息发送失败不会让 socket 永久暂停。
/// 执行入口：node --test --test-name-pattern="video ACK" tests/mirror-interaction.test.js。
/// 预期结果：异常可见、ACK 恰好一次或由宿主错误收束，后续视频包仍可继续处理。
/// 判据：ACK 数量、错误消息和 Promise 收束均符合预期，否则失败。
test('video ACK paths settle synchronous and asynchronous failures', async () => {
  const f = fixture({ postMessage: (message, messages) => { messages.push(message); return message.type === 'video' ? Promise.reject(new Error('webview closed')) : Promise.resolve(true); } });
  f.mirror.serial = 'phone';
  f.mirror.mirrorController.pickMode = () => 'scrcpy';
  await f.mirror.restart();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.packet('config', [1]), /webview closed/);
  assert.equal(f.messages.filter(m => m.type === 'video').length, 1);

  const g = loadingFixture();
  g.message({ type: 'mode', mode: 'scrcpy' });
  g.message({ type: 'video', kind: 'config', data: new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0]) });
  assert.equal(g.context.sent.filter(m => m.type === 'videoAck').length, 1);
  g.context.decoderInstance = g.decoder();
  g.decoder().decode = () => { throw new Error('decode failed'); };
  g.message({ type: 'video', kind: 'key', data: new Uint8Array([1]) });
  assert.equal(g.context.sent.filter(m => m.type === 'videoAck').length, 2);
  assert.equal(g.context.sent.filter(m => m.type === 'decodeError').length, 1);
});

/// 功能点：Webview 视频解码按编码顺序消费并在实际绘制后确认。
/// 受影响对象：VideoDecoder 输入、Canvas 绘制和 videoAck 消息。
/// 复现路径：Node>=22，向真实页面注入 config、key、delta 视频包，模拟解码器回调输出帧。
/// 测试范围：连续包不因队列大小被丢弃，关键帧和增量帧均进入解码器，绘制后发送确认。
/// 执行入口：node --test tests/mirror-interaction.test.js。
/// 预期结果：每个输入包都进入解码器，不能因 decodeQueueSize 人为跳过增量帧。
/// 判据：解码输入数量、类型和绘制确认全部符合预期，否则失败。
test('scrcpy decoder preserves every ordered video packet', () => {
  const f = loadingFixture();
  f.message({ type: 'mode', mode: 'scrcpy' });
  f.message({ type: 'video', kind: 'config', data: new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0]) });
  assert.equal(f.decoder().state, 'configured');
  assert.equal(f.context.sent.filter(m => m.type === 'videoAck').length, 1);
  assert.deepEqual(f.decoderState.decoded, []);
  f.decoderState.queue = 9;
  f.message({ type: 'video', kind: 'key', data: new Uint8Array([1]) });
  f.message({ type: 'video', kind: 'delta', data: new Uint8Array([2]) });
  f.message({ type: 'video', kind: 'delta', data: new Uint8Array([3]) });
  assert.deepEqual(f.decoderState.decoded.map(chunk => chunk.type), ['key', 'delta', 'delta']);
  f.output({ displayWidth: 4, displayHeight: 2, close() {} });
  assert.equal(f.context.sent.filter(m => m.type === 'videoAck').length, 2);
});


// 图标在当前宽度下缩小五分之一，不设固定上限；缩到半宽时仍缩半，上下各 4px 留白。
test('mirror navigation icons shrink by one fifth and vertical padding by one third', () => {
  const { context: c } = loadingFixture();
  c.frame.dataset.state = 'live';c.skin = null;c.fw = 100;c.fh = 200;
  c.wrapEl.getBoundingClientRect = () => ({ width: 316, height: 1000 });
  c.layout();
  const wide = assertNavigationFit(c, 316, 1000, 0.5);
  assert.equal(wide.w, 300);assert.ok(Math.abs(wide.icon - wide.w * 0.064) < 0.001);
  c.wrapEl.getBoundingClientRect = () => ({ width: 166, height: 1000 });
  c.layout();
  const narrow = assertNavigationFit(c, 166, 1000, 0.5);
  assert.equal(narrow.w, 150);assert.ok(Math.abs(narrow.icon - narrow.w * 0.064) < 0.001);
  assert.equal(narrow.icon / wide.icon, narrow.w / wide.w);
  c.wrapEl.getBoundingClientRect = () => ({ width: 800, height: 2000 });
  c.layout();
  const uncapped = assertNavigationFit(c, 800, 2000, 0.5);
  assert.equal(uncapped.w, 784);
  assert.ok(Math.abs(uncapped.icon - uncapped.w * 0.064) < 0.001);
});


// 核对真实 HTML 中的工具组、分隔符、按钮接线及录屏计时节点归属。
test('mirror toolbar shares frame width with edge buttons and keeps all tool commands', () => {
  const html = fixture().html;
  assert.match(html, /<div id="wrap"><div id="stage"><div id="bar">/);
  const bar = html.slice(html.indexOf('<div id="bar">'), html.indexOf('<div id="frame"'));
  const buttons = Array.from(bar.matchAll(/<button[^>]*>/g), m => m[0]);
  assert.equal(buttons.length, 9);
  assert.match(buttons[0], /data-k="26"/);
  assert.match(buttons[1], /id="ref"/);
  assert.match(buttons.at(-1), /id="more"/);
  assert.equal(bar.split('class="sep"').length - 1, 3);
  const groups = Array.from(bar.matchAll(new RegExp('<div class="tool-group" role="group" aria-label="([^"]+)">(.*?)</div>', 'gs')));
  assert.deepEqual(groups.map(g => g[1]), ['Power and restart', 'Volume', 'Rotation', 'Capture', 'Device tools']);
  assert.deepEqual(groups.map(g => Array.from(g[2].matchAll(/<button[^>]*(?:data-k|id)="([^"]+)"/g), m => m[1])), [['26', 'ref'], ['24', '25'], ['rotl', 'rotr'], ['shot', 'rec'], ['more']]);
  const separator = '<span class="sep" aria-hidden="true"></span>';
  assert.deepEqual(groups.slice(0, -1).map((g, i) => bar.slice(g.index + g[0].length, groups[i + 1].index).trim()), [separator, separator, separator, '']);
  const powerButton = bar.match(/<button data-k="26"[^>]*>([\s\S]*?)<\/button>/);
  const restartButton = bar.match(/<button id="ref"[^>]*>([\s\S]*?)<\/button>/);
  assert.equal(powerButton?.[1], powerDeviceIcon);
  assert.equal(restartButton?.[1], restartDeviceIcon);
  assert.notEqual(restartButton?.[1], powerButton?.[1]);
  assert.match(restartDeviceIcon, /<svg[^>]+fill="none"[^>]+stroke="currentColor"[^>]+stroke-width="1\.2"/);
  assert.match(powerDeviceIcon, /<svg width="16" height="16" viewBox="0 0 16 16"/);
  assert.match(restartDeviceIcon, /<svg width="16" height="16" viewBox="0 0 16 16"/);
  assert.match(powerDeviceIcon, /stroke-width="1\.2"/);
  assert.match(powerDeviceIcon, /M8 2\.25V7\.75/);
  assert.match(powerDeviceIcon, /A5\.5 5\.5 0 1 1/);
  assert.match(restartDeviceIcon, /stroke-linecap="round"/);
  assert.match(restartDeviceIcon, /<path d="M8 2\.5v2\.2m0 6\.6v2\.2M2\.5 8h2\.2m6\.6 0h2\.2M4\.11 4\.11l1\.56 1\.56m4\.66 4\.66 1\.56 1\.56m0-7\.78-1\.56 1\.56m-4\.66 4\.66-1\.56 1\.56"\/>/);
  assert.doesNotMatch(restartDeviceIcon, /<circle\b|<g\b|fill-rule=/);
  assert.doesNotMatch(powerDeviceIcon, /<circle\b|<g\b/);
  assert.match(mirrorCss, /#ref\{color:var\(--vscode-errorForeground,var\(--vscode-testing-iconFailed\)\)\}/);
  assert.equal(bar.includes('codicon-debug-restart'), false);
  assert.match(bar, /<button id="rec"[^>]*><span id="rec-icon">[\s\S]*?<\/span><span id="rec-timer" hidden>0:00<\/span><\/button>/);
  assert.match(html, /id="status"><div id="msg">No device<\/div><\/div>/);
  assert.equal((html.match(/id="rec-timer"/g) || []).length, 1);
  const sent = [], keys = ['26', '24', '25'].map(k => ({ dataset: { k } }));
  const c = { document: { querySelectorAll: () => keys }, send: m => sent.push(JSON.parse(JSON.stringify(m))), rec: {}, rotl: {}, rotr: {}, shot: {}, ref: {}, menu: { style: {} }, more: { getBoundingClientRect: () => ({ right: 300, bottom: 43 }) } };
  vm.createContext(c);
  vm.runInContext(script.split(String.fromCharCode(10)).find(line => line.startsWith("document.querySelectorAll('[data-k]')")), c);
  keys.forEach(k => k.onclick());
  vm.runInContext(script.split(String.fromCharCode(10)).find(line => line.startsWith('rec.onclick=')), c);
  c.rec.onclick();c.rotl.onclick();c.rotr.onclick();c.shot.onclick();c.ref.onclick();
  assert.deepEqual(sent, [{ type: 'key', code: '26' }, { type: 'key', code: '24' }, { type: 'key', code: '25' }, { type: 'record' }, { type: 'rotate', dir: -1 }, { type: 'rotate', dir: 1 }, { type: 'screenshot' }, { type: 'reboot' }]);
  vm.runInContext(script.split(String.fromCharCode(10)).find(line => line.startsWith('more.onclick=')), c);
  let stopped = false;
  c.more.onclick({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(c.menu.style.display, 'block');
  assert.equal(c.menu.style.left, '140px');
  assert.equal(c.menu.style.top, '43px');
});

/// 功能点：投屏工具栏的按钮内录屏计时。
/// 受影响对象：投屏模板的录屏按钮、setRecording 和按钮状态样式。
/// 复现路径：生成真实页面并执行录屏消息处理，使用测试时钟推进到下一分钟、重建视图、停止录制。
/// 测试范围：即时计时、恢复、退出后图标与可访问名称、布局不变。
/// 执行入口：node --test tests/mirror-interaction.test.js。
/// 预期结果：计时显示在原录屏按钮中；重建后按原开始时间计算，停止后还原。
/// 判据：计时值、可见性、间隔清理、名称和宽度匹配断言。
test('mirror recording timer replaces the icon inside the button', () => {
  const { context: c, message } = loadingFixture();
  c.layout();
  const width = c.stage.style.width;
  let tick, now = 0, cleared;
  c.tm = undefined; c.recTimer = {}; c.recIcon = {};
  c.rec = { classList: { toggle() {} }, setAttribute(name, value) { this[name] = value; } };
  c.Date = class { static now() { return now; } };
  c.setInterval = fn => { tick = fn; return 7; };
  c.clearInterval = id => { cleared = id; };
  message({ type: 'recording', on: true, startedAt: 0 });
  assert.equal(c.rec['aria-label'], 'Stop recording');
  assert.equal(c.recTimer.textContent, '0:00');
  assert.equal(c.recIcon.hidden, true);
  assert.equal(c.recTimer.hidden, false);
  now = 61000; tick();
  assert.equal(c.recTimer.textContent, '1:01');
  now = 179000;
  message({ type: 'recording', on: true, startedAt: 0 });
  assert.equal(c.recTimer.textContent, '2:59');
  assert.equal(c.stage.style.width, width);
  message({ type: 'recording', on: false });
  assert.equal(c.rec['aria-label'], 'Record screen');
  assert.equal(c.recIcon.hidden, false);
  assert.equal(c.recTimer.hidden, true);
  assert.equal(cleared, 7);
});
