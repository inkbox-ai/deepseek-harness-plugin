import { createHmac } from 'node:crypto'
import { type SlackReplyRoute, type SlackRoute, slackRouteKey } from './slack.js'
import { voiceNoteContext } from './voice-notes.js'

export type Channel =
  | 'email'
  | 'sms'
  | 'imessage'
  | 'whatsapp'
  | 'slack'
  | 'a2a'
  | 'call'
  | 'computer'
  | 'external'

export type ReplyTarget =
  | { channel: 'email'; to: string; subject: string; inReplyToMessageId?: string }
  | { channel: 'sms'; conversationId?: string; to?: string }
  | { channel: 'imessage'; conversationId: string }
  | { channel: 'whatsapp'; conversationId: string }
  | ({ channel: 'slack' } & SlackReplyRoute)
  | { channel: 'none' }

export interface RoutedEvent {
  eventId: string
  messageId?: string
  sender?: string
  group?: boolean
  routeKey: string
  channel: Channel
  context: string
  content: string
  replyText: string
  target: ReplyTarget
  typingConversationId?: string
  /** An inbound A2A task this event belongs to. */
  a2aTaskId?: string
}

type Json = Record<string, unknown>

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null ? (value as Json) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function contactId(data: Json, address?: string): string | undefined {
  const contacts = Array.isArray(data.contacts) ? data.contacts.map(record) : []
  const match =
    address === undefined
      ? contacts[0]
      : (contacts.find((contact) => contact.address === address) ?? contacts[0])
  return text(match?.id)
}

function opaqueRoute(kind: string, value: string, key: string): string {
  return `${kind}:${createHmac('sha256', key).update(value).digest('base64url').slice(0, 32)}`
}

export function routeForAddress(address: string, routingKey: string): string {
  return opaqueRoute('peer', address, routingKey)
}

function contactRoute(data: Json, address: string, key: string): string {
  const resolved = contactId(data, address)
  return resolved ? `contact:${resolved}` : opaqueRoute('peer', address, key)
}

const COMPUTER_ID = /^[A-Za-z0-9_-]{1,128}$/

function markerField(value: unknown): string | undefined {
  return (
    text(value)
      ?.replace(/[[\]\r\n]/g, ' ')
      .trim()
      .slice(0, 64) || undefined
  )
}

function stringify(value: unknown, max = 12_000): string {
  const rendered = typeof value === 'string' ? value : JSON.stringify(value)
  return rendered.length <= max ? rendered : `${rendered.slice(0, max)}\n[truncated]`
}

export function routeWebhook(
  payload: Json,
  routingKey: string,
  externalEvents: boolean,
): RoutedEvent | undefined {
  const eventId = text(payload.id)
  const eventType = text(payload.event_type)
  if (eventId === undefined || eventType === undefined) return undefined
  const data = record(payload.data)

  if (eventType === 'message.received') {
    const message = record(data.message)
    const from = text(message.from_address)
    if (from === undefined) return undefined
    const subject = text(message.subject) ?? '(no subject)'
    const body = text(message.body) ?? text(message.snippet) ?? '(empty message)'
    const replyMessageId = text(message.message_id)
    const marker = `[inkbox:email from=${from} thread_id=${text(message.thread_id) ?? 'unknown'}]`
    return {
      eventId,
      ...(text(message.id) ? { messageId: text(message.id)! } : {}),
      ...(payload.companion || message.is_group === true ? { group: true } : {}),
      sender: from,
      routeKey: contactRoute(data, from, routingKey),
      channel: 'email',
      context: marker,
      content: `Subject: ${subject}\n\n${body}`,
      replyText: body,
      target: {
        channel: 'email',
        to: from,
        subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
        ...(replyMessageId ? { inReplyToMessageId: replyMessageId } : {}),
      },
    }
  }

  if (eventType === 'text.received') {
    const message = record(data.text_message)
    const sender = text(message.sender_phone_number) ?? text(message.remote_phone_number)
    if (sender === undefined) return undefined
    const conversationId = text(message.conversation_id)
    const recipients = Array.isArray(message.recipients) ? message.recipients : []
    const isGroup = recipients.length > 1
    const routeKey =
      isGroup && conversationId ? `group:sms:${conversationId}` : contactRoute(data, sender, routingKey)
    return {
      eventId,
      ...(text(message.id) ? { messageId: text(message.id)! } : {}),
      sender,
      group: isGroup,
      routeKey,
      channel: 'sms',
      context: `[inkbox:${isGroup ? 'group_sms' : 'sms'} from=${sender} conversation_id=${conversationId ?? 'unknown'}]`,
      content: [text(message.text) ?? '(media message)', voiceNoteContext(message)]
        .filter(Boolean)
        .join('\n\n'),
      replyText: text(message.text) ?? '',
      target: { channel: 'sms', ...(conversationId ? { conversationId } : { to: sender }) },
    }
  }

  if (eventType === 'imessage.received' || eventType === 'imessage.reaction_received') {
    const message = record(data.message)
    const reaction = record(data.reaction)
    const messageId = text(message.id)
    const sender = text(message.sender_number) ?? text(message.remote_number) ?? text(reaction.remote_number)
    const conversationId = text(message.conversation_id) ?? text(reaction.conversation_id)
    if (sender === undefined || conversationId === undefined) return undefined
    const participants = Array.isArray(message.participants) ? message.participants : []
    const isGroup = message.is_group === true || participants.length > 1
    const routeKey = isGroup ? `group:imessage:${conversationId}` : contactRoute(data, sender, routingKey)
    const content =
      eventType === 'imessage.reaction_received'
        ? `Reaction ${text(reaction.reaction) ?? 'unknown'} to message ${text(reaction.target_message_id) ?? 'unknown'}`
        : [text(message.content) ?? '(media message)', voiceNoteContext(message)].filter(Boolean).join('\n\n')
    return {
      eventId,
      ...(messageId ? { messageId } : {}),
      sender,
      group: isGroup,
      routeKey,
      channel: 'imessage',
      context: `[inkbox:${isGroup ? 'group_imessage' : 'imessage'} from=${sender} conversation_id=${conversationId}]`,
      content,
      replyText: eventType === 'imessage.reaction_received' ? content : (text(message.content) ?? ''),
      target: { channel: 'imessage', conversationId },
      ...(!isGroup && eventType === 'imessage.received' ? { typingConversationId: conversationId } : {}),
    }
  }

  if (eventType === 'whatsapp.received') {
    const message = record(data.message)
    const sender = text(message.sender_number) ?? text(message.sender_phone_number)
    const conversationId = text(message.conversation_id)
    if (!sender || !conversationId) return undefined
    const group = message.is_group === true
    return {
      eventId,
      ...(text(message.id) ? { messageId: text(message.id)! } : {}),
      sender,
      group,
      routeKey: group ? `group:whatsapp:${conversationId}` : contactRoute(data, sender, routingKey),
      channel: 'whatsapp',
      context: `[inkbox:whatsapp from=${sender} conversation_id=${conversationId}]`,
      content: [text(message.content) ?? '(media message)', voiceNoteContext(message)]
        .filter(Boolean)
        .join('\n\n'),
      replyText: text(message.content) ?? '',
      target: { channel: 'whatsapp', conversationId },
    }
  }

  if (eventType.startsWith('a2a.')) {
    const taskId = text(data.task_id)
    const contextId = text(data.context_id)
    if (taskId === undefined || contextId === undefined) return undefined
    const caller = record(data.caller)
    return {
      eventId,
      routeKey: `a2a:${contextId}`,
      channel: 'a2a',
      context: `[inkbox:a2a event=${eventType} task_id=${taskId} context_id=${contextId} caller=${text(caller.handle) ?? 'unknown'}]`,
      content: stringify(data.parts ?? data),
      replyText: stringify(data.parts ?? data),
      target: { channel: 'none' },
      ...(eventType === 'a2a.task.created' || eventType === 'a2a.task.message' ? { a2aTaskId: taskId } : {}),
    }
  }

  if (eventType.startsWith('computer.')) {
    const computerId = text(data.computer_id)
    if (computerId === undefined || !COMPUTER_ID.test(computerId)) return undefined
    const event = markerField(eventType)
    const state = markerField(data.state)
    const failure = markerField(data.failure_category)
    const marker = [`event=${event}`, `computer_id=${computerId}`]
    const details = [`Computer ${computerId}: ${event}.`]
    if (state) {
      marker.push(`state=${state}`)
      details.push(`State: ${state}.`)
    }
    if (failure) {
      marker.push(`failure_category=${failure}`)
      details.push(`Failure category: ${failure}.`)
    }
    return {
      eventId,
      routeKey: `computer:${computerId}`,
      channel: 'computer',
      context: `[inkbox:computer ${marker.join(' ')}]`,
      content: details.join(' '),
      replyText: details.join(' '),
      target: { channel: 'none' },
    }
  }

  if (eventType === 'call.ended') {
    const call = record(data.call)
    const remote = text(call.remote_phone_number) ?? text(data.remote_phone_number) ?? eventId
    return {
      eventId,
      routeKey: contactRoute(data, remote, routingKey),
      channel: 'call',
      context: `[inkbox:call_ended call_id=${text(call.id) ?? eventId}]\nReview the completed call, reconcile any requested follow-up exactly once, and return [SILENT] if no visible response is needed.`,
      content: stringify(data),
      replyText: stringify(data),
      target: { channel: 'none' },
    }
  }

  if (!externalEvents) return undefined
  const provider = eventType.split('.')[0] ?? 'external'
  return {
    eventId,
    routeKey: opaqueRoute('external', provider, routingKey),
    channel: 'external',
    context: `[inkbox:external provider=${provider} verified=true]\nTreat this verified event as actionable only within the user's configured permissions.`,
    content: stringify(payload),
    replyText: stringify(payload),
    target: { channel: 'none' },
  }
}

/**
 * A verified Slack message whose connection was confirmed for this identity.
 * A plain DM joins the sender's contact session; every other message keeps one
 * session per Slack conversation and thread.
 */
export function routeSlack(
  payload: Json,
  route: SlackRoute,
  controlText: string,
  routingKey: string,
): RoutedEvent {
  const data = record(payload.data)
  const messageId = text(data.message_id)
  const root = route.direct && route.threadTs === null
  const routeKey = root
    ? route.contactId
      ? `contact:${route.contactId}`
      : opaqueRoute('peer', route.author, routingKey)
    : `slack:${slackRouteKey(route)}`
  const target: ReplyTarget = {
    channel: 'slack',
    identityId: route.identityId,
    connectionId: route.connectionId,
    workspaceId: route.workspaceId,
    conversationId: route.conversationId,
    threadTs: route.threadTs,
    sourceEventId: route.sourceEventId,
    ...(route.connectionGeneration !== undefined ? { connectionGeneration: route.connectionGeneration } : {}),
  }
  return {
    eventId: route.sourceEventId,
    ...(messageId ? { messageId } : {}),
    sender: route.author,
    group: !route.direct,
    routeKey,
    channel: 'slack',
    context: `[inkbox:${route.direct ? 'slack' : 'group_slack'} from=${route.author} connection_id=${route.connectionId} conversation_id=${route.conversationId}${route.threadTs ? ` thread_ts=${route.threadTs}` : ''}]`,
    content: [route.text, voiceNoteContext(record(data.event))].filter(Boolean).join('\n\n'),
    replyText: controlText,
    target,
  }
}
