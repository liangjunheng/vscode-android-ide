/** 独立 JVM 测试入口；只有显式调用 test:jvm 才编译与执行测试，所有生产构建均不引用此文件。 */
const path = require('node:path');
const { javaBuildEnvironment, run } = require('./java-build-tools.cjs');

/** 功能：显式运行 JVM 测试；输入构建 JDK/Maven；输出原始测试结果，不发布运行产物。 */
async function testJvm() {
  const { maven, env } = javaBuildEnvironment(21);
  const directory = path.resolve(__dirname, '../src/android-debugger/jvm-debugger/upstream/adapter');
  await run(maven, ['-B', '-f', path.join(directory, 'pom.xml'), 'test'], directory, env);
}

if (require.main === module) testJvm().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { testJvm };
