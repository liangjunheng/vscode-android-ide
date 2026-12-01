import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ProfilerMode, ProfilerProcess, ProfilerSessionController } from './profilerSession';
import { configuredSymbolSearchPaths, jumpToProfilerSource, registerProfilerLocations } from './sourceNavigation';
import type { DeviceCatalog, RunningDeviceView } from '../runningDevices';

type DeviceSource = Pick<RunningDeviceView, 'deviceCatalog' | 'onDeviceCatalogChanged' | 'refreshDeviceCatalog' | 'select'>;

const viewId = 'android-ide.profiler';
const tasks = [
  { id: 'system-trace', title: 'Capture System Activities', subtitle: 'System Trace', icon: 'system-trace-large_dark.svg' },
  { id: 'live-telemetry', title: 'View Live Telemetry', subtitle: '', icon: 'live-view-large_dark.svg' },
  { id: 'method-recording', title: 'Find CPU Hotspots', subtitle: 'Java/Kotlin Method<br>Recording', icon: 'java-kotlin-method-trace-large_dark.svg' },
  { id: 'callstack-sample', title: 'Find CPU Hotspots', subtitle: 'Callstack Sample', icon: 'callstack-sample-large_dark.svg' },
];

/**
 * 功能点：注册 Profiler Home 及采集入口。
 * 受影响对象：设备进程目录、任务选择、ProfilerSessionController 和 Webview 生命周期。
 * 复现路径：打开 Profiler，选择设备、运行进程、任务和开始位置，然后点击开始或停止。
 * 测试范围：首次加载、跨设备选择、重复操作、错误提示、导出与销毁。
 * 执行入口：node --test tests/profiler-ui.test.js tests/profiler-session.test.js。
 * 预期结果：左栏显示设备进程，右栏选择任务，开始时只接受当前设备的有效进程。
 * 判据：目录、开始和停止消息与当前目标一致，视图销毁后不继续启动新会话。
 */
export function registerProfiler(context: vscode.ExtensionContext, devices: DeviceSource): void {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(viewId, { resolveWebviewView: view => renderProfiler(view, context.extensionUri, devices) }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('android-ide.showProfiler', () => vscode.commands.executeCommand(`${viewId}.focus`)),
  );
}

/**
 * 功能：呈现双栏 Home，并以宿主当前目录核对采集目标。
 * 输入：已解析的 Webview 和扩展资源根。
 * 输出：目录、任务操作和录制结果消息，关闭视图时取消在途操作并清理。
 * 验证：tests/profiler-ui.test.js 与 tests/profiler-session.test.js。
 */
function renderProfiler(view: vscode.WebviewView, extensionUri: vscode.Uri, source: DeviceSource): void {
  const webview = view.webview;
  const media = vscode.Uri.joinPath(extensionUri, 'media');
  const root = vscode.Uri.joinPath(media, 'profiler');
  webview.options = { enableScripts: true, localResourceRoots: [media] };
  const shared = (...parts: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...parts));
  const deviceSelector = readFileSync(join(extensionUri.fsPath, 'media', 'device-selector.html'), 'utf8')
    .replace(/\{\{([\w-]+)\}\}/g, (_, name) => readFileSync(join(extensionUri.fsPath, 'media', 'icons', `${name}.svg`), 'utf8'));
  const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name));
  const cards = tasks.map((task, index) => `
    <button class="task" type="button" data-task="${task.id}" aria-pressed="${index === 0}"${index < 2 ? ' aria-disabled="true" title="Task unavailable"' : ''}>
      <img class="task-icon" width="60" height="60" src="${resource(task.icon)}" alt="">
      <span class="task-title">${task.title}</span>${task.subtitle ? `<span class="task-subtitle">${task.subtitle}</span>` : ''}
    </button>`).join('');
  webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource}; img-src ${webview.cspSource}; font-src ${webview.cspSource};">
  <link rel="stylesheet" href="${shared('codicons', 'codicon.css')}">
  <link rel="stylesheet" href="${shared('dropdowns.css')}">
  <link rel="stylesheet" href="${resource('main.css')}">
  <link rel="stylesheet" href="${resource('result.css')}">
</head>
<body>
  <header class="profiler-header"><strong>Profiler</strong><nav aria-label="Profiler navigation"><span class="nav-item active" aria-current="page">Home</span></nav></header>
  <main class="profiler-home">
    <aside class="process-panel" aria-label="Profiler process selection">
      <div class="device-toolbar">
        ${deviceSelector}
        <button id="refresh" class="icon-action" type="button" title="Refresh devices and processes" aria-label="Refresh devices and processes"><i class="codicon codicon-refresh" aria-hidden="true"></i></button>
      </div>
      <div class="process-table" role="table" aria-label="Profiler processes">
        <div class="process-heading" role="row"><span role="columnheader">Process name</span><span role="columnheader">PID</span><span role="columnheader">Manifest Configuration</span></div>
        <div id="process-list" class="process-list" role="rowgroup"></div>
      </div>
    </aside>
    <section class="task-panel" aria-label="Profiler tasks">
      <div class="task-heading">Tasks</div>
      <div class="task-scroll" tabindex="0" aria-label="Task cards and recording results">
        <div class="tasks">${cards}</div>
      </div>
      <footer class="controls">
        <label for="recording-origin">Start profiler task from</label>
        <select id="recording-origin"><button type="button"><selectedcontent></selectedcontent></button><option value="">Not specified</option><option value="running">A running process</option></select>
        <div class="feedback"><span id="status" role="status"></span><span id="error" class="error" role="alert"></span></div>
        <div class="recording-actions"><button id="start" type="button" disabled>Start profiler task</button><button id="stop" type="button" hidden disabled>Stop</button></div>
      </footer>
    </section>
  </main>
  <div id="result" class="result-panel" hidden></div>
  <script src="${shared('device-selector.js')}"></script><script src="${resource('result.js')}"></script><script src="${resource('main.js')}"></script>
</body></html>`;

  const lifetime = new AbortController();
  const post = (message: unknown) => {
    if (!lifetime.signal.aborted) void webview.postMessage(message);
  };
  const controller = new ProfilerSessionController({
    extensionRoot: extensionUri.fsPath,
    onState: snapshot => post({ type: 'profilerState', snapshot }),
  });
  let serial: string | undefined;
  let processes: ProfilerProcess[] = [];
  let pending = Promise.resolve();
  let recording = false;
  let ready = false;
  let refreshing = false;
  let catalog: DeviceCatalog | undefined;
  let lastLoading: boolean | undefined;
  let profilerLocations = new Map<string, import('./sourceNavigation').ProfilerSourceLocation>();

  /** 功能：回显 Device Tools 的目录和选择；输入当前宿主快照；输出同步通知，旧进程不能继续启动；验证：profiler-ui.test.js。 */
  function publishCatalog(force = false): void {
    if (!ready || lifetime.signal.aborted) return;
    const current = source.deviceCatalog();
    if (lastLoading !== current.loading) {
      lastLoading = current.loading;
      post({ type: 'deviceLoading', loading: current.loading });
    }
    if (refreshing) return;
    const changed = !catalog || catalog.devices !== current.devices || catalog.serial !== current.serial;
    catalog = current;
    if (!force && !changed) return;
    if (serial !== current.serial) { serial = undefined; processes = []; }
    post({ type: 'devices', ...current, reload: force || serial !== current.serial });
  }
  const catalogSubscription = source.onDeviceCatalogChanged(() => publishCatalog());

  /** 功能：在共享目录更新结束后只向 Webview 发布一次；验证：profiler-ui.test.js。 */
  async function updateCatalog(action: () => Promise<void>): Promise<void> {
    refreshing = true;
    serial = undefined;
    processes = [];
    try { await action(); }
    finally { refreshing = false; publishCatalog(true); }
  }

  /** 功能：分派 Home 请求；输入 Webview 消息；输出经过宿主目录核验的操作；验证：profiler-ui.test.js。 */
  async function handle(data: Record<string, unknown>): Promise<void> {
    const signal = lifetime.signal;
    if (data.type === 'discoverDevices' && !recording) {
      await source.refreshDeviceCatalog();
    } else if (data.type === 'profilerRefresh' && !recording) {
      ready = true;
      await updateCatalog(() => source.refreshDeviceCatalog());
    } else if (data.type === 'select' && !recording && typeof data.serial === 'string') {
      serial = undefined;
      processes = [];
      if (data.serial && !source.deviceCatalog().devices.some(device => device.serial === data.serial && device.state === 'device')) {
        publishCatalog(true);
        throw new Error('Select a connected device.');
      }
      const selected = data.serial;
      await updateCatalog(async () => { await source.select(selected ? { serial: selected } : undefined); });
    } else if (data.type === 'profilerProcesses' && !recording && typeof data.serial === 'string') {
      serial = undefined;
      processes = [];
      if (source.deviceCatalog().serial !== data.serial) { publishCatalog(true); return; }
      serial = data.serial;
      post({ type: 'profilerProcessesLoading', serial });
      const requested = serial;
      const rows = await controller.listProcesses(requested, signal);
      signal.throwIfAborted();
      if (source.deviceCatalog().serial !== requested || serial !== requested) return;
      processes = rows.filter(row => row.serial === requested);
      post({ type: 'profilerProcesses', serial: requested, processes });
    } else if (data.type === 'profilerStart' && !recording && data.origin === 'running') {
      const mode: ProfilerMode | undefined = data.task === 'method-recording' ? 'art' : data.task === 'callstack-sample' ? 'simpleperf' : undefined;
      const currentSerial = source.deviceCatalog().serial;
      const target = processes.find(row => row.serial === currentSerial && row.serial === serial && row.serial === data.serial && row.pid === data.pid && row.packageName === data.packageName);
      if (!mode || !target?.packageName || (mode === 'art' && target.manifestConfiguration !== 'Debuggable') || (mode === 'simpleperf' && target.manifestConfiguration !== 'Debuggable' && target.manifestConfiguration !== 'Profileable')) {
        throw new Error('Select an eligible process on the current device.');
      }
      await controller.start(mode, target.serial, target.pid, target.packageName, signal);
      recording = true;
    } else if (data.type === 'profilerStop' && recording) {
      recording = false;
      try {
        const snapshot = await controller.stop(signal);
        profilerLocations = registerProfilerLocations(snapshot.result?.trees);
      } finally { if (serial !== source.deviceCatalog().serial) publishCatalog(true); }
    } else if (data.type === 'profilerJumpToSource' && !recording && typeof data.nodeId === 'string') {
      // Webview 只能提交当前结果的节点 ID；路径、命令和地址全部由宿主登记数据决定。
      const location = profilerLocations.get(data.nodeId);
      if (!location) throw new Error('Source location is unavailable for this profiler node.');
      await jumpToProfilerSource(location, configuredSymbolSearchPaths());
    } else if (data.type === 'profilerDownloadRaw' && !recording) {
      const source = controller.snapshot().result?.rawFile;
      if (!source) return;
      const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(source), saveLabel: 'Save raw trace' });
      if (target) await fs.copyFile(source, target.fsPath);
    }
  }

  const messages = webview.onDidReceiveMessage(message => {
    if (lifetime.signal.aborted || !message || typeof message !== 'object') return;
    pending = pending.then(() => {
      if (!lifetime.signal.aborted) return handle(message);
    }).catch(error => post({ type: 'profilerError', operation: message.type, error: String(error) }));
    return pending;
  });
  view.onDidDispose(() => {
    messages.dispose();
    catalogSubscription.dispose();
    lifetime.abort();
    void pending.then(async () => {
      if (recording) await controller.stop();
      else await controller.cleanup();
    }).catch(error => { void vscode.window.showErrorMessage(String(error)); });
  });
}
