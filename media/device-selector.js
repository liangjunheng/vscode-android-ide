// 功能：绑定公共设备选择器，并将宿主快照呈现为原生选项。
// 输入：设备选择区和消息发送函数；目录与当前串号均由宿主提供。
// 输出：应用目录、显示加载以及控制采集锁定的接口，不保存目录副本。
// 验证：node --test tests/device-manager-ui.test.js tests/device-selection-sync.test.js tests/profiler-ui.test.js。
function initDeviceSelector(tab, send) {
  const select = tab.querySelector('#dev');
  const button = select.querySelector('button');
  const placeholder = tab.querySelector('#device-placeholder');
  const spinner = tab.querySelector('#build-device-loading');

  select.addEventListener('pointerdown', event => {
    if (event.button === 0) send({ type: 'discoverDevices' });
  });
  select.addEventListener('keydown', event => {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp', 'F4'].includes(event.key)) send({ type: 'discoverDevices' });
  });
  select.addEventListener('change', () => send({ type: 'select', serial: select.value }));

  return {
    // 功能：呈现当前在线选择、离线禁用项和空态；返回有效选择供页面处理各自生命周期。
    // 验证：tests/device-manager-ui.test.js、tests/logcat-browser.test.js 的设备选择器用例。
    render({ devices, serial }) {
      const selected = devices.find(device => device.serial === serial && device.state === 'device');
      select.replaceChildren(button);
      if (!devices.length) {
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = 'No devices';
        select.appendChild(empty);
      }
      for (const device of devices) {
        const option = document.createElement('option');
        option.value = option.title = device.serial;
        option.disabled = device.state !== 'device';
        option.textContent = `${device.label} (${device.serial})${option.disabled ? ` (${device.state})` : ''}`;
        select.appendChild(option);
      }
      select.value = selected ? selected.serial : '';
      placeholder.hidden = !!selected || !devices.length;
      select.title = selected ? `${selected.label} (${selected.serial})` : devices.length ? 'No available devices' : 'No devices';
      tab.classList.toggle('physical', !!selected?.physical);
      return selected;
    },
    // 功能：根据宿主发现状态显示加载图标，不关闭正在打开的原生弹窗。
    // 验证：tests/device-manager-ui.test.js。
    setLoading(loading) { spinner.hidden = !loading; },
    // 功能：按页面专有操作状态锁定输入，而非按设备目录状态禁用空态或离线弹窗。
    // 验证：tests/profiler-ui.test.js。
    setLocked(locked) { select.disabled = locked; },
  };
}
