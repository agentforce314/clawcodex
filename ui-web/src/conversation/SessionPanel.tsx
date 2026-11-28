import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { SessionTab } from '../sidebar-right/SessionTab.tsx'
import { ListIcon } from '../ui/icons.tsx'
import css from './ConversationRoot.module.css'

const KEY = 'clawcodex.web.session-panel.docked'

/** Reserve a gutter at the end of wide conversations. Smaller frames use a dismissible overlay. */
export function useSessionPanel(root: RefObject<HTMLDivElement | null>, session: string) {
  const [wide, setWide] = useState(false)
  const [preferred, setPreferred] = useState(() => {
    try { return localStorage.getItem(KEY) !== 'false' } catch { return true }
  })
  const [overlay, setOverlay] = useState(false)
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    const measure = () => setWide(element.clientWidth >= 1100)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [root])
  useEffect(() => setOverlay(false), [session, wide])
  function toggle() {
    if (!wide) { setOverlay(value => !value); return }
    setPreferred(!preferred)
    try { localStorage.setItem(KEY, String(!preferred)) } catch { /* Applies for this page. */ }
  }
  const dismiss = useCallback(() => setOverlay(false), [])
  return { docked: wide && preferred, overlay: !wide && overlay, toggle, dismiss }
}

export function SessionPanel({ panel, running }: { panel: ReturnType<typeof useSessionPanel>; running: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const body = useRef<HTMLElement>(null)
  const { docked, overlay, dismiss } = panel
  useEffect(() => {
    if (!overlay) return
    function outside(event: PointerEvent) {
      const target = event.target
      if (!(target instanceof Element) || target.closest('[role="menu"], [role="dialog"]')) return
      if (!body.current?.contains(target) && !trigger.current?.contains(target)) dismiss()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          document.querySelector('[role="menu"], [role="dialog"]')) return
      if (body.current?.contains(document.activeElement)) trigger.current?.focus()
      dismiss()
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape)
    }
  }, [overlay, dismiss])
  return <>
    <button ref={trigger} type="button" className={css.iconButton} title="Session panel"
      aria-label={running && !docked && !overlay ? 'Session panel, subagent running' : 'Session panel'}
      aria-expanded={docked || overlay} onClick={panel.toggle}>
      <ListIcon size={16} />
      {running && !docked && !overlay && <span className={css.runningDot} />}
    </button>
    {(overlay || docked) && <aside ref={body} aria-label="Session panel" className={css.sessionPanel}
      data-overlay={overlay || undefined}>
      <SessionTab onNavigate={dismiss} />
    </aside>}
  </>
}
