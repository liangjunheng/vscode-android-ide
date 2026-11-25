/**
 * 功能点：移除 Coordinator 后各独立资源入口的许可发布边界。
 * 受影响对象：build-jvm-debugger、build-gradle-tooling、java-build-tools 的导出和许可路径。
 * 复现路径：Node>=22，在 VM 中读取构建脚本并替换全部 IO、进程和环境边界，不调用构建入口，不读取历史服务资源。
 * 测试范围：已删除服务不构建、不收集许可、不导出死代码；JVM 与 Gradle 分别保留各自产物完整许可；通用安装发现不等于下载工具。
 * 执行入口：node --test tests/coordinator-license.test.js；也由 npm test 发现。
 * 预期结果：入口互不隐式调用，无 Coordinator、业务工程或工具自动下载依赖，保留 Maven/JDK 通用发现。
 * 判据：所有断言通过；出现服务引用、死代码导出、跨入口隐式构建或丢失现役许可复制均失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const scripts = path.resolve(__dirname, '../scripts');

/** 功能：隔离加载三项 Java 模块的导出；输入无；输出加载器，任一 IO/进程调用或未声明依赖立即失败；验证：下方导出契约用例，不 require 真实生产模块。 */
function isolatedScripts() {
  const cache = new Map();
  const blocked = name => new Proxy({}, { get(_target, key) {
    throw new Error('许可导出检查禁止访问边界：' + name + '.' + String(key));
  } });
  const boundaries = {
    'node:path': path,
    'node:fs': blocked('fs'),
    'node:fs/promises': blocked('fsp'),
    'node:child_process': {
      spawn() { throw new Error('禁止启动构建进程'); },
      spawnSync() { throw new Error('禁止启动 Java'); },
    },
  };
  // 仅求值声明并读取导出；require.main 不匹配 VM module，禁止执行文件入口。
  function load(name) {
    assert.ok(['java-build-tools.cjs', 'build-jvm-debugger.cjs', 'build-gradle-tooling.cjs'].includes(name), name);
    if (cache.has(name)) return cache.get(name).exports;
    const module = { exports: {} };
    cache.set(name, module);
    const localRequire = id => {
      if (id === './java-build-tools.cjs') return load('java-build-tools.cjs');
      if (Object.hasOwn(boundaries, id)) return boundaries[id];
      throw new Error('许可导出检查禁止加载依赖：' + id);
    };
    vm.runInNewContext(fs.readFileSync(path.join(scripts, name), 'utf8'), {
      module, exports: module.exports, require: localRequire,
      __dirname: scripts, __filename: path.join(scripts, name),
      process: { env: {}, platform: 'linux' }, console: blocked('console'),
    }, { filename: path.join(scripts, name) });
    return module.exports;
  }
  return load;
}

// 仅在隔离 VM 内加载导出，不触发 Maven、Java、网络或资源修改；四项 JVM 导出保持精确。
test('independent Java builds exclude deleted coordinator and automatic tool installation', () => {
  for (const name of ['build-jvm-debugger.cjs', 'build-gradle-tooling.cjs', 'java-build-tools.cjs']) {
    const source = fs.readFileSync(path.join(scripts, name), 'utf8');
    assert.doesNotMatch(source, /coordinator/i, name);
    assert.doesNotMatch(source, /legalKind|readJarLegalFiles|readPublishedLegalFile|collectCoordinatorLegalFiles|writeCoordinatorLegalFiles/, name);
    assert.doesNotMatch(source, /copy-dependencies|includeScope=runtime|mdep\.useRepositoryLayout/, name);
    assert.doesNotMatch(source, /ensureMaven|MAVEN_VERSION|MAVEN_SHA512|node:https|download\(|readProjectLocalConfig|local\.properties/, name);
  }
  const load = isolatedScripts();
  assert.deepEqual(Object.keys(load('build-jvm-debugger.cjs')).sort(), ['build', 'findMaven', 'findJavaHome', 'OUTPUT'].sort());
  assert.deepEqual(Object.keys(load('build-gradle-tooling.cjs')), ['build']);
  assert.deepEqual(Object.keys(load('java-build-tools.cjs')).sort(), ['findMaven', 'findJavaHome', 'run', 'javaBuildEnvironment'].sort());
});

// 两项现役产物分别负责自身许可，不再借 JVM 构建隐式生成 Gradle 服务与许可。
test('independent adapter and Gradle tooling builds retain their own complete licenses', () => {
  const jvm = fs.readFileSync(path.join(scripts, 'build-jvm-debugger.cjs'), 'utf8');
  const tooling = fs.readFileSync(path.join(scripts, 'build-gradle-tooling.cjs'), 'utf8');
  assert.match(jvm, /copyFile\(path\.join\(UPSTREAM, 'LICENSE'\), path\.join\(path\.dirname\(OUTPUT\), 'LICENSE'\)\)/);
  assert.doesNotMatch(jvm, /require\(['"][^'"]*build-gradle-tooling|gradle-tooling-server|gradle-tooling-LICENSE|unzipper/);
  assert.match(tooling, /Tooling API SLF4J license missing/);
  assert.match(tooling, /resources\/licenses\/Apache-2\.0\/legalcode\.txt/);
  assert.match(tooling, /resources\/gradle-tooling-LICENSE\.txt/);
  assert.match(tooling, /\(await license\.buffer\(\)\)\.toString\('utf8'\)/);
  assert.match(tooling, /resources\/gradle-tooling-server\.jar/);
  assert.doesNotMatch(tooling, /require\(['"][^'"]*build-jvm-debugger|kotlin-debug-adapter|JVM_DEBUGGER/);
});
