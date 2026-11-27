/**
 * 功能：标记 Android Attach 的目标进程不存在或已退出。
 * 输入：目标包名；调用方必须已确认当前请求为 Attach。
 * 输出：携带稳定业务类型和可直接展示的错误消息，不启动调试会话。
 * 验证：tests/android-debugging.test.js、tests/android-build.test.js。
 */
export class AndroidAttachTargetUnavailable extends Error {
  constructor(packageName?: string) {
    super('Android Attach target process is not running' + (packageName ? ': ' + packageName : ''));
    this.name = 'AndroidAttachTargetUnavailable';
  }
}
