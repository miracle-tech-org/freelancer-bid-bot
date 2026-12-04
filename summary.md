# FL Bid Assistant — how the project is built

Version 1.19.7. This folder is the Chrome build of a browser extension. It sits on a Freelancer project page and bids for you: it reads the project, asks ChatGPT or DeepSeek to write the proposal and a clarification question, fills Freelancer's bid form, and clicks Place Bid.

There is no build step and no framework. The files in this folder are the extension. Chrome loads them as they are.

## What it is trying to do

You keep a Freelancer project and your bid chat open at the same time (side by side, or in another tab). You press Start. The extension does the rest of one bid:

1. Read the project from the page you are on.
2. Send that text to the chat you already have open. It does not open a new ChatGPT tab for a normal bid.
3. Wait for the answer, split it into a proposal and a clarification question.
4. Type the proposal, the price, and the timeline into Freelancer's form, then set the bid upgrades.
5. Click Place Bid at the time you set (later on a brand new project, sooner when other people have already bid).
6. Post the clarification question on the project's board. That usually happens before Place Bid, as soon as the chat has written it.

Stop cancels a bid that is still running. It cannot undo a Post or a Place Bid that already went through.

The same machine also copies project text, replies when a client answers you on the board, and can bid on new projects by itself (Auto).

## The pieces

Think of it as four layers. Only one of them is the brain. The others are a shell, a background helper, and two page workers.

```
toolbar icon / Alt+S
        |
        v
background.js          (Chrome service worker)
        |
        | injects, messages, session storage
        v
box.js                 (on every freelancer.com page)
        |
        | a floating box, with panel.html in a frame
        v
panel.js               (the brain: buttons, settings, the bid steps)
        |
        +---- messages ----> content/freelancer.js   (the Freelancer tab)
        |
        +---- messages ----> content/chatgpt.js      (the ChatGPT or DeepSeek tab)

pricing.js and ext-api.js sit next to panel.js. grant.html is a one-off permissions page.
```

### manifest.json

This is Chrome's card for the extension (Manifest V3).

- Name: FL Bid Assistant. Version: 1.19.7.
- Permissions: `storage`, `scripting`, `clipboardWrite`.
- It may run on `freelancer.com`, `chatgpt.com`, and `chat.deepseek.com`.
- The background is `background.js`, a service worker.
- The only content script that loads by itself is `box.js`, and only on Freelancer, after the page is idle.
- `panel.html` and the small icons are web-accessible, so the box on the Freelancer page can load them.
- The toolbar button has no popup. A click just shows or hides the box.
- The keyboard command `start-bid` is suggested as Alt+S.

The other scripts are not listed as content scripts. The panel injects `content/freelancer.js` and `content/chatgpt.js` into the right tabs when a bid needs them.

### background.js

A short service worker. It does not bid. It does the jobs a content script is not allowed to do, and the jobs that have to survive when you switch tabs.

- On install or reload, if the three sites are allowed, it injects `box.js` into Freelancer tabs that were already open.
- A click on the toolbar icon sends `box:toggle` to the current tab. If that tab is Freelancer but has no box yet (the page was open before the extension loaded), it injects `box.js` and then shows the box. If Firefox has not granted the sites, it opens `grant.html` instead.
- Alt+S finds the Freelancer project this press belongs to. That is the active tab if it is a project, otherwise its split-view partner, otherwise the project tab you used most recently in that window. A Freelancer messages page or dashboard does not start a bid. The shortcut is sent to the panel as `panel:start`. If the box was hidden and the panel was not listening yet, the request is saved as `pendingStart` in session storage and the box is shown so the panel can pick it up.
- When a tab closes, it clears that tab's auto-bid lock, job, hold, and reply job. If the closed tab was the one watching Freelancer's Updates, auto bid stops and every box is told why.
- It answers `bg:ping`. The panel uses that a few seconds after it opens to check that the background actually started. Chrome sometimes fails to register the service worker if the file was being written at reload time. The panel then reloads the extension once.
- It answers `box:state`, so `box.js` can ask "is this tab the auto-bid tab?" Content scripts cannot read session storage themselves.

The bottom half of the file is a Firefox bridge. This Chrome package does not need it, but the same file is shared. See "Chrome and Firefox" below.

### box.js

This is the only script Freelancer loads on its own. It draws the floating window. It does not read projects or click Place Bid.

It runs once per page. After an extension reload the old copy is dead (its frame can no longer load), so a new copy replaces it.

The box is a custom element, `flbid-box`, with a closed shadow root, stuck to the top of the page at a very high z-index. The shadow root keeps Freelancer's CSS off the box. Inside it:

- a blue bar you can drag (it turns yellow or red when the project cannot be bid on),
- a hide button,
- an iframe whose address is `panel.html` inside the extension.

The panel lives in that iframe on purpose. An extension page gets the extension APIs (`storage`, `tabs`, `scripting`). A normal content script does not get all of them, and on Firefox an extension iframe inside a website gets even less. Putting the brain in the iframe is what makes one `panel.js` work in both browsers.

The box and the panel talk with `window.postMessage`, and only if the message comes from that iframe and from the extension's own origin:

- the panel sends `flbidSize` when it wants to grow (Settings is wider than the main column),
- the panel sends `flbidNotice` when the top bar should say "Already bid", "No bids left", and so on.

Position and whether the box is hidden are saved in `chrome.storage.local` (`boxRight`, `boxTop`, `boxHidden`). Hiding the box does not unload the iframe, so a bid keeps running.

Freelancer is a single-page app. The address changes without a reload, so `box.js` looks at the path every second. The box shows on `/projects/` and on `/messages/`. In the tab that is running auto bid it shows on every Freelancer page, because that tab has to keep watching Updates even when you are not on a project.

### panel.html, panel.js, ext-api.js, pricing.js

This is the product. `panel.html` is the markup and all the CSS. `panel.js` is both the screen and the runner. The first lines of `panel.js` say that plainly: the panel drives its own Freelancer tab and the AI tab, one step at a time.

`ext-api.js` is loaded first. It builds an object called `ext`. On Chrome, `ext` is just `chrome`. `panel.js` never calls `chrome.*` itself. That one swap is what lets the same panel run in Firefox, where the iframe cannot touch tabs or session storage and has to ask the background instead.

`pricing.js` is plain data plus a few functions. It is also loaded by the panel. It is not injected into Freelancer.

The screen has two sizes. Closed, it is a narrow column: skill percent, min budget, Manual/Auto, Start, Sponsor / Highlight / Both, Strong Bid, Reply to client, the copy buttons, Stop, Settings, a notice, and a status card. Open, Settings adds cards: Bidding, Place Bid timing, Client filter, Auto bid, Client answers, Prices, AI instructions, Bid Strategy, and Log.

Three colours mean three states. Blue is working or done. Yellow means the box is waiting for you (Continue, Click to copy, a warning). Red is an error or Stop.

### content/freelancer.js

Injected into the Freelancer tab by the panel, through `chrome.scripting.executeScript`. It lives in the extension's isolated world, so Freelancer's own scripts cannot see its state, and it cannot see Freelancer's JavaScript variables. It can see the DOM, and that is all it uses. It finds fields by the words on the page ("Describe your proposal", "Bid Amount", "Place Bid", "Clarification Board", "Q&A"), not by hoping one CSS class stays forever.

It registers `window.__flbidFl` with a build string (`1.19.7`, the same value as `SCRIPT_BUILD` in `panel.js`). If a newer file is injected, the old copy retires and the new one takes the message listener. That is how an update reaches tabs you already have open, without a reload, on the next Start.

It listens for messages whose type starts with `fl:`. The important ones:

| Message | What it does |
| --- | --- |
| `fl:ping` | "I am here", plus the build number |
| `fl:check` | A cheap look while idle: bid count, blockers, skills, client, budget, whether the board is locked |
| `fl:extract` | The full project, as text for the prompt and as fields for the panel |
| `fl:fill` | Proposal, price, timeline |
| `fl:upgrades` | Sealed, Sponsored, Highlight, ticked to match what the panel asked |
| `fl:clarifyFill` / `fl:clarifyPost` | Type the question and click Post |
| `fl:placeBid` | Click Place Bid once, and say whether the bid really landed |
| `fl:ownBid` | Did you click Place Bid yourself while the box was waiting? |
| `fl:details` / `fl:proposal` / `fl:chat` | The copy buttons |
| `fl:updates` / `fl:feed` / `fl:goto` | Auto bid's Updates list |
| `fl:threads` / `fl:replyFill` / `fl:replyPost` | Reply under a client's answer |
| `fl:cancelBid` | Stop, while Place Bid is being prepared |

Any of those steps that belong to one project carry `{ path, id }`. If you opened a different project in that tab while the box was waiting, the step throws and nothing is typed or clicked on the new page.

A real mouse click on Place Bid is remembered (`ST.hand` in the isolated world). The box's own `btn.click()` is not a trusted click, so the two never get mixed up. If you click Place Bid yourself during the countdown, the extension does not click it again.

### content/chatgpt.js

Same injection idea, into the ChatGPT or DeepSeek tab. Build string, `window.__flbidGpt`, messages that start with `cgpt:`.

One file serves both sites. DeepSeek is detected from the hostname. The composer selectors in `SEL` list ChatGPT's boxes and DeepSeek's `textarea#chat-input`. DeepSeek's answer is read from the marker lines in the text, not from DeepSeek's layout. Sending falls back to the Enter key, because DeepSeek's send button has no accessible name.

| Message | What it does |
| --- | --- |
| `cgpt:ping` / `cgpt:state` | Alive, which chat is open, how many bid prompts it already holds, whether the chat is full |
| `cgpt:ask` | Type the prompt, send it, wait, return the answer |
| `cgpt:wait` | Keep reading an answer that was only partly done (the question is still being written) |
| `cgpt:abort` | Stop streaming. This is what the Stop button does to the chat |
| `cgpt:strategy` | Read your own early messages, the bid strategy, out of a chat that has to be replaced |
| `cgpt:newChat` | Delete the old bid chat and open a new one with your first message |
| `cgpt:first` | Send that first message after the panel has loaded the new chat's address |

While it waits it sends `cgpt:progress` so the status line can say "writing the bid, 640 chars". The Freelancer script does the same with `fl:progress` while it scrolls a long chat for the copy buttons.

Each ask has a token tied to the Freelancer tab that started it (`from`). Stop, or the next ask from that same tab, kills the token. A bid from another tab is left alone. Making a new chat uses a different token (`chat:<tab>`), so the next ask waits for the new chat instead of cancelling it.

### grant.html and grant.js

A plain page the background opens when the browser has not granted every host permission. That happens on Firefox, where you can turn sites off one by one. The page lists freelancer.com, chatgpt.com, and chat.deepseek.com, and an Allow button calls `chrome.permissions.request`. Chrome usually grants all three at install, so you rarely see this page.

### icons

`icon.svg` is the source: a white gavel and a gold spark on a blue tile. The png files at 16, 32, 48, and 128 are what the manifest and the box actually use.

## How a bid runs

`run()` in `panel.js` is the whole bid. Start, the shortcut, Strong Bid, the three upgrade buttons, and auto bid all call it. The upgrade buttons pass a `pick` (`sponsored` / `highlight`). Strong Bid passes `{ strong: true }`, which skips your client filter. Auto bid passes `{ auto: true }`.

Before any AI call, the panel takes a lock in session storage (`autoLock`). Every box shares one chat, so only one bid or one reply runs at a time. A lock that nobody refreshes for three minutes is treated as abandoned. Your own Start waits and can be ended with Stop. Auto bid waits only while Auto stays on.

Then the steps, in the order the status line numbers them:

**1. Read the project.** Ping `freelancer.js` (inject it if the build is old or missing). If the tab is in the background, bring it forward. `fl:extract` walks the DOM and returns a title, budget, skills, description, client, bid count, whether "Average bid" is showing, NDA, and a block of plain text. The text has no link. A link made the chat go off and search the web.

The panel then refuses the bid itself when it should not start: already bid, no bid form, no bids left, verified-only, preferred-only, a country or budget your filter rejects, payment not verified, no deposit. Strong Bid logs the filter reason and continues. A budget it cannot price is also a stop. The price comes from `pricing.js` (or from the table you edited in Settings).

**2. Ask the chat.** Find the AI tab: the chat you used last, in this window if it is open, otherwise another window. A visible split-view pane is used in place. If nothing is open, Firefox can open a tab; Chrome expects you to have the chat already.

The prompt is your AI instructions, with `{{PROJECT}}` replaced by the project text (or the project appended if you left the placeholder out). The panel always sticks an ANSWER FORMAT block on the end. That block is not in the textarea you edit, so changing your prompt cannot break the parser. It asks for three marker lines, `[[PROPOSAL]]`, `[[QUESTIONS]]`, `[[END]]`, a proposal of 100 to 1500 characters, and a first line `Freelancer project <name> (ref:...)`. The markers are described in words inside the prompt. The literal marker text should appear only in the answer, so a half-drawn prompt cannot be mistaken for the reply.

`chatgpt.js` types into the composer, clicks Send (or presses Enter), and reads the answer. It prefers the assistant message markup. If that is missing it reads the page text after your prompt. Reading the whole page is the last resort.

The panel parses the markers. Several looks count: `[[PROPOSAL]]`, `[PROPOSAL]`, `【PROPOSAL】`, a math-formula version, and, once the answer is finished, a bare `Proposal:` heading. If the format is wrong it asks once more in the same chat. If the proposal is over 1500 characters it asks once to shorten it. Any other failure deletes that chat (only if it really holds this extension's bid prompts), starts a new one with your bid strategy, and asks once more. A second failure stops the bid.

With "Pause for review" off, and the chat actually on screen, the panel takes the proposal as soon as the QUESTIONS line has started. It fills the form while the chat is still writing the question. If the chat tab had to be brought to the front, it waits for the whole answer and switches back once. One trip, not two.

**3–4. Fill the form.** `fl:fill` writes the proposal, presses Tab (that is what saves the proposal into Freelancer's Angular form), then writes the price and the days or hours per week. `fl:upgrades` ticks Sealed from Settings, and Sponsored / Highlight only when you used those buttons. Start and auto bid leave Sponsored and Highlight off.

**5–6. Post the question.** Typed into the clarification board's own box, never into the proposal or the site chat. On the old page that box is the Clarification Board card. On the new page it is the Q&A card, which opens a side panel; the script opens it, posts, and closes it. "Posted" is reported only when the question shows under your username. A board problem never cancels the bid. The status line says what happened to the question.

**7. Place Bid.** The clock starts at your Start click, not after the chat finishes. "No bids yet" defaults to 15 seconds. "Already has bids" defaults to 0. "Already has bids" means the page shows "Average bid" next to the count. A project can say "Bids 42" and still be new; the count alone is not enough. If the work took longer than your timer, Place Bid is clicked as soon as the form is ready. It is clicked once. If you clicked it yourself, the extension only checks that the bid appeared.

With review on, the question is posted first, the form is filled, and the box waits. Continue places the bid. The countdown does not run during the pause; the leftover seconds are waited after Continue. An NDA project is the same shape: the form is filled, the NDA link is opened in a new tab, and you place the bid after you sign.

**8. After the bid.** If the question was still being written, it is posted now, after Freelancer's reload settles. If this chat has reached "New chat after N bids" (default 20), the chat is deleted and a new one is started with your Bid Strategy prompt, so the next bid begins in a fresh chat that already knows your strategy.

The log under Settings times each of these. Almost all of the time is the chat thinking and writing.

## How the two page scripts stay in sync

The panel never touches the DOM of either site. It sends a message and waits.

`call()` in `panel.js` sends the message with a timeout. If the content script does not answer, or answers with an old build, `load()` injects the file again and retries. `ping()` is the cheap version of that, used before the first real step.

Progress messages go the other way. `chatgpt.js` and `freelancer.js` call `chrome.runtime.sendMessage`. On Chrome the panel hears those on `chrome.runtime.onMessage`, because the panel is an extension page. On Firefox the background catches them and forwards them down the port, because the iframe is not allowed to hear extension messages itself.

Stop is cooperative. The panel sets `stopRequested`, rejects the current wait, and sends `cgpt:abort` plus `fl:cancelBid`. A click that has already started is allowed to finish, so the log matches what the page actually did.

## Settings and memory

Two stores, on purpose.

**`chrome.storage.local`** is what should survive a browser restart. The panel loads it at startup into one `settings` object: prompt, review, clarify, the two Place Bid times, prices, Sealed, AI choice (chatgpt or deepseek), skills, skill percent, max bids, min budgets, country rules, payment and deposit checks, new-chat count, and the bid-strategy text. Edits save as you type. The box position lives here too.

A few extra keys are not on that settings object. `lastChat` remembers which chat you bid in. `chatCounts` remembers how many bids each of the last chats held, because a long page hides the older `(ref:...)` lines. `chatStrategy` and `strategyPending` hold the strategy text that was copied out of a dying chat. `autoSeen` is the list of projects auto bid already looked at. `bidStarted` is the list of projects a bid was started on, so a second tab does not start the same one.

**`chrome.storage.session`** dies when the browser closes. That is the right place for "what is happening right now":

- `autoTab` — which tab is watching Updates
- `autoLock` — who holds the single bid lock
- `autoJob` — the project that tab is in the middle of opening
- `autoHold` — an auto bid that started and did not finish; nothing else is opened until you place it, press Stop, leave the page, or turn Auto off
- `autoStopWhy` — the line the other boxes show when auto bid stops
- `pendingStart` — an Alt+S that arrived before the panel was listening
- `aiFailChat` — the chat the last bid died in, so the next Start replaces it first
- `replyWatch` / `replyJob` — leftover reply bookkeeping

Prices are a table, not a formula. `pricing.js` ships default tiers (`FL_RULES`): fixed ranges from $30–250 up to $15,000–30,000, and four hourly bands. The tier is chosen from the client's minimum budget. USD, EUR, GBP, AUD, CAD, NZD, and SGD use the numbers as written. Other currencies are converted with the rough rates in `FL_USD_RATE` (the client filter treats 10,000 INR as $100, which is a little different from the price table's rate, on purpose). A budget outside every tier uses the nearest tier and is clamped inside the client's range. Rows you mark up in Settings replace the defaults; a broken row is ignored; Reset prices puts `FL_RULES` back.

## Auto bid

The Manual / Auto switch is shared by every box. It is not saved. It ends when the browser does.

The tab where you turned it on becomes `autoTab`. That tab watches the Updates icon in Freelancer's header. When the count goes up, `freelancer.js` opens the list (`fl:feed`), and the panel opens new projects in that same tab, newest first (`fl:goto`). Each project page, including one you open yourself in any tab, is checked once:

- page must settle for about 1.5 seconds, because Freelancer swaps projects in place and the old project's text can linger,
- skip if you already bid, if Freelancer will not let you bid, if the bid count is at or over your limit (default 100), if the skill overlap is under your percent (default 70), if the budget top is under your minimum, or if the client filter says no,
- otherwise call the same `run()` Start uses.

Skill names are loosened before they are compared. Case, spacing, `&`, a `.js` ending, and words like Programming or Framework do not count as differences. Java and JavaScript stay different.

Bids and replies share the lock. If the Updates tab is closed, auto bid stops everywhere. Three errors in a row, no bids left, or a chat that cannot be reached also stop it. An unfinished bid is held (`autoHold`) so auto bid does not walk away from a form that still needs you.

## Replies to a client

Reply to client is a second job in the same panel, not a second extension. It only runs when you press the button. The box does not watch notifications and does not post by itself.

`freelancer.js` opens the board, finds questions under your username, and finds a "Client" reply that you have not answered yet. The prompt sent to the chat starts with `(reply:...)` instead of `(ref:...)`, so it does not count toward "new chat after N bids". The answer is still the three markers, with `none` in the proposal slot and the reply under QUESTIONS. The script types it into Freelancer's Reply box under that answer and clicks Post. With review on, Continue is what posts it. A reply that contains an email or a link is refused.

## Copy buttons

On a project page: Details, Proposal, All. On a messages page: All chat, Last chat. The panel asks `freelancer.js` for the text and writes it to the clipboard. Details and Proposal switch Freelancer's Details and Proposals tabs if they have to, then switch back. All chat scrolls up until older messages have loaded. If the browser will not allow the write without a fresh click, the panel shows a yellow Click to copy button.

## Chrome and Firefox

This folder is the Chrome package. Firefox is the same scripts with a different manifest (`manifest.firefox.json` shipped as `manifest.json` in the Firefox zip). That manifest is not in this folder. The code still carries the Firefox path, because one `panel.js` serves both.

The difference that shaped the design: Firefox does not give an extension iframe inside a web page the tabs, scripting, windows, commands, permissions, or session storage APIs, and it does not deliver extension messages to that iframe. Chrome gives the iframe all of them.

So `ext-api.js` checks for `chrome.tabs`. If it is missing, it opens a long-lived port named `flbid-panel` to the background. Every `ext.tabs.*` call becomes `{ call, args }` and the `RELAY` table in `background.js` runs the real API. The background also pushes session-storage changes and progress messages back down the port. The panel sends a tiny "still here" every 10 seconds, because Firefox shuts down an idle background page after 30 seconds, even in the middle of a call.

Firefox also does not cancel a `tabs.sendMessage` when the target page navigates. `toTab()` in the background watches page loads and rejects the wait, so the panel can recover when a chat reloads while it is answering.

A few behaviour differences live in the panel, not in a separate Firefox file: if no chat tab exists, Firefox may open one; Chrome does not. Private windows run the extension only if you allow it.

## What is deliberately fragile, and where to change it

Both sites change their HTML. The extension is written to notice that instead of clicking the wrong thing.

- Freelancer labels are the `*_LABEL` patterns at the top of `content/freelancer.js`. The new Q&A panel is `boardParts()` (`app-project-clarification-board-redesign`, `.CommentsDrawerContainer`).
- ChatGPT and DeepSeek selectors are `SEL` and `CHAT_SEL` in `content/chatgpt.js`. The site addresses are `AIS` in `panel.js`.
- When you edit either content script, change `BUILD` at the top of that file and `SCRIPT_BUILD` in `panel.js` to the same new value. Open tabs only accept the new file when those strings differ.
- A new browser API the panel needs has to be added in three places: `ext-api.js`, the `RELAY` table in `background.js`, and the call site in `panel.js`.

The extension does not add random delays to look human. Auto bid is the same path as Start. The README says to read Freelancer's rules on automated tools before leaving Auto on.

## File list

| File | Role |
| --- | --- |
| `manifest.json` | Chrome Manifest V3: permissions, background, `box.js`, shortcut |
| `background.js` | Icon, shortcut, inject the box, tab-close cleanup, Firefox relay |
| `box.js` | Floating shell on Freelancer pages; iframe host |
| `panel.html` | The box UI and its CSS |
| `panel.js` | Settings, the bid, auto bid, replies, copy |
| `ext-api.js` | `ext.*`, Chrome direct or Firefox via the background port |
| `pricing.js` | Default price tiers, currency rates, `flPlanBid` |
| `content/freelancer.js` | Read and fill the Freelancer page |
| `content/chatgpt.js` | Type, send, read, and renew the AI chat |
| `grant.html`, `grant.js` | Ask for site access when the browser withheld it |
| `icons/` | Toolbar and box icons |
| `README.md` | The user manual, including the small version-to-version rules |
