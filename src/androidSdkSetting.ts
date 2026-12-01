import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readProjectLocalConfig, removeProjectLocalHistory, saveProjectLocalHistory, saveProjectLocalPath, selectProjectLocalRoot } from './projectLocalConfig';
import { automaticSdkCandidates, discoverSdkRoot } from './runtimeContext';

interface SdkItem extends vscode.QuickPickItem { sdkPath?: string; action?: 'browse' | 'removeHistory'; historyPath?: string; }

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
 * 输入：可选面板项目根；已配置且存在的目录为当前路径，未配置时按 local.properties、环境变量和系统标准目录自动发现。
 * 输出：当前路径排第一并带靶子图标，保留来源详情，不显示额外描述；自动候选保持运行时查找顺序，浏览项排最后。确认有效路径后保存为当前项；失焦关闭遵循 VS Code 的 closeOnFocusLost 设置，取消不写配置。
 * 来源：项目 JSON、local.properties、ANDROID_HOME、ANDROID_SDK_ROOT、系统标准目录；候选顺序与通用运行时自动发现一致。
 * 验证：node --test tests/android-sdk-setting.test.js 的来源、去重、当前标记与无额外描述、浏览、失焦配置、取消与无效路径场景。
 */
export async function selectAndroidSdkRoot(projectRoot?: string): Promise<void> {
  const root = await selectProjectLocalRoot(projectRoot);
  if (root === undefined) return;
  const local = readProjectLocalConfig(root);
  const activeRoot = local.sdkPath === undefined ? discoverSdkRoot(undefined, root) : directory(local.sdkPath) ? local.sdkPath : '';
  const sources = [{ value: local.sdkPath, source: 'Project sdkPath' }, ...automaticSdkCandidates(root)];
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
  let history = local.sdkPathHistory ?? [];
  while (true) {
    const ordered = current ? [current, ...all.filter(item => item !== current)] : all;
    const known = new Set(ordered.map(item => pathKey(item.value)));
    const historyItems: SdkItem[] = history.filter(value => !known.has(pathKey(value))).map(value => ({
      label: value,
      detail: 'Source: Saved history',
      sdkPath: value,
      historyPath: value,
    }));
    const items: SdkItem[] = ordered.map(item => ({
      label: item === current ? `$(target) ${item.value}` : item.value,
      detail: 'Source: ' + item.sources.join(' · '),
      sdkPath: item.value,
    }));
    const browse: SdkItem = { label: 'Browse for an Android SDK folder', detail: 'Source: Folder picker', action: 'browse' };
    const manage: SdkItem | undefined = history.length ? { label: 'Delete a saved Android SDK path', detail: 'Source: Saved history', action: 'removeHistory' } : undefined;
    const currentItem = current ? items.shift() : undefined;
    items.push(...historyItems, browse);
    if (manage) items.push(manage);
    if (currentItem) items.unshift(currentItem);
    const picked = await vscode.window.showQuickPick(items, { title: 'Select the Android SDK', placeHolder: 'Select a detected SDK, saved history, or browse for an SDK folder', ignoreFocusOut: false });
    if (!picked) return;
    if (picked.action === 'removeHistory') {
      const removable = history.map(value => ({ label: value, detail: 'Source: Saved history', action: 'removeHistory' as const, historyPath: value }));
      const remove = await vscode.window.showQuickPick(removable, { title: 'Delete a saved Android SDK path', placeHolder: 'Select a saved path to delete', ignoreFocusOut: false });
      if (!remove?.historyPath) return;
      await removeProjectLocalHistory(root, 'sdkPathHistory', remove.historyPath);
      history = history.filter(value => pathKey(value) !== pathKey(remove.historyPath!));
      continue;
    }
    let selected = picked.sdkPath;
    const fromBrowse = picked.action === 'browse';
    if (fromBrowse) selected = (await vscode.window.showOpenDialog({ title: 'Select the Android SDK directory', canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: current ? vscode.Uri.file(current.value) : undefined }))?.[0]?.fsPath;
    if (!selected) return;
    const validated = validateSdk(selected);
    await saveProjectLocalPath(root, 'sdkPath', validated);
    if (fromBrowse) await saveProjectLocalHistory(root, 'sdkPathHistory', validated);
    return;
  }
}
