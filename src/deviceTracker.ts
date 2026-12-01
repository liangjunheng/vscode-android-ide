import { AdbSmartSocket } from './adbSmartSocket';

export interface TrackedDevice { serial: string; state: string; model?: string; }
export type DeviceSnapshotListener = (devices: TrackedDevice[]) => void;

/**
 * 功能：解析 ADB track-devices -l 的一帧完整文本。
 * 输入：ADB Server 长度帧正文；输出按串号去重的设备状态列表，空帧返回空列表。
 * 验证：node --test tests/device-tracker.test.js。
 */
export function parseDeviceSnapshot(text: string): TrackedDevice[] {
  const devices: TrackedDevice[] = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (!line.trim()) { continue; }
    if (fields.length < 2) { throw new Error('设备目录记录缺少连接状态'); }
    const serial = fields[0];
    const state = fields[1] === 'no' && fields[2] === 'permissions' ? 'no permissions' : fields[1];
    if (devices.some(device => device.serial === serial)) { throw new Error('Duplicate ADB device snapshot'); }
    devices.push({ serial, state, model: fields.find(field => field.startsWith('model:'))?.slice(6) });
  }
  return devices;
}

/**
 * 功能：订阅共享 ADB Server 的实时设备状态。
 * 输入：快照监听器和可选 ADB 协议实现；前置条件是 ADB Server 可连接。
 * 输出：设备加入、移除或状态变化时发布完整设备快照；停止时等待长连接释放。
 * 验证：node --test tests/device-tracker.test.js。
 */
export class DeviceTracker {
  private stopTracking?: () => Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<DeviceSnapshotListener>();

  constructor(private readonly adb = new AdbSmartSocket()) {}

  /**
   * 功能：注册设备快照监听器。
   * 输入：设备状态回调；输出：可释放的订阅对象。
   * 验证：node --test tests/device-tracker.test.js。
   */
  subscribe(listener: DeviceSnapshotListener): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private publish(devices: TrackedDevice[]): void {
    for (const listener of this.listeners) { listener(devices); }
  }

  /**
   * 功能：幂等启动设备状态监听。
   * 输入：无；输出：建立一条 track-devices 长连接并推送后续快照。
   * 验证：node --test tests/device-tracker.test.js。
   */
  start(): void {
    if (this.stopTracking || this.retry) { return; }
    this.stopTracking = this.adb.trackDevices(text => this.publish(parseDeviceSnapshot(text)), error => {
      console.warn('ADB 设备监听中断：', error);
      // 服务重启后重新订阅同一协议；等待期间不轮询设备，也不把协议错误当作设备快照。
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.stopTracking = undefined;
        this.start();
      }, 1000);
      this.retry.unref();
    });
  }

  /**
   * 功能：停止设备状态监听并等待底层 socket 关闭。
   * 输入：无；输出：清除监听句柄且不再接收迟到快照。
   * 验证：node --test tests/device-tracker.test.js。
   */
  async stop(): Promise<void> {
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    const stop = this.stopTracking;
    this.stopTracking = undefined;
    await stop?.();
  }
}
