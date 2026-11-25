import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readProjectLocalConfig, saveProjectLocalPath, selectProjectLocalRoot } from './projectLocalConfig';

interface SdkItem extends vscode.QuickPickItem { sdkPath?: string; action?: 'browse' | 'input'; }

/** 功能：读取候选是否为目录；输入绝对候选；输出缺失为 false，权限等真实错误传播；验证：android-sdk-setting.test.js。 */
function directory(filename: string): boolean {
  try { return fs.statSync(filename).isDirectory(); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false; throw error; }
}

/** 功能：校验用户选中的 SDK；输入明确路径；输出规范绝对目录，必须包含 platform-tools，不执行任何工具；验证：android-sdk-setting.test.js。 */
function validateSdk(value: string): string {
  if (!path.isAbsolute(value) || /[\x00-\x1f\x7f"]/.test(value)) throw new Error('Android SDK path must be an absolute directory');
  const root = path.resolve(value);
  if (!directory(root) || !directory(path.join(root, 'platform-tools'))) throw new Error('Invalid Android SDK: platform-tools directory was not found under ' + root);
  return root;
}

/**
 * 功能：展示所有可用来源的 SDK 候选及当前路径，确认后保存项目 sdkPath。
 * 输入：可选面板项目根；输出当前项在首位，description 标记当前使用、detail 列出来源，重复路径合并；自动发现、取消不写配置。
 * 来源：项目 JSON、ANDROID_HOME、ANDROID_SDK_ROOT、系统标准目录；另列项目 sdk.dir 供显式选择，不改变通用自动发现顺序。
 * 验证：tests/android-sdk-setting.test.js 的来源全集、当前标记、去重、浏览/输入、取消、无效目录与项目隔离。
 */
export async function selectAndroidSdkRoot(projectRoot?: string): Promise<void> {
  const root = await selectProjectLocalRoot(projectRoot);
  if (root === undefined) return;
  const local = readProjectLocalConfig(root);
  const sources: { value: string | undefined; source: string; automatic: boolean }[] = [
    { value: local.sdkPath, source: 'Project sdkPath', automatic: true },
    { value: process.env.ANDROID_HOME, source: 'ANDROID_HOME', automatic: true },
    { value: process.env.ANDROID_SDK_ROOT, source: 'ANDROID_SDK_ROOT', automatic: true },
    { value: path.join(os.homedir(), 'Library', 'Android', 'sdk'), source: 'macOS standard directory', automatic: true },
    { value: path.join(os.homedir(), 'Android', 'Sdk'), source: 'Linux standard directory', automatic: true },
    { value: process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined, source: 'Windows standard directory', automatic: true },
  ];
  const properties = path.join(root, 'local.properties');
  try {
    const text = fs.readFileSync(properties, 'utf8');
    const match = /^\s*sdk\.dir\s*[=:]\s*(.*?)\s*$/m.exec(text);
    if (match?.[1]) sources.push({ value: path.resolve(root, match[1].replace(/\\([\\: =])/g, '$1')), source: 'local.properties: sdk.dir (Native)', automatic: false });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const candidates = new Map<string, { value: string; sources: string[]; automatic: boolean }>();
  for (const candidate of sources) {
    if (!candidate.value) continue;
    const value = path.resolve(candidate.value);
    if (candidate.source !== 'Project sdkPath' && !directory(value)) continue;
    const key = process.platform === 'win32' ? value.toLowerCase() : value;
    const previous = candidates.get(key);
    if (previous) { previous.sources.push(candidate.source); previous.automatic ||= candidate.automatic; }
    else candidates.set(key, { value, sources: [candidate.source], automatic: candidate.automatic });
  }
  const all = [...candidates.values()];
  const current = local.sdkPath ? all[0] : all.find(item => item.automatic);
  const ordered = current ? [current, ...all.filter(item => item !== current)] : all;
  const items: SdkItem[] = ordered.map(item => ({
    label: item.value,
    ...(item === current
      ? { description: 'Current active path', detail: 'Source: ' + item.sources.join(' · ') }
      : { description: item.sources.join(' · ') }),
    sdkPath: item.value,
  }));
  items.push({ label: 'Browse for an Android SDK folder', action: 'browse' }, { label: 'Enter an Android SDK path manually', action: 'input' });
  const picked = await vscode.window.showQuickPick(items, { title: 'Select the Android SDK', placeHolder: 'Current SDK and detected sources; confirm a path to save it for this project', ignoreFocusOut: true });
  if (!picked) return;
  let selected = picked.sdkPath;
  if (picked.action === 'browse') selected = (await vscode.window.showOpenDialog({ title: 'Select the Android SDK directory', canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: current ? vscode.Uri.file(current.value) : undefined }))?.[0]?.fsPath;
  if (picked.action === 'input') selected = (await vscode.window.showInputBox({ title: 'Enter an Android SDK path', value: current?.value, prompt: 'Enter the Android SDK directory containing platform-tools', ignoreFocusOut: true }))?.trim();
  if (!selected) return;
  await saveProjectLocalPath(root, 'sdkPath', validateSdk(selected));
}
