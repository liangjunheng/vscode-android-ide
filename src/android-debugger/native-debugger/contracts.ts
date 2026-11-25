import type * as vscode from 'vscode';

/** Native 连接明确拥有 server 与自有转发；配置可交给 CodeLLDB，取消信号不序列化。 */
export interface NativeConnection {
  config: vscode.DebugConfiguration;
  /** 功能：幂等释放自有 server 和转发；输入无；输出聚合清理结果，不终止应用。 */
  close(): Promise<void>;
}
