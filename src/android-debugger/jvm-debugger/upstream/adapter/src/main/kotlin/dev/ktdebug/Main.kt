package dev.ktdebug

import dev.ktdebug.dap.KotlinDebugServer
import dev.ktdebug.util.Log
import org.eclipse.lsp4j.debug.launch.DSPLauncher
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.Executors
import kotlin.system.exitProcess

/**
 * 功能：启动 Kotlin 调试适配器；输入命令行参数；输出以标准流或回环 TCP 承载 DAP，会话结束释放其传输。
 *
 *   java -jar kotlin-debug-adapter.jar                  # 标准输入/输出 DAP（VS Code 使用）
 *   java -jar kotlin-debug-adapter.jar --port 4711      # TCP DAP，每条连接一个会话
 *   java -jar kotlin-debug-adapter.jar --log-file /tmp/kda.log --log-level DEBUG
 */
fun main(args: Array<String>) {
    var port: Int? = null
    var i = 0
    while (i < args.size) {
        when (args[i]) {
            "--port" -> port = args.getOrNull(++i)?.toIntOrNull()
            "--log-file" -> args.getOrNull(++i)?.let(Log::logToFile)
            "--log-level" -> args.getOrNull(++i)?.let { lvl ->
                runCatching { Log.level = Log.Level.valueOf(lvl.uppercase()) }
            }
            "--version" -> { println(VERSION); return }
        }
        i++
    }

    if (!jdiAvailable()) {
        System.err.println(
            "The Kotlin debug adapter needs a full JDK (module jdk.jdi), but it is running on " +
                "'${System.getProperty("java.home")}' which does not provide it. Point " +
                "'gradleJavaHome' in .vscode/android-ide.local.json (or JAVA_HOME if unset) at a JDK 17+ installation."
        )
        exitProcess(2)
    }

    Log.info("Kotlin debug adapter $VERSION starting on Java ${System.getProperty("java.version")} (${System.getProperty("java.home")})")

    if (port != null) {
        ServerSocket(port, 50, InetAddress.getLoopbackAddress()).use { server ->
            Log.info("Listening for DAP clients on port ${server.localPort}")
            while (true) {
                val socket = server.accept()
                Thread({ socket.use { runSession(it.getInputStream(), it.getOutputStream()) } }, "dap-session").start()
            }
        }
    } else {
        // Anything printed to System.out would corrupt the protocol stream.
        val protocolOut = System.out
        System.setOut(System.err)
        runSession(System.`in`, protocolOut)
        exitProcess(0)
    }
}

const val VERSION = "2.0.0"

private fun jdiAvailable(): Boolean =
    runCatching { Class.forName("com.sun.jdi.Bootstrap") }.isSuccess

/**
 * 功能：承载一条 DAP 传输，并在启动失败、EOF 或传输错误时收敛服务器和协议执行器。
 * 输入：调用方拥有的协议流；输出不关闭调用方流，释放本会话所有执行器。
 */
fun runSession(input: InputStream, output: OutputStream) {
    val server = KotlinDebugServer()
    val io = Executors.newCachedThreadPool { r -> Thread(r, "dap-io").apply { isDaemon = true } }
    try {
        val launcher = DSPLauncher.createServerLauncher(server, input, output, io, null)
        server.connect(launcher.remoteProxy)
        launcher.startListening().get()
    } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        Log.warn("DAP session interrupted", e)
    } catch (e: Exception) {
        Log.warn("DAP connection closed", e)
    } finally {
        try { server.shutdown() } finally { io.shutdownNow() }
    }
}
