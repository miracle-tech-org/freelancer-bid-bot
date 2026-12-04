// The extension APIs the panel uses; panel.js calls them as ext.* (never chrome.*).
// Chrome: chrome itself (an extension page in a frame gets every API there).
// Firefox gives an extension page inside a web page, as this box's panel is, only a few:
// no tabs, scripting, windows, commands, permissions or session storage, and none of the
// extension's own messages. There those calls go to background.js over a port, which
// makes them, and it passes on the session storage changes and the messages the panel
// listens for. One message every 10 s keeps that background page running (Firefox stops an
// idle one after 30 s, even in the middle of a call it makes for the panel).
const ext = (() => {
  // Firefox's box has no chrome.tabs at all (nor a way to the background without a port).
  if (chrome.tabs || !chrome.runtime || !chrome.runtime.connect) return chrome;

  let port = null;
  let seq = 0;
  const pending = new Map();                       // call id -> { resolve, reject }
  const heard = { msg: [], session: [], storage: [] };
  function connect() {
    if (port) return port;
    const p = chrome.runtime.connect({ name: "flbid-panel" });
    port = p;
    p.onMessage.addListener((m) => {
      if (!m) return;
      if (m.id) {
        const c = pending.get(m.id);
        if (!c) return;
        pending.delete(m.id);
        if ("error" in m) c.reject(new Error(m.error)); else c.resolve(m.value);
      } else if (m.ev === "session") {
        for (const fn of [...heard.session]) fn(m.changes);
        for (const fn of [...heard.storage]) fn(m.changes, "session");
      } else if (m.ev === "msg") {
        const reply = (value) => { if (m.rid) send({ rid: m.rid, value }); };
        for (const fn of [...heard.msg]) fn(m.msg, m.sender || {}, reply);
      }
    });
    p.onDisconnect.addListener(() => {
      if (port === p) port = null;
      const err = new Error("The extension's background page stopped (was the extension reloaded or updated?). Reload this page and press Start again.");
      for (const c of pending.values()) c.reject(err);
      pending.clear();
      // Connected again, so the session changes and messages keep coming.
      setTimeout(() => { try { connect(); } catch (e) { /* the extension is gone */ } }, 1000);
    });
    return p;
  }
  const send = (m) => connect().postMessage(m);
  const call = (name) => (...args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    try { send({ id, call: name, args }); } catch (e) { pending.delete(id); reject(e); }
  });
  const event = (list) => ({
    addListener: (fn) => { list.push(fn); },
    removeListener: (fn) => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
  });
  connect();
  setInterval(() => { try { send({ alive: 1 }); } catch (e) { /* the extension is gone */ } }, 10000);
  // Local storage works here; its changes come as usual (session ones come from background.js).
  chrome.storage.onChanged.addListener((changes, area) => { if (area !== "session") for (const fn of [...heard.storage]) fn(changes, area); });
  return {
    runtime: {
      id: chrome.runtime.id,
      getURL: (p) => chrome.runtime.getURL(p),
      getManifest: () => chrome.runtime.getManifest(),
      sendMessage: (m) => chrome.runtime.sendMessage(m),
      onMessage: event(heard.msg),
    },
    storage: {
      local: chrome.storage.local,
      session: { get: call("storage.session.get"), set: call("storage.session.set"), remove: call("storage.session.remove"), onChanged: event(heard.session) },
      onChanged: event(heard.storage),
    },
    tabs: {
      get: call("tabs.get"), query: call("tabs.query"), sendMessage: call("tabs.sendMessage"), update: call("tabs.update"),
      reload: call("tabs.reload"), create: call("tabs.create"), remove: call("tabs.remove"), getCurrent: call("tabs.getCurrent"),
    },
    windows: { update: call("windows.update") },
    scripting: { executeScript: call("scripting.executeScript") },
    commands: { getAll: call("commands.getAll"), openShortcutSettings: call("commands.openShortcutSettings") },
    permissions: { contains: call("permissions.contains") },
  };
})();
