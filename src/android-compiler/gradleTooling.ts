import * as fs from 'node:fs';
import * as path from 'node:path';
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as readline from 'node:readline';
import type { Disposable } from 'vscode';
import type { GradleJavaRuntime } from './gradleJavaHome';

export interface AndroidVariant { modulePath: string; name: string; debuggable: boolean; kind: 'application' | 'library'; buildable: boolean; installable: boolean; }
export interface VariantTask { path: string; modulePath: string; variant: string; action: 'build' | 'install'; debuggable: boolean; }
export interface GradleProjectModel { tasks: string[]; variants: AndroidVariant[]; variantTasks: VariantTask[]; }

/// 功能：为服务响应和持久化缓存提供同一严格变体校验，不推断或转换能力。
/// 输入：未知 JSON 值；模块为根路径或合法冒号分段路径，名称为 Android 变体标识符。
/// 输出：含严格 kind/buildable/debuggable/installable 字段的变体数组；非法结构、能力、路径和重复身份均抛错。
/// 验证：tests/gradle-tooling.test.js 的共享校验、库变体及非法协议用例。
export function validateAndroidVariants(input: unknown): AndroidVariant[] {
  if (!Array.isArray(input)) throw new Error('Invalid Android variants array');
  const seen = new Set<string>();
  return Array.from(input, value => {
    const fields = ['modulePath', 'name', 'debuggable', 'kind', 'buildable', 'installable'];
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(field => !fields.includes(field))
      || !fields.every(field => Object.hasOwn(value, field))) throw new Error('Invalid Android variant');
    const { modulePath, name, debuggable, kind, buildable, installable } = value;
    if (typeof modulePath !== 'string' || !modulePath.startsWith(':')
      || /[/\\<>"?*|\x00-\x1f\x7f]/.test(modulePath)
      || (modulePath !== ':' && modulePath.slice(1).split(':').some(segment => !segment.trim() || segment === '.' || segment === '..'))
      || typeof name !== 'string' || !/^[A-Za-z_]/.test(name) || /[^A-Za-z0-9_]/.test(name)
      || (kind !== 'application' && kind !== 'library')
      || typeof debuggable !== 'boolean' || typeof buildable !== 'boolean' || typeof installable !== 'boolean'
      || (kind === 'library' && installable)) throw new Error('Invalid Android variant fields');
    const key = modulePath + ':' + name;
    if (seen.has(key)) throw new Error('Invalid duplicate Android variant: ' + key);
    seen.add(key);
    return { modulePath, name, debuggable, kind, buildable, installable };
  });
}

/// 功能：为服务与缓存严格校验完整任务身份及 AGP 能力，不从任务名称推断 debuggable。
/// 输入：未知任务数组和已校验的同次 AGP 变体；空 variant 表示没有唯一关联。
/// 输出：完整任务数组；缺字段、非法路径/枚举/布尔、重复路径、模块错配及不实能力均抛错。
/// 验证：tests/gradle-tooling.test.js 的任务共享校验、签名安装、库任务和坏协议用例。
export function validateVariantTasks(input: unknown, variants: AndroidVariant[]): VariantTask[] {
  if (!Array.isArray(input)) throw new Error('Invalid Android variant tasks array');
  const seen = new Set<string>();
  return Array.from(input, value => {
    const fields = ['path', 'modulePath', 'variant', 'action', 'debuggable'];
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(field => !fields.includes(field))
      || !fields.every(field => Object.hasOwn(value, field))) throw new Error('Invalid Android variant task');
    const { path: taskPath, modulePath, variant, action, debuggable } = value;
    if (typeof modulePath !== 'string' || !modulePath.startsWith(':')
      || /[/\\<>"?*|\x00-\x1f\x7f]/.test(modulePath)
      || (modulePath !== ':' && modulePath.slice(1).split(':').some(segment => !segment.trim() || segment === '.' || segment === '..'))
      || typeof taskPath !== 'string' || /[/\\<>"?*|\x00-\x1f\x7f]/.test(taskPath)
      || typeof variant !== 'string' || (variant !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variant))
      || (action !== 'build' && action !== 'install') || typeof debuggable !== 'boolean') throw new Error('Invalid Android variant task fields');
    const prefix = modulePath === ':' ? ':' : modulePath + ':';
    const name = taskPath.slice(prefix.length);
    if (!taskPath.startsWith(prefix) || !name.trim() || name.includes(':')
      || name.includes('AndroidTest')
      || !(action === 'build' ? /^(assemble|bundle).+$/ : /^(install.+|sign2install.*)$/).test(name)) throw new Error('Invalid Android variant task path or action');
    const moduleVariants = variants.filter(row => row.modulePath === modulePath);
    if (!name.startsWith('sign2install')) {
      const matched = moduleVariants.filter(row => {
        const suffix = row.name.charAt(0).toUpperCase() + row.name.slice(1);
        return name === 'assemble' + suffix || name === 'bundle' + suffix || (row.kind === 'application' && name === 'install' + suffix);
      });
      if (!matched.length || variant !== (matched.length === 1 ? matched[0].name : '')) throw new Error('Invalid Android variant task association');
    }
    const associated = moduleVariants.filter(row => row.name === variant);
    if (!moduleVariants.length || (variant !== '' && associated.length !== 1)
      || debuggable !== (associated.length === 1 && associated[0].kind === 'application' && associated[0].debuggable)
      || (action === 'install' && (associated.length ? associated[0].kind !== 'application' : !moduleVariants.some(row => row.kind === 'application')))) throw new Error('Invalid Android variant task capability');
    if (seen.has(taskPath)) throw new Error('Invalid duplicate Android variant task: ' + taskPath);
    seen.add(taskPath);
    return { path: taskPath, modulePath, variant, action, debuggable };
  });
}

/// 功能：严格解码协议字段，拒绝 Node.js 宽松 Base64 解码可接受的非法字符或非规范编码。
/// 输入：服务输出的无填充 Base64URL 字段。
/// 输出：UTF-8 文本；非规范编码立即抛错。
/// 验证：tests/gradle-tooling.test.js 的坏编码、错误根、非法 JSON 和缺字段响应。
function decodeField(field: string): string {
  const bytes = Buffer.from(field, 'base64url');
  const text = bytes.toString('utf8');
  if (bytes.toString('base64url') !== field || !Buffer.from(text, 'utf8').equals(bytes)) throw new Error('Invalid Gradle Tooling API encoding');
  return text;
}

interface Pending { resolve: (line: string) => void; reject: (error: Error) => void; }
interface Session {
  java: string;
  sdk?: string;
  child: ChildProcessWithoutNullStreams;
  reader: readline.Interface;
  closed: Promise<void>;
  pending?: Pending;
  stderr: string;
}

// 独占查询复用长驻 Tooling API 服务，返回同次请求的任务和应用/库变体能力；不缓存、不按名称推断。
export class GradleToolingClient implements Disposable {
  private session?: Session;
  private disposed = false;
  private switching = false;

  constructor(private readonly extensionPath: string) {}

  /// 功能：以共享 JDK 查询真实任务、应用/库变体与独立完整变体任务；更换 JDK 时先关闭旧服务。
  /// 输入：现有项目根、操作信号、项目 JDK 与 SDK；任一路径变化先关闭旧服务，以规范根核对四字段响应。
  /// 输出：严格校验的 GradleProjectModel；拒绝旧数组协议，取消等待所属请求或旧服务完成，不启动额外进程。
  /// 验证：node --test tests/gradle-tooling.test.js，覆盖复用、JDK 切换、取消、异常及实际工程。
  async query(root: string, signal: AbortSignal, { java }: GradleJavaRuntime, sdk?: string): Promise<GradleProjectModel> {
    if (this.disposed) throw new Error('Gradle Tooling API client is disposed');
    signal.throwIfAborted();
    const previous = this.session;
    if (previous?.pending || this.switching) throw new Error('A Gradle Tooling API query is already running');
    const canonicalRoot = fs.realpathSync.native(root);
    if (previous && (previous.java !== java || previous.sdk !== sdk)) {
      this.switching = true;
      try { await this.closeSession(previous); } finally { this.switching = false; }
      if (this.disposed) throw new Error('Gradle Tooling API client is disposed');
      signal.throwIfAborted();
    }
    const session = this.session ?? this.start(java, sdk);
    return new Promise<GradleProjectModel>((resolve, reject) => {
      const abort = () => { session.child.stdin.write('C\n'); };
      const finish = () => { signal.removeEventListener('abort', abort); session.pending = undefined; };
      session.pending = {
        resolve: line => {
          finish();
          try {
            signal.throwIfAborted();
            const parts = line.split('\t');
            if (parts[0] === 'E' && parts.length === 2) throw new Error(decodeField(parts[1]));
            if (parts[0] !== 'S' || parts.length !== 4 || decodeField(parts[1]) !== canonicalRoot) throw new Error('Invalid Gradle Tooling API response');
            const tasks = decodeField(parts[2]).split('\n').filter(Boolean);
            if (tasks.some(task => !/^:(?:[^:\r\n]+:)*[^:\r\n]+$/.test(task))) throw new Error('Invalid Gradle task path');
            const metadata: unknown = JSON.parse(decodeField(parts[3]));
            if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)
              || Object.keys(metadata).length !== 2 || !Object.hasOwn(metadata, 'variants')
              || !Object.hasOwn(metadata, 'variantTasks')) throw new Error('Invalid Gradle variant metadata');
            const { variants: rawVariants, variantTasks: rawVariantTasks } = metadata as { variants: unknown; variantTasks: unknown };
            const variants = validateAndroidVariants(rawVariants);
            const variantTasks = validateVariantTasks(rawVariantTasks, variants);
            const taskPaths = new Set(tasks);
            if (variantTasks.some(task => !taskPaths.has(task.path))) throw new Error('Invalid Android variant task missing from Gradle tasks');
            resolve({ tasks, variants, variantTasks });
          } catch (error) { reject(error); }
        },
        reject: error => { finish(); reject(error); },
      };
      signal.addEventListener('abort', abort, { once: true });
      session.child.stdin.write('Q\t' + Buffer.from(canonicalRoot, 'utf8').toString('base64url') + '\n');
    });
  }

  /// 功能：停止客户端接收请求并等待所属服务退出，不停止其他工具的 Gradle daemon。
  /// 输出：所拥有服务的真实退出结果。
  /// 验证：node --test tests/gradle-tooling.test.js。
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.session) await this.closeSession(this.session);
  }

  /// 功能：用 EOF 通知有明确归属的服务释放连接，避免重复关闭。
  /// 输入：当前或正被替换的会话。
  /// 输出：只有进程 close 后才完成。
  /// 验证：node --test tests/gradle-tooling.test.js 的关闭和 JDK 切换用例。
  private closeSession(session: Session): Promise<void> {
    if (!session.child.stdin.writableEnded) session.child.stdin.end();
    return session.closed;
  }

  /// 功能：用项目指定 Java 与 SDK 环境启动内置服务并绑定会话所有权。
  /// 输入：项目本机配置解析的绝对 Java 路径与已配置或自动发现的 SDK。
  /// 输出：记录运行路径和实际退出的会话；SDK 仅影响本子进程，不更改宿主环境。
  /// 验证：tests/gradle-tooling.test.js 的精确路径、项目切换、环境隔离与异常用例。
  private start(java: string, sdk?: string): Session {
    const jar = path.join(this.extensionPath, 'resources', 'gradle-tooling-server.jar');
    if (!fs.statSync(jar).isFile()) throw new Error('Gradle Tooling API server is not a file: ' + jar);
    const child = spawn(java, ['-jar', jar], { stdio: 'pipe', windowsHide: true,
      ...(sdk ? { env: { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } } : {}) });
    const reader = readline.createInterface({ input: child.stdout });
    const session: Session = { java, sdk, child, reader, closed: Promise.resolve(), stderr: '' };
    session.closed = new Promise<void>(resolve => child.once('close', code => {
      session.pending?.reject(new Error('Gradle Tooling API server exited (' + code + '): ' + session.stderr));
      reader.close();
      if (this.session === session) this.session = undefined;
      resolve();
    }));
    reader.on('line', line => session.pending?.resolve(line));
    child.stderr.on('data', chunk => { session.stderr = (session.stderr + chunk.toString()).slice(-8192); });
    child.stdin.on('error', error => { session.pending?.reject(error); });
    child.once('error', error => { session.pending?.reject(error); });
    this.session = session;
    return session;
  }
}
