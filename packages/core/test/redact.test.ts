import { describe, expect, it } from 'vitest';
import { isSensitiveFilename, redactSecrets } from '../src/security/redact.js';

describe('security/redact', () => {
  describe('isSensitiveFilename', () => {
    it.each([
      'auth.json',
      'config/auth.json',
      'CONFIG/AUTH.JSON',
      'sub\\dir\\auth.json',
      '.env',
      '.env.local',
      '.env.production',
      'app/.ENV.test',
      'credentials.json',
      'credentials.prod.json',
      'secrets/CREDENTIALS.STAGING.JSON',
      'server.pem',
      'certs/CA.PEM',
      'private.key',
      'tls/app.KEY',
      'id_rsa',
      '.ssh/id_rsa',
      'id_ed25519',
      'home/.ssh/ID_ED25519',
    ])('returns true for sensitive path %s', (relPath) => {
      expect(isSensitiveFilename(relPath)).toBe(true);
    });

    it.each([
      '',
      'package.json',
      'session.jsonl',
      'my_auth.json',
      'auth.json.bak',
      'not_credentials.json',
      'env.ts',
      '.envrc',
      'id_rsa.pub',
      'id_ed25519.pub',
      'keyboard.ts',
      'pem_notes.txt',
      'README.md',
    ])('returns false for non-sensitive path %s', (relPath) => {
      expect(isSensitiveFilename(relPath)).toBe(false);
    });
  });

  describe('redactSecrets', () => {
    it('returns unchanged text and zero count when no secrets exist', () => {
      const input = 'User ran vitest on packages/core and all 12 tests passed.';
      expect(redactSecrets(input)).toEqual({ text: input, redactedCount: 0 });
    });

    it('redacts PEM private key blocks including multiline content', () => {
      const input = [
        'prefix',
        '-----BEGIN RSA PRIVATE KEY-----',
        'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M',
        '-----END RSA PRIVATE KEY-----',
        'suffix',
      ].join('\n');
      const res = redactSecrets(input);
      expect(res.text).toBe('prefix\n[REDACTED:PEM_KEY]\nsuffix');
      expect(res.redactedCount).toBe(1);
    });

    it('redacts truncated PEM private keys missing an END marker (short and >4 KiB)', () => {
      const shortTruncated = [
        'header',
        '-----BEGIN PRIVATE KEY-----',
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ',
      ].join('\n');
      const shortRes = redactSecrets(shortTruncated);
      expect(shortRes.text).toBe('header\n[REDACTED:PEM_KEY]');
      expect(shortRes.redactedCount).toBe(1);
      expect(shortRes.text).not.toContain('MIIEvQIBADAN');

      const largeBody = 'A'.repeat(5000);
      const largeTruncated = `-----BEGIN EC PRIVATE KEY-----\n${largeBody}`;
      const largeRes = redactSecrets(largeTruncated, 512);
      expect(largeRes.text).toBe('[REDACTED:PEM_KEY]');
      expect(largeRes.redactedCount).toBe(1);
      expect(largeRes.text).not.toContain('AAAA');
    });

    it('redacts Anthropic keys before generic OpenAI sk- keys', () => {
      const antKey = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345';
      const res = redactSecrets(`ANTHROPIC_API_KEY=${antKey}`);
      expect(res.text).toBe('ANTHROPIC_API_KEY=[REDACTED:ANTHROPIC_KEY]');
      expect(res.redactedCount).toBe(1);
    });

    it('redacts OpenAI keys across standard and prefixed formats', () => {
      const keys = [
        'sk-abcdefghijklmnopqrstuvwxyz1234',
        'sk-proj-abcdefghijklmnopqrstuvwxyz1234',
        'sk-svcacct-abcdefghijklmnopqrstuvwxyz1234',
        'sk-live-abcdefghijklmnopqrstuvwxyz1234',
      ];
      const res = redactSecrets(keys.join(' '));
      expect(res.text).toBe(
        '[REDACTED:OPENAI_KEY] [REDACTED:OPENAI_KEY] [REDACTED:OPENAI_KEY] [REDACTED:OPENAI_KEY]',
      );
      expect(res.redactedCount).toBe(4);
    });

    it('redacts GitHub classic and fine-grained PAT tokens', () => {
      const classic = 'ghp_1234567890abcdefghij1234567890';
      const oauth = 'gho_1234567890abcdefghij1234567890';
      const pat = 'github_pat_11ABCDEFG_0123456789abcdefghij';
      const res = redactSecrets(`tokens: ${classic}, ${oauth}, ${pat}`);
      expect(res.text).toBe(
        'tokens: [REDACTED:GITHUB_TOKEN], [REDACTED:GITHUB_TOKEN], [REDACTED:GITHUB_TOKEN]',
      );
      expect(res.redactedCount).toBe(3);
    });

    it('redacts AWS Access Key IDs (AKIA and ASIA)', () => {
      const res = redactSecrets('aws1=AKIAIOSFODNN7EXAMPLE aws2=ASIA1234567890ABCDEF');
      expect(res.text).toBe('aws1=[REDACTED:AWS_KEY] aws2=[REDACTED:AWS_KEY]');
      expect(res.redactedCount).toBe(2);
    });

    it('redacts JSON-quoted and double-escaped JSON secret keys', () => {
      const plainJson = JSON.stringify({
        api_key: 'aBcDeFgHiJkLmNoPqRsTuV12',
        password: 'superSecretPassword12345',
        client_secret: 'clientSecretValue12345678',
        access_token: 'accessTokenValue123456789',
      });
      const res1 = redactSecrets(plainJson, 1024);
      expect(res1.redactedCount).toBe(4);
      expect(res1.text).not.toContain('aBcDeFgHiJkLmNoPqRsTuV12');
      expect(res1.text).not.toContain('superSecretPassword12345');
      expect(res1.text).not.toContain('clientSecretValue12345678');
      expect(res1.text).not.toContain('accessTokenValue123456789');

      const doubleEscaped = JSON.stringify({
        arguments: JSON.stringify({
          api_key: 'escapedApiKeyValue123456',
          password: 'escapedPasswordVal123456',
        }),
      });
      const res2 = redactSecrets(doubleEscaped, 1024);
      expect(res2.redactedCount).toBe(2);
      expect(res2.text).not.toContain('escapedApiKeyValue123456');
      expect(res2.text).not.toContain('escapedPasswordVal123456');
    });

    it('redacts Bearer tokens and standalone JWTs', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
      const res = redactSecrets(`Authorization: bearer abcDEF123456-_~+/== and jwt ${jwt}`);
      expect(res.text).toBe('Authorization: Bearer [REDACTED:TOKEN] and jwt [REDACTED:JWT]');
      expect(res.redactedCount).toBe(2);
    });

    it('redacts generic assignment secrets while preserving delimiters and ignoring short values', () => {
      const input =
        'api_key=super_secret_value_12345 secret: "another_long_secret_value" passwd=\'short\' password=my_long_password_999';
      const res = redactSecrets(input);
      expect(res.text).toBe(
        'api_key=[REDACTED:SECRET] secret: "[REDACTED:SECRET]" passwd=\'short\' password=[REDACTED:SECRET]',
      );
      expect(res.redactedCount).toBe(3);
    });

    it('redacts secrets straddling maxExcerptLen before truncating', () => {
      const prefix = 'log prefix before key: ';
      const secret = 'sk-ant-secret1234567890abcdefghij';
      const input = `${prefix}${secret} trailing text`;
      const maxLen = prefix.length + 10; // cuts directly into the secret
      const res = redactSecrets(input, maxLen);

      expect(res.redactedCount).toBe(1);
      expect(res.text.length).toBeLessThanOrEqual(maxLen);
      expect(res.text.endsWith('…')).toBe(true);
      expect(res.text).not.toContain('sk-ant-');
      expect(res.text).not.toContain('secret1234');
    });

    it('truncates long non-secret text to maxExcerptLen with trailing ellipsis', () => {
      const input = 'x'.repeat(600);
      const res = redactSecrets(input, 512);
      expect(res.redactedCount).toBe(0);
      expect(res.text).toHaveLength(512);
      expect(res.text).toBe(`${'x'.repeat(511)}…`);
    });

    it('does not truncate when text equals maxExcerptLen', () => {
      const input = 'y'.repeat(100);
      const res = redactSecrets(input, 100);
      expect(res.text).toBe(input);
      expect(res.text).toHaveLength(100);
    });
  });
});
