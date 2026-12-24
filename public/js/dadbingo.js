import { $, esc } from "./common.js";

const KEY = "dadbingo-name";
const FREE = -1;
const app = $("#app");
const sheet = $("#sheet");
let name = null;
try { name = localStorage.getItem(KEY); } catch {}
let state = null;
let tab = "mine"; // mine | list | boards
let viewing = null; // whose board is open in the Boards tab
let newGameArmed = false; // New game needs a second tap: it clears everyone's board
let sheetItem = null;
let sheetSig = ""; // who had tapped the open square when the sheet was drawn
let ws, retry = 0, pingTimer, toastTimer;

const fmt = (opts) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", ...opts });
const timeFmt = fmt({ hour: "numeric", minute: "2-digit" });
const dayFmt = fmt({ month: "short", day: "numeric" });
const time = (ms) => timeFmt.format(ms);
const shortTime = (ms) => time(ms).replace(/\s*[AP]M$/, ""); // squares are tiny; details show the full time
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
  if (msg.t === "newGame") {
    if (!name) return;
    state = null;
    tab = "mine";
    viewing = null;
    newGameArmed = false;
    closeSheet();
    send({ t: "join", name });
    toast(msg.by === name ? "New game started." : `${msg.by} started a new game.`);
  } else if (msg.t === "you") {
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
    else syncAlerts();
    if (sheetItem !== null) {
      // Someone else changed the square being looked at: redraw, keeping any half-typed comment.
      if (sig(sheetItem) !== sheetSig) {
        const typed = $("#comment")?.value;
        openSheet(sheetItem);
        if (typed && $("#comment")) $("#comment").value = typed;
      }
    }
  }
}

function announce(before) {
  const had = new Set(before.players.filter((p) => p.bingoAt).map((p) => p.name));
  const won = state.players.filter((p) => p.bingoAt && !had.has(p.name)).map((p) => (p.name === name ? "You" : p.name));
  if (won.length) return celebrate(`${won.join(" and ")} got a line!`);
  for (const [i, taps] of Object.entries(state.marks)) {
    const m = taps.at(-1);
    if (taps.length > (before.marks[i]?.length ?? 0) && m.by !== name) return toast(`${m.by} marked “${state.items[i].replace(/[“”]/g, "")}”`);
  }
}

function toast(text) {
  const el = $("#toast");
  el.textContent = text;
  el.className = "toast";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4000);
}

/** Small win moment: gold popup and a few seconds of confetti. */
function celebrate(text) {
  toast(text);
  $("#toast").innerHTML = `<b>BINGO!</b>${esc(text)}`;
  $("#toast").classList.add("win-pop");
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const c = document.createElement("div");
  c.className = "confetti";
  c.innerHTML = Array.from({ length: 36 }, (_, i) => `<i style="left:${Math.random() * 100}%;background:${["#d9a72e", "#b5202b", "#fff9ec"][i % 3]};animation-delay:${Math.random() * 0.9}s"></i>`).join("");
  document.body.append(c);
  setTimeout(() => c.remove(), 4000);
}

// ---------- Phone alerts ----------

const canPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const isApple = /iPhone|iPad/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
let alertsOn = false;

const subMessage = (t, sub) => {
  const { endpoint, keys } = sub.toJSON();
  return { t, sub: { endpoint, p256dh: keys.p256dh, auth: keys.auth } };
};
const worker = async () => {
  await navigator.serviceWorker.register("/dadbingo-sw.js", { scope: "/dadbingo" });
  return navigator.serviceWorker.ready;
};
const keyBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** If this phone already has alerts on, make sure the server knows (and under the current name). */
async function syncAlerts() {
  if (!canPush || Notification.permission !== "granted") return;
  try {
    const sub = await (await navigator.serviceWorker.getRegistration("/dadbingo"))?.pushManager.getSubscription();
    // A subscription made for an earlier game doesn't count here.
    const key = sub && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (key !== state.pushKey) return;
    alertsOn = true;
    send(subMessage("alerts", sub));
    render();
  } catch {}
}

async function toggleAlerts() {
  if (!canPush) {
    sheetItem = null;
    sheet.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><h3>Phone alerts</h3>${
      isApple
        ? `<p>iPhones only allow alerts from your Home Screen:</p><ol><li>Tap the Share button in Safari (it may be under the three dots).</li><li>Tap <b>Add to Home Screen</b>.</li><li>Open Bingo from your Home Screen, enter the name <b>${esc(name)}</b>, and turn on alerts there.</li></ol>`
        : `<p>This browser doesn't allow alerts. Try opening the link in Chrome.</p>`
    }<button class="cancel" data-close>Close</button></div>`;
    sheet.classList.remove("hidden");
    return;
  }
  try {
    if (alertsOn) {
      const sub = await (await worker()).pushManager.getSubscription();
      if (sub) { send(subMessage("alertsOff", sub)); await sub.unsubscribe(); }
      alertsOn = false;
      toast("Alerts are off.");
    } else {
      if ((await Notification.requestPermission()) !== "granted") return toast("Alerts are blocked in this phone's settings.");
      const pm = (await worker()).pushManager;
      const old = await pm.getSubscription();
      if (old) await old.unsubscribe();
      const sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(state.pushKey) });
      if (!send(subMessage("alerts", sub))) return;
      alertsOn = true;
      toast("Alerts are on.");
    }
    render();
  } catch (err) {
    console.error(err);
    toast("Alerts didn't work on this phone.");
  }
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
  const win = new Set(state.lines.filter((l) => l.every((sq) => p.board[sq] === FREE || state.marks[p.board[sq]])).flat());
  const cells = p.board.map((i, sq) => {
    if (i === FREE) return `<div class="cell marked free${win.has(sq) ? " win" : ""}"><span class="txt">FREE</span></div>`;
    const m = state.marks[i];
    const cls = `cell${m ? ` marked x${m.length}` : ""}${win.has(sq) ? " win" : ""}`;
    const inner = `<span class="txt">${label(i)}</span>${m ? `<span class="tags">${m.map((t) => `<span class="tag"><b>${esc(t.by)}</b> ${shortTime(t.at)}</span>`).join("")}</span>` : ""}`;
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
    body = winnerHtml() + boardHtml(me, true) + `<p class="hint">Tap a square when Dad does it. All times are Central.</p><button class="alerts" data-alerts>${alertsOn ? "Phone alerts are on. Turn off" : "Turn on phone alerts"}</button>`;
  } else if (tab === "list") {
    const left = state.items.map((_, i) => i).filter((i) => !state.marks[i]);
    const got = Object.entries(state.marks).sort((a, b) => b[1].at(-1).at - a[1].at(-1).at);
    body = `<div class="panel"><h2>Still to go (${left.length})</h2>${left.map((i) => `<button class="row" data-item="${i}">${label(i)}</button>`).join("") || `<div class="row">He did everything.</div>`}</div>`;
    if (got.length) body += `<div class="panel"><h2>Done (${got.length})</h2>${got.map(([i, m]) => `<button class="row" data-item="${i}"><s>${label(i)}</s>${m.map((t) => `<span class="small">${esc(t.by)}, ${stamp(t.at)}</span>${t.comment ? `<span class="small">“${esc(t.comment)}”</span>` : ""}`).join("")}</button>`).join("")}</div>`;
  } else {
    const p = viewing && state.players.find((x) => x.name === viewing);
    if (p) {
      body = `<div class="viewing"><b>${esc(p.name)}'s board</b><button class="link" data-back>All boards</button></div>` + boardHtml(p, false) + `<p class="hint">Just looking. You can only tap squares on your own board.</p>`;
    } else {
      body = winnerHtml() + `<div class="panel"><h2>Boards</h2>${state.players.map((x) => `<button class="row person" data-view="${esc(x.name)}"><span>${esc(x.name)}${x.name === name ? " (you)" : ""}</span>${x.bingoAt ? `<span class="pill">Bingo ${time(x.bingoAt)}</span>` : `<span class="go">View</span>`}</button>`).join("")}</div><p class="hint">Not ${esc(name)}? <button class="link" data-switch>Use a different name</button></p><button class="alerts" data-newgame>${newGameArmed ? "Tap again to clear everyone's board" : "New game"}</button>`;
    }
  }
  const y = scrollY;
  app.innerHTML = `<div class="head"><h1>Dad Christmas Bingo</h1><div class="who">${esc(name)}</div></div>${body}
    <nav class="tabs">${[["mine", "My board"], ["list", `List (${done}/${state.items.length})`], ["boards", "Boards"]].map(([k, t]) => `<button data-tab="${k}" class="${tab === k ? "on" : ""}">${t}</button>`).join("")}</nav>`;
  scrollTo(0, y);
}

app.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = b.dataset;
  if (d.tab) { tab = d.tab; viewing = null; render(); scrollTo(0, 0); }
  else if (d.view) { viewing = d.view; render(); scrollTo(0, 0); }
  else if ("newgame" in d) {
    if (newGameArmed) return void send({ t: "newGame" });
    newGameArmed = true;
    render();
    setTimeout(() => { newGameArmed = false; if (tab === "boards" && !viewing) render(); }, 5000);
  }
  else if ("alerts" in d) toggleAlerts();
  else if ("back" in d) { viewing = null; render(); }
  else if (d.item) openSheet(+d.item);
  else if ("switch" in d) {
    try { localStorage.removeItem(KEY); } catch {}
    location.reload();
  }
});

// ---------- Square details / confirm ----------

const sig = (i) => (state.marks[i] ?? []).map((t) => t.by + t.at).join();

function openSheet(i) {
  const taps = state.marks[i] ?? [];
  sheetItem = i;
  sheetSig = sig(i);
  const mine = taps.some((t) => t.by === name);
  const canTap = tab !== "boards" && !mine && taps.length < state.maxTaps;
  const who = taps.map((t) => `<p class="meta"><b>${esc(t.by)}</b>, ${stamp(t.at)}</p>${t.comment ? `<p class="quote">${esc(t.comment)}</p>` : ""}`).join("");
  sheet.innerHTML = `<div class="sheet" role="dialog" aria-modal="true"><h3>${label(i)}</h3>${who}${
    canTap ? `<textarea id="comment" rows="2" maxlength="140" placeholder="Add a comment (optional)" aria-label="Comment"></textarea><button class="btn" data-mark>${taps.length ? "I heard it too" : "Mark it for everyone"}</button>` : ""
  }${mine && tab !== "boards" ? `<button class="btn" data-undo>Undo mine</button>` : ""}<button class="cancel" data-close>${canTap ? "Cancel" : "Close"}</button></div>`;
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
