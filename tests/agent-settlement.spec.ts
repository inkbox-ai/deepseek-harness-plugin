import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MODEL_REFUSAL_REPLIES } from '@inkbox/sdk'
import { expect, it, vi } from 'vitest'
import { AgentManager, SubmissionDeferred, settleAgent } from '../src/agent-manager.js'
import { ModelTurnError } from '../src/model-failure.js'
import { REFUSAL_REASONS, REFUSALS, refusedTurnError } from './fixtures/model-refusals.js'

it('waits for owned running and stopping jobs and their subsequent native turns', async () => {
  const pending = [
    { id: 'own', ownerSession: 'session', status: 'running' },
    { id: 'foreign', ownerSession: 'other', status: 'running' },
    { id: 'unowned', status: 'running' },
  ]
  let release: (() => void) | undefined
  let secondTurn = false
  const agent = {
    session: { id: 'session' },
    whenIdle: vi.fn(async () => {
      if (secondTurn) pending.push({ id: 'followup', ownerSession: 'session', status: 'stopping' })
      secondTurn = false
    }),
  } as unknown as Agent
  const jobs = {
    list: vi.fn(() => pending),
    wait: vi.fn(async (id: string) => {
      if (id === 'own')
        await new Promise<void>((resolve) => {
          release = resolve
        })
      const job = pending.find((item) => item.id === id)
      if (job) job.status = 'completed'
      if (id === 'own') secondTurn = true
    }),
  }
  let complete = false
  const work = settleAgent({ jobs } as unknown as Context, agent).then(() => {
    complete = true
  })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  expect(complete).toBe(false)
  release?.()
  await work
  expect(jobs.wait.mock.calls.map((call) => call[0])).toEqual(['own', 'followup'])
  expect(complete).toBe(true)
})

function fakeAgent() {
  let submitted = false
  let release: () => void = () => {}
  const idle = new Promise<void>((resolve) => {
    release = resolve
  })
  const agent = {
    session: { id: 'session', seq: 0, events: [] },
    inbox: { hasPending: false },
    whenIdle: vi.fn(() => (submitted ? idle : Promise.resolve())),
    followup: vi.fn(() => {
      submitted = true
    }),
    cancel: vi.fn(() => release()),
  }
  const ctx = { sessions: { flush: vi.fn(async () => {}) } } as unknown as Context
  const manager = new AgentManager(ctx, {} as never, {} as never)
  vi.spyOn(manager, 'get').mockResolvedValue(agent as unknown as Agent)
  return { agent, manager }
}

it.each(['pending', 'changed'])(
  'defers when the session becomes %s during the disk write',
  async (reason) => {
    const { agent, manager } = fakeAgent()
    let current = true
    await expect(
      manager.runMessage('route', {} as never, {
        requireEmptyInbox: true,
        beforeSubmit: async () => {
          if (reason === 'pending') agent.inbox.hasPending = true
          else current = false
        },
        current: () => current,
      }),
    ).rejects.toBeInstanceOf(SubmissionDeferred)
    expect(agent.followup).not.toHaveBeenCalled()
  },
)

it('cancels the running turn when the run is aborted', async () => {
  const { agent, manager } = fakeAgent()
  const controller = new AbortController()
  const run = manager.run('inbound:src', 'hi', { signal: controller.signal })
  await vi.waitFor(() => expect(agent.followup).toHaveBeenCalledOnce())
  controller.abort(new Error('timed out'))
  await expect(run).rejects.toThrow('timed out')
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'inkbox turn aborted' })
})

it('submits nothing when the run is aborted before it starts', async () => {
  const { agent, manager } = fakeAgent()
  await expect(
    manager.run('inbound:src', 'hi', { signal: AbortSignal.abort(new Error('stop')) }),
  ).rejects.toThrow('stop')
  expect(agent.followup).not.toHaveBeenCalled()
})

function endedAgent(error: Record<string, unknown>, later: { kind: string }[] = []) {
  const agent = {
    session: {
      id: 'session',
      seq: 0,
      events: [
        {
          seq: 0,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'partial' }] } },
        },
        { seq: 1, type: 'turn/end', data: { reason: { kind: 'error', error } } },
        ...later.map((reason, index) => ({ seq: 2 + index, type: 'turn/end', data: { reason } })),
      ],
    },
    whenIdle: vi.fn(async () => {}),
    followup: vi.fn(),
    cancel: vi.fn(),
  }
  const ctx = { sessions: { flush: vi.fn(async () => {}) } } as unknown as Context
  const manager = new AgentManager(ctx, {} as never, {} as never)
  vi.spyOn(manager, 'get').mockResolvedValue(agent as unknown as Agent)
  return manager
}

it.each([
  [{ message: 'Insufficient Balance', code: 'QUOTA', status: 402 }, 'model_quota_exceeded'],
  [{ message: 'Authentication Fails', code: 'UNKNOWN', status: 401 }, 'model_auth_failed'],
  [{ message: 'Server overloaded', code: 'SERVER', status: 503 }, 'model_unavailable'],
])('fails a turn that ended with a provider failure (%j)', async (error, code) => {
  const failure = await endedAgent(error)
    .run('inbound:src', 'hi')
    .catch((reason: unknown) => reason)
  expect(failure).toBeInstanceOf(ModelTurnError)
  expect((failure as ModelTurnError).code).toBe(code)
})

it.each(REFUSAL_REASONS)('carries the Inkbox reply for a refused model call (%s)', async (reason) => {
  const failure = await endedAgent(refusedTurnError(reason))
    .run('inbound:src', 'hi')
    .catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(ModelTurnError)
  expect((failure as ModelTurnError).code).toBe(REFUSALS[reason][2])
  expect((failure as ModelTurnError).refusalReply).toBe(MODEL_REFUSAL_REPLIES[reason])
})

it('carries no reply for a rate limit or an outage', async () => {
  for (const error of [
    { message: 'Rate limit reached for requests', code: 'RATE_LIMIT', status: 429 },
    { message: 'Service Unavailable', code: 'SERVER', status: 503 },
  ]) {
    const failure = (await endedAgent(error)
      .run('inbound:src', 'hi')
      .catch((reason: unknown) => reason)) as ModelTurnError
    expect(failure.code).toBe('model_unavailable')
    expect(failure.refusalReply).toBeUndefined()
  }
})

it('keeps the answer of a later turn that ended after a classified refusal', async () => {
  const error = { message: 'Server overloaded', code: 'SERVER', status: 503 }
  expect(await endedAgent(error, [{ kind: 'completed' }]).run('inbound:src', 'hi')).toBe('partial')
  await expect(endedAgent(error, [{ kind: 'aborted' }]).run('inbound:src', 'hi')).rejects.toBeInstanceOf(
    ModelTurnError,
  )
})

it('keeps an unclassified turn failure on the existing path', async () => {
  const error = { message: 'tool loop exploded', code: 'UNKNOWN' }
  expect(await endedAgent(error).run('inbound:src', 'hi')).toBe('partial')
  await expect(endedAgent(error).run('inbound:src', 'hi', { failOnError: true })).rejects.not.toBeInstanceOf(
    ModelTurnError,
  )
})
