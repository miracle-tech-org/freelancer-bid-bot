// The panel is both the interface and the runner. It lives in the small box that
// box.js puts on a Freelancer project page (as a frame, so it can use the extension
// APIs: as ext.*, see ext-api.js for Firefox) and drives its own Freelancer tab and the AI
// chat tab (ChatGPT or DeepSeek, as chosen in Settings) through their content scripts, one
// step at a time. It works with the chat that is already open next to Freelancer (e.g.
// Chrome split view) and never opens a new tab for it.

const DEFAULT_PROMPT = `Write my bid for this Freelancer.com project, following my bid strategy in this chat. Also write the Clarification Board post: real questions about the client's requirements, no greeting, no self-promotion, no links or contact details.

{{PROJECT}}`;

// Freelancer's own limits for the proposal text (its bid form code): at most 1500
// characters, at least 100 unless the project's label says otherwise.
const MAX_PROPOSAL = 1500;
const MIN_PROPOSAL = 100;

// Always added at the end of the prompt, so editing the prompt cannot break the
// reply format the panel reads. The markers are described, never written out:
// only ChatGPT's answer may contain "[[PROPOSAL]]", so the page reader cannot
// mistake our own prompt (shown in the chat, maybe cut short) for the answer.
// The prompt's last line; the ChatGPT page reader skips our own prompt up to here.
// For speed: no web search (a link in the prompt made ChatGPT search the web first),
// and a short clarification post after the proposal (the box can take the proposal
// while the post is still being written), or none when the box will not post it.
const PROMPT_END = "Nothing before the PROPOSAL marker and nothing after the END marker.";
const FORMAT_HEAD = `ANSWER FORMAT (required, a tool reads your reply):
Answer at once from the text above: no web search, no opening links, no other tools.
Reply as plain chat text, not in a writing block, canvas, code block or JSON.`;
// post: "with" (the answer holds the clarification board post) or "none". Without a
// post the QUESTIONS line stays, so a post ChatGPT writes anyway can never end up in
// the proposal.
const POST_LINE = {
  with: "Write the proposal first, then the clarification board post. Keep the post short: at most 3 questions.",
  none: "Do not write a clarification board post, none is needed: after the QUESTIONS line write only the word none.",
};
// The markers' look in words: a bid style in the chat once made ChatGPT write them with
// backslashes, which it then showed as a math formula.
const MARKER_LOOK = "Type each marker line as plain text: the word between two opening and two closing square brackets, with no backslash, bold, heading, formula or other text on that line.";
const answerFormat = (minChars, post = "with") => `${FORMAT_HEAD}
Use three marker lines, each one word inside double square brackets: PROPOSAL on the line before the proposal, QUESTIONS on the line before the clarification board post, and END on the last line.
${MARKER_LOOK}
The proposal must be ${minChars} to ${MAX_PROPOSAL} characters long, spaces included (Freelancer refuses anything longer).
${POST_LINE[post] || POST_LINE.with}
${PROMPT_END}`;

const FL_PROJECT = /^https:\/\/([a-z0-9-]+\.)?freelancer\.com\/projects\//i;
// The AI chat sites (settings.ai). page: any page of the site (a split view pane may be
// a new, empty chat); chat: a saved chat (what is used outside split view).
// content/chatgpt.js works on both.
const AIS = {
  chatgpt: { name: "ChatGPT", origin: "https://chatgpt.com", tabs: "https://chatgpt.com/*",
    page: /^https:\/\/chatgpt\.com\//i, chat: /^https:\/\/chatgpt\.com\/(.*\/)?(c|g|uc)\//i },
  deepseek: { name: "DeepSeek", origin: "https://chat.deepseek.com", tabs: "https://chat.deepseek.com/*",
    page: /^https:\/\/chat\.deepseek\.com\//i, chat: /^https:\/\/chat\.deepseek\.com\/a\/chat\/s\//i },
};
const ai = () => AIS[settings.ai] || AIS.chatgpt;
const AI = () => ai().name;

const VERSION = ext.runtime.getManifest().version;
// The content scripts' BUILD (content/freelancer.js, content/chatgpt.js): change all
// three together. A tab holding a copy with another build gets the current file.
const SCRIPT_BUILD = "1.19.7";
// waitNoBids / waitWithBids: Place Bid is clicked that many seconds after Start,
// by whether the project already has bids (once, see placeBidAt). rules: the Prices table
// (null = built-in).
// newChatAfter / firstPrompt: after that many bids in one chat it is deleted and a new
// chat starts with that first message (see renewChat; off while it is empty).
// ai: the AI chat the bids are written in, "chatgpt" or "deepseek" (see AIS).
// mySkills / skillMatch: auto bid bids on a new project when at least skillMatch % of
// its skills are in mySkills (see skillFit). autoMaxBids: and only when it has fewer bids
// than that (an old project has many; 0 = any number). autoMinFixed / autoMinHourly: and only
// when the top of its budget reaches that many USD (per hour for hourly; 0 = any budget).
// countryRules / needPayment / needDeposit: no bid (Start or auto bid) for a client from one
// of those countries (or only above a budget, see countryRules()), or whose payment is not
// verified / who made no deposit (see clientBlock). blockCountries: the country list before
// v1.13 (no bids at all), the rules' start while countryRules is null.
const settings = { prompt: DEFAULT_PROMPT, review: true, clarify: true, waitNoBids: 15, waitWithBids: 0, rules: null,
  upSponsored: false, upSealed: false, upHighlight: false, showMore: false, newChatAfter: 20, firstPrompt: "", ai: "chatgpt",
  mySkills: "", skillMatch: 70, autoMaxBids: 100, autoMinFixed: 0, autoMinHourly: 0, blockCountries: "India, Pakistan, Indonesia, Bangladesh", countryRules: null, needPayment: true, needDeposit: true,
  };
const newChatOn = () => settings.newChatAfter > 0 && !!(settings.firstPrompt || "").trim();
// Panel checkbox id -> upgrade name on the bid form.
// (Since v1.19.2 only Sealed: Sponsored and Highlight come from the Sponsor / Highlight /
// Both buttons alone, the user, 2026-11-21. Start and auto bid leave both off.)
const UPGRADE_BOXES = { upSealed: "sealed" };
// The start buttons next to Start: Sponsored and Highlight for that bid only, in place
// of the Settings checkboxes (Sealed still comes from Settings).
const START_UPGRADES = {
  startSponsored: { sponsored: true, highlight: false },
  startHighlight: { sponsored: false, highlight: true },
  startBoth: { sponsored: true, highlight: true },
};
const upgradeNames = (pick) => [pick.sponsored && "Sponsored", pick.highlight && "Highlight"].filter(Boolean).join(" + ");
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (ms) => (ms / 1000).toFixed(1);

let running = false;
let stopRequested = false;
let flTabPlacing = null;   // the Freelancer tab while fl:placeBid runs (Stop tells it, see fl:cancelBid)
let stopper = null;        // { promise, reject } for the current run: Stop rejects it
let gptTabBusy = null;     // AI chat tab id while it is generating (for Stop)
let gptStep = null;        // { label, at } while waiting for the AI (status line)
let continueWait = null;   // { resolve, reject } while paused for review
let myTabId = null;        // the Freelancer tab this panel's box is on

// ---------- interface ----------

function setStatus(text) {
  const el = $("status");
  el.textContent = text;
  // The colour of the status dot: blue when done or copied, red on an error.
  el.dataset.kind = /^(Error|Can't|Could not|Failed)\b/i.test(text) ? "err" : /^(Done|Copied)\b/.test(text) ? "ok" : "";
}
function log(text, kind) {
  const li = document.createElement("li");
  li.textContent = new Date().toLocaleTimeString() + "  " + text;
  if (kind) li.className = kind;
  const list = $("log");
  list.prepend(li);
  while (list.children.length > 500) list.lastChild.remove();
}
function setRunning(on) {
  running = on;
  $("start").disabled = on;
  $("replyClient").disabled = on;
  for (const id in START_UPGRADES) $(id).disabled = on;
  $("strongBid").disabled = on;
  for (const id of COPY_BUTTONS) $(id).disabled = on;
  $("stop").disabled = !on;
  if (!on) $("continue").hidden = true;
}
const COPY_BUTTONS = ["copyDetails", "copyProposal", "copyAll", "copyChatAll", "copyChatLast"];
function showLast(plan, bid) {
  const box = $("last");
  if (!box) return;   // the Last bid card was removed in v1.19.2
  box.textContent = "";
  const add = (tag, text) => { const el = document.createElement(tag); el.textContent = text; box.append(el); };
  add("div", plan.summary);
  add("pre", bid.proposal);
  if (bid.questions) { add("div", "Clarification question:"); add("pre", bid.questions); }
  if ($("lastBox")) $("lastBox").open = true;
}

async function loadSettings() {
  Object.assign(settings, await ext.storage.local.get(settings));
  $("prompt").value = settings.prompt;
  $("review").checked = settings.review;
  $("clarify").checked = settings.clarify;
  $("waitNoBids").value = settings.waitNoBids;
  $("waitWithBids").value = settings.waitWithBids;
  for (const id in UPGRADE_BOXES) $(id).checked = settings[id];
  $("newChatAfter").value = settings.newChatAfter;
  $("firstPrompt").value = settings.firstPrompt || "";
  showNewChat();
  for (const r of document.querySelectorAll("input[name='ai']")) r.checked = r.value === (AIS[settings.ai] ? settings.ai : "chatgpt");
  $("mySkills").value = settings.mySkills || "";
  $("skillMatch").value = settings.skillMatch;
  $("skillMatchTop").value = settings.skillMatch;
  $("autoMaxBids").value = settings.autoMaxBids;
  $("autoMinFixed").value = settings.autoMinFixed || 0;
  $("autoMinTop").value = settings.autoMinFixed || 0;
  $("autoMinHourly").value = settings.autoMinHourly || 0;
  showSkills();
  $("needPayment").checked = !!settings.needPayment;
  $("needDeposit").checked = !!settings.needDeposit;
  renderCountries();
  showClientFilter();
  renderRules();
  // The Minimum time (minBidAt, v1.18.0-1.18.5), the "too fast" time learned before it
  // (tooFast) and replyAuto may still be saved: nothing reads them any more.
  showTimeSum();
  showMore(settings.showMore);
}
// ---------- client filter (Settings > Client filter) ----------

// "India", "india " and "INDIA" are the same country, and so are "Türkiye" and "Turkiye".
const normCountry = (s) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z]+/g, " ").trim();
// An amount from the country table: a number of 0 or more, else null (no bids).
const amountOf = (v) => (v == null || String(v).trim() === "" || !isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
// Your countries: [{ country, fixed, hourly }]. fixed / hourly: the lowest budget (USD, the
// client's minimum: "$250 - 750" starts at 250) you bid on for a fixed-price / hourly
// project from that country; null: no such projects from there. Both null: no bids for
// that country at all. Until the table is first changed: the country list from before
// v1.13 (blockCountries), each with no bids.
function countryRules() {
  const list = Array.isArray(settings.countryRules) ? settings.countryRules
    : String(settings.blockCountries || "").split(/[\n,;]+/).map((s) => ({ country: s }));
  return list.filter((r) => r && String(r.country || "").trim())
    .map((r) => ({ country: String(r.country).trim(), fixed: amountOf(r.fixed), hourly: amountOf(r.hourly) }));
}
// "$250", "$12.50", "$1,500".
const usd = (x) => "$" + (x >= 100 ? Math.round(x).toLocaleString("en-US") : x.toFixed(2).replace(/\.00$/, ""));
// What a rule allows, in words: "fixed price from $250, no hourly".
const ruleWords = (r) => [r.fixed != null ? `fixed price from ${usd(r.fixed)}` : "no fixed price", r.hourly != null ? `hourly from ${usd(r.hourly)}/hr` : "no hourly"].join(", ");
// Why the client of this project is one you do not bid for ({ label, message, reason }),
// or null. client: { country, payment, deposit } from the page (null parts: not shown,
// which never stops a bid). budgetText: the project's budget as the page shows it, for a
// country with a budget rule ("$30.00 – 250.00 USD", "₹12,500 – 37,500 INR", "$15.00 –
// 25.00 USD per hour"; a budget not shown, or in a currency the box does not know, never
// stops a bid). formType: "fixed" / "hourly" from the bid form, if known (else the budget
// says "per hour" or not).
// USD value of one unit of a currency for the budget filters (client filter and auto bid's
// minimum budget): pricing.js's rough rates, but Indian rupees counted as 10,000 INR = $100
// (the user, 2026-11-21: "think 10000INR as 100usd"). Bid prices are not affected.
const FILTER_RATE = Object.assign({}, FL_USD_RATE, { INR: 0.01 });
function clientBlock(client, budgetText = "", formType = "") {
  if (!client) return null;
  const c = client.country ? normCountry(client.country) : "";
  const rule = c ? countryRules().find((x) => normCountry(x.country) === c) : null;
  if (rule && rule.fixed == null && rule.hourly == null) {
    return { label: "Client: " + client.country, reason: `the client is from ${client.country}`, message: `The client is from ${client.country}, a country you do not bid for (Settings > Client filter).` };
  }
  // The kind of project (hourly or fixed) is known from the form or the budget's "per
  // hour", even when its amount cannot be read in USD.
  const b = rule && budgetText ? flParseBudget(budgetText) : null;
  if (rule && (b || formType)) {
    const name = client.country, hourly = formType ? formType === "hourly" : b.hourly;
    const need = hourly ? rule.hourly : rule.fixed;
    if (need == null) {
      return { label: `Client: ${name}, ${hourly ? "hourly" : "fixed price"}`, reason: `the client is from ${name} and the project is ${hourly ? "hourly" : "fixed price"} (your rule for ${name}: ${ruleWords(rule)})`,
        message: `The client is from ${name} and this is ${hourly ? "an hourly" : "a fixed-price"} project: your rule for ${name} is ${ruleWords(rule)} (Settings > Client filter).` };
    }
  }
  const rate = b && b.min != null && FILTER_RATE[b.currency];
  if (rate) {
    const name = client.country, hourly = formType ? formType === "hourly" : b.hourly;
    const need = hourly ? rule.hourly : rule.fixed;
    const shown = String(budgetText).replace(/\s+/g, " ").trim();
    const min = b.min * rate;
    // The top of the budget counts (v1.18.3: "$30 – 250" reaches $250); a budget with no
    // top ("$50+") counts by its minimum.
    const top = (b.max != null ? b.max : b.min) * rate;
    if (top < need) {
      const about = b.currency === "USD" ? "" : ` (about ${usd(min)}${b.max != null ? " – " + usd(b.max * rate) : "+"})`;
      const per = hourly ? "/hr" : "";
      return { label: `Client: ${name}, budget under ${usd(need)}${per}`, reason: `the client is from ${name} and the budget ${shown}${about} goes only up to under ${usd(need)}${per}`,
        message: `The client is from ${name} and the budget is ${shown}${about}: from ${name} you bid on ${hourly ? "hourly" : "fixed-price"} projects only when the budget goes up to ${usd(need)}${per} or more (Settings > Client filter).` };
    }
  }
  if (settings.needPayment && client.payment === false) {
    return { label: "Payment not verified", reason: "the client's payment is not verified", message: "The client's payment method is not verified, and you bid only for clients with Payment verified (Settings > Client filter)." };
  }
  if (settings.needDeposit && client.deposit === false) {
    return { label: "No deposit made", reason: "the client made no deposit", message: "The client has not made a deposit, and you bid only for clients with Deposit made (Settings > Client filter)." };
  }
  return null;
}
const clientLine = (c) => !c ? "" : `Client: ${c.country || "country not shown"}, payment ${c.payment == null ? "not shown" : c.payment ? "verified" : "NOT verified"}, deposit ${c.deposit == null ? "not shown" : c.deposit ? "made" : "NOT made"}`;
// Your rules in words: "No bids for clients from Pakistan, Indonesia. India: fixed price from
// $250, no hourly. Only clients with Payment verified and Deposit made."
function showClientFilter() {
  const list = countryRules();
  const none = list.filter((r) => r.fixed == null && r.hourly == null).map((r) => r.country);
  const some = list.filter((r) => r.fixed != null || r.hourly != null).map((r) => `${r.country}: ${ruleWords(r)}.`);
  const need = [settings.needPayment && "Payment verified", settings.needDeposit && "Deposit made"].filter(Boolean);
  $("clientMsg").textContent = [none.length ? `No bids for clients from ${none.join(", ")}.` : "", ...some, !list.length ? "No country filter." : "",
    need.length ? `Only clients with ${need.join(" and ")}.` : ""].filter(Boolean).join(" ");
}
for (const id of ["needPayment", "needDeposit"]) $(id).addEventListener("change", (e) => { save(id, e.target.checked); showClientFilter(); showCheck(lastCheck); });

// The country table: a country, and the lowest budget for a fixed-price and an hourly
// project from there (empty: no such projects).
const COUNTRY_FIELDS = ["country", "fixed", "hourly"];
let savedCountries = "", savedRules = "";   // this tab's last save of each table (JSON)
function countryRow(r) {
  const tr = document.createElement("tr");
  for (const f of COUNTRY_FIELDS) {
    const td = document.createElement("td");
    const input = document.createElement("input");
    if (f === "country") {
      input.type = "text";
      input.className = "country";
      input.spellcheck = false;
      input.placeholder = "Country";
      input.value = r.country || "";
    } else {
      input.type = "number";
      input.min = "0";
      input.step = "any";
      input.placeholder = "no bids";
      input.value = r[f] == null ? "" : r[f];
      input.title = f === "fixed" ? "Lowest budget in USD for a fixed-price project from this country (its budget must start at this or more). Empty: no fixed-price projects from there."
        : "Lowest rate in USD per hour for an hourly project from this country (its rate must start at this or more). Empty: no hourly projects from there.";
    }
    input.dataset.field = f;
    // A wrong amount turns red at once; the table is saved once typing pauses.
    input.addEventListener("input", () => { markCountry(input); countriesTyped(); });
    input.addEventListener("change", () => countriesTyped.now());
    td.append(input);
    tr.append(td);
  }
  const td = document.createElement("td");
  const del = document.createElement("button");
  del.textContent = "x";
  del.title = "Take this country off the list";
  del.addEventListener("click", () => { tr.remove(); saveCountries(); });
  td.append(del);
  tr.append(td);
  $("countryTable").tBodies[0].append(tr);
  return tr;
}
function renderCountries() {
  $("countryTable").tBodies[0].textContent = "";
  for (const r of countryRules()) countryRow(r);
}
// Saved as you type. A row without a country is left out; an amount that is not a number
// of 0 or more is marked red and counts as empty (no bids).
const countriesTyped = afterTyping(() => saveCountries());
// A number box with something it cannot read shows "" (badInput).
const countryBad = (i) => i.dataset.field !== "country" && (!!(i.validity && i.validity.badInput) || (i.value.trim() !== "" && amountOf(i.value.trim()) == null));
const markCountry = (i) => i.classList.toggle("bad", countryBad(i));
function saveCountries() {
  const out = [];
  for (const tr of $("countryTable").tBodies[0].rows) {
    const v = {};
    for (const i of tr.querySelectorAll("input")) {
      const t = i.value.trim();
      if (i.dataset.field === "country") { v.country = t; continue; }
      // A number box with something it cannot read shows "" (badInput).
      const bad = (i.validity && i.validity.badInput) || (t !== "" && amountOf(t) == null);
      i.classList.toggle("bad", !!bad);
      v[i.dataset.field] = bad ? null : amountOf(t);
    }
    if (v.country) out.push(v);
  }
  savedCountries = JSON.stringify(out);
  save("countryRules", out);
  showClientFilter();
  showCheck(lastCheck);
}
$("addCountry").addEventListener("click", () => countryRow({ country: "" }).querySelector("input").focus());
function showNewChat() {
  $("newChatMsg").textContent = newChatOn()
    ? `On: after ${settings.newChatAfter} bids in one chat, that chat is deleted and a new one starts with this message.`
    : settings.newChatAfter > 0 ? "Off until this message is filled in." : "Off (0 bids).";
}
function showMore(on) {
  $("more").hidden = !on;
  $("toggleMore").setAttribute("aria-expanded", String(on));
}
function save(key, value) {
  settings[key] = value;
  ext.storage.local.set({ [key]: value });
}

$("prompt").addEventListener("change", (e) => save("prompt", e.target.value));
$("review").addEventListener("change", (e) => save("review", e.target.checked));
$("clarify").addEventListener("change", (e) => { save("clarify", e.target.checked); showCheck(lastCheck); });
for (const id in UPGRADE_BOXES) $(id).addEventListener("change", (e) => save(id, e.target.checked));
for (const r of document.querySelectorAll("input[name='ai']")) r.addEventListener("change", (e) => { if (e.target.checked) save("ai", e.target.value); });
$("firstPrompt").addEventListener("input", (e) => { save("firstPrompt", e.target.value); showNewChat(); });
$("newChatAfter").addEventListener("change", (e) => {
  const n = Math.max(0, Math.min(500, parseInt(e.target.value, 10) || 0));
  e.target.value = n;
  save("newChatAfter", n);
  showNewChat();
});
for (const id of ["waitNoBids", "waitWithBids"]) {
  $(id).addEventListener("change", (e) => {
    const raw = String(e.target.value).trim(), v = Number(raw);
    // Empty or not a number of 0 or more: your saved time stays (shown again).
    if (raw === "" || !isFinite(v) || v < 0) { e.target.value = settings[id]; showTimeSum(); return; }
    const s = Math.min(600, Math.round(v));
    e.target.value = s;
    save(id, s);
    showCheck(lastCheck);
    showTimeSum();
  });
  // The line under them follows while you type.
  $(id).addEventListener("input", (e) => { const v = parseInt(e.target.value, 10); if (v >= 0 && v <= 600) { settings[id] = v; showTimeSum(); } });
}
// Auto bid's bid limit (Settings > Auto bid): 0 or empty = any number of bids.
$("autoMaxBids").addEventListener("change", (e) => {
  const raw = String(e.target.value).trim(), v = Number(raw);
  if (raw !== "" && (!isFinite(v) || v < 0)) { e.target.value = settings.autoMaxBids; return; }
  const n = Math.max(0, Math.min(100000, Math.round(v) || 0));
  e.target.value = n;
  save("autoMaxBids", n);
  log(n ? `Auto bid: only projects with fewer than ${n} bids` : "Auto bid: projects with any number of bids");
  showSkills();
  showCheck(lastCheck);
});

// ---------- auto bid: which projects fit (Settings > Auto bid) ----------

// The same skill however it is written: case, spacing and "&" do not matter, nor a
// ".js" ending or a generic word ("C# Programming" = "C#", "Node.js" = "Node",
// "Laravel Framework" = "Laravel"). Different skills stay different ("Java" /
// "JavaScript", "SQL" / "MySQL").
const SKILL_WORDS = /\b(programming|development|developer|framework|language)\b/g;
const normSkill = (s) => {
  const t = String(s).toLowerCase().replace(/&/g, " and ").replace(/\.js\b|\bjs\b(?=\s*$)/g, " ").replace(/[^a-z0-9#+.]+/g, " ");
  const short = t.replace(SKILL_WORDS, " ").replace(/\s+/g, " ").trim();
  return short || t.replace(/\s+/g, " ").trim();
};
const mySkills = () => [...new Set(String(settings.mySkills || "").split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean))];
// { ok, matched: [...], missing: [...], pct } for the project's skills against yours.
function skillFit(projectSkills) {
  const mine = new Set(mySkills().map(normSkill));
  const list = [...new Set((projectSkills || []).map((s) => String(s).trim()).filter(Boolean))];
  const matched = list.filter((s) => mine.has(normSkill(s)));
  const missing = list.filter((s) => !mine.has(normSkill(s)));
  const pct = list.length ? Math.round((matched.length * 100) / list.length) : 0;
  return { ok: list.length > 0 && pct >= settings.skillMatch, matched, missing, pct, total: list.length };
}
// Auto bid's budget filter (Settings > Auto bid): 0 or empty = any budget.
// (The Min $ box next to Skills is the same setting as the fixed one.)
for (const box of ["autoMinFixed", "autoMinHourly", "autoMinTop"]) {
  const id = box === "autoMinTop" ? "autoMinFixed" : box;
  $(box).addEventListener("change", (e) => {
    const raw = String(e.target.value).trim(), v = Number(raw);
    if (raw !== "" && (!isFinite(v) || v < 0)) { e.target.value = settings[id] || 0; return; }
    const n = Math.min(1000000, Math.round((Number(v) || 0) * 100) / 100);
    e.target.value = n;
    if (id === "autoMinFixed") { $("autoMinFixed").value = n; $("autoMinTop").value = n; }
    save(id, n);
    log(id === "autoMinFixed" ? (n ? `Auto bid: only fixed-price projects whose budget goes up to ${usd(n)} or more` : "Auto bid: fixed-price projects with any budget")
      : (n ? `Auto bid: only hourly projects whose rate goes up to ${usd(n)}/hr or more` : "Auto bid: hourly projects with any rate"));
    showSkills();
    showCheck(lastCheck);
  });
}
// Why auto bid leaves this project alone for its budget (Settings > Auto bid), or "". The
// top of the budget counts ("$30 – 250" reaches $250; "$50+" counts by its minimum), in USD
// (other currencies converted). A budget not shown or in a currency the box does not know
// never stops a bid.
function autoBudgetSkip(budgetText, formType) {
  const b = budgetText ? flParseBudget(budgetText) : null;
  const rate = b && b.min != null && FILTER_RATE[b.currency];
  if (!rate) return "";
  const hourly = formType ? formType === "hourly" : b.hourly;
  const need = Number(hourly ? settings.autoMinHourly : settings.autoMinFixed) || 0;
  if (need <= 0) return "";
  const top = (b.max != null ? b.max : b.min) * rate;
  if (top >= need) return "";
  const shown = String(budgetText).replace(/\s+/g, " ").trim();
  const about = b.currency === "USD" ? "" : ` (about ${usd(b.min * rate)}${b.max != null ? " – " + usd(b.max * rate) : "+"})`;
  const per = hourly ? "/hr" : "";
  return `the budget ${shown}${about} goes only up to under ${usd(need)}${per} (Settings > Auto bid)`;
}
function showSkills() {
  const n = mySkills().length;
  const most = (Number(settings.autoMaxBids) > 0 ? ` and it has fewer than ${settings.autoMaxBids} bids` : "") +
    (Number(settings.autoMinFixed) > 0 ? `, fixed budget up to ${usd(Number(settings.autoMinFixed))}+` : "") +
    (Number(settings.autoMinHourly) > 0 ? `, hourly up to ${usd(Number(settings.autoMinHourly))}/hr+` : "");
  $("autoMsg").textContent = n ? `${n} skill${n === 1 ? "" : "s"} in your list. Auto bid bids when at least ${settings.skillMatch} % of a project's skills are among them${most}.` :
    "Your list is empty: auto bid needs it to pick projects.";
}
$("mySkills").addEventListener("input", (e) => { save("mySkills", e.target.value); showSkills(); });
// The share of a project's skills that must be yours: set next to the Auto switch or in
// Settings > Auto bid (the same number). Saved as you type (1 to 100); the field is put
// right when you leave it.
const SKILL_MATCH_BOXES = ["skillMatch", "skillMatchTop"];
// Saved once typing pauses (v1.19.4): typing 100 must not save 1 and 10 on the way, which
// auto bid in any tab would use for a project that settles at that moment.
function afterTyping(fn, ms = 800) {
  let t = 0, last = null;
  const d = (...a) => { clearTimeout(t); last = a; TYPING.add(d); t = setTimeout(() => { TYPING.delete(d); last = null; fn(...a); }, ms); };
  d.now = (...a) => { clearTimeout(t); TYPING.delete(d); last = null; fn(...a); };
  // Typing not saved yet: saved now (a bid starting).
  d.flush = () => { if (!TYPING.has(d)) return; const a = last; clearTimeout(t); TYPING.delete(d); last = null; fn(...a); };
  return d;
}
var TYPING = new Set();
const flushTyping = () => { for (const d of [...TYPING]) d.flush(); };
const skillTyped = afterTyping((v, id) => { if (String(v) !== "") setSkillMatch(v, id, false); });
function setSkillMatch(value, from, tidy) {
  const typed = parseInt(value, 10);
  const n = Math.max(1, Math.min(100, isFinite(typed) ? typed : settings.skillMatch));
  if (isFinite(typed) && n !== settings.skillMatch) save("skillMatch", n);
  if (tidy && settings.skillMatch !== setSkillMatch.logged) {
    setSkillMatch.logged = settings.skillMatch;
    log(`Auto bid: at least ${settings.skillMatch} % of a project's skills must be yours`);
  }
  for (const id of SKILL_MATCH_BOXES) if (id !== from || tidy) $(id).value = settings.skillMatch;
  showSkills();
  showCheck(lastCheck);
}
for (const id of SKILL_MATCH_BOXES) {
  $(id).addEventListener("input", (e) => skillTyped(e.target.value, id));
  $(id).addEventListener("change", (e) => { skillTyped.now("", id); setSkillMatch(e.target.value, id, true); });
}
// Settings changed in the box of another tab (auto bid runs in every tab): taken over here
// at once, so all tabs bid by the same settings.
ext.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let shown = false;
  for (const k in changes) {
    if (!(k in settings) || k === "showMore") continue;
    settings[k] = changes[k].newValue;
    shown = true;
    const el = document.getElementById(k);
    if (!el || el === document.activeElement) continue;
    if (el.type === "checkbox") el.checked = !!settings[k];
    else if (el.tagName === "TEXTAREA" || el.type === "number" || el.type === "text") el.value = settings[k] == null ? "" : settings[k];
  }
  if ("autoMinFixed" in changes && $("autoMinTop") !== document.activeElement) $("autoMinTop").value = settings.autoMinFixed || 0;
  if ("skillMatch" in changes) for (const id of SKILL_MATCH_BOXES) if ($(id) !== document.activeElement) $(id).value = settings.skillMatch;
  // The tables are drawn again only for a change from another tab (this tab's own save
  // keeps a row you just added, or an amount marked red, as it is).
  const fromElsewhere = (k, mine) => k in changes && JSON.stringify(changes[k].newValue == null ? null : changes[k].newValue) !== mine;
  if (fromElsewhere("countryRules", savedCountries) && !$("countryTable").contains(document.activeElement)) renderCountries();
  if (fromElsewhere("rules", savedRules) && !$("pricesBox").contains(document.activeElement)) renderRules();
  if ("ai" in changes) for (const r of document.querySelectorAll("input[name='ai']")) r.checked = r.value === (AIS[settings.ai] ? settings.ai : "chatgpt");
  if ("autoSeen" in changes) mergeSeen(changes.autoSeen.newValue);
  if (shown) { showSkills(); showNewChat(); showClientFilter(); showTimeSum(); if (typeof lastCheck !== "undefined") showCheck(lastCheck); }
});
$("addSkills").addEventListener("click", async () => {
  try {
    await ping({ id: myTabId, title: "Freelancer" }, "content/freelancer.js", "fl:ping");
    const r = await call(myTabId, { type: "fl:skills" }, 5000);
    const have = new Set(mySkills().map(normSkill));
    const add = (r.skills || []).filter((s) => !have.has(normSkill(s)));
    if (!(r.skills || []).length) { $("autoMsg").textContent = "No skill tags found on this page (open a project's Details)."; return; }
    const list = mySkills().concat(add);
    $("mySkills").value = list.join("\n");
    save("mySkills", $("mySkills").value);
    showSkills();
    $("autoMsg").textContent = add.length ? `Added: ${add.join(", ")}. ` + $("autoMsg").textContent : "All of this project's skills are in your list already.";
  } catch (e) {
    $("autoMsg").textContent = "Could not read the skills: " + e.message;
  }
});

// ---------- Prices (the tier table pricing.js uses) ----------

const RULE_FIELDS = ["from", "to", "price", "period"];
const rules = () => flCleanRules(settings.rules);

function ruleRow(type, r) {
  const tr = document.createElement("tr");
  for (const f of RULE_FIELDS) {
    const td = document.createElement("td");
    const input = document.createElement("input");
    input.type = "number";
    input.min = "0";
    input.step = "any";
    input.dataset.field = f;
    input.value = r[f] == null || r[f] === Infinity ? "" : r[f];
    if (f === "to") input.placeholder = "no limit";
    input.addEventListener("input", saveRules);
    td.append(input);
    tr.append(td);
  }
  const td = document.createElement("td");
  const del = document.createElement("button");
  del.textContent = "x";
  del.title = "Remove this tier";
  del.addEventListener("click", () => { tr.remove(); saveRules(); });
  td.append(del);
  tr.append(td);
  $(type === "fixed" ? "rulesFixed" : "rulesHourly").tBodies[0].append(tr);
  return tr;
}

function renderRules() {
  const table = rules();
  for (const type of ["fixed", "hourly"]) {
    $(type === "fixed" ? "rulesFixed" : "rulesHourly").tBodies[0].textContent = "";
    for (const r of table[type]) ruleRow(type, r);
  }
  $("rulesMsg").textContent = settings.rules ? "Your prices are in use." : "Built-in prices are in use.";
  $("rulesMsg").className = "small";
}

// Reads both tables; rows with a problem are marked and not saved (the others are).
function saveRules() {
  const out = {};
  let bad = 0;
  for (const type of ["fixed", "hourly"]) {
    out[type] = [];
    for (const tr of $(type === "fixed" ? "rulesFixed" : "rulesHourly").tBodies[0].rows) {
      const v = {};
      tr.querySelectorAll("input").forEach((i) => { v[i.dataset.field] = i.value.trim() === "" ? null : Number(i.value); });
      const ok = v.from != null && v.from >= 0 && (v.to == null || v.to > v.from) && v.price > 0 && v.period > 0;
      tr.querySelectorAll("input").forEach((i) => i.classList.toggle("bad", !ok));
      if (ok) out[type].push(v); else bad++;
    }
    if (!out[type].length) { bad++; out[type] = null; }
  }
  // A table with no good row keeps the built-in tiers for that type.
  const saved = { fixed: out.fixed || FL_RULES.fixed.map(toStored), hourly: out.hourly || FL_RULES.hourly.map(toStored) };
  savedRules = JSON.stringify(saved);
  save("rules", saved);
  $("rulesMsg").textContent = bad ? "Rows marked red are not used: \"from\" must be below \"to\", bid and days/hours above 0." : "Saved. Your prices are in use.";
  $("rulesMsg").className = bad ? "small err" : "small";
}
const toStored = (r) => ({ from: r.from, to: r.to === Infinity ? null : r.to, price: r.price, period: r.period });

$("addFixed").addEventListener("click", () => ruleRow("fixed", { from: "", to: "", price: "", period: "" }).querySelector("input").focus());
$("addHourly").addEventListener("click", () => ruleRow("hourly", { from: "", to: "", price: "", period: "" }).querySelector("input").focus());
$("resetRules").addEventListener("click", () => { savedRules = "null"; save("rules", null); renderRules(); });

// ---------- notices: things that stop a bid, shown before Start ----------

// kind (from freelancer.js blocker()) -> short label for the box, red or yellow.
const NOTICE = {
  already: { label: "Already bid", level: "warn" },
  verified: { label: "Verified only", level: "err" },
  preferred: { label: "Preferred only", level: "err" },
  restricted: { label: "Bidding restricted", level: "err" },
  sign: { label: "Sign agreement first", level: "err" },
  nobids: { label: "No bids left", level: "err" },
  noform: { label: "No bid form", level: "warn" },
  nda: { label: "NDA to sign", level: "warn" },
};
const NO_FORM_TEXT = "Freelancer shows no bid form on this project: you have probably bid on it already (your bid is in the bid list), or bidding is closed.";
const NDA_TEXT = "Freelancer takes a bid on this project only after you sign its Non-Disclosure Agreement. Start writes and fills the bid, opens the NDA in a new tab and waits: sign it, then click Place Bid yourself (or press Continue).";
// The Freelancer page the box's frame is on, for the messages to box.js (size, notice).
// Firefox before 148 has no location.ancestorOrigins: then any (only box.js listens, and it
// checks they come from this frame).
const BOX_ORIGIN = (location.ancestorOrigins && location.ancestorOrigins[0]) || "*";
function noticeText(b) {
  if (b.kind === "already") return "You already bid on this project.";
  if (b.kind === "noform") return NO_FORM_TEXT;
  if (b.kind === "nda") return NDA_TEXT;
  if (b.kind === "preferred") return "Only Preferred Freelancers can bid on this project.";
  if (b.kind === "verified") {
    const limit = (b.message.match(/projects\s+(.+?)\s+and over/i) || [])[1];
    return "You must be Verified by Freelancer to bid on this project" + (limit ? " (" + limit + " and over)" : "") + ".";
  }
  return b.message;
}
function showNotice(b) {
  const el = $("notice");
  // A notice of the client filter brings its own label (yellow: your choice, not Freelancer's).
  const n = b && (NOTICE[b.kind] || (b.kind === "client" ? { label: b.label, level: "warn" } : { label: "Can't bid", level: "err" }));
  // A short message from a copy button stays until it times out (see showToast).
  if (!n && el.dataset.toast === "1") {
    parent.postMessage({ flbidNotice: null }, BOX_ORIGIN);
    return;
  }
  el.dataset.toast = "";
  el.hidden = !n;
  if (n) {
    el.textContent = n.label;
    el.className = n.level;
    el.title = noticeText(b);
  }
  // The box's top bar shows it too, in the same colour.
  parent.postMessage({ flbidNotice: n ? { label: n.label, level: n.level, text: noticeText(b) } : null }, BOX_ORIGIN);
}

// Seconds after Start for the Place Bid click, by the project's bid count
// (unknown count: the longer, no-bids wait).
const bidWait = (bids) => (bids == null ? Math.max(Number(settings.waitNoBids) || 0, Number(settings.waitWithBids) || 0)
  : bids > 0 ? settings.waitWithBids : settings.waitNoBids);

// New or not (v1.19.7, the user, 2026-11-23: "already bided project means the project is
// already bided by the other freelancers, so that is not new project, so there is no need to
// wait time"): Freelancer shows "Average bid" next to the bid count once other freelancers
// have bid; a new project shows the count alone ("Bids 0", even "Bids 42"). So the Place Bid
// time goes by "Average bid": shown -> "Already has bids", not shown -> "No bids yet". (The
// count alone sent "Bids 42" new projects to the "Already has bids" 0 s, and Freelancer
// refused them as "bidding too fast".) Your times exactly, no limit of the box's own (the
// built-in 25 s of v1.19.6 is gone again). aged: "Average bid" shown (null: not known).
const ageOf = (r) => (r && r.avg != null ? !!r.avg : null);
const ageBids = (aged) => (aged == null ? null : aged ? 1 : 0);
// Seconds after Start for the Place Bid click (aged: see ageOf).
const placeBidAt = (aged) => bidWait(ageBids(aged));
// Settings > Place Bid timing: what the times give, in one line.
function showTimeSum() {
  const el = $("timeSum");
  if (!el) return;
  const none = placeBidAt(false), some = placeBidAt(true);
  el.textContent = none === some ? `Place Bid: one click, ${none} s after Start, on every project.`
    : `Place Bid: one click, ${none} s after Start on a new project (no "Average bid"), ${some} s when it shows "Average bid" (others bid on it).`;
}

let lastCheck = null;
// "No bid form" only once the project page has shown no form for 3 s, so a page
// that is still loading does not flash it.
let noForm = { url: null, since: null };
// The kind of page the box is on (fl:check): project pages get Start and the project
// copy buttons, chat pages the chat copy buttons.
let pageKind = "project";
function showPage(kind) {
  if (!kind || kind === pageKind) return;
  pageKind = kind;
  document.body.classList.remove("page-project", "page-messages", "page-other");
  document.body.classList.add("page-" + kind);
}
function showCheck(r) {
  if (!r) return;
  lastCheck = r;
  showPage(r.page);
  if (r.page && r.page !== "project") {
    showNotice(null);
    $("info").textContent = "";
    return;
  }
  if (r.url !== noForm.url) noForm = { url: r.url, since: null };
  // A "you cannot bid" text next to a bid form you can use does not stop a bid (see
  // blocker() in freelancer.js).
  const blocked = r.blocker && !r.blocker.formShown ? r.blocker : null;
  if (r.loaded && r.hasForm === false && !blocked) noForm.since = noForm.since || Date.now();
  else noForm.since = null;
  const missing = noForm.since && Date.now() - noForm.since >= 3000;
  const cb = clientBlock(r.client, r.budget);
  const stop = blocked || (missing ? { kind: "noform", message: NO_FORM_TEXT } : null) || (cb ? Object.assign({ kind: "client" }, cb) : null);
  showNotice(stop || (r.nda ? { kind: "nda" } : null));
  // The time is counted from the Start click (it includes ChatGPT and filling).
  const when = stop || r.bids == null ? "" : r.nda ? `Bids: ${r.bids}, Place Bid: you, after signing the NDA` :
    `Bids: ${r.bids}` + (r.avg === false && r.bids > 0 ? " (new: no Average bid)" : "") + `, Place Bid at ${placeBidAt(ageOf(r))} s`;
  // The clarification question, when it cannot go up: said before Start.
  const board = stop ? "" : !settings.clarify ? "Clarification question: off (Settings)" :
    r.board === "locked" ? "Clarification board: only Verified users can post" : "";
  // How many of the project's skills are in your list (what auto bid goes by).
  let fit = "";
  if (r.skills && r.skills.length && mySkills().length) {
    const f = skillFit(r.skills);
    fit = `Skills: ${f.matched.length} of ${f.total} yours (${f.pct} %` + (f.ok ? ")" : `, ${settings.skillMatch} % needed)`);
  }
  // Auto on, and the project has too many bids for it (Settings > Auto bid).
  const most = !stop && $("auto").checked ? tooManyBids(r.bids) : null;
  if (most) fit = [fit, `Auto bid: skipped, ${most}+ bids`].filter(Boolean).join(" · ");
  const low = !stop && !most && $("auto").checked ? autoBudgetSkip(r.budget, r.formType) : "";
  if (low) fit = [fit, "Auto bid: skipped, budget too low"].filter(Boolean).join(" · ");
  // The client answered a question of yours here that you have not replied to.
  const answers = r.answers > 0 ? `The client answered your question${r.answers > 1 ? "s (" + r.answers + ")" : ""}: Reply to client` : "";
  $("info").textContent = [answers, when, board, fit].filter(Boolean).join(" · ");
  $("info").title = "Place Bid is clicked this many seconds after Start, counted from the Start click; reading the project, the AI chat and filling happen within that time. If they take longer, it clicks right away.";
}
// While idle, look at the page every few seconds (Freelancer changes pages without
// reloading, and the bid count arrives after the page). One look at a time.
let idleBusy = false;
async function idleCheck() {
  if (running || myTabId == null || idleBusy) return;
  idleBusy = true;
  try {
    const ask = () => quick(ext.tabs.sendMessage(myTabId, { type: "fl:check" }), 5000);
    let r = await ask();
    if (!r || r.build !== SCRIPT_BUILD) {
      await load(myTabId, "content/freelancer.js", "fl", r);
      r = await ask();
    }
    if (r && r.ok && !running) showCheck(r);
    await warmChatGPT();
  } finally {
    idleBusy = false;
  }
}
// Load the ChatGPT script into the chat tab ahead of time, so Start goes straight
// to typing the prompt. Quiet: any problem shows up when Start runs.
async function warmChatGPT() {
  try {
    // Only a tab that is open: the idle look never opens one (nor the sites page).
    const { gpt } = await findTabs(false);
    if (!gpt) return;
    const r = await quick(ext.tabs.sendMessage(gpt.id, { type: "cgpt:ping" }), 3000);
    if (!r || r.build !== SCRIPT_BUILD) await load(gpt.id, "content/chatgpt.js", "cgpt", r);
  } catch (e) { /* no AI chat open yet */ }
}
// A message that may never be answered: its reply, or null after ms (or on an error).
function quick(promise, ms) {
  let timer;
  return Promise.race([promise.catch(() => null), new Promise((r) => { timer = setTimeout(() => r(null), ms); })])
    .finally(() => clearTimeout(timer));
}
// Injects a content script; an older copy that answered (r) is retired first, so it
// stops listening and only the current file answers.
async function load(tabId, file, prefix, r) {
  if (r) await quick(ext.tabs.sendMessage(tabId, { type: prefix + ":retire" }), 2000);
  await ext.scripting.executeScript({ target: { tabId }, files: [file] }).catch(() => {});
}
$("resetPrompt").addEventListener("click", () => { $("prompt").value = DEFAULT_PROMPT; save("prompt", DEFAULT_PROMPT); });

// Not while a copy button is at work (it may be switching the page's tab).
$("start").addEventListener("click", () => { if (!running && !copying) run(); });
for (const id in START_UPGRADES) $(id).addEventListener("click", () => { if (!running && !copying) run(START_UPGRADES[id]); });
// Strong Bid: Start without your client filter (country, budget, payment, deposit).
$("strongBid").addEventListener("click", () => { if (!running && !copying) run(null, { strong: true }); });
$("stop").addEventListener("click", async () => {
  if (!running) { if (holdWait) holdWait("stop"); return; }
  stopRequested = true;
  setStatus("Stopping...");
  if (continueWait) continueWait.reject(new Error("Stopped"));
  const gpt = gptTabBusy;
  // Ends any wait for a page at once (except Post and Place Bid, whose result is
  // waited for: a click that happened cannot be undone, and the log must say so).
  if (stopper) stopper.reject(new Error("Stopped"));
  if (flTabPlacing) await quick(ext.tabs.sendMessage(flTabPlacing, { type: "fl:cancelBid" }), 2000);
  if (gpt) await quick(ext.tabs.sendMessage(gpt, { type: "cgpt:abort", from: myTabId }), 2000);
});
$("continue").addEventListener("click", () => { if (continueWait) continueWait.resolve(); });
$("toggleMore").addEventListener("click", () => { const on = $("more").hidden; showMore(on); save("showMore", on); });
// Chrome: its shortcuts page. Firefox: its own Manage Extension Shortcuts page (an
// extension may not open about:addons itself).
$("setShortcut").addEventListener("click", async () => {
  try {
    if (ext.commands.openShortcutSettings) await ext.commands.openShortcutSettings();
    else await ext.tabs.create({ url: "chrome://extensions/shortcuts" });
  } catch (e) {
    setStatus("Change the shortcut in the browser: Firefox: about:addons > the gear button > Manage Extension Shortcuts; Chrome: chrome://extensions/shortcuts");
  }
});

// ---------- keyboard shortcut ----------
// background.js picks the Freelancer tab and sends "panel:start" with its id; only
// that tab's panel answers. If none answers (the box was not loaded yet), it leaves
// a pendingStart note in session storage that the panel reads on load.
// The shortcut works like the main button: Start, or Continue while paused for review.

function shortcutPressed() {
  if (continueWait) continueWait.resolve();
  else if (!running && !copying) run();
}
async function takePendingStart(p) {
  if (!p || Date.now() - p.at > 10000 || p.tabId !== myTabId) return;
  await ext.storage.session.remove("pendingStart");
  shortcutPressed();
}
ext.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!msg || msg.type !== "panel:start" || msg.tabId !== myTabId) return;
  reply({ ok: true });
  shortcutPressed();
});
ext.storage.session.onChanged.addListener((changes) => {
  if (changes.pendingStart) takePendingStart(changes.pendingStart.newValue);
});
async function showShortcut() {
  const cmd = (await ext.commands.getAll()).find((c) => c.name === "start-bid");
  const key = cmd && cmd.shortcut;
  $("startKey").textContent = key || "";
  $("shortcut").textContent = key || "not set";
}
// The shortcut may have been changed in the browser's shortcuts page meanwhile.
window.addEventListener("focus", showShortcut);
// Live status from the ChatGPT page while it is answering (every second), with the
// time since the prompt was sent, so a long wait never looks like a stop.
ext.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "cgpt:progress" || !gptTabBusy || !gptStep) return;
  if (sender && sender.tab && sender.tab.id !== gptTabBusy) return;
  setStatus(`${gptStep.label}: ${msg.text} (${Math.round((Date.now() - gptStep.at) / 1000)} s)`);
  if (msg.diag) log(AI() + " page details:\n" + msg.diag, "warn");
});
$("copyLog").addEventListener("click", async () => {
  const lines = [...$("log").children].reverse().map((li) => li.textContent);
  await navigator.clipboard.writeText(lines.join("\n"));
  $("copyLog").textContent = "Copied";
  setTimeout(() => { $("copyLog").textContent = "Copy log"; }, 1500);
});

// ---------- tab helpers ----------

function checkStop() { if (stopRequested) throw new Error("Stopped"); }

// Pings the tab's content script, injecting it first if needed (or replacing a copy
// with another build, left from before an update). If the page still holds an old
// copy that cannot be replaced, the tab is reloaded once. The reply says whether the
// page is visible (in split view both panes are).
async function ping(tab, file, type) {
  const prefix = type.split(":")[0];
  const hello = async () => { const r = await quick(ext.tabs.sendMessage(tab.id, { type }), 5000); return r && r.ok ? r : null; };
  const current = (r) => r && r.build === SCRIPT_BUILD;
  let r = await hello();
  if (current(r)) return r;
  await load(tab.id, file, prefix, r);
  if (current(r = await hello())) return r;
  // Reloading our own tab would end this run (the panel lives on that page).
  if (tab.id === myTabId) throw new Error("Reload this Freelancer page (F5), then press Start again.");
  log("Reloading the tab \"" + tab.title + "\" to load the updated extension", "warn");
  await ext.tabs.reload(tab.id);
  await sleep(1000);
  await waitTabLoaded(tab.id);
  await load(tab.id, file, prefix, null);
  if (current(r = await hello())) return r;
  throw new Error("Could not connect to the tab \"" + tab.title + "\". Reload it and press Start again.");
}

// One step in a tab's content script. Each step has a time limit, so a page that
// never answers cannot leave the run hanging, and Stop ends the wait at once
// (unless stoppable is false: Post and Place Bid report what really happened).
async function call(tabId, msg, ms, stoppable = true) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The page did not finish "${msg.type}" in ${Math.round(ms / 1000)} s. Reload the tab and try again.`)), ms);
  });
  try {
    const r = await Promise.race([ext.tabs.sendMessage(tabId, msg), late, stoppable && stopper ? stopper.promise : late]);
    if (!r) throw new Error("No answer from the page. Reload the tab and try again.");
    if (!r.ok) {
      if (r.diag) log("Page details:\n" + r.diag, "warn");
      // page: the page's own error (it answered); deleted: a new ChatGPT chat failed after
      // the old chat was deleted.
      throw Object.assign(new Error(r.error || "Step failed"), { page: true }, r.deleted ? { deleted: true } : {});
    }
    return r;
  } finally {
    clearTimeout(timer);
  }
}
function newStopper() {
  let reject;
  const promise = new Promise((_, r) => { reject = r; });
  promise.catch(() => {});
  return { promise, reject };
}

async function focusTab(tab) {
  await ext.tabs.update(tab.id, { active: true });
  await ext.windows.update(tab.windowId, { focused: true });
}

async function waitTabLoaded(tabId) {
  for (const t0 = Date.now(); Date.now() - t0 < 30000; await sleep(300)) {
    const t = await ext.tabs.get(tabId);
    if (t.status === "complete") return t;
  }
  throw new Error("The tab did not finish loading");
}

// The Freelancer tab is the one this box is on. The chat of the chosen AI (ChatGPT or
// DeepSeek): with Chrome split view the two panes share a splitViewId, and that pane is
// used even as a new, empty chat (no chat address yet); otherwise (also in Firefox) the
// most recently used chat of that site in this window wins. Chats in other windows are
// the last resort.
// open: false for the idle look (gpt null when no tab of the site is open: nothing opened).
async function findTabs(open = true) {
  if (myTabId == null) throw new Error("Reload this Freelancer page (F5), then press Start again.");
  const fl = await ext.tabs.get(myTabId);
  if (!FL_PROJECT.test(fl.url || "")) throw new Error("Open a Freelancer project page in this tab, then press Start");
  return { fl, gpt: await aiTabFor(fl, false, open) };
}
// The AI chat tab for Freelancer tab fl (see findTabs). No chat of the site open: one of
// its other pages (its home page or a ChatGPT project's page: a new, empty chat), in this
// window first; none at all: a new chat in a new tab next to the Freelancer tab, in the
// place of your last bid chat (its ChatGPT project or GPT), behind the Freelancer page (the
// user, 2026-11-12: "if there is no chat session, at that time, create a new session"; it
// gets your bid strategy first, see startEmpty). fresh: that new tab at once (the tab the
// run used was closed). open: false = only look (null when none is open), never open a
// tab: the box's idle look every few seconds must not open one (only Start does).
async function aiTabFor(fl, fresh = false, open = true) {
  const site = ai();
  if (!fresh) {
    const win = await ext.tabs.query({ windowId: fl.windowId });
    const none = ext.tabs.SPLIT_VIEW_ID_NONE !== undefined ? ext.tabs.SPLIT_VIEW_ID_NONE : -1;
    const split = fl.splitViewId != null && fl.splitViewId !== none
      ? win.filter((t) => t.splitViewId === fl.splitViewId && t.id !== fl.id) : [];
    const recent = (list) => [...list].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    const all = await ext.tabs.query({ url: site.tabs });
    const mine = (t) => t && t.id !== fl.id;
    const gpt = split.find((t) => site.page.test(t.url || "")) ||
      [...recent(win), ...recent(all)].find((t) => mine(t) && site.chat.test(t.url || "")) ||
      [...recent(win), ...recent(all)].find((t) => mine(t) && site.page.test(t.url || ""));
    if (gpt) return gpt;
  }
  if (!open) return null;
  // Without the site (Firefox lets you switch an extension's sites off) its tabs' addresses
  // are hidden from the extension, so the chat is not found: a page asks you for it.
  let allowed = true;
  try { allowed = await ext.permissions.contains({ origins: [site.tabs] }); } catch (e) { /* cannot tell: go on */ }
  if (!allowed) {
    await ext.tabs.create({ url: ext.runtime.getURL("grant.html") }).catch(() => {});
    throw new Error("The browser does not let FL Bid Assistant use " + site.origin.replace(/^https:\/\//, "") + ": press Allow in the tab that just opened, then press Start again");
  }
  const { lastChat } = await ext.storage.local.get({ lastChat: null });
  const home = homePath(lastChat && lastChat.ai === settings.ai ? lastChat.path : "/");
  log(`No ${AI()} chat is open: opening a new ${AI()} chat in a new tab (${site.origin.replace(/^https:\/\//, "")}${home === "/" ? "" : home})`, "warn");
  const created = await ext.tabs.create({ url: site.origin + home, windowId: fl.windowId, index: fl.index + 1, active: false });
  await sleep(1000);
  await waitTabLoaded(created.id);
  return await ext.tabs.get(created.id);
}

// ---------- ChatGPT prompt and reply ----------

// The marker lines in any style the page reader accepts (content/chatgpt.js markerWord:
// "[PROPOSAL]", "\[\[PROPOSAL\]\]", "**PROPOSAL**", "Proposal:", "【END】", ...; same rules).
const MARK_DECOR = /[\s\\[\]【】〔〕〖〗「」『』<>《》〈〉{}()*#_=~`'"“”‘’:：.,;!|•·$–—-]+/g;
const MARK_BRACKET = /[\\[\]【】〔〕〖〗「」『』<>《》〈〉{}$]/;
function markerWord(line) {
  if (!line || line.length > 120) return null;
  const core = line.normalize("NFKC").replace(MARK_DECOR, "").toUpperCase();
  const m = core.match(/^(?:(PROPOSAL)+|(QUESTIONS?)+|(END)+)$/);
  if (!m) return null;
  return { word: m[1] ? "PROPOSAL" : m[2] ? "QUESTIONS" : "END", strong: MARK_BRACKET.test(line) };
}
// Bracket-style marker lines ("[PROPOSAL]", "\[QUESTIONS\]") as [[PROPOSAL]] / [[QUESTIONS]]
// / [[END]] (the page reader does this already; this is for any text that did not pass it).
const DECOR_ONLY = /^[\s\\[\]【】〔〕〖〗「」『』<>《》〈〉{}()$*#_=~`]+$/;
function canonMarkers(t) {
  const out = [];
  let prev = "";
  for (const line of String(t || "").split("\n")) {
    const f = markerWord(line);
    if (f && f.strong) {
      if (prev !== f.word) out.push("[[" + f.word + "]]");
      prev = f.word;
      continue;
    }
    if (prev && DECOR_ONLY.test(line)) continue;
    if (line.trim()) prev = "";
    out.push(line);
  }
  return out.join("\n");
}
// Literal markers would look like an answer on the page: in the user's own
// instructions and in the project text (a client could write anything there). So would a
// line the reader takes as a marker in another style ("Questions:", "[PROPOSAL]"): the
// word gets " section" after it ("Questions section:").
const noMarkers = (s) => String(s).replace(/\[\[\s*(PROPOSAL|QUESTIONS|END)\s*\]\]/gi, "$1 marker")
  .split("\n").map((l) => (markerWord(l) ? l.replace(/(proposal|questions?|end)(?![\s\S]*(proposal|questions?|end))/i, "$1 section") : l)).join("\n");

// The project's name from its address ("wordpress-college-site"), not the link itself:
// ChatGPT would search the web for a link before answering.
const projectSlug = (url) => (url || "").replace(/[?#].*$/, "").replace(/\/details\/?$/, "").split("/").filter(Boolean).pop() || "";
// post: see answerFormat; none when the box posts no clarification question.
const defaultPost = () => (settings.clarify ? "with" : "none");
function buildPrompt(projectText, url, ref, minChars, post = defaultPost()) {
  const tpl = noMarkers(settings.prompt || DEFAULT_PROMPT);
  const project = noMarkers(projectText);
  // A function, so "$&" or "$'" in the project text is not read as a replace pattern.
  const body = tpl.includes("{{PROJECT}}") ? tpl.replace("{{PROJECT}}", () => project) : tpl + "\n\n" + project;
  // The first line carries a unique ref so the panel can find this exact message
  // in the chat even if ChatGPT collapses a long prompt.
  return `Freelancer project ${projectSlug(url)} (ref:${ref})\n\n${body}\n\n${answerFormat(minChars || MIN_PROPOSAL, post)}`;
}
// Follow-up in the same chat when the proposal is over Freelancer's limit: the proposal
// only (the clarification post of the first answer is kept).
function buildShorten(url, ref, length, minChars) {
  return `Freelancer project ${projectSlug(url)} (ref:${ref})\n\n` +
    `Your proposal above is ${length} characters, but Freelancer accepts at most ${MAX_PROPOSAL}. ` +
    `Please shorten it to under 1300 characters: the same message and tone, just shorter.\n\n` +
    answerFormat(minChars || MIN_PROPOSAL, "none");
}

// Follow-up in the same chat when the answer has no clarification board post although one
// was asked for (ChatGPT wrote "none", or nothing after its QUESTIONS line): the post only.
function buildQuestionOnly(url, ref) {
  return `Freelancer project ${projectSlug(url)} (ref:${ref})\n\n` +
    "Your answer above has no clarification board post. Now write only the clarification board post for this project: " +
    "real questions about the client's requirements, at most 3, no greeting, no self-promotion, no links or contact details.\n\n" +
    `${FORMAT_HEAD}\nUse three marker lines, each one word inside double square brackets: PROPOSAL on the first line followed by a line with only the word none, ` +
    `QUESTIONS on the line before the clarification board post, and END on the last line.\n${MARKER_LOOK}\n${PROMPT_END}`;
}

// Follow-up in the same chat when the answer is there but the box cannot read it (no marker
// lines it knows, or no END line: a bid style in the chat with its own layout): the same
// bid once more, in the answer format.
function buildReformat(url, ref, minChars, post = defaultPost()) {
  return `Freelancer project ${projectSlug(url)} (ref:${ref})\n\n` +
    "A tool reads your answer above, and it could not find the marker lines in it. Write the same proposal" +
    (post === "with" ? " and clarification board post" : "") + " again in the answer format below. Keep the words of the proposal as they are.\n\n" +
    answerFormat(minChars || MIN_PROPOSAL, post);
}
// The answer is there but not in a form the box can read (see buildReformat).
const FORMAT_ERROR = /did not answer in the \[\[PROPOSAL\]\] format|stopped before its \[\[END\]\] line|has no \[\[END\]\] line/i;

// partial: the answer was taken at its QUESTIONS line (the proposal is complete, the
// clarification post still being written), so only the proposal is read from it.
// A post of just "none" is no post.
function parseReply(text, partial = false) {
  text = canonMarkers(text);
  const starts = [...text.matchAll(/\[\[\s*PROPOSAL\s*\]\]/gi)];
  if (!starts.length) throw new Error(AI() + " did not answer in the [[PROPOSAL]] format. Its reply starts: " + text.slice(0, 160));
  const s = starts[starts.length - 1];
  const body = text.slice(s.index + s[0].length);
  const qm = body.match(/\[\[\s*QUESTIONS\s*\]\]/i);
  const em = body.match(/\[\[\s*END\s*\]\]/i);
  const qi = qm ? qm.index : -1;
  const ei = em ? em.index : -1;
  // A half answer is never used: it once put ChatGPT's own screen text into a bid.
  if (ei < 0 && !(partial && qi >= 0)) throw new Error(AI() + "'s answer has no [[END]] line (it was cut short), so it was not used. Press Start to try again.");
  const proposal = body.slice(0, qi >= 0 && (ei < 0 || qi < ei) ? qi : ei).trim();
  const post = qi >= 0 && qi < ei ? body.slice(qi + qm[0].length, ei).trim() : "";
  const questions = /^none\.?$/i.test(post) ? "" : post;
  const junk = (proposal + "\n" + questions).match(CHATGPT_SCREEN_TEXT);
  if (junk) throw new Error("The answer contains " + AI() + "'s screen text (\"" + junk[0].trim() + "\"), so it was not used. Press Start to try again.");
  return { proposal, questions };
}
const CHATGPT_SCREEN_TEXT = /you['’]re using the free version of chatgpt|chatgpt can make mistakes|ai-generated, for reference only|^\s*(latest response|response complete|try plus free)\s*$/im;
// Freelancer refuses a proposal with an email address in it.
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

// What Freelancer would refuse in the proposal, before anything is filled.
function checkBid(bid, minChars) {
  const n = bid.proposal.length;
  if (n < minChars) throw new Error(`${AI()}'s proposal is ${n} characters; Freelancer needs at least ${minChars}. Nothing was filled.`);
  if (n > MAX_PROPOSAL) throw new Error(`${AI()}'s proposal is ${n} characters; Freelancer accepts at most ${MAX_PROPOSAL}. Nothing was filled.`);
  if (EMAIL.test(bid.proposal)) throw new Error(AI() + "'s proposal contains an email address, which Freelancer does not accept. Nothing was filled.");
}

// The content script gives up after 6 minutes; this limit only catches a page that never answers.
// The page may first wait 30 s for an earlier answer and 15 s for its message box.
const GPT_LIMIT = 450000;
// label: the status line's step while ChatGPT writes. until "questions": the answer
// comes back as soon as its proposal is written (reply.partial, see restOfAnswer).
async function askChatGPT(gptTab, prompt, marker, label, until = "") {
  gptTabBusy = gptTab.id;
  gptStep = label ? { label, at: Date.now() } : null;
  try {
    return await call(gptTab.id, { type: "cgpt:ask", prompt, marker, promptEnd: PROMPT_END, until, from: myTabId }, GPT_LIMIT);
  } catch (e) {
    // The ChatGPT page reloaded after the prompt went out: pick the answer up there.
    if (!/message channel closed|message port closed/i.test(e.message || "")) throw e;
    log(AI() + " page reloaded, waiting for the answer there", "warn");
    await sleep(1500);
    checkStop();
    await waitTabLoaded(gptTab.id);
    await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
    return await call(gptTab.id, { type: "cgpt:wait", marker, promptEnd: PROMPT_END, until, from: myTabId }, GPT_LIMIT);
  } finally {
    gptTabBusy = null;
    gptStep = null;
  }
}
// The answer is there but the box cannot read it (FORMAT_ERROR: another bid style in the
// chat, its own layout): the same bid asked for once more in the same chat, in the format
// (buildReformat). No chat is deleted for that. { ref, marker, reply, bid }; an error of
// this second answer goes on like the first one's (a new chat, see run).
async function askReformat(gptTab, url, minChars, label, until, why) {
  log(`${AI()}'s answer is not in the format the box reads (${why}): asking ${AI()} to write it again in the format, in the same chat`, "warn");
  setStatus(`${label}: asking for the bid again in the box's format...`);
  const ref = Date.now().toString(36);
  const marker = "ref:" + ref;
  const reply = await askChatGPT(gptTab, buildReformat(url, ref, minChars), marker, label + " (format)", until);
  const bid = parseReply(reply.text, reply.partial);
  log(`${AI()} wrote the bid again in the format`, "ok");
  return { ref, marker, reply, bid };
}
// The whole answer of a prompt whose proposal came back early: ChatGPT goes on with the
// clarification post in that same answer, which is read on in the chat (no new message).
async function restOfAnswer(gptTab, marker) {
  gptTabBusy = gptTab.id;
  try {
    return await call(gptTab.id, { type: "cgpt:wait", marker, promptEnd: PROMPT_END, from: myTabId }, GPT_LIMIT);
  } finally {
    gptTabBusy = null;
  }
}

// The clarification post ChatGPT left out, asked for once in the same chat ("" if it still
// writes none or its answer cannot be read). A ChatGPT tab that is not on screen is
// brought to the front for it (a tab in the background may not show what ChatGPT
// writes) and the Freelancer tab back after.
async function askQuestion(gptTab, flTab, onScreen, url, label) {
  log(`${AI()}'s answer has no clarification question: asking ${AI()} for it`, "warn");
  if (!onScreen) await focusTab(gptTab);
  try {
    const ref = Date.now().toString(36);
    const r = await askChatGPT(gptTab, buildQuestionOnly(url, ref), "ref:" + ref, label);
    return parseReply(r.text).questions;
  } catch (e) {
    if (e.message === "Stopped") throw e;
    if (CHAT_FULL.test(e.message)) chatFullAt = Date.now();
    else await markFailed(gptTab, e.message).catch(() => {});
    log(`${AI()} did not write the clarification question: ` + e.message, "warn");
    return "";
  } finally {
    if (!onScreen) { try { await focusTab(flTab); } catch (err) {} }
  }
}

// A step in the ChatGPT page that may take as long as an answer (Stop ends it).
async function chatCall(gptTab, msg, label) {
  gptTabBusy = gptTab.id;
  gptStep = { label, at: Date.now() };
  try {
    return await call(gptTab.id, Object.assign({ from: myTabId }, msg), GPT_LIMIT);
  } finally {
    gptTabBusy = null;
    gptStep = null;
  }
}
// Deletes the bid chat at path (the chat the last bid went to; it must hold the box's
// bid prompts), opens a new chat in the same place (its ChatGPT project or GPT, else the
// site's home) and sends your first message there. If the page has no link to the new
// chat, the tab loads its address. An error with deleted set: the old chat is gone but
// the new one did not get the first message.
// anyway: the chat failed a bid, so a new chat is made even if this one cannot be deleted.
// first: the new chat's first message, { prompt, copied } (see nextFirst); by default your
// bid prompt from Settings > Bid Strategy. prompt "": no first message. copied: your bid
// strategy copied from the old chat; kept (chatStrategy) and, if the old chat is gone but
// the new one did not get it, sent by the next Start to a new, empty chat (strategyPending).
async function renewChat(gptTab, path, label, anyway = false, first = { prompt: settings.firstPrompt }) {
  const prompt = first.prompt || "";
  // Kept before the old chat goes: if this is cut short (Stop, the page closed), the next
  // Start still sends your strategy to a new, empty chat (a saved chat on screen clears it).
  const keep = !!(first.copied && prompt.trim());
  if (keep) await ext.storage.local.set({ strategyPending: prompt });
  try {
    // The chat the last bid went to: only that one may be deleted with a single bid in it.
    const lc = (await quick(ext.storage.local.get({ lastChat: null }), 3000) || {}).lastChat;
    const known = lc && lc.ai === settings.ai ? lc.path || "" : "";
    const r = await chatCall(gptTab, { type: "cgpt:newChat", path, atLeast: 1, known, prompt, anyway }, label);
    if (r.via === "none") log(`The old ${AI()} chat was left as it is (${r.deleteError})`, "warn");
    // ChatGPT's menu did not work, its delete request did: say why, for a fix.
    if (r.via === "request") {
      log(`${AI()}'s chat menu did not work (${r.menuError}); the old chat was deleted with ${AI()}'s own delete request instead`, "warn");
      if (r.diag) log("Page details:\n" + r.diag, "warn");
    }
    let done = r;
    if (r.load) {
      try {
        await ext.tabs.update(gptTab.id, { url: ai().origin + r.load });
        await sleep(1000);
        await waitTabLoaded(gptTab.id);
        await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
        // What became of the old chat goes along (the log says whether it was deleted).
        done = prompt.trim() ? Object.assign(await chatCall(gptTab, { type: "cgpt:first", prompt }, label), { via: r.via })
          : { ok: true, ms: 0, none: true, via: r.via };
      } catch (e) {
        throw Object.assign(e, { deleted: r.via !== "none" });
      }
    }
    // The copy the new chat was started with (never an empty one over a kept copy).
    if (keep) await ext.storage.local.set({ chatStrategy: { text: prompt, chat: done.path || "", at: Date.now() }, strategyPending: "" });
    return done;
  } catch (e) {
    // The old chat is still there (nothing was deleted): nothing to send at the next Start.
    if (keep && !e.deleted && e.message !== "Stopped") await ext.storage.local.set({ strategyPending: "" });
    throw e;
  }
}
// The first line of your bid prompt (Settings) and of the built-in one: a bid prompt from
// an older version (no "(ref:...)" line) starts with it.
const bidSigns = () => [settings.prompt, DEFAULT_PROMPT].map((p) => (String(p || "").split("\n").find((l) => l.trim()) || "").trim())
  .filter((l) => l.length >= 20 && !l.includes("{{"));
// The first message for the chat that replaces the one at path: your bid prompt from
// Settings > Bid Strategy; while that is empty, your bid strategy copied from this chat (your
// own messages before its first bid prompt), read before it is deleted. If it cannot be
// read: the copy the box started this chat with, if it did. { prompt, copied, what (for
// the log), short, note (what was copied, for the log) }; prompt "" when this chat began
// with a bid prompt (then so does the new one). Throws when there is nothing to go on.
async function nextFirst(gptTab, path, label) {
  if ((settings.firstPrompt || "").trim()) return { prompt: settings.firstPrompt, what: "your bid prompt", short: "your bid prompt", note: "" };
  let s;
  const { chatStrategy: c, strategyPending: p } = await ext.storage.local.get({ chatStrategy: null, strategyPending: "" });
  // The copy this chat was started with; else, when this chat cannot be read at all, your
  // strategy copied from a chat deleted before its replacement got it, or the copy the box
  // last started any chat with (your strategy is lost with a chat deleted without it).
  const copy = c && typeof c.text === "string" && c.text.trim() ? c.text : "";
  const kept = copy && c.chat && c.chat === path ? copy : "";
  const any = String(p || "").trim() ? p : copy;
  try {
    s = await chatCall(gptTab, { type: "cgpt:strategy", signs: bidSigns() }, label);
  } catch (e) {
    if (e.message === "Stopped") throw e;
    if (!kept && !any) throw new Error(`your bid strategy could not be copied from it: ${e.message}. Nothing was deleted. Paste your bid strategy in Settings > Bid Strategy and the box starts new chats with it`);
    s = { text: kept || any, kept: e.message };
  }
  // A picture or file among your strategy messages cannot be copied into a new chat: the
  // chat is not deleted (your strategy would be lost with it).
  if (s.files && !s.kept) {
    if (!kept) throw new Error("your bid strategy messages in this chat include a picture or file, which the box cannot copy into a new chat. Nothing was deleted. Paste your bid strategy in Settings > Bid Strategy (or start a new chat yourself)");
    s = { text: kept, kept: "its messages include a picture or file" };
  }
  // None of yours before the first bid, though this chat was started with a copy: the copy.
  if (!s.text && kept) s = { text: kept, kept: "no message of yours before its first bid" };
  const n = s.count || 0;
  const note = s.kept ? `Your bid strategy could not be read from this ${AI()} chat (${s.kept}): the box uses the copy it ${kept ? "started this chat" : "last started a chat"} with (${s.text.length} characters)`
    : s.text ? `Your bid strategy copied from this ${AI()} chat: ${n} message${n === 1 ? "" : "s"} of yours before its first bid, ${s.text.length} characters, read from ${s.from === "chat" ? AI() + "'s saved chat" : "the page"}` +
      (s.why ? ` (${s.why})` : "")
    : `This ${AI()} chat begins with a bid prompt (no message of yours before it, read from ${s.from === "chat" ? AI() + "'s saved chat" : "the page"}): the new chat begins with the bid too`;
  return s.text ? { prompt: s.text, copied: true, what: "your bid strategy from it", short: "your bid strategy", note }
    : { prompt: "", copied: true, what: "the bid (no first message, as this chat began)", short: "", note };
}
// A full chat: ChatGPT's "Context window full" card (the chat takes no more messages), or
// its older "maximum length for this conversation".
const CHAT_FULL = /chat is full|context window (is )?full|length limit reached|maximum length for this conversation|conversation is too long/i;
let chatFullAt = 0;   // when a follow-up message last found the chat full (see run's end)

// Where a new chat starts for a chat (or page) at this address: in its ChatGPT project, in
// its GPT, else on the site's home page (the same rule as homeOf in content/chatgpt.js).
function homePath(p) {
  p = p || "/";
  if (settings.ai === "deepseek") return "/";
  const project = p.match(/^(\/g\/g-p-[^/]+)(\/|$)/);
  if (project) return project[1] + "/project";
  const gpt = p.match(/^(\/g\/g-[^/]+)(\/|$)/);
  return gpt ? gpt[1] : "/";
}
// The chat the last bid (or reply) was written in: a new chat starts in the same place (its
// ChatGPT project), with your bid strategy read from it (see firstForEmpty).
function rememberChat(path) {
  if (!path || !ai().chat.test(ai().origin + path)) return;
  ext.storage.local.set({ lastChat: { ai: settings.ai, path, at: Date.now() } });
}
// Loads the AI tab at this address of its site and connects to the page there.
async function loadPage(tab, path) {
  await ext.tabs.update(tab.id, { url: ai().origin + path });
  await sleep(1000);
  await waitTabLoaded(tab.id);
  await ping(tab, "content/chatgpt.js", "cgpt:ping");
}

// The first message for a new, empty chat (no chat address: the site's home page, a ChatGPT
// project's page, a tab the box opened), before the bid: your bid prompt from Settings > New
// chat; else your bid strategy copied from a chat that was deleted before its replacement got
// it (strategyPending); else your bid strategy read from your last bid chat (your messages
// before its first bid prompt, from ChatGPT's own copy of that chat); else the copy the box
// last started a chat with. { prompt ("" = none: the bid goes first), what, short, copied,
// note }.
async function firstForEmpty(tab, label) {
  if ((settings.firstPrompt || "").trim()) return { prompt: settings.firstPrompt, what: "your first message (Settings > Bid Strategy)", short: "your first message" };
  const got = await ext.storage.local.get({ strategyPending: "", chatStrategy: null, lastChat: null });
  if (String(got.strategyPending || "").trim()) return { prompt: got.strategyPending, what: "your bid strategy (copied from the deleted chat)", short: "your bid strategy", copied: true };
  const kept = got.chatStrategy && typeof got.chatStrategy.text === "string" && got.chatStrategy.text.trim() ? got.chatStrategy.text : "";
  const last = got.lastChat && got.lastChat.ai === settings.ai && got.lastChat.path ? got.lastChat.path : "";
  let why = "";
  // DeepSeek's chats cannot be read from another page.
  if (last && settings.ai !== "deepseek") {
    try {
      const s = await chatCall(tab, { type: "cgpt:strategy", signs: bidSigns(), path: last }, label);
      if (s.text && !s.files) {
        return { prompt: s.text, copied: true, short: "your bid strategy",
          what: `your bid strategy from your last bid chat (${s.count} message${s.count === 1 ? "" : "s"} of yours before its first bid, ${s.text.length} characters)` };
      }
      if (!s.text && !s.files) return { prompt: "", note: `Your last ${AI()} bid chat begins with a bid prompt (no message of yours before it): this chat begins with the bid too` };
      why = "its messages include a picture or file";
    } catch (e) {
      if (e.message === "Stopped") throw e;
      why = e.message;
    }
  }
  if (kept) return { prompt: kept, copied: true, short: "your bid strategy", what: `your bid strategy (the copy the box last started a chat with, ${kept.length} characters)`,
    note: why ? `Your bid strategy could not be read from your last ${AI()} bid chat (${why})` : "", warn: !!why };
  return { prompt: "", note: why ? `Your bid strategy could not be read from your last ${AI()} bid chat (${why}): this chat begins with the bid` : "", warn: true };
}
// A bid (or reply) the AI chat could not write even in a new chat: the error stands, and the
// next Start replaces that chat before its bid (see run), as any chat with an error is.
async function markFailed(tab, why) {
  const st = await quick(ext.tabs.sendMessage(tab.id, { type: "cgpt:state" }), 3000);
  if (!st || !st.ok || !st.chat) return;
  const short = String(why).replace(/\s*(nothing was filled|press start)[\s\S]*$/i, "").replace(/[.\s]+$/, "").slice(0, 200);
  await ext.storage.session.set({ aiFailChat: { ai: settings.ai, path: st.path, why: short, at: Date.now() } });
}
// Sends a new, empty chat its first message (see firstForEmpty) and waits for the reply.
async function startEmpty(tab, label) {
  const f = await firstForEmpty(tab, label);
  if (f.note) log(f.note, f.warn ? "warn" : "");
  if (!f.prompt) return;
  log(`The ${AI()} pane is a new, empty chat: sending ${f.what} there before the bid`);
  const r = await chatCall(tab, { type: "cgpt:first", prompt: f.prompt }, label);
  log(`${AI()} answered ${f.short} in ${secs(r.ms || 0)} s`, "ok");
  // The copy this chat started with (for its own replacement later); nothing is pending now.
  await ext.storage.local.set(f.copied ? { strategyPending: "", chatStrategy: { text: f.prompt, chat: r.path || "", at: Date.now() } } : { strategyPending: "" });
  rememberChat(r.path);
}

// The AI chat could not write this bid (why: its own error instead of an answer, a limit,
// no answer, an answer that cannot be used, its page or message box not working, a step
// that never finished): the chat is deleted (only one that holds the box's bid prompts; else
// it is left), a new chat started in the same place with your bid prompt (Settings > New
// chat), or while that is empty with your bid strategy copied from this chat (see
// nextFirst), and the bid asked for there once more (see run). For any such error, every
// time (the user, 2026-11-12: "if there any unexpected error, remove that current session
// and create new session"; before v1.18 not for a page problem, and not within 10 minutes
// after a new chat had failed too). The page is connected again first (its script loaded
// again, else the tab reloaded); a page that shows no saved chat (the site's home, an
// error page) is loaded again as a new chat; a closed tab gets a new tab (see aiTabFor).
// flTab: the Freelancer tab (a new AI tab opens next to it). Returns the AI tab to go on
// with. Throws when no new chat is made.
async function freshChat(gptTab, why, flTab) {
  why = String(why).replace(/\s*(nothing was filled|press start)[\s\S]*$/i, "").replace(/[.\s]+$/, "");
  const full = CHAT_FULL.test(why);
  const label = "2/7 New " + AI() + " chat";
  setStatus(full ? `2/7 ${AI()}'s chat is full: starting a new chat...` : `2/7 ${AI()} could not write the bid: starting a new chat...`);
  // Its tab was closed: a new chat in a new tab.
  if (!(await ext.tabs.get(gptTab.id).catch(() => null))) {
    log(`${AI()} could not write the bid (${why}), and its tab is closed: opening a new ${AI()} chat`, "warn");
    const tab = await aiTabFor(flTab, true);
    await ping(tab, "content/chatgpt.js", "cgpt:ping");
    await startEmpty(tab, label);
    log(`New ${AI()} chat ready; asking for the bid there`, "ok");
    return tab;
  }
  // Whatever it is still writing in the old chat stops first.
  await quick(ext.tabs.sendMessage(gptTab.id, { type: "cgpt:abort", from: myTabId }), 2000);
  await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
  const st = await chatCall(gptTab, { type: "cgpt:state" }, label);
  // Not a saved chat (the site's home or a ChatGPT project's page, an error page): nothing
  // to delete; the page is loaded again as a new chat.
  if (!st.chat) {
    log(`${AI()} could not write the bid (${why}), and its pane shows no saved chat (${st.path}): loading a new chat there`, "warn");
    await loadPage(gptTab, homePath(st.path));
    await startEmpty(gptTab, label);
    log(`New ${AI()} chat ready; asking for the bid there`, "ok");
    return gptTab;
  }
  let first;
  try {
    first = await nextFirst(gptTab, st.path, label);
  } catch (e) {
    if (e.message === "Stopped") throw e;
    throw new Error(`${why}. No new ${AI()} chat: ${e.message}.`);
  }
  log(full ? `${why}: deleting this chat and starting a new one with ${first.what}`
    : `${AI()} could not write the bid (${why}): deleting this chat and starting a new one with ${first.what}`, "warn");
  if (first.note) log(first.note);
  let r;
  try {
    r = await renewChat(gptTab, st.path, label, true, first);
  } catch (e) {
    if (e.message === "Stopped" || !e.deleted) throw e;
    const own = first.copied ? (first.prompt ? "your bid strategy" : "") : newChatOn() ? "your bid prompt" : "";
    throw new Error(`The old ${AI()} chat is deleted, but the new chat is not ready: ${e.message}. Nothing was filled; press Start again` + (own ? ` (a new, empty chat gets ${own} first)` : "") + ".");
  }
  rememberChat(r.path);
  log(`New ${AI()} chat ready` + (r.via === "none" ? "" : " (the old one deleted)") + (r.none ? "" : `: ${AI()} answered ${first.short} in ${secs(r.ms || 0)} s`) + "; asking for the bid there", "ok");
  return gptTab;
}
// What ChatGPT wrote must be usable before anything is filled (the 1500 limit is handled
// by asking it to shorten, see run).
function checkWritten(bid, minChars) {
  const n = bid.proposal.length;
  if (n < minChars) throw new Error(`${AI()}'s proposal is ${n} characters; Freelancer needs at least ${minChars}. Nothing was filled.`);
  if (EMAIL.test(bid.proposal)) throw new Error(AI() + "'s proposal contains an email address, which Freelancer does not accept. Nothing was filled.");
}
// The box's own count of bids per chat (by its address), kept with the count read on the
// page: a page that does not show a long chat's older messages cannot hide bids. The
// last 30 chats are kept.
async function chatCounts() {
  return (await ext.storage.local.get({ chatCounts: {} })).chatCounts || {};
}
async function countBid(path) {
  const all = await chatCounts();
  const n = (all[path] || 0) + 1;
  delete all[path];
  all[path] = n;
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete all[k];
  await ext.storage.local.set({ chatCounts: all });
  return n;
}
// After a bid that made it settings.newChatAfter bids in the chat, or that found the chat
// full (full: ChatGPT's "Context window full" card): a new chat for the next bids. The
// bid is done whatever happens here, so a problem is a warning.
async function newChatAfterBid(gptTab, flTab, path, count, onScreen, full = false) {
  const was = $("status").textContent;
  log(full ? `This ${AI()} chat is full ("Context window full"): deleting it and starting a new chat`
    : `${count} bids in this ${AI()} chat (new chat every ${settings.newChatAfter}): deleting it and starting a new chat`, full ? "warn" : "");
  setStatus(was + " Starting a new " + AI() + " chat...");
  let away = false, first = null;
  try {
    // A ChatGPT tab in the background may not draw its menus: brought to the front.
    if (!onScreen) { await focusTab(gptTab); away = true; }
    // A full chat is replaced even if it cannot be deleted, with your bid prompt or, while
    // Settings > Bid Strategy is empty, your bid strategy copied from it.
    const label = "New " + AI() + " chat";
    first = full ? await nextFirst(gptTab, path, label) : { prompt: settings.firstPrompt, short: "your first message", note: "" };
    if (first.note) log(first.note);
    const r = await renewChat(gptTab, path, label, full, first);
    log(`New ${AI()} chat ready` + (r.via === "none" ? "" : " (the old one deleted)") + (r.none ? "" : `: ${AI()} answered ${first.short} in ${secs(r.ms || 0)} s`), "ok");
    setStatus(was + " New " + AI() + " chat ready.");
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const own = first && first.copied ? "your bid strategy" : "your first message";
    log(msg === "Stopped" ? `New ${AI()} chat stopped: if the old chat is gone and the new one is still empty, Start sends ${own} there first.`
      : "No new " + AI() + " chat: " + msg + (e.deleted ? `. The old chat is deleted; if the new chat is still empty, Start sends ${own} there first.` : ". The next bid goes to the same chat."), "warn");
    setStatus(msg === "Stopped" ? was + " New " + AI() + " chat stopped." : `${was} New ${AI()} chat not made: ${msg}`);
  } finally {
    if (away) { try { await focusTab(flTab); } catch (err) {} }
  }
}

// Under the status: where the last bid's ChatGPT time went.
function showTiming(reply) {
  const el = $("timing");
  // send = typing + sending, think = until its first words, write = the rest.
  const total = reply.typedMs + reply.sentMs + reply.answerMs;
  const parts = reply.firstMs != null
    ? `send ${secs(reply.typedMs + reply.sentMs)} + think ${secs(reply.firstMs)} + write ${secs(reply.answerMs - reply.firstMs)}`
    : `send ${secs(reply.typedMs + reply.sentMs)} + answer ${secs(reply.answerMs)}`;
  el.textContent = `${AI()} ${secs(total)} s = ${parts}` + (reply.skipped ? " (thinking skipped)" : "") + (reply.model ? ` · ${reply.model}` : "") +
    (newChatOn() ? ` · bid ${(reply.chatBids || 0) + 1} of ${settings.newChatAfter} in this chat` :
      reply.chatBids ? ` · ${reply.chatBids} earlier bid${reply.chatBids === 1 ? "" : "s"} in this chat` : "");
  el.title = "Last bid: how long " + AI() + " took to take the prompt (send), before it started writing (think) and to write the answer (write).";
  el.className = reply.firstMs > 8000 ? "warn" : "";
  el.hidden = false;
}

// ---------- what became of the clarification question ----------
// Each gives the end of the last status ("Done. Bid placed" + it, see doneText) and logs it.

// Why fl:clarifyFill found no box to type the question into (the board as the page
// showed it goes to the log, for a fix).
function boardWhy(f) {
  if (f.diag) log("Board details:\n" + f.diag, "warn");
  if (f.locked) return "Freelancer lets only users Verified by Freelancer post on its clarification board";
  if (f.qa) return f.panel ? "Freelancer's Q&A panel (its clarification board) shows no question box" : "Freelancer's Q&A panel (its clarification board) did not open";
  return "no clarification board on this page";
}
function notPosted(why) {
  why = String(why).replace(/[.\s]+$/, "");
  log("The clarification question was not posted: " + why, "warn");
  return "; the clarification question was not posted: " + why + ".";
}
// Clarification question on, but the answer had none (ChatGPT wrote "none" or nothing).
function noQuestion() {
  log(AI() + " wrote no clarification question (its answer has nothing after the QUESTIONS line); nothing posted", "warn");
  return "; " + AI() + " wrote no clarification question.";
}
// p: the fl:clarifyPost reply.
// Posted means the question shows on the board under your name (other bidders often post
// nearly the same question, so theirs never count).
function postedText(p, startedAt) {
  const who = p.who ? " under @" + p.who : "";
  if (p.already) {
    log("Your clarification question is already on the board" + who + " (you posted it): not posted again", "ok");
    return ", your clarification question is already on the board.";
  }
  if (p.retyped) log("The board's box was empty or gone before Post (Freelancer emptied it, or its Q&A panel was closed): typed the question again", "warn");
  if (p.diag && !p.shown) log("Board details:\n" + p.diag, "warn");
  if (p.resent && p.shown) log("Freelancer's form started over after the first Post (nothing was sent): typed the question again and posted it", "warn");
  if (!p.shown && p.reset) {
    return notPosted("Freelancer's form started over before the question was sent (its page updated)" + (p.resent ? ", also after one more try" : ""));
  }
  if (!p.shown && !p.confirmed) {
    log("Clicked Post, but the box did not clear (Freelancer did not take the question). " + (p.errors || []).join(" | "), "warn");
    return ". Clicked Post, but Freelancer did not take the clarification question: check the board.";
  }
  if (!p.shown) {
    log("Clicked Post and Freelancer sent the question, but it does not show on the board" + (who || " (who you are is not known on this page)") + ": check it on the page", "warn");
    return ". Clicked Post, but the clarification question does not show on the board: check it.";
  }
  log(`Clarification question posted${who}, ${secs(Date.now() - startedAt)} s after Start` + (p.qa ? " (Freelancer's Q&A panel)" : ""), "ok");
  if (p.qa && p.closed === false) log("Freelancer's Q&A panel did not close after the post: close it yourself", "warn");
  return ", clarification question posted.";
}
const doneText = (end) => "Done. Bid placed" + (end || ".");

// Types the clarification question into the board's box and posts it. later: when it is
// tried again if nothing could be sent now ("Continue", "after the bid"; "" = last try).
// { state, end, note }: state "done" (posted, already up, or not possible: the board takes
// none from you, or Post was clicked and the question does not show, never sent twice) or
// "retry" (it could not be typed, or the page stopped before Post: nothing was sent);
// end: the end of the last status (see doneText); note: the same, for the pause.
async function postQuestion(flTab, text, startedAt, label, later) {
  const done = (end) => ({ state: "done", end, note: " " + end.replace(/^[,;.]\s*/, "").replace(/^./, (c) => c.toUpperCase()) });
  const failed = (why) => {
    why = String(why).replace(/[.\s]+$/, "");
    if (!later) return done(notPosted(why));
    log("Could not post the clarification question yet: " + why + (later === "Continue" ? ". Continue tries again." : ". It is tried again " + later + "."), "warn");
    return { state: "retry", end: "; the clarification question was not posted: " + why + ".", note: " The question could not be posted yet (" + why + "): " + later + " tries again." };
  };
  setStatus(label + "Posting the clarification question...");
  let f;
  try {
    f = await call(flTab.id, { type: "fl:clarifyFill", text, project: bidProject }, 30000);
  } catch (e) {
    if (e.message === "Stopped") throw e;
    return failed(e.message);
  }
  // No board on the page at all (qa not set) or not Verified: nothing to try again.
  if (!f.found) return f.locked || f.qa === undefined ? done(notPosted(boardWhy(f))) : failed(boardWhy(f));
  if (f.already) return done(postedText(f));
  if (f.tries > 1) log(`Freelancer emptied the board's box after the question was typed; typed it again (${f.tries} tries)`, "warn");
  checkStop();
  try {
    // retype: a box Freelancer emptied (or a Q&A panel that closed) gets it typed again.
    const p = await call(flTab.id, { type: "fl:clarifyPost", text, retype: text, project: bidProject }, 60000, false);
    // Nothing was sent (Freelancer's form started over, or it did not take the question):
    // tried again later, like a question that could not be typed.
    if (later && !p.shown && !p.already && (p.reset || !p.confirmed)) {
      if (p.diag) log("Board details:\n" + p.diag, "warn");
      return failed(p.reset ? "Freelancer's form started over before the question was sent (its page updated)"
        : "Clicked Post, but Freelancer did not take the question" + (p.errors && p.errors.length ? " (" + p.errors.join(" | ") + ")" : ""));
    }
    return done(postedText(p, startedAt));
  } catch (e) {
    // The page's own errors come before its Post button is clicked (nothing was sent).
    return e.page ? failed(e.message) : done(notPosted(e.message));
  }
}

// The project the running bid is for ({ path, id }): every step on the bid form or the
// board sends it, and the page does nothing when it shows another project (see
// checkProject in freelancer.js). Set by run.
let bidProject = null;

// Review off: how long Place Bid waits past its time for a clarification question ChatGPT
// is still writing (so it goes up before the bid rather than about 7 s after it).
const QUESTION_GRACE = 3000;
// After the bid: how long the box waits for a clarification question ChatGPT is still
// writing before it gives up on it (the run, and auto bid, wait meanwhile).
const QUESTION_AFTER_LIMIT = 90000;

// Waits until time at: Place Bid is clicked no earlier than its seconds after Start (a run
// that already took longer goes ahead at once). Stop works while waiting. until: a promise
// that ends the wait early (the clarification question ChatGPT is writing): false then.
// label: the status before the seconds left.
async function waitForBidTime(at, until = null, label = "7/7 Placing the bid in") {
  let cut = false;
  const early = until ? until.then(() => { cut = true; }, () => { cut = true; }) : null;
  while (Date.now() < at) {
    checkStop();
    if (cut) return false;
    setStatus(`${label} ${Math.ceil((at - Date.now()) / 1000)} s...`);
    const nap = sleep(Math.min(250, at - Date.now()));
    await (early ? Promise.race([nap, early]) : nap);
  }
  checkStop();
  return true;
}

// Your own Place Bid click while the box counts down to it (v1.18.2, also in auto bid):
// the page records it (a real click, never the box's), the countdown stops at once and
// the box does not click Place Bid. watchHand: got = { at } once seen; stop() ends it.
function watchHand(flTab) {
  let over = false, resolve;
  const w = { got: null, failedBefore: "", stop: () => { over = true; } };
  w.seen = new Promise((r) => { resolve = r; });
  (async () => {
    let first = true;
    while (!over) {
      const r = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 2000);
      if (over) return;
      if (r && r.ok) {
        if (first) { w.failedBefore = r.failed || ""; first = false; }
        if (r.handClick || r.placed) { w.got = { at: Date.now() - (r.handClick || 0) }; resolve(w.got); return; }
      }
      await sleep(400);
    }
  })();
  return w;
}
// After your own Place Bid click: what Freelancer made of it (the box never clicks).
// Your bid shows -> { confirmed }; Freelancer refused it -> an error; no answer in 15 s
// -> { confirmed: false } (check the page).
async function handPlaced(flTab, got, startedAt, failedBefore) {
  const when = secs(got.at - startedAt);
  log(`You clicked Place Bid yourself, ${when} s after Start: the countdown stopped and the box did not click it`, "ok");
  setStatus("You clicked Place Bid yourself: checking the bid...");
  let formPath = "", goneSince = 0;
  try { formPath = pagePath((await ext.tabs.get(flTab.id)).url); } catch (e) {}
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    checkStop();
    const r = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 3000);
    if (r && r.ok) {
      if (r.placed || /[?&]bidCreated=/.test(r.url || "")) return { confirmed: true, byHand: true };
      if (r.failed && r.failed !== failedBefore) {
        const e = new Error(`You clicked Place Bid yourself, ${when} s after Start, and Freelancer refused it: ${r.failed.replace(/[.\s]+$/, "")}. The box did not click it: the bid is still filled in, click Place Bid again yourself when you want.`);
        throw e;
      }
      const here = pagePath(r.url);
      if (!formPath) formPath = here;
      goneSince = r.formGone && here === formPath ? goneSince || Date.now() : 0;
      if (goneSince && Date.now() - goneSince >= 3000) return { confirmed: true, byHand: true };
    }
    await sleep(700);
  }
  return { confirmed: false, byHand: true };
}

// The project's page without its tab or a query: the bid must go to the project read.
// Freelancer shows a project's tabs at their own addresses ("/details", "/proposals", ...),
// and after a bid it goes to "/proposals?bidCreated=<id>" by itself.
const PROJECT_TAB = /\/(details|proposals(\/[^/]+)?|reviews|files|payments|tasklists|tasks)\/?$/i;
const projectPage = (u) => (u || "").replace(/[?#].*$/, "").replace(PROJECT_TAB, "").replace(/\/+$/, "");
const pagePath = (u) => { try { return new URL(u).pathname.replace(/\/+$/, ""); } catch (e) { return ""; } };

// The project's Non-Disclosure Agreement in a new tab, to sign: the address of
// Freelancer's own link on the page (opened by the box: a script click on the page's
// new-tab link can be stopped by Chrome's pop-up blocker).
async function openNda(flTab, ex) {
  const url = ex.nda.href || (ex.projectId ? `https://www.freelancer.com/ajax/project/contract/initialize-nda-contract.php?project_id=${ex.projectId}&type=nda` : "");
  if (url) await ext.tabs.create({ url, windowId: flTab.windowId, openerTabId: flTab.id, active: true });
  else await call(flTab.id, { type: "fl:openNda" }, 5000);
  log("This project needs its NDA signed before a bid: opened Freelancer's Non-Disclosure Agreement in a new tab", "warn");
}

// Paused (review on, or an NDA to sign): Continue goes on with Post and Place Bid, Stop
// ends the run, and a bid you place yourself on the page ends the wait too. Returns
// { byHand, boardText, boardValue } (byHand: you placed the bid; boardText: the
// clarification box still holds text; boardValue: the last text seen in that box while
// paused, so a question you changed is the one posted after your own Place Bid).
async function pause(flTab, text) {
  setStatus(text);
  // Continue (and Stop) work from the moment the button shows.
  const pressed = new Promise((resolve, reject) => { continueWait = { resolve, reject }; }).then(() => ({ byHand: false }));
  pressed.catch(() => {});
  $("continue").hidden = false;
  let over = false, goneSince = 0, boardValue = "";
  // The tab of the project the bid form is on (another tab, e.g. Proposals, has none).
  let formPath = "";
  try { formPath = pagePath((await ext.tabs.get(flTab.id)).url); } catch (e) {}
  const atStart = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 3000);
  const failedAtStart = atStart && atStart.ok ? atStart.failed || "" : "";
  const never = new Promise(() => {});
  const own = (async () => {
    for (;;) {
      await sleep(1000);
      if (over) return never;
      const r = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 3000);
      if (over) return never;
      if (!r || !r.ok) continue;
      if (r.boardValue) boardValue = r.boardValue;
      // Your own Place Bid: your bid card shows, or Freelancer took the page to the
      // project's Proposals tab with the new bid ("?bidCreated=").
      // Another page first (one with a bid of yours on it is not this bid); after your own
      // bid Freelancer stays on this project (its Proposals tab).
      if (projectPage(r.url) !== projectPage(flTab.url)) throw new Error("The Freelancer tab moved to another page");
      if (r.placed) return { byHand: true, boardText: r.boardText, boardValue };
      // Freelancer closes the bid form once the bid is in (your card may be further down).
      // Only on the tab the form was on: you may look at the Proposals tab meanwhile.
      const here = pagePath(r.url);
      if (!formPath) formPath = here;
      // Only after a Place Bid click of yours: Freelancer also redraws (or resets) the form by
      // itself during a long review, which must not count as your bid (v1.19.4).
      goneSince = r.formGone && r.handClick && here === formPath ? goneSince || Date.now() : 0;
      if (goneSince && Date.now() - goneSince >= 3000) return { byHand: true, boardText: r.boardText, boardValue };
      setStatus(r.failed ? `${text} Freelancer said: ${r.failed}` : text);
    }
  })();
  try {
    // Stop pressed a moment before the pause began.
    checkStop();
    return Object.assign(await Promise.race([pressed, own, stopper ? stopper.promise : never]), { failedAtStart });
  } finally {
    over = true;
    continueWait = null;
    $("continue").hidden = true;
  }
}

// ---------- the run ----------

// Auto bid's own check of a project: why it leaves it alone ({ text, fatal }), or null
// when it is a real new project you can bid on that fits your skills; from there the bid
// is the same as with Start (see run). fatal: no project can be bid on now (no bids
// left), so auto bid stops. An NDA to sign next to the bid form is not a reason: auto bid
// fills the form, opens the NDA and waits for you, as Start does. Without a bid form (it
// shows only once the NDA is signed) the project is skipped: no NDA tab is opened for
// nobody to sign.
function autoSkip(ex) {
  if (ex.blocker) return { text: ex.blocker.kind === "already" ? "you already bid on it" : noticeText(ex.blocker).replace(/[.\s]+$/, ""), fatal: ex.blocker.kind === "nobids" };
  if (!ex.hasProposal && ex.nda) return { text: "it needs its NDA signed first (no bid form until then)" };
  if (!ex.hasProposal) return { text: "no bid form (you bid on it already, or bidding is closed)" };
  const most = tooManyBids(ex.bids);
  if (most) return { text: `it has ${ex.bids} bids already, auto bid bids only below ${most}` };
  const low = autoBudgetSkip(ex.budget, ex.formType);
  if (low) return { text: low };
  const cb = clientBlock(ex.client, ex.budget, ex.formType);
  if (cb) return { text: cb.reason };
  const fit = skillFit(ex.skills);
  if (!fit.total) return { text: "no skill tags found on the project" };
  log(`Auto: ${fit.matched.length} of ${fit.total} of its skills are yours (${fit.pct} %, at least ${settings.skillMatch} % needed)` +
    (fit.matched.length ? ": " + fit.matched.join(", ") : "") + (fit.missing.length ? "; not yours: " + fit.missing.join(", ") : ""), fit.ok ? "ok" : "");
  if (!fit.ok) return { text: `${fit.pct} % of its skills are yours, ${settings.skillMatch} % needed` };
  return null;
}
// Auto bid's bid limit (Settings > Auto bid, 100 unless changed): a project with that many
// bids or more is an old one, left alone. The limit when bids reach it, else null (fewer
// bids, a count not shown, or no limit set).
function tooManyBids(bids) {
  const most = Number(settings.autoMaxBids) || 0;
  return most > 0 && bids != null && bids >= most ? most : null;
}
// Errors after which auto bid stops (nothing else would work either). The AI chat failing
// even in a new chat is not one (since v1.18): the next bid starts with a new chat, and 3
// errors in a row still stop auto bid.
const AUTO_FATAL = /does not let fl bid assistant use|could not connect to the tab|reload this freelancer page|used all of your bids|no bids left/i;

// pick: { sponsored, highlight } from a start button, in place of the Settings checkboxes.
// opts.auto: a bid that auto bid started: a project you already bid on, or whose skills
// are not yours enough, is skipped (autoSkip); everything after that is exactly what
// Start does, Settings included ("Pause for review" on: it waits for your Continue).
// Returns { placed, skipped, error, stopped, fatal, title }.
// Runs started in this box (bids and replies), and the kind of the last one: auto bid,
// waiting for the lock, knows whether one started meanwhile (see autoBid).
let runSeq = 0, lastRunKind = "";
async function run(pick = null, opts = {}) {
  const autoRun = !!opts.auto;
  // A setting you were still typing in this box is saved first (it counts for this bid).
  flushTyping();
  const outcome = { placed: false, skipped: "", error: "", stopped: false, fatal: false, title: "" };
  // Auto bid is opening a new project in this tab right now: the page is about to change,
  // so a Start now would bid on the wrong project (v1.19.4).
  if (!autoRun && autoOpening) {
    setStatus("Auto bid is opening a new project in this tab: press Start again once it shows.");
    return Object.assign(outcome, { error: "Auto bid is opening a project", plain: true });
  }
  // One bid at a time in this box (Start, the shortcut and auto bid share it).
  if (running) return Object.assign(outcome, { error: "A bid is already running in this box", plain: true });
  runSeq++;
  lastRunKind = "bid";
  stopRequested = false;
  stopper = newStopper();
  setRunning(true);
  setStatus("Starting...");
  // And one at a time in all tabs (they share the AI chat): your own Start waits for a bid
  // another tab is making (auto bid's own bids hold the lock already, see autoBid).
  let lockId = null, beat = null;
  if (!autoRun) {
    try { lockId = await bidLock(true); }
    catch (e) { setRunning(false); stopper = null; setStatus("Error: " + e.message); return Object.assign(outcome, { error: e.message }); }
    if (!lockId) { setRunning(false); stopper = null; setStatus("Stopped."); return Object.assign(outcome, { stopped: true, error: "Stopped" }); }
    beat = setInterval(() => renewLock(lockId), 60000);
  }
  const startedAt = Date.now();
  const review = settings.review;
  log("-- Start (v" + VERSION + ")" + (autoRun ? ", auto bid" : "") + (pick ? ", " + upgradeNames(pick) : "") + " --", "sep");
  let flTab = null, gptTab = null;
  let switched = false;
  // One message to ChatGPT per bid: the proposal and the clarification post come in one
  // answer. The post goes up as soon as it is written. With review off the proposal is
  // taken as soon as ChatGPT has written it and the bid is filled while the same answer
  // goes on with the post; the post goes up the moment it is there (also during the wait
  // for the Place Bid time), or right after the bid if the bid comes first. With review on
  // the whole answer comes first, and the post goes up before the pause.
  const postEarly = settings.clarify && !review;
  let rest = null, restDone = false;   // the rest of that answer (the post), still being written
  // Review off: the clarification question while ChatGPT still writes it (the rest of the
  // answer, or one follow-up when it has none): "" for none.
  let qWait = null, qWaitDone = false;
  let ended = false;   // the run is over (no follow-up question is asked after that)
  // The box's bid prompts in the ChatGPT chat after this bid, and the chat's address.
  let chatCount = 0, chatPath = "", gptOnScreen = true;
  let chatNote = "";   // a new chat that did not work out before the bid, for the last status
  try {
    const tabs = await findTabs();
    flTab = tabs.fl;
    gptTab = tabs.gpt;
    log("Freelancer: " + flTab.title);
    log(AI() + ": " + gptTab.title + " (" + gptTab.url + ")");
    // Your own Start while Auto is on: auto bid leaves this project alone afterwards.
    if (autoOn && !autoRun) { markSeen(pathOf(flTab.url)); autoVisit.done = pathOf(flTab.url); }

    // 1) project details
    setStatus("1/7 Reading the project...");
    const flPing = await ping(flTab, "content/freelancer.js", "fl:ping");
    if (!flPing.visible) await focusTab(flTab);
    const ex = (await call(flTab.id, { type: "fl:extract" }, 30000)).data;
    log(`Read the project in ${secs(Date.now() - startedAt)} s`);
    // Freelancer leaves its bid form out when you may not bid: a "you cannot bid" text
    // next to a form you can use is not this project's (see blocker() in freelancer.js).
    if (ex.blocker && ex.blocker.formShown) {
      log(`The page shows "${ex.blocker.message}", but Freelancer's bid form is there to use: going on (Freelancer refuses the bid if it really cannot be placed)`, "warn");
      ex.blocker = null;
    }
    showCheck({ bids: ex.bids, avg: ex.avg, blocker: ex.blocker, url: ex.url, nda: !!ex.nda, page: "project", client: ex.client, budget: ex.budget });
    outcome.title = ex.title;
    bidProject = { path: pagePath(projectPage(ex.url || flTab.url)), id: ex.projectId || "" };
    if (ex.client) log(clientLine(ex.client));
    if (autoRun) {
      // Freelancer shows the bid count a moment after the project: auto bid's bid limit needs it.
      if (ex.bids == null && Number(settings.autoMaxBids) > 0) {
        for (let i = 0; i < 10 && ex.bids == null; i++) {
          await sleep(400);
          checkStop();
          const c = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:check" }), 3000);
          if (c && c.ok && c.bids != null) ex.bids = c.bids;
        }
        if (ex.bids == null) log(`Auto: the project's bid count is not shown, so the limit of ${settings.autoMaxBids} bids could not be checked; going on`, "warn");
      }
      const skip = (await bidStartedOn(bidProject.path)) ? { text: "a bid on it was already started (in this or another tab)" } : autoSkip(ex);
      if (skip) {
        outcome.skipped = skip.text;
        outcome.fatal = !!skip.fatal;
        log(`Auto: skipped "${ex.title}": ${skip.text}`, "warn");
        setStatus(`Auto: skipped "${ex.title}" (${skip.text}).`);
        return outcome;
      }
    }
    if (ex.blocker) throw new Error(noticeText(ex.blocker));
    // Your client filter (Settings > Client filter): stopped before the AI is asked. Strong
    // Bid (v1.19.1, the user: "bid even though the project is not a good fit for the
    // filters"): not checked, only said in the log. Freelancer's own limits still apply.
    const filtered = clientBlock(ex.client, ex.budget, ex.formType);
    if (filtered && opts.strong) log("Strong Bid: your client filter is not used for this bid (it says: " + filtered.message.replace(/ \(Settings > Client filter\)\.$/, "") + ")", "warn");
    else if (filtered) throw Object.assign(new Error(filtered.message), { plain: true });
    // A country with a budget rule that lets this project through: said in the log.
    const cr = ex.client && ex.client.country ? countryRules().find((x) => normCountry(x.country) === normCountry(ex.client.country)) : null;
    if (cr) {
      const bp = ex.budget ? flParseBudget(ex.budget) : null;
      const shown = (ex.budget || "").replace(/\s+/g, " ").trim();
      log(`Client filter: ${ex.client.country}: ${ruleWords(cr)}; this project's budget ` + (bp && bp.min != null && FILTER_RATE[bp.currency] ? `(${shown}) is in`
        : shown ? `(${shown}) could not be read in USD, so it was not checked` : "is not shown, so it was not checked"), "ok");
    }
    if (!ex.hasProposal) {
      if (ex.nda) {
        await openNda(flTab, ex);
        throw Object.assign(new Error("Sign the NDA in the new tab. This page shows no bid form before that: then reload it and press Start."), { plain: true });
      }
      if (ex.idRequired) throw new Error("Verify your ID on this project first");
      showNotice({ kind: "noform", message: NO_FORM_TEXT });
      throw new Error(NO_FORM_TEXT);
    }
    const minChars = ex.minChars || MIN_PROPOSAL;
    const budget = flParseBudget(ex.budget);
    const type = ex.formType || (budget.hourly ? "hourly" : "fixed");
    const plan = flPlanBid(budget, type, rules());
    // A project that cannot be priced is not an error of auto bid (3 in a row stop it).
    if (plan.error) throw Object.assign(new Error(plan.error + ". Budget text: " + (ex.budget || "not found")), autoRun ? { plain: true } : {});
    // From here on the bid is under way: no other tab's auto bid takes this project.
    await noteBidStarted(bidProject.path);
    outcome.started = true;
    plan.summary = type === "hourly"
      ? `${plan.price} ${plan.currency}/hour, ${plan.period} hrs/week${plan.note}`
      : `${plan.price} ${plan.currency}, ${plan.period} days${plan.note}`;
    log(`${ex.title} | ${ex.budget} | ${type}`);
    log("Bid: " + plan.summary);
    checkStop();

    // 2) proposal and clarification post from ChatGPT, in the chat that is open
    setStatus("2/7 Connecting to " + AI() + "...");
    const gptPing = await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
    gptOnScreen = gptPing.visible;
    if (!gptPing.visible) { await focusTab(gptTab); switched = true; }
    // An AI tab other than the one the run started with (a new chat in a new tab, see
    // freshChat): connected, and brought to the front when it is behind the Freelancer page.
    const useTab = async (tab) => {
      const p = await ping(tab, "content/chatgpt.js", "cgpt:ping");
      gptOnScreen = p.visible;
      if (!p.visible) { await focusTab(tab); switched = true; }
      return tab;
    };
    // The chat on screen, before the bid:
    // - a new, empty chat (no chat address: the site's home page, a ChatGPT project's page,
    //   a tab the box just opened) gets your bid strategy first (see startEmpty), also your
    //   strategy copied from a deleted chat that its replacement did not get;
    // - a chat the last bid failed in, even after a new chat, is replaced now (see freshChat);
    // - New chat every newChatAfter bids (made after the bid that fills a chat, see the end):
    //   a chat that already holds that many is renewed now.
    // Anything here that goes wrong gets a new chat once (see freshChat), as the bid does.
    {
      const was = gptTab.id;
      try {
        const st = await chatCall(gptTab, { type: "cgpt:state" }, "2/7 " + AI());
        const { aiFailChat: failed } = await ext.storage.session.get({ aiFailChat: null });
        if (!st.chat) await startEmpty(gptTab, "2/7 New " + AI() + " chat");
        else {
          const { strategyPending: pending } = await ext.storage.local.get({ strategyPending: "" });
          if (pending) await ext.storage.local.set({ strategyPending: "" });
          if (failed && failed.ai === settings.ai && failed.path === st.path) {
            await ext.storage.session.remove("aiFailChat");
            log(`The last bid failed in this ${AI()} chat (${failed.why}): a new chat before this bid`, "warn");
            gptTab = await freshChat(gptTab, `the last bid failed in this chat: ${failed.why}`, flTab);
          } else if (newChatOn()) {
            const bids = Math.max(st.bids, (await chatCounts())[st.path] || 0);
            if (bids >= settings.newChatAfter) {
              log(`This ${AI()} chat already holds ${bids} bids (new chat every ${settings.newChatAfter}): a new chat before this bid`, "warn");
              try {
                const f = await renewChat(gptTab, st.path, "2/7 New " + AI() + " chat");
                rememberChat(f.path);
                log(`New ${AI()} chat ready (the old one deleted): ${AI()} answered your first message in ${secs(f.ms || 0)} s`, "ok");
              } catch (e) {
                // Not deleted: the bid goes to the same chat. Deleted: a new chat as below.
                if (e.message === "Stopped" || e.deleted) throw e;
                log("No new " + AI() + " chat: " + e.message + ". This bid goes to the same chat.", "warn");
                chatNote = ` (New ${AI()} chat not made: ${e.message})`;
              }
            }
          }
        }
      } catch (e) {
        if (e.message === "Stopped") throw e;
        gptTab = await freshChat(gptTab, e.message, flTab);
      }
      if (gptTab.id !== was) await useTab(gptTab);
      checkStop();
    }
    // The proposal early only while the ChatGPT pane is on screen. A ChatGPT tab brought
    // to the front for this bid gives its whole answer first, so the box goes there and
    // back once (a tab in the background may not show what ChatGPT writes).
    let early = postEarly && !switched;
    const askedAt = Date.now();
    log(`Prompt ready ${secs(askedAt - startedAt)} s after Start`);
    // When the chat cannot write it (an error instead of an answer, a limit, no answer, an
    // answer that cannot be used): a new chat with your bid prompt, and the bid asked for
    // once more there (see freshChat).
    let ref, marker, reply, bid;
    let shortened = null;   // the answer to the follow-up that shortened the proposal
    for (let attempt = 1; ; attempt++) {
      ref = Date.now().toString(36);
      marker = "ref:" + ref;
      try {
        const label = "2/7 " + AI() + (attempt > 1 ? " (new chat)" : "");
        try {
          reply = await askChatGPT(gptTab, buildPrompt(ex.text, ex.url, ref, minChars), marker, label, early ? "questions" : "");
          bid = parseReply(reply.text, reply.partial);
        } catch (e) {
          // An answer the box cannot read: asked for once more in the same chat, in the format.
          if (!FORMAT_ERROR.test(e.message)) throw e;
          ({ ref, marker, reply, bid } = await askReformat(gptTab, ex.url, minChars, label, early ? "questions" : "", e.message));
        }
        checkWritten(bid, minChars);
        // Over Freelancer's limit: ChatGPT shortens it once, in the same chat. The first
        // answer is finished before that message, and its post is kept. A full chat or an
        // error here gets a new chat like the first answer.
        if (bid.proposal.length > MAX_PROPOSAL) {
          log(`The proposal is ${bid.proposal.length} characters, Freelancer accepts at most ${MAX_PROPOSAL}: asking ${AI()} to shorten it`, "warn");
          let questions = bid.questions;
          if (reply.partial) {
            // A post that could not be read is no post (the bid goes on without it); a chat
            // that turned full meanwhile is not.
            questions = await restOfAnswer(gptTab, marker).then((r) => { try { return parseReply(r.text).questions; } catch (e) { return ""; } },
              (e) => { if (e.message === "Stopped" || CHAT_FULL.test(e.message)) throw e; return ""; });
            reply.partial = false;
          }
          checkStop();
          const sref = Date.now().toString(36);
          shortened = await askChatGPT(gptTab, buildShorten(ex.url, sref, bid.proposal.length, minChars), "ref:" + sref, "2/7 " + AI() + " (shortening)");
          checkStop();
          bid = parseReply(shortened.text);
          bid.questions = questions || bid.questions;
        }
        break;
      } catch (e) {
        // Anything but Stop: a new chat, and the bid asked for there once more. Failed there
        // too: the error stands, and the next Start replaces this chat before its bid.
        if (e.message === "Stopped") throw e;
        if (attempt > 1) {
          await markFailed(gptTab, e.message);
          throw new Error(`${AI()} failed again in a new chat: ${e.message}`);
        }
        shortened = null;
        const was = gptTab.id;
        gptTab = await freshChat(gptTab, e.message, flTab);
        if (gptTab.id !== was) { await useTab(gptTab); early = postEarly && !switched; }
        checkStop();
      }
    }
    // Bids in this chat, this one included: the page's count, or the box's own if higher.
    chatPath = (shortened && shortened.path) || reply.path || "";
    rememberChat(chatPath);
    chatCount = (reply.chatBids || 0) + 1 + (shortened ? 1 : 0);
    if (newChatOn() && chatPath) chatCount = Math.max(chatCount, await countBid(chatPath));
    reply.chatBids = chatCount - 1;
    if (reply.typedMs != null) {
      const writing = reply.firstMs != null
        ? `started writing ${secs(reply.firstMs)} s after sending, done ${secs(reply.answerMs - reply.firstMs)} s later`
        : `answer in ${secs(reply.answerMs)} s`;
      log(`${AI()}: prompt typed in ${secs(reply.typedMs)} s, sent in ${secs(reply.sentMs)} s (${reply.sentBy}), ${writing}` +
        (reply.via ? `, read from the ${reply.via}` : "") + (reply.model ? `, model "${reply.model}"` : "") + (reply.skipped ? ", its thinking skipped" : ""));
      showTiming(reply);
      // The rest of the time is ChatGPT's own; say what makes it faster.
      if (reply.firstMs > 8000) log(`${AI()} needed ${secs(reply.firstMs)} s before writing. ` + (settings.ai === "deepseek" ? "With DeepThink off, DeepSeek starts sooner." : "A ChatGPT model without \"Thinking\" starts sooner."), "warn");
    }
    checkStop();
    if (reply.partial) {
      rest = restOfAnswer(gptTab, marker);
      rest.then(() => { restDone = true; }, () => { restDone = true; });
    }
    // Clarification question on, but the answer has none: asked for once in the same chat.
    // Now when the ChatGPT tab is in front for this bid anyway (review on, or a ChatGPT tab
    // brought to the front); review off with its pane on screen: while the bid goes on (qWait).
    let asked = false;
    if (settings.clarify && !rest && !bid.questions && (review || switched)) {
      bid.questions = await askQuestion(gptTab, flTab, true, ex.url, "2/7 " + AI() + " (clarification question)");
      chatCount++;
      asked = true;
      checkStop();
    }
    if (switched) { await focusTab(flTab); switched = false; }
    checkBid(bid, minChars);
    if (!settings.clarify) bid.questions = "";
    if (postEarly && (rest || (!bid.questions && !asked))) {
      // The rest of the answer (a part that cannot be read is no question), then one
      // follow-up if it has none.
      const fromRest = !rest ? Promise.resolve("") : rest.then((r) => {
        try { return parseReply(r.text).questions; }
        catch (e) {
          // The advice in these messages is for a bid that was not filled; this one is.
          log("The clarification part of " + AI() + "'s answer could not be used: " + e.message.replace(/\s*(nothing was filled|press start)[\s\S]*$/i, ""), "warn");
          return "";
        }
      }, (e) => {
        if (e.message === "Stopped") throw e;
        if (CHAT_FULL.test(e.message)) chatFullAt = Date.now();
        log("The clarification part of " + AI() + "'s answer could not be used: " + e.message.replace(/\s*(nothing was filled|press start)[\s\S]*$/i, ""), "warn");
        return "";
      });
      qWait = fromRest.then((t) => (t || stopRequested || ended ? t :
        askQuestion(gptTab, flTab, true, ex.url, "").then((q) => { chatCount++; return q; })));
      qWait.then(() => { qWaitDone = true; }, () => { qWaitDone = true; });
    }
    showLast(plan, bid);
    log(`Proposal: ${bid.proposal.length} chars` + (bid.questions ? ", 1 clarification post" :
      qWait ? ", " + AI() + (rest ? " goes on with the clarification post" : " writes the clarification post") + " (posted as soon as it is written)" : "") +
      `, ${AI()} took ${secs(Date.now() - askedAt)} s`);

    // The bid must go to the project we read (its other tabs are the same project).
    if (projectPage((await ext.tabs.get(flTab.id)).url) !== projectPage(flTab.url)) throw new Error("The Freelancer tab moved to another page");

    // The clarification question goes up as soon as it is written. A board problem never
    // stops the bid: it is said in the log, while paused and in the last status, and when
    // nothing could be sent it is tried once more (at Continue, after your own Place Bid,
    // or after the bid).
    const paused = review || !!ex.nda;
    let qText = bid.questions;   // the question, once written ("" for none)
    let qState = "";             // "done" (posted, already up, none, not possible) or "retry"
    let boardDone = "";          // what became of the question, for the last status (see doneText)
    let pauseNote = "";          // the question's state, shown while paused
    const takeQuestion = async () => { qText = await qWait; qWait = null; checkStop(); };
    const putUp = async (label, later) => {
      if (!qText) { boardDone = noQuestion(); pauseNote = " " + AI() + " wrote no clarification question."; qState = "done"; return; }
      bid.questions = qText;
      showLast(plan, bid);
      const r = await postQuestion(flTab, qText, startedAt, label, later);
      qState = r.state;
      boardDone = r.end;
      pauseNote = r.note;
      checkStop();
    };
    // Review on: the question goes up first, before the bid form is filled. You check the
    // bid while the box waits and may place it yourself, and Freelancer then takes the page
    // to the project's Proposals tab, which would cut a post still under way short.
    const postFirst = settings.clarify && review;
    if (postFirst) await putUp("3/7 ", "Continue");

    // 3+4) proposal, price, timeline
    setStatus("3-4/7 Filling the bid form...");
    const fillAt = Date.now();
    const filled = await call(flTab.id, { type: "fl:fill", proposal: bid.proposal, price: plan.price, period: plan.period, project: bidProject }, 20000);
    log(`Filled in ${secs(Date.now() - fillAt)} s: proposal ${filled.chars} chars, ` + (filled.tabbed ? "Tab pressed" : "Tab blocked by the page") +
      `, price ${filled.price}, timeline ${filled.period}`);
    if (filled.retried) log("Freelancer did not take the proposal the first time; entered it again, now accepted", "warn");
    // Freelancer's own messages under the fields (e.g. a bid over what a new account
    // may bid): the bid would be refused, so it is not placed.
    if (filled.errors && filled.errors.length) {
      const why = "Freelancer shows: " + filled.errors.join(" | ");
      if (!review) throw new Error(why + ". Nothing was submitted.");
      log(why + ". Fix it on the page before Continue.", "warn");
    }
    checkStop();

    // 4) optional upgrades: each one on the page is ticked or unticked as in the panel
    setStatus("4/7 Setting the bid upgrades...");
    const want = {};
    want.sponsored = false;
    want.highlight = false;
    for (const id in UPGRADE_BOXES) want[UPGRADE_BOXES[id]] = settings[id];
    if (pick) Object.assign(want, pick);
    const up = await call(flTab.id, { type: "fl:upgrades", want, project: bidProject }, 15000);
    const wanted = Object.keys(want).filter((k) => want[k]);
    if (!up.found) {
      if (wanted.length) log("No Optional Upgrades on this page; " + wanted.join(", ") + " not added", "warn");
    } else {
      const name = (u) => u.name[0].toUpperCase() + u.name.slice(1);
      log("Upgrades: " + up.list.map((u) => name(u) + " " + (!u.found ? "not offered" : (u.on ? "on" : "off") + (u.cost ? " (" + u.cost + ")" : ""))).join(", "));
      for (const u of up.list) {
        if (!u.found) { if (want[u.name]) log(name(u) + " is not offered on this project, not added", "warn"); continue; }
        if (u.on === want[u.name]) continue;
        // Review: you can untick it yourself while the box waits for you.
        if (u.on && !paused) throw new Error(name(u) + " is ticked on the page and could not be unticked. Nothing was submitted.");
        if (u.on) { log(name(u) + " is ticked on the page and could not be unticked: untick it by hand before Continue (it costs money)", "warn"); continue; }
        log(name(u) + " could not be ticked" + (u.disabled ? " (disabled on this project)" : "") + (review ? "; tick it by hand before Continue" : ""), "warn");
      }
    }
    checkStop();

    // 5+6) review off: the question now when ChatGPT has written it, else the moment it
    // has it while the box waits for the Place Bid time, or right after the bid when that
    // comes first (step 8).
    if (settings.clarify && !postFirst) {
      // Paused (an NDA to sign, review off): ChatGPT is about done with the question, and
      // the wait for you may be long, so it goes up first.
      if (qWait && (qWaitDone || paused)) {
        if (!qWaitDone) setStatus("5-6/7 " + AI() + ": finishing the clarification question...");
        await takeQuestion();
      }
      if (!qWait) await putUp("5-6/7 ", paused ? "Continue" : "after the bid");
    }

    // An NDA to sign: Freelancer refuses the bid until it is signed, so the box does not
    // click Place Bid; it opens the NDA and waits for you, like Pause for review.
    if (ex.nda) await openNda(flTab, ex);
    let mine = { byHand: false };
    // The Place Bid countdown stands still while the box is paused (v1.18.4): after Continue
    // it waits the seconds that were left when the pause began (pausedMs is added to it).
    let pausedMs = 0;
    if (paused) {
      // Auto bid waits here as Start does (other tabs wait for this bid).
      if (autoRun) showAuto(ex.nda ? "Auto: waiting for you to sign the NDA and place the bid (or press Continue)" : "Auto: waiting for your review: press Continue (or click Place Bid yourself)", true);
      const pauseFrom = Date.now();
      const left = Math.max(0, startedAt + placeBidAt(ageOf(ex)) * 1000 - pauseFrom);
      const leftNote = left >= 1000 ? ` After Continue, Place Bid waits the ${Math.ceil(left / 1000)} s left.` : "";
      mine = await pause(flTab, (ex.nda ? "Sign the NDA in the new tab, then click Place Bid (or press Continue)." : "Check the bid, then press Continue (or click Place Bid yourself).") + pauseNote + leftNote);
      pausedMs = Date.now() - pauseFrom;
      checkStop();
      if (!mine.byHand && left >= 1000) log(`Continue after ${secs(pausedMs)} s of review: the countdown stood still meanwhile, ${Math.ceil(left / 1000)} s of it left`);
      if (!mine.byHand) {
        const r = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 3000);
        const refused = !!(r && r.ok && r.failed && r.failed !== mine.failedAtStart);
        if (r && r.ok && r.handClick && !refused) {
          // Your Place Bid during the pause, still on its way: not clicked again.
          mine.handAt = Date.now() - r.handClick;
        } else if (r && r.ok && r.handClick) {
          // Continue: your Place Bid click during the pause was refused (e.g. the NDA was not
          // signed yet). You may have clicked again a moment ago (after signing): looked at
          // once more after 3 s; a newer click of yours, or your bid showing, is yours, and
          // the box does not click (v1.19.4).
          const t1 = Date.now();
          await sleep(3000);
          checkStop();
          const r2 = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:ownBid" }), 3000);
          if (r2 && r2.ok && (r2.placed || (r2.handClick && r2.handClick < r.handClick + (Date.now() - t1) - 1000))) {
            mine.handAt = Date.now() - (r2.handClick || 0);
            log("You clicked Place Bid again after Freelancer refused your first click: the box does not click it");
          } else {
            // The reset must arrive, else the box would take your old click for a new one.
            try { await call(flTab.id, { type: "fl:handReset" }, 5000); }
            catch (e) { await call(flTab.id, { type: "fl:handReset" }, 5000); }
            log("Your Place Bid click during the pause was refused by Freelancer (" + r.failed.slice(0, 120) + "); after Continue the box clicks it");
          }
        }
      }
    }

    // 6) at Continue, a question that could not be posted before the pause: what its box
    // holds now (you may have changed it), typed again first when the box is empty or gone.
    // Whatever happens, the bid goes on.
    if (qState === "retry" && paused && !mine.byHand) {
      setStatus("6/7 Posting the clarification question...");
      try {
        const posted = await call(flTab.id, { type: "fl:clarifyPost", retype: qText, project: bidProject }, 60000, false);
        boardDone = postedText(posted, startedAt);
      } catch (e) {
        boardDone = notPosted(e.message);
      }
      qState = "done";
      await sleep(200);
      checkStop();
    }

    // 7) Place Bid, after the wait for this project's bid count (read again now if
    // it was still loading at Start). Not when you placed it yourself while paused.
    let placed;
    let bidsBefore = ex.bids;   // the bid count before this bid (see fl:afterBid)
    // The clarification question goes up after the bid (step 8): ChatGPT had not written it
    // by the Place Bid time, or nothing could be sent before the bid (review off), or you
    // placed the bid yourself while paused before it could be posted.
    const afterBidPost = () => settings.clarify && (!!qWait || (qState === "retry" && (!paused || mine.byHand)));
    if (mine.byHand) {
      placed = { confirmed: true };
      log(`You placed the bid, ${secs(Date.now() - startedAt)} s after Start`, "ok");
      if (!afterBidPost()) setStatus(doneText(boardDone));
    } else if (mine.handAt) {
      // You clicked Place Bid during the pause and pressed Continue before Freelancer showed
      // the bid: the box only checks it (never a second click).
      placed = await handPlaced(flTab, { at: mine.handAt }, startedAt, mine.failedAtStart || "");
    } else {
      // New or not, read once more now (the header may have loaded since the project was read).
      const now = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:check" }), 10000);
      if (bidsBefore == null && now && now.ok) bidsBefore = now.bids;
      const aged = now && now.ok && now.avg != null ? !!now.avg : ageOf(ex);
      // Your time for it: Place Bid is clicked once, at that time.
      const waitSec = placeBidAt(aged);
      log((aged == null ? `New or not could not be read, so Place Bid ${waitSec} s after Start (the longer of your two times)`
        : aged ? `"Average bid" shown (other freelancers bid on it), so Place Bid ${waitSec} s after Start`
        : `A new project (no "Average bid"${bidsBefore != null ? ", " + bidsBefore + " bids" : ""}), so Place Bid ${waitSec} s after Start`));
      const at = startedAt + (waitSec || 0) * 1000 + pausedMs;
      // Your own Place Bid click during the countdown stops it (see watchHand).
      const hand = watchHand(flTab);
      let waitSaid = false;
      const sayWait = () => {
        if (waitSaid || Date.now() >= at) return;
        waitSaid = true;
        log(`Waiting ${Math.ceil((at - Date.now()) / 1000)} s so Place Bid is clicked ${waitSec} s after Start` + (pausedMs >= 1000 ? `, not counting the ${Math.round(pausedMs / 1000)} s paused` : ""));
      };
      // Review off: the question goes up the moment ChatGPT has it, also during this wait
      // (a post under way finishes before Place Bid).
      try {
      if (qWait && !qWaitDone && Date.now() < at) {
        sayWait();
        await waitForBidTime(at, Promise.race([qWait, hand.seen]));
      }
      // The Place Bid time came while ChatGPT still writes the question: it gets a few
      // seconds more (it usually needs well under one), so the question still goes up
      // first; a post after the bid must wait for Freelancer's update (up to about 7 s).
      if (qWait && !qWaitDone && !hand.got) {
        setStatus("6/7 " + AI() + ": finishing the clarification question...");
        await Promise.race([qWait.then(() => {}, () => {}), sleep(QUESTION_GRACE), stopper.promise, hand.seen]);
        checkStop();
        if (!qWaitDone && !hand.got) log(`${AI()} had not finished the clarification question ${QUESTION_GRACE / 1000} s after the Place Bid time: the bid goes first, the question right after it`);
      }
      if (qWait && qWaitDone) {
        await takeQuestion();
        await putUp("6/7 ", "after the bid");
      }
      if (!hand.got) {
        sayWait();
        await waitForBidTime(at, hand.seen);
      }
      } finally { hand.stop(); }
      if (hand.got) placed = await handPlaced(flTab, hand.got, startedAt, hand.failedBefore);
      else {
        setStatus("7/7 Placing the bid...");
        // The values go along: Freelancer can reset its form while we wait (its data
        // reloads, or you opened another tab of the project), and then they are filled in
        // again right before the click. In review mode the page is left as you checked it
        // (you may have changed it by hand); only a form that was started over (its
        // proposal box empty) is filled again; so is a form you checked while an NDA was
        // signed (paused). The upgrades go along too: a form that was reset gets them again.
        // project: the click happens only on the project read (see bidProject).
        const expect = { proposal: bid.proposal, price: plan.price, period: plan.period, ifEmpty: paused, want, project: bidProject };
        // "This project already has your bid": you clicked Place Bid yourself meanwhile (or
        // Freelancer was slow to show the first click's bid). The bid is in.
        const place = async (more) => {
          // Stop pressed just before: the page is not asked to click at all.
          checkStop();
          flTabPlacing = flTab.id;
          try { return Object.assign(await call(flTab.id, Object.assign({ type: "fl:placeBid" }, expect), 90000, false), more); }
          catch (e) {
            if (/stopped before place bid/i.test(e.message || "")) throw new Error("Stopped");
            if (/clicked Place Bid yourself/i.test(e.message || "")) return Object.assign(await handPlaced(flTab, { at: Date.now() }, startedAt, hand.failedBefore), more, { hand: true });
            if (!/already has your bid/i.test(e.message || "")) throw e;
            return Object.assign({ confirmed: true, already: true }, more);
          } finally { flTabPlacing = null; }
        };
        const clicks = [Date.now()];   // when Place Bid was clicked (about), for the log
        placed = await place({});
        if (placed.hand) { /* logged by handPlaced */ } else if (placed.already) log("The project already has your bid (placed on the page meanwhile): Place Bid was not clicked again", "ok");
        if (placed.restored && placed.restored.length) log("Freelancer had reset the bid form (" + placed.restored.join(", ") + "); filled it again before Place Bid" +
          (placed.upgradesAgain && placed.upgradesAgain.length ? "; " + placed.upgradesAgain.join(", ") + " could not be ticked again" : ""), "warn");
        if (!placed.already && !placed.hand) log("Clicked \"" + placed.button + "\"");
        if (placed.attempts > 1) log("First Place Bid click failed (" + placed.firstError + "); saved the proposal again and clicked once more", "warn");
        // Freelancer's "You appear to be bidding too fast" (its own limit, which can change):
        // the box never clicks again (v1.18.1, see placeBidAt) and never changes your times; the
        // form stays filled, so you can click Place Bid yourself a little later.
        if (placed.confirmed) {
          log(`Bid placed, ${secs(Date.now() - startedAt)} s after Start`, "ok");
          if (!afterBidPost()) setStatus(doneText(boardDone));
        } else if (placed.failed) {
          // Freelancer refused it ("Failed to create bid" and its reason): no bid.
          const parts = [];
          for (const e of placed.errors || []) {
            const t = String(e || "").replace(/^\s*failed to create bid\s*/i, "").trim();
            if (!t || parts.some((p) => p.includes(t))) continue;
            for (let i = parts.length - 1; i >= 0; i--) if (t.includes(parts[i])) parts.splice(i, 1);
            parts.push(t);
          }
          const why = (parts.join(" | ") || "no reason shown").replace(/[.\s]+$/, "");
          throw new Error("Freelancer refused the bid (\"Failed to create bid\"): " + why + "." + (placed.tooFast
            ? ` Place Bid was clicked once, ${secs(clicks[0] - startedAt)} s after Start, and not again. The bid is still filled in: click Place Bid yourself in a few seconds, or set a longer time in Settings > Place Bid timing.`
            : ""));
        } else {
          const why = [placed.dialog, ...(placed.errors || [])].filter(Boolean).join(" | ");
          log("Clicked Place Bid but could not confirm it. " + why, "warn");
          setStatus("Clicked Place Bid. Check the page to confirm it went through.");
        }
      }
    }

    if (placed.byHand && !placed.hand && !mine.byHand) {
      if (placed.confirmed) { log(`Bid placed (by you), ${secs(Date.now() - startedAt)} s after Start`, "ok"); if (!afterBidPost()) setStatus(doneText(boardDone)); }
      else { log("You clicked Place Bid yourself, but the bid could not be confirmed in 15 s", "warn"); setStatus("You clicked Place Bid. Check the page to confirm it went through."); }
    }
    outcome.placed = !!placed.confirmed;
    // 8) the clarification post right after the bid (see afterBidPost). The bid is in
    // whatever happens here, so a problem is a warning, not an error.
    if (afterBidPost() && !placed.confirmed) log("The clarification question was not posted, as the bid could not be confirmed", "warn");
    else if (afterBidPost()) {
      try {
        // Freelancer updates the project after a bid, and that starts the board's form
        // over (text typed into it a moment earlier is lost): wait for it while ChatGPT
        // finishes the question.
        // The count right before the click (others may have bid during the wait).
        const before = placed.countBefore != null ? placed.countBefore : bidsBefore;
        const settled = call(flTab.id, { type: "fl:afterBid", bids: before, project: bidProject }, 15000);
        settled.catch(() => {});
        if (qWait) {
          if (!qWaitDone) setStatus("Bid placed. " + AI() + ": finishing the clarification question...");
          // Not for ever: the run (and auto bid) waits meanwhile.
          const got = await Promise.race([qWait.then((t) => ({ t }), (e) => { throw e; }), sleep(QUESTION_AFTER_LIMIT).then(() => null), stopper.promise]);
          if (got) { qText = got.t; qWait = null; checkStop(); }
          else {
            log(`${AI()} had not finished the clarification question ${QUESTION_AFTER_LIMIT / 1000} s after the bid: not posted`, "warn");
            await quick(ext.tabs.sendMessage(gptTab.id, { type: "cgpt:abort", from: myTabId }), 2000);
            qText = "";
            qWait = null;
            boardDone = notPosted(`${AI()} had not finished it ${QUESTION_AFTER_LIMIT / 1000} s after the bid`);
          }
        } else if (mine.byHand && mine.boardValue) {
          // Your own Place Bid while paused: what the board's box held then (you may have
          // changed it).
          qText = mine.boardValue;
        }
        if (!qText) boardDone = boardDone || noQuestion();
        else {
          bid.questions = qText;
          showLast(plan, bid);
          setStatus("Bid placed. Waiting for Freelancer to update the page...");
          const s = await settled.catch(() => null);
          checkStop();
          if (s && !s.noBoard) log((s.countUp ? "Freelancer updated the page after the bid (bid count up)" : "The bid count did not change on the page") +
            `; typing the question ${secs(s.ms)} s after the bid`);
          boardDone = (await postQuestion(flTab, qText, startedAt, "Bid placed. ", "")).end;
        }
        setStatus(doneText(boardDone));
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        if (msg === "Stopped") {
          log("Stopped after the bid was placed; no clarification question posted", "warn");
          setStatus("Stopped after the bid was placed; no clarification question posted.");
        } else setStatus(doneText(notPosted(msg)));
      }
    }
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log(msg, e && e.plain ? "warn" : "err");
    setStatus(msg === "Stopped" ? "Stopped." : e && e.plain ? msg : "Error: " + msg);
    outcome.error = msg;
    outcome.plain = !!(e && e.plain);
    outcome.stopped = msg === "Stopped";
    outcome.fatal = AUTO_FATAL.test(msg);
    // Back to the Freelancer page if ChatGPT was brought to the front for this run.
    if (switched && flTab) { try { await focusTab(flTab); } catch (err) {} }
  } finally {
    ended = true;
    // A clarification post still being written when the run ended early: stop it, so
    // it never runs alongside the next bid.
    if ((rest && !restDone) || (qWait && !qWaitDone)) {
      await quick(ext.tabs.sendMessage(gptTab.id, { type: "cgpt:abort", from: myTabId }), 2000);
      await quick(qWait || rest, 3000);
    }
    // The bid that fills the chat (newChatAfter bids): a new chat for the next bids, ready
    // before the next Start. Not after Stop.
    if (chatNote) setStatus($("status").textContent + chatNote);
    // A chat found full by a follow-up message in this bid (the bid went in without its
    // question): replaced now, with your bid prompt (Settings > Bid Strategy) or your bid
    // strategy copied from it.
    const fullNow = chatFullAt >= startedAt;
    if (gptTab && !stopRequested && (fullNow || (newChatOn() && chatCount >= settings.newChatAfter))) {
      await newChatAfterBid(gptTab, flTab, chatPath, chatCount, gptOnScreen, fullNow);
    }
    // Stop pressed at any point (also during Place Bid, the question after the bid or the
    // new chat, which finish what they started): auto bid stops too.
    if (stopRequested) outcome.stopped = true;
    bidProject = null;
    if (beat) clearInterval(beat);
    if (lockId) await quick(freeLock(lockId), 4000);
    stopper = null;
    setRunning(false);
    if (!autoRun && /NDA|verify your ID/i.test(outcome.error || "")) feedHoldUntil = Date.now() + 120000;
  }
  return outcome;
}

// ---------- copy buttons ----------

// The text of the last copy (also what "Click to copy" copies).
let lastCopy = "";
let copying = false;
// Copies text to the clipboard. After a long step (the chat loads its older messages)
// the browser may want a fresh click for that: then "Click to copy" shows.
async function copyText(text) {
  lastCopy = text;
  $("copyAgain").hidden = true;
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* below */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;left:-9999px;top:0;width:10px;height:10px";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (e) {}
  ta.remove();
  if (!ok) $("copyAgain").hidden = false;
  return ok;
}
$("copyAgain").addEventListener("click", async () => {
  const ok = await copyText(lastCopy);
  setStatus(ok ? "Copied." : "The browser did not let the box copy: try once more.");
});
// Between the project's details and your proposal in "Copy all" (the details text uses
// the same line between its own parts).
const COPY_SEP = "------------------------------------------------------------";
// kind: "details", "proposal", "all" (details + proposal), "chatAll" or "chatLast".
async function copyFromPage(kind) {
  if (running || copying || myTabId == null) return;
  copying = true;
  for (const id of COPY_BUTTONS) $(id).disabled = true;
  const what = { details: "the project details", proposal: "your proposal", all: "the project details", chatAll: "the whole chat", chatLast: "the client's latest messages" }[kind];
  setStatus(`Copying ${what}...` + (kind === "chatAll" ? " (loading older messages first)" : ""));
  try {
    await ping({ id: myTabId, title: "Freelancer" }, "content/freelancer.js", "fl:ping");
    const msg = kind === "details" || kind === "all" ? { type: "fl:details" } : kind === "proposal" ? { type: "fl:proposal" } : { type: "fl:chat", mode: kind === "chatAll" ? "all" : "last" };
    const r = await call(myTabId, msg, kind === "chatAll" ? 600000 : 60000);
    if (r.none) {
      setStatus(r.why);
      showToast(r.why);
      return;
    }
    let text = r.text, said;
    if (kind === "all") {
      // Then your proposal (each step opens the tab it needs and goes back after).
      setStatus("Copying your proposal...");
      const p = await call(myTabId, { type: "fl:proposal" }, 60000);
      if (p.none) {
        said = `the details of "${r.title}" only: ` + p.why.replace(/[.\s]+$/, "").replace(/^./, (c) => c.toLowerCase());
        showToast(p.why);
      } else {
        text += "\n\n" + COPY_SEP + "\n\nMY PROPOSAL\n\n" + p.text;
        said = `the details of "${r.title}" and your proposal (${p.text.length} characters)`;
      }
    } else {
      said = kind === "details" ? `the details of "${r.title}"` : kind === "proposal" ? `your proposal (${r.text.length} characters)` :
        `${r.count} message${r.count === 1 ? "" : "s"}` + (kind === "chatLast" ? " from the client after your last message" : "") +
        (r.top === false ? " (the chat's oldest messages did not load)" : "");
    }
    const ok = await copyText(text);
    setStatus((ok ? "Copied " : "Ready: ") + said + (ok ? "." : ". Click \"Click to copy\"."));
    if (r.noTime) log(`${r.noTime} message${r.noTime === 1 ? "" : "s"} without a time (only the day): Freelancer shows "Read on ..." for your last message instead of its time`);
  } catch (e) {
    setStatus("Error: " + e.message);
  } finally {
    copying = false;
    for (const id of COPY_BUTTONS) $(id).disabled = running;
  }
}
$("copyDetails").addEventListener("click", () => copyFromPage("details"));
$("copyProposal").addEventListener("click", () => copyFromPage("proposal"));
$("copyAll").addEventListener("click", () => copyFromPage("all"));
$("copyChatAll").addEventListener("click", () => copyFromPage("chatAll"));
$("copyChatLast").addEventListener("click", () => copyFromPage("chatLast"));
// Progress from the page while the chat loads its older messages.
ext.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== "fl:progress" || !copying || !sender.tab || sender.tab.id !== myTabId) return;
  setStatus("Copying: " + msg.text + "...");
});
// A notice that goes away by itself (e.g. no proposal of yours on this project).
function showToast(text) {
  const el = $("notice");
  if (!el.hidden && el.dataset.toast !== "1") return;   // a notice about the project stays
  el.hidden = false;
  el.textContent = text;
  el.className = "warn";
  el.dataset.toast = "1";
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { if (el.dataset.toast === "1") { el.hidden = true; el.dataset.toast = ""; } }, 6000);
}

// ---------- auto bid ----------

// The Manual / Auto switch is the same in every tab. While it is on (session storage
// autoTab: the tab it was switched on in; it ends with the browser):
// - every box looks at its own page: a project page opened after Auto was switched on,
//   that auto bid has not looked at yet, is checked and bid on when it fits (run with
//   auto: skipped when you bid on it already, it needs an NDA, or too few of its skills
//   are yours). One bid at a time across tabs (autoLock): they share the AI chat.
// - the tab it was switched on in also watches Freelancer's Updates counter and opens
//   each new project in its list there (that page is then checked like any other).
// Projects looked at are remembered (autoSeen), so none is bid on or skipped twice.
let autoOn = false;          // Auto is on (in any tab)
let autoWatch = false;       // this tab watches Freelancer's Updates
let autoLoopRunning = false;
let autoSeen = [];
let autoSeeded = false;      // the Updates list was read once since Auto was switched on
let autoMore = false;        // something was done: look again at once (no pause)
let autoFeedAgain = false;   // a project was looked at: read the Updates list again (more may wait)
let autoStarting = null;     // the switch-on in progress (startAuto runs once at a time)
let autoErrors = 0;          // errors in a row (3 stop auto bid)
let autoStats = { bids: 0, skipped: 0 };
// The project page this tab shows: its address, project ID and what it showed (sig) since
// when; done: the address whose visit auto bid has handled (see autoCheckPage).
let autoVisit = { path: "", id: "", sig: "", since: 0, done: "" };
let autoSoon = false;        // a page is settling: look again in half a second
let autoOpening = false;     // this tab is reading Updates / opening a project from it
let feedHoldUntil = 0;       // no project opened before this (a bid of yours here just ended in a stop you must act on)
const SEEN_MAX = 500;
// A project page's address without "/details" / "/proposals", a query or a trailing slash.
const pathOf = (url) => { try { return new URL(url).pathname.replace(/\/(details|proposals)\/?$/i, "").replace(/\/+$/, ""); } catch (e) { return ""; } };

function showAuto(text, warn) {
  $("autoLabel").textContent = autoOn ? "Auto" : "Manual";
  $("auto").checked = autoOn;
  const el = $("autoInfo");
  el.hidden = !text;
  el.textContent = text || "";
  el.className = warn ? "warn" : "";
}
const autoSummary = () => `${autoStats.bids} bid${autoStats.bids === 1 ? "" : "s"}, ${autoStats.skipped} skipped`;
const autoWaiting = () => (autoWatch ? "Auto: waiting for new projects" : "Auto: a new project opened in this tab is bid on when it fits") + ` · ${autoSummary()}`;
async function setAuto(on, why) {
  if (on && !mySkills().length) {
    showAuto("Auto bid needs your skills: Settings > Auto bid.", true);
    showMore(true);
    $("autoBox").open = true;
    $("auto").checked = false;
    return;
  }
  if (on) {
    log("Auto bid on: new projects (from Freelancer's Updates, or opened in any tab) are bid on when they fit your skills", "sep");
    await ext.storage.session.set({ autoTab: myTabId, autoStopWhy: "" });
    await startAuto(true);
  } else {
    // A bid still running in some tab keeps its lock until it ends (it frees it then).
    await ext.storage.session.set({ autoStopWhy: why || "" });
    await ext.storage.session.remove(["autoTab", "autoJob"]);
    stopAuto(why);
  }
}
// here: Auto was switched on just now, so the page this box shows is not new. Runs once
// at a time (the switch and the storage change both call it), and everything is ready
// before the loop starts.
function startAuto(here) {
  if (!autoStarting) autoStarting = doStartAuto(here).finally(() => { autoStarting = null; });
  return autoStarting;
}
async function doStartAuto(here) {
  const s = await ext.storage.session.get({ autoTab: null });
  if (s.autoTab == null) return;
  autoWatch = s.autoTab === myTabId;
  if (!autoOn) {
    const seen = (await ext.storage.local.get({ autoSeen: [] })).autoSeen || [];
    const t = await ext.tabs.get(myTabId).catch(() => null);
    autoSeen = seen;
    const p = t ? pathOf(t.url) : "";
    // The page you are on when you switch Auto on is not a new one; nor is a project page
    // auto bid has looked at already that loads again here (F5, a tab Chrome restores).
    if (/^\/projects\//.test(p) && (here || autoSeen.includes(p))) { markSeen(p); autoVisit.done = p; }
    autoErrors = 0;
    // The Updates list is read as "what was there before" only when Auto is switched on
    // here: this box loading again (the tab reloaded) must not take new entries for old.
    autoSeeded = !here;
    autoFeedAgain = false;
    autoStats = { bids: 0, skipped: 0 };
    autoOn = true;
  }
  showAuto(autoWaiting() + "...");
  autoLoop();
}
function stopAuto(why) {
  if (!autoOn) return;
  autoOn = false;
  autoWatch = false;
  log(why ? "Auto bid off: " + why : "Auto bid off (" + autoSummary() + ")", why ? "warn" : "sep");
  showAuto(why ? "Auto bid stopped: " + why : "", !!why);
}
$("auto").addEventListener("change", (e) => setAuto(e.target.checked));
// The switch moved in another tab (or auto bid stopped there).
ext.storage.onChanged.addListener((changes, area) => {
  if (area !== "session" || !changes.autoTab) return;
  if (changes.autoTab.newValue != null) startAuto(!autoOn);
  else if (autoOn) ext.storage.session.get({ autoStopWhy: "" }).then((s) => stopAuto(s.autoStopWhy));
});
// Kept in local storage for all tabs: what this tab adds is merged with what the others
// added (each tab never writes its own list over theirs).
// Projects a bid was started on (any tab, Start or auto), the last 300 for a day: auto
// bid never starts a second bid on one (another tab may have opened it before the bid).
async function noteBidStarted(path) {
  if (!path) return;
  const { bidStarted: l } = await ext.storage.local.get({ bidStarted: [] });
  const now = Date.now();
  const list = (Array.isArray(l) ? l : []).filter((x) => x && x.path !== path && now - x.at < 86400000).slice(-299);
  list.push({ path, at: now });
  await ext.storage.local.set({ bidStarted: list });
}
async function bidStartedOn(path) {
  if (!path) return false;
  const { bidStarted: l } = await ext.storage.local.get({ bidStarted: [] });
  return (Array.isArray(l) ? l : []).some((x) => x && x.path === path && Date.now() - x.at < 86400000);
}
async function markSeen(path) {
  if (!path || autoSeen.includes(path)) return;
  autoSeen.push(path);
  try {
    const stored = (await ext.storage.local.get({ autoSeen: [] })).autoSeen || [];
    mergeSeen(stored);
    await ext.storage.local.set({ autoSeen });
  } catch (e) { /* kept in this box; saved with the next one */ }
}
function mergeSeen(list) {
  autoSeen = [...new Set([...(list || []), ...autoSeen])].slice(-SEEN_MAX);
}
async function autoLoop() {
  if (autoLoopRunning) return;
  autoLoopRunning = true;
  let lastFeed = 0, fails = 0;
  try {
    while (autoOn) {
      if (!running && !copying && !continueWait) {
        try {
          const did = await autoCheckPage();
          if (!did && autoWatch && autoOn && !running) lastFeed = await autoWatchTick(lastFeed);
          fails = 0;
        } catch (e) {
          autoOpening = false;
          if (++fails >= 5) throw e;
          log("Auto: " + e.message + " (tried again in a moment)", "warn");
          await sleep(2000);
        }
      }
      // A page still settling is looked at again in half a second.
      for (let i = 0; i < (autoSoon ? 1 : 6) && autoOn && !autoMore; i++) await sleep(500);
      autoMore = false;
      autoSoon = false;
    }
  } catch (e) {
    if (autoOn) await setAuto(false, e.message);
  } finally {
    autoLoopRunning = false;
  }
}
// This tab's page: each time a project page is arrived at (a new visit), it is checked
// once it has settled, and bid on when it fits. Settled: the same project, bid form and
// notices for 1.5 s (Freelancer swaps a project in place, and for a moment the page can
// still show parts of the last one: a "Preferred Freelancers only" text from it once got
// a project you could bid on skipped), and the bid form there, or a reason not to bid, or
// 8 s gone by. A visit is checked once; coming back to a project checks it again (one
// you bid on, or whose skills are not yours, is skipped again at once, before any AI).
async function autoCheckPage() {
  // A tab the watching box opened to reply to a client answer is its job, not a new project.
  const r = await quick(ext.tabs.sendMessage(myTabId, { type: "fl:check" }), 4000);
  if (!r || !r.ok || r.build !== SCRIPT_BUILD) {
    await ping({ id: myTabId, title: "Freelancer" }, "content/freelancer.js", "fl:ping").catch(() => {});
    return false;
  }
  if (r.page !== "project" || !r.loaded) return false;
  const path = pathOf(r.url);
  if (!path || autoVisit.done === path) return false;
  // A new address that still shows the last project: Freelancer is still changing the page.
  if (path !== autoVisit.path && r.projectId && r.projectId === autoVisit.id) {
    // The last project handled: the page is still changing. Not handled yet: the same
    // project at its own address now (Freelancer rewrote it), checked there.
    if (autoVisit.done === autoVisit.path) { autoSoon = true; return false; }
    autoVisit.path = path;
  }
  const b = r.blocker;
  const sig = [r.projectId, b ? b.kind + (b.formShown ? "+form" : "") : "", r.hasForm, (r.skills || []).length, JSON.stringify(r.client || null), r.budget || "",
    r.bids == null ? "count?" : "count"].join("|");
  if (path !== autoVisit.path || sig !== autoVisit.sig) {
    autoVisit = { path, id: r.projectId, sig, since: Date.now(), done: autoVisit.done };
    autoSoon = true;
    return false;
  }
  const settled = Date.now() - autoVisit.since;
  // The bid count too, for the bid limit (a few seconds at most; run asks again).
  const countDue = r.bids == null && Number(settings.autoMaxBids) > 0 && settled < 4000;
  if (settled < 1500 || (!r.hasForm && !b && settled < 8000) || countDue) { autoSoon = true; return false; }
  autoVisit.done = path;
  markSeen(path);
  // A project the Updates watcher opened shows now (maybe at another address).
  const { autoJob } = await ext.storage.session.get({ autoJob: null });
  if (autoJob && autoJob.tabId === myTabId) { markSeen(autoJob.path); await ext.storage.session.remove("autoJob"); }
  log(`Auto: new project on this page: ${r.title || path}`);
  await autoBid(r);
  autoMore = true;
  autoFeedAgain = true;
  return true;
}
// The tab Auto was switched on in: Freelancer's Updates counter, and its list when it
// has new projects.
async function autoWatchTick(lastFeed) {
  const u = await quick(ext.tabs.sendMessage(myTabId, { type: "fl:updates" }), 3000);
  if (!u || !u.ok) return lastFeed;
  // A project it opened that never showed: given up after 40 s.
  const { autoJob } = await ext.storage.session.get({ autoJob: null });
  if (autoJob && autoJob.tabId === myTabId) {
    if (Date.now() - autoJob.at < 40000) return lastFeed;
    log(`Auto: the project did not open: ${autoJob.title}`, "warn");
    await markSeen(autoJob.path).catch(() => {});
    autoFeedAgain = true;
    await ext.storage.session.remove("autoJob");
  }
  if (!u.button) {
    showAuto("Auto: Freelancer's Updates button (the folder icon) is not on this page; a project you open is still bid on when it fits.", true);
    return lastFeed;
  }
  // A bid in progress in any tab (also one paused for your review, an NDA, a reply to a
  // client): no new project is opened meanwhile, so nothing takes the page away from it.
  // The Updates list is read again as soon as that bid has ended (v1.19.4, the user,
  // 2026-11-22: "in the middle of the bidding ... it moves to the new project").
  if (await bidInProgress() || Date.now() < feedHoldUntil) {
    autoFeedAgain = true;
    showAuto(`Auto: a bid is in progress; new projects wait until it is done (Updates: ${u.count || 0}) · ${autoSummary()}`);
    return lastFeed;
  }
  showAuto(`${autoWaiting()} (Updates: ${u.count || 0}) · checked ${new Date().toLocaleTimeString()}`);
  // The counter, the first look after switching on, something just done (more may be
  // waiting), and a look every 10 minutes in case a count was missed.
  if (u.count > 0 || !autoSeeded || autoFeedAgain || Date.now() - lastFeed > 600000) {
    lastFeed = Date.now();
    autoFeedAgain = false;
    autoOpening = true;
    try { await autoFeed(); } finally { autoOpening = false; }
  }
  return lastFeed;
}
async function autoFeed() {
  let f;
  try { f = await call(myTabId, { type: "fl:feed" }, 15000); } catch (e) { autoFeedAgain = true; log("Auto: could not read Freelancer's Updates: " + e.message, "warn"); return; }
  if (f.none) { showAuto("Auto: " + f.why + "; waiting...", true); return; }
  const entries = f.entries || [];
  // Once per switch-on: the list did not open or holds no projects (page details for a fix).
  if (!entries.length && !autoFeed.said) { autoFeed.said = true; log("Auto: Freelancer's Updates list shows no projects (" + (f.diag || "") + ")", "warn"); }
  if (entries.length) autoFeed.said = false;
  // Only a read that shows the list: one that came back empty (slow, or the list did not
  // open) would leave the old entries unseen, and auto bid would bid on them later.
  if (!autoSeeded && entries.length) {
    // What was there (and read) before Auto was switched on is not new; unread entries are.
    for (const e of entries) if (!e.highlighted) markSeen(e.path);
    autoSeeded = true;
  }
  mergeSeen((await ext.storage.local.get({ autoSeen: [] })).autoSeen);
  const next = entries.find((e) => !autoSeen.includes(e.path));
  if (!next || !autoOn) { await quick(ext.tabs.sendMessage(myTabId, { type: "fl:feedClose" }), 3000); return; }
  // Reading the list takes a few seconds: a bid that started meanwhile (your Start here or
  // in another tab) keeps its page; the project stays unseen and is opened after that bid.
  if (await bidInProgress()) {
    await quick(ext.tabs.sendMessage(myTabId, { type: "fl:feedClose" }), 3000);
    autoFeedAgain = true;
    log(`Auto: new project in Updates: ${next.title}; a bid is in progress, so it is opened after that bid`);
    return;
  }
  log(`Auto: new project in Updates: ${next.title}`);
  showAuto(`Auto: opening "${next.title.slice(0, 60)}"...`);
  if (await bidInProgress()) { await quick(ext.tabs.sendMessage(myTabId, { type: "fl:feedClose" }), 3000); autoFeedAgain = true; return; }
  // Kept in session storage: if the page loads, the next page's box knows it.
  await ext.storage.session.set({ autoJob: { tabId: myTabId, path: next.path, title: next.title, at: Date.now() } });
  const g = await call(myTabId, { type: "fl:goto", path: next.path }, 45000).catch((e) => ({ error: e.message }));
  // This page goes away (the project loads in it); the box on the next page goes on.
  if (g.how === "load" || /message (channel|port) closed|receiving end does not exist/i.test(g.error || "")) return;
  if (g.error) { log(`Auto: the project did not open (${g.error}): ${next.title}`, "warn"); await markSeen(next.path).catch(() => {}); autoFeedAgain = true; await ext.storage.session.remove("autoJob"); return; }
  autoMore = true;   // the page is checked at once
}
// One bid at a time in all tabs (they share the AI chat): the lock { tabId, id, at } in
// session storage, held by one bid (its id), renewed every minute while that bid runs (it
// may wait for you: Pause for review, an NDA). One not renewed for 3 minutes belongs to a
// tab that went away. manual: your own Start (waits until you press Stop); else auto bid
// (waits while Auto is on). The lock's id, or null when given up.
async function bidLock(manual) {
  const id = myTabId + ":" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  for (let said = false; manual ? !stopRequested : autoOn; ) {
    const { autoLock: l } = await ext.storage.session.get({ autoLock: null });
    // Auto bid also waits while an unfinished bid is held (see holdUnfinished).
    if ((!l || Date.now() - l.at > 180000) && (manual || !(await holdActive(false)))) {
      await ext.storage.session.set({ autoLock: { tabId: myTabId, id, at: Date.now() } });
      await sleep(150);
      const { autoLock: m } = await ext.storage.session.get({ autoLock: null });
      if (m && m.id === id) {
        await sleep(200 + Math.floor(Math.random() * 300));
        const { autoLock: m2 } = await ext.storage.session.get({ autoLock: null });
        if (m2 && m2.id === id) return id;
      }
    }
    if (!said) {
      said = true;
      if (manual) setStatus("Waiting for the bid in another tab to finish (Stop ends the wait)...");
      else showAuto("Auto: waiting for the bid in another tab to finish...");
    }
    await sleep(1000);
  }
  return null;
}
// A bid (or a reply to a client, or a copy) in progress in this box, or a bid holding the lock
// in any tab (a lock not renewed for 3 minutes belongs to a tab that went away).
async function bidInProgress() {
  if (running || copying || continueWait || holdWait) return true;
  if (await holdActive(false)) return true;
  const s = await quick(ext.storage.session.get({ autoLock: null }), 3000);
  // Storage not readable: taken as busy (better a later look than a page taken away).
  if (!s) return true;
  const l = s.autoLock;
  return !!l && Date.now() - l.at < 180000;
}
async function renewLock(id) {
  const { autoLock: l } = await ext.storage.session.get({ autoLock: null });
  if (l && l.id === id) await ext.storage.session.set({ autoLock: Object.assign({}, l, { at: Date.now() }) });
}
async function freeLock(id) {
  const { autoLock: l } = await ext.storage.session.get({ autoLock: null });
  if (l && l.id === id) await ext.storage.session.remove("autoLock");
}
// v1.19.6 (the user, 2026-11-23: "in auto mode, if I don't click the stop button or the bid
// is not completed 100%, wait till the bid finished; don't move to the next project even if
// there is a new bid alarm"): an auto bid that got under way but did not end with the bid in
// (Freelancer refused it, the AI chat failed, an NDA to sign, ...) is held: no other project
// is opened or bid on in any tab (autoHold in session storage, renewed every 30 s) until
// your bid on it shows (click Place Bid yourself, or Start / Strong Bid here), you press
// Stop (auto bid goes on without it), you open another page in this tab, or Auto is off.
let holdWait = null;          // ends the hold (Stop)
const HOLD_FRESH = 90000;
async function holdActive(exceptMine) {
  const s = await quick(ext.storage.session.get({ autoHold: null }), 3000);
  if (!s) return true;
  const h = s.autoHold;
  return !!h && Date.now() - h.at < HOLD_FRESH && !(exceptMine && h.tabId === myTabId);
}
async function holdUnfinished(page, r) {
  const path = pathOf(page.url);
  const title = page.title || path;
  const why = String(r.error || "not confirmed").replace(/\s+/g, " ").slice(0, 200);
  log(`Auto: the bid on "${title}" is not finished (${why}). Auto bid waits on it: no other project is opened until your bid on it is in (click Place Bid yourself, or press Start) or you press Stop.`, "warn");
  showAuto(`Auto: waiting until the bid on "${title.slice(0, 50)}" is in (Stop: go on without it) · ${autoSummary()}`, true);
  const ended = new Promise((res) => { holdWait = res; });
  const mark = () => ext.storage.session.set({ autoHold: { tabId: myTabId, path, at: Date.now() } }).catch(() => {});
  await mark();
  let result = "", lastMark = Date.now(), goneSince = 0;
  try {
    while (autoOn && !result) {
      if (!running) $("stop").disabled = false;
      const t = await Promise.race([ended, sleep(1000).then(() => "")]);
      if (t) { result = t; break; }
      if (Date.now() - lastMark > 30000) { await mark(); lastMark = Date.now(); }
      // Your own Start / Strong Bid here: its result shows on the page after it.
      if (running || copying) continue;
      const o = await quick(ext.tabs.sendMessage(myTabId, { type: "fl:ownBid" }), 3000);
      if (!o || !o.ok) continue;
      if (o.placed) { result = "placed"; continue; }
      if (pathOf(o.url) !== path) { result = "left"; continue; }
      // Your own Place Bid click and the bid form gone for 3 s: your bid is in (Freelancer
      // closes the form once it takes the bid; as in the review pause).
      goneSince = o.formGone && o.handClick ? goneSince || Date.now() : 0;
      if (goneSince && Date.now() - goneSince >= 3000) result = "placed";
    }
  } finally {
    holdWait = null;
    if (!running) $("stop").disabled = true;
    const h = await quick(ext.storage.session.get({ autoHold: null }), 3000);
    if (h && h.autoHold && h.autoHold.tabId === myTabId) await quick(ext.storage.session.remove("autoHold"), 3000);
  }
  return result || "off";
}
async function autoBid(page) {
  // Your own Start in this box came first (it marks its project as handled).
  if (running) return;
  const seq = runSeq;
  let lockId = null;
  try { lockId = await bidLock(false); } catch (e) { log("Auto: " + e.message, "warn"); autoVisit.done = ""; return; }
  if (!lockId) return;
  let r;
  const beat = setInterval(() => renewLock(lockId).catch(() => {}), 60000);
  try {
    // The page may have changed while another tab's bid ran (you opened something else):
    // nothing is bid on here now; a new project page there gets its own check.
    const now = await quick(ext.tabs.sendMessage(myTabId, { type: "fl:check" }), 4000);
    // A run started in this box while auto bid waited: your own Start (it takes the project),
    // or a reply to a client (the project is looked at again after it).
    if (running || runSeq !== seq) {
      const yours = lastRunKind === "bid";
      if (!yours) autoVisit.done = "";
      log(yours ? `Auto: you started a bid in this tab meanwhile: "${page.title || pathOf(page.url)}" is left to it`
        : `Auto: a reply to a client started in this tab meanwhile: "${page.title || pathOf(page.url)}" is looked at again after it`, "warn");
      return;
    }
    if (!now || !now.ok || now.page !== "project" || pathOf(now.url) !== pathOf(page.url)) {
      log(`Auto: the page changed while another tab's bid ran: "${page.title || pathOf(page.url)}" is left alone`, "warn");
      return;
    }
    showAuto(`Auto: checking "${(page.title || "").slice(0, 60)}"...`);
    r = await run(null, { auto: true });
  } finally {
    clearInterval(beat);
    await quick(freeLock(lockId), 4000);
  }
  if (r.placed) { autoStats.bids++; autoErrors = 0; }
  else if (r.skipped) { autoStats.skipped++; autoErrors = 0; }
  // What to do next (e.g. "Sign the NDA in the new tab ...") is not an error.
  else if (r.error && !r.stopped && !r.plain) autoErrors++;
  // Under way but not in: held until it is (see holdUnfinished).
  if (r.started && !r.placed && !r.stopped && !r.fatal && autoOn) {
    const t = page.title || pathOf(page.url);
    const h = await holdUnfinished(page, r);
    if (h === "placed") { autoStats.bids++; autoErrors = 0; log(`Auto: your bid on "${t}" is in; auto bid goes on`, "ok"); }
    else if (h === "stop") log(`Auto: you pressed Stop: "${t}" is left without a bid; auto bid goes on`, "warn");
    else if (h === "left") log(`Auto: you opened another page: "${t}" is left as it is; auto bid goes on`, "warn");
    if (!autoOn) return;
    if (h === "placed" || h === "stop" || h === "left") { showAuto(autoWaiting() + (h === "placed" ? " (last: bid placed)" : "")); return; }
  }
  if (r.stopped) await setAuto(false, "you pressed Stop");
  else if (!autoOn) return;
  else if (r.fatal) await setAuto(false, r.skipped || r.error);
  else if (autoErrors >= 3) await setAuto(false, "3 bids in a row ended in an error (last: " + r.error + ")");
  else showAuto(autoWaiting() + (r.skipped ? ` (last: skipped, ${r.skipped})` : r.placed ? " (last: bid placed)" : ""));
}

// ---------- client answers on the clarification board ----------

// When the client answers your question on a project's clarification board (Freelancer's
// notification "The client answered your question on the project clarification board!"),
// the box replies under that answer: your AI chat writes an answer to what the client
// said plus a few more questions, and the box posts it with Freelancer's own Reply.
// Only when you press "Reply to client" on the project page you are on (since v1.18.6 the
// box no longer watches your notifications and replies by itself: the user, 2026-11-19).
// A question whose client answer you replied to already (by hand too) is never answered
// twice: what counts is the board itself.
const REPLY_MAX = 1500;           // the length the AI chat is asked for
const REPLY_HARD = 8000;          // Freelancer's board takes no more (its COMMENT_MAX_LENGTH)
const LINK = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\./i;
let replyProject = null;          // { path, id } of the project the running reply is for

// The prompt: your question, what was said under it before, the client's new answer and
// the project. One message per question; the answer format is the bid's, with the reply
// after its QUESTIONS line (PROPOSAL "none"). Its first line carries "(reply:...)", not
// a bid's "(ref:...)", so it never counts as a bid in the chat (New chat after N bids).
function buildReplyPrompt(projectText, url, t, ref) {
  let lastMine = -1;
  t.replies.forEach((r, i) => { if (r.who === "me") lastMine = i; });
  const who = (w) => (w === "me" ? "Me" : w === "client" ? "Client" : "Another freelancer");
  const earlier = t.replies.slice(0, lastMine + 1).map((r) => who(r.who) + ": " + noMarkers(r.text));
  return [
    `Freelancer project ${projectSlug(url)} (reply:${ref})`, "",
    "The client answered my question on this project's clarification board (the public Q&A under the project). " +
      "Write my reply to the client there, following my bid strategy in this chat: first answer what the client asked or said, briefly and concretely, " +
      "then ask 1 to 3 short new questions about the client's requirements that are not answered yet. " +
      `Write as me, the freelancer. No greeting line, no sign-off, no links, no contact details, nothing about talking outside Freelancer (the board is public). At most ${REPLY_MAX} characters.`,
    "", "MY QUESTION ON THE BOARD:", noMarkers(t.question),
    ...(earlier.length ? ["", "EARLIER IN THIS THREAD:", ...earlier] : []),
    "", "THE CLIENT'S ANSWER (reply to this):", noMarkers(t.fresh.join("\n\n")),
    "", "THE PROJECT:", noMarkers(projectText), "",
    FORMAT_HEAD, REPLY_MARKERS, MARKER_LOOK, PROMPT_END,
  ].join("\n");
}
const REPLY_MARKERS = "Use three marker lines, each one word inside double square brackets: PROPOSAL on the first line followed by a line with only the word none, " +
  "QUESTIONS on the line before your reply to the client, and END on the last line.";
// The reply once more in the format, in the same chat (see buildReformat).
function buildReplyReformat(url, ref) {
  return [`Freelancer project ${projectSlug(url)} (reply:${ref})`, "",
    "A tool reads your answer above, and it could not find the marker lines in it. Write the same reply to the client again in the answer format below. Keep its words as they are.", "",
    FORMAT_HEAD, REPLY_MARKERS, MARKER_LOOK, PROMPT_END].join("\n");
}
// What Freelancer's board does not take, or the client should never get. own: not
// something a new chat would change.
function checkReply(text) {
  const bad = (m) => Object.assign(new Error(m), { own: true });
  if (!text) throw bad(AI() + " wrote no reply to the client (nothing after its QUESTIONS line). Nothing was posted.");
  if (text.length > REPLY_HARD) throw bad(`${AI()}'s reply is ${text.length} characters; Freelancer's board takes at most ${REPLY_HARD}. Nothing was posted.`);
  if (EMAIL.test(text)) throw bad(AI() + "'s reply contains an email address, which Freelancer's board does not allow. Nothing was posted.");
  if (LINK.test(text)) throw bad(AI() + "'s reply contains a link, which Freelancer's board does not allow. Nothing was posted.");
}

// Paused (Pause for review on, Reply to client): Continue posts what the reply box holds,
// Stop ends the run, and your own Post (your reply showing under the question) ends the
// wait too. { byHand }.
async function replyPause(flTab, t) {
  const text = "The reply is in the box under your question: check it, then press Continue to post it (or click Post yourself).";
  setStatus(text);
  const pressed = new Promise((resolve, reject) => { continueWait = { resolve, reject }; }).then(() => ({ byHand: false }));
  pressed.catch(() => {});
  $("continue").hidden = false;
  const s0 = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:replyState", key: t.key }), 3000);
  const before = s0 && s0.ok && s0.found ? s0.mine : null;
  let over = false;
  const never = new Promise(() => {});
  const own = (async () => {
    for (;;) {
      await sleep(1000);
      if (over) return never;
      const s = await quick(ext.tabs.sendMessage(flTab.id, { type: "fl:replyState", key: t.key }), 3000);
      if (over) return never;
      if (s && s.ok && s.found && before != null && s.mine > before) return { byHand: true };
    }
  })();
  try {
    checkStop();
    return await Promise.race([pressed, own, stopper ? stopper.promise : never]);
  } finally {
    over = true;
    continueWait = null;
    $("continue").hidden = true;
  }
}

// Replies to the client's answers on a project page. opts.tabId: the Freelancer tab (this
// box's own by default).
// Returns { replied, pending, left, none, error, stopped }.
async function replyRun(opts = {}) {
  const out = { replied: 0, pending: 0, left: 0, none: false, error: "", stopped: false };
  if (autoOpening) { setStatus("Auto bid is opening a new project in this tab: press Reply to client again once it shows."); return Object.assign(out, { error: "Auto bid is opening a project" }); }
  if (running) return Object.assign(out, { error: "A bid is already running in this box", busy: true });
  runSeq++;
  lastRunKind = "reply";
  stopRequested = false;
  stopper = newStopper();
  setRunning(true);
  setStatus("Starting...");
  // One AI job at a time in all tabs (bids and replies share the AI chat).
  let lockId = null;
  try { lockId = await bidLock(true); }
  catch (e) { setRunning(false); stopper = null; setStatus("Error: " + e.message); return Object.assign(out, { error: e.message }); }
  if (!lockId) { setRunning(false); stopper = null; setStatus("Stopped."); return Object.assign(out, { stopped: true, error: "Stopped" }); }
  const beat = setInterval(() => renewLock(lockId).catch(() => {}), 60000);
  const startedAt = Date.now();
  const review = settings.review;
  log("-- Reply to client (v" + VERSION + ") --", "sep");
  let flTab = null, gptTab = null, switched = false;
  try {
    flTab = await ext.tabs.get(opts.tabId || myTabId);
    if (!FL_PROJECT.test(flTab.url || "")) throw Object.assign(new Error("Open the Freelancer project with the client's answer, then press Reply to client"), { plain: true });

    // 1) the board: your questions, and the client's answers you have not replied to
    setStatus("Reply 1/4 Reading the clarification board...");
    const flPing = await ping(flTab, "content/freelancer.js", "fl:ping");
    if (!flPing.visible) await focusTab(flTab);
    const th = await call(flTab.id, { type: "fl:threads" }, 60000);
    if (!th.found) {
      if (th.diag) log("Board details:\n" + th.diag, "warn");
      throw Object.assign(new Error("No clarification board on this page"), { plain: true });
    }
    if (!th.me) {
      if (th.diag) log("Board details:\n" + th.diag, "warn");
      throw new Error("Could not tell which questions on the board are yours (your username is not on the page)");
    }
    const pending = th.threads.filter((t) => t.fresh.length);
    out.pending = pending.length;
    log(`Clarification board: ${th.questions} question${th.questions === 1 ? "" : "s"}, ${th.threads.length} of them yours (@${th.me}); ` +
      `${pending.length} with a client answer you have not replied to`);
    if (!pending.length) {
      out.none = true;
      setStatus(th.threads.length ? "Nothing to reply to: no client answer here that you have not replied to." : "Nothing to reply to: none of the questions on this board is yours (@" + th.me + ").");
      if (!th.threads.length && th.diag) log("Board details:\n" + th.diag, "warn");
      return out;
    }
    const ex = (await call(flTab.id, { type: "fl:extract" }, 30000)).data;
    replyProject = { path: pagePath(projectPage(ex.url || flTab.url)), id: ex.projectId || th.projectId || "" };
    log("Project: " + (ex.title || opts.title || flTab.title));
    checkStop();

    // 2) the reply from the AI chat, for each such question
    gptTab = await aiTabFor(flTab);
    setStatus("Reply 2/4 Connecting to " + AI() + "...");
    const gptPing = await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
    if (!gptPing.visible) { await focusTab(gptTab); switched = true; }
    // A new, empty chat gets your bid strategy first, as for a bid (see startEmpty); a
    // problem there gets a new chat once.
    try {
      const st = await chatCall(gptTab, { type: "cgpt:state" }, "Reply 2/4 " + AI());
      if (!st.chat) await startEmpty(gptTab, "Reply 2/4 New " + AI() + " chat");
    } catch (e) {
      if (e.message === "Stopped") throw e;
      const was = gptTab.id;
      gptTab = await freshChat(gptTab, e.message, flTab);
      if (gptTab.id !== was) {
        const p = await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
        if (!p.visible) { await focusTab(gptTab); switched = true; }
      }
    }
    checkStop();
    const written = [];
    for (const t of pending) {
      log("The client's answer to your question \"" + t.question.slice(0, 80) + (t.question.length > 80 ? "..." : "") + "\": " + t.fresh.join(" | ").slice(0, 300));
      let text = "";
      for (let attempt = 1; ; attempt++) {
        const ref = Date.now().toString(36);
        try {
          const label = "Reply 2/4 " + AI() + (attempt > 1 ? " (new chat)" : "");
          let r;
          try {
            r = await askChatGPT(gptTab, buildReplyPrompt(ex.text, ex.url, t, ref), "reply:" + ref, label);
            text = parseReply(r.text).questions;
          } catch (e) {
            // An answer the box cannot read: asked for once more in the same chat, in the format.
            if (!FORMAT_ERROR.test(e.message)) throw e;
            log(`${AI()}'s reply is not in the format the box reads (${e.message}): asking ${AI()} to write it again in the format, in the same chat`, "warn");
            const ref2 = Date.now().toString(36);
            r = await askChatGPT(gptTab, buildReplyReformat(ex.url, ref2), "reply:" + ref2, label + " (format)");
            text = parseReply(r.text).questions;
          }
          checkReply(text);
          log(`${AI()} wrote the reply (${text.length} characters) in ${secs(r.answerMs || 0)} s`, "ok");
          rememberChat(r.path);
          break;
        } catch (e) {
          // As with a bid: any error gets a new chat once (see freshChat); Stop and a reply
          // the board does not take do not.
          if (e.message === "Stopped" || e.own) throw e;
          if (attempt > 1) {
            await markFailed(gptTab, e.message);
            throw new Error(`${AI()} failed again in a new chat: ${e.message}`);
          }
          const was = gptTab.id;
          gptTab = await freshChat(gptTab, e.message, flTab);
          if (gptTab.id !== was) {
            const p = await ping(gptTab, "content/chatgpt.js", "cgpt:ping");
            if (!p.visible) { await focusTab(gptTab); switched = true; }
          }
          checkStop();
        }
      }
      written.push({ t, text });
      checkStop();
    }
    if (switched) { await focusTab(flTab); switched = false; }

    // 3+4) typed under the client's answer, then posted
    for (const { t, text } of written) {
      checkStop();
      setStatus("Reply 3/4 Typing the reply under your question...");
      const f = await call(flTab.id, { type: "fl:replyFill", key: t.key, text, project: replyProject }, 45000);
      if (f.already) { out.replied++; log("This reply of yours is on the board already: not posted again", "ok"); continue; }
      if (f.tries > 1) log(`Freelancer emptied the reply box after the reply was typed; typed it again (${f.tries} tries)`, "warn");
      let byHand = false;
      if (review) byHand = (await replyPause(flTab, t)).byHand;
      if (byHand) { out.replied++; log("You posted the reply yourself", "ok"); continue; }
      setStatus("Reply 4/4 Posting the reply...");
      // Review: what the box holds now is posted (you may have changed it); an emptied box
      // gets the reply typed again.
      const p = await call(flTab.id, { type: "fl:replyPost", key: t.key, text: review ? "" : text, retype: text, project: replyProject }, 60000, false);
      if (p.shown || p.already) {
        out.replied++;
        log(`Reply posted under your question, ${secs(Date.now() - startedAt)} s after the start` + (p.already ? " (it was on the board already)" : ""), "ok");
      } else {
        if (p.diag) log("Board details:\n" + p.diag, "warn");
        log(p.confirmed ? "Clicked Post and Freelancer sent the reply, but it does not show under your question: check it on the page"
          : "Clicked Post, but Freelancer did not take the reply" + (p.errors && p.errors.length ? " (" + p.errors.join(" | ") + ")" : ""), "warn");
      }
    }
    const end = out.left ? `The reply is in the board's box for you to check and post${out.replied ? "; " + out.replied + " posted" : ""}.`
      : out.replied === written.length ? (out.replied > 1 ? `Done. ${out.replied} replies posted.` : "Done. Reply posted under your question.")
      : `Clicked Post, but ${written.length - out.replied === 1 ? "the reply does" : "some replies do"} not show on the board: check it.`;
    setStatus(end);
  } catch (e) {
    out.error = e.message;
    if (e.message === "Stopped" || stopRequested) {
      out.stopped = true;
      log("Stopped", "warn");
      setStatus("Stopped.");
    } else {
      if (e.diag) log("Page details:\n" + e.diag, "warn");
      log("Reply to client: " + e.message, e.plain ? "warn" : "err");
      setStatus("Error: " + e.message);
    }
  } finally {
    clearInterval(beat);
    if (switched && flTab) { try { await focusTab(flTab); } catch (err) {} }
    await quick(freeLock(lockId), 4000);
    replyProject = null;
    stopper = null;
    setRunning(false);
  }
  return out;
}
$("replyClient").addEventListener("click", () => { if (!running && !copying) replyRun(); });

// ---------- the extension's background ----------

// Chrome starts the extension's background (its service worker, background.js) when the
// extension is loaded or reloaded. If it cannot read background.js at that moment (a file
// still being written while a zip is extracted over the folder, an antivirus scan), the
// extension stays on but its background never runs, and Chrome's Errors list says
// "Service worker registration failed. Status code: 10" / "An unknown error occurred when
// fetching the script" (the user's screenshot, 2026-11-11). The box works without it, but
// not the keyboard shortcut, the toolbar icon, the box on pages opened before, and (in
// Firefox) nothing at all. So the box asks it; with no answer it reloads the extension
// once (no more than every 10 minutes, never during a bid), which starts the background
// again, and the boxes come back by themselves. If that did not help, it says what to do.
const BG_RELOAD_GAP = 600000;
async function checkBackground() {
  for (let i = 0; i < 3; i++) {
    const r = await quick(ext.runtime.sendMessage({ type: "bg:ping" }), 4000);
    if (r && r.bg) { $("bgInfo").hidden = true; return true; }
    await sleep(2000);
  }
  const { bgReloadAt } = await ext.storage.local.get({ bgReloadAt: 0 });
  // Not during a bid in any tab (a reload ends it there, and Auto with it).
  // (Firefox reads it through the background: not for long.)
  const s = await quick(ext.storage.session.get({ autoLock: null }), 2000);
  const l = s && s.autoLock;
  const busyAnywhere = !!l && Date.now() - l.at < 180000;
  if (!running && !copying && !continueWait && !busyAnywhere && Date.now() - (bgReloadAt || 0) > BG_RELOAD_GAP && typeof chrome.runtime.reload === "function") {
    await ext.storage.local.set({ bgReloadAt: Date.now() });
    log("The extension's background is not running (the browser could not start it when the extension was loaded): reloading the extension to start it", "warn");
    setTimeout(() => chrome.runtime.reload(), 300);
    return false;
  }
  log("The extension's background is not running, also after reloading the extension: reload FL Bid Assistant yourself (chrome://extensions, or about:debugging in Firefox)", "warn");
  $("bgInfo").hidden = false;
  return false;
}

// The box on the Freelancer page sizes its frame to what this page needs: the
// narrow button column, or a wider area while Settings is open.
const SETTINGS_WIDTH = 290;
function reportSize() {
  const cs = getComputedStyle(document.body);
  const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const w = $("more").hidden ? Math.ceil(document.querySelector(".main").getBoundingClientRect().width + pad) : SETTINGS_WIDTH;
  const h = Math.ceil(document.body.getBoundingClientRect().height);
  parent.postMessage({ flbidSize: { w, h } }, BOX_ORIGIN);
}
new ResizeObserver(reportSize).observe(document.body);

$("ver").textContent = "v" + VERSION;
showShortcut();
loadSettings().then(async () => {
  const me = await ext.tabs.getCurrent();
  myTabId = me ? me.id : null;
  // A bid lock this tab held before its box loaded again (the page reloaded during a bid):
  // that bid is over.
  const { autoLock: l } = await ext.storage.session.get({ autoLock: null });
  if (l && l.tabId === myTabId) await ext.storage.session.remove("autoLock");
  takePendingStart((await ext.storage.session.get("pendingStart")).pendingStart);
  idleCheck();
  setInterval(idleCheck, 2500);
  // Auto bid is on (switched on here or in another tab): this page is a new one.
  startAuto(false);
  // Is the extension's background running? (See checkBackground.)
  setTimeout(checkBackground, 3000);
});
