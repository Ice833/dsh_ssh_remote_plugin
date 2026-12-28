/**
 * dsh-ssh-remote/sandbox — the remote-access fence.
 *
 * The Harness sandbox policy (`ctx.sandboxPolicy`) governs what an *agent* may
 * change on this machine. A remote host is a different machine, so the policy
 * does not reach it by itself: without a fence here a read-only Session could
 * still write files and run commands on the far side. This module closes that
 * gap by applying the Session's resolved mode to every remote effect.
 *
 * Scope of the guarantee — read this before relying on it:
 *
 * - The fence is a **containment** mechanism, not a security boundary. Remote
 *   paths are compared **lexically**: a symlink under the allowed root, or a
 *   TOCTOU race between the check and the write, can still escape it. Once a
 *   shell runs, `cd` reaches anywhere. Hard boundaries belong on the remote
 *   side (a restricted account, a container, a read-only mount).
 * - It gates the **agent tools**. The right-sidebar panel is a direct human
 *   surface and is deliberately not gated by the Session's model permissions.
 *
 * @module dsh-ssh-remote/sandbox
 */

import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'

/** The sandbox modes the Harness itself defines. */
export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/**
 * Accepted values of the row's `sandbox` setting.
 *
 * - `inherit` — follow the Session's resolved sandbox mode (default).
 * - `off` — no fence at all; the pre-1.5.0 behaviour.
 * - one of {@link SANDBOX_MODES} — force that mode regardless of the Session.
 */
export const FENCE_SETTINGS = ['inherit', 'off', ...SANDBOX_MODES]

/** Operations the fence classifies. */
export const OPERATIONS = ['read', 'connect', 'exec', 'write-remote', 'write-local']

/**
 * An operation the fence refused.
 *
 * `code` matches the Harness convention (`FS_SANDBOX_DENIED`) so tooling that
 * already recognises a sandbox refusal keeps recognising it.
 */
export class SandboxDeniedError extends Error {
  constructor(message, detail = {}) {
    super(message)
    this.name = 'SandboxDeniedError'
    this.code = 'FS_SANDBOX_DENIED'
    this.operation = detail.operation ?? ''
    this.mode = detail.mode ?? ''
  }
}

/**
 * Normalize one absolute POSIX path lexically.
 *
 * `..` segments are removed without touching the filesystem, so the result is a
 * comparison key, not a resolved path.
 * @param value - the path to normalize.
 * @returns the normalized path, always starting with `/`.
 */
export function normalizePosixPath(value) {
  const parts = []
  for (const segment of String(value ?? '').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return `/${parts.join('/')}`
}

/**
 * Test whether one normalized POSIX path lies inside another.
 * @param root - the containing directory.
 * @param candidate - the path to test.
 * @returns true when `candidate` is `root` or lives under it.
 */
export function withinPosixPath(root, candidate) {
  const base = normalizePosixPath(root)
  const target = normalizePosixPath(candidate)
  if (base === '/') return true
  return target === base || target.startsWith(`${base}/`)
}

/**
 * Test whether one local path lies inside another.
 * @param root - the containing directory.
 * @param candidate - the path to test.
 * @returns true when `candidate` is `root` or lives under it.
 */
export function withinLocalPath(root, candidate) {
  const base = resolve(String(root ?? ''))
  const target = resolve(String(candidate ?? ''))
  if (base === target) return true
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Expand `~` and resolve one local path against the process directory.
 * @param value - the raw path.
 * @returns the absolute local path.
 */
export function expandLocalPath(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return resolve(process.cwd())
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return resolve(homedir(), raw.slice(2))
  return resolve(raw)
}

/**
 * Resolve the fence mode for one call.
 *
 * Precedence: an explicit row setting wins over the Session's policy, and
 * `inherit` follows the Session. Without a policy service there is no mode to
 * inherit, so the fence stays open rather than inventing a restriction the
 * host never asked for.
 * @param setting - the row's `sandbox` setting.
 * @param policy - the `ctx.sandboxPolicy` service, when the host has one.
 * @param session - the calling Session, when the call came from an agent.
 * @returns the resolved mode and where it came from.
 */
export function resolveFenceMode(setting, policy, session) {
  const wanted = String(setting ?? 'inherit').trim() || 'inherit'
  if (wanted === 'off') return { mode: 'off', source: 'config' }
  if (SANDBOX_MODES.includes(wanted)) return { mode: wanted, source: 'config' }
  if (!policy || typeof policy.resolve !== 'function') {
    return { mode: 'danger-full-access', source: 'no-policy' }
  }
  const resolved = policy.resolve(session ? { session } : {})
  const mode = resolved && typeof resolved.mode === 'string' ? resolved.mode : 'read-only'
  return {
    mode: SANDBOX_MODES.includes(mode) ? mode : 'read-only',
    source: 'session',
    workspaceRoot: resolved && typeof resolved.workspaceRoot === 'string' ? resolved.workspaceRoot : '',
  }
}

/**
 * Build the fence one tool call runs under.
 * @param options - `{ setting, policy, session }`.
 * @returns an object exposing the resolved mode and the assertion helpers.
 */
export function createFence(options = {}) {
  const resolved = resolveFenceMode(options.setting, options.policy, options.session)
  const mode = resolved.mode
  const workspaceRoot = resolved.workspaceRoot ?? ''

  /**
   * Decide whether the mode permits an operation.
   * @param {string} operation - one of {@link OPERATIONS}.
   * @returns true when the operation is allowed.
   */
  const allows = (operation) => {
    if (mode === 'off' || mode === 'danger-full-access') return true
    if (mode === 'read-only') return operation === 'read' || operation === 'connect'
    return true
  }

  /**
   * Refuse an operation the mode forbids.
   * @param {string} operation - one of {@link OPERATIONS}.
   * @param {string} what - the human-readable subject of the request.
   * @throws {SandboxDeniedError} when the mode forbids the operation.
   */
  const assertAllows = (operation, what) => {
    if (allows(operation)) return
    throw new SandboxDeniedError(
      `[sandbox: remote access denied under ${mode} mode]\n`
      + `${what} is not allowed while this Session runs under the ${mode} sandbox policy. `
      + 'Read-only Sessions may list and read remote files; ask the user to widen the policy or '
      + 'set this row\'s "sandbox" setting to "workspace-write" or "danger-full-access".',
      { operation, mode },
    )
  }

  /**
   * Refuse a remote write whose path leaves the allowed root.
   * @param {string} root - the allowed remote root.
   * @param {string} candidate - the absolute remote path the write targets.
   * @param {string} what - the human-readable subject of the request.
   * @throws {SandboxDeniedError} when the path is outside the root.
   */
  const assertRemotePath = (root, candidate, what) => {
    if (mode === 'off' || mode === 'danger-full-access') return
    if (!candidate) {
      throw new SandboxDeniedError(
        `[sandbox: remote access denied under ${mode} mode]\n`
        + `${what} could not be resolved to an absolute remote path, so it cannot be checked against the writable root. `
        + 'Use an absolute path, or give the server a "root" in servers.json.',
        { operation: 'write-remote', mode },
      )
    }
    if (!root) {
      throw new SandboxDeniedError(
        `[sandbox: remote access denied under ${mode} mode]\n`
        + `${what} has no writable root to check against. Give the server a "root" in servers.json, `
        + 'or set this row\'s "sandbox" setting to "danger-full-access".',
        { operation: 'write-remote', mode },
      )
    }
    if (withinPosixPath(root, candidate)) return
    throw new SandboxDeniedError(
      `[sandbox: remote access denied under ${mode} mode]\n`
      + `${what} targets ${candidate}, which is outside the allowed root ${root}. `
      + 'Paths are compared lexically, so this is containment and not a security boundary.',
      { operation: 'write-remote', mode },
    )
  }

  /**
   * Refuse a local write whose path leaves the Session's workspace root.
   * @param {string} candidate - the absolute local path the write targets.
   * @param {string} what - the human-readable subject of the request.
   * @throws {SandboxDeniedError} when the path is outside the root.
   */
  const assertLocalPath = (candidate, what) => {
    if (mode === 'off' || mode === 'danger-full-access') return
    if (!workspaceRoot) {
      throw new SandboxDeniedError(
        `[sandbox: local access denied under ${mode} mode]\n`
        + `${what} has no workspace root to check against, so it cannot be confirmed to stay inside the Session. `
        + 'Set this row\'s "sandbox" setting to "danger-full-access" to allow it.',
        { operation: 'write-local', mode },
      )
    }
    if (withinLocalPath(workspaceRoot, candidate)) return
    throw new SandboxDeniedError(
      `[sandbox: local access denied under ${mode} mode]\n`
      + `${what} targets ${candidate}, which is outside the Session's workspace root ${workspaceRoot}.`,
      { operation: 'write-local', mode },
    )
  }

  return { mode, source: resolved.source, workspaceRoot, allows, assertAllows, assertRemotePath, assertLocalPath }
}
