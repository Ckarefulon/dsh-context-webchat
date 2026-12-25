# dsh-context-webchat

A [DSH](https://github.com/deepseek-ai) sidebar plugin that embeds **real web
chat sites** next to your session, binds one conversation per DSH Session and
provider, and pastes selected DSH context into that site's composer like a real
Ctrl+V — background first (so long logs become a document/attachment on sites
that convert them), then your question, and optionally presses Enter for you.

The tab opens on the **quote interface** by default. A first run asks you to
choose a chat site; after that the chosen site is remembered. DeepSeek is
supported but deliberately **not recommended** — see [DeepSeek](#deepseek).

- [Supported sites](#supported-sites)
- [What it does](#what-it-does)
- [Install](#install)
- [Using it](#using-it)
- [DeepSeek](#deepseek)
- [Privacy](#privacy)
- [Known limitations](#known-limitations)
- [How it works](#how-it-works)
- [Development](#development)
- [Publishing](#publishing)

## Supported sites

| Group | Site | Home |
|---|---|---|
| 国内版 | 智谱清言 GLM | `https://chatglm.cn/` |
| 国内版 | 通义千问 Qwen | `https://www.qianwen.com/qianwen/` |
| 国内版 | Kimi | `https://www.kimi.com/` |
| 国内版 | 豆包 | `https://www.doubao.com/chat/` |
| 国内版 | 腾讯元宝 | `https://yuanbao.tencent.com/` |
| 国内版 | **DeepSeek（不推荐）** | `https://chat.deepseek.com/` |
| 国际版 | GLM (Z.ai) | `https://chat.z.ai/` |
| 国际版 | Qwen Chat | `https://chat.qwen.ai/` |
| 国际版 | ChatGPT | `https://chatgpt.com/` |
| 国际版 | Claude | `https://claude.ai/` |
| 国际版 | Gemini | `https://gemini.google.com/app` |
| 国际版 | Grok | `https://grok.com/` |

Every site keeps **its own login** and **its own conversation per DSH Session**.
In the site chooser you can fold either group and move a site up or down with
`↑`/`↓`; both choices are remembered.

Adding another site is one entry in the `PROVIDERS` table in
`src/client/index.js` — a name, a homepage, the hostnames it owns, its
conversation-URL patterns and its composer selectors. No branch elsewhere in the
guest, binding, login or fill code is needed.

## What it does

| | |
|---|---|
| **Real web app** | The site itself, in a sidebar tab. Not an iframe, not an API. |
| **Quote interface first** | The tab opens on the context picker; 「返回网页」 jumps to this Session's bound site and conversation and shows it. |
| **Many sites** | GLM, Qwen, Kimi, Doubao, Yuanbao, ChatGPT, Claude, Gemini, Grok and DeepSeek. |
| **Per-site login** | Each provider gets its own browser partition and its own OS-encrypted login snapshot. |
| **One conversation per DSH Session** | Every Session remembers a conversation on every site it has used. |
| **Follows the session you switch to** | Switch DSH Sessions and the panel follows that Session's site and bound conversation. |
| **Send in an unbound conversation, then re-bind** | You can send straight into whatever conversation the page shows (even one bound to another DSH Session); once the send is confirmed, that conversation is re-bound to the current DSH Session. |
| **Manual context push** | Tick rows, add a question, preview it, then fill — or fill and send. |
| **Questions included** | The agent's questions to you, their options, and your answers are quotable too. |
| **Todo list included** | The agent's todo list is quotable without turning anything on. |
| **Two views** | 「消息」 quotes row by row; 「轮次」 groups the session into turns — one tick takes a whole turn, and four boxes narrow it by kind. |
| **Advanced opt-in** | Thinking, tool calls and results stay out of the list — and out of the request — until you ask for them. |
| **No back-flow** | The site's answers are never written back into your DSH conversation. |

## Install

Requires DSH Desktop **0.2.0-rc.1 or newer**, and a profile that is already
initialised (the `desktop` profile is created by the app on first run).

```bash
dsh plugin --profile desktop add dsh-context-webchat
```

Then restart DSH Desktop. The tab appears in the sidebar column's guide.

`lib/` is committed to this repository on purpose, and there is no `prepare`
script, so the install needs **no build step and no pnpm `allowBuilds`
approval**.

<details>
<summary>Installing from a local clone instead</summary>

```bash
git clone https://github.com/Ckarefulon/dsh-context-webchat
dsh plugin --profile desktop add /absolute/path/to/dsh-context-webchat
```
</details>

<details>
<summary>Upgrading from dsh-deepseek-webchat</summary>

The plugin was renamed from `dsh-deepseek-webchat`. Remove the old package and
add the new one; saved bindings and the DeepSeek login snapshot are read from
`~/.dsh/dsh-deepseek-webchat/` on first use and written to
`~/.dsh/dsh-context-webchat/` from then on:

```bash
dsh plugin --profile desktop remove dsh-deepseek-webchat
dsh plugin --profile desktop add dsh-context-webchat
```
</details>

<details>
<summary>Uninstalling</summary>

```bash
dsh plugin --profile desktop remove dsh-context-webchat
```

Your bindings and saved logins live in `~/.dsh/dsh-context-webchat/` and are
left in place; delete that directory to remove them too.
</details>

## Using it

1. **Open the tab.** Pick 「上下文询问」 from the sidebar column's guide.
2. **Choose a site.** On first use the chooser is the first thing the tab shows.
   The two groups fold; `↑`/`↓` reorder sites within a group. The choice is
   remembered, and each site has its own login.
3. **Sign in** to that site. It is a normal browser login inside the panel.
4. **Fill a quote into the site once** with 「填入并发送」 or 「仅填入」.
   Sending does not require this Session to be bound to the page first — if
   the page is showing a conversation this Session has not bound (even one
   bound to another DSH Session), it sends right there, and once the send is
   confirmed (the composer clears, and the conversation URL is read after any
   new-chat redirect) that conversation is **re-bound to the current DSH
   Session**. 「仅填入」 only pastes; when you press Enter yourself inside the
   page, a passive listener notices the real submit and re-binds the
   conversation that received it. Merely opening the site or letting it
   redirect to an old chat never binds or steals a conversation on its own.
5. **Quote context.** The list opens scrolled to the newest rows. The panel has
   two views, and a segmented switch in the top strip decides which one the list
   shows:

   - **「消息」** is the row-by-row view. Click a row to flip it. **Press the
     first row, then hold Shift and click another** to give the whole span from
     the anchor to the row you clicked — both ends included — **one state**: if
     the clicked row was unticked, the span is ticked; if it was ticked, the span
     is cleared. Keep Shift down and click again to move the span's far end; let
     go of Shift and the next Shift-click starts a new range. 「全选」「清除」
     「重新读取」「附上说明」 and 「选末尾 N」 are on the strip under the top one.
   - **「轮次」** groups the session into turns — one per human message. It opens
     with **nothing ticked**: no preset is restored from a previous run and no
     rows are selected automatically. A turn has **two independent controls**:
     a tick at its head that takes **the whole turn** in one click, and the four
     kind boxes (**用户输入**, **最终输出**, **过程对话**, **详细内容**) that
     narrow it to those kinds. The same four boxes sit on the strip above the
     list as explicit **batch actions** for the turns currently listed — they
     also start unchecked; clicking one selects that kind, clicking again clears
     it.

   Both views tick the **same** selection, so switching views never changes what
   is about to be sent. The list holds your turns, the assistant's replies,
   **the agent's todo list**, **the questions it asked you**, and **your
   answers** to them.
6. **Press 「填入并发送」 or 「仅填入」.** Both fill through a **real clipboard
   paste** (`<webview>.paste()` against the system clipboard, so the site sees
   `isTrusted: true` `paste` and `insertFromPaste` events — not `insertText`,
   which skips paste handlers entirely). Filling happens in **two pastes**:
   first the background blockquote (with the 「附上说明」 preamble if ticked),
   so sites that turn a long Ctrl+V into a document/attachment convert it into
   a file card; then the question from the 「要一起发送的问题或指令」 box, pasted
   after it without clearing the composer. Your previous clipboard contents are
   restored afterwards.

   「填入并发送」 is the primary button: after the two pastes and a short dwell
   it presses Enter for real, no more than once every 20 seconds and twelve
   times an hour. 「仅填入」 sits beside it and leaves the Enter key to you.

The toolbar also has a site button (reopen the chooser), 「刷新」 (reload the
page) and 「解除绑定」 (forget this Session's conversation on the current site).
「返回网页」 (shown on the picker) always opens the conversation bound to the
**current** DSH Session — switching to that Session's bound site first if the
panel was left on another site — rather than showing whatever page another
Session left behind.

Switching to a different DSH Session follows *that* Session's site (the site it
last used, or the site it has a binding on) and moves the shared guest to its
bound conversation there. Only the visible foreground body can drive the
guest; hidden retained bodies stay quiet.

### Choosing how much of each turn to quote

The four turn kinds are:

| | What it is |
|---|---|
| **用户输入** | What you typed, plus the option you picked when the assistant asked a question. |
| **最终输出** | The turn's **last** assistant reply. Empty while the turn is still running. |
| **过程对话** | The turn's *other* assistant replies, plus the questions asked and the todo list. |
| **详细内容** | Thinking, tool calls and results, commands, compaction summaries — by far the largest. |

Nothing is selected when the turn view opens. An old `dsh-context-webchat.turnPreset`
entry in browser storage is ignored; a new session does not pre-tick input,
final output or working dialogue. Tick a whole turn at its head, or expand a
turn and tick only the kinds you want. Per-turn ticks add only that turn's rows
and do not affect other turns. The four boxes on the strip are a convenience for
explicitly selecting or clearing a kind across the turns currently listed, like
「全选」; they have no persistent "default" meaning and reset to unchecked on a
fresh open.

详细内容 is the one that costs megabytes, so it is also the one the plugin does
not fetch until you explicitly tick that kind on a turn (or enable 高级 in the
message view). Arriving detail rows start unticked apart from the kind you asked
for; no other turn is touched.

## DeepSeek

DeepSeek is in the list because people ask for it, but it is **not recommended**
and is never the default. Its web app is the one users most often report account
bans on when input arrives through automation-like channels. The plugin already
uses Electron's real input pipeline and paces automatic sending, but no amount of
pacing makes a web-chat account safe from a vendor that decides your traffic
looks scripted. If you need DeepSeek reliably, use its API rather than its web
app.

Every other site carries the same theoretical risk — this is the nature of
putting text into a web app — but DeepSeek is singled out because its enforcement
is the most reported. Choose a different site from the chooser and keep DeepSeek
for reading only if you care about the account.

## Privacy

**What is sent, and when.** Only the rows you tick, and only when you click
「仅填入」 or 「填入并发送」. Both are explicit actions; the plugin has no timer
and no background upload.

**What is never offered.** The host half filters the session log before it
reaches the picker, dropping in **both** modes:

- `system/message` and `developer/message` events,
- **injected `user/message` events** — agent instructions, skill catalogs, goal
  rounds, time context, compaction checkpoints, team and webhook deliveries,
  which DSH records as user messages but which you never typed. Only events whose
  `source.kind` is `user` (your turns) are treated as yours. On DSH 0.3 an answer
  to the agent's question is recorded as an `ask_user_question` tool result; the
  plugin turns that back into an answer row in the turn that asked instead of
  dropping it or listing it as a raw tool result,
- approval records, request headers, model and sandbox selections.

**What rc.4 changed in the log.** A tool call exists twice on disk (in the
assistant message and as `tool/call`); only the standalone record is listed.
Compaction and image offload also write *replacement* events
(`surfaceOp: {op:'replace', …}`) beside the original transcript; those are
model-input copies, not new turns, so the picker quotes only append-origin
events. Compaction summaries may be a content-block array or an old string, and
both are read. Tool-call blocks in logs that predate `tool/call` still appear.

**What is off by default.** The model's private reasoning blocks, tool calls and
tool results are **not** offered until you turn on the advanced switch. A todo
list is the exception: it is the agent's own plan, which you are already reading
on screen, so it is offered by default.

**What is stored locally.** Under `~/.dsh/dsh-context-webchat/`:

- `bindings.json` — DSH Session id → provider → conversation URL. No message
  content, ever.
- `sessions/<provider>.json` — a **version 4 encrypted** snapshot. Only
  ciphertext is written to disk: the `storage` and `cookie` strings are sealed
  with the operating system's credential protection — **Windows DPAPI**
  (`ProtectedData`, `CurrentUser` scope), **macOS Keychain** or **Linux
  `secret-tool`** (libsecret) holding an AES-256-GCM key — and files are written
  with owner-only permissions (`0600` / `0700` directories on POSIX). The Host
  never falls back to plaintext when the OS credential store is unavailable.
  Non-auth `localStorage` preferences (theme, banners, selected model, etc.)
  are **not** persisted; only keys matching auth/token/session/login patterns
  are kept. Inside the sealed payload the state is still labelled honestly:
  `login` is `account`, `anonymous`, or `unknown`, and `trusted` is true only
  for an explicit account state. An anonymous or unknown snapshot never
  replaces a saved `account` snapshot.

  Older plaintext snapshots (`version` 2 or 3, and the pre-rename
  `~/.dsh/dsh-deepseek-webchat/session.json`) are migrated to version 4
  automatically on startup and read; the old plaintext file is replaced (or
  deleted, for the pre-rename copy) once the encrypted write succeeds.

**HTTP security (issue #1).** The unauthenticated `/session/restore` and
`/session/save` endpoints **no longer exist**. All plugin routes are mounted on
`connection.fetch` (so they pass through DSH's own Host/Origin fence and
browser-session cookie authentication, never shadowing `/api` with an unadmitted
`webServer` exact route), and additionally check:

- Host must be loopback, the listener's own bind address, or an authority in
  DSH's `connection.trustedHosts` (for example the Tailscale Serve authority
  registered by `dsh-tailscale-remote`); `Origin` must match when present and
  `Sec-Fetch-Site` must not be `cross-site`. A non-loopback socket peer is only
  refused when the Host was accepted merely as a loopback name — remote access
  that DSH itself admits (such as the Tailscale copy mode below) keeps working;
- DSH `connection.admit()` / `requestRejection()` on every request — failing
  closed (503/401/403) when `connection` is missing;
- a per-process random `x-dsh-context-webchat-token` (issued only by the
  authenticated `GET /bootstrap` route) on all write requests and on
  `POST /session/unseal`, plus `POST`-only enforcement on seal/unseal.

Saved guest tokens and cookies are never returned from a general HTTP route.
The renderer keeps restored state for its `<webview>` partition and asks the
Host only to seal/unseal the encrypted file on its own origin.

**No telemetry.** The plugin makes no network request of its own. The only
traffic is each site talking to itself inside its own guest.

**The page runs sandboxed.** The desktop shell approves every guest with
`nodeIntegration: false`, `contextIsolation: true`, `sandbox: true` and
`webSecurity: true`, and refuses every permission request. The page cannot reach
your files or your DSH process.

## Known limitations

**Every site is somebody else's page.** The composer selectors and conversation
URL patterns are best-effort and will need updates when a site redesigns. A
broken selector means the panel says it could not find the composer; it never
falls back to synthetic events that would look even more like a script.

**Snapshots are not a full cookie jar.** The DSH Host runs as a separate Node
child process, not inside Electron, so the plugin cannot reach Electron's cookie
store. It can only read `document.cookie` from inside the guest; HttpOnly
cookies, and the original cookie's `HttpOnly`, `Secure`, `SameSite` and exact
expiry attributes, cannot be captured or replayed through it. Restorable values
are rewritten with `path=/` on the provider's origin before the page is reloaded
once. A snapshot labelled `account` only means the page explicitly reported a
non-guest login in this run — it does not promise that a later launch can
restore HttpOnly credentials. If the site's own flags cannot be read, the panel
says the sign-in state is unknown rather than claiming you are signed in.

**One shared browser guest per provider, one owner at a time.** Each provider
has one guest partition for the run so a login is not repeated per Session.
Only the visible foreground tab body may drive, navigate, observe or bind that
guest. DSH 0.3 keeps hidden Session bodies mounted, so the plugin tracks their
ownership explicitly, fences late async replies, and hands the guest to another
visible pane when the foreground one hides. A conversation that was present
when a Session took over the guest is never adopted automatically; an unowned
conversation created by the Session can be bound after it settles, and a
conversation owned by another Session is refused (HTTP 409) and shown as a
foreign binding. 「解除绑定」 forgets only the current Session's binding on the
current provider and returns to the site's home; other providers and Sessions
are untouched.

**The guest partition is per-run.** The shell hands out a process-lifetime
session partition and the plugin cannot ask for a persistent one. Login survival
is the snapshot-and-replay above, not a persistent browser profile. Each
provider gets its own partition, so signing into one site does not disturb
another.

**International sites may need network access.** `chatgpt.com`,
`claude.ai` and `gemini.google.com` are not reachable from every network.
That is a network issue, not a plugin one.

**A very long session lists only its newer rows.** Individual rows are capped
at 4000 characters and a reply at about 2 MB of text; the oldest rows are left
out and the list says how many.

**The list is a fixed box that scrolls.** Its height is measured from the
viewport and set inline rather than left to `flex`, because the shell's tab body
has no height at some sidebar widths.

**A message event without an id no longer takes the session with it.** The
reader prefers the live Session's own log and falls back to a read-only
persistence handle, neither of which replays.

**Embedding is desktop-only; remote web access has a copy mode.** The embedded
site needs the desktop browser guest channel. When the page is opened through a
remote browser (Tailscale Serve / another device) or a plain `dsh web` profile,
there is no Electron preload and therefore no `dshDesktop.browser`: the panel no
longer stops at a dead-end “no browser channel” notice. The quote picker keeps
working against the Host over HTTP — the same filters, message/turn selection,
preview and compose — and the action row becomes **复制引用内容 (Copy quote text)**
and **打开站点 (Open site)**:

1. pick the rows and optionally type a question;
2. press **复制引用内容** — it uses the async Clipboard API when the remote page
   allows it, and falls back to a temporary textarea plus `execCommand('copy')`;
   if both are refused, open **预览** to select and copy manually;
3. press **打开站点** to open the chosen provider's web app in a new tab (a
   blocked popup reports the URL to open by hand), paste, and send there.

Remote mode never creates a guest lease, never posts browser-state snapshots and
never navigates or overwrites a Session's desktop binding; toolbar Reload,
Unbind, Fill and Send are hidden because there is no embedded composer.
Conversation continuity in remote mode therefore stays with the browser tabs the
user opens; it is not recorded back into the desktop binding map.

**One tab per DSH Session.** The tab kind is single-instance, so you cannot open
two chat panels side by side for the same Session.

## How it works

<details>
<summary>Architecture</summary>

Two halves, as DSH plugins are:

**Host half** (`lib/index.js`, exports `.`) runs in the DSH Host process and
serves six routes under `/api/dsh-context-webchat/`:

| Route | Methods | Purpose |
|---|---|---|
| `bootstrap` | `GET` | Issue the per-process write-route token (requires DSH auth). |
| `state` | `GET` | What the panel needs to describe itself. |
| `messages?sessionId=[&advanced=1]` | `GET` | The Session's quotable rows, filtered. |
| `binding` | `GET`, `POST` | Read (GET) / write, forget (POST + token) the Session → provider → conversation map. |
| `session/unseal` | `POST` | Decrypt one provider's saved login state (requires DSH auth **and** token header). |
| `session/seal` | `POST` | Encrypt and persist one provider's login state; returns counts only (requires token). |
| `diag` | `GET`, `POST` | Optional browser-half diagnostics. |

The legacy `session/restore` and `session/save` routes are gone.

It reads messages through `ctx.sessionQuery.readSession()`, live-preferred, and
reduces the raw event log with the same text-extraction rules the harness itself
uses. The extracted rows are cached and revalidated with a cheap token (live
`seq` or persistence revision).

Bindings are stored as version 2:

```json
{ "version": 2, "bindings": {
  "session-…": {
    "glm-cn": "https://chatglm.cn/chat/agent/…",
    "deepseek": "https://chat.deepseek.com/a/chat/s/…"
  }
} }
```

Version 1 (a bare DeepSeek conversation id per Session) is read on migration.
References are trimmed and URLs lose their fragment before storage and
lookup. `POST binding` answers `{ ok:true, status:'written'|'unchanged' }` for an
accepted write, `400` for a missing id/reference, and `409` with
`ownerSessionId` when another Session already owns that conversation on the
same provider. A refusal is never cached as a success.

**Browser half** (`lib/client.js`, exports `./client`) registers the sidebar tab
type and its body. The `PROVIDERS` table lives there.

**The guest, and why it is not an iframe.** The sites send
`Content-Security-Policy: frame-ancestors 'none'`, so an `<iframe>` is refused.
The bundle asks `globalThis.dshDesktop.browser.acquire('context-webchat-<id>')`
for a reservation and attaches a `<webview>` whose `src` is `about:blank#<lease>`
and whose `partition` is the issued one.

**Why the guests live outside React.** A `<webview>` is destroyed when it leaves
the document, so a slot-owned guest would reload on every tab switch. The
elements live in a container the plugin owns at the document root; the panel body
only measures its rectangle. Each provider's guest is created lazily and kept in
that shared container; only the active one is shown. Each mounted body owns a
private `ctx` (Session, provider, binding, epoch, adoption rules); the foreground
is handed over explicitly, so the hidden retained bodies of DSH 0.3 cannot drive
or bind the shared guest. The plugin releases every desktop lease when the plugin
is disposed; the desktop shell also releases the window's leases on navigation,
renderer exit or window destruction.

**Why a conversation works.** The plugin stores the settled URL of the guest
when it matches one of that provider's conversation patterns. Restoring is a
plain navigation to the stored URL — no in-page JavaScript is needed.
</details>

## Development

Plain JavaScript ESM. No TypeScript, no bundler, and **no dependencies**: React
is supplied by the shell at runtime.

```bash
npm run build        # copy src/ -> lib/
npm test             # node --test
npm run check:render # the same, plus the tests that need a DOM
```

`lib/` is a byte-for-byte copy of `src/` and **is committed**, because a
git-hosted plugin must not need a build step on install. `npm test` asserts the
two still match.

After editing `src/`, run `npm run build` and commit both trees.

The tests that render are `test/render.test.mjs`, `test/picker-dom.test.mjs`,
`test/list-height.test.mjs`, `test/layout.test.mjs`,
`test/guest-lifecycle.test.mjs` and `test/remote-dom.test.mjs`. They skip without
local React/jsdom;
`npm run check:render` installs those into a git-ignored `.tools/`.

```
src/index.js          host half    -> lib/index.js
src/client/index.js   browser half -> lib/client.js   (flat, not lib/client/index.js)
```

### Why the browser half is `lib/client.js` and not `lib/client/index.js`

DSH resolves a package's browser half by joining `exports["./client"]` onto the
package root and reading it as an **exact file path** — no extension and no
directory-index fallback. A mismatch aborts the whole Host boot with
`MissingClientBundleError`. `npm test` asserts every exported path exists.

## Publishing

This package is published to npm as `dsh-context-webchat`. `package.json`
carries `publishConfig` (`access: public`, `registry: https://registry.npmjs.org/`).

Releases are **automatic** after the package exists: push to `main` and
`.github/workflows/publish.yml` runs the suite, then publishes — but only if
`package.json`'s `version` is one the registry does not already have. So a
release is: bump `version`, run `npm run build`, commit `src/` and `lib/`
together, push to `main`.

The first publish of a new package cannot use Trusted Publishing, because npm
only lets a trusted publisher be attached to a package that **already exists on
the registry**. Publish once by hand from a checkout:

```bash
npm publish
```

Then on npmjs.com: package → Settings → Trusted Publisher → GitHub Actions, with
repository `Ckarefulon/dsh-context-webchat`, workflow `publish.yml`, environment
blank. After that the workflow takes over.

The old `dsh-deepseek-webchat` package should be deprecated with a pointer to
the new name (this needs an npm login with rights to the old package):

```bash
npm deprecate dsh-deepseek-webchat "renamed to dsh-context-webchat"
```

## License

MIT. See [LICENSE](LICENSE).

Not affiliated with any of the sites listed above. Their names and marks belong
to their owners.
