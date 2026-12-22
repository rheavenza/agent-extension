# SNOW → Splunk Agent

A Chrome/Edge (MV3) side-panel chat agent. It reads ServiceNow tickets from a tab you already have open, then runs Splunk searches in a Splunk tab you already have open. It uses your existing browser sessions, so there's no login, no stored credentials and no backend. The agent loop runs in the side panel and calls Anthropic, OpenAI or NVIDIA NIM directly with your API key.

It has two modes, picked in the chat header:

- **SNOW → Splunk**: the ticket → logs investigation described below.
- **Browser**: a general agent for the page you're looking at. It clicks, fills in and submits forms, scrolls, plays and pauses videos and moves on to the next one. See [Browser mode](#browser-mode).

## Install

```bash
pnpm install
pnpm build            # → .output/chrome-mv3   (pnpm build:edge for Edge)
```

Each build is stamped with the `package.json` version, the short git commit (`-dirty` if there were
uncommitted changes) and the build time. You can see it next to the Send button in the side panel,
at the top of the Settings page, and next to the version on `chrome://extensions`. Bump `version` in
`package.json` when you cut a release.

1. Go to `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and pick `.output/chrome-mv3`.
3. The Settings page opens on first install. Set:
   - the provider, API key and model
   - your ServiceNow URL pattern, e.g. `https://acme.service-now.com/*`
   - your Splunk URL pattern, e.g. `https://splunk.corp.example.com:8000/*`
4. Click **Save & grant access**. Chrome asks for access to exactly those sites plus the provider's API host.
5. Click the toolbar icon to open the chat.

For development, `pnpm dev` launches Chromium with hot reload (it needs Chrome or Chromium installed).

## How it works

| Tool | What it does | Approval |
|---|---|---|
| `list_tabs` | Lists the open ServiceNow and Splunk tabs plus the tab you're looking at. Other tabs are only counted, so their titles and URLs never reach the model provider. | – |
| `read_servicenow_ticket` | Reads the record open in the ServiceNow tab, or one you name by number, via `/api/now/table` with your session token (`g_ck`). Includes the journal, the indicators found in the text (hosts, IPs, IDs, error codes, exceptions) and a suggested Splunk time window, both worked out in code. | – |
| `servicenow_query` | Runs an encoded query, e.g. tickets you opened | – |
| `servicenow_get_ci` | Looks up a CI in the CMDB from its own class table (hostnames, FQDN, IP, OS, support group) with its relationships | – |
| `servicenow_related` | Changes on the same CI that overlap the incident window (minutes before the incident, in progress or not), other incidents on the CI, and open problems. Filtered by raw UTC times in code. | – |
| `servicenow_kb_search` | Searches published knowledge articles (full-text, falling back to title words) | – |
| `servicenow_attachments` / `servicenow_read_attachment` | Lists a record's attachments and reads text ones: start and end of the file, or only lines containing given terms, with line numbers | – |
| `servicenow_save_attachment` | Saves an attachment (text, PDF, image, Excel, zip) to the [file workspace](#file-workspace) | – |
| `servicenow_add_note` | Adds a work note or comment | **always** |
| `splunk_search` | Runs SPL through Splunk Web's `splunkd/__raw` proxy with your session and CSRF cookie, polls the job, and returns capped results. It then shows the job (`?sid=`) in a Splunk tab the agent opens in the background and reuses, so you see the same search. Your own Splunk tabs are never navigated. | only for `delete`, `collect`, `outputlookup`, `sendemail`, `map`, `rest`, `script`, `savedsearch`, …, and for macros not listed under **Settings → Trusted Splunk macros** |
| `splunk_get_results` | Reads more rows from a job by sid (paging, specific fields) without running the search again | – |
| `splunk_field_summary` | Top values per field across all events a job scanned, from the job's summary, without pulling the events | – |
| `splunk_timeline` | Counts over time for a base search, with the peak, first and last event and spike onset worked out in code | same as `splunk_search` |
| `splunk_validate_spl` | Parses SPL without running it (`parse_only=true`) and shows the pipeline with macros expanded | – |
| `splunk_knowledge` | Lists saved searches, macros, eventtypes or lookups across apps | – |
| `splunk_metadata` | Lists indexes, sourcetypes, hosts or sources | – |
| `read_page_text` | Reads the visible text of any tab (shadow DOM and iframes included). Fallback when the APIs are blocked by ACLs. | – |
| `workspace_files` / `workspace_read` / `workspace_search` | Lists, opens and searches files in the [file workspace](#file-workspace) | – |
| `search_memory` / `rate_memory` | Recalls saved playbook notes / records whether one helped | – |
| `save_memory` | Saves or updates a playbook note | **always** |

A turn that pauses for your approval keeps its step and time budget when it resumes. Time spent waiting for you to click Approve doesn't count.

Each request is injected into your tab with `chrome.scripting.executeScript` and runs with that page's origin, so the browser attaches your cookies itself.

Searches that time out are finalized (Splunk stops and keeps what it found), searches you stop are cancelled, and every job is created with `auto_cancel` so a closed panel doesn't leave it running against your search quota.

To keep long investigations within the context window, one Splunk result is capped at about 40k characters, and only the three most recent large results stay in full in what the model sees. Older ones are cut to their metadata and a few sample rows. The chat keeps every result in full.

Ticket text and log events are treated as untrusted. They reach the model wrapped in `<untrusted source="...">` tags, with any such tag inside the data defused. The system prompt tells the model to ignore instructions found in them, and every write needs your approval. Images in the model's replies are never rendered, so injected text can't leak data through an image URL, and only http(s) links are kept.

**Tip:** put your environment's conventions in **Settings → Extra instructions**, for example: "app logs: `index=app_prod sourcetype=app:json`; ServiceNow `cmdb_ci` equals the Splunk `host`". This is the biggest single improvement to search quality.

## Memory (self-improving playbooks)

In SNOW → Splunk mode, after an investigation that finds the answer, the agent proposes a **playbook note** with `save_memory`. A note records:
- **Applies to:** how to recognise this kind of ticket
- **Keywords**
- **Fast route:** index/sourcetype, field mappings, and the SPL that worked, with placeholders
- **Dead ends:** what to skip next time
- **Root cause and resolution**

The note is **saved only after you approve it** on the card in the chat. Approving every save keeps planted text in a ticket or log from writing itself into future sessions. If a save would replace a note you already have (same id or same title), the card says so and shows the current fast route.

Each new turn gets a one-line index of saved notes in its prompt. When a ticket looks familiar, the agent calls `search_memory`, follows the stored route first and checks it against live data. Afterwards it calls `rate_memory`, so routes that keep working are ranked first. Repeat investigations update the same note instead of creating duplicates. Recalled notes, and the index in the prompt, reach the model wrapped as untrusted data, like ticket text.

Manage notes in **Settings → Memory**: search, edit, delete, and export/import as JSON (to copy them to another computer or share them with teammates). You can turn memory off, or have the agent save only when you ask.

## File workspace

Both modes share a private workspace of files, kept inside the extension between chats. Files get there three ways:
- **Attach** in the chat box (or **Files → Add**) adds files from your computer.
- In SNOW → Splunk mode, the agent saves ticket attachments with `servicenow_save_attachment`.
- In Browser mode, the agent downloads links with `browser_save_file`. It fetches them with your session, so nothing lands in your Downloads folder. Sites that build a file only when you click a button don't work this way: download the file yourself and attach it.

**Files** lists what is stored and lets you delete it. Files stay in this browser, but the parts the agent opens are sent to your model provider, like ticket and page text, and are wrapped as untrusted data.

What it can open, recognised by content rather than by name:

| Type | What the agent gets |
|---|---|
| Text (logs, txt, JSON, CSV, XML, code) | The text |
| PDF | The text, page by page. Pictures in it are not included, and scanned PDFs have no text to read: attach a screenshot instead. |
| Excel (`.xlsx`, `.xlsm`) | Every sheet as numbered CSV rows, with the last calculated value of formulas |
| Images (PNG, JPEG, GIF, WebP, BMP) | The picture itself, scaled to at most 1568 px. Works with Anthropic and OpenAI models that accept images. With NVIDIA NIM the agent says it can't see the image. |
| `.zip` | Each file inside, saved separately (first 50; zips inside zips are skipped) |

Word, PowerPoint, old `.xls` and other archives can't be opened yet. Only the extracted text or scaled picture is kept, not the original file.

Limits: 25 MB per original file, 10 MB of text per file, 100 MB and 200 files in total. Nothing is deleted automatically; when the workspace is full, saving fails until you delete something.

Files saved in SNOW → Splunk mode can hold ticket or log data, so opening one in Browser mode asks you first.

## Browser mode

The agent looks at the page with `browser_snapshot`, which lists the interactive elements and any video/audio, each with a ref such as `e12`. It then acts on those refs. Refs are kept in the extension's isolated world, so the page's DOM is never tagged or changed. A navigation invalidates them, and the tools say so.

| Tool | What it does | Approval |
|---|---|---|
| `browser_tabs` | Tabs in the current window | – |
| `browser_snapshot` | URL, title, scroll position, interactive elements with refs, media state | site access |
| `read_page_text` | The page's visible text | site access |
| `browser_click` | Click by ref (DOM events, or trusted) and report occlusion and navigation | submit buttons, links to another site |
| `browser_type` | Type into an input, textarea or editable element, optionally submitting | password and payment fields, `submit` |
| `browser_select` | Pick a `<select>` option by value or text | site access |
| `browser_press_key` | Enter, Escape, arrows, Space, single keys | Enter in a form |
| `browser_scroll` | Scroll the page or its main pane, or scroll to a ref | site access |
| `browser_media` | play / pause / seek / skip / mute / volume / rate / status | site access |
| `browser_navigate` | Open a URL (http(s) only), back, forward, reload | opening another site |
| `browser_save_file` | Downloads a file (text, PDF, image, Excel, zip) from a link to the [file workspace](#file-workspace), with your session | downloads from another site |
| `workspace_files` / `workspace_read` / `workspace_search` | Lists, opens and searches files in the [file workspace](#file-workspace) | files saved in SNOW → Splunk mode |
| `browser_wait` | Wait for text, a selector, load, a URL change or media end | site access |

**Site access is per site.** The first action on a site the extension can't access yet shows **Grant access & continue** on the approval card, and Chrome then asks you for that one origin. **Settings → Browser agent** lists the sites granted this way, each with a Revoke button. Chrome never lets extensions act on `chrome://` pages, other extensions or the extension stores.

**Trusted input fallback** (Settings → Browser agent, off by default): some sites ignore synthetic events, and browsers block `play()` without a user gesture. With this on, the agent can send real mouse and keyboard input through `chrome.debugger` when you or it asks for `trusted: true`. It also does this automatically when autoplay blocks a video. Chrome shows its "is debugging this browser" bar only while the agent is attached for that one action. Chrome doesn't allow `debugger` as an optional permission, so the extension asks for it at install, but it is never used while this setting is off.

Page content reaches the model wrapped as untrusted, like ticket and log text.

## Layout

```
entrypoints/  background.ts (opens side panel), sidepanel/ (chat), options/ (settings)
components/   Chat, Message, ToolCard (incl. approve/deny), SettingsPage
lib/agent/    ToolLoopAgent + in-page transport, system prompts (per mode)
lib/modes.ts  per-mode tools, suggestions and UI text
lib/browser/  browser mode: approval rules, URL helpers, CDP trusted input
lib/memory/   playbook notes: pure logic (core) + chrome.storage (store)
lib/workspace/ file workspace: pure logic (core), chrome.storage (store), file readers (ingest, pdf, xlsx, image), downloads, uploads
lib/llm/      provider factory (Anthropic / OpenAI / NIM via OpenAI-compatible)
lib/tools/    tool definitions + approval rules
lib/servicenow, lib/splunk   REST clients + pure helpers (URL parsing, SPL guard, result trimming)
lib/injected/ functions executed inside your tabs (must stay self-contained)
tests/        vitest
```

## Test

```bash
pnpm test        # URL parsing, SPL guard, time normalization, result trimming, approval gating
pnpm typecheck
```

## Troubleshooting

- **"The extension has no access to this tab's site"**: in Browser mode, approve the access request in the side panel. For ServiceNow or Splunk, add the site's pattern in Settings and click Save & grant access.
- **Browser mode: a click or video does nothing**: turn on Settings → Browser agent → Trusted input fallback. Close DevTools on that tab first, because Chrome allows only one debugger at a time.
- **ServiceNow 401**: the `g_ck` token is missing or expired. Reload the ServiceNow tab.
- **ServiceNow 403**: ACLs block REST for your role. The agent falls back to `read_page_text`.
- **Splunk 401/403**: the session expired, or the `splunkweb_csrf_token_<port>` cookie is missing. Reload or log in to the Splunk tab.
- **NIM**: pick a model that supports tool calling. The default `integrate.api.nvidia.com` base URL needs an `nvapi-` key; a self-hosted NIM usually doesn't.
