/// 功能点：投屏截图的英文导出弹窗及去向分流。
/// 受影响对象：MirrorController.screenshot、截图外观合成、文件与剪贴板入口。
/// 复现路径：Node>=22，模拟 ADB 截图和宿主选择，分别执行复制、保存、取消与合成失败。
/// 测试范围：矩形保存、合成图复制、关闭弹窗、取消保存、写入失败时清理及远程限制。
/// 执行入口：node --test tests/mirror-screenshot-export.test.js。
/// 预期结果：只执行选中的去向；保存和复制接收实际截图字节；取消无导出副作用。
/// 判据：选项文案、字节、调用次数及暂存清理均匹配断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const load = require('./mirror-controller-loader.cjs');

// 功能：使用真实控制器和本机临时目录，只替换宿主界面及设备依赖，记录导出调用。
// 验证：node --test tests/mirror-screenshot-export.test.js。
function fixture({ choice, uri, skin, fail, remoteName } = {}) {
  const calls = [], png = Buffer.from('screenshot'), composed = Buffer.from('framed');
  const vscode = { env: { remoteName }, Uri: { file: p => p }, workspace: { fs: {
    async writeFile(dst, bytes) { calls.push(['write', dst, bytes]); },
  } }, window: {
    async showQuickPick() { return { id: 'frame' }; },
    async showInformationMessage(title, options, ...items) { calls.push(['modal', title, options.modal, ...items.map(item => item.title)]); assert.equal(items[2].isCloseAffordance, true); return items.find(item => item.title === choice); },
    async showSaveDialog(options) { calls.push(['dialog', options.title]); return uri; },
  } };
  const clipboard = {
    async captureDirectory() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mirror-shot-test-')); calls.push(['temp', dir]); return dir; },
    async copyCapture(file, kind) { calls.push(['copy', kind, await fs.readFile(file)]); if (fail) throw fail; },
  };
  const { MirrorController } = load({ vscode, process: { platform: 'win32' }, './sdk': { adbPath: () => 'adb', runBuffer: async (_, args) => { calls.push(['capture', ...args]); return png; } }, './captureClipboard': clipboard });
  const f = new MirrorController('', false, { getView: () => skin ? {} : undefined, getSerial: () => 'device' });
  if (skin) { f.skin = {}; f.compose = async () => skin === 'broken' ? undefined : composed; }
  return { f, calls, png, composed };
}

const labels = ['Copy to Clipboard', 'Save to Local', 'Cancel'];
for (const choice of ['Cancel', undefined, 'Save to Local']) {
  test(`screenshot ${choice ?? 'dismiss'} with no destination writes nothing`, async () => {
    const { f, calls } = fixture({ choice });
    await f.screenshot('device');
    assert.deepEqual(calls[0], ['capture', '-s', 'device', 'exec-out', 'screencap', '-p']);
    assert.deepEqual(calls[1], ['modal', 'Screenshot complete: PNG image', true, ...labels]);
    assert.deepEqual(calls.slice(2), choice === 'Save to Local' ? [['dialog', 'Save Screenshot']] : []);
  });
}

test('screenshot saves directly to the selected PNG destination', async () => {
  const { f, calls, png } = fixture({ choice: 'Save to Local', uri: 'chosen.png' });
  await f.screenshot('device');
  assert.deepEqual(calls.slice(2), [['dialog', 'Save Screenshot'], ['write', 'chosen.png', png]]);
});

for (const fail of [undefined, new Error('Clipboard unavailable')]) {
  test(`screenshot copy ${fail ? 'on failure' : 'on success'} cleans temporary PNG`, async () => {
    const { f, calls, composed } = fixture({ choice: 'Copy to Clipboard', skin: true, fail });
    const result = f.screenshot('device');
    if (fail) await assert.rejects(result, fail); else await result;
    assert.deepEqual(calls[3], ['copy', 'png', composed]);
    assert.deepEqual(calls.map(call => call[0]), ['capture', 'modal', 'temp', 'copy']);
    await assert.rejects(fs.stat(calls[2][1]), { code: 'ENOENT' });
  });
}

test('screenshot composition failure does not substitute the rectangular image', async () => {
  const { f, calls } = fixture({ choice: 'Copy to Clipboard', skin: 'broken' });
  await assert.rejects(f.screenshot('device'), /composition failed/);
  assert.equal(calls.length, 1);
});

test('remote screenshot copy rejects without staging or writing', async () => {
  const { f, calls } = fixture({ choice: 'Copy to Clipboard', remoteName: 'ssh-remote' });
  await assert.rejects(f.screenshot('device'), /local Windows session/);
  assert.deepEqual(calls.map(call => call[0]), ['capture', 'modal']);
});
