# dsh-ai-scientist

Minimal **DeepSeek Harness (`dsh-core`)** workspace and **FreeHand** ([arXiv:2612.02442](https://arxiv.org/pdf/2612.02442), [microsoft/FreeHand](https://github.com/microsoft/FreeHand)) plugins layered directly on top of `dsh`'s built-in prompt, bash, token-meter, and working-directory components (`@deepseek-ai/dsh@0.3.0-rc.3`), using a repo-local `DSH_HOME` (`./.dsh`) and `.env` integration.

## Setup

```bash
pnpm install
pnpm run build
pnpm run setup:profiles
cp .env.example .env   # then set DEEPSEEK_API_KEY (or rely on exported env)
```

## `.env` Integration

`dsh` loads environment layers in order: **inherited shell env > repo `.env` > `.dsh/.env`**.

- Put API keys (`DEEPSEEK_API_KEY`, etc.) and defaults (`LLM_PROVIDER`, `LLM_MODEL`, `LLM_SYSTEM_PROMPT`) in `.env` (see [.env.example](.env.example)).
- Exported shell variables (`DSH_PROVIDER`, `DSH_MODEL`, `DSH_SYSTEM_PROMPT`, `DEEPSEEK_API_KEY`) override `.env`.
- Per `dsh`'s bootstrap security rules, `DSH_*` variables cannot be set in `.env`, and custom endpoints/proxies (`DEEPSEEK_BASE_URL`, `HTTP_PROXY`, `HTTPS_PROXY`) belong in `.dsh/.env` or exported shell env.

## Profiles

### 1. `dsh-core` (minimal standalone `dsh` baseline)
Standalone headless `dsh` kernel ([packages/dsh-core/cordis.patch.yml](packages/dsh-core/cordis.patch.yml)) with built-in `dsh-system-prompt`, `dsh-tool-bash` + `dsh-bash-local` + `dsh-shell-env`, `dsh-token-meter`, and `dsh-working-directory` (no `dsh-base`, Web UI, MCP, subagents, goals, skills, or sandbox).

```bash
pnpm run dsh --profile core --dump-config
pnpm run dsh:core "Reply with OK and nothing else."
```

### 2. `freehand` (`dsh-core` + 3 non-built-in FreeHand plugins)
Reuses `dsh-core`'s built-in prompt (`dsh-system-prompt`), `bash` (`dsh-tool-bash` + `dsh-shell-env`), and `dsh-token-meter`, adding only what `dsh` does not ship out of the box ([packages/dsh-freehand/cordis.patch.yml](packages/dsh-freehand/cordis.patch.yml)):
- **`freehand-context`** (`@dsh-ai-scientist/dsh-freehand/context`): registers `{{transcript_path}}` and `$DSH_TRANSCRIPT_PATH` / `$DSH_FREEHAND_SESSION`, mirrors editable `transcript.json`, adopts edits via SHA-256 + `llm/stream`, loads image parts, and rolls back to `.state/transcript.last_good.json` on HTTP 400 (plus last-resort overflow trim).
- **`freehand-workdir`** (`@dsh-ai-scientist/dsh-freehand/workdir`): creates `<sessionDir>/work` per new session and switches built-in `ctx.workingDirectory` into it.
- **`freehand-meter`** (`@dsh-ai-scientist/dsh-freehand/meter`): adds USD cost + `[harness] turn N | context ...` line on top of built-in `ctx.tokenMeter` (also works standalone on `dsh-core`).

```bash
pnpm run dsh --profile freehand --dump-config
pnpm run dsh:freehand "Inspect this repo and summarize its structure."

# Example ablation: disable any single row via --patch
pnpm run dsh:freehand --patch <(printf -- "- id: freehand-meter\n  disabled: true\n") "List files."
```

### 3. `web` (standalone `dsh web` entry point for all setups)
Standalone Web UI profile ([profiles/web/cordis.patch.yml](profiles/web/cordis.patch.yml)) over `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` that mounts each local agent setup as a selectable preset:
- **`FreeHand`** ([packages/dsh-freehand/preset.patch.yml](packages/dsh-freehand/preset.patch.yml)) — default (override via `WEB_DEFAULT_PRESET`), using built-in `@deepseek-ai/dsh-persona` + `@deepseek-ai/dsh-tool-bash` plus `freehand-{context,workdir,meter}`.
- **`Core`** ([packages/dsh-core/preset.patch.yml](packages/dsh-core/preset.patch.yml))
- Plus the built-in `dsh` presets (`standard`, `minimal`, `cordis`, `ptc`).

```bash
pnpm run dsh:web --no-open
```

## Testing

```bash
pnpm run build
pnpm test
```
