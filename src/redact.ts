/** 入库前脱敏：疑似密钥字段一律打码，字符串里夹带的密钥形态也打码，防止误投递把凭证落盘进队列或进日志。 */

/**
 * 敏感字段判定按词元切分，不做裸子串匹配：旧版 /(key|auth|...)/ 会把
 * author（带 auth）、monkey（带 key）误打码丢数据，却漏掉 mfa_code /
 * csrf / signature / otp / pin 这类真凭证字段。切分后 signing_key、
 * clientSecret、mfa_code 命中，author / monkey / keyboard / status_code
 * 这类无害字段原样保留（code 只在与 mfa/verification/reset 等搭配或
 * 单独成字段时才算凭证，status_code 不是）。
 */
const SENSITIVE_TOKENS = new Set([
  "key", "token", "secret", "password", "passwd", "passcode", "passphrase",
  "pwd", "mnemonic", "auth", "oauth", "authorization", "cookie", "session",
  "credential", "credentials", "private", "subscription", "subscribe",
  "signature", "csrf", "xsrf", "otp", "totp", "pin", "jwt", "bearer",
  "apikey", "privatekey",
]);
const CODE_QUALIFIERS = new Set([
  "mfa", "verification", "reset", "login", "confirm", "auth", "otp", "totp",
]);

function isSensitiveKey(key: string): boolean {
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((t) => SENSITIVE_TOKENS.has(t))) return true;
  // pass 只在作末词元时是凭证（db_pass / user_pass / 裸 pass）；
  // pass_rate / passengers 这类无害字段不打码
  if (tokens[tokens.length - 1] === "pass") return true;
  // seed_phrase / recovery_phrase 是钱包凭证；单独的 seed（随机种子）无害不打码
  if (tokens.includes("phrase") && tokens.some((t) => t === "seed" || t === "recovery")) return true;
  if (tokens.length === 1 && tokens[0] === "code") return true;
  if (tokens.includes("code") && tokens.some((t) => CODE_QUALIFIERS.has(t))) return true;
  // 连写无分隔的 clientsecret / accesstoken / verificationcode 等
  const normalized = key.toLowerCase().replace(/[-_.]/g, "");
  return [
    "token", "secret", "password", "passwd", "apikey", "authorization",
    "cookie", "session", "credential", "signature", "passcode",
    "subscription", "csrf", "xsrf", "verificationcode", "mfacode",
    "passphrase", "seedphrase", "recoveryphrase", "mnemonic",
  ].some((stem) => normalized.includes(stem));
}

const STRING_PATTERNS: [RegExp, string][] = [
  // URL userinfo 密码（scheme://user:pass@host，DSN/嵌套链接夹在自由文本里）：
  // 只打码密码、保留 scheme+user 便于排查；密码可含 @（以 host 前最后一个
  // @ 为界，贪婪匹配），密码字符集排除 /?# 免得吞掉路径里的 @。
  // scheme://host:port/path 无 @ 不受影响。
  [
    /(\b[a-z][a-z0-9+.-]*:\/\/[^\s\/@:]+):[^\s\/?#"'<>]+@(?=[^\s\/?#@]+(?:[\/?#\s"'<>]|$))/gi,
    "$1:[redacted]@",
  ],
  // Authorization 头形态（Bearer / Basic，Basic 只认带数字或 +/= 的 base64，
  // 免得误伤 "Basic understanding" 这类普通文本）
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, "Bearer [redacted]"],
  [/\bBasic\s+(?=[A-Za-z0-9+/=_-]*[0-9+/=])[A-Za-z0-9+/=_-]{8,}/g, "Basic [redacted]"],
  // 常见密钥前缀形态（OpenAI 式 sk-、GitHub token、AWS access key、Slack token）
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[redacted]"],
  [/\bAKIA[A-Z0-9]{16}\b/g, "[redacted]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]"],
  // 下划线/点分隔、通用前缀抓不到的形态：Stripe、Google API key / OAuth、
  // SendGrid、Telegram bot、GitLab、npm、JWT、长 hex
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{8,}\b/g, "[redacted]"],
  [/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[redacted]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[redacted]"],
  [/\bya29\.[A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/g, "[redacted]"],
  [/\bglpat-[A-Za-z0-9_-]{15,}\b/g, "[redacted]"],
  [/\bnpm_[A-Za-z0-9]{20,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "[redacted]"],
  // key=value / key: value 形态（含 URL 查询参数 ?token=xxx&mfa_code=yyy；
  // 键须跟在分隔符后，author=ann / monkey=see 不误伤；键可带至多三段前缀
  // （aws_secret_access_key / gcp_service_account_key / db_password，旧版只认
  // 分隔符后紧跟词干、多段凭证名整串漏过）；裸 code 不进前缀分支，
  // status_code=200 这类无害字段不误伤；分隔符可为百分号编码形态
  // （%3F/%26/%3B/%3D/%3A，双重编码嵌套 URL 里 token%3D... 原样漏过）；值不吃 [redacted]
  // 也不吃 Bearer/Basic 方案词，免得把已打码的 Authorization 头再啃一口；
  // 词干后可带 _id/Id 后缀（aws_access_key_id / api_key_id / accessKeyId
  // 是规范凭证名，旧版词干后紧跟 _id= 对不上 = 整串漏过；token_type 不带
  // id 后缀、无害值保留）；驼峰复合名 authToken / idToken / apiSecret 与
  // hash/value 后缀 passwordHash / tokenValue 同理，旧版词干后紧跟
  // Token/Hash/Value 对不上 = 整串漏过，结构化字段判定认驼峰、自由文本
  // 须与之对齐（token_count / status_code 仍不误伤）
  [
    /((?:^|[\s?&#;,{("'=:/]|%3[fd]|%26|%3b)(?:(?:[A-Za-z0-9]+[_-]){0,3}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|(?:auth|id|bearer|session|csrf|xsrf)[_-]?token|(?:api|app|client)[_-]?secret|(?:private|signing|access|encryption|master|secret)[_-]?key|token|secret|passwd|pass(?:[_-]?(?:word|code|phrase))?|pwd|pin|(?:seed|recovery)[_-]?phrase|mnemonic|auth|oauth|authorization|bearer|jwt|cookie|session(?:[_-]?id)?|credential|signature|csrf(?:[_-]?token)?|xsrf(?:[_-]?token)?|otp(?:[_-]?code)?|totp(?:[_-]?code)?|(?:verification|mfa|reset|login|confirm|auth)[_-]?code|subscri(?:ption|be)|key)(?:[_-]?(?:id|hash|value|val))?|code)["']?\s*(?:[:=]|%3[da])\s*["']?(?!Bearer\s|Basic\s))[^\s"',};&<>\[\]]+/gi,
    "$1[redacted]",
  ],
];

/** 脱敏自由文本（标题/摘要/错误消息/日志）：只打码明确的密钥形态，普通文本原样保留。 */
export function redactString(text: string): string {
  let out = text;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * 递归深度上限：payload/detail 是小结构化数据，32 层绰绰有余。
 * 超限截断成标记而不是爆栈——深嵌套 JSON 或库调用方传入的循环引用
 * 以前会让 redact 抛 RangeError，把一次投递打成 500。
 */
const MAX_DEPTH = 32;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return "[truncated]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // defineProperty 而非 out[k]=：__proto__ 键直接赋值会改掉 out 的原型、
      // 且该键从 JSON 落盘里静默消失；定义成自有数据属性后原样保留、原型不动。
      Object.defineProperty(out, k, {
        value: isSensitiveKey(k) ? "[redacted]" : redactValue(v, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

export function redact(value: unknown): unknown {
  return redactValue(value, 0);
}

export function redactRecord(
  input: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return (redact(input ?? {}) ?? {}) as Record<string, unknown>;
}
