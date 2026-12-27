import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { AskUserQuestionAnswer, AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { type AgentIdentity, type Inkbox, InkboxAPIError } from '@inkbox/sdk'
import {
  type ConnectOptions,
  connect,
  type InkboxWebSocket,
  type TunnelListener,
} from '@inkbox/sdk/tunnels/connect'
import { AgentManager, SubmissionDeferred, TurnCancelledError } from './agent-manager.js'
import { renderChannelEvent, resolveChannelInstruction } from './channel-instructions.js'
import type { ResolvedConfig } from './config.js'
import { type ConversationRuntime, InvalidConversation, persistentTurn, refreshTurn } from './conversation.js'
import {
  AlreadySubmitted,
  type ConversationInput,
  conversationEvent,
  NativeConversationRuntime,
} from './conversation-runtime.js'
import { toIMessagePlainText } from './imessage.js'
import {
  INBOUND_FILES_SWEEP_MS,
  INBOUND_MAX_CONCURRENT_SCRIPTS,
  INBOUND_MAX_PENDING_BYTES,
  INBOUND_MAX_PENDING_EVENTS,
  INBOUND_RELOAD_DELAY_MS,
  INBOUND_REPORT_ERROR_MAX_CHARS,
  INBOUND_RETRY_DELAYS_MS,
  INBOUND_TURN_TIMEOUT_MS,
  type InboundEvent,
  InboundStore,
  inboundBodyBytes,
  inboundRoutedEvent,
  inboundSize,
  type PendingInbound,
  parseInbound,
  runInboundScript,
  scriptInput,
  sweepInboundFiles,
  writeInboundFiles,
} from './inbound.js'
import { type ModelFailureCode, ModelTurnError } from './model-failure.js'
import { PendingPrompts, type ReplyAuthor } from './pending.js'
import {
  authenticateCallWebSocket,
  awaitRealtimeReady,
  connectOpenAIRealtime,
  loadCallMeta,
  runRealtimeBridge,
  type TranscriptTurn,
} from './realtime.js'
import { type ReplyTarget, type RoutedEvent, routeForAddress, routeSlack, routeWebhook } from './routing.js'
import type { InkboxRuntime } from './runtime.js'
import {
  isSlackEvent,
  ownSlackConnection,
  parseSlack,
  prepareSlackReply,
  reconcileSlackSubscription,
  retryableRead,
  SlackConnectionDenied,
  sendSlackReply,
  slackControlText,
} from './slack.js'
import { type PendingConversation, StateStore } from './state.js'
import { replyState } from './terminal-reply.js'
import {
  pollVoiceNote,
  TRANSCRIPTION_FINISHED,
  transcriptionEventUnsupported,
  VoiceNoteInbox,
  VoiceNoteNotAdmitted,
} from './voice-notes.js'
import { authenticateWebhook } from './webhook-providers.js'

interface Queue {
  preparing?: PendingConversation | undefined
  buffered: (RoutedEvent | PendingConversation)[]
  timer: ReturnType<typeof setTimeout> | undefined
  active:
    | {
        events: RoutedEvent[]
        target: ReplyTarget
        phase: 'generating' | 'finishing'
        /** The Slack participant whose message started the turn. */
        author?: ReplyAuthor
        abort: AbortController
      }
    | undefined
}

interface TypingPulse {
  deadline: number
  timer?: ReturnType<typeof setTimeout>
}

export const IMESSAGE_TYPING_REFRESH_MS = 40_000
export const IMESSAGE_TYPING_MAX_MS = 600_000
export const A2A_RUN_FAILED_REASON = 'The agent run failed before producing a result.'

const EVENT_TYPES = {
  email: ['message.received', 'message.sent', 'message.delivered', 'message.bounced', 'message.failed'],
  sms: ['text.received', 'text.sent', 'text.delivered', 'text.delivery_failed', 'text.delivery_unconfirmed'],
  imessage: [
    'imessage.received',
    'imessage.reaction_received',
    'imessage.sent',
    'imessage.delivered',
    'imessage.delivery_failed',
  ],
  whatsapp: ['whatsapp.received'],
  call: ['call.ended'],
  a2a: ['a2a.task.created', 'a2a.task.message', 'a2a.task.canceled', 'a2a.sent_task.updated'],
} as const

export type SlackStatus = 'disabled' | 'connected' | 'not connected' | 'unverified'

export interface GatewayStatus {
  ready: boolean
  publicUrl?: string
  connected: boolean
  identity: string
  slack: SlackStatus
  startedAt: string
  pid: number
  updatedAt: string
}

export class Gateway {
  readonly state: StateStore
  readonly agents: AgentManager
  private listener: TunnelListener | undefined
  private tunnelTask: Promise<void> | undefined
  private identity: AgentIdentity | undefined
  private client: Inkbox | undefined
  private signingKey: string | undefined
  private githubWebhookSecret: string | undefined
  conversationRuntime?: ConversationRuntime
  private readonly conversationTurns = new Set<string>()
  private closing = false
  private voiceNotes: VoiceNoteInbox | undefined
  private slackConnection: Exclude<SlackStatus, 'disabled'> = 'unverified'
  private readonly queues = new Map<string, Queue>()
  private readonly latestTargets = new Map<string, ReplyTarget>()
  private readonly prompts = new PendingPrompts()
  private readonly inflight = new Set<Promise<void>>()
  private readonly activeDeliveries = new Set<string>()
  private readonly deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly typingPulses = new Map<string, TypingPulse>()
  private readonly inboundStore: InboundStore
  private readonly inboundFiles: string
  private readonly inbound = new Map<string, PendingInbound>()
  private readonly inboundTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly inboundLanes = new Map<string, Promise<void>>()
  private readonly inboundPersisting = new Map<string, Promise<void>>()
  private readonly inboundTurns = new Set<AbortController>()
  private readonly scriptWaiters: (() => void)[] = []
  private scriptsRunning = 0
  private inboundReload: ReturnType<typeof setTimeout> | undefined
  private inboundSweep: ReturnType<typeof setInterval> | undefined
  // Local delivery: the host hands verified requests to handleRequest; no tunnel or public URL.
  private readonly localDelivery = process.env.INKBOX_DELIVERY_MODE?.trim().toLowerCase() === 'local'
  private readonly startedAt = new Date().toISOString()
  /** Set by a host that acknowledges deliveries itself after `inboundAdmits`; an acknowledged one is never refused. */
  externalAdmission = false

  constructor(
    private readonly ctx: Context,
    private readonly runtime: InkboxRuntime,
    private readonly config: ResolvedConfig,
    private readonly log: Pick<Console, 'info' | 'warn' | 'error'> = console,
  ) {
    this.state = new StateStore(join(config.stateDir, 'gateway-state.json'))
    this.inboundStore = new InboundStore(join(config.stateDir, 'inbound'))
    // In the home directory so a sandboxed agent can read it even when the state directory is elsewhere.
    this.inboundFiles = join(homedir(), '.inkbox', 'inbound', 'events')
    this.agents = new AgentManager(ctx, config, this.state)
  }

  /** Register the host's native adapter once, before enabling conversation delivery. */
  registerConversationAdapter(provider: string, adapter: LlmAdapter) {
    if (this.conversationRuntime || !this.ctx.get('sessionPersistence'))
      throw new Error('Conversation registration unavailable')
    const runtime = new NativeConversationRuntime(
      this.ctx,
      this.agents,
      this.state,
      this.config,
      provider,
      async (event, input) => {
        const queue = this.queues.get(event.routeKey) ?? { buffered: [], timer: undefined, active: undefined }
        if (queue.preparing) {
          if (event.eventId !== queue.preparing.eventId || queue.buffered[0] !== queue.preparing)
            throw new Error('Conversation route changed')
          queue.buffered[0] = event
        } else {
          if (queue.active || queue.buffered.length) throw new Error('Conversation route busy')
          this.queues.set(event.routeKey, queue)
          queue.buffered.push(event)
        }
        this.latestTargets.set(event.routeKey, event.target)
        await this.runBatch(event.routeKey, queue, input)
      },
    )
    const unregister = this.ctx.llm.registerAdapter([provider], runtime.adapter(adapter))
    this.conversationRuntime = runtime
    return () => {
      if (this.conversationRuntime === runtime) delete this.conversationRuntime
      unregister()
    }
  }

  async initialize(): Promise<void> {
    await this.state.initialize()
    await mkdir(this.config.stateDir, { recursive: true, mode: 0o700 })
    await this.loadInbound(false)
    await sweepInboundFiles(this.inboundFiles)
    this.inboundSweep ??= setInterval(() => void sweepInboundFiles(this.inboundFiles), INBOUND_FILES_SWEEP_MS)
    this.inboundSweep.unref?.()
    this.client = await this.runtime.getClient()
    this.identity = await this.runtime.getIdentity()
    this.signingKey = await this.runtime.resolveSigningKey()
    if (this.config.externalEvents) {
      this.githubWebhookSecret = (
        await this.ctx.credentials.resolve(credentialRef(this.config.githubWebhookSecretRef))
      )?.value
    }
  }

  async start(): Promise<void> {
    await this.initialize()
    if (!this.client || !this.identity) throw new Error('Gateway identity is unavailable')
    if (this.localDelivery) {
      if (this.signingKey === undefined) throw new Error('Webhook signing key is unavailable')
      this.resumeDeliveries()
      this.voiceNoteInbox().recover()
      await this.checkSlack()
      await this.writeStatus(true)
      return
    }
    let connectedResolve: (() => void) | undefined
    const connected = new Promise<void>((resolve) => {
      connectedResolve = resolve
    })
    const tunnelStateDir = join(this.config.stateDir, 'tunnel')
    const connectOptions: ConnectOptions = {
      name: this.identity.agentHandle,
      stateDir: tunnelStateDir,
      installSignalHandlers: false,
      handler: (request) => this.handleRequest(request),
      wsHandler: (ws) => this.handleWebSocket(ws),
      onStatus: (status) => {
        this.log.info(`[inkbox] tunnel ${status}`)
        if (status === 'connected') connectedResolve?.()
      },
    }
    try {
      this.listener = await connect(this.client, connectOptions)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TunnelRemoved') throw error
      this.log.warn('[inkbox] cached tunnel was removed; rebuilding local tunnel state')
      await rm(tunnelStateDir, { recursive: true, force: true })
      this.listener = await connect(this.client, connectOptions)
    }
    this.tunnelTask = this.listener.wait()
    await Promise.race([
      connected,
      this.tunnelTask.then(() => {
        throw new Error('Inkbox tunnel closed before becoming ready')
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('Timed out connecting the Inkbox tunnel')), 30_000),
      ),
    ])
    await this.reconcileSubscriptions(this.listener.publicUrl)
    this.signingKey = await this.runtime.resolveSigningKey()
    if (this.signingKey === undefined) {
      throw new Error(
        'A webhook signing key already exists but is not available to this profile. Run setup to configure it; it will not be rotated automatically.',
      )
    }
    this.resumeDeliveries()
    this.voiceNoteInbox().recover()
    await this.checkSlack()
    await this.writeStatus(true)
    void this.tunnelTask.catch((error) => {
      if (!this.closing) this.log.error('[inkbox] tunnel stopped unexpectedly', error)
    })
  }

  async handleRequest(request: Request): Promise<Response> {
    const arrival = this.prompts.arrival()
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json(this.status(), {
        status: this.localDelivery || this.listener?.isConnected ? 200 : 503,
      })
    }
    if (request.method !== 'POST' || url.pathname !== '/webhook')
      return new Response('Not found', { status: 404 })
    const body = await request.arrayBuffer()
    if (body.byteLength > 2 * 1024 * 1024) return new Response('Payload too large', { status: 413 })
    const payload = Buffer.from(body)
    const authenticated = authenticateWebhook(payload, request.headers, request.url, {
      ...(this.signingKey ? { inkbox: this.signingKey } : {}),
      ...(this.githubWebhookSecret ? { github: this.githubWebhookSecret } : {}),
      externalEvents: this.config.externalEvents,
    })
    if (authenticated.outcome === 'invalid') return new Response(authenticated.detail, { status: 401 })
    if (authenticated.outcome === 'unavailable') return new Response(authenticated.detail, { status: 503 })
    if (authenticated.outcome === 'ignored') return new Response(authenticated.detail, { status: 202 })
    const delivery = authenticated.payload.hosted_delivery
    if (delivery && typeof delivery === 'object' && 'conversation' in delivery) {
      if (authenticated.source !== 'inkbox') return new Response('Invalid delivery source', { status: 401 })
      if (!this.conversationRuntime) return new Response('Conversation support unavailable', { status: 503 })
      // Validate the native route before a hosted inbox can acknowledge this delivery.
      if (this.conversationRuntime instanceof NativeConversationRuntime) {
        try {
          const turn = await persistentTurn(
            authenticated.payload,
            this.identity?.id,
            process.env.INKBOX_HOSTED_ACTIVATION_ID,
          )
          if (!this.nativeConversationEvent(turn))
            return new Response('Conversation channel unavailable', { status: 409 })
        } catch (error) {
          return new Response('Conversation unavailable', {
            status: error instanceof InvalidConversation ? 409 : 503,
          })
        }
      }
    }
    // Refused before any host admission: retrying a malformed event cannot succeed.
    if (
      authenticated.source === 'inkbox' &&
      this.localDelivery &&
      authenticated.payload.event_type === 'inbound.received' &&
      parseInbound(authenticated.payload) === undefined
    )
      return new Response('Invalid inbound event', { status: 400 })
    return this.dispatchVerified(authenticated.payload, authenticated.source, false, arrival)
  }

  async dispatchVerified(
    payload: Record<string, unknown>,
    source: 'inkbox' | 'github',
    resolvedVoiceNote = false,
    /** When the message arrived, taken before any await; it decides which prompt it can answer. */
    arrival = this.prompts.arrival(),
  ): Promise<Response> {
    if (this.closing) {
      if (resolvedVoiceNote) throw new VoiceNoteNotAdmitted('Gateway is stopping')
      return new Response('Gateway is stopping', { status: 503 })
    }
    const delivery = payload.hosted_delivery
    if (delivery !== undefined) {
      if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery))
        return new Response('Invalid delivery', { status: 409 })
      if ('conversation' in delivery) {
        if (source !== 'inkbox') return new Response('Invalid delivery source', { status: 401 })
        return this.dispatchConversation(payload, arrival)
      }
    }
    if (payload.event_type === 'inbound.received')
      return source === 'inkbox' && this.localDelivery
        ? this.acceptInbound(payload)
        : new Response('Ignored', { status: 202 })
    // Disabled Slack is acknowledged without waiting on a transcript.
    const slack = isSlackEvent(payload.event_type)
    if (slack && (source !== 'inkbox' || !this.config.slackEnabled))
      return new Response('Ignored', { status: 202 })
    if (source === 'inkbox' && !resolvedVoiceNote && (await this.voiceNoteInbox().accept(payload)))
      return new Response('Accepted', { status: 202 })
    const callId = endedCallId(payload)
    if (callId && !(await this.claimCallReconciliation(callId)))
      return new Response('Duplicate', { status: 200 })
    // Slack reads happen before admission; a temporary failure leaves the message unadmitted.
    const slackRouted = slack ? await this.routeSlackEvent(payload) : undefined
    if (slackRouted === 'stopped') return new Response('Accepted', { status: 202 })
    if (slack && slackRouted === undefined) return new Response('Ignored', { status: 202 })
    let routed: RoutedEvent | undefined
    try {
      routed =
        slackRouted ??
        routeWebhook(
          payload,
          this.state.snapshot().routingKey,
          source !== 'inkbox' || this.config.externalEvents,
        )
      if (routed === undefined) return new Response('Ignored', { status: 202 })
      const { eventId } = routed
      // One Slack message can arrive under several envelopes; its retained message ID identifies it.
      const marker = routed.channel === 'slack' ? `slack-message:${routed.messageId ?? eventId}` : undefined
      const accepted = await this.state.mutate((state) => {
        if (state.seen[eventId] !== undefined) return false
        if (marker !== undefined && state.seen[marker] !== undefined) {
          state.replied[eventId] ??= Date.now()
          return false
        }
        const now = Date.now()
        state.seen[eventId] = now
        if (marker !== undefined) state.seen[marker] = now
        return true
      })
      if (!accepted) return new Response('Duplicate', { status: 200 })
    } catch (error) {
      // A lock can fail to release after the reservation committed. Never
      // replay a reserved event or an exception from the host handoff below.
      if (resolvedVoiceNote && (!routed || this.state.snapshot().seen[routed.eventId] === undefined))
        throw new VoiceNoteNotAdmitted('Voice note could not be reserved', { cause: error })
      throw error
    }
    await this.accept(routed, arrival)
    return new Response('Accepted', { status: 202 })
  }

  private nativeConversationEvent(turn: Awaited<ReturnType<typeof persistentTurn>>) {
    const event = conversationEvent(turn.live, this.state.snapshot().routingKey)
    if (!event || turn.liveIds.length !== 1 || event.messageId !== turn.liveIds[0]) return
    // Keep native route validation, but never open a contact's unscoped or
    // differently authorized transcript for a hosted conversation.
    const routeKey = createHash('sha256')
      .update(JSON.stringify([event.routeKey, turn.key]))
      .digest('hex')
    return { ...event, routeKey: `conversation:${routeKey}`, ordinaryRoute: event.routeKey }
  }

  private async dispatchConversation(payload: Record<string, unknown>, arrival: number): Promise<Response> {
    const runtime = this.conversationRuntime
    let turn: Awaited<ReturnType<typeof persistentTurn>>
    try {
      turn = await persistentTurn(payload, this.identity?.id, process.env.INKBOX_HOSTED_ACTIVATION_ID)
    } catch (error) {
      return new Response('Conversation unavailable', {
        status: error instanceof InvalidConversation ? 409 : 503,
      })
    }
    if (!runtime || this.closing) return new Response('Conversation unavailable', { status: 503 })
    const id = turn.id
    const native = runtime instanceof NativeConversationRuntime
    const event = native ? this.nativeConversationEvent(turn) : undefined
    if (native && !event) return new Response('Conversation channel unavailable', { status: 503 })
    const source = createHash('sha256')
      .update(JSON.stringify([this.identity?.id, turn.channel, turn.liveIds]))
      .digest('hex')
    const pending = event && {
      eventId: id,
      routeKey: event.routeKey,
      reference: turn.reference,
      attempts: 0,
      dueAt: 0,
    }
    const admission = await this.state.mutate((state) => {
      if (state.seen[id] !== undefined || Object.hasOwn(state.conversationEvents, id)) return 'duplicate'
      if (Object.hasOwn(state.conversationSources, source)) return 'duplicate'
      state.conversationSources[source] = id
      state.conversationEvents[id] = source
      state.seen[id] = Date.now()
      // An approval answer must never be replayed as a new user turn.
      if (event) {
        if (this.prompts.active(event.routeKey)) return { answer: event.routeKey }
        // An ordinary prompt may still be open when the host switches modes.
        const target = this.latestTargets.get(event.ordinaryRoute)
        if (
          target &&
          'conversationId' in target &&
          target.conversationId &&
          target.channel === event.target.channel &&
          'conversationId' in event.target &&
          target.conversationId === event.target.conversationId &&
          this.prompts.active(event.ordinaryRoute)
        )
          return { answer: event.ordinaryRoute }
      }
      if (pending) state.preparations[id] = pending
      return 'accepted'
    })
    if (admission === 'duplicate') return new Response('Duplicate', { status: 200 })
    if (event && pending) {
      this.latestTargets.set(event.routeKey, event.target)
      if (typeof admission === 'object') {
        const consumed = this.prompts.tryConsume(admission.answer, event, event.replyText.trim(), arrival)
        await this.state.mutate((state) => {
          if (consumed) state.replied[id] = Date.now()
          else state.preparations[id] = pending
        })
        if (consumed) return new Response('Accepted', { status: 202 })
      }
      this.enqueueConversation(pending)
      return new Response('Accepted', { status: 202 })
    }
    this.conversationTurns.add(id)
    const run = async () => {
      try {
        await turn.run(runtime, async () => {
          const current = await refreshTurn(turn.reference, this.identity)
          if (current.key !== turn.key || this.closing) throw new InvalidConversation()
          return current.background
        })
        await this.state.mutate((state) => {
          state.replied[id] = Date.now()
        })
      } catch {
        // Preserve an uncertain receipt if the host might have submitted the turn.
        this.log.warn('[inkbox] conversation outcome unavailable')
      } finally {
        this.conversationTurns.delete(id)
      }
    }
    this.track(run())
    return new Response('Accepted', { status: 202 })
  }

  /**
   * A verified Slack message from a connection this identity owns, or undefined
   * when it is not for the agent. A native stop is applied here.
   */
  private async routeSlackEvent(
    payload: Record<string, unknown>,
  ): Promise<RoutedEvent | 'stopped' | undefined> {
    const identity = this.identity,
      client = this.client
    if (identity === undefined || client === undefined) throw new Error('Gateway identity is unavailable')
    const route = parseSlack(payload, identity.id)
    if (route === undefined) return undefined
    const connection = await readBeforeAdmission(() =>
      ownSlackConnection(client, identity.id, route.connectionId),
    )
    if (connection.generation !== undefined) route.connectionGeneration = connection.generation
    if (connection.workspaceId !== route.workspaceId) throw new Error('Slack connection workspace mismatch.')
    const routed = routeSlack(
      payload,
      route,
      slackControlText(route, connection.botUserId),
      this.state.snapshot().routingKey,
    )
    if (route.nativeStop) {
      await this.stopSlack(routed)
      return 'stopped'
    }
    // Quiet channel traffic cannot start a session; an engaged thread continues.
    // An admitted turn counts even before its session is created.
    const engaged =
      this.state.snapshot().routes[routed.routeKey] !== undefined || this.queues.has(routed.routeKey)
    return route.addressed || engaged ? routed : undefined
  }

  /**
   * Stop work the same Slack actor started in this thread: its queued messages,
   * its running turn and that turn's pending prompt. The targets are recorded
   * durably with the stop before anything is cancelled, so a redelivered stop
   * reuses them and never reaches a later turn. A reply already being delivered
   * is not retracted.
   */
  private async stopSlack(stop: RoutedEvent): Promise<void> {
    await this.applySlackStop(stop)
    // The stop itself is complete, including one that found nothing to stop.
    await this.state.mutate((state) => {
      state.replied[stop.eventId] = Date.now()
    })
  }

  private async applySlackStop(stop: RoutedEvent): Promise<void> {
    const author = stop.sender
    const queue = this.queues.get(stop.routeKey)
    const receipt = `slack-stop:${stop.target.channel === 'slack' ? stop.target.identityId : ''}:${stop.eventId}`
    const targets = new Set(
      await this.state.mutate((state) => {
        const existing = state.slackStops[receipt]
        if (existing) return existing.targets
        const owned = (event: RoutedEvent | PendingConversation | undefined) =>
          event && 'channel' in event && event.channel === 'slack' && event.sender === author
        const active = queue?.active
        const targets = [
          ...(active?.phase === 'generating' && owned(active.events[0])
            ? active.events.map((event) => event.eventId)
            : []),
          ...(queue?.buffered.filter(owned).map((event) => event.eventId) ?? []),
        ]
        state.slackStops[receipt] = { targets, at: Date.now() }
        return targets
      }),
    )
    if (queue === undefined || targets.size === 0) return
    const dropped = queue.buffered.filter((event) => targets.has(event.eventId))
    if (dropped.length) {
      queue.buffered = queue.buffered.filter((event) => !targets.has(event.eventId))
      if (!queue.buffered.length && queue.timer !== undefined) {
        clearTimeout(queue.timer)
        queue.timer = undefined
      }
      await this.state.mutate((state) => {
        for (const event of dropped) state.replied[event.eventId] = Date.now()
      })
    }
    const active = queue.active
    const first = active?.events[0]
    if (active?.phase !== 'generating' || first === undefined || !targets.has(first.eventId)) return
    this.prompts.cancelFor(stop.routeKey, stop, new Error('Stopped from Slack'))
    active.abort.abort(new Error('Stopped from Slack'))
  }

  private async checkSlack(): Promise<void> {
    const identity = this.identity
    if (!this.config.slackEnabled || this.client === undefined || identity === undefined) return
    try {
      const { connections } = await this.client.slack.listConnections(identity.id)
      this.slackConnection = connections.some(
        (connection) => connection.identityId === identity.id && connection.status === 'connected',
      )
        ? 'connected'
        : 'not connected'
    } catch {
      this.slackConnection = 'unverified'
    }
  }

  private async acceptInbound(payload: Record<string, unknown>): Promise<Response> {
    const event = parseInbound(payload)
    if (event === undefined) return new Response('Invalid inbound event', { status: 400 })
    // The host tracks the envelope id; deduplication uses the delivery id.
    const trackingId = typeof payload.id === 'string' && payload.id ? payload.id : event.deliveryId
    const marker = `inbound-delivery:${event.deliveryId}`
    // A duplicate is acknowledged only once the first copy is durably stored.
    const persisting = this.inboundPersisting.get(event.deliveryId)
    if (persisting) await persisting.catch(() => {})
    if (this.inbound.has(event.deliveryId) || this.state.snapshot().seen[marker] !== undefined) {
      await this.state.mutate((state) => {
        state.replied[trackingId] ??= Date.now()
      })
      return new Response('Duplicate', { status: 200 })
    }
    if (!this.externalAdmission && !this.inboundHasRoom(event))
      return new Response('Inbound queue is full', { status: 503 })
    const item: PendingInbound = { trackingId, event, attempts: 0, dueAt: Date.now() }
    const stored = this.persistInbound(item, marker).finally(() =>
      this.inboundPersisting.delete(event.deliveryId),
    )
    this.inboundPersisting.set(event.deliveryId, stored)
    await stored
    return new Response('Accepted', { status: 202 })
  }

  private async persistInbound(item: PendingInbound, marker: string): Promise<void> {
    await this.inboundStore.save(item)
    this.inbound.set(item.event.deliveryId, item)
    this.scheduleInbound(item)
    // Persisted work completes the managed delivery; handling continues from the local queue.
    await this.state.mutate((state) => {
      const now = Date.now()
      state.seen[marker] = now
      state.replied[item.trackingId] = now
    })
  }

  /** False when a new `inbound.received` delivery should be refused before it is acknowledged. */
  inboundAdmits(payload: Record<string, unknown>): boolean {
    const event = parseInbound(payload)
    if (
      event === undefined ||
      this.inbound.has(event.deliveryId) ||
      this.inboundPersisting.has(event.deliveryId)
    )
      return true
    return this.inboundHasRoom(event)
  }

  private inboundHasRoom(event: InboundEvent): boolean {
    let bytes = Buffer.byteLength(event.body)
    for (const item of this.inbound.values()) bytes += inboundSize(item)
    return (
      this.inbound.size + this.inboundPersisting.size < INBOUND_MAX_PENDING_EVENTS &&
      bytes <= INBOUND_MAX_PENDING_BYTES
    )
  }

  // Files a read error skipped stay on disk and are retried until they load.
  private async loadInbound(schedule: boolean): Promise<void> {
    this.inboundReload = undefined
    if (this.closing) return
    // A job that finishes during the load may still be read from its old file.
    const known = new Set(this.inbound.keys())
    const { items, unreadable } = await this.inboundStore.load()
    for (const item of items) {
      if (known.has(item.event.deliveryId) || this.inbound.has(item.event.deliveryId)) continue
      this.inbound.set(item.event.deliveryId, item)
      if (schedule) this.scheduleInbound(item)
    }
    if (unreadable && !this.closing) {
      this.log.warn('[inkbox] some queued inbound events could not be read; retrying')
      this.inboundReload = setTimeout(() => {
        void this.loadInbound(true).catch((error) =>
          this.log.error('[inkbox] inbound queue reload failed', error),
        )
      }, INBOUND_RELOAD_DELAY_MS)
      this.inboundReload.unref?.()
    }
  }

  private async acquireScriptSlot(): Promise<void> {
    if (this.scriptsRunning < INBOUND_MAX_CONCURRENT_SCRIPTS) {
      this.scriptsRunning++
      return
    }
    await new Promise<void>((resolve) => this.scriptWaiters.push(resolve))
  }

  private releaseScriptSlot(): void {
    const next = this.scriptWaiters.shift()
    if (next) next()
    else this.scriptsRunning--
  }

  private scheduleInbound(item: PendingInbound): void {
    const key = item.event.deliveryId
    if (this.closing || this.inboundTimers.has(key)) return
    const dueAt = item.report?.dueAt ?? item.dueAt
    const timer = setTimeout(
      () => {
        this.inboundTimers.delete(key)
        // Handler work runs one event at a time per source; reports run independently.
        const lane = item.report ? `report:${key}` : `source:${item.event.sourceId}`
        const run = (this.inboundLanes.get(lane) ?? Promise.resolve()).then(() => this.stepInbound(key))
        this.inboundLanes.set(lane, run)
        void run.finally(() => {
          if (this.inboundLanes.get(lane) === run) this.inboundLanes.delete(lane)
        })
        this.track(run)
      },
      Math.max(0, dueAt - Date.now()),
    )
    this.inboundTimers.set(key, timer)
  }

  private async stepInbound(key: string): Promise<void> {
    const item = this.inbound.get(key)
    if (item === undefined || this.closing) return
    try {
      if (item.report) return await this.sendInboundReport(item)
      const { event } = item
      if (item.turnStarted) return await this.reportInbound(item, 'Agent turn was interrupted by a restart')
      if (event.handler.type === 'script' && item.output === undefined) {
        if (item.attempts > INBOUND_RETRY_DELAYS_MS.length)
          return await this.reportInbound(item, 'Script run was interrupted by a restart')
        await this.acquireScriptSlot()
        let result: Awaited<ReturnType<typeof runInboundScript>>
        const script = new AbortController()
        this.inboundTurns.add(script)
        try {
          if (this.closing) return
          // Counted before running so a crash mid-run still uses up the attempt.
          item.attempts += 1
          await this.inboundStore.save(item)
          result = await runInboundScript(
            event.handler.command,
            homedir(),
            scriptInput(event),
            undefined,
            script.signal,
          )
        } finally {
          this.inboundTurns.delete(script)
          this.releaseScriptSlot()
        }
        if (this.closing) return
        if (!result.ok) return await this.retryInbound(item, result.error)
        const output = result.stdout.trim()
        if (!output) return await this.finishInbound(key)
        item.output = output
      }
      const dir = await this.writeInboundFiles(event, item.output)
      await this.inboundStore.save({ ...item, turnStarted: true })
      item.turnStarted = true
      if (this.closing) return
      const routed = inboundRoutedEvent(item.trackingId, event, item.output, dir)
      const turn = new AbortController()
      this.inboundTurns.add(turn)
      const timeout = `Agent turn did not finish within ${INBOUND_TURN_TIMEOUT_MS / 60_000} minutes`
      const bound = setTimeout(() => turn.abort(new Error(timeout)), INBOUND_TURN_TIMEOUT_MS)
      bound.unref?.()
      try {
        await this.agents.run(routed.routeKey, renderChannelEvent(routed, this.config), {
          failOnError: true,
          signal: turn.signal,
        })
      } catch (error) {
        // A shutdown leaves the turn marked started; the next start reports it.
        if (this.closing) return
        if (turn.signal.aborted) return await this.reportInbound(item, timeout)
        return await this.reportInbound(item, error instanceof Error ? error.message : String(error))
      } finally {
        clearTimeout(bound)
        this.inboundTurns.delete(turn)
      }
      await this.finishInbound(key)
    } catch (error) {
      this.log.error('[inkbox] inbound event handling failed', error)
      if (item.report) item.report.dueAt = Date.now() + 10_000
      else item.dueAt = Date.now() + 10_000
      this.scheduleInbound(item)
    }
  }

  private async retryInbound(item: PendingInbound, error: string): Promise<void> {
    const delay = INBOUND_RETRY_DELAYS_MS[item.attempts - 1]
    if (delay === undefined) {
      this.log.warn('[inkbox] inbound script failed after every retry')
      return await this.reportInbound(item, error)
    }
    this.log.warn('[inkbox] inbound script failed; retry scheduled')
    item.dueAt = Date.now() + delay
    await this.inboundStore.save(item)
    this.scheduleInbound(item)
  }

  private async reportInbound(item: PendingInbound, error: string): Promise<void> {
    const now = Date.now()
    item.report = { error: error.slice(-INBOUND_REPORT_ERROR_MAX_CHARS), attempts: 0, dueAt: now }
    await this.inboundStore.save(item)
    this.scheduleInbound(item)
  }

  private async sendInboundReport(item: PendingInbound): Promise<void> {
    const report = item.report
    if (report === undefined) return
    if (this.identity === undefined) throw new Error('Gateway identity is unavailable')
    const { event } = item
    if (this.client === undefined) throw new Error('Gateway client is unavailable')
    try {
      await this.client.inbound.reportInboundEventResult(
        this.identity.agentHandle,
        event.sourceId,
        event.eventId,
        {
          status: 'failed',
          error: report.error,
          deliveryId: event.deliveryId,
        },
      )
    } catch (error) {
      // 4xx is final: 409 stale_delivery means a newer delivery owns the event.
      const final =
        error instanceof InkboxAPIError &&
        error.statusCode >= 400 &&
        error.statusCode < 500 &&
        ![408, 429].includes(error.statusCode)
      if (!final) {
        report.attempts += 1
        report.dueAt = Date.now() + deliveryRetryDelay(report.attempts)
        await this.inboundStore.save(item)
        this.scheduleInbound(item)
        return
      }
    }
    await this.finishInbound(event.deliveryId)
  }

  /** Returns the event directory, or undefined when the files could not be written. */
  private async writeInboundFiles(
    event: InboundEvent,
    output: string | undefined,
  ): Promise<string | undefined> {
    try {
      return await writeInboundFiles(
        this.inboundFiles,
        event,
        output === undefined ? inboundBodyBytes(event) : Buffer.from(output),
      )
    } catch (error) {
      this.log.warn('[inkbox] inbound event files could not be written', error)
      return undefined
    }
  }

  private async finishInbound(key: string): Promise<void> {
    await this.inboundStore.remove(key)
    this.inbound.delete(key)
  }

  private voiceNoteInbox(): VoiceNoteInbox {
    if (this.voiceNotes) return this.voiceNotes
    this.voiceNotes = new VoiceNoteInbox({
      path: join(
        this.config.stateDir,
        `voice-notes-${encodeURIComponent(this.identity?.id ?? 'uninitialized')}.json`,
      ),
      poll: async (event) => {
        if (!this.client || !this.identity) return undefined
        return pollVoiceNote(event, {
          apiKey: this.client._apiKey,
          baseUrl: this.client._baseUrl,
          identity: async () => this.identity!,
        })
      },
      deliver: async (event) => {
        await this.dispatchVerified(event, 'inkbox', true)
      },
      warn: () => this.log.warn('[inkbox] voice-note delivery retained'),
    })
    return this.voiceNotes
  }

  async handleWebSocket(ws: InkboxWebSocket): Promise<void> {
    const url = new URL(ws.url)
    if (url.pathname !== '/phone/media/ws') throw new Error('WebSocket path is not available')
    if (!this.config.voiceEnabled || this.config.voiceStack !== 'openai_realtime')
      throw new Error('OpenAI Realtime phone-call handling is not enabled')
    if (!this.signingKey || !authenticateCallWebSocket(ws, this.signingKey))
      throw new Error('Call WebSocket authentication failed')
    if (!this.identity) throw new Error('Gateway identity is unavailable')
    const apiKey = await this.runtime.resolveRealtimeKey()
    if (!apiKey) throw new Error(`${this.config.realtimeCredentialRef} is not configured`)
    const meta = await loadCallMeta(ws, this.identity, this.config.stateDir, this.client)
    const routeKey =
      meta.direction === 'inbound'
        ? `call:${meta.callId}`
        : meta.contactId
          ? `contact:${meta.contactId}`
          : routeForAddress(meta.remotePhoneNumber ?? `call:${meta.callId}`, this.state.snapshot().routingKey)
    const instructionRouteKey = meta.contactId ? `contact:${meta.contactId}` : routeKey
    const openai = await connectOpenAIRealtime(
      {
        apiKey,
        model: this.config.realtimeModel,
        voice: this.config.realtimeVoice,
        additionalInstructions: resolveChannelInstruction(
          { channel: 'call', routeKey: instructionRouteKey },
          this.config.channelInstructions,
        ),
      },
      meta,
    )
    const ready = await awaitRealtimeReady(openai)
    if (!ready.ok) {
      await openai.close().catch(() => {})
      throw new Error(ready.detail)
    }
    await runRealtimeBridge(ws, openai, meta, {
      consult: async (query, transcript) =>
        this.agents.run(
          routeKey,
          renderChannelEvent(
            {
              eventId: `${meta.callId}:consult`,
              routeKey: instructionRouteKey,
              channel: 'call',
              context: `[inkbox:live_call call_id=${meta.callId}]`,
              content: `${renderTranscript(transcript)}\n\nCaller request: ${query}`,
              replyText: query,
              target: { channel: 'none' },
            },
            this.config,
          ),
        ),
      ended: async (transcript, actions) => {
        if (transcript.length === 0 && actions.length === 0) return
        if (!(await this.claimCallReconciliation(meta.callId))) return
        const actionText = actions.length
          ? `\n\nExplicit post-call actions:\n${actions
              .map(
                (action, index) =>
                  `${index + 1}. ${action.action}${action.details ? ` — ${action.details}` : ''}`,
              )
              .join('\n')}`
          : ''
        await this.agents.run(
          routeKey,
          renderChannelEvent(
            {
              eventId: `${meta.callId}:ended`,
              routeKey: instructionRouteKey,
              channel: 'call',
              context: `[inkbox:realtime_call_ended call_id=${meta.callId}]\nReconcile the call and complete each explicit post-call action exactly once. Return [SILENT] if no visible channel response is needed.`,
              content: `${renderTranscript(transcript)}${actionText}`,
              replyText: renderTranscript(transcript),
              target: { channel: 'none' },
            },
            this.config,
          ),
        )
      },
    })
  }

  async askApproval(agent: Agent, prompt: string, signal?: AbortSignal): Promise<ApprovalOutcome> {
    const answer = await this.askHuman(
      agent,
      `Approval required: ${prompt}\nReply YES to allow once, or NO to reject.`,
      'approval',
      signal,
    ).catch((error: unknown) => (error instanceof PromptCancelled ? error : ''))
    if (answer instanceof PromptCancelled) return 'cancelled'
    return /^(yes|y|allow|approve|approved)\b/i.test((answer ?? '').trim())
      ? 'allowed-once'
      : signal?.aborted
        ? 'cancelled'
        : 'rejected'
  }

  async askQuestions(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.agent === undefined) throw new Error('Inkbox questions require an active channel agent')
    const rendered = request.questions
      .map((question) => {
        const options = question.options?.map((option) => option.label).join(' / ')
        return `${question.header ? `${question.header}: ` : ''}${question.question}${options ? ` (${options})` : ''}`
      })
      .join('\n')
    const answer = await this.askHuman(request.agent, rendered, 'question', request.signal)
    return {
      answers: request.questions.map((question) => ({
        id: question.id,
        selected: [],
        ...(answer !== undefined ? { custom: answer } : {}),
      })),
    }
  }

  status(): GatewayStatus {
    return {
      ready: this.signingKey !== undefined && (this.localDelivery || this.listener?.isConnected === true),
      ...(this.listener ? { publicUrl: this.listener.publicUrl } : {}),
      connected: this.listener?.isConnected ?? false,
      identity: this.identity?.agentHandle ?? this.config.agentHandle ?? 'unconfigured',
      slack: this.config.slackEnabled ? this.slackConnection : 'disabled',
      startedAt: this.startedAt,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }
  }

  /** A classified failure carries its code. Other outcomes use a plain state. */
  eventState(
    eventId: string,
  ):
    | 'absent'
    | 'pending'
    | 'completed'
    | 'failed'
    | 'uncertain'
    | { state: 'failed'; code: ModelFailureCode | 'native_dispatch_failed' } {
    const state = this.state.snapshot()
    if (state.replied[eventId] !== undefined) return 'completed'
    if (this.conversationTurns.has(eventId) || state.preparations[eventId]) return 'pending'
    const failure = state.failed[eventId]
    if (failure !== undefined) return { state: 'failed', code: failure.code }
    for (const [id, delivery] of Object.entries(state.deliveries)) {
      if (!delivery.eventIds.includes(eventId)) continue
      if (delivery.state === 'rejected' || delivery.state === 'quarantined') return 'failed'
      return delivery.state === 'ready' || this.activeDeliveries.has(id) ? 'pending' : 'uncertain'
    }
    for (const queue of this.queues.values()) {
      if (
        queue.buffered.some((event) => event.eventId === eventId) ||
        queue.active?.events.some((event) => event.eventId === eventId)
      )
        return 'pending'
    }
    return state.seen[eventId] === undefined ? 'absent' : 'uncertain'
  }

  async quarantineDelivery(eventId: string): Promise<void> {
    if (this.conversationTurns.has(eventId) || this.state.snapshot().preparations[eventId])
      throw new Error('Delivery still has active work')
    if (
      [...this.queues.values()].some(
        (queue) =>
          queue.active?.events.some((event) => event.eventId === eventId) ||
          queue.buffered.some((event) => event.eventId === eventId),
      )
    )
      throw new Error('Delivery still has active work')
    await this.state.mutate((state) => {
      for (const [id, delivery] of Object.entries(state.deliveries)) {
        if (!delivery.eventIds.includes(eventId)) continue
        if (this.activeDeliveries.has(id) || delivery.state === 'ready')
          throw new Error('Delivery still has active work')
        delivery.state = 'quarantined'
      }
    })
  }

  activity(): {
    active: number
    buffered: number
    deliveries: number
    uncertain: number
    interactions: number
  } {
    const deliveries = Object.entries(this.state.snapshot().deliveries)
    return {
      // Pending failure reports do not keep the gateway awake.
      active: this.inflight.size + [...this.inbound.values()].filter((item) => !item.report).length,
      buffered: [...this.queues.values()].reduce((count, queue) => count + queue.buffered.length, 0),
      deliveries: deliveries.filter(([id, item]) => item.state === 'ready' || this.activeDeliveries.has(id))
        .length,
      uncertain: deliveries.filter(
        ([id, item]) =>
          !['ready', 'rejected', 'quarantined'].includes(item.state ?? '') && !this.activeDeliveries.has(id),
      ).length,
      interactions: this.prompts.size,
    }
  }

  replySource(agent: Agent): RoutedEvent | undefined {
    const route = this.agents.routeForAgent(agent)
    return route ? this.queues.get(route)?.active?.events.at(-1) : undefined
  }

  /** A batched or steered prompt cannot identify a unique requester. */
  scheduleEmail(agent: Agent) {
    const route = this.agents.routeForAgent(agent)
    if (!route) return
    const active = this.queues.get(route)?.active
    if (!active) return
    const first = active.events[0]
    const identity = this.identity
    // A steer adds a step to this same native turn. Pin the event count per
    // create so it fences in-flight writes and their retries, not later jobs.
    const counts = new Map<string, number>()
    return {
      source:
        active.events.length === 1 && first?.channel === 'email' && !first.group
          ? { messageId: first.messageId, sender: first.sender }
          : {},
      validate: (id: string, callId: string) => {
        const count = counts.get(callId) ?? active.events.length
        // A text turn can acquire an email later. Remember earlier calls
        // without adding email handling to a text-only schedule.
        if (!active.events.some((event) => event.channel === 'email')) {
          counts.set(callId, count)
          return
        }
        if (
          !identity ||
          identity.id !== id ||
          this.identity !== identity ||
          this.closing ||
          active.abort.signal.aborted ||
          active.phase !== 'generating' ||
          active.events.length !== count ||
          this.agents.routeForAgent(agent) !== route ||
          this.queues.get(route)?.active !== active
        )
          throw new Error('The original email turn was retired')
        counts.set(callId, count)
        return count
      },
    }
  }

  ownsAgent(agent: Agent): boolean {
    return this.agents.routeForAgent(agent) !== undefined
  }

  async close(): Promise<void> {
    this.voiceNotes?.close()
    if (this.closing) return
    this.closing = true
    for (const queue of this.queues.values()) if (queue.timer !== undefined) clearTimeout(queue.timer)
    for (const timer of this.deliveryTimers.values()) clearTimeout(timer)
    this.deliveryTimers.clear()
    for (const timer of this.inboundTimers.values()) clearTimeout(timer)
    this.inboundTimers.clear()
    if (this.inboundReload) clearTimeout(this.inboundReload)
    clearInterval(this.inboundSweep)
    for (const turn of this.inboundTurns) turn.abort(new Error('Gateway stopped'))
    this.stopAllTyping()
    // Releases every prompt, including one still in its connection check.
    this.prompts.close()
    await this.listener?.aclose()
    await Promise.allSettled([...this.inflight])
    await this.agents.close()
    await this.writeStatus(false)
  }

  private async accept(event: RoutedEvent, arrival: number): Promise<void> {
    this.latestTargets.set(event.routeKey, event.target)
    // A Slack turn's prompt can be answered only by the participant who started it,
    // with a message that arrived after the prompt was active.
    if (this.prompts.tryConsume(event.routeKey, event, event.replyText.trim(), arrival)) {
      await this.state.mutate((state) => {
        state.replied[event.eventId] = Date.now()
      })
      return
    }
    const queue = this.queues.get(event.routeKey) ?? { buffered: [], timer: undefined, active: undefined }
    this.queues.set(event.routeKey, queue)
    if (event.typingConversationId) this.startTyping(event.typingConversationId)
    // A Slack message is its own turn, and nothing is steered into a Slack-owned turn.
    if (
      !queue.preparing &&
      queue.active?.phase === 'generating' &&
      event.channel !== 'slack' &&
      !slackOwned(queue.active)
    ) {
      queue.active.events.push(event)
      queue.active.target = event.target
      const task = this.agents
        .steer(event.routeKey, renderChannelEvent(event, this.config))
        .catch((error) => this.log.error('[inkbox] steer failed', error))
      this.track(task)
      return
    }
    queue.buffered.push(event)
    if (queue.timer !== undefined) clearTimeout(queue.timer)
    queue.timer = setTimeout(() => {
      queue.timer = undefined
      const task = this.runBatch(event.routeKey, queue)
      this.track(task)
    }, this.config.batchWindowMs)
  }

  private enqueueConversation(pending: PendingConversation) {
    const { routeKey, eventId } = pending
    const queue = this.queues.get(routeKey) ?? { buffered: [], timer: undefined, active: undefined }
    if (
      queue.preparing?.eventId === eventId ||
      queue.active?.events.some((event) => event.eventId === eventId) ||
      queue.buffered.some((event) => event.eventId === eventId)
    )
      return
    this.queues.set(routeKey, queue)
    queue.buffered.push(pending)
    this.track(this.runBatch(routeKey, queue))
  }

  private async failureNoticeTarget(pending: PendingConversation): Promise<ReplyTarget | undefined> {
    try {
      const current = await refreshTurn(pending.reference, this.identity)
      const event = this.nativeConversationEvent(current)
      if (!event || event.group || event.routeKey !== pending.routeKey || event.eventId !== pending.eventId)
        return
      if (this.runtime.remoteTools && (await replyState(this.runtime, event)) !== 'none') return
      return event.target
    } catch {
      return
    }
  }

  private async prepareConversation(pending: PendingConversation, queue: Queue) {
    const { eventId, routeKey, reference } = pending
    try {
      // The owner may have held even the first dispatch in its durable inbox.
      const turn = await refreshTurn(reference, this.identity)
      const event = this.nativeConversationEvent(turn)
      if (
        !event ||
        event.eventId !== eventId ||
        !(this.conversationRuntime instanceof NativeConversationRuntime)
      )
        throw new InvalidConversation()
      if (event.routeKey !== routeKey) {
        // The SDK verified the same source. Persist only its new lane, then
        // refresh again at the head of that queue before opening a session.
        await this.state.mutate((state) => {
          const saved = state.preparations[eventId]
          if (saved?.reference === reference && saved.routeKey === routeKey) saved.routeKey = event.routeKey
        })
        return
      }
      if (event.typingConversationId) this.startTyping(event.typingConversationId)
      try {
        await turn.run(
          this.conversationRuntime,
          async () => {
            const current = await refreshTurn(reference, this.identity)
            const source = this.nativeConversationEvent(current)
            if (this.closing || source?.eventId !== eventId || source.routeKey !== routeKey)
              throw new InvalidConversation()
            return current.background
          },
          routeKey,
        )
      } finally {
        this.stopTypingForEvents([event])
      }
    } catch (error) {
      if (this.closing || this.state.snapshot().preparations[eventId]?.routeKey !== routeKey) return
      if (error instanceof AlreadySubmitted) {
        // A native receipt proves the input crossed the fence. Its outcome is unknown.
        await this.state.mutate((state) => {
          delete state.preparations[eventId]
        })
        return
      }
      const delay = [1000, 5000, 30_000, 60_000][pending.attempts]
      const revoked = (error as { kind?: unknown } | null)?.kind === 'revoked'
      if (!revoked && !(error instanceof InvalidConversation) && delay !== undefined) {
        pending.attempts++
        pending.dueAt = Date.now() + delay
        await this.state.mutate((state) => {
          if (state.preparations[eventId]) state.preparations[eventId] = pending
        })
        this.log.warn('[inkbox] conversation preparation deferred')
        return
      }
      // Check while the delivery is still pending. The owner can retire the
      // source as soon as it observes a terminal receipt.
      const target = revoked ? undefined : await this.failureNoticeTarget(pending)
      const failed = await this.state.mutate((state) => {
        if (!state.preparations[eventId]) return false
        delete state.preparations[eventId]
        state.failed[eventId] = { at: Date.now(), code: 'native_dispatch_failed' }
        return true
      })
      if (!failed || !target || this.closing) return
      try {
        await this.deliver(target, 'I could not process your message. Please try again.')
      } catch {
        this.log.warn('[inkbox] conversation failure notice unavailable')
      }
    } finally {
      queue.preparing = undefined
      if (queue.buffered[0] === pending) queue.buffered.shift()
      const saved = this.state.snapshot().preparations[eventId]
      if (!this.closing && saved && saved.routeKey !== routeKey) {
        this.enqueueConversation(saved)
      } else if (!this.closing && saved) {
        // A failed state write must not cause a tight retry loop.
        if (pending.dueAt <= Date.now()) pending.dueAt = Date.now() + 60_000
        queue.buffered.unshift(pending)
      }
      if (queue.buffered.length && !this.closing) this.track(this.runBatch(routeKey, queue))
    }
  }

  private async runBatch(routeKey: string, queue: Queue, conversation?: ConversationInput): Promise<void> {
    if (this.closing || queue.active !== undefined || queue.buffered.length === 0) return
    // The route and prompt waiter are shared. A hydrated message owns one whole turn.
    if (!conversation) {
      if (queue.preparing) return
      const first = queue.buffered[0]
      if (first && 'reference' in first) {
        if (queue.timer !== undefined) clearTimeout(queue.timer)
        if (first.dueAt > Date.now()) {
          queue.timer = setTimeout(() => this.track(this.runBatch(routeKey, queue)), first.dueAt - Date.now())
          return
        }
        queue.preparing = first
        return this.prepareConversation(first, queue).catch(() => {
          this.log.warn('[inkbox] conversation preparation state unavailable')
        })
      }
    }
    const slackAt = conversation
      ? 0
      : queue.buffered.findIndex((event) => 'reference' in event || event.channel === 'slack')
    const events = queue.buffered
      .splice(0, slackAt === 0 ? 1 : slackAt < 0 ? queue.buffered.length : slackAt)
      .map((event) => {
        if ('reference' in event) throw new Error('Conversation was not prepared')
        return event
      })
    const first = events[0]
    const author = first && slackAuthor(first)
    const active: NonNullable<Queue['active']> = {
      events,
      target: events.at(-1)?.target ?? { channel: 'none' as const },
      phase: 'generating',
      ...(author ? { author } : {}),
      abort: new AbortController(),
    }
    queue.active = active
    try {
      const a2aTasks = new Set(events.flatMap((event) => (event.a2aTaskId ? [event.a2aTaskId] : [])))
      // A2A tasks and computer events settle only on a successful turn, never on partial text.
      const strict = a2aTasks.size > 0 || events.some((event) => event.channel === 'computer')
      let response: string
      try {
        const signal = active.abort.signal
        const result = conversation
          ? await this.agents.runMessage(routeKey, conversation.message, {
              signal,
              failOnError: true,
              requireEmptyInbox: true,
              current: conversation.current,
              beforeSubmit: async () => {
                const pending = queue.preparing
                if (!pending) return
                // Remove retry eligibility durably before native followup can take effect.
                await this.state.mutate((state) => {
                  const saved = state.preparations[pending.eventId]
                  if (this.closing || saved?.reference !== pending.reference || saved.routeKey !== routeKey)
                    throw new Error('Conversation no longer queued')
                  delete state.preparations[pending.eventId]
                })
              },
            })
          : await this.agents.run(
              routeKey,
              events.map((event) => renderChannelEvent(event, this.config)).join('\n\n'),
              {
                signal,
                ...(strict ? { failOnError: true } : {}),
              },
            )
        response = result.trim()
        // Nothing more is steered into a run that has ended; new messages start the next batch.
        active.phase = 'finishing'
      } catch (error) {
        active.phase = 'finishing'
        if (!active.abort.signal.aborted) {
          // A cancelled or shutdown-interrupted turn is not a failed task.
          if (!this.closing && !(error instanceof TurnCancelledError))
            await this.failOpenA2ATasks(
              a2aTasks,
              error instanceof ModelTurnError ? error.refusalReply : undefined,
            )
          throw error
        }
        response = ''
      }
      this.stopTypingForEvents(active.events)
      // A stopped turn is complete without a reply.
      if (active.abort.signal.aborted) {
        await this.state.mutate((state) => {
          for (const event of active.events) state.replied[event.eventId] = Date.now()
        })
        return
      }
      const nativeReplyId = conversation?.replyId()
      const source = active.events.at(-1)
      const terminal = this.runtime.remoteTools && source ? await replyState(this.runtime, source) : 'none'
      if (terminal === 'uncertain') return
      const eventIds = active.events.map((event) => event.eventId)
      if (
        response &&
        !isSilentResponse(response) &&
        active.target.channel !== 'none' &&
        terminal !== 'accepted'
      ) {
        const deliveryId = eventIds.at(-1)
        if (deliveryId === undefined) throw new Error('Cannot persist a delivery without an event')
        await this.state.mutate((state) => {
          state.deliveries[deliveryId] = {
            state: 'ready',
            ...(nativeReplyId ? { nativeReply: { routeKey, messageId: nativeReplyId } } : {}),
            eventIds,
            target: active.target,
            response,
            attempts: 0,
            nextAttemptAt: Date.now(),
          }
        })
        await this.attemptDelivery(deliveryId)
      } else {
        await this.state.mutate((state) => {
          for (const eventId of eventIds) state.replied[eventId] = Date.now()
        })
      }
    } catch (error) {
      this.stopTypingForEvents(active.events)
      if (queue.preparing && error instanceof SubmissionDeferred) {
        const pending = queue.preparing
        await this.state.mutate((state) => {
          state.preparations[pending.eventId] = pending
        })
      }
      if (queue.preparing && this.state.snapshot().preparations[queue.preparing.eventId]) throw error
      if (conversation) this.log.warn('[inkbox] conversation outcome unavailable')
      else this.log.error('[inkbox] inbound turn failed', error)
      if (conversation?.rejected() && !active.abort.signal.aborted && !this.closing)
        error = new ModelTurnError(
          'Conversation unavailable',
          'model_unavailable',
          'I could not finish this request. Some actions may already have completed. Check before you try again.',
        )
      if (error instanceof ModelTurnError) {
        const { code } = error
        // A reply sent before the refusal settles its event, and the events batched before it, as
        // replied; any unconfirmed reply leaves the batch uncertain.
        const states: string[] = []
        for (const event of active.events) {
          states.push(this.runtime.remoteTools ? await replyState(this.runtime, event) : 'none')
        }
        if (states.includes('uncertain')) return
        const answered = states.lastIndexOf('accepted')
        await this.state.mutate((state) => {
          active.events.forEach((event, index) => {
            if (index <= answered) state.replied[event.eventId] = Date.now()
            else state.failed[event.eventId] = { code, at: Date.now() }
          })
        })
        // An account refusal is answered once, best effort; its events keep their failure code.
        const reply = error.refusalReply
        const channel = active.target.channel
        if (
          reply &&
          answered < active.events.length - 1 &&
          channel !== 'none' &&
          (channel !== 'slack' || this.config.slackEnabled)
        ) {
          try {
            await (await this.prepareDelivery(active.target, reply))()
          } catch (sendError) {
            this.log.warn('[inkbox] could not send the refusal reply', sendError)
          }
        }
      }
    } finally {
      if (queue.active === active) queue.active = undefined
      if (queue.buffered.length > 0 && !this.closing) {
        const task = this.runBatch(routeKey, queue)
        this.track(task)
      }
    }
  }

  /** A failed run fails its inbound tasks unless they were already settled or are waiting on the caller. */
  private async failOpenA2ATasks(taskIds: ReadonlySet<string>, reply?: string): Promise<void> {
    for (const taskId of taskIds) {
      try {
        const identity = this.identity
        if (identity === undefined) return
        const task = await identity.a2aTask(taskId)
        if (task.state !== 'submitted' && task.state !== 'working') continue
        await identity.a2aReply(taskId, { intent: 'fail', text: reply ?? A2A_RUN_FAILED_REASON })
      } catch (error) {
        this.log.warn('[inkbox] could not fail A2A task after a failed run', error)
      }
    }
  }

  private async deliver(target: ReplyTarget, response: string): Promise<string | undefined> {
    const identity = this.identity
    if (identity === undefined) throw new Error('Gateway identity is unavailable')
    switch (target.channel) {
      case 'email':
        return (
          await identity.sendEmail({
            to: [target.to],
            subject: target.subject,
            bodyText: response,
            ...(target.inReplyToMessageId ? { inReplyToMessageId: target.inReplyToMessageId } : {}),
          })
        )?.id
      case 'sms':
        if (target.conversationId !== undefined)
          return (await identity.sendText({ conversationId: target.conversationId, text: response }))?.id
        else if (target.to !== undefined) await identity.sendText({ to: target.to, text: response })
        else throw new Error('SMS reply target is missing both conversation and recipient')
        return
      case 'imessage': {
        const text = toIMessagePlainText(response)
        if (!text) return
        return (
          await identity.sendIMessage({
            conversationId: target.conversationId,
            text,
          })
        )?.id
      }
      case 'whatsapp':
        return (await identity.sendWhatsApp({ conversationId: target.conversationId, text: response }))?.id
      case 'slack':
        if (this.client === undefined) throw new Error('Gateway client is unavailable')
        await sendSlackReply(this.client, target, response)
        return
      case 'none':
        return
    }
  }

  private startTyping(conversationId: string): void {
    if (this.typingPulses.has(conversationId)) return
    const pulse: TypingPulse = { deadline: Date.now() + IMESSAGE_TYPING_MAX_MS }
    this.typingPulses.set(conversationId, pulse)
    this.track(this.sendTypingPulse(conversationId, pulse))
  }

  private async sendTypingPulse(conversationId: string, pulse: TypingPulse): Promise<void> {
    if (this.closing || this.typingPulses.get(conversationId) !== pulse) return
    if (Date.now() >= pulse.deadline) {
      this.stopTyping(conversationId)
      return
    }
    try {
      await this.identity?.sendIMessageTyping(conversationId)
    } catch (error) {
      this.log.warn('[inkbox] iMessage typing pulse failed', error)
    }
    if (this.closing || this.typingPulses.get(conversationId) !== pulse) return
    const delay = Math.min(IMESSAGE_TYPING_REFRESH_MS, Math.max(0, pulse.deadline - Date.now()))
    pulse.timer = setTimeout(() => this.track(this.sendTypingPulse(conversationId, pulse)), delay)
  }

  private stopTyping(conversationId: string): void {
    const pulse = this.typingPulses.get(conversationId)
    if (!pulse) return
    if (pulse.timer) clearTimeout(pulse.timer)
    this.typingPulses.delete(conversationId)
  }

  private stopTypingForEvents(events: readonly RoutedEvent[]): void {
    for (const event of events) if (event.typingConversationId) this.stopTyping(event.typingConversationId)
  }

  private stopAllTyping(): void {
    for (const conversationId of this.typingPulses.keys()) this.stopTyping(conversationId)
  }

  resumeDeliveries(): void {
    for (const pending of Object.values(this.state.snapshot().preparations)) this.enqueueConversation(pending)
    for (const [deliveryId, pending] of Object.entries(this.state.snapshot().deliveries)) {
      this.scheduleDelivery(deliveryId, Math.max(0, pending.nextAttemptAt - Date.now()))
    }
    for (const item of this.inbound.values()) this.scheduleInbound(item)
  }

  private scheduleDelivery(deliveryId: string, delay: number): void {
    if (this.closing || this.deliveryTimers.has(deliveryId)) return
    const timer = setTimeout(() => {
      this.deliveryTimers.delete(deliveryId)
      const task = this.attemptDelivery(deliveryId)
      this.track(task)
    }, delay)
    this.deliveryTimers.set(deliveryId, timer)
  }

  private async attemptDelivery(deliveryId: string): Promise<void> {
    if (this.closing || this.activeDeliveries.has(deliveryId)) return
    const pending = this.state.snapshot().deliveries[deliveryId]
    if (pending === undefined || pending.state !== 'ready') return
    // A disabled channel keeps its saved reply unsubmitted until it is enabled again.
    if (pending.target.channel === 'slack' && !this.config.slackEnabled) return
    this.activeDeliveries.add(deliveryId)
    try {
      let send: () => Promise<string | undefined>
      try {
        send = await this.prepareDelivery(pending.target, pending.response)
      } catch (error) {
        // Nothing was sent: a temporary read retries, anything else is refused.
        const retryable = retryableRead(error)
        this.log.warn(
          retryable
            ? '[inkbox] delivery check failed; retry scheduled'
            : '[inkbox] delivery refused before sending',
        )
        const next = await this.state.mutate((state) => {
          const current = state.deliveries[deliveryId]
          if (current === undefined) return undefined
          current.attempts += 1
          if (!retryable) {
            current.state = 'rejected'
            return undefined
          }
          current.nextAttemptAt = Date.now() + deliveryRetryDelay(current.attempts)
          return current.nextAttemptAt
        })
        if (next !== undefined) this.scheduleDelivery(deliveryId, Math.max(0, next - Date.now()))
        return
      }
      await this.state.mutate((state) => {
        const current = state.deliveries[deliveryId]
        if (current) current.state = 'submitted'
      })
      const sentId = await send()
      await this.state.mutate((state) => {
        const current = state.deliveries[deliveryId]
        if (current === undefined) return
        const now = Date.now()
        if (sentId && current.nativeReply) {
          const route = state.routes[current.nativeReply.routeKey]
          if (route) {
            route.replies ??= {}
            route.replies[current.nativeReply.messageId] = sentId
          }
        }
        for (const eventId of current.eventIds) state.replied[eventId] = now
        delete state.deliveries[deliveryId]
      })
    } catch (error) {
      const retryable = error instanceof InkboxAPIError && error.statusCode === 429
      const rejected =
        error instanceof InkboxAPIError &&
        error.statusCode >= 400 &&
        error.statusCode < 500 &&
        ![408, 409].includes(error.statusCode)
      this.log.warn(
        retryable
          ? '[inkbox] delivery rejected; retry scheduled'
          : '[inkbox] delivery outcome requires attention',
      )
      const next = await this.state.mutate((state) => {
        const current = state.deliveries[deliveryId]
        if (current === undefined) return undefined
        current.state = retryable ? 'ready' : rejected ? 'rejected' : 'uncertain'
        current.attempts += 1
        if (!retryable) return undefined
        current.nextAttemptAt = Date.now() + deliveryRetryDelay(current.attempts)
        return current.nextAttemptAt
      })
      if (next !== undefined) this.scheduleDelivery(deliveryId, Math.max(0, next - Date.now()))
    } finally {
      this.activeDeliveries.delete(deliveryId)
    }
  }

  /** Checks that must pass before a reply is marked submitted; the returned function sends it. */
  private async prepareDelivery(
    target: ReplyTarget,
    response: string,
  ): Promise<() => Promise<string | undefined>> {
    if (target.channel !== 'slack') return () => this.deliver(target, response)
    if (this.client === undefined) throw new Error('Gateway client is unavailable')
    const send = await prepareSlackReply(this.client, target, response)
    return async () => {
      await send()
      return undefined
    }
  }

  private async askHuman(
    agent: Agent,
    prompt: string,
    _kind: 'approval' | 'question',
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const routeKey = this.agents.routeForAgent(agent)
    if (routeKey === undefined) throw new Error('No active Inkbox route owns this agent')
    const active = this.queues.get(routeKey)?.active
    const owner = slackOwned(active) ? active : undefined
    // The route is reserved here, synchronously: a concurrent prompt is refused before
    // anything is sent. The reservation accepts no answer until it is activated.
    // A Slack-owned prompt is cancelled by its request or turn from here on, before
    // activation. Other prompts keep the route through the send and observe the
    // request only once activated, as before.
    const reservation = this.prompts.reserve(
      routeKey,
      owner?.author,
      owner ? [signal, owner.abort.signal] : [],
    )
    if (reservation === undefined)
      throw new Error('Another Inkbox interaction is already pending for this route')
    try {
      // Prompts follow the latest target, as before, except that a Slack-owned turn keeps
      // its own target and a Slack message waiting behind a running turn never takes over
      // that turn's prompt.
      const latest = this.latestTargets.get(routeKey)
      const target = active && (owner || latest?.channel === 'slack') ? active.target : latest
      if (target === undefined || target.channel === 'none')
        throw new Error('The active route has no reply channel')
      // A Slack prompt with no Slack-owned turn to bind it to is never sent: anyone in the thread could answer it.
      if (target.channel === 'slack' && owner === undefined) {
        // The gateway logger has no debug level, so this routine outcome is logged at info.
        this.log.info('[inkbox] Slack prompt not sent: no running Slack turn owns it')
        reservation.release()
        return undefined
      }
      if (target.channel !== 'slack') {
        // Other channels keep the base order: send, then accept answers.
        await this.deliver(target, prompt)
        return await reservation.activate(this.config.permissionTimeoutMs, signal)
      }
      if (this.client === undefined) throw new Error('Gateway client is unavailable')
      // The connection is checked before the prompt can accept an answer. Each prompt gets its own send key.
      // A cancellation, stop or shutdown during the check settles the prompt at once.
      const preparing = prepareSlackReply(this.client, target, prompt, randomUUID())
      preparing.catch(() => {})
      const send = await Promise.race([preparing, reservation.cancelled.then(() => undefined)])
      if (send === undefined) throw new PromptCancelled('Slack prompt cancelled')
      // A read that finishes late can never send a prompt cancelled meanwhile.
      if (reservation.released || this.closing || signal?.aborted || owner?.abort.signal.aborted)
        throw new PromptCancelled('Slack prompt cancelled')
      // Activated just before the send, so an owner's answer that arrives while the
      // send is outstanding is not lost.
      const answer = reservation.activate(this.config.permissionTimeoutMs)
      answer.catch(() => {})
      await send()
      return await answer
    } catch (error) {
      // Only this prompt's reservation is released.
      reservation.release(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }

  private async reconcileSubscriptions(publicUrl: string): Promise<void> {
    if (this.client === undefined || this.identity === undefined)
      throw new Error('Gateway client is unavailable')
    const url = `${publicUrl.replace(/\/$/, '')}/webhook`
    const specs: Array<{
      owner: { mailboxId?: string; phoneNumberId?: string; agentIdentityId?: string }
      events: readonly string[]
    }> = []
    if (this.identity.mailbox?.id)
      specs.push({ owner: { mailboxId: this.identity.mailbox.id }, events: EVENT_TYPES.email })
    if (this.identity.phoneNumber?.id)
      specs.push({ owner: { phoneNumberId: this.identity.phoneNumber.id }, events: EVENT_TYPES.sms })
    specs.push({ owner: { agentIdentityId: this.identity.id }, events: [TRANSCRIPTION_FINISHED] })
    specs.push({ owner: { agentIdentityId: this.identity.id }, events: EVENT_TYPES.imessage })
    specs.push({ owner: { agentIdentityId: this.identity.id }, events: EVENT_TYPES.whatsapp })
    specs.push({ owner: { agentIdentityId: this.identity.id }, events: EVENT_TYPES.call })
    specs.push({ owner: { agentIdentityId: this.identity.id }, events: EVENT_TYPES.a2a })

    for (const spec of specs) {
      const transcription = spec.events.includes(TRANSCRIPTION_FINISHED)
      const whatsapp = spec.events === EVENT_TYPES.whatsapp
      const filter = {
        ...spec.owner,
        url,
        ...(transcription || whatsapp ? { scope: 'identity' as const } : {}),
      }
      const subscriptions = this.client.webhooks.subscriptions
      const existing = await subscriptions.list(filter)
      const match = existing.find((subscription) =>
        subscription.eventTypes.some((event) => spec.events.includes(event)),
      )
      if (match !== undefined) {
        if (transcription || whatsapp) continue // Preserve other events on a shared receiver.
        const same =
          match.eventTypes.length === spec.events.length &&
          spec.events.every((event) => match.eventTypes.includes(event))
        if (!same) await this.client.webhooks.subscriptions.update(match.id, { eventTypes: [...spec.events] })
        continue
      }
      const created = await subscriptions
        .create({
          ...spec.owner,
          url,
          eventTypes: [...spec.events],
        })
        .catch(async (error: unknown) => {
          if (transcription && transcriptionEventUnsupported(error)) {
            this.log.warn('[inkbox] transcription callbacks are unavailable on this API version')
            return undefined
          }
          if (!whatsapp || !(error instanceof InkboxAPIError) || error.statusCode !== 409) throw error
          const rows = await subscriptions.list(filter)
          if (!rows.some((row) => row.eventTypes.includes('whatsapp.received'))) throw error
          return undefined
        })
      if (!created) continue
      if (created.signingKey !== null && this.signingKey === undefined) {
        const { credentialRef } = await import('@deepseek-ai/dsh-credentials')
        await this.ctx.credentials.set(credentialRef(this.config.signingKeyRef), created.signingKey)
        this.signingKey = created.signingKey
      }
    }
    if (this.config.slackEnabled) await reconcileSlackSubscription(this.client, this.identity.id, url)
  }

  private track(promise: Promise<void>): void {
    this.inflight.add(promise)
    void promise.finally(() => this.inflight.delete(promise))
  }

  private claimCallReconciliation(callId: string): Promise<boolean> {
    const marker = `call-reconciled:${callId}`
    return this.state.mutate((state) => {
      if (state.seen[marker] !== undefined) return false
      state.seen[marker] = Date.now()
      return true
    })
  }

  private async writeStatus(ready: boolean): Promise<void> {
    const path = join(this.config.stateDir, 'status.json')
    await writeFile(path, `${JSON.stringify({ ...this.status(), ready })}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  }
}

/** A turn started by a Slack message; it owns its target, prompts and stops. */
function slackOwned(active: Queue['active']): boolean {
  return active?.events[0]?.channel === 'slack'
}

/** The Slack participant who owns a turn; other channels keep the latest author. */
function slackAuthor(event: RoutedEvent): ReplyAuthor | undefined {
  return event.channel === 'slack' && event.sender !== undefined
    ? { channel: 'slack', sender: event.sender }
    : undefined
}

export function isSilentResponse(response: string): boolean {
  return response.trim().endsWith('[SILENT]')
}

// Reads made before a Slack message is admitted. A timeout, network failure,
// 408, 429 or 5xx leaves the message unadmitted so it can be delivered again; a
// denial and every other error stay final.
async function readBeforeAdmission<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof SlackConnectionDenied || !retryableRead(error)) throw error
    throw new VoiceNoteNotAdmitted('Slack is temporarily unavailable.', { cause: error })
  }
}

/** A prompt cancelled by its request or its turn before it was sent. */
class PromptCancelled extends Error {}

function deliveryRetryDelay(attempt: number): number {
  return Math.min(3_600_000, 1_000 * 2 ** Math.min(attempt - 1, 12))
}

function renderTranscript(transcript: readonly TranscriptTurn[]): string {
  if (transcript.length === 0) return '(No final transcript was available.)'
  return transcript.map((turn) => `${turn.party === 'agent' ? 'Agent' : 'Caller'}: ${turn.text}`).join('\n')
}

function endedCallId(payload: Record<string, unknown>): string | undefined {
  if (payload.event_type !== 'call.ended') return undefined
  const data =
    typeof payload.data === 'object' && payload.data !== null ? (payload.data as Record<string, unknown>) : {}
  const call =
    typeof data.call === 'object' && data.call !== null ? (data.call as Record<string, unknown>) : {}
  const value = call.id ?? data.call_id
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
