import { statSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

interface JdkPickItem extends vscode.QuickPickItem {
  javaHome?: string;
}

const SECTION = 'android-ide.gradle';
const SETTING = 'java.home';
export const GRADLE_JAVA_HOME_SETTING = `${SECTION}.${SETTING}`;

const MISSING_JAVA_HOME = `Neither ${GRADLE_JAVA_HOME_SETTING} nor JAVA_HOME is set. Select a JDK in Gradle Setting.`;

type ConfigurationInspection = NonNullable<ReturnType<vscode.WorkspaceConfiguration['inspect']>>;
type JavaHomeSelection = { home: unknown; source: typeof GRADLE_JAVA_HOME_SETTING | 'JAVA_HOME' };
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
 * 输入：当前窗口的用户和工作区设置；只有设置留空时读取宿主继承的 JAVA_HOME。
 * 输出：绝对 JDK 根目录及其 Java 可执行文件；无效路径报英文错误，不改用其他 JVM。
 * 验证：node --test tests/gradle-java-home.test.js tests/android-build.test.js tests/jvm-debugger.test.js。
 */
export function requireGradleJavaRuntime(): GradleJavaRuntime {
  const selected = effectiveJavaHome(vscode.workspace.getConfiguration(SECTION).inspect(SETTING));
  if (!selected) throw new GradleJdkError(MISSING_JAVA_HOME);
  return resolveJavaRuntime(selected);
}

/**
 * 功能：比较设置修改前后的有效 JDK 路径，不启动 Java 或写入设置。
 * 输入：当前窗口设置与宿主继承的默认路径；非法值仍视为有效配置值的变化。
 * 输出：可比较的配置值；绝对路径按宿主规范化。
 * 验证：node --test tests/gradle-java-home.test.js tests/android-build.test.js。
 */
export function currentGradleJavaHome(): unknown {
  const home = effectiveJavaHome(vscode.workspace.getConfiguration(SECTION).inspect(SETTING))?.home;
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
 * 输入：当前窗口配置、宿主 JAVA_HOME、本机用户目录及面板错误处理函数。
 * 输出：已有可用路径时不写设置；两者缺失时引导选择；无效路径拒绝并由宿主报告，不覆盖原值。
 * 验证：node --test tests/gradle-java-home.test.js；隔离 VS Code 无 Java 扩展的启动用例。
 */
export async function ensureGradleJavaHome(reportMissing: (error: GradleJdkError) => void): Promise<void> {
  const configuration = vscode.workspace.getConfiguration(SECTION);
  const inspected = configuration.inspect(SETTING);
  const current = effectiveJavaHome(inspected);
  if (current) {
    resolveJavaRuntime(current);
    return;
  }

  reportMissing(new GradleJdkError(MISSING_JAVA_HOME));
  await chooseAndSaveGradleJavaHome(configuration, inspected);
}

/**
 * 功能：打开 Gradle JDK 选择器，供用户查看或更改本扩展的设置。
 * 输入：当前窗口的用户/工作区设置；已有工作区覆盖时保持该作用域。
 * 输出：当前路径为首项并标记；确认更改后保存，取消时不写入。
 * 验证：node --test tests/gradle-java-home.test.js tests/mirror-configuration.test.js；隔离 VS Code 菜单用例。
 */
export async function selectGradleJavaHome(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration(SECTION);
  const inspected = configuration.inspect(SETTING);
  await chooseAndSaveGradleJavaHome(configuration, inspected, effectiveJavaHome(inspected));
}

/**
 * 功能：共享初始化与菜单的 JDK 选择和设置持久化。
 * 输入：本扩展的配置对象、显式设置及可选当前 JDK。
 * 输出：验证后只写入用户确认的新路径，保持原作用域；保留当前 JDK 或取消时不写入。
 * 验证：node --test tests/gradle-java-home.test.js。
 */
async function chooseAndSaveGradleJavaHome(
  configuration: vscode.WorkspaceConfiguration,
  inspected: ConfigurationInspection | undefined,
  current?: JavaHomeSelection,
): Promise<void> {
  const selected = await pickJavaHome(path.join(os.homedir(), '.jdks'), current);
  if (selected && selected !== current?.home) {
    resolveJavaRuntime({ home: selected, source: GRADLE_JAVA_HOME_SETTING });
    const target = inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await configuration.update(SETTING, selected, target);
  }
}

/**
 * 功能：统一解释窗口级 JDK 设置和系统默认值，不写入设置。
 * 输入：未附加文件或语言作用域的设置检查结果及宿主环境。
 * 输出：显式工作区值优先于用户值；空值采用 JAVA_HOME；保留非法类型供运行校验拒绝和菜单修复。
 * 验证：node --test tests/gradle-java-home.test.js 的用户、工作区、无效设置和系统默认值用例。
 */
function effectiveJavaHome(inspected: ConfigurationInspection | undefined): JavaHomeSelection | undefined {
  const value = inspected?.workspaceValue !== undefined ? inspected.workspaceValue : inspected?.globalValue;
  if (value !== undefined) {
    const explicit = typeof value === 'string' ? value.trim() : value;
    if (explicit !== '') return { home: explicit, source: GRADLE_JAVA_HOME_SETTING };
  }
  const inherited = process.env.JAVA_HOME?.trim();
  return inherited ? { home: inherited, source: 'JAVA_HOME' } : undefined;
}

/**
 * 功能：从 .jdks 一级子目录和手动输入项中选择 Gradle JDK。
 * 输入：JDK 根目录，目录不存在时按无自动候选处理，其他读取错误继续抛出。
 * 输出：返回用户选择的 JDK 目录，当前路径作为首项标记，取消或输入空值时返回 undefined。
 * 验证：node --test tests/gradle-java-home.test.js 的当前路径首项、候选排序、macOS bundle、手动输入和取消场景。
 */
async function pickJavaHome(jdksDirectory: string, current?: JavaHomeSelection): Promise<string | undefined> {
  const candidates: JdkPickItem[] = [];
  if (typeof current?.home === 'string') {
    candidates.push({
      label: `${current.home} (Current JDK)`,
      description: current.source === 'JAVA_HOME' ? 'System default (JAVA_HOME)' : 'Currently selected Gradle JDK',
      javaHome: current.home,
    });
  }
  try {
    const entries = await fs.readdir(jdksDirectory, { withFileTypes: true });
    for (const entry of entries.filter(entry => entry.isDirectory()).sort((left, right) => left.name.localeCompare(right.name))) {
      const entryPath = path.join(jdksDirectory, entry.name);
      candidates.push({ label: entry.name, description: entryPath, javaHome: await resolveJdkHome(entryPath, entry.name) });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  candidates.push({ label: 'Enter a JDK path manually', description: 'Enter the local JDK home directory' });
  const picked = await vscode.window.showQuickPick(candidates, { title: 'Select the JDK for Gradle', placeHolder: 'Select a JDK from ~/.jdks or enter a path manually' });
  if (!picked) {
    return undefined;
  }
  if (picked.javaHome) {
    return picked.javaHome;
  }
  const input = await vscode.window.showInputBox({ title: 'Enter a JDK path', prompt: 'Enter the JDK home directory path', placeHolder: 'For example, C:\\Program Files\\Java\\jdk-17', ignoreFocusOut: true });
  const trimmed = input?.trim();
  return trimmed || undefined;
}

/**
 * 功能：解析 macOS JDK bundle 的实际 Java Home。
 * 输入：.jdks 下的候选目录及其名称，普通 JDK 目录直接返回原路径。
 * 输出：存在 Contents/Home 目录时返回该目录，否则返回候选目录；非缺失读取错误继续抛出。
 * 验证：node --test tests/gradle-java-home.test.js 的 macOS bundle 和普通目录场景。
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
