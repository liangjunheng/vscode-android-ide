import * as fs from 'node:fs';
import * as path from 'node:path';
import { adbPath, sdkRoot } from '../../sdk';
import { readProjectLocalConfig } from '../../projectLocalConfig';
import { getRuntimeContext } from '../../runtimeContext';

export type AndroidAbi = 'armeabi' | 'armeabi-v7a' | 'arm64-v8a' | 'x86' | 'x86_64';
export const androidAbis: readonly AndroidAbi[] = ['armeabi', 'armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'];
/** launch.json 只允许为本次 Native 会话覆盖 NDK，不提供独立 SDK 路径。 */
export interface NativeToolchainOverrides { ndkRoot?: string; }
/** Native 使用与主工具共享的 ADB/SDK 路径，以及已安装 NDK；不包含自研调试后端。 */
export interface NativeToolchain { adb: string; sdkRoot: string; ndkRoot: string; }

/** 只把缺失目录视为候选不可用，权限和其他 IO 错误传播；native-toolchain.test.js 验证缺失与 EACCES。 */
function directory(candidate: string): boolean {
  try { return fs.statSync(candidate).isDirectory(); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return false; throw error; }
}

/** 检查 NDK 的原上游 LLVM 标记；native-toolchain.test.js 验证显式坏路径不能伪成功。 */
function validNdk(candidate: string): boolean { return directory(candidate) && directory(path.join(candidate, 'toolchains', 'llvm')); }

/**
 * 功能：仅使用项目共享 SDK 解析结果，独立解析 Native 所需的 NDK 和 ADB。
 * 输入：Android 项目根及本次会话的可选 NDK 路径。
 * 输出：Native 工具链；共享 SDK 配置错误直接传播，不另选 SDK。
 * 验证：node --test tests/native-toolchain.test.js tests/native-codelldb.test.js。
 */
export function resolveNativeToolchain(projectRoot?: string, overrides?: NativeToolchainOverrides): NativeToolchain {
  const sdk = sdkRoot(projectRoot);
  const local = readProjectLocalConfig(projectRoot);
  const runtime = getRuntimeContext()?.dependencies;
  const explicitNdk = overrides?.ndkRoot ?? (local.debugger?.ndkPath || readGradleNdkRoot(projectRoot));
  const ndk = explicitNdk || runtime?.ndkRoot || process.env.ANDROID_NDK_ROOT || findNdk(sdk);
  if (!ndk || !validNdk(ndk)) throw new Error('Cannot determine valid Android NDK root' + (ndk ? ': ' + ndk : ''));
  const selectedSdkAdb = sdk ? path.join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb') : undefined;
  const adb = local.debugger?.adbPath || (selectedSdkAdb && fs.existsSync(selectedSdkAdb) ? selectedSdkAdb : undefined) || adbPath(projectRoot);
  if (!adb) throw new Error('Cannot determine Android ADB');
  // 主 sdk.ts 可返回 PATH 命令；显式/绝对路径仍须是普通文件，不能将不存在文件伪装成 PATH 回退。
  if ((path.isAbsolute(adb) || adb.includes('/') || adb.includes('\\')) && !fs.statSync(adb).isFile()) throw new Error('Invalid Android ADB: ' + adb);
  return { adb, sdkRoot: sdk, ndkRoot: path.resolve(ndk) };
}

/**
 * 功能：只读取项目 local.properties 的 ndk.dir，不参与 SDK 选择。
 * 输入：可选 Android 项目根。
 * 输出：相对项目根解析的 NDK 路径；未设置则返回 undefined，真实读取错误继续抛出。
 * 验证：node --test tests/native-toolchain.test.js。
 */
function readGradleNdkRoot(projectRoot?: string): string | undefined {
  if (!projectRoot) return undefined;
  const filename = path.join(projectRoot, 'local.properties');
  let content: string;
  try { content = fs.readFileSync(filename, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let value: string | undefined;
  for (const raw of content.split(/\r?\n/)) {
    const match = /^ndk\.dir\s*[:=]\s*(.*)$/.exec(raw.trim());
    if (match) value = match[1].replace(/\\([\\: =])/g, '$1').trim();
  }
  return value ? path.resolve(projectRoot, value) : undefined;
}

/** 复用上游 SDK ndk、ndk-bundle 及逆字典序版本发现，不下载 NDK；native-toolchain.test.js 覆盖两个布局和缺失。 */
function findNdk(sdk: string): string | undefined {
  if (!sdk) return undefined;
  for (const root of [path.join(sdk, 'ndk'), path.join(sdk, 'ndk-bundle')]) {
    if (validNdk(root)) return root;
    if (!directory(root)) continue;
    for (const name of fs.readdirSync(root).sort().reverse()) {
      const candidate = path.join(root, name);
      if (validNdk(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * 功能：读取 launch.json 中本次 Native 会话的 NDK 覆盖，拒绝独立 SDK 配置。
 * 输入：native 配置对象或 undefined。
 * 输出：可选 NDK 路径；出现 sdkRoot 时提示改用 Android SDK Setting。
 * 验证：node --test tests/native-toolchain.test.js tests/native-codelldb.test.js。
 */
export function nativeToolchainOverrides(native: unknown): NativeToolchainOverrides {
  if (native === undefined) return {};
  if (!native || typeof native !== 'object' || Array.isArray(native)) throw new Error('Invalid Native configuration: native must be an object');
  const { sdkRoot, ndkRoot } = native as Record<string, unknown>;
  if (sdkRoot !== undefined) throw new Error('Remove native.sdkRoot from launch.json and use Android SDK Setting');
  if (ndkRoot === undefined) return {};
  if (typeof ndkRoot !== 'string' || !ndkRoot.trim()) throw new Error('Invalid Native ndkRoot: expected a non-empty path');
  return { ndkRoot };
}

/** 功能：校验本次 Native ABI 断言；输入公开 native 配置；输出非法值直接失败，实际 ABI 仅来自目标 PID；验证：native-toolchain.test.js。 */
export function validateNativeAbis(native: unknown): void {
  const values = native && typeof native === 'object' && !Array.isArray(native) ? native as Record<string, unknown> : {};
  const supported = values.abiSupported;
  if (supported !== undefined && (!Array.isArray(supported) || supported.length === 0 || supported.some(value => typeof value !== 'string' || !androidAbis.includes(value as AndroidAbi)))) throw new Error('Invalid Native abiSupported: expected a non-empty list of Android ABIs');
  const selected = values.abi;
  if (selected !== undefined && (typeof selected !== 'string' || !androidAbis.includes(selected as AndroidAbi))) throw new Error('Invalid Native ABI: ' + String(selected));
}

/** 使用上游 Android ABI 到 LLVM 目录映射；native-toolchain.test.js 断言全部 ABI 和未知 ABI 拒绝。 */
export function lldbServerArch(abi: string): string {
  if (abi === 'armeabi' || abi === 'armeabi-v7a') return 'arm';
  if (abi === 'arm64-v8a') return 'aarch64';
  if (abi === 'x86') return 'i386';
  if (abi === 'x86_64') return 'x86_64';
  throw new Error('Unsupported Android ABI: ' + abi);
}

/** 复用上游 host 标签和三个 clang 路径的查找顺序，返回已有 server；native-toolchain.test.js 覆盖宿主/布局/失败。
 * 输入已验证 NDK 根、ABI和宿主平台；只跳过缺失文件，其余读取错误传播，不沿用其他 ABI。
 */
export function findLldbServer(ndkRoot: string, abi: string, platform = process.platform): string {
  const host = platform === 'win32' ? 'windows-x86_64' : platform === 'darwin' ? 'darwin-x86_64' : 'linux-x86_64';
  const llvm = path.join(ndkRoot, 'toolchains', 'llvm', 'prebuilt', host);
  const version = fs.readFileSync(path.join(llvm, 'AndroidVersion.txt'), 'utf8').split('\n')[0].trim();
  const arch = lldbServerArch(abi);
  for (const base of ['lib64/clang/' + version, 'lib/clang/' + version, 'lib/clang/' + version.split('.')[0]]) {
    const candidate = path.join(llvm, base, 'lib', 'linux', arch, 'lldb-server');
    try { if (fs.statSync(candidate).isFile()) return candidate; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error; }
  }
  throw new Error('Could not locate lldb-server for the device');
}
