/**
 * dsh-ssh-remote — SSH access tools for the DeepSeek Harness host.
 *
 * Registers `ssh_*` model tools that reach servers over the system OpenSSH
 * client. Server definitions come from one JSON file (hot-reloaded per call, so
 * editing it needs no restart) and/or from this row's own `config`.
 *
 * Deliberately dependency-free: only `node:` builtins plus `./ssh.js`, so the
 * package loads from any anchor without a node_modules tree of its own.
 *
 * @module dsh-ssh-remote
 */

import { existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

import {
  DEFAULT_COMMAND_TIMEOUT_SEC,
  DEFAULT_CONNECT_TIMEOUT_SEC,
  MAX_STDERR_BYTES,
  MAX_STDOUT_BYTES,
  scpTransfer,
  shellQuote,
  sshRun,
} from './ssh.js'
import {
  FENCE_SETTINGS,
  createFence,
  normalizePosixPath,
} from './sandbox.js'

/** Row name reported to the loader. */
export const name = 'ssh-remote'

/** The tool registry is the hard dependency of this row. */
export const inject = ['tools']

const MAX_READ_BYTES = 1024 * 1024
const MAX_TIMEOUT_SEC = 1800
const STATUS_TIMEOUT_SEC = 15

const text = (value) => [{ type: 'text', text: value }]
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const byteLength = (value) => Buffer.byteLength(value, 'utf8')

/** Resolve the Harness home the same way the host does. */
function resolveHarnessHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** Expand `~`, then resolve a relative path against the data directory. */
function expandPath(value, baseDir) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : join(baseDir, raw)
}

/**
 * Build the immutable state shared by every tool of this row.
 * @param config - the row's config object from the composition.
 * @returns paths plus inline server definitions.
 */
function createState(config) {
  const settings = config && typeof config === 'object' ? config : {}
  const home = resolveHarnessHome()
  const dataDir = settings.dataDir ? expandPath(settings.dataDir, home) : join(home, 'ssh-remote')
  const sandbox = String(settings.sandbox ?? '').trim()
  return {
    home,
    dataDir,
    sandbox: FENCE_SETTINGS.includes(sandbox) ? sandbox : 'inherit',
    // Remote login homes, cached per server identity. The fence needs them to
    // turn a relative remote path into an absolute one it can compare.
    remoteHomes: new Map(),
    configFile: settings.configFile ? expandPath(settings.configFile, dataDir) : join(dataDir, 'servers.json'),
    knownHostsFile: settings.knownHostsFile
      ? expandPath(settings.knownHostsFile, dataDir)
      : join(dataDir, 'known_hosts'),
    defaultIdentityFile: settings.identityFile
      ? expandPath(settings.identityFile, dataDir)
      : join(dataDir, 'ssh_key'),
    inlineServers: normalizeServerCollection(settings.servers),
    inlineDefault: settings.defaultServer ? String(settings.defaultServer) : '',
    statusTimeoutSec: Number(settings.statusTimeoutSec) > 0
      ? Number(settings.statusTimeoutSec)
      : STATUS_TIMEOUT_SEC,
  }
}

/** Normalize `[[id, def], ...]` from a map or an array of `{ id, ... }`. */
function normalizeServerCollection(value) {
  const entries = []
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || !entry.id) continue
      entries.push([String(entry.id), entry])
    }
    return entries
  }
  if (value && typeof value === 'object') {
    for (const [id, entry] of Object.entries(value)) {
      if (entry && typeof entry === 'object') entries.push([String(id), entry])
    }
  }
  return entries
}

/**
 * Read the servers file and merge it over this row's inline definitions.
 * @param state - shared row state.
 * @returns the merged servers, the effective default id, and any parse error.
 */
async function loadServers(state) {
  const servers = new Map(state.inlineServers)
  let defaultId = state.inlineDefault
  let error = ''
  try {
    const parsed = JSON.parse(await readFile(state.configFile, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const [id, entry] of normalizeServerCollection(parsed.servers)) servers.set(id, entry)
      if (parsed.default) defaultId = String(parsed.default)
    }
  } catch (cause) {
    if (cause && cause.code !== 'ENOENT') {
      error = `${state.configFile}: ${cause instanceof Error ? cause.message : String(cause)}`
    }
  }
  if (!defaultId && servers.size === 1) defaultId = [...servers.keys()][0]
  return { servers, defaultId, error }
}

/**
 * Validate one server's writable root.
 * @param value - the raw `root` field.
 * @param id - the server id, for the error message.
 * @returns the normalized absolute root, or `''` when none is declared.
 */
function normalizeServerRoot(value, id) {
  const root = String(value ?? '').trim()
  if (!root) return ''
  if (!root.startsWith('/')) {
    throw new Error(`server ${JSON.stringify(id)}: "root" must be an absolute remote path (got ${JSON.stringify(root)})`)
  }
  return normalizePosixPath(root)
}

/** Normalize one raw server record into the target shape ssh.js expects. */
function normalizeTarget(state, id, raw) {
  if (!raw || typeof raw !== 'object') throw new Error(`server ${JSON.stringify(id)} is not an object`)
  const host = String(raw.host ?? '').trim()
  if (!host) throw new Error(`server ${JSON.stringify(id)} has no "host"`)

  const declared = raw.auth ? String(raw.auth) : raw.password || raw.passwordEnv
    ? 'password'
    : raw.identityFile ? 'keyfile' : 'agent'
  if (!['agent', 'keyfile', 'password'].includes(declared)) {
    throw new Error(`server ${JSON.stringify(id)} has auth=${JSON.stringify(declared)}; expected agent, keyfile or password`)
  }

  const target = {
    id,
    host,
    user: raw.user ? String(raw.user) : '',
    port: Number(raw.port) > 0 ? Number(raw.port) : 22,
    auth: declared,
    proxyJump: raw.proxyJump ? String(raw.proxyJump) : '',
    extraArgs: Array.isArray(raw.extraSshArgs) ? raw.extraSshArgs.map(String) : [],
    // The remote directory remote writes are confined to. Empty means "use
    // the remote login home"; it is never "anywhere".
    root: '',
    connectTimeoutSec: Number(raw.connectTimeoutSec) > 0
      ? clamp(Number(raw.connectTimeoutSec), 1, 120)
      : DEFAULT_CONNECT_TIMEOUT_SEC,
    defaultTimeoutSec: Number(raw.timeoutSec) > 0
      ? clamp(Number(raw.timeoutSec), 1, MAX_TIMEOUT_SEC)
      : DEFAULT_COMMAND_TIMEOUT_SEC,
    hostKeyPolicy: ['off', 'strict', 'accept-new'].includes(raw.hostKeyPolicy)
      ? raw.hostKeyPolicy
      : 'accept-new',
    knownHostsFile: raw.knownHostsFile ? expandPath(raw.knownHostsFile, state.dataDir) : state.knownHostsFile,
    identityFile: '',
    password: '',
    passphrase: '',
  }

  target.root = normalizeServerRoot(raw.root, id)

  if (declared === 'keyfile') {
    target.identityFile = raw.identityFile
      ? expandPath(raw.identityFile, state.dataDir)
      : state.defaultIdentityFile
    if (!existsSync(target.identityFile)) {
      throw new Error(`server ${JSON.stringify(id)}: private key ${target.identityFile} does not exist (set identityFile or put the key there)`)
    }
    const mode = statSync(target.identityFile).mode & 0o777
    if (mode & 0o077) {
      throw new Error(`server ${JSON.stringify(id)}: private key ${target.identityFile} is too open (mode ${mode.toString(8)}); run: chmod 600 ${target.identityFile}`)
    }
    target.passphrase = secretOf(raw.passphrase, raw.passphraseEnv, `${id} passphrase`)
  }
  if (declared === 'password') {
    target.password = secretOf(raw.password, raw.passwordEnv, `${id} password`)
    if (!target.password) {
      throw new Error(`server ${JSON.stringify(id)}: auth=password needs "password" or "passwordEnv" pointing at an environment variable of the DSH host process`)
    }
  }
  return target
}

/** Read one secret from the literal field or from an environment variable. */
function secretOf(literal, envName, what) {
  if (literal) return String(literal)
  if (!envName) return ''
  const value = process.env[String(envName)]
  if (!value) throw new Error(`${what}: environment variable ${JSON.stringify(String(envName))} is not set for the DSH host process`)
  return value
}

/**
 * Resolve the target a tool call addresses.
 * @param state - shared row state.
 * @param serverId - `args.server`, or undefined for the default server.
 * @returns the normalized target.
 */
async function resolveTarget(state, serverId) {
  const { servers, defaultId, error } = await loadServers(state)
  const known = [...servers.keys()]
  if (error) {
    throw new Error(`cannot read the SSH server file (${error}). Create it as JSON: {"default":"<id>","servers":{"<id>":{"host":"...","user":"...","auth":"agent"}}}`)
  }
  const wanted = serverId ? String(serverId) : defaultId
  if (!wanted) {
    throw new Error(`no SSH server configured. Add one to ${state.configFile}: {"default":"<id>","servers":{"<id>":{"host":"host or ip","port":22,"user":"name","auth":"agent"}}}${known.length ? ` (known: ${known.join(', ')})` : ''}`)
  }
  const raw = servers.get(wanted)
  if (!raw) {
    throw new Error(`unknown server ${JSON.stringify(wanted)}; configured: ${known.length ? known.join(', ') : '(none)'} (file: ${state.configFile})`)
  }
  return normalizeTarget(state, wanted, raw)
}

/** Short `user@host:port` label for rendering. */
function hostLabel(target) {
  return `${target.user ? `${target.user}@` : ''}${target.host}:${target.port}`
}

/** Effective timeout for one call, in milliseconds. */
function timeoutMsOf(requestedSec, target) {
  const seconds = Number(requestedSec) > 0 ? Number(requestedSec) : target.defaultTimeoutSec
  return clamp(seconds, 1, MAX_TIMEOUT_SEC) * 1000
}

/** Abort-aware execution context shared by every tool body. */
function signalOf(exec) {
  return exec && typeof exec === 'object' ? exec.signal : undefined
}

/** Map a non-GNU `find -printf` failure into one `ls -lA` fallback read. */
function parseFindListing(stdout) {
  const entries = []
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const parts = record.split('\t')
    if (parts.length < 5) continue
    const [kind, size, mtimeSec, mode, ...rest] = parts
    const name = rest.join('\t')
    if (!name || name === '.' || name === '..') continue
    entries.push({
      name,
      type: kind === 'd' ? 'dir' : kind === 'f' ? 'file' : kind === 'l' ? 'link' : 'other',
      size: Number(size) || 0,
      mode,
      mtimeSec: Math.round(Number(mtimeSec) || 0),
      mtime: new Date((Number(mtimeSec) || 0) * 1000).toISOString(),
    })
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name))
}

/** Parse a plain `ls -lA` listing as the portable fallback. */
function parseLsListing(stdout) {
  const entries = []
  for (const line of stdout.split('\n')) {
    if (!line || /^total\s/.test(line)) continue
    const match = line.match(/^([-dlbcps])([rwxsStT-]{9})[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(.+)$/)
    if (!match) continue
    const rest = match[4]
    const nameStart = rest.search(/\s+\S+\s+\S+$/)
    const stamp = nameStart >= 0 ? rest.slice(0, nameStart) : ''
    const name = nameStart >= 0 ? rest.slice(nameStart).trim() : rest.trim()
    if (!name || name === '.' || name === '..') continue
    const kind = match[1] === 'd' ? 'dir' : match[1] === '-' ? 'file' : match[1] === 'l' ? 'link' : 'other'
    entries.push({
      name,
      type: kind,
      size: Number(match[3]) || 0,
      mode: match[1] + match[2],
      mtimeSec: 0,
      mtime: stamp.trim(),
    })
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name))
}

/** Throw on transport-level failure; a remote non-zero exit is a normal result. */
function assertTransport(result, target, what, allowTimeout = false) {
  if (result.cancelled) throw new Error(`${what} cancelled`)
  // A deadline we imposed is a result for a caller that reports it (ssh_exec);
  // for listing or reading it means the payload is unusable, so it still fails.
  if (result.timedOut && !allowTimeout) {
    throw new Error(`${what} timed out after ${Math.max(1, Math.round(result.durationMs / 1000))}s on ${hostLabel(target)}`)
  }
  if (result.timedOut && allowTimeout) return
  if (result.exitCode === 255) {
    const hint = result.failure || 'ssh transport error'
    throw new Error(`${what} failed for ${hostLabel(target)}: ${hint}${result.stderr ? `\n${result.stderr.trim()}` : ''}`)
  }
}

const EXIT_MARK = '__DSH_SSH_EXIT__'
/** Cap for one panel upload (decoded bytes). */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024
/** Cap for one panel download (bytes read from the remote file). */
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024

/**
 * Wrap one user command so its exit status travels as data.
 *
 * `ssh` reserves 255 for transport failures, so a remote command that simply
 * exits 255 is indistinguishable from a broken connection. Running the command
 * in a subshell and printing a sentinel afterwards keeps the command's own
 * status recoverable; a missing sentinel means the shell never got that far
 * (transport failure, kill, or a syntax error).
 *
 * @param command - command string handed to the remote shell.
 * @param cwd - optional remote directory to enter first.
 * @returns the wrapped command plus a parser for its stdout.
 */
function wrapRemoteExit(command, cwd) {
  const prefix = cwd
    ? `cd ${shellQuote(cwd)} || { printf '\n%s%s\n' '${EXIT_MARK}' 97; printf 'ssh_exec: cannot cd to %s\n' ${shellQuote(cwd)} >&2; exit 0; }; `
    : ''
  return {
    command: `${prefix}( ${command}\n ); printf '\n%s%s\n' '${EXIT_MARK}' $?`,
    parse(stdout) {
      const index = stdout.lastIndexOf(EXIT_MARK)
      if (index < 0) return { stdout, exitCode: null }
      const digits = stdout.slice(index + EXIT_MARK.length).match(/^(\d+)\n?$/)
      if (digits === null) return { stdout, exitCode: null }
      const cut = index > 0 && stdout[index - 1] === '\n' ? index - 1 : index
      return { stdout: stdout.slice(0, cut), exitCode: Number(digits[1]) }
    },
  }
}

/**
 * Write text to one remote file through stdin.
 * @returns the resulting file size and whether it was appended.
 */
async function remoteWrite(target, path, content, options = {}) {
  const quoted = shellQuote(path)
  const preface = options.createParents ? `mkdir -p $(dirname ${quoted}) && ` : ''
  const redirect = options.append ? 'cat >>' : 'cat >'
  const result = await sshRun(target, `${preface}${redirect} ${quoted} && wc -c < ${quoted}`, {
    timeoutMs: options.timeoutMs ?? timeoutMsOf(undefined, target),
    signal: options.signal,
    stdinData: String(content ?? ''),
  })
  assertTransport(result, target, 'write')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `write ${path}`))
  return { bytes: Math.round(Number(result.stdout.trim()) || 0), appended: Boolean(options.append) }
}

/**
 * Write raw bytes to one remote file: base64 travels over stdin, `base64 -d`
 * decodes on the remote side (no shell quoting, no argv size limit).
 */
async function remoteWriteBase64(target, path, base64, options = {}) {
  const quoted = shellQuote(path)
  const preface = options.createParents ? `mkdir -p $(dirname ${quoted}) && ` : ''
  const result = await sshRun(target, `${preface}base64 -d > ${quoted} && wc -c < ${quoted}`, {
    timeoutMs: options.timeoutMs ?? timeoutMsOf(undefined, target),
    signal: options.signal,
    stdinData: String(base64 ?? ''),
  })
  assertTransport(result, target, 'upload')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `upload ${path}`))
  return { bytes: Math.round(Number(result.stdout.trim()) || 0) }
}

/**
 * Resolve one server's remote login home, cached per server identity.
 *
 * The fence needs an absolute base to turn a relative remote path into
 * something it can compare, and a relative path is common in agent calls.
 * @param state - shared row state.
 * @param target - resolved server target.
 * @returns the absolute remote home, or `''` when it cannot be determined.
 */
async function remoteHome(state, target) {
  const key = `${target.id}|${target.host}|${target.port}|${target.user}`
  const cached = state.remoteHomes.get(key)
  if (cached !== undefined) return cached
  const result = await sshRun(target, 'printf %s "$HOME"', { timeoutMs: timeoutMsOf(undefined, target) })
  assertTransport(result, target, 'resolve remote home')
  const home = result.exitCode === 0 ? result.stdout.trim() : ''
  const resolved = home.startsWith('/') ? normalizePosixPath(home) : ''
  state.remoteHomes.set(key, resolved)
  return resolved
}

/**
 * Turn one remote path into the absolute form the fence compares.
 * @param state - shared row state.
 * @param target - resolved server target.
 * @param path - the remote path as the caller wrote it.
 * @returns the absolute path, or `''` when a relative path cannot be resolved.
 */
async function resolveRemoteAbsolute(state, target, path) {
  const raw = String(path ?? '').trim()
  if (raw.startsWith('/')) return normalizePosixPath(raw)
  const home = await remoteHome(state, target)
  if (!home) return ''
  const tail = raw === '~' ? '' : raw.startsWith('~/') ? raw.slice(2) : raw
  return normalizePosixPath(`${home}/${tail}`)
}

/**
 * Check one remote write against the fence.
 *
 * The allowed root is the server's own `root` when it declares one, and the
 * remote login home otherwise — so a server without an explicit root still
 * keeps writes inside the account's own space instead of the whole host.
 * @param state - shared row state.
 * @param fence - the fence this call runs under.
 * @param target - resolved server target.
 * @param path - the remote path the write targets.
 * @param what - the human-readable subject of the request.
 */
async function assertRemoteWrite(state, fence, target, path, what) {
  if (fence.mode === 'off' || fence.mode === 'danger-full-access') return
  const root = target.root || await remoteHome(state, target)
  const candidate = await resolveRemoteAbsolute(state, target, path)
  fence.assertRemotePath(root, candidate, what)
}

/**
 * Read at most `maxBytes` of one remote file as base64.
 * @returns the payload plus the real file size and truncation flag.
 */
async function remoteReadBase64(target, path, maxBytes = MAX_DOWNLOAD_BYTES) {
  const limit = clamp(Number(maxBytes) > 0 ? Number(maxBytes) : MAX_DOWNLOAD_BYTES, 1024, MAX_DOWNLOAD_BYTES)
  const quoted = shellQuote(path)
  const result = await sshRun(
    target,
    `bytes=$(wc -c < ${quoted} 2>/dev/null) || { printf 'cannot read %s\n' ${quoted} >&2; exit 4; }; `
      + `printf '%s\n' "$bytes"; printf 'BODY:'; head -c ${limit} ${quoted} | base64 | tr -d '\n'`,
    { timeoutMs: timeoutMsOf(undefined, target), maxStdoutBytes: limit * 2 + 65536 },
  )
  assertTransport(result, target, 'download')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `download ${path}`))
  const marker = result.stdout.indexOf('BODY:')
  if (marker < 0) throw new Error(`download ${path}: unexpected remote response`)
  const total = Number(result.stdout.slice(0, marker).trim())
  const base64 = result.stdout.slice(marker + 'BODY:'.length)
  return {
    base64,
    bytes: Math.round(Number.isFinite(total) ? total : 0),
    truncated: Number.isFinite(total) ? total > limit : false,
  }
}

/** Remove one remote path. */
async function remoteRemove(target, path, recursive) {
  const result = await sshRun(target, `rm ${recursive ? '-rf' : '-f'} -- ${shellQuote(path)}`, {
    timeoutMs: timeoutMsOf(undefined, target),
  })
  assertTransport(result, target, 'remove')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `remove ${path}`))
}

/** Create one remote directory (parents included). */
async function remoteMkdir(target, path) {
  const result = await sshRun(target, `mkdir -p -- ${shellQuote(path)}`, {
    timeoutMs: timeoutMsOf(undefined, target),
  })
  assertTransport(result, target, 'mkdir')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `mkdir ${path}`))
}

/**
 * Merge one server record into the servers file and rewrite it atomically.
 * Passwords never enter this file: the form only records `passwordEnv` names.
 * @returns the rewritten configuration.
 */
async function saveServerConfig(state, record) {
  const file = state.configFile
  let parsed = undefined
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const current = parsed !== undefined && parsed !== null && typeof parsed === 'object' ? parsed : {}
  const servers = current.servers !== undefined && current.servers !== null
    && typeof current.servers === 'object' && !Array.isArray(current.servers) ? current.servers : {}
  const id = String(record.id ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new Error('server id must be 1-64 chars of letters, digits, dot, underscore or dash')
  }
  const host = String(record.host ?? '').trim()
  if (!host) throw new Error('host is required')
  const auth = ['agent', 'keyfile', 'password'].includes(record.auth) ? record.auth : 'agent'
  const entry = { host }
  const port = Number(record.port)
  if (Number.isFinite(port) && port > 0 && port !== 22) entry.port = Math.round(port)
  else if (Number.isFinite(port) && port > 0) entry.port = Math.round(port)
  const user = String(record.user ?? '').trim()
  if (user) entry.user = user
  const root = String(record.root ?? '').trim()
  if (root) {
    if (!root.startsWith('/')) throw new Error('root must be an absolute remote path, e.g. /home/me/project')
    entry.root = normalizePosixPath(root)
  }
  entry.auth = auth
  if (auth === 'keyfile') {
    const identityFile = String(record.identityFile ?? '').trim()
    if (identityFile) entry.identityFile = identityFile
  }
  if (auth === 'password') {
    const passwordEnv = String(record.passwordEnv ?? '').trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(passwordEnv)) {
      throw new Error('password auth needs an environment variable name (passwordEnv) for the DSH host process')
    }
    entry.passwordEnv = passwordEnv
  }
  servers[id] = entry
  const next = {
    default: record.setDefault === true || !current.default ? id : String(current.default),
    servers,
  }
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, file)
  return next
}

const serverParameter = {
  type: 'string',
  description: 'Configured server id from servers.json. Omit to use the file\'s "default" entry.',
}

/** Base path of the authenticated panel API (shared `/api` channel). */
const API_BASE = '/api/dsh-ssh-remote'

/** One server record without any credential material. */
function describeServer(id, raw) {
  return {
    id,
    host: String(raw?.host ?? ''),
    port: Number(raw?.port) > 0 ? Number(raw.port) : 22,
    user: String(raw?.user ?? ''),
    auth: String(raw?.auth ?? (raw?.password || raw?.passwordEnv ? 'password' : raw?.identityFile ? 'keyfile' : 'agent')),
    root: String(raw?.root ?? ''),
  }
}

/**
 * List one remote directory as structured entries.
 * Shared by the `ssh_ls` tool and the panel API.
 * @param target - resolved server target.
 * @param path - remote directory.
 * @param options - `{ timeoutMs, signal }`.
 * @returns entries sorted by name.
 */
async function remoteListing(target, path, options = {}) {
  const runOptions = { timeoutMs: options.timeoutMs ?? timeoutMsOf(undefined, target), signal: options.signal }
  const quoted = shellQuote(path)
  const primary = await sshRun(
    target,
    `cd ${quoted} && find . -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%m\\t%f\\0'`,
    runOptions,
  )
  assertTransport(primary, target, 'ssh_ls')
  if (primary.exitCode === 0) return parseFindListing(primary.stdout)
  const fallback = await sshRun(target, `LC_ALL=C ls -lA ${quoted}`, runOptions)
  if (fallback.exitCode !== 0) throw new Error(remoteError(fallback, `ssh_ls ${path}`))
  return parseLsListing(fallback.stdout)
}

/**
 * Read one remote file (whole prefix or a 1-based line window).
 * Shared by the `ssh_read` tool and the panel API.
 * @param target - resolved server target.
 * @param path - remote file path.
 * @param request - `{ offset, limit, maxBytes }`.
 * @param options - `{ timeoutMs, signal }`.
 * @returns content, byte size, truncation and the line range label.
 */
async function remoteRead(target, path, request = {}, options = {}) {
  const maxBytes = clamp(Number(request.maxBytes) > 0 ? Number(request.maxBytes) : MAX_READ_BYTES, 1024, MAX_READ_BYTES)
  const quoted = shellQuote(path)
  const offset = Number(request.offset) > 0 ? Math.max(1, Math.round(Number(request.offset))) : 0
  const limit = Number(request.limit) > 0 ? Math.max(1, Math.round(Number(request.limit))) : 0
  const body = offset || limit
    ? `sed -n '${offset || 1},${setupEnd(offset, limit)}p' ${quoted} | head -c ${maxBytes}`
    : `head -c ${maxBytes} ${quoted}`
  const result = await sshRun(
    target,
    `bytes=$(wc -c < ${quoted} 2>/dev/null) || { printf 'ssh_read: cannot read %s (missing, directory, or permission denied)\\n' ${quoted} >&2; exit 4; }; `
      + `printf 'BYTES:%s\\n' "$bytes"; printf 'BODY:'; ${body}`,
    {
      timeoutMs: options.timeoutMs ?? timeoutMsOf(undefined, target),
      signal: options.signal,
      maxStdoutBytes: maxBytes + 4096,
    },
  )
  assertTransport(result, target, 'ssh_read')
  if (result.exitCode !== 0) throw new Error(remoteError(result, `ssh_read ${path}`))
  const marker = result.stdout.indexOf('BODY:')
  const header = marker >= 0 ? result.stdout.slice(0, marker) : ''
  const content = marker >= 0 ? result.stdout.slice(marker + 'BODY:'.length) : result.stdout
  const bytes = Number(header.replace('BYTES:', '').trim())
  if (marker < 0 || !Number.isFinite(bytes) || bytes < 0) {
    throw new Error(`ssh_read ${path}: cannot read that file on ${hostLabel(target)}${result.stderr ? `\n${result.stderr.trim()}` : ''}`)
  }
  const truncated = offset || limit ? byteLength(content) >= maxBytes : bytes > byteLength(content)
  const end = setupEnd(offset, limit)
  return {
    content,
    bytes: Math.round(bytes),
    truncated,
    lineRange: offset || limit ? `${offset || 1}-${end === '$' ? 'end' : end}` : '',
  }
}

/** Register every model-facing tool on this row's context. */
export function apply(ctx, config) {
  const state = createState(config)

  /** Register one definition under the row's fiber so unload disposes it. */
  const register = (definition) => ctx.effect(() => ctx.tools.register(definition))

  // The sandbox-policy service is optional: a profile without it has no mode
  // to inherit, and the fence then stays open rather than inventing a
  // restriction the host never asked for.
  let sandboxPolicy = null
  ctx.inject(['sandboxPolicy'], (policyCtx) => {
    sandboxPolicy = policyCtx.sandboxPolicy ?? null
  })

  /**
   * Build the fence one tool call runs under.
   * @param exec - the tool execution context.
   * @returns the fence for that call.
   */
  const fenceOf = (exec) => {
    const agent = exec && exec.agent && typeof exec.agent === 'object' ? exec.agent : undefined
    let policy = sandboxPolicy
    // The Agent's own context is the one the host resolves its providers from
    // (see dsh-api-terminal-controller); fall back to this row's context when
    // a call carries no Agent.
    for (const source of [agent && agent.ctx, ctx]) {
      if (policy || !source || typeof source.get !== 'function') continue
      try {
        policy = source.get('sandboxPolicy') ?? null
      } catch {
        policy = null
      }
    }
    return createFence({ setting: state.sandbox, policy, session: agent && agent.session })
  }

  register({
    name: 'ssh_exec',
    description: [
      'Run a shell command on a remote server over SSH (system OpenSSH client).',
      'Returns stdout, stderr and the remote exit code. A non-zero remote exit code — including 255 — is a',
      'normal result; only a transport or authentication failure raises an error. Hitting timeoutSec returns',
      'timedOut with exitCode 124: the local ssh client is killed, the remote process may keep running.',
      'May be refused when the Session runs under a read-only sandbox policy.',
      'Servers are configured in the JSON file named by ssh_status.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command string executed by the remote login shell.' },
        server: serverParameter,
        cwd: { type: 'string', description: 'Remote directory to change into before running the command.' },
        timeoutSec: { type: 'integer', description: `Wall-clock budget in seconds (default ${DEFAULT_COMMAND_TIMEOUT_SEC}).` },
      },
      required: ['command'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          exitCode: { type: 'integer' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
          timedOut: { type: 'boolean' },
          durationMs: { type: 'integer' },
        },
        required: ['server', 'host', 'exitCode', 'stdout', 'stderr', 'truncated', 'timedOut', 'durationMs'],
        additionalProperties: false,
      },
      render(args, value) {
        const head = `[${value.server} ${value.host}] exit=${value.exitCode} ${Math.round(value.durationMs / 1000)}s`
          + `${value.timedOut ? ' TIMED OUT' : ''}${value.truncated ? ' (output truncated)' : ''}`
        const parts = [head]
        if (value.timedOut) parts.push('(deadline hit: local ssh was killed, the remote process may still be running)')
        if (value.stdout) parts.push(value.stdout.replace(/\s+$/, ''))
        if (value.stderr) parts.push(`--- stderr ---\n${value.stderr.replace(/\s+$/, '')}`)
        if (!value.stdout && !value.stderr) parts.push('(no output)')
        return text(parts.join('\n'))
      },
    },
    async execute(args, exec) {
      fenceOf(exec).assertAllows('exec', 'ssh_exec')
      const target = await resolveTarget(state, args.server)
      const wrapped = wrapRemoteExit(String(args.command), args.cwd ? String(args.cwd) : '')
      const result = await sshRun(target, wrapped.command, {
        timeoutMs: timeoutMsOf(args.timeoutSec, target),
        signal: signalOf(exec),
        maxStdoutBytes: MAX_STDOUT_BYTES,
        maxStderrBytes: MAX_STDERR_BYTES,
      })
      const parsed = wrapped.parse(result.stdout)
      const timedOut = Boolean(result.timedOut)
      // No sentinel means the remote shell never reported back: a transport
      // failure unless our own deadline explains it.
      if (parsed.exitCode === null && !timedOut) assertTransport(result, target, 'ssh_exec')
      return {
        server: target.id,
        host: hostLabel(target),
        exitCode: timedOut ? 124 : parsed.exitCode ?? result.exitCode,
        stdout: parsed.stdout,
        stderr: result.stderr,
        truncated: result.stdoutTruncated || result.stderrTruncated,
        timedOut,
        durationMs: result.durationMs,
      }
    },
  })

  register({
    name: 'ssh_ls',
    description: [
      'List one directory on a remote server over SSH.',
      'Returns structured entries (name, type, size, mode, mtime) sorted by name.',
      'Uses GNU find when available and falls back to `ls -lA` on other remote systems.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Remote directory to list (default: the login home directory).' },
        server: serverParameter,
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          path: { type: 'string' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                type: { type: 'string' },
                size: { type: 'integer' },
                mode: { type: 'string' },
                mtime: { type: 'string' },
                mtimeSec: { type: 'integer' },
              },
              required: ['name', 'type', 'size', 'mode', 'mtime', 'mtimeSec'],
              additionalProperties: false,
            },
          },
          count: { type: 'integer' },
        },
        required: ['server', 'host', 'path', 'entries', 'count'],
        additionalProperties: false,
      },
      render(args, value) {
        const lines = [`[${value.server} ${value.host}] ${value.path} — ${value.count} entries`]
        for (const entry of value.entries) {
          const suffix = entry.type === 'dir' ? '/' : entry.type === 'link' ? '@' : ''
          lines.push(`${entry.type.padEnd(5)} ${String(entry.size).padStart(10)}  ${entry.mtime}  ${entry.name}${suffix}`)
        }
        if (value.count === 0) lines.push('(empty)')
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const target = await resolveTarget(state, args.server)
      const path = String(args.path || '.')
      const entries = await remoteListing(target, path, { signal: signalOf(exec) })
      return {
        server: target.id,
        host: hostLabel(target),
        path,
        entries,
        count: entries.length,
      }
    },
  })

  register({
    name: 'ssh_read',
    description: [
      'Read a file from a remote server over SSH.',
      'Without offset/limit it returns the first maxBytes of the file;',
      'with offset/limit it returns a 1-based line range. The total file size is always reported.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute (or home-relative) remote file path.' },
        server: serverParameter,
        offset: { type: 'integer', description: '1-based first line to return (switches to line-range mode).' },
        limit: { type: 'integer', description: 'Number of lines to return in line-range mode.' },
        maxBytes: { type: 'integer', description: 'Byte cap for the returned content (default and maximum 1048576).' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          path: { type: 'string' },
          content: { type: 'string' },
          bytes: { type: 'integer' },
          truncated: { type: 'boolean' },
          lineRange: { type: 'string' },
        },
        required: ['server', 'host', 'path', 'content', 'bytes', 'truncated', 'lineRange'],
        additionalProperties: false,
      },
      render(args, value) {
        const head = `[${value.server} ${value.host}] ${value.path} — ${value.bytes} bytes`
          + `${value.lineRange ? `, lines ${value.lineRange}` : ''}${value.truncated ? ' (truncated)' : ''}`
        return text(`${head}\n${value.content}`)
      },
    },
    async execute(args, exec) {
      const target = await resolveTarget(state, args.server)
      const maxBytes = clamp(Number(args.maxBytes) > 0 ? Number(args.maxBytes) : MAX_READ_BYTES, 1024, MAX_READ_BYTES)
      const read = await remoteRead(
        target,
        String(args.path),
        { offset: args.offset, limit: args.limit, maxBytes },
        { signal: signalOf(exec) },
      )
      return {
        server: target.id,
        host: hostLabel(target),
        path: String(args.path),
        ...read,
      }
    },
  })

  register({
    name: 'ssh_write',
    description: [
      'Write text to a file on a remote server over SSH (content is piped over stdin).',
      'Overwrites by default; set append to append. Returns the resulting file size.',
      'May be refused when the Session runs under a read-only sandbox policy, and the target path may have to',
      'stay inside the server\'s writable root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Remote file path.' },
        content: { type: 'string', description: 'Text to write; a string may be empty.' },
        server: serverParameter,
        append: { type: 'boolean', description: 'Append instead of overwriting.' },
        createParents: { type: 'boolean', description: 'Create missing parent directories first.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'integer' },
          appended: { type: 'boolean' },
        },
        required: ['server', 'host', 'path', 'bytes', 'appended'],
        additionalProperties: false,
      },
      render(args, value) {
        return text(`[${value.server} ${value.host}] ${value.appended ? 'appended to' : 'wrote'} ${value.path} — ${value.bytes} bytes total`)
      },
    },
    async execute(args, exec) {
      const fence = fenceOf(exec)
      fence.assertAllows('write-remote', 'ssh_write')
      const target = await resolveTarget(state, args.server)
      const path = String(args.path)
      await assertRemoteWrite(state, fence, target, path, `ssh_write ${path}`)
      const written = await remoteWrite(target, path, args.content, {
        append: Boolean(args.append),
        createParents: Boolean(args.createParents),
        signal: signalOf(exec),
      })
      return {
        server: target.id,
        host: hostLabel(target),
        path,
        bytes: written.bytes,
        appended: written.appended,
      }
    },
  })

  register({
    name: 'ssh_upload',
    description: [
      'Upload one local file or directory to a remote server over SCP. Paths may not contain option-like leading dashes.',
      'May be refused when the Session runs under a read-only sandbox policy, and the target path may have to',
      'stay inside the server\'s writable root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        localPath: { type: 'string', description: 'Source path on the DSH host (absolute, or ~).' },
        remotePath: { type: 'string', description: 'Destination path on the remote server.' },
        server: serverParameter,
      },
      required: ['localPath', 'remotePath'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          direction: { type: 'string' },
          localPath: { type: 'string' },
          remotePath: { type: 'string' },
          bytes: { type: 'integer' },
        },
        required: ['server', 'host', 'direction', 'localPath', 'remotePath', 'bytes'],
        additionalProperties: false,
      },
      render(args, value) {
        return text(`[${value.server} ${value.host}] uploaded ${value.localPath} → ${value.remotePath} (${value.bytes} bytes)`)
      },
    },
    async execute(args, exec) {
      const fence = fenceOf(exec)
      fence.assertAllows('write-remote', 'ssh_upload')
      const target = await resolveTarget(state, args.server)
      const localPath = expandPath(args.localPath, process.cwd())
      if (!existsSync(localPath)) throw new Error(`ssh_upload: local path ${localPath} does not exist`)
      const remotePath = String(args.remotePath)
      await assertRemoteWrite(state, fence, target, remotePath, `ssh_upload ${remotePath}`)
      const mkdirResult = await sshRun(target, `mkdir -p ${shellQuote(dirname(remotePath))}`, {
        timeoutMs: timeoutMsOf(undefined, target),
        signal: signalOf(exec),
      })
      assertTransport(mkdirResult, target, 'ssh_upload')
      const result = await scpTransfer(target, 'upload', localPath, remotePath, {
        timeoutMs: timeoutMsOf(undefined, target),
        signal: signalOf(exec),
      })
      assertTransport(result, target, 'ssh_upload')
      if (result.exitCode !== 0) throw new Error(remoteError(result, `ssh_upload ${localPath}`))
      const stat = statSync(localPath)
      return {
        server: target.id,
        host: hostLabel(target),
        direction: 'upload',
        localPath,
        remotePath,
        bytes: stat.isDirectory() ? 0 : stat.size,
      }
    },
  })

  register({
    name: 'ssh_download',
    description: [
      'Download one remote file or directory to the DSH host over SCP. Missing local parent directories are created.',
      'May be refused when the Session runs under a read-only sandbox policy, and the destination may have to',
      'stay inside the Session\'s workspace root.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        remotePath: { type: 'string', description: 'Source path on the remote server.' },
        localPath: { type: 'string', description: 'Destination path on the DSH host (absolute, or ~).' },
        server: serverParameter,
      },
      required: ['remotePath', 'localPath'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          host: { type: 'string' },
          direction: { type: 'string' },
          localPath: { type: 'string' },
          remotePath: { type: 'string' },
          bytes: { type: 'integer' },
        },
        required: ['server', 'host', 'direction', 'localPath', 'remotePath', 'bytes'],
        additionalProperties: false,
      },
      render(args, value) {
        return text(`[${value.server} ${value.host}] downloaded ${value.remotePath} → ${value.localPath} (${value.bytes} bytes)`)
      },
    },
    async execute(args, exec) {
      const fence = fenceOf(exec)
      fence.assertAllows('write-local', 'ssh_download')
      const target = await resolveTarget(state, args.server)
      const localPath = expandPath(args.localPath, process.cwd())
      const remotePath = String(args.remotePath)
      fence.assertLocalPath(localPath, `ssh_download ${remotePath}`)
      await mkdir(dirname(localPath), { recursive: true })
      const result = await scpTransfer(target, 'download', localPath, remotePath, {
        timeoutMs: timeoutMsOf(undefined, target),
        signal: signalOf(exec),
      })
      assertTransport(result, target, 'ssh_download')
      if (result.exitCode !== 0) throw new Error(remoteError(result, `ssh_download ${remotePath}`))
      const stat = existsSync(localPath) ? statSync(localPath) : undefined
      return {
        server: target.id,
        host: hostLabel(target),
        direction: 'download',
        localPath,
        remotePath,
        bytes: stat && stat.isFile() ? stat.size : 0,
      }
    },
  })

  register({
    name: 'ssh_status',
    description: [
      'Show the SSH server configuration this row resolved and test each entry by running one remote probe.',
      'Reports the servers file path (where to add host/user/auth), the effective default server,',
      'and per-server connectivity, authentication and remote identity. Call this first when SSH setup is unknown.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        server: serverParameter,
        probe: { type: 'boolean', description: 'Run a login probe per server (default true).' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          configFile: { type: 'string' },
          configError: { type: 'string' },
          defaultServer: { type: 'string' },
          dataDir: { type: 'string' },
          knownHostsFile: { type: 'string' },
          servers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                host: { type: 'string' },
                port: { type: 'integer' },
                user: { type: 'string' },
                auth: { type: 'string' },
                root: { type: 'string' },
                ok: { type: 'boolean' },
                identity: { type: 'string' },
                error: { type: 'string' },
              },
              required: ['id', 'host', 'port', 'user', 'auth', 'root', 'ok', 'identity', 'error'],
              additionalProperties: false,
            },
          },
          sandboxMode: { type: 'string' },
          sandboxSource: { type: 'string' },
        },
        required: ['configFile', 'configError', 'defaultServer', 'dataDir', 'knownHostsFile', 'sandboxMode', 'sandboxSource', 'servers'],
        additionalProperties: false,
      },
      render(args, value) {
        const lines = [
          `servers file: ${value.configFile}${existsSync(value.configFile) ? '' : ' (missing)'}`,
          `default server: ${value.defaultServer || '(none)'}`,
          `data dir: ${value.dataDir}`,
          `known_hosts: ${value.knownHostsFile}`,
          `sandbox: ${value.sandboxMode} (${value.sandboxSource})`,
        ]
        if (value.configError) lines.push(`config error: ${value.configError}`)
        if (value.servers.length === 0) {
          lines.push('', 'No servers configured yet. Write the file above, e.g.')
          lines.push('{"default":"prod","servers":{"prod":{"host":"203.0.113.10","port":22,"user":"root","auth":"agent"}}}')
        }
        for (const entry of value.servers) {
          lines.push('', `${entry.id} — ${entry.user ? `${entry.user}@` : ''}${entry.host}:${entry.port} (auth=${entry.auth}) ${entry.ok ? 'OK' : 'FAILED'}`)
          lines.push(`  writable root: ${entry.root || '(remote login home)'}`)
          if (entry.identity) lines.push(`  ${entry.identity}`)
          if (entry.error) lines.push(`  ${entry.error}`)
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const { servers, defaultId, error } = await loadServers(state)
      const fence = fenceOf(exec)
      const wanted = args.server ? String(args.server) : ''
      const ids = wanted ? [wanted] : [...servers.keys()]
      const probe = args.probe !== false
      const results = []
      for (const id of ids) {
        const raw = servers.get(id)
        if (!raw) {
          results.push({ id, host: '', port: 0, user: '', auth: '', root: '', ok: false, identity: '', error: `unknown server; configured: ${[...servers.keys()].join(', ') || '(none)'}` })
          continue
        }
        const base = {
          id,
          host: String(raw.host ?? ''),
          port: Number(raw.port) > 0 ? Number(raw.port) : 22,
          user: String(raw.user ?? ''),
          auth: String(raw.auth ?? (raw.password || raw.passwordEnv ? 'password' : raw.identityFile ? 'keyfile' : 'agent')),
          root: '',
          ok: false,
          identity: '',
          error: '',
        }
        try {
          base.root = normalizeServerRoot(raw.root, id)
        } catch (cause) {
          base.error = cause instanceof Error ? cause.message : String(cause)
        }
        if (!probe) {
          results.push(base)
          continue
        }
        try {
          const target = normalizeTarget(state, id, raw)
          const result = await sshRun(target, 'printf "%s" "$(whoami)@$(uname -n) $(uname -sr)"', {
            timeoutMs: Math.max(1, state.statusTimeoutSec) * 1000,
            signal: signalOf(exec),
            maxStdoutBytes: 4096,
            maxStderrBytes: 8192,
          })
          const ok = result.exitCode === 0 && !result.timedOut && !result.cancelled
          results.push({
            ...base,
            ok,
            identity: ok ? result.stdout.trim() : '',
            error: ok
              ? ''
              : result.failure || result.stderr.trim().split('\n').filter(Boolean).slice(-1)[0] || `exit ${result.exitCode}`,
          })
        } catch (cause) {
          results.push({ ...base, ok: false, error: cause instanceof Error ? cause.message : String(cause) })
        }
      }
      return {
        configFile: state.configFile,
        configError: error,
        defaultServer: wanted || defaultId,
        dataDir: state.dataDir,
        knownHostsFile: state.knownHostsFile,
        sandboxMode: fence.mode,
        sandboxSource: fence.source,
        servers: results,
      }
    },
  })

  // ── panel API ─────────────────────────────────────────────────────────────
  // Exact Fetch routes on the authenticated `/api` channel, used by the
  // right-sidebar panel. The browser never speaks SSH: these handlers reuse the
  // same target resolution and remote helpers as the model tools, and
  // Connection applies its own browser authentication and Host/Origin checks.
  //
  // `ctx.inject` rather than `ctx.get`: Connection may still be initializing
  // when this row activates, and a `ctx.get` miss would skip registration
  // permanently. The callback runs as soon as the service is available; a
  // profile without it (headless) simply keeps the tool surface only.
  ctx.inject(['connection'], (panelCtx) => {
    const fetchChannel = panelCtx.connection && panelCtx.connection.fetch
    if (fetchChannel === undefined || typeof fetchChannel.register !== 'function') return

    const json = (payload) => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
    const route = (path, handler) => panelCtx.effect(() => fetchChannel.register({
      path,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          return json({ ok: true, value: await handler(request) })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    }), `ssh-remote: ${path}`)

    const body = async (request) => {
      const parsed = await request.json().catch(() => undefined)
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    }

    route(`${API_BASE}/servers`, async () => {
      const loaded = await loadServers(state)
      return {
        servers: [...loaded.servers].map(([id, raw]) => describeServer(id, raw)),
        default: loaded.defaultId,
        configFile: state.configFile,
        configError: loaded.error,
      }
    })

    route(`${API_BASE}/ls`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, typeof payload.server === 'string' && payload.server ? payload.server : undefined)
      const path = typeof payload.path === 'string' && payload.path ? payload.path : '.'
      const entries = await remoteListing(target, path, { timeoutMs: timeoutMsOf(undefined, target) })
      return { server: target.id, host: hostLabel(target), path, entries }
    })

    route(`${API_BASE}/read`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, typeof payload.server === 'string' && payload.server ? payload.server : undefined)
      const path = typeof payload.path === 'string' ? payload.path : ''
      if (!path) throw new Error('read requires a path')
      const read = await remoteRead(
        target,
        path,
        {
          offset: Number(payload.offset) > 0 ? Number(payload.offset) : undefined,
          limit: Number(payload.limit) > 0 ? Number(payload.limit) : undefined,
          maxBytes: Number(payload.maxBytes) > 0 ? Number(payload.maxBytes) : undefined,
        },
        { timeoutMs: timeoutMsOf(undefined, target) },
      )
      return { server: target.id, host: hostLabel(target), path, ...read }
    })

    // ── mutations used by the panel's toolbar and row actions ──────────────
    const serverArg = (payload) => (typeof payload.server === 'string' && payload.server ? payload.server : undefined)

    route(`${API_BASE}/mkdir`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, serverArg(payload))
      const path = typeof payload.path === 'string' ? payload.path.trim() : ''
      if (!path) throw new Error('mkdir requires a path')
      await remoteMkdir(target, path)
      return { server: target.id, path }
    })

    route(`${API_BASE}/remove`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, serverArg(payload))
      const path = typeof payload.path === 'string' ? payload.path.trim() : ''
      if (!path || path === '/' || path === '.') throw new Error('remove requires a concrete path')
      const recursive = payload.recursive === true
      await remoteRemove(target, path, recursive)
      return { server: target.id, path, recursive }
    })

    route(`${API_BASE}/write`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, serverArg(payload))
      const path = typeof payload.path === 'string' ? payload.path.trim() : ''
      if (!path) throw new Error('write requires a path')
      const written = await remoteWrite(target, path, typeof payload.content === 'string' ? payload.content : '', {
        append: payload.append === true,
        createParents: payload.createParents !== false,
      })
      return { server: target.id, path, ...written }
    })

    route(`${API_BASE}/upload`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, serverArg(payload))
      const path = typeof payload.path === 'string' ? payload.path.trim() : ''
      if (!path) throw new Error('upload requires a path')
      const base64 = typeof payload.contentBase64 === 'string' ? payload.contentBase64 : ''
      if (!base64) throw new Error('upload requires contentBase64')
      if (Math.floor((base64.length * 3) / 4) > MAX_UPLOAD_BYTES) {
        throw new Error(`upload exceeds ${MAX_UPLOAD_BYTES} bytes`)
      }
      const written = await remoteWriteBase64(target, path, base64, { createParents: payload.createParents !== false })
      return { server: target.id, path, ...written }
    })

    route(`${API_BASE}/download`, async (request) => {
      const payload = await body(request)
      const target = await resolveTarget(state, serverArg(payload))
      const path = typeof payload.path === 'string' ? payload.path.trim() : ''
      if (!path) throw new Error('download requires a path')
      const read = await remoteReadBase64(target, path, payload.maxBytes)
      return { server: target.id, host: hostLabel(target), path, ...read }
    })

    route(`${API_BASE}/config`, async (request) => {
      const payload = await body(request)
      const next = await saveServerConfig(state, payload)
      const servers = next.servers !== null && typeof next.servers === 'object' ? next.servers : {}
      return {
        servers: Object.entries(servers).map(([id, raw]) => describeServer(id, raw)),
        default: typeof next.default === 'string' ? next.default : '',
        configFile: state.configFile,
        configError: '',
      }
    })
  })
}

/** `sed -n` range end for a 1-based line window. */
function setupEnd(offset, limit) {
  if (!offset) return limit ? String(limit) : '$'
  return limit ? String(offset + limit - 1) : '$'
}

/** One-line remote failure message from a non-zero exit. */
function remoteError(result, what) {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`
  return `${what}: remote command failed (exit ${result.exitCode}): ${detail.split('\n').slice(-3).join(' ')}`
}

/** Kernel-of-record for the package: what a loader needs to know. */
export default { name, inject, apply }
