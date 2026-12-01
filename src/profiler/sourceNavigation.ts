import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { readProjectLocalConfig } from '../projectLocalConfig';

export interface JavaProfilerSourceLocation {
  native: false;
  className: string;
  methodName: string;
  signature: string;
}

export interface NativeProfilerSourceLocation {
  native: true;
  classOrNamespace: string;
  name: string;
  parameters: string[];
  fileName: string;
  vAddress: string;
  isUserCode: boolean;
}

export type ProfilerSourceLocation = JavaProfilerSourceLocation | NativeProfilerSourceLocation;

type SourceCandidate = { uri: vscode.Uri; position: vscode.Position; label: string };

type LocationLike = { uri?: vscode.Uri; range?: vscode.Range; targetUri?: vscode.Uri; targetRange?: vscode.Range };

/**
 * 功能：从当前解析结果建立节点 ID 到定位信息的登记表。
 * 输入：当前结果的调用树；节点必须由 Bridge 提供字符串 id 和受支持 location。
 * 输出：只包含当前结果的 Map；传入空结果会覆盖旧映射。
 * 验证：tests/profiler-source-navigation.test.js 的结果切换和消息白名单用例。
 */
export function registerProfilerLocations(trees: unknown[] | undefined): Map<string, ProfilerSourceLocation> {
  const locations = new Map<string, ProfilerSourceLocation>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const value = node as { id?: unknown; location?: unknown; children?: unknown };
    if (typeof value.id === 'string' && isProfilerSourceLocation(value.location)) locations.set(value.id, value.location);
    if (Array.isArray(value.children)) value.children.forEach(visit);
  };
  (trees ?? []).forEach(visit);
  return locations;
}

/**
 * 功能：处理已登记的 Jump-to-source 定位，不接受 Webview 提供的路径、命令或地址。
 * 输入：宿主登记的 Java/Native location；Java 优先走 definition provider，Native 只用真实文件名。
 * 输出：唯一候选直接打开，多候选交给 QuickPick；找不到源码抛出明确错误。
 * 验证：tests/profiler-source-navigation.test.js 覆盖越界、多候选、无源码、Java 签名和 Native。
 */
export async function jumpToProfilerSource(location: ProfilerSourceLocation, symbolSearchPaths: string[] = []): Promise<void> {
  const candidates = location.native
    ? await findNativeCandidates(location, symbolSearchPaths)
    : await findJavaCandidates(location);
  if (!candidates.length) {
    throw new Error(location.native ? `Native source not found: ${location.fileName}` : `Java/Kotlin source not found: ${location.className}.${location.methodName}${location.signature}`);
  }
  const selected = candidates.length === 1
    ? candidates[0]
    : await vscode.window.showQuickPick(candidates.map(candidate => ({
      label: candidate.label,
      description: candidate.uri.fsPath,
      candidate,
    })), { title: 'Select source location' }).then(item => item?.candidate);
  if (!selected) return;
  await vscode.window.showTextDocument(selected.uri, { selection: new vscode.Range(selected.position, selected.position), preview: false });
}

/**
 * 功能：从项目配置读取受控 Native 符号目录。
 * 输入：当前工作区；配置路径必须仍位于工作区内，避免外部路径成为源码入口。
 * 输出：去重后的绝对目录列表；坏配置由项目配置解析器原样抛出。
 * 验证：tests/profiler-source-navigation.test.js 的路径越界用例。
 */
export function configuredSymbolSearchPaths(): string[] {
  const configured = readProjectLocalConfig().debugger?.symbolSearchPaths ?? [];
  const roots = workspaceRoots();
  return configured.filter(candidate => path.isAbsolute(candidate) && isWithin(candidate, roots));
}

function isProfilerSourceLocation(value: unknown): value is ProfilerSourceLocation {
  if (!value || typeof value !== 'object') return false;
  const location = value as Record<string, unknown>;
  if (location.native === false) return typeof location.className === 'string' && typeof location.methodName === 'string' && typeof location.signature === 'string';
  return location.native === true
    && typeof location.classOrNamespace === 'string'
    && typeof location.name === 'string'
    && Array.isArray(location.parameters)
    && location.parameters.every(parameter => typeof parameter === 'string')
    && typeof location.fileName === 'string'
    && typeof location.vAddress === 'string'
    && typeof location.isUserCode === 'boolean';
}

function workspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map(folder => path.resolve(folder.uri.fsPath));
}

function isWithin(candidate: string, roots: string[]): boolean {
  const resolved = path.resolve(candidate);
  return roots.some(root => {
    const relative = path.relative(root, resolved);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

async function isRegularFile(candidate: string): Promise<boolean> {
  try { return (await fs.stat(candidate)).isFile(); } catch { return false; }
}

function uriFor(fileName: string): vscode.Uri {
  return vscode.Uri.file(fileName);
}

function positionAt(text: string, offset: number): vscode.Position {
  const before = text.slice(0, Math.max(0, offset));
  const line = before.split('\n').length - 1;
  const lastNewline = before.lastIndexOf('\n');
  return new vscode.Position(line, lastNewline < 0 ? before.length : before.length - lastNewline - 1);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sourceClassName(className: string): string {
  const last = className.replace(/\$/g, '.').split('.').pop() ?? className;
  return last.replace(/[^A-Za-z0-9_$]/g, '');
}

async function findJavaCandidates(location: JavaProfilerSourceLocation): Promise<SourceCandidate[]> {
  const className = location.className.trim();
  const methodName = location.methodName.trim();
  const simpleName = sourceClassName(className);
  if (!className || !methodName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(simpleName)) return [];
  const files = await vscode.workspace.findFiles(`**/${simpleName}.{java,kt,kts}`, '**/{node_modules,.git,build}/**');
  const candidates: SourceCandidate[] = [];
  const classPattern = new RegExp(`\\b(?:class|interface|object|enum|record)\\s+${escapeRegExp(simpleName)}\\b`);
  const methodPattern = new RegExp(`\\b${escapeRegExp(methodName)}\\s*\\(`);
  for (const uri of files) {
    const fileName = path.resolve(uri.fsPath);
    if (!isWithin(fileName, workspaceRoots()) || !(await isRegularFile(fileName))) continue;
    const text = await fs.readFile(fileName, 'utf8');
    if (!classPattern.test(text)) continue;
    const method = methodPattern.exec(text);
    const classMatch = text.match(classPattern);
    const position = positionAt(text, method?.index ?? classMatch?.index ?? 0);
    const definitions = await definitionLocations(uri, position);
    if (definitions.length) {
      candidates.push(...definitions.map(definition => ({ ...definition, label: `${path.basename(definition.uri.fsPath)}:${definition.position.line + 1}` })));
    } else {
      candidates.push({ uri, position, label: `${path.basename(fileName)}:${position.line + 1} (${methodName}${location.signature})` });
    }
  }
  return uniqueCandidates(candidates);
}

async function findNativeCandidates(location: NativeProfilerSourceLocation, symbolSearchPaths: string[]): Promise<SourceCandidate[]> {
  const fileName = location.fileName.trim();
  if (!fileName) return [];
  const roots = [...workspaceRoots(), ...symbolSearchPaths.map(candidate => path.resolve(candidate))].filter((root, index, all) => all.indexOf(root) === index);
  const candidates: string[] = [];
  if (path.isAbsolute(fileName)) candidates.push(path.resolve(fileName));
  else for (const root of roots) candidates.push(path.resolve(root, fileName));
  const baseName = path.basename(fileName);
  const searched = await vscode.workspace.findFiles(`**/${baseName}`, '**/{node_modules,.git,build}/**');
  candidates.push(...searched.map(uri => uri.fsPath));
  const valid = [...new Set(candidates.map(candidate => path.resolve(candidate)))].filter(candidate => isWithin(candidate, roots));
  const result: SourceCandidate[] = [];
  for (const candidate of valid) {
    if (path.basename(candidate) !== baseName || !(await isRegularFile(candidate))) continue;
    result.push({ uri: uriFor(candidate), position: new vscode.Position(0, 0), label: `${baseName} — ${candidate}` });
  }
  return uniqueCandidates(result);
}

async function definitionLocations(uri: vscode.Uri, position: vscode.Position): Promise<SourceCandidate[]> {
  const definitions = await vscode.commands.executeCommand<LocationLike[] | LocationLike | undefined>('vscode.executeDefinitionProvider', uri, position);
  const values = Array.isArray(definitions) ? definitions : definitions ? [definitions] : [];
  const roots = workspaceRoots();
  return values.flatMap(definition => {
    const target = definition.targetUri ?? definition.uri;
    const range = definition.targetRange ?? definition.range;
    if (!target || !range || !isWithin(target.fsPath, roots)) return [];
    return [{ uri: target, position: range.start, label: `${path.basename(target.fsPath)}:${range.start.line + 1}` }];
  });
}

function uniqueCandidates(candidates: SourceCandidate[]): SourceCandidate[] {
  const seen = new Set<string>();
  return candidates.filter(candidate => {
    const key = `${path.resolve(candidate.uri.fsPath)}:${candidate.position.line}:${candidate.position.character}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
