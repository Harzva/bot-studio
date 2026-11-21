'use strict';

const SECRET_PATTERNS = [
  /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+\/-]{20,}=*/g,
  /Basic\s+(?!\[REDACTED\])[A-Za-z0-9+/=]{12,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:ant-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /ya29\.[0-9A-Za-z._-]{20,}/g,
  /hf_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^:\s/@"']{1,64}):(?!\[REDACTED\])([^@\s"']{4,})@/g,
  /(?:["']?api[_-]?key["']?)\s*[:=]\s*(?!\[REDACTED\]|["']\[REDACTED\]["'])(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|[^\s"',;]{8,})/gi,
  /(?:["']?password["']?)\s*[:=]\s*(?!\[REDACTED\]|["']\[REDACTED\]["'])(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|[^\s"',;]{6,})/gi,
  /(?:["']?(?:x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?)\s*[:=]\s*(?!\[REDACTED\]|["']\[REDACTED\]["'])(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|[^\s"',;]{8,})/gi
];

function redactSecrets(value) {
  let text = String(value || '');
  let hits = 0;
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, g1, g2) => {
      if (g1 && g2 && match.includes('://')) {
        hits += 1;
        return `${g1}${g2}:[REDACTED]@`;
      }
      if (/^["']?api[_-]?key["']?\s*[:=]/i.test(match)) {
        if (/fixture-local-key|\[REDACTED\]/i.test(match)) return match;
        hits += 1;
        return '[REDACTED]';
      }
      if (/^["']?password["']?\s*[:=]/i.test(match)) {
        if (/\[REDACTED\]/i.test(match)) return match;
        hits += 1;
        return '[REDACTED]';
      }
      if (/^["']?(?:x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?\s*[:=]/i.test(match)) {
        if (/\[REDACTED\]/i.test(match)) return match;
        hits += 1;
        return '[REDACTED]';
      }
      hits += 1;
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      if (/^Basic\s+/i.test(match)) return 'Basic [REDACTED]';
      return '[REDACTED]';
    });
  }
  return { text, hits };
}

module.exports = { SECRET_PATTERNS, redactSecrets };
