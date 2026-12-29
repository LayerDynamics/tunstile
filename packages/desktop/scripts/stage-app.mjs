import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, '..');
const coreDir = path.resolve(desktopDir, '../core');
const stageDir = path.join(desktopDir, 'release/.app-stage');
const stageNodeModules = path.join(stageDir, 'node_modules');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function copyDereferenced(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true, dereference: true });
}

function collectRuntimeDeps(rootPkgJsonPath, initialDeps) {
  const visited = new Map();
  const queue = initialDeps.map((name) => ({ name, fromPkgJson: rootPkgJsonPath }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || visited.has(item.name)) {
      continue;
    }

    const req = createRequire(item.fromPkgJson);
    let depPkgJsonPath;
    try {
      depPkgJsonPath = req.resolve(`${item.name}/package.json`);
    } catch {
      const entryPath = req.resolve(item.name);
      let dir = path.dirname(entryPath);
      while (dir !== path.dirname(dir)) {
        const candidate = path.join(dir, 'package.json');
        if (fs.existsSync(candidate) && readJson(candidate).name === item.name) {
          depPkgJsonPath = candidate;
          break;
        }
        dir = path.dirname(dir);
      }
      if (!depPkgJsonPath) {
        throw new Error(`Could not resolve package.json for dependency "${item.name}" from ${item.fromPkgJson}`);
      }
    }

    const depPkg = readJson(depPkgJsonPath);
    const depDir = path.dirname(depPkgJsonPath);
    visited.set(item.name, { name: item.name, version: depPkg.version, dir: depDir });

    const childDeps = Object.keys(depPkg.dependencies ?? {});
    for (const childName of childDeps) {
      if (!visited.has(childName)) {
        queue.push({ name: childName, fromPkgJson: depPkgJsonPath });
      }
    }
  }

  return visited;
}

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageNodeModules, { recursive: true });

const desktopDist = path.join(desktopDir, 'dist');
if (!fs.existsSync(path.join(desktopDist, 'main/index.js'))) {
  throw new Error('Desktop build output is missing. Run `pnpm --filter @turnstile/desktop build` first.');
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

const runtimeDeps = collectRuntimeDeps(corePkgPath, Object.keys(corePkg.dependencies ?? {}));
const stagedDepsField = {
  [corePkg.name]: corePkg.version,
};
for (const dep of runtimeDeps.values()) {
  copyDereferenced(dep.dir, path.join(stageNodeModules, dep.name));
  stagedDepsField[dep.name] = dep.version;
}

const desktopPkg = readJson(path.join(desktopDir, 'package.json'));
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
