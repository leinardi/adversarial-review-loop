// This file is part of adversarial-review-loop.
//
// Copyright (c) 2026 Roberto Leinardi
//
// adversarial-review-loop is free software: you can redistribute it and/or modify
// it under the terms of the GNU General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// adversarial-review-loop is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// You should have received a copy of the GNU General Public License
// along with adversarial-review-loop.  If not, see <http://www.gnu.org/licenses/>.

// The world beneath the mod in its tests: a scripted engine, files in memory, and the user's
// answers. Nothing here runs Python; the engine's own behaviour is the pytest suite's.
//
// The test kit answers `$.agent.spawn` with a model and no agent id (only the engine's own Agent
// tool sets one), so no test here starts a reviewer through the kit: the review flow is driven
// directly (`reviewWith`) on a hand-made `$` (`fakeEngine`) with a stand-in
// reviewer, and the wait for a subagent's answer is tested on its own.

import type { EngineInterface, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { type Completion, deliver, noteToolResult, type Ran, type Task } from '../../hooks/reviewer'

/** A `$.model.complete` result, as a check of the reviewer's model sees it. */
export type ModelCheck =
  | { isAnswered: true; text: string; usage: Record<string, number> }
  | { isAnswered: false; reason: 'api-error'; status: number | null; error: string; usage: Record<string, number> }
  | { isAnswered: false; reason: 'empty-reply' | 'aborted'; usage: Record<string, number> }

const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
export const ANSWERED: ModelCheck = { isAnswered: true, text: 'OK.', usage: NO_USAGE }

/** A check the API answered with an error. */
export function apiError(status: number | null, error: string): ModelCheck {
  return { isAnswered: false, reason: 'api-error', status, error, usage: NO_USAGE }
}

/** The full id a spawn reports for an alias, as the session resolves it (tests/STEP0.md, L2). */
export function resolved(alias: string | undefined): string {
  return alias ? `claude-${alias}-5-5` : 'inherit'
}

// The test runtime has timers; the hooks' type library (ES only) does not declare them.
declare function setTimeout(callback: () => void, ms: number): unknown

export const PLUGIN = 'adversarial-review-loop'
export const HOME = '/home/me'
const ENV: Record<string, string | undefined> = { HOME, TMPDIR: '/run/user/tmp' }
export const LAUNCH = '/work'
export const tool = (name: string): string => `mcp__${PLUGIN}__${name}`

/** One engine command as the mod ran it, after `--dir <launch dir>`. */
export type Call = { args: string[]; stdin: string }

/** What a scripted engine answers, by command (`review record`, `status`): a value, or a function of the call. */
export type Script = Record<string, unknown>

/** A run summary as `RunState.summary` prints it. */
export function summary(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: 'r1',
    status: 'active',
    stage: 'phase',
    phase: 1,
    phase_count: 2,
    phases: ['one', 'two'],
    phases_revision: 1,
    approved_phases: 0,
    rounds: 0,
    final_required: false,
    pending_review: false,
    waiting: null,
    roots: [{ alias: 'work', path: LAUNCH, kind: 'git', baseline: 'set', candidates: [] }],
    ...fields,
  }
}

export const PREPARED = {
  ok: true,
  review_id: 'r1-1',
  label: 'phase1',
  round: 1,
  harness: 'subagent',
  model: 'strong (opus)',
  reviewer_model: 'opus',
  timeout_sec: 900,
  prompt_file: '/work/.arl/reviews/r1-001/prompt.md',
  bundle_dir: '/work/.arl/reviews/r1-001/bundle',
  roots: [LAUNCH, '/elsewhere/web'],
  answer_file: '/work/.arl/reviews/r1-001/answer.md',
}

export const RECORDED = {
  ok: true,
  status: 'recorded',
  verdict: 'APPROVED',
  label: 'phase1',
  report: '/r.md',
  message: 'The review of phase 1 approved the change.',
  run: summary(),
}

export const PROMPTS = { [PREPARED.prompt_file]: 'Review phase 1.', '/work/.arl/reviews/r1-001/repair-prompt.md': 'Repair it.' }

function commandOf(args: readonly string[]): string {
  return args[0] === 'review' ? `${args[0]} ${args[1]}` : (args[0] ?? '')
}

export type World = {
  /** Every engine command run, in order, but the session start's `attach`. */
  calls: Call[]
  /** The session start's `attach` calls. */
  attached: Call[]
  /** Files the mod wrote. */
  written: Map<string, string>
  /** Prompts the mod submitted. */
  submitted: string[]
  /** The seconds each reviewer's clock (`sleep <n>`) was started with. */
  clocks: number[]
  /** Questions put to the user, with their options. */
  asked: { question: string; options: string[] }[]
  /** Reviewer spawns through the kit. */
  spawns: { prompt: string; type: string; model?: string }[]
  /** The models `$.model.complete` checked, in order. */
  checked: string[]
  /** The engine commands run, by name. */
  commands: () => string[]
  /** Reviewer clocks that ran out. */
  expired: number
  /** Lines the mod logged for the person. */
  logged: string[]
  /** What the mod registered: tools, agent types and commands, as specified. */
  registered: { tools: Record<string, unknown>[]; agents: Record<string, unknown>[]; commands: Record<string, unknown>[] }
  /** Panes the mod opened, by id. */
  opened: string[]
  /** Panes the mod closed, by id. */
  closed: string[]
  /** What each pane was opened with, by id. */
  openArgs: Map<string, Record<string, unknown>>
  /** Toasts the mod showed. */
  toasts: string[]
  /** Notifications the mod raised. */
  notified: string[]
  /** Compactions the mod asked for, by their instructions. */
  compacted: string[]
  /** The session state the hand-made `$` holds, by `plugin/key`. */
  state: Map<string, unknown>
}

export type WorldOptions = {
  engine: Script
  /** The session id the host answers, read at each call (`/clear` changes it): `session-1` by default. */
  sessionId?: () => string
  /** Drop every submitted prompt, as a hook beneath the mod would. */
  dropPrompts?: boolean
  /** Files the mod reads. */
  files?: Record<string, string>
  /** What the user picks at each question, in order; a missing answer dismisses it. */
  choices?: string[]
  /** Whether `<launch>/.arl/state.json` exists. */
  hasState?: boolean
  /** Paths that do not exist; every other path does. */
  missing?: string[]
  /** The state file's modification time, as `$.fs.stat` reads it. */
  stateMtime?: number
  /** Symlinks, by the path of the link: what `$.fs.stat` with `resolve` answers as `realPath` below it. */
  links?: Record<string, string>
  /** The server name the host gives the plugin's tools (`mcp__<it>__<name>`); the plugin's own name by default. */
  toolServer?: string
  /** Make `$.env.get` reject, as a failing host would. */
  envFails?: boolean
  /** Make `$.fs.exists` reject. */
  existsFails?: boolean
  /**
   * How each subagent the hand-made `$` spawns ends, in order: delivered as its `turn.complete`
   * would be. `undefined` never answers; `'deny'` refuses the spawn; `'throw'` rejects it.
   */
  agents?: (Completion | undefined | 'deny' | 'throw')[]
  /**
   * What each `$.model.complete` check answers, in order; `'reject'` rejects it, as a model the
   * session blocks does. Past the list, every check answers.
   */
  checks?: (ModelCheck | 'reject')[]
  /** The model each spawn reports, in order; past the list, the alias's own (`opus`: `claude-opus-5-5`). */
  ranOn?: string[]
  /** Called with each spawned agent's id before it answers, as its tool calls would come. */
  whileRunning?: (agentId: string) => Promise<void>
  /** How long the model check takes, to stand in for a slow setup. */
  checkDelayMs?: number
  /** What each spawned reviewer reads before it answers: a diff chunk of the bundle by default, `none` for nothing. */
  reads?: 'none'
  /** The session's permission verdict for a write (`$.tool.check`); left out, no stand-in answers. */
  check?: 'allow' | 'ask' | 'deny'
  /** What the write itself comes to: `'deny'` as when the person refuses it in the dialog. */
  writeOutcome?: 'run' | 'deny' | 'throw'
  /** How many of the hand-made `$`'s next `$.state.set` calls reject, as a failing host would. */
  stateSetFails?: number
  /** Make `$.session.compact` reject, as a headless session does. */
  compactFails?: boolean
}

/** The scripted engine and the user, shared by the kit's stand-ins and the hand-made `$`. */
function scripted(options: WorldOptions): { state: World; answer: (argv: readonly string[], stdin: string) => string; choose: (question: string, labels: string[]) => string | undefined } {
  const state: World = {
    calls: [],
    attached: [],
    written: new Map(),
    submitted: [],
    clocks: [],
    asked: [],
    spawns: [],
    checked: [],
    commands: () => state.calls.map(call => commandOf(call.args)),
    expired: 0,
    logged: [],
    registered: { tools: [], agents: [], commands: [] },
    opened: [],
    closed: [],
    openArgs: new Map(),
    toasts: [],
    notified: [],
    compacted: [],
    state: new Map(),
  }
  const answer = (argv: readonly string[], stdin: string): string => {
    if (argv[0] !== '--dir' || argv[1] !== LAUNCH) throw new Error(`the engine runs for ${LAUNCH}: ${argv.join(' ')}`)
    const call = { args: argv.slice(2), stdin }
    // The session's start asks once (`attach`); the calls a test reads are those after it.
    if (call.args[0] === 'attach') {
      state.attached.push(call)
      return `${JSON.stringify(options.engine.attach ?? { ok: true, run: null, foreign_review: false, effort: '' })}\n`
    }
    state.calls.push(call)
    const scripted = options.engine[commandOf(call.args)]
    const value = typeof scripted === 'function' ? (scripted as (call: Call) => unknown)(call) : (scripted ?? { ok: false, code: 'unscripted', error: commandOf(call.args) })
    return `${JSON.stringify(value)}\n`
  }
  const choices = [...(options.choices ?? [])]
  const choose = (question: string, labels: string[]): string | undefined => {
    state.asked.push({ question, options: labels })
    return choices.shift()
  }
  return { state, answer, choose }
}

function realPath(options: WorldOptions, path: string): string {
  for (const [link, target] of Object.entries(options.links ?? {})) {
    if (path === link || path.startsWith(`${link}/`)) return `${target}${path.slice(link.length)}`
  }
  return path
}

function exists(options: WorldOptions, path: string): boolean {
  if (path === `${LAUNCH}/.arl/state.json`) return options.hasState ?? true
  return !(options.missing ?? []).includes(path)
}

function read(options: WorldOptions, state: World, path: string): string {
  const text = options.files?.[path] ?? state.written.get(path)
  if (text === undefined) throw new Error(`ENOENT: ${path}`)
  return text
}

/** Stand in, through the test kit, for everything beneath the plugin. */
export function world(on: On, options: WorldOptions): World {
  const { state, answer, choose } = scripted(options)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: options.sessionId?.() ?? 'session-1' }))
  on('tool.register', (_, e) => {
    state.registered.tools.push(e as Record<string, unknown>)
    return { value: { tool: `mcp__${options.toolServer ?? PLUGIN}__${e.name}` } }
  })
  on('agent.register', (_, e) => {
    state.registered.agents.push(e as Record<string, unknown>)
    return { value: { agent: `${PLUGIN}:${e.name}` } }
  })
  on('agent.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => {
    if (options.existsFails) throw new Error('fs unavailable')
    return { value: exists(options, e.path) }
  })
  on('fs.stat', (_, e) => {
    if (!exists(options, e.path)) throw new Error(`ENOENT: ${e.path}`)
    return { value: { mtimeMs: options.stateMtime ?? 1, size: 1, isFile: true, isDirectory: false, isSymbolicLink: false, realPath: realPath(options, e.path) } as never }
  })
  on('env.get', (_, e) => {
    if (options.envFails) throw new Error('env unavailable')
    return { value: ENV[e.name] }
  })
  on('ui.log', (_, e) => {
    state.logged.push(e.text)
    return { value: undefined }
  })
  on('fs.read', (_, e) => ({ value: read(options, state, e.path) }))
  on('fs.write', (_, e) => {
    state.written.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    if (!e.argv[0]?.endsWith('/scripts/arl.sh')) throw new Error(`unexpected process ${e.argv.join(' ')}`)
    return { value: { exitCode: 0, stdout: answer(e.argv.slice(1), e.init?.stdin ?? ''), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // A stand-in for a streaming call on `$` yields its pieces and returns `{ value }`, the exit.
  const exited = { value: { code: 0, signal: null } }
  on('process.spawn', async function* (_: unknown, e: { argv: readonly string[]; input?: string }) {
    if (e.argv[0] === 'sleep') {
      // The reviewer's clock: `sleep 1` expires at once; any other runs until the mod ends it.
      if (e.argv[1] === '1') return exited
      await new Promise(() => undefined)
    }
    yield { stream: 'stdout' as const, text: answer(e.argv.slice(1), e.input ?? '') }
    return exited
  } as never)
  on('agent.spawn', (_, e) => {
    // The kit hands the Agent tool's own spelling of the type.
    const fields = e as unknown as Record<string, string | undefined>
    state.spawns.push({ prompt: e.prompt, type: fields.subagent_type ?? e.subagentType, model: e.model })
    return { model: resolved(e.model) }
  })
  on('model.complete', (_, e) => {
    state.checked.push(e.model)
    return { value: ANSWERED } as never
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('agent.offer', () => ({ isOffered: true }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const questions = e.questions as { question: string; options: { label: string }[] }[]
    const first = questions[0]
    const choice = choose(first?.question ?? '', first?.options.map(option => option.label) ?? [])
    if (choice === undefined) return { deny: 'The user dismissed the question.' }
    return { result: { questions, answers: { [first?.question ?? '']: choice } } } as never
  })
  on('ui.notify', (_, e) => {
    state.notified.push(e.text)
    return { value: { isSent: false, reason: 'no-surface' } }
  })
  on('command.register', (_, e) => {
    state.registered.commands.push(e as Record<string, unknown>)
    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    state.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  if (options.check !== undefined) {
    const decision = options.check
    on('tool.check', () => ({ decision, reason: 'the session decides' }))
  }
  if (options.writeOutcome !== undefined) {
    const outcome = options.writeOutcome
    on('tool.call', { tool: /^(Edit|Write|NotebookEdit)$/ }, () => {
      if (outcome === 'throw') throw new Error('The user refused the write.')
      return (outcome === 'deny' ? { deny: 'The user refused the write.' } : { result: 'written' }) as never
    })
  }
  on('prompt.submit', (_, e) => {
    if (options.dropPrompts === true) return { drop: 'dropped beneath the mod' }
    state.submitted.push(e.text)
    return { text: e.text }
  })
  on('classic.DirectoryAdded', () => ({}) as never)
  return state
}

/**
 * A hand-made engine interface over the same script, for driving the mod's own functions
 * directly: the kit's `$` is the engine's side of the hooks and has no `process` or `fs`.
 */
export function fakeEngine(options: WorldOptions): { $: EngineInterface; w: World } {
  const { state, answer, choose } = scripted(options)
  const agents = [...(options.agents ?? [])]
  const checks = [...(options.checks ?? [])]
  const ranOn = [...(options.ranOn ?? [])]
  const fake = {
    model: {
      complete: async (request: { model: string }) => {
        state.checked.push(request.model)
        if (options.checkDelayMs !== undefined) await new Promise(resolve => setTimeout(() => resolve(undefined), options.checkDelayMs ?? 0))
        const check = checks.shift() ?? ANSWERED
        if (check === 'reject') throw new Error(`model "${request.model}" is not in this organization's allowlist`)
        return check
      },
    },
    plugin: { name: PLUGIN, root: '/plugin' },
    process: {
      run: async (argv: readonly string[], init?: { stdin?: string }) => ({ exitCode: 0, stdout: answer(argv.slice(1), init?.stdin ?? ''), stderr: '' }),
      spawn: (request: { argv: readonly string[]; input?: string }) => {
        const pieces = async function* () {
          if (request.argv[0] === 'sleep') {
            state.clocks.push(Number(request.argv[1]))
            // The reviewer's clock: `sleep 1` expires at once; any other runs until it is ended.
            if (request.argv[1] !== '1') await new Promise(() => undefined)
            state.expired += 1
            return { code: 0, signal: null }
          }
          yield { stream: 'stdout' as const, text: answer(request.argv.slice(1), request.input ?? '') }
          return { code: 0, signal: null }
        }
        const stream = pieces()
        return Object.assign(stream, { result: Promise.resolve({ code: 0, signal: null }) })
      },
    },
    fs: {
      exists: async (path: string) => {
        if (options.existsFails) throw new Error('fs unavailable')
        return exists(options, path)
      },
      stat: async (path: string) => {
        if (!exists(options, path)) throw new Error(`ENOENT: ${path}`)
        return { mtimeMs: options.stateMtime ?? 1, size: 1 }
      },
      read: async (path: string) => read(options, state, path),
      write: async (path: string, text: string) => {
        state.written.set(path, text)
      },
    },
    ui: {
      ask: async (question: string, labels: string[]) => {
        const choice = choose(question, labels)
        if (choice === undefined) throw new Error('$.ui.ask: no answer')
        return choice
      },
      notify: async (text: string) => {
        state.notified.push(text)
        return { isSent: false, reason: 'no-surface' }
      },
      toast: (text: string) => {
        state.toasts.push(text)
      },
      log: (text: string) => {
        state.logged.push(text)
      },
      open: async (args: { id: string } & Record<string, unknown>) => {
        state.opened.push(args.id)
        state.openArgs.set(args.id, args)
        return { isPlaced: true }
      },
      close: async ({ id }: { id: string }) => {
        state.closed.push(id)
      },
      // Open: opened since it was last closed.
      panes: async () => [...new Set(state.opened)].filter(id => state.opened.lastIndexOf(id) > state.closed.lastIndexOf(id) || !state.closed.includes(id)).map(id => ({ id, title: id, isShown: true, isFocused: false, isPlaced: true })),
    },
    clock: {
      after: (_ms: number, fn: () => void) => {
        setTimeout(fn, 0)
        return { cancel: () => undefined }
      },
    },
    session: {
      compact: async ({ instructions }: { instructions?: string } = {}) => {
        if (options.compactFails) throw new Error('not available in a headless session')
        state.compacted.push(instructions ?? '')
        return {}
      },
    },
    state: {
      get: async (ref: { plugin: string; key: string }) => {
        const key = `${ref.plugin}/${ref.key}`
        return { value: state.state.get(key), version: state.state.has(key) ? 1 : 0 }
      },
      set: async (ref: { plugin: string; key: string }, value: unknown) => {
        if ((options.stateSetFails ?? 0) > 0) {
          options.stateSetFails = (options.stateSetFails ?? 0) - 1
          throw new Error('state unavailable')
        }
        state.state.set(`${ref.plugin}/${ref.key}`, value)
        return { isSet: true, version: 1 }
      },
    },
    command: {
      register: async (spec: Record<string, unknown>) => {
        state.registered.commands.push(spec)
        return { command: spec.name }
      },
    },
    prompt: {
      submit: async ({ text }: { text: string }) => {
        state.submitted.push(text)
        return {}
      },
    },
    env: { get: async (name: string) => ENV[name] },
    agent: {
      register: async (spec: Record<string, unknown>) => {
        state.registered.agents.push(spec)
        return { agent: `${PLUGIN}:${String(spec.name)}` }
      },
      spawn: async (args: { prompt: string; subagentType?: string; model?: string }) => {
        state.spawns.push({ prompt: args.prompt, type: args.subagentType ?? '', model: args.model })
        const end = agents.shift()
        if (end === 'deny') return { deny: 'no agents here' }
        if (end === 'throw') throw new Error('the session is ending')
        const agentId = `agent-${state.spawns.length}`
        if (end !== undefined) {
          setTimeout(() => {
            // A stand-in reviewer reads its bundle's diff first, and the read succeeds.
            if (options.reads !== 'none') noteToolResult(agentId, 'Read', { file_path: `${PREPARED.bundle_dir}/changes.00.diff` }, { result: { type: 'text', file: { content: 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\n' } } })
            void (options.whileRunning?.(agentId) ?? Promise.resolve()).then(() => deliver(agentId, end))
          }, 0)
        }
        return { model: ranOn.shift() ?? resolved(args.model), agentId }
      },
      list: async () => [],
    },
  }
  return { $: fake as unknown as EngineInterface, w: state }
}

/** Let the timers the mod set (`$.clock.after`) and what they started run. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setTimeout(() => resolve(undefined), 0))
}

export async function start($: Engine, isInteractive = false): Promise<void> {
  await $.session.start({ cwd: LAUNCH, surface: isInteractive ? 'terminal' : null, isInteractive })
}

/** Call one of the mod's tools as Claude would, and answer its text. */
export async function callTool($: Engine, name: string, input: Record<string, unknown> = {}): Promise<string> {
  const result = await $.tool.call({ tool: tool(name), ...input } as never)
  if (result.deny !== undefined) return `DENIED ${result.deny}`
  return String(result.result)
}

/** A reviewer that answers each task in turn, recording what it was given. */
export function reviewer(runs: Ran[]): { tasks: Task[]; run: (task: Task) => Promise<Ran> } {
  const tasks: Task[] = []
  const queue = [...runs]
  return {
    tasks,
    run: async task => {
      tasks.push(task)
      return queue.shift() ?? { ok: false, kind: 'operational', error: 'no more scripted reviewer runs' }
    },
  }
}
