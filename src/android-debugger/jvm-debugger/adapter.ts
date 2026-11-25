/**
 * 功能：注册直接运行 JAR 的 JVM descriptor 与可选只读协议追踪。
 * 输入：共享 JDK、内置适配器和所属运行的诊断/失败回调。
 * 输出：启动准备、协议和退出诊断统一归属 Android Attach；不创建第二输出通道，不清空或抢占面板。
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import { GradleJdkError, requireGradleJavaRuntime } from '../../android-compiler/gradleJavaHome';
import { verifyDebuggerJava } from './java';

export const JVM_DEBUG_TYPE = 'android-jvm';

/**
 * 功能：注册真实 JAR 引擎和诊断，并将 JDK 失败交给 Device Tools。
 * 输入：扩展上下文、共享 JDK 错误处理、所属会话诊断和启动失败清理入口。
 * 输出：真实 JAR factory 与只读追踪；descriptor 失败直接通知所属运行释放资源。
 * 验证：node --test tests/jvm-debugger.test.js tests/android-real-engines.test.js。
 */
export function registerJvmDebugger(context: vscode.ExtensionContext, reportJdkError: (error: GradleJdkError) => void, diagnostic: (session: vscode.DebugSession, message: string) => void, startupFailed: (session: vscode.DebugSession, error: unknown) => void): void {
  context.subscriptions.push(vscode.debug.registerDebugAdapterTrackerFactory(JVM_DEBUG_TYPE, {
    /** 功能：将显式开启的 JVM 协议追踪追加到所属运行输出；输入会话；输出只读追踪器，不创建通道、不切换面板。 */
    createDebugAdapterTracker(session) {
      if (!vscode.workspace.getConfiguration('android-ide.jvmDebugger', session.workspaceFolder?.uri).get<boolean>('traceProtocol', false)) return undefined;
      /** 功能：转发协议诊断；输入方向及原报文；输出所属运行日志，输出异常仅记录 W。 */
      const trace = (direction: string, message: unknown): void => {
        try { diagnostic(session, direction + ' ' + JSON.stringify(message)); }
        catch (error) { console.warn('W: JVM 协议诊断输出失败', error); }
      };
      return {
        onWillReceiveMessage: message => trace('-->', message),
        onDidSendMessage: message => trace('<--', message),
      };
    },
  }));
  context.subscriptions.push(vscode.debug.registerDebugAdapterDescriptorFactory(JVM_DEBUG_TYPE, {
    /**
     * 功能：在共享 JDK 上准备 JVM 调试引擎。
     * 输入：已准备的会话、原有调试选项及 Android 项目本机 JSON 的 JDK 配置。
     * 输出：直接启动内置 JAR 的 executable；所选 JDK 不支持 JDI 时保留诊断，不改用其他 JDK。
     * 验证：node --test tests/jvm-debugger.test.js tests/android-dap-transport.test.js tests/android-engine-transport.test.js。
     */
    async createDebugAdapterDescriptor(session) {
      /** 功能：隔离当前 JVM 会话的诊断输出异常；输入阶段文本；输出诊断或 W 警告，不改变 descriptor。 */
      const report = (message: string): void => {
        try { diagnostic(session, message); } catch (error) { console.warn('W: JVM 调试诊断输出失败', error); }
      };
      try {
        report('验证共享 JDK 和内置 JVM 适配器');
        const settings = vscode.workspace.getConfiguration('android-ide.jvmDebugger', session.workspaceFolder?.uri);
        const jvmArgs: unknown = session.configuration.adapterJvmArgs !== undefined ? session.configuration.adapterJvmArgs : settings.get<unknown>('adapterJvmArgs', ['-Xmx512m']);
        const logLevel: unknown = session.configuration.logLevel !== undefined ? session.configuration.logLevel : settings.get<unknown>('logLevel', 'INFO');
        if (!Array.isArray(jvmArgs) || jvmArgs.some(arg => typeof arg !== 'string')) throw new TypeError('adapterJvmArgs 必须是字符串数组');
        if (typeof logLevel !== 'string' || !['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'].includes(logLevel)) throw new TypeError('logLevel 必须是 ERROR、WARN、INFO、DEBUG 或 TRACE');
        const jar = vscode.Uri.joinPath(context.extensionUri, 'resources', 'jvm-debugger', 'kotlin-debug-adapter.jar').fsPath;
        if (!fs.existsSync(jar)) throw new Error('JVM 调试引擎 JAR 不存在：' + jar);
        const { java } = requireGradleJavaRuntime(session.configuration.androidProjectRoot ?? session.workspaceFolder?.uri.fsPath);
        report('所选 Java：' + java);
        await verifyDebuggerJava(java);
        fs.mkdirSync(context.logUri.fsPath, { recursive: true });
        const logFile = vscode.Uri.joinPath(context.logUri, `jvm-${session.id}.log`).fsPath;
        report(`启动 JVM 适配器：${jar}；引擎日志：${logFile}`);
        return new vscode.DebugAdapterExecutable(java, [...jvmArgs, '-jar', jar, '--log-file', logFile, '--log-level', logLevel]);
      } catch (error) {
        report('========== JVM 启动准备失败 ========== ' + String(error));
        if (error instanceof GradleJdkError) reportJdkError(error);
        startupFailed(session, error);
        throw error;
      }
    },
  }));
}
