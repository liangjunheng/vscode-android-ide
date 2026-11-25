/** JVM 调试适配器独立构建入口；只处理自身源码，不构建 Gradle tooling 或读取业务工程。 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { javaBuildEnvironment, findMaven, findJavaHome, run } = require('./java-build-tools.cjs');
const ROOT = path.resolve(__dirname, '..');
const UPSTREAM = path.join(ROOT, 'src/android-debugger/jvm-debugger/upstream');
const ADAPTER = path.join(UPSTREAM, 'adapter');
const OUTPUT = path.join(ROOT, 'resources/jvm-debugger/kotlin-debug-adapter.jar');

/** 功能：只构建 JVM 生产产物；输入明确构建环境；输出内置 JAR 与许可，不经过测试编译或 surefire 生命周期。 */
async function build() {
  const { maven, env } = javaBuildEnvironment(17);
  const args = ['-B', '-f', path.join(ADAPTER, 'pom.xml'), 'compile', 'jar:jar', 'shade:shade@default'];
  await run(maven, args, ADAPTER, env);
  const jar = path.join(ADAPTER, 'target/kotlin-debug-adapter.jar');
  if (!(await fs.stat(jar)).isFile()) throw new Error('JVM adapter JAR is not a file: ' + jar);
  await fs.mkdir(path.dirname(OUTPUT), { recursive: true });
  await fs.copyFile(jar, OUTPUT);
  await fs.copyFile(path.join(UPSTREAM, 'LICENSE'), path.join(path.dirname(OUTPUT), 'LICENSE'));
  return OUTPUT;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) process.stdout.write('用法：node scripts/build-jvm-debugger.cjs\n仅构建生产源码、JAR 和聚合包，不执行或编译测试；使用构建 JDK 和已安装 Maven，不读取业务工程配置。\n');
  else if (args.length) throw new Error('Unknown JVM build argument');
  else build().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { build, findMaven, findJavaHome, OUTPUT };
