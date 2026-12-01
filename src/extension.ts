import * as vscode from 'vscode';
import * as path from 'node:path';
import { registerDeviceManager } from './deviceManager';
import { RunningDeviceView, DeviceViewMode } from './runningDevices';
import { DeviceExplorerController } from './deviceExplorer';
import { LogcatView } from './logcat';
import { registerProfiler } from './profiler/profiler';
import { openExtendedControls } from './extendedControls';
import { AndroidBuildController, Cancelled } from './android-compiler/androidBuild';
import { registerAndroidDebugging } from './android-debugger/debugging';
import { initializeRuntimeContext, resetRuntimeContext } from './runtimeContext';
import { registerJvmDebugger } from './android-debugger/jvm-debugger/adapter';
import { ensureGradleJavaHome, GradleJdkError, selectGradleJavaHome } from './android-compiler/gradleJavaHome';
import { selectAndroidSdkRoot } from './androidSdkSetting';
import { ensureAdbServer, stopAdbServer } from './adb-server/adb-server';
import { DeviceTracker } from './deviceTracker';

let closeDebuggers: (() => Promise<void>) | undefined;
let deviceTracker: DeviceTracker | undefined;

// 功能：注册共享设备区域、配置监听及独立 Profiler 入口。
// 输入：扩展上下文；输出：由上下文持有订阅，构建仅接入 Device Tools，Logcat 保持设备同步。
// 验证：npm test 的 build-panel-ui、device-selection-sync、mirror-configuration 和 profiler-ui。
export async function activate(ctx: vscode.ExtensionContext) {
  // 初始化唯一运行时上下文，集中管理当前平台和扩展内置依赖。
  initializeRuntimeContext(ctx.extensionPath);
  await ensureAdbServer();
  // 显式四态配置优先，未配置则兼容旧布尔项；device-view-mode回归验证迁移与设置页同步。
  const readMode = (): DeviceViewMode => {
    const configuration = vscode.workspace.getConfiguration('android-ide');
    const inspected = configuration.inspect<DeviceViewMode>('deviceViewMode');
    const explicit = inspected?.workspaceValue ?? inspected?.globalValue;
    return explicit === 'mirror' || explicit === 'explorer' || explicit === 'processes' || explicit === 'hidden' ? explicit : configuration.get<boolean>('mirrorVisible', true) ? 'mirror' : 'hidden';
  };
  const preference = {
    visible: vscode.workspace.getConfiguration('android-ide').get<boolean>('mirrorVisible', true),
    mode: readMode(),
    // 新按钮保存唯一模式；device-view-mode回归断言目标、保存失败和扩展重建恢复。
    saveMode: async (mode: DeviceViewMode) => {
      const configuration = vscode.workspace.getConfiguration('android-ide');
      const target = configuration.inspect('deviceViewMode')?.workspaceValue !== undefined || configuration.inspect('mirrorVisible')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await configuration.update('deviceViewMode', mode, target);
    },
    // 保留旧布尔消息的配置入口；mirror-configuration回归验证用户/工作区及失败传播。
    save: async (visible: boolean) => {
      const configuration = vscode.workspace.getConfiguration('android-ide');
      const target = configuration.inspect<boolean>('mirrorVisible')?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await configuration.update('mirrorVisible', visible, target);
    },
  };
  // 提供方同串号幂等阻止回传循环；device-selection-sync回归验证双方选择、隐藏和无设备日志入口。
  // 定位时只读Build当前ID，undefined交Explorer候选fallback，不缓存或吞真实故障；Node>=22，node --test tests/mirror-configuration.test.js验证闭包时序/切换/undefined及错误。
  const explorer = new DeviceExplorerController(message => running.publishBuildState(message), () => build.currentApplicationId(), (packageName, workspaceRoot, signal) => build.resolveCurrentDebugProject(packageName, workspaceRoot, signal));
  const nativeMirror = vscode.workspace.getConfiguration('android-ide').get<boolean>('nativeMirror', false);
  /**
   * 功能：分派面板动作，不把正常取消或已显示的 JDK 错误作为错误回包。
   * 输入：Device Tools 的动作、设备和可选刷新来源。
   * 输出：保留构建快照，真实业务或清理错误继续交给原视图。
   * 验证：node --test tests/build-panel-ui.test.js tests/android-build.test.js。
   */
  const handlePanelBuild = (message: unknown, serial?: string) => build.handle(message, serial).catch(error => {
    if (!(error instanceof GradleJdkError) && !(error instanceof Cancelled)) throw error;
  });
  const running = new RunningDeviceView(ctx.extensionPath, handlePanelBuild, preference, serial => logcat.select(serial, false), explorer, nativeMirror);
  const build = new AndroidBuildController(message => running.publishBuildState(message), ctx.extensionPath, ctx.workspaceState);
  const logcat = new LogcatView(ctx.extensionPath, serial => running.select(serial ? { serial } : undefined), () => running.deviceCatalog().serial);
  registerProfiler(ctx);
  /**
   * 功能：将设置相关失败送到 Device Tools 状态栏，其他激活和命令错误保持原提示。
   * 输入：异常；Gradle 模型自身的 JDK 诊断已写入构建快照。
   * 输出：JDK 错误只在面板可编辑，普通错误仍显示通知。
   * 验证：node --test tests/mirror-configuration.test.js tests/android-build.test.js。
   */
  const reportGradleFailure = (error: unknown) => {
    if (error instanceof GradleJdkError) build.reportGradleJdkError(error);
    else void vscode.window.showErrorMessage(String(error));
  };
  // Device Tools 手动刷新设备与 Gradle；Gradle JDK 错误由构建快照显示，不再弹出通知。
  const refresh = () => Promise.all([
    running.refresh(),
    handlePanelBuild({ type: 'buildPanel', action: 'refresh' }),
  ]).catch(reportGradleFailure);
  const debugging = registerAndroidDebugging(ctx, folder => folder ? build.currentNativeDebugMetadata(folder.uri.fsPath) : undefined);
  registerJvmDebugger(ctx, error => build.reportGradleJdkError(error), (session, message) => debugging.diagnostic(session, message), (session, error) => debugging.startupFailed(session, error));
  closeDebuggers = () => debugging.dispose();
  /**
   * 功能：监听项目本机 JSON 的创建、修改和删除，把路径变化交给同一构建所有者。
   * 输入：准确配置文件 URI；输出所属项目的模型刷新请求，不迁移旧 VS Code 路径设置。
   * 验证：tests/mirror-configuration.test.js 的项目文件事件、错误传播与释放用例。
   */
  const localSettings = vscode.workspace.createFileSystemWatcher('**/.vscode/android-ide.local.json');
  const localSettingsChanged = (uri: vscode.Uri): void => {
    try { build.onProjectLocalConfigChanged(path.dirname(path.dirname(uri.fsPath))); }
    catch (error) { reportGradleFailure(error); }
  };
  ctx.subscriptions.push(
    build, explorer, running, localSettings,
    localSettings.onDidCreate(localSettingsChanged), localSettings.onDidChange(localSettingsChanged), localSettings.onDidDelete(localSettingsChanged),
    // 普通 VS Code 配置监听只负责镜像选项；本机路径由精确文件事件更新。
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('android-ide.deviceViewMode') || event.affectsConfiguration('android-ide.mirrorVisible')) {
        running.applyDeviceViewMode(readMode()).catch(error => vscode.window.showErrorMessage(String(error)));
      }
    }),
    vscode.window.registerWebviewViewProvider('android-ide.runningDevice', running, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('android-ide.logcat', logcat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('android-ide.showLogcat', (arg: any) => logcat.show(arg?.kind === 'avd' ? arg.running : arg)),
    vscode.commands.registerCommand('android-ide.extendedControls', (arg: any) => openExtendedControls(ctx.extensionPath, (arg?.kind === 'avd' ? arg.running : arg)?.serial)),
    vscode.commands.registerCommand('android-ide.screenshot', (arg: any) => arg?.serial && running.screenshot(arg.serial)),
    vscode.commands.registerCommand('android-ide.screenRecord', (arg: any) => arg?.serial && running.toggleRecording(arg.serial)),
    vscode.commands.registerCommand('android-ide.refresh', refresh),
    vscode.commands.registerCommand('android-ide.gradleSetting', () => selectGradleJavaHome(build.currentProjectRoot()).catch(reportGradleFailure)),
    vscode.commands.registerCommand('android-ide.androidSdkSetting', () => selectAndroidSdkRoot(build.currentProjectRoot()).catch(reportGradleFailure)),
    vscode.commands.registerCommand('android-ide.mirroredSerial', () => running.mirroredSerial()),
    vscode.commands.registerCommand('android-ide.stopMirror', () => running.stopMirroring()),
    vscode.commands.registerCommand('android-ide.selectDevice', (device: any) => running.select(device)),
    vscode.commands.registerCommand('android-ide.mirrorDevice', (arg: any) => running.show(arg?.kind === 'avd' ? arg.running : arg)),
  );
  registerDeviceManager(ctx, () => {});
  const tracker = new DeviceTracker();
  deviceTracker = tracker;
  ctx.subscriptions.push(tracker.subscribe(devices =>
    running.applyTrackedDevices(devices).catch(error => console.warn('更新 Android 设备目录失败：', error))));
  tracker.start();
  // 工程激活即预查询；面板晚打开也能拿到 JDK 诊断，本机配置保存通过文件监听刷新。
  void build.initialize().catch(error => { if (!(error instanceof GradleJdkError)) reportGradleFailure(error); });
  void ensureGradleJavaHome(error => build.reportGradleJdkError(error), build.currentProjectRoot()).catch(reportGradleFailure);
}

/** 功能：停用时等待当前调试连接清理；输入扩展生命周期；输出资源结算结果。 */
export async function deactivate(): Promise<void> {
  try { await Promise.all([deviceTracker?.stop(), closeDebuggers?.()]); }
  finally {
    deviceTracker = undefined;
    closeDebuggers = undefined;
    try { await stopAdbServer(); } finally { resetRuntimeContext(); }
  }
}
