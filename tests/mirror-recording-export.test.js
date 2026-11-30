/// 功能点：录屏完成后的英文导出弹窗及原会话文件清理。
/// 受影响对象：MirrorController.toggleRecording、finishRecording、syncRecording、ADB 拉取和剪贴板文件对象。
/// 复现路径：Node>=22，替换设备和录屏子进程，录屏后选择保存、复制、取消或关闭，模拟设备切换与错误。
/// 测试范围：成功退出、重复停止、开始时间回传、取消不拉取、复制后延迟访问、临时文件及错误清理。
/// 执行入口：node --test tests/mirror-recording-export.test.js。
/// 预期结果：按原串号导出与清理，保存和取消不写剪贴板，复制成功的文件仍可访问。
/// 判据：调用顺序、用户选项、录制状态和文件字节均匹配断言。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const load = require('./mirror-controller-loader.cjs');

// 功能：执行真实录屏控制器，替换设备、对话框与剪贴板边界；输出调用账本和文件。
// 验证：node --test tests/mirror-recording-export.test.js。
async function fixture(t, choice, { destination, copyError, empty } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mirror-rec-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [], messages = [], errors = [], proc = new EventEmitter(), video = Buffer.from('recording payload');
  const vscode = { env: {}, Uri: { file: name => name }, workspace: { fs: {
    async copy(file, uri) { calls.push(['save', uri, await fs.readFile(file)]); },
  } }, window: {
    async showInformationMessage(title, options, ...items) { calls.push(['modal', title, options.modal, ...items.map(item => item.title)]); return items.find(item => item.title === choice); },
    async showSaveDialog(options) { calls.push(['dialog', options.title]); return destination; },
    showErrorMessage(message) { errors.push(message); },
  } };
  const { MirrorController } = load({ vscode, process: { platform: 'win32', env: {} }, child_process: { spawn: (_exe, args) => { calls.push(['spawn', ...args]); return proc; } },
    './sdk': { adbPath: () => 'adb', sdkRoot: () => 'sdk', async adb(...args) { calls.push(args); if (args[1] === 'pull') await fs.writeFile(args[3], empty ? '' : video); } },
    './captureClipboard': { async captureDirectory() { const stage = await fs.mkdtemp(path.join(dir, 'export-')); calls.push(['stage', stage]); return stage; }, async copyCapture(file, type) { calls.push(['clipboard', type, file]); if (copyError) throw copyError; } },
  });
  const host = { getView: () => ({ webview: { postMessage(m) { messages.push(m); } } }) };
  const mirror = new MirrorController('', false, host);
  const finish = mirror.finishRecording.bind(mirror);
  let task;
  mirror.finishRecording = (...args) => task = finish(...args);
  return { mirror, messages, proc, calls, errors, video, task: () => task };
}

for (const choice of ['Cancel', undefined, 'Save to Local', 'Copy to Clipboard']) {
  test(`recording export ${choice ?? 'dismiss'} follows the chosen branch`, async t => {
    const f = await fixture(t, choice, { destination: 'saved.mp4' });
    await f.mirror.toggleRecording('original');
    f.mirror.syncRecording();
    assert.equal(typeof f.messages[0].startedAt, 'number');
    assert.deepEqual(f.messages[0], f.messages[1]);
    const remote = f.calls[0].at(-1);
    await f.mirror.toggleRecording('new');
    await f.mirror.toggleRecording('new');
    assert.deepEqual(f.calls.slice(1), [['original', 'shell', 'pkill', '-2', 'screenrecord']]);
    f.proc.emit('exit', 0, null);
    await f.task();
    assert.equal(f.messages.at(-1).on, false);
    assert.deepEqual(f.calls[2], ['modal', 'Recording complete: MP4 file', true, 'Copy to Clipboard', 'Save to Local', 'Cancel']);
    assert.deepEqual(f.calls.at(-1), ['original', 'shell', 'rm', '-f', remote]);
    if (choice === 'Copy to Clipboard') {
      const [, type, file] = f.calls.find(call => call[0] === 'clipboard');
      assert.equal(type, 'mp4');
      assert.match(path.basename(file), /\.mp4$/);
      assert.deepEqual(await fs.readFile(file), f.video);
      assert.deepEqual(f.calls.slice(3, -1).map(call => call[0]), ['stage', 'original', 'clipboard']);
    } else if (choice === 'Save to Local') {
      assert.deepEqual(f.calls[3], ['dialog', 'Save Recording']);
      assert.deepEqual(f.calls.at(-2), ['save', 'saved.mp4', f.video]);
      await assert.rejects(fs.stat(f.calls[4][1]), { code: 'ENOENT' });
    } else assert.equal(f.calls.length, 4);
    assert.equal(f.errors.length, 0);
  });
}

test('cancelling the recording save dialog never pulls a file', async t => {
  const f = await fixture(t, 'Save to Local');
  await f.mirror.toggleRecording('original');
  f.proc.emit('exit', 0, null);
  await f.task();
  assert.deepEqual(f.calls.map(call => call[0]), ['spawn', 'modal', 'dialog', 'original']);
  assert.equal(f.calls.at(-1)[2], 'rm');
});

for (const opts of [{ copyError: new Error('Clipboard busy') }, { empty: true }]) {
  test(`failed recording export cleans staging (${opts.empty ? 'empty file' : 'clipboard busy'})`, async t => {
    const f = await fixture(t, 'Copy to Clipboard', opts);
    await f.mirror.toggleRecording('original');
    f.proc.emit('exit', 0, null);
    await assert.rejects(f.task(), opts.copyError || /recording file is empty/);
    await assert.rejects(fs.stat(f.calls[2][1]), { code: 'ENOENT' });
    assert.equal(f.calls.at(-1)[2], 'rm');
    assert.equal(f.errors.length, 1);
  });
}

test('failed process reports status and cleans the device without an export dialog', async t => {
  const f = await fixture(t, 'Copy to Clipboard');
  await f.mirror.toggleRecording('original');
  f.proc.emit('exit', 1, null);
  await assert.rejects(f.task(), /screenrecord exited/);
  assert.equal(f.messages.at(-1).on, false);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.at(-1)[2], 'rm');
});
