/**
 * @xmcl/unzip@2.2.0 was published with main pointing at ./index.ts (workspace
 * source) instead of publishConfig.main ./dist/index.js, and dependencies still
 * say workspace:^*. Dist is present in the tarball; rewrite the package root so
 * Node/TypeScript can load it. Safe no-op for other versions.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const pkgPath = path.join(process.cwd(), 'node_modules', '@xmcl', 'unzip', 'package.json');
if (!existsSync(pkgPath)) process.exit(0);

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
if (pkg.name !== '@xmcl/unzip') process.exit(0);

let changed = false;
if (pkg.main !== './dist/index.js' && existsSync(path.join(path.dirname(pkgPath), 'dist', 'index.js'))) {
  pkg.main = './dist/index.js';
  pkg.module = './dist/index.mjs';
  pkg.types = './dist/index.d.ts';
  changed = true;
}
if (pkg.dependencies?.['@xmcl/yauzl']?.startsWith?.('workspace:')) {
  pkg.dependencies['@xmcl/yauzl'] = '^2.10.0';
  changed = true;
}
if (changed) {
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log('fixed @xmcl/unzip package metadata for Node resolution');
}
