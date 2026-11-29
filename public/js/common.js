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
