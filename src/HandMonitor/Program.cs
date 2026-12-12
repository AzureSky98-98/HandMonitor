using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using NModbus;

if (args.Contains("--self-test"))
{
    ControlRules.SelfTest();
    ConnectionStore.SelfTest();
    ServerAccess.SelfTest();
    SharedLibrary.SelfTest();
    RunArchive.SelfTest();
    await ManualControl.SelfTestAsync();
    return;
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls(ServerAccess.ValidateListenUrl(builder.Configuration["urls"] ?? "http://0.0.0.0:8765"));
builder.Services.AddSingleton(new ConnectionStore(Path.Combine(builder.Environment.ContentRootPath, "config")));
builder.Services.AddSingleton(_ => new SharedLibrary(Path.Combine(builder.Environment.ContentRootPath, "data")));
builder.Services.AddSingleton(_ => new RunArchive(Path.Combine(builder.Environment.ContentRootPath, "data", "runs")));
builder.Services.AddSingleton<HandSampler>();
builder.Services.AddHostedService(provider => provider.GetRequiredService<HandSampler>());
builder.Services.AddSingleton(provider => new ManualControl(Path.Combine(builder.Environment.ContentRootPath, "logs"),
    factory: side => new HandConnection(provider.GetRequiredService<ConnectionStore>().Current, side),
    observer: provider.GetRequiredService<HandSampler>().PublishControlSnapshot, observationDelay: TimeSpan.FromMilliseconds(250), archive: provider.GetRequiredService<RunArchive>()));
var controlToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
var app = builder.Build();
app.Use(async (context, next) =>
{
    if (!ServerAccess.IsAllowed(context, controlToken))
    {
        context.Response.StatusCode = 403;
        return;
    }
    context.Response.Headers.CacheControl = "no-store";
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next();
});
app.UseDefaultFiles();
app.UseStaticFiles();
app.MapGet("/api/runs", (RunArchive archive) => Results.Ok(archive.List()));
app.MapPost("/api/runs/start", (RunStart request, RunArchive archive, ConnectionStore connections) =>
{
    try { return Results.Ok(archive.Start(request, new { connections = connections.Current, software = typeof(RunArchive).Assembly.GetName().Version?.ToString() })); }
    catch (Exception exception) { return Results.Json(new { error = "运行归档创建失败，未执行动作：" + exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapPost("/api/runs/{id}/finish", (string id, RunFinish request, RunArchive archive) =>
{
    try { return Results.Ok(archive.Finish(id, request)); }
    catch (Exception exception) { return Results.Json(new { error = "结束记录保存失败：" + exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapPost("/api/runs/{id}/events", (string id, System.Text.Json.JsonElement request, RunArchive archive, HandSampler sampler) =>
{
    try
    {
        if (request.GetRawText().Length > 16000) return Results.BadRequest(new { error = "事件过大" });
        archive.Append(id, new { source = "browser", at = DateTimeOffset.UtcNow, data = request, serverFeedback = sampler.Snapshot() });
        return Results.Ok(new { ok = true });
    }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapGet("/api/runs/{id}/download", (string id, RunArchive archive) =>
{
    try { return Results.File(System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(archive.Read(id), new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web) { WriteIndented = true }), "application/json", $"run-{Guid.Parse(id):N}.json"); }
    catch { return Results.NotFound(new { error = "档案不存在或无法读取" }); }
});
app.MapGet("/api/runs/{id}/report", (string id, RunArchive archive) =>
{
    try { return Results.File(System.Text.Encoding.UTF8.GetBytes(archive.Report(id)), "text/markdown; charset=utf-8", $"run-{Guid.Parse(id):N}.md"); }
    catch { return Results.NotFound(new { error = "档案不存在或无法读取" }); }
});
app.MapGet("/api/library", (SharedLibrary library) =>
{
    try { return Results.Ok(library.Read()); }
    catch { return Results.Json(new { error = "共享库读取失败，已禁止覆盖；请检查服务器 data/library.json 及备份" }, statusCode: 503); }
});
app.MapPost("/api/library/save", (LibrarySave request, SharedLibrary library) =>
{
    try { return Results.Ok(library.Save(request)); }
    catch (LibraryConflictException exception) { return Results.Json(new { error = exception.Message }, statusCode: 409); }
    catch (Exception exception) { return Results.Json(new { error = "共享库保存失败：" + exception.GetBaseException().Message }, statusCode: 400); }
});
app.MapPost("/api/library/migrate", (LibraryMigration request, SharedLibrary library) =>
{
    try { return Results.Ok(library.Migrate(request)); }
    catch (Exception exception) { return Results.Json(new { error = "旧数据迁移失败，浏览器原数据未删除：" + exception.GetBaseException().Message }, statusCode: 400); }
});
app.MapGet("/api/connections", (ConnectionStore connections) => new
{
    settings = connections.Current, adapters = ConnectionStore.Adapters(), error = connections.LoadError
});
app.MapPost("/api/connections/save", async (ConnectionSettings settings, ConnectionStore connections, HandSampler sampler, ManualControl control) =>
{
    try
    {
        return Results.Ok(await control.WithConnectionLockAsync(() =>
        {
            connections.Save(settings);
            sampler.Reset(settings);
            controlToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
            return Task.FromResult(new { ok = true, settings, message = "连接配置已应用；旧预览已作废，请重新开启调试模式" });
        }, invalidatePlans: true));
    }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapPost("/api/connections/test", async (ConnectionSettings settings, ManualControl control, CancellationToken cancellation) =>
{
    try
    {
        settings.Validate();
        var results = await control.WithConnectionLockAsync(() => Task.WhenAll(
            ConnectionStore.DiagnoseAsync(settings, "left", cancellation), ConnectionStore.DiagnoseAsync(settings, "right", cancellation)));
        return Results.Ok(new { results, readOnly = true });
    }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapGet("/api/state", (HandSampler sampler, ManualControl control) => new
{
    readOnly = false,
    feedbackReadOnly = true,
    controlToken,
    control = control.Status,
    intervalMs = 250,
    serverTime = DateTimeOffset.UtcNow,
    hands = sampler.Snapshot()
});
app.MapPost("/api/control/preview", async (ControlRequest request, ManualControl control) =>
{
    try { return Results.Ok(await control.PreviewAsync(request)); }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapPost("/api/control/execute", async (ExecuteRequest request, ManualControl control) =>
{
    try { return Results.Ok(await control.ExecuteAsync(request)); }
    catch (Exception exception)
    {
        return Results.Json(new { error = exception.GetBaseException().Message,
            mayHaveWritten = exception is ControlExecutionException { MayHaveWritten: true }, control = control.Status }, statusCode: 409);
    }
});
app.MapPost("/api/control/review", async (ReviewRequest request, ManualControl control) =>
{
    try { return Results.Ok(await control.ReviewAsync(request)); }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.MapPost("/api/control/recover", async (RecoveryRequest request, ManualControl control) =>
{
    try { return Results.Ok(await control.RecoverAsync(request)); }
    catch (Exception exception) { return Results.Json(new { error = exception.GetBaseException().Message }, statusCode: 409); }
});
app.Run();

sealed record HandSample(string Id, string Address, bool Connected, long Sequence,
    DateTimeOffset? SampledAt, int[]? Angles, int[]? Forces, int[]? Currents,
    int[]? FaultBytes, string? Error);

sealed class HandSampler : BackgroundService
{
    private readonly ConnectionStore connections;
    private readonly object gate = new();
    private readonly Dictionary<string, HandSample> samples = new();

    public HandSampler(ConnectionStore connections)
    {
        this.connections = connections;
        Reset(connections.Current);
    }

    public void Reset(ConnectionSettings settings)
    {
        lock (gate)
            foreach (var side in new[] { "left", "right" })
                samples[side] = new(side, settings.For(side).Address, false, samples.GetValueOrDefault(side)?.Sequence ?? 0,
                    null, null, null, null, null, settings.For(side).Enabled ? "正在连接" : "未启用");
    }

    public HandSample[] Snapshot()
    {
        lock (gate) return samples.Values.ToArray();
    }

    public void PublishControlSnapshot(string id, ControlSnapshot snapshot)
    {
        lock (gate)
        {
            var previous = samples[id];
            samples[id] = new(id, previous.Address, true, previous.Sequence + 1, DateTimeOffset.UtcNow,
                snapshot.Angles, snapshot.Forces, snapshot.Currents ?? previous.Currents,
                snapshot.Faults, null);
        }
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(PollAsync("left", stoppingToken), PollAsync("right", stoppingToken));

    private async Task PollAsync(string id, CancellationToken cancellation)
    {
        HandConnection? reader = null;
        ConnectionSettings? readerSettings = null;
        DateTimeOffset? lastSuccess = null;
        try
        {
            while (!cancellation.IsCancellationRequested)
            {
                var connected = false;
                await HandLocks.For(id).WaitAsync(cancellation);
                try
                {
                    var settings = connections.Current;
                    if (!ReferenceEquals(settings, readerSettings))
                    {
                        reader?.Dispose(); reader = null; readerSettings = settings; lastSuccess = null;
                    }
                    HandSample sample;
                    try
                    {
                        if (!settings.For(id).Enabled) throw new InvalidOperationException("未启用");
                        reader ??= new HandConnection(settings, id);
                        var feedback = await Task.Run(reader.Read, cancellation);
                        lastSuccess = DateTimeOffset.UtcNow;
                        connected = true;
                        sample = new(id, settings.For(id).Address, true, 0, lastSuccess,
                            feedback.Angles, feedback.Forces, feedback.Currents, feedback.FaultBytes, null);
                    }
                    catch (Exception exception) when (exception is not OperationCanceledException)
                    {
                        reader?.Dispose(); reader = null;
                        sample = new(id, settings.For(id).Address, false, 0, lastSuccess,
                            null, null, null, null, exception.GetBaseException().Message);
                    }
                    lock (gate) samples[id] = sample with { Sequence = samples[id].Sequence + (connected ? 1 : 0) };
                }
                finally { HandLocks.For(id).Release(); }
                await Task.Delay(connected ? 250 : 1500, cancellation);
            }
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested) { }
        finally { reader?.Dispose(); }
    }
}

sealed record Feedback(int[] Angles, int[] Forces, int[] Currents, int[] FaultBytes);

sealed class HandConnection(ConnectionSettings settings, string side) : IControlDevice
{
    private readonly HandEndpoint endpoint = settings.For(side);
    private TcpClient? client;
    private IModbusMaster? master;

    public Feedback Read()
    {
        if (master is null) Connect();
        var angles = ReadFeedback(1546, 6).Select(value => (int)value).ToArray();
        if (angles.Any(value => value > 1000)) throw new IOException("ANGLE_ACT outside 0..1000");
        var forces = ReadFeedback(1582, 6).Select(value => (int)unchecked((short)value)).ToArray();
        var currents = ReadFeedback(1594, 6).Select(value => (int)value).ToArray();
        var faults = ReadFeedback(1606, 3).SelectMany(value => new[] { value >> 8, value & 255 }).ToArray();
        return new(angles, forces, currents, faults);
    }

    public ControlSnapshot Snapshot()
    {
        var feedback = Read();
        var speeds = ReadConfiguration(1522);
        var limits = ReadConfiguration(1498);
        var targets = ReadConfiguration(1486);
        var temperatures = master!.ReadHoldingRegisters(endpoint.UnitId, 1618, 3)
            .SelectMany(value => new[] { value >> 8, value & 255 }).ToArray();
        return new(feedback.Angles, feedback.Forces, speeds, limits,
            feedback.FaultBytes, temperatures, targets, feedback.Currents);
    }

    private int[] ReadConfiguration(ushort address)
    {
        if (address is not (1486 or 1498 or 1522)) throw new InvalidOperationException("Unknown configuration group");
        return master!.ReadHoldingRegisters(endpoint.UnitId, address, 6).Select(value => (int)value).ToArray();
    }

    public void Write(RegisterWrite write)
    {
        _ = ControlRules.Encode(write);
        if (master is null) throw new InvalidOperationException("A fresh snapshot is required before writing");
        master.WriteMultipleRegisters(endpoint.UnitId, write.Address, write.Values);
    }

    private ushort[] ReadFeedback(ushort start, ushort count)
    {
        if ((start, count) is not ((1546, 6) or (1582, 6) or (1594, 6) or (1606, 3)))
            throw new InvalidOperationException("Register is outside read-only feedback allowlist");
        var values = master!.ReadHoldingRegisters(endpoint.UnitId, start, count);
        if (values.Length != count) throw new IOException("Incomplete feedback block");
        return values;
    }

    private void Connect()
    {
        settings.Validate();
        if (!endpoint.Enabled) throw new InvalidOperationException("此手未启用，请在连接配置中启用");
        NetworkInterface? adapter = null;
        if (settings.SourceAddress != "127.0.0.1")
        {
            adapter = NetworkInterface.GetAllNetworkInterfaces().FirstOrDefault(network =>
                network.OperationalStatus == OperationalStatus.Up &&
                (string.IsNullOrEmpty(settings.AdapterId) || network.Id == settings.AdapterId) &&
                network.GetIPProperties().UnicastAddresses.Any(ip => ip.Address.ToString() == settings.SourceAddress));
            if (adapter is null) throw new IOException($"电脑没有已连接的网卡持有 {settings.SourceAddress}，请检查网线、静态 IPv4 和连接配置");
        }
        client = new TcpClient(AddressFamily.InterNetwork)
        {
            ReceiveTimeout = 700,
            SendTimeout = 700,
            NoDelay = true
        };
        client.Client.Bind(new IPEndPoint(IPAddress.Parse(settings.SourceAddress), 0));
        if (OperatingSystem.IsWindows() && adapter is not null)
        {
            var interfaceIndex = adapter.GetIPProperties().GetIPv4Properties().Index;
            client.Client.SetSocketOption(SocketOptionLevel.IP, (SocketOptionName)31,
                IPAddress.HostToNetworkOrder(interfaceIndex));
        }
        client.ConnectAsync(IPAddress.Parse(endpoint.Address), endpoint.Port)
            .WaitAsync(TimeSpan.FromMilliseconds(1000)).GetAwaiter().GetResult();
        master = new ModbusFactory().CreateMaster(client);
        master.Transport.Retries = 0;
        master.Transport.ReadTimeout = 700;
        master.Transport.WriteTimeout = 700;
    }

    public void Dispose()
    {
        master?.Dispose();
        master = null;
        client?.Dispose();
        client = null;
    }
}