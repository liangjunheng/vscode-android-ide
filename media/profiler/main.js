// 功能点：把四张 Profiler 占位卡片的原生点击转发给宿主。
// 受影响对象：任务卡按钮、Webview 消息及宿主信息通知。
// 复现路径：打开 Profiler，鼠标点击卡片或聚焦后按 Enter/Space。
// 测试范围：四张卡片、重复点击及消息边界；无设备或性能采集。
// 执行入口：node --test tests/profiler-ui.test.js。
// 预期结果：每次激活只发送一次 profilerTask 消息。
// 判据：四种任务标识与宿主通知逐项相符。
const vscode = acquireVsCodeApi();
for (const button of document.querySelectorAll('[data-task]')) {
  // 功能：转发当前按钮的原生 click；输入任务标识；输出单一宿主消息。
  // 验证：tests/profiler-ui.test.js 四张卡片和重复触发用例。
  button.addEventListener('click', () => vscode.postMessage({ type: 'profilerTask', task: button.dataset.task }));
}
