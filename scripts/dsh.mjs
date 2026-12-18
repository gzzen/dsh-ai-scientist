#!/usr/bin/env node
/**
 * Repo-local dsh launcher.
 *
 * - Defaults DSH_HOME to <repo>/.dsh so global ~/.dsh stays untouched.
 * - Loads non-bootstrap variables from <repo>/.env when launched outside the
 *   repo root (while keeping dsh's native inherited > cwd/.env > $DSH_HOME/.env
 *   precedence intact).
 * - Forwards all CLI arguments verbatim to the installed @deepseek-ai/dsh bin.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const require = createRequire(import.meta.url)

const dshPkgPath = require.resolve('@deepseek-ai/dsh/package.json')
const dshPkg = JSON.parse(readFileSync(dshPkgPath, 'utf8'))
const dshBin = resolve(dirname(dshPkgPath), typeof dshPkg.bin === 'string' ? dshPkg.bin : dshPkg.bin.dsh)

const env = { ...process.env }
if (!env.DSH_HOME) {
  env.DSH_HOME = join(REPO_ROOT, '.dsh')
}

// If invoked from another directory, seed non-DSH_* values from repo .env without
// overriding inherited env vars (when cwd === REPO_ROOT, dsh loads .env natively).
const repoEnvPath = join(REPO_ROOT, '.env')
if (resolve(process.cwd()) !== REPO_ROOT && existsSync(repoEnvPath)) {
  const parsed = parseEnv(readFileSync(repoEnvPath, 'utf8'))
  for (const [key, value] of Object.entries(parsed)) {
    if (key.toUpperCase().startsWith('DSH_')) continue
    if (env[key] === undefined) env[key] = value
  }
}

const result = spawnSync(process.execPath, [dshBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
})

if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status ?? 1)
