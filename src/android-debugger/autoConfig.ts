/**
 * 功能：移除受支持字段的 auto 占位，保留已不支持的 Native SDK 字段供后续校验拒绝。
 * 输入：用户调试配置。
 * 输出：独立选项副本，不改写原配置或非法端口。
 * 验证：node --test tests/android-auto-config.test.js tests/android-debug-auto.test.js。
 */
export function omitAuto<T extends Record<string, any>>(config: T): T {
  const result = { ...config };
  for (const key of ['apkPath', 'packageName', 'launchActivity', 'serial', 'target', 'pid', 'processId', 'projectRoot', 'sourcePaths', 'androidProjectRoot', 'hostName', 'preLaunchTask']) {
    if (result[key] === 'auto') delete result[key];
  }
  const mutable = result as Record<string, any>;
  if (mutable.native && typeof mutable.native === 'object') {
    mutable.native = { ...mutable.native };
    for (const key of ['abi', 'abiSupported', 'ndkRoot']) if (mutable.native[key] === 'auto') delete mutable.native[key];
  }
  if (mutable.java && typeof mutable.java === 'object') {
    mutable.java = { ...mutable.java };
    for (const key of ['sourcePaths', 'projectRoot', 'hostName', 'preLaunchTask', 'postLaunchTask', 'postDebugTask', 'serverReadyAction']) if (mutable.java[key] === 'auto') delete mutable.java[key];
  }
  return result;
}
