import * as crypto from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdapterRegistry,
  CodexAdapter,
  GenericAdapter,
  type AdapterFileInput,
} from '../src/index.js';
import type { ExtractedFileBundle } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = path.resolve(__dirname, '../../../fixtures/codex-sample');

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'turnstile-adapters-'));
  tempDirs.push(dir);
  return dir;
}

function sha256Prefix(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 16);
}

async function makeFileInput(
  rootDir: string,
  relPath: string,
  fileId: number,
  providerId = 'codex',
): Promise<AdapterFileInput> {
  const absPath = path.join(rootDir, relPath);
  const st = await fsp.stat(absPath);
  return {
    fileId,
    rootId: 1,
    providerId,
    absPath,
    relPath,
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

async function collectBundles(
  gen: AsyncGenerator<ExtractedFileBundle>,
): Promise<ExtractedFileBundle[]> {
  const bundles: ExtractedFileBundle[] = [];
  for await (const b of gen) {
    bundles.push(b);
  }
  return bundles;
}

function mergeBundles(bundles: ExtractedFileBundle[]): ExtractedFileBundle {
  return {
    workspaces: bundles.flatMap((b) => b.workspaces),
    sessions: bundles.flatMap((b) => b.sessions),
    events: bundles.flatMap((b) => b.events),
    toolCalls: bundles.flatMap((b) => b.toolCalls),
    artifacts: bundles.flatMap((b) => b.artifacts),
    usage: bundles.flatMap((b) => b.usage),
    fileExcerpt: bundles.find((b) => b.fileExcerpt !== undefined)?.fileExcerpt,
    warnings: bundles.flatMap((b) => b.warnings ?? []),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('AdapterRegistry', () => {
  it('registers adapters, detects codex fixture, and falls back to generic', async () => {
    const registry = new AdapterRegistry();
    const codex = new CodexAdapter();
    registry.register(codex);

    expect(registry.list()).toHaveLength(1);
    expect(registry.getById('codex')).toBe(codex);
    expect(registry.getById('generic')).toBe(registry.getFallback());
    expect(registry.getById('missing')).toBeUndefined();

    const detected = await registry.detectProvider(FIXTURE_ROOT);
    expect(detected.id).toBe('codex');

    const emptyDir = await makeTempDir();
    const fallback = await registry.detectProvider(emptyDir);
    expect(fallback.id).toBe('generic');
  });
});

describe('GenericAdapter', () => {
  const adapter = new GenericAdapter();

  it('classifies common file categories accurately', () => {
    expect(adapter.id).toBe('generic');
    expect(adapter.schemaVersion).toBe('1.0.0');
    expect(adapter.classify('logs/app.txt')).toBe('logs');
    expect(adapter.classify('debug.log')).toBe('logs');
    expect(adapter.classify('sessions/s1.json')).toBe('sessions');
    expect(adapter.classify('run.jsonl')).toBe('sessions');
    expect(adapter.classify('trace.ndjson')).toBe('sessions');
    expect(adapter.classify('settings.toml')).toBe('config');
    expect(adapter.classify('config.json')).toBe('config');
    expect(adapter.classify('auth.json')).toBe('config');
    expect(adapter.classify('workspaces/proj/info')).toBe('workspaces');
    expect(adapter.classify('skills/demo/SKILL.md')).toBe('artifacts');
    expect(adapter.classify('notes.pdf')).toBe('artifacts');
    expect(adapter.classify('unknown.bin')).toBe('other');
  });

  it('yields unlinked ArtifactRecord for artifact files without reading body', async () => {
    const file = await makeFileInput(FIXTURE_ROOT, 'skills/demo/SKILL.md', 42, 'generic');
    // Point absPath at a nonexistent file so any open/read throws ENOENT
    const unopenedFile: AdapterFileInput = {
      ...file,
      absPath: path.join(FIXTURE_ROOT, 'does-not-exist-SKILL.md'),
    };

    const merged = mergeBundles(await collectBundles(adapter.parse(unopenedFile)));
    expect(merged.artifacts).toEqual([
      {
        fileId: 42,
        sessionId: null,
        linkConfidence: 'unlinked',
        artifactType: 'md',
        size: file.size,
      },
    ]);
  });

  it('yields nothing for non-artifact fallback files and never reads body', async () => {
    const file = await makeFileInput(FIXTURE_ROOT, 'unknown.bin', 99, 'generic');
    const unopenedFile: AdapterFileInput = {
      ...file,
      absPath: path.join(FIXTURE_ROOT, 'does-not-exist.bin'),
    };
    const bundles = await collectBundles(adapter.parse(unopenedFile));
    expect(bundles).toEqual([]);
  });
});

describe('CodexAdapter', () => {
  const adapter = new CodexAdapter();

  it('detects by basename .codex or signature files', async () => {
    const dotCodex = path.join(await makeTempDir(), '.codex');
    await fsp.mkdir(dotCodex);
    expect(await adapter.detect(dotCodex)).toBe(true);

    const bySessions = await makeTempDir();
    await fsp.mkdir(path.join(bySessions, 'sessions'));
    expect(await adapter.detect(bySessions)).toBe(true);

    const plain = await makeTempDir();
    await fsp.writeFile(path.join(plain, 'notes.txt'), 'hello');
    expect(await adapter.detect(plain)).toBe(false);
  });

  it('classifies and gates all 8 fixture files (7/8 = 87.5% coverage)', () => {
    const expectations: Array<[string, string, boolean]> = [
      ['config.toml', 'config', true],
      ['auth.json', 'config', true],
      ['history.jsonl', 'sessions', true],
      ['sessions/2026/12/28/rollout-2026-12-28T10-00-00-sess1.jsonl', 'sessions', true],
      ['sessions/2026/12/28/rollout-2026-12-28T11-00-00-sess2.jsonl', 'sessions', true],
      ['log/codex.log', 'logs', true],
      ['skills/demo/SKILL.md', 'artifacts', true],
      ['unknown.bin', 'other', false],
    ];

    let parsedCount = 0;
    for (const [relPath, category, canParse] of expectations) {
      expect(adapter.classify(relPath), relPath).toBe(category);
      expect(adapter.canParse(relPath), relPath).toBe(canParse);
      if (canParse) parsedCount += 1;
    }
    expect(parsedCount).toBe(7);
    expect(expectations).toHaveLength(8);
  });

  it('redacts config.toml secret using bounded stream', async () => {
    const file = await makeFileInput(FIXTURE_ROOT, 'config.toml', 1);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.fileExcerpt).toContain('model = "gpt-5.4"');
    expect(merged.fileExcerpt).toContain('[REDACTED:OPENAI_KEY]');
    expect(merged.fileExcerpt).not.toContain('sk-proj-1234567890abcdefghijklmnop');
  });

  it('NEVER opens or reads auth.json and returns redacted marker', async () => {
    const file = await makeFileInput(FIXTURE_ROOT, 'auth.json', 2);
    const unopenedAuth: AdapterFileInput = {
      ...file,
      absPath: path.join(FIXTURE_ROOT, 'does-not-exist-auth.json'),
    };

    const merged = mergeBundles(await collectBundles(adapter.parse(unopenedAuth)));
    expect(merged.fileExcerpt).toBe('[REDACTED:AUTH_FILE]');
  });

  it('NEVER opens or reads other sensitive JSON filenames', async () => {
    const dir = await makeTempDir();
    const credPath = path.join(dir, 'credentials.prod.json');
    await fsp.writeFile(credPath, '{"secret":"SUPERSECRETVALUE1234567890"}');

    const file = await makeFileInput(dir, 'credentials.prod.json', 3);
    const unopenedCred: AdapterFileInput = {
      ...file,
      absPath: path.join(dir, 'does-not-exist-credentials.prod.json'),
    };

    const merged = mergeBundles(await collectBundles(adapter.parse(unopenedCred)));
    expect(merged.fileExcerpt).toBe('[REDACTED:SENSITIVE_FILE]');
  });

  it('extracts and redacts history.jsonl prompt_history events', async () => {
    const file = await makeFileInput(FIXTURE_ROOT, 'history.jsonl', 4);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.events).toHaveLength(2);
    expect(merged.events[0]?.type).toBe('prompt_history');
    expect(merged.events[0]?.sessionId).toBe('sess1');
    expect(merged.events[1]?.type).toBe('prompt_history');
    expect(merged.events[1]?.sessionId).toBe('sess2');
    expect(merged.events[1]?.payloadExcerpt).toContain('[REDACTED:OPENAI_KEY]');
    expect(merged.events[1]?.payloadExcerpt).not.toContain('sk-proj-999988887777666655554444');
  });

  it('extracts golden rollout sess1 (completed, 120s, 2 tool calls, gpt-5.4 cost)', async () => {
    const rel = 'sessions/2026/12/28/rollout-2026-12-28T10-00-00-sess1.jsonl';
    const file = await makeFileInput(FIXTURE_ROOT, rel, 5);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.workspaces).toEqual([
      {
        id: sha256Prefix('codex:/repos/alpha'),
        path: '/repos/alpha',
        providerId: 'codex',
      },
    ]);

    expect(merged.sessions).toHaveLength(1);
    expect(merged.sessions[0]).toMatchObject({
      id: 'sess1',
      fileId: 5,
      rootId: 1,
      providerId: 'codex',
      workspaceId: sha256Prefix('codex:/repos/alpha'),
      durationMs: 120000,
      outcome: 'completed',
      model: 'gpt-5.4',
      cliVersion: '0.1.0',
      originator: 'codex_cli_rs',
    });

    expect(merged.toolCalls).toHaveLength(2);
    expect(merged.toolCalls[0]).toMatchObject({
      eventId: null,
      sessionId: 'sess1',
      callId: 'call-1',
      toolName: 'shell',
      durationMs: 1200,
      exitStatus: 0,
      isError: false,
      isRetry: false,
    });
    expect(merged.toolCalls[1]).toMatchObject({
      eventId: null,
      sessionId: 'sess1',
      callId: 'call-2',
      toolName: 'apply_patch',
      durationMs: 300,
      exitStatus: 0,
      isError: false,
      isRetry: false,
    });

    expect(merged.usage).toHaveLength(1);
    expect(merged.usage[0]).toMatchObject({
      fileId: 5,
      sessionId: 'sess1',
      model: 'gpt-5.4',
      tokensIn: 10000,
      tokensCachedIn: 2000,
      tokensOut: 500,
      tokensReasoning: 0,
      costIsEstimated: true,
    });
    // (8000 * 2.50 + 2000 * 0.25 + 500 * 15.00) / 1_000_000 = 0.028
    expect(merged.usage[0]?.costUsd).toBeCloseTo(0.028, 8);
  });

  it('extracts golden rollout sess2 (failed, 60s, retry detection, gpt-5.4 cost)', async () => {
    const rel = 'sessions/2026/12/28/rollout-2026-12-28T11-00-00-sess2.jsonl';
    const file = await makeFileInput(FIXTURE_ROOT, rel, 6);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.workspaces).toEqual([
      {
        id: sha256Prefix('codex:/repos/beta'),
        path: '/repos/beta',
        providerId: 'codex',
      },
    ]);

    expect(merged.sessions).toHaveLength(1);
    expect(merged.sessions[0]).toMatchObject({
      id: 'sess2',
      workspaceId: sha256Prefix('codex:/repos/beta'),
      durationMs: 60000,
      outcome: 'failed',
      model: 'gpt-5.4',
    });

    expect(merged.toolCalls).toHaveLength(2);
    expect(merged.toolCalls[0]).toMatchObject({
      toolName: 'shell',
      durationMs: 500,
      exitStatus: 1,
      isError: true,
      isRetry: false,
    });
    expect(merged.toolCalls[1]).toMatchObject({
      toolName: 'shell',
      durationMs: 400,
      exitStatus: 1,
      isError: true,
      isRetry: true,
    });

    expect(merged.usage).toHaveLength(1);
    // (4000 * 2.50 + 0 * 0.25 + 200 * 15.00) / 1_000_000 = 0.013
    expect(merged.usage[0]?.costUsd).toBeCloseTo(0.013, 8);
  });

  it('handles log excerpt, skill artifact, unknown model pricing, and outcome state machine', async () => {
    const logFile = await makeFileInput(FIXTURE_ROOT, 'log/codex.log', 7);
    const logMerged = mergeBundles(await collectBundles(adapter.parse(logFile)));
    expect(logMerged.fileExcerpt).toContain('starting session sess1');

    const skillFile = await makeFileInput(FIXTURE_ROOT, 'skills/demo/SKILL.md', 8);
    const skillMerged = mergeBundles(await collectBundles(adapter.parse(skillFile)));
    expect(skillMerged.artifacts).toEqual([
      {
        fileId: 8,
        sessionId: null,
        linkConfidence: 'unlinked',
        artifactType: 'md',
        size: skillFile.size,
      },
    ]);

    const dir = await makeTempDir();
    // Abandoned rollout with unmatched tool call & unknown model
    const abandonedRel = 'sessions/2026/12/28/rollout-2026-12-28T12-00-00-abn1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions/2026/12/28'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, abandonedRel),
      [
        '{"timestamp":"2026-12-28T12:00:00.000Z","type":"session_meta","payload":{"cwd":"/repos/gamma","model":"mystery-model-x"}}',
        '{"timestamp":"2026-12-28T12:00:05.000Z","type":"response_item","payload":{"type":"function_call","call_id":"dangling","name":"shell"}}',
        '{"timestamp":"2026-12-28T12:00:06.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":100,"output_tokens":50,"reasoning_output_tokens":10}}}}',
      ].join('\n') + '\n',
    );
    const abnFile = await makeFileInput(dir, abandonedRel, 9);
    const abnMerged = mergeBundles(await collectBundles(adapter.parse(abnFile)));
    expect(abnMerged.sessions[0]?.id).toBe('abn1');
    expect(abnMerged.sessions[0]?.outcome).toBe('abandoned');
    expect(abnMerged.usage[0]?.costUsd).toBeNull();
    expect(abnMerged.usage[0]?.tokensReasoning).toBe(10);

    // Metadata-only rollout -> unknown
    const emptyRel = 'sessions/2026/12/28/rollout-2026-12-28T13-00-00-meta1.jsonl';
    await fsp.writeFile(
      path.join(dir, emptyRel),
      '{"timestamp":"2026-12-28T13:00:00.000Z","type":"session_meta","payload":{"id":"meta1","cwd":"/repos/gamma"}}\n',
    );
    const metaFile = await makeFileInput(dir, emptyRel, 10);
    const metaMerged = mergeBundles(await collectBundles(adapter.parse(metaFile)));
    expect(metaMerged.sessions[0]?.outcome).toBe('unknown');

    // Assistant message with zero pending calls -> completed
    const okRel = 'sessions/2026/12/28/rollout-2026-12-28T14-00-00-ok1.jsonl';
    await fsp.writeFile(
      path.join(dir, okRel),
      [
        '{"timestamp":"2026-12-28T14:00:00.000Z","type":"session_meta","payload":{"id":"ok1","cwd":"/repos/gamma"}}',
        '{"timestamp":"2026-12-28T14:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":"hi"}}',
        '{"timestamp":"2026-12-28T14:00:02.000Z","type":"event_msg","payload":{"type":"error","message":"transient"}}',
        '{"timestamp":"2026-12-28T14:00:03.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":"recovered!"}}',
      ].join('\n') + '\n',
    );
    const okFile = await makeFileInput(dir, okRel, 11);
    const okMerged = mergeBundles(await collectBundles(adapter.parse(okFile)));
    expect(okMerged.sessions[0]?.outcome).toBe('completed');
  });

  it('batches rollout yields every 500 events plus final flush', async () => {
    const dir = await makeTempDir();
    const rel = 'sessions/2026/12/28/rollout-2026-12-28T15-00-00-batch1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions/2026/12/28'), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 1050; i += 1) {
      lines.push(
        JSON.stringify({
          timestamp: new Date(Date.parse('2026-12-28T15:00:00.000Z') + i * 1000).toISOString(),
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: `msg ${i}` },
        }),
      );
    }
    await fsp.writeFile(path.join(dir, rel), lines.join('\n') + '\n');
    const file = await makeFileInput(dir, rel, 12);
    const bundles = await collectBundles(adapter.parse(file));

    expect(bundles).toHaveLength(3);
    expect(bundles[0]?.events).toHaveLength(500);
    expect(bundles[0]?.sessions).toHaveLength(0);
    expect(bundles[1]?.events).toHaveLength(500);
    expect(bundles[1]?.sessions).toHaveLength(0);
    expect(bundles[2]?.events).toHaveLength(50);
    expect(bundles[2]?.sessions).toHaveLength(1);
  });

  it('marks multi-turn rollout abandoned when Turn 1 completes but Turn 2 leaves an unmatched tool call', async () => {
    const dir = await makeTempDir();
    const rel = 'sessions/2026/12/28/rollout-2026-12-28T16-00-00-multi1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions/2026/12/28'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, rel),
      [
        '{"timestamp":"2026-12-28T16:00:00.000Z","type":"session_meta","payload":{"id":"multi1","cwd":"/repos/gamma"}}',
        '{"timestamp":"2026-12-28T16:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":"turn 1"}}',
        '{"timestamp":"2026-12-28T16:00:02.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":"turn 1 done"}}',
        '{"timestamp":"2026-12-28T16:00:03.000Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"turn 1 done"}}',
        '{"timestamp":"2026-12-28T16:00:10.000Z","type":"response_item","payload":{"type":"message","role":"user","content":"turn 2"}}',
        '{"timestamp":"2026-12-28T16:00:11.000Z","type":"response_item","payload":{"type":"function_call","call_id":"dangling-2","name":"shell"}}',
      ].join('\n') + '\n',
    );
    const file = await makeFileInput(dir, rel, 13);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.sessions[0]?.outcome).toBe('abandoned');
    expect(merged.toolCalls).toHaveLength(1);
    expect(merged.toolCalls[0]?.callId).toBe('dangling-2');
    expect(merged.toolCalls[0]?.endedAt).toBeNull();
  });

  it('locks sessionId when a late session_meta arrives after earlier records', async () => {
    const dir = await makeTempDir();
    const rel = 'sessions/2026/12/28/rollout-2026-12-28T17-00-00-locked1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions/2026/12/28'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, rel),
      [
        '{"timestamp":"2026-12-28T17:00:00.000Z","type":"response_item","payload":{"type":"message","role":"user","content":"early message"}}',
        '{"timestamp":"2026-12-28T17:00:01.000Z","type":"session_meta","payload":{"id":"late-different-id","cwd":"/repos/gamma"}}',
        '{"timestamp":"2026-12-28T17:00:02.000Z","type":"response_item","payload":{"type":"function_call","call_id":"c1","name":"shell"}}',
        '{"timestamp":"2026-12-28T17:00:03.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"Exit code: 0"}}',
        '{"timestamp":"2026-12-28T17:00:04.000Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":100,"cached_input_tokens":0,"output_tokens":10,"reasoning_output_tokens":0}}}}',
        '{"timestamp":"2026-12-28T17:00:05.000Z","type":"event_msg","payload":{"type":"task_complete"}}',
      ].join('\n') + '\n',
    );
    const file = await makeFileInput(dir, rel, 14);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.sessions[0]?.id).toBe('locked1');
    expect(merged.events.every((e) => e.sessionId === 'locked1')).toBe(true);
    expect(merged.toolCalls.every((t) => t.sessionId === 'locked1')).toBe(true);
    expect(merged.usage.every((u) => u.sessionId === 'locked1')).toBe(true);
    expect(merged.warnings?.some((w) => w.includes('late-different-id'))).toBe(true);
  });

  it('caps warnings on malformed-only rollout and history files to bound memory', async () => {
    const dir = await makeTempDir();
    const badLines = Array.from({ length: 250 }, (_, i) => `{malformed line ${i}`).join('\n') + '\n';

    const rolloutRel = 'sessions/2026/12/28/rollout-2026-12-28T18-00-00-bad1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions/2026/12/28'), { recursive: true });
    await fsp.writeFile(path.join(dir, rolloutRel), badLines);
    const rolloutFile = await makeFileInput(dir, rolloutRel, 15);
    const rolloutMerged = mergeBundles(await collectBundles(adapter.parse(rolloutFile)));

    expect(rolloutMerged.events).toHaveLength(0);
    expect(rolloutMerged.sessions[0]?.outcome).toBe('unknown');
    expect(rolloutMerged.warnings).toHaveLength(101);
    expect(rolloutMerged.warnings?.[100]).toContain('suppressed');

    const historyRel = 'history.jsonl';
    await fsp.writeFile(path.join(dir, historyRel), badLines);
    const historyFile = await makeFileInput(dir, historyRel, 16);
    const historyMerged = mergeBundles(await collectBundles(adapter.parse(historyFile)));

    expect(historyMerged.events).toHaveLength(0);
    expect(historyMerged.warnings).toHaveLength(101);
    expect(historyMerged.warnings?.[100]).toContain('suppressed');
  });

  it('guards against out-of-range numeric timestamps and redacts secrets in warnings', async () => {
    const dir = await makeTempDir();
    const adapter = new CodexAdapter();
    const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz999999';
    const rel = 'sessions/rollout-2026-12-28T00-00-00-safe-sess.jsonl';
    const lines = [
      JSON.stringify({
        timestamp: 1e20,
        type: 'session_meta',
        payload: { id: 'safe-sess', cwd: '/repo/a' },
      }),
      JSON.stringify({
        timestamp: 1735344000,
        type: 'session_meta',
        payload: { id: secret, cwd: '/repo/a' },
      }),
    ].join('\n');

    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });
    await fsp.writeFile(path.join(dir, rel), `${lines}\n`);
    const file = await makeFileInput(dir, rel, 17);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.sessions).toHaveLength(1);
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings?.[0]).toContain('[REDACTED:OPENAI_KEY]');
    expect(merged.warnings?.[0]).not.toContain(secret);
  });

  it('rejects registering reserved generic id and isolates throwing detect()', async () => {
    const registry = new AdapterRegistry();
    expect(() =>
      registry.register({
        id: 'generic',
        name: 'Shadow',
        folderSignature: '',
        schemaVersion: '9.9.9',
        detect: async () => true,
        classify: () => 'other',
        canParse: () => false,
        async *parse() {},
      }),
    ).toThrow(/generic/);

    registry.register({
      id: 'boom',
      name: 'Boom',
      folderSignature: '',
      schemaVersion: '1.0.0',
      detect: async () => {
        throw new Error('detect boom');
      },
      classify: () => 'other',
      canParse: () => false,
      async *parse() {},
    });
    registry.register(new CodexAdapter());

    const detected = await registry.detectProvider(FIXTURE_ROOT);
    expect(detected.id).toBe('codex');
  });

  it('tightens detect(), routes nested auth.json & nested package.json, and classifies dotfiles', async () => {
    const generic = new GenericAdapter();
    expect(generic.classify('.env')).toBe('config');
    expect(generic.classify('credentials.json')).toBe('config');

    const nonCodex = await makeTempDir();
    await fsp.writeFile(path.join(nonCodex, 'config.toml'), '[app]\nname = "demo"\n');
    expect(await adapter.detect(nonCodex)).toBe(false);

    const codexConfig = await makeTempDir();
    await fsp.writeFile(path.join(codexConfig, 'config.toml'), 'approval_policy = "on-request"\n');
    expect(await adapter.detect(codexConfig)).toBe(true);

    expect(adapter.canParse('workspaces/proj/package.json')).toBe(false);
    expect(adapter.canParse('sub/auth.json')).toBe(true);
    const dir = await makeTempDir();
    await fsp.mkdir(path.join(dir, 'sub'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'sub/auth.json'), '{"token":"NEVERREAD"}');
    const authFile = await makeFileInput(dir, 'sub/auth.json', 20);
    const mergedAuth = mergeBundles(
      await collectBundles(
        adapter.parse({ ...authFile, absPath: path.join(dir, 'nonexistent-auth.json') }),
      ),
    );
    expect(mergedAuth.fileExcerpt).toBe('[REDACTED:AUTH_FILE]');
  });

  it('redacts secrets straddling the 4 KiB excerpt read boundary and trims partial tail at truncation', async () => {
    const dir = await makeTempDir();
    const secret = 'sk-proj-1234567890abcdefghijklmnop';
    const padding = 'a'.repeat(4080) + ' ';
    const trailing = ' ' + 'b'.repeat(600);
    await fsp.writeFile(path.join(dir, 'codex.log'), padding + secret + trailing, 'utf8');

    const file = await makeFileInput(dir, 'codex.log', 21);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));
    expect(merged.fileExcerpt).not.toContain('sk-proj-');

    // Secret starting right near byte 4096+256 cut off mid-token must be trimmed at whitespace.
    const partialSecret = 'sk-proj-999988887777666655554444';
    const tailStraddle = 'x'.repeat(4340) + ' ' + partialSecret + ' trailing';
    await fsp.writeFile(path.join(dir, 'boundary.log'), tailStraddle, 'utf8');
    const file2 = await makeFileInput(dir, 'boundary.log', 22);
    const merged2 = mergeBundles(await collectBundles(adapter.parse(file2)));
    expect(merged2.fileExcerpt).not.toContain('sk-proj-');
  });

  it('handles mixed/duplicate token_count, clamped cached pricing, and model suffix matching', async () => {
    const dir = await makeTempDir();
    const rel = 'sessions/rollout-2026-12-28T09-00-00-tok1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, rel),
      [
        JSON.stringify({
          timestamp: '2026-12-28T09:00:00.000Z',
          type: 'session_meta',
          payload: { id: 'tok1', cwd: 'C:\\', model: 'gpt-4o-2024-11-20' },
        }),
        JSON.stringify({
          timestamp: '2026-12-28T09:00:01.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 100, reasoning_output_tokens: 0 },
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 100, reasoning_output_tokens: 0 },
            },
          },
        }),
        // Duplicate status update with identical total -> skipped
        JSON.stringify({
          timestamp: '2026-12-28T09:00:02.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 100, reasoning_output_tokens: 0 },
              total_token_usage: { input_tokens: 1000, cached_input_tokens: 2000, output_tokens: 100, reasoning_output_tokens: 0 },
            },
          },
        }),
        // last_token_usage only -> added to running total (total=1500)
        JSON.stringify({
          timestamp: '2026-12-28T09:00:03.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 },
            },
          },
        }),
        // Both present with total=1800 -> delta=300 (not 999!)
        JSON.stringify({
          timestamp: '2026-12-28T09:00:04.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              last_token_usage: { input_tokens: 999, cached_input_tokens: 0, output_tokens: 99, reasoning_output_tokens: 0 },
              total_token_usage: { input_tokens: 1800, cached_input_tokens: 2000, output_tokens: 180, reasoning_output_tokens: 0 },
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const file = await makeFileInput(dir, rel, 23);
    const merged = mergeBundles(await collectBundles(adapter.parse(file)));

    expect(merged.workspaces[0]?.path).toBe('C:/');
    expect(merged.usage).toHaveLength(3);
    expect(merged.usage[0]?.tokensIn).toBe(1000);
    // cached clamped to tokensIn=1000: (0 * 2.5 + 1000 * 1.25 + 100 * 10) / 1e6 = 0.00225
    expect(merged.usage[0]?.costUsd).toBeCloseTo(0.00225, 8);
    expect(merged.usage[1]?.tokensIn).toBe(500);
    expect(merged.usage[2]?.tokensIn).toBe(300);

    // o3-mini must remain distinct from o3 (unknown pricing -> null)
    const o3Rel = 'sessions/rollout-2026-12-28T09-10-00-o3mini.jsonl';
    await fsp.writeFile(
      path.join(dir, o3Rel),
      [
        JSON.stringify({ timestamp: '2026-12-28T09:10:00.000Z', type: 'session_meta', payload: { id: 'o3mini', model: 'o3-mini' } }),
        JSON.stringify({ timestamp: '2026-12-28T09:10:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 } } } }),
      ].join('\n') + '\n',
    );
    const o3Merged = mergeBundles(await collectBundles(adapter.parse(await makeFileInput(dir, o3Rel, 24))));
    expect(o3Merged.usage[0]?.costUsd).toBeNull();
  });

  it('parses metadata.exit_code, anchors EXIT_CODE_RE, respects explicit exit_code 0, and rejects bad timestamps', async () => {
    const dir = await makeTempDir();
    const rel = 'sessions/rollout-2026-12-28T09-20-00-exit1.jsonl';
    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, rel),
      [
        JSON.stringify({ timestamp: '2026-02-31', type: 'session_meta', payload: { id: 'exit1' } }),
        JSON.stringify({ timestamp: '1', type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell' } }),
        JSON.stringify({ timestamp: 1, type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', exit_code: 0, output: 'Error: harmless log line' } }),
        JSON.stringify({ timestamp: 1e15, type: 'response_item', payload: { type: 'function_call', call_id: 'c2', name: 'shell' } }),
        JSON.stringify({ timestamp: '2026-12-28T09:20:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: JSON.stringify({ metadata: { exit_code: 2 }, output: 'boom' }) } }),
        JSON.stringify({ timestamp: '2026-12-28T09:20:06.000Z', type: 'response_item', payload: { type: 'function_call', call_id: 'c3', name: 'shell' } }),
        JSON.stringify({ timestamp: '2026-12-28T09:20:07.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c3', output: 'stdout mentions Exit code: 99 in middle' } }),
      ].join('\n') + '\n',
    );
    const merged = mergeBundles(await collectBundles(adapter.parse(await makeFileInput(dir, rel, 25))));
    expect(merged.toolCalls[0]).toMatchObject({ callId: 'c1', exitStatus: 0, isError: false, startedAt: null, endedAt: null });
    expect(merged.toolCalls[1]).toMatchObject({ callId: 'c2', exitStatus: 2, isError: true, startedAt: null });
    expect(merged.toolCalls[2]).toMatchObject({ callId: 'c3', exitStatus: 0, isError: false, isRetry: true });
  });

  it('handles turn_aborted as abandoned, resets assistant state, skips 0-byte rollouts, and sets rawSessionId on history', async () => {
    const dir = await makeTempDir();
    await fsp.mkdir(path.join(dir, 'sessions'), { recursive: true });

    // 0-byte rollout yields nothing
    const emptyRel = 'sessions/rollout-2026-12-28T09-30-00-empty.jsonl';
    await fsp.writeFile(path.join(dir, emptyRel), '');
    expect(await collectBundles(adapter.parse(await makeFileInput(dir, emptyRel, 26)))).toEqual([]);

    // turn_aborted after assistant message -> abandoned (not completed, not failed)
    const abortedRel = 'sessions/rollout-2026-12-28T09-31-00-abrt.jsonl';
    await fsp.writeFile(
      path.join(dir, abortedRel),
      [
        JSON.stringify({ timestamp: '2026-12-28T09:31:00.000Z', type: 'session_meta', payload: { id: 'abrt' } }),
        JSON.stringify({ timestamp: '2026-12-28T09:31:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: 'working' } }),
        JSON.stringify({ timestamp: '2026-12-28T09:31:02.000Z', type: 'event_msg', payload: { type: 'turn_aborted', message: 'cancelled' } }),
      ].join('\n') + '\n',
    );
    const abortedMerged = mergeBundles(await collectBundles(adapter.parse(await makeFileInput(dir, abortedRel, 27))));
    expect(abortedMerged.sessions[0]?.outcome).toBe('abandoned');

    // history.jsonl sets rawSessionId alongside sessionId
    const histFile = await makeFileInput(FIXTURE_ROOT, 'history.jsonl', 28);
    const histMerged = mergeBundles(await collectBundles(adapter.parse(histFile)));
    expect(histMerged.events[0]?.sessionId).toBe('sess1');
    expect(histMerged.events[0]?.rawSessionId).toBe('sess1');
  });
});
