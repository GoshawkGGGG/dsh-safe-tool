/**
 * The in-session review view: one Conversation target View, beside Chat and
 * Trajectory, carrying this session's review trail and the plugin's settings.
 *
 * The view holds two peer tabs of its own — the trail and the settings — so
 * neither grows into a wall of controls. It is registered only while the
 * plugin is enabled; the host half owns that decision (see `client/index.ts`).
 *
 * @module dsh-safe-tool/client/ReviewView
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from './store.ts'
import type { ReviewRecord } from '../types.ts'
import { SettingsEditor, type SettingsFace } from './SettingsEditor.tsx'
import { StatsManager, type StatsManagerInjected } from './StatsManager.tsx'
import { CriteriaCard } from './CriteriaCard.tsx'

/** Registration-side injected face of the review view. */
export interface ReviewViewInjected {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  hooks: {
    /** Bumped whenever the host raised a document update for this entry. */
    reviewRevision: SnapshotStore<number>
  }
  /** Read one session's review records. */
  fetchRecords: (
    sessionId: string,
    page?: { limit?: number; beforeId?: string },
  ) => Promise<{ records: ReviewRecord[]; hasMore: boolean }>
  /** Drop one session's review records (and its tally). */
  clearRecords: (sessionId: string) => Promise<void>
  /** The row's live config form; the settings tab edits through it. */
  form: ConfigForm<Record<string, unknown>>
  /** The platform model catalog for the provider/model dropdowns (optional). */
  fetchModelCatalog?: SettingsFace['fetchCatalog']
  /** The tally/record bridge faces for the stats manager in the settings tab. */
  stats: StatsManagerInjected
}

/** Full component props assembled by the Conversation View slot renderer. */
export type ReviewViewProps =
  PropsRuntime<'conversation.view'>
  & InjectFace<ReviewViewInjected>

/** The view's own tabs. */
type ReviewTab = 'trail' | 'settings'

/** The trail's load state: one bounded page at a time, the way the official
    trajectory ledger pages its history — a long session never ships its whole
    file to the browser at once. */
interface TrailState {
  loading: boolean
  loadingOlder: boolean
  /** The loaded records, newest first. */
  records: ReviewRecord[]
  /** Whether records older than the loaded ones are still stored. */
  hasMore: boolean
  failed: boolean
}

/** How many records one trail load carries. */
const TRAIL_PAGE_SIZE = 20

/** How close to the scroll body's bottom the next, older page loads. */
const TRAIL_LOAD_THRESHOLD_PX = 64

/** Format one record's time as `YYYY-MM-DD HH:mm:ss` in the browser's zone. */
function formatDateTime(time: number): string {
  try {
    const date = new Date(time)
    if (Number.isNaN(date.getTime())) return String(time)
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
      + ` ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  } catch {
    return String(time)
  }
}

/**
 * Render the in-session review view.
 *
 * @param props - the session kit, the injected face, and the host's own props.
 * @returns the view with its two tabs.
 */
export function ReviewView({
  t, sessionId, useReviewRevision, fetchRecords, clearRecords, form, fetchModelCatalog, stats,
}: ReviewViewProps): ReactNode {
  const [tab, setTab] = useState<ReviewTab>('trail')
  const revision = useReviewRevision(value => value)
  const [trail, setTrail] = useState<TrailState>({
    loading: true, loadingOlder: false, records: [], hasMore: false, failed: false,
  })
  const [headActions, setHeadActions] = useState<HTMLElement | null>(null)
  const [exporting, setExporting] = useState(false)

  // Export streams the session's stored trail file straight from the host:
  // the route pipes the file to the response, so neither side buffers the
  // whole trail in memory.
  const exportTrail = useCallback(async (): Promise<void> => {
    if (trail.records.length === 0 || exporting) return
    setExporting(true)
    try {
      const response = await fetch('/api/dsh-safe-tool-settings/reviews-export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      if (!response.ok) throw new Error('export failed')
      const data = await response.blob()
      const url = URL.createObjectURL(data)
      const anchor = document.createElement('a')
      anchor.href = url
      // The host names the file after the session's encoded id; slicing the
      // raw session id client-side produced names like "session-" because the
      // id itself opens with that word.
      const disposition = response.headers.get('content-disposition') ?? ''
      const named = /filename="([^"]+)"/.exec(disposition)
      anchor.download = named?.[1] ?? `dsh-safe-tool-review-${sessionId}.jsonl`
      anchor.click()
      URL.revokeObjectURL(url)
    } catch {
      // Non-fatal: the trail stays as it is; the next click retries.
    } finally {
      setExporting(false)
    }
  }, [sessionId, trail.records.length, exporting])
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [clearing, setClearing] = useState(false)

  const load = useCallback(async () => {
    if (sessionId === undefined) {
      setTrail({ loading: false, loadingOlder: false, records: [], hasMore: false, failed: false })
      return
    }
    setTrail(previous => ({ ...previous, loading: true, loadingOlder: false }))
    try {
      const page = await fetchRecords(String(sessionId), { limit: TRAIL_PAGE_SIZE })
      setTrail({ loading: false, loadingOlder: false, records: page.records, hasMore: page.hasMore, failed: false })
    } catch {
      setTrail(previous => ({ ...previous, loading: false, loadingOlder: false, records: [], hasMore: false, failed: true }))
    }
  }, [fetchRecords, sessionId])

  const loadOlder = useCallback(async () => {
    if (sessionId === undefined || trail.loading || trail.loadingOlder || !trail.hasMore) return
    const oldest = trail.records[trail.records.length - 1]
    if (oldest === undefined) return
    setTrail(previous => ({ ...previous, loadingOlder: true }))
    try {
      // The cursor is the oldest loaded record: the page continues the list
      // with everything stored older than it, still newest first, so the
      // appended records extend the scroll without moving the viewport.
      const page = await fetchRecords(String(sessionId), { limit: TRAIL_PAGE_SIZE, beforeId: oldest.id })
      setTrail(previous => ({
        ...previous,
        loadingOlder: false,
        records: [...previous.records, ...page.records],
        hasMore: page.hasMore,
      }))
    } catch {
      // Paging is best-effort: the loaded window stays and the next scroll
      // can try again.
      setTrail(previous => ({ ...previous, loadingOlder: false }))
    }
  }, [fetchRecords, sessionId, trail])

  // The host raises a document update for this entry after every settled
  // review, so the counter is the live trigger for this session's trail. The
  // refresh merges the newest page's unseen records into the front and never
  // resets the loaded history, so paging deeper never loses the user's place.
  const refresh = useCallback(async () => {
    if (sessionId === undefined) {
      setTrail({ loading: false, loadingOlder: false, records: [], hasMore: false, failed: false })
      return
    }
    try {
      const page = await fetchRecords(String(sessionId), { limit: TRAIL_PAGE_SIZE })
      setTrail(previous => {
        if (previous.records.length === 0) {
          return { loading: false, loadingOlder: false, records: page.records, hasMore: page.hasMore, failed: false }
        }
        const known = new Set(previous.records.map(record => record.id))
        const fresh = page.records.filter(record => !known.has(record.id))
        return { ...previous, loading: false, failed: false, records: [...fresh, ...previous.records] }
      })
    } catch {
      // A failed refresh keeps what the trail already holds; only a first
      // load that fails names the failure.
      setTrail(previous => ({ ...previous, loading: false, failed: previous.records.length === 0 }))
    }
  }, [fetchRecords, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh, revision])

  const clear = useCallback(async () => {
    if (sessionId === undefined || clearing) return
    setClearing(true)
    try {
      await clearRecords(String(sessionId))
      await load()
    } catch {
      // Clearing is best-effort; the trail keeps what it still holds.
    } finally {
      setClearing(false)
    }
  }, [clearRecords, clearing, load, sessionId])

  // The settings tab edits the live config form; the form is a store, so the
  // view re-reads it through the standard subscription.
  const formSnapshot = useSyncExternalStore(
    useCallback((listener: () => void) => form.subscribe(listener), [form]),
    () => form.getSnapshot(),
    () => form.getSnapshot(),
  )
  // Whether the trail is being kept at all: `deleteReviewRecords` deletes every
  // record after the review, so an empty trail then means "off", not "none yet".
  // The old field name answers only while the new one was never set.
  const recordsKept = formSnapshot.status === 'ready' && formSnapshot.value !== undefined
    ? ((formSnapshot.value as { deleteReviewRecords?: unknown }).deleteReviewRecords
      ?? (formSnapshot.value as { deleteReviewerSessions?: unknown }).deleteReviewerSessions
      ?? true) === false
    : true

  // The trail is newest first, so the stored-but-unloaded records sit past the
  // scroll body's bottom edge; nearing it loads the next page. The guards keep
  // one page in flight and stop when nothing older is stored.
  const onBodyScroll = useCallback(() => {
    if (tab !== 'trail') return
    const el = bodyRef.current
    if (el === null) return
    if (el.scrollTop + el.clientHeight < el.scrollHeight - TRAIL_LOAD_THRESHOLD_PX) return
    void loadOlder()
  }, [loadOlder, tab])

  return (
    <div className="dshst-view" data-conversation-composer-overlay="">
      <div className="dshst-viewHead">
        <div className="dshst-subtabs">
          <button
            type="button"
            className={`dshst-subtab${tab === 'trail' ? ' dshst-subtabOn' : ''}`}
            onClick={() => setTab('trail')}
          >{t('t71')}</button>
          <button
            type="button"
            className={`dshst-subtab${tab === 'settings' ? ' dshst-subtabOn' : ''}`}
            onClick={() => setTab('settings')}
          >{t('t72')}</button>
        </div>
        <span className="dshst-summary">
          {tab === 'settings'
            ? t('t74')
            : trail.loading
              ? t('t40')
              : trail.failed
                ? t('t76')
                : trail.records.length > 0
                  ? `${trail.records.length} ${t('t106')}`
                  : recordsKept ? t('t73') : t('t110')}
        </span>
        {tab === 'trail' ? (
          <div className="dshst-headActions">
            <button
              type="button"
              className="dshst-btn dshst-discard"
              disabled={exporting || trail.records.length === 0}
              title={t('t128')}
              onClick={() => void exportTrail()}
            >{t('t127')}</button>
            <button
              type="button"
              className="dshst-btn dshst-discard"
              disabled={clearing || trail.records.length === 0}
              onClick={() => void clear()}
            >{t('t75')}</button>
          </div>
        ) : (
          <span ref={setHeadActions} className="dshst-headActions" />
        )}
      </div>

      <div ref={bodyRef} className="dshst-viewBody" onScroll={onBodyScroll}>
        {tab === 'trail' ? (
          trail.loading && trail.records.length === 0 ? (
            <p className="dshst-empty">{t('t40')}</p>
          ) : trail.failed ? (
            <p className="dshst-empty">{t('t76')}</p>
          ) : trail.records.length === 0 ? (
            recordsKept ? (
              <p className="dshst-empty">{t('t73')}</p>
            ) : (
              <div className="dshst-emptyBox">
                <p className="dshst-emptyTitle">{t('t110')}</p>
                <p className="dshst-emptyHint">{t('t111')}</p>
              </div>
            )
          ) : (
            <div className="dshst-records">
              {trail.records.map(record => (
                <div
                  key={record.id}
                  className={`dshst-record ${record.approve ? 'dshst-recordOk' : 'dshst-recordBad'}`}
                >
                  <div className="dshst-recordHead">
                    <span className={`dshst-badge ${record.approve ? 'dshst-badgeOk' : 'dshst-badgeBad'}`}>
                      {record.approve ? t('t51') : t('t52')}
                    </span>
                    <span className="dshst-recordTool">{record.tool}</span>
                    <span className="dshst-recordSource">{sourceLabel(t, record.source)}</span>
                    {typeof record.provider === 'string' && record.provider.length > 0
                      && typeof record.model === 'string' && record.model.length > 0 ? (
                      <span className="dshst-recordSource">{record.provider} {record.model}</span>
                    ) : null}
                    <span className="dshst-recordTime">{formatDateTime(record.time)}</span>
                  </div>
                  <p className="dshst-recordReason">{record.reason}</p>
                  {record.arguments.length > 0 ? (
                    <pre className="dshst-recordArgs">{record.arguments}</pre>
                  ) : null}
                  {record.error !== undefined ? (
                    <details className="dshst-recordDebug">
                      <summary>{t('t129')}</summary>
                      {record.error.provider !== undefined || record.error.model !== undefined
                        || record.error.temperature !== undefined || record.error.maxTokens !== undefined ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t134')}</label>
                          <pre className="dshst-recordArgs">{
                            [
                              record.error.provider !== undefined ? `provider: ${record.error.provider}` : undefined,
                              record.error.model !== undefined ? `model: ${record.error.model}` : undefined,
                              record.error.temperature !== undefined ? `temperature: ${record.error.temperature}` : undefined,
                              record.error.maxTokens !== undefined ? `maxTokens: ${record.error.maxTokens}` : undefined,
                            ].filter(line => line !== undefined).join('\n')
                          }</pre>
                        </div>
                      ) : null}
                      {record.error.failure !== undefined && record.error.failure.length > 0 ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t135')}</label>
                          <pre className="dshst-recordArgs">{record.error.failure}</pre>
                        </div>
                      ) : null}
                      {record.error.system !== undefined ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t133')}</label>
                          <pre className="dshst-recordArgs">{record.error.system}</pre>
                        </div>
                      ) : null}
                      {record.error.prompt !== undefined ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t130')}</label>
                          <pre className="dshst-recordArgs">{record.error.prompt}</pre>
                        </div>
                      ) : null}
                      {record.error.thinking !== undefined && record.error.thinking.length > 0 ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t132')}</label>
                          <pre className="dshst-recordArgs">{record.error.thinking}</pre>
                        </div>
                      ) : null}
                      {record.error.response !== undefined && record.error.response.length > 0 ? (
                        <div className="dshst-debugBlock">
                          <label className="dshst-debugLabel">{t('t131')}</label>
                          <pre className="dshst-recordArgs">{record.error.response}</pre>
                        </div>
                      ) : null}
                    </details>
                  ) : null}
                </div>
              ))}
            </div>
          )
        ) : (
          <>
            <SettingsEditor
              t={t}
              face={{ snapshot: formSnapshot, mutate: ops => form.mutate(ops), fetchCatalog: fetchModelCatalog }}
              actionsPortalTarget={headActions}
            />
            <CriteriaCard t={t} />
            <StatsManager t={t} face={stats} />
          </>
        )}
      </div>
    </div>
  )
}

/** The label of one record's source. */
function sourceLabel(t: (key: string) => string, source: ReviewRecord['source']): string {
  switch (source) {
    case 'ai': return t('t77')
    case 'human': return t('t78')
    default: return t('t79')
  }
}
