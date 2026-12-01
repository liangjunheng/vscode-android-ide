import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';

/** 项目本机路径配置；仅来自项目内 JSON，不读取或同步 VS Code 设置。 */
export interface ProjectLocalConfig {
  sdkPath?: string;
  sdkPathHistory?: string[];
  gradleJdkHome?: string;
  gradleJdkHomeHistory?: string[];
  scrcpyPath?: string;
  downloadDirectory?: string;
  debugger?: {
    adbPath?: string;
    ndkPath?: string;
    symbolSearchPaths?: string[];
  };
}

/**
 * 校验 JSON 对象及允许的键；输入未知 JSON，返回对象或抛出含文件名和字段位置的错误。
 * 回归：Node>=22 执行 node --test tests/project-local-config.test.js，错误对象和拼写键均须拒绝。
 */
function configObject(value: unknown, keys: readonly string[], filename: string, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${filename}: ${field} must be a JSON object`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`${filename}: unknown field ${field}.${key}`);
  }
  return value as Record<string, unknown>;
}

/**
 * 将已提供的字符串路径相对项目根解析；空白视为未指定，绝对路径原样返回，其他类型报错。
 * 回归：Node>=22 执行 node --test tests/project-local-config.test.js，断言所有路径字段、空值及类型错误。
 */
function configPath(value: unknown, root: string, filename: string, field: string): string | undefined {
  if (typeof value !== 'string') throw new Error(`${filename}: ${field} must be a string`);
  if (!value.trim()) return undefined;
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

/** 功能：确定本机配置所属根；输入显式根或宿主工作区；输出唯一归属，不在多根时猜首项；验证：project-local-config.test.js。 */
export function projectLocalRoot(projectRoot?: string): string | undefined {
  if (projectRoot !== undefined) return projectRoot;
  const editor = vscode.window?.activeTextEditor;
  const active = editor ? vscode.workspace?.getWorkspaceFolder(editor.document.uri) : undefined;
  const folders = vscode.workspace?.workspaceFolders;
  return active?.uri.fsPath ?? (folders?.length === 1 ? folders[0].uri.fsPath : undefined);
}

/** 功能：为菜单绑定唯一项目根；输入可选面板项目；输出明确根或用户取消，无工作区/不受信任报错；验证：project-local-config.test.js。 */
export async function selectProjectLocalRoot(projectRoot?: string): Promise<string | undefined> {
  if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
  const root = projectLocalRoot(projectRoot);
  if (root !== undefined) return root;
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) throw new Error('Open a project folder before configuring local tool paths');
  return (await vscode.window.showQuickPick(folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, root: folder.uri.fsPath })), { title: 'Select the project for local settings' }))?.root;
}

/**
 * 功能：只在用户确认后更新单个本机路径，保留原 JSON 其他字段及相对路径。
 * 输入：明确项目根、受支持字段和绝对路径；输出同步读改写并原子替换，坏配置或写入错误不截断原文件。
 * 验证：project-local-config.test.js 的保留字段、取消、连续更新、坏 JSON 和写入错误用例。
 */
type LocalPathKey = 'sdkPath' | 'gradleJdkHome';
type LocalHistoryKey = 'sdkPathHistory' | 'gradleJdkHomeHistory';

/** 功能：校验可写本机配置键；输入路径或历史键；输出原样合法键，旧键和未知键直接拒绝；验证：project-local-config.test.js。 */
function assertLocalKey(key: string, history: boolean): void {
  const allowed = history ? ['sdkPathHistory', 'gradleJdkHomeHistory'] : ['sdkPath', 'gradleJdkHome'];
  if (!allowed.includes(key)) throw new Error('Unsupported local path field: ' + key);
}

/** 功能：原子写入项目本机 JSON；输入项目根和已更新对象；输出完整配置文件更新；验证：project-local-config.test.js。 */
function writeProjectLocalConfig(root: string, original: Record<string, unknown>): void {
  const filename = path.join(root, '.vscode', 'android-ide.local.json');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  let written = false;
  try {
    fs.writeFileSync(temporary, JSON.stringify(original, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    written = true;
    fs.renameSync(temporary, filename);
  } catch (error) {
    if (written) {
      try { fs.unlinkSync(temporary); }
      catch (cleanup) { throw new AggregateError([error, cleanup], 'Project local configuration save and cleanup failed'); }
    }
    throw error;
  }
}

/**
 * 功能：只在用户确认后更新单个本机路径，保留原 JSON 其他字段及相对路径。
 * 输入：明确项目根、受支持字段和绝对路径；输出同步读改写并原子替换，坏配置或写入错误不截断原文件。
 * 验证：project-local-config.test.js 的保留字段、取消、连续更新、坏 JSON 和写入错误用例。
 */
export async function saveProjectLocalPath(root: string, key: LocalPathKey, value: string): Promise<void> {
  assertLocalKey(key, false);
  if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
  if (!path.isAbsolute(root) || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Local tool paths must be absolute');
  const current = readProjectLocalConfig(root);
  if (current[key] === value) return;
  const filename = path.join(root, '.vscode', 'android-ide.local.json');
  let original: Record<string, unknown> = {};
  try { original = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  original[key] = value;
  writeProjectLocalConfig(root, original);
}

/**
 * 功能：将用户通过文件夹浏览确认的路径加入项目历史并去重。
 * 输入：明确项目根、SDK/JDK 历史字段和绝对路径；输出原子保存的去重历史，当前配置不变。
 * 验证：android-sdk-setting.test.js、gradle-java-home.test.js 的历史保存用例。
 */
export async function saveProjectLocalHistory(root: string, key: LocalHistoryKey, value: string): Promise<void> {
  assertLocalKey(key, true);
  if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
  if (!path.isAbsolute(root) || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Local tool paths must be absolute');
  const current = readProjectLocalConfig(root);
  const history = [...(current[key] ?? [])];
  const compare = (item: string): string => process.platform === 'win32' ? item.toLowerCase() : item;
  if (!history.some(item => compare(item) === compare(value))) history.push(value);
  const filename = path.join(root, '.vscode', 'android-ide.local.json');
  let original: Record<string, unknown> = {};
  try { original = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  original[key] = history;
  writeProjectLocalConfig(root, original);
}

/**
 * 功能：删除项目本机的一条路径历史，不影响当前选择。
 * 输入：明确项目根、SDK/JDK 历史字段和历史路径；输出原子保存的剩余历史，未找到时不写入。
 * 验证：android-sdk-setting.test.js、gradle-java-home.test.js 的历史删除用例。
 */
export async function removeProjectLocalHistory(root: string, key: LocalHistoryKey, value: string): Promise<void> {
  assertLocalKey(key, true);
  if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
  if (!path.isAbsolute(root) || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Local tool paths must be absolute');
  const current = readProjectLocalConfig(root);
  const history = current[key] ?? [];
  const compare = (item: string): string => process.platform === 'win32' ? item.toLowerCase() : item;
  const remaining = history.filter(item => compare(item) !== compare(value));
  if (remaining.length === history.length) return;
  const filename = path.join(root, '.vscode', 'android-ide.local.json');
  let original: Record<string, unknown> = {};
  try { original = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  original[key] = remaining;
  writeProjectLocalConfig(root, original);
}

/**
 * 只读项目根下 .vscode/android-ide.local.json 并返回已校验的本机路径，不写文件也不读取全局设置。
 * 显式根优先；否则选活动编辑器所属工作区，再选唯一工作区，多根无活动归属或无工作区返回空对象。
 * 文件缺失返回空对象；JSON、类型、未知键和其他 IO 错误均携带文件名抛出，空路径不进入结果。
 * 回归：Node>=22 执行 node --test tests/project-local-config.test.js，断言路径解析、项目隔离、
 * 工作区选择、严格校验、错误传播及不访问设置/不写配置，测试成功以全部断言通过为准。
 */
export function readProjectLocalConfig(projectRoot?: string): ProjectLocalConfig {
  const root = projectLocalRoot(projectRoot);
  if (root === undefined) return {};

  const filename = path.join(root, '.vscode', 'android-ide.local.json');
  let content: string;
  try {
    content = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`${filename}: cannot read project local configuration: ${String(error)}`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`${filename}: invalid JSON: ${String(error)}`, { cause: error });
  }
  const config = configObject(parsed, ['sdkPath', 'sdkPathHistory', 'gradleJdkHome', 'gradleJdkHomeHistory', 'scrcpyPath', 'downloadDirectory', 'debugger'], filename, 'config');
  const result: ProjectLocalConfig = {};
  for (const key of ['sdkPath', 'gradleJdkHome', 'scrcpyPath', 'downloadDirectory'] as const) {
    if (Object.hasOwn(config, key)) {
      const value = configPath(config[key], root, filename, key);
      if (value !== undefined) result[key] = value;
    }
  }
  for (const key of ['sdkPathHistory', 'gradleJdkHomeHistory'] as const) {
    if (Object.hasOwn(config, key)) {
      const history = config[key];
      if (!Array.isArray(history) || history.some(value => typeof value !== 'string')) throw new Error(`${filename}: ${key} must be a string array`);
      result[key] = history.map(value => configPath(value, root, filename, key)).filter((value): value is string => value !== undefined);
    }
  }
  if (Object.hasOwn(config, 'debugger')) {
    const debuggerConfig = configObject(config.debugger, ['adbPath', 'ndkPath', 'symbolSearchPaths'], filename, 'debugger');
    const debuggerPaths: NonNullable<ProjectLocalConfig['debugger']> = {};
    for (const key of ['adbPath', 'ndkPath'] as const) {
      if (Object.hasOwn(debuggerConfig, key)) {
        const value = configPath(debuggerConfig[key], root, filename, `debugger.${key}`);
        if (value !== undefined) debuggerPaths[key] = value;
      }
    }
    const symbolPaths = debuggerConfig.symbolSearchPaths;
    if (symbolPaths !== undefined) {
      if (!Array.isArray(symbolPaths) || symbolPaths.some(value => typeof value !== 'string')) throw new Error(filename + ': debugger.symbolSearchPaths must be a string array');
      debuggerPaths.symbolSearchPaths = symbolPaths.map(value => configPath(value, root, filename, 'debugger.symbolSearchPaths')).filter((value): value is string => value !== undefined);
    }
    if (Object.keys(debuggerPaths).length) result.debugger = debuggerPaths;
  }
  return result;
}
