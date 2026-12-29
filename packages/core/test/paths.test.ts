import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getDataDir,
  getDefaultDbPath,
  ensureSecureDataDir,
  enforceSecureFilePermissions,
} from '../src/platform/paths.js';

describe('platform/paths', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('getDataDir', () => {
    it('uses TURNSTILE_DATA_DIR override when non-empty', () => {
      const env = {
        TURNSTILE_DATA_DIR: '/custom/turnstile-data',
        HOME: '/Users/alice',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      };
      expect(getDataDir(env, 'darwin')).toBe('/custom/turnstile-data');
      expect(getDataDir(env, 'linux')).toBe('/custom/turnstile-data');
      expect(getDataDir(env, 'win32')).toBe('/custom/turnstile-data');
    });

    it('ignores empty TURNSTILE_DATA_DIR and resolves per platform', () => {
      const env = {
        TURNSTILE_DATA_DIR: '',
        HOME: '/home/bob',
      };
      expect(getDataDir(env, 'darwin')).toBe('/home/bob/.turnstile');
      expect(getDataDir(env, 'linux')).toBe('/home/bob/.turnstile');
    });

    it('resolves darwin using HOME/.turnstile', () => {
      expect(getDataDir({ HOME: '/Users/dev' }, 'darwin')).toBe('/Users/dev/.turnstile');
    });

    it('resolves linux using HOME/.turnstile', () => {
      expect(getDataDir({ HOME: '/home/dev' }, 'linux')).toBe('/home/dev/.turnstile');
    });

    it('resolves win32 using LOCALAPPDATA\\turnstile', () => {
      expect(
        getDataDir({ LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'win32'),
      ).toBe('C:\\Users\\dev\\AppData\\Local\\turnstile');
    });

    it('falls back to os.homedir() when HOME or LOCALAPPDATA is unset or empty', () => {
      const home = os.homedir();
      expect(getDataDir({}, 'darwin')).toBe(path.posix.join(home, '.turnstile'));
      expect(getDataDir({ HOME: '' }, 'darwin')).toBe(path.posix.join(home, '.turnstile'));
      expect(getDataDir({}, 'linux')).toBe(path.posix.join(home, '.turnstile'));
      expect(getDataDir({ HOME: '' }, 'linux')).toBe(path.posix.join(home, '.turnstile'));
      expect(getDataDir({}, 'win32')).toBe(
        path.win32.join(path.win32.join(home, 'AppData', 'Local'), 'turnstile'),
      );
      expect(getDataDir({ LOCALAPPDATA: '' }, 'win32')).toBe(
        path.win32.join(path.win32.join(home, 'AppData', 'Local'), 'turnstile'),
      );
    });
  });

  describe('getDefaultDbPath', () => {
    it('joins turnstile.db onto getDataDir for posix and win32', () => {
      expect(getDefaultDbPath({ HOME: '/Users/dev' }, 'darwin')).toBe(
        '/Users/dev/.turnstile/turnstile.db',
      );
      expect(getDefaultDbPath({ HOME: '/home/dev' }, 'linux')).toBe(
        '/home/dev/.turnstile/turnstile.db',
      );
      expect(
        getDefaultDbPath({ LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'win32'),
      ).toBe('C:\\Users\\dev\\AppData\\Local\\turnstile\\turnstile.db');
    });

    it('respects TURNSTILE_DATA_DIR override', () => {
      expect(
        getDefaultDbPath({ TURNSTILE_DATA_DIR: '/var/lib/turnstile' }, 'linux'),
      ).toBe('/var/lib/turnstile/turnstile.db');
    });
  });

  describe('ensureSecureDataDir', () => {
    it('creates directory with 0o700 permissions and enforces 0o700 even if preexisting', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-paths-'));
      tempDirs.push(base);

      const targetDir = path.join(base, 'nested', 'data');
      ensureSecureDataDir(targetDir);
      expect(fs.statSync(targetDir).mode & 0o777).toBe(0o700);

      fs.chmodSync(targetDir, 0o755);
      ensureSecureDataDir(targetDir);
      expect(fs.statSync(targetDir).mode & 0o777).toBe(0o700);
    });
  });

  describe('enforceSecureFilePermissions', () => {
    it('sets file permissions to 0o600', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-paths-'));
      tempDirs.push(base);

      const filePath = path.join(base, 'turnstile.db');
      fs.writeFileSync(filePath, '', { mode: 0o644 });
      fs.chmodSync(filePath, 0o644);

      enforceSecureFilePermissions(filePath);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    });
  });
});
