/**
 * dsh-context-webchat — host half.
 *
 * Four jobs, all of them things only the Host process can do:
 *
 * 1. **Read the current DSH Session's messages.** The browser half shows a
 *    picker, but it cannot read another part of the app's own conversation
 *    without going through a Host route, and the Host already owns the
 *    authoritative event log through `ctx.sessionQuery`. `readSession()` returns
 *    one Session's complete raw event log; this half reduces it to the
 *    user/assistant messages a human would recognise, with the system,
 *    developer, tool and injected-prompt events dropped.
 *
 * 2. **Bind DSH Sessions to conversations on many chat sites.** The mapping is a
 *    plain JSON file under the user's own DSH home. It is the browser half that
 *    learns a conversation reference (the settled URL of the guest), and the
 *    Host that persists it, because a browser guest has no durable storage of
 *    its own. Bindings are keyed by DSH Session **and provider**, so one Session
 *    can remember a conversation on every site it has visited.
 *
 * 3. **Keep each site's login alive across restarts.** The shell hands every
 *    browser guest a **process-lifetime** session partition
 *    (`dsh-sidebar-browser-<uuid>`, no `persist:` prefix, a fresh name every
 *    run), so cookies and site storage die with the app. This half stores each
 *    guest's `localStorage` and `document.cookie`, captured by the browser half,
 *    in one snapshot per provider, and hands them back on the next run.
 *
 *    Note the honest limit: this Host runs as a plain Node child process
 *    (`ELECTRON_RUN_AS_NODE=1`), *not* inside Electron, so it cannot reach
 *    `session.fromPartition(...).cookies` and cannot carry **HttpOnly** cookies.
 *    Sites that keep a bearer token in `localStorage` restore cleanly; anything
 *    that keeps its credential in an HttpOnly cookie will ask for a login after
 *    each restart. See the README's known limitations.
 *
 * 4. **Report what is reachable**, so the browser half can explain itself when
 *    the desktop guest bridge is absent (a plain `dsh web` profile).
 *
 * No agent tools, no model calls, no outbound network of its own.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Stable cordis plugin name. */
export const name = 'context-webchat'

/** The web server is the only service this plugin needs. */
export const inject = ['webServer']

/** Route family; the browser half spells the same paths. */
export const ROUTES = {
  state: '/api/dsh-context-webchat/state',
  messages: '/api/dsh-context-webchat/messages',
  binding: '/api/dsh-context-webchat/binding',
  sessionRestore: '/api/dsh-context-webchat/session/restore',
  sessionSave: '/api/dsh-context-webchat/session/save',
  diag: '/api/dsh-context-webchat/diag',
}

/**
 * The most recent diagnostics snapshot posted by the browser half.
 *
 * The guest lives in a `<webview>` this plugin cannot inspect from the outside,
 * so when something misbehaves in there the only way to see it is to have the
 * page report on itself. The browser half posts counters and the last few
 * visibility transitions; this holds them until someone reads the route.
 * @type {object|null}
 */
let lastDiagnostics = null

/**
 * The plugin's private state directory. Overridable so tests never touch the
 * real profile directory.
 */
let stateDirOverride = null

/**
 * @returns the directory holding this plugin's JSON files.
 */
export function stateDir() {
  return stateDirOverride ?? join(homedir(), '.dsh', 'dsh-context-webchat')
}

/** Point the state directory somewhere else (tests only). @param dir - absolute path. */
export function setStateDir(dir) {
  stateDirOverride = dir
}

/**
 * The pre-rename directory, read only for migration.
 *
 * 0.9.1 and older wrote bindings and a single login snapshot here. Reading them
 * once means a rename does not cost the user their saved logins or conversation
 * bindings; new writes always go to {@link stateDir}.
 * @returns the legacy directory path.
 */
export function legacyStateDir() {
  return join(homedir(), '.dsh', 'dsh-deepseek-webchat')
}

/**
 * Reduce a provider id to something safe to use in a file name.
 * @param value - provider id from the browser half.
 * @returns the id, or '' when it is not a plausible provider id.
 */
export function safeProviderId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? id : ''
}

/** @returns the DSH-Session → conversation-binding mapping file path. */
export function bindingsFile() {
  return join(stateDir(), 'bindings.json')
}

/**
 * @param provider - provider id; defaults to DeepSeek for the legacy route.
 * @returns one provider's guest-session snapshot file path.
 */
export function sessionFile(provider = 'deepseek') {
  const id = safeProviderId(provider) || 'deepseek'
  return join(stateDir(), 'sessions', `${id}.json`)
}

/**
 * Read one JSON file, treating absence and corruption alike as "nothing saved".
 * @param file - absolute path.
 * @returns the parsed object, or null.
 */
export function readJsonFile(file) {
  try {
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Write one JSON file atomically, so a crash mid-write cannot leave a truncated
 * file that would read back as "nothing saved" and silently lose a login or a
 * whole set of bindings.
 * @param file - absolute path.
 * @param value - JSON-serialisable value.
 */
export function writeJsonFile(file, value) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, file)
}

//#region message extraction

/** The tool the agent calls to ask the human a question. */
export const ASK_TOOL = 'ask_user_question'

/**
 * Selectable row kinds.
 *
 * `user`, `assistant`, `question` and `answer` are the default set — the
 * conversation as a person reads it, including the questions the agent asked
 * them and the options those questions offered. The rest are opt-in through
 * the picker's advanced switch, because they are the machinery behind the
 * conversation rather than the conversation itself.
 */
export const KINDS = {
  user: 'user',
  assistant: 'assistant',
  question: 'question',
  answer: 'answer',
  reasoning: 'reasoning',
  toolCall: 'tool-call',
  toolResult: 'tool-result',
  todo: 'todo',
  command: 'command',
  summary: 'summary',
}

/** Kinds shown only when the picker's advanced switch is on. */
export const ADVANCED_KINDS = new Set([
  KINDS.reasoning, KINDS.toolCall, KINDS.toolResult, KINDS.command, KINDS.summary,
])

/**
 * Plain text of one content-block array.
 *
 * Only `text` blocks contribute by default. `reasoning` is the model's private
 * thinking: it is dropped unless the caller explicitly opts in, matching how the
 * harness itself extracts searchable text (see `extractSessionEventText` in
 * @deepseek-ai/dsh-session-query).
 * @param content - a message's content array.
 * @param options - `{ includeReasoning }` to keep thinking blocks.
 * @returns the joined text.
 */
export function contentText(content, options = {}) {
  if (!Array.isArray(content)) return ''
  const includeReasoning = options.includeReasoning === true
  const parts = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text.trim())
    else if (includeReasoning && block.type === 'reasoning' && typeof block.text === 'string') {
      parts.push(block.text.trim())
    }
  }
  return parts.filter(Boolean).join('\n')
}

/**
 * The `tool-call` blocks of one assistant message.
 *
 * Tool calls are recorded inside the assistant's own content array
 * (`{ type: 'tool-call', id, name, arguments }`), not as a separate message, so
 * they are read from there rather than from a `tool/call` event.
 * @param content - an assistant message's content array.
 * @returns the tool-call blocks.
 */
export function toolCallBlocks(content) {
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    if (block.type !== 'tool-call') continue
    blocks.push({
      name: typeof block.name === 'string' ? block.name : '',
      arguments: typeof block.arguments === 'string' ? block.arguments : '',
    })
  }
  return blocks
}

/**
 * Whether a `user/message` event is something the human actually typed.
 *
 * DSH records injected context — agent instructions, skill catalogs, goal
 * rounds, time context, compaction checkpoints, team and webhook deliveries —
 * as `user/message` events too, distinguished by `data.source.kind`. Only
 * `kind === 'user'` (and its RPC variant, which also reports `kind: 'user'`) is
 * the person at the keyboard, which is exactly the set the acceptance criteria
 * call "消息" and the privacy rules call "not system prompts".
 * @param event - one raw session event.
 * @returns true for a human turn.
 */
export function isHumanUserMessage(event) {
  const source = event?.data?.source
  return typeof source === 'object' && source !== null && source.kind === 'user'
}

/**
 * Whether a `user/message` event is the human's answer to an agent question.
 *
 * These arrive as ordinary user messages tagged
 * `source.kind === 'user-question-reply'`, so the plain human filter above
 * drops them. They belong in the default set: a question without its answer is
 * half a decision, and the answer is often the part worth quoting.
 * @param event - one raw session event.
 * @returns true for a question reply.
 */
export function isQuestionReply(event) {
  const source = event?.data?.source
  return typeof source === 'object' && source !== null && source.kind === 'user-question-reply'
}

/**
 * Read a question batch out of an `ask_user_question` call's arguments.
 *
 * Mirrors `questionsOf` in @deepseek-ai/dsh-user-questions: the arguments are a
 * JSON string, and each question carries an id, the question text, an optional
 * header, optional options (`{ label, description }`), and an optional
 * `multi_select` flag that the service renames to `multiSelect`.
 * @param argumentsText - raw JSON arguments from the event.
 * @returns the questions, or `[]` when unreadable.
 */
export function questionsOf(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText.trim() === '') return []
  let parsed
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    return []
  }
  const questions = parsed?.questions
  return questionsOfValue(questions)
}

/**
 * The question batch with each entry's original `id` retained, so an answer
 * batch (which refers to questions by id) can be matched back to its prompt.
 * @param argumentsText - the asking call's raw JSON arguments.
 * @returns `{ id, header?, question }[]`, or [] for junk.
 */
function rawQuestionsOf(argumentsText) {
  if (typeof argumentsText !== 'string' || argumentsText.trim() === '') return []
  let parsed
  try {
    parsed = JSON.parse(argumentsText)
  } catch {
    return []
  }
  const questions = parsed?.questions
  if (!Array.isArray(questions)) return []
  const out = []
  for (const question of questions) {
    if (typeof question !== 'object' || question === null) continue
    const text = typeof question.question === 'string' ? question.question.trim() : ''
    const id = typeof question.id === 'string' ? question.id : ''
    if (text === '' || id === '') continue
    const header = typeof question.header === 'string' ? question.header.trim() : ''
    out.push(header === '' ? { id, question: text } : { id, header, question: text })
  }
  return out
}

/** @param questions - the raw questions array. @returns normalized display rows. */
function questionsOfValue(questions) {
  if (!Array.isArray(questions)) return []
  const out = []
  for (const question of questions) {
    if (typeof question !== 'object' || question === null) continue
    const text = typeof question.question === 'string' ? question.question.trim() : ''
    if (text === '') continue
    const row = { question: text }
    if (typeof question.header === 'string' && question.header.trim() !== '') {
      row.header = question.header.trim()
    }
    if (Array.isArray(question.options)) {
      const options = []
      for (const option of question.options) {
        if (typeof option !== 'object' || option === null) continue
        const label = typeof option.label === 'string' ? option.label.trim() : ''
        if (label === '') continue
        const entry = { label }
        if (typeof option.description === 'string' && option.description.trim() !== '') {
          entry.description = option.description.trim()
        }
        options.push(entry)
      }
      if (options.length > 0) row.options = options
    }
    if (question.multi_select === true) row.multiSelect = true
    out.push(row)
  }
  return out
}

/**
 * Render a question batch as the text the picker shows and quotes.
 * @param questions - the batch from {@link questionsOf}.
 * @returns one block of readable lines.
 */
export function formatQuestions(questions) {
  const lines = []
  for (const question of questions) {
    const head = question.header === undefined ? '' : question.header + '：'
    lines.push(head + question.question)
    for (const option of question.options ?? []) {
      const suffix = option.description === undefined ? '' : ' — ' + option.description
      lines.push('  · ' + option.label + suffix)
    }
    if (question.multiSelect === true) lines.push('  · (可多选 / multiple choice)')
  }
  return lines.join('\n')
}

/**
 * Render the answers the harness recorded in an `ask_user_question` tool
 * result as the human-readable rows the picker offers.
 *
 * DSH 0.3 no longer writes a separate `user-question-reply` message: the
 * agent's question is a `tool/call` and the answer settles as a `tool/result`
 * whose text is `{"answers":[{"id","selected":[...],"custom":"..."}]}` in the
 * question batch's order. Only successful, parseable batches become rows; a
 * pending or failed call simply has no answer yet. Custom text overrides a
 * single choice and supplements a multi-select, so both are joined here.
 * @param questions - the batch parsed from the asking call, with ids retained.
 * @param resultText - the result message's joined text.
 * @returns one line per answered/skipped question, or '' when not an answer.
 */
export function answersText(questions, resultText) {
  if (!Array.isArray(questions) || typeof resultText !== 'string') return ''
  let parsed
  try {
    parsed = JSON.parse(resultText)
  } catch {
    return ''
  }
  const answers = parsed?.answers
  if (!Array.isArray(answers)) return ''
  const byId = new Map()
  for (const question of questions) {
    if (typeof question.id !== 'string' || question.id === '') continue
    const label = typeof question.header === 'string' && question.header.trim() !== ''
      ? question.header.trim()
      : question.question
    if (typeof label === 'string' && label.trim() !== '') byId.set(question.id, label.trim())
  }
  const lines = []
  for (const answer of answers) {
    if (typeof answer !== 'object' || answer === null || typeof answer.id !== 'string') continue
    const label = byId.get(answer.id)
    if (label === undefined) continue
    const selected = Array.isArray(answer.selected)
      ? answer.selected.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
      : []
    const custom = typeof answer.custom === 'string' ? answer.custom.trim() : ''
    const parts = []
    if (custom !== '' && selected.length > 0) parts.push(selected.join('、') + '；' + custom)
    else if (custom !== '') parts.push(custom)
    else if (selected.length > 0) parts.push(selected.join('、'))
    lines.push(label + '：' + (parts.length > 0 ? parts.join('；') : '（跳过）'))
  }
  return lines.join('\n')
}

/**
 * Describe one tool call as prose rather than as a protocol-shaped call.
 *
 * The quoted text is going to be pasted into another assistant's composer, and
 * a bare `bash({"cmd":"ls"})` reads to a model as *a function call it is being
 * asked to continue* — it invites the other side to answer with tool-call syntax
 * of its own, which is exactly what "do not act like an agent" is trying to
 * avoid. So the same information is written as a sentence about something that
 * already happened: a record, in the past tense, with the tool name in quotes
 * and the arguments kept as data.
 * @param name - the tool's name, as the log recorded it.
 * @param argumentsText - its raw JSON arguments.
 * @returns one line of readable text.
 */
export function describeToolCall(name, argumentsText) {
  const tool = String(name ?? '').trim() === '' ? '未命名工具 / unnamed tool' : String(name).trim()
  const args = clip(argumentsText, 800)
  if (args === '' || args === '{}') return '当时调用了工具「' + tool + '」，没有参数。'
  return '当时调用了工具「' + tool + '」，参数：' + args
}

/** Truncate long single-line payloads so a picker row stays readable. */
function clip(text, limit = 2000) {
  const value = String(text ?? '').trim()
  return value.length <= limit ? value : value.slice(0, limit) + ' …'
}

/**
 * How much of one row's text is worth sending to the picker.
 *
 * A row is a one-line-tall box that the reader scrolls past; 4000 characters is
 * already far more than anyone reads there, and the rows that exceed it are
 * tool results and reasoning blobs of 40–50 KB. Measured on a real session: the
 * advanced row set was **8.9 MB of JSON** for 8770 rows, dominated by exactly
 * those few huge rows. Capping them at 4000 took it to 6.5 MB, and combined with
 * the payload budget below the panel no longer has to move ten megabytes through
 * the HTTP route and into a React list on every open.
 */
const MAX_ROW_CHARS = 4000

/**
 * Rough cap on the total text a single `messages` response may carry.
 *
 * The picker pages backwards from the newest rows, so when a session is bigger
 * than this the *newest* rows are the ones worth keeping: the oldest are dropped
 * and the count is reported, which is the same information the "load earlier"
 * button already conveys. 2 MB of text is ~5000 default rows or ~500 advanced
 * ones — more than a picker session ever needs to show.
 */
const MAX_PAYLOAD_CHARS = 2 * 1000 * 1000

/**
 * Enforce the per-row cap and the payload budget on extracted rows.
 *
 * The budget drops from the *old* end, because the list opens on the newest rows.
 * @param rows - rows from {@link extractMessages}.
 * @returns `{ rows, dropped }` — the rows to send and how many were left out.
 */
export function boundRows(rows) {
  if (!Array.isArray(rows)) return { rows: [], dropped: 0 }
  let budget = MAX_PAYLOAD_CHARS
  const kept = []
  let dropped = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    let text = row.text
    if (text.length > MAX_ROW_CHARS) text = text.slice(0, MAX_ROW_CHARS) + ' …'
    if (text.length > budget && kept.length > 0) {
      // Out of budget: everything older than this is dropped as well, so the
      // surviving rows are always one contiguous newest-first suffix.
      dropped = index + 1
      break
    }
    budget -= text.length
    kept.push(text === row.text ? row : { ...row, text })
  }
  // `kept` was filled newest-first; the caller wants log order.
  kept.reverse()
  return { rows: kept, dropped }
}

/**
 * Reduce one Session's raw event log to the rows a human would recognise.
 *
 * Default set: the human's turns, the assistant's replies, the questions the
 * agent asked the human (with their options), and the human's answers to them.
 * Advanced set: the assistant's reasoning, its tool calls, the tool results,
 * todo lists, slash commands, and compaction summaries.
 *
 * Deliberately excluded in both modes: `system/message`, `developer/message`,
 * injected `user/message` context (agent instructions, time context, goals,
 * compaction checkpoints, team deliveries), approval records, and the raw
 * request headers — the same exclusions the privacy section documents.
 *
 * @param events - raw events from `ctx.sessionQuery.readSession`.
 * @param options - `{ advanced }` to include the machinery rows.
 * @returns `{ id, seq, turn, role, kind, text }` rows in log order, empty ones
 *   dropped. `id` is unique per row; `seq` is the event it came from and is
 *   not unique (see the ordinal pass at the end); `turn` is the 1-based turn
 *   each row belongs to, and `0` for anything logged before the first turn.
 */
export function extractMessages(events, options = {}) {
  if (!Array.isArray(events)) return []
  const advanced = options.advanced === true
  const rows = []

  // DSH 0.3 records every tool call twice: once as a `tool-call` content block
  // inside the assistant's `assistant/message`, and once as its own `tool/call`
  // event carrying the same `callId`. Emitting both produced two advanced rows
  // per call. The `tool/call` event is the canonical record (it also carries
  // the arguments and drives the question rows), so the blocks whose call was
  // recorded separately are skipped. Logs from older DSH builds that only
  // contain the block still get their row from the block.
  const recordedCalls = new Set()
  /** Asking calls, so their result can be rendered as the human's answer. */
  const askCalls = new Map()
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    if (event.type !== 'tool/call') continue
    const callId = event.data?.callId
    if (typeof callId !== 'string' || callId === '') continue
    recordedCalls.add(callId)
    if (event.data?.name === ASK_TOOL) {
      const questions = rawQuestionsOf(event.data?.arguments)
      if (questions.length > 0) askCalls.set(callId, questions)
    }
  }
  const emittedCalls = new Set()

  /** Assistant text, plus the advanced-only reasoning and tool-call blocks. */
  const pushAssistant = (event, content) => {
    const text = contentText(content)
    if (text !== '') rows.push({ seq: event.seq, role: 'assistant', kind: KINDS.assistant, text })
    if (!advanced) return
    // Reasoning blocks are read directly rather than through `contentText`,
    // which merges text and thinking into one string; the two are separate
    // rows here so a reader can quote the answer without the deliberation.
    const thinking = []
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'reasoning' && typeof block.text === 'string') {
          const value = block.text.trim()
          if (value !== '') thinking.push(value)
        }
      }
    }
    if (thinking.length > 0) {
      rows.push({ seq: event.seq, role: 'assistant', kind: KINDS.reasoning, text: thinking.join('\n') })
    }
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (typeof block !== 'object' || block === null || block.type !== 'tool-call') continue
      const callId = typeof block.id === 'string' ? block.id : ''
      // A separately recorded call is emitted from its `tool/call` event.
      if (callId !== '' && recordedCalls.has(callId)) continue
      const callName = typeof block.name === 'string' ? block.name : ''
      if (callName === ASK_TOOL) continue // rendered as the question row instead
      if (callId !== '') emittedCalls.add(callId)
      rows.push({
        seq: event.seq,
        role: 'assistant',
        kind: KINDS.toolCall,
        text: describeToolCall(callName, typeof block.arguments === 'string' ? block.arguments : ''),
      })
    }
  }

  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    // DSH 0.3 compaction/image-offload rewrites old messages as replacement
    // events (`surfaceOp: {op:'replace',...}`). They are model-input copies,
    // not new turns: the append-origin events remain the durable transcript.
    // Emitting both showed every rewritten tool result twice under different
    // seq numbers (and made the picker quote a tool output that was already
    // shown, or an internal compaction checkpoint instead of the user's words).
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue

    if (event.type === 'user/message') {
      if (isQuestionReply(event)) {
        const text = contentText(event.data?.content)
        if (text !== '') rows.push({ seq: event.seq, role: 'user', kind: KINDS.answer, text })
        continue
      }
      if (!isHumanUserMessage(event)) continue
      const text = contentText(event.data?.content)
      if (text !== '') rows.push({ seq: event.seq, role: 'user', kind: KINDS.user, text })
      continue
    }

    if (event.type === 'assistant/message') {
      pushAssistant(event, event.data?.message?.content)
      continue
    }

    // The agent's question is a tool call, so it is read from `tool/call`
    // rather than from a message — and it is a default row, not advanced.
    if (event.type === 'tool/call') {
      if (event.data?.name === ASK_TOOL) {
        const questions = questionsOf(event.data?.arguments)
        if (questions.length > 0) {
          rows.push({
            seq: event.seq, role: 'assistant', kind: KINDS.question,
            text: formatQuestions(questions),
          })
        }
        continue
      }
      if (advanced) {
        const callId = typeof event.data?.callId === 'string' ? event.data.callId : ''
        if (callId !== '' && emittedCalls.has(callId)) continue
        if (callId !== '') emittedCalls.add(callId)
        rows.push({
          seq: event.seq, role: 'assistant', kind: KINDS.toolCall,
          text: describeToolCall(event.data?.name ?? 'tool', event.data?.arguments),
        })
      }
      continue
    }

    // A todo list is the agent's own plan, which the user is already looking at
    // on screen, so it is offered by default rather than hidden behind the
    // advanced switch the way its raw tool traffic is.
    if (event.type === 'todo/write') {
      const todos = event.data?.todos
      if (!Array.isArray(todos)) continue
      const lines = []
      for (const todo of todos) {
        if (typeof todo !== 'object' || todo === null) continue
        const content = typeof todo.content === 'string' ? todo.content.trim() : ''
        if (content === '') continue
        const mark = todo.status === 'completed' ? '[x]' : todo.status === 'in_progress' ? '[~]' : '[ ]'
        lines.push(mark + ' ' + content)
      }
      if (lines.length > 0) {
        rows.push({ seq: event.seq, role: 'assistant', kind: KINDS.todo, text: lines.join('\n') })
      }
      continue
    }

    if (event.type === 'tool/result') {
      const message = event.data?.message
      const callId = typeof message?.toolCallId === 'string'
        ? message.toolCallId
        : (typeof message?.source?.callId === 'string' ? message.source.callId : '')
      const asked = callId === '' ? undefined : askCalls.get(callId)
      if (asked !== undefined) {
        if (message?.isError !== true && event.data?.error === undefined) {
          const answered = answersText(asked, contentText(message?.content))
          if (answered !== '') rows.push({ seq: event.seq, role: 'user', kind: KINDS.answer, text: answered })
        }
        continue
      }
      if (!advanced) continue
      const text = contentText(message?.content)
      const failed = message?.isError === true || event.data?.error !== undefined
      const body = text === '' ? clip(JSON.stringify(event.data?.error ?? ''), 400) : text
      if (body !== '') {
        rows.push({
          seq: event.seq, role: 'tool', kind: KINDS.toolResult,
          text: (failed ? '⚠ ' : '') + body,
        })
      }
      continue
    }

    if (!advanced) continue

    if (event.type === 'command/run') {
      const name = typeof event.data?.name === 'string' ? event.data.name : ''
      const args = typeof event.data?.args === 'string' ? event.data.args : ''
      const text = ('/' + name + (args === '' ? '' : ' ' + args)).trim()
      if (text !== '/') rows.push({ seq: event.seq, role: 'user', kind: KINDS.command, text })
      continue
    }

    if (event.type === 'command/done') {
      const text = contentText(event.data?.text === undefined ? [] : [{ type: 'text', text: event.data.text }])
      const body = text === '' ? String(event.data?.kind ?? '') : text
      if (body !== '') rows.push({ seq: event.seq, role: 'tool', kind: KINDS.command, text: body })
      continue
    }

    if (event.type === 'compaction/summary') {
      // Current DSH stores a content-block array; older logs stored a string.
      const raw = event.data?.summary
      const text = typeof raw === 'string' ? raw.trim() : contentText(raw)
      if (text !== '') rows.push({ seq: event.seq, role: 'assistant', kind: KINDS.summary, text })
    }
  }

  // One event can yield several rows — an assistant message carries its text
  // *and* its reasoning *and* one row per tool call — so `seq` does not
  // identify a row. The picker ticks rows by `id` and hands it to React as the
  // child key; keying by `seq` made the rows that share one share a checkbox
  // (ticking any of them ticked all of them) and collide as React keys, which
  // is what made those rows feel like they would not take a click.
  //
  // The ordinal is per `seq` and derived from log order, so it is stable across
  // re-reads of the same session, and a row dropped off the front by the size
  // cap cannot shift the ids of the rows after it.
  const ordinals = new Map()
  for (const row of rows) {
    const ordinal = ordinals.get(row.seq) ?? 0
    ordinals.set(row.seq, ordinal + 1)
    row.id = row.seq + ':' + ordinal
  }

  // Turns, for the picker's turn view: a turn opens at a human turn and runs
  // until the next one. Only `kind === 'user'` opens one — a question *answer*
  // is also a `user/message` but it belongs to the turn that asked, so opening
  // a turn there would split one exchange into two.
  //
  // `null` for rows logged before the first human turn (a compaction summary or
  // an assistant greeting): they belong to no turn, and the picker's turn view
  // shows them under the message view's rules rather than inventing turn 0.
  //
  // Numbered here rather than in the browser half because this is where the log
  // order is known, and because `boundRows` copies rows rather than renumbering
  // them: computing it here means a row keeps its turn even after the size cap
  // drops the oldest rows.
  let turn = 0
  for (const row of rows) {
    if (row.kind === KINDS.user) turn += 1
    row.turn = turn === 0 ? null : turn
  }

  return rows
}

//#endregion

//#region HTTP helpers

/**
 * Read and parse a JSON request body.
 * @param req - incoming request.
 * @param limit - maximum accepted byte length.
 * @returns the parsed body, or null when absent/oversized/malformed.
 */
export async function readJsonBody(req, limit = 4 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  if (size === 0) return null
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/**
 * Answer one request with JSON.
 * @param res - response to write.
 * @param status - HTTP status code.
 * @param body - JSON-serialisable body.
 */
export function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** @returns the value of one query parameter, or undefined. */
function queryParam(url, key) {
  try {
    return new URL(url, 'http://127.0.0.1').searchParams.get(key) ?? undefined
  } catch {
    return undefined
  }
}

//#endregion

//#region binding store

/**
 * Give a conversation reference its one stored form.
 *
 * A reference is either a provider URL or, for version-1 DeepSeek entries, a
 * bare conversation id. URLs lose any fragment and are re-serialised by the
 * WHATWG parser, so `https://host/chat/x#` and `https://host/chat/x` are the
 * same conversation instead of two look-alikes that break ownership checks.
 * @param value - raw conversation reference.
 * @returns the normalised reference, or '' when empty / not a string.
 */
export function normalizeConversationRef(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      url.hash = ''
      return url.href
    } catch {
      return trimmed
    }
  }
  return trimmed
}

/**
 * Reduce a DSH Session id to one canonical form.
 *
 * DSH names the same Session two ways: its event and query APIs hand out the
 * bare uuid (`e07a9659-…`), while the session store names the directory
 * `session-e07a9659-…`. A plugin sees whichever form its caller happens to hold,
 * so keying the map on the raw string made a Session look unbound depending on
 * where the id came from — and an unbound Session gets sent to DeepSeek's root,
 * which is what made the binding look unreliable. Both forms reduce to the bare
 * uuid, so either one finds the same entry.
 * @param value - a Session id in either form.
 * @returns the canonical id, or '' when there is none.
 */
export function canonicalSessionId(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return trimmed.startsWith('session-') ? trimmed.slice('session-'.length) : trimmed
}

/**
 * Normalise one stored binding map.
 *
 * Version 1 stored a bare conversation id per Session, because DeepSeek was the
 * only site. Version 2 stores a provider → conversation reference map per
 * Session. Both shapes are accepted: a string is read as a DeepSeek binding, so
 * an upgrade does not lose what the user had open.
 * @param raw - parsed `bindings.json`.
 * @returns `{ [dshSessionId]: { [provider]: conversationRef } }`.
 */
export function normalizeBindings(raw) {
  const map = raw?.bindings
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return {}
  const out = {}
  for (const [key, value] of Object.entries(map)) {
    const canonical = canonicalSessionId(key)
    if (canonical === '') continue
    if (typeof value === 'string') {
      const legacy = normalizeConversationRef(value)
      if (legacy !== '') out[canonical] = { deepseek: legacy }
      continue
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
    const byProvider = {}
    for (const [provider, ref] of Object.entries(value)) {
      const id = safeProviderId(provider)
      if (id === '') continue
      const normalized = normalizeConversationRef(ref)
      if (normalized !== '') byProvider[id] = normalized
    }
    if (Object.keys(byProvider).length > 0) out[canonical] = byProvider
  }
  return out
}

/**
 * @returns every Session's provider → conversation map, canonically keyed.
 *
 * The pre-rename file is read when the new one does not exist yet, so the first
 * launch after the rename still knows the user's history.
 */
export function readBindings() {
  let file = bindingsFile()
  if (!existsSync(file)) {
    // Migration is for real installs only; a test that overrides the state dir
    // must never read the developer's own profile data.
    const legacy = stateDirOverride === null ? join(legacyStateDir(), 'bindings.json') : ''
    if (legacy !== '' && existsSync(legacy)) file = legacy
    else return {}
  }
  return normalizeBindings(readJsonFile(file))
}

/**
 * @param dshSessionId - DSH Session id, in either form.
 * @param provider - provider id.
 * @returns the bound conversation reference, or undefined.
 */
export function readBinding(dshSessionId, provider = 'deepseek') {
  const id = safeProviderId(provider)
  if (id === '') return undefined
  const byProvider = readBindings()[canonicalSessionId(dshSessionId)]
  if (byProvider === undefined) return undefined
  const value = byProvider[id]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * @param dshSessionId - DSH Session id, in either form.
 * @returns that Session's provider → conversation map, or an empty object.
 */
export function readBindingsOf(dshSessionId) {
  return readBindings()[canonicalSessionId(dshSessionId)] ?? {}
}

/**
 * Record one binding, so this Session follows the conversation it was last in.
 *
 * Rewriting the same pair is a no-op, so the browser half can call this on every
 * navigation without churning the disk. A conversation already claimed by a
 * *different* Session on the **same provider** is refused: a guest landing in
 * someone else's conversation must not quietly steal its binding. Re-pointing
 * this Session at a conversation nobody owns is allowed, and is how "the current
 * conversation changed, so follow it" works.
 * @param dshSessionId - DSH Session id, in either form.
 * @param provider - provider id.
 * @param conversationRef - a provider URL (absolute) or a legacy bare id.
 * @returns true when the file changed.
 */
export function writeBinding(dshSessionId, provider, conversationRef) {
  return recordBinding(dshSessionId, provider, conversationRef).status === 'written'
}

/**
 * Record one binding, reporting why nothing was written as well as whether it
 * changed.
 *
 * `writeBinding`'s boolean cannot tell "already stored" from "refused because
 * another Session owns that conversation" — and a caller that reads `false` as
 * a benign no-op ends up trusting a binding the host never accepted.  Every
 * write goes through here so the route can answer conflict, invalid input and
 * unchanged with distinct results.
 *
 * A conversation already claimed by a *different* Session on the **same
 * provider** is refused with `{ status: 'conflict', owner }`. Re-pointing this
 * Session at a conversation nobody owns is allowed, and is how "the current
 * conversation changed, so follow it" works.
 * @param dshSessionId - DSH Session id, in either form.
 * @param provider - provider id.
 * @param conversationRef - a provider URL (absolute) or a legacy bare id.
 * @returns `{ status, conversationRef, owner? }` where status is one of
 *   `written`, `unchanged`, `conflict` or `invalid`.
 */
export function recordBinding(dshSessionId, provider, conversationRef) {
  // Version-1 callers passed `(sessionId, conversationId)`. Keep that spelling
  // working while the browser half migrates to the provider-aware one.
  if (conversationRef === undefined) {
    conversationRef = provider
    provider = 'deepseek'
  }
  const dsh = canonicalSessionId(dshSessionId)
  const id = safeProviderId(provider)
  const normalized = normalizeConversationRef(conversationRef)
  if (dsh === '' || id === '' || normalized === '') {
    return { status: 'invalid', conversationRef: normalized }
  }
  const bindings = readBindings()
  const mine = bindings[dsh] ?? {}
  if (mine[id] === normalized) return { status: 'unchanged', conversationRef: normalized }
  for (const [owner, byProvider] of Object.entries(bindings)) {
    if (owner !== dsh && byProvider[id] === normalized) {
      return { status: 'conflict', owner, conversationRef: normalized }
    }
  }
  bindings[dsh] = { ...mine, [id]: normalized }
  writeJsonFile(bindingsFile(), { version: 2, bindings })
  return { status: 'written', conversationRef: normalized }
}

/**
 * Find which DSH Session owns a conversation on one provider.
 *
 * The browser half needs this before it can tell whether the guest is already
 * sitting in *this* Session's conversation or in one belonging to a Session the
 * user has since switched away from — the difference between adopting the page
 * and leaving it alone.
 * @param provider - provider id.
 * @param conversationRef - a provider URL (absolute) or a legacy bare id.
 * @returns the owning DSH Session id, or undefined.
 */
export function findOwner(provider, conversationRef) {
  if (conversationRef === undefined) {
    conversationRef = provider
    provider = 'deepseek'
  }
  const id = safeProviderId(provider)
  const normalized = normalizeConversationRef(conversationRef)
  if (id === '' || normalized === '') return undefined
  const bindings = readBindings()
  for (const [dshSessionId, byProvider] of Object.entries(bindings)) {
    if (byProvider[id] === normalized) return dshSessionId
  }
  return undefined
}

/**
 * Forget one Session's binding(s).
 * @param dshSessionId - DSH Session id, in either form.
 * @param provider - optional provider id; omit to forget every site.
 * @returns true when something was removed.
 */
export function deleteBinding(dshSessionId, provider) {
  const dsh = canonicalSessionId(dshSessionId)
  if (dsh === '') return false
  // `undefined` means "every provider"; an explicit but invalid id must not
  // fall through to that same destructive branch.
  const id = provider === undefined ? '' : safeProviderId(provider)
  if (provider !== undefined && id === '') return false
  const bindings = readBindings()
  const mine = bindings[dsh]
  if (mine === undefined) return false
  let removed = false
  if (id === '') {
    removed = true
    delete bindings[dsh]
  } else if (id in mine) {
    removed = true
    delete mine[id]
    if (Object.keys(mine).length === 0) delete bindings[dsh]
    else bindings[dsh] = mine
  }
  if (!removed) return false
  writeJsonFile(bindingsFile(), { version: 2, bindings })
  return true
}

//#endregion

//#region guest session snapshot

/**
/**
 * Which kind of browser state a snapshot holds, as far as can be honestly
 * known.
 *
 * - `account`: an explicit account sign-in was observed. For GLM that is its
 *   own user store reporting `userInfo.is_guest === false`; an explicit claim
 *   may also be recorded by the saver.
 * - `anonymous`: an explicit guest / logged-out flag was observed. GLM hands
 *   every logged-out visitor *guest* JWTs and a real-looking `login` button
 *   text, so token presence alone is never evidence of a login.
 * - `unknown`: the site exposes no reliable signal we understand.
 *
 * Never infer "logged in" from the mere presence of a token. A JWT's
 * `is_guest` claim is consulted when it is unambiguous (all inspected tokens
 * agree); opaque tokens, DeepSeek's `userToken`, and mixed payloads stay
 * `unknown`.
 * @param storage - `[key, value]` pairs from the page's localStorage.
 * @param cookie - the page's `document.cookie` (or richer cookie list joined).
 * @returns `'account' | 'anonymous' | 'unknown'`.
 */
export function classifyGuestState(storage, cookie) {
  let account = 0
  let anonymous = 0
  const inspect = (text) => {
    // A cookie string often carries punctuation around values (or a raw value
    // pasted into localStorage). Take a broad JWT-shaped run, then take its
    // first three dot-separated pieces; base64url and JSON never contain '.'.
    const candidates = text.match(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g) ?? []
    for (const candidate of candidates) {
      const parts = candidate.split('.')
      try {
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
        if (typeof claims !== 'object' || claims === null) continue
        if (claims.is_guest === true || claims.guest === true) anonymous += 1
        else if (claims.is_guest === false || claims.guest === false) account += 1
      } catch {
        // Not a JWT payload; the token may be opaque.
      }
    }
  }
  inspect(cookie)
  for (const pair of Array.isArray(storage) ? storage : []) {
    if (!Array.isArray(pair) || typeof pair[1] !== 'string') continue
    if (/token|auth|jwt|session|ticket/i.test(String(pair[0]))) inspect(pair[1])
  }
  if (account > 0 && anonymous === 0) return 'account'
  if (anonymous > 0 && account === 0) return 'anonymous'
  return 'unknown'
}

/** @param value - anything. @returns one of the three login kinds. */
export function normalizeLoginKind(value) {
  return value === 'account' || value === 'anonymous' || value === 'unknown' ? value : ''
}

/**
 * Persist one guest's own storage and cookie string.
 *
 * This is an honest snapshot, not a login claim. A page that only reports
 * itself anonymous is still stored (its preferences and guest conversation
 * may be useful during this run) but marked `anonymous`/`trusted:false` so
 * the UI can say so. An explicit anonymous snapshot must never replace one
 * recorded as a real account: that is how a working login was silently
 * downgraded to a guest session. Unknown never overrides account either.
 * @param storage - `[key, value]` pairs from the guest's localStorage.
 * @param cookie - the guest's `document.cookie`.
 * @param provider - provider id; defaults to DeepSeek for the legacy route.
 * @param info - optional `{ login, trusted, siteUrl, userAgent }` observed by
 *   the saver. `login` without a value falls back to token inspection.
 * @returns the snapshot that is effective after the call (`kept:true` when an
 *   existing account snapshot was protected).
 */
export function saveGuestSession(storage, cookie, provider = 'deepseek', info = {}) {
  const id = safeProviderId(provider) || 'deepseek'
  const pairs = Array.isArray(storage)
    ? storage.filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string')
    : []
  const cookieText = typeof cookie === 'string' ? cookie : ''
  const inspected = classifyGuestState(pairs, cookieText)
  const reported = normalizeLoginKind(info?.login)
  // Explicit page state wins; a token inspection can only downgrade an
  // "account" guess to anonymous, never promote anonymous to account.
  let login = reported || inspected
  if (reported === 'account' && inspected === 'anonymous') login = 'anonymous'
  if (reported === 'unknown') login = inspected
  if (pairs.length === 0 && cookieText === '') login = 'unknown'
  const trusted = login === 'account'
  const snapshot = {
    version: 3,
    provider: id,
    savedAt: new Date().toISOString(),
    login,
    trusted,
    storage: pairs,
    cookie: cookieText,
    // Non-secret provenance, useful to tell which page/UA the state belongs to.
    siteUrl: typeof info?.siteUrl === 'string' ? info.siteUrl : '',
    userAgent: typeof info?.userAgent === 'string' ? info.userAgent : '',
    cookies: { readable: cookieText !== '', httpOnly: 'not-visible-to-page' },
  }
  const previous = loadGuestSession(id)
  if (previous !== null && previous.login === 'account' && snapshot.login !== 'account') {
    return { ...previous, kept: true, attemptedLogin: snapshot.login }
  }
  writeJsonFile(sessionFile(id), snapshot)
  return snapshot
}

/**
 * @param provider - provider id; defaults to DeepSeek for the legacy route.
 * @returns the stored guest state, or null when nothing usable is saved.
 */
export function loadGuestSession(provider = 'deepseek') {
  let file = sessionFile(provider)
  if (!existsSync(file) && (safeProviderId(provider) || 'deepseek') === 'deepseek'
    && stateDirOverride === null) {
    // One release of the rename: the old single snapshot was DeepSeek's.
    const legacy = join(legacyStateDir(), 'session.json')
    if (existsSync(legacy)) file = legacy
  }
  const snapshot = readJsonFile(file)
  if (snapshot === null) return null
  // Snapshots are credentials, but they are also read back from disk where an
  // older or hand-edited file may hold malformed pairs. Normalise on read too,
  // so a bad row can never reach `writeGuestState` as a non-string key.
  const storage = Array.isArray(snapshot.storage)
    ? snapshot.storage.filter(
      (pair) => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string',
    )
    : []
  const cookie = typeof snapshot.cookie === 'string' ? snapshot.cookie : ''
  if (storage.length === 0 && cookie === '') return null
  // Version 2 snapshots are login state from older releases. None of them
  // carries a verified login kind, so be honest: inspect what can be inspected
  // and keep the rest as `unknown` instead of showing a green "logged in".
  const savedLogin = normalizeLoginKind(snapshot.login)
  const login = savedLogin || classifyGuestState(storage, cookie)
  const result = {
    storage,
    cookie,
    version: typeof snapshot.version === 'number' ? snapshot.version : 2,
    provider: typeof snapshot.provider === 'string' ? snapshot.provider : safeProviderId(provider) || 'deepseek',
    savedAt: typeof snapshot.savedAt === 'string' ? snapshot.savedAt : null,
    login,
    trusted: snapshot.trusted === true && login === 'account',
  }
  if (typeof snapshot.siteUrl === 'string' && snapshot.siteUrl !== '') result.siteUrl = snapshot.siteUrl
  if (typeof snapshot.userAgent === 'string' && snapshot.userAgent !== '') result.userAgent = snapshot.userAgent
  if (snapshot.cookies !== undefined && snapshot.cookies !== null) result.cookies = snapshot.cookies
  return result
}

//#endregion

/**
 * Cache of extracted rows, keyed by session id and mode.
 *
 * Reading one session costs `sessionQuery.readSession`, which decodes and
 * parses the *whole* session log. That is not a cheap call: a real session here
 * holds a 10.7 MB zstd log with 7176 frames and 12 188 events, which measured
 * **~1.2 s of straight-line CPU** (683 ms decode + 485 ms JSON parse) before the
 * harness's own replay validation — and the response the picker then renders was
 * 8.9 MB of JSON for the advanced row set. The earlier version of this cache
 * still called `readSession` on every open just to compare the event count, so
 * the expensive half always ran; that is what made opening the picker feel like
 * a freeze. The freshness check now uses a token read from the session itself —
 * the live `seq`, or `sessionPersistence.stat`'s revision for a cold one — so a
 * repeat open costs a cheap token plus a JSON write.
 *
 * Staleness rule: an entry is trusted when the token observed *before* the log
 * was read is the one observed now. A live `seq` and a stored revision both only
 * advance, so an equal token proves nothing was appended since, and a different
 * one merely costs a re-read — the failure direction is "slow once", never
 * "stale".
 *
 * @type {Map<string, { token: string | undefined, count: number, messages: object[], dropped: number }>}
 */
const messageCache = new Map()

/** Bound the cache so a long-lived host cannot accumulate sessions forever. */
const MESSAGE_CACHE_LIMIT = 8

/**
 * The spellings one Session id may legitimately have here.
 *
 * DSH has handed the same Session out as a bare uuid (its event and query APIs)
 * and as `session-<uuid>` (the session store) — which one a caller holds
 * depends on where it got it, and DSH has changed its mind across releases:
 * 0.2.2 mints `session-<uuid>`. `sessions.get`, the persistence layer and
 * `sessionQuery` each key on their own choice, so every lookup tries the id as
 * given and then its other spelling. Trying is cheap: a miss answers
 * `undefined` or throws, and a hit is authoritative.
 *
 * @param value - a Session id in either form.
 * @returns the distinct, non-empty spellings to try, most specific first.
 */
export function sessionIdCandidates(value) {
  if (typeof value !== 'string') return []
  const given = value.trim()
  if (given === '') return []
  const bare = canonicalSessionId(given)
  const candidates = [given, bare]
  if (bare !== '') candidates.push('session-' + bare)
  return [...new Set(candidates)].filter((id) => id !== '')
}

/**
 * @param sessionId - DSH Session id.
 * @param advanced - whether the advanced row set was requested.
 * @returns the cache key for that pair, canonicalised so both spellings of one
 *   Session share a single entry.
 */
function messageCacheKey(sessionId, advanced) {
  return (advanced ? 'a\u0000' : 'p\u0000') + canonicalSessionId(sessionId)
}

/**
 * The log's change token, read without decoding the log.
 *
 * Two sources, because a Session is two things:
 *
 * - **Live** (an open session this Host is driving): `ctx.sessions.get()` hands
 *   back the in-memory object and its `seq` is the exact last event, including
 *   events that have not reached storage yet. This matters: `persistence.stat`
 *   only reports what has been *flushed*, so using it for a live session would
 *   let the cache serve rows that predate the last few turns of the very
 *   conversation being read. A live `seq` is both exact and free.
 * - **Cold** (persisted, nothing live): `sessionPersistence.stat` — documented
 *   for "derived read-model caches keyed off `stat`/`list`" — reads the stored
 *   header and byte size without decoding the event stream.
 *
 * Either way this is the difference between a ~1 s freeze and a sub-millisecond
 * lookup on every reopen.
 * @param ctx - Host context.
 * @param sessionId - DSH Session id.
 * @returns an opaque token, or undefined when this profile cannot say.
 */
async function sessionToken(ctx, sessionId) {
  const candidates = sessionIdCandidates(sessionId)
  const sessions = ctx.get('sessions')
  if (sessions !== undefined && typeof sessions.get === 'function') {
    // A Session id reaches this half in either form (see
    // {@link sessionIdCandidates}) and `sessions.get` keys on whichever the
    // store minted, so every spelling is tried — otherwise a live session is
    // mistaken for a cold one and judged by a stale `stat`.
    for (const candidate of candidates) {
      try {
        const live = sessions.get(candidate)
        const seq = live?.seq
        if (typeof seq === 'number') return 'live:' + seq
      } catch (error) {
        // Try the next spelling.
      }
    }
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.stat !== 'function') return undefined
  for (const candidate of candidates) {
    try {
      const snapshot = await persistence.stat(candidate)
      const revision = snapshot?.revision
      if (typeof revision === 'string') return 'stored:' + revision
    } catch (error) {
      // A session the persistence layer cannot see under this spelling is not an
      // error: try the other one, and fall back to "no cheap freshness signal,
      // go read it".
    }
  }
  return undefined
}

/**
 * Read one Session's pickable messages through the Host's own query service.
 * @param ctx - Host context.
 * @param sessionId - DSH Session id.
 * @param advanced - include reasoning, tool calls, results, todos, commands.
 * @returns the messages, or a reason they could not be read.
 */
async function readSessionMessages(ctx, sessionId, advanced = false) {
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    return { ok: false, error: 'this profile provides no sessionQuery service', messages: [] }
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    return { ok: false, error: 'a session id is required', messages: [] }
  }
  try {
    const key = messageCacheKey(sessionId, advanced)
    // Read the token *before* the expensive call, so a concurrent append during
    // it can only make the recorded token older than the data — which misses
    // the cache next time instead of serving rows that predate the log.
    const token = await sessionToken(ctx, sessionId)
    const cached = messageCache.get(key)
    if (cached !== undefined && token !== undefined && cached.token === token) {
      // Re-insert so this entry is counted as the most recently used.
      messageCache.delete(key)
      messageCache.set(key, cached)
      return { ok: true, error: '', messages: cached.messages, dropped: cached.dropped, cached: true }
    }
    const events = await readEventsOf(ctx, query, sessionId)
    const count = Array.isArray(events) ? events.length : 0
    // Without a token the only cheap signal is the event count, which still
    // skips extraction but cannot skip the read.
    if (cached !== undefined && token === undefined && cached.count === count) {
      return { ok: true, error: '', messages: cached.messages, dropped: cached.dropped, cached: true }
    }
    const messages = extractMessages(events, { advanced })
    // Bounded once, here, so the cached rows are already the rows that get sent:
    // capping at the route instead would redo the work on every request and make
    // the cache store something other than what the caller receives.
    const bounded = boundRows(messages)
    // Re-inserting moves the key to the end, so the oldest falls out first.
    messageCache.delete(key)
    messageCache.set(key, { token, count, messages: bounded.rows, dropped: bounded.dropped })
    while (messageCache.size > MESSAGE_CACHE_LIMIT) {
      const oldest = messageCache.keys().next().value
      messageCache.delete(oldest)
    }
    return { ok: true, error: '', messages: bounded.rows, dropped: bounded.dropped, cached: false }
  } catch (error) {
    return { ok: false, error: messageOf(error), messages: [] }
  }
}

/**
 * Read one Session's raw events, without the harness's replay validation.
 *
 * `sessionQuery.readSession` replays the log through `Session.create`, which
 * validates every message event — and a single event another plugin appended
 * without a message id makes that replay throw (`seed user/message at index N
 * lacks an identified message`). The Session itself is fine: it is live, the
 * conversation renders, and only this plugin's reader broke. Quoting context
 * needs the events, not a replayed Session, so the reader falls back to a
 * source that does not validate:
 *
 *   1. the live Session (`ctx.sessions.get`), whose own event log is what the
 *      conversation is being rendered from right now;
 *   2. `sessionQuery.readSession`, the cheap live-preferred path;
 *   3. a read-only persistence handle, which returns the stored events and
 *      refuses only unknown record *vocabulary*, not message identity.
 *
 * @param ctx - Host context.
 * @param query - the `sessionQuery` service.
 * @param sessionId - DSH Session id, in either form.
 * @returns the raw events.
 * @throws the first failure when no source could supply them.
 */
async function readEventsOf(ctx, query, sessionId) {
  const candidates = sessionIdCandidates(sessionId)

  // A live Session is authoritative and already in memory; taking its events
  // also means the current turn's not-yet-flushed appends are included.
  const sessions = ctx.get('sessions')
  if (sessions !== undefined && typeof sessions.get === 'function') {
    for (const candidate of candidates) {
      try {
        const live = sessions.get(candidate)
        if (live === undefined || typeof live.snapshotEvents !== 'function') continue
        const events = live.snapshotEvents()
        if (Array.isArray(events)) return events
      } catch (error) {
        // Try the next source.
      }
    }
  }

  let firstError
  for (const candidate of candidates) {
    try {
      const session = await query.readSession(candidate)
      const events = session?.events
      if (Array.isArray(events)) return events
    } catch (error) {
      if (firstError === undefined) firstError = error
    }
  }

  const persistence = ctx.get('sessionPersistence')
  if (persistence !== undefined && typeof persistence.open === 'function') {
    for (const candidate of candidates) {
      let handle
      try {
        handle = await persistence.open(candidate, 'read')
        const slice = await handle.read()
        const events = slice?.events
        if (Array.isArray(events)) return events
      } catch (error) {
        if (firstError === undefined) firstError = error
      } finally {
        try {
          await handle?.close()
        } catch (error) {
          // Nothing to release.
        }
      }
    }
  }

  throw firstError ?? new Error('session "' + sessionId + '" not found')
}

/** Drop cached rows, so a test or a reload cannot observe a stale list. */
export function clearMessageCache() {
  messageCache.clear()
}

/** @param error - anything thrown. @returns a readable message. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * List the providers that have a saved login snapshot.
 * @returns provider ids, sorted.
 */
export function savedSessionProviders() {
  const dir = join(stateDir(), 'sessions')
  try {
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((name) => safeProviderId(name) === name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Register this plugin's routes.
 * @param ctx - Host context carrying `webServer`.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.state,
    handler: (req, res) => {
      json(res, 200, {
        ok: true,
        sessionQuery: ctx.get('sessionQuery') !== undefined,
        bindings: Object.keys(readBindings()).length,
        sessions: savedSessionProviders(),
      })
    },
  }), 'context-webchat: state route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.messages,
    handler: async (req, res) => {
      const sessionId = queryParam(req.url, 'sessionId')
      // The picker's advanced switch is a per-request choice, so the host
      // filters rather than shipping the whole log and hiding rows in the UI.
      const advanced = queryParam(req.url, 'advanced') === '1'
      json(res, 200, await readSessionMessages(ctx, sessionId, advanced))
    },
  }), 'context-webchat: messages route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.binding,
    handler: async (req, res) => {
      // One route serves read, write and forget, because all three are the same
      // mapping seen from different sides and splitting them would let the
      // browser half observe a half-applied state.
      if (req.method === 'GET') {
        // Reverse lookup asks "whose conversation is this"; a forward one asks
        // "which conversations does this Session own", optionally narrowed to
        // one provider.
        const reverse = queryParam(req.url, 'conversationId')
        const providerParam = queryParam(req.url, 'provider') ?? ''
        if (reverse !== undefined) {
          const provider = safeProviderId(providerParam)
          json(res, 200, { ok: true, dshSessionId: findOwner(provider, reverse) ?? null })
          return
        }
        const sessionId = queryParam(req.url, 'sessionId')
        if (providerParam !== '') {
          const provider = safeProviderId(providerParam)
          json(res, 200, { ok: true, provider, conversationId: readBinding(sessionId, provider) ?? null })
          return
        }
        json(res, 200, { ok: true, bindings: readBindingsOf(sessionId) })
        return
      }
      const body = await readJsonBody(req)
      if (body === null) {
        json(res, 400, { ok: false, error: 'a JSON body is required' })
        return
      }
      if (body.forget === true) {
        if (body.provider !== undefined && safeProviderId(body.provider) === '') {
          json(res, 400, { ok: false, error: 'a valid provider id is required' })
          return
        }
        json(res, 200, {
          ok: true,
          removed: deleteBinding(body.dshSessionId, body.provider),
          conversationId: null,
        })
        return
      }
      const provider = safeProviderId(body.provider)
      if (provider === '') {
        json(res, 400, { ok: false, error: 'a provider id is required' })
        return
      }
      const result = recordBinding(body.dshSessionId, provider, body.conversationId)
      if (result.status === 'invalid') {
        json(res, 400, { ok: false, error: 'a session id and a conversation reference are required' })
        return
      }
      if (result.status === 'conflict') {
        // Another DSH Session already owns this conversation on this provider.
        // A distinct status (409) lets the browser tell "refused" from the
        // network failures it retries, and tells the user who owns it.
        json(res, 409, {
          ok: false,
          status: 'conflict',
          error: 'conflict',
          provider,
          conversationId: result.conversationRef,
          ownerSessionId: result.owner,
        })
        return
      }
      json(res, 200, {
        ok: true,
        status: result.status,
        changed: result.status === 'written',
        provider,
        conversationId: result.conversationRef,
      })
    },
  }), 'context-webchat: binding route')

  // Diagnostics the browser half reports about itself. Read-only in effect: a
  // GET returns the last snapshot, a POST replaces it. Nothing here is needed
  // for the plugin to work, which is why it is one small route rather than
  // anything woven into the rest.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.diag,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        // `?since=<epochMs>` returns only the events after that mark, so a
        // deliberately reproduced flicker can be read without the noise of
        // everything that happened before it.
        const since = queryParam(req.url, 'since')
        const cut = since === undefined ? 0 : Number(since)
        const all = lastDiagnostics === null || !Array.isArray(lastDiagnostics.events)
          ? []
          : lastDiagnostics.events
        json(res, 200, {
          ok: true,
          diagnostics: lastDiagnostics,
          recent: Number.isFinite(cut) ? all.filter((event) => event.t > cut) : all,
        })
        return
      }
      const body = await readJsonBody(req)
      if (body === null) {
        json(res, 400, { ok: false, error: 'a JSON body is required' })
        return
      }
      lastDiagnostics = { at: Date.now(), ...body }
      json(res, 200, { ok: true })
    },
  }), 'context-webchat: diagnostics route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionRestore,
    handler: async (req, res) => {
      const body = req.method === 'POST' ? await readJsonBody(req) : null
      const provider = safeProviderId(body?.provider ?? queryParam(req.url, 'provider')) || 'deepseek'
      const saved = loadGuestSession(provider)
      json(res, 200, {
        ok: true,
        provider: provider,
        storage: saved === null ? [] : saved.storage,
        cookie: saved === null ? '' : saved.cookie,
        savedAt: saved === null ? null : saved.savedAt,
        login: saved === null ? 'unknown' : saved.login,
        trusted: saved === null ? false : saved.trusted,
      })
    },
  }), 'context-webchat: session restore route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTES.sessionSave,
    handler: async (req, res) => {
      const body = await readJsonBody(req)
      if (body === null) {
        json(res, 400, { ok: false, error: 'a JSON body is required' })
        return
      }
      const provider = safeProviderId(body.provider)
      if (provider === '') {
        json(res, 400, { ok: false, error: 'a provider id is required' })
        return
      }
      const snapshot = saveGuestSession(body.storage, body.cookie, provider, {
        login: body.login,
        siteUrl: body.siteUrl,
        userAgent: body.userAgent,
      })
      json(res, 200, {
        ok: true,
        provider,
        storage: snapshot.storage.length,
        cookie: snapshot.cookie !== '',
        kept: snapshot.kept === true,
        login: snapshot.login,
        trusted: snapshot.trusted === true,
      })
    },
  }), 'context-webchat: session save route')
}
