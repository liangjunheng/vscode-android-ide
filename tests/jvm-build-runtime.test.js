/**
 * 功能点：独立 Java 构建入口的通用工具发现、显式环境优先级、执行和许可发布边界。
 * 受影响对象：java-build-tools.cjs、build-jvm-debugger.cjs、build-gradle-tooling.cjs。
 * 复现路径：Node>=22，在 VM 内替换全部文件、进程和归档依赖，模拟 Maven/JDK 环境与通用安装。
 * 测试范围：MAVEN_HOME/M2_HOME、仓库 tools/maven、PATH、Adoptium 已安装 JDK、显式优先及错误、参数安全、独立生产构建和许可失败。
 * 执行入口：node --test tests/jvm-build-runtime.test.js；也由 npm test 发现。
 * 预期结果：保留通用依赖发现，不下载工具或读取业务工程；生产只执行 compile/jar/shade，测试保留独立入口。
 * 判据：未声明模块或真实 IO/进程、显式工具错误后替换安装、生产编译或执行测试、失败后继续发布均失败。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const sources = new Map(['java-build-tools.cjs', 'build-jvm-debugger.cjs', 'build-gradle-tooling.cjs'].map(name => [name, fs.readFileSync(path.join(root, 'scripts', name), 'utf8')]));

/** 功能：隔离加载通用 Java 构建模块；输入显式环境与边界替身；输出共享环境的生产导出；验证：本文件全部用例，未声明的 IO/依赖立即失败。 */
function loadScripts({ env = {}, platform = process.platform, fsMock = {}, fspMock = {}, childProcess = {}, unzipper } = {}) {
  const cache = new Map();
  const logs = [];
  const processMock = { platform, env: { ...env } };
  const strictBoundary = (name, overrides) => new Proxy(overrides, { get(target, key) {
    if (key in target) return target[key];
    throw new Error('禁止未声明的构建边界：' + name + '.' + String(key));
  } });
  const modules = {
    'node:path': path,
    'node:fs': strictBoundary('fs', fsMock),
    'node:fs/promises': strictBoundary('fsp', fspMock),
    'node:child_process': strictBoundary('child_process', { spawn() { throw new Error('禁止真实构建进程'); }, spawnSync() { throw new Error('禁止真实 Java 进程'); }, ...childProcess }),
    unzipper,
  };
  // 只允许加载三个明确的构建模块；通用安装发现由 IO 替身提供，禁止网络和业务项目查询。
  function load(name) {
    if (cache.has(name)) return cache.get(name).exports;
    assert.ok(sources.has(name), name);
    const module = { exports: {} };
    cache.set(name, module);
    const localRequire = id => {
      if (id === './java-build-tools.cjs') return load('java-build-tools.cjs');
      if (Object.hasOwn(modules, id) && modules[id] !== undefined) return modules[id];
      throw new Error('禁止未声明的构建依赖：' + id);
    };
    vm.runInNewContext(sources.get(name), {
      module, exports: module.exports, require: localRequire,
      __dirname: path.join(root, 'scripts'), __filename: path.join(root, 'scripts', name), process: processMock,
      console: strictBoundary('console', { log(message) { logs.push(message); } }),
    }, { filename: path.join(root, 'scripts', name) });
    return module.exports;
  }
  return { tools: load('java-build-tools.cjs'), load, process: processMock, logs };
}

/** 功能：构造明确的工具路径；输入模拟宿主；输出带空格的 Maven/JDK 路径与精确环境；验证：路径选择不依赖本机安装。 */
function toolPaths(platform = 'linux') {
  const mavenHome = path.join(root, '构建环境', 'Maven home');
  const javaHome = path.join(root, '构建环境', 'JDK home');
  return {
    mavenHome, javaHome,
    maven: path.join(mavenHome, 'bin', platform === 'win32' ? 'mvn.cmd' : 'mvn'),
    java: path.join(javaHome, 'bin', platform === 'win32' ? 'java.exe' : 'java'),
    env: { MAVEN_HOME: mavenHome, JVM_DEBUGGER_JAVA_HOME: javaHome, PATH: '', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  };
}

/** 功能：模拟跨平台 Maven 来源优先级；输入标准环境、仓库工具与 PATH；输出首个有效文件；验证：所有路径检查均由替身记录。 */
test('Maven preserves explicit homes repository tools and PATH discovery', () => {
  for (const platform of ['win32', 'linux']) {
    const p = toolPaths(platform);
    for (const env of [p.env, { M2_HOME: p.mavenHome }, { MAVEN_HOME: p.mavenHome, M2_HOME: path.join(root, 'other-maven') }]) {
      const checked = [];
      const { tools } = loadScripts({ platform, fsMock: {
        statSync(file) { checked.push(file); return { isFile: () => true }; },
        existsSync() { throw new Error('显式 Maven 不得再搜索通用安装'); },
      } });
      assert.equal(tools.findMaven(env), p.maven);
      assert.deepEqual(checked, [p.maven]);
    }
    const name = platform === 'win32' ? 'mvn.cmd' : 'mvn';
    const bundled = path.join(root, 'tools/maven/bin', name);
    const first = path.join(root, 'first-tools'), second = path.join(root, 'second-tools');
    const selected = path.join(second, name);
    for (const available of [bundled, selected, undefined]) {
      const visited = [], stats = [];
      const searched = loadScripts({ platform, fsMock: {
        existsSync(file) { visited.push(file); return file === available; },
        statSync(file) { stats.push(file); return { isFile: () => true }; },
      } }).tools;
      assert.equal(searched.findMaven({ PATH: ['', first, second].join(path.delimiter) }), available);
      assert.deepEqual(visited, available === bundled ? [bundled] : [bundled, path.join(first, name), selected]);
      assert.deepEqual(stats, available ? [available] : []);
    }
    const searched = loadScripts({ platform, fsMock: {
      existsSync: () => true,
      statSync: file => ({ isFile: () => file === selected }),
    } }).tools;
    assert.equal(searched.findMaven({ PATH: second }), selected);
  }
});

/** 功能：显式 Maven 错误必须传播；输入两个 home 变量的目录或 IO 故障；输出原错误且不查询其他安装。 */
test('invalid explicit Maven is rejected without replacing the selected installation', () => {
  const p = toolPaths();
  for (const variable of ['MAVEN_HOME', 'M2_HOME']) {
    const env = { [variable]: p.mavenHome, PATH: path.join(root, 'other-maven/bin') };
    assert.throws(() => loadScripts().tools.findMaven({ ...env, [variable]: 'relative-maven' }), /Maven home must be absolute/);
    assert.throws(() => loadScripts({ fsMock: { statSync: () => ({ isFile: () => false }) } }).tools.findMaven(env), /Invalid Maven home/);
    for (const code of ['ENOENT', 'EACCES']) {
      const failure = Object.assign(new Error('Maven ' + code), { code });
      assert.throws(() => loadScripts({ fsMock: { statSync() { throw failure; } } }).tools.findMaven(env), error => error === failure);
    }
  }
});

/** 功能：显式 JDK 优先且不被其他来源替代；输入两个 home、相对路径和跨平台路径；输出所选 JDK 或明确错误。 */
test('explicit JDK selection never scans or replaces the selected home', () => {
  for (const platform of ['win32', 'linux']) {
    const p = toolPaths(platform);
    const calls = [];
    const { tools } = loadScripts({ platform, childProcess: { spawnSync(command, args, options) {
      calls.push({ command, args: [...args], options });
      return { status: 0, stdout: '', stderr: 'openjdk version "21.0.4"' };
    } } });
    const other = path.join(root, 'other-jdk');
    const selected = tools.findJavaHome({ JVM_DEBUGGER_JAVA_HOME: p.javaHome, JAVA_HOME: other, PATH: other }, 21);
    assert.equal(selected.home, p.javaHome);
    assert.equal(selected.java, p.java);
    assert.equal(calls[0].command, p.java);
    assert.deepEqual(calls[0].args, ['-version']);
    assert.equal(calls[0].options.encoding, 'utf8');
    assert.equal(calls[0].options.windowsHide, true);
    assert.equal(tools.findJavaHome({ JAVA_HOME: other }).home, other);
    assert.equal(calls.length, 2);
    assert.throws(() => tools.findJavaHome({ JAVA_HOME: 'relative-jdk' }), /Java home must be absolute/);
    assert.equal(calls.length, 2);
  }
});

/** 功能：未指定 JDK 时保留 PATH 与 Windows Adoptium 安装发现；输入缺失、重复、低版本和满足版本的安装；输出满足最低版本的通用 JDK。 */
test('JDK discovery preserves PATH and installed Adoptium without business projects', () => {
  for (const platform of ['linux', 'win32']) {
    const name = platform === 'win32' ? 'java.exe' : 'java';
    const oldHome = path.join(root, 'jdk-17'), newHome = path.join(root, 'jdk-21');
    const missingHome = path.join(root, 'missing-jdk');
    const programFiles = path.join(root, 'Program Files');
    const installations = path.join(programFiles, 'Eclipse Adoptium');
    for (const viaAdoptium of platform === 'win32' ? [false, true] : [false]) {
      const candidate = viaAdoptium ? path.join(installations, 'jdk-21') : newHome;
      const oldJava = path.join(oldHome, 'bin', name), java = path.join(candidate, 'bin', name);
      const calls = [], directories = [];
      const { tools } = loadScripts({ platform, fsMock: {
        existsSync(file) { return [oldJava, java, ...(viaAdoptium ? [installations] : [])].includes(file); },
        readdirSync(directory, options) {
          directories.push(directory); assert.equal(directory, installations); assert.equal(options.withFileTypes, true);
          return [{ name: 'jdk-21', isDirectory: () => true }, { name: 'README', isDirectory: () => false }];
        },
      }, childProcess: { spawnSync(command, args) {
        calls.push(command); assert.deepEqual([...args], ['-version']);
        return { status: 0, stdout: '', stderr: command === oldJava ? 'openjdk version "17.0.12"' : 'openjdk version "21.0.4"' };
      } } });
      const dirs = [path.join(missingHome, 'bin'), path.join(oldHome, 'bin'), path.join(oldHome, 'bin')];
      if (!viaAdoptium) dirs.push(path.join(newHome, 'bin'));
      const selected = tools.findJavaHome({ PATH: dirs.join(path.delimiter), ProgramFiles: programFiles }, 21);
      assert.equal(selected.home, candidate); assert.equal(selected.java, java);
      assert.deepEqual(calls, [oldJava, java]);
      assert.deepEqual(directories, viaAdoptium ? [installations] : []);
    }
    const missing = loadScripts({ platform, fsMock: { existsSync: () => false } }).tools;
    assert.equal(missing.findJavaHome({ PATH: path.join(missingHome, 'bin'), ProgramFiles: programFiles }), undefined);
  }
});

// 所选 JDK 的版本、输出和进程错误必须直接失败，即使 JAVA_HOME 另有满足版本的 JDK。
test('selected JDK failures never fall back to another Java installation', () => {
  const p = toolPaths();
  for (const result of [
    { status: 0, stdout: '', stderr: 'java version "17.0.12"' },
    { status: 0, stdout: 'not a Java version', stderr: '' },
    { status: 0, stdout: '', stderr: 'java version "1.8.0_402"' },
    { status: 1, stdout: '', stderr: 'launch denied' },
    { error: new Error('java spawn denied') },
  ]) {
    const calls = [];
    const { tools } = loadScripts({ platform: 'linux', childProcess: { spawnSync(command) { calls.push(command); return result; } } });
    assert.throws(() => tools.findJavaHome({ ...p.env, JAVA_HOME: path.join(root, 'jdk-21') }, 21), /requires JDK 21\+|Selected Java failed|java spawn denied/);
    assert.deepEqual(calls, [p.java]);
  }
});

// 最低版本由入口指定，生成环境保留调用方变量并只前置所选 JDK 的 bin。
test('Java build environment requires available Maven and JDK and preserves caller environment', () => {
  const p = toolPaths();
  const env = { ...p.env, PATH: path.join(root, 'caller-tools'), BUILD_MARKER: 'isolated' };
  const { tools, process: isolated, logs } = loadScripts({ platform: 'linux', env, fsMock: { statSync: () => ({ isFile: () => true }) }, childProcess: {
    spawnSync: () => ({ status: 0, stdout: 'openjdk version "17.0.12"', stderr: '' }),
  } });
  const configured = tools.javaBuildEnvironment();
  assert.equal(configured.maven, p.maven);
  assert.deepEqual(logs, ['[java-build] Maven：' + p.maven + '；JDK：' + p.javaHome]);
  assert.equal(configured.java, p.java);
  assert.equal(configured.env.JAVA_HOME, p.javaHome);
  assert.equal(configured.env.PATH, path.dirname(p.java) + path.delimiter + env.PATH);
  assert.equal(configured.env.BUILD_MARKER, 'isolated');
  assert.deepEqual(isolated.env, env);
  assert.throws(() => tools.javaBuildEnvironment(21), /requires JDK 21\+/);
  assert.throws(() => loadScripts({ env: { PATH: '' }, fsMock: { existsSync: () => false } }).tools.javaBuildEnvironment(), /Maven not found; set MAVEN_HOME/);
  assert.throws(() => loadScripts({ env: { MAVEN_HOME: p.mavenHome, PATH: '' }, fsMock: { statSync: () => ({ isFile: () => true }), existsSync: () => false } }).tools.javaBuildEnvironment(), /Set JAVA_HOME to a build JDK 17\+/);
});

/** 功能：通用发现结果接入真实构建环境编排；输入 PATH 中 Maven/JDK 与业务无关变量；输出工具与前置 JAVA_HOME/PATH，不修改调用方环境。 */
test('Java build environment accepts discovered Maven and JDK without explicit homes', () => {
  const mavenBin = path.join(root, 'discovered-maven/bin');
  const javaHome = path.join(root, 'discovered-jdk');
  const maven = path.join(mavenBin, 'mvn'), java = path.join(javaHome, 'bin/java');
  const env = { PATH: [mavenBin, path.dirname(java)].join(path.delimiter), BUILD_MARKER: 'discovered' };
  const { tools, process: isolated } = loadScripts({ platform: 'linux', env, fsMock: {
    existsSync: file => file === maven || file === java,
    statSync(file) { assert.equal(file, maven); return { isFile: () => true }; },
  }, childProcess: { spawnSync(command, args) {
    assert.equal(command, java); assert.deepEqual([...args], ['-version']);
    return { status: 0, stdout: 'openjdk version "21.0.4"', stderr: '' };
  } } });
  const configured = tools.javaBuildEnvironment(21);
  assert.equal(configured.maven, maven); assert.equal(configured.java, java);
  assert.equal(configured.env.JAVA_HOME, javaHome);
  assert.equal(configured.env.PATH, path.dirname(java) + path.delimiter + env.PATH);
  assert.equal(configured.env.BUILD_MARKER, 'discovered');
  assert.deepEqual(isolated.env, env);
});

// Windows 使用完整 Maven 路径和独立 cwd，不经不受控 shell 拼接，也不自行寻找 ComSpec。
test('Windows Maven execution quotes explicit paths and rejects unsafe arguments', async () => {
  const p = toolPaths('win32');
  const calls = [];
  const { tools } = loadScripts({ platform: 'win32', childProcess: { spawn(command, args, options) {
    calls.push({ command, args: [...args], options });
    const child = new EventEmitter();
    process.nextTick(() => child.emit('close', 0));
    return child;
  } } });
  const pom = path.join(root, 'adapter with spaces', 'pom.xml');
  await tools.run(p.maven, ['-B', '-f', pom, 'test'], root, p.env);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, p.env.ComSpec);
  assert.deepEqual(calls[0].args, ['/d', '/v:off', '/s', '/c', '""' + p.maven + '" "-B" "-f" "' + pom + '" "test""']);
  assert.equal(calls[0].options.cwd, root);
  assert.equal(calls[0].options.env, p.env);
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
  for (const unsafe of ['&', '|', '%', '!', '^', '<', '>', '"', '\r', '\n']) {
    await assert.rejects(tools.run(p.maven, ['bad' + unsafe + 'pom'], root, p.env), /Unsafe Maven command or argument/);
    await assert.rejects(tools.run(p.maven.replace('mvn.cmd', 'bad' + unsafe + '.cmd'), [], root, p.env), /Unsafe Maven command or argument/);
  }
  await assert.rejects(tools.run(p.maven, [], root, {}), /ComSpec is required/);
  assert.equal(calls.length, 1);
});

// 非 Windows argv 原样传递，spawn error 和非零退出码不得被吞掉。
test('process execution preserves argv and propagates spawn and exit failures', async () => {
  for (const outcome of ['success', 'error', 'exit']) {
    const failure = new Error('spawn denied');
    const args = ['-f', 'path with spaces/pom.xml'];
    const env = { PATH: '' };
    const { tools } = loadScripts({ platform: 'linux', childProcess: { spawn(command, passed, options) {
      assert.equal(command, '/tools/mvn'); assert.equal(passed, args);
      assert.equal(options.cwd, root); assert.equal(options.env, env); assert.equal(options.shell, undefined);
      const child = new EventEmitter();
      process.nextTick(() => child.emit(outcome === 'error' ? 'error' : 'close', outcome === 'error' ? failure : outcome === 'exit' ? 7 : 0));
      return child;
    } } });
    const pending = tools.run('/tools/mvn', args, root, env);
    if (outcome === 'success') await pending;
    else await assert.rejects(pending, outcome === 'error' ? error => error === failure : /mvn exited with code 7/);
  }
});

/** 功能：构造单一 Java 产物的隔离构建边界；输入入口、故障及 JDK 版本；输出 API 和 IO 记录；验证：只允许该入口的 Maven、产物与许可路径，不触达真实项目。 */
function buildHarness(kind, scenario = '', javaVersion = 17) {
  const p = toolPaths();
  const adapter = path.join(root, 'src/android-debugger/jvm-debugger/upstream/adapter');
  const directory = kind === 'jvm' ? adapter : path.join(root, 'src/android-compiler/gradle-tooling');
  const jar = path.join(directory, 'target', kind === 'jvm' ? 'kotlin-debug-adapter.jar' : 'gradle-tooling-server-1.0.0.jar');
  const output = path.join(root, 'resources', kind === 'jvm' ? 'jvm-debugger/kotlin-debug-adapter.jar' : 'gradle-tooling-server.jar');
  const license = path.join(root, 'src/android-debugger/jvm-debugger/upstream/LICENSE');
  const apache = path.join(root, 'resources/licenses/Apache-2.0/legalcode.txt');
  const calls = [], copies = [], writes = [], stats = [], checks = [], archives = [], directories = [];
  const failure = new Error('isolated ' + scenario);
  const fspMock = {
    async stat(file) {
      stats.push(file); assert.equal(kind, 'jvm'); assert.equal(file, jar);
      if (scenario === 'missing-jar') throw failure;
      return { isFile: () => scenario !== 'directory-jar' };
    },
    async mkdir(file, options) { assert.equal(file, path.dirname(output)); assert.equal(options.recursive, true); directories.push(file); },
    async copyFile(from, to) {
      copies.push([from, to]);
      if (scenario === 'copy-failure' || scenario === 'adapter-license-failure' && from === license) throw failure;
    },
    async readFile(file, encoding) {
      assert.equal(kind, 'gradle'); assert.equal(file, apache); assert.equal(encoding, 'utf8');
      if (scenario === 'apache-failure') throw failure;
      return 'Apache 原文';
    },
    async writeFile(file, content) {
      assert.equal(kind, 'gradle'); assert.equal(file, path.join(root, 'resources/gradle-tooling-LICENSE.txt'));
      if (scenario === 'license-write-failure') throw failure;
      writes.push({ file, content });
    },
  };
  const loaded = loadScripts({ platform: 'linux', env: p.env, fspMock, fsMock: {
    statSync(file) { assert.equal(file, p.maven); return { isFile: () => true }; },
  }, childProcess: {
    spawnSync(command, args) {
      assert.equal(command, p.java); checks.push([...args]); assert.deepEqual([...args], ['-version']);
      return { status: 0, stdout: '', stderr: `java version "${javaVersion}.0.12"` };
    },
    spawn(command, args, options) {
      assert.equal(command, p.maven); calls.push({ args: [...args], options });
      const child = new EventEmitter();
      process.nextTick(() => child.emit('close', scenario === 'build-failure' ? 1 : 0));
      return child;
    },
  }, unzipper: { Open: { async file(file) {
    assert.equal(kind, 'gradle'); assert.equal(file, jar); archives.push(file);
    if (scenario === 'missing-jar' || scenario === 'corrupt-jar') throw failure;
    return { files: scenario === 'missing-license' ? [] : [{ path: 'META-INF/LICENSE.txt', async buffer() {
      if (scenario === 'license-buffer-failure') throw failure;
      return Buffer.from('MIT 原文\nMIT 原文\n');
    } }] };
  } } } });
  return { api: loaded.load(kind === 'jvm' ? 'build-jvm-debugger.cjs' : 'build-gradle-tooling.cjs'), directory, jar, output, license, calls, copies, writes, stats, checks, archives, directories };
}

// JVM 默认入口只执行自身 Maven compile/jar/shade，不编译测试、执行 java -jar 或构建 Gradle tooling。
test('JVM entry builds only its adapter JAR and upstream license', async () => {
  const f = buildHarness('jvm');
  assert.equal(await f.api.build(), f.output);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args, ['-B', '-f', path.join(f.directory, 'pom.xml'), 'compile', 'jar:jar', 'shade:shade@default']);
  assert.equal(f.calls[0].options.cwd, f.directory);
  assert.deepEqual(f.checks, [['-version']]);
  assert.deepEqual(f.stats, [f.jar]);
  assert.deepEqual(f.copies, [[f.jar, f.output], [f.license, path.join(path.dirname(f.output), 'LICENSE')]]);
  assert.deepEqual(f.archives, []); assert.deepEqual(f.writes, []);
});

// 生产构建无 test 分支；测试只由独立入口显式执行，避免 package 生命周期夹带测试。
test('JVM tests are isolated from production builds', () => {
  const production = fs.readFileSync(path.join(root, 'scripts', 'build-jvm-debugger.cjs'), 'utf8');
  const testing = fs.readFileSync(path.join(root, 'scripts', 'test-jvm-debugger.cjs'), 'utf8');
  assert.doesNotMatch(production, /test \?|'test'|--test|skipTests|maven\.test\.skip/);
  assert.match(testing, /javaBuildEnvironment\(21\)/);
  assert.match(testing, /'test'/);
  assert.doesNotMatch(testing, /copyFile|build-gradle-tooling/);
});

// 适配器构建、产物和许可错误严格传播，不调用其他构建入口补救。
for (const [scenario, message, copies] of [
  ['build-failure', /exited with code 1/, 0],
  ['missing-jar', /isolated missing-jar/, 0],
  ['directory-jar', /JVM adapter JAR is not a file/, 0],
  ['copy-failure', /isolated copy-failure/, 1],
  ['adapter-license-failure', /isolated adapter-license-failure/, 2],
]) {
  test('JVM entry rejects ' + scenario, async () => {
    const f = buildHarness('jvm', scenario);
    await assert.rejects(f.api.build(), message);
    assert.equal(f.calls.length, 1); assert.equal(f.copies.length, copies);
    assert.deepEqual(f.writes, []); assert.deepEqual(f.archives, []);
  });
}

// Gradle tooling 独立入口只打包通用服务，不执行目标 Android 工程的 Gradle。
test('Gradle tooling entry independently publishes its JAR and complete dependency licenses', async () => {
  const f = buildHarness('gradle');
  await f.api.build();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args, ['-B', '-f', path.join(f.directory, 'pom.xml'), 'compile', 'jar:jar', 'shade:shade@default']);
  assert.equal(f.calls[0].options.cwd, f.directory);
  assert.deepEqual(f.checks, [['-version']]); assert.deepEqual(f.archives, [f.jar]);
  assert.deepEqual(f.copies, [[f.jar, f.output]]);
  assert.equal(f.writes.length, 1);
  assert.ok(f.writes[0].content.includes('Apache 原文'));
  assert.ok(f.writes[0].content.includes('SLF4J API and Simple'));
  assert.ok(f.writes[0].content.endsWith('MIT 原文\nMIT 原文\n'));
  assert.deepEqual(f.stats, []); assert.deepEqual(f.directories, []);
});

// 通用服务构建、归档或许可失败时不发布其 JAR，也不借 JVM 构建生成资源。
for (const [scenario, message, copies, writes] of [
  ['build-failure', /exited with code 1/, 0, 0],
  ['missing-jar', /isolated missing-jar/, 0, 0],
  ['corrupt-jar', /isolated corrupt-jar/, 0, 0],
  ['missing-license', /Tooling API SLF4J license missing/, 0, 0],
  ['apache-failure', /isolated apache-failure/, 0, 0],
  ['license-buffer-failure', /isolated license-buffer-failure/, 0, 0],
  ['license-write-failure', /isolated license-write-failure/, 0, 0],
  ['copy-failure', /isolated copy-failure/, 1, 1],
]) {
  test('Gradle tooling entry rejects ' + scenario, async () => {
    const f = buildHarness('gradle', scenario);
    await assert.rejects(f.api.build(), message);
    assert.equal(f.calls.length, 1); assert.equal(f.copies.length, copies); assert.equal(f.writes.length, writes);
    if (scenario === 'build-failure') assert.deepEqual(f.archives, []);
  });
}
