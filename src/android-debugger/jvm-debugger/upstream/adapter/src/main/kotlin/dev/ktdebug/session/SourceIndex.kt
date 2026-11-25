package dev.ktdebug.session

import dev.ktdebug.util.Log
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes
import java.util.concurrent.ConcurrentHashMap

/**
 * Index of the local Kotlin/Java sources.
 *
 * The JVM only knows a class's *source file name* and its *package*; it does not know where the
 * file lives on this machine (the app may have been built elsewhere, e.g. in CI or a container).
 * We therefore map `(package, file name)` <-> local path, which works for remote attach as long as
 * the workspace contains the same sources. Kotlin does not require the directory layout to match
 * the package, so the package is read from each file's `package` directive.
 */
class SourceIndex(private val roots: List<Path>) {
    data class SourceFile(val path: Path, val packageName: String, val fileName: String, val jvmName: String? = null) {
        val packageDir: String get() = packageName.replace('.', '/')

        /** JVM class holding this file's top-level functions/properties (`OrdersKt`). */
        val facadeClass: String
            get() {
                val simple = jvmName ?: (fileName.removeSuffix(".kt").replaceFirstChar { it.uppercaseChar() }
                    .map { if (it.isLetterOrDigit() || it == '_') it else '_' }.joinToString("") + "Kt")
                return if (packageName.isEmpty()) simple else "$packageName.$simple"
            }
    }

    private val byKey = ConcurrentHashMap<String, MutableList<Path>>()   // "com/x/Foo.kt"
    private val byName = ConcurrentHashMap<String, MutableList<Path>>()  // "Foo.kt"
    private val parsed = ConcurrentHashMap<Path, Pair<Long, SourceFile>>()
    private val packages = ConcurrentHashMap.newKeySet<String>()

    /** Packages declared by project sources; used for "just my code" style decisions. */
    val projectPackages: Set<String> get() = packages

    @Volatile var fileCount = 0
        private set

    /**
     * 功能：遍历并建立 Kotlin/Java 源码索引。
     * 输入：可选取消检查回调；回调在目录、文件和文件读取边界执行。
     * 输出：当前索引；取消或遍历/读取失败原样抛出，不把失败当作空索引。
     * 验证：由 JVM 源码锁测试静态核对适配片段和摘要；本次按要求不执行测试。
     */
    fun build(cancellationCheck: () -> Unit = {}): SourceIndex {
        val start = System.currentTimeMillis()
        cancellationCheck()
        val walkRoots = roots.map { cancellationCheck(); it.toAbsolutePath().normalize() }.distinct()
        // 只去重真正进入的目录：显式传入 build 等源码根时仍可遍历，不能被父根的默认排除误删。
        val visitedDirectories = HashSet<Path>()

        for (root in walkRoots) {
            cancellationCheck()
            if (!Files.readAttributes(root, BasicFileAttributes::class.java).isDirectory) {
                throw java.io.IOException("Source root is not a directory: $root")
            }
            try {
                Files.walkFileTree(root, object : SimpleFileVisitor<Path>() {
                    /** 功能：检查取消并去重目录；输入遍历目录；输出跳过默认排除目录及已遍历子树。 */
                    override fun preVisitDirectory(dir: Path, attrs: BasicFileAttributes): FileVisitResult {
                        cancellationCheck()
                        val name = dir.fileName?.toString()
                        if (dir != root && name != null && name in SKIPPED_DIRS) return FileVisitResult.SKIP_SUBTREE
                        return if (visitedDirectories.add(dir)) FileVisitResult.CONTINUE else FileVisitResult.SKIP_SUBTREE
                    }

                    /** 功能：检查取消并索引源码；输入当前文件；输出继续遍历，达到既有容量边界时明确失败。 */
                    override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                        cancellationCheck()
                        val n = file.fileName.toString()
                        if (n.endsWith(".kt") || n.endsWith(".java")) {
                            if (fileCount >= MAX_FILES) throw java.io.IOException("Source index exceeds $MAX_FILES files")
                            add(file, cancellationCheck)
                        }
                        return FileVisitResult.CONTINUE
                    }

                    /** 功能：传播遍历失败；输入失败路径与原异常；输出取消优先检查后抛出原始读取错误。 */
                    override fun visitFileFailed(file: Path, exc: java.io.IOException): FileVisitResult {
                        cancellationCheck()
                        throw exc
                    }

                    /** 功能：在目录读取结束检查取消和失败；输入目录及可选异常；输出继续或原异常。 */
                    override fun postVisitDirectory(dir: Path, exc: java.io.IOException?): FileVisitResult {
                        cancellationCheck()
                        if (exc != null) throw exc
                        return FileVisitResult.CONTINUE
                    }
                })
            } catch (e: java.util.concurrent.CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.warn("Failed to index sources under $root", e)
                throw e
            }
        }
        cancellationCheck()
        Log.info("Indexed $fileCount source files in ${packages.size} packages under ${walkRoots.joinToString()} (${System.currentTimeMillis() - start} ms)")
        return this
    }

    /** 功能：把一个源码文件加入索引；输入文件和取消检查；输出更新文件名、包名及文件计数。 */
    private fun add(file: Path, cancellationCheck: () -> Unit) {
        cancellationCheck()
        val info = info(file, cancellationCheck) ?: return
        cancellationCheck()
        fileCount++
        byKey.computeIfAbsent(key(info.packageDir, info.fileName)) { mutableListOf() }.add(info.path)
        byName.computeIfAbsent(info.fileName) { mutableListOf() }.add(info.path)
        packages.add(info.packageName)
    }

    /**
     * 功能：解析并缓存源码的包名和 JVM 文件名。
     * 输入：源码路径及可选取消检查；源码可以位于索引根之外。
     * 输出：源码元数据；读取失败直接抛出，取消在读取边界传播。
     * 验证：由 JVM 源码锁测试静态核对适配片段和摘要；本次按要求不执行测试。
     */
    fun info(file: Path, cancellationCheck: () -> Unit = {}): SourceFile? {
        cancellationCheck()
        val path = file.toAbsolutePath().normalize()
        val modified = Files.getLastModifiedTime(path).toMillis()
        cancellationCheck()
        parsed[path]?.let { (mtime, info) -> if (mtime == modified) return info }
        val text = readSource(path, cancellationCheck)
        cancellationCheck()
        val info = SourceFile(path, parsePackage(text), path.fileName.toString(), JVM_NAME.find(text.take(16_384))?.groupValues?.get(1))
        parsed[path] = modified to info
        if (info.packageName.isNotEmpty()) packages.add(info.packageName)
        return info
    }

    /** 功能：按 UTF-8 分块读取源码；输入路径及取消检查；输出文本，取消或解码/读取失败直接传播。 */
    private fun readSource(path: Path, cancellationCheck: () -> Unit): String {
        cancellationCheck()
        val text = StringBuilder()
        val buffer = CharArray(DEFAULT_BUFFER_SIZE)
        Files.newBufferedReader(path, Charsets.UTF_8).use { reader ->
            while (true) {
                cancellationCheck()
                val count = reader.read(buffer)
                cancellationCheck()
                if (count < 0) break
                text.append(buffer, 0, count)
            }
        }
        return text.toString()
    }

    /** Indexed Kotlin files (for top-level/extension function lookup during evaluation). */
    fun kotlinFiles(): List<SourceFile> =
        byName.values.flatten().filter { it.toString().endsWith(".kt") }.mapNotNull { parsed[it.toAbsolutePath().normalize()]?.second }

    /** Cheap text search used to narrow candidate files (content cached by modification time). */
    fun fileMentions(file: SourceFile, word: String): Boolean {
        val text = runCatching { Files.readString(file.path) }.getOrNull() ?: return false
        return Regex("\\b${Regex.escape(word)}\\b").containsMatchIn(text)
    }

    /**
     * Finds the local file for a JVM source position: the file name plus the package directory
     * reported by the class (may be null/unknown). Falls back to a unique file-name match.
     */
    fun resolve(packageDir: String?, fileName: String): Path? {
        if (packageDir != null) {
            byKey[key(packageDir, fileName)]?.let { return pickBest(it) }
        }
        val candidates = byName[fileName] ?: return null
        return if (candidates.size == 1 || packageDir == null) pickBest(candidates) else null
    }

    private fun pickBest(paths: List<Path>): Path =
        paths.firstOrNull { it.toString().replace('\\', '/').contains("/src/main/") } ?: paths.first()

    private fun key(packageDir: String, fileName: String) =
        if (packageDir.isEmpty()) fileName else "$packageDir/$fileName"

    companion object {
        private const val MAX_FILES = 300_000
        val SKIPPED_DIRS = setOf(
            ".git", ".gradle", ".idea", ".vscode", ".svn", ".hg", "node_modules", "build", "target",
            "out", ".kotlin", ".mvn", "dist", "bin", ".settings"
        )

        private val BLOCK_COMMENT = Regex("/\\*.*?\\*/", RegexOption.DOT_MATCHES_ALL)
        private val LINE_COMMENT = Regex("//[^\\n]*")
        private val PACKAGE = Regex("^\\s*package\\s+([\\w.`]+)", RegexOption.MULTILINE)
        private val JVM_NAME = Regex("@file\\s*:\\s*JvmName\\s*\\(\\s*\"([^\"]+)\"")

        fun parsePackage(text: String): String {
            // Only the header matters; keep this cheap for large files.
            val head = text.take(16_384).replace(BLOCK_COMMENT, " ").replace(LINE_COMMENT, " ")
            val m = PACKAGE.find(head) ?: return ""
            return m.groupValues[1].replace("`", "").trimEnd(';')
        }

        fun of(vararg roots: String) = SourceIndex(roots.map { Paths.get(it) }).build()
    }
}
