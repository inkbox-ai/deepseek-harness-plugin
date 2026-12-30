import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import DefaultModel from '@deepseek-ai/dsh-agent-default-model'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Compact from '@deepseek-ai/dsh-compaction-basic'
import Prune from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import LlmRuntime, {
  CallId,
  createUserMessage,
  type GenerateOptions,
  LlmAdapter,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  DeepSeekAdapter,
  type DeepSeekAdapterOptions,
  resolveAdapterOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import SessionStore from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Meter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { Gateway } from '../src/gateway.js'
import type { InkboxRuntime } from '../src/runtime.js'

const sdk = '@inkbox/sdk/conversation'
const available = await import(sdk).then(
  () => true,
  (error) => {
    if (process.env.INKBOX_REQUIRE_CONVERSATION) throw error
    if (
      error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ||
      error.message.includes('Missing "./conversation" specifier')
    )
      return false
    throw error
  },
)
const activation = randomUUID()
const sender = '+12025550123'
function item(id: string, text: string, outbound = false) {
  return {
    id,
    revision: '1',
    direction: outbound ? ('outbound' as const) : ('inbound' as const),
    speaker: outbound ? 'Agent' : sender,
    at: '2026-01-01T00:00:00Z',
    text,
  }
}
const sources = new Map<string, unknown>()
function delivery(letter: string, id: string, text: string, history: ReturnType<typeof item>[] = []) {
  const event = `evt_${letter.repeat(64)}`
  const payload = {
    id: event,
    event_type: 'imessage.received',
    data: { message: { id, content: text, sender_number: sender, conversation_id: 'thread' } },
    hosted_delivery: {
      version: 1,
      starts_agent: true,
      activation_id: activation,
      event_id: event,
      conversation: {
        version: 1,
        mode: 'persistent',
        organization_id: 'example',
        identity_id: 'agent',
        activation_id: activation,
        execution_id: randomUUID(),
        scope_revision: 'one',
        trigger_id: event,
        channel: 'imessage',
        conversation_id: 'thread',
        live_ids: [id],
        history,
        facts: [] as string[],
        memories: [] as string[],
        recent: [],
        truncated: false,
      },
    },
  }
  sources.set(event, payload)
  return payload
}

class Capture extends LlmAdapter {
  requests: GenerateOptions[] = []
  fail = false
  async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, defaultMaxTokens: 512, context: { contextWindow: 64000 } }
  }
  async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(request)
    if (this.fail) throw new Error(JSON.stringify(request.messages))
    const text = 'answer'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: { response: JSON.stringify(request.messages) },
    }
  }
}

async function open(stateDir: string, adapter: LlmAdapter) {
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(DefaultModel, { provider: 'fixture', model: 'test' })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(stateDir, 'sessions'), compression: 'none' })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentLoop)
  const sendIMessage = vi.fn(async () => ({ id: 'outbound' }))
  const refreshHostedConversation = vi.fn(async ({ eventId }: { eventId: string }) => sources.get(eventId))
  const runtime = {
    getIdentity: async () => ({
      refreshHostedConversation,
      id: 'agent',
      sendIMessage,
      sendIMessageTyping: async () => {},
    }),
    getClient: async () => ({}),
    resolveSigningKey: async () => 'example',
  }
  const gateway = new Gateway(
    ctx,
    runtime as unknown as InkboxRuntime,
    resolveConfig({ stateDir, workspace: stateDir }),
  )
  await gateway.initialize()
  const unregister = gateway.registerConversationAdapter('fixture', adapter)
  return {
    ctx,
    gateway,
    sendIMessage,
    refreshHostedConversation,
    close: async () => {
      await gateway.close()
      unregister()
      await ctx.fiber.dispose()
    },
  }
}

afterEach(() => {
  sources.clear()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.skipIf(!available)(
  'keeps background outside the native log and reconciles active inputs and sent replies after reopen',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', root)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
    const adapter = new Capture()
    let host = await open(root, adapter)
    try {
      const batch = delivery('a', 'one', 'first question')
      batch.hosted_delivery.conversation.live_ids.push('fragment')
      expect((await host.gateway.dispatchVerified(batch, 'inkbox')).status).toBe(503)
      expect(host.gateway.eventState(batch.id)).toBe('absent')
      const first = delivery('a', 'one', 'first question', [item('old', 'old text')])
      first.hosted_delivery.conversation.memories.push('temporary note')
      expect((await host.gateway.dispatchVerified(first, 'inkbox')).status).toBe(202)
      await vi.waitFor(() => expect(host.gateway.eventState(first.id)).toBe('completed'))
      expect(host.sendIMessage).toHaveBeenCalledWith({ conversationId: 'thread', text: 'answer' })
      expect(adapter.requests).toHaveLength(1)
      const initial = adapter.requests[0]?.messages ?? []
      expect(JSON.stringify(initial[0])).toContain('old text')
      expect(JSON.stringify(initial[0])).toContain('temporary note')
      expect(JSON.stringify(initial[1])).toContain('first question')
      const session = host.ctx.sessions.list()[0]
      if (!session) throw new Error('Missing native session')
      const path = host.ctx.sessionPersistence.locate(session.header)?.path
      if (!path) throw new Error('Missing native path')
      await host.gateway.state.mutate((state) => {
        state.seen[first.id] = 1
        state.replied[first.id] = 1
      })
      await host.close()
      host = await open(root, adapter)
      expect(host.gateway.eventState(first.id)).toBe('completed')
      expect((await host.gateway.dispatchVerified(first, 'inkbox')).status).toBe(200)
      expect(
        (await host.gateway.dispatchVerified(delivery('b', 'one', 'first question'), 'inkbox')).status,
      ).toBe(200)
      const next = delivery('c', 'two', 'second question', [
        item('one', 'first question'),
        item('outbound', 'answer', true),
        item('other', 'first question'),
      ])
      expect((await host.gateway.dispatchVerified(next, 'inkbox')).status).toBe(202)
      await vi.waitFor(() => expect(host.gateway.eventState(next.id)).toBe('completed'))
      expect(adapter.requests).toHaveLength(2)
      const resumed = adapter.requests[1]?.messages ?? []
      expect(adapter.requests[1]?.sessionId).toBe(session.id)
      expect(JSON.stringify(resumed)).not.toMatch(/temporary note|old text/)
      const recall = resumed[2]?.content[0]
      if (recall?.type !== 'text') throw new Error('Missing background')
      expect(JSON.parse(recall.text.slice(recall.text.indexOf('[')))).toEqual([
        item('other', 'first question'),
      ])
      expect(JSON.stringify(resumed[3])).toContain('second question')
      const active = host.ctx.sessions.list()[0]
      expect(active?.events.filter((event) => event.type === 'turn/start')).toHaveLength(2)
      expect(active?.deriveMessages()).toHaveLength(4)
      expect(await readFile(path, 'utf8')).not.toMatch(/temporary note|old text|Earlier correspondence/)
      expect(await readFile(join(root, 'gateway-state.json'), 'utf8')).not.toMatch(/temporary note|old text/)
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(!available)('refreshes each tool step and drops erased or unavailable background', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
  const event = delivery('a', 'one', 'live question', [item('old', 'prior detail')])
  const bundle = event.hosted_delivery.conversation
  bundle.memories.push('erased note')
  class Steps extends Capture {
    override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
      if (this.requests.length === 3) {
        yield* super.stream(request)
        return
      }
      this.requests.push(request)
      if (this.requests.length === 1) bundle.memories = []
      if (this.requests.length === 2)
        host.refreshHostedConversation.mockRejectedValueOnce(new Error('offline'))
      if (this.requests.length === 3) bundle.scope_revision = 'changed'
      const id = CallId(`call-${this.requests.length}`)
      const name = 'lookup'
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  }
  const adapter = new Steps()
  const host = await open(root, adapter)
  try {
    const initial = structuredClone(event)
    initial.hosted_delivery.conversation.memories = ['queued note']
    host.refreshHostedConversation.mockResolvedValueOnce(initial)
    expect((await host.gateway.dispatchVerified(initial, 'inkbox')).status).toBe(202)
    await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'))
    expect(host.refreshHostedConversation).toHaveBeenCalledTimes(5)
    expect(adapter.requests).toHaveLength(4)
    expect(JSON.stringify(adapter.requests)).not.toContain('queued note')
    expect(JSON.stringify(adapter.requests[0])).toContain('erased note')
    expect(JSON.stringify(adapter.requests[1])).toContain('prior detail')
    expect(JSON.stringify(adapter.requests.slice(1))).not.toContain('erased note')
    expect(JSON.stringify(adapter.requests.slice(2))).not.toContain('prior detail')
    expect(host.sendIMessage).toHaveBeenCalledOnce()
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('holds pending native inputs across restart and keeps failed request data out of replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  const adapter = new Capture()
  let host = await open(root, adapter)
  const run = async (id: string) => {
    const runtime = host.gateway.conversationRuntime
    if (!runtime) throw new Error('Missing runtime')
    await runtime.withSession('thread', async (session) => {
      await session.submit(delivery('d', id, 'question'), async () => ({
        history: [],
        render: () => 'temporary detail',
      }))
    })
  }
  try {
    adapter.fail = true
    await run('one')
    expect(adapter.requests).toHaveLength(1)
    expect(JSON.stringify(adapter.requests[0])).toContain('temporary detail')
    expect(host.sendIMessage).not.toHaveBeenCalled()
    const session = host.ctx.sessions.list()[0]
    if (!session) throw new Error('Missing native session')
    const path = host.ctx.sessionPersistence.locate(session.header)?.path
    if (!path) throw new Error('Missing native path')
    expect(await readFile(path, 'utf8')).not.toContain('temporary detail')
    const agent = host.ctx.agents.get(session.id)
    if (!agent) throw new Error('Missing native agent')
    agent.send(
      createUserMessage({
        source: { kind: 'plugin', plugin: 'inkbox' },
        content: [{ type: 'text', text: 'pending question' }],
      }),
      'next-turn',
      false,
    )
    await host.ctx.sessions.flush(session)
    // A clean disposal clears the inbox. Resume the flushed prefix before disposal to simulate a crash.
    const original = host
    adapter.fail = false
    try {
      host = await open(root, adapter)
      await expect(run('two')).rejects.toThrow('Conversation session unavailable')
      expect(adapter.requests).toHaveLength(1)
      expect(host.sendIMessage).not.toHaveBeenCalled()
    } finally {
      await original.close()
    }
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('serializes overlapping inputs and matches receipts only on the current native surface', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  const adapter = new Capture()
  const host = await open(root, adapter)
  try {
    const runtime = host.gateway.conversationRuntime
    if (!runtime) throw new Error('Missing runtime')
    const history = [item('one', 'first question'), item('two', 'second question')]
    const known: unknown[] = []
    const run = async (letter: string, id: string, text: string, revision = '1') => {
      const current = history.map((entry) => ({ ...entry, revision }))
      await runtime.withSession(
        'thread',
        async (session) => {
          await session.submit(delivery(letter, id, text), async () => ({
            history: current,
            render: (ids) => {
              known.push(ids)
              return `temporary ${id}`
            },
          }))
        },
        revision,
      )
    }
    await Promise.all([run('a', 'one', 'first question'), run('b', 'two', 'second question')])
    expect(known).toEqual([[], [['one', '1']]])
    expect(adapter.requests).toHaveLength(2)
    expect(JSON.stringify(adapter.requests[1])).not.toContain('temporary one')
    expect(JSON.stringify(adapter.requests[1])).toContain('temporary two')
    const session = host.ctx.sessions.list()[0]
    if (!session) throw new Error('Missing native session')
    const [start, end] = session.surface.nodes
    if (start === undefined || end === undefined) throw new Error('Missing surface')
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'plugin', plugin: 'summary' },
        content: [{ type: 'text', text: 'summary' }],
      }),
      { surfaceOp: { op: 'replace', start, end }, sourceEventSeqs: [start, end] },
    )
    await run('c', 'three', 'third question')
    await run('d', 'four', 'fourth question', '2')
    expect(known.slice(2)).toEqual([[['two', '1']], []])
    expect(JSON.stringify(adapter.requests[2])).not.toMatch(/temporary two|first question/)
    await expect(run('e', 'one', 'old trigger')).rejects.toThrow('already submitted')
    await expect(run('a', 'new', 'old event')).rejects.toThrow('already submitted')
    expect(adapter.requests).toHaveLength(4)
    expect(JSON.stringify(session.events)).not.toContain('temporary')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('refits background only at the adapter and leaves the native request immutable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  const adapter = new Capture()
  const host = await open(root, adapter)
  try {
    const runtime = host.gateway.conversationRuntime
    if (!runtime) throw new Error('Missing runtime')
    const replayable: GenerateOptions[] = []
    host.ctx.on('llm/stream', (options, next) => {
      replayable.push(options)
      return next()
    })
    const render = vi.fn(() => 'short background').mockReturnValueOnce('oversize'.repeat(9000))
    await runtime.withSession('thread', async (session) => {
      await session.submit(delivery('a', 'one', 'live question'), async () => ({ history: [], render }))
    })
    expect(render).toHaveBeenCalledWith([], 4000)
    expect(replayable).toHaveLength(1)
    expect(Object.isFrozen(replayable[0]?.messages)).toBe(true)
    expect(JSON.stringify(replayable)).not.toMatch(/background|oversize/)
    expect(adapter.requests[0]?.messages).not.toBe(replayable[0]?.messages)
    expect(JSON.stringify(adapter.requests[0]?.messages[0])).toContain('short background')
    expect(adapter.requests[0]?.messages[1]).toEqual(replayable[0]?.messages[0])
    expect(host.sendIMessage).toHaveBeenCalledOnce()
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('sends separate background and live messages through the native chat adapter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  const wire: { messages: { role: string; content: string }[] }[] = []
  vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
    wire.push(JSON.parse(String(request.body)))
    const chunk = { choices: [{ index: 0, delta: { content: 'response' }, finish_reason: 'stop' }] }
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  const adapter = new DeepSeekAdapter({
    options: () => resolveAdapterOptions({ baseURL: 'https://example.test', thinking: 'disabled' }),
    resolveApiKey: async () => 'example',
    resolveUserId: () => randomUUID() as ReturnType<DeepSeekAdapterOptions['resolveUserId']>,
  })
  const host = await open(root, adapter)
  try {
    const runtime = host.gateway.conversationRuntime
    if (!runtime) throw new Error('Missing runtime')
    for (const id of ['a', 'b']) {
      await runtime.withSession('thread', async (session) => {
        await session.submit(delivery(id, id, 'live question'), async () => ({
          history: [],
          render: () => (id === 'a' ? 'read-only background' : ''),
        }))
      })
    }
    expect(wire).toHaveLength(2)
    expect(wire[0]?.messages.slice(-2)).toEqual([
      { role: 'user', content: 'read-only background' },
      { role: 'user', content: expect.stringContaining('live question') },
    ])
    expect(JSON.stringify(wire[1])).not.toContain('read-only background')
    expect(host.sendIMessage).toHaveBeenCalledTimes(2)
    const session = host.ctx.sessions.list()[0]
    if (!session) throw new Error('Missing native session')
    const path = host.ctx.sessionPersistence.locate(session.header)?.path
    if (!path) throw new Error('Missing native path')
    expect(await readFile(path, 'utf8')).not.toContain('read-only background')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!available)('answers a pending prompt without inheriting ordinary history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
  const adapter = new Capture()
  const host = await open(root, adapter)
  try {
    const { hosted_delivery, ...ordinary } = delivery('a', 'one', 'ordinary')
    await host.gateway.dispatchVerified(ordinary, 'inkbox')
    await vi.waitFor(() => expect(host.gateway.eventState(ordinary.id)).toBe('completed'), { timeout: 5000 })
    const session = host.ctx.sessions.list()[0]
    const agent = session && host.ctx.agents.get(session.id)
    if (!agent) throw new Error('Missing ordinary agent')
    const approval = host.gateway.askApproval(agent, 'Approve this request', AbortSignal.timeout(2500))
    await vi.waitFor(() => expect(host.sendIMessage).toHaveBeenCalledTimes(2))
    const answer = delivery('d', 'answer', 'YES')
    await host.gateway.dispatchVerified(answer, 'inkbox')
    await expect(approval).resolves.toBe('allowed-once')
    expect(host.gateway.eventState(answer.id)).toBe('completed')
    expect(adapter.requests).toHaveLength(1)
    const next = delivery('b', 'two', 'hydrated')
    await host.gateway.dispatchVerified(next, 'inkbox')
    await vi.waitFor(() => expect(host.gateway.eventState(next.id)).toBe('completed'))
    expect(adapter.requests[1]?.sessionId).not.toBe(adapter.requests[0]?.sessionId)
    expect(JSON.stringify(adapter.requests[1]?.messages)).not.toContain('ordinary')
    expect(host.ctx.sessions.list()).toHaveLength(2)
    const last = delivery('c', 'three', 'oversize'.repeat(40000))
    await host.gateway.dispatchVerified(last, 'inkbox')
    await vi.waitFor(() =>
      expect(host.gateway.eventState(last.id)).toEqual({ state: 'failed', code: 'model_unavailable' }),
    )
    expect(adapter.requests).toHaveLength(2)
    expect(host.sendIMessage).toHaveBeenLastCalledWith({
      conversationId: 'thread',
      text: expect.stringContaining('try again'),
    })
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!available)(
  'recovers an accepted message after resume fails, without replaying the old context',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', root)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
    const adapter = new Capture()
    let host = await open(root, adapter)
    try {
      const first = delivery('a', 'one', 'hello')
      await host.gateway.dispatchVerified(first, 'inkbox')
      await vi.waitFor(() => expect(host.gateway.eventState(first.id)).toBe('completed'))
      await host.close()
      host = await open(root, adapter)
      const resume = vi.spyOn(host.ctx.agents, 'resume').mockRejectedValueOnce(new Error('private error'))
      const event = delivery('b', 'two', 'live question', [item('prior', 'old context')])
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(202)
      await vi.waitFor(() => expect(host.gateway.state.snapshot().preparations[event.id]?.attempts).toBe(1))
      expect(resume).toHaveBeenCalledOnce()
      expect(host.gateway.eventState(event.id)).toBe('pending')
      expect(await readFile(join(root, 'gateway-state.json'), 'utf8')).not.toMatch(
        /old context|live question|private error/,
      )
      await host.close()
      host = await open(root, adapter)
      host.refreshHostedConversation.mockResolvedValue(
        delivery('b', 'two', 'live question', [item('prior', 'fresh history')]),
      )
      host.gateway.resumeDeliveries()
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(200)
      await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'), { timeout: 4000 })
      expect(host.sendIMessage).toHaveBeenCalledOnce()
      expect(adapter.requests).toHaveLength(2)
      expect(JSON.stringify(adapter.requests[1])).toContain('fresh history')
      expect(JSON.stringify(adapter.requests[1])).not.toContain('old context')
      expect(host.gateway.state.snapshot().preparations).toEqual({})
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(!available).each([true, false])(
  'settles exhausted preparation and rechecks notice authority (allowed=%s)',
  async (allowed) => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', root)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
    const adapter = new Capture()
    const host = await open(root, adapter)
    try {
      const get = vi.spyOn(host.gateway.agents, 'get').mockRejectedValue(new Error('session unavailable'))
      const event = delivery('c', 'three', 'hello')
      for (let i = 0; i < 5; i++) host.refreshHostedConversation.mockResolvedValueOnce(event)
      if (allowed) host.refreshHostedConversation.mockResolvedValueOnce(event)
      else host.refreshHostedConversation.mockRejectedValueOnce({ statusCode: 410 })
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(202)
      for (const [index, delay] of [1000, 5000, 30_000, 60_000].entries()) {
        // The snapshot can change before the async write completes and the
        // retry is armed. Advancing the clock then simulates a stalled write.
        await vi.waitFor(
          () => {
            expect(host.gateway.state.snapshot().preparations[event.id]?.attempts).toBe(index + 1)
            expect(host.gateway.activity().active).toBe(0)
          },
          { timeout: 4000 },
        )
        expect(host.gateway.eventState(event.id)).toBe('pending')
        await vi.advanceTimersByTimeAsync(delay)
      }
      await vi.waitFor(() => expect(host.gateway.activity().active).toBe(0))
      expect(host.gateway.eventState(event.id)).toEqual({ state: 'failed', code: 'native_dispatch_failed' })
      expect(get).toHaveBeenCalledTimes(5)
      expect(adapter.requests).toHaveLength(0)
      expect(host.sendIMessage).toHaveBeenCalledTimes(allowed ? 1 : 0)
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(200)
      expect(host.gateway.eventState(event.id)).toEqual({ state: 'failed', code: 'native_dispatch_failed' })
    } finally {
      vi.useRealTimers()
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(!available)(
  'never retries or sends a preparation refusal after ambiguous native submission',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', root)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
    const adapter = new Capture()
    const host = await open(root, adapter)
    try {
      const run = vi
        .spyOn(host.gateway.agents, 'runMessage')
        .mockImplementation(async (_route, _input, options) => {
          await options.beforeSubmit?.()
          throw new Error('native acceptance unknown')
        })
      const event = delivery('d', 'four', 'question')
      await host.gateway.dispatchVerified(event, 'inkbox')
      await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('uncertain'))
      host.gateway.resumeDeliveries()
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(200)
      expect(host.sendIMessage).not.toHaveBeenCalled()
      expect(host.gateway.state.snapshot().preparations).toEqual({})
      expect(run).toHaveBeenCalledOnce()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.skipIf(!available)('refreshes the first delivery and isolates changes of thread and access', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
  const adapter = new Capture()
  const host = await open(root, adapter)
  try {
    const first = delivery('a', 'first', 'initial request')
    first.hosted_delivery.conversation.facts = ['expired fact']
    host.refreshHostedConversation.mockResolvedValueOnce(
      delivery('a', 'first', 'initial request', [item('earlier', 'current background')]),
    )
    const other = delivery('b', 'second', 'another thread')
    other.data.message.conversation_id = other.hosted_delivery.conversation.conversation_id = 'other'
    const narrowed = delivery('c', 'third', 'narrower access')
    narrowed.hosted_delivery.conversation.scope_revision = 'two'
    for (const event of [first, other, narrowed]) {
      expect((await host.gateway.dispatchVerified(event, 'inkbox')).status).toBe(202)
      await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'))
    }
    expect(host.refreshHostedConversation).toHaveBeenCalledTimes(6)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('current background')
    expect(JSON.stringify(adapter.requests)).not.toContain('expired fact')
    expect(JSON.stringify(adapter.requests.slice(1))).not.toContain('initial request')
    expect(new Set(adapter.requests.map((request) => request.sessionId)).size).toBe(3)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!available)('moves pending work to the refreshed lane and rechecks it after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
  const adapter = new Capture()
  let host = await open(root, adapter)
  try {
    const first = delivery('a', 'one', 'removed message')
    await host.gateway.dispatchVerified(first, 'inkbox')
    await vi.waitFor(() => expect(host.gateway.eventState(first.id)).toBe('completed'))
    const event = delivery('b', 'two', 'new question', [item('one', 'removed message')])
    const fresh = structuredClone(event)
    fresh.hosted_delivery.conversation.scope_revision = 'history-changed'
    fresh.hosted_delivery.conversation.history = []
    Object.assign(fresh.data, { contacts: [{ id: 'linked', address: sender }] })
    host.refreshHostedConversation.mockResolvedValueOnce(fresh).mockRejectedValueOnce({ statusCode: 503 })
    await host.gateway.dispatchVerified(event, 'inkbox')
    await vi.waitFor(() => expect(host.gateway.state.snapshot().preparations[event.id]?.attempts).toBe(1))
    const pending = host.gateway.state.snapshot().preparations[event.id]
    expect(pending).toBeDefined()
    expect(host.gateway.state.snapshot().routes).not.toHaveProperty(pending?.routeKey ?? '')
    expect(adapter.requests).toHaveLength(1)
    expect(await readFile(join(root, 'gateway-state.json'), 'utf8')).not.toMatch(
      /removed message|new question/,
    )
    await host.close()
    host = await open(root, adapter)
    host.refreshHostedConversation.mockResolvedValue(fresh)
    host.gateway.resumeDeliveries()
    await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'), { timeout: 4000 })
    expect(host.refreshHostedConversation).toHaveBeenCalledTimes(2)
    expect(host.sendIMessage).toHaveBeenCalledOnce()
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[1]?.sessionId).not.toBe(adapter.requests[0]?.sessionId)
    expect(JSON.stringify(adapter.requests[1]?.messages)).not.toContain('removed message')
    expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('new question')
    expect(host.gateway.state.snapshot().preparations).toEqual({})
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!available)('handles a long message and a short follow-up after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
  const adapter = new Capture()
  let host = await open(root, adapter)
  try {
    for (const event of [delivery('a', 'one', 'example '.repeat(9000)), delivery('b', 'two', 'hi')]) {
      await host.gateway.dispatchVerified(event, 'inkbox')
      await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'))
      expect(host.sendIMessage).toHaveBeenCalledOnce()
      await host.close()
      host = await open(root, adapter)
    }
    expect(adapter.requests).toHaveLength(2)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(!available).each(['prune', 'summary', 'overflow', 'unrelated replacement'])(
  'checks turn ownership after %s',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', root)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', activation)
    let calls = 0
    const execute = vi.fn(async () => 'sample '.repeat(4000))
    class Steps extends Capture {
      override async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
        if (request.purpose || calls++ >= 3) {
          yield* super.stream(request)
          return
        }
        if (kind === 'overflow' && calls === 2) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'CONTEXT_WINDOW_EXCEEDED',
                message: 'sensitive request text',
              },
            },
          }
          return
        }
        const id = CallId(`call-${calls}`)
        const name = 'lookup'
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    }
    const adapter = new Steps()
    const host = await open(root, adapter)
    try {
      await host.ctx.plugin(Meter)
      if (kind !== 'summary') await host.ctx.plugin(Prune)
      await host.ctx.plugin(Compact, { thresholdRatio: kind === 'overflow' ? 0.8 : 0.15, retainTokens: 0 })
      host.ctx.tools.register(
        defineTool({
          name: 'lookup',
          description: 'Return sample data',
          parameters: {},
          output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
          execute,
        }),
      )
      if (kind === 'unrelated replacement') {
        host.ctx.on('agent/pre-step', async (_, next) => {
          if (calls === 1) {
            const session = host.ctx.sessions.list()[0]
            const start = session?.surface.nodes[0]
            if (!session || start === undefined) throw new Error('Missing input')
            session.append(
              'user/message',
              createUserMessage({
                source: { kind: 'plugin', plugin: 'other' },
                content: [{ type: 'text', text: 'new request' }],
              }),
              { surfaceOp: { op: 'replace', start, end: start }, sourceEventSeqs: [start] },
            )
          }
          return next()
        })
      }
      const event = delivery('a', 'one', 'look up three items')
      if (kind === 'summary') event.hosted_delivery.conversation.memories.push('refreshed detail')
      await host.gateway.dispatchVerified(event, 'inkbox')
      if (kind === 'unrelated replacement') {
        await vi.waitFor(() =>
          expect(host.gateway.eventState(event.id)).toEqual({ state: 'failed', code: 'model_unavailable' }),
        )
        expect(calls).toBe(1)
        expect(execute).toHaveBeenCalledOnce()
        expect(host.sendIMessage).toHaveBeenCalledOnce()
        expect(host.sendIMessage).toHaveBeenCalledWith({
          conversationId: 'thread',
          text: expect.stringContaining('Some actions may already have completed'),
        })
        return
      }
      await vi.waitFor(() => expect(host.gateway.eventState(event.id)).toBe('completed'))
      const events = host.ctx.sessions.list()[0]?.events
      expect(events?.map((e) => e.type)).toContain(
        kind === 'summary' ? 'compaction/summary' : 'compaction/prune',
      )
      expect(JSON.stringify(events)).not.toContain('sensitive request text')
      if (kind === 'summary') {
        expect(JSON.stringify(adapter.requests.at(-1))).toContain('refreshed detail')
        expect(JSON.stringify(events)).not.toContain('refreshed detail')
      }
      expect(execute).toHaveBeenCalledTimes(kind === 'overflow' ? 2 : 3)
      expect(calls).toBe(4)
      expect(host.sendIMessage).toHaveBeenCalledOnce()
    } finally {
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
