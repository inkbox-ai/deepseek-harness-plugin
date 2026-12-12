import { modelRefusalReason, modelRefusalReply } from '@inkbox/sdk'

export type ModelFailureCode = 'model_quota_exceeded' | 'model_auth_failed' | 'model_unavailable'

export const MODEL_FAILURE_CODES: readonly ModelFailureCode[] = [
  'model_quota_exceeded',
  'model_auth_failed',
  'model_unavailable',
]

/** A turn the model provider refused or could not serve; the turn has ended. */
export class ModelTurnError extends Error {
  constructor(
    message: string,
    readonly code: ModelFailureCode,
    /** The sender-facing reply when Inkbox refused the call for an account reason. */
    readonly refusalReply?: string,
  ) {
    super(message)
  }
}

/** The reported failure as text, for finding an Inkbox refusal reason in it. */
function failureText(failure: unknown): string {
  if (typeof failure === 'string') return failure
  const message = (failure as { message?: unknown } | null)?.message
  let json = ''
  try {
    json = JSON.stringify(failure) ?? ''
  } catch {}
  return [typeof message === 'string' ? message : '', json].join(' ')
}

/** The Inkbox refusal reply for a model failure, or undefined when it names no refusal reason. */
export function refusalReply(failure: unknown): string | undefined {
  return modelRefusalReply(failureText(failure)) ?? undefined
}

const QUOTA_CODES = new Set(['QUOTA'])
const AUTH_CODES = new Set(['INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'AUTHENTICATION', 'PERMISSION'])
const UNAVAILABLE_CODES = new Set(['RATE_LIMIT', 'SERVER', 'OVERLOADED', 'TIMEOUT', 'TRANSPORT'])
const QUOTA =
  /insufficient[_ ]quota|usage[_ ]?limit[_ ]?exceeded|quota[_ ]exceeded|exceeded your current quota|credit balance is too low|insufficient[_ ](?:balance|credits?|funds)|run out of credits|billing[_ ](?:error|details)|spending limit|payment[_ ]required/i
const AUTH =
  /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ](?:error|failed|fails)|permission[_ ]error|unauthori[sz]ed|model[_ ]not[_ ]found|does not have access to (?:the )?model|invalid[_ ]credential|missing[_ ]credential/i
const UNAVAILABLE =
  /rate[_ ]limit|overloaded|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|econnreset|econnrefused|etimedout|socket hang up|connection (?:reset|refused|error)|network connection/i

/**
 * Maps the failure reported for a model call to a failure code. Anything not
 * clearly a quota, credential or provider-availability failure stays unclassified.
 */
export function classifyModelFailure(failure: unknown): ModelFailureCode | undefined {
  if (!failure) return undefined
  const refused = modelRefusalReason(failureText(failure))
  if (refused === 'customer_model_key_rejected') return 'model_auth_failed'
  // Every other refusal is an account limit that retrying will not clear.
  if (refused) return 'model_quota_exceeded'
  const value = (typeof failure === 'object' ? failure : {}) as Record<string, unknown>
  const code = typeof value.code === 'string' ? value.code.toUpperCase() : ''
  const status = [value.status, value.statusCode]
    .map(Number)
    .find((candidate) => Number.isInteger(candidate) && candidate > 0)
  const text = [typeof failure === 'string' ? failure : '', value.message, value.code]
    .filter((part) => typeof part === 'string')
    .join(' ')
  if (QUOTA_CODES.has(code) || status === 402 || QUOTA.test(text)) return 'model_quota_exceeded'
  if (AUTH_CODES.has(code) || status === 401 || status === 403 || AUTH.test(text)) return 'model_auth_failed'
  if (
    UNAVAILABLE_CODES.has(code) ||
    status === 429 ||
    (status !== undefined && status >= 500 && status < 600)
  )
    return 'model_unavailable'
  if (UNAVAILABLE.test(text)) return 'model_unavailable'
  return undefined
}
