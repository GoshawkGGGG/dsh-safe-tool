/**
 * Browser half of `dsh-safe-tool`.
 *
 * - The settings card registers into the Plugins page's `plugins.row.config`
 *   slot, keyed by `<package>#<row id>` (`dsh-safe-tool#dsh-safe-tool`). The
 *   page owner supplies a live `ConfigPageForm` face over the Host entry's
 *   configuration.
 * - The in-session review view registers into the `conversation.view` slot —
 *   the row of Conversation target Views beside Chat and Trajectory. Whether
 *   it is registered follows the config form: the trail switch hides it
 *   outright, and the "only while enabled" switch decides whether a disabled
 *   plugin also hides it. It carries this session's review trail plus the
 *   plugin's settings as two peer tabs.
 * - The Plugins page's update tab registers into `plugins.tab`: it offers the
 *   repository's newer releases as official git updates.
 * - The session-header approval button keeps its slot
 *   (`conversation.session.header.actions`); its enable switch writes through
 *   the shared `configForms` service. Its popover portals to `document.body`:
 *   since dsh 0.2.2-rc.1 the header's title cluster clips overflow
 *   (`overflow: clip` + `container-type: inline-size`), and the slot contract
 *   requires overlays to portal.
 * - Per-session approval tallies live in this plugin's own settings document
 *   (its Loader entry) and are served through the plugin's own HTTP bridge.
 *   Refresh is push-triggered by `settings/document-updated` for that entry —
 *   the same event the review trail listens to — so one review costs exactly
 *   one read. No polling, no session-log events.
 * @module dsh-safe-tool/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from './store.ts'
import { LOCALE_NAMESPACE, UI_DICTIONARIES } from './locale.ts'
// Type-only augmentation imports (erased from the bundle): `ctx.slots`,
// the session-scope `sessionId` standard prop, and the SlotMap entries for
// the slots this plugin contributes into.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Loads the Cordis `Events` declaration for `settings/document-updated`; the
// forwarded-event key union of `ctx.remote.$on` is the intersection of that
// interface with the forward allowlist, so without this import the key is not
// in the union and the subscription below fails to compile.
import type {} from '@deepseek-ai/dsh-settings/types'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  ApprovalHeaderButton,
  type ApprovalHeaderState,
  type ApprovalStats,
  type HeaderButtonInjected,
} from './HeaderButton.tsx'
import { ApprovalCard, type ReviewSummary } from './ApprovalCard.tsx'
import { ReviewView, type ReviewViewInjected } from './ReviewView.tsx'
import { UpdateTab, type GitVersion, type InstalledBundle, type UpdateTabInjected } from './UpdateTab.tsx'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ReviewRecord } from '../types.ts'

export const inject = ['slots', 'configForms', 'remote', 'remote.models', 'sessions', 'locale'] as const

/** The Loader entry id this bundle's patch declares — also the settings namespace. */
const ENTRY_ID = 'dsh-safe-tool'
/** Keyed slot key: `<package name>#<row id>`. */
const ROW_CONFIG_KEY = `${ENTRY_ID}#${ENTRY_ID}`
const BRIDGE_PREFIX = '/api/dsh-safe-tool-settings'

/** Fetch the per-session stats from the plugin bridge ({} when unavailable). */
async function fetchStats(): Promise<Record<string, ApprovalStats>> {
  const response = await fetch(`${BRIDGE_PREFIX}/stats-list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const result = await response.json()
  if (!result.ok) return {}
  return result.sessions ?? {}
}

/** One page of a session's trail as the bridge answers it, newest first. */
interface RecordPage {
  /** The page's records, newest first. */
  records: ReviewRecord[]
  /** Whether records older than this page are still stored. */
  hasMore: boolean
}

/**
 * Fetch one page of a session's review records from the plugin bridge.
 *
 * The page is the defensive bound on both ends — the trail file itself may be
 * unbounded, so the older records wait behind the cursor (`beforeId`) until
 * the view scrolls them in.
 */
async function fetchRecords(
  sessionId: string,
  page?: { limit?: number; beforeId?: string },
): Promise<RecordPage> {
  const response = await fetch(`${BRIDGE_PREFIX}/reviews-list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, limit: page?.limit, beforeId: page?.beforeId }),
  })
  const result = await response.json()
  if (!result.ok || !Array.isArray(result.records)) return { records: [], hasMore: false }
  return { records: result.records as ReviewRecord[], hasMore: result.hasMore === true }
}

/** Fetch the stored review records, summarised per session. */
async function fetchReviewSummary(): Promise<ReviewSummary[]> {
  const response = await fetch(`${BRIDGE_PREFIX}/reviews-summary`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const result = await response.json()
  if (!result.ok || !Array.isArray(result.sessions)) return []
  return result.sessions as ReviewSummary[]
}

/** Drop one session's review records through the plugin bridge. */
async function clearSessionRecords(sessionId: string): Promise<void> {
  await fetch(`${BRIDGE_PREFIX}/reviews-clear`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
}

/** Fetch the repository's released versions from the plugin bridge. */
async function fetchGitVersions(): Promise<GitVersion[]> {
  const response = await fetch(`${BRIDGE_PREFIX}/git-versions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  const result = await response.json()
  if (!result.ok || !Array.isArray(result.versions)) return []
  return result.versions as GitVersion[]
}

// CSS inlined at build time (the 0.1.x lib/style.css companion file).
const css = [
  '.dshst-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:8px;min-width:0;transition:border-color .16s,background .16s;overflow:hidden}',
  '.dshst-body{flex-direction:column;gap:14px;padding:14px 14px 12px;display:flex}',
  '.dshst-groups{display:flex;flex-direction:column;gap:8px}',
  '.dshst-stack{display:flex;flex-direction:column;gap:8px}',
  '.dshst-group{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:8px;min-width:0;overflow:hidden;transition:border-color .16s,background .16s}',
  '.dshst-group[open]{border-color:var(--dsw-alias-border-l1)}',
  '.dshst-groupHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:11px 14px;margin:0;cursor:pointer;list-style:none;user-select:none;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;transition:background-color .13s}',
  '.dshst-groupHeader::-webkit-details-marker{display:none}',
  '.dshst-groupHeader::marker{content:\'\'}',
  '.dshst-groupHeader:hover{background:var(--dsw-alias-interactive-bg-hover)}',
  '.dshst-groupHeader:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}',
  '.dshst-groupHeader::after{content:\'\';width:7px;height:7px;flex:none;border-right:1.5px solid var(--dsw-alias-label-secondary);border-bottom:1.5px solid var(--dsw-alias-label-secondary);transform:rotate(-45deg);transition:transform .18s;margin-bottom:3px}',
  '.dshst-group[open]>.dshst-groupHeader::after{transform:rotate(45deg);margin-bottom:0}',
  '.dshst-group[open]>.dshst-groupHeader{border-bottom:1px solid var(--dsw-alias-border-l2)}',
  '.dshst-groupTitle{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;letter-spacing:.01em}',
  '.dshst-groups>.dshst-group>.dshst-body{padding:14px 14px 12px 26px;margin-left:2px;border-left:1px solid var(--dsw-alias-border-l2)}',
  '.dshst-footer{justify-content:space-between;align-items:center;gap:8px;display:flex;flex-wrap:wrap}',
  '.dshst-footerRight{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.dshst-failed{color:var(--dsw-alias-state-error-primary);font-size:12px}',
  '.dshst-field{flex-direction:column;gap:4px;min-width:0;display:flex}',
  '.dshst-fieldSub{margin-left:18px}',
  '.dshst-label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500}',
  '.dshst-switch{position:relative;width:36px;height:20px;flex:none;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);padding:0;cursor:pointer;transition:background-color .15s,border-color .15s;vertical-align:middle}',
  '.dshst-switchOn{background:var(--dsw-alias-state-success-container);border-color:var(--dsw-alias-state-success-primary)}',
  '.dshst-switch:disabled{opacity:.55;cursor:default}',
  '.dshst-switch:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
  '.dshst-switchKnob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-primary);transition:transform .15s}',
  '.dshst-switchOn .dshst-switchKnob{transform:translateX(16px);background:var(--dsw-alias-state-success-primary)}',
  '.dshst-switchLabel{margin-left:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
  '.dshst-select{border:1px solid var(--dsw-alias-border-l2);font:inherit;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-input-major);border-radius:6px;padding:6px 8px;font-size:13px;transition:border-color .13s,box-shadow .13s;width:100%;box-sizing:border-box}',
  '.dshst-input{border:1px solid var(--dsw-alias-border-l2);font:inherit;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-input-major);border-radius:6px;padding:6px 8px;font-size:13px;transition:border-color .13s,box-shadow .13s;width:100%;box-sizing:border-box}',
  '.dshst-input:disabled,.dshst-select:disabled{opacity:.6;cursor:default}',
  '.dshst-sizeRow{display:flex;align-items:center;gap:8px}',
  '.dshst-sizeRow .dshst-input{flex:1;min-width:0}',
  '.dshst-sizeRow .dshst-select{width:auto;flex:none}',
  '.dshst-input:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
  '.dshst-hint{color:var(--dsw-alias-label-secondary);margin:0;font-size:12px}',
  '.dshst-btn{font:inherit;cursor:pointer;border-radius:6px;padding:5px 12px;font-size:13px;transition:background-color .13s,border-color .13s,color .13s}',
  '.dshst-save{border:1px solid var(--dsw-alias-button-info-fill);background:var(--dsw-alias-button-info-fill);color:var(--dsw-alias-label-primary-foreground)}',
  '.dshst-save:hover:not(:disabled){border-color:var(--dsw-alias-button-info-hover);background:var(--dsw-alias-button-info-hover)}',
  '.dshst-save:disabled{opacity:.5;cursor:default}',
  '.dshst-discard{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary)}',
  '.dshst-discard:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
  '.dshst-discard:disabled{opacity:.5;cursor:default}',
  '.dshst-pending{color:var(--dsw-alias-state-warn-primary);white-space:nowrap;flex:none;font-size:12px;margin-left:6px}',
  '.dshst-summary{color:var(--dsw-alias-label-tertiary);font-size:13px}',
  '.dshst-view{display:flex;flex-direction:column;gap:10px;height:100%;min-height:0;overflow:hidden;padding:8px 16px calc(var(--dsh-composer-height,152px) + 8px);box-sizing:border-box}',
  '.dshst-viewHead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:4px 2px}',
  '.dshst-headActions{display:flex;align-items:center;gap:8px;margin-left:auto;margin-right:18px;flex-wrap:wrap}',
  '.dshst-criteriaText{font-family:var(--dsw-alias-font-mono,monospace);min-height:270px;resize:vertical;white-space:pre-wrap;line-height:1.5;padding:8px 7px}',
  '.dshst-note{flex:1;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
  '.dshst-noteDirty{color:var(--dsw-alias-state-error-primary)}',
  '.dshst-subtabs{display:flex;align-items:center;gap:2px;padding:2px;border-radius:9px;background:var(--dsw-alias-bg-layer-1)}',
  '.dshst-subtab{font:inherit;font-size:13px;cursor:pointer;padding:4px 12px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);transition:background-color .13s,color .13s}',
  '.dshst-subtab:hover{background:var(--dsw-alias-interactive-bg-hover)}',
  '.dshst-subtab:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
  '.dshst-subtabOn{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3);font-weight:600}',
  '.dshst-viewBody{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;scrollbar-gutter:stable}',
  '.dshst-viewBody>*{flex:none}',
  '.dshst-empty{margin:0;padding:28px 16px;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary)}',
  '.dshst-emptyBox{margin:0;padding:32px 16px;display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center}',
  '.dshst-emptyTitle{margin:0;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
  '.dshst-emptyHint{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary);max-width:440px;line-height:1.5}',
  '.dshst-records{display:flex;flex-direction:column;gap:8px}',
  '.dshst-record{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}',
  '.dshst-recordOk{border-left:3px solid var(--dsw-alias-state-success-primary)}',
  '.dshst-recordBad{border-left:3px solid var(--dsw-alias-state-error-primary)}',
  '.dshst-recordHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.dshst-badge{border-radius:999px;padding:1px 8px;font-size:12px;font-weight:600}',
  '.dshst-badgeOk{background:var(--dsw-alias-state-success-container);color:var(--dsw-alias-state-success-primary)}',
  '.dshst-badgeBad{background:var(--dsw-alias-state-error-container);color:var(--dsw-alias-state-error-primary)}',
  '.dshst-recordTool{font-family:monospace;font-size:12px;color:var(--dsw-alias-label-primary)}',
  '.dshst-recordSource{font-size:12px;color:var(--dsw-alias-label-secondary)}',
  '.dshst-recordTime{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-left:auto}',
  '.dshst-recordReason{margin:0;font-size:13px;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-word}',
  '.dshst-recordArgs{margin:0;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:12px;white-space:pre-wrap;word-break:break-all;max-height:180px;overflow:auto}',
  '.dshst-recordDebug{display:flex;flex-direction:column;gap:6px;margin:0}',
  '.dshst-recordDebug>summary{cursor:pointer;list-style:none;align-self:flex-start;font-size:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:3px 10px;color:var(--dsw-alias-label-secondary)}',
  '.dshst-recordDebug>summary::-webkit-details-marker{display:none}',
  '.dshst-debugBlock{display:flex;flex-direction:column;gap:3px;min-width:0}',
  '.dshst-debugLabel{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
  '.dshst-updateTab{display:flex;flex-direction:column;gap:8px}',
  '.dshst-statList{display:flex;flex-direction:column;gap:2px;max-height:220px;overflow-y:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:4px;background:var(--dsw-alias-bg-layer-1)}',
  '.dshst-statRow{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;font-size:12px;color:var(--dsw-alias-label-primary);flex-wrap:wrap}',
  '.dshst-statRow:hover{background:var(--dsw-alias-interactive-bg-hover)}',
  '.dshst-statName{display:flex;flex-direction:column;gap:1px;flex:1 1 200px;min-width:0}',
  '.dshst-statTitle{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.dshst-statId{font-family:monospace;font-size:11px;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
  '.dshst-statMeta{display:flex;align-items:center;gap:12px;flex:none;margin-left:auto;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
  '.dshst-statMeta b{font-weight:600;color:var(--dsw-alias-label-primary)}',
].join('')

export function apply(ctx: ClientContext): void {
  // Card CSS is an effect-owned resource: the tag is removed when this bundle's
  // client run is disposed, instead of leaking across reloads in document.head.
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const tagId = 'dsh-safe-tool/card.css'
    if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return () => {}
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-safe-tool'
    tag.dataset.pluginCss = tagId
    tag.textContent = css
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-safe-tool: card css')

  // Shared config face for this bundle's row: reads derive from the shared
  // describe mirror; writes go through the form controller, which resolves the
  // current revision itself (the tallies write into the same document, so a
  // revision captured at render time can already be stale).
  const form = ctx.configForms.get<Record<string, unknown>>(ENTRY_ID)

  // Live stats store: seeded once, then refreshed by the platform's forwarded
  // `settings/document-updated` for this plugin's own entry. A tally write
  // therefore costs exactly one read, immediately, and nothing at all while
  // idle.
  const statsStore = createSnapshotStore<ApprovalHeaderState>({ loading: true, sessions: {} })
  // The review trail listens to the same push: every settled review writes the
  // session's tally, so this counter is the trail's live trigger.
  const revisionStore = createSnapshotStore<number>(0)
  const refreshStats = (): void => {
    void fetchStats().then(sessions => {
      statsStore.set({ loading: false, sessions })
    }).catch(() => {
      statsStore.update(draft => { draft.loading = false })
    })
    revisionStore.update(value => { value += 1 })
  }

  // Subscription first, then the seed read, so a write that lands during
  // startup cannot slip between the two.
  ctx.effect(
    () => {
      try {
        return ctx.remote.$on('settings/document-updated', (ns: unknown) => {
          if (String(ns) === ENTRY_ID) refreshStats()
        })
      } catch (error) {
        // A carrier without interactive approval makes `$on` throw. That must
        // not abort the rest of this half (the card, the view and the button).
        ctx.logger('dsh-safe-tool').warn('forwarded stats events are unavailable; tallies stay at their last read: %C', error)
        return () => {}
      }
    },
    'dsh-safe-tool: stats live refresh',
  )
  refreshStats()

  // Shared "unsaved" flag: the page renders the row summary and the editor as
  // two separate mounts of this card, so the indicator 0.1.x showed in its own
  // header only works if both read one store.
  const unsavedStore = createSnapshotStore<boolean>(false)

  // Visible copy flows through the Client locale service (never literals): the
  // dictionaries are registered for this bundle's namespace and every render
  // reads them through the bound translate function.
  // The registration is effect-owned (the shipped `ui-jobs` pattern): the
  // service-level dictionary map does not track the registering context, so
  // un-held disposers would both leak the dictionaries and make a client-half
  // reload throw "namespace already has locale" on re-registration.
  ctx.effect(
    () => {
      const disposers = Object.entries(UI_DICTIONARIES).map(
        ([locale, dictionary]) => ctx.locale.register(LOCALE_NAMESPACE, locale, dictionary),
      )
      return () => { for (const dispose of disposers) dispose() }
    },
    'dsh-safe-tool: locale dictionaries',
  )
  const t = ctx.locale.bind(LOCALE_NAMESPACE)

  // The platform session list carries each session's current title; joining
  // it into the stats rows makes them recognizable. Failures degrade to ids.
  const fetchSessionTitles = async (): Promise<Record<string, string>> => {
    const titles: Record<string, string> = {}
    // The runtime `sessions` face is the session-controller's: its list store
    // folds every session's displayTitle (durable title → project basename →
    // id — the field the sidebar rows render). The dsh-session augmentation
    // types this member as the live SessionStore instead, so read it through
    // a local structural type.
    const list = (ctx.sessions as unknown as {
      list: { getSnapshot(): { byId: Record<string, { displayTitle?: unknown }> } }
    }).list
    for (const [id, summary] of Object.entries(list.getSnapshot().byId)) {
      if (typeof summary.displayTitle === 'string' && summary.displayTitle.length > 0) {
        titles[id] = summary.displayTitle
      }
    }
    return titles
  }
  const statsFace = { t, fetchStats, fetchReviewSummary, fetchTitles: fetchSessionTitles, unsaved: unsavedStore }
  // The platform model catalog feeds the provider/model dropdowns; failures
  // fall the editor back to free-text inputs.
  const fetchModelCatalog = async (): Promise<ModelCatalogLight> => {
    const result = await ctx.remote.models.catalog()
    if (!result.ok || result.value === undefined) return { groups: [] }
    return {
      groups: result.value.groups.map(group => ({
        id: group.id,
        models: group.models.map(model => ({ id: model.id })),
      })),
    }
  }

  // Settings card. `plugins.row.config` is keyed by `<package>#<row id>`; the
  // page owner passes the live form face (`view: 'summary' | 'page'`).
  ctx.slots.inject('plugins.row.config', () =>
    ctx.slots.register(
      {
        name: 'plugins.row.config',
        key: ROW_CONFIG_KEY,
      },
      (props: PluginConfigViewProps) =>
        ApprovalCard({ t, view: props.view, form: props.form, fetchModelCatalog, stats: statsFace }),
    ),
  )

  // Session-header approval button: live stats via the inject `hooks`
  // compartment, the enable switch writes through the shared config form.
  // Built once for the same identity-stability reason as `statsFace`.
  const headerFace: HeaderButtonInjected = {
    t,
    hooks: { approvalStats: statsStore },
    form,
  }
  ctx.slots.inject('conversation.session.header.actions', () =>
    ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'dsh-safe-tool-header-btn',
        order: 50,
        inject: (_sessionId: SessionId): HeaderButtonInjected => headerFace,
      },
      ApprovalHeaderButton,
    ),
  )

  // The in-session review view. Its visibility follows three switches read
  // from the live config form: the trail switch hides the view outright; the
  // "only while enabled" switch decides whether a disabled plugin also hides
  // it (off keeps the view up even then).
  const viewFace: ReviewViewInjected = {
    t,
    hooks: { reviewRevision: revisionStore },
    fetchRecords,
    clearRecords: clearSessionRecords,
    fetchModelCatalog,
    stats: { fetchStats, fetchReviewSummary, fetchTitles: fetchSessionTitles },
    form,
  }
  let viewDispose: (() => void) | undefined
  const syncReviewView = (): void => {
    const snapshot = form.getSnapshot()
    const value = snapshot.status === 'ready'
      ? snapshot.value as Record<string, unknown> | undefined
      : undefined
    const enabled = value?.enabled !== false
    const showTrail = value?.showReviewTrail !== false
    const onlyWhenEnabled = value?.reviewTrailOnlyWhenEnabled !== false
    const visible = showTrail && (enabled || !onlyWhenEnabled)
    if (visible && viewDispose === undefined) {
      viewDispose = ctx.slots.inject('conversation.view', () =>
        ctx.slots.register(
          {
            name: 'conversation.view',
            id: 'dsh-safe-tool-review',
            order: 30,
            label: () => t('t70'),
            inject: (_sessionId: SessionId): ReviewViewInjected => viewFace,
          },
          ReviewView,
        ),
      )
      return
    }
    if (!visible && viewDispose !== undefined) {
      viewDispose()
      viewDispose = undefined
    }
  }
  ctx.effect(() => {
    const unsubscribe = form.subscribe(syncReviewView)
    syncReviewView()
    return () => {
      unsubscribe()
      viewDispose?.()
      viewDispose = undefined
    }
  }, 'dsh-safe-tool: review view registration')

  // The Plugins page's update tab: the official git update needs a target
  // spec, and only a contributed tab can supply one.
 const updateFace: UpdateTabInjected = {
    t,
    listBundles: async (): Promise<InstalledBundle[]> => {
      const result = await ctx.remote.pluginManager.listBundles({})
      if (!result.ok) return []
      return result.value as InstalledBundle[]
    },
    fetchGitVersions,
    removeBundle: async (packageName: string) => {
      const result = await ctx.remote.pluginManager.removeBundle(packageName)
      return result.ok
        ? { ok: true }
        : { ok: false, error: { code: result.error?.code, message: result.error?.message } }
    },
  }
  ctx.slots.inject('plugins.tab', () =>
    ctx.slots.register(
      {
        name: 'plugins.tab',
        id: 'dsh-safe-tool-updates',
        order: 30,
        label: () => t('t80'),
        inject: (): UpdateTabInjected => updateFace,
      },
      UpdateTab,
    ),
  )
}
import type { ModelCatalogLight } from './SettingsEditor.tsx'
