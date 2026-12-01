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
import java.util.List;
import java.util.Map;
import org.gradle.tooling.BuildAction;
import org.gradle.tooling.BuildController;
import java.util.LinkedHashMap;
import java.util.Base64;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.gradle.tooling.CancellationTokenSource;
import org.gradle.tooling.GradleConnector;
import org.gradle.tooling.ProjectConnection;
import org.gradle.tooling.model.gradle.BasicGradleProject;

public final class GradleToolingServer {
    private static final String VARIANTS_MARKER = "ANDROID_TOOLS_VARIANTS\t";
    /// 功能：通过逐项目模型读取 AGP 变体实际注册的任务。
    /// 输入：配置完成后的 onVariants 对象及其 AGP 内部任务容器。
    /// 输出：仅返回 Android 变体及关联任务，不读取依赖图。
    /// 验证：tests/gradle-tooling.test.js 的任务提供者夹具与真实工程入口。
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
                            def variants = []
                            def variantTasks = []
                            project.rootProject.allprojects.each { owner ->
                                def ownerRows = owner.extensions.extraProperties.has('androidToolsVariantRows')
                                    ? owner.extensions.extraProperties.get('androidToolsVariantRows') : []
                                def metadata = collectMetadata(owner, ownerRows)
                                variants.addAll(metadata.variants)
                                variantTasks.addAll(metadata.variantTasks)
                            }
                            new AndroidToolsMetadata(JsonOutput.toJson(variants), JsonOutput.toJson(variantTasks))
                        }
                    })
                p.pluginManager.withPlugin('com.android.application') {
                    def components = p.extensions.getByName('androidComponents')
                    components.onVariants(components.selector().all()) { v ->
                        rows.add([variant: v, kind: 'application'])
                    }
                }
                p.pluginManager.withPlugin('com.android.library') {
                    def components = p.extensions.getByName('androidComponents')
                    components.onVariants(components.selector().all()) { v ->
                        rows.add([variant: v, kind: 'library'])
                    }
                }
                }
                // 功能：读取 AGP 已注册的任务提供者，不求值任务、不按名称匹配。
                // 输入：已完成配置的项目和 AGP 主变体；库的打包任务属于 assemble 流程。
                // 输出：变体能力、准确任务路径和任务用途；接口异常直接传播。
                // 验证：tests/gradle-tooling.test.js 的任务提供者夹具与真实工程入口。
                static Map collectMetadata(Project project, List rows) {
                    def variants = []
                    def variantTasks = new TreeMap()
                    def modulePath = project.path
                    def prefix = modulePath == ':' ? ':' : modulePath + ':'
                    rows.each { row ->
                        def variant = row.variant
                        def container = variant.taskContainer
                        def application = row.kind == 'application'
                        def assemble = container.assembleTask
                        def bundle = application ? container.bundleTask : null
                        def install = application ? container.installTask : null
                        variants.add([modulePath: modulePath, name: variant.name, debuggable: variant.debuggable,
                                      kind: row.kind, buildable: assemble != null, installable: install != null])
                        [assemble: assemble, bundle: bundle, install: install].each { role, provider ->
                            if (provider != null) {
                                def taskPath = prefix + provider.name
                                def task = [path: taskPath, modulePath: modulePath, variant: variant.name,
                                            action: role, debuggable: application && variant.debuggable]
                                if (variantTasks.putIfAbsent(taskPath, task) != null) {
                                    throw new IllegalStateException('Duplicate Android variant task provider: ' + taskPath)
                                }
                            }
                        }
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
    /// 验证：tests/gradle-tooling.test.js 的任务提供者、失败传播和 Android 工程入口。
    private static final class QueryAction implements BuildAction<QueryResult> {
        @Override public QueryResult execute(BuildController controller) {
            BasicGradleProject root = controller.getBuildModel().getRootProject();
            AndroidProjectMetadata metadata = controller.getModel(root, AndroidProjectMetadata.class);
            return new QueryResult(metadata.getVariantsJson(), metadata.getVariantTasksJson());
        }
    }

    private static final class QueryResult implements Serializable {
        final String variantsJson;
        final String variantTasksJson;
        QueryResult(String variantsJson, String variantTasksJson) {
            this.variantsJson = variantsJson;
            this.variantTasksJson = variantTasksJson;
        }
        String metadataJson() { return "{\"variants\":" + variantsJson + ",\"variantTasks\":" + variantTasksJson + "}"; }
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
    /// 输出：用同一 JDK 与显式进程环境请求模型，返回三字段成功协议或异常协议；原始异常及清理错误写入日志。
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
                response = "S\t" + encode(canonicalRoot) + "\t" + encode(model.metadataJson());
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

    private static String encode(String value) { return Base64.getUrlEncoder().withoutPadding().encodeToString(value.getBytes(StandardCharsets.UTF_8)); }
    private static String decode(String value) { return new String(Base64.getUrlDecoder().decode(value), StandardCharsets.UTF_8); }
}
