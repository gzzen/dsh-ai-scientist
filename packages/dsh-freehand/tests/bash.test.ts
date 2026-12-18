import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { executeBashCommand, truncateMiddle } from '../src/bash.ts'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-freehand-bash-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('freehand bash executor', () => {
  it('merges stdout+stderr, writes spill file, sets FREEHAND_SESSION, and reports exit code', async () => {
    const dir = makeTempDir()
    const outFile = join(dir, 'log', 'outputs', 't001_c1.txt')
    const res = await executeBashCommand({
      command: 'echo out-line; echo err-line >&2; echo "SESSION=$FREEHAND_SESSION"',
      cwd: dir,
      outFile,
      sessionDir: dir,
    })

    expect(res.exitCode).toBe(0)
    expect(res.killed).toBe(false)
    expect(res.output).toContain('out-line')
    expect(res.output).toContain('err-line')
    expect(res.output).toContain(`SESSION=${dir}`)
    expect(res.output).toMatch(/\[exit 0, \d+\.\ds\]$/)
    expect(existsSync(outFile)).toBe(true)
    expect(readFileSync(outFile, 'utf8')).toContain('$ echo out-line')
  })

  it('kills the process group on timeout_s and reports killed marker', async () => {
    const dir = makeTempDir()
    const outFile = join(dir, 'log', 'outputs', 't001_c2.txt')
    const res = await executeBashCommand({
      command: 'echo before-sleep; sleep 30',
      timeoutS: 1,
      cwd: dir,
      outFile,
    })

    expect(res.killed).toBe(true)
    expect(res.output).toContain('before-sleep')
    expect(res.output).toContain('[killed after 1s timeout]')
  })

  it('validates timeout_s bounds cleanly without running the command', async () => {
    const dir = makeTempDir()
    const outFile = join(dir, 'log', 'outputs', 't001_c3.txt')
    const res = await executeBashCommand({
      command: 'echo should-not-run',
      timeoutS: 0,
      cwd: dir,
      outFile,
    })
    expect(res.output).toContain('timeout_s must be between 1 and 86400')
    expect(existsSync(outFile)).toBe(false)
  })

  it('middle-truncates long outputs while keeping head, tail, and full file pointer', async () => {
    const dir = makeTempDir()
    const outFile = join(dir, 'log', 'outputs', 't001_c4.txt')
    const res = await executeBashCommand({
      command: 'python3 -c "print(\'HEAD_\' + \'x\' * 2000 + \'_TAIL\')"',
      cwd: dir,
      outFile,
      maxOutputChars: 200,
    })

    expect(res.output).toContain('HEAD_')
    expect(res.output).toContain('_TAIL')
    expect(res.output).toContain('chars omitted; full output:')
    expect(res.output).toContain(outFile)
    expect(readFileSync(outFile, 'utf8').length).toBeGreaterThan(2000)

    expect(truncateMiddle('short', 100)).toBe('short')
  })
})
