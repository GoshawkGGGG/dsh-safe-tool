/**
 * The per-session tally and review-record manager ("审批统计与审核记录").
 *
 * Shared by the Plugins page's card and the in-session review view's settings
 * tab: both surfaces manage the same stored data, so the rows, the selection
 * and the clearing behave identically in either place.
 *
 * @module dsh-safe-tool/client/StatsManager
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ApprovalStats } from './HeaderButton.tsx'

/** One session's stored review records, as the clearing UI shows them. */
export interface ReviewSummary {
  sessionId: string
  count: number
  latest: number
}

/** Bridge faces the manager reads and clears through. */
export interface StatsManagerInjected {
  fetchStats: () => Promise<Record<string, ApprovalStats>>
  /** The stored review records, summarised per session. */
  fetchReviewSummary: () => Promise<ReviewSummary[]>
  /**
   * The platform's current session titles, keyed by session id. Optional:
   * rows fall back to the raw id when the face (or the platform call) is
   * unavailable.
   */
  fetchTitles?: (() => Promise<Record<string, string>>) | undefined
}

const CSS = {
  group: 'dshst-group',
  groupHeader: 'dshst-groupHeader',
  groupTitle: 'dshst-groupTitle',
  body: 'dshst-body',
  field: 'dshst-field',
  label: 'dshst-label',
  hint: 'dshst-hint',
  discard: 'dshst-discard',
  footerRight: 'dshst-footerRight',
}

/**
 * Render the tally and record manager.
 *
 * The bridge data is loaded exactly once per mount (the ref guard is a
 * structural safety net: the effect cannot re-run and cannot storm the Host),
 * and every clear re-reads both faces — the trail and the counters describe
 * the same reviews, so clearing one clears the other.
 *
 * @param props - the translator and the bridge faces.
 * @returns the manager group.
 */
export function StatsManager({ t, face }: { t: (key: string) => string; face: StatsManagerInjected }): ReactNode {
  const [statsState, setStatsState] = useState<{
    sessions: Record<string, ApprovalStats>
    records: Record<string, ReviewSummary>
    titles: Record<string, string>
    loading: boolean
    selected: Record<string, boolean>
  }>({ sessions: {}, records: {}, titles: {}, loading: true, selected: {} })

  const loadStats = useCallback(async () => {
    try {
      const [sessions, summaries, titles] = await Promise.all([
        face.fetchStats(),
        face.fetchReviewSummary(),
        (face.fetchTitles?.() ?? Promise.resolve({})).catch(() => ({} as Record<string, string>)),
      ])
      const records: Record<string, ReviewSummary> = {}
      for (const summary of summaries) records[summary.sessionId] = summary
      setStatsState(s => ({ ...s, sessions, records, titles, loading: false }))
    } catch {
      setStatsState(s => ({ ...s, loading: false }))
    }
  }, [face])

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

  // Load the bridge data EXACTLY once per mount.
  const bridgeLoaded = useRef(false)
  useEffect(() => {
    if (bridgeLoaded.current) return
    bridgeLoaded.current = true
    void loadStats()
  }, [loadStats])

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
    <details className={CSS.group} open>
      <summary className={CSS.groupHeader}>
        <span className={CSS.groupTitle}>{t('t107')}</span>
      </summary>
      <div className={CSS.body}>
        <div className={CSS.field}>
          <label className={CSS.label}>{t('t39')}</label>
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
                    <span className="dshst-statName" title={sessionId}>
                      {statsState.titles[sessionId] ? <span className="dshst-statTitle">{statsState.titles[sessionId]}</span> : null}
                      <span className="dshst-statId">{sessionId}</span>
                    </span>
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
    </details>
  )
}
