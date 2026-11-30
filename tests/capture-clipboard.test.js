/// 功能点：Windows 系统剪贴板图像与文件对象适配。
/// 受影响对象：copyCapture、captureDirectory、PowerShell STA 进程及原生图像和文件列表格式。
/// 复现路径：Node>=22，转译真实适配器，分别以 PNG、MP4 路径和失败状态驱动辅助进程。
/// 测试范围：图片和文件对象命令、复制而非移动、路径传递、进程失败、平台限制和唯一暂存目录。
/// 执行入口：node --test tests/capture-clipboard.test.js。
/// 预期结果：通过独立环境变量传入路径，辅助进程成功才返回，不支持的平台不启动辅助进程。
/// 判据：两种原生格式和退出结果匹配断言；本用例不写入真实剪贴板。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { transformSync } = require('esbuild');
const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/scrcpy/captureClipboard.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;

// 功能：只替换操作系统类型和子进程，保留真实命令生成与暂存目录实现。
// 验证：node --test tests/capture-clipboard.test.js。
function fixture(platform, outcome) {
  const module = { exports: {} }, calls = [];
  const child = new EventEmitter(); child.stderr = new EventEmitter();
  vm.runInNewContext(source, { module, exports: module.exports, Buffer, process: { platform, env: {} }, require: id => id === 'child_process' ? {
    spawn(exe, args, options) {
      calls.push({ exe, args, options });
      queueMicrotask(() => {
        if (outcome instanceof Error) { child.emit('error', outcome); return; }
        if (outcome) child.stderr.emit('data', Buffer.from('Clipboard is busy'));
        child.emit('close', outcome || 0);
      });
      return child;
    },
  } : require(id) });
  return { ...module.exports, calls };
}

for (const kind of ['png', 'mp4']) {
  test(`clipboard publishes ${kind} with the Windows native format`, async t => {
    const f = fixture('win32');
    const directory = await f.captureDirectory();
    const other = await f.captureDirectory();
    t.after(async () => { for (const dir of [directory, other]) await fs.promises.rm(dir, { recursive: true }); });
    assert.notEqual(directory, other);
    const file = path.join(directory, `a file's & name.${kind}`);
    await fs.promises.writeFile(file, 'fixture');
    await f.copyCapture(file, kind);
    const [{ exe, args, options }] = f.calls;
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    assert.equal(exe, 'powershell.exe');
    assert.equal(args.includes('-STA'), true);
    assert.equal(options.env.VSCODE_ANDROID_CAPTURE_FILE, file);
    assert.equal(script.includes(file), false);
    assert.match(script, /SetDataObject\(\$data,\$true\)/);
    assert.match(script, /ErrorActionPreference='Stop'/);
    if (kind === 'png') { assert.match(script, /SetData\('PNG'/); assert.match(script, /SetImage/); }
    else { assert.match(script, /SetFileDropList/); assert.match(script, /DragDropEffects\]::Copy/); }
  });
}

test('unsupported, missing and failed clipboard writes do not report success', async () => {
  const linux = fixture('linux');
  await assert.rejects(linux.copyCapture(__filename, 'png'), /only supported on Windows/);
  assert.equal(linux.calls.length, 0);
  const unavailable = fixture('win32', new Error('spawn unavailable'));
  await assert.rejects(unavailable.copyCapture(path.join(__dirname, 'does-not-exist.png'), 'png'), { code: 'ENOENT' });
  assert.equal(unavailable.calls.length, 0);
  await assert.rejects(unavailable.copyCapture(__filename, 'mp4'), /spawn unavailable/);
  await assert.rejects(fixture('win32', 1).copyCapture(__filename, 'mp4'), /Clipboard is busy/);
});
