import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readProjectLocalConfig, saveProjectLocalPath, selectProjectLocalRoot } from './projectLocalConfig';
import { automaticSdkCandidates, discoverSdkRoot } from './runtimeContext';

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
 * 输入：可选面板项目根；已配置且存在的目录为当前路径，未配置时使用通用运行时的 SDK 自动发现结果。
 * 输出：当前路径排第一并带靶子图标，手动输入紧随其后；无当前路径时手动输入排第一，其余选项按 Source 名称排序，每项详情均显示来源。确认有效路径后保存为当前项；失焦关闭遵循 VS Code 的 closeOnFocusLost 设置，取消不写配置。
 * 来源：项目 JSON、ANDROID_HOME、ANDROID_SDK_ROOT、系统标准目录；另列项目 sdk.dir 供显式选择，不改变通用自动发现顺序。
 * 验证：node --test tests/android-sdk-setting.test.js 的来源、去重、当前标记、浏览/输入、失焦配置、取消与无效路径场景。
 */
export async function selectAndroidSdkRoot(projectRoot?: string): Promise<void> {
  const root = await selectProjectLocalRoot(projectRoot);
  if (root === undefined) return;
  const local = readProjectLocalConfig(root);
  const activeRoot = local.sdkPath === undefined ? discoverSdkRoot() : directory(local.sdkPath) ? local.sdkPath : '';
  const sources = [{ value: local.sdkPath, source: 'Project sdkPath' }, ...automaticSdkCandidates()];
  const properties = path.join(root, 'local.properties');
  try {
    const text = fs.readFileSync(properties, 'utf8');
    const match = /^\s*sdk\.dir\s*[=:]\s*(.*?)\s*$/m.exec(text);
    if (match?.[1]) sources.push({ value: path.resolve(root, match[1].replace(/\\([\\: =])/g, '$1')), source: 'local.properties: sdk.dir (Native)' });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  /** 功能：按宿主路径规则生成比较键；输入非空 SDK 路径；输出用于去重和查找当前项的键；验证：android-sdk-setting.test.js。 */
  const pathKey = (value: string): string => {
    const absolute = path.resolve(value);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  };
  const candidates = new Map<string, { value: string; sources: string[] }>();
  for (const candidate of sources) {
    if (!candidate.value) continue;
    const value = path.resolve(candidate.value);
    if (candidate.source !== 'Project sdkPath' && !directory(candidate.value)) continue;
    const key = pathKey(value);
    const previous = candidates.get(key);
    if (previous) previous.sources.push(candidate.source);
    else candidates.set(key, { value, sources: [candidate.source] });
  }
  const all = [...candidates.values()];
  const current = activeRoot ? candidates.get(pathKey(activeRoot)) : undefined;
  const ordered = current ? [current, ...all.filter(item => item !== current)] : all;
  const items: SdkItem[] = ordered.map(item => ({
    label: item === current ? `$(target) ${item.value}` : item.value,
    description: item === current ? 'Current active path' : undefined,
    detail: 'Source: ' + item.sources.join(' · '),
    sdkPath: item.value,
  }));
  const manual = { label: 'Enter an Android SDK path manually', detail: 'Source: Manual input', action: 'input' as const };
  const browse = { label: 'Browse for an Android SDK folder', detail: 'Source: Folder picker', action: 'browse' as const };
  const currentItem = current ? items.shift() : undefined;
  const orderedItems = [...items, browse].sort((left, right) => left.detail!.localeCompare(right.detail!) || left.label.localeCompare(right.label));
  items.splice(0, items.length, ...orderedItems);
  items.unshift(manual);
  if (currentItem) items.unshift(currentItem);
  const picked = await vscode.window.showQuickPick(items, { title: 'Select the Android SDK', placeHolder: 'Current SDK and detected sources; confirm a path to save it for this project', ignoreFocusOut: false });
  if (!picked) return;
  let selected = picked.sdkPath;
  if (picked.action === 'browse') selected = (await vscode.window.showOpenDialog({ title: 'Select the Android SDK directory', canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: current ? vscode.Uri.file(current.value) : undefined }))?.[0]?.fsPath;
  if (picked.action === 'input') selected = (await vscode.window.showInputBox({ title: 'Enter an Android SDK path', value: current?.value, prompt: 'Enter the Android SDK directory containing platform-tools', ignoreFocusOut: false }))?.trim();
  if (!selected) return;
  await saveProjectLocalPath(root, 'sdkPath', validateSdk(selected));
}
