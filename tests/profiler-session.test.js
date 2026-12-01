/**
 * 功能点：ProfilerSessionController 的官方 Android Studio Transport 会话生命周期。
 * 受影响对象：ProfilerSessionController、数组化 ADB 调用、官方 transport/simpleperf、Bridge 状态、forward 和远端目录。
 * 复现路径：Node>=22；使用假的执行器启动 ART/simpleperf，再停止或触发 Transport/Bridge 异常；不需要真实设备。
 * 测试范围：设备/API/ABI/PID 校验、config/forward/push/Transport/capture 顺序、recording/captured、stop\\n、精确 PID/exe 清理、API<29 simpleperf、AbortSignal 和空 raw。
 * 执行入口：node --test tests/profiler-session.test.js；类型入口为 npm run typecheck。
 * 预期结果：只有官方 Bridge 的 recording 状态才建立录制；captured 后 raw 非空才复制到明确缓存并解析，临时目录在完成/失败/取消后删除。
 * 判据：所有断言通过；调用中没有 am profile、shell sh -c 或 pkill，也没有模糊 PID/跨 session 清理；失败或取消不留下 raw 缓存。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { transformSync } = require('esbuild');
const vm = require('node:vm');
const path = require('node:path');

const source = transformSync(require('node:fs').readFileSync(path.join(__dirname, '..', 'src/profiler/profilerSession.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
function load() {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, require: id => {
    if (id === 'node:fs') return require('node:fs');
    if (id === 'node:fs/promises') return require('node:fs/promises');
    if (id === 'node:os') return require('node:os');
    if (id === 'node:path') return require('node:path');
    if (id === 'node:crypto') return require('node:crypto');
    if (id === 'node:child_process') return { spawn: () => { throw new Error('production spawn must not be used'); } };
    if (id === '../adbSmartSocket') return { AdbSmartSocket: class {} };
    if (id === './processCatalog' || id === './studioRuntime') {
      const helper = { exports: {} };
      const source = fs.readFileSync(path.join(__dirname, '../src/profiler', id + '.ts'), 'utf8');
      vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module: helper, exports: helper.exports, require, process });
      return helper.exports;
    }
    if (id === '../sdk') return {
      adbPath: () => 'adb',
      listDevices: async () => [],
      run: async () => '',
      runBuffer: async () => Buffer.alloc(0),
    };
    throw new Error(`unexpected import ${id}`);
  }, process, Buffer, AbortController, console });
  return module.exports;
}
const { ProfilerSessionController } = load();

function fixture(mode = 'art', api = 34) {
  const calls = [];
  const devices = [{ serial: 'serial-A', state: 'device', name: 'A' }];
  let transportPath;
  let rawPath;
  const transport = {
    readLine: async () => '9001\n',
    write: input => calls.push(['transport-write', input]),
    wait: async () => ({ code: 0 }),
    closeTransport: () => calls.push(['transport-close']),
  };
  const config = {
    readLine: async () => { throw new Error('config has no stdout'); },
    write: () => { throw new Error('config is not interactive'); },
    wait: async (_signal) => ({ code: 0 }),
    closeTransport: () => calls.push(['config-close']),
  };
  let captureLine = 0;
  const capture = {
    readLine: async () => captureLine++ === 0 ? '{"state":"recording"}' : '{"state":"captured"}',
    write: input => calls.push(['capture-write', input]),
    wait: async () => ({ code: 0 }),
    closeTransport: () => calls.push(['capture-close']),
  };
  const executor = {
    listDevices: async () => devices,
    run: async (command, args, input) => { calls.push(['run', command, args, input]); return ''; },
    readAppSnapshot: async () => Buffer.from('0a0f08d2091001220561726d363448ba4e', 'hex'),
    runBuffer: async (command, args) => {
      calls.push(['buffer', command, args]);
      if (args.includes('ps')) return Buffer.from('PID UID ARGS\n1234 10042 com.example.app\n');
      if (args.includes('ro.build.version.sdk')) return Buffer.from(`${api}\n`);
      if (args.includes('readlink')) {
        const proc = args[args.indexOf('readlink') + 1];
        if (proc === '/proc/1234/exe') return Buffer.from('/system/bin/app_process64\n');
        if (proc === '/proc/9001/exe') return Buffer.from(`${transportPath || ''}\n`);
      }
      if (args.includes('ro.product.cpu.abi')) return Buffer.from('arm64-v8a\n');
      if (args[0] === 'report-sample') fs.writeFileSync(args[args.indexOf('-o') + 1], 'sample fixture');
      if (args.includes('tcp:0')) return Buffer.from('43123\n');
      return Buffer.alloc(0);
    },
    spawn: (command, args) => {
      calls.push(['spawn', command, args]);
      const shellArg = args[args.length - 1];
      transportPath = shellArg.match(/exec (\/data\/local\/tmp\/vscode-profiler-[^ ]+\/transport)/)?.[1];
      return transport;
    },
    spawnJavaBridge: args => {
      calls.push(['bridge', args]);
      if (args[0] === 'config') return config;
      rawPath = args[7];
      return capture;
    },
    parseBridge: async (operation, input, traceId) => {
      calls.push(['parse', operation, input, traceId]);
      return { ok: true, type: mode, traceId, threads: [], trees: [{ name: 'root', fullName: 'root', start: 1, end: 2, children: [] }], start: 1, duration: 1, samples: 2, lostSamples: 0 };
    },
  };
  return { calls, executor, get rawPath() { return rawPath; } };
}

function commandRows(calls) {
  return calls.filter(item => item[0] === 'buffer').map(item => item[2]);
}

test('ART uses official config/Transport/Bridge flow and cleans exact resources', async () => {
  const testFixture = fixture('art');
  const { calls, executor } = testFixture;
  const rawCacheDirectory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'profiler-cache-test-'));
  const controller = new ProfilerSessionController({ executor, transportPath: () => '/official/arm64-v8a/transport', rawCacheDirectory });
  const started = await controller.start('art', 'serial-A', 1234, 'com.example.app');
  assert.equal(started.state, 'recording');
  fs.writeFileSync(testFixture.rawPath, Buffer.from('official raw'));
  const result = await controller.stop();
  assert.equal(result.state, 'completed');
  assert.equal(calls.some(item => item[0] === 'bridge' && item[1][0] === 'config'), true);
  assert.equal(calls.some(item => item[0] === 'bridge' && item[1][0] === 'capture' && item[1][1] === '43123' && item[1][2] === '1234' && item[1][3] === 'com.example.app' && item[1][4] === 'arm64'), true);
  assert.deepEqual(calls.find(item => item[0] === 'capture-write'), ['capture-write', 'stop\n']);
  assert.equal(commandRows(calls).some(args => args.includes('am')), false);
  assert.equal(commandRows(calls).some(args => args.includes('pkill')), false);
  assert.equal(commandRows(calls).some(args => args.includes('sh', '-c')), false);
  assert.ok(commandRows(calls).some(args => args.includes('forward', '--remove', 'tcp:43123')));
  assert.ok(commandRows(calls).some(args => args.includes('shell', 'kill', '-TERM', '9001')));
  assert.ok(commandRows(calls).some(args => args.includes('shell', 'rm', '-rf', controller['remoteDir'])));
  assert.deepEqual(calls.filter(item => item[0] === 'config-close'), [['config-close']]);
  assert.equal(fs.existsSync(testFixture.rawPath), false);
  assert.equal(fs.existsSync(result.result.rawFile), true);
  assert.deepEqual(calls.find(item => item[0] === 'parse').slice(1, 3), ['parseArt', result.result.rawFile]);
});

test('API<29 pushes official simpleperf at daemon expected path, then parses simpleperf', async () => {
  const testFixture = fixture('simpleperf', 28);
  const { calls, executor } = testFixture;
  const controller = new ProfilerSessionController({ executor, transportPath: () => '/official/arm64-v8a/transport', simpleperfPath: abi => `/official/${abi}/simpleperf` });
  await controller.start('simpleperf', 'serial-A', 1234, 'com.example.app');
  fs.writeFileSync(testFixture.rawPath, Buffer.from('official simpleperf raw'));
  const result = await controller.stop();
  assert.equal(result.state, 'completed');
  assert.ok(commandRows(calls).some(args => args.includes('push', '/official/arm64-v8a/simpleperf')));
  assert.ok(commandRows(calls).some(args => args.some(value => /simpleperf_arm64$/.test(value))));
  assert.equal(calls.find(item => item[0] === 'parse')[1], 'parseSimpleperf');
});

test('config Abort closes the Bridge config transport and cancels the session', async () => {
  const testFixture = fixture();
  let waitForConfig;
  const originalSpawnJavaBridge = testFixture.executor.spawnJavaBridge;
  testFixture.executor.spawnJavaBridge = args => {
    testFixture.calls.push(['bridge', args]);
    if (args[0] === 'config') {
      return {
        readLine: async () => { throw new Error('config has no stdout'); },
        write: () => {},
        wait: signal => new Promise((resolve, reject) => {
          waitForConfig = () => reject(Object.assign(new Error('cancelled by config test'), { name: 'AbortError' }));
          signal?.addEventListener('abort', waitForConfig, { once: true });
        }),
        closeTransport: () => testFixture.calls.push(['config-close']),
      };
    }
    return originalSpawnJavaBridge(args);
  };
  const controller = new ProfilerSessionController({ executor: testFixture.executor, transportPath: () => '/official/arm64-v8a/transport' });
  const abort = new AbortController();
  const start = controller.start('art', 'serial-A', 1234, 'com.example.app', abort.signal);
  await new Promise(resolve => setImmediate(resolve));
  abort.abort(new Error('cancelled by config test'));
  await assert.rejects(start, /cancelled/);
  assert.equal(controller.snapshot().state, 'cancelled');
  assert.equal(testFixture.calls.some(item => item[0] === 'config-close'), true);
});

test('Transport startup failure exposes official error and never reports recording', async () => {
  const { executor } = fixture();
  executor.spawn = () => ({
    readLine: async () => { throw new Error('official transport: BOOT failed'); },
    write: () => {}, wait: async () => ({ code: 1, stderr: 'BOOT failed' }), closeTransport: () => {},
  });
  const controller = new ProfilerSessionController({ executor, transportPath: () => '/official/arm64-v8a/transport' });
  await assert.rejects(() => controller.start('art', 'serial-A', 1234, 'com.example.app'), /BOOT failed/);
  assert.equal(controller.snapshot().state, 'failed');
  assert.equal(controller.snapshot().error.includes('BOOT failed'), true);
  assert.equal(controller['localDirectory'], undefined);
});

test('invalid target and cancellation do not report success and cleanup is idempotent', async () => {
  const { executor } = fixture();
  const invalid = new ProfilerSessionController({ executor });
  await assert.rejects(() => invalid.start('art', 'serial-A', 9999, 'com.example.app'), /not owned/);
  assert.equal(invalid.snapshot().state, 'failed');
  const abort = new AbortController();
  abort.abort(new Error('cancelled by test'));
  const cancelled = new ProfilerSessionController({ executor });
  await assert.rejects(() => cancelled.start('art', 'serial-A', 1234, 'com.example.app', abort.signal));
  assert.equal(cancelled.snapshot().state, 'cancelled');
  assert.equal(cancelled['localDirectory'], undefined);
  await cancelled.cleanup();
});

test('empty raw fails before parser and reports failed', async () => {
  const { executor, rawPath } = fixture();
  const controller = new ProfilerSessionController({ executor, transportPath: () => '/official/arm64-v8a/transport' });
  await controller.start('art', 'serial-A', 1234, 'com.example.app');
  const localDirectory = controller['localDirectory'];
  assert.equal(fs.existsSync(rawPath), false);
  await assert.rejects(() => controller.stop(), /raw 文件/);
  assert.equal(controller.snapshot().state, 'failed');
  assert.equal(fs.existsSync(localDirectory), false);
});
