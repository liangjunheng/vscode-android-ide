/**
 * 功能点：Gradle/JVM 项目本机 JDK 配置、默认环境与菜单保存。
 * 受影响对象：gradleJavaHome.ts、GradleJdkError 与项目路径保存边界。
 * 复现路径：Node>=22，内存加载真实模块，隔离文件及 VS Code 菜单，分别提供项目配置和 JAVA_HOME。
 * 测试范围：项目隔离、当前首项、默认环境零写、确认保存、取消、非法路径、权限及错误分类。
 * 执行入口：node --test tests/gradle-java-home.test.js。
 * 预期结果：显式项目 JDK 优先，未设置使用 JAVA_HOME，不访问旧 VS Code 路径设置。
 * 判据：路径、来源、保存根及原始错误均满足断言；不代表真实 JDK 或设备已验收。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/** 功能：加载真实 JDK 模块并隔离宿主；输入候选和错误；输出 API 与只读/保存账本；验证：本文件。 */
function fixture(options = {}) {
  const state = { project: 'C:/project', local: new Map(), saves: [], picks: [], errors: [], entries: [], ...options };
  const module = { exports: {} };
  const vscode = { window: {
    async showQuickPick(items) { state.picks.push(items); return state.choose?.(items); },
    async showInputBox() { return state.input; },
  }, workspace: { getConfiguration() { assert.fail('禁止读取旧 VS Code JDK 设置'); } } };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/gradleJavaHome.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Error,
    process: { platform: 'win32', env: { JAVA_HOME: state.javaHome } },
    require(id) {
      if (id === 'vscode') return vscode;
      if (id === 'node:path') return path.win32;
      if (id === 'node:os') return { homedir: () => 'C:/Users/tester' };
      if (id === 'node:fs') return { statSync(filename) { state.lastJava = filename; if (state.statError) throw state.statError; return state.missing ? undefined : { isFile: () => true }; } };
      if (id === 'node:fs/promises') return { async readdir() { if (state.readError) throw state.readError; return state.entries; }, async stat() { return { isDirectory: () => false }; } };
      if (id === './projectLocalConfig') return {
        projectLocalRoot: root => root ?? state.project,
        selectProjectLocalRoot: async root => state.cancelProject ? undefined : root ?? state.project,
        readProjectLocalConfig: root => ({ gradleJavaHome: state.local.get(root ?? state.project) }),
        async saveProjectLocalPath(root, key, value) { if (state.writeError) throw state.writeError; state.saves.push([root, key, value]); },
      };
      throw new Error('未声明依赖：' + id);
    },
  });
  return { state, api: module.exports };
}

test('项目 JDK 优先且各根独立，未设置时使用 JAVA_HOME 并不写入', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.local.set('C:/one', 'C:/jdk-one'); f.state.local.set('C:/two', 'C:/jdk-two');
  assert.equal(f.api.requireGradleJavaRuntime('C:/one').java, 'C:\\jdk-one\\bin\\java.exe');
  assert.equal(f.api.requireGradleJavaRuntime('C:/two').java, 'C:\\jdk-two\\bin\\java.exe');
  assert.equal(f.api.requireGradleJavaRuntime('C:/other').home, 'C:\\system-jdk');
  await f.api.ensureGradleJavaHome(error => f.state.errors.push(error));
  assert.deepEqual(f.state.picks, []); assert.deepEqual(f.state.saves, []);
});

test('当前路径首项标记，取消不保存，确认后写项目 JSON 字段', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  await f.api.selectGradleJavaHome();
  assert.equal(f.state.picks[0][0].label, 'C:/system-jdk');
  assert.equal(f.state.picks[0][0].description, 'Current active path');
  assert.equal(f.state.picks[0][0].detail, 'Source: JAVA_HOME');
  f.state.local.set('C:/project', 'D:/project-jdk');
  await f.api.selectGradleJavaHome();
  assert.equal(f.state.picks[1][0].label, 'D:/project-jdk');
  assert.equal(f.state.picks[1][0].description, 'Current active path');
  assert.equal(f.state.picks[1][0].detail, 'Source: .vscode/android-ide.local.json · gradleJavaHome');
  assert.deepEqual(f.state.saves, []);
  f.state.choose = items => items.at(-1); f.state.input = '  D:/Java/jdk-21  ';
  await f.api.selectGradleJavaHome('C:/chosen');
  assert.deepEqual(f.state.saves, [['C:/chosen', 'gradleJavaHome', 'D:\\Java\\jdk-21']]);
});

test('缺失 JDK 引导选择，缺失根或项目选择取消均不保存', async () => {
  const f = fixture();
  await f.api.ensureGradleJavaHome(error => f.state.errors.push(error.message));
  assert.match(f.state.errors[0], /gradleJavaHome.*JAVA_HOME/);
  f.state.project = undefined;
  const count = f.state.picks.length;
  await f.api.ensureGradleJavaHome(() => assert.fail('无根不引导'));
  assert.equal(f.state.picks.length, count);
  f.state.cancelProject = true; await f.api.selectGradleJavaHome();
  assert.deepEqual(f.state.saves, []);
});

test('显式无效 JDK 不回落，权限与保存错误传播', async () => {
  const f = fixture({ javaHome: 'C:/valid-default' });
  f.state.local.set('C:/project', 'relative');
  assert.throws(() => f.api.requireGradleJavaRuntime(), /absolute JDK/);
  f.state.local.set('C:/project', 'C:/missing'); f.state.missing = true;
  assert.throws(() => f.api.requireGradleJavaRuntime(), /not found/);
  f.state.missing = false; f.state.statError = new Error('denied');
  assert.throws(() => f.api.requireGradleJavaRuntime(), error => error.cause === f.state.statError);
  f.state.statError = undefined; f.state.choose = items => items.at(-1); f.state.input = 'C:/new'; f.state.writeError = new Error('read-only');
  await assert.rejects(f.api.selectGradleJavaHome(), /read-only/);
});

test('候选排序和非缺失目录读取错误不被吞掉', async () => {
  const f = fixture({ entries: ['zulu', 'adoptium'].map(name => ({ name, isDirectory: () => true })) });
  await f.api.selectGradleJavaHome();
  assert.equal(f.state.picks[0][0].label, 'adoptium');
  f.state.readError = Object.assign(new Error('directory denied'), { code: 'EACCES' });
  await assert.rejects(f.api.selectGradleJavaHome(), /directory denied/);
});

test('仅已确认的 Gradle JVM 故障可由路径编辑修复', () => {
  const f = fixture();
  const error = new Error('Gradle requires JVM 17 or later to run.');
  const classified = f.api.classifyGradleJdkError(error);
  assert.ok(classified instanceof f.api.GradleJdkError); assert.equal(classified.cause, error);
  const ordinary = new Error('Task dependency failed');
  assert.equal(f.api.classifyGradleJdkError(ordinary), ordinary);
  assert.equal(Object.hasOwn(require('../package.json').contributes.configuration.properties, 'android-ide.gradle.java.home'), false);
});
