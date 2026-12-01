import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 功能：定位 Android Studio 自带的 Java，不读取项目 Gradle JDK 或系统 Java。
 * 输入：宿主平台及环境；可用 ANDROID_STUDIO_JBR 指定实际 JBR，或 ANDROID_STUDIO_HOME 指定自定义安装目录。
 * 输出：实际 Java 可执行路径；路径无效时给出修正指引，兼容性由 JVM 实际加载结果决定。
 * 验证：node --test tests/profiler-session.test.js。
 */
export function resolveStudioJava(platform = process.platform, env = process.env): string {
  let jbr = env.ANDROID_STUDIO_JBR?.trim();
  if (!jbr) {
    const install = env.ANDROID_STUDIO_HOME?.trim();
    if (install) jbr = path.join(install, 'jbr');
    else if (platform === 'win32' && env.LOCALAPPDATA) jbr = path.join(env.LOCALAPPDATA, 'Programs', 'Android Studio', 'jbr');
    else throw new Error('Android Studio 自带的 Java 未找到；请设置 ANDROID_STUDIO_HOME 为 Android Studio 安装目录。');
  }
  if (platform === 'darwin' && !env.ANDROID_STUDIO_JBR?.trim()) jbr = path.join(jbr, 'Contents', 'Home');
  const java = path.join(jbr, 'bin', platform === 'win32' ? 'java.exe' : 'java');
  if (!path.isAbsolute(jbr) || !fs.statSync(java, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Android Studio 自带的 Java 未找到：${java}。请设置 ANDROID_STUDIO_HOME 或 ANDROID_STUDIO_JBR 指向实际安装位置。`);
  }
  return java;
}
