import { createContext, type RefObject } from 'react'

export interface ComposerTarget {
  scope: string
  insert: (kind: 'file' | 'quote', value: string) => void
}

/** Only the currently mounted editable composer accepts actions from sibling panels. */
export const ComposerContext = createContext<RefObject<ComposerTarget | null> | null>(null)

export function quotedBlock(text: string): string {
  return text.trim().replace(/\r\n?/g, '\n').split('\n').map(line => `> ${line}`).join('\n') + '\n\n'
}

/** Leading, explicitly separated Markdown quotations are removable draft chips. */
export function splitQuotes(text: string) {
  const quotes: { source: string; text: string }[] = []
  let rest = text
  let match: RegExpExecArray | null
  while ((match = /^(> [^\n]*(?:\n> [^\n]*)*)\n\n/.exec(rest))) {
    quotes.push({ source: match[0], text: match[1]!.replace(/^> /gm, '') })
    rest = rest.slice(match[0].length)
  }
  return { quotes, rest }
}

export function fileMention(path: string): string | null {
  if (!path || /["\r\n]/.test(path)) return null
  return /[\s,;'`()[\]{}]/.test(path) ? `@"${path}"` : `@${path}`
}
