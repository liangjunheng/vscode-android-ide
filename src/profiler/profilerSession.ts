import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { adbPath, listDevices, run, runBuffer, Device } from '../sdk';
import { AdbSmartSocket } from '../adbSmartSocket';
import { ProfileableProcess, readProcessCatalog } from './processCatalog';
import { resolveStudioJava } from './studioRuntime';

/**
 * 功能点：通过 Android Studio 官方 Transport 完成 ART Method Recording 与 simpleperf Callstack Sample。
 * 受影响对象：设备串号、目标 PID/包名、官方 transport/simpleperf、Java Bridge、转发端口、远端会话目录和 Webview 状态。
 * 复现路径：连接状态为 device 的 Android 设备，选择仍存活且包名匹配的 PID，点击 Method Recording 或 Callstack Sample 的 Start/Stop。
 * 测试范围：设备/API/ABI 校验、官方 config/forward/transport/capture 顺序、recording/captured 状态、精确 PID/session 清理、AbortSignal、空 raw 与官方失败。
 * 执行入口：node --test tests/profiler-session.test.js；类型检查入口为 npm run typecheck。
 * 预期结果：只有官方 Bridge 进入 recording 后才报告录制；stop 发送 stop\\n，收到 captured 后解析非空 raw，并清理本次资源。
 * 判据：没有 am profile、sh -c、pkill 或模糊 PID；任何官方 Transport/Bridge 失败均进入 failed/cancelled 并原样暴露。
 */

export type ProfilerMode = 'art' | 'simpleperf';
export type ProfilerState = 'preparing' | 'recording' | 'stopping' | 'pulling' | 'parsing' | 'completed' | 'failed' | 'cancelled';

export type ProfilerProcess = ProfileableProcess;

export interface ProfilerThread {
  id: number;
  name?: string;
  main?: boolean;
}

export interface ProfilerTreeNode {
  name?: string;
  fullName?: string;
  id?: string;
  tag?: string;
  threadId?: number;
  start?: number;
  end?: number;
  startGlobalNs?: string;
  endGlobalNs?: string;
  startThreadNs?: string;
  endThreadNs?: string;
  depth?: number;
  location?: import('./sourceNavigation').ProfilerSourceLocation;
  children: ProfilerTreeNode[];
}

export interface ProfilerParseResult {
  ok: true;
  type: 'art' | 'simpleperf';
  traceId: number;
  threads: ProfilerThread[];
  trees: ProfilerTreeNode[];
  start: number;
  duration: number;
  samples: number;
  lostSamples: number;
  rawFile: string;
  convertedFile?: string;
}

export interface ProfilerSessionSnapshot {
  state: ProfilerState;
  mode: ProfilerMode;
  serial: string;
  pid: number;
  packageName: string;
  error?: string;
  result?: ProfilerParseResult;
}

export interface ProfilerProcessHandle {
  /** 读取启动器或 Bridge 输出的一行；Transport 启动器第一行必须是本次远端 PID。 */
  readLine(signal?: AbortSignal): Promise<string>;
  /** 向本次 Bridge 写入 stop 控制行，不能广播到其他会话。 */
  write(input: string): void;
  /** 等待本次进程退出并返回官方退出状态。 */
  wait(signal?: AbortSignal): Promise<{ code: number | null; signal?: string; stderr?: string }>;
  /** 关闭本地传输，不代替远端 PID 的精确校验和清理。 */
  closeTransport(): void;
}

export interface ProfilerSessionExecutor {
  runBuffer(command: string, args: string[], signal?: AbortSignal): Promise<Buffer>;
  run(command: string, args: string[], input?: string): Promise<string>;
  spawn(command: string, args: string[]): ProfilerProcessHandle;
  spawnJavaBridge(args: string[]): ProfilerProcessHandle;
  readAppSnapshot(serial: string, signal?: AbortSignal): Promise<Buffer>;
  listDevices(): Promise<Device[]>;
  parseBridge(operation: 'parseArt' | 'parseSimpleperf', input: string, traceId: number, signal?: AbortSignal): Promise<Omit<ProfilerParseResult, 'rawFile' | 'convertedFile'>>;
}

export interface ProfilerSessionOptions {
  extensionRoot?: string;
  executor?: Partial<ProfilerSessionExecutor>;
  rawCacheDirectory?: string;
  simpleperfPath?: (abi: string) => string | undefined;
  transportPath?: (abi: string) => string | undefined;
  onState?: (snapshot: ProfilerSessionSnapshot) => void;
}

const PACKAGE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/;
const ABI = new Set(['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86']);
const ABI_ARCH: Record<string, string> = {
  'arm64-v8a': 'arm64',
  'armeabi-v7a': 'arm',
  x86_64: 'x86_64',
  x86: 'x86',
};
let nextTraceId = 1;

/**
 * 功能：包装本地子进程的逐行输出、stdin 和退出状态。
 * 输入：可执行文件和完整数组参数；shell 永远关闭，调用方不得传入 shell 解释器。
 * 输出：可取消读行、写入控制行、等待退出和关闭传输的句柄。
 * 验证：tests/profiler-session.test.js 的 Transport PID、Bridge stop 和取消清理断言。
 */
function spawnLineProcess(command: string, args: string[]): ProfilerProcessHandle {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, { stdio: 'pipe', shell: false, windowsHide: true });
  let stdout = '';
  let stderr = '';
  let ended = false;
  let endError: Error | undefined;
  const lines: string[] = [];
  const lineWaiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  const deliverLines = () => {
    let index = stdout.indexOf('\n');
    while (index >= 0) {
      const line = stdout.slice(0, index).replace(/\r$/, '');
      stdout = stdout.slice(index + 1);
      const waiter = lineWaiters.shift();
      if (waiter) waiter.resolve(line); else lines.push(line);
      index = stdout.indexOf('\n');
    }
  };
  child.stdout.on('data', (data: Buffer | string) => { stdout += data.toString(); deliverLines(); });
  child.stderr.on('data', (data: Buffer | string) => { stderr += data.toString(); });
  const completion = new Promise<{ code: number | null; signal?: string; stderr?: string }>((resolve) => {
    child.once('error', error => {
      endError = error;
      ended = true;
      for (const waiter of lineWaiters.splice(0)) waiter.reject(error);
      resolve({ code: null, stderr });
    });
    child.once('close', (code, signal) => {
      ended = true;
      const error = new Error(stderr.trim() || `子进程退出，code=${code ?? 'unknown'}`);
      endError = endError ?? error;
      for (const waiter of lineWaiters.splice(0)) waiter.reject(endError);
      resolve({ code, signal: signal ?? undefined, stderr });
    });
  });
  const waitForAbort = (signal: AbortSignal | undefined) => signal ? new Promise<never>((_, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error('Profiler session cancelled')); return; }
    signal.addEventListener('abort', () => reject(signal.reason ?? new Error('Profiler session cancelled')), { once: true });
  }) : new Promise<never>(() => {});
  return {
    readLine: async (signal?: AbortSignal) => {
      if (lines.length) return lines.shift()!;
      if (ended) throw endError ?? new Error(stderr.trim() || '子进程在输出首行前退出');
      return Promise.race([new Promise<string>((resolve, reject) => lineWaiters.push({ resolve, reject })), waitForAbort(signal)]);
    },
    write: input => {
      if (ended || child.stdin.destroyed) throw new Error('子进程 stdin 已关闭');
      child.stdin.write(input);
    },
    wait: async (signal?: AbortSignal) => Promise.race([completion, waitForAbort(signal)]),
    closeTransport: () => { if (!ended) child.kill(); },
  };
}

/**
 * 功能：组装使用 Studio 自带 JBR 的官方 Bridge 启动参数。
 * 输入：扩展资源根。
 * 输出：Java 可执行文件及官方 JAR classpath；不检查固定版本号。
 * 验证：npm run typecheck；生产入口由 profiler-session 测试的执行器注入隔离。
 */
function javaBridgeCommand(extensionRoot: string): { java: string; classpath: string; mainClass: string } {
  const java = resolveStudioJava();
  const resources = path.join(extensionRoot, 'resources', 'profilers');
  const bridge = path.join(resources, 'profiler-bridge.jar');
  if (!fs.existsSync(bridge)) throw new Error(`官方 Profiler Bridge 缺失：${bridge}`);
  return { java, classpath: `${bridge}${path.delimiter}${path.join(resources, '*')}`, mainClass: 'android.profiler.bridge.BridgeMain' };
}

/**
 * 功能：运行 parser Bridge 并严格分离 stdout JSON 与 stderr 诊断。
 * 输入：Studio 自带的 Java、Bridge 参数和单行 NDJSON；输出仅为 stdout，stderr 警告不进入 JSON。
 * 验证：tests/profiler-parser-bridge.test.js 的 simpleperf fixture 和错误协议断言。
 */
function runJavaBridge(java: string, args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(java, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error((stderr || stdout || error.message).trim()));
        return;
      }
      resolve(stdout);
    });
    child.stdin?.end(input);
  });
}

/**
 * 功能：为生产会话提供真实 ADB、官方 Java Bridge 和设备枚举执行器。
 * 输入：扩展安装根，用于定位官方 profiler-bridge.jar、transport 和 simpleperf 资源。
 * 输出：严格数组参数的执行器；Bridge/ADB 官方失败直接传播 stderr 或退出状态。
 * 验证：tests/profiler-session.test.js 使用注入执行器；tests/profiler-parser-bridge.test.js 验证 Bridge 解析器。
 */
function productionExecutor(extensionRoot: string): ProfilerSessionExecutor {
  const javaCommand = () => javaBridgeCommand(extensionRoot);
  const adb = new AdbSmartSocket();
  return {
    runBuffer,
    run,
    spawn: spawnLineProcess,
    spawnJavaBridge: args => {
      const command = javaCommand();
      return spawnLineProcess(command.java, ['-cp', command.classpath, command.mainClass, ...args]);
    },
    readAppSnapshot: (serial, signal) => adb.transportCommand(serial, 'track-app', signal),
    listDevices,
    parseBridge: async (operation, input, traceId, signal) => {
      signal?.throwIfAborted();
      const command = javaCommand();
      const output = await runJavaBridge(command.java, ['-cp', command.classpath, command.mainClass], JSON.stringify({ operation, input, traceId }) + '\n');
      signal?.throwIfAborted();
      let parsed: Omit<ProfilerParseResult, 'rawFile' | 'convertedFile'>;
      try { parsed = JSON.parse(output) as Omit<ProfilerParseResult, 'rawFile' | 'convertedFile'>; }
      catch { throw new Error('Profiler Bridge 返回非法 JSON：' + output); }
      if (!parsed || parsed.ok !== true) throw new Error((parsed as { error?: string })?.error || 'Profiler Bridge 拒绝 trace');
      return parsed;
    },
  };
}

/**
 * 功能：管理一次严格绑定串号、PID、包名和 Transport session 的 Profiler 采集。
 * 输入：模式、串号、正整数 PID、合法包名及可选 AbortSignal；设备必须仍为 device。
 * 输出：start 仅在 Bridge 报告 recording 后返回；stop 仅在 Bridge 报告 captured 且 raw 非空后解析。
 * 验证：node --test tests/profiler-session.test.js；真实设备链路需另行执行有设备的 Transport probe。
 */
export class ProfilerSessionController {
  private readonly executor: ProfilerSessionExecutor;
  private readonly extensionRoot: string;
  private readonly simpleperfPath: (abi: string) => string | undefined;
  private readonly transportPath: (abi: string) => string | undefined;
  private readonly rawCacheDirectory: string;
  private readonly onState?: (snapshot: ProfilerSessionSnapshot) => void;
  private state: ProfilerState = 'preparing';
  private mode?: ProfilerMode;
  private serial?: string;
  private pid?: number;
  private packageName?: string;
  private abi?: string;
  private abiArch?: string;
  private api?: number;
  private traceId?: number;
  private remoteId?: string;
  private remoteDir?: string;
  private remoteTransport?: string;
  private remoteDaemonConfig?: string;
  private remoteSimpleperf?: string;
  private localDirectory?: string;
  private localConfig?: string;
  private localRaw?: string;
  private resultRaw?: string;
  private forwardPort?: number;
  private socketName?: string;
  private transport?: ProfilerProcessHandle;
  private configProcess?: ProfilerProcessHandle;
  private transportPid?: number;
  private bridge?: ProfilerProcessHandle;
  private bridgeRecording = false;
  private lastError?: string;
  private result?: ProfilerParseResult;
  private cleaned = false;

  constructor(options: ProfilerSessionOptions = {}) {
    this.extensionRoot = options.extensionRoot ?? process.cwd();
    const production = productionExecutor(this.extensionRoot);
    this.executor = { ...production, ...options.executor } as ProfilerSessionExecutor;
    this.simpleperfPath = options.simpleperfPath ?? (abi => {
      const candidate = path.join(this.extensionRoot, 'resources', 'profilers', 'simpleperf', abi, 'simpleperf');
      return fs.existsSync(candidate) ? candidate : undefined;
    });
    this.transportPath = options.transportPath ?? (abi => {
      const candidate = path.join(this.extensionRoot, 'resources', 'profilers', 'transport', abi, 'transport');
      return fs.existsSync(candidate) ? candidate : undefined;
    });
    this.rawCacheDirectory = options.rawCacheDirectory ?? path.join(os.homedir(), '.vscode-android-tools', 'profiler-cache');
    this.onState = options.onState;
  }

  /** 功能：读取当前会话快照；输入无；输出可序列化状态；验证：Profiler 会话状态断言。 */
  snapshot(): ProfilerSessionSnapshot {
    return {
      state: this.state,
      mode: this.mode ?? 'art',
      serial: this.serial ?? '',
      pid: this.pid ?? 0,
      packageName: this.packageName ?? '',
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(this.result ? { result: this.result } : {}),
    };
  }

  /** 功能：读取指定设备的运行应用与包配置；输入串号和取消信号；输出带真实包标记的进程列表；验证：Profiler 会话测试。 */
  async listProcesses(serial: string, signal?: AbortSignal): Promise<ProfilerProcess[]> {
    this.requireSerial(serial);
    const devices = await this.executor.listDevices();
    this.requireDevice(devices, serial);
    const ps = await this.adbText(serial, ['shell', 'ps', '-A', '-o', 'PID,UID,ARGS'], signal);
    const snapshot = await this.executor.readAppSnapshot(serial, signal);
    return readProcessCatalog(serial, snapshot, ps);
  }

  /** 功能：列出可用设备；输入可选取消信号；输出 adb devices 的 device 状态；验证：Profiler 准备区域。 */
  async listAvailableDevices(signal?: AbortSignal): Promise<Device[]> {
    signal?.throwIfAborted();
    const devices = await this.executor.listDevices();
    signal?.throwIfAborted();
    return devices.filter(device => device.state === 'device');
  }

  /**
   * 功能：验证设备/API/ABI/PID，并准备官方 Transport daemon、forward 和 Java Bridge capture。
   * 输入：模式、串号、PID、包名及取消信号；PID 必须仍属于选定包名。
   * 输出：仅在 Bridge 输出 state=recording 后返回 recording 快照。
   * 验证：tests/profiler-session.test.js 覆盖官方参数顺序、精确 PID/session 和失败清理。
   */
  async start(mode: ProfilerMode, serial: string, pid: number, packageName: string, signal?: AbortSignal): Promise<ProfilerSessionSnapshot> {
    if ((this.state === 'preparing' && this.serial !== undefined) || this.state === 'recording' || this.state === 'stopping' || this.state === 'pulling' || this.state === 'parsing') throw new Error('Profiler session is already active');
    this.resetSession(mode, serial, pid, packageName);
    this.transition('preparing');
    try {
      signal?.throwIfAborted();
      const target = await this.validateTarget(mode, serial, pid, packageName, signal);
      this.api = await this.deviceApi(serial, signal);
      if (this.api < 26) throw new Error(`官方 CPU Profiler requires Android API >= 26；设备 API 为 ${this.api}`);
      this.abiArch = target.architecture;
      this.abi = await this.deviceAbi(serial, signal);
      this.traceId = nextTraceId++;
      this.prepareFiles();
      await this.prepareRemote(signal);
      await this.startTransport(signal);
      await this.startBridgeCapture(signal);
      signal?.throwIfAborted();
      this.transition('recording');
      return this.snapshot();
    } catch (error) {
      await this.failOrCancel(error);
      throw error;
    }
  }

  /**
   * 功能：向官方 Bridge 发送 stop，等待 captured，校验非空 raw，清理并调用官方 parser。
   * 输入：可选取消信号；必须存在 recording 会话。
   * 输出：completed 快照及官方线程/调用树；Bridge/Transport 失败原样抛出。
   * 验证：tests/profiler-session.test.js 覆盖 stop\\n、captured、raw、forward、PID 和远端目录清理。
   */
  async stop(signal?: AbortSignal): Promise<ProfilerSessionSnapshot> {
    if (this.state !== 'recording') throw new Error('Profiler session is not recording');
    this.transition('stopping');
    try {
      signal?.throwIfAborted();
      const bridge = this.bridge;
      if (!bridge || !this.bridgeRecording) throw new Error('官方 Bridge recording 句柄缺失');
      bridge.write('stop\n');
      const captured = await bridge.readLine(signal);
      this.requireBridgeState(captured, 'captured');
      const ended = await bridge.wait(signal);
      this.bridge = undefined;
      this.bridgeRecording = false;
      if (ended.code !== 0) throw new Error(ended.stderr?.trim() || `官方 Bridge capture 退出码为 ${ended.code ?? 'unknown'}`);
      this.transition('pulling');
      this.requireNonEmptyRaw();
      this.resultRaw = await this.copyResultRaw();
      this.transition('parsing');
      const input = this.mode === 'simpleperf' ? await this.convertSimpleperf(signal) : this.resultRaw;
      const parsed = await this.executor.parseBridge(this.mode === 'art' ? 'parseArt' : 'parseSimpleperf', input, this.traceId!, signal);
      await this.cleanup();
      if (!parsed || parsed.ok !== true) throw new Error('官方 Bridge parser 未返回成功结果');
      if (!parsed.trees?.length || parsed.samples <= 0) throw new Error(`${this.mode} 官方结果为空或没有样本`);
      this.result = { ...parsed, rawFile: this.resultRaw };
      this.transition('completed');
      return this.snapshot();
    } catch (error) {
      await this.failOrCancel(error);
      throw error;
    }
  }

  /**
   * 功能：清理本次会话拥有的 Bridge、Transport PID、forward 和远端目录。
   * 输入：无；远端 PID 清理前必须确认 /proc/<pid>/exe 等于本次 transport 路径。
   * 输出：清理完成或聚合抛出所有实际错误；不使用 pkill、不删除其他会话资源。
   * 验证：tests/profiler-session.test.js 的 cleanup 顺序、错误传播和重复 cleanup 用例。
   */
  async cleanup(): Promise<void> {
    if (this.cleaned) return;
    const errors: unknown[] = [];
    const serial = this.serial;
    if (this.bridge) {
      try {
        if (this.bridgeRecording) this.bridge.write('stop\n');
      } catch (error) { errors.push(error); }
      try { this.bridge.closeTransport(); } catch (error) { errors.push(error); }
      this.bridge = undefined;
      this.bridgeRecording = false;
    }
    if (this.configProcess) {
      try { this.configProcess.closeTransport(); } catch (error) { errors.push(error); }
      this.configProcess = undefined;
    }
    if (serial && this.transportPid && this.remoteTransport) {
      try {
        const executable = (await this.adbText(serial, ['shell', 'readlink', `/proc/${this.transportPid}/exe`])).trim();
        if (executable && executable !== this.remoteTransport) throw new Error(`拒绝清理非本次 Transport PID ${this.transportPid}：${executable}`);
        if (executable === this.remoteTransport) await this.adb(serial, ['shell', 'kill', '-TERM', String(this.transportPid)]);
      } catch (error) { errors.push(error); }
      this.transportPid = undefined;
    }
    if (this.transport) {
      try { this.transport.closeTransport(); } catch (error) { errors.push(error); }
      this.transport = undefined;
    }
    if (serial && this.forwardPort !== undefined) {
      try { await this.adb(serial, ['forward', '--remove', `tcp:${this.forwardPort}`]); } catch (error) { errors.push(error); }
      this.forwardPort = undefined;
    }
    if (serial && this.remoteDir) {
      try { await this.adb(serial, ['shell', 'rm', '-rf', this.remoteDir]); } catch (error) { errors.push(error); }
    }
    if (this.localDirectory) {
      try { fs.rmSync(this.localDirectory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      this.localDirectory = undefined;
      this.localConfig = undefined;
      this.localRaw = undefined;
    }
    this.cleaned = true;
    if (errors.length) throw new Error('Profiler cleanup failed: ' + errors.map(String).join('; '));
  }

  private resetSession(mode: ProfilerMode, serial: string, pid: number, packageName: string): void {
    this.mode = mode;
    this.serial = serial;
    this.pid = pid;
    this.packageName = packageName;
    this.abi = undefined;
    this.abiArch = undefined;
    this.api = undefined;
    this.traceId = undefined;
    this.remoteId = undefined;
    this.remoteDir = undefined;
    this.remoteTransport = undefined;
    this.remoteDaemonConfig = undefined;
    this.remoteSimpleperf = undefined;
    this.localDirectory = undefined;
    this.localConfig = undefined;
    this.localRaw = undefined;
    this.resultRaw = undefined;
    this.forwardPort = undefined;
    this.socketName = undefined;
    this.transport = undefined;
    this.transportPid = undefined;
    this.bridge = undefined;
    this.bridgeRecording = false;
    this.lastError = undefined;
    this.result = undefined;
    this.cleaned = false;
  }

  /**
   * 功能：创建本次采集的临时本地和远端路径。
   * 输入：已分配 traceId 和 mode；输出：唯一目录、配置、raw 与远端资源路径；目录由 cleanup 删除。
   * 验证：tests/profiler-session.test.js 断言完成、失败、取消后的临时目录生命周期。
   */
  private prepareFiles(): void {
    if (!this.traceId || !this.mode) throw new Error('Profiler trace identity is missing');
    this.remoteId = randomUUID();
    this.remoteDir = `/data/local/tmp/vscode-profiler-${this.remoteId}`;
    this.socketName = `vscode-profiler-${this.remoteId}`;
    this.localDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-android-profiler-'));
    this.localConfig = path.join(this.localDirectory, 'daemon.config');
    this.localRaw = path.join(this.localDirectory, `${this.mode}-${this.traceId}.trace`);
    this.remoteTransport = `${this.remoteDir}/transport`;
    this.remoteDaemonConfig = `${this.remoteDir}/daemon.config`;
  }

  private async prepareRemote(signal?: AbortSignal): Promise<void> {
    if (!this.serial || !this.remoteDir || !this.remoteTransport || !this.remoteDaemonConfig || !this.localConfig || !this.socketName || !this.abi) throw new Error('Profiler official resource paths are missing');
    const transport = this.transportPath(this.abi);
    if (!transport) throw new Error(`官方 transport 资源缺失：未提供 ABI ${this.abi}`);
    await this.adb(this.serial, ['shell', 'mkdir', this.remoteDir], signal);
    // Bridge config 只写入本次唯一 abstract socket，避免复用其他 profiler daemon。
    this.configProcess = this.executor.spawnJavaBridge(['config', this.localConfig, this.socketName]);
    try {
      const configResult = await this.configProcess.wait(signal);
      if (configResult.code !== 0) throw new Error(configResult.stderr?.trim() || `官方 Bridge config 退出码为 ${configResult.code ?? 'unknown'}`);
    } finally {
      try { this.configProcess.closeTransport(); } finally { this.configProcess = undefined; }
    }
    await this.adb(this.serial, ['push', transport, this.remoteTransport], signal);
    await this.adb(this.serial, ['shell', 'chmod', '700', this.remoteTransport], signal);
    await this.adb(this.serial, ['push', this.localConfig, this.remoteDaemonConfig], signal);
    await this.adb(this.serial, ['shell', 'chmod', '600', this.remoteDaemonConfig], signal);
    if (this.mode === 'simpleperf' && this.api !== undefined && this.api < 29) {
      const arch = this.abiArch;
      const abi = Object.keys(ABI_ARCH).find(key => ABI_ARCH[key] === arch)!;
      const simpleperf = this.simpleperfPath(abi);
      if (!simpleperf) throw new Error(`官方 simpleperf 资源缺失：未提供 ABI ${abi}`);
      this.remoteSimpleperf = `${this.remoteDir}/simpleperf_${arch}`;
      await this.adb(this.serial, ['push', simpleperf, this.remoteSimpleperf], signal);
      await this.adb(this.serial, ['shell', 'chmod', '700', this.remoteSimpleperf], signal);
    }
    const portText = (await this.adbText(this.serial, ['forward', 'tcp:0', `localabstract:${this.socketName}`], signal)).trim();
    const port = Number(portText);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw new Error(`ADB forward 未返回有效端口：${portText || '(empty)'}`);
    this.forwardPort = port;
  }

  private async startTransport(signal?: AbortSignal): Promise<void> {
    if (!this.serial || !this.remoteTransport || !this.remoteDaemonConfig) throw new Error('Profiler Transport paths are missing');
    const command = `echo $$; exec ${this.remoteTransport} --config_file=${this.remoteDaemonConfig} --experimental_pipeline`;
    // 官方 probe 已确认该启动参数；仅用 adb shell 执行固定路径和固定参数，不接受用户命令片段。
    this.transport = this.executor.spawn(adbPath(), ['-s', this.serial, 'shell', command]);
    const firstLine = await this.transport.readLine(signal);
    const pid = Number(firstLine.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`官方 Transport 启动器首行不是有效远端 PID：${firstLine}`);
    this.transportPid = pid;
    await this.verifyTransportPid(signal);
  }

  private async verifyTransportPid(signal?: AbortSignal): Promise<void> {
    if (!this.serial || !this.transportPid || !this.remoteTransport) throw new Error('Profiler Transport PID is missing');
    const executable = (await this.adbText(this.serial, ['shell', 'readlink', `/proc/${this.transportPid}/exe`], signal)).trim();
    if (executable !== this.remoteTransport) throw new Error(`官方 Transport PID ${this.transportPid} executable 不匹配：${executable || '(empty)'}`);
  }

  private async startBridgeCapture(signal?: AbortSignal): Promise<void> {
    if (!this.forwardPort || !this.pid || !this.packageName || !this.abiArch || !this.remoteDir || !this.localRaw || !this.mode) throw new Error('Profiler Bridge capture 参数缺失');
    // Bridge capture 负责官方 BEGIN/START/STOP/下载；Node 只控制 stop、状态读取和资源清理。
    this.bridge = this.executor.spawnJavaBridge(['capture', String(this.forwardPort), String(this.pid), this.packageName, this.abiArch, this.remoteDir, this.mode, this.localRaw]);
    const recording = await this.bridge.readLine(signal);
    this.requireBridgeState(recording, 'recording');
    this.bridgeRecording = true;
  }

  private requireBridgeState(line: string, expected: 'recording' | 'captured'): void {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error(`官方 Bridge 返回非法状态：${line}`); }
    if (!value || typeof value !== 'object' || (value as { state?: unknown }).state !== expected) {
      const state = value && typeof value === 'object' ? (value as { state?: unknown }).state : undefined;
      throw new Error(`官方 Bridge 状态失败：期望 ${expected}，实际 ${String(state ?? line)}`);
    }
  }

  /** 功能：由官方宿主 simpleperf 转换原始 perf.data；输入本次采集及取消信号；输出供官方解析器读取的 protobuf 路径；验证：profiler-session.test.js。 */
  private async convertSimpleperf(signal?: AbortSignal): Promise<string> {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Callstack Sample host conversion is available on Windows x64 only');
    const binary = path.join(this.extensionRoot, 'resources/profilers/simpleperf/windows-x86_64/simpleperf.exe');
    const input = this.localRaw!;
    const output = path.join(this.localDirectory!, 'callstack-report.trace');
    await this.executor.runBuffer(binary, ['report-sample', '--protobuf', '--show-callchain', '-i', input, '-o', output], signal);
    return output;
  }

  /**
   * 功能：把已验证的临时 raw 复制到用户缓存目录，保留 UI 下载能力并允许删除会话临时目录。
   * 输入：本次 localRaw；输出：明确的 ~/.vscode-android-tools/profiler-cache/<traceId>.trace 路径。
   * 验证：tests/profiler-session.test.js 断言临时目录被删且 result.rawFile 仍可读取。
   */
  private async copyResultRaw(): Promise<string> {
    if (!this.localRaw || !this.traceId || !this.mode) throw new Error('Profiler raw 文件路径缺失');
    fs.mkdirSync(this.rawCacheDirectory, { recursive: true });
    const resultRaw = path.join(this.rawCacheDirectory, `${this.mode}-${this.traceId}.trace`);
    fs.copyFileSync(this.localRaw, resultRaw);
    return resultRaw;
  }

  /**
   * 功能：确认官方 Transport 已生成非空 raw 文件。
   * 输入：本次 localRaw；输出：无；空文件或缺失文件抛出错误。
   * 验证：tests/profiler-session.test.js 的空 raw 失败场景。
   */
  private requireNonEmptyRaw(): void {
    if (!this.localRaw || !fs.existsSync(this.localRaw)) throw new Error('官方 Transport 没有生成 raw 文件');
    const size = fs.statSync(this.localRaw).size;
    if (size <= 0) throw new Error('官方 Transport 生成了空 raw 文件');
  }

  /** 功能：重新核对设备上的目标与任务资格；输入模式、串号、PID 和包名；输出当前实际进程；验证：profiler-session.test.js。 */
  private async validateTarget(mode: ProfilerMode, serial: string, pid: number, packageName: string, signal?: AbortSignal): Promise<ProfilerProcess> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid Profiler PID');
    if (!PACKAGE.test(packageName)) throw new Error('Invalid Android package name');
    const target = (await this.listProcesses(serial, signal)).find(row => row.pid === pid && row.packageName === packageName);
    if (!target) throw new Error(`Selected PID ${pid} is not owned by an eligible ${packageName} process on device ${serial}`);
    if (mode === 'art' && target.manifestConfiguration !== 'Debuggable') throw new Error('Method Recording requires a debuggable process');
    if (!Object.values(ABI_ARCH).includes(target.architecture)) throw new Error(`Unsupported Profiler process architecture: ${target.architecture}`);
    return target;
  }

  private async deviceApi(serial: string, signal?: AbortSignal): Promise<number> {
    const value = Number((await this.adbText(serial, ['shell', 'getprop', 'ro.build.version.sdk'], signal)).trim());
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Unable to read Android API level');
    return value;
  }

  /** 功能：按设备主 ABI 选择 Transport；输入设备串号和取消信号；输出官方资源目录名；验证：profiler-session.test.js。 */
  private async deviceAbi(serial: string, signal?: AbortSignal): Promise<string> {
    const abi = (await this.adbText(serial, ['shell', 'getprop', 'ro.product.cpu.abi'], signal)).trim();
    if (!ABI.has(abi)) throw new Error(`Unsupported Profiler device ABI: ${abi}`);
    return abi;
  }

  private requireSerial(serial: string): void { if (typeof serial !== 'string' || !serial.trim() || /[\r\n\x00]/.test(serial)) throw new Error('Invalid Android device serial'); }
  private requireDevice(devices: Device[], serial: string): Device {
    const device = devices.find(item => item.serial === serial);
    if (!device) throw new Error(`Android device not found: ${serial}`);
    if (device.state !== 'device') throw new Error(`Android device is not ready: ${serial} (${device.state})`);
    return device;
  }

  private async adb(serial: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    const output = await this.executor.runBuffer(adbPath(), ['-s', serial, ...args], signal);
    signal?.throwIfAborted();
    return output;
  }
  private async adbText(serial: string, args: string[], signal?: AbortSignal): Promise<string> { return (await this.adb(serial, args, signal)).toString('utf8'); }

  private transition(state: ProfilerState): void { this.state = state; this.onState?.(this.snapshot()); }
  /**
   * 功能：把异常映射为 cancelled/failed，并保证会话资源与失败时的缓存 raw 都被清理。
   * 输入：采集或解析异常；输出：更新错误文本和终态；成功结果的缓存 raw 不删除。
   * 验证：tests/profiler-session.test.js 覆盖 config Abort、Transport 失败、空 raw 和解析失败。
   */
  private async failOrCancel(error: unknown): Promise<void> {
    const cancelled = (error instanceof Error && error.name === 'AbortError') || /cancel/i.test(String(error));
    this.lastError = String(error);
    try { await this.cleanup(); } catch (cleanupError) { this.lastError += '; ' + String(cleanupError); }
    if (!this.result && this.resultRaw) {
      try { fs.rmSync(this.resultRaw, { force: true }); } catch (cleanupError) { this.lastError += '; ' + String(cleanupError); }
      this.resultRaw = undefined;
    }
    this.transition(cancelled ? 'cancelled' : 'failed');
  }
}
