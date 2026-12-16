import { useState } from 'react'

/**
 * A model chooser that behaves like a dropdown should.
 *
 * Why not a plain <select>: provider catalogues change faster than this build,
 * so a menu of only the baked-in names becomes a dead end the day a model is
 * renamed. Why not a free-text box with a <datalist>: browsers render that
 * inconsistently, it looks like an empty text field, and on a phone it is a
 * typing exercise. So: known models as real options, plus one explicit
 * "Custom model id…" entry that reveals a text field only when chosen.
 */
export function ModelPicker({
  value,
  options,
  onChange,
  placeholder,
  inheritLabel,
  fontSize = '.85rem',
  padding = '.5rem .7rem',
}: {
  value: string
  options: string[]
  onChange: (v: string) => void
  placeholder?: string
  /** When set, an empty value means "inherit" and this label is the empty option. */
  inheritLabel?: string
  fontSize?: string
  padding?: string
}) {
  const [custom, setCustom] = useState(false)
  const known = options.includes(value)
  const forceCustom = custom || (value !== '' && !known)

  const box: React.CSSProperties = {
    background: 'rgba(0,0,0,.28)',
    border: '1px solid var(--line-2)',
    borderRadius: 10,
    color: 'var(--fg)',
    padding,
    fontSize,
    width: '100%',
    outline: 'none',
    cursor: 'pointer',
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <select
        style={box}
        value={forceCustom ? '__custom__' : value}
        onChange={(e) => {
          const v = e.target.value
          if (v === '__custom__') {
            setCustom(true)
            return
          }
          setCustom(false)
          onChange(v)
        }}
      >
        {inheritLabel !== undefined && <option value="">{inheritLabel}</option>}
        {options.length > 0 && (
          <optgroup label="Available models">
            {options.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </optgroup>
        )}
        <option value="__custom__">Custom model id…</option>
      </select>
      {forceCustom && (
        <input
          autoFocus
          style={{ ...box, cursor: 'text' }}
          value={value}
          placeholder={placeholder ?? 'model id'}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
    </div>
  )
}
