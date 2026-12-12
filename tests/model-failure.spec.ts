import { describe, expect, it } from 'vitest'
import { classifyModelFailure } from '../src/model-failure.js'

describe('classifyModelFailure', () => {
  it.each([
    [{ message: 'Insufficient Balance', code: 'QUOTA', status: 402 }, 'model_quota_exceeded'],
    [{ message: 'model key invalid: customer_model_key_rejected', code: 'UNKNOWN' }, 'model_auth_failed'],
    [
      { message: '429 {"error":{"reason":"model_capacity_reserved"}}', code: 'RATE_LIMIT', status: 429 },
      'model_quota_exceeded',
    ],
    [{ message: 'payment required: customer_credits_exhausted', code: 'UNKNOWN' }, 'model_quota_exceeded'],
    [{ message: 'You exceeded your current quota', code: 'RATE_LIMIT', status: 429 }, 'model_quota_exceeded'],
    [{ message: '{"error":{"code":"payment_required"}}', code: 'UNKNOWN' }, 'model_quota_exceeded'],
    [{ message: 'Your credit balance is too low', code: 'UNKNOWN', status: 400 }, 'model_quota_exceeded'],
    [{ message: 'Authentication Fails', code: 'UNKNOWN', status: 401 }, 'model_auth_failed'],
    [{ message: 'key rejected', code: 'INVALID_CREDENTIAL' }, 'model_auth_failed'],
    [{ message: 'permission_error', code: 'UNKNOWN', status: 403 }, 'model_auth_failed'],
    [{ message: 'Rate limit reached', code: 'RATE_LIMIT', status: 429 }, 'model_unavailable'],
    [{ message: 'Server overloaded', code: 'SERVER', status: 503 }, 'model_unavailable'],
    [{ message: 'socket hang up', code: 'TRANSPORT' }, 'model_unavailable'],
  ])('classifies %j', (failure, code) => {
    expect(classifyModelFailure(failure)).toBe(code)
  })

  it.each([
    undefined,
    { message: 'tool loop exploded', code: 'UNKNOWN' },
    { message: 'billing webhook returned 400', code: 'INTERNAL' },
    { message: 'context window exceeded', code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 },
    { message: 'empty response', code: 'EMPTY_RESPONSE' },
  ])('leaves %j unclassified', (failure) => {
    expect(classifyModelFailure(failure)).toBeUndefined()
  })
})
