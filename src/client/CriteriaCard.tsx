/**
 * The approval-criteria card ("审核标准"): shows and edits the criteria file
 * that every review prompt carries.
 *
 * Shared by the Plugins page's card and the in-session review view's settings
 * tab — both edit the same file, and the Host re-reads it on every review, so
 * a save takes effect immediately in either place. Collapsed by default; the
 * content loads on first open so a closed card costs no bridge traffic.
 *
 * @module dsh-safe-tool/client/CriteriaCard
 */

import { useCallback, useState, type ReactNode } from 'react'

const BRIDGE = '/api/dsh-safe-tool-settings'

const CSS = {
  group: 'dshst-group',
  groupHeader: 'dshst-groupHeader',
  groupTitle: 'dshst-groupTitle',
  body: 'dshst-body',
  field: 'dshst-field',
  label: 'dshst-label',
  hint: 'dshst-hint',
  discard: 'dshst-discard',
  save: 'dshst-save',
  input: 'dshst-input',
  footerRight: 'dshst-footerRight',
}

/**
 * Render the collapsible criteria editor.
 *
 * @param props - the translator.
 * @returns the criteria card.
 */
export function CriteriaCard({ t }: { t: (key: string) => string }): ReactNode {
  const [state, setState] = useState<{
    loaded: boolean
    loading: boolean
    content: string
    savedContent: string
    defaultValue: string
    customized: boolean
    saving: boolean
    failed: boolean
  }>({ loaded: false, loading: false, content: '', savedContent: '', defaultValue: '', customized: false, saving: false, failed: false })

  const load = useCallback(async (): Promise<void> => {
    setState(s => ({ ...s, loading: true, failed: false }))
    try {
      const response = await fetch(`${BRIDGE}/criteria-read`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const data = await response.json() as { ok?: boolean; content?: unknown; default?: unknown; customized?: unknown }
      if (!data.ok || typeof data.content !== 'string' || typeof data.default !== 'string') throw new Error('bad criteria payload')
      setState(s => ({
        ...s,
        loaded: true,
        loading: false,
        content: data.content as string,
        savedContent: data.content as string,
        defaultValue: data.default as string,
        customized: data.customized === true,
      }))
    } catch {
      setState(s => ({ ...s, loading: false, failed: true }))
    }
  }, [])

  const save = useCallback(async (): Promise<void> => {
    setState(s => ({ ...s, saving: true, failed: false }))
    try {
      const response = await fetch(`${BRIDGE}/criteria-write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: state.content }),
      })
      const data = await response.json() as { ok?: boolean }
      if (!data.ok) throw new Error('save rejected')
      // Re-read: the file content is authoritative (and the customized flag
      // may have flipped back when the text matches the built-in default).
      // load() manages only its own loading flag — the saving flag ends here.
      await load()
      setState(s => ({ ...s, saving: false }))
    } catch {
      setState(s => ({ ...s, saving: false, failed: true }))
    }
  }, [load, state.content])

  // Restoring only FILLS the editor with the built-in default: nothing is
  // written until the user saves, so a stray click can never lose a
  // customized file. Undo reverts the unsaved edits to the stored content.
  const fillDefault = useCallback((): void => {
    setState(s => ({ ...s, content: s.defaultValue }))
  }, [])

  const undoEdits = useCallback((): void => {
    setState(s => ({ ...s, content: s.savedContent }))
  }, [])

  const onToggle = useCallback((event: React.SyntheticEvent<HTMLDetailsElement>): void => {
    if (event.currentTarget.open && !state.loaded && !state.loading) void load()
  }, [load, state.loaded, state.loading])

  const edited = state.content !== state.savedContent
  const note = state.loaded
    ? edited
      ? t('t123')
      : state.customized ? t('t122') : t('t121')
    : ''

  return (
    <details className={CSS.group} onToggle={onToggle}>
      <summary className={CSS.groupHeader}>
        <span className={CSS.groupTitle}>{t('t116')}</span>
      </summary>
      <div className={CSS.body}>
        <div className={CSS.field}>
          <textarea
            className={`${CSS.input} dshst-criteriaText`}
            rows={12}
            spellCheck={false}
            value={state.content}
            disabled={state.loading || state.saving || !state.loaded}
            onChange={(e) => setState(s => ({ ...s, content: e.target.value }))}
          />
          <div className={CSS.footerRight} style={{ marginTop: '6px' }}>
            <span className={`dshst-note${edited ? ' dshst-noteDirty' : ''}`}>{note}</span>
            <button
              type="button"
              className={CSS.discard}
              disabled={!edited}
              title={t('t125')}
              onClick={undoEdits}
            >{t('t124')}</button>
            <button
              type="button"
              className={CSS.discard}
              disabled={state.saving || state.loading || !state.loaded || state.content === state.defaultValue}
              title={t('t126')}
              onClick={fillDefault}
            >{t('t119')}</button>
            <button
              type="button"
              className={CSS.save}
              disabled={state.saving || state.loading || !state.loaded || state.content === state.savedContent || state.content.trim().length === 0}
              title={t('t117')}
              onClick={() => void save()}
            >{state.saving ? t('t16') : t('t17')}</button>
          </div>
          {state.failed ? <p className={CSS.hint}>{t('t120')}</p> : null}
          <p className={CSS.hint}>{t('t117')}</p>
        </div>
      </div>
    </details>
  )
}
