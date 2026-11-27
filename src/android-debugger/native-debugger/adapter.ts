import * as path from 'node:path';
import * as vscode from 'vscode';
import type { DebugDevice } from '../device';
import * as android from './upstream/src/android';
import type { NativeConnection } from './contracts';
import { nativeToolchainOverrides, resolveNativeToolchain, validateNativeAbis } from './nativeToolchain';
import { nativeLibraryCommands, selectNativeLibraries } from './nativeSymbols';
import { NativeForwardLease } from './forwardLease';
import { readProjectLocalConfig } from '../../projectLocalConfig';

/** 当前项目的只读包名与 ABI 来源；未知返回 undefined，读取错误直接传播。 */
export type NativePackageResolver = (folder?: vscode.WorkspaceFolder) => string | { packageName?: string; abiSupported?: string[] } | undefined;

/** 功能：解析最终路径；输入路径及明确基目录；输出绝对路径，拒绝控制字符、变量和隐式工作目录。 */
function absolutePath(value: unknown, base?: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || value.includes('${')) throw new Error('Invalid or unresolved Native path');
  if (path.isAbsolute(value)) return path.normalize(value);
  if (!base || !path.isAbsolute(base)) throw new Error('Relative Native path requires an absolute project root');
  // Windows 盘符相对路径与根相对路径不能借项目根解释。
  if (path.win32.parse(value).root) throw new Error('Invalid Native relative path');
  return path.resolve(base, value);
}

/** 功能：检查引擎字符串列表；输入配置值与字段名；输出结构错误，不改变用户命令语义。 */
function stringArray(value: unknown, name: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || /[\0\r\n]/.test(item))) throw new Error('Invalid Native ' + name + ': expected a string array without command separators');
}

/** 功能：规范化用户 PID；输入数字或十进制数字字符串；输出正安全整数，拒绝隐式类型转换。 */
function processId(value: unknown): number {
  const result = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result <= 0) throw new Error('Invalid Native PID: expected a positive safe integer');
  return result;
}

/**
 * 功能：为已确认设备和 PID 准备 Native 连接；Dual 无库时明确不启用，Native-only 可无符号附加。
 * 输入：公开配置、真实目标身份、取消信号、项目目录及逐行诊断回调；SDK 仅取 Android 项目的共享解析结果，配置只允许覆盖 NDK。
 * 输出：拥有 server/转发的连接，或 Dual 无项目符号时的 undefined；错误直接传播，不切换其他调试器。
 * 验证：node --test tests/native-codelldb.test.js tests/native-toolchain.test.js。
 */
export async function prepareNativeConnection(input: vscode.DebugConfiguration, pid: number, device: DebugDevice, signal: AbortSignal, folder: vscode.WorkspaceFolder | undefined, diagnostic: (message: string) => void): Promise<NativeConnection | undefined> {
  /** 功能：隔离单次诊断回调故障；输入阶段信息；输出诊断或 W 警告，不影响调试资源状态；验证：tests/native-codelldb.test.js。 */
  const report = (message: string): void => {
    try { diagnostic?.(message); } catch (error) { console.warn('W: Native 调试诊断输出失败', error); }
  };
  signal.throwIfAborted();
  if (input.type === 'android-jvm' || input.mode === 'java') throw new Error('Java configuration must not prepare a Native connection');
  if (typeof pid !== 'number' || processId(pid) !== pid) throw new Error('Native connection requires a positive integer PID');
  // 先验证原始结构，所有用户 PID 别名均须与已解析目标一致。
  nativeToolchainOverrides(input.native);
  const native = { ...input.native };
  for (const source of [input, native]) for (const key of ['pid', 'processId']) {
    if (source[key] !== undefined && processId(source[key]) !== pid) throw new Error('Invalid or conflicting Native PID');
  }
  const serial = device.serial;
  if (typeof serial !== 'string' || !/^[\w.:-]+$/.test(serial) || ['auto', 'select', 'last-selected'].includes(serial)) throw new Error('Invalid Native device serial');
  if (input.serial !== undefined && input.serial !== serial) throw new Error('Conflicting Native device serial');
  const packageName = input.packageName;
  if (typeof packageName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(packageName)) throw new Error('A valid package name is required');
  const base = folder ? absolutePath(folder.uri.fsPath) : undefined;
  const androidRoot = device.projectRoot === undefined
    ? input.androidProjectRoot === undefined ? base : absolutePath(input.androidProjectRoot, base)
    : absolutePath(device.projectRoot, base);
  for (const source of [input, native]) {
    if (source.androidProjectRoot !== undefined && absolutePath(source.androidProjectRoot, base ?? androidRoot) !== androidRoot) throw new Error('Conflicting Native Android project root');
  }
  // Android 根用于设备和工具链；显式 Native 根用于源码、符号与相对路径，不要求与 Java 根相同。
  const explicitRoot = native.projectRoot ?? input.projectRoot;
  const projectRoot = explicitRoot === undefined ? androidRoot : absolutePath(explicitRoot, base ?? androidRoot);
  const options = { ...input, ...native };
  for (const key of ['initCommands', 'preRunCommands', 'exitCommands', 'postRunCommands', 'sourcePaths', 'symbolSearchPaths']) {
    for (const source of [input, native]) if (source[key] !== undefined) stringArray(source[key], key);
    if (options[key] !== undefined) options[key] = [...options[key]];
  }
  for (const key of ['sourcePaths', 'symbolSearchPaths']) {
    if (options[key] !== undefined) options[key] = options[key].map((value: string) => absolutePath(value, projectRoot));
  }
  if (options.sourceMap !== undefined) {
    if (!options.sourceMap || typeof options.sourceMap !== 'object' || Array.isArray(options.sourceMap)) throw new Error('Invalid Native sourceMap');
    options.sourceMap = Object.fromEntries(Object.entries(options.sourceMap).map(([from, to]) => [absolutePath(from, projectRoot), absolutePath(to, projectRoot)]));
  }
  const stopOnEntry = options.stopOnEntry ?? false;
  if (typeof stopOnEntry !== 'boolean') throw new Error('Native stopOnEntry must be a boolean');
  const overrides = nativeToolchainOverrides(native);
  if (overrides.ndkRoot !== undefined) overrides.ndkRoot = absolutePath(overrides.ndkRoot, projectRoot);
  validateNativeAbis(native);
  report('读取目标 PID 的实际架构');
  const abi = await device.processAbi(packageName, pid, signal);
  signal.throwIfAborted();
  report('进程 ABI：' + abi);
  validateNativeAbis({ abiSupported: [abi] });
  if ((native.abi !== undefined && native.abi !== abi) || (native.abiSupported && !native.abiSupported.includes(abi))) throw new Error('Native ABI does not match target process: ' + abi);
  // 配置来源按职责选择，不在一次搜索失败后更换范围：launch 显式非空路径优先，否则使用本项目本机配置，均未指定才扫描项目产物。
  const configuredSymbols = options.symbolSearchPaths;
  const symbolPaths = configuredSymbols?.length ? configuredSymbols : readProjectLocalConfig(androidRoot).debugger?.symbolSearchPaths ?? [];
  const libraries = await selectNativeLibraries(symbolPaths, { projectRoot, abi, signal });
  report(`项目符号发现完成：${libraries.length} 个库`);
  for (const library of libraries) report('项目符号库：' + library);
  if (!libraries.length && input.mode === 'dual') return undefined;
  if (!libraries.length) report('未发现项目符号库：Native-only 仍附加实际进程，不加载项目符号。');
  report('解析 Native 工具链并复用已确认设备');
  const toolchain = resolveNativeToolchain(androidRoot, overrides);
  const target = { udid: serial, state: 'device' };
  let server: Awaited<ReturnType<typeof android.startLldbServer>> | undefined;
  let forwarding: NativeForwardLease | undefined;
  let closing: Promise<void> | undefined;
  /** 功能：一次结算两项明确资源；输入无；输出共享关闭Promise，保留每项清理失败。 */
  const close = (): Promise<void> => closing ??= Promise.resolve().then(async () => {
    const results = await Promise.allSettled([Promise.resolve().then(() => server?.stop()), Promise.resolve().then(() => forwarding?.close())]);
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Native server and forward cleanup failed');
  });
  const backend = android.getDeviceAdb(target, toolchain);
  report('并行部署 lldb-server 与记录 Native 转发基线');
  const deployment = android.startLldbServer(backend, packageName, abi, toolchain, report, signal);
  const forwardingPreparation = NativeForwardLease.create(serial, backend);
  try {
    const [deploymentResult, forwardingResult] = await Promise.allSettled([deployment, forwardingPreparation]);
    if (deploymentResult.status === 'fulfilled') server = deploymentResult.value;
    if (forwardingResult.status === 'fulfilled') forwarding = forwardingResult.value;
    const failures = [deploymentResult, forwardingResult].filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Native preparation failed');
    signal.throwIfAborted();
    if (!server) throw new Error('Native preparation did not produce required server');
    if (typeof server.socket !== 'string' || !/^\/?[\w./-]+$/.test(server.socket)) throw new Error('Invalid Native server socket');
    const libraryCommands = nativeLibraryCommands(libraries);
    if (!forwarding) throw new Error('Native forwarding preparation did not produce a lease');
    const config: vscode.DebugConfiguration = {
      ...options, type: 'lldb', request: 'attach', pid, processId: pid, serial, packageName,
      projectRoot, androidProjectRoot: androidRoot, androidAbi: abi, androidLldbServerSocket: server.socket,
      platform: 'remote-android', stopOnEntry,
      initCommands: [forwarding.command, 'platform select remote-android', `platform connect unix-abstract-connect://[${serial}]${server.socket}`,
        'settings set plugin.jit-loader.gdb.enable off', ...(options.initCommands ?? [])],
      preRunCommands: ['process handle SIGBUS SIGSEGV --pass true --stop false --notify false', ...(options.preRunCommands ?? [])],
      postRunCommands: [...libraryCommands, ...(options.postRunCommands ?? [])],
      exitCommands: [...(options.exitCommands ?? []), 'log disable lldb platform'],
    };
    for (const key of ['signal', 'native', 'java', 'android', 'mode', 'target', 'apkPath', 'launchActivity', 'resumeProcess',
      'androidSourceRoots',
      'abi', 'abiSupported', 'sdkRoot', 'ndkRoot', 'hostName', 'port', 'adapterJvmArgs', 'classPaths', 'modulePaths', 'projectName', 'stepFilters']) delete config[key];
    return { config, close };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Native connection preparation and rollback failed'); }
    throw error;
  }
}
