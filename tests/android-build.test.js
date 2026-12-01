const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');
const source = fs.readFileSync(path.join(__dirname, '../src/android-compiler/androidBuild.ts'), 'utf8');
const debuggerSource = fs.readFileSync(path.join(__dirname, '../src/android-debugger/index.ts'), 'utf8');
const attachErrorSource = fs.readFileSync(path.join(__dirname, '../src/android-debugger/errors.ts'), 'utf8');
const attachErrorModule = { exports: {} };
vm.runInNewContext(transformSync(attachErrorSource, { loader: 'ts', format: 'cjs' }).code, { module: attachErrorModule, exports: attachErrorModule.exports, Error });
const attachErrorApi = attachErrorModule.exports;
const autoModule = { exports: {} };
vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-debugger/autoConfig.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module: autoModule, exports: autoModule.exports });
const autoApi = autoModule.exports;
const tasks = 'app:assembleDebug - APK\n:app:installDebug - install\napp:assembleRelease\napp:installRelease\nassemble - aggregate\napp:test - tests\n';
// 功能：仅解析测试用的 Gradle tasks 文本夹具，不代表生产协议或推断 AGP 能力。
// 输入：Gradle tasks 输出文本；输出：去重排序的惯用变体任务路径，不含聚合任务。
// 验证：node --test tests/android-build.test.js 的文本格式和构建任务回归。
function parseGradleTasks(text) {
  const paths = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(:?[\w.-]+(?::[\w.-]+)*)(?:\s+-.*)?\s*$/.exec(line);
    const task = match && ':' + match[1].replace(/^:/, '');
    if (task && /:(?:assemble|bundle|install)[\w.-]+$/.test(task)) paths.add(task);
  }
  return [...paths].sort();
}
// 功能：构造明确的 AGP 能力输入，不从名称推断布尔值。
// 输入：模块、变体名和真实能力的测试设定；输出：生产协议结构；验证：本文件反名称能力用例。
function variant(modulePath, name, debuggable, installable = true, kind = 'application', buildable = true) { return { modulePath, name, kind, buildable, debuggable, installable }; }
const appVariants = [variant(':app', 'debug', true), variant(':app', 'release', false)];
const defaultTaskVariants = [variant(':app', 'debug', true), variant(':app', 'release', false)];

// 功能：仅为测试夹具将显式 AGP 变体与实际标准任务配对，生产控制器不得使用此构造器推导模型。
// 输入：真实格式任务数组和测试明确指定的 AGP 能力。
// 输出：已有任务的 assemble/bundle/install 元数据，不修改变体能力；库调试资格固定为假。
// 验证：本文件标准任务及能力冲突回归；非典型路径用例显式提供 variantTasks。
function taskMetadata(tasks, variants) {
  return variants.flatMap(model => {
    const prefix = model.modulePath === ':' ? ':' : model.modulePath + ':';
    const suffix = model.name[0].toUpperCase() + model.name.slice(1);
    return ['assemble', 'bundle', 'install'].flatMap(action => {
      const taskPath = prefix + action + suffix;
      return tasks.includes(taskPath) ? [{ path: taskPath, modulePath: model.modulePath, variant: model.name, action,
        debuggable: model.kind === 'application' && model.debuggable }] : [];
    });
  });
}

// 功能：为测试缓存显式写入新协议的任务元数据；输入根、任务及 AGP 模型；输出完整缓存项目。
// 验证：缓存 loading、选择重启及严格坏对象回归；旧协议和坏字段测试不调用此函数。
function cachedProject(root, tasks, variants) { return { root, tasks, variants, variantTasks: taskMetadata(tasks, variants) }; }

/**
 * 功能：在真实 Build 控制器测试中替换设置读取，保留真实 JDK 错误标记和通知逻辑。
 * 输入：测试宿主及按项目根提供当前 JDK 路径的函数；本机配置模块仅注入只读空对象，不访问宿主系统 Java或真实 vscode。
 * 输出：真实 JDK 错误分类及指定根路径的运行时，所有项目根原样交给路径读取函数。
 * 验证：node --test tests/android-build.test.js。
 */
function gradleHomeFixture(vscode, readHome) {
  const module = { exports: {} };
  const source = fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleJavaHome.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, console, Error, process,
    require: id => id === 'vscode' ? vscode : (id === './projectLocalConfig' || id === '../projectLocalConfig') ? { readProjectLocalConfig: () => ({}) } : require(id),
  });
  return { ...module.exports, currentGradleJavaHome: readHome, requireGradleJavaRuntime(projectRoot) {
    const home = readHome(projectRoot);
    return { home, java: path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') };
  } };
}
// 功能：加载真实协议校验器供缓存和客户端替身共用；输入生产源码；输出真实导出；验证：本文件及gradle-tooling.test.js。
function toolingApi() {
  const module = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleTooling.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code,
    { module, exports: module.exports, process, Buffer, require });
  return module.exports;
}

// 功能点：Build 的调试启动取消、清理互斥及 Run 子进程关闭边界。
// 受影响对象：AndroidBuildController.stop/handle/execute、真实 index/startup、宿主启动与终止监听及 OwnedProcess。
// 复现路径：刷新受控工程，显式报告独立 connected，挂起宿主启动，Stop 后报告两个匹配会话，结算宿主并逐个终止；另在 Run 子进程 close 前停止。
// 测试范围：同步和微任务快照、立即取消、cleanup 等待、重叠操作拒绝、重复 Stop、foreign 隔离及 Run 的真实 close 屏障。
// 执行入口：node --test tests/android-build.test.js；npm test。
// 预期结果：Stop 立即发布 busy=false/running=false/stopping=true，清理完成后 Stopped 且监听归零；Run 不提前越过 close。
// 判据：快照、Promise 状态、停止次数和精确对象、监听数及后续命令全部符合断言，不代替真实宿主或设备验证。
// 功能点：APK 复用按所选变体的产物清单安装。
// 受影响对象：AndroidBuildController、APK metadata、Run 与 Install。
// 复现路径：同一模块生成 DebugInk 和 Release APK，标记所选变体输入未变化后安装。
// 测试范围：跨变体隔离、同目录陈旧文件、所选产物缺失和多输出。
// 执行入口：node --test --test-name-pattern="APK reuse" tests/android-build.test.js。
// 预期结果：只直接安装所选变体声明的单一通用 APK，其余情况由原 Gradle 安装任务处理。
// 判据：检查真实传入替身的安装命令、路径和任务次数。
test('APK reuse installs the selected variant output despite other APKs', async t => {
  const f = fixture(t);
  const outputRoot = path.dirname(path.dirname(f.metadata));
  const selected = path.join(path.dirname(f.metadata), 'ink.apk');
  const release = path.join(outputRoot, 'release');
  fs.mkdirSync(release);
  fs.writeFileSync(path.join(release, 'release.apk'), 'release');
  fs.writeFileSync(path.join(path.dirname(selected), 'old.apk'), 'old');
  fs.writeFileSync(selected, 'ink');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debugInk', applicationId: 'com.example.app', elements: [{ outputFile: 'ink.apk', filters: [] }] }));
  f.variants = [variant(':app', 'debugInk', true)];
  f.tasks = ':app:assembleDebugInk\n:app:installDebugInk';
  f.controller.inputTracker.isCurrent = () => true;
  await f.action('refresh');
  await f.action('target', ':app:installDebugInk');
  await f.action('install', undefined, 'phone');
  assert.deepEqual(Array.from(f.calls.at(-1).args), ['-s', 'phone', 'install', '-r', selected]);
  await f.action('runApp', undefined, 'phone');
  assert.deepEqual(Array.from(f.calls.at(-2).args), ['-s', 'phone', 'install', '-r', selected]);
  await f.action('stop');
  const beforeDebug = f.calls.length;
  await f.action('debugLaunch', undefined, 'phone');
  assert.ok(f.calls.slice(beforeDebug).some(call => call.args?.[4] === selected));
  assert.equal(f.calls.slice(beforeDebug).some(call => call.args?.includes(':app:installDebugInk')), false);
  await f.action('stop');
  for (const elements of [
    [{ outputFile: 'missing.apk', filters: [] }],
    [{ outputFile: 'ink.apk', filters: [{ filterType: 'ABI', value: 'arm64-v8a' }] }],
    [{ outputFile: 'ink.apk', filters: [] }, { outputFile: 'old.apk', filters: [] }],
    [{ outputFile: '../release/release.apk', filters: [] }],
  ]) {
    fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debugInk', applicationId: 'com.example.app', elements }));
    const before = f.calls.length;
    await f.action('install', undefined, 'phone');
    assert.equal(f.calls.slice(before).filter(call => call.args.includes(':app:installDebugInk')).length, 1);
    assert.equal(f.calls.slice(before).some(call => call.args.includes('install')), false);
  }
  const duplicate = path.join(release, 'output-metadata.json');
  fs.copyFileSync(f.metadata, duplicate);
  const beforeDuplicate = f.calls.length;
  await assert.rejects(f.action('install', undefined, 'phone'), /Multiple APK metadata files/);
  assert.equal(f.calls.length, beforeDuplicate + 1, '只检查设备，不执行安装');
  fs.rmSync(duplicate);
  fs.rmSync(f.metadata);
  await f.action('install', undefined, 'phone');
  assert.ok(f.calls.at(-1).args.includes(':app:installDebugInk'));
  const runGradle = f.controller.runGradle.bind(f.controller);
  f.controller.runGradle = async (...args) => {
    const result = await runGradle(...args);
    assert.ok(args[2].includes(':app:installDebugInk'));
    fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debugInk', applicationId: 'com.new.ink', elements: [{ outputFile: 'ink.apk', filters: [] }] }));
    return result;
  };
  await f.action('debugLaunch', undefined, 'phone');
  assert.equal(f.debugCalls.at(-1)[1].packageName, 'com.new.ink');
  await f.controller.dispose();
});

// 功能点：Install、Run 与 Debug Launch 在选择 APK 复用通道前保存构建输入。
// 受影响对象：AndroidBuildController.installTarget、BuildInputTracker.saveDirtyInputs、Gradle install 与 ADB 直接安装选择。
// 复现路径：建立可复用的单一 APK，随后让保存步骤撤销当前记录，或模拟保存失败。
// 测试范围：输入失效后的 Gradle 重编译、保存失败中止及无后续安装；具体文件筛选由 android-compiler-cache.test.js 覆盖。
// 执行入口：node --test --test-name-pattern="dirty build inputs" tests/android-build.test.js。
// 预期结果：保存发生在 isCurrent 判断前；失效后执行 Gradle install，保存失败时只完成设备在线检查。
// 判据：调用顺序、Gradle 任务、ADB install 缺失和失败文本全部精确匹配。
 test('dirty build inputs are saved before selecting APK reuse', async t => {
  const f = fixture(t);
  const apk = path.join(path.dirname(f.metadata), 'app.apk');
  fs.writeFileSync(apk, 'debug');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app', elements: [{ outputFile: 'app.apk', filters: [] }] }));
  await f.action('refresh');
  await f.action('target', ':app:installDebug');
  let current = true;
  const order = [];
  f.controller.inputTracker.saveDirtyInputs = async root => { assert.equal(root, f.root); order.push('save'); current = false; };
  f.controller.inputTracker.isCurrent = (root, variant) => { assert.equal(root, f.root); assert.equal(variant, 'app:debug'); order.push('current'); return current; };
  await f.action('install', undefined, 'phone');
  assert.deepEqual(order, ['save', 'current']);
  assert.ok(f.calls.at(-1).args.includes(':app:installDebug'));
  assert.equal(f.calls.some(call => call.args?.[2] === 'install' && call.args?.[4] === apk), false);

  f.controller.inputTracker.saveDirtyInputs = async () => { throw new Error('无法保存构建输入：MainActivity.kt'); };
  const before = f.calls.length;
  await assert.rejects(f.action('runApp', undefined, 'phone'), /无法保存构建输入：MainActivity\.kt/);
  assert.equal(f.calls.length, before + 1, '仅执行设备在线检查，不执行安装或启动');
  assert.deepEqual(Array.from(f.calls.at(-1).args), ['-s', 'phone', 'get-state']);
  await f.controller.dispose();
});

// 功能：创建临时工程、独立模型/选择存储及真实 EventEmitter 子进程替身，复用真实启动取消模块。
// 输入：Node 测试上下文及模拟平台；测试结束自动清理临时目录。
// 输出：可共享存储重建控制器的夹具，支持选择/连接/PID 门闩、单调时间和完整输出调用记录；JDK 使用真实分类器及错误类型，避免缺依赖遮蔽原错误。
// 验证：本文件 operation output、选择持久化、加载、能力及操作生命周期全部用例。
function fixture(t, platform = 'linux') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-tools-build-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'settings.gradle.kts'), '');
  for (const name of ['gradlew', 'gradlew.bat']) fs.writeFileSync(path.join(root, name), '');
  const metaDir = path.join(root, 'app', 'build', 'outputs', 'apk', 'debug');
  fs.mkdirSync(metaDir, { recursive: true });
  const metadata = path.join(metaDir, 'output-metadata.json');
  fs.writeFileSync(metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app', elements: [{ outputFile: 'app.apk' }] }));
  const f = { root, metadata, calls: [], messages: [], notifications: [], configs: [], debugCalls: [], debugTerminationListeners: new Set(), hold: false, closeOnKill: true, fail: null, offline: false, launchOutput: '', debugResult: true, choose: true, pickIndex: undefined, roots: [root], tasks, variants: structuredClone(appVariants) };
  // 功能：记录通道清空、显示、增量追加与有界替换，不访问已销毁通道。
  // 输入：控制器原始文本和 preserveFocus 参数。
  // 输出：当前文本、实际写入量及显示调用，验证同批日志不重传历史。
  // 验证：operation output、输出合并及原输出长度回归。
  const createChannel = () => ({ text: '', shown: 0, shows: [], clears: 0, replacements: [], writes: [], disposed: false,
    clear() { assert.equal(this.disposed, false); this.clears++; this.text = ''; this.writes = []; },
    append(s) { assert.equal(this.disposed, false); this.writes.push(s); this.text += s; },
    replace(s) { assert.equal(this.disposed, false); this.writes.push(s); this.text = s; this.replacements.push(s); },
    show(...args) { this.shown++; this.shows.push(args); }, dispose() { this.disposed = true; } });
  f.now = 0;
  const cp = { spawn(command, args, options) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.pid = 100 + f.calls.length; child.exitCode = null; child.signalCode = null;
    child.finish = (code = 0, signal = null) => { child.exitCode = code; child.signalCode = signal; child.emit('close', code, signal); };
    const call = { command, args, options, child }; f.calls.push(call);
    if (command === 'taskkill') {
      queueMicrotask(() => { if (f.closeOnKill) f.held?.finish(null, 'SIGTERM'); child.finish(); });
    } else if (f.hold || (f.holdForceStop && args.includes('force-stop'))) { f.held = child; }
    else queueMicrotask(() => {
      if (f.fail) { const failure = f.fail; f.fail = null; child.stderr.emit('data', Buffer.from(failure)); child.finish(1); return; }
      let output = args.includes('get-state') ? (f.offline ? 'offline' : 'device') : args.some(a => String(a).includes('tasks')) ? f.tasks : '';
      child.stdout.emit('data', Buffer.from(output)); child.finish();
    });
    return child;
  } };
  const vscode = {
    workspace: {
      isTrusted: true,
      findFiles: async () => f.roots.map(r => ({ fsPath: path.join(r, 'settings.gradle.kts') })),
      getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
      getConfiguration: section => ({ get: (key, fallback) => section === 'launch' ? f.configs : fallback }),
    },
    Uri: { file: fsPath => ({ fsPath }) },
    window: { createOutputChannel: () => { const channel = createChannel(); f.channel = channel; return channel; }, showQuickPick: async items => f.choose ? items[f.pickIndex ?? (f.configs.length ? items.length - 1 : 0)] : undefined, showInformationMessage: async message => { f.notifications.push(message); return undefined; },
      setStatusBarMessage: (message, timeout) => { f.notifications.push({ message, timeout }); return { dispose() {} }; },
      showErrorMessage: async message => { f.jdkNotifications.push(message); } },
    commands: { executeCommand: async (...args) => { f.commands ??= []; f.commands.push(args); } },
    debug: {
      onDidStartDebugSession: listener => { (f.debugStartListeners ??= new Set()).add(listener); return { dispose() { f.debugStartListeners.delete(listener); } }; },
      onDidTerminateDebugSession: listener => { f.debugTerminationListeners.add(listener); return { dispose() { f.debugTerminationListeners.delete(listener); } }; },
      // 功能：模拟宿主会话及独立连接结算，不把 start 事件当连接完成。
      // 输入：映射配置、可控 connection 门闩和宿主启动回调。
      // 输出：转换后的真实类型事件及连接注册；终止不等同连接成功。
      // 验证：operation output 与启动取消、立即终止回归。
      startDebugging: async (...args) => {
        f.debugCalls.push(args);
        if (f.debugResult) {
          const config = args[1];
          const session = { id: 'debug-' + f.debugCalls.length, configuration: { ...config, type: config.type === 'android-debug' ? (config.mode === 'native' ? 'lldb' : 'android-jvm') : config.type, ...(f.resolvedPackage ? { packageName: f.resolvedPackage } : {}) } };
          startup.reportDebugConnection(session.configuration, f.connection ?? Promise.resolve(), async destroy => {
            (f.debugStops ??= []).push(destroy);
            await vscode.debug.stopDebugging(session);
            await f.groupCleanup;
          });
          f.session = session;
          for (const listener of [...f.debugStartListeners]) listener(session);
          if (f.terminateImmediately) for (const listener of [...f.debugTerminationListeners]) listener(session);
          await f.onDebugStart?.(session);
        }
        return f.debugResult;
      },
      stopDebugging: async session => { assert.equal(session, f.session); f.stoppedDebug = session; for (const listener of [...f.debugTerminationListeners]) listener(session); },
    },
  };
  f.vscode = vscode;
  f.javaHome = path.join(root, 'jdk');
  f.sdk = undefined;
  f.javaHomes = new Map(); f.sdks = new Map();
  f.runtimeRoots = []; f.homeRoots = []; f.sdkRoots = [];
  f.env = {};
  f.jdkNotifications = [];
  f.gradleQueries = [];
  // 功能：按根读取受控路径并记录实际输入；输入生产项目根；输出该根 JDK，未覆盖根使用夹具明确默认值；验证：项目隔离和刷新用例。
  const readHome = projectRoot => f.javaHomes.has(projectRoot) ? f.javaHomes.get(projectRoot) : f.javaHome;
  const gradleHome = gradleHomeFixture(vscode, readHome);
  const runtime = gradleHome.requireGradleJavaRuntime;
  // 功能：记录两个路径边界的项目根；输入生产调用的根；输出受控配置或运行时；验证：多根模型和 Wrapper 隔离用例。
  gradleHome.currentGradleJavaHome = projectRoot => { f.homeRoots.push(projectRoot); return readHome(projectRoot); };
  gradleHome.requireGradleJavaRuntime = projectRoot => { f.runtimeRoots.push(projectRoot); return runtime(projectRoot); };
  const modelModule = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/androidProjectModel.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module: modelModule, exports: modelModule.exports, require, AbortController });
  f.realDiscoverSources = modelModule.exports.discoverVariantSources;
  f.modelCalls = [];
  const projectModel = { discoverVariantSources: async (selection, runner, signal) => {
    f.modelCalls.push({ selection, runner, signal, commandsBefore: f.calls.length });
    if (f.discoverSources) return f.discoverSources(selection, runner, signal);
    return { moduleRoot: path.join(selection.projectRoot, ...selection.modulePath.slice(1).split(':')), roots: [], ...f.sourceModel };
  } };
  f.attachError = new attachErrorApi.AndroidAttachTargetUnavailable('com.example.app');
  const debuggerModule = { exports: {} };
  const startup = require('./debug-startup-loader.cjs')();
  f.startup = startup;
  vm.runInNewContext(transformSync(debuggerSource, { loader: 'ts', format: 'cjs' }).code, { module: debuggerModule, exports: debuggerModule.exports, AbortController, console, require: id => id === './startup' ? startup : id === './errors' ? attachErrorApi : id.includes('adb-server/adb-server') ? { ensureAdbServer: async () => 5037 } : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : id === 'vscode' ? vscode : id === './autoConfig' || (id === './android-debugger/autoConfig' || id === '../android-debugger/autoConfig') ? autoApi : require(id), Promise });
  const debugApi = { ...debuggerModule.exports, startAndroidDebugging: async (folder, config, target) => {
    (f.debugRequests ??= []).push({ folder, config, target });
    if (f.debugFailure) throw f.debugFailure;
    return debuggerModule.exports.startAndroidDebugging(folder, config, target);
  } };
  const module = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Buffer, AbortController, console, Error,
    process: { platform, env: f.env, kill: pid => { assert.equal(pid, -f.held.pid); if (f.closeOnKill) f.held.finish(null, 'SIGTERM'); } },
    // 功能：隔离时间和设备启动边界，JDK 分类仍使用完整真实模块。
    // 输入：生产模块导入、夹具单调时间和 PID 门闩。
    // 输出：可控时钟及启动结果，其他依赖保持原精确注入，不吞真实错误。
    // 验证：operation output、JDK 原始故障及取消回归。
    require: id => id === 'node:perf_hooks' ? { performance: { now: () => f.now } } : id === './adb-server/adb-server' ? { ensureAdbServer: async () => 15037 } : id === './gradleJavaHome' ? gradleHome : id === 'vscode' ? vscode : id === 'child_process' ? cp : (id === './sdk' || id === '../sdk') ? { adbPath: () => 'sdk adb', sdkRoot: projectRoot => { f.sdkRoots.push(projectRoot); if (f.sdkError) throw f.sdkError; return f.sdks.has(projectRoot) ? f.sdks.get(projectRoot) : f.sdk; } } : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : (id === './android-debugger/device' || id === '../android-debugger/device') ? { DebugDevice: class { constructor(serial, projectRoot) { this.serial = serial; this.projectRoot = projectRoot; }
      // 功能：隔离共享启动命令；输入调试开关和启动归属回调；输出可控的启动完成或失败，不解析 PID。
      // 验证：普通 Run、Debug Launch 及 operation output 的真实控制器顺序。
      async startApplication(packageName, activity, apk, isDebug, signal, onStarting) {
        signal.throwIfAborted(); onStarting?.();
        f.calls.push({ command: 'sdk adb', args: ['-s', this.serial, 'shell', 'am', 'start', ...(isDebug ? ['-D'] : []), '-n', packageName + '/.MainActivity'] });
        f.launchEntered?.(); await f.launchGate;
        if (f.launchOutput) throw new Error(f.launchOutput);
        signal.throwIfAborted();
      } } } : (id === './android-debugger' || id === '../android-debugger') ? debugApi : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : id === './autoConfig' || (id === './android-debugger/autoConfig' || id === '../android-debugger/autoConfig') ? autoApi : (id === './androidProjectModel' || id === './android-compiler/androidProjectModel') ? projectModel : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : (id === './gradleTooling' || id === './android-compiler/gradleTooling') ? { validateAndroidVariants: toolingApi().validateAndroidVariants, validateVariantTasks: toolingApi().validateVariantTasks, GradleToolingClient: class {
      // 功能：返回受控任务和独立指定的 AGP 能力；输入根、信号、该根 JDK/SDK；输出同次模型与精确调用记录，不猜能力。
      // 验证：本文件缓存、项目工具路径隔离、反名称能力及控制器操作用例。
      async query(root, signal, runtime, sdk) {
        f.gradleQueries.push({ ...runtime, root, signal, sdk });
        const tasks = f.toolingTasks || f.parse(await f.controller.run({ controller: { signal } }, 'tooling-api', ['tasks'], root));
        const variants = structuredClone(f.variants);
        return { tasks, variants, variantTasks: f.variantTasks === undefined ? taskMetadata(tasks, variants) : structuredClone(f.variantTasks) };
      }
      async dispose() {}
    } } : require(id),
  });
  f.cache = undefined; f.cacheWrites = [];
  f.selection = undefined; f.selectionWrites = []; f.storageReads = [];
  f.storage = {
    // 功能：按独立键读取持久化数据并记录次数。
    // 输入：workspaceState 键。
    // 输出：模型或选择记录，未知键拒绝。
    // 验证：本文件一次读取、信任边界与重启恢复用例。
    get(key) {
      f.storageReads.push(key);
      if (key === 'android-ide.agpTaskProviders') return f.cache;
      if (key === 'android-ide.buildSelection') return f.selection;
      throw new Error('Unexpected workspace storage key: ' + key);
    },
    // 功能：按键独立提交模型或选择，允许选择写入受控挂起及失败。
    // 输入：workspaceState 键和值及夹具故障/屏障。
    // 输出：成功写入对应记录并计数。
    // 验证：本文件缓存原断言及选择写失败、互斥、Stop 等待用例。
    async update(key, value) {
      if (key === 'android-ide.buildSelection') {
        f.selectionEntered?.();
        await f.selectionGate;
        if (f.selectionFailure) throw f.selectionFailure;
        f.selectionWrites.push({ key, value }); f.selection = value;
        return;
      }
      if (key !== 'android-ide.agpTaskProviders') throw new Error('Unexpected workspace storage key: ' + key);
      if (f.cacheFailure) throw f.cacheFailure;
      f.cacheWrites.push({ key, value }); f.cache = value;
    },
  };
  vscode.workspace.workspaceFolders = [{ uri: { fsPath: root } }];
  f.Cancelled = module.exports.Cancelled;
  f.controller = new module.exports.AndroidBuildController(m => f.messages.push(m), '', f.storage);
  f.parse = parseGradleTasks;
  f.action = (action, value, serial) => f.controller.handle({ type: 'buildPanel', action, value }, serial);
  f.last = () => f.messages.at(-1);
  // 功能：销毁旧控制器后以同一工作区存储重建，模拟扩展重启而非复用内存选择。
  // 输入：夹具中已完成的操作；输出：新的控制器及清空的宿主消息。
  // 验证：本文件有缓存和无缓存重启恢复用例。
  f.reopen = async () => {
    const Controller = f.controller.constructor;
    await f.controller.dispose();
    f.messages.length = 0;
    f.controller = new Controller(message => f.messages.push(message), '', f.storage);
  };
  return f;
}

// 功能：添加共享相同模块和变体名称的第二个 Gradle 根供项目隔离测试。
// 输入：临时工程夹具；输出：具有 Wrapper 的第二根并更新发现列表。
// 验证：本文件跨项目选择、重启、项目删除及存储失败用例。
function secondProject(f) {
  const root = path.join(f.root, 'second');
  fs.mkdirSync(root);
  for (const name of ['gradlew', 'gradlew.bat']) fs.writeFileSync(path.join(root, name), '');
  f.roots = [f.root, root];
  return root;
}

// 功能点：独立选择记录重启恢复非默认项目和 Release。
// 受影响对象：initialize、restoreAndRefresh、discover、saveSelection、workspaceState 与宿主快照。
// 复现路径：查询两个同名变体根，显式选择第二根 Release，销毁控制器并共享存储重建，挂起正式查询。
// 测试范围：按键隔离、一次读取、缓存 busy 回显、sync、查询和模型持久化屏障、最终恢复。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：加载期正确回显且持续 busy，真实模型保存成功后恢复第二根 Release。
// 判据：选择键、写入次数、读取次数、项目、目标和状态全部符合断言。
// 功能：验证重启只依赖共享存储而非旧控制器内存。
// 输入：双根夹具及受控查询/模型存储屏障。
// 输出：断言正式查询和模型落盘前均不发布 Ready。
// 验证：上述 Node 测试入口。
test('android-build selection restarts on nondefault project Release while cached refresh stays busy', async t => {
  const f = fixture(t), other = secondProject(f);
  await f.controller.initialize();
  assert.equal(f.selectionWrites.length, 0);
  await f.action('project', other);
  await f.action('target', ':app:assembleRelease');
  assert.equal(f.selection.project, other);
  assert.equal(f.selection.targets.find(item => item.project === other).target, ':app:assembleRelease');
  assert.equal(f.selectionWrites.length, 2);
  assert.ok(f.selectionWrites.every(write => write.key === 'android-ide.buildSelection'));
  assert.equal(f.cacheWrites.length, 1);
  f.selection = JSON.parse(JSON.stringify(f.selection));
  await f.reopen(); f.storageReads.length = 0;
  f.hold = true;
  const startup = f.controller.initialize();
  assert.equal(f.controller.initialize(), startup);
  assert.equal(f.last().project, other);
  assert.equal(f.controller.currentProjectRoot(), other);
  assert.equal(f.last().target, ':app:assembleRelease');
  assert.equal(f.last().busy, true);
  assert.equal(f.last().gradleLoading, true);
  assert.equal(f.last().targetDebuggable, false);
  await f.action('sync');
  assert.equal(f.last().busy, true);
  await new Promise(resolve => setImmediate(resolve));
  let releaseModel, modelEntered;
  const modelGate = new Promise(resolve => { releaseModel = resolve; });
  const entered = new Promise(resolve => { modelEntered = resolve; });
  const update = f.storage.update;
  f.storage.update = async (...args) => { modelEntered(); await modelGate; return update(...args); };
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.held.finish();
  await entered;
  assert.equal(f.last().busy, true);
  assert.equal(f.messages.some(message => message.status === 'Ready'), false);
  releaseModel(); await startup;
  assert.equal(f.last().project, other);
  assert.equal(f.last().target, ':app:assembleRelease');
  assert.equal(f.last().status, 'Ready');
  assert.equal(f.last().busy, false);
  assert.equal(f.storageReads.filter(key => key === 'android-ide.buildSelection').length, 1);
  assert.equal(f.selectionWrites.length, 2);
  await f.controller.dispose();
});

// 功能点：无模型缓存时恢复独立选择。
// 受影响对象：restoreAndRefresh、discover、chooseDefault 和 workspaceState。
// 复现路径：显式保存第二根 Release，删除模型缓存，共享选择存储重建后初始化。
// 测试范围：首次无缓存 loading、正式查询后恢复项目及目标、默认不写记录。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：初始无目标但仍 loading，正式发现后选择第二根 Release。
// 判据：初始与完成状态、项目、目标及选择写入数符合断言。
// 功能：验证选择恢复不依赖缓存项目列表。
// 输入：独立选择已保存但模型缓存不存在的双根夹具。
// 输出：断言真实模型完成后恢复非默认项目。
// 验证：上述 Node 测试入口。
test('android-build selection restores the selected project after discovery without cache', async t => {
  const f = fixture(t), other = secondProject(f);
  await f.controller.initialize();
  await f.action('project', other); await f.action('target', ':app:assembleRelease');
  await f.reopen(); f.cache = undefined;
  const writes = f.selectionWrites.length;
  const startup = f.controller.initialize();
  assert.equal(f.last().projects.length, 0);
  assert.equal(f.last().busy, true);
  await startup;
  assert.equal(f.last().project, other);
  assert.equal(f.last().target, ':app:assembleRelease');
  assert.equal(f.selectionWrites.length, writes);
  await f.controller.dispose();
});

// 功能点：相同模块和变体标识按 Gradle 根隔离。
// 受影响对象：chooseDefault、saveSelection、discover 与选择记录 targets。
// 复现路径：A 保存 Release，切到未保存 B，再保存 B Debug，反复切换并刷新。
// 测试范围：未保存项目确定性默认、同名目标不同选择、切换不抹其他根记忆。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：A 始终恢复 Release，B 始终恢复 Debug。
// 判据：每次切换状态及两根存储目标精确匹配。
// 功能：验证显式切换从不沿用其他根同名目标。
// 输入：拥有相同 app Debug/Release 的双根夹具。
// 输出：断言独立选择和重复刷新结果。
// 验证：上述 Node 测试入口。
test('android-build selection isolates identical target IDs between Gradle roots', async t => {
  const f = fixture(t), other = secondProject(f);
  await f.controller.initialize();
  await f.action('target', ':app:assembleRelease');
  await f.action('project', other);
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.action('target', ':app:assembleDebug');
  await f.action('project', f.root);
  assert.equal(f.last().target, ':app:assembleRelease');
  await f.action('project', other);
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.action('refresh');
  assert.equal(f.last().project, other);
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.selection.targets.length, 2);
  assert.equal(f.selection.targets.find(item => item.project === f.root).target, ':app:assembleRelease');
  assert.equal(f.selection.targets.find(item => item.project === other).target, ':app:assembleDebug');
  await f.controller.dispose();
});

// 功能点：正式模型重新校验选择且不执行已删除目标。
// 受影响对象：discover、chooseDefault、execute、模型缓存及其他根选择记忆。
// 复现路径：B 保存 Release 后重启，正式模型删除 Release，再删除 B 项目并构建 A。
// 测试范围：旧缓存回显、变体失效、项目失效、确定性默认、其他根记忆保留及任务隔离。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：新模型仅使用有效 Debug，已删除 Release 不能被构建，A 不继承 B 目标。
// 判据：目标、命令参数、拒绝结果、项目与原选择记录引用满足断言。
// 功能：验证独立记录不能赋予真实模型不存在的目标执行权。
// 输入：保存 Release 的双根夹具和后续缩减模型。
// 输出：断言失效变体/项目均按真实模型选择且不改写记忆。
// 验证：上述 Node 测试入口。
test('android-build selection revalidates removed variants and projects before executing tasks', async t => {
  const f = fixture(t), other = secondProject(f);
  await f.controller.initialize();
  await f.action('target', ':app:assembleRelease');
  await f.action('project', other); await f.action('target', ':app:assembleRelease');
  const saved = f.selection;
  await f.reopen();
  f.tasks = 'app:assembleDebug\napp:installDebug\n';
  f.variants = [variant(':app', 'debug', true)];
  const startup = f.controller.initialize();
  assert.equal(f.last().target, ':app:assembleRelease');
  assert.equal(f.last().busy, true);
  await startup;
  assert.equal(f.last().project, other);
  assert.equal(f.last().target, ':app:assembleDebug');
  await assert.rejects(f.action('target', ':app:assembleRelease'), /Invalid target/);
  await f.action('build');
  assert.equal(f.calls.at(-1).args[0], ':app:assembleDebug');
  assert.equal(f.calls.some(call => call.args.includes(':app:assembleRelease')), false);
  f.roots = [f.root]; await f.action('refresh');
  assert.equal(f.last().project, f.root);
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.selection, saved);
  assert.equal(f.selection.targets.length, 2);
  await f.controller.dispose();
});

// 功能点：显式选择写失败保持原选择并向宿主报错。
// 受影响对象：handle、saveSelection、operation、workspaceState 与宿主状态。
// 复现路径：A 保存 Release，分别注入 project/target 写失败，恢复存储后再切 B。
// 测试范围：两个动作失败、无伪 Ready、内存/存储原值不变、后续可重入和旧根记忆。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：失败 Promise 拒绝且状态 Failed，项目和目标保留，后续正常保存。
// 判据：错误、状态、旧选择引用、成功写入数与切换结果全部匹配。
// 功能：验证选择写入的提交边界。
// 输入：双根夹具和选择存储故障。
// 输出：断言失败不修改可见或持久化选择。
// 验证：上述 Node 测试入口。
test('android-build selection storage failures retain previous project and target and reject to host', async t => {
  const f = fixture(t), other = secondProject(f);
  await f.controller.initialize(); await f.action('target', ':app:assembleRelease');
  const saved = f.selection, writes = f.selectionWrites.length;
  f.selectionFailure = new Error('selection storage failed');
  for (const [action, value] of [['project', other], ['target', ':app:assembleDebug']]) {
    const start = f.messages.length;
    await assert.rejects(f.action(action, value), /selection storage failed/);
    assert.equal(f.last().project, f.root);
    assert.equal(f.last().target, ':app:assembleRelease');
    assert.equal(f.last().status, 'Failed');
    assert.equal(f.last().busy, false);
    assert.match(f.last().error, /selection storage failed/);
    assert.equal(f.messages.slice(start).some(message => message.status === 'Ready'), false);
    assert.equal(f.selection, saved);
    assert.equal(f.selectionWrites.length, writes);
  }
  f.selectionFailure = undefined;
  await f.action('project', other);
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.action('project', f.root);
  assert.equal(f.last().target, ':app:assembleRelease');
  await f.controller.dispose();
});

// 功能点：选择存储使用现有 operation 互斥且 Stop 等待写入结算。
// 受影响对象：handle、saveSelection、stop、resolveCurrentDebugProject 与 workspaceState。
// 复现路径：分别挂起 project/target 保存，尝试其他操作，再 Stop，最后释放存储屏障。
// 测试范围：所有写入阶段动作互斥、sync 不提前 Ready、Stop 等待、写成功但取消不伪成功、下次刷新恢复。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：写入未结束不能启动新操作，Stop 只在真实写完后结束，选择动作取消向宿主拒绝。
// 判据：Promise 完成标志、快照、操作拒绝、写入数和刷新后选择均符合断言。
// 功能：验证项目和目标保存均受同一生命周期约束。
// 输入：双根夹具、独立可释放的选择存储屏障。
// 输出：断言不增加锁或延时即可阻止重叠操作并等待 Stop。
// 验证：上述 Node 测试入口。
test('android-build selection pending storage excludes new operations and Stop awaits the commit', async t => {
  for (const action of ['project', 'target']) {
    const f = fixture(t), other = secondProject(f);
    await f.controller.initialize();
    const value = action === 'project' ? other : ':app:assembleRelease';
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    f.selectionEntered = entered;
    f.selectionGate = new Promise(resolve => { release = resolve; });
    const firstMessage = f.messages.length;
    const pending = f.action(action, value);
    const cancelled = assert.rejects(pending, /cancelled/);
    await started;
    assert.equal(f.last().busy, true);
    assert.equal(f.last().project, f.root);
    assert.equal(f.last().target, ':app:assembleDebug');
    assert.equal(f.selectionWrites.length, 0);
    for (const next of ['refresh', 'project', 'target', 'build', 'runApp']) await assert.rejects(f.action(next, value, 'serial'), /already running/);
    await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal), /already running/);
    await f.action('sync'); assert.equal(f.last().busy, true);
    let stopped = false;
    const stop = f.action('stop').then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    assert.equal(f.last().stopping, true);
    await assert.rejects(f.action('refresh'), /already running/);
    release(); await stop; await cancelled;
    assert.equal(f.selectionWrites.length, 1);
    assert.equal(f.last().status, 'Stopped');
    assert.equal(f.messages.slice(firstMessage).some(message => message.status === 'Ready'), false);
    f.selectionGate = undefined; f.selectionEntered = undefined;
    await f.action('refresh');
    assert.equal(f.last().project, action === 'project' ? other : f.root);
    assert.equal(f.last().target, action === 'project' ? ':app:assembleDebug' : ':app:assembleRelease');
    await f.controller.dispose();
  }
});

// 功能点：选择记录严格校验和工作区信任隔离。
// 受影响对象：validateBuildSelection、restoreAndRefresh、initialize、workspaceState 与宿主失败快照。
// 复现路径：分别加载坏结构、相对根、重复规范化根、非法目标；再加载工作区外根与未信任工作区。
// 测试范围：字段类型、缺失/额外字段、重复根、模块/变体语法、外部及相邻目录、未信任零读写。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：坏选择明确失败且不查询，外部选择不回显，未信任工作区不读存储、不查询、不保存。
// 判据：拒绝、状态、命令数、存储读写数、目标及项目全部匹配。
// 功能：验证持久化选择不能越过工作区和模型校验。
// 输入：逐项损坏记录与工作区边界夹具。
// 输出：断言无非法目标、跨工作区回显或提前查询。
// 验证：上述 Node 测试入口。
test('android-build selection rejects malformed records and respects workspace isolation and trust', async t => {
  const f = fixture(t);
  const entry = { project: f.root, target: ':app:assembleRelease' };
  const valid = { project: f.root, targets: [entry] };
  const malformed = [null, [], {}, { ...valid, extra: true }, { ...valid, project: 'relative' },
    { ...valid, project: '' }, { ...valid, targets: null }, { ...valid, targets: [null] },
    { ...valid, targets: [{ target: ':app:assembleRelease' }] }, { ...valid, targets: [{ ...entry, project: 'relative' }] },
    { ...valid, targets: [entry, { ...entry, project: f.root + path.sep + '.' }] },
    ...['', 'Release', ':app:', ':app: ', ':app:Bad/Name', ':app::assembleDebug', ':../app:assembleDebug', ':app:assembleDebug\n'].map(target => ({ ...valid, targets: [{ ...entry, target }] })),
    { ...valid, targets: [{ ...entry, extra: true }] }];
  for (const selection of malformed) {
    await f.reopen(); f.selection = selection;
    const calls = f.calls.length;
    await assert.rejects(f.controller.initialize(), /Invalid (Android build selection|Android variant)/);
    assert.equal(f.last().status, 'Failed');
    assert.equal(f.last().targets.length, 0);
    assert.equal(f.calls.length, calls);
    assert.equal(f.cacheWrites.length, 0);
    assert.equal(f.selectionWrites.length, 0);
  }
  await f.reopen();
  const outside = f.root + '-other';
  f.selection = { project: outside, targets: [{ project: outside, target: ':app:assembleRelease' }] };
  f.cache = { projects: [cachedProject(f.root, f.parse(tasks), appVariants), cachedProject(outside, f.parse(tasks), appVariants)] };
  const startup = f.controller.initialize();
  assert.equal(f.last().project, f.root);
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.last().projects.length, 1);
  assert.equal(f.last().busy, true);
  await startup;
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.controller.dispose();
  const untrusted = fixture(t);
  untrusted.selection = valid; untrusted.vscode.workspace.isTrusted = false;
  await assert.rejects(untrusted.controller.initialize(), /not trusted/);
  assert.equal(untrusted.storageReads.length, 0);
  assert.equal(untrusted.calls.length, 0);
  assert.equal(untrusted.selectionWrites.length, 0);
  assert.equal(untrusted.cacheWrites.length, 0);
  await untrusted.controller.dispose();
});

// npm test：真实任务格式、模块/变体配对、默认值及刷新保留选择都有结果断言。
test('android-build real task formats and refresh selections', async t => {
  const f = fixture(t);
  assert.deepEqual(Array.from(f.parse(tasks)), [':app:assembleDebug', ':app:assembleRelease', ':app:installDebug', ':app:installRelease']);
  await f.action('refresh');
  assert.equal(f.last().projects.length, 1);
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.deepEqual(Array.from(f.last().targets, x => x.label), ['installDebugApp', 'installReleaseApp', 'assembleDebugApp', 'assembleReleaseApp']);
  await f.action('target', ':app:assembleRelease');
  const calls = f.calls.length;
  await f.action('refresh');
  assert.equal(f.last().target, ':app:assembleRelease');
  assert.equal(f.calls.length, calls + 1);
  await assert.rejects(f.action('project', 'forged'), /Invalid project/);
  await assert.rejects(f.action('target', ':evil:Debug'), /Invalid target/);
  await f.action('project', f.root);
  await f.controller.dispose();
});

// 功能点：标准 AGP provider 的任意任务路径按元数据角色显示和执行。
// 受影响对象：buildTargets、Build/Install/Run/Debug Launch、APK 复用、源码查询及选择缓存。
// 复现路径：显式提供名称与角色相反的任务，选择安装和 bundle 目标，执行各入口后重启。
// 测试范围：关联 assemble、独立 bundle、标准安装的构建跟踪和 APK 复用、源码原名、加载回显。
// 执行入口：node --test --test-name-pattern="independent task" tests/android-build.test.js。
// 预期结果：动作按角色执行原始路径，源码仍使用 debug，重启保留已选 provider。
// 判据：目标、命令、变体、缓存和快照精确匹配；不替代真机验收。
test('android-build independent task providers execute by metadata role regardless of their paths', async t => {
  const f = fixture(t);
  const assemble = ':app:installArtifact', bundle = ':app:publishArtifact', install = ':app:assembleOnDevice';
  f.variants = [variant(':app', 'debug', true)];
  f.toolingTasks = [assemble, bundle, install];
  f.variantTasks = [
    { path: assemble, modulePath: ':app', variant: 'debug', action: 'assemble', debuggable: true },
    { path: bundle, modulePath: ':app', variant: 'debug', action: 'bundle', debuggable: true },
    { path: install, modulePath: ':app', variant: 'debug', action: 'install', debuggable: true },
  ];
  await f.controller.initialize();
  assert.deepEqual(Array.from(f.last().targets, ({ id, label, buildable, installable, debuggable }) => [id, label, buildable, installable, debuggable]), [
    [install, 'assembleOnDeviceApp', true, true, true],
    [assemble, 'installArtifactApp', true, false, false],
    [bundle, 'publishArtifactApp', true, false, false],
  ]);
  const tracked = [];
  f.controller.inputTracker.runBuild = (root, key, run) => { tracked.push([root, key]); return run(); };
  await f.action('target', bundle);
  await f.action('build'); assert.equal(f.calls.at(-1).args[0], bundle);
  await f.action('target', install);
  assert.equal(f.last().targetVariant, 'debug');
  assert.equal(f.last().targetBuildable, true); assert.equal(f.last().targetInstallable, true); assert.equal(f.last().targetDebuggable, true);
  await f.action('build'); assert.equal(f.calls.at(-1).args[0], assemble);
  await f.action('install', undefined, 'phone'); assert.equal(f.calls.at(-1).args[0], install);
  await f.action('runApp', undefined, 'phone'); assert.equal(f.calls.at(-2).args[0], install); await f.action('stop');
  await f.action('run', undefined, 'phone'); assert.equal(f.calls.at(-2).args[0], install); await f.action('stop');
  await f.action('debugLaunch', undefined, 'phone');
  assert.equal(f.calls.filter(call => call.args?.[0] === install).length, 4);
  assert.deepEqual(tracked, Array.from({ length: 6 }, () => [f.root, 'app:debug']));
  await f.action('stop');
  const apk = path.join(path.dirname(f.metadata), 'app.apk');
  fs.writeFileSync(apk, 'debug');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app', elements: [{ outputFile: 'app.apk', filters: [] }] }));
  f.controller.inputTracker.isCurrent = () => true;
  await f.action('install', undefined, 'phone');
  assert.deepEqual(Array.from(f.calls.at(-1).args), ['-s', 'phone', 'install', '-r', apk]);
  const debugProject = await f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal);
  assert.equal(debugProject.androidVariant, 'debug'); assert.equal(f.modelCalls.at(-1).selection.variant, 'debug');
  assert.equal(f.selection.targets[0].target, install);
  assert.deepEqual(f.cache.projects[0].tasks, f.toolingTasks);
  assert.deepEqual(f.cache.projects[0].variantTasks, f.variantTasks);
  await f.reopen();
  const restart = f.controller.initialize();
  assert.equal(f.last().target, install); assert.equal(f.last().busy, true);
  await restart; assert.equal(f.last().target, install);
  await f.controller.dispose();
});

// 功能点：任务标签无分隔符拼接所属模块或根项目。
// 受影响对象：buildTargets、runModes 显示标签；实际任务身份、执行与持久化不变。
// 复现路径：加载 app、嵌套模块及根项目任务，读取目标和运行标签。
// 测试范围：assemble/install 完整名、嵌套模块、根项目名称、无空格或竖线、实际任务 ID 不变。
// 执行入口：node --test --test-name-pattern="task display labels" tests/android-build.test.js。
// 预期结果：installDebugApp、assembleDebugApp、assembleDebugFeatureDeep，根任务拼接项目名。
// 判据：完整标签、任务id和runModes标签逐字符合预期。
test('android-build task display labels concatenate the owner after the full task name', async t => {
  const f = fixture(t);
  f.variants = [variant(':app', 'debug', true), variant(':feature:deep', 'debug', false, false, 'library'), variant(':', 'debug', true)];
  f.tasks = ':app:assembleDebug\n:app:installDebug\n:feature:deep:assembleDebug\n:assembleDebug\n:installDebug';
  f.variantTasks = taskMetadata(f.parse(f.tasks), f.variants);
  await f.controller.initialize();
  const labels = new Map(Array.from(f.last().targets, target => [target.id, target.label]));
  assert.equal(labels.get(':app:installDebug'), 'installDebugApp');
  assert.equal(labels.get(':feature:deep:assembleDebug'), 'assembleDebugFeatureDeep');
  const projectName = path.basename(f.root);
  assert.equal(labels.get(':installDebug'), 'installDebug' + projectName[0].toUpperCase() + projectName.slice(1));
  assert.ok([...labels.values()].every(label => !/[\s|]/.test(label)));
  await f.action('target', ':app:assembleDebug');
  assert.equal(f.last().runModes[0].label, 'assembleDebugApp');
  assert.equal(f.selection.targets[0].target, ':app:assembleDebug');
  await f.controller.dispose();
});

// 功能点：按完整 Debug、Installable、Build 和根模块到子模块排列 Variants 选项。
// 受影响对象：buildTargets、variantCapabilityRank、buildState.targets、默认目标选择和面板原生 select 的选项顺序。
// 复现路径：提供同一可调试应用的 assemble、bundle、install，及非调试安装和多层模块构建任务，初始化、选择后再刷新。
// 测试范围：构建任务不借用关联安装/调试徽标，安装任务保留已验证的构建能力；能力优先、根项目优先、父子模块路径和默认选择保持原规则。
// 执行入口：node --test --test-name-pattern="target ordering" tests/android-build.test.js；npm test。
// 预期结果：先按完整能力，再按根项目、子模块路径和任务 ID 排列，刷新不改变已选择的任务。
// 判据：初始化及刷新快照的原始任务 ID 顺序和当前选择逐项匹配。
test('android-build target ordering groups capabilities and root modules before submodules', async t => {
  const f = fixture(t);
  f.variants = [
    variant(':zeta', 'release', false, false, 'library'),
    variant(':alpha', 'release', false, false, 'library'),
    variant(':alpha:aaa', 'release', false, false, 'library'),
    variant(':app', 'release', false), variant(':app', 'debug', true),
    variant(':', 'buildOnly', false, false), variant(':', 'release', false), variant(':', 'inspect', true),
  ];
  f.tasks = [
    ':zeta:assembleRelease', ':app:installRelease', ':assembleRelease', ':app:assembleDebug',
    ':installInspect', ':app:assembleRelease', ':app:installDebug', ':assembleInspect',
    ':installRelease', ':assembleBuildOnly', ':alpha:aaa:assembleRelease', ':alpha:assembleRelease', ':app:bundleDebug',
  ].join('\n');
  const expected = [
    ':installInspect', ':app:installDebug', ':installRelease', ':app:installRelease',
    ':assembleBuildOnly', ':assembleInspect', ':assembleRelease', ':alpha:assembleRelease',
    ':alpha:aaa:assembleRelease', ':app:assembleDebug', ':app:assembleRelease', ':app:bundleDebug', ':zeta:assembleRelease',
  ];
  await f.controller.initialize();
  const capabilities = Array.from(f.last().targets, ({ id, debuggable, installable, buildable }) => [id, debuggable, installable, buildable]);
  assert.deepEqual(capabilities, expected.map((id, index) => [id, index < 2, index < 4, true]));
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.last().targetDebuggable, true);
  assert.equal(f.last().targetInstallable, true);
  await f.action('runApp', undefined, 'phone');
  assert.ok(f.calls.some(call => call.args[0] === ':app:installDebug'));
  await f.action('stop');
  await f.action('target', ':alpha:aaa:assembleRelease');
  await f.action('refresh');
  assert.deepEqual(Array.from(f.last().targets, target => target.id), expected);
  assert.equal(f.last().target, ':alpha:aaa:assembleRelease');
  await f.controller.dispose();
});

// 功能点：排除没有 AGP provider 元数据的旧选择；受影响对象：buildTargets、chooseDefault 和 saveSelection。
// 复现路径：把旧安装路径留在任务全集中但不声明 provider，并用该路径或旧变体 ID 重启。
// 测试范围：缓存回显、正式发现、显式选择拒绝和标准安装执行。
// 执行入口：node --test --test-name-pattern="independent task" tests/android-build.test.js。
// 预期结果：不回显或执行旧路径；默认目标的安装仍执行标准 provider。
// 判据：选项目标、任务参数、选择写入次数及拒绝结果符合断言。
test('android-build independent task excludes saved legacy paths without provider metadata', async t => {
  const f = fixture(t), legacy = ':app:sign2installDebug';
  f.variantTasks = taskMetadata(f.parse(tasks), f.variants);
  f.toolingTasks = [...f.variantTasks.map(item => item.path), legacy];
  f.cache = { projects: [{ root: f.root, tasks: f.toolingTasks, variants: f.variants, variantTasks: f.variantTasks }] };
  for (const target of [legacy, ':app:Debug']) {
    f.selection = { project: f.root, targets: [{ project: f.root, target }] };
    const loading = f.controller.initialize();
    assert.equal(f.last().busy, true);
    assert.equal(f.last().target, ':app:assembleDebug');
    assert.equal(f.last().targets.some(item => item.id === legacy), false);
    await loading;
    assert.equal(f.last().target, ':app:assembleDebug');
    assert.equal(f.last().targets.some(item => item.id === legacy), false);
    const before = f.calls.length;
    await assert.rejects(f.action('target', target), /Invalid target selection/);
    assert.equal(f.calls.length, before);
    assert.equal(f.selectionWrites.length, 0);
    await f.action('install', undefined, 'phone');
    assert.equal(f.calls.at(-1).args[0], ':app:installDebug');
    await f.reopen();
  }
  await f.controller.dispose();
});

// 功能点：AGP 原名和仅安装目标；受影响对象：metadata、discoverDebugProject、buildTargets 和执行能力。
// 复现路径：声明以大写开头且包含 Install 的 AGP 原名，只提供一个安装 provider，写入对应 metadata 后查询源码和安装。
// 测试范围：无 assemble 时不显示 Build 徽标且禁止 Build，源码及 metadata 使用完整的原始变体名。
// 执行入口：node --test --test-name-pattern="independent task" tests/android-build.test.js。
// 预期结果：真实安装任务保持可安装及 AGP 调试资格，无真实 assemble 不能 Build，源码收到完全相同的 AGP name。
// 判据：目标身份、能力、元数据和精确源码输入全部匹配。
// 功能：验证只有安装任务时仍可选择且不伪造 Build；输入显式仅安装模型；输出任务身份和源码断言。
// 验证：上述独立任务入口。
test('android-build independent task keeps the original AGP name for install without assemble', async t => {
  const f = fixture(t), name = 'QAInstallDebug', install = ':app:installQAInstallDebug';
  f.variants = [variant(':app', name, true, true, 'application', false)];
  f.tasks = install;
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: name, applicationId: 'com.example.qa' }));
  await f.controller.initialize();
  assert.equal(f.last().targets.length, 1);
  const target = f.last().targets[0];
  assert.equal(target.id, install);
  assert.equal(target.buildable, false, '无关联构建任务时不显示 Build 徽标');
  assert.equal(target.installable, true);
  assert.equal(target.debuggable, true);
  await f.action('target', install);
  assert.equal(f.last().targetVariant, name); assert.equal(f.last().targetBuildable, false);
  assert.equal(f.last().targetInstallable, true); assert.equal(f.last().targetDebuggable, true);
  const before = f.calls.length;
  await assert.rejects(f.action('build'), /no associated assemble task/); assert.equal(f.calls.length, before);
  await f.action('install', undefined, 'phone'); assert.equal(f.calls.at(-1).args[0], install);
  const sources = await f.controller.resolveCurrentDebugProject('com.example.qa', f.root, new AbortController().signal);
  assert.equal(sources.androidVariant, name); assert.equal(f.modelCalls.at(-1).selection.variant, name);
  await f.controller.dispose();
});

// 功能点：任务缓存严格校验；受影响对象：restoreAndRefresh、validateVariantTasks 和 buildTargets。
// 复现路径：加载缺整个 variantTasks 的旧模型及逐项坏任务元数据/任务全集不一致缓存。
// 测试范围：缺字段只失效回显、存在却为 undefined/null/非数组/坏项/重复/假能力/缺真实任务一律失败。
// 执行入口：node --test --test-name-pattern="independent task" tests/android-build.test.js。
// 预期结果：旧模型保持 loading 到正式查询，坏对象不查询、不吞错、不保留伪目标。
// 判据：busy、目标、错误和查询次数符合全部断言。
// 功能：验证新任务字段不是可选能力兜底；输入旧缓存和坏缓存；输出刷新或明确拒绝断言。
// 验证：上述独立任务入口。
test('android-build independent task cache invalidates missing metadata and rejects corrupt metadata', async t => {
  const old = fixture(t);
  old.cache = { projects: [{ root: old.root, tasks: old.parse(tasks), variants: appVariants }] };
  const loading = old.controller.initialize();
  assert.equal(old.last().targets.length, 0); assert.equal(old.last().busy, true);
  await loading; assert.equal(old.last().target, ':app:assembleDebug'); await old.controller.dispose();
  const rows = taskMetadata(parseGradleTasks(tasks), appVariants);
  const [row, ...rest] = rows;
  for (const malformed of [undefined, null, {}, [null], [row, null], [{ ...row, variant: 'missing' }],
    [{ ...row, action: 'build' }], [{ ...row, action: 'other' }], [{ ...row, debuggable: false }], [{ ...row, extra: true }], [row, row],
    [...rows, { ...row, path: ':app:prepareDebug' }], [{ ...row, path: ':app:assembleGhost' }, ...rest],
    [{ ...row, path: ':app:assembleGhost', variant: '', debuggable: false }]]) {
    const f = fixture(t);
    f.cache = { projects: [{ ...cachedProject(f.root, f.parse(tasks), appVariants), variantTasks: malformed }] };
    await assert.rejects(f.controller.initialize(), /Invalid .*variant task|missing from Gradle tasks/);
    assert.equal(f.calls.length, 0); assert.equal(f.last().status, 'Failed'); assert.equal(f.last().targets.length, 0);
    await f.controller.dispose();
  }
});

// 工作区缓存立即回显且保持busy，sync和刷新共用正式查询，完成后才保存新结果并Ready。
test('android-build startup cache stays loading until the authoritative refresh completes', async t => {
  const f = fixture(t);
  f.cache = { projects: [cachedProject(f.root, [':cached:assembleDemoDebug', ':cached:installDemoDebug'], [variant(':cached', 'demoDebug', true)])] };
  const cached = f.cache;
  f.hold = true;
  const startup = f.controller.initialize();
  assert.equal(f.controller.initialize(), startup);
  assert.equal(f.controller.currentApplicationId(), undefined);
  assert.equal(f.controller.currentNativeDebugMetadata(), undefined);
  await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal), /already running/);
  assert.equal(f.last().busy, true);
  assert.equal(f.last().target, ':cached:assembleDemoDebug');
  assert.notEqual(f.last().status, 'Ready');
  assert.equal(f.cacheWrites.length, 0);
  await f.action('sync');
  assert.equal(f.last().busy, true);
  assert.equal(f.last().target, ':cached:assembleDemoDebug');
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = f.action('refresh');
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.action('build'), /already running/);
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await Promise.all([startup, concurrent]);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.last().status, 'Ready');
  assert.equal(f.controller.currentApplicationId(), 'com.example.app');
  const reads = f.cacheWrites.length;
  await f.controller.initialize();
  assert.equal(f.cacheWrites.length, reads);
  assert.equal(f.cacheWrites.length, 1);
  assert.notEqual(f.cache, cached);
  assert.ok(f.cache.projects[0].tasks.includes(':app:assembleDebug'));
  assert.ok(f.cache.projects[0].tasks.every(task => /:(assemble|install)/.test(task)));
  f.hold = true;
  const refresh = f.action('refresh');
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.last().busy, true);
  await new Promise(resolve => setImmediate(resolve));
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await refresh;
  await f.controller.dispose();
  const restored = [];
  const reopened = new f.controller.constructor(message => restored.push(message), '', f.storage);
  f.hold = true;
  const reload = reopened.initialize();
  assert.equal(restored.at(-1).target, ':app:assembleDebug');
  assert.equal(restored.at(-1).busy, true);
  await new Promise(resolve => setImmediate(resolve));
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await reload;
  assert.equal(restored.at(-1).busy, false);
  await reopened.dispose();
});

/** 功能点：缓存能力完整性；受影响对象：restoreAndRefresh及共享严格校验；复现路径：分别加载缺variants旧缓存、存在variants却为null/非数组/undefined/空记录/混合记录/缺能力/坏布尔缓存；测试范围：仅整个字段缺失允许正式刷新，其余损坏明确失败；执行入口：node --test tests/android-build.test.js；预期结果：不猜能力、不吞坏数据，失败不查询Gradle；判据：loading/目标/错误/零查询断言全部通过。 */
test('android-build AGP debuggable cache never invents missing or malformed capability', async t => {
  const f = fixture(t);
  f.cache = { projects: [{ root: f.root, tasks: [':old:assembleDebug', ':old:installDebug'] }] };
  f.hold = true;
  const startup = f.controller.initialize();
  assert.equal(f.last().targets.length, 0);
  assert.equal(f.last().targetDebuggable, false);
  assert.equal(f.last().busy, true);
  await new Promise(resolve => setImmediate(resolve));
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await startup; await f.controller.dispose();
  for (const malformed of [null, {}, undefined, [null], [variant(':app', 'debug', true), null],
    [{ modulePath: ':app', name: 'debug', debuggable: true }],
    [{ modulePath: ':app', name: 'debug', debuggable: 'true', installable: true }],
    [variant(':app', 'debug', true), { modulePath: ':app', name: 'release', debuggable: false }]]) {
    const broken = fixture(t);
    broken.cache = { projects: [{ root: broken.root, tasks: [':app:assembleDebug'], variants: malformed }] };
    await assert.rejects(broken.controller.initialize(), /Invalid Android variant/);
    assert.equal(broken.calls.length, 0);
    assert.equal(broken.last().status, 'Failed');
    await broken.controller.dispose();
  }
});

// 正式刷新失败不能以缓存伪成功，也不能污染上次成功缓存；恢复后可正常更新。
test('android-build startup failure ends loading and preserves only the successful cache', async t => {
  const f = fixture(t);
  f.cache = { projects: [cachedProject(f.root, [':app:assembleRelease', ':app:installRelease'], [variant(':app', 'release', false)])] };
  const cache = f.cache;
  f.fail = 'Gradle startup failed';
  await assert.rejects(f.controller.initialize(), /Gradle startup failed/);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().status, 'Failed');
  assert.match(f.last().error, /Gradle startup failed/);
  assert.equal(f.last().targets.length, 0);
  assert.equal(f.cache, cache);
  assert.equal(f.cacheWrites.length, 0);
  await f.action('refresh');
  assert.equal(f.last().status, 'Ready');
  assert.equal(f.cacheWrites.length, 1);
  await f.controller.dispose();
});

// 查询取消不得写入缓存，持久化未结束时也不能提前结束loading，缓存存储故障需如实报错。
test('android-build startup cancellation and cache persistence preserve loading ownership', async t => {
  const f = fixture(t);
  f.cache = { projects: [cachedProject(f.root, [':app:assembleRelease', ':app:installRelease'], [variant(':app', 'release', false)])] };
  const cache = f.cache;
  f.hold = true;
  const pending = f.controller.initialize();
  const cancelled = assert.rejects(pending, /cancelled/);
  await new Promise(resolve => setImmediate(resolve));
  await f.action('stop'); await cancelled;
  assert.equal(f.cache, cache);
  assert.equal(f.cacheWrites.length, 0);
  assert.equal(f.last().busy, false);
  f.hold = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const update = f.storage.update;
  f.storage.update = async (...args) => { await gate; return update(...args); };
  const refresh = f.action('refresh');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.last().busy, true);
  assert.notEqual(f.last().status, 'Ready');
  release(); await refresh;
  assert.equal(f.last().status, 'Ready');
  f.cacheFailure = new Error('workspace storage failed');
  await assert.rejects(f.action('refresh'), /workspace storage failed/);
  assert.equal(f.last().busy, false);
  assert.match(f.last().error, /workspace storage failed/);
  await f.controller.dispose();
});

// 无缓存仍立即加载，工作区外缓存不回显，空工程的成功结果可以清除旧缓存。
test('android-build initialization isolates workspace cache and persists an empty project result', async t => {
  const f = fixture(t);
  f.cache = { projects: [cachedProject(path.join(f.root, '..', 'unrelated'), f.parse(tasks), appVariants)] };
  f.roots = [];
  const startup = f.controller.initialize();
  assert.equal(f.last().busy, true);
  assert.equal(f.last().targets.length, 0);
  await startup;
  assert.equal(f.last().status, 'No Gradle project');
  assert.equal(f.last().busy, false);
  assert.equal(f.cache.projects.length, 0);
  await f.controller.dispose();
});

// 空缓存首次启动也发布busy；读取缓存异常必须以Promise拒绝返回，供激活入口统一报告。
test('android-build initialization without cache loads once and cache read errors reject asynchronously', async t => {
  const f = fixture(t); f.hold = true;
  const startup = f.controller.initialize();
  assert.equal(f.last().busy, true);
  assert.equal(f.last().projects.length, 0);
  await f.action('sync');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await startup;
  assert.equal(f.last().status, 'Ready');
  assert.equal(f.cacheWrites[0].key, 'android-ide.agpTaskProviders');
  await f.controller.dispose();
  const g = fixture(t);
  g.storage.get = () => { throw new Error('cache read failed'); };
  let pending;
  assert.doesNotThrow(() => { pending = g.controller.initialize(); });
  await assert.rejects(pending, /cache read failed/);
  assert.equal(g.calls.length, 0);
  assert.equal(g.last().status, 'Failed');
  assert.equal(g.last().busy, false);
  assert.equal(g.last().targets.length, 0);
  await g.action('sync');
  assert.match(g.last().error, /cache read failed/);
  await g.controller.dispose();
});

// 多根查询第二项失败不能保存半份新缓存；工作区内嵌套根可回显，相邻前缀目录不能混入。
test('android-build multi-root startup preserves the previous cache when a later root fails', async t => {
  const f = fixture(t);
  const nested = path.join(f.root, 'nested'); fs.mkdirSync(nested);
  for (const file of ['gradlew', 'gradlew.bat']) fs.writeFileSync(path.join(nested, file), '');
  f.roots = [f.root, nested];
  f.cache = { projects: [f.root, nested, f.root + '-other'].map(root => cachedProject(root, [':app:assembleDebug', ':app:installDebug'], [variant(':app', 'debug', true)])) };
  const cached = f.cache;
  f.hold = true;
  const startup = f.controller.initialize();
  const failed = assert.rejects(startup, /second root failed/);
  assert.deepEqual(Array.from(f.last().projects, project => project.id), [f.root, nested]);
  await new Promise(resolve => setImmediate(resolve));
  f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 2);
  f.held.stderr.emit('data', Buffer.from('second root failed')); f.held.finish(1);
  await failed;
  assert.equal(f.cache, cached);
  assert.equal(f.cacheWrites.length, 0);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().projects.length, 0);
  f.hold = false; await f.controller.dispose();
});

// 多工作区缓存经过序列化重开后仍可回显；新查询移除的工程及已消失变体不能留在正式结果中。
test('android-build serialized multi-workspace cache is replaced by the authoritative project list', async t => {
  const f = fixture(t);
  const other = path.join(f.root, 'second'); fs.mkdirSync(other);
  for (const file of ['gradlew', 'gradlew.bat']) fs.writeFileSync(path.join(other, file), '');
  f.vscode.workspace.workspaceFolders = [{ uri: { fsPath: f.root } }, { uri: { fsPath: other } }];
  f.cache = JSON.parse(JSON.stringify({ projects: [
    cachedProject(f.root, [':app:assembleOldDebug', ':app:installOldDebug'], [variant(':app', 'oldDebug', true)]),
    cachedProject(other, [':feature:assemblePaidDebug', ':feature:installPaidDebug'], [variant(':feature', 'paidDebug', true)]),
  ] }));
  f.variants = [variant(':feature', 'paidDebug', true)];
  f.roots = [other]; f.hold = true;
  const startup = f.controller.initialize();
  assert.equal(f.last().projects.length, 2);
  assert.equal(f.last().target, ':app:assembleOldDebug');
  assert.equal(f.last().busy, true);
  await new Promise(resolve => setImmediate(resolve));
  f.hold = false; f.held.stdout.emit('data', Buffer.from('feature:assemblePaidDebug\nfeature:installPaidDebug\n')); f.variants = [variant(':feature', 'paidDebug', true)]; f.held.finish();
  await startup;
  assert.deepEqual(Array.from(f.last().projects, project => project.id), [other]);
  assert.equal(f.last().target, ':feature:assemblePaidDebug');
  assert.equal(f.last().busy, false);
  assert.deepEqual(Array.from(f.cache.projects, project => project.root), [other]);
  assert.equal(f.last().targets.some(target => target.variant === 'oldDebug'), false);
  await f.controller.dispose();
});

// 缓存不能绕过工作区信任；未受信任时不查询、不写缓存，错误快照可供晚订阅回放。
test('android-build cached startup respects workspace trust and does not query Gradle', async t => {
  const f = fixture(t);
  f.cache = { projects: [cachedProject(f.root, f.parse(tasks), appVariants)] };
  f.vscode.workspace.isTrusted = false;
  await assert.rejects(f.controller.initialize(), /not trusted/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.cacheWrites.length, 0);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().status, 'Unavailable');
  assert.equal(f.last().projects.length, 0);
  assert.equal(f.last().targets.length, 0);
  await f.action('sync');
  assert.match(f.last().error, /not trusted/);
  await f.controller.dispose();
});

// 损坏的持久化缓存必须发布失败快照，不能把旧快照留给后来打开的面板或触发真实查询。
test('android-build invalid cache publishes a failed state without using stale projects', async t => {
  for (const cached of [{}, { projects: null }, { projects: [{ root: 'relative', tasks: [] }] },
    { projects: [{ root: os.tmpdir(), tasks: [null] }] }]) {
    const f = fixture(t); f.cache = cached;
    await assert.rejects(f.controller.initialize(), /Invalid Gradle project cache/);
    assert.equal(f.last().status, 'Failed');
    assert.equal(f.last().busy, false);
    assert.equal(f.last().projects.length, 0);
    assert.equal(f.last().targets.length, 0);
    assert.equal(f.calls.length, 0);
    assert.equal(f.cacheWrites.length, 0);
    const failed = f.last(); await f.action('sync'); assert.equal(f.last(), failed);
    await f.controller.dispose();
  }
});

// 已验证的真实结果进入不可取消存储提交后，Stop等待落盘；界面不发布Ready，下一次启动可重新验证该成功结果。
test('android-build stop during cache commit waits for storage and never publishes Ready', async t => {
  const f = fixture(t);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const update = f.storage.update;
  f.storage.update = async (...args) => { entered(); await gate; return update(...args); };
  const pending = f.controller.initialize();
  const cancelled = assert.rejects(pending, /cancelled/);
  await started;
  assert.equal(f.controller.currentApplicationId(), undefined);
  let stopped = false;
  const stop = f.action('stop').then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().running, false);
  assert.equal(f.last().stopping, true);
  assert.equal(f.messages.some(message => message.status === 'Ready'), false);
  release(); await stop; await cancelled;
  assert.equal(f.last().status, 'Stopped');
  assert.equal(f.last().busy, false);
  assert.equal(f.last().targets.length, 0);
  assert.equal(f.controller.currentApplicationId(), undefined);
  assert.equal(f.cacheWrites.length, 1);
  assert.ok(f.cache.projects[0].tasks.includes(':app:assembleDebug'));
  await f.controller.dispose();
});

// 大型工程的任务模型不经过256KiB日志缓冲；四组风味与安装任务完整保留。
test('android-build discovers flavored variants from models larger than the log limit', async t => {
  const f = fixture(t);
  const variants = ['CnPhoneDebug', 'CnTabletDebug', 'GlobalPhoneDebug', 'GlobalTabletDebug'];
  f.variants = variants.map(name => variant(':app', name[0].toLowerCase() + name.slice(1), true));
  f.toolingTasks = variants.flatMap(variant => [':app:assemble' + variant, ':app:install' + variant]);
  f.toolingTasks.push(...Array.from({ length: 8000 }, (_, i) => ':module:generateUnrelatedAndroidResourceTask' + i));
  assert.ok(f.toolingTasks.join('\n').length > 256 * 1024);
  await f.action('refresh');
  assert.deepEqual(Array.from(f.last().targets, target => target.id), ['install', 'assemble'].flatMap(action => variants.map(name => ':app:' + action + name)));
  assert.deepEqual(Array.from(f.last().targets, target => target.variant), [...f.variants, ...f.variants].map(model => model.name));
  assert.equal(f.calls.length, 0);
  assert.equal(f.last().busy, false);
  await f.controller.dispose();
});

// 实际Controller连接打包Tooling服务；显式工程环境断言多风味选择，不启动安装、构建或设备命令。
test('android-build actual Tooling API discovers the selected project variants', { skip: !process.env.DSH_GRADLE_TEST_ANDROID_ROOT }, async t => {
  const root = process.env.DSH_GRADLE_TEST_ANDROID_ROOT;
  assert.ok(process.env.JAVA_HOME && path.isAbsolute(process.env.JAVA_HOME), '真实 Gradle 回归需要绝对 JAVA_HOME');
  const toolingModule = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleTooling.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module: toolingModule, exports: toolingModule.exports, process, Buffer, require });
  const states = [];
  const vscode = {
    workspace: { isTrusted: true, findFiles: async () => [{ fsPath: path.join(root, 'settings.gradle.kts') }] },
    window: { createOutputChannel: () => ({ clear() {}, append() {}, replace() {}, dispose() {} }) },
  };
  const gradleHome = gradleHomeFixture(vscode, () => process.env.JAVA_HOME);
  const module = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, Buffer, process, AbortController,
    require: id => id.includes('adb-server/adb-server') ? { ensureAdbServer: async () => 5037 } : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : id === './gradleJavaHome' ? gradleHome : id === 'vscode' ? vscode : (id === './gradleTooling' || id === './android-compiler/gradleTooling') ? toolingModule.exports : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [], selectAndroidDebugConfiguration: () => undefined, startAndroidDebugging: async () => undefined } : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : (id === './android-debugger/device' || id === '../android-debugger/device') ? { DebugDevice: class { constructor(serial, projectRoot) { this.serial = serial; this.projectRoot = projectRoot; } async launch() { return 777; } } } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [] } : id === './autoConfig' || (id === './android-debugger/autoConfig' || id === '../android-debugger/autoConfig') ? autoApi : (id === './sdk' || id === '../sdk') ? { sdkRoot: () => undefined } : (id === './androidProjectModel' || id === './android-compiler/androidProjectModel') ? {} : require(id) });
  const controller = new module.exports.AndroidBuildController(state => states.push(state), path.resolve(__dirname, '..'));
  t.after(() => controller.dispose());
  const times = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    await controller.handle({ type: 'buildPanel', action: 'refresh' });
    times.push(Math.round(performance.now() - start));
    const expected = JSON.parse(process.env.DSH_GRADLE_TEST_EXPECTED_VARIANTS || '["debug"]');
    assert.deepEqual([...new Set(Array.from(states.at(-1).targets, target => target.variant))].sort(), expected.sort());
    assert.ok(states.at(-1).targets.every(target => target.id === target.task && target.label.startsWith(target.task.slice(target.task.lastIndexOf(':') + 1)) && !/[\s|]/.test(target.label)));
    assert.equal(states.at(-1).busy, false);
  }
  t.diagnostic(JSON.stringify({ firstMs: times[0], stableMs: times.slice(1), targets: Array.from(states.at(-1).targets, target => target.id) }));
  if (process.env.DSH_GRADLE_TEST_STATE_OUTPUT) fs.writeFileSync(process.env.DSH_GRADLE_TEST_STATE_OUTPUT, JSON.stringify(states.at(-1)));
});

// npm test：并发Gradle刷新共享同一模型查询，不重复执行，也不把相同请求误报为busy。
test('android-build concurrent refreshes share the active discovery', async t => {
  const f = fixture(t); f.hold = true;
  const first = f.action('refresh');
  await new Promise(resolve => setImmediate(resolve));
  const second = f.action('refresh');
  assert.equal(f.calls.length, 1);
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = [variant(':app', 'debug', true)]; f.held.finish();
  await Promise.all([first, second]);
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.controller.dispose();
});

// 功能点：项目生效 JDK/SDK 改动自动刷新模型，不中断或重跑已有动作。
// 受影响对象：onProjectLocalConfigChanged、currentProjectRoot、flushGradleRefresh、query 和 Wrapper 环境。
// 复现路径：先发现模型建立路径基线，再投递同值/变更事件；挂起查询或构建后连续修改，最后结算或停止。
// 测试范围：按根隔离、SDK 单独变更、忙碌合并、最新路径、Busy/Ready、取消和停用，以及宿主/ADB 环境隔离。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：每根传入自身 JDK/SDK，只刷新最终路径；原任务只执行一次，宿主和设备命令不继承项目覆盖。
// 判据：精确根、路径、环境、查询和前台命令次数均匹配；服务真实 close 屏障另由 gradle-tooling.test.js 覆盖。
test('android-build refreshes an idle model only for a changed JDK', async t => {
  const f = fixture(t);
  f.vscode.workspace.isTrusted = false;
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.deepEqual(f.homeRoots, []);
  assert.deepEqual(f.sdkRoots, []);
  assert.equal(f.gradleQueries.length, 0);
  f.vscode.workspace.isTrusted = true;
  assert.equal(f.controller.currentProjectRoot(), undefined);
  await f.action('refresh');
  const original = f.javaHome;
  assert.equal(f.controller.currentProjectRoot(), f.root);
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.deepEqual(f.gradleQueries.map(runtime => runtime.home), [original]);
  f.javaHome = path.join(f.root, 'new jdk');
  f.controller.onProjectLocalConfigChanged(f.root);
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.equal(f.controller.operation?.action, 'refresh');
  await f.controller.operation.done;
  assert.deepEqual(f.gradleQueries.map(runtime => runtime.home), [original, f.javaHome]);
  assert.equal(f.last().status, 'Ready');
  await f.controller.dispose();
  f.javaHome += '-after-dispose';
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.equal(f.gradleQueries.length, 2);
});

test('android-build isolates model and Wrapper JDK SDK paths between project roots', async t => {
  const f = fixture(t), other = secondProject(f);
  const hostBefore = { ...process.env };
  const inherited = { JAVA_HOME: 'host jdk', ANDROID_HOME: 'host sdk', ANDROID_SDK_ROOT: 'host sdk root', KEEP: 'unchanged' };
  Object.assign(f.env, inherited);
  for (const root of f.roots) {
    f.javaHomes.set(root, path.join(root, 'local jdk'));
    f.sdks.set(root, path.join(root, 'local sdk'));
  }
  await f.action('refresh');
  assert.deepEqual(f.runtimeRoots, [f.root, other]);
  assert.deepEqual(f.homeRoots, [f.root, other]);
  assert.deepEqual(f.sdkRoots, [f.root, other]);
  assert.deepEqual(f.gradleQueries.map(({ root, home, java, sdk }) => ({ root, home, java, sdk })), f.roots.map(root => ({
    root, home: f.javaHomes.get(root), java: path.join(f.javaHomes.get(root), 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), sdk: f.sdks.get(root),
  })));
  for (const root of f.roots) {
    await f.action('project', root);
    assert.equal(f.controller.currentProjectRoot(), root);
    await f.action('install', undefined, 'phone');
    const wrapper = f.calls.findLast(call => call.options?.cwd === root && call.args.includes(':app:installDebug'));
    assert.equal(wrapper.options.env.JAVA_HOME, f.javaHomes.get(root));
    assert.equal(wrapper.options.env.ANDROID_HOME, f.sdks.get(root));
    assert.equal(wrapper.options.env.ANDROID_SDK_ROOT, f.sdks.get(root));
    assert.equal(wrapper.options.env.ANDROID_SERIAL, 'phone');
    assert.equal(wrapper.options.env.KEEP, inherited.KEEP);
    assert.deepEqual(f.calls.findLast(call => call.command === 'sdk adb').options.env, inherited);
  }
  assert.deepEqual(f.env, inherited);
  assert.deepEqual({ ...process.env }, hostBefore);
  const queries = f.gradleQueries.length;
  f.controller.onProjectLocalConfigChanged(f.root);
  f.controller.onProjectLocalConfigChanged(other);
  assert.equal(f.gradleQueries.length, queries);
  f.sdks.set(other, path.join(other, 'changed sdk'));
  f.controller.onProjectLocalConfigChanged(other);
  const refreshing = f.controller.operation.done;
  f.controller.onProjectLocalConfigChanged(other);
  await refreshing;
  assert.deepEqual(f.gradleQueries.slice(queries).map(({ root, home, sdk }) => ({ root, home, sdk })), f.roots.map(root => ({ root, home: f.javaHomes.get(root), sdk: f.sdks.get(root) })));
  assert.equal(f.last().project, other);
  f.sdkError = new Error('invalid project configuration');
  assert.throws(() => f.controller.onProjectLocalConfigChanged(other), error => error === f.sdkError);
  assert.equal(f.gradleQueries.length, queries + 2);
  await f.controller.dispose();
});

test('android-build keeps inherited SDK environment when the project has no SDK', async t => {
  const f = fixture(t);
  Object.assign(f.env, { ANDROID_HOME: 'inherited home', ANDROID_SDK_ROOT: 'inherited root' });
  await f.action('refresh');
  await f.action('build');
  assert.equal(f.gradleQueries[0].sdk, undefined);
  assert.equal(f.calls.at(-1).options.env.ANDROID_HOME, 'inherited home');
  assert.equal(f.calls.at(-1).options.env.ANDROID_SDK_ROOT, 'inherited root');
  assert.deepEqual(f.env, { ANDROID_HOME: 'inherited home', ANDROID_SDK_ROOT: 'inherited root' });
  await f.controller.dispose();
});

test('android-build merges SDK changes while busy without rerunning the original build', async t => {
  const f = fixture(t);
  await f.action('refresh');
  f.hold = true;
  const building = f.action('build');
  f.sdk = path.join(f.root, 'intermediate sdk');
  f.controller.onProjectLocalConfigChanged(f.root);
  f.sdk = path.join(f.root, 'final sdk');
  f.controller.onProjectLocalConfigChanged(f.root);
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.equal(f.gradleQueries.length, 1);
  f.hold = false; f.held.finish();
  await building;
  assert.equal(f.controller.operation?.action, 'refresh');
  await f.controller.operation.done;
  assert.deepEqual(f.gradleQueries.map(query => query.sdk), [undefined, f.sdk]);
  assert.equal(f.calls.filter(call => call.args?.includes(':app:assembleDebug')).length, 1);
  assert.equal(f.last().status, 'Ready');
  await f.controller.dispose();
});

test('android-build reruns model discovery with the newest JDK after the old query settles', async t => {
  const f = fixture(t);
  const original = f.javaHome;
  f.hold = true;
  const first = f.action('refresh');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.gradleQueries.map(runtime => runtime.home), [original]);
  f.javaHome = path.join(f.root, 'intermediate');
  f.controller.onProjectLocalConfigChanged(f.root);
  f.javaHome = path.join(f.root, 'final');
  f.controller.onProjectLocalConfigChanged(f.root);
  assert.equal(f.gradleQueries.length, 1);
  f.hold = false;
  f.held.stdout.emit('data', Buffer.from(tasks));
  f.held.finish();
  await first;
  assert.equal(f.controller.operation?.action, 'refresh');
  await f.controller.operation.done;
  assert.deepEqual(f.gradleQueries.map(runtime => runtime.home), [original, f.javaHome]);
  assert.equal(f.last().status, 'Ready');
  await f.controller.dispose();
});

test('android-build waits for stop cleanup before the requested JDK refresh', async t => {
  const f = fixture(t);
  await f.action('refresh');
  f.hold = true; f.closeOnKill = false;
  const rejected = assert.rejects(f.action('build'), /cancelled/);
  const stopped = f.action('stop');
  f.javaHome = path.join(f.root, 'jdk after stop');
  f.controller.onProjectLocalConfigChanged(f.root);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.gradleQueries.length, 1);
  f.hold = false;
  f.held.finish(null, 'SIGTERM');
  await stopped; await rejected;
  assert.equal(f.controller.operation?.action, 'refresh');
  await f.controller.operation.done;
  assert.equal(f.gradleQueries.length, 2);
  assert.equal(f.gradleQueries[1].home, f.javaHome);
  assert.equal(f.last().status, 'Ready');
  await f.controller.dispose();
});

test('android-build reports a confirmed Gradle JVM error with edit config and keeps ordinary failures unchanged', async t => {
  const f = fixture(t);
  const failure = 'Gradle requires JVM 17 or later to run. Your build is currently configured to use JVM 11.';
  f.fail = failure;
  await assert.rejects(f.action('refresh'), /Gradle requires JVM 17/);
  assert.match(f.last().error, /Gradle Project discovery failed.*Gradle requires JVM 17/s);
  const failed = f.last();
  assert.equal(failed.canEditGradleJavaHome, true);
  await f.action('sync');
  assert.equal(f.last(), failed);
  await f.action('refresh');
  assert.equal(f.last().canEditGradleJavaHome, undefined);
  f.fail = failure;
  await assert.rejects(f.action('build'), /Gradle requires JVM 17/);
  assert.equal(f.last().canEditGradleJavaHome, true);
  f.fail = 'Task :app:assembleDebug failed: dependency unavailable';
  await assert.rejects(f.action('build'), /dependency unavailable/);
  assert.equal(f.last().canEditGradleJavaHome, undefined);
  assert.deepEqual(f.jdkNotifications, []);
  await f.controller.dispose();
});

// npm test：双面板sync在发现、运行、失败和停止阶段只回放同一快照，不重入任务或清除选择。
test('android-build sync replays shared state without repeating discovery or losing lifecycle', async t => {
  const f = fixture(t);
  f.hold = true;
  const initial = f.action('sync');
  await new Promise(resolve => setImmediate(resolve));
  const count = f.calls.length;
  await f.action('sync');
  assert.equal(f.last().busy, true);
  assert.equal(f.calls.length, count);
  f.hold = false; f.held.stdout.emit('data', Buffer.from(tasks)); f.variants = structuredClone(defaultTaskVariants); f.held.finish();
  await initial;
  await f.action('target', ':app:assembleRelease');
  await f.action('runMode', 'debug-0');
  assert.equal(f.last().gradleLoading, false);
  const selected = f.last();
  await f.action('sync'); assert.equal(f.last(), selected);
  await f.action('target', ':app:assembleDebug'); await f.action('runMode', 'run');
  await f.action('run', undefined, 'phone');
  const running = f.last(); await f.action('sync'); assert.equal(f.last(), running); assert.equal(f.last().running, true);
  await f.action('stop'); const stopped = f.last(); await f.action('sync'); assert.equal(f.last(), stopped); assert.equal(f.last().running, false);
  f.fail = 'Gradle sync failure'; await assert.rejects(f.action('build'), /Gradle sync failure/);
  const failed = f.last(), commands = f.calls.length;
  await f.action('sync'); assert.equal(f.last(), failed); assert.match(f.last().error, /Gradle sync failure/); assert.equal(f.calls.length, commands);
  await f.controller.dispose();
});

// npm test：Gradle Wrapper失败需带项目根和原始输出，失败清空旧选择，下一次显式刷新可重新获取项目和变体。
test('android-build Gradle discovery failure is diagnosable and recoverable', async t => {
  const f = fixture(t);
  await f.action('refresh');
  assert.equal(f.last().projects.length, 1);
  fs.appendFileSync(path.join(f.root, 'settings.gradle.kts'), '\n// changed\n');
  f.fail = 'Could not resolve plugin';
  await assert.rejects(f.action('refresh'), error => {
    assert.ok(error.message.includes('Gradle Project discovery failed in ' + f.root));
    assert.match(error.message, /Could not resolve plugin/);
    return true;
  });
  assert.deepEqual(Array.from(f.last().projects), []);
  assert.deepEqual(Array.from(f.last().targets), []);
  await f.action('refresh');
  assert.equal(f.last().projects.length, 1);
  assert.equal(f.last().target, ':app:assembleDebug');
  await f.controller.dispose();
});

// npm test：无项目、缺 wrapper、每次信任变化和非法消息均明确失败，不执行命令。
test('android-build empty workspace and unavailable prerequisites', async t => {
  const f = fixture(t); f.roots = [];
  await f.action('refresh'); assert.equal(f.last().status, 'No Gradle project');
  await assert.rejects(f.action('build'), /Select a Gradle project/);
  f.roots = [f.root]; fs.unlinkSync(path.join(f.root, 'gradlew'));
  await assert.rejects(f.action('refresh'), /No Gradle Wrapper/);
  f.vscode.workspace.isTrusted = false;
  await assert.rejects(f.action('refresh'), /not trusted/);
  await assert.rejects(f.action('garbage'), /Invalid build/);
  assert.equal(f.calls.length, 0);
  await f.controller.dispose();
  await assert.rejects(f.action('refresh'), /disposed/);
});

/// 功能点：Clean Project 按 Android Studio 语义清理当前 Gradle 根。
/// 受影响对象：AndroidBuildController.handle/execute、Gradle Wrapper 参数、输出状态和 APK 复用记录。
/// 复现路径：发现一个有效 Gradle 根，以受控产物状态记录复用资格，移除当前变体选择后执行 cleanProject；再分别挂起并停止 Clean、注入 Gradle 失败。
/// 测试范围：无需变体和设备、固定根任务 clean、项目 cwd/JDK/SDK 环境、输出可见性、产物失效、互斥、取消、失败传播及空项目拒绝。
/// 执行入口：node --test --test-name-pattern="Clean Project" tests/android-build.test.js。
/// 预期结果：仅执行 `clean --console=plain`；成功状态为 Clean Project succeeded，停止时等待进程关闭且不伪造成功，失败保持原错误。
/// 判据：命令、参数、工作目录、环境、状态、输出、缓存、互斥、取消及拒绝断言全部通过。
test('android-build Clean Project executes the selected Gradle root clean task', async t => {
  const f = fixture(t); await f.action('refresh');
  let currentArtifact = true;
  f.controller.inputTracker.isCurrent = (root, variant) => root === f.root && variant === 'app:debug' && currentArtifact;
  f.controller.inputTracker.invalidate = root => { assert.equal(root, f.root); currentArtifact = false; };
  assert.equal(f.controller.inputTracker.isCurrent(f.root, 'app:debug'), true);
  f.controller.targetId = '';
  const shown = f.channel.shown;
  await f.action('cleanProject');
  const call = f.calls.at(-1);
  assert.deepEqual(Array.from(call.args.slice(0, 2)), ['clean', '--console=plain']);
  assert.equal(call.options.cwd, f.root);
  assert.equal(call.options.env.JAVA_HOME, f.javaHome);
  assert.equal(call.options.env.ANDROID_HOME, f.sdk);
  assert.equal(call.options.env.ANDROID_SDK_ROOT, f.sdk);
  assert.equal(call.options.env.ANDROID_SERIAL, undefined);
  assert.equal(f.controller.inputTracker.isCurrent(f.root, 'app:debug'), false);
  assert.equal(f.last().status, 'Clean Project succeeded');
  assert.equal(f.channel.shown, shown + 1);
  assert.match(f.channel.text, /\[阶段\] 执行 Clean Project：clean/);
  assert.match(f.channel.text, /\[结果\] Clean Project succeeded/);
  f.hold = true; f.closeOnKill = false;
  const pending = f.action('cleanProject');
  const cancelled = assert.rejects(pending, /cancelled/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.last().busy, true);
  await assert.rejects(f.action('build'), /already running/);
  let stopped = false;
  const stop = f.action('stop').then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal(f.last().stopping, true);
  f.hold = false; f.held.finish(null, 'SIGTERM');
  await Promise.all([stop, cancelled]);
  assert.equal(f.last().status, 'Stopped');
  assert.doesNotMatch(f.channel.text, /\[结果\] Clean Project succeeded/);
  f.closeOnKill = true;
  f.fail = 'Clean failure';
  await assert.rejects(f.action('cleanProject'), /Clean failure/);
  assert.equal(f.last().status, 'Failed');
  f.controller.projects = []; f.controller.projectId = '';
  const count = f.calls.length;
  await assert.rejects(f.action('cleanProject'), /Select a Gradle project first/);
  assert.equal(f.calls.length, count);
  await f.controller.dispose();
});

// npm test：Build 不要求设备，Install 使用独立 install task 和 ANDROID_SERIAL，失败保留日志并恢复 UI。
test('android-build build and targeted install preserve task and error semantics', async t => {
  const f = fixture(t); await f.action('refresh');
  await f.action('build'); assert.ok(f.calls.at(-1).args.includes(':app:assembleDebug'));
  assert.equal(f.last().status, 'Build succeeded');
  await f.action('install', undefined, 'usb-1');
  assert.ok(f.calls.at(-1).args.includes(':app:installDebug'));
  assert.equal(f.calls.at(-1).options.env.ANDROID_SERIAL, 'usb-1');
  const count = f.calls.length;
  await assert.rejects(f.action('install'), /device serial/);
  assert.equal(f.calls.length, count);
  f.offline = true; await assert.rejects(f.action('install', undefined, 'usb-1'), /not online/);
  f.fail = 'Gradle failure'; await assert.rejects(f.action('build'), /Gradle failure/);
  assert.equal(f.last().busy, false); assert.match(f.last().error, /Gradle failure/);
  assert.match(f.channel.text, /Gradle failure/);
  await f.controller.dispose();
});

// npm test：Run 必须先 install，再仅启动所选模块的包；Stop 不随当前设备选择漂移。
test('android-build run installs selected package and stop owns original serial', async t => {
  const f = fixture(t); await f.action('refresh');
  const other = path.join(f.root, 'other', 'build', 'outputs', 'apk', 'debug'); fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'output-metadata.json'), JSON.stringify({ variantName: 'debug', applicationId: 'com.wrong.app' }));
  await f.action('run', undefined, 'phone');
  assert.ok(f.calls.at(-2).args.includes(':app:installDebug'));
  assert.deepEqual(Array.from(f.calls.at(-1).args).slice(0, 7), ['-s', 'phone', 'shell', 'am', 'start', '-n', 'com.example.app/.MainActivity']);
  assert.equal(f.last().running, true);
  await f.action('stop', undefined, 'other-phone');
  assert.deepEqual(Array.from(f.calls.at(-1).args), ['-s', 'phone', 'shell', 'am', 'force-stop', 'com.example.app']);
  assert.equal(f.last().running, false);
  await f.controller.dispose();
});

// 功能点：Debug Attach 目标进程未启动时停止操作并显示非模态通知。
// 受影响对象：AndroidBuildController.execute/handle、调试启动边界、VS Code 状态栏通知和 Device Tools 构建状态。
// 复现路径：刷新可调试变体，在目标包没有可附加进程时点击 Debug Attach。
// 测试范围：目标进程不存在的异常路径、通知不弹窗、零调试会话、操作清理和错误状态回归。
// 执行入口：node --test --test-name-pattern="debug attach reports" tests/android-build.test.js。
// 预期结果：只发送一次 5 秒状态栏通知，不调用错误弹窗；信息栏为 Failed 且保留错误，操作结束且不建立调试会话。
// 判据：状态栏通知内容/时长、错误弹窗调用数、状态、busy/running/activeAction 和调试调用断言全部匹配。
test('android-build debug attach reports an unavailable target process', async t => {
  const f = fixture(t); await f.action('refresh');
  f.debugFailure = f.attachError;
  await assert.rejects(f.action('debugAttach', undefined, 'phone'), /target process is not running/);
  assert.deepEqual(f.notifications, [{ message: 'Android Attach target process is not running: com.example.app', timeout: 5000 }]);
  assert.deepEqual(f.jdkNotifications, []);
  assert.equal(f.debugCalls.length, 0);
  assert.equal(f.last().status, 'Failed');
  assert.match(f.last().error, /target process is not running/);
  assert.equal(f.last().busy, false);
  assert.equal(f.last().running, false);
  assert.equal(f.last().activeAction, undefined);
  await f.controller.dispose();
});

// 功能点：设备工具栏固定 Dual，当前动作清理后重执行及跨模式切换。
// 受影响对象：AndroidBuildController.handle/stop、Run、Debug Launch、Debug Attach 和 Stop。
// 复现路径：刷新可调试变体，启动每个动作，再点同一动作、其他模式及 Stop。
// 测试范围：固定模式、切换矩阵、加载互斥、能力检查、清理失败与等待、Stop 撤销、Attach 不停止外部进程。
// 执行入口：node --test --test-name-pattern="debug toolbar" tests/android-build.test.js。
// 预期结果：仅在旧会话清理成功后重执行或切换；Launch 禁止切到 Attach；非法请求不清理原会话。
// 判据：调用、状态和清理顺序全匹配；使用受控宿主替身，不代替真机行为。
test('android-build debug toolbar repeats Dual actions after cleanup', async t => {
  const f = fixture(t); await f.action('refresh');
  await assert.rejects(f.action('debugMode', 'native'), /Invalid build panel action/);
  for (const action of ['debugLaunch', 'debugAttach']) {
    await f.action(action, undefined, 'phone');
    assert.equal(f.last().activeAction, action);
    assert.equal(f.debugCalls.at(-1)[1].mode, 'dual');
    if (action === 'debugLaunch') await assert.rejects(f.action('debugAttach', undefined, 'phone'), /Stop Debug Launch/);
    const gate = Promise.withResolvers(), before = f.debugCalls.length;
    f.groupCleanup = gate.promise;
    const repeat = f.action(action, undefined, 'phone');
    assert.equal(await pendingState(repeat), 'pending');
    assert.equal(f.last().stopping, true);
    assert.equal(f.debugCalls.length, before);
    assert.equal(f.debugStops.at(-1), false);
    gate.resolve(); await repeat;
    assert.equal(f.debugCalls.length, before + 1);
    assert.equal(f.last().activeAction, action);
    await f.action('stop');
  }
  await f.action('runApp', undefined, 'phone');
  const before = f.calls.length;
  await f.action('runApp', undefined, 'phone');
  assert.ok(f.calls[before].args.includes('force-stop'));
  assert.ok(f.calls.at(-1).args.includes('start'));
  assert.ok(!f.calls.at(-1).args.includes('-D'));
  await f.action('stop'); await f.controller.dispose();
});

// 功能：验证运行中的工具栏切换矩阵与清理屏障。
// 输入：受控安装、启动、调试连接和清理 Promise；前置条件是 AGP 能力有效。
// 输出：精确检查切换顺序、Run 转 Attach 保留目标、失败及取消不误启动。
// 验证：node --test --test-name-pattern="debug toolbar switches" tests/android-build.test.js。
test('android-build debug toolbar switches modes without overlapping sessions', async t => {
  for (const [from, to] of [['runApp', 'debugAttach'], ['runApp', 'debugLaunch'], ['debugAttach', 'runApp'], ['debugAttach', 'debugLaunch'], ['debugLaunch', 'runApp']]) {
    const f = fixture(t); await f.action('refresh'); await f.action(from, undefined, 'phone');
    const before = f.calls.length, debugBefore = f.debugCalls.length;
    await f.action(to, undefined, 'phone');
    assert.equal(f.last().toolbarAction, to, from + ' -> ' + to);
    assert.equal(f.last().busy, false); assert.equal(f.last().running, true);
    const calls = f.calls.slice(before);
    assert.equal(calls.some(call => call.args.includes('force-stop')), from !== 'debugAttach' && to !== 'debugAttach');
    assert.equal(f.debugCalls.length, debugBefore + (to === 'runApp' ? 0 : 1));
    if (from === 'debugAttach' || from === 'debugLaunch') assert.equal(f.debugStops.at(-1), false);
    if (to === 'debugAttach') assert.equal(calls.some(call => call.args.includes('start') || call.args.includes(':app:installDebug')), false);
    await f.action('stop');
    if (to === 'debugAttach') assert.equal(f.calls.slice(before).some(call => call.args.includes('force-stop')), false);
    await f.controller.dispose();
  }
  const f = fixture(t); await f.action('refresh'); await f.action('debugAttach', undefined, 'phone');
  const gate = Promise.withResolvers(); f.groupCleanup = gate.promise;
  const before = f.calls.length, debugBefore = f.debugCalls.length;
  const switching = f.action('debugLaunch', undefined, 'phone');
  assert.equal(await pendingState(switching), 'pending'); assert.equal(f.last().stopping, true);
  assert.equal(f.calls.length, before); assert.equal(f.debugCalls.length, debugBefore);
  const stopped = f.action('stop'); gate.resolve(); await Promise.all([switching, stopped]);
  assert.equal(f.last().running, false); assert.equal(f.debugCalls.length, debugBefore);
  f.groupCleanup = undefined; await f.controller.dispose();
});

// 功能：验证非法切换与清理异常不会破坏原会话或启动新动作。
// 输入：非法设备、缺失安装能力、加载中的不同动作及可控清理失败。
// 输出：请求被拒绝且无新启动；清理失败保留可重试 Stop，成功后才恢复空闲。
// 验证：node --test --test-name-pattern="debug toolbar rejects" tests/android-build.test.js。
test('android-build debug toolbar rejects invalid switching and preserves cleanup failures', async t => {
  const f = fixture(t); await f.action('refresh'); await f.action('debugAttach', undefined, 'phone');
  const before = f.debugCalls.length;
  await assert.rejects(f.action('runApp', undefined, ''), /online device/);
  const project = f.controller.projects[0];
  const target = project.variants.find(item => item.name === 'debug');
  const tasks = project.tasks, variantTasks = project.variantTasks;
  target.installable = false;
  project.tasks = tasks.filter(task => task !== ':app:installDebug');
  project.variantTasks = variantTasks.filter(task => task.path !== ':app:installDebug');
  await assert.rejects(f.action('runApp', undefined, 'phone'), /no Gradle install task/);
  target.installable = true; project.tasks = tasks; project.variantTasks = variantTasks;
  assert.equal(f.last().toolbarAction, 'debugAttach'); assert.equal(f.debugStops, undefined);
  f.groupCleanup = Promise.reject(new Error('controlled cleanup failure')); f.groupCleanup.catch(() => {});
  await assert.rejects(f.action('debugLaunch', undefined, 'phone'), /controlled cleanup failure/);
  assert.equal(f.last().cleanupFailed, true); assert.equal(f.debugCalls.length, before);
  await assert.rejects(f.action('runApp', undefined, 'phone'), /already running/);
  f.groupCleanup = undefined; await f.action('stop');
  const gate = Promise.withResolvers(); f.connection = gate.promise;
  const loading = f.action('debugAttach', undefined, 'phone');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.action('debugLaunch', undefined, 'phone'), /already running/);
  await assert.rejects(f.action('runApp', undefined, 'phone'), /already running/);
  gate.resolve(); await loading; await f.action('stop'); await f.controller.dispose();
});

/**
 * 功能点：带风味 Debug 的工具栏调试能力。
 * 受影响对象：chooseDefault、execute、debugLaunch/debugAttach 及全部调试模式。
 * 复现路径：刷新多维风味任务，默认选 Debug，写入对应 APK metadata，依次 Launch/Attach 和切换 Release。
 * 测试范围：标准及多维变体、名称与能力相反、自定义可调试类型、不可调试类型及六模式回归。
 * 执行入口：node --test --test-name-pattern="flavored debug toolbar" tests/android-build.test.js；npm test。
 * 预期结果：AGP明确可调试的变体六模式启动正确会话；AGP明确不可调试的变体拒绝；不依赖变体名称。
 * 判据：实际配置、任务、会话和零副作用断言全部通过，不替代真机调试验收。
 */
test('android-build flavored debug toolbar follows AGP debuggable capability', async t => {
  const f = fixture(t);
  f.variants = [variant(':app', 'demoDebug', true), variant(':app', 'cnPhoneDebug', true), variant(':app', 'debugDemoRelease', false)];
  f.tasks = ['DemoDebug', 'CnPhoneDebug', 'DebugDemoRelease'].flatMap(variant => [':app:assemble' + variant, ':app:install' + variant]).join('\n');
  await f.action('refresh');
  assert.equal(f.last().target, ':app:assembleCnPhoneDebug');
  for (const variant of ['DemoDebug', 'CnPhoneDebug']) {
    await f.action('target', ':app:assemble' + variant);
    fs.writeFileSync(f.metadata, JSON.stringify({ variantName: variant[0].toLowerCase() + variant.slice(1), applicationId: 'com.example.app' }));
    for (const mode of ['dual']) {
      for (const request of ['debugLaunch', 'debugAttach']) {
        await f.action(request, mode, 'phone');
        assert.equal(f.debugCalls.at(-1)[1].mode, 'dual');
        assert.equal(f.last().running, true);
        if (request === 'debugLaunch') assert.ok(f.calls.some(call => call.args?.includes(':app:install' + variant)));
        await f.action('stop');
      }
    }
  }
  await f.action('target', ':app:assembleDebugDemoRelease');
  const before = f.calls.length;
  for (const action of ['debug', 'debugLaunch', 'debugAttach']) await assert.rejects(f.action(action, undefined, 'phone'), /not debuggable according to AGP/);
  assert.equal(f.calls.length, before);
  await f.controller.dispose();
});

/**
 * 功能点：真实 AGP debuggable、installable 与变体名称彻底解耦。
 * 受影响对象：buildTargets、chooseDefault、execute、state、缓存及 Run 调试配置入口。
 * 复现路径：模型指定 debug=false、release=true、debugCallstack=true；依次选择并执行六模式、缓存加载和正式刷新。
 * 测试范围：名称相反、自定义类型、假任务排除、能力缓存、同名能力翻转、缺失/非法模型及非法调试拒绝。
 * 执行入口：node --test --test-name-pattern="AGP debuggable" tests/android-build.test.js；npm test。
 * 预期结果：所有入口只按真实布尔能力，不可调试目标启动前拒绝；属性刷新后不保留旧判断，重启恢复已选Release及其当前不可调试能力。
 * 判据：能力、默认选择、实际会话配置、任务及零副作用断言全部通过，不代替设备连接验证。
 */
test('android-build AGP debuggable overrides names for every debug entry and refresh', async t => {
  const f = fixture(t);
  f.variants = [variant(':app', 'debug', false), variant(':app', 'release', true), variant(':app', 'debugCallstack', true)];
  f.tasks += '\n:app:assembleDebugCallstack\n:app:installDebugCallstack\n:fake:assembleDebug\n:fake:installDebug';
  await f.action('refresh');
  assert.equal(f.last().target, ':app:assembleDebugCallstack');
  assert.equal(f.last().targets.some(target => target.module === 'fake'), false);
  for (const name of ['Release', 'DebugCallstack']) {
    await f.action('target', ':app:assemble' + name);
    assert.equal(f.last().targetDebuggable, true);
    fs.writeFileSync(f.metadata, JSON.stringify({ variantName: name[0].toLowerCase() + name.slice(1), applicationId: 'com.example.app' }));
    for (const mode of ['dual']) {
      for (const request of ['debugLaunch', 'debugAttach']) {
        await f.action(request, undefined, 'phone');
        assert.equal(f.last().running, true);
        assert.equal(f.debugCalls.at(-1)[1].mode, 'dual');
        await f.action('stop');
      }
    }
  }
  await f.action('target', ':app:assembleDebug');
  assert.equal(f.last().targetDebuggable, false);
  const before = f.calls.length;
  for (const action of ['debug', 'debugLaunch', 'debugAttach']) await assert.rejects(f.action(action, undefined, 'phone'), /not debuggable according to AGP/);
  await f.action('runMode', 'debug-0');
  await assert.rejects(f.action('run', undefined, 'phone'), /not debuggable according to AGP/);
  assert.equal(f.calls.length, before);
  assert.deepEqual(f.cache.projects[0].variants.map(model => model.debuggable), [false, true, true]);
  f.variants = [variant(':app', 'debug', true), variant(':app', 'release', false), variant(':app', 'debugCallstack', false)];
  await f.action('refresh');
  assert.equal(f.last().target, ':app:assembleDebug');
  assert.equal(f.last().targetDebuggable, true);
  await f.action('target', ':app:assembleRelease');
  assert.equal(f.last().targetDebuggable, false);
  const restored = [];
  const reopened = new f.controller.constructor(message => restored.push(message), '', f.storage);
  f.hold = true;
  const reload = reopened.initialize();
  assert.equal(restored.at(-1).target, ':app:assembleRelease');
  assert.equal(restored.at(-1).targetDebuggable, false);
  assert.equal(restored.at(-1).busy, true);
  await new Promise(resolve => setImmediate(resolve));
  f.hold = false; f.held.stdout.emit('data', Buffer.from(f.tasks)); f.held.finish();
  await reload;
  assert.equal(restored.at(-1).target, ':app:assembleRelease');
  assert.equal(restored.at(-1).targetDebuggable, false);
  await reopened.dispose(); await f.controller.dispose();
});

/**
 * 功能点：AGP 应用变体的调试和安装能力独立。
 * 受影响对象：buildTargets、state、execute、持久化缓存及所有安装/运行/调试入口。
 * 复现路径：四种 debuggable/installable 组合均有真实 assemble，只有 installable=true 提供 install；刷新并选择、构建和执行各入口。
 * 测试范围：选项按自己的任务类型排序；无安装任务变体不隐藏、无安装不能 Install/Run/Launch、可调试仍可 Attach、能力缓存与刷新。
 * 执行入口：node --test --test-name-pattern="installation capability" tests/android-build.test.js；npm test。
 * 预期结果：能力严格独立，拒绝发生在命令启动前，不影响 Build 和合法 Attach。
 * 判据：完整目标、布尔字段、任务、副作用和会话断言通过；不等同实际设备安装成功。
 */
test('android-build installation capability is independent from debuggable and variant visibility', async t => {
  const f = fixture(t);
  f.variants = [variant(':app', 'debug', true, true), variant(':app', 'release', false, false),
    variant(':app', 'inspect', true, false), variant(':app', 'signed', false, true)];
  f.tasks = [':app:assembleDebug', ':app:installDebug', ':app:assembleRelease', ':app:assembleInspect', ':app:assembleSigned', ':app:installSigned'].join('\n');
  await f.action('refresh');
  assert.deepEqual(Array.from(f.last().targets, item => item.id), [
    ':app:installDebug', ':app:installSigned', ':app:assembleDebug', ':app:assembleInspect', ':app:assembleRelease', ':app:assembleSigned',
  ]);
  for (const name of ['Release', 'Inspect']) {
    await f.action('target', ':app:assemble' + name);
    assert.equal(f.last().targetInstallable, false);
    await f.action('build');
    assert.ok(f.calls.at(-1).args.includes(':app:assemble' + name));
    const before = f.calls.length;
    for (const action of ['install', 'runApp', 'run']) await assert.rejects(f.action(action, undefined, 'phone'), /no Gradle install task/);
    assert.equal(f.calls.length, before);
  }
  await f.action('target', ':app:assembleInspect');
  await assert.rejects(f.action('debugLaunch', undefined, 'phone'), /no Gradle install task/);
  await f.action('debugAttach', undefined, 'phone');
  assert.equal(f.last().running, true);
  await f.action('stop');
  await f.action('target', ':app:assembleSigned');
  assert.equal(f.last().targetDebuggable, false);
  assert.equal(f.last().targetInstallable, true);
  await f.action('install', undefined, 'phone');
  assert.ok(f.calls.at(-1).args.includes(':app:installSigned'));
  assert.equal(f.cache.projects[0].variants.find(item => item.name === 'inspect').installable, false);
  f.variants = f.variants.map(item => item.name === 'inspect' ? { ...item, installable: true } : item);
  f.tasks += '\n:app:installInspect';
  await f.action('refresh'); await f.action('target', ':app:assembleInspect');
  assert.equal(f.last().targetInstallable, true);
  await f.controller.dispose();
});

/**
 * 功能点：库模块只能构建的变体进入统一列表并限制运行/调试。
 * 受影响对象：buildTargets、能力快照、execute、项目选择持久化及缓存。
 * 复现路径：应用和库均声明Debug/Release，库原始debuggable=true但没有install；刷新选择库并逐一触发动作，然后重建控制器。
 * 测试范围：库显示和精确assemble、无设备构建、全部Run/Debug拒绝、项目记忆、不可构建隐藏、任务能力不一致失败。
 * 执行入口：node --test --test-name-pattern="library build variants" tests/android-build.test.js；npm test。
 * 预期结果：库仅Build可用，不因原始debuggable获得应用调试能力，非法动作零设备或Gradle命令。
 * 判据：目标身份、能力、命令参数、拒绝和重启恢复全部断言通过。
 */
test('android-build library build variants remain selectable but cannot run or debug', async t => {
  const f = fixture(t);
  f.variants.push(variant(':library', 'debug', true, false, 'library'), variant(':library', 'release', false, false, 'library'));
  f.tasks += '\nlibrary:assembleDebug\nlibrary:assembleRelease';
  await f.controller.initialize();
  await f.action('target', ':library:assembleDebug');
  assert.equal(f.last().targetBuildable, true);
  assert.equal(f.last().targetInstallable, false);
  assert.equal(f.last().targetDebuggable, false);
  const library = f.last().targets.find(item => item.id === ':library:assembleDebug');
  assert.equal(library.kind, 'library');
  await f.action('build');
  assert.equal(f.calls.at(-1).args[0], ':library:assembleDebug');
  const before = f.calls.length;
  for (const action of ['install', 'run', 'runApp']) await assert.rejects(f.action(action, undefined, 'phone'), /no Gradle install task/);
  for (const action of ['debug', 'debugLaunch', 'debugAttach']) await assert.rejects(f.action(action, undefined, 'phone'), /not debuggable according to AGP/);
  await f.action('runMode', 'debug-0');
  await assert.rejects(f.action('run', undefined, 'phone'), /not debuggable according to AGP/);
  assert.equal(f.calls.length, before);
  await f.reopen(); await f.controller.initialize();
  assert.equal(f.last().target, ':library:assembleDebug');
  assert.equal(f.last().targetDebuggable, false);
  f.variants.push(variant(':missing', 'debug', true, false, 'library', false));
  await f.action('refresh');
  assert.equal(f.last().targets.some(item => item.id === ':missing:assembleDebug'), false);
  f.variants = f.variants.map(item => item.modulePath === ':missing' ? { ...item, buildable: true } : item);
  await assert.rejects(f.action('refresh'), /build capability does not match/);
  await f.controller.dispose();
});

// 所属会话结束释放自身状态，其他会话终止不变；再次Debug无需Stop且监听全部回收。
test('android-build debug termination releases only its owned session and permits reentry', async t => {
  const f = fixture(t); await f.action('refresh');
  await f.action('debug', undefined, 'phone');
  assert.equal(f.last().running, true);
  for (const listener of [...f.debugTerminationListeners]) listener({ configuration: f.session.configuration });
  assert.equal(f.last().running, true);
  await assert.rejects(f.action('debug', undefined, 'phone'), /Stop the current/);
  for (const listener of [...f.debugTerminationListeners]) listener(f.session);
  assert.equal(f.last().running, false);
  assert.equal(f.last().status, 'Stopped');
  assert.equal(f.debugTerminationListeners.size, 0);
  await f.action('debug', undefined, 'phone');
  assert.equal(f.debugCalls.length, 2);
  const before = f.calls.length;
  await f.action('stop');
  assert.equal(f.calls.length, before);
  assert.equal(f.debugStartListeners.size, 0);
  assert.equal(f.debugTerminationListeners.size, 0);
  await f.controller.dispose();
});

// metadata损坏/启动器失败不发布Running；Run要求metadata，非Android外部Debug缺包名/metadata仍可正常启动。
test('android-build metadata and launcher failures remain visible', async t => {
  const f = fixture(t); await f.action('refresh');
  fs.writeFileSync(f.metadata, '{broken');
  await assert.rejects(f.action('run', undefined, 'phone'), /JSON|Unexpected|property/i);
  fs.unlinkSync(f.metadata);
  await assert.rejects(f.action('run', undefined, 'phone'), /No APK metadata/);
  f.configs = [{ name: 'Android: Native Debug Launch', type: 'adapter', request: 'attach' }];
  await f.action('debug', undefined, 'phone');
  assert.equal(f.debugCalls.at(-1)[1].packageName, undefined);
  await f.action('stop');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app' }));
  f.launchOutput = 'No activities found'; await assert.rejects(f.action('run', undefined, 'phone'), /No activities/);
  assert.equal(f.last().running, false);
  await f.controller.dispose();
});

/** 六个内置组合保持所选mode/request，Debug和Stop均不构建、安装、启动或发现源码。 */
test('android-build all six built-in configurations debug without Gradle installation or source models', async t => {
  const f = fixture(t); await f.action('refresh'); fs.unlinkSync(f.metadata);
  for (let index = 0; index < 6; index++) {
    f.pickIndex = index;
    const before = f.calls.length;
    await f.action('debug', undefined, 'phone');
    const config = f.debugCalls.at(-1)[1];
    assert.equal(config.type, 'android-debug');
    assert.equal(config.mode, ['native', 'java', 'dual'][Math.floor(index / 2)]);
    assert.equal(config.request, index % 2 ? 'attach' : 'launch');
    assert.equal(config.androidMode, undefined);
    assert.equal(config.packageName, undefined); assert.equal(config.serial, 'phone');
    assert.equal(config.apkPath, undefined); assert.equal(config.androidApkInstalled, undefined);
    assert.equal(config.androidSourceRoots, undefined); assert.equal(config.sourcePaths, undefined);
    assert.equal(config.java?.sourcePaths, undefined);
    assert.equal(config.native?.abi, undefined);
    if (config.native) assert.deepEqual(JSON.parse(JSON.stringify(config.native.symbolSearchPaths ?? [])), []);
    assert.equal(f.calls.length, before + 1);
    assert.ok(f.calls.at(-1).args.includes('get-state'));
    assert.equal(f.modelCalls.length, 0);
    const stopBefore = f.calls.length;
    await f.action('stop'); assert.equal(f.calls.length, stopBefore);
  }
  await f.controller.dispose();
});

// 显式配置不被metadata覆盖，缺metadata也可启动；只覆盖当前真实 Android 类型与外部类型，不重新引入已删除的 Native 根类型。
test('android-build preserves explicit Android and external options without model discovery', async t => {
  const f = fixture(t); await f.action('refresh');
  for (const type of ['android-debug', 'android-jvm', 'third-party']) {
    const selected = { name: 'Android: Native Debug Launch', type, request: 'launch', ...(type === 'android-jvm' ? { android: true } : {}),
      mode: type === 'android-jvm' ? 'java' : 'dual', packageName: 'com.user.chosen', target: 'explicit-target', serial: 'explicit-serial',
      apkPath: '/explicit/app.apk', androidProjectRoot: '/explicit/root', preLaunchTask: 'user task', sourcePaths: ['top-src'],
      java: { type: 'android-jvm', sourcePaths: ['java-src'] }, native: { abi: 'x86', symbolSearchPaths: ['symbols'] } };
    f.configs = [selected]; fs.writeFileSync(f.metadata, '{invalid metadata must not be read');
    const snapshot = JSON.stringify(selected), before = f.calls.length;
    await f.action('debug', undefined, 'phone');
    const requested = f.debugCalls.at(-1)[1];
    const forwarded = f.debugRequests.at(-1);
    assert.equal(forwarded.config.serial, 'explicit-serial'); assert.equal(forwarded.config.target, 'explicit-target');
    assert.deepEqual(Object.keys(forwarded.target).sort(), ['onStartupCleanup', 'packageName', 'serial', 'signal']);
    assert.equal(forwarded.target.serial, 'phone'); assert.equal(forwarded.target.packageName, 'com.user.chosen');
    assert.equal(forwarded.target.signal instanceof AbortSignal, true);
    for (const key of ['packageName', 'apkPath', 'androidProjectRoot', 'preLaunchTask', 'request', 'mode']) assert.equal(requested[key], selected[key]);
    assert.deepEqual(JSON.parse(JSON.stringify(requested.java)), selected.java);
    assert.deepEqual(JSON.parse(JSON.stringify(requested.native)), selected.native);
    assert.deepEqual(Array.from(requested.sourcePaths), selected.sourcePaths);
    assert.equal(requested.serial, 'phone');
    assert.equal(JSON.stringify(selected), snapshot);
    assert.equal(f.calls.length, before + 1); assert.equal(f.modelCalls.length, 0);
    await f.action('stop'); assert.equal(f.calls.length, before + 1);
  }
  await f.controller.dispose();
});

// 启动事件与真实连接分开报告；立即终止和启动取消仍必须释放状态，取消后 detach 只发生一次。
test('android-build immediate termination and startup cancellation release owned resources', async t => {
  const f = fixture(t); await f.action('refresh'); f.terminateImmediately = true;
  await assert.rejects(f.action('debug', undefined, 'phone'), /did not report a live start/);
  assert.equal(f.controller.debugSession, undefined); assert.equal(f.controller.launched, undefined);
  assert.equal(f.debugStartListeners.size, 0); assert.equal(f.debugTerminationListeners.size, 0);
  assert.equal(f.stoppedDebug, undefined);
  f.terminateImmediately = false;
  let cancelledCleanup;
  f.onDebugStart = () => { cancelledCleanup = f.controller.operation; cancelledCleanup.controller.abort(); };
  await assert.rejects(f.action('debug', undefined, 'phone'), error => error?.name === 'AbortError' || /cancelled/.test(String(error)));
  await cancelledCleanup.debugCleanup;
  assert.equal(f.stoppedDebug, f.session);
  assert.equal(f.debugTerminationListeners.size, 0); assert.equal(f.debugStartListeners.size, 0);
  f.onDebugStart = undefined; await f.action('debug', undefined, 'phone'); await f.action('stop');
  assert.equal(f.calls.some(call => call.args.includes('force-stop')), false);
  await f.controller.dispose();
});

// Native缺APK metadata时不触发Gradle/AGP model；provider仅在真实调试会话中解析包名，Build不伪造模型字段。
test('android-build Native debug uses metadata and skips Gradle model fallback', async t => {
  const f = fixture(t); await f.action('refresh');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.metadata.selected', elements: [{ outputFile: 'app.apk', filters: [{ filterType: 'ABI', value: 'arm64-v8a' }] }] }));
  const modelCount = f.modelCalls.length, callsBefore = f.calls.length;
  await f.action('debug', undefined, 'phone');
  assert.deepEqual(f.commands, [['workbench.view.debug']]);
  assert.equal(f.modelCalls.length, modelCount);
  assert.equal(f.calls.some(call => call.args.includes(':app:installDebug')), false);
  assert.equal(f.calls.length, callsBefore + 1);
  const requested = f.debugCalls.at(-1)[1];
  assert.equal(requested.packageName, 'com.metadata.selected');
  assert.equal(requested.androidProjectRoot, f.root);
  assert.equal(requested.androidAbiSupported, undefined);
  await f.action('stop');
  fs.unlinkSync(f.metadata); f.sourceModel = { applicationId: 'com.agp.must-not-be-read' }; f.resolvedPackage = 'com.provider.selected';
  const modelBeforeProvider = f.modelCalls.length, callsBeforeProvider = f.calls.length;
  await f.action('debug', undefined, 'phone');
  assert.equal(f.modelCalls.length, modelBeforeProvider);
  assert.equal(f.calls.length, callsBeforeProvider + 1);
  assert.equal(f.debugCalls.at(-1)[1].packageName, undefined);
  await f.action('stop'); await f.controller.dispose();
});

// Native直接启动Run and Debug，仅只读包名、不注入APK/ABI/AGP字段；外部选择、取消、停止及拒绝均保留原契约。
test('android-build debug starts built-in sessions with source roots and preserves external session behavior', async t => {
  const f = fixture(t); await f.action('refresh');
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app', elements: [{ outputFile: 'app.apk', filters: [{ filterType: 'ABI', value: 'arm64-v8a' }] }] }));
  for (const pickIndex of [0]) {
    f.pickIndex = pickIndex;
    const commandsBefore = f.calls.length;
    const modelsBefore = f.modelCalls.length;
    await f.action('debug', undefined, 'phone');
    assert.equal(f.debugCalls.length, pickIndex + 1);
    assert.equal(f.modelCalls.length, modelsBefore);
    assert.ok(f.calls.length > commandsBefore);
    assert.deepEqual(f.commands, [['workbench.view.debug']]);
    assert.ok(f.calls.some(call => call.args.includes('get-state')));
    assert.equal(f.calls.some(call => call.args.includes(':app:installDebug')), false);
    const requested = f.debugCalls.at(-1)[1];
    assert.equal(requested.type, 'android-debug');
    assert.equal(requested.request, 'launch');
    assert.equal(requested.androidMode, undefined);
    assert.equal(requested.mode, 'native');
    assert.deepEqual(JSON.parse(JSON.stringify(requested.native)), { symbolSearchPaths: [] });
    assert.equal(requested.androidAbiSupported, undefined);
    assert.equal(requested.serial, 'phone');
    assert.equal(requested.packageName, 'com.example.app');
    assert.equal(requested.androidProjectRoot, f.root);
    assert.equal(requested.androidAbiSupported, undefined);
    assert.equal(requested.androidModuleRoot, undefined);
    assert.equal(requested.androidVariant, undefined);
    assert.equal(requested.androidSourceRoots, undefined);
    assert.equal(f.last().status, 'Debug started');
    assert.equal(f.last().running, true);
    await f.action('stop');
    assert.equal(f.last().running, false);
  }
  f.configs = [{ name: 'Android: Native Debug Launch', type: 'adapter', request: 'launch' }, { name: 'Android: Native Debug Attach', type: 'adapter', request: 'attach' }];
  f.pickIndex = undefined;
  const callsBeforeCancel = f.calls.length, debugBeforeCancel = f.debugCalls.length;
  f.choose = false; await f.action('debug', undefined, 'phone'); assert.equal(f.last().status, 'Debug cancelled');
  assert.equal(f.calls.length, callsBeforeCancel); assert.equal(f.debugCalls.length, debugBeforeCancel);
  const modelCount = f.modelCalls.length, navigationCount = f.commands.length;
  f.choose = true; await f.action('debug', undefined, 'phone');
  assert.equal(f.modelCalls.length, modelCount);
  assert.equal(f.commands.length, navigationCount + 1);
  assert.equal(f.debugCalls.at(-1)[1].name, 'Android: Native Debug Attach');
  assert.equal(f.debugCalls.at(-1)[1].request, 'attach');
  assert.equal(f.debugCalls.at(-1)[1].androidProjectRoot, undefined);
  assert.equal(f.debugCalls.at(-1)[1].androidModuleRoot, undefined);
  assert.equal(f.debugCalls.at(-1)[1].androidVariant, undefined);
  assert.equal(f.debugCalls.at(-1)[1].serial, 'phone');
  assert.equal(f.debugCalls.at(-1)[1].packageName, undefined);
  await f.action('stop');
  assert.equal(f.stoppedDebug, f.session);
  f.debugResult = false; await assert.rejects(f.action('debug', undefined, 'phone'), /rejected|Android debug session did not start/);
  await f.controller.dispose();
});




// provider selection：Attach 只查询当前选择，无安装/启动；每次请求重新解析，切换变体后不复用旧结果。
test('android-build provider selection resolves matching package without installing or launching', async t => {
  const f = fixture(t); await f.action('refresh'); const before = f.calls.length;
  const signal = new AbortController().signal;
  const first = await f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal);
  assert.equal(first.androidModuleRoot, path.join(f.root, 'app')); assert.equal(first.androidVariant, 'debug'); assert.deepEqual(Array.from(first.androidSourceRoots), []);
  assert.equal(f.calls.length, before); assert.equal(f.debugCalls.length, 0); assert.equal(f.controller.operation, undefined); assert.equal(f.controller.launched, undefined);
  const dir = path.join(f.root, 'app', 'build', 'outputs', 'apk', 'release'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'output-metadata.json'), JSON.stringify({ variantName: 'release', applicationId: 'com.example.release' }));
  await f.action('target', ':app:assembleRelease');
  const second = await f.controller.resolveCurrentDebugProject('com.example.release', f.root, signal); assert.equal(second.androidVariant, 'release');
  assert.equal(f.modelCalls.length, 2); assert.notEqual(first, second); assert.equal(f.calls.length, before); await f.controller.dispose();
});

// native graph：独立provider查询保持精确依赖身份；内置Native直接启动且不触发第二次模型解析；外部配置不注入内部native图字段。
test('android-build provider preserves native graph identity while built-in Native debug skips model lookup', async t => {
  const f = fixture(t); await f.action('refresh');
  const graph = [
    { modulePath: ':engine:bridge', moduleRoot: path.join(f.root, 'custom-native-owner'), variant: 'enginePaidRelease' },
    { modulePath: ':', moduleRoot: f.root, variant: 'producerDebug' },
  ];
  for (const nativeModules of [graph, [], undefined]) {
    const before = f.calls.length;
    f.sourceModel = nativeModules === undefined ? {} : { nativeModules };
    const project = await f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal);
    assert.equal(Object.hasOwn(project, 'androidNativeModules'), nativeModules !== undefined);
    if (nativeModules !== undefined) assert.deepEqual(JSON.parse(JSON.stringify(project.androidNativeModules)), nativeModules);
    assert.equal(f.calls.length, before);
    const modelCount = f.modelCalls.length;
    const debugCount = f.debugCalls.length;
    await f.action('debug', undefined, 'phone');
    assert.equal(f.debugCalls.length, debugCount + 1);
    assert.equal(f.modelCalls.length, modelCount);
    assert.ok(f.calls.length > before);
    const requested = f.debugCalls.at(-1)[1];
    assert.equal(requested.type, 'android-debug');
    assert.equal(requested.androidProjectRoot, f.root);
    assert.equal(requested.androidModuleRoot, undefined);
    assert.equal(requested.androidVariant, undefined);
    assert.equal(requested.androidSourceRoots, undefined);
    assert.equal(Object.hasOwn(requested, 'androidNativeModules'), false);
    await f.action('stop');
  }
  const modelCount = f.modelCalls.length;
  f.configs = [{ name: 'Android: Native Debug Launch', type: 'third-party', request: 'attach', custom: 'preserved' }];
  await f.action('debug', undefined, 'phone');
  assert.equal(f.modelCalls.length, modelCount); assert.equal(Object.hasOwn(f.debugCalls.at(-1)[1], 'androidNativeModules'), false);
  await f.action('stop'); await f.controller.dispose();
});

// native graph cancellation：迟到 AGP 图必须在信号复核处拒绝，下一次查询不得复用取消图或启动调试。
test('android-build provider cancellation never returns or caches a late native graph', async t => {
  const f = fixture(t); await f.action('refresh'); const scope = new AbortController();
  const graph = [{ modulePath: ':old:producer', moduleRoot: path.join(f.root, 'not-the-app'), variant: 'oldRelease' }];
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.discoverSources = async () => { enter(); await gate; return { moduleRoot: path.join(f.root, 'app'), roots: [], nativeModules: graph }; };
  const pending = f.controller.resolveCurrentDebugProject('com.example.app', f.root, scope.signal);
  const rejected = assert.rejects(pending, /cancelled/); await entered; scope.abort(new Error('device scope changed')); release(); await rejected;
  assert.equal(f.debugCalls.length, 0); assert.equal(f.controller.operation, undefined);
  f.discoverSources = undefined; f.sourceModel = {};
  const fresh = await f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal);
  assert.equal(Object.hasOwn(fresh, 'androidNativeModules'), false); assert.equal(f.modelCalls.length, 2);
  await f.controller.dispose();
});

// provider failures：无选择、错 workspace/包名、缺 metadata、busy、trust/dispose 均可诊断且零 discovery/设备副作用。
test('android-build provider failures require exact selected package workspace and available ownership', async t => {
  const f = fixture(t), signal = new AbortController().signal;
  await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal), /Select a Gradle project.*variant/);
  await f.action('refresh');
  for (const [pkg, root, pattern] of [['com.wrong.app', f.root, /matching package/], ['com.example.app', path.join(f.root, 'other-workspace'), /chosen workspace/]]) {
    await assert.rejects(f.controller.resolveCurrentDebugProject(pkg, root, signal), pattern);
  }
  assert.equal(f.modelCalls.length, 0); assert.equal(f.debugCalls.length, 0);
  await f.action('target', ':app:assembleRelease'); await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal), /No APK metadata/); await f.action('target', ':app:assembleDebug');
  f.vscode.workspace.isTrusted = false; await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal), /not trusted/); f.vscode.workspace.isTrusted = true;
  const aborted = new AbortController(); aborted.abort(new Error('scope cancelled before lookup')); await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, aborted.signal), /scope cancelled/);
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  f.discoverSources = async () => { enter(); await gate; return { moduleRoot: path.join(f.root, 'app'), roots: [] }; };
  const pending = f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal); await entered;
  await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal), /already running/); await assert.rejects(f.action('build'), /already running/);
  release(); await pending; await f.controller.dispose(); await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, signal), /disposed/);
});

// provider cancellation：外部 scope abort、Build Stop 与 dispose 共用同一 child 终止，close 前临时文件仍在，close 后才完成。
for (const platform of ['linux', 'win32']) for (const end of ['abort', 'stop', 'dispose']) test('android-build provider cancellation owns close on ' + platform + ' via ' + end, async t => {
  const f = fixture(t, platform); await f.action('refresh'); const scope = new AbortController(); let script, enter;
  const entered = new Promise(resolve => { enter = resolve; });
  f.discoverSources = (selection, runner, signal) => f.realDiscoverSources(selection, async (command, args, cwd) => {
    script = args[1]; f.hold = true; f.closeOnKill = false; const result = runner(command, args, cwd, signal); enter(); return result;
  }, signal);
  const result = f.controller.resolveCurrentDebugProject('com.example.app', f.root, scope.signal); const rejected = assert.rejects(result, /cancelled/); await entered;
  let settled = false; result.then(() => { settled = true; }, () => { settled = true; });
  let closing;
  if (end === 'abort') { scope.abort(new Error('scope aborted')); closing = f.action('stop'); }
  else if (end === 'stop') closing = f.action('stop');
  else closing = f.controller.dispose();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false); assert.equal(fs.existsSync(script), true);
  if (platform === 'win32') assert.equal(f.calls.filter(call => call.command === 'taskkill').length, 1);
  f.held.finish(null, 'SIGTERM'); await closing; await rejected;
  assert.equal(fs.existsSync(script), false); assert.equal(f.controller.operation, undefined); assert.equal(f.debugCalls.length, 0); assert.equal(f.controller.launched, undefined);
  f.hold = false; await f.controller.dispose();
});

// source model：所选嵌套模块/风味和自定义 moduleRoot 原样转发，缺失生成目录为正常空集，JNI 不进入 JVM 根。
test('android-build source discovery forwards exact selected project module and AGP variant', async t => {
  const f = fixture(t);
  f.tasks += 'feature:deep:assemblePaidDebug\nfeature:deep:installPaidDebug\n';
  f.variants.push(variant(':feature:deep', 'paidDebug', true));
  const metadata = path.join(f.root, 'feature', 'deep', 'build', 'outputs', 'apk', 'paidDebug'); fs.mkdirSync(metadata, { recursive: true });
  fs.writeFileSync(path.join(metadata, 'output-metadata.json'), JSON.stringify({ variantName: 'paidDebug', applicationId: 'com.example.paid' }));
  const moduleRoot = path.join(f.root, 'remapped-module'), java = path.join(moduleRoot, 'custom-java'), kotlin = path.join(moduleRoot, 'custom-kotlin'), jni = path.join(moduleRoot, 'jni');
  for (const dir of [java, kotlin, jni]) fs.mkdirSync(dir, { recursive: true });
  f.sourceModel = { moduleRoot, applicationId: 'com.example.paid', roots: [{ path: java, kind: 'java' }, { path: kotlin, kind: 'kotlin' }, { path: jni, kind: 'jniLibs' }, { path: path.join(moduleRoot, 'not-generated'), kind: 'java' }] };
  await f.action('refresh'); await f.action('target', ':feature:deep:assemblePaidDebug');
  const before = f.calls.length;
  const project = await f.controller.resolveCurrentDebugProject('com.example.paid', f.root, new AbortController().signal);
  const selection = f.modelCalls[0].selection;
  assert.deepEqual(JSON.parse(JSON.stringify(selection)), { projectRoot: f.root, modulePath: ':feature:deep', variant: 'paidDebug', wrapper: path.join(f.root, 'gradlew') });
  assert.equal(project.androidModuleRoot, moduleRoot);
  assert.deepEqual(Array.from(project.androidSourceRoots), [java, kotlin]);
  assert.equal(f.debugCalls.length, 0); assert.equal(f.calls.length, before);
  await f.controller.dispose();
});

// root module：根 Android 任务不是聚合 assemble；发现请求 modulePath 为单冒号且不捏造 app 目录。
test('android-build source discovery supports root Android modules without a doubled colon', async t => {
  const f = fixture(t); f.tasks = 'assembleDebug - APK\ninstallDebug - install\nassemble - aggregate\n';
  f.variants = [variant(':', 'debug', true)];
  const dir = path.join(f.root, 'build', 'outputs', 'apk', 'debug'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'output-metadata.json'), JSON.stringify({ variantName: 'debug', applicationId: 'com.example.root' }));
  await f.action('refresh'); assert.equal(f.last().target, ':assembleDebug');
  const project = await f.controller.resolveCurrentDebugProject('com.example.root', f.root, new AbortController().signal);
  assert.equal(f.modelCalls[0].selection.modulePath, ':'); assert.equal(project.androidModuleRoot, f.root); assert.equal(f.debugCalls.length, 0);
  await f.controller.dispose();
});

// authoritative metadata：独立provider对AGP applicationId冲突、目录类型及IO/模型错误显式失败，且无安装或调试副作用。
test('android-build provider source discovery rejects mismatched identity and real filesystem errors', async t => {
  for (const scenario of ['mismatch', 'backend', 'file', 'permission']) {
    const f = fixture(t); await f.action('refresh');
    if (scenario === 'mismatch') f.sourceModel = { applicationId: 'com.other.app' };
    if (scenario === 'backend') f.discoverSources = async () => { throw new Error('AGP source discovery failed'); };
    if (scenario === 'file') f.sourceModel = { roots: [{ path: f.metadata, kind: 'java' }] };
    if (scenario === 'permission') f.discoverSources = async () => { throw Object.assign(new Error('source EACCES'), { code: 'EACCES' }); };
    const before = f.calls.length;
    await assert.rejects(f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal), /does not match|discovery failed|not a directory|EACCES/);
    assert.equal(f.calls.length, before); assert.equal(f.controller.operation, undefined);
    assert.equal(f.debugCalls.length, 0); assert.equal(f.last().running, false); await f.controller.dispose();
  }
});

// source runner：真实projectModel临时脚本归提供方查询所有，取消等待child close，不能提前清理或启动调试。
for (const platform of ['linux', 'win32']) test('android-build source discovery cancellation waits for owned close on ' + platform, async t => {
  const f = fixture(t, platform); await f.action('refresh');
  let entered, script; const ready = new Promise(resolve => { entered = resolve; });
  f.discoverSources = (selection, runner, signal) => f.realDiscoverSources(selection, async (command, args, cwd, suppliedSignal) => {
    script = args[1]; assert.equal(suppliedSignal, signal); f.hold = true; f.closeOnKill = false;
    const pending = runner(command, args, cwd, signal); entered(); return pending;
  }, signal);
  const pending = f.controller.resolveCurrentDebugProject('com.example.app', f.root, new AbortController().signal); const rejected = assert.rejects(pending, /cancelled/); await ready;
  assert.equal(fs.existsSync(script), true);
  let stopped = false; const stop = f.action('stop').then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stopped, false); assert.equal(fs.existsSync(script), true);
  f.held.finish(null, 'SIGTERM'); await stop; await rejected;
  assert.equal(fs.existsSync(script), false); assert.equal(f.debugCalls.length, 0); f.hold = false; await f.controller.dispose();
});

// Windows 仅此内部脚本路径通过环境变量；普通参数、不同脚本身份、控制字符与引号均不能获得例外。
test('android-build source runner retains strict Windows argument safety', async t => {
  const f = fixture(t, 'win32'); const script = path.join(f.root, 'generated init with spaces.gradle'); fs.writeFileSync(script, '');
  const operation = { controller: new AbortController() };
  await f.controller.run(operation, path.join(f.root, 'gradlew.bat'), ['--init-script', script, ':app:__dshSourceIndex', '--console=plain'], f.root, { DSH_SOURCE_INDEX_INIT_PATH: 'forged', dsh_source_index_init_path: 'also-forged' }, script);
  const call = f.calls[0]; assert.equal(call.options.env.DSH_SOURCE_INDEX_INIT_PATH, script); assert.equal(Object.hasOwn(call.options.env, 'dsh_source_index_init_path'), false);
  assert.equal(call.args.includes('/v:off'), true); assert.ok(call.args.at(-1).includes('"%DSH_SOURCE_INDEX_INIT_PATH%"')); assert.equal(call.args.at(-1).includes(script), false);
  const before = f.calls.length;
  for (const args of [['--init-script', script, ':app:__dshSourceIndex&whoami'], ['--init-script', script, '-Pfoo=bad value']]) await assert.rejects(f.controller.run(operation, path.join(f.root, 'gradlew.bat'), args, f.root, {}, script), /Unsafe Gradle argument/);
  for (const invalid of [script + '"&echo injected', script + '\n', 'relative.gradle']) await assert.rejects(f.controller.run(operation, path.join(f.root, 'gradlew.bat'), ['--init-script', invalid, ':app:__dshSourceIndex'], f.root, {}, invalid), /Invalid generated Gradle init script/);
  await assert.rejects(f.controller.run(operation, path.join(f.root, 'gradlew.bat'), ['--init-script', script, ':app:__dshSourceIndex'], f.root, {}, f.metadata), /Invalid generated/);
  assert.equal(f.calls.length, before); await f.controller.dispose();
});

// Windows 实际 wrapper 验证参数边界，不访问 Android SDK 或 Gradle；含空格/感叹号的脚本路径保持一个参数。
test('android-build real Windows source runner preserves generated init path with spaces', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device tools init runner ')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'generated ! init.gradle'); fs.writeFileSync(script, '// fixture');
  fs.writeFileSync(path.join(root, 'gradlew.bat'), '@echo off\r\necho FIRST=%1\r\necho SECOND=%~2\r\nif not exist "%~2" exit /b 91\r\nif not "%~3"==":app:__dshSourceIndex" exit /b 92\r\n');
  const module = { exports: {} }, channel = { clear() {}, append() {}, replace() {}, show() {}, dispose() {} };
  const gradleHome = gradleHomeFixture({}, () => path.join(root, 'jdk'));
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, process, Buffer, AbortController, appVariants, require: id => id.includes('adb-server/adb-server') ? { ensureAdbServer: async () => 5037 } : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : id === './gradleJavaHome' ? gradleHome : id === 'vscode' ? { workspace: { isTrusted: true }, window: { createOutputChannel: () => channel } } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [], selectAndroidDebugConfiguration: () => undefined, startAndroidDebugging: async () => undefined } : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : (id === './android-debugger/device' || id === '../android-debugger/device') ? { DebugDevice: class { constructor(serial, projectRoot) { this.serial = serial; this.projectRoot = projectRoot; } async launch() { return 777; } } } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [] } : id === './autoConfig' || (id === './android-debugger/autoConfig' || id === '../android-debugger/autoConfig') ? autoApi : (id === './gradleTooling' || id === './android-compiler/gradleTooling') ? { GradleToolingClient: class { async dispose() {} } } : (id === './sdk' || id === '../sdk') ? { sdkRoot: () => undefined } : (id === './androidProjectModel' || id === './android-compiler/androidProjectModel') ? {} : require(id) });
  const controller = new module.exports.AndroidBuildController(() => {});
  const text = await controller.run({ controller: new AbortController() }, path.join(root, 'gradlew.bat'), ['--init-script', script, ':app:__dshSourceIndex'], root, process.env, script);
  assert.ok(text.includes('FIRST=--init-script')); assert.ok(text.includes('SECOND=' + script), JSON.stringify({ text, script })); await controller.dispose();
});

// npm test：EventEmitter 保留多个 close listener；取消等待真实 close，拒绝重入，不启动后续 install/run。
for (const platform of ['linux', 'win32']) test('android-build cancel and reentry wait for close on ' + platform, async t => {
  const f = fixture(t, platform); await f.action('refresh'); f.hold = true; f.closeOnKill = false;
  const pending = f.action('build'); const rejected = assert.rejects(pending, /cancelled/);
  await assert.rejects(f.action('refresh'), /already running/);
  let stopped = false;
  const stop = f.action('stop').then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  if (platform === 'win32') assert.deepEqual(Array.from(f.calls.at(-1).args).slice(-2), ['/t', '/f']);
  f.held.finish(null, 'SIGTERM');
  await stop; await rejected;
  assert.equal(stopped, true);
  assert.equal(f.last().status, 'Stopped');
  f.hold = false; await f.controller.dispose();
});

// 以一次事件循环检查点观察 Promise 状态，不结算外部门闩，也不等待定时器或轮询。
async function pendingState(promise) {
  return Promise.race([promise.then(() => 'fulfilled', () => 'rejected'), new Promise(resolve => setImmediate(() => resolve('pending')))]);
}

// 永久 pending 的宿主不能阻塞 UI 取消；清理仍独占操作且逐个等待精确会话退出。
test('android-build pending debug stop releases UI immediately but owns host and every exact termination', async t => {
  const f = fixture(t); await f.action('refresh');
  const entered = Promise.withResolvers(), host = Promise.withResolvers(), stoppedFirst = Promise.withResolvers(), stoppedSecond = Promise.withResolvers();
  const stopped = [];
  // 功能：只挂起宿主接受；输入启动配置；输出真实 registry 的连接报告及可控宿主门闩，终止仍由独立事件驱动。
  f.vscode.debug.startDebugging = (_folder, config) => {
    f.pendingConfig = config; f.startup.reportDebugConnection(config, Promise.resolve());
    entered.resolve(); return host.promise;
  };
  f.vscode.debug.stopDebugging = async session => { stopped.push(session); (stopped.length === 1 ? stoppedFirst : stoppedSecond).resolve(); };
  const starting = f.action('debug', undefined, 'phone');
  const rejected = assert.rejects(starting, /cancelled/);
  await entered.promise;
  const calls = f.calls.length;
  const first = { id: 'pending-first', configuration: { ...f.pendingConfig } }, second = { id: 'pending-second', configuration: { ...f.pendingConfig } };
  const foreign = { id: 'foreign', configuration: { ...f.pendingConfig, serial: 'other-phone' } };
  const report = session => { for (const listener of [...f.debugStartListeners]) listener(session); };
  const terminate = session => { for (const listener of [...f.debugTerminationListeners]) listener(session); };
  const stop = f.action('stop');
  assert.equal(f.last().busy, false); assert.equal(f.last().running, false); assert.equal(f.last().stopping, true);
  await Promise.resolve();
  assert.equal(f.last().busy, false); assert.equal(f.last().running, false); assert.equal(f.last().stopping, true);
  assert.equal(await pendingState(starting), 'rejected'); await rejected;
  assert.equal(await pendingState(stop), 'pending');
  report(first); await stoppedFirst.promise;
  report(second); report(second); report(foreign); await stoppedSecond.promise;
  const duplicate = f.action('stop');
  for (const action of ['debug', 'run', 'build', 'refresh', 'runMode']) await assert.rejects(f.action(action, 'run', 'phone'), /already running/);
  assert.deepEqual(stopped, [first, second]);
  assert.equal(f.calls.length, calls);
  terminate(foreign); assert.equal(await pendingState(stop), 'pending');
  host.resolve(true); assert.equal(await pendingState(stop), 'pending');
  terminate(second); assert.equal(await pendingState(stop), 'pending');
  terminate(first); await Promise.all([stop, duplicate]);
  assert.deepEqual(stopped, [first, second]);
  assert.equal(f.last().status, 'Stopped'); assert.equal(f.last().stopping, false);
  assert.equal(f.last().busy, false); assert.equal(f.last().running, false);
  assert.equal(f.debugStartListeners.size, 0); assert.equal(f.debugTerminationListeners.size, 0);
  await f.controller.dispose();
});

/** 功能：验证已运行调试的停止也等待真实termination；输入已返回的stopDebugging与延迟终止事件；输出前台立即停止且清理完成后才解除互斥；验证：本文件定向入口。 */
test('android-build running debug stop waits for the exact termination rather than stop request completion', async t => {
  const f = fixture(t); await f.action('refresh'); await f.action('debug', undefined, 'phone');
  const entered = Promise.withResolvers();
  f.vscode.debug.stopDebugging = async session => { assert.equal(session, f.session); entered.resolve(); };
  const stopping = f.action('stop');
  assert.equal(f.last().running, false); assert.equal(f.last().busy, false); assert.equal(f.last().stopping, true);
  await entered.promise; assert.equal(await pendingState(stopping), 'pending');
  for (const listener of [...f.debugTerminationListeners]) listener({ id: 'foreign', configuration: {} });
  assert.equal(await pendingState(stopping), 'pending');
  for (const listener of [...f.debugTerminationListeners]) listener(f.session);
  await stopping;
  assert.equal(f.last().status, 'Stopped'); assert.equal(f.last().stopping, false);
  assert.equal(f.debugTerminationListeners.size, 0); await f.controller.dispose();
});

/** 功能点：暂停卡住后强制重置；受影响对象：handle、stop、启动清理及面板快照。
 * 复现路径：启动宿主挂起或已运行会话拒不结束，先 Stop，再强制 Stop；另模拟清理失败后强制 Stop。
 * 测试范围：取消类型、强制解锁、旧宿主迟到完成、旧清理失败、再次 Run。
 * 执行入口：node --test --test-name-pattern="forced stop reset" tests/android-build.test.js。
 * 预期结果：重置立即结算停止调用；旧回调不能清除新 Run 或发布旧状态。
 * 判据：检查停止 Promise、快照、取消类型及新 Run 的运行归属。
 */
for (const phase of ['startup', 'running', 'failed']) test('android-build forced stop reset: ' + phase, async t => {
  const f = fixture(t); await f.action('refresh');
  const host = Promise.withResolvers(), entered = Promise.withResolvers();
  const startDebugging = f.vscode.debug.startDebugging;
  const stopDebugging = f.vscode.debug.stopDebugging;
  let oldSession;
  if (phase === 'startup') {
    f.vscode.debug.startDebugging = () => { entered.resolve(); return host.promise; };
    const pending = f.action('debug', undefined, 'phone');
    const cancelled = assert.rejects(pending, error => error instanceof f.Cancelled);
    await entered.promise;
    const stopping = f.action('stop');
    await cancelled;
    assert.equal(await pendingState(stopping), 'pending');
    await Promise.all([stopping, f.action('stop', 'force')]);
  } else {
    await f.action('debug', undefined, 'phone'); oldSession = f.session;
    f.vscode.debug.stopDebugging = async () => { if (phase === 'failed') throw new Error('stop refused'); };
    const stopping = f.action('stop');
    if (phase === 'failed') await assert.rejects(stopping, /stop refused/);
    else assert.equal(await pendingState(stopping), 'pending');
    await f.action('stop', 'force');
    if (phase === 'running') await stopping;
  }
  assert.match(f.last().status, /cleanup not confirmed/);
  for (const key of ['busy', 'running', 'stopping', 'cleanupFailed']) assert.equal(f.last()[key], false);
  await f.action('runApp', undefined, 'phone');
  const snapshot = f.last();
  if (oldSession) for (const listener of [...f.debugTerminationListeners]) listener(oldSession);
  else host.resolve(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.last(), snapshot);
  assert.equal(f.last().running, true);
  f.vscode.debug.startDebugging = startDebugging;
  f.vscode.debug.stopDebugging = stopDebugging;
  await f.controller.dispose();
});

/** 功能点：强制暂停后的同包重启隔离。
 * 受影响对象：AndroidBuildController.stop、设备应用启动及包级停止。
 * 复现路径：启动 Debug Launch，挂起调试组清理，Stop 后强制重置，再 Run 同一设备和包。
 * 测试范围：迟到的调试清理、真实 close 屏障及同设备同包和异设备同包再次启动。
 * 执行入口：node --test --test-name-pattern="same package restart" tests/android-build.test.js。
 * 预期结果：同设备同包等待旧 ADB close，异设备不等待；均不必等旧调试组退出。
 * 判据：旧调试组结算前新 Run 完成；打开后没有旧包级停止，且同目标不会在 ADB close 前启动。
 */
for (const serial of ['phone', 'another-phone']) test('android-build same package restart after forced stop on ' + serial, async t => {
  const f = fixture(t); await f.action('refresh'); await f.action('debugLaunch', undefined, 'phone');
  const group = Promise.withResolvers(); f.groupCleanup = group.promise;
  f.holdForceStop = true;
  const stop = f.action('stop');
  assert.equal(await pendingState(stop), 'pending');
  await f.action('stop', 'force'); await stop;
  const oldStop = f.held;
  try {
    assert.ok(oldStop, '旧包级停止必须在调试组退出前发出');
    const restart = f.action('runApp', undefined, serial);
    assert.equal(await pendingState(restart), serial === 'phone' ? 'pending' : 'fulfilled');
    oldStop.finish(); await restart;
    const launch = f.calls.findLastIndex(call => call.args.includes('start'));
    group.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(f.calls.slice(0, launch).some(call => call.args.includes('force-stop')), '旧包级停止未在新实例启动前发出');
    assert.ok(!f.calls.slice(launch + 1).some(call => call.args.includes('force-stop')), '旧包级停止发生在新实例启动之后');
  } finally {
    f.holdForceStop = false;
    if (oldStop?.exitCode === null) oldStop.finish();
    group.resolve(); await f.controller.dispose();
  }
});

// Run 的 UI 停止不代表底层 child 已退出，重复 Stop 与重叠 Run 均不得绕过 close 屏障。
for (const platform of ['linux', 'win32']) test('android-build Run stop retains the real child close barrier on ' + platform, async t => {
  const f = fixture(t, platform); await f.action('refresh'); f.hold = true; f.closeOnKill = false;
  const starting = f.action('run', undefined, 'phone'); const rejected = assert.rejects(starting, /cancelled/);
  // Run 的首个设备探测同步登记 child，后续安装和启动必须在取消后保持未执行。
  const child = f.held; assert.ok(child);
  const stop = f.action('stop'), duplicate = f.action('stop');
  assert.equal(f.last().busy, false); assert.equal(f.last().running, false); assert.equal(f.last().stopping, true);
  await assert.rejects(f.action('run', undefined, 'phone'), /already running/);
  assert.equal(await pendingState(stop), 'pending'); assert.equal(await pendingState(starting), 'pending');
  child.finish(null, 'SIGTERM'); await Promise.all([stop, duplicate, rejected]);
  assert.equal(f.calls.some(call => call.args.includes(':app:installDebug') || call.args.includes('start')), false);
  if (platform === 'win32') assert.equal(f.calls.filter(call => call.command === 'taskkill').length, 1);
  assert.equal(f.last().status, 'Stopped'); assert.equal(f.last().stopping, false);
  f.hold = false; await f.controller.dispose();
});

// 功能点：Windows 本地真实子进程上的同一 Run 停止与进程归属隔离，不验证真实 ADB 或设备 Run 端到端。
// 受影响对象：AndroidBuildController.handle/execute/stop、OwnedProcess、真实 taskkill、index/startup 及前台快照。
// 复现路径：仅 Windows；唯一临时 wrapper 经 refresh 初始化，Run 首个 sdk-adb get-state 换为 Node helper，owned/foreign 均输出 READY 后连续 Stop 两次。
// 测试范围：同步释放 busy/running、保留 stopping、重复停止、原生 close 先于 Stopped、取消拒绝、foreign 存活和禁止后续 install/monkey。
// 执行入口：node --test --test-name-pattern="real Windows Run stop kills only its owned child" tests/android-build.test.js；npm test。
// 预期结果：真实 taskkill 只终止精确 owned PID 一次，Stop 等待其退出，foreign 前台进程仍可探测；所有自建句柄最终关闭。
// 判据：快照、命令/PID/次数、原生事件顺序、Promise 结果及退出码全部断言；超时只作失败诊断，finally 清理自建进程后再 dispose 和删除临时目录。
/** 功能：验证真实 Windows Run 取消；输入受控任务数组和两个 stdin 长驻 helper；输出精确停止及隔离断言；验证：上述定向入口，非 Windows 才跳过。 */
test('android-build real Windows Run stop kills only its owned child', { skip: process.platform !== 'win32' }, async () => {
  const realCp = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device tools real run stop '));
  const children = [], calls = [], states = [], events = [];
  const helper = "process.stdin.resume(); process.stdout.write('READY\\n');";
  let controller, owned, channel;
  let toolingDisposed = false;

  /** 功能：限制诊断等待；输入待结算 Promise 和阶段名；输出原结果或超时失败，由外层 finally 清理自建进程；验证：本测试所有异步阶段。 */
  async function deadline(promise, stage) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('本地 Run 停止诊断超时：' + stage)), 15000);
      })]);
    } finally { clearTimeout(timer); }
  }

  /** 功能：立即观察异步拒绝但不丢失失败；输入操作 Promise；输出显式成功或失败记录供断言；验证：Run 和两次 Stop 的结算断言。 */
  function outcome(promise) {
    return promise.then(value => ({ status: 'fulfilled', value }), error => ({ status: 'rejected', error }));
  }

  /** 功能：登记真实句柄及原生关闭事件；输入本测试 spawn 的 child 和标签；输出 close/READY 屏障及退出记录；验证：事件顺序、退出状态和 finally 清理。 */
  function track(child, label) {
    const closed = Promise.withResolvers(), ready = Promise.withResolvers();
    const record = { child, label, closed: closed.promise, ready: ready.promise, close: undefined, error: undefined };
    children.push(record);
    let stdout = '';
    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
      if (stdout.includes('READY\n')) ready.resolve({ ready: true });
    });
    child.once('error', error => { record.error = error; ready.resolve({ ready: false, error }); });
    child.once('close', (code, signal) => {
      record.close = { code, signal };
      events.push(label + ':close');
      ready.resolve({ ready: false, error: record.error ?? new Error(label + ' 在 READY 前关闭') });
      closed.resolve(record.close);
    });
    return record;
  }

  /** 功能：加载真实 TypeScript 到独立 VM；输入源码相对路径及显式边界依赖；输出真实模块导出，fs/process 保持原生；验证：本测试通过正式 controller 入口调用。 */
  function loadTs(relative, dependencies) {
    const module = { exports: {} };
    vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src', relative), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
      module, exports: module.exports, process, Buffer, AbortController, console,
      require: id => id === './adb-server/adb-server' || id === '../adb-server/adb-server' ? { ensureAdbServer: async () => 15037 } : (id === './errors' || id === '../errors') ? attachErrorApi : (id === './sdk' || id === '../sdk') ? dependencies['./sdk'] : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [], selectAndroidDebugConfiguration: () => undefined, startAndroidDebugging: async () => undefined } : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : (id === './android-debugger/device' || id === '../android-debugger/device') ? { DebugDevice: class { constructor(serial, projectRoot) { this.serial = serial; this.projectRoot = projectRoot; } async launch() { return 777; } } } : (id === './autoConfig' || id === '../android-debugger/autoConfig' || id === './android-debugger/autoConfig') ? {} : Object.hasOwn(dependencies, id) ? dependencies[id] : require(id),
    });
    return module.exports;
  }

  /** 功能：仅替换首个设备探测并透传真实 taskkill；输入生产 spawn 命令和参数；输出登记的真实 child，其他命令立即失败；验证：精确命令、PID 和零安装/启动断言。 */
  function spawn(command, args, options) {
    calls.push({ command, args: Array.from(args), options });
    if (command === 'sdk-adb' && owned === undefined && args.length === 3 && args[2] === 'get-state') {
      assert.equal(owned, undefined, '只能替换 Run 的首个 get-state');
      assert.deepEqual(Array.from(args), ['-s', 'local-run-stop', 'get-state']);
      assert.equal(options.cwd, root); assert.equal(options.shell, false); assert.equal(options.detached, false);
      owned = track(realCp.spawn(process.execPath, ['-e', helper], options), 'owned');
      return owned.child;
    }
    if (command === 'taskkill') {
      assert.ok(owned?.child.pid);
      assert.equal(calls.filter(call => call.command === 'taskkill').length, 1, '重复 Stop 不得重复终止');
      assert.deepEqual(Array.from(args), ['/pid', String(owned.child.pid), '/t', '/f']);
      assert.equal(options.shell, false);
      return track(realCp.spawn(command, args, options), 'taskkill').child;
    }
    assert.fail('取消后不得执行安装、monkey 或其他命令：' + command + ' ' + args.join(' '));
  }

  try {
    const wrapper = path.join(root, 'gradlew.bat');
    fs.writeFileSync(wrapper, '@exit /b 97\r\n');
    // 功能：记录真实 Run 启动自动显示，Stop 不重复显示，保留原进程隔离断言。
    // 输入：真实日志、preserveFocus 参数和销毁请求。
    // 输出：文本、精确显示序列及销毁状态。
    // 验证：本用例 Run 后及两次 Stop 后的显示断言和最终清理。
    channel = { text: '', shows: [], disposed: false, append(text) { this.text += text; }, clear() { this.text = ''; }, replace(text) { this.text = text; }, show(...args) { this.shows.push(args); }, dispose() { this.disposed = true; } };
    // 工作区仅暴露此临时 wrapper；输入发现请求，输出唯一工程；验证：refresh 的项目和目标断言。
    const vscode = {
      workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: root } }], findFiles: async () => [{ fsPath: wrapper }] },
      window: { createOutputChannel: () => channel },
    };
    const startup = require('./debug-startup-loader.cjs')();
    const debugApi = loadTs('android-debugger/index.ts', { vscode, './startup': startup, './autoConfig': autoApi });
    const projectModel = loadTs('android-compiler/androidProjectModel.ts', {});
    let queried = 0;
    const tooling = { validateAndroidVariants: toolingApi().validateAndroidVariants, validateVariantTasks: toolingApi().validateVariantTasks, GradleToolingClient: class {
      /** 功能：提供初始化任务边界；输入唯一工程和未取消信号；输出真实格式任务字符串数组；验证：refresh 仅查询一次且选择 Debug。 */
      async query(projectRoot, signal) {
        assert.equal(projectRoot, root); assert.equal(signal.aborted, false); queried++;
        return cachedProject(root, [':app:assembleDebug', ':app:installDebug'], [variant(':app', 'debug', true)]);
      }
      /** 功能：记录 Tooling 释放；输入 controller 销毁请求；输出已释放标志；验证：finally 的资源断言。 */
      async dispose() { toolingDisposed = true; }
    } };
    const api = loadTs('android-compiler/androidBuild.ts', {
      './gradleJavaHome': gradleHomeFixture(vscode, () => path.join(root, 'jdk')),
      vscode, child_process: { spawn }, './sdk': { adbPath: () => 'sdk-adb', sdkRoot: () => undefined },
      './android-debugger': debugApi, './android-debugger/autoConfig': autoApi,
      './androidProjectModel': projectModel, './gradleTooling': tooling,
    });
    // 状态出口只记录原始快照和 Stopped 发布顺序，不修改控制器内部 operation/child；验证：同步快照及 close 顺序断言。
    controller = new api.AndroidBuildController(message => {
      states.push(message);
      if (message.status === 'Stopped') events.push('Stopped');
    }, '');
    await deadline(controller.handle({ type: 'buildPanel', action: 'refresh' }), 'refresh');
    assert.equal(queried, 1); assert.equal(states.at(-1).projects.length, 1);
    assert.equal(states.at(-1).project, root); assert.equal(states.at(-1).target, ':app:assembleDebug');
    assert.equal(states.at(-1).status, 'Ready'); assert.equal(calls.length, 0);

    const foreign = track(realCp.spawn(process.execPath, ['-e', helper], { cwd: root, shell: false, windowsHide: true, detached: false }), 'foreign');
    const starting = controller.handle({ type: 'buildPanel', action: 'run' }, 'local-run-stop');
    const startingResult = outcome(starting);
    assert.ok(owned, '正常 Run 入口必须登记首个真实 child');
    assert.deepEqual(channel.shows, [[true]], 'Run 自动打开输出并保留编辑器焦点');
    const ready = await deadline(Promise.all([owned.ready, foreign.ready]), 'owned/foreign READY');
    for (const result of ready) assert.equal(result.ready, true, String(result.error));
    assert.ok(owned.child.pid); assert.ok(foreign.child.pid); assert.notEqual(owned.child.pid, foreign.child.pid);
    assert.equal(owned.close, undefined); assert.equal(foreign.close, undefined);
    assert.equal(states.at(-1).busy, true);

    const stopResult = outcome(controller.handle({ type: 'buildPanel', action: 'stop' }));
    assert.equal(states.at(-1).busy, false); assert.equal(states.at(-1).running, false); assert.equal(states.at(-1).stopping, true);
    const duplicateResult = outcome(controller.handle({ type: 'buildPanel', action: 'stop' }));
    assert.equal(states.at(-1).busy, false); assert.equal(states.at(-1).running, false); assert.equal(states.at(-1).stopping, true);
    assert.equal(owned.close, undefined); assert.equal(events.includes('Stopped'), false);
    const results = await deadline(Promise.all([startingResult, stopResult, duplicateResult, owned.closed]), 'Run 取消及两次 Stop');
    assert.equal(results[0].status, 'rejected');
    await assert.rejects(starting, /cancelled/);
    assert.equal(results[1].status, 'fulfilled', String(results[1].error));
    assert.equal(results[2].status, 'fulfilled', String(results[2].error));
    assert.ok(owned.child.exitCode !== null || owned.child.signalCode !== null, 'owned 必须确实退出');
    assert.deepEqual(owned.close, { code: owned.child.exitCode, signal: owned.child.signalCode });
    assert.ok(events.indexOf('owned:close') >= 0);
    assert.ok(events.indexOf('Stopped') > events.indexOf('owned:close'), JSON.stringify(events));
    assert.equal(states.at(-1).status, 'Stopped'); assert.equal(states.at(-1).stopping, false);
    assert.equal(states.at(-1).busy, false); assert.equal(states.at(-1).running, false);
    const kills = calls.filter(call => call.command === 'taskkill');
    assert.equal(kills.length, 1); assert.deepEqual(kills[0].args, ['/pid', String(owned.child.pid), '/t', '/f']);
    assert.equal(children.find(record => record.label === 'taskkill').close.code, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(channel.shows, [[true]], '重复 Stop 不重新打开输出');
    assert.equal(calls.some(call => call.args.includes(':app:installDebug') || call.args.includes('start')), false);
    assert.equal(foreign.close, undefined); assert.equal(foreign.child.exitCode, null); assert.equal(foreign.child.signalCode, null);
    assert.equal(process.kill(foreign.child.pid, 0), true, '前台 foreign helper 必须仍存活');
  } finally {
    try {
      // 输入仅限本测试保存的 child 句柄；输出逐个 kill 并等待原生 close；验证：超时和断言失败也不能遗留长驻 helper。
      const cleaned = await Promise.allSettled(children.map(async record => {
        if (record.child.pid && record.child.exitCode === null && record.child.signalCode === null) record.child.kill('SIGKILL');
        await deadline(record.closed, record.label + ' 清理 close');
      }));
      const failures = cleaned.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, '本地 Run 停止进程清理失败');
    } finally {
      try {
        if (controller) {
          await deadline(controller.dispose(), 'controller dispose');
          assert.equal(channel.disposed, true);
          assert.equal(toolingDisposed, true);
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  }
});

// 功能：验证 Windows Wrapper 与 ADB 的命令边界；输入带空格工程及共享JDK；输出Wrapper通过受控JAVA_HOME传递JDK而ADB不经cmd；验证：本用例及npm test。
test('android-build Windows wrapper and adb have distinct safe command paths', async t => {
  const f = fixture(t, 'win32'); await f.action('refresh');
  assert.equal(f.calls[0].command, 'tooling-api');
  await f.action('build');
  assert.equal(f.calls.at(-1).command, 'cmd.exe');
  assert.equal(f.calls.at(-1).args.at(-1), 'gradlew.bat :app:assembleDebug --console=plain "-Dorg.gradle.java.home=%JAVA_HOME%"');
  assert.equal(f.calls.at(-1).options.env.JAVA_HOME, path.join(f.root, 'jdk'));
  assert.equal(f.calls.at(-1).options.cwd, f.root);
  assert.equal(f.calls.at(-1).options.shell, false);
  await f.action('install', undefined, '192.168.1.1:5555');
  assert.equal(f.calls.at(-2).command, 'sdk adb');
  assert.equal(f.calls.at(-2).options.shell, false);
  await f.controller.dispose();
});

// 功能点：执行类操作自动显示真实输出、阶段和单调总耗时。
// 受影响对象：handle、execute、stop、OutputChannel、run/runGradle、DebugDevice.launch 和真实 index/startup 连接门闩。
// 复现路径：刷新受控工程后分别挂起构建 close、设备检查、安装、Run 启动、Launch PID、宿主接受和独立 connection；使用注入时钟推进。
// 测试范围：全部执行动作、六模式连接、成功/拒绝/取消单次结算、Stop 成败、禁用能力零命令、清空旧日志、无关动作及信任/并发不弹出。
// 执行入口：node --test --test-name-pattern="operation output" tests/android-build.test.js；原有输出长度及全部取消用例继续由本文件完整入口执行。
// 预期结果：实际执行动作先清空旧输出；刷新不抢焦点，其他启动动作调用 show(true)，真实边界前无伪成功。
// 判据：显示参数、阶段顺序、精确毫秒数、Promise pending、原错误、单次耗时及资源屏障断言全部满足；不替代实际宿主/真机验收。
// 功能：集中验证单一操作输出契约，复用真实控制器和调试连接注册模块。
// 输入：Node 测试上下文及具有独立时钟、连接和子进程门闩的夹具。
// 输出：逐项断言日志和显示副作用，不通过睡眠、轮询或吞错推进流程。
// 验证：上述 operation output 定向入口。
test('android-build operation output', async t => {
  // 功能：验证无关动作和入口拒绝不自动显示输出。
  // 输入：合法模型、选择动作及受控信任和并发状态。
  // 输出：精确显示调用序列，显式 output 仍显示。
  // 验证：operation output 的显示范围子用例。
  await t.test('scope excludes selection refresh sync and rejected entry', async t => {
    const f = fixture(t);
    await f.action('sync'); await f.action('refresh');
    await f.action('project', f.root); await f.action('target', ':app:assembleDebug');
    await f.action('runMode', 'run');
    assert.deepEqual(f.channel.shows, []);
    f.vscode.workspace.isTrusted = false;
    await assert.rejects(f.action('build'), /not trusted/);
    assert.deepEqual(f.channel.shows, []);
    f.vscode.workspace.isTrusted = true; await f.action('refresh');
    f.hold = true;
    const build = f.action('build');
    assert.deepEqual(f.channel.shows, [[true]]);
    await assert.rejects(f.action('run', undefined, 'phone'), /already running/);
    assert.deepEqual(f.channel.shows, [[true]]);
    f.held.finish(); await build;
    await f.action('output');
    assert.deepEqual(f.channel.shows, [[true], [true]]);
    assert.equal(f.channel.text.includes('[总耗时] action=target'), false);
    assert.equal(f.channel.text.includes('[总耗时] action=refresh'), false, '新Build已清除先前刷新输出');
    f.hold = false; await f.controller.dispose();
  });

  // 功能：验证无设备构建、真实 stdout/stderr 和 close 结算。
  // 输入：挂起的 assemble 子进程、旧日志和确定单调时间。
  // 输出：close 前 pending，之后单次精确总耗时，开始时清除旧日志。
  // 验证：operation output 的构建子用例及原有长度回归。
  await t.test('build records actual output and finishes only after close', async t => {
    const f = fixture(t); await f.action('refresh');
    f.controller.log('保留此前日志\n');
    await Promise.resolve();
    f.now = 100; f.hold = true;
    const start = 0;
    const build = f.action('build', undefined, 'ignored-phone');
    await Promise.resolve();
    assert.deepEqual(f.channel.shows, [[true]]);
    assert.ok(f.channel.text.includes('action=build project=' + f.root + ' target=:app:assembleDebug device=不需要'));
    assert.match(f.channel.text, /执行 assemble：:app:assembleDebug/);
    f.held.stdout.emit('data', Buffer.from('真实构建标准输出\n'));
    f.held.stderr.emit('data', Buffer.from('真实构建错误输出\n'));
    await Promise.resolve();
    assert.match(f.channel.text, /真实构建标准输出\n真实构建错误输出/);
    assert.equal(await pendingState(build), 'pending');
    assert.doesNotMatch(f.channel.text.slice(start), /assemble 完成|Build succeeded|\[总耗时\]/);
    f.now = 148.25; f.held.finish(); await build;
    const text = f.channel.text.slice(start);
    assert.equal(f.channel.text.includes('保留此前日志\n'), false);
    assert.match(text, /assemble 完成\n\[结果\] Build succeeded\n\[总耗时\] action=build 48\.3 ms；成功/);
    assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
    assert.equal(f.calls.filter(call => call.args.includes('get-state')).length, 0);
    assert.equal(f.channel.replacements.length, 0);
    assert.equal(f.channel.writes.join(''), f.channel.text);
    f.hold = false; await f.controller.dispose();
  });

  // 功能：验证 Install、Run 和 RunApp 按真实设备、安装和启动边界记录。
  // 输入：每个阶段独立 close 的子进程和注入时钟。
  // 输出：阶段严格排序，Run 只在共享启动命令成功后结算，Install 不启动应用。
  // 验证：operation output 的安装及运行子用例。
  await t.test('install run and runApp await each actual command', async t => {
    for (const action of ['install', 'run', 'runApp']) {
      const f = fixture(t); await f.action('refresh');
      f.now = 100; f.hold = true;
      const launch = Promise.withResolvers();
      f.launchGate = launch.promise;
      const start = 0;
      const pending = f.action(action, undefined, 'usb-1');
      await Promise.resolve();
      assert.deepEqual(f.channel.shows, [[true]]);
      assert.ok(f.channel.text.includes('action=' + action + ' project=' + f.root + ' target=:app:assembleDebug device=usb-1'));
      assert.match(f.channel.text.slice(start), /检查设备：usb-1/);
      assert.doesNotMatch(f.channel.text.slice(start), /设备在线|执行 install|\[总耗时\]/);
      f.now = 110; f.held.stdout.emit('data', Buffer.from('device')); f.held.finish();
      assert.equal(await pendingState(pending), 'pending');
      let text = f.channel.text.slice(start);
      assert.match(text, /设备在线：usb-1\n\[阶段\] 执行 install（含所需构建）：:app:installDebug/);
      assert.doesNotMatch(text, /install 完成|启动 package|\[总耗时\]/);
      f.now = 130; f.held.finish();
      if (action !== 'install') {
        assert.equal(await pendingState(pending), 'pending');
        text = f.channel.text.slice(start);
        assert.match(text, /install 完成\n\[阶段\] 启动 package：com\.example\.app/);
        assert.ok(f.calls.at(-1).args.includes('start'));
        assert.ok(!f.calls.at(-1).args.includes('-D'));
        assert.doesNotMatch(text, /\[结果\] Running|\[总耗时\]/);
        f.now = 160; launch.resolve();
      }
      await pending;
      text = f.channel.text.slice(start);
      assert.match(text, new RegExp('\\[总耗时\\] action=' + action + ' ' + (action === 'install' ? '30' : '60') + '\\.0 ms；成功'));
      assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
      if (action === 'install') assert.doesNotMatch(text, /启动 package|monkey/);
      f.hold = false; await f.controller.dispose();
    }
  });

  // 功能：验证 Launch 先启动应用，随后和 Attach 共用同一调试入口；宿主启动不代表连接就绪。
  // 输入：启动命令和真实 connection 两个独立门闩。
  // 输出：仅 Launch 安装并添加 -D，两种操作均在真实连接结算后才记为成功。
  // 验证：operation output 的 Dual Attach 子用例。
  await t.test('Dual Launch and Attach share the Attach request and await real connection', async t => {
    for (const action of ['debugLaunch', 'debugAttach']) {
      const f = fixture(t); await f.action('refresh');
      const connection = Promise.withResolvers(), hostStarted = Promise.withResolvers(), launching = Promise.withResolvers(), launch = Promise.withResolvers();
      f.connection = connection.promise;
      f.onDebugStart = () => hostStarted.resolve();
      f.launchEntered = () => launching.resolve(); f.launchGate = launch.promise;
      f.now = 200;
      f.controller.log('上一轮调试诊断\n');
      await Promise.resolve();
      const clears = f.channel.clears, before = f.calls.length;
      const start = 0;
      const pending = f.action(action, undefined, 'phone');
      assert.equal(f.channel.clears, clears + 1);
      assert.doesNotMatch(f.channel.text, /上一轮调试诊断/);
      assert.ok(f.channel.text.includes('action=' + action));
      assert.deepEqual(f.channel.shows, [[true]]);
      if (action === 'debugLaunch') {
        await launching.promise;
        let text = f.channel.text.slice(start);
        assert.match(text, /install 完成\n\[阶段\] 启动 package：com\.example\.app/);
        assert.doesNotMatch(text, /已获得进程 PID|请求启动调试宿主|attached|\[总耗时\]/);
        assert.equal(f.debugCalls.length, 0);
        assert.deepEqual(Array.from(f.calls.at(-1).args), ['-s', 'phone', 'shell', 'am', 'start', '-D', '-n', 'com.example.app/.MainActivity']);
        f.now = 300; launch.resolve();
      }
      await hostStarted.promise;
      assert.equal(await pendingState(pending), 'pending');
      const text = f.channel.text.slice(start);
      assert.match(text, /请求调试配置/);
      assert.match(text, /请求启动调试宿主；等待真实 connection/);
      assert.doesNotMatch(text, /attached|\[结果\] Debug started|\[总耗时\]/);
      assert.equal(f.last().running, false); assert.equal(f.last().busy, true);
      assert.equal(f.debugCalls.at(-1)[1].request, 'attach');
      assert.equal(f.debugCalls.at(-1)[1].pid, undefined);
      assert.equal(f.debugCalls.at(-1)[1].packageName, 'com.example.app');
      if (action === 'debugLaunch') {
        assert.ok(text.indexOf('install 完成') < text.indexOf('启动 package'));
        assert.ok(text.indexOf('启动 package') < text.indexOf('请求启动调试宿主'));
      } else {
        assert.equal(f.calls.length, before + 1);
        assert.doesNotMatch(text, /执行 install|等待进程 PID|已获得进程 PID/);
      }
      f.now = 950; connection.resolve(); await pending;
      const completed = f.channel.text.slice(start);
      assert.ok(completed.includes('[阶段] attached；session id=' + f.session.id));
      assert.match(completed, new RegExp('\\[总耗时\\] action=' + action + ' 750\\.0 ms；成功'));
      assert.equal((completed.match(/\[总耗时\]/g) || []).length, 1);
      assert.equal(f.last().running, true);
      const session = f.session;
      f.now = 10000;
      for (const listener of [...f.debugTerminationListeners]) listener(session);
      assert.equal(f.channel.text.slice(start), completed);
      await f.controller.dispose();
    }
  });

  // 功能：验证真实失败诊断与能力禁止动作不被分类器缺失掩盖。
  // 输入：原始编译错误、库能力模型及非法动作。
  // 输出：保留原错误，零禁用命令，每次失败仅一个总耗时。
  // 验证：operation output 的拒绝子用例及既有 JDK 分类测试。
  await t.test('failure and forbidden capabilities retain diagnostics and settle once', async t => {
    const f = fixture(t); await f.action('refresh');
    f.now = 10; f.hold = true;
    let start = 0;
    const build = f.action('build');
    const rejected = assert.rejects(build, /original compiler failure/);
    f.held.stderr.emit('data', Buffer.from('original compiler failure')); f.now = 35; f.held.finish(1);
    await rejected;
    let text = f.channel.text.slice(start);
    assert.match(text, /\[结果\] 失败：Error: Command failed \(1\): original compiler failure/);
    assert.match(text, /\[总耗时\] action=build 25\.0 ms；失败/);
    assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
    f.hold = false;
    f.variants.push(variant(':library', 'debug', true, false, 'library'));
    f.tasks += '\nlibrary:assembleDebug'; await f.action('refresh'); await f.action('target', ':library:assembleDebug');
    const before = f.calls.length, shows = f.channel.shown;
    for (const action of ['install', 'run', 'runApp', 'debug', 'debugLaunch', 'debugAttach']) {
      start = 0;
      await assert.rejects(f.action(action, undefined, 'phone'), /no Gradle install task|not debuggable according to AGP/);
      text = f.channel.text.slice(start);
      assert.match(text, /\[结果\] 失败：Error: The selected Android variant/);
      assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
      assert.doesNotMatch(text, /attached|\[结果\] (Running|Debug started)/);
    }
    assert.equal(f.calls.length, before); assert.equal(f.channel.shown, shows + 6);
    await f.controller.dispose();
  });

  // 功能：验证宿主拒绝、真实连接拒绝及配置取消的输出结算。
  // 输入：独立拒绝边界和注入时间，原错误必须透传。
  // 输出：失败或取消均无 attached，单次总耗时，不伪连接成功。
  // 验证：operation output 的调试拒绝与配置取消子用例。
  await t.test('debug host connection rejection and picker cancellation settle once', async t => {
    for (const scenario of ['host', 'connection', 'picker']) {
      const f = fixture(t); await f.action('refresh');
      const connection = Promise.withResolvers(), entered = Promise.withResolvers();
      f.now = 50;
      if (scenario === 'host') f.debugResult = false;
      if (scenario === 'connection') { f.connection = connection.promise; f.onDebugStart = () => entered.resolve(); }
      if (scenario === 'picker') f.choose = false;
      const start = 0;
      const pending = f.action('debug', undefined, 'phone');
      if (scenario === 'picker') await pending;
      else {
        const rejected = assert.rejects(pending, scenario === 'host' ? /Android debug session did not start/ : /actual connection rejected/);
        if (scenario === 'connection') {
          await entered.promise;
          assert.equal(await pendingState(pending), 'pending');
          assert.doesNotMatch(f.channel.text.slice(start), /attached|\[总耗时\]/);
          f.now = 80; connection.reject(new Error('actual connection rejected'));
        }
        await rejected;
      }
      const text = f.channel.text.slice(start);
      assert.doesNotMatch(text, /attached|\[结果\] Debug started/);
      assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
      if (scenario === 'picker') assert.match(text, /action=debug 0\.0 ms；已取消/);
      if (scenario === 'connection') assert.match(text, /action=debug 30\.0 ms；失败/);
      assert.deepEqual(f.channel.shows, [[true]]);
      await f.controller.dispose();
    }
  });

  // 功能：验证取消启动先结算前台耗时，Stop 保留宿主清理归属并独立结算。
  // 输入：已发 start 但宿主未返回且 connection 未完成的调试，以及重复 Stop。
  // 输出：取消只结算一次并明确资源未必释放，清理完成前不输出 Stop 完成。
  // 验证：operation output 的启动取消子用例及原有完整取消回归。
  await t.test('cancelled debug reports pending cleanup and Stop finishes only after host cleanup', async t => {
    const f = fixture(t); await f.action('refresh');
    const host = Promise.withResolvers(), entered = Promise.withResolvers(), connection = Promise.withResolvers();
    f.connection = connection.promise;
    f.onDebugStart = () => { entered.resolve(); return host.promise; };
    f.now = 100;
    const start = 0;
    const pending = f.action('debugAttach', undefined, 'phone');
    const rejected = assert.rejects(pending, /cancelled/);
    await entered.promise;
    f.now = 125;
    const stopping = f.action('stop'), duplicate = f.action('stop');
    await rejected;
    assert.equal(await pendingState(stopping), 'pending');
    let text = f.channel.text.slice(start);
    assert.match(text, /action=debugAttach 25\.0 ms；已取消；资源清理可能仍在进行/);
    assert.doesNotMatch(text, /attached|\[结果\] Stop 完成|\[总耗时\] action=stop/);
    assert.equal((text.match(/\[总耗时\] action=debugAttach/g) || []).length, 1);
    f.now = 200; host.resolve(); connection.resolve(); await Promise.all([stopping, duplicate]);
    text = f.channel.text.slice(start);
    assert.match(text, /\[结果\] Stop 完成；所属资源已释放/);
    assert.match(text, /\[总耗时\] action=stop 75\.0 ms；完成/);
    assert.equal((text.match(/\[总耗时\] action=stop/g) || []).length, 1);
    assert.deepEqual(f.channel.shows, [[true]]);
    await f.controller.dispose();
  });

  // 功能：验证子进程取消等真实 close，Stop 失败仍输出原错误和自身耗时。
  // 输入：构建 close 门闩及运行应用 force-stop 故障。
  // 输出：取消和 Stop 各单次结算，失败明确资源可能活跃，不伪全部停止。
  // 验证：operation output 的 close 与停止失败子用例。
  await t.test('cancel waits for child close and Stop failure retains its diagnostic', async t => {
    const f = fixture(t); await f.action('refresh');
    f.now = 10; f.hold = true; f.closeOnKill = false;
    let start = 0;
    const pending = f.action('build'), rejected = assert.rejects(pending, /cancelled/);
    f.now = 20;
    const stopping = f.action('stop');
    assert.equal(await pendingState(pending), 'pending');
    assert.equal(await pendingState(stopping), 'pending');
    assert.doesNotMatch(f.channel.text.slice(start), /\[总耗时\]/);
    f.now = 50; f.held.finish(null, 'SIGTERM'); await stopping; await rejected;
    let text = f.channel.text.slice(start);
    assert.match(text, /action=build 40\.0 ms；已取消/);
    assert.match(text, /action=stop 30\.0 ms；完成/);
    assert.equal((text.match(/\[总耗时\] action=build/g) || []).length, 1);
    assert.equal((text.match(/\[总耗时\] action=stop/g) || []).length, 1);
    f.hold = false; await f.action('run', undefined, 'phone');
    f.now = 100; f.hold = true;
    start = 0;
    const failed = f.action('stop');
    const stopRejected = assert.rejects(failed, /actual force-stop failure/);
    assert.equal(await pendingState(failed), 'pending');
    f.held.stderr.emit('data', Buffer.from('actual force-stop failure')); f.now = 140; f.held.finish(1);
    await stopRejected;
    text = f.channel.text.slice(start);
    assert.match(text, /Stop 失败；资源可能仍在运行：Error: Command failed \(1\): actual force-stop failure/);
    assert.match(text, /action=stop 40\.0 ms；失败/);
    assert.equal((text.match(/\[总耗时\]/g) || []).length, 1);
    assert.equal(f.last().stopping, true);
    f.hold = false; await f.controller.dispose();
  });
});

/**
 * 功能点：每次执行建立新Output边界。
 * 受影响对象：handle/resetOutput、输出缓冲、Run/Launch/Attach/Build/Install/Refresh/Stop及Output按钮。
 * 复现路径：刷新模型后写入已显示及尚未flush的旧日志，分别执行按钮、重复停止、只显示和被拒绝请求。
 * 测试范围：普通执行与调试启动均清空一次，重复Stop及刷新共享，选择及仅显示不清空。
 * 执行入口：node --test --test-name-pattern="output fresh operation" tests/android-build.test.js。
 * 预期结果：新动作只包含当次日志；仅显示或被互斥拒绝时不清空诊断。
 * 判据：clear次数、文本、消息和Promise状态均满足断言。
 */
// 功能：验证每个执行入口清空旧输出且不破坏在途操作。
// 输入：真实控制器夹具和挂起的子进程；输出清空次数及日志归属断言；验证：上述入口。
test('android-build output fresh operation clears once and preserves shared requests', async t => {
  const f = fixture(t); await f.action('refresh');
  for (const action of ['build', 'install', 'run', 'debug', 'runApp', 'debugAttach', 'debugLaunch', 'refresh']) {
    f.controller.log('上一轮尚未写入的日志\n');
    const clears = f.channel.clears;
    await f.action(action, undefined, 'phone'); await Promise.resolve();
    assert.equal(f.channel.clears, clears + 1, action);
    assert.doesNotMatch(f.channel.text, /上一轮尚未写入的日志/);
    assert.match(f.channel.text, new RegExp('action=' + action));
    const current = f.channel.text, count = f.channel.clears;
    await f.action('output'); await f.action('sync');
    assert.equal(f.channel.clears, count); assert.equal(f.channel.text, current);
    if (f.last().running) await f.action('stop');
  }
  await f.action('runMode', 'debug-0');
  const debugRunClears = f.channel.clears;
  await f.action('run', undefined, 'phone');
  assert.equal(f.channel.clears, debugRunClears + 1);
  assert.doesNotMatch(f.channel.text, /待保留的当前日志/);
  assert.match(f.channel.text, /action=run/);
  await f.action('stop');
  await f.action('runMode', 'run');
  f.controller.log('待保留的当前日志\n'); await Promise.resolve();
  const beforeSelection = f.channel.clears;
  await f.action('target', ':app:assembleDebug');
  assert.equal(f.channel.clears, beforeSelection); assert.match(f.channel.text, /待保留的当前日志/);
  f.hold = true;
  const build = f.action('build');
  const rejected = assert.rejects(build, /cancelled/);
  const beforeReject = f.channel.clears;
  await assert.rejects(f.action('install', undefined, 'phone'), /already running/);
  assert.equal(f.channel.clears, beforeReject);
  const stop = f.action('stop'), duplicate = f.action('stop');
  assert.equal(f.channel.clears, beforeReject + 1);
  await Promise.all([stop, duplicate, rejected]);
  assert.match(f.channel.text, /Stop 开始/);
  f.hold = false;
  await f.action('runApp', undefined, 'phone');
  const switchClears = f.channel.clears;
  await f.action('debugAttach', undefined, 'phone');
  assert.equal(f.channel.clears, switchClears + 1);
  assert.doesNotMatch(f.channel.text, /action=runApp/);
  assert.match(f.channel.text, /action=debugAttach/);
  await f.action('stop');
  const refreshGate = Promise.withResolvers(), query = f.controller.tooling.query;
  f.controller.tooling.query = async (...args) => { await refreshGate.promise; return query.apply(f.controller.tooling, args); };
  const refreshing = f.action('refresh'), refreshClears = f.channel.clears;
  const sharedRefresh = f.action('refresh');
  assert.equal(f.channel.clears, refreshClears, '共享刷新不再次清空');
  refreshGate.resolve(); await Promise.all([refreshing, sharedRefresh]);
  f.controller.tooling.query = query;
  await f.controller.dispose();
});

// 功能点：日志增量与批次合并；受影响对象：log/flushOutput、OutputChannel及销毁。
// 复现路径：先写满原256Ki字符阈值，再跨100个微任务各送128字符，核对写入次数和字符数。
// 测试范围：同批合并、跨原阈值持续增量追加、销毁后零写入。
// 执行入口：node --test --test-name-pattern="output batches" tests/android-build.test.js。
// 预期结果：超过原阈值不触发整段替换，新增日志不丢失。
// 判据：追加101次、替换0次；越过阈值后仅发送12800字符，输出内容与输入完全相同。
test('android-build output batches chunks and appends beyond the former limit without replacement', async t => {
  const f = fixture(t), chunk = 'x'.repeat(128);
  for (let index = 0; index < 2048; index++) f.controller.log(chunk);
  assert.equal(f.channel.writes.length, 0);
  await Promise.resolve();
  assert.equal(f.channel.writes.length, 1);
  assert.equal(f.channel.writes[0].length, 256 * 1024);
  assert.equal(f.channel.text, chunk.repeat(2048));
  assert.equal(f.channel.replacements.length, 0);
  for (let index = 0; index < 100; index++) {
    f.controller.log(chunk);
    await Promise.resolve();
  }
  assert.equal(f.channel.writes.length, 101);
  assert.equal(f.channel.replacements.length, 0);
  assert.equal(f.channel.writes.slice(1).reduce((sum, text) => sum + text.length, 0), 12800);
  assert.equal(f.channel.text, chunk.repeat(2148));
  await f.controller.dispose();
  const writes = f.channel.writes.length;
  f.controller.log('销毁后不得发送');
  await Promise.resolve();
  assert.equal(f.channel.writes.length, writes);
});

test('android-build output appends across batches without resending previous text', async t => {
  const f = fixture(t);
  f.controller.log('stdout\n');
  await Promise.resolve();
  f.controller.log('stderr\n');
  await Promise.resolve();
  assert.deepEqual(f.channel.writes, ['stdout\n', 'stderr\n']);
  assert.equal(f.channel.text, 'stdout\nstderr\n');
  assert.equal(f.channel.replacements.length, 0);
  await f.controller.dispose();
});

// 功能点：显示长输出及销毁顺序；受影响对象：OutputChannel、output 和 dispose。
// 复现路径：写入30万字符、打开输出、启动构建并在运行中销毁。
// 测试范围：完整长批次、显示、取消及释放；执行入口：node --test --test-name-pattern="output long batch" tests/android-build.test.js。
// 预期结果与判据：长批次无截断、只显示一次，活动构建取消后通道才释放。
test('android-build output long batch and disposal order', async t => {
  const f = fixture(t); f.controller.log('a'.repeat(300000));
  await Promise.resolve();
  assert.equal(f.channel.text.length, 300000);
  await f.action('output'); assert.equal(f.channel.shown, 1);
  await f.action('refresh'); f.hold = true;
  const pending = f.action('build'); const rejected = assert.rejects(pending, /cancelled/);
  await f.controller.dispose(); await rejected;
  assert.equal(f.channel.disposed, true);
});

// npm test：在 Windows 实际执行带空格目录中的受控 wrapper，不需要 Android SDK，断言真实子进程参数与输出。
test('android-build real Windows wrapper executes in a path with spaces', { skip: process.platform !== 'win32' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device tools real wrapper '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'gradlew.bat'), '@echo off\r\nif "%1"=="tasks" (\r\necho app:assembleDebug - APK\r\necho app:installDebug - Install\r\n) else (\r\necho EXECUTED %*\r\n)\r\n');
  const channel = { text: '', clear() { this.text = ''; }, append(s) { this.text += s; }, replace(s) { this.text = s; }, show() {}, dispose() {} };
  const vscode = { workspace: { isTrusted: true, findFiles: async () => [{ fsPath: path.join(root, 'gradlew.bat') }] }, window: { createOutputChannel: () => channel } };
  const gradleHome = gradleHomeFixture(vscode, () => path.join(root, 'jdk'));
  const module = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, process, Buffer, AbortController, appVariants, require: id => id.includes('adb-server/adb-server') ? { ensureAdbServer: async () => 5037 } : (id === './buildInputTracker' || id === './android-compiler/buildInputTracker') ? { BuildInputTracker: class { addProject() {} setProjects() {} isCurrent() { return false; } markBuilt() {} saveDirtyInputs() {} runBuild(root, variant, run) { return run(); } dispose() {} } } : id === './gradleJavaHome' ? gradleHome : id === 'vscode' ? vscode : (id === './sdk' || id === '../sdk') ? { sdkRoot: () => undefined } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [], selectAndroidDebugConfiguration: () => undefined, startAndroidDebugging: async () => undefined } : (id === './android-debugger/errors' || id === '../android-debugger/errors') ? attachErrorApi : (id === './android-debugger/device' || id === '../android-debugger/device') ? { DebugDevice: class { constructor(serial, projectRoot) { this.serial = serial; this.projectRoot = projectRoot; } async launch() { return 777; } } } : (id === './android-debugger' || id === '../android-debugger') ? { getAndroidDebugConfigurations: () => [] } : id === './autoConfig' || (id === './android-debugger/autoConfig' || id === '../android-debugger/autoConfig') ? autoApi : (id === './androidProjectModel' || id === './android-compiler/androidProjectModel') ? {} : (id === './gradleTooling' || id === './android-compiler/gradleTooling') ? { validateAndroidVariants: toolingApi().validateAndroidVariants, validateVariantTasks: toolingApi().validateVariantTasks, GradleToolingClient: class { async query() { return cachedProject(root, [':app:assembleDebug', ':app:installDebug'], [variant(':app', 'debug', true)]); } async dispose() {} } } : require(id) });
  const states = [], controller = new module.exports.AndroidBuildController(m => states.push(m));
  await controller.handle({ type: 'buildPanel', action: 'refresh' });
  assert.equal(states.at(-1).target, ':app:assembleDebug');
  await controller.handle({ type: 'buildPanel', action: 'build' });
  assert.match(channel.text, /EXECUTED :app:assembleDebug --console=plain/);
  assert.equal(states.at(-1).status, 'Build succeeded');
  await controller.dispose();
});

// 功能点：当前应用 ID 随项目独立选择变化且保持只读。
// 受影响对象：currentApplicationId、saveSelection、chooseDefault、APK metadata 与工作区边界。
// 复现路径：多根、多模块、多变体写入不同包名，切换目标和项目后读取当前 ID。
// 测试范围：首次默认、模块/变体切换、未保存项目默认、返回项目恢复、工作区隔离和零查询副作用。
// 执行入口：node --test tests/android-build.test.js。
// 预期结果：每次只读到所选项目及目标的包名，切换不串用其他根目标。
// 判据：ID、命令数、消息数及状态引用符合所有断言。
// 功能：验证应用 ID 读取遵守项目选择持久化边界。
// 输入：双根及多模块不同包名 metadata。
// 输出：断言切换结果和只读副作用为零。
// 验证：上述 Node 测试入口。
test('android-build current application ID isolates projects modules variants and follows selection changes', async t => {
  const f = fixture(t);
  f.tasks += 'feature:assembleDebug\nfeature:installDebug\n';
  f.variants.push(variant(':feature', 'debug', true));
  const other = path.join(f.root, 'other-project');
  fs.mkdirSync(other); for (const name of ['gradlew', 'gradlew.bat']) fs.writeFileSync(path.join(other, name), '');
  // 功能：为指定项目、模块和变体写入唯一包名 metadata。
  // 输入：绝对根、模块、变体及应用 ID。
  // 输出：生成所选变体输出供真实读取函数解析。
  // 验证：当前应用 ID 跨项目隔离用例。
  const metadata = (root, module, variant, applicationId) => {
    const dir = path.join(root, module, 'build', 'outputs', 'apk', variant); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'output-metadata.json'), JSON.stringify({ variantName: variant, applicationId }));
  };
  metadata(f.root, 'app', 'release', 'com.example.release');
  metadata(f.root, 'feature', 'debug', 'com.example.feature');
  metadata(other, 'app', 'debug', 'com.other.debug');
  metadata(other, 'feature', 'debug', 'com.other.feature');
  f.roots = [f.root, other]; await f.action('refresh');
  // 功能：断言当前包名且确认读取不触发构建或状态发布。
  // 输入：预期包名及当前选择。
  // 输出：校验命令数、消息数、状态引用及 ID。
  // 验证：当前应用 ID 跨项目隔离用例。
  const assertId = expected => {
    const calls = f.calls.length, messages = f.messages.length, state = f.last();
    assert.equal(f.controller.currentApplicationId(), expected);
    assert.equal(f.calls.length, calls); assert.equal(f.messages.length, messages); assert.equal(f.last(), state);
  };
  assertId('com.example.app');
  assert.equal(f.controller.currentApplicationId(f.root), 'com.example.app');
  assert.equal(f.controller.currentApplicationId(path.join(f.root, 'unrelated-workspace')), undefined);
  await f.action('target', ':app:assembleRelease'); assertId('com.example.release');
  await f.action('target', ':feature:assembleDebug'); assertId('com.example.feature');
  await f.action('project', other); assertId('com.other.debug');
  await f.action('target', ':feature:assembleDebug'); assertId('com.other.feature');
  await f.action('target', ':app:assembleDebug'); assertId('com.other.debug');
  await f.action('project', f.root); assertId('com.example.feature');
  await f.controller.dispose();
});

// Gradle ABI只认完整split约束，universal/未知不猜，损坏metadata不触发选择伪成功。
test('android-build selected Native metadata reads ABI split constraints without guessing universal outputs', async t => {
  const f = fixture(t); await f.action('refresh');
  // 写测试拥有的所选变体输出；真实getter必须解析filters而不是由测试直接注入ABI。
  const write = elements => fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: 'com.example.app', elements }));
  write([{ filters: [{ filterType: 'ABI', value: 'armeabi-v7a' }] }, { filters: [{ filterType: 'ABI', value: 'arm64-v8a' }] }]);
  const metadata = f.controller.currentNativeDebugMetadata(f.root);
  assert.equal(metadata.packageName, 'com.example.app'); assert.deepEqual(Array.from(metadata.abiSupported), ['armeabi-v7a', 'arm64-v8a']);
  assert.equal(f.controller.currentNativeDebugMetadata(path.join(f.root, 'unrelated-workspace')), undefined);
  write([{ filters: [] }, { filters: [{ filterType: 'ABI', value: 'arm64-v8a' }] }]); assert.equal(f.controller.currentNativeDebugMetadata(f.root).abiSupported, undefined);
  write([{ outputFile: 'universal.apk' }]); assert.equal(f.controller.currentNativeDebugMetadata(f.root).abiSupported, undefined);
  write([{ filters: [{ filterType: 'ABI', value: 'mips' }] }]); assert.throws(() => f.controller.currentNativeDebugMetadata(f.root), /Invalid Native APK ABI/);
  assert.equal(f.controller.currentApplicationId(), 'com.example.app');
  await f.controller.dispose();
});

// 无选择/目标及缺所选变体metadata返回undefined供定位fallback；信任撤销、释放、坏JSON/非法ID仍抛错，不借用其他变体包名。
test('android-build current application ID distinguishes unavailable selection from invalid metadata', async t => {
  const f = fixture(t);
  assert.equal(f.controller.currentApplicationId(), undefined);
  await f.action('refresh'); await f.action('target', ':app:assembleRelease');
  assert.equal(f.controller.currentApplicationId(), undefined);
  await f.action('target', ':app:assembleDebug');
  fs.writeFileSync(f.metadata, '{broken'); assert.throws(() => f.controller.currentApplicationId(), /JSON|Unexpected|property/i);
  fs.writeFileSync(f.metadata, JSON.stringify({ variantName: 'debug', applicationId: '../evil' }));
  assert.throws(() => f.controller.currentApplicationId(), /Invalid applicationId/);
  fs.unlinkSync(f.metadata); assert.equal(f.controller.currentApplicationId(), undefined);
  f.vscode.workspace.isTrusted = false; assert.throws(() => f.controller.currentApplicationId(), /not trusted/);
  f.vscode.workspace.isTrusted = true; f.tasks = ''; f.variants = []; await f.action('refresh');
  assert.equal(f.controller.currentApplicationId(), undefined);
  await f.controller.dispose(); assert.throws(() => f.controller.currentApplicationId(), /disposed/);
});

// Node>=22真实Build与Explorer经provider联动：所选Release缺metadata才选择候选，坏JSON/非法ID不得扫描/picker，且无额外构建命令。
test('Build-to-Explorer fallback occurs only for missing selected metadata and never for corrupt metadata', async t => {
  const f = fixture(t); await f.action('refresh'); await f.action('target', ':app:assembleRelease');
  assert.equal(f.controller.currentApplicationId(), undefined);
  let scans = 0, picks = 0; const posts = [], lists = [], commands = f.calls.length;
  f.vscode.workspace.findFiles = async () => { scans++; return [{ path: '/fallback/build.gradle' }]; };
  f.vscode.workspace.fs = { readFile: async () => Buffer.from('applicationId "com.example.app" applicationId "com.example.other"') };
  f.vscode.window.showQuickPick = async (items, options) => { picks++; assert.equal(options.canPickMany, false); return items[1]; };
  class Files {
    // 定位回归只提供真实父快照及空目标目录；记录list以断言损坏metadata时没有设备查询。
    async list(remote) {
      lists.push(remote);
      const paths = remote === '/' ? ['/data'] : remote === '/data' ? ['/data/data'] : remote === '/data/data' ? ['/data/data/com.example.app', '/data/data/com.example.other'] : [];
      return paths.map(p => ({ path: p, name: path.posix.basename(p), kind: 'directory' }));
    }
  }
  class Processes {
    // Files定位仅查询静态能力，不启动进程资源；本回归通过dispose验证Explorer正常清理。
    static capabilities() { return {}; }
    // 本回归没有进程动作，明确返回false保证消息沿真实Explorer文件分支执行。
    static handles() { return false; }
    async dispose() {}
  }
  const explorerModule = { exports: {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/deviceExplorer.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module: explorerModule, exports: explorerModule.exports, Buffer, AbortController, process, setTimeout, clearTimeout,
    require: id => id === 'vscode' ? f.vscode : (id === './projectLocalConfig' || id === '../projectLocalConfig') ? { readProjectLocalConfig: () => ({}) } : id === './deviceExplorerFiles' ? { DeviceExplorerFiles: Files } : id === './processes' ? { ProcessesController: Processes, cancellableHostPromise: (signal, start) => { signal.throwIfAborted(); return Promise.resolve(start()); } } : require(id),
  });
  const explorer = new explorerModule.exports.DeviceExplorerController(m => posts.push(m), () => f.controller.currentApplicationId());
  try {
    await explorer.setContext('phone', true); await Promise.all([...explorer.scope.tasks]); scans = 0; lists.length = 0; posts.length = 0;
    await explorer.handle({ type: 'explorer', action: 'locateApp' });
    assert.equal(scans, 1); assert.equal(picks, 1);
    assert.equal(posts.findLast(m => m.type === 'explorerReveal').path, '/data/data/com.example.other');
    const release = path.join(f.root, 'app', 'build', 'outputs', 'apk', 'release'); fs.mkdirSync(release, { recursive: true });
    for (const invalid of ['{broken', JSON.stringify({ variantName: 'release', applicationId: '../evil' })]) {
      fs.writeFileSync(path.join(release, 'output-metadata.json'), invalid); scans = 0; picks = 0; lists.length = 0; posts.length = 0;
      await explorer.handle({ type: 'explorer', action: 'locateApp' });
      assert.match(posts.findLast(m => m.type === 'explorerProgress').error, /JSON|Unexpected|property|Invalid applicationId/i);
      assert.equal(scans, 0); assert.equal(picks, 0); assert.equal(lists.length, 0);
      assert.equal(posts.some(m => m.type === 'explorerReveal'), false);
    }
    assert.equal(f.calls.length, commands);
  } finally { await explorer.dispose(); await f.controller.dispose(); }
});
