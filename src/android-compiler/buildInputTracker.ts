import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import ignore, { type Ignore } from 'ignore';

interface ProjectInputs {
  watcher: vscode.FileSystemWatcher;
  rules: Map<string, Ignore>;
  artifacts: Map<string, unknown>;
  building?: { dirty: boolean };
}

/**
 * 功能：维护会话内的 Variant 产物和项目输入监听。
 * 输入：正式 Gradle 项目根和磁盘事件。
 * 输出：有效产物记录；共享输入变化时清除该项目的记录。首次注册项目时状态未知。
 * 验证：node --test tests/android-compiler-cache.test.js。
 */
export class BuildInputTracker<T> implements vscode.Disposable {
  private readonly projects = new Map<string, ProjectInputs>();

  /** 功能：注册单个项目监听。输入：正式项目根。输出：建立监听。验证：android-compiler-cache.test.js。 */
  addProject(root: string): void { this.setProjects([...this.projects.keys(), root]); }

  /** 功能：同步项目监听生命周期。输入：正式项目根集合。输出：新增监听并释放已移除项目。验证：android-compiler-cache.test.js。 */
  setProjects(roots: string[]): void {
    const wanted = new Set(roots);
    for (const [root, project] of this.projects) {
      if (wanted.has(root)) continue;
      project.watcher.dispose();
      this.projects.delete(root);
    }
    for (const root of wanted) {
      if (this.projects.has(root)) continue;
      // 监听常规输入路径和规则文件，产物路径无需注册监听。
      const pattern = '**/{src/**,*.gradle,*.gradle.kts,gradle.properties,local.properties,gradle/**,buildSrc/**,build-logic/**,libs/**,gradlew,gradlew.bat,.gitignore}';
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, pattern));
      const project: ProjectInputs = { watcher, rules: new Map(), artifacts: new Map() };
      this.projects.set(root, project);
      const changed = (uri: vscode.Uri) => {
        if (this.projects.get(root) === project) this.changed(root, project, uri.fsPath);
      };
      watcher.onDidCreate(changed);
      watcher.onDidChange(changed);
      watcher.onDidDelete(changed);
    }
  }

  /** 功能：读取各级目录规则。输入：项目及规则所属目录。输出：缓存的规则匹配器。验证：android-compiler-cache.test.js。 */
  private rulesFor(project: ProjectInputs, dir: string): Ignore {
    const cached = project.rules.get(dir);
    if (cached) return cached;
    const rules = ignore({ ignorecase: process.platform === 'win32' });
    try {
      rules.add(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    project.rules.set(dir, rules);
    return rules;
  }

  /** 功能：按目录层级匹配规则。输入：项目根及相对路径片段。输出：路径是否被排除。验证：android-compiler-cache.test.js。 */
  private ignored(root: string, project: ProjectInputs, parts: string[]): boolean {
    const rules: Ignore[] = [];
    for (let depth = 0; depth < parts.length; depth++) {
      rules.push(this.rulesFor(project, path.join(root, ...parts.slice(0, depth))));
      let ignored = false;
      for (let level = 0; level < rules.length; level++) {
        const candidate = parts.slice(level, depth + 1).join('/') + (depth + 1 < parts.length ? '/' : '');
        const result = rules[level].test(candidate);
        if (result.ignored || result.unignored) ignored = result.ignored;
      }
      if (ignored) return true;
    }
    return false;
  }

  /** 功能：处理磁盘变化。输入：所属项目与事件绝对路径。输出：撤销已失效产物并标记执行中的构建。验证：android-compiler-cache.test.js。 */
  private changed(root: string, project: ProjectInputs, file: string): void {
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative)) return;
    const parts = relative.split(path.sep);
    if (parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git')) return;
    if (parts.at(-1) === '.gitignore') {
      project.rules.delete(path.dirname(file));
    } else {
      try {
        if (this.ignored(root, project, parts)) return;
      } catch (error) {
        console.warn('W: 无法读取项目忽略规则，当前构建产物已失效', error);
      }
    }
    this.invalidate(root);
  }

  /** 功能：撤销项目产物。输入：项目根。输出：清除所有 Variant 记录并标记构建期间发生变化。验证：android-compiler-cache.test.js。 */
  invalidate(root: string): void {
    const project = this.projects.get(root);
    if (!project) return;
    project.artifacts.clear();
    if (project.building) project.building.dirty = true;
  }

  /** 功能：获取当前 Variant 产物。输入：项目根和模块/Variant 身份。输出：有效记录或 undefined。验证：android-compiler-cache.test.js。 */
  get(root: string, variant: string): T | undefined {
    return this.projects.get(root)?.artifacts.get(variant) as T | undefined;
  }

  /** 功能：判断目标 Variant 是否存在当前会话内的成功构建记录。输入：项目根和 Variant 身份。输出：可否复用产物。验证：android-compiler-cache.test.js。 */
  isCurrent(root: string, variant: string): boolean {
    return this.projects.get(root)?.artifacts.has(variant) ?? false;
  }

  /** 功能：记录目标 Variant 已完成可信构建。输入：项目根和 Variant 身份。输出：允许后续读取 APK 复用。验证：android-compiler-cache.test.js。 */
  markBuilt(root: string, variant: string): void {
    const project = this.projects.get(root);
    if (project && !project.building?.dirty) project.artifacts.set(variant, true);
  }

  /** 功能：在构建生命周期中执行实际 Gradle 操作。输入：项目、Variant 和构建回调。输出：成功且无输入变化时登记产物。验证：android-compiler-cache.test.js。 */
  async runBuild(root: string, variant: string, run: () => Promise<unknown>): Promise<void> {
    const project = this.projects.get(root);
    if (!project) { await run(); return; }
    project.artifacts.delete(variant);
    const building = { dirty: false };
    project.building = building;
    try { await run(); if (!building.dirty) project.artifacts.set(variant, true); }
    finally { project.building = undefined; }
  }

  /** 功能：在独占构建期间跟踪输入变更。输入：项目、Variant 和实际 Gradle 操作。输出：只登记成功且期间无变更的产物。验证：android-compiler-cache.test.js。 */
  async build(root: string, variant: string, run: () => Promise<T | undefined>): Promise<void> {
    const project = this.projects.get(root);
    if (!project) { await run(); return; }
    project.artifacts.delete(variant);
    const building = { dirty: false };
    project.building = building;
    try {
      const artifact = await run();
      if (!building.dirty && artifact !== undefined) project.artifacts.set(variant, artifact);
    } finally {
      project.building = undefined;
    }
  }

  /** 功能：释放项目监听和产物。输出：清空会话状态。验证：android-compiler-cache.test.js。 */
  dispose(): void { this.setProjects([]); }
}
