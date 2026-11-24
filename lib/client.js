/**
 * dsh-ssh-remote — right-sidebar panel (browser half).
 *
 * Registers a `ssh-remote` tab type in the right sidebar and renders the
 * remote filesystem through the host's read-only JSON API. The browser never
 * speaks SSH: it calls `/ssh-remote/api/{servers,ls,read}` served by this
 * package's host half.
 *
 * Plain browser module in the `__ModuleLoader__` format: React comes from the
 * browser module table, no JSX and no build step.
 */

window.__ModuleLoader__.load({
  id: 'dsh-ssh-remote',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    const API = 'api/dsh-ssh-remote'
    const TAB_ID = 'dsh-ssh-remote'
    const KIND = 'ssh-remote'
    const STORAGE_PREFIX = 'dsh-ssh-remote.v1.'
    const PREVIEW_BYTES = 20000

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
        server: '服务器',
        refresh: '刷新',
        up: '上级',
        loading: '读取中…',
        empty: '空目录',
        preview: '预览',
        closePreview: '关闭预览',
        truncated: '已截断',
        noServer: '尚未配置服务器：编辑 ~/.dsh/ssh-remote/servers.json 后点刷新',
        routeMissing: '宿主的面板路由未注册（返回的是页面而不是 JSON）：重启 dsh web 后重试',
        home: '登录目录',
      },
      en: {
        open: 'SSH remote files',
        title: 'SSH remote files',
        server: 'Server',
        refresh: 'Refresh',
        up: 'Up',
        loading: 'Loading…',
        empty: 'Empty directory',
        preview: 'Preview',
        closePreview: 'Close preview',
        truncated: 'truncated',
        noServer: 'No server configured: edit ~/.dsh/ssh-remote/servers.json, then refresh',
        routeMissing: 'The host panel route is not registered (an HTML page came back instead of JSON): restart dsh web',
        home: 'login directory',
      },
    }
    const t = (() => {
      const lang = String((typeof navigator !== 'undefined' && navigator.language) || 'en')
      return lang.toLowerCase().startsWith('zh') ? DICT.zh : DICT.en
    })()

    /**
     * One JSON call on the authenticated `/api` channel.
     * Resolves the `{ok, value}` envelope; throws the host-provided message.
     */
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

    /** Read the server remembered for one Session (best effort). */
    function readRememberedServer(sessionId) {
      if (!sessionId) return ''
      try {
        return String(localStorage.getItem(STORAGE_PREFIX + sessionId) || '')
      } catch {
        return ''
      }
    }

    /** Remember the server chosen for one Session. */
    function rememberServer(sessionId, serverId) {
      if (!sessionId || !serverId) return
      try {
        localStorage.setItem(STORAGE_PREFIX + sessionId, serverId)
      } catch {
        /* private mode or a full quota: the panel still works for this mount */
      }
    }

    /** Human byte size for one entry. */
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

    /** Short mtime label (keeps the row narrow). */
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

    /** Parent path of one absolute remote directory. */
    function parentOf(path) {
      const clean = String(path || '/').replace(/\/+$/, '')
      if (!clean || clean === '/') return '/'
      const cut = clean.lastIndexOf('/')
      return cut <= 0 ? '/' : clean.slice(0, cut)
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
      title: {
        fontSize: 13,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      bar: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '8px 10px 6px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        flex: '0 0 auto',
      },
      grow: { flex: 1, minWidth: 0 },
      select: {
        fontFamily: 'inherit',
        fontSize: 12,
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
      },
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
        gridTemplateColumns: '14px minmax(0, 1fr) auto auto',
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
      glyph: {
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'ui-monospace, monospace',
      },
      name: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      meta: {
        fontSize: 10,
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
      note: {
        padding: '10px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        lineHeight: 1.5,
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
    }

    /** One directory row. */
    function EntryRow(props) {
      const { entry, onOpen } = props
      const isDir = entry.type === 'dir'
      const name = isDir ? `${entry.name}/` : entry.name
      return h(
        'button',
        {
          type: 'button',
          style: S.row,
          title: `${entry.name}\n${entry.mode}  ${formatSize(entry.size)}`,
          onClick: () => onOpen(entry),
          onMouseEnter: (event) => { event.currentTarget.style.background = 'var(--dsw-alias-bg-layer-1)' },
          onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
        },
        h('span', { style: S.glyph }, isDir ? '▸' : entry.type === 'link' ? '@' : '·'),
        h('span', { style: S.name, title: entry.name }, name),
        h('span', { style: S.meta }, isDir ? '' : formatSize(entry.size)),
        h('span', { style: S.meta }, formatTime(entry)),
      )
    }

    /** File preview strip. */
    function Preview(props) {
      const { file, onClose } = props
      const head = h(
        'div',
        { style: S.previewHead },
        h('span', { style: { ...S.meta, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, file.path),
        h('span', { style: S.meta }, formatSize(file.bytes)),
        file.truncated ? h('span', { style: S.meta }, `· ${t.truncated}`) : null,
        h('button', { type: 'button', style: S.button, onClick: onClose, title: t.closePreview }, '✕'),
      )
      return h(
        'div',
        { style: S.preview },
        head,
        h('pre', { style: S.previewBody }, file.content || ''),
      )
    }

    /** The panel itself: server switcher, path bar, directory list, preview. */
    function RemoteFilesPanel(props) {
      const info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : undefined
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [servers, setServers] = useState([])
      const [server, setServer] = useState('')
      const [cwd, setCwd] = useState('')
      const [entries, setEntries] = useState([])
      const [configError, setConfigError] = useState('')
      const [configFile, setConfigFile] = useState('')
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [file, setFile] = useState(null)
      const abortRef = useRef(null)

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

      /** Open a file preview. */
      const preview = useCallback(async (entry) => {
        const base = (cwd || '/').replace(/\/+$/, '')
        const target = `${base === '' ? '' : base}/${entry.name}`
        try {
          const result = await request('read', { server, path: target, maxBytes: PREVIEW_BYTES })
          setFile({ path: target, bytes: result.bytes, content: result.content, truncated: result.truncated })
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      }, [cwd, server])

      /** Click handler for one row. */
      const openEntry = useCallback((entry) => {
        if (entry.type === 'dir') {
          const base = (cwd || '/').replace(/\/+$/, '')
          void browse(server, `${base}/${entry.name}`.replace(/\/{2,}/g, '/'))
        } else {
          void preview(entry)
        }
      }, [browse, cwd, preview, server])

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
            const remembered = readRememberedServer(sessionId)
            const wanted = params.server || remembered || result.default || (list[0] && list[0].id) || ''
            if (!wanted) {
              setLoading(false)
              return
            }
            rememberServer(sessionId, wanted)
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

      const header = h(
        'div',
        { style: S.bar },
        servers.length > 1
          ? h(
            'select',
            {
              style: S.select,
              value: server,
              onChange: (event) => {
                const next = event.target.value
                setServer(next)
                rememberServer(sessionId, next)
                void browse(next, '')
              },
            },
            servers.map((item) => h('option', { key: item.id, value: item.id }, `${item.id} · ${item.user ? `${item.user}@` : ''}${item.host}`)),
          )
          : h('span', { style: { ...S.meta, ...S.grow, overflow: 'hidden', textOverflow: 'ellipsis' } }, server || (servers[0] && `${servers[0].user ? `${servers[0].user}@` : ''}${servers[0].host}`) || ''),
        h('span', { style: S.grow }),
        h('button', { type: 'button', style: S.button, title: t.up, onClick: () => void browse(server, parentOf(cwd)) }, '↑'),
        h('button', { type: 'button', style: S.button, title: t.refresh, onClick: () => void browse(server, cwd) }, '⟳'),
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
            : entries.map((entry) => h(EntryRow, { key: `${entry.name}:${entry.type}`, entry, onOpen: openEntry })),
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
        h('div', { style: S.path, title: cwd }, cwd || (loading ? t.loading : '')),
        configError ? h('div', { style: S.error }, configError) : null,
        error ? h('div', { style: S.error }, error) : null,
        list,
        file ? h(Preview, { file, onClose: () => setFile(null) }) : null,
      )
    }

    /** Folder + prompt glyph, shared by the header button and the tab title. */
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

        // The right sidebar is one surface per Session, which is exactly the
        // scope the server choice needs: `inject` hands the body its Session id
        // so each workspace/session remembers its own server.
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
