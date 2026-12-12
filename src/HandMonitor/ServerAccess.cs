using System.Net;
using System.Net.Sockets;

static class ServerAccess
{
    public static string ValidateListenUrl(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != "http" ||
            uri.UserInfo.Length != 0 || uri.AbsolutePath != "/" || uri.Query.Length != 0 || uri.Fragment.Length != 0 ||
            (uri.Host != "localhost" && (!IPAddress.TryParse(uri.Host, out var address) || address.AddressFamily != AddressFamily.InterNetwork)))
            throw new InvalidOperationException("Use a single HTTP IPv4 URL, e.g. http://0.0.0.0:8765 or http://127.0.0.1:8765");
        return url;
    }

    public static bool IsAllowed(HttpContext context, string controlToken)
    {
        var request = context.Request;
        var localAddress = context.Connection.LocalIpAddress;
        if (localAddress?.IsIPv4MappedToIPv6 == true) localAddress = localAddress.MapToIPv4();
        var host = request.Host.Host;
        var matchesAddress = localAddress is not null &&
            ((host.Equals("localhost", StringComparison.OrdinalIgnoreCase) && IPAddress.IsLoopback(localAddress)) ||
             (IPAddress.TryParse(host, out var hostAddress) && hostAddress.ToString() == host && hostAddress.Equals(localAddress)));
        if (!matchesAddress || (request.Host.Port ?? 80) != context.Connection.LocalPort) return false;
        return request.Method != "POST" ||
            (request.Headers["X-Control-Token"] == controlToken && request.Headers.Origin == $"http://{request.Host}");
    }

    public static void SelfTest()
    {
        foreach (var url in new[] { "http://0.0.0.0:8765", "http://127.0.0.1:8765", "http://localhost:8765", "http://192.168.1.10:8766" })
            ValidateListenUrl(url);
        foreach (var url in new[] { "http://example.com:8765", "https://0.0.0.0:8765", "http://user@127.0.0.1:8765", "http://127.0.0.1:8765/path", "http://127.0.0.1:8765;http://0.0.0.0:8766" })
        {
            try { ValidateListenUrl(url); throw new Exception("Invalid listen URL accepted"); }
            catch (InvalidOperationException) { }
        }
        var context = new DefaultHttpContext();
        context.Connection.LocalIpAddress = IPAddress.Parse("192.168.1.10");
        context.Connection.LocalPort = 8765;
        context.Request.Host = new("192.168.1.10", 8765);
        context.Request.Method = "GET";
        if (!IsAllowed(context, "test-token")) throw new Exception("LAN GET rejected");
        context.Request.Method = "POST";
        if (IsAllowed(context, "test-token")) throw new Exception("Unauthenticated POST accepted");
        context.Request.Headers["X-Control-Token"] = "test-token";
        context.Request.Headers.Origin = "http://192.168.1.10:8765";
        if (!IsAllowed(context, "test-token")) throw new Exception("Same-origin LAN POST rejected");
        context.Request.Headers.Origin = "http://example.com";
        if (IsAllowed(context, "test-token")) throw new Exception("Cross-origin POST accepted");
        context.Request.Headers.Origin = "http://192.168.1.10:8765";
        context.Request.Headers["X-Control-Token"] = "wrong-token";
        if (IsAllowed(context, "test-token")) throw new Exception("Wrong-token POST accepted");
        context.Request.Method = "GET";
        foreach (var host in new[] { "example.com:8765", "192.168.1.11:8765", "0.0.0.0:8765", "192.168.1.10:8766", "localhost:8765" })
        {
            context.Request.Host = HostString.FromUriComponent(host);
            if (IsAllowed(context, "test-token")) throw new Exception("Forged host accepted");
        }
        context.Connection.LocalIpAddress = IPAddress.Parse("::ffff:192.168.1.10");
        context.Request.Host = new("192.168.1.10", 8765);
        if (!IsAllowed(context, "test-token")) throw new Exception("Mapped local IPv4 rejected");
        context.Connection.LocalIpAddress = IPAddress.Loopback;
        foreach (var host in new[] { "localhost", "127.0.0.1" })
        {
            context.Request.Host = new(host, 8765);
            if (!IsAllowed(context, "test-token")) throw new Exception("Local access rejected");
        }
        Console.WriteLine("PASS: LAN/local URLs and requests accepted; forged host, cross-origin and invalid-token writes rejected. No network accessed.");
    }
}