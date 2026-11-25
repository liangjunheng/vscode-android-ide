import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { ADB, Device } from 'appium-adb';
import { adbPath } from '../../../../sdk';
import { findLldbServer, NativeToolchain } from '../../nativeToolchain';
import { adbServerPort } from '../../../../adb-server/adb-server';

/** 功能：为已确认设备创建唯一 ADB 通道；输入设备与本轮工具链；输出指定串号的客户端，不枚举设备或重复启动 ADB server。 */
export function getDeviceAdb(device: Device, toolchain: NativeToolchain): ADB {
  const port = adbServerPort();
  if (port === undefined) throw new Error('专用 ADB server 尚未启动');
  const backend = new ADB({ sdkRoot: toolchain.sdkRoot, adbPort: port, executable: { path: toolchain.adb, defaultArgs: [] } });
  backend.setDevice(device);
  return backend;
}

/** 功能：读取显式 APK 的真实包名；输入 APK 路径；输出包名，解析错误直接传播，不要求无关的 NDK。 */
export async function getPackageNameFromApk(apkPath: string, projectRoot?: string): Promise<string> {
  const port = adbServerPort();
  if (port === undefined) throw new Error('专用 ADB server 尚未启动');
  const backend = new ADB({ adbPort: port, executable: { path: adbPath(projectRoot), defaultArgs: [] } });
  const info = await backend.getApkInfo(apkPath);
  if (!('name' in info) || typeof info.name !== 'string') throw new Error('APK package name is missing: ' + apkPath);
  return info.name;
}

/**
 * 功能：经 ADB 直接运行本轮独占的 lldb-server，不使用自定义设备程序。
 * 输入：ADB、包名、真实 ABI、工具链、诊断和取消信号；输出仅在原生 socket-file 回执匹配后交付 socket 与幂等 stop。
 * PID 仅证明归属；lldb-server 在 listen 成功后原子写回执文件，限时等待该文件，不重试调试连接。
 * 验证：tests/native-runtime.test.js 的 PID/监听分离、回执匹配、分片、提前退出与清理用例。
 * 停止：按回执 PID 与唯一部署路径核对归属，终止本轮进程并等待 ADB 子进程退出，再删除目录。
 */
export async function startLldbServer(backend: ADB, packageName: string, abi: string, toolchain: NativeToolchain, diagnostic: (message: string) => void, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(packageName)) throw new Error('A valid package name is required');
  /** 功能：输出阶段诊断；输入文本；输出失败仅记录 W，不改变设备资源状态。 */
  const report = (message: string): void => {
    try { diagnostic(message); } catch (error) { console.warn('W: Native server 诊断输出失败', error); }
  };
  const localServer = findLldbServer(toolchain.ndkRoot, abi);
  const identity = randomBytes(16).toString('hex');
  const temporary = `/data/local/tmp/android-debug-${identity}`;
  const directory = `/data/data/${packageName}/android-debug/${identity}`;
  const serverPath = directory + '/lldb-server';
  const readyFile = directory + '/listening';
  const socket = `/${packageName}/platform-${identity}.sock`;
  const marker = 'ANDROID_LLDB_PROCESS_' + identity;
  report('使用 lldb-server：' + localServer);
  /** 功能：删除本轮远端文件；输入无；输出清理完成，不触碰其他运行。 */
  const remove = async (): Promise<void> => {
    await backend.shell(`run-as ${packageName} rm -rf ${directory} && rm -f ${temporary}`);
  };
  try {
    report('传输 lldb-server');
    await backend.push(localServer, temporary);
    await backend.shell(`run-as ${packageName} mkdir -p ${directory} && cat ${temporary} | run-as ${packageName} sh -c 'cat > ${serverPath} && chmod 700 ${serverPath}' && rm -f ${temporary}`);
    signal.throwIfAborted();
  } catch (error) {
    try { await remove(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native deployment and cleanup failed'); }
    throw error;
  }
  // shell 与 exec 后的 server 使用同一 PID；回执只用于所有权，不宣称 socket 已监听。
  const command = `run-as ${packageName} sh -c 'printf "${marker}\\t%d\\n" "$$"; exec ${serverPath} platform --listen unix-abstract://${socket} --socket-file ${readyFile}'`;
  const process = backend.createSubProcess(['shell', command]);
  let pid: number | undefined;
  let exited = false;
  let resolveExit!: () => void;
  let rejectEarly!: (error: Error) => void;
  const closed = new Promise<void>(resolve => { resolveExit = resolve; });
  const earlyExit = new Promise<never>((_resolve, reject) => { rejectEarly = reject; });
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(signal.reason); });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let timeout!: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Native server did not publish its listening socket within 30000ms')), 30000);
  });
  /** 功能：结算远端服务的 ADB 进程退出；输入真实退出原因；输出启动等待拒绝及清理退出屏障。 */
  const onExit = (code: number | null, signal: string | null): void => {
    exited = true;
    resolveExit();
    rejectEarly(new Error('Native server exited: ' + (code ?? signal)));
  };
  process.on('exit', onExit);
  let closing: Promise<void> | undefined;
  /** 功能：核对 PID 与唯一命令路径后停止；输入无；输出实际退出后回收，权限和归属错误不得吞掉。 */
  const stop = (): Promise<void> => closing ??= (async () => {
    const errors: unknown[] = [];
    try {
      if (!exited && pid !== undefined) {
        // exec 前的 shell 命令与 exec 后的 server 命令都包含本轮唯一 serverPath，拒绝结束已复用 PID。
        await backend.shell(`run-as ${packageName} sh -c 'if [ -d /proc/${pid} ]; then command=$(tr "\\000" " " < /proc/${pid}/cmdline) || exit; case "$command" in *${serverPath}*) kill -TERM ${pid} ;; *) printf "Native process ownership changed: ${pid}\\n" >&2; exit 1 ;; esac; fi'`);
        await closed;
      } else if (!exited && process.isRunning) {
        // 尚未取得回执时只能结束本次拥有的 ADB 请求；不扫描或终止其他设备进程。
        await process.stop();
      }
    } catch (error) { errors.push(error); }
    if (!errors.length) {
      try { await remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Native server cleanup failed');
  })();
  let output = '';
  /** 功能：从分片输出读取本轮 PID 回执；输入 stdout；输出只记录完整行，回执不等于连接成功。 */
  const receive = (stdout: string): void => {
    output += stdout;
    const rows = output.split(/\r?\n/);
    output = rows.pop()!;
    for (const row of rows) {
      if (!row.startsWith(marker + '\t')) continue;
      const value = row.slice(marker.length + 1);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) throw new Error('Invalid Native process ownership receipt');
      pid = Number(value);
    }
  };
  process.on('output', (stdout, stderr) => {
    if (stdout.trim()) report('lldb-server stdout：' + stdout.trim());
    if (stderr.trim()) report('lldb-server stderr：' + stderr.trim());
  });
  try {
    report('经 ADB 直接启动 lldb-server');
    await Promise.race([process.start((stdout, stderr) => {
      receive(stdout);
      if (stderr.trim()) throw new Error('Native server startup failed: ' + stderr.trim());
      return pid !== undefined;
    }, 30000), earlyExit, cancelled, expired]);
    signal.throwIfAborted();
    // socket-file 由 lldb-server 在 bind/listen 成功后原子发布；未发布时仅等待，不尝试 CodeLLDB 连接。
    while (true) {
      signal.throwIfAborted();
      if (exited) throw new Error('Native server exited before listening');
      const receipt = await Promise.race([backend.shell(`run-as ${packageName} sh -c 'if [ -e ${readyFile} ]; then cat ${readyFile}; fi'`), earlyExit, cancelled, expired]);
      signal.throwIfAborted();
      if (receipt !== '') {
        if (receipt !== socket) throw new Error('Invalid Native listening receipt: ' + JSON.stringify(receipt));
        break;
      }
      // 这是原生就绪文件的检查间隔，不是固定启动延时；只有实际回执才允许交付配置。
      await Promise.race([wait(25, undefined, { signal }), earlyExit, cancelled, expired]);
    }
    if (exited) throw new Error('Native server exited before debugger connection');
    report(`lldb-server 监听已就绪：PID=${pid}；socket=${socket}；等待 CodeLLDB 实际附加确认`);
  } catch (error) {
    try { await stop(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native startup and cleanup failed'); }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
  }
  return { socket, stop };
}
