/**
 * 功能点：Gradle Java Home 缺失时的初始化配置引导。
 * 受影响对象：ensureGradleJavaHome、selectGradleJavaHome、.jdks 候选发现、Quick Pick、手动路径输入和配置层写入。
 * 复现路径：Node>=22，使用隔离 VS Code 配置与文件系统桩，分别模拟已有配置、覆盖层空值、自动候选、macOS bundle、手动输入、取消和目录读取异常。
 * 测试范围：已配置不提示、配置优先级、当前路径首项、候选排序、手动输入去空白、交互取消、非 ENOENT 错误传播。
 * 执行入口：node --test tests/gradle-java-home.test.js；npm run typecheck。
 * 预期结果：只有缺失配置才提示；选择或输入有效文本后写入最高优先级配置层；取消不写入；真实读取错误不被吞掉。
 * 判据：所有场景断言通过且无未处理 Promise 拒绝即为成功。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(overrides = {}) {
  const state = { errors: [], picks: [], inputs: [], updates: [], inspected: undefined, ...overrides };
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
      getConfiguration: (...args) => {
        assert.deepEqual(args, ['java.import.gradle']);
        return {
          inspect: key => { assert.equal(key, 'java.home'); return state.inspected; },
          update: async (...args) => { if (state.writeError) throw state.writeError; state.updates.push(args); },
        };
      },
    },
    window: {
      showErrorMessage: message => { state.errors.push(message); return state.notification ?? Promise.resolve(); },
      showQuickPick: async (items, options) => {
        state.picks.push({ items, options });
        return state.choose ? state.choose(items) : state.pick;
      },
      showInputBox: async options => {
        state.inputs.push(options);
        return state.input;
      },
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/gradleJavaHome.ts'), 'utf8');
  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    require: id => {
      if (id === 'vscode') return vscode;
      if (id === 'node:fs/promises') return { readdir: state.readdir ?? (async () => []), stat: state.stat ?? (async () => ({ isDirectory: () => false })) };
      if (id === 'node:os') return { homedir: () => 'C:/Users/tester' };
      return require(id);
    },
  };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, context);
  return { state, ensure: module.exports.ensureGradleJavaHome, select: module.exports.selectGradleJavaHome };
}

test('已存在显式 Gradle JDK 时不提示也不写入', async () => {
  const f = load({ inspected: { globalValue: 'C:/Java/jdk-17' } });
  await f.ensure();
  assert.deepEqual(f.state.errors, []);
  assert.deepEqual(f.state.picks, []);
  assert.deepEqual(f.state.updates, []);
});

test('缺失配置时列出 .jdks 一级目录并按名称排序', async () => {
  const f = load({
    readdir: async directory => {
      assert.equal(directory, path.join('C:/Users/tester', '.jdks'));
      return [{ name: 'zulu-17', isDirectory: () => true }, { name: 'not-a-jdk', isDirectory: () => false }, { name: 'temurin-21', isDirectory: () => true }];
    },
  });
  f.state.pick = undefined;
  await f.ensure();
  assert.deepEqual(f.state.errors, ['java.import.gradle.java.home is not configured. Please configure the JDK used by Gradle.']);
  assert.equal(JSON.stringify(f.state.picks[0].items.map(item => [item.label, item.javaHome])), JSON.stringify([
    ['temurin-21', path.join('C:/Users/tester/.jdks', 'temurin-21')],
    ['zulu-17', path.join('C:/Users/tester/.jdks', 'zulu-17')],
    ['Enter a JDK path manually', undefined],
  ]));
  assert.equal(f.state.picks[0].options.title, 'Select the JDK for Gradle');
  assert.deepEqual(f.state.updates, []);
});

test('选择 .jdks 候选后写入全局 Gradle JDK 配置', async () => {
  const f = load({
    readdir: async () => [{ name: 'temurin-21', isDirectory: () => true }],
  });
  f.state.pick = { label: 'temurin-21', javaHome: 'C:/Users/tester/.jdks/temurin-21' };
  await f.ensure();
  assert.deepEqual(f.state.updates, [['java.home', 'C:/Users/tester/.jdks/temurin-21', 1]]);
});

test('最高优先级空工作区值触发提示并写回工作区', async () => {
  const f = load({
    inspected: { globalValue: 'C:/Java/global', workspaceValue: '' },
    readdir: async () => [],
  });
  f.state.pick = { label: 'temurin-21', javaHome: 'C:/Users/tester/.jdks/temurin-21' };
  await f.ensure();
  assert.equal(f.state.errors.length, 1);
  assert.deepEqual(f.state.updates, [['java.home', 'C:/Users/tester/.jdks/temurin-21', 2]]);
});

test('菜单选择器首项显示当前工作区 JDK 并标识当前路径', async () => {
  const current = 'D:/Java/current-jdk';
  const f = load({ inspected: { globalValue: 'C:/Java/global', workspaceValue: current },
    readdir: async () => [{ name: 'temurin-21', isDirectory: () => true }] });
  await f.select();
  assert.equal(f.state.picks[0].items[0].label, `${current} (Current JDK)`);
  assert.equal(f.state.picks[0].items[0].javaHome, current);
  assert.equal(f.state.picks[0].items[0].description, 'Currently selected Gradle JDK');
  assert.equal(f.state.picks[0].items[1].label, 'temurin-21');
  assert.deepEqual(f.state.errors, []);
  assert.deepEqual(f.state.updates, []);
});

test('菜单选择新 JDK 写回已有工作区配置', async () => {
  const f = load({ inspected: { workspaceValue: 'D:/Java/current' },
    readdir: async () => [{ name: 'temurin-21', isDirectory: () => true }], choose: items => items[1] });
  await f.select();
  assert.deepEqual(f.state.updates, [['java.home', path.join('C:/Users/tester/.jdks', 'temurin-21'), 2]]);
});

test('默认路径不算用户配置且缺失时菜单仍允许手动输入', async () => {
  const f = load({ inspected: { defaultValue: 'C:/Java/default' }, choose: items => items.at(-1), input: 'D:/Java/manual' });
  await f.ensure();
  assert.equal(f.state.errors.length, 1);
  assert.deepEqual(f.state.updates, [['java.home', 'D:/Java/manual', 1]]);
});

test('用户级当前路径不在 .jdks 中时仍作为菜单首项', async () => {
  const f = load({ inspected: { globalValue: 'D:/External/JDK' } });
  await f.select();
  assert.equal(f.state.picks[0].items[0].javaHome, 'D:/External/JDK');
  assert.equal(f.state.picks[0].items[0].label, 'D:/External/JDK (Current JDK)');
});

test('配置写入失败向命令入口传播', async () => {
  const f = load({ writeError: new Error('read-only settings'), choose: items => items.at(-1), input: 'D:/Java/manual' });
  await assert.rejects(f.select(), /read-only settings/);
});

test('macOS JDK bundle 候选使用 Contents/Home', async () => {
  const f = load({
    readdir: async () => [{ name: 'temurin-21.jdk', isDirectory: () => true }],
    stat: async directory => ({ isDirectory: () => directory.endsWith('Contents\\Home') || directory.endsWith('Contents/Home') }),
  });
  f.state.pick = undefined;
  await f.ensure();
  assert.equal(f.state.picks[0].items[0].javaHome, path.join('C:/Users/tester/.jdks', 'temurin-21.jdk', 'Contents', 'Home'));
});

test('选择手动输入后去除空白并写入地址', async () => {
  const f = load({ readdir: async () => [] });
  f.state.pick = { label: 'Enter a JDK path manually' };
  f.state.input = '  D:/Java/jdk-17  ';
  await f.ensure();
  assert.equal(f.state.inputs.length, 1);
  assert.equal(f.state.inputs[0].title, 'Enter a JDK path');
  assert.deepEqual(f.state.updates, [['java.home', 'D:/Java/jdk-17', 1]]);
});

test('取消选择或 .jdks 不存在时不写入配置', async () => {
  const f = load({ readdir: async () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; } });
  await f.ensure();
  assert.deepEqual(f.state.updates, []);
  assert.equal(f.state.picks[0].items.at(-1).label, 'Enter a JDK path manually');
});

test('取消手动输入或输入空白时不写入配置', async () => {
  const f = load({ readdir: async () => [] });
  f.state.pick = { label: 'Enter a JDK path manually' };
  for (const input of [undefined, '   ']) {
    f.state.input = input;
    await f.ensure();
    assert.deepEqual(f.state.updates, []);
  }
});

test('错误通知未关闭时选择器仍立即打开', async () => {
  const f = load({ notification: new Promise(() => {}) });
  await f.ensure();
  assert.equal(f.state.picks.length, 1);
});

test('菜单未配置当前路径时不插入当前 JDK 项', async () => {
  const f = load();
  await f.select();
  assert.equal(f.state.picks[0].items.length, 1);
  assert.equal(f.state.picks[0].items[0].label, 'Enter a JDK path manually');
  assert.deepEqual(f.state.errors, []);
});

test('读取 .jdks 发生非 ENOENT 错误时向激活入口传播', async () => {
  const f = load({ readdir: async () => { const error = new Error('permission denied'); error.code = 'EACCES'; throw error; } });
  await assert.rejects(f.ensure(), /permission denied/);
  assert.deepEqual(f.state.updates, []);
});
