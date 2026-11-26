import * as vscode from 'vscode';
import { DeviceExplorerProcesses, ExplorerProcess } from './deviceExplorerProcesses';
import { selectAndroidDebugConfiguration, startAndroidDebugging } from './android-debugger';
import type { NativeSourceModule } from './android-compiler/androidProjectModel';

/**
 * 功能：将宿主对话框Promise绑定到调用时捕获的AbortSignal，取消时结束业务等待并继续消费迟到结果。
 * 输入：实际调用signal，以及创建VS Code宿主Promise的函数；函数只在signal未取消时执行。
 * 输出：正常返回宿主结果，取消返回signal.reason；监听器在任意结算路径移除，迟到成功或失败不会形成未处理拒绝。
 * 验证：tests/device-explorer-controller.test.js 的宿主对话框取消、迟到成功/失败、视图/设备切换及后端清理栅栏回归。
 */
export function cancellableHostPromise<T>(signal: AbortSignal, start: () => Thenable<T> | PromiseLike<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: (value: T | any) => void, value: T | any) => {
      if (settled) { return; }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) { onAbort(); return; }
    let pending: Thenable<T> | PromiseLike<T>;
    try { pending = start(); }
    catch (error) { finish(reject, error); return; }
    // 取消后仍消费宿主Promise的迟到结算，避免宿主失败变成未处理拒绝。
    Promise.resolve(pending).then(value => finish(resolve, value), error => finish(reject, error));
  });
}

/** 保留已有调用方的可选Build项目模型类型；Processes调试不调用该提供方，controller回归断言所有模式均零模型查询。 */

// 独立进程视图负责追踪、包过滤、操作与连接释放，Explorer共享区域管理激活及60秒闲置保留。
// 回归：tests/device-explorer-controller.test.js执行真实本模块，覆盖Files/Processes互斥及tracker关闭。
export type DebugProjectResolver = (packageName: string, workspaceRoot: string, signal: AbortSignal) => Promise<{ androidProjectRoot: string; androidModuleRoot: string; androidVariant: string; androidSourceRoots: string[]; androidNativeModules?: NativeSourceModule[] }>;

export class ProcessesController {
  private readonly backend: DeviceExplorerProcesses;
  private rows: ExplorerProcess[] = [];
  private filter = false;
  private applicationIds: string[] = [];
  private stopWatching?: () => void | Promise<void>;
  private starting?: Promise<void>;
  private failure?: Error;
  private loading = false;

  // 真实追踪句柄存在且未失败/取消才可复用；view-idle回归验证返回时不重复watch及错误后重连。
  get connected(): boolean { return !!this.stopWatching && !this.failure && !this.signal.aborted; }

  // 固定设备和作用域signal，不在构造时建立连接；保留旧resolver参数兼容调用方，但调试不调用它。
  // 回归：node --test tests/device-explorer-controller.test.js，验证Files视图零tracker与所有Attach模式零模型。
  constructor(private readonly serial: string, private readonly signal: AbortSignal, private readonly post: (message: unknown) => void, _resolveDebugProject?: DebugProjectResolver) {
    this.backend = new DeviceExplorerProcesses(serial);
  }

  // 精确识别本模块的动作，不能把文件操作混入进程视图；controller回归覆盖旧tab与跨视图消息拒绝。
  static handles(action: string): boolean { return ['processes', 'kill', 'forceStop', 'clearData', 'uninstall', 'debug', 'backup', 'restore'].includes(action); }

  // 调试能力反映本扩展已注册的内置适配器，不依赖用户 launch.json；后端拒绝仍由动作显式报告。
  static capabilities(): { debug: boolean; backup: boolean; restore: boolean; nativeDrag: boolean } {
    return { debug: true, backup: false, restore: false, nativeDrag: false };
  }

  /** 选择调试配置所属 workspace：优先活动编辑器，其次唯一 workspace，多项必须显式选择。 */
  private async debugWorkspaceFolder(signal: AbortSignal): Promise<vscode.WorkspaceFolder | undefined> {
    const folders = vscode.workspace.workspaceFolders || [];
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const active = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
    if (active) return active;
    if (folders.length === 1) return folders[0];
    if (!folders.length) throw new Error('Select a workspace folder before debugging');
    const pick = await cancellableHostPromise(signal, () => vscode.window.showQuickPick(folders.map(folder => ({ label: folder.name || folder.uri.fsPath, folder })), { title: 'Select Android workspace' }));
    this.check(signal);
    return pick?.folder;
  }

  // 每个异步操作继续前检查实际signal和信任，不使用代次过滤；controller回归断言切换/取消无后继命令。
  private check(signal: AbortSignal = this.signal): void { this.signal.throwIfAborted(); signal.throwIfAborted(); if (!vscode.workspace.isTrusted) { throw new Error('Workspace is not trusted'); } }

  // 功能：重放当前设备的结果和加载状态；前置条件是连接未取消且工作区受信任。
  // 输出：向当前 Webview 发布进程快照，包过滤不影响待查询状态。验证：Processes 加载回归及 controller 的 ready 用例。
  publish(): void {
    this.check();
    const rows = this.filter && this.applicationIds.length ? this.rows.filter(row => !!row.packageName && this.applicationIds.includes(row.packageName)) : this.rows;
    this.post({ type: 'explorerProcesses', serial: this.serial, processes: rows, loading: this.loading, ...(this.failure ? { error: String(this.failure) } : {}) });
  }

  // 显式刷新重建tracker，创建中请求共用Promise，普通切回直接publish；view-idle/controller回归验证单连接及筛选。
  async start(filter: boolean, applicationIds: readonly string[]): Promise<void> {
    this.check(); this.filter = filter; this.applicationIds = [...applicationIds];
    if (this.starting) { return this.starting; }
    const task = this.openTracker(); this.starting = task;
    try { await task; } finally { this.starting = undefined; }
  }

  // 功能：建立或刷新单个追踪连接；前置条件是当前设备作用域有效。
  // 输出：启动时发布加载，随后按进程快照更新；错误或取消结束本次加载。验证：Processes 加载回归及 view-idle 的追踪复用用例。
  private async openTracker(): Promise<void> {
    try {
      await this.stopTracker(); this.check();
      this.failure = undefined; this.loading = true; this.publish();
      this.stopWatching = await this.backend.watch((rows, loading) => { this.check(); this.rows = rows; this.loading = loading; this.publish(); }, (error, loading) => {
        if (!this.signal.aborted) { this.failure = error; this.loading = loading; this.publish(); }
      }, this.signal);
      if (this.signal.aborted) { await this.stopTracker(); this.check(); }
    } catch (error) {
      this.loading = false;
      if (!this.signal.aborted && vscode.workspace.isTrusted) { this.publish(); }
      throw error;
    }
  }

  // 只释放自己已有的tracker，不等待当前创建任务自身；view-idle回归验证stop只执行一次。
  private async stopTracker(): Promise<void> { const stop = this.stopWatching; this.stopWatching = undefined; await stop?.(); }

  // 选择三个内置Attach或任意外部配置，确认后绑定当前PID并交给设备连接生命周期；视图隐藏不取消已交接启动。
  // 回归：process-attach-start.test.js与device-explorer-controller.test.js验证完整菜单、三模式启动、取消及错误通知。
  async handle(message: any, signal: AbortSignal = this.signal): Promise<void> {
    this.check(signal);
    if (!ProcessesController.handles(message.action)) { throw new Error('Unknown Processes action'); }
    const row = this.rows.find(item => item.pid === message.pid);
    if (!row) { throw new Error('Selected process is no longer available'); }
    if (message.action === 'backup' || message.action === 'restore') { throw new Error('Android Studio BackupService integration is not available in this extension'); }
    if (message.action === 'debug') {
      const folder = await this.debugWorkspaceFolder(signal);
      this.check(signal);
      if (!this.rows.includes(row)) throw new Error('Selected process is no longer available');
      if (!folder) return;
      const config = await selectAndroidDebugConfiguration(folder, 'attach', signal);
      this.check(signal);
      if (!this.rows.includes(row)) throw new Error('Selected process is no longer available');
      if (!config) return;
      const android = config.type === 'android-debug' || (config.type === 'android-jvm' && config.android === true);
      let selected = android ? { ...config, androidProjectRoot: config.androidProjectRoot ?? folder.uri.fsPath } : config;
      // Java默认源码由工作区扫描；Native/Dual仅用真实canonical ABI补缺，不覆盖显式选择，也不查询AGP模型。
      const native = config.type === 'android-debug' && ['native', 'dual'].includes(config.mode ?? 'native');
      const abi = row.abi && ['armeabi', 'armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'].includes(row.abi) ? row.abi : undefined;
      if (native && abi && selected.native?.abi === undefined) selected = { ...selected, native: { ...selected.native, abi } };
      const packageName = config.packageName ?? row.packageName;
      try {
        await startAndroidDebugging(folder, selected, { serial: this.serial, processId: row.pid, pid: row.pid, ...(packageName ? { packageName } : {}), signal: this.signal });
      } catch (error) {
        await vscode.window.showErrorMessage('Android process attach failed: ' + String(error));
        throw error;
      }
      return;
    }
    const answer = await cancellableHostPromise(signal, () => vscode.window.showWarningMessage(message.action + ' ' + (row.name || row.pid) + '?', { modal: true }, 'Continue'));
    this.check(signal); if (answer !== 'Continue') { return; }
    if (!this.rows.includes(row)) { throw new Error('Selected process is no longer available'); }
    if (message.action === 'kill') { await this.backend.kill(row.pid, signal); }
    else {
      if (!row.packageName) { throw new Error('Package name is unavailable for this process'); }
      if (message.action === 'forceStop') { await this.backend.forceStop(row.packageName, row.userId, signal); }
      else if (message.action === 'clearData') { await this.backend.clearData(row.packageName, row.userId, signal); }
      else if (message.action === 'uninstall') { await this.backend.uninstall(row.packageName, signal); }
    }
    this.check(signal); this.post({ type: 'explorerProgress', serial: this.serial, busy: false, message: 'Process action complete' });
  }

  // 到期或销毁时等待本视图拥有的追踪连接关闭，不停止设备应用；view-idle/controller回归断言创建中取消、单次stop及闲置期限。
  async dispose(): Promise<void> {
    try { if (this.starting) { await this.starting; } }
    catch (error) { if (!this.signal.aborted || error !== this.signal.reason) { throw error; } }
    finally { await this.stopTracker(); }
  }
}
