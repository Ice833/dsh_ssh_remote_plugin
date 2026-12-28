# Changelog

本插件的所有重要变更记录在此。

## [1.5.0] — 2026-12-28

### 新增

- **安全围栏**：新增 `lib/sandbox.js`，把会话的沙箱策略（`ctx.sandboxPolicy`）应用到**远端副作用**上。
  - 模式：`read-only` / `workspace-write` / `danger-full-access`，默认 `inherit`（跟随会话解析出的模式）；
    行配置 `sandbox` 可强制指定某一种模式，或设 `off` 完全关闭围栏。
  - `read-only` 下拒绝 `ssh_exec` / `ssh_write` / `ssh_upload` / `ssh_download`；`ssh_ls` / `ssh_read` / `ssh_status` 仍可用。
  - `workspace-write` 下，远端写入被限制在服务器的**可写根目录**内：服务器可用 `root` 指定绝对路径，
    未指定时默认取**远端登录家目录**（首次使用时探测并缓存）。
  - `ssh_download` 的本地落盘路径被限制在会话的 **workspace 根目录**内。
  - 拒绝时抛出的错误带 `code: FS_SANDBOX_DENIED`，消息以 `[sandbox: remote access denied under <mode> mode]` 开头。
- **服务器可写根目录**：`servers.json` 新增 `root` 字段（必须是绝对路径），面板的「添加服务器」表单
  与 `/servers` 路由都支持它；`ssh_status` 会报告每台服务器的可写根目录与当前围栏模式。
- 新增测试脚本 `scripts/sandbox-smoke.mjs`（围栏纯函数 + 三种模式下的工具行为）。

### 语义调整

- **远端写入默认被限制在远端登录家目录内**。`workspace-write` 会话若要写 `/tmp` 等家目录之外的路径，
  需给该服务器配置 `root`（或在行配置里把 `sandbox` 设为 `danger-full-access`）。

### 说明

- 围栏是**遏制**而非安全边界：远端路径按词法比较，符号链接与 TOCTOU 仍可能逃逸；
  一旦 `ssh_exec` 跑起 shell，`cd` 可达任意位置。硬边界需在远端一侧（受限账号、容器、只读挂载）。
- 围栏只作用于**代理工具**；右边栏面板是直接的人机界面，不受会话模型权限约束。
- 宿主代码改动需要重启 `dsh web` 才能加载新路由与工具语义；客户端半边仍随存盘热替换。

## [1.4.0] — 2026-11-24

### 新增

- **工作区级服务器记忆**：面板通过 `useWorkspaces()` 的 `sessionIds` 定位当前会话所属工作区，
  记忆键为 `dsh-ssh-remote.v1.workspace:<id>`（回退 `cwd:<cwd>` → `session:<id>`）。
  同一工作区的会话共享一台服务器，新会话自动沿用；不同工作区互不影响。
- **面板写操作**：新建文件夹、上传（≤5 MiB/个，多选）、下载（≤8 MiB，base64 落盘）、删除
  （文件 `rm -f` / 目录 `rm -rf`，执行前 confirm）；行内悬停按钮 + 工具栏。
- **添加服务器表单**：标题栏 `＋` 打开内联表单，保存即原子重写 `servers.json`（0600），
  支持 agent / keyfile / password（只记录 `passwordEnv` 变量名）。
- 宿主新增 6 条鉴权路由：`write` / `upload` / `download` / `mkdir` / `remove` / `config`。

### 修复 / 语义调整

- `ssh_exec` 改用哨兵取远端退出码：**远端命令 `exit 255` 不再被误判为传输错误**。
- `ssh_exec` 超时改为普通结果 `{ timedOut: true, exitCode: 124 }`（原来抛错），并提示远端进程可能仍在运行；
  `ssh_ls` / `ssh_read` 等内部读取超时仍按失败处理。
- `cwd` 无法进入时返回 `exitCode: 97` 并在 stderr 说明。

### 说明

- 宿主代码改动需要重启 `dsh web` 才能加载新路由与工具语义；客户端半边仍随存盘热替换。

## [1.3.0] — 2026-11-24

### 变更

- 回到**右侧栏**：重新注册 `sidebarRightTabs` 的 `ssh-remote` 类型与 `sidebar.right.pane.tab` 正文，
  移除 `sidebar.panellist` 行与 `main` 主区面板（主区面板是全局面板，无法按工作区/会话区分服务器）。
- 入口改为**会话标题栏工具区**的 SSH 图标按钮（`conversation.session.header.utilities`，`order: 10`），
  只在该会话出现，点击打开本会话的右侧栏标签。
- **服务器选择按会话记忆**：正文通过槽位 `inject` 拿到 `sessionId`，选择写入
  `localStorage['dsh-ssh-remote.v1.<sessionId>']`；不同会话/工作区各自独立，首次回落到 servers.json 的 default。
- `dsh.client.inject` 改为 `dsh-client-ui-sidebar-right` + `dsh-client-ui-conversation`。

## [1.2.0] — 2026-11-24

### 变更

- 入口从左侧栏底部按钮搬到**面板列表**：注册 `sidebar.panellist` 一行（`id: ssh-remote`、`order: 25`，
  位于「上下文洞察」下方）与同名 `main` 主区面板，点击即在中间主区打开浏览器；
  同时移除 `sidebar.right.pane.tab` 与 `sidebar.footer.action` 两处注册（右侧栏标签随之取消）。
  `dsh.client.inject` 去掉 `dsh-client-ui-sidebar-right`。
- 面板字体统一为 `-apple-system` 打头的中英文 UI 字体栈，按钮与下拉显式 `font-family: inherit`；
  仅目录行字形与文件预览正文保留等宽。
- 面板顶部新增标题行（标题 + 当前服务器）。

### 说明

- 纯客户端改动：存盘即热替换，无需重启宿主；已打开的右侧栏标签需要关掉（其 tab 类型已移除）。

## [1.1.1] — 2026-11-24

### 修复

- **面板路由可能静默不注册**：原来在 `apply()` 里用 `ctx.get('connection')` 取服务，
  若本行激活时 Connection 尚未就绪，就会永久跳过三条路由（面板于是只剩「尚未配置服务器」
  提示）。改为 `ctx.inject(['connection'], …)` 等待式注册，服务出现即注册，`panic` 消失即释放；
  headless profile 依旧只有工具、无路由。
- 面板请求失败时给出可诊断的原因：返回 HTML（SPA 兜底）时直接提示
  「宿主的面板路由未注册：重启 dsh web 后重试」；JSON 错误则原样展示宿主消息。
- 空状态会显示宿主**实际读取的 servers.json 路径**，便于核对路径解析。

## [1.1.0] — 2026-11-23

### 新增

- **右侧栏远程文件浏览器**（浏览器半边 `lib/client.js`，纯手写 classic script，无需构建）：
  注册 `ssh-remote` 标签类型与 `sidebar.right.pane.tab` 正文槽、左侧栏底部 `sidebar.footer.action`
  入口按钮；面板内可切换服务器、进出目录、刷新、预览文件、展示失败原因。
- 宿主新增 3 条只读 JSON 路由（`servers` / `ls` / `read`），注册在
  **`ctx.connection.fetch`** 的共享 `/api` 通道上，沿用 Connection 的浏览器鉴权与
  Host/Origin 校验；响应统一 `{ok, value}` / `{ok, error}` 信封。
- `ssh_ls` / `ssh_read` 的远端逻辑抽成 `remoteListing` / `remoteRead`，工具与面板路由共用同一实现。
- 新增离线自测 `scripts/client-smoke.mjs`（模块格式、注册、渲染）与
  `scripts/api-smoke.mjs`（三条路由对真机跑通）。
- `package.json` 增加 `dsh.client`（`platform: web`、`immediately: true`、`inject` 右栏与左栏客户端包）
  与 `./client` 导出；`files`/`scripts` 相应更新。

### 说明

- 浏览器半边为 `__ModuleLoader__.load({ id: 'dsh-ssh-remote', factory })` 形态，React 取自浏览器模块表；
  首次启用需要重启宿主（新 `dsh.client` 声明要进客户端模块图），之后改 `lib/client.js` 存盘即可热替换。

## [1.0.2] — 2026-11-23

### 修复

- `ssh_read` 读取不存在的文件、目录或无权限文件时，曾静默返回 `content: ""`、`bytes: 0`，
  看起来像「空文件」。现在改为先校验 `wc -c` 的退出状态，失败即报
  `missing, directory, or permission denied` 并让工具调用失败（非零退出码 4 → 抛出）。

## [1.0.1] — 2026-11-23

### 变更

- 包装为正式的 profile bundle：新增 `cordis.patch.yml`（含 `- id: ssh-remote` 挂载行），
  `package.json` 增加 `dsh.bundle.patch`；`web` profile 的 `dsh.profile.bundles` 收录本包，
  并从 profile 自己的 `cordis.patch.yml` 移除原先手写的 `insert` 行（两处同时挂载会重复注册工具）。
- 结果：出现在插件管理器 / 插件菜单中（`availability: profile`、`enabled: true`、`removable: true`），
  可用 GUI 开关与卸载；挂载来源由「用户补丁层」变为「bundle 层」，运行时行为不变。
- `servers.json` 每次调用重读的机制不变；插件代码修改仍需要重启宿主生效。

## [1.0.0] — 2026-11-20

### 新增

- 宿主平面的 Cordis 插件 `dsh-ssh-remote`，通过系统 OpenSSH 客户端提供 7 个模型工具：
  `ssh_exec`、`ssh_ls`、`ssh_read`、`ssh_write`、`ssh_upload`、`ssh_download`、`ssh_status`。
- 三种认证：`agent`（复用宿主 ssh-agent 与 `~/.ssh` 默认密钥）、
  `keyfile`（默认 `$DSH_HOME/ssh-remote/ssh_key`，支持口令）、
  `password`（`password` / `passwordEnv`，经一次性 askpass 助手传递，不进 argv、不进日志）。
- 服务器清单 `$DSH_HOME/ssh-remote/servers.json`；每次调用重读，改动即时生效（无需重启）。
  也可在组合行 `config.servers` 内联定义，两处按 id 合并、文件优先。
- `proxyJump`、独立 `known_hosts`（不污染 `~/.ssh`）、`connectTimeoutSec` / `timeoutSec`、
  stdout/stderr 字节截断、`exec.signal` 取消。
- 零运行时依赖（只用 `node:` 内置模块）：可从任意锚点加载，跨 DSH 安装与小版本兼容。
- `scripts/smoke.mjs` 离线自测：用宿主自己的 JSON-Schema 校验器验证全部工具定义，
  并覆盖「配置缺失 / 配置损坏 / 连不通 / 缺私钥 / 缺密码 / 未知服务器」等失败路径。

### 已验证

- 真实服务器 `lxy@192.168.6.32`（OpenSSH 8.9p1，Ubuntu 22.04，kernel 6.8）：
  7 个工具全部通过，含 UTF-8 写入回读、64 KiB 上下传 `sha256` + `cmp` 校验、
  行区间读取、远端非零退出码、独立 known_hosts。
- 宿主进程重启、并切换到另一套安装（`0.1.2-rc.1` nvm → `0.2.2-rc.5` npx 缓存）后仍正常挂载。

### 已知限制（计划 1.1.0 处理）

- 超时目前以工具错误形式抛出（`timed out after Ns`），而不是返回 `timedOut: true` 的结果；
  并且只终止本机 ssh 客户端，**远端命令可能继续运行**。
- 远端命令恰好 `exit 255` 会被归类为传输层错误（ssh 自己也用 255 表示传输失败，无法从退出码区分）。
