import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';

export type CaptureKind = 'png' | 'mp4';

/**
 * 功能：把图片或录音文件写入 Windows 系统剪贴板。
 * 输入：已存在的本地文件；PNG 写入图像格式，MP4 写入文件对象格式。
 * 输出：辅助 PowerShell 进程完成剪贴板写入；非 Windows 或写入失败时抛出错误。
 * 验证：node --test tests/capture-clipboard.test.js。
 */
export async function copyCapture(file: string, kind: CaptureKind): Promise<void> {
  if (process.platform !== 'win32') { throw new Error('Clipboard capture export is only supported on Windows.'); }
  if (!fs.statSync(file).isFile()) { throw new Error(`Capture file does not exist: ${file}`); }
  const script = "$ErrorActionPreference='Stop'; $path=$env:VSCODE_ANDROID_CAPTURE_FILE; Add-Type -AssemblyName System.Windows.Forms; " + (kind === 'png'
    ? "Add-Type -AssemblyName System.Drawing; $image=[System.Drawing.Image]::FromFile($path); $png=[System.IO.MemoryStream]::new([System.IO.File]::ReadAllBytes($path)); try { $data=New-Object System.Windows.Forms.DataObject; $data.SetData('PNG',$false,$png); $data.SetImage($image); [System.Windows.Forms.Clipboard]::SetDataObject($data,$true) } finally { $png.Dispose(); $image.Dispose() }"
    : "$files=New-Object System.Collections.Specialized.StringCollection; [void]$files.Add($path); $data=New-Object System.Windows.Forms.DataObject; $data.SetFileDropList($files); $effect=[System.IO.MemoryStream]::new([System.BitConverter]::GetBytes([int][System.Windows.Forms.DragDropEffects]::Copy)); try { $data.SetData('Preferred DropEffect',$false,$effect); [System.Windows.Forms.Clipboard]::SetDataObject($data,$true) } finally { $effect.Dispose() }");
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  await new Promise<void>((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, VSCODE_ANDROID_CAPTURE_FILE: file },
    });
    let stderr = '';
    child.stderr?.on('data', data => { stderr += data.toString(); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr.trim() || `Clipboard export failed (${code ?? 'unknown'})`)));
  });
}

/**
 * 功能：创建单次导出专用的本地暂存目录，避免并发产物使用同一路径。
 * 输出：位于系统临时目录的唯一目录；已发布到剪贴板的文件需保留给粘贴端。
 * 验证：node --test tests/capture-clipboard.test.js tests/mirror-recording-export.test.js。
 */
export function captureDirectory(): Promise<string> {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'vscode-android-capture-'));
}
