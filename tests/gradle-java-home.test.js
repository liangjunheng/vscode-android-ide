/**
 * 功能点：Gradle/JVM 项目本机 JDK 配置、默认环境与菜单保存。
 * 受影响对象：android-compiler/gradleJavaHome.ts、GradleJdkError 与项目路径保存边界。
 * 复现路径：Node>=22，内存加载真实模块，模拟从 Gradle JDK Setting 打开列表，分别提供项目配置、JAVA_HOME、扫描目录及无当前路径场景。
 * 测试范围：当前项置顶及图标、手动输入排序、每项来源详情、项目隔离、失焦选项、取消、确认后重新打开、非法路径、权限及错误分类。
 * 执行入口：node --test tests/gradle-java-home.test.js。
 * 预期结果：显式项目 JDK 优先，未设置使用 JAVA_HOME；取消不写，手动确认后重新打开即标记为当前路径。
 * 判据：顺序、标签、失焦配置、来源、保存根及错误匹配断言；原生鼠标和图标渲染不在模拟测试范围。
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
    async showQuickPick(items, options) { assert.equal(options.ignoreFocusOut, false); state.picks.push(items); return state.choose?.(items); },
    async showInputBox(options) { assert.equal(options.ignoreFocusOut, false); return state.input; },
  }, workspace: { getConfiguration() { assert.fail('禁止读取旧 VS Code JDK 设置'); } } };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleJavaHome.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Error,
    process: { platform: 'win32', env: { JAVA_HOME: state.javaHome } },
    require(id) {
      if (id === 'vscode') return vscode;
      if (id === 'node:path') return path.win32;
      if (id === 'node:os') return { homedir: () => 'C:/Users/tester' };
      if (id === 'node:fs') return { statSync(filename) { state.lastJava = filename; if (state.statError) throw state.statError; return state.missing ? undefined : { isFile: () => true }; } };
      if (id === 'node:fs/promises') return { async readdir() { if (state.readError) throw state.readError; return state.entries; }, async stat() { return { isDirectory: () => false }; } };
      if (id === '../projectLocalConfig') return {
        projectLocalRoot: root => root ?? state.project,
        selectProjectLocalRoot: async root => state.cancelProject ? undefined : root ?? state.project,
        readProjectLocalConfig: root => ({ gradleJavaHome: state.local.get(root ?? state.project) }),
        async saveProjectLocalPath(root, key, value) { if (state.writeError) throw state.writeError; state.saves.push([root, key, value]); state.local.set(root, value); },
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

test('当前项置顶，手动输入排第二，确认后的路径成为当前项', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk', entries: [{ name: 'zulu', isDirectory: () => true }] });
  await f.api.selectGradleJavaHome('C:/chosen');
  const [current, manual, discovered] = f.state.picks[0];
  assert.equal(manual.label, 'Enter a JDK path manually');
  assert.equal(manual.detail, 'Source: Manual input');
  assert.equal(current.label, '$(target) C:/system-jdk');
  assert.equal(current.description, 'Current active path');
  assert.equal(current.detail, 'Source: JAVA_HOME');
  assert.equal(discovered.label, 'zulu');
  assert.equal(discovered.detail, 'Source: C:\\Users\\tester\\.jdks');
  f.state.choose = items => items[1];
  await f.api.selectGradleJavaHome('C:/chosen');
  assert.deepEqual(f.state.saves, []);
  f.state.input = '  D:/Java/jdk-21  ';
  await f.api.selectGradleJavaHome('C:/chosen');
  assert.deepEqual(f.state.saves, [['C:/chosen', 'gradleJavaHome', 'D:\\Java\\jdk-21']]);
  f.state.choose = undefined;
  await f.api.selectGradleJavaHome('C:/chosen');
  const updated = f.state.picks.at(-1)[0];
  assert.equal(updated.label, '$(target) D:\\Java\\jdk-21');
  assert.equal(updated.description, 'Current active path');
  assert.equal(updated.detail, 'Source: .vscode/android-ide.local.json · gradleJavaHome');
  assert.equal(f.state.saves.length, 1);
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
  f.state.statError = undefined; f.state.choose = items => items[1]; f.state.input = 'C:/new'; f.state.writeError = new Error('read-only');
  await assert.rejects(f.api.selectGradleJavaHome(), /read-only/);
});

test('失效项目 JDK 不标记当前，也不回落到 JAVA_HOME', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.local.set('C:/project', 'C:/missing');
  f.state.missing = true;
  await f.api.selectGradleJavaHome('C:/project');
  const manual = f.state.picks[0].find(item => item.label === 'Enter a JDK path manually');
  assert.equal(manual.detail, 'Source: Manual input');
  assert.equal(f.state.picks[0].some(item => item.label.startsWith('$(target) ')), false);
});

test('有效项目 JDK 优先于 JAVA_HOME 并标记实际使用路径', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.local.set('C:/project', 'C:/project-jdk');
  await f.api.selectGradleJavaHome('C:/project');
  assert.equal(f.state.picks[0][0].label, '$(target) C:/project-jdk');
  assert.equal(f.state.picks[0][0].detail, 'Source: .vscode/android-ide.local.json · gradleJavaHome');
});

test('候选按 Source 排序且非缺失目录读取错误不被吞掉', async () => {
  const f = fixture({ entries: ['zulu', 'adoptium'].map(name => ({ name, isDirectory: () => true })) });
  await f.api.selectGradleJavaHome();
  assert.equal(f.state.picks[0][0].label, 'Enter a JDK path manually');
  assert.equal(f.state.picks[0][0].detail, 'Source: Manual input');
  assert.equal(f.state.picks[0][1].label, 'adoptium');
  assert.equal(f.state.picks[0][2].label, 'zulu');
  assert.deepEqual([...f.state.picks[0].map(item => item.detail)], ['Source: Manual input', 'Source: C:\\Users\\tester\\.jdks', 'Source: C:\\Users\\tester\\.jdks']);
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
