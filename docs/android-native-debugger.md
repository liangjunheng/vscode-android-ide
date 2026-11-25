# Android 调试核心架构

## 唯一入口与会话关系

公开 Android 配置统一使用 `android-debug`，提供 Native、JVM、Dual 三种模式的 Launch/Attach。`android-jvm` 是内置 JVM 引擎的真实配置类型；`lldb` 是外部 CodeLLDB 扩展的真实配置类型，不由本扩展实现 Native DAP。

Dual 先确认设备、包名与 PID，再并行进行两条准备链：

```text
目标确认
├─ JVM：共享 JDK、内置 JAR、源码索引、JDWP 转发与附加
└─ Native：目标 PID ELF 架构、项目符号、lldb-server 部署
       ↓
JVM 主会话 attach/configurationDone
       ↓
CodeLLDB Native 子会话 attach/configurationDone
       ↓
整组连接完成
```

Native-only 由 CodeLLDB 直接作为根会话，JVM-only 只创建 JVM 根会话。普通外部调试配置保持原适配器，不经过 Android 旧字段转换。

## 模块职责

- `src/android-debugger/debugging.ts`：唯一运行所有者，解析目标、关联真实引擎响应、创建父子会话、统一取消与结束。
- `src/android-debugger/device.ts`：设备、进程、应用启动、JDWP 转发与 Native-only 等待进程恢复。Native 架构只读目标进程 ELF，不猜设备默认 ABI。
- `src/android-debugger/jvm-debugger/adapter.ts`：启动内置 JVM 适配器，复用 Gradle JDK，诊断进入同一个 Android Attach 通道。
- `src/android-debugger/jvm-debugger/upstream/adapter`：JDI/JDWP 与 JVM DAP。连接取消直接关闭自有传输；连接、活动和结束归入同一生命周期。
- `src/android-debugger/native-debugger/adapter.ts`：符号与工具链准备，生成标准 CodeLLDB 配置，不代理 Native 调试请求。
- `src/android-debugger/native-debugger/upstream/src/android.ts`：仅保留显式设备 ADB、APK 包名、独占 lldb-server 部署与回收三个 API。
- `src/android-debugger/native-debugger/forwardLease.ts`：根据本次 LLDB 平台日志和当前映射核对转发归属，只释放可证明属于本次的资源。

## 已移除的路径

已删除旧 Native DAP 父代理、旧设备/ABI 选择上下文、重复生命周期监听、旧 Java 扩展依赖安装器、独立 JDWP 实现与无调用工具函数。旧 `android-tools` 调试类型、`androidMode`、`androidTarget` 转换、ABI 映射命令和变量不再注册。

不再生成或部署自定义 C launcher；普通扩展构建不调用 NDK/clang。Native 调试时仍使用已安装 NDK 自带的对应 ABI `lldb-server`，它是设备端调试服务，不是被删除的辅助程序。

`upstream/source` 与 `SOURCE_LOCK.json` 保留为不可修改的上游来源和许可证据，不进入运行调用链；不能把来源快照当成仍启用的兼容实现。

## 符号与失败语义

显式符号路径、项目本机符号配置、自动项目产物发现按配置职责选择，不在失败后切换范围。只加载与实际进程 ABI 匹配、包含调试信息的项目库；同名产物按修改时间选择最新项。最终库逐项输出绝对路径。

Dual 无项目符号时不部署 Native server、不启动 Native 子会话。JVM Attach 完成后输出黄色警告说明原因。这是用户要求的明确行为，不是 Native 连接失败后的降级。Native-only 可以无项目符号附加实际进程。

有符号但部署或连接失败时保留首个真实错误，统一结束并回收，不重试、不切换引擎、不伪装 JVM-only 成功。真实 `stopped` 事件不是连接失败，也不被编排器自动继续。

## 构建资源

`compile`、`watch`、F5 预任务与发布链生成 JVM/Gradle Tooling 聚合 JAR并检查 ADB、scrcpy、许可证和打包资源。构建链不编译或执行测试。测试命令独立保留。

## 验证设计与当前状态

核心回归入口分别为 `tests/android-debugging.test.js`、`tests/android-device.test.js`、`tests/native-codelldb.test.js`、`tests/native-runtime.test.js`、`tests/native-forward-lease.test.js`、`tests/extension-resources.test.js`，以及 JVM 源码锁和独立 JVM 测试入口。正常、取消、提前退出、迟到资源、首错保留、无符号和精确回收必须分别验证。

本次按用户明确的强制跳过授权，未执行测试、类型检查、构建、独立评审或设备验证。历史测试数字不证明当前代码可用。

直接 exec 的 PID 回执仅证明远端进程归属。启动命令使用 lldb-server 原生 `--socket-file`：它在 bind/listen 成功后原子发布本轮独占回执。宿主限时检查文件，只有内容精确匹配本轮 socket 且服务未退出才交付 CodeLLDB 配置；期间支持取消，空文件/错误内容/提前退出/超时不连接。检查间隔不是固定启动等待，也不重试连接。CodeLLDB 的真实 attach/configurationDone 仍是实际附加成功判据。本次仅代码与导入图静态检查，未做真机监听/断点验收。
