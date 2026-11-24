import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

interface JdkPickItem extends vscode.QuickPickItem {
  javaHome?: string;
}

type ConfigurationInspection = NonNullable<ReturnType<ReturnType<typeof vscode.workspace.getConfiguration>['inspect']>>;

/**
 * 功能：检查 Gradle Java Home 配置，缺失时引导用户从 .jdks 或手动输入选择 JDK。
 * 输入：VS Code 工作区配置和用户目录，配置来源必须是当前宿主实例。
 * 输出：已存在配置时保持不变，用户完成选择时更新最高优先级配置层，取消时不写入配置。
 * 验证：node --test tests/gradle-java-home.test.js；npm run typecheck。
 */
export async function ensureGradleJavaHome(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('java.import.gradle');
  const inspected = configuration.inspect<string>('java.home');
  if (hasExplicitJavaHome(inspected)) {
    return;
  }

  void vscode.window.showErrorMessage('java.import.gradle.java.home is not configured. Please configure the JDK used by Gradle.');
  await chooseAndSaveGradleJavaHome(configuration, inspected);
}

/**
 * 功能：打开 Gradle JDK 设置选择器并保存用户选择。
 * 输入：当前 VS Code 配置对象和其覆盖层信息，菜单入口允许覆盖已有路径。
 * 输出：当前有效路径作为第一项展示并标记，选择后写回对应配置层，取消时不写入。
 * 验证：node --test tests/gradle-java-home.test.js；node --test tests/configuration-prefix.test.js。
 */
export async function selectGradleJavaHome(): Promise<void> {
  const configuration = vscode.workspace.getConfiguration('java.import.gradle');
  const inspected = configuration.inspect<string>('java.home');
  const current = highestPriorityValue(inspected);
  await chooseAndSaveGradleJavaHome(configuration, inspected, typeof current === 'string' ? current.trim() || undefined : undefined);
}

/** 输入窗口级配置和当前路径；输出用户确认后的设置更新；验证：node --test tests/gradle-java-home.test.js。 */
async function chooseAndSaveGradleJavaHome(
  configuration: vscode.WorkspaceConfiguration,
  inspected: ConfigurationInspection | undefined,
  currentJavaHome?: string,
): Promise<void> {
  const selected = await pickJavaHome(path.join(os.homedir(), '.jdks'), currentJavaHome);
  if (!selected) {
    return;
  }
  await configuration.update('java.home', selected, configurationWriteTarget(inspected));
}

/**
 * 功能：判断配置检查结果是否包含最高优先级的非空 JDK 路径。
 * 输入：VS Code 对 java.import.gradle.java.home 的 inspect 结果。
 * 输出：最高优先级显式值为非空字符串时返回 true，默认值或空值时返回 false。
 * 验证：node --test tests/gradle-java-home.test.js 的显式值、默认值、空值和覆盖层级场景。
 */
function hasExplicitJavaHome(inspected: ConfigurationInspection | undefined): boolean {
  const value = highestPriorityValue(inspected);
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 功能：确定选择后的 JDK 配置应写入的最高优先级配置层。
 * 输入：VS Code 对 java.import.gradle.java.home 的 inspect 结果。
 * 输出：返回最高优先级显式层；没有显式层时返回全局层。
 * 验证：node --test tests/gradle-java-home.test.js 的工作区空值和用户级设置场景。
 */
function configurationWriteTarget(inspected: ConfigurationInspection | undefined): vscode.ConfigurationTarget {
  return inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
}

/**
 * 功能：读取 Gradle Java Home 的最高优先级显式值。
 * 输入：无资源和语言作用域的窗口级 inspect 结果，只含用户和工作区显式值。
 * 输出：工作区设置优先于用户设置，均未定义时返回 undefined。
 * 验证：node --test tests/gradle-java-home.test.js 的层级覆盖场景。
 */
function highestPriorityValue(inspected: ConfigurationInspection | undefined): unknown {
  return inspected?.workspaceValue !== undefined ? inspected.workspaceValue : inspected?.globalValue;
}

/**
 * 功能：从 .jdks 一级子目录和手动输入项中选择 Gradle JDK。
 * 输入：JDK 根目录，目录不存在时按无自动候选处理，其他读取错误继续抛出。
 * 输出：返回用户选择的 JDK 目录，当前路径作为首项标记，取消或输入空值时返回 undefined。
 * 验证：node --test tests/gradle-java-home.test.js 的当前路径首项、候选排序、macOS bundle、手动输入和取消场景。
 */
async function pickJavaHome(jdksDirectory: string, currentJavaHome?: string): Promise<string | undefined> {
  const candidates: JdkPickItem[] = [];
  if (currentJavaHome) {
    candidates.push({ label: `${currentJavaHome} (Current JDK)`, description: 'Currently selected Gradle JDK', javaHome: currentJavaHome });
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
