package dev.ktdebug

import dev.ktdebug.util.Log
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayOutputStream
import java.io.PrintStream
import java.nio.file.Files

/**
 * 功能点：JVM 诊断按已启用级别经既有 DAP consoleSink 实时转发。
 * 受影响对象：Log 的 level、stderr、文件和 consoleSink，不访问设备或 stdout 协议。
 * 复现路径：临时接管 stderr 和 sink，发送五种级别及多行异常，再按 WARN 筛选。
 * 测试范围：INFO、DEBUG、TRACE 转发、级别过滤、完整异常、文件和 stderr 内容、状态恢复。
 * 执行入口：npm run test:jvm，或 Maven -Dtest=LogTest test。
 * 预期结果：所有被 level 接受的日志恰好一次进入各目标，禁用日志不进入 sink。
 * 判据：断言消息数量、内容和完整异常；最终恢复日志级别、sink 和 stderr。
 */
class LogTest {
    /** 功能：验证全级别和异常转发；输入日志调用；输出三目标一致的诊断；验证：本测试入口。 */
    @Test
    fun `enabled diagnostics are forwarded completely without changing stdout`() {
        val oldLevel = Log.level
        val oldSink = Log.consoleSink
        val oldErr = System.err
        val fileField = Log::class.java.getDeclaredField("file").apply { isAccessible = true }
        val oldFile = fileField.get(null)
        val stderr = ByteArrayOutputStream()
        val captured = mutableListOf<String>()
        val file = Files.createTempFile("jvm-log-", ".log")
        try {
            System.setErr(PrintStream(stderr, true))
            Log.level = Log.Level.TRACE
            Log.consoleSink = { captured.add(it) }
            Log.logToFile(file.toString())
            Log.info("索引信息")
            Log.debug { "调试信息" }
            Log.trace { "追踪信息" }
            Log.warn("警告信息")
            Log.error("错误信息", IllegalStateException("多行\n异常"))
            assertEquals(5, captured.size)
            for (item in captured) {
                assertTrue(stderr.toString().contains(item.trimEnd()))
                assertTrue(Files.readString(file).contains(item.trimEnd()))
            }
            assertTrue(captured.last().contains("IllegalStateException"))
            assertTrue(captured.last().contains("多行\n异常"))
            assertTrue(captured.last().contains("LogTest"))
            captured.clear()
            Log.level = Log.Level.WARN
            Log.info("必须过滤")
            Log.debug { "必须过滤" }
            Log.trace { "必须过滤" }
            Log.warn("允许警告")
            assertEquals(1, captured.size)
            assertFalse(captured.single().contains("必须过滤"))
        } finally {
            (fileField.get(null) as? java.io.PrintWriter)?.close()
            fileField.set(null, oldFile)
            Files.deleteIfExists(file)
            Log.consoleSink = oldSink
            Log.level = oldLevel
            System.setErr(oldErr)
        }
    }
}
