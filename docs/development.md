# 开发与测试

## 结构

- `src/HandMonitor/Program.cs`：本机 HTTP 服务、路由、采样和 Modbus 连接。
- `src/HandMonitor/Connections.cs`：连接配置校验、原子替换保存、网卡枚举、只读检测。
- `src/HandMonitor/ServerAccess.cs`：HTTP 监听地址校验、本机及局域网 Host 校验、同源写入校验和离线测试。
- `src/HandMonitor/Control.cs`：单次计划、每手执行互斥、双手并行、日志恢复和假设备回归。
- `src/HandMonitor/SharedLibrary.cs`：手势与任务共享持久化、版本冲突、旧库幂等迁移及冲突副本引用重映射；前端 `shared-library.js` 负责迁移和轮询同步。
- `src/HandMonitor/RunArchive.cs`：运行快照、节点参数绑定、服务端反馈/控制事件、结果与报告下载。`run-history.js` 提供任务页档案列表；这不是后台任务执行器。
- `src/HandMonitor/wwwroot/`：原生 ES modules。`app.js` 负责采样/实验，`gestures.js` 负责手势与分页，`control-ui.js` 负责执行，`tasks.js` 负责双轨，`connections.js` 负责连接表单。

服务默认监听全部 IPv4 网卡。请求 Host 的 IP 和端口必须匹配实际接收连接的本机端点；回环连接还允许 `localhost`。所有 POST 要求同源 Origin 和每次启动生成的随机 `X-Control-Token`；连接保存会轮换令牌并作废计划。这是防跨站写入措施，不是登录认证，能够访问页面的局域网客户端也能获取令牌。只部署到可信网络，不应反向代理或端口映射暴露到公网。`--self-test` 用模拟 HTTP 上下文覆盖局域网/回环、错误 Host/端口、跨站和缺少/错误令牌，不启动服务或发送设备命令。

配置保存与诊断要求所有手部控制空闲，并持有双手采样锁。单手控制之间互斥，不同手可以并行。生产注入连接工厂时必须保留 250ms 观察间隔，假设备测试才使用零延迟。

## 离线回归

从仓库根目录运行：

```powershell
dotnet run --project .\src\HandMonitor\HandMonitor.csproj --configuration Debug --no-launch-profile -- --self-test
```

覆盖报文、参数、位置偏差提示、真正的双手并发、同手互斥、多个异常逐条恢复、交错日志恢复、配置校验及损坏备份，以及共享库持久化、并发版本、迁移冲突和删除不复活，不使用实际设备或网络。

## 浏览器回归

仅开发者需要 Node.js（建议 22 或 24 LTS）。不必启动真实页面服务，测试会临时提供静态资源并在结束时关闭：

```powershell
npm ci
npm run test:browser
```

只运行共享库迁移、跨地址同步、冲突保护及相关页面回归时：

```powershell
$env:HAND_LIBRARY_ONLY = '1'
npm run test:browser
Remove-Item Env:HAND_LIBRARY_ONLY
```

节点参数和运行归档专项回归也可使用 `$env:HAND_RUN_ONLY = '1'` 运行同一脚本，完成后 `Remove-Item Env:HAND_RUN_ONLY`。测试拦截 `/api/runs**`，不得对真实档案接口写入模拟数据。完整回归仍使用不带这些变量的 `npm run test:browser`。

Windows 默认使用已安装的 Edge；其他平台默认使用 Playwright Chromium，或 Windows 没有 Edge 时：

```powershell
npx playwright install chromium
$env:BROWSER_CHANNEL = 'chromium'
npm run test:browser
```

也可设置 `$env:HAND_MONITOR_URL = 'http://127.0.0.1:8766'` 测试指定服务的静态页面。测试使用隔离浏览器存储，拦截全部状态、连接配置、共享库和控制 API，模拟双轨并发、等待、中止、偏差继续执行、只读检测及保存，以及共享库跨地址同步、旧数据迁移和保存冲突，不修改真实配置、共享数据或设备。测试截图在 `artifacts/screenshots`。

UI 测试不是硬件试动验证。更换型号、固件、控制方式或手部映射后，需要另行安排现场验收。

运行归档 API：`POST /api/runs/start` 创建快照；控制预览可带 `runId`、`nodeId`，后端核对节点速度、力限、目标和手部；`POST /api/runs/{id}/events` 记录浏览器事件及最近服务反馈，`POST /api/runs/{id}/finish` 提交结束状态。`GET /api/runs` 列出最近档案，`GET /api/runs/{id}/download` 下载 JSON，`GET /api/runs/{id}/report` 下载 Markdown。POST 沿用同源令牌校验，所有归档路径由 GUID 限定。浏览器与服务端事件区分来源；没有结束记录不代表成功。现阶段没有新增控制权租约或后端任务调度。

## 资源与依赖

NuGet：NModbus 3.0.81。开发测试：Playwright 1.56.1。页面图标使用本地 Lucide 0.468.0，许可证全文位于 `src/HandMonitor/wwwroot/lucide.LICENSE`。页面设备照片随静态目录发布；原始厂家 PDF、抓包和历史调试记录仅留在本机 `local/`，不随仓库上传。