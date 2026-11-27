import * as path from 'node:path';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { DebugDevice } from './device';
import { AndroidAttachTargetUnavailable } from './errors';
import { omitAuto } from './autoConfig';
import { getAndroidDebugConfigurations } from './index';
import { debugCancellationToken, debugStartupSignal, reportDebugConnection } from './startup';
import { NativePackageResolver, prepareNativeConnection } from './native-debugger/adapter';
import type { NativeConnection } from './native-debugger/contracts';
import { getPackageNameFromApk } from './native-debugger/upstream/src/android';

type Mode = 'native' | 'java' | 'dual';
let nextOutputId = 0;

/**
 * 功能：为每条诊断附加运行身份、来源及毫秒耗时，屏蔽常见凭据字段但保留引擎正文。
 * 输入：本地输出通道、运行号、开始时间、引擎和诊断文本；不接受完整配置或变量响应。
 * 输出：逐行可关联的 Output 文本，不发送协议请求、不保存或上传额外日志。
 * 验证：tests/android-debugging.test.js 的多行、凭据、并发及早期错误场景。
 */
function writeDiagnostic(channel: vscode.LogOutputChannel, id: number, started: number, engine: string, message: string): void {
  try {
    const safe = message
      .replace(/((?:["']?(?:password|passwd|token|secret|authorization)["']?)\s*[=:]\s*)(?:(?:Bearer|Basic)\s+[^\s,;]+|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;]+)/gi, '$1[已隐藏]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[已隐藏]@');
    for (const line of safe.replace(/\r?\n$/, '').split(/\r?\n/)) channel.appendLine(`[${new Date().toISOString()}] [运行 ${id}] [+${Math.round(Date.now() - started)}ms] [${engine}] ${line}`);
  } catch (error) { console.warn('W: Android Attach 诊断输出失败', error); }
}

/** 功能：展示实际业务和清理错误；输入异常；输出保留所有原因的诊断；验证：tests/android-debugging.test.js 的聚合错误场景。 */
function details(error: unknown): string {
  return error instanceof AggregateError ? error.message + ': ' + error.errors.map(details).join('; ') : String(error);
}

/** 功能：判断调试准备错误是否由当前 Attach 取消触发；输入异常和取消信号；输出取消判定，避免把用户取消标记为业务失败；验证：tests/android-debugging.test.js。 */
function isCancelled(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || error === signal.reason;
}

/** 每次运行只持有实际会话、Native连接和JDWP转发，配置和引擎不重复管理应用。 */
class DebugRun {
  readonly controller = new AbortController();
  native?: NativeConnection;
  forward?: { port: number; close(): Promise<void> };
  resumed?: { close(): Promise<void> };
  root?: vscode.DebugSession;
  child?: vscode.DebugSession;
  childConfig?: vscode.DebugConfiguration;
  engineConfig?: vscode.DebugConfiguration;
  pid?: number;
  launched = false;
  ready = false;
  private configured = false;
  private attached = false;
  private childAttached = false;
  private childConfigured = false;
  private completed!: () => void;
  private rejected!: (error: unknown) => void;
  readonly connected = new Promise<void>((resolve, reject) => { this.completed = resolve; this.rejected = reject; });
  private connecting?: Promise<void>;
  private closing?: Promise<void>;
  private preparing?: Promise<vscode.DebugConfiguration>;
  private nativePreparing?: Promise<NativeConnection | undefined>;
  private readonly disconnecting = new Set<string>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private releaseStartup: () => void;
  private readonly ended = new Set<string>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly exits = new Map<string, () => void>();
  private destroy = false;
  private disconnectRequested = false;
  private failure?: unknown;

  /** 功能：写入当前 Attach 诊断；输入引擎和文本；输出带身份、耗时和凭据筛选的逐行日志；验证：tests/android-debugging.test.js。 */
  private output(engine: string, message: string): void {
    writeDiagnostic(this.attachOutput, this.outputId, this.outputStarted, engine, message);
  }

  /** 功能：在 JVM Attach 实际完成且符号发现为空时输出黄色警告；输入固定原因；输出 LogOutput 警告和带黄色 ANSI 的调试控制台文本。 */
  private nativeNotStarted(): void {
    const reason = 'Attach 完成：JVM 已连接；未发现匹配当前项目与进程 ABI 的符号库，Native 调试器未启动。';
    try {
      this.attachOutput.warn(`[运行 ${this.outputId}] [Native] ${reason}`);
      vscode.debug.activeDebugConsole.appendLine('\u001b[33m[Native] ' + reason + '\u001b[0m');
    } catch (error) { console.warn('W: Native 未启用原因输出失败', error); }
  }

  /** 功能：绑定目标检查和退出所有者；输入配置、设备、JDWP 占用检查、释放回调及输出通道；输出会话监听；验证：node --test tests/android-debugging.test.js。 */
  constructor(readonly config: vscode.DebugConfiguration, readonly mode: Mode, readonly device: DebugDevice, readonly folder: vscode.WorkspaceFolder | undefined, private readonly checkJdwpTarget: (pid: number) => void, private readonly release: () => void, private readonly attachOutput: vscode.LogOutputChannel, private readonly outputId: number, private readonly outputStarted: number) {
    void this.connected.catch(() => undefined);
    const source = debugStartupSignal(config);
    const abort = () => { this.output('Android', '========== 已取消，正在清理 =========='); this.controller.abort(source?.reason); void this.close(this.launched).catch(error => this.report(error)); };
    source?.addEventListener('abort', abort, { once: true });
    this.releaseStartup = () => source?.removeEventListener('abort', abort);
    this.subscriptions.push({ dispose: this.releaseStartup });
    this.subscriptions.push(vscode.debug.onDidTerminateDebugSession(session => {
      if (session.id !== this.root?.id && session.id !== this.child?.id) return;
      this.ended.add(session.id);
      this.exits.get(session.id)?.();
      this.output(session.type === 'android-jvm' ? 'JVM' : 'Native', '会话结束，正在结束整组');
      if (!this.ready && !this.closing && !this.disconnectRequested) this.fail(new Error('调试会话在连接完成前结束：' + session.name));
      else void this.close(this.destroy).catch(error => this.report(error));
    }));
    if (source?.aborted) this.controller.abort(source.reason);
  }

  /** 功能：确定目标并准备真实引擎；输入构造时保存的配置；输出可等待的引擎配置与阶段诊断；验证：tests/android-debugging.test.js。 */
  prepare(): Promise<vscode.DebugConfiguration> { return this.preparing ??= this.prepareTarget(); }

  /**
   * 功能：确认唯一进程；Dual 并行发现 Native 符号与交付 JVM 根配置，不等待 Native 部署。
   * 输入：已解析的设备、包名和 Launch/Attach 配置；输出主引擎配置，准备错误保持原始原因。
   * 在写入已确认的 PID 前检查 JDWP 所有权；验证：tests/android-debugging.test.js 的同PID防重场景。
   */
  private async prepareTarget(): Promise<vscode.DebugConfiguration> {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    let pid: number;
    if (this.config.request === 'launch') {
      this.launched = true;
      pid = await this.device.launch(this.config.packageName, this.config.launchActivity, this.config.apkPath, signal);
    } else {
      const rows = await this.device.clients(signal);
      const raw = this.config.pid ?? this.config.processId;
      const matching = rows.filter(row => raw !== undefined ? row.pid === Number(raw) && row.packageName === this.config.packageName : row.packageName === this.config.packageName);
      if (matching.length !== 1) throw new AndroidAttachTargetUnavailable(this.config.packageName);
      pid = matching[0].pid;
    }
    signal.throwIfAborted();
    if (this.usesJdwp) this.checkJdwpTarget(pid);
    this.pid = pid;
    this.output('Android', `配置：${this.config.name}；目标进程已确认：${this.config.packageName}，PID=${this.pid}，设备=${this.device.serial}，模式=${this.mode}`);
    if (this.mode !== 'native') {
      if (this.mode === 'dual') {
        this.output('Native', '与 JVM 初始化并行准备 ABI、符号和 lldb-server');
        this.nativePreparing = prepareNativeConnection(this.config, this.pid!, this.device, signal, this.folder, message => this.output('Native', message)).then(connection => {
          this.native = connection;
          return connection;
        });
        // 立即保留 Native 首因；根 JVM Attach 已结算时立即结束，否则在根响应后统一交接，避免取消提示覆盖准备错误。
        void this.nativePreparing.catch(error => {
          this.failure ??= error;
          this.output('Native', '========== 准备失败 ========== ' + details(error));
          if (this.attached) this.fail(error);
        });
      }
      this.output('JVM', '准备 JDWP 连接，交付 JVM 主会话');
      try { return await this.javaConfig(); }
      catch (error) { this.output('JVM', `========== ${signal.aborted ? '已取消' : '准备失败'} ========== ${details(error)}`); throw error; }
    }
    this.output('Native', '准备 ABI、符号和 lldb-server');
    try { this.native = await prepareNativeConnection(this.config, this.pid!, this.device, signal, this.folder, message => this.output('Native', message)); }
    catch (error) { this.output('Native', `========== ${signal.aborted ? '已取消' : '准备失败'} ========== ${details(error)}`); throw error; }
    signal.throwIfAborted();
    if (!this.native) throw new Error('未发现匹配当前项目和进程 ABI 的符号库，无法启动 Native-only 调试。');
    this.output('Native', '连接准备完成，等待调试器附加');
    return { ...this.native.config, name: this.config.name, serial: this.device.serial, packageName: this.config.packageName };
  }

  /** 功能：生成并诊断真实 JVM 端口配置；输入既定 PID；输出真实 Attach 配置，转发仅归本次所有；验证：tests/android-debugging.test.js 的自有和外部端口场景。 */
  private async javaConfig(): Promise<vscode.DebugConfiguration> {
    const java = this.config.type === 'android-jvm' ? { ...this.config } : { ...this.config.java };
    const port = java.port ?? 0;
    if (!Number.isInteger(port) || typeof port !== 'number' || port < 0 || port > 65535) throw new Error('Invalid JVM debug port');
    const external = port > 0 && typeof java.preLaunchTask === 'string' && java.preLaunchTask.trim();
    if (!external) this.forward = await this.device.forward(this.pid!, this.controller.signal);
    this.controller.signal.throwIfAborted();
    this.output('JVM', `JDWP 目标：PID=${this.pid}；地址=${external ? java.hostName ?? '127.0.0.1' : '127.0.0.1'}:${external ? port : this.forward!.port}；${external ? '使用显式外部连接' : '自有动态转发'}`);
    return { ...java, type: 'android-jvm', android: true, request: 'attach', name: this.config.name,
      serial: this.device.serial, pid: this.pid, processId: this.pid, packageName: this.config.packageName,
      port: external ? port : this.forward!.port, hostName: external ? java.hostName ?? '127.0.0.1' : '127.0.0.1',
      projectRoot: java.projectRoot ?? this.config.projectRoot ?? this.config.androidProjectRoot,
      androidProjectRoot: this.config.androidProjectRoot,
      postDebugTask: java.postDebugTask ?? this.config.postDebugTask,
      sourcePaths: java.sourcePaths ?? this.config.sourcePaths ?? this.config.androidSourceRoots };
  }

  /** 功能：只读观察并输出真实引擎诊断及成功失败；输入精确宿主会话和父子身份；输出 tracker，不代理断点和变量；验证：tests/android-debugging.test.js 的日志、双端状态、取消和清理场景。 */
  tracker(session: vscode.DebugSession, child: boolean): vscode.DebugAdapterTracker {
    if (child) this.child = session; else this.root = session;
    const signal = this.controller.signal;
    const abort = () => { void this.stopSession(session).catch(error => this.report(error)); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return {
      onWillReceiveMessage: message => {
        if (message.type === 'request' && ['disconnect', 'terminate'].includes(message.command)) {
          this.disconnectRequested = true;
          this.disconnecting.add(session.id);
          this.output(session.type === 'android-jvm' ? 'JVM' : 'Native', `收到 ${message.command}，正在结束整组`);
          if (!this.closing) this.destroy ||= message.command === 'terminate' || message.arguments?.terminateDebuggee === true;
          void this.close(this.destroy).catch(error => this.report(error));
        }
      },
      onDidSendMessage: message => {
        const engine = session.type === 'android-jvm' ? 'JVM' : 'Native';
        if (message.type === 'event' && message.event === 'output' && typeof message.body?.output === 'string') this.output(engine, message.body.output.replace(/\r?\n$/, ''));
        if (this.closing) return;
        if (message.type === 'event' && ['stopped', 'continued'].includes(message.event)) this.output(engine, `事件 ${message.event}${message.body?.reason ? `：${message.body.reason}` : ''}${message.body?.description ? `；${message.body.description}` : ''}${message.body?.threadId !== undefined ? `；线程=${message.body.threadId}` : ''}`);
        if (message.type === 'response' && ['initialize', 'attach', 'launch', 'configurationDone'].includes(message.command)) this.output(engine, `${message.command}：${message.success ? '成功' : '========== 失败 =========='}${message.message ? `；${message.message}` : ''}`);
        if (message.type === 'response') {
          if (['initialize', 'attach', 'launch', 'configurationDone'].includes(message.command) && message.success === false) {
            const reason = message.message ?? engine + ' connection failed';
            const eof = engine === 'JVM' && message.command === 'attach' && typeof reason === 'string' && /handshake failed - connection prematurally closed/.test(reason);
            const target = session.configuration;
            this.fail(new Error(eof
              ? `${reason}；设备=${this.device.serial}，包=${this.config.packageName}，PID=${this.pid}，地址=${target.hostName}:${target.port}。目标未返回完整 JDWP 握手；可能已有其他 JDWP 连接，但仅凭 EOF 无法确认。`
              : reason));
            return;
          }
          const attached = ['attach', 'launch'].includes(message.command) && message.success === true;
          const configured = message.success === true && (message.command === 'configurationDone' || message.command === 'initialize' && message.body?.supportsConfigurationDoneRequest === false);
          if (child) { this.childAttached ||= attached; this.childConfigured ||= configured; }
          else { this.attached ||= attached; this.configured ||= configured; }
        }
        if (!child && this.attached && this.failure !== undefined) { this.fail(this.failure); return; }
        if (child) {
          if (this.childAttached && this.childConfigured && !this.ready) {
            this.output('Native', '========== 附加成功 ==========');
            this.output('Dual', '========== Native 和 JVM 均已连接，Dual 成功 ==========');
            this.complete();
          }
        } else if (this.attached && this.configured && !this.connecting) {
          this.output(engine, '========== 附加成功 ==========');
          this.connecting = this.finishConnection().catch(error => this.fail(error));
        }
      },
      onError: error => {
        const engine = session.type === 'android-jvm' ? 'JVM' : 'Native';
        if (this.disconnectRequested || this.closing) { this.output(engine, `[WARN] 断开过程诊断：${details(error)}`); return; }
        this.output(engine, `========== 适配器失败 ========== ${details(error)}`); this.fail(error);
      },
      onExit: (code, exitSignal) => {
        this.output(session.type === 'android-jvm' ? 'JVM' : 'Native', `适配器退出：code=${code}，signal=${exitSignal}`);
        signal.removeEventListener('abort', abort);
        this.ended.add(session.id);
        this.exits.get(session.id)?.();
        if (!this.ready && !this.closing && !this.disconnectRequested) {
          this.fail(new Error(`${session.type === 'android-jvm' ? 'JVM' : 'Native'} 适配器在连接完成前退出：code=${code}，signal=${exitSignal}`));
          return;
        }
        void this.close(this.destroy).catch(error => this.report(error));
      },
    };
  }

  /**
   * 功能：在 JVM 已真实附加并配置完成后交接 Native 子会话，纯 Native 则解除 Java 等待。
   * 输入：主会话 attach/configurationDone 成功及本轮 Native 准备；不依赖 continued，也不自动继续断点。
   * 输出：Native 唯一子会话启动或单模式连接完成；失败保留原因，由统一 close 回收两侧。
   * 验证：tests/android-mixed-adapter.test.js、tests/android-debugging.test.js 的并行准备、双响应屏障与暂停回归。
   */
  private async finishConnection(): Promise<void> {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (this.mode === 'dual') {
      this.output('Native', 'JVM 已就绪，等待并行准备结果并附加 Native 调试器');
      try {
        if (!this.nativePreparing) throw new Error('Dual Native preparation was not started');
        const connection = await this.nativePreparing;
        signal.throwIfAborted();
        if (!connection) {
          this.nativeNotStarted();
          this.complete();
          return;
        }
        this.childConfig = { ...connection.config, name: this.config.name + ' · Native', serial: this.device.serial, packageName: this.config.packageName };
        // 根配置已经执行顶层任务；Native 子会话不得重复运行同一个任务。
        for (const key of ['preLaunchTask', 'postDebugTask']) if (this.childConfig[key] === this.config[key]) delete this.childConfig[key];
        if (!await vscode.debug.startDebugging(this.folder, this.childConfig, { parentSession: this.root })) throw new Error('Native debugger did not attach');
      } catch (error) { this.output('Native', `========== ${signal.aborted ? '已取消' : '启动失败'} ========== ${details(error)}`); throw error; }
    } else if (this.mode === 'native' && (this.config.resumeProcess ?? this.config.request === 'launch')) {
      this.resumed = await this.device.resume(this.pid!, signal);
    }
    signal.throwIfAborted();
    if (this.mode !== 'dual') { this.complete(); }
  }

  /** 功能：发布当前运行真实连接完成；输入主引擎及必要子引擎已配置；输出唯一完成状态并解除启动取消监听。 */
  private complete(): void {
    if (this.ready || this.controller.signal.aborted) return;
    this.ready = true;
    this.releaseStartup();
    this.completed();
  }

  /** 功能：关闭未能交付进程的 JVM descriptor 所属运行；输入明确会话和错误；输出失败及资源清理，不等待不存在的适配器退出。 */
  startupFailed(session: vscode.DebugSession, error: unknown): void {
    this.ended.add(session.id);
    this.exits.get(session.id)?.();
    this.fail(error);
  }

  /** 功能：关联 JVM 启动诊断；输入实际会话及消息；输出只归属本次连接的日志；验证：tests/android-debugging.test.js。 */
  diagnostic(session: vscode.DebugSession, message: string): void { this.output(session.type === 'android-jvm' ? 'JVM' : 'Native', `[session=${session.id}] ${message}`); }

  /** 功能：判断配置是否为本次真实引擎；输入宿主配置；输出主连接或Dual子连接匹配。 */
  matches(config: vscode.DebugConfiguration): boolean { return config.serial === this.device.serial && config.name === this.config.name; }
  /** 功能：判断本轮是否使用 JDWP；输入本轮模式及恢复设置；输出是否需要独占目标连接；验证：tests/android-debugging.test.js。 */
  get usesJdwp(): boolean { return this.mode !== 'native' || (this.config.resumeProcess ?? this.config.request === 'launch'); }
  /** 功能：识别本轮准备完成的 Native 子配置；输入宿主配置；输出按类型、PID、设备和 server socket 的精确归属，不重复准备；验证：tests/android-mixed-adapter.test.js。 */
  matchesChild(config: vscode.DebugConfiguration): boolean { return !!this.childConfig && config.type === 'lldb' && config.name === this.childConfig.name && config.serial === this.device.serial && config.androidLldbServerSocket === this.childConfig.androidLldbServerSocket && Number(config.pid) === this.pid; }

  /** 功能：停止本次双端并释放明确资源；输入是否显式停止应用；输出唯一清理结果与完整失败原因；验证：tests/android-debugging.test.js 的双向退出、迟到资源和清理聚合。 */
  close(destroy: boolean): Promise<void> {
    this.destroy ||= destroy;
    if (!this.ready) {
      this.controller.abort(this.failure ?? new Error('Android debugging ended'));
      this.rejected(this.controller.signal.reason);
    }
    this.releaseStartup();
    return this.closing ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      const stops = await Promise.allSettled([this.child, this.root].filter((session): session is vscode.DebugSession => !!session && !this.ended.has(session.id)).map(session => this.stopSession(session)));
      errors.push(...stops.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason));
      // 任何迟到准备及宿主启动都先结算，之后才释放 forward/server，禁止提前删除 runs 掩盖残留连接。
      await Promise.allSettled([this.preparing, this.nativePreparing]);
      if (this.connecting) await this.connecting;
      const lateStops = await Promise.allSettled([this.child, this.root].filter((session): session is vscode.DebugSession => !!session && !this.ended.has(session.id)).map(session => this.stopSession(session)));
      errors.push(...lateStops.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason));
      for (const resource of [this.resumed, this.forward, this.native]) {
        try { await resource?.close(); } catch (error) { errors.push(error); }
      }
      if (this.launched) {
        try { await this.device.clearDebugApp(); } catch (error) { errors.push(error); }
      }
      if (this.destroy || (this.launched && !this.ready)) {
        try { await this.device.stop(this.config.packageName); } catch (error) { errors.push(error); }
      }
      // 只有会话停止、资源清理和应用策略都结算后才释放目标占用；清理错误仍由调用方可见。
      this.controller.abort(this.failure ?? new Error('Android debugging ended'));
      this.output('Android', errors.length ? `========== 清理失败 ========== ${errors.map(details).join('; ')}` : '========== 会话已结束，资源回收完成 ==========');
      for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
      this.release();
      if (errors.length) throw new AggregateError(errors, 'Android debug cleanup failed');
    });
  }

  /**
   * 功能：通过宿主停止精确会话，并等待实际 termination 或 adapter exit；已经收到的断开不重复发送。
   * 输入：本轮根或子会话；对附加引擎保持宿主 detach 语义，不因清理主动销毁应用。
   * 输出：每会话唯一停止 Promise，退出前不释放设备资源。
   * 验证：tests/android-debugging.test.js、tests/android-session-resources.test.js 的重复断开、迟到会话和真实退出屏障。
   */
  private stopSession(session: vscode.DebugSession): Promise<void> {
    const existing = this.stopping.get(session.id);
    if (existing) return existing;
    const stopping = Promise.resolve().then(async () => {
      if (this.ended.has(session.id)) return;
      let ended!: () => void;
      const exited = new Promise<void>(resolve => { ended = resolve; });
      this.exits.set(session.id, ended);
      const listener = vscode.debug.onDidTerminateDebugSession(value => { if (value.id === session.id) ended(); });
      try {
        if (!this.ended.has(session.id)) {
          if (!this.disconnecting.has(session.id)) {
            this.disconnecting.add(session.id);
            try { await vscode.debug.stopDebugging(session); }
            catch (error) {
              this.report(error);
              await exited;
              throw error;
            }
          }
          await exited;
        }
      } finally { this.exits.delete(session.id); listener.dispose(); }
    });
    this.stopping.set(session.id, stopping);
    return stopping;
  }

  /** 功能：报告连接错误并结束整组；输入原始错误；输出可见失败与所属资源清理，不切换模式或重试；验证：tests/android-debugging.test.js。 */
  private fail(error: unknown): void {
    if (this.closing) { this.output('Android', `[WARN] 清理期间诊断：${details(error)}`); return; }
    if (this.controller.signal.aborted) {
      this.output('Android', `========== 已取消 ========== ${details(error)}`);
      this.rejected(this.controller.signal.reason);
      void this.close(false).catch(failure => this.report(failure));
      return;
    }
    this.failure ??= error;
    this.output('Android', `========== 调试失败 ========== ${details(this.failure)}`);
    this.rejected(this.failure); this.report(this.failure); void this.close(this.launched && !this.ready).catch(failure => this.report(failure));
  }
  /** 功能：输出可见调试诊断；输入错误；输出警告日志和错误提示。 */
  private report(error: unknown): void { console.warn('W: Android debugger', error); void vscode.window.showErrorMessage(details(error)); }
}

/**
 * 功能：注册公开配置、只读tracker及共享Attach输出，每次新调试请求先清空旧日志。
 * 输入：扩展上下文及项目包来源；同一引擎配置重入直接返回，不重复清空。
 * 输出：可等待生命周期及精确会话诊断入口，不改变连接和资源归属。
 * 验证：tests/android-debugging.test.js 的 output fresh operation 及 tests/native-no-abi-device.test.js。
 */
export function registerAndroidDebugging(context: vscode.ExtensionContext, selectedPackage?: NativePackageResolver): vscode.Disposable & { dispose(): Promise<void>; diagnostic(session: vscode.DebugSession, message: string): void; startupFailed(session: vscode.DebugSession, error: unknown): void } {
  const runs = new Set<DebugRun>();
  const attachOutput = vscode.window.createOutputChannel('Android Attach', { log: true });
  context.subscriptions.push(attachOutput);
  const recent: { serial?: string } = {};
  const provider: vscode.DebugConfigurationProvider = {
    provideDebugConfigurations: () => getAndroidDebugConfigurations(),
    resolveDebugConfiguration: (_folder, input) => {
      const config = omitAuto(input);
      const options = config.type === 'android-jvm' || config.mode === 'java' ? config.java : config.native;
      if (options?.preLaunchTask && config.preLaunchTask && options.preLaunchTask !== config.preLaunchTask) throw new Error('Use one preLaunchTask at the top level or in the selected debugger configuration');
      if (options?.preLaunchTask !== undefined) config.preLaunchTask ??= options.preLaunchTask;
      return config;
    },
    async resolveDebugConfigurationWithSubstitutedVariables(folder, input, token) {
      // 只放行本轮返回的引擎配置本身；同名或同端口的独立请求仍须经过目标检查。
      if ([...runs].some(run => run.engineConfig === input && !run.root && !run.controller.signal.aborted)) return input;
      if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
      const config = omitAuto(input);
      const outputId = ++nextOutputId, outputStarted = Date.now();
      const diagnostic = (engine: string, message: string): void => writeDiagnostic(attachOutput, outputId, outputStarted, engine, message);
      try { attachOutput.clear(); } catch (error) { console.warn('W: Android Attach 输出面板清空失败', error); }
      diagnostic('Android', `========== ${config.request === 'launch' ? 'Launch' : 'Attach'} 开始：${config.mode ?? config.type} ==========`);
      try { attachOutput.show(true); } catch (error) { console.warn('W: Android Attach 输出面板显示失败', error); }
      const source = debugStartupSignal(config), scope = new AbortController();
      const abort = (): void => scope.abort(source?.reason ?? new Error('Debug configuration cancelled'));
      source?.addEventListener('abort', abort, { once: true });
      const subscription = token?.onCancellationRequested(abort);
      if (source?.aborted || token?.isCancellationRequested) abort();
      let run: DebugRun | undefined;
      try {
      if (!['launch', 'attach'].includes(config.request)) throw new Error('Android request must be launch or attach');
      if (config.pid !== undefined || config.processId !== undefined) {
        const pid = Number(config.pid ?? config.processId);
        if (!/^\d+$/.test(String(config.pid ?? config.processId)) || !Number.isSafeInteger(pid) || pid <= 0 || (config.pid !== undefined && config.processId !== undefined && Number(config.pid) !== Number(config.processId))) throw new Error('Invalid or conflicting Android process id');
        config.pid = pid; config.processId = pid;
      }
      if (config.type === 'android-jvm' && config.android !== true) throw new Error('android-jvm requires android: true');
      for (const key of ['native', 'java']) if (config[key] !== undefined && (!config[key] || typeof config[key] !== 'object' || Array.isArray(config[key]))) throw new Error(key + ' must be an object');
      const mode: Mode = config.type === 'android-jvm' ? 'java' : config.mode ?? 'native';
      if (!['native', 'java', 'dual'].includes(mode)) throw new Error('Unsupported Android debug mode');
      config.androidProjectRoot ??= config.projectRoot ?? folder?.uri.fsPath;
      config.sourcePaths ??= config.androidSourceRoots;
      for (const key of ['androidProjectRoot', 'projectRoot', 'apkPath']) if (typeof config[key] === 'string' && !path.isAbsolute(config[key])) {
        if (!folder) throw new Error('Relative path requires a workspace folder');
        config[key] = path.resolve(folder.uri.fsPath, config[key]);
      }
      for (const options of [config, config.java]) if (options) {
        if (options.projectRoot && !path.isAbsolute(options.projectRoot)) {
          if (!folder) throw new Error('Relative projectRoot requires a workspace folder');
          options.projectRoot = path.resolve(folder.uri.fsPath, options.projectRoot);
        }
        if (options.sourcePaths !== undefined) {
          if (!Array.isArray(options.sourcePaths) || options.sourcePaths.some((value: unknown) => typeof value !== 'string')) throw new Error('sourcePaths must be a string array');
          options.sourcePaths = options.sourcePaths.map((value: string) => {
            if (path.isAbsolute(value)) return value;
            const root = options.projectRoot ?? config.androidProjectRoot;
            if (!root) throw new Error('Relative sourcePaths require a project root');
            return path.resolve(root, value);
          });
        }
      }
        scope.signal.throwIfAborted();
        diagnostic('Android', '枚举在线设备');
        const devices = (await DebugDevice.devices(scope.signal)).filter(device => device.state === 'device');
        scope.signal.throwIfAborted();
        let serial = config.serial ?? config.target;
        if (serial !== undefined && typeof serial !== 'string') throw new Error('Android device target must be a serial string');
        if (serial === 'last-selected') serial = recent.serial;
        if (!serial || serial === 'select') serial = (await vscode.window.showQuickPick(devices.map(device => ({ label: device.serial, serial: device.serial })), { placeHolder: 'Select Android device' }, debugCancellationToken(scope.signal)))?.serial;
        if (!serial) { diagnostic('Android', '========== 已取消：未选择设备 =========='); return undefined; }
        scope.signal.throwIfAborted();
        if (!devices.some(device => device.serial === serial)) throw new Error('Android device is not online: ' + serial);
        recent.serial = serial; config.serial = serial;
        const device = new DebugDevice(serial, config.androidProjectRoot);
        if (config.request === 'launch' && !config.packageName) config.packageName = config.apkPath ? await getPackageNameFromApk(config.apkPath, config.androidProjectRoot) : (() => { const metadata = selectedPackage?.(folder); return typeof metadata === 'string' ? metadata : metadata?.packageName; })();
        if (config.request === 'attach' && (!config.pid && !config.processId || !config.packageName)) {
          const rows = await device.clients(scope.signal);
          const raw = config.pid ?? config.processId;
          const matches = raw !== undefined ? rows.filter(row => row.pid === Number(raw)) : config.packageName ? rows.filter(row => row.packageName === config.packageName) : [];
          const candidates = raw !== undefined || config.packageName ? matches : rows;
          const selected = candidates.length === 1 ? candidates[0] : (await vscode.window.showQuickPick(candidates.map(row => ({ label: row.packageName, description: String(row.pid), detail: 'PID ' + row.pid, row })), { placeHolder: 'Pick Android Process' }, debugCancellationToken(scope.signal)))?.row;
          if (!selected) { if (!candidates.length) throw new AndroidAttachTargetUnavailable(config.packageName); diagnostic('Android', '========== 已取消：未选择进程 =========='); return undefined; }
          Object.assign(config, { pid: selected.pid, processId: selected.pid, packageName: selected.packageName });
        }
        scope.signal.throwIfAborted();
        if (typeof config.packageName !== 'string' || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(config.packageName)) throw new Error('A valid Android packageName is required');
        if (config.apkPath && !fs.statSync(config.apkPath).isFile()) throw new Error('APK is not a file');
        if ([...runs].some(value => value.matches(config))) throw new Error('This Android debug configuration is already running');
        const usesJdwp = mode !== 'native' || (config.resumeProcess ?? config.request === 'launch');
        if ([...runs].some(value => value.device.serial === serial && value.config.packageName === config.packageName
          && (value.usesJdwp || usesJdwp)
          && (config.request === 'launch' || (value.config.request === 'launch' && value.pid === undefined)))) {
          throw new Error(`本扩展已有同包调试请求，拒绝并行启动或附加：设备=${serial}，包=${config.packageName}`);
        }
        // 目标检查与 PID 写入之间没有异步边界，原会话直到清理结束仍在 runs 中。
        const checkJdwpTarget = (pid: number): void => {
          if ([...runs].some(value => value !== run && value.device.serial === serial && value.pid === pid && value.usesJdwp)) {
            throw new Error(`本扩展已在调试该进程（包含连接准备或清理）：设备=${serial}，包=${config.packageName}，PID=${pid}`);
          }
        };
        run = new DebugRun(config, mode, device, folder, checkJdwpTarget, () => runs.delete(run!), attachOutput, outputId, outputStarted);
        runs.add(run);
        reportDebugConnection(config, run.connected, destroy => run!.close(destroy));
        const cancel = () => run!.controller.abort(scope.signal.reason);
        scope.signal.addEventListener('abort', cancel, { once: true });
        try { const engine = await run.prepare(); scope.signal.throwIfAborted(); run.engineConfig = engine; return engine; }
        finally { scope.signal.removeEventListener('abort', cancel); }
      } catch (error) {
        diagnostic('Android', `========== ${isCancelled(error, scope.signal) ? '已取消' : '准备失败'} ========== ${details(error)}`);
        if (run) { try { await run.close(run.launched); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Android startup failed'); } }
        throw error;
      } finally { subscription?.dispose(); source?.removeEventListener('abort', abort); }
    },
  };
  for (const type of ['android-debug', 'android-jvm']) context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider(type, provider));
  context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('android-debug', { provideDebugConfigurations: () => getAndroidDebugConfigurations() }, vscode.DebugConfigurationProviderTriggerKind.Dynamic));
  for (const type of ['lldb', 'android-jvm']) context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory(type, {
    createDebugAdapterTracker(session) {
      const child = [...runs].find(run => run.matchesChild(session.configuration));
      const root = child ?? [...runs].find(run => run.matches(session.configuration));
      return root?.tracker(session, !!child);
    },
  }));
  const owner = { diagnostic(session: vscode.DebugSession, message: string) {
    const run = [...runs].find(value => value.matchesChild(session.configuration)) ?? [...runs].find(value => value.matches(session.configuration));
    run?.diagnostic(session, message);
  }, startupFailed(session: vscode.DebugSession, error: unknown) {
    const run = [...runs].find(value => value.matches(session.configuration));
    run?.startupFailed(session, error);
  }, async dispose() {
    const results = await Promise.allSettled([...runs].map(run => run.close(false)));
    const errors = results.filter((value): value is PromiseRejectedResult => value.status === 'rejected').map(value => value.reason);
    if (errors.length) throw new AggregateError(errors, 'Android debugger shutdown failed');
  } };
  context.subscriptions.push(owner);
  return owner;
}
