/**
 * 功能点：Gradle/JVM 项目本机 JDK 配置、默认环境与菜单保存。
 * 受影响对象：android-compiler/gradleJavaHome.ts、GradleJdkError 与项目路径保存边界。
 * 复现路径：Node>=22，内存加载真实模块，模拟设置及缺失 JDK 引导；注入项目配置、JAVA_HOME、扫描目录、release 文件，以及文件夹选择或取消结果。
 * 测试范围：当前项及扫描项的版本描述、版本缺失或读取失败、浏览项顺序、文件夹对话框参数、普通路径和 macOS bundle 校验与保存，及项目隔离、失焦选项和运行时错误回归。
 * 执行入口：node --test tests/gradle-java-home.test.js。
 * 预期结果：可读取的版本仅出现在实际 JDK 项，无版本不猜测且不阻断选择；菜单不包含手动输入项，有当前项时浏览排第二，否则排第一；取消不写入，合法目录保存后置顶。
 * 判据：顺序、无手动输入项、标签、版本原文、来源、对话框参数、精确读写路径及错误匹配断言；不执行 Java，原生文件对话框和图标渲染不在模拟测试范围。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/** 功能：加载真实 JDK 模块并隔离宿主；输入候选和错误；输出 API 与只读/保存账本；验证：本文件。 */
function fixture(options = {}) {
  const state = { project: 'C:/project', local: new Map(), histories: new Map(), saves: [], historySaves: [], historyRemovals: [], picks: [], errors: [], entries: [],
    releases: new Map([['C:/system-jdk/release', 'JAVA_VERSION="17.0.19"\n'], ['C:/Users/tester/.jdks/zulu/release', 'JAVA_VERSION="21.0.6"\n']]),
    releaseReads: [], dialogs: [], bundleHomes: new Set(), warnings: [], ...options };
  const module = { exports: {} };
  const vscode = { Uri: { file: fsPath => ({ fsPath }) }, window: {
    async showQuickPick(items, options) { assert.equal(options.ignoreFocusOut, false); state.picks.push(items); return state.choose?.(items); },
    async showInputBox(options) { assert.equal(options.ignoreFocusOut, false); return state.input; },
    // 功能：记录文件夹对话框参数；输入选择或取消状态；输出模拟 URI 或取消结果；验证：本文件浏览用例。
    async showOpenDialog(options) { state.dialogs.push(options); return state.browse === undefined ? undefined : [{ fsPath: state.browse }]; },
  }, workspace: { getConfiguration() { assert.fail('禁止读取旧 VS Code JDK 设置'); } } };
  vm.runInNewContext(transformSync(fs.readFileSync(path.join(__dirname, '../src/android-compiler/gradleJavaHome.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, Error, console: { warn: (...args) => state.warnings.push(args) },
    process: { platform: 'win32', env: { JAVA_HOME: state.javaHome } },
    require(id) {
      if (id === 'vscode') return vscode;
      if (id === 'node:path') return path.win32;
      if (id === 'node:os') return { homedir: () => 'C:/Users/tester' };
      if (id === 'node:fs') return { statSync(filename) { state.lastJava = filename; if (state.statError) throw state.statError; return state.missing || state.missingJava?.has(filename) ? undefined : { isFile: () => true }; } };
      if (id === 'node:fs/promises') return {
        async readdir() { if (state.readError) throw state.readError; return state.entries; },
        // 功能：模拟 bundle 内部目录状态；输入 Contents/Home 路径；输出目录存在与否；验证：本文件 bundle 用例。
        async stat(filename) { return { isDirectory: () => state.bundleHomes.has(filename) }; },
        // 功能：记录 release 文件读取并返回模拟元数据；输入路径和编码；输出内容或原始错误；验证：本文件版本与错误用例。
        async readFile(filename, encoding) {
          assert.equal(encoding, 'utf8');
          state.releaseReads.push(filename);
          const content = state.releases.get(filename.replaceAll('\\', '/'));
          if (content === undefined) throw Object.assign(new Error('missing release'), { code: 'ENOENT' });
          if (content instanceof Error) throw content;
          return content;
        },
      };
      if (id === '../projectLocalConfig') return {
        projectLocalRoot: root => root ?? state.project,
        selectProjectLocalRoot: async root => state.cancelProject ? undefined : root ?? state.project,
        readProjectLocalConfig: root => ({ gradleJdkHome: state.local.get(root ?? state.project), gradleJdkHomeHistory: state.histories.get(root ?? state.project) ?? [] }),
        async saveProjectLocalPath(root, key, value) { if (state.writeError) throw state.writeError; state.saves.push([root, key, value]); state.local.set(root, value); },
        async saveProjectLocalHistory(root, key, value) { if (state.writeError) throw state.writeError; state.historySaves.push([root, key, value]); const history = state.histories.get(root) ?? []; if (!history.includes(value)) history.push(value); state.histories.set(root, history); },
        async removeProjectLocalHistory(root, key, value) { state.historyRemovals.push([root, key, value]); state.histories.set(root, (state.histories.get(root) ?? []).filter(item => item !== value)); },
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

test('当前项置顶，浏览紧随其后，路径项显示版本而非说明或目录', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk', entries: [{ name: 'zulu', isDirectory: () => true }] });
  await f.api.selectGradleJavaHome('C:/chosen');
  const [current, browse, discovered] = f.state.picks[0];
  assert.equal(browse.label, 'Browse for a JDK folder');
  assert.equal(browse.description, undefined);
  assert.equal(browse.detail, 'Source: Folder picker');
  assert.equal(current.label, '$(target) C:/system-jdk');
  assert.equal(current.description, '17.0.19');
  assert.equal(current.detail, 'Source: JAVA_HOME');
  assert.equal(discovered.label, 'zulu');
  assert.equal(discovered.description, '21.0.6');
  assert.equal(discovered.detail, 'Source: C:\\Users\\tester\\.jdks');
  assert.deepEqual(f.state.releaseReads, ['C:\\system-jdk\\release', 'C:\\Users\\tester\\.jdks\\zulu\\release']);
  f.state.choose = items => items[1];
  f.state.browse = undefined;
  await f.api.selectGradleJavaHome('C:/chosen');
  assert.deepEqual(f.state.saves, []);
  f.state.browse = 'D:/Java/jdk-21';
  f.state.releases.set('D:/Java/jdk-21/release', 'JAVA_VERSION="21.0.6"\n');
  await f.api.selectGradleJavaHome('C:/chosen');
  assert.deepEqual(f.state.saves, [['C:/chosen', 'gradleJdkHome', 'D:\\Java\\jdk-21']]);
  f.state.choose = undefined;
  await f.api.selectGradleJavaHome('C:/chosen');
  const updated = f.state.picks.at(-1)[0];
  assert.equal(updated.label, '$(target) D:\\Java\\jdk-21');
  assert.equal(updated.description, '21.0.6');
  assert.equal(updated.detail, 'Source: .vscode/android-ide.local.json · gradleJdkHome');
  assert.equal(f.state.saves.length, 1);
});

test('缺失 JDK 引导选择，缺失根或项目选择取消均不保存', async () => {
  const f = fixture();
  await f.api.ensureGradleJavaHome(error => f.state.errors.push(error.message));
  assert.match(f.state.errors[0], /gradleJdkHome.*JAVA_HOME/);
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
  f.state.statError = undefined; f.state.choose = items => items[1]; f.state.browse = 'C:/new'; f.state.writeError = new Error('read-only');
  await assert.rejects(f.api.selectGradleJavaHome(), /read-only/);
});

test('失效项目 JDK 不标记当前，也不回落到 JAVA_HOME', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.local.set('C:/project', 'C:/missing');
  f.state.missing = true;
  await f.api.selectGradleJavaHome('C:/project');
  assert.equal(f.state.picks[0][0].label, 'Browse for a JDK folder');
  assert.equal(f.state.picks[0].some(item => item.label.startsWith('$(target) ')), false);
});

test('有效项目 JDK 优先于 JAVA_HOME 并标记实际使用路径', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.local.set('C:/project', 'C:/project-jdk');
  await f.api.selectGradleJavaHome('C:/project');
  assert.equal(f.state.picks[0][0].label, '$(target) C:/project-jdk');
  assert.equal(f.state.picks[0][0].detail, 'Source: .vscode/android-ide.local.json · gradleJdkHome');
});

test('无当前项时浏览排前，候选按名称排序且扫描目录的权限错误继续抛出', async () => {
  const f = fixture({ entries: ['zulu', 'adoptium'].map(name => ({ name, isDirectory: () => true })) });
  await f.api.selectGradleJavaHome();
  assert.equal(f.state.picks[0][0].label, 'Browse for a JDK folder');
  assert.equal(f.state.picks[0][0].detail, 'Source: Folder picker');
  assert.equal(f.state.picks[0][1].label, 'adoptium');
  assert.equal(f.state.picks[0][2].label, 'zulu');
  assert.deepEqual([...f.state.picks[0].map(item => item.detail)], ['Source: Folder picker', 'Source: C:\\Users\\tester\\.jdks', 'Source: C:\\Users\\tester\\.jdks']);
  f.state.readError = Object.assign(new Error('directory denied'), { code: 'EACCES' });
  await assert.rejects(f.api.selectGradleJavaHome(), /directory denied/);
});

test('浏览 JDK 文件夹取消不保存，选择后复用现有校验和保存', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  f.state.choose = items => items.find(item => item.action === 'browse');
  await f.api.selectGradleJavaHome('C:/project');
  assert.equal(f.state.dialogs[0].canSelectFiles, false);
  assert.equal(f.state.dialogs[0].canSelectFolders, true);
  assert.equal(f.state.dialogs[0].canSelectMany, false);
  assert.equal(f.state.dialogs[0].defaultUri.fsPath, 'C:/system-jdk');
  assert.deepEqual(f.state.saves, []);
  f.state.browse = 'D:/Invalid';
  f.state.missingJava = new Set(['D:\\Invalid\\bin\\java.exe']);
  await assert.rejects(f.api.selectGradleJavaHome('C:/project'), /java\.exe was not found/);
  assert.deepEqual(f.state.saves, []);
  f.state.browse = 'D:/Java/jdk-21';
  f.state.releases.set('D:/Java/jdk-21/release', 'JAVA_VERSION="21.0.6"\n');
  await f.api.selectGradleJavaHome('C:/project');
  assert.deepEqual(f.state.saves, [['C:/project', 'gradleJdkHome', 'D:\\Java\\jdk-21']]);
  f.state.choose = undefined;
  await f.api.selectGradleJavaHome('C:/project');
  assert.equal(f.state.picks.at(-1)[0].label, '$(target) D:\\Java\\jdk-21');
  assert.equal(f.state.picks.at(-1)[0].description, '21.0.6');
});

test('缺失 JDK 引导允许浏览 bundle 并保存实际 Home，扫描项也从 Home 读取版本', async () => {
  const bundle = 'C:\\Users\\tester\\.jdks\\Custom.jdk';
  const home = bundle + '\\Contents\\Home';
  const f = fixture({ entries: [{ name: 'Custom.jdk', isDirectory: () => true }], bundleHomes: new Set([home]), browse: bundle });
  f.state.releases.set(home.replaceAll('\\', '/') + '/release', 'IMPLEMENTOR="Vendor"\r\nJAVA_VERSION="26-ea+7"\r\n');
  f.state.choose = items => items[0];
  await f.api.ensureGradleJavaHome(error => f.state.errors.push(error.message));
  assert.equal(f.state.errors.length, 1);
  assert.equal(f.state.dialogs[0].defaultUri, undefined);
  assert.equal(f.state.picks[0][1].description, '26-ea+7');
  assert.deepEqual(f.state.releaseReads, [home + '\\release']);
  assert.deepEqual(f.state.saves, [['C:/project', 'gradleJdkHome', home]]);
});

test('JDK 历史可再次选择并可删除，删除不改变当前路径', async () => {
  const f = fixture({ javaHome: 'C:/system-jdk' });
  const history = 'D:/Java/jdk-history';
  f.state.histories.set('C:/project', [history]);
  f.state.releases.set(history + '/release', 'JAVA_VERSION="21.0.6"\n');
  f.state.choose = items => items.find(item => item.javaHome === history);
  await f.api.selectGradleJavaHome('C:/project');
  assert.deepEqual(f.state.saves, [['C:/project', 'gradleJdkHome', 'D:\\Java\\jdk-history']]);
  assert.deepEqual(f.state.historySaves, []);
  f.state.choose = (() => {
    let step = 0;
    return items => step++ === 0 ? items.find(item => item.action === 'removeHistory') : step === 2 ? items.find(item => item.historyPath === history) : undefined;
  })();
  f.state.local.set('C:/project', 'C:/system-jdk');
  await f.api.selectGradleJavaHome('C:/project');
  assert.deepEqual(f.state.historyRemovals, [['C:/project', 'gradleJdkHomeHistory', history]]);
  assert.equal(f.state.local.get('C:/project'), 'C:/system-jdk');
  assert.deepEqual(f.state.histories.get('C:/project'), []);
});

test('版本缺失、格式不符或读取失败时不猜测且不阻断候选', async () => {
  const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
  const f = fixture({ javaHome: 'C:/system-jdk', entries: ['denied', 'jdk-24', 'no-version', 'zulu'].map(name => ({ name, isDirectory: () => true })) });
  f.state.releases.set('C:/Users/tester/.jdks/denied/release', denied);
  f.state.releases.set('C:/Users/tester/.jdks/no-version/release', 'JAVA_RUNTIME_VERSION="25.0.1"\n');
  await f.api.selectGradleJavaHome('C:/project');
  const [current, , ...discovered] = f.state.picks[0];
  assert.equal(current.description, '17.0.19');
  assert.deepEqual(discovered.map(item => [item.label, item.description]), [
    ['denied', undefined], ['jdk-24', undefined], ['no-version', undefined], ['zulu', '21.0.6'],
  ]);
  assert.equal(f.state.warnings.length, 1);
  assert.match(f.state.warnings[0][0], /^W: .*denied\\release$/);
  assert.equal(f.state.warnings[0][1], denied);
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
