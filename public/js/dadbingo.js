import { $, esc } from "./common.js";

const KEY = "dadbingo-name";
const app = $("#app");
const sheet = $("#sheet");
let name = null;
try { name = localStorage.getItem(KEY); } catch {}
let state = null;
let tab = "mine"; // mine | list | boards
let viewing = null; // whose board is open in the Boards tab
let sheetItem = null;
let sheetWasOpen = false; // whether the open sheet is showing an unmarked square
let ws, retry = 0, pingTimer, toastTimer;

const fmt = (opts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", ...opts });
const timeFmt = fmt({ hour: "numeric", minute: "2-digit" });
const dayFmt = fmt({ month: "short", day: "numeric" });
const time = (ms) => timeFmt.format(ms);
const stamp = (ms) => `${dayFmt.format(ms)}, ${time(ms)} CT`;
// Let long slashed text wrap inside a small square.
const label = (i) => esc(state.items[i]).replace(/\//g, "/<wbr>");

// ---------- Connection ----------

function send(obj) {
  if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true; }
  toast("Not connected. Try again in a second.");
  return false;
}

function connect() {
  const sock = (ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/bingo/ws`));
  sock.onopen = () => {
    retry = 0;
    $("#conn").classList.add("hidden");
    if (name) sock.send(JSON.stringify({ t: "join", name }));
    clearInterval(pingTimer);
    pingTimer = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send('{"t":"ping"}'), 25000);
  };
  sock.onmessage = (e) => onMessage(JSON.parse(e.data));
  sock.onclose = () => {
    if (sock !== ws) return;
    clearInterval(pingTimer);
    $("#conn").classList.remove("hidden");
    setTimeout(() => sock === ws && connect(), Math.min(8000, 500 * 2 ** retry++));
  };
}
// Phones drop sockets in the background: come straight back when the page is reopened.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && ws?.readyState !== WebSocket.OPEN && ws?.readyState !== WebSocket.CONNECTING) connect();
});

function onMessage(msg) {
  if (msg.t === "you") {
    name = msg.name;
    try { localStorage.setItem(KEY, name); } catch {}
  } else if (msg.t === "error") {
    toast(msg.message);
    const b = $(".join .btn");
    if (b) b.disabled = false;
  } else if (msg.t === "state" && name) {
    const before = state;
    state = msg;
    render();
    if (before) announce(before);
    if (sheetItem !== null) {
      const marked = !!state.marks[sheetItem];
      if (marked === sheetWasOpen) openSheet(sheetItem); // someone else changed the square being looked at
    }
  }
}

function announce(before) {
  const had = new Set(before.players.filter((p) => p.bingoAt).map((p) => p.name));
  const won = state.players.filter((p) => p.bingoAt && !had.has(p.name)).map((p) => (p.name === name ? "You" : p.name));
  if (won.length) return toast(`BINGO! ${won.join(" and ")} got a line.`);
  for (const [i, m] of Object.entries(state.marks)) {
    if (!before.marks[i] && m.by !== name) return toast(`${m.by} got “${state.items[i].replace(/[“”]/g, "")}”`);
  }
}

function toast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

// ---------- Screens ----------

function renderJoin() {
  app.innerHTML = `<div class="join">
    <h1>Dad Christmas Bingo</h1>
    <p>Enter your name to get your board.</p>
    <form><input id="name" maxlength="16" autocomplete="given-name" placeholder="Your name" aria-label="Your name" required />
    <button class="btn">Get my board</button></form>
    <small>Your board is yours for good. On another phone, use the same name to get it back.</small></div>`;
  $("form", app).onsubmit = (e) => {
    e.preventDefault();
    const n = $("#name").value.trim();
    if (n && send({ t: "join", name: n })) { name = n; $(".join .btn").disabled = true; }
  };
}

function boardHtml(p, editable) {
  const win = new Set(state.lines.filter((l) => l.every((sq) => state.marks[p.board[sq]])).flat());
  const cells = p.board.map((i, sq) => {
    const m = state.marks[i];
    const cls = `cell${m ? " marked" : ""}${win.has(sq) ? " win" : ""}`;
    const inner = `<span class="txt">${label(i)}</span>${m ? `<span class="tag"><b>${esc(m.by)}</b>${time(m.at)}</span>` : ""}`;
    // On someone else's board only filled squares open (to read the details).
    return editable || m ? `<button class="${cls}" data-item="${i}">${inner}</button>` : `<div class="${cls}">${inner}</div>`;
  });
  return `<div class="board"><div class="letters" aria-hidden="true">${[..."BINGO"].map((c) => `<span>${c}</span>`).join("")}</div><div class="grid">${cells.join("")}</div></div>`;
}

function winnerHtml() {
  const w = state.players.filter((p) => p.bingoAt).sort((a, b) => a.bingoAt - b.bingoAt);
  if (!w.length) return "";
  const first = w.filter((p) => p.bingoAt === w[0].bingoAt).map((p) => esc(p.name));
  return `<div class="winner">First bingo: ${first.join(" and ")}, ${time(w[0].bingoAt)}</div>`;
}

function render() {
  if (!name) return renderJoin();
  const me = state?.players.find((p) => p.name === name);
  if (!me) return;
  const done = Object.keys(state.marks).length;
  let body;
  if (tab === "mine") {
    body = winnerHtml() + boardHtml(me, true) + `<p class="hint">Tap a square when Dad does it. All times are Central.</p>`;
  } else if (tab === "list") {
    const left = state.items.map((_, i) => i).filter((i) => !state.marks[i]);
    const got = Object.entries(state.marks).sort((a, b) => b[1].at - a[1].at);
    body = `<div class="panel"><h2>Still to go (${left.length})</h2>${left.map((i) => `<button class="row" data-item="${i}">${label(i)}</button>`).join("") || `<div class="row">He did everything.</div>`}</div>`;
    if (got.length) body += `<div class="panel"><h2>Done (${got.length})</h2>${got.map(([i, m]) => `<button class="row" data-item="${i}"><s>${label(i)}</s><span class="small">${esc(m.by)}, ${stamp(m.at)}</span>${m.comment ? `<span class="small">“${esc(m.comment)}”</span>` : ""}</button>`).join("")}</div>`;
  } else {
    const p = viewing && state.players.find((x) => x.name === viewing);
    if (p) {
      body = `<div class="viewing"><b>${esc(p.name)}'s board</b><button class="link" data-back>All boards</button></div>` + boardHtml(p, false) + `<p class="hint">Just looking. You can only tap squares on your own board.</p>`;
    } else {
      body = winnerHtml() + `<div class="panel"><h2>Boards</h2>${state.players.map((x) => `<button class="row person" data-view="${esc(x.name)}"><span>${esc(x.name)}${x.name === name ? " (you)" : ""}</span>${x.bingoAt ? `<span class="pill">Bingo ${time(x.bingoAt)}</span>` : `<span class="go">View</span>`}</button>`).join("")}</div><p class="hint">Not ${esc(name)}? <button class="link" data-switch>Use a different name</button></p>`;
    }
  }
  const y = scrollY;
  app.innerHTML = `<div class="head"><h1>Dad Christmas Bingo</h1><div class="who">${esc(name)}</div></div>${body}
    <nav class="tabs">${[["mine", "My board"], ["list", `List (${done}/25)`], ["boards", "Boards"]].map(([k, t]) => `<button data-tab="${k}" class="${tab === k ? "on" : ""}">${t}</button>`).join("")}</nav>`;
  scrollTo(0, y);
}

app.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.tab) { tab = d.tab; viewing = null; render(); scrollTo(0, 0); }
  else if (d.view) { viewing = d.view; render(); scrollTo(0, 0); }
  else if ("back" in d) { viewing = null; render(); }
  else if (d.item) openSheet(+d.item);
  else if ("switch" in d) {
    try { localStorage.removeItem(KEY); } catch {}
    location.reload();
  }
});

// ---------- Square details / confirm ----------

function openSheet(i) {
  const m = state.marks[i];
  sheetItem = i;
  sheetWasOpen = !m;
  const readOnly = tab === "boards";
  sheet.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><h3>${label(i)}</h3>${
    m
      ? `<p class="meta"><b>${esc(m.by)}</b> got this, ${stamp(m.at)}</p>${m.comment ? `<p class="quote">${esc(m.comment)}</p>` : ""}${m.by === name && !readOnly ? `<button class="btn" data-undo>Undo</button>` : ""}<button class="cancel" data-close>Close</button>`
      : `<textarea id="comment" rows="2" maxlength="140" placeholder="Add a comment (optional)" aria-label="Comment"></textarea><button class="btn" data-mark>Mark it for everyone</button><button class="cancel" data-close>Cancel</button>`
  }</div>`;
  sheet.classList.remove("hidden");
}
function closeSheet() {
  sheetItem = null;
  sheet.classList.add("hidden");
}
sheet.addEventListener("click", (e) => {
  const d = e.target.closest("button")?.dataset;
  if (e.target === sheet || (d && "close" in d)) return closeSheet();
  if (!d) return;
  const item = sheetItem;
  if ("mark" in d && send({ t: "mark", item, comment: $("#comment").value })) closeSheet();
  if ("undo" in d && send({ t: "undo", item })) closeSheet();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeSheet());

if (!name) renderJoin();
connect();
