/** 功能点：CodeLLDB实例自有ADB转发精确回收。
 * 受影响对象：NativeForwardLease、Native provider清理链及独占平台日志。
 * 复现路径：Node>=22，创建真实独占日志并注入ADB快照；Windows 用 PowerShell 以允许读写、禁止删除的方式打开日志，再关闭租约。
 * 测试范围：平台/GDB/TCP映射、其他设备/会话、基线占用、空日志/未知记录、端口改绑、删除失败、重复关闭、Windows 文件锁及平台、错误码、系统调用、路径不匹配的反例。
 * 执行入口：npm test；定向 node --test tests/native-forward-lease.test.js。
 * 预期结果：只删除匹配的自有映射；转发失败保留证据，锁定的专属日志只记警告。
 * 判据：自有端口只移除一次，外部映射不变，日志保留且不拒绝关闭；真实设备清理错误仍拒绝。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const sync = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { transformSync } = require('esbuild');

/** 功能：加载生产资源账本；输入 ADB 基线和可选平台/删除边界；输出真实日志和可控映射；验证：本文件全部用例。 */
async function fixture(t, baseline = [], platform = process.platform) {
  const module = { exports: {} };
  const state = { rows: [...baseline], removed: [], warnings: [] };
  const load = id => id === 'node:fs/promises' ? { ...fs, rm: (...args) => state.deleteFailure ? Promise.reject(state.deleteFailure) : fs.rm(...args) } : require(id);
  vm.runInNewContext(transformSync(sync.readFileSync('src/android-debugger/native-debugger/forwardLease.ts', 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: load, AggregateError, process: { platform }, console: { warn: (...args) => state.warnings.push(args) } });
  const backend = { async getForwardList() { return [...state.rows]; }, async removePortForward(port) { if (state.fail === port) throw new Error('remove denied'); state.removed.push(port); state.rows = state.rows.filter(row => !row.startsWith(`S tcp:${port} `)); } };
  const lease = await module.exports.NativeForwardLease.create('S', backend);
  t.after(() => fs.rm(path.dirname(lease.logFile), { recursive: true, force: true }));
  return { lease, state, async log(text) { await fs.writeFile(lease.logFile, text); } };
}

test('owned log records release exact platform and GDB ports without deleting other sessions', async t => {
  const f = await fixture(t, ['S tcp:100 localabstract:gdbserver.baseline']);
  f.state.rows.push('S tcp:101 localabstract:/owned', 'S tcp:102 localabstract:gdbserver.owned', 'S tcp:103 localabstract:gdbserver.foreign', 'T tcp:104 localabstract:gdbserver.owned');
  await f.log('Connected to Android device "S"\nForwarding remote socket "/owned" to local TCP port 101\nForwarding remote socket "gdbserver.owned" to local TCP port 102\nConnected to Android device "T"\nForwarding remote socket "gdbserver.owned" to local TCP port 104\n');
  const closing = f.lease.close(); assert.equal(closing, f.lease.close()); await closing;
  assert.deepEqual(f.state.removed, [101, 102]); assert.equal(f.state.rows.length, 3);
  assert.equal(sync.existsSync(f.lease.logFile), false);
});

/** 功能：覆盖CodeLLDB远端TCP记录；输入实际日志格式与当前三元组；输出仅删除匹配的自有本地端口；验证：本文件定向入口。 */
test('owned remote TCP records remove only the exact local mapping', async t => {
  const f = await fixture(t); f.state.rows.push('S tcp:105 tcp:5039', 'S tcp:106 tcp:5040');
  await f.log('Connected to Android device "S"\nForwarding remote TCP port 5039 to local TCP port 105\n');
  await f.lease.close(); assert.deepEqual(f.state.removed, [105]); assert.deepEqual(f.state.rows, ['S tcp:106 tcp:5040']);
});

test('baseline ports are never deleted even if included in the current instance log', async t => {
  const f = await fixture(t, ['S tcp:100 localabstract:gdbserver.baseline']);
  await f.log('Connected to Android device "S"\nForwarding remote socket "gdbserver.baseline" to local TCP port 100\n');
  await f.lease.close(); assert.deepEqual(f.state.removed, []); assert.equal(f.state.rows.length, 1);
});

test('port rebinding fails visibly and preserves the new owner and evidence', async t => {
  const f = await fixture(t); f.state.rows = ['S tcp:102 localabstract:gdbserver.foreign'];
  await f.log('Connected to Android device "S"\nForwarding remote socket "gdbserver.owned" to local TCP port 102\n');
  await assert.rejects(f.lease.close(), error => error.errors.some(item => /ownership changed/.test(item.message)));
  assert.deepEqual(f.state.removed, []); assert.equal(sync.existsSync(f.lease.logFile), true);
});

test('independent removal failure does not skip other owned ports and retains diagnostics', async t => {
  const f = await fixture(t); f.state.rows = ['S tcp:101 localabstract:/owned', 'S tcp:102 localabstract:gdbserver.owned']; f.state.fail = 101;
  await f.log('Connected to Android device "S"\nForwarding remote socket "/owned" to local TCP port 101\nForwarding remote socket "gdbserver.owned" to local TCP port 102\n');
  await assert.rejects(f.lease.close(), error => error.errors.some(item => /remove denied/.test(item.message)));
  assert.deepEqual(f.state.removed, [102]); assert.equal(sync.existsSync(f.lease.logFile), true);
});

/** 功能：区分空日志的正常本地清理与损坏归属证据的显式拒绝；输入非基线映射和不同格式记录；输出未知映射不删除、损坏证据保留；验证：本文件定向入口。 */
test('empty ownership log cleans the local lease without deleting unknown mappings', async t => {
  const f = await fixture(t);
  f.state.rows.push('S tcp:102 localabstract:gdbserver.foreign');
  await f.log('');
  await f.lease.close();
  assert.deepEqual(f.state.removed, []);
  assert.deepEqual(f.state.rows, ['S tcp:102 localabstract:gdbserver.foreign']);
  assert.equal(sync.existsSync(f.lease.logFile), false);
});

test('malformed ownership records reject cleanup and preserve evidence', async t => {
  for (const log of ['Connected to Android device "S"\nForwarding remote socket with changed format\n', 'Connected to Android device with changed format\nForwarding remote socket "gdbserver.owned" to local TCP port 102\n']) {
    const f = await fixture(t); f.state.rows.push('S tcp:102 localabstract:gdbserver.foreign');
    await f.log(log);
    await assert.rejects(f.lease.close(), /ownership (?:evidence|record)/);
    assert.deepEqual(f.state.removed, []); assert.equal(sync.existsSync(f.lease.logFile), true);
  }
});

/** 功能：复现 Windows 对专属日志的删除锁；输入自有和外部映射；输出成功关闭、锁定日志保留及警告。 */
test('Windows 专属日志被锁不阻止已回收转发的租约关闭', { skip: process.platform !== 'win32', timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.state.rows = ['S tcp:102 localabstract:gdbserver.owned', 'S tcp:103 localabstract:gdbserver.foreign'];
  await f.log('Connected to Android device "S"\nForwarding remote socket "gdbserver.owned" to local TCP port 102\n');
  const lock = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference="Stop"; $f=[IO.File]::Open($env:NATIVE_TEST_LOG,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::ReadWrite); try { [Console]::WriteLine("locked"); [void][Console]::ReadLine() } finally { $f.Dispose() }'], { env: { ...process.env, NATIVE_TEST_LOG: f.lease.logFile }, timeout: 10000 }, () => {});
  const closed = once(lock, 'close');
  const ready = once(lock.stdout, 'data').then(([chunk]) => assert.match(String(chunk), /locked/));
  try {
    await Promise.race([ready, closed.then(() => { throw new Error('日志锁进程未提供就绪回执'); })]);
    const closing = f.lease.close();
    assert.equal(f.lease.close(), closing);
    await closing;
    assert.deepEqual(f.state.removed, [102]);
    assert.deepEqual(f.state.rows, ['S tcp:103 localabstract:gdbserver.foreign']);
    assert.equal(sync.existsSync(f.lease.logFile), true);
    assert.equal(f.state.warnings.length, 1);
    const [message, log, error] = f.state.warnings[0];
    assert.match(message, /^W:/);
    assert.equal(log, f.lease.logFile);
    assert.equal(error.code, 'EBUSY');
    assert.equal(error.syscall, 'unlink');
    assert.equal(error.path, f.lease.logFile);
  } finally {
    lock.stdin.end();
    await closed;
  }
});

/** 功能：逐项改变删除失败的匹配条件；输入平台及错误属性；输出原始异常且无降级警告。 */
for (const [name, platform, overrides] of [
  ['非 Windows', 'linux', {}],
  ['错误码不匹配', 'win32', { code: 'EPERM' }],
  ['系统调用不匹配', 'win32', { syscall: 'rmdir' }],
  ['路径不匹配', 'win32', { path: 'another.log' }],
]) test(`${name}时原样传播本地删除错误`, async t => {
  const f = await fixture(t, [], platform);
  const error = Object.assign(new Error('本地删除失败'), { code: 'EBUSY', syscall: 'unlink', path: f.lease.logFile, ...overrides });
  f.state.deleteFailure = error;
  await assert.rejects(f.lease.close(), failure => failure === error);
  assert.deepEqual(f.state.warnings, []);
  assert.equal(sync.existsSync(f.lease.logFile), true);
});

test('already released mappings and an unused session do not remove anything', async t => {
  const f = await fixture(t);
  await f.log('Connected to Android device "S"\nForwarding remote socket "gdbserver.owned" to local TCP port 102\n');
  await f.lease.close(); assert.deepEqual(f.state.removed, []);
  const empty = await fixture(t); await empty.lease.close(); assert.deepEqual(empty.state.removed, []);
});
