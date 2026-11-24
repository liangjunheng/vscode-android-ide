/**
 * 功能点：不依赖 Java/Gradle 扩展的 Gradle JDK 设置及配置引导。
 * 受影响对象：清单自有键 android-ide.gradle.java.home、requireGradleJavaRuntime、初始化和菜单选择器。
 * 复现路径：Node>=22，加载真实配置模块，注入用户/工作区值、系统 JAVA_HOME、目录和 Java 文件状态。
 * 测试范围：键注册、显式值和环境默认值优先级、空值、非法设置和路径、当前首项、手选、取消、非缺失错误及无外部依赖。
 * 执行入口：node --test tests/gradle-java-home.test.js；npm run typecheck。
 * 预期结果：只有未配置时采用 JAVA_HOME；显式路径/默认值不可用时报告来源；用户确认新路径前不写入设置。
 * 判据：配置键、Java 路径、首项标记、幸存配置和错误均符合断言；纯桩测试不代替宿主验证。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');
const manifest = require('../package.json');
const settings = manifest.contributes.configuration.properties;

/**
 * 功能：执行实际 JDK 选择模块，用清单校验宿主写入的配置键。
 * 输入：受控的用户/工作区值、文件列表、选择及错误。
 * 输出：真实选择函数和记录到的提示、选择及保存调用。
 * 验证：node --test tests/gradle-java-home.test.js。
 */
function load(overrides = {}) {
  const state = { errors: [], picks: [], inputs: [], updates: [], filesChecked: [], inspected: undefined, ...overrides };
  const vscode = {
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    workspace: {
      getConfiguration: (...args) => {
        assert.deepEqual(args, ['android-ide.gradle']);
        return {
          inspect: key => { assert.equal(key, 'java.home'); assert.ok(Object.hasOwn(settings, `${args[0]}.${key}`)); return state.inspected; },
          update: async (key, value, target) => {
            assert.equal(`${args[0]}.${key}`, 'android-ide.gradle.java.home');
            assert.ok(Object.hasOwn(settings, `${args[0]}.${key}`), '只允许写入本扩展注册的设置');
            if (state.writeError) throw state.writeError;
            state.updates.push([key, value, target]);
          },
        };
      },
    },
    window: {
      showErrorMessage: () => assert.fail('JDK 诊断不得由设置模块弹出通知'),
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
    Error,
    process: { platform: 'win32', env: { JAVA_HOME: state.javaHome, PATH: 'C:\\ignored\\bin' } },
    require: id => {
      if (id === 'vscode') return vscode;
      if (id === 'node:path') return path.win32;
      if (id === 'node:fs') return { statSync: (file, options) => {
        assert.equal(options.throwIfNoEntry, false);
        state.filesChecked.push(file);
        return state.javaFile ? state.javaFile(file) : { isFile: () => true };
      } };
      if (id === 'node:fs/promises') return { readdir: state.readdir ?? (async () => []), stat: state.stat ?? (async () => ({ isDirectory: () => false })) };
      if (id === 'node:os') return { homedir: () => 'C:/Users/tester' };
      return require(id);
    },
  };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, context);
  return { state, ensure: () => module.exports.ensureGradleJavaHome(error => state.errors.push(error.message)), select: module.exports.selectGradleJavaHome,
    runtime: module.exports.requireGradleJavaRuntime, current: module.exports.currentGradleJavaHome, classify: module.exports.classifyGradleJdkError, JdkError: module.exports.GradleJdkError };
}

test('本扩展独立注册 Gradle JDK 键，不声明 Java 或 Gradle 扩展依赖', () => {
  assert.equal(settings['android-ide.gradle.java.home'].type, 'string');
  assert.equal(settings['android-ide.gradle.java.home'].scope, 'machine-overridable');
  assert.equal(settings['android-ide.gradle.java.home'].default, '');
  for (const key of ['java.import.gradle.java.home', 'android-ided-gradle.java.home', 'android-ide.jvmDebugger.javaHome']) assert.equal(Object.hasOwn(settings, key), false);
  assert.deepEqual(manifest.extensionDependencies, ['vadimcn.vscode-lldb']);
  assert.equal(manifest.extensionPack, undefined);
});

test('已存在显式 Gradle JDK 时不提示也不写入', async () => {
  const f = load({ inspected: { globalValue: 'C:/Java/jdk-17' } });
  await f.ensure();
  assert.deepEqual(f.state.errors, []);
  assert.deepEqual(f.state.picks, []);
  assert.deepEqual(f.state.updates, []);
});

test('未配置时直接使用宿主 JAVA_HOME，菜单标记系统默认且选中不写入', async () => {
  const home = 'C:\\Program Files\\System JDK';
  for (const inspected of [undefined, { globalValue: '   ' }, { globalValue: 'C:/Java/unused', workspaceValue: '' }]) {
    const f = load({ javaHome: home, inspected, choose: items => items[0] });
    await f.ensure();
    assert.deepEqual(f.state.errors, []);
    assert.deepEqual(f.state.picks, []);
    assert.equal(f.runtime().home, home);
    assert.equal(f.runtime().java, path.win32.join(home, 'bin', 'java.exe'));
    await f.select();
    const current = f.state.picks[0].items[0];
    assert.equal(current.label, `${home} (Current JDK)`);
    assert.equal(current.description, 'System default (JAVA_HOME)');
    assert.deepEqual(f.state.updates, []);
  }
});

test('运行时显式工作区值优先，非法值不得触发 JAVA_HOME 或 PATH 回落', async () => {
  const workspaceValue = 'D:/Java/explicit';
  const javaHome = 'C:/Java/valid-environment';
  const inspected = { workspaceValue, globalValue: 'C:/Java/user' };
  const f = load({ javaHome, inspected });
  assert.equal(f.runtime().java, path.win32.join(workspaceValue, 'bin', 'java.exe'));
  const missing = load({ javaHome, inspected, javaFile: file => file.includes('valid-environment') ? { isFile: () => true } : undefined });
  assert.throws(missing.runtime, /android-ide\.gradle\.java\.home.*not found/);
  await assert.rejects(missing.ensure(), /android-ide\.gradle\.java\.home.*not found/);
  assert.deepEqual(missing.state.filesChecked, Array(2).fill(path.win32.join(workspaceValue, 'bin', 'java.exe')));
  for (const bad of ['relative/jdk', '\\current-drive', 'C:/bad"path', 42, null]) {
    const conflicting = load({ javaHome, inspected: { workspaceValue: bad } });
    assert.throws(conflicting.runtime, /android-ide\.gradle\.java\.home.*(?:absolute|a string)/);
    assert.deepEqual(conflicting.state.filesChecked, []);
  }
  assert.throws(load({ javaHome: 'invalid' }).runtime, /JAVA_HOME.*absolute/);
  assert.throws(load().runtime, /Neither android-ide\.gradle\.java\.home nor JAVA_HOME/);
});

test('当前路径按宿主规则比较，非法类型可以从菜单修复', async () => {
  const f = load({ inspected: { globalValue: 'C:/Java/unused', workspaceValue: null }, choose: items => items.at(-1), input: 'C:/Java/repair' });
  assert.equal(f.current(), null);
  await assert.rejects(f.ensure(), /must be a string/);
  await f.select();
  assert.deepEqual(f.state.updates, [['java.home', 'C:/Java/repair', 2]]);
  const normalized = load({ inspected: { globalValue: 'C:/Java/jdk/../jdk/' } });
  assert.equal(normalized.current(), path.win32.resolve('C:/Java/jdk'));
});

// 功能点：仅标记确定的 JDK 故障，由构建面板决定是否显示编辑按钮。
// 受影响对象：classifyGradleJdkError、GradleJdkError 及构建错误快照。
// 复现路径：解析实际 Gradle 诊断、内置 JAR 加载错误和普通任务失败。
// 测试范围：错误类型、完整原文、原始原因、禁止通知和自动打开设置。
// 执行入口：node --test tests/gradle-java-home.test.js。
// 预期结果：仅明确的诊断被标为 JDK 错误，其他错误原样返回。
// 判据：类型、消息、原始原因和零界面副作用符合断言。
test('only confirmed JVM failures are marked for the Device Tools status row', () => {
  const f = load();
  const diagnostics = [
    new Error('Command failed (1): Gradle requires JVM 17 or later to run. Your build is currently configured to use JVM 11.'),
    new Error('GradleConnectionException: Model failed\nCaused by: UnsupportedJavaRuntimeException: Unsupported Java VM'),
    new Error('Gradle Tooling API server exited (1): Error: LinkageError\n\tjava.lang.UnsupportedClassVersionError: android/tools/gradle/GradleToolingServer has been compiled by a more recent version'),
    new Error('Android Gradle plugin requires Java 17 to run. [untrusted](command:other.command)'),
  ];
  for (const original of diagnostics) {
    const tagged = f.classify(original);
    assert.ok(tagged instanceof f.JdkError);
    assert.equal(tagged.cause, original);
    assert.equal(tagged.message, original.message);
  }
  const ordinary = new Error('Task failed: unsupported class file major version in app code');
  assert.equal(f.classify(ordinary), ordinary);
  assert.deepEqual(f.state.errors, []);
  assert.deepEqual(f.state.picks, []);
});

test('手动输入无法定位 Java 时保留原配置', async () => {
  const f = load({ choose: items => items.at(-1), input: 'C:/not-a-jdk', javaFile: () => undefined });
  await assert.rejects(f.select(), /android-ide\.gradle\.java\.home.*not found/);
  assert.deepEqual(f.state.updates, []);
});

test('缺失配置时列出 .jdks 一级目录并按名称排序', async () => {
  const f = load({
    readdir: async directory => {
      assert.equal(directory, path.win32.join('C:/Users/tester', '.jdks'));
      return [{ name: 'zulu-17', isDirectory: () => true }, { name: 'not-a-jdk', isDirectory: () => false }, { name: 'temurin-21', isDirectory: () => true }];
    },
  });
  f.state.pick = undefined;
  await f.ensure();
  assert.deepEqual(f.state.errors, ['Neither android-ide.gradle.java.home nor JAVA_HOME is set. Select a JDK in Gradle Setting.']);
  assert.equal(JSON.stringify(f.state.picks[0].items.map(item => [item.label, item.javaHome])), JSON.stringify([
    ['temurin-21', path.win32.join('C:/Users/tester/.jdks', 'temurin-21')],
    ['zulu-17', path.win32.join('C:/Users/tester/.jdks', 'zulu-17')],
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
  assert.deepEqual(f.state.updates, [['java.home', path.win32.join('C:/Users/tester/.jdks', 'temurin-21'), 2]]);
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
  assert.equal(f.state.picks[0].items[0].javaHome, path.win32.join('C:/Users/tester/.jdks', 'temurin-21.jdk', 'Contents', 'Home'));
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

test('缺失设置诊断交给面板后直接打开选择器，不等待通知', async () => {
  const f = load();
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
