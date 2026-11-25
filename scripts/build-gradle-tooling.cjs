/** 通用 Gradle Tooling 服务独立构建；不读取目标 Android 项目、SDK、NDK 或设备。 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { javaBuildEnvironment, run } = require('./java-build-tools.cjs');
const ROOT = path.resolve(__dirname, '..');

/** 功能：构建通用查询服务并发布完整依赖许可；输入构建 JDK/Maven；输出服务 JAR，不执行目标项目 Gradle。 */
async function build() {
  const { maven, env } = javaBuildEnvironment();
  const directory = path.join(ROOT, 'src/android-compiler/gradle-tooling');
  await run(maven, ['-B', '-f', path.join(directory, 'pom.xml'), 'compile', 'jar:jar', 'shade:shade@default'], directory, env);
  const jar = path.join(directory, 'target/gradle-tooling-server-1.0.0.jar');
  const archive = await require('unzipper').Open.file(jar);
  const license = archive.files.find(entry => entry.path === 'META-INF/LICENSE.txt');
  if (!license) throw new Error('Tooling API SLF4J license missing');
  const apache = await fs.readFile(path.join(ROOT, 'resources/licenses/Apache-2.0/legalcode.txt'), 'utf8');
  await fs.writeFile(path.join(ROOT, 'resources/gradle-tooling-LICENSE.txt'), 'Gradle Tooling API 9.8.1 — Apache-2.0\n\n' + apache + '\n\nSLF4J API and Simple 2.0.17 — MIT（以下合并保留两依赖的完整许可原文）\n\n' + (await license.buffer()).toString('utf8'));
  await fs.copyFile(jar, path.join(ROOT, 'resources/gradle-tooling-server.jar'));
}

if (require.main === module) build().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { build };
