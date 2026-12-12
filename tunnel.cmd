@echo off
setlocal
if /I "%~1"=="--help" goto help
set "SSH_EXE=%SystemRoot%\System32\OpenSSH\ssh.exe"
if not exist "%SSH_EXE%" (
    echo Install the Windows OpenSSH Client optional feature first.
    pause
    exit /b 1
)
echo HandMonitor SSH tunnel: guest@10.192.1.4
echo Left 127.0.0.1:16000 -^> 192.168.123.210:6000
echo Right 127.0.0.1:16001 -^> 192.168.123.211:6000
echo Keep this window open. Ctrl+C closes the tunnel, NOT a hardware emergency stop.
echo First-time setup and key authorization: docs/new-computer.md
"%SSH_EXE%" -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5 -o ConnectionAttempts=1 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:16000:192.168.123.210:6000 -L 127.0.0.1:16001:192.168.123.211:6000 guest@10.192.1.4
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
    echo Tunnel failed. Check Wi-Fi, host key, SSH key authorization and local ports.
    echo Do not stop unknown processes or disable host key checking.
    pause
)
exit /b %RESULT%
:help
echo Usage: double-click tunnel.cmd after one-time SSH key setup.
echo Fixed site: guest@10.192.1.4; left .210:6000; right .211:6000.
echo Local listeners: 127.0.0.1:16000 and 127.0.0.1:16001 only.
echo This starts SSH forwarding only. Start the web service separately with start.cmd.
exit /b 0