# Shared Timer — 实时共享计时器

轻量级、零外部依赖的实时共享 Web 计时器，适用于课堂汇报、学术答辩、会议演讲与比赛计时场景。

> **核心理念：学生自主操作，程序自动计时，助教和听众被动监督。**  
> **Master executes. Server relays. Observer observes.**

---

## 目录

- [核心特性](#核心特性)
- [架构设计](#架构设计)
- [快速开始](#快速开始)
- [使用手册](#使用手册)
  - [首页：创建与浏览计时器](#1-首页创建与浏览计时器)
  - [Master 页面：主控端操作](#2-master-页面主控端操作)
  - [Observer 页面：只读观看端](#3-observer-页面只读观看端)
  - [键盘快捷键](#4-键盘快捷键)
  - [状态与颜色说明](#5-状态与颜色说明)
  - [断网、服务器重启与后台节流机制](#6-断网服务器重启与后台节流机制)
- [Makefile 命令速查](#makefile-命令速查)
- [服务器部署手册](#服务器部署手册)
  - [编译与运行](#1-编译与运行)
  - [使用 systemd 后台托管](#2-使用-systemd-后台托管)
  - [配置 HTTPS 与 WebSocket 反向代理（Caddy / Nginx）](#3-配置-https-与-websocket-反向代理caddy--nginx)
  - [健康检查与日常运维](#4-健康检查与日常运维)
- [通信协议与接口说明](#通信协议与接口说明)
- [测试](#测试)
- [项目结构](#项目结构)
- [常见问题（FAQ）](#常见问题faq)
- [License](#license)

---

## 核心特性

- **Master / Observer 严格解耦**：计时逻辑、音效触发与本地状态全部在 Master 浏览器内执行，服务端仅做状态缓存、鉴权与消息转发，不执行任何计时逻辑。
- **断网可用、服务重启自愈**：基于 `performance.now()` 单调时钟 + `localStorage` 持久化 + Service Worker 离线缓存，断网或服务器宕机时 Master 计时与音效完全不受影响；恢复后自动重连并同步最新状态。
- **实时同步与心跳感知**：状态变更毫秒级推送，每 3 秒发送心跳快照；超过 10 秒未收到心跳标记 `STALE`，超过 20 秒标记 `OFFLINE`；Observer 本地平滑推算并显式标注 `ESTIMATED`。
- **多阶段音频提醒**：基于 Web Audio API 实时合成音效（无需音频文件），支持开始提示音、多节点中途短提示音（每轮仅触发一次）、超时持续提示音（直至操作停止），提供音量调节、静音与音效试听。
- **零外部依赖单文件部署**：后端纯 Go 标准库（内置 RFC 6455 WebSocket 实现 + `go:embed` 静态资源嵌入），前端原生 HTML / CSS / JavaScript，无需数据库、Node 运行时或第三方框架。
- **极简 Swiss Minimalism / Vercel 风格 UI**：黑白灰配色、大尺寸等宽数字、细进度条、深浅色切换、浏览器全屏展示、桌面与移动端自适应。

---

## 架构设计

```mermaid
flowchart LR
    M["Master 浏览器<br/>TimerCore (performance.now)<br/>Web Audio + localStorage + SW"]
    S["Go 单文件服务端<br/>内存状态缓存 · Token 鉴权<br/>心跳监测 · WS 消息分发"]
    O1["Observer 浏览器 1<br/>只读 · 本地时钟校准推算"]
    O2["Observer 浏览器 N<br/>只读 · 默认静音"]
    L["Homepage Lobby<br/>实时公开计时器列表"]

    M -- "状态变更立即推送 + 3s 心跳<br/>(携带 MasterToken)" --> S
    S -- "实时广播 Snapshot / Presence" --> O1
    S -- "实时广播 Snapshot / Presence" --> O2
    S -- "公开列表实时更新" --> L
```

---

## 快速开始

### 环境要求

- 运行或编译源码：Go `1.22+`
- 运行前端核心单元测试（可选）：Node.js `18+`
- 生产服务器部署：**无需安装 Go 或 Node.js**，直接运行编译好的单一二进制文件即可。

### 本地运行

```bash
git clone https://github.com/your-username/shared-timer.git
cd shared-timer

# 直接启动（默认监听 :8080）
make dev
# 或指定端口
make dev ADDR=:9090
```

打开浏览器访问：`http://localhost:8080`

---

## 使用手册

### 1. 首页：创建与浏览计时器

- **创建计时器**：输入计时器名称（如 `第 3 组 - 课程汇报`），设置倒计时时长（默认 `5 分钟`）与提醒节点（默认剩余 `1 分钟`），可一键选择 `3m / 5m / 10m / 15m` 预设。
- **公开可见性**：勾选「List publicly on homepage」后，所有访问首页的用户都能实时看到该计时器的状态与剩余时间；取消勾选则仅持有分享链接的 Observer 可观看。
- **我的计时器（本浏览器）**：自动记录本浏览器创建过的 Master 计时器，方便刷新或误关标签页后一键回到控制端。

### 2. Master 页面：主控端操作

访问路径：`/m/{id}#token={masterToken}`

- **计时控制**：支持 `Start`（开始）、`Pause`（暂停）、`Resume`（继续）、`Reset`（重置）。超时持续响铃时，点击 `Pause` / `Reset` 或**按下键盘任意键**即可停止闹铃并暂停/重置。
- **参数配置（仅初始 `READY` 状态可见）**：
  - 点击顶部标题可直接行内重命名。
  - 仅在初始或 `Reset` 后的 `READY` 状态下可调整总时长、添加或删除多个提醒节点（例如同时设置剩余 `2m`、`1m`、`30s`）；计时开始后参数面板自动隐藏，防止误改。
  - 同一轮计时（相同 `roundId`）中，每个提醒节点与超时告警均**最多触发一次**；点击 `Reset` 开启新轮次后重新生效。
- **音效提醒**：
  - 自动播放开始提示音、提醒节点短提示音与超时持续提示音。
  - 若浏览器因后台切换或自动播放策略挂起 `AudioContext`，页面顶部会提示并给出 `Enable Audio` 恢复按钮。
- **分享链接**：
  - 顶部栏提供一键复制 **Observer Link (`/o/{id}`)**（只读）与 **Master Link (`/m/{id}#token=...`)**（私密控制）。

### 3. Observer 页面：只读观看端

访问路径：`/o/{id}`

- **严格只读**：不包含任何控制按钮；即使通过脚本伪造 WebSocket 控制消息，服务端也会直接拒绝（`forbidden`）。
- **默认静音**：观看端全程保持静音。
- **平滑推算**：通过 NTP 风格的时间同步校准与服务端的时钟偏差，在本地按 60fps 流畅更新倒计时，不依赖服务端每秒推送。
- **状态透明度**：顶部独立显示计时状态与 Master 连接状态，并在底部持续更新 `Last synced` 距今时间。

### 4. 键盘快捷键

在 Master 页面（非输入框聚焦状态下）：

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` | 开始 / 暂停 / 继续 |
| `R` | 重置计时器 |
| `F` | 进入 / 退出全屏 |
| 任意键（超时响铃时） | 停止闹铃并暂停（按 `R` 则直接重置） |

### 5. 状态与颜色说明

**计时状态（Timer Status）** 与 **连接状态（Connection Status）** 严格独立：

| 维度 | 状态值 | 含义 |
| :--- | :--- | :--- |
| 计时阶段配色 | 默认前景色 | 正常倒计时阶段 |
| 计时阶段配色 | 黄色（Warning） | 已进入提醒节点范围内（`0 < 剩余时间 <= 最大提醒节点`） |
| 计时阶段配色 | 红色（Overtime） | 已超时，显示 `+MM:SS` 正向超时计数 |
| 计时状态 | `READY` / `RUNNING` / `PAUSED` / `OVERTIME` | Master 权威计时状态 |
| 连接状态 | `ONLINE` | 最近 10 秒内收到 Master 有效心跳 |
| 连接状态 | `STALE` | 超过 10 秒未收到心跳，状态可能过期 |
| 连接状态 | `OFFLINE` | 超过 20 秒未收到心跳或连接断开；超过 5 分钟无心跳则由服务端自动清理回收 |
| 估算标记 | `ESTIMATED` | Master 处于 `STALE` / `OFFLINE` 且计时正在进行时，Observer 继续本地推算并显式标注为未确认估算值 |

### 6. 断网、服务器重启与后台节流机制

- **Master 断网**：Master 顶部显示离线提示条，本地倒计时与音效完全正常运行；网络恢复后自动重连并立即推送最新完整状态。
- **服务器重启**：服务端为纯内存状态，重启后 Master 自动使用原 `id` 与 `masterToken` 重新注册并恢复完整状态；已打开的 Observer 会自动重连并无缝恢复同步。
- **浏览器后台节流**：由于计时核心使用 `performance.now()` 计算真实流逝时间而非累加定时器次数，切回前台（`visibilitychange`）时会瞬间修正显示并恢复同步；若在后台直接跨越多个节点进入超时，会自动跳过过期中途提示音并直接触发超时状态。

---

## Makefile 命令速查

```bash
make help   # 查看所有可用命令
make dev    # 本地运行（go run . -addr :8080）
make build  # 编译单一可执行文件 ./shared-timer
make run    # 编译并运行（支持 ADDR=:9090 覆盖端口）
make test   # 运行 Go (-race) 与前端 TimerCore 测试
make clean  # 清理编译产物
```

---

## 服务器部署手册

Go 原生跨平台，且本项目已通过 `go:embed` 将全部前端资源内嵌进单一可执行文件。在服务器上直接拉取代码编译运行即可。

### 1. 编译与运行

```bash
git clone https://github.com/your-username/shared-timer.git
cd shared-timer
make build

# 前台测试运行
./shared-timer -addr :8080
```

### 2. 使用 systemd 后台托管

将编译好的二进制与模板 [`deploy/shared-timer.service`](./deploy/shared-timer.service) 安装到系统目录：

```bash
sudo install -m 0755 ./shared-timer /usr/local/bin/shared-timer
sudo cp deploy/shared-timer.service /etc/systemd/system/shared-timer.service
sudo systemctl daemon-reload
sudo systemctl enable --now shared-timer
```

> 模板默认以 `www-data` 用户运行并监听 `127.0.0.1:8080`。若系统没有 `www-data` 用户，可将 unit 文件中的 `User`/`Group` 修改为 `nobody` 或自定义用户。

后续更新代码只需在服务器执行：

```bash
git pull && make build
sudo install -m 0755 ./shared-timer /usr/local/bin/shared-timer
sudo systemctl restart shared-timer
```

### 3. 配置 HTTPS 与 WebSocket 反向代理（Caddy / Nginx）

> 生产环境建议启用 HTTPS（`wss://`），这样浏览器的 **Service Worker 离线缓存**、**剪贴板一键复制** 与 **Web Audio** 才能在非 `localhost` 域名下完整工作。

#### 选项 A：Caddy（推荐，自动申请与续期 HTTPS 证书）

直接参考 [`deploy/Caddyfile`](./deploy/Caddyfile)：

```caddyfile
timer.example.com {
    encode gzip
    reverse_proxy 127.0.0.1:8080
}
```

#### 选项 B：Nginx

直接参考 [`deploy/nginx.conf`](./deploy/nginx.conf)，核心要点是转发 `Upgrade` / `Connection` 头并调大 `proxy_read_timeout`（如 `3600s`）避免长连接被误断开。

### 4. 健康检查与日常运维

```bash
# 健康检查
curl -fsS http://127.0.0.1:8080/healthz
# 输出示例：{"serverTime":1765177200000,"status":"ok"}

# 查看服务状态与实时日志
sudo systemctl status shared-timer
sudo journalctl -u shared-timer -f

# 重启服务（在线的 Master 会在数秒内自动重新注册并恢复状态）
sudo systemctl restart shared-timer
```

---

## 通信协议与接口说明

### HTTP API

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/healthz` | 健康检查，返回服务端当前时间戳 |
| `GET` | `/api/timers` | 获取所有公开计时器快照（不含 `masterToken`） |
| `POST` | `/api/timers` | 创建计时器，返回 `timer` 与私有 `masterToken` |
| `GET` | `/api/timers/{id}` | 获取单个计时器的公开状态 |
| `DELETE` | `/api/timers/{id}` | 删除计时器（需在 Header 中提供 `X-Master-Token`） |

### WebSocket (`/ws`)

- Master 连接：`/ws?role=master&id={id}`
- Observer 连接：`/ws?role=observer&id={id}`
- Lobby（首页）连接：`/ws?role=lobby`

主要消息类型：
- 客户端 → 服务端：`time_sync`、`master_register`（仅 Master）、`state_update`（仅 Master）、`heartbeat`（仅 Master，每 3 秒）、`delete_timer`（仅 Master）
- 服务端 → 客户端：`time_sync_ack`、`registered`、`state`、`presence`、`lobby_snapshot`、`timer_deleted`、`timer_not_found`、`error`

---

## 测试

```bash
# 运行全部测试（Go 竞态检测 + JS 核心引擎单元测试）
make test

# 单独运行 Go 单元与 WebSocket 集成测试
go test -race -v ./...

# 单独运行前端 TimerCore 单元测试
node --test tests/timer-core.test.mjs
```

测试覆盖：
- 多命名计时器独立运行、多 Observer 实时同步
- Observer 尝试篡改状态被拒绝（`forbidden`）及 Token 鉴权保护
- `roundId` 与 `version` 单调递增防过期消息覆盖
- 心跳超时状态迁移（`ONLINE` → `STALE` → `OFFLINE` → 恢复 `ONLINE`）且与计时状态解耦
- 服务端重启后等待中的 Observer 自动接收 Master 重注册状态
- 前端单调时钟无漂移、提醒/超时单次触发、后台节流跳变处理与 `localStorage` 恢复

---

## 项目结构

```text
.
├── main.go                         # 入口与 go:embed 资源打包
├── Makefile                        # 开发、测试、交叉编译、打包与一键部署
├── LICENSE                         # MIT License
├── deploy/
│   ├── shared-timer.service        # systemd 服务单元模板
│   ├── Caddyfile                   # Caddy 反向代理模板
│   └── nginx.conf                  # Nginx 反向代理模板
├── internal/
│   ├── ws/ws.go                    # 零依赖 RFC 6455 WebSocket 实现
│   ├── hub/
│   │   ├── types.go                # 快照、状态枚举与消息协议结构
│   │   ├── hub.go                  # 内存状态缓存、Token 鉴权、广播与心跳监测
│   │   └── hub_test.go             # Hub 单元测试
│   └── server/
│       ├── server.go               # HTTP API、WebSocket 路由与页面服务
│       └── server_test.go          # HTTP + WebSocket 端到端集成测试
├── web/
│   ├── index.html                  # 首页
│   ├── master.html                 # Master 主控页
│   ├── observer.html               # Observer 只读页
│   └── static/
│       ├── sw.js                   # Service Worker 离线缓存
│       ├── css/style.css           # Swiss Minimalism / Vercel 样式表
│       └── js/
│           ├── timer-core.js       # 纯本地计时引擎（无 DOM/网络依赖）
│           ├── audio.js            # Web Audio API 音效合成器
│           ├── storage.js          # localStorage 持久化
│           ├── sync.js             # WebSocket 同步、重连与时钟校准
│           ├── ui-common.js        # 格式化、主题、全屏与剪贴板工具
│           ├── home.js             # 首页交互逻辑
│           ├── master.js           # Master 页面控制器
│           └── observer.js         # Observer 页面控制器
└── tests/
    └── timer-core.test.mjs         # TimerCore 确定性单元测试
```

---

## 常见问题（FAQ）

**Q：为什么服务器部署后，点击“复制链接”或离线刷新不生效？**  
A：浏览器的 Service Worker 与现代剪贴板 API 在非 `localhost` 环境下要求使用 HTTPS（安全上下文）。请通过 Caddy 或 Nginx 配置 HTTPS 后访问。

**Q：Master 切换浏览器标签页后声音没响怎么办？**  
A：部分浏览器在后台标签页或未发生用户交互前会暂停 `AudioContext`。请至少点击一次页面内的 `Start` 或 `Test` 按钮完成音频解锁；若被浏览器挂起，页面顶部会出现 `Enable Audio` 提示条。

**Q：服务器内存重启或崩溃会丢数据吗？**  
A：不会影响正在进行的计时。Master 浏览器本地持有权威计时状态与 `localStorage` 快照；服务端恢复后，Master 会自动重连并重新注册，所有 Observer 也会自动同步回来。

---

## License

[MIT](./LICENSE)
