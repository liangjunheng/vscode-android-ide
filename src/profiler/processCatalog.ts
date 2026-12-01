import { fromJSON, MessageTypeDefinition } from '@grpc/proto-loader';

export interface ProfileableProcess {
  serial: string;
  pid: number;
  name: string;
  packageName: string;
  manifestConfiguration: 'Debuggable' | 'Profileable';
  architecture: string;
}

interface AppEntry { pid: string; debuggable?: boolean; profileable?: boolean; uid?: string; architecture?: string; }

// AOSP ADB proto/app_processes.proto 的字段；只读取资格和用于关联 ps 的 PID、UID。
const snapshotType = fromJSON({ nested: {
  ProcessEntry: { fields: {
    pid: { type: 'int64', id: 1 }, debuggable: { type: 'bool', id: 2 },
    profileable: { type: 'bool', id: 3 }, architecture: { type: 'string', id: 4 }, uid: { type: 'int64', id: 9 },
  } },
  AppProcesses: { fields: { process: { rule: 'repeated', type: 'ProcessEntry', id: 1 } } },
} }, { arrays: true, longs: String }).AppProcesses as MessageTypeDefinition<object, { process: AppEntry[] }>;

/**
 * 功能：解析 ADB 应用进程快照，将真实资格与同设备的 ps 进程关联。
 * 输入：设备串号、track-app 首帧、ps -A -o PID,UID,ARGS 输出；只接纳可绑定到运行主包的进程。
 * 输出：按包名排序的 Debuggable/Profileable 行；过滤不合格、已退出及 UID 不符的进程。
 * 验证：node --test tests/profiler-session.test.js。
 */
export function readProcessCatalog(serial: string, snapshot: Buffer, ps: string): ProfileableProcess[] {
  const [header, ...lines] = ps.trim().split(/\r?\n/);
  if (!/^PID\s+UID\s+ARGS\s*$/.test(header)) throw new Error('Device ps output lacks PID, UID and ARGS columns');
  const live = new Map<number, { uid: number; packageName: string }>();
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+)\s*$/.exec(line);
    if (match) live.set(Number(match[1]), { uid: Number(match[2]), packageName: match[3] });
  }
  const rows: ProfileableProcess[] = [];
  for (const app of snapshotType.deserialize(snapshot).process) {
    const pid = Number(app.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || (!app.debuggable && !app.profileable)) continue;
    const process = live.get(pid);
    if (!process || (app.uid !== undefined && Number(app.uid) !== process.uid)) continue;
    rows.push({ serial, pid, name: process.packageName, packageName: process.packageName,
      manifestConfiguration: app.debuggable ? 'Debuggable' : 'Profileable', architecture: app.architecture ?? '' });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.pid - b.pid);
}
