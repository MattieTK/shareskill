/**
 * The only JavaScript the Worker's own pages run (docs/SPEC.md §15). Inlined
 * into the page and allowed by hash in the CSP (`scriptHash()` in html.ts),
 * so no 'unsafe-inline' and no external scripts. Plain ES2017, no build step.
 *
 * PAGE_SCRIPT   copy buttons (`<button data-copy="<id of element>">`) with a
 *               clipboard fallback, and accessible tabs (`role="tablist"`;
 *               `data-remember="<localStorage key>"` keeps the choice per
 *               browser, wrapped in try/catch).
 * BRIDGE_SCRIPT the account page's minimal MCP Apps host for the embedded
 *               control panel; see the comment at its top.
 */

export const PAGE_SCRIPT = `(function () {
"use strict";
var live = document.getElementById("live");
function announce(text) {
  if (!live) return;
  live.textContent = "";
  setTimeout(function () { live.textContent = text; }, 50);
}
function selectNode(node) {
  var range = document.createRange();
  range.selectNodeContents(node);
  var selection = window.getSelection();
  if (selection) { selection.removeAllRanges(); selection.addRange(range); }
}
function fallbackCopy(text) {
  var area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  var ok = false;
  try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
  document.body.removeChild(area);
  return ok;
}
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
  }
  return Promise.resolve(fallbackCopy(text));
}
document.addEventListener("click", function (event) {
  var button = event.target instanceof Element ? event.target.closest("button[data-copy]") : null;
  if (!button) return;
  var target = document.getElementById(button.getAttribute("data-copy") || "");
  if (!target) return;
  copyText(target.textContent || "").then(function (ok) {
    var label = button.getAttribute("data-label") || button.textContent;
    button.setAttribute("data-label", label);
    button.textContent = ok ? "Copied" : "Select + copy";
    button.classList.toggle("done", ok);
    if (!ok) selectNode(target);
    announce(ok ? "Copied to clipboard" : "Couldn't copy automatically. The text is selected: press Ctrl+C or Cmd+C.");
    clearTimeout(Number(button.getAttribute("data-timer")));
    button.setAttribute("data-timer", String(setTimeout(function () { button.textContent = label; button.classList.remove("done"); }, 2000)));
  });
});
var lists = document.querySelectorAll('[role="tablist"]');
Array.prototype.forEach.call(lists, function (list) {
  var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
  if (!tabs.length) return;
  var storeKey = list.getAttribute("data-remember");
  function select(tab, focus, remember) {
    tabs.forEach(function (t) {
      var on = t === tab;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
      var panel = document.getElementById(t.getAttribute("aria-controls") || "");
      if (panel) panel.hidden = !on;
    });
    if (focus) tab.focus();
    if (remember && storeKey) {
      try { localStorage.setItem(storeKey, tab.getAttribute("data-value") || ""); } catch (e) { /* storage unavailable */ }
    }
  }
  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () { select(tab, false, true); });
    tab.addEventListener("keydown", function (event) {
      var next = null;
      if (event.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
      else if (event.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
      else if (event.key === "Home") next = tabs[0];
      else if (event.key === "End") next = tabs[tabs.length - 1];
      if (next) { event.preventDefault(); select(next, true, true); }
    });
  });
  if (storeKey) {
    var saved = null;
    try { saved = localStorage.getItem(storeKey); } catch (e) { saved = null; }
    var match = tabs.filter(function (t) { return saved !== null && t.getAttribute("data-value") === saved; })[0];
    if (match) select(match, false, false);
  }
});
})();`;

/**
 * Host side of MCP Apps (ext-apps protocol 2026-01-26) for ONE View: the
 * control panel in `<iframe id="control-panel" sandbox="allow-scripts"
 * srcdoc=…>`. JSON-RPC 2.0 over postMessage. Accepts messages only when
 * `event.source` is that iframe's window and `event.origin` is "null" (a
 * sandboxed srcdoc document without allow-same-origin has an opaque origin,
 * so it can't read this page, its cookies or the CSRF token).
 *
 * Handles: ui/initialize (host info, capabilities, theme), the initialized
 * and size-changed notifications, tools/call (POST /account/tools/call with
 * the CSRF token from <meta name="shareskill-csrf">), ui/open-link (same-origin
 * /confirm/ pages or any https URL, in a new tab with noopener), ping and
 * logging. Anything else gets "method not found". Theme changes are pushed
 * with ui/notifications/host-context-changed.
 *
 * Placed before the iframe in the page, so the listener exists before the
 * View can send ui/initialize; the iframe is looked up when messages arrive.
 */
export const BRIDGE_SCRIPT = `(function () {
"use strict";
var PROTOCOL_VERSION = "2026-01-26";
var csrfMeta = document.querySelector('meta[name="shareskill-csrf"]');
var csrf = csrfMeta ? csrfMeta.getAttribute("content") || "" : "";
var dark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
var initialized = false;
function frame() { return document.getElementById("control-panel"); }
function theme() { return dark && dark.matches ? "dark" : "light"; }
function post(message) {
  var f = frame();
  // The View's origin is opaque ("null"), so "*" is the only target that reaches it;
  // the recipient is pinned by sending to this iframe's own window.
  if (f && f.contentWindow) f.contentWindow.postMessage(message, "*");
}
function reply(id, result) { post({ jsonrpc: "2.0", id: id, result: result }); }
function fail(id, code, message) { post({ jsonrpc: "2.0", id: id, error: { code: code, message: message } }); }
function errorResult(code, message) {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: code, message: message } }) }] };
}
function hostContext() {
  var ctx = { theme: theme(), platform: "web", displayMode: "inline", availableDisplayModes: ["inline"] };
  try { ctx.locale = navigator.language; ctx.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { /* optional */ }
  return ctx;
}
function callTool(params) {
  var name = params && typeof params.name === "string" ? params.name : "";
  var args = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  return fetch("/account/tools/call", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Shareskill-CSRF": csrf },
    body: JSON.stringify({ name: name, arguments: args })
  }).then(function (response) {
    return response.json().then(function (body) { return { response: response, body: body }; }, function () { return { response: response, body: null }; });
  }).then(function (r) {
    if (r.response.ok && r.body && Array.isArray(r.body.content)) return r.body;
    if (r.response.status === 401) return errorResult("unauthorized", "Your session has expired. Reload this page to sign in again.");
    if (r.body && r.body.error && typeof r.body.error.message === "string") return errorResult(String(r.body.error.code || "error"), r.body.error.message);
    return errorResult("internal", "The request failed (HTTP " + r.response.status + "). Reload the page and try again.");
  }, function () {
    return errorResult("network", "Couldn't reach shareskill. Check your connection and try again.");
  });
}
function openLink(params) {
  var url;
  try { url = new URL(String(params && params.url), location.href); } catch (e) { return { isError: true }; }
  var web = url.protocol === "https:" || url.protocol === "http:";
  var confirmPage = web && url.origin === location.origin && url.pathname.indexOf("/confirm/") === 0;
  if (!confirmPage && url.protocol !== "https:") return { isError: true };
  window.open(url.href, "_blank", "noopener");
  return {};
}
window.addEventListener("message", function (event) {
  var f = frame();
  if (!f || event.source !== f.contentWindow || event.origin !== "null") return;
  var msg = event.data;
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;
  var isRequest = msg.id !== undefined && msg.id !== null;
  var params = msg.params || {};
  switch (msg.method) {
    case "ui/initialize":
      reply(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        hostInfo: { name: "shareskill web", version: "1.2.0" },
        hostCapabilities: { openLinks: {}, serverTools: {}, logging: {} },
        hostContext: hostContext()
      });
      return;
    case "ui/notifications/initialized":
      initialized = true;
      f.setAttribute("data-ready", "true");
      return;
    case "ui/notifications/size-changed":
      if (typeof params.height === "number" && isFinite(params.height)) {
        f.style.height = Math.max(200, Math.min(Math.ceil(params.height), 20000)) + "px";
      }
      return;
    case "tools/call":
      if (isRequest) callTool(params).then(function (result) { reply(msg.id, result); });
      return;
    case "ui/open-link":
      if (isRequest) reply(msg.id, openLink(params));
      return;
    case "ui/request-display-mode":
      if (isRequest) reply(msg.id, { mode: "inline" });
      return;
    case "ping":
      if (isRequest) reply(msg.id, {});
      return;
    case "notifications/message":
      if (window.console) console.debug("[control panel]", params.data);
      return;
    default:
      if (isRequest) fail(msg.id, -32601, "Method not supported by this host: " + msg.method);
  }
});
if (dark && dark.addEventListener) {
  dark.addEventListener("change", function () {
    if (initialized) post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: theme() } });
  });
}
})();`;

for (const [name, text] of Object.entries({ PAGE_SCRIPT, BRIDGE_SCRIPT })) {
	if (/<\/script|<!--/i.test(text)) throw new Error(`${name} must not contain "</script" or "<!--"`);
}
