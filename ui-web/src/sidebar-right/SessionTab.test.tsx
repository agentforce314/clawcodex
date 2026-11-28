import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { $transcript } from '../state/store.ts'
import { emptyTranscript, type ToolNode } from '../state/transcript.ts'
import { SessionTab } from './SessionTab.tsx'

afterEach(() => { cleanup(); $transcript.set(emptyTranscript()) })

it('orders active tasks first, folds after five and persists a keyboard section move', () => {
  const todos = Array.from({ length: 7 }, (_, i) => ({ content: `Item ${i}`, status: i === 6 ? 'in_progress' : 'pending' }))
  const node: ToolNode = { id: 'todo', kind: 'tool', name: 'todo', startedAt: 1, state: 'done', toolId: 't', args: { todos } }
  $transcript.set({ ...emptyTranscript(), nodes: [node] })
  render(<SessionTab />)
  const section = screen.getByText('Tasks').closest('section')!
  expect(within(section).getAllByRole('listitem')).toHaveLength(5)
  expect(within(section).getAllByRole('listitem')[0]?.textContent).toContain('Item 6')
  fireEvent.click(within(section).getByRole('button', { name: 'Show 2 more' }))
  expect(within(section).getAllByRole('listitem')).toHaveLength(7)
  fireEvent.click(within(section).getByRole('button', { name: 'Show less' }))
  fireEvent.keyDown(within(section).getByRole('button', { name: 'Move Tasks' }), { key: 'ArrowDown' })
  expect(screen.getAllByRole('button', { name: /^Move / }).map(button => button.getAttribute('aria-label')))
    .toEqual(['Move Files touched', 'Move Tasks', 'Move Tool runs'])
  expect(JSON.parse(localStorage.getItem('clawcodex.web.session-panel.sections')!)).toContain('tasks')
})
