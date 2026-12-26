import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  createUserMessage,
  deepFreeze,
  type GenerateOptions,
  isAgentLoopRequest,
  type LlmAdapter,
  LlmError,
  type Message,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { AgentManager } from './agent-manager.js'
import { renderChannelEvent } from './channel-instructions.js'
import type { ResolvedConfig } from './config.js'
import type { ConversationContext, ConversationRuntime, HistoryItem, Live } from './conversation.js'
import { type RoutedEvent, routeWebhook } from './routing.js'
import type { StateStore } from './state.js'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function conversationEvent(live: Live, routingKey: string) {
  const event = routeWebhook(live, routingKey, false)
  if (!event || !['sms', 'imessage', 'whatsapp', 'email'].includes(event.channel)) return
  if (!event.messageId || !event.sender) return
  return event
}

export class AlreadySubmitted extends Error {}

interface Receipt {
  id: string
  eventId: string
  fingerprint: string
  revision?: string
}

function receiptOf(message: Message) {
  const source = message.source
  if (
    message.role === 'user' &&
    source.kind === 'plugin' &&
    source.plugin === 'inkbox' &&
    'receipt' in source
  )
    return source.receipt as Receipt
}

// A receipt is useful only while the corresponding native message is still on the active surface.
function knownIds(messages: Message[], history: HistoryItem[], replies: Record<string, string> = {}) {
  const known: string[][] = []
  const byId = new Map(history.map((item) => [item.id, item]))
  for (const message of messages) {
    if (message.role === 'assistant') {
      const id = replies[message.id]
      if (!id) continue
      const item = byId.get(id)
      if (item?.direction !== 'outbound') continue
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
        .trim()
      if (item.text === text) known.push([item.id, item.revision])
    } else {
      const receipt = receiptOf(message)
      if (!receipt) continue
      const item = byId.get(receipt.id)
      if (
        item?.direction === 'inbound' &&
        (!receipt.revision || receipt.revision === item.revision) &&
        receipt.fingerprint === digest([item.speaker, item.text])
      )
        known.push([item.id, item.revision])
    }
  }
  return known
}

interface ActiveTurn {
  agent: Agent
  input: UserMessage
  refresh: () => Promise<ConversationContext>
  replies: Record<string, string> | undefined
  generation: number
  cursor: number
  anchor: string
  signal?: AbortSignal
  projecting: boolean
  dispatched: boolean
}

// Only native reductions can move the input anchor during the same agent turn.
function followCompaction(active: ActiveTurn) {
  const { events, surface } = active.agent.session
  if (active.generation === surface.replaceGeneration) return
  let generation = active.generation
  for (let i = active.cursor; i < events.length; i++) {
    const event = events[i]!
    if (!('surfaceOp' in event) || typeof event.surfaceOp !== 'object') continue
    const marker = events[i - 1]
    if (event.type === 'user/message' && String(marker?.type) === 'compaction/summary') {
      if (
        event.sourceEventSeqs?.some((seq) => {
          const prior = events[seq]
          return prior?.type === 'user/message' && prior.data.id === active.anchor
        })
      )
        active.anchor = event.data.id
    } else if (event.type !== 'tool/result' || String(marker?.type) !== 'compaction/prune') {
      throw new Error('Conversation changed during submission')
    }
    generation++
  }
  if (generation !== surface.replaceGeneration) throw new Error('Conversation changed during submission')
  active.generation = generation
  active.cursor = events.length
}

function overflow() {
  return new LlmError('Conversation exceeds the available model context', CONTEXT_WINDOW_EXCEEDED_CODE)
}

export interface ConversationInput {
  message: UserMessage
  current(): boolean
  rejected(): boolean
  replyId(): string | undefined
}

type Run = (event: RoutedEvent, input: ConversationInput) => Promise<void>

/** Compose with the selected adapter at registration, outside the replayable loop request. */
export class NativeConversationRuntime implements ConversationRuntime {
  private readonly lanes = new Map<string, Promise<void>>()
  private readonly turns = new Map<string, ActiveTurn>()

  constructor(
    private readonly ctx: Context,
    private readonly agents: AgentManager,
    private readonly state: StateStore,
    private readonly config: ResolvedConfig,
    private readonly provider: string,
    private readonly run: Run,
  ) {}

  adapter(base: LlmAdapter): LlmAdapter {
    return {
      providerInfo: (provider) => base.providerInfo(provider),
      providerRetryPolicy: (provider) => base.providerRetryPolicy(provider),
      listModels: (provider) => base.listModels(provider),
      resolveModel: (...args) => base.resolveModel(...args),
      stream: (options) => base.stream(options),
      prepareCall: async (...args) => {
        const call = await base.prepareCall(...args)
        return {
          model: call.model,
          stream: (options) => {
            const active = options.sessionId && this.turns.get(options.sessionId)
            if (!active || options.purpose) return call.stream(options)
            return this.stream(active, options, call.model.context?.contextWindow, (request) =>
              call.stream(request),
            )
          },
        }
      },
    }
  }

  private async *stream(
    active: ActiveTurn,
    request: GenerateOptions,
    window: number | undefined,
    send: (options: GenerateOptions) => AsyncIterable<StreamChunk>,
  ): AsyncIterable<StreamChunk> {
    active.projecting = true
    active.dispatched = false
    if (!isAgentLoopRequest(request) || !active.signal || request.signal !== active.signal)
      throw new Error('Conversation changed during submission')
    followCompaction(active)
    const index = request.messages.findIndex((message) => message.id === active.anchor)
    if (index < 0) throw new Error('Conversation changed during submission')
    if (!window || !request.maxTokens) throw new Error('Conversation model capacity unavailable')
    const meter = this.ctx.get('tokenMeter') as
      | {
          measure(session: Agent['session']): { totalTokens: number }
        }
      | undefined
    // Match the native text estimate when the optional meter isn't installed.
    const tokens =
      meter?.measure(active.agent.session).totalTokens ?? Math.ceil(JSON.stringify(request).length / 4)
    const remaining = window - request.maxTokens - tokens
    const messages = request.messages.slice()
    if (remaining < 0) throw overflow()
    // Refresh even when the previous request had no background. A failed
    // lookup must never reuse a projection from an earlier step.
    const context = await active.refresh().catch(() => undefined)
    if (
      !request.sessionId ||
      this.turns.get(request.sessionId) !== active ||
      request.signal !== active.signal ||
      active.signal.aborted ||
      active.agent.session.surface.replaceGeneration !== active.generation
    )
      throw new Error('Conversation changed during submission')
    if (context && active.anchor === active.input.id) {
      const known = knownIds(messages.slice(0, index), context.history, active.replies)
      // Refit against the assembled prompt and tools, including the JSON string escaping.
      let budget = 8000
      for (;;) {
        const background = context.render(known, budget)
        if (!background) break
        const recall = createUserMessage({
          content: [{ type: 'text', text: background }],
          source: { kind: 'plugin', plugin: 'inkbox', form: 'recall' },
        })
        if (Buffer.byteLength(JSON.stringify(recall)) + 1 <= remaining) {
          messages.splice(index, 0, recall)
          break
        }
        if (!budget) break
        budget = Math.floor(Math.min(budget, remaining) / 2)
      }
    }
    const projected = deepFreeze({ ...request, messages })
    active.dispatched = true
    try {
      for await (const chunk of send(projected)) {
        if (chunk.type !== 'finish') yield chunk
        else {
          // A transport error or an opaque replay envelope can contain the request.
          if (chunk.reason.kind === 'error' && chunk.reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE)
            throw overflow()
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') throw new Error()
          yield { type: 'finish', reason: chunk.reason }
        }
      }
    } catch (error) {
      if (error instanceof LlmError && error.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
        active.dispatched = false
        throw overflow()
      }
      throw new Error('Conversation request failed')
    }
  }

  async withSession(
    route: string,
    turn: Parameters<ConversationRuntime['withSession']>[1],
    revision?: string,
  ) {
    const previous = this.lanes.get(route) ?? Promise.resolve()
    const work = previous.then(async () => {
      const agent = await this.agents.get(route)
      await agent.whenIdle()
      const { session } = agent
      if (
        agent.inbox.hasPending ||
        agent.options.provider !== this.provider ||
        this.ctx.sessions.get(session.id) !== session
      )
        throw new Error('Conversation session unavailable')
      const generation = session.surface.replaceGeneration
      const state = this.state.snapshot()
      await turn({
        submit: async (live, refresh) => {
          const event = conversationEvent(live, state.routingKey)
          if (!event) throw new Error('Conversation channel unavailable')
          // A compacted input no longer supplies context, but still proves submission.
          for (const entry of session.events) {
            if (entry.type !== 'user/message') continue
            const receipt = receiptOf(entry.data)
            if (receipt && (receipt.id === event.messageId || receipt.eventId === live.id))
              throw new AlreadySubmitted('Conversation input already submitted')
          }
          const input = createUserMessage({
            content: [{ type: 'text', text: renderChannelEvent(event, this.config) }],
            source: {
              kind: 'plugin',
              plugin: 'inkbox',
              receipt: {
                id: event.messageId,
                eventId: live.id,
                ...(revision ? { revision } : {}),
                fingerprint: digest([event.sender, event.replyText]),
              },
            },
          })
          event.routeKey = route
          const active: ActiveTurn = {
            agent,
            input,
            refresh,
            replies: state.routes[route]?.replies,
            generation,
            cursor: session.events.length,
            anchor: input.id,
            projecting: false,
            dispatched: false,
          }
          let owner: number | undefined
          const dispose = agent.ctx.on('agent/pre-step', async (step, next) => {
            // A background job can start a fresh turn before the agent settles.
            if (owner !== undefined && step.turn !== owner) this.turns.delete(session.id)
            const decision = await next()
            if (decision.kind === 'enter' && decision.messages.some((message) => message.id === input.id)) {
              owner = step.turn
              active.signal = step.signal
            }
            return decision
          })
          this.turns.set(session.id, active)
          const first = session.seq
          try {
            await this.run(event, {
              message: input,
              current: () =>
                agent.session === session &&
                this.ctx.sessions.get(session.id) === session &&
                agent.options.provider === this.provider &&
                session.surface.replaceGeneration === generation,
              rejected: () => active.projecting && !active.dispatched,
              replyId() {
                if (!active.dispatched) throw new Error('Conversation request was not dispatched')
                const reply = session.events
                  .slice(first)
                  .findLast((event) => event.type === 'assistant/message')
                return reply?.data.message.id
              },
            })
          } finally {
            this.turns.delete(session.id)
            dispose()
          }
        },
      })
    })
    const tail = work.catch(() => {})
    this.lanes.set(route, tail)
    try {
      await work
    } finally {
      if (this.lanes.get(route) === tail) this.lanes.delete(route)
    }
  }
}
