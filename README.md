# dsh-ai-scientist

Minimal **DeepSeek Harness (`dsh-core`)** workspace and **FreeHand** ([arXiv:2612.02442](https://arxiv.org/pdf/2612.02442), [microsoft/FreeHand](https://github.com/microsoft/FreeHand)) implementation inside `@deepseek-ai/dsh@0.3.0-rc.3`, using a repo-local `DSH_HOME` (`./.dsh`) and `.env` integration.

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
Standalone headless `dsh` composition ([packages/dsh-core/cordis.patch.yml](packages/dsh-core/cordis.patch.yml)) without `dsh-base`, Web UI, MCP, subagents, goals, skills, or sandbox.

```bash
pnpm run dsh --profile core --dump-config
pnpm run dsh:core "Reply with OK and nothing else."
```

### 2. `freehand` (`dsh-core` + modular FreeHand plugins)
Layers [`@dsh-ai-scientist/dsh-freehand`](packages/dsh-freehand/cordis.patch.yml) directly over `@dsh-ai-scientist/dsh-core` as four independent Cordis rows (any row can be toggled or swapped via `--patch`):
- **`freehand-context`** (`@dsh-ai-scientist/dsh-freehand/context`): atomic `transcript.json` sync, SHA-256 edit adoption (`llm/stream` projection), image part loading (`{"type":"image","path":"..."}`), automatic rollback to `.state/transcript.last_good.json` + retry on API 400 rejection, and optional last-resort overflow fallback.
- **`freehand-meter`** (`@dsh-ai-scientist/dsh-freehand/meter`): disjoint token/cost accounting + `[harness] turn N | context X / W tokens | total in I (cached C) out O | $C.CC | M.M min elapsed` status line (also runs standalone on `dsh-core` without `freehand-context`).
- **`freehand-prompt`** (`@dsh-ai-scientist/dsh-freehand/prompt`): ~200-word purely descriptive runtime prompt with zero behavioral rules.
- **`freehand-bash`** (`@dsh-ai-scientist/dsh-freehand/bash`): single `bash` tool (`bash -lc` in a detached process group, model-chosen `timeout_s`, `nohup ... &` detached jobs, spill files under `<session>/log/outputs/`, middle-truncation).

```bash
pnpm run dsh --profile freehand --dump-config
pnpm run dsh:freehand "Inspect this repo and summarize its structure."

# Example ablation: run FreeHand with the turn meter disabled via --patch
pnpm run dsh:freehand --patch <(printf -- "- id: freehand-meter\n  disabled: true\n") "List files."
```

Session artifacts are stored in `.dsh/freehand-sessions/<session-id>/` (`transcript.json`, `.state/meta.json`, `.state/transcript.last_good.json`, `log/journal.jsonl`, `log/outputs/`).

### 3. `web` (standalone `dsh web` entry point for all setups)
Standalone Web UI profile ([profiles/web/cordis.patch.yml](profiles/web/cordis.patch.yml)) over `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` that mounts each local agent setup as a selectable preset:
- **`FreeHand`** ([packages/dsh-freehand/preset.patch.yml](packages/dsh-freehand/preset.patch.yml)) — default (override via `WEB_DEFAULT_PRESET`)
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
