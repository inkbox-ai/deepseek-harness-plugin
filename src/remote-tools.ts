import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JsonValue } from '@deepseek-ai/dsh-session'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { AgentIdentity } from '@inkbox/sdk'
import { type RemoteCallOptions, RemoteMcp, type RemoteToolResult } from '@inkbox/sdk/remote-mcp'
import { hostedScheduleEnabled } from './config.js'
import type { RoutedEvent } from './routing.js'
import type { InkboxRuntime } from './runtime.js'
import { type EmailSource, scheduleRequester, scheduleResult } from './schedule-requester.js'
import { directReply, messageKey, replyJournal, sourceHash, terminalReply } from './terminal-reply.js'

type Descriptor = { name: string; [key: string]: unknown }
type Turn = {
  number: number
  remote?: RemoteMcp
  catalog: Descriptor[]
  held?: boolean
  signal: AbortSignal
  email?: {
    identity: AgentIdentity
    prepare: ReturnType<typeof scheduleRequester>
    validate(callId: string): number | undefined
  }
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const names: Record<string, string> = {
  inkbox_lookup_contact: 'inkbox_contacts_list',
  inkbox_list_contacts: 'inkbox_contacts_list',
  inkbox_get_contact: 'inkbox_contact_get',
  inkbox_create_contact: 'inkbox_contact_create',
  inkbox_update_contact: 'inkbox_contact_update',
  inkbox_delete_contact: 'inkbox_contact_delete',
}
const output = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

// Harness spills results over 50,000 bytes. With SDK names capped at 128 ASCII
// bytes, 32 summaries fit even if JSON needs six bytes per description character.
const pageSize = 32
function summarize({ name, description }: Descriptor) {
  if (typeof description !== 'string') return { name }
  const preview = Array.from(description).slice(0, 160).join('')
  return { name, description: preview === description ? preview : `${preview}…` }
}

export class RemoteTools {
  private readonly turns = new WeakMap<Agent, Turn>()
  private readonly dispose: (() => void)[] = []
  constructor(
    private readonly ctx: Context,
    private readonly runtime: InkboxRuntime,
    private readonly incoming: (agent: Agent) => boolean = () => false,
    private readonly source: (agent: Agent) => RoutedEvent | undefined = () => undefined,
    private readonly scheduleEmail?: (
      agent: Agent,
    ) => { source: EmailSource; validate(id: string, callId: string): number | undefined } | undefined,
  ) {}

  register(): void {
    this.registerReply()
    if (hostedScheduleEnabled(this.runtime.config)) this.registerSchedule()
    this.dispose.push(
      this.ctx.on('agent/pre-step', async (payload, next) => {
        await this.prepare(payload.agent, payload.turn, payload.signal)
        return next()
      }),
    )
    this.dispose.push(
      this.ctx.on('agent/turn-stopping', ({ agent }) => {
        this.turns.delete(agent)
      }),
    )
    this.dispose.push(
      this.ctx.tools.register(
        defineTool({
          name: 'inkbox_remote_tools',
          description:
            'List Inkbox tool names and short descriptions. Follow next_offset as offset until null. Before calling a tool, pass its exact name here to read its full JSON schema and annotations.',
          parameters: {
            name: { type: 'string', description: 'Optional exact tool name.' },
            offset: { type: 'integer', description: 'Catalog offset, starting at zero.' },
          },
          output,
          execute: async (args, exec) => {
            const turn = this.current(exec)
            if (!turn.remote) throw new Error('Remote tools are unavailable for this identity')
            const offset = args.offset ?? 0
            if (!Number.isSafeInteger(offset) || offset < 0 || offset > turn.catalog.length)
              throw new Error('Invalid catalog offset')
            const tools = args.name
              ? turn.catalog.filter((tool) => tool.name === args.name)
              : turn.catalog.slice(offset, offset + pageSize).map(summarize)
            return {
              tools,
              next_offset:
                !args.name && offset + tools.length < turn.catalog.length ? offset + tools.length : null,
            } as unknown as JsonValue
          },
        }),
      ),
    )
    this.dispose.push(
      this.ctx.tools.register(
        defineTool({
          name: 'inkbox_remote_call',
          description:
            'Call a tool from inkbox_remote_tools using its exact name and full JSON arguments. Retains the native call identity when reconciling an uncertain result.',
          parameters: {
            name: { type: 'string', required: true, description: 'Exact discovered tool name.' },
            arguments: {
              type: 'object',
              required: true,
              additionalProperties: true,
              properties: {},
              description: 'Arguments matching the discovered JSON schema.',
            },
          },
          output,
          execute: async (args, exec) => this.call(args.name, args.arguments, exec),
        }),
      ),
    )
  }

  private registerSchedule(): void {
    const name = 'inkbox_schedule_create'
    this.dispose.push(
      this.ctx.tools.register(
        defineTool({
          name,
          description:
            'Schedule a reminder or prompt for this agent to run later, even if it goes to sleep. From direct email, write “email the original requester” for “email me”. Keep explicit third parties and silent tasks unchanged.',
          parameters: {
            name: { type: 'string', required: true, description: 'Short schedule name.' },
            prompt: {
              type: 'string',
              required: true,
              description: 'Instructions to follow when the schedule runs.',
            },
            timing: {
              type: 'object',
              required: true,
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['once', 'interval', 'cron'], required: true },
                at: { type: 'string', description: 'For once, an ISO 8601 timestamp with UTC offset.' },
                seconds: {
                  type: 'integer',
                  description: 'For interval, seconds between runs (at least 60).',
                },
                expression: { type: 'string', description: 'For cron, a five-field expression.' },
                timezone: { type: 'string', description: 'For cron, an IANA time zone.' },
              },
            },
            enabled: { type: 'boolean', description: 'Set false to create a paused schedule.' },
          },
          output,
          execute: async (args, exec) => this.call(name, args, exec),
        }),
      ),
    )
  }

  private registerReply(): void {
    this.dispose.push(
      this.ctx.tools.register(
        defineTool({
          name: 'inkbox_reply_current',
          description:
            'Send the final text reply to the original incoming email or direct SMS. Email defaults to reply-all including CC. For a sender-only answer use audience=sender. Do not send a separate confirmation. Use ordinary tools for progress or unrelated messages.',
          parameters: {
            audience: {
              type: 'string',
              enum: ['all', 'sender'],
              description: 'Email audience. Defaults to all.',
            },
            text: {
              type: 'string',
              required: true,
              description: 'Final reply text; reuse it when reconciling uncertainty.',
            },
          },
          output,
          execute: async (args, exec) => {
            const turn = this.current(exec)
            const event = exec.agent && this.source(exec.agent)
            if (!event || !turn.remote)
              throw new Error('A terminal reply requires the original incoming message')
            const validate = () => {
              if (this.current(exec) !== turn || !exec.agent || this.source(exec.agent) !== event)
                throw new Error('The original message was retired')
            }
            return (await terminalReply(
              turn.remote,
              this.runtime,
              event,
              args.text,
              validate,
              async (name, payload, operation, path, submit) =>
                this.call(name, payload, exec, {
                  callIdentity: operation,
                  journalPath: path,
                  beforeSubmit: submit,
                  beforeExecute: validate,
                }) as Promise<RemoteToolResult>,
              args.audience,
            )) as JsonValue
          },
        }),
      ),
    )
  }

  async prepare(agent: Agent, number: number, signal: AbortSignal): Promise<void> {
    if (this.turns.get(agent)?.number === number) return
    const turn: Turn = { number, catalog: [], signal }
    this.turns.set(agent, turn)
    try {
      const email = hostedScheduleEnabled(this.runtime.config) && this.scheduleEmail?.(agent)
      const client = await this.runtime.getClient()
      const account = await client.whoami()
      if (
        account.authSubtype === 'api_key.admin_scoped' ||
        account.authSubtype === 'api_key.agent_scoped.unclaimed'
      ) {
        turn.held = true
        return
      }
      if (account.authSubtype !== 'api_key.agent_scoped.claimed') return
      const identity = await this.runtime.getIdentity()
      const remote = new RemoteMcp({
        apiKey: client._apiKey,
        baseUrl: client._baseUrl,
        identity: identity.id,
        journalPath: join(this.runtime.config.stateDir, 'remote-calls', hash(agent.session.id)),
      })
      const catalog = await remote.refresh({ signal })
      if (signal.aborted || this.turns.get(agent) !== turn) return
      turn.remote = remote
      turn.catalog = catalog.filter((tool) => !this.runtime.config.remoteToolsExclude.includes(tool.name))
      if (email)
        turn.email = {
          identity,
          prepare: scheduleRequester(email.source),
          validate: (callId) => email.validate(identity.id, callId),
        }
    } catch {
      // Existing local capabilities remain available; remote aliases fail closed.
    }
  }

  private current(exec: ToolRunContext): Turn {
    const turn = exec.agent && this.turns.get(exec.agent)
    if (!turn || exec.signal.aborted || turn.signal.aborted)
      throw new Error('The native turn no longer authorizes this tool')
    return turn
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    exec: ToolRunContext,
    options: Partial<RemoteCallOptions> = {},
  ): Promise<JsonValue> {
    const turn = this.current(exec)
    if (!exec.agent || !turn.remote || !exec.callId)
      throw new Error('Remote tools require a current native call identity')
    if (this.runtime.config.remoteToolsExclude.includes(name))
      throw new Error(`Inkbox tool ${name} is not available`)
    const agent = exec.agent
    const callId = exec.callId
    const email = name === 'inkbox_schedule_create' ? turn.email : undefined
    const count = email?.validate(callId)
    let missing = false
    if (email && count !== undefined) {
      const prepare = count === 1 ? email.prepare : scheduleRequester({})
      const prepared = await prepare(args, email.identity, turn.catalog)
      args = prepared.args
      missing = prepared.missing
    }
    const validate = async () => {
      if (this.current(exec) !== turn) throw new Error('The native turn was replaced')
      email?.validate(callId)
      await options.beforeExecute?.()
    }
    if (count !== undefined) await validate()
    if (!this.incoming(agent) && !this.runtime.config.autoApproveInkboxTools) {
      const result = await this.ctx.approval.request({
        agent,
        toolName: name,
        callId: exec.callId,
        reason: `Run Inkbox tool ${name}`,
        signal: exec.signal,
      })
      if (result !== 'allowed-once') throw new Error('The remote tool was not approved')
    }
    await validate()
    const event = this.source(agent)
    if (
      !options.beforeSubmit &&
      name === 'inkbox_email_reply' &&
      event?.channel === 'email' &&
      event.messageId &&
      typeof args.message_id === 'string' &&
      messageKey(args.message_id) === messageKey(event.messageId)
    ) {
      return (await directReply(
        turn.remote,
        sourceHash(event),
        replyJournal(this.runtime, event),
        args,
        hash([agent.session.id, turn.number, exec.callId]),
        validate,
        exec.signal,
      )) as JsonValue
    }
    const result = await turn.remote.call(name, args, {
      ...options,
      callIdentity: options.callIdentity ?? hash([agent.session.id, turn.number, exec.callId]),
      beforeExecute: validate,
      signal: exec.signal,
    })
    return (count !== undefined ? scheduleResult(result, missing) : result) as JsonValue
  }

  async compatibility(
    name: string,
    args: Record<string, unknown>,
    exec: ToolRunContext,
  ): Promise<{ handled: boolean; value?: unknown }> {
    if (!names[name]) return { handled: false }
    const turn = this.current(exec)
    if (turn.held) return { handled: false }
    return {
      handled: true,
      value: await this.call(names[name], contactArguments(name, args), exec),
    }
  }

  readOnly(agent: Agent, name: string): boolean | undefined {
    const turn = this.turns.get(agent)
    if (!turn || turn.signal.aborted) return undefined
    const annotations = turn.catalog.find((tool) => tool.name === name)?.annotations as
      | Record<string, unknown>
      | undefined
    return typeof annotations?.readOnlyHint === 'boolean' ? annotations.readOnlyHint : undefined
  }

  close(): void {
    for (const dispose of this.dispose.splice(0).reverse()) dispose()
  }
}

export function contactArguments(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const snake = (key: string) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  const values = Object.fromEntries(Object.entries(args).map(([key, value]) => [snake(key), value]))
  if (name === 'inkbox_lookup_contact' && Object.values(values).filter(Boolean).length !== 1)
    throw new Error('Specify one contact lookup criterion')
  if (name !== 'inkbox_create_contact' && name !== 'inkbox_update_contact') return values
  const { contact_id, ...fields } = values
  for (const key of ['emails', 'phones']) {
    const entries = fields[key]
    if (Array.isArray(entries))
      fields[key] = entries.map((entry) => {
        const value = entry as Record<string, unknown>
        return {
          [key === 'phones' ? 'value_e164' : 'value']: value.value,
          label: value.label ?? null,
          is_primary: value.isPrimary ?? false,
        }
      })
  }
  return {
    ...(name === 'inkbox_create_contact' ? { contact: fields } : { contact_id, patch: fields }),
  }
}
