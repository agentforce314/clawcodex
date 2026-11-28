import { useStore } from '@nanostores/react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'

import {
  $columnDrag,
  $detailsWidth,
  $drawer,
  $narrowExpanded,
  $sidebarWidth,
  setDetailsWidth,
  setDrawerMode,
  setNarrow,
  setSidebarWidth,
} from '../state/layout.ts'
import { computeColumns, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_DEFAULT } from './columns.ts'
import { $projects } from '../state/store.ts'
import { closeSidebar, openConversation, SESSION_DRAG_TYPE } from '../sidebar-right/store.ts'
import css from './AppFrame.module.css'

interface DragHandleProps {
  left: number
  onDrag: (dx: number) => void
  onEnd: () => void
  onStart: () => void
  side: 'details' | 'sidebar'
}

/**
 * One drag handle: pointer capture plus rAF-throttled deltas measured against
 * the gesture's own origin, so a fast drag reports at most one width per frame
 * and never compounds.
 */
function DragHandle({ left, onDrag, onEnd, onStart, side }: DragHandleProps) {
  const [dragging, setDragging] = useState(false)
  // The gesture's own flag, beside the rendered one: the release and the lost
  // capture it triggers both try to end the drag, and only the first may.
  const active = useRef(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const callbacks = useRef({ onDrag, onEnd, onStart })
  callbacks.current = { onDrag, onEnd, onStart }

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    origin.current = event.clientX
    latest.current = event.clientX
    active.current = true
    callbacks.current.onStart()
    setDragging(true)
  }, [])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return

    latest.current = event.clientX
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      callbacks.current.onDrag(latest.current - origin.current)
    })
  }, [])

  // The gesture ends on the release, and equally on anything that takes the
  // capture away first — the browser cancelling the pointer, the window losing
  // focus, a release swallowed elsewhere — so a drag can never outlive the
  // press that started it.
  const end = useCallback(() => {
    if (!active.current) return

    active.current = false

    if (frame.current !== null) {
      cancelAnimationFrame(frame.current)
      frame.current = null
    }

    callbacks.current.onDrag(latest.current - origin.current)
    setDragging(false)
    callbacks.current.onEnd()
  }, [])

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return

      event.currentTarget.releasePointerCapture(event.pointerId)
      end()
    },
    [end],
  )

  useEffect(() => {
    if (!dragging) return

    window.addEventListener('blur', end)

    return () => {
      window.removeEventListener('blur', end)
    }
  }, [dragging, end])

  return (
    <div
      className={css.handle}
      data-dragging={dragging ? '' : undefined}
      data-side={side}
      onLostPointerCapture={end}
      onPointerCancel={onPointerUp}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      style={{ left }}
    />
  )
}

export interface AppFrameProps {
  conversation: ReactNode
  details: ReactNode
  /** Rendered with the resolved rail state, decided here by the solver. */
  sidebar: (state: { collapsed: boolean; width: number }) => ReactNode
}

/**
 * The three-column shell.
 *
 * It owns the grid tracks, the drag handles, and the concession solve. The
 * sidebar's collapsed state is decided *here* — from the viewport against the
 * breakpoint — so the solver in `columns.ts` stays breakpoint-free and the
 * stored preference is never rewritten by an automatic collapse.
 */
export function AppFrame({ conversation, details, sidebar }: AppFrameProps) {
  const sidebarPreference = useStore($sidebarWidth)
  const detailsPreference = useStore($detailsWidth)
  const narrowExpanded = useStore($narrowExpanded)
  const drawer = useStore($drawer)
  const [dragSession, setDragSession] = useState(false)
  const drawerPanel = useRef<HTMLDivElement>(null)
  const detailsPanel = useRef<HTMLDivElement>(null)

  const frameRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState(() =>
    typeof window === 'undefined' ? 1280 : window.innerWidth,
  )

  // Track the frame's own box rather than the window: an embedded shell can be
  // narrower than the window, and the breakpoint has to follow the box the
  // columns actually live in.
  useEffect(() => {
    const element = frameRef.current

    if (element === null) return

    let raf: number | null = null
    const observer = new ResizeObserver(() => {
      raf ??= requestAnimationFrame(() => {
        raf = null

        const width = element.getBoundingClientRect().width

        if (width > 0) setViewport(width)
      })
    })

    observer.observe(element)

    return () => {
      observer.disconnect()

      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [])

  const isNarrow = viewport < SIDEBAR_AUTO_COLLAPSE
  const mobile = viewport < 768

  useEffect(() => {
    setNarrow(isNarrow)
    setDrawerMode(mobile)
  }, [isNarrow, mobile])

  useEffect(() => {
    if (!mobile || drawer === null) return
    const panel = drawer === 'navigation' ? drawerPanel.current : detailsPanel.current
    const opener = document.activeElement
    panel?.querySelector<HTMLElement>('button')?.focus()
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const overlays = document.querySelectorAll('[role="menu"], [role="dialog"]:not([data-drawer-panel]), dialog[open]')
      if ([...overlays].some(element => !element.closest('[inert]'))) return
      if (drawer === 'details') closeSidebar()
      else $drawer.set(null)
    }
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', escape)
      if (opener instanceof HTMLElement && !opener.closest('[inert]')) opener.focus()
    }
  }, [drawer, mobile])

  const sidebarCollapsed = isNarrow ? !narrowExpanded : sidebarPreference === 0
  const effectiveSidebar = sidebarCollapsed
    ? 0
    : sidebarPreference === 0
      ? SIDEBAR_DEFAULT
      : sidebarPreference

  const cols = computeColumns(viewport, effectiveSidebar, detailsPreference)
  const colsRef = useRef(cols)
  colsRef.current = cols

  // The drag base is the RENDERED width captured at gesture start: grabbing a
  // concession-clamped panel must not jump back to the stored preference, and
  // freezing it for the whole gesture keeps deltas from compounding.
  const sidebarBase = useRef(0)
  const detailsBase = useRef(0)
  const [dragging, setDragging] = useState(false)

  // The drag state is published for the rest of the app: an embedded
  // document freezes its width for the gesture rather than re-laying itself
  // out at every pixel.
  const onDragEnd = useCallback(() => {
    setDragging(false)
    $columnDrag.set(false)
  }, [])

  const onSidebarStart = useCallback(() => {
    sidebarBase.current = colsRef.current.sidebar
    setDragging(true)
    $columnDrag.set(true)
  }, [])

  const onDetailsStart = useCallback(() => {
    detailsBase.current = colsRef.current.details
    setDragging(true)
    $columnDrag.set(true)
  }, [])

  const onSidebarDrag = useCallback((dx: number) => {
    setSidebarWidth(sidebarBase.current + dx)
  }, [])

  // The frame's own width goes along: the right column's ceiling is a share
  // of it, and the window can be wider than this box.
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport

  const onDetailsDrag = useCallback((dx: number) => {
    setDetailsWidth(detailsBase.current - dx, viewportRef.current)
  }, [])

  return (
    <div
      className={css.frame}
      onDragEnter={event => {
        if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) setDragSession(true)
      }}
      onDragEnd={() => setDragSession(false)}
      onDrop={() => setDragSession(false)}
      data-mobile={mobile ? '' : undefined}
      data-drawer={mobile ? drawer : undefined}
      data-details-collapsed={cols.details === 0 ? '' : undefined}
      data-dragging={dragging ? '' : undefined}
      data-sidebar-collapsed={sidebarCollapsed ? '' : undefined}
      ref={frameRef}
      style={{ gridTemplateColumns: mobile ? '0 minmax(0, 1fr) 0' : `${cols.sidebar}px minmax(0, 1fr) ${cols.details}px` }}
    >
      {dragSession && <div className={css.dropSession}
        onDragOver={event => { if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) event.preventDefault() }}
        onDrop={event => {
          event.preventDefault()
          const id = event.dataTransfer.getData(SESSION_DRAG_TYPE)
          const row = $projects.get().flatMap(project => project.repos.flatMap(repo =>
            repo.groups.flatMap(group => group.sessions))).find(session => session.id === id)
          if (row) openConversation(id, row.title || row.preview || 'New session')
        }}>Open session in sidebar</div>}
      {mobile && drawer !== null && <div aria-hidden="true" className={css.mask}
        onClick={() => drawer === 'details' ? closeSidebar() : $drawer.set(null)} />}
      <div className={css.sidebarCol} ref={drawerPanel} data-drawer-panel=""
        role={mobile && drawer === 'navigation' ? 'dialog' : undefined}
        aria-label={mobile ? 'Session navigation' : undefined}
        aria-modal={mobile && drawer === 'navigation' || undefined} inert={mobile && drawer !== 'navigation'}>
        {sidebar({ collapsed: !mobile && sidebarCollapsed, width: cols.sidebar })}
      </div>
      <div className={css.centerCol} inert={mobile && drawer !== null}>{conversation}</div>
      <div className={css.detailsCol} ref={detailsPanel} data-drawer-panel=""
        role={mobile && drawer === 'details' ? 'dialog' : undefined}
        aria-label={mobile ? 'Workspace sidebar' : undefined}
        aria-modal={mobile && drawer === 'details' || undefined} inert={mobile && drawer !== 'details'}>{details}</div>
      {/* The collapsed rail is fixed-width: no resize handle while closed. */}
      {!mobile && !sidebarCollapsed && (
        <DragHandle
          left={cols.sidebar}
          onDrag={onSidebarDrag}
          onEnd={onDragEnd}
          onStart={onSidebarStart}
          side="sidebar"
        />
      )}
      {!mobile && cols.details > 0 && (
        <DragHandle
          left={viewport - cols.details}
          onDrag={onDetailsDrag}
          onEnd={onDragEnd}
          onStart={onDetailsStart}
          side="details"
        />
      )}
    </div>
  )
}
