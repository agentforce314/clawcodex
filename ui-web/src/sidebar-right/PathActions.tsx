import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ComposerContext, fileMention } from '../conversation/composer-target.ts'
import { $drawer } from '../state/layout.ts'
import { $notice, $sessionId, $storedSessionId } from '../state/store.ts'
import { CopyButton } from '../ui/primitives/CopyButton.tsx'
import { basename, openFile } from './store.ts'
import css from './PathActions.module.css'

/** The row, its keyboard/touch action button and its native context-menu gesture share one target. */
export function PathActions({ path, directory = false, children }: { path: string; directory?: boolean; children?: ReactNode }) {
  const editor = useContext(ComposerContext)
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null)
  const [position, setPosition] = useState({ left: 0, top: 0 })
  const button = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const scope = $storedSessionId.get() ?? $sessionId.get()
  const reference = directory && !path.endsWith('/') ? path + '/' : path
  const name = basename(path)
  const canAdd = !!editor?.current && editor.current.scope === scope && fileMention(reference) !== null
  useLayoutEffect(() => {
    const menu = popup.current
    if (!point || !menu) return
    setPosition({ left: Math.max(8, Math.min(point.x, window.innerWidth - menu.offsetWidth - 8)),
      top: Math.max(8, Math.min(point.y, window.innerHeight - menu.offsetHeight - 8)) })
    menu.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
  }, [point])
  useEffect(() => {
    if (!point) return
    const close = () => setPoint(null)
    const outside = (event: PointerEvent) => {
      if (!popup.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) close()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); button.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [point])
  return <div className={css.row} onContextMenu={event => {
    event.preventDefault()
    setPoint({ x: event.clientX, y: event.clientY })
  }}>
    {children}
    <button ref={button} type="button" aria-label={`Actions for ${name}`} title={`Actions for ${name}`}
      className={css.more} aria-haspopup="dialog" aria-expanded={!!point} onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect()
        setPoint(point ? null : { x: rect.left, y: rect.bottom + 4 })
      }}>⋯</button>
    {point && createPortal(<div className={css.menu} ref={popup} style={position} role="dialog" aria-label={`Actions for ${name}`}>
      {!directory && <button type="button" onClick={() => { setPoint(null); openFile(path) }}>Open file</button>}
      <button type="button" disabled={!canAdd} onClick={() => {
        setPoint(null)
        const target = editor?.current
        if (!target || target.scope !== scope) {
          $notice.set({ text: 'The composer is unavailable.', tone: 'error' })
          return
        }
        if ($drawer.get() === 'details') $drawer.set(null)
        target.insert('file', reference)
      }}>Add to chat</button>
      <CopyButton text={path} label="Copy path" />
    </div>, document.body)}
  </div>
}
