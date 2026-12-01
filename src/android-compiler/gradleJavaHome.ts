import { statSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { projectLocalRoot, readProjectLocalConfig, removeProjectLocalHistory, saveProjectLocalHistory, saveProjectLocalPath, selectProjectLocalRoot } from '../projectLocalConfig';

type JdkPickItem = vscode.QuickPickItem & ({ javaHome: string } | { action: 'browse' | 'removeHistory'; historyPath?: string });

export const GRADLE_JDK_HOME_CONFIG = 'gradleJdkHome';
const CONFIG_SOURCE = '.vscode/android-ide.local.json: gradleJdkHome';
const MISSING_JAVA_HOME = `Neither ${CONFIG_SOURCE} nor JAVA_HOME is set. Select a JDK in Gradle JDK Setting.`;
type JavaHomeSelection = { home: unknown; source: string };
export type GradleJavaRuntime = { home: string; java: string };

// 只标记能通过更换所选 JDK 处理的错误；普通构建、设备和取消错误不使用此类型。
export class GradleJdkError extends Error {}

/**
 * 功能：识别 Gradle 自身的 JVM 运行要求，或内置 Tooling 服务加载失败的明确版本诊断。
 * 输入：已失败的 Gradle Wrapper 或 Tooling 服务返回的异常；不用于普通命令输出。
 * 输出：已确认的 JDK 故障附带原异常，其他异常原样返回。
 * 验证：node --test tests/gradle-java-home.test.js tests/android-build.test.js。
 */
export function classifyGradleJdkError(error: unknown): unknown {
  if (error instanceof GradleJdkError || !(error instanceof Error)) return error;
  const detail = error.message;
  const runtimeRequirement = /^(?:Command failed \(\d+\): |\s*>\s*|(?:Caused by: )?[\w.$]+(?:Exception|Error): )?(?:Gradle|Android Gradle plugin) requires (?:JVM|Java) \d+(?: or (?:later|newer))? to run\./m;
  const unsupportedJvm = /^(?:Caused by: )?UnsupportedJavaRuntimeException: /m;
  const toolingClassVersion = /^\s*(?:java\.lang\.)?UnsupportedClassVersionError: android[/.]tools[/.]gradle[/.]GradleToolingServer\b/m;
  return runtimeRequirement.test(detail) || unsupportedJvm.test(detail) || toolingClassVersion.test(detail)
    ? new GradleJdkError(detail, { cause: error }) : error;
}

/**
 * 功能：为内置 Java 进程解析唯一的有效 JDK。
 * 输入：当前项目本机 JSON；只有 gradleJdkHome 未设置时读取宿主继承的 JAVA_HOME。
 * 输出：绝对 JDK 根目录及其 Java 可执行文件；无效路径报英文错误，不改用其他 JVM。
 * 验证：node --test tests/gradle-java-home.test.js tests/android-build.test.js tests/jvm-debugger.test.js。
 */
export function requireGradleJavaRuntime(projectRoot?: string): GradleJavaRuntime {
  const selected = effectiveJavaHome(projectRoot);
  if (!selected) throw new GradleJdkError(MISSING_JAVA_HOME);
  return resolveJavaRuntime(selected);
}

/**
 * 功能：比较设置修改前后的有效 JDK 路径，不启动 Java 或写入设置。
 * 输入：项目根及宿主默认路径；读取错误直接传播。
 * 输出：可比较的有效 JDK 路径；绝对路径按宿主规范化。
 * 验证：node --test tests/gradle-java-home.test.js tests/android-build.test.js。
 */
export function currentGradleJavaHome(projectRoot?: string): unknown {
  const home = effectiveJavaHome(projectRoot)?.home;
  return typeof home === 'string' && path.isAbsolute(home) ? path.resolve(home) : home;
}

/**
 * 功能：校验所选 JDK 目录和平台对应 Java 文件，不探测其他安装目录。
 * 输入：来自设置或 JAVA_HOME 的路径和来源。
 * 输出：规范化路径；无效类型、相对路径或 Java 文件不可用时报告设置来源，保留文件系统异常为原因。
 * 验证：node --test tests/gradle-java-home.test.js 的无效设置及有效默认值用例。
 */
function resolveJavaRuntime({ home, source }: JavaHomeSelection): GradleJavaRuntime {
  if (typeof home !== 'string') throw new GradleJdkError(`${source} must be a string.`);
  if (!path.isAbsolute(home) || (process.platform === 'win32' && path.parse(home).root.length === 1) || /[\x00-\x1f\x7f"]/.test(home)) {
    throw new GradleJdkError(`${source} must point to an absolute JDK home directory: ${home}`);
  }
  const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  try {
    if (statSync(java, { throwIfNoEntry: false })?.isFile()) return { home: path.resolve(home), java };
  } catch (error) {
    throw new GradleJdkError(`Cannot access Java under ${source}: ${String(error)}`, { cause: error });
  }
  throw new GradleJdkError(`${source} does not point to a JDK home directory: ${java} was not found.`);
}

/**
 * 功能：检查当前设置和系统默认 JDK，缺失时将诊断交给面板并打开选择器。
 * 输入：项目本机 JSON、宿主 JAVA_HOME、本机用户目录及面板错误处理函数。
 * 输出：已有可用路径时不写文件；两者缺失时引导选择；无明确根时不猜测项目。
 * 验证：node --test tests/gradle-java-home.test.js；隔离 VS Code 无 Java 扩展的启动用例。
 */
export async function ensureGradleJavaHome(reportMissing: (error: GradleJdkError) => void, projectRoot?: string): Promise<void> {
  const root = projectLocalRoot(projectRoot);
  if (root === undefined) return;
  const current = effectiveJavaHome(root);
  if (current) { resolveJavaRuntime(current); return; }
  reportMissing(new GradleJdkError(MISSING_JAVA_HOME));
  await chooseAndSaveGradleJavaHome(root, undefined, readProjectLocalConfig(root).gradleJdkHomeHistory ?? []);
}

/**
 * 功能：打开 Gradle JDK 选择器，供用户查看或更改本扩展的设置。
 * 输入：当前项目根；未明确时先选择唯一工作区。
 * 输出：可用的当前路径带靶子图标置顶，随后是浏览文件夹和自动发现项；JDK 路径项显示可读取的版本号，确认有效路径后保存，取消不写入。
 * 验证：node --test tests/gradle-java-home.test.js 的版本描述、排序、目录浏览、校验与保存用例。
 */
export async function selectGradleJavaHome(projectRoot?: string): Promise<void> {
  const root = await selectProjectLocalRoot(projectRoot);
  if (root !== undefined) {
    const selected = effectiveJavaHome(root);
    await chooseAndSaveGradleJavaHome(root, selected && isUsableJavaHome(selected) ? selected : undefined, readProjectLocalConfig(root).gradleJdkHomeHistory ?? []);
  }
}

/**
 * 功能：共享初始化与菜单的 JDK 选择及项目保存。
 * 输入：明确项目根和可选当前 JDK；目录可由自动候选或文件夹浏览提供。
 * 输出：只保存用户确认且通过校验的路径，保留文件中其他字段。
 * 验证：node --test tests/gradle-java-home.test.js。
 */
type JdkChoice = { home: string; saveHistory: boolean };

/**
 * 功能：共享初始化与菜单的 JDK 选择及项目保存。
 * 输入：明确项目根、可选当前 JDK 和已保存历史；目录可由自动候选或文件夹浏览提供。
 * 输出：只保存用户确认且通过校验的路径；浏览确认的路径同时写入项目历史，保留文件中其他字段。
 * 验证：node --test tests/gradle-java-home.test.js。
 */
async function chooseAndSaveGradleJavaHome(root: string, current?: JavaHomeSelection, history: string[] = []): Promise<void> {
  const selected = await pickJavaHome(path.join(os.homedir(), '.jdks'), current, history, root);
  if (selected) {
    const runtime = resolveJavaRuntime({ home: selected.home, source: CONFIG_SOURCE });
    await saveProjectLocalPath(root, 'gradleJdkHome', runtime.home);
    if (selected.saveHistory) await saveProjectLocalHistory(root, 'gradleJdkHomeHistory', runtime.home);
  }
}

/**
 * 功能：解释项目本机 JDK 和宿主默认值，不访问旧 VS Code 路径设置。
 * 输入：明确项目根；输出项目 gradleJdkHome 优先，未配置时使用 JAVA_HOME。
 * 验证：tests/gradle-java-home.test.js 的项目隔离、默认值和非法配置用例。
 */
function effectiveJavaHome(projectRoot?: string): JavaHomeSelection | undefined {
  const explicit = readProjectLocalConfig(projectRoot).gradleJdkHome;
  if (explicit !== undefined) return { home: explicit, source: CONFIG_SOURCE };
  const inherited = process.env.JAVA_HOME?.trim();
  return inherited ? { home: inherited, source: 'JAVA_HOME' } : undefined;
}

/** 功能：判断 Gradle 当前候选是否为可实际使用的 JDK。输入：JDK 路径及来源；输出：有效时为 true，无效时为 false；验证：gradle-java-home.test.js。 */
function isUsableJavaHome({ home, source }: JavaHomeSelection): boolean {
  if (typeof home !== 'string' || !path.isAbsolute(home) || (process.platform === 'win32' && path.parse(home).root.length === 1) || /[\x00-\x1f\x7f"]/.test(home)) return false;
  const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
  try {
    return statSync(java, { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    throw new GradleJdkError(`Cannot access Java under ${source}: ${String(error)}`, { cause: error });
  }
}

/**
 * 功能：从 .jdks 一级子目录和文件夹浏览项中选择 Gradle JDK。
 * 输入：JDK 根目录和可选当前 JDK；目录不存在时按无自动候选处理，其他读取错误继续抛出。
 * 输出：当前路径置顶并带靶子图标，浏览文件夹排在操作项位置；自动候选按名称排序，所有路径项均展示可读取的 JDK 版本号。失焦关闭遵循 VS Code 的 closeOnFocusLost 设置，取消时返回 undefined。
 * 验证：node --test tests/gradle-java-home.test.js 的当前标记、浏览项、版本描述、来源详情、操作项顺序、失焦配置和取消场景。
 */
async function pickJavaHome(jdksDirectory: string, current?: JavaHomeSelection, history: string[] = [], root?: string): Promise<JdkChoice | undefined> {
  const candidates: JdkPickItem[] = [];
  const currentHome = typeof current?.home === 'string' ? current.home : undefined;
  const pathKey = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
  if (currentHome !== undefined) {
    candidates.push({
      label: `$(target) ${currentHome}`,
      description: await readJavaVersion(currentHome),
      detail: current?.source === 'JAVA_HOME' ? 'Source: JAVA_HOME' : 'Source: .vscode/android-ide.local.json · gradleJdkHome',
      javaHome: currentHome,
    });
  }
  candidates.push({ label: 'Browse for a JDK folder', detail: 'Source: Folder picker', action: 'browse' });
  try {
    const entries = await fs.readdir(jdksDirectory, { withFileTypes: true });
    for (const entry of entries.filter(entry => entry.isDirectory()).sort((left, right) => left.name.localeCompare(right.name))) {
      const entryPath = path.join(jdksDirectory, entry.name);
      const javaHome = await resolveJdkHome(entryPath, entry.name);
      candidates.push({ label: entry.name, description: await readJavaVersion(javaHome), detail: `Source: ${jdksDirectory}`, javaHome });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const known = new Set(candidates.filter((item): item is JdkPickItem & { javaHome: string } => 'javaHome' in item).map(item => pathKey(item.javaHome)));
  for (const value of history.filter(value => !known.has(pathKey(value)))) {
    candidates.push({ label: value, description: await readJavaVersion(value), detail: 'Source: Saved history', javaHome: value });
  }
  if (history.length) candidates.push({ label: 'Delete a saved JDK path', detail: 'Source: Saved history', action: 'removeHistory' });

  const picked = await vscode.window.showQuickPick(candidates, { title: 'Select the JDK for Gradle', placeHolder: 'Select a detected JDK, saved history, or browse for a JDK folder', ignoreFocusOut: false });
  if (!picked) return undefined;
  if ('javaHome' in picked) return { home: picked.javaHome, saveHistory: false };
  if (picked.action === 'removeHistory' && root) {
    const removable = history.map(value => ({ label: value, detail: 'Source: Saved history', action: 'removeHistory' as const, historyPath: value }));
    const remove = await vscode.window.showQuickPick(removable, { title: 'Delete a saved JDK path', placeHolder: 'Select a saved path to delete', ignoreFocusOut: false });
    if (!remove?.historyPath) return undefined;
    await removeProjectLocalHistory(root, 'gradleJdkHomeHistory', remove.historyPath);
    return pickJavaHome(jdksDirectory, current, history.filter(value => pathKey(value) !== pathKey(remove.historyPath!)), root);
  }
  if (picked.action === 'browse') {
    const selected = (await vscode.window.showOpenDialog({
      title: 'Select the JDK home directory',
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      defaultUri: currentHome === undefined ? undefined : vscode.Uri.file(currentHome),
    }))?.[0]?.fsPath;
    return selected === undefined ? undefined : { home: await resolveJdkHome(selected, path.basename(selected)), saveHistory: true };
  }
  return undefined;
}

/**
 * 功能：读取 JDK 自带的版本元数据，不执行 Java，也不从目录名猜版本。
 * 输入：实际 JDK Home 的绝对路径；包含 macOS bundle 的 Contents/Home。
 * 输出：release 中的 JAVA_VERSION；未提供版本时不显示描述，非缺失的读取错误记录警告且不阻断目录选择。
 * 验证：node --test tests/gradle-java-home.test.js 的版本描述和元数据不可用用例。
 */
async function readJavaVersion(javaHome: string): Promise<string | undefined> {
  const releaseFile = path.join(javaHome, 'release');
  try {
    const release = await fs.readFile(releaseFile, 'utf8');
    return /^JAVA_VERSION="([0-9][0-9A-Za-z._+-]*)"\r?$/m.exec(release)?.[1];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') console.warn(`W: 无法读取 JDK 版本文件 ${releaseFile}`, error);
    return undefined;
  }
}

/**
 * 功能：解析 macOS JDK bundle 的实际 Java Home。
 * 输入：.jdks 下的候选目录或从文件夹对话框选中的目录，以及目录名称。
 * 输出：.jdk 目录存在 Contents/Home 时返回该目录，普通目录保持原路径；非缺失读取错误继续抛出。
 * 验证：node --test tests/gradle-java-home.test.js 的 macOS bundle 版本读取、浏览保存和普通目录场景。
 */
async function resolveJdkHome(entryPath: string, entryName: string): Promise<string> {
  if (!entryName.endsWith('.jdk')) {
    return entryPath;
  }
  const bundleHome = path.join(entryPath, 'Contents', 'Home');
  try {
    if ((await fs.stat(bundleHome)).isDirectory()) {
      return bundleHome;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return entryPath;
}
