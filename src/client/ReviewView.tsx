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

import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SnapshotStore } from './store.ts'
import type { ReviewRecord } from '../types.ts'
import { SettingsEditor } from './SettingsEditor.tsx'

/** Registration-side injected face of the review view. */
export interface ReviewViewInjected {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  hooks: {
    /** Bumped whenever the host raised a document update for this entry. */
    reviewRevision: SnapshotStore<number>
  }
  /** Read one session's review records. */
  fetchRecords: (sessionId: string) => Promise<ReviewRecord[]>
  /** Drop one session's review records (and its tally). */
  clearRecords: (sessionId: string) => Promise<void>
  /** The row's live config form; the settings tab edits through it. */
  form: ConfigForm<Record<string, unknown>>
}

/** Full component props assembled by the Conversation View slot renderer. */
export type ReviewViewProps =
  PropsRuntime<'conversation.view'>
  & InjectFace<ReviewViewInjected>

/** The view's own tabs. */
type ReviewTab = 'trail' | 'settings'

/** The trail's loading state. */
interface TrailState {
  loading: boolean
  records: ReviewRecord[]
  failed: boolean
}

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
  t, sessionId, useReviewRevision, fetchRecords, clearRecords, form,
}: ReviewViewProps): ReactNode {
  const [tab, setTab] = useState<ReviewTab>('trail')
  const revision = useReviewRevision(value => value)
  const [trail, setTrail] = useState<TrailState>({ loading: true, records: [], failed: false })
  const [clearing, setClearing] = useState(false)

  const load = useCallback(async () => {
    if (sessionId === undefined) {
      setTrail({ loading: false, records: [], failed: false })
      return
    }
    setTrail(previous => ({ ...previous, loading: true }))
    try {
      const records = await fetchRecords(String(sessionId))
      setTrail({ loading: false, records, failed: false })
    } catch {
      setTrail({ loading: false, records: [], failed: true })
    }
  }, [fetchRecords, sessionId])

  // The host raises a document update for this entry after every settled
  // review, so the counter is the live trigger for this session's trail.
  useEffect(() => {
    void load()
  }, [load, revision])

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
          <button
            type="button"
            className="dshst-btn dshst-discard"
            disabled={clearing || trail.records.length === 0}
            onClick={() => void clear()}
          >{t('t75')}</button>
        ) : null}
      </div>

      <div className="dshst-viewBody">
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
                    <span className="dshst-recordTime">{formatDateTime(record.time)}</span>
                  </div>
                  <p className="dshst-recordReason">{record.reason}</p>
                  {record.arguments.length > 0 ? (
                    <pre className="dshst-recordArgs">{record.arguments}</pre>
                  ) : null}
                </div>
              ))}
            </div>
          )
        ) : (
          <SettingsEditor
            t={t}
            face={{ snapshot: formSnapshot, mutate: ops => form.mutate(ops) }}
          />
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
