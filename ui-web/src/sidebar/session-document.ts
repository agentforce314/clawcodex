import { userMessageCaption } from '../conversation/user-text.tsx'
import { chatTurns } from '../conversation/work-groups.ts'
import { readSessionHistory } from '../state/actions.ts'
import { hydrateStoredMessages, type ToolNode, type TranscriptNode, type UserNode } from '../state/transcript.ts'

export async function readSessionDocument(id: string, fallbackTitle: string) {
  const history = await readSessionHistory(id)
  return { title: history.title || fallbackTitle, nodes: hydrateStoredMessages(history.messages ?? []) }
}

export function promptText(node: UserNode): string {
  return [userMessageCaption(node.text, node.images, node.files),
    ...(node.images ?? []).map(image => `[Image: ${image.name}]`),
    ...(node.files ?? []).map(file => `[File: ${file.name}]`)].filter(Boolean).join('\n')
}

export function toolOutput(node: ToolNode): string {
  return node.error || node.result?.output || node.result?.content || node.result?.message ||
    node.result?.inline_diff || node.result?.context || ''
}

function fence(value: string): string {
  const runs = value.match(/`+/g) ?? []
  const length = runs.reduce((max, run) => Math.max(max, run.length + 1), 3)
  const delimiter = '`'.repeat(length)
  return [delimiter, value, delimiter].join('\n')
}

/** Copy the whole saved conversation, including tool work while omitting private reasoning and binary data. */
export function sessionMarkdown({ title, nodes }: { title: string; nodes: TranscriptNode[] }): string {
  const blocks = [`# ${title.replace(/[\r\n]+/g, ' ')}`]
  for (const turn of chatTurns(nodes)) {
    const activity: string[] = []
    const messages = turn.nodes.filter(node => node.kind === 'assistant' || node.kind === 'user' || node.kind === 'tool')
    const last = messages.at(-1)
    for (const node of messages) {
      if (node.kind === 'user') blocks.push('## User', promptText(node))
      if (node.kind === 'assistant' && node !== last) activity.push(node.text)
      if (node.kind === 'tool') activity.push(`**${node.name}**`, fence(JSON.stringify(node.args, null, 2)), fence(toolOutput(node)))
    }
    if (activity.length) blocks.push('<details><summary>Work details</summary>', ...activity.map(text =>
      text.replace(/<(?=\/?(?:details|summary)[\s/>])/gi, '&lt;')), '</details>')
    if (last?.kind === 'assistant') blocks.push('## Assistant', last.text)
  }
  return blocks.join('\n\n') + '\n'
}
