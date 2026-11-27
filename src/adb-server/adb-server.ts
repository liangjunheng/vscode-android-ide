import { adbPath } from '../sdk';

const DEFAULT_PORT = 5037;
let ensured: Promise<number> | undefined;
let lldbPort: { previous: string | undefined; applied: string } | undefined;

/** 解析扩展与外部工具共同使用的 ADB TCP 端点；未配置时返回默认端口。 */
function endpointPort(): number {
  const value = process.env.ADB_SERVER_SOCKET || 'tcp:127.0.0.1:' + DEFAULT_PORT;
  const match = /^tcp:(?:\[[^\]]+\]|[^:]+):(\d+)$/.exec(value);
  if (!match) throw new Error('不支持的 ADB server 端点：' + value);
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('非法 ADB server 端口：' + value);
  return port;
}

/**
 * 功能：统一扩展内所有 ADB 客户端使用系统共享的 ADB server。
 * 输入：可选项目根，仅用于确认可用 ADB 路径；输出：共享 server 端口。
 * 结果：不启动第二个 server、不抢占 USB 设备，多个客户端共同使用已有端点。
 * 验证：设备发现、调试 Attach/Launch 和 ADB 生命周期回归测试。
 */
export function ensureAdbServer(projectRoot?: string): Promise<number> {
  return ensured ??= Promise.resolve().then(() => {
    adbPath(projectRoot);
    const port = endpointPort();
    const applied = String(port);
    lldbPort ??= { previous: process.env.ANDROID_ADB_SERVER_PORT, applied };
    lldbPort.applied = applied;
    process.env.ANDROID_ADB_SERVER_PORT = applied;
    return port;
  }).finally(() => { ensured = undefined; });
}

/** 功能：返回扩展统一使用的 ADB server 端口；输入无；输出共享端口。验证：Native ADB 配置回归。 */
export function adbServerPort(): number { return endpointPort(); }

/**
 * 功能：释放 CodeLLDB 与共享 ADB 的端口绑定。
 * 输入：扩展停用；输出：仅恢复本扩展设置的端口，不停止共享服务。
 * 验证：共享 ADB 端口生命周期回归测试。
 */
export async function stopAdbServer(): Promise<void> {
  await ensured;
  const binding = lldbPort;
  lldbPort = undefined;
  if (!binding || process.env.ANDROID_ADB_SERVER_PORT !== binding.applied) return;
  if (binding.previous === undefined) delete process.env.ANDROID_ADB_SERVER_PORT;
  else process.env.ANDROID_ADB_SERVER_PORT = binding.previous;
}
