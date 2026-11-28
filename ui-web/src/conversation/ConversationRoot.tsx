import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  clearSession,
  closeSubagent,
  createSession,
  dequeue,
  interrupt,
  openSubagent,
  renameSession,
  respondApproval,
  fetchPlan,
  respondPlan,
  respondQuestion,
  retryLastTurn,
  setApprovalMode,
  setEffort,
  setModel,
  submitPrompt,
  steerPrompt,
  steerQueuedPrompt,
} from '../state/actions.ts'
import {
  $backendNano,
  $commands,
  $connection,
  $contextUsage,
  $conversationTab,
  $effort,
  $models,
  $pendingApprovalMode,
  $pendingModel,
  $queue,
  $steeringSession,
  $sessionId,
  $sessionLoading,
  $sessionTitle,
  $storedSessionId,
  $subagentView,
  $trajectory,
  $transcript,
  $workspace,
} from '../state/store.ts'
import { $drafts, getDraft, setDraftText } from '../state/drafts.ts'
import { subagentCatalog } from '../state/subagents.ts'
import { currentTodos } from '../state/todo-progress.ts'
import { trajectoryStats } from '../state/trajectory.ts'
import { WorkspaceChip } from '../workspace/WorkspaceChip.tsx'
import { TrajectoryView } from '../trajectory/TrajectoryView.tsx'
import { $detailsOpen, $drawerMode, openDetails, toggleSidebar } from '../state/layout.ts'
import { AgentIcon, ArrowDownIcon, FolderIcon, LayersIcon, MessageIcon, PanelLeftIcon, PlusIcon } from '../ui/icons.tsx'
import { ApprovalPanel } from './ApprovalPanel.tsx'
import { ChatView } from './ChatView.tsx'
import { HeroShell } from './HeroShell.tsx'
import { InputBar } from './InputBar.tsx'
import { PlanReviewPanel } from './PlanReviewPanel.tsx'
import { QuestionComposer } from './QuestionComposer.tsx'
import { closeSidebar, openPage, openPlanDocument } from '../sidebar-right/store.ts'
import { QueueDock } from './QueueDock.tsx'
import { StatsLine } from './StatsLine.tsx'
import { SessionPanel, useSessionPanel } from './SessionPanel.tsx'
import { SubagentChip } from './SubagentChip.tsx'
import { SubagentView } from './SubagentView.tsx'
import { TodoPanel } from './TodoPanel.tsx'
import css from './ConversationRoot.module.css'

/** Distance from the bottom, in px, still counted as "at the bottom". */
const STICK_THRESHOLD = 96

/**
 * The centre column.
 *
 * It owns exactly one scrollport, holding both the transcript and the sticky
 * composer seat — so a wheel gesture anywhere in the column, the input card
 * included, moves the conversation. It also owns the two phases (centred hero
 * before the first message, docked composer after), which are the same
 * components in two positions rather than two screens.
 */
const TAB_LABELS = { chat: 'Chat', trajectory: 'Trajectory' } as const

function promptHistory(): string[] {
  const prompts: string[] = []
  for (const node of $transcript.get().nodes) {
    if (node.kind !== 'user' || node.text.startsWith('/')) continue
    let text = node.text
    for (const item of [...node.files ?? [], ...node.images ?? []]) {
      if (item.placeholder) text = text.replaceAll(item.placeholder, '')
    }
    text = text.trim()
    if (text && prompts.at(-1) !== text) prompts.push(text)
  }
  return prompts.reverse()
}

export function ConversationRoot() {
  const transcript = useStore($transcript)
  const sessionId = useStore($sessionId)
  const sessionTitle = useStore($sessionTitle)
  const workspace = useStore($workspace)
  const models = useStore($models)
  const effort = useStore($effort)
  const usage = useStore($contextUsage)
  const queue = useStore($queue)
  const steeringSession = useStore($steeringSession)
  const connection = useStore($connection)
  const commands = useStore($commands)
  const detailsOpen = useStore($detailsOpen)
  const mobile = useStore($drawerMode)
  const pendingApproval = useStore($pendingApprovalMode)
  const pendingModel = useStore($pendingModel)
  const loading = useStore($sessionLoading)
  const tab = useStore($conversationTab)
  const trajectory = useStore($trajectory)
  const backendNano = useStore($backendNano)
  const subagentView = useStore($subagentView)
  const stats = useMemo(() => trajectoryStats(trajectory), [trajectory])
  const todos = useMemo(() => currentTodos(transcript.nodes), [transcript.nodes])
  const subagents = useMemo(
    () => subagentCatalog(transcript.nodes, transcript.agents),
    [transcript.agents, transcript.nodes],
  )
  // The child on show, if the key still names one — a cleared conversation
  // takes its delegations with it, and the view falls back to the session.
  const child = subagentView === null ? undefined : subagents.find(entry => entry.key === subagentView)

  // The session's own truth once session.info reported it, else the backend's
  // process-wide fact (/api/status) — same shape as the approval mode and
  // model fallbacks in the composer below. The two can only disagree across a
  // backend restart, and the session's word wins.
  const nano = transcript.info.nano ?? backendNano

  const storedId = useStore($storedSessionId)
  const drafts = useStore($drafts)
  const root = useRef<HTMLDivElement>(null)
  const panel = useSessionPanel(root, storedId ?? sessionId ?? '')
  const titleBeforeEdit = useRef('')
  const draftScope = storedId ?? sessionId ?? 'welcome'
  const draft = drafts[draftScope]?.text ?? ''
  const setDraft = useCallback((text: string) => setDraftText(draftScope, text), [draftScope])
  // null while in flight, so the panel can say "loading" rather than "no plan".
  const [plan, setPlan] = useState<string | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const scroller = useRef<HTMLDivElement | null>(null)
  const seat = useRef<HTMLDivElement | null>(null)
  const flow = useRef<HTMLDivElement | null>(null)

  // A replay in flight is NOT the empty state: showing the hero over a
  // conversation that is about to land reads as "your session is gone".
  const hero = transcript.nodes.length === 0 && !transcript.running && !loading

  // Stick to the bottom while new content arrives, unless the reader scrolled
  // away — reading back through a long turn must not be yanked forward.
  useLayoutEffect(() => {
    if (!atBottom) return

    const element = scroller.current

    if (element === null) return

    element.scrollTop = element.scrollHeight
  }, [atBottom, transcript.nodes, transcript.running])

  const onScroll = useCallback(() => {
    const element = scroller.current

    if (element === null) return

    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    setAtBottom(distance <= STICK_THRESHOLD)
  }, [])

  // Content grows without the node list changing — a highlight lands, an
  // image loads, a card is expanded. While the reader is at the bottom, any
  // such growth re-pins; otherwise it would leak the flow past the fold one
  // async paint at a time.
  useEffect(() => {
    if (!atBottom) return

    const element = flow.current
    const scrollerEl = scroller.current

    if (element === null || scrollerEl === null) return

    const observer = new ResizeObserver(() => {
      scrollerEl.scrollTop = scrollerEl.scrollHeight
    })

    observer.observe(element)

    return () => {
      observer.disconnect()
    }
  }, [atBottom, hero, tab])

  // The back-to-bottom control clears the live composer height, which grows
  // with the draft. Measured rather than assumed so the button never overlaps.
  useEffect(() => {
    const element = seat.current

    if (element === null) return

    const observer = new ResizeObserver(entries => {
      const height = entries[0]?.contentRect.height

      if (height !== undefined) {
        root.current?.style.setProperty('--cc-composer-height', `${Math.round(height)}px`)
      }
    })

    observer.observe(element)

    return () => {
      observer.disconnect()
    }
  }, [hero, tab, child?.key])

  const scrollToBottom = useCallback(() => {
    const element = scroller.current

    if (element === null) return

    element.scrollTo({ behavior: 'smooth', top: element.scrollHeight })
    setAtBottom(true)
  }, [])

  // This lock lives above the hero and active seats. Creating the first session remounts its editor.
  const pending = useRef(new Set<string>())
  const [sendingScopes, setSendingScopes] = useState<ReadonlySet<string>>(new Set())
  const sending = sendingScopes.has(draftScope) || sendingScopes.has('welcome')
  const onSubmit = async (text: string) => {
    if (pending.current.has(draftScope) || pending.current.has('welcome')) return
    const restoreFocus = document.activeElement?.matches('textarea') === true
    const before = getDraft(draftScope).text
    pending.current.add(draftScope)
    setSendingScopes(new Set(pending.current))
    try {
      const acceptedScope = await submitPrompt(text, { cwd: workspace })
      if (acceptedScope !== null && getDraft(acceptedScope).text === before &&
          (before.trim() === text || /^\/\S*$/.test(before))) setDraftText(acceptedScope, '')
      if (acceptedScope !== null && acceptedScope === ($storedSessionId.get() ?? $sessionId.get())) setAtBottom(true)
    } finally {
      pending.current.delete(draftScope)
      setSendingScopes(new Set(pending.current))
      const scopeAfterSend = $storedSessionId.get() ?? $sessionId.get() ?? 'welcome'
      if (restoreFocus && (draftScope === 'welcome' || scopeAfterSend === draftScope)) {
        requestAnimationFrame(() => {
          if (document.activeElement === document.body && scopeAfterSend === ($storedSessionId.get() ?? $sessionId.get() ?? 'welcome')) {
            root.current?.querySelector('textarea')?.focus({ preventScroll: true })
          }
        })
      }
    }
  }

  // ExitPlanMode's ask carries no plan — the plan is a session FILE — so it is
  // fetched when that ask arrives, and cleared when it goes.
  const planAsk = transcript.approval?.tool_name === 'ExitPlanMode'

  useEffect(() => {
    setPlan(null)
    if (!planAsk) return

    let live = true

    void fetchPlan().then(text => {
      if (live) setPlan(text)
    })

    return () => {
      live = false
    }
  }, [planAsk, draftScope, transcript.approval])

  const composer = (
    <InputBar
      key={draftScope}
      draftScope={draftScope}
      // The session's mode when there is one, otherwise the choice being held
      // for the session that does not exist yet.
      approvalMode={transcript.info.approval_mode ?? pendingApproval ?? undefined}
      draft={draft}
      effort={effort}
      hero={hero}
      getHistory={promptHistory}
      models={models}
      nano={nano === true}
      onApprovalModeChange={mode => {
        void setApprovalMode(mode)
      }}
      onDraftChange={setDraft}
      onEffortChange={level => {
        void setEffort(level)
      }}
      onModelChange={(model, provider) => {
        return setModel(model, provider)
      }}
      onStop={() => {
        void interrupt()
      }}
      onSubmit={onSubmit}
      sending={sending}
      onSendNow={steerPrompt}
      sendingNow={steeringSession === sessionId && sessionId !== null}
      running={transcript.running}
      // The session's model when there is one, else a welcome-screen pick
      // held for the session that does not exist yet — same shape as the
      // approval mode above. With neither, the chip falls back to the
      // catalog, which sessionless reports the config default.
      sessionModel={transcript.info.model ?? pendingModel?.model}
      sessionProvider={transcript.info.provider ?? pendingModel?.provider}
      usage={usage}
      vision={transcript.info.vision}
    />
  )

  /**
   * What sits in the composer seat. Both takeovers block the agent, so at most
   * one can be pending — but the order is stated rather than assumed, and an
   * approval wins: it can be raised by a sub-agent while the main turn is
   * already parked on a question, and the question is still there underneath
   * once the tool is allowed or denied.
   */
  const seatPanel =
    planAsk ? (
      <PlanReviewPanel
        onPreview={plan ? () => openPlanDocument(draftScope, plan) : undefined}
        onApprove={approval => {
          void respondPlan(approval)
        }}
        onReject={() => {
          void respondPlan('reject')
        }}
        plan={plan}
      />
    ) : transcript.approval !== undefined ? (
      <ApprovalPanel
        onRespond={choice => {
          void respondApproval(choice)
        }}
        request={transcript.approval}
      />
    ) : transcript.question !== undefined ? (
      <QuestionComposer
        onRespond={(action, answers) => {
          void respondQuestion(action, answers)
        }}
        request={transcript.question}
      />
    ) : (
      composer
    )

  const banner =
    connection === 'reconnecting' || connection === 'error' ? (
      <div className={[css.banner, connection === 'error' ? css.bannerError : ''].join(' ')}>
        {connection === 'error'
          ? 'Lost the connection to the ClawCodex backend. Retrying…'
          : 'Reconnecting to the ClawCodex backend…'}
      </div>
    ) : null

  return (
    <div ref={root} className={css.root} data-session-docked={!hero && tab === 'chat' && !child && panel.docked || undefined}>
      {(mobile || !hero) && (
        <div className={css.header}>
          {mobile && <button aria-label="Open session navigation" className={css.iconButton} onClick={toggleSidebar} type="button">
            <PanelLeftIcon size={18} />
          </button>}
          {!hero && <>
          <div className={css.titleCluster}>
            {child === undefined ? (
              <>
                <MessageIcon size={16} />
                <input
                  aria-label="Session title"
                  className={css.title}
                  onFocus={event => { titleBeforeEdit.current = event.currentTarget.value }}
                  onBlur={event => {
                    const value = event.target.value.trim()

                    if (value !== '' && value !== titleBeforeEdit.current) void renameSession(value)
                  }}
                  onChange={event => {
                    $sessionTitle.set(event.target.value)
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                  placeholder="Untitled session"
                  value={sessionTitle}
                />
                {/* "N subagents ▾": the delegations this session made, and
                    the way into each. Absent until there is one. */}
                {subagents.length > 0 && (
                  <>
                    <span className={css.crumbSep}>/</span>
                    <SubagentChip entries={subagents} onOpen={openSubagent} variant="count" />
                  </>
                )}
                {workspace !== '' && (
                  <>
                    <span className={css.crumbSep}>/</span>
                    <WorkspaceChip variant="crumb" />
                  </>
                )}
              </>
            ) : (
              <>
                <AgentIcon size={16} />
                {/* The parent's title is the way back; the child's name is
                    a switcher among its siblings, as the reference does it. */}
                <button
                  className={css.crumbParent}
                  onClick={closeSubagent}
                  title="Back to the session"
                  type="button"
                >
                  {sessionTitle === '' ? 'Untitled session' : sessionTitle}
                </button>
                <span className={css.crumbSep}>/</span>
                <SubagentChip
                  currentKey={child.key}
                  entries={subagents}
                  onOpen={openSubagent}
                  variant="switcher"
                />
              </>
            )}
          </div>
          <div className={css.headerActions}>
            {tab === 'chat' && !child && <SessionPanel panel={panel} running={subagents.some(entry => entry.status === 'running')} />}
            <button
              className={css.iconButton}
              disabled={sessionId === null}
              onClick={() => {
                void clearSession()
              }}
              title="Clear this conversation"
              type="button"
            >
              <MessageIcon size={16} />
            </button>
            {/* The workspace tree, one click from the header — the way the
                reference's "Open workspace in Files" sits beside its sidebar
                toggle. Absent without a workspace to list. */}
            {workspace !== '' && (
              <button
                aria-label="Open workspace in Files"
                className={css.iconButton}
                onClick={() => {
                  openPage('files')
                }}
                title="Open workspace in Files"
                type="button"
              >
                <FolderIcon size={16} />
              </button>
            )}
            <button
              className={css.iconButton}
              onClick={() => {
                if (!detailsOpen) openDetails()
                else closeSidebar()
              }}
              title="Sidebar (⌘I)"
              type="button"
            >
              <LayersIcon size={16} />
            </button>
            <button
              className={css.iconButton}
              onClick={() => {
                void createSession({ cwd: workspace })
              }}
              title="New session (⇧⌘N)"
              type="button"
            >
              <PlusIcon size={16} />
            </button>
          </div>
          </>}
        </div>
      )}
      {!hero && child === undefined && (
        <div className={css.tabs} role="tablist">
          {(['chat', 'trajectory'] as const).map(id => (
            <button
              aria-selected={tab === id}
              className={[css.tab, tab === id ? css.tabActive : ''].filter(Boolean).join(' ')}
              key={id}
              onClick={() => {
                $conversationTab.set(id)
              }}
              role="tab"
              type="button"
            >
              {TAB_LABELS[id]}
            </button>
          ))}
        </div>
      )}
      {banner}
      {!hero && child !== undefined ? (
        <div className={css.viewBody}>
          <SubagentView entry={child} workspace={workspace} />
        </div>
      ) : !hero && tab === 'trajectory' ? (
        <>
          <div className={css.viewBody}>
            <TrajectoryView trajectory={trajectory} />
          </div>
          <div className={css.footer}>
            {seatPanel}
            <StatsLine stats={stats} />
          </div>
        </>
      ) : (
      <div
        className={css.scrollBody}
        data-chat-scroll=""
        data-phase={hero ? 'hero' : 'active'}
        onScroll={onScroll}
        ref={scroller}
      >
        {hero ? (
          <HeroShell
            composer={composer}
            onSuggestion={commands.length === 0 ? undefined : setDraft}
          />
        ) : (
          <>
            <div className={css.flow} ref={flow}>
              {loading && transcript.nodes.length === 0 ? (
                <div className={css.settling}>Loading session…</div>
              ) : (
                <ChatView
                  key={sessionId}
                  agents={transcript.agents}
                  nodes={transcript.nodes}
                  onEditPrompt={setDraft}
                  onRetry={() => {
                    void retryLastTurn()
                  }}
                  running={transcript.running}
                  turnStartedAt={transcript.turnStartedAt}
                  workspace={workspace}
                />
              )}
            </div>
            {!atBottom && (
              <div className={css.toBottomSlot}>
                <button
                  aria-label="Scroll to the newest message"
                  className={css.toBottom}
                  onClick={scrollToBottom}
                  type="button"
                >
                  <ArrowDownIcon size={16} />
                </button>
              </div>
            )}
            <div className={css.composerSeat} ref={seat}>
              <TodoPanel todos={todos} />
              <QueueDock
                items={queue}
                onRemove={dequeue}
                onSendNow={index => { void steerQueuedPrompt(index) }}
                sendingNow={steeringSession === sessionId && sessionId !== null}
              />
              {seatPanel}
              <StatsLine stats={stats} />
            </div>
          </>
        )}
      </div>
      )}
    </div>
  )
}
