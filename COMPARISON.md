# dsh-ssh-remote 与 flymysql/dsh-remote 对比

> 对比对象：本仓库 `dsh-ssh-remote` v1.5.0
> 对比基准：[flymysql/dsh-remote](https://github.com/flymysql/dsh-remote) v2.2.0（提交 `1212dd3`，MIT）
> 对比日期：2026-12-28 · DSH 运行时：0.4.0-rc.1
> 方法：静态代码走查（两侧源码逐文件阅读），未做端到端行为压测。
>
> v1.5.0 为本插件补上了安全围栏（见 §8.2），§8.2 与 §13 的结论据此更新。

---

## 0. 一句话结论

两个插件**解决的是同一个问题**（让 DSH 代理操作远程 SSH 主机），但处在**完全不同的抽象层**：

- **dsh-remote** 是「**远程工作台**」——把远端主机变成一个一等公民的工作区：有文件树、编辑器、Git 图、终端、IDE 三栏布局、共享记忆、Studio 多 Agent 协作、Unidock 跨 Agent 打包。
- **dsh-ssh-remote**（本插件）是「**远程访问工具集**」——给代理一组受控的 SSH 原语（7 个工具），外加一个轻量右边栏文件浏览器，用于快速目视远端并做少量读写。

它们**不是竞品**，而是**互补品**：dsh-remote 是完整的远程开发环境，dsh-ssh-remote 是随时可用的、零配置的应急/辅助通道。两者可同时安装（见 §9）。

---

## 1. 定位对照

| 维度 | dsh-remote v2.2.0 | dsh-ssh-remote v1.4.0（本插件） |
| --- | --- | --- |
| 一句话定位 | SSH 远程研发工作台 + 多 Agent 协作平台 | 给代理的 SSH 远程访问工具集 + 轻量文件浏览器 |
| 目标用户 | 需要在远程构建机上做完整开发的工程师 | 需要在远端探查/执行/取证，或快速读写少量文件的会话 |
| 核心心智 | 「这个工作区**就是**远端目录」 | 「这个会话**可以连**某台远端机器」 |
| 远端在架构中的位置 | **一等公民**：目录镜像（mirror）、工作区绑定、Git/终端/编辑器原生支持 | **外部资源**：通过 `server id` 显式寻址的独立目标 |
| 代理的工作目录 | 远端镜像映射后的本地路径，`cwd` 决定目标主机 | **始终是本地 cwd**，远端路径是工具参数里的字符串 |
| 发布形态 | npm 公开包 `dsh-remote@2`，有市场页、自动更新 | 本地 link 包（`private: true`），GitHub 私有仓库 |
| 许可证 | MIT | BSD-3-Clause |
| 维护形态 | 多人社区、issue 编号驱动、CI + 自动发布 + 覆盖率闸门 | 单人、9 次提交、无 CI |

---

## 2. 规模对照

| 指标 | dsh-remote | dsh-ssh-remote | 倍率 |
| --- | ---: | ---: | ---: |
| 注册给代理的工具数 | **29**（`rw_*`） | **7**（`ssh_*`） | 4.1× |
| 宿主半边 LOC | 47,488（不含 vendor） | 1,923（`lib/index.js` + `lib/ssh.js` + `lib/sandbox.js`） | 25× |
| 浏览器半边 LOC | 10,680（单文件 `lib/client.js`） | 918（单文件 `lib/client.js`） | 11.6× |
| 路由数 | **47**（`/dsh-remote/*`，16 个模块） | **9**（`/api/dsh-ssh-remote/*`，单文件） | 5.2× |
| 测试文件 | 358（`test/*.test.js`，62,133 行测试代码） | 4（`scripts/smoke*.mjs`，866 行） | 90× |
| 第三方依赖 | `ssh2`、`iconv-lite`、`schemastery`、`yaml` + vendored ssh2/jsdiff | **零运行时依赖** | — |
| 内嵌 vendor 代码 | 20,682 行（ssh2 2.0.0 + jsdiff 9.0.0） | 0 | — |
| 提交数 | 数千（社区） | 9 | — |
| 浏览器端 i18n | 631 键 × 2 语言（zh/en） | 0（硬编码中文 + apple-system 字体栈） | — |

---

## 3. 工具面对照

### 3.1 本插件的 7 个工具

全部在 `lib/index.js` 注册，`inject: ['tools']`，**注册在宿主平面**，因此同一 profile 的**每个会话**（含子代理）都能用。

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `ssh_status` | 显示配置文件位置与各服务器连通性/身份探测 | `probe` |
| `ssh_exec` | 远端执行命令，返回 stdout/stderr/退出码 | `command`, `cwd`, `timeoutSec`, `server` |
| `ssh_ls` | 列目录，返回结构化条目 | `path`, `server` |
| `ssh_read` | 读文件，可按行区间读 | `path`, `offset`, `limit`, `maxBytes` |
| `ssh_write` | 写文件（内容走 stdin） | `path`, `content`, `append`, `createParents` |
| `ssh_upload` | SCP 上传本地文件/目录 | `localPath`, `remotePath` |
| `ssh_download` | SCP 下载远端文件/目录 | `remotePath`, `localPath` |

### 3.2 dsh-remote 的 29 个工具

全部定义在 `lib/main.js:2609–4338` 的**单个数组字面量**里，`lib/main.js:4340–4342` 一循环注册。按职能分五组：

| 组 | 工具 | 说明 |
| --- | --- | --- |
| 连接与拓扑 | `rw_connect` `rw_disconnect` `rw_machines` `rw_info` `rw_environment` `rw_pick_workspace` | 建连/登记机器/看当前会话绑定/切换执行后端/挑远端目录 |
| 文件 | `rw_list_dir` `rw_stat` `rw_read_file` `rw_write_file` `rw_edit` `rw_append` `rw_mkdir` `rw_remove` `rw_move` | SFTP 协议层操作（不依赖 POSIX shell） |
| 执行与检索 | `rw_exec` `rw_search` `rw_studio` `rw_dsh_install` | 远端命令、递归搜索、Studio 手动工具、装 DSH CLI |
| 传输与同步 | `rw_sync` `rw_push` `rw_upload` `rw_download` `rw_forward` | 镜像双向同步、单文件传输、端口转发 |
| 记忆 | `rw_memory_write` `rw_memory_search` `rw_memory_list` `rw_memory_export` `rw_memory_peer` | 跨会话/跨机器共享记忆 hub |

### 3.3 能力差集

**dsh-remote 有、本插件没有：**

- 连接生命周期管理（`rw_connect`/`rw_disconnect`）、机器注册表（`rw_machines`）
- 远端目录**创建/删除/移动**（`rw_mkdir`/`rw_remove`/`rw_move`）——本插件仅有面板上的 mkdir/删除按钮，**没有对应的代理工具**
- 远端**递归搜索**（`rw_search`）
- 文件**原地编辑**（`rw_edit`/`rw_append`）与 **diff 展示**
- **端口转发**（`rw_forward`）
- **镜像双向同步**（`rw_sync`/`rw_push`，三方冲突感知）
- **共享记忆**（5 个 `rw_memory_*`）
- **执行后端切换**（`rw_environment`：官方 SSH Environment vs 插件 SSH）
- **Studio 多 Agent 协作**（`rw_studio`：handoff、dispatch、任务图、容器运行时）

**本插件有、dsh-remote 没有：**

- 工具前缀 `ssh_*` 与 `rw_*` **不冲突**，可同时注册
- `ssh_exec` 的**超时语义明确**：`timedOut: true` + `exitCode: 124`，不抛异常；远端 `exit 255` 原样返回
- **零依赖、零 vendor**：不引入 ssh2，宿主上不产生额外供应链面
- 面板级**服务器选择器**可直接切换当前会话的目标主机（本插件的差异化交互）

### 3.4 工具暴露策略差异（重要）

dsh-remote 有**按会话类型裁剪工具集**的机制（`config.localTools`，默认 `bootstrap`）：

- 本地会话（cwd 不在任何镜像内）**只暴露** `rw_machines`/`rw_connect`/`rw_pick_workspace`
- 远程会话暴露全部 29 个
- 官方后端模式下**只暴露** `rw_environment`

本插件**不做裁剪**：7 个工具在所有会话里恒定可见（`ssh_status` 可作为「本会话没有远端上下文」的探针）。

---

## 4. 目标绑定模型对照（最本质的差异）

这是两个插件在架构上分叉的地方。

### 4.1 dsh-remote：镜像即绑定记录

```
用户在工作区创建弹窗里选「主机 + 远端目录」
        ↓
服务端创建本地镜像 $DSH_HOME/remote-workspaces/<host>-<user>-<port>/<name>/
   并写入 .dsh-remote-meta.json（host/port/username/alias/remotePath）
        ↓
DSH 把这个本地镜像路径作为工作区 → 会话 cwd 落在镜像里
        ↓
每次工具调用：bindingFor(exec) 读 exec.agent.session.header.cwd
        ↓
resolveMirror(cwd) 扫描所有镜像的 meta，取最深匹配 → 得到 {机器, 远端根, 镜像目录}
```

要点：

- **cwd 是唯一权威**。代理不需要指明目标，路径天然绑定。
- `requireBinding()`（`lib/main.js:2098`）在本地会话**明确拒绝执行**，而不是「回落到当前机器」——这是刻意设计的 fail-loud（防止命令打到错误的机器）。
- 每台机器有**独立连接池**，池键 = `user@host:port` **加上 `~/.ssh/config` 别名**（别名可经不同跳板指向同一地址，不能共享池）。
- `~/.ssh/config` 是连接四字段的**唯一来源**；机器记录里的副本只做兜底。

### 4.2 本插件：显式 server id + 浏览器端记忆

```
用户在右边栏面板的下拉框里选一台服务器
        ↓
选择记进浏览器 localStorage，作用域链：
   workspace:<workspaceId> → cwd:<cwd> → session:<sessionId>
        ↓
代理调用工具时必须显式带 server 参数（或落到 servers.json 的 default）
```

要点：

- **不改变会话 cwd**。会话始终在本地，代理的「工作目录」与远端无关。
- 作用域解析在**浏览器端**（`lib/client.js:171-175`），靠 `useWorkspaces().items[].sessionIds` 反查工作区，靠 `useSessions().byId[].cwd` 兜底。
- `servers.json` 的 `default` 只是**最后兜底**，优先级最低。
- 好处：**不同工作区可以用不同服务器**，且互不干扰；坏处：**代理侧没有强绑定**，若调用方不传 `server` 就可能落到 `default` 机器上。

### 4.3 对比小结

| | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 目标来源 | 会话 cwd → 镜像 meta | 工具参数 `server` → `servers.json` |
| 谁决定目标 | 宿主强制，代理无法选错 | 代理显式指定，可传错 |
| 本地会话行为 | 拒绝远端操作（fail-loud） | 照常可用（代理主动调用） |
| 多机并行 | 天然支持（每工作区一镜像） | 支持（面板按作用域记忆） |
| 代理心智负担 | 低（路径即目标） | 中（需知道 server id） |

> 这不是简单的优劣。dsh-remote 的模型要求「先建工作区」，门槛高但绝不会打错机器；本插件的模型「拿到 id 就能用」，门槛低但把「选对目标」的责任交给了调用方。

---

## 5. 传输层对照

| 维度 | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 默认传输 | **进程内 ssh2**（vendored 2.0.0） | **spawn 系统 `ssh`/`scp` 二进制** |
| 备选传输 | `backend: openssh` → 调本机 `ssh`，支持 GSSAPI/Kerberos、ProxyCommand、PKCS11、Match | 无（本就是 OpenSSH） |
| SFTP | 有，独立 SFTP 通道（两个后端共用一个 promisified surface） | 无（文件走 shell / scp） |
| 连接池 | 有：每身份一个长连接，keepalive 15s×3，TOFU 校验 | **无**：每次调用起一个新 ssh 进程 |
| 持久 shell | 有（交互通道 + Windows 持久 PowerShell runspace） | 无 |
| 跨平台远端 | 文件层走 SFTP → Linux/macOS/**Windows** 都能用 | 依赖 POSIX shell + `ssh`/`scp` → **基本只支持 POSIX** |
| 命令执行 | `rw_exec` 支持 pty/env/后台任务/超时提升 | `ssh_exec` 单命令 + `cwd` + `timeoutSec` |
| 远端目录探测 | 自动探测平台，Windows 自动定位 Git Bash | 无（依赖远端有 POSIX shell） |

**取舍**：本插件 spawn 系统 OpenSSH 的做法有一个明显优势——**继承用户全部 SSH 生态**（`~/.ssh/config`、ProxyJump、GSSAPI、agent 转发、MFA），代价是**每条命令一次 TCP+认证往返**，且无法用 SFTP 拿结构化元数据。

dsh-remote 选择进程内 ssh2 是为了连接池与 SFTP，代价是必须自己实现 `~/.ssh/config` 解析（`lib/sshconfig.js` 944 行）、TOFU host key、键盘交互式认证——这是一个**重新实现 OpenSSH** 的成本。

---

## 6. 认证与凭据对照

| 维度 | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 支持的认证 | 密码、私钥（可带 passphrase）、ssh-agent、keyboard-interactive/OTP | `agent`、`keyfile`、`password`（三种，写在配置里） |
| 密码如何交给远端 | native 后端在协议层回答；openssh 后端走 `SSH_ASKPASS` + `SSH_ASKPASS_REQUIRE=force`（**绝不进 argv**） | 同上（`lib/ssh.js` 的 askpass 临时助手） |
| 密码存储 | **系统钥匙串**：macOS `security` / Windows **DPAPI** / Linux `secret-tool`；失败时默认 `credentialFallback: refuse`（**宁可不存也不落明文**） | **只存环境变量名**（`passwordEnv`），明文永不进 `servers.json` |
| 私钥 | `privateKeyPath`（路径引用），插件**从不打开密钥材料** | `identityFile`（路径引用），同样不打开密钥 |
| Host key | TOFU `known_hosts.json`，模式 `accept-new`/`verify`/`off`；openssh 后端改用用户自己的 `~/.ssh/known_hosts` | 自己维护 `$DSH_HOME/ssh-remote/known_hosts`，**不污染 `~/.ssh`** |
| 审计 | `audit.log` 追加记录已执行命令 | 无 |

**共同点**：两者都坚持「密码/私钥不落盘明文、不进 argv」。这是**同一条正确的设计线**。

---

## 7. 客户端 UI 对照

### 7.1 共同点（很关键）

- **都是零构建插件**：浏览器半边是单文件 classic script，通过 `window.__ModuleLoader__.load({ id, factory(require) {...} })` 注册，**没有打包器、没有 JSX、没有转译**。
- **都用宿主的 React**（`require('react')`），不自带 React。
- **都只住右边栏**：都注册进**同一个** slot `sidebar.right.pane.tab`。
  - 本插件：key = `ssh-remote`
  - dsh-remote：key = `dsh-remote/explorer`、`dsh-remote/file`、`dsh-remote/changes`、`dsh-remote/welcome`、`dsh-remote/remote-link`
  - **key 不冲突 → 可同时安装，右边栏并排出现多个 tab。**
- **都用宿主 CSS 变量**（`--dsw-alias-*`）适配主题。
- **都在会话头部挂一个入口**（`conversation.session.header.utilities`）。

### 7.2 UI 面积对照

| 能力 | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 右栏 tab 数 | 5 | 1 |
| 注册的 slot 名 | 9（另有 `settings.section`、`shell.overlay`、`tool.call.toolview`、`conversation.chat.turnTail`、`sidebar.session.row.*`） | 3（`sidebar.right.pane.tab`、`conversation.session.header.utilities`、自身 tab type） |
| 文件树 | 有（远程/本地，展开状态持久化，worktree 切换） | 有（20 KB 预览，↑/⟳ 按钮） |
| 代码编辑器 | 有（`<textarea>` + Shiki 高亮叠加层，行号、查找、跳转、CRLF 保留） | **无**（只读预览） |
| 递归搜索 | 有（名称/内容、进度、可中断、忽略项） | **无** |
| Git 面板 | 有（worktree、暂存/未暂存 diff、提交图 lane、提交历史、逐文件 diff） | **无** |
| 终端 | 有（宿主 PTY + HTTP 轮询，非 WebSocket） | **无** |
| 目录选择弹窗 | 有（本机/远程双页签、~1250 行） | **无**（手动输入路径） |
| 设置页 | 有（~1535 行：主机列表、凭据编辑器、`~/.ssh/config` 编辑器、端口转发、审计日志、自更新） | **无独立设置页**（面板内嵌 `ServerForm`） |
| IDE 三栏布局 | 有（`shell.overlay`，重排宿主 DOM，栏宽可拖拽并记忆） | **无** |
| 端口转发 | 有 | **无** |
| 共享记忆 | 有（写入/检索/导出/对端同步） | **无** |
| 资源指标 | 有（CPU/内存/磁盘/GPU 采样 + SVG 曲线） | **无** |
| AI 工作记录 | 有（影响/测试/性能/资源/交付物/架构 6 个视图） | **无** |
| 冲突检测 | 有（mtime + revision 双令牌乐观锁，草稿保留） | **无**（写入即覆盖） |
| i18n | 631 键 × zh/en，接宿主 locale 服务 | **无**（硬编码中文） |

### 7.3 本插件面板的实际能力

一个右栏 tab，20 KB 文件预览，支持：选服务器、↑ 上级目录、⟳ 刷新、＋新建文件夹、⇧上传、行内 ⤓下载/✕删除、内联服务器表单（新增/编辑主机）。

**定位**是「看一眼远端有什么，抓一个文件下来」，不是编辑器。

---

## 8. 宿主 API 与安全模型对照

### 8.1 路由

| | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 基准路径 | `/dsh-remote/*`（同时注册到 `webServer` 与 `connection.fetch` 的 `/api/dsh-remote/*`） | `/api/dsh-ssh-remote/*`（**仅 `connection.fetch`，已认证**） |
| 路由数 | 47 | 9 |
| 认证 | 每条路由包一层 `guardRoute()`：优先 `connection.admit`，否则 `requestRejection`，再否则**失败关闭的兜底围栏**（拒绝跨站 `Sec-Fetch-Site`、不匹配 `Origin`、非 loopback `Host`） | 依赖宿主 `connection.fetch` 通道本身（**未注册未认证的 `webServer` 路由**） |
| 传输 | 双注册（webServer 供本地工具/TUI，connection 供浏览器） | 单注册 |
| WebSocket | **无**（终端刻意用轮询） | 无 |

### 8.2 安全围栏

| 能力 | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 远端路径围栏 | **有**：`lib/remote-sandbox.js`，模式 `read-only`/`workspace-write`/`danger-full-access`，操作分类 `read/write/exec/tunnel/connect`；`workspace-write` 把远端写入限制在工作区根内；拒绝时返回官方形状 `[sandbox: mode] …` + `err.code='FS_SANDBOX_DENIED'` | **有（v1.5.0 起）**：`lib/sandbox.js`，同样的三种模式；`read-only` 拒绝 exec 与所有写入，`workspace-write` 把远端写入限制在服务器的 `root`（默认远端登录家目录）内；拒绝时抛 `code='FS_SANDBOX_DENIED'` |
| 围栏强度声明 | 源码注释明确写「**这是遏制不是安全边界**」——路径按**词法**比较，符号链接与 TOCTOU 可逃逸；一旦 bash 跑起来，`cd` 到哪都行 | 同样声明为**遏制而非安全边界**（`lib/sandbox.js` 头部注释） |
| 本地路径围栏 | 有（`lib/local-workspace.js` realpath 祖先检查、拒绝符号链接；下载目标必须留在镜像内） | **有（v1.5.0 起）**：`ssh_download` 的本地落盘路径限制在会话的 workspace 根内 |
| 凭据红线扫描 | 有（写入共享记忆前扫描密钥） | 无（无共享记忆） |
| 审计日志 | 有 | 无 |
| 主机指纹策略 | `accept-new`/`verify`/`off` | 固定 TOFU（自建 `known_hosts`） |

> **v1.5.0 已补上这一环。** 此前代理可以传任意 `path` 去写远端任意位置、`ssh_exec` 更可以执行任意命令，且没有任何模式开关可以限制。现在围栏跟随会话的沙箱策略，详见 [README 的「安全围栏」](./README.md#安全围栏)。
> 剩余差距：dsh-remote 还有凭据红线扫描、审计日志与 `tunnel`/`connect` 操作分类，本插件尚无。

### 8.3 容量上限对照

| | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 上传 | 受 `maxFileBytes`（默认 50 MiB）约束 | **5 MiB**（`MAX_UPLOAD_BYTES`） |
| 下载 | 受 `maxFileBytes` 约束 | **8 MiB**（`MAX_DOWNLOAD_BYTES`） |
| 命令输出 | `maxOutputChars` 默认 200,000 | 256 KiB（`MAX_STDOUT_BYTES`） |
| 单文件读取 | `maxLines` + 编码支持 | 1 MiB（`maxBytes`） |

---

## 9. 配置与存储对照

| | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| 根目录 | `$DSH_HOME/remote-workspaces/` | `$DSH_HOME/ssh-remote/` |
| 主机清单 | `machines.json`（原子写、0600、损坏隔离、并发冲突 409） | `servers.json`（**每次调用重读，改完即生效**） |
| 凭据 | `.secrets/<id>.bin`（DPAPI） | 只存 `passwordEnv` 名字 |
| 主机密钥 | `known_hosts.json`（TOFU） | `known_hosts`（自建） |
| 密钥对 | 引用用户 `~/.ssh` | 自带 `ssh_key` / `ssh_key.pub`（**不污染 `~/.ssh`**） |
| 镜像 | `<host>-<user>-<port>/<name>/` + meta + sync-state | **无镜像** |
| 端口转发 | `forwards.json` | 无 |
| 审计 | `audit.log` | 无 |
| 记忆 hub | `$DSH_HOME/remote-memory/`（每条一个 md + YAML frontmatter，追加不可变） | 无 |
| 浏览器存储 | `dsh-remote.server-colors.v1`、`dsh-remote.ide-layout.v1`、`dsh-remote.ide-toggle-visible`、`dsh-remote.fwd-auto-notice-*` | `dsh-ssh-remote.v1.<scope>`（workspace/cwd/session 三级作用域） |
| 浏览器是否存「工作区→主机」映射 | **不存**（在服务端镜像注册表里） | **存**（localStorage） |
| 配置项数 | ~60（`Config` schema） | ~10 |

---

## 10. 工程化对照

| 能力 | dsh-remote | dsh-ssh-remote |
| --- | --- | --- |
| CI | 6 个 workflow（ci/release/agent-acceptance/cli-release/nightly/pages-data），含**覆盖率闸门**（union ≥70%、单文件 ≥60%）、vendor 可复现性校验、静态闸门 `check.mjs` | **无** |
| 测试 | 358 文件 / 62,133 行；`node --test`，含真实 SSH 集成（`it-openssh-real.test.js`）、playwright 浏览器 e2e 13 个脚本 | 3 个 smoke 脚本（工具 schema、API 路由+真实服务器语义、客户端渲染与作用域读写） |
| 浏览器端测试 | 有（`test/harness/render.js` 挂载客户端，断言每个 slot 可渲染且不漏 i18n 原始键） | 有（`scripts/client-smoke.mjs`，但覆盖面窄） |
| 发布 | npm 公开包 + sigstore provenance + GitHub Release + **插件内自更新器**（1477 行，支持热切换与回滚） | 手动 git push + tag |
| 版本号 | 2.2.0（npm 市场分 major 通道 `dsh-remote@2`） | 1.4.0（tag v1.0.0–v1.4.0） |
| 文档 | 中英 README + 20+ 篇设计/排障/迁移文档 + 主页站 + 用量统计 | 中英 README + CHANGELOG |
| DSH 版本约束 | 显式 `engines.dsh` 覆盖 rc.1–rc.5 与 0.4.0-alpha.1 | **无 `engines.dsh`**（未声明兼容性） |

---

## 11. 相同点小结

1. **零构建插件形态**：单文件 classic script + `window.__ModuleLoader__`，宿主 React，无打包器。
2. **只住右边栏**，且注册进**同一个** `sidebar.right.pane.tab` slot。
3. **用宿主 CSS 变量**做主题适配（`--dsw-alias-*`）。
4. **都把「远端」建模成显式可选的目标**，而非隐式接管本地路径。
5. **凭据纪律一致**：密码/私钥不落盘明文、不进 argv，用 askpass 桥接。
6. **都遵守 DSH 的工具 Schema 子集**（不使用不被支持的 `required: true` 内嵌写法）。
7. **都靠 spawn/协议层与远端交互**，不要求远端装 DSH（`rw_dsh_install` 是可选闭环，本插件完全没有）。
8. **都不改动 DSH 官方代码**，纯插件实现。

---

## 12. 差异小结（三句话）

1. **面积**：dsh-remote 覆盖完整远程研发工作台（29 工具 / 47 路由 / 49 个 UI 组件），本插件覆盖 SSH 原语子集（7 工具 / 9 路由 / 1 个面板）。
2. **绑定**：dsh-remote 用**镜像 + cwd** 让目标不可选错；本插件用**显式 server id + 浏览器记忆**保持零门槛，但把选错目标的责任交给调用方。
3. **成熟度**：dsh-remote 有 CI、覆盖率闸门、真实集成测试、自动发布与 358 个测试文件；本插件只有 4 个 smoke 脚本、无 CI。

---

## 13. 对本插件的借鉴建议（按性价比排序）

> 仅为分析结论。**第 1、2 项已在 v1.5.0 实施**（见 §8.2），其余是否采纳由维护者决定。

### P0——安全与正确性

| # | 建议 | 依据 |
| --- | --- | --- |
| 1 | ~~**加远端路径围栏**~~ **✅ v1.5.0 已实施**：`read-only`/`workspace-write`/`danger-full-access` 三模式，接宿主的 `ctx.sandboxPolicy`，拒绝时返回 `[sandbox: mode] …` + `err.code='FS_SANDBOX_DENIED'` | dsh-remote `lib/remote-sandbox.js` |
| 2 | ~~**加 `exec` 围栏开关**~~ **✅ v1.5.0 已实施**：`read-only` 模式下 `ssh_exec` 被拒绝 | 同上 |
| 3 | 补 `ssh_mkdir` / `ssh_remove` / `ssh_move` 三个**代理工具**（面板已有按钮，代理没有） | dsh-remote 工具表 |
| 4 | 补 `ssh_search`（远端递归搜索） | 同上 |
| 5 | `ssh_write` 加 **mtime/revision 乐观锁**，避免覆盖他人的并发修改 | `lib/remote-write.js` |
| 6 | 声明 `engines.dsh` 版本区间 | dsh-remote `package.json` |

### P1——能力对齐

| # | 建议 | 依据 |
| --- | --- | --- |
| 7 | `ssh_exec` 支持 `run_in_background` + 任务查询（对齐 DSH 的 job 模型） | `rw_exec` |
| 8 | 加 `ssh_forward`（端口转发） | `rw_forward` |
| 9 | 客户端引入 i18n 字典（哪怕先 zh/en 两份） | `lib/client.js:119-1511` |
| 10 | 支持 `~/.ssh/config` 作为主机来源（读取 `Host` 块），降低配置成本 | `lib/sshconfig.js` |
| 11 | 扩大上传/下载上限（当前 5/8 MiB 偏小），或做成可配置 | `MAX_UPLOAD_BYTES` |
| 12 | 支持远端 Windows（探测 Git Bash） | `lib/detect-platform.js` |

### P2——工程化

| # | 建议 | 依据 |
| --- | --- | --- |
| 13 | 加 CI（`node --check` + 三个 smoke + 覆盖率） | `.github/workflows/ci.yml` |
| 14 | 补真实服务器集成测试（`it-openssh-real` 模式） | `test/it-openssh-real.test.js` |
| 15 | 加审计日志（记录已执行的远端命令） | `lib/audit.js` |
| 16 | 上 npm 公开包，走 sigstore provenance 发布 | `PUBLISH.md` |

---

## 14. 共存建议

两个插件**技术上可同时安装**：

- 工具名不冲突（`ssh_*` vs `rw_*`）
- 右栏 tab key 不冲突（`ssh-remote` vs `dsh-remote/*`）
- 各自独立维护自己的 `known_hosts` 与密钥，不互相污染

**但语义上会打架**：dsh-remote 的工作区绑定是 cwd→镜像，dsh-ssh-remote 的 server 选择是参数→servers.json。在一个 dsh-remote 远程工作区会话里，代理可能同时用两套工具访问同一台机器的不同路径。

**建议**：如果主要诉求是完整远程开发，直接用 dsh-remote；如果诉求是「在任意会话里快速访问某台机器做取证/临时读写」，保留本插件作为轻量补充。**不建议把本插件发展成 dsh-remote 的竞品**——那个赛道的人力投入（358 个测试文件、CI、覆盖率闸门、社区）不是一个小型插件能对上的。

---

## 附：本次对比的数据出处

| 结论 | 出处 |
| --- | --- |
| 29 个 `rw_*` 工具及参数 | `lib/main.js:2609–4338`，注册于 `:4340–4342` |
| 47 条路由 | `lib/http-transport.js:251–331`，`lib/routes-*.js` |
| cwd→镜像绑定 | `lib/binding.js:62–105`、`lib/main.js:2051–2119` |
| 远端沙箱 | `lib/remote-sandbox.js:1–193` |
| 凭据后端 | `lib/credential.js:160–183` |
| 客户端 5 个 tab / 9 个 slot | `lib/client.js:8111–8125`、`lib/client.js:10624–10670` |
| 客户端 10680 行、49 个组件 | `lib/client.js` 全文统计 |
| 本插件 7 工具 / 9 路由 | `lib/index.js:676–1178`、`lib/index.js:1237–1336` |
| 本插件右栏 tab 注册 | `lib/client.js:888–907` |
| 本插件作用域链 | `lib/client.js:171–175` |
| 本插件路径围栏 | `lib/sandbox.js` 全文（模式解析、词法包含判断、拒绝消息形状） |
