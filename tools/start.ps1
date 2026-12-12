param([ValidateRange(1024, 65535)][int]$Port = 8765)
$ErrorActionPreference = 'Stop'
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    throw 'Install .NET 10 SDK: https://dotnet.microsoft.com/download/dotnet/10.0'
}
$project = Join-Path $PSScriptRoot '..\src\HandMonitor\HandMonitor.csproj'
Write-Host "HandMonitor: http://127.0.0.1:$Port/#connections"
[System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
    Where-Object { $_.OperationalStatus -eq 'Up' } |
    ForEach-Object { $_.GetIPProperties().UnicastAddresses } |
    Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and -not [System.Net.IPAddress]::IsLoopback($_.Address) } |
    ForEach-Object { $_.Address.ToString() } | Sort-Object -Unique |
    ForEach-Object { Write-Host "LAN: http://${_}:$Port/#connections" }
Write-Host 'LAN clients can control the devices. Use a trusted network; allow the port on Private networks if Windows Firewall asks.'
& dotnet run --project $project --configuration Release --no-launch-profile -- --urls "http://0.0.0.0:$Port" --Logging:LogLevel:Microsoft.AspNetCore=Warning
exit $LASTEXITCODE