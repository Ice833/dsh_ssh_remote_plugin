/**
 * dsh-ssh-remote — browser half.
 *
 * Registers the `ssh-remote` tab type in the right sidebar, its body and the
 * Session-header entry that reveals it, then renders the remote filesystem
 * through the host's authenticated JSON API. The browser never speaks SSH.
 *
 * Plain browser module in the `__ModuleLoader__` format: React comes from the
 * browser module table, no JSX and no build step.
 */

window.__ModuleLoader__.load({
  id: 'dsh-ssh-remote',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    const TAB_ID = 'dsh-ssh-remote'
    const KIND = 'ssh-remote'
    const API = 'api/dsh-ssh-remote'
    const STORAGE_PREFIX = 'dsh-ssh-remote.v1.'
    const PREVIEW_BYTES = 20000
    const MAX_UPLOAD_BYTES = 5 * 1024 * 1024

    /** One UI font stack for both Latin and CJK text, `-apple-system` first. */
    const UI_FONT = [
      '-apple-system',
      'BlinkMacSystemFont',
      '"Segoe UI"',
      'system-ui',
      '"PingFang SC"',
      '"Hiragino Sans GB"',
      '"Microsoft YaHei"',
      '"Noto Sans SC"',
      'sans-serif',
    ].join(', ')

    const DICT = {
      zh: {
        open: 'SSH 远程文件',
        title: 'SSH 远程文件',
        refresh: '刷新',
        up: '上级',
        loading: '读取中…',
        empty: '空目录',
        preview: '预览',
        closePreview: '关闭预览',
        truncated: '已截断',
        noServer: '尚未配置服务器：点右上「＋服务器」添加，或编辑 ~/.dsh/ssh-remote/servers.json',
        routeMissing: '宿主的面板路由未注册（返回的是页面而不是 JSON）：重启 dsh web 后重试',
        newFolder: '新建文件夹',
        upload: '上传',
        download: '下载',
        remove: '删除',
        addServer: '添加服务器',
        editServer: '添加服务器',
        id: '标识',
        host: '主机 / IP',
        port: '端口',
        user: '用户',
        auth: '认证',
        identityFile: '私钥路径',
        passwordEnv: '密码环境变量',
        root: '可写根目录',
        rootHint: '留空则限定在远端登录家目录',
        setDefault: '设为默认',
        save: '保存',
        cancel: '取消',
        confirmRemove: '确定删除',
        folderPrompt: '新目录名',
        uploaded: '已上传',
        downloaded: '已下载',
        removed: '已删除',
        folderCreated: '已创建目录',
        tooLarge: '文件超过 5 MB 上限',
        saving: '正在保存…',
      },
      en: {
        open: 'SSH remote files',
        title: 'SSH remote files',
        refresh: 'Refresh',
        up: 'Up',
        loading: 'Loading…',
        empty: 'Empty directory',
        preview: 'Preview',
        closePreview: 'Close preview',
        truncated: 'truncated',
        noServer: 'No server configured: use “+ server” above, or edit ~/.dsh/ssh-remote/servers.json',
        routeMissing: 'The host panel route is not registered (an HTML page came back instead of JSON): restart dsh web',
        newFolder: 'New folder',
        upload: 'Upload',
        download: 'Download',
        remove: 'Delete',
        addServer: 'Add server',
        editServer: 'Add server',
        id: 'Id',
        host: 'Host / IP',
        port: 'Port',
        user: 'User',
        auth: 'Auth',
        identityFile: 'Key path',
        passwordEnv: 'Password env var',
        root: 'Writable root',
        rootHint: 'Leave empty to confine writes to the remote login home',
        setDefault: 'Make default',
        save: 'Save',
        cancel: 'Cancel',
        confirmRemove: 'Delete',
        folderPrompt: 'New folder name',
        uploaded: 'Uploaded',
        downloaded: 'Downloaded',
        removed: 'Removed',
        folderCreated: 'Folder created',
        tooLarge: 'File exceeds the 5 MB limit',
        saving: 'Saving…',
      },
    }
    const t = (() => {
      const lang = String((typeof navigator !== 'undefined' && navigator.language) || 'en')
      return lang.toLowerCase().startsWith('zh') ? DICT.zh : DICT.en
    })()

    /** One JSON call on the authenticated `/api` channel. */
    async function request(route, payload, signal) {
      const response = await fetch(`${API}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload ?? {}),
        signal,
      })
      const text = await response.text()
      let envelope
      try {
        envelope = JSON.parse(text)
      } catch {
        envelope = undefined
      }
      if (!envelope || envelope.ok !== true) {
        const contentType = response.headers.get('content-type') || ''
        const detail = envelope && envelope.error
          ? envelope.error
          : !/json/i.test(contentType)
            ? t.routeMissing
            : `HTTP ${response.status} ${contentType} ${text.slice(0, 160)}`
        throw new Error(String(detail).trim())
      }
      return envelope.value
    }

    // ── remembered server, scoped to the Session's Workspace when known ────
    const storageGet = (key) => {
      try {
        return String(localStorage.getItem(STORAGE_PREFIX + key) || '')
      } catch {
        return ''
      }
    }
    const storageSet = (key, value) => {
      if (!key || !value) return
      try {
        localStorage.setItem(STORAGE_PREFIX + key, value)
      } catch {
        /* private mode or quota: the panel still works for this mount */
      }
    }

    /**
     * Storage scope for the server choice: the Session's Workspace, else the
     * Session's working directory, else the Session itself. Sessions sharing a
     * Workspace therefore share one server until each picks its own later.
     */
    function scopeOf(workspaces, sessions, sessionId) {
      const items = workspaces !== undefined && Array.isArray(workspaces.items) ? workspaces.items : []
      const owner = items.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
      if (owner && owner.workspaceId) return `workspace:${owner.workspaceId}`
      const summary = sessions !== undefined && sessions.byId !== undefined ? sessions.byId[sessionId] : undefined
      if (summary && typeof summary.cwd === 'string' && summary.cwd) return `cwd:${summary.cwd}`
      return sessionId ? `session:${sessionId}` : ''
    }

    // ── small utilities ────────────────────────────────────────────────────
    function formatSize(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return ''
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${unit === 0 ? value : Math.round(value * 10) / 10} ${units[unit]}`
    }

    function formatTime(entry) {
      if (entry && typeof entry.mtime === 'string' && entry.mtime && entry.mtimeSec > 0) {
        const date = new Date(entry.mtime)
        if (!Number.isNaN(date.getTime())) {
          const today = new Date()
          const sameDay = date.toDateString() === today.toDateString()
          return sameDay
            ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
            : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
        }
      }
      return entry && typeof entry.mtime === 'string' ? entry.mtime.slice(0, 16) : ''
    }

    function parentOf(path) {
      const clean = String(path || '/').replace(/\/+$/, '')
      if (!clean || clean === '/') return '/'
      const cut = clean.lastIndexOf('/')
      return cut <= 0 ? '/' : clean.slice(0, cut)
    }

    function joinPath(base, name) {
      const dir = String(base || '/').replace(/\/+$/, '')
      return `${dir}/${name}`.replace(/\/{2,}/g, '/')
    }

    function bytesToBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
      }
      return btoa(binary)
    }

    function base64ToBytes(base64) {
      const binary = atob(base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      return bytes
    }

    /** Hand one downloaded blob to the browser's download machinery. */
    function saveBlob(bytes, name) {
      const blob = new Blob([bytes], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = name || 'file'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 4000)
    }

    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: 0,
        flex: 1,
        fontFamily: UI_FONT,
        fontSize: 12,
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
      titleRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '10px 10px 4px',
        flex: '0 0 auto',
      },
      title: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      bar: { display: 'flex', alignItems: 'center', gap: 6, padding: '2px 10px 6px', flex: '0 0 auto' },
      grow: { flex: 1, minWidth: 0 },
      select: {
        fontFamily: 'inherit',
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        padding: '3px 6px',
        maxWidth: 160,
      },
      button: {
        fontFamily: 'inherit',
        fontSize: 12,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        padding: '3px 8px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      iconButton: {
        fontFamily: 'inherit',
        fontSize: 12,
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'transparent',
        border: 'none',
        borderRadius: 4,
        padding: '1px 4px',
        cursor: 'pointer',
      },
      toolbar: { display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px 6px', flex: '0 0 auto' },
      path: {
        flex: '0 0 auto',
        fontFamily: UI_FONT,
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        padding: '0 10px 6px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      list: { flex: 1, minHeight: 0, overflow: 'auto', padding: '2px 0 8px' },
      row: {
        display: 'grid',
        gridTemplateColumns: '14px minmax(0, 1fr) auto auto auto',
        alignItems: 'center',
        gap: 8,
        padding: '3px 10px',
        cursor: 'pointer',
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        textAlign: 'left',
        width: '100%',
      },
      glyph: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, monospace' },
      name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      meta: {
        fontSize: 10,
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
      actions: { display: 'flex', gap: 2, opacity: 0, transition: 'opacity 120ms' },
      note: { padding: '10px', color: 'var(--dsw-alias-label-secondary)', fontSize: 11, lineHeight: 1.6 },
      notice: {
        margin: '0 10px 6px',
        padding: '4px 8px',
        borderRadius: 6,
        fontSize: 11,
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      error: {
        margin: '6px 10px',
        padding: '6px 8px',
        borderRadius: 6,
        fontSize: 11,
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-state-error-primary)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      preview: {
        flex: '0 0 auto',
        maxHeight: '45%',
        display: 'flex',
        flexDirection: 'column',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      previewHead: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      previewBody: {
        margin: 0,
        padding: '8px 10px',
        overflow: 'auto',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        lineHeight: 1.5,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        color: 'var(--dsw-alias-label-primary)',
      },
      form: {
        display: 'grid',
        gridTemplateColumns: '1fr 1fr',
        gap: 6,
        margin: '0 10px 8px',
        padding: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-1)',
        flex: '0 0 auto',
      },
      formRow: { display: 'flex', flexDirection: 'column', gap: 2 },
      formLabel: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
      input: {
        fontFamily: 'inherit',
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        padding: '3px 6px',
        minWidth: 0,
      },
      formActions: { display: 'flex', gap: 6, alignItems: 'center', gridColumn: '1 / -1' },
    }

    /** One directory row with hover actions. */
    function EntryRow(props) {
      const { entry, onOpen, onDownload, onRemove } = props
      const [hover, setHover] = useState(false)
      const isDir = entry.type === 'dir'
      const name = isDir ? `${entry.name}/` : entry.name
      return h(
        'div',
        {
          role: 'button',
          tabIndex: 0,
          style: S.row,
          title: `${entry.name}\n${entry.mode}  ${formatSize(entry.size)}`,
          onClick: () => onOpen(entry),
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onOpen(entry)
            }
          },
          onMouseEnter: (event) => {
            setHover(true)
            event.currentTarget.style.background = 'var(--dsw-alias-bg-layer-1)'
          },
          onMouseLeave: (event) => {
            setHover(false)
            event.currentTarget.style.background = 'transparent'
          },
        },
        h('span', { style: S.glyph }, isDir ? '▸' : entry.type === 'link' ? '@' : '·'),
        h('span', { style: S.name, title: entry.name }, name),
        h('span', { style: S.meta }, isDir ? '' : formatSize(entry.size)),
        h('span', { style: S.meta }, formatTime(entry)),
        h(
          'span',
          { style: { ...S.actions, opacity: hover ? 1 : 0 } },
          !isDir
            ? h('button', {
              type: 'button',
              style: S.iconButton,
              title: t.download,
              'aria-label': t.download,
              onClick: (event) => {
                event.stopPropagation()
                onDownload(entry)
              },
            }, '⤓')
            : null,
          h('button', {
            type: 'button',
            style: S.iconButton,
            title: t.remove,
            'aria-label': t.remove,
            onClick: (event) => {
              event.stopPropagation()
              onRemove(entry)
            },
          }, '✕'),
        ),
      )
    }

    /** File preview strip with its own download control. */
    function Preview(props) {
      const { file, onClose, onDownload } = props
      return h(
        'div',
        { style: S.preview },
        h(
          'div',
          { style: S.previewHead },
          h('span', { style: { ...S.meta, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, file.path),
          h('span', { style: S.meta }, formatSize(file.bytes)),
          file.truncated ? h('span', { style: S.meta }, `· ${t.truncated}`) : null,
          h('button', { type: 'button', style: S.button, onClick: () => onDownload(file.path), title: t.download }, '⤓'),
          h('button', { type: 'button', style: S.button, onClick: onClose, title: t.closePreview }, '✕'),
        ),
        h('pre', { style: S.previewBody }, file.content || ''),
      )
    }

    /** Inline server editor: adds one entry to servers.json through the host. */
    function ServerForm(props) {
      const { onCancel, onSaved } = props
      const [draft, setDraft] = useState({ id: '', host: '', port: '22', user: '', auth: 'agent', identityFile: '', passwordEnv: '', root: '', setDefault: false })
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      const field = (name) => ({
        style: S.input,
        value: draft[name],
        onChange: (event) => setDraft((current) => ({ ...current, [name]: event.target.value })),
      })
      const submit = async () => {
        setSaving(true)
        setError('')
        try {
          const saved = await request('config', {
            id: draft.id.trim(),
            host: draft.host.trim(),
            port: Number(draft.port) || 22,
            user: draft.user.trim(),
            auth: draft.auth,
            identityFile: draft.auth === 'keyfile' ? draft.identityFile.trim() : undefined,
            passwordEnv: draft.auth === 'password' ? draft.passwordEnv.trim() : undefined,
            root: draft.root.trim(),
            setDefault: draft.setDefault,
          })
          onSaved(saved)
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setSaving(false)
        }
      }
      return h(
        'div',
        { style: S.form },
        h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.id), h('input', { ...field('id'), placeholder: 'prod' })),
        h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.host), h('input', { ...field('host'), placeholder: '192.0.2.10' })),
        h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.port), h('input', { ...field('port'), placeholder: '22' })),
        h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.user), h('input', { ...field('user'), placeholder: 'root' })),
        h(
          'label',
          { style: S.formRow },
          h('span', { style: S.formLabel }, t.auth),
          h(
            'select',
            { ...field('auth'), style: S.input },
            h('option', { value: 'agent' }, 'agent'),
            h('option', { value: 'keyfile' }, 'keyfile'),
            h('option', { value: 'password' }, 'password'),
          ),
        ),
        draft.auth === 'keyfile'
          ? h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.identityFile), h('input', { ...field('identityFile'), placeholder: '~/.dsh/ssh-remote/ssh_key' }))
          : draft.auth === 'password'
            ? h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.passwordEnv), h('input', { ...field('passwordEnv'), placeholder: 'SSH_PASSWORD_PROD' }))
            : h('span', null),
        h('label', { style: S.formRow }, h('span', { style: S.formLabel }, t.root), h('input', { ...field('root'), placeholder: '/home/me/project' })),
        h('div', { style: { ...S.note, padding: 0, gridColumn: '1 / -1' } }, t.rootHint),
        h(
          'label',
          { style: { ...S.formRow, flexDirection: 'row', alignItems: 'center', gap: 6 } },
          h('input', {
            type: 'checkbox',
            checked: draft.setDefault,
            onChange: (event) => setDraft((current) => ({ ...current, setDefault: event.target.checked })),
          }),
          h('span', { style: S.formLabel }, t.setDefault),
        ),
        error ? h('div', { style: { ...S.note, padding: 0, color: 'var(--dsw-alias-state-error-primary)', gridColumn: '1 / -1' } }, error) : null,
        h(
          'div',
          { style: S.formActions },
          h('button', { type: 'button', style: S.button, disabled: saving, onClick: submit }, saving ? t.saving : t.save),
          h('button', { type: 'button', style: S.button, onClick: onCancel }, t.cancel),
        ),
      )
    }

    /** The panel itself. */
    function RemoteFilesPanel(props) {
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      // Hooks are read unconditionally so their order never depends on data.
      const workspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces((snapshot) => snapshot) : undefined
      const sessions = typeof props.useSessions === 'function' ? props.useSessions((snapshot) => snapshot) : undefined
      const scopeKey = useMemo(() => scopeOf(workspaces, sessions, sessionId), [workspaces, sessions, sessionId])

      const [servers, setServers] = useState([])
      const [server, setServer] = useState('')
      const [cwd, setCwd] = useState('')
      const [entries, setEntries] = useState([])
      const [configError, setConfigError] = useState('')
      const [configFile, setConfigFile] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [file, setFile] = useState(null)
      const [form, setForm] = useState(false)
      const abortRef = useRef(null)
      const fileInput = useRef(null)

      /** List one remote directory. */
      const browse = useCallback(async (serverId, path) => {
        if (abortRef.current) abortRef.current.abort()
        const controller = new AbortController()
        abortRef.current = controller
        setLoading(true)
        setError('')
        try {
          const result = await request('ls', { server: serverId || undefined, path: path || '' }, controller.signal)
          if (controller.signal.aborted) return
          setCwd(result.path || '')
          setEntries(Array.isArray(result.entries) ? result.entries : [])
          setServer(result.server || serverId || '')
          setFile(null)
        } catch (cause) {
          if (!controller.signal.aborted) {
            setError(cause instanceof Error ? cause.message : String(cause))
            setEntries([])
          }
        } finally {
          if (!controller.signal.aborted) setLoading(false)
        }
      }, [])

      /** Load the server list (and remember which one this scope uses). */
      const loadServers = useCallback(async (preferred) => {
        const result = await request('servers')
        const list = Array.isArray(result.servers) ? result.servers : []
        setServers(list)
        setConfigError(result.configError || '')
        setConfigFile(result.configFile || '')
        const remembered = storageGet(scopeKey)
        const wanted = preferred || remembered || result.default || (list[0] && list[0].id) || ''
        if (wanted) {
          storageSet(scopeKey, wanted)
          void browse(wanted, '')
        }
        return { list, wanted }
      }, [browse, scopeKey])

      useEffect(() => {
        let cancelled = false
        const params = (info && info.tab && info.tab.navigation && info.tab.navigation.params) || {}
        request('servers')
          .then((result) => {
            if (cancelled) return
            const list = Array.isArray(result.servers) ? result.servers : []
            setServers(list)
            setConfigError(result.configError || '')
            setConfigFile(result.configFile || '')
            const remembered = params.server || storageGet(scopeKey)
            const wanted = remembered || result.default || (list[0] && list[0].id) || ''
            if (!wanted) {
              setLoading(false)
              return
            }
            storageSet(scopeKey, wanted)
            void browse(wanted, params.path || '')
          })
          .catch((cause) => {
            if (cancelled) return
            setError(cause instanceof Error ? cause.message : String(cause))
            setLoading(false)
          })
        return () => {
          cancelled = true
          if (abortRef.current) abortRef.current.abort()
        }
      }, [])

      /** Run one mutation, refresh afterwards and surface its outcome. */
      const mutate = useCallback(async (label, action, message) => {
        if (busy) return
        setBusy(true)
        setError('')
        setNotice('')
        try {
          await action()
          setNotice(message || label)
          await browse(server, '')
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }, [browse, busy, server])

      const openEntry = useCallback((entry) => {
        if (entry.type === 'dir') void browse(server, joinPath(cwd, entry.name))
        else {
          const target = joinPath(cwd, entry.name)
          request('read', { server, path: target, maxBytes: PREVIEW_BYTES })
            .then((result) => setFile({ path: target, bytes: result.bytes, content: result.content, truncated: result.truncated }))
            .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
        }
      }, [browse, cwd, server])

      const download = useCallback((target) => {
        void mutate(t.download, async () => {
          const result = await request('download', { server, path: target })
          saveBlob(base64ToBytes(result.base64), target.split('/').pop())
        }, `${t.downloaded}: ${target.split('/').pop()}`)
      }, [mutate, server])

      const remove = useCallback((entry) => {
        const target = joinPath(cwd, entry.name)
        if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(`${t.confirmRemove} ${target}?`)) return
        void mutate(t.remove, () => request('remove', { server, path: target, recursive: entry.type === 'dir' }), `${t.removed}: ${entry.name}`)
      }, [cwd, mutate, server])

      const newFolder = useCallback(() => {
        if (typeof window === 'undefined' || typeof window.prompt !== 'function') return
        const name = window.prompt(t.folderPrompt)
        if (!name) return
        void mutate(t.newFolder, () => request('mkdir', { server, path: joinPath(cwd, name.trim()) }), `${t.folderCreated}: ${name.trim()}`)
      }, [cwd, mutate, server])

      const upload = useCallback(async (fileList) => {
        const files = Array.from(fileList || [])
        if (files.length === 0) return
        await mutate(t.upload, async () => {
          for (const item of files) {
            if (item.size > MAX_UPLOAD_BYTES) throw new Error(`${t.tooLarge}: ${item.name}`)
            const bytes = new Uint8Array(await item.arrayBuffer())
            await request('upload', { server, path: joinPath(cwd, item.name), contentBase64: bytesToBase64(bytes) })
          }
        }, `${t.uploaded}: ${files.map((item) => item.name).join(', ')}`)
        if (fileInput.current) fileInput.current.value = ''
      }, [cwd, mutate, server])

      const header = h(
        'div',
        { style: S.bar },
        servers.length > 0
          ? h(
            'select',
            {
              style: S.select,
              value: server,
              onChange: (event) => {
                const next = event.target.value
                setServer(next)
                storageSet(scopeKey, next)
                void browse(next, '')
              },
            },
            servers.map((item) => h('option', { key: item.id, value: item.id }, `${item.id} · ${item.user ? `${item.user}@` : ''}${item.host}`)),
          )
          : null,
        h('span', { style: S.grow }),
        h('button', { type: 'button', style: S.button, title: t.up, onClick: () => void browse(server, parentOf(cwd)) }, '↑'),
        h('button', { type: 'button', style: S.button, title: t.refresh, onClick: () => void browse(server, cwd) }, '⟳'),
        form
          ? h('button', { type: 'button', style: S.button, onClick: () => setForm(false) }, t.cancel)
          : h('button', { type: 'button', style: S.button, title: t.addServer, onClick: () => setForm(true) }, '＋'),
      )

      const toolbar = h(
        'div',
        { style: S.toolbar },
        h('button', { type: 'button', style: S.button, disabled: busy || !server, onClick: newFolder }, '＋ ', t.newFolder),
        h('button', { type: 'button', style: S.button, disabled: busy || !server, onClick: () => fileInput.current && fileInput.current.click() }, '⇧ ', t.upload),
        h('input', {
          ref: fileInput,
          type: 'file',
          multiple: true,
          style: { display: 'none' },
          onChange: (event) => void upload(event.target.files),
        }),
        h('span', { style: S.grow }),
        busy ? h('span', { style: S.meta }, t.loading) : null,
      )

      const list = h(
        'div',
        { style: S.list },
        loading && entries.length === 0
          ? h('div', { style: S.note }, t.loading)
          : entries.length === 0
            ? h(
              'div',
              { style: S.note },
              servers.length === 0 ? t.noServer : t.empty,
              configFile
                ? h('div', { style: { ...S.path, padding: '6px 0 0', whiteSpace: 'normal', wordBreak: 'break-all' } }, configFile)
                : null,
            )
            : entries.map((entry) => h(EntryRow, {
              key: `${entry.name}:${entry.type}`,
              entry,
              onOpen: openEntry,
              onDownload: (item) => download(joinPath(cwd, item.name)),
              onRemove: remove,
            })),
      )

      return h(
        'div',
        { style: S.root },
        h(
          'div',
          { style: S.titleRow },
          h('span', { style: S.title }, t.title),
          h('span', { style: { ...S.meta, marginLeft: 'auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, server),
        ),
        header,
        form
          ? h(ServerForm, {
            onCancel: () => setForm(false),
            onSaved: (saved) => {
              setForm(false)
              const list2 = Array.isArray(saved.servers) ? saved.servers : []
              setServers(list2)
              const first = list2.length > 0 ? list2[list2.length - 1].id : ''
              if (first) {
                setServer(first)
                storageSet(scopeKey, first)
                void browse(first, '')
              }
            },
          })
          : null,
        toolbar,
        h('div', { style: S.path, title: cwd }, cwd || (loading ? t.loading : '')),
        configError ? h('div', { style: S.error }, configError) : null,
        error ? h('div', { style: S.error }, error) : null,
        notice ? h('div', { style: S.notice }, notice) : null,
        list,
        file
          ? h(Preview, { file, onClose: () => setFile(null), onDownload: download })
          : null,
      )
    }

    /** Folder + prompt glyph for the Session-header entry. */
    function SshGlyph(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M3 7.5A2 2 0 0 1 5 5.5h3.6l2 2H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }),
        h('path', { d: 'M7.5 10.5l2.5 2-2.5 2' }),
        h('path', { d: 'M12.5 14.5h4' }),
      )
    }

    /** Session-header entry: opens (or reveals) this Session's panel. */
    function createHeaderButton(open) {
      return function SshHeaderButton() {
        return h(
          'button',
          {
            type: 'button',
            title: t.open,
            'aria-label': t.open,
            onClick: () => open(),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 28,
              height: 28,
              padding: 0,
              border: 'none',
              borderRadius: 6,
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
            },
            onMouseEnter: (event) => { event.currentTarget.style.background = 'var(--dsw-alias-bg-layer-1)' },
            onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
          },
          h(SshGlyph, { size: 16 }),
        )
      }
    }

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        /** Reveal this Session's panel; a Session surface must be on screen. */
        const open = () => {
          try {
            ctx.sidebarRight.openTab(KIND)
          } catch {
            /* no Session surface yet — the header button stays available */
          }
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          title: () => t.title,
          keepMounted: true,
        }), 'ssh-remote: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: (sessionId) => ({ sessionId }),
          },
          RemoteFilesPanel,
        )), 'ssh-remote: tab body')

        ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
          { name: 'conversation.session.header.utilities', id: 'ssh-remote', order: 10, label: () => t.title },
          createHeaderButton(open),
        )), 'ssh-remote: header entry')
      },
    }
  },
})
