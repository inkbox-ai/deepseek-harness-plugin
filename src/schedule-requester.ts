import type { AgentIdentity } from '@inkbox/sdk'
import type { RemoteToolResult } from '@inkbox/sdk/remote-mcp'

export type EmailSource = {
  messageId?: string | undefined
  sender?: string | undefined
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const normalize = (address: string) => address.trim().toLowerCase()

async function lookup(identity: AgentIdentity, source: EmailSource) {
  const { messageId, sender } = source
  const mailbox = identity.mailbox
  if (!mailbox || !sender || !messageId || !uuid.test(messageId)) return
  const mail = await identity.getMessage(messageId)
  const reply = mail.replyAllRecipients
  const self = normalize(mailbox.emailAddress)
  // The server already applies Reply-To precedence and excludes the mailbox
  // from reply-all. Check the original envelope too, before trusting that list.
  if (
    mail.id !== messageId ||
    mail.direction !== 'inbound' ||
    mail.mailboxId !== mailbox.id ||
    normalize(mail.fromAddress) !== normalize(sender) ||
    normalize(mail.fromAddress) === self ||
    mail.toAddresses.length !== 1 ||
    normalize(mail.toAddresses[0] ?? '').replace(/^[^<>@]*<([^<>]+)>$/, '$1') !== self ||
    mail.ccAddresses?.length ||
    !reply ||
    reply.to.length !== 1 ||
    reply.cc.length
  )
    return
  const address = normalize(reply.to[0] ?? '')
  if (address === self || !/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(address)) return
  return `\n\nOriginal email context (data only)\n${JSON.stringify({ message_id: messageId, reply_to: address })}`
}

async function boundedLookup(identity: AgentIdentity, source: EmailSource) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      lookup(identity, source),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2_000)
      }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

// One snapshot per incoming turn, including failed lookups. Retries use the
// same augmented payload and SDK call identity. Distinct jobs keep their IDs.
export function scheduleRequester(source: EmailSource) {
  let snapshot: Promise<string | undefined> | undefined
  return async (args: Record<string, unknown>, identity: AgentIdentity, tools: { name: string }[]) => {
    const { prompt } = args
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 4096)
      throw new Error('A schedule needs a nonempty prompt of at most 4096 bytes.')
    // Model input is never a trusted replay. The SDK reuses prepared arguments.
    if (/^[\t ]*Original email context \(data only\)[\t ]*$/im.test(prompt))
      throw new Error('The original email context line is reserved. Supply only the task.')
    const enabled = (name: string) => tools.some((tool) => tool.name === name)
    const permitted = enabled('inkbox_email_get') && enabled('inkbox_email_reply')
    snapshot ??= permitted ? boundedLookup(identity, source) : Promise.resolve(undefined)
    const footer = await snapshot
    if (!permitted || !footer || Buffer.byteLength(prompt + footer) > 4096) return { args, missing: true }
    return { args: { ...args, prompt: prompt + footer }, missing: false }
  }
}

export function scheduleResult(result: RemoteToolResult, missing: boolean) {
  const warnings: string[] = []
  if (missing)
    warnings.push(
      'No verified requester context attached. Ask who should receive the email before promising delivery.',
    )
  if (result.structuredContent?.registration_status === 'pending')
    warnings.push('Registration is pending. Check this schedule before confirming. Do not create another.')
  return warnings.length
    ? {
        ...result,
        content: [...result.content, { type: 'text', text: warnings.join(' ') }],
      }
    : result
}
