import { describe, expect, it, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  walkRoot,
  hashFileStream,
  discoverAgentRoots,
  normalizeRootPath,
  openRegularFileReadStream,
  type WalkEntry,
} from '../src/scanner/walker.js';

function restorePermissionsRecursive(targetPath: string): void {
  if (!fs.existsSync(targetPath)) {
    return;
  }
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    return;
  }
  if (stat.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      restorePermissionsRecursive(path.join(targetPath, entry));
    }
  } else {
    fs.chmodSync(targetPath, 0o644);
  }
}

describe('scanner/walker', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'turnstile-walker-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      restorePermissionsRecursive(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('walkRoot', () => {
    it('walks nested files and produces POSIX relPath with accurate size and mtimeMs', async () => {
      const root = makeTempDir();
      fs.mkdirSync(path.join(root, 'sessions', '2025', '01'), { recursive: true });
      const topFile = path.join(root, 'config.toml');
      const nestedFile = path.join(root, 'sessions', '2025', '01', 'rollout.jsonl');
      fs.writeFileSync(topFile, 'model = "o3"\n');
      fs.writeFileSync(nestedFile, '{"type":"session_meta"}\n');

      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(root)) {
        entries.push(entry);
      }

      const byRel = new Map(entries.map((e) => [e.relPath, e]));
      expect(entries).toHaveLength(2);

      const topEntry = byRel.get('config.toml');
      expect(topEntry).toBeDefined();
      expect(topEntry?.absPath).toBe(topFile);
      expect(topEntry?.size).toBe(Buffer.byteLength('model = "o3"\n'));
      expect(topEntry?.mtimeMs).toBeGreaterThan(0);
      expect(topEntry?.error).toBeUndefined();

      const nestedEntry = byRel.get('sessions/2025/01/rollout.jsonl');
      expect(nestedEntry).toBeDefined();
      expect(nestedEntry?.absPath).toBe(nestedFile);
      expect(nestedEntry?.relPath).not.toContain('\\');
      expect(nestedEntry?.size).toBe(Buffer.byteLength('{"type":"session_meta"}\n'));
      expect(nestedEntry?.error).toBeUndefined();
    });

    it('prevents infinite loops on symlink cycles', async () => {
      const root = makeTempDir();
      const sub = path.join(root, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(root, 'root.txt'), 'hello');
      fs.writeFileSync(path.join(sub, 'sub.txt'), 'world');
      // Symlink cycle back to root and back to sub
      fs.symlinkSync(root, path.join(sub, 'loop-to-root'), 'dir');
      fs.symlinkSync(sub, path.join(sub, 'loop-to-self'), 'dir');
      // Direct symlink-to-symlink cycle (ELOOP)
      fs.symlinkSync(path.join(sub, 'link-b'), path.join(sub, 'link-a'));
      fs.symlinkSync(path.join(sub, 'link-a'), path.join(sub, 'link-b'));

      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(root)) {
        entries.push(entry);
      }

      const okRelPaths = entries.filter((e) => !e.error).map((e) => e.relPath).sort();
      expect(okRelPaths).toEqual(['root.txt', 'sub/sub.txt']);
      const eloopEntries = entries.filter((e) => e.error);
      expect(eloopEntries).toHaveLength(2);
      expect(eloopEntries[0]?.error).toMatch(/ELOOP/);
    });

    it('isolates broken symlinks and unreadable directories without aborting', async () => {
      const root = makeTempDir();
      const okDir = path.join(root, 'ok');
      const blockedDir = path.join(root, 'blocked');
      const noExecDir = path.join(root, 'noexec');
      fs.mkdirSync(okDir);
      fs.mkdirSync(blockedDir);
      fs.mkdirSync(noExecDir);

      fs.writeFileSync(path.join(okDir, 'good.txt'), 'ok');
      fs.writeFileSync(path.join(blockedDir, 'secret.txt'), 'hidden');
      fs.writeFileSync(path.join(noExecDir, 'child.txt'), 'cant-stat');
      fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(root, 'broken-link'));

      fs.chmodSync(blockedDir, 0o000);
      fs.chmodSync(noExecDir, 0o444);

      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(root)) {
        entries.push(entry);
      }

      const good = entries.find((e) => e.relPath === 'ok/good.txt');
      expect(good).toBeDefined();
      expect(good?.error).toBeUndefined();
      expect(good?.size).toBe(2);

      const broken = entries.find((e) => e.relPath === 'broken-link');
      expect(broken).toBeDefined();
      expect(broken?.error).toMatch(/ENOENT/);
      expect(broken?.size).toBe(0);
      expect(broken?.mtimeMs).toBe(0);

      // Running as non-root: blockedDir triggers EACCES on opendir, noExecDir triggers EACCES on lstat
      if (process.getuid && process.getuid() !== 0) {
        const blocked = entries.find((e) => e.relPath === 'blocked');
        expect(blocked).toBeDefined();
        expect(blocked?.error).toMatch(/EACCES|EPERM/);
        expect(blocked?.size).toBe(0);

        const noExecChild = entries.find((e) => e.relPath === 'noexec/child.txt');
        expect(noExecChild).toBeDefined();
        expect(noExecChild?.error).toMatch(/EACCES|EPERM/);
      }
    });

    it('isolates ENOENT when rootPath does not exist', async () => {
      const missing = path.join(os.tmpdir(), `turnstile-missing-${Date.now()}-${Math.random()}`);
      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(missing)) {
        entries.push(entry);
      }
      expect(entries).toHaveLength(1);
      expect(entries[0]?.error).toMatch(/ENOENT/);
      expect(entries[0]?.size).toBe(0);
    });

    it('respects AbortSignal when aborted before or during walk', async () => {
      const root = makeTempDir();
      for (let i = 0; i < 10; i++) {
        fs.writeFileSync(path.join(root, `file-${i}.txt`), `data-${i}`);
      }

      const preAborted = new AbortController();
      preAborted.abort();
      await expect(async () => {
        for await (const _entry of walkRoot(root, { signal: preAborted.signal })) {
          // should abort before yielding
        }
      }).rejects.toThrow();

      const midController = new AbortController();
      let count = 0;
      await expect(async () => {
        for await (const _entry of walkRoot(root, { signal: midController.signal })) {
          count += 1;
          if (count === 2) {
            midController.abort();
          }
        }
      }).rejects.toThrow();
      expect(count).toBe(2);
    });

    it('operates strictly read-only on 0o555 directories (FR-2)', async () => {
      const root = makeTempDir();
      const sub = path.join(root, 'nested');
      fs.mkdirSync(sub);
      const fileA = path.join(root, 'a.log');
      const fileB = path.join(sub, 'b.jsonl');
      fs.writeFileSync(fileA, 'alpha');
      fs.writeFileSync(fileB, 'beta');

      const beforeMtimeA = fs.statSync(fileA).mtimeMs;
      const beforeMtimeB = fs.statSync(fileB).mtimeMs;

      fs.chmodSync(fileA, 0o444);
      fs.chmodSync(fileB, 0o444);
      fs.chmodSync(sub, 0o555);
      fs.chmodSync(root, 0o555);

      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(root)) {
        entries.push(entry);
      }

      expect(entries.filter((e) => !e.error)).toHaveLength(2);
      for (const entry of entries) {
        const digest = await hashFileStream(entry.absPath);
        expect(digest).toHaveLength(64);
      }

      expect(fs.statSync(fileA).mtimeMs).toBe(beforeMtimeA);
      expect(fs.statSync(fileB).mtimeMs).toBe(beforeMtimeB);
      expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha');
      expect(fs.readFileSync(fileB, 'utf8')).toBe('beta');
    });
  });

  describe('hashFileStream', () => {
    it('matches crypto.createHash sha256 on multi-chunk files', async () => {
      const root = makeTempDir();
      const filePath = path.join(root, 'multi-chunk.bin');
      const payload = crypto.randomBytes(200_000); // > 3x default 64 KiB chunk
      fs.writeFileSync(filePath, payload);

      const expected = crypto.createHash('sha256').update(payload).digest('hex');
      const actualDefault = await hashFileStream(filePath);
      const actualSmallChunk = await hashFileStream(filePath, 1024);

      expect(actualDefault).toBe(expected);
      expect(actualSmallChunk).toBe(expected);
    });

    it('hashes empty files accurately', async () => {
      const root = makeTempDir();
      const emptyFile = path.join(root, 'empty.txt');
      fs.writeFileSync(emptyFile, '');

      const expected = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
      expect(await hashFileStream(emptyFile)).toBe(expected);
    });

    it('rejects on unreadable (0o000) or missing files', async () => {
      const root = makeTempDir();
      const unreadable = path.join(root, 'unreadable.txt');
      fs.writeFileSync(unreadable, 'secret');
      fs.chmodSync(unreadable, 0o000);

      if (process.getuid && process.getuid() !== 0) {
        await expect(hashFileStream(unreadable)).rejects.toThrow(/EACCES/);
      }
      await expect(hashFileStream(path.join(root, 'missing.txt'))).rejects.toThrow(/ENOENT/);
    });
  });

  describe('discoverAgentRoots', () => {
    it('finds nested .codex roots while skipping ignored dirs and not recursing into matched roots', async () => {
      const parent = makeTempDir();
      const realParent = fs.realpathSync(parent);

      const rootCodex = path.join(parent, '.codex');
      const projCodex = path.join(parent, 'workspace', 'proj-a', '.codex');
      const nestedInsideCodex = path.join(projCodex, 'cache', '.codex');
      const nodeModulesCodex = path.join(parent, 'workspace', 'node_modules', 'pkg', '.codex');
      const gitCodex = path.join(parent, 'workspace', '.git', '.codex');
      const distCodex = path.join(parent, 'workspace', 'dist', '.codex');
      const fileNamedCodex = path.join(parent, 'workspace', 'proj-b', '.codex');

      fs.mkdirSync(rootCodex, { recursive: true });
      fs.mkdirSync(nestedInsideCodex, { recursive: true });
      fs.mkdirSync(nodeModulesCodex, { recursive: true });
      fs.mkdirSync(gitCodex, { recursive: true });
      fs.mkdirSync(distCodex, { recursive: true });
      fs.mkdirSync(path.dirname(fileNamedCodex), { recursive: true });
      fs.writeFileSync(fileNamedCodex, 'not a dir');

      const found = await discoverAgentRoots(parent);
      expect(found).toEqual([
        path.join(realParent, '.codex'),
        path.join(realParent, 'workspace', 'proj-a', '.codex'),
      ]);
    });

    it('respects maxDepth, custom folderNames, and deduplicates symlinked roots', async () => {
      const parent = makeTempDir();
      const realParent = fs.realpathSync(parent);

      const depth2 = path.join(parent, 'a', '.codex'); // parent(0) -> a(1) -> .codex(2)
      const depth3 = path.join(parent, 'a', 'b', '.codex'); // depth 3
      const claudeDir = path.join(parent, 'c', '.claude');

      fs.mkdirSync(depth2, { recursive: true });
      fs.mkdirSync(depth3, { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.mkdirSync(path.join(parent, 'alias'), { recursive: true });
      fs.symlinkSync(depth2, path.join(parent, 'alias', '.codex'), 'dir');

      const shallow = await discoverAgentRoots(parent, { maxDepth: 2 });
      expect(shallow).toEqual([path.join(realParent, 'a', '.codex')]);

      const custom = await discoverAgentRoots(parent, {
        folderNames: ['.codex', '.claude'],
        maxDepth: 5,
      });
      expect(custom).toEqual(
        [
          path.join(realParent, 'a', '.codex'),
          path.join(realParent, 'a', 'b', '.codex'),
          path.join(realParent, 'c', '.claude'),
        ].sort(),
      );
    });

    it('isolates unreadable directories without aborting discovery', async () => {
      const parent = makeTempDir();
      const realParent = fs.realpathSync(parent);
      const okCodex = path.join(parent, 'ok', '.codex');
      const blocked = path.join(parent, 'blocked');
      fs.mkdirSync(okCodex, { recursive: true });
      fs.mkdirSync(blocked, { recursive: true });
      fs.chmodSync(blocked, 0o000);

      const found = await discoverAgentRoots(parent);
      expect(found).toEqual([path.join(realParent, 'ok', '.codex')]);
    });

    it('respects AbortSignal during discovery', async () => {
      const parent = makeTempDir();
      fs.mkdirSync(path.join(parent, 'a', '.codex'), { recursive: true });
      const controller = new AbortController();
      controller.abort();
      await expect(discoverAgentRoots(parent, { signal: controller.signal })).rejects.toThrow();
    });
  });

  describe('Wave 2 hardening', () => {
    it('skips symlinks escaping rootPath silently', async () => {
      const root = makeTempDir('turnstile-root-');
      const outside = makeTempDir('turnstile-outside-');
      fs.writeFileSync(path.join(root, 'inside.txt'), 'ok');
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape-file.txt'));
      fs.symlinkSync(outside, path.join(root, 'escape-dir'), 'dir');

      const entries: WalkEntry[] = [];
      for await (const entry of walkRoot(root)) {
        entries.push(entry);
      }
      expect(entries).toHaveLength(1);
      expect(entries[0]?.relPath).toBe('inside.txt');
    });

    it('rejects FIFO non-blockingly in openRegularFileReadStream and hashFileStream', async () => {
      if (process.platform === 'win32') {
        return;
      }
      const dir = makeTempDir();
      const fifoPath = path.join(dir, 'test.fifo');
      execFileSync('mkfifo', [fifoPath]);

      await expect(openRegularFileReadStream(fifoPath)).rejects.toThrow(/Not a regular file/);
      await expect(hashFileStream(fifoPath)).rejects.toThrow(/Not a regular file/);
    });

    it('aborts hashFileStream cleanly via AbortSignal', async () => {
      const dir = makeTempDir();
      const filePath = path.join(dir, 'big.bin');
      fs.writeFileSync(filePath, crypto.randomBytes(128_000));
      const controller = new AbortController();
      controller.abort();
      await expect(hashFileStream(filePath, 1024, { signal: controller.signal })).rejects.toThrow();
    });

    it('normalizeRootPath resolves missing children under symlinked ancestors', () => {
      const dir = makeTempDir();
      const realDir = fs.realpathSync(dir);
      const missingChild = path.join(dir, 'deleted-dir', 'gone.jsonl');
      expect(normalizeRootPath(missingChild)).toBe(path.join(realDir, 'deleted-dir', 'gone.jsonl'));
    });
  });
});
