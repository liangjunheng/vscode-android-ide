import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GRADLE_JAVA_HOME_CONFIG, GradleJdkError } from '../../android-compiler/gradleJavaHome';

const executeJava = promisify(execFile);
const verified = new Set<string>();

/**
 * 功能：解析 Java 版本输出，包括历史的 1.x 版本形式。
 * 输入：java -version 输出。
 * 输出：Java 主版本；没有版本信息时返回 0。
 * 验证：node --test tests/jvm-debugger.test.js。
 */
export function parseJavaVersion(output: string): number {
  const match = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return 0;
  const major = Number(match[1]);
  return major === 1 && match[2] ? Number(match[2]) : major;
}

/**
 * 功能：只检查共享设置选中的 Java 是否满足 JVM 调试器的 JDI 要求。
 * 输入：共享 JDK 中已解析的绝对 Java 路径。
 * 输出：JDK 17+ 且包含 jdk.jdi 时记录已验证路径；失败报告实际 Java，不尝试其它安装。
 * 验证：node --test tests/jvm-debugger.test.js；真实进程入口见 tests/android-real-engines.test.js。
 */
export async function verifyDebuggerJava(java: string): Promise<void> {
  if (verified.has(java)) return;
  const options = { timeout: 15000, windowsHide: true };
  try {
    const version = await executeJava(java, ['-version'], options);
    if (parseJavaVersion(version.stdout + version.stderr) < 17) {
      throw new GradleJdkError(`The Kotlin debug adapter requires JDK 17 or newer. Check ${GRADLE_JAVA_HOME_CONFIG}: ${java}`);
    }
    const modules = await executeJava(java, ['--list-modules'], options);
    if (!/^jdk\.jdi@/m.test(modules.stdout)) {
      throw new GradleJdkError(`The Kotlin debug adapter requires jdk.jdi. Check ${GRADLE_JAVA_HOME_CONFIG}: ${java}`);
    }
    verified.add(java);
  } catch (error) {
    if (error instanceof GradleJdkError) throw error;
    throw new GradleJdkError(`Cannot use ${java} for the Kotlin debug adapter: ${String(error)}`, { cause: error });
  }
}
