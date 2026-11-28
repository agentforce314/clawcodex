import { useEffect, useState } from 'react'

import { promptText, readSessionDocument, sessionMarkdown, toolOutput } from '../sidebar/session-document.ts'
import { Markdown } from '../ui/markdown/Markdown.tsx'
import { CopyButton } from '../ui/primitives/CopyButton.tsx'
import css from './ConversationPreview.module.css'

type Document = Awaited<ReturnType<typeof readSessionDocument>>

/** A saved snapshot has no live runtime or actions that could target the main conversation. */
export function ConversationPreview({ id, title }: { id: string; title: string }) {
  const [doc, setDoc] = useState<Document>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    setDoc(undefined)
    void readSessionDocument(id, title).then(result => { if (active) setDoc(result) },
      cause => { if (active) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => { active = false }
  }, [id, title, revision])
  return <article className={css.preview} aria-label="Saved conversation">
    <header><h2>{doc?.title ?? title}</h2>
      <button type="button" onClick={() => setRevision(value => value + 1)}>Reload</button>
      {doc && <CopyButton text={() => sessionMarkdown(doc)} label="Copy as Markdown" />}
    </header>
    {!doc && <p role="status">{error || 'Reading conversation…'}</p>}
    {doc && !doc.nodes.length && <p>No messages yet.</p>}
    {doc?.nodes.map(node => {
      if (node.kind === 'assistant') return <section key={node.id}><h3>ClawCodex</h3><Markdown text={node.text} /></section>
      if (node.kind === 'user') return <section key={node.id}><h3>You</h3><div className={css.prompt}>{promptText(node)}</div></section>
      if (node.kind === 'tool') return <details key={node.id}><summary>{node.name}</summary><pre>{JSON.stringify(node.args, null, 2)}</pre><pre>{toolOutput(node)}</pre></details>
      if (node.kind === 'reasoning') return <details key={node.id}><summary>Thinking</summary><div className={css.prompt}>{node.text}</div></details>
      return <p key={node.id}>{node.title} {node.body}</p>
    })}
  </article>
}
