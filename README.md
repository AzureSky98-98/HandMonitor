# HandMonitor

INSPIRE RH56 灵巧手本机管理页面：实时反馈、单通道控制、手势库、左右手双轨任务和连接检测。
ASP.NET Core / .NET 10 + 原生 JavaScript，通过 Modbus TCP 连接设备。运行页面不需要 Node.js、数据库或云服务。

## 新机器快速启动

已验证环境为 Windows 10/11、.NET 10 SDK、Edge。其他操作系统的代码路径存在，但尚未进行硬件验证。

1. 安装 [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0)；确认 `dotnet --version` 为 `10.0.x`。通过 Git 克隆或下载仓库 ZIP。
2. 按厂家要求给灵巧手供电，用独立有线网卡直连设备或同网段交换机。两只手同时使用时 IP 必须不同。
3. 在 Windows 网卡 IPv4 设置中手动配置同网段静态地址。下表是已验证现场配置，**不是所有设备的出厂地址**；设备来源不同，请以交接记录或厂家工具为准。专用网卡通常不填网关和 DNS，不需要改 Wi-Fi。

| 项目 | 现场示例 |
| --- | --- |
| 电脑专用网卡 IPv4 | `192.168.123.100` |
| 子网掩码 | `255.255.255.0` |
| 左手 | `192.168.123.210:6000` |
| 右手 | `192.168.123.211:6000` |
| Modbus Unit ID | `255` |

4. 在仓库根目录运行：

```powershell
git clone https://github.com/AzureSky98-98/HandMonitor.git
cd HandMonitor
dotnet run --project .\src\HandMonitor\HandMonitor.csproj --configuration Release --no-launch-profile
```

已经下载或克隆过仓库时，直接在其根目录运行最后一行，不要再次克隆。

也可双击 [start.cmd](start.cmd)。首次运行会从 NuGet 下载 NModbus 依赖，需要联网；之后网页资源全部由本机提供。

5. 打开 **http://127.0.0.1:8765/#connections**，选择持有上述 IPv4 的电脑网卡，填写设备 IP、端口和 Unit ID。只接一只手时，关闭另一只手的“启用”。
6. 点击“只读检测”，查看左右手独立的 TCP / Modbus 读取结果、角度和故障字节。检测针对表单当前值，不保存配置、不发送动作、不清设备故障。
7. 点击“保存并应用”，实时监测会重新连接。保存作废旧预览并关闭调试模式；要执行动作，再开启共享工具栏的调试模式。保存或检测在控制执行中会被拒绝。

网页不会替你修改 Windows 网卡地址，也不会自动扫描、改写灵巧手 IP。电脑网卡设置不对时，先修正系统配置，再点击配置页右上角刷新图标。

Ctrl+C 停止服务。停止网页任务或服务只取消后续软件操作，不能撤销设备已经接受的动作，也不是硬件急停。

### 端口占用

保留占用端口的其他程序，换一个本机端口：

```powershell
.\start.cmd -Port 8766
```

随后打开 `http://127.0.0.1:8766/`。浏览器本地数据按端口隔离，换端口不会自动迁移手势和任务。服务只允许单个 `localhost` / `127.0.0.1` HTTP 监听地址。

## 页面与执行规则

- 实时监测：双手角度、受力、电流和故障字节；无设备时页面也能打开。
- 角度控制：六个控制自由度，目标是 `0–1000` 归一化值，不是角度制；一次发送最终目标，没有 ±50 分步限制。
- 通道实验：只读采集和记录，用于核对实际通道映射。
- 手势库：采集、导入、导出和执行六通道姿态；左右手分别保存，不自动镜像。
- 任务编排：两条独立顺序轨道，每轨内部串行、两轨可并行，支持等待和单轨执行。旧任务保留串行，需显式切为“双轨并行”并保存。
- 连接配置：本机网卡选择、设备连接参数、只读检测和立即应用。

**已取消软件位置偏差导致的锁定和队列中止**：未选通道漂移、参数阶段位置变化、未到目标或观察结束仍未稳定，只记录和提示，后续任务继续。仍先观察反馈稳定或等待最多约 30 秒，不自动补发。旧位置类锁仅在日志具有完整有效反馈、目标读回一致且没有受力、温度或故障异常时退役；日志原文保留。

仍保留协议数值范围、速度/力限参数校验、设备故障、温度、受力、目标/参数读回一致性及通信结果不确定检查。它们可能拒绝写入或中断任务。多通道耦合、单指隔离和机械安全没有因此得到验证；不要把取消位置阈值理解为设备不会损坏。详见 [操作与协议](docs/operation.md)。

## 数据与目录

```text
src/HandMonitor/          服务与网页源码
  config/                连接示例和本机配置
  wwwroot/assets/        页面图片资源
  tests/                 浏览器模拟回归
  logs/                  本机控制日志，不上传
docs/                    操作、开发和排查说明
tools/                   启动脚本
local/                   仅原机器保留的抓包、厂家资料、照片和历史记录
artifacts/               本机构建发布包、测试截图
```

本机连接配置保存为 `src/HandMonitor/config/connections.local.json`，不会上传 Git，也不会被复制进发布包。换电脑后重新选择本机网卡；不要复制旧网卡 ID。

手势、任务和实验记录保存在浏览器本地存储，不在 Git 中。交接前通过页面导出手势/实验，任务数据目前需备份浏览器键 `rh56-task-library-v1`，手势键为 `rh56-gesture-library-v1`。不要清理浏览器数据后再期待记录恢复。控制日志为 `src/HandMonitor/logs/control.jsonl`，有未处理的通信/设备异常时不要删除日志绕过核查。

[.gitignore](.gitignore) 控制 Git 上传；[.ignore](.ignore) 供支持它的搜索工具过滤本地数据，两者不是替代关系。厂家手册和抓包未随仓库分发。

## 发布给他人

开发机可生成 Windows x64 自包含包，接收者不必安装 .NET：

```powershell
dotnet publish .\src\HandMonitor\HandMonitor.csproj -c Release -r win-x64 --self-contained true -o .\artifacts\win-x64
```

把整个输出目录打包交接，不要只发 EXE。接收者解压到可写目录，在该目录中启动 `HandMonitor.exe`，打开上述本机网址并配置网卡。已有连接配置、历史日志和浏览器记录不包含在这个包里；设备参数和数据如需交接，应单独备份。尚未在另一台实体机器完成硬件验收。

## 开发与验证

```powershell
dotnet run --project .\src\HandMonitor\HandMonitor.csproj --configuration Debug --no-launch-profile -- --self-test
```

离线自检使用假设备，不访问网络。浏览器回归需要额外安装 Node.js 与 Playwright，运行方法见 [开发与测试](docs/development.md)。连接失败排查见 [连接排查](docs/connections.md)。