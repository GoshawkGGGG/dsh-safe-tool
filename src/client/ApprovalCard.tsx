/**
 * Web UI settings card for the AI approval plugin, rendered inside the
 * Plugins page through the `plugins.row.config` slot.
 *
 * - `view: 'summary'` renders the row's one-liner description.
 * - `view: 'page'` renders the settings editor (shared with the in-session
 *   review view) and the per-session tally manager.
 *
 * The page owner supplies a live `ConfigPageForm` face over the Host entry's
 * configuration — DATA (`{ state: ConfigFormSnapshot, mutate }`), materialized
 * once per page render, NOT a subscribable `ConfigForm`. The page owner
 * re-dispatches this entry with a fresh `state` when the underlying view
 * changes, so this card must never call `subscribe`/`getSnapshot` on it.
 *
 * @module dsh-safe-tool/client/ApprovalCard
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { SnapshotStore } from './store.ts'
import type { ApprovalStats } from './HeaderButton.tsx'
import { SettingsEditor } from './SettingsEditor.tsx'

/** Owner props of the `plugins.row.config` slot (subset the card consumes). */
export interface ApprovalCardProps {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  view: 'summary' | 'page'
  form: ConfigPageForm | undefined
  /** Stats bridge face for the tally manager. */
  stats: {
    fetchStats: () => Promise<Record<string, ApprovalStats>>
    /** The stored review records, summarised per session. */
    fetchReviewSummary: () => Promise<ReviewSummary[]>
    /** Shared "unsaved" flag (the row summary and the editor are two mounts). */
    unsaved: SnapshotStore<boolean>
  }
}

/** One session's stored review records, as the clearing UI shows them. */
export interface ReviewSummary {
  sessionId: string
  count: number
  latest: number
}

const CSS = {
  card: 'dshst-card',
  body: 'dshst-body',
  group: 'dshst-group',
  groupHeader: 'dshst-groupHeader',
  groupTitle: 'dshst-groupTitle',
  field: 'dshst-field',
  hint: 'dshst-hint',
  btn: 'dshst-btn',
  discard: 'dshst-discard',
  footerRight: 'dshst-footerRight',
  summary: 'dshst-summary',
  pending: 'dshst-pending',
}

/**
 * The one-liner the Plugins page renders as the row's description fallback.
 */
export function ApprovalCardSummary({ t, unsaved }: { t: (key: string) => string; unsaved?: boolean }): ReactNode {
  return (
    <span className={CSS.summary}>
      {t('t55')}
      {unsaved === true ? <span className={CSS.pending}>{t('t1')}</span> : null}
    </span>
  )
}

export function ApprovalCard({ t, view, form, stats }: ApprovalCardProps): ReactNode {
  const [dirty, setDirty] = useState(false)

  // Mirror the dirty flag into the shared store so the row summary can show
  // the t('t1') marker that 0.1.x rendered in its own header.
  const unsaved = useSyncExternalStore(
    useCallback((listener: () => void) => stats.unsaved.subscribe(listener), [stats]),
    () => stats.unsaved.getSnapshot(),
    () => stats.unsaved.getSnapshot(),
  )

  // Stats management state: the per-session tallies the Host keeps in this
  // plugin's settings document, plus which rows the user selected for clearing.
  const [statsState, setStatsState] = useState<{
    sessions: Record<string, ApprovalStats>
    records: Record<string, ReviewSummary>
    loading: boolean
    selected: Record<string, boolean>
  }>({ sessions: {}, records: {}, loading: true, selected: {} })

  const loadStats = useCallback(async () => {
    try {
      const [sessions, summaries] = await Promise.all([stats.fetchStats(), stats.fetchReviewSummary()])
      const records: Record<string, ReviewSummary> = {}
      for (const summary of summaries) records[summary.sessionId] = summary
      setStatsState(s => ({ ...s, sessions, records, loading: false }))
    } catch {
      setStatsState(s => ({ ...s, loading: false }))
    }
  }, [stats])

  const clearStats = useCallback(async (sessionIds?: string[]) => {
    try {
      // One route for both: the review trail and the counters describe the
      // same reviews, so clearing one clears the other.
      await fetch('/api/dsh-safe-tool-settings/reviews-clear', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sessionIds === undefined ? {} : (sessionIds.length === 1 ? { sessionId: sessionIds[0] } : { sessionIds })),
      })
      await loadStats()
      if (sessionIds === undefined) setStatsState(s => ({ ...s, selected: {} }))
    } catch {
      // Non-fatal: clearing is best-effort.
    }
  }, [loadStats])

  const toggleSelect = useCallback((sessionId: string) => {
    setStatsState(s => ({
      ...s,
      selected: { ...s.selected, [sessionId]: !s.selected[sessionId] },
    }))
  }, [])

  // The summary mount renders a static one-liner: it must not drive bridge
  // traffic (the page mounts both views for the same row).
  const isSummary = view === 'summary'
  useEffect(() => {
    if (isSummary) return
    stats.unsaved.set(dirty)
  }, [isSummary, dirty, stats])

  // Load the bridge data EXACTLY once per mount. The ref guard is a
  // structural safety net: even if a future edit gives `loadStats` an
  // unstable identity, this effect cannot re-run and cannot storm the Host.
  const bridgeLoaded = useRef(false)
  useEffect(() => {
    if (isSummary) return
    if (bridgeLoaded.current) return
    bridgeLoaded.current = true
    void loadStats()
  }, [isSummary, loadStats])

  if (view === 'summary') {
    return <ApprovalCardSummary t={t} unsaved={unsaved} />
  }

  if (form === undefined) {
    return (
      <div className={CSS.card} style={{ padding: '12px 14px' }}>
        {/* Visible wording matches 0.1.x; the Host-side reason stays available
            as a tooltip so a broken settings surface is still diagnosable. */}
        <p className={CSS.hint} title={t('t2')}>{t('t4')}</p>
      </div>
    )
  }

  const writable = form.state.status === 'ready' ? form.state.writable : false

  // One row per session that has counters, records, or both: the two describe
  // the same reviews and are cleared together.
  const sessionRows = [...new Set([
    ...Object.keys(statsState.sessions),
    ...Object.keys(statsState.records),
  ])].sort().map(sessionId => ({
    sessionId,
    stat: statsState.sessions[sessionId],
    summary: statsState.records[sessionId],
  }))

  return (
    <>
      <SettingsEditor
        t={t}
        onDirtyChange={setDirty}
        face={{
          snapshot: form.state,
          mutate: async ops => {
            try {
              return await form.mutate(ops)
            } catch {
              return false
            }
          },
        }}
      />

      {/* ── 审批统计与审核记录 ── */}
      <div className={CSS.group} style={{ marginTop: '8px' }}>
        <div className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t107')}</span>
        </div>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className="dshst-label">{t('t39')}</label>
            {statsState.loading ? (
              <p className={CSS.hint}>{t('t40')}</p>
            ) : sessionRows.length === 0 ? (
              <p className={CSS.hint}>{t('t108')}</p>
            ) : (
              <>
                <div className="dshst-statList">
                  {sessionRows.map(({ sessionId, stat, summary }) => (
                    <div key={sessionId} className="dshst-statRow">
                      <input
                        type="checkbox"
                        checked={!!statsState.selected[sessionId]}
                        onChange={() => toggleSelect(sessionId)}
                      />
                      <span className="dshst-statId">{sessionId.slice(0, 8)}…</span>
                      <span className="dshst-statMeta">
                        <span>{t('t50')} <b>{stat?.total ?? 0}</b></span>
                        <span>{t('t106')} <b>{summary?.count ?? 0}</b></span>
                      </span>
                      <button
                        type="button"
                        className={CSS.discard}
                        onClick={() => void clearStats([sessionId])}
                      >{t('t42')}</button>
                    </div>
                  ))}
                </div>
                <div className={CSS.footerRight} style={{ marginTop: '6px' }}>
                  <button
                    type="button"
                    className={CSS.discard}
                    disabled={!Object.values(statsState.selected).some(Boolean)}
                    onClick={() => void clearStats(Object.keys(statsState.selected).filter(id => statsState.selected[id]))}
                  >{t('t43')}</button>
                  <button
                    type="button"
                    className={CSS.discard}
                    onClick={() => void clearStats(undefined)}
                  >{t('t44')}</button>
                </div>
                <p className={CSS.hint}>{t('t109')}</p>
              </>
            )}
          </div>
        </div>
      </div>
      {writable ? null : <p className={CSS.hint}>{t('t3')}</p>}
    </>
  )
}
