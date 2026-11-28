import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useMemo, useState, type ReactNode } from 'react'

import { openSubagent } from '../state/actions.ts'
import { subagentCatalog } from '../state/subagents.ts'
import { currentTodos, type TodoProgressStatus } from '../state/todo-progress.ts'

import { FILE_TOOLS, shortPath, toolFilePath } from '../conversation/tool-view.ts'
import { $contextUsage, $sessionId, $transcript, $workspace } from '../state/store.ts'
import { basename, openFile, openPage } from './store.ts'
import css from './SessionTab.module.css'

const VERBS: Record<string, string> = {
  edit_file: 'edited',
  read_file: 'read',
  write_file: 'wrote',
}

const TITLES = { tasks: 'Tasks', agents: 'Subagents', files: 'Files touched', tools: 'Tool runs' } as const
type Section = keyof typeof TITLES
const DEFAULT_ORDER: Section[] = ['tasks', 'agents', 'files', 'tools']
const ORDER_KEY = 'clawcodex.web.session-panel.sections'
function readOrder(): Section[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(ORDER_KEY) ?? 'null')
    if (Array.isArray(saved)) return [...new Set([...saved.filter((id): id is Section => DEFAULT_ORDER.includes(id)), ...DEFAULT_ORDER])]
  } catch { /* Use the default order when storage is unavailable. */ }
  return DEFAULT_ORDER
}
const $order = atom(readOrder())
function moveSection(from: Section, to: Section) {
  const order = [...$order.get()]
  const dest = order.indexOf(to)
  order.splice(order.indexOf(from), 1)
  order.splice(dest, 0, from)
  $order.set(order)
  try { localStorage.setItem(ORDER_KEY, JSON.stringify(order)) } catch { /* In-memory preference. */ }
}

function PanelList({ rows, empty }: { rows: ReactNode[]; empty?: string }) {
  const [expanded, setExpanded] = useState(false)
  if (!rows.length) return <div className={css.empty}>{empty}</div>
  return <>
    <ul className={css.list}>{expanded ? rows : rows.slice(0, 5)}</ul>
    {rows.length > 5 && <button type="button" className={css.more} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Show less' : `Show ${rows.length - 5} more`}
    </button>}
  </>
}

/**
 * What this session has actually done, beside the conversation.
 *
 * The transcript answers "what was said"; this tab answers "what changed" —
 * which files the agent touched and which tools it leaned on. Both are derived
 * from the same nodes, so there is no second source of truth to drift. Each
 * file listed opens in this same column, one tab over.
 */
export function SessionTab({ onNavigate }: { onNavigate?: () => void } = {}) {
  const transcript = useStore($transcript)
  const workspace = useStore($workspace)
  const sessionId = useStore($sessionId)
  const usage = useStore($contextUsage)

  const files = useMemo(() => {
    // Last verb wins: a file read and then written should read as written.
    const seen = new Map<string, string>()

    for (const node of transcript.nodes) {
      if (node.kind !== 'tool' || !FILE_TOOLS.has(node.name)) continue
      // Only calls that actually landed: a refused write did not touch a file,
      // and listing it here would be a lie about the working tree.
      if (node.state !== 'done') continue

      const path = toolFilePath(node, workspace)

      if (path === '') continue

      const verb = VERBS[node.name] ?? 'used'

      if (verb === 'read' && seen.has(path)) continue

      seen.set(path, verb)
    }

    return [...seen.entries()]
  }, [transcript.nodes, workspace])

  const toolCounts = useMemo(() => {
    const counts = new Map<string, number>()

    for (const node of transcript.nodes) {
      if (node.kind !== 'tool') continue

      counts.set(node.name, (counts.get(node.name) ?? 0) + 1)
    }

    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [transcript.nodes])

  const order = useStore($order)
  const [dragged, setDragged] = useState<Section | null>(null)
  const tasks = useMemo(() => {
    const priority: Record<TodoProgressStatus, number> = { in_progress: 0, pending: 1, completed: 2 }
    return currentTodos(transcript.nodes).sort((a, b) => priority[a.status] - priority[b.status])
  }, [transcript.nodes])
  const agents = useMemo(() => subagentCatalog(transcript.nodes, transcript.agents)
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running')), [transcript.nodes, transcript.agents])
  const rows: Record<Section, ReactNode[]> = {
    tasks: tasks.map((task, index) => <li className={css.toolRow} key={task.id ?? index}>
      <span>{task.content}</span><small>{task.status.replace('_', ' ')}</small></li>),
    agents: agents.map(agent => <li className={css.fileRow} key={agent.key}>
      <button className={css.filePath} type="button" onClick={() => { openSubagent(agent.key); onNavigate?.() }}>{agent.label}</button>
      <small>{agent.status}</small></li>),
    files: files.map(([path, verb]) => <li className={css.fileRow} key={path}>
      <button className={css.filePath} type="button" title={path}
        onClick={() => { openFile(path); onNavigate?.() }}>{shortPath(path, workspace)}</button>
      <span className={css.fileVerb}>{verb}</span></li>),
    tools: toolCounts.map(([name, count]) => <li className={css.toolRow} key={name}>
      <span>{name}</span><span className={css.toolCount}>{count}</span></li>),
  }
  const visible = order.filter(id => rows[id].length || (!onNavigate && (id === 'files' || id === 'tools')))
  const info = transcript.info

  return (
    <div className={css.root}>
      <div className={css.body}>
        <section className={css.section}>
          <div className={css.sectionTitle}>Environment</div>
          {workspace && <button className={css.folder} type="button" title={workspace} onClick={() => { openPage('files'); onNavigate?.() }}>
            <strong>{basename(workspace)}</strong><span>{workspace.slice(0, -basename(workspace).length)}</span>
          </button>}
          <dl className={css.facts}>
            <dt>Model</dt>
            <dd title={info.model}>{info.model ?? '—'}</dd>
            <dt>Provider</dt>
            <dd>{info.provider ?? '—'}</dd>
            {/* Only when the session IS nano: default mode is not a fact worth
                a row, and strict === true keeps older backends silent. */}
            {info.nano === true && (
              <>
                <dt>Harness</dt>
                <dd title="Nano mode: six tools, minimal prompt (launched with --nano)">
                  nano
                </dd>
              </>
            )}
            {info.reasoning_effort !== undefined && (
              <>
                <dt>Effort</dt>
                <dd>{info.reasoning_effort}</dd>
              </>
            )}
            <dt>Approvals</dt>
            <dd>{info.approval_mode ?? '—'}</dd>
            <dt>Session</dt>
            <dd title={sessionId ?? undefined}>{sessionId ?? 'not started'}</dd>
            {usage?.total_tokens !== undefined && (
              <>
                <dt>Context</dt>
                <dd>
                  {usage.total_tokens.toLocaleString()}
                  {usage.max_tokens !== undefined && ` / ${usage.max_tokens.toLocaleString()}`}
                </dd>
              </>
            )}
          </dl>
        </section>

        {visible.map((id, index) => <section key={id} className={css.section}
          onDragOver={event => { if (dragged) event.preventDefault() }}
          onDrop={event => { if (dragged) { event.preventDefault(); moveSection(dragged, id); setDragged(null) } }}>
          <div className={css.sectionTitle}>
            {TITLES[id]}
            {visible.length > 1 && <button type="button" draggable className={css.grip}
              aria-label={`Move ${TITLES[id]}`} title="Drag to reorder, or use the up and down arrow keys"
              onDragStart={event => { event.dataTransfer.setData('text/plain', TITLES[id]); setDragged(id) }}
              onDragEnd={() => setDragged(null)}
              onKeyDown={event => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                event.preventDefault()
                const next = visible[index + (event.key === 'ArrowUp' ? -1 : 1)]
                if (next) moveSection(id, next)
              }}>⠿</button>}
          </div>
          <PanelList rows={rows[id]} empty={id === 'files' ? 'No files touched yet.' : 'No tools have run yet.'} />
        </section>)}
      </div>
    </div>
  )
}
