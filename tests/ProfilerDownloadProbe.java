package android.profiler.bridge;

import com.android.tools.profiler.proto.Common;
import com.android.tools.idea.io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import com.android.tools.idea.io.grpc.stub.StreamObserver;
import com.android.tools.idea.protobuf.ByteString;
import com.android.tools.profiler.proto.Trace;
import com.android.tools.profiler.proto.Transport;
import com.android.tools.profiler.proto.TransportServiceGrpc;
import java.lang.reflect.InvocationTargetException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;

/**
 * 功能点：验证 Profiler 下载在官方块大小边界上的 gRPC 接收与拼接。
 * 受影响对象：BridgeMain.downloadRaw、官方 GetBytesInChunks 及下载文件。
 * 复现路径：用 JBR 编译并运行探针，在回环地址模拟设备发送满块和短尾块。
 * 测试范围：4 MiB 与 6 MiB 的载荷、完整文件字节、录制空闲期及启停阶段超时。
 * 执行入口：node --test tests/profiler-parser-bridge.test.js。
 * 预期结果：客户端收到两个数据块，且字节按原顺序写入。
 * 判据：满块未触发 RESOURCE_EXHAUSTED，且下载文件与期望字节完全一致。
 */
class ProfilerDownloadProbe {
  /** 功能：启动本地服务并调用实际下载函数；输入临时文件路径；输出正确性检查及退出码；验证：Bridge 定向测试。 */
  public static void main(String[] args) throws Exception {
    final int fullSize = 4 * 1024 * 1024;
    final int largeSize = 6 * 1024 * 1024;
    byte[] expected = new byte[fullSize + largeSize + 3];
    Arrays.fill(expected, (byte) 0xa5);
    expected[expected.length - 1] = 42;
    var full = Transport.BytesInChunksResponse.newBuilder()
        .setChunk(ByteString.copyFrom(expected, 0, fullSize)).build();
    var larger = Transport.BytesInChunksResponse.newBuilder()
        .setChunk(ByteString.copyFrom(expected, fullSize, largeSize)).build();
    var tail = Transport.BytesInChunksResponse.newBuilder()
        .setChunk(ByteString.copyFrom(expected, expected.length - 3, 3)).build();
    if (full.getSerializedSize() != 4194309) throw new AssertionError("Unexpected wire size");
    var server = NettyServerBuilder.forAddress(new InetSocketAddress("127.0.0.1", 0))
        .addService(new TransportServiceGrpc.TransportServiceImplBase() {
          /** 功能：模拟官方分块回复；输入下载请求；输出满块和尾块；验证：下载文件逐字节对照。 */
          @Override public void getEvents(Transport.GetEventsRequest request, StreamObserver<Common.Event> observer) {
            observer.onNext(Common.Event.newBuilder().setPid(1).setSession(Common.SessionData.newBuilder()
                .setSessionStarted(Common.SessionData.SessionStarted.newBuilder().setSessionId(1))).build());
            observer.onNext(Common.Event.newBuilder().setPid(2).setSession(Common.SessionData.newBuilder()
                .setSessionStarted(Common.SessionData.SessionStarted.newBuilder().setSessionId(2))).build());
            // 保持事件流打开，模拟设备没有发出下一阶段的确认。
          }
          @Override public void getBytesInChunks(Transport.BytesRequest request,
              StreamObserver<Transport.BytesInChunksResponse> response) {
            response.onNext(full);
            response.onNext(larger);
            response.onNext(tail);
            response.onCompleted();
          }
        }).build().start();
    var channel = BridgeMain.openTransportChannel(server.getPort());
    try {
      var download = BridgeMain.class.getDeclaredMethod("downloadRaw",
          TransportServiceGrpc.TransportServiceBlockingStub.class, long.class, Path.class);
      download.setAccessible(true);
      Path output = Path.of(args[0]);
      try { download.invoke(null, TransportServiceGrpc.newBlockingStub(channel), 1L, output); }
      catch (InvocationTargetException failure) { throw new AssertionError(failure.getCause()); }
      if (!Arrays.equals(expected, Files.readAllBytes(output))) throw new AssertionError("Download bytes differ");
      try (var events = new BridgeMain.CaptureEvents(TransportServiceGrpc.newBlockingStub(channel))) {
        // 首条事件已到达后，模拟用户录制时间超过此前启停等待预算；后台消费者必须持续读取并保持顺序。
        if (events.next(3, TimeUnit.SECONDS).getPid() != 1) throw new AssertionError("Missing first event");
        Thread.sleep(3100);
        if (events.next(3, TimeUnit.SECONDS).getPid() != 2) throw new AssertionError("Missing second stage event");
        try {
          events.next(50, TimeUnit.MILLISECONDS);
          throw new AssertionError("Missing timeout");
        } catch (RuntimeException failure) {
          if (!String.valueOf(failure.getMessage()).contains("Timed out waiting")) throw failure;
        }
      }
    } finally {
      channel.shutdownNow().awaitTermination(3, TimeUnit.SECONDS);
      server.shutdownNow().awaitTermination(3, TimeUnit.SECONDS);
    }
  }
}
