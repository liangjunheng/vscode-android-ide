/**
 * 功能点：SDK 弹窗来源全集、去重、当前标记及确认保存。
 * 受影响对象：selectAndroidSdkRoot、通用运行时的 SDK 自动发现及项目路径保存边界。
 * 复现路径：Node>=22，内存加载真实选择器和运行时发现模块，模拟打开 Android SDK Setting，注入项目配置、环境/标准目录、仅 sdk.dir 候选及菜单选择。
 * 测试范围：运行时自动结果、失效手动路径不标记且不回落、当前项置顶及图标、来源排序及合并、浏览/输入、失焦选项、取消和确认保存。
 * 执行入口：node --test tests/android-sdk-setting.test.js。
 * 预期结果：只有确认有效路径才保存，重新打开时标记新路径；不调用设备或修改宿主环境。
 * 判据：顺序、标签、失焦配置、保存参数与错误逐项匹配；原生鼠标和图标渲染不在模拟测试范围。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/** 功能：隔离目录和菜单加载真实选择器；输入候选状态；输出列表与保存账本；验证：本文件。 */
function fixture() {
  const root = path.resolve('sdk-project'), home = path.resolve('sdk-home'), localApp = path.resolve('sdk-local');
  const manual = path.resolve('manual-sdk'), envSdk = path.resolve('environment-sdk');
  const state = { root, home, localApp, manual, envSdk, sdkPath: manual, saves: [], directories: new Set(), properties: '', cancelled: false };
  for (const value of [manual, envSdk, path.join(home, 'Library/Android/sdk'), path.join(home, 'Android/Sdk'), path.join(localApp, 'Android/Sdk')]) {
    state.directories.add(value); state.directories.add(path.join(value, 'platform-tools'));
  }
  const module = { exports: {} };
  const runtime = { exports: {} };
  const processMock = { platform: process.platform, env: { ANDROID_HOME: envSdk, ANDROID_SDK_ROOT: envSdk, LOCALAPPDATA: localApp } };
  const disk = {
    statSync(filename) { if (!state.directories.has(filename)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return { isDirectory: () => true }; },
    readFileSync(filename) { assert.equal(filename, path.join(root, 'local.properties')); return state.properties; },
  };
  const runtimeSource = fs.readFileSync(path.join(__dirname, '../src/runtimeContext.ts'), 'utf8');
  vm.runInNewContext(transformSync(runtimeSource, { loader: 'ts', format: 'cjs' }).code, {
    module: runtime, exports: runtime.exports, process: processMock,
    require: id => id === 'node:fs' ? disk : id === 'node:os' ? { homedir: () => home } : require(id),
  });
  const source = fs.readFileSync(path.join(__dirname, '../src/androidSdkSetting.ts'), 'utf8');
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, process: processMock,
    require(id) {
      if (id === 'node:path') return path;
      if (id === 'node:fs') return disk;
      if (id === './runtimeContext') return runtime.exports;
      if (id === 'vscode') return { Uri: { file: fsPath => ({ fsPath }) }, window: {
        async showQuickPick(items, options) { assert.equal(options.ignoreFocusOut, false); state.items = items; return state.choose?.(items); },
        async showOpenDialog() { return state.browse ? [{ fsPath: state.browse }] : undefined; },
        async showInputBox(options) { assert.equal(options.ignoreFocusOut, false); return state.input; },
      } };
      if (id === './projectLocalConfig') return {
        selectProjectLocalRoot: async selected => { assert.equal(selected, root); return state.cancelled ? undefined : root; },
        readProjectLocalConfig: selected => { assert.equal(selected, root); return { sdkPath: state.sdkPath }; },
        async saveProjectLocalPath(root, key, value) { state.saves.push([root, key, value]); state.sdkPath = value; },
      };
      throw new Error('未声明依赖：' + id);
    },
  });
  return { state, open: () => module.exports.selectAndroidSdkRoot(root) };
}

test('当前路径带靶子置顶，手动输入排第二，每个选项的详情标明来源', async () => {
  const f = fixture(), s = f.state;
  const nativeSdk = path.join(s.root, 'native-sdk'); s.directories.add(nativeSdk);
  s.properties = 'sdk.dir=native-sdk\n';
  await f.open();
  assert.equal(s.items[0].label, `$(target) ${s.manual}`);
  assert.equal(s.items[0].description, 'Current active path');
  assert.equal(s.items[0].detail, 'Source: Project sdkPath');
  assert.equal(s.items[1].action, 'input');
  assert.equal(s.items[1].detail, 'Source: Manual input');
  const env = s.items.filter(item => item.sdkPath === s.envSdk);
  assert.equal(env.length, 1); assert.equal(env[0].label, s.envSdk);
  assert.equal(env[0].detail, 'Source: ANDROID_HOME · ANDROID_SDK_ROOT');
  for (const source of ['macOS standard directory', 'Linux standard directory', 'Windows standard directory', 'local.properties: sdk.dir (Native)']) assert.ok(s.items.some(item => item.detail === `Source: ${source}`));
  const browse = s.items.find(item => item.action === 'browse');
  assert.equal(browse.detail, 'Source: Folder picker');
  assert.equal(s.items.filter(item => item.label.startsWith('$(target) ')).length, 1);
  const sources = s.items.slice(2).map(item => item.detail);
  assert.equal(sources.join('\n'), [...sources].sort((left, right) => left.localeCompare(right)).join('\n'));
  assert.deepEqual(s.saves, []);
});

test('只有 sdk.dir 候选时不标记为当前，手动输入排在首项', async () => {
  const f = fixture(), s = f.state;
  s.sdkPath = undefined;
  const nativeSdk = path.join(s.root, 'native-sdk');
  s.directories = new Set([nativeSdk]);
  s.properties = 'sdk.dir=native-sdk\n';
  await f.open();
  assert.equal(s.items[0].action, 'input');
  const native = s.items.find(item => item.sdkPath === nativeSdk);
  assert.equal(native.label, nativeSdk);
  assert.equal(native.detail, 'Source: local.properties: sdk.dir (Native)');
  const sources = s.items.slice(1).map(item => item.detail);
  assert.equal(sources.join('\n'), [...sources].sort((left, right) => left.localeCompare(right)).join('\n'));
  assert.deepEqual(s.saves, []);
});

test('未配置时标记自动发现路径，确认当前项才保存原始目录', async () => {
  const f = fixture(), s = f.state; s.sdkPath = undefined;
  await f.open();
  assert.equal(s.items[0].label, `$(target) ${s.envSdk}`);
  assert.equal(s.items[0].description, 'Current active path');
  assert.equal(s.items[0].detail, 'Source: ANDROID_HOME · ANDROID_SDK_ROOT');
  const sources = s.items.slice(2).map(item => item.detail);
  assert.equal(sources.join('\n'), [...sources].sort((left, right) => left.localeCompare(right)).join('\n'));
  assert.deepEqual(s.saves, []);
  s.choose = items => items[0]; await f.open();
  assert.deepEqual(s.saves, [[s.root, 'sdkPath', s.envSdk]]);
});

test('环境候选缺失时，标记运行时实际选用的标准目录', async () => {
  const f = fixture(), s = f.state;
  s.sdkPath = undefined;
  s.directories.delete(s.envSdk);
  s.directories.delete(path.join(s.home, 'Library/Android/sdk'));
  const active = path.join(s.home, 'Android/Sdk');
  await f.open();
  assert.equal(s.items[0].label, `$(target) ${active}`);
  assert.equal(s.items[0].detail, 'Source: Linux standard directory');
  assert.equal(s.items[1].action, 'input');
  assert.deepEqual(s.saves, []);
});

test('失效的手动路径可见但不是当前路径，不把自动候选标为当前', async () => {
  const f = fixture(), s = f.state;
  s.directories.delete(s.manual);
  await f.open();
  assert.equal(s.items[0].action, 'input');
  assert.equal(s.items.find(item => item.sdkPath === s.manual).detail, 'Source: Project sdkPath');
  assert.equal(s.items.some(item => item.label.startsWith('$(target) ')), false);
  assert.deepEqual(s.saves, []);
});

for (const action of ['browse', 'input']) test('手动' + action + '取消零写且确认有效目录才保存', async () => {
  const f = fixture(), s = f.state; s.choose = items => items.find(item => item.action === action);
  await f.open(); assert.deepEqual(s.saves, []);
  if (action === 'browse') s.browse = s.envSdk; else s.input = '  ' + s.envSdk + '  ';
  await f.open(); assert.deepEqual(s.saves, [[s.root, 'sdkPath', s.envSdk]]);
  const choose = s.choose;
  s.choose = undefined;
  await f.open();
  assert.equal(s.items[0].label, `$(target) ${s.envSdk}`);
  assert.equal(s.items.filter(item => item.description === 'Current active path').length, 1);
  assert.equal(s.items.find(item => item.sdkPath === s.manual), undefined);
  s.choose = choose;
  if (action === 'browse') s.browse = path.resolve('not-sdk'); else s.input = path.resolve('not-sdk');
  await assert.rejects(f.open(), /Invalid Android SDK/); assert.equal(s.saves.length, 1);
});
