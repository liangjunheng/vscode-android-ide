const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/** 功能点：投屏可见性；受影响对象：真实RunningDeviceView；复现路径：隐藏、恢复及切换设备；测试范围：偏好、资源和错误；执行入口：npm test；预期结果：保留精确生命周期且视频仅替换startScrcpy；判据：可见性与资源次数断言全部通过。 */
function fixture(preference) {
  const calls = [], messages = [], started = [], module = { exports: {} };
  const deps = {
    vscode: { commands: { executeCommand: (...args) => calls.push(args) } },
    './sdk': { listDevices: async () => [{ serial: 'phone', state: 'device' }, { serial: 'two', state: 'device' }] },
    './scrcpy/emulatorGrpc': {}, './scrcpy/scrcpy': {}, './scrcpy/skin': { skinForAvd: () => undefined },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/runningDevices.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, Buffer, process, AbortController, setTimeout, clearTimeout, clearInterval, require: id => id === './scrcpy/mirrorController' ? require('./mirror-controller-loader.cjs')(deps) : Object.hasOwn(deps, id) ? deps[id] : require(id) });
  const view = new module.exports.RunningDeviceView(path.join(__dirname, '..'), undefined, preference);
  view.view = { visible: true, webview: { postMessage: m => messages.push(m) } };
  view.mirrorController.pickMode = () => 'scrcpy';
  view.mirrorController.startScrcpy = () => { started.push(view.serial); view.mirrorController.loop = {}; };
  return { view, calls, messages, started };
}

// npm test：Logcat 命令只打开当前设备；顶部标题栏图标由 package.json 原生菜单声明。
test('mirror controls open Logcat for the selected device', async () => {
  const f = fixture();
  await f.view.onMessage({ type: 'logcat' });
  assert.equal(f.calls[0][0], 'android-ide.showLogcat');
  assert.equal(f.calls[0][1], undefined);
  f.view.serial = 'phone';
  await f.view.onMessage({ type: 'logcat' });
  assert.equal(f.calls[0][0], 'android-ide.showLogcat');
  assert.equal(f.calls[1][1].serial, 'phone');
});

// npm test：隐藏保留连接进入60秒宽限，设备变更立即释放，恢复后不重复建立；精确超时见view-idle回归。
test('mirror controls hide stop preserve selection and resume the latest device', async () => {
  const f = fixture(); let stops = 0;
  f.view.serial = 'phone'; f.view.mirrorController.session = { stop: () => stops++ };
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: false });
  assert.equal(stops, 0);
  assert.equal(f.view.serial, 'phone');
  assert.equal(f.messages.at(-1).visible, false);
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: false });
  assert.equal(stops, 0);
  await f.view.onMessage({ type: 'select', serial: 'two' });
  assert.equal(f.view.serial, 'two'); assert.equal(f.started.length, 0); assert.equal(stops, 1);
  assert.equal(f.messages.filter(m => m.type === 'devices').at(-1).serial, 'two');
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: true });
  assert.deepEqual(f.started, ['two']);
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: true });
  assert.equal(f.started.length, 1);
  await assert.rejects(f.view.onMessage({ type: 'setMirrorVisibility', visible: 'false' }), /Invalid mirror/);
  assert.equal(f.view.mirrorVisible, true);
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: false });
  await f.view.onMessage({ type: 'ready' });
  assert.equal(f.messages.findLast(m => m.type === 'mirrorVisibility').visible, false);
  assert.equal(f.started.length, 1);
});

// npm test：保存按钮状态后重建投屏类，ready 仍回传隐藏；保存失败不变更 UI，设置页同步不会重复写入。
test('mirror preference persists and restores visibility without false success', async () => {
  const saved = [], setting = { visible: false, save: async value => { saved.push(value); setting.visible = value; } };
  const f = fixture(setting);
  await f.view.onMessage({ type: 'getMirrorVisibility' });
  assert.equal(f.messages.at(-1).visible, false);
  f.view.serial = 'phone';
  await f.view.onMessage({ type: 'ready' });
  assert.equal(f.messages.find(m => m.type === 'mirrorVisibility').visible, false);
  assert.equal(f.started.length, 0);
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: true });
  assert.deepEqual(saved, [true]);
  assert.equal(f.started.length, 1);
  await f.view.onMessage({ type: 'setMirrorVisibility', visible: false });
  assert.deepEqual(saved, [true, false]);
  const restored = fixture(setting);
  await restored.view.onMessage({ type: 'ready' });
  assert.equal(restored.messages.find(m => m.type === 'mirrorVisibility').visible, false);
  await restored.view.applyMirrorVisibility(true);
  assert.deepEqual(saved, [true, false]);
  assert.equal(restored.view.mirrorVisible, true);
  setting.save = async () => { throw new Error('Settings write failed'); };
  await assert.rejects(restored.view.onMessage({ type: 'setMirrorVisibility', visible: false }), /Settings write failed/);
  assert.equal(restored.view.mirrorVisible, true);
  assert.notEqual(restored.messages.at(-1)?.visible, false);
});
