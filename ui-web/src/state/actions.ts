/**
 * Every transition the UI can cause: connect, create/resume a session, submit
 * a prompt, answer an approval, change model or approval mode.
 *
 * Components call these; they never talk to the gateway directly. That keeps
 * the RPC vocabulary in one file — the place to look when the backend contract
 * moves — and makes the socket injectable for tests.
 */

import { GatewayClient, type ConnectionState } from '../gateway/client.ts'
import { steeringUnavailableReason } from '../conversation/steering.ts'
import { apiGet, resolveBackend, type BackendTarget } from '../gateway/boot.ts'
import { addDraftAttachment, adoptDraft, clearDraftAttachments, getDraft, resetDrafts, setDraftText } from './drafts.ts'
import type {
  ApprovalChoice,
  CommandEntry,
  CommandsCatalogResult,
  ContextUsageResult,
  DelegationPauseResult,
  DelegationStatusResult,
  DirectoryListing,
  EffortOptionsResult,
  FileBytes,
  FilePage,
  FileSearchResult,
  GatewayEvent,
  GeneralSettingsResult,
  ModelOptionsResult,
  ProjectsTreeResult,
  ProviderListResult,
  ProviderMutationResult,
  SessionHistoryResult,
  SessionResumeResult,
  SessionSteerResult,
  SlashResult,
  SubagentInterruptResult,
  SubagentTranscriptResult,
  WorkspaceFileFailure,
  WorkspaceFileResult,
  WorkspaceLevel,
} from '../gateway/protocol.ts'
import {
  $backendNano,
  $bootError,
  $bootPhase,
  $commands,
  $connection,
  $contextUsage,
  $delegation,
  $effort,
  $generalSettings,
  $detailsNodeId,
  $models,
  $notice,
  $pendingApprovalMode,
  $pendingModel,
  $providers,
  $projects,
  $projectsLoading,
  $queue,
  $steeringSession,
  $sessionId,
  $sessionAttaching,
  $sessionLoading,
  $sessionTitle,
  $storedSessionId,
  $subagentView,
  $trajectory,
  $transcript,
  $workspace,
} from './store.ts'
import {
  applyTrajectoryEvent,
  emptyTrajectory,
  hydrateStoredTrajectory,
  recordPrompt,
} from './trajectory.ts'
import { updatesFor } from '../conversation/PlanReviewPanel.tsx'
import {
  MAX_FILE_BYTES,
  formatBytes,
  liveAttachments,
  placeholderFor,
  type Attachment,
} from '../conversation/attachments.ts'
import {
  appendUserMessage,
  applyEvent,
  clearApproval,
  clearQuestion,
  emptyTranscript,
  hydrateStoredMessages,
  markTurnStarted,
  rewindLastTurn,
} from './transcript.ts'

let client: GatewayClient | null = null
// Local gateways can push the turn start and its first delta before replying to prompt.submit.
let delivery: { sessionId: string; events: GatewayEvent[] } | null = null
// Async session mutations capture this value before their request. Navigation
// advances it immediately, so a late reply from the conversation being left
// cannot overwrite the transcript or status line of the one being opened.
let sessionNavigationEpoch = 0
let rewindInFlight: { sessionId: string; epoch: number } | null = null
const STEERING_NOTICE = 'Sent to the active turn. The agent will read it after the current step.'

/**
 * The runtime attach in flight for the conversation on screen, if any, so a
 * prompt typed while it lands waits for it instead of creating a session.
 */
let attachInFlight: Promise<SessionResumeResult | null> | null = null

/**
 * Whether anything was done in the session on screen — a prompt sent, an
 * approval or a question answered — since it was adopted. A session only
 * looked at is let go of when the window moves on; one that was used stays
 * up, its loops and scheduled work with it.
 */
let sessionTouched = false

/** Note that the session on screen has been used (see `sessionTouched`). */
function markSessionUsed(): void {
  if (sessionTouched) return

  sessionTouched = true

  const remembered = recallSession()

  if (remembered !== null && remembered.live === $sessionId.get()) rememberSession({ ...remembered, used: true })
}

export function gateway(): GatewayClient {
  if (client === null) throw new Error('gateway not started')

  return client
}

/** Test seam: install a client with an injected socket factory. */
export function setGatewayClient(next: GatewayClient | null): void {
  client = next
  delivery = null
  rewindInFlight = null
  $steeringSession.set(null)
  resetDrafts()
}

function notice(text: string, tone: 'error' | 'info' = 'info'): void {
  $notice.set({ text, tone })
}

function beginSessionNavigation(): void {
  sessionNavigationEpoch += 1
  delivery = null
  rewindInFlight = null
  attachInFlight = null
  $steeringSession.set(null)
  notice('')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ── the remembered session ─────────────────────────────────────────────── */

const SESSION_MEMORY_KEY = 'clawcodex.web.session'

/**
 * The session this window was on, kept across a reload.
 *
 * `live` is the runtime the window was attached to and `stored` the row the
 * sidebar shows for it — the same id for a session created here, different
 * for one resumed from a row, because a resume spawns a fresh runtime that
 * replays the stored one and saves its later turns under its own id. A
 * reload resumes `live`: while the backend still has that runtime the reply
 * is the very same session, its running turn included, and once it is gone
 * the runtime's own record — the complete one — is replayed into a new one.
 */
export interface RememberedSession {
  /** Something was done in the runtime — a prompt sent, an ask answered. */
  used?: boolean
  cwd?: string
  live: string
  stored: string
}

export function rememberSession(memory: RememberedSession | null): void {
  try {
    if (memory === null) window.localStorage.removeItem(SESSION_MEMORY_KEY)
    else window.localStorage.setItem(SESSION_MEMORY_KEY, JSON.stringify(memory))
  } catch {
    /* private mode: the session holds for this page load */
  }
}

export function recallSession(): RememberedSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_MEMORY_KEY)

    if (raw === null) return null

    const parsed = JSON.parse(raw) as Partial<RememberedSession>

    if (typeof parsed.live !== 'string' || parsed.live === '') return null

    return {
      live: parsed.live,
      stored: typeof parsed.stored === 'string' && parsed.stored !== '' ? parsed.stored : parsed.live,
      ...(typeof parsed.cwd === 'string' && parsed.cwd !== '' ? { cwd: parsed.cwd } : {}),
      ...(parsed.used === true ? { used: true } : {}),
    }
  } catch {
    return null
  }
}

/**
 * Land back on the session this window was on before the reload.
 *
 * Nothing is announced when the backend no longer knows it: the hero is the
 * honest place to land, and the memory is dropped so the next reload does not
 * ask again. A runtime that never saved — nothing was typed after resuming a
 * row — has no record of its own, so the row it came from is replayed
 * instead, and the blank runtime the first attempt spawned is closed.
 */
async function restoreSession(): Promise<void> {
  const remembered = recallSession()

  if (remembered === null || $sessionId.get() !== null) return

  let result = await resumeSessionCore(remembered.live, remembered.cwd, true)

  if (
    (result === null || (result.messages?.length ?? 0) === 0) &&
    remembered.stored !== remembered.live
  ) {
    // The blank runtime the first attempt landed on (if any) is idle, so
    // navigating to the stored row releases it — see releaseIdleRuntime.
    result = await resumeSessionCore(remembered.stored, remembered.cwd, true)
  }

  if (result === null) {
    rememberSession(null)
    // Nothing is on screen: the first prompt starts a session rather than
    // trying a row the backend no longer has.
    $storedSessionId.set(null)

    return
  }

  // The row the sidebar highlights is the conversation's, not the runtime's:
  // re-attaching to a live runtime may report the row it replayed, or its
  // own record — the remembered row is the one the reader was on.
  $storedSessionId.set(remembered.stored === remembered.live ? $storedSessionId.get() : remembered.stored)
  // A reload is not a reason to let go of a session that was in use: the
  // same runtime came back, and with it whatever loop or goal it was
  // running. A fresh replay of the stored row is a new runtime, untouched.
  sessionTouched = result.session_id === remembered.live && remembered.used === true

  const { used: _used, ...rest } = remembered
  rememberSession({ ...rest, live: result.session_id, ...(sessionTouched && { used: true }) })
}

/* ── boot ────────────────────────────────────────────────────────────────── */

export async function start(): Promise<void> {
  const target = resolveBackend()

  if (client === null) client = new GatewayClient()

  client.onState((state: ConnectionState) => {
    $connection.set(state)

    // A reconnect re-subscribes this socket to every live session (the server
    // does that on open), so the transcript keeps streaming without a reload.
    if (state === 'open' && $bootPhase.get() === 'failed') $bootPhase.set('ready')
  })

  client.onAny(handleEvent)

  try {
    await client.connect(target.wsUrl)
  } catch (error) {
    $bootPhase.set('failed')
    $bootError.set(
      target.token === ''
        ? 'No session token. Open the URL printed by `clawcodex web`, or append ?token=…'
        : errorText(error),
    )

    return
  }

  $bootPhase.set('ready')

  // Catalogs are independent of any session and populate the composer chrome
  // before the first prompt; failures here degrade the chrome, not the app.
  await Promise.allSettled([
    seedWorkspace(target),
    refreshProjects(),
    refreshModels(),
    refreshCommands(),
  ])

  // Last, and after the catalogs: a resumed session's info repaints the chrome
  // the catalogs seeded, and a reload should land where the window was.
  await restoreSession()
}

/**
 * The backend facts the hero needs before any session exists.
 *
 * The workspace is the directory the first session will run in, and nano is
 * whether that session will be a nano one — both have to be named *before*
 * the session exists, and only REST knows them that early (`session.info`
 * carries both, but not until a session is created).
 */
async function seedWorkspace(target: BackendTarget): Promise<void> {
  try {
    const status = await apiGet<{ nano?: boolean; workspace?: string }>(target, '/status')

    if ($workspace.get() === '' && typeof status.workspace === 'string' && status.workspace !== '') {
      $workspace.set(status.workspace)
    }

    // Strict === true: an older backend without the field must stay falsy.
    $backendNano.set(status.nano === true)
  } catch {
    /* the hero simply omits the workspace chip and the nano badge */
  }
}

function handleEvent(event: GatewayEvent): void {
  if (event.type === 'sessions.changed') {
    void refreshProjects()

    return
  }

  // The socket is subscribed to EVERY live session on the backend, so another
  // window's turn — or the session this one just navigated away from, still
  // finishing — arrives here too. A session-scoped event only moves this
  // window's transcript when it belongs to the session this window is on.
  //
  // Strict on purpose, including while no session is adopted yet: the window
  // between `session.create` being sent and its reply landing is exactly when
  // a previous session's turn would leak into the fresh transcript. Nothing is
  // lost by dropping those — the create/resume reply carries the new session's
  // own info, and its first turn cannot start before the composer has an id.
  const active = $sessionId.get()

  if (event.session_id !== undefined && event.session_id !== active) return

  // Preserve wire order across the receipt, including reasoning, usage and errors from a fast agent.
  if (delivery && event.session_id === delivery.sessionId && !event.type.startsWith('session.')) {
    delivery.events.push(event)
    return
  }

  // The runtime was closed — by another window letting go of it, or by an
  // explicit close. The conversation stays on screen; dropping the id is what
  // makes the next prompt reconnect instead of failing on a dead session.
  if (event.type === 'session.closed') {
    $sessionId.set(null)
    $sessionAttaching.set(false)
    // Nothing can answer an ask on a runtime that is gone.
    $transcript.set({ ...clearQuestion(clearApproval($transcript.get())), running: false })

    return
  }

  // The backend names an untitled session after its first prompt; the header
  // reads this store, so without handling it the title would only appear on
  // the next sidebar refresh.
  if (event.type === 'session.title') {
    const title = (event.payload as { title?: string } | undefined)?.title

    if (title !== undefined && title !== '') $sessionTitle.set(title)

    return
  }

  if (event.type === 'message.steer_failed') {
    const text = (event.payload as { text?: string } | undefined)?.text
    if (text) $queue.set([...$queue.get(), text])
    notice('The turn ended before the message was read. It has been returned to the queue.', 'error')
    return
  }

  if ((event.type === 'message.steered' || event.type === 'message.complete')
    && $notice.get().text === STEERING_NOTICE) notice('')

  $transcript.set(applyEvent($transcript.get(), event))
  $trajectory.set(applyTrajectoryEvent($trajectory.get(), event))

  if (event.type === 'message.complete') {
    void refreshUsage()
    drainQueue()
  }
}

/* ── sessions ────────────────────────────────────────────────────────────── */

export interface SessionSpawnOptions {
  /** Create `cwd` when it does not exist yet — the "new workspace" flow. */
  createDir?: boolean
  cwd?: string
  effort?: string
  model?: string
  provider?: string
  /** Run the session in a fresh git worktree of the repo at `cwd`. */
  worktree?: boolean
}

/**
 * What this client can render, declared at session start.
 *
 * The backend defaults AskUserQuestion to a non-interactive answer because a
 * client that ignored the question would block the agent's worker thread until
 * the ask timeout. Declaring the capability is what makes the agent actually
 * ask — so it belongs to the client that ships the composer, not to the
 * backend.
 */
const CAPABILITIES = { ask_user_question: true }

/**
 * Start a fresh session.
 * @returns null once the session is up, else the backend's reason it is not —
 *   the same text the notice shows, for a dialog that wants to stay open on it.
 */
export async function createSession(options: SessionSpawnOptions = {}): Promise<string | null> {
  return (await spawnSession(options)).error ?? null
}

async function spawnSession(options: SessionSpawnOptions): Promise<{ sessionId?: string; error?: string }> {
  // The conversation on screen gives way only once the new session exists:
  // a refused create (a bad path, a folder that is not a repository) leaves
  // the reader where they were, with the reason, not on an empty hero.
  const epoch = sessionNavigationEpoch

  const params: Record<string, unknown> = { capabilities: CAPABILITIES }

  // A model is SESSION state. Only two things may name one on a create: an
  // explicit option (a caller naming a model means it) and a pick made on the
  // welcome screen for this very session ($pendingModel). Never $models —
  // that mirrors whatever session the picker last asked about, and seeding
  // from it made "New session" inherit the previous session's model. With
  // neither, the create names no model and the backend reads the global
  // default (default_provider + its default_model) into the session's own
  // config, which is what "New sessions start on X." promises.
  const pending = $pendingModel.get()
  const provider = options.provider ?? pending?.provider
  const model = options.model ?? pending?.model

  if (options.cwd !== undefined && options.cwd !== '') params.cwd = options.cwd
  if (options.createDir === true) params.create_dir = true
  if (options.worktree === true) params.worktree = true
  if (provider !== undefined && provider !== '') params.provider = provider
  if (model !== undefined && model !== '') params.model = model
  if (options.effort !== undefined && options.effort !== '') params.reasoning_effort = options.effort

  let result: SessionResumeResult

  try {
    result = await gateway().request<SessionResumeResult>('session.create', params)
  } catch (error) {
    // Only for the conversation that asked: after a navigation the reader
    // has moved on, and the dialog carries its own copy of the reason.
    if (epoch === sessionNavigationEpoch) {
      notice(`Could not start a session: ${errorText(error)}`, 'error')
      // A create that fails must not leave a "Loading session…" spinner over
      // an empty transcript: the composer is still usable, and the hero is
      // the honest place to land.
      $sessionLoading.set(false)
    }

    return { error: errorText(error) }
  }

  // The reader moved on while the backend was spawning (a row click during
  // a slow worktree create): the session is not the one on screen, so it is
  // not adopted — and not left running either.
  if (epoch !== sessionNavigationEpoch) {
    if (!isOnScreen(result)) letGoOfRuntime(result.session_id)

    return {}
  }

  releaseIdleRuntime()
  beginSessionNavigation()
  $transcript.set(emptyTranscript())
  $trajectory.set(emptyTrajectory())
  $detailsNodeId.set(null)
  $subagentView.set(null)
  $sessionTitle.set('')
  $storedSessionId.set(null)
  $sessionAttaching.set(false)
  $sessionLoading.set(false)
  adoptSession(result)
  await applyPendingApprovalMode()

  return $sessionId.get() === result.session_id ? { sessionId: result.session_id } : {}
}

export async function resumeSession(storedId: string, cwd?: string): Promise<void> {
  // Already on this conversation, or landing on it: a second click has
  // nothing to load and must not spawn anything. The row may name the
  // conversation (the stored id) or the runtime's own record.
  const onIt = storedId === $storedSessionId.get() || storedId === $sessionId.get()

  if (onIt && ($sessionId.get() !== null || attachInFlight !== null)) return

  await resumeSessionCore(storedId, cwd, false)
}

/**
 * Let go of the runtime this window is leaving, when it was only looked at.
 *
 * Every resume spawns a runtime, and a window that browsed twenty saved
 * sessions would otherwise leave twenty agents (threads, MCP servers) running
 * behind it. Only a session nothing was done in is released: one a prompt was
 * sent to stays up, with any loop or scheduled work it carries, as does one
 * mid-turn, holding an approval or a question, or with prompts queued. The
 * backend applies the same idle test on its own knowledge (`if_idle`), for a
 * runtime another window is driving. Nothing is lost either way: a runtime
 * that ran a turn saved it under its own id, and a row replays from there.
 * Nothing is awaited: the navigation must not wait on a teardown.
 */
function releaseIdleRuntime(): void {
  const previous = $sessionId.get()

  if (previous === null || sessionTouched) return

  const transcript = $transcript.get()

  if (
    transcript.running ||
    transcript.approval !== undefined ||
    transcript.question !== undefined ||
    $queue.get().length > 0
  ) {
    return
  }

  letGoOfRuntime(previous)
}

/**
 * Whether a stale reply names the conversation now on screen — by runtime, or
 * by the row it replays. The backend answers a later open of the same row
 * with the same runtime, and calls on the socket run in order, so a close
 * sent for the stale reply would land after that later open adopted it.
 */
function isOnScreen(result: SessionResumeResult): boolean {
  const row = result.stored_session_id ?? result.session_id
  const stored = $storedSessionId.get()

  // One runtime is reachable by two ids — its own record's row and the row
  // it replayed — and the click may have named either.
  return result.session_id === $sessionId.get() || result.session_id === stored || row === stored
}

/** A conditional close: the backend keeps the runtime if it is busy or held elsewhere. */
function letGoOfRuntime(sessionId: string): void {
  gateway()
    .request('session.close', { if_idle: true, session_id: sessionId })
    .catch(() => {
      /* a runtime nothing is waiting on; the backend reaps it either way */
    })
}

/** An older backend without the method: fall back to the one-call resume. */
function isMethodMissing(error: unknown): boolean {
  return errorText(error).includes('method not found')
}

export function readSessionHistory(id: string): Promise<SessionHistoryResult> {
  return gateway().request<SessionHistoryResult>('session.history', { session_id: id })
}

/** Put a stored transcript on screen: nodes, timings, title and session facts. */
function showStoredTranscript(stored: SessionHistoryResult | SessionResumeResult): void {
  if (stored.title !== undefined && stored.title !== '') $sessionTitle.set(stored.title)

  if (stored.info !== undefined) {
    $transcript.set({ ...$transcript.get(), info: { ...$transcript.get().info, ...stored.info } })

    if (stored.info.cwd !== undefined && stored.info.cwd !== '') $workspace.set(stored.info.cwd)
    if (stored.info.running === true && !$transcript.get().running) {
      $transcript.set(markTurnStarted($transcript.get()))
    }
  }

  if (stored.messages === undefined || stored.messages.length === 0) return

  $transcript.set({ ...$transcript.get(), nodes: hydrateStoredMessages(stored.messages) })
  // The same stored messages carry wall-clock timestamps, which is enough for
  // the Trajectory tab to show the run's shape and its tool timings instead
  // of "nothing recorded".
  $trajectory.set(hydrateStoredTrajectory(stored.messages))
}

/**
 * Open a saved session: the transcript first, the runtime behind it.
 *
 * Two round-trips on purpose, the way the reference opens a session. The
 * stored transcript is a file read (`session.history`) and lands in tens of
 * milliseconds; the runtime that will answer the next prompt has a provider,
 * a tool registry and a system prompt to build, and the reader should not
 * look at a spinner for that — they came to read. While it attaches, the
 * composer says so and a prompt sent meanwhile waits for it.
 *
 * `quiet` skips the failure notice, for a restore on boot where "could not
 * resume" would be about a session the reader never asked for.
 * @returns the backend's resume reply, carrying the stored messages, or null
 *   when the session could not be opened.
 */
async function resumeSessionCore(
  storedId: string,
  cwd: string | undefined,
  quiet: boolean,
): Promise<SessionResumeResult | null> {
  // The runtime this navigation leaves, and whether it was used: a click on
  // the other row of the same runtime (its own record vs the row it
  // replayed) gets that runtime back, and it must not come back as "only
  // looked at".
  const previousRuntime = $sessionId.get()
  const previousTouched = sessionTouched

  releaseIdleRuntime()
  beginSessionNavigation()

  const epoch = sessionNavigationEpoch

  $transcript.set(emptyTranscript())
  // Cleared while the replay is in flight; the stored messages rebuild it
  // below, timestamps included.
  $trajectory.set(emptyTrajectory())
  $detailsNodeId.set(null)
  $subagentView.set(null)
  $sessionTitle.set('')
  $sessionId.set(null)
  // The row is highlighted from the click, not from a reply: the sidebar
  // should not wait on anything to show which conversation was chosen.
  $storedSessionId.set(storedId)
  $sessionAttaching.set(false)
  $sessionLoading.set(true)

  const params: Record<string, unknown> = { capabilities: CAPABILITIES, session_id: storedId }

  if (cwd !== undefined && cwd !== '') params.cwd = cwd

  // 1. The stored transcript, cold.
  let history: SessionHistoryResult | null = null

  try {
    history = await readSessionHistory(storedId)
  } catch (error) {
    if (epoch !== sessionNavigationEpoch) return null

    if (!isMethodMissing(error)) {
      $sessionLoading.set(false)

      if (!quiet) notice(`Could not open that session: ${errorText(error)}`, 'error')

      return null
    }
  }

  if (epoch !== sessionNavigationEpoch) return null

  if (history !== null) {
    showStoredTranscript(history)
    $sessionLoading.set(false)
    // The attach need not carry the transcript again.
    params.omit_messages = true
  }

  // 2. The runtime, attached behind the transcript.
  $sessionAttaching.set(true)

  let attach: Promise<SessionResumeResult | null> | null = null

  attach = (async (): Promise<SessionResumeResult | null> => {
    try {
      const result = await gateway().request<SessionResumeResult>('session.resume', params)

      // Navigated on meanwhile: none of this belongs to the conversation now
      // on screen, and the runtime it attached is nobody's — let it go
      // (conditionally: another window may be driving it).
      if (epoch !== sessionNavigationEpoch) {
        if (!isOnScreen(result)) letGoOfRuntime(result.session_id)

        return null
      }

      adoptSession(result)

      if (result.session_id === previousRuntime && previousTouched) markSessionUsed()

      // A backend that answered with the transcript anyway (no cold read
      // happened, or it holds a fuller record) — that is the one to show.
      showStoredTranscript(result)

      return history === null
        ? result
        : { ...result, message_count: history.message_count, messages: history.messages }
    } catch (error) {
      if (epoch === sessionNavigationEpoch && !quiet) {
        notice(`Could not resume that session: ${errorText(error)}`, 'error')
      }

      return null
    } finally {
      if (epoch === sessionNavigationEpoch) {
        $sessionLoading.set(false)
        $sessionAttaching.set(false)
      }

      if (attachInFlight === attach) attachInFlight = null
    }
  })()

  attachInFlight = attach

  return attach
}

function adoptSession(result: SessionResumeResult): void {
  sessionTouched = false
  $sessionId.set(result.session_id)
  // The row the sidebar highlights: the one clicked, when it names the
  // runtime's own record (the fuller one) — the backend would otherwise
  // report the row that runtime replayed, and the highlight would jump.
  const clicked = $storedSessionId.get()
  const row = clicked !== null && clicked === result.session_id ? clicked : (result.stored_session_id ?? result.session_id)
  const draftSource = clicked ?? 'welcome'
  if (adoptDraft(draftSource, row, result.session_id)) notice('Draft restored. Attach files again after reconnecting the agent.')
  $storedSessionId.set(row)
  rememberSession({
    live: result.session_id,
    stored: row,
    ...(result.info?.cwd === undefined || result.info.cwd === '' ? {} : { cwd: result.info.cwd }),
  })
  // The welcome-screen pick was for the session that now exists — created
  // with it, or superseded by a resume. Left standing, it would ride every
  // LATER create too, which is the previous-session inheritance again.
  $pendingModel.set(null)

  if (result.info !== undefined) {
    $transcript.set({ ...$transcript.get(), info: { ...$transcript.get().info, ...result.info } })

    if (result.info.cwd !== undefined) $workspace.set(result.info.cwd)
    // A runtime handed back mid-turn: the composer locks and the rest of the
    // turn streams into this transcript, not under the next prompt.
    if (result.info.running === true && !$transcript.get().running) {
      $transcript.set(markTurnStarted($transcript.get()))
    }
  }

  void refreshProjects()
  void refreshUsage()
  // The catalog belongs to the session that just started, not to whatever was
  // read before it: a cross-provider fallback can land somewhere else
  // entirely. It is also the picker's only repair point — a `model.options`
  // that failed at boot would otherwise leave "No configured providers yet"
  // on screen for the life of the page.
  void refreshModels()
  // The effort ladder is a property of the model this session ended up on,
  // which is only known now — before a session there is nothing to ask.
  void refreshEffort()
}

/**
 * Re-run the last prompt: rewind the turn on the agent, drop it here, resubmit.
 *
 * `Edit` puts the prompt back in the composer but leaves the old turn in the
 * conversation, so sending it again APPENDS a second attempt the model then
 * reads as a follow-up. Retry replaces the turn instead, which is what asking
 * for a different answer to the same question actually means.
 *
 * The agent refuses to rewind during an active turn (it mutates the
 * conversation the worker is reading), so nothing is trimmed locally until the
 * backend confirms — otherwise a refused rewind would leave the client showing
 * a conversation the agent still has.
 */
export async function retryLastTurn(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null || rewindInFlight || delivery || $transcript.get().running) return

  const transcript = $transcript.get()
  const rewound = rewindLastTurn(transcript)
  if (!rewound) return

  const original = transcript.nodes.findLast(node => node.kind === 'user')
  if (original?.images?.length || original?.files?.length) {
    notice('Edit the prompt and reattach its files to run it again.')
    return
  }

  const attempt = { sessionId, epoch: sessionNavigationEpoch }
  const scope = $storedSessionId.get() ?? sessionId
  rewindInFlight = attempt
  try {
    const result = await gateway().request<{ error?: string; ok?: boolean }>(
      'session.rewind', { session_id: sessionId, turns: 1 },
    )
    if (rewindInFlight !== attempt || $sessionId.get() !== sessionId) return
    if (result.ok === false) throw new Error(result.error || 'Could not retry')

    $transcript.set(rewound.state)
    rewindInFlight = null
    if (await submitPrompt(rewound.prompt) === null && attempt.epoch === sessionNavigationEpoch) {
      if (!getDraft(scope).text) setDraftText(scope, rewound.prompt)
      else $queue.set([...$queue.get(), rewound.prompt])
    }
  } catch (error) {
    if (attempt.epoch === sessionNavigationEpoch) notice(errorText(error), 'error')
  } finally {
    if (rewindInFlight === attempt) rewindInFlight = null
  }
}

export async function interrupt(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    await gateway().request('session.interrupt', { session_id: sessionId })
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

export async function clearSession(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  const navigationEpoch = sessionNavigationEpoch
  const isStillCurrent = () =>
    sessionNavigationEpoch === navigationEpoch && $sessionId.get() === sessionId

  try {
    await gateway().request('session.clear', { session_id: sessionId })

    if (!isStillCurrent()) return

    clearDraftAttachments($storedSessionId.get() ?? sessionId)
    $transcript.set({ ...emptyTranscript(), info: $transcript.get().info })
    $trajectory.set(emptyTrajectory())
    $subagentView.set(null)
    notice('Conversation cleared.')
  } catch (error) {
    if (isStillCurrent()) notice(errorText(error), 'error')
  }
}

export async function renameSession(title: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null || title.trim() === '') return

  try {
    await gateway().request('session.title', { session_id: sessionId, title: title.trim() })
    $sessionTitle.set(title.trim())
    void refreshProjects()
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

/**
 * Push a pre-session approval-mode choice onto the session that just started.
 *
 * `session.create` takes provider/model/effort but not a permission mode, so
 * this is a second call rather than a spawn parameter — which also keeps the
 * backend's create contract unchanged.
 */
async function applyPendingApprovalMode(): Promise<void> {
  const pending = $pendingApprovalMode.get()

  if (pending === null) return

  await setApprovalMode(pending)
}

/* ── prompting ───────────────────────────────────────────────────────────── */

/**
 * Submit a prompt, creating the session on first use.
 *
 * A prompt typed while a turn is running is queued rather than rejected: the
 * agent takes one turn at a time, and silently dropping the draft is the one
 * outcome a user cannot recover from.
 */
export async function submitPrompt(text: string, spawn: SessionSpawnOptions = {}): Promise<string | null> {
  const trimmed = text.trim()
  if (!trimmed || rewindInFlight) return null
  const startingScope = $storedSessionId.get()
  const uploads = startingScope ? liveAttachments(trimmed, getDraft(startingScope).attachments) : []
  const uploadRuntime = startingScope ? getDraft(startingScope).runtimeId : undefined
  const waiting = attachInFlight
  if (waiting && (!(await waiting) || $storedSessionId.get() !== startingScope)) return null

  if ($sessionId.get() === null) {
    const stored = $storedSessionId.get()
    if (stored !== null) {
      if (!(await resumeSessionCore(stored, undefined, false))) return null
    } else if (!(await spawnSession(spawn)).sessionId) return null
  }

  const scope = $storedSessionId.get() ?? $sessionId.get()
  if (!scope || (uploads.length && uploadRuntime !== $sessionId.get())) return null
  if ($transcript.get().running) {
    $queue.set([...$queue.get(), trimmed])
    return scope
  }
  if (trimmed.startsWith('/')) return await runSlashCommand(trimmed) ? scope : null
  return await send(trimmed) ? scope : null
}

async function send(text: string, retried = false, display = text): Promise<boolean> {
  const sessionId = $sessionId.get()
  if (sessionId === null || delivery) return false
  const scope = $storedSessionId.get() ?? sessionId
  const pendingAttachments = getDraft(scope).attachments
  const live = liveAttachments(text, pendingAttachments)
  const images = live.flatMap(({ id, kind, name, url }) =>
    kind === 'image' && url !== undefined ? [{ name, placeholder: placeholderFor(id, 'image'), url }] : [],
  )
  const files = live.flatMap(({ id, kind, name, size }) =>
    kind === 'file' ? [{ name, placeholder: placeholderFor(id, 'file'), ...(size !== undefined && { size }) }] : [],
  )
  const epoch = sessionNavigationEpoch
  const attempt = { sessionId, events: [] as GatewayEvent[] }
  delivery = attempt
  try {
    const reply = await gateway().request<{ ok?: boolean; error?: string }>('prompt.submit', { session_id: sessionId, text })
    if (reply.ok === false) throw new Error(reply.error || 'Prompt was refused')
  } catch (error) {
    if (delivery !== attempt || $sessionId.get() !== sessionId) return false
    delivery = null
    if (!retried && isUnknownSession(error)) {
      $sessionId.set(null)
      const result = await resumeSessionCore(scope, undefined, false)
      // Attachment receipts belong to the original runtime. adoptDraft tells the reader to reattach.
      if (result && (!live.length || result.session_id === sessionId)) return send(text, true, display)
      return false
    }
    for (const event of attempt.events) {
      if (event.type !== 'message.start') handleEvent(event)
    }
    notice(errorText(error), 'error')
    return false
  } finally {
    if (delivery === attempt) delivery = null
  }
  clearDraftAttachments(scope, pendingAttachments)
  if (epoch === sessionNavigationEpoch && $sessionId.get() === sessionId) {
    $transcript.set(markTurnStarted(appendUserMessage($transcript.get(), display, images, files)))
    $trajectory.set(recordPrompt($trajectory.get(), display))
    markSessionUsed()
    notice('')
    for (const event of attempt.events) handleEvent(event)
  }
  return true
}

/** Add text to the live query without interrupting its tools or starting a turn. */
export async function steerPrompt(text: string, queueIndex?: number): Promise<boolean> {
  const sessionId = $sessionId.get()
  const storedSessionId = $storedSessionId.get()
  const epoch = sessionNavigationEpoch
  const trimmed = text.trim()
  const unavailable = steeringUnavailableReason(trimmed)
  if (unavailable !== null) {
    notice(unavailable, 'error')
    return false
  }
  if (sessionId === null || $steeringSession.get() !== null) return false
  if (queueIndex !== undefined && $queue.get()[queueIndex] !== text) return false

  const isCurrent = () => epoch === sessionNavigationEpoch && (
    $sessionId.get() === sessionId || (storedSessionId !== null && $storedSessionId.get() === storedSessionId)
  )
  $steeringSession.set(sessionId)
  let accepted = false
  try {
    if (!$transcript.get().running) {
      accepted = await send(trimmed)
    } else {
      const result = await gateway().request<SessionSteerResult>(
        'session.steer', { session_id: sessionId, text: trimmed },
      )
      if (!isCurrent()) return false
      if (result.status === 'queued') {
        accepted = true
        markSessionUsed()
        if ($transcript.get().running) notice(STEERING_NOTICE)
      } else if (result.reason === 'not_running') {
        // The turn finished between the click and the RPC. It is now safe
        // to submit normally; transport errors never take this retry path.
        accepted = await send(trimmed)
      } else {
        notice(result.error || 'Could not send to the active turn. Your message has been kept.', 'error')
      }
    }
    if (accepted && isCurrent() && queueIndex !== undefined) dequeue(queueIndex)
    return accepted
  } catch (error) {
    if (isCurrent()) notice(errorText(error), 'error')
    return false
  } finally {
    if (epoch === sessionNavigationEpoch && $steeringSession.get() === sessionId) {
      $steeringSession.set(null)
    }
    if (isCurrent()) {
      // A completion can arrive before the acknowledgement. Only drain
      // after removing the accepted entry, so it cannot be submitted twice.
      if (accepted && !$transcript.get().running) drainQueue()
    }
  }
}

export async function steerQueuedPrompt(index: number): Promise<boolean> {
  const text = $queue.get()[index]
  return text === undefined ? false : steerPrompt(text, index)
}

/** The backend's word for a runtime it no longer has. */
function isUnknownSession(error: unknown): boolean {
  return errorText(error).includes('unknown session')
}

function drainQueue(): void {
  if ($steeringSession.get() !== null) return
  const queued = $queue.get()

  if (queued.length === 0) return

  const [next, ...rest] = queued
  $queue.set(rest)

  const scope = $storedSessionId.get()
  if (next !== undefined) void send(next).then(accepted => {
    if (!accepted && $storedSessionId.get() === scope) $queue.set([next, ...$queue.get()])
  })
}

export function dequeue(index: number): void {
  $queue.set($queue.get().filter((_, i) => i !== index))
}

/**
 * A command is accepted when its output arrives or its expanded skill prompt is accepted.
 */
async function runSlashCommand(input: string): Promise<boolean> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return false

  try {
    const result = await gateway().request<SlashResult>('slash.exec', {
      session_id: sessionId,
      command: input.slice(1),
    })

    if ($sessionId.get() !== sessionId) return false
    if (result.type === 'skill') {
      // A skill expands to a prompt: submit the expansion as this turn, with
      // the command the user typed shown as the user bubble.
      return send(result.message, false, input)
    }

    $transcript.set(appendUserMessage($transcript.get(), input))
    markSessionUsed()
    notice(result.output)
    void refreshUsage()

    // Model / permission commands change session state the chrome reads.
    void refreshModels()
    void refreshEffort()

    return true
  } catch (error) {
    if ($sessionId.get() === sessionId) notice(errorText(error), 'error')
    return false
  }
}

/* ── approvals ───────────────────────────────────────────────────────────── */

export async function respondApproval(choice: ApprovalChoice): Promise<void> {
  markSessionUsed()
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  $transcript.set(clearApproval($transcript.get()))

  try {
    await gateway().request('approval.respond', { session_id: sessionId, choice })
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

/**
 * Answer or decline the parked AskUserQuestion.
 *
 * Keys are the question texts verbatim: that is what the tool filters its
 * answers on, so a re-derived label or an index would be silently dropped on
 * the far side.
 */
export async function respondQuestion(
  action: 'decline' | 'submit',
  answers: Record<string, string> = {},
): Promise<void> {
  markSessionUsed()
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  // Seat the composer back immediately. The agent is unblocked either way, and
  // leaving the takeover up until the round-trip returns reads as a hang.
  $transcript.set(clearQuestion($transcript.get()))

  try {
    await gateway().request('question.respond', { action, answers, session_id: sessionId })
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

// ── delegation control plane ────────────────────────────────────────────────

/**
 * Refresh the live-agent snapshot.
 *
 * Failures leave the last good snapshot in place rather than blanking the
 * panel: a dropped poll during a reconnect is not evidence that the agents
 * stopped, and flashing an empty list would say it was.
 */
export async function fetchDelegationStatus(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<DelegationStatusResult>('delegation.status', {
      session_id: sessionId,
    })

    $delegation.set(result ?? { active: [] })
  } catch {
    // Keep the previous snapshot; the panel shows its own staleness.
  }
}

/**
 * Stop or resume admission of new subagents.
 *
 * Sends the value it wants rather than asking the backend to flip, so two
 * clicks racing from two tabs converge on one state instead of toggling past
 * each other.
 */
export async function setDelegationPaused(paused: boolean): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<DelegationPauseResult>('delegation.pause', {
      paused,
      session_id: sessionId,
    })

    $delegation.set({ ...($delegation.get() ?? {}), paused: result?.paused ?? paused })
  } catch {
    notice('Could not change delegation state', 'error')
  }
}

/**
 * Abort one live subagent.
 *
 * Reports a miss rather than an interruption when the agent had already
 * finished — the panel can be a poll behind the truth.
 */
export async function interruptSubagent(subagentId: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<SubagentInterruptResult>('subagent.interrupt', {
      session_id: sessionId,
      subagent_id: subagentId,
    })

    if (result?.found !== true) {
      notice('That agent had already finished', 'info')
    }
  } catch {
    notice('Could not interrupt the agent', 'error')
  }

  await fetchDelegationStatus()
}

/** Show one subagent (a catalog entry's key) in the conversation column. */
export function openSubagent(key: string): void {
  $subagentView.set(key)
}

/** Back to the session the subagent belongs to. */
export function closeSubagent(): void {
  $subagentView.set(null)
}

/**
 * A subagent's own record, for the child view.
 *
 * `found: false` on any failure as well as on a genuine miss: the view has
 * the prompt and the report either way, and a banner over them would say
 * less than the rows it hides.
 */
export async function fetchSubagentTranscript(agentId: string): Promise<SubagentTranscriptResult> {
  const missing: SubagentTranscriptResult = { agent_id: agentId, found: false, messages: [] }

  if (agentId === '') return missing

  try {
    const result = await gateway().request<SubagentTranscriptResult>('subagent.transcript', {
      agent_id: agentId,
      session_id: $sessionId.get(),
    })

    return result.found === true ? result : missing
  } catch {
    return missing
  }
}

/** The session's plan text, for the plan-review takeover. */
export async function fetchPlan(): Promise<string> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return ''

  try {
    const result = await gateway().request<{ plan?: string }>('plan.get', {
      session_id: sessionId,
    })

    return result.plan ?? ''
  } catch {
    // The panel shows its empty state; the decision is still available.
    return ''
  }
}

/**
 * Approve the plan-mode exit, choosing what happens to the permission mode.
 *
 * The mode rides as an explicit `setMode` update rather than one of the ask's
 * suggestions, because ExitPlanMode's ask carries none — the dialog is
 * expected to compose it (`_exit_plan_mode_call`: "The dialog path already
 * applied its setMode via chosen_updates BEFORE this runs").
 */
export async function respondPlan(
  approval: 'auto' | 'manual' | 'reject',
): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  $transcript.set(clearApproval($transcript.get()))

  try {
    await gateway().request('approval.respond', {
      choice: approval === 'reject' ? 'deny' : 'allow',
      session_id: sessionId,
      ...(approval === 'reject' ? {} : { updates: updatesFor(approval) }),
    })
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

export async function setApprovalMode(mode: 'manual' | 'off' | 'smart'): Promise<void> {
  const sessionId = $sessionId.get()

  // No session to configure yet: hold the choice so the control is not a
  // switch that does nothing, and apply it when the session appears.
  if (sessionId === null) {
    $pendingApprovalMode.set(mode)

    return
  }

  $pendingApprovalMode.set(null)

  try {
    await gateway().request('config.set', {
      session_id: sessionId,
      key: 'approvals.mode',
      value: mode,
    })
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

/* ── workspace ───────────────────────────────────────────────────────────── */

/**
 * List one directory level for the workspace picker.
 *
 * Errors propagate: an unreadable directory must reach the picker as a message,
 * not as an empty folder the user would read as "nothing here".
 */
export async function listDirectory(path?: string): Promise<DirectoryListing> {
  return gateway().request<DirectoryListing>(
    'fs.list_directory',
    path === undefined ? {} : { path },
  )
}

/**
 * A failure the sidebar can render when the socket itself is the problem.
 *
 * The backend answers a refused read inside the result; a rejected *request* —
 * the socket down, the call timed out — has no code of its own, so it arrives
 * as the generic one and the reader sees the carrier's message rather than a
 * blank panel.
 */
function unavailable(error: unknown): { error: WorkspaceFileFailure; ok: false } {
  return {
    error: {
      code: 'workspace-file/unavailable',
      message: error instanceof Error ? error.message : String(error),
    },
    ok: false,
  }
}

/**
 * One page of a workspace file's lines, for the sidebar's text preview.
 *
 * `offset` is 1-based, and the page length is the backend's own cap: a file has
 * no bound and a page does, so the reader asks for the next one when it reaches
 * the end of the loaded text.
 *
 * The session is named, never the root: the backend derives the workspace these
 * reads are confined to, because a boundary the client can move is not one.
 */
export async function readWorkspaceFile(
  path: string,
  offset: number,
): Promise<WorkspaceFileResult<FilePage>> {
  try {
    return await gateway().request<WorkspaceFileResult<FilePage>>('fs.read_file', {
      offset,
      path,
      session_id: $sessionId.get(),
    })
  } catch (error) {
    return unavailable(error)
  }
}

/**
 * A whole workspace file as bytes: what the image, PDF and HTML previews need,
 * since a picture has no page to read it by.
 */
export async function readWorkspaceBytes(path: string): Promise<WorkspaceFileResult<FileBytes>> {
  try {
    return await gateway().request<WorkspaceFileResult<FileBytes>>('fs.read_bytes', {
      path,
      session_id: $sessionId.get(),
    })
  } catch (error) {
    return unavailable(error)
  }
}

/**
 * A file named relative to another — the stylesheet or script an HTML document
 * declares beside itself. The backend joins the document's directory, so the
 * client never names the asset by an absolute path.
 */
export async function readWorkspaceRelated(
  path: string,
  relativePath: string,
): Promise<WorkspaceFileResult<FileBytes>> {
  try {
    return await gateway().request<WorkspaceFileResult<FileBytes>>('fs.read_related', {
      path,
      relative_path: relativePath,
      session_id: $sessionId.get(),
    })
  } catch (error) {
    return unavailable(error)
  }
}

/** One directory level under the session's workspace root, for the file tree. */
export async function listWorkspaceDir(
  path?: string,
): Promise<WorkspaceFileResult<WorkspaceLevel>> {
  try {
    return await gateway().request<WorkspaceFileResult<WorkspaceLevel>>('fs.list_dir', {
      session_id: $sessionId.get(),
      ...(path === undefined ? {} : { path }),
    })
  } catch (error) {
    return unavailable(error)
  }
}

/**
 * Point the next session at `path`.
 *
 * A live session's working directory is fixed at spawn, so choosing a new
 * folder while one is running starts a new session there rather than silently
 * leaving the choice to take effect at some unclear later point.
 */
export async function chooseWorkspace(path: string): Promise<void> {
  $workspace.set(path)

  if ($sessionId.get() !== null) await createSession({ cwd: path })
}

/**
 * Workspace paths matching `query`, for the composer's @ mentions.
 *
 * Ranked server-side: that is the same fuzzy scorer the TUI's quick-open uses,
 * and a second implementation here would rank the same query differently on
 * two surfaces of the same app.
 */
export async function searchFiles(query: string, limit = 12): Promise<string[]> {
  try {
    const result = await gateway().request<FileSearchResult>('fs.search_files', {
      cwd: $workspace.get(),
      limit,
      query,
    })

    return result.files ?? []
  } catch {
    // The menu simply does not open; a failed lookup is not worth a banner
    // over a draft the user is still typing.
    return []
  }
}

/**
 * Send an image to the session; the reply's id becomes its `[Image #N]` chip.
 *
 * Returns null on any failure, having already said why — the composer has
 * nothing useful to do with the error beyond not inserting a chip for an image
 * that is not there.
 */
export async function attachImage(file: Blob, name: string): Promise<number | null> {
  const sessionId = $sessionId.get()
  const navigationEpoch = sessionNavigationEpoch

  if (sessionId === null) {
    notice('Start a session before attaching an image.', 'error')

    return null
  }

  try {
    const url = await blobToDataUrl(file)
    if (sessionNavigationEpoch !== navigationEpoch || $sessionId.get() !== sessionId) return null
    const data = url.slice(url.indexOf(',') + 1)
    const result = await gateway().request<{ attached?: boolean; error?: string; id?: number }>(
      'image.attach',
      { data, name, session_id: sessionId },
    )

    if (sessionNavigationEpoch !== navigationEpoch || $sessionId.get() !== sessionId) return null

    if (result.attached !== true || typeof result.id !== 'number') {
      notice(result.error ?? 'Could not attach that image', 'error')

      return null
    }

    const attachment: Attachment = { id: result.id, kind: 'image', name, url }
    addDraftAttachment($storedSessionId.get() ?? sessionId, attachment, sessionId)
    markSessionUsed()
    return result.id
  } catch (error) {
    notice(errorText(error), 'error')

    return null
  }
}

/**
 * Send a file of any type to the session; the reply's id becomes its `[File #N]` chip.
 *
 * The bytes go over the socket as base64 and the backend keeps them under
 * the file's own name in the session's artifact directory; at submit the
 * agent inlines a text file's contents, or points the model at the saved
 * path for a PDF, an archive, a spreadsheet. Sized here before the upload:
 * pushing a file the backend would refuse, and losing the socket to an
 * oversize frame on the way, is worse than saying so first.
 */
export async function attachFile(file: Blob, name: string): Promise<{ id: number; name: string } | null> {
  const sessionId = $sessionId.get()
  const navigationEpoch = sessionNavigationEpoch

  if (sessionId === null) {
    notice('Start a session before attaching a file.', 'error')

    return null
  }

  if (file.size > MAX_FILE_BYTES) {
    notice(`${name} is ${formatBytes(file.size)}; files up to ${formatBytes(MAX_FILE_BYTES)} can be attached.`, 'error')

    return null
  }

  try {
    const url = await blobToDataUrl(file)
    if (sessionNavigationEpoch !== navigationEpoch || $sessionId.get() !== sessionId) return null
    const data = url.slice(url.indexOf(',') + 1)
    const result = await gateway().request<{ attached?: boolean; error?: string; id?: number; name?: string }>(
      'file.attach',
      { data, name, session_id: sessionId },
    )

    if (sessionNavigationEpoch !== navigationEpoch || $sessionId.get() !== sessionId) return null

    if (result.attached !== true || typeof result.id !== 'number') {
      notice(result.error ?? 'Could not attach that file', 'error')

      return null
    }

    // The name the backend kept — sanitised — is the one every surface
    // shows, so the composer's card, the sent row and a reopened one agree.
    const accepted = result.name ?? name
    const attachment: Attachment = { id: result.id, kind: 'file', name: accepted, size: file.size }
    addDraftAttachment($storedSessionId.get() ?? sessionId, attachment, sessionId)
    markSessionUsed()
    return { id: result.id, name: accepted }
  } catch (error) {
    notice(errorText(error), 'error')

    return null
  }
}

/** A durable preview URL, also used to supply the backend's bare base64. */
async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()

    reader.onerror = () => {
      reject(new Error('could not read the file'))
    }
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(result)
    }
    reader.readAsDataURL(blob)
  })
}

/* ── general settings ────────────────────────────────────────────────────── */

export async function refreshGeneralSettings(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) {
    $generalSettings.set({})

    return
  }

  try {
    $generalSettings.set(
      await gateway().request<GeneralSettingsResult>('settings.general', {
        session_id: sessionId,
      }),
    )
  } catch {
    // The section renders its needs-a-session state; nothing to shout about.
    $generalSettings.set({})
  }
}

export async function setOutputStyle(style: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<{ error?: string; ok?: boolean }>(
      'settings.set_output_style',
      { session_id: sessionId, style },
    )

    // The agent refuses mid-turn and rejects unknown names; its wording is
    // the useful part, so it is shown rather than summarized.
    if (result.ok === false) notice(result.error === undefined || result.error === '' ? 'Could not change the output style' : result.error, 'error')
    else notice(`Output style: ${style}`)
  } catch (error) {
    notice(errorText(error), 'error')
  }

  await refreshGeneralSettings()
}

/**
 * Flip the end-of-turn recap.
 *
 * The write is a GLOBAL preference (the TUI's /recap), but a project or local
 * settings override wins at merge — the agent answers with the EFFECTIVE
 * post-write state and says why when they disagree, so its `note` is shown
 * rather than pretending the flip took.
 */
export async function setRecap(enabled: boolean): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<{
      error?: string
      note?: string
      ok?: boolean
      value?: string
    }>('settings.set_recap', { session_id: sessionId, value: enabled ? 'on' : 'off' })

    if (result.ok === false) {
      notice(result.error === undefined || result.error === '' ? 'Could not change the recap setting' : result.error, 'error')
    } else if (result.note !== undefined && result.note !== '') {
      notice(`Recap ${result.value ?? (enabled ? 'on' : 'off')} — ${result.note}`)
    } else {
      notice(`Recap ${result.value ?? (enabled ? 'on' : 'off')}.`)
    }
  } catch (error) {
    notice(errorText(error), 'error')
  }

  await refreshGeneralSettings()
}

export async function setResponseLanguage(language: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const result = await gateway().request<{ language?: string; ok?: boolean }>(
      'settings.set_language',
      { language, session_id: sessionId },
    )

    if (result.ok === false) notice('Could not set the language', 'error')
    else notice(language.trim() === '' ? 'Response language cleared.' : `Responses in ${language}.`)
  } catch (error) {
    notice(errorText(error), 'error')
  }

  await refreshGeneralSettings()
}

/* ── providers (settings) ────────────────────────────────────────────────── */

export async function refreshProviders(): Promise<void> {
  const sessionId = $sessionId.get()

  try {
    $providers.set(
      await gateway().request<ProviderListResult>(
        'provider.list',
        sessionId === null ? {} : { session_id: sessionId },
      ),
    )
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

/**
 * Store an API key for a provider.
 *
 * The key goes one way. Nothing echoes it back — the reply is the provider's
 * refreshed catalog row, which reports `authenticated` and never the secret —
 * so the caller can clear its field the moment this returns.
 */
export async function saveProviderKey(slug: string, apiKey: string): Promise<boolean> {
  const sessionId = $sessionId.get()

  if (sessionId === null) {
    notice('Start a session before changing providers.', 'error')

    return false
  }

  try {
    const result = await gateway().request<ProviderMutationResult>('provider.save_key', {
      api_key: apiKey,
      session_id: sessionId,
      slug,
    })

    if (result.ok === false) {
      notice(result.error === undefined || result.error === '' ? 'Could not save that key' : result.error, 'error')

      return false
    }

    notice(`Saved the ${slug} key.`)
    await refreshProviders()
    await refreshModels()

    return true
  } catch (error) {
    notice(errorText(error), 'error')

    return false
  }
}

/**
 * Persist `default_provider` — what new sessions start on.
 *
 * No session required: changing the default is exactly what someone does when
 * the current default cannot even start one. A live session keeps its
 * provider; the refreshes below re-seat the settings badge and, when no
 * session exists, the composer's picker — which is what makes the NEXT
 * `session.create` actually ride the new default instead of the stale
 * pre-seeded selection.
 */
export async function setDefaultProvider(slug: string): Promise<void> {
  let applied = slug
  let model = ''

  try {
    const result = await gateway().request<{
      default?: string
      error?: string
      model?: string
      ok?: boolean
    }>('provider.set_default', { slug })

    if (result.ok === false) {
      notice(result.error === undefined || result.error === '' ? 'Could not set the default provider' : result.error, 'error')

      return
    }

    applied = result.default ?? slug
    model = result.model ?? ''
  } catch (error) {
    notice(errorText(error), 'error')

    return
  }

  // Move an UNUSED session onto the new default. "New session" creates its
  // session eagerly, so the welcome screen usually has one already — and a
  // live session's model outranks the catalog on the composer chip, so
  // without this the chip keeps naming the provider just replaced, directly
  // under a notice announcing the new one, and the next prompt runs on the
  // old provider.
  //
  // The test is only "nothing has happened in it yet": no messages, no turn
  // in flight. An earlier version also required the session to be running the
  // OUTGOING default, on the theory that anything else was a deliberate pick
  // worth preserving — but that read state this action cannot rely on
  // (`$providers.default` and `info.provider` are populated by different
  // round-trips at different times), so in the field it silently evaluated
  // false and the chip stayed wrong. A session with nothing in it has nothing
  // to preserve, and the user just said which provider they want.
  const transcript = $transcript.get()
  const unused =
    $sessionId.get() !== null && transcript.nodes.length === 0 && !transcript.running

  const switched = unused && model !== '' ? await setModel(model, applied) : true

  await refreshProviders()
  await refreshModels()

  // Only over a SUCCESSFUL switch: a refusal leaves its own message, and
  // announcing the new default over it would hide that this session is still
  // on the old one.
  if (switched) notice(`New sessions start on ${applied}.`)
}

/**
 * Clear a provider's stored credentials.
 *
 * The agent refuses the provider this session is running on, and says so when
 * the key lives in the shell environment where nothing here can remove it.
 * Both come back as their own message rather than a generic failure.
 */
export async function disconnectProvider(slug: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) {
    notice('Start a session before changing providers.', 'error')

    return
  }

  try {
    const result = await gateway().request<ProviderMutationResult>('provider.disconnect', {
      session_id: sessionId,
      slug,
    })

    if (result.ok === false) {
      notice(result.error === undefined || result.error === '' ? 'Could not disconnect' : result.error, 'error')

      return
    }

    notice(result.message === undefined || result.message === '' ? `Disconnected ${slug}.` : result.message)
    await refreshProviders()
    await refreshModels()
  } catch (error) {
    notice(errorText(error), 'error')
  }
}

/* ── model + catalogs ────────────────────────────────────────────────────── */

export async function refreshModels(): Promise<void> {
  try {
    const sessionId = $sessionId.get()
    const result = await gateway().request<ModelOptionsResult>(
      'model.options',
      sessionId === null ? {} : { session_id: sessionId },
    )

    $models.set(result)
  } catch {
    /* the picker degrades to the session's own model chip */
  }
}

/**
 * Re-read the effort ladder for whatever model the session is on.
 *
 * Called after every model switch, not once at boot: the ladder belongs to the
 * model, so a model with no effort parameter must take the chip away rather
 * than leave the previous model's levels on screen.
 */
export async function refreshEffort(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) {
    // Nothing to ask and nowhere to apply a choice — say so rather than
    // offering a control that would silently do nothing.
    $effort.set({ supported: false })

    return
  }

  try {
    $effort.set(
      await gateway().request<EffortOptionsResult>('effort.options', { session_id: sessionId }),
    )
  } catch {
    // Losing the ladder hides the chip; it does not disturb the session.
    $effort.set({ supported: false })
  }
}

export async function setEffort(effort: string): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  // Optimistic: the menu should mark the new level immediately, and the
  // refresh below replaces this with whatever the session really took.
  $effort.set({ ...$effort.get(), current: effort })

  try {
    const result = await gateway().request<ConfigSetResult>('config.set', {
      key: 'effort',
      session_id: sessionId,
      value: effort,
    })

    if (result.ok === false) notice(result.error ?? 'Could not change effort', 'error')
    else notice(effortChangeNotice(result.value ?? effort, result.persisted))
  } catch (error) {
    notice(errorText(error), 'error')
  }

  await refreshEffort()
}

/** What `config.set` answers for a model or effort write. */
interface ConfigSetResult {
  error?: string
  ok?: boolean
  /**
   * Whether the pick was also saved as the default for new sessions. The
   * gateway echoes it only when the agent said, so an older backend that
   * never did reads as "unknown" — and the notice then claims neither.
   */
  persisted?: boolean
  value?: string
}

/**
 * The notice for a completed model switch, worded on the backend's verdict:
 * a pick is written to the user's settings as the default for new sessions —
 * the TUI's and the desktop's too, which read the same file — so the chip has
 * to say so, and must not say so over a switch the transport could not save.
 */
export function modelSwitchNotice(model: string, persisted?: boolean): string {
  if (persisted === true) return `Set model to ${model} and saved as your default for new sessions`

  if (persisted === false) return `Set model to ${model} for this session`

  return `Model: ${model}`
}

/** Same three-way wording for an effort change; `level` is the rung as the chip spells it. */
export function effortChangeNotice(level: string, persisted?: boolean): string {
  if (persisted === true) return `Set effort level to ${level} and saved as your default for new sessions`

  if (persisted === false) return `Set effort level to ${level} for this session`

  return `Effort: ${level}`
}

/** Switch the session's model; false when the agent refused it. */
export async function setModel(model: string, provider?: string): Promise<boolean> {
  const sessionId = $sessionId.get()

  if (sessionId === null) {
    // No live session yet: hold the pick for the session it is FOR. Not in
    // $models — that is the catalog, and a selection written there outlives
    // its session and leaks into later creates.
    $pendingModel.set({ model, ...(provider === undefined ? {} : { provider }) })

    return true
  }

  // No scope flag: the gateway saves the pick as the default for new sessions
  // and reports `persisted`, which is what the notice is worded on.
  const value = provider === undefined ? model : `${model} --provider ${provider}`
  let ok = true

  try {
    const result = await gateway().request<ConfigSetResult>('config.set', {
      session_id: sessionId,
      key: 'model',
      value,
    })

    if (result.ok === false) {
      ok = false
      notice(result.error ?? 'Could not switch model', 'error')
    } else notice(modelSwitchNotice(result.value ?? model, result.persisted))
  } catch (error) {
    ok = false
    notice(errorText(error), 'error')
  }

  await refreshModels()
  // The ladder belongs to the model, so a switch can add, change or remove it.
  await refreshEffort()

  return ok
}

export async function refreshCommands(): Promise<void> {
  try {
    const sessionId = $sessionId.get()
    const catalog = await gateway().request<CommandsCatalogResult>(
      'commands.catalog',
      sessionId === null ? {} : { session_id: sessionId },
    )

    const hints = catalog.hints ?? {}
    const skills = catalog.skills ?? {}
    const entries: CommandEntry[] = (catalog.pairs ?? []).map(([name, description]) => ({
      description,
      hint: hints[name],
      name,
      origin: skills[name]?.origin,
    }))

    $commands.set(entries)
  } catch {
    /* the popover simply has nothing to offer */
  }
}

export async function refreshProjects(): Promise<void> {
  if ($projectsLoading.get()) return

  $projectsLoading.set(true)

  try {
    const tree = await gateway().request<ProjectsTreeResult>('projects.tree', { preview_limit: 5 })

    $projects.set(tree.projects ?? [])
  } catch {
    /* keep whatever the sidebar last showed */
  } finally {
    $projectsLoading.set(false)
  }
}

export async function refreshUsage(): Promise<void> {
  const sessionId = $sessionId.get()

  if (sessionId === null) return

  try {
    const usage = await gateway().request<ContextUsageResult>('session.usage', {
      session_id: sessionId,
    })

    $contextUsage.set(usage)
  } catch {
    /* the meter hides itself when it has no reading */
  }
}
