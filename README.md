# AI Recorder

**当前版本：v0.1.5**（修复撤回前正文保全、增强 Gemini / DeepSeek / ChatGPT 网络解析、补强双轨流捕获与历史快照导出）。

AI Recorder 是一个本地优先的 Electron 桌面应用：左侧以独立标签打开 DeepSeek、Gemini、ChatGPT，右侧实时保存当前 AI 的页面文字与可识别的响应流。记录默认写入本机应用数据目录，不会由本应用上传。

## 当前功能

- Electron BaseWindow + 多个 WebContentsView。
- DeepSeek、Gemini、ChatGPT 使用独立的持久化 session partition，各自保留登录状态。
- 顶部 AI 标签和右侧记录面板同步切换；每个 AI 的网络解析、页面文字和原始流互相隔离。
- 页面文字由 MutationObserver 低延迟捕获，并每 250ms 重新扫描对应的助手消息选择器，作为站点动态改写 DOM 时的兜底。
- 网络解析支持 DeepSeek SSE / JSON Patch / 思考片段、Gemini 长度前缀 / batchexecute / wrb.fr 位置数组，以及 ChatGPT SSE / Responses API / Patch 增量文本；解析正文与思考片段分轨保存，并收尾处理流尾缓冲区。
- 原始流通过 CDP 网络层与页面主世界 fetch / EventSource / WebSocket Hook 双轨捕获，并按请求追加写入独立日志文件；若 Chromium 支持的流式捕获没有拿到正文，会尝试在响应结束后读取完整响应体。
- 复制当前 AI 的当前记录类型、逐条复制；可以分别导出 TXT 或 Markdown（MD）。导出会附带捕获到的历史阶段快照与替换提示；Markdown 会保留助手回复里的 Markdown 格式，并将原始流放入代码围栏。
- 清空按钮只删除当前 AI 的本地记录。
- HTTP 代理与 SOCKS5 代理可选；两者均支持不认证或用户名/密码认证，并同时应用到三个 AI session。
- HTTP 代理使用 Chromium 代理支持；SOCKS5 使用本机回环 HTTP-to-SOCKS5 桥接，以支持 SOCKS5 用户名/密码。
- 认证信息在 Electron safeStorage 可用时加密保存；无法安全保存时不会以明文持久化，认证信息仅在当前运行中有效。
- GitHub Actions 运行语法检查和单元测试；发布版本时构建 Windows NSIS 安装包与 macOS DMG。

## 环境与运行

需要 Node.js 22 或更新版本，以及 npm。

1. 克隆仓库并进入目录。
2. 执行 `npm install`。
3. 执行 `npm start` 启动应用。

开发检查：`npm run check`、`npm test`。打包：`npm run dist`。

## HTTP / SOCKS5 代理配置

在右侧面板展开“HTTP / SOCKS5 代理”，先选择代理类型，再填写主机与端口。SOCKS5 常用端口为 1080；HTTP 代理常见端口为 8080 或由服务商指定。代理不要求认证时，用户名和密码均留空即可；需要认证时，两者都填写，然后点击“测试连接”和“应用代理”。

HTTP 代理通过 CONNECT 测试代理连接和可选认证，Chromium 收到代理认证请求时由主进程提供凭据；SOCKS5 会先进行认证协商。两种代理都不会把认证信息写进代理 URL。代理设置写入应用 userData 下的 `settings.json`，认证字段在 safeStorage 可用时加密存储。

SOCKS5 桥接服务只监听 127.0.0.1 的随机端口，不对局域网开放。桥接停止或代理故障时，浏览器请求会失败，不会静默回退为直连。SOCKS5 桥接只代理 TCP 流量，不支持把 UDP/WebRTC 流量经由该桥接转发。建议先使用可信代理，不要把代理凭据提交到仓库或截图中。

## 数据与隐私

- 记录写在 Electron userData 目录中的 `log.json`。可在当前 AI 标签内清空对应站点的记录。
- 已脱敏的网络记录 URL 不保留查询字符串，但响应正文仍可能含有私人信息；请勿把日志公开分享。
- 页面监听器采集页面文字及被替换 / 移除前的 DOM 快照；CDP 与主世界 Hook 采集支持站点中的目标响应流。此工具无法恢复从未传到本机的服务端内容，也不能保证站点协议变化后解析器始终有效。
- 不绕过登录、验证码或访问控制；不伪造浏览器 UA。内嵌浏览器可能被站点限制，遇到拒绝访问应使用站点允许的方式。
- 使用前请自行确认目标网站的服务条款及当地法律。此项目不会修改或阻止网站自己的审核行为，只在本地保留捕获到的内容。

## 已知限制

- 站点 DOM 结构、SSE 和 Gemini 的长度前缀流格式可能随时变化；网络解析仍依赖当前实际响应的结构。无法解析时，可以检查“原始流”和“页面文字”标签并导出 MD 供进一步分析。
- 原始流标签保存的是 CDP 可读响应分块经 UTF-8 解码后的文本，不是网络线上字节的取证级副本。
- HTTP 代理的认证能力取决于代理端是否支持常见的 HTTP Basic 代理认证；复杂或自定义认证方式可能不支持。
- Electron 内嵌站点登录、反自动化策略与可抓取响应范围由站点和 Chromium 行为决定。
