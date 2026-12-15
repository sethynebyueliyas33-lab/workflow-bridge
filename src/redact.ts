/** 入库前脱敏：疑似密钥字段一律打码，字符串里夹带的密钥形态也打码，防止误投递把凭证落盘进队列或进日志。 */

const SENSITIVE_KEY =
  /(key|token|secret|password|passwd|auth|credential|cookie|session|private|subscription|subscribe)/i;

const STRING_PATTERNS: [RegExp, string][] = [
  // Authorization 头形态
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]"],
  // 常见密钥前缀形态（OpenAI 式 sk-、GitHub token、AWS access key、Slack token）
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted]"],
  [/\bAKIA[A-Z0-9]{16}\b/g, "[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]"],
  // key=value / key: value 形态
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|auth|cookie|session)(\s*[:=]\s*)"?[^\s"',}&]+/gi,
    "$1$2[redacted]",
  ],
  // URL 查询参数形态 ?token=xxx&key=yyy
  [/([?&](?:api[_-]?key|access[_-]?token|token|secret|password|auth|session)=)[^&\s]+/gi, "$1[redacted]"],
];

/** 脱敏自由文本（标题/摘要/错误消息/日志）：只打码明确的密钥形态，普通文本原样保留。 */
export function redactString(text: string): string {
  let out = text;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redact(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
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
