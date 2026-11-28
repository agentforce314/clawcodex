import { useContext, useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ComposerContext } from './composer-target.ts'
import css from './ChatView.module.css'

export function QuoteSelection({ root }: { root: RefObject<HTMLDivElement | null> }) {
  const editor = useContext(ComposerContext)
  const [selection, setSelection] = useState<{ text: string; left: number; top: number } | null>(null)
  useEffect(() => {
    function measure() {
      const selected = window.getSelection()
      if (!editor?.current || !selected?.rangeCount || selected.isCollapsed) return setSelection(null)
      const range = selected.getRangeAt(0)
      const node = range.commonAncestorContainer
      const message = (node instanceof Element ? node : node.parentElement)?.closest('[data-quotable]')
      if (!message || !root.current?.contains(message)) return setSelection(null)
      const text = selected.toString().trim()
      const rect = range.getBoundingClientRect()
      if (!text || rect.bottom < 0 || rect.top > window.innerHeight) return setSelection(null)
      setSelection({ text, left: Math.max(8, Math.min(rect.left, window.innerWidth - 96)), top: Math.max(8, rect.top - 36) })
    }
    const dismiss = () => setSelection(null)
    document.addEventListener('selectionchange', measure)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('selectionchange', measure)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [editor, root])
  if (!selection) return null
  return createPortal(<button type="button" className={css.quoteSelection} style={{ left: selection.left, top: selection.top }}
    onMouseDown={event => event.preventDefault()} onClick={() => {
      editor?.current?.insert('quote', selection.text)
      window.getSelection()?.removeAllRanges()
      setSelection(null)
    }}>Quote selection</button>, document.body)
}
