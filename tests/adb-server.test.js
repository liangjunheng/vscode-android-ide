// 功能点：CodeLLDB 与扩展共享同一个 ADB 端口，不创建或停止服务。
// 受影响对象：ensureAdbServer、adbServerPort、stopAdbServer。
// 复现路径：Node >= 22，隔离进程环境加载生产模块，分别提供默认、自定义及无效 TCP 端点。
// 测试范围：默认端口、显式端口、已有变量、停用与外部覆盖，不连接真实设备。
// 执行入口：node --test tests/adb-server.test.js。
// 预期结果：CodeLLDB 继承同一端口，停用恢复原值且不改 ADB_SERVER_SOCKET。
// 判据：所有端口、错误和环境断言通过；出现额外模块依赖或改写外部变量即失败。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transformSync } = require('esbuild');

const source = transformSync(fs.readFileSync(path.join(__dirname, '../src/adb-server/adb-server.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;

/** 功能：以独立环境加载共享端口逻辑；输入 ADB 环境；输出真实模块，不访问本机 SDK 或设备；验证：本文件。 */
function load(env) {
  const module = { exports: {} };
  vm.runInNewContext(source, { module, exports: module.exports, process: { env }, require(id) {
    assert.equal(id, '../sdk');
    return { adbPath: () => 'fixture-adb' };
  } });
  return module.exports;
}

test('默认和自定义端口都同步给 CodeLLDB，停用恢复原值', async () => {
  for (const [env, port] of [[{}, 5037], [{ ADB_SERVER_SOCKET: 'tcp:127.0.0.1:15037', ANDROID_ADB_SERVER_PORT: '5037' }, 15037]]) {
    const initial = { ...env }, adb = load(env);
    assert.equal(await adb.ensureAdbServer(), port);
    assert.equal(await adb.ensureAdbServer(), port);
    assert.equal(adb.adbServerPort(), port);
    assert.equal(env.ANDROID_ADB_SERVER_PORT, String(port));
    assert.equal(env.ADB_SERVER_SOCKET, initial.ADB_SERVER_SOCKET);
    await adb.stopAdbServer();
    assert.deepEqual(env, initial);
  }
});

test('无效端点不改环境，停用不覆盖外部修改', async () => {
  const invalid = { ADB_SERVER_SOCKET: 'tcp:localhost:65536', ANDROID_ADB_SERVER_PORT: '15037' };
  await assert.rejects(load(invalid).ensureAdbServer(), /非法 ADB server 端口/);
  assert.equal(invalid.ANDROID_ADB_SERVER_PORT, '15037');
  const env = {}, adb = load(env);
  await adb.ensureAdbServer();
  env.ANDROID_ADB_SERVER_PORT = '12345';
  await adb.stopAdbServer();
  assert.equal(env.ANDROID_ADB_SERVER_PORT, '12345');
});
