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
      "auth": "keyfile"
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

**为什么在右侧栏**：右侧栏是**每会话一个停靠面**，天然是「这个工作区/会话连哪台服务器」的作用域。

- **服务器按会话记忆**：首次打开取 `servers.json` 的 `default`；在下拉里切换后写入
  `localStorage['dsh-ssh-remote.v1.<sessionId>']`，该会话下次打开自动沿用；
  不同会话（以及不同工作区的会话）互不影响。
- 面板：标题行、服务器下拉、当前路径、**上级** / **刷新**、目录行（名称 / 大小 / mtime）、
  点目录进入、点文件预览前 20 KB；未配置、连不通、未知服务器都在面板内显示原因。
- 字体：中英文统一 `-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC",
  "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`；仅目录字形与文件预览保留等宽。

> 为什么不用左侧栏的面板列表（「上下文洞察」那一行）：那一行由侧栏 owner 渲染，点击必然
> `selectPanel(id)` 切换**中间主区**面板，而主区面板是全局面板、拿不到会话作用域——这正是把它
> 放在右侧栏的原因。

数据通道：浏览器**不直接说 SSH**，而是走宿主的 3 条 JSON 路由 ——

| 路由 | 请求体 | 返回 |
| --- | --- | --- |
| `POST /api/dsh-ssh-remote/servers` | `{}` | 服务器清单（不含任何凭据）、默认服务器、配置文件路径与解析错误 |
| `POST /api/dsh-ssh-remote/ls` | `{ server?, path? }` | `{ server, host, path, entries[] }` |
| `POST /api/dsh-ssh-remote/read` | `{ server?, path, offset?, limit?, maxBytes? }` | `{ content, bytes, truncated, lineRange }` |

这三条路由注册在 **`ctx.connection.fetch`** 的共享 `/api` 通道上，沿用 Connection 自带的浏览器鉴权与
Host/Origin 校验。响应统一是 `{ ok: true, value }` 或 `{ ok: false, error }`，失败也走 HTTP 200。

验证脚本（都不需要浏览器）：

```bash
node scripts/client-smoke.mjs   # 模块格式、tab 类型、正文 inject 携带 sessionId、标题栏按钮、面板外壳
node scripts/api-smoke.mjs      # 三条路由对着真实服务器跑（挂假 ctx，不重启宿主）
```

## 维护

- **改 `servers.json`**：即时生效。
- **改插件源码**：需要重启 profile（`dsh web`）后才会重新加载模块。
- **临时停用**：把 `profiles/web/cordis.patch.yml` 里那一行 `- id: ssh-remote` 注释掉（同样热生效）；彻底删除则同时移除 `node_modules` 里的链接与 `package.json` 的依赖项。
- **想变成自带补丁的独立 bundle**：给 `package.json` 加
  `"dsh": {"bundle": {"patch": "./cordis.patch.yml"}}`，把本行搬进包的 `cordis.patch.yml`，再 `dsh plugin --profile web add <路径>`；届时要从本 profile 的 `cordis.patch.yml` 里删掉重复的 `insert`（同名工具不能注册两次）。
