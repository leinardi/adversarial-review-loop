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

// The loop: what each tool Claude calls does, how a review round runs on either harness, when the
// loop asks the user, and how a turn's end continues the run. The engine decides everything that
// is state; this file only runs things in order and reports what the engine answered.

import type { EngineInterface, TurnUsage } from 'claude-code'
import type { RunView } from '../types'
import { type Answer, engine, engineStream } from './engine'
import { Interrupted, type Ran, runReviewer, type Task, within } from './reviewer'
import { ACCEPT, KEEP_GOING, STOP, USE_DEFAULT_MODEL, useModel } from './text'
import { showActivity, showLast, showRun } from './ui'

/** What the session told the mod at its start. */
export const session = {
  /** The launch directory: the run lives in `<dir>/.arl/`. */
  dir: '',
  /** Whether a person can be asked (`$.ui.ask` rejects under `-p`). */
  isInteractive: false,
  id: '',
  /**
   * Whether Claude's turn is running. A command's text is printed only once the turn ends, so
   * while one runs it is also put where the person sees it at once (`hooks/mod.ts`).
   */
  turnRunning: false,
}

type RunSummary = RunView

/** The active run's root paths, or `null` when no active run is known. Refreshed from answers. */
let roots: string[] | null = null
/** The state file's modification time when the engine last said no run is active here. */
let closedAt: number | undefined

/**
 * Whether Claude wrote a file since the latest review or acceptance: a turn that ends then ends in
 * the middle of a stage, and is not compacted.
 */
let worked = false

/** Whether the run last read holds for a question Claude asked the user (`ask_user`), and which. */
let asked = false
let heldId: string | undefined

/** Remember the run an answer describes, and show it. */
export async function track($: EngineInterface, answer: Answer): Promise<void> {
  const run = answer.run as RunSummary | null | undefined
  if (run === undefined) return
  roots = run !== null && (run.status === 'active' || run.status === 'paused') ? run.roots.map(root => root.path) : null
  asked = typeof run?.asked_user === 'string'
  heldId = asked ? (run?.asked_user_id ?? '') : undefined
  // What the person sees must never stop the loop. The save drawn is the one the engine read,
  // never a stat taken after, and only once it is drawn: a newer save in between, or a draw that
  // failed, still reads as unseen (`refreshIfChanged`).
  try {
    await showRun($, run)
    seenStamp = run?.state_stamp ?? ''
  } catch {
    seenStamp = undefined
  }
}

/**
 * Whether an active run lives here, asking the engine only when a state file exists: `'yes'`,
 * `'no'`, or `'unknown'` when the engine could not say (its answer's `error`).
 */
async function runHere($: EngineInterface): Promise<'yes' | 'no' | { unknown: string }> {
  if (roots !== null) return 'yes'
  const file = `${session.dir}/.arl/state.json`
  if (session.dir === '' || !(await $.fs.exists(file))) return 'no'
  // A stopped or complete run leaves its state behind: the engine is asked again only once that
  // state has changed, not at every write and every turn's end.
  const mtime = (await $.fs.stat(file).catch(() => undefined))?.mtimeMs
  if (mtime !== undefined && mtime === closedAt) return 'no'
  const status = await engine($, session.dir, ['status'])
  if (!status.ok) return { unknown: status.error ?? 'the engine could not read the run' }
  await track($, status)
  closedAt = roots === null ? mtime : undefined
  return roots !== null ? 'yes' : 'no'
}

async function hasRun($: EngineInterface): Promise<boolean> {
  return (await runHere($)) === 'yes'
}

/** Which save of the state file the run shown was read from; `undefined` before any. */
let seenStamp: string | undefined

/**
 * Draw the run again when its state file is not the save last drawn: an engine command the mod
 * did not run (another session, the person's own shell) changed it. One stat when it did not.
 */
export async function refreshIfChanged($: EngineInterface): Promise<void> {
  if (session.dir === '') return
  const file = `${session.dir}/.arl/state.json`
  const stat = await $.fs.stat(file).catch(() => undefined)
  if (stat === undefined) {
    // Gone (deleted, moved): no run here now. A stat that failed otherwise says nothing.
    if (seenStamp !== '' && (await $.fs.exists(file).catch(() => true)) === false) await track($, { ok: true, run: null })
    return
  }
  if (`${Math.floor(stat.mtimeMs)}:${stat.size}` === seenStamp) return
  // Without the lock and on a short deadline: a command holding the lock (a review, another
  // session) never holds up the turn this runs before.
  await track($, await engine($, session.dir, ['status', '--peek'], '', PEEK_TIMEOUT_MS))
}

/** How long drawing a run changed elsewhere may hold up a turn. */
const PEEK_TIMEOUT_MS = 10_000

/** Run an engine command for this session's launch directory, and track the run it answers. */
export async function run($: EngineInterface, args: readonly string[], stdin = ''): Promise<Answer> {
  const answer = await engine($, session.dir, args, stdin)
  await track($, answer)
  return answer
}

/** `run`, for a command that runs a reviewer and may outlast ten minutes. */
async function runStream($: EngineInterface, args: readonly string[], input = ''): Promise<Answer> {
  const answer = await engineStream($, session.dir, args, input)
  await track($, answer)
  return answer
}

export function refused(answer: Answer): string {
  return `Refused (${answer.code ?? 'error'}): ${answer.error ?? 'no reason given'}`
}

// --------------------------------------------------------------------------
// When the loop needs the user
// --------------------------------------------------------------------------

const QUESTIONS: Record<string, string> = {
  stall: 'The review keeps raising the same findings. How should the loop go on?',
  failures: 'The reviewer keeps failing. How should the loop go on?',
  'needs-human': 'The reviewer asked for your judgement. How should the loop go on?',
  oversized: 'A file is too large to review. How should the loop go on?',
  model: "The reviewer's model cannot be used. How should the loop go on?",
}

/** The `/arl-model` setting a model wait offers: a model other than the refused one. */
export type ModelSwitch = { which: string; word: string }

/** The answer that makes `waiting`'s switch, or `undefined` when it offers none. */
export function switchLabel(waiting: Waiting): string | undefined {
  const offered = waiting.switch
  if (waiting.kind !== 'model' || offered === undefined) return undefined
  return offered.word === 'default' ? USE_DEFAULT_MODEL : useModel(offered.word)
}

/** What the user may answer to each wait. */
function optionsFor(waiting: Waiting): string[] {
  if (waiting.kind === 'oversized') return [KEEP_GOING, STOP]
  const switched = switchLabel(waiting)
  return [...(switched === undefined ? [] : [switched]), ACCEPT, KEEP_GOING, STOP]
}

type Waiting = { kind: string; detail?: string; switch?: ModelSwitch }

/**
 * The run waits for the user (`waiting`): ask them, act on their choice, and answer what Claude is
 * told. Headless, or with no clear answer, Claude is told to stop and hand over.
 */
export async function decide($: EngineInterface, waiting: Waiting): Promise<string> {
  const detail = waiting.detail ?? ''
  const choices =
    waiting.kind === 'oversized'
      ? 'whether to keep going once the file is removed or ignored, or to stop the run'
      : waiting.kind === 'model'
        ? 'which model reviews instead (/arl-model, as offered above), whether to accept this stage as it stands, or to stop the run'
        : 'whether to accept this stage as it stands, keep going, or stop the run'
  const handOver = `\n\nThe run now waits for the user (${waiting.kind}). Stop working on the plan and tell the user what happened${detail ? `: ${detail}` : '.'} They decide ${choices}.`
  if (!session.isInteractive) return handOver
  const options = optionsFor(waiting)
  void $.ui.notify(`adversarial-review-loop needs you: ${QUESTIONS[waiting.kind] ?? waiting.kind}`).catch(() => undefined)
  // Dismissed, or "Chat about this": no decision.
  const choice = await $.ui
    .ask(`${QUESTIONS[waiting.kind] ?? 'The review loop needs you. How should it go on?'}${detail ? `\n\n${detail}` : ''}`, options)
    .catch(() => '')
  if (choice === ACCEPT) {
    const accepted = await run($, ['accept'])
    if (!accepted.ok) return `\n\nThe user chose to accept, but accepting failed: ${accepted.error ?? ''}${handOver}`
    worked = false
    // The engine's word on the rest of the turn when it has one: stop when paused, end the turn
    // for the compaction under auto_compact.
    if (typeof accepted.next === 'string' && accepted.next.trim() !== '') return `\n\nThe user accepted this stage as it stands. ${accepted.next.trim()}`
    const after = accepted.run as RunSummary | undefined
    const next =
      after?.stage === 'done'
        ? '. The run is complete.'
        : after?.status === 'paused'
          ? ', then stop: the user paused the run, and nothing more is done until they resume it with /arl-resume.'
          : after?.stage === 'final'
            ? ', then call review for the final review.'
            : ', then go on with the next phase.'
    const repos = typeof accepted.repositories === 'string' ? accepted.repositories : ''
    return `\n\nThe user accepted this stage as it stands. Commit each changed git repository by its own conventions${repos}${next}`
  }
  const switched = switchLabel(waiting)
  if (switched !== undefined && choice === switched && waiting.switch !== undefined) {
    // The model the engine offered, for the rounds the refused one ran: that ends the wait.
    const { which, word } = waiting.switch
    const chosen = await run($, ['model', 'set', which, word])
    if (!chosen.ok) return `\n\nThe user chose the ${word} reviewer model, but setting it failed: ${chosen.error ?? ''}${handOver}`
    return `\n\nThe user switched this run's ${which}-round reviewer to the ${word} model: call review again.`
  }
  if (choice === KEEP_GOING) {
    // Resuming clears the decision and would also undo a pause the user set: keep that.
    const paused = (await run($, ['status'])).run as RunSummary | null | undefined
    const resumed = await run($, ['resume', '--session', session.id])
    if (!resumed.ok) return `\n\nThe user chose to keep going, but resuming failed: ${resumed.error ?? ''}${handOver}`
    if (paused?.status === 'paused') await run($, ['pause'])
    return waiting.kind === 'oversized'
      ? '\n\nThe user wants you to keep going: remove the oversized file, or ignore it in its root, then call review again.'
      : waiting.kind === 'failures' || waiting.kind === 'model'
        ? '\n\nThe user wants you to keep going: call review again.'
        : '\n\nThe user wants you to keep going: address the findings, then call review again.'
  }
  if (choice === STOP) {
    await run($, ['stop'])
    return '\n\nThe user stopped the run. Stop working on the plan.'
  }
  return handOver
}

/** When a refusal left the run waiting for the user, put it to them; else nothing. */
async function waitingDecision($: EngineInterface): Promise<string> {
  const status = await run($, ['status'])
  const waiting = (status.run as RunSummary | null | undefined)?.waiting
  return waiting ? decide($, waiting) : ''
}

/** What became of one root the baseline question was about. */
export type Outcome = 'chosen' | 'removed' | 'unchosen'

/**
 * What asking for the missing baselines came to: each root asked about (or removed with one)
 * by alias, the roots removed, and whether every remaining root is known to have a baseline. A
 * status the engine could not answer leaves it unsettled: nothing is known to be chosen.
 */
export type Baselines = { settled: boolean; removed: string[]; outcomes: Map<string, Outcome> }

/** What Claude is told about roots the user removed from the baseline question. */
export function removedNote(removed: readonly string[]): string {
  if (removed.length === 0) return ''
  return `The user removed root${removed.length === 1 ? '' : 's'} ${removed.join(', ')} from the run: nothing in ${removed.length === 1 ? 'it' : 'them'} is reviewed. Don't change ${removed.length === 1 ? 'it' : 'them'} for the plan.\n\n`
}

/** Why the engine offers a commit as a baseline (`workspace._candidates`), as the dialog says it. */
const WHY: Record<string, string> = {
  checkout: "after the clone's checkout; a guess",
  clone: 'as cloned',
  worktree: 'where the worktree was made',
  start: 'when the run started',
  suggested: "Claude's suggestion",
}

/** The most options `$.ui.ask` takes. */
const ASK_OPTIONS = 4

/** How many typed answers one root's baseline question refuses before it gives up. */
const MAX_TYPED_TRIES = 3

const EVERYTHING_NEW = 'Everything here is new'
const CURRENT_CONTENT = 'The current content is the baseline'

/** What one answer to the baseline question chose; `undefined` for an answer that chose nothing. */
export type BaselineChoice =
  | { kind: 'commit'; commit: string; typed?: true }
  | { kind: 'empty' }
  | { kind: 'current' }
  | { kind: 'remove' }
  | { kind: 'not-git'; text: string }
  | undefined

/**
 * The baseline question for one root: its text, its options, and what an answer chose. The
 * dialog takes at most four options, so the commits offered come first, then Remove, then the
 * current content and "everything new" as room allows. What does not fit can still be typed:
 * `current` and `empty`, which the question names when they are left out. On a git root, any
 * other text typed is a commit, passed on as typed for the engine to resolve or refuse.
 */
export function baselineQuestion(root: RunView['roots'][number], remove: string): { question: string; options: string[]; choose: (answer: string) => BaselineChoice } {
  const commits = new Map<string, string>()
  // Claude's suggestion first; a commit offered twice is listed once, under its first reason.
  const offers = [...(root.suggested ? [{ commit: root.suggested, why: 'suggested' }] : []), ...(root.candidates ?? [])]
  for (const offered of offers) {
    if (!offered.commit || [...commits.values()].includes(offered.commit)) continue
    commits.set(`Changes since ${offered.commit.slice(0, 12)} (${WHY[offered.why] ?? offered.why})`, offered.commit)
  }
  const tail = remove ? [remove] : []
  const room = ASK_OPTIONS - tail.length
  const shownCommits = [...commits.keys()].slice(0, room)
  // "Everything new" gives way first: on a root with commits to offer it is the least likely.
  const left = room - shownCommits.length
  const shownFixed = left >= 2 ? [EVERYTHING_NEW, CURRENT_CONTENT] : left === 1 ? [CURRENT_CONTENT] : []
  const options = [...shownCommits, ...shownFixed, ...tail]
  const git = root.kind === 'git'
  const typed = [
    ...(git ? ['a commit to compare against'] : []),
    ...(shownFixed.includes(CURRENT_CONTENT) ? [] : ["'current' for its current content"]),
    ...(shownFixed.includes(EVERYTHING_NEW) ? [] : ["'empty' for everything new"]),
  ]
  const question =
    `Root ${root.alias} (${root.path}) joined the run after it changed. What should its review compare against?` +
    (typed.length > 0 ? ` Or type ${typed.join(', or ')}.` : '')
  const choose = (answer: string): BaselineChoice => {
    const commit = commits.get(answer)
    if (commit !== undefined && shownCommits.includes(answer)) return { kind: 'commit', commit }
    if (answer === CURRENT_CONTENT) return { kind: 'current' }
    if (answer === EVERYTHING_NEW) return { kind: 'empty' }
    if (remove && answer === remove) return { kind: 'remove' }
    const word = answer.trim().toLowerCase()
    if (word === 'current') return { kind: 'current' }
    if (word === 'empty') return { kind: 'empty' }
    const text = answer.trim()
    if (text === '') return undefined
    return git ? { kind: 'commit', commit: text, typed: true } : { kind: 'not-git', text }
  }
  return { question, options, choose }
}

/**
 * Ask the user for the baseline of each root that has none, or to remove it: a scratch folder
 * registered by mistake, or the clone found in it, is not the plan's work. Removal takes the
 * outermost root holding it with every root inside, in one engine call that checks the set is
 * still the one shown. The roots are read again after each answer, so a root just removed is
 * never asked about.
 */
export async function chooseBaselines($: EngineInterface): Promise<Baselines> {
  const removed: string[] = []
  const outcomes = new Map<string, Outcome>()
  const done = (settled: boolean): Baselines => ({ settled, removed, outcomes })
  // Roots whose removal met a changed set, and were asked again once.
  const retried = new Set<string>()
  // How many typed answers each root's question refused: a person who keeps mistyping is asked
  // again, but not forever.
  const refusedTyped = new Map<string, number>()
  // Roots an answer found gone (another session removed them), and asked about again once.
  const vanished = new Set<string>()
  // The run the questions are about: outcomes are kept by alias, and aliases repeat across runs.
  let runId: string | undefined
  for (;;) {
    const status = await run($, ['status'])
    const summary = status.run as RunSummary | null | undefined
    if (!status.ok || summary == null) return done(false)
    runId ??= summary.run_id
    if (summary.run_id !== runId) {
      $.ui.log(`The run changed while its baselines were asked (now ${summary.run_id}): nothing more is asked.`)
      return done(false)
    }
    // A root whose baseline the engine took is not asked again, whatever a stale status says.
    const unknown = summary.roots.filter(root => root.baseline === 'unknown' && outcomes.get(root.alias) !== 'chosen')
    const root = unknown[0]
    if (root === undefined) return done(true)
    if (!session.isInteractive) return done(false)
    const roots = summary.roots
    // The outermost root holding it (itself when none does): removing a root leaves nothing of it
    // inside another, so the container goes with it, and every root it holds.
    const top = roots.filter(other => within(root.path, other.path)).sort((a, b) => a.path.length - b.path.length)[0] ?? root
    const going = roots.filter(other => within(other.path, top.path)).map(other => other.alias)
    // A root inside that has a baseline is said: someone chose to review it.
    const kept = roots.filter(other => going.includes(other.alias) && other.alias !== top.alias && other.baseline === 'set').map(other => other.alias)
    const keptNote = kept.length === 0 ? '' : `; ${kept.join(', ')} already ${kept.length === 1 ? 'has' : 'have'} a baseline`
    const remove = going.length < roots.length ? `Remove ${going.join(', ')} (not the plan's work${keptNote})` : ''
    const { question, options, choose } = baselineQuestion(root, remove)
    const answered = await $.ui.ask(question, options).catch((error: unknown) => {
      $.ui.log(`Could not ask for the baseline of root ${root.alias} (${String(error)}).`)
      return ''
    })
    const choice = choose(answered)
    if (choice?.kind === 'not-git') {
      const tries = (refusedTyped.get(root.alias) ?? 0) + 1
      refusedTyped.set(root.alias, tries)
      $.ui.log(`Root ${root.alias} is a folder, not a git repository: type a commit only for a git repository.`)
      if (tries < MAX_TYPED_TRIES) continue
      outcomes.set(root.alias, 'unchosen')
      return done(false)
    }
    if (choice?.kind === 'remove') {
      // The baselines as shown too: one set meanwhile, a nested clone's say, may be wanted now.
      const shown = roots.filter(other => going.includes(other.alias)).map(other => `${other.alias}=${other.baseline}`)
      const answer = await run($, ['root-remove', top.alias, '--with-nested', '--expect', going.join(','), '--expect-baselines', shown.join(','), '--run', summary.run_id])
      if (answer.ok) {
        const gone = Array.isArray(answer.removed) ? answer.removed.map(String) : going
        removed.push(...gone)
        for (const alias of gone) outcomes.set(alias, 'removed')
        continue
      }
      // A root joined or left, or a baseline was set, while the question was open: say what
      // changed, then ask again, once, with the roots as they are now.
      if (answer.code === 'removal-changed' && !retried.has(root.alias)) {
        retried.add(root.alias)
        $.ui.log(`Nothing was removed: ${answer.error ?? 'the roots changed while you were asked'}. Asking again.`)
        continue
      }
      // Gone already: removed by another session. Read the roots again.
      if (answer.code === 'unknown-root' && !vanished.has(root.alias)) {
        vanished.add(root.alias)
        continue
      }
      $.ui.log(`Could not remove ${going.join(', ')}: ${answer.error ?? answer.code ?? 'no reason given'}`)
      outcomes.set(root.alias, 'unchosen')
      return done(false)
    }
    const args =
      choice?.kind === 'commit'
        ? // One argument, so typed text is never read as an option.
          ['root-baseline', root.alias, `--commit=${choice.commit}`]
        : choice?.kind === 'empty'
          ? ['root-baseline', root.alias, '--empty']
          : choice?.kind === 'current'
            ? ['root-baseline', root.alias, '--current']
            : undefined
    // Chosen for the run the question showed: another session may have replaced it meanwhile.
    if (args === undefined) {
      outcomes.set(root.alias, 'unchosen')
      return done(false)
    }
    args.push('--run', summary.run_id)
    const set = await run($, args)
    if (!set.ok && choice?.kind === 'commit' && choice.typed === true && set.code === 'bad-commit') {
      const tries = (refusedTyped.get(root.alias) ?? 0) + 1
      refusedTyped.set(root.alias, tries)
      $.ui.log(`Not a commit in ${root.alias}: ${set.error ?? choice.commit}`)
      if (tries < MAX_TYPED_TRIES) continue
    }
    // Set meanwhile, by another session or by hand: chosen, not this question's to answer.
    if (!set.ok && set.code === 'baseline-set') {
      outcomes.set(root.alias, 'chosen')
      continue
    }
    // Removed meanwhile by another session: nothing left to choose for it. Read the roots again.
    if (!set.ok && set.code === 'unknown-root' && !vanished.has(root.alias)) {
      vanished.add(root.alias)
      continue
    }
    if (!set.ok) {
      outcomes.set(root.alias, 'unchosen')
      return done(false)
    }
    if (typeof set.note === 'string' && set.note !== '') $.ui.log(set.note)
    outcomes.set(root.alias, 'chosen')
  }
}

// --------------------------------------------------------------------------
// The tools
// --------------------------------------------------------------------------

export async function setPhases($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  const args = ['set-phases', ...(input.replan === true ? ['--replan'] : [])]
  const answer = await run($, args, JSON.stringify(input.phases ?? null))
  if (!answer.ok) return refused(answer)
  const summary = answer.run as RunSummary & { phases: string[]; phases_revision: number; phase: number }
  return `Phases recorded (revision ${summary.phases_revision}): ${summary.phases.map((phase, index) => `${index + 1}. ${phase}`).join('; ')}. ${summary.stage === 'final' ? 'Every phase is approved: call review for the final review.' : `Implement phase ${summary.phase}, then call review.`}`
}

/** `ask_user`: hold the loop until the person answers Claude's question. */
export async function askUser($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  const question = typeof input.question === 'string' ? input.question.trim() : ''
  if (question === '') return 'ask_user needs the question, in a few words.'
  const answer = await hold($, question)
  if (!answer.ok) return refused(answer)
  return "The loop holds until the user answers. End your turn now with your questions to them; do not go on with the plan in this turn. Their reply releases the hold: a later turn you end on another question needs ask_user again."
}

/**
 * Record `question` as the one the run holds for, and tell the person. With `keep`, a question
 * the run already holds stays: the engine decides under its lock, not on what this session read.
 */
async function hold($: EngineInterface, question: string, keep = false): Promise<Answer> {
  const answer = await run($, ['ask-user', `--question=${question}`, ...(keep ? ['--keep'] : [])])
  if (!answer.ok || answer.held === false) return answer
  // The new question replaces the held one: an answer still owed to that one has nothing to do.
  unacknowledged = false
  owedFor = undefined
  void $.ui.notify(`adversarial-review-loop: Claude asks you: ${question}`).catch(() => undefined)
  return answer
}

/** How much of a question the run keeps and the band shows. */
const MAX_QUESTION = 200

/** What may close a sentence after its mark: emphasis, a bracket, a quote, a code span's tick. */
const CLOSERS = '[*_)"\'”’»\x60]*'

/** A sentence that asks: it ends on a question mark (or ?! and ??), before what may close it. */
const ASKS = new RegExp('[?？][!?？]*' + CLOSERS + '$')

/** One sentence of the answer: its offsets, whether it is in a list item, and which block holds it. */
type Sentence = { start: number; end: number; item: boolean; block: number }

/** A line that starts a list item. */
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/

/** A sentence ends at its mark only before a space or the end: 4.2.1, foo.ts and a URL end none. */
const SENTENCE = new RegExp('\\S[\\s\\S]*?(?:[.!?？]' + CLOSERS + '(?=\\s|$)|(?=\\s*$))', 'g')

/** A code span's tick. */
const TICK = '\x60'
/** A code span: a run of ticks, its text, and a run of as many, on one line. */
const SPAN = new RegExp('(?<!' + TICK + ')(' + TICK + '+)(?!' + TICK + ')([^\\n]*?[^' + TICK + '\\n])\\1(?!' + TICK + ')', 'g')

/** A quoted span: double quotes, curly single quotes, or straight ones that are no apostrophe. */
const QUOTED = /"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu

/** A line that opens or closes a fenced code block: its marker run, and what follows it. */
const FENCE = /^[ \t]*(\x60{3,}|~{3,})(.*)$/

/** How far a line is indented, a tab counting as four. */
function indentOf(line: string): number {
  return (/^[ \t]*/.exec(line)?.[0] ?? '').replace(/\t/g, '    ').length
}

/** A line indented as code: four spaces or a tab. */
const INDENTED = /^(?: {4}|\t)/

/** A blockquote line: what Claude quotes, not what it asks. */
const QUOTE_LINE = /^ {0,3}>/

/**
 * The answer with what is not Claude's own prose blanked, each character kept in place so offsets
 * still point into the answer: fenced code blocks (closed only by a fence of the same marker, at
 * least as long, with nothing after it), indented code blocks and blockquotes become spaces, a
 * code span keeps its ticks and a question mark that ends it, a double-quoted span keeps only its
 * quotes. An indented line is code only after a blank line and outside a list, whose indented
 * lines are its items' own text.
 */
function masked(answer: string): string {
  const blank = (line: string): string => ' '.repeat(line.length)
  let open: string | undefined
  let openIndent = 0
  let openedInList = false
  let code = false
  let inList = false
  let afterBlank = true
  const lines = answer.split('\n').map(line => {
    const empty = line.trim() === ''
    const wasBlank = afterBlank
    afterBlank = empty
    if (open !== undefined) {
      const fence = FENCE.exec(line)
      const closes = fence?.[1] !== undefined && fence[1][0] === open[0] && fence[1].length >= open.length && fence[2]?.trim() === ''
      // Indented four past what holds the block (the answer, or a list item), a fence line is the
      // block's own text.
      if (closes && indentOf(line) <= (openedInList ? openIndent : 0) + 3) open = undefined
      return blank(line)
    }
    if (code && (empty || INDENTED.test(line))) return blank(line)
    code = false
    if (!inList && wasBlank && !empty && INDENTED.test(line)) {
      code = true
      return blank(line)
    }
    const fence = FENCE.exec(line)
    // A backtick fence's info string has no backtick; a tilde fence's may. Outside a list, one
    // indented four or more continues a paragraph instead.
    if (fence?.[1] !== undefined && !(fence[1][0] === TICK && fence[2]?.includes(TICK)) && (inList || indentOf(line) <= 3)) {
      open = fence[1]
      openIndent = indentOf(line)
      openedInList = inList
      return blank(line)
    }
    if (LIST_ITEM.test(line)) inList = true
    else if (!empty && !/^\s/.test(line)) inList = false
    return QUOTE_LINE.test(line) ? blank(line) : line
  })
  return lines
    .join('\n')
    .replace(SPAN, (_, ticks: string, body: string) => {
      const asks = /[?？]*$/.exec(body)?.[0] ?? ''
      return ticks + 'x'.repeat(body.length - asks.length) + asks + ticks
    })
    .replace(QUOTED, quoted => quoted[0] + 'x'.repeat(quoted.length - 2) + quoted.slice(-1))
}

/** The sentences of a masked answer, in order: each list item is a block of its own. */
function sentences(text: string): Sentence[] {
  const found: Sentence[] = []
  let count = 0
  for (const paragraph of text.matchAll(/\S[\s\S]*?(?=\n[ \t]*\n|\s*$)/g)) {
    // A paragraph's blocks: each list item, and the prose between them.
    const blocks: { start: number; end: number; item: boolean }[] = []
    let at = paragraph.index
    for (const line of paragraph[0].split('\n')) {
      const item = LIST_ITEM.test(line)
      const last = blocks.at(-1)
      if (last === undefined || item) blocks.push({ start: at, end: at + line.length, item })
      else last.end = at + line.length
      at += line.length + 1
    }
    for (const block of blocks) {
      count++
      for (const sentence of text.slice(block.start, block.end).matchAll(SENTENCE)) {
        const start = block.start + sentence.index
        if (sentence[0] !== '') found.push({ start, end: start + sentence[0].length, item: block.item, block: count })
      }
    }
  }
  return found
}

/** A question put to the person: what Claude should do, or which they choose. */
const ADDRESSED =
  /^\W*(?:shall|should)\b|\b(?:shall|should|can|could|may|must|would|will|do)\s+(?:i|we)\b|\b(?:do|does|would|could|can|will|did|are)\s+you\b|\byou(?:'d| want| prefer)\b|\bwant me\b|\b(?:for|to|with) you\b|\blet's\b|\b(?:ok|okay|fine|alright|proceed|go ahead|go on|prefer|your call|or)\b/i

/** A question followed by a list of options asks the person to choose when it names a choice. */
const CHOICE = /\b(?:which|or|prefer|choose|pick)\b/i

/**
 * A sentence that answers the question before it: Claude asked itself. Only a bare answer ("No,
 * all tests pass."), never "No rush" or an option the person may pick ("- Yes: keep it").
 */
const ANSWERED = /^\W*(?:(?:yes|no|nope|not really)[,.:;!—–-]|because\b)/i

/** A sentence whose question mark ends a code span (Rust's `?`, TypeScript's `name?`): asks only when put to the person. */
const CODE_ASKS = new RegExp('[?？]+' + TICK + '+[*_)"\'”’»]*$')

/** How many closing sentences, and how many sentences in all, may follow a question to the person. */
const MAX_CLOSERS = 2
/** How much of the end of an answer is read for its question. */
const MAX_SCANNED = 8_000
const MAX_TAIL = 20

/**
 * The question a turn's answer ends on, or undefined, as Claude wrote it. Outside code and quotes,
 * either the answer's last sentence asks, or a question put to the person comes shortly before
 * the end: followed only by its options (a list) and at most two closing sentences ("Shall I go
 * ahead? Step 3 changes main, so I'm asking first.", or "Which do you prefer?" then "Let me know
 * and I will continue."). A question Claude answers itself ("Did I break anything? No, all tests
 * pass.") or one not put to the person ("Why did round 1 block? The fixture leaked.") holds
 * nothing unless it is the very last sentence.
 */
export function trailingQuestion(whole: string): string | undefined {
  // Masked whole, so a fence opened before the end is still known; only the end is split into
  // sentences, since only the end matters and a long answer's start would only cost time.
  const cut = Math.max(0, whole.length - MAX_SCANNED)
  const answer = whole.slice(cut)
  const text = masked(whole).slice(cut)
  const all = sentences(text)
  const said = (sentence: Sentence): string => text.slice(sentence.start, sentence.end)
  const asks = (sentence: Sentence): boolean => {
    const words = said(sentence)
    return ASKS.test(words) && (!CODE_ASKS.test(words) || ADDRESSED.test(words))
  }
  let question = all.at(-1)
  if (question !== undefined && !asks(question)) {
    question = undefined
    let closers = 0
    for (let at = all.length - 2; at >= 0 && at >= all.length - 1 - MAX_TAIL; at--) {
      const after = all[at + 1]
      const sentence = all[at]
      if (after === undefined || sentence === undefined) break
      if (!after.item && ++closers > MAX_CLOSERS) break
      const words = said(sentence)
      if (!asks(sentence) || (!after.item && ANSWERED.test(said(after)))) continue
      // A list item that is a question and ends its item is one of the person's questions.
      const listed = sentence.item && after.block !== sentence.block
      if (sentence.item && !listed) continue
      if (listed || ADDRESSED.test(words) || (after.item && CHOICE.test(words))) {
        question = sentence
        break
      }
    }
  }
  if (question === undefined) return undefined
  const shown = answer
    .slice(question.start, question.end)
    .replace(/^[\s>*_#-]*(?:\d+[.)]\s*)?/, '')
    .replace(/[*_]+$/, '')
    .replace(/\*\*|__/g, '')
    .trim()
  if (shown.replace(/[?？!\x60]/g, '') === '') return undefined
  return shown.length > MAX_QUESTION ? shown.slice(0, MAX_QUESTION - 1) + '…' : shown
}

/**
 * At the end of a main turn: one that ended on a question to the person holds the run on it, as
 * `ask_user` would have. Claude forgets the tool most often on a follow-up, once the person's
 * reply released its first question, and the loop's prompt then answered in their place. Answers
 * whether the turn ended on a question: then the run is not continued, even when the hold could
 * not be recorded, since continuing would answer it.
 */
export async function holdOnQuestion($: EngineInterface, answer: string): Promise<boolean> {
  const question = trailingQuestion(answer)
  if (question === undefined) return false
  try {
    if (!(await hasRun($))) return true
    // A question the run already holds (ask_user in this turn, say) stays as Claude worded it.
    const held = await hold($, question, true)
    if (!held.ok) $.ui.log(`Claude's turn ended on a question, but the run could not hold for it (${held.error ?? held.code ?? 'refused'}): the loop waits for your reply.`)
  } catch (error) {
    $.ui.log(`Claude's turn ended on a question, but the run could not hold for it (${String(error)}): the loop waits for your reply.`)
  }
  return true
}

/**
 * Whether the person answered but the engine did not take it (it failed, or threw): tried again
 * at the next turn's start and end, so a failed acknowledgement never leaves the loop held.
 */
let unacknowledged = false

/** The hold an acknowledgement still owed answers. */
let owedFor: string | undefined

/**
 * Messages the person typed while a turn ran, not yet read by a turn of their own, each with the
 * hold they saw when they typed it (`undefined`: none).
 */
const queued: { text: string; holdId: string | undefined }[] = []

/** How many messages typed during a turn are kept: the few that follow the turn are what matter. */
const MAX_QUEUED = 8

/**
 * The session the person's pending answers (queued messages, an owed acknowledgement) belong to.
 * Measured (STEP0 I2): `/clear` starts a new session id and fires no `session.start`, so the id
 * is read each time, never cached; a reload keeps the id, and with it what is still owed.
 */
let answersIn = ''

/** Drop the pending answers of another session: `/clear` made a new one, which read none of them. */
async function sameSession($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  if (answersIn !== '' && id !== answersIn) {
    queued.length = 0
    unacknowledged = false
    owedFor = undefined
  }
  answersIn = id
}

/** The hold the person sees now, drawn before anything is read again; `undefined`: none. */
function seen(): string | undefined {
  return asked ? heldId : undefined
}

/**
 * Tell the engine the person answered `target`: on a reply, the hold they saw when they wrote; on
 * a retry, the one the failed reply was to. Never one another session or a later `ask_user` asked
 * since, even in the same words: the engine leaves another hold as it is. Remember a failure.
 */
async function acknowledge($: EngineInterface, target: string | undefined): Promise<void> {
  try {
    await refreshIfChanged($)
    if (target === undefined || !asked) {
      unacknowledged = false
      owedFor = undefined
      return
    }
    unacknowledged = !(await run($, ['answered', `--hold-id=${target}`])).ok
  } catch {
    unacknowledged = true
  }
  owedFor = unacknowledged ? target : undefined
}

/**
 * The person sent Claude a message while the session was idle: a question it held the loop on is
 * answered, so the end of this turn may continue the run. The engine is asked only when the run
 * last read holds, after drawing again a state another session changed.
 */
export async function answered($: EngineInterface): Promise<void> {
  if (session.dir === '') return
  await sameSession($)
  await acknowledge($, seen())
}

/** Before a turn's end continues the run: an answer this session owes the engine, tried again. */
export async function retryAnswered($: EngineInterface): Promise<void> {
  if (session.dir === '') return
  await sameSession($)
  if (unacknowledged) await acknowledge($, owedFor)
}

/**
 * The person typed `text` while Claude's turn ran: it answers once a turn starts on it, or once the
 * engine delivers it into the running turn. Kept only while a run is here, with the hold they saw,
 * and only the latest few.
 */
export async function answerAtNextTurn($: EngineInterface, text: string): Promise<void> {
  if (!(await hasRun($))) return
  await sameSession($)
  queued.push({ text, holdId: seen() })
  if (queued.length > MAX_QUEUED) queued.splice(0, queued.length - MAX_QUEUED)
}

/**
 * A main turn starts on `text`: when it is exactly a message the person typed during an earlier
 * turn of this session, Claude reads it now, so a question it held the loop on is answered. Any
 * other turn (a notification, the loop's own prompt) answers nothing, but retries what this
 * session owes. A message the engine delivered into the running turn instead starts no turn of its
 * own: `answerDelivered` answers for it.
 */
export async function answerQueued($: EngineInterface, text: string): Promise<void> {
  if (session.dir === '') return
  await sameSession($)
  // The whole message, never a part: a notification that happens to contain a short reply ("1")
  // did not read it.
  const at = queued.findIndex(message => message.text === text)
  if (at >= 0) queued.splice(at, 1)
  // Claude reads it only now, after whatever it asked in the turn the person typed over.
  if (at >= 0) await acknowledge($, seen())
  else if (unacknowledged) await acknowledge($, owedFor)
}

/**
 * The engine delivered a message the person typed during a turn into that turn, as a
 * `queued_command` row, instead of starting a turn on it (tests/STEP0.md, N1): Claude reads it now,
 * so the question they saw when they typed it is answered; never one Claude asked since, which it
 * asked before reading the message. `text` is the row as the model reads it: the message is taken
 * out of the engine's framing (`deliveredMessage`) and must be a queued one exactly, never one the
 * row merely contains, and only that one is retired. A row whose framing is not the measured one,
 * or whose message is not queued, answers nothing: the hold stays until the person's next message
 * or `/arl-resume`, the safe way to be wrong.
 */
export async function answerDelivered($: EngineInterface, text: string): Promise<void> {
  if (session.dir === '') return
  await sameSession($)
  const message = deliveredMessage(text)
  if (message === undefined) return
  const at = queued.findIndex(entry => entry.text === message)
  if (at < 0) return
  const [read] = queued.splice(at, 1)
  if (read !== undefined) await acknowledge($, read.holdId)
}

/** The line the engine's framing of a delivered message starts with (tests/STEP0.md, N1). */
const DELIVERED_LEAD = 'The user sent a new message while you were working:\n'

/** What the engine's framing says after the message. */
const DELIVERED_TAIL = '\n\nThis is how Claude Code surfaces messages the user sends mid-turn'

/**
 * The message a `queued_command` row delivers, as the person typed it: what lies between the
 * framing's lead and its tail, the last one, since the message may hold blank lines. `undefined`
 * when the row is not framed so: the framing is the engine's, and may change.
 */
export function deliveredMessage(text: string): string | undefined {
  const start = text.indexOf(DELIVERED_LEAD)
  if (start < 0) return undefined
  const from = start + DELIVERED_LEAD.length
  const end = text.lastIndexOf(DELIVERED_TAIL)
  return end < from ? undefined : text.slice(from, end)
}

export async function addRoot($: EngineInterface, input: Record<string, unknown>): Promise<string> {
  if (typeof input.path !== 'string' || input.path === '') return 'add_root needs a path.'
  const base = typeof input.base === 'string' ? input.base.trim() : ''
  // One argument, so a base is never read as an option.
  const answer = await run($, ['root-add', input.path, '--not-scratch', ...(base ? [`--base=${base}`] : [])])
  if (!answer.ok && answer.code === 'scratch') {
    return `${input.path} is a scratch directory (temporary or Claude Code's own), so it is not registered: everything in a root is reviewed. Do throwaway checks there unregistered. If it really holds the plan's work, ask the user to add it with /add-dir.`
  }
  if (!answer.ok) return refused(answer)
  // `root-add` answers no run summary: refresh the cached roots.
  const status = await run($, ['status'])
  // Named on purpose: a root a refused write left behind, or one a running write registered, is
  // the run's now, not taken back.
  if (typeof answer.alias === 'string') {
    named.add(answer.alias)
    retry.delete(answer.alias)
  }
  const alias = String(answer.alias)
  // A suggestion asks nothing now: the question covers every root without a baseline, so asking
  // here would put the others to the user before Claude could suggest theirs. Review asks.
  if (typeof answer.suggested === 'string') {
    const roots = (status.run as RunSummary | null | undefined)?.roots ?? []
    const others = roots.filter(root => root.alias !== alias && root.baseline === 'unknown' && root.kind === 'git' && !root.suggested)
    const rest =
      others.length > 0
        ? ` Roots ${others.map(root => root.alias).join(', ')} have no baseline and no suggestion either: call add_root with path and base for each one whose starting commit you know, then call review.`
        : ' Call review when the phase is done.'
    return `${answer.status === 'added' ? 'Registered root' : 'Root'} ${alias} has no baseline yet; the user is offered ${answer.suggested.slice(0, 12)} first as its baseline when review asks.${rest}`
  }
  // A base given asks nothing either way: say why it was not taken.
  if (base !== '') {
    if (answer.baseline !== 'unknown') {
      return `${answer.status === 'added' ? `Registered root ${alias}; its current content is the baseline` : `${input.path} is covered by root ${alias}, which already has a baseline`}, so the base you gave is not used.`
    }
    return `Root ${alias} has no baseline, but it is not a git repository, so the base you gave is not used: the user picks its baseline when review asks.`
  }
  if (answer.status !== 'added') {
    if (answer.baseline !== 'unknown') {
      return `${input.path} is already covered by root ${alias}. If its baseline is wrong (a review sees files that predate the run as new), only the user can fix it: ask them to run /arl-remove-root ${alias}, then call add_root again.`
    }
    // A root with no baseline yet reviews nothing: settle it now rather than at the next review.
    const chosen = await chooseBaselines($)
    const outcome = chosen.outcomes.get(alias)
    if (outcome === 'removed') return removedNote(chosen.removed).trim()
    if (outcome === 'chosen') return `${removedNote(chosen.removed)}${input.path} is covered by root ${alias}, whose baseline the user just chose.`
    return removedNote(chosen.removed) + `${input.path} is covered by root ${alias}, whose baseline is unknown: nothing in it can be reviewed until the user picks one. ${SUGGEST_BASE}`
  }
  if (answer.baseline !== 'unknown') return `Registered root ${alias}; its current content is the baseline.`
  const chosen = await chooseBaselines($)
  // This root's own outcome, never the run's: another root's question may have failed.
  const outcome = chosen.outcomes.get(alias)
  // Removed, never "registered": nothing in it is reviewed now.
  if (outcome === 'removed') return removedNote(chosen.removed).trim()
  if (outcome === 'chosen') return `${removedNote(chosen.removed)}Registered root ${alias} with the baseline the user chose.`
  return removedNote(chosen.removed) + `Registered root ${alias}, but it already holds changes, so its baseline is unknown and nothing in it can be reviewed until the user picks one. ${SUGGEST_BASE}`
}

/** What Claude is told it can do about a root whose baseline is unknown. */
const SUGGEST_BASE =
  'If you know the commit your work in it started from, call add_root with its path and that commit as base, for every such root, then call review: the user is offered each first. Otherwise tell the user.'

/** What a review round's runs cost so far, summed over the review and its repair. */
type Spent = { usage?: TurnUsage; durationMs?: number; requests?: number }

/** Reviewer usage as the engine's `--usage` reads it; `model` is the one that answered. */
export function usageArgs(spent: Spent): string[] {
  const { usage, durationMs, requests } = spent
  if (usage === undefined && durationMs === undefined && requests === undefined) return []
  return [
    '--usage',
    JSON.stringify({
      turns: requests,
      input_tokens: usage?.input_tokens,
      output_tokens: usage?.output_tokens,
      cache_read_tokens: usage?.cache_read_input_tokens,
      cache_creation_tokens: usage?.cache_creation_input_tokens,
      duration_ms: durationMs,
      model: usage?.model,
    }),
  ]
}

function sum(a: TurnUsage | undefined, b: TurnUsage | undefined): TurnUsage | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return {
    ...b,
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_input_tokens: a.cache_read_input_tokens + b.cache_read_input_tokens,
    cache_creation_input_tokens: a.cache_creation_input_tokens + b.cache_creation_input_tokens,
  }
}

/** A prepared review, as the engine answered `prepare`. */
type Prepared = Answer & {
  prompt_file: string
  bundle_dir: string
  roots: string[]
  answer_file: string
  /** The round's model: a Claude Code alias for the subagent (`opus`), never empty. */
  reviewer_model?: string
  timeout_sec?: number
}

/** Runs one reviewer: the subagent in the session, a stand-in in a test. */
export type Reviewer = (task: Task) => Promise<Ran>

async function ask(
  $: EngineInterface,
  reviewer: Reviewer,
  prepared: Prepared,
  step: { prompt_file: string },
  deadlineMs: number | undefined,
  description: string,
): Promise<Ran> {
  const cap = secondsLeft(deadlineMs)
  let prompt: string
  try {
    prompt = await $.fs.read(step.prompt_file)
  } catch (error) {
    return { ok: false, kind: 'operational', error: `the review prompt could not be read: ${String(error)}` }
  }
  return reviewer({
    prompt,
    description,
    model: prepared.reviewer_model ?? '',
    timeoutSec: Math.min(prepared.timeout_sec ?? 900, cap ?? Infinity),
    ...(deadlineMs === undefined ? {} : { deadlineMs, marginSec: RECORD_MARGIN_SEC, minSec: MIN_REVIEW_SEC, outOfTime: OUT_OF_TIME }),
    dirs: [prepared.bundle_dir, ...prepared.roots],
    bundle: prepared.bundle_dir,
  })
}

/** What Claude is told when the person interrupted a review: nothing was recorded. */
const INTERRUPTED = 'The review was interrupted, and nothing was recorded. Call review again when the user wants it.'

/** Run the subagent on a prepared review, through the one repair a malformed answer gets. */
async function reviewBySubagent($: EngineInterface, reviewer: Reviewer, prepared: Prepared, deadlineMs?: number): Promise<Answer> {
  const id = String(prepared.review_id)
  let step: { prompt_file: string; answer_file: string } = prepared
  const spent: Spent = {}
  let recorded: Answer = { ok: false, code: 'engine', error: 'no review ran' }
  for (const attempt of [1, 2]) {
    const left = secondsLeft(deadlineMs)
    // Too little left for a reviewer to read anything: a timeout now, recorded, rather than a cut.
    if (left !== undefined && left < MIN_REVIEW_SEC) {
      return run($, ['review', 'record', id, '--failed', 'transient', '--error', OUT_OF_TIME, ...usageArgs(spent)])
    }
    const ran = await ask($, reviewer, prepared, step, deadlineMs, `Review ${String(prepared.label)}, round ${String(prepared.round)}${attempt > 1 ? ' (repair)' : ''}`)
    spent.usage = sum(spent.usage, ran.usage)
    if (ran.durationMs !== undefined) spent.durationMs = (spent.durationMs ?? 0) + ran.durationMs
    if (ran.requests !== undefined) spent.requests = (spent.requests ?? 0) + ran.requests
    if (!ran.ok) {
      return run($, ['review', 'record', id, '--failed', ran.kind, '--error', ran.error, ...usageArgs(spent)])
    }
    try {
      await $.fs.write(step.answer_file, ran.answer)
    } catch (error) {
      return run($, ['review', 'record', id, '--failed', 'operational', '--error', `the answer could not be saved: ${String(error)}`, ...usageArgs(spent)])
    }
    recorded = await run($, ['review', 'record', id, '--answer', step.answer_file, ...usageArgs(spent)])
    if (recorded.status !== 'repair') return recorded
    step = recorded as Answer & { prompt_file: string; answer_file: string }
  }
  return recorded
}

async function prepareReview($: EngineInterface, input: Record<string, unknown>): Promise<Answer> {
  // The engine checks both: a disposition naming no finding of the previous round is refused,
  // and on a stage's first round, with no previous round, dispositions are ignored with a note.
  return run($, ['review', 'prepare', '--session', session.id], JSON.stringify({ verification: input.verification ?? [], dispositions: input.dispositions ?? [] }))
}

/**
 * How long a review called from a script may take, of the ten minutes Code Mode gives a call a
 * script waits on (tests/STEP0.md, M5 and M7): a reviewer still running at the cut is stopped with
 * nothing recorded, and Claude retries it for ever. Within this budget it ends as a timeout
 * instead, which is recorded and counts toward the failure budget.
 *
 * Best effort: the ten minutes run from the script's start, which the host does not expose, and
 * the clock here starts at the review call. Eight minutes leave two for whatever the script did
 * first (Claude often runs the checks in the same script); a script that spent longer is cut
 * before the timeout is recorded, as without the budget.
 */
export const SCRIPT_BUDGET_MS = 480_000
/** Kept back from a deadline for recording what the reviewer answered. */
const RECORD_MARGIN_SEC = 15
/** A reviewer given less than this could not review anything: the round fails at once instead. */
const MIN_REVIEW_SEC = 30
const OUT_OF_TIME =
  "the review ran out of time: Code Mode stops a tool call at ten minutes, so a review gets eight. Review in smaller phases, or turn Code Mode off for this run's long reviews"

/** Whether a tool call came from a script (Code Mode): its tool-use id says so (tests/STEP0.md, M2). */
export function fromScript(toolUseId: unknown): boolean {
  return typeof toolUseId === 'string' && toolUseId.startsWith('repl_')
}

/** Seconds left before `deadlineMs`, less what recording needs; `undefined` with no deadline. */
function secondsLeft(deadlineMs: number | undefined): number | undefined {
  return deadlineMs === undefined ? undefined : Math.floor((deadlineMs - Date.now()) / 1000) - RECORD_MARGIN_SEC
}

/** `deadlineMs`: when the call that asked for the review is cut (a call from a script); none otherwise. */
export async function review($: EngineInterface, input: Record<string, unknown>, signal?: AbortSignal, deadlineMs?: number): Promise<string> {
  return reviewWith($, input, task => runReviewer($, { ...task, signal }), signal, deadlineMs)
}

/** `signal` is the tool call's own: aborted when the person interrupts the review. */
export async function reviewWith($: EngineInterface, input: Record<string, unknown>, reviewer: Reviewer, signal?: AbortSignal, deadlineMs?: number): Promise<string> {
  let prepared = await prepareReview($, input)
  let note = ''
  if (!prepared.ok && prepared.code === 'baseline-unknown') {
    const chosen = await chooseBaselines($)
    note = removedNote(chosen.removed)
    if (!chosen.settled) return `${note}${refused(prepared)}\n\nStop: a root's baseline must be chosen before the review can run. ${SUGGEST_BASE}`
    prepared = await prepareReview($, input)
  }
  return note + (await reviewPrepared($, prepared, reviewer, signal, deadlineMs))
}

/** The review round of a ticket `review prepare` answered, or its refusal. */
async function reviewPrepared($: EngineInterface, prepared: Answer, reviewer: Reviewer, signal?: AbortSignal, deadlineMs?: number): Promise<string> {
  if (!prepared.ok) {
    // Whatever refused it (a stall, an oversized file, the failure budget a broken bundle spent),
    // a run that now waits for the user is put to them.
    return refused(prepared) + (await waitingDecision($))
  }
  if (prepared.status === 'skipped') {
    // An approval no reviewer gave (every change ignored) is still shown, and may complete the run.
    await announce($, prepared, String(prepared.message))
    return String(prepared.message)
  }
  let recorded: Answer
  await showActivity($, `reviewing ${String(prepared.label)}, round ${String(prepared.round)}`).catch(() => undefined)
  try {
    recorded =
      prepared.harness === 'subagent'
        ? await reviewBySubagent($, reviewer, prepared as Prepared, deadlineMs)
        : await runStream($, ['review', 'run-external', String(prepared.review_id), ...(deadlineMs === undefined ? [] : ['--deadline-sec', String(Math.max(0, Math.floor((deadlineMs - Date.now()) / 1000)))])])
    // An interrupt kills the external reviewer's engine, which then answers nothing readable. A
    // record that landed first stands, whatever the signal says.
    if (!recorded.ok && signal?.aborted) throw new Interrupted()
  } catch (error) {
    if (!(error instanceof Interrupted)) throw error
    // Retire the ticket, or the loop waits on a review no reviewer runs. Best effort: the
    // dispatch is ending, and a ticket left pending is abandoned by the next review.
    await run($, ['review', 'abandon', String(prepared.review_id)]).catch(() => undefined)
    return INTERRUPTED
  } finally {
    await showActivity($, '').catch(() => undefined)
  }
  if (!recorded.ok) return refused(recorded) + (await waitingDecision($))
  const message = String(recorded.message ?? '')
  await announce($, recorded, message)
  const waiting = (recorded.run as RunSummary | undefined)?.waiting
  return waiting ? message + (await decide($, waiting)) : message
}

/** Show a recorded review in the pane, and say its verdict; a run it completed is notified. */
export async function announce($: EngineInterface, recorded: Answer, message: string): Promise<void> {
  const label = String(recorded.label ?? 'review')
  const verdict = String(recorded.verdict ?? '')
  // Writes from here on are the next stage's, or fixes: what the compaction after an approval
  // must not cut through.
  worked = false
  await showLast($, { label, verdict, message, report: String(recorded.report ?? '') }).catch(() => undefined)
  // A toast is not seen in the terminal (STEP0 I5); a log line is.
  $.ui.log(`${label} ${verdict}`)
  if ((recorded.run as RunSummary | undefined)?.status === 'complete') {
    void $.ui.notify('adversarial-review-loop: the run is complete, every stage approved.').catch(() => undefined)
  }
}


// --------------------------------------------------------------------------
// Roots, and the turn's end
// --------------------------------------------------------------------------

/** The directory a file lives in. */
export function parentOf(path: string): string {
  const cut = path.replace(/\/+$/, '').lastIndexOf('/')
  return cut <= 0 ? '/' : path.slice(0, cut)
}

/** What registering a folder came to: the note Claude is told, and the root it added. */
export type Registration = { note?: string; added?: string; path?: string }

/**
 * Before a file is written, make sure the directory it lives in is a root of the active run, so
 * its baseline is taken before the change. Answers a note for Claude when a root was added.
 */
export async function ensureRoot($: EngineInterface, directory: string, { explicit = false } = {}): Promise<Registration> {
  if (!directory.startsWith('/')) return {}
  const here = await runHere($)
  if (here === 'no') return {}
  if (here !== 'yes') return { note: unregistered(directory, here.unknown) }
  // Covered only where the folder really lands: a symlink inside a root that leads to another
  // project would otherwise send the write there unreviewed (a snapshot tracks the link, not
  // what it points to). A folder that cannot be placed goes to the engine, which resolves it.
  if ((roots ?? []).some(root => within(directory, root))) {
    const real = await landing($, directory)
    if (real !== undefined && (roots ?? []).some(root => within(real, root))) return {}
  }
  // A folder being created registers as the folder, not as its deepest new subfolder: a later
  // file beside that subfolder would otherwise join late, with an unknown baseline.
  let target = directory
  while (parentOf(target) !== target && !(await $.fs.exists(parentOf(target)))) target = parentOf(target)
  // A write in a scratch place (a temp folder, Claude Code's own) is not part of the plan; the
  // engine judges it on the resolved path. A folder the person added to the session is meant to
  // be worked in, wherever it is.
  const answer = await run($, ['root-add', target, ...(explicit ? [] : ['--not-scratch'])])
  if (!answer.ok && answer.code === 'scratch') return {}
  if (!answer.ok) return { note: unregistered(target, answer.error ?? answer.code ?? 'no reason given') }
  // `root-add` answers no run summary: refresh the cached roots.
  await run($, ['status'])
  if (answer.status !== 'added') return {}
  const alias = String(answer.alias)
  if (answer.baseline === 'unknown') {
    return {
      added: alias,
      path: target,
      note: `adversarial-review-loop registered ${target} as root ${alias}, but it already holds changes: its baseline is unknown, and the next review asks the user for one. If you know the commit your work in it started from, call add_root with path ${target} and that commit as base before calling review.`,
    }
  }
  return { added: alias, path: target, note: `adversarial-review-loop registered ${target} as root ${alias}; its content before this change is the baseline.` }
}

/**
 * Take back a root this session registered for a write that then did not happen. The engine
 * keeps it when anything in it changed, and moves nothing else: the loop is not prompted again.
 * Answers `dropped`, `kept` (the engine refused), or `unknown` when the engine gave no answer:
 * measured live, a write the person refused aborts its dispatch, and the hook's next engine call
 * with it.
 */
export async function dropRoot($: EngineInterface, root: string): Promise<'dropped' | 'kept' | 'unknown'> {
  const answer = await run($, ['root-remove', root, '--undo']).catch(() => undefined)
  if (answer === undefined || (!answer.ok && answer.code === 'engine')) return 'unknown'
  if (!answer.ok) return 'kept'
  await run($, ['status']).catch(() => undefined)
  return 'dropped'
}

/** The folder of each Edit, Write or NotebookEdit between its start and its end, once per write. */
const writing: string[] = []

/**
 * Roots a write registered, by alias, to their path, still to be offered back: the undo got no
 * engine answer (measured live, a write the person refused aborts its dispatch, and the undo's
 * engine call with it), or another write into the root was still running.
 */
const retry = new Map<string, string>()

/** Roots `add_root` named on purpose: the run's, never taken back for a write that did not happen. */
const named = new Set<string>()

/**
 * Forget what this module remembers of the session's writes: at a session's start, and when a
 * new run starts, whose aliases may be the old run's. Writes still running stay counted.
 */
export function resetWrites(): void {
  worked = false
  retry.clear()
  named.clear()
}

/** Whether a write into `path` is still running. */
function busyIn(path: string): boolean {
  return writing.some(folder => within(folder, path))
}

/**
 * Run a write into `folder`: `register` registers the folder first, and the root it added is
 * offered back once the write is over, whatever became of it: the engine keeps it whenever
 * anything in it changed, which a write that ran always did. Answers the registration, and
 * whether its root was dropped, so its note no longer holds.
 */
export async function writeIn<T>(
  $: EngineInterface,
  folder: string,
  register: () => Promise<Registration>,
  write: () => Promise<T>,
  wrote: (result: T) => boolean = () => true,
): Promise<{ result: T; registration: Registration; dropped: boolean }> {
  // Counted from before the registration: a write still registering is one a root it relies on
  // must not be taken back from under.
  writing.push(folder)
  let registration: Registration = {}
  let result: T
  let dropped = false
  try {
    registration = await register()
    result = await write()
  } finally {
    writing.splice(writing.indexOf(folder), 1)
    const { added, path } = registration
    if (added !== undefined && path !== undefined && named.has(added)) {
      // add_root named it while this write ran: keep it.
    } else if (added !== undefined && path !== undefined) {
      // Another write into the root still waits (in its dialog, say): taking the root back now
      // would leave that write unreviewed. The turn's end offers it again.
      if (busyIn(path)) retry.set(added, path)
      else {
        // By path, as the sweep does: the alias names the folder only while its root lasts.
        const outcome = await dropRoot($, path)
        if (outcome === 'unknown') retry.set(added, path)
        dropped = outcome === 'dropped'
      }
    }
  }
  // A write that landed in the run is the next stage's work, or a fix: a compaction at this
  // turn's end would cut through it. A scratch file (the plan, memory), a write outside every
  // root and a refused one are none of that.
  if (!dropped && wrote(result) && (roots ?? []).some(root => within(folder, root))) worked = true
  return { result, registration, dropped }
}

/** At a turn's end, offer those roots back again; the engine keeps one whose content changed. */
export async function sweepRoots($: EngineInterface): Promise<void> {
  for (const [alias, path] of [...retry]) {
    if (named.has(alias)) {
      retry.delete(alias)
      continue
    }
    if (busyIn(path)) continue
    // By path, not alias: an undone alias may be given again, to another folder, since.
    if ((await dropRoot($, path)) !== 'unknown') retry.delete(alias)
  }
}

/**
 * Where `path` really lands: its nearest existing ancestor with every symlink resolved, then the
 * rest as spelled (folders not created yet). `undefined` when no ancestor can be resolved.
 */
async function landing($: EngineInterface, path: string): Promise<string | undefined> {
  let probe = path
  let rest = ''
  for (;;) {
    const stat = await $.fs.stat(probe, { resolve: true }).catch(() => undefined)
    if (stat !== undefined) return stat.realPath === undefined ? undefined : `${stat.realPath.replace(/\/$/, '')}${rest}`
    const up = parentOf(probe)
    if (up === probe) return undefined
    rest = `${probe.slice(up === '/' ? 0 : up.length)}${rest}`
    probe = up
  }
}

/** Each of the plugin's tools by its own name, to the full name the host registered it by. */
const fullNames = new Map<string, string>()

/** Record the full names the host gave the plugin's tools (`mcp__<server>__<name>`). */
export function nameTools(names: Iterable<[own: string, full: string]>): void {
  fullNames.clear()
  for (const [own, full] of names) fullNames.set(own, full)
}

/**
 * `text`, then the line naming the loop's tools in full. A start, resume or compacted prompt
 * says only the short names, and under Code Mode Claude calls a tool from a script by its full
 * name: a short name alone sends it searching, and a search shows only part of a description.
 */
export function withToolNames(text: string): string {
  if (fullNames.size === 0) return text
  const line = `The loop's tools, by their full names: ${[...fullNames].map(([own, full]) => `${own} is ${full}`).join(', ')}.`
  // Said once: a resumed prompt that is then compacted already holds it.
  return text.includes(line) ? text : `${text}\n\n${line}`
}

/** What Claude is told when a folder about to be written could not become a root. */
export function unregistered(directory: string, why: string): string {
  return `adversarial-review-loop could not register ${directory} as a root of the run (${why}). Nothing written there is reviewed: call add_root for it, or tell the user.`
}

/** A review or an acceptance just ended a stage's work: writes from here on are the next stage's. */
export function stageEnded(): void {
  worked = false
}

/** After a main-loop turn: continue the run when the engine says so. */
export async function continueRun($: EngineInterface): Promise<void> {
  if (!(await hasRun($))) return
  const next = await engine($, session.dir, ['next-action'])
  if (next.ok && next.action === 'continue' && typeof next.prompt === 'string') {
    // After `next(e)`, compact then submit, awaited here: the order STEP0 J6 measured. Headless,
    // compaction is refused, and the prompt is submitted uncompacted.
    if (next.compact === true && session.isInteractive && !worked) {
      await compactThenSubmit($, next.prompt)
      return
    }
    await $.prompt.submit({ text: next.prompt })
  }
}

/**
 * From a command: compact the conversation, then submit `prompt`, once the command has ended.
 * A compaction that fails is said and the run goes on uncompacted.
 */
function later($: EngineInterface, prompt: string): void {
  $.clock.after(0, () => {
    void compactThenSubmit($, prompt)
  })
}

async function compactThenSubmit($: EngineInterface, prompt: string): Promise<void> {
  try {
    await $.session.compact({ instructions: 'Keep the plan, the phases and which are approved, and the workspace roots.' })
  } catch (error) {
    $.ui.log(`Could not compact before the next phase (${String(error)}); continuing without.`)
  }
  // A compacted conversation may have lost the tools' full names.
  await $.prompt.submit({ text: withToolNames(prompt) }).catch((error: unknown) => {
    $.ui.log(`Could not continue the run (${String(error)}): /arl-resume continues it.`)
  })
}

/**
 * After the person moved the run on (`/arl-accept`, `/arl-finish`, `/arl-resume`): continue it
 * once the command has ended, when the engine says so. Answers what the person is told.
 */
export async function proceed($: EngineInterface, lead = '', relead?: () => Promise<string>): Promise<string> {
  let next = await engine($, session.dir, ['next-action'])
  if (next.ok && next.action === 'yield' && next.reason === 'baseline-unknown') {
    const chosen = await chooseBaselines($)
    // A lead that names the roots is written again once some are gone.
    if (chosen.removed.length > 0 && relead !== undefined) lead = await relead()
    lead = (removedNote(chosen.removed) + lead).trim()
    if (chosen.settled) next = await engine($, session.dir, ['next-action'])
  }
  if (!next.ok) return refused(next)
  if (next.action !== 'continue' || typeof next.prompt !== 'string') {
    // Nothing is submitted, so what Claude was to be told goes in the command's own text.
    return `The loop does not continue now (${String(next.reason ?? 'no reason given')}).${lead ? `\n\n${lead}` : ''}`
  }
  const prompt = lead ? `${lead}\n\n${next.prompt}` : next.prompt
  if (next.compact === true && session.isInteractive) {
    later($, prompt)
  } else {
    // A prompt submitted from a command starts its turn once the command has ended.
    $.clock.after(0, () => {
      void $.prompt.submit({ text: prompt }).catch((error: unknown) => {
        $.ui.log(`Could not continue the run (${String(error)}): /arl-resume continues it.`)
      })
    })
  }
  return 'Claude continues the run.'
}
