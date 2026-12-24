/**
 * Host-half tests: URL mapping, binding persistence, privacy filtering, and the
 * `lib/` mirror. Run with `npm test` (Node's built-in runner, no dependencies).
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  answersText,
  canonicalSessionId,
  classifyGuestState,
  contentText,
  deleteBinding,
  describeToolCall,
  extractMessages,
  findOwner,
  formatQuestions,
  isHumanUserMessage,
  isQuestionReply,
  loadGuestSession,
  normalizeBindings,
  questionsOf,
  readBinding,
  readBindings,
  readBindingsOf,
  recordBinding,
  restrictAuthStorage,
  safeProviderId,
  saveGuestSession,
  setCredentialCipher,
  sessionFile,
  setStateDir,
  stateDir,
  toolCallBlocks,
  writeBinding,
} from '../src/index.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

let sandbox = ''

before(() => {
  // Put temporary state inside the workspace when provided, so restricted
  // Windows sandboxes (which deny writes to %TEMP%) can still run the suite.
  const base = process.env.DSH_TEST_TMPDIR ?? tmpdir()
  mkdirSync(base, { recursive: true })
  try {
    sandbox = mkdtempSync(join(base, 'dsh-context-webchat-'))
  } catch {
    const fallback = join(root, '.test-tmp')
    mkdirSync(fallback, { recursive: true })
    sandbox = mkdtempSync(join(fallback, 'dsh-context-webchat-'))
  }
  setStateDir(sandbox)
  // In-memory reversible cipher for unit tests (real OS DPAPI/keyring crypto is
  // exercised separately in security.test.mjs).
  const prefix = 'test-seal:'
  setCredentialCipher({
    scheme: 'test-in-memory-v1',
    seal: (text) => prefix + Buffer.from(text, 'utf8').toString('base64'),
    open: (data) => {
      if (!data.startsWith(prefix)) throw new Error('bad test seal prefix')
      return Buffer.from(data.slice(prefix.length), 'base64').toString('utf8')
    },
  })
})

after(() => {
  setCredentialCipher(null)
  rmSync(sandbox, { recursive: true, force: true })
})

describe('provider namespacing', () => {
  it('normalises a provider id for file and route use', () => {
    assert.equal(safeProviderId('glm-cn'), 'glm-cn')
    assert.equal(safeProviderId('  GLM-CN '), 'glm-cn')
    assert.equal(safeProviderId('qwen-intl'), 'qwen-intl')
    assert.equal(safeProviderId('../../etc'), '')
    assert.equal(safeProviderId(''), '')
    assert.equal(safeProviderId(undefined), '')
  })

  it('gives every provider its own session file under the renamed state dir', () => {
    assert.equal(stateDir(), sandbox)
    assert.equal(sessionFile('deepseek'), join(sandbox, 'sessions', 'deepseek.json'))
    assert.equal(sessionFile('glm-cn'), join(sandbox, 'sessions', 'glm-cn.json'))
    assert.equal(sessionFile('nope/../x'), join(sandbox, 'sessions', 'deepseek.json'))
  })

  it('reads version-1 bindings as DeepSeek ones', () => {
    assert.deepEqual(
      normalizeBindings({ version: 1, bindings: { s1: 'ds-1' } }),
      { s1: { deepseek: 'ds-1' } },
    )
    assert.deepEqual(
      normalizeBindings({ version: 2, bindings: { s1: { 'glm-cn': 'https://chatglm.cn/chat/a/b' } } }),
      { s1: { 'glm-cn': 'https://chatglm.cn/chat/a/b' } },
    )
  })
})

describe('message extraction', () => {
  it('keeps only text blocks, dropping reasoning by default', () => {
    assert.equal(
      contentText([
        { type: 'reasoning', text: 'private thinking' },
        { type: 'text', text: 'the answer' },
        { type: 'tool-call', name: 'bash', arguments: '{}' },
      ]),
      'the answer',
    )
  })

  it('keeps reasoning only when explicitly asked', () => {
    const content = [
      { type: 'reasoning', text: 'private thinking' },
      { type: 'text', text: 'the answer' },
    ]
    assert.equal(contentText(content, { includeReasoning: true }), 'private thinking\nthe answer')
    assert.equal(contentText(content), 'the answer')
  })

  it('reads tool-call blocks out of an assistant message', () => {
    assert.deepEqual(
      toolCallBlocks([
        { type: 'text', text: 'working' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
        { type: 'reasoning', text: 'hmm' },
      ]),
      [{ name: 'bash', arguments: '{"cmd":"ls"}' }],
    )
  })

  it('describes a tool call instead of emitting call syntax', () => {
    // The quoted text is pasted into another assistant's composer. A bare
    // `bash({"cmd":"ls"})` reads to a model as a function call it is being asked
    // to continue — it invites tool-call syntax back out of the other side, which
    // is the one thing a background quote must not do.
    assert.equal(
      describeToolCall('bash', '{"cmd":"ls"}'),
      '当时调用了工具「bash」，参数：{"cmd":"ls"}',
    )
    assert.equal(describeToolCall('bash', '{}'), '当时调用了工具「bash」，没有参数。')
    assert.equal(describeToolCall('', ''), '当时调用了工具「未命名工具 / unnamed tool」，没有参数。')
    // It must not be shaped like an invocation: no parenthesis right after the
    // name, which is what every tool-call protocol looks like.
    assert.equal(/^\w+\(/.test(describeToolCall('bash', '{"cmd":"ls"}')), false)
  })

  it('accepts only human turns', () => {
    assert.equal(isHumanUserMessage({ data: { source: { kind: 'user' } } }), true)
    assert.equal(isHumanUserMessage({ data: { source: { kind: 'agent-instructions' } } }), false)
    assert.equal(isHumanUserMessage({ data: { source: { kind: 'time-context' } } }), false)
    assert.equal(isHumanUserMessage({ data: {} }), false)
    assert.equal(isHumanUserMessage({}), false)
  })

  it('recognises a question reply as its own thing', () => {
    assert.equal(isQuestionReply({ data: { source: { kind: 'user-question-reply' } } }), true)
    assert.equal(isQuestionReply({ data: { source: { kind: 'user' } } }), false)
    assert.equal(isQuestionReply({}), false)
  })

  it('drops injected prompts, system, developer and tool events by default', () => {
    const rows = extractMessages([
      { seq: 1, type: 'user/message', data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'SECRET INSTRUCTIONS' }] } },
      { seq: 2, type: 'system/message', data: { content: [{ type: 'text', text: 'system' }] } },
      { seq: 3, type: 'developer/message', data: { content: [{ type: 'text', text: 'developer' }] } },
      { seq: 4, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
      { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: 'hi there' }] } } },
      { seq: 6, type: 'tool/call', data: { name: 'bash', arguments: '{}' } },
      { seq: 7, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'output' }] } } },
    ])
    assert.deepEqual(rows, [
      { id: '4:0', seq: 4, turn: 1, role: 'user', kind: 'user', text: 'hello' },
      { id: '5:0', seq: 5, turn: 1, role: 'assistant', kind: 'assistant', text: 'hi there' },
    ])
  })

  it('offers the agent questions and the human answers by default', () => {
    const rows = extractMessages([
      { seq: 1, type: 'assistant/message', data: { message: { content: [
        { type: 'text', text: 'One question first.' },
        { type: 'tool-call', id: 'c1', name: 'ask_user_question', arguments: '{}' },
      ] } } },
      { seq: 2, type: 'tool/call', data: { name: 'ask_user_question', callId: 'c1', arguments: JSON.stringify({ questions: [
        { id: 'q1', header: 'Confirm', question: 'Which layout?', options: [
          { label: 'Sidebar', description: 'right column' },
          { label: 'Center' },
        ] },
      ] }) } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'user-question-reply', callId: 'c1' }, content: [{ type: 'text', text: 'Sidebar, please' }] } },
    ])
    assert.deepEqual(rows, [
      // No human turn yet, so these rows belong to no turn rather than to a
      // turn 0 that the picker would then have to render as a real turn.
      { id: '1:0', seq: 1, turn: null, role: 'assistant', kind: 'assistant', text: 'One question first.' },
      { id: '2:0', seq: 2, turn: null, role: 'assistant', kind: 'question', text: 'Confirm：Which layout?\n  · Sidebar — right column\n  · Center' },
      { id: '3:0', seq: 3, turn: null, role: 'user', kind: 'answer', text: 'Sidebar, please' },
    ])
  })

  it('does not also list the asking tool call as a tool call', () => {
    const rows = extractMessages([
      { seq: 1, type: 'assistant/message', data: { message: { content: [
        { type: 'tool-call', id: 'c1', name: 'ask_user_question', arguments: '{}' },
      ] } } },
      { seq: 2, type: 'tool/call', data: { name: 'ask_user_question', callId: 'c1', arguments: JSON.stringify({ questions: [{ id: 'q', question: 'Q?' }] }) } },
    ], { advanced: true })
    assert.deepEqual(rows.map((row) => row.kind), ['question'])
  })

  it('adds thinking, tool calls, results, commands and summaries when advanced', () => {
    const events = [
      { seq: 1, type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: 'they want X' },
        { type: 'text', text: 'Sure.' },
      ] } } },
      { seq: 2, type: 'tool/call', data: { name: 'bash', callId: 'c2', arguments: '{"cmd":"ls"}' } },
      { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c2', role: 'tool', content: [{ type: 'text', text: 'file1\nfile2' }] } } },
      { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'c3', role: 'tool', content: [] }, error: { name: 'E', code: 'boom' } } },
      { seq: 5, type: 'todo/write', data: { todos: [
        { content: 'write code', status: 'completed' },
        { content: 'test', status: 'in_progress' },
        { content: 'ship', status: 'pending' },
      ] } },
      { seq: 6, type: 'command/run', data: { commandId: 'x', name: 'compact', args: '--now', source: 'user' } },
      { seq: 7, type: 'compaction/summary', data: { summary: [{ type: 'text', text: 'we did stuff' }] } },
    ]
    const rows = extractMessages(events, { advanced: true })
    assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
      ['assistant', 'Sure.'],
      ['reasoning', 'they want X'],
      // A tool call is described as something that already happened rather than
      // as `bash({"cmd":"ls"})`: a bare call reads to another model as a
      // function call it is being asked to continue, which is the opposite of
      // what a background quote should look like.
      ['tool-call', '当时调用了工具「bash」，参数：{"cmd":"ls"}'],
      ['tool-result', 'file1\nfile2'],
      ['tool-result', '⚠ {"name":"E","code":"boom"}'],
      ['todo', '[x] write code\n[~] test\n[ ] ship'],
      ['command', '/compact --now'],
      ['summary', 'we did stuff'],
    ])
    // The default set keeps the todo list — the agent's own plan, which the user
    // is already looking at — and drops only the raw machinery.
    assert.deepEqual(extractMessages(events).map((row) => row.kind), ['assistant', 'todo'])
  })

  it('gives every row its own id, even when one event yields several', () => {
    // An assistant message carries its text, its reasoning and one row per tool
    // call, so `seq` alone is not a row identity. The picker ticks rows by id:
    // keyed by seq, the rows that shared one also shared a single checkbox, and
    // they collided as React child keys — which is what made those rows feel
    // like they would not take a click.
    const rows = extractMessages([
      { seq: 9, type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: 'think' },
        { type: 'text', text: 'answer' },
        { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
        { type: 'tool-call', id: 'c2', name: 'bash', arguments: '{"cmd":"pwd"}' },
      ] } } },
    ], { advanced: true })
    assert.deepEqual(rows.map((row) => row.kind), ['assistant', 'reasoning', 'tool-call', 'tool-call'])
    assert.deepEqual(rows.map((row) => row.seq), [9, 9, 9, 9])
    assert.deepEqual(rows.map((row) => row.id), ['9:0', '9:1', '9:2', '9:3'])
  })

  it('skips empty messages and survives junk', () => {
    assert.deepEqual(extractMessages(null), [])
    assert.deepEqual(extractMessages([null, 7, { type: 'user/message' }]), [])
    assert.deepEqual(
      extractMessages([{ seq: 1, type: 'assistant/message', data: { message: { content: [] } } }]),
      [],
    )
    assert.deepEqual(extractMessages('nope'), [])
  })
})

describe('question parsing', () => {
  it('reads a batch with headers, options and multi-select', () => {
    assert.deepEqual(
      questionsOf(JSON.stringify({ questions: [
        { id: 'q1', header: 'Confirm', question: 'Which?', options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
        { id: 'q2', question: 'Extras?', multi_select: true },
      ] })),
      [
        { question: 'Which?', header: 'Confirm', options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
        { question: 'Extras?', multiSelect: true },
      ],
    )
  })

  it('returns nothing rather than throwing on junk', () => {
    assert.deepEqual(questionsOf('not json'), [])
    assert.deepEqual(questionsOf(''), [])
    assert.deepEqual(questionsOf(undefined), [])
    assert.deepEqual(questionsOf('{}'), [])
    assert.deepEqual(questionsOf('{"questions":[{"id":"q"}]}'), [])
    assert.deepEqual(questionsOf('{"questions":[null,"x",{"id":"q","question":"  "}]}'), [])
  })

  it('formats a batch for the picker and the blockquote', () => {
    assert.equal(
      formatQuestions(questionsOf(JSON.stringify({ questions: [
        { id: 'q', header: 'Confirm', question: 'Which?', options: [{ label: 'A', description: 'first' }, { label: 'B' }] },
      ] }))),
      'Confirm：Which?\n  · A — first\n  · B',
    )
    assert.equal(
      formatQuestions(questionsOf(JSON.stringify({
        questions: [{ id: 'q', question: 'Extras?', multi_select: true }],
      }))),
      'Extras?\n  · (可多选 / multiple choice)',
    )
  })
})

describe('bindings', () => {
  it('round-trips one Session', () => {
    assert.equal(readBinding('s1'), undefined)
    assert.equal(writeBinding('s1', 'ds-1'), true)
    assert.equal(readBinding('s1'), 'ds-1')
    // Rewriting the same pair is a no-op, so navigation can call it freely.
    assert.equal(writeBinding('s1', 'ds-1'), false)
  })

  it('keeps Sessions independent', () => {
    writeBinding('s2', 'ds-2')
    assert.equal(readBinding('s1'), 'ds-1')
    assert.equal(readBinding('s2'), 'ds-2')
    assert.equal(findOwner('ds-2'), 's2')
    assert.equal(findOwner('ds-1'), 's1')
    assert.equal(findOwner('ds-nope'), undefined)
  })

  it('forgets one binding without touching the others', () => {
    assert.equal(deleteBinding('s2'), true)
    assert.equal(deleteBinding('s2'), false)
    assert.equal(readBinding('s2'), undefined)
    assert.equal(readBinding('s1'), 'ds-1')
  })

  it('rejects nonsense keys and values', () => {
    assert.equal(writeBinding('', 'ds'), false)
    assert.equal(writeBinding('s3', ''), false)
    assert.equal(writeBinding(undefined, undefined), false)
    assert.equal(readBinding(undefined), undefined)
  })

  it('survives a corrupt file instead of throwing', () => {
    writeFileSync(join(sandbox, 'bindings.json'), '{ not json', 'utf8')
    assert.deepEqual(readBindings(), {})
    assert.equal(readBinding('s1'), undefined)
  })

  it('treats both spellings of a Session id as the same Session', () => {
    // DSH hands out the bare uuid from its event/query APIs and the
    // `session-<uuid>` form from its store. Keying on the raw string made a
    // Session look unbound depending on which one a caller held — and an
    // "unbound" Session gets sent to DeepSeek's root, which is what made the
    // binding look unreliable.
    assert.equal(canonicalSessionId('session-abc'), 'abc')
    assert.equal(canonicalSessionId('abc'), 'abc')
    assert.equal(canonicalSessionId('  abc  '), 'abc')
    assert.equal(canonicalSessionId(''), '')
    assert.equal(canonicalSessionId(undefined), '')

    assert.equal(writeBinding('session-abc', 'ds-abc'), true)
    assert.equal(readBinding('abc'), 'ds-abc')
    assert.equal(readBinding('session-abc'), 'ds-abc')
    assert.equal(findOwner('ds-abc'), 'abc')
    assert.equal(deleteBinding('abc'), true)
    assert.equal(readBinding('session-abc'), undefined)
  })

  it('canonicalises entries written by an older version', () => {
    writeFileSync(
      join(sandbox, 'bindings.json'),
      JSON.stringify({ version: 1, bindings: { 'session-old': 'ds-old' } }),
      'utf8',
    )
    assert.equal(readBinding('old'), 'ds-old')
    assert.equal(findOwner('ds-old'), 'old')
  })

  it('re-points a Session when its conversation changes', () => {
    // The user opening a different conversation should move the binding.
    assert.equal(writeBinding('s9', 'ds-first'), true)
    assert.equal(writeBinding('s9', 'ds-second'), true)
    assert.equal(readBinding('s9'), 'ds-second')
    assert.equal(findOwner('ds-first'), undefined)
  })

  it('refuses to steal a conversation another Session owns', () => {
    writeBinding('owner', 'ds-owned')
    assert.equal(writeBinding('thief', 'ds-owned'), false)
    assert.equal(readBinding('thief'), undefined)
    assert.equal(readBinding('owner'), 'ds-owned')
    assert.equal(findOwner('ds-owned'), 'owner')
  })

  it('keeps one conversation per provider for the same Session', () => {
    const ds = 'https://chat.deepseek.com/a/chat/s/ds-multi'
    const glm = 'https://chatglm.cn/chat/agent/glm-multi'
    assert.equal(writeBinding('multi', 'deepseek', ds), true)
    assert.equal(writeBinding('multi', 'glm-cn', glm), true)
    assert.equal(readBinding('multi', 'deepseek'), ds)
    assert.equal(readBinding('multi', 'glm-cn'), glm)
    assert.deepEqual(readBindingsOf('multi'), { deepseek: ds, 'glm-cn': glm })
    assert.equal(findOwner('deepseek', ds), 'multi')
    assert.equal(findOwner('glm-cn', glm), 'multi')
    // One provider can be forgotten without touching the other.
    assert.equal(deleteBinding('multi', 'deepseek'), true)
    assert.equal(readBinding('multi', 'deepseek'), undefined)
    assert.equal(readBinding('multi', 'glm-cn'), glm)
  })
})


describe('DSH 0.3 record shapes', () => {
  it('does not emit a tool call from both the assistant block and its standalone event', () => {
    const events = [
      { seq: 1, type: 'assistant/message', data: { message: { content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'I will read.' },
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a"}' },
      ] } } },
      { seq: 2, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: '{"path":"a"}' } },
      { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'A' }] } } },
    ]
    const rows = extractMessages(events, { advanced: true })
    assert.equal(rows.filter((row) => row.kind === 'tool-call').length, 1)
    assert.equal(rows.filter((row) => row.kind === 'tool-result').length, 1)
    assert.equal(rows.find((row) => row.kind === 'tool-call').seq, 2, 'the standalone tool/call is canonical')
  })

  it('still emits a tool call from older logs that have only the assistant block', () => {
    const rows = extractMessages([
      { seq: 1, type: 'assistant/message', data: { message: { content: [
        { type: 'tool-call', id: 'old-1', name: 'read', arguments: '{}' },
      ] } } },
    ], { advanced: true })
    assert.equal(rows.filter((row) => row.kind === 'tool-call').length, 1)
  })

  it('marks the current-shape question answer from tool/result as the human answer', () => {
    const args = JSON.stringify({ questions: [
      { id: 'a', header: 'Layout', question: 'Which?' },
      { id: 'b', question: 'Anything else?' },
    ] })
    const events = [
      { seq: 1, type: 'tool/call', data: { callId: 'q1', name: 'ask_user_question', arguments: args } },
      { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'q1', isError: false, content: [{ type: 'text', text: JSON.stringify({ answers: [
        { id: 'a', selected: ['Sidebar'], custom: '' },
        { id: 'b', selected: [], custom: 'please be brief' },
      ] }) }] } } },
    ]
    const rows = extractMessages(events)
    assert.deepEqual(rows.map((row) => [row.kind, row.text]), [
      ['question', 'Layout：Which?\nAnything else?'],
      ['answer', 'Layout：Sidebar\nAnything else?：please be brief'],
    ])
    assert.equal(rows[1].role, 'user')
    assert.equal(extractMessages(events, { advanced: true }).some((row) => row.kind === 'tool-result'), false, 'the answer is not also a raw tool result')
  })

  it('renders custom answers overriding a single choice and joining a multi choice', () => {
    assert.equal(answersText([{ id: 'x', question: 'Pick', header: '' }], JSON.stringify({ answers: [{ id: 'x', selected: ['A'], custom: 'B' }] })), 'Pick：A；B')
    assert.equal(answersText([{ id: 'x', header: 'H' }], JSON.stringify({ answers: [{ id: 'x', selected: [] }] })), 'H：（跳过）')
    assert.equal(answersText([{ id: 'x' }], 'not json'), '')
  })

  it('reads a compaction summary stored as content blocks and as an old string', () => {
    const modern = extractMessages([{ seq: 1, type: 'compaction/summary', data: { summary: [
      { type: 'text', text: 'handoff notes' },
    ] } }], { advanced: true })
    assert.equal(modern[0].kind, 'summary')
    assert.equal(modern[0].text, 'handoff notes')
    const legacy = extractMessages([{ seq: 1, type: 'compaction/summary', data: { summary: 'old summary' } }], { advanced: true })
    assert.equal(legacy[0].text, 'old summary')
  })

  it('ignores model-only replacement copies from rc.4 compaction', () => {
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'original' }] } },
      { seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'big original result' }] } } },
      { seq: 100, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 }, data: { message: { content: [{ type: 'text', text: 'short rewrite' }] } } },
      { seq: 101, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'checkpoint' }] } },
      { seq: 102, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'new question' }] } },
    ]
    const plain = extractMessages(events)
    assert.deepEqual(plain.map((row) => row.text), ['original', 'new question'])
    const advanced = extractMessages(events, { advanced: true })
    assert.equal(advanced.filter((row) => row.kind === 'tool-result').length, 1)
    assert.equal(advanced.find((row) => row.kind === 'tool-result').text, 'big original result')
  })
})

describe('structured binding decisions', () => {
  it('normalises conversation URLs before comparing and storing', () => {
    const first = recordBinding('s1', 'glm-cn', ' https://chatglm.cn/chat/group/abc#frag ')
    assert.equal(first.status, 'written')
    assert.equal(first.conversationRef, 'https://chatglm.cn/chat/group/abc')
    assert.equal(recordBinding('s1', 'glm-cn', 'https://chatglm.cn/chat/group/abc').status, 'unchanged')
    assert.equal(recordBinding('session-s2', 'glm-cn', 'https://chatglm.cn/chat/group/abc').status, 'conflict')
    assert.equal(recordBinding('s2', 'glm-cn', 'https://chatglm.cn/chat/group/abc').owner, 's1')
    assert.equal(readBinding('s2', 'glm-cn'), undefined)
  })

  it('treats the same URL on different providers as independent', () => {
    assert.equal(recordBinding('s1', 'kimi', 'https://www.kimi.com/chat/abc').status, 'written')
    assert.equal(recordBinding('s2', 'glm-cn', 'https://chatglm.cn/chat/group/abc').status, 'conflict')
    assert.equal(recordBinding('s2', 'qwen-cn', 'https://www.qianwen.com/qianwen/?sessionId=x').status, 'written')
  })

  it('does not delete every provider when an explicit provider is invalid', () => {
    recordBinding('s3', 'glm-cn', 'https://chatglm.cn/chat/group/z')
    assert.equal(deleteBinding('s3', '../bad'), false)
    assert.equal(readBinding('s3', 'glm-cn'), 'https://chatglm.cn/chat/group/z')
  })
})

describe('guest session snapshot', () => {
  it('round-trips storage and cookies', () => {
    saveGuestSession([['userToken', 'tok'], ['__appKit_userInfo', '{}']], 'a=1; b=2')
    const loaded = loadGuestSession()
    assert.deepEqual(loaded.storage, [['userToken', 'tok'], ['__appKit_userInfo', '{}']])
    assert.equal(loaded.cookie, 'a=1; b=2')
  })

  it('reports nothing saved rather than an empty shell', () => {
    saveGuestSession([], '')
    assert.equal(loadGuestSession(), null)
  })

  it('drops malformed storage entries', () => {
    saveGuestSession([['session_token', 'v'], ['session_bad'], 'nope', [1, 2], [null, null]], '', 'malformed-check')
    assert.deepEqual(loadGuestSession('malformed-check').storage, [['session_token', 'v']])
  })

  it('persists ciphertext only and keeps non-auth preferences out of storage', () => {
    saveGuestSession(
      [['userToken', 'SECRET_TOKEN_123'], ['selected_model', 'glm-4'], ['general_think_mode', '1']],
      'sid=SECRET_COOKIE_456',
      'cipher-check',
      { login: 'account' },
    )
    const onDisk = readFileSync(sessionFile('cipher-check'), 'utf8')
    assert.ok(!onDisk.includes('SECRET_TOKEN_123'), 'token leaked in plaintext on disk')
    assert.ok(!onDisk.includes('SECRET_COOKIE_456'), 'cookie leaked in plaintext on disk')
    assert.ok(!onDisk.includes('"storage":'), 'plaintext storage array written to disk')
    const envelope = JSON.parse(onDisk)
    assert.equal(envelope.version, 4)
    assert.equal(typeof envelope.sealed?.data, 'string')
    const loaded = loadGuestSession('cipher-check')
    assert.deepEqual(loaded.storage, [['userToken', 'SECRET_TOKEN_123']], 'non-auth preference must not be persisted')
    assert.equal(loaded.cookie, 'sid=SECRET_COOKIE_456')
  })
})


describe('classifying login state honestly', () => {
  const jwt = (claims) => 'h.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.s'
  it('classifies a GLM-style guest JWT pair as anonymous rather than a login', () => {
    const token = jwt({ is_guest: true, uid: 'guest-1' })
    const refresh = jwt({ is_guest: true, uid: 'guest-1' })
    assert.equal(classifyGuestState([], 'chatglm_token=' + token + '; chatglm_refresh_token=' + refresh), 'anonymous')
    assert.equal(classifyGuestState([['selected_model', 'glm-4']], 'chatglm_token=' + token), 'anonymous')
  })

  it('recognises an explicit non-guest claim, and stays unknown for opaque tokens', () => {
    assert.equal(classifyGuestState([], 'chatglm_token=' + jwt({ is_guest: false })), 'account')
    assert.equal(classifyGuestState([['userToken', 'opaque-token-value']], 'sid=1'), 'unknown')
  })

  it('never lets a guest save overwrite an account snapshot', () => {
    saveGuestSession([['userToken', 'opaque']], '', 'glm-cn', { login: 'account' })
    const guest = saveGuestSession([['selected_model', 'glm-4']], 'chatglm_token=' + jwt({ is_guest: true }), 'glm-cn', { login: 'anonymous' })
    assert.equal(guest.kept, true)
    const loaded = loadGuestSession('glm-cn')
    assert.equal(loaded.login, 'account')
    assert.deepEqual(loaded.storage, [['userToken', 'opaque']])
    assert.equal(loaded.cookie, '')
  })

  it('records the honest login kind on a new anonymous save and reports it back', () => {
    const saved = saveGuestSession([['selected_model', 'glm-4']], 'sid=guest', 'kimi', { login: 'anonymous' })
    assert.equal(saved.login, 'anonymous')
    assert.equal(saved.trusted, false)
    const loaded = loadGuestSession('kimi')
    assert.equal(loaded.login, 'anonymous')
    assert.equal(loaded.trusted, false)
  })

  it('reads a version-2 snapshot from a guest as anonymous when its JWTs say so', () => {
    const token = 'h.' + Buffer.from(JSON.stringify({ is_guest: true })).toString('base64url') + '.s'
    writeFileSync(sessionFile('qwen-cn'), JSON.stringify({ version: 2, provider: 'qwen-cn', storage: [['chatglm_token', token]], cookie: token }), 'utf8')
    const loaded = loadGuestSession('qwen-cn')
    assert.equal(loaded.login, 'anonymous')
    // Reading migrated the plaintext v2 file into a version-4 sealed file.
    const afterText = readFileSync(sessionFile('qwen-cn'), 'utf8')
    assert.ok(!afterText.includes(token), 'legacy plaintext file was not upgraded to ciphertext')
    assert.equal(JSON.parse(afterText).version, 4)
  })
})

describe('published lib/ mirror', () => {
  it('matches src/, so a git install needs no build step', () => {
    for (const [from, to] of [['index.js', 'index.js'], [join('client', 'index.js'), 'client.js']]) {
      const source = readFileSync(join(root, 'src', from), 'utf8')
      const published = readFileSync(join(root, 'lib', to), 'utf8')
      assert.equal(published, source, `lib/${to} is out of date; run: npm run build`)
    }
  })

  it('publishes every exported path as an existing regular file', () => {
    // Regression guard for the startup abort: the manifest exported
    // ./lib/client.js while the build wrote ./lib/client/index.js. DSH resolves
    // `exports["./client"]` as an exact file path with no index fallback, so the
    // client module registry threw MissingClientBundleError and the whole Host
    // boot failed — DSH would not open at all. Assert the path, not the bytes.
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    for (const [key, value] of Object.entries(manifest.exports)) {
      const relative = typeof value === 'string' ? value : value.default
      assert.equal(typeof relative, 'string', `exports["${key}"] must name a file`)
      assert.ok(
        existsSync(join(root, relative)),
        `exports["${key}"] points at ${relative}, which does not exist`,
      )
      assert.ok(
        statSync(join(root, relative)).isFile(),
        `exports["${key}"] must resolve to a regular file, not a directory`,
      )
    }
    assert.ok(statSync(join(root, manifest.main)).isFile(), 'main must be a regular file')
  })

  it('registers the browser bundle under the manifest name', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const client = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
    assert.ok(
      client.includes(`id: '${manifest.name}'`),
      'the browser bundle must load under the manifest name verbatim',
    )
    assert.match(client, /exports\.apply = apply/)
    assert.match(client, /exports\.inject = inject/)
    assert.match(client, /return module\.exports/)
  })

  it('patches the profile with the manifest name verbatim', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    assert.ok(
      patch.includes(`name: '${manifest.name}'`),
      'the bundle patch must insert the manifest name verbatim',
    )
  })

  it('ships no lifecycle script, so a git install needs no build approval', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    // `prepare`/`install` are what pnpm blocks behind allowBuilds; with lib/
    // committed there is nothing left for them to do.
    for (const script of ['prepare', 'preinstall', 'install', 'postinstall']) {
      assert.equal(
        manifest.scripts?.[script],
        undefined,
        `package.json must not declare a "${script}" script`,
      )
    }
  })
})
