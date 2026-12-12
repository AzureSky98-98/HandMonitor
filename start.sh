#!/usr/bin/env bash
set -euo pipefail

usage() {
    printf 'Usage: bash start.sh [port]\n       bash start.sh --self-test\n'
}

if [[ ${1:-} == --help || ${1:-} == -h ]]; then
    usage
    exit 0
fi
if (( $# > 1 )); then
    usage >&2
    exit 2
fi

mode=serve
port=${1:-8765}
if [[ $port == --self-test ]]; then
    mode=test
elif [[ ! $port =~ ^[0-9]{4,5}$ ]] || (( 10#$port < 1024 || 10#$port > 65535 )); then
    printf 'Port must be an integer from 1024 to 65535.\n' >&2
    exit 2
fi

if ! command -v dotnet >/dev/null 2>&1; then
    printf 'Install .NET 10 SDK: https://learn.microsoft.com/dotnet/core/install/linux-ubuntu-install\n' >&2
    exit 1
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "$root/src/HandMonitor"
if [[ $mode == test ]]; then
    exec dotnet run --project ./HandMonitor.csproj --configuration Debug --no-launch-profile -- --self-test
fi

printf 'HandMonitor: http://127.0.0.1:%s/#connections\n' "$port"
if command -v ip >/dev/null 2>&1; then
    ip -o -4 address show up scope global | awk -v port="$port" '{ split($4, address, "/"); printf "LAN: http://%s:%s/#connections\n", address[1], port }' || true
fi
printf 'LAN clients can control the devices. Use a trusted network. No network or firewall settings are changed.\n'
exec dotnet run --project ./HandMonitor.csproj --configuration Release --no-launch-profile -- --urls "http://0.0.0.0:$port" --Logging:LogLevel:Microsoft.AspNetCore=Warning