import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { ChildProcess, spawn } from 'child_process';
import { adb, sdkRoot, adbPath, nativeScrcpyPath, grpcPortFor, grpcTokenFor, listDevices, runBuffer } from '../sdk';
import { EmulatorSession, grpcSupported } from './emulatorGrpc';
import { NativeScrcpySession, ScrcpySession, bundledJar } from './scrcpy';
import { Skin, skinForAvd } from './skin';
import { captureDirectory, copyCapture } from './captureClipboard';

type Mode = 'emulator' | 'scrcpy' | 'screencap';
type TouchInput = { action: number; points: readonly { id: number; x: number; y: number }[]; w: number; h: number };
interface MirrorHost {
  getView(): vscode.WebviewView | undefined;
  getSerial(): string | undefined;
  isMirrorVisible(): boolean;
  restart(owns?: () => boolean): Promise<void>;
  refreshDevices(): Promise<void>;
}

// 功能：持有投屏会话、帧确认和设备操作；共享设备选择与显示模式由宿主管理。
// 验证：node --test tests/view-idle.test.js tests/mirror-interaction.test.js。
export class MirrorController {
  private forced?: Mode; // 记录现有传输切换目标。
  private session?: ScrcpySession;
  private nativeSession?: NativeScrcpySession;
  private emu?: EmulatorSession;
  private inflight = false;
  private videoAck?: (error?: Error) => void;
  private pending?: { w: number; h: number; data: Uint8Array };
  private viewport = { w: 1080, h: 2200 };
  private mirrorConnection?: { serial: string; controller: AbortController; starting?: Promise<void> };
  private rebootOwner?: { serial: string; connection?: { serial: string; controller: AbortController; starting?: Promise<void> }; released: boolean };
  private mirrorIdle?: NodeJS.Timeout;
  private readonly mirrorStarts = new Set<Promise<void>>();
  private readonly mirrorReleases = new Set<Promise<void>>();
  private capturing = false;
  private continuousCapture = false;
  private loop?: NodeJS.Timeout;
  private size = { w: 0, h: 0 };
  private skin?: Skin;

  private rec?: { proc: ChildProcess; serial: string; stopping: boolean; startedAt: number };

  // 功能：绑定扩展路径、原生窗口配置及宿主状态读取，不在构造阶段连接设备。
  // 验证：node --test tests/view-idle.test.js tests/mirror-visibility.test.js。
  constructor(private readonly extPath: string, private readonly nativeMirror: boolean, private readonly host: MirrorHost) {}

  // 功能：实时读取宿主的视图、串号和可见性，不保存第二份状态。
  private get view() { return this.host.getView(); }
  private get serial() { return this.host.getSerial(); }
  private get mirrorVisible() { return this.host.isMirrorVisible(); }

  // 功能：在设备切换或手动刷新时清除当前的传输选择。
  // 验证：node --test tests/view-idle.test.js tests/device-selection-sync.test.js。
  resetMode(): void { this.forced = undefined; }

  // 功能：串号与当前会话不同时停止旧会话。
  // 验证：node --test tests/view-idle.test.js tests/device-selection-sync.test.js。
  stopIfDeviceChanged(): void {
    if (this.mirrorConnection && this.mirrorConnection.serial !== this.serial) { this.stop(); }
  }

  // 功能：返回销毁时应等待的启动及释放任务快照。
  // 验证：node --test tests/view-idle.test.js。
  releaseTasks(): Promise<void>[] { return [...this.mirrorStarts, ...this.mirrorReleases]; }

  /**
   * 功能：启动或停止录屏，并在停止后让用户选择复制、保存或取消。
   * 输入：目标设备串号；设备必须仍可由 ADB 访问，停止时复用当前录屏所有者。
   * 输出：发送按钮计时状态，按选择导出 MP4 文件；取消不拉取、不写盘。
   * 验证：node --test tests/mirror-recording-export.test.js tests/mirror-interaction.test.js。
   */
  async toggleRecording(serial: string) {
    if (this.rec) {
      const recording = this.rec;
      if (recording.stopping) { return; }
      recording.stopping = true;
      try {
        await adb(recording.serial, 'shell', 'pkill', '-2', 'screenrecord').catch(() => adb(recording.serial, 'shell', 'killall', '-2', 'screenrecord'));
      } catch (error) {
        recording.stopping = false;
        throw error;
      }
      return;
    }
    const remote = `/sdcard/vscode-rec-${Date.now()}.mp4`;
    const proc = spawn(adbPath(), ['-s', serial, 'shell', 'screenrecord', '--bit-rate', '8000000', '--time-limit', '180', remote], { env: { ...process.env, ANDROID_HOME: sdkRoot() } });
    this.rec = { proc, serial, stopping: false, startedAt: Date.now() };
    this.syncRecording();
    proc.on('error', (error) => {
      if (this.rec?.proc !== proc) { return; }
      this.rec = undefined;
      this.post({ type: 'recording', on: false });
      vscode.window.showErrorMessage(`Screen recording failed: ${error.message}`);
    });
    proc.on('exit', (code, signal) => {
      if (this.rec?.proc !== proc) { return; }
      this.rec = undefined;
      this.syncRecording();
      void this.finishRecording(serial, remote, code, signal).catch(error => {
        void vscode.window.showErrorMessage(`Screen recording failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
  }

  /**
   * 功能：同步当前录屏的原始开始时间，供初次显示和 Webview 重建使用。
   * 输出：当前录制状态及开始时间；没有活动录制时发送停止状态。
   * 验证：node --test tests/mirror-recording-export.test.js tests/mirror-interaction.test.js。
   */
  syncRecording(): void {
    this.post(this.rec ? { type: 'recording', on: true, startedAt: this.rec.startedAt } : { type: 'recording', on: false });
  }

  /**
   * 功能：录屏进程成功退出后按用户选择导出，结束后清理原设备上的文件。
   * 输入：结束会话的串号、设备文件路径和退出状态；取消不拉取，复制成功保留供粘贴的本机文件。
   * 输出：完成选择并清理未发布的本机产物；失败向调用方报告。
   * 验证：node --test tests/mirror-recording-export.test.js。
   */
  private async finishRecording(serial: string, remote: string, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    try {
      if (code !== 0) { throw new Error(`screenrecord exited (${code ?? signal ?? 'unknown'})`); }
      const choice = await this.exportChoice('Recording complete', 'MP4 file');
      if (!choice) { return; }
      const name = path.basename(remote);
      const uri = choice === 'save' ? await vscode.window.showSaveDialog({ filters: { MP4: ['mp4'] }, defaultUri: vscode.Uri.file(path.join(os.homedir(), name)), title: 'Save Recording' }) : undefined;
      if (choice === 'save' && !uri) { return; }
      if (choice === 'copy') { this.requireLocalClipboard(); }
      const dir = await captureDirectory();
      let keep = false;
      try {
        const file = path.join(dir, name);
        await adb(serial, 'pull', remote, file);
        if (!(await fs.promises.stat(file)).size) { throw new Error('The recording file is empty.'); }
        if (uri) { await vscode.workspace.fs.copy(vscode.Uri.file(file), uri, { overwrite: true }); }
        else {
          await copyCapture(file, 'mp4');
          keep = true;
        }
      } finally { if (!keep) { await fs.promises.rm(dir, { recursive: true, force: true }); } }
    } finally {
      await adb(serial, 'shell', 'rm', '-f', remote).catch(error => console.warn('Failed to remove device recording:', error));
    }
  }

  /**
   * 功能：显示截图或录音的导出选择。
   * 输入：产物名称和类型；Esc、关闭和“取消”都返回 undefined。
   * 输出：copy、save 或 undefined。
   * 验证：node --test tests/mirror-screenshot-export.test.js tests/mirror-recording-export.test.js。
   */
  private async exportChoice(title: string, detail: string): Promise<'copy' | 'save' | undefined> {
    const copy = 'Copy to Clipboard';
    const save = 'Save to Local';
    const choice = await vscode.window.showInformationMessage(`${title}: ${detail}`, { modal: true, detail: 'Choose how to export the capture.' },
      { title: copy }, { title: save }, { title: 'Cancel', isCloseAffordance: true });
    return choice?.title === copy ? 'copy' : choice?.title === save ? 'save' : undefined;
  }

  /**
   * 功能：确认导出会写入当前桌面的剪贴板，而不是远程扩展宿主的剪贴板。
   * 输出：不支持的宿主抛出明确错误；保存和取消不受影响。
   * 验证：node --test tests/mirror-recording-export.test.js tests/mirror-screenshot-export.test.js。
   */
  private requireLocalClipboard(): void {
    if (vscode.env.remoteName || process.platform !== 'win32') {
      throw new Error('Copy to Clipboard is only available in a local Windows session.');
    }
  }

  mirroredSerial(): string | undefined {
    return this.mirrorVisible && this.view?.visible && (this.nativeSession || this.session || this.emu || this.loop) ? this.serial : undefined;
  }

  stopMirroring() {
    this.stop();
    this.post({ type: 'error', text: 'Mirroring stopped. Select a device or refresh to resume.' });
  }

  private post(m: unknown) { this.view?.webview.postMessage(m); }

  // 功能：停止当前投屏连接并取消其异步重启操作。
  // 输入：preserveReboot 仅供已确认所有权的重启流程释放原连接时使用。
  // 输出：回收传输、帧队列和计时器；其他停止路径使旧重启任务失效。
  // 验证：node --test tests/view-idle.test.js tests/mirror-interaction.test.js。
  stop(preserveReboot = false) {
    this.cancelMirrorIdle();
    this.mirrorConnection?.controller.abort(new Error('Mirroring connection closed')); this.mirrorConnection = undefined;
    if (this.rebootOwner && !preserveReboot) { this.rebootOwner.released = true; this.rebootOwner = undefined; }
    if (this.loop) { clearInterval(this.loop); this.loop = undefined; }
    this.continuousCapture = false;
    const nativeSession = this.nativeSession; this.nativeSession = undefined; nativeSession?.stop();
    const session = this.session, emu = this.emu; this.session = undefined; this.emu = undefined;
    this.trackMirrorRelease(session?.stop()); emu?.stop(); this.pending = undefined; this.inflight = false;
    const acknowledgeVideo = this.videoAck; this.videoAck = undefined; acknowledgeVideo?.(new Error('Video stream stopped'));
  }

  // 异步forward清理由提供方持有并报告失败，销毁等待它结束；view-idle回归验证释放任务不遗留。
  private trackMirrorRelease(task: Promise<void> | undefined | void): void {
    if (!task) { return; } this.mirrorReleases.add(task);
    void task.then(() => { this.mirrorReleases.delete(task); }, error => { this.mirrorReleases.delete(task); vscode.window.showErrorMessage(String(error)); });
  }

  // 只在首次切出时安排60秒断开，反复切其他视图不重置期限；view-idle回归精确验证59999/60000ms边界。
  idleMirror(): void {
    if (this.mirrorIdle || !(this.mirrorConnection || this.nativeSession || this.session || this.emu || this.loop || this.continuousCapture)) { return; }
    this.mirrorIdle = setTimeout(() => { this.mirrorIdle = undefined; if (!this.mirrorVisible || !this.view?.visible) { this.stop(); this.post({ type: 'loading' }); } }, 60000);
    this.mirrorIdle.unref?.();
  }

  // 切回活动投屏会撤销闲置释放，不重建已连接/正在创建的资源；view-idle回归验证提前返回后旧期限失效。
  private cancelMirrorIdle(): void { if (this.mirrorIdle) { clearTimeout(this.mirrorIdle); this.mirrorIdle = undefined; } }

  // 连接状态来自实际会话/截图循环，关闭过的对象不能被当作已连接；view-idle回归验证异常关闭后的重连。
  private mirrorConnected(): boolean { return !!(this.nativeSession?.connected || this.session?.connected || this.emu?.connected || this.loop || this.continuousCapture); }

  // 功能：复用或启动当前投屏会话；调用时宿主已确认视图可见。
  // 输入：可选的设备重启归属检查；输出：当前会话启动完成或失权后停止。
  // 验证：node --test tests/view-idle.test.js tests/mirror-interaction.test.js。
  async ensureConnected(owns?: () => boolean) {
    const valid = owns ?? (() => true);
    this.cancelMirrorIdle();
    const current = this.mirrorConnection;
    if (current?.starting) { await current.starting; return; }
    if (current && !current.controller.signal.aborted && this.mirrorConnected()) {
      if (this.continuousCapture && !this.capturing) { void this.capture(true); }
      this.flush(); return;
    }
    this.stop(!!owns);
    if (this.mirrorStarts.size) { await Promise.allSettled([...this.mirrorStarts]); }
    if (!valid() || !this.serial || !this.mirrorVisible || !this.view?.visible) { return; }
    const resumed = this.mirrorConnection;
    if (resumed?.starting) { await resumed.starting; return; }
    if (resumed && !resumed.controller.signal.aborted && this.mirrorConnected()) { return; }
    const connection = { serial: this.serial, controller: new AbortController(), starting: undefined as Promise<void> | undefined };
    this.mirrorConnection = connection;
    const task = this.connectMirror(connection); connection.starting = task; this.mirrorStarts.add(task);
    try { await task; } finally { connection.starting = undefined; this.mirrorStarts.delete(task); }
  }

  // 创建任务只有一个真实所有者，快速切回共用它，不使用代次标记；view-idle回归验证并发ready/切换零重复start。
  private async connectMirror(connection: { serial: string; controller: AbortController }): Promise<void> {
    connection.controller.signal.throwIfAborted();
    if (this.nativeMirror) { await this.startNativeScrcpy(connection.serial); return; }
    const mode = this.pickMode(connection.serial);
    if (mode === 'emulator') { await this.startEmulator(connection.serial); }
    else { await this.startScrcpy(); }
  }

  // 启动独立原生scrcpy窗口，视频解码和渲染完全脱离VS Code；失败直接报告，不回退到高延迟Webview链路。
  private async startNativeScrcpy(serial: string): Promise<void> {
    const connection = this.mirrorConnection; if (!connection) { throw new Error('Mirror connection owner is missing'); }
    const session = new NativeScrcpySession(serial, {
      onClose: (reason) => {
        if (connection.controller.signal.aborted || this.nativeSession !== session) { return; }
        this.nativeSession = undefined;
        if (reason) { this.post({ type: 'error', text: `Native scrcpy stopped: ${reason}` }); }
      },
    }, nativeScrcpyPath());
    this.nativeSession = session;
    try {
      await session.start();
    } catch (error: any) {
      if (!connection.controller.signal.aborted) {
        this.nativeSession = undefined;
        session.stop();
        this.post({ type: 'error', text: `Native scrcpy could not start: ${error.message}` });
      }
    }
  }

  private pickMode(serial: string): Mode {
    const order: Mode[] = ['emulator', 'scrcpy'];
    const usable = (m: Mode) => m === 'scrcpy' || (grpcSupported() && grpcPortFor(serial) !== undefined);
    const start = this.forced ? order.indexOf(this.forced) : 0;
    return order.slice(start).find(usable)!;
  }

  // gRPC会话回调绑定实际AbortSignal所有者，不用代次过滤；view-idle回归验证创建/断线/重入及失效后无帧。
  private async startEmulator(serial: string) {
    const connection = this.mirrorConnection; if (!connection) { throw new Error('Mirror connection owner is missing'); }
    this.post({ type: 'mode', mode: 'emulator' });
    const emu = new EmulatorSession(grpcPortFor(serial)!, {
      onFrame: (f) => {
        if (connection.controller.signal.aborted) { return; }
        this.pending = { w: f.w, h: f.h, data: new Uint8Array(f.rgba.buffer, f.rgba.byteOffset, f.rgba.length) };
        this.flush();
      },
      onClose: (reason) => {
        if (connection.controller.signal.aborted) { return; }
        this.emu = undefined;
        if (reason) { this.fallback('scrcpy', `Emulator stream stopped (${reason}); switching to scrcpy`); }
      },
    }, this.viewport, grpcTokenFor(serial));
    this.emu = emu;
    try { await emu.start(); } catch (e: any) {
      if (!connection.controller.signal.aborted) { this.fallback('scrcpy', `Emulator gRPC failed (${e.message}); switching to scrcpy`); }
    }
  }

  // Only one frame in flight: the webview acks each frame, newer frames replace the pending one.
  private flush() {
    if (!this.mirrorVisible || !this.view?.visible || this.inflight || !this.pending) { return; }
    const f = this.pending;
    this.pending = undefined;
    this.inflight = true;
    this.post({ type: 'rgba', ...f });
  }

  // 功能：启动当前连接的 scrcpy 会话，并为每个完整视频包等待 Webview 消费确认。
  // 输入：当前设备连接，以及按编码顺序收到的配置包、关键帧和增量帧。
  // 输出：保持视频包顺序，不覆盖或跳过增量帧；Webview 确认后才允许 socket 读取下一个包。
  // 验证：node --test tests/mirror-interaction.test.js tests/view-idle.test.js。
  private async startScrcpy() {
    const connection = this.mirrorConnection; if (!connection) { throw new Error('Mirror connection owner is missing'); }
    const serial = this.serial!;
    this.post({ type: 'mode', mode: 'scrcpy' });
    const maxSize = Math.min(1280, Math.max(200, Math.max(this.viewport.w, this.viewport.h)));
    const session = new ScrcpySession(serial, bundledJar(this.extPath), {
      onPacket: (kind, data) => {
        if (connection.controller.signal.aborted || !this.view) { return; }
        return new Promise<void>((resolve, reject) => {
          let settled = false;
          const settle = (error?: Error) => {
            if (settled) { return; }
            settled = true;
            if (this.videoAck === settle) { this.videoAck = undefined; }
            error ? reject(error) : resolve();
          };
          this.videoAck = settle;
          try {
            const sent = this.view?.webview.postMessage({ type: 'video', kind, data: new Uint8Array(data) });
            if (sent && typeof (sent as PromiseLike<boolean>).then === 'function') {
              void sent.then(undefined, error => settle(error instanceof Error ? error : new Error(String(error))));
            }
          } catch (error) {
            settle(error instanceof Error ? error : new Error(String(error)));
          }
        });
      },

      onClose: (reason) => {
        const acknowledgeVideo = this.videoAck; this.videoAck = undefined; acknowledgeVideo?.(new Error(reason || 'Video stream closed'));
        if (connection.controller.signal.aborted) { return; }
        this.session = undefined; this.trackMirrorRelease(session.stop());
        if (reason) { this.post({ type: 'error', text: `Stream stopped: ${reason}` }); }
      },
    }, maxSize);
    this.session = session;
    try {
      await session.start();
    } catch (e: any) {
      if (connection.controller.signal.aborted) { if (e.name !== 'AbortError') { vscode.window.showErrorMessage(String(e)); } return; }
      this.stop();
      this.post({ type: 'error', text: `Scrcpy stream failed: ${e.message}. Refresh to retry.` });
    }
  }

  private fallback(mode: Mode, reason: string) {
    this.stop();
    this.forced = mode;
    // 回退成功后由 mode=screencap 重新进入加载态；不要把启动诊断再次覆盖到投屏画面。
    if (this.mirrorVisible && this.view?.visible) { void this.host.restart().catch(error => this.post({ type: 'error', text: String(error) })); }
  }

  // 进入截图回退时立即采集；间隔为0时上一帧完成后马上采集下一帧，隐藏期间保留连接归属，否则按配置周期采集。配置前缀回归验证首帧和周期回调。
  private startScreencap() {
    this.post({ type: 'mode', mode: 'screencap' });
    const every = vscode.workspace.getConfiguration('android-ide').get<number>('mirrorIntervalMs', 0);
    const continuous = every <= 0;
    this.continuousCapture = continuous;
    void this.capture(continuous);
    if (!continuous) { this.loop = setInterval(() => { void this.capture(); }, every); }
  }

  // 功能：为选中的 AVD 加载边框并通知投屏页面；无 AVD 时清除边框。
  // 验证：node --test tests/mirror-interaction.test.js tests/device-selection-sync.test.js。
  setDeviceSkin(avdName?: string): void {
    this.skin = skinForAvd(avdName);
    this.post({ type: 'skin', skin: this.skin ? this.skinPayload(this.skin) : null });
  }

  private skinPayload(k: Skin) {
    const url = (f?: string) => (f ? `data:image/${path.extname(f).slice(1)};base64,${fs.readFileSync(f).toString('base64')}` : '');
    return { back: url(k.back), mask: url(k.mask), lw: k.lw, lh: k.lh, dx: k.dx, dy: k.dy, dw: k.dw, dh: k.dh, radius: k.radius };
  }

  // 截图循环闲置时不发ADB；连续模式只在成功送出一帧后立即取下一帧，隐藏时暂停并在恢复时继续，断开时中止当前读取。view-idle回归验证信号、串号及非活动零读取。
  private async capture(continuous = false) {
    const connection = this.mirrorConnection;
    if (this.capturing || !connection || !this.mirrorVisible || !this.view?.visible) { return; }
    this.capturing = true;
    let delivered = false;
    try {
      const png = await runBuffer(adbPath(), ['-s', connection.serial, 'exec-out', 'screencap', '-p'], connection.controller.signal);
      if (connection.controller.signal.aborted || !this.mirrorVisible || !this.view?.visible) { return; }
      if (png.length > 24 && png.readUInt32BE(12) === 0x49484452) { // IHDR
        this.size = { w: png.readUInt32BE(16), h: png.readUInt32BE(20) };
      }
      this.post({ type: 'frame', data: png.toString('base64'), ...this.size });
      delivered = true;
    } catch (e: any) {
      if (connection.controller.signal.aborted) { return; }
      this.post({ type: 'error', text: e.message });
      await this.host.refreshDevices();
    } finally {
      this.capturing = false;
      if (continuous && delivered && this.mirrorConnection === connection && this.mirrorVisible && this.view?.visible) { void this.capture(true); }
    }
  }

  // 功能：分派投屏输入、帧确认和设备操作；设备操作使用当前串号。
  // 验证：node --test tests/mirror-interaction.test.js tests/view-idle.test.js。
  async handle(m: any) {
    const s = this.serial;
    switch (m.type) {
      case 'reboot': if (s) { return this.reboot(s); } return;
      case 'wake': if (s) { await adb(s, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'); } return;
      case 'viewport': this.viewport = { w: Math.max(200, m.w), h: Math.max(200, m.h) }; if (this.mirrorVisible && this.view?.visible) { this.emu?.setViewport(this.viewport); } return;
      case 'videoAck': { const acknowledgeVideo = this.videoAck; this.videoAck = undefined; acknowledgeVideo?.(); return; }
      case 'ack': this.inflight = false; return this.flush();
      case 'rotate': if (this.emu) { this.emu.rotate(m.dir); return; } if (s) { return this.rotate(s, m.dir); } return;
      case 'record': if (s) { return this.toggleRecording(s); } return;
      case 'noDecoder': this.stop(); this.post({ type: 'error', text: 'Embedded Scrcpy requires WebCodecs support in this VS Code.' }); return;
      case 'decodeError': this.stop(); this.post({ type: 'error', text: `Scrcpy H.264 decode failed: ${m.text}. Refresh to retry.` }); return;
      default: if (!s) { return; }
    }
    if (this.emu) { return this.onEmulatorInput(this.emu, m, s); }
    if (this.session) { return this.onScrcpyInput(this.session, m, s); }

    const x = Math.round(m.x * this.size.w), y = Math.round(m.y * this.size.h);
    switch (m.type) {
      case 'tap': await adb(s, 'shell', 'input', 'tap', `${x}`, `${y}`); break;
      case 'swipe': {
        const x2 = Math.round(m.x2 * this.size.w), y2 = Math.round(m.y2 * this.size.h);
        await adb(s, 'shell', 'input', 'swipe', `${x}`, `${y}`, `${x2}`, `${y2}`, `${Math.max(50, Math.min(m.ms, 2000))}`);
        break;
      }
      case 'key': await adb(s, 'shell', 'input', 'keyevent', String(m.code)); break;
      case 'text': await adb(s, 'shell', 'input', 'text', String(m.text).replace(/ /g, '%s').replace(/[^\w%@.,:/+-]/g, '')); break;
      case 'screenshot': return this.screenshot(s);
    }
  }

  // 功能：把当前画面的多指批次交给模拟器，保留滚轮、文本、按键和截图入口。
  // 输入：活动模拟器、画面消息和所选串号；输出：一次 gRPC 触点批次或对应设备操作。
  // 验证：node --test tests/mirror-touch-input.test.js tests/mirror-interaction.test.js。
  private async onEmulatorInput(emu: EmulatorSession, m: any, serial: string) {
    switch (m.type) {
      case 'touch': { const touch = m as TouchInput; emu.touch(touch.action, touch.points, touch.w, touch.h); break; }
      case 'scroll': emu.swipe(m.x, m.y, m.x, Math.min(0.95, Math.max(0.05, m.y + m.v * 0.25)), m.w, m.h, 120); break;
      case 'text': emu.key(String(m.text)); break;
      case 'key': await adb(serial, 'shell', 'input', 'keyevent', String(m.code)); break;
      case 'screenshot': return this.screenshot(serial);
    }
  }

  // 功能：转发当前画面的触摸批次和其他设备输入至活动 Scrcpy 会话。
  // 输入：活动 Scrcpy、画面消息和所选串号；输出：控制连接上的有序消息或截图操作。
  // 验证：node --test tests/mirror-touch-input.test.js tests/mirror-interaction.test.js。
  private async onScrcpyInput(sess: ScrcpySession, m: any, serial: string) {
    switch (m.type) {
      case 'touch': { const touch = m as TouchInput; sess.touch(touch.action, touch.points, touch.w, touch.h); break; }
      case 'scroll': sess.scroll(m.x * m.w, m.y * m.h, m.w, m.h, m.v); break;
      case 'key': sess.key(Number(m.code)); break;
      case 'text': sess.text(String(m.text)); break;
      case 'screenshot': return this.screenshot(serial);
    }
  }

  // 功能：重启指定设备并在其完成启动后恢复原连接所有者的投屏。
  // 输入：启动时选中的设备串号；异步等待期间设备选择和镜像连接可能变化。
  // 输出：只在目标串号和原镜像连接仍归属本次操作时停止、轮询和重启投屏。
  // 验证：node --test tests/mirror-interaction.test.js tests/view-idle.test.js。
  private async reboot(serial: string) {
    const owner = { serial, connection: this.mirrorConnection, released: false };
    this.rebootOwner = owner;
    const owns = () => this.rebootOwner === owner && !owner.released && this.serial === serial && this.mirrorConnection === owner.connection;
    this.post({ type: 'error', text: 'Restarting device…' });
    try {
      await adb(serial, 'reboot');
      if (!owns()) { return; }
      this.stop(true);
      owner.connection = undefined;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        if (!owns()) { return; }
        const devices = await listDevices();
        if (!owns()) { return; }
        if (!devices.some((d) => d.serial === serial && d.state === 'device')) { continue; }
        const booted = await adb(serial, 'shell', 'getprop', 'sys.boot_completed').catch(() => '');
        if (!owns()) { return; }
        if (booted.trim() === '1') {
          this.forced = undefined;
          return await this.host.restart(owns);
        }
      }
    } catch (error) {
      if (owns()) { throw error; }
      console.warn(`Device reboot no longer owns ${serial}: ${String(error)}`);
    } finally {
      if (this.rebootOwner === owner) { this.rebootOwner = undefined; }
    }
  }

  private async rotate(serial: string, dir: number) {
    const cur = parseInt((await adb(serial, 'shell', 'settings', 'get', 'system', 'user_rotation')).trim(), 10) || 0;
    const step = dir < 0 ? 3 : 1;
    let n = (cur + step) % 4;
    if (n === 2) { n = (n + step) % 4; } // phones ignore 180°, which would make the click look dead
    const next = String(n);
    await adb(serial, 'shell', 'cmd', 'window', 'user-rotation', 'lock', next).catch(async () => {
      await adb(serial, 'shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0');
      await adb(serial, 'shell', 'settings', 'put', 'system', 'user_rotation', next);
    });
  }

  /**
   * 功能：采集截图、选择外观并让用户选择复制、保存或取消。
   * 输入：目标设备串号；可选当前设备边框。
   * 输出：按用户选择复制 PNG 图片或写入本地文件，取消时不产生导出文件。
   * 验证：node --test tests/mirror-screenshot-export.test.js tests/mirror-interaction.test.js。
   */
  async screenshot(serial: string) {
    const png = await runBuffer(adbPath(), ['-s', serial, 'exec-out', 'screencap', '-p']);
    let out: Buffer = png;
    if (this.skin && this.view && this.serial === serial) {
      const pick = await vscode.window.showQuickPick(
        [{ label: 'Rectangular', id: 'rect' }, { label: 'Display Shape', id: 'shape' }, { label: 'Show Device Frame', id: 'frame' }],
        { placeHolder: 'Screenshot type' });
      if (!pick) { return; }
      if (pick.id !== 'rect') {
        const composed = await this.compose(pick.id, png);
        if (!composed) { throw new Error('Screenshot composition failed.'); }
        out = composed;
      }
    }
    const choice = await this.exportChoice('Screenshot complete', 'PNG image');
    if (!choice) { return; }
    const name = `screenshot-${Date.now()}.png`;
    if (choice === 'save') {
      const uri = await vscode.window.showSaveDialog({ filters: { PNG: ['png'] }, defaultUri: vscode.Uri.file(path.join(os.homedir(), name)), title: 'Save Screenshot' });
      if (uri) { await vscode.workspace.fs.writeFile(uri, out); }
      return;
    }
    this.requireLocalClipboard();
    const dir = await captureDirectory();
    try {
      const file = path.join(dir, name);
      await fs.promises.writeFile(file, out);
      await copyCapture(file, 'png');
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  }

  // The webview has a canvas, so it does the compositing (frame / rounded display).
  private compose(mode: string, png: Buffer): Promise<Buffer | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { sub.dispose(); resolve(undefined); }, 15000);
      const sub = this.view!.webview.onDidReceiveMessage((m) => {
        if (m.type !== 'composed') { return; }
        clearTimeout(timer); sub.dispose();
        resolve(m.data ? Buffer.from(m.data, 'base64') : undefined);
      });
      this.post({ type: 'compose', mode, png: png.toString('base64') });
    });
  }
}
