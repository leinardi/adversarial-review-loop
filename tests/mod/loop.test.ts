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

// The loop around the reviews: the tools Claude is given, phases and roots, a root registered
// before a file is written, and the run continued when a turn ends.

import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, test } from 'claude-code/testing'
import { deliveredMessage, trailingQuestion } from '../../hooks/flow'
import { callTool, HOME, LAUNCH, start, summary, world } from './world'

const STATUS = { ok: true, run: summary() }

/** A main-loop turn ending, as the engine raises it. */
function turnEnds($: Engine, fields: Record<string, unknown> = {}): Promise<unknown> {
  return $.turn.complete({ answer: 'done', reason: 'answer', durationMs: 5, isAborted: false, turnId: 't1', ...fields } as never)
}

/** Stand in for the file tools themselves, beneath the mod. */
function fileTools(on: On): void {
  on('tool.call', { tool: 'Edit' }, () => ({ result: { type: 'update' } }) as never)
  on('tool.call', { tool: 'Write' }, () => ({ result: { type: 'create' } }) as never)
}

// --------------------------------------------------------------------------
// The tools
// --------------------------------------------------------------------------

test('every session gets the four tools, each with a schema', async ($, on) => {
  const w = world(on, { engine: {} })
  await start($)
  expect(w.registered.tools.map(spec => spec.name)).toEqual(['set_phases', 'add_root', 'ask_user', 'review'])
  for (const spec of w.registered.tools) {
    expect(typeof spec.description).toBe('string')
    expect(spec.inputSchema).toEqual(expect.objectContaining({ type: 'object' }))
  }
})

test('each description says its rule within what tool search shows of it', async ($, on) => {
  // Code Mode's tool search shows about the first 160 characters of a description.
  const w = world(on, { engine: {} })
  await start($)
  const shown = new Map(w.registered.tools.map(spec => [spec.name, String(spec.description).slice(0, 160)]))
  expect(shown.get('set_phases')).toContain('before changing any file')
  expect(shown.get('add_root')).toContain('never a scratch')
  expect(shown.get('review')).toContain('commit each changed git repository')
})

test('set_phases hands the engine the list on stdin', async ($, on) => {
  const w = world(on, { engine: { 'set-phases': { ok: true, run: summary({ phases: ['Engine', 'Mod'], phases_revision: 2 }) } } })
  await start($)
  const text = await callTool($, 'set_phases', { phases: ['Engine', 'Mod'] })
  expect(w.calls).toEqual([{ args: ['set-phases'], stdin: '["Engine","Mod"]' }])
  expect(text).toContain('revision 2')
  expect(text).toContain('1. Engine; 2. Mod')
})

test('set_phases with replan says so, and a refusal is passed on', async ($, on) => {
  const w = world(on, { engine: { 'set-phases': { ok: false, code: 'replan-required', error: 'phase 1 is approved' } } })
  await start($)
  expect(await callTool($, 'set_phases', { phases: ['x'], replan: true })).toContain('(replan-required): phase 1 is approved')
  expect(w.calls[0]?.args).toEqual(['set-phases', '--replan'])
})

test('add_root registers a directory and reports its baseline', async ($, on) => {
  const w = world(on, { engine: { 'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'set', candidates: [] } } })
  await start($)
  expect(await callTool($, 'add_root', { path: '../lib' })).toContain('Registered root lib')
  expect(w.calls[0]?.args).toEqual(['root-add', '../lib', '--not-scratch'])
})

test('add_root on a directory that already changed asks the user for its baseline', async ($, on) => {
  const unknown = summary({ roots: [{ alias: 'lib', path: '/lib', kind: 'dir', baseline: 'unknown', candidates: [] }] })
  const w = world(on, {
    engine: {
      'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'unknown', candidates: [] },
      status: { ok: true, run: unknown },
      'root-baseline': { ok: true, run: summary() },
    },
    choices: ['Everything here is new'],
  })
  await start($, true)
  expect(await callTool($, 'add_root', { path: '/lib' })).toContain('with the baseline the user chose')
  expect(w.asked[0]?.options).toEqual(['Everything here is new', 'The current content is the baseline'])
  expect(w.calls.filter(call => call.args[0] === 'root-baseline').map(call => call.args)).toEqual([['root-baseline', 'lib', '--empty', '--run', 'r1']])
})

test('add_root whose new root the user removes says it was removed, never registered', async ($, on) => {
  let removed = false
  const roots = [
    { alias: 'work', path: LAUNCH, kind: 'git', baseline: 'set', candidates: [] },
    { alias: 'lib', path: '/lib', kind: 'dir', baseline: 'unknown', candidates: [] },
  ]
  world(on, {
    engine: {
      'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'unknown', candidates: [] },
      status: () => ({ ok: true, run: summary({ roots: removed ? roots.slice(0, 1) : roots }) }),
      'root-remove': () => {
        removed = true
        return { ok: true, alias: 'lib', removed: ['lib'], run: summary() }
      },
    },
    choices: ["Remove lib (not the plan's work)"],
  })
  await start($, true)
  const text = await callTool($, 'add_root', { path: '/lib' })
  expect(text).toContain('The user removed root lib from the run')
  expect(text).not.toContain('Registered')
})

test('add_root answers its own root\'s outcome, not the run\'s: another root left unchosen does not undo it', async ($, on) => {
  let chosen = false
  const roots = () => [
    { alias: 'work', path: LAUNCH, kind: 'git', baseline: 'set', candidates: [] },
    { alias: 'lib', path: '/lib', kind: 'dir', baseline: chosen ? 'set' : 'unknown', candidates: [] },
    { alias: 'svc', path: '/svc', kind: 'dir', baseline: 'unknown', candidates: [] },
  ]
  world(on, {
    engine: {
      'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'unknown', candidates: [] },
      status: () => ({ ok: true, run: summary({ roots: roots() }) }),
      'root-baseline': () => {
        chosen = true
        return { ok: true, run: summary() }
      },
    },
    // lib's question is answered; svc's fails.
    choices: ['Everything here is new'],
  })
  await start($, true)
  expect(await callTool($, 'add_root', { path: '/lib' })).toContain('Registered root lib with the baseline the user chose')
})

test('add_root never claims a baseline was chosen when the engine could not say', async ($, on) => {
  world(on, {
    engine: {
      'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'unknown', candidates: [] },
      status: { ok: false, code: 'state-corrupt', error: 'bad state' },
    },
  })
  await start($, true)
  const text = await callTool($, 'add_root', { path: '/lib' })
  expect(text).toContain('its baseline is unknown')
  expect(text).not.toContain('the user chose')
})

test('add_root with a base asks nothing, and names the roots still without a suggestion', async ($, on) => {
  const A = 'a'.repeat(40)
  const B = 'b'.repeat(40)
  let suggestedA = false
  let suggestedB = false
  const roots = () => [
    { alias: 'work', path: LAUNCH, kind: 'git', baseline: 'set', candidates: [] },
    { alias: 'one', path: '/c/one', kind: 'git', baseline: 'unknown', candidates: [], suggested: suggestedA ? A : '' },
    { alias: 'two', path: '/c/two', kind: 'git', baseline: 'unknown', candidates: [], suggested: suggestedB ? B : '' },
  ]
  const w = world(on, {
    engine: {
      'root-add': (call: { args: string[] }) => {
        const one = call.args[1] === '/c/one'
        if (one) suggestedA = true
        else suggestedB = true
        return { ok: true, status: 'known', alias: one ? 'one' : 'two', baseline: 'unknown', suggested: one ? A : B, candidates: [] }
      },
      status: () => ({ ok: true, run: summary({ roots: roots() }) }),
    },
  })
  await start($, true)
  const first = await callTool($, 'add_root', { path: '/c/one', base: 'main~2' })
  expect(first).toContain(`offered ${A.slice(0, 12)} first`)
  expect(first).toContain('Roots two have no baseline and no suggestion either')
  const second = await callTool($, 'add_root', { path: '/c/two', base: '--empty' })
  expect(second).toContain('Call review when the phase is done.')
  expect(w.asked).toEqual([])
  expect(w.calls.filter(call => call.args[0] === 'root-add').map(call => call.args)).toEqual([
    ['root-add', '/c/one', '--not-scratch', '--base=main~2'],
    ['root-add', '/c/two', '--not-scratch', '--base=--empty'],
  ])
})

test('add_root with a base it cannot take says why, and still asks nothing', async ($, on) => {
  const answers: Record<string, unknown> = {
    '/f': { ok: true, status: 'known', alias: 'f', baseline: 'unknown', base_ignored: true },
    '/s': { ok: true, status: 'known', alias: 's', baseline: 'set', base_ignored: true },
  }
  const w = world(on, {
    engine: {
      'root-add': (call: { args: string[] }) => answers[call.args[1] ?? ''],
      status: { ok: true, run: summary({ roots: [{ alias: 'f', path: '/f', kind: 'dir', baseline: 'unknown', candidates: [] }] }) },
    },
  })
  await start($, true)
  expect(await callTool($, 'add_root', { path: '/f', base: 'HEAD' })).toContain('it is not a git repository, so the base you gave is not used')
  expect(await callTool($, 'add_root', { path: '/s', base: 'HEAD' })).toContain('which already has a baseline, so the base you gave is not used')
  expect(w.asked).toEqual([])
})

test('headless, a root with an unknown baseline is reported, not guessed', async ($, on) => {
  const unknown = summary({ roots: [{ alias: 'lib', path: '/lib', kind: 'dir', baseline: 'unknown', candidates: [] }] })
  const w = world(on, {
    engine: { 'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'unknown', candidates: [] }, status: { ok: true, run: unknown } },
  })
  await start($)
  expect(await callTool($, 'add_root', { path: '/lib' })).toContain('its baseline is unknown')
  expect(w.commands()).not.toContain('root-baseline')
})

// --------------------------------------------------------------------------
// A root before the first write
// --------------------------------------------------------------------------

test('a file written outside every root registers its directory before the write runs', async ($, on) => {
  const order: string[] = []
  const w = world(on, {
    engine: {
      status: () => {
        order.push('status')
        return STATUS
      },
      'root-add': () => {
        order.push('root-add')
        return { ok: true, status: 'added', alias: 'web', baseline: 'set', candidates: [] }
      },
    },
  })
  on('tool.call', { tool: 'Write' }, () => {
    order.push('write')
    return { result: { type: 'create' } } as never
  })
  await start($)

  const result = await $.tool.call({ tool: 'Write', file_path: '/elsewhere/web/new/a.ts', content: 'x' })

  expect(w.calls.find(call => call.args[0] === 'root-add')?.args).toEqual(['root-add', '/elsewhere/web/new', '--not-scratch'])
  expect(order.indexOf('root-add')).toBeLessThan(order.indexOf('write'))
  expect(result.deny === undefined && result.context?.join('\n')).toContain('registered /elsewhere/web/new as root web')
})

test('a file inside a known root costs no registration', async ($, on) => {
  const w = world(on, { engine: { status: STATUS } })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Edit', file_path: `${LAUNCH}/src/a.ts`, old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Edit', file_path: `${LAUNCH}/src/b.ts`, old_string: 'a', new_string: 'b' })
  expect(w.commands()).toEqual(['status'])
})

test('with no run here, a write asks the engine nothing', async ($, on) => {
  const w = world(on, { engine: {}, hasState: false })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/anywhere/a.ts', content: 'x' })
  expect(w.calls).toEqual([])
})

test('a stopped run registers nothing', async ($, on) => {
  const w = world(on, { engine: { status: { ok: true, run: summary({ status: 'stopped' }) } } })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/anywhere/a.ts', content: 'x' })
  expect(w.commands()).toEqual(['status'])
})

test('a directory added to the session joins the run as a root', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: true, status: 'added', alias: 'extra', baseline: 'set', candidates: [] } } })
  await start($)
  await $.classic.DirectoryAdded({ directory: '/extra', source: 'slash_command' })
  expect(w.calls.find(call => call.args[0] === 'root-add')?.args).toEqual(['root-add', '/extra'])
})

// --------------------------------------------------------------------------
// The turn's end
// --------------------------------------------------------------------------

const CONTINUE = { ok: true, action: 'continue', stage: 'phase', phase: 2, prompt: 'Phase 1 is approved. Implement phase 2: Mod.', token: 'r1:2:0:1' }

test('a turn that ends with work left continues the run with the engine prompt', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($)
  expect(w.submitted).toEqual([CONTINUE.prompt])
})

test('a turn the engine says to yield on is not continued', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': { ok: true, action: 'yield', reason: 'waiting' } } })
  await start($)
  await turnEnds($)
  expect(w.commands()).toContain('next-action')
  expect(w.submitted).toEqual([])
})

// --------------------------------------------------------------------------
// Holding for the person (ask_user)
// --------------------------------------------------------------------------

// Stamped as the scripted state file stats (`1:1`): a message re-reads no run it already drew.
const ASKED = { ok: true, run: summary({ asked_user: 'pick a token set', state_stamp: '1:1' }) }

/** A prompt the person typed, as the engine raises it. */
function personTypes($: Engine, text = 'use the design tokens'): Promise<unknown> {
  return $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } } as never)
}

test('ask_user holds the run on the question and tells Claude to end its turn', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED } })
  await start($)
  const text = await callTool($, 'ask_user', { question: ' pick a token set ' })
  expect(w.calls.find(call => call.args[0] === 'ask-user')?.args).toEqual(['ask-user', '--question=pick a token set'])
  expect(text).toContain('End your turn now')
  expect(w.notified.some(line => line.includes('pick a token set'))).toBe(true)
})

test('ask_user with no question asks the engine nothing', async ($, on) => {
  const w = world(on, { engine: { status: STATUS } })
  await start($)
  expect(await callTool($, 'ask_user', { question: '  ' })).toContain('needs the question')
  expect(w.commands()).not.toContain('ask-user')
})

test("the person's next message answers the question Claude held the run on", async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) } } })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
  // Answered once: the next message asks the engine nothing.
  await personTypes($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
})

test('a message typed during a turn answers when the next turn starts, never at Enter', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }, 'next-action': { ok: true, action: 'yield', reason: 'asked-user' } } })
  on('turn.start', (_, e) => e as never)
  await start($)
  // Typed over the turn that is about to ask: at Enter there is nothing to answer yet.
  await $.prompt.submit({ text: 'use the design tokens', wait: false, origin: { kind: 'composer' }, turnId: 't1' } as never)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($)
  expect(w.commands()).not.toContain('answered')
  // Only the person's own message: the loop submitted nothing of its own.
  expect(w.submitted).toEqual(['use the design tokens'])
  // A turn on anything else answers nothing, one whose text merely contains the message included.
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await $.turn.start({ turnId: 't2b', text: 'Background task done: use the design tokens' } as never)
  expect(w.commands()).not.toContain('answered')
  // The queued message starts its turn: Claude reads it now.
  await $.turn.start({ turnId: 't3', text: 'use the design tokens' } as never)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
})

/** A row the engine appends as it delivers `text` into the running turn (tests/STEP0.md, N1). */
function delivered($: Engine, text: string, fields: Record<string, unknown> = {}): Promise<unknown> {
  const framed = `<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.\n</system-reminder>`
  return $.session.append({
    message: { type: 'attachment', name: 'queued_command', role: 'user', content: [{ type: 'text', text: framed }] },
    door: 'delivery',
    origin: { kind: 'composer' },
    uuid: 'row-1',
    ...fields,
  } as never)
}

test('a message the engine delivers into the running turn answers the question Claude held the run on', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }, 'next-action': { ok: true, action: 'yield', reason: 'asked-user' } } })
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($)
  // A turn the person did not start by answering (the output of a `!` command), typed over.
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await $.prompt.submit({ text: 'done', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  expect(w.commands()).not.toContain('answered')
  await delivered($, 'done')
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
  // Read once: no later turn answers for it again.
  await $.turn.start({ turnId: 't3', text: 'done' } as never)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
})

test('a delivered message answers the question the person saw, never one Claude asked after they typed', async ($, on) => {
  let asks = 0
  const options = {
    engine: {
      status: { ok: true, run: summary({ asked_user: 'and the icon size?', asked_user_id: 'h2', state_stamp: '2:1' }) },
      'ask-user': () => (++asks === 1 ? { ok: true, held: true, run: summary({ asked_user: 'pick a token set', asked_user_id: 'h1', state_stamp: '1:1' }) } : { ok: true, held: true, run: summary({ asked_user: 'and the icon size?', asked_user_id: 'h2', state_stamp: '2:1' }) }),
      answered: { ok: true, cleared: false, run: summary({ asked_user: 'and the icon size?', asked_user_id: 'h2', state_stamp: '2:1' }) },
      'next-action': { ok: true, action: 'yield', reason: 'asked-user' },
    },
  } as Parameters<typeof world>[1]
  const w = world(on, options)
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($)
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await $.prompt.submit({ text: 'done', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  // Claude asks anew before the message reaches it: the person never saw this question.
  await callTool($, 'ask_user', { question: 'and the icon size?' })
  options.stateMtime = 2
  await delivered($, 'done')
  expect(w.calls.filter(call => call.args[0] === 'answered').map(call => call.args[1])).toEqual(['--hold-id=h1'])
})

test('the message a delivery holds is taken out of its framing as typed, blank lines and all', () => {
  const framed = (text: string): string => `<system-reminder>\nThe user sent a new message while you were working:\n${text}\n\nThis is how Claude Code surfaces messages the user sends mid-turn — Address the message above.\n</system-reminder>`
  expect(deliveredMessage(framed('done'))).toBe('done')
  expect(deliveredMessage(framed('one\n\ntwo'))).toBe('one\n\ntwo')
  // A framing the engine changed: nothing is taken.
  expect(deliveredMessage('<system-reminder>\nA new message: done\n</system-reminder>')).toBeUndefined()
  expect(deliveredMessage('The user sent a new message while you were working:\ndone')).toBeUndefined()
})

test('a delivered message retires only itself, not a shorter one typed beside it that it contains', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: ASKED, 'next-action': { ok: true, action: 'yield', reason: 'asked-user' } } })
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($)
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await $.prompt.submit({ text: '1', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  await $.prompt.submit({ text: 'use 1 token', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  await delivered($, 'use 1 token')
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
  // The short one is still waiting, and answers when a turn reads it.
  await $.turn.start({ turnId: 't3', text: '1' } as never)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(2)
})

test('a delivery that is not the person typing during the turn answers nothing', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }, 'next-action': { ok: true, action: 'yield', reason: 'asked-user' } } })
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($)
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await $.prompt.submit({ text: 'done', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  // A notification, a subagent's row, another kind of row, a message never typed here.
  await delivered($, 'Background task done', { origin: { kind: 'task-notification' } })
  await delivered($, 'done', { origin: { kind: 'task-notification' } })
  await delivered($, 'done', { agentId: 'a1' })
  await delivered($, 'something else')
  // A row that merely contains the message, inside a longer one or the framing, did not deliver it.
  await delivered($, 'done and dusted')
  await $.prompt.submit({ text: 'Address the message above', wait: false, origin: { kind: 'composer' }, turnId: 't2' } as never)
  await delivered($, 'ok')
  expect(w.commands()).not.toContain('answered')
})

test('an answer owed before /clear is not retried after it', async ($, on) => {
  let id = 'session-1'
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: false, code: 'busy', error: 'locked' } }, sessionId: () => id })
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
  id = 'session-2'
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await turnEnds($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
})

test('a reload keeps an answer still owed in the same session', async ($, on) => {
  let tries = 0
  const w = world(on, {
    engine: {
      status: STATUS,
      // The reload finds the run as the failed answer left it: still holding.
      attach: { ok: true, run: ASKED.run, foreign_review: false, effort: '' },
      'ask-user': ASKED,
      answered: () => (++tries === 1 ? { ok: false, code: 'busy', error: 'locked' } : { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }),
    },
  })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  await start($)
  await turnEnds($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(2)
})

test('a new question drops an answer still owed to the one it replaces', async ($, on) => {
  const w = world(on, {
    engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: false, code: 'busy', error: 'locked' }, 'next-action': { ok: true, action: 'yield', reason: 'asked-user' } },
  })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  await callTool($, 'ask_user', { question: 'and the icon size?' })
  await turnEnds($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(1)
})

test('a message typed before /clear answers nothing after it, though no session.start ran', async ($, on) => {
  let id = 'session-1'
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) } }, sessionId: () => id })
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await $.prompt.submit({ text: 'use the design tokens', wait: false, origin: { kind: 'composer' }, turnId: 't1' } as never)
  id = 'session-2'
  await $.turn.start({ turnId: 't2', text: 'use the design tokens' } as never)
  expect(w.commands()).not.toContain('answered')
})

test('an answer the engine failed to take is tried again before the turn end continues the run', async ($, on) => {
  let tries = 0
  const w = world(on, {
    engine: {
      status: STATUS,
      'ask-user': ASKED,
      answered: () => (++tries === 1 ? { ok: false, code: 'busy', error: 'locked' } : { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }),
      'next-action': CONTINUE,
    },
  })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  await turnEnds($)
  expect(w.commands().filter(command => command === 'answered')).toHaveLength(2)
  expect(w.commands().lastIndexOf('answered')).toBeLessThan(w.commands().lastIndexOf('next-action'))
})

test('a message another hook dropped answers nothing', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) } }, dropPrompts: true })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  expect(w.commands()).not.toContain('answered')
})

test("with no question asked, the person's message asks the engine nothing", async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': CONTINUE } })
  await start($)
  await personTypes($)
  expect(w.commands()).not.toContain('answered')
})

test("the loop's own prompt and a slash command never answer the question", async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, 'next-action': CONTINUE } })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await $.prompt.submit({ text: 'continue', wait: false, origin: { kind: 'plugin' } } as never)
  await $.prompt.submit({ text: '/arl-status', wait: false, origin: { kind: 'composer' }, command: { name: 'arl-status' } } as never)
  expect(w.commands()).not.toContain('answered')
})

test('a turn that ends on a question holds the run on it instead of continuing', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($, { answer: 'Phase 8 is in PR #125.\n\nShall I go ahead with all five steps? Step 3 changes `main`, so I am asking first.' })
  expect(w.calls.find(call => call.args[0] === 'ask-user')?.args).toEqual(['ask-user', '--question=Shall I go ahead with all five steps?', '--keep'])
  expect(w.commands()).not.toContain('next-action')
  expect(w.submitted).toEqual([])
  expect(w.notified.some(line => line.includes('Shall I go ahead'))).toBe(true)
})

test('a follow-up question after the person answered the first holds the run again', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': ASKED, answered: { ok: true, cleared: true, run: summary({ state_stamp: '1:1' }) }, 'next-action': CONTINUE } })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await turnEnds($, { answer: 'Which token set should I use?' })
  await personTypes($)
  expect(w.commands()).toContain('answered')
  await turnEnds($, { answer: 'The design tokens work. Should I drop the old ones too?' })
  expect(w.calls.filter(call => call.args[0] === 'ask-user').map(call => call.args.slice(1))).toEqual([
    ['--question=pick a token set'],
    ['--question=Which token set should I use?', '--keep'],
    ['--question=Should I drop the old ones too?', '--keep'],
  ])
  expect(w.commands()).not.toContain('next-action')
})

test('a turn the run already holds for keeps that hold, as the engine decides under its lock', async ($, on) => {
  const w = world(on, {
    engine: { status: STATUS, 'ask-user': (call: { args: readonly string[] }) => (call.args.includes('--keep') ? { ...ASKED, held: false } : { ...ASKED, held: true }), 'next-action': CONTINUE },
  })
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  // Asked of the engine even though this session read a hold: another session may have released it.
  await turnEnds($, { answer: 'Which token set should I use?' })
  expect(w.calls.filter(call => call.args[0] === 'ask-user').map(call => call.args.slice(1))).toEqual([['--question=pick a token set'], ['--question=Which token set should I use?', '--keep']])
  expect(w.notified.filter(line => line.includes('Claude asks you'))).toHaveLength(1)
  expect(w.submitted).toEqual([])
})

test('an answer retried late answers only its own hold, not one another session asked since in the same words', async ($, on) => {
  const options = {
    engine: {
      status: { ok: true, run: summary({ asked_user: 'pick a token set', asked_user_id: 'h2', state_stamp: '2:1' }) },
      'ask-user': { ok: true, held: true, run: summary({ asked_user: 'pick a token set', asked_user_id: 'h1', state_stamp: '1:1' }) },
      answered: { ok: false, code: 'busy', error: 'locked' },
      'next-action': CONTINUE,
    },
  } as Parameters<typeof world>[1]
  const w = world(on, options)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  // Another session took that answer and asked anew, in the same words.
  options.stateMtime = 2
  await turnEnds($)
  expect(w.calls.filter(call => call.args[0] === 'answered').map(call => call.args[1])).toEqual(['--hold-id=h1', '--hold-id=h1'])
})

test("a fresh reply answers the hold the person sees, not the one a failed reply owed", async ($, on) => {
  const options = {
    engine: {
      status: { ok: true, run: summary({ asked_user: 'and the icon size?', asked_user_id: 'h2', state_stamp: '2:1' }) },
      'ask-user': { ok: true, held: true, run: summary({ asked_user: 'pick a token set', asked_user_id: 'h1', state_stamp: '1:1' }) },
      answered: { ok: false, code: 'busy', error: 'locked' },
    },
  } as Parameters<typeof world>[1]
  const w = world(on, options)
  on('turn.start', (_, e) => e as never)
  await start($)
  await callTool($, 'ask_user', { question: 'pick a token set' })
  await personTypes($)
  // Another session asked anew, and a turn drew it before the person replied to it.
  options.stateMtime = 2
  await $.turn.start({ turnId: 't2', text: '' } as never)
  await turnEnds($)
  await personTypes($, 'the large one')
  expect(w.calls.filter(call => call.args[0] === 'answered').map(call => call.args[1]).at(-1)).toBe('--hold-id=h2')
})

test('a question the run could not hold for still keeps the turn from being continued', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'ask-user': { ok: false, code: 'busy', error: 'locked' }, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($, { answer: 'Merge now?' })
  expect(w.commands()).toContain('ask-user')
  expect(w.commands()).not.toContain('next-action')
  expect(w.logged.some(line => line.includes('could not hold'))).toBe(true)
})

test('a turn that ends on no question continues the run', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($, { answer: 'Why did it fail? The index was stale.\n\nFixed it and committed.' })
  expect(w.commands()).not.toContain('ask-user')
  await turnEnds($, { answer: 'Phase 2 approved. Why did round 1 block? The fixture leaked HOME, now fixed.' })
  expect(w.commands()).not.toContain('ask-user')
  await turnEnds($, { answer: 'Done.\n\n```rust\nlet x = parse(s)?;\nlet y = ok?\n```\n\nSee https://example.com/?q=1 and `a?`.' })
  expect(w.commands()).not.toContain('ask-user')
  expect(w.commands().filter(command => command === 'next-action')).toHaveLength(3)
})

test('with no run here, a question asks the engine for no hold', async ($, on) => {
  const w = world(on, { engine: {} })
  await start($)
  await turnEnds($, { answer: 'Shall I go on?' })
  expect(w.commands()).not.toContain('ask-user')
})

test('only a question that ends the answer, or one put to the person just before its close, is held', () => {
  const cases: [string, string | undefined][] = [["Phase 8 is in PR #125.\n\nShall I go ahead with all five steps? Step 3 changes `main`, so I am asking first.","Shall I go ahead with all five steps?"],["Phase 2 approved. Why did round 1 block? The fixture leaked HOME, now fixed.",undefined],["Ready? Yes: phase 3 is approved and committed.",undefined],["Summary:\n- Flaky test? Race in setup, fixed.\n- Phase 3 approved.",undefined],["The reviewer asked \"is this thread-safe?\" and I rejected r1.3 with a note.",undefined],["Should I bump to 4.2.1?","Should I bump to 4.2.1?"],["Should I update foo.ts too?","Should I update foo.ts too?"],["Which do you prefer?\n\nLet me know and I will continue.","Which do you prefer?"],["Should I proceed?!","Should I proceed?!"],["Questions:\n1. Keep Go?\n2. **Drop the old cask?**","Drop the old cask?"],["Done.\n\n```rust\nlet x = parse(s)?;\n```\n\nSee https://example.com/?q=1 and `a?`.",undefined],["Why did it fail? The index was stale.\n\nFixed it and committed.",undefined],["Merge now?","Merge now?"],["Should I bump `version` in `pyproject.toml`?","Should I bump `version` in `pyproject.toml`?"],["Should I name it \"fooBar\"?","Should I name it \"fooBar\"?"],["Can I delete `foo?`","Can I delete `foo?`"],["Did I break anything? No, all tests pass.",undefined],["Why did we change the index? Because snapshots leaked.",undefined],["Which approach do you prefer?\n1. Option A\n2. Option B","Which approach do you prefer?"],["Which approach do you prefer?\n\n1. **A**: simpler. Slower.\n2. **B**: faster. More code.","Which approach do you prefer?"],["Which option?\n\n- A\n- B\n\nI'd recommend A.","Which option?"],["Should I go on? I'll wait for your call. Thanks.","Should I go on?"],["What changed?\n\n- the index\n- the cache\n\nPhase 3 is approved.",undefined],["Should I go on? Phase 3 is approved. The tests pass. Everything is committed.",undefined],["Questions:\n- Should the cache be per session?\n- Should I keep the old flag?\n\nLet me know and I'll continue.","Should I keep the old flag?"],["Before phase 3, two questions:\n\n1. Should the cache be per session?\n2. Keep the old flag?\n\nOnce you answer I'll continue.","Keep the old flag?"],["Should I keep the old flag?\n- Yes: keep it\n- No: drop it","Should I keep the old flag?"],["Which do you prefer?\n\n- No cache: simpler\n- Cache: faster\n\nI'd go with the cache.","Which do you prefer?"],["Want me to proceed with phase 3? No rush, I'll wait.","Want me to proceed with phase 3?"],["Done:\n- replaced unwrap with `?`",undefined],["Done:\n- made the field optional: `name?`",undefined],["**Question:** Which approach?","Question: Which approach?"],["````md\n```\ninner\n```\n````\n\nShould I proceed?","Should I proceed?"],["~~~\nShould I? not prose\n~~~\n\nDone.",undefined],["Here is what you asked:\n\n> Should I proceed?",undefined],["Which option works for you? Let me know.","Which option works for you?"],["Example:\n\n    ```text\n    Should I proceed?\n    ```",undefined],["Example:\n\n    Should I proceed?\n\nShould I run it now?","Should I run it now?"],["1. Run the build.\n\n    Should I also tag it?","Should I also tag it?"],["```\n    ```\n```\n\nShould I proceed?","Should I proceed?"],["1. Install it:\n\n    ```bash\n    make install?\n    ```\n\nShould I run it now?","Should I run it now?"],["  ```\n    ```\n  ```\n\nShould I proceed?","Should I proceed?"],["Example: ``ready?``",undefined],["Should I keep ``a`b``?","Should I keep ``a`b``?"],["The log says ‘Proceed?’",undefined],["The log says 'Proceed?'",undefined],["Should I keep the cache's old key?","Should I keep the cache's old key?"]]
  // A long run of spaces on one line, read in time: only the answer's end is scanned.
  cases.push([`a${' '.repeat(60_000)}b. Merge now?`, 'Merge now?'])
  // A fence opened before the part scanned still masks the code it holds.
  cases.push([`\x60\x60\x60\n${'x\n'.repeat(5_000)}\x60\x60\x60\n\nShould I proceed?`, 'Should I proceed?'])
  for (const [answer, question] of cases) expect([answer, trailingQuestion(answer)]).toEqual([answer, question])
})

test('an interrupted or failed turn hands control back without asking the engine', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($, { reason: 'aborted', isAborted: true })
  await turnEnds($, { reason: 'error' })
  expect(w.commands()).not.toContain('next-action')
  expect(w.submitted).toEqual([])
})

test("a subagent's turn never continues the run", async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'next-action': CONTINUE } })
  await start($)
  await turnEnds($, { agentId: 'agent-1' })
  expect(w.submitted).toEqual([])
})

test('with no run here, a turn end asks the engine nothing', async ($, on) => {
  const w = world(on, { engine: {}, hasState: false })
  await start($)
  await turnEnds($)
  expect(w.calls).toEqual([])
})

test('a file in a folder being created registers the folder being created, not its deepest subfolder', async ($, on) => {
  const w = world(on, {
    engine: { status: STATUS, 'root-add': { ok: true, status: 'added', alias: 'svc', baseline: 'set', candidates: [] } },
    missing: ['/x/svc/src/deep', '/x/svc/src', '/x/svc'],
  })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/x/svc/src/deep/a.py', content: 'x' })
  expect(w.calls.find(call => call.args[0] === 'root-add')?.args).toEqual(['root-add', '/x/svc', '--not-scratch'])
})

test('a folder that could not become a root is said, never silently left unreviewed', async ($, on) => {
  world(on, { engine: { status: STATUS, 'root-add': { ok: false, code: 'oversized', error: 'big.bin is 20 MB' } } })
  fileTools(on)
  await start($)
  const result = await $.tool.call({ tool: 'Write', file_path: '/elsewhere/a.ts', content: 'x' })
  const note = result.deny === undefined ? (result.context ?? []).join('\n') : ''
  expect(note).toContain('could not register /elsewhere as a root')
  expect(note).toContain('big.bin is 20 MB')
  expect(note).toContain('Nothing written there is reviewed')
})

test('a run the engine cannot read is said too, rather than taken as no run', async ($, on) => {
  world(on, { engine: { status: { ok: false, code: 'state-corrupt', error: 'state.json does not load' } } })
  fileTools(on)
  await start($)
  const result = await $.tool.call({ tool: 'Write', file_path: '/elsewhere/a.ts', content: 'x' })
  expect(result.deny === undefined ? (result.context ?? []).join('\n') : '').toContain('state.json does not load')
})

test('add_root refreshes what the mod knows, so a write under the new root asks nothing more', async ($, on) => {
  const withLib = summary({ roots: [{ alias: 'work', path: LAUNCH, kind: 'git', baseline: 'set', candidates: [] }, { alias: 'lib', path: '/lib', kind: 'dir', baseline: 'set', candidates: [] }] })
  const w = world(on, { engine: { 'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'set', candidates: [] }, status: { ok: true, run: withLib } } })
  fileTools(on)
  await start($)
  await callTool($, 'add_root', { path: '/lib' })
  const before = w.calls.length
  await $.tool.call({ tool: 'Write', file_path: '/lib/a.md', content: 'x' })
  expect(w.calls.length).toBe(before)
})

test('set_phases names the phase to implement, which after a replan need not be the first', async ($, on) => {
  world(on, { engine: { 'set-phases': { ok: true, run: summary({ phases: ['a', 'b', 'c'], phase: 3, phases_revision: 4 }) } } })
  await start($)
  expect(await callTool($, 'set_phases', { phases: ['a', 'b', 'c'], replan: true })).toContain('Implement phase 3')
})

test('a write through a symlink in a root to a folder outside every root registers where it lands', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: true, status: 'added', alias: 'lib', baseline: 'set', candidates: [] } }, links: { [`${LAUNCH}/link`]: '/elsewhere/lib' } })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: `${LAUNCH}/link/src/a.ts`, content: 'x' })
  expect(w.calls.filter(call => call.args[0] === 'root-add').map(call => call.args)).toEqual([['root-add', `${LAUNCH}/link/src`, '--not-scratch']])
  // A folder that really is in a root still skips the engine.
  const before = w.calls.length
  await $.tool.call({ tool: 'Write', file_path: `${LAUNCH}/src/b.ts`, content: 'x' })
  expect(w.calls.length).toBe(before)
})

test('a write the engine finds in a scratch place makes no root and tells Claude nothing', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: false, code: 'scratch', error: '/tmp/x is a scratch directory' } } })
  fileTools(on)
  await start($)
  const result = await $.tool.call({ tool: 'Write', file_path: `${HOME}/.claude/plans/plan.md`, content: 'x' })
  expect(w.calls.filter(call => call.args[0] === 'root-add').map(call => call.args)).toEqual([['root-add', `${HOME}/.claude/plans`, '--not-scratch']])
  // No refresh after a refusal, and nothing said: the write goes on, outside the run.
  expect(w.commands()).toEqual(['status', 'root-add'])
  expect(result.deny).toBeUndefined()
  expect((result.context ?? []).join('\n')).not.toContain('adversarial-review-loop')
})

test('add_root refuses a scratch folder and points to /add-dir', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: false, code: 'scratch', error: '/tmp/proto is a scratch directory' } } })
  await start($)
  const text = await callTool($, 'add_root', { path: '/tmp/proto' })
  expect(w.calls[0]?.args).toEqual(['root-add', '/tmp/proto', '--not-scratch'])
  expect(text).toContain('not registered')
  expect(text).toContain('/add-dir')
  expect(text).not.toContain('Registered')
})

test('a path that climbs out of a root with .. is not taken to be inside it', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: true, status: 'added', alias: 'other', baseline: 'set', candidates: [] } } })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: `${LAUNCH}/../other/a.ts`, content: 'x' })
  expect(w.commands()).toContain('root-add')
})

test('a stopped run is asked about once, not at every write, until its state changes', async ($, on) => {
  const w = world(on, { engine: { status: { ok: true, run: summary({ status: 'stopped' }) } } })
  fileTools(on)
  await start($)
  await $.tool.call({ tool: 'Write', file_path: '/elsewhere/a.ts', content: 'x' })
  await $.tool.call({ tool: 'Write', file_path: '/elsewhere/b.ts', content: 'x' })
  await turnEnds($)
  expect(w.commands()).toEqual(['status'])
})

test('a directory added to the session that cannot become a root is shown to the person', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: false, code: 'oversized', error: 'big.bin is 20 MB' } } })
  await start($)
  await $.classic.DirectoryAdded({ directory: '/extra', source: 'slash_command' })
  expect(w.logged.join('\n')).toContain('could not register /extra')
})

test('set_phases in the final stage asks for the final review, not a phase', async ($, on) => {
  world(on, { engine: { 'set-phases': { ok: true, run: summary({ phases: ['a'], phase: 0, stage: 'final' }) } } })
  await start($)
  const text = await callTool($, 'set_phases', { phases: ['a'] })
  expect(text).toContain('final review')
  expect(text).not.toContain('phase 0')
})

test('a registration that throws is said to Claude, never dropped', async ($, on) => {
  world(on, { engine: { status: STATUS }, envFails: true })
  fileTools(on)
  await start($)
  const result = await $.tool.call({ tool: 'Write', file_path: '/elsewhere/a.ts', content: 'x' })
  expect(result.deny === undefined ? (result.context ?? []).join('\n') : '').toContain('could not register /elsewhere')
})

test('the tools are served under the names the host registered them by', async ($, on) => {
  const w = world(on, { engine: { 'set-phases': { ok: true, run: summary() } }, toolServer: 'renamed' })
  await start($)
  const result = await $.tool.call({ tool: 'mcp__renamed__set_phases', phases: ['a'] } as never)
  expect(result.deny).toBeUndefined()
  expect(w.commands()).toEqual(['set-phases'])
})

test('a directory the person adds under a temp folder still joins the run', async ($, on) => {
  const w = world(on, { engine: { status: STATUS, 'root-add': { ok: true, status: 'added', alias: 'extra', baseline: 'set', candidates: [] } } })
  await start($)
  await $.classic.DirectoryAdded({ directory: '/tmp/extra', source: 'slash_command' })
  expect(w.calls.find(call => call.args[0] === 'root-add')?.args).toEqual(['root-add', '/tmp/extra'])
})

test('a directory added to the session whose registration throws is shown, and the event goes on', async ($, on) => {
  const w = world(on, { engine: { status: STATUS }, existsFails: true })
  await start($)
  await $.classic.DirectoryAdded({ directory: '/extra', source: 'slash_command' })
  expect(w.logged.join('\n')).toContain('could not register /extra as a root of the run (')
})

test('add_root on a root that has no baseline yet settles it with the user', async ($, on) => {
  const unknown = summary({ roots: [{ alias: 'lib', path: '/lib', kind: 'dir', baseline: 'unknown', candidates: [] }] })
  const w = world(on, {
    engine: {
      'root-add': { ok: true, status: 'known', alias: 'lib', baseline: 'unknown' },
      status: { ok: true, run: unknown },
      'root-baseline': { ok: true, run: summary() },
    },
    choices: ['The current content is the baseline'],
  })
  await start($, true)
  expect(await callTool($, 'add_root', { path: '/lib' })).toContain('whose baseline the user just chose')
  expect(w.calls.filter(call => call.args[0] === 'root-baseline').map(call => call.args)).toEqual([['root-baseline', 'lib', '--current', '--run', 'r1']])
})

test('the band says working while Claude\'s main turn runs, and idle once it ended, whatever ended it', async ($, on) => {
  world(on, { engine: { attach: { ok: true, run: summary(), foreign_review: false, effort: '' }, status: STATUS, 'next-action': { ok: true, action: 'yield', reason: 'unchanged' } } })
  on('turn.start', (_, e) => e as never)
  await start($)
  const band = async (): Promise<string | undefined> => {
    const ui = await $.ui.mount({ plugin: 'adversarial-review-loop', component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10 } } as never)
    const text = (await ui.find({ type: 'Text', text: /phase 1/ }))?.text
    await ui.unmount()
    return text
  }
  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  expect(await band()).toContain('· working')
  await turnEnds($, { reason: 'aborted', isAborted: true })
  expect(await band()).toContain('· idle')
})

test('a turn draws the run again when its state file is not the save last drawn, and only then', async ($, on) => {
  let stamp = '5:1'
  const options = {
    engine: {
      attach: { ok: true, run: summary({ state_stamp: '5:1' }), foreign_review: false, effort: '' },
      status: () => ({ ok: true, run: summary({ state_stamp: stamp }) }),
      'next-action': { ok: true, action: 'yield', reason: 'unchanged' },
    },
    stateMtime: 5,
  }
  const w = world(on, options)
  on('turn.start', (_, e) => e as never)
  await start($)
  const statuses = (): number => w.calls.filter(call => call.args[0] === 'status').length
  const before = statuses()
  const turn = async (id: string): Promise<void> => {
    await $.turn.start({ text: 'go', turnId: id } as never)
  }
  await turn('t1')
  expect(statuses()).toBe(before)
  // Saved outside the mod; the engine still answers the save it read before that one.
  options.stateMtime = 9
  await turn('t2')
  expect(statuses()).toBe(before + 1)
  // The answer named the older save, so the newer one is still unseen.
  stamp = '9:1'
  await turn('t3')
  expect(statuses()).toBe(before + 2)
  await turn('t4')
  expect(statuses()).toBe(before + 2)
})
