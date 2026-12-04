// Injected into the bid chat by the panel: ChatGPT (chatgpt.com) or DeepSeek
// (chat.deepseek.com). Types the prompt, sends it, waits for the answer to finish and
// returns it as plain text. Every so many bids, and when the chat is full or gives an
// error instead of a bid, it also deletes the bid chat and starts a new one with your
// first message (or your bid strategy copied from the old chat).
(() => {
  // Change with every update of this file: the panel replaces a copy whose build
  // differs (one left in the page from before an update).
  const BUILD = "1.19.7";
  const prev = window.__flbidGpt;
  if (prev && prev.alive()) {
    if (prev.build === BUILD) return;
    prev.retire();
  } else if (!prev && window.__flbidGptAlive && window.__flbidGptAlive()) {
    // A live copy from before v1.7 cannot be retired; the panel reloads this tab.
    return;
  }

  // The site, for its few differences and for the messages ("DeepSeek took too long").
  const DEEPSEEK = /(^|\.)deepseek\.com$/i.test(location.hostname);
  const SITE = DEEPSEEK ? "DeepSeek" : "ChatGPT";

  // ChatGPT changes its markup from time to time; update these lists if it does.
  // Each list holds the current markup (checked 2026-10-29) and the older one.
  // DeepSeek: its message box ("Message DeepSeek"); the rest of its page is read by
  // text, like an unknown ChatGPT markup.
  const SEL = {
    composer: ["textarea#mobile-composer-prompt", "form textarea[name='prompt']", "[contenteditable='true'][aria-label='Ask ChatGPT']",
      "#prompt-textarea[contenteditable='true']", "div#prompt-textarea", ".ProseMirror[contenteditable='true']", "textarea#prompt-textarea", "main form textarea",
      "textarea#chat-input", "textarea[placeholder*='DeepSeek' i]"],
    send: ["button[data-composer-submit][aria-label='Send message']",
      "button[data-testid='send-button']", "#composer-submit-button", "button[aria-label='Send prompt']", "button[aria-label='Send message']"],
    stop: ["button[data-composer-submit][aria-label*='Stop']",
      "button[data-testid='stop-button']", "button[aria-label='Stop streaming']", "button[aria-label='Stop generating']"],
    user: "[data-message-role='user'], [data-message-author-role='user']",
    assistant: "[data-message-role='assistant'], [data-message-author-role='assistant']",
    content: ["[data-assistant-markdown-root]", ".markdown", ".ds-markdown"],
  };

  const PROPOSAL_RE = /\[\[\s*PROPOSAL\s*\]\]/i;
  const QUESTIONS_RE = /\[\[\s*QUESTIONS\s*\]\]/i;
  const END_RE = /\[\[\s*END\s*\]\]/i;

  // The marker lines in another style. A bid style in the chat (or ChatGPT's own habit) can
  // make them "[PROPOSAL]", "**PROPOSAL**", "### Proposal", "Proposal:" or "【PROPOSAL】", or
  // "\[\[PROPOSAL\]\]", which ChatGPT shows as a math formula: "\[PROPOSAL]" on screen
  // (the user's screenshot, 2026-11-12), its text read twice (the formula's visible text
  // and its copy for screen readers). Each becomes [[PROPOSAL]] (QUESTIONS and END the
  // same). Same rules as markerWord in panel.js, which keeps such lines out of our prompt.
  const MARK_DECOR = /[\s\\[\]【】〔〕〖〗「」『』<>《》〈〉{}()*#_=~`'"“”‘’:：.,;!|•·$–—-]+/g;
  const MARK_BRACKET = /[\\[\]【】〔〕〖〗「」『』<>《》〈〉{}$]/;
  // The marker a line is ({ word, strong }) or null. strong: written with brackets (or as a
  // formula); a bare word ("PROPOSAL", "Questions:") is weak, see canonMarkers.
  function markerWord(line) {
    if (!line || line.length > 120) return null;
    const core = line.normalize("NFKC").replace(MARK_DECOR, "").toUpperCase();
    const m = core.match(/^(?:(PROPOSAL)+|(QUESTIONS?)+|(END)+)$/);
    if (!m) return null;
    return { word: m[1] ? "PROPOSAL" : m[2] ? "QUESTIONS" : "END", strong: MARK_BRACKET.test(line) };
  }
  // The page's visible text (innerText) gives a formula's copy for screen readers one
  // letter per line, in math letters ("\[", "𝐸", "𝑁", "𝐷"): such a run of one- or two-
  // character lines that spells a marker becomes one line.
  function joinLetters(lines) {
    const out = [];
    for (let i = 0; i < lines.length; ) {
      let j = i;
      while (j < lines.length && lines[j].trim() && lines[j].trim().normalize("NFKC").length <= 2) j++;
      const run = lines.slice(i, j).map((l) => l.trim()).join("");
      if (j - i >= 3 && markerWord(run)) { out.push(run); i = j; continue; }
      out.push(lines[i]);
      i++;
    }
    return out;
  }
  // A line that is only the rest of a formula or of brackets ("]", "\]", "**").
  const DECOR_ONLY = /^[\s\\[\]【】〔〕〖〗「」『』<>《》〈〉{}()$*#_=~`]+$/;
  // The text with its marker lines in another style written as [[PROPOSAL]] / [[QUESTIONS]]
  // / [[END]]. weak: bare-word lines count too, but only for a marker that is nowhere in
  // bracket style (a "Questions:" heading inside a proposal stays text when the answer has
  // a [QUESTIONS] line). The same marker twice in a row counts once.
  function canonMarkers(t, weak = false) {
    if (!t) return t || "";
    const lines = joinLetters(t.split("\n"));
    const found = lines.map(markerWord);
    const strong = new Set(found.filter((f) => f && f.strong).map((f) => f.word));
    const out = [];
    let prev = "";
    for (let i = 0; i < lines.length; i++) {
      const f = found[i];
      if (f && (f.strong || (weak && !strong.has(f.word)))) {
        if (prev !== f.word) out.push("[[" + f.word + "]]");
        prev = f.word;
        continue;
      }
      if (prev && DECOR_ONLY.test(lines[i])) continue;
      if (lines[i].trim()) prev = "";
      out.push(lines[i]);
    }
    return out.join("\n");
  }
  const hasProposal = (t) => PROPOSAL_RE.test(canonMarkers(t));
  // ChatGPT's own screen text that the page-text reader picks up around an answer
  // (it once ended up in a proposal: "You're using the free version of ChatGPT...",
  // "Try Plus free", "Latest response", "Response complete").
  const UI_LINE = new RegExp("^(" + [
    "you['’]re using the free version of chatgpt.*", "upgrade (to plus|for .*)", "try plus free", "get plus",
    "chatgpt can make mistakes.*", "latest response", "response complete", "response stopped",
    "chatgpt said:?", "you said:?", "is this conversation helpful so far\\??", "show more", "show less", "thinking",
    // DeepSeek
    "ai-generated, for reference only", "thought for [0-9.]+ seconds?", "thinking\\.*", "read [0-9]+ web pages?", "found [0-9]+ results?",
  ].join("|") + ")$", "i");
  const dropUiLines = (t) => t.split("\n").filter((l) => !UI_LINE.test(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // Each ask / wait runs under a token, one per Freelancer tab ("from"). That tab's
  // Stop or next ask stops it, so an earlier wait (its box gone after a page reload)
  // never keeps running alongside; a bid from another tab carries on.
  const tokens = new Map();
  // Firefox: the page's own fetch (cookies and origin of the site), not the extension's.
  const pageFetch = (typeof content !== "undefined" && content && typeof content.fetch === "function") ? content.fetch.bind(content) : fetch.bind(window);
  const newToken = (from) => {
    const old = tokens.get(from);
    if (old) old.stopped = true;
    const t = { stopped: false };
    tokens.set(from, t);
    return t;
  };
  // A new chat being made for a tab runs under "chat:<tab>": that tab's next ask waits
  // for it instead of stopping it; its Stop ends both.
  const stopTokens = (from) => {
    for (const [k, t] of tokens) if (from == null || k === from || k === "chat:" + from) t.stopped = true;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Laid out and not hidden with visibility/opacity (a hidden Stop button must not count).
  const visible = (el) => {
    if (!el || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && parseFloat(cs.opacity || "1") > 0.05;
  };
  // On screen the way the page's text is (innerText): laid out and not visibility:hidden.
  const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  // Live status for the panel while waiting.
  function progress(text, details) {
    try { chrome.runtime.sendMessage({ type: "cgpt:progress", text, diag: details }).catch(() => {}); } catch (e) {}
  }
  function first(list) {
    for (const s of list) {
      for (const el of document.querySelectorAll(s)) if (visible(el)) return el;
    }
    return null;
  }
  // Checks right away, then every 40 ms: a wait ends as soon as its condition holds.
  async function waitFor(fn, ms, tk) {
    for (const t0 = Date.now(); ; await sleep(40)) {
      if (tk.stopped) throw new Error("Stopped");
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 >= ms) return null;
    }
  }

  // Rendered markdown -> plain text, keeping paragraphs and list markers.
  function plainText(root) {
    let out = "";
    const gap = (n) => {
      if (!out) return;
      // Right after a list marker ("- ", "2. ") the item's text follows on the same line,
      // even when ChatGPT wraps it in its own block.
      if (/(^|\n)[ ]*(- |\d+\. )$/.test(out)) return;
      const have = out.length - out.replace(/\n+$/, "").length;
      if (have < n) out += "\n".repeat(n - have);
    };
    const walk = (node, depth) => {
      node.childNodes.forEach((c) => {
        if (c.nodeType === Node.TEXT_NODE) { out += c.nodeValue; return; }
        if (c.nodeType !== Node.ELEMENT_NODE) return;
        const tag = c.tagName.toUpperCase();
        if (tag === "BUTTON" || tag === "SVG") return;
        // A formula (KaTeX) holds its text three times: what shows, a hidden copy for screen
        // readers and its source. Only what shows is read.
        if (tag === "ANNOTATION" || (c.classList && c.classList.contains("katex-mathml"))) return;
        if (tag === "BR") { out += "\n"; return; }
        if (tag === "PRE") {
          gap(2);
          out += (c.querySelector("code") || c).textContent.replace(/\n+$/, "");
          gap(2);
          return;
        }
        if (tag === "LI") {
          gap(1);
          const list = c.parentElement;
          const ordered = list && list.tagName === "OL";
          const num = ordered ? Array.prototype.indexOf.call(list.children, c) + (parseInt(list.getAttribute("start"), 10) || 1) : 0;
          out += "  ".repeat(depth) + (ordered ? num + ". " : "- ");
          walk(c, depth + 1);
          gap(1);
          return;
        }
        if (tag === "UL" || tag === "OL") { gap(depth ? 1 : 2); walk(c, depth); gap(depth ? 1 : 2); return; }
        if (/^(P|H[1-6]|BLOCKQUOTE|TABLE|HR)$/.test(tag)) {
          // depth > 0 only inside a list item of the answer itself.
          const inLi = depth > 0;
          if (!inLi || c.previousElementSibling) gap(inLi ? 1 : 2);
          walk(c, depth);
          gap(inLi ? 1 : 2);
          return;
        }
        if (tag === "DIV" || tag === "TR") { gap(1); walk(c, depth); gap(1); return; }
        walk(c, depth);
      });
    };
    walk(root, 0);
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  function answerText(msg) {
    for (const s of SEL.content) {
      const parts = msg.querySelectorAll(s);
      if (!parts.length) continue;
      const text = [...parts].map(plainText).join("\n\n").trim();
      // Writing blocks / canvas can sit outside the markdown root; then read the whole message.
      if (hasProposal(text)) return text;
      const all = plainText(msg);
      return hasProposal(all) ? all : text;
    }
    return plainText(msg);
  }

  async function insert(el, text, tk) {
    el.focus();
    if (el.tagName === "TEXTAREA") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    const typed = () => {
      const have = norm(el.innerText), want = norm(text);
      return have.includes(want.slice(0, 60)) && have.length >= want.length * 0.9;
    };
    document.execCommand("selectAll");
    document.execCommand("delete");
    // A paste keeps the line breaks; the editor turns them into paragraphs. The
    // editor handles it at once, so a short look is enough before the fallback.
    const dt = new DataTransfer();
    dt.setData("text/plain", text);
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    if (await waitFor(typed, 120, tk)) return;
    document.execCommand("selectAll");
    document.execCommand("insertText", false, text);
    if (!(await waitFor(typed, 400, tk))) throw new Error("Could not type the prompt into " + SITE);
  }

  const composerText = (el) => norm(el ? (el.tagName === "TEXTAREA" ? el.value : el.innerText) : "");
  // Empties the message box (a prompt the chat would not take).
  function clearBox(el) {
    try {
      if (!el) return;
      el.focus();
      if (el.tagName === "TEXTAREA") {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        document.execCommand("selectAll");
        document.execCommand("delete");
      }
    } catch (e) {}
  }
  // The same, and again if the site puts the prompt back in the box a moment later (a
  // chat that refuses a message may hand it back to you).
  async function emptyBox(el, tk) {
    clearBox(el);
    for (const t0 = Date.now(); Date.now() - t0 < 1500; await sleep(100)) {
      if (tk && tk.stopped) return;
      const box = first(SEL.composer) || el;
      if (composerText(box)) { clearBox(box); return; }
    }
  }

  // ChatGPT's "Context window full" card (the user's screenshot, 2026-11-08), over the
  // message box: "Context window full" / "Start a new chat with an automatic summary of
  // this conversation, or upgrade to continue here with more context available in every
  // chat." with its "New chat" and "Get Business" buttons. The chat takes no more
  // messages: a prompt stays in the box, or one just sent gets the card instead of an
  // answer. Found by its own text (the logged-in markup is not known): a short text in a
  // small box that has buttons, never inside a message, the message box, or a box that
  // holds one of the box's prompts (a project may well talk about context windows).
  // { card, text } or null.
  const FULL_RE = new RegExp("^(?:" + [
    "context window (is )?full", "(this )?(chat|conversation) is full", "start a new chat with an automatic summary\\b.*",
    ".*\\b(maximum|max) context (length|window) for this (chat|conversation)\\b.*", "(the )?(chat |conversation )?length limit reached\\.?",
  ].join("|") + ")$", "i");
  // Never the card: messages, the message box, and the sidebar (a chat may be titled
  // "Context window full").
  const NOT_THE_CARD = "script, style, textarea, [contenteditable='true'], article, [data-message-author-role], [data-message-role], [data-testid^='conversation-turn'], nav, aside, a[href]";
  function fullCard() {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeType !== Node.ELEMENT_NODE ? NodeFilter.FILTER_ACCEPT : n.matches(NOT_THE_CARD) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP),
    });
    // The message box may sit in the same box as the card (the user's screenshot,
    // 2026-11-10: the card right above it, the bid prompt typed in it): what it holds is
    // never the card's text.
    const composer = first(SEL.composer);
    const without = (box) => {
      const all = box.textContent || "";
      if (!composer || !box.contains(composer)) return all;
      const own = composer.textContent || "";
      const at = own ? all.indexOf(own) : -1;
      return at < 0 ? all : all.slice(0, at) + all.slice(at + own.length);
    };
    let n;
    while ((n = w.nextNode())) {
      const t = norm(n.nodeValue);
      if (t.length < 12 || t.length > 300 || !FULL_RE.test(t)) continue;
      const el = n.parentElement;
      if (!el || !visible(el)) continue;
      // The card: the nearest box around the text that has buttons.
      for (let box = el, up = 0; box && box !== document.body && up < 6; box = box.parentElement, up++) {
        if (!box.querySelector("button, [role='button'], a[href]")) continue;
        const all = without(box);
        if (all.length < 800 && !/\((ref|reply):|\[\[\s*PROPOSAL/i.test(all)) return { card: box, text: t };
        break;
      }
    }
    return null;
  }
  const fullError = (f) => new Error(SITE + "'s chat is full (it shows \"" + f.text.slice(0, 90) + "\"): it takes no more messages");
  const usable = (b) => b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
  // The message box's surroundings: its form, or the nearest box holding its buttons
  // (DeepSeek's are elements with role "button").
  function composerArea(composer) {
    if (!composer) return null;
    const form = composer.closest("form");
    if (form) return form;
    for (let el = composer.parentElement, up = 0; el && up < 6; el = el.parentElement, up++) {
      if (el.querySelectorAll("button, [role='button']").length > 1) return el;
    }
    return null;
  }
  const buttonName = (x) => [x.id, x.getAttribute("data-testid"), x.getAttribute("aria-label"), x.type === "submit" ? "submit" : ""].join(" ");

  // The send button: a known one, else a "send"/"submit" button around the message
  // box, never the voice/dictate ones. DeepSeek's has no name: the last icon-only button
  // around its message box (after DeepThink, Search and the paperclip).
  function findSend(composer) {
    const b = first(SEL.send);
    if (b) return b;
    const scope = composerArea(composer);
    if (!scope) return null;
    const named = [...scope.querySelectorAll("button")].find((x) => visible(x) && /send|submit/i.test(buttonName(x)) && !/voice|dictat|stop/i.test(buttonName(x)));
    if (named || !DEEPSEEK) return named || null;
    const icons = [...scope.querySelectorAll("button, [role='button']")].filter((x) => visible(x) && !norm(x.textContent) && x.querySelector("svg") && !x.querySelector("input[type='file']"));
    return icons[icons.length - 1] || null;
  }
  // Enter in the message box. keyCode is set as well: the constructor leaves it 0, and
  // some pages check it.
  function enterKey() {
    const e = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true });
    for (const k of ["keyCode", "which"]) Object.defineProperty(e, k, { get: () => 13 });
    return e;
  }
  // ChatGPT's Stop button while it writes: a known one, else a visible "stop" button
  // around the message box (its label changes from time to time).
  function stopButton() {
    const b = first(SEL.stop);
    if (b) return b;
    const scope = composerArea(first(SEL.composer));
    if (!scope) return null;
    return [...scope.querySelectorAll("button")].find((x) => visible(x) && /\bstop\b/i.test(buttonName(x)) && !/dictat|voice|record|listen/i.test(buttonName(x))) || null;
  }

  // What the page looked like, so a failed run can be diagnosed from the log.
  function describe(el) {
    if (!el) return "none";
    const a = (n) => el.getAttribute(n);
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (el.classList.length ? "." + [...el.classList].slice(0, 2).join(".") : "") +
      (a("data-testid") ? "[testid=" + a("data-testid") + "]" : "") +
      (a("aria-label") ? "[aria=" + a("aria-label") + "]" : "") +
      (!usable(el) ? "[disabled]" : "") + (visible(el) ? "" : "[hidden]");
  }
  // Ancestors of a text node: tag + data-*/role/aria attributes.
  function chainOfNode(n) {
    const out = [];
    for (let el = n.parentElement, i = 0; el && i < 8; el = el.parentElement, i++) {
      const attrs = [...el.attributes].filter((a) => /^(data-|role$|aria-|id$)/.test(a.name)).map((a) => a.name + "=" + a.value.slice(0, 30));
      out.push(el.tagName.toLowerCase() + (attrs.length ? "[" + attrs.join(" ") + "]" : ""));
    }
    return out.join(" < ");
  }
  // The last text nodes matching re (outside scripts/styles), shown or hidden, with their place.
  function copiesOf(re) {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const hits = [];
    let n;
    while ((n = w.nextNode())) {
      if (re.test(n.nodeValue) && !n.parentElement.closest("script, style")) hits.push(n);
    }
    const out = hits.slice(-3).map((h) => (shown(h.parentElement) ? "shown " : "hidden ") + chainOfNode(h));
    return out.length ? (hits.length > 3 ? hits.length + " copies, last 3:\n    " : "") + out.join("\n    ") : "not in one text node";
  }

  let currentMarker = "";
  let lastSlow = null;
  function diag() {
    const composer = first(SEL.composer);
    const scope = composerArea(composer) || document;
    const count = (s) => document.querySelectorAll(s).length;
    const esc = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    let pageHas = "-";
    try { pageHas = currentMarker ? String(document.body.innerText.includes(currentMarker)) : "-"; } catch (e) {}
    return [
      "script " + BUILD + ", page " + location.pathname,
      "composer " + describe(composer) + " (" + composerText(composer).length + " chars)",
      "buttons " + [...scope.querySelectorAll("button")].filter(visible).slice(0, 15).map(describe).join(" "),
      "user msgs " + count(SEL.user) + ", assistant msgs " + count(SEL.assistant) +
        ", turns " + count("[data-testid^='conversation-turn']") + ", articles " + count("article"),
      "stop " + describe(stopButton()),
      "my message: " + (currentMarker ? copiesOf(esc(currentMarker)) : "-"),
      "my message in the page text: " + pageHas,
      "answer: " + copiesOf(END_RE),
      "page text after my message: " + (lastSlow ? JSON.stringify((lastSlow.text || lastSlow.raw || "").slice(-200)) : "-"),
    ].join("\n");
  }

  // ChatGPT's own control for stopping its thinking and answering at once, if it shows
  // one after our message while it thinks.
  const SKIP_LABEL = /^(skip|skip thinking|answer now|get a quick answer|quick answer)$/i;
  function skipControl(anchor, box) {
    const all = document.querySelectorAll("button, a, [role='button']");
    for (let i = all.length - 1; i >= 0; i--) {
      const b = all[i];
      if (!(anchor.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      if (box && box.contains(b)) continue;
      if (SKIP_LABEL.test((b.innerText || b.getAttribute("aria-label") || "").trim()) && visible(b)) return b;
    }
    return null;
  }

  // Types the text into the message box and sends it. Returns what the chat held before
  // (to tell the new message and answer apart) and how long typing and sending took.
  async function sendText(composer, prompt, marker, tk) {
    const t0 = Date.now();
    const before = document.querySelectorAll(SEL.user).length;
    const oldAnswers = new Set(document.querySelectorAll(SEL.assistant));
    progress("typing the prompt");
    await insert(composer, prompt, tk);
    const typedMs = Date.now() - t0;
    progress("sending");

    // The site took the message once the box empties, a Stop button shows, a new user
    // turn appears or the message shows in the chat. ChatGPT: send button (it appears as
    // soon as the box has text), else Enter. DeepSeek: Enter (its send button has no
    // name), else its send button. Last, the form's submit.
    const accepted = () => {
      const box = first(SEL.composer);
      return document.querySelectorAll(SEL.user).length > before || !!stopButton() || (box && !composerText(box)) ||
        markerNodes(marker, composerArea(box)).length > 0;
    };
    let sentBy = null, send = null, full = null;
    // Sent, or refused with ChatGPT's "Context window full" card (the chat is full): then
    // the prompt is taken out of the box again and the chat reported as full.
    const settled = () => { if (accepted()) return "sent"; full = fullCard(); return full ? "full" : null; };
    const refused = async () => { await emptyBox(first(SEL.composer) || composer, tk); return fullError(full); };
    const byButton = async () => {
      send = await waitFor(() => { const b = findSend(composer); return usable(b) ? b : null; }, 1000, tk);
      if (!send) return;
      send.click();
      const r = await waitFor(settled, 2500, tk);
      if (r === "full") throw await refused();
      if (r) sentBy = "send button";
    };
    const byEnter = async () => {
      const box = first(SEL.composer) || composer;
      box.focus();
      box.dispatchEvent(enterKey());
      const r = await waitFor(settled, 2000, tk);
      if (r === "full") throw await refused();
      if (r) sentBy = "Enter key";
    };
    for (const step of DEEPSEEK ? [byEnter, byButton] : [byButton, byEnter]) if (!sentBy) await step();
    if (!sentBy) {
      const form = (first(SEL.composer) || composer).closest("form");
      if (form && form.requestSubmit) form.requestSubmit();
      const r = await waitFor(settled, 2500, tk);
      if (r === "full") throw await refused();
      if (r) sentBy = "form submit";
    }
    if (!sentBy && (full = fullCard())) throw await refused();
    // ChatGPT's send button there but off, the prompt still in the box (Enter did nothing
    // either): the chat takes no more messages, as a full chat, also when its card is not
    // recognised. Reported as full, so the box replaces the chat (the user, 2026-11-10: "if
    // there is this bug, remove that session and create new session"). A send button that
    // is not there at all is a page the box does not know: no chat is deleted for that.
    if (!sentBy && !DEEPSEEK) {
      const off = findSend(composer);
      if (off && !usable(off) && composerText(first(SEL.composer) || composer)) {
        await emptyBox(first(SEL.composer) || composer, tk);
        throw new Error(SITE + "'s chat is full (its send button stays off with the prompt in the box): it takes no more messages");
      }
    }
    if (!sentBy) throw new Error(send || DEEPSEEK ? SITE + " did not accept the message" : SITE + " send button not found");
    return { t0, before, oldAnswers, typedMs, sentMs: Date.now() - t0 - typedMs, sentBy };
  }

  // until "questions": return as soon as the proposal is written (see waitAnswer).
  async function ask({ prompt, marker, promptEnd, timeoutMs, from, until }) {
    const tk = newToken(from);
    // A new chat still being made (its first message answered) comes first.
    if (chatJob) {
      progress("waiting for the new chat to be ready");
      await waitFor(() => !chatJob, 360000, tk);
    }
    // A full chat ("Context window full") takes no more messages: nothing is typed there.
    const full = fullCard();
    if (full) throw fullError(full);
    const composer = await waitFor(() => first(SEL.composer), 15000, tk);
    if (!composer) throw new Error(SITE + " message box not found. Is the chat open and are you logged in?");
    // The last bid returned at [[END]], so ChatGPT may still be finishing it. DeepSeek: its
    // page text stops growing (its Stop control has no known name).
    if (stopButton()) {
      progress("still finishing the previous answer");
      if (!(await waitFor(() => !stopButton(), 30000, tk))) throw new Error(SITE + " is still answering an earlier message");
    }
    if (DEEPSEEK) {
      const growing = pageGrowing();
      if (!(await waitFor(() => !growing(Date.now()), 30000, tk))) throw new Error(SITE + " is still answering an earlier message");
    }

    const { t0, before, oldAnswers, typedMs, sentMs, sentBy } = await sendText(composer, prompt, marker, tk);
    // For the log: earlier prompts from the box in this chat (their "(ref:...)" line;
    // ChatGPT gets slower as a chat grows) and the model ChatGPT's header shows.
    const refs = bidRefs();
    refs.delete("(" + marker + ")");
    const modelBtn = document.querySelector("[data-testid='model-switcher-dropdown-button']");
    const model = modelBtn ? norm(modelBtn.innerText).slice(0, 40) : "";

    const r = await waitAnswer({ marker, promptEnd, before, oldAnswers, timeoutMs, until, tk });
    return Object.assign(r, { typedMs, sentMs, sentBy, answerMs: Date.now() - t0 - typedMs - sentMs, chatBids: refs.size, model });
  }
  // The box's bid prompts in this chat: the "(ref:...)" on their first line.
  const bidRefs = () => new Set((document.querySelector("main") || document.body).textContent.match(/\(ref:[0-9a-z]+\)/g) || []);

  // ---------- reading the answer without knowing ChatGPT's markup ----------
  // Our message starts with this run's marker ("ref:..."). The answer is the page
  // text after it, from [[PROPOSAL]] to [[END]]. Two readers do this: a fast one that
  // starts at the marker (its text node, or the element around it when the page splits
  // it over several elements), and, as the last resort, the page's whole visible text
  // (innerText). A hidden copy of our message (the page may keep one, e.g. to size the
  // box) or a later copy for screen readers has no answer after it, so every copy is
  // tried, the last first.

  // { text: from [[PROPOSAL]] (to [[END]] once it is there), raw: what ChatGPT wrote so
  // far without the format (only once our own prompt's last line is seen) }
  // The last [[PROPOSAL]]: DeepSeek shows its thinking (DeepThink) on the page before the
  // answer, and that may name the marker.
  // weak: marker lines written as bare words count too (only for a finished answer, see
  // canonMarkers; while it is written a "Questions:" heading could still be the proposal's).
  // Our own prompt has no line that reads as a marker (panel.js noMarkers), so every one
  // after the run's ref is ChatGPT's.
  function cut(t, promptEnd, weak = false) {
    t = canonMarkers(dropUiLines(t), weak);
    const all = [...t.matchAll(new RegExp(PROPOSAL_RE.source, "gi"))];
    const p = all.length ? all[all.length - 1].index : -1;
    if (p < 0) {
      const tail = promptEnd ? t.lastIndexOf(promptEnd) : -1;
      return { text: "", raw: tail >= 0 ? t.slice(tail + promptEnd.length).trim() : "" };
    }
    const a = t.slice(p);
    const e = a.match(END_RE);
    return { text: (e ? a.slice(0, e.index + e[0].length) : a).trim(), raw: "" };
  }

  // Copies of the marker on screen and outside the message box: the text node holding
  // it, or, when the page splits it (link + spans), the smallest element around the
  // piece with the run's id that holds all of it.
  const ownText = (n) => (n.nodeType === Node.TEXT_NODE ? n.nodeValue : n.textContent);
  function markerNodes(marker, box) {
    const out = [];
    if (!marker) return out;
    const id = marker.replace(/^ref:/, "");
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.nodeValue.includes(id)) continue;
      let at = n.nodeValue.includes(marker) ? n : null;
      for (let p = n.parentElement, up = 0; !at && p && up < 4; p = p.parentElement, up++) {
        if (p.textContent.includes(marker)) at = p;
      }
      const el = at && (at === n ? n.parentElement : at);
      if (!el || el.closest("textarea, [contenteditable='true']") || (box && box.contains(el)) || !shown(el)) continue;
      if (out[out.length - 1] !== at) out.push(at);
    }
    return out;
  }

  // The page text after node, in page order, up to stopAt (ChatGPT's message box),
  // without reading the chat before it: the rest of node's own text node is the
  // caller's; this adds what follows it at each level up to root. Hidden parts are skipped.
  function textAfterNode(node, root, stopAt) {
    const parts = [];
    for (let cur = node; cur && cur !== root; cur = cur.parentNode) {
      for (let s = cur.nextSibling; s; s = s.nextSibling) {
        if (s.nodeType === Node.TEXT_NODE) { parts.push(s.nodeValue); continue; }
        if (s.nodeType !== Node.ELEMENT_NODE) continue;
        if (stopAt && (s === stopAt || s.contains(stopAt))) return parts.join("\n");
        const cs = getComputedStyle(s);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        parts.push(s.innerText || "");
      }
    }
    return parts.join("\n");
  }
  const rootOf = (n) => { const main = document.querySelector("main"); return main && main.contains(n) ? main : document.body; };

  // Fast reader. The copy that has the answer after it is kept in st (searching a long
  // bid chat on every look is slow); while no copy has one, they are searched again
  // each second, and while none is on the page, every 300 ms.
  function readFast(st, marker, promptEnd, box) {
    const after = (n) => { const own = ownText(n); return cut(own.slice(own.indexOf(marker) + marker.length) + "\n" + textAfterNode(n, rootOf(n), box), promptEnd); };
    if (st.node && st.node.isConnected && ownText(st.node).includes(marker)) {
      const r = after(st.node);
      if (r.text || Date.now() - st.searchAt < 1000) return r;
    } else if (!st.node && st.searchAt && Date.now() - st.searchAt < 300) {
      return null;
    }
    st.searchAt = Date.now();
    const nodes = markerNodes(marker, box);
    let best = null;
    st.node = null;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const r = after(nodes[i]);
      if (r.text) { st.node = nodes[i]; return r; }
      if (!best) { best = r; st.node = nodes[i]; }
    }
    return best;
  }

  // Slow reader: the page's visible text, as ChatGPT shows it. null = marker not in it.
  function readSlow(marker, promptEnd, weak = false) {
    const main = document.querySelector("main");
    let t = main ? main.innerText : "";
    if (!t.includes(marker)) t = document.body.innerText || "";
    let i = t.lastIndexOf(marker);
    if (i < 0) return null;
    let best = null;
    for (let k = 0; i >= 0 && k < 6; k++, i = i > 0 ? t.lastIndexOf(marker, i - 1) : -1) {
      const r = cut(t.slice(i + marker.length), promptEnd, weak);
      if (r.text) return r;
      if (!best) best = r;
    }
    return best;
  }

  // The answer is the last assistant message after our own message (ChatGPT's markup,
  // when it is recognised), else what the page readers find after the run's marker.
  // An older bid in the chat is never picked up: the marker is new for every run.
  // "resume" is used when the page reloaded after sending, and to read on in an answer
  // returned early: then only the marker counts.
  // until "questions": the proposal is all that is wanted now. It is complete once the
  // QUESTIONS marker line follows it, so the answer is returned then, marked partial,
  // while ChatGPT goes on with the clarification post (read later with cgpt:wait).
  // The AI chat's own error instead of an answer: a limit ("You've reached the maximum
  // length for this conversation", "You've hit your limit", "Too many requests"), "Something
  // went wrong", "There was an error generating a response", DeepSeek's "The server is busy.
  // Please try again later." and the like. Looked for only after our message, outside the
  // message box, while no proposal is written yet (a proposal may well say "error"), and
  // in alert boxes anywhere.
  const AI_ERROR = new RegExp([
    "something went wrong", "an error occurred", "there was an error", "error (in|while|generating) ", "network error", "error in message stream",
    "(you['’]ve|you have) (reached|hit|exceeded) (the|your|our)", "maximum length for this conversation", "conversation is too long",
    "context window (is )?full", "length limit reached",
    "too many requests", "rate limit", "usage (cap|limit)", "limit (reached|for (gpt|the|this))", "try again later", "server is busy",
    "unusual activity", "request (timed out|failed)", "(could not|couldn['’]t|unable to) (generate|load|send|complete)",
  ].join("|"), "i");
  // A reply of the AI's own (some 400 characters or more) is an answer, never the site's
  // error, whatever it says: a bug-fix bid may well say "fix the error in the checkout" or
  // "try again later" (before v1.18 such an answer with bare-word markers could be taken for
  // the site's error, and the chat was deleted). The site's error takes the place of an
  // answer and is short.
  const LONG_REPLY = 400;
  const inLongReply = (el) => { const a = el && el.closest ? el.closest(SEL.assistant) : null; return !!a && (a.textContent || "").length >= LONG_REPLY; };
  function aiErrorText(anchor, composer, answer) {
    const longAnswer = !!answer && (answer.textContent || "").length >= LONG_REPLY;
    for (const el of document.querySelectorAll("[role='alert'], [class*='text-error' i], [class*='surface-error' i], [data-testid*='error' i]")) {
      if (!visible(el) || (composer && composer.contains(el)) || inLongReply(el)) continue;
      if (answer && answer.contains(el) && (longAnswer || hasProposal(answer.innerText || answer.textContent))) continue;
      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (t && t.length < 400 && AI_ERROR.test(t)) return t;
    }
    if (!anchor) return "";
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    w.currentNode = anchor;
    // What shows after your message: an error only while that is short (no answer there).
    let n, seen = 0, total = 0, found = "";
    while ((n = w.nextNode()) && seen++ < 400) {
      if (anchor.contains(n) || (composer && composer.contains(n))) continue;
      const t = n.nodeValue.replace(/\s+/g, " ").trim();
      if (!t) continue;
      const el = n.parentElement;
      if (!el || !visible(el)) continue;
      total += t.length;
      // A marker line in any style ("Proposal", "**PROPOSAL**", "Proposal:"): an answer in
      // the bid format, which no error box of the site holds.
      if (total >= 600 || inLongReply(el) || markerWord(t)) return "";
      // The site's error is a short text of its own, never a sentence in a longer paragraph
      // (DeepSeek's thinking, for one, may say "the checkout has an error in it").
      if (!found && t.length > 8 && t.length < 400 && AI_ERROR.test(t) && (el.textContent || "").length < 400) found = t;
    }
    return found;
  }
  // DeepSeek: (now) -> whether the chat's text grew in the last 3.5 s (it is still writing,
  // or thinking: its thinking can pause for a few seconds, and may end with the markers in
  // a recap of the format, before the answer's own). ChatGPT: always false (its Stop
  // button says so).
  function pageGrowing() {
    if (!DEEPSEEK) return () => false;
    let len = -1, at = Date.now();
    return (now) => {
      const l = (document.querySelector("main") || document.body).textContent.length;
      if (l !== len) { len = l; at = now; }
      return now - at < 3500;
    };
  }
  async function waitAnswer({ marker, promptEnd, before, oldAnswers, timeoutMs, resume, until, tk }) {
    let errSeen = "", errSince = 0, errLookAt = 0, fullSince = 0, fullLookAt = 0;
    currentMarker = marker || "";
    lastSlow = null;
    const st = { node: null, searchAt: 0 };   // the fast reader's place for this wait
    let slow = null, slowAt = 0, slowCost = 0;
    let last = "", since = Date.now(), lastReport = 0, detailsSent = false, kept = null, foundAt = 0, firstAt = 0;
    let part = "", partSince = 0;   // until "questions": the proposal seen before the QUESTIONS line
    let stopAt = 0, looseAt = 0;   // when ChatGPT's Stop button last showed; the last look for bare-word markers
    let skipped = false, skipLookAt = 0;
    // DeepSeek: its Stop control has no name the box knows, so "still writing" is its page
    // text still growing (see pageGrowing). Its thinking (DeepThink) shows before the
    // answer and may hold the markers too: the answer is taken once the page is still.
    const growth = pageGrowing();
    const t0 = Date.now();
    // foundMs: our message showed in the chat; firstMs: the answer's first line showed;
    // skipped: ChatGPT's own "Skip" / "Answer now" was clicked while it was thinking.
    // path: the chat's address (a new chat gets its /c/ address once the message is in).
    const result = (text, via) => ({ ok: true, text, via, foundMs: foundAt ? foundAt - t0 : null, firstMs: firstAt ? firstAt - t0 : null, skipped, path: location.pathname });
    for (; ; await sleep(100)) {
      if (tk.stopped) throw new Error("Stopped");
      const now = Date.now();
      const waited = now - t0;
      if (waited > (timeoutMs || 360000)) throw new Error(SITE + " took too long to answer");

      const assistants = [...document.querySelectorAll(SEL.assistant)];
      const after = (u) => assistants.filter((a) => u.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
      // Our message, once found with an answer after it, is kept (no re-search of the chat).
      let mine = kept && kept.isConnected ? kept : null;
      if (!mine) {
        const users = [...document.querySelectorAll(SEL.user)];
        const marked = marker ? users.filter((u) => u.textContent.includes(marker)) : [];
        for (let i = marked.length - 1; i >= 0 && !mine; i--) if (after(marked[i]).length) mine = kept = marked[i];
        if (!mine && marked.length) mine = marked[marked.length - 1];
        if (!mine && !resume && users.length > before) mine = users[users.length - 1];
      }
      const answers = mine ? after(mine) : resume ? [] : assistants.filter((a) => !oldAnswers.has(a));
      const answer = answers[answers.length - 1] || null;

      // What each reader sees, best first: ChatGPT's message markup, the fast page
      // reader, the page's visible text (only once it has [[PROPOSAL]]: before that it
      // also holds the message box and footer, not ChatGPT's words).
      const reads = [];
      if (answer) {
        const t = dropUiLines(answerText(answer));
        const r = cut(t, null);
        reads.push({ text: r.text, raw: r.text ? "" : t, how: "message" });
      }
      let fast = null;
      if (marker) {
        fast = readFast(st, marker, promptEnd, composerArea(first(SEL.composer)));
        if (fast) reads.push(Object.assign({ how: "page" }, fast));
        // The page's whole text is the last resort: in a long chat it takes a while to
        // read, and ChatGPT's page (its writing too) waits meanwhile. Never while another
        // reader has the answer; every second while it is the one that has it or our
        // message is not found otherwise; every 3 s while nothing reads as the answer yet.
        const gap = reads.some((r) => r.text) ? Infinity : (slow && slow.text) || !(mine || st.node) ? 1000 : 3000;
        if (now - slowAt >= Math.max(gap, slowCost * 8)) {
          const s0 = Date.now();
          slow = readSlow(marker, promptEnd);
          lastSlow = slow;
          slowAt = Date.now();
          slowCost = slowAt - s0;   // a huge chat is read less often
        }
        if (slow && slow.text && !reads.some((r) => END_RE.test(r.text))) reads.push(Object.assign({ how: "page text" }, slow));
      }
      const found = !!mine || !!fast || !!slow;
      if (found && !foundAt) foundAt = now;
      const pick = reads.find((r) => END_RE.test(r.text)) || reads.find((r) => r.text) || reads.find((r) => r.raw) || null;
      if (pick && pick.text && !firstAt) firstAt = now;
      const seen = pick ? pick.text || pick.raw : "";
      if (seen !== last) { last = seen; since = now; }
      const quiet = now - since;
      // Only a complete answer is used: [[END]] is the last line the format asks
      // for, so once it shows (and one more look finds the text unchanged) the
      // answer is done, without waiting for ChatGPT's Stop button to go away.
      const ended = !!pick && PROPOSAL_RE.test(pick.text) && END_RE.test(pick.text);
      const writing = growth(now);
      if (ended && quiet >= 100 && !writing) {
        // Bracket PROPOSAL and END, but the QUESTIONS marker as a heading of the bid style
        // ("Questions:", "**Questions**"): read once more with such words counted, so the
        // questions do not end up in the proposal.
        if (!QUESTIONS_RE.test(pick.text)) {
          const w = pick.how === "message" && answer ? cut(answerText(answer), null, true) : marker ? readSlow(marker, promptEnd, true) : null;
          if (w && PROPOSAL_RE.test(w.text) && END_RE.test(w.text) && QUESTIONS_RE.test(w.text)) return result(w.text, pick.how);
        }
        return result(pick.text, pick.how);
      }
      // The proposal is done when the QUESTIONS line follows it and one more look finds it
      // unchanged (pick.text starts at [[PROPOSAL]]).
      if (until === "questions" && !ended && pick && pick.text) {
        const q = pick.text.search(QUESTIONS_RE);
        const p = q > 0 ? pick.text.slice(0, q) : "";
        if (p !== part) { part = p; partSince = now; }
        else if (p && now - partSince >= 100 && !writing) return Object.assign(result(pick.text, pick.how), { partial: true });
      }

      const anchor = mine || st.node;
      const stopNow = !!stopButton();
      if (stopNow) stopAt = now;
      const busy = writing || stopNow || (!!anchor && [...document.querySelectorAll("[aria-busy='true']")].some((el) => anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      // ChatGPT's "Context window full" card instead of the (rest of the) answer, with the
      // chat not writing, for a second: the chat takes no more messages.
      if (!busy && now - fullLookAt >= 400) {
        fullLookAt = now;
        const f = fullCard();
        if (!f) fullSince = 0;
        else if (!fullSince) fullSince = now;
        else if (now - fullSince >= 1000) {
          // The prompt the site seemed to take but handed back with the card (the user's
          // screenshot, 2026-11-08: the next bid prompt left in the box) is taken out.
          const box = first(SEL.composer);
          if (box && marker && composerText(box).includes(marker)) await emptyBox(box, tk);
          throw fullError(f);
        }
      }
      // The chat's own error in place of an answer, on screen for 2 s with the chat not
      // writing (no Stop button): no use waiting. A notice while it goes on writing (e.g.
      // "You've hit the Free plan limit ... Responses will use another model") is not one.
      // Only while no reply of the AI's own is there (a long one is an answer, see aiErrorText).
      if (!(pick && pick.text) && (last || "").length < LONG_REPLY) {
        if (now - errLookAt >= 500) {
          errLookAt = now;
          const e = busy ? "" : aiErrorText(anchor, composerArea(first(SEL.composer)), answer);
          if (e !== errSeen) { errSeen = e; errSince = now; }
          if (e && now - errSince >= 2000) throw Object.assign(new Error(SITE + " shows an error instead of an answer: \"" + e.slice(0, 200) + "\""), { aiError: true });
        }
      } else errSeen = "";   // (nothing that looked like an error holds the check below back)
      // Thinking (nothing of the answer written yet): ChatGPT's own skip control, once.
      if (anchor && !skipped && !(pick && pick.text) && now - skipLookAt >= 300) {
        skipLookAt = now;
        const skip = skipControl(anchor, composerArea(first(SEL.composer)));
        if (skip) { skip.click(); skipped = true; progress("skipped " + SITE + "'s thinking"); }
      }
      // ChatGPT finished (flag on the current markup, its Stop button gone for a moment, or
      // no change for a while) without an [[END]] line the readers know.
      const done = answer && answer.hasAttribute("data-message-complete");
      const still = done ? 3000 : 12000;
      // ChatGPT's Stop button came and went 2.5 s ago: it is done (DeepSeek has no Stop button
      // the box knows, and may pause while it thinks: there only the usual time counts).
      const stopGone = !DEEPSEEK && stopAt && now - stopAt > 2500 && quiet > 2500;
      if (!busy && !errSeen && (last || stopAt) && now - looseAt >= 2000 && (quiet > still || stopGone)) {
        looseAt = now;
        // One more look, with marker lines written as bare words counted too ("PROPOSAL",
        // "**Proposal**", "Proposal:"): ChatGPT's message, then the page's whole text.
        const loose = [];
        if (answer) loose.push({ r: cut(answerText(answer), null, true), how: "message" });
        const s = marker ? readSlow(marker, promptEnd, true) : null;
        if (s) loose.push({ r: s, how: "page text" });
        const whole = loose.find((x) => PROPOSAL_RE.test(x.r.text) && END_RE.test(x.r.text));
        if (whole) return result(whole.r.text, whole.how);
        // Never fill a half answer.
        const begun = loose.find((x) => PROPOSAL_RE.test(x.r.text));
        const tail = ((begun ? begun.r.text : last) || "").replace(/\s+/g, " ").trim();
        if (begun || PROPOSAL_RE.test(last)) {
          throw new Error(SITE + "'s answer stopped before its [[END]] line, so it was not used. It ends with: \"" +
            tail.slice(-120) + "\". Nothing was filled; press Start to try again.");
        }
        if (tail.length > 40) {
          throw new Error(SITE + " did not answer in the [[PROPOSAL]] format, so nothing was filled. Its reply starts: \"" + tail.slice(0, 160) + "\"");
        }
      }
      // Never a silent wait: our message must show in the chat, and ChatGPT must start.
      if (!found && waited > (resume ? 20000 : 30000)) {
        throw new Error(resume ? SITE + " reloaded before the prompt was sent. Press Start again."
          : "The prompt was sent, but it does not show in the " + SITE + " chat (looked for 30 s), so the answer cannot be read. Nothing was filled. Send the log (Settings > Log > Copy log).");
      }
      if (found && !last && !busy && now - foundAt > 120000) {
        throw new Error(SITE + " has not answered for 2 minutes (no reply on the page). Nothing was filled; check the chat and press Start again.");
      }
      if (now - lastReport >= 1000) {
        lastReport = now;
        const state = !found ? "looking for your message in the chat" : pick && pick.text ? `writing the bid, ${pick.text.length} chars` : busy ? "thinking" : "waiting for the answer";
        const details = !detailsSent && (waited > 45000 || (!found && waited > 15000)) ? diag() : undefined;
        if (details) detailsSent = true;
        progress(state, details);
      }
    }
  }

  // ---------- a new chat: delete the bid chat, open a new one, send the first message ----------
  // ChatGPT's chat menu (the "..." over the chat, or on its sidebar entry), its Delete
  // item and the confirm dialog. Checked 2026-10-30; update these if ChatGPT changes them.
  // DeepSeek's menu, Delete and confirm have no such names: they are found by their text
  // ("Delete") and the "..." as the icon-only button on the chat's sidebar entry.
  const CHAT_SEL = {
    options: ["button[data-testid='conversation-options-button']", "header button[aria-label='Open conversation options']"],
    sideOptions: "button[data-testid$='-options'], button[aria-label*='options' i], button[data-trailing-button]",
    openSidebar: ["button[data-testid='open-sidebar-button']", "button[aria-label*='open sidebar' i]", "button[aria-label*='show sidebar' i]"],
    newChat: ["a[data-testid='create-new-chat-button']", "button[data-testid='create-new-chat-button']", "a[aria-label='New chat' i]", "button[aria-label='New chat' i]"],
    menu: "[role='menu']",
    item: "[role='menuitem'], button",
    dialog: "[role='dialog'], [role='alertdialog']",
    confirm: ["button[data-testid='delete-conversation-confirm-button']"],
  };
  const DELETE_LABEL = /^delete( chat)?$/i;
  // The chat's id in its address: ChatGPT /c/<id> (also inside a project or GPT),
  // DeepSeek /a/chat/s/<id>; "" on a new chat.
  const chatId = (p) => ((p || "").match(/\/(?:c|chat\/s)\/([0-9a-z-]+)/i) || [])[1] || "";
  // Where a new chat starts for a chat at this address: in its ChatGPT project, in its
  // GPT, else on the site's home page.
  function homeOf(p) {
    if (DEEPSEEK) return "/";
    const project = p.match(/^(\/g\/g-p-[^/]+)\//);
    if (project) return project[1] + "/project";
    const gpt = p.match(/^(\/g\/g-[^/]+)\//);
    return gpt ? gpt[1] : "/";
  }
  // A whole mouse click: ChatGPT's menus open on the press (pointerdown), its buttons on click.
  function press(el) {
    const o = { bubbles: true, cancelable: true, composed: true, button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerdown", Object.assign({ buttons: 1 }, o)));
    el.dispatchEvent(new MouseEvent("mousedown", Object.assign({ buttons: 1 }, o)));
    el.dispatchEvent(new PointerEvent("pointerup", o));
    el.dispatchEvent(new MouseEvent("mouseup", o));
    el.click();
  }
  const escape = () => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
  // Visible elements showing exactly this text (their own text node), e.g. "Delete".
  function byText(re) {
    const out = [], w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const el = n.parentElement;
      if (!el || !re.test(n.nodeValue.trim()) || out.includes(el) || el.closest("script, style, textarea, [contenteditable='true']")) continue;
      if (visible(el)) out.push(el);
    }
    return out;
  }
  // What to press for a piece of text: its button / menu item, else the text's element.
  const clickable = (el) => el.closest("button, [role='button'], [role='menuitem'], [role='option'], a, li") || el;
  // The chat's own entry in the sidebar (a link to its address), and the "..." on it:
  // a named options button, else the entry's last icon-only button.
  const sidebarEntry = (id) => [...document.querySelectorAll("a[href]")].find((a) => chatId(a.pathname) === id) || null;
  // Up from the entry only while the box holds this one chat link (a list of chats around
  // it holds the other chats' "..." too).
  function optionsOn(entry) {
    for (let el = entry, up = 0; el && up < 2; el = el.parentElement, up++) {
      if (el !== entry && [...el.querySelectorAll("a[href]")].filter((a) => chatId(a.pathname)).length > 1) break;
      const named = el.querySelector(CHAT_SEL.sideOptions);
      if (named) return named;
      const icons = [...el.querySelectorAll("button, [role='button'], [tabindex]")].filter((x) => x !== entry && !norm(x.textContent) && x.querySelector("svg"));
      if (icons.length) return icons[icons.length - 1];
    }
    return null;
  }

  // Deletes the chat on screen, only when it is the box's bid chat: the chat the last
  // bid went to (path) and holding at least atLeast of the box's bid prompts.
  async function deleteChat({ path, atLeast, known, tk }) {
    const here = location.pathname, id = chatId(here);
    if (!id) throw new Error("the " + SITE + " pane shows no saved chat (" + here + ")");
    if (chatId(path) && chatId(path) !== id) throw new Error("the " + SITE + " pane shows another chat now (" + here + ")");
    const bids = bidRefs().size, need = Math.max(atLeast || 1, chatId(known) === id ? 1 : 2);
    if (bids < need) throw new Error(`this ${SITE} chat holds ${bids} bid${bids === 1 ? "" : "s"} from the box, fewer than ${need}`);
    try {
      await deleteByMenu(id, tk);
      return { via: "menu" };
    } catch (e) {
      if (DEEPSEEK || e.message === "Stopped") throw e;
      // ChatGPT: the request its own Delete sends, when its menu is not found or does
      // not work (a page layout the box does not know).
      const diag = chatDiag();
      progress("deleting the old chat (ChatGPT's delete request)");
      try { await deleteByRequest(id); }
      catch (e2) { throw Object.assign(new Error(e.message + "; ChatGPT's delete request did not work either (" + e2.message + ")"), { diag }); }
      return { via: "request", menuError: e.message, diag };
    }
  }
  // Your ChatGPT sign-in token, read from ChatGPT's own page and used only for ChatGPT's
  // own requests below (delete a chat, read your messages in a chat).
  async function signIn() {
    const s = await pageFetch("/api/auth/session", { credentials: "include" }).then((r) => (r.ok ? r.json() : null), () => null);
    if (!s || !s.accessToken) throw new Error("no ChatGPT sign-in found on the page");
    return s.accessToken;
  }
  // ChatGPT's delete request, as its Delete button sends it (the chat leaves your history).
  async function deleteByRequest(id) {
    const token = await signIn();
    const r = await pageFetch("/backend-api/conversation/" + encodeURIComponent(id), {
      method: "PATCH", credentials: "include",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ is_visible: false }),
    });
    if (!r.ok) throw new Error("ChatGPT answered " + r.status);
  }

  // ---------- your bid strategy, from the chat itself ----------
  // A chat that is replaced (full, or an error instead of a bid) while Settings > New chat
  // is empty: your bid strategy is your own messages at its start, before the first bid
  // prompt from the box. They are read before the chat is deleted and become the new
  // chat's first message. ChatGPT: the chat as ChatGPT keeps it (the request its page loads
  // the chat with: every message, also ones a long chat has not drawn), else the page.
  // signs: the first line of the box's bid prompt (Settings), which an older bid prompt
  // without the "(ref:...)" line starts with.
  const BID_MARK = /\(ref:[0-9a-z]+\)|ANSWER FORMAT \(required|Nothing before the PROPOSAL marker/i;
  function isBidPrompt(text, signs) {
    if (BID_MARK.test(text)) return true;
    const head = norm(text).toLowerCase();
    return (signs || []).some((s) => { const k = norm(s).toLowerCase().slice(0, 80); return k.length >= 20 && head.startsWith(k); });
  }
  // Your messages in the chat as ChatGPT keeps it, oldest first: [{ text, files }]. The
  // branch on screen (an edited message starts a new branch): from the last message back.
  // Not your custom instructions (a hidden message) and not ChatGPT's own.
  async function savedMessages(id) {
    const token = await signIn();
    const r = await pageFetch("/backend-api/conversation/" + encodeURIComponent(id), { credentials: "include", headers: { Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("ChatGPT answered " + r.status);
    const c = await r.json();
    const map = (c && c.mapping) || {};
    const line = [];
    for (let k = c && c.current_node, n = 0; k && map[k] && n < 50000; k = map[k].parent, n++) line.push(map[k].message);
    if (!line.length) throw new Error("ChatGPT sent the chat without its messages");
    line.reverse();
    const out = [];
    for (const m of line) {
      if (!m || !m.author || m.author.role !== "user" || !m.content) continue;
      if (!/^(text|multimodal_text)$/.test(m.content.content_type || "")) continue;
      if (m.metadata && m.metadata.is_visually_hidden_from_conversation) continue;
      const parts = Array.isArray(m.content.parts) ? m.content.parts : [];
      const text = parts.filter((p) => typeof p === "string").join("\n").trim();
      const files = parts.some((p) => p && typeof p === "object") || !!(m.metadata && Array.isArray(m.metadata.attachments) && m.metadata.attachments.length);
      if (text || files) out.push({ text, files });
    }
    return out;
  }
  // The box that scrolls the chat.
  function scrollerOf(el) {
    for (let p = el && el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
    }
    return document.scrollingElement;
  }
  // Your messages as the page shows them, oldest first. When the first one shown is a bid
  // prompt, the chat is scrolled to the top until no older message comes (a long chat may
  // draw them only then), and back down.
  async function pageMessages(signs, tk) {
    const read = () => [...document.querySelectorAll(SEL.user)].map((u) => ({ text: dropUiLines((u.innerText || u.textContent || "").trim()), files: !!u.querySelector("img") }));
    let list = read();
    if (!list.length || !isBidPrompt(list[0].text, signs)) return list;
    const sc = scrollerOf(document.querySelector(SEL.user));
    if (!sc) return list;
    progress("looking for your first messages in the chat");
    for (let i = 0, same = 0, n = list.length; i < 20 && same < 4; i++) {
      sc.scrollTop = 0;
      await sleep(600);
      if (tk.stopped) throw new Error("Stopped");
      const m = document.querySelectorAll(SEL.user).length;
      same = m === n ? same + 1 : 0;
      n = m;
    }
    sc.scrollTop = sc.scrollHeight;
    return read();
  }
  // { text: your messages before the first bid prompt, one blank line between them ("" when
  // the chat begins with a bid prompt), count, files (a picture or file was in them: it
  // cannot be copied), from: "chat" (ChatGPT's own copy) | "page", why (the copy could not
  // be read) }. Throws when no bid prompt from the box is found among your messages.
  // path: another chat's address (your last bid chat, read for a new, empty chat on screen):
  // only ChatGPT's own copy of that chat is read.
  async function strategy({ signs, tk, path }) {
    const other = path ? chatId(path) : "";
    const id = other || chatId(location.pathname);
    if (!id) throw new Error("the " + SITE + " pane shows no saved chat (" + location.pathname + ")");
    const tries = [];
    if (!DEEPSEEK) tries.push(["chat", () => savedMessages(id)]);
    if (!other || other === chatId(location.pathname)) tries.push(["page", () => pageMessages(signs, tk)]);
    const why = [];
    for (const [from, get] of tries) {
      let list;
      try { list = await get(); } catch (e) { if (e.message === "Stopped") throw e; why.push(from + ": " + e.message); continue; }
      const at = list.findIndex((m) => isBidPrompt(m.text, signs));
      if (at < 0) { why.push(from + ": " + (list.length ? `none of your ${list.length} messages is a bid prompt from the box` : "no message of yours found")); continue; }
      const mine = list.slice(0, at);
      return { ok: true, text: mine.map((m) => m.text).filter(Boolean).join("\n\n"), count: mine.filter((m) => m.text).length, files: mine.some((m) => m.files), from, why: why.join("; ") };
    }
    throw new Error("your messages at the start of this chat could not be read (" + why.join("; ") + ")");
  }
  // Delete through the chat's own menu, as you would.
  async function deleteByMenu(id, tk) {
    // The "..." over the chat, else the one on the chat's sidebar entry (that one may
    // show on hover only, so it need not be visible). A narrow pane (split view) hides
    // the sidebar: it is opened first.
    let entry = sidebarEntry(id);
    let opener = first(CHAT_SEL.options) || (entry && optionsOn(entry));
    if (!opener && !entry) {
      const side = first(CHAT_SEL.openSidebar);
      if (side) {
        press(side);
        entry = await waitFor(() => sidebarEntry(id), 2000, tk);
        opener = entry && optionsOn(entry);
      }
    }
    if (!opener) throw new Error(SITE + "'s chat menu (the ... button) was not found" + (entry ? "" : " (no sidebar entry links to this chat)"));
    // "Delete" already on screen before the menu opens is never the menu's.
    const shownBefore = new Set(byText(DELETE_LABEL));
    const openMenus = () => [...document.querySelectorAll(CHAT_SEL.menu)].filter(visible);
    const deleteItem = () => {
      for (const m of openMenus()) {
        const it = [...m.querySelectorAll(CHAT_SEL.item)].find((x) => DELETE_LABEL.test(norm(x.innerText || x.textContent)) || /delete/i.test(x.getAttribute("data-testid") || ""));
        if (it) return it;
      }
      const t = byText(DELETE_LABEL).filter((el) => !shownBefore.has(el));
      return t.length ? clickable(t[t.length - 1]) : null;
    };
    progress("deleting the old chat (its menu)");
    press(opener);
    let item = await waitFor(deleteItem, 2500, tk);
    if (!item && !openMenus().length) {
      // A menu that opens from the keyboard only.
      opener.focus();
      opener.dispatchEvent(enterKey());
      item = await waitFor(deleteItem, 2000, tk);
    }
    if (!item) {
      const seen = openMenus().map((m) => norm(m.innerText).slice(0, 80)).join(" | ");
      escape();
      throw new Error(seen ? SITE + "'s chat menu has no Delete (it shows: " + seen + ")" : SITE + "'s chat menu did not open (or shows no Delete)");
    }
    const beforeConfirm = new Set(byText(DELETE_LABEL));
    press(item);
    const confirmButton = () => {
      const b = first(CHAT_SEL.confirm);
      if (b) return b;
      for (const d of document.querySelectorAll(CHAT_SEL.dialog)) {
        if (!visible(d)) continue;
        const x = [...d.querySelectorAll("button, [role='button']")].find((x) => visible(x) && DELETE_LABEL.test(norm(x.innerText)));
        if (x) return x;
      }
      // A confirm box without a role: a "Delete" that showed after the menu's was pressed.
      const t = byText(DELETE_LABEL).filter((el) => !beforeConfirm.has(el) && !item.contains(el));
      return t.length ? clickable(t[t.length - 1]) : null;
    };
    const yes = await waitFor(confirmButton, 3000, tk);
    if (!yes) { escape(); throw new Error(SITE + " did not ask to confirm the delete"); }
    progress("deleting the old chat");
    press(yes);
    // Deleted: the site leaves the chat (its address changes), or its sidebar entry goes.
    const gone = () => chatId(location.pathname) !== id || (entry && !sidebarEntry(id));
    if (!(await waitFor(gone, 10000, tk))) throw new Error("Delete was clicked, but " + SITE + " still shows the chat");
  }

  // The new chat without a page load: the site's own link to it (New chat, or the
  // project in the sidebar), else its "New chat" button. false: neither on the page.
  // Never the "New chat" on ChatGPT's "Context window full" card: that one starts a chat
  // with a summary of the full one, not an empty chat for your bid prompt.
  async function openHome(home, tk) {
    if (location.pathname === home) return true;
    const card = (fullCard() || {}).card;
    const outside = (b) => !!b && !(card && card.contains(b));
    const link = [...document.querySelectorAll("a[href]")].find((a) => a.origin === location.origin && a.pathname === home && outside(a));
    const named = CHAT_SEL.newChat.map((s) => [...document.querySelectorAll(s)]).flat().find((b) => visible(b) && outside(b));
    const button = link || (home === "/" ? named || byText(/^new chat$/i).map(clickable).filter(outside).pop() : null);
    if (!button) return false;
    if (link) link.click(); else press(button);
    return !!(await waitFor(() => location.pathname === home, 5000, tk));
  }

  // The page around a new chat that did not work out, for the log.
  function chatDiag() {
    const id = chatId(location.pathname), entry = id ? sidebarEntry(id) : null;
    const shownIn = (list) => list.filter(visible).slice(0, 12).map(describe).join(" ") || "none";
    const texts = (sel) => [...document.querySelectorAll(sel)].filter(visible).map((m) => norm(m.innerText).slice(0, 80)).join(" | ") || "none";
    return [
      "script " + BUILD + ", " + SITE + " page " + location.pathname + ", " + innerWidth + " px wide",
      "buttons at the top: " + shownIn([...document.querySelectorAll("button, [role='button'], a[href]")].filter((b) => b.getBoundingClientRect().top < 70)),
      "sidebar entry for this chat: " + (entry ? describe(entry) + ", buttons there: " + ([...entry.parentElement.querySelectorAll("button, [role='button']")].slice(0, 6).map(describe).join(" ") || "none") : "not found") +
        ", links to chats: " + [...document.querySelectorAll("a[href]")].filter((a) => chatId(a.pathname)).length,
      "open menus: " + texts("[role='menu']"),
      "dialogs: " + texts("[role='dialog'], [role='alertdialog']"),
    ].join("\n");
  }

  // Sends your first message in a new chat and waits for ChatGPT's whole reply.
  async function firstMessage({ prompt, tk }) {
    const composer = await waitFor(() => first(SEL.composer), 15000, tk);
    if (!composer) throw new Error(SITE + "'s message box was not found in the new chat");
    if (stopButton() && !(await waitFor(() => !stopButton(), 30000, tk))) throw new Error(SITE + " is still answering an earlier message");
    const { t0, before, oldAnswers } = await sendText(composer, prompt, "", tk);
    // Done once it has started (its Stop button showed, its reply is on the page, or the
    // chat grew after your message showed) and then stopped: no Stop button and the chat
    // unchanged for a moment (shorter once the reply is marked complete; longer when no
    // Stop button was seen, e.g. on DeepSeek, to sit out a pause in its writing).
    const head = norm((prompt.split("\n").find((l) => l.trim()) || "")).slice(0, 40);
    let started = false, stopSeen = false, size = -1, base = -1, since = Date.now(), skipped = false, lastReport = 0, errSince = 0;
    for (;; await sleep(150)) {
      if (tk.stopped) throw new Error("Stopped");
      const now = Date.now();
      if (now - t0 > 300000) throw new Error(SITE + " took too long to answer your first message");
      const users = document.querySelectorAll(SEL.user);
      const mine = users.length > before ? users[users.length - 1] : null;
      const answers = [...document.querySelectorAll(SEL.assistant)].filter((a) => !oldAnswers.has(a));
      const answer = answers[answers.length - 1] || null;
      const said = answer ? norm(answer.textContent) : "";
      const busy = !!stopButton();
      const page = (document.querySelector("main") || document.body).textContent;
      const n = page.length;
      if (base < 0 && head && norm(page).includes(head)) base = n;
      if (busy) stopSeen = true;
      if (busy || said || (base >= 0 && n > base + 10)) started = true;
      if (n !== size) { size = n; since = now; }
      // The chat's own error instead of a reply (an alert, or a short reply that is one).
      const boxErr = !busy ? aiErrorText(null, composerArea(first(SEL.composer)), null) : "";
      const err = boxErr || (!busy && said && said.length < 300 && AI_ERROR.test(said) ? said : "");
      if (!err) errSince = 0;
      else if (!errSince) errSince = now;
      else if (now - errSince >= 2000) throw Object.assign(new Error(SITE + " shows an error instead of a reply to your first message: \"" + err.slice(0, 200) + "\""), { aiError: true });
      // An error box on screen is never taken for the reply: it is waited out (above, 2 s).
      // A short reply that only reads like one ("... try again later") still counts.
      // DeepSeek (no Stop button seen): its thinking can pause for a few seconds.
      if (!boxErr && started && !busy && now - since >= (answer && answer.hasAttribute("data-message-complete") ? 300 : stopSeen ? 1000 : DEEPSEEK ? 5000 : 2500)) {
        return { ok: true, ms: now - t0, reply: said.slice(0, 120), path: location.pathname };
      }
      // Thinking: ChatGPT's own skip control, once.
      if (mine && !skipped && !said) {
        const skip = skipControl(mine, composerArea(first(SEL.composer)));
        if (skip) { skip.click(); skipped = true; }
      }
      if (!started && now - t0 > 60000) throw new Error(SITE + " has not answered your first message for a minute");
      if (now - lastReport >= 1000) {
        lastReport = now;
        progress(started ? SITE + " is answering your first message" : "sent your first message, waiting for " + SITE);
      }
    }
  }

  let chatJob = null;   // a new chat being made: the next ask waits for it
  function asJob(p) {
    chatJob = p;
    const done = () => { if (chatJob === p) chatJob = null; };
    p.then(done, done);
    return p;
  }
  // All of it here in the ChatGPT page, so it goes on even if the Freelancer page is left
  // meanwhile. { load: address }: the page has no link to the new chat; the panel loads
  // that address and then sends the first message (cgpt:first).
  // anyway: the chat failed a bid (an error instead of an answer): a new chat is made even
  // when this one cannot be deleted (it is not a saved chat, it holds none of the box's bid
  // prompts, or its menu did not work); then it is left as it is (deleteError says why).
  async function newChat({ path, atLeast, known, prompt, from, anyway }) {
    const tk = newToken("chat:" + from);
    const home = homeOf(location.pathname);
    // how: { via: "menu" | "request" | "none", menuError, deleteError, diag } (see deleteChat), for the log.
    let how;
    try {
      how = await deleteChat({ path, atLeast, known, tk });
    } catch (e) {
      if (!anyway || e.message === "Stopped") throw e;
      how = { via: "none", deleteError: e.message };
    }
    try {
      progress("opening a new chat");
      if (!(await openHome(home, tk))) return Object.assign({ ok: true, load: home }, how);
      // The new chat drawn: the old chat's "Context window full" card gone (it may stay on
      // screen for a moment after the address changes) and the message box there.
      await waitFor(() => !fullCard() && first(SEL.composer), 5000, tk);
      // No first message (the old chat began with a bid prompt): the new chat begins so too.
      if (!(prompt || "").trim()) return Object.assign({ ok: true, ms: 0, none: true, path: location.pathname }, how);
      return Object.assign(await firstMessage({ prompt, tk }), how);
    } catch (e) {
      e.deleted = true;   // the old chat is gone: the bid must not go on without the first message
      throw e;
    }
  }

  const handlers = {
    "cgpt:ping": async () => ({ ok: true, build: BUILD, visible: document.visibilityState === "visible" }),
    // The chat on screen: its address, whether it is a saved chat (not a new, empty one),
    // and how many bid prompts from the box it holds. Waits for a new chat being made.
    "cgpt:state": async () => {
      if (chatJob) await chatJob.catch(() => {});
      return { ok: true, path: location.pathname, chat: !!chatId(location.pathname), bids: bidRefs().size, full: !!fullCard() };
    },
    "cgpt:newChat": (msg) => asJob(newChat(msg)).catch((e) => { e.diag = e.diag || chatDiag(); throw e; }),
    "cgpt:strategy": (msg) => strategy({ signs: msg.signs, path: msg.path, tk: newToken("chat:" + msg.from) }),
    "cgpt:first": (msg) => asJob(firstMessage({ prompt: msg.prompt, tk: newToken("chat:" + msg.from) })).catch((e) => { e.diag = diag(); throw e; }),
    "cgpt:ask": (msg) => ask(msg).catch((e) => { e.diag = diag(); throw e; }),
    "cgpt:wait": (msg) => {
      return waitAnswer({ marker: msg.marker, promptEnd: msg.promptEnd, timeoutMs: msg.timeoutMs, resume: true, until: msg.until, tk: newToken(msg.from) }).catch((e) => { e.diag = diag(); throw e; });
    },
    "cgpt:abort": async (msg) => {
      stopTokens(msg.from);
      const stop = stopButton();
      if (stop) stop.click();
      return { ok: true };
    },
    "cgpt:retire": async () => { retire(); return { ok: true }; },
  };
  const listener = (msg, _sender, reply) => {
    const h = handlers[msg && msg.type];
    if (!h) return false;
    h(msg).then(reply, (e) => reply({ ok: false, error: e && e.message ? e.message : String(e), diag: e && e.diag, deleted: !!(e && e.deleted) }));
    return true;
  };
  function retire() {
    stopTokens(null);
    try { chrome.runtime.onMessage.removeListener(listener); } catch (e) {}
    if (window.__flbidGpt === me) window.__flbidGpt = null;
  }
  const me = {
    build: BUILD,
    alive: () => { try { return !!chrome.runtime.id; } catch (e) { return false; } },
    retire,
  };
  window.__flbidGpt = me;
  chrome.runtime.onMessage.addListener(listener);
})();
