/**
 * Switches @physarum/react's dependency on @physarum/core between local file: (dev)
 * and semver (npm publish tarball).
 * Usage: node scripts/react-package-deps.mjs <publish|dev>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const reactPkgPath = path.join(repoRoot, 'packages/react/package.json');
const corePkgPath = path.join(repoRoot, 'package.json');

const mode = process.argv[2];
const reactPkg = JSON.parse(fs.readFileSync(reactPkgPath, 'utf8'));
const corePkg = JSON.parse(fs.readFileSync(corePkgPath, 'utf8'));

if (mode === 'publish') {
  reactPkg.dependencies['@physarum/core'] = `^${corePkg.version}`;
} else if (mode === 'dev') {
  reactPkg.dependencies['@physarum/core'] = 'file:../..';
} else {
  console.error('Usage: node scripts/react-package-deps.mjs <publish|dev>');
  process.exit(1);
}

fs.writeFileSync(reactPkgPath, JSON.stringify(reactPkg, null, 2) + '\n');
