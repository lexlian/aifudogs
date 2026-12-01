import { describe, expect, it } from 'vitest'
import {
  anthropicErrorType,
  ANTHROPIC_ERROR_TYPE,
  ANTHROPIC_ERROR_TYPE_DEFAULT,
} from '../src/anthropic-errors.ts'

describe('the Anthropic error type table', () => {
  it('maps every status the Messages API names to its error type', () => {
    expect({ ...ANTHROPIC_ERROR_TYPE }).toEqual({
      400: 'invalid_request_error',
      401: 'authentication_error',
      402: 'billing_error',
      403: 'permission_error',
      404: 'not_found_error',
      409: 'conflict_error',
      413: 'request_too_large',
      429: 'rate_limit_error',
      504: 'timeout_error',
      529: 'overloaded_error',
    })
  })

  it('renders an unmapped status as the documented default', () => {
    expect(ANTHROPIC_ERROR_TYPE_DEFAULT).toBe('api_error')
    for (const status of [418, 500, 502, 503]) {
      expect(anthropicErrorType(status)).toBe('api_error')
    }
  })

  it('answers the same type through the table and the helper', () => {
    for (const [status, type] of Object.entries(ANTHROPIC_ERROR_TYPE)) {
      expect(anthropicErrorType(Number(status))).toBe(type)
    }
  })

  it('is frozen so the wire contract cannot grow at runtime', () => {
    expect(Object.isFrozen(ANTHROPIC_ERROR_TYPE)).toBe(true)
  })
})
