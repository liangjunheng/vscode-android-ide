import * as vscode from 'vscode';

const viewId = 'android-ide.profiler';
const tasks = [
  { id: 'system-trace', title: 'Capture System Activities', subtitle: 'System Trace', icon: 'system-trace-large_dark.svg' },
  { id: 'live-telemetry', title: 'View Live Telemetry', subtitle: '', icon: 'live-view-large_dark.svg' },
  { id: 'method-recording', title: 'Find CPU Hotspots', subtitle: 'Java/Kotlin Method<br>Recording', icon: 'java-kotlin-method-trace-large_dark.svg' },
  { id: 'callstack-sample', title: 'Find CPU Hotspots', subtitle: 'Callstack Sample', icon: 'callstack-sample-large_dark.svg' },
];

/**
 * 功能：注册独立 Profiler 面板和 Device Tools 打开命令。
 * 输入：扩展上下文；VS Code 清单中已声明相应视图和命令。
 * 输出：扩展持有的两个注册订阅；不连接设备或执行采集。
 * 验证：npm test 中 profiler-ui、device-tools-title-actions 和 vsix-content。
 */
export function registerProfiler(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(viewId, { resolveWebviewView: view => renderProfiler(view, context.extensionUri) }),
    vscode.commands.registerCommand('android-ide.showProfiler', () => vscode.commands.executeCommand(`${viewId}.focus`)),
  );
}

/**
 * 功能：呈现图 2 的四张任务卡片并处理占位通知。
 * 输入：VS Code 交付的视图和扩展安装 URI；资源随扩展本地安装。
 * 输出：隔离的 Webview 页面；仅有效卡片消息产生信息通知，销毁视图时释放消息监听。
 * 验证：npm test 中 profiler-ui 的 CSP、渲染、消息白名单和释放用例。
 */
function renderProfiler(view: vscode.WebviewView, extensionUri: vscode.Uri): void {
  const webview = view.webview;
  const root = vscode.Uri.joinPath(extensionUri, 'media', 'profiler');
  webview.options = { enableScripts: true, localResourceRoots: [root] };
  // 功能：将当前模块内的静态文件名映射为允许加载的 Webview URI。
  // 输入：模块固定资源名；输出：仅当前视图使用的本地资源 URI。
  // 验证：tests/profiler-ui.test.js 的四图标和资源作用域断言。
  const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, name));
  // 功能：由固定任务描述生成卡片；输出包含默认蓝底高亮与无障碍文本的 HTML。
  // 验证：tests/profiler-ui.test.js 的四卡片顺序和标签断言。
  const cards = tasks.map((task, index) => `
    <button class="task${index === 0 ? ' selected' : ''}" type="button" data-task="${task.id}">
      <img class="task-icon" width="60" height="60" src="${resource(task.icon)}" alt="">
      <span class="task-title">${task.title}</span>${task.subtitle ? `
      <span class="task-subtitle">${task.subtitle}</span>` : ''}
    </button>`).join('');
  webview.html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource}; img-src ${webview.cspSource};">
  <link rel="stylesheet" href="${resource('main.css')}">
</head>
<body>
  <main class="tasks" aria-label="Profiler tasks">${cards}
  </main>
  <script src="${resource('main.js')}"></script>
</body>
</html>`;
  // 功能：核对任务消息，仅对四个已声明任务显示占位通知；不拼接命令。
  // 输入：Webview 消息；输出：一条通知，或对无效消息无动作。
  // 验证：tests/profiler-ui.test.js 的点击和无效消息用例。
  const messages = webview.onDidReceiveMessage((message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'profilerTask' || !('task' in message)) return;
    const taskId = message.task;
    if (tasks.some(task => task.id === taskId)) void vscode.window.showInformationMessage('Profiler 功能待实现');
  });
  view.onDidDispose(() => messages.dispose());
}
