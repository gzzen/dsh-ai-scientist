#!/usr/bin/env node
/**
 * Initialize/sync repo-local dsh profiles under ./.dsh/profiles/.
 *
 * Keeps the user's global ~/.dsh completely untouched while linking local
 * workspace bundles directly into each profile's node_modules so `dsh` resolves
 * them deterministically without publishing to npm.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const DSH_HOME = resolve(process.env.DSH_HOME || join(REPO_ROOT, '.dsh'))
const PROFILES_DIR = join(DSH_HOME, 'profiles')

const CORDIS_YML = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

const DEFAULT_PATCH_YML = `# Local patch overrides for this profile (applied after all bundles).
[]
`

const PNPM_WORKSPACE_YML = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

function ensureSymlink(target, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true })
  try {
    const stat = lstatSync(linkPath)
    if (stat.isSymbolicLink() && readlinkSync(linkPath) === target) return
    rmSync(linkPath, { recursive: true, force: true })
  } catch {
    // linkPath does not exist yet
  }
  symlinkSync(target, linkPath, 'dir')
}

function setupProfile({ name, bundles, localLinks = [], patchYml }) {
  const dir = join(PROFILES_DIR, name)
  mkdirSync(dir, { recursive: true })

  const pkg = {
    name: `dsh-profile-${name}`,
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles,
      },
    },
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  writeFileSync(join(dir, 'cordis.yml'), CORDIS_YML, 'utf8')
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), PNPM_WORKSPACE_YML, 'utf8')

  const patchPath = join(dir, 'cordis.patch.yml')
  if (patchYml !== undefined || !existsSync(patchPath)) {
    writeFileSync(patchPath, patchYml ?? DEFAULT_PATCH_YML, 'utf8')
  }

  for (const { pkgName, pkgDir } of localLinks) {
    const linkPath = join(dir, 'node_modules', ...pkgName.split('/'))
    ensureSymlink(pkgDir, linkPath)
  }

  console.log(`Configured profile "${name}" at ${dir}`)
}

const webPatchYml = [
  readFileSync(join(REPO_ROOT, 'profiles', 'web', 'cordis.patch.yml'), 'utf8').trimEnd(),
  readFileSync(join(REPO_ROOT, 'packages', 'dsh-core', 'preset.patch.yml'), 'utf8').trimEnd(),
  readFileSync(join(REPO_ROOT, 'packages', 'dsh-freehand', 'preset.patch.yml'), 'utf8').trimEnd(),
].join('\n\n') + '\n'

const profiles = [
  {
    name: 'core',
    bundles: ['@dsh-ai-scientist/dsh-core'],
    localLinks: [
      {
        pkgName: '@dsh-ai-scientist/dsh-core',
        pkgDir: join(REPO_ROOT, 'packages', 'dsh-core'),
      },
    ],
  },
  {
    name: 'freehand',
    bundles: ['@dsh-ai-scientist/dsh-core', '@dsh-ai-scientist/dsh-freehand'],
    localLinks: [
      {
        pkgName: '@dsh-ai-scientist/dsh-core',
        pkgDir: join(REPO_ROOT, 'packages', 'dsh-core'),
      },
      {
        pkgName: '@dsh-ai-scientist/dsh-freehand',
        pkgDir: join(REPO_ROOT, 'packages', 'dsh-freehand'),
      },
    ],
  },
  {
    name: 'web',
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
    localLinks: [
      {
        pkgName: '@dsh-ai-scientist/dsh-core',
        pkgDir: join(REPO_ROOT, 'packages', 'dsh-core'),
      },
      {
        pkgName: '@dsh-ai-scientist/dsh-freehand',
        pkgDir: join(REPO_ROOT, 'packages', 'dsh-freehand'),
      },
    ],
    patchYml: webPatchYml,
  },
]

// Remove superseded profile name if present
rmSync(join(PROFILES_DIR, 'freehand-web'), { recursive: true, force: true })

for (const profile of profiles) {
  setupProfile(profile)
}
