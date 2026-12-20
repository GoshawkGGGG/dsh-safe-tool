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

import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { SnapshotStore } from './store.ts'
import { SettingsEditor, type SettingsFace } from './SettingsEditor.tsx'
import { StatsManager, type StatsManagerInjected } from './StatsManager.tsx'
import { CriteriaCard } from './CriteriaCard.tsx'

/** Owner props of the `plugins.row.config` slot (subset the card consumes). */
export interface ApprovalCardProps {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  view: 'summary' | 'page'
  form: ConfigPageForm | undefined
  /** The platform model catalog for the provider/model dropdowns (optional). */
  fetchModelCatalog?: SettingsFace['fetchCatalog']
  /** Stats bridge face for the tally manager. */
  stats: {
    fetchStats: StatsManagerInjected['fetchStats']
    fetchReviewSummary: StatsManagerInjected['fetchReviewSummary']
    fetchTitles?: StatsManagerInjected['fetchTitles']
    /** Shared "unsaved" flag (the row summary and the editor are two mounts). */
    unsaved: SnapshotStore<boolean>
  }
}

export type { ReviewSummary } from './StatsManager.tsx'

const CSS = {
  card: 'dshst-card',
  body: 'dshst-body',
  stack: 'dshst-stack',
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

export function ApprovalCard({ t, view, form, fetchModelCatalog, stats }: ApprovalCardProps): ReactNode {
  const [dirty, setDirty] = useState(false)

  // Mirror the dirty flag into the shared store so the row summary can show
  // the t('t1') marker that 0.1.x rendered in its own header.
  const unsaved = useSyncExternalStore(
    useCallback((listener: () => void) => stats.unsaved.subscribe(listener), [stats]),
    () => stats.unsaved.getSnapshot(),
    () => stats.unsaved.getSnapshot(),
  )

  // The summary mount renders a static one-liner: it must not drive bridge
  // traffic (the page mounts both views for the same row).
  const isSummary = view === 'summary'
  useEffect(() => {
    if (isSummary) return
    stats.unsaved.set(dirty)
  }, [isSummary, dirty, stats])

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

  return (
    <>
      <div className={CSS.stack}>
        <SettingsEditor
          t={t}
          onDirtyChange={setDirty}
          face={{
            snapshot: form.state,
            fetchCatalog: fetchModelCatalog,
            mutate: async ops => {
              try {
                return await form.mutate(ops)
              } catch {
                return false
              }
            },
          }}
        />

        <CriteriaCard t={t} />

        {/* ── 审批统计与审核记录：收在卡片最底 ── */}
        <StatsManager t={t} face={stats} />
        {writable ? null : <p className={CSS.hint}>{t('t3')}</p>}
      </div>
    </>
  )
}
