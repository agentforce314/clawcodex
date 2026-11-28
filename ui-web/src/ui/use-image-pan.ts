import { useRef, type PointerEvent } from 'react'

/** Drag the overflowing image in the same scrollport the wheel and keyboard use. */
export function useImagePan() {
  const origin = useRef<{ x: number; y: number; left: number; top: number; id: number } | null>(null)
  return {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      const el = event.currentTarget
      if (!(event.target instanceof HTMLImageElement) || !event.isPrimary || event.button !== 0 ||
          (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return
      origin.current = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop, id: event.pointerId }
      el.setPointerCapture(event.pointerId)
      el.dataset.panning = ''
      event.preventDefault()
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const start = origin.current
      if (!start || start.id !== event.pointerId) return
      event.currentTarget.scrollLeft = start.left + start.x - event.clientX
      event.currentTarget.scrollTop = start.top + start.y - event.clientY
    },
    onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
      origin.current = null
      delete event.currentTarget.dataset.panning
    },
  }
}
