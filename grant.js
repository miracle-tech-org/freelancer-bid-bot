// The sites the extension works on, when the browser has not given them all (Firefox lets
// you switch an extension's sites off one by one). Allow asks the browser for them; it
// must be asked straight from the click.
const ORIGINS = chrome.runtime.getManifest().host_permissions;
const NAMES = { "https://*.freelancer.com/*": "freelancer.com", "https://chatgpt.com/*": "chatgpt.com", "https://chat.deepseek.com/*": "chat.deepseek.com" };
const $ = (id) => document.getElementById(id);

async function show() {
  const list = $("sites");
  list.textContent = "";
  let all = true;
  for (const o of ORIGINS) {
    const on = await chrome.permissions.contains({ origins: [o] });
    all = all && on;
    const li = document.createElement("li");
    li.className = on ? "on" : "off";
    li.textContent = (NAMES[o] || o) + (on ? ": allowed" : ": not allowed");
    list.append(li);
  }
  $("allow").disabled = all;
  $("msg").textContent = all ? "All set. Reload your Freelancer and AI chat tabs (F5), then use the box as usual. You can close this tab." : "";
}
$("allow").addEventListener("click", () => {
  chrome.permissions.request({ origins: ORIGINS }).then(
    (ok) => { if (!ok) $("msg").textContent = "Not allowed. Press Allow again and accept in the browser's window."; return show(); },
    (e) => { $("msg").textContent = "The browser said: " + e.message; });
});
chrome.permissions.onAdded.addListener(show);
chrome.permissions.onRemoved.addListener(show);
show();
