import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const PROJECT_DIR = join(dirname(fileURLToPath(import.meta.url)))

// The default approval criteria live in docs/approval-criteria.md and are the
// single source of truth: the bundle inlines the document at build time, and a
// missing or empty document fails the build instead of shipping a stale
// hard-coded copy.
const criteriaPath = join(PROJECT_DIR, 'docs', 'approval-criteria.md')
const approvalCriteria = readFileSync(criteriaPath, 'utf8')
if (approvalCriteria.trim().length === 0) {
  throw new Error(`[tsdown] ${criteriaPath} is empty; the default approval criteria must not be blank`)
}

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib-server',
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  dts: false,
  clean: false,
  define: {
    __APPROVAL_CRITERIA__: JSON.stringify(approvalCriteria),
  },
  // Bundle every @deepseek-ai/* package. The artifact must be self-contained:
  // a plugin installed under a profile has no node_modules resolving the host's
  // packages, so any runtime import of one makes the plugin fail to load.
  deps: {
    alwaysBundle: [/^@deepseek-ai\//, /^cosmokit$/, /^cordis$/, /^schemastery$/],
  },
  external: [],
})
