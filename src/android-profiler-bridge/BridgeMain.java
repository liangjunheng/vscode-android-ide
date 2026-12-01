package android.profiler.bridge;

import com.android.tools.adtui.model.Range;
import com.android.tools.idea.io.grpc.Context;
import com.android.tools.idea.io.grpc.ManagedChannel;
import com.android.tools.idea.io.grpc.netty.shaded.io.grpc.netty.NettyChannelBuilder;
import com.android.tools.profilers.cpu.CaptureNode;
import com.android.tools.profilers.cpu.CpuCapture;
import com.android.tools.profilers.cpu.CpuThreadInfo;
import com.android.tools.profilers.cpu.art.ArtTraceParser;
import com.android.tools.profilers.cpu.config.ArtInstrumentedConfiguration;
import com.android.tools.profilers.cpu.config.ProfilingConfiguration;
import com.android.tools.profilers.cpu.config.SimpleperfConfiguration;
import com.android.tools.profilers.cpu.nodemodel.CaptureNodeModel;
import com.android.tools.profilers.cpu.nodemodel.CppFunctionModel;
import com.android.tools.profilers.cpu.nodemodel.JavaMethodModel;
import com.android.tools.profilers.cpu.simpleperf.SimpleperfTraceParser;
import com.android.tools.profiler.proto.Commands;
import com.android.tools.profiler.proto.Common;
import com.android.tools.profiler.proto.Trace;
import com.android.tools.profiler.proto.Transport;
import com.android.tools.profiler.proto.TransportServiceGrpc;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.Iterator;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * 功能点：把 Android Studio 官方 CPU trace parser 和官方 Transport 采集协议暴露为 Bridge。
 * 受影响对象：ArtTraceParser、SimpleperfTraceParser、TransportServiceGrpc、官方配置类及其生成 proto。
 * 复现路径：零参数时逐行输入旧 parser NDJSON；config 写入 daemon 配置；capture 连接已转发端口，输入 stop 或 EOF。
 * 测试范围：ART/simpleperf 解析、空树/零样本、Transport 会话状态、EOF 止录、非空下载、错误协议和 RPC 截止。
 * 执行入口：resources/profilers/build-bridge.cmd；测试入口为 node --test tests/profiler-parser-bridge.test.js。
 * 预期结果：parser 保持旧协议；capture 只使用当前 PID/session 的官方 BEGIN_SESSION、START_TRACE、STOP_TRACE 和 GetBytesInChunks。
 * 判据：成功时状态行严格为 recording/captured 且原始文件非空；失败只写 stderr 诊断并以非零码退出。
 */
public final class BridgeMain {
  private static final int EXIT_SUCCESS = 0;
  private static final int EXIT_INPUT = 2;
  private static final int EXIT_PARSE = 3;
  private static final int EXIT_INTERNAL = 4;
  private static final long RPC_CONNECT_SECONDS = 8;
  private static final long RPC_COMMAND_SECONDS = 15;
  private static final long RPC_EVENTS_SECONDS = 120;
  private static final int MAX_INBOUND_MESSAGE_BYTES = (512 * 1024 * 1024) - 1;
  private static final long RPC_DOWNLOAD_SECONDS = 120;

  private BridgeMain() {}

  /**
   * 功能：分发 Bridge 命令并保留零参数旧解析协议。
   * 输入：零参数 parser、config 三参数或 capture 七参数；标准输入用于 parser/capture 控制。
   * 输出：状态或 JSON 结果到 stdout，诊断到 stderr，失败设置明确退出码。
   * 验证：tests/profiler-parser-bridge.test.js 覆盖 parser/build/error；真实设备 fixture 覆盖 capture。
   */
  public static void main(String[] args) throws IOException {
    int exitCode;
    try {
      if (args.length == 0) {
        exitCode = runParserProtocol();
      } else if ("config".equals(args[0])) {
        requireArgumentCount(args, 3, "config <localConfig> <socketName>");
        writeDaemonConfig(Path.of(args[1]), args[2]);
        exitCode = EXIT_SUCCESS;
      } else if ("capture".equals(args[0])) {
        requireArgumentCount(args, 8, "capture <forwardedPort> <pid> <processName> <androidAbiArch> <remoteDir> <mode:art|simpleperf> <localRaw>");
        capture(new CaptureRequest(args));
        exitCode = EXIT_SUCCESS;
      } else {
        throw new RequestException("command must be omitted, config, or capture");
      }
    } catch (RequestException exception) {
      printError(exception);
      exitCode = EXIT_INPUT;
    } catch (IOException | RuntimeException exception) {
      printError(exception);
      exitCode = EXIT_PARSE;
    }
    if (exitCode != EXIT_SUCCESS) {
      System.exit(exitCode);
    }
  }

  /**
   * 功能：写入官方 Transport daemon 配置。
   * 输入：本地配置路径和 abstract socket 名称；父目录必须可创建。
   * 输出：官方 DaemonConfig 二进制文件；不启动 daemon、不操作设备。
   * 验证：capture 真机入口使用同一配置启动 transport，build/test 门禁检查命令参数。
   */
  private static void writeDaemonConfig(Path localConfig, String socketName) throws IOException {
    if (socketName.isBlank()) throw new RequestException("socketName must not be blank");
    Path parent = localConfig.toAbsolutePath().getParent();
    if (parent != null) Files.createDirectories(parent);
    Transport.DaemonConfig config = Transport.DaemonConfig.newBuilder()
        .setCommon(Common.CommonConfig.newBuilder()
            .setSocketType(Common.CommonConfig.SocketType.ABSTRACT_SOCKET)
            .setServiceSocketName(socketName)
            .setProfilerUnifiedPipeline(true)
            .setProfilerTaskBasedUx(true))
        .setCpu(Transport.DaemonConfig.CpuConfig.newBuilder().setArtStopTimeoutSec(120))
        .build();
    Files.write(localConfig, config.toByteArray(), StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE);
  }

  /**
   * 功能：独占一次 Transport CPU 采集并下载本次 raw 文件。
   * 输入：已转发的本机端口、目标 PID/进程名/ABI、远端目录、模式和本地输出路径。
   * 输出：严格 recording 与 captured 状态行；localRaw 为非空官方原始文件。
   * 验证：.test-artifacts/ProfilerTransportProbe.java 的成功链路和 tests/profiler-parser-bridge.test.js 的契约用例。
   */
  private static void capture(CaptureRequest request) throws IOException {
    if (request.pid <= 0) throw new RequestException("pid must be positive");
    if (request.processName.isBlank() || request.androidAbiArch.isBlank() || request.remoteDir.isBlank()) {
      throw new RequestException("processName, androidAbiArch and remoteDir must not be blank");
    }
    if (!"art".equals(request.mode) && !"simpleperf".equals(request.mode)) {
      throw new RequestException("mode must be art or simpleperf");
    }
    Path localRaw = Path.of(request.localRaw);
    Path parent = localRaw.toAbsolutePath().getParent();
    if (parent != null) Files.createDirectories(parent);

    var channel = openTransportChannel(request.forwardedPort);
    var rpc = TransportServiceGrpc.newBlockingStub(channel);
    Commands.Command.Builder command = Commands.Command.newBuilder().setPid(request.pid).setStreamId(1);
    boolean recording = false;
    boolean stopped = false;
    boolean sessionStarted = false;
    boolean sessionEnded = false;
    long sessionId = 0;
    long traceGroupId = 0;
    try {
      rpc.withWaitForReady().withDeadlineAfter(RPC_CONNECT_SECONDS, TimeUnit.SECONDS)
          .getVersion(Transport.VersionRequest.getDefaultInstance());
      try (var eventStream = new CaptureEvents(rpc)) {
        rpc.withDeadlineAfter(RPC_COMMAND_SECONDS, TimeUnit.SECONDS).execute(Transport.ExecuteRequest.newBuilder()
            .setCommand(command.setType(Commands.Command.CommandType.BEGIN_SESSION)
                .setBeginSession(Commands.BeginSession.newBuilder()
                    .setTaskType(request.isArt() ? Common.ProfilerTaskType.JAVA_KOTLIN_METHOD_RECORDING : Common.ProfilerTaskType.CALLSTACK_SAMPLE)
                    .setSessionName(request.processName)
                    .setProcessAbi(request.androidAbiArch)))
            .build());
        sessionId = waitForSession(eventStream, request.pid);
        sessionStarted = true;

        Trace.TraceConfiguration configuration = buildTraceConfiguration(request);
        command.clearBeginSession().setSessionId(sessionId).setType(Commands.Command.CommandType.START_TRACE)
            .setStartTrace(Trace.StartTrace.newBuilder().setProfilerType(Trace.ProfilerType.CPU).setConfiguration(configuration));
        rpc.withDeadlineAfter(RPC_COMMAND_SECONDS, TimeUnit.SECONDS).execute(Transport.ExecuteRequest.newBuilder().setCommand(command).build());
        long group = waitForTraceStart(eventStream, request.pid);
        traceGroupId = group;
        recording = true;
        System.out.println("{\"state\":\"recording\"}");
        System.out.flush();

        waitForStopInput();
        command.clearStartTrace().setSessionId(sessionId).setType(Commands.Command.CommandType.STOP_TRACE)
            .setShouldEndSession(false)
            .setStopTrace(Trace.StopTrace.newBuilder().setProfilerType(Trace.ProfilerType.CPU)
                .setConfiguration(configuration).setNeedTraceResponse(true));
        rpc.withDeadlineAfter(RPC_COMMAND_SECONDS, TimeUnit.SECONDS).execute(Transport.ExecuteRequest.newBuilder().setCommand(command).build());
        waitForTraceStop(eventStream, request.pid, group);
      }
      stopped = true;
      downloadRaw(rpc, traceGroupId, localRaw);
      if (Files.size(localRaw) <= 0) throw new IOException("Transport returned an empty raw file: " + localRaw);
      command.clearStartTrace().setSessionId(sessionId).setType(Commands.Command.CommandType.END_SESSION)
          .setEndSession(Commands.EndSession.newBuilder());
      rpc.withDeadlineAfter(RPC_COMMAND_SECONDS, TimeUnit.SECONDS).execute(Transport.ExecuteRequest.newBuilder().setCommand(command).build());
      sessionEnded = true;
      System.out.println("{\"state\":\"captured\"}");
      System.out.flush();
    } finally {
      if (sessionStarted && !sessionEnded) {
        try {
          command.clearStartTrace().setSessionId(sessionId).setType(Commands.Command.CommandType.END_SESSION)
              .setEndSession(Commands.EndSession.newBuilder());
          rpc.withDeadlineAfter(RPC_COMMAND_SECONDS, TimeUnit.SECONDS)
              .execute(Transport.ExecuteRequest.newBuilder().setCommand(command).build());
          sessionEnded = true;
        } catch (RuntimeException cleanupError) {
          System.err.println("Profiler bridge: END_SESSION cleanup failed: " + message(cleanupError));
        }
      }
      if (recording && !stopped) {
        System.err.println("Profiler bridge: capture ended before download; session=" + sessionId + ", traceGroup=" + traceGroupId);
      }
      channel.shutdownNow();
      try {
        channel.awaitTermination(3, TimeUnit.SECONDS);
      } catch (InterruptedException exception) {
        Thread.currentThread().interrupt();
        throw new IOException("interrupted while closing Transport channel", exception);
      }
    }
  }

  /** 功能：创建官方 Transport 通道；输入 ADB 本地转发端口；输出采用同版 Studio 单消息上限的通道；验证：ProfilerDownloadProbe。 */
  static ManagedChannel openTransportChannel(int port) {
    return NettyChannelBuilder.forAddress("127.0.0.1", port).usePlaintext()
        .maxInboundMessageSize(MAX_INBOUND_MESSAGE_BYTES).build();
  }

  /**
   * 功能：持续消费本次录制的 Transport 事件流，并为每个启停阶段提供独立超时读取。
   * 输入：本次 Transport RPC；输出按服务器顺序缓存的控制事件；录制空闲期仍持续排空 gRPC 流。
   * 验证：ProfilerDownloadProbe 模拟阶段间隔、队列顺序、阶段超时和关闭释放；真机长录制验证 Stop 事件。
   */
  static final class CaptureEvents implements AutoCloseable {
    private final Context.CancellableContext context = Context.current().withCancellation();
    private final ExecutorService reader = Executors.newSingleThreadExecutor();
    private final ArrayBlockingQueue<Object> controlEvents = new ArrayBlockingQueue<>(256);
    private final Object completed = new Object();
    private volatile boolean closed;
    private volatile String lastEvent = "none";
    private volatile String lastControlEvent = "none";

    /** 功能：发起与录制同寿命的订阅并立即启动唯一消费者；输入官方 stub；输出持续排空的事件流；验证：Bridge 定向测试。 */
    CaptureEvents(TransportServiceGrpc.TransportServiceBlockingStub rpc) {
      Context previous = context.attach();
      ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor();
      ScheduledFuture<?> timeout = timer.schedule(
          () -> context.cancel(new TimeoutException("Timed out establishing Profiler transport event stream")),
          RPC_CONNECT_SECONDS, TimeUnit.SECONDS);
      Iterator<Common.Event> events;
      try {
        events = rpc.getEvents(Transport.GetEventsRequest.getDefaultInstance());
      } catch (RuntimeException exception) {
        context.close();
        throw exception;
      } finally {
        timeout.cancel(false);
        timer.shutdownNow();
        context.detach(previous);
      }
      reader.execute(() -> consume(events));
    }

    /** 功能：持续读取服务器事件，只缓存采集状态所需的控制事件；输入官方流；输出有序队列或终止原因；验证：长录制测试。 */
    private void consume(Iterator<Common.Event> events) {
      try {
        while (!closed && events.hasNext()) {
          Common.Event event = events.next();
          lastEvent = "pid=" + event.getPid() + ",group=" + event.getGroupId()
              + ",session=" + event.hasSession() + ",traceStatus=" + event.hasTraceStatus()
              + ",traceStart=" + (event.hasTraceStatus() && event.getTraceStatus().hasTraceStartStatus())
              + ",traceStop=" + (event.hasTraceStatus() && event.getTraceStatus().hasTraceStopStatus())
              + ",traceData=" + event.hasTraceData() + ",ended=" + (event.hasTraceData() && event.getTraceData().hasTraceEnded());
          if (event.hasSession() || event.hasTraceStatus() || (event.hasTraceData() && event.getTraceData().hasTraceEnded())) {
            lastControlEvent = lastEvent + ",union=" + event.getTraceStatus().getUnionCase()
                + ",startStatus=" + (event.hasTraceStatus() && event.getTraceStatus().hasTraceStartStatus()
                ? event.getTraceStatus().getTraceStartStatus().getStatus() : "none")
                + ",stopStatus=" + (event.hasTraceStatus() && event.getTraceStatus().hasTraceStopStatus()
                ? event.getTraceStatus().getTraceStopStatus().getStatus() : "none")
                + ",commandId=" + event.getCommandId() + ",endedFlag=" + event.getIsEnded();
            enqueue(event);
          }
        }
        enqueue(completed);
      } catch (RuntimeException exception) {
        if (!closed) enqueue(exception);
      }
    }

    /** 功能：将控制事件放入有界队列；输入状态事件；输出无阻塞入队，满载时丢弃最旧的非终止事件；验证：长录制回归。 */
    private void enqueue(Object value) {
      if (controlEvents.offer(value)) return;
      Object removed = controlEvents.poll();
      if (removed == completed) {
        controlEvents.offer(completed);
        return;
      }
      if (!controlEvents.offer(value) && value == completed) {
        controlEvents.clear();
        controlEvents.offer(completed);
      }
    }

    /** 功能：读取下一控制事件；输入当前阶段时限；输出官方事件；超时不取消整段订阅；验证：Bridge 定向测试。 */
    Common.Event next(long timeout, TimeUnit unit) {
      Object value;
      try { value = controlEvents.poll(timeout, unit); }
      catch (InterruptedException exception) {
        Thread.currentThread().interrupt();
        throw new IOExceptionUnchecked("interrupted while waiting for Profiler transport event", exception);
      }
      if (value == null) throw new IOExceptionUnchecked("Timed out waiting for Profiler transport event; last=" + lastEvent + ", lastControl=" + lastControlEvent);
      if (value == completed) throw new IOExceptionUnchecked("Profiler transport event stream ended before the expected state; last=" + lastEvent);
      if (value instanceof RuntimeException exception) throw exception;
      if (value instanceof Exception exception) throw new IOExceptionUnchecked("Profiler transport event stream failed", exception);
      return (Common.Event) value;
    }

    /** 功能：按默认阶段预算读取下一控制事件；输入无；输出官方事件；验证：Bridge 定向测试。 */
    Common.Event next() { return next(RPC_EVENTS_SECONDS, TimeUnit.SECONDS); }

    /** 功能：释放订阅和唯一消费者；输入无；输出无残留线程或阻塞 RPC；验证：Bridge 定向测试。 */
    @Override public void close() {
      closed = true;
      context.close();
      reader.shutdownNow();
      try {
        if (!reader.awaitTermination(3, TimeUnit.SECONDS)) throw new IOExceptionUnchecked("Profiler event reader did not terminate");
      } catch (InterruptedException exception) {
        Thread.currentThread().interrupt();
        throw new IOExceptionUnchecked("interrupted while closing Profiler event reader", exception);
      }
    }
  }

  /**
   * 功能：构造官方 trace 配置并复用 Studio 配置类的 options。
   * 输入：capture 参数；remoteDir 必须可表达为设备路径。
   * 输出：包含应用名、ABI、远端路径和官方 ART/simpleperf options 的 TraceConfiguration。
   * 验证：API35 ARM64 ART 与 simpleperf raw 真实 Transport 链路。
   */
  private static Trace.TraceConfiguration buildTraceConfiguration(CaptureRequest request) {
    String remotePath = request.remoteDir.replaceAll("/+$", "") + "/capture.trace";
    Trace.TraceConfiguration.Builder builder = Trace.TraceConfiguration.newBuilder()
        .setAppName(request.processName)
        .setAbiCpuArch(request.androidAbiArch)
        .setTempPath(remotePath)
        .setInitiationType(Trace.TraceInitiationType.INITIATED_BY_UI);
    Map<ProfilingConfiguration.AdditionalOptions, Object> options = Map.of();
    if (request.isArt()) {
      ArtInstrumentedConfiguration configuration = ArtInstrumentedConfiguration.create("Method Recording", true);
      configuration.addOptions(builder, options);
    } else {
      new SimpleperfConfiguration("Callstack Sample").addOptions(builder, options);
    }
    return builder.build();
  }

  /**
   * 功能：等待当前 PID 的官方 session-started 事件。
   * 输入：官方事件迭代器和目标 PID；事件 RPC 已有独立截止时间。
   * 输出：当前 sessionId；找不到或 PID 不匹配时抛出诊断错误。
   * 验证：真实 Transport probe 的 BEGIN_SESSION 状态事件。
   */
  private static long waitForSession(CaptureEvents events, int pid) {
    while (true) {
      Common.Event event = events.next();
      if (event.getPid() == pid && event.hasSession() && event.getSession().hasSessionStarted()) {
        long sessionId = event.getSession().getSessionStarted().getSessionId();
        if (sessionId <= 0) throw new IOExceptionUnchecked("daemon returned invalid session id: " + sessionId);
        return sessionId;
      }
    }
  }

  /**
   * 功能：等待当前 PID 的官方 trace-start 成功状态。
   * 输入：官方事件迭代器和目标 PID。
   * 输出：用于 GetBytesInChunks 的本次 trace group id；失败包含官方状态/错误文本。
   * 验证：真实 Transport probe 的 START_TRACE 状态事件。
   */
  private static long waitForTraceStart(CaptureEvents events, int pid) {
    while (true) {
      Common.Event event = events.next();
      if (event.getPid() != pid || !event.hasTraceStatus() || !event.getTraceStatus().hasTraceStartStatus()) continue;
      Trace.TraceStartStatus status = event.getTraceStatus().getTraceStartStatus();
      if (status.getStatus() != Trace.TraceStartStatus.Status.SUCCESS) {
        throw new IOExceptionUnchecked("START_TRACE failed: " + status.getStatus() + " " + status.getErrorMessage());
      }
      if (event.getGroupId() <= 0) throw new IOExceptionUnchecked("START_TRACE returned invalid trace group id");
      return event.getGroupId();
    }
  }

  /**
   * 功能：等待当前 trace 的官方 trace-ended/stop 状态。
   * 输入：官方事件迭代器、目标 PID 和本次 trace group id。
   * 输出：仅在官方 STOP_TRACE 成功时返回；不结束其他 session 或录制。
   * 验证：真实 Transport probe 的 STOP_TRACE 状态事件。
   */
  private static void waitForTraceStop(CaptureEvents events, int pid, long traceGroupId) {
    while (true) {
      Common.Event event = events.next();
      if (event.getPid() != pid || event.getGroupId() != traceGroupId) continue;
      Trace.TraceStopStatus status = null;
      if (event.hasTraceStatus() && event.getTraceStatus().hasTraceStopStatus()) {
        status = event.getTraceStatus().getTraceStopStatus();
      } else if (event.hasTraceData() && event.getTraceData().hasTraceEnded()) {
        Trace.TraceData.TraceEnded ended = event.getTraceData().getTraceEnded();
        if (!ended.hasTraceInfo() || !ended.getTraceInfo().hasStopStatus()) throw new IOExceptionUnchecked("STOP_TRACE ended without stop status");
        status = ended.getTraceInfo().getStopStatus();
      }
      if (status == null) continue;
      if (status.getStatus() != Trace.TraceStopStatus.Status.SUCCESS) {
        throw new IOExceptionUnchecked("STOP_TRACE failed: " + status.getStatus() + " " + status.getErrorMessage());
      }
      return;
    }
  }

  /**
   * 功能：阻塞等待唯一的 stop 控制行或 EOF。
   * 输入：标准输入；只接受整行 stop，EOF 等价于 stop。
   * 输出：返回后由 capture 发送本次 session 的 STOP_TRACE。
   * 验证：Node capture 控制门禁覆盖 stop 和 EOF，禁止使用 sleep 或固定采集时长。
   */
  private static void waitForStopInput() throws IOException {
    try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
      String line = reader.readLine();
      if (line == null || "stop".equals(line.trim())) return;
      throw new RequestException("capture input must be a single stop line or EOF");
    }
  }

  /**
   * 功能：通过官方 GetBytesInChunks 下载当前 trace group。
   * 输入：已完成 STOP_TRACE 的 blocking stub、trace group id 和本地输出路径。
   * 输出：完整 protobuf/raw 字节流；RPC 使用独立下载截止时间。
   * 验证：API35 ARM64 ART/raw 与 simpleperf/raw 成功样本的非空文件断言。
   */
  private static void downloadRaw(TransportServiceGrpc.TransportServiceBlockingStub rpc, long traceGroupId, Path localRaw) throws IOException {
    var chunks = rpc.withDeadlineAfter(RPC_DOWNLOAD_SECONDS, TimeUnit.SECONDS)
        .getBytesInChunks(Transport.BytesRequest.newBuilder().setId(Long.toString(traceGroupId)).build());
    try (OutputStream output = Files.newOutputStream(localRaw, StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING, StandardOpenOption.WRITE)) {
      while (chunks.hasNext()) chunks.next().getChunk().writeTo(output);
    }
  }

  /**
   * 功能：执行无参数旧 NDJSON parser 协议。
   * 输入：标准输入中的扁平 JSON 请求；每个请求包含 operation、input、traceId。
   * 输出：每个请求一行 JSON 响应，诊断只写 stderr；首个错误终止。
   * 验证：tests/profiler-parser-bridge.test.js 的旧协议和 parser fixture 用例。
   */
  private static int runParserProtocol() throws IOException {
    int exitCode = EXIT_SUCCESS;
    try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
      String line;
      while ((line = reader.readLine()) != null) {
        if (line.isBlank()) continue;
        try {
          Response response = parse(Request.parse(line));
          System.out.println(response.toJson());
          System.out.flush();
        } catch (RequestException exception) {
          exitCode = EXIT_INPUT;
          printError(exception);
          System.out.println(Response.error("input", exception.getMessage()).toJson());
          break;
        } catch (IOException | RuntimeException exception) {
          exitCode = EXIT_PARSE;
          printError(exception);
          System.out.println(Response.error("parse", message(exception)).toJson());
          break;
        }
      }
    }
    return exitCode;
  }

  /**
   * 功能：根据请求选择官方 parser 并拒绝空 ART 树或零 simpleperf 样本。
   * 输入：已完成字段校验的请求；input 必须为普通文件。
   * 输出：官方 CpuCapture 和原始树集合；不实现或替代官方 trace 格式。
   * 验证：ART/simpleperf 真实 fixture 以及空/零结果错误断言。
   */
  private static Response parse(Request request) throws IOException {
    File input = new File(request.input);
    if (!input.isFile()) throw new RequestException("input must be an existing regular file: " + request.input);
    CpuCapture capture;
    String type;
    long samples = 0;
    long lostSamples = 0;
    Collection<CaptureNode> trees;
    if ("parseArt".equals(request.operation)) {
      type = "art";
      capture = new ArtTraceParser().parse(input, request.traceId);
      trees = capture.getCaptureNodes();
      samples = countNodes(trees);
      if (trees.isEmpty() || samples == 0) throw new IOException("ART trace contains no capture tree or samples");
    } else if ("parseSimpleperf".equals(request.operation)) {
      type = "simpleperf";
      SimpleperfTraceParser parser = new SimpleperfTraceParser();
      capture = parser.parse(input, request.traceId);
      trees = parser.getCaptureTrees().values();
      samples = parser.getSampleCount();
      lostSamples = parser.getLostSampleCount();
      if (trees.isEmpty() || samples <= 0) throw new IOException("simpleperf trace contains no capture tree or samples");
    } else {
      throw new RequestException("operation must be parseArt or parseSimpleperf");
    }
    return Response.success(type, capture, trees, samples, lostSamples);
  }

  /**
   * 功能：统计官方树节点数量作为 ART 非空样本判据。
   * 输入：官方根节点集合；children 顺序不改变。
   * 输出：节点总数；只用于空结果检查和统一 samples 字段。
   * 验证：ART fixture 成功与空树失败路径。
   */
  private static long countNodes(Collection<CaptureNode> roots) {
    long count = 0;
    for (CaptureNode root : roots) {
      count++;
      count += root.getDescendantsStream().count();
    }
    return count;
  }

  /**
   * 功能：把 CpuCapture 和 CaptureNode 转换为统一 JSON。
   * 输入：官方解析结果和原始根集合；根/子节点保持 parser chronological 顺序。
   * 输出：包含线程、每根 threadId、双时钟字段和微秒顶层 start/duration 的单行 JSON。
   * 验证：Node 测试检查树数组、根线程、时间字段、数值有限性和顺序。
   */
  private static final class Response {
    private final String type;
    private final CpuCapture capture;
    private final Collection<CaptureNode> roots;
    private final long samples;
    private final long lostSamples;
    private final String error;

    private Response(String type, CpuCapture capture, Collection<CaptureNode> roots, long samples, long lostSamples, String error) {
      this.type = type;
      this.capture = capture;
      this.roots = roots;
      this.samples = samples;
      this.lostSamples = lostSamples;
      this.error = error;
    }

    static Response success(String type, CpuCapture capture, Collection<CaptureNode> roots, long samples, long lostSamples) {
      return new Response(type, capture, roots, samples, lostSamples, null);
    }

    static Response error(String type, String message) {
      return new Response(type, null, List.of(), 0, 0, message);
    }

    /**
     * 功能：生成不含换行的 JSON 响应。
     * 输入：当前官方 capture 或错误信息。
     * 输出：可由 JSON.parse 读取的单行 UTF-8 文本；非有限时间永不输出 Infinity。
     * 验证：Node parser bridge 测试。
     */
    String toJson() {
      if (error != null) return "{\"ok\":false,\"type\":" + quote(type) + ",\"error\":" + quote(error) + "}";
      Range range = capture.getRange();
      if (!Double.isFinite(range.getMin()) || !Double.isFinite(range.getLength())) throw new IllegalStateException("official capture range is not finite");
      Map<CaptureNode, Integer> threadIds = rootThreadIds(capture);
      StringBuilder json = new StringBuilder(4096);
      json.append("{\"ok\":true,\"type\":").append(quote(type));
      json.append(",\"traceId\":").append(capture.getTraceId());
      json.append(",\"threads\":[");
      List<CpuThreadInfo> threads = new ArrayList<>(capture.getThreads());
      threads.sort(Comparator.comparingInt(CpuThreadInfo::getId));
      for (int index = 0; index < threads.size(); index++) {
        if (index > 0) json.append(',');
        CpuThreadInfo thread = threads.get(index);
        json.append("{\"id\":").append(thread.getId()).append(",\"name\":").append(quote(thread.getName()))
            .append(",\"main\":").append(thread.isMainThread()).append('}');
      }
      json.append("]");
      json.append(",\"trees\":[");
      IdentityHashMap<CaptureNode, Boolean> active = new IdentityHashMap<>();
      int index = 0;
      for (CaptureNode root : roots) {
        Integer threadId = threadIds.get(root);
        if (threadId == null) throw new IllegalStateException("official capture root has no thread id");
        if (index++ > 0) json.append(',');
        appendNode(json, root, threadId, active);
      }
      json.append("]");
      // 官方 CpuCapture Range 与 CaptureNode 的 start/end 均以微秒表示；纳秒字段单独保留字符串。
      json.append(",\"start\":").append(formatNumber(range.getMin()));
      json.append(",\"duration\":").append(formatNumber(range.getLength()));
      json.append(",\"samples\":").append(samples);
      json.append(",\"lostSamples\":").append(lostSamples).append('}');
      return json.toString();
    }
  }

  /**
   * 功能：建立根节点到官方线程 ID 的身份映射。
   * 输入：CpuCapture 的线程集合和 getCaptureNode(threadId) 结果。
   * 输出：不改变 parser 顺序的 IdentityHashMap；simpleperf/ART 均走官方 capture 关联。
   * 验证：真实 ART 与 simpleperf fixture 根节点 threadId 断言。
   */
  private static Map<CaptureNode, Integer> rootThreadIds(CpuCapture capture) {
    IdentityHashMap<CaptureNode, Integer> result = new IdentityHashMap<>();
    for (CpuThreadInfo thread : capture.getThreads()) {
      CaptureNode root = capture.getCaptureNode(thread.getId());
      if (root != null) result.put(root, thread.getId());
    }
    return result;
  }

  /**
   * 功能：递归输出节点及双时钟纳秒字段。
   * 输入：官方节点、所属根线程 ID 和递归路径集合；children 严格使用官方 chronological 顺序。
   * 输出：节点元数据、选中时钟 start/end、global/thread 纳秒字符串及 children。
   * 验证：桥接测试检查根 threadId、时钟字段和深层顺序；循环直接失败。
   */
  private static void appendNode(StringBuilder json, CaptureNode node, int threadId, IdentityHashMap<CaptureNode, Boolean> active) {
    if (active.put(node, Boolean.TRUE) != null) throw new IllegalStateException("official CaptureNode graph contains a cycle");
    CaptureNodeModel data = node.getData();
    json.append("{\"name\":").append(quote(data.getName()))
        .append(",\"fullName\":").append(quote(data.getFullName()))
        .append(",\"id\":").append(quote(data.getId()))
        .append(",\"tag\":").append(quote(data.getTag()))
        .append(",\"threadId\":").append(threadId)
        .append(",\"start\":").append(node.getStart())
        .append(",\"end\":").append(node.getEnd())
        .append(",\"startGlobalNs\":").append(quote(Long.toString(node.getStartGlobal())))
        .append(",\"endGlobalNs\":").append(quote(Long.toString(node.getEndGlobal())))
        .append(",\"startThreadNs\":").append(quote(Long.toString(node.getStartThread())))
        .append(",\"endThreadNs\":").append(quote(Long.toString(node.getEndThread())))
        .append(",\"depth\":").append(node.getDepth());
    appendLocation(json, data);
    json.append(",\"children\":[");
    int index = 0;
    for (CaptureNode child : node.getChildren()) {
      if (index++ > 0) json.append(',');
      appendNode(json, child, threadId, active);
    }
    json.append("]}");
    active.remove(node);
  }

  /**
   * 功能：仅为官方已识别的 Java/Native 节点输出 Jump-to-source 定位数据。
   * 输入：官方 CaptureNodeModel；输出：符合宿主白名单的 location，未知模型不输出字段。
   * 验证：tests/profiler-parser-bridge.test.js 检查 Java 签名、Native 字段和无定位模型。
   */
  private static void appendLocation(StringBuilder json, CaptureNodeModel data) {
    if (data instanceof JavaMethodModel java
        && java.getClassName() != null && java.getName() != null && java.getSignature() != null) {
      json.append(",\"location\":{\"className\":").append(quote(java.getClassName()))
          .append(",\"methodName\":").append(quote(java.getName()))
          .append(",\"signature\":").append(quote(java.getSignature()))
          .append(",\"native\":false}");
    } else if (data instanceof CppFunctionModel nativeFunction
        && nativeFunction.getClassOrNamespace() != null && nativeFunction.getName() != null
        && nativeFunction.getParameters() != null && nativeFunction.getFileName() != null) {
      json.append(",\"location\":{\"classOrNamespace\":").append(quote(nativeFunction.getClassOrNamespace()))
          .append(",\"name\":").append(quote(nativeFunction.getName()))
          .append(",\"parameters\":[");
      List<String> parameters = nativeFunction.getParameters();
      for (int index = 0; index < parameters.size(); index++) {
        if (index > 0) json.append(',');
        json.append(quote(parameters.get(index)));
      }
      json.append("],\"fileName\":").append(quote(nativeFunction.getFileName()))
          .append(",\"vAddress\":").append(quote(Long.toString(nativeFunction.getVAddress())))
          .append(",\"isUserCode\":").append(nativeFunction.isUserCode())
          .append(",\"native\":true}");
    }
  }

  private static String formatNumber(double value) {
    if (!Double.isFinite(value)) throw new IllegalStateException("non-finite number in official capture");
    if (value == Math.rint(value)) return Long.toString((long) value);
    return Double.toString(value);
  }

  private static void requireArgumentCount(String[] args, int expected, String usage) {
    if (args.length != expected) throw new RequestException("usage: " + usage);
  }

  private static void printError(Exception exception) {
    System.err.println("Profiler bridge: " + message(exception));
  }

  private static String message(Exception exception) {
    String message = exception.getMessage();
    return message == null || message.isBlank() ? exception.getClass().getName() : message;
  }

  private static String quote(String value) {
    if (value == null) return "null";
    StringBuilder result = new StringBuilder(value.length() + 2).append('"');
    for (int index = 0; index < value.length(); index++) {
      char character = value.charAt(index);
      switch (character) {
        case '"' -> result.append("\\\"");
        case '\\' -> result.append("\\\\");
        case '\b' -> result.append("\\b");
        case '\f' -> result.append("\\f");
        case '\n' -> result.append("\\n");
        case '\r' -> result.append("\\r");
        case '\t' -> result.append("\\t");
        default -> {
          if (character < 0x20) result.append(String.format("\\u%04x", (int) character));
          else result.append(character);
        }
      }
    }
    return result.append('"').toString();
  }

  private static final class CaptureRequest {
    private final int forwardedPort;
    private final int pid;
    private final String processName;
    private final String androidAbiArch;
    private final String remoteDir;
    private final String mode;
    private final String localRaw;

    CaptureRequest(String[] args) {
      try {
        forwardedPort = Integer.parseInt(args[1]);
        pid = Integer.parseInt(args[2]);
      } catch (NumberFormatException exception) {
        throw new RequestException("forwardedPort and pid must be integers");
      }
      processName = args[3];
      androidAbiArch = args[4];
      remoteDir = args[5];
      mode = args[6];
      localRaw = args[7];
      if (forwardedPort <= 0 || forwardedPort > 65535) throw new RequestException("forwardedPort must be between 1 and 65535");
      if (localRaw.isBlank()) throw new RequestException("localRaw must not be blank");
    }

    boolean isArt() {
      return "art".equals(mode);
    }
  }

  private static final class Request {
    private final String operation;
    private final String input;
    private final long traceId;

    private Request(String operation, String input, long traceId) {
      this.operation = operation;
      this.input = input;
      this.traceId = traceId;
    }

    /**
     * 功能：解析旧 parser 的严格扁平请求。
     * 输入：一行 UTF-8 JSON；只接受 operation、input、traceId。
     * 输出：完成字段存在性、类型和非负整数检查的 Request。
     * 验证：Node 测试覆盖缺字段、负 traceId、未知 operation 和路径错误。
     */
    static Request parse(String line) {
      JsonObject object = JsonObject.parse(line);
      Set<String> allowed = Set.of("operation", "input", "traceId");
      if (!object.values.keySet().equals(allowed)) throw new RequestException("request fields must be exactly operation, input and traceId");
      String operation = object.string("operation");
      String input = object.string("input");
      long traceId = object.integer("traceId");
      if (operation.isBlank()) throw new RequestException("operation must not be blank");
      if (input.isBlank()) throw new RequestException("input must not be blank");
      if (traceId < 0) throw new RequestException("traceId must be non-negative");
      return new Request(operation, input, traceId);
    }
  }

  private static final class JsonObject {
    private final Map<String, String> values;

    private JsonObject(Map<String, String> values) {
      this.values = values;
    }

    static JsonObject parse(String source) {
      int[] position = {0};
      skipWhitespace(source, position);
      expect(source, position, '{');
      Map<String, String> values = new TreeMap<>();
      skipWhitespace(source, position);
      if (peek(source, position) != '}') {
        while (true) {
          String key = parseString(source, position);
          skipWhitespace(source, position);
          expect(source, position, ':');
          skipWhitespace(source, position);
          String value = parseValue(source, position);
          if (values.put(key, value) != null) throw new RequestException("duplicate request field: " + key);
          skipWhitespace(source, position);
          if (peek(source, position) == '}') break;
          expect(source, position, ',');
          skipWhitespace(source, position);
        }
      }
      expect(source, position, '}');
      skipWhitespace(source, position);
      if (position[0] != source.length()) throw new RequestException("unexpected data after JSON object");
      return new JsonObject(values);
    }

    String string(String key) {
      String value = values.get(key);
      if (value == null || value.length() < 2 || value.charAt(0) != '"') throw new RequestException(key + " must be a string");
      return unquote(value);
    }

    long integer(String key) {
      String value = values.get(key);
      if (value == null || !value.matches("(?:0|[1-9][0-9]*)")) throw new RequestException(key + " must be a non-negative integer");
      try {
        return Long.parseLong(value);
      } catch (NumberFormatException exception) {
        throw new RequestException(key + " is outside the signed 64-bit range");
      }
    }

    private static String parseValue(String source, int[] position) {
      if (peek(source, position) == '"') return parseStringToken(source, position);
      int start = position[0];
      while (position[0] < source.length() && !Character.isWhitespace(source.charAt(position[0])) && ",}".indexOf(source.charAt(position[0])) < 0) position[0]++;
      if (start == position[0]) throw new RequestException("missing JSON value");
      String value = source.substring(start, position[0]);
      if (!value.matches("(?:0|[1-9][0-9]*)")) throw new RequestException("request values must be strings or non-negative integers");
      return value;
    }

    private static String parseStringToken(String source, int[] position) {
      int start = position[0]++;
      boolean escaped = false;
      while (position[0] < source.length()) {
        char character = source.charAt(position[0]++);
        if (character < 0x20) throw new RequestException("control character in JSON string");
        if (escaped) {
          if (character == 'u') {
            if (position[0] + 4 > source.length()) throw new RequestException("incomplete unicode escape");
            for (int i = 0; i < 4; i++) if (Character.digit(source.charAt(position[0]++), 16) < 0) throw new RequestException("invalid unicode escape");
          } else if ("\\\"/bfnrt".indexOf(character) < 0) throw new RequestException("invalid JSON escape");
          escaped = false;
        } else if (character == '\\') {
          escaped = true;
        } else if (character == '"') {
          return source.substring(start, position[0]);
        }
      }
      throw new RequestException("unterminated JSON string");
    }

    private static String parseString(String source, int[] position) {
      if (peek(source, position) != '"') throw new RequestException("JSON object key must be a string");
      return unquote(parseStringToken(source, position));
    }

    private static String unquote(String value) {
      StringBuilder result = new StringBuilder(value.length() - 2);
      for (int index = 1; index < value.length() - 1; index++) {
        char character = value.charAt(index);
        if (character != '\\') {
          result.append(character);
          continue;
        }
        char escaped = value.charAt(++index);
        switch (escaped) {
          case '"' -> result.append('"');
          case '\\' -> result.append('\\');
          case '/' -> result.append('/');
          case 'b' -> result.append('\b');
          case 'f' -> result.append('\f');
          case 'n' -> result.append('\n');
          case 'r' -> result.append('\r');
          case 't' -> result.append('\t');
          case 'u' -> result.append((char) Integer.parseInt(value.substring(index + 1, index + 5), 16));
          default -> throw new RequestException("invalid JSON escape");
        }
        if (escaped == 'u') index += 4;
      }
      return result.toString();
    }

    private static void skipWhitespace(String source, int[] position) {
      while (position[0] < source.length() && Character.isWhitespace(source.charAt(position[0]))) position[0]++;
    }

    private static char peek(String source, int[] position) {
      return position[0] < source.length() ? source.charAt(position[0]) : '\0';
    }

    private static void expect(String source, int[] position, char expected) {
      if (peek(source, position) != expected) throw new RequestException("expected '" + expected + "' in request");
      position[0]++;
    }
  }

  private static final class RequestException extends RuntimeException {
    RequestException(String message) {
      super(message);
    }
  }

  private static final class IOExceptionUnchecked extends RuntimeException {
    IOExceptionUnchecked(String message) {
      super(message);
    }

    IOExceptionUnchecked(String message, Throwable cause) {
      super(message, cause);
    }
  }
}
