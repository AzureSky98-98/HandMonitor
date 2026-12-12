using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;

sealed record ControlRequest(string Side, string Kind, int Channel = 0, int Target = 0,
    int Speed = 50, int Force = 700, int[]? Angles = null, string? RunId = null, string? NodeId = null);
sealed record ControlSnapshot(int[] Angles, int[] Forces, int[] Speeds, int[] Limits,
    int[] Faults, int[] Temperatures, int[]? Targets = null, int[]? Currents = null);
sealed record RegisterWrite(ushort Address, ushort[] Values)
{
    public string PduHex => Convert.ToHexString(ControlRules.Encode(this));
}
sealed record ControlPlan(string Id, string Side, string Kind, DateTimeOffset ExpiresAt,
    ControlSnapshot Before, RegisterWrite[] Writes, int[] ExpectedAngles, string? RunId = null, string? NodeId = null);

static class ControlRules
{
    public const int PositionTolerance = 5;
    public const int TargetTolerance = 20;

    public static ControlPlan Prepare(ControlRequest request, ControlSnapshot snapshot)
    {
        if (request.Side is not ("left" or "right")) throw new InvalidOperationException("未知手部地址");
        ValidateFeedback(snapshot);
        if (request.Speed is < 10 or > 100 || request.Force is < 50 or > 1000)
            throw new InvalidOperationException("调试范围：速度 10–100，力限标度 50–1000");
        if (snapshot.Forces.Any(force => Math.Abs(force) + 20 > request.Force))
            throw new InvalidOperationException("拟设力限低于实际受力加 20 的余量；先核查接触、负载或传感器基线，不自动改变姿态");
        RegisterWrite[] writes;
        var expected = snapshot.Angles.ToArray();
        if (request.Kind == "limits")
        {
            writes = [new(1522, Enumerable.Repeat((ushort)request.Speed, 6).ToArray()),
                new(1498, Enumerable.Repeat((ushort)request.Force, 6).ToArray())];
        }
        else if (request.Kind is "angle" or "single" or "pose")
        {
            if (request.Kind == "pose")
            {
                if (request.Angles is not { Length: 6 } || request.Angles.Any(value => value is < 0 or > 1000))
                    throw new InvalidOperationException("手势必须包含六项 0–1000 的角度控制值");
                expected = request.Angles.ToArray();
            }
            else
            {
                if (request.Channel is < 0 or > 5 || request.Target is < 0 or > 1000)
                    throw new InvalidOperationException("通道必须为 CH0–CH5，目标必须为 0–1000");
                if (request.Target == snapshot.Angles[request.Channel])
                    throw new InvalidOperationException("目标与当前反馈一致，无需下发");
                expected[request.Channel] = request.Target;
            }
            var stages = new List<RegisterWrite>();
            if (snapshot.Speeds.Any(value => value != request.Speed))
                stages.Add(new(1522, Enumerable.Repeat((ushort)request.Speed, 6).ToArray()));
            if (snapshot.Limits.Any(value => value != request.Force))
                stages.Add(new(1498, Enumerable.Repeat((ushort)request.Force, 6).ToArray()));
            stages.Add(new(1486, expected.Select((value, index) =>
                request.Kind == "single" && index != request.Channel ? ushort.MaxValue : (ushort)value).ToArray()));
            writes = stages.ToArray();
        }
        else throw new InvalidOperationException("未知控制操作");
        return new(Guid.NewGuid().ToString("N"), request.Side, request.Kind,
            DateTimeOffset.UtcNow.AddSeconds(15), snapshot, writes, expected, request.RunId, request.NodeId);
    }

    public static void ValidateFeedback(ControlSnapshot snapshot)
    {
        if (snapshot.Angles.Length != 6 || snapshot.Forces.Length != 6 || snapshot.Speeds.Length != 6 ||
            snapshot.Limits.Length != 6 || snapshot.Faults.Length != 6 || snapshot.Temperatures.Length != 6)
            throw new InvalidOperationException("反馈长度不完整");
        if (snapshot.Angles.Any(value => value is < 0 or > 1000)) throw new InvalidOperationException("角度反馈越界");
        if (snapshot.Faults.Any(value => value != 0)) throw new InvalidOperationException("设备报告故障，禁止写入");
        if (snapshot.Temperatures.Any(value => value is < 0 or >= 50))
            throw new InvalidOperationException("温度不满足当前调试限制（低于 50°C）");
    }

    public static void CheckUnchanged(ControlPlan plan, ControlSnapshot current)
    {
        ValidateFeedback(current);
        if (plan.Kind == "review" && current.Angles.Where((value, index) => Math.Abs(value - plan.Before.Angles[index]) > PositionTolerance).Any())
            throw new InvalidOperationException("姿态与计划不一致，停止后续写入");
        if (!current.Speeds.SequenceEqual(plan.Before.Speeds) || !current.Limits.SequenceEqual(plan.Before.Limits))
            throw new InvalidOperationException("速度／力限与计划不一致，停止后续写入");
        if (plan.Before.Targets is not null && (current.Targets is null || !current.Targets.SequenceEqual(plan.Before.Targets)))
            throw new InvalidOperationException("设备角度目标已被修改，停止后续写入");
        var limits = plan.Writes.FirstOrDefault(write => write.Address == 1498)?.Values.Select(value => (int)value).ToArray() ?? current.Limits;
        if (current.Forces.Where((force, index) => Math.Abs(force) + 20 > limits[index]).Any())
            throw new InvalidOperationException("受力条件不满足计划要求，停止后续写入");
    }

    public static bool IsSettled(IReadOnlyCollection<int[]> samples) => samples.Count >= 8 &&
        Enumerable.Range(0, 6).All(channel => samples.Max(angles => angles[channel]) - samples.Min(angles => angles[channel]) <= PositionTolerance);

    public static byte[] Encode(RegisterWrite write)
    {
        if (write.Address is not (1486 or 1498 or 1522) || write.Values.Length != 6)
            throw new InvalidOperationException("仅允许三个六项寄存器组");
        if (write.Address == 1486 && (write.Values.Any(value => value > 1000 && value != ushort.MaxValue) ||
            write.Values.Count(value => value == ushort.MaxValue) is not (0 or 5)))
            throw new InvalidOperationException("角度仅允许六项明确目标，或一项 0–1000 目标加五项 -1 忽略");
        if (write.Address == 1522 && write.Values.Any(value => value is < 10 or > 100))
            throw new InvalidOperationException("速度超出调试范围");
        if (write.Address == 1498 && write.Values.Any(value => value is < 50 or > 1000))
            throw new InvalidOperationException("力限超出调试范围");
        var pdu = new byte[18];
        pdu[0] = 0x10;
        BinaryPrimitives.WriteUInt16BigEndian(pdu.AsSpan(1), write.Address);
        BinaryPrimitives.WriteUInt16BigEndian(pdu.AsSpan(3), 6);
        pdu[5] = 12;
        for (var channel = 0; channel < 6; channel++)
            BinaryPrimitives.WriteUInt16BigEndian(pdu.AsSpan(6 + channel * 2), write.Values[channel]);
        return pdu;
    }

    public static void SelfTest()
    {
        var snapshot = new ControlSnapshot([500, 200, 300, 400, 500, 600], new int[6],
            Enumerable.Repeat(50, 6).ToArray(), Enumerable.Repeat(700, 6).ToArray(), new int[6], Enumerable.Repeat(30, 6).ToArray());
        var plan = Prepare(new("right", "angle", 0, 540), snapshot);
        if (!plan.ExpectedAngles.SequenceEqual(new[] { 540, 200, 300, 400, 500, 600 })) throw new Exception("Snapshot targets failed");
        if (plan.Writes.Length != 1 || plan.Writes[0].PduHex != "1005CE00060C021C00C8012C019001F40258") throw new Exception("FC10 encoding failed");
        CheckUnchanged(plan, snapshot);
        var single = Prepare(new("right", "single", 0, 540), snapshot);
        if (single.Writes.Length != 1 || single.Writes[0].PduHex != "1005CE00060C021CFFFFFFFFFFFFFFFFFFFF" ||
            !single.ExpectedAngles.SequenceEqual(plan.ExpectedAngles)) throw new Exception("Native single-channel packet failed");
        CheckUnchanged(plan, snapshot with { Angles = [520, 200, 300, 400, 500, 580] });
        var rejected = 0;
        void Reject(Action action)
        {
            try { action(); } catch (InvalidOperationException) { rejected++; return; }
            throw new Exception("Unsafe input accepted");
        }
        Reject(() => Prepare(new("both", "angle", 0, 540), snapshot));
        Reject(() => Prepare(new("left", "pose"), snapshot));
        Reject(() => Prepare(new("left", "pose", Angles: [1, 2, 3]), snapshot));
        Reject(() => Prepare(new("left", "pose", Angles: [0, 0, 0, 0, 0, 1001]), snapshot));
        Reject(() => Prepare(new("left", "pose", Angles: [0, 0, 0, 0, 0, -1]), snapshot));
        Reject(() => Prepare(new("left", "angle", 6, 540), snapshot));
        Reject(() => Prepare(new("left", "angle", 0, -1), snapshot));
        Reject(() => Prepare(new("left", "angle", 0, 1001), snapshot));
        Reject(() => Prepare(new("left", "angle", 0, 540, Speed: 1000), snapshot));
        Reject(() => Prepare(new("left", "angle", 0, 540, Force: 100), snapshot with { Forces = [120, 0, 0, 0, 0, 0] }));
        Reject(() => Prepare(new("left", "limits", Force: 100), snapshot with { Forces = [0, 0, 120, 0, 0, 0] }));
        Reject(() => Prepare(new("left", "limits", Speed: 1000), snapshot));
        Reject(() => Prepare(new("left", "angle", 0, 540), snapshot with { Faults = [1, 0, 0, 0, 0, 0] }));
        Reject(() => CheckUnchanged(plan with { Kind = "review" }, snapshot with { Angles = [520, 200, 300, 400, 500, 600] }));
        Reject(() => ValidateFeedback(snapshot with { Angles = [1001, 200, 300, 400, 500, 600] }));
        Reject(() => Encode(new(1486, [540, 65535, 300, 400, 500, 600])));
        Reject(() => Encode(new(1486, [65535, 65535, 65535, 65535, 65535, 65535])));
        CheckUnchanged(Prepare(new("left", "single", 0, 1000), snapshot), snapshot with { Angles = [499, 200, 300, 400, 500, 600] });
        var startup = snapshot with { Speeds = Enumerable.Repeat(1000, 6).ToArray(), Limits = Enumerable.Repeat(2000, 6).ToArray() };
        var combined = Prepare(new("left", "angle", 0, 540), startup);
        if (!combined.Writes.Select(write => write.Address).SequenceEqual(new ushort[] { 1522, 1498, 1486 }))
            throw new Exception("Startup parameters were not staged before angle");
        CheckUnchanged(combined, startup);
        foreach (var address in new ushort[] { 1522, 1498 })
        {
            var mismatch = address == 1522 ? snapshot with { Speeds = startup.Speeds } : snapshot with { Limits = startup.Limits };
            var partial = Prepare(new("left", "angle", 0, 540), mismatch);
            if (!partial.Writes.Select(write => write.Address).SequenceEqual(new ushort[] { address, 1486 }))
                throw new Exception("Matching parameters were not skipped");
        }
        Console.WriteLine($"PASS: FC10 packet, six explicit targets, motion offsets accepted, {rejected} rejected invalid cases. No network accessed.");
    }
}

interface IControlDevice : IDisposable
{
    ControlSnapshot Snapshot();
    void Write(RegisterWrite write);
}

static class HandLocks
{
    private static readonly SemaphoreSlim left = new(1);
    private static readonly SemaphoreSlim right = new(1);
    public static SemaphoreSlim For(string side) => side switch
    {
        "left" => left,
        "right" => right,
        _ => throw new InvalidOperationException("Unknown hand")
    };
}

sealed record ExecuteRequest(string Id, bool Confirmed);
sealed record ReviewRequest(string Side);
sealed record RecoveryRequest(string Id, bool Confirmed);
sealed record ControlIncident(string Id, string? Side, string Reason, DateTimeOffset At,
    RegisterWrite? Write, ControlSnapshot? Before, ControlSnapshot? LastRead, DateTimeOffset? LastReadAt);
sealed record ControlReview(string Id, string Side, DateTimeOffset ExpiresAt, ControlSnapshot Snapshot,
    int[] Spread, int Samples, bool CanRecover, string? Issue, string? IncidentId);

sealed class ControlExecutionException(string message, bool mayHaveWritten, Exception inner)
    : InvalidOperationException(message, inner)
{
    public bool MayHaveWritten { get; } = mayHaveWritten;
}

sealed class ManualControl
{
    private readonly ConcurrentDictionary<string, ControlPlan> plans = new();
    private readonly SemaphoreSlim operation = new(1);
    private readonly Dictionary<string, SemaphoreSlim> handOperations = new() { ["left"] = new(1), ["right"] = new(1) };
    private readonly SemaphoreSlim journal = new(1);
    private readonly ConcurrentDictionary<string, ControlIncident> incidents = new();
    private readonly int retiredPositionIncidents;
    private readonly Func<string, IControlDevice> createDevice;
    private readonly string logPath;
    private readonly TimeSpan verificationDelay;
    private readonly Action<string, ControlSnapshot> publishSnapshot;
    private readonly RunArchive? archive;
    private ControlIncident? incident => incidents.Values.OrderBy(item => item.At).FirstOrDefault();
    private string? blocked => incident is { } currentIncident ? LockMessage(currentIncident.Reason) : null;
    private bool handsBusy => handOperations.Values.Any(gate => gate.CurrentCount == 0);
    private ControlReview? review;
    private static readonly JsonSerializerOptions logOptions = new() { PropertyNameCaseInsensitive = true };

    public ManualControl(string directory, Func<string, IControlDevice>? factory = null,
        Action<string, ControlSnapshot>? observer = null, TimeSpan? observationDelay = null, RunArchive? archive = null)
    {
        this.archive = archive;
        logPath = Path.Combine(directory, "control.jsonl");
        createDevice = factory ?? (side => new HandConnection(ConnectionSettings.Default, side));
        verificationDelay = observationDelay ?? (factory is null ? TimeSpan.FromMilliseconds(250) : TimeSpan.Zero);
        publishSnapshot = observer ?? ((_, _) => { });
        foreach (var restored in RestoreIncidents(logPath))
        {
            if (IsRetiredPositionIncident(restored)) retiredPositionIncidents++;
            else incidents[restored.Id] = restored;
        }
    }

    public object Status => new { locked = blocked is not null, reason = blocked, incident, incidentCount = incidents.Count, retiredPositionIncidents,
        busy = operation.CurrentCount == 0 || handsBusy, handsBusy = handOperations.ToDictionary(pair => pair.Key, pair => pair.Value.CurrentCount == 0), minAngle = 0, maxAngle = 1000 };

    private async Task<SemaphoreSlim> ReserveHandAsync(string side)
    {
        if (!await operation.WaitAsync(0)) throw new InvalidOperationException("正在核查或恢复，暂不能控制");
        try
        {
            if (blocked is not null) throw new InvalidOperationException(blocked);
            var gate = handOperations[side];
            if (!await gate.WaitAsync(0)) throw new InvalidOperationException("这只手有操作正在进行，禁止同手并发写入");
            return gate;
        }
        finally { operation.Release(); }
    }

    private async Task ReserveExclusiveAsync()
    {
        if (!await operation.WaitAsync(0)) throw new InvalidOperationException("有操作正在进行");
        if (handsBusy) { operation.Release(); throw new InvalidOperationException("有手部操作正在进行，暂不能核查或恢复"); }
    }

    public async Task<T> WithConnectionLockAsync<T>(Func<Task<T>> action, bool invalidatePlans = false)
    {
        await ReserveExclusiveAsync();
        try
        {
            await HandLocks.For("left").WaitAsync();
            try
            {
                await HandLocks.For("right").WaitAsync();
                try
                {
                    var result = await action();
                    if (invalidatePlans) { plans.Clear(); review = null; }
                    return result;
                }
                finally { HandLocks.For("right").Release(); }
            }
            finally { HandLocks.For("left").Release(); }
        }
        finally { operation.Release(); }
    }

    private static string LockMessage(string reason) => "写入后结果异常或不确定，后续控制已锁定。请只读核查并完成现场检查；不会自动重发。原因：" + reason;

    private static bool IsRetiredPositionIncident(ControlIncident record)
    {
        var positionOnly = Enumerable.Range(0, 6).Any(channel => record.Reason.StartsWith($"CH{channel} 出现预期范围外运动：", StringComparison.Ordinal)) ||
            record.Reason is "姿态与计划不一致，停止后续写入" or "观察窗口内姿态尚未稳定，暂停后续控制；不自动补发" or
                "观察窗口内未到预期位置，可能受力控限制；不自动补发";
        if (!positionOnly || record.Side is not ("left" or "right") || record.LastRead is not { } sample || record.Write is not { Values.Length: 6 } write) return false;
        try { ControlRules.ValidateFeedback(sample); }
        catch (InvalidOperationException) { return false; }
        if (sample.Forces.Where((force, index) => Math.Abs(force) > sample.Limits[index]).Any()) return false;
        var readback = write.Address switch { 1486 => sample.Targets, 1498 => sample.Limits, 1522 => sample.Speeds, _ => null };
        return readback?.Length == 6 && write.Values.Where((value, index) =>
            !(write.Address == 1486 && value == ushort.MaxValue) && readback[index] != value).Any() == false;
    }

    private static ControlIncident? RestoreIncident(string path) => RestoreIncidents(path).OrderBy(item => item.At).FirstOrDefault();

    private static ControlIncident[] RestoreIncidents(string path)
    {
        if (!File.Exists(path)) return [];
        var failures = new Dictionary<string, ControlIncident>();
        var pending = new Dictionary<string, ControlIncident>();
        var activePlans = new Dictionary<string, ControlPlan>();
        try
        {
            foreach (var line in File.ReadLines(path))
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                using var document = JsonDocument.Parse(line);
                var root = document.RootElement;
                var phase = root.GetProperty("phase").GetString();
                if (phase == "intent")
                {
                    var plan = root.GetProperty("plan").Deserialize<ControlPlan>(logOptions)!;
                    activePlans[plan.Id] = plan;
                }
                else if (phase == "write-intent")
                {
                    var id = root.GetProperty("Id").GetString()!;
                    activePlans.TryGetValue(id, out var plan);
                    pending[id] = new(id, plan?.Side, "上次写入缺少完整结束记录，需要核查", root.GetProperty("at").GetDateTimeOffset(),
                        root.GetProperty("write").Deserialize<RegisterWrite>(logOptions), plan?.Before, null, null);
                }
                else if (phase == "failed")
                {
                    var id = root.GetProperty("Id").GetString()!;
                    pending.Remove(id, out var unfinished);
                    activePlans.Remove(id, out var plan);
                    if (root.TryGetProperty("mayHaveWritten", out var written) && written.ValueKind == JsonValueKind.False) continue;
                    failures[id] = new(id, root.GetProperty("Side").GetString(), root.GetProperty("error").GetString()!, root.GetProperty("at").GetDateTimeOffset(),
                        root.TryGetProperty("write", out var write) ? write.Deserialize<RegisterWrite>(logOptions) : unfinished?.Write,
                        root.TryGetProperty("before", out var before) ? before.Deserialize<ControlSnapshot>(logOptions) : plan?.Before,
                        root.TryGetProperty("lastRead", out var lastRead) ? lastRead.Deserialize<ControlSnapshot>(logOptions) : null,
                        root.TryGetProperty("lastReadAt", out var readAt) && readAt.ValueKind != JsonValueKind.Null ? readAt.GetDateTimeOffset() : null);
                }
                else if (phase == "verified")
                {
                    var id = root.GetProperty("Id").GetString()!;
                    pending.Remove(id); activePlans.Remove(id);
                }
                else if (phase == "recovered")
                {
                    if (root.TryGetProperty("scope", out var scope))
                    {
                        if (scope.GetString() != "incident") throw new InvalidDataException("Unknown recovery scope");
                        var id = root.GetProperty("incidentId").GetString() ?? throw new InvalidDataException("Missing recovered incident");
                        failures.Remove(id); pending.Remove(id); activePlans.Remove(id);
                    }
                    else { failures.Clear(); pending.Clear(); activePlans.Clear(); }
                }
            }
            return failures.Values.Concat(pending.Values).ToArray();
        }
        catch (Exception exception)
        {
            return [new("journal-unavailable", null, "操作日志无法完整读取，保持锁定：" + exception.Message,
                DateTimeOffset.UtcNow, null, null, null, null)];
        }
    }

    public async Task<ControlReview> ReviewAsync(ReviewRequest request)
    {
        var handLock = HandLocks.For(request.Side);
        await ReserveExclusiveAsync();
        await handLock.WaitAsync();
        review = null;
        try
        {
            using var device = createDevice(request.Side);
            var samples = new List<ControlSnapshot>();
            for (var index = 0; index < 10; index++)
            {
                if (index > 0) await Task.Delay(verificationDelay);
                var sample = await Task.Run(device.Snapshot);
                publishSnapshot(request.Side, sample);
                samples.Add(sample);
            }
            string? issue = null;
            foreach (var sample in samples)
            {
                try { ControlRules.ValidateFeedback(sample); }
                catch (InvalidOperationException exception) { issue ??= exception.Message; }
                if (sample.Targets?.Length != 6) issue ??= "设备目标读回不完整";
                else if (sample.Targets.Any(value => (value < 0 || value > 1000) && value is not (-1 or 65535))) issue ??= "设备目标读回越界";
                if (sample.Limits.Length == 6 && sample.Forces.Where((force, index) => index >= 6 || Math.Abs(force) + 20 > sample.Limits[index]).Any())
                    issue ??= "核查期间受力缺少力限余量，先核查现场负载";
            }
            var spread = Enumerable.Range(0, 6).Select(channel => samples.All(sample => sample.Angles.Length == 6)
                ? samples.Max(sample => sample.Angles[channel]) - samples.Min(sample => sample.Angles[channel]) : int.MaxValue).ToArray();
            if (spread.Any(value => value > ControlRules.PositionTolerance)) issue ??= "采样期间姿态不稳定，不能恢复；先核查运动、接触或负载";
            var first = samples[0];
            if (samples.Any(sample => !sample.Speeds.SequenceEqual(first.Speeds) || !sample.Limits.SequenceEqual(first.Limits) ||
                sample.Targets is null || first.Targets is null || !sample.Targets.SequenceEqual(first.Targets))) issue ??= "核查期间参数或目标发生变化";
            var latest = samples[^1];
            if (blocked is not null && incident?.Side != request.Side) issue ??= "需核查发生异常的那只手；若日志无法确定手部，不能通过此入口解除锁定";
            review = new(Guid.NewGuid().ToString("N"), request.Side, DateTimeOffset.UtcNow.AddSeconds(60), latest,
                spread, samples.Count, blocked is not null && issue is null, issue, incident?.Id);
            return review;
        }
        finally { handLock.Release(); operation.Release(); }
    }

    public async Task<object> RecoverAsync(RecoveryRequest request)
    {
        if (!request.Confirmed) throw new InvalidOperationException("需先完成现场检查并确认建立新基线");
        await ReserveExclusiveAsync();
        SemaphoreSlim? handLock = null;
        try
        {
            var checkedState = review;
            review = null;
            if (blocked is null || checkedState is null || checkedState.Id != request.Id || !checkedState.CanRecover ||
                checkedState.ExpiresAt < DateTimeOffset.UtcNow || checkedState.IncidentId != incident?.Id)
                throw new InvalidOperationException("核查无效、过期或异常已变化，请重新进行只读核查");
            handLock = HandLocks.For(checkedState.Side);
            await handLock.WaitAsync();
            using var device = createDevice(checkedState.Side);
            var current = await Task.Run(device.Snapshot);
            publishSnapshot(checkedState.Side, current);
            ControlRules.CheckUnchanged(new(checkedState.Id, checkedState.Side, "review", checkedState.ExpiresAt,
                checkedState.Snapshot, [], checkedState.Snapshot.Angles), current);
            await AuditAsync(new { phase = "recovered", scope = "incident", at = DateTimeOffset.UtcNow, incidentId = incident?.Id, reviewId = checkedState.Id, checkedState.Side, current });
            plans.Clear();
            incidents.TryRemove(checkedState.IncidentId!, out _);
            return new { ok = true, checkedState.Side, angles = current.Angles, control = Status,
                message = blocked is null ? "已建立新的调试基线；没有写设备、清除设备故障或重发旧命令。这不是机械安全认证。" :
                    "本条异常已恢复；仍有其他异常待核查，控制继续锁定。没有写设备或重发动作。" };
        }
        finally { handLock?.Release(); operation.Release(); }
    }

    public async Task<ControlPlan> PreviewAsync(ControlRequest request)
    {
        archive?.Verify(request);
        if (request.Side is not ("left" or "right")) throw new InvalidOperationException("未知手部");
        if (blocked is not null) throw new InvalidOperationException(blocked);
        var reservation = await ReserveHandAsync(request.Side);
        var handLock = HandLocks.For(request.Side);
        await handLock.WaitAsync();
        try
        {
            using var device = createDevice(request.Side);
            var snapshot = await Task.Run(device.Snapshot);
            publishSnapshot(request.Side, snapshot);
            archive?.Append(request.RunId, new { source = "server", kind = "preview-sample", at = DateTimeOffset.UtcNow, request.NodeId, request.Side, snapshot });
            var plan = ControlRules.Prepare(request, snapshot);
            archive?.Append(plan.RunId, new { source = "server", kind = "preview", at = DateTimeOffset.UtcNow, plan.NodeId, plan });
            foreach (var previous in plans.Values.Where(item => item.Side == request.Side || item.ExpiresAt < DateTimeOffset.UtcNow))
                plans.TryRemove(previous.Id, out _);
            plans[plan.Id] = plan;
            return plan;
        }
        finally { handLock.Release(); reservation.Release(); }
    }

    public async Task<object> ExecuteAsync(ExecuteRequest request)
    {
        if (!request.Confirmed) throw new InvalidOperationException("未确认现场安全及真实执行");
        if (request.Id is null || !plans.TryRemove(request.Id, out var plan))
            throw new InvalidOperationException("预览无效或已使用，请重新预览；不能重试旧命令");
        if (plan.ExpiresAt < DateTimeOffset.UtcNow) throw new InvalidOperationException("预览已过期");
        if (blocked is not null) throw new InvalidOperationException(blocked);
        var reservation = await ReserveHandAsync(plan.Side);
        var handLock = HandLocks.For(plan.Side);
        await handLock.WaitAsync();
        var attempted = false;
        RegisterWrite? activeWrite = null;
        ControlSnapshot? current = null;
        DateTimeOffset? lastReadAt = null;
        var settled = true;
        try
        {
            archive?.EnsureOpen(plan.RunId);
            if (plan.ExpiresAt < DateTimeOffset.UtcNow) throw new InvalidOperationException("等待后预览已过期");
            using var device = createDevice(plan.Side);
            current = await Task.Run(device.Snapshot);
            lastReadAt = DateTimeOffset.UtcNow;
            publishSnapshot(plan.Side, current);
            ControlRules.CheckUnchanged(plan, current);
            if (plan.ExpiresAt < DateTimeOffset.UtcNow) throw new InvalidOperationException("复核后预览已过期");
            await AuditAsync(new { phase = "intent", at = DateTimeOffset.UtcNow, plan }, plan);
            foreach (var write in plan.Writes)
            {
                archive?.EnsureOpen(plan.RunId);
                if (blocked is not null) throw new InvalidOperationException("另一控制操作出现异常，停止后续写入：" + blocked);
                if (write.Address == 1486)
                {
                    current = await Task.Run(device.Snapshot);
                    lastReadAt = DateTimeOffset.UtcNow;
                    publishSnapshot(plan.Side, current);
                    var configured = plan.Before with
                    {
                        Speeds = plan.Writes.FirstOrDefault(stage => stage.Address == 1522)?.Values.Select(value => (int)value).ToArray() ?? plan.Before.Speeds,
                        Limits = plan.Writes.FirstOrDefault(stage => stage.Address == 1498)?.Values.Select(value => (int)value).ToArray() ?? plan.Before.Limits
                    };
                    ControlRules.CheckUnchanged(plan with { Before = configured }, current);
                }
                if (write.Address == 1498 && current.Forces.Where((force, index) => Math.Abs(force) + 20 > write.Values[index]).Any())
                    throw new InvalidOperationException("速度设置后受力已变化，停止后续力限设置");
                await AuditAsync(new { phase = "write-intent", at = DateTimeOffset.UtcNow, plan.Id, write }, plan);
                if (blocked is not null) throw new InvalidOperationException("另一控制操作出现异常，未发送本次写入：" + blocked);
                activeWrite = write;
                attempted = true;
                await Task.Run(() => device.Write(write));
                current = await Task.Run(device.Snapshot);
                lastReadAt = DateTimeOffset.UtcNow;
                publishSnapshot(plan.Side, current);
                ControlRules.ValidateFeedback(current);
                var actual = write.Address switch { 1486 => current.Targets, 1498 => current.Limits, _ => current.Speeds };
                if (actual?.Length != 6 || write.Values.Where((value, index) =>
                    !(write.Address == 1486 && value == ushort.MaxValue) && actual[index] != value).Any())
                    throw new InvalidOperationException("参数／目标读回不一致");
                var observationStarted = Stopwatch.GetTimestamp();
                var maximumSamples = write.Address == 1486 ? 120 : 8;
                var observedAngles = new Queue<int[]>();
                for (var sample = 0; sample < maximumSamples; sample++)
                {
                    await Task.Delay(verificationDelay);
                    if (blocked is not null) throw new InvalidOperationException("另一控制操作出现异常，停止后续控制：" + blocked);
                    current = await Task.Run(device.Snapshot);
                    lastReadAt = DateTimeOffset.UtcNow;
                    publishSnapshot(plan.Side, current);
                    archive?.Append(plan.RunId, new { source = "server", kind = "sample", at = lastReadAt, plan.NodeId, plan.Id, plan.Side, snapshot = current });
                    ControlRules.ValidateFeedback(current);
                    if (current.Forces.Where((force, index) => Math.Abs(force) > current.Limits[index]).Any())
                        throw new InvalidOperationException("实际受力超过当前力限标度，停止后续写入：" + string.Join("；",
                            Enumerable.Range(0, 6).Where(index => Math.Abs(current.Forces[index]) > current.Limits[index])
                                .Select(index => $"CH{index} 实际={current.Forces[index]}，力限={current.Limits[index]}")));
                    observedAngles.Enqueue(current.Angles.ToArray());
                    if (observedAngles.Count > 8) observedAngles.Dequeue();
                    if (sample >= 7 && write.Address == 1486 &&
                        (ControlRules.IsSettled(observedAngles) ||
                         Stopwatch.GetElapsedTime(observationStarted) >= TimeSpan.FromSeconds(30)))
                        break;
                }
                if (write.Address == 1486) settled = ControlRules.IsSettled(observedAngles);
                await AuditAsync(new { phase = "write-verified", at = DateTimeOffset.UtcNow, plan.Id, write.Address, current }, plan);
            }
            var deviations = current.Angles.Select((value, index) => value - plan.ExpectedAngles[index]).ToArray();
            var targetTolerance = ControlRules.TargetTolerance;
            var reached = deviations.All(value => Math.Abs(value) <= targetTolerance);
            var differences = string.Join("；", Enumerable.Range(0, 6).Where(channel => Math.Abs(deviations[channel]) > targetTolerance)
                .Select(channel => $"CH{channel} 目标={plan.ExpectedAngles[channel]}，实际={current.Angles[channel]}，差值={deviations[channel]}"));
            var message = !settled ? $"命令已写入，观察结束时反馈仍有变化；{differences}。仅记录，不因位置变化中止任务" :
                reached ? $"命令已写入，当前反馈在 ±{targetTolerance} 点到位容差内；不是机械安全保证" :
                $"命令已写入，实际与目标的偏差超过 ±{targetTolerance} 点：{differences}。仅记录，不因位置偏差中止任务";
            await AuditAsync(new { phase = "verified", at = DateTimeOffset.UtcNow, plan.Id, plan.Side, current, reached, settled, deviations, targetTolerance }, plan);
            return new { ok = true, plan.Id, plan.Side, angles = current.Angles, reached, settled, deviations, targetTolerance, message };
        }
        catch (Exception exception)
        {
            if (attempted)
            {
                incidents[plan.Id] = new(plan.Id, plan.Side, exception.GetBaseException().Message, DateTimeOffset.UtcNow, activeWrite, plan.Before, current, lastReadAt);
                review = null;
            }
            try { await AuditAsync(new { phase = "failed", at = DateTimeOffset.UtcNow, plan.Id, plan.Side, mayHaveWritten = attempted,
                write = activeWrite, before = plan.Before, expectedAngles = plan.ExpectedAngles, lastRead = current, lastReadAt,
                error = exception.GetBaseException().Message }, plan); }
            catch { }
            throw new ControlExecutionException(exception.GetBaseException().Message, attempted, exception);
        }
        finally { handLock.Release(); reservation.Release(); }
    }

    private async Task AuditAsync(object record, ControlPlan? plan = null)
    {
        await journal.WaitAsync();
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(logPath)!);
            await File.AppendAllTextAsync(logPath, JsonSerializer.Serialize(record) + Environment.NewLine);
            archive?.Append(plan?.RunId, new { source = "server", kind = "control", nodeId = plan?.NodeId, record });
        }
        finally { journal.Release(); }
    }

    public static async Task SelfTestAsync()
    {
        var directory = Path.Combine(Path.GetTempPath(), "rh56-control-test-" + Guid.NewGuid().ToString("N"));
        var device = new FakeControlDevice();
        var control = new ManualControl(directory, _ => device);
        try
        {
            var runArchive = new RunArchive(Path.Combine(directory, "runs"));
            var runDevice = new FakeControlDevice();
            var runControl = new ManualControl(Path.Combine(directory, "archived-control"), _ => runDevice, archive: runArchive);
            var runId = Guid.NewGuid().ToString("N");
            var runAngles = runDevice.Snapshot().Angles.ToArray();
            runAngles[0] = 540;
            var runNodes = JsonSerializer.SerializeToElement(new[] { new { id = "pose-node", kind = "gesture", side = "left", speed = 30, force = 600,
                gesture = new { angles = runAngles } } });
            runArchive.Start(new(runId, "Archived pose", "serial", runNodes), new { });
            var runPlan = await runControl.PreviewAsync(new("left", "pose", Speed: 30, Force: 600, Angles: runAngles, RunId: runId, NodeId: "pose-node"));
            await runControl.ExecuteAsync(new(runPlan.Id, true));
            var archivedEvents = JsonSerializer.SerializeToElement(runArchive.Read(runId)).GetProperty("events");
            var samples = archivedEvents.EnumerateArray().Where(item => item.GetProperty("kind").GetString() == "sample").ToArray();
            if (samples.Length < 8 || samples[^1].GetProperty("nodeId").GetString() != "pose-node" ||
                samples[^1].GetProperty("snapshot").GetProperty("limits")[0].GetInt32() != 600 || runDevice.AngleWrites != 1)
                throw new Exception("Archived node parameters or feedback missing");
            runArchive.Finish(runId, new("completed", "test"));
            try { await runControl.PreviewAsync(new("left", "pose", Speed: 30, Force: 600, Angles: runAngles, RunId: runId, NodeId: "pose-node")); throw new Exception("Finished run accepted command"); }
            catch (InvalidOperationException) { }
            Console.WriteLine("PASS: archived pose applies node parameters, records server feedback and rejects finished run commands. No hardware accessed.");
            var plan = await control.PreviewAsync(new("left", "angle", 0, 540));
            if (device.Writes != 0) throw new Exception("Preview wrote to device");
            try { await control.ExecuteAsync(new(plan.Id, false)); throw new Exception("Missing confirmation accepted"); }
            catch (InvalidOperationException) { }
            await control.ExecuteAsync(new(plan.Id, true));
            if (device.Writes != 1) throw new Exception("Expected exactly one angle write");
            var rejected = false;
            try { await control.ExecuteAsync(new(plan.Id, true)); }
            catch (InvalidOperationException) { rejected = true; }
            if (!rejected || device.Writes != 1) throw new Exception("Replay not rejected");
            var second = await control.PreviewAsync(new("left", "angle", 0, 550));
            device.MoveOtherChannel = true;
            var moved = JsonSerializer.SerializeToElement(await control.ExecuteAsync(new(second.Id, true)));
            if (control.blocked is not null || !moved.GetProperty("reached").GetBoolean() || moved.GetProperty("deviations")[2].GetInt32() != 20)
                throw new Exception("Within-tolerance other-channel offset locked, warned or hidden");
            var brokenWrite = await control.PreviewAsync(new("left", "angle", 0, 560));
            device.FailOnAddress = 1486;
            try { await control.ExecuteAsync(new(brokenWrite.Id, true)); throw new Exception("Write failure accepted"); }
            catch (ControlExecutionException exception) when (exception.MayHaveWritten) { }
            device.FailOnAddress = null;
            try { await control.PreviewAsync(new("left", "angle", 0, 560)); throw new Exception("Fault latch not enforced"); }
            catch (InvalidOperationException) { }
            var settingsDevice = new FakeControlDevice();
            var settingsControl = new ManualControl(Path.Combine(directory, "settings"), _ => settingsDevice);
            var settingsPlan = await settingsControl.PreviewAsync(new("right", "limits", Speed: 40, Force: 600));
            await settingsControl.ExecuteAsync(new(settingsPlan.Id, true));
            if (settingsDevice.Writes != 2 || settingsDevice.AngleWrites != 0) throw new Exception("Configuration sent an angle command");
            var expiredPlan = await settingsControl.PreviewAsync(new("right", "angle", 0, 520));
            settingsControl.plans[expiredPlan.Id] = expiredPlan with { ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1) };
            try { await settingsControl.ExecuteAsync(new(expiredPlan.Id, true)); throw new Exception("Expired plan accepted"); }
            catch (InvalidOperationException) { }
            if (settingsDevice.Writes != 2) throw new Exception("Rejected request wrote to device");
            var refusedPlan = await settingsControl.PreviewAsync(new("right", "angle", 0, 520));
            settingsDevice.RefuseRead = true;
            try { await settingsControl.ExecuteAsync(new(refusedPlan.Id, true)); throw new Exception("Read failure accepted"); }
            catch (ControlExecutionException exception) when (!exception.MayHaveWritten) { }
            if (settingsDevice.Writes != 2) throw new Exception("Read failure caused a write");
            settingsDevice.RefuseRead = false;
            var retryPlan = await settingsControl.PreviewAsync(new("right", "angle", 0, 520));
            await settingsControl.ExecuteAsync(new(retryPlan.Id, true));
            if (settingsDevice.AngleWrites != 1) throw new Exception("Pre-write refusal blocked a fresh command");
            var startupDevice = new FakeControlDevice();
            startupDevice.SetParameters(1000, 2000);
            var startupControl = new ManualControl(Path.Combine(directory, "startup"), _ => startupDevice);
            var startupPlan = await startupControl.PreviewAsync(new("left", "angle", 0, 540));
            if (startupDevice.Writes != 0) throw new Exception("Combined preview wrote to device");
            await startupControl.ExecuteAsync(new(startupPlan.Id, true));
            if (!startupDevice.Addresses.SequenceEqual(new ushort[] { 1522, 1498, 1486 })) throw new Exception("Combined write order failed");
            var nextPlan = await startupControl.PreviewAsync(new("left", "angle", 0, 550));
            await startupControl.ExecuteAsync(new(nextPlan.Id, true));
            if (!startupDevice.Addresses.SequenceEqual(new ushort[] { 1522, 1498, 1486, 1486 })) throw new Exception("Matching settings rewritten");
            Action<FakeControlDevice>[] failures = [
                fake => fake.FailOnAddress = 1522,
                fake => fake.FailOnAddress = 1498,
                fake => fake.IgnoreOnAddress = 1522,
                fake => fake.IgnoreOnAddress = 1498,
                fake => fake.RaiseForceAfterSettings = true
            ];
            foreach (var configureFailure in failures)
            {
                var failedDevice = new FakeControlDevice();
                failedDevice.SetParameters(1000, 2000);
                configureFailure(failedDevice);
                var failedControl = new ManualControl(Path.Combine(directory, Guid.NewGuid().ToString("N")), _ => failedDevice);
                var failedPlan = await failedControl.PreviewAsync(new("left", "angle", 0, 540));
                try { await failedControl.ExecuteAsync(new(failedPlan.Id, true)); throw new Exception("Failed setting stage accepted"); }
                catch (ControlExecutionException exception) when (exception.MayHaveWritten) { }
                if (failedDevice.AngleWrites != 0 || failedControl.blocked is null) throw new Exception("Setting failure did not prevent angle and latch");
            }
            Console.WriteLine("PASS: preview, one-shot commit, duplicate rejection, readback, offset warning without lock, write-failure latch. No hardware accessed.");
            Console.WriteLine("PASS: pre-write refusal permits a fresh command; post-write uncertainty remains latched.");
            Console.WriteLine("PASS: combined speed/force/angle, matching settings skipped, parameter readback/write/force failures prevent angle. No hardware accessed.");
            foreach (var echoIgnored in new[] { false, true })
            {
                var singleDevice = new FakeControlDevice { EchoIgnoredTargets = echoIgnored };
                var singleControl = new ManualControl(Path.Combine(directory, "single-" + echoIgnored), _ => singleDevice);
                var singlePlan = await singleControl.PreviewAsync(new("right", "single", 0, 540));
                await singleControl.ExecuteAsync(new(singlePlan.Id, true));
                if (!singleDevice.Snapshot().Angles.SequenceEqual(new[] { 540, 200, 300, 400, 500, 600 }) || singleDevice.Writes != 1)
                    throw new Exception("Single command changed ignored channels");
                singleDevice.MoveOtherChannel = true;
                var unexpected = await singleControl.PreviewAsync(new("right", "single", 0, 550));
                await singleControl.ExecuteAsync(new(unexpected.Id, true));
                if (singleControl.blocked is not null) throw new Exception("Ignored-channel offset locked");
            }
            Console.WriteLine("PASS: documented -1 command, both ignored-target readbacks, other-channel motion does not lock.");
            var settingsMotion = new FakeControlDevice { MoveDuringSettings = true };
            settingsMotion.SetParameters(1000, 2000);
            var settingsMotionControl = new ManualControl(Path.Combine(directory, "settings-motion"), _ => settingsMotion);
            var settingsMotionPlan = await settingsMotionControl.PreviewAsync(new("left", "single", 0, 800));
            await settingsMotionControl.ExecuteAsync(new(settingsMotionPlan.Id, true));
            if (settingsMotion.AngleWrites != 1 || settingsMotionControl.blocked is not null) throw new Exception("Parameter-stage position change blocked angle");
            foreach (var kind in new[] { "single", "angle" })
            {
                var rangeDevice = new FakeControlDevice();
                var rangeControl = new ManualControl(Path.Combine(directory, "range-" + kind), _ => rangeDevice);
                foreach (var target in new[] { 620, 0, 1000 })
                {
                    var writesBefore = rangeDevice.AngleWrites;
                    var rangePlan = await rangeControl.PreviewAsync(new("left", kind, 0, target));
                    if (rangePlan.Writes.Count(write => write.Address == 1486) != 1)
                        throw new Exception("Full-range target was split into steps");
                    await rangeControl.ExecuteAsync(new(rangePlan.Id, true));
                    if (rangeDevice.AngleWrites != writesBefore + 1 ||
                        !rangeDevice.Snapshot().Angles.SequenceEqual(new[] { target, 200, 300, 400, 500, 600 }))
                        throw new Exception("Full-range direct command failed");
                }
            }
            Console.WriteLine("PASS: +120, lower/upper endpoints and 0-to-1000 each use one angle write; other channels unchanged.");
            var poseDevice = new FakeControlDevice();
            poseDevice.SetParameters(1000, 2000);
            var poseControl = new ManualControl(Path.Combine(directory, "pose"), _ => poseDevice);
            var poseAngles = new[] { 800, 700, 600, 500, 400, 300 };
            var posePlan = await poseControl.PreviewAsync(new("right", "pose", Angles: poseAngles));
            poseAngles[0] = 0;
            if (poseDevice.Writes != 0 || posePlan.ExpectedAngles[0] != 800) throw new Exception("Pose preview mutated or wrote");
            var poseResult = JsonSerializer.SerializeToElement(await poseControl.ExecuteAsync(new(posePlan.Id, true)));
            if (!poseResult.GetProperty("reached").GetBoolean() ||
                !poseDevice.Snapshot().Angles.SequenceEqual(new[] { 800, 700, 600, 500, 400, 300 }) ||
                !poseDevice.Addresses.SequenceEqual(new ushort[] { 1522, 1498, 1486 }))
                throw new Exception("Pose did not execute as one six-channel target after parameters");
            var repeatedPose = await poseControl.PreviewAsync(new("right", "pose", Angles: [800, 700, 600, 500, 400, 300]));
            await poseControl.ExecuteAsync(new(repeatedPose.Id, true));
            if (poseDevice.AngleWrites != 2) throw new Exception("Repeated pose failed");
            Console.WriteLine("PASS: six-channel pose validation, immutable read-only preview, parameter staging, one angle write and repeated pose.");
            await ParallelSelfTestAsync(Path.Combine(directory, "parallel"));
            var slowDevice = new FakeControlDevice { MotionPerRead = 25 };
            var slowControl = new ManualControl(Path.Combine(directory, "slow"), _ => slowDevice);
            foreach (var target in new[] { 0, 1000 })
            {
                var slowPlan = await slowControl.PreviewAsync(new("left", "single", 0, target));
                await slowControl.ExecuteAsync(new(slowPlan.Id, true));
                if (slowDevice.Snapshot().Angles[0] != target) throw new Exception("Slow target not reached");
            }
            if (slowDevice.AngleWrites != 2) throw new Exception("Slow movement triggered extra writes");
            foreach (var faultDuringMotion in new[] { false, true })
            {
                var stalledDevice = new FakeControlDevice { MotionPerRead = faultDuringMotion ? 25 : 1 };
                var stalledControl = new ManualControl(Path.Combine(directory, "stalled-" + faultDuringMotion), _ => stalledDevice,
                    (_, feedback) => { if (faultDuringMotion && stalledDevice.AngleWrites > 0 && feedback.Angles[0] >= 600) stalledDevice.FaultOnRead = true; });
                var stalledPlan = await stalledControl.PreviewAsync(new("left", "single", 0, 1000));
                if (faultDuringMotion)
                {
                    try { await stalledControl.ExecuteAsync(new(stalledPlan.Id, true)); throw new Exception("Device fault accepted"); }
                    catch (ControlExecutionException exception) when (exception.MayHaveWritten) { }
                    if (stalledControl.blocked is null) throw new Exception("Device fault not locked");
                }
                else
                {
                    var result = JsonSerializer.SerializeToElement(await stalledControl.ExecuteAsync(new(stalledPlan.Id, true)));
                    if (stalledControl.blocked is not null || result.GetProperty("settled").GetBoolean() || result.GetProperty("reached").GetBoolean())
                        throw new Exception("Unsettled motion locked or falsely reported complete");
                }
                if (stalledDevice.AngleWrites != 1) throw new Exception("Observation caused extra writes");
            }
            Console.WriteLine("PASS: slow motion waits; observation timeout reports unsettled without lock/retry; device faults still lock.");
            foreach (var scenario in new[] { (Channel: 4, Target: 422, Offset: 7), (Channel: 5, Target: 885, Offset: -13),
                (Channel: 5, Target: 987, Offset: -14), (Channel: 4, Target: 422, Offset: 20), (Channel: 4, Target: 422, Offset: -20),
                (Channel: 4, Target: 422, Offset: 21), (Channel: 4, Target: 422, Offset: -21), (Channel: 4, Target: 422, Offset: 66) })
            {
                var offsetDevice = new FakeControlDevice { TargetFeedbackOffset = scenario.Offset };
                offsetDevice.SetAngles([998, 998, 998, 1000, 56, 957]);
                var offsetDirectory = Path.Combine(directory, $"offset-{scenario.Channel}-{scenario.Offset}");
                var offsetControl = new ManualControl(offsetDirectory, _ => offsetDevice);
                var offsetPlan = await offsetControl.PreviewAsync(new("right", "single", scenario.Channel, scenario.Target));
                var offsetResult = JsonSerializer.SerializeToElement(await offsetControl.ExecuteAsync(new(offsetPlan.Id, true)));
                var actualAngle = offsetDevice.Snapshot().Angles[scenario.Channel];
                var expectedReached = Math.Abs(scenario.Offset) <= 20;
                if (offsetDevice.AngleWrites != 1 || actualAngle != scenario.Target + scenario.Offset ||
                    offsetControl.blocked is not null || offsetResult.GetProperty("reached").GetBoolean() != expectedReached ||
                    offsetResult.GetProperty("targetTolerance").GetInt32() != 20 || !offsetResult.GetProperty("settled").GetBoolean() ||
                    offsetResult.GetProperty("deviations")[scenario.Channel].GetInt32() != scenario.Offset ||
                    (!expectedReached && !offsetResult.GetProperty("message").GetString()!.Contains($"实际={actualAngle}")) ||
                    new ManualControl(offsetDirectory, _ => offsetDevice).blocked is not null)
                    throw new Exception("Target tolerance classification, raw deviation or nonblocking result incorrect");
                _ = await offsetControl.PreviewAsync(new("right", "single", scenario.Channel, scenario.Target));
                if (offsetDevice.AngleWrites != 1) throw new Exception("Next preview resent the target");
            }
            Console.WriteLine("PASS: offsets 7, -13, -14 and +/-20 accepted; +/-21 and 66 warn without lock/retry; raw deviations retained.");
            foreach (var target in new[] { 0, 1000 })
            {
                var outsideDevice = new FakeControlDevice { TargetFeedbackOffset = target == 0 ? -1 : 1 };
                var outsideControl = new ManualControl(Path.Combine(directory, "outside-" + target), _ => outsideDevice);
                var outsidePlan = await outsideControl.PreviewAsync(new("right", "single", 5, target));
                try { await outsideControl.ExecuteAsync(new(outsidePlan.Id, true)); throw new Exception("Out-of-range selected feedback accepted"); }
                catch (ControlExecutionException exception) when (exception.MayHaveWritten && exception.Message.Contains("角度反馈越界")) { }
                if (outsideDevice.AngleWrites != 1 || outsideControl.blocked is null)
                    throw new Exception("Overall angle limits did not lock without retry");
            }
            Console.WriteLine("PASS: selected-channel feedback below 0 or above 1000 still locks without retry.");
            var restored = new ManualControl(directory, _ => device);
            if (restored.blocked is null || restored.incident?.Side != "left" || restored.incident.LastRead is null)
                throw new Exception("Restart lost incident or failure snapshot");
            var writeCount = device.Writes;
            device.DriftPerRead = 2;
            if ((await restored.ReviewAsync(new("left"))).CanRecover) throw new Exception("Moving hand passed recovery review");
            device.DriftPerRead = 0;
            device.FaultOnRead = true;
            if ((await restored.ReviewAsync(new("left"))).CanRecover) throw new Exception("Fault passed recovery review");
            device.FaultOnRead = false;
            device.ForceSpikeReads = 1;
            if ((await restored.ReviewAsync(new("left"))).CanRecover) throw new Exception("Transient force spike passed recovery review");
            if ((await restored.ReviewAsync(new("right"))).CanRecover) throw new Exception("Wrong hand passed recovery review");
            var checkedState = await restored.ReviewAsync(new("left"));
            try { await restored.RecoverAsync(new(checkedState.Id, false)); throw new Exception("Unconfirmed recovery accepted"); }
            catch (InvalidOperationException) { }
            device.SetParameters(60, 700);
            try { await restored.RecoverAsync(new(checkedState.Id, true)); throw new Exception("Changed parameters accepted at recovery"); }
            catch (InvalidOperationException) { }
            device.SetParameters(50, 700);
            checkedState = await restored.ReviewAsync(new("left"));
            restored.review = checkedState with { ExpiresAt = DateTimeOffset.UtcNow.AddSeconds(-1) };
            try { await restored.RecoverAsync(new(checkedState.Id, true)); throw new Exception("Expired recovery accepted"); }
            catch (InvalidOperationException) { }
            checkedState = await restored.ReviewAsync(new("left"));
            await restored.RecoverAsync(new(checkedState.Id, true));
            if (device.Writes != writeCount || restored.blocked is not null) throw new Exception("Recovery wrote device or failed to unlock");
            try { await restored.RecoverAsync(new(checkedState.Id, true)); throw new Exception("Recovery replay accepted"); }
            catch (InvalidOperationException) { }
            if (new ManualControl(directory, _ => device).blocked is not null) throw new Exception("Recorded recovery not restored");
            await startupControl.AuditAsync(new { phase = "write-intent", at = DateTimeOffset.UtcNow, Id = nextPlan.Id, write = nextPlan.Writes[^1] });
            if (new ManualControl(Path.Combine(directory, "startup"), _ => startupDevice).blocked is null) throw new Exception("Unfinished write unlocked on restart");
            var brokenLog = Path.Combine(directory, "broken.jsonl");
            await File.WriteAllTextAsync(brokenLog, "{broken");
            if (RestoreIncident(brokenLog) is null) throw new Exception("Unreadable log did not fail closed");
            var retiredSnapshot = new FakeControlDevice().Snapshot() with { Angles = [500, 200, 300, 400, 500, 974], Targets = [65535, 65535, 65535, 65535, 65535, 987] };
            var retired = new ControlIncident("old-position", "right", "CH5 出现预期范围外运动：实际=974，允许=982..992，起点=987，目标=987", DateTimeOffset.UtcNow,
                new(1486, [65535, 65535, 65535, 65535, 65535, 987]), retiredSnapshot, retiredSnapshot, DateTimeOffset.UtcNow);
            if (!IsRetiredPositionIncident(retired)) throw new Exception("Known position-only incident not retired");
            foreach (var unsafeRecord in new[] {
                retired with { Reason = "Communication timeout" }, retired with { LastRead = null },
                retired with { LastRead = retiredSnapshot with { Faults = [1, 0, 0, 0, 0, 0] } },
                retired with { LastRead = retiredSnapshot with { Forces = [800, 0, 0, 0, 0, 0] } },
                retired with { LastRead = retiredSnapshot with { Targets = [65535, 65535, 65535, 65535, 65535, 986] } }
            }) if (IsRetiredPositionIncident(unsafeRecord)) throw new Exception("Uncertain or unsafe incident retired");
            var retiredDirectory = Path.Combine(directory, "retired-position");
            var retiredDevice = new FakeControlDevice();
            var journalControl = new ManualControl(retiredDirectory, _ => retiredDevice);
            await journalControl.AuditAsync(new { phase = "failed", at = retired.At, retired.Id, retired.Side, mayHaveWritten = true,
                write = retired.Write, before = retired.Before, lastRead = retired.LastRead, lastReadAt = retired.LastReadAt, error = retired.Reason });
            var migrated = new ManualControl(retiredDirectory, _ => retiredDevice);
            if (migrated.blocked is not null || migrated.retiredPositionIncidents != 1 || retiredDevice.Writes != 0 ||
                RestoreIncidents(Path.Combine(retiredDirectory, "control.jsonl")).Length != 1)
                throw new Exception("Retirement wrote hardware or erased history");
            Console.WriteLine("PASS: known position-only lock retired without writes or log deletion; faults, force, missing reads and target mismatch retained.");
            Console.WriteLine("PASS: persistent incident, failure snapshots, stable read-only review, fault/drift/wrong-hand/expiry/stale/confirmation guards, recovery without writes or replay.");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }

    private static async Task ParallelSelfTestAsync(string directory)
    {
        foreach (var fail in new[] { false, true })
        {
            using var barrier = new Barrier(2);
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var left = new FakeControlDevice { FailOnAddress = fail ? (ushort)1486 : null };
            var right = new FakeControlDevice { FailOnAddress = fail ? (ushort)1486 : null };
            left.OnWrite = () => { entered.TrySetResult(); if (!barrier.SignalAndWait(TimeSpan.FromSeconds(5))) throw new Exception("Left concurrency timeout"); };
            right.OnWrite = () => { if (!barrier.SignalAndWait(TimeSpan.FromSeconds(5))) throw new Exception("Right concurrency timeout"); };
            var path = Path.Combine(directory, fail.ToString());
            var control = new ManualControl(path, side => side == "left" ? left : right);
            var leftPlan = await control.PreviewAsync(new("left", "single", 0, 540));
            var rightPlan = await control.PreviewAsync(new("right", "single", 0, 540));
            var leftTask = control.ExecuteAsync(new(leftPlan.Id, true));
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            try { await control.PreviewAsync(new("left", "single", 0, 550)); throw new Exception("Same-hand concurrency accepted"); }
            catch (InvalidOperationException) { }
            try { await control.ReviewAsync(new("right")); throw new Exception("Review overlapped execution"); }
            catch (InvalidOperationException) { }
            try { await control.WithConnectionLockAsync(() => Task.FromResult(true), true); throw new Exception("Configuration changed during execution"); }
            catch (InvalidOperationException) { }
            var rightTask = control.ExecuteAsync(new(rightPlan.Id, true));
            try { await Task.WhenAll(leftTask, rightTask); if (fail) throw new Exception("Write failure accepted"); }
            catch (ControlExecutionException) when (fail) { }
            if (left.Writes != 1 || right.Writes != 1) throw new Exception("Parallel hands did not each write once");
            var restored = new ManualControl(path, side => side == "left" ? left : right);
            if (!fail && restored.blocked is not null) throw new Exception("Interleaved successful journal locked");
            if (!fail)
            {
                var beforeChange = await restored.PreviewAsync(new("left", "single", 0, 550));
                try { await restored.WithConnectionLockAsync(() => Task.FromException<int>(new IOException("Save failed")), true); }
                catch (IOException) { }
                if (!restored.plans.ContainsKey(beforeChange.Id)) throw new Exception("Failed configuration save invalidated plan");
                await restored.WithConnectionLockAsync(() => Task.FromResult(true));
                if (!restored.plans.ContainsKey(beforeChange.Id)) throw new Exception("Read-only connection check invalidated plan");
                await restored.WithConnectionLockAsync(() => Task.FromResult(true), true);
                try { await restored.ExecuteAsync(new(beforeChange.Id, true)); throw new Exception("Old plan survived configuration change"); }
                catch (InvalidOperationException) { }
                if (left.Writes != 1 || right.Writes != 1) throw new Exception("Configuration operation wrote hardware");
            }
            if (fail)
            {
                if (restored.incidents.Count != 2) throw new Exception("Concurrent incidents lost on restart");
                for (var remaining = 1; remaining >= 0; remaining--)
                {
                    var review = await restored.ReviewAsync(new(restored.incident!.Side!));
                    await restored.RecoverAsync(new(review.Id, true));
                    if (restored.incidents.Count != remaining || new ManualControl(path, side => side == "left" ? left : right).incidents.Count != remaining)
                        throw new Exception("Recovery cleared unrelated incident");
                }
                if (left.Writes != 1 || right.Writes != 1) throw new Exception("Recovery wrote devices");
            }
        }
        var interruptedPath = Path.Combine(directory, "interrupted");
        var interrupted = new ManualControl(interruptedPath, _ => new FakeControlDevice());
        var pendingLeft = await interrupted.PreviewAsync(new("left", "single", 0, 540));
        var finishedRight = await interrupted.PreviewAsync(new("right", "single", 0, 540));
        await interrupted.AuditAsync(new { phase = "intent", at = DateTimeOffset.UtcNow, plan = pendingLeft });
        await interrupted.AuditAsync(new { phase = "intent", at = DateTimeOffset.UtcNow, plan = finishedRight });
        await interrupted.AuditAsync(new { phase = "write-intent", at = DateTimeOffset.UtcNow, pendingLeft.Id, write = pendingLeft.Writes[0] });
        await interrupted.AuditAsync(new { phase = "write-intent", at = DateTimeOffset.UtcNow, finishedRight.Id, write = finishedRight.Writes[0] });
        await interrupted.AuditAsync(new { phase = "verified", at = DateTimeOffset.UtcNow, finishedRight.Id });
        var unfinished = RestoreIncidents(Path.Combine(interruptedPath, "control.jsonl"));
        if (unfinished.Length != 1 || unfinished[0].Id != pendingLeft.Id || unfinished[0].Side != "left" || unfinished[0].Before is null)
            throw new Exception("Peer completion cleared an unfinished write or lost its hand");
        await interrupted.AuditAsync(new { phase = "write-intent", at = DateTimeOffset.UtcNow, finishedRight.Id, write = finishedRight.Writes[0] });
        await interrupted.AuditAsync(new { phase = "recovered", at = DateTimeOffset.UtcNow, incidentId = finishedRight.Id });
        if (RestoreIncidents(Path.Combine(interruptedPath, "control.jsonl")).Length != 0)
            throw new Exception("Legacy global recovery did not preserve its original meaning");
        Console.WriteLine("PASS: simultaneous hand writes, same-hand exclusion, independent previews, serialized journal, dual incidents/individual recovery and interleaved crash recovery.");
        Console.WriteLine("PASS: configuration excludes active control, successful save invalidates plans, failed save and read-only checks preserve plans without writes.");
    }

    private sealed class FakeControlDevice : IControlDevice
    {
        private ControlSnapshot snapshot = new([500, 200, 300, 400, 500, 600], new int[6],
            Enumerable.Repeat(50, 6).ToArray(), Enumerable.Repeat(700, 6).ToArray(), new int[6], Enumerable.Repeat(30, 6).ToArray(), [500, 200, 300, 400, 500, 600]);
        public int Writes { get; private set; }
        public Action? OnWrite { get; set; }
        public int AngleWrites { get; private set; }
        public List<ushort> Addresses { get; } = new();
        public ushort? FailOnAddress { get; set; }
        public ushort? IgnoreOnAddress { get; set; }
        public bool MoveDuringSettings { get; set; }
        public bool RaiseForceAfterSettings { get; set; }
        public bool EchoIgnoredTargets { get; set; }
        public int DriftPerRead { get; set; }
        public bool FaultOnRead { get; set; }
        public int ForceSpikeReads { get; set; }
        public int MotionPerRead { get; set; }
        public int TargetFeedbackOffset { get; set; }
        public void SetAngles(int[] angles) => snapshot = snapshot with { Angles = angles.ToArray(), Targets = angles.ToArray() };
        private int[]? pendingAngles;
        public void SetParameters(int speed, int force) => snapshot = snapshot with
        {
            Speeds = Enumerable.Repeat(speed, 6).ToArray(), Limits = Enumerable.Repeat(force, 6).ToArray()
        };
        public bool MoveOtherChannel { get; set; }
        public bool RefuseRead { get; set; }
        public ControlSnapshot Snapshot()
        {
            if (RefuseRead) throw new IOException("Simulated pre-write read failure");
            if (pendingAngles is not null)
                for (var channel = 0; channel < 6; channel++)
                    snapshot.Angles[channel] += Math.Clamp(pendingAngles[channel] - snapshot.Angles[channel], -MotionPerRead, MotionPerRead);
            snapshot.Angles[5] += DriftPerRead;
            var forces = snapshot.Forces.ToArray();
            if (ForceSpikeReads > 0) { ForceSpikeReads--; forces[0] = snapshot.Limits[0] - 1; }
            return snapshot with
            {
                Angles = snapshot.Angles.ToArray(), Forces = forces,
                Speeds = snapshot.Speeds.ToArray(), Limits = snapshot.Limits.ToArray(),
                Faults = FaultOnRead ? [1, 0, 0, 0, 0, 0] : snapshot.Faults.ToArray(), Temperatures = snapshot.Temperatures.ToArray(),
                Targets = snapshot.Targets?.ToArray(), Currents = snapshot.Currents?.ToArray()
            };
        }
        public void Write(RegisterWrite write)
        {
            _ = ControlRules.Encode(write);
            Writes++;
            Addresses.Add(write.Address);
            OnWrite?.Invoke();
            if (write.Address == FailOnAddress) throw new IOException("Simulated setting write failure");
            if (write.Address == IgnoreOnAddress) return;
            var values = write.Values.Select(value => (int)value).ToArray();
            if (write.Address == 1486)
            {
                AngleWrites++;
                var targetAngles = values.Select((value, index) => value == ushort.MaxValue ? snapshot.Angles[index] :
                    value + (value != snapshot.Angles[index] ? TargetFeedbackOffset : 0)).ToArray();
                pendingAngles = MotionPerRead > 0 ? targetAngles : null;
                snapshot = snapshot with
                {
                    Angles = MotionPerRead > 0 ? snapshot.Angles.ToArray() : targetAngles,
                    Targets = values.Select((value, index) => value == ushort.MaxValue && !EchoIgnoredTargets ? snapshot.Targets![index] : value).ToArray()
                };
                if (MoveOtherChannel) snapshot.Angles[2] += 20;
            }
            else if (write.Address == 1522) snapshot = snapshot with { Speeds = values };
            else snapshot = snapshot with { Limits = values };
            if (write.Address != 1486 && MoveDuringSettings) snapshot.Angles[0] += 20;
            if (write.Address == 1498 && RaiseForceAfterSettings) snapshot.Forces[0] = values[0] - 1;
        }
        public void Dispose() { }
    }
}