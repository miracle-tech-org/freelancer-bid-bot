// Loaded on every Freelancer page. On project pages and chat pages (/messages) it shows a
// small box that holds the extension's panel (panel.html in a frame, so the panel can
// use the extension APIs); in the tab that runs auto bid, on every page. Drag the box by
// its top bar; the toolbar icon or "-" hides it. Hiding only hides: the frame keeps
// running, so a bid in progress carries on.
(() => {
  // Skip if a live copy is already here. After an extension reload the old copy's
  // box is dead (its frame no longer loads), so it is replaced.
  if (window.__flbidBoxAlive && window.__flbidBoxAlive()) return;
  window.__flbidBoxAlive = () => { try { return !!chrome.runtime.id; } catch (e) { return false; } };
  document.querySelectorAll("flbid-box").forEach((el) => el.remove());

  // chrome-extension://<id> or (Firefox) moz-extension://<uuid>: the panel frame's origin
  // (taken from the address itself should the browser not give an origin for it).
  const ORIGIN = ((u) => { const o = new URL(u).origin; return o && o !== "null" ? o : u.replace(/\/$/, ""); })(chrome.runtime.getURL(""));
  // autoHere: this tab runs auto bid (asked once per page load; see background.js).
  let autoHere = false;
  const isProject = () => /^\/(projects\/|messages(\/|$))/.test(location.pathname) || autoHere;
  const state = { boxHidden: false, boxRight: 12, boxTop: 90 };
  let host = null, wrap = null, frame = null, bar = null, title = null;
  let size = { w: 140, h: 130 };

  // The top bar's height (px); place() keeps the box on screen with it.
  const BAR = 22;
  const CSS = `
    :host { all: initial; }
    .box { position: fixed; z-index: 2147483647; display: flex; flex-direction: column; border-radius: 9px;
      overflow: hidden; background: #f7f8fb; color-scheme: light;
      box-shadow: 0 0 0 1px rgba(17,24,39,.08), 0 18px 40px -12px rgba(17,24,39,.35), 0 6px 14px -6px rgba(17,24,39,.18); }
    .bar { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 6px; height: ${BAR}px; padding: 0 3px 0 6px;
      background: linear-gradient(135deg, #2a9dff 0%, #1677e5 55%, #0b5ed7 100%); color: #fff;
      font: 650 11px/${BAR}px "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif; letter-spacing: .01em;
      cursor: grab; user-select: none; touch-action: none; -webkit-font-smoothing: antialiased; }
    .bar::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 1px; background: rgba(255,255,255,.14); pointer-events: none; }
    .bar:active { cursor: grabbing; }
    .bar.warn { background: linear-gradient(135deg, #ffd54a 0%, #ffc233 55%, #f5b000 100%); color: #3d2c00; }
    .bar.warn .title { text-shadow: none; }
    .bar.err { background: linear-gradient(135deg, #ef4444 0%, #dc2626 100%); }
    .name { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .logo { width: 14px; height: 14px; flex: none; border-radius: 4px; box-shadow: 0 0 0 1px rgba(255,255,255,.4), 0 1px 3px rgba(0,0,0,.25); }
    .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-shadow: 0 1px 1px rgba(0,0,0,.12); }
    .grip { display: grid; grid-template-columns: repeat(2, 2px); gap: 2px; margin-left: auto; padding: 0 2px; opacity: .45; flex: none; }
    .grip i { width: 2px; height: 2px; border-radius: 50%; background: currentColor; }
    .hide { all: unset; box-sizing: border-box; flex: none; display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px;
      cursor: pointer; color: inherit; opacity: .9; transition: background-color .12s, opacity .12s; }
    .hide:hover { background: rgba(255,255,255,.2); opacity: 1; }
    .bar.warn .hide:hover { background: rgba(61,44,0,.12); }
    .hide:focus-visible { box-shadow: 0 0 0 2px currentColor; }
    .hide svg { width: 10px; height: 10px; display: block; }
    iframe { display: block; border: 0; background: transparent; color-scheme: normal; }
    @media (prefers-color-scheme: dark) {
      .box { background: #121318; color-scheme: dark;
        box-shadow: 0 0 0 1px rgba(255,255,255,.09), 0 20px 44px -12px rgba(0,0,0,.75), 0 6px 14px -6px rgba(0,0,0,.5); }
      .bar { background: linear-gradient(135deg, #1f86e8 0%, #1467cc 55%, #0d52b0 100%); }
      .bar.warn { background: linear-gradient(135deg, #f5c518 0%, #e6ac00 100%); }
      .bar.err { background: linear-gradient(135deg, #dc3d3d 0%, #b91c1c 100%); }
    }`;

  function build() {
    host = document.createElement("flbid-box");
    const root = host.attachShadow({ mode: "closed" });
    const logo = (s) => chrome.runtime.getURL("icons/icon" + s + ".png");
    root.innerHTML = `<style>${CSS}</style><div class="box"><div class="bar" title="Drag to move">` +
      `<span class="name"><img class="logo" alt="" draggable="false" src="${logo(32)}"><span class="title">FL Bid</span></span>` +
      `<span class="grip" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>` +
      `<button class="hide" title="Hide (click the extension icon to show it again)" aria-label="Hide">` +
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 12h12"/></svg></button></div>` +
      `<iframe allow="clipboard-write"></iframe></div>`;
    wrap = root.querySelector(".box");
    frame = root.querySelector("iframe");
    frame.src = chrome.runtime.getURL("panel.html");
    bar = root.querySelector(".bar");
    title = root.querySelector(".title");
    root.querySelector(".hide").addEventListener("click", () => { state.boxHidden = true; save(); update(); });
    // While dragging, the frame ignores the mouse: otherwise it takes the events as
    // soon as the pointer slips off the thin bar, and the drag never ends.
    bar.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".hide")) return;
      e.preventDefault();
      try { bar.setPointerCapture(e.pointerId); } catch (err) {}
      frame.style.pointerEvents = "none";
      const from = { x: e.clientX, y: e.clientY, right: parseFloat(wrap.style.right), top: parseFloat(wrap.style.top) };
      const move = (ev) => {
        state.boxRight = from.right - (ev.clientX - from.x);
        state.boxTop = from.top + (ev.clientY - from.y);
        place();
      };
      const up = () => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
        frame.style.pointerEvents = "";
        state.boxRight = parseFloat(wrap.style.right);
        state.boxTop = parseFloat(wrap.style.top);
        save();
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
    });
    place();
    document.documentElement.append(host);
  }

  // Size the frame and keep the whole box on screen (a tall box scrolls inside).
  function place() {
    if (!wrap) return;
    const h = Math.max(60, Math.min(size.h, innerHeight - BAR - 16));
    frame.style.width = size.w + "px";
    frame.style.height = h + "px";
    wrap.style.right = Math.min(Math.max(0, state.boxRight), Math.max(0, innerWidth - size.w - 4)) + "px";
    wrap.style.top = Math.min(Math.max(0, state.boxTop), Math.max(0, innerHeight - h - BAR - 4)) + "px";
  }

  // The panel is loaded even while the box is hidden: it runs auto bid (the tab watching
  // Freelancer's Updates, a project page it opened) and the keyboard shortcut.
  function update() {
    if (!window.__flbidBoxAlive()) { clearInterval(timer); return; }
    const show = isProject() && !state.boxHidden;
    if (isProject() && !host) build();
    if (host) host.style.display = show ? "" : "none";
  }
  const save = () => chrome.storage.local.set({ boxHidden: state.boxHidden, boxRight: state.boxRight, boxTop: state.boxTop });

  // The panel says how big it wants to be, and whether this project cannot be bid
  // on (the bar then shows why, in red, or yellow for "Already bid").
  window.addEventListener("message", (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== ORIGIN) return;
    const s = e.data && e.data.flbidSize;
    if (s && s.w > 0 && s.h > 0) { size = { w: Math.ceil(s.w), h: Math.ceil(s.h) }; place(); }
    if (e.data && "flbidNotice" in e.data) {
      const n = e.data.flbidNotice;
      title.textContent = n ? n.label : "FL Bid";
      bar.className = "bar" + (n ? " " + n.level : "");
      bar.title = n ? n.text + " (drag to move)" : "Drag to move";
    }
  });
  window.addEventListener("resize", place);

  // From background.js: the toolbar icon (toggle) and the shortcut (show).
  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || (msg.type !== "box:toggle" && msg.type !== "box:show")) return false;
    state.boxHidden = msg.type === "box:toggle" ? !state.boxHidden : false;
    save();
    update();
    reply({ ok: true, visible: isProject() && !state.boxHidden });
    return false;
  });

  // Freelancer changes pages without reloading, so watch the address.
  const timer = setInterval(update, 1000);
  chrome.storage.local.get(state).then((saved) => { Object.assign(state, saved); update(); });
  chrome.runtime.sendMessage({ type: "box:state" }).then((r) => { autoHere = !!(r && r.auto); update(); }, () => {});
})();
