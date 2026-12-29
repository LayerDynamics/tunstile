import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const coreDir = path.resolve(desktopDir, '../core');
const stageDir = path.join(desktopDir, 'release/.app-stage');
const stageNodeModules = path.join(stageDir, 'node_modules');

const RENDERER_ONLY_DEPS = new Set(['react', 'react-dom', '@turnstile/core']);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function copyDereferenced(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (sourcePath) => !sourcePath.endsWith('.map'),
  });
}

function resolveDepPackageJson(name, fromPkgJson) {
  const req = createRequire(fromPkgJson);
  try {
    return req.resolve(`${name}/package.json`);
  } catch {
    const entryPath = req.resolve(name);
    let dir = path.dirname(entryPath);
    while (dir !== path.dirname(dir)) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate) && readJson(candidate).name === name) {
        return candidate;
      }
      dir = path.dirname(dir);
    }
    throw new Error(`Could not resolve package.json for dependency "${name}" from ${fromPkgJson}`);
  }
}

function stageRuntimeDeps(roots) {
  const visited = new Map();
  const topLevelVersions = new Map();
  const topLevelDepsField = {};
  const queue = roots.map(({ name, fromPkgJson }) => ({
    name,
    fromPkgJson,
    parentStageDir: stageDir,
    isTopLevel: true,
  }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) {
      continue;
    }

    const depPkgJsonPath = resolveDepPackageJson(item.name, item.fromPkgJson);
    const depPkg = readJson(depPkgJsonPath);
    const depDir = path.dirname(depPkgJsonPath);
    const versionKey = `${item.name}@${depPkg.version}`;

    let targetStageDir;
    const existingTopVersion = topLevelVersions.get(item.name);

    if (existingTopVersion === undefined) {
      targetStageDir = path.join(stageNodeModules, item.name);
      topLevelVersions.set(item.name, depPkg.version);
      topLevelDepsField[item.name] = depPkg.version;
      copyDereferenced(depDir, targetStageDir);
    } else if (existingTopVersion === depPkg.version) {
      // Already hoisted at top level with matching version.
      if (visited.has(versionKey)) {
        continue;
      }
      targetStageDir = path.join(stageNodeModules, item.name);
    } else {
      // Version mismatch: nest inside parent package's node_modules instead of dropping it.
      const nestedNodeModules = path.join(item.parentStageDir, 'node_modules');
      targetStageDir = path.join(nestedNodeModules, item.name);
      if (fs.existsSync(targetStageDir)) {
        continue;
      }
      copyDereferenced(depDir, targetStageDir);
    }

    const nestedKey = `${versionKey}::${targetStageDir}`;
    if (visited.has(nestedKey)) {
      continue;
    }
    visited.set(versionKey, targetStageDir);
    visited.set(nestedKey, targetStageDir);

    const childDeps = Object.keys(depPkg.dependencies ?? {});
    for (const childName of childDeps) {
      queue.push({
        name: childName,
        fromPkgJson: depPkgJsonPath,
        parentStageDir: targetStageDir,
        isTopLevel: false,
      });
    }
  }

  return topLevelDepsField;
}

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageNodeModules, { recursive: true });

const desktopDist = path.join(desktopDir, 'dist');
const requiredDesktopOutputs = [
  'main/index.js',
  'worker/scan-worker.js',
  'preload/index.cjs',
  'renderer/index.html',
];
for (const relOutput of requiredDesktopOutputs) {
  if (!fs.existsSync(path.join(desktopDist, relOutput))) {
    throw new Error(
      `Desktop build output is missing (${relOutput}). Run \`pnpm --filter @turnstile/desktop build\` first.`,
    );
  }
}
copyDereferenced(desktopDist, path.join(stageDir, 'dist'));

const coreDist = path.join(coreDir, 'dist');
if (!fs.existsSync(path.join(coreDist, 'index.js'))) {
  throw new Error('Core build output is missing. Run `pnpm --filter @turnstile/core build` first.');
}
const corePkgPath = path.join(coreDir, 'package.json');
const corePkg = readJson(corePkgPath);
const stageCoreDir = path.join(stageNodeModules, '@turnstile/core');
fs.mkdirSync(stageCoreDir, { recursive: true });
copyDereferenced(coreDist, path.join(stageCoreDir, 'dist'));
fs.writeFileSync(
  path.join(stageCoreDir, 'package.json'),
  `${JSON.stringify(
    {
      name: corePkg.name,
      version: corePkg.version,
      type: corePkg.type,
      main: corePkg.main,
      types: corePkg.types,
      exports: corePkg.exports,
      dependencies: corePkg.dependencies ?? {},
    },
    null,
    2,
  )}\n`,
  'utf8',
);

const desktopPkgPath = path.join(desktopDir, 'package.json');
const desktopPkg = readJson(desktopPkgPath);
const runtimeRootEntries = [
  ...Object.keys(corePkg.dependencies ?? {}).map((name) => ({
    name,
    fromPkgJson: corePkgPath,
  })),
  ...Object.keys(desktopPkg.dependencies ?? {})
    .filter((name) => !RENDERER_ONLY_DEPS.has(name))
    .map((name) => ({
      name,
      fromPkgJson: desktopPkgPath,
    })),
];

const stagedDepsField = {
  [corePkg.name]: corePkg.version,
  ...stageRuntimeDeps(runtimeRootEntries),
};

const stagedPkg = {
  name: desktopPkg.name,
  version: desktopPkg.version,
  private: true,
  type: desktopPkg.type,
  main: desktopPkg.main,
  description: desktopPkg.description,
  dependencies: stagedDepsField,
};
fs.writeFileSync(path.join(stageDir, 'package.json'), `${JSON.stringify(stagedPkg, null, 2)}\n`, 'utf8');

console.log(
  `Staged ${desktopPkg.name}@${desktopPkg.version} with ${Object.keys(stagedDepsField).join(', ')} -> ${stageDir}`,
);
