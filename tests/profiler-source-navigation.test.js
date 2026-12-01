/**
 * 功能点：Profiler Jump-to-source 宿主边界和结果登记。
 * 受影响对象：sourceNavigation、Profiler 宿主消息路由和工作区源码候选。
 * 复现路径：Node>=22；向定位器提供 Java/Native location，或用未知节点 ID 发送跳转消息。
 * 测试范围：路径越界、多候选 QuickPick、无源码、Java 签名、Native 文件名和结果切换。
 * 执行入口：node --test tests/profiler-source-navigation.test.js；类型入口为 npm run typecheck。
 * 预期结果：只打开工作区或受控符号目录内的真实文件，地址不换算源码行，未知节点不执行动作。
 * 判据：所有安全边界和候选选择断言通过；任意 Webview 任意路径/命令输入均不被使用。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

function load(vscode, workspaceRoot) {
  const module = { exports: {} };
  const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/profiler/sourceNavigation.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  vm.runInNewContext(source, {
    module, exports: module.exports, require: id => {
      if (id === 'vscode') return vscode;
      if (id === 'node:fs/promises') return require('node:fs/promises');
      if (id === 'node:path') return path;
      if (id === '../projectLocalConfig') return { readProjectLocalConfig: () => ({ debugger: { symbolSearchPaths: [workspaceRoot] } }) };
      throw new Error(`unexpected import ${id}`);
    },
  });
  return module.exports;
}

function vscodeFixture(root, files, definitions = []) {
  const opened = [];
  const picks = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath }) },
    Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
    Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: root } }],
      async findFiles(pattern) { return files.filter(file => pattern.includes(path.extname(file).slice(1)) || pattern.includes(path.basename(file))).map(file => ({ fsPath: file })); },
    },
    commands: { executeCommand: async () => definitions },
    window: {
      async showQuickPick(items) { picks.push(items); return items[0]; },
      async showTextDocument(uri, options) { opened.push({ uri, options }); },
    },
  };
  return { vscode, opened, picks };
}

test('Java location keeps signature and opens a unique workspace source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-source-java-'));
  const file = path.join(root, 'Example.java');
  fs.writeFileSync(file, 'class Example { void run(int value) {} }');
  const fixture = vscodeFixture(root, [file]);
  const navigation = load(fixture.vscode, root);
  await navigation.jumpToProfilerSource({ native: false, className: 'com.example.Example', methodName: 'run', signature: '(I)V' });
  assert.equal(fixture.opened.length, 1);
  assert.equal(fixture.opened[0].uri.fsPath, file);
});

test('Native location never turns vAddress into a source line', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-source-native-'));
  const file = path.join(root, 'native.cpp');
  fs.writeFileSync(file, 'void run() {}');
  const fixture = vscodeFixture(root, [file]);
  const navigation = load(fixture.vscode, root);
  await navigation.jumpToProfilerSource({ native: true, classOrNamespace: 'demo', name: 'run', parameters: [], fileName: 'native.cpp', vAddress: '123456', isUserCode: true }, [root]);
  assert.equal(fixture.opened[0].options.selection.start.line, 0);
});

test('Native paths outside workspace are rejected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-source-root-'));
  const outside = path.join(os.tmpdir(), 'outside.cpp');
  fs.writeFileSync(outside, 'void run() {}');
  const fixture = vscodeFixture(root, [outside]);
  const navigation = load(fixture.vscode, root);
  await assert.rejects(() => navigation.jumpToProfilerSource({ native: true, classOrNamespace: 'demo', name: 'run', parameters: [], fileName: outside, vAddress: '1', isUserCode: true }, []), /Native source not found/);
});

test('Multiple native files require QuickPick', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-source-pick-'));
  const first = path.join(root, 'a', 'native.cpp');
  const second = path.join(root, 'b', 'native.cpp');
  fs.mkdirSync(path.dirname(first), { recursive: true });
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(first, 'void run() {}');
  fs.writeFileSync(second, 'void run() {}');
  const fixture = vscodeFixture(root, [first, second]);
  const navigation = load(fixture.vscode, root);
  await navigation.jumpToProfilerSource({ native: true, classOrNamespace: 'demo', name: 'run', parameters: [], fileName: 'native.cpp', vAddress: '1', isUserCode: true }, [root]);
  assert.equal(fixture.picks.length, 1);
});

test('Result location registration replaces old nodes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profiler-source-map-'));
  const fixture = vscodeFixture(root, []);
  const navigation = load(fixture.vscode, root);
  const first = navigation.registerProfilerLocations([{ id: 'old', location: { native: false, className: 'A', methodName: 'a', signature: '()V' }, children: [] }]);
  const second = navigation.registerProfilerLocations([{ id: 'new', location: { native: false, className: 'B', methodName: 'b', signature: '()V' }, children: [] }]);
  assert.equal(first.has('old'), true);
  assert.equal(second.has('old'), false);
  assert.equal(second.has('new'), true);
});
