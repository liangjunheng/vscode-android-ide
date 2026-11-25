package dev.ktdebug.session

import com.sun.jdi.Bootstrap
import com.sun.jdi.VirtualMachine
import com.sun.jdi.connect.spi.ClosedConnectionException
import com.sun.jdi.connect.spi.Connection
import dev.ktdebug.util.Log
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

class ConnectException2(message: String) : Exception(message)

/** Connects JDI to a JVM: attach to `-agentlib:jdwp` sockets, or launch a JVM and attach to it. */
object VmConnector {

    /** 单次连接的资源所有者；取消直接关闭网络和启动进程，不依赖 Future 中断。 */
    class Operation {
        private var cancelled = false
        private var transferred = false
        private class Resource(val closeOnEnd: Boolean, val close: () -> Unit)
        private val cleanup = mutableListOf<Resource>()

        /** 功能：登记待交接资源；输入释放动作及会话结束是否仍需关闭；输出取消竞争时立即释放。 */
        fun own(closeOnEnd: Boolean = false, close: () -> Unit) {
            val accepted = synchronized(this) {
                check(!transferred) { "Connection ownership already transferred" }
                if (cancelled) false else { cleanup += Resource(closeOnEnd, close); true }
            }
            if (!accepted) {
                release(close)
                throw CancellationException("Debug connection cancelled")
            }
        }

        /** 功能：检查操作是否已取消；输出取消异常，禁止继续创建或发布资源。 */
        @Synchronized fun checkOpen() {
            if (cancelled) throw CancellationException("Debug connection cancelled")
        }

        /** 功能：将资源交给活动会话；输入服务器发布临界区；输出保留释放动作供会话结束调用。 */
        @Synchronized fun transfer() {
            checkOpen()
            check(!transferred) { "Connection ownership already transferred" }
            transferred = true
            cleanup.removeAll { !it.closeOnEnd }
        }

        /** 功能：取消未发布连接；输出关闭登记资源，已交接资源仅由活动会话释放。 */
        fun cancel() = close(allowTransferred = false)

        /** 功能：释放所有仍归本对象持有的资源；输出逆序关闭，重复调用无副作用。 */
        fun close() = close(allowTransferred = true)

        /** 功能：认领资源释放；输入是否允许释放已交接资源；输出在锁外逆序清理。 */
        private fun close(allowTransferred: Boolean) {
            val pending = synchronized(this) {
                if (cancelled || (transferred && !allowTransferred)) return
                cancelled = true
                cleanup.asReversed().toList().also { cleanup.clear() }
            }
            pending.forEach { release(it.close) }
        }

        /** 功能：释放已登记资源；输入释放动作；输出原始清理异常的警告而不覆盖连接首错。 */
        private fun release(close: () -> Unit) {
            try { close() } catch (e: Exception) { Log.warn("Connection resource cleanup failed", e) }
        }
    }

    /**
     * 功能：以自有可关闭 socket 完成单次 JDWP 握手，再经 JDI 公共接口建立 VM。
     * 输入：目标、可选连接/握手期限和唯一操作；缺省不附加期限，取消直接关闭 socket。
     * 输出：由操作持有传输的 VM；拒绝连接、RST、EOF 与错误握手均保留原异常及 cause，不重试。
     * 结束仅关闭传输，由 JDI 收包线程清理本地镜像；不在断连后发送 Dispose 或等待远端确认。
     * 验证：源码锁用例检查精确逆变换；本次不运行握手、取消或设备测试。
     */
    fun attach(host: String, port: Int, timeoutMs: Int?, operation: Operation): VirtualMachine {
        val socket = Socket()
        operation.own(closeOnEnd = true) { socket.close() }
        val deadline = timeoutMs?.takeIf { it > 0 }?.let { System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(it.toLong()) }
        var handshaking = false
        try {
            operation.checkOpen()
            socket.connect(InetSocketAddress(host, port), remainingTimeout(deadline))
            handshaking = true
            socket.soTimeout = remainingTimeout(deadline)
            val greeting = "JDWP-Handshake".toByteArray(Charsets.US_ASCII)
            socket.getOutputStream().write(greeting)
            val reply = ByteArray(greeting.size)
            var offset = 0
            while (offset < reply.size) {
                socket.soTimeout = remainingTimeout(deadline)
                val count = socket.getInputStream().read(reply, offset, reply.size - offset)
                if (count < 0) throw IOException("handshake failed - connection prematurally closed")
                offset += count
            }
            if (!reply.contentEquals(greeting)) throw IOException("handshake failed - unrecognized message from target VM")
            handshaking = false
            socket.soTimeout = 0
            socket.tcpNoDelay = true
            operation.checkOpen()
            val vm = Bootstrap.virtualMachineManager().createVirtualMachine(SocketConnection(socket))
            // 传输关闭会唤醒 JDI 的收包线程，由其结束本地 VM 镜像；不再对已关闭通道发送 Dispose。
            operation.checkOpen()
            return vm
        } catch (e: Exception) {
            operation.cancel()
            val detail = "${e.javaClass.name}:${e.message ?: ""}"
            val message = if (handshaking) "JDWP handshake failed at $host:$port ($detail)"
                else "Could not attach to JVM at $host:$port ($detail)."
            Log.warn(message, e)
            throw ConnectException2(message).also { it.initCause(e) }
        }
    }

    /** 功能：计算显式总期限的剩余毫秒；输入单调时钟期限；输出 socket 超时或明确超时异常。 */
    private fun remainingTimeout(deadline: Long?): Int {
        if (deadline == null) return 0
        val remaining = deadline - System.nanoTime()
        if (remaining <= 0) throw java.net.SocketTimeoutException("JDWP connection timed out")
        return TimeUnit.NANOSECONDS.toMillis(remaining).coerceIn(1, Int.MAX_VALUE.toLong()).toInt()
    }

    /** JDI 公共传输接口：包读写各自串行，关闭不取读写锁，可立即中止阻塞。 */
    private class SocketConnection(private val socket: Socket) : Connection() {
        private val readLock = Any()
        private val writeLock = Any()

        /**
         * 功能：串行读取完整 JDWP 包。
         * 输出：包首 EOF 为空包；长度限定为 JDI byte[] 可表达的 11..Int.MAX_VALUE，截断和关闭抛错。
         * 协议没有业务负载上限；按实际收到的字节增长缓冲，禁止仅凭远端声明长度预分配巨型数组。
         */
        override fun readPacket(): ByteArray = synchronized(readLock) {
            io {
                val input = socket.getInputStream()
                val header = ByteArray(4)
                val first = input.read()
                if (first < 0) return@io ByteArray(0)
                header[0] = first.toByte()
                readFully(header, 1, 3)
                val size = ByteBuffer.wrap(header).int.toLong() and 0xffff_ffffL
                if (size !in 11L..Int.MAX_VALUE.toLong()) throw IOException("Invalid JDWP packet length: $size")
                val received = java.io.ByteArrayOutputStream()
                received.write(header)
                val chunk = ByteArray(DEFAULT_BUFFER_SIZE)
                var remaining = size.toInt() - header.size
                while (remaining > 0) {
                    val count = input.read(chunk, 0, minOf(chunk.size, remaining))
                    if (count < 0) throw EOFException("JDWP packet truncated")
                    received.write(chunk, 0, count)
                    remaining -= count
                }
                received.toByteArray()
            }
        }

        /** 功能：读取包内精确字节数；输入缓冲区范围；输出截断包时的 EOF 原因。 */
        private fun readFully(bytes: ByteArray, offset: Int, length: Int) {
            var position = offset
            while (position < offset + length) {
                val count = socket.getInputStream().read(bytes, position, offset + length - position)
                if (count < 0) throw EOFException("JDWP packet truncated")
                position += count
            }
        }

        /** 功能：原子写出一份 JDWP 包；输入 JDI 数据包；输出非法长度时拒绝写入。 */
        override fun writePacket(packet: ByteArray) {
            synchronized(writeLock) {
                io {
                    require(packet.size >= 11) { "JDWP packet is shorter than its header" }
                    val size = ByteBuffer.wrap(packet).int
                    require(size in 11..packet.size) { "Invalid JDWP packet length: $size" }
                    socket.getOutputStream().write(packet, 0, size)
                }
            }
        }

        /** 功能：执行传输 I/O；输入读写动作；输出本地关闭统一为 JDI ClosedConnectionException。 */
        private fun <T> io(action: () -> T): T {
            if (!isOpen()) throw ClosedConnectionException("JDWP connection is closed")
            try {
                val result = action()
                if (!isOpen()) throw ClosedConnectionException("JDWP connection is closed")
                return result
            } catch (e: IOException) {
                if (!isOpen()) throw ClosedConnectionException("JDWP connection is closed").also { it.initCause(e) }
                throw e
            }
        }

        /** 功能：无锁关闭网络；输出阻塞读写立即结束，允许重复调用。 */
        override fun close() = socket.close()

        /** 功能：查询本地传输关闭状态；输出 JDI 所需的连接可用标志。 */
        override fun isOpen(): Boolean = !socket.isClosed
    }

    data class Launched(val vm: VirtualMachine, val process: Process)

    /**
     * 功能：启动自有 JVM 并连接其动态 JDWP 端口；输入配置、唯一操作及输出回调。
     * 输出：进程和 VM 在发布前归操作持有；取消、启动失败及等待异常由调用方取消操作回收资源。
     */
    fun launch(config: SessionConfig, operation: Operation, output: (String, String) -> Unit): Launched {
        operation.checkOpen()
        val mainClass = config.mainClass ?: throw ConnectException2("'mainClass' is required for launch")
        val java = config.javaExec ?: File(System.getProperty("java.home"), "bin/java").path
        val classpath = config.classPaths?.takeIf { it.isNotEmpty() }
            ?: ClasspathResolver.resolve(config.projectRoot ?: throw ConnectException2("'projectRoot' is required to compute a classpath"), output, operation)
        if (classpath.isEmpty()) throw ConnectException2("Empty classpath. Build the project first or set 'classPaths'.")

        operation.checkOpen()
        val argFile = Files.createTempFile("kda-classpath", ".args").toFile().apply { deleteOnExit() }
        argFile.writeText("-cp \"" + classpath.joinToString(File.pathSeparator).replace("\\", "\\\\") + "\"\n")
        val cmd = mutableListOf(java)
        cmd += config.vmArgs
        cmd += "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0"
        config.modulePaths?.takeIf { it.isNotEmpty() }?.let { cmd += listOf("--module-path", it.joinToString(File.pathSeparator)) }
        cmd += "@${argFile.absolutePath}"
        cmd += mainClass
        cmd += config.args
        Log.info("Launching: ${cmd.joinToString(" ")} (classpath: ${classpath.size} entries)")

        val pb = ProcessBuilder(cmd)
        (config.cwd ?: config.projectRoot)?.let { pb.directory(it.toFile()) }
        pb.environment().putAll(config.env)
        operation.checkOpen()
        val process = pb.start()
        operation.own { process.destroyForcibly() }
        operation.own(closeOnEnd = true) { process.outputStream.close() }
        operation.own(closeOnEnd = true) { process.inputStream.close() }
        operation.own(closeOnEnd = true) { process.errorStream.close() }

        val port = CompletableFuture<Int>()
        operation.own { port.completeExceptionally(CancellationException("Debug launch cancelled")) }
        val listening = Regex("Listening for transport dt_socket at address: (?:[^:]*:)?(\\d+)")
        Thread({
            try {
                process.inputStream.bufferedReader().useLines { lines ->
                    for (line in lines) {
                        val m = listening.find(line)
                        if (m != null && !port.isDone) port.complete(m.groupValues[1].toInt())
                        else output(line + "\n", "stdout")
                    }
                }
                port.completeExceptionally(ConnectException2("Debuggee stdout closed before reporting a JDWP port"))
            } catch (e: Exception) {
                port.completeExceptionally(e)
                Log.warn("Debuggee stdout closed", e)
            }
        }, "kda-stdout").apply { isDaemon = true }.start()
        Thread({
            try {
                process.errorStream.bufferedReader().useLines { lines -> lines.forEach { output(it + "\n", "stderr") } }
            } catch (e: Exception) {
                Log.warn("Debuggee stderr closed", e)
            }
        }, "kda-stderr").apply { isDaemon = true }.start()
        process.onExit().thenRun { if (!port.isDone) port.completeExceptionally(ConnectException2("Debuggee exited with code ${process.exitValue()} before the debugger could attach")) }

        val p = try {
            port.get(60, TimeUnit.SECONDS)
        } catch (e: Exception) {
            operation.cancel()
            if (e is InterruptedException) Thread.currentThread().interrupt()
            if (e is TimeoutException) throw ConnectException2("Debuggee did not open a JDWP port within 60s").also { it.initCause(e) }
            if (e is java.util.concurrent.ExecutionException) throw e.cause ?: e
            throw e
        }
        return Launched(attach("127.0.0.1", p, config.timeoutMs, operation), process)
    }
}

/** 解析 launch 的运行时类路径；Maven/Gradle 失败直接返回原错误，不使用不完整类路径继续启动。 */
object ClasspathResolver {
    /** 功能：解析运行时类路径；输入项目、输出及连接操作；输出构建子进程受取消管理，失败不降级。 */
    fun resolve(root: Path, output: (String, String) -> Unit, operation: VmConnector.Operation): List<String> {
        val dir = root.toFile()
        val result = LinkedHashSet<String>()
        val outputs = listOf(
            "target/classes", "build/classes/kotlin/main", "build/classes/java/main", "build/resources/main",
            "out/production/classes", "out/production/resources",
        ).map { File(dir, it) }.filter { it.isDirectory }.map { it.absolutePath }
        result += outputs
        try {
            when {
                File(dir, "pom.xml").isFile -> result += maven(dir, output, operation)
                File(dir, "build.gradle.kts").isFile || File(dir, "build.gradle").isFile -> result += gradle(dir, output, operation)
            }
        } catch (e: Exception) {
            operation.checkOpen()
            Log.warn("Classpath resolution failed", e)
            throw e
        }
        return result.filter { File(it).exists() }
    }

    /** 功能：调用 Maven 解析类路径；输入项目、输出和取消资源所有者；输出依赖路径。 */
    private fun maven(dir: File, output: (String, String) -> Unit, operation: VmConnector.Operation): List<String> {
        operation.checkOpen()
        val out = Files.createTempFile("kda-mvn-cp", ".txt").toFile().apply { deleteOnExit() }
        val wrapper = File(dir, if (isWindows()) "mvnw.cmd" else "mvnw")
        val mvn = if (wrapper.isFile) wrapper.absolutePath else if (isWindows()) "mvn.cmd" else "mvn"
        output("[kotlin-debug] Resolving classpath with Maven …\n", "console")
        run(dir, listOf(mvn, "-q", "-DincludeScope=runtime", "-Dmdep.outputFile=${out.absolutePath}", "dependency:build-classpath"), operation)
        return out.readText().trim().split(File.pathSeparator).filter { it.isNotBlank() }
    }

    /** 功能：调用 Gradle 解析类路径；输入项目、输出和取消资源所有者；输出依赖路径。 */
    private fun gradle(dir: File, output: (String, String) -> Unit, operation: VmConnector.Operation): List<String> {
        operation.checkOpen()
        val init = Files.createTempFile("kda-init", ".gradle").toFile().apply { deleteOnExit() }
        init.writeText(
            """
            allprojects {
                tasks.register("kdaPrintClasspath") {
                    doLast {
                        def ss = project.extensions.findByName("sourceSets")
                        if (ss != null && ss.findByName("main") != null) {
                            println("KDA_CP=" + ss.main.runtimeClasspath.asPath)
                        }
                    }
                }
            }
            """.trimIndent()
        )
        val wrapper = File(dir, if (isWindows()) "gradlew.bat" else "gradlew")
        val gradle = if (wrapper.isFile) wrapper.absolutePath else "gradle"
        output("[kotlin-debug] Resolving classpath with Gradle …\n", "console")
        val text = run(dir, listOf(gradle, "-q", "--init-script", init.absolutePath, "kdaPrintClasspath"), operation)
        return text.lines().filter { it.startsWith("KDA_CP=") }
            .flatMap { it.removePrefix("KDA_CP=").split(File.pathSeparator) }.filter { it.isNotBlank() }
    }

    /** 功能：运行受操作所有权管理的构建子进程；输入目录与命令；输出完整结果或单次原错误。 */
    private fun run(dir: File, cmd: List<String>, operation: VmConnector.Operation): String {
        operation.checkOpen()
        val p = ProcessBuilder(cmd).directory(dir).redirectErrorStream(true).start()
        operation.own { p.destroyForcibly() }
        p.outputStream.close()
        try {
            val text = p.inputStream.bufferedReader().use { it.readText() }
            val exitCode = p.waitFor()
            operation.checkOpen()
            if (exitCode != 0) throw IOException("${cmd.joinToString(" ")} failed:\n${text.takeLast(2000)}")
            return text
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw e
        } finally {
            if (p.isAlive) p.destroyForcibly()
        }
    }

    private fun isWindows() = System.getProperty("os.name").lowercase().contains("win")
}
