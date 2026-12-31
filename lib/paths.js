/**
 * Shared location constants and safety fences.
 *
 * Kept in its own module so the target registry and the plugin-cache
 * discovery can both import them without a cycle.
 *
 * Safety model (enforced by lib/cleaner.js, not here):
 *   - a unit must resolve inside ALLOWED_ROOTS or be explicitly `declared`
 *     by the plugin-cache discovery (which only emits conventional cache
 *     directories of installed plugins)
 *   - nothing inside PROTECTED_ROOTS is ever removed
 *   - the root of an allowed root is only removable when listed in
 *     CLEANABLE_ROOTS, and even then only its *contents* (mode `contents`)
 *   - symlinks/junctions are never followed and never deleted
 */
import { lstat, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const HOME_DIR = os.homedir()
export const DSH_HOME = process.env.DSH_HOME || path.join(HOME_DIR, '.dsh')
export const TEMP_DIR = process.env.TEMP || process.env.TMP || os.tmpdir()
export const PROFILE_DIR =
  process.env.DSH_PROFILE_DIR || path.join(DSH_HOME, 'profiles', 'desktop')
export const LOCAL_APP_DATA =
  process.env.LOCALAPPDATA || path.join(HOME_DIR, 'AppData', 'Local')
export const DESKTOP_DATA = path.join(
  process.env.APPDATA || path.join(HOME_DIR, 'AppData', 'Roaming'),
  '@deepseek-ai',
  'dsh-desktop',
)
export const UPDATER_DATA = path.join(LOCAL_APP_DATA, '@deepseek-aidsh-desktop-updater')
export const CC_SAFETY_NET = path.join(HOME_DIR, '.cc-safety-net')

/** Roots a deletion unit may live under. Anything else is refused. */
export const ALLOWED_ROOTS = [DSH_HOME, TEMP_DIR, DESKTOP_DATA, UPDATER_DATA, CC_SAFETY_NET]

/**
 * Allowed roots whose *contents* may be deleted.
 *
 * `isSafe` normally refuses a unit that IS an allowed root (so a future bug
 * can never rm -rf the whole DSH home); the updater cache directory is the
 * one place where the root itself is exactly what has to be emptied.
 */
export const CLEANABLE_ROOTS = new Set([UPDATER_DATA])

/** Never touched, even if a target points there. */
export const PROTECTED_ROOTS = [
  path.join(DSH_HOME, 'sessions'),
  path.join(DSH_HOME, 'attachments'),
  path.join(DSH_HOME, 'profiles'),
  path.join(DSH_HOME, 'rewind-snapshots'),
  path.join(DSH_HOME, 'llm-deepseek'),
  path.join(DSH_HOME, 'dsh-runtimes'),
  path.join(DSH_HOME, 'skills'),
  path.join(DSH_HOME, 'credentials'),
  path.join(DESKTOP_DATA, 'Local Storage'),
  path.join(DESKTOP_DATA, 'Session Storage'),
  path.join(DESKTOP_DATA, 'Network'),
  path.join(DESKTOP_DATA, 'IndexedDB'),
  path.join(DESKTOP_DATA, 'Local State'),
  path.join(DESKTOP_DATA, 'Cookies'),
]

/**
 * DSH's workspace-change recorder uses dsh-workspace-changes-* directories
 * as session-scoped Git scratch trees. The outer mtime (or even the newest
 * file mtime) cannot establish that the owning session is gone. Reserve the
 * whole subtree regardless of age, case or which target discovered it.
 */
export function isWorkspaceChangeSnapshot(rawPath) {
  return path.resolve(rawPath).toLowerCase().includes(path.sep + 'dsh-workspace-changes-')
}

/** macOS exposes /tmp and /var through standard /private aliases. */
function normalizedPath(rawPath) {
  const resolved = path.resolve(rawPath)
  if (process.platform === 'darwin' && /^\/(tmp|var)(\/|$)/.test(resolved)) {
    return '/private' + resolved
  }
  return resolved
}

function comparisonPath(rawPath) {
  const normalized = normalizedPath(rawPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}
const protectedPaths = PROTECTED_ROOTS.map(comparisonPath)

function contains(parent, child) {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep)
}

/** A declared root must not contain any protected subtree, either. */
export function conflictsWithProtectedPath(rawPath, includeAncestors = false) {
  const candidate = comparisonPath(rawPath)
  return candidate.toLowerCase().includes(path.sep + 'dsh-workspace-changes-') ||
    protectedPaths.some((root) => contains(root, candidate) || (includeAncestors && contains(candidate, root)))
}

/**
 * lstat alone detects only the final component. Resolve just the path (no
 * descent) to reject an intermediate symlink/junction, even if it points at
 * another allowed root. Standard macOS system aliases are normalized above.
 */
export async function isDirectPath(rawPath) {
  const resolved = await realpath(rawPath)
  if (path.relative(normalizedPath(rawPath), normalizedPath(resolved)) === '') return true
  if (process.platform !== 'win32') return false

  // Windows realpath expands DOS 8.3 short names (including common temp
  // roots). A different spelling alone does not prove a reparse-point hop.
  // Inspect every lexical component before accepting the canonical spelling.
  let current = path.resolve(rawPath)
  while (true) {
    const info = await lstat(current)
    if (info.isSymbolicLink()) return false
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }

  // A short alias can also hide the name of a protected tree. Compare the
  // resolved target to actual protected roots, not just their input spelling.
  if (conflictsWithProtectedPath(resolved, true)) return false
  const canonical = comparisonPath(resolved)
  for (const root of PROTECTED_ROOTS) {
    try {
      const protectedRoot = comparisonPath(await realpath(root))
      if (contains(protectedRoot, canonical) || contains(canonical, protectedRoot)) return false
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return false
    }
  }
  for (const root of [...ALLOWED_ROOTS, HOME_DIR, LOCAL_APP_DATA]) {
    if (path.relative(path.resolve(rawPath), path.resolve(root)) === '') continue
    try {
      if (canonical === comparisonPath(await realpath(root))) return false
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return false
    }
  }
  return true
}
