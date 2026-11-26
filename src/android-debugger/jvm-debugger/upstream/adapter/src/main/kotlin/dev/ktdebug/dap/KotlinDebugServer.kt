package dev.ktdebug.dap

import com.sun.jdi.ObjectReference
import dev.ktdebug.VERSION
import dev.ktdebug.eval.EvalException
import dev.ktdebug.jdi.ArrayContainer
import dev.ktdebug.jdi.FrameView
import dev.ktdebug.jdi.Kotlin
import dev.ktdebug.jdi.LocalsContainer
import dev.ktdebug.jdi.ObjectContainer
import dev.ktdebug.jdi.StackBuilder
import dev.ktdebug.jdi.VarView
import dev.ktdebug.session.BreakpointManager
import dev.ktdebug.session.ConnectException2
import dev.ktdebug.session.DebugEvents
import dev.ktdebug.session.DebugSession
import dev.ktdebug.session.FrameRef
import dev.ktdebug.session.LineBreakpoint
import dev.ktdebug.session.LineSpec
import dev.ktdebug.session.SessionConfig
import dev.ktdebug.session.SourceIndex
import dev.ktdebug.session.StepKind
import dev.ktdebug.session.VmConnector
import dev.ktdebug.util.HitCondition
import dev.ktdebug.util.Log
import org.eclipse.lsp4j.debug.Breakpoint
import org.eclipse.lsp4j.debug.BreakpointEventArguments
import org.eclipse.lsp4j.debug.BreakpointEventArgumentsReason
import org.eclipse.lsp4j.debug.Capabilities
import org.eclipse.lsp4j.debug.CompletionItem
import org.eclipse.lsp4j.debug.CompletionItemType
import org.eclipse.lsp4j.debug.CompletionsArguments
import org.eclipse.lsp4j.debug.CompletionsResponse
import org.eclipse.lsp4j.debug.ConfigurationDoneArguments
import org.eclipse.lsp4j.debug.ContinueArguments
import org.eclipse.lsp4j.debug.ContinueResponse
import org.eclipse.lsp4j.debug.ContinuedEventArguments
import org.eclipse.lsp4j.debug.DisconnectArguments
import org.eclipse.lsp4j.debug.EvaluateArguments
import org.eclipse.lsp4j.debug.EvaluateResponse
import org.eclipse.lsp4j.debug.ExceptionBreakMode
import org.eclipse.lsp4j.debug.ExceptionBreakpointsFilter
import org.eclipse.lsp4j.debug.ExceptionDetails
import org.eclipse.lsp4j.debug.ExceptionInfoArguments
import org.eclipse.lsp4j.debug.ExceptionInfoResponse
import org.eclipse.lsp4j.debug.ExitedEventArguments
import org.eclipse.lsp4j.debug.InitializeRequestArguments
import org.eclipse.lsp4j.debug.NextArguments
import org.eclipse.lsp4j.debug.OutputEventArguments
import org.eclipse.lsp4j.debug.PauseArguments
import org.eclipse.lsp4j.debug.Scope
import org.eclipse.lsp4j.debug.ScopePresentationHint
import org.eclipse.lsp4j.debug.ScopesArguments
import org.eclipse.lsp4j.debug.ScopesResponse
import org.eclipse.lsp4j.debug.SetBreakpointsArguments
import org.eclipse.lsp4j.debug.SetBreakpointsResponse
import org.eclipse.lsp4j.debug.SetExceptionBreakpointsArguments
import org.eclipse.lsp4j.debug.SetExceptionBreakpointsResponse
import org.eclipse.lsp4j.debug.SetFunctionBreakpointsArguments
import org.eclipse.lsp4j.debug.SetFunctionBreakpointsResponse
import org.eclipse.lsp4j.debug.SetVariableArguments
import org.eclipse.lsp4j.debug.SetVariableResponse
import org.eclipse.lsp4j.debug.Source
import org.eclipse.lsp4j.debug.SourcePresentationHint
import org.eclipse.lsp4j.debug.StackFrame
import org.eclipse.lsp4j.debug.StackFramePresentationHint
import org.eclipse.lsp4j.debug.StackTraceArguments
import org.eclipse.lsp4j.debug.StackTraceResponse
import org.eclipse.lsp4j.debug.StepInArguments
import org.eclipse.lsp4j.debug.StepOutArguments
import org.eclipse.lsp4j.debug.StoppedEventArguments
import org.eclipse.lsp4j.debug.TerminateArguments
import org.eclipse.lsp4j.debug.TerminatedEventArguments
import org.eclipse.lsp4j.debug.Thread as DapThread
import org.eclipse.lsp4j.debug.ThreadEventArguments
import org.eclipse.lsp4j.debug.ThreadsResponse
import org.eclipse.lsp4j.debug.Variable
import org.eclipse.lsp4j.debug.VariablePresentationHint
import org.eclipse.lsp4j.debug.VariablesArguments
import org.eclipse.lsp4j.debug.VariablesResponse
import org.eclipse.lsp4j.debug.services.IDebugProtocolClient
import org.eclipse.lsp4j.debug.services.IDebugProtocolServer
import org.eclipse.lsp4j.jsonrpc.ResponseErrorException
import org.eclipse.lsp4j.jsonrpc.messages.ResponseError
import org.eclipse.lsp4j.jsonrpc.messages.ResponseErrorCode
import java.nio.file.Paths
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors

/** 单 JVM 的 DAP 端点；仅管理 JVM 连接，Dual 主会话与 Native 子会话由 TypeScript 层编排。 */
class KotlinDebugServer : IDebugProtocolServer {
    private lateinit var client: IDebugProtocolClient
    private sealed interface Lifecycle {
        object Idle : Lifecycle
        class Connecting(val operation: VmConnector.Operation, val result: CompletableFuture<Void>) : Lifecycle
        class Active(val session: DebugSession) : Lifecycle
        object Ended : Lifecycle
    }
    private val lifecycleLock = Any()
    @Volatile private var lifecycle: Lifecycle = Lifecycle.Idle
    private val session: DebugSession? get() = (lifecycle as? Lifecycle.Active)?.session
    private var lineBase = 1
    /** 普通请求保持协议顺序；连接 I/O 不进入此队列，结束请求可直接撤销连接。 */
    private val serial = Executors.newSingleThreadExecutor { r -> Thread(r, "kda-requests").apply { isDaemon = true } }
    private val connectPool = Executors.newSingleThreadExecutor { r -> Thread(r, "kda-connect").apply { isDaemon = true } }
    @Volatile private var exceptionFilters = listOf(BreakpointManager.ExceptionFilter(BreakpointManager.FILTER_UNCAUGHT, null))

    private val consoleSink: (String) -> Unit = { text -> output(text, "console") }

    /** 功能：接入 DAP 客户端；输入本传输的远端代理；输出将日志接入协议控制台。 */
    fun connect(client: IDebugProtocolClient) {
        this.client = client
        Log.consoleSink = consoleSink
    }

    /** 功能：在 EOF 或传输错误时结束唯一会话；输出关闭连接和服务器执行器。 */
    fun shutdown() = endSession(null)

    /**
     * 功能：原子封闭发布入口并完成尚未结束的连接响应。
     * 输入：可选终止策略及是否由用户主动取消；外部 attach 始终只分离。
     * 输出：用户取消保持 RequestCancelled 错误，真实连接失败不被改写；唯一 terminated 后执行器停止接单。
     * 验证：源码锁用例核对精确适配；取消弹窗和自然断开线程退出本次未运行验证。
     */
    private fun endSession(terminate: Boolean?, userCancelled: Boolean = false) {
        val previous = synchronized(lifecycleLock) {
            if (lifecycle === Lifecycle.Ended) return
            val ending = lifecycle
            lifecycle = Lifecycle.Ended
            if (ending is Lifecycle.Connecting) {
                val failure = if (userCancelled) {
                    ResponseErrorException(ResponseError(ResponseErrorCode.RequestCancelled, "Debug connection cancelled", null))
                } else error("DAP transport closed before debug connection completed")
                ending.result.completeExceptionally(failure)
            }
            ending
        }
        // 不丢弃队列中的 CompletableFuture：已排队请求继续运行并观察无活动会话。
        serial.shutdown()
        connectPool.shutdown()
        if (Log.consoleSink === consoleSink) Log.consoleSink = null
        try {
            when (previous) {
                is Lifecycle.Connecting -> previous.operation.cancel()
                is Lifecycle.Active -> previous.session.disconnect(terminate ?: !previous.session.config.isAttach)
                else -> Unit
            }
        } finally {
            if (::client.isInitialized) client.terminated(TerminatedEventArguments())
        }
    }

    // ------------------------------------------------------------------ helpers

    /** 功能：按协议顺序执行普通请求；输入请求体；输出排队和关闭竞争均完成为 Future。 */
    private fun <T> onSerial(block: () -> T): CompletableFuture<T> = try {
        CompletableFuture.supplyAsync({
            try {
                if (lifecycle === Lifecycle.Ended) throw error("Debug session ended")
                block()
            } catch (e: ResponseErrorException) {
                throw e
            } catch (e: EvalException) {
                throw error(e.message ?: "Evaluation failed")
            } catch (e: com.sun.jdi.VMDisconnectedException) {
                throw error("The debuggee VM is disconnected")
            } catch (e: Exception) {
                Log.warn("Request failed", e)
                throw error(e.message ?: e.javaClass.simpleName)
            }
        }, serial)
    } catch (e: java.util.concurrent.RejectedExecutionException) {
        CompletableFuture.failedFuture(error("Debug session ended"))
    }

    @Suppress("UNCHECKED_CAST")
    private fun onSerialVoid(block: () -> Unit): CompletableFuture<Void> =
        onSerial<Any?> { block(); null } as CompletableFuture<Void>

    private fun error(message: String) = ResponseErrorException(ResponseError(1, message, null))

    private fun requireSession(): DebugSession = session ?: throw error("No active debug session")

    /** 功能：发送 DAP 输出；输入文本与类别；输出传输关闭时记录 stderr 警告，不递归调用日志转发。 */
    private fun output(text: String, category: String) {
        if (!::client.isInitialized || lifecycle === Lifecycle.Ended) return
        try {
            client.output(OutputEventArguments().apply { this.category = category; this.output = text })
        } catch (e: Exception) {
            System.err.println("WARN DAP output failed: $e")
        }
    }

    private fun toClientLine(line: Int) = line - 1 + lineBase
    private fun fromClientLine(line: Int) = line + 1 - lineBase

    // ------------------------------------------------------------------ lifecycle

    override fun initialize(args: InitializeRequestArguments): CompletableFuture<Capabilities> {
        lineBase = if (args.linesStartAt1 == false) 0 else 1
        return CompletableFuture.completedFuture(Capabilities().apply {
            supportsConfigurationDoneRequest = true
            supportsFunctionBreakpoints = true
            supportsConditionalBreakpoints = true
            supportsHitConditionalBreakpoints = true
            supportsLogPoints = true
            supportsEvaluateForHovers = true
            supportsSetVariable = true
            supportsExceptionInfoRequest = true
            supportsExceptionFilterOptions = true
            supportsDelayedStackTraceLoading = true
            supportsCompletionsRequest = true
            supportsTerminateRequest = true
            supportTerminateDebuggee = true
            supportsClipboardContext = true
            exceptionBreakpointFilters = arrayOf(
                filter(BreakpointManager.FILTER_UNCAUGHT, "Uncaught Exceptions", true,
                    "Stop when an exception is not caught by any handler"),
                filter(BreakpointManager.FILTER_USER_CAUGHT, "Caught Exceptions (application code)", false,
                    "Stop when application code throws an exception that is caught somewhere (e.g. by Spring). " +
                        "Exceptions thrown inside JDK/framework/library code are ignored."),
                filter(BreakpointManager.FILTER_CAUGHT, "All Caught Exceptions", false,
                    "Stop on every caught exception, including JDK and framework internals (noisy)"),
            )
        })
    }

    private fun filter(id: String, label: String, default: Boolean, description: String) = ExceptionBreakpointsFilter().apply {
        this.filter = id
        this.label = label
        this.default_ = default
        this.description = description
        this.supportsCondition = true
        this.conditionDescription = "Comma-separated exception class names, e.g. IllegalStateException, com.example.OrderNotFoundException"
    }

    override fun launch(args: MutableMap<String, Any>): CompletableFuture<Void> = connect("launch", args)
    override fun attach(args: MutableMap<String, Any>): CompletableFuture<Void> = connect("attach", args)

    /**
     * 功能：登记唯一连接操作，在区外执行阻塞连接，再原子交给活动会话。
     * 输入：launch/attach 配置；输出成功响应与 initialized，取消或失败不发布候选会话。
     * Attach 先建立正式 JDWP 连接再索引；普通 JVM Launch 仍在索引后启动。索引使用同一操作的取消检查，完成前不发布会话。
     * 验证：tests/jvm-build.test.js 核对连接顺序和上游逆变换；npm run test:jvm 验证 JVM 会话回归。
     */
    private fun connect(request: String, args: Map<String, Any>): CompletableFuture<Void> {
        val pending = Lifecycle.Connecting(VmConnector.Operation(), CompletableFuture())
        synchronized(lifecycleLock) {
            if (lifecycle !== Lifecycle.Idle) return CompletableFuture.failedFuture(error("Debug session already started or ended"))
            lifecycle = pending
        }
        try {
            connectPool.execute {
                var candidate: DebugSession? = null
                var published = false
                try {
                    pending.operation.checkOpen()
                    (args["logLevel"] as? String)?.let { Log.level = Log.Level.valueOf(it.uppercase()) }
                    val config = SessionConfig.from(request, args)
                    val roots = (listOfNotNull(config.projectRoot) + config.sourcePaths).distinct()
                    val attached = if (config.isAttach) {
                        VmConnector.attach(config.hostName, config.port, config.timeoutMs, pending.operation)
                    } else null
                    val sources = SourceIndex(roots).build(pending.operation::checkOpen)
                    pending.operation.checkOpen()
                    val launched = if (config.isAttach) null else VmConnector.launch(config, pending.operation) { text, cat -> output(text, cat) }
                    val vm = attached ?: checkNotNull(launched).vm
                    val ready = DebugSession(vm, config, sources, Events(), launched?.process, pending.operation)
                    candidate = ready
                    // 先构造诊断，所有 JDI 查询均在发布锁外；VM 此时仍归连接操作所有。
                    val description = "Kotlin debugger $VERSION ${if (config.isAttach) "attached to" else "launched"} ${vm.name()} ${vm.version()}" +
                        (if (config.isAttach) " at ${config.hostName}:${config.port}" else "") +
                        " — ${sources.fileCount} source files indexed\n"
                    ready.prepare()
                    synchronized(lifecycleLock) {
                        pending.operation.checkOpen()
                        check(lifecycle === pending) { "Debug connection cancelled" }
                        pending.operation.transfer()
                        lifecycle = Lifecycle.Active(ready)
                        published = true
                        output(description, "console")
                        if (sources.fileCount == 0) {
                            output("[kotlin-debug] WARNING: no .kt/.java sources found under ${roots.joinToString()}. " +
                                "Set 'projectRoot'/'sourcePaths' so breakpoints can be mapped.\n", "important")
                        }
                        ready.start()
                        client.initialized()
                        pending.result.complete(null)
                    }
                } catch (e: Exception) {
                    val reported = synchronized(lifecycleLock) {
                        pending.result.completeExceptionally(error(if (e is ConnectException2) e.message ?: "Could not connect"
                            else "$request failed: ${e.message ?: e.javaClass.simpleName}"))
                    }
                    // 连接首错先认领响应；若主动取消已认领，保留 RequestCancelled 而不再产生失败弹窗。
                    try {
                        pending.operation.cancel()
                        if (!published) candidate?.abort()
                    } finally {
                        try { endSession(null) } finally {
                            if (reported || published) Log.error("$request failed", e)
                            else Log.debug { "$request stopped after its response completed: $e" }
                        }
                    }
                }
            }
        } catch (e: java.util.concurrent.RejectedExecutionException) {
            pending.result.completeExceptionally(error("Debug server is shut down"))
            endSession(null)
        }
        return pending.result
    }

    override fun configurationDone(args: ConfigurationDoneArguments?): CompletableFuture<Void> = onSerialVoid {
        session?.let { s ->
            s.breakpoints.setExceptionBreakpoints(exceptionFilters)
            s.configurationDone()
        }
    }

    /** 功能：立即撤销连接或结束会话；输入 DAP 终止策略；输出连接取消保留 RequestCancelled，attach 不杀应用。 */
    override fun disconnect(args: DisconnectArguments?): CompletableFuture<Void> {
        endSession(args?.terminateDebuggee, userCancelled = true)
        return CompletableFuture.completedFuture(null)
    }

    /** 功能：结束唯一会话；输入 DAP terminate；输出 attach 仅分离，launch 终止自有进程。 */
    override fun terminate(args: TerminateArguments?): CompletableFuture<Void> {
        endSession(null, userCancelled = true)
        return CompletableFuture.completedFuture(null)
    }

    // ------------------------------------------------------------------ breakpoints

    override fun setBreakpoints(args: SetBreakpointsArguments): CompletableFuture<SetBreakpointsResponse> = onSerial {
        val path = args.source?.path
        val specs = (args.breakpoints ?: emptyArray()).map {
            LineSpec(fromClientLine(it.line), it.condition?.takeIf { c -> c.isNotBlank() }, it.hitCondition?.takeIf { c -> c.isNotBlank() }, it.logMessage)
        }
        val s = session
        val bps: List<LineBreakpoint> = if (s == null || path == null) {
            specs.mapIndexed { i, sp -> LineBreakpoint(-(i + 1), null, sp.line, null, null, null).apply { message = "No debug session" } }
        } else s.breakpoints.setLineBreakpoints(Paths.get(path), specs)
        SetBreakpointsResponse().apply {
            breakpoints = bps.map { bp ->
                toDap(bp).also { d ->
                    bp.hitCondition?.let { hc -> if (!HitCondition.isValid(hc)) d.message = "Invalid hit condition '$hc' (use 5, >5, >=5, %3)" }
                }
            }.toTypedArray()
        }
    }

    private fun toDap(bp: LineBreakpoint) = Breakpoint().apply {
        id = bp.id
        isVerified = bp.verified
        message = bp.message
        line = if (bp.functionName == null) toClientLine(bp.line) else bp.reportedLine.takeIf { it > 0 }?.let(::toClientLine)
        if (bp.file != null) source = Source().apply { path = bp.file.path.toString(); name = bp.file.fileName }
    }

    override fun setFunctionBreakpoints(args: SetFunctionBreakpointsArguments): CompletableFuture<SetFunctionBreakpointsResponse> = onSerial {
        val s = requireSession()
        val bps = s.breakpoints.setFunctionBreakpoints((args.breakpoints ?: emptyArray()).map { it.name to it.condition })
        SetFunctionBreakpointsResponse().apply { breakpoints = bps.map(::toDap).toTypedArray() }
    }

    override fun setExceptionBreakpoints(args: SetExceptionBreakpointsArguments): CompletableFuture<SetExceptionBreakpointsResponse> = onSerial {
        val filters = mutableListOf<BreakpointManager.ExceptionFilter>()
        args.filters?.forEach { filters += BreakpointManager.ExceptionFilter(it, null) }
        args.filterOptions?.forEach { o ->
            filters.removeIf { it.id == o.filterId }
            filters += BreakpointManager.ExceptionFilter(o.filterId, o.condition)
        }
        exceptionFilters = filters
        session?.breakpoints?.setExceptionBreakpoints(filters)
        SetExceptionBreakpointsResponse().apply {
            breakpoints = filters.map { Breakpoint().apply { isVerified = true } }.toTypedArray()
        }
    }

    // ------------------------------------------------------------------ execution control

    override fun continue_(args: ContinueArguments): CompletableFuture<ContinueResponse> = onSerial {
        val all = requireSession().resume(args.threadId)
        ContinueResponse().apply { allThreadsContinued = all }
    }

    override fun next(args: NextArguments): CompletableFuture<Void> = onSerialVoid { requireSession().step(args.threadId, StepKind.OVER) }
    override fun stepIn(args: StepInArguments): CompletableFuture<Void> = onSerialVoid { requireSession().step(args.threadId, StepKind.INTO) }
    override fun stepOut(args: StepOutArguments): CompletableFuture<Void> = onSerialVoid { requireSession().step(args.threadId, StepKind.OUT) }
    override fun pause(args: PauseArguments): CompletableFuture<Void> = onSerialVoid { requireSession().pause(args.threadId) }

    // ------------------------------------------------------------------ inspection

    override fun threads(): CompletableFuture<ThreadsResponse> = onSerial {
        val s = session
        ThreadsResponse().apply {
            threads = s?.allThreads()?.map { t ->
                DapThread().apply { id = s.threadIds.idOf(t); name = s.threadName(t) }
            }?.sortedBy { it.id }?.toTypedArray() ?: emptyArray()
        }
    }

    override fun stackTrace(args: StackTraceArguments): CompletableFuture<StackTraceResponse> = onSerial {
        val s = requireSession()
        val t = s.thread(args.threadId)
        val all = s.stackOf(t, args.threadId)
        val start = (args.startFrame ?: 0).coerceAtLeast(0)
        val levels = args.levels?.takeIf { it > 0 } ?: all.size
        StackTraceResponse().apply {
            stackFrames = all.drop(start).take(levels).map(::toDap).toTypedArray()
            totalFrames = all.size
        }
    }

    private fun toDap(f: FrameView) = StackFrame().apply {
        id = f.id
        name = f.name
        line = if (f.line > 0) toClientLine(f.line) else 0
        column = if (f.line > 0) 1 else 0
        presentationHint = when (f.hint) {
            "label" -> StackFramePresentationHint.LABEL
            "subtle" -> StackFramePresentationHint.SUBTLE
            else -> StackFramePresentationHint.NORMAL
        }
        if (f.sourcePath != null) {
            source = Source().apply { name = f.sourceName; path = f.sourcePath.toString() }
        } else if (f.sourceName != null) {
            source = Source().apply { name = f.sourceName; presentationHint = SourcePresentationHint.DEEMPHASIZE }
        }
    }

    override fun scopes(args: ScopesArguments): CompletableFuture<ScopesResponse> = onSerial {
        val s = requireSession()
        val ref = s.frames[args.frameId] ?: throw error("Stack frame ${args.frameId} is no longer valid")
        val name = when (ref.kind) {
            FrameRef.Kind.REAL -> "Locals"
            FrameRef.Kind.INLINE -> "Locals (inline function)"
            FrameRef.Kind.ASYNC -> "Coroutine state"
        }
        ScopesResponse().apply {
            scopes = arrayOf(Scope().apply {
                this.name = name
                presentationHint = ScopePresentationHint.LOCALS
                variablesReference = s.variables.create(ref.threadUid, LocalsContainer(ref))
                isExpensive = false
            })
        }
    }

    override fun variables(args: VariablesArguments): CompletableFuture<VariablesResponse> = onSerial {
        val s = requireSession()
        val container = s.variables[args.variablesReference] ?: throw error("Variables reference ${args.variablesReference} is no longer valid")
        val list = s.values.children(container, args.start, args.count)
        VariablesResponse().apply { variables = list.map(::toDap).toTypedArray() }
    }

    private fun toDap(v: VarView) = Variable().apply {
        name = v.name
        value = v.value
        type = v.type
        variablesReference = v.reference
        evaluateName = v.evaluateName
        if (v.indexed != null && v.indexed > 0) indexedVariables = v.indexed
        if (v.virtual) presentationHint = VariablePresentationHint().apply { kind = "virtual" }
    }

    override fun setVariable(args: SetVariableArguments): CompletableFuture<SetVariableResponse> = onSerial {
        val s = requireSession()
        val container = s.variables[args.variablesReference] ?: throw error("Variable is no longer valid")
        val view = when (container) {
            is LocalsContainer -> {
                val t = s.thread(container.frame.threadId)
                val v = s.evaluator.evaluate(t, container.frame.depth, container.frame.kind, "${args.name} = ${args.value}")
                s.values.view(args.name, v, t, args.name)
            }
            is ObjectContainer -> {
                val t = s.threadByUid(container.threadUid) ?: throw error("Thread is gone")
                val f = container.obj.referenceType().fieldByName(args.name)
                    ?: container.obj.referenceType().allFields().firstOrNull { Kotlin.displayName(it.name()) == args.name }
                    ?: throw error("Unknown field ${args.name}")
                val newValue = s.evaluator.evaluate(t, 0, FrameRef.Kind.REAL, args.value)
                val coerced = s.evaluator.coerceForSet(t, 0, newValue, f.typeName())
                container.obj.setValue(f, coerced)
                s.values.view(args.name, coerced, t, null)
            }
            is ArrayContainer -> {
                val t = s.threadByUid(container.threadUid) ?: throw error("Thread is gone")
                val idx = args.name.trim('[', ']').toInt()
                val newValue = s.evaluator.evaluate(t, 0, FrameRef.Kind.REAL, args.value)
                val coerced = s.evaluator.coerceForSet(t, 0, newValue, (container.array.type() as com.sun.jdi.ArrayType).componentTypeName())
                container.array.setValue(idx, coerced)
                s.values.view(args.name, coerced, t, null)
            }
            else -> throw error("This value cannot be modified")
        }
        SetVariableResponse().apply {
            value = view.value; type = view.type; variablesReference = view.reference
        }
    }

    override fun evaluate(args: EvaluateArguments): CompletableFuture<EvaluateResponse> = onSerial {
        val s = requireSession()
        val ref = args.frameId?.let { s.frames[it] } ?: defaultFrame(s)
            ?: throw error("Evaluation needs a stopped thread: pause or hit a breakpoint first")
        val t = s.thread(ref.threadId)
        if (ref.kind == FrameRef.Kind.ASYNC) throw error("Expressions cannot be evaluated in an async (suspended coroutine) frame")
        val value = s.evaluator.evaluate(t, ref.depth, ref.kind, args.expression)
        val view = s.values.view("result", value, t, args.expression.trim())
        EvaluateResponse().apply {
            result = if (args.context == "clipboard" && value is com.sun.jdi.StringReference) value.value() else view.value
            type = view.type
            variablesReference = view.reference
            view.indexed?.let { if (it > 0) indexedVariables = it }
        }
    }

    private fun defaultFrame(s: DebugSession): FrameRef? {
        val t = s.allThreads().firstOrNull { s.isStoppedByEvent(it) } ?: return null
        val id = s.threadIds.idOf(t)
        return FrameRef(t.uniqueID(), id, 0, FrameRef.Kind.REAL)
    }

    override fun completions(args: CompletionsArguments): CompletableFuture<CompletionsResponse> = onSerial {
        val s = requireSession()
        val ref = args.frameId?.let { s.frames[it] }
        val items = mutableListOf<CompletionItem>()
        if (ref != null && ref.kind != FrameRef.Kind.ASYNC) {
            val text = args.text.take((args.column - 1).coerceIn(0, args.text.length))
            val prefix = text.takeLastWhile { it.isLetterOrDigit() || it == '_' }
            val vars = s.values.locals(ref).map { it.name }
            val t = s.thread(ref.threadId)
            val members = runCatching { t.frame(ref.depth).thisObject() }.getOrNull()?.referenceType()?.let { type ->
                type.allFields().map { Kotlin.displayName(it.name()) } + type.visibleMethods().map { it.name() }
            }.orEmpty()
            (vars + members).filter { it.startsWith(prefix) && it.all { c -> c.isLetterOrDigit() || c == '_' || c == '@' } }
                .distinct().forEach { n ->
                    items += CompletionItem().apply { label = n; type = if (n in vars) CompletionItemType.VARIABLE else CompletionItemType.PROPERTY }
                }
        }
        CompletionsResponse().apply { targets = items.toTypedArray() }
    }

    override fun exceptionInfo(args: ExceptionInfoArguments): CompletableFuture<ExceptionInfoResponse> = onSerial {
        val s = requireSession()
        val t = s.thread(args.threadId)
        val ex: ObjectReference = s.stoppedException(t) ?: throw error("Thread is not stopped on an exception")
        val type = ex.referenceType().name()
        val message = s.values.throwableMessage(ex)
        val trace = runCatching {
            t.frames().joinToString("\n") { f ->
                val loc = f.location()
                val pos = Kotlin.sourcePos(loc)
                "\tat ${loc.declaringType().name()}.${loc.method().name()}(${pos?.sourceName ?: "Unknown Source"}:${pos?.line ?: -1})"
            }
        }.getOrNull()
        ExceptionInfoResponse().apply {
            exceptionId = type
            description = message ?: type
            breakMode = ExceptionBreakMode.ALWAYS
            details = ExceptionDetails().apply {
                this.message = message
                typeName = type.substringAfterLast('.')
                fullTypeName = type
                stackTrace = trace
            }
        }
    }

    // ------------------------------------------------------------------ events

    private inner class Events : DebugEvents {
        override fun stopped(threadId: Int, reason: String, description: String?, text: String?, hitBreakpointIds: List<Int>, allThreadsStopped: Boolean) {
            client.stopped(StoppedEventArguments().apply {
                this.reason = reason
                this.threadId = threadId
                this.description = description
                this.text = text
                this.allThreadsStopped = allThreadsStopped
                if (hitBreakpointIds.isNotEmpty()) this.hitBreakpointIds = hitBreakpointIds.toTypedArray()
            })
        }

        override fun continued(threadId: Int, allThreads: Boolean) {
            client.continued(ContinuedEventArguments().apply { this.threadId = threadId; allThreadsContinued = allThreads })
        }

        override fun output(text: String, category: String) = this@KotlinDebugServer.output(text, category)

        override fun thread(threadId: Int, started: Boolean) {
            client.thread(ThreadEventArguments().apply { this.threadId = threadId; reason = if (started) "started" else "exited" })
        }

        override fun breakpointChanged(bp: LineBreakpoint) {
            client.breakpoint(BreakpointEventArguments().apply {
                reason = BreakpointEventArgumentsReason.CHANGED
                breakpoint = toDap(bp)
            })
        }

        /** 功能：把自然断开汇入服务器唯一结束路径；输出清空活动状态且不重复 terminated。 */
        override fun terminated() {
            endSession(null)
        }

        override fun exited(exitCode: Int) {
            client.exited(ExitedEventArguments().apply { this.exitCode = exitCode })
        }
    }
}
