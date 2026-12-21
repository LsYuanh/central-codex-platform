// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Only exact provider codes are classified. No free text, IDs, headers or
// provider-supplied identifiers are copied into the broker audit.
function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function providerErrorCategory(value: unknown): string {
  const event = record(value);
  const nested = record(record(event?.response)?.error) ?? record(event?.error);
  switch (nested?.code ?? event?.code ?? nested?.type) {
    case 'rate_limit_exceeded':
    case 'rate_limit_error':
    case 'usage_limit_reached': return '_RATE_LIMITED';
    case 'insufficient_quota': return '_QUOTA';
    case 'server_error':
    case 'internal_server_error': return '_SERVER';
    case 'overloaded_error':
    case 'server_overloaded': return '_OVERLOADED';
    case 'context_length_exceeded':
    case 'context_window_exceeded': return '_CONTEXT_LIMIT';
    case 'invalid_request_error': return '_INVALID_REQUEST';
    case 'content_policy_violation':
    case 'content_filter': return '_CONTENT_POLICY';
    default: return '';
  }
}

// Called only on the first *unsent* connection. A reset, response timeout,
// HTTP rejection or an ambiguous aggregate error does not qualify.
export function transientConnectError(error: unknown): boolean {
  const e = record(error);
  if (!e || e.errors !== undefined) return false;
  return e.code === 'EAI_AGAIN' || e.code === 'ECONNREFUSED' ||
    e.code === 'ENETUNREACH' || e.code === 'EHOSTUNREACH' || e.code === 'ETIMEDOUT';
}
