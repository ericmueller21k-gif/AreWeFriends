import { $, esc, initial, connect, secondsLeft, now, toast, VIBE_LABELS, knowsHighlightsHtml, knowsListHtml, knowsGridHtml, revealTimes } from "/js/common.js";

const main = $("#main");
const roomtag = $("#roomtag");
let S = null; // latest state
let sock = null;
let renderedPhase = null;
let revealKey = null;
let revealTimers = [];
let lastBeep = null;

// ---------- Sound (tiny synth, no assets) ----------
let audio;
function beep(freq = 660, dur = 0.12, type = "sine", vol = 0.15) {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.type = type;
    o.frequency.value = freq;
    g.gain.setValueAtTime(vol, audio.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + dur);
    o.connect(g).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + dur);
  } catch {}
}
document.addEventListener("click", () => audio?.resume?.(), { once: true });

// ---------- Room setup ----------
async function boot() {
  const params = new URLSearchParams(location.search);
  let code = (params.get("code") || "").toUpperCase();
  if (code) {
    const r = await fetch(`/api/room/${code}/info`);
    if (!r.ok) code = "";
  }
  if (!code) {
    const r = await fetch("/api/create", { method: "POST", body: JSON.stringify({ mode: "tv" }) });
    const data = await r.json();
    if (!r.ok) {
      main.innerHTML = `<h2>Couldn't create a room</h2><p class="sub">${esc(data.error || "Try refreshing.")}</p>`;
      return;
    }
    code = data.code;
    history.replaceState(null, "", `/tv?code=${code}`);
  }
  sock = connect(code, {
    onOpen: (send) => send({ t: "tv" }),
    onMessage: (msg) => {
      if (msg.t === "state") {
        S = msg;
        render();
      } else if (msg.t === "error") toast(msg.message);
    },
    onFatal: (message) => {
      main.innerHTML = `<h2>${esc(message)}</h2><div class="actions"><button class="btn" onclick="location.href='/tv'">Start a new room</button></div>`;
    },
  });
}

const send = (m) => sock?.send(m);
const joinUrl = () => `${location.origin}/play?code=${S.code}`;

// ---------- Rendering ----------
function render() {
  roomtag.classList.toggle("hidden", S.phase === "lobby");
  roomtag.innerHTML = `${esc(location.host)} · <b>${S.code}</b>`;
  if (S.phase !== renderedPhase) {
    renderedPhase = S.phase;
    clearRevealTimers();
    revealKey = null;
    ({ lobby: skLobby, prepping: skPrepping, writing: skWriting, generating: skGenerating, swapping: skSwapping, guessing: skGuessing, lookup: skLookup, reveal: skReveal, scores: skScores })[S.phase]?.();
  }
  ({ lobby: upLobby, writing: upTiles, swapping: upTiles, guessing: upTiles, reveal: upReveal })[S.phase]?.();
  tick();
}

function timerHTML() {
  return `<div class="timer-wrap"><div class="timer" id="timer">
    <svg viewBox="0 0 120 120"><circle class="track" cx="60" cy="60" r="52"/><circle class="prog" id="timerProg" cx="60" cy="60" r="52" stroke-dasharray="326.7" stroke-dashoffset="0"/></svg>
    <div class="num" id="timerNum"></div></div></div>`;
}

function tick() {
  if (!S) return;
  const t = $("#timer");
  if (t && S.deadline) {
    const left = secondsLeft(S.deadline);
    const total = Math.max(1, (S.deadline - S.phaseStartedAt) / 1000);
    const frac = Math.max(0, Math.min(1, (S.deadline - now()) / 1000 / total));
    $("#timerNum").textContent = left;
    $("#timerProg").style.strokeDashoffset = String(326.7 * (1 - frac));
    t.classList.toggle("urgent", left <= 10);
    if (left <= 5 && left > 0 && lastBeep !== left) {
      lastBeep = left;
      beep(left === 1 ? 990 : 740, 0.1, "square", 0.08);
    }
  }
  const adv = $("#advBar");
  if (adv && S.deadline) {
    const total = S.deadline - S.phaseStartedAt;
    adv.style.width = `${Math.min(100, ((now() - S.phaseStartedAt) / total) * 100)}%`;
  }
}
setInterval(tick, 250);

/** Keyed player tiles, updated in place so animations don't replay on every update. */
function renderTiles(container, players, { mode, showEmpty = false }) {
  const ids = new Set(players.map((p) => p.id));
  for (const el of [...container.children]) if (!ids.has(el.dataset.id)) el.remove();
  players.forEach((p, i) => {
    let el = container.querySelector(`[data-id="${p.id}"]`);
    if (!el) {
      el = document.createElement("div");
      el.className = "tile";
      el.dataset.id = p.id;
      el.innerHTML = `<div class="avatar"></div><div class="name"></div><div class="status"></div>${mode === "guessing" ? '<div class="bar"><i></i></div>' : ""}`;
      if (mode === "lobby") {
        const x = document.createElement("button");
        x.className = "x";
        x.title = "Remove player";
        x.textContent = "✕";
        x.onclick = () => send({ t: "kick", playerId: p.id });
        el.appendChild(x);
      }
    }
    if (container.children[i] !== el) container.insertBefore(el, container.children[i] ?? null);
    el.style.setProperty("--c", p.color);
    el.querySelector(".avatar").innerHTML = initial(p.name);
    el.querySelector(".name").textContent = p.name;
    el.classList.toggle("off", !p.connected);
    el.classList.toggle("done", !!p.done);
    let status = p.connected ? "" : "disconnected";
    if (mode === "lobby") status = p.connected ? "ready!" : "disconnected";
    if (mode === "writing") status = p.done ? "✓ answered" : p.connected ? "writing…" : "disconnected";
    if (mode === "swapping") status = p.done ? "✓ ready" : p.connected ? "checking…" : "disconnected";
    if (mode === "guessing") {
      status = p.done ? "✓ LOCKED IN" : `${p.answered}/${p.total} answered`;
      el.querySelector(".bar i").style.width = `${p.total ? (p.answered / p.total) * 100 : 100}%`;
    }
    el.querySelector(".status").textContent = status;
    let badge = el.querySelector(".vip-badge");
    if (mode === "lobby" && p.id === S.vipId) {
      if (!badge) el.insertAdjacentHTML("beforeend", '<div class="vip-badge">VIP</div>');
    } else badge?.remove();
  });
  container.querySelectorAll(".tile.empty").forEach((e) => e.remove());
  if (showEmpty) {
    for (let i = players.length; i < S.maxPlayers; i++) {
      container.insertAdjacentHTML("beforeend", `<div class="tile empty"><div class="avatar">?</div><div class="name">open seat</div><div class="status"></div></div>`);
    }
  }
}

// --- Lobby ---
function skLobby() {
  main.innerHTML = `
    <div class="lobby">
      <div class="join-box">
        <div class="url">Join on your phone at <b>${esc(location.host)}</b></div>
        <div class="bigcode">${S.code}</div>
        <div class="qr" id="qr"></div>
        <div class="muted" style="margin-top:.4em;font-size:.8em">or scan to join</div>
      </div>
      <div>
        <h2 style="text-align:left;font-size:1.6em">Players <span class="muted" id="pcount"></span></h2>
        <div class="tiles" id="tiles"></div>
      </div>
    </div>
    <div class="settings" id="settings"></div>
    <div class="actions"><button class="btn pink" id="startBtn">Everybody's in, start!</button></div>
    <p class="sub" id="startHint" style="margin:.8em 0 0;font-size:.9em"></p>`;
  try {
    new QRCode($("#qr"), { text: joinUrl(), width: 256, height: 256, correctLevel: QRCode.CorrectLevel.M });
  } catch {
    $("#qr").classList.add("hidden");
  }
  $("#startBtn").onclick = () => {
    audio?.resume?.();
    send({ t: "start" });
  };
}

function settingsHTML() {
  const st = S.settings;
  const opt = (vals, cur, label = (v) => v) => vals.map((v) => `<option value="${v}" ${String(v) === String(cur) ? "selected" : ""}>${label(v)}</option>`).join("");
  const n = Math.max(2, S.players.length);
  return `
    <label>Vibe <select data-k="vibe">${opt(Object.keys(VIBE_LABELS), st.vibe, (v) => VIBE_LABELS[v])}</select></label>
    <label>Rounds <select data-k="rounds">${opt([1, 2, 3, 4, 5], st.rounds)}</select></label>
    <label>Answer time <select data-k="writeSeconds">${opt([60, 90, 120, 180], st.writeSeconds, (v) => `${v}s`)}</select></label>
    <label>Imposters <select data-k="imposters">${opt(["false", "true"], String(!!st.imposters), (v) => (v === "true" ? "On" : "Off"))}</select></label>
    <label>Guess time <select data-k="secondsPerQuestion">${opt([15, 20, 30, 45, 60], st.secondsPerQuestion, (v) => `${v}s / question`)}</select></label>
    <label>Screen <select data-k="mode">${opt(["tv", "phones"], st.mode ?? "tv", (v) => (v === "tv" ? "TV + phones" : "Phones only"))}</select></label>
    <label>Swap time <select data-k="swapSeconds">${opt([0, 15, 30, 45, 60], st.swapSeconds ?? 30, (v) => (v ? `${v}s` : "Off"))}</select></label>
    <label>Auto-advance reveals <select data-k="autoAdvance">${opt(["true", "false"], String(st.autoAdvance), (v) => (v === "true" ? "On" : "Off"))}</select></label>
    <span>→ ${n} players get <b>${st.secondsPerQuestion * (n - 1)}s</b> to guess</span>`;
}

function upLobby() {
  $("#pcount").textContent = `${S.players.length}/${S.maxPlayers}`;
  renderTiles($("#tiles"), S.players, { mode: "lobby", showEmpty: true });
  const settings = $("#settings");
  if (!settings.contains(document.activeElement)) {
    settings.innerHTML = settingsHTML();
    settings.querySelectorAll("select").forEach((sel) => {
      sel.onchange = () => {
        const k = sel.dataset.k;
        const v = k === "vibe" || k === "mode" ? sel.value : k === "autoAdvance" || k === "imposters" ? sel.value === "true" : Number(sel.value);
        send({ t: "settings", settings: { [k]: v } });
        sel.blur();
      };
    });
  }
  const enough = S.players.length >= S.minPlayers;
  $("#startBtn").disabled = !enough;
  const vip = S.players.find((p) => p.id === S.vipId);
  $("#startHint").textContent = !enough
    ? `Waiting for at least ${S.minPlayers} players…`
    : vip
      ? `Press start here, or ${vip.name} (VIP) can start from their phone.`
      : "";
}

// --- Prepping / generating ---
function skPrepping() {
  main.innerHTML = `<div class="center"><div class="spinner"></div><h2>Round ${S.round}</h2><p class="sub">Cooking up questions…</p></div>`;
}
function skGenerating() {
  main.innerHTML = `<div class="center"><div class="spinner"></div><h2>Almost ready…</h2><p class="sub">Hang tight.</p></div>`;
}

// --- Writing ---
function skWriting() {
  main.innerHTML = `
    <h2>Round ${S.round}: Tell us about you</h2>
    <p class="sub">Check your phone and answer your question. Keep it honest, keep it short! Don't like yours? You get 5 shuffles.</p>
    ${timerHTML()}
    <div class="tiles centered" id="tiles"></div>
    <div class="actions"><button class="btn ghost small" id="skipBtn">Skip ahead</button></div>`;
  $("#skipBtn").onclick = () => send({ t: "skip" });
  lastBeep = null;
}

// --- Swap step: each player checks the fakes written about them ---
function skSwapping() {
  main.innerHTML = `
    <h2>Last check</h2>
    <p class="sub">Look at your phone: these are the fakes hiding your answer. Tap any that give you away to swap it, then hit Done.</p>
    ${timerHTML()}
    <div class="tiles centered" id="tiles"></div>
    <div class="actions"><button class="btn ghost small" id="skipBtn">Start guessing now</button></div>`;
  $("#skipBtn").onclick = () => send({ t: "skip" });
  lastBeep = null;
}

// --- Guessing ---
function skGuessing() {
  main.innerHTML = `
    <h2>Which answer is real?</h2>
    <p class="sub">Answer every question on your phone, then lock in. You can go back and change picks until you submit.</p>
    ${timerHTML()}
    <div class="tiles centered" id="tiles"></div>
    <div class="actions"><button class="btn ghost small" id="skipBtn">End round now</button></div>`;
  $("#skipBtn").onclick = () => send({ t: "skip" });
  lastBeep = null;
}

function upTiles() {
  const mode = S.phase;
  renderTiles($("#tiles"), S.players, { mode });
}

// --- "Look up at the TV!" countdown before results ---
function skLookup() {
  main.innerHTML = `
    <h2 style="font-size:3.2em">👀 Look up at the TV!</h2>
    <p class="sub">Phones down. The results are about to start.</p>
    ${timerHTML()}
    <div class="actions"><button class="btn ghost small" id="skipBtn">Start now</button></div>`;
  $("#skipBtn").onclick = () => send({ t: "next" });
  lastBeep = null;
  beep(660, 0.15);
  setTimeout(() => beep(880, 0.2), 160);
}

// --- Reveal ---
function clearRevealTimers() {
  revealTimers.forEach(clearTimeout);
  revealTimers = [];
  document.querySelector(".spotlight")?.remove();
}

/** "Explain yourself": full-screen call-out of the one player who got it wrong. */
function showSpotlight(r) {
  const sp = r.spotlight;
  const el = document.createElement("div");
  el.className = "spotlight";
  el.style.setProperty("--c", sp.color);
  el.innerHTML = `
    <div class="sp-card">
      <div class="sp-siren">🚨</div>
      <div class="sp-name">${esc(sp.name)}</div>
      <div class="sp-line">${esc(sp.line)}</div>
      <div class="sp-q">${esc(r.question)} <span class="muted">(about ${esc(r.subjectName)})</span></div>
      <div class="sp-row"><div class="sp-label">You picked</div><div class="sp-ans bad">${esc(sp.pick)}</div></div>
      <div class="sp-row"><div class="sp-label">Everyone else knew</div><div class="sp-ans good">${esc(r.options[r.correct].text)}</div></div>
      <div class="sp-bar"><i style="animation-duration:${sp.ms}ms"></i></div>
    </div>`;
  document.body.appendChild(el);
  [392, 370, 349, 330].forEach((f, i) => setTimeout(() => beep(f, i === 3 ? 0.6 : 0.25, "sawtooth", 0.07), i * 260));
  revealTimers.push(setTimeout(() => el.remove(), sp.ms));
}

function skReveal() {
  main.innerHTML = `<div id="revealArea"></div>
    <div class="actions" style="align-items:center">
      <div style="width:12em;height:.4em;background:var(--panel);border-radius:9px;overflow:hidden"><i id="advBar" style="display:block;height:100%;width:0;background:var(--muted)"></i></div>
      <button class="btn small" id="nextBtn">Next ▶</button>
    </div>
    <div class="tiles centered" id="scoreStrip" style="margin-top:1em;font-size:.7em"></div>`;
  $("#nextBtn").onclick = () => send({ t: "next" });
}

function upReveal() {
  const r = S.reveal;
  if (!r) return;
  const strip = $("#scoreStrip");
  strip.innerHTML = S.players
    .map((p) => `<div class="tile" style="--c:${p.color};animation:none;padding:.5em"><div class="name">${esc(p.name)}</div><div class="status" style="color:var(--ink);font-weight:700;font-size:1.1em">${p.score}</div></div>`)
    .join("");
  $("#advBar").parentElement.style.visibility = S.deadline ? "visible" : "hidden";

  const key = `${S.round}-${r.index}`;
  if (key === revealKey) return;
  revealKey = key;
  clearRevealTimers();

  const area = $("#revealArea");
  area.innerHTML = `
    <div class="reveal-head" style="--c:${r.subjectColor}">
      <div class="about">About ${esc(r.subjectName)}</div>
      <div class="question">${esc(r.question)}</div>
      <div class="count">${r.index + 1} of ${r.total}</div>
      <div id="impBanner"></div>
    </div>
    <div class="options">
      ${r.options
        .map(
          (o, i) => `<div class="option" data-i="${i}">
            <div>${esc(o.text)}</div>
            <div class="voters"></div>
          </div>`,
        )
        .join("")}
    </div>
    <div class="reveal-verdict" id="verdict"></div>`;

  const opts = [...area.querySelectorAll(".option")];
  const at = (ms, fn) => revealTimers.push(setTimeout(fn, ms));
  opts.forEach((el, i) => at(300 + i * 450, () => { el.classList.add("in"); beep(440 + i * 60, 0.07, "triangle", 0.06); }));
  const { tImp, tReveal } = revealTimes(r);
  if (r.imposter)
    at(tImp, () => {
      const imp = r.imposter;
      $("#impBanner").innerHTML = `<div class="imp-banner" style="--c:${imp.color}">${esc(imp.name)} was the imposter for ${esc(r.subjectName)}!</div>`;
      opts[imp.index]?.classList.add("imposter");
      opts[imp.index]?.insertAdjacentHTML("beforeend", `<div class="imp-tag">IMPOSTER: ${esc(imp.name)}</div>`);
      [523, 415, 330].forEach((f, i) => setTimeout(() => beep(f, 0.18, "square", 0.07), i * 160));
    });
  at(tReveal, () => {
    opts.forEach((el, i) => {
      if (i === r.correct) {
        el.classList.add("correct");
        el.insertAdjacentHTML("beforeend", '<div class="real">THE REAL ONE</div>');
      } else el.classList.add("dim");
    });
    beep(880, 0.25, "sine", 0.15);
    setTimeout(() => beep(1320, 0.3, "sine", 0.12), 120);
  });
  at(tReveal + 900, () => {
    opts.forEach((el, i) => {
      el.classList.remove("dim");
      if (i !== r.correct) el.style.opacity = ".6";
      el.querySelector(".voters").innerHTML = r.options[i].voters
        .map((v, j) => `<span class="chip" style="--c:${v.color};animation-delay:${j * 120}ms">${esc(v.name)}</span>`)
        .join("");
    });
    const c = r.correctCount;
    $("#verdict").textContent =
      r.guessers === 0
        ? ""
        : c === r.guessers
          ? `Everyone knows ${r.subjectName}! 🎉`
          : c === 0
            ? `Nobody knows ${r.subjectName}?! 😬`
            : `${c} of ${r.guessers} know the real ${r.subjectName}.`;
    if (r.imposter?.votes) $("#verdict").textContent += ` ${r.imposter.name} stole ${r.imposter.votes} vote${r.imposter.votes === 1 ? "" : "s"}.`;
  });
  if (r.spotlight) at(tReveal + 3200, () => showSpotlight(r));
}

// --- Scores ---
function skScores() {
  const players = [...S.players].sort((a, b) => b.score - a.score);
  const max = Math.max(1, ...players.map((p) => p.score));
  const final = S.isFinalRound;
  const top = players[0]?.score ?? 0;
  const winners = players.filter((p) => p.score === top);
  const knows = final && S.knows;
  main.innerHTML = `
    <h2>${final ? "Final scores" : `After round ${S.round} of ${S.rounds}`}</h2>
    ${final && top > 0 ? `<div class="winner">👑 ${winners.map((w) => esc(w.name)).join(" & ")} ${winners.length > 1 ? "know everyone best" : "knows everyone best"}!</div>` : ""}
    <div class="${knows ? "final-layout" : ""}">
    <div class="scoreboard">
      ${players
        .map(
          (p, i) => `<div class="score-row" style="--c:${p.color};animation-delay:${i * 120}ms">
            <div class="rank">${i + 1}</div><div class="name">${esc(p.name)}</div>
            <div><div class="bar" style="width:${(p.score / max) * 100}%"></div></div>
            <div class="pts">${p.score}${p.roundPoints ? `<span class="plus">+${p.roundPoints}</span>` : ""}</div>
          </div>`,
        )
        .join("")}
    </div>
    ${
      knows
        ? `<div class="kw"><h3 class="kw-h">Who knows who</h3>${knowsHighlightsHtml(knows)}${knowsListHtml(knows)}${knowsGridHtml(knows)}</div>`
        : ""
    }
    </div>
    <div class="actions"><button class="btn pink" id="nextBtn">${final ? "Back to lobby" : "Next round ▶"}</button></div>`;
  $("#nextBtn").onclick = () => send({ t: "next" });
  beep(523, 0.15);
  setTimeout(() => beep(659, 0.15), 150);
  setTimeout(() => beep(784, 0.3), 300);
}

boot();
