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
      'id_ecdsa',
      'id_dsa',
      'id_xmss',
      'id_ecdsa_sk',
      'id_ed25519_sk',
      'cert.p12',
      'cert.pfx',
      'trust.jks',
      'app.keystore',
      'key.ppk',
      'vault.kdbx',
      'krb5.keytab',
      '.npmrc',
      '.netrc',
      '.pypirc',
      '.git-credentials',
      '.pgpass',
      '.htpasswd',
      'credentials.yml',
      'credentials.yaml',
      'credentials.toml',
      'secrets.json',
      'secrets.yml',
      'secrets.yaml',
      'auth.toml',
      'auth.yaml',
      'auth.yml',
      '.auth.json',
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

    it('redacts PEM/PGP blocks linearly without ReDoS on repeated BEGIN markers', () => {
      const pgp = [
        '-----BEGIN PGP PRIVATE KEY BLOCK-----',
        'lQOYBF1234567890',
        '-----END PGP PRIVATE KEY BLOCK-----',
        'after',
      ].join('\n');
      const pgpRes = redactSecrets(pgp);
      expect(pgpRes.text).toBe('[REDACTED:PEM_KEY]\nafter');
      expect(pgpRes.redactedCount).toBe(1);

      const pathological = '-----BEGIN PRIVATE KEY-----'.repeat(100_000);
      const start = performance.now();
      const res = redactSecrets(pathological);
      const elapsedMs = performance.now() - start;
      expect(res.text).toBe('[REDACTED:PEM_KEY]');
      expect(res.redactedCount).toBe(1);
      expect(elapsedMs).toBeLessThan(50);
    });

    it('redacts URL credentials, Basic/Digest/Token auth headers, and Cookie headers', () => {
      const urlRes = redactSecrets('connect postgres://alice:s3cr3t%21@db.internal:5432/app');
      expect(urlRes.text).toBe(
        'connect postgres://alice:[REDACTED:URL_PASSWORD]@db.internal:5432/app',
      );
      expect(urlRes.redactedCount).toBe(1);

      const basicRes = redactSecrets('Authorization: Basic dXNlcjpwYXNz');
      expect(basicRes.text).toBe('Authorization: Basic [REDACTED:TOKEN]');
      expect(basicRes.redactedCount).toBe(1);

      const proxyRes = redactSecrets('Proxy-Authorization: Token abc123def456');
      expect(proxyRes.text).toBe('Proxy-Authorization: Token [REDACTED:TOKEN]');
      expect(proxyRes.redactedCount).toBe(1);

      const digestRes = redactSecrets('Authorization: Digest username="Mufasa", response="6629fae"');
      expect(digestRes.text).toBe('Authorization: Digest [REDACTED:TOKEN]');
      expect(digestRes.redactedCount).toBe(1);

      const cookieRes = redactSecrets('Cookie: session=abc123; csrf=xyz\nSet-Cookie: sid=999; HttpOnly');
      expect(cookieRes.text).toBe('Cookie: [REDACTED:COOKIE]\nSet-Cookie: [REDACTED:COOKIE]');
      expect(cookieRes.redactedCount).toBe(2);
    });

    it('does not corrupt normal English prose containing "bearer"', () => {
      const prose = 'The bearer is a valid holder of the certificate.';
      expect(redactSecrets(prose)).toEqual({ text: prose, redactedCount: 0 });
    });

    it('redacts Google, Stripe, Slack, GitLab, HuggingFace, npm, and SendGrid keys', () => {
      const google = `AIza${'A'.repeat(35)}`;
      const stripe = `sk_live_${'a1'.repeat(12)}`;
      const slack = 'xoxb-1234567890-abcdef';
      const gitlab = `glpat-${'b2'.repeat(10)}`;
      const hf = `hf_${'c3'.repeat(12)}`;
      const npm = `npm_${'d4'.repeat(12)}`;
      const sendgrid = `SG.${'e'.repeat(16)}.${'f'.repeat(16)}`;
      const input = [google, stripe, slack, gitlab, hf, npm, sendgrid].join(' ');
      const res = redactSecrets(input, 1024);
      expect(res.text).toBe(
        '[REDACTED:GOOGLE_KEY] [REDACTED:STRIPE_KEY] [REDACTED:SLACK_TOKEN] [REDACTED:GITLAB_TOKEN] [REDACTED:HF_TOKEN] [REDACTED:NPM_TOKEN] [REDACTED:SENDGRID_KEY]',
      );
      expect(res.redactedCount).toBe(7);
    });

    it('redacts expanded secret keywords, query params, triple-escaped JSON, special chars, TOML, and YAML', () => {
      const queryRes = redactSecrets(
        'https://example.com/file?sig=abcdef12345&X-Amz-Signature=deadbeef&page=2',
      );
      expect(queryRes.text).toBe(
        'https://example.com/file?sig=[REDACTED:SECRET]&X-Amz-Signature=[REDACTED:SECRET]&page=2',
      );
      expect(queryRes.redactedCount).toBe(2);

      const tripleEscaped = '\\\\\\"api_key\\\\\\":\\\\\\"superSecretVal!@#$=+=\\\\\\"';
      const tripleRes = redactSecrets(tripleEscaped, 1024);
      expect(tripleRes.redactedCount).toBe(1);
      expect(tripleRes.text).not.toContain('superSecretVal');

      const specialUnquoted = 'api_key=abc123def456!@#$~:%==';
      const specialRes = redactSecrets(specialUnquoted);
      expect(specialRes.text).toBe('api_key=[REDACTED:SECRET]');
      expect(specialRes.redactedCount).toBe(1);

      const toml = 'api_key = """\nmultiline-toml-secret-value\n"""';
      const tomlRes = redactSecrets(toml);
      expect(tomlRes.text).toBe('api_key = """[REDACTED:SECRET]"""');
      expect(tomlRes.redactedCount).toBe(1);

      const yaml = 'password: |-\n  line1-secret-value\n  line2-secret-value\nother: ok';
      const yamlRes = redactSecrets(yaml);
      expect(yamlRes.text).toBe('password: |-\n  [REDACTED:SECRET]\nother: ok');
      expect(yamlRes.redactedCount).toBe(1);

      const nonSecretJson = '{"max_tokens": 128}';
      expect(redactSecrets(nonSecretJson)).toEqual({ text: nonSecretJson, redactedCount: 0 });
    });

    it('does not split a UTF-16 surrogate pair when truncating', () => {
      const emoji = '😀'; // 2 UTF-16 code units
      const input = `ab${emoji}cd`; // length 6: a(0) b(1) hi(2) lo(3) c(4) d(5)
      const res = redactSecrets(input, 4); // cut = 3 -> lastCode is hi(2) -> step back to 2
      expect(res.text).toBe('ab…');
      const lastBeforeEllipsis = res.text.charCodeAt(res.text.length - 2);
      expect(lastBeforeEllipsis >= 0xd800 && lastBeforeEllipsis <= 0xdbff).toBe(false);
    });

    it('does not truncate when text equals maxExcerptLen', () => {
      const input = 'y'.repeat(100);
      const res = redactSecrets(input, 100);
      expect(res.text).toBe(input);
      expect(res.text).toHaveLength(100);
    });

    it('redacts unclosed triple-quoted TOML and unclosed quoted secret assignments', () => {
      const tomlUnclosed = `api_key = """${'s'.repeat(200)}`;
      const tomlRes = redactSecrets(tomlUnclosed, 512);
      expect(tomlRes.text).toBe('api_key = """[REDACTED:SECRET]"""');
      expect(tomlRes.redactedCount).toBe(1);

      const jsonUnclosed = `{"password": "${'p'.repeat(200)}`;
      const jsonRes = redactSecrets(jsonUnclosed, 512);
      expect(jsonRes.text).toBe('{"password": "[REDACTED:SECRET]"');
      expect(jsonRes.redactedCount).toBe(1);

      // Already-redacted triple-quoted TOML must not re-increment redactedCount
      const alreadyRedacted = 'api_key = """[REDACTED:SECRET]"""';
      expect(redactSecrets(alreadyRedacted)).toEqual({ text: alreadyRedacted, redactedCount: 0 });
    });

    it('redacts JSON quoted secrets containing escaped quotes', () => {
      const input = '{"password": "abc\\"defghijklmnopqrstuv"}';
      const res = redactSecrets(input);
      expect(res.text).toBe('{"password": "[REDACTED:SECRET]"}');
      expect(res.redactedCount).toBe(1);
    });

    it('redacts full Cookie headers even when values contain quotes', () => {
      const raw = 'Cookie: prefs="a"; session=secret123';
      const res = redactSecrets(raw);
      expect(res.text).toBe('Cookie: [REDACTED:COOKIE]');
      expect(res.redactedCount).toBe(1);

      const quoted = '{"Cookie": "prefs=\\"a\\"; session=secret123"}';
      const quotedRes = redactSecrets(quoted);
      expect(quotedRes.text).toBe('{"Cookie": "[REDACTED:COOKIE]"}');
      expect(quotedRes.redactedCount).toBe(1);
    });

    it('catches a real PEM header sharing dashes with an immediately preceding fake marker', () => {
      const input =
        '-----BEGIN FOO-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
      const res = redactSecrets(input);
      expect(res.text).toBe('-----BEGIN FOO[REDACTED:PEM_KEY]');
      expect(res.redactedCount).toBe(1);
    });

    it('redacts case-insensitive standalone bearer tokens', () => {
      const res = redactSecrets('bearer AbCdEfGh12345678');
      expect(res.text).toBe('Bearer [REDACTED:TOKEN]');
      expect(res.redactedCount).toBe(1);
    });
  });
});
