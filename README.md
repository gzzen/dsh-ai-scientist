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

### 3. `cycle` (headless FreeHand runs)

The [cycle profile](packages/dsh-cycle/cordis.patch.yml) runs up to **3 cycles** by default. Each cycle gets a fresh FreeHand agent, context, transcript, meter and working directory. It receives the original task and only the previous cycle's final reply. The agent can call `finish_run()` and then give its final answer to stop early. A failed or blocked turn stops the run even after that call.

```bash
pnpm run dsh:cycle "Investigate this problem"
pnpm run dsh:cycle --max-cycles 10 "Investigate this problem"
printf 'Check the calculation' | pnpm run dsh:cycle -
pnpm run dsh:cycle --dump-config
```

The CLI accepts a positive integer for `--max-cycles`. It reads stdin when the task is omitted or given as `-`. Only the last answer goes to stdout. Progress, the run ID and session directories go to stderr.

To change the defaults, edit `$DSH_HOME/profiles/cycle/cordis.patch.yml` after setup. The CLI limit takes precedence. Custom guidance keeps the cycle number and completion instructions.

```yaml
- id: cycle-runner
  config:
    maxCycles: 5
    cyclePrompt: |-
      Check the previous report against the original task.
      Include absolute paths to artifacts needed by the next cycle.
```

Run status, session IDs and the stop reason are in `$DSH_HOME/cycles/<runId>/manifest.json`. An abrupt exit can leave a cycle marked `running`. Runs cannot be resumed. Earlier artifacts remain in `$DSH_HOME/freehand-sessions/<runId>-cycle-<n>/work/` by default. These directories share filesystem access. The cycle limit leaves individual cycle duration and report length unbounded.

### 4. `web` (standalone `dsh web` entry point)
Standalone Web UI profile ([profiles/web/cordis.patch.yml](profiles/web/cordis.patch.yml)) over `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app` with the following selectable presets:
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
