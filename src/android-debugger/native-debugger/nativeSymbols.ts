import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { discoverExplicitLibraries, discoverProjectLibraries } from './projectLibraries';

/** 只读符号发现输入；每轮独立发现，不保存旧白名单或跨运行缓存。 */
interface NativeSymbolOptions {
  projectRoot?: string;
  abi?: string;
  signal: AbortSignal;
}

/**
 * 功能：从显式路径或项目 Native 产物中选择当前 ABI 的符号库，同名库取最新产物。
 * 输入：绝对搜索路径、项目根、真实进程 ABI 和取消信号；显式路径是唯一搜索范围。
 * 输出：排序后的真实绝对库路径；取消与 I/O 错误直接传播，不返回部分结果。
 */
export async function selectNativeLibraries(searchPaths: readonly string[], options: NativeSymbolOptions): Promise<string[]> {
  options.signal.throwIfAborted();
  const cancellation = { get isCancellationRequested() { return options.signal.aborted; } };
  const files = searchPaths.length
    ? await discoverExplicitLibraries(searchPaths, options.abi, cancellation)
    : options.projectRoot ? await discoverProjectLibraries(path.resolve(options.projectRoot), options.abi, cancellation) : [];
  options.signal.throwIfAborted();
  const groups = new Map<string, string[]>();
  for (const filename of files) {
    const name = path.basename(filename);
    const values = groups.get(name) ?? [];
    values.push(filename);
    groups.set(name, values);
  }
  const selected = await Promise.all([...groups.values()].map(async candidates => {
    const builds = await Promise.all(candidates.map(async filename => ({ filename, modified: (await fs.stat(filename)).mtimeMs })));
    builds.sort((a, b) => b.modified - a.modified || a.filename.localeCompare(b.filename));
    return builds[0].filename;
  }));
  options.signal.throwIfAborted();
  return selected.sort();
}

/** 功能：把真实绝对符号库路径编码为 LLDB 模块命令；输入路径全集；输出命令，控制字符直接拒绝。 */
export function nativeLibraryCommands(files: readonly string[]): string[] {
  return files.map(filename => {
    if (/[\r\n\0]/.test(filename)) throw new Error('Invalid Native library path: control characters are not allowed');
    return 'target modules add -- "' + filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  });
}
