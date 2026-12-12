using System.Text;
using System.Text.Json;

sealed record RunStart(string Id, string Name, string Mode, JsonElement Nodes, long? LibraryRevision = null);
sealed record RunFinish(string Status, string Message);

sealed class RunArchive(string directory)
{
    private readonly object gate = new();
    private static readonly JsonSerializerOptions options = new(JsonSerializerDefaults.Web) { WriteIndented = true,
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.Create(System.Text.Unicode.UnicodeRanges.All) };
    private static readonly JsonSerializerOptions compact = new(JsonSerializerDefaults.Web);
    private string Folder(string id) => Guid.TryParse(id, out var parsed) ? Path.Combine(directory, parsed.ToString("N")) : throw new InvalidOperationException("运行 ID 无效");

    public object Start(RunStart request, object context)
    {
        if (string.IsNullOrWhiteSpace(request.Name) || request.Name.Length > 120 || request.Mode is not ("serial" or "parallel") ||
            request.Nodes.ValueKind != JsonValueKind.Array || request.Nodes.GetArrayLength() is < 1 or > 100 || request.Nodes.GetRawText().Length > 2_000_000)
            throw new InvalidOperationException("运行快照格式无效");
        var ids = new HashSet<string>();
        foreach (var node in request.Nodes.EnumerateArray())
        {
            var id = node.GetProperty("id").GetString();
            if (string.IsNullOrWhiteSpace(id) || id.Length > 80 || !ids.Add(id) || node.GetProperty("side").GetString() is not ("left" or "right"))
                throw new InvalidOperationException("运行节点 ID 或手部无效");
            if (node.GetProperty("kind").GetString() == "gesture")
            {
                if (node.GetProperty("speed").GetInt32() is < 10 or > 100 || node.GetProperty("force").GetInt32() is < 50 or > 1000)
                    throw new InvalidOperationException("运行参数超出范围");
                var angles = node.GetProperty("gesture").GetProperty("angles");
                if (angles.GetArrayLength() != 6 || angles.EnumerateArray().Any(value => !value.TryGetInt32(out var angle) || angle is < 0 or > 1000))
                    throw new InvalidOperationException("运行姿态无效");
            }
            else if (node.GetProperty("kind").GetString() != "wait" || !node.GetProperty("seconds").TryGetDouble(out var seconds) ||
                !double.IsFinite(seconds) || seconds is < 0.1 or > 300) throw new InvalidOperationException("等待节点无效");
        }
        lock (gate)
        {
            var folder = Folder(request.Id);
            if (File.Exists(Path.Combine(folder, "run.json"))) throw new InvalidOperationException("运行 ID 已存在，禁止重复启动");
            Directory.CreateDirectory(folder);
            var record = new { schema = "rh56-run", version = 1, startedAt = DateTimeOffset.UtcNow, request.Id, request.Name, request.Mode,
                request.LibraryRevision, request.Nodes, context };
            File.WriteAllText(Path.Combine(folder, "run.json"), JsonSerializer.Serialize(record, options));
            File.WriteAllText(Path.Combine(folder, "events.jsonl"), "");
            File.WriteAllText(Path.Combine(folder, "report.md"), Report(request.Id));
            return new { id = request.Id };
        }
    }

    public void Verify(ControlRequest request)
    {
        if (request.RunId is null) return;
        lock (gate)
        {
            var run = ReadStart(request.RunId);
            if (File.Exists(Path.Combine(Folder(request.RunId), "finish.json"))) throw new InvalidOperationException("运行已经结束");
            var node = run.GetProperty("nodes").EnumerateArray().FirstOrDefault(item => item.GetProperty("id").GetString() == request.NodeId);
            if (node.ValueKind == JsonValueKind.Undefined || request.Kind != "pose" || node.GetProperty("kind").GetString() != "gesture" ||
                node.GetProperty("side").GetString() != request.Side || node.GetProperty("speed").GetInt32() != request.Speed ||
                node.GetProperty("force").GetInt32() != request.Force || request.Angles is null ||
                !node.GetProperty("gesture").GetProperty("angles").EnumerateArray().Select(value => value.GetInt32()).SequenceEqual(request.Angles))
                throw new InvalidOperationException("命令与归档的节点快照不一致");
        }
    }

    public void EnsureOpen(string? id)
    {
        if (id is null) return;
        lock (gate)
        {
            ReadStart(id);
            if (File.Exists(Path.Combine(Folder(id), "finish.json"))) throw new InvalidOperationException("运行已经结束，禁止执行旧预览");
        }
    }

    private JsonElement ReadStart(string id) => JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(Path.Combine(Folder(id), "run.json")));

    public void Append(string? id, object record)
    {
        if (id is null) return;
        lock (gate)
        {
            var folder = Folder(id);
            if (!File.Exists(Path.Combine(folder, "run.json"))) throw new InvalidOperationException("运行档案不存在");
            File.AppendAllText(Path.Combine(folder, "events.jsonl"), JsonSerializer.Serialize(record, compact) + Environment.NewLine);
        }
    }

    public object Finish(string id, RunFinish finish)
    {
        if (finish.Status is not ("completed" or "warning" or "stopped" or "failed") || finish.Message is null || finish.Message.Length > 4000)
            throw new InvalidOperationException("结束状态无效");
        lock (gate)
        {
            ReadStart(id);
            var path = Path.Combine(Folder(id), "finish.json");
            if (!File.Exists(path))
            {
                var result = new { at = DateTimeOffset.UtcNow, finish.Status, finish.Message, source = "browser" };
                File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(result, options));
                File.Move(path + ".tmp", path);
            }
            File.WriteAllText(Path.Combine(Folder(id), "report.md"), Report(id));
            return new { ok = true };
        }
    }

    public object[] List()
    {
        lock (gate)
        {
            if (!Directory.Exists(directory)) return [];
            return Directory.EnumerateDirectories(directory).OrderByDescending(path => Directory.GetCreationTimeUtc(path)).Take(100).Select(path =>
            {
                var id = Path.GetFileName(path);
                try
                {
                    var run = ReadStart(id);
                    var finishPath = Path.Combine(path, "finish.json");
                    var status = File.Exists(finishPath) ? JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(finishPath)).GetProperty("status").GetString() : "unconfirmed";
                    return (object)new { id, name = run.GetProperty("name").GetString(), startedAt = run.GetProperty("startedAt"), status };
                }
                catch { return new { id, name = "档案读取异常", status = "unreadable" }; }
            }).ToArray();
        }
    }

    public object Read(string id)
    {
        lock (gate)
        {
            var start = ReadStart(id);
            var folder = Folder(id);
            var events = new List<JsonElement>();
            var incomplete = false;
            foreach (var line in File.ReadLines(Path.Combine(folder, "events.jsonl")))
                try { events.Add(JsonSerializer.Deserialize<JsonElement>(line)); } catch (JsonException) { incomplete = true; }
            JsonElement? finish = File.Exists(Path.Combine(folder, "finish.json")) ? JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(Path.Combine(folder, "finish.json"))) : null;
            return new { start, finish, events, incomplete };
        }
    }

    public string Report(string id)
    {
        lock (gate)
        {
            var run = ReadStart(id);
            var path = Path.Combine(Folder(id), "finish.json");
            var result = File.Exists(path) ? JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(path)) : default;
            var text = new StringBuilder("# RH56 任务运行档案\n\n");
            text.AppendLine($"运行 ID：{id}\n\n开始时间（UTC）：{run.GetProperty("startedAt").GetString()}\n");
            static string Cell(string? value) => System.Net.WebUtility.HtmlEncode(value ?? "").Replace("|", "\\|").Replace("\r", " ").Replace("\n", " ");
            text.AppendLine($"任务：{Cell(run.GetProperty("name").GetString())}\n");
            text.AppendLine(result.ValueKind == JsonValueKind.Undefined ? "状态：未确认结束（可能仍在运行、浏览器断开或服务中断）\n" : $"浏览器报告状态：{result.GetProperty("status").GetString()}\n");
            text.AppendLine("## 节点参数\n\n| 节点 | 手部 | 动作 | 速度 | 力限标度 | 六通道目标 / 等待 | 备注 |\n| --- | --- | --- | --- | --- | --- | --- |");
            foreach (var node in run.GetProperty("nodes").EnumerateArray())
            {
                var pose = node.GetProperty("kind").GetString() == "gesture";
                var label = pose && node.GetProperty("gesture").TryGetProperty("name", out var name) ? name.GetString() : pose ? "手势" : "等待";
                var target = pose ? string.Join(", ", node.GetProperty("gesture").GetProperty("angles").EnumerateArray().Select(value => value.GetInt32())) : $"{node.GetProperty("seconds")} 秒";
                text.AppendLine($"| {Cell(node.GetProperty("id").GetString())} | {Cell(node.GetProperty("side").GetString())} | {Cell(label)} | {(pose ? node.GetProperty("speed").ToString() : "-")} | {(pose ? node.GetProperty("force").ToString() : "-")} | {target} | {Cell(node.TryGetProperty("note", out var note) ? note.GetString() : "")} |");
            }
            text.AppendLine();
            text.AppendLine("此状态不是抓取成功或机械安全证明。以下为冻结的运行快照；角度、受力与电流为设备原始标度，不是机械臂位姿或已标定力。详细服务端样本与控制事件见同目录 events.jsonl 或 JSON 下载。\n");
            text.AppendLine("## 运行快照\n\n~~~~json\n" + JsonSerializer.Serialize(run, options) + "\n~~~~\n");
            if (result.ValueKind != JsonValueKind.Undefined) text.AppendLine("## 结束记录\n\n~~~~json\n" + JsonSerializer.Serialize(result, options) + "\n~~~~");
            return text.ToString();
        }
    }

    public static void SelfTest()
    {
        var directory = Path.Combine(Path.GetTempPath(), "rh56-runs-" + Guid.NewGuid().ToString("N"));
        try
        {
            var archive = new RunArchive(directory);
            var id = Guid.NewGuid().ToString("N");
            var nodes = JsonSerializer.SerializeToElement(new[] { new { id = "node", kind = "gesture", side = "left", speed = 30, force = 600,
                gesture = new { angles = new[] { 500, 200, 300, 400, 500, 600 } } } });
            archive.Start(new(id, "Test", "serial", nodes), new { });
            archive.Verify(new("left", "pose", Speed: 30, Force: 600, Angles: [500, 200, 300, 400, 500, 600], RunId: id, NodeId: "node"));
            try { archive.Verify(new("left", "pose", RunId: id, NodeId: "node")); throw new Exception("Snapshot mismatch accepted"); } catch (InvalidOperationException) { }
            try { archive.Start(new(id, "Test", "serial", nodes), new { }); throw new Exception("Duplicate run accepted"); } catch (InvalidOperationException) { }
            archive.Append(id, new { kind = "sample", angles = new[] { 500, 200, 300, 400, 500, 600 } });
            if (!new RunArchive(directory).Report(id).Contains("未确认结束")) throw new Exception("Unfinished run lost");
            archive.Finish(id, new("failed", "test failure"));
            if (!archive.Report(id).Contains("test failure") || archive.List().Length != 1) throw new Exception("Run report lost");
            try { archive.Read("../outside"); throw new Exception("Invalid archive path accepted"); } catch (InvalidOperationException) { }
            File.AppendAllText(Path.Combine(directory, id, "events.jsonl"), "broken");
            if (!JsonSerializer.SerializeToElement(archive.Read(id), compact).GetProperty("incomplete").GetBoolean()) throw new Exception("Damaged event not reported");
            Console.WriteLine("PASS: run archive persistence, frozen commands, duplicate rejection, reports, incomplete events and path protection. No network accessed.");
        }
        finally { if (Directory.Exists(directory)) Directory.Delete(directory, true); }
    }
}