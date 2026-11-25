package android.tools.gradle;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.io.Serializable;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.gradle.tooling.BuildAction;
import org.gradle.tooling.BuildController;
import java.util.TreeSet;
import java.util.LinkedHashMap;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.gradle.tooling.CancellationTokenSource;
import org.gradle.tooling.GradleConnector;
import org.gradle.tooling.ProjectConnection;
import org.gradle.tooling.model.GradleProject;
import org.gradle.tooling.model.GradleTask;

public final class GradleToolingServer {
    private static final String VARIANTS_MARKER = "ANDROID_TOOLS_VARIANTS\t";
    /// 功能：通过公开构造注入注册逐项目模型，在 Gradle 持有项目状态锁的 buildAll 中读取真实能力和依赖。
    /// 输入：配置完成后的应用/库 onVariants 记录和任务容器；仅签名安装候选读取真实依赖闭包。
    /// 输出：按 canonical root 隔离的 {variants, variantTasks}；依赖解析异常直接中止模型请求。
    /// 验证：tests/gradle-tooling.test.js 的服务夹具、签名安装依赖闭包及可选真实 AGP 入口。
    private static final String INIT_SCRIPT = """
            import groovy.json.JsonOutput
            import org.gradle.api.Plugin
            import org.gradle.api.Project
            import org.gradle.tooling.provider.model.ToolingModelBuilder
            import org.gradle.tooling.provider.model.ToolingModelBuilderRegistry
            import javax.inject.Inject

            class AndroidToolsModelPlugin implements Plugin<Project> {
                private final ToolingModelBuilderRegistry registry
                // 功能：仅通过官方构造注入取得模型注册器，不访问 Project.services 或私有锁。
                @Inject
                AndroidToolsModelPlugin(ToolingModelBuilderRegistry registry) { this.registry = registry }
                // 功能：逐项目保存 AGP 原始记录，配置完成后由 Tooling API 调用 buildAll。
                void apply(Project p) {
                    def rows = []
                    p.extensions.extraProperties.set('androidToolsVariantRows', rows)
                    registry.register(new ToolingModelBuilder() {
                        boolean canBuild(String name) { name == 'android.tools.gradle.GradleToolingServer$AndroidProjectMetadata' }
                        Object buildAll(String name, Project project) {
                            def metadata = collectMetadata(project, project.extensions.extraProperties.get('androidToolsVariantRows'))
                            new AndroidToolsMetadata(JsonOutput.toJson(metadata.variants), JsonOutput.toJson(metadata.variantTasks))
                        }
                    })
                p.pluginManager.withPlugin('com.android.application') {
                    def components = p.extensions.getByName('androidComponents')
                    components.onVariants(components.selector().all()) { v ->
                        rows.add([project: p, modulePath: p.path, name: v.name, debuggable: v.debuggable, kind: 'application'])
                    }
                }
                p.pluginManager.withPlugin('com.android.library') {
                    def components = p.extensions.getByName('androidComponents')
                    components.onVariants(components.selector().all()) { v ->
                        rows.add([project: p, modulePath: p.path, name: v.name, debuggable: v.debuggable, kind: 'library'])
                    }
                }
                }
                // 功能：在目标项目的模型构建上下文读取依赖；异常直接向客户端传播，不执行任何任务。
                static Map collectMetadata(Project project, List rows) {
                    def variants = []
                    def variantTasks = new TreeMap()
                    def modulePath = project.path
                    def moduleRows = rows
                    def taskNames = project.tasks.names
                    def prefix = modulePath == ':' ? ':' : modulePath + ':'
                    def producers = [:]
                    moduleRows.each { row ->
                        def suffix = row.name.substring(0, 1).toUpperCase() + row.name.substring(1)
                        variants.add([modulePath: modulePath, name: row.name, debuggable: row.debuggable, kind: row.kind,
                                      buildable: taskNames.contains('assemble' + suffix),
                                      installable: row.kind == 'application' && taskNames.contains('install' + suffix)])
                        // 精确路径索引同时保留碰撞身份；不读取常规任务实例或序列化 Project/Variant。
                        ['package', 'assemble', 'bundle', 'install'].each { verb ->
                            def name = verb + suffix
                            if (taskNames.contains(name) && !name.contains('AndroidTest')) {
                                def taskPath = prefix + name
                                if (!producers.containsKey(taskPath)) producers[taskPath] = []
                                producers[taskPath].add(row)
                            }
                        }
                    }
                    // 功能：仅将唯一关联的应用 raw debuggable 转为任务能力；完整原任务名不裁剪。
                    def addTask = { name, action, associated ->
                        def unique = associated.size() == 1 ? associated.first() : null
                        variantTasks[prefix + name] = [path: prefix + name, modulePath: modulePath,
                            variant: unique == null ? '' : unique.name, action: action,
                            debuggable: unique != null && unique.kind == 'application' && unique.debuggable]
                    }
                    producers.each { taskPath, associated ->
                        def name = taskPath.substring(prefix.length())
                        if (name.startsWith('assemble') || name.startsWith('bundle')) addTask(name, 'build', associated)
                        if (name.startsWith('install') && associated.every { it.kind == 'application' }) addTask(name, 'install', associated)
                    }
                    taskNames.findAll { name -> moduleRows.any { it.kind == 'application' } &&
                            name.startsWith('sign2install') && !name.contains('AndroidTest') }.each { name ->
                        // 仅签名链中间节点需要读取依赖；真实 AGP producer 是关联终点，不再进入其编译/资源图，也不读取其他项目依赖。按实例 visited 防止循环。
                        def pending = [project.tasks.named(name).get()]
                        def visited = java.util.Collections.newSetFromMap(new java.util.IdentityHashMap())
                        def associated = [:]
                        while (!pending.isEmpty()) {
                            def task = pending.remove(pending.size() - 1)
                            if (!visited.add(task) || task.project != project) continue
                            def identities = producers[task.path]
                            if (identities != null) {
                                identities.each { row -> associated[row.name] = row }
                                continue
                            }
                            pending.addAll(task.taskDependencies.getDependencies(task))
                        }
                        addTask(name, 'install', associated.values().toList())
                    }
                    return [variants: variants, variantTasks: variantTasks.values().toList()]
                }
            }
            class AndroidToolsMetadata implements Serializable {
                final String variantsJson
                final String variantTasksJson
                AndroidToolsMetadata(String variantsJson, String variantTasksJson) {
                    this.variantsJson = variantsJson
                    this.variantTasksJson = variantTasksJson
                }
            }
            gradle.beforeProject { p -> p.pluginManager.apply(AndroidToolsModelPlugin) }
            // 此处只报告配置完成身份，不再读取任务依赖；能力由逐项目模型返回。
            gradle.projectsEvaluated { g ->
                def root = g.rootProject.projectDir.canonicalPath
                def encodedRoot = java.util.Base64.urlEncoder.withoutPadding().encodeToString(root.getBytes('UTF-8'))
                println('ANDROID_TOOLS_VARIANTS\\t' + encodedRoot + '\\t')
            }
            """;

    public interface AndroidProjectMetadata {
        String getVariantsJson();
        String getVariantTasksJson();
    }

    /// 功能：同次 BuildAction 顺序请求通用模型及各项目自定义模型，由 Gradle 管理每次 buildAll 的项目锁。
    /// 输入：同一构建的控制器；输出仅可序列化路径和 JSON，不携带 Project、Variant 或任务实例。
    /// 验证：tests/gradle-tooling.test.js 的真实签名依赖、失败传播和 Android 工程入口。
    private static final class QueryAction implements BuildAction<QueryResult> {
        @Override public QueryResult execute(BuildController controller) {
            GradleProject project = controller.getModel(GradleProject.class);
            QueryResult result = new QueryResult();
            collect(project, result.tasks);
            collectMetadata(controller, project, result);
            return result;
        }

        /// 功能：按通用项目树逐一请求目标项目模型，合并 JSON 数组内容，保留完整模块身份。
        private static void collectMetadata(BuildController controller, GradleProject project, QueryResult result) {
            AndroidProjectMetadata metadata = controller.getModel(project, AndroidProjectMetadata.class);
            result.variants.add(metadata.getVariantsJson());
            result.variantTasks.add(metadata.getVariantTasksJson());
            for (GradleProject child : project.getChildren()) collectMetadata(controller, child, result);
        }
    }

    private static final class QueryResult implements Serializable {
        final TreeSet<String> tasks = new TreeSet<>();
        final List<String> variants = new ArrayList<>();
        final List<String> variantTasks = new ArrayList<>();

        /// 功能：合并各项目已序列化的 JSON 数组；输入不经过字符串名称推断，输出四字段协议元数据。
        String metadataJson() {
            return "{\"variants\":" + mergeArrays(variants) + ",\"variantTasks\":" + mergeArrays(variantTasks) + "}";
        }

        private static String mergeArrays(List<String> arrays) {
            List<String> contents = new ArrayList<>();
            for (String array : arrays) {
                if (!array.startsWith("[") || !array.endsWith("]")) throw new IllegalStateException("Invalid project metadata array");
                String content = array.substring(1, array.length() - 1);
                if (!content.isEmpty()) contents.add(content);
            }
            return "[" + String.join(",", contents) + "]";
        }
    }
    private final Map<String, ProjectConnection> connections = new LinkedHashMap<>();
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private CancellationTokenSource cancellation;
    private final PrintStream output;

    private GradleToolingServer(PrintStream output) { this.output = output; }

    // 启动独立协议服务，将Gradle日志与协议输出隔离；gradle-tooling.test.js实测查询与退出。
    public static void main(String[] args) throws Exception {
        PrintStream protocol = System.out;
        System.setOut(System.err);
        new GradleToolingServer(protocol).run();
    }

    // 主线程持续接受取消，工作线程独占模型连接；EOF取消查询并等待释放全部连接。
    private void run() throws Exception {
        try (BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = input.readLine()) != null) {
                if (line.equals("C")) { cancel(); continue; }
                if (!line.startsWith("Q\t")) throw new IllegalArgumentException("Invalid Gradle Tooling API request");
                String root = decode(line.substring(2));
                CancellationTokenSource source = GradleConnector.newCancellationTokenSource();
                synchronized (this) {
                    if (cancellation != null) throw new IllegalStateException("A Gradle query is already running");
                    cancellation = source;
                }
                worker.submit(() -> query(root, source));
            }
        } finally {
            cancel();
            worker.shutdown();
            try {
                if (!worker.awaitTermination(Long.MAX_VALUE, TimeUnit.NANOSECONDS)) throw new IllegalStateException("Gradle worker did not close");
            } finally {
                RuntimeException failure = null;
                for (ProjectConnection connection : connections.values()) {
                    try { connection.close(); }
                    catch (RuntimeException error) { if (failure == null) failure = error; else failure.addSuppressed(error); }
                }
                if (failure != null) throw failure;
            }
        }
    }

    /// 功能：复用 canonical root 连接，在同一次模型请求中取得通用任务、应用/库变体及独立完整变体任务，结束后删除临时脚本。
    /// 输入：含 Wrapper 的项目目录、本次取消源及用于启动此服务的 JDK/项目 SDK 环境。
    /// 输出：用同一 JDK 与显式进程环境请求模型，返回四字段成功协议或异常协议；原始异常及清理错误写入日志。
    /// 验证：tests/gradle-tooling.test.js 的真实模型刷新、buildSrc 隔离、取消、失败恢复及 Android 工程入口。
    private void query(String root, CancellationTokenSource source) {
        String response;
        try {
            String canonicalRoot = new File(root).getCanonicalPath();
            ProjectConnection connection = connections.get(canonicalRoot);
            if (connection == null) {
                if (!new File(canonicalRoot, "gradle/wrapper/gradle-wrapper.properties").isFile()) throw new IllegalArgumentException("Gradle Wrapper properties missing in " + canonicalRoot);
                connection = GradleConnector.newConnector().forProjectDirectory(new File(canonicalRoot)).useBuildDistribution().connect();
                connections.put(canonicalRoot, connection);
            }
            Path script = Files.createTempFile("android-tools-variants-", ".init.gradle");
            // 自动关闭语义保证成功、失败、取消均删除；双重失败保留 suppressed 异常而不吞错。
            try (AutoCloseable cleanup = () -> Files.delete(script)) {
                Files.writeString(script, INIT_SCRIPT, StandardCharsets.UTF_8);
                ByteArrayOutputStream captured = new ByteArrayOutputStream();
                QueryResult model;
                try {
                    model = connection.action(new QueryAction())
                            .setJavaHome(new File(System.getProperty("java.home")))
                            .setEnvironmentVariables(System.getenv())
                            .withArguments("--init-script", script.toString())
                            .withCancellationToken(source.token())
                            .setStandardOutput(captured).setStandardError(System.err).run();
                } finally {
                    System.err.writeBytes(captured.toByteArray());
                }
                readVariants(captured.toString(StandardCharsets.UTF_8), canonicalRoot);
                response = "S\t" + encode(canonicalRoot) + "\t" + encode(String.join("\n", model.tasks)) + "\t" + encode(model.metadataJson());
            }
        } catch (Throwable error) {
            error.printStackTrace(System.err);
            StringBuilder detail = new StringBuilder();
            for (Throwable cause = error; cause != null; cause = cause.getCause()) {
                if (detail.length() > 0) detail.append("\nCaused by: ");
                detail.append(cause.getClass().getSimpleName()).append(": ").append(cause.getMessage());
            }
            response = "E\t" + encode(detail.toString());
        }
        synchronized (this) {
            cancellation = null;
            output.println(response);
            output.flush();
        }
    }

    /// 功能：仅提取目标构建唯一的变体标记，不解析或合并其他构建的 JSON。
    /// 输入：同次模型的标准输出及目标 canonical root；标记格式为固定前缀、Base64 root、含 variants/variantTasks 的 JSON 对象。
    /// 输出：原样 JSON，缺失或重复目标标记抛错；JSON 结构由客户端共享校验器严格检查。
    /// 验证：tests/gradle-tooling.test.js 的 buildSrc/复合构建、缺失与重复标记真实服务入口。
    private static String readVariants(String captured, String canonicalRoot) {
        String prefix = VARIANTS_MARKER + encode(canonicalRoot) + "\t";
        String variants = null;
        for (String line : captured.split("\\R")) {
            if (!line.startsWith(prefix)) continue;
            if (variants != null) throw new IllegalStateException("Duplicate Android variants marker for " + canonicalRoot);
            variants = line.substring(prefix.length());
        }
        if (variants == null) throw new IllegalStateException("Missing Android variants marker for " + canonicalRoot);
        return variants;
    }

    // 取消当前模型操作但保留服务所有权；下一次查询必须等待当前响应完成。
    private synchronized void cancel() { if (cancellation != null) cancellation.cancel(); }

    // 只读取Gradle通用任务路径，递归保留模块身份；不访问AGP类或推测未注册任务。
    private static void collect(GradleProject project, TreeSet<String> tasks) {
        for (GradleTask task : project.getTasks()) tasks.add(task.getPath());
        for (GradleProject child : project.getChildren()) collect(child, tasks);
    }

    private static String encode(String value) { return Base64.getUrlEncoder().withoutPadding().encodeToString(value.getBytes(StandardCharsets.UTF_8)); }
    private static String decode(String value) { return new String(Base64.getUrlDecoder().decode(value), StandardCharsets.UTF_8); }
}
