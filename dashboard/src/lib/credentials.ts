/**
 * Client-side shape check for a credential reference.
 *
 * This is NOT a security boundary: the server refuses a literal on its own and is
 * the only thing that decides what gets stored. This exists so the operator gets an
 * instant, plain answer instead of a round trip, and so the two rules cannot drift
 * apart without a test noticing.
 *
 * Allowed: env:NAME, file:/abs/path[#dotted.path], vault:item#field, kms:key-id.
 * Anything else is a literal, and a literal is refused.
 */
export const REF_HELP = 'env:NAME, file:/abs/path[#dotted.path], vault:item#field, kms:key-id'

export function isCredentialRef(v: string): boolean {
  const s = v.trim()
  if (!/^(env|file|vault|kms):/.test(s)) return false
  if (s.startsWith('env:')) return /^[A-Z][A-Z0-9_]*$/.test(s.slice(4).trim())
  if (s.startsWith('file:')) {
    const p = s.slice(5).split('#')[0].trim()
    return p.startsWith('/') && !p.includes('..')
  }
  if (s.startsWith('vault:')) return /^.+#.+$/.test(s.slice(6).trim())
  return s.slice(4).trim().length > 0
}
