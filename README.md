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

### 2. `freehand` (standalone FreeHand headless profile)
Minimal `dsh` kernel + [`@dsh-ai-scientist/dsh-freehand`](packages/dsh-freehand/cordis.patch.yml):
- **~200-word descriptive runtime prompt** (`freehand-prompt`) with zero behavioral rules.
- **Single `bash` tool** (`freehand-bash`): `bash -lc` in a detached process group, model-chosen `timeout_s` (`1..86400`), `nohup ... &` detached jobs, spill files under `<session>/log/outputs/`, middle-truncation (40k chars).
- **Self-managed editable `transcript.json`** (`freehand-context`): atomic sync after every step, SHA-256 edit adoption (`llm/stream` projection), image part loading (`{"type":"image","path":"..."}`), and automatic rollback to `.state/transcript.last_good.json` + retry if the API rejects an edit.
- **Turn meter** (`freehand-meter`): appends `[harness] turn N | context X / W tokens | total in I (cached C) out O | $C.CC | M.M min elapsed` after each step. Auto-compaction is OFF by default, with optional last-resort overflow fallback.

```bash
pnpm run dsh --profile freehand --dump-config
pnpm run dsh:freehand "Inspect this repo and summarize its structure."
```

Session artifacts are stored in `.dsh/freehand-sessions/<session-id>/` (`transcript.json`, `.state/meta.json`, `.state/transcript.last_good.json`, `log/journal.jsonl`, `log/outputs/`).

### 3. `freehand-web` (`dsh web` with FreeHand as the default preset)
Layers [`web-preset.patch.yml`](packages/dsh-freehand/web-preset.patch.yml) over `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` so **FreeHand** appears as the default agent preset in the Web UI (while keeping `standard`/`minimal` selectable).

```bash
pnpm run dsh:freehand-web --no-open
```

## Testing

```bash
pnpm run build
pnpm test
```
