// Filtering applied before anything reaches the journal, an artifact, an export or a GitHub comment:
// credentials, email addresses and test sentinels are replaced by a typed placeholder. The patterns are
// deliberately broad; a false positive only costs a readable word in a trace.

const patterns: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[private-key]'],
  [/\bNEON_SENTINEL_[A-Za-z0-9_]+/g, '[sentinel]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[github-token]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[aws-key]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi, '$1 [credential]'],
  [/\b(password|passwd|secret|token|api[_-]?key|access[_-]?key)(\s*[:=]\s*)["']?[^\s"',;]{4,}/gi, '$1$2[credential]'],
  // `logo@2x.png` is a picture, not an address.
  [/(?<![\w.%+-])[A-Za-z0-9._%+-]+@(?!\dx\.(?:png|jpe?g|webp|avif|gif|svg)\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, '[email]'],
];

export function redact(text: string): string {
  let result = text;
  for (const [pattern, replacement] of patterns) result = result.replace(pattern, replacement);
  return result;
}

/** Redacts every string of a JSON-compatible value, keys included. */
export function redactValue<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactValue(item)])) as T;
  }
  return value;
}

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
