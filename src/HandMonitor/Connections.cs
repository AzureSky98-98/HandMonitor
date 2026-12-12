using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;

sealed record HandEndpoint(bool Enabled, string Address, int Port = 6000, byte UnitId = 255);
sealed record ConnectionSettings(string SourceAddress, string AdapterId, HandEndpoint Left, HandEndpoint Right)
{
    public static ConnectionSettings Default => new("192.168.123.100", "",
        new(true, "192.168.123.210"), new(true, "192.168.123.211"));
    public HandEndpoint For(string side) => side switch
    {
        "left" => Left, "right" => Right, _ => throw new InvalidOperationException("Unknown hand side")
    };

    public void Validate()
    {
        static void CheckAddress(string address, bool allowLoopback)
        {
            if (!IPAddress.TryParse(address, out var parsed) || parsed.AddressFamily != AddressFamily.InterNetwork ||
                parsed.ToString() != address || (IPAddress.IsLoopback(parsed) && (!allowLoopback || !parsed.Equals(IPAddress.Loopback))) || parsed.GetAddressBytes()[0] is 0 or >= 224 ||
                parsed.GetAddressBytes()[3] == 255)
                throw new InvalidOperationException("需要有效的单播 IPv4 地址");
        }
        var loopback = SourceAddress == "127.0.0.1";
        CheckAddress(SourceAddress, loopback);
        if (AdapterId is null || AdapterId.Length > 200 || Left is null || Right is null)
            throw new InvalidOperationException("连接配置不完整");
        if (loopback && AdapterId.Length != 0)
            throw new InvalidOperationException("本机回环连接不能绑定物理网卡");
        foreach (var endpoint in new[] { Left, Right })
        {
            CheckAddress(endpoint.Address, loopback);
            if (loopback && endpoint.Address != "127.0.0.1")
                throw new InvalidOperationException("本机回环连接的左右手目标必须均为 127.0.0.1");
            if (endpoint.Port is < 1 or > 65535 || endpoint.UnitId == 0 || (!loopback && endpoint.Address == SourceAddress))
                throw new InvalidOperationException("端口须为 1–65535，Unit ID 须为 1–255，设备 IP 不能等于电脑 IP");
        }
        if (Left.Enabled && Right.Enabled && Left.Address == Right.Address && Left.Port == Right.Port && Left.UnitId == Right.UnitId)
            throw new InvalidOperationException("左右手不能指向同一个 Modbus 设备");
    }
}

sealed class ConnectionStore
{
    private readonly string path;
    private ConnectionSettings current;
    private static readonly JsonSerializerOptions options = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    public ConnectionSettings Current => Volatile.Read(ref current);
    public string? LoadError { get; private set; }

    public ConnectionStore(string directory)
    {
        path = Path.Combine(directory, "connections.local.json");
        current = ConnectionSettings.Default;
        if (!File.Exists(path)) return;
        try
        {
            var loaded = JsonSerializer.Deserialize<ConnectionSettings>(File.ReadAllText(path), options)
                ?? throw new InvalidOperationException("Empty configuration");
            loaded.Validate();
            current = loaded;
        }
        catch (Exception exception)
        {
            LoadError = "本机连接配置无法读取，请重新保存：" + exception.Message;
            current = current with { Left = current.Left with { Enabled = false }, Right = current.Right with { Enabled = false } };
        }
    }

    public void Save(ConnectionSettings settings)
    {
        settings.Validate();
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (LoadError is not null && File.Exists(path)) File.Copy(path, path + ".invalid-" + Guid.NewGuid().ToString("N"));
        var temporary = path + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(settings, options));
        File.Move(temporary, path, true);
        Volatile.Write(ref current, settings);
        LoadError = null;
    }

    public static object[] Adapters() => NetworkInterface.GetAllNetworkInterfaces()
        .Where(adapter => adapter.NetworkInterfaceType != NetworkInterfaceType.Loopback)
        .SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses
            .Where(address => address.Address.AddressFamily == AddressFamily.InterNetwork)
            .Select(address => (object)new { id = adapter.Id, name = adapter.Name, description = adapter.Description,
                address = address.Address.ToString(), mask = address.IPv4Mask.ToString(),
                up = adapter.OperationalStatus == OperationalStatus.Up }))
        .Append(new { id = "", name = "本机回环（SSH 隧道）", description = "本机 TCP 转发",
            address = "127.0.0.1", mask = "255.0.0.0", up = true })
        .ToArray();

    public static async Task<object> DiagnoseAsync(ConnectionSettings settings, string side, CancellationToken cancellation)
    {
        settings.Validate();
        var endpoint = settings.For(side);
        if (!endpoint.Enabled) return new { side, ok = false, stage = "disabled", message = "此手未启用" };
        try
        {
            using var device = new HandConnection(settings, side);
            var sample = await Task.Run(device.Snapshot, cancellation);
            return new { side, ok = true, stage = "modbus", message = "TCP / Modbus 寄存器读取成功", endpoint.Address,
                endpoint.Port, endpoint.UnitId, sample.Angles, sample.Forces, faults = sample.Faults, sample.Temperatures,
                hasDeviceFault = sample.Faults.Any(value => value != 0) };
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            return new { side, ok = false, stage = "connection", message = exception.GetBaseException().Message };
        }
    }

    public static void SelfTest()
    {
        var directory = Path.Combine(Path.GetTempPath(), "hand-connections-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new ConnectionStore(directory);
            var settings = ConnectionSettings.Default with { SourceAddress = "192.168.5.100", Right = new(false, "192.168.5.211", 7000, 1) };
            store.Save(settings);
            if (new ConnectionStore(directory).Current != settings) throw new Exception("Configuration roundtrip failed");
            foreach (var invalid in new[] { settings with { SourceAddress = "localhost" }, settings with { Left = new(true, "192.168.123.210", 0) },
                settings with { Right = settings.Left }, settings with { Left = new(true, "224.0.0.1") } })
            {
                try { store.Save(invalid); throw new Exception("Invalid configuration saved"); }
                catch (InvalidOperationException) { }
            }
            if (store.Current != settings) throw new Exception("Invalid save mutated configuration");
            var tunnel = new ConnectionSettings("127.0.0.1", "",
                new(true, "127.0.0.1", 16000), new(true, "127.0.0.1", 16001));
            store.Save(tunnel);
            if (new ConnectionStore(directory).Current != tunnel) throw new Exception("Loopback configuration roundtrip failed");
            foreach (var invalid in new[] { tunnel with { AdapterId = "physical-adapter" },
                tunnel with { SourceAddress = "127.0.0.2" }, tunnel with { SourceAddress = "192.168.123.100" },
                tunnel with { Left = new(true, "192.168.123.210") }, tunnel with { Right = tunnel.Left },
                tunnel with { Left = new(true, "127.0.0.2", 16000) }, tunnel with { Left = new(true, "127.0.0.1", 0) },
                tunnel with { Right = new(true, "127.0.0.1", 16001, 0) } })
            {
                try { store.Save(invalid); throw new Exception("Invalid loopback configuration saved"); }
                catch (InvalidOperationException) { }
            }
            if (store.Current != tunnel) throw new Exception("Invalid loopback save mutated configuration");
            var adapters = JsonSerializer.SerializeToElement(Adapters(), options);
            if (!adapters.EnumerateArray().Any(adapter => adapter.GetProperty("address").GetString() == "127.0.0.1" &&
                adapter.GetProperty("id").GetString() == "" && adapter.GetProperty("up").GetBoolean()))
                throw new Exception("Loopback adapter missing");
            File.WriteAllText(Path.Combine(directory, "connections.local.json"), "broken");
            var broken = new ConnectionStore(directory);
            if (broken.LoadError is null || broken.Current.Left.Enabled || broken.Current.Right.Enabled) throw new Exception("Broken config did not disable connections");
            broken.Save(settings);
            if (Directory.GetFiles(directory, "*.invalid-*").Length != 1) throw new Exception("Broken config not backed up");
            Console.WriteLine("PASS: direct/loopback connection validation, adapter entry, persistence, disabled hand, corrupt configuration backup. No network accessed.");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}