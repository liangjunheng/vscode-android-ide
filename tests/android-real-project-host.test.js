const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { transformSync } = require('esbuild');
const runner = require('./fixtures/android-debugger/project-host-runner.cjs');
const shared = require('./fixtures/android-debugger/host-runner.cjs');
const root = path.resolve(__dirname, '..');

/** 输入实际文件，返回证据 SHA256；真实验收记录 APK/source/current extension 身份。 */
function hash(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

/**
 * 功能：解析真实工程验收的显式输入，不猜测业务工程、模块、变体、包名或源码断点。
 * 输入：授权环境；JSON 预期分别为 [{modulePath,variant}] 和 [{name,type,value,expandable}]，均不可为空。
 * 输出：模型选择及严格预期；缺少或非法输入在读取工程、启动 Gradle 或访问设备前失败。
 * 验证：本文件配置边界用例覆盖每项缺失、非法 JSON、空预期、重复来源与非法身份。
 */
function configuration(env) {
  const keys = ['ANDROID_REAL_PROJECT_ROOT', 'ANDROID_REAL_PROJECT_MODULE', 'ANDROID_REAL_PROJECT_VARIANT',
    'ANDROID_REAL_PROJECT_APK', 'ANDROID_REAL_PROJECT_SOURCE', 'ANDROID_REAL_PROJECT_PACKAGE',
    'ANDROID_REAL_PROJECT_PRODUCERS', 'ANDROID_REAL_PROJECT_BREAKPOINT', 'ANDROID_REAL_PROJECT_NEXT',
    'ANDROID_REAL_PROJECT_FRAME', 'ANDROID_REAL_PROJECT_LOCALS', 'ANDROID_DEBUG_TEST_SERIAL', 'ADB', 'VSCODE_PATH'];
  for (const key of keys) assert.ok(typeof env[key] === 'string' && env[key].trim(), 'Missing ' + key);
  for (const key of ['ANDROID_REAL_PROJECT_ROOT', 'ANDROID_REAL_PROJECT_APK', 'ANDROID_REAL_PROJECT_SOURCE', 'ADB', 'VSCODE_PATH']) assert.ok(path.isAbsolute(env[key]), key + ' must be absolute');
  const modulePath = env.ANDROID_REAL_PROJECT_MODULE;
  const variant = env.ANDROID_REAL_PROJECT_VARIANT;
  const validModule = value => typeof value === 'string' && (value === ':' || /^(:[A-Za-z0-9_.-]+)+$/.test(value));
  const validVariant = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]*$/.test(value);
  assert.ok(validModule(modulePath), 'Invalid ANDROID_REAL_PROJECT_MODULE');
  assert.ok(validVariant(variant), 'Invalid ANDROID_REAL_PROJECT_VARIANT');
  assert.match(env.ANDROID_REAL_PROJECT_PACKAGE, /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/);
  const producers = JSON.parse(env.ANDROID_REAL_PROJECT_PRODUCERS);
  assert.ok(Array.isArray(producers) && producers.length > 0, 'Missing expected producers');
  const identities = producers.map(producer => {
    assert.ok(producer && validModule(producer.modulePath) && validVariant(producer.variant), 'Invalid expected producer');
    return producer.modulePath + '/' + producer.variant;
  });
  assert.equal(new Set(identities).size, identities.length, 'Duplicate expected producer');
  assert.ok(identities.includes(modulePath + '/' + variant), 'Expected producers must include selected module/variant');
  const expected = { frameName: env.ANDROID_REAL_PROJECT_FRAME, expectedLocals: JSON.parse(env.ANDROID_REAL_PROJECT_LOCALS) };
  runner.validateExpectations(expected);
  return { modulePath, variant, packageName: env.ANDROID_REAL_PROJECT_PACKAGE, producers,
    breakpointStatement: env.ANDROID_REAL_PROJECT_BREAKPOINT, nextStatement: env.ANDROID_REAL_PROJECT_NEXT, ...expected };
}

/** 输入当前授权环境，验证显式文件和唯一源码语句后输出实际文件；不启用时不触碰设备，启用后缺前置必须失败。 */
function prerequisites(env) {
  const selected = configuration(env);
  const projectRoot = fs.realpathSync(env.ANDROID_REAL_PROJECT_ROOT);
  assert.ok(fs.statSync(projectRoot).isDirectory(), 'Project root not directory');
  const source = fs.realpathSync(env.ANDROID_REAL_PROJECT_SOURCE);
  const apk = fs.realpathSync(env.ANDROID_REAL_PROJECT_APK);
  const code = fs.realpathSync(env.VSCODE_PATH);
  const wrapper = path.join(projectRoot, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  for (const file of [source, apk, code, env.ADB, wrapper, path.join(root, 'dist/extension.js'), path.join(root, 'dist/android-jvm-debugger.js')]) assert.ok(fs.statSync(file).isFile(), 'Prerequisite not file ' + file);
  const text = fs.readFileSync(source, 'utf8');
  const breakpointLine = runner.sourceLine(text, selected.breakpointStatement);
  const nextLine = runner.sourceLine(text, selected.nextStatement);
  assert.notEqual(breakpointLine, nextLine, 'Breakpoint and next must be distinct');
  return { ...selected, projectRoot, source, apk, code, wrapper, breakpointLine, nextLine };
}

/** 输入真实 producer 模型，按生产 Build provider 过滤不存在根；权限/非目录错误不默认忽略。 */
function existingSourceRoots(model) {
  return model.roots.filter(item => item.kind === 'java' || item.kind === 'kotlin').flatMap(item => {
    try { assert.ok(fs.statSync(item.path).isDirectory(), 'Source root not directory'); return [fs.realpathSync(item.path)]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
}

/** 输入原生 child，输出真实关闭结果；取消只终止自有进程，等待 close 后才拒绝，保留 stdout/stderr 日志。 */
function childExit(child, signal) {
  return new Promise((resolve, reject) => {
    let failure;
    const abort = () => { failure = signal.reason; child.kill(); };
    const error = cause => { failure = cause; };
    child.on('error', error);
    child.once('close', (code, sig) => {
      signal?.removeEventListener('abort', abort);
      child.removeListener('error', error);
      failure ? reject(failure) : resolve({ code, signal: sig });
    });
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
}

/**
 * 功能：以调用方预期严格核对本次查询的 app、模块、变体与全部 Java/Kotlin producer，确认断点文件属于查询源码根。
 * 输入：当前生产模型及显式配置；不使用旧模型、固定来源数量或包名推断。
 * 输出：存在的源码根；身份不符、来源缺失/多余或源码不属于模型时失败。
 * 验证：本文件模型边界用例覆盖包名、选择、来源变体、来源增删和源码越界。
 */
function assertModel(model, info) {
  assert.equal(fs.realpathSync(model.projectRoot), info.projectRoot, 'Project identity mismatch');
  assert.equal(model.modulePath, info.modulePath, 'Module identity mismatch');
  assert.equal(model.variant, info.variant, 'Variant identity mismatch');
  assert.equal(model.applicationId, info.packageName, 'Application identity mismatch');
  const actual = model.roots.filter(item => item.kind === 'java' || item.kind === 'kotlin').map(item => item.modulePath + '/' + item.variant);
  const expected = info.producers.map(item => item.modulePath + '/' + item.variant);
  assert.deepEqual([...new Set(actual)].sort(), expected.slice().sort(), 'Source producer identity mismatch');
  const sourceRoots = existingSourceRoots(model);
  for (const producer of info.producers) {
    const producerRoots = model.roots.filter(item => item.modulePath === producer.modulePath && item.variant === producer.variant);
    assert.ok(existingSourceRoots({ roots: producerRoots }).length > 0, 'No existing source roots for ' + producer.modulePath + '/' + producer.variant);
  }
  assert.ok(sourceRoots.length > 0, 'No existing source roots');
  assert.ok(sourceRoots.some(directory => {
    const relative = path.relative(directory, info.source);
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }), 'Requested source does not belong to queried source roots');
  return sourceRoots;
}

/** 加载当前生产 AGP 模型 API，按显式模块和变体查询；不复制源码发现逻辑或猜 src/main 根，记录全部 producer 来源。 */
async function discover(selection, run, signal) {
  const loaded = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(root, 'src/android-compiler/androidProjectModel.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module: loaded, exports: loaded.exports, require, AbortController }, { filename: 'androidProjectModel.ts' });
  return loaded.exports.discoverVariantSources(selection, run, signal);
}

/** 输入只读资源快照，拒绝旧的本扩展 native UUID 资源；不删除别的 IDE forward/服务/cache。 */
function assertCleanSnapshot(snapshot) {
  assert.deepEqual(snapshot.ownedRemoteFiles, [], 'stale extension native file');
  assert.deepEqual(snapshot.ownedAppDirectories, [], 'stale extension native app directory');
  assert.deepEqual(snapshot.ownedServerProcesses, [], 'stale extension native server');
}

// 自有模型、源码与局部变量预期；仅供内存边界用例，绝不作为真实工程输入默认值。
const fixtureExpectations = {
  frameName: 'Screen.render',
  expectedLocals: [
    { name: 'this', type: 'dev.androidtools.projectfixture.Screen', value: 'Screen', expandable: true },
    { name: 'state', type: 'android.os.Bundle', value: 'null', expandable: false },
  ],
};

/**
 * 功能点：真实工程入口配置契约。
 * 受影响对象：configuration、prerequisites、project-host-runner 的显式局部变量预期。
 * 复现路径：仅构造内存环境，不读取外部业务工程；逐项移除输入、损坏身份和 JSON 预期。
 * 测试范围：全量配置、缺项、相对路径、非法模块/变体、空或重复来源与局部变量。
 * 执行入口：node --test tests/android-real-project-host.test.js。
 * 预期结果：完整显式配置保留原值，非法输入在启动任何进程前失败。
 * 判据：全部配置正反断言通过；不依赖任何业务工程、设备或构建产物。
 */
test('real project configuration requires explicit selection files and expectations', () => {
  const env = {
    ANDROID_REAL_PROJECT_ROOT: root, ANDROID_REAL_PROJECT_MODULE: ':fixture', ANDROID_REAL_PROJECT_VARIANT: 'fixtureDebug',
    ANDROID_REAL_PROJECT_APK: __filename, ANDROID_REAL_PROJECT_SOURCE: __filename, ANDROID_REAL_PROJECT_PACKAGE: 'dev.androidtools.projectfixture',
    ANDROID_REAL_PROJECT_PRODUCERS: JSON.stringify([{ modulePath: ':fixture', variant: 'fixtureDebug' }]),
    ANDROID_REAL_PROJECT_BREAKPOINT: 'checkpoint();', ANDROID_REAL_PROJECT_NEXT: 'afterCheckpoint();',
    ANDROID_REAL_PROJECT_FRAME: fixtureExpectations.frameName, ANDROID_REAL_PROJECT_LOCALS: JSON.stringify(fixtureExpectations.expectedLocals),
    ANDROID_DEBUG_TEST_SERIAL: 'fixture-device', ADB: __filename, VSCODE_PATH: __filename,
  };
  const actual = configuration(env);
  assert.equal(actual.modulePath, ':fixture'); assert.equal(actual.variant, 'fixtureDebug');
  assert.equal(actual.packageName, env.ANDROID_REAL_PROJECT_PACKAGE);
  assert.deepEqual(actual.producers, [{ modulePath: ':fixture', variant: 'fixtureDebug' }]);
  assert.equal(actual.frameName, fixtureExpectations.frameName);
  assert.deepEqual(actual.expectedLocals, fixtureExpectations.expectedLocals);
  assert.equal(actual.breakpointStatement, 'checkpoint();'); assert.equal(actual.nextStatement, 'afterCheckpoint();');
  for (const key of Object.keys(env)) {
    const missing = { ...env }; delete missing[key];
    assert.throws(() => configuration(missing), new RegExp('Missing ' + key));
    assert.throws(() => configuration({ ...env, [key]: '   ' }), new RegExp('Missing ' + key));
  }
  for (const key of ['ANDROID_REAL_PROJECT_ROOT', 'ANDROID_REAL_PROJECT_APK', 'ANDROID_REAL_PROJECT_SOURCE', 'ADB', 'VSCODE_PATH']) assert.throws(() => configuration({ ...env, [key]: 'relative/path' }), /must be absolute/);
  for (const [key, value] of [
    ['ANDROID_REAL_PROJECT_MODULE', 'fixture'], ['ANDROID_REAL_PROJECT_VARIANT', 'bad variant'], ['ANDROID_REAL_PROJECT_PACKAGE', 'not-a-package'],
    ['ANDROID_REAL_PROJECT_PRODUCERS', '{'], ['ANDROID_REAL_PROJECT_PRODUCERS', '[]'],
    ['ANDROID_REAL_PROJECT_PRODUCERS', '[{"modulePath":":other","variant":"fixtureDebug"}]'],
    ['ANDROID_REAL_PROJECT_PRODUCERS', '[{"modulePath":":fixture","variant":"fixtureDebug"},{"modulePath":":fixture","variant":"fixtureDebug"}]'],
    ['ANDROID_REAL_PROJECT_PRODUCERS', '[{"modulePath":":fixture"}]'],
    ['ANDROID_REAL_PROJECT_LOCALS', '{'], ['ANDROID_REAL_PROJECT_LOCALS', '[]'],
    ['ANDROID_REAL_PROJECT_LOCALS', '[{"name":"value","type":"int","value":"41"}]'],
    ['ANDROID_REAL_PROJECT_LOCALS', JSON.stringify([fixtureExpectations.expectedLocals[0], fixtureExpectations.expectedLocals[0]])],
  ]) assert.throws(() => configuration({ ...env, [key]: value }));
});

/**
 * 功能点：当前查询模型必须精确匹配调用方预期。
 * 受影响对象：assertModel、existingSourceRoots、真实工程调试源码根。
 * 复现路径：以仓库现有测试文件作为自有源码，构造内存模型并逐项污染身份和来源。
 * 测试范围：app/项目/模块/变体、producer 全集与变体、源码归属和缺少已存在源码根。
 * 执行入口：node --test tests/android-real-project-host.test.js。
 * 预期结果：仅完整匹配模型可用；不减少原有 app 与 producer 断言。
 * 判据：正向精确根断言和全部反向拒绝断言通过，无 Gradle 或设备调用。
 */
test('real project model strictly matches requested identity producers and source membership', () => {
  const info = { projectRoot: fs.realpathSync(root), source: fs.realpathSync(__filename), modulePath: ':fixture', variant: 'fixtureDebug', packageName: 'dev.androidtools.projectfixture', producers: [{ modulePath: ':fixture', variant: 'fixtureDebug' }, { modulePath: ':library', variant: 'libraryDebug' }] };
  const model = { projectRoot: info.projectRoot, modulePath: info.modulePath, variant: info.variant, applicationId: info.packageName, roots: [
    { kind: 'kotlin', path: __dirname, modulePath: ':fixture', variant: 'fixtureDebug' },
    { kind: 'java', path: path.join(root, 'src'), modulePath: ':library', variant: 'libraryDebug' },
  ] };
  assert.deepEqual(assertModel(model, info), [fs.realpathSync(__dirname), fs.realpathSync(path.join(root, 'src'))]);
  for (const changed of [
    { ...model, projectRoot: __dirname }, { ...model, modulePath: ':other' }, { ...model, variant: 'otherDebug' },
    { ...model, applicationId: 'dev.androidtools.other' }, { ...model, applicationId: undefined },
    { ...model, roots: model.roots.slice(0, 1) },
    { ...model, roots: [...model.roots, { ...model.roots[0], modulePath: ':extra' }] },
    { ...model, roots: [model.roots[0], { ...model.roots[1], variant: 'wrongDebug' }] },
    { ...model, roots: model.roots.map(item => ({ ...item, modulePath: undefined, variant: undefined })) },
    { ...model, roots: model.roots.map(item => ({ ...item, path: path.join(root, 'src') })) },
    { ...model, roots: model.roots.map(item => ({ ...item, path: path.join(root, 'missing-fixture-source') })) },
  ]) assert.throws(() => assertModel(changed, info));
});

// 严格动态源码、精确帧名及局部变量边界：不启动宿主或设备；真实 runner 与此测试共用断言。
test('real project boundary rejects missing prerequisites and wrong source line or typed locals', () => {
  assert.throws(() => prerequisites({}), /ANDROID_REAL_PROJECT_ROOT/);
  const clean = { ownedRemoteFiles: [], ownedAppDirectories: [], ownedServerProcesses: [] };
  assertCleanSnapshot(clean);
  for (const key of Object.keys(clean)) assert.throws(() => assertCleanSnapshot({ ...clean, [key]: ['dta-owned'] }));
  assert.equal(runner.sourceLine('// shifted\n\ncheckpoint();\nafterCheckpoint();', 'checkpoint();'), 3);
  assert.throws(() => runner.sourceLine('x\nx', 'x'), /unique/);
  assert.throws(() => runner.sourceLine('x', 'missing'), /unique/);
  const spec = { source: __filename, ...fixtureExpectations };
  runner.assertFrame({ source: { path: __filename }, name: 'Screen.render', line: 17 }, spec, 17);
  assert.throws(() => runner.assertFrame({ source: { path: __filename }, name: 'Screen.render', line: 18 }, spec, 17));
  assert.throws(() => runner.assertFrame({ source: { path: path.join(root, 'package.json') }, name: 'Screen.render', line: 17 }, spec, 17));
  assert.throws(() => runner.assertFrame({ source: { path: __filename }, name: 'Other.render', line: 17 }, spec, 17));
  const variables = [{ name: 'this', type: 'dev.androidtools.projectfixture.Screen', value: 'Screen', variablesReference: 10 }, { name: 'state', type: 'android.os.Bundle', value: 'null', variablesReference: 0 }];
  assert.deepEqual(runner.assertLocals({ variables }, spec), variables);
  for (const changed of [variables.slice(1), [...variables, variables[0]], [variables[0], { ...variables[1], type: 'java.lang.Object' }], [{ ...variables[0], value: 'null' }, variables[1]], [variables[0], { ...variables[1], value: '' }], [{ ...variables[0], variablesReference: 0 }, variables[1]], [variables[0], { ...variables[1], variablesReference: 1 }], [variables[0], { ...variables[1], variablesReference: -1 }]]) assert.throws(() => runner.assertLocals({ variables: changed }, spec));
  const scalar = { name: 'count', type: 'int', value: '41', variablesReference: 0 };
  assert.deepEqual(runner.assertLocals({ variables: [scalar] }, { frameName: 'Counter.tick', expectedLocals: [{ name: 'count', type: 'int', value: '41', expandable: false }] }), [scalar]);
  assert.throws(() => runner.assertLocals({ variables }, { frameName: spec.frameName }), /expectedLocals/);
  assert.deepEqual(existingSourceRoots({ roots: [{ kind: 'java', path: __dirname }, { kind: 'java', path: path.join(__dirname, 'missing-source-root') }, { kind: 'jniLibs', path: __dirname }] }), [fs.realpathSync(__dirname)]);
});

/**
 * 功能点：真实工程 runner 的 canonical JVM 配置、精确 DAP 观测和退出清理边界。
 * 受影响对象：project-host-runner.runWithApi、真实源码断点、栈帧、局部变量及自有订阅。
 * 复现路径：注入 VS Code API，使用当前测试源码和显式目标，依次模拟正常、变量拒绝和单步拒绝。
 * 测试范围：android-debug/java 根、android-jvm tracker、项目源码根、PID、断点、next、locals 及失败清理。
 * 执行入口：node --test tests/android-real-project-host.test.js。
 * 预期结果：配置完整匹配核心入口，真实业务断言不以 startDebugging=true 代替断点、变量和单步结果。
 * 判据：所有配置及 DAP 断言成立，每条路径均释放断点和监听；runner 仍使用旧入口时必须失败，不进行别名转换。
 */
test('real project API boundary verifies exact source roots and cleanup on success and failure', async () => {
  for (const failure of [null, 'variables', 'next']) {
    let tracker;
    let disposed = false;
    let removed = false;
    let stepped = false;
    const requests = [];
    const spec = { source: __filename, projectRoot: root, moduleRoot: path.join(root, 'src'), variant: 'fixtureDebug', sourceRoots: [__dirname, path.join(root, 'src')], packageName: 'dev.androidtools.projectfixture', ...fixtureExpectations, serial: 'S', pid: 123, breakpointLine: 17, nextLine: 18, snapshot: async () => ['S tcp:1 jdwp:123'] };
    const session = { type: 'android-jvm', configuration: { type: 'android-jvm', android: true, request: 'attach', name: 'host-real-project-jvm', serial: spec.serial, pid: spec.pid, processId: spec.pid, packageName: spec.packageName, projectRoot: spec.projectRoot, sourcePaths: spec.sourceRoots }, async customRequest(command, args) {
      requests.push({ command, args });
      if (command === failure) throw new Error('denied ' + command);
      if (command === 'threads') return { threads: [{ id: 1 }] };
      if (command === 'stackTrace') return { stackFrames: [{ id: 10, source: { path: __filename }, name: 'Screen.render', line: stepped ? 18 : 17 }] };
      if (command === 'scopes') return { scopes: [{ name: 'Local', variablesReference: 9 }] };
      if (command === 'variables') return { variables: [{ name: 'this', type: 'dev.androidtools.projectfixture.Screen', value: 'Screen', variablesReference: 10 }, { name: 'state', type: 'android.os.Bundle', value: 'null', variablesReference: 0 }] };
      if (command === 'next') { stepped = true; tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: 1 } }); }
      return {};
    } };
    const fake = { Uri: { file: file => ({ fsPath: file }) }, Position: class { constructor(line) { this.line = line; } }, Location: class { constructor(uri, position) { this.uri = uri; this.position = position; } }, SourceBreakpoint: class { constructor(location) { this.location = location; } }, workspace: { workspaceFolders: [{ uri: { fsPath: root } }] }, debug: {
      registerDebugAdapterTrackerFactory(type, factory) { assert.equal(type, 'android-jvm'); tracker = factory.createDebugAdapterTracker(session); return { dispose() { disposed = true; } }; },
      addBreakpoints(items) { assert.equal(items[0].location.uri.fsPath, __filename); assert.equal(items[0].location.position.line, 16); },
      removeBreakpoints() { removed = true; },
      async startDebugging(folder, config) {
        assert.equal(folder, fake.workspace.workspaceFolders[0]);
        assert.equal(config.type, 'android-debug');
        assert.equal(config.mode, 'java');
        assert.equal(config.request, 'attach');
        assert.equal(config.name, 'host-real-project-jvm');
        assert.equal(config.serial, spec.serial);
        assert.equal(config.packageName, spec.packageName);
        assert.equal(config.pid, spec.pid);
        assert.equal(config.androidProjectRoot, spec.projectRoot);
        assert.equal(config.projectRoot, spec.projectRoot);
        assert.deepEqual(config.java.sourcePaths, spec.sourceRoots);
        assert.equal(Object.hasOwn(config, 'androidMode'), false);
        assert.equal(Object.hasOwn(config, 'appSrcRoot'), false);
        tracker.onDidSendMessage({ type: 'event', event: 'initialized' }); tracker.onDidSendMessage({ type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 1 } }); return true;
      },
    } };
    if (failure) await assert.rejects(runner.runWithApi(fake, spec, () => {}), new RegExp('denied ' + failure));
    else { const result = await runner.runWithApi(fake, spec, () => {}); assert.equal(result.next.line, 18); assert.deepEqual(requests.at(-1), { command: 'disconnect', args: { terminateDebuggee: false } }); }
    assert.equal(disposed, true); assert.equal(removed, true);
  }
});

/**
 * 功能点：显式授权任意真实工程的 VS Code JVM 调试验收，不修改用户源码或 launch.json，不清应用数据。
 * 受影响对象：生产 AGP 源码模型、内置 adapter、原源码断点/next/locals、APK 与设备自有资源生命周期。
 * 复现路径：先设置下述全部环境；APK 必须由调用方预先提供，本入口不推测或调用业务构建任务。
 * 输入文件：ANDROID_REAL_PROJECT_ROOT/APK/SOURCE、ADB、VSCODE_PATH 均为绝对路径，ANDROID_DEBUG_TEST_SERIAL 为授权串号。
 * 输入选择：ANDROID_REAL_PROJECT_MODULE/VARIANT/PACKAGE 分别为完整 Gradle 模块路径、精确变体与预期 applicationId。
 * 输入模型预期：ANDROID_REAL_PROJECT_PRODUCERS 为非空 JSON 数组 [{modulePath,variant}]，必须精确列出全部 Java/Kotlin 来源身份。
 * 输入调试预期：ANDROID_REAL_PROJECT_BREAKPOINT/NEXT 为源码中各唯一的整行语句，FRAME 为实际 DAP 帧名；
 * ANDROID_REAL_PROJECT_LOCALS 为非空 JSON 数组 [{name,type,value,expandable}]，逐项精确核对局部变量，未指定其他变量不作推断。
 * 测试范围：当前模型身份与来源全集、源码归属、精确停点和 next、变量字段、同 PID 存活、forward 与 native 资源清理。
 * 执行入口：配置全部必填环境后，ANDROID_REAL_PROJECT_HOST_TEST=1 node --test tests/android-real-project-host.test.js。
 * 预期结果：source-index/spec/DAP/result/resources 记录真实证据与 APK/源码/扩展哈希；断开后保留同一进程且清理自有资源。
 * 判据：缺输入或任一模型/调试/清理断言不符即失败；未显式启用时跳过真实宿主和设备，不合成通过结果。
 */
test('authorized real project VS Code JVM debugging', { skip: process.env.ANDROID_REAL_PROJECT_HOST_TEST !== '1' && 'ANDROID_REAL_PROJECT_HOST_TEST=1 required', timeout: 180000 }, async t => {
  const env = process.env;
  const info = prerequisites(env);
  const serial = env.ANDROID_DEBUG_TEST_SERIAL;
  const adb = env.ADB;
  const run = fs.mkdtempSync(path.join(root, '.test-artifacts/android-debugger/real-project-'));
  t.diagnostic('Evidence: ' + run);
  const resources = { projectRoot: info.projectRoot, serial, cleanupErrors: [], hashes: {} };
  let child;
  let pid;
  let touched = false;
  let launchedByTest = false;
  const text = args => execFileSync(adb, ['-s', serial, ...args], { encoding: 'utf8', timeout: 15000, windowsHide: true }).trim();
  const forwards = () => shared.parseForwardLines(text(['forward', '--list']));
  const result = path.join(run, 'result.json');
  // Native 自有身份来自 nativeTarget 的 dta-UUID；只读列表不按普通 server/lldb 名称删除别人的资源。
  const ownedName = /^dta-[0-9a-f]{8}-[0-9a-f-]{27}$/i;
  const snapshot = () => ({
    forwards: forwards(),
    ownedRemoteFiles: text(['shell', 'ls', '-1', '/data/local/tmp']).split(/\r?\n/).filter(line => ownedName.test(line)),
    ownedAppDirectories: text(['shell', 'run-as', info.packageName, 'ls', '-1']).split(/\r?\n/).filter(line => ownedName.test(line)),
    ownedServerProcesses: text(['shell', 'ps', '-A', '-o', 'PID,ARGS']).split(/\r?\n/).filter(line => /\/dta-[0-9a-f-]+\/server(?:\s|$)/i.test(line)),
  });
  try {
    for (const [label, file] of Object.entries({ apk: info.apk, source: info.source, extension: path.join(root, 'dist/extension.js'), backend: path.join(root, 'dist/android-jvm-debugger.js'), model: path.join(root, 'src/android-compiler/androidProjectModel.ts') })) resources.hashes[label] = { path: file, sha256: hash(file) };
    const model = await discover({ projectRoot: info.projectRoot, modulePath: info.modulePath, variant: info.variant, wrapper: info.wrapper }, async (command, args, cwd, signal) => {
      const windows = process.platform === 'win32';
      const joined = args.map(arg => /\s/.test(arg) ? '"' + arg + '"' : arg).join(' ');
      const gradle = windows ? spawn('cmd.exe', ['/d', '/s', '/c', 'gradlew.bat ' + joined], { cwd, windowsVerbatimArguments: true, env }) : spawn(command, args, { cwd, env });
      let output = '';
      gradle.stdout.on('data', chunk => { output += chunk; fs.appendFileSync(path.join(run, 'gradle.log'), chunk); });
      gradle.stderr.on('data', chunk => { output += chunk; fs.appendFileSync(path.join(run, 'gradle.log'), chunk); });
      const exit = await childExit(gradle, signal); assert.equal(exit.code, 0, output); return output;
    }, t.signal);
    fs.writeFileSync(path.join(run, 'source-index.json'), JSON.stringify(model, null, 2));
    const sourceRoots = assertModel(model, info);
    resources.before = snapshot();
    assertCleanSnapshot(resources.before);
    resources.baseline = resources.before.forwards;
    assert.deepEqual(resources.baseline, [], 'clean-start requires no existing forwards; do not remove unowned rows');
    assert.equal(text(['get-state']), 'device');
    touched = true;
    assert.match(text(['install', '-r', info.apk]), /Success/);
    text(['shell', 'am', 'force-stop', model.applicationId]);
    const component = text(['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', model.applicationId]).split(/\r?\n/).find(line => line.startsWith(model.applicationId + '/'));
    assert.ok(component);
    assert.match(text(['shell', 'am', 'start', '-D', '-n', component]), /Starting:/);
    launchedByTest = true;
    pid = Number(text(['shell', 'pidof', '-s', model.applicationId]));
    assert.ok(Number.isInteger(pid) && pid > 0);
    resources.pid = pid;
    const spec = { ...info, adb, serial, pid, sourceRoots, result, moduleRoot: model.moduleRoot, variant: model.variant, packageName: model.applicationId };
    const specFile = path.join(run, 'spec.json'); fs.writeFileSync(specFile, JSON.stringify(spec, null, 2));
    const hostEnv = { ...env, HOST_PROJECT_SPEC: specFile }; delete hostEnv.ELECTRON_RUN_AS_NODE;
    child = spawn(info.code, ['--user-data-dir', path.join(run, 'user-data'), '--extensions-dir', path.join(run, 'extensions'), '--disable-workspace-trust', '--extensionDevelopmentPath', root, '--extensionTestsPath', path.join(__dirname, 'fixtures/android-debugger/project-host-runner.cjs'), info.projectRoot], { cwd: root, env: hostEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', chunk => fs.appendFileSync(path.join(run, 'stdout.log'), chunk));
    child.stderr.on('data', chunk => fs.appendFileSync(path.join(run, 'stderr.log'), chunk));
    const exit = await childExit(child, t.signal); child = undefined;
    assert.equal(exit.code, 0, 'Host failed; see ' + result);
    const outcome = JSON.parse(fs.readFileSync(result, 'utf8'));
    assert.equal(outcome.ok, true, JSON.stringify(outcome.error));
    resources.during = outcome.during;
    resources.after = forwards();
    assert.ok(shared.ownedJdwpForwards(resources.baseline, outcome.during, serial, pid).length > 0);
    assert.equal(shared.ownedJdwpForwards(resources.baseline, resources.after, serial, pid).length, 0);
    assert.ok(resources.baseline.every(row => resources.after.includes(row)));
    assert.equal(text(['shell', 'pidof', '-s', model.applicationId]), String(pid));
    resources.detachedPidAlive = true;
    resources.afterSnapshot = snapshot();
    assertCleanSnapshot(resources.afterSnapshot);
    assert.equal(hash(info.source), resources.hashes.source.sha256);
  } catch (error) {
    fs.writeFileSync(path.join(run, 'failure.json'), JSON.stringify({ message: error.message, stack: error.stack }, null, 2));
    throw error;
  } finally {
    if (child && child.exitCode === null) { const closed = childExit(child); child.kill(); try { await closed; } catch (error) { resources.cleanupErrors.push(String(error)); } }
    if (touched) {
      try {
        if (launchedByTest) text(['shell', 'am', 'force-stop', info.packageName]);
      } catch (error) { resources.cleanupErrors.push(String(error)); }
      try {
        for (const row of shared.ownedJdwpForwards(resources.baseline, forwards(), serial, pid)) text(['forward', '--remove', row.split(/\s+/)[1]]);
        resources.finalForwards = forwards();
        assert.ok(resources.baseline.every(row => resources.finalForwards.includes(row)));
        assert.equal(shared.ownedJdwpForwards(resources.baseline, resources.finalForwards, serial, pid).length, 0);
      } catch (error) { resources.cleanupErrors.push(String(error)); }
    }
    fs.writeFileSync(path.join(run, 'resources.json'), JSON.stringify(resources, null, 2));
    assert.deepEqual(resources.cleanupErrors, [], 'resource cleanup failed');
  }
});
