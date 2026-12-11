export const REFUSALS = {
  included_credits_unavailable: [402, 'payment required', 'model_quota_exceeded'],
  included_credits_exhausted: [402, 'payment required', 'model_quota_exceeded'],
  spending_limit_reached: [402, 'payment required', 'model_quota_exceeded'],
  model_capacity_reserved: [429, 'model capacity reserved', 'model_quota_exceeded'],
  customer_model_key_rejected: [401, 'model key invalid', 'model_auth_failed'],
  customer_credits_exhausted: [402, 'payment required', 'model_quota_exceeded'],
} as const

export type RefusalReason = keyof typeof REFUSALS
export const REFUSAL_REASONS = Object.keys(REFUSALS) as RefusalReason[]

/** A turn error as the harness reports it when the Inkbox model gateway refuses the call. */
export function refusedTurnError(reason: RefusalReason) {
  const [status, label] = REFUSALS[reason]
  const body = JSON.stringify({
    error: {
      code: label.replaceAll(' ', '_'),
      reason,
      message: `${label}: ${reason}`,
      type: 'invalid_request_error',
    },
  })
  return { message: `${status} ${body}`, code: 'UNKNOWN', status }
}
