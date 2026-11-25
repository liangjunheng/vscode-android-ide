import { spawn, type ChildProcess } from 'node:child_process';
import * as net from 'node:net';
import { adbPath } from '../sdk';

type ServerState = { port: number; process: ChildProcess };

let state: ServerState | undefined;
let starting: Promise<number> | undefined;
let startingProcess: ChildProcess | undefined;
let previousSocket: string | undefined;

/**
 * 功能：在本机为扩展分配未占用的环回端口。
 * 输入：无；输出：可绑定的动态端口。
 * 验证：调试设备回归测试的动态端口场景。
 */
async function allocatePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('无法取得动态 ADB 端口'); }
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

/**
 * 功能：等待动态 ADB server 完成启动。
 * 输入：ADB 可执行文件、专用端口和启动子进程。
 * 输出：启动完成；失败时保留 server 原始输出和退出码。
 * 验证：调试设备回归测试的 server 启动场景。
 */
function waitForServer(port: number, child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '', settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; clearTimeout(timeout); child.off('exit', onExit).off('error', onError);
      child.stdout?.off('data', onData); child.stderr?.off('data', onData);
      if (error) reject(error); else resolve();
    };
    const onData = (value: Buffer | string) => { output += String(value); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error('专用 ADB server 提前退出：' + (code ?? signal ?? 'unknown') + (output.trim() ? '；' + output.trim() : '')));
    const onError = (error: Error) => finish(new Error('专用 ADB server 无法启动：' + error.message, { cause: error }));
    const probe = () => {
      if (settled) return;
      const socket = net.createConnection({ host: '127.0.0.1', port });
      socket.once('connect', () => { socket.destroy(); finish(); });
      socket.once('error', () => { socket.destroy(); if (!settled && child.exitCode === null && child.signalCode === null) setTimeout(probe, 20); });
    };
    const timeout = setTimeout(() => finish(new Error('专用 ADB server 启动超时')), 10000);
    child.stdout?.on('data', onData); child.stderr?.on('data', onData); child.once('exit', onExit).once('error', onError); probe();
  });
}

/**
 * 功能：启动并登记扩展专用 ADB server，同时发布统一连接地址。
 * 输入：可选项目根，用于解析本机 ADB。
 * 输出：动态端口；重复调用共享同一启动结果，不杀其他 server。
 * 验证：android-debugger.test.js 的动态端口和共享启动场景。
 */
export function ensureAdbServer(projectRoot?: string): Promise<number> {
  if (state) return Promise.resolve(state.port);
  return starting ??= (async () => {
    const port = await allocatePort();
    const adb = adbPath(projectRoot);
    const child = spawn(adb, ['-P', String(port), 'server', 'nodaemon'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    startingProcess = child;
    try {
      await waitForServer(port, child);
      previousSocket = process.env.ADB_SERVER_SOCKET;
      process.env.ADB_SERVER_SOCKET = 'tcp:127.0.0.1:' + port;
      state = { port, process: child };
      return port;
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await new Promise<void>(resolve => child.exitCode === null && child.signalCode === null ? child.once('exit', () => resolve()) : resolve());
      throw error;
    } finally {
      startingProcess = undefined;
    }
  })().finally(() => { starting = undefined; });
}

/** 功能：返回已登记的专用端口；输入无；输出端口或未启动状态。验证：调试配置绑定测试。 */
export function adbServerPort(): number | undefined { return state?.port; }

/**
 * 功能：停止扩展自己创建的 ADB server 并恢复外部环境变量。
 * 输入：无；输出：server 已退出；绝不发送默认 5037 的 kill-server。
 * 验证：调试设备回归测试的幂等停止和环境清理场景。
 */
export async function stopAdbServer(): Promise<void> {
  if (!state && starting) await starting.catch(() => undefined);
  const current = state;
  if (!current) {
    const pending = startingProcess;
    if (pending && pending.exitCode === null && pending.signalCode === null) {
      await new Promise<void>(resolve => { pending.once('exit', () => resolve()); pending.kill(); });
    }
    return;
  }
  state = undefined;
  if (process.env.ADB_SERVER_SOCKET === 'tcp:127.0.0.1:' + current.port) {
    if (previousSocket === undefined) delete process.env.ADB_SERVER_SOCKET;
    else process.env.ADB_SERVER_SOCKET = previousSocket;
  }
  previousSocket = undefined;
  if (current.process.exitCode !== null || current.process.signalCode !== null) return;
  await new Promise<void>(resolve => {
    const done = () => { current.process.off('exit', done); resolve(); };
    current.process.once('exit', done);
    current.process.kill();
  });
}
