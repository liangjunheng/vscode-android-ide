const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');

/**
 * 功能点：原生 Scrcpy 会话启动与退出。
 * 受影响对象：src/scrcpy/scrcpy.ts 的 NativeScrcpySession、子进程所有权和设备串号传递。
 * 复现路径：Node>=22，创建真实会话并替换 scrcpy 进程；分别执行主动停止及非零状态退出。
 * 测试范围：启动参数、主动停止和异常退出。
 * 执行入口：node --test tests/native-scrcpy.test.js。
 * 预期结果：使用选定设备启动独立 scrcpy，停止后连接状态清空，异常退出只通知一次。
 * 判据：进程参数、detached 配置、连接状态和关闭消息全部符合断言。
 */
function fixture() {
  const calls = [], module = { exports: {} }, proc = new EventEmitter();
  proc.exitCode = null;
  proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0, null); };
  const deps = { '../runtimeContext': {}, '../sdk': { adb: async () => {}, adbPath: () => 'adb', freePort: async () => 1234, sdkRoot: () => 'sdk', runBuffer: async () => Buffer.alloc(0) }, child_process: { spawn: (command, args, options) => { calls.push({ command, args, options }); queueMicrotask(() => proc.emit('spawn')); return proc; } } };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/scrcpy/scrcpy.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => deps[id] || require(id), process, AbortController, Buffer, console, setTimeout, clearTimeout });
  const events = [];
  const session = new module.exports.NativeScrcpySession('phone', { onClose: reason => events.push(reason) }, 'scrcpy.exe');
  return { session, calls, proc, events };
}

test('native scrcpy starts an independent process with the selected device', async () => {
  const f = fixture();
  await f.session.start();
  assert.equal(f.session.connected, true);
  assert.deepEqual(Array.from(f.calls[0].args.slice(0, 2)), ['-s', 'phone']);
  assert.equal(f.calls[0].command, 'scrcpy.exe');
  assert.equal(f.calls[0].options.detached, true);
  f.session.stop();
  assert.equal(f.session.connected, false);
});

test('native scrcpy process exit releases the session without touching VS Code frames', async () => {
  const f = fixture();
  await f.session.start();
  f.proc.emit('exit', 1, null);
  assert.equal(f.session.connected, false);
  assert.deepEqual(f.events, ['scrcpy exited (1)']);
});
