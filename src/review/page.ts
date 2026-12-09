// The single self-contained review page. No external assets, no framework. Item text is only ever
// written with textContent, never innerHTML.

const STYLE = `
:root { color-scheme: light; --fg: #1a1a1a; --muted: #4a4a4a; --bg: #ffffff; --panel: #f4f4f2; --line: #8a8a85; --pass: #0b5d1e; --fail: #9b1c1c; --accent: #0b4a8f; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
header, main { max-width: 60rem; margin: 0 auto; padding: 0.75rem 1rem; }
header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--line); }
h1 { font-size: 1.1rem; margin: 0; }
h2 { font-size: 0.95rem; margin: 1rem 0 0.25rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 0.6rem; margin: 0; max-height: 18rem; overflow: auto; font: 14px/1.45 ui-monospace, monospace; }
button, input[type=text], textarea { font: inherit; }
button { padding: 0.4rem 0.9rem; border: 2px solid var(--fg); background: var(--bg); color: var(--fg); border-radius: 4px; cursor: pointer; }
button[aria-pressed=true].pass { background: var(--pass); border-color: var(--pass); color: #fff; }
button[aria-pressed=true].fail { background: var(--fail); border-color: var(--fail); color: #fff; }
button[aria-pressed=true].unknown { background: var(--fg); color: #fff; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0.75rem 0; }
label { display: block; font-weight: 600; margin-top: 0.75rem; }
input[type=text], textarea { width: 100%; padding: 0.4rem; border: 1px solid var(--line); border-radius: 4px; }
textarea { min-height: 6rem; }
ul, ol { margin: 0.25rem 0; padding-left: 1.4rem; }
.muted { color: var(--muted); font-size: 0.9rem; }
#itemid { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.inline { display: inline; font-weight: normal; margin: 0; }
`;

const SCRIPT = `
"use strict";
var token = document.querySelector('meta[name="markscheme-token"]').content;
var items = [];
var index = 0;
var onlyUnlabelled = false;
var $ = function (id) { return document.getElementById(id); };

function setStatus(text) { $("status").textContent = text; }

function labelled(item) { return item.label === "pass" || item.label === "fail"; }

function fill(listId, rows, render) {
  var list = $(listId);
  list.textContent = "";
  rows.forEach(function (row) {
    var li = document.createElement("li");
    render(li, row);
    list.appendChild(li);
  });
}

function render() {
  var item = items[index];
  var done = items.filter(labelled).length;
  $("progress").textContent = items.length === 0 ? "No items" : "Item " + (index + 1) + " of " + items.length + ". Labelled " + done + " of " + items.length + ".";
  if (!item) return;
  $("itemid").textContent = item.id;
  $("input").textContent = item.input === undefined ? "(no input recorded)" : item.input;
  $("output").textContent = item.output;
  $("checks-sec").hidden = item.checks.length === 0;
  fill("checks", item.checks, function (li, text) { li.textContent = text; });
  $("steps-sec").hidden = item.steps.length === 0;
  fill("steps", item.steps, function (li, step) {
    var strong = document.createElement("strong");
    strong.textContent = step.title;
    li.appendChild(strong);
    if (step.detail) {
      var pre = document.createElement("pre");
      pre.textContent = step.detail;
      li.appendChild(pre);
    }
  });
  ["pass", "fail", "unknown"].forEach(function (name) {
    var current = item.label === null ? "unknown" : item.label;
    $("btn-" + name).setAttribute("aria-pressed", String(current === name));
  });
  $("critique").value = item.critique || "";
  $("notes").value = item.notes || "";
}

function move(step) {
  for (var i = index + step; i >= 0 && i < items.length; i += step) {
    if (!onlyUnlabelled || !labelled(items[i])) { index = i; render(); setStatus(""); return; }
  }
  setStatus(step > 0 ? "No later items." : "No earlier items.");
}

function save(label) {
  var item = items[index];
  if (!item) return;
  // A critique says why an output failed, so labelling it a pass clears the critique (notes are kept).
  if (label === "pass") $("critique").value = "";
  var body = { id: item.id, label: label, critique: $("critique").value, notes: $("notes").value };
  fetch("/api/label", {
    method: "POST",
    headers: { "content-type": "application/json", "x-markscheme-token": token },
    body: JSON.stringify(body)
  }).then(function (res) {
    return res.json().then(function (data) { return { ok: res.ok, data: data }; });
  }).then(function (r) {
    if (!r.ok) { setStatus("Not saved: " + (r.data.error || "unknown error")); return; }
    item.label = r.data.label;
    item.critique = r.data.critique;
    item.notes = r.data.notes;
    render();
    setStatus("Saved " + item.id + ".");
  }).catch(function (err) { setStatus("Not saved: " + err.message); });
}

function currentLabel() { var item = items[index]; return item ? item.label : null; }

$("btn-pass").addEventListener("click", function () { save("pass"); });
$("btn-fail").addEventListener("click", function () { save("fail"); });
$("btn-unknown").addEventListener("click", function () { save(null); });
$("save").addEventListener("click", function () { save(currentLabel()); });
$("prev").addEventListener("click", function () { move(-1); });
$("next").addEventListener("click", function () { move(1); });
$("filter").addEventListener("change", function (e) { onlyUnlabelled = e.target.checked; if (onlyUnlabelled && items[index] && labelled(items[index])) move(1); });

document.addEventListener("keydown", function (e) {
  var typing = e.target && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT" && e.target.type === "text");
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(currentLabel()); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  var map = { p: function () { save("pass"); }, f: function () { save("fail"); }, u: function () { save(null); },
    n: function () { move(1); }, j: function () { move(1); }, k: function () { move(-1); } };
  var action = map[e.key];
  if (action) { e.preventDefault(); action(); }
});

fetch("/api/items", { headers: { "x-markscheme-token": token } }).then(function (res) { return res.json(); }).then(function (data) {
  items = data.items;
  render();
}).catch(function (err) { setStatus("Could not load items: " + err.message); });
`;

/** Builds the page. `nonce` goes in the Content-Security-Policy header and the script tag; `token` is the CSRF token. */
export function renderPage(token: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="markscheme-token" content="${token}">
<title>markscheme review</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header>
  <h1>markscheme review</h1>
  <div id="progress" role="status" aria-live="polite">Loading</div>
  <div><input type="checkbox" id="filter"> <label for="filter" class="inline">Show unlabelled items only</label></div>
</header>
<main>
  <p>Item <span id="itemid"></span></p>
  <section aria-labelledby="h-input"><h2 id="h-input">Input</h2><pre id="input" tabindex="0"></pre></section>
  <section aria-labelledby="h-output"><h2 id="h-output">Output</h2><pre id="output" tabindex="0"></pre></section>
  <section id="checks-sec" aria-labelledby="h-checks" hidden><h2 id="h-checks">Failed checks</h2><ul id="checks"></ul></section>
  <section id="steps-sec" aria-labelledby="h-steps" hidden><h2 id="h-steps">Steps</h2><ol id="steps"></ol></section>
  <h2>Your verdict</h2>
  <div class="row" role="group" aria-label="Verdict">
    <button type="button" id="btn-pass" class="pass" aria-pressed="false">Pass (p)</button>
    <button type="button" id="btn-fail" class="fail" aria-pressed="false">Fail (f)</button>
    <button type="button" id="btn-unknown" class="unknown" aria-pressed="false">Unknown (u)</button>
  </div>
  <label for="critique">Critique: why it failed, in your words</label>
  <input type="text" id="critique" autocomplete="off" aria-describedby="critique-hint">
  <p id="critique-hint" class="muted">Only for failures: labelling an item a pass clears its critique. Notes are kept.</p>
  <label for="notes">Notes: what went wrong, in your own words (open coding)</label>
  <textarea id="notes"></textarea>
  <div class="row"><button type="button" id="save">Save notes (Ctrl+Enter)</button></div>
  <div class="row">
    <button type="button" id="prev">Previous (k)</button>
    <button type="button" id="next">Next (n or j)</button>
  </div>
  <p id="status" role="status" aria-live="polite"></p>
  <p class="muted">Keys: p pass, f fail, u unknown, n or j next, k previous, Ctrl+Enter save notes. Keys that label are off while you type in a text box.</p>
</main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}
