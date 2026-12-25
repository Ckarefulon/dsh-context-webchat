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
 *    run), so cookies and site storage die with the app. This half stores a
 *    restricted auth-only subset of the guest's `localStorage` plus
 *    `document.cookie`, captured by the browser half, encrypted with the
 *    operating system's credential store (Windows DPAPI, macOS Keychain or
 *    libsecret via `secret-tool`) in one snapshot per provider.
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

import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Stable cordis plugin name. */
export const name = 'context-webchat'

/**
 * Services required before loading.
 *
 * `connection` is deliberately NOT listed here as a static requirement: the
 * routes mount on `connection.fetch` inside a late-binding `ctx.inject`
 * callback, and every handler fails closed (401/403) when `connection` is
 * absent. Listing only `webServer` keeps the plugin loadable long enough to
 * mount, never enough to expose credentials without DSH admission, and keeps
 * it loadable on DSH releases that predate the `connection.authentication`
 * registry.
 */
export const inject = ['webServer']

/** Header carrying the per-process route token issued to the panel. */
export const ROUTE_TOKEN_HEADER = 'x-dsh-context-webchat-token'

/** Route table entry for fetching the per-process route token (itself gated by DSH admission). */
export const BOOTSTRAP_ROUTE = '/api/dsh-context-webchat/bootstrap'

/**
 * Route family; the browser half spells the same paths.
 *
 * Never contains the old `session/restore` or `session/save` endpoints.
 * The restore equivalent is `session/unseal` (POST, DSH-authenticated plus the
 * per-process route token); sealing is `session/seal` (POST).
 */
export const ROUTES = {
  bootstrap: BOOTSTRAP_ROUTE,
  state: '/api/dsh-context-webchat/state',
  messages: '/api/dsh-context-webchat/messages',
  binding: '/api/dsh-context-webchat/binding',
  diag: '/api/dsh-context-webchat/diag',
  sessionSeal: '/api/dsh-context-webchat/session/seal',
  sessionUnseal: '/api/dsh-context-webchat/session/unseal',
}

/** Routes registered on the HTTP surface. */
export const HTTP_ROUTES = [
  ROUTES.bootstrap,
  ROUTES.state,
  ROUTES.messages,
  ROUTES.binding,
  ROUTES.diag,
  ROUTES.sessionSeal,
  ROUTES.sessionUnseal,
]

/** Methods permitted on each HTTP route. Writes never accept GET. */
export const ROUTE_METHODS = {
  [ROUTES.bootstrap]: ['GET'],
  [ROUTES.state]: ['GET'],
  [ROUTES.messages]: ['GET'],
  [ROUTES.binding]: ['GET', 'POST'],
  [ROUTES.diag]: ['GET', 'POST'],
  [ROUTES.sessionSeal]: ['POST'],
  [ROUTES.sessionUnseal]: ['POST'],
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
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temporary, file)
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600)
      chmodSync(dir, 0o700)
    } catch {
      // Best-effort permission tightening (e.g. read-only mount).
    }
  }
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
 * provider** is refused with `{ status: 'conflict', owner }`, unless the caller
 * explicitly passes `{ takeover: true }` (used when a message is actually sent
 * into the conversation on screen and that conversation is re-bound to the
 * sending Session). Re-pointing this Session at a conversation nobody owns is
 * allowed, and is how "the current conversation changed, so follow it" works.
 * @param dshSessionId - DSH Session id, in either form.
 * @param provider - provider id.
 * @param conversationRef - a provider URL (absolute) or a legacy bare id.
 * @param options - `{ takeover?: boolean }`.
 * @returns `{ status, conversationRef, owner?, previousOwner? }` where status is one of
 *   `written`, `unchanged`, `conflict` or `invalid`.
 */
export function recordBinding(dshSessionId, provider, conversationRef, options = {}) {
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
  let previousOwner
  for (const [owner, byProvider] of Object.entries(bindings)) {
    if (owner !== dsh && byProvider[id] === normalized) {
      if (options.takeover !== true) {
        return { status: 'conflict', owner, conversationRef: normalized }
      }
      previousOwner = owner
      delete byProvider[id]
      if (Object.keys(byProvider).length === 0) delete bindings[owner]
    }
  }
  bindings[dsh] = { ...mine, [id]: normalized }
  writeJsonFile(bindingsFile(), { version: 2, bindings })
  return {
    status: 'written',
    conversationRef: normalized,
    ...(previousOwner === undefined ? {} : { previousOwner }),
  }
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

//#region credential encryption at rest (issue #1)

/** Current on-disk snapshot version. v4 always stores only a sealed ciphertext blob. */
export const SEALED_SESSION_VERSION = 4

/** Maximum number of localStorage entries persisted per provider. */
const MAX_AUTH_STORAGE_ENTRIES = 64
/** Maximum single localStorage value persisted. */
const MAX_AUTH_STORAGE_VALUE_BYTES = 256 * 1024
/** Maximum total JSON size inside a sealed snapshot. */
const MAX_SEALED_PAYLOAD_BYTES = 4 * 1024 * 1024

/**
 * Keys that can hold an authentication credential, session handle or account
 * identity. Ordinary preferences, theme flags and cached page payloads are not
 * credentials and are never persisted.
 * @param key - localStorage key.
 * @returns true when the key is auth-relevant.
 */
export function isAuthStorageKey(key) {
  if (typeof key !== 'string' || key === '') return false
  // Exclude site UI counter flags such as `daily-login-reward-score:...` even
  // though they contain the word "login".
  if (/reward|reminder|notification|dialog|banner|welcome|accepted_agreement|first_seen|score-consume/i.test(key)) return false
  return /token|auth|jwt|session|ticket|login|passport|credential|csrf|xsrf|bearer|cookie|user[_-]?info|user[_-]?id|account|profile|sessionid/i.test(key)
}

/**
 * Keep only auth-relevant `[key, value]` string pairs, bounded in count and size.
 * @param storage - raw storage pairs.
 * @returns restricted pairs.
 */
export function restrictAuthStorage(storage) {
  if (!Array.isArray(storage)) return []
  const out = []
  const seen = new Set()
  for (const pair of storage) {
    if (out.length >= MAX_AUTH_STORAGE_ENTRIES) break
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue
    if (!isAuthStorageKey(pair[0]) || seen.has(pair[0])) continue
    if (Buffer.byteLength(pair[1], 'utf8') > MAX_AUTH_STORAGE_VALUE_BYTES) continue
    seen.add(pair[0])
    out.push([pair[0], pair[1]])
  }
  return out
}

/** Fixed application entropy for Windows DPAPI (CurrentUser scope is the user boundary). */
const DPAPI_ENTROPY_B64 = createHash('sha256').update('dsh-context-webchat/session-seal/v4').digest('base64')
const KEYRING_SERVICE = 'dsh-context-webchat'
const KEYRING_ACCOUNT = 'session-key-v4'

/** @type {string|null} Cached AES key hex from Keychain / secret-tool (in memory only). */
let cachedVaultKeyHex = null
/** True once the platform keyring binary failed, so a 30s timer does not respawn it. */
let keyringUnavailable = false

/**
 * Run an external command with its payload on stdin (never on argv, so process
 * listings never see plaintext tokens). Throws on non-zero exit or timeout.
 * @param command - executable name.
 * @param args - arguments.
 * @param input - stdin text.
 * @returns trimmed stdout.
 */
function runTool(command, args, input = '') {
  const result = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.error !== undefined && result.error !== null) {
    throw new Error(`${command} unavailable: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim().slice(0, 200)
    throw new Error(`${command} exited ${String(result.status)}${detail === '' ? '' : `: ${detail}`}`)
  }
  return String(result.stdout ?? '').trim()
}

/** @param body - PowerShell body without outer wrapper. @param input - stdin text. */
function runPowerShellDpapi(method, input) {
  const body = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$e = [Convert]::FromBase64String("${DPAPI_ENTROPY_B64}")`,
    `$r = [System.Security.Cryptography.ProtectedData]::${method}($b, $e, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($r))',
  ].join('; ')
  const script = `[Console]::OutputEncoding = [Text.Encoding]::ASCII; $ErrorActionPreference = "Stop"; try { ${body} } catch { [Console]::Error.Write($_.Exception.Message); exit 1 }`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const out = runTool('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
  ], input)
  if (!/^[A-Za-z0-9+/=]+$/.test(out)) throw new Error('DPAPI returned a non-base64 result')
  return out
}

/** Read (or create) the AES-256 key stored in macOS Keychain or Linux secret-tool. */
function vaultKeyHex() {
  if (cachedVaultKeyHex !== null) return cachedVaultKeyHex
  if (keyringUnavailable) throw new Error('OS keyring is unavailable on this host')
  try {
    if (process.platform === 'darwin') {
      try {
        const existing = runTool('security', [
          'find-generic-password', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w',
        ])
        if (/^[0-9a-f]{64}$/i.test(existing)) {
          cachedVaultKeyHex = existing.toLowerCase()
          return cachedVaultKeyHex
        }
      } catch {
        // Not found yet; create it below.
      }
      const fresh = randomBytes(32).toString('hex')
      runTool('security', [
        'add-generic-password', '-U', '-s', KEYRING_SERVICE, '-a', KEYRING_ACCOUNT, '-w', fresh,
      ])
      cachedVaultKeyHex = fresh
      return cachedVaultKeyHex
    }
    // Linux / other POSIX desktops with libsecret's secret-tool.
    try {
      const existing = runTool('secret-tool', ['lookup', 'application', KEYRING_SERVICE, 'purpose', KEYRING_ACCOUNT])
      if (/^[0-9a-f]{64}$/i.test(existing)) {
        cachedVaultKeyHex = existing.toLowerCase()
        return cachedVaultKeyHex
      }
    } catch {
      // Not found yet; store below via stdin.
    }
    const fresh = randomBytes(32).toString('hex')
    runTool('secret-tool', [
      'store', '--label=DSH Context WebChat session key',
      'application', KEYRING_SERVICE, 'purpose', KEYRING_ACCOUNT,
    ], fresh)
    cachedVaultKeyHex = fresh
    return cachedVaultKeyHex
  } catch (error) {
    keyringUnavailable = true
    throw error
  }
}

/** Build the real OS-backed cipher for this platform. */
function createOsCredentialCipher() {
  if (process.platform === 'win32') {
    return {
      scheme: 'dpapi-current-user-v1',
      seal: (plainText) => runPowerShellDpapi('Protect', Buffer.from(plainText, 'utf8').toString('base64')),
      open: (cipherTextB64) => {
        const out = runPowerShellDpapi('Unprotect', cipherTextB64)
        return Buffer.from(out, 'base64').toString('utf8')
      },
    }
  }
  const scheme = process.platform === 'darwin' ? 'keychain-aes256gcm-v1' : 'secret-tool-aes256gcm-v1'
  return {
    scheme,
    seal: (plainText) => {
      const key = Buffer.from(vaultKeyHex(), 'hex')
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
    },
    open: (cipherTextB64) => {
      const key = Buffer.from(vaultKeyHex(), 'hex')
      const blob = Buffer.from(cipherTextB64, 'base64')
      if (blob.length < 29) throw new Error('sealed snapshot blob is too short')
      const iv = blob.subarray(0, 12)
      const tag = blob.subarray(12, 28)
      const encrypted = blob.subarray(28)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    },
  }
}

/** @type {{ scheme: string, seal: (s: string) => string, open: (s: string) => string }|null} */
let activeCipher = null
/** Test-only override; production callers leave it null. */
let cipherOverride = null

/**
 * Replace the snapshot cipher (tests only). Passing null restores OS crypto and
 * clears cached keyring state.
 * @param cipher - `{ scheme, seal, open }` or null.
 */
export function setCredentialCipher(cipher) {
  cipherOverride = cipher
  activeCipher = null
  cachedVaultKeyHex = null
  keyringUnavailable = false
}

/** @returns the active credential cipher, creating the OS one on first use. */
export function credentialCipher() {
  if (cipherOverride !== null) return cipherOverride
  if (activeCipher === null) activeCipher = createOsCredentialCipher()
  return activeCipher
}

//#endregion

function cleanSiteUrl(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.href.slice(0, 2048)
  } catch {
    return ''
  }
}

/**
 * Write one provider's snapshot in version-4 sealed form (ciphertext only on disk).
 * @param file - destination path.
 * @param meta - `{ provider, savedAt, login, trusted }`.
 * @param payload - `{ storage, cookie, siteUrl, userAgent, cookies }` to encrypt.
 * @returns the written envelope.
 */
function writeSealedSnapshot(file, meta, payload) {
  const cipher = credentialCipher()
  const plainText = JSON.stringify(payload)
  if (Buffer.byteLength(plainText, 'utf8') > MAX_SEALED_PAYLOAD_BYTES) {
    throw new Error('snapshot exceeds the maximum sealed size')
  }
  const data = cipher.seal(plainText)
  const envelope = {
    version: SEALED_SESSION_VERSION,
    provider: meta.provider,
    savedAt: meta.savedAt,
    login: meta.login,
    trusted: meta.trusted === true,
    hasCookie: typeof payload.cookie === 'string' && payload.cookie !== '',
    sealed: { scheme: cipher.scheme, data },
  }
  writeJsonFile(file, envelope)
  return envelope
}

/**
 * Convert a stored snapshot (sealed v4 or legacy plaintext v2/v3) into its
 * unsealed in-memory representation. Plaintext on disk is never returned for
 * storage, and legacy plaintext files are re-sealed immediately when possible.
 * @param snapshot - parsed JSON from disk.
 * @param fallbackProvider - provider id when the file omits it.
 * @param file - source file path (used to upgrade legacy plaintext in place).
 * @returns `{ result, plaintextOnDisk, migrated }` or null when unreadable/unusable.
 */
function decodeStoredSnapshot(snapshot, fallbackProvider, file) {
  const fallback = safeProviderId(fallbackProvider) || 'deepseek'
  const provider = safeProviderId(snapshot.provider) || fallback
  const savedAt = typeof snapshot.savedAt === 'string' ? snapshot.savedAt : null
  const isSealed = snapshot.sealed !== null && typeof snapshot.sealed === 'object'
    && typeof snapshot.sealed.data === 'string'

  let rawStorage = []
  let rawCookie = ''
  let siteUrl = ''
  let userAgent = ''
  let cookiesMeta = null

  if (isSealed) {
    try {
      // Verify the snapshot's recorded scheme matches this host's cipher
      // family (never try to DPAPI-decrypt an AES/keyring blob or vice versa).
      const expectedScheme = credentialCipher().scheme
      if (typeof snapshot.sealed.scheme === 'string' && snapshot.sealed.scheme !== expectedScheme) return null
      const plainText = credentialCipher().open(snapshot.sealed.data)
      const inner = JSON.parse(plainText)
      if (inner === null || typeof inner !== 'object') return null
      rawStorage = Array.isArray(inner.storage) ? inner.storage : []
      rawCookie = typeof inner.cookie === 'string' ? inner.cookie : ''
      siteUrl = typeof inner.siteUrl === 'string' ? inner.siteUrl : ''
      userAgent = typeof inner.userAgent === 'string' ? inner.userAgent : ''
      cookiesMeta = inner.cookies ?? null
    } catch {
      // Encrypted under another OS user / keyring entry, or corrupted.
      return null
    }
  } else if (Array.isArray(snapshot.storage) || typeof snapshot.cookie === 'string') {
    rawStorage = Array.isArray(snapshot.storage) ? snapshot.storage : []
    rawCookie = typeof snapshot.cookie === 'string' ? snapshot.cookie : ''
    siteUrl = typeof snapshot.siteUrl === 'string' ? snapshot.siteUrl : ''
    userAgent = typeof snapshot.userAgent === 'string' ? snapshot.userAgent : ''
    cookiesMeta = snapshot.cookies ?? null
  } else {
    return null
  }

  const storage = restrictAuthStorage(rawStorage)
  const cookie = rawCookie.slice(0, MAX_AUTH_STORAGE_VALUE_BYTES)
  if (storage.length === 0 && cookie === '') return null
  const savedLogin = normalizeLoginKind(snapshot.login)
  const login = savedLogin || classifyGuestState(storage, cookie)
  const result = {
    storage,
    cookie,
    version: SEALED_SESSION_VERSION,
    provider,
    savedAt,
    login,
    trusted: snapshot.trusted === true && login === 'account',
    cookies: cookiesMeta ?? { readable: cookie !== '', httpOnly: 'not-visible-to-page' },
  }
  const cleanUrl = cleanSiteUrl(siteUrl)
  if (cleanUrl !== '') result.siteUrl = cleanUrl
  if (typeof userAgent === 'string' && userAgent !== '') result.userAgent = userAgent.slice(0, 512)

  if (!isSealed) {
    // One-time migration of pre-v4 plaintext files. Never write plaintext back.
    try {
      writeSealedSnapshot(file, result, {
        storage,
        cookie,
        siteUrl: result.siteUrl ?? '',
        userAgent: result.userAgent ?? '',
        cookies: result.cookies,
      })
      return { result, plaintextOnDisk: false, migrated: true }
    } catch {
      return { result, plaintextOnDisk: true, migrated: false }
    }
  }
  return { result, plaintextOnDisk: false, migrated: false }
}

/**
 * Persist one guest's auth state encrypted at rest via the OS credential store.
 *
 * Never falls back to plaintext: if the OS credential store is unavailable the
 * write throws and any pre-existing sealed snapshot is left intact. An explicit
 * anonymous snapshot never overwrites one recorded as an account login.
 * @param storage - `[key, value]` pairs from the guest's localStorage.
 * @param cookie - the guest's `document.cookie`.
 * @param provider - provider id; defaults to DeepSeek for legacy callers.
 * @param info - optional `{ login, siteUrl, userAgent }` observed by the saver.
 * @returns the effective snapshot (`kept:true` when an account snapshot was protected).
 */
export function saveGuestSession(storage, cookie, provider = 'deepseek', info = {}) {
  const id = safeProviderId(provider) || 'deepseek'
  const pairs = restrictAuthStorage(storage)
  const cookieText = typeof cookie === 'string' ? cookie.slice(0, MAX_AUTH_STORAGE_VALUE_BYTES) : ''
  const inspected = classifyGuestState(pairs, cookieText)
  const reported = normalizeLoginKind(info?.login)
  let login = reported || inspected
  if (reported === 'account' && inspected === 'anonymous') login = 'anonymous'
  if (reported === 'unknown') login = inspected
  if (pairs.length === 0 && cookieText === '') login = 'unknown'
  const trusted = login === 'account'
  const previous = loadGuestSession(id)
  if (previous !== null && previous.login === 'account' && login !== 'account') {
    return { ...previous, kept: true, attemptedLogin: login }
  }
  const payload = {
    storage: pairs,
    cookie: cookieText,
    siteUrl: cleanSiteUrl(info?.siteUrl),
    userAgent: typeof info?.userAgent === 'string' ? info.userAgent.slice(0, 512) : '',
    cookies: { readable: cookieText !== '', httpOnly: 'not-visible-to-page' },
  }
  const envelope = writeSealedSnapshot(sessionFile(id), {
    provider: id,
    savedAt: new Date().toISOString(),
    login,
    trusted,
  }, payload)
  return {
    storage: pairs,
    cookie: cookieText,
    version: envelope.version,
    provider: id,
    savedAt: envelope.savedAt,
    login: envelope.login,
    trusted: envelope.trusted,
    cookies: payload.cookies,
  }
}

/**
 * Read one provider's saved guest state (decrypted in-process only).
 *
 * Never served as a general HTTP endpoint. Legacy plaintext snapshots found on
 * disk are upgraded to version-4 ciphertext immediately; the pre-rename
 * `session.json` is migrated into this plugin's state dir and its plaintext
 * copy removed once the encrypted copy round-trips.
 * @param provider - provider id; defaults to DeepSeek.
 * @returns the in-memory guest state, or null when nothing usable is saved.
 */
export function loadGuestSession(provider = 'deepseek') {
  const id = safeProviderId(provider) || 'deepseek'
  const file = sessionFile(id)
  if (existsSync(file)) {
    const decoded = decodeStoredSnapshot(readJsonFile(file), id, file)
    return decoded?.result ?? null
  }
  if (id === 'deepseek' && stateDirOverride === null) {
    migrateLegacyDeepSeekSnapshot()
    if (existsSync(file)) {
      const decoded = decodeStoredSnapshot(readJsonFile(file), id, file)
      return decoded?.result ?? null
    }
  }
  return null
}

/** Migrate the pre-rename `legacyStateDir()/session.json` into sealed v4, then unlink plaintext. */
function migrateLegacyDeepSeekSnapshot() {
  const legacyFile = join(legacyStateDir(), 'session.json')
  if (!existsSync(legacyFile)) return false
  const raw = readJsonFile(legacyFile)
  if (raw === null) return false
  const isSealed = raw.sealed !== null && typeof raw.sealed === 'object'
  const target = sessionFile('deepseek')
  if (isSealed) {
    // Already in the new format; just move it to the current state dir.
    try {
      writeFileSync(target, readFileSync(legacyFile, 'utf8'), { encoding: 'utf8', mode: 0o600 })
      unlinkSync(legacyFile)
      return true
    } catch {
      return false
    }
  }
  const pairs = restrictAuthStorage(raw.storage)
  const cookie = typeof raw.cookie === 'string' ? raw.cookie.slice(0, MAX_AUTH_STORAGE_VALUE_BYTES) : ''
  if (pairs.length === 0 && cookie === '') {
    try { unlinkSync(legacyFile) } catch {}
    return false
  }
  const login = normalizeLoginKind(raw.login) || classifyGuestState(pairs, cookie)
  try {
    writeSealedSnapshot(target, {
      provider: 'deepseek',
      savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date().toISOString(),
      login,
      trusted: raw.trusted === true && login === 'account',
    }, {
      storage: pairs,
      cookie,
      siteUrl: cleanSiteUrl(raw.siteUrl),
      userAgent: typeof raw.userAgent === 'string' ? raw.userAgent.slice(0, 512) : '',
      cookies: raw.cookies ?? { readable: cookie !== '', httpOnly: 'not-visible-to-page' },
    })
    unlinkSync(legacyFile)
    return true
  } catch {
    // Never remove the source unless the encrypted replacement landed.
    return false
  }
}

/**
 * Migrate every plaintext snapshot in `sessions/` (and the pre-rename legacy
 * DeepSeek snapshot) to version-4 ciphertext on startup.
 * @returns `{ migrated: string[], failed: string[] }`.
 */
export function migratePlaintextSessions() {
  const migrated = []
  const failed = []
  if (stateDirOverride === null) {
    try {
      if (migrateLegacyDeepSeekSnapshot()) migrated.push('deepseek(legacy)')
    } catch {
      failed.push('deepseek(legacy)')
    }
  }
  const dir = join(stateDir(), 'sessions')
  if (existsSync(dir)) {
    let names = []
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.json'))
    } catch {
      names = []
    }
    for (const name of names) {
      const id = name.slice(0, -'.json'.length)
      if (safeProviderId(id) !== id) continue
      try {
        const raw = readJsonFile(join(dir, name))
        if (raw === null) continue
        const decoded = decodeStoredSnapshot(raw, id, join(dir, name))
        if (decoded?.migrated === true) migrated.push(id)
        else if (decoded?.plaintextOnDisk === true) failed.push(id)
      } catch {
        failed.push(id)
      }
    }
  }
  if (stateDirOverride === null) loadGuestSession('deepseek')
  return { migrated, failed }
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

//#region HTTP admission fence

/**
 * Per-process random token minted when `apply` runs. Write routes require it in
 * addition to DSH's own admission check (defence in depth against confused
 * deputies); it is handed out only by the authenticated `/bootstrap` route.
 */
let processRouteToken = ''

/** Current per-process route token (used by tests that construct requests). */
export function currentRouteToken() {
  if (processRouteToken === '') processRouteToken = randomBytes(32).toString('base64url')
  return processRouteToken
}

function readHeader(source, name) {
  if (source == null) return undefined
  const headers = source.headers
  if (headers === undefined || headers === null) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  if (headers instanceof Map) return headers.get(name) ?? undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return Array.isArray(value) ? value[0] : typeof value === 'string' ? value : undefined
    }
  }
  return undefined
}

function requestMethod(source) {
  return String(source?.method ?? 'GET').toUpperCase()
}

function safeStatusCode(value) {
  return Number.isInteger(value) && value >= 100 && value < 600 ? value : 403
}

/**
 * Parse a bare `host` or `host:port` authority the way DSH's
 * `isTrustedApiRequest` does. Returns undefined for malformed entries.
 * @param value - authority text.
 * @param protocol - scheme used to parse its default port.
 * @returns the parsed URL, or undefined.
 */
function parseAuthority(value, protocol) {
  try {
    return new URL(`${protocol}//${value}`)
  } catch {
    return undefined
  }
}

/**
 * Whether a Host authority is in DSH's `connection.trustedHosts`.
 *
 * Mirrors `isTrustedAuthority` from `@deepseek-ai/dsh-client-connection`: an
 * entry with an explicit port matches that exact authority, while a port-less
 * entry matches the hostname on any port. Entries are configured by DSH itself
 * (and by plugins such as dsh-tailscale-remote), never by the incoming request;
 * malformed entries simply never match.
 * @param hostUrl - parsed Host authority of the request.
 * @param trustedHosts - DSH's mutable trusted-authority list.
 * @param protocol - listener protocol used for default-port normalisation.
 * @returns true when the authority is trusted.
 */
function isTrustedAuthority(hostUrl, trustedHosts, protocol) {
  if (!Array.isArray(trustedHosts)) return false
  return trustedHosts.some((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') return false
    const entryUrl = parseAuthority(entry, protocol)
    if (entryUrl === undefined) return false
    const otherScheme = entryUrl.protocol === 'http:' ? 'https:' : 'http:'
    const port = entryUrl.port !== '' ? entryUrl.port : (parseAuthority(entry, otherScheme)?.port ?? '')
    const canonical = port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`
    return canonical === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host
  })
}

/**
 * Structural Host/Origin/Fetch-Metadata fence aligned with DSH's own
 * `isTrustedApiRequest`.
 *
 * A request is accepted when its Host is a loopback name, the listener's own
 * bind address, or an authority in DSH's mutable `connection.trustedHosts`
 * list (for example the Tailscale Serve authority pushed there by
 * dsh-tailscale-remote). Anything else is refused with 403, as is a
 * cross-site Origin / Fetch-Metadata combination. The socket peer only has to
 * be loopback when the Host was accepted merely as a loopback name: a request
 * addressed to a configured remote authority legitimately arrives from a
 * non-loopback peer.
 *
 * Applied on **every** request, even one that arrived via `connection.fetch`
 * (defence in depth if a deployment disables DSH's own source fence), and on its
 * own when `connection` is missing (which fails closed anyway).
 * @param source - `{ headers, method, url, socket? }` or Fetch `Request`.
 * @param ctx - Host context (reads `webServer` bind host/protocol and `connection.trustedHosts` when present).
 * @returns HTTP status to reject with, or undefined when structurally trusted.
 */
export function sourceFenceStatus(source, ctx) {
  const host = readHeader(source, 'host')
  if (typeof host !== 'string' || host.trim() === '') return 403
  const webServer = ctx?.get?.('webServer', false)
  const protocol = webServer?.protocol === 'https:' ? 'https:' : 'http:'
  let hostUrl
  try {
    hostUrl = new URL(`${protocol}//${host}`)
  } catch {
    return 403
  }
  const hostname = hostUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopbackName = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
    || (hostname.startsWith('127.') && /^\d+(\.\d+){3}$/.test(hostname))
  let trustedRemoteHost = false
  if (!loopbackName) {
    const bindHost = webServer?.host
    const bindAddress = typeof bindHost === 'string' && bindHost !== ''
      && hostname === bindHost.replace(/^\[|\]$/g, '').toLowerCase()
    const connection = ctx?.get?.('connection', false) ?? ctx?.connection
    if (!bindAddress && !isTrustedAuthority(hostUrl, connection?.trustedHosts, protocol)) {
      return 403
    }
    trustedRemoteHost = true
  }

  if (!trustedRemoteHost) {
    const remoteAddress = source?.socket?.remoteAddress
    if (typeof remoteAddress === 'string' && remoteAddress !== '') {
      const ip = remoteAddress.replace(/^::ffff:/i, '')
      if (ip !== '127.0.0.1' && ip !== '::1' && !ip.startsWith('127.')) return 403
    }
  }

  if (readHeader(source, 'sec-fetch-site') === 'cross-site') return 403
  const origin = readHeader(source, 'origin')
  if (origin !== undefined && origin !== '') {
    try {
      const originUrl = new URL(origin)
      if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 403
      if (originUrl.host !== hostUrl.host) return 403
    } catch {
      return 403
    }
  }
  return undefined
}

/**
 * DSH Connection admission (`connection.admit`, falling back to the pre-0.3
 * `connection.requestRejection`). Fails closed when `connection` is absent or throws.
 * @param ctx - Host context.
 * @param source - request facts (`{ headers, method, url }` or Fetch `Request`).
 * @returns `{ status, peer }` — status undefined means admitted.
 */
export function connectionAdmission(ctx, source) {
  const connection = ctx?.get?.('connection', false) ?? ctx?.connection
  if (connection === undefined || connection === null) {
    return { status: 503, peer: undefined }
  }
  // `ctx.get('connection')` hands back a Cordis traceable proxy bound to the
  // *caller's* scope. DSH's `HostConnectionService.admit()` reads its own
  // `this.authentication` registry, and Cordis only exposes that property to
  // fibers that injected `connection.authentication`. This plugin deliberately
  // does not declare that service (it must stay loadable on hosts without it),
  // so calling `admit()` through the bound proxy throws "cannot get property
  // connection.authentication without inject" — caught below and turned into a
  // blanket 503 `forbidden`. Unwrap to the underlying service instance so the
  // method runs against the connection service's own dependencies instead.
  const service = connection[Symbol.for('cordis.original')] ?? connection
  const facts = {
    headers: source.headers,
    method: requestMethod(source),
    url: typeof source.url === 'string' ? source.url : source.url?.href ?? '',
  }
  try {
    if (typeof service.admit === 'function') {
      const result = service.admit(facts)
      if (result === undefined || result === null) return { status: 503, peer: undefined }
      if (typeof result === 'number') return { status: safeStatusCode(result), peer: undefined }
      if ('rejection' in result && result.rejection !== undefined) {
        return { status: safeStatusCode(result.rejection), peer: undefined }
      }
      if ('peer' in result && result.peer !== undefined) return { status: undefined, peer: result.peer }
      // Some admit stubs return `{ principal }` only.
      if ('principal' in result) return { status: undefined, peer: result }
      return { status: 401, peer: undefined }
    }
    if (typeof service.requestRejection === 'function') {
      const status = service.requestRejection(facts)
      if (status === undefined || status === null || status === false || status === 0) {
        return { status: undefined, peer: undefined }
      }
      return { status: safeStatusCode(Number(status)), peer: undefined }
    }
    return { status: 503, peer: undefined }
  } catch {
    return { status: 503, peer: undefined }
  }
}

/**
 * Full request admission used by every route (both via `connection.fetch` and
 * via the legacy `webServer.register` carrier).
 *
 * Order:
 *   1. structural Host / Origin / Sec-Fetch-Site / loopback peer check (403);
 *   2. per-process route token on writes & `session/unseal` (403, checked
 *      before expensive admission work and always timing-safe);
 *   3. DSH `connection` admission (401/403), fail-closed when unavailable.
 * @param ctx - Host context.
 * @param source - request facts or Fetch `Request`.
 * @param options - `{ write: boolean, tokenRequired: boolean, admitted?: { peer?: object } }`.
 * @returns HTTP rejection status, or undefined when allowed.
 */
export function routeRejectionStatus(ctx, source, options = {}) {
  const fence = sourceFenceStatus(source, ctx)
  if (fence !== undefined) return fence

  const needsToken = requestMethod(source) !== 'GET' && (options.tokenRequired === true || options.write === true)
  if (needsToken) {
    const presented = readHeader(source, ROUTE_TOKEN_HEADER)
    const expected = currentRouteToken()
    if (typeof presented !== 'string' || presented.length !== expected.length || expected.length === 0
      || !timingSafeEqual(Buffer.from(presented, 'utf8'), Buffer.from(expected, 'utf8'))) {
      return 403
    }
  }

  if (options.admitted !== undefined && options.admitted !== null) {
    if (options.admitted.peer !== undefined || options.admitted.principal !== undefined) return undefined
    // Explicitly trusted carrier still must pass DSH admission below.
  }

  // Every handler checks DSH admission itself, whether mounted on
  // `connection.fetch` or directly on `webServer`: if a test, a tool, or a
  // future `connection.fetch` change ever dispatches without the outer
  // `/api` guard, `connection.admit(request)` still runs (401/403). When
  // `connection` is absent this fails closed with 503.
  const admission = connectionAdmission(ctx, source)
  return admission.status
}

async function readRequestJson(source) {
  // Fetch Request (connection.fetch carrier).
  if (typeof source.json === 'function' && source.headers !== undefined && source.socket === undefined) {
    try {
      const body = await source.json()
      return body !== null && typeof body === 'object' ? body : null
    } catch {
      return null
    }
  }
  return readJsonBody(source)
}

function fetchJson(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })
}

//#endregion

/**
 * Business handlers shared by the `connection.fetch` and `webServer` carriers.
 * None of them performs admission — callers MUST pass admission first.
 * @param ctx - Host context.
 * @param routePath - route path.
 * @param source - request facts / Fetch Request.
 * @returns `{ status, body }`.
 */
async function handleAdmitted(ctx, routePath, source) {
  const method = requestMethod(source)
  if (routePath === ROUTES.bootstrap) {
    return { status: 200, body: { ok: true, token: currentRouteToken(), scheme: credentialCipher().scheme } }
  }
  if (routePath === ROUTES.state) {
    return {
      status: 200,
      body: {
        ok: true,
        sessionQuery: ctx.get('sessionQuery') !== undefined,
        bindings: Object.keys(readBindings()).length,
        sessions: savedSessionProviders(),
      },
    }
  }
  if (routePath === ROUTES.messages) {
    const sessionId = queryParam(source.url, 'sessionId')
    const advanced = queryParam(source.url, 'advanced') === '1'
    return { status: 200, body: await readSessionMessages(ctx, sessionId, advanced) }
  }
  if (routePath === ROUTES.binding) {
    if (method === 'GET') {
      const reverse = queryParam(source.url, 'conversationId')
      const providerParam = queryParam(source.url, 'provider') ?? ''
      if (reverse !== undefined) {
        const provider = safeProviderId(providerParam)
        return { status: 200, body: { ok: true, dshSessionId: findOwner(provider, reverse) ?? null } }
      }
      const sessionId = queryParam(source.url, 'sessionId')
      if (providerParam !== '') {
        const provider = safeProviderId(providerParam)
        return { status: 200, body: { ok: true, provider, conversationId: readBinding(sessionId, provider) ?? null } }
      }
      return { status: 200, body: { ok: true, bindings: readBindingsOf(sessionId) } }
    }
    const body = await readRequestJson(source)
    if (body === null || Array.isArray(body)) {
      return { status: 400, body: { ok: false, error: 'a JSON body is required' } }
    }
    if (body.forget === true) {
      if (body.provider !== undefined && safeProviderId(body.provider) === '') {
        return { status: 400, body: { ok: false, error: 'a valid provider id is required' } }
      }
      return { status: 200, body: { ok: true, removed: deleteBinding(body.dshSessionId, body.provider), conversationId: null } }
    }
    const provider = safeProviderId(body.provider)
    if (provider === '') return { status: 400, body: { ok: false, error: 'a provider id is required' } }
    const result = recordBinding(body.dshSessionId, provider, body.conversationId, {
      takeover: body.takeover === true,
    })
    if (result.status === 'invalid') {
      return { status: 400, body: { ok: false, error: 'a session id and a conversation reference are required' } }
    }
    if (result.status === 'conflict') {
      return {
        status: 409,
        body: {
          ok: false,
          status: 'conflict',
          error: 'conflict',
          provider,
          conversationId: result.conversationRef,
          ownerSessionId: result.owner,
        },
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        status: result.status,
        changed: result.status === 'written',
        provider,
        conversationId: result.conversationRef,
        ...(result.previousOwner === undefined ? {} : { previousOwnerSessionId: result.previousOwner }),
      },
    }
  }
  if (routePath === ROUTES.diag) {
    if (method === 'GET') {
      const since = queryParam(source.url, 'since')
      const cut = since === undefined ? 0 : Number(since)
      const all = lastDiagnostics === null || !Array.isArray(lastDiagnostics.events)
        ? []
        : lastDiagnostics.events
      return {
        status: 200,
        body: {
          ok: true,
          diagnostics: lastDiagnostics,
          recent: Number.isFinite(cut) ? all.filter((event) => event.t > cut) : all,
        },
      }
    }
    const body = await readRequestJson(source)
    if (body === null || Array.isArray(body)) return { status: 400, body: { ok: false, error: 'a JSON body is required' } }
  const events = Array.isArray(body.events) ? body.events.slice(-40) : []
  const cleanDiag = {}
  for (const key of ['shown', 'hidden', 'mounts', 'flickers']) {
    if (Number.isFinite(body[key])) cleanDiag[key] = body[key]
  }
  lastDiagnostics = { ...cleanDiag, events, at: Date.now() }
    return { status: 200, body: { ok: true } }
  }
  if (routePath === ROUTES.sessionSeal) {
    const body = await readRequestJson(source)
    if (body === null || Array.isArray(body)) return { status: 400, body: { ok: false, error: 'a JSON body is required' } }
    const provider = safeProviderId(body.provider)
    if (provider === '') return { status: 400, body: { ok: false, error: 'a provider id is required' } }
    try {
      const snapshot = saveGuestSession(body.storage, body.cookie, provider, {
        login: body.login,
        siteUrl: body.siteUrl,
        userAgent: body.userAgent,
      })
      // Returns counts and flags only — never returns token/cookie strings.
      return {
        status: 200,
        body: {
          ok: true,
          provider,
          storage: snapshot.storage.length,
          cookie: snapshot.cookie !== '',
          kept: snapshot.kept === true,
          login: snapshot.login,
          trusted: snapshot.trusted === true,
        },
      }
    } catch (error) {
      return { status: 503, body: { ok: false, provider, error: 'OS credential store unavailable: ' + messageOf(error) } }
    }
  }
  if (routePath === ROUTES.sessionUnseal) {
    const body = await readRequestJson(source)
    const provider = safeProviderId(body?.provider ?? queryParam(source.url, 'provider'))
    if (provider === '') return { status: 400, body: { ok: false, error: 'a valid provider id is required' } }
    const saved = loadGuestSession(provider)
  return {
    status: 200,
    body: {
      ok: true,
      provider,
      storage: saved === null ? [] : saved.storage,
      cookie: saved === null ? '' : saved.cookie,
      siteUrl: saved?.siteUrl ?? '',
      savedAt: saved === null ? null : saved.savedAt,
      login: saved === null ? 'unknown' : saved.login,
      trusted: saved === null ? false : saved.trusted,
      },
    }
  }
  return { status: 404, body: { ok: false, error: 'not found' } }
}

/** Whether a route requires the per-process route token header. */
export function routeNeedsToken(path) {
  return path === ROUTES.binding || path === ROUTES.diag || path === ROUTES.sessionSeal || path === ROUTES.sessionUnseal
}

/** Mount on `connection.fetch` (inherits DSH's `/api` Host/Origin fence and cookie auth). */
function mountOnConnectionFetch(ctx, connection, disposers) {
  for (const path of HTTP_ROUTES) {
    disposers.push(connection.fetch.register({
      path,
      methods: ROUTE_METHODS[path] ?? ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const rejection = routeRejectionStatus(ctx, request, {
            write: request.method !== 'GET',
            tokenRequired: routeNeedsToken(path),
          })
          if (rejection !== undefined) {
            return fetchJson({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }, rejection)
          }
          const allowed = ROUTE_METHODS[path] ?? ['POST']
          if (!allowed.includes(requestMethod(request))) {
            return fetchJson({ ok: false, error: 'method not allowed' }, 405, { allow: allowed.join(', ') })
          }
          const result = await handleAdmitted(ctx, path, request)
          return fetchJson(result.body, result.status)
        } catch (error) {
          return fetchJson({ ok: false, error: messageOf(error) }, 500)
        }
      },
    }))
  }
}

/**
 * Mount on `webServer.register` only when `connection.fetch` is unavailable.
 *
 * Exact `/api/...` routes shadow DSH's `/api` prefix route (`match()` checks the
 * exact table first), so every handler runs `routeRejectionStatus` itself and
 * fails closed (503) when `connection` is missing.
 */
function mountOnWebServer(ctx, disposers) {
  for (const path of HTTP_ROUTES) {
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        try {
          const rejection = routeRejectionStatus(ctx, req, {
            write: (req.method ?? 'GET') !== 'GET',
            tokenRequired: routeNeedsToken(path),
          })
          if (rejection !== undefined) {
            json(res, rejection, { ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' })
            return
          }
          const allowed = ROUTE_METHODS[path] ?? ['POST']
          if (!allowed.includes(requestMethod(req))) {
            res.setHeader?.('allow', allowed.join(', '))
            json(res, 405, { ok: false, error: 'method not allowed' })
            return
          }
          const result = await handleAdmitted(ctx, path, req)
          json(res, result.status, result.body)
        } catch (error) {
          json(res, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))
  }
}

/**
 * Register this plugin's routes.
 *
 * Never registers `session/restore` or `session/save`. Guest login material
 * lives in the renderer; the Host only seals/unseals it with OS credential
 * protection for persistence across restarts. Migration of legacy plaintext
 * snapshots to v4 ciphertext runs immediately on apply.
 * @param ctx - Host context carrying `webServer` (and optionally `connection`).
 */
export function apply(ctx) {
  currentRouteToken()
  try {
    migratePlaintextSessions()
  } catch {
    // Migration is best-effort on boot; individual reads still upgrade or skip.
  }

  let disposers = []
  let fetchMounted = false
  let torn = false

  const disposeCurrent = () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose?.()
      } catch {
        // Disposer already ran.
      }
    }
  }

  const upgradeToConnectionFetch = () => {
    if (torn || fetchMounted) return
    const connection = ctx.get?.('connection', false) ?? null
    if (connection?.fetch === undefined || typeof connection.fetch.register !== 'function') return
    // Same synchronous tick: drop the shadowing exact routes before mounting
    // the Fetch routes under DSH's authenticated `/api` prefix handler.
    disposeCurrent()
    mountOnConnectionFetch(ctx, connection, disposers)
    fetchMounted = true
  }

  const initialConnection = ctx.get?.('connection', false) ?? null
  if (initialConnection?.fetch !== undefined && typeof initialConnection.fetch.register === 'function') {
    mountOnConnectionFetch(ctx, initialConnection, disposers)
    fetchMounted = true
  } else {
    mountOnWebServer(ctx, disposers)
  }

  ctx.effect(() => {
    upgradeToConnectionFetch()
    return () => {
      torn = true
      disposeCurrent()
    }
  }, 'context-webchat: HTTP routes')

  // `connection` may be published after this plugin loads. Prefer Cordis's
  // late-binding `ctx.inject(['connection'], scope => ...)`: it runs a child
  // fiber once `connection` is active and disposes it (plus its
  // `connection.fetch` routes) automatically when either `connection` or this
  // plugin unloads.
  //
  // Test harnesses with a plain `(names, cb)` stub have no `scope.get`, so fall
  // back to `upgradeToConnectionFetch` for those.
  if (typeof ctx.inject === 'function') {
    try {
      const fiber = ctx.inject(['connection'], (scope) => {
        const target = scope?.get?.('connection', false) ?? ctx.get?.('connection', false) ?? null
        if (target === null) return undefined
        if (typeof scope?.get !== 'function') {
          upgradeToConnectionFetch()
          return undefined
        }
        if (torn || fetchMounted) return undefined
        // Mount on `connection.fetch` via the scope's effects so disposal of
        // this injected fiber cleans up its routes automatically.
        const childDisposers = []
        // Mount Fetch routes on `scope.effect` so Cordis cleans them up even if
        // an exception occurs partway through registration, then remove our
        // shadowing `webServer` exact routes.
        for (const path of HTTP_ROUTES) {
          const registerOne = () => target.fetch.register({
              path,
              methods: ROUTE_METHODS[path] ?? ['POST'],
              requestBody: 'buffered',
              fetch: async (request) => {
                try {
                  const rejection = routeRejectionStatus(scope, request, {
                    write: request.method !== 'GET',
                    tokenRequired: routeNeedsToken(path),
                  })
                  if (rejection !== undefined) {
                    return fetchJson({ ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' }, rejection)
                  }
                  const allowed = ROUTE_METHODS[path] ?? ['POST']
                  if (!allowed.includes(requestMethod(request))) {
                    return fetchJson({ ok: false, error: 'method not allowed' }, 405, { allow: allowed.join(', ') })
                  }
                  const result = await handleAdmitted(scope, path, request)
                  return fetchJson(result.body, result.status)
                } catch (error) {
                  return fetchJson({ ok: false, error: messageOf(error) }, 500)
                }
              },
            })
          if (typeof scope.effect === 'function') {
            scope.effect(registerOne, `context-webchat: fetch route ${path}`)
          } else {
            childDisposers.push(registerOne())
          }
        }
        disposeCurrent()
        fetchMounted = true
        return () => {
          for (const d of childDisposers.splice(0).reverse()) d()
          fetchMounted = false
          if (torn) return
          // Connection went away: remount fenced webServer routes which fail closed.
          // When Cordis runs `scope.effect` disposers, it runs child effects before
          // this callback returns, so `connection.fetch` registrations are already gone.
          mountOnWebServer(ctx, disposers)
        }
      })
      if (fiber !== null && typeof fiber.then === 'function') {
        fiber.then(undefined, () => { /* connection never became available; fallback stays fenced */ })
      }
    } catch {
      // Fallback webServer routes (fenced + fail-closed without connection) remain active.
    }
  }
}
