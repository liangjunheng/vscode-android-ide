import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { Device, listDevices, resolveOnlineDevice } from './sdk';
import type { TrackedDevice } from './deviceTracker';
import { MirrorController } from './scrcpy/mirrorController';

export type DeviceViewMode = 'mirror' | 'explorer' | 'processes' | 'hidden';
export interface DeviceCatalog {
  devices: { serial: string; label: string; state: string; physical: boolean }[];
  serial?: string;
  loading: boolean;
}
// 独立文件/进程视图共用宿主区域，view决定唯一活动资源；device-view-mode及controller回归验证切换关闭。
interface ExplorerSurface { setContext(serial: string | undefined, visible: boolean, view?: 'files' | 'processes'): Promise<void>; handle(message: any): Promise<void>; }

export class RunningDeviceView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  // 目录没有可用设备时未选中，下一次发现可用设备会自动选择。
  private serial?: string;
  private deviceViewMode: DeviceViewMode = 'mirror';
  // 派生旧投屏状态，不引入第二个模式源；tests/device-view-mode.test.js 断言三个视图与隐藏模式互斥。
  private get mirrorVisible() { return this.deviceViewMode === 'mirror'; }
  private readonly mirrorController: MirrorController;
  private deviceCatalogOwner?: object;
  private catalogDevices: DeviceCatalog['devices'] = [];
  private catalogTransition: Promise<void> = Promise.resolve();
  private trackedDevices?: TrackedDevice[];
  private readonly catalogListeners = new Set<() => void>();

  // 输入路径、构建处理器、可选偏好及选择回调；恢复投屏状态并保留同步入口。
  // 回归：npm test mirror preference / device selection sync 断言重建隐藏、ready 回传和双向接线。
  constructor(private extPath: string, private buildAction?: (message: any, serial?: string) => Promise<void>,
    private mirrorPreference?: { visible: boolean; save: (visible: boolean) => PromiseLike<void>; mode?: DeviceViewMode; saveMode?: (mode: DeviceViewMode) => PromiseLike<void> },
    private selectionChanged?: (serial?: string) => Promise<void> | void,
    private explorer?: ExplorerSurface,
    useNativeMirror = false) {
    this.mirrorController = new MirrorController(extPath, useNativeMirror, {
      getView: () => this.view,
      getSerial: () => this.serial,
      isMirrorVisible: () => this.mirrorVisible,
      restart: owns => this.restart(owns),
      refreshDevices: () => this.refreshDevices(),
    });
    this.deviceViewMode = mirrorPreference?.mode ?? (mirrorPreference?.visible === false ? 'hidden' : 'mirror');
  }

  /** 功能：解析实时目录名称，不让属性查询阻塞离线清理。输入：完整设备状态帧；输出：仅发布仍有效的目录和选择。验证：tests/device-selection-sync.test.js。 */
  async applyTrackedDevices(devices: TrackedDevice[]): Promise<void> {
    this.trackedDevices = devices;
    if (this.deviceCatalogOwner) {
      this.deviceCatalogOwner = undefined;
      this.publishDeviceLoading();
    }
    const online = devices.filter(device => device.state === 'device');
    if (online.length) {
      await this.transitionCatalog(async () => {
        if (this.trackedDevices === devices && this.serial && !online.some(device => device.serial === this.serial)) {
          await this.applyDeviceCatalog(devices.filter(device => device.state !== 'device'));
        }
      });
    }
    if (this.trackedDevices !== devices) { return; }
    const resolved: Device[] = online.length ? await Promise.all(devices.map(device => device.state === 'device' ? resolveOnlineDevice(device) : device)) : devices;
    const changed = await this.transitionCatalog(async () => {
      if (this.trackedDevices !== devices) { return false; }
      const changed = await this.applyDeviceCatalog(resolved, () => this.trackedDevices === devices);
      if (changed && this.trackedDevices === devices) {
        this.mirrorController.setDeviceSkin(resolved.find(device => device.serial === this.serial)?.avdName);
      }
      return changed;
    });
    if (changed && this.trackedDevices === devices) { await this.resumeView(); }
  }

  /** 功能：按到达顺序处理设备目录和选择。输入：一次状态更新；输出：等待清理完成后的结果，后续操作不继承本次失败。验证：tests/device-selection-sync.test.js。 */
  private transitionCatalog<T>(update: () => Promise<T>): Promise<T> {
    const task = this.catalogTransition.then(update);
    this.catalogTransition = task.then(() => undefined, () => undefined);
    return task;
  }

  /** 功能：同步设备目录；输入完整查询或实时状态。输出：在线选择保持不变，否则先清理旧设备再选首台在线设备。验证：tests/device-selection-sync.test.js。 */
  private async applyDeviceCatalog(devices: Device[], valid: () => boolean = () => true): Promise<boolean> {
    const selected = devices.find(device => device.serial === this.serial && device.state === 'device') ?? devices.find(device => device.state === 'device');
    const previous = this.serial;
    this.catalogDevices = devices.map(device => ({ serial: device.serial,
      label: device.name || device.avdName || device.model?.replace(/_/g, ' ') || device.serial,
      state: device.state, physical: !device.serial.startsWith('emulator-') }));
    if (previous === selected?.serial) { this.publishCatalog(); return false; }
    if (previous) { await this.changeSelection(undefined); }
    if (selected && valid()) { await this.changeSelection(selected.serial); }
    return true;
  }

  /** 功能：向页面和公共目录订阅者发布当前设备状态。输入：宿主目录和串号；输出：真实在线串号及目录。验证：tests/device-selection-sync.test.js。 */
  private publishCatalog(): void {
    this.post({ type: 'devices', ...this.deviceCatalog() });
    this.notifyCatalog();
  }

  /** 功能：停止旧设备并同步新选择。输入：目标串号或空值；输出：投屏停止、设备快照、文件和进程连接清理以及 Logcat 同步。验证：tests/device-selection-sync.test.js。 */
  private async changeSelection(serial?: string): Promise<void> {
    if (this.serial === serial) { return; }
    this.serial = serial;
    this.mirrorController.resetMode();
    this.mirrorController.stop();
    this.mirrorController.setDeviceSkin();
    this.publishCatalog();
    await Promise.all([this.explorer?.setContext(undefined, false), this.selectionChanged?.(serial)]);
  }

  // 将构建状态交给当前 Webview；npm test build panel bridge 验证快照投递。
  publishBuildState(message: unknown) { this.post(message); }

  // 功能：读取设备面板和投屏工具栏所需的 SVG 图标，包含独立的设备重启图标。
  // 输入：扩展根目录下 media/scrcpy 的投屏图标及 media/icons 的共享图标。
  // 输出：以图标名为键的 SVG 文本，供 Webview 模板内联使用。
  // 验证：npm run typecheck，以及 npm test 中 tests/mirror-interaction.test.js 的重启按钮顺序、图标和事件回归。
  private icons(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of ['back', 'home', 'overview', 'power', 'restart-device', 'volume-up', 'volume-down', 'rotate', 'rotate-left', 'rotate-right']) {
      out[n] = fs.readFileSync(path.join(this.extPath, 'media', 'scrcpy', `${n}.svg`), 'utf8');
    }
    for (const n of ['screenshot', 'record', 'virtual-dark', 'virtual-light', 'physical-dark', 'physical-light', 'pair-over-wifi', 'debug-attach']) {
      out[n] = fs.readFileSync(path.join(this.extPath, 'media', 'icons', `${n}.svg`), 'utf8');
    }
    return out;
  }

  // 功能：安装视图消息和生命周期监听，生成带初始模式和投屏资源 URI 的页面。
  // 输入：VS Code Webview 视图；输出：资源接线、消息路由与销毁监听，忽略旧视图事件。
  // 验证：node --test tests/mirror-interaction.test.js tests/build-panel-ui.test.js tests/mirror-visibility.test.js。
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.file(path.join(this.extPath, 'media', 'codicons'));
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(path.join(this.extPath, 'media')), media, vscode.Uri.file(path.join(this.extPath, 'media', 'icons'))] };
    const art = (n: string) => view.webview.asWebviewUri(vscode.Uri.file(path.join(this.extPath, 'media', 'icons', n))).toString();
    const mirrorArt = (n: string) => view.webview.asWebviewUri(vscode.Uri.file(path.join(this.extPath, 'media', 'scrcpy', n))).toString();
    const icons = this.icons();
    const deviceSelector = fs.readFileSync(path.join(this.extPath, 'media', 'device-selector.html'), 'utf8')
      .replace(/\{\{([\w-]+)\}\}/g, (_, name) => icons[name]);
    view.webview.html = html(view.webview, view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'codicon.css')), icons, { deviceSelector, dark: mirrorArt('devices-lineup-dark.png'), light: mirrorArt('devices-lineup-light.png'), mirrorScript: mirrorArt('main.js'), mirrorStyle: mirrorArt('main.css'), selectorScript: art('../device-selector.js'), panel: art('../build-panel.js'), style: art('../build-panel.css'), dropdownStyle: art('../dropdowns.css'), mirrorVisible: this.mirrorVisible, deviceViewMode: this.deviceViewMode, processesScript: art('../device-processes/processes.js'), processesStyle: art('../device-processes/processes.css'), explorerScript: art('../device-explorer/main.js'), explorerStyle: art('../device-explorer/main.css') });
    view.webview.onDidReceiveMessage((m) => {
      if (this.view !== view) { return; }
      return this.onMessage(m).catch((e) => this.post({ type: 'error', text: e.message }));
    });
    view.onDidChangeVisibility(() => this.restart());
    view.onDidDispose(() => { if (this.view !== view) { return; } this.view = undefined; void this.dispose().catch(error => vscode.window.showErrorMessage(String(error))); });
  }

  /** 功能：读取 Device Tools 持有的公共快照；输出目录和选中串号，供 Profiler 同步；验证：device-selection-sync.test.js。 */
  deviceCatalog(): DeviceCatalog {
    const devices = this.catalogDevices;
    const serial = devices.some(device => device.serial === this.serial && device.state === 'device') ? this.serial : undefined;
    return { devices, serial, loading: !!this.deviceCatalogOwner };
  }

  /** 功能：订阅目录或选择变化；输入监听器；输出可释放订阅；验证：device-selection-sync.test.js。 */
  onDeviceCatalogChanged(listener: () => void): vscode.Disposable {
    this.catalogListeners.add(listener);
    return { dispose: () => { this.catalogListeners.delete(listener); } };
  }

  /** 功能：从其他面板手动刷新公用目录；输入无；输出设备状态和当前活动视图同步。验证：tests/device-selection-sync.test.js。 */
  async refreshDeviceCatalog(): Promise<void> { await this.refreshDevices(); await this.resumeView(); }

  /** 功能：向两套页面发布同一个宿主目录的加载状态；验证：tests/device-selection-sync.test.js、tests/profiler-ui.test.js。 */
  private publishDeviceLoading(): void {
    this.post({ type: 'deviceLoading', loading: !!this.deviceCatalogOwner });
    this.notifyCatalog();
  }

  /** 功能：发布目录变化；输入当前宿主目录状态；输出各视图通知；验证：device-selection-sync.test.js。 */
  private notifyCatalog(): void { for (const listener of this.catalogListeners) listener(); }

  // 输入设备或空值同步选择并通知 Logcat，不抢焦点；相同串号不重复启动。
  // 回归：npm test，tests/device-selection-sync.test.js 断言双向切换、空选择、隐藏及无回传循环。
  async select(d?: Pick<Device, 'serial'>) {
    const serial = d?.serial || undefined;
    const changed = await this.transitionCatalog(async () => {
      if (this.serial === serial) { return false; }
      await this.changeSelection(serial);
      return true;
    });
    if (changed) { await this.restart(); }
  }

  // 功能：从标题栏查询可用设备并恢复活动视图；输入无；输出设备及连接状态，失败交由命令入口报告。验证：tests/device-manager-ui.test.js。
  async refresh() { return this.restart(); }

  // 输入在线设备并聚焦镜像，选择变化时通知日志侧，等待连接结果；npm test 选择器与 device selection sync 断言同步和失败传播。
  async show(d?: Device) {
    await vscode.commands.executeCommand('android-ide.runningDevice.focus');
    if (d && d.serial !== this.serial) { return this.select(d); }
    this.post({ type: 'select', serial: this.serial });
    return this.restart();
  }

  private post(m: unknown) { this.view?.webview.postMessage(m); }

  // 功能：响应设备管理器的查询和停止命令，由投屏控制器读取或释放活动会话。
  // 验证：node --test tests/mirror-visibility.test.js tests/view-idle.test.js。
  mirroredSerial(): string | undefined { return this.mirrorController.mirroredSerial(); }
  stopMirroring(): void { this.mirrorController.stopMirroring(); }

  // 功能：转发设备工具中的截图与录屏命令，输入为目标设备串号。
  // 验证：node --test tests/mirror-interaction.test.js。
  screenshot(serial: string): Promise<void> { return this.mirrorController.screenshot(serial); }
  toggleRecording(serial: string): Promise<void> { return this.mirrorController.toggleRecording(serial); }

  // 提供方销毁立即关闭投屏并等待创建任务结束，清理Explorer所有闲置会话；view-idle与activate回归验证全资源回收。
  async dispose(): Promise<void> {
    this.view = undefined; this.mirrorController.stop();
    const results = await Promise.allSettled([...this.mirrorController.releaseTasks(), this.explorer?.setContext(undefined, false)]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) { throw new AggregateError(failures.map(result => result.reason), 'Device view cleanup failed'); }
  }

  /** 功能：依据当前设备和视图同步连接；输入可选重启所有权；输出活动资源或闲置，失权后停止。验证：tests/view-idle.test.js、tests/device-selection-sync.test.js。 */
  private async resumeView(owns?: () => boolean): Promise<void> {
    if (owns && !owns()) { return; }
    if (!this.view?.visible) {
      this.mirrorController.idleMirror();
      await this.explorer?.setContext(this.serial, false);
      return;
    }
    this.mirrorController.stopIfDeviceChanged();
    await this.explorer?.setContext(this.serial, this.deviceViewMode === 'explorer' || this.deviceViewMode === 'processes', this.deviceViewMode === 'processes' ? 'processes' : 'files');
    if (owns && !owns()) { return; }
    if (!this.serial || !this.mirrorVisible || !this.view?.visible) { this.mirrorController.idleMirror(); return; }
    await this.mirrorController.ensureConnected(owns);
  }

  /** 功能：可见时查询设备并同步活动视图。输入可选重启所有权；输出连接状态，隐藏时不查询。验证：tests/view-idle.test.js、tests/mirror-interaction.test.js。 */
  private async restart(owns?: () => boolean): Promise<void> {
    if (owns && !owns()) { return; }
    if (this.view?.visible) { await this.refreshDevices(owns); }
    await this.resumeView(owns);
  }

  // 用户按钮先保存配置，失败不改变显示状态；npm test mirror preference 回归断言持久化、幂等和失败传播。
  private async setMirrorVisible(visible: boolean): Promise<void> {
    if (this.mirrorVisible !== visible) { await this.mirrorPreference?.save(visible); }
    await this.applyMirrorVisibility(visible);
  }

  // 应用设置页或按钮状态，不重复写回配置；npm test mirror preference/visibility 回归断言实时同步、停止与恢复。
  async applyMirrorVisibility(visible: boolean): Promise<void> {
    return this.applyDeviceViewMode(visible ? 'mirror' : 'hidden');
  }

  // 唯一显示模式互斥，非活动连接保留60秒，切回先检查真实状态；view-idle/device-view-mode回归覆盖复用、超时及保存失败。
  async applyDeviceViewMode(mode: DeviceViewMode): Promise<void> {
    if (!['mirror', 'explorer', 'processes', 'hidden'].includes(mode)) { throw new Error('Invalid device view mode'); }
    const changed = this.deviceViewMode !== mode;
    this.deviceViewMode = mode;
    this.postViewMode();
    if (!changed && mode !== 'mirror') { return; }
    if (mode !== 'mirror') { this.mirrorController.idleMirror(); }
    await this.explorer?.setContext(this.serial, (mode === 'explorer' || mode === 'processes') && !!this.view?.visible, mode === 'processes' ? 'processes' : 'files');
    if (mode === 'mirror') { await this.restart(); }
  }

  // 旧消息同时携带四态值，前端监听注册后可恢复选中状态；tests/device-view-mode.test.js 验证握手。
  private postViewMode(): void {
    this.post({ type: 'deviceViewMode', mode: this.deviceViewMode });
    this.post({ type: 'mirrorVisibility', visible: this.mirrorVisible, mode: this.deviceViewMode });
  }

  // 用户动作保存成功后才更新状态，失败不伪装成功；tests/device-view-mode.test.js 断言保存拒绝与重启恢复。
  private async setDeviceViewMode(mode: DeviceViewMode): Promise<void> {
    if (!['mirror', 'explorer', 'processes', 'hidden'].includes(mode)) { throw new Error('Invalid device view mode'); }
    if (mode !== this.deviceViewMode) {
      if (this.mirrorPreference?.saveMode) { await this.mirrorPreference.saveMode(mode); }
      else { await this.mirrorPreference?.save(mode === 'mirror'); }
    }
    await this.applyDeviceViewMode(mode);
  }

  // 功能：查询设备目录并同步选择，异步查询后检查重启操作的所有权。
  // 输入：可选有效性检查，重启恢复时绑定原设备和连接。
  // 输出：有效时发布设备快照和皮肤，失权时不修改设备状态。
  // 验证：node --test tests/view-idle.test.js tests/device-selection-sync.test.js。
  private async refreshDevices(valid: () => boolean = () => true) {
    const catalog = {};
    this.deviceCatalogOwner = catalog;
    this.publishDeviceLoading();
    try {
      const devs = await listDevices();
      await this.transitionCatalog(async () => {
        if (this.deviceCatalogOwner !== catalog || !valid()) { return; }
        await this.applyDeviceCatalog(devs, () => this.deviceCatalogOwner === catalog && valid());
        if (this.deviceCatalogOwner === catalog && valid()) {
          this.mirrorController.setDeviceSkin(devs.find(device => device.serial === this.serial)?.avdName);
        }
      });
    } finally {
      if (this.deviceCatalogOwner === catalog) {
        this.deviceCatalogOwner = undefined;
        this.publishDeviceLoading();
      }
    }
  }

  // 功能：处理共享视图消息，其他输入交给投屏控制器；错误由当前视图消息入口报告。
  // 回归：npm test，无设备/三种模式/失败均由 tests/mirror-interaction.test.js 断言。
  // 处理下拉切换和空态入口；npm test 的下拉回归断言设备选择消息及 openDM 委托。
  // 配置握手/保存回归见 mirror preference；设备展开走幂等恢复，刷新目录但不重启在线投屏。
  // npm test 的 device-selection-sync.test.js 严格断言展开查询次数、默认/断开选择、双向同步及无设备日志入口。
  // 分派设备与构建入口；错误行的 edit config 只调用固定设置命令，忽略消息中的命令或路径。
  // 验证：node --test tests/build-panel-ui.test.js 的桥接用例。
  private async onMessage(m: any) {
    const s = this.serial;
    switch (m.type) {
      case 'buildPanel': if (this.buildAction) { return this.buildAction(m, s); } return;
      case 'editGradleConfig': return vscode.commands.executeCommand('android-ide.gradleSetting');
      case 'pairDevice': return vscode.commands.executeCommand('android-ide.pairDevice');
      case 'explorer': if (!this.explorer) { throw new Error('Device Explorer is unavailable'); } return this.explorer.handle(m);
      case 'setDeviceViewMode': return this.setDeviceViewMode(m.mode);
      case 'getMirrorVisibility': this.postViewMode(); return;
      case 'setMirrorVisibility':
        if (typeof m.visible !== 'boolean') { throw new Error('Invalid mirror visibility'); }
        return this.setMirrorVisible(m.visible);
      case 'ready':
        this.post({ type: 'devices', ...this.deviceCatalog() });
        this.postViewMode(); this.mirrorController.syncRecording(); return this.restart();
      case 'discoverDevices': return this.restart();
      case 'select': return this.select(m.serial ? { serial: m.serial } : undefined);
      case 'refresh': this.mirrorController.resetMode(); return this.restart();
      case 'ext': if (s) { vscode.commands.executeCommand('android-ide.extendedControls', { serial: s }); } return;
      case 'logcat': return vscode.commands.executeCommand('android-ide.showLogcat', s ? { serial: s } : undefined);
      case 'openDM': vscode.commands.executeCommand('android-ide.addDevice'); return;
      default: return this.mirrorController.handle(m);
    }
  }
}

// 生成投屏页面：工具栏与画面共用宽度，组内紧凑、组间分隔且首尾贴边，三键导航等宽紧贴画面，图标始终按投屏宽度比例缩放，上下各留白 4px，首帧前显示黑色加载占位；npm test 的 mirror layout/navigation 回归断言结构、尺寸和按键。
// 生成当前设备名称和全设备下拉 UI；npm test 的 DOM 回归执行 renderDevices 并断言状态、禁用项和空态。
// 输入资源和模式，在设备选择框后输出投屏/Explorer/Processes图标组，不生成Wi-Fi按钮；build-panel-ui与device-view-mode回归验证同排顺序、移除绑定与四态恢复。
// 输入资源和 mirrorVisible 配置，输出含初始 mirror-hidden/data-mirror-visible 的页面；npm test build panel initial mirror state 与 bridge 回归验证初始状态和资源传递。
// 共享下拉资源随页面生成；npm test 的 dropdown 接线断言及 LOGCAT_BROWSER=1 dropdown 回归验证图标、主题和原生选择。
// 功能：生成设备面板及共享构建栏，投屏电源和重启图标共用尺寸，重启采用红色八向圆头短线。
// 输入：Webview、图标及页面资源；前置条件是资源 URI 与设备视图模式已准备完成。
// 输出：页面 HTML；Gradle Project 与 Variant 使用同款原生弹窗选择器并在构建卡片内上下排列，Project 右侧提供 Clean Project，Variant 右侧保留四个运行按钮。
// 验证：node --test tests/build-panel-ui.test.js tests/removed-features.test.js；LOGCAT_BROWSER=1 node --test --test-name-pattern="Device Tools run mode" tests/logcat-browser.test.js。
function html(webview: vscode.Webview, codicons: vscode.Uri, icons: Record<string, string>, art: { dark: string; light: string; mirrorScript: string; mirrorStyle: string; selectorScript: string; deviceSelector: string; panel: string; style: string; mirrorVisible: boolean; deviceViewMode: DeviceViewMode; processesScript: string; processesStyle: string; explorerScript: string; explorerStyle: string; dropdownStyle: string; }) {
  return /* html */ `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${webview.cspSource}; style-src 'unsafe-inline' ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'unsafe-inline' ${webview.cspSource};">
<link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${art.processesStyle}"><style>
body{margin:0;padding:0;gap:0;font-family:var(--vscode-font-family);color:var(--vscode-foreground);display:flex;flex-direction:column;align-items:center;gap:0;height:100vh;box-sizing:border-box}
#tabs{display:flex;flex:none;width:100%;padding:6px 8px;border-bottom:1px solid var(--vscode-panel-border,#444);box-sizing:border-box}
.dk,.lt{display:none}body:not(.vscode-light) .dk{display:flex}body.vscode-light .lt{display:flex}
</style><link rel="stylesheet" href="${art.mirrorStyle}"><link rel="stylesheet" href="${art.style}"><link rel="stylesheet" href="${art.explorerStyle}"><link rel="stylesheet" href="${art.dropdownStyle}"></head><body class="empty${art.mirrorVisible ? '' : ' mirror-hidden'}" data-mirror-visible="${art.mirrorVisible}" data-device-view-mode="${art.deviceViewMode}">
<div id="tabs" aria-label="Android run configuration">
<div class="build-surface">
<div class="build-target-toolbar"><div class="build-selection-column"><div class="build-project-line"><div class="build-project-row"><i class="codicon codicon-project" aria-hidden="true"></i><div class="build-project-control"><select id="build-project" aria-label="Gradle project" title="Gradle project"><button type="button"><selectedcontent></selectedcontent><i id="build-project-loading" class="codicon codicon-loading codicon-modifier-spin build-loading" aria-label="Loading Gradle projects" hidden></i></button><option value="">No Gradle project</option></select></div><small id="build-root-count">0 Gradle roots</small></div><button id="build-clean-project" type="button" title="Clean Project" aria-label="Clean Project"><i class="codicon codicon-trashcan" aria-hidden="true"></i></button></div>
<div class="build-target-line"><div class="build-target-row"><i class="codicon codicon-package" aria-hidden="true"></i><div class="build-target-control"><select id="build-target" aria-label="Module and build variant" title="Module and build variant"><button type="button"><selectedcontent></selectedcontent><i id="build-target-loading" class="codicon codicon-loading codicon-modifier-spin build-loading" aria-label="Loading Android variants" hidden></i></button><option value="">No Android variants</option></select></div></div><div class="build-debug-controls" role="group" aria-label="Android run and debug"><button id="build-run" title="运行" aria-label="运行"><i id="build-run-icon" class="codicon codicon-play"></i></button><button id="build-debug-launch" title="Debug Launch" aria-label="Debug Launch"><i id="build-debug-launch-icon" class="codicon codicon-debug"></i></button><button id="build-debug-attach" title="Debug Attach" aria-label="Debug Attach"><span id="build-debug-attach-image" class="build-debug-attach-image" aria-hidden="true">${icons['debug-attach']}</span></button><button id="build-stop" title="停止" aria-label="停止"><i class="codicon codicon-debug-stop"></i></button></div></div>
<div class="build-device-row">${art.deviceSelector}<div class="build-view-modes" role="group" aria-label="Device view"><button id="build-mirror" title="Show mirroring" aria-label="Show mirroring" aria-pressed="false"><i class="codicon codicon-device-desktop"></i></button><button id="build-explorer" title="Show Device Explorer" aria-label="Show Device Explorer" aria-pressed="false"><i class="codicon codicon-folder-opened"></i></button><button id="build-processes" title="Show Processes" aria-label="Show Processes" aria-pressed="false"><i class="codicon codicon-server-process"></i></button></div></div>
<div class="build-status"><i id="build-progress" class="codicon" aria-hidden="true"></i><span id="build-status" role="status" aria-live="polite">No Gradle project</span><button id="build-edit-config" type="button" title="Edit Gradle JDK configuration" hidden>edit config</button></div>
</div></div>
</div>
</div>
<section id="device-explorer" hidden></section>
<div id="menu"><div id="m-frame">Show Device Frame</div><div id="m-ext">Extended Controls</div><div id="m-log">Show Logcat</div></div>
<div id="empty"><img class="dk" src="${art.dark}" alt=""><img class="lt" src="${art.light}" alt="">
<div>To mirror a physical device, connect it via USB cable or over Wi-Fi.<br>To launch a virtual device, start one from <a id="open-dm">Select Device</a>.</div></div>
<div id="wrap"><div id="stage"><div id="bar"><div class="tool-group" role="group" aria-label="Power and restart">
<button data-k="26" title="Power">${icons['power']}</button>
<button id="ref" title="Restart device" aria-label="Restart device">${icons['restart-device']}</button>
</div><span class="sep" aria-hidden="true"></span><div class="tool-group" role="group" aria-label="Volume">
<button data-k="24" title="Volume up">${icons['volume-up']}</button>
<button data-k="25" title="Volume down">${icons['volume-down']}</button>
</div><span class="sep" aria-hidden="true"></span><div class="tool-group" role="group" aria-label="Rotation">
<button id="rotl" title="Rotate left">${icons['rotate-left']}</button>
<button id="rotr" title="Rotate right">${icons['rotate-right']}</button>
</div><span class="sep" aria-hidden="true"></span><div class="tool-group" role="group" aria-label="Capture">
<button id="shot" title="Take screenshot">${icons['screenshot']}</button>
<button id="rec" title="Record screen" aria-label="Record screen"><span id="rec-icon">${icons['record']}</span><span id="rec-timer" hidden>0:00</span></button>
</div><div class="tool-group" role="group" aria-label="Device tools">
<button id="more" title="More"><i class="codicon codicon-kebab-vertical"></i></button></div></div>
<div id="frame" data-state="loading"><div id="placeholder" role="status" aria-live="polite"><i class="codicon codicon-loading codicon-modifier-spin" aria-hidden="true"></i><span id="placeholder-text">正在加载...</span></div><img id="screen" tabindex="0" draggable="false"><canvas id="cv" tabindex="0"></canvas><img id="bk" draggable="false" alt=""><img id="fg" draggable="false" alt=""></div><div id="navigation" role="group" aria-label="Android navigation">
<button data-k="4" title="Back" aria-label="Back">${icons['back']}</button>
<button data-k="3" title="Home" aria-label="Home">${icons['home']}</button>
<button data-k="187" title="Overview" aria-label="Overview">${icons['overview']}</button>
</div></div></div><div id="status"><div id="msg">No device</div></div>
<script src="${art.selectorScript}"></script><script src="${art.mirrorScript}"></script><script src="${art.panel}"></script><script>initBuildPanel(send);</script><script src="${art.processesScript}"></script><script src="${art.explorerScript}"></script></body></html>`;
}
