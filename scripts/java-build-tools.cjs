/** 通用 Java 构建工具：使用构建环境、PATH 或已安装工具，不读取固定业务工程或调试窗口配置。 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

/** 功能：查找构建 Maven；输入显式环境或通用安装来源；输出实际文件，指定路径无效立即报错，不切换别的安装。 */
function findMaven(env = process.env) {
  const name = process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
  const home = env.MAVEN_HOME || env.M2_HOME;
  if (home) {
    if (!path.isAbsolute(home)) throw new Error('Maven home must be absolute: ' + home);
    const candidate = path.join(home, 'bin', name);
    if (!fs.statSync(candidate).isFile()) throw new Error('Invalid Maven home: ' + candidate);
    return candidate;
  }
  const candidates = [path.resolve(__dirname, '../tools/maven/bin', name), ...(env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.join(directory, name))];
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}

/** 功能：解析构建 JDK；输入显式环境及最低版本；输出实际 JDK。显式路径无效立即失败；未指定时发现通用安装，不读取业务工程。 */
function findJavaHome(env = process.env, minimumMajor = 17) {
  const explicit = env.JVM_DEBUGGER_JAVA_HOME || env.JAVA_HOME;
  const candidates = explicit ? [explicit] : (env.PATH || '').split(path.delimiter).filter(Boolean).map(directory => path.dirname(directory));
  if (!explicit && process.platform === 'win32') {
    const installations = path.join(env.ProgramFiles || 'C:\\Program Files', 'Eclipse Adoptium');
    if (fs.existsSync(installations)) candidates.push(...fs.readdirSync(installations, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(installations, entry.name)));
  }
  for (const home of new Set(candidates)) {
    if (!path.isAbsolute(home)) { if (explicit) throw new Error('Java home must be absolute: ' + home); continue; }
    const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    if (!explicit && !fs.existsSync(java)) continue;
    const result = spawnSync(java, ['-version'], { encoding: 'utf8', windowsHide: true });
    if (result.error || result.status !== 0) throw result.error || new Error('Selected Java failed: ' + java + '\n' + result.stderr);
    const match = /version\s+"(\d+)(?:\.(\d+))?/.exec(result.stdout + result.stderr);
    const major = match && (Number(match[1]) === 1 ? Number(match[2]) : Number(match[1]));
    if (major && major >= minimumMajor) return { home: path.resolve(home), java };
    if (explicit) throw new Error(`Selected Java requires JDK ${minimumMajor}+: ${java}`);
  }
  return undefined;
}

/** 功能：执行构建工具；输入命令、参数、工作目录及环境；输出完整日志或原错误，不通过 shell 拼接外部参数。 */
function run(command, args, cwd, env) {
  return new Promise((resolve, reject) => {
    let child;
    if (process.platform === 'win32' && /\.cmd$/i.test(command)) {
      if (/["%&|<>^!\r\n]/.test(command) || args.some(arg => /["%&|<>^!\r\n]/.test(arg))) throw new Error('Unsafe Maven command or argument');
      const shell = env.ComSpec || env.COMSPEC;
      if (!shell) throw new Error('ComSpec is required to execute Maven on Windows');
      const quoted = '"' + command + '" ' + args.map(arg => '"' + arg + '"').join(' ');
      child = spawn(shell, ['/d', '/v:off', '/s', '/c', '"' + quoted + '"'], { cwd, env, stdio: 'inherit', windowsHide: true, windowsVerbatimArguments: true });
    } else {
      child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
    }
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(path.basename(command) + ' exited with code ' + code)));
  });
}

/** 功能：建立构建环境；输入最低 Java 版本；输出精确 Maven/JDK，缺配置明确报错，不扫描业务工程。 */
function javaBuildEnvironment(minimumMajor = 17) {
  const maven = findMaven();
  if (!maven) throw new Error('Maven not found; set MAVEN_HOME or add mvn to PATH');
  const runtime = findJavaHome(process.env, minimumMajor);
  if (!runtime) throw new Error('Set JAVA_HOME to a build JDK ' + minimumMajor + '+');
  console.log('[java-build] Maven：' + maven + '；JDK：' + runtime.home);
  return { maven, ...runtime, env: { ...process.env, JAVA_HOME: runtime.home, PATH: path.dirname(runtime.java) + path.delimiter + (process.env.PATH || '') } };
}

module.exports = { findMaven, findJavaHome, run, javaBuildEnvironment };
