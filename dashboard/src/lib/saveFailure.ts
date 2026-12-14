/**
 * What to tell the owner when a save does not happen.
 *
 * The Cards tab used to `console.warn` a failed save: the row fell out of edit mode
 * as if it had worked, and the only person who could have fixed it was looking at a
 * screen that said nothing. A save failure is a FACT the owner must see, with the
 * server's own reason when there is one.
 *
 * Rules:
 *   - a failure is never described as anything but a failure;
 *   - the message says whether anything was written, because "save failed" and
 *     "saved, but the card could not be reloaded" are different sentences;
 *   - a 4xx body usually carries `{ error }`, which is the most useful sentence
 *     available, so it is used verbatim;
 *   - no status is invented when the request never reached the server.
 */
export interface SaveFailure {
  /** One line, suitable for a banner. */
  message: string;
  /** What the owner can do, when there is something. */
  hint?: string;
  /** False when we cannot know whether the server wrote anything. */
  nothingWritten: boolean;
}

interface ErrorLike {
  message?: unknown;
  status?: unknown;
  body?: unknown;
}

function bodyError(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const rec = body as Record<string, unknown>
  for (const key of ['error', 'message', 'detail']) {
    const v = rec[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

export function describeSaveFailure(err: unknown, what = 'This change'): SaveFailure {
  const e = (err ?? {}) as ErrorLike
  const status = typeof e.status === 'number' ? e.status : null
  const server = bodyError(e.body)

  if (status === null) {
    return {
      // No response at all: the request may or may not have arrived. Saying "not
      // saved" would be a guess, and guessing in the reassuring direction is the bug.
      message: `${what} could not be sent to the server.`,
      hint: 'Check the connection, then reload to see whether it was applied.',
      nothingWritten: false,
    }
  }
  if (status === 401 || status === 403) {
    return {
      message: `${what} was not saved: this session may not edit the card.`,
      hint: 'Sign in again as the owner. Nothing was changed.',
      nothingWritten: true,
    }
  }
  if (status === 409) {
    return {
      message: `${what} was not saved: the card changed underneath this edit.`,
      hint: `Reload the card, then apply the edit again.${server ? ` (${server})` : ''}`,
      nothingWritten: true,
    }
  }
  if (status === 404) {
    return {
      message: `${what} was not saved: the card or proposal was not found.`,
      hint: server ?? 'Reload the page.',
      nothingWritten: true,
    }
  }
  if (status === 422 || status === 400) {
    return {
      message: `${what} was refused: ${server ?? 'the server rejected the change'}`,
      hint: 'Nothing was changed. Fix the value and save again.',
      nothingWritten: true,
    }
  }
  return {
    message: `${what} failed (HTTP ${status})${server ? `: ${server}` : '.'}`,
    hint: 'Nothing was changed as far as this page knows; reload to check.',
    nothingWritten: true,
  }
}

/** True only for a response the caller can trust as "applied". */
export function isSavedStatus(status: number): boolean {
  return status >= 200 && status < 300
}
