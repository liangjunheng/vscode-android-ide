// 功能点：Android 构建输入变化与脏文档保存后的 Variant APK 复用失效。
// 受影响对象：BuildInputTracker、源码与 Gradle 输入、local.properties、各级 .gitignore 和构建期间变化。
// 复现路径：登记成功构建，触发被忽略的 local.properties 事件，或在执行入口保存项目内脏输入。
// 测试范围：正常复用、创建/修改/删除、Git 忽略例外、相关与无关脏文档、保存失败及构建期间变化。
// 执行入口：node --test tests/android-compiler-cache.test.js。
// 预期结果：local.properties 和已保存构建输入撤销旧产物，无变化或无关文件保持复用，失败保存阻止继续。
// 判据：Variant 当前状态、保存次数、异常文本和构建期间登记结果全部精确符合断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const source = fs.readFileSync(path.join(__dirname, '../src/android-compiler/buildInputTracker.ts'), 'utf8');

/**
 * 功能：加载真实 BuildInputTracker 并提供可控 watcher 与打开文档。
 * 输入：Node 测试上下文；测试结束自动清理临时项目。
 * 输出：项目根、跟踪器、事件入口和可变文档列表。
 * 验证：node --test tests/android-compiler-cache.test.js。
 */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-compiler-cache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.gitignore'), 'local.properties\nsrc/generated/\n');
  const listeners = {};
  const watcher = {
    onDidCreate(listener) { listeners.create = listener; return { dispose() {} }; },
    onDidChange(listener) { listeners.change = listener; return { dispose() {} }; },
    onDidDelete(listener) { listeners.delete = listener; return { dispose() {} }; },
    dispose() {},
  };
  const documents = [];
  const vscode = {
    workspace: {
      textDocuments: documents,
      createFileSystemWatcher(pattern) { assert.equal(pattern.base, root); assert.match(pattern.pattern, /local\.properties/); return watcher; },
    },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  };
  const module = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module, exports: module.exports, console, process,
    require: id => id === 'vscode' ? vscode : require(id),
  });
  const tracker = new module.exports.BuildInputTracker();
  tracker.addProject(root);
  t.after(() => tracker.dispose());
  return { root, tracker, listeners, documents };
}

/**
 * 功能：构造可保存的脏文档替身。
 * 输入：文件绝对路径和保存结果。
 * 输出：记录保存次数的 file 文档。
 * 验证：node --test tests/android-compiler-cache.test.js。
 */
function dirtyDocument(file, result = true) {
  return { isDirty: true, uri: { scheme: 'file', fsPath: file }, saves: 0,
    async save() { this.saves++; return result; } };
}

test('local.properties events invalidate APK reuse even when gitignored', t => {
  const f = fixture(t);
  const local = { fsPath: path.join(f.root, 'local.properties') };
  for (const event of ['create', 'change', 'delete']) {
    f.tracker.markBuilt(f.root, 'app:debug');
    assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), true);
    f.listeners[event](local);
    assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false, event);
  }
  f.tracker.markBuilt(f.root, 'app:debug');
  f.listeners.change({ fsPath: path.join(f.root, 'src', 'generated', 'Generated.kt') });
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), true, '其他被忽略输入仍保持原语义');
});

test('local.properties snapshot closes delayed watcher event window', t => {
  const f = fixture(t);
  const local = path.join(f.root, 'local.properties');
  f.tracker.markBuilt(f.root, 'app:debug');
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), true);
  fs.writeFileSync(local, 'sdk.dir=C:/Android/sdk\n');
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false, '未等待 watcher 事件也必须发现创建');

  f.tracker.markBuilt(f.root, 'app:debug');
  fs.writeFileSync(local, 'sdk.dir=D:/Android/sdk\n');
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false, '内容变化必须同步失效');

  f.tracker.markBuilt(f.root, 'app:debug');
  fs.rmSync(local);
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false, '删除必须同步失效');
});

test('dirty build inputs save before reuse while unrelated documents do not invalidate', async t => {
  const f = fixture(t);
  const sourceDocument = dirtyDocument(path.join(f.root, 'app', 'src', 'main', 'java', 'MainActivity.kt'));
  const localDocument = dirtyDocument(path.join(f.root, 'local.properties'));
  const unrelated = dirtyDocument(path.join(f.root, 'README.md'));
  f.documents.push(sourceDocument, localDocument, unrelated);
  f.tracker.markBuilt(f.root, 'app:debug');
  await f.tracker.saveDirtyInputs(f.root);
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false);
  assert.equal(sourceDocument.saves, 1);
  assert.equal(localDocument.saves, 1);
  assert.equal(unrelated.saves, 0);

  sourceDocument.isDirty = false;
  localDocument.isDirty = false;
  f.tracker.markBuilt(f.root, 'app:debug');
  await f.tracker.saveDirtyInputs(f.root);
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), true, '无相关脏输入时继续复用');
});

test('failed dirty input save invalidates reuse and rejects the operation', async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'app', 'src', 'main', 'java', 'MainActivity.kt');
  f.documents.push(dirtyDocument(file, false));
  f.tracker.markBuilt(f.root, 'app:debug');
  await assert.rejects(f.tracker.saveDirtyInputs(f.root), error => {
    assert.match(error.message, /无法保存构建输入/);
    assert.match(error.message, /MainActivity\.kt/);
    return true;
  });
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false);
});

test('input changes during Gradle execution prevent current artifact registration', async t => {
  const f = fixture(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const building = f.tracker.runBuild(f.root, 'app:debug', () => gate);
  f.listeners.change({ fsPath: path.join(f.root, 'app', 'src', 'main', 'java', 'MainActivity.kt') });
  release();
  await building;
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false);

  const local = path.join(f.root, 'local.properties');
  let releaseLocal;
  const localGate = new Promise(resolve => { releaseLocal = resolve; });
  const buildingLocal = f.tracker.runBuild(f.root, 'app:debug', () => localGate);
  fs.writeFileSync(local, 'sdk.dir=C:/changed-during-build\n');
  releaseLocal();
  await buildingLocal;
  assert.equal(f.tracker.isCurrent(f.root, 'app:debug'), false, '即使 watcher 延迟也不得登记构建期间变化的 local.properties');
});
