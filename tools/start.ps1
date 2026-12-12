param([ValidateRange(1024, 65535)][int]$Port = 8765)
$ErrorActionPreference = 'Stop'
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    throw 'Install .NET 10 SDK: https://dotnet.microsoft.com/download/dotnet/10.0'
}
$project = Join-Path $PSScriptRoot '..\src\HandMonitor\HandMonitor.csproj'
Write-Host "HandMonitor: http://127.0.0.1:$Port/#connections"
& dotnet run --project $project --configuration Release --no-launch-profile -- --urls "http://127.0.0.1:$Port" --Logging:LogLevel:Microsoft.AspNetCore=Warning
exit $LASTEXITCODE