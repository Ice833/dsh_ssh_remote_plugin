/**
 * Low-level process, SSH and SCP mechanics for `dsh-ssh-remote`.
 *
 * Dependency-free on purpose: only `node:` builtins, so the package resolves
 * and loads from any anchor without a node_modules tree of its own.
 *
 * @module dsh-ssh-remote/ssh
 */

import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Seconds to wait for the TCP/SSH handshake before giving up. */
export const DEFAULT_CONNECT_TIMEOUT_SEC = 10
/** Seconds to wait for one remote command before killing it. */
export const DEFAULT_COMMAND_TIMEOUT_SEC = 60
/** Hard cap on captured stdout for one call. */
export const MAX_STDOUT_BYTES = 256 * 1024
/** Hard cap on captured stderr for one call. */
export const MAX_STDERR_BYTES = 64 * 1024

const KILL_GRACE_MS = 1500

/** Quote one value for a POSIX shell (single-quote form, always safe). */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * Build the argv for one `ssh` invocation.
 * @param target - resolved server target (host/port/user/auth/...).
 * @param remoteCommand - command string for the remote shell.
 * @returns argv passed to spawn (argv[0] is `ssh`).
 */
export function buildSshArgs(target, remoteCommand) {
  const destination = target.user ? `${target.user}@${target.host}` : String(target.host)
  if (destination.startsWith('-')) throw new Error(`invalid ssh destination ${JSON.stringify(destination)}`)
  const args = []
  const connectTimeout = Math.max(1, Math.round(target.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC))
  args.push('-o', `ConnectTimeout=${connectTimeout}`)
  args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3')
  args.push('-o', `StrictHostKeyChecking=${strictHostKeyValue(target.hostKeyPolicy)}`)
  if (target.knownHostsFile) args.push('-o', `UserKnownHostsFile=${target.knownHostsFile}`)
  args.push('-o', 'LogLevel=ERROR')
  if (target.port) args.push('-p', String(target.port))
  args.push(...authArgs(target))
  if (target.proxyJump) args.push('-J', String(target.proxyJump))
  for (const extra of target.extraArgs ?? []) args.push(String(extra))
  args.push(destination, remoteCommand)
  return args
}

/**
 * Build the argv for one `scp` invocation (recursive, both directions).
 * @param target - resolved server target.
 * @param source - local path or `remote:` reference already built by the caller.
 * @param destination - the other side of that pair.
 * @returns argv passed to spawn (argv[0] is `scp`).
 */
export function buildScpArgs(target, source, destination) {
  const args = ['-r', '-p']
  const connectTimeout = Math.max(1, Math.round(target.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC))
  args.push('-o', `ConnectTimeout=${connectTimeout}`)
  args.push('-o', `StrictHostKeyChecking=${strictHostKeyValue(target.hostKeyPolicy)}`)
  if (target.knownHostsFile) args.push('-o', `UserKnownHostsFile=${target.knownHostsFile}`)
  args.push('-o', 'LogLevel=ERROR')
  if (target.port) args.push('-P', String(target.port))
  args.push(...authArgs(target))
  if (target.proxyJump) args.push('-J', String(target.proxyJump))
  for (const extra of target.extraArgs ?? []) args.push(String(extra))
  args.push(source, destination)
  return args
}

/** Map the manifest policy name onto OpenSSH's StrictHostKeyChecking value. */
function strictHostKeyValue(policy) {
  if (policy === 'off') return 'no'
  if (policy === 'strict') return 'yes'
  return 'accept-new'
}

/** Authentication and batching options shared by ssh and scp. */
function authArgs(target) {
  const auth = target.auth ?? 'agent'
  const args = []
  if (auth === 'keyfile') {
    args.push('-i', String(target.identityFile))
    args.push('-o', 'IdentitiesOnly=yes')
    args.push('-o', `BatchMode=${target.passphrase ? 'no' : 'yes'}`)
    if (target.passphrase) args.push('-o', 'NumberOfPasswordPrompts=1')
    return args
  }
  if (auth === 'password') {
    args.push('-o', 'BatchMode=no')
    args.push('-o', 'PreferredAuthentications=password,keyboard-interactive')
    args.push('-o', 'NumberOfPasswordPrompts=1')
    return args
  }
  args.push('-o', 'BatchMode=yes')
  return args
}

/**
 * Run one child process to completion with byte-capped capture, a wall-clock
 * deadline, and caller cancellation.
 * @param command - executable name or absolute path.
 * @param args - argv tail.
 * @param options - stdin payload, deadline, signal, capture caps, extra env.
 * @returns exit facts plus captured text.
 */
export function runProcess(command, args, options = {}) {
  const {
    stdinData,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_SEC * 1000,
    signal,
    maxStdoutBytes = MAX_STDOUT_BYTES,
    maxStderrBytes = MAX_STDERR_BYTES,
    env,
  } = options

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('cancelled before start'))
      return
    }
    const startedAt = Date.now()
    let child
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...(env ?? {}) } })
    } catch (error) {
      reject(describeSpawnFailure(command, error))
      return
    }

    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let timedOut = false
    let cancelled = false
    let settled = false
    let killTimer = null
    let deadline = null

    const cleanup = () => {
      if (deadline !== null) clearTimeout(deadline)
      if (killTimer !== null) clearTimeout(killTimer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }
    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }, KILL_GRACE_MS)
      killTimer.unref?.()
    }
    const onAbort = () => {
      cancelled = true
      terminate()
    }

    child.on('error', (error) => settle(reject, describeSpawnFailure(command, error)))
    child.stdout?.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      if (stdoutBytes >= maxStdoutBytes) {
        stdoutTruncated = true
        return
      }
      const room = maxStdoutBytes - stdoutBytes
      const slice = buffer.length > room ? buffer.subarray(0, room) : buffer
      if (buffer.length > room) stdoutTruncated = true
      stdoutChunks.push(slice)
      stdoutBytes += slice.length
    })
    child.stderr?.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      if (stderrBytes >= maxStderrBytes) {
        stderrTruncated = true
        return
      }
      const room = maxStderrBytes - stderrBytes
      const slice = buffer.length > room ? buffer.subarray(0, room) : buffer
      if (buffer.length > room) stderrTruncated = true
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })
    child.on('close', (code, exitSignal) => {
      settle(resolve, {
        exitCode: typeof code === 'number' ? code : -1,
        exitSignal: exitSignal ?? '',
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutTruncated,
        stderrTruncated,
        durationMs: Date.now() - startedAt,
        timedOut,
        cancelled,
      })
    })

    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      deadline = setTimeout(() => {
        timedOut = true
        terminate()
      }, timeoutMs)
      deadline.unref?.()
    }

    if (child.stdin) {
      child.stdin.on('error', () => {
        /* the child may exit before consuming stdin (EPIPE) */
      })
      if (stdinData !== undefined && stdinData !== null) child.stdin.end(stdinData)
      else child.stdin.end()
    }
  })
}

/** Turn a spawn-level failure into an actionable message. */
function describeSpawnFailure(command, error) {
  if (error && error.code === 'ENOENT') {
    return new Error(`cannot run ${JSON.stringify(command)}: executable not found on the DSH host (install an OpenSSH client)`)
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Create a throwaway askpass helper so OpenSSH can answer a password or key
 * passphrase prompt without a terminal, then remove it.
 * @param secret - the value the helper prints.
 * @param run - callback receiving the environment overrides.
 * @returns whatever `run` resolves to.
 */
async function withAskpass(secret, run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ssh-remote-'))
  const script = join(dir, 'askpass.sh')
  await writeFile(script, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(secret)}\n`, { mode: 0o700 })
  try {
    return await run({
      SSH_ASKPASS: script,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY ?? ':0',
    })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Whether this target needs an askpass helper at all. */
function askpassSecret(target) {
  const auth = target.auth ?? 'agent'
  if (auth === 'password') return target.password ?? ''
  if (auth === 'keyfile') return target.passphrase ?? ''
  return ''
}

/**
 * Run one command on a remote host.
 * @param target - resolved server target.
 * @param remoteCommand - command string handed to the remote shell.
 * @param options - deadline, signal, stdin payload, capture caps.
 * @returns exit facts plus captured text and a normalized failure hint.
 */
export async function sshRun(target, remoteCommand, options = {}) {
  const args = buildSshArgs(target, remoteCommand)
  const secret = askpassSecret(target)
  const invoke = (env) => runProcess('ssh', args, { ...options, env })
  const result = secret ? await withAskpass(secret, invoke) : await invoke(undefined)
  return annotateFailure(result, target)
}

/**
 * Copy one path in either direction over SCP.
 * @param target - resolved server target.
 * @param direction - `'upload'` (local to remote) or `'download'`.
 * @param localPath - absolute local path.
 * @param remotePath - absolute remote path.
 * @param options - deadline and signal.
 * @returns exit facts plus captured text.
 */
export async function scpTransfer(target, direction, localPath, remotePath, options = {}) {
  const destination = target.user ? `${target.user}@${target.host}` : String(target.host)
  const remoteRef = `${destination}:${remotePath}`
  const [source, dest] = direction === 'upload' ? [localPath, remoteRef] : [remoteRef, localPath]
  const args = buildScpArgs(target, source, dest)
  const secret = askpassSecret(target)
  const invoke = (env) => runProcess('scp', args, { ...options, env })
  const result = secret ? await withAskpass(secret, invoke) : await invoke(undefined)
  return annotateFailure(result, target)
}

/** Attach a human-readable failure hint to an ssh/scp outcome. */
function annotateFailure(result, target) {
  if (result.exitCode === 0 && !result.timedOut && !result.cancelled) return { ...result, failure: '' }
  let failure = ''
  const stderr = result.stderr
  if (result.cancelled) failure = 'cancelled'
  else if (result.timedOut) failure = `timed out after ${Math.round(result.durationMs / 1000)}s`
  else if (/Permission denied/i.test(stderr)) {
    failure = `authentication failed (auth=${target.auth ?? 'agent'}); check the credential for ${target.user ?? '(default user)'}@${target.host}`
  } else if (/Host key verification failed/i.test(stderr)) {
    failure = 'host key verification failed; the server key is not in the known_hosts file'
  } else if (/Could not resolve hostname|Name or service not known/i.test(stderr)) {
    failure = `cannot resolve host ${target.host}`
  } else if (/Connection refused/i.test(stderr)) {
    failure = `connection refused by ${target.host}:${target.port ?? 22}`
  } else if (/Connection timed out|Operation timed out|No route to host/i.test(stderr)) {
    failure = `cannot reach ${target.host}:${target.port ?? 22}`
  } else if (result.exitCode === 255) failure = 'ssh transport error'
  return { ...result, failure }
}
