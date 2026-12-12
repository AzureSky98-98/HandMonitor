# 新电脑接入指南

适用对象：拿到本项目后，希望用自己的电脑连接两只灵巧手的操作者。优先介绍 Windows；Ubuntu 差异见末尾。本文的地址是 2026-12-12 已验证现场参数，不是设备通用出厂值。

## 先选接法

| | 路线 A：手部交换机接笔记本 | 路线 B：手部交换机接机器人 ETH |
| --- | --- | --- |
| 后端运行在哪里 | 笔记本 | 笔记本，机器人无需部署 .NET |
| 电脑到手的路径 | 有线网卡直接连接 | 机器人 Wi-Fi + SSH 转发 |
| 是否需要 SSH / 密码 | 不需要 | 首次配置公钥需要认证，日常用密钥免密 |
| 电脑上的源地址 | 专用有线网卡 `192.168.123.100` | 本机回环 `127.0.0.1` |
| 每次使用 | 双击 `start.cmd` | 先双击 `tunnel.cmd`，再双击 `start.cmd` |

`start.cmd` 只启动服务，不会改网卡、授权 SSH 密钥或启动隧道。`tunnel.cmd` 只建立转发，不会启动服务、修改机器人地址或发送设备动作。首次部署仍需要配置设备网络和访问权限，不能靠网页自动绕过。

## 两条路线都要做的准备

1. 从维护者取得包含最新回环适配的完整源码。不要假定远端仓库或旧迁移包已经包含本机尚未提交的改动。把项目放在自己可写的目录，不要只复制启动脚本。
2. 安装 [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0)。在 PowerShell 运行 `dotnet --list-sdks`，须能看到 `10.0.x`，只有运行时不够。第一次运行需从 NuGet 还原依赖，需网络；正常使用不需要 Node.js。
3. 需要迁移已有数据时，在原服务停止后备份并带走整个 `src/HandMonitor/data/` 与 `src/HandMonitor/logs/`。日志包含异常状态依据，不得通过丢弃日志绕过锁定。浏览器实验记录另行导出 CSV。
4. 不沿用另一台电脑的物理网卡 ID。连接配置是本机的 `src/HandMonitor/config/connections.local.json`，通常不在 Git 或发布包里；在新电脑连接页重新选择并保存。不要无备份删除旧配置。
5. 按设备要求供电和接线，保持机器人静止、工作区安全。先验证只读反馈，不通过试动作判断接线或左右手。

可先在项目根目录做离线自检，不需要接设备，也不会启动网页：

```powershell
dotnet run --project .\src\HandMonitor\HandMonitor.csproj --configuration Debug --no-launch-profile -- --self-test
```

## 路线 A：直接接笔记本

### A1. 接线

```text
左手 .210 ─┐
           ├─ 普通以太网交换机 ─ 网线 / USB 有线网卡 ─ 笔记本
右手 .211 ─┘
```

单只手可按设备要求直连电脑或使用交换机。不要接机器人 ECAT 口，不需要机器人 Wi-Fi 或 SSH。笔记本仍可用另一张 Wi-Fi 网卡上网。

### A2. 设置专用有线网卡，只需配置一次

Windows 按 `Win+R`，输入 `ncpa.cpl`。找到真正连接手部交换机的有线网卡，打开属性 → Internet 协议版本 4（TCP/IPv4）→ 属性：

| 字段 | 本现场配置 |
| --- | --- |
| 电脑 IP | `192.168.123.100` |
| 子网掩码 | `255.255.255.0` |
| 默认网关、DNS | 专用连接留空，不改上网 Wi-Fi |
| 左手 | `192.168.123.210:6000` |
| 右手 | `192.168.123.211:6000` |
| Unit ID | 两只均为 `255` |

先确认 `.100` 未被其他设备使用；多台电脑同时接入同一交换机时不能都用 `.100`。不要给两块同时在线的本机网卡配置重叠的手部子网，也不要将电脑地址设为手的地址。

### A3. 启动和保存

1. 双击根目录 `start.cmd`，保持窗口运行。
2. 打开 `http://127.0.0.1:8765/#connections`。
3. 源网卡选择持有 `192.168.123.100` 的有线网卡，不选 Wi-Fi 或本机回环。
4. 左手启用，地址 `.210`、端口 `6000`、Unit ID `255`；右手启用，地址 `.211`、端口 `6000`、Unit ID `255`。只有一只手时关闭另一只的启用。
5. 点“只读检测”，确认两只手分别读取成功，再点“保存并应用”。到实时监测页确认持续在线。

以后接线和网卡不变时，只需双击 `start.cmd`。更换 USB 网卡或切换接法后，应重新选择配置，不依赖旧网卡 ID。

## 路线 B：通过机器人 Wi-Fi

### B1. 接线和职责

```text
左手 .210 ─┐
           ├─ 手部交换机 ─ 机器人 ETH / 普通 LAN
右手 .211 ─┘                    │
                         机器人 guest@10.192.1.4
                                │ Wi-Fi
                    笔记本 SSH 隧道 + HandMonitor
```

本现场 Wi-Fi 名为 `Tron 2 535_5G`。连接 Wi-Fi 后保留 DHCP 分配的电脑地址，不把 Wi-Fi 改成 `.123.100`。机器人已验证的手部出口是 `enp2s0`，这不代表所有机器人都使用该接口名。ETH 与 ECAT 不能混用。

### B2. 由机器人维护者确认手部网络

本现场曾由用户临时添加 `192.168.123.200/24` 到 `enp2s0`，保留管理地址 `10.192.1.4`、`10.192.1.229` 和原默认路由。在机器人终端只读检查：

```bash
ip -br -4 address show dev enp2s0
ip -4 route get 192.168.123.210
ip -4 route get 192.168.123.211
```

期望目标路由为 `dev enp2s0 src 192.168.123.200`，而不是 `via 10.192.1.1`。维护者还应确认双手 TCP 6000 与 FC03 可读，不能只看 SSH 能登录。

**目前 `.200` 是临时地址，机器人重启或网络重配后可能丢失。** 这一步不是每台新电脑都要修改机器人；地址已存在就不要重复添加。若丢失，先由维护者确认接口、接线和地址分配，再按授权检查冲突和恢复：

```bash
sudo busybox arping -D -I enp2s0 -c 3 -w 3 192.168.123.200
```

有回应就不要添加。无回应也不能排除离线设备或地址预留；`-D` 收到回应时退出码 1 是正常的冲突检测结果。仅在确认无冲突且获得网络变更授权后，由维护者执行：

```bash
sudo ip address add 192.168.123.200/24 dev enp2s0
```

仅撤销本次新增地址的命令为 `sudo ip address del 192.168.123.200/24 dev enp2s0`；撤销会使依赖这条路径的手部通信失效。不要使用 `flush`、改默认路由或重启网络管理器。长期交付可由机器人维护者把该附加地址按现有网络管理方案持久化，本工具不自动执行。

### B3. 每台新电脑首次配置 SSH，一次完成

以下在 Windows PowerShell 操作。Windows“可选功能”中需安装 OpenSSH 客户端；通常已自带。若缺失，由用户安装，不下载来源不明的 SSH 工具。

```powershell
$ssh = "$env:WINDIR\System32\OpenSSH\ssh.exe"
& $ssh guest@10.192.1.4
```

首次主机密钥提示应向机器人维护者核对指纹，再确认；不要关闭主机密钥检查。密码只输入终端，输入时没有字符显示是正常的。登录后执行 `exit` 回到本机。实际账号或机器人地址不同，应使用维护者提供的值。

接下来准备当前用户的公钥。在本机 PowerShell 检查：

```powershell
Test-Path "$env:USERPROFILE\.ssh\id_ed25519"
Test-Path "$env:USERPROFILE\.ssh\id_ed25519.pub"
```

两项均为 True 时，已有公钥及匹配私钥可复用，**不要覆盖已有密钥**。只有一项存在时，请维护者检查或选择新的密钥文件名，不按“没有密钥”处理。仅在两项均为 False 时生成：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
& "$env:WINDIR\System32\OpenSSH\ssh-keygen.exe" -t ed25519 -f "$env:USERPROFILE\.ssh\id_ed25519"
```

密钥口令按组织安全要求设置。带口令的私钥应通过受信任的 SSH agent 解锁；`BatchMode=yes` 不会弹出口令框。无口令密钥依赖本机账号、文件权限和磁盘安全保护，不应为了省事复制共享私钥。

如果使用带口令密钥且 Windows 的 `ssh-agent` 尚未运行，可由用户按组织要求在自己的管理员 PowerShell 启用；不要由 AI 代输管理员凭据：

```powershell
Set-Service -Name ssh-agent -StartupType Manual
Start-Service ssh-agent
```

随后在当前用户的普通 PowerShell 中解锁私钥，口令只输入终端：

```powershell
& "$env:WINDIR\System32\OpenSSH\ssh-add.exe" "$env:USERPROFILE\.ssh\id_ed25519"
```

重启后 agent 可能需要重新启动或解锁；按系统实际状态和组织策略处理，这与机器人登录密码不同。

将**公钥**交给机器人维护者：

```powershell
Get-Content "$env:USERPROFILE\.ssh\id_ed25519.pub"
```

不要发送没有 `.pub` 后缀的私钥文件。维护者在机器人 `guest` 账户终端执行以下准备，并用编辑器将公钥整行追加到文件末尾，保留已有行、避免重复：

```bash
mkdir -p ~/.ssh
chmod 700 ~/.ssh
touch ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
nano ~/.ssh/authorized_keys
```

使用机器人已有编辑器即可，不必为此安装 nano。不需要修改 `sshd_config`、重启 SSH 服务或使用 root 账户。以后撤销某台电脑的访问权，只删除该电脑对应的公钥行，不清空文件。

回到本机测试真正的非交互认证：

```powershell
& $ssh -o BatchMode=yes -o StrictHostKeyChecking=yes guest@10.192.1.4 hostname
```

能直接返回主机名且不要求密码，首次配置才算完成。若失败，核对公钥、登录用户、文件权限及 agent，不把密码写进启动脚本或网页。当前开发电脑已完成免密，新电脑不会自动继承此授权。

### B4. 每次使用：两个窗口

1. 连接机器人 Wi-Fi，确认机器人手部 `.200` 路径仍在。
2. 双击根目录 `tunnel.cmd`，保持窗口运行。无新输出通常是正常状态；若有报错则尚未成功。该脚本使用本现场固定账号、设备地址和端口，换机器人时需由维护者核对并修改，不能直接套用。
3. 双击 `start.cmd`，再打开 `http://127.0.0.1:8765/#connections`。
4. 源选择“本机回环（SSH 隧道） · 127.0.0.1”；左手地址 `127.0.0.1`、端口 `16000`，右手地址 `127.0.0.1`、端口 `16001`，两只 Unit ID 均为 `255`。
5. 点“只读检测”，双手成功后保存，再看实时监测。源和两个目标均须为回环地址，不能混用有线源地址。

已存在同一隧道时不再双击第二次。端口监听成功不代表手部路径成功，最终以服务只读检测和持续反馈为准。当前页面没有隧道管理或密码输入功能；关闭后端不会自动关闭 SSH，关闭 SSH 也不会自动关闭后端。

以后不再需要手输机器人密码，仍需保持隧道窗口和服务窗口。没有自动重连、重启机器人或重放动作。只要保存的配置仍适用，每次不必重新填连接页。

## 两条路线切换

先停止正在运行的任务并按现场流程确认安全，再换线或切配置。路线 A 使用有线源地址和真实手 IP；路线 B 使用回环源地址和转发端口。工具只保存一份当前连接配置，不会自动判断接线或保存两个可切换的配置档案。

从机器人模式切回有线时，即使 `start.cmd` 已打开，旧配置仍可能是 `127.0.0.1`，必须在连接页改回路线 A 并只读验证。反向切换同理。不要通过清理数据或日志解决连接问题。

## 常见问题

| 现象 | 处理 |
| --- | --- |
| 找不到 dotnet | 安装 .NET 10 SDK 后重新打开终端 |
| 网页能开但两手离线 | 网页启动与设备连通是两件事；核对选择的路线、源地址及目标端口 |
| `Permission denied (publickey,password)` | 公钥未授权、账号不匹配或私钥未解锁，回到 B3；脚本故意不等待密码 |
| 主机密钥校验失败 | 先向维护者核对机器人身份，不关闭校验或盲删 known_hosts |
| `Address already in use` | 可能已有隧道；检查监听进程，不自动杀掉未知进程 |
| SSH 正常但手拒绝连接 | 先检查机器人 `.200` 与手部直连路由，不要反复部署后端 |
| 隧道退出 / Wi-Fi 中断 | 先恢复网络和机器人到手的路径，再手动重开隧道并只读检测；不能把窗口存在当作恢复证明 |
| 设备故障字节非零或软件锁定 | 通信通不等于可执行动作，按现场故障核查流程处理；不自动清故障或恢复锁 |

检查相关监听端口：

```powershell
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 8765,16000,16001 } | Select-Object LocalAddress,LocalPort,OwningProcess
```

默认 `start.cmd` 监听全部 IPv4 网卡，**没有账号认证，只能在可信网络使用**。SSH 转发端口仅监听本机回环，但网页被其他设备访问时仍可操作服务。只允许本机访问时，代替双击脚本，运行：

```powershell
dotnet run --project .\src\HandMonitor\HandMonitor.csproj --configuration Release --no-launch-profile -- --urls http://127.0.0.1:8765
```

退出服务或隧道分别在对应窗口按 Ctrl+C；两者都不是硬件急停，不保证已发动作撤销。只读验收通过后，动作仍由操作者确认现场条件并明确发起。

## Ubuntu 新电脑

安装、静态网卡与迁移步骤见 [ubuntu.md](ubuntu.md)。服务用 `bash ./start.sh`，不是 Windows 的 CMD 脚本。路线 A 的 IP 和连接页参数相同；路线 B 用 `ssh-keygen` 准备该 Linux 用户自己的密钥，核验主机后由维护者授权公钥，不自动沿用 Windows 授权。

Linux 日常转发命令如下，在另一个终端启动服务：

```bash
ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:16000:192.168.123.210:6000 -L 127.0.0.1:16001:192.168.123.211:6000 guest@10.192.1.4
```

本项目的 Linux 离线自检已通过；本次机器人转发到实际双手的服务验证在 Windows 完成。更多错误解释见 [connections.md](connections.md)，历史实测见 [robot-network-handoff.md](robot-network-handoff.md)。