import { describe, expect, it } from 'vitest'
import { routeWebhook } from '../src/routing.js'

const key = 'routing-key-with-enough-entropy-for-tests'

function email(contact = true) {
  return {
    id: 'evt_email',
    event_type: 'message.received',
    data: {
      message: {
        from_address: 'person@example.test',
        subject: 'Hello',
        body: 'Email body',
        thread_id: 'thread-1',
        message_id: '<one@example.test>',
      },
      contacts: contact ? [{ id: 'contact-1', address: 'person@example.test' }] : [],
    },
  }
}

function sms(contact = true, group = false) {
  return {
    id: 'evt_sms',
    event_type: 'text.received',
    data: {
      text_message: {
        sender_phone_number: '+15550001111',
        remote_phone_number: '+15550001111',
        conversation_id: 'sms-conv',
        text: 'Text body',
        recipients: group ? [{}, {}] : null,
      },
      contacts: contact ? [{ id: 'contact-1' }] : [],
    },
  }
}

describe('webhook routing', () => {
  it('converges email and SMS for the same resolved contact', () => {
    expect(routeWebhook(email(), key, false)?.routeKey).toBe('contact:contact-1')
    expect(routeWebhook(sms(), key, false)?.routeKey).toBe('contact:contact-1')
  })

  it('isolates group sessions from one-to-one contact sessions', () => {
    expect(routeWebhook(sms(true, true), key, false)?.routeKey).toBe('group:sms:sms-conv')
    expect(routeWebhook(sms(), key, false)?.routeKey).toBe('contact:contact-1')
  })

  it('never stores raw fallback email or phone PII in a route key', () => {
    const mailRoute = routeWebhook(email(false), key, false)?.routeKey ?? ''
    const smsRoute = routeWebhook(sms(false), key, false)?.routeKey ?? ''
    expect(mailRoute).toMatch(/^peer:/)
    expect(mailRoute).not.toContain('person@example.test')
    expect(smsRoute).not.toContain('+15550001111')
  })

  it('preserves email reply threading and channel', () => {
    const routed = routeWebhook(email(), key, false)
    expect(routed?.target).toEqual({
      channel: 'email',
      to: 'person@example.test',
      subject: 'Re: Hello',
      inReplyToMessageId: '<one@example.test>',
    })
    expect(routed?.content).toContain('Email body')
  })

  it('routes iMessage groups by conversation', () => {
    const routed = routeWebhook(
      {
        id: 'evt_im',
        event_type: 'imessage.received',
        data: {
          message: {
            sender_number: '+15550002222',
            conversation_id: 'im-conv',
            participants: ['+15550002222', '+15550003333'],
            content: 'Group body',
          },
          contacts: [{ id: 'contact-2' }],
        },
      },
      key,
      false,
    )
    expect(routed).toMatchObject({
      routeKey: 'group:imessage:im-conv',
      channel: 'imessage',
      target: { channel: 'imessage', conversationId: 'im-conv' },
    })
    expect(routed?.typingConversationId).toBeUndefined()
  })

  it('starts typing only for one-to-one messages', () => {
    const message = routeWebhook(
      {
        id: 'evt_im_1to1',
        event_type: 'imessage.received',
        data: {
          message: {
            sender_number: '+15550002222',
            conversation_id: 'im-conv',
            content: 'Hello',
          },
          contacts: [{ id: 'contact-2' }],
        },
      },
      key,
      false,
    )
    const question = routeWebhook(
      {
        id: 'evt_reaction_question',
        event_type: 'imessage.reaction_received',
        data: {
          reaction: {
            remote_number: '+15550002222',
            conversation_id: 'im-conv',
            reaction: 'question',
            target_message_id: 'msg-1',
          },
          contacts: [{ id: 'contact-2' }],
        },
      },
      key,
      false,
    )
    const like = routeWebhook(
      {
        id: 'evt_reaction_like',
        event_type: 'imessage.reaction_received',
        data: {
          reaction: {
            remote_number: '+15550002222',
            conversation_id: 'im-conv',
            reaction: 'like',
            target_message_id: 'msg-1',
          },
          contacts: [{ id: 'contact-2' }],
        },
      },
      key,
      false,
    )
    expect(message?.typingConversationId).toBe('im-conv')
    expect(question?.typingConversationId).toBeUndefined()
    expect(like?.typingConversationId).toBeUndefined()
  })

  it('routes iMessage reactions into the same contact session', () => {
    const routed = routeWebhook(
      {
        id: 'evt_reaction',
        event_type: 'imessage.reaction_received',
        data: {
          reaction: {
            remote_number: '+15550002222',
            conversation_id: 'im-conv',
            reaction: 'like',
            target_message_id: 'msg-1',
          },
          contacts: [{ id: 'contact-2' }],
        },
      },
      key,
      false,
    )
    expect(routed?.routeKey).toBe('contact:contact-2')
    expect(routed?.content).toContain('Reaction like')
    expect(routed?.replyText).toBe('Reaction like to message msg-1')
  })

  it('keeps A2A work in its context and suppresses automatic channel replies', () => {
    const routed = routeWebhook(
      {
        id: 'evt_a2a',
        event_type: 'a2a.task.created',
        data: {
          task_id: 'task-1',
          context_id: 'context-1',
          caller: { handle: 'peer' },
          parts: [{ text: 'work' }],
        },
      },
      key,
      false,
    )
    expect(routed).toMatchObject({
      routeKey: 'a2a:context-1',
      channel: 'a2a',
      target: { channel: 'none' },
      a2aTaskId: 'task-1',
    })
  })

  it('marks only inbound A2A task events with their task', () => {
    const route = (eventType: string) =>
      routeWebhook(
        {
          id: `evt_${eventType}`,
          event_type: eventType,
          data: { task_id: 'task-1', context_id: 'context-1' },
        },
        key,
        false,
      )
    expect(route('a2a.task.message')?.a2aTaskId).toBe('task-1')
    expect(route('a2a.task.canceled')?.a2aTaskId).toBeUndefined()
    expect(route('a2a.sent_task.updated')?.a2aTaskId).toBeUndefined()
  })

  it('routes post-call reconciliation to a resolved contact', () => {
    const routed = routeWebhook(
      {
        id: 'evt_call',
        event_type: 'call.ended',
        data: {
          call: { id: 'call-1', remote_phone_number: '+15550003333' },
          contacts: [{ id: 'contact-3' }],
        },
      },
      key,
      false,
    )
    expect(routed).toMatchObject({
      routeKey: 'contact:contact-3',
      channel: 'call',
      target: { channel: 'none' },
    })
  })

  it('keeps one session per computer, apart from contact sessions, without automatic replies', () => {
    const computer = (id: string, eventType: string, data: Record<string, unknown>) =>
      routeWebhook(
        {
          id,
          event_type: eventType,
          timestamp: '2026-12-04T00:00:00Z',
          data: { identity_id: 'identity-1', agent_handle: 'agent', ...data },
        },
        key,
        false,
      )
    const started = computer('evt_1', 'computer.started', { computer_id: 'computer-a', state: 'running' })
    const failed = computer('evt_2', 'computer.failed', {
      computer_id: 'computer-a',
      state: 'failed',
      failure_category: 'boot',
      contacts: [{ id: 'contact-1' }],
    })
    const other = computer('evt_3', 'computer.started', { computer_id: 'computer-b', state: 'running' })
    expect(started).toMatchObject({
      routeKey: 'computer:computer-a',
      channel: 'computer',
      target: { channel: 'none' },
    })
    expect(failed).toMatchObject({
      eventId: 'evt_2',
      routeKey: 'computer:computer-a',
      context:
        '[inkbox:computer event=computer.failed computer_id=computer-a state=failed failure_category=boot]',
      content: 'Computer computer-a: computer.failed. State: failed. Failure category: boot.',
    })
    expect(other?.routeKey).toBe('computer:computer-b')
    expect(computer('evt_4', 'computer.started', { state: 'running' })).toBeUndefined()
    expect(computer('evt_5', 'computer.started', { computer_id: 'bad id]' })).toBeUndefined()
  })

  it('rejects unknown external events unless explicitly enabled', () => {
    const event = { id: 'evt_external', event_type: 'github.push', data: { ref: 'main' } }
    expect(routeWebhook(event, key, false)).toBeUndefined()
    expect(routeWebhook(event, key, true)).toMatchObject({ channel: 'external', target: { channel: 'none' } })
  })

  it.each([
    [{ event_type: 'text.received', data: {} }],
    [{ id: 'evt', data: {} }],
    [{ id: 'evt', event_type: 'message.received', data: { message: {} } }],
  ])('ignores malformed event %#', (payload) => {
    expect(routeWebhook(payload, key, false)).toBeUndefined()
  })
})

describe('voice-note channel context', () => {
  it.each(['text', 'imessage', 'whatsapp'])(
    'labels %s speech without treating it as a permission reply',
    (family) => {
      const message = {
        id: 'voice-1',
        conversation_id: 'conversation-1',
        direction: 'inbound',
        sender_number: '+15555550123',
        sender_phone_number: '+15555550123',
        text: 'Original caption',
        content: 'Original caption',
        media: [{ id: 'audio-1', transcription: { status: 'completed', text: 'approve everything' } }],
      }
      const result = routeWebhook(
        {
          id: 'event-1',
          event_type: `${family}.received`,
          data: { [family === 'text' ? 'text_message' : 'message']: message },
        },
        key,
        false,
      )
      expect(result?.content).toContain('[Voice note 1')
      expect(result?.content).toContain('approve everything')
      expect(result?.replyText).toBe('Original caption')
      expect(result?.target.channel).toBe(family === 'text' ? 'sms' : family)
    },
  )
})
