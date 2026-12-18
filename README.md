# dsh-ai-scientist

Minimal **DeepSeek Harness (`dsh`)** workspace (`@deepseek-ai/dsh@0.3.0-rc.3`) using a repo-local `DSH_HOME` (`./.dsh`).

## Setup

```bash
pnpm install
pnpm run setup:profiles
```

## Minimal `dsh` Profile

The `minimal` profile ([packages/dsh-minimal/cordis.patch.yml](packages/dsh-minimal/cordis.patch.yml)) is a standalone headless `dsh` composition (without `dsh-base`, Web UI, MCP, subagents, goals, skills, or sandbox).

```bash
# Inspect the composed Cordis plugin tree
pnpm run dsh --profile minimal --dump-config

# Run a one-shot headless task (uses DEEPSEEK_API_KEY by default)
pnpm run dsh:minimal "Reply with OK and nothing else."

# Override provider/model if desired
DSH_PROVIDER=deepseek-official DSH_MODEL=deepseek-flash pnpm run dsh:minimal "List files in this repo."
```
