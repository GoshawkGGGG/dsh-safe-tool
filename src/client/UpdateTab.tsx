/**
 * The Plugins page's update tab for this plugin.
 *
 * The official plugin manager replaces a git-installed bundle only when the
 * profile records that bundle as a Git spec pinned to a full commit, and it
 * only replaces it with another pinned commit of the same repository. That
 * pinning is a HOST requirement, so the plugin carries it: this tab reads the
 * repository's releases, builds the pinned specs itself, and drives the
 * page's own install and update dialogs.
 *
 * The person using the plugin never types a commit:
 * - a copy that is not update-eligible gets a one-click conversion (remove,
 *   then install the same version from a pinned commit);
 * - a copy that already is update-eligible gets the official update dialog for
 *   every newer release.
 *
 * @module dsh-safe-tool/client/UpdateTab
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** The package name the official manager knows this plugin by. */
const PACKAGE_NAME = 'dsh-safe-tool'

/** One released version of the plugin's repository. */
export interface GitVersion {
  version: string
  commit: string
  spec: string
}

/** What the host reports about one installed bundle. */
export interface InstalledBundle {
  name: string
  version?: string | undefined
  installed?: boolean | undefined
  /** How the host may replace this bundle; `git` only for a pinned Git copy. */
  update?: 'registry' | 'git' | undefined
  /** The spec the profile recorded for the dependency. */
  source?: string | undefined
}

/** The outcome of one removal request. */
export interface RemovalResult {
  ok: boolean
  error?: { code?: string; message?: string } | undefined
}

/** Registration-side injected face of the update tab. */
export interface UpdateTabInjected {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  /** The profile's installed bundles, as the host reports them. */
  listBundles: () => Promise<InstalledBundle[]>
  /** The released versions of this plugin's repository. */
  fetchGitVersions: () => Promise<GitVersion[]>
  /** Remove the installed copy, so a pinned copy can take its place. */
  removeBundle: (packageName: string) => Promise<RemovalResult>
}

/** Full component props assembled by the Plugins page tab renderer. */
export type UpdateTabProps =
  PropsRuntime<'plugins.tab'>
  & InjectFace<UpdateTabInjected>

/** Compare two versions the way semver orders them. */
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
  if (a.prerelease === '') return 1
  if (b.prerelease === '') return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

/** Whether one version is newer than another. */
function isNewer(version: string, installed: string | undefined): boolean {
  if (installed === undefined || installed.length === 0) return true
  return compareVersions(version, installed) > 0
}

/**
 * Render the update tab.
 *
 * @param props - the Plugins page's owner props and the injected face.
 * @returns the tab's content.
 */
export function UpdateTab({
  t, install, update, listBundles, fetchGitVersions, removeBundle,
}: UpdateTabProps): ReactNode {
  const [state, setState] = useState<{
    loading: boolean
    failed: boolean
    busy: boolean
    installed?: InstalledBundle | undefined
    versions: GitVersion[]
  }>({ loading: true, failed: false, busy: false, versions: [] })

  const load = useCallback(async () => {
    setState(previous => ({ ...previous, loading: true }))
    try {
      const [bundles, versions] = await Promise.all([listBundles(), fetchGitVersions()])
      setState({
        loading: false,
        failed: false,
        busy: false,
        installed: bundles.find(bundle => bundle.name === PACKAGE_NAME),
        versions,
      })
    } catch {
      setState({ loading: false, failed: true, busy: false, versions: [] })
    }
  }, [fetchGitVersions, listBundles])

  useEffect(() => {
    void load()
  }, [load])

  /**
   * Install the plugin from a pinned commit.
   *
   * The page's own install dialog carries the confirmation, the progress and
   * the cancellation; the tab only names the target.
   */
  const installPinned = useCallback((version: GitVersion) => {
    install({ spec: version.spec, title: PACKAGE_NAME, version: version.version })
  }, [install])

  /**
   * Replace a copy the host cannot update with one it can.
   *
   * The host refuses to install over an installed package, so the old copy is
   * removed first; the page's install dialog then takes over. If the person
   * cancels that dialog, the plugin stays uninstalled — reinstalling it from
   * the Add-plugin menu brings it back.
   */
  const convertToUpdatable = useCallback(async (version: GitVersion) => {
    setState(previous => ({ ...previous, busy: true }))
    const removed = await removeBundle(PACKAGE_NAME)
    if (!removed.ok) {
      setState(previous => ({ ...previous, busy: false }))
      return
    }
    installPinned(version)
  }, [installPinned, removeBundle])

  if (state.loading) return <p className="dshst-empty">{t('t82')}</p>
  if (state.failed) return <p className="dshst-empty">{t('t83')}</p>

  const installed = state.installed
  const isInstalled = installed !== undefined && installed.installed !== false
  const updatable = installed?.update === 'git'
  const latest = state.versions[0]
  const newer = state.versions.filter(version => isNewer(version.version, installed?.version))

  return (
    <div className="dshst-updateTab">
      <p className="dshst-hint">
        {t('t84')}
        {installed?.version === undefined ? '—' : ` ${installed.version}`}
      </p>
      {installed?.source === undefined ? null : (
        <p className="dshst-hint">{t('t93')} {installed.source}</p>
      )}

      {!isInstalled ? (
        latest === undefined ? (
          <p className="dshst-empty">{t('t86')}</p>
        ) : (
          <>
            <button
              type="button"
              className="dshst-btn dshst-save"
              disabled={state.busy}
              onClick={() => installPinned(latest)}
            >{t('t90')}</button>
            <p className="dshst-hint">{t('t95')}</p>
          </>
        )
      ) : updatable ? (
        newer.length === 0 ? (
          <p className="dshst-empty">{t('t86')}</p>
        ) : (
          <div className="dshst-records">
            {newer.map(version => (
              <div key={version.commit} className="dshst-record">
                <div className="dshst-recordHead">
                  <span className="dshst-recordTool">{version.version}</span>
                  <span className="dshst-recordSource">{version.commit.slice(0, 8)}</span>
                </div>
                <button
                  type="button"
                  className="dshst-btn dshst-save"
                  disabled={state.busy}
                  onClick={() => update({ packageName: PACKAGE_NAME, version: version.version, spec: version.spec })}
                >{t('t81')}</button>
              </div>
            ))}
          </div>
        )
      ) : (
        <>
          <p className="dshst-hint">{t('t85')}</p>
          {latest === undefined ? null : (
            <>
              <button
                type="button"
                className="dshst-btn dshst-save"
                disabled={state.busy}
                onClick={() => void convertToUpdatable(latest)}
              >{t('t91')}</button>
              <p className="dshst-hint">{t('t92')}</p>
            </>
          )}
        </>
      )}
    </div>
  )
}
