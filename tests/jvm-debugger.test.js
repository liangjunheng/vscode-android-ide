/**
 * 功能点：JVM 真实引擎注册、参数准备与只读协议诊断。
 * 受影响对象：registerJvmDebugger、共享 JDK、verifyDebuggerJava、android-jvm descriptor 与所属 Android Attach 诊断回调。
 * 复现路径：Node>=22，VM 加载真实源码，替换宿主、文件系统和 Java 探测；构造 Launch/Attach 与 JDK 更换。
 * 测试范围：准确 executable 参数、项目 JDK 按显式根/工作区根隔离、无工作区、版本/JDI、禁止换用其他 JDK、独立引擎日志文件、诊断回调异常、非法类型、启动失败通知与只读诊断。
 * 执行入口：node --test tests/jvm-debugger.test.js。
 * 预期结果：真实 JAR 直接处理 DAP，无 provider、代理、设备调用或子会话，诊断不改消息且保留连接错误。
 * 判据：descriptor、设置、原始错误、日志和 JDK 发现全部符合断言；不支持的宿主或模块调用立即失败。
 */
const nodeTest = require('node:test');
const { bounded } = require('./fixture/android-public.cjs');

/** 功能：限定 JVM 边界场景等待；输入名称和步骤；输出原结果或明确超时，不运行外部 Java。 */
function test(name, body) { return nodeTest(name, { timeout: 5000 }, t => bounded(Promise.resolve().then(() => body(t)), name, 4000)); }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/** 功能：隔离加载真实入口；输入设置及失败条件；输出注册记录、文件操作和可调用 factory，不提供设备 API。 */
class FixtureJdkError extends Error {}

function fixture(options = {}) {
  const f = { registrations: [], trackers: [], settings: [], reads: [], disposed: [], homes: [], verified: [], checked: [], directories: [], projectRoots: [], jdkFailures: [], startupFailures: [], diagnostics: [], warnings: [], values: options.settings ?? {}, home: options.home ?? '/jdk with spaces' };
  const uri = fsPath => ({ fsPath });
  const vscode = {
    Uri: { joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
    DebugAdapterExecutable: class {
      /** 功能：记录真实 descriptor 构造参数；输入 Java 与参数；输出可断言的 executable。 */
      constructor(command, args) { this.command = command; this.args = Array.from(args); }
    },
    window: { createOutputChannel() { assert.fail('JVM 注册不得创建独立输出通道'); } },
    workspace: { getConfiguration(section, folder) {
      f.settings.push([section, folder]);
      return { get(key, fallback) { f.reads.push(key); return Object.hasOwn(f.values, key) ? f.values[key] : fallback; } };
    } },
    debug: {
      registerDebugAdapterDescriptorFactory(type, factory) { f.registrations.push([type, factory]); return { dispose: () => f.disposed.push('descriptor') }; },
      registerDebugAdapterTrackerFactory(type, factory) { f.trackers.push([type, factory]); return { dispose: () => f.disposed.push('tracker') }; },
    },
  };
  const deps = {
    vscode,
    fs: {
      existsSync(file) { f.checked.push(file); return options.jarExists !== false; },
      mkdirSync(directory, flags) {
        f.directories.push([directory, flags.recursive]);
        if (options.directoryError) throw options.directoryError;
      },
    },
    // 功能：按会话项目根提供受控 JDK；输入显式根、工作区根或 undefined；输出路径并记录根；验证：项目隔离和 descriptor 全部用例。
    '../../android-compiler/gradleJavaHome': { GradleJdkError: FixtureJdkError, requireGradleJavaRuntime(projectRoot) {
      f.projectRoots.push(projectRoot);
      const home = options.homeForRoot ? options.homeForRoot(projectRoot) : f.home;
      f.homes.push(home);
      if (options.homeError) throw options.homeError;
      return { home, java: path.join(home, 'bin', 'java') };
    } },
    './java': { async verifyDebuggerJava(java) {
      f.verified.push(java);
      if (options.javaError) throw options.javaError;
    } },
  };
  const module = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-debugger/jvm-debugger/adapter.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, console: { warn: (...args) => f.warnings.push(args) }, require(id) { assert.ok(Object.hasOwn(deps, id), '禁止额外依赖：' + id); return deps[id]; } });
  const context = { subscriptions: [], extensionUri: uri('/extension with spaces'), logUri: uri('/session logs') };
  module.exports.registerJvmDebugger(context, error => f.jdkFailures.push(error),
    (session, message) => { f.diagnostics.push([session.id, message]); if (options.diagnosticError) throw options.diagnosticError; },
    (session, error) => f.startupFailures.push([session, error]));
  return Object.assign(f, { api: module.exports, context, vscode, factory: f.registrations[0]?.[1], trackerFactory: f.trackers[0][1] });
}

/** 功能：构造已完成配置准备的引擎会话；输入覆盖配置与会话 ID；输出不含设备准备行为的会话。 */
function session(configuration = {}, id = 'session-1') {
  return { id, type: 'android-jvm', workspaceFolder: { uri: { fsPath: '/project' } }, configuration: { type: 'android-jvm', name: 'JVM', request: 'attach', hostName: '127.0.0.1', port: 8700, ...configuration } };
}

/** 功能：复现 JVM descriptor 的诊断回调异常；输入持续抛错的 Output 边界；输出真实 descriptor 或原始 JDK 错误并发出 W 警告；验证：本文件定向入口。 */
test('JVM diagnostic failures preserve descriptor and original JDK errors', async () => {
  const outputFailure = new Error('模拟 Output 不可用');
  const success = fixture({ diagnosticError: outputFailure });
  const descriptor = await success.factory.createDebugAdapterDescriptor(session());
  assert.equal(descriptor.command, path.join('/jdk with spaces', 'bin', 'java'));
  assert.ok(success.warnings.length >= 3);
  assert.ok(success.warnings.every(args => String(args[0]).startsWith('W:') && args[1] === outputFailure));
  const original = new FixtureJdkError('真实 JDK 不可用');
  const failed = fixture({ diagnosticError: outputFailure, homeError: original }), input = session();
  await assert.rejects(failed.factory.createDebugAdapterDescriptor(input), error => error === original);
  assert.deepEqual(failed.jdkFailures, [original]);
  assert.deepEqual(failed.startupFailures, [[input, original]]);
  assert.ok(failed.warnings.length >= 2);
});

// 功能：覆盖 Launch/Attach 入口；输入已准备配置；输出唯一真实 executable，不注册 provider 或子会话。
test('JVM registers one real executable factory and one read-only tracker for launch and attach', async () => {
  const f = fixture();
  assert.equal(f.registrations.length, 1); assert.equal(f.registrations[0][0], 'android-jvm');
  assert.equal(f.trackers.length, 1); assert.equal(f.trackers[0][0], 'android-jvm');
  assert.equal(f.api.JVM_DEBUG_TYPE, 'android-jvm');
  for (const request of ['launch', 'attach']) {
    const input = session({ request }, request);
    const before = JSON.stringify(input);
    const descriptor = await f.factory.createDebugAdapterDescriptor(input);
    assert.ok(descriptor instanceof f.vscode.DebugAdapterExecutable);
    assert.equal(descriptor.command, path.join('/jdk with spaces', 'bin', 'java'));
    assert.deepEqual(descriptor.args, ['-Xmx512m', '-jar', path.join('/extension with spaces', 'resources', 'jvm-debugger', 'kotlin-debug-adapter.jar'), '--log-file', path.join('/session logs', `jvm-${request}.log`), '--log-level', 'INFO']);
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual(f.settings.at(-1), ['android-ide.jvmDebugger', input.workspaceFolder.uri]);
  }
  assert.deepEqual(f.homes, [f.home, f.home]);
  assert.deepEqual(f.projectRoots, ['/project', '/project']);
  assert.deepEqual(f.verified, Array(2).fill(path.join(f.home, 'bin', 'java')));
  assert.equal(f.reads.includes('javaHome'), false);
  assert.deepEqual(f.directories, [['/session logs', true], ['/session logs', true]]);
  assert.equal(f.context.subscriptions.length, 2);
  for (const disposable of f.context.subscriptions) disposable.dispose();
  assert.deepEqual(f.disposed, ['tracker', 'descriptor']);
});

// 功能点：JVM JDK 严格归属会话项目；受影响对象：descriptor 和 requireGradleJavaRuntime。
// 复现路径：同一工作区分别传两个显式项目根，再移除显式根和工作区。
// 测试范围：显式根优先、null/undefined 使用工作区、无工作区透传 undefined、切回原项目不缓存路径。
// 执行入口：node --test tests/jvm-debugger.test.js；预期结果：每次只启动对应 JDK；判据：根、Java 命令、验证次数及原配置完全匹配。
test('JVM selects the session project JDK before its workspace folder without cross-root reuse', async () => {
  const firstRoot = path.resolve('/workspace/first'), secondRoot = path.resolve('/workspace/second');
  const homes = new Map([[firstRoot, path.join(firstRoot, 'jdk')], [secondRoot, path.join(secondRoot, 'jdk')], ['/project', '/workspace jdk'], [undefined, '/no project jdk']]);
  const f = fixture({ homeForRoot: root => { assert.ok(homes.has(root), '未预期的项目根'); return homes.get(root); } });
  const inputs = [session({ androidProjectRoot: firstRoot }), session({ androidProjectRoot: secondRoot }), session(), session({ androidProjectRoot: null }), session({ androidProjectRoot: firstRoot }), session()];
  delete inputs.at(-1).workspaceFolder;
  const roots = [firstRoot, secondRoot, '/project', '/project', firstRoot, undefined];
  for (const [index, input] of inputs.entries()) {
    const before = JSON.stringify(input);
    const descriptor = await f.factory.createDebugAdapterDescriptor(input);
    assert.equal(descriptor.command, path.join(homes.get(roots[index]), 'bin', 'java'));
    assert.equal(JSON.stringify(input), before);
  }
  assert.deepEqual(f.projectRoots, roots);
  assert.deepEqual(f.homes, roots.map(root => homes.get(root)));
  assert.deepEqual(f.verified, roots.map(root => path.join(homes.get(root), 'bin', 'java')));
});

// 功能：读取所属目录设置；输入带空格参数与 JDK；输出未经 shell 拼接的准确参数及独立会话日志。
test('JVM executable respects workspace settings and isolates session log files', async () => {
  const settings = { javaHome: '/ignored old setting', adapterJvmArgs: ['-Xmx1g', '-Dlabel=hello world'], logLevel: 'WARN' };
  const f = fixture({ settings, home: '/first shared jdk' });
  const first = await f.factory.createDebugAdapterDescriptor(session({}, 'one'));
  f.home = '/second shared jdk';
  const second = await f.factory.createDebugAdapterDescriptor(session({}, 'two'));
  assert.deepEqual(first.args.slice(0, 2), settings.adapterJvmArgs);
  assert.equal(first.args.at(-1), 'WARN');
  assert.equal(first.args[first.args.indexOf('--log-file') + 1], path.join(f.context.logUri.fsPath, 'jvm-one.log'));
  assert.equal(second.args[second.args.indexOf('--log-file') + 1], path.join(f.context.logUri.fsPath, 'jvm-two.log'));
  assert.deepEqual(f.homes, ['/first shared jdk', '/second shared jdk']);
  assert.equal(first.command, path.join('/first shared jdk', 'bin', 'java'));
  assert.equal(second.command, path.join('/second shared jdk', 'bin', 'java'));
  assert.equal(f.reads.includes('javaHome'), false);
  assert.deepEqual(settings.adapterJvmArgs, ['-Xmx1g', '-Dlabel=hello world']);
});

// 功能：会话参数显式覆盖设置；输入空数组和 TRACE；输出无默认 JVM 参数且不修改用户数组。
test('JVM session arguments override settings including an explicitly empty array', async () => {
  const f = fixture({ settings: { adapterJvmArgs: ['-Xmx1g'], logLevel: 'WARN' } });
  const args = Object.freeze([]);
  const descriptor = await f.factory.createDebugAdapterDescriptor(session({ adapterJvmArgs: args, logLevel: 'TRACE' }));
  assert.equal(descriptor.args[0], '-jar'); assert.equal(descriptor.args.at(-1), 'TRACE');
  const custom = Object.freeze(['-ea']);
  const next = await f.factory.createDebugAdapterDescriptor(session({ adapterJvmArgs: custom }));
  assert.equal(next.args[0], '-ea'); assert.equal(next.args.at(-1), 'WARN');
  assert.deepEqual(Array.from(custom), ['-ea']);
});

// 功能：拒绝缺失 JAR；输入不存在的内置路径；输出明确路径错误且不查找 JDK 或创建日志目录。
test('JVM rejects a missing bundled JAR before runtime preparation', async () => {
  const f = fixture({ jarExists: false }), input = session();
  let failure;
  await assert.rejects(f.factory.createDebugAdapterDescriptor(input), error => { failure = error; return /JAR 不存在/.test(error.message); });
  assert.deepEqual(f.startupFailures, [[input, failure]]);
  assert.deepEqual(f.checked, [path.join('/extension with spaces', 'resources', 'jvm-debugger', 'kotlin-debug-adapter.jar')]);
  assert.deepEqual(f.homes, []); assert.deepEqual(f.directories, []);
});

// 功能：校验设置和会话参数；输入非法数组、日志级别与 javaHome；输出类型错误且无准备副作用。
test('JVM rejects malformed user arguments and settings without preparing the runtime', async () => {
  for (const value of ['-Xmx1g', null, 1, {}, [1], ['-ea', null]]) {
    for (const source of ['settings', 'session']) {
      const f = fixture({ settings: source === 'settings' ? { adapterJvmArgs: value } : {} });
      await assert.rejects(f.factory.createDebugAdapterDescriptor(session(source === 'session' ? { adapterJvmArgs: value } : {})), /adapterJvmArgs 必须是字符串数组/);
      assert.deepEqual(f.homes, []); assert.deepEqual(f.checked, []); assert.deepEqual(f.directories, []);
    }
  }
  for (const value of [null, 1, [], 'debug', 'VERBOSE', '']) {
    for (const source of ['settings', 'session']) {
      const f = fixture({ settings: source === 'settings' ? { logLevel: value } : {} });
      await assert.rejects(f.factory.createDebugAdapterDescriptor(session(source === 'session' ? { logLevel: value } : {})), /logLevel 必须是/);
      assert.deepEqual(f.homes, []); assert.deepEqual(f.directories, []);
    }
  }
});

// 功能：共享配置失败后保持原始错误，不启动探测或创建日志；输入本机 JSON 的 JDK 配置错误；输出相同对象。
test('JVM does not select a different JDK when shared configuration fails', async () => {
  const error = new FixtureJdkError('Invalid .vscode/android-ide.local.json: gradle.java.home');
  const f = fixture({ homeError: error, settings: { javaHome: '/unused' } });
  await assert.rejects(f.factory.createDebugAdapterDescriptor(session()), actual => actual === error);
  assert.deepEqual(f.verified, []);
  assert.deepEqual(f.jdkFailures, [error]);
  assert.deepEqual(f.directories, []);
});

// 功能：保留准备失败原始对象；输入 JDK 与目录错误；输出同一错误而非包装、吞掉或替换。
test('JVM preserves original runtime and log directory errors', async () => {
  for (const key of ['javaError', 'directoryError']) {
    const error = Object.assign(new Error('original failure'), { code: 'EACCES' });
    const f = fixture({ [key]: error });
    const input = session();
    await assert.rejects(f.factory.createDebugAdapterDescriptor(input), actual => actual === error);
    assert.deepEqual(f.startupFailures, [[input, error]]);
    assert.ok(f.diagnostics.some(([, message]) => message.includes('启动准备失败') && message.includes(error.message)));
  }
});

// 功能：默认不注册协议观测；输入未显式开启 traceProtocol 的会话；输出 undefined，不承担错误或退出归属。
test('JVM protocol tracing is absent by default', () => {
  const f = fixture(), input = session();
  assert.equal(f.trackerFactory.createDebugAdapterTracker(input), undefined);
  assert.deepEqual(f.diagnostics, []);
  assert.deepEqual(f.settings, [['android-ide.jvmDebugger', input.workspaceFolder.uri]]);
});

// 功能：显式追踪保留连接失败原文；输入冻结报文；输出所属会话诊断，错误/退出由 DebugRun tracker 管理。
test('JVM protocol tracing forwards both directions without owning errors or exits', () => {
  const f = fixture({ settings: { traceProtocol: true } }), input = session();
  const tracker = f.trackerFactory.createDebugAdapterTracker(input);
  const request = Object.freeze({ type: 'request', seq: 3, command: 'runInTerminal', arguments: Object.freeze({ args: Object.freeze(['中文']) }) });
  const response = Object.freeze({ type: 'response', seq: 4, request_seq: 2, command: 'attach', success: false, message: 'java.net.ConnectException: Connection refused', body: Object.freeze({ error: Object.freeze({ id: 42, format: 'original JVM connection error' }) }) });
  const before = JSON.stringify([request, response]);
  assert.equal(tracker.onWillReceiveMessage(request), undefined);
  assert.equal(tracker.onDidSendMessage(response), undefined);
  assert.equal(JSON.stringify([request, response]), before);
  assert.deepEqual(f.diagnostics, [[input.id, '--> ' + JSON.stringify(request)], [input.id, '<-- ' + JSON.stringify(response)]]);
  for (const callback of ['onError', 'onExit', 'onDidStartDebugSession']) assert.equal(tracker[callback], undefined);
});

/** 功能：验证协议诊断回调异常不逃出宿主；输入持续抛错回调；输出两个 W 警告，不修改报文；验证：本测试入口。 */
test('JVM tracker diagnostic failures cannot escape protocol callbacks', () => {
  const diagnosticError = new Error('写入失败');
  const f = fixture({ settings: { traceProtocol: true }, diagnosticError });
  const tracker = f.trackerFactory.createDebugAdapterTracker(session());
  assert.doesNotThrow(() => tracker.onWillReceiveMessage({ type: 'request', command: 'attach' }));
  assert.doesNotThrow(() => tracker.onDidSendMessage({ type: 'response', command: 'attach', success: true }));
  assert.equal(f.warnings.length, 2);
  assert.ok(f.warnings.every(args => String(args[0]).startsWith('W:') && args[1] === diagnosticError));
});

// 功能：隔离追踪开关快照；输入不同会话配置；输出只记录启用会话。
test('JVM tracing choice belongs to each session', () => {
  const f = fixture(), silent = f.trackerFactory.createDebugAdapterTracker(session());
  f.values.traceProtocol = true;
  const traced = f.trackerFactory.createDebugAdapterTracker(session({}, 'second'));
  assert.equal(silent, undefined);
  traced.onDidSendMessage({ seq: 2 });
  assert.deepEqual(f.diagnostics, [['second', '<-- {"seq":2}']]);
});

// 功能：旧独立诊断入口已删除；输入真实模块导出；输出只有统一注册，不产生额外通道。
test('JVM exposes only the unified engine and diagnostic registration', () => {
  const f = fixture();
  assert.equal(f.api.registerJvmDiagnostics, undefined);
  assert.equal(f.registrations.length, 1); assert.equal(f.trackers.length, 1);
  assert.equal(f.context.subscriptions.length, 2);
  assert.deepEqual(f.checked, []); assert.deepEqual(f.directories, []); assert.deepEqual(f.homes, []);
});

// 功能：验证扩展自有命名空间和本机 JDK 配置迁移；输入公开贡献；输出保留 JVM 选项而不再贡献旧共享 JDK 设置。
test('JVM settings use extension-owned namespace at the engine boundary', () => {
  const properties = require('../package.json').contributes.configuration.properties;
  assert.equal(Object.keys(properties).some(key => key.startsWith('kotlinDebugger.')), false);
  for (const key of ['adapterJvmArgs', 'traceProtocol', 'logLevel']) assert.ok(Object.hasOwn(properties, 'android-ide.jvmDebugger.' + key));
  assert.equal(Object.hasOwn(properties, 'android-ide.gradle.java.home'), false);
  assert.equal(Object.hasOwn(properties, 'android-ide.jvmDebugger.javaHome'), false);
});

// 功能：校验传入的准确 Java 路径；输入旧 Java、缺 JDI 与有效 JDK；输出携带本机配置诊断位置和准确 Java 的原错误或验证缓存，不调用 shell。
test('the selected JDK must provide Java 17 and jdk.jdi without invoking shells', async () => {
  const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/android-debugger/jvm-debugger/java.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  const java = path.join('/selected jdk', 'bin', 'java');
  for (const [version, jdi, accepted] of [[8, true, false], [17, false, false], [17, true, true], [21, true, true]]) {
    const module = { exports: {} }, calls = [];
    const deps = {
      '../../android-compiler/gradleJavaHome': { GRADLE_JDK_HOME_CONFIG: '.vscode/android-ide.local.json: gradleJdkHome', GradleJdkError: class extends Error {} },
      'node:child_process': { execFile(command, args, options, callback) {
        calls.push({ command, args: Array.from(args), shell: options.shell });
        callback(null, args[0] === '-version' ? '' : jdi ? `jdk.jdi@${version}` : 'java.base@17', args[0] === '-version' ? `openjdk version "${version}.0.1"` : '');
      } },
      'node:util': { promisify: fn => (...args) => new Promise((resolve, reject) => fn(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))) },
    };
    vm.runInNewContext(source, { module, exports: module.exports, require: id => { assert.ok(Object.hasOwn(deps, id), id); return deps[id]; } });
    const { parseJavaVersion, verifyDebuggerJava } = module.exports;
    assert.equal(parseJavaVersion('java version "1.8.0_402"'), 8);
    assert.equal(parseJavaVersion('openjdk version "21.0.4"'), 21);
    assert.equal(parseJavaVersion('not java'), 0);
    if (accepted) {
      await verifyDebuggerJava(java);
      await verifyDebuggerJava(java);
      assert.equal(calls.length, 2);
    } else await assert.rejects(verifyDebuggerJava(java), error => {
      assert.match(error.message, version < 17 ? /JDK 17/ : /jdk\.jdi/);
      assert.ok(error.message.includes(deps['../../android-compiler/gradleJavaHome'].GRADLE_JDK_HOME_CONFIG));
      assert.ok(error.message.includes(java));
      return true;
    });
    assert.deepEqual(calls.map(call => call.args[0]), version < 17 ? ['-version'] : ['-version', '--list-modules']);
    assert.ok(calls.every(call => call.command === java && call.shell === undefined));
  }
});
