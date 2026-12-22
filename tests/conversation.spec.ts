import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedConfig } from '../src/config.js'
import { InvalidConversation, persistentTurn, runIsolated } from '../src/conversation.js'
import { Gateway } from '../src/gateway.js'
import type { InkboxRuntime } from '../src/runtime.js'

const binding = {
  organization_id: 'example',
  identity_id: 'agent',
  activation_id: randomUUID(),
  execution_id: randomUUID(),
  scope_revision: 'one',
}

function sample(mode = 'ephemeral', event = 'imessage.received') {
  const id = `evt_${'a'.repeat(64)}`
  const bundle = {
    ...binding,
    version: 1,
    mode,
    trigger_id: id,
    channel: 'imessage',
    conversation_id: 'room',
    live_ids: ['m3'],
    history: ['A', 'B', 'C', 'D'].map((speaker, index) => ({
      speaker,
      id: `m${index}`,
      at: '2026-01-01T00:00:00Z',
      revision: '1',
      direction: 'inbound',
      text: index === 3 ? 'Question' : 'Same',
    })),
    facts: [] as string[],
    memories: [] as string[],
    recent: [],
    truncated: false,
  }
  const envelope = {
    id,
    event_type: event,
    data: { message: { id: 'm3', content: 'Question', conversation_id: 'room' } } as Record<string, unknown>,
    hosted_delivery: {
      version: 1,
      activation_id: binding.activation_id,
      event_id: id,
      starts_agent: true,
      conversation: bundle,
    },
  }
  return { bundle, envelope }
}

function companionDelivery(phase = 'live', channel = 'imessage') {
  const event = channel === 'email' ? 'message' : channel === 'sms' ? 'text' : channel
  const { envelope, bundle } = sample(
    'ephemeral',
    channel === 'slack' ? 'slack.thread_reply_received' : `${event}.received`,
  )
  const conversation = randomUUID()
  bundle.channel = channel
  bundle.conversation_id = conversation
  const companion: Record<string, unknown> = {
    channel: channel === 'email' ? 'mail' : channel === 'sms' ? 'phone' : channel,
    conversation_id: conversation,
    scope_id: randomUUID(),
    phase,
    sequence: 2,
  }
  if (phase !== 'ordinary') companion.activation_id = randomUUID()
  if (channel === 'slack') {
    bundle.conversation_id += ':123.456'
    envelope.data = {
      identity_id: binding.identity_id,
      message_id: 'm3',
      conversation_id: 'C123',
      thread_ts: '123.456',
      message_ts: '123.789',
      event: { text: 'Question' },
    }
  } else {
    envelope.data = {
      [channel === 'sms' ? 'text_message' : 'message']: {
        id: 'm3',
        direction: 'inbound',
        [channel === 'email' ? 'thread_id' : 'conversation_id']: conversation,
        [channel === 'email' ? 'body' : channel === 'sms' ? 'text' : 'content']: 'Question',
        ...(['imessage', 'whatsapp'].includes(channel) ? { is_group: true } : {}),
      },
    }
  }
  return { ...envelope, companion }
}

const catalog = (...names: string[]) =>
  vi.fn(async (_id: string, _name: string, _args: Record<string, unknown>) => ({
    tools: names.map((name) => ({ name })),
  }))

afterEach(() => vi.unstubAllEnvs())

const sdkModule = '@inkbox/sdk/conversation'
const available = await import(sdkModule).then(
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

describe.skipIf(!available)('hosted conversation', () => {
  it.each([
    ['imessage.delivered', 'imessage'],
    ['imessage.delivery_failed', 'imessage'],
    ['imessage.reaction_received', 'imessage'],
    ['message.bounced', 'email'],
    ['message.failed', 'email'],
    ['text.delivery_failed', 'sms'],
    ['slack.message_send_failed', 'slack'],
    ['whatsapp.delivery_failed', 'whatsapp'],
  ])('binds isolated %s to the original message', async (event_type, channel) => {
    const { envelope, bundle } = sample('ephemeral', event_type)
    bundle.channel = channel
    const feedback = { message_id: 'm3', conversation_id: 'room' }
    if (event_type === 'imessage.reaction_received') {
      Object.assign(feedback, { reaction_id: 'reaction', reactor: 'Alex', reaction: 'like' })
    }
    envelope.data = { feedback }
    const broker = catalog('reply', 'task_reply')
    const run_turn = vi.fn(async () => {})
    const options = { ...binding, broker, run_turn }
    await runIsolated(envelope, options)
    expect(run_turn).toHaveBeenCalledWith(
      expect.objectContaining({
        live: { id: envelope.id, event_type, data: envelope.data },
        tools: ['reply'],
      }),
      expect.any(Function),
    )
    for (const patch of [
      { live_ids: ['other'] },
      { conversation_id: 'other' },
      { channel: 'call' },
      { mode: 'persistent' },
      { scope_revision: 'other' },
    ]) {
      const mismatched = structuredClone(envelope)
      Object.assign(mismatched.hosted_delivery.conversation, patch)
      await expect(runIsolated(mismatched, options)).rejects.toThrow()
    }
    expect(broker).toHaveBeenCalledOnce()
    expect(run_turn).toHaveBeenCalledOnce()
  })

  it.each([0, 1, 3, 0])('uses only the %i active pairs', async (count) => {
    const { envelope } = sample('persistent')
    const turn = await persistentTurn(envelope, binding.identity_id, binding.activation_id)
    const known = [...Array.from({ length: count }, (_, i) => [`m${i}`, '1']), ['m2', 'old']]
    const refresh = vi.fn(async () => turn.background)
    const submit = vi.fn(async () => {})
    await turn.run(
      {
        withSession: async (key, run) => {
          expect(key).toHaveLength(64)
          await run({ submit })
        },
      },
      refresh,
    )
    expect(submit).toHaveBeenCalledOnce()
    expect(submit).toHaveBeenCalledWith(
      { id: envelope.id, event_type: envelope.event_type, data: envelope.data },
      refresh,
    )
    const context = (await refresh()).render(known, 8000)
    expect(context.match(/Same/g)?.length ?? 0).toBe(3 - count)
    expect(context).not.toContain('Question')
  })

  it.each(['ordinary', 'initialization', 'live'])(
    'uses only scoped history for %s Companion turns',
    async (phase) => {
      for (const channel of ['email', 'sms', 'imessage', 'whatsapp', 'slack']) {
        const envelope = companionDelivery(phase, channel)
        const run_turn = vi.fn(async () => {})
        await runIsolated(envelope, { ...binding, broker: catalog('reply'), run_turn })
        expect(run_turn).toHaveBeenCalledOnce()
        expect(run_turn).toHaveBeenCalledWith(
          expect.objectContaining({
            live: { id: envelope.id, event_type: envelope.event_type, data: envelope.data },
            context: expect.stringMatching(/Same.*Same.*Same/),
          }),
          expect.any(Function),
        )
        expect(JSON.stringify(run_turn.mock.calls).match(/Question/g)).toHaveLength(1)
      }
    },
  )

  it('rejects conflicting Companion metadata before discovery', async () => {
    const envelope = companionDelivery('initialization')
    const broker = catalog('reply')
    const run_turn = vi.fn(async () => {})
    for (const patch of [
      { history: [] },
      { history_complete: false },
      { history_next_cursor: null },
      { reply_context: {} },
      { channel: 'phone' },
      { phase: 'unknown' },
      { phase: 'ordinary' },
      { sequence: true },
      { sequence: 0 },
      { scope_id: '' },
      { activation_id: null },
      { conversation_id: randomUUID() },
    ]) {
      const companion = { ...envelope.companion, ...patch }
      await expect(runIsolated({ ...envelope, companion }, { ...binding, broker, run_turn })).rejects.toThrow(
        InvalidConversation,
      )
    }
    expect(broker).not.toHaveBeenCalled()
    expect(run_turn).not.toHaveBeenCalled()
  })

  it('rejects unscoped Companion inputs before discovery', async () => {
    const broker = catalog('reply')
    const run_turn = vi.fn(async () => {})
    for (const [channel, section, patch] of [
      ['imessage', 'data', { context: { history: [] } }],
      ['imessage', 'message', { direction: 'outbound' }],
      ['imessage', 'message', { is_group: false }],
      ['imessage', 'bundle', { memories: ['private'] }],
      ['imessage', 'bundle', { live_ids: ['m2', 'm3'] }],
      ['whatsapp', 'message', { agent_identity_id: 'other' }],
      ['email', 'message', { reply_to: 'other@example.com' }],
      ['sms', 'data', { contacts: [{ name: 'private' }] }],
      ['slack', 'data', { thread_ts: '123.999' }],
      ['slack', 'event', { history: [] }],
    ] as const) {
      const envelope = companionDelivery('live', channel)
      const {
        data,
        hosted_delivery: { conversation: bundle },
      } = envelope
      const sections: Record<string, unknown> = { data, bundle, ...data }
      Object.assign(sections[section] as object, patch)
      await expect(runIsolated(envelope, { ...binding, broker, run_turn })).rejects.toThrow(
        InvalidConversation,
      )
    }
    expect(broker).not.toHaveBeenCalled()
    expect(run_turn).not.toHaveBeenCalled()
  })

  it('requires activation and isolated delivery for active Companion turns', async () => {
    const envelope = companionDelivery()
    envelope.hosted_delivery.conversation.mode = 'persistent'
    await expect(persistentTurn(envelope, binding.identity_id, binding.activation_id)).rejects.toThrow(
      InvalidConversation,
    )
    envelope.hosted_delivery.conversation.mode = 'ephemeral'
    delete envelope.companion.activation_id
    const broker = catalog()
    await expect(runIsolated(envelope, { ...binding, broker, run_turn: vi.fn() })).rejects.toThrow(
      InvalidConversation,
    )
    expect(broker).not.toHaveBeenCalled()
  })

  it('binds the execution and rejects caller events before discovery', async () => {
    const { envelope } = sample()
    const broker = catalog('reply')
    const run_turn = vi.fn(async () => {})
    for (const field of Object.keys(binding)) {
      await expect(
        runIsolated(envelope, { ...binding, [field]: randomUUID(), broker, run_turn }),
      ).rejects.toThrow(InvalidConversation)
    }
    for (const event_type of [
      'a2a.sent_task.updated',
      'a2a.task.canceled',
      'chat',
      'computer.failed',
      'slack.session_stopped',
    ]) {
      await expect(
        runIsolated({ ...envelope, event_type }, { ...binding, broker, run_turn }),
      ).rejects.toThrow(InvalidConversation)
    }
    expect(broker).not.toHaveBeenCalled()
    expect(run_turn).not.toHaveBeenCalled()
  })

  function taskFixture() {
    const { bundle, envelope } = sample('ephemeral', 'a2a.task.created')
    bundle.channel = 'a2a'
    envelope.data = {
      task_id: 'room',
      state: 'submitted',
      context_id: 'ctx',
      message_id: 'request',
      caller: { identity_id: 'caller', organization_id: 'example' },
      sender: { identity_id: 'caller', organization_id: 'example' },
    }
    return envelope
  }

  it('pages the triggering task and allows corrections only after pre-effect refusals', async () => {
    const { runIsolated } = await import('../src/native-runtime.js')
    const cursor = 'room:4:20'
    const invalid = { error: 'invalid_arguments', reason: 'string_too_long', field: 'text' }
    const busy = { error: 'temporarily_unavailable', retryable: true }
    const results = [invalid, busy, { status: 'sent' }]
    const broker = vi.fn(async (_id: string, name: string, args: Record<string, unknown>) => {
      if (name === 'mcp') return { tools: [{ name: 'task_read' }, { name: 'task_reply' }] }
      if (name === 'task_read') return args.cursor ? { text: 'earlier' } : { next_cursor: cursor }
      return results.shift()
    })
    await runIsolated(taskFixture(), {
      ...binding,
      broker,
      async run_turn(_, invoke) {
        const target = { task_id: 'room' }
        await expect(invoke('other', 'task_read', { task_id: 'other', cursor: null })).rejects.toThrow()
        for (const [reason, cursor] of [
          ['string_type', null],
          ['string_too_short', ''],
          ['string_pattern_mismatch', ' '],
          ['string_too_long', 'x'.repeat(129)],
        ] as const) {
          const id = `cursor-${reason}`
          expect(await invoke(id, 'task_read', { ...target, cursor })).toEqual({
            error: 'invalid_arguments',
            reason,
            field: 'cursor',
          })
          await expect(invoke(id, 'task_read', target)).rejects.toThrow()
        }
        const first = (await invoke('first', 'task_read', target)) as { next_cursor: string }
        expect(await invoke('older', 'task_read', { ...target, cursor: first.next_cursor })).toEqual({
          text: 'earlier',
        })
        const reply = { ...target, state: 'completed', text: 'Done' }
        for (const [reason, patch] of [
          ['missing', {}],
          ['string_type', { text: null }],
          ['string_too_short', { text: '' }],
          ['string_pattern_mismatch', { text: ' ' }],
        ] as const) {
          expect(await invoke(reason, 'task_reply', { ...target, state: 'completed', ...patch })).toEqual({
            error: 'invalid_arguments',
            reason,
            field: 'text',
          })
          await expect(invoke(reason, 'task_reply', reply)).rejects.toThrow()
        }
        const sent = invoke('long', 'task_reply', { ...reply, text: 'x'.repeat(8001) })
        await expect(invoke('concurrent', 'task_reply', reply)).rejects.toThrow()
        expect(await sent).toEqual(invalid)
        await expect(invoke('long', 'task_reply', reply)).rejects.toThrow()
        expect(await invoke('shorter', 'task_reply', reply)).toEqual(busy)
        expect(await invoke('retry', 'task_reply', reply)).toEqual({ status: 'sent' })
        await expect(invoke('late', 'task_reply', reply)).rejects.toThrow()
      },
    })
    expect(broker).toHaveBeenCalledTimes(6)
    expect(new Set(broker.mock.calls.map(([id]) => id)).size).toBe(6)
    expect(broker.mock.calls[2]?.[2]).toEqual({ task_id: 'room', cursor })
  })

  it('keeps the final slot reserved for uncertain broker outcomes', async () => {
    for (const result of [
      { error: 'invalid_arguments' },
      { error: 'invalid_arguments', reason: 'missing', status: 'sent' },
      { error: 'temporarily_unavailable', retryable: false },
      { error: 'temporarily_unavailable', retryable: true, receipt: 'unknown' },
      null,
    ]) {
      await runIsolated(taskFixture(), {
        ...binding,
        async broker(_, name) {
          if (name === 'mcp') return { tools: [{ name: 'task_reply' }] }
          if (!result) throw new Error('disconnected')
          return result
        },
        async run_turn(_, invoke) {
          const reply = { task_id: 'room', state: 'failed', text: 'Unable to continue' }
          if (result) await invoke('first', 'task_reply', reply)
          else await expect(invoke('first', 'task_reply', reply)).rejects.toThrow('disconnected')
          await expect(invoke('second', 'task_reply', reply)).rejects.toThrow()
        },
      })
    }
  })

  it.each(['completed', 'failed', 'input_required'])('closes the task callback after %s', async (state) => {
    const envelope = taskFixture()
    const broker = catalog('task_read', 'task_reply', 'schedule', 'reply', 'mcp_other')
    let late: (() => Promise<unknown>) | undefined
    await runIsolated(envelope, {
      ...binding,
      broker,
      run_turn: async (request, invoke) => {
        expect(request.tools).toEqual(['task_read', 'task_reply'])
        for (const name of ['task_send', 'mcp', 'mcp_other', 'schedule', 'reply'])
          await expect(invoke('bad', name, {})).rejects.toThrow()
        const args = { task_id: 'room', state, text: 'Done' }
        await expect(invoke('bad', 'task_reply', { ...args, task_id: 'sibling' })).rejects.toThrow()
        await invoke('answer', 'task_reply', args)
        await expect(invoke('answer', 'task_reply', args)).rejects.toThrow()
        await expect(invoke('again', 'task_reply', args)).rejects.toThrow()
        late = () => invoke('late', 'task_read', { task_id: 'room' })
      },
    })
    await expect(late?.()).rejects.toThrow()
    expect(broker).toHaveBeenCalledTimes(2)
  })

  it('rejects terminal and mismatched task deliveries before discovery', async () => {
    const { bundle, envelope } = sample('ephemeral', 'a2a.task.message')
    bundle.channel = 'a2a'
    const sender = { organization_id: 'example', identity_id: 'caller' }
    const broker = catalog('task_read')
    const run_turn = vi.fn(async () => {})
    for (const change of [
      { state: 'completed' },
      { caller: { ...sender, organization_id: 'different' } },
      { context_id: '' },
      { task_id: 'sibling' },
    ]) {
      envelope.data = {
        task_id: 'room',
        context_id: 'ctx',
        state: 'working',
        caller: sender,
        sender,
        ...change,
      }
      await expect(runIsolated(envelope, { ...binding, broker, run_turn })).rejects.toThrow()
    }
    expect(broker).not.toHaveBeenCalled()
    expect(run_turn).not.toHaveBeenCalled()
  })

  it('uses only advertised operations and selected tools', async () => {
    const { envelope, bundle } = sample()
    bundle.memories = ['temporary']
    const broker = catalog('private_reply', 'schedule', 'task_read', 'mcp_selected')
    await runIsolated(envelope, {
      ...binding,
      broker,
      run_turn: async (request, invoke) => {
        expect(request.context).toContain('temporary')
        expect(JSON.stringify(request.live)).not.toContain('temporary')
        expect(request.tools).toEqual(['private_reply', 'mcp_selected'])
        await expect(
          invoke('bad', 'private_reply', { source_message_id: 'm1', text: 'Hi', channel: 'email' }),
        ).rejects.toThrow()
        await expect(invoke('bad', 'schedule', {})).rejects.toThrow()
        await invoke('selected', 'mcp_selected', {})
      },
    })
    expect(broker.mock.calls[1]?.slice(1)).toEqual(['mcp', { name: 'mcp_selected', arguments: {} }])
  })

  it.each(['schedule', 'inbound'])('rejects %s deliveries before tool discovery', async (channel) => {
    const schedule = channel === 'schedule'
    const { bundle, envelope } = sample('ephemeral', schedule ? 'schedule.fired' : 'inbound.received')
    bundle.channel = channel
    bundle.live_ids = [envelope.id]
    bundle.history = []
    envelope.data = schedule
      ? {
          name: 'Daily',
          prompt: 'Check progress',
          intended_due_at: '2026-01-01T00:00:00Z',
          occurrence_id: binding.execution_id,
          schedule_id: 'room',
        }
      : { source: { id: 'inbsrc_room' }, delivery_id: binding.execution_id, handler: { type: 'agent' } }
    const broker = catalog('history', 'private_reply', 'task_reply')
    const run_turn = vi.fn(async () => {})
    await expect(runIsolated(envelope, { ...binding, broker, run_turn })).rejects.toThrow()
    expect(broker).not.toHaveBeenCalled()
    expect(run_turn).not.toHaveBeenCalled()
  })

  it('checks the retained Slack message ID', async () => {
    const { bundle, envelope } = sample('ephemeral', 'slack.thread_reply_received')
    bundle.channel = 'slack'
    envelope.data = { identity_id: binding.identity_id, message_id: 'm3', conversation_id: 'channel' }
    const broker = catalog('reply')
    const run_turn = vi.fn(async () => {})
    await runIsolated(envelope, { ...binding, broker, run_turn })
    envelope.data.message_id = 'm0'
    await expect(runIsolated(envelope, { ...binding, broker, run_turn })).rejects.toThrow()
    expect(broker).toHaveBeenCalledOnce()
  })

  it('checks the verified gateway, keeps a receipt and never stores the context', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'conversation-'))
    vi.stubEnv('HOME', stateDir)
    vi.stubEnv('INKBOX_HOSTED_ACTIVATION_ID', binding.activation_id)
    const runtime = {
      getIdentity: async () => ({ id: binding.identity_id }),
      getClient: async () => ({}),
      resolveSigningKey: async () => 'example',
    }
    const gateway = new Gateway(
      {} as Context,
      runtime as unknown as InkboxRuntime,
      { stateDir } as ResolvedConfig,
    )
    const { envelope, bundle } = sample('persistent')
    bundle.memories = ['temporary']
    try {
      await gateway.initialize()
      const webhook = (key: string) => {
        const body = JSON.stringify(envelope)
        const signature = createHmac('sha256', key).update(`${envelope.id}.1.${body}`).digest('hex')
        return gateway.handleRequest(
          new Request('https://receiver.example.test/webhook', {
            method: 'POST',
            body,
            headers: {
              'x-inkbox-signature': `sha256=${signature}`,
              'x-inkbox-request-id': envelope.id,
              'x-inkbox-timestamp': '1',
            },
          }),
        )
      }
      expect((await webhook('wrong')).status).toBe(401)
      expect((await gateway.dispatchVerified(envelope, 'github')).status).toBe(401)
      expect((await gateway.dispatchVerified(envelope, 'inkbox')).status).toBe(503)
      const submit = vi.fn(async () => {})
      gateway.conversationRuntime = {
        withSession: async (_key, turn) => turn({ submit }),
      }
      expect((await webhook('example')).status).toBe(202)
      expect((await gateway.dispatchVerified(envelope, 'inkbox')).status).toBe(200)
      await vi.waitFor(() => expect(gateway.eventState(envelope.id)).toBe('completed'))
      expect(submit).toHaveBeenCalledOnce()
      expect(await readFile(join(stateDir, 'gateway-state.json'), 'utf8')).not.toContain('temporary')
    } finally {
      await gateway.close()
      await rm(stateDir, { force: true, recursive: true })
    }
  })
})
