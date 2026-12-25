export interface CycleState {
  runId: string
  cycle: number
  maxCycles: number
  task: string
  previousReply?: string
}

export const FINISH_TOOL = 'finish_run'

const DEFAULT_GUIDANCE = `You have a fresh context and an independent working directory.
Continue the original task using the previous cycle's report, if present, as guidance.
Your final response will be passed to the next cycle if one runs. Include paths to any artifacts it will need.`

export function buildCyclePrompt(state: CycleState, cyclePrompt = DEFAULT_GUIDANCE) {
  const system = `You are running cycle ${state.cycle} of ${state.maxCycles}.

${cyclePrompt}

If the overall task is complete, call ${FINISH_TOOL} before providing your final response.`
  let user = `Original task\n${state.task}`
  if (state.cycle > 1 && state.previousReply?.trim()) {
    user += `\n\nPrevious cycle report\n${state.previousReply}`
  }
  return { system, user }
}
