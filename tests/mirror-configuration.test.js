/**
 * 功能点：镜像配置持久化及Build/Explorer接线。
 * 受影响对象：extension.activate、配置监听与延迟项目读取器。
 * 复现路径：Node>=22，加载真实activate，隔离registerAndroidDebugging和registerJvmDebugger。
 * 测试范围：初始化、镜像配置恢复、本机 JSON 三类事件与旧设置隔离、JDK/SDK 菜单根目录及取消/失败、监听释放和项目读取错误传播。
 * 执行入口：node --test tests/mirror-configuration.test.js。
 * 预期结果：配置与只读闭包保持原契约，不加载调试引擎。
 * 判据：既有配置、资源归属、布局和延迟读取断言全部满足。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

// 执行真实activate配置及Build/Explorer接线；Node>=22 VM回归断言命名空间读写、恢复、资源归属和只读provider的延迟取值/错误传播。
class FixtureJdkError extends Error {}

/** 功能：隔离激活宿主和项目路径选择；输入初始化异常；输出可投递文件事件、菜单决定及资源账本；验证：本文件配置接线全部用例。 */
function fixture(initializeError) {
  const f = { value: false, workspaceValue: undefined, workspaceMode: undefined, globalMode: undefined, writes: [], applied: [], errors: [], instances: [], subscriptions: [], fail: false, gradleJavaHomeCalls: 0, projectRoot: path.resolve('/workspace/selected project'), ensuredRoots: [], gradleSelectionRoots: [], sdkSelectionRoots: [], localConfigRoots: [], watcherCallbacks: {}, watcherSubscriptions: [] };
  const listener = { disposed: false, dispose() { this.disposed = true; } };
  const watcher = { disposed: false, dispose() { this.disposed = true; } };
  // 功能：记录三类文件订阅并允许精确释放；输入事件名与回调；输出独立 disposable；验证：文件事件及释放用例。
  for (const event of ['Create', 'Change', 'Delete']) watcher['onDid' + event] = callback => {
    f.watcherCallbacks[event] = callback;
    const subscription = { disposed: false, dispose() { this.disposed = true; } };
    f.watcherSubscriptions.push(subscription);
    return subscription;
  };
  f.watcher = watcher;
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    workspace: {
      findFiles: async () => [], onDidCreateFiles: () => ({ dispose() {} }), onDidDeleteFiles: () => ({ dispose() {} }), onDidRenameFiles: () => ({ dispose() {} }), onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
      getConfiguration: section => { assert.equal(section, 'android-ide'); return ({
        get: (key, fallback) => key === 'mirrorVisible' ? f.value : fallback,
        inspect: key => key === 'deviceViewMode' ? { workspaceValue: f.workspaceMode, globalValue: f.globalMode } : { workspaceValue: f.workspaceValue },
        update: async (key, value, target) => { if (f.fail) throw new Error('read-only settings'); f.writes.push({ key, value, target }); if (key === 'mirrorVisible') f.value = value; else if (key === 'deviceViewMode') { if (target === 2) f.workspaceMode = value; else f.globalMode = value; } },
      }); },
      onDidChangeConfiguration: fn => { f.listener = fn; return listener; },
      createFileSystemWatcher: pattern => { assert.equal(pattern, '**/.vscode/android-ide.local.json'); return watcher; },
    },
    debug: { registerDebugAdapterDescriptorFactory() {} },
    commands: { registerCommand(id, handler) { if (id === 'android-ide.gradleSetting') f.openGradleSetting = handler; if (id === 'android-ide.androidSdkSetting') f.openSdkSetting = handler; }, async executeCommand() {} }, window: { registerWebviewViewProvider() {}, showErrorMessage: error => f.errors.push(error) },
  };
  class Running {
    constructor(ext, action, preference) { this.preference = preference; f.instances.push(this); }
    async applyDeviceViewMode(visible) { if (f.rejectApply) throw new Error('stream failed'); f.applied.push(visible); }
  }
  const deps = { 'node:path': path, './androidSdkSetting': {
    // 功能：模拟 SDK 菜单成功、取消或失败；输入当前项目根；输出内存选择账本，不写宿主；验证：菜单分支用例。
    async selectAndroidSdkRoot(root) { f.sdkSelectionRoots.push(root); if (f.sdkSelectionError) throw f.sdkSelectionError; if (!f.sdkCancelled) (f.sdkSavedRoots ??= []).push(root); },
  }, './android-debugger/debugging': { registerAndroidDebugging: () => ({ async dispose() {} }) }, './android-debugger/jvm-debugger/adapter': { registerJvmDebugger() {} }, './gradleJavaHome': {
    GradleJdkError: FixtureJdkError,
    // 功能：记录启动所选项目并报告受控缺失诊断；输入报告函数与项目根；输出调用账本；验证：启动和诊断用例。
    async ensureGradleJavaHome(report, root) { f.gradleJavaHomeCalls++; f.ensuredRoots.push(root); if (f.missingJdk) report(f.missingJdk); },
    // 功能：模拟 JDK 菜单成功、取消或失败；输入当前根；输出内存保存记录；验证：菜单分支及 JDK 诊断用例。
    async selectGradleJavaHome(root) { f.gradleSelectionRoots.push(root); f.gradleSelections = (f.gradleSelections || 0) + 1; if (f.gradleSelectionError) throw f.gradleSelectionError; if (!f.gradleCancelled) (f.gradleSavedRoots ??= []).push(root); },
  }, './deviceExplorer': { DeviceExplorerController: class {
    // 保存只读provider但激活时不取值，wiring回归验证Build尚未创建时无访问。
    constructor(post, currentApplicationId, resolveDebugProject) { this.currentApplicationId = currentApplicationId; this.resolveDebugProject = resolveDebugProject; f.explorer = this; }
    async dispose() {}
  } }, vscode, './runningDevices': { RunningDeviceView: Running }, './androidBuild': { AndroidBuildController: class {
    // 记录实例和读取次数，供真实activate的闭包回归检查当前选择与错误不被缓存/吞掉。
    constructor() { f.build = this; this.reads = 0; this.applicationId = 'com.example.app'; }
    async initialize() { this.initialized = true; if (initializeError) throw initializeError; }
    // 功能：提供菜单执行时的最新根；输入夹具当前选择；输出精确根或 undefined；验证：菜单及启动根断言。
    currentProjectRoot() { return f.projectRoot; }
    // 功能：记录本机文件所属根并保留读取异常；输入规范根；输出账本或原错误；验证：文件事件分流及错误用例。
    onProjectLocalConfigChanged(root) { f.localConfigRoots.push(root); if (f.localConfigError) throw f.localConfigError; }
    reportGradleJdkError(error) { (this.jdkErrors ??= []).push(error); }
    // 返回替身当前ID或抛metadata错误；wiring回归断言调用次数和相同异常。
    currentApplicationId() { this.reads++; if (this.error) throw this.error; return this.applicationId; }
    // 精确记录Attach提供方入参，wiring回归验证signal与当前模型结果不被缓存或吞错。
    async resolveCurrentDebugProject(...args) { this.debugProjectArgs = args; if (this.debugProjectError) throw this.debugProjectError; return this.debugProject; }
    dispose() {}
  } }, './logcat': { LogcatView: class {} }, './deviceManager': { registerDeviceManager() {} }, './extendedControls': {} };
  const module = { exports: {} };
  // 配置测试隔离独立 Profiler；真实注册和点击由 profiler-ui.test.js 覆盖。
  deps['./profiler/profiler'] = { registerProfiler() {} };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/extension.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, { module, exports: module.exports, require: id => id === './runtimeContext' ? require('./runtime-context-loader.cjs')() : deps[id] });
  f.activate = () => module.exports.activate({ extensionPath: '', subscriptions: f.subscriptions });
  f.disposable = listener;
  return f;
}

// 激活无需打开面板即初始化；初始化失败可见且不阻断其他注册，不产生未观察的拒绝。
test('extension starts Gradle initialization during activation and displays initialization errors', async () => {
  const f = fixture(new Error('cache read failed'));
  assert.doesNotThrow(() => f.activate());
  assert.equal(f.build.initialized, true);
  assert.equal(f.gradleJavaHomeCalls, 1);
  assert.deepEqual(f.ensuredRoots, [f.projectRoot]);
  assert.ok(f.subscriptions.includes(f.build));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.errors, ['Error: cache read failed']);
});

// 功能点：项目 JDK/SDK 菜单接线；受影响对象：activate 和两个选择器；复现路径：成功、切换根后取消及保存失败；范围：精确调用数、动态根和错误提示；入口：本文件；预期：每次只调用对应选择器且不刷新/写设置；判据：账本、保存数和原错误消息匹配。
for (const kind of ['gradle', 'sdk']) test(`${kind} Setting command uses the current project for success cancellation and failure`, async () => {
  const f = fixture(); f.activate();
  const open = kind === 'gradle' ? f.openGradleSetting : f.openSdkSetting;
  await open();
  assert.deepEqual(f[kind + 'SelectionRoots'], [f.projectRoot]);
  assert.deepEqual(f[kind + 'SavedRoots'], [f.projectRoot]);
  const initialRoot = f.projectRoot;
  f.projectRoot = path.resolve('/workspace/other project');
  f[kind + 'Cancelled'] = true;
  await open();
  assert.deepEqual(f[kind + 'SelectionRoots'], [initialRoot, f.projectRoot]);
  assert.deepEqual(f[kind + 'SavedRoots'], [initialRoot]);
  f[kind + 'SelectionError'] = new Error('settings write failed');
  await open();
  assert.deepEqual(f[kind + 'SelectionRoots'], [initialRoot, f.projectRoot, f.projectRoot]);
  assert.deepEqual(f.errors, ['Error: settings write failed']);
  assert.deepEqual(kind === 'gradle' ? f.sdkSelectionRoots : f.gradleSelectionRoots, []);
  assert.deepEqual(f.localConfigRoots, []);
  assert.deepEqual(f.writes, []);
});

// 功能点：尚无正式/缓存项目时不猜测其他根；受影响对象：ensure 与两个菜单；复现路径：激活前清空根并依次执行菜单；范围：undefined 精确透传、无文件刷新或设置写入；入口：本文件；预期：交给选择器决定无项目行为；判据：每个边界一次调用且入参为 undefined。
test('extension passes an absent project root unchanged to setup and both menus', async () => {
  const f = fixture(); f.projectRoot = undefined; f.activate();
  await f.openGradleSetting();
  await f.openSdkSetting();
  assert.deepEqual(f.ensuredRoots, [undefined]);
  assert.deepEqual(f.gradleSelectionRoots, [undefined]);
  assert.deepEqual(f.sdkSelectionRoots, [undefined]);
  assert.deepEqual(f.localConfigRoots, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.errors, []);
});

// 功能点：设置和启动的 JDK 错误进入现有面板状态，不弹出配置链接通知。
// 受影响对象：extension.activate、设置命令及 Build 诊断入口。
// 复现路径：激活时报告缺失 JDK，再执行设置命令让选择拒绝。
// 测试范围：同一错误对象交给面板，普通错误保留原有通知。
// 执行入口：node --test tests/mirror-configuration.test.js。
// 预期结果：面板收到两次诊断，通知记录为空。
// 判据：错误对象、顺序和零通知符合断言。
test('extension reports JDK setup failures in Device Tools instead of notifications', async () => {
  const f = fixture();
  f.missingJdk = new FixtureJdkError('Missing Java runtime');
  f.activate();
  const invalid = new FixtureJdkError('Invalid JDK path');
  f.gradleSelectionError = invalid;
  await f.openGradleSetting();
  assert.deepEqual(Array.from(f.build.jdkErrors), [f.missingJdk, invalid]);
  assert.deepEqual(f.errors, []);
});

// 功能点：本机 JSON 三类事件独占路径刷新，旧 VS Code 路径设置不再参与。
// 受影响对象：activate、文件监听、构建控制器和镜像配置。
// 复现路径：激活后发送无关/旧设置事件，再发送两个项目的创建、修改、删除事件并释放订阅。
// 测试范围：精确根、三类回调、错误分流、零配置写回及 watcher 和三个订阅释放。
// 执行入口：node --test tests/mirror-configuration.test.js。
// 预期结果：只有文件事件调用对应项目根；普通错误通知，JDK 错误进入面板。
// 判据：根顺序、错误身份、订阅归属和释放标志全部匹配。
test('extension routes local JSON events by project and ignores legacy path settings', () => {
  const f = fixture(); f.activate();
  for (const setting of ['unrelated.setting', 'android-ide.gradle.java.home', 'android-ide.sdkPath']) {
    f.listener({ affectsConfiguration: key => key === setting });
    assert.deepEqual(f.localConfigRoots, []);
  }
  const roots = [f.projectRoot, path.resolve('/workspace/second project'), f.projectRoot];
  for (const [index, event] of ['Create', 'Change', 'Delete'].entries()) {
    f.watcherCallbacks[event]({ fsPath: path.join(roots[index], '.vscode', 'android-ide.local.json') });
  }
  assert.deepEqual(f.localConfigRoots, roots);
  assert.deepEqual(f.applied, []);
  assert.deepEqual(f.writes, []);
  f.localConfigError = new Error('invalid local JSON');
  f.watcherCallbacks.Change({ fsPath: path.join(f.projectRoot, '.vscode', 'android-ide.local.json') });
  assert.deepEqual(f.errors, ['Error: invalid local JSON']);
  f.localConfigError = new FixtureJdkError('Invalid project JDK');
  f.watcherCallbacks.Delete({ fsPath: path.join(f.projectRoot, '.vscode', 'android-ide.local.json') });
  assert.deepEqual(Array.from(f.build.jdkErrors), [f.localConfigError]);
  assert.deepEqual(f.errors, ['Error: invalid local JSON']);
  assert.equal(f.watcherSubscriptions.length, 3);
  for (const subscription of [f.watcher, ...f.watcherSubscriptions]) {
    assert.ok(f.subscriptions.includes(subscription));
    subscription.dispose();
    assert.equal(subscription.disposed, true);
  }
});

// npm test：按钮默认写用户配置，已有工作区覆盖时只更新覆盖值，配置写入失败向按钮传播。
test('mirror configuration remembers visibility and respects workspace overrides', async () => {
  const f = fixture(); f.activate();
  assert.equal(f.instances[0].preference.visible, false);
  await f.instances[0].preference.save(true);
  assert.equal(f.writes[0].key, 'mirrorVisible');
  assert.equal(f.writes[0].target, 1);
  f.workspaceValue = false;
  await f.instances[0].preference.save(false);
  assert.equal(f.writes[1].target, 2);
  f.activate();
  assert.equal(f.instances[1].preference.visible, false);
  f.fail = true;
  await assert.rejects(f.instances[1].preference.save(true), /read-only/);
  assert.equal(f.value, false);
});

// npm test：设置页只同步相关项，错误可见且监听加入 subscriptions，不产生配置写回循环。
test('mirror configuration changes sync live and own the settings subscription', async () => {
  const f = fixture(); f.activate();
  f.listener({ affectsConfiguration: key => false });
  assert.deepEqual(f.applied, []);
  f.value = true;
  f.listener({ affectsConfiguration: key => key === 'android-ide.mirrorVisible' });
  assert.deepEqual(f.applied, ['mirror']);
  assert.equal(f.writes.length, 0);
  f.rejectApply = true;
  f.listener({ affectsConfiguration: () => true });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.errors[0], /stream failed/);
  assert.ok(f.subscriptions.includes(f.disposable));
  f.disposable.dispose(); assert.equal(f.disposable.disposed, true);
});

// npm test：VS Code 布尔配置与顶部标题栏 Logcat 深浅主题图标声明可被现有运行器发现并严格断言。
test('mirror configuration schema and title Logcat icon are registered', () => {
  const pkg = require('../package.json');
  const schema = pkg.contributes.configuration.properties['android-ide.mirrorVisible'];
  assert.equal(schema.type, 'boolean'); assert.equal(schema.default, true); assert.equal(schema.scope, 'window');
  assert.deepEqual(pkg.contributes.commands.find(command => command.command === 'android-ide.showLogcat').icon, {
    light: 'media/icons/logcat-light.svg', dark: 'media/icons/logcat-dark.svg'
  });
});

// 执行真实activate配置接线，Processes写入后扩展重建、设置监听及工作区覆盖均保持同一模式。
test('Processes mode persists across activation and respects live workspace configuration',async()=>{
  const f=fixture();f.activate();assert.equal(f.instances.at(-1).preference.mode,'hidden');
  await f.instances.at(-1).preference.saveMode('processes');assert.equal(f.writes.at(-1).key,'deviceViewMode');assert.equal(f.writes.at(-1).target,1);
  f.activate();assert.equal(f.instances.at(-1).preference.mode,'processes');
  f.workspaceMode='explorer';await f.instances.at(-1).preference.saveMode('processes');assert.equal(f.writes.at(-1).target,2);
  f.activate();assert.equal(f.instances.at(-1).preference.mode,'processes');
  const writes=f.writes.length;f.workspaceMode='hidden';f.listener({affectsConfiguration:key=>key==='android-ide.deviceViewMode'});assert.deepEqual(f.applied,['hidden']);assert.equal(f.writes.length,writes);
  f.fail=true;await assert.rejects(f.instances.at(-1).preference.saveMode('mirror'),/read-only/);assert.equal(f.workspaceMode,'hidden');
});

// Node>=22执行真实activate，Attach提供方延迟读取当前Build并保留原包名/工作区/signal及失败对象。
test('extension wires Attach project provider lazily with exact identity and cancellation', async () => {
  const f = fixture(); f.activate();
  assert.equal(f.build.debugProjectArgs, undefined);
  assert.equal(typeof f.explorer.resolveDebugProject, 'function');
  const signal = new AbortController().signal;
  f.build.debugProject = { androidProjectRoot: '/workspace', androidModuleRoot: '/workspace/app', androidVariant: 'debug', androidSourceRoots: [] };
  assert.equal(await f.explorer.resolveDebugProject('com.example.app', '/workspace', signal), f.build.debugProject);
  assert.deepEqual(Array.from(f.build.debugProjectArgs), ['com.example.app', '/workspace', signal]);
  f.build.debugProjectError = new Error('Selected package mismatch');
  await assert.rejects(f.explorer.resolveDebugProject('com.other.app', '/other', signal), error => error === f.build.debugProjectError);
});

// Node>=22执行真实activate：不在构造阶段访问Build，Explorer读取当前ID及缺失undefined，真实metadata故障仍原样传播。
test('extension wires current Build application ID lazily and follows selection changes', () => {
  const f = fixture(); f.activate();
  assert.equal(f.build.reads, 0); assert.equal(typeof f.explorer.currentApplicationId, 'function');
  assert.equal(f.explorer.currentApplicationId(), 'com.example.app');
  f.build.applicationId = 'com.other.release';
  assert.equal(f.explorer.currentApplicationId(), 'com.other.release'); assert.equal(f.build.reads, 2);
  f.build.applicationId = undefined;
  assert.equal(f.explorer.currentApplicationId(), undefined); assert.equal(f.build.reads, 3);
  f.build.error = new Error('Invalid applicationId in metadata');
  assert.throws(() => f.explorer.currentApplicationId(), error => error === f.build.error);
  assert.ok(f.subscriptions.includes(f.build)); assert.ok(f.subscriptions.includes(f.explorer));
});
