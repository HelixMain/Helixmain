/**
 * The visible half of a failed save.
 *
 * Written with `createElement` rather than JSX on purpose: it has no hooks and no
 * state, which makes it renderable in a plain Node test (`react-dom/server`) without
 * a browser harness. A notice the tests can actually render is a notice that cannot
 * silently stop being shown.
 */
import { createElement, type ReactElement } from 'react'

export interface SaveErrorNoticeProps {
  /** One line: what did not happen. */
  message: string
  /** Optional second line: what to do about it. */
  hint?: string
  /** Called by the dismiss button; omit for a notice that must stay. */
  onDismiss?: () => void
}

export function SaveErrorNotice({ message, hint, onDismiss }: SaveErrorNoticeProps): ReactElement {
  return createElement(
    'div',
    {
      role: 'alert',
      'data-testid': 'save-error',
      style: {
        background: 'rgba(248,113,113,.10)',
        border: '1px solid rgba(248,113,113,.35)',
        borderRadius: 10,
        padding: '.55rem .75rem',
        marginTop: '.35rem',
        display: 'flex',
        alignItems: 'flex-start',
        gap: '.6rem',
        fontSize: '.78rem',
        lineHeight: 1.5,
        color: 'var(--fg-2)',
      },
    },
    createElement('div', { style: { flex: 1 } },
      createElement('div', { style: { fontWeight: 600, color: 'var(--bad)' } }, message),
      hint ? createElement('div', { className: 'sub', style: { marginTop: 2 } }, hint) : null,
    ),
    onDismiss
      ? createElement(
          'button',
          {
            type: 'button',
            onClick: onDismiss,
            'aria-label': 'Dismiss',
            style: {
              background: 'none', border: 0, color: 'var(--fg-3)', cursor: 'pointer',
              fontSize: '.9rem', lineHeight: 1,
            },
          },
          '×',
        )
      : null,
  )
}
