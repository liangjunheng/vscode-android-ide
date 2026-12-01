/**
 * 功能点：共享 ADB 设备事件订阅。
 * 受影响对象：AdbSmartSocket.trackDevices、FrameReader、DeviceTracker 与快照解析。
 * 复现路径：Node >=22，以内存 Duplex 模拟 ADB，依次送入在线、离线、空帧，再关闭服务。
 * 测试范围：协议请求、分片与合包、非在线状态、取消、错误和重新订阅。
 * 执行入口：node --test tests/device-tracker.test.js。
 * 预期结果：快照完全有序，不丢空帧；取消后不再交付，服务异常后只重订阅一次。
 * 判据：连接、快照、错误和重试清理的精确断言通过。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const net = require('node:net');
const { Duplex } = require('node:stream');
const { transformSync } = require('esbuild');

// 功能：执行实际 TS 模块。输入：模块名和可控计时器；输出：生产导出。验证：本文件全部用例。
function load(name, deps = {}) {
  const module = { exports: {} };
  const text = fs.readFileSync(path.join(__dirname, '../src', name + '.ts'), 'utf8');
  vm.runInNewContext(transformSync(text, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, AbortController, process, console,
    require: id => id === 'node:net' ? require(id) : deps[id], ...deps.globals,
  });
  return module.exports;
}

// 功能：编码 ADB 长度帧。输入：文本；输出：四位十六进制长度和正文。验证：事件分片用例。
function frame(text) {
  return Buffer.from(Buffer.byteLength(text).toString(16).padStart(4, '0') + text);
}

// 功能：允许测试按任意字节边界推送 ADB 帧；输入生产请求，输出内存响应和真实 close 事件。
class Peer extends Duplex {
  readyState = 'open';
  _read() {}
  _write(value, _encoding, done) {
    const command = 'host:track-devices-l';
    assert.equal(value.toString(), Buffer.byteLength(command).toString(16).padStart(4, '0') + command);
    this.emit('subscribed');
    done();
  }
}

const sockets = load('adbSmartSocket');

test('ADB tracker orders fragmented and merged frames including empty snapshots and closes on stop', { timeout: 5000 }, async () => {
  const peer = new Peer(), adb = new sockets.AdbSmartSocket(() => peer), snapshots = [], errors = [];
  let done;
  const received = new Promise(resolve => { done = resolve; });
  const subscribed = once(peer, 'subscribed');
  const stop = adb.trackDevices(text => { snapshots.push(text); if (snapshots.length === 3) done(); }, error => errors.push(error));
  try {
    await subscribed;
    for (const byte of Buffer.concat([Buffer.from('OKAY'), frame('one device model:Phone\n')])) peer.push(Buffer.from([byte]));
    peer.push(Buffer.concat([frame('one offline\n'), frame('')]));
    await received;
  } finally { await stop(); }
  assert.deepEqual(snapshots, ['one device model:Phone\n', 'one offline\n', '']);
  assert.equal(peer.closed, true);
  assert.deepEqual(errors, []);
});

test('device tracker preserves connection states and reconnects the same subscription after failure', async () => {
  const timers = new Set(), warnings = [], connections = [];
  const { DeviceTracker, parseDeviceSnapshot } = load('deviceTracker', { './adbSmartSocket': sockets, globals: {
    console: { warn: error => warnings.push(error) },
    setTimeout: fn => { const timer = { fn, unref() {} }; timers.add(timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
  } });
  const tracker = new DeviceTracker({ trackDevices(update, fail) {
    const connection = { update, fail, closed: false }; connections.push(connection);
    return async () => { connection.closed = true; };
  } });
  const snapshots = [];
  const subscription = tracker.subscribe(rows => snapshots.push(Array.from(rows, row => [row.serial, row.state, row.model])));
  tracker.start(); tracker.start();
  assert.equal(connections.length, 1);
  connections[0].update('A device model:Pixel\r\nB no permissions (user)\r\nC connecting\n');
  assert.deepEqual(snapshots[0], [['A', 'device', 'Pixel'], ['B', 'no permissions', undefined], ['C', 'connecting', undefined]]);
  assert.throws(() => parseDeviceSnapshot('A'), /连接状态/);
  assert.throws(() => parseDeviceSnapshot('A device\nA offline'), /Duplicate/);
  connections[0].fail(new Error('服务关闭'));
  assert.equal(snapshots.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal(timers.size, 1);
  const [timer] = timers; timers.delete(timer); timer.fn();
  assert.equal(connections.length, 2);
  connections[1].update('');
  assert.deepEqual(snapshots[1], []);
  subscription.dispose();
  connections[1].update('A device\n');
  assert.equal(snapshots.length, 2);
  connections[1].fail(new Error('服务关闭'));
  await tracker.stop();
  assert.equal(connections[1].closed, true);
  assert.equal(timers.size, 0);
});
