import { useEffect, useRef, useState } from 'react'

export interface CopyButtonProps {
  className?: string
  label?: string
  text: string | (() => string | Promise<string>)
}

/** Also works on HTTP deployments and browsers that require a clipboard write during the click. */
async function copyText(source: CopyButtonProps['text']): Promise<void> {
  const value = Promise.resolve(typeof source === 'function' ? source() : source)
  try {
    if (typeof source === 'function' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': value.then(text => new Blob([text], { type: 'text/plain' })) })])
      return
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(await value)
      return
    }
  } catch { /* Some browsers allow only the selection-based copy. */ }
  const text = await value
  const before = document.activeElement
  const scratch = document.createElement('textarea')
  scratch.value = text
  scratch.readOnly = true
  scratch.style.cssText = 'position:fixed;opacity:0;'
  document.body.append(scratch)
  try {
    scratch.select()
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
  } finally {
    scratch.remove()
    if (before instanceof HTMLElement) before.focus({ preventScroll: true })
  }
}

export function CopyButton({ className, label = 'Copy', text }: CopyButtonProps) {
  const [status, setStatus] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])
  async function copy() {
    setStatus('Copying…')
    try { await copyText(text); setStatus('Copied') }
    catch { setStatus('Copy failed') }
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = setTimeout(() => setStatus(''), 2000)
  }
  return <button className={className} disabled={status === 'Copying…'} onClick={() => void copy()} type="button">
    {status || label}
  </button>
}
