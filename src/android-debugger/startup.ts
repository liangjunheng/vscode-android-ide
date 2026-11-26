import type * as vscode from 'vscode';

type DebugStop = (destroy: boolean) => Promise<void>;
type Startup = { config: vscode.DebugConfiguration; signal: AbortSignal; connected: Promise<void>; resolve(): void; reject(error: unknown): void; onSessionStop?: (stop: DebugStop) => void };
const pending = new Set<Startup>();

/** 功能：把启动取消传给宿主选择控件；输入取消信号；输出可释放的宿主取消令牌。 */
export function debugCancellationToken(signal: AbortSignal): vscode.CancellationToken {
  return {
    get isCancellationRequested() { return signal.aborted; },
    onCancellationRequested(listener, thisArgs, disposables) {
      const abort = () => listener.call(thisArgs, undefined);
      signal.addEventListener('abort', abort, { once: true });
      const disposable = { dispose: () => signal.removeEventListener('abort', abort) };
      disposables?.push(disposable);
      return disposable;
    },
  };
}

/** 功能：登记一次配置启动调用；输入配置、取消信号和可选的会话停止出口；输出注销函数，拒绝重复的在途启动；验证：tests/android-build.test.js。 */
export function registerDebugStartup(config: vscode.DebugConfiguration, signal: AbortSignal, onSessionStop?: Startup['onSessionStop']): () => void {
  if (debugStartupSignal(config)) throw new Error('Android debugger is already starting');
  let resolve!: () => void, reject!: (error: unknown) => void;
  const connected = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  void connected.catch(() => undefined);
  const value = { config, signal, connected, resolve, reject, onSessionStop };
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  pending.add(value);
  return () => { signal.removeEventListener('abort', abort); pending.delete(value); };
}

/** 功能：向登记的调用方交付调试生命周期；输入真实连接及调试组停止函数；输出可等待的附加和完整清理入口；验证：tests/android-debugging.test.js。 */
export function reportDebugConnection(config: vscode.DebugConfiguration, connected: Promise<void>, stop: DebugStop): void {
  const operation = [...pending].find(value => value.config.name === config.name && value.config.serial === config.serial);
  if (operation) {
    operation.onSessionStop?.(stop);
    void connected.then(operation.resolve, operation.reject);
  }
}

/** 功能：等待已登记的真实连接；输入配置；输出附加及配置结果，外部调试器由宿主结果负责。 */
export async function waitDebugConnection(config: vscode.DebugConfiguration): Promise<void> {
  if (config.type === 'android-debug' || (config.type === 'android-jvm' && config.android)) {
    const operation = [...pending].find(value => value.config.name === config.name && value.config.serial === config.serial);
    if (!operation) throw new Error('Android startup is not registered');
    await operation.connected;
  }
}

/** 功能：读取配置调用方取消；输入宿主配置；输出对应启动信号，不修改用户字段。 */
export function debugStartupSignal(config: vscode.DebugConfiguration): AbortSignal | undefined {
  return [...pending].find(value => value.config.name === config.name && value.config.serial === config.serial)?.signal;
}
