const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

/**
 * 功能点：Native 符号库选择与 LLDB 模块命令。
 * 受影响对象：nativeSymbols.ts 的显式路径权威、项目自动扫描、同名库选择、取消传播和命令转义。
 * 复现路径：Node.js >= 22，使用隔离的项目根、ABI、AbortSignal 和发现边界调用公开函数。
 * 测试范围：显式路径、项目扫描、同名库时间选择、取消、原始错误、控制字符和路径转义。
 * 执行入口：由用户执行 node --test tests/native-symbol-selection.test.js。
 * 预期结果：每次会话重新选择真实库；显式路径不回退；取消和发现错误原样传播；生成命令只包含安全的绝对路径。
 * 判据：全部断言成立；本文件不依赖 storage、Memento、token 或文件选择器。
 */

const source = fs.readFileSync(path.join(__dirname, '..', 'src/android-debugger/native-debugger/nativeSymbols.ts'), 'utf8');

/** 功能：装配真实 Native 符号选择模块；输入发现与 stat 边界；输出公开 API 和调用记录。 */
function fixture() {
  const f = {
    projectRoot: path.resolve('native-project'),
    explicit: [],
    project: [],
    modified: new Map(),
    calls: [],
    failure: undefined,
  };
  const moduleObject = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'ts', format: 'cjs' }).code, {
    module: moduleObject,
    exports: moduleObject.exports,
    require(id) {
      if (id === 'node:fs/promises') {
        return {
          stat: async filename => {
            if (f.statFailure) throw f.statFailure;
            return { mtimeMs: f.modified.get(filename) ?? 0 };
          },
        };
      }
      if (id === './projectLibraries') {
        return {
          async discoverExplicitLibraries(paths, abi, cancellation) {
            f.calls.push(['explicit', paths, abi, cancellation]);
            if (f.failure) throw f.failure;
            return f.explicit;
          },
          async discoverProjectLibraries(root, abi, cancellation) {
            f.calls.push(['project', root, abi, cancellation]);
            if (f.failure) throw f.failure;
            return f.project;
          },
        };
      }
      return require(id);
    },
    process,
    console,
    Buffer,
  });
  f.api = moduleObject.exports;
  return f;
}

/** 功能：比较跨 VM 返回的路径数组；输入实际与期望路径；输出无。 */
function assertPaths(actual, expected) {
  assert.deepEqual(Array.from(actual), expected);
}

test('显式非空路径是唯一符号库来源', async () => {
  const f = fixture();
  f.explicit = ['/explicit/libapp.so'];
  const signal = new AbortController().signal;
  assertPaths(await f.api.selectNativeLibraries(['/explicit'], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal }), f.explicit);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0][0], 'explicit');
  assert.equal(f.calls[0][1][0], '/explicit');
});

test('未提供显式路径时扫描当前项目且不保存选择结果', async () => {
  const f = fixture();
  f.project = [path.join(f.projectRoot, 'app', 'libone.so'), path.join(f.projectRoot, 'feature', 'libtwo.so')];
  assertPaths(await f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), f.project);
  assert.deepEqual(f.calls.map(call => call[0]), ['project']);
});

test('每次会话都重新读取同名库时间并稳定选择最新路径', async () => {
  const f = fixture();
  const first = path.join(f.projectRoot, 'one', 'libsame.so');
  const second = path.join(f.projectRoot, 'two', 'libsame.so');
  const unique = path.join(f.projectRoot, 'three', 'libunique.so');
  f.project = [first, second, unique, unique];
  f.modified.set(first, 10);
  f.modified.set(second, 20);
  assertPaths(await f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), [second, unique]);
  f.modified.set(first, 30);
  assertPaths(await f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), [first, unique]);
  f.modified.set(first, 30);
  f.modified.set(second, 30);
  assertPaths(await f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), [first, unique]);
});

test('取消在发现前和发现后都直接传播且不返回部分结果', async () => {
  const f = fixture();
  const early = new AbortController();
  early.abort(new Error('取消符号发现'));
  await assert.rejects(f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: early.signal }), error => error === early.signal.reason);
  assert.equal(f.calls.length, 0);

  const late = new AbortController();
  f.project = ['/project/lib.so'];
  f.failure = undefined;
  const pending = f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: late.signal });
  late.abort(new Error('发现过程中取消'));
  await assert.rejects(pending, error => error === late.signal.reason);
});

test('符号发现和 stat 错误不被吞掉或回退', async () => {
  const f = fixture();
  f.failure = Object.assign(new Error('项目扫描失败'), { code: 'EACCES' });
  await assert.rejects(f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), error => error === f.failure);
  f.failure = undefined;
  f.project = ['/project/one/libsame.so', '/project/two/libsame.so'];
  f.statFailure = Object.assign(new Error('符号库 stat 失败'), { code: 'EIO' });
  await assert.rejects(f.api.selectNativeLibraries([], { projectRoot: f.projectRoot, abi: 'arm64-v8a', signal: new AbortController().signal }), error => error === f.statFailure);
});

test('没有项目根时不猜测外部路径', async () => {
  const f = fixture();
  assert.deepEqual(await f.api.selectNativeLibraries([], { abi: 'arm64-v8a', signal: new AbortController().signal }), []);
  assert.equal(f.calls.length, 0);
});

test('模块命令保留绝对路径并拒绝控制字符', () => {
  const f = fixture();
  const windows = path.win32.join('C:/', 'native symbols', 'module "quoted"', 'libapp.so');
  assertPaths(f.api.nativeLibraryCommands([windows, "/tmp/O'Brien/libapp.so"]), [
    'target modules add -- "' + windows.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"',
    'target modules add -- "/tmp/O\'Brien/libapp.so"',
  ]);
  for (const character of ['\r', '\n', '\0']) assert.throws(() => f.api.nativeLibraryCommands(['/tmp/a' + character + '.so']), /control characters/);
});

// 入口保留生产 API 的精简边界，旧 storage/Memento/token 选择协议不再作为兼容测试。
test('符号选择模块不暴露旧持久化选择入口', () => {
  const f = fixture();
  assert.deepEqual(Object.keys(f.api).sort(), ['nativeLibraryCommands', 'selectNativeLibraries']);
});
