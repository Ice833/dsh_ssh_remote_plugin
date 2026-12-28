# dsh-ssh-remote

让 DeepSeek Harness 通过 **系统 OpenSSH 客户端**访问远程服务器：执行命令、列目录、读写文件、上下传文件。

这是一个 **宿主平面的 Cordis 插件**（host-plane row）。它把自己注册进 `tools` 注册表，所以同一 profile 里的**每个会话**都能用这组工具，包括子代理。

```
$DSH_HOME/
├── local-plugins/dsh-ssh-remote/     # 插件包本体（这个目录）
│   ├── lib/index.js                  # 7 个 ssh_* 工具的注册与实现
│   ├── lib/ssh.js                    # 进程 / ssh / scp 机制（零依赖）
│   ├── lib/client.js                 # 右边栏文件浏览器（浏览器半边，无需构建）
│   └── servers.example.json
├── ssh-remote/
│   ├── servers.json                  # 服务器清单（每次调用都重读，改完即生效）
│   ├── ssh_key / ssh_key.pub         # 插件自带的密钥对（仅本用户可读）
│   └── known_hosts                   # 插件自己的 host key 库，不污染 ~/.ssh
└── profiles/web/
    ├── cordis.patch.yml              # 这里插入了 id: ssh-remote 这一行
    ├── package.json                  # dependencies: "dsh-ssh-remote": "link:..."
    └── node_modules/dsh-ssh-remote -> ../../local-plugins/dsh-ssh-remote
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `ssh_status` | 显示解析到的配置文件和每个服务器的连通性/身份探测结果（排查第一步） |
| `ssh_exec` | 远端执行一条命令，返回 stdout / stderr / 退出码；也支持 `cwd`、`timeoutSec` |
| `ssh_ls` | 列目录，返回结构化条目（name / type / size / mode / mtime） |
| `ssh_read` | 读文件；可按 `offset`/`limit` 读行区间，总是报告文件总字节数 |
| `ssh_write` | 写文件（内容走 stdin，不落临时文件）；支持 `append`、`createParents` |
| `ssh_upload` | SCP 上传本地文件/目录，自动创建远端父目录 |
| `ssh_download` | SCP 下载远端文件/目录，自动创建本地父目录 |

远端命令的非零退出码是**正常结果**（看 `exitCode`）；只有传输层/认证失败才报错。

## 配置

编辑 `$DSH_HOME/ssh-remote/servers.json`（**每次调用都重新读取，改完立刻生效，不必重启**）：

```json
{
  "default": "prod",
  "servers": {
    "prod": {
      "host": "203.0.113.10",
      "port": 22,
      "user": "root",
      "auth": "keyfile",
      "root": "/srv/app"
    },
    "db": {
      "host": "10.0.0.7",
      "user": "deploy",
      "auth": "password",
      "passwordEnv": "SSH_PASSWORD_DB"
    },
    "legacy": {
      "host": "192.0.2.9",
      "user": "ops",
      "auth": "agent",
      "proxyJump": "bastion.example.com"
    }
  }
}
```

`auth` 三种取值：

- **`agent`**（默认）— 用 DSH 宿主进程的 ssh-agent 与 `~/.ssh` 里的默认密钥，`BatchMode=yes`。已有免密登录就直接用这个。
- **`keyfile`** — 显式指定私钥（默认 `$DSH_HOME/ssh-remote/ssh_key`）。可带 `passphrase` / `passphraseEnv`，密码通过一次性 askpass 助手喂给 ssh，不出现在任何命令行参数里。
- **`password`** — 密码登录，需要 `password`（不推荐，会落盘）或 `passwordEnv`（推荐，指向 DSH 宿主进程的环境变量）。

其余字段：`connectTimeoutSec`（默认 10）、`timeoutSec`（单命令默认 60）、`hostKeyPolicy`（`accept-new`｜`strict`｜`off`）、`knownHostsFile`、`proxyJump`、`extraSshArgs`（字符串数组，原样追加给 ssh/scp）。

`root` 是该服务器的**可写根目录**（必须是绝对路径），安全围栏用它限制远端写入范围；留空则默认取**远端登录家目录**。见下一节。

也可以干脆把这组定义写进组合行，不落 JSON 文件：

```yaml
- insert:
    - id: ssh-remote
      name: dsh-ssh-remote
      config:
        dataDir: ''            # 默认 $DSH_HOME/ssh-remote
        defaultServer: prod
        servers:
          - id: prod
            host: 203.0.113.10
            user: root
            auth: keyfile
```

行内定义与 JSON 文件按 **id 合并，JSON 文件覆盖行内**；`default` 缺省时若只有一个服务器就用它。

## 安全围栏

会话的沙箱策略（`ctx.sandboxPolicy`）管的是**本机**上的副作用；远端是另一台机器，策略本身够不到它。
没有围栏时，一个只读会话照样能改远端文件、跑远端命令。本插件把会话解析出的模式应用到每一个远端副作用上。

行配置 `sandbox`（默认 `inherit`）：

| 取值 | 含义 |
| --- | --- |
| `inherit` | 跟随会话解析出的沙箱模式（**默认**） |
| `off` | 关闭围栏，等同 1.4.x 的行为 |
| `read-only` / `workspace-write` / `danger-full-access` | 强制指定模式，不看会话当前模式 |

各模式下的行为：

| 操作 | `read-only` | `workspace-write` | `danger-full-access` |
| --- | --- | --- | --- |
| `ssh_ls` / `ssh_read` / `ssh_status` | 允许 | 允许 | 允许 |
| `ssh_exec` | **拒绝** | 允许 | 允许 |
| `ssh_write` / `ssh_upload`（远端写入） | **拒绝** | 限制在服务器的 `root`（默认远端登录家目录）内 | 允许 |
| `ssh_download`（本地落盘） | **拒绝** | 限制在会话的 workspace 根目录内 | 允许 |

拒绝时抛出的错误带 `code: FS_SANDBOX_DENIED`，消息形如
`[sandbox: remote access denied under read-only mode]`；`ssh_status` 会报告当前模式与每台服务器的可写根目录。

**边界**：围栏是**遏制**，不是安全边界。远端路径按**词法**比较——符号链接与 TOCTOU 仍可能逃逸；
一旦 `ssh_exec` 跑起 shell，`cd` 可达任意位置。硬边界要放在远端一侧（受限账号、容器、只读挂载）。
围栏只作用于**代理工具**；右边栏面板是直接的人机界面，不受会话模型权限约束。

## 验证

1. `ssh_status` → 确认读到的文件路径与默认服务器；
2. 把 `$DSH_HOME/ssh-remote/ssh_key.pub` 追加到目标机 `~user/.ssh/authorized_keys`（`auth: keyfile` 时）；
3. 再跑一次 `ssh_status`，`ok: true` 并显示 `whoami@hostname`；
4. `ssh_exec({ command: 'uname -a' })`。

## 安全

- 私钥 `0600`、数据目录 `0700`、`known_hosts` 独立于 `~/.ssh`：插件不读写、也不修改用户自己的 SSH 目录。
- 密码/口令只经一次性 askpass 临时脚本（`0700`，用完即删）传递，不进 argv、不进日志；能用 `passwordEnv` 就别写明文。
- 插件不经过 bash 工具，因此 `cc-safety-net` 之类的命令层拦截**不**覆盖它——这是给代理的真实远程能力，按「等同于宿主 shell 访问」对待。想收敛权限就用服务器侧的受限账号。

## 会话标题栏入口 + 右侧栏面板

`lib/client.js` 是浏览器半边：它在**每个会话的标题栏工具区**放一个 SSH 图标按钮
（`conversation.session.header.utilities`，`order: 10`），点击打开该会话的右侧栏
「SSH 远程文件」标签（`sidebarRightTabs` 注册 `ssh-remote` 类型 + `sidebar.right.pane.tab` 正文）。

右侧栏是**每会话一个停靠面**，正好是「这个工作区连哪台服务器」的作用域。

### 服务器记忆（工作区优先）

选择服务器时按以下顺序取，写回第一个可用的作用域：

1. **工作区**：`localStorage['dsh-ssh-remote.v1.workspace:<workspaceId>']`
   （用 `useWorkspaces()` 的 `WorkspaceView.sessionIds` 精确定位当前会话所属工作区）；
2. 会话的工作目录：`...v1.cwd:<cwd>`（取不到 workspaceId 时的回退，`useSessions()` 的 `SessionSummary.cwd`）；
3. 会话本身：`...v1.session:<sessionId>`。

因此同一工作区的会话共享一台服务器（新会话自动沿用），不同工作区各自独立；`servers.json` 的
`default` 只在完全没有记忆时兜底。

### 面板操作

| 操作 | 说明 |
| --- | --- |
| 目录导航 | 点目录进入；`↑` 上级；`⟳` 刷新；路径行显示解析后的绝对路径 |
| 预览 | 点文件读前 20 KB；预览条自带下载与关闭 |
| 下载 | 行内 `⤓` 或预览条 `⤓`：宿主读回文件（≤8 MiB）并以 base64 返回，浏览器落盘 |
| 上传 | 工具栏 `⇧ 上传`：可选多个文件（单个 ≤5 MiB），base64 经鉴权路由写到当前目录 |
| 新建文件夹 | 工具栏 `＋ 新建文件夹`，输入名字后 `mkdir -p` |
| 删除 | 行内 `✕`：文件 `rm -f`，目录 `rm -rf`，执行前浏览器 `confirm` |
| 添加服务器 | 标题栏 `＋`：内联表单（标识/主机/端口/用户/认证），保存即写入 `servers.json`（0600，原子替换） |

> 上传/下载上限写在 `lib/index.js`（`MAX_UPLOAD_BYTES` / `MAX_DOWNLOAD_BYTES`）与 `lib/client.js`
> （`MAX_UPLOAD_BYTES`）里，需要更大就一起调。

字体：中英文统一 `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC",
"Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`；仅目录字形与文件预览保留等宽。

### 数据通道

浏览器**不直接说 SSH**，而是走宿主注册在 **`ctx.connection.fetch`** 共享 `/api` 通道上的路由
（沿用 Connection 的浏览器鉴权与 Host/Origin 校验）：

| 路由（均 POST） | 请求体 | 返回 |
| --- | --- | --- |
| `/api/dsh-ssh-remote/servers` | `{}` | 服务器清单（不含凭据）、默认服务器、配置文件路径与解析错误 |
| `/api/dsh-ssh-remote/ls` | `{ server?, path? }` | `{ server, host, path, entries[] }` |
| `/api/dsh-ssh-remote/read` | `{ server?, path, offset?, limit?, maxBytes? }` | `{ content, bytes, truncated, lineRange }` |
| `/api/dsh-ssh-remote/write` | `{ server?, path, content, append?, createParents? }` | `{ bytes, appended }` |
| `/api/dsh-ssh-remote/upload` | `{ server?, path, contentBase64 }` | `{ bytes }` |
| `/api/dsh-ssh-remote/download` | `{ server?, path, maxBytes? }` | `{ base64, bytes, truncated }` |
| `/api/dsh-ssh-remote/mkdir` | `{ server?, path }` | `{ path }` |
| `/api/dsh-ssh-remote/remove` | `{ server?, path, recursive? }` | `{ path, recursive }` |
| `/api/dsh-ssh-remote/config` | `{ id, host, port?, user?, auth?, identityFile?, passwordEnv?, setDefault? }` | 重写后的服务器清单 |

响应统一 `{ ok: true, value }` / `{ ok: false, error }`，失败也走 HTTP 200，便于前端直接展示原因。

### 远程命令语义（宿主工具）

- **退出码是数据**：`ssh` 自己用 255 表示传输失败，因此 `ssh_exec` 把命令放进子 shell 执行，并在其后
  打印哨兵 `__DSH_SSH_EXIT__<code>`；命令自身 `exit 255` 会如实返回 `exitCode: 255`，
  只有“哨兵缺失 + 退出码 255”才判定为传输层错误。
- **超时是结果**：`timeoutSec` 到点返回 `{ timedOut: true, exitCode: 124 }`，不再抛错；本机 `ssh`
  被杀，远端进程可能继续运行（渲染文本会提示）。
- **cwd 失败**返回 `exitCode: 97` 并把原因写到 stderr。

验证脚本（都不需要浏览器）：

```bash
node scripts/smoke.mjs         # 7 个工具的 schema + 无配置/坏配置/不可达服务器的失败路径
node scripts/sandbox-smoke.mjs  # 围栏：纯函数、三种模式下的工具行为、root 校验
node scripts/client-smoke.mjs   # 模块格式、tab 注册、inject 带 sessionId、工作区记忆读写、面板外壳
node scripts/api-smoke.mjs      # 9 条路由 + 工具语义 + 真实服务器上的围栏行为
```

## 维护

- **改 `servers.json`**：即时生效。
- **改插件源码**：需要重启 profile（`dsh web`）后才会重新加载模块。
- **临时停用**：把 `profiles/web/cordis.patch.yml` 里那一行 `- id: ssh-remote` 注释掉（同样热生效）；彻底删除则同时移除 `node_modules` 里的链接与 `package.json` 的依赖项。
- **想变成自带补丁的独立 bundle**：给 `package.json` 加
  `"dsh": {"bundle": {"patch": "./cordis.patch.yml"}}`，把本行搬进包的 `cordis.patch.yml`，再 `dsh plugin --profile web add <路径>`；届时要从本 profile 的 `cordis.patch.yml` 里删掉重复的 `insert`（同名工具不能注册两次）。

## 与 dsh-remote 的对比

社区已有功能更完整的同类插件 [flymysql/dsh-remote](https://github.com/flymysql/dsh-remote)（MIT，v2.2.0）。
两者的定位、工具面、传输层、绑定模型与安全围栏对比见
[COMPARISON.md](./COMPARISON.md)。一句话：dsh-remote 是完整的远程研发工作台，
本插件是零门槛的 SSH 原语工具集；两者工具名与右栏 tab key 均不冲突，可同时安装。

## License

BSD 3-Clause License. 见仓库根目录的 [LICENSE](./LICENSE)；
Copyright (c) 2026, Ice833.
