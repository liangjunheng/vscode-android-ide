import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { performance } from 'node:perf_hooks';
import { adbPath, sdkRoot } from '../sdk';
import { DebugDevice } from '../android-debugger/device';
import { getAndroidDebugConfigurations, selectAndroidDebugConfiguration, startAndroidDebugging } from '../android-debugger';
import { AndroidAttachTargetUnavailable } from '../android-debugger/errors';
import { discoverVariantSources, NativeSourceModule } from './androidProjectModel';
import { AndroidVariant, GradleToolingClient, validateAndroidVariants, validateVariantTasks, VariantTask } from './gradleTooling';
import { classifyGradleJdkError, currentGradleJavaHome, GradleJdkError, requireGradleJavaRuntime } from './gradleJavaHome';
import { omitAuto } from '../android-debugger/autoConfig';
import { BuildInputTracker } from './buildInputTracker';

interface Project { id: string; label: string; root: string; wrapper: string; tasks: string[]; variants: AndroidVariant[]; variantTasks: VariantTask[]; }
const TOOLBAR_ACTIONS = ['runApp', 'debugLaunch', 'debugAttach'] as const;
type ToolbarAction = typeof TOOLBAR_ACTIONS[number];
type ActiveAction = 'run' | ToolbarAction;

/** 功能：映射宿主动作为按钮状态；输入操作名；输出高亮动作或空；验证：tests/android-build.test.js。 */
function activeToolbarAction(action?: string): ActiveAction | undefined {
  if (action === 'run' || action === 'runApp' || action === 'debugLaunch' || action === 'debugAttach') return action;
  return undefined;
}
interface ApkMetadata { applicationId: string; elements?: unknown; metadataPath: string; }
interface Target { id: string; label: string; module: string; variant: string; task: string; action: VariantTask['action']; kind?: AndroidVariant['kind']; buildable: boolean; debuggable: boolean; installable: boolean; assemble: string; install: string; }
interface RunMode { id: string; label: string; action: 'run' | 'debug'; config?: vscode.DebugConfiguration; }
interface LaunchedApp { serial: string; packageName: string; cwd: string; }
interface Operation { controller: AbortController; done: Promise<void>; action?: string; debugCleanup?: Promise<void>; stopDebugSession?: (destroy: boolean) => Promise<void>; app?: LaunchedApp; appStart?: Promise<void>; }
interface OwnedProcess { child: ChildProcess; closed: Promise<void>; termination?: Promise<void>; }
interface GradleProjectCache { projects: { root: string; tasks: string[]; variants: AndroidVariant[]; variantTasks: VariantTask[] }[]; }
const GRADLE_CACHE_KEY = 'android-ide.gradleProjects.v1';
interface BuildSelection { project: string; targets: { project: string; target: string }[]; }
const BUILD_SELECTION_KEY = 'android-ide.buildSelection';

// 功能：严格解析独立选择记录，规范化绝对根并拒绝重复，只恢复当前工作区内的项目记忆。
// 输入：workspaceState 的未知数据；工作区目录取自宿主，未受信任工作区不得调用。
// 输出：隔离后的选择记录；结构、根目录或完整 Gradle 任务路径非法时明确抛错。
// 验证：node --test tests/android-build.test.js，选择损坏、重复根、工作区隔离和信任用例。
function validateBuildSelection(input: unknown): BuildSelection {
  // 功能：统一拒绝非法选择结构。
  // 输入：已确认不满足选择协议的数据分支。
  // 输出：抛出明确选择错误，不继续恢复。
  // 验证：android-build.test.js 的坏选择输入用例。
  const invalid = (): never => { throw new Error('Invalid Android build selection'); };
  // 功能：规范化绝对 Gradle 根以校验重复和工作区归属。
  // 输入：未知根目录值。
  // 输出：绝对规范路径，非法值抛错。
  // 验证：android-build.test.js 的相对根及重复根用例。
  const root = (value: unknown): string => {
    if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) return invalid();
    return path.resolve(value);
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !['project', 'targets'].every(key => Object.hasOwn(input, key))
    || Object.keys(input).some(key => !['project', 'targets'].includes(key))) return invalid();
  const value = input as Record<string, unknown>;
  const project = root(value.project);
  if (!Array.isArray(value.targets)) return invalid();
  const roots = new Set<string>();
  const targets = value.targets.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || !['project', 'target'].every(key => Object.hasOwn(item, key))
      || Object.keys(item).some(key => !['project', 'target'].includes(key))) return invalid();
    const project = root(item.project);
    const key = process.platform === 'win32' ? project.toLowerCase() : project;
    const target: unknown = item.target;
    if (roots.has(key) || typeof target !== 'string') return invalid();
    roots.add(key);
    if (!target.startsWith(':') || /[/\\<>"?*|\x00-\x1f\x7f]/.test(target)
      || target.slice(1).split(':').some(segment => !segment.trim() || segment === '.' || segment === '..')) return invalid();
    return { project, target };
  });
  const folders = vscode.workspace.workspaceFolders?.map(folder => path.resolve(folder.uri.fsPath)) || [];
  // 功能：判断选择根是否属于当前工作区，拒绝相邻前缀目录。
  // 输入：规范化后的绝对根和宿主工作区目录。
  // 输出：属于任一工作区时返回真。
  // 验证：android-build.test.js 的工作区选择隔离用例。
  const belongs = (project: string): boolean => folders.some(folder => {
    const relative = path.relative(folder, project);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
  });
  return { project: belongs(project) ? project : '', targets: targets.filter(item => belongs(item.project)) };
}
/** 当前 Build 选择解析出的调试源码身份，不包含设备或会话状态。 */
export interface AndroidDebugProject { androidProjectRoot: string; androidModuleRoot: string; androidVariant: string; androidSourceRoots: string[]; androidNativeModules?: NativeSourceModule[]; packageName?: string; androidAbiSupported?: string[]; }
const LIMIT = 256 * 1024;
export class Cancelled extends Error {
  /** 功能：标记用户主动停止；输出供面板区分普通业务错误的取消异常；验证：tests/android-build.test.js。 */
  constructor() { super('Operation cancelled'); }
}

// 功能：解析真实任务输出并规范化模块路径。
// 输入：Gradle tasks 的文本输出；输出：去重排序后的 assemble/bundle/install/sign2install 任务路径，不构造不存在的任务。
// 验证：node --test tests/android-build.test.js，覆盖任务格式和默认变体选择。
export function parseGradleTasks(text: string): string[] {
  const tasks = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(:?[\w.-]+(?::[\w.-]+)*)(?:\s+-.*)?\s*$/.exec(line);
    const task = match && ':' + match[1].replace(/^:/, '');
    if (task && /:(?:(?:assemble|bundle|install)[\w.-]+|sign2install[\w.-]*)$/.test(task)) tasks.add(task);
  }
  return [...tasks].sort();
}

// 功能：按完整真实任务建立独立目标，AGP 变体只提供唯一关联身份和能力，不合并 assemble/install/sign2install。
// 输入：同次任务、AGP 变体及 variantTasks；所有关联任务必须存在于任务全集。
// 输出：每任务一个目标；标签为完整任务名拼接首字母大写的模块/根项目名，无空格及竖线；执行始终保留原任务路径。
// 验证：node --test tests/android-build.test.js，覆盖签名安装、任务不合并、库、无关联、缓存一致性和选择重启。
function buildTargets(project?: Project): Target[] {
  if (!project) return [];
  const variants = validateAndroidVariants(project.variants);
  const tasks = validateVariantTasks(project.variantTasks, variants);
  const paths = new Set(project.tasks);
  if (tasks.some(task => !paths.has(task.path))) throw new Error('Android variant task missing from Gradle tasks');
  const associations = new Map<string, { model: AndroidVariant; assemble: string; install: string }>();
  for (const model of variants) {
    const suffix = model.name[0].toUpperCase() + model.name.slice(1);
    const prefix = model.modulePath === ':' ? ':' : model.modulePath + ':';
    const assemble = prefix + 'assemble' + suffix;
    const install = prefix + 'install' + suffix;
    if (model.buildable !== paths.has(assemble)) throw new Error('Android variant build capability does not match Gradle tasks: ' + assemble);
    if (model.installable !== (model.kind === 'application' && paths.has(install))) throw new Error('Android variant installation capability does not match Gradle tasks: ' + install);
    associations.set(prefix + model.name, { model, assemble: model.buildable ? assemble : '', install: model.installable ? install : '' });
  }
  return tasks.map(task => {
    const module = task.modulePath === ':' ? '' : task.modulePath.slice(1);
    const prefix = task.modulePath === ':' ? ':' : task.modulePath + ':';
    const associated = task.variant ? associations.get(prefix + task.variant) : undefined;
    const assemble = task.action === 'build' ? task.path : associated?.assemble || '';
    const install = task.action === 'install' ? task.path : associated?.install || '';
    const owner = module || project.label;
    const ownerSuffix = owner.split(/[:\s]+/).filter(Boolean).map(part => part[0].toUpperCase() + part.slice(1)).join('');
    return { id: task.path, label: task.path.slice(prefix.length) + ownerSuffix, module, variant: task.variant,
      task: task.path, action: task.action, kind: associated?.model.kind, buildable: !!assemble,
      debuggable: task.debuggable, installable: !!install, assemble, install };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

type VariantOption = Pick<Target, 'id' | 'label' | 'module' | 'task' | 'variant' | 'kind' | 'buildable' | 'debuggable' | 'installable'>;

// 功能：按选项本身的能力分组，依次为 Debug、Installable、Build。
// 输入：已投影为任务自身能力的选项，不包含工具栏借用关联任务的能力。
// 输出：用于弹窗排序的优先级。
// 验证：node --test --test-name-pattern="target ordering|installation capability" tests/android-build.test.js。
function variantCapabilityRank(option: VariantOption): number {
  return option.debuggable ? 0 : option.installable ? 1 : 2;
}

// 功能：按选项自身任务类型生成徽标和筛选数据，再按能力、根项目、模块路径排序。
// 输入：已按任务 ID 排序的正式目标；AGP 调试能力仅用于安装任务的 Debug 标记。
// 输出：构建任务仅标记 Build，安装任务标记 Installable，可调试的安装任务同时标记 Debug；不修改工具栏和执行所用目标。
// 验证：node --test --test-name-pattern="target ordering|installation capability|independent task" tests/android-build.test.js；node --test --test-name-pattern="variant capabilities" tests/build-panel-ui.test.js。
function orderVariantOptions(targets: Target[]): VariantOption[] {
  return targets.map(({ id, label, module, task, variant, kind, action, debuggable }) => ({
    id, label, module, task, variant, kind,
    buildable: action === 'build',
    installable: action === 'install',
    debuggable: action === 'install' && debuggable,
  })).sort((a, b) => variantCapabilityRank(a) - variantCapabilityRank(b)
    || Number(a.module !== '') - Number(b.module !== '')
    || a.module.localeCompare(b.module));
}

/// 功能：为项目查询失败补充项目与 Wrapper 上下文，保留可编辑配置的 JDK 错误类型。
/// 输入：项目根、Wrapper 及真实查询异常。
/// 输出：带原始原因的诊断，不把普通查询失败标记为 JDK 错误。
/// 验证：node --test tests/android-build.test.js 的配置提示和失败重试用例。
function gradleDiscoveryError(root: string, wrapper: string, error: unknown): Error {
  const original = classifyGradleJdkError(error);
  const detail = original instanceof Error ? original.message : String(original);
  const message = 'Gradle Project discovery failed in ' + root + ' via Tooling API (' + path.basename(wrapper) + ' distribution): ' + detail;
  return original instanceof GradleJdkError ? new GradleJdkError(message, { cause: original }) : new Error(message, { cause: error });
}

// 功能：只解析所选项目/模块/真实 AGP 变体的 APK metadata；无唯一关联或匹配缺失返回 undefined。
// 输入：正式模型及独立任务目标；输出：匹配 metadata，坏 JSON/非法 ID 及 IO 故障原样抛错，不扫描其他模块。
// 回归：Node>=22，node --test tests/android-build.test.js；current application ID两项断言隔离、切换及缺失/损坏区别，metadata and launcher failures断言Run拒绝缺失而Debug不强制要求metadata。
function apkMetadataFor(project: Project, target: Target): ApkMetadata | undefined {
  if (!target.variant) return undefined;
  const base = path.join(project.root, ...target.module.split(':'), 'build', 'outputs', 'apk');
  // 递归收集所选模块APK目录内metadata路径；目录不存在为空，其他IO异常不吞，current application ID回归覆盖缺失与多变体。
  const visit = (dir: string): string[] => {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const file = path.join(dir, entry.name);
      return entry.isDirectory() ? visit(file) : entry.name === 'output-metadata.json' ? [file] : [];
    });
  };
  let matched: ApkMetadata | undefined;
  for (const file of visit(base)) {
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (String(meta.variantName || meta.variant || '').toLowerCase() !== target.variant.toLowerCase()) continue;
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(meta.applicationId || '')) throw new Error('Invalid applicationId in ' + file);
    if (matched) throw new Error('Multiple APK metadata files for ' + target.label + ': ' + matched.metadataPath + ', ' + file);
    matched = { ...meta, metadataPath: file };
  }
  return matched;
}

// 保留其他调用方的只读包名契约；android-build.test.js验证多根/模块/变体选择与坏metadata传播。
function applicationIdFor(project: Project, target: Target): string | undefined { return apkMetadataFor(project, target)?.applicationId; }

// 功能：判定所选变体是否有可直接安装的单一通用 APK。
// 输入：所选变体的 AGP 清单及其位置；输出：清单同目录内已存在的 APK，或明确不可复用。
// 验证：node --test --test-name-pattern="APK reuse" tests/android-build.test.js。
function reusableApk(metadata?: ApkMetadata): string | undefined {
  const elements = metadata?.elements;
  if (!metadata || !Array.isArray(elements) || elements.length !== 1) return undefined;
  const { outputFile, filters } = elements[0] ?? {};
  if (typeof outputFile !== 'string' || !/^[^/\\:]+\.apk$/.test(outputFile) || !Array.isArray(filters) || filters.length !== 0) return undefined;
  const file = path.join(path.dirname(metadata.metadataPath), outputFile);
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

// 仅从完整ABI split输出集合读取构建约束；universal/缺失保持未知，不用单个split误判整个应用。
// 回归：node --test tests/android-build.test.js验证split、universal、缺失及非法ABI，Native provider再结合设备实际ABI。
function nativeAbisFor(meta: ApkMetadata | undefined): string[] | undefined {
  if (meta?.elements === undefined) return undefined;
  if (!Array.isArray(meta.elements)) throw new Error('Invalid Native APK elements metadata');
  const abis = new Set<string>();
  for (const element of meta.elements) {
    if (!element || typeof element !== 'object') throw new Error('Invalid Native APK output metadata');
    if (element.filters === undefined) return undefined;
    if (!Array.isArray(element.filters)) throw new Error('Invalid Native APK filters metadata');
    const filters = element.filters.filter((filter: any) => filter?.filterType === 'ABI');
    if (!filters.length) return undefined;
    if (filters.length !== 1 || !['armeabi', 'armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'].includes(filters[0].value)) throw new Error('Invalid Native APK ABI metadata');
    abis.add(filters[0].value);
  }
  return abis.size ? [...abis] : undefined;
}

// 功能：为显式 Run 和精确项目查询读取所选任务对应包名，Debug 不依赖此必填契约。
// 输入：正式项目及任务目标；输出：包名，无唯一 AGP 关联或缺 metadata 时明确报错。
// 回归：node --test tests/android-build.test.js；metadata and launcher failures验证Run缺失报错而外部Debug不受影响，run installs selected package验证定向包名。
function packageFor(project: Project, target: Target): string {
  if (!target.variant) throw new Error('Cannot resolve applicationId: selected Gradle task has no unique AGP variant: ' + target.task);
  const applicationId = applicationIdFor(project, target);
  if (applicationId === undefined) throw new Error('No APK metadata for ' + target.label);
  return applicationId;
}

// 管理单一操作、定向安装及输出资源；npm test android-build 回归执行所有动作及生命周期。
export class AndroidBuildController implements vscode.Disposable {
  private projects: Project[] = [];
  private cachedProjects?: Project[];
  private initialization?: Promise<void>;
  private readonly projectToolPaths = new Map<string, string>();
  private gradleRefreshPending = false;
  private projectId = '';
  private targetId = '';
  private selection: BuildSelection = { project: '', targets: [] };
  private operation?: Operation;
  private child?: OwnedProcess;
  private stopping?: Promise<void>;
  private releaseStopWait?: () => void;
  private repeatAction?: { message: { type: 'buildPanel'; action: ToolbarAction }; serial?: string };
  private disposed = false;
  private launched?: LaunchedApp;
  private debugSession?: vscode.DebugSession;
  private debugTermination?: vscode.Disposable;
  private runModeId = 'run';
  private activeAction?: ActiveAction;
  private activeSessionStop?: (destroy: boolean) => Promise<void>;
  private cleanupPending = false;
  private readonly orphanCleanups = new Set<Promise<void>>();
  private readonly appStops = new Map<string, Promise<void>>();
  private pendingOutput = '';
  private outputQueued = false;
  private outputClosed = false;
  private snapshot?: Record<string, any>;
  private readonly output: vscode.OutputChannel;
  private readonly tooling: GradleToolingClient;
  private readonly inputTracker = new BuildInputTracker();

  // 保存状态出口；调试会话监听在启动前建立并在所属会话终止后释放，避免错过立即终止事件。
  // 回归：node --test tests/android-build.test.js，验证立即终止后可重入且不误停其他会话。
  constructor(private post: (message: any) => void, extensionPath: string, private readonly workspaceState?: vscode.Memento) {
    this.output = vscode.window.createOutputChannel('Android Build');
    this.tooling = new GradleToolingClient(extensionPath);
  }

  // 一次性初始化共享Promise，重复调用不重新读取旧缓存或启动查询；android-build初始化重复调用回归验证。
  initialize(): Promise<void> {
    return this.initialization ??= this.restoreAndRefresh();
  }

  /** 功能：取得面板当前项目根；输入正式或缓存选择；输出明确项目根，尚未发现时不猜其他项目；验证：android-build.test.js。 */
  currentProjectRoot(): string | undefined {
    return (this.cachedProjects ?? this.projects).find(project => project.id === this.projectId)?.root;
  }

  /**
   * 功能：按项目合并本机 JDK/SDK 路径变更，保持忙碌操作和活动调试会话的资源归属。
   * 输入：本机 JSON 所属项目根；读取该项目的有效 JDK 与自动发现的 SDK。
   * 输出：只有有效路径变化才排队刷新模型，不重跑原任务；文件读取错误直接传播。
   * 验证：tests/android-build.test.js、tests/mirror-configuration.test.js 的项目隔离、同值、忙碌及文件事件用例。
   */
  onProjectLocalConfigChanged(projectRoot: string): void {
    if (this.disposed || !vscode.workspace.isTrusted) return;
    const root = path.resolve(projectRoot);
    const paths = JSON.stringify([currentGradleJavaHome(root), sdkRoot(root)]);
    if (this.projectToolPaths.get(root) === paths) return;
    this.projectToolPaths.set(root, paths);
    this.gradleRefreshPending = true;
    this.flushGradleRefresh();
  }

  /// 功能：在操作的真实完成边界执行已请求的 Gradle 刷新，不重跑失败的原任务。
  /// 输入：挂起刷新和当前已有操作、停止状态。
  /// 输出：至多开始一个模型查询；模型失败保持快照和 JDK 提示，不影响原操作结算。
  /// 验证：node --test tests/android-build.test.js 的 JDK 连续修改、失败、停止和停用用例。
  private flushGradleRefresh(): void {
    if (!this.gradleRefreshPending || this.disposed || this.operation || this.stopping || this.cleanupPending) return;
    this.gradleRefreshPending = false;
    void this.handle({ type: 'buildPanel', action: 'refresh' }, undefined, false).catch(error => {
      if (!(error instanceof Cancelled)) console.warn('W: Gradle refresh after project path change failed', error);
    });
  }

  // 功能：一次读取受信任工作区选择，按项目回显缓存并立即刷新，旧缓存缺少整个 AGP 或任务元数据字段时不回显。
  // 输入：独立选择记录、持久化任务、AGP 变体及 variantTasks；已存在的损坏字段必须拒绝。
  // 输出：仅用严格校验模型恢复对应根的有效目标供 loading 回显，不将名称转换为能力。
  // 验证：node --test tests/android-build.test.js，覆盖缓存能力保真、旧快照失效、损坏数据及工作区隔离。
  private async restoreAndRefresh(): Promise<void> {
    if (this.disposed) throw new Error('Android build controller is disposed');
    if (!vscode.workspace.isTrusted) return this.handle({ type: 'buildPanel', action: 'refresh' }, undefined, false);
    try {
      const selection = this.workspaceState?.get<unknown>(BUILD_SELECTION_KEY);
      if (selection !== undefined) this.selection = validateBuildSelection(selection);
      const cached = this.workspaceState?.get<GradleProjectCache>(GRADLE_CACHE_KEY);
      if (cached !== undefined) {
        if (!cached || !Array.isArray(cached.projects) || cached.projects.some(project => !project || typeof project.root !== 'string' || !path.isAbsolute(project.root)
          || !Array.isArray(project.tasks) || project.tasks.some(task => typeof task !== 'string' || !/^:(?:[^:\r\n]+:)*[^:\r\n]+$/.test(task)))) throw new Error('Invalid Gradle project cache');
        const folders = vscode.workspace.workspaceFolders?.map(folder => path.resolve(folder.uri.fsPath)) || [];
        this.cachedProjects = cached.projects.flatMap(project => {
          const variants = Object.hasOwn(project, 'variants') ? validateAndroidVariants(project.variants) : undefined;
          const variantTasks = Object.hasOwn(project, 'variantTasks') ? validateVariantTasks(project.variantTasks, variants || []) : undefined;
          if (!variants || !variantTasks) return [];
          const model: Project = { id: project.root, label: path.basename(project.root), root: project.root,
            wrapper: path.join(project.root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'), tasks: project.tasks, variants, variantTasks };
          buildTargets(model);
          return [model];
        }).filter(project => folders.some(folder => {
          const relative = path.relative(folder, project.root);
          return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
        }));
        this.projectId = this.cachedProjects.find(project => project.id === this.selection.project)?.id || this.cachedProjects[0]?.id || '';
        this.targetId = this.chooseDefault(this.cachedProjects.find(project => project.id === this.projectId));
      }
    } catch (error) {
      this.cachedProjects = undefined;
      this.projects = [];
      this.projectId = ''; this.targetId = '';
      this.state('Failed', String(error));
      throw error;
    }
    return this.handle({ type: 'buildPanel', action: 'refresh' }, undefined, false);
  }

  // 只读所选项目/模块/变体applicationId，可限定所属workspace；未知交Native/Explorer后备解析，真实故障不吞。
  // 回归：Node>=22，node --test tests/android-build.test.js；current application ID两项断言多根/模块/变体隔离、切换、零副作用、缺失undefined及真实故障抛错。
  private currentApkMetadata(workspaceRoot?: string): ApkMetadata | undefined {
    if (this.disposed) throw new Error('Android build controller is disposed');
    if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
    const project = this.projects.find(p => p.id === this.projectId);
    const target = buildTargets(project).find(t => t.id === this.targetId);
    if (!project || !target) return undefined;
    if (workspaceRoot !== undefined) {
      const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.root));
      if (!owner || path.resolve(owner.uri.fsPath) !== path.resolve(workspaceRoot)) return undefined;
    }
    return apkMetadataFor(project, target);
  }

  // 只读包名，不因Native ABI筛选改变Explorer行为；android-build.test.js验证当前ID与workspace隔离。
  currentApplicationId(workspaceRoot?: string): string | undefined { return this.currentApkMetadata(workspaceRoot)?.applicationId; }

  // 给Native提供一次读取的所选Gradle包名/ABI约束；android-build.test.js验证split/universal与错误传播。
  currentNativeDebugMetadata(workspaceRoot?: string): { packageName: string; abiSupported?: string[] } | undefined {
    const metadata = this.currentApkMetadata(workspaceRoot);
    if (!metadata) return undefined;
    const abiSupported = nativeAbisFor(metadata);
    return { packageName: metadata.applicationId, ...(abiSupported ? { abiSupported } : {}) };
  }

  /// 功能：把面板之外发生的 JDK 错误写入构建状态行，不改变现有操作归属。
  /// 输入：已经确认的 JDK 诊断；普通错误由原入口处理。
  /// 输出：保存错误与修改配置能力，Device Tools 重开时同步；停用后不发布。
  /// 验证：node --test tests/android-build.test.js tests/mirror-configuration.test.js。
  reportGradleJdkError(error: GradleJdkError): void {
    if (!this.disposed) this.state('Failed', String(error), true);
  }

  // 功能：发布并保存两侧共用的项目、变体及操作能力快照。
  // 输入：已校验模型和操作状态；仅 JDK 失败允许修改配置。
  // 输出：targets 按选项自身任务能力排序和标记；target* 保留当前目标的组合执行能力，诊断原样发布。
  // 验证：node --test tests/android-build.test.js tests/build-panel-ui.test.js。
  private state(status: string, error?: string, canEditGradleJavaHome = false): void {
    const projects = this.cachedProjects ?? this.projects;
    const project = projects.find(p => p.id === this.projectId);
    const targets = buildTargets(project);
    const target = targets.find(item => item.id === this.targetId);
    const applicationLabel = target?.label || project?.label || 'Application';
    const runModes = getAndroidDebugConfigurations().map((config, index) => ({ id: 'debug-' + index, label: config.name, action: 'debug' as const }));
    const busy = !this.stopping && !!this.operation && !this.operation.controller.signal.aborted;
    const gradleLoading = busy && this.operation?.action === 'refresh';
    this.snapshot = { type: 'buildState', projects: projects.map(p => ({ id: p.id, label: p.label })), project: this.projectId,
      targets: orderVariantOptions(targets), target: this.targetId, targetVariant: target?.variant, targetBuildable: target?.buildable === true, targetDebuggable: target?.debuggable === true, targetInstallable: target?.installable === true, runMode: this.runModeId, runModes: [{ id: 'run', label: applicationLabel, action: 'run' as const }, ...runModes], activeAction: this.activeAction === 'runApp' ? 'run' : this.activeAction, toolbarAction: this.activeAction === 'run' ? undefined : this.activeAction, operationAction: this.operation?.action, busy, stopping: !!this.stopping || this.cleanupPending, cleanupFailed: this.cleanupPending, gradleLoading, running: !this.stopping && (!!this.debugSession || (!busy && !!this.launched)), status, ...(error ? { error, ...(canEditGradleJavaHome ? { canEditGradleJavaHome: true } : {}) } : {}) };
    this.post(this.snapshot);
  }

  // 功能：为一次新操作重置输出和待写批次，旧微任务不会把上一次文本写回。
  // 输入：已通过入口互斥检查的新动作；输出：清空通道及内存日志，不改变通道可见性。
  // 验证：tests/android-build.test.js 的 output fresh operation 用例。
  private resetOutput(): void {
    this.pendingOutput = '';
    this.output.clear();
  }

  // 功能：合并当前微任务的日志增量，不缓存或重传已写入通道的历史。
  // 输入：原始命令、阶段或错误日志；输出：仅排队等待增量写入，子进程返回值的长度限制不受影响。
  // 验证：android-build.test.js 的 output batches、output appends 与销毁回归。
  private log(text: string): void {
    if (this.outputClosed || !text) return;
    this.pendingOutput += text;
    if (!this.outputQueued) {
      this.outputQueued = true;
      void Promise.resolve().then(() => this.flushOutput()).catch(error => console.warn('W: Failed to update Android Build output', error));
    }
  }

  // 功能：将当前批次增量追加到通道，绝不重写正在显示的历史。
  // 输入：排队批次及通道生命周期；输出：至多一次追加，销毁后不写入。
  // 验证：android-build.test.js 的跨阈值增量及销毁后微任务回归。
  private flushOutput(): void {
    if (!this.outputQueued) return;
    this.outputQueued = false;
    const pending = this.pendingOutput;
    this.pendingOutput = '';
    if (!this.outputClosed && pending) this.output.append(pending);
  }

  // 每个异步阶段校验取消和信任；npm test trust/cancel 断言无后续命令及伪成功。
  private check(operation: Operation): void {
    if (operation.controller.signal.aborted) throw new Cancelled();
    if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
  }

  /**
   * 功能：用项目本机 JDK 与手动或自动发现的 SDK 执行 Gradle Wrapper，不改宿主环境。
   * 输入：所属操作、Wrapper 命令、任务参数、明确项目根，以及可选设备与生成脚本。
   * 输出：仅向该子进程传入所选 JAVA_HOME、SDK 环境与 Gradle JVM 参数，保留原有取消和清理语义。
   * 验证：node --test tests/android-build.test.js，覆盖含空格路径、模型和 Wrapper 同源、以及 ADB 环境隔离。
   */
  private async runGradle(operation: Operation, wrapper: string, args: string[], cwd: string, serial?: string, generatedInitScript?: string): Promise<string> {
    this.check(operation);
    const { home } = requireGradleJavaRuntime(cwd);
    const sdk = sdkRoot(cwd);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'JAVA_HOME')),
      JAVA_HOME: home, ...(sdk ? { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } : {}), ...(serial ? { ANDROID_SERIAL: serial } : {}) };
    try {
      return await this.run(operation, wrapper, args, cwd, env, generatedInitScript, home);
    } catch (error) {
      this.check(operation);
      throw classifyGradleJdkError(error);
    }
  }

  // 功能：启动自己的 Wrapper 或 ADB；Windows 仅通过环境变量传递内部生成的路径，其余参数保持白名单。
  // 输入：所属操作、命令、参数及子进程环境；JDK 和 init script 参数只由 runGradle 设置。
  // 输出：等待所属子进程 close 并返回输出；参数不安全、启动失败或非零退出均拒绝。
  // 验证：node --test tests/android-build.test.js，覆盖 Wrapper JDK、source runner、Windows 实际路径和取消屏障。
  private async run(operation: Operation, command: string, args: string[], cwd: string, env = process.env, generatedInitScript?: string, gradleJavaHome?: string, trackChild = true): Promise<string> {
    this.check(operation);
    const bat = process.platform === 'win32' && path.basename(command).toLowerCase() === 'gradlew.bat';
    if (generatedInitScript !== undefined && (args[0] !== '--init-script' || args[1] !== generatedInitScript || args.filter(arg => arg === '--init-script').length !== 1 || !path.isAbsolute(generatedInitScript) || /[\x00-\x1f\x7f"]/.test(generatedInitScript) || !fs.lstatSync(generatedInitScript).isFile())) throw new Error('Invalid generated Gradle init script');
    if (bat && args.some((arg, index) => !(generatedInitScript !== undefined && index === 1) && !/^[\w:=-]+$/.test(arg))) throw new Error('Unsafe Gradle argument');
    const tokens = args.map((arg, index) => generatedInitScript !== undefined && index === 1 ? '"%DSH_SOURCE_INDEX_INIT_PATH%"' : arg);
    const childEnv = generatedInitScript === undefined ? env : { ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'DSH_SOURCE_INDEX_INIT_PATH')), DSH_SOURCE_INDEX_INIT_PATH: generatedInitScript };
    const wrapperCommand = 'gradlew.bat ' + tokens.join(' ') + (gradleJavaHome === undefined ? '' : ' "-Dorg.gradle.java.home=%JAVA_HOME%"');
    const processArgs = gradleJavaHome === undefined ? args : [...args, '-Dorg.gradle.java.home=' + gradleJavaHome];
    const child = bat
      ? spawn('cmd.exe', ['/d', '/v:off', '/s', '/c', wrapperCommand], { cwd, env: childEnv, shell: false, windowsHide: true, windowsVerbatimArguments: true })
      : spawn(command, processArgs, { cwd, env: childEnv, shell: false, windowsHide: true, detached: process.platform !== 'win32' });
    let text = '', launchError: Error | undefined;
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const owned = { child, closed };
    if (trackChild) this.child = owned;
    this.log('> ' + path.basename(command) + ' ' + args.join(' ') + '\n');
    try {
      return await new Promise<string>((resolve, reject) => {
        const append = (chunk: Buffer | string) => { const value = chunk.toString(); text = (text + value).slice(-LIMIT); this.log(value); };
        child.stdout?.on('data', append); child.stderr?.on('data', append);
        child.once('error', error => { launchError = error; });
        child.once('close', code => {
          if (operation.controller.signal.aborted) reject(new Cancelled());
          else if (launchError) reject(launchError);
          else if (code !== 0) reject(new Error('Command failed (' + code + '): ' + text));
          else resolve(text);
        });
      });
    } finally { if (trackChild && this.child === owned) this.child = undefined; }
  }

  // 终止拥有的进程树并等待 close；npm test cancel/Windows 用 EventEmitter 断言关闭前不完成。
  private terminate(owned: OwnedProcess): Promise<void> { return owned.termination ||= this.terminateProcess(owned); }

  // 同一 child 的停止由 terminate 共享；provider abort/Stop/dispose 并发时只发一次 kill 并等待真实 close。
  // 回归：node --test tests/android-build.test.js；provider cancellation 与原 cancel/Windows 断言关闭前不完成。
  private async terminateProcess(owned: OwnedProcess): Promise<void> {
    const child = owned.child;
    if (child.exitCode === null && child.signalCode == null) {
      if (!child.pid) throw new Error('Cannot cancel process without pid');
      if (process.platform === 'win32') {
        await new Promise<void>((resolve, reject) => {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { shell: false, windowsHide: true });
          killer.once('error', reject);
          killer.once('close', code => code === 0 || child.exitCode !== null ? resolve() : reject(new Error('taskkill failed: ' + code)));
        });
      } else { process.kill(-child.pid, 'SIGTERM'); }
    }
    await owned.closed;
  }

  // 功能：使用当前共享 JDK 通过长驻 Tooling API 刷新真实任务和能力。
  // 输入：所属操作、按根隔离的选择记忆和当前正式模型；发现有效 Wrapper 后才读取 JDK。
  // 输出：持久化成功后替换模型和校验选择；各项目读取自身本机 JSON，JDK/SDK 不跨根共用。
  // 验证：node --test tests/android-build.test.js tests/gradle-tooling.test.js，覆盖 JDK、未签名 Release、缓存和取消。
  private async discover(operation: Operation): Promise<void> {
    const files = await vscode.workspace.findFiles('**/{settings.gradle,settings.gradle.kts,gradlew,gradlew.bat}', '**/{node_modules,.git,.gradle,build}/**');
    this.check(operation);
    const roots = [...new Set(files.map(uri => path.dirname(uri.fsPath)))].sort();
    const projects: Project[] = [];
    for (const root of roots) {
      const wrapper = path.join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
      try {
        if (!fs.existsSync(wrapper)) throw new Error('No Gradle Wrapper in ' + root);
        const sdk = sdkRoot(root);
        this.projectToolPaths.set(path.resolve(root), JSON.stringify([currentGradleJavaHome(root), sdk]));
        const model = await this.tooling.query(root, operation.controller.signal, requireGradleJavaRuntime(root), sdk);
        this.check(operation);
        const project = { id: root, label: path.basename(root), root, wrapper, tasks: model.tasks, variants: model.variants, variantTasks: model.variantTasks };
        buildTargets(project);
        projects.push(project);
      } catch (error) {
        this.check(operation);
        throw gradleDiscoveryError(root, wrapper, error);
      }
    }
    this.check(operation);
    // 成功模型验证后进入不可取消的存储提交；停止需等待update完成，绝不写入失败或未完成的查询结果。
    await this.workspaceState?.update(GRADLE_CACHE_KEY, { projects: projects.map(project => ({ root: project.root,
      tasks: project.tasks, variants: project.variants, variantTasks: project.variantTasks })) });
    this.check(operation);
    this.projects = projects;
    this.cachedProjects = undefined;
    for (const project of projects) this.inputTracker.addProject(project.root);
    this.projectId = projects.find(project => project.id === this.selection.project)?.id
      || projects.find(project => project.id === this.projectId)?.id || projects[0]?.id || '';
    this.targetId = this.chooseDefault(projects.find(project => project.id === this.projectId));
  }

  // 功能：仅恢复所属项目的有效目标，否则按既有真实可调试优先策略确定默认项。
  // 输入：缓存或正式 AGP 项目及按绝对根隔离的选择记忆。
  // 输出：有效目标标识或空字符串，不沿用其他项目同名目标、不写默认记录。
  // 验证：node --test tests/android-build.test.js，覆盖跨根隔离、重启恢复、失效变体及反名称能力。
  private chooseDefault(project?: Project): string {
    const targets = buildTargets(project);
    const saved = this.selection.targets.find(item => item.project === project?.root)?.target;
    return targets.find(target => target.id === saved)?.id || targets.find(target => target.debuggable)?.id || targets[0]?.id || '';
  }

  // 功能：在现有独占操作内提交显式项目或变体选择，保存成功前不改变可见选择。
  // 输入：project/target 动作、已验证的正式模型及用户值；工作区必须受信任。
  // 输出：等待独立 workspaceState 写入后提交内存选择；失败保持原选择，Stop 等待写入且不发布 Ready。
  // 验证：node --test tests/android-build.test.js，覆盖项目记忆、写失败、存储互斥、Stop 及宿主错误传播。
  private async saveSelection(operation: Operation, action: string, value: unknown): Promise<void> {
    const project = this.projects.find(project => project.id === (action === 'project' ? value : this.projectId));
    if (!project) throw new Error('Invalid project selection');
    const target = action === 'project' ? this.chooseDefault(project) : value;
    if (typeof target !== 'string' || ((action === 'target' || target !== '') && !buildTargets(project).some(item => item.id === target))) throw new Error('Invalid target selection');
    const selection: BuildSelection = { project: project.root, targets: [
      ...this.selection.targets.filter(item => item.project !== project.root), ...(target ? [{ project: project.root, target }] : []),
    ] };
    this.check(operation);
    await this.workspaceState?.update(BUILD_SELECTION_KEY, selection);
    this.selection = selection;
    this.check(operation);
    this.projectId = project.id;
    this.targetId = target;
  }

  // 由统一调试选择器展示内置Native和外部配置；取消不触发安装或调试。回归：android-build.test.js。
  private async debugConfiguration(project: Project, signal: AbortSignal): Promise<vscode.DebugConfiguration | undefined> {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.root));
    return selectAndroidDebugConfiguration(folder, undefined, signal);
  }

  // 功能：为两个工具栏调试动作提供同一个 Dual Attach 配置；输出内置配置，缺失直接报错。
  // 验证：node --test --test-name-pattern="debug toolbar" tests/android-build.test.js。
  private selectedDebugConfiguration(): vscode.DebugConfiguration {
    const config = getAndroidDebugConfigurations().find(item => item.request === 'attach' && item.mode === 'dual');
    if (!config) throw new Error('Missing Dual Android debug configuration');
    return config;
  }

  // 将面板选择的六个内置项映射为稳定调试配置；默认run项保持普通应用启动链。
  private selectedRunMode(): RunMode {
    if (this.runModeId === 'run') return { id: 'run', label: 'Application', action: 'run' };
    const index = Number(this.runModeId.slice('debug-'.length));
    const config = getAndroidDebugConfigurations()[index];
    if (!config) throw new Error('Invalid run mode selection');
    return { id: this.runModeId, label: config.name, action: 'debug', config };
  }

  /**
   * 功能：以任务关联的原始 AGP name 读取 applicationId、源码根、moduleRoot 和 Native 图；无唯一关联明确拒绝。
   * 输入：当前项目、独立任务目标及可选 APK 包名；输出：精确源码身份，已知 APK 包名必须匹配，未知时优先 AGP 包名。
   * nativeModules 缺失保持未知/旧契约，显式 [] 保持已知无 Native 模块；不构建、不安装、不猜约定目录。
   * 回归：node --test tests/android-build.test.js；source discovery/provider native graph 用例验证精确身份、缺失/空图、ID冲突、IO失败与取消。
   */
  private async discoverDebugProject(operation: Operation, project: Project, target: Target, packageName?: string): Promise<AndroidDebugProject> {
    if (!target.variant) throw new Error('The selected Gradle task has no unique AGP variant for source discovery: ' + target.task);
    const variant = target.variant;
    const model = await discoverVariantSources({ projectRoot: project.root, modulePath: target.module ? ':' + target.module : ':', variant, wrapper: project.wrapper },
      (command, args, cwd) => this.runGradle(operation, command, args, cwd, undefined, args[1]), operation.controller.signal);
    this.check(operation);
    if (packageName !== undefined && model.applicationId !== undefined && model.applicationId !== packageName) throw new Error('Source index applicationId does not match selected APK metadata');
    const androidSourceRoots = model.roots.filter(root => root.kind === 'java' || root.kind === 'kotlin').flatMap(root => {
      try { if (!fs.statSync(root.path).isDirectory()) throw new Error('Android source root is not a directory: ' + root.path); return [root.path]; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    });
    const androidAbiSupported = nativeAbisFor(apkMetadataFor(project, target));
    return { androidProjectRoot: project.root, androidModuleRoot: model.moduleRoot, androidVariant: variant, androidSourceRoots,
      ...(androidAbiSupported ? { androidAbiSupported } : {}),
      ...((model.applicationId ?? packageName) ? { packageName: model.applicationId ?? packageName } : {}),
      ...(model.nativeModules === undefined ? {} : { androidNativeModules: model.nativeModules }) };
  }

  /**
   * 为 Attach 解析当前 Build 选择的源码身份；必须匹配调用方 workspace 与 APK 包名，无选择/错包时明确要求用户选择。
   * 独占 Operation 桥接外部取消，等待 child close 后释放临时脚本；不安装/启动/缓存项目结果。
   * 回归：node --test tests/android-build.test.js；provider selection/failures/cancellation/native graph 验证精确身份、可选图转发、取消无旧图、互斥及释放。
   */
  async resolveCurrentDebugProject(packageName: string, workspaceRoot: string, signal: AbortSignal): Promise<AndroidDebugProject> {
    if (this.disposed) throw new Error('Android build controller is disposed');
    if (!vscode.workspace.isTrusted) throw new Error('Workspace is not trusted');
    signal.throwIfAborted();
    if (this.operation || this.stopping) throw new Error('An Android operation is already running');
    const project = this.projects.find(item => item.id === this.projectId);
    const target = buildTargets(project).find(item => item.id === this.targetId);
    if (!project || !target) throw new Error('Select a Gradle project and Android variant in Build before Attach.');
    const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.root));
    if (!path.isAbsolute(workspaceRoot) || !owner || path.resolve(owner.uri.fsPath) !== path.resolve(workspaceRoot)) throw new Error('Select a Build project and Android variant in the chosen workspace before Attach.');
    if (packageFor(project, target) !== packageName) throw new Error('Select the Build project and Android variant matching package ' + packageName + ' before Attach.');
    const operation: Operation = { controller: new AbortController(), done: Promise.resolve() };
    this.operation = operation;
    let result: AndroidDebugProject | undefined;
    let cancellation: Promise<{ error?: unknown }> | undefined;
    // 取消回调只请求拥有的 child 终止，结果由方法末尾观察，避免异步事件抛错或提前释放资源。
    const abort = (): void => {
      operation.controller.abort(signal.reason);
      if (this.operation === operation && this.child) cancellation = this.terminate(this.child).then(() => ({}), error => ({ error }));
    };
    signal.addEventListener('abort', abort, { once: true });
    operation.done = (async () => { this.check(operation); result = await this.discoverDebugProject(operation, project, target, packageName); this.check(operation); })();
    let failure: unknown;
    try { await operation.done; }
    catch (error) { failure = error; }
    finally {
      signal.removeEventListener('abort', abort);
      const closed = await cancellation;
      if (closed?.error) failure = failure ? new AggregateError([failure, closed.error], String(failure) + '; ' + String(closed.error)) : closed.error;
      if (this.operation === operation) this.operation = undefined;
    }
    try {
      if (failure) {
        if (!operation.controller.signal.aborted && failure instanceof GradleJdkError) this.reportGradleJdkError(failure);
        throw failure;
      }
      return result!;
    } finally { this.flushGradleRefresh(); }
  }

  // 功能：按明确的任务和产物条件选择安装通道，不在安装失败后重试另一通道。
  // 输入：已验证在线设备、项目和可安装目标；只有标准 AGP 安装任务可用单一通用 APK 直接安装。
  // 输出：完成一次 ADB 或原 Gradle 任务安装，保留自定义安装任务语义。
  // 验证：node --test --test-name-pattern="APK reuse|sign2install|operation output" tests/android-build.test.js。
  private async installTarget(operation: Operation, project: Project, target: Target, serial: string): Promise<void> {
    const variantKey = target.module + ':' + target.variant;
    const standard = target.kind === 'application' && target.variant && target.install === (target.module ? ':' + target.module : '') + ':install' + target.variant[0].toUpperCase() + target.variant.slice(1);
    const file = standard && this.inputTracker.isCurrent(project.root, variantKey) ? reusableApk(apkMetadataFor(project, target)) : undefined;
    if (file) {
      this.log('[阶段] 复用所选变体 APK：' + file + '\n');
      await this.run(operation, adbPath(), ['-s', serial, 'install', '-r', file], project.root);
    } else {
      this.log('[阶段] 执行 install（含所需构建）：' + target.install + '\n');
      const install = () => this.runGradle(operation, project.wrapper, [target.install, '--console=plain'], project.root, serial);
      if (standard) await this.inputTracker.runBuild(project.root, variantKey, install);
      else await install();
    }
    this.check(operation);
    this.log('[阶段] install 完成\n');
  }

  // 功能：独占保存显式选择或执行项目清理、构建、安装、Run 和调试；Debug Launch 显式安装，Attach 不隐式构建。
  // 输入：受控操作、动作、设备、显式选择值及 AGP 真实能力；Clean Project 只要求真实项目根，其余执行动作要求真实变体。
  // 输出：在真实异步边界记录阶段；同设备同包的启动和调试等待已登记的旧包级停止，不等待旧调试组。
  // 验证：node --test tests/android-build.test.js，覆盖 Clean Project、operation output、same package restart、六模式、能力及取消释放。
  private async execute(operation: Operation, action: string, serial?: string, value?: unknown): Promise<string> {
    if (action === 'project' || action === 'target') { await this.saveSelection(operation, action, value); return 'Ready'; }
    if (action === 'refresh') { await this.discover(operation); return this.projects.length ? 'Ready' : 'No Gradle project'; }
    const project = this.projects.find(p => p.id === this.projectId);
    if (!project) throw new Error('Select a Gradle project first.');
    if (action === 'cleanProject') {
      this.log('[阶段] 执行 Clean Project：clean\n');
      this.inputTracker.invalidate(project.root);
      await this.runGradle(operation, project.wrapper, ['clean', '--console=plain'], project.root);
      this.check(operation);
      this.log('[阶段] Clean Project 完成\n');
      return 'Clean Project succeeded';
    }
    const target = buildTargets(project).find(t => t.id === this.targetId);
    if (!target) throw new Error('Select an Android variant first.');
    if (action === 'build') {
      if (!target.buildable) throw new Error('The selected Gradle task has no associated assemble task for Build: ' + target.task);
      this.log('[阶段] 执行 assemble：' + target.assemble + '\n');
      await this.inputTracker.runBuild(project.root, target.module + ':' + target.variant, () => this.runGradle(operation, project.wrapper, [target.assemble, '--console=plain'], project.root));
      this.check(operation);
      this.log('[阶段] assemble 完成\n');
      return 'Build succeeded';
    }
    if (!serial || !/^[\w.:-]+$/.test(serial)) throw new Error('Select an online device serial first.');
    const selectedMode = action === 'run' ? this.selectedRunMode() : undefined;
    if ((['debug', 'debugLaunch', 'debugAttach'].includes(action) || selectedMode?.action === 'debug') && !target.debuggable) {
      throw new Error('The selected Android variant is not debuggable according to AGP.');
    }
    if ((action === 'install' || action === 'runApp' || action === 'debugLaunch' || (action === 'run' && selectedMode?.action === 'run')) && !target.installable) {
      throw new Error('The selected Android variant has no Gradle install task.');
    }
    const isDebugLaunch = action === 'debugLaunch';
    const toolbarAttach = isDebugLaunch || action === 'debugAttach';
    const effectiveAction = action === 'runApp' ? 'run' : selectedMode?.action ?? action;
    if (toolbarAttach || effectiveAction === 'debug') this.log('[阶段] 请求调试配置\n');
    const selectedConfig = toolbarAttach ? this.selectedDebugConfiguration() : effectiveAction === 'debug' ? selectedMode?.config ?? await this.debugConfiguration(project, operation.controller.signal) : undefined;
    const config = selectedConfig ? omitAuto(selectedConfig) : undefined;
    this.check(operation);
    if (effectiveAction === 'debug' && !config) return 'Debug cancelled';
    this.log('[阶段] 检查设备：' + serial + '\n');
    const online = await this.run(operation, adbPath(), ['-s', serial, 'get-state'], project.root);
    this.check(operation);
    if (online.trim() !== 'device') throw new Error('Device is not online: ' + serial);
    this.log('[阶段] 设备在线：' + serial + '\n');
    if (action === 'install' || effectiveAction === 'run' || isDebugLaunch) {
      this.state('Installing selected APK');
      await this.installTarget(operation, project, target, serial);
      if (action === 'install') return 'Install succeeded';
      const packageName = packageFor(project, target);
      const app = { serial, packageName, cwd: project.root };
      await this.appStops.get(JSON.stringify([serial, packageName]));
      this.check(operation);
      this.log('[阶段] 启动 package：' + packageName + '\n');
      operation.appStart = new DebugDevice(serial, project.root).startApplication(packageName, config?.launchActivity, undefined, isDebugLaunch,
        operation.controller.signal, () => { operation.app = app; if (isDebugLaunch) this.launched = app; });
      await operation.appStart;
      if (this.operation === operation) this.launched = app;
      this.check(operation);
      if (!isDebugLaunch) return 'Running';
    }

    const builtIn = config!.type === 'android-debug' || (config!.type === 'android-jvm' && config!.android === true);
    const packageName = (isDebugLaunch ? this.launched?.packageName : config!.packageName) ?? (builtIn ? applicationIdFor(project, target) : undefined);
    const debugProjectRoot = builtIn && !config!.androidProjectRoot ? { androidProjectRoot: project.root } : {};
    const debugConfig: vscode.DebugConfiguration = { ...config!, ...debugProjectRoot, ...(packageName ? { packageName } : {}) };
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.root));
    if (packageName) await this.appStops.get(JSON.stringify([serial, packageName]));
    this.check(operation);
    this.state('Starting Android debugger');
    let owned: vscode.DebugSession | undefined;
    const ended = new Set<string>();
    const termination = vscode.debug.onDidTerminateDebugSession(session => {
      ended.add(session.id);
      if (session.id === owned?.id && this.debugSession === owned) {
        this.debugSession = undefined;
        this.debugTermination?.dispose();
        this.debugTermination = undefined;
        if (!this.stopping && this.activeSessionStop) {
          void this.stop().catch(error => console.warn('W: Android toolbar session cleanup failed', error));
        } else {
          if (!this.stopping) this.activeAction = undefined;
          if (!this.disposed) this.state(this.stopping ? 'Stopping; resources are being released' : 'Stopped');
        }
      }
    });
    try {
      this.log(builtIn ? '[阶段] 请求启动调试宿主；等待真实 connection（宿主 start 事件不代表连接完成）\n'
        : '[阶段] 请求启动外部调试宿主；连接状态由外部调试器负责\n');
      let session: vscode.DebugSession;
      try {
        session = await startAndroidDebugging(folder, debugConfig, { serial, ...(packageName ? { packageName } : {}), signal: operation.controller.signal,
          onStartupCleanup: cleanup => { operation.debugCleanup = cleanup; },
          ...(toolbarAttach ? { onSessionStop: (stop: NonNullable<Operation['stopDebugSession']>) => { operation.stopDebugSession = stop; } } : {}) });
      } catch (error) {
        if (action === 'debugAttach' && error instanceof AndroidAttachTargetUnavailable) vscode.window.setStatusBarMessage(error.message, 5000);
        throw error;
      }
      owned = session;
      if (ended.has(session.id)) throw new Error('Android debug session terminated during startup');
      if (operation.controller.signal.aborted) {
        await vscode.debug.stopDebugging(session);
        operation.controller.signal.throwIfAborted();
      }
      this.debugSession = session;
      this.activeSessionStop = operation.stopDebugSession;
      this.debugTermination?.dispose();
      this.debugTermination = termination;
      this.log('[阶段] ' + (builtIn ? 'attached' : '外部调试宿主已启动（连接由外部调试器负责）') + '；session id=' + session.id + '\n');
      return 'Debug started';
    } finally {
      if (this.debugTermination !== termination) termination.dispose();
    }
  }

  // 功能：分派面板动作并为 Clean Project 等实际执行建立独立输出；加载期仅当前动作可重执行，运行期允许工具栏模式切换，Launch 禁止切至 Attach。
  // 输入：面板动作、选择值、设备序列号和刷新是否显式触发；Clean Project 不读取设备，后台刷新不清空输出，相同刷新共享进行中的 Promise。
  // 输出：项目清理与其他操作互斥；重执行与切换均等待旧资源完整释放，清理失败时不启动新任务，Logcat 原有运行约束不变。
  // 验证：node --test tests/android-build.test.js，覆盖 Clean Project、output fresh operation、operation output、debug toolbar 切换矩阵、能力、清理等待、失败、取消及原有操作回归。
  async handle(message: any, serial?: string, explicitRefresh = true): Promise<void> {
    const started = performance.now();
    if (this.disposed) throw new Error('Android build controller is disposed');
    if (!message || message.type !== 'buildPanel' || !['sync', 'refresh', 'project', 'target', 'cleanProject', 'build', 'install', 'run', 'runMode', 'debug', 'stop', 'output', ...TOOLBAR_ACTIONS].includes(message.action)) throw new Error('Invalid build panel action');
    if (message.action === 'sync') {
      if (this.snapshot) { this.post(this.snapshot); return; }
      return this.handle({ type: 'buildPanel', action: 'refresh' }, undefined, false);
    }
    if (message.action === 'output') { this.output.show(true); return; }
    if (message.action === 'stop') {
      if (!this.stopping) this.resetOutput();
      this.repeatAction = undefined;
      if (message.value === 'force') {
        if (this.releaseStopWait) { this.releaseStopWait(); return this.stopping; }
        if (this.cleanupPending) this.resetStopState();
        return;
      }
      return this.stop();
    }
    if (message.action === 'refresh' && !this.stopping && !this.operation?.controller.signal.aborted && this.operation?.action === 'refresh') return this.operation.done;
    if (this.stopping || this.cleanupPending) throw new Error('An Android operation is already running');
    const toolbarAction = TOOLBAR_ACTIONS.find(action => action === message.action);
    const currentAction = this.operation?.action ?? this.activeAction;
    const hasSession = !!(this.launched || this.debugSession);
    const repeat = toolbarAction && currentAction === toolbarAction && (this.operation || hasSession);
    const switching = toolbarAction && !this.operation && hasSession && TOOLBAR_ACTIONS.some(action => action === currentAction);
    if (this.operation && !repeat) throw new Error('An Android operation is already running');
    if (!vscode.workspace.isTrusted) {
      const error = 'Workspace is not trusted';
      this.cachedProjects = undefined; this.projects = []; this.projectId = ''; this.targetId = '';
      this.state('Unavailable', error); throw new Error(error);
    }
    if (repeat || switching) {
      const project = this.projects.find(project => project.id === this.projectId);
      const target = buildTargets(project).find(target => target.id === this.targetId);
      if (!project || !target) throw new Error('Select a Gradle project and Android variant first.');
      if (!serial || !/^[\w.:-]+$/.test(serial)) throw new Error('Select an online device serial first.');
      if (toolbarAction !== 'runApp' && !target.debuggable) throw new Error('The selected Android variant is not debuggable according to AGP.');
      if (toolbarAction !== 'debugAttach' && !target.installable) throw new Error('The selected Android variant has no Gradle install task.');
      if (currentAction === 'debugLaunch' && toolbarAction === 'debugAttach') throw new Error('Stop Debug Launch before attaching.');
      this.repeatAction = { message, serial };
      return this.stop();
    }
    if ((this.launched || this.debugSession) && ['run', 'debug', ...TOOLBAR_ACTIONS].includes(message.action)) throw new Error('Stop the current app before starting another run.');
    if (message.action === 'runMode') {
      if (this.launched || this.debugSession) throw new Error('Stop the current app before changing run mode.');
      const modes = ['run', ...getAndroidDebugConfigurations().map((_, index) => 'debug-' + index)];
      if (!modes.includes(message.value)) throw new Error('Invalid run mode selection');
      this.runModeId = message.value;
      this.state('Ready');
      return;
    }
    const operation: Operation = { controller: new AbortController(), done: Promise.resolve(), action: message.action };
    const visible = ['cleanProject', 'build', 'install', 'run', 'runApp', 'debug', 'debugLaunch', 'debugAttach'].includes(message.action);
    const reportsOutput = visible || (message.action === 'refresh' && explicitRefresh);
    let result = '失败';
    if (reportsOutput) {
      this.resetOutput();
      this.log('\n--- 操作开始 ---\naction=' + message.action + ' project=' + (this.projectId || '未选择')
        + ' target=' + (this.targetId || '未选择') + ' device=' + (['cleanProject', 'build', 'refresh'].includes(message.action) ? '不需要' : serial || '未选择') + '\n');
      if (visible) { this.flushOutput(); this.output.show(true); }
    }
    this.operation = operation;
    const active = activeToolbarAction(message.action);
    if (active) this.activeAction = active;
    this.state(message.action === 'refresh' ? 'Discovering Gradle tasks' : message.action + ': ' + this.targetId);
    operation.done = (async () => {
      try {
        const status = await this.execute(operation, message.action, serial, message.value);
        this.check(operation);
        result = status === 'Debug cancelled' ? '已取消' : '成功';
        if (reportsOutput) this.log('[结果] ' + status + '\n');
        if (this.operation === operation) {
          this.operation = undefined;
          if (!this.debugSession && !this.launched && !this.stopping) this.activeAction = undefined;
          this.state(status);
        }
      } catch (error) {
        const cancelled = operation.controller.signal.aborted || error instanceof Cancelled;
        result = cancelled ? '已取消；资源清理可能仍在进行，以 Stop 结果为准' : '失败';
        if (reportsOutput) this.log('[结果] ' + result + '：' + String(error) + '\n');
        if (this.operation === operation) {
          if (message.action === 'refresh') { this.projects = []; this.cachedProjects = undefined; this.projectId = ''; this.targetId = ''; }
          this.operation = undefined;
          if (!this.stopping && !this.launched && !this.debugSession) this.activeAction = undefined;
          this.state(this.stopping ? 'Stopping; resources are being released' : cancelled ? 'Cancelled' : 'Failed',
            cancelled ? undefined : String(error), !cancelled && error instanceof GradleJdkError);
        }
        if (cancelled && !(error instanceof Cancelled)) throw new Cancelled();
        throw error;
      } finally {
        if (reportsOutput) this.log('[总耗时] action=' + message.action + ' ' + (performance.now() - started).toFixed(1) + ' ms；' + result + '\n');
        this.flushGradleRefresh();
      }
    })();
    return operation.done;
  }

  /** 功能：释放当前面板的操作归属，不把未确认的底层清理标为成功。
   * 输入：停止中或停止失败时的显式强制重置；输出：恢复动作入口并保留项目和变体。
   * 验证：node --test tests/android-build.test.js，覆盖挂起宿主及迟到结束事件。
   */
  private resetStopState(): void {
    this.operation = undefined;
    this.child = undefined;
    this.debugTermination?.dispose();
    this.debugTermination = undefined;
    this.debugSession = undefined;
    this.activeSessionStop = undefined;
    this.launched = undefined;
    this.activeAction = undefined;
    this.repeatAction = undefined;
    this.cleanupPending = false;
    this.log('[WARN] 已重置面板；无法确认旧操作的资源已全部释放。\n');
    this.state('Controls reset; previous cleanup not confirmed');
    this.flushGradleRefresh();
  }

  /** 功能：登记独立于调试组的包级停止；输入本面板启动的应用及尚未结算的启动请求。
   * 输出：同设备同包可等待真实 ADB 停止结束，其他目标和会话清理不受影响。
   * 验证：node --test --test-name-pattern="same package restart" tests/android-build.test.js。
   */
  private stopApplication(app: LaunchedApp, starting?: Promise<void>): Promise<void> {
    const key = JSON.stringify([app.serial, app.packageName]);
    const stopped = Promise.allSettled([starting]).then(async () => {
      const cleanup: Operation = { controller: new AbortController(), done: Promise.resolve() };
      await this.run(cleanup, adbPath(), ['-s', app.serial, 'shell', 'am', 'force-stop', app.packageName], app.cwd, process.env, undefined, undefined, false);
    }).finally(() => { this.appStops.delete(key); });
    this.appStops.set(key, stopped);
    return stopped;
  }

  // 功能：取消前台操作，分别回收包和会话；普通停止等待两侧，强制重置只解除面板等待。
  // 输入：当前资源、可撤销的重执行请求以及停止中显式发出的重置请求。
  // 输出：旧包级停止不能晚于新同包启动；迟到会话清理不得修改新状态。
  // 验证：node --test tests/android-build.test.js，覆盖重执行、真实 close、挂起清理和同包重启。
  private stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const started = performance.now();
    let result = '失败';
    this.log('\n--- Stop 开始；等待所属资源清理 ---\n');
    const operation = this.operation;
    const child = this.child;
    let sessionStop = this.activeSessionStop;
    const session = this.debugSession;
    const app = this.launched ?? operation?.app;
    const termination = this.debugTermination;
    const forcedPromise = new Promise<'reset'>(resolve => { this.releaseStopWait = () => resolve('reset'); });
    this.cleanupPending = false;
    const appStop = app && !(this.activeAction === 'runApp' && this.repeatAction?.message.action === 'debugAttach')
      ? this.stopApplication(app, operation?.appStart) : undefined;
    const sessionCleanup = Promise.resolve().then(async () => {
      if (operation) {
        if (child) await this.terminate(child);
        try { await operation.done; } catch (error) { if (!operation.controller.signal.aborted) throw error; }
        sessionStop ??= operation.stopDebugSession;
        await operation.debugCleanup;
      }
      if (sessionStop) {
        // 面板拥有它启动的应用；Attach 会话只负责分离，应用由下方统一清理。
        await sessionStop(false);
      } else if (session) {
        let exited!: () => void;
        const terminated = new Promise<void>(resolve => { exited = resolve; });
        const listener = vscode.debug.onDidTerminateDebugSession(value => { if (value === session || value.id === session.id) exited(); });
        try {
          await vscode.debug.stopDebugging(session);
          await terminated;
        } finally { listener.dispose(); }
      }
    }).finally(() => termination?.dispose());
    const cleanup = Promise.allSettled([sessionCleanup, appStop]).then(results => {
      const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, '停止 Android 会话和应用失败');
    });
    const stopping = Promise.race([cleanup, forcedPromise]).then(async outcome => {
      this.stopping = undefined;
      this.releaseStopWait = undefined;
      if (outcome === 'reset') {
        const orphan = cleanup.catch(error => { console.warn('W: 强制暂停后的 Android 资源回收失败', error); });
        this.orphanCleanups.add(orphan);
        void orphan.finally(() => this.orphanCleanups.delete(orphan));
        this.resetStopState();
        return;
      }
      this.cleanupPending = false;
      this.launched = undefined;
      this.debugSession = undefined;
      this.debugTermination = undefined;
      this.activeSessionStop = undefined;
      this.activeAction = undefined;
      result = '完成；所属资源已释放';
      this.log('[结果] Stop ' + result + '\n');
      this.log('[总耗时] action=stop ' + (performance.now() - started).toFixed(1) + ' ms；' + result + '\n');
      const repeat = this.repeatAction;
      this.repeatAction = undefined;
      if (!repeat || this.disposed) {
        this.state('Stopped');
        this.flushGradleRefresh();
      } else {
        this.state('Ready');
        await this.handle(repeat.message, repeat.serial);
      }
    }, error => {
      this.stopping = undefined;
      this.releaseStopWait = undefined;
      this.repeatAction = undefined;
      this.cleanupPending = true;
      this.state('Stop failed; resources may still be active', String(error));
      this.log('[结果] Stop 失败；资源可能仍在运行：' + String(error) + '\n');
      this.log('[总耗时] action=stop ' + (performance.now() - started).toFixed(1) + ' ms；' + result + '\n');
      throw error;
    });
    this.stopping = stopping;
    operation?.controller.abort(new Cancelled());
    this.state('Stopping; resources are being released');
    return stopping;
  }

  // 停用等待本控制器拥有的进程关闭再释放输出；npm test dispose 回归断言关闭及资源顺序。
  async dispose(): Promise<void> {
    this.disposed = true;
    try { await this.stop(); }
    finally {
      await Promise.allSettled([...this.orphanCleanups]);
      try { this.inputTracker.dispose(); await this.tooling.dispose(); }
      finally { try { this.flushOutput(); } finally { this.outputClosed = true; this.output.dispose(); } }
    }
  }
}
