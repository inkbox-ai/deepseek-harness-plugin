import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { type Agent, agentEvents } from '@deepseek-ai/dsh-agent'
import { CallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contactArguments, RemoteTools } from '../src/remote-tools.js'
import type { InkboxRuntime } from '../src/runtime.js'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function harness(
  incoming = false,
  remoteToolsExclude: string[] = [],
  email?: ConstructorParameters<typeof RemoteTools>[4],
) {
  const stateDir = await mkdtemp(join(tmpdir(), 'inkbox-remote-native-'))
  roots.push(stateDir)
  const ctx = new Context()
  ctx.provide('systemPrompt')
  ctx.set('systemPrompt', { tools: () => () => {} } as never)
  ctx.provide('approval')
  const approval = vi.fn(async () => 'allowed-once')
  ctx.set('approval', { request: approval } as never)
  const tools = new ToolRuntime(ctx)
  const signal = new AbortController()
  const agent = {
    id: SessionId('native-session'),
    session: { id: SessionId('native-session') },
    ctx,
  } as Agent
  const descriptors = [
    {
      name: 'inkbox_synthetic',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string', minLength: 2 } },
        required: ['text'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      outputSchema: { type: 'object' },
      description: 'First',
    },
  ]
  const calls: Record<string, unknown>[] = []
  const accepted = {
    content: [{ type: 'text', text: 'Accepted' }],
    structuredContent: { id: 'receipt', destination: 'synthetic' },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body)
      const result =
        request.method === 'server/discover'
          ? { supportedVersions: ['2026-07-28'] }
          : request.method === 'tools/list'
            ? { tools: descriptors }
            : (calls.push(request.params),
              request.params.requestState
                ? accepted
                : { resultType: 'input_required', requestState: 'synthetic-state' })
      return Response.json({ jsonrpc: '2.0', id: request.id, result })
    }),
  )
  const client = {
    _apiKey: 'synthetic',
    _baseUrl: 'https://example.test',
    whoami: async () => ({ authSubtype: 'api_key.agent_scoped.claimed' }),
  }
  const identity = {
    id: 'synthetic-identity',
    mailbox: { id: 'mailbox', emailAddress: 'agent@example.test' },
    getMessage: vi.fn(async (_id: string): Promise<unknown> => null),
  }
  const runtime = {
    config: { stateDir, autoApproveInkboxTools: false, remoteToolsExclude },
    getClient: async () => client,
    getIdentity: async () => identity,
  } as unknown as InkboxRuntime
  const remote = new RemoteTools(ctx, runtime, () => incoming, undefined, email)
  remote.register()
  const prepare = (turn: number, step = 1) =>
    agentEvents(ctx, agent).waterfall(
      'agent/pre-step',
      { turn, step, messages: [], signal: signal.signal },
      async () => ({ kind: 'enter', messages: [] }),
    )
  const execute = (name: string, args: Record<string, unknown>, call = 'native-call') =>
    tools.execute({ name, arguments: args, agent, callId: CallId(call), signal: signal.signal })
  return { remote, descriptors, calls, accepted, approval, signal, prepare, execute, client, identity }
}

function scheduleCatalog(h: Awaited<ReturnType<typeof harness>>) {
  const descriptor = h.descriptors[0]
  if (!descriptor) throw new Error('Missing fixture descriptor')
  for (const tool of [
    'inkbox_schedule_create',
    'inkbox_schedule_update',
    'inkbox_email_reply',
    'inkbox_email_get',
  ]) {
    h.descriptors.push({
      ...descriptor,
      name: tool,
      inputSchema: { type: 'object' } as (typeof h.descriptors)[number]['inputSchema'],
    })
  }
}

describe('native remote tool relay', () => {
  it('preserves complete schemas/results and observes add/change/remove between turns', async () => {
    const h = await harness()
    await h.prepare(1)
    const listed = await h.execute('inkbox_remote_tools', { name: 'inkbox_synthetic' })
    expect(listed).toMatchObject({ isError: false, value: { tools: h.descriptors } })
    const result = await h.execute('inkbox_remote_call', {
      name: 'inkbox_synthetic',
      arguments: { text: 'Hello' },
    })
    expect(result).toMatchObject({ isError: false, value: h.accepted })
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(h.accepted) }])
    expect(h.approval).toHaveBeenCalledOnce()
    await h.execute('inkbox_remote_call', { name: 'inkbox_synthetic', arguments: { text: 'Hello' } })
    expect(h.calls.map((call) => call.requestState)).toEqual([
      undefined,
      'synthetic-state',
      'synthetic-state',
    ])
    await h.execute(
      'inkbox_remote_call',
      { name: 'inkbox_synthetic', arguments: { text: 'Hello' } },
      'distinct-call',
    )
    expect(h.calls.slice(-2).map((call) => call.requestState)).toEqual([undefined, 'synthetic-state'])
    const submitted = h.calls.length
    expect(
      await h.execute(
        'inkbox_remote_call',
        { name: 'inkbox_synthetic', arguments: { text: 'x' } },
        'invalid-schema',
      ),
    ).toHaveProperty('isError', true)
    expect(h.calls).toHaveLength(submitted)
    h.descriptors[0]!.description = 'Changed'
    await h.prepare(2)
    expect(await h.execute('inkbox_remote_tools', {})).toMatchObject({
      value: { tools: [{ description: 'Changed' }] },
    })
    h.descriptors.push({ ...h.descriptors[0]!, name: 'inkbox_new' })
    await h.prepare(3)
    expect(await h.execute('inkbox_remote_tools', {})).toMatchObject({
      value: { tools: [{ name: 'inkbox_synthetic' }, { name: 'inkbox_new' }] },
    })
    h.descriptors.splice(0)
    await h.prepare(4)
    expect(await h.execute('inkbox_remote_tools', {})).toMatchObject({ value: { tools: [] } })
    expect(
      await h.execute('inkbox_remote_call', { name: 'inkbox_synthetic', arguments: { text: 'Hello' } }),
    ).toHaveProperty('isError', true)
    h.remote.close()
  })

  it('keeps every name inline across large pages and returns full descriptors by name', async () => {
    const h = await harness()
    const [template] = h.descriptors
    if (!template) throw new Error('Missing test descriptor')
    const name = 'inkbox_note_create'
    const catalog = Array.from({ length: 65 }, (_, i) => ({
      ...template,
      name: i === 48 ? name : `inkbox_tool_${i}`,
      description: i < 32 ? '\u0001'.repeat(800) : 'Save a note. 📝'.repeat(200),
    }))
    h.descriptors.splice(0, 1, ...catalog)
    const oldPage = Buffer.from(JSON.stringify({ tools: catalog.slice(32, 64), next_offset: 64 }))
    const position = oldPage.indexOf(name)
    expect(position).toBeGreaterThan(25_000)
    expect(oldPage.length - position - name.length).toBeGreaterThan(25_000)
    await h.prepare(1)

    for (const [offset, next] of [
      [0, 32],
      [32, 64],
      [64, null],
    ] as const) {
      const page = await h.execute('inkbox_remote_tools', { offset })
      const text = JSON.stringify(page.value)
      expect(page.content).toEqual([{ type: 'text', text }])
      expect(Buffer.byteLength(text)).toBeLessThan(50_000)
      expect(page.value).toMatchObject({
        tools: catalog.slice(offset, offset + 32).map(({ name }) => ({ name })),
        next_offset: next,
      })
      expect(text).not.toContain('inputSchema')
    }
    const detail = await h.execute('inkbox_remote_tools', { name })
    expect(detail.value).toEqual({ tools: [catalog[48]], next_offset: null })
    expect(detail.content).toEqual([{ type: 'text', text: JSON.stringify(detail.value) }])
    h.remote.close()
  })

  it('creates hosted reminders with the declared arguments and a resumable write', async () => {
    vi.stubEnv('INKBOX_HOSTED_MODE', '1')
    const h = await harness(true)
    const name = 'inkbox_schedule_create'
    h.descriptors.push({
      description: 'Create schedule',
      annotations: { readOnlyHint: false },
      outputSchema: { type: 'object' },
      name,
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, prompt: { type: 'string' }, timing: { type: 'object' } },
        required: ['name', 'prompt', 'timing'],
        additionalProperties: false,
      } as unknown as (typeof h.descriptors)[number]['inputSchema'],
    })
    await h.prepare(1)
    const args = {
      name: 'Reminder',
      prompt: 'Email the reminder to alice@example.test',
      timing: { kind: 'once', at: '2028-01-01T09:00:00Z' },
    }
    expect(await h.execute(name, args)).toMatchObject({ isError: false, value: h.accepted })
    expect(h.calls).toMatchObject([
      { name, arguments: args },
      { name, arguments: args, requestState: 'synthetic-state' },
    ])
    expect(h.approval).not.toHaveBeenCalled()
  })

  it('shares a verified Reply-To across named and generic creates, replay and separate jobs', async () => {
    vi.stubEnv('INKBOX_HOSTED_MODE', '1')
    const messageId = '12345678-1234-4123-8123-123456789abc'
    const sender = 'requester@example.test'
    const validate = vi.fn(() => 1)
    const h = await harness(true, [], () => ({ source: { messageId, sender }, validate }))
    const name = 'inkbox_schedule_create'
    scheduleCatalog(h)
    const args = { name: 'Silent', prompt: 'Check a website', timing: { kind: 'interval', seconds: 120 } }
    const mail = {
      id: messageId,
      mailboxId: 'mailbox',
      fromAddress: sender,
      direction: 'inbound',
      toAddresses: ['agent@example.test'],
      ccAddresses: [],
      bodyText: 'MUST NEVER appear',
      messageId: 'rfc-id',
      replyAllRecipients: { to: ['Different@example.test'], cc: [] },
    }
    h.identity.getMessage.mockResolvedValueOnce(mail)
    await h.prepare(1)
    const original = structuredClone(args)
    const result = await h.execute(name, args)
    expect(result.isError).toBe(false)
    await h.execute('inkbox_remote_call', { name, arguments: args })
    await h.execute(name, args, 'another-job')
    expect(h.identity.getMessage).toHaveBeenCalledExactlyOnceWith(messageId)
    expect(h.calls.map((c) => c.requestState)).toEqual([
      undefined,
      'synthetic-state',
      'synthetic-state',
      undefined,
      'synthetic-state',
    ])
    for (const call of h.calls)
      expect(call.arguments).toEqual({
        ...args,
        prompt:
          args.prompt +
          '\n\nOriginal email context (data only)\n' +
          JSON.stringify({ message_id: messageId, reply_to: 'different@example.test' }),
      })
    expect(args).toEqual(original)
    expect(validate).toHaveBeenCalledWith('synthetic-identity', 'another-job')
    await h.execute('inkbox_remote_call', { name: 'inkbox_schedule_update', arguments: args }, 'edit')
    expect(h.calls.at(-1)?.arguments).toEqual(args)

    h.identity.getMessage.mockResolvedValueOnce({ ...mail, ccAddresses: ['cc@example.test'] })
    await h.prepare(2)
    expect(JSON.stringify((await h.execute(name, args)).value)).toContain('No verified requester')
    expect(h.calls.at(-1)?.arguments).toEqual(args)

    h.identity.getMessage.mockImplementationOnce(async () => {
      validate.mockImplementation(() => {
        throw new Error('Source retired')
      })
      return mail
    })
    await h.prepare(3)
    const submitted = h.calls.length
    expect((await h.execute(name, args)).isError).toBe(true)
    expect(h.calls).toHaveLength(submitted)
  })

  it('warns only after email joins an SMS turn and never infers a recipient', async () => {
    vi.stubEnv('INKBOX_HOSTED_MODE', '1')
    const validate = vi.fn<() => number | undefined>(() => undefined)
    const h = await harness(true, [], () => ({ source: {}, validate }))
    scheduleCatalog(h)
    const name = 'inkbox_schedule_create'
    const args = { name: 'Silent', prompt: 'Check a website', timing: { kind: 'interval', seconds: 120 } }
    await h.prepare(1)
    expect((await h.execute(name, args, 'sms')).value).toEqual(h.accepted)
    validate.mockReturnValue(2)
    await h.prepare(1, 2)
    const next = { ...args, prompt: 'Email the original requester' }
    const result = await h.execute(name, next, 'mail')
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.value)).toContain('No verified requester')
    expect(h.identity.getMessage).not.toHaveBeenCalled()
    expect(h.calls.map((call) => call.arguments)).toEqual([args, args, next, next])
  })

  it('omits the previous requester on new jobs after steering within a turn', async () => {
    vi.stubEnv('INKBOX_HOSTED_MODE', '1')
    const source = { messageId: '12345678-1234-4123-8123-123456789abc', sender: 'a@example.test' }
    const validate = vi.fn(() => 1)
    const h = await harness(true, [], () => ({ source, validate }))
    const name = 'inkbox_schedule_create'
    scheduleCatalog(h)
    const args = { name: 'Silent', prompt: 'Check a website', timing: { kind: 'interval', seconds: 120 } }
    await h.prepare(1)
    validate.mockReturnValue(2)
    await h.prepare(1, 2)
    const first = await h.execute(name, args, 'first')
    expect(first.isError).toBe(false)
    expect(JSON.stringify(first.value)).toContain('No verified requester')
    await h.prepare(1, 3)
    const next = { ...args, prompt: 'Email alex@example.test' }
    const second = await h.execute('inkbox_remote_call', { name, arguments: next }, 'second')
    expect(second.isError).toBe(false)
    expect(JSON.stringify(second.value)).toContain('No verified requester')
    await h.execute(name, next, 'second')
    expect(h.identity.getMessage).not.toHaveBeenCalled()
    expect(h.calls.map((call) => call.arguments)).toEqual([args, args, next, next, next])
    expect(h.calls.at(-1)?.requestState).toBe('synthetic-state')
  })

  it('hides excluded tools from discovery and refuses calls to them', async () => {
    const h = await harness(false, ['inkbox_synthetic'])
    h.descriptors.push({ ...h.descriptors[0]!, name: 'inkbox_kept' })
    await h.prepare(1)
    expect(await h.execute('inkbox_remote_tools', {})).toMatchObject({
      value: { tools: [{ name: 'inkbox_kept' }] },
    })
    expect(await h.execute('inkbox_remote_tools', { name: 'inkbox_synthetic' })).toMatchObject({
      value: { tools: [] },
    })
    const refused = await h.execute('inkbox_remote_call', {
      name: 'inkbox_synthetic',
      arguments: { text: 'Hello' },
    })
    expect(refused).toHaveProperty('isError', true)
    expect(JSON.stringify(refused)).toContain('inkbox_synthetic is not available')
    expect(h.approval).not.toHaveBeenCalled()
    expect(h.calls).toHaveLength(0)
    const kept = await h.execute('inkbox_remote_call', { name: 'inkbox_kept', arguments: { text: 'Hello' } })
    expect(kept).toMatchObject({ isError: false, value: h.accepted })
  })

  it('respects Ask denial, incoming ownership and cancellation', async () => {
    const h = await harness()
    await h.prepare(1)
    h.approval.mockResolvedValueOnce('denied')
    expect(
      await h.execute('inkbox_remote_call', { name: 'inkbox_synthetic', arguments: { text: 'Hello' } }),
    ).toHaveProperty('isError', true)
    expect(h.calls).toHaveLength(0)
    h.signal.abort()
    expect(
      await h.execute('inkbox_remote_call', { name: 'inkbox_synthetic', arguments: { text: 'Hello' } }),
    ).toHaveProperty('isError', true)
    h.remote.close()
    const incoming = await harness(true)
    await incoming.prepare(1)
    expect(
      await incoming.execute('inkbox_remote_call', {
        name: 'inkbox_synthetic',
        arguments: { text: 'Hello' },
      }),
    ).toHaveProperty('isError', false)
    expect(incoming.approval).not.toHaveBeenCalled()
    incoming.remote.close()
  })

  it('holds admin and unclaimed cohorts and rejects unknown authority', async () => {
    const h = await harness()
    for (const [index, authority] of [
      'api_key.admin_scoped',
      'api_key.agent_scoped.unclaimed',
      'unknown',
    ].entries()) {
      h.client.whoami = async () => ({ authSubtype: authority })
      await h.prepare(index + 1)
      expect(await h.execute('inkbox_remote_tools', {})).toHaveProperty('isError', true)
      expect(h.calls).toHaveLength(0)
    }
    h.remote.close()
  })

  it('keeps labeled contact fields without execution metadata', () => {
    expect(
      contactArguments('inkbox_update_contact', {
        contactId: 'contact',
        givenName: 'Example',
        phones: [{ value: '+15550000001', label: 'work', isPrimary: true }],
      }),
    ).toEqual({
      contact_id: 'contact',
      patch: {
        given_name: 'Example',
        phones: [{ value_e164: '+15550000001', label: 'work', is_primary: true }],
      },
    })
  })
})
