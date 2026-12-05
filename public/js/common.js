// Shared client helpers: websocket with auto-reconnect, server clock sync, DOM utils.

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export const $ = (sel, root = document) => root.querySelector(sel);

export function initial(name) {
  return esc((name || "?").trim().charAt(0).toUpperCase());
}

let clockOffset = 0; // serverNow - Date.now()
export function syncClock(serverNow) {
  if (typeof serverNow === "number") clockOffset = serverNow - Date.now();
}
export function now() {
  return Date.now() + clockOffset;
}
export function secondsLeft(deadline) {
  if (!deadline) return null;
  return Math.max(0, Math.ceil((deadline - now()) / 1000));
}

let toastTimer;
export function toast(message) {
  let el = $(".error-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "error-toast";
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3500);
}

function connBanner(show) {
  let el = $(".conn");
  if (!el) {
    el = document.createElement("div");
    el.className = "conn hidden";
    el.textContent = "Reconnecting…";
    document.body.appendChild(el);
  }
  el.classList.toggle("hidden", !show);
}

/**
 * Opens a room socket and keeps it alive. `onOpen(send)` runs on every (re)connect,
 * `onMessage(msg)` on every server message. Returns { send }.
 */
export function connect(code, { onOpen, onMessage, onFatal }) {
  let ws;
  let retry = 0;
  let pingTimer;
  let dead = false;
  const send = (obj) => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  function open() {
    if (dead || (ws && ws.readyState <= WebSocket.OPEN)) return; // already connecting/open
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/room/${code}/ws`);
    ws.onopen = () => {
      retry = 0;
      connBanner(false);
      onOpen(send);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ t: "ping" }), 20000);
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.serverNow) syncClock(msg.serverNow);
      if (msg.t === "error" && msg.fatal) {
        dead = true;
        onFatal?.(msg.message);
        return;
      }
      onMessage(msg);
    };
    ws.onclose = async (ev) => {
      clearInterval(pingTimer);
      if (dead) return;
      // Room gone? Don't loop forever.
      try {
        const r = await fetch(`/api/room/${code}/info`);
        if (r.status === 404) {
          dead = true;
          onFatal?.("That room doesn't exist anymore.");
          return;
        }
      } catch {}
      connBanner(true);
      retry = Math.min(retry + 1, 6);
      setTimeout(open, 400 * retry);
    };
  }

  open();
  // Phones drop sockets when the screen locks; reconnect promptly when they come back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && ws && ws.readyState > WebSocket.OPEN && !dead) open();
  });
  return { send };
}

export const VIBE_LABELS = { mixed: "Mixed", silly: "Silly", deep: "Deep", throwback: "Throwback", spicy: "Spicy" };

// ---------- End-of-game "who knows who" (shared by TV and phones) ----------

const pct = (c) => Math.round((c.right / c.total) * 100);
const nameTag = (p) => `<b style="color:${p.color}">${esc(p.name)}</b>`;

/** Easiest / hardest to read. */
export function knowsHighlightsHtml(k) {
  if (!k) return "";
  const card = (title, p, note) =>
    `<div class="kw-card" style="--c:${p.color}"><div class="kw-title">${title}</div><div class="kw-name">${esc(p.name)}</div><div class="kw-note">${note}</div></div>`;
  return `<div class="kw-cards">
    ${k.easiest ? card("Easiest to read", k.easiest, `guessed right ${pct(k.easiest)}% of the time (${k.easiest.right}/${k.easiest.total})`) : ""}
    ${k.hardest ? card("Hardest to read", k.hardest, `guessed right only ${pct(k.hardest)}% of the time (${k.hardest.right}/${k.hardest.total})`) : ""}
  </div>`;
}

/** One person's line: who they know best and least. `you` words it for their own phone. */
export function knowsLineHtml(p, you = false) {
  const who = you ? "You know" : `${nameTag(p)} knows`;
  const names = (list) => list.map((x) => `${nameTag(x)} (${x.right}/${x.total})`).join(" and ");
  if (p.best?.length && p.worst?.length) return `${who} ${names(p.best)} best, and ${names(p.worst)} least`;
  if (p.even) return `${who} everyone about the same (${p.even.right}/${p.even.total} right)`;
  return "";
}

/** Each person's best/least, as a list. */
export function knowsListHtml(k) {
  if (!k) return "";
  return `<div class="kw-list">${k.people
    .map((p) => knowsLineHtml(p))
    .filter(Boolean)
    .map((l) => `<div class="kw-line">${l}</div>`)
    .join("")}</div>`;
}

/** Full grid for the TV: rows guess, columns are who they guessed about. */
export function knowsGridHtml(k) {
  if (!k) return "";
  const head = k.grid.map((p) => `<th style="color:${p.color}">${esc(p.name)}</th>`).join("");
  const rows = k.grid
    .map(
      (g) =>
        `<tr><th style="color:${g.color}">${esc(g.name)}</th>${g.cells
          .map((c) =>
            c === null
              ? '<td class="self"></td>'
              : c.total
                ? `<td style="--a:${(c.right / c.total).toFixed(2)}">${c.right}/${c.total}</td>`
                : "<td>–</td>",
          )
          .join("")}</tr>`,
    )
    .join("");
  return `<table class="kw-grid"><thead><tr><th class="corner">guessed about →</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

/** Reveal timeline shared by the TV and phones: answers in, imposter (if any), then the real one. */
export function revealTimes(r) {
  const base = 300 + r.options.length * 450;
  return { tImp: r.imposter ? base + 700 : null, tReveal: base + 1600 + (r.imposter ? 2800 : 0) };
}
