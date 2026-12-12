using System.Text.Json;
using System.Text.Json.Nodes;

sealed record LibraryState(string StoreId, long Revision, JsonElement Gestures, JsonElement Tasks, string[] Migrations);
sealed record LibrarySave(long Revision, string Kind, JsonElement Data);
sealed record LibraryMigration(string Id, JsonElement Gestures, JsonElement Tasks);
sealed class LibraryConflictException() : InvalidOperationException("共享库已被另一页面修改，请刷新后再保存；当前草稿未覆盖服务器");

sealed class SharedLibrary
{
    private readonly object gate = new();
    private readonly string path;
    private static readonly JsonSerializerOptions options = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    public SharedLibrary(string directory)
    {
        path = Path.Combine(directory, "library.json");
        if (!File.Exists(path)) Write(new(Guid.NewGuid().ToString("N"), 0,
            JsonSerializer.SerializeToElement(new { schema = "rh56-gestures", version = 1, records = Array.Empty<object>() }),
            JsonSerializer.SerializeToElement(new { version = 2, tasks = Array.Empty<object>() }), []));
    }

    public LibraryState Read()
    {
        lock (gate)
        {
            var state = JsonSerializer.Deserialize<LibraryState>(File.ReadAllText(path), options)
                ?? throw new InvalidOperationException("共享库为空，禁止覆盖；请恢复备份");
            if (string.IsNullOrEmpty(state.StoreId) || state.Revision < 0 || state.Migrations is null)
                throw new InvalidOperationException("共享库格式错误，禁止覆盖；请恢复备份");
            Validate("gestures", state.Gestures); Validate("tasks", state.Tasks);
            return state;
        }
    }

    public LibraryState Save(LibrarySave request)
    {
        Validate(request.Kind, request.Data);
        lock (gate)
        {
            var state = Read();
            if (request.Revision != state.Revision) throw new LibraryConflictException();
            var next = request.Kind == "gestures" ? state with { Gestures = request.Data.Clone() } : state with { Tasks = request.Data.Clone() };
            next = next with { Revision = checked(state.Revision + 1) };
            Write(next); return next;
        }
    }

    public LibraryState Migrate(LibraryMigration request)
    {
        if (!Guid.TryParse(request.Id, out _)) throw new InvalidOperationException("迁移 ID 无效");
        Validate("gestures", request.Gestures); Validate("tasks", request.Tasks);
        lock (gate)
        {
            var state = Read();
            if (state.Migrations.Contains(request.Id)) return state;
            if (state.Migrations.Length >= 1000) throw new InvalidOperationException("迁移记录已满，请备份后处理");
            var gestures = JsonNode.Parse(state.Gestures.GetRawText())!.AsObject();
            var tasks = JsonNode.Parse(state.Tasks.GetRawText())!.AsObject();
            var records = gestures["records"]!.AsArray();
            var taskRecords = tasks["tasks"]!.AsArray();
            var mapping = new Dictionary<string, string>();
            foreach (var record in request.Gestures.GetProperty("records").EnumerateArray())
            {
                var node = JsonNode.Parse(record.GetRawText())!.AsObject();
                var oldId = node["id"]!.GetValue<string>();
                var existing = records.FirstOrDefault(item => item!["id"]!.GetValue<string>() == oldId);
                if (existing is not null && JsonNode.DeepEquals(existing, node)) { mapping[oldId] = oldId; continue; }
                if (existing is not null) RenameConflict(node);
                mapping[oldId] = node["id"]!.GetValue<string>();
                records.Add(node);
            }
            foreach (var record in request.Tasks.GetProperty("tasks").EnumerateArray())
            {
                var node = JsonNode.Parse(record.GetRawText())!.AsObject();
                foreach (var item in node["nodes"]!.AsArray())
                    if (item!["kind"]!.GetValue<string>() == "gesture" && mapping.TryGetValue(item["gestureId"]!.GetValue<string>(), out var mapped))
                        item["gestureId"] = mapped;
                var existing = taskRecords.FirstOrDefault(item => item!["id"]!.GetValue<string>() == node["id"]!.GetValue<string>());
                if (existing is not null && JsonNode.DeepEquals(existing, node)) continue;
                if (existing is not null) RenameConflict(node);
                taskRecords.Add(node);
            }
            var next = state with { Revision = checked(state.Revision + 1), Gestures = JsonSerializer.SerializeToElement(gestures),
                Tasks = JsonSerializer.SerializeToElement(tasks), Migrations = [.. state.Migrations, request.Id] };
            Validate("gestures", next.Gestures); Validate("tasks", next.Tasks);
            Write(next); return next;
        }
    }

    private static void RenameConflict(JsonObject node)
    {
        node["id"] = Guid.NewGuid().ToString("N");
        var name = node["name"]!.GetValue<string>();
        node["name"] = name[..Math.Min(name.Length, 54)] + "（导入副本）";
    }

    private void Write(LibraryState state)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var temporary = path + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(state, options));
        if (File.Exists(path)) File.Replace(temporary, path, path + ".bak");
        else File.Move(temporary, path);
    }

    private static void Validate(string kind, JsonElement data)
    {
        if (kind is not ("gestures" or "tasks") || data.ValueKind != JsonValueKind.Object || data.GetRawText().Length > 2_000_000)
            throw new InvalidOperationException("共享库类型或大小无效");
        var version = data.GetProperty("version").GetInt32();
        if (kind == "gestures" ? version != 1 || data.GetProperty("schema").GetString() != "rh56-gestures" : version is not (1 or 2))
            throw new InvalidOperationException("共享库版本无效");
        var items = data.GetProperty(kind == "gestures" ? "records" : "tasks");
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > (kind == "gestures" ? 100 : 30))
            throw new InvalidOperationException("共享库条目超过上限");
        var ids = new HashSet<string>();
        foreach (var item in items.EnumerateArray())
        {
            var id = item.GetProperty("id").GetString();
            var name = item.GetProperty("name").GetString();
            if (string.IsNullOrWhiteSpace(id) || id.Length > 80 || !ids.Add(id) || string.IsNullOrWhiteSpace(name) || name.Length > 60)
                throw new InvalidOperationException("共享库名称或 ID 无效");
            if (kind == "gestures")
            {
                if (item.GetProperty("side").GetString() is not ("left" or "right") ||
                    item.GetProperty("note").GetString() is not { Length: <= 200 } ||
                    !DateTimeOffset.TryParse(item.GetProperty("createdAt").GetString(), out _)) throw new InvalidOperationException("手势元数据无效");
                var samples = item.GetProperty("samples");
                if (samples.GetArrayLength() != 10) throw new InvalidOperationException("手势须有 10 个原始样本");
                foreach (var sample in samples.EnumerateArray())
                {
                    if (!sample.GetProperty("sequence").TryGetInt64(out _) || !DateTimeOffset.TryParse(sample.GetProperty("sampledAt").GetString(), out _))
                        throw new InvalidOperationException("手势样本时间无效");
                    foreach (var field in new[] { "angles", "forces", "currents", "faultBytes" })
                    {
                        var values = sample.GetProperty(field);
                        if (values.GetArrayLength() != 6 || values.EnumerateArray().Any(value => !value.TryGetDouble(out var number) || !double.IsFinite(number)))
                            throw new InvalidOperationException("手势样本长度或数值无效");
                        if (field == "angles" && values.EnumerateArray().Any(value => !value.TryGetInt32(out var angle) || angle is < 0 or > 1000) ||
                            field == "faultBytes" && values.EnumerateArray().Any(value => value.GetDouble() != 0))
                            throw new InvalidOperationException("手势角度或故障数据无效");
                    }
                }
            }
            else
            {
                if (item.TryGetProperty("mode", out var mode) && mode.GetString() is not ("serial" or "parallel")) throw new InvalidOperationException("任务模式无效");
                var nodes = item.GetProperty("nodes");
                if (nodes.GetArrayLength() > 100) throw new InvalidOperationException("任务节点超过上限");
                var nodeIds = new HashSet<string>();
                foreach (var node in nodes.EnumerateArray())
                {
                    var nodeId = node.GetProperty("id").GetString();
                    if (string.IsNullOrWhiteSpace(nodeId) || nodeId.Length > 80 || !nodeIds.Add(nodeId) ||
                        node.TryGetProperty("side", out var side) && side.GetString() is not ("left" or "right")) throw new InvalidOperationException("任务节点无效");
                    if (node.GetProperty("kind").GetString() == "gesture")
                    {
                        if (node.GetProperty("gestureId").GetString() is not { Length: > 0 and <= 80 }) throw new InvalidOperationException("手势引用无效");
                        foreach (var field in new[] { "speed", "force" })
                            if (node.TryGetProperty(field, out var setting) && (!setting.TryGetInt32(out var value) ||
                                (field == "speed" ? value is < 10 or > 100 : value is < 50 or > 1000)))
                                throw new InvalidOperationException("节点参数范围：速度 10–100，力限标度 50–1000");
                    }
                    else if (node.GetProperty("kind").GetString() != "wait" || !node.GetProperty("seconds").TryGetDouble(out var seconds) ||
                        !double.IsFinite(seconds) || seconds is < 0.1 or > 300) throw new InvalidOperationException("等待节点无效");
                    if (node.TryGetProperty("note", out var note) && note.GetString() is not { Length: <= 300 })
                        throw new InvalidOperationException("节点备注不能超过 300 字");
                }
            }
        }
    }

    public static void SelfTest()
    {
        var directory = Path.Combine(Path.GetTempPath(), "hand-library-" + Guid.NewGuid().ToString("N"));
        try
        {
            var store = new SharedLibrary(directory);
            var initial = store.Read();
            var sample = new { sequence = 1, sampledAt = DateTimeOffset.UtcNow, angles = new[] { 500, 200, 300, 400, 500, 600 }, forces = new int[6], currents = new int[6], faultBytes = new int[6] };
            var gestures = JsonSerializer.SerializeToElement(new { schema = "rh56-gestures", version = 1, records = new[] {
                new { id = "pose", name = "Pose", side = "left", note = "", createdAt = DateTimeOffset.UtcNow, samples = Enumerable.Repeat(sample, 10).ToArray() } } });
            var tasks = JsonSerializer.SerializeToElement(new { version = 1, tasks = new[] { new { id = "task", name = "Task", nodes = new[] { new { id = "node", kind = "gesture", gestureId = "pose" } } } } });
            var migration = new LibraryMigration(Guid.NewGuid().ToString("N"), gestures, tasks);
            var migrated = store.Migrate(migration);
            var configured = JsonNode.Parse(tasks.GetRawText())!;
            configured["tasks"]![0]!["nodes"]![0]!["speed"] = 30;
            configured["tasks"]![0]!["nodes"]![0]!["force"] = 600;
            Validate("tasks", JsonSerializer.SerializeToElement(configured));
            configured["tasks"]![0]!["nodes"]![0]!["force"] = 1001;
            try { Validate("tasks", JsonSerializer.SerializeToElement(configured)); throw new Exception("Invalid node force accepted"); }
            catch (InvalidOperationException) { }
            if (migrated.Revision != 1 || store.Migrate(migration).Revision != 1 || new SharedLibrary(directory).Read().StoreId != initial.StoreId)
                throw new Exception("Library persistence or migration retry failed");
            try { store.Save(new(0, "tasks", tasks)); throw new Exception("Stale write accepted"); } catch (LibraryConflictException) { }
            var changed = JsonNode.Parse(gestures.GetRawText())!; changed["records"]![0]!["name"] = "Different pose";
            var merged = store.Migrate(new(Guid.NewGuid().ToString("N"), JsonSerializer.SerializeToElement(changed), tasks));
            var newId = merged.Gestures.GetProperty("records")[1].GetProperty("id").GetString();
            if (newId == "pose" || merged.Tasks.GetProperty("tasks")[1].GetProperty("nodes")[0].GetProperty("gestureId").GetString() != newId)
                throw new Exception("Migration conflict lost data or gesture reference");
            var deleted = store.Save(new(merged.Revision, "gestures", initial.Gestures));
            if (store.Migrate(migration).Gestures.GetProperty("records").GetArrayLength() != 0) throw new Exception("Migration resurrected deletion");
            if (!File.Exists(Path.Combine(directory, "library.json.bak"))) throw new Exception("Missing library backup");
            File.WriteAllText(Path.Combine(directory, "library.json"), "broken");
            try { store.Save(new(deleted.Revision, "tasks", tasks)); throw new Exception("Corrupt file overwritten"); } catch (JsonException) { }
            if (File.ReadAllText(Path.Combine(directory, "library.json")) != "broken") throw new Exception("Corrupt file lost");
            Console.WriteLine("PASS: shared library persistence, revision conflicts, idempotent migration, conflict copies/reference remapping, deletion, backup and corrupt-file preservation. No network accessed.");
        }
        finally { Directory.Delete(directory, true); }
    }
}