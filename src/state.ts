import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import lockfile from 'proper-lockfile'
import { MODEL_FAILURE_CODES, type ModelFailureCode } from './model-failure.js'
import type { ReplyTarget } from './routing.js'

export interface RouteRecord {
  sessionId: string
  created: boolean
  replies?: Record<string, string>
}

export interface PendingDelivery {
  nativeReply?: { routeKey: string; messageId: string }
  state?: 'ready' | 'submitted' | 'uncertain' | 'rejected' | 'quarantined'
  eventIds: string[]
  target: ReplyTarget
  response: string
  attempts: number
  nextAttemptAt: number
}

/** Only the source reference and retry schedule survive preparation. */
export interface PendingConversation {
  eventId: string
  routeKey: string
  reference: string
  attempts: number
  dueAt: number
}

/** An event whose turn ended with a classified failure. */
export interface FailedEvent {
  code: ModelFailureCode | 'native_dispatch_failed'
  at: number
}

/** A native Slack stop and the turns it targeted when first received. */
export interface SlackStopReceipt {
  targets: string[]
  at: number
}

export interface GatewayState {
  version: 1
  routingKey: string
  routes: Record<string, RouteRecord>
  preparations: Record<string, PendingConversation>
  conversationEvents: Record<string, string>
  conversationSources: Record<string, string>
  seen: Record<string, number>
  replied: Record<string, number>
  failed: Record<string, FailedEvent>
  deliveries: Record<string, PendingDelivery>
  slackStops: Record<string, SlackStopReceipt>
}

const EMPTY_AGE_MS = 14 * 24 * 60 * 60 * 1000

function freshState(): GatewayState {
  return {
    version: 1,
    routingKey: randomBytes(32).toString('base64url'),
    routes: {},
    preparations: {},
    conversationEvents: {},
    conversationSources: {},
    seen: {},
    replied: {},
    failed: {},
    deliveries: {},
    slackStops: {},
  }
}

function validate(value: unknown): GatewayState {
  if (typeof value !== 'object' || value === null) throw new Error('Gateway state must be an object')
  const raw = value as Partial<GatewayState>
  if (raw.version !== 1 || typeof raw.routingKey !== 'string' || raw.routingKey.length < 32) {
    throw new Error('Gateway state has an unsupported format')
  }
  return {
    version: 1,
    routingKey: raw.routingKey,
    routes: raw.routes && typeof raw.routes === 'object' ? raw.routes : {},
    preparations: validatePreparations(raw),
    conversationEvents: raw.conversationEvents ?? {},
    conversationSources:
      raw.conversationSources ??
      Object.fromEntries(Object.entries(raw.conversationEvents ?? {}).map(([id, source]) => [source, id])),
    seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
    replied: raw.replied && typeof raw.replied === 'object' ? raw.replied : {},
    failed: validateFailed(raw.failed),
    deliveries: validateDeliveries(raw.deliveries),
    slackStops: validateSlackStops(raw.slackStops),
  }
}

function validatePreparations(state: Partial<GatewayState>): Record<string, PendingConversation> {
  const validated: Record<string, PendingConversation> = {}
  for (const [id, pending] of Object.entries(state.preparations ?? {})) {
    if (
      !pending ||
      pending.eventId !== id ||
      !state.conversationEvents?.[id] ||
      state.seen?.[id] === undefined ||
      state.replied?.[id] !== undefined ||
      state.failed?.[id] ||
      state.deliveries?.[id] ||
      typeof pending.routeKey !== 'string' ||
      !pending.routeKey ||
      typeof pending.reference !== 'string' ||
      !pending.reference ||
      !Number.isSafeInteger(pending.attempts) ||
      pending.attempts < 0 ||
      !Number.isSafeInteger(pending.dueAt) ||
      pending.dueAt < 0
    )
      continue
    const { eventId, routeKey, reference, attempts, dueAt } = pending
    validated[id] = { eventId, routeKey, reference, attempts, dueAt }
  }
  return validated
}

function validateFailed(value: unknown): Record<string, FailedEvent> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const validated: Record<string, FailedEvent> = {}
  for (const [id, candidate] of Object.entries(value)) {
    const raw = candidate as Partial<FailedEvent> | null
    if (
      raw &&
      (raw.code === 'native_dispatch_failed' || MODEL_FAILURE_CODES.includes(raw.code as ModelFailureCode)) &&
      typeof raw.at === 'number'
    )
      validated[id] = { code: raw.code as FailedEvent['code'], at: raw.at }
  }
  return validated
}

function validateSlackStops(value: unknown): Record<string, SlackStopReceipt> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const validated: Record<string, SlackStopReceipt> = {}
  for (const [id, candidate] of Object.entries(value)) {
    const raw = candidate as Partial<SlackStopReceipt> | null
    if (
      raw &&
      Array.isArray(raw.targets) &&
      raw.targets.every((target) => typeof target === 'string') &&
      typeof raw.at === 'number'
    )
      validated[id] = { targets: raw.targets, at: raw.at }
  }
  return validated
}

function validateDeliveries(value: unknown): Record<string, PendingDelivery> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const validated: Record<string, PendingDelivery> = {}
  for (const [deliveryId, candidate] of Object.entries(value)) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue
    const raw = candidate as Partial<PendingDelivery>
    if (
      !Array.isArray(raw.eventIds) ||
      !raw.eventIds.every((eventId) => typeof eventId === 'string') ||
      typeof raw.target !== 'object' ||
      raw.target === null ||
      typeof raw.response !== 'string' ||
      typeof raw.attempts !== 'number' ||
      typeof raw.nextAttemptAt !== 'number'
    )
      continue
    validated[deliveryId] = raw as PendingDelivery
  }
  return validated
}

export class StateStore {
  private state: GatewayState | undefined
  private mutationTail: Promise<void> = Promise.resolve()

  constructor(readonly path: string) {}

  async initialize(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
    try {
      await stat(this.path)
    } catch {
      const handle = await open(this.path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return undefined
        throw error
      })
      if (handle !== undefined) {
        try {
          await handle.writeFile(`${JSON.stringify(freshState())}\n`, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      }
    }
    this.state = await this.read()
  }

  snapshot(): GatewayState {
    if (this.state === undefined) throw new Error('Gateway state has not been initialized')
    return structuredClone(this.state)
  }

  async mutate<T>(change: (state: GatewayState) => T): Promise<T> {
    const operation = this.mutationTail.then(() => this.mutateLocked(change))
    this.mutationTail = operation.then(
      () => undefined,
      () => undefined,
    )
    return operation
  }

  private async mutateLocked<T>(change: (state: GatewayState) => T): Promise<T> {
    const release = await lockfile.lock(this.path, {
      realpath: false,
      retries: { retries: 8, minTimeout: 20, maxTimeout: 250 },
    })
    try {
      const current = await this.read()
      const result = change(current)
      prune(current, Date.now())
      await this.write(current)
      this.state = current
      return result
    } finally {
      await release()
    }
  }

  private async read(): Promise<GatewayState> {
    return validate(JSON.parse(await readFile(this.path, 'utf8')))
  }

  private async write(state: GatewayState): Promise<void> {
    const temp = `${this.path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temp, this.path)
  }
}

function prune(state: GatewayState, now: number): void {
  const cutoff = now - EMPTY_AGE_MS
  for (const table of [state.seen, state.replied]) {
    for (const [key, timestamp] of Object.entries(table))
      if (timestamp < cutoff && !state.conversationEvents[key]) delete table[key]
  }
  for (const [key, failure] of Object.entries(state.failed))
    if (failure.at < cutoff && !state.conversationEvents[key]) delete state.failed[key]
  for (const [key, receipt] of Object.entries(state.slackStops))
    if (receipt.at < cutoff) delete state.slackStops[key]
}
