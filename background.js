// The extension's interface is the box that box.js shows on Freelancer project
// pages. This worker (Chrome) or background page (Firefox) handles the toolbar icon and
// the keyboard shortcut, and in Firefox makes the box's calls for it (see the end).

const FL_PROJECT = /^https:\/\/([a-z0-9-]+\.)?freelancer\.com\/projects\//i;
const FIREFOX = chrome.runtime.getURL("").startsWith("moz-extension:");
const injectBox = (tabId) => chrome.scripting.executeScript({ target: { tabId }, files: ["box.js"] }).catch(() => {});

// The sites the extension works on (Firefox lets you switch them off one by one).
const SITES = () => chrome.runtime.getManifest().host_permissions;
const sitesAllowed = () => chrome.permissions.contains({ origins: SITES() }).catch(() => true);
const openGrant = () => chrome.tabs.create({ url: chrome.runtime.getURL("grant.html") });

// Freelancer tabs opened before the extension was installed or reloaded get the box now.
// If the browser has not given the extension its sites (Firefox may ask for them
// separately), a page asks you for them.
chrome.runtime.onInstalled.addListener(async () => {
  if (!(await sitesAllowed())) { openGrant(); return; }
  for (const t of await chrome.tabs.query({ url: "https://*.freelancer.com/*" })) injectBox(t.id);
});

// Toolbar icon: show or hide the box on this Freelancer page.
chrome.action.onClicked.addListener(async (tab) => {
  const r = await chrome.tabs.sendMessage(tab.id, { type: "box:toggle" }).catch(() => null);
  if (r || !/^https:\/\/([a-z0-9-]+\.)?freelancer\.com\//i.test(tab.url || "")) return;
  if (!(await sitesAllowed())) { openGrant(); return; }
  await injectBox(tab.id);
  chrome.tabs.sendMessage(tab.id, { type: "box:show" }).catch(() => {});
});

// The Freelancer project tab a shortcut press is meant for: the active tab, else its
// split view partner, else the most recently used project tab in that window.
async function projectTabFor(tab) {
  if (!tab) return null;
  if (FL_PROJECT.test(tab.url || "")) return tab;
  // Another Freelancer page (your messages, the dashboard): no bid from there.
  if (/^https:\/\/([a-z0-9-]+\.)?freelancer\.com\//i.test(tab.url || "")) return null;
  const win = await chrome.tabs.query({ windowId: tab.windowId });
  const fl = win.filter((t) => FL_PROJECT.test(t.url || ""));
  const none = chrome.tabs.SPLIT_VIEW_ID_NONE !== undefined ? chrome.tabs.SPLIT_VIEW_ID_NONE : -1;
  const split = tab.splitViewId != null && tab.splitViewId !== none ? fl.find((t) => t.splitViewId === tab.splitViewId) : null;
  return split || fl.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

// The "start-bid" shortcut works like the box's Start button. The box's panel
// answers the message; if none does (the box was hidden before its first load, or
// the page predates the extension), the request is left in session storage and
// the box is shown, so its panel picks the request up when it loads.
async function shortcut(tab) {
  const fl = await projectTabFor(tab);
  if (!fl) return;
  const msg = { type: "panel:start", tabId: fl.id };
  const r = FIREFOX ? await askPanel(fl.id, msg) : await chrome.runtime.sendMessage(msg).catch(() => null);
  if (r && r.ok) return;
  await chrome.storage.session.set({ pendingStart: { at: Date.now(), tabId: fl.id } });
  await injectBox(fl.id);
  chrome.tabs.sendMessage(fl.id, { type: "box:show" }).catch(() => {});
}
chrome.commands.onCommand.addListener((command, tab) => { if (command === "start-bid") shortcut(tab); });

// A closed tab: if it watched Freelancer's Updates for auto bid, auto bid stops (nothing
// watches them any more) and says why in every box; a bid lock it held is freed.
// (Firefox: a message the box still waits for from that tab's page ends, see toTab.)
chrome.tabs.onRemoved.addListener(async (tabId) => {
  onTabLoad(tabId, { status: "loading" });
  const s = await chrome.storage.session.get({ autoTab: null, autoLock: null, autoJob: null, autoHold: null, replyWatch: null, replyJob: null });
  if (s.autoLock && s.autoLock.tabId === tabId) await chrome.storage.session.remove("autoLock");
  if (s.autoJob && s.autoJob.tabId === tabId) await chrome.storage.session.remove("autoJob");
  if (s.autoHold && s.autoHold.tabId === tabId) await chrome.storage.session.remove("autoHold");
  // The box watching your notifications for client answers went away: another box takes
  // over at its next look.
  if (s.replyWatch && s.replyWatch.tabId === tabId) await chrome.storage.session.remove("replyWatch");
  if (s.replyJob && s.replyJob.tabId === tabId) await chrome.storage.session.remove("replyJob");
  if (s.autoTab === tabId) {
    await chrome.storage.session.set({ autoStopWhy: "the tab watching Freelancer's Updates was closed" });
    await chrome.storage.session.remove("autoTab");
  }
});

// box.js asks whether its tab runs auto bid (the panel keeps that tab's id in session
// storage, which content scripts cannot read): the box then shows on every page there.
// In Firefox the content scripts' progress messages are passed on to the boxes (see below).
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg) return false;
  // The box asks whether this page runs (see checkBackground in panel.js).
  if (msg.type === "bg:ping") { reply({ ok: true, bg: true }); return false; }
  if (FIREFOX && (msg.type === "cgpt:progress" || msg.type === "fl:progress")) {
    toPanels({ ev: "msg", msg, sender: { tab: sender.tab ? { id: sender.tab.id } : null } });
    return false;
  }
  if (msg.type !== "box:state" || !sender.tab) return false;
  chrome.storage.session.get({ autoTab: null }).then((s) => reply({ auto: s.autoTab === sender.tab.id }), () => reply({ auto: false }));
  return true;
});

// ---------- Firefox: the box's calls ----------
// Firefox gives an extension page inside a web page (the box's panel) only a few of the
// extension APIs: no tabs, scripting, windows, commands, permissions or session storage,
// and none of the extension's own messages (Chrome gives it all). There the panel
// connects here (ext-api.js) and this page makes those calls for it, and passes on what the
// panel would hear itself in Chrome: session storage changes, the content scripts'
// progress messages and the shortcut's "panel:start". The panel sends something every
// 10 s: Firefox stops an idle background page after 30 s, even in the middle of a call.
// Chrome's panel never connects.
const PANEL_URL = chrome.runtime.getURL("panel.html");
const SCRIPTS = ["box.js", "content/freelancer.js", "content/chatgpt.js"];
const panels = new Set();
const RELAY = {
  "tabs.get": (port, id) => chrome.tabs.get(id),
  "tabs.query": (port, q) => chrome.tabs.query(q),
  "tabs.sendMessage": (port, id, msg, opts) => toTab(id, msg, opts),
  "tabs.update": (port, id, props) => chrome.tabs.update(id, props),
  "tabs.reload": (port, id, props) => chrome.tabs.reload(id, props),
  "tabs.create": (port, props) => chrome.tabs.create(props),
  "tabs.remove": (port, id) => chrome.tabs.remove(id),
  // The panel's own tab: the one its frame is in.
  "tabs.getCurrent": (port) => port.sender.tab,
  "windows.update": (port, id, props) => chrome.windows.update(id, props),
  // Only the extension's own content scripts.
  "scripting.executeScript": (port, inj) => chrome.scripting.executeScript({ target: { tabId: inj.target.tabId }, files: (inj.files || []).filter((f) => SCRIPTS.includes(f)) }),
  "commands.getAll": () => chrome.commands.getAll(),
  "commands.openShortcutSettings": () => chrome.commands.openShortcutSettings(),
  "storage.session.get": (port, keys) => chrome.storage.session.get(keys),
  "storage.session.set": (port, items) => chrome.storage.session.set(items),
  "storage.session.remove": (port, keys) => chrome.storage.session.remove(keys),
  "permissions.contains": (port, p) => chrome.permissions.contains(p),
};
const post = (port, m) => { try { port.postMessage(m); } catch (e) { /* the box went away */ } };
const toPanels = (m) => { for (const p of panels) post(p, m); };
// Session storage changes go to the boxes while one is connected (listened to only then, so
// a change does not start this page for nothing).
const onSession = (changes) => toPanels({ ev: "session", changes });
function hearSession() {
  const on = panels.size > 0, ev = chrome.storage.session.onChanged;
  if (on && !ev.hasListener(onSession)) ev.addListener(onSession);
  else if (!on && ev.hasListener(onSession)) ev.removeListener(onSession);
}
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "flbid-panel" || !port.sender || !(port.sender.url || "").startsWith(PANEL_URL)) return;
  panels.add(port);
  hearSession();
  port.onDisconnect.addListener(() => { panels.delete(port); hearSession(); });
  port.onMessage.addListener(async (m) => {
    if (!m) return;
    if (m.rid) { const w = answers.get(m.rid); if (w) { answers.delete(m.rid); w(m.value); } return; }
    if (!m.id) return;   // the panel's "still here" (keeps this page running)
    try {
      const fn = RELAY[m.call];
      if (!fn) throw new Error("Not available in the box: " + m.call);
      post(port, { id: m.id, value: await fn(port, ...(m.args || [])) });
    } catch (e) {
      post(port, { id: m.id, error: (e && e.message) || String(e) });
    }
  });
});
// A message for the panel in that tab, and its answer (null if none within 2 s).
const answers = new Map();
let askSeq = 0;
function askPanel(tabId, msg) {
  const ports = [...panels].filter((p) => p.sender.tab && p.sender.tab.id === tabId);
  if (!ports.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    const rid = "a" + ++askSeq;
    const timer = setTimeout(() => { answers.delete(rid); resolve(null); }, 2000);
    answers.set(rid, (v) => { clearTimeout(timer); resolve(v); });
    for (const p of ports) post(p, { ev: "msg", msg, sender: {}, rid });
  });
}
// A message to a tab's page. Firefox does not end the wait when that page loads anew (a
// reload, another address): its answer would never come. Here it ends as in Chrome, with
// "message channel closed" (the panel then picks up there, e.g. a ChatGPT page that
// reloaded while it was answering). Tab loads are listened to only while a message waits.
const waitingOn = new Map();   // tab id -> the ends of the messages waiting for its page
const onTabLoad = (tabId, info) => {
  if (info.status !== "loading" || !waitingOn.has(tabId)) return;
  const set = waitingOn.get(tabId);
  waitingOn.delete(tabId);
  for (const end of set) end();
  hearLoads();
};
function hearLoads() {
  const on = waitingOn.size > 0, ev = chrome.tabs.onUpdated;
  if (on && !ev.hasListener(onTabLoad)) ev.addListener(onTabLoad, { properties: ["status"] });
  else if (!on && ev.hasListener(onTabLoad)) ev.removeListener(onTabLoad);
}
function toTab(tabId, msg, opts) {
  return new Promise((resolve, reject) => {
    const top = !opts || !opts.frameId;
    const end = () => reject(new Error("The message channel closed: the page loaded again before it answered"));
    if (top) { if (!waitingOn.has(tabId)) waitingOn.set(tabId, new Set()); waitingOn.get(tabId).add(end); hearLoads(); }
    (opts ? chrome.tabs.sendMessage(tabId, msg, opts) : chrome.tabs.sendMessage(tabId, msg)).then(resolve, reject).finally(() => {
      const set = waitingOn.get(tabId);
      if (set) { set.delete(end); if (!set.size) waitingOn.delete(tabId); }
      hearLoads();
    });
  });
}
