# dsh-ai-scientist

Minimal **DeepSeek Harness (`dsh-core`)** workspace (`@deepseek-ai/dsh@0.3.0-rc.3`) using a repo-local `DSH_HOME` (`./.dsh`) and `.env` integration.

## Setup

```bash
pnpm install
pnpm run setup:profiles
cp .env.example .env   # then set DEEPSEEK_API_KEY (or rely on exported env)
```

## `.env` Integration

`dsh` loads environment layers in order: **inherited shell env > repo `.env` > `.dsh/.env`**.

- Put API keys (`DEEPSEEK_API_KEY`, etc.) and model defaults (`LLM_PROVIDER`, `LLM_MODEL`, `LLM_SYSTEM_PROMPT`) in `.env` (see [.env.example](.env.example)).
- Exported shell variables (`DSH_PROVIDER`, `DSH_MODEL`, `DSH_SYSTEM_PROMPT`, `DEEPSEEK_API_KEY`) override `.env`.
- Per `dsh`'s bootstrap security rules, `DSH_*` variables cannot be set in `.env`, and custom endpoints/proxies (`DEEPSEEK_BASE_URL`, `HTTP_PROXY`, `HTTPS_PROXY`) belong in `.dsh/.env` or exported shell env.

## `dsh-core` Profile

The `core` profile ([packages/dsh-core/cordis.patch.yml](packages/dsh-core/cordis.patch.yml)) is a standalone headless `dsh` composition (without `dsh-base`, Web UI, MCP, subagents, goals, skills, or sandbox).

```bash
# Inspect the composed Cordis plugin tree
pnpm run dsh --profile core --dump-config

# Run a one-shot headless task
pnpm run dsh:core "Reply with OK and nothing else."

# Override provider/model via shell env
DSH_PROVIDER=deepseek-official DSH_MODEL=deepseek-flash pnpm run dsh:core "List files in this repo."
```
