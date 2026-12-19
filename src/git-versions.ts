/**
 * The git update target list for the plugin's own repository.
 *
 * The official plugin manager updates a git-installed bundle to a pinned
 * commit of the repository it came from, and only to a version NEWER than the
 * installed one. This module answers the question the Plugins page asks: which
 * released commits exist, and what version does each one declare?
 *
 * The answer is read from the repository itself (tags plus the `package.json`
 * at each tag), never from a registry: the plugin is not published to npm.
 *
 * @module dsh-safe-tool/git-versions
 */

/** The repository the plugin is installed from. */
const REPO_OWNER = 'GoshawkGGGG'
/** The repository name. */
const REPO_NAME = 'dsh-safe-tool'

/** The tags endpoint of the repository. */
const TAGS_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/tags`
/** The raw file host of the repository. */
const RAW_URL = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_NAME}`

/** How many tags one answer looks at. */
const MAX_TAGS = 20

/** How long one answer is reused before the repository is asked again. */
const CACHE_TTL_MS = 5 * 60 * 1000

/** One released version and the commit that carries it. */
export interface GitVersion {
  /** The version the commit's `package.json` declares. */
  version: string
  /** The full commit id. */
  commit: string
  /** The install spec the official update accepts. */
  spec: string
}

/** The cached answer and when it was read. */
let cached: { at: number; versions: GitVersion[] } | undefined

/** Compare two versions the way semver orders them (numeric parts, then prerelease). */
function compareVersions(left: string, right: string): number {
  const parse = (value: string): { parts: number[]; prerelease: string } => {
    const [core = '', prerelease = ''] = value.split('-', 2)
    const parts = core.split('.').map(part => {
      const parsed = Number.parseInt(part, 10)
      return Number.isNaN(parsed) ? 0 : parsed
    })
    return { parts, prerelease }
  }
  const a = parse(left)
  const b = parse(right)
  for (let i = 0; i < 3; i++) {
    const diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0)
    if (diff !== 0) return diff
  }
  if (a.prerelease === b.prerelease) return 0
  // A release outranks any prerelease of the same core version.
  if (a.prerelease === '') return 1
  if (b.prerelease === '') return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

/** Whether a version string is a usable three-part version. */
function isVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)
}

/**
 * Read the repository's released versions, newest first.
 *
 * @returns the versions, or an empty list when the repository cannot be read.
 */
export async function listGitVersions(): Promise<GitVersion[]> {
  const now = Date.now()
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.versions

  const versions: GitVersion[] = []
  try {
    const response = await fetch(TAGS_URL, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-safe-tool' },
    })
    if (!response.ok) throw new Error(`the repository answered ${response.status}`)
    const tags = await response.json() as Array<{ name?: string; commit?: { sha?: string } }>
    for (const tag of Array.isArray(tags) ? tags.slice(0, MAX_TAGS) : []) {
      const sha = tag.commit?.sha
      if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) continue
      const manifest = await fetch(`${RAW_URL}/${sha}/package.json`, {
        headers: { 'user-agent': 'dsh-safe-tool' },
      })
      if (!manifest.ok) continue
      const parsed = await manifest.json() as { version?: unknown }
      if (!isVersion(parsed.version)) continue
      versions.push({
        version: parsed.version,
        commit: sha,
        spec: `github:${REPO_OWNER}/${REPO_NAME}#${sha}`,
      })
    }
  } catch {
    // A repository that cannot be read offers no update target; the page says so.
    cached = { at: now, versions: [] }
    return cached.versions
  }

  versions.sort((left, right) => compareVersions(right.version, left.version))
  cached = { at: now, versions }
  return versions
}
