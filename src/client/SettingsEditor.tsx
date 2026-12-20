/**
 * The plugin's settings editor, shared by the Plugins page and the in-session
 * review view.
 *
 * The editor is driven by a plain face — the current values plus one write
 * action — so both callers can hand it their own source: the Plugins page
 * passes the page owner's `ConfigPageForm`, the session view passes the live
 * `ConfigForm` it subscribes to. The editor itself never subscribes: it
 * re-reads the face's snapshot whenever the owner re-renders it.
 *
 * @module dsh-safe-tool/client/SettingsEditor
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'

/** The values the editor reads and writes. */
export interface SettingsFace {
  /** The current values, or a snapshot that is not ready yet. */
  readonly snapshot: ConfigFormSnapshot<Record<string, unknown>> | undefined
  /** Write the edits; resolves to whether the Host accepted them. */
  readonly mutate: (ops: SettingsPathOpView[]) => Promise<boolean>
  /**
   * The platform's model catalog (providers and their models) for the
   * dropdowns. Optional: without it — or when the platform call fails — the
   * editor falls back to free-text inputs so custom setups keep working.
   */
  readonly fetchCatalog?: (() => Promise<ModelCatalogLight>) | undefined
}

/** The model catalog slice the dropdowns need: providers and their models. */
export interface ModelCatalogLight {
  groups: Array<{ id: string; models: Array<{ id: string }> }>
}

/** Client-side view of the plugin config (arrays flattened to editable strings). */
interface ApprovalConfigView {
  enabled: boolean
  provider: string
  model: string
  maxTokens: number
  timeoutMs: number
  humanTimeoutMs: number
  filterMode: 'deny-list' | 'allow-list'
  tools: string
  autoAllowPatterns: string
  deleteReviewRecords: boolean
  showReviewTrail: boolean
  reviewTrailOnlyWhenEnabled: boolean
  reviewRecordLimit: number
  reviewRecordMaxBytes: number
  reviewRecordMaxBytesUnit: 'KB' | 'MB' | 'GB'
  reviewRecordRetention: 'on-session-delete' | 'keep'
  contextTurns: number
  includeModelOutput: boolean
  includeSystemContext: boolean
}

/** Join a string array (if present) or return the fallback. */
function joinArray(value: unknown, fallback: string): string {
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : fallback
}

/** Decode the Host-resolved section into the editable view (defaults kept). */
function decodeConfig(value: Record<string, unknown> | undefined): ApprovalConfigView {
  // The record switch answers from the current field, then from the field
  // older profiles carry, and only then from the plugin's default.
  const legacy = value?.deleteReviewerSessions
  const deleting = typeof value?.deleteReviewRecords === 'boolean'
    ? value.deleteReviewRecords
    : typeof legacy === 'boolean'
      ? legacy
      : true
  const maxBytes = typeof value?.reviewRecordMaxBytes === 'number' ? value.reviewRecordMaxBytes : 0
  return {
    enabled: value?.enabled !== false,
    provider: typeof value?.provider === 'string' ? value.provider : '',
    model: typeof value?.model === 'string' ? value.model : '',
    maxTokens: typeof value?.maxTokens === 'number' ? value.maxTokens : 2048,
    timeoutMs: typeof value?.timeoutMs === 'number' ? value.timeoutMs : 30000,
    humanTimeoutMs: typeof value?.humanTimeoutMs === 'number' ? value.humanTimeoutMs : 30000,
    filterMode: value?.filterMode === 'allow-list' ? 'allow-list' : 'deny-list',
    tools: joinArray(value?.tools, 'bash, write'),
    autoAllowPatterns: joinArray(value?.autoAllowPatterns, ''),
    deleteReviewRecords: deleting,
    showReviewTrail: value?.showReviewTrail !== false,
    reviewTrailOnlyWhenEnabled: value?.reviewTrailOnlyWhenEnabled !== false,
    reviewRecordLimit: typeof value?.reviewRecordLimit === 'number' ? value.reviewRecordLimit : 500,
    reviewRecordMaxBytes: maxBytes,
    reviewRecordMaxBytesUnit: pickSizeUnit(maxBytes),
    reviewRecordRetention: value?.reviewRecordRetention === 'keep' ? 'keep' : 'on-session-delete',
    contextTurns: typeof value?.contextTurns === 'number' ? value.contextTurns : 3,
    includeModelOutput: value?.includeModelOutput === true,
    includeSystemContext: value?.includeSystemContext === true,
  }
}

/** Turn the editable view back into revision-fenced path ops. */
function configToOps(c: ApprovalConfigView): SettingsPathOpView[] {
  return [
    { op: 'set', path: ['enabled'], value: c.enabled },
    c.provider === '' ? { op: 'unset' as const, path: ['provider'] } : { op: 'set' as const, path: ['provider'], value: c.provider },
    c.model === '' ? { op: 'unset' as const, path: ['model'] } : { op: 'set' as const, path: ['model'], value: c.model },
    { op: 'set', path: ['maxTokens'], value: c.maxTokens },
    { op: 'set', path: ['timeoutMs'], value: c.timeoutMs },
    { op: 'set', path: ['humanTimeoutMs'], value: c.humanTimeoutMs },
    { op: 'set', path: ['filterMode'], value: c.filterMode },
    { op: 'set', path: ['tools'], value: c.tools.split(',').map(s => s.trim()).filter(s => s.length > 0) },
    { op: 'set', path: ['autoAllowPatterns'], value: c.autoAllowPatterns.split('\n').map(s => s.trim()).filter(s => s.length > 0) },
    { op: 'set', path: ['deleteReviewRecords'], value: c.deleteReviewRecords },
    // The pre-0.4 field leaves the document once the current one is written.
    { op: 'unset', path: ['deleteReviewerSessions'] },
    { op: 'set', path: ['showReviewTrail'], value: c.showReviewTrail },
    { op: 'set', path: ['reviewTrailOnlyWhenEnabled'], value: c.reviewTrailOnlyWhenEnabled },
    { op: 'set', path: ['reviewRecordLimit'], value: c.reviewRecordLimit },
    { op: 'set', path: ['reviewRecordMaxBytes'], value: c.reviewRecordMaxBytes },
    { op: 'set', path: ['reviewRecordRetention'], value: c.reviewRecordRetention },
    { op: 'set', path: ['contextTurns'], value: c.contextTurns },
    { op: 'set', path: ['includeModelOutput'], value: c.includeModelOutput },
    { op: 'set', path: ['includeSystemContext'], value: c.includeSystemContext },
  ]
}

/** Whether two decoded views carry the same editable values. The unit lens is
    deliberately left out: it is not stored config, so comparing only stored
    fields lets a manual unit pick survive Host re-dispatches. */
function sameView(a: ApprovalConfigView, b: ApprovalConfigView): boolean {
  return a.enabled === b.enabled
    && a.provider === b.provider
    && a.model === b.model
    && a.maxTokens === b.maxTokens
    && a.timeoutMs === b.timeoutMs
    && a.humanTimeoutMs === b.humanTimeoutMs
    && a.filterMode === b.filterMode
    && a.tools === b.tools
    && a.autoAllowPatterns === b.autoAllowPatterns
    && a.deleteReviewRecords === b.deleteReviewRecords
    && a.showReviewTrail === b.showReviewTrail
    && a.reviewTrailOnlyWhenEnabled === b.reviewTrailOnlyWhenEnabled
    && a.reviewRecordLimit === b.reviewRecordLimit
    && a.reviewRecordMaxBytes === b.reviewRecordMaxBytes
    && a.reviewRecordRetention === b.reviewRecordRetention
    && a.contextTurns === b.contextTurns
    && a.includeModelOutput === b.includeModelOutput
    && a.includeSystemContext === b.includeSystemContext
}

/** The units the record size limit is edited in; the profile stores bytes. */
const SIZE_UNITS = [
  { id: 'KB', factor: 1024 },
  { id: 'MB', factor: 1024 * 1024 },
  { id: 'GB', factor: 1024 * 1024 * 1024 },
] as const

/** Pick the unit a stored byte count reads most naturally in (MB when unset). */
function pickSizeUnit(bytes: number): 'KB' | 'MB' | 'GB' {
  if (bytes > 0 && bytes % SIZE_UNITS[2].factor === 0) return 'GB'
  if (bytes > 0 && bytes % SIZE_UNITS[1].factor === 0) return 'MB'
  if (bytes > 0) return 'KB'
  return 'MB'
}

/** The class names the editor shares with the plugin's card stylesheet. */
const CSS = {
  groups: 'dshst-groups',
  group: 'dshst-group',
  groupHeader: 'dshst-groupHeader',
  groupTitle: 'dshst-groupTitle',
  body: 'dshst-body',
  field: 'dshst-field',
  label: 'dshst-label',
  select: 'dshst-select',
  input: 'dshst-input',
  hint: 'dshst-hint',
  btn: 'dshst-btn',
  save: 'dshst-save',
  discard: 'dshst-discard',
  failed: 'dshst-failed',
  footer: 'dshst-footer',
  footerRight: 'dshst-footerRight',
}

/** The editor's props. */
export interface SettingsEditorProps {
  /** Translate this bundle's locale keys (bound by the Client locale service). */
  t: (key: string) => string
  /** The values to edit and the write action. */
  face: SettingsFace
  /** Whether the editor's own save/discard row is shown. */
  showActions?: boolean
  /**
   * When provided, the save/discard row renders into this element instead of
   * the in-flow footer card — the session view portals it into its head row.
   * `undefined` keeps the footer where it is; `null` means "target not mounted
   * yet", which renders nothing until the element appears.
   */
  actionsPortalTarget?: HTMLElement | null
  /** Report the editor's unsaved state, so an owner can mirror it. */
  onDirtyChange?: (dirty: boolean) => void
}

/**
 * Render the plugin's settings.
 *
 * @param props - the translator and the settings face.
 * @returns the editor, or the host's own message when no config is available.
 */
export function SettingsEditor({ t, face, showActions = true, actionsPortalTarget, onDirtyChange }: SettingsEditorProps): ReactNode {
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [draft, setDraft] = useState<ApprovalConfigView | null>(null)
  // The dropdown data: undefined while loading, null when the platform call
  // failed (the fields then fall back to free-text inputs).
  const [catalog, setCatalog] = useState<ModelCatalogLight | null | undefined>(undefined)

  const snapshot = face.snapshot

  useEffect(() => {
    if (face.fetchCatalog === undefined) {
      setCatalog(null)
      return
    }
    let alive = true
    face.fetchCatalog().then(
      value => { if (alive) setCatalog(value) },
      () => { if (alive) setCatalog(null) },
    )
    return () => { alive = false }
  }, [face.fetchCatalog])

  useEffect(() => {
    if (dirty) return
    if (snapshot?.status === 'ready') {
      const next = decodeConfig(snapshot.value)
      // Re-setting an equal draft would schedule a pointless render; the owner
      // re-dispatches with a fresh object on every Host view change.
      setDraft(prev => (prev !== null && sameView(prev, next) ? prev : next))
    } else {
      setDraft(prev => (prev === null ? prev : null))
    }
  }, [snapshot, dirty])

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  const update = useCallback((key: keyof ApprovalConfigView, value: unknown) => {
    setDraft(d => (d ? { ...d, [key]: value } : d))
    setDirty(true)
    setFailed(false)
  }, [])

  /** Write a UI-only draft field (the unit lens) without flagging stored edits. */
  const updateUi = useCallback((key: keyof ApprovalConfigView, value: unknown) => {
    setDraft(d => (d ? { ...d, [key]: value } : d))
  }, [])

  // Dropdown options: providers from the catalog; models from the selected
  // provider's group. The two fields inherit as a pair: with the provider
  // inherited the model offers only "inherit" (the inherited provider's model
  // list is unknowable here), and an explicitly chosen provider always pairs
  // with an explicit model — never a session model from another provider's
  // namespace. An unlisted stored model stays selectable so a value set
  // elsewhere never disappears from the UI. Without a catalog both fields
  // fall back to free-text inputs.
  const providerOptions = catalog?.groups.map(group => group.id) ?? []
  const providerGroup = catalog !== null && catalog !== undefined && draft !== null && draft.provider !== ''
    ? catalog.groups.find(group => group.id === draft.provider)
    : undefined
  const modelOptions = providerGroup !== undefined && draft !== null
    ? [...new Set([...providerGroup.models.map(model => model.id), ...(draft.model !== '' ? [draft.model] : [])])]
    : []

  /** Switch the provider and keep the model pair coherent (see the options above). */
  const changeProvider = useCallback((provider: string) => {
    update('provider', provider)
    if (provider === '') {
      update('model', '')
      return
    }
    const group = catalog?.groups.find(g => g.id === provider)
    const models = group?.models.map(model => model.id) ?? []
    if (!models.includes(draft?.model ?? '')) update('model', models[0] ?? '')
  }, [catalog, draft, update])

  const save = useCallback(async () => {
    if (!draft || !dirty) return
    setSaving(true)
    setFailed(false)
    try {
      const ok = await face.mutate(configToOps(draft))
      if (ok) {
        setDirty(false)
      } else {
        setFailed(true)
      }
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }, [face, draft, dirty])

  const discard = useCallback(() => {
    if (snapshot?.status === 'ready') setDraft(decodeConfig(snapshot.value))
    setDirty(false)
    setFailed(false)
  }, [snapshot])

  if (snapshot === undefined || snapshot.status !== 'ready' || draft === null) {
    return (
      <div className="dshst-card" style={{ padding: '12px 14px' }}>
        <p className={CSS.hint}>{snapshot?.status === 'unavailable' ? t('t4') : t('t5')}</p>
      </div>
    )
  }

  const c = draft
  const writable = snapshot.writable
  const sizeFactor = (SIZE_UNITS.find(u => u.id === c.reviewRecordMaxBytesUnit) ?? SIZE_UNITS[1]).factor

  return (
    <div className={CSS.groups}>
      {/* ── 总开关 ── */}
      <details className={CSS.group} open>
        <summary className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t62')}</span>
        </summary>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className={CSS.label}>{t('t18')}</label>
            <div>
              <button
                type="button"
                role="switch"
                aria-checked={c.enabled}
                className={`dshst-switch${c.enabled ? ' dshst-switchOn' : ''}`}
                disabled={!writable}
                onClick={() => update('enabled', !c.enabled)}
              ><span className="dshst-switchKnob" /></button>
              <span className="dshst-switchLabel">{c.enabled ? t('t6') : t('t7')}</span>
            </div>
            <p className={CSS.hint}>{t('t19')}</p>
          </div>

        </div>
      </details>

      {/* ── 审核记录 ── */}
      <details className={CSS.group}>
        <summary className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t96')}</span>
        </summary>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className={CSS.label}>{t('t20')}</label>
            <div>
              <button
                type="button"
                role="switch"
                aria-checked={c.deleteReviewRecords}
                className={`dshst-switch${c.deleteReviewRecords ? ' dshst-switchOn' : ''}`}
                disabled={!writable}
                onClick={() => update('deleteReviewRecords', !c.deleteReviewRecords)}
              ><span className="dshst-switchKnob" /></button>
              <span className="dshst-switchLabel">{c.deleteReviewRecords ? t('t8') : t('t9')}</span>
            </div>
            <p className={CSS.hint}>
              {c.deleteReviewRecords
                ? t('t10')
                : t('t11')}
            </p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t112')}</label>
            <div>
              <button
                type="button"
                role="switch"
                aria-checked={c.showReviewTrail}
                className={`dshst-switch${c.showReviewTrail ? ' dshst-switchOn' : ''}`}
                disabled={!writable}
                onClick={() => update('showReviewTrail', !c.showReviewTrail)}
              ><span className="dshst-switchKnob" /></button>
              <span className="dshst-switchLabel">{c.showReviewTrail ? t('t6') : t('t7')}</span>
            </div>
            <p className={CSS.hint}>{t('t113')}</p>
          </div>

          <div className={`${CSS.field} dshst-fieldSub`}>
            <label className={CSS.label}>{t('t114')}</label>
            <div>
              <button
                type="button"
                role="switch"
                aria-checked={c.reviewTrailOnlyWhenEnabled}
                className={`dshst-switch${c.reviewTrailOnlyWhenEnabled ? ' dshst-switchOn' : ''}`}
                disabled={!writable || !c.showReviewTrail}
                onClick={() => update('reviewTrailOnlyWhenEnabled', !c.reviewTrailOnlyWhenEnabled)}
              ><span className="dshst-switchKnob" /></button>
              <span className="dshst-switchLabel">{c.reviewTrailOnlyWhenEnabled ? t('t6') : t('t7')}</span>
            </div>
            <p className={CSS.hint}>{t('t115')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t98')}</label>
            <input
              type="number"
              className={CSS.input}
              value={c.reviewRecordLimit}
              disabled={!writable}
              onChange={(e) => update('reviewRecordLimit', Number(e.target.value))}
            />
            <p className={CSS.hint}>{t('t99')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t100')}</label>
            {/* The profile stores bytes (`reviewRecordMaxBytes`); the editor
                edits the number in a picked unit (1 MB = 1024 KB), the scale
                such a limit is chosen in. The stored scale keeps profiles
                carrying raw bytes working. The unit itself is a draft lens:
                picking one stores nothing, so it must not dirty the form. */}
            <div className="dshst-sizeRow">
              <input
                type="number"
                step="0.1"
                min="0"
                className={CSS.input}
                value={c.reviewRecordMaxBytes / sizeFactor}
                disabled={!writable}
                onChange={(e) => {
                  const size = Number(e.target.value)
                  if (Number.isFinite(size) && size >= 0) update('reviewRecordMaxBytes', Math.round(size * sizeFactor))
                }}
              />
              <select
                className={CSS.select}
                value={c.reviewRecordMaxBytesUnit}
                disabled={!writable}
                onChange={(e) => updateUi('reviewRecordMaxBytesUnit', e.target.value)}
              >
                {SIZE_UNITS.map(u => <option key={u.id} value={u.id}>{u.id}</option>)}
              </select>
            </div>
            <p className={CSS.hint}>{t('t101')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t102')}</label>
            <select
              className={CSS.select}
              value={c.reviewRecordRetention}
              disabled={!writable}
              onChange={(e) => update('reviewRecordRetention', e.target.value as 'keep' | 'on-runtime-release')}
            >
              <option value="on-session-delete">{t('t103')}</option>
              <option value="keep">{t('t104')}</option>
            </select>
            <p className={CSS.hint}>{t('t105')}</p>
          </div>
        </div>
      </details>

      {/* ── 拦截设置 ── */}
      <details className={CSS.group}>
        <summary className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t63')}</span>
        </summary>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className={CSS.label}>{t('t32')}</label>
            <select
              className={CSS.select}
              value={c.filterMode}
              disabled={!writable}
              onChange={(e) => update('filterMode', e.target.value as 'deny-list' | 'allow-list')}
            >
              <option value="deny-list">{t('t33')}</option>
              <option value="allow-list">{t('t34')}</option>
            </select>
            <p className={CSS.hint}>
              {c.filterMode === 'deny-list'
                ? t('t14')
                : t('t15')}
            </p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t35')}</label>
            <input
              type="text"
              className={CSS.input}
              value={c.tools}
              disabled={!writable}
              onChange={(e) => update('tools', e.target.value)}
            />
            <p className={CSS.hint}>{t('t36')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t37')}</label>
            <textarea
              className={CSS.input}
              rows={3}
              value={c.autoAllowPatterns}
              disabled={!writable}
              onChange={(e) => update('autoAllowPatterns', e.target.value)}
            />
            <p className={CSS.hint}>{t('t38')}</p>
          </div>
        </div>
      </details>

      {/* ── 模型设置 ── */}
      <details className={CSS.group}>
        <summary className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t64')}</span>
        </summary>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className={CSS.label}>{t('t23')}</label>
            {providerOptions.length > 0 ? (
              <select
                className={CSS.select}
                value={c.provider}
                disabled={!writable}
                onChange={(e) => changeProvider(e.target.value)}
              >
                <option value="">{t('t136')}</option>
                {providerOptions.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            ) : (
              <input
                type="text"
                className={CSS.input}
                placeholder={t('t12')}
                value={c.provider}
                disabled={!writable}
                onChange={(e) => update('provider', e.target.value)}
              />
            )}
            <p className={CSS.hint}>{t('t24')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t25')}</label>
            {providerOptions.length > 0 && c.provider === '' ? (
              /* The provider is inherited, so the model inherits with it and
                 is not editable — only picking a provider enables the choice.
                 A legacy stored model stays visible, still uneditable. */
              <select
                className={CSS.select}
                value={c.model}
                disabled
                onChange={() => {}}
              >
                <option value="">{t('t136')}</option>
                {c.model !== '' ? <option value={c.model}>{c.model}</option> : null}
              </select>
            ) : modelOptions.length > 0 ? (
              <select
                className={CSS.select}
                value={c.model}
                disabled={!writable}
                onChange={(e) => update('model', e.target.value)}
              >
                {modelOptions.map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            ) : (
              <input
                type="text"
                className={CSS.input}
                placeholder={t('t13')}
                value={c.model}
                disabled={!writable || c.provider === ''}
                onChange={(e) => update('model', e.target.value)}
              />
            )}
            <p className={CSS.hint}>{t('t26')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t27')}</label>
            <input
              type="number"
              className={CSS.input}
              value={c.maxTokens}
              disabled={!writable}
              onChange={(e) => update('maxTokens', Number(e.target.value))}
            />
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t28')}</label>
            {/* The profile stores milliseconds (`timeoutMs`); the editor edits
                seconds, because that is the scale a review timeout is chosen
                in. The stored value stays ms, so existing profiles keep working. */}
            <input
              type="number"
              step="0.1"
              min="0"
              className={CSS.input}
              value={c.timeoutMs / 1000}
              disabled={!writable}
              onChange={(e) => {
                const seconds = Number(e.target.value)
                if (Number.isFinite(seconds) && seconds >= 0) update('timeoutMs', Math.round(seconds * 1000))
              }}
            />
            <p className={CSS.hint}>{t('t29')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t30')}</label>
            <input
              type="number"
              step="0.1"
              min="0"
              className={CSS.input}
              value={c.humanTimeoutMs / 1000}
              disabled={!writable}
              onChange={(e) => {
                const seconds = Number(e.target.value)
                if (Number.isFinite(seconds) && seconds >= 0) update('humanTimeoutMs', Math.round(seconds * 1000))
              }}
            />
            <p className={CSS.hint}>{t('t31')}</p>
          </div>
        </div>
      </details>

      {/* ── 审核上下文 ── */}
      <details className={CSS.group}>
        <summary className={CSS.groupHeader}>
          <span className={CSS.groupTitle}>{t('t87')}</span>
        </summary>
        <div className={CSS.body}>
          <div className={CSS.field}>
            <label className={CSS.label}>{t('t56')}</label>
            <input
              type="number"
              className={CSS.input}
              value={c.contextTurns}
              disabled={!writable}
              onChange={(e) => update('contextTurns', Number(e.target.value))}
            />
            <p className={CSS.hint}>{t('t57')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t58')}</label>
            <select
              className={CSS.select}
              value={c.includeModelOutput ? 'yes' : 'no'}
              disabled={!writable}
              onChange={(e) => update('includeModelOutput', e.target.value === 'yes')}
            >
              <option value="no">{t('t60')}</option>
              <option value="yes">{t('t61')}</option>
            </select>
            <p className={CSS.hint}>{t('t59')}</p>
          </div>

          <div className={CSS.field}>
            <label className={CSS.label}>{t('t66')}</label>
            <select
              className={CSS.select}
              value={c.includeSystemContext ? 'yes' : 'no'}
              disabled={!writable}
              onChange={(e) => update('includeSystemContext', e.target.value === 'yes')}
            >
              <option value="no">{t('t68')}</option>
              <option value="yes">{t('t69')}</option>
            </select>
            <p className={CSS.hint}>{t('t67')}</p>
          </div>
        </div>
      </details>

      {showActions ? (
        actionsPortalTarget === undefined ? (
          <div className="dshst-card">
            <div className={CSS.body}>
              <div className={CSS.footer}>
                {failed ? <span className={CSS.failed}>{t('t45')}</span> : null}
                <div className={CSS.footerRight}>
                  <button
                    type="button"
                    className={CSS.discard}
                    disabled={!dirty || saving || !writable}
                    onClick={discard}
                  >{t('t46')}</button>
                  <button
                    type="button"
                    className={CSS.save}
                    disabled={!dirty || saving || !writable}
                    onClick={() => void save()}
                  >
                    {saving ? t('t16') : t('t17')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : actionsPortalTarget === null ? null : createPortal(
          <div className={CSS.footer}>
            {failed ? <span className={CSS.failed}>{t('t45')}</span> : null}
            <div className={CSS.footerRight}>
              <button
                type="button"
                className={CSS.discard}
                disabled={!dirty || saving || !writable}
                onClick={discard}
              >{t('t46')}</button>
              <button
                type="button"
                className={CSS.save}
                disabled={!dirty || saving || !writable}
                onClick={() => void save()}
              >
                {saving ? t('t16') : t('t17')}
              </button>
            </div>
          </div>,
          actionsPortalTarget,
        )
      ) : null}
    </div>
  )
}
