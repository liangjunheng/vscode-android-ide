/**
 * 功能点：校验官方 Profiler 资源闭包、许可证材料、来源摘要和生产打包边界。
 * 受影响对象：resources/profilers 下的官方 JAR、transport、simpleperf、许可文件和 provenance。
 * 复现路径：在仓库根目录执行 node scripts/verify-profiler-resources.cjs；不得运行设备采集或全量测试。
 * 测试范围：资源缺失、空文件、路径越界、SHA256 不一致、许可证材料缺失、provenance 结构错误和构建残余进入生产资源。
 * 执行入口：node scripts/verify-profiler-resources.cjs；VSIX 入口为 npx vsce list-files。
 * 预期结果：Windows x64 宿主所需官方资源及四 ABI 设备原件全部存在、摘要一致，build-bridge.cmd 和 target/ 不在生产资源清单中。
 * 判据：脚本退出码为 0 且每个官方资源逐项通过；任一缺失、篡改、误标许可或打包边界错误均退出非零。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const directory = path.join(root, 'resources', 'profilers');
const provenancePath = path.join(directory, 'android-profilers-provenance.json');
const requiredLicenseFiles = [
  'resources/profilers/Android-Studio-LICENSE.txt',
  'resources/profilers/Android-Studio-NOTICE.txt',
  'resources/profilers/Android-Studio-third-party-libraries.json',
  'resources/profilers/Android-Studio-third-party-libraries.html',
];

/**
 * 功能：将仓库相对路径解析为 Profiler 资源文件并阻止路径越界。
 * 输入：仓库相对路径；路径必须位于 resources/profilers 内。
 * 输出：普通非空文件的绝对路径；异常时抛出明确诊断。
 * 验证：本脚本的缺失、目录、空文件和越界资源校验。
 */
function resourcePath(relative) {
  const file = path.resolve(root, relative);
  const relativeToDirectory = path.relative(directory, file);
  if (relativeToDirectory === '..' || relativeToDirectory.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToDirectory)) {
    throw new Error(`Profiler resource escapes resources/profilers: ${relative}`);
  }
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Profiler resource is not a file: ${relative}`);
  if (stat.size === 0) throw new Error(`Profiler resource is empty: ${relative}`);
  return file;
}

/**
 * 功能：读取官方资源并计算 SHA256。
 * 输入：仓库相对路径；文件必须已经通过 resourcePath 检查。
 * 输出：小写十六进制 SHA256 摘要。
 * 验证：每个 provenance dependency 的摘要与仓库字节逐项比较。
 */
function resourceSha256(relative) {
  return crypto.createHash('sha256').update(fs.readFileSync(resourcePath(relative))).digest('hex');
}

/**
 * 功能：校验官方 Profiler 资源、许可证材料和生产资源边界。
 * 输入：当前仓库 resources/profilers；不读取个人绝对路径作为来源依据。
 * 输出：资源完整时打印成功诊断；不修改文件、不执行 Java、不连接设备。
 * 验证：node scripts/verify-profiler-resources.cjs；随后使用 npx vsce list-files 核对发布清单。
 */
function verifyProfilerResources() {
  const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  if (provenance.product !== 'Android Studio' || !/^AI-/.test(provenance.version)) throw new Error('Invalid Android Studio Profiler provenance');
  if (provenance.sourceRoot !== 'Android Studio installation root (local path intentionally omitted)') throw new Error('Provenance contains an absolute or personal source path');
  if (provenance.verification?.host !== 'Windows x64' || provenance.verification?.capture !== 'Windows x64 host capture only') throw new Error('Profiler verification scope must be Windows x64 host capture only');
  if (provenance.license?.redistribution !== 'restricted-pending-component-license-review') throw new Error('Profiler redistribution license status is missing or overstated');
  if (!Array.isArray(provenance.dependencies) || provenance.dependencies.length !== 20) throw new Error('Profiler dependency provenance is incomplete');

  for (const dependency of provenance.dependencies) {
    if (!dependency.target || !dependency.source || !dependency.sha256 || !dependency.licenseSource || !dependency.licenseStatus) throw new Error(`Incomplete Profiler dependency provenance: ${dependency.target || '<unknown>'}`);
    if (!/^resources\/profilers\//.test(dependency.target)) throw new Error(`Profiler target is outside resources/profilers: ${dependency.target}`);
    if (!/^[0-9a-f]{64}$/.test(dependency.sha256)) throw new Error(`Invalid Profiler dependency SHA256: ${dependency.target}`);
    if (resourceSha256(dependency.target) !== dependency.sha256) throw new Error(`Profiler dependency SHA256 mismatch: ${dependency.target}`);
  }

  for (const relative of requiredLicenseFiles) resourcePath(relative);
  resourcePath('resources/profilers/README.txt');
  const packaging = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8');
  if (!packaging.split(/\r?\n/).some(line => line.trim() === 'resources/profilers/build-bridge.cmd')) throw new Error('VSIX must exclude resources/profilers/build-bridge.cmd');
  if (!packaging.split(/\r?\n/).some(line => line.trim() === 'resources/profilers/target/**')) throw new Error('VSIX must exclude resources/profilers/target/**');
  console.log(`Profiler official resources are complete (${provenance.dependencies.length} resources, Windows x64 host scope)`);
}

if (require.main === module) {
  try {
    verifyProfilerResources();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

module.exports = { verifyProfilerResources };
