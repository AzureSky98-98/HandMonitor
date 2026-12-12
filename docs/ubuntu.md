# Ubuntu 开发与迁移

建议 Ubuntu 24.04 LTS，使用 .NET 10 SDK + 原生网页 + Modbus TCP，不依赖 Windows 专用硬件 SDK。x64 和 ARM64 都有 .NET 支持，但需按实际架构安装。Linux 真机通信仍需现场只读检测。启动脚本不需要 sudo，不会修改系统网卡、防火墙或灵巧手参数。

已在 Ubuntu 24.04 WSL 中运行 Linux x64 自包含构建，全部离线自检通过，包括共享库、运行归档与控制保护。尚未在 Linux 下验证真实网卡和灵巧手通信；ARM64 也未实测。CI 已配置，但本轮尚未推送执行。

## 切系统前

不要只克隆远端：本机未提交的源码、最新姿势/编排、运行档案和控制日志可能尚未上传。

1. 停止正在执行的任务，现场确认状态，再自行停止服务。停止软件不是硬件急停，也不保证手指松开。
2. 将整个工作目录复制到不会被安装系统格式化的分区或外部存储，保留隐藏的 `.git`。也可使用本次提供的迁移快照 ZIP；快照生成后的新增内容需要另行备份。
3. 必须带走 `src/HandMonitor/data/`（正式库、备份、全部 runs）和 `src/HandMonitor/logs/`。日志包含异常锁定依据，不能通过漏拷日志绕过待核查状态。
4. Windows 的 `config/connections.local.json` 只作为参数参考，Ubuntu 重新选择网卡，不直接沿用 Windows 网卡 GUID。
5. 浏览器里的实验记录须先导出 CSV；尚未迁移到服务端的旧手势/任务须在原浏览器完成迁移。复制源码和 Git 不能读取 localStorage。

推荐把项目放到用户拥有的 Linux 本地目录，如 `~/work/HandMonitor`。Windows 的 bin、obj、node_modules 和发布 EXE 不应继续使用，依赖重新还原。不要用 sudo 启动应用，以免数据变成 root 所有。

若使用含 `migration/repository.bundle` 的迁移快照，先安装 git、unzip，然后保留 Git 历史并叠加未提交内容：

```bash
mkdir -p ~/work
unzip /path/to/handmonitor-migration.zip -d ~/work/handmonitor-transfer
git clone ~/work/handmonitor-transfer/migration/repository.bundle ~/work/HandMonitor
cp -a ~/work/handmonitor-transfer/. ~/work/HandMonitor/
cd ~/work/HandMonitor
git remote set-url origin https://github.com/AzureSky98-98/HandMonitor.git
git status --short
```

目标目录须为新目录，不覆盖另一份运行中的服务。若已保存 Windows 本机连接配置，快照将其存为 `migration/windows-connections.json`，不会成为新系统的活动配置；未保存过则没有此文件，按下面的现场默认地址重新配置。快照包含现场数据与日志，不应整体上传公开仓库；`migration/` 已排除 Git。原始厂家资料、抓包及浏览器数据不包含在迁移快照中，需另行保留。

## 安装 .NET 10 SDK

Ubuntu 24.04 使用 Ubuntu 软件源：

```bash
sudo apt-get update
sudo apt-get install -y git unzip dotnet-sdk-10.0
dotnet --list-sdks
```

须看到 `10.0.x` SDK，只有运行时不够。Ubuntu 22.04 先启用 Ubuntu .NET backports，再安装相同 SDK：

```bash
sudo apt-get install -y software-properties-common
sudo add-apt-repository ppa:dotnet/backports
sudo apt-get update
sudo apt-get install -y dotnet-sdk-10.0
```

若镜像没有该包，核对系统版本和软件源，参照 [Microsoft Ubuntu 安装说明](https://learn.microsoft.com/dotnet/core/install/linux-ubuntu-install)，不要混装不同供应商的 .NET 包。global.json 接受稳定版 .NET 10 SDK，不能只装 .NET 8 或 9。

## 启动与验证

在仓库根目录执行：

```bash
bash ./start.sh --self-test
bash ./start.sh
```

第一条只运行假设备和临时文件自检，不联网或启动 Web 服务。第二条启动页面；换端口用 `bash ./start.sh 8766`。脚本固定项目工作目录，始终使用项目内的配置、数据和日志。通过 bash 调用不要求可执行位；`.gitattributes` 固定脚本为 LF 换行。

打开 `http://127.0.0.1:8765/#connections`；其他设备使用启动窗口列出的 LAN 地址。默认监听所有 IPv4 网卡，当前没有账号认证，只用于可信网络。Ctrl+C 停止服务，不自动重启。

## 专用网卡

原现场：电脑 `192.168.123.100/24`，左手 `192.168.123.210:6000`，右手 `192.168.123.211:6000`，Unit ID 255。这不是所有设备的出厂地址。

Ubuntu 桌面“设置 → 网络 → 对应有线网卡 → IPv4”选手动，填电脑地址和掩码 `255.255.255.0`；专用连接不填网关、DNS，不改变上网 Wi-Fi。使用 NetworkManager 时，也可手动执行以下命令，必须把接口名替换成实际的手部专用网卡，不能照抄到上网网卡：

```bash
nmcli device status
ip -br -4 address
sudo nmcli connection add type ethernet ifname enxYOURADAPTER con-name rh56-hand ipv4.method manual ipv4.addresses 192.168.123.100/24 ipv4.never-default yes
sudo nmcli connection up rh56-hand
ip -4 route get 192.168.123.210 from 192.168.123.100
ip -4 route get 192.168.123.211 from 192.168.123.100
```

路由的 dev 应为专用网卡，src 应为上述地址。Linux 绑定源 IPv4，出口仍由系统路由决定；避免两块网卡同时配置相同子网。服务器版若使用 Netplan/systemd-networkd，请沿用现有管理方式，不混用管理器。网卡没有出现时先查 USB 驱动和网线。

页面刷新网卡列表，重新选择 Linux 网卡，核对左右手 IP、启用状态、端口和 Unit ID，先“只读检测”，再“保存并应用”。有待处理异常时，仍需现场检查并按原流程核查恢复；迁移不自动解除锁定。

## 防火墙与测试工具

局域网无法访问时，检查路由、访客网络隔离和防火墙。UFW 已启用时，只允许真实可信客户端子网，例如下面的 `192.168.8.0/24`；它是客户端网段示例，不是设备网段：

```bash
sudo ufw status
sudo ufw allow from 192.168.8.0/24 to any port 8765 proto tcp
```

不要为运行页面关闭防火墙或暴露公网；启动脚本不会执行这些命令。VS Code 可安装 C# Dev Kit/C# 扩展。Node.js 22/24 仅供浏览器测试，服务本身不需要 Node：

```bash
npm ci
npx playwright install --with-deps chromium
npm run test:browser
```

测试自动提供临时静态页面并模拟所有 API，不需要真实服务。Linux 默认 Chromium，不依赖 Windows Edge；安装浏览器原生依赖可能需要管理员权限，应在自己的终端处理。

## Linux 发布包

```bash
dotnet publish src/HandMonitor/HandMonitor.csproj -c Release -r linux-x64 --self-contained true -o artifacts/linux-x64
cd artifacts/linux-x64
./HandMonitor --self-test
./HandMonitor
```

ARM64 改用 `linux-arm64`，不能运行 x64 包。自包含包仍需要发行版原生库，参照官方依赖说明。库、档案、日志和配置不会自动进入发布包，要在服务停止时单独迁入正确内容目录；不要用空日志覆盖已有故障记录。

验收顺序：离线自检 → 页面和数据完整 → Linux 网卡路由 → 左右手只读检测 → 现场检查 → 操作者明确发起动作。CI 配置包含 Windows/Ubuntu 离线测试及 Ubuntu 模拟浏览器测试；模拟通过不等于 Linux 真机验收。