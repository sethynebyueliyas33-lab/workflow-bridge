/** 入库前脱敏：payload/detail/meta 里疑似密钥字段一律打码，防止误投递把凭证落盘进队列。 */

const SENSITIVE_KEY =
  /(key|token|secret|password|passwd|auth|credential|cookie|session|private|subscription|subscribe)/i;

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

export function redactRecord(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return (redact(input ?? {}) ?? {}) as Record<string, unknown>;
}
