import * as path from 'node:path';

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^auth\.json$/i,
  /^\.env(?:\..+)?$/i,
  /^credentials(?:\..+)?\.json$/i,
  /^.+\.pem$/i,
  /^.+\.key$/i,
  /^id_rsa$/i,
  /^id_ed25519$/i,
];

const PEM_KEY_REGEX =
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g;
const PEM_KEY_UNCLOSED_REGEX = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*$/g;
const ANTHROPIC_KEY_REGEX = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g;
const OPENAI_KEY_REGEX = /\bsk-(?:proj-|svcacct-|live-)?[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_TOKEN_REGEX =
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY_REGEX = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const BEARER_TOKEN_REGEX = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const GENERIC_SECRET_REGEX =
  /((?:api[_-]?key|secret|token|password|passwd)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)([A-Za-z0-9_\-./+]{16,})((?:\\?["'])?)/gi;

const SIMPLE_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [PEM_KEY_REGEX, '[REDACTED:PEM_KEY]'],
  [PEM_KEY_UNCLOSED_REGEX, '[REDACTED:PEM_KEY]'],
  [ANTHROPIC_KEY_REGEX, '[REDACTED:ANTHROPIC_KEY]'],
  [OPENAI_KEY_REGEX, '[REDACTED:OPENAI_KEY]'],
  [GITHUB_TOKEN_REGEX, '[REDACTED:GITHUB_TOKEN]'],
  [AWS_KEY_REGEX, '[REDACTED:AWS_KEY]'],
  [BEARER_TOKEN_REGEX, 'Bearer [REDACTED:TOKEN]'],
  [JWT_REGEX, '[REDACTED:JWT]'],
];

/**
 * Returns true if the relative path's basename matches a known credential or key file pattern.
 */
export function isSensitiveFilename(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const basename = path.posix.basename(normalized);
  if (basename.length === 0) {
    return false;
  }
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(basename));
}

/**
 * Scrubs known secret patterns from text before truncating to maxExcerptLen.
 */
export function redactSecrets(
  input: string,
  maxExcerptLen = 512,
): { text: string; redactedCount: number } {
  let text = input;
  let redactedCount = 0;

  for (const [pattern, replacement] of SIMPLE_REDACTION_RULES) {
    text = text.replace(pattern, () => {
      redactedCount += 1;
      return replacement;
    });
  }

  text = text.replace(
    GENERIC_SECRET_REGEX,
    (_match, prefix: string, _secret: string, suffix: string) => {
      redactedCount += 1;
      return `${prefix}[REDACTED:SECRET]${suffix}`;
    },
  );

  if (maxExcerptLen <= 0) {
    return { text: '', redactedCount };
  }

  if (text.length > maxExcerptLen) {
    text = `${text.slice(0, maxExcerptLen - 1)}…`;
  }

  return { text, redactedCount };
}
