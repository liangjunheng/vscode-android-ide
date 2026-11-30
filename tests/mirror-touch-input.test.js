/// 功能点：实时投屏多指手势的身份、事件顺序与传输编码。
/// 受影响对象：投屏页面指针捕获、每帧移动合并、Scrcpy 控制包、模拟器 gRPC 请求及截图模式单指语义。
/// 复现路径：Node>=22，执行生产事件处理器；分别按住、双指移动、在帧回调前抬手、取消、失焦、切换模式和拖出画面。
/// 测试范围：按下即时发送、每指只保留最新移动、边界前同步发送、10 指上限、唤醒、滚轮、触点释放和两种传输编码。
/// 执行入口：node --test tests/mirror-touch-input.test.js。
/// 预期结果：独立 ID 有序到达两种实时后端；截图模式仍能点击和滑动；异常结束不会留下活动指针。
/// 判据：逐条断言事件、坐标、协议字段、回调和顺序，任一不符即失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const script = read('media/scrcpy/main.js');
const source = script.slice(script.indexOf('const rel='), script.indexOf('// 图片加载完成代表'));

// 功能：执行实际页面的输入段，并用手动动画帧和 DOM 捕获模拟浏览器回调。
// 输入：投屏模式；输出：消息列表、指针事件入口和手动推进动画帧的控制对象。
// 验证：本文件所有页面用例。
function page(mode = 'scrcpy') {
  const sent = [], frames = new Map(), events = {};
  let seq = 0, measures = 0;
  function surface() {
    const captured = new Set();
    return { captured, style: {}, focus() {}, setPointerCapture(id) { captured.add(id); }, hasPointerCapture(id) { return captured.has(id); },
      releasePointerCapture(id) { captured.delete(id); this.onlostpointercapture({ pointerId: id }); },
      getBoundingClientRect() { measures++; return { left: 0, top: 0, width: 200, height: 400 }; } };
  }
  const img = surface(), cv = surface(), context = { mode, target: mode === 'screencap' ? img : cv, img, cv, fw: 1000, fh: 2000,
    send: m => sent.push(structuredClone(m)), setPresentation() {}, addEventListener: (type, handler) => { events[type] = handler; },
    requestAnimationFrame: fn => (frames.set(++seq, fn), seq), cancelAnimationFrame: id => frames.delete(id) };
  vm.runInNewContext(source, context);
  return { sent, frames, events, context, cv, img, get measures() { return measures; },
    dispatch(type, pointerId, clientX = 100, clientY = 200, extra = {}) {
      context.target['on' + type]({ pointerId, clientX, clientY, button: 0, buttons: 1, pointerType: 'touch', preventDefault() {}, ...extra });
    },
    tick() { for (const [id, fn] of [...frames]) { frames.delete(id); fn(); } },
  };
}

const touch = (action, ...points) => ({ type: 'touch', action, points, w: 1000, h: 2000 });
const point = (id, x, y) => ({ id, x, y });

for (const mode of ['scrcpy', 'emulator']) {
  test(`${mode} 的两指按下即时发送，合并移动后按序独立释放`, () => {
    const f = page(mode);
    f.dispatch('pointerdown', 4);
    assert.deepEqual(f.sent, [{ type: 'wake' }, touch(0, point(4, 0.5, 0.5))]);
    f.dispatch('pointermove', 4, 80, 200);
    f.dispatch('pointerdown', 7, 120, 200);
    f.dispatch('pointermove', 4, 70, 220);
    f.dispatch('pointermove', 7, 160, 200);
    f.dispatch('pointermove', 4, 50, 220);
    assert.equal(f.frames.size, 1);
    assert.equal(f.measures, 3);
    f.dispatch('pointerup', 7, 210, 200);
    f.tick();
    f.dispatch('pointermove', 4, 20, 220);
    f.tick();
    f.dispatch('pointercancel', 4, 0, 0);
    assert.deepEqual(f.sent, [{ type: 'wake' }, touch(0, point(4, 0.5, 0.5)), touch(2, point(4, 0.4, 0.5)),
      touch(0, point(7, 0.6, 0.5)), touch(2, point(7, 0.8, 0.5), point(4, 0.25, 0.55)), touch(1, point(7, 1, 0.5)),
      touch(2, point(4, 0.1, 0.55)), touch(1, point(4, 0.1, 0.55))]);
    assert.equal(f.cv.captured.size, 0);
    assert.equal(f.frames.size, 0);
  });
}

test('超限、失焦和连接切换不会生成幽灵触点', () => {
  const f = page();
  for (let id = 1; id <= 11; id++) f.dispatch('pointerdown', id);
  assert.equal(f.cv.captured.size, 10);
  f.dispatch('pointerup', 11);
  assert.deepEqual(f.sent.slice(1).map(m => m.action), Array(10).fill(0));
  f.dispatch('pointermove', 2, 50, 100);
  f.events.blur();
  assert.deepEqual(f.sent.at(-2), touch(2, point(2, 0.25, 0.25)));
  assert.deepEqual(f.sent.at(-1), touch(1, ...Array.from({ length: 10 }, (_, i) => i === 1 ? point(2, 0.25, 0.25) : point(i + 1, 0.5, 0.5))));
  assert.equal(f.cv.captured.size, 0);
  f.dispatch('pointerdown', 50);
  f.dispatch('pointermove', 50, 60, 100);
  const size = f.sent.length;
  f.context.setMode('screencap');
  f.tick();
  f.dispatch('pointerup', 50);
  assert.equal(f.cv.captured.size, 0);
  assert.equal(f.sent.length, size + 2);
});

test('鼠标左键、右键及截图单指行为保持不变', () => {
  const f = page('screencap'), mouse = { pointerType: 'mouse' };
  f.dispatch('pointerdown', 1, 100, 200, { ...mouse, button: 2 });
  f.dispatch('pointerup', 1, 100, 200, mouse);
  assert.deepEqual(f.sent, []);
  f.dispatch('pointerdown', 1, 100, 200, mouse);
  f.dispatch('pointerdown', 2);
  f.dispatch('pointerup', 2);
  f.dispatch('pointerup', 1, 100, 200, mouse);
  assert.deepEqual(f.sent, [{ type: 'wake' }, { type: 'tap', x: 0.5, y: 0.5 }]);
  f.dispatch('pointerdown', 1, 100, 200, mouse);
  f.dispatch('pointerup', 1, 100, 300, mouse);
  assert.deepEqual(f.sent.at(-1), { type: 'swipe', x: 0.5, y: 0.5, x2: 0.5, y2: 0.75, ms: f.sent.at(-1).ms });
  f.dispatch('pointerdown', 1, 100, 200, mouse);
  f.dispatch('pointercancel', 1);
  assert.deepEqual(f.sent.at(-1), { type: 'wake' });
  f.context.setMode('scrcpy');
  f.dispatch('pointerdown', 1, 100, 200, mouse);
  f.dispatch('pointermove', 1, 100, 300, mouse);
  f.dispatch('pointermove', 1, 100, 300, { ...mouse, buttons: 2 });
  assert.deepEqual(f.sent.slice(-4), [{ type: 'wake' }, touch(0, point(-1, 0.5, 0.5)), touch(2, point(-1, 0.5, 0.75)), touch(1, point(-1, 0.5, 0.75))]);
});

// 功能：转译生产传输模块，保留编码逻辑并隔离外部连接。
// 输入：仓库中的模块路径；输出：真实的可构造传输类。
// 验证：本文件的协议用例。
function transport(name) {
  const module = { exports: {} };
  const requireDependency = id => id === '../sdk' || id === '../runtimeContext' ? {} : require(id);
  vm.runInNewContext(transformSync(read(name), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, require: requireDependency, AbortController, Buffer, setTimeout, console });
  return module.exports;
}

test('Scrcpy 两个触点以独立 ID 依次编码，坐标与释放压力正确', () => {
  const { ScrcpySession } = transport('src/scrcpy/scrcpy.ts');
  const session = new ScrcpySession('fixture', 'fixture.jar', {}), writes = [];
  session.control = { write: b => writes.push(b) };
  const points = [point(19, 0.25, 0.5), point(26, 1, 0)];
  session.touch(0, points.slice(0, 1), 1000, 2000);
  session.touch(0, points.slice(1), 1000, 2000);
  session.touch(2, points, 1000, 2000);
  session.touch(1, points, 1000, 2000);
  assert.deepEqual(writes.map(b => b.length), [32, 32, 64, 64]);
  const data = Buffer.concat(writes), fields = [];
  for (let i = 0; i < data.length; i += 32) fields.push([data[i], data[i + 1], data.readBigUInt64BE(i + 2), data.readInt32BE(i + 10), data.readInt32BE(i + 14), data.readUInt16BE(i + 18), data.readUInt16BE(i + 20), data.readUInt16BE(i + 22), data.readUInt32BE(i + 24), data.readUInt32BE(i + 28)]);
  assert.deepEqual(fields, [0, 0, 2, 2, 1, 1].map((action, i) => [2, action, i % 2 ? 26n : 19n, i % 2 ? 999 : 250, i % 2 ? 0 : 1000, 1000, 2000, action === 1 ? 0 : 65535, 0, 0]));
  session.touch(0, [point(-1, 0.5, 0.5)], 1000, 2000);
  session.touch(1, [point(-1, 0.5, 0.5)], 1000, 2000);
  const mouseDown = writes.at(-2), mouseUp = writes.at(-1);
  assert.equal(mouseDown.readBigUInt64BE(2), 0xffffffffffffffffn);
  assert.deepEqual([mouseDown.readUInt32BE(24), mouseDown.readUInt32BE(28), mouseUp.readUInt32BE(24), mouseUp.readUInt32BE(28)], [1, 1, 1, 0]);
});

test('模拟器发送批量移动和零压力释放，滚轮使用独立 ID', async () => {
  const { EmulatorSession } = transport('src/scrcpy/emulatorGrpc.ts');
  const emu = new EmulatorSession(1, {}, { w: 100, h: 200 }), requests = [];
  emu.lastScale = 2;
  emu.client = { sendTouch: m => requests.push(structuredClone(m.touches)) };
  emu.touch(2, [point(-1, 0.5, 0.5), point(8, 1, 1)], 100, 200);
  emu.touch(1, [point(8, 1, 1)], 100, 200);
  assert.deepEqual(requests, [[{ x: 100, y: 200, identifier: 0, pressure: 1 }, { x: 199, y: 399, identifier: 8, pressure: 1 }],
    [{ x: 199, y: 399, identifier: 8, pressure: 0 }]]);
  await emu.swipe(0.5, 0.5, 0.5, 0.25, 100, 200, 0);
  assert.equal(requests.length, 11);
  assert.ok(requests.slice(2, -1).every(([entry]) => entry.identifier === 0 && entry.pressure === 1));
  assert.deepEqual(requests.at(-1), [{ x: 100, y: 100, identifier: 0, pressure: 0 }]);
});
