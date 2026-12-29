import * as path from 'node:path';

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.?auth\.json$/i,
  /^auth\.(?:ya?ml|toml)$/i,
  /^\.env(?:\..+)?$/i,
  /^credentials(?:\..+)?\.(?:json|ya?ml|toml)$/i,
  /^secrets(?:\..+)?\.(?:json|ya?ml)$/i,
  /^.+\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|keytab)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa|xmss|ecdsa_sk|ed25519_sk)$/i,
  /^\.(?:npmrc|netrc|pypirc|git-credentials|pgpass|htpasswd)$/i,
];

const PEM_BEGIN_PREFIX = '-----BEGIN ';
const PEM_MARKER_SUFFIX = '-----';
const PEM_MAX_LABEL_LEN = 64;
const PEM_LABEL_REGEX = /^(?:[A-Z0-9 -]+ )?PRIVATE KEY(?: BLOCK)?$/;

const URL_CREDENTIAL_REGEX =
  /([a-z][a-z0-9+.-]*:\/\/[^/\s:@"'`<>]+:)([^/\s@"'`<>]+)(@)/gi;
const AUTH_BEARER_REGEX =
  /\b((?:Proxy-)?Authorization(?:\\*["'])?\s*:\s*\\*["']?)Bearer\s+(?!\[REDACTED:)[^\s"',;\\]+/gi;
const AUTH_BASIC_OR_TOKEN_REGEX =
  /\b((?:Proxy-)?Authorization(?:\\*["'])?\s*:\s*\\*["']?)(Basic|Token)\s+(?!\[REDACTED:)[^\s"',;\\]+/gi;
const AUTH_DIGEST_QUOTED_REGEX =
  /\b((?:Proxy-)?Authorization(?:\\*["'])?\s*:\s*\\*["'])(Digest)\s+(?!\[REDACTED:)(?:\\.|[^\r\n"'])+/gi;
const AUTH_DIGEST_RAW_REGEX =
  /\b((?:Proxy-)?Authorization\s*:\s*)(Digest)\s+(?!\[REDACTED:)[^\r\n]+/gi;
const COOKIE_HEADER_QUOTED_REGEX =
  /(\b(?:Set-Cookie|Cookie)(?:\\*["'])?\s*:\s*\\*["'])(?!\[REDACTED:)(?:\\.|[^\r\n"'])+/gi;
const COOKIE_HEADER_RAW_REGEX =
  /(\b(?:Set-Cookie|Cookie)\s*:\s*)(?!\[REDACTED:)[^\r\n]+/gi;

const ANTHROPIC_KEY_REGEX = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g;
const STRIPE_KEY_REGEX = /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/g;
const OPENAI_KEY_REGEX = /\bsk-(?:proj-|svcacct-|live-)?[A-Za-z0-9_-]{20,}\b/g;
const GITHUB_TOKEN_REGEX =
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_KEY_REGEX = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const GOOGLE_KEY_REGEX = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const SLACK_TOKEN_REGEX = /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g;
const GITLAB_TOKEN_REGEX = /\bglpat-[0-9A-Za-z_-]{20,}\b/g;
const HF_TOKEN_REGEX = /\bhf_[0-9A-Za-z]{20,}\b/g;
const NPM_TOKEN_REGEX = /\bnpm_[0-9A-Za-z]{20,}\b/g;
const SENDGRID_KEY_REGEX = /\bSG\.[0-9A-Za-z_-]{16,}\.[0-9A-Za-z_-]{16,}\b/g;
const BEARER_TOKEN_REGEX = /\bBearer\s+(?!\[REDACTED:)[A-Za-z0-9\-._~+/=]{8,}/gi;
const JWT_REGEX = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const SECRET_KEYWORD_SOURCE =
  '(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|secret(?:[_-]?key)?|private[_-]?key|access[_-]?key|aws_secret_access_key|auth[_-]?header|token|password|passwd)';
const SECRET_KEYWORD_FAST_RE =
  /(?:api[_-]?key|secret|private[_-]?key|access[_-]?key|auth[_-]?header|token|password|passwd)/i;
const AUTHORIZATION_FAST_RE = /authorization/i;
const COOKIE_FAST_RE = /cookie/i;

const TOML_TRIPLE_SECRET_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}\\s*=\\s*)("""|''')(?!\\[REDACTED:)([\\s\\S]*?)\\2`,
  'gi',
);
const TOML_TRIPLE_UNCLOSED_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}\\s*=\\s*)("""|''')(?!\\[REDACTED:)[\\s\\S]*$`,
  'gi',
);
const YAML_BLOCK_SECRET_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}\\s*:\\s*[|>][-+]?[ \\t]*\\r?\\n)([ \\t]+[^\\r\\n]*(?:\\r?\\n[ \\t]+[^\\r\\n]*)*)`,
  'gi',
);
const QUERY_SECRET_REGEX =
  /([?&](?:key|sig|signature|X-Amz-Signature|token|api_key)=)(?!\[REDACTED:)([^&\s"'`<>#]+)/gi;
const GENERIC_SECRET_RAW_QUOTED_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}(?:["'])?\\s*[:=]\\s*)(["'])((?!\\[REDACTED:)(?:\\\\[^\\r\\n]|(?!\\2)[^\\\\\\r\\n]){16,})(\\2)`,
  'gi',
);
const GENERIC_SECRET_ESCAPED_QUOTED_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}(?:\\\\+["'])?\\s*[:=]\\s*)(\\\\+["'])((?!\\[REDACTED:)(?:(?!\\2)[^\\r\\n]){16,})(\\2)`,
  'gi',
);
const GENERIC_SECRET_UNCLOSED_QUOTED_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}(?:\\\\*["'])?\\s*[:=]\\s*)(\\\\*["'])((?!\\[REDACTED:)(?:\\\\[^\\r\\n]|(?!\\2)[^\\\\\\r\\n]){16,})$`,
  'gim',
);
const GENERIC_SECRET_UNQUOTED_REGEX = new RegExp(
  `(\\b${SECRET_KEYWORD_SOURCE}\\s*[:=]\\s*)(?!\\[REDACTED:)(?!\\\\*["'])([^\\s"'&,;]{16,})`,
  'gi',
);

const SIMPLE_REDACTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [ANTHROPIC_KEY_REGEX, '[REDACTED:ANTHROPIC_KEY]'],
  [STRIPE_KEY_REGEX, '[REDACTED:STRIPE_KEY]'],
  [OPENAI_KEY_REGEX, '[REDACTED:OPENAI_KEY]'],
  [GITHUB_TOKEN_REGEX, '[REDACTED:GITHUB_TOKEN]'],
  [AWS_KEY_REGEX, '[REDACTED:AWS_KEY]'],
  [GOOGLE_KEY_REGEX, '[REDACTED:GOOGLE_KEY]'],
  [SLACK_TOKEN_REGEX, '[REDACTED:SLACK_TOKEN]'],
  [GITLAB_TOKEN_REGEX, '[REDACTED:GITLAB_TOKEN]'],
  [HF_TOKEN_REGEX, '[REDACTED:HF_TOKEN]'],
  [NPM_TOKEN_REGEX, '[REDACTED:NPM_TOKEN]'],
  [SENDGRID_KEY_REGEX, '[REDACTED:SENDGRID_KEY]'],
  [BEARER_TOKEN_REGEX, 'Bearer [REDACTED:TOKEN]'],
  [JWT_REGEX, '[REDACTED:JWT]'],
];

/**
 * Single-pass O(n) scanner for closed or unclosed PEM/PGP private key blocks.
 * Immune to catastrophic backtracking on repeated BEGIN markers.
 */
function redactPemBlocks(input: string): { text: string; count: number } {
  let pos = 0;
  let count = 0;
  let out = '';

  while (pos < input.length) {
    const beginIdx = input.indexOf(PEM_BEGIN_PREFIX, pos);
    if (beginIdx === -1) {
      break;
    }

    const labelStart = beginIdx + PEM_BEGIN_PREFIX.length;
    const labelEnd = input.indexOf(PEM_MARKER_SUFFIX, labelStart);
    if (labelEnd === -1 || labelEnd - labelStart > PEM_MAX_LABEL_LEN) {
      out += input.slice(pos, labelStart);
      pos = labelStart;
      continue;
    }

    const label = input.slice(labelStart, labelEnd);
    if (!PEM_LABEL_REGEX.test(label)) {
      const nextPos = labelEnd;
      out += input.slice(pos, nextPos);
      pos = nextPos;
      continue;
    }

    out += input.slice(pos, beginIdx);
    out += '[REDACTED:PEM_KEY]';
    count += 1;

    const endMarker = `-----END ${label}-----`;
    const bodyStart = labelEnd + PEM_MARKER_SUFFIX.length;
    const endIdx = input.indexOf(endMarker, bodyStart);
    if (endIdx === -1) {
      pos = input.length;
      break;
    }

    pos = endIdx + endMarker.length;
  }

  if (count === 0) {
    return { text: input, count: 0 };
  }

  if (pos < input.length) {
    out += input.slice(pos);
  }
  return { text: out, count };
}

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
  const pem = redactPemBlocks(input);
  let text = pem.text;
  let redactedCount = pem.count;

  const hasColon = text.includes(':');
  const hasEquals = text.includes('=');
  const hasColonOrEquals = hasColon || hasEquals;

  if (hasColon && text.includes('://') && text.includes('@')) {
    text = text.replace(
      URL_CREDENTIAL_REGEX,
      (_match, prefix: string, _password: string, at: string) => {
        redactedCount += 1;
        return `${prefix}[REDACTED:URL_PASSWORD]${at}`;
      },
    );
  }

  if (hasColon && AUTHORIZATION_FAST_RE.test(text)) {
    text = text.replace(AUTH_BEARER_REGEX, (_match, prefix: string) => {
      redactedCount += 1;
      return `${prefix}Bearer [REDACTED:TOKEN]`;
    });

    text = text.replace(AUTH_BASIC_OR_TOKEN_REGEX, (_match, prefix: string, scheme: string) => {
      redactedCount += 1;
      return `${prefix}${scheme} [REDACTED:TOKEN]`;
    });

    text = text.replace(AUTH_DIGEST_QUOTED_REGEX, (_match, prefix: string, scheme: string) => {
      redactedCount += 1;
      return `${prefix}${scheme} [REDACTED:TOKEN]`;
    });

    text = text.replace(AUTH_DIGEST_RAW_REGEX, (_match, prefix: string, scheme: string) => {
      redactedCount += 1;
      return `${prefix}${scheme} [REDACTED:TOKEN]`;
    });
  }

  if (hasColon && COOKIE_FAST_RE.test(text)) {
    text = text.replace(COOKIE_HEADER_QUOTED_REGEX, (_match, prefix: string) => {
      redactedCount += 1;
      return `${prefix}[REDACTED:COOKIE]`;
    });
    text = text.replace(COOKIE_HEADER_RAW_REGEX, (_match, prefix: string) => {
      redactedCount += 1;
      return `${prefix}[REDACTED:COOKIE]`;
    });
  }

  for (const [pattern, replacement] of SIMPLE_REDACTION_RULES) {
    text = text.replace(pattern, () => {
      redactedCount += 1;
      return replacement;
    });
  }

  const hasSecretKeyword = hasColonOrEquals && SECRET_KEYWORD_FAST_RE.test(text);

  if (hasSecretKeyword && hasEquals && (text.includes('"""') || text.includes("'''"))) {
    text = text.replace(
      TOML_TRIPLE_SECRET_REGEX,
      (_match, prefix: string, quote: string) => {
        redactedCount += 1;
        return `${prefix}${quote}[REDACTED:SECRET]${quote}`;
      },
    );
    text = text.replace(
      TOML_TRIPLE_UNCLOSED_REGEX,
      (_match, prefix: string, quote: string) => {
        redactedCount += 1;
        return `${prefix}${quote}[REDACTED:SECRET]${quote}`;
      },
    );
  }

  if (
    hasSecretKeyword &&
    hasColon &&
    text.includes('\n') &&
    (text.includes('|') || text.includes('>'))
  ) {
    text = text.replace(YAML_BLOCK_SECRET_REGEX, (_match, prefix: string, body: string) => {
      redactedCount += 1;
      const indentMatch = /^[ \t]*/.exec(body);
      const indent = indentMatch ? indentMatch[0] : '  ';
      return `${prefix}${indent}[REDACTED:SECRET]`;
    });
  }

  if (hasEquals && (text.includes('?') || text.includes('&'))) {
    text = text.replace(QUERY_SECRET_REGEX, (_match, prefix: string) => {
      redactedCount += 1;
      return `${prefix}[REDACTED:SECRET]`;
    });
  }

  if (hasSecretKeyword && (text.includes('"') || text.includes("'"))) {
    text = text.replace(
      GENERIC_SECRET_ESCAPED_QUOTED_REGEX,
      (_match, prefix: string, quote: string, _secret: string, endQuote: string) => {
        redactedCount += 1;
        return `${prefix}${quote}[REDACTED:SECRET]${endQuote}`;
      },
    );
    text = text.replace(
      GENERIC_SECRET_RAW_QUOTED_REGEX,
      (_match, prefix: string, quote: string, _secret: string, endQuote: string) => {
        redactedCount += 1;
        return `${prefix}${quote}[REDACTED:SECRET]${endQuote}`;
      },
    );
    text = text.replace(
      GENERIC_SECRET_UNCLOSED_QUOTED_REGEX,
      (_match, prefix: string, quote: string) => {
        redactedCount += 1;
        return `${prefix}${quote}[REDACTED:SECRET]${quote}`;
      },
    );
  }

  if (hasSecretKeyword) {
    text = text.replace(GENERIC_SECRET_UNQUOTED_REGEX, (_match, prefix: string) => {
      redactedCount += 1;
      return `${prefix}[REDACTED:SECRET]`;
    });
  }

  if (maxExcerptLen <= 0) {
    return { text: '', redactedCount };
  }

  if (text.length > maxExcerptLen) {
    let cut = maxExcerptLen - 1;
    if (cut > 0) {
      const lastCode = text.charCodeAt(cut - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        cut -= 1;
      }
    }
    text = `${text.slice(0, cut)}…`;
  }

  return { text, redactedCount };
}
