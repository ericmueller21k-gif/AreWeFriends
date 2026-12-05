import { $, esc, connect, secondsLeft, now, toast, VIBE_LABELS, knowsHighlightsHtml, knowsListHtml, knowsLineHtml, revealTimes } from "/js/common.js";

const code = (new URLSearchParams(location.search).get("code") || "").toUpperCase();
if (!/^[A-Z]{4}$/.test(code)) location.href = "/";

const KEY = `awf:${code}`;
const screen = $("#screen");
let S = null;
let sock;
let creds = load();
let joining = false;

// Local UI state
let renderKey = null;
let draft = "";
let editing = false;
let cur = 0; // current card in guessing; === cards.length means review screen
let localPicks = {};
let revealShownKey = null;

function load() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "null");
  } catch {
    return null;
  }
}
function save(v) {
  creds = v;
  try {
    v ? localStorage.setItem(KEY, JSON.stringify(v)) : localStorage.removeItem(KEY);
  } catch {}
}

const send = (m) => sock?.send(m);

sock = connect(code, {
  onOpen: (s) => {
    if (creds) {
      joining = true;
      s({ t: "join", playerId: creds.playerId, token: creds.token, name: creds.name });
    }
    else if (!S) showJoinForm();
  },
  onMessage: (msg) => {
    if (msg.t === "joined") {
      save({ ...(creds || {}), playerId: msg.playerId, token: msg.token, name: creds?.name ?? pendingName });
      joining = false;
    } else if (msg.t === "state") {
      if (!creds) return;
      S = msg;
      render();
    } else if (msg.t === "kicked") {
      save(null);
      S = null;
      renderKey = null;
      showJoinForm("You were removed from the game.");
    } else if (msg.t === "error") {
      toast(msg.message);
      if (joining) {
        joining = false;
        save(null);
        S = null;
        showJoinForm();
      }
    }
  },
  onFatal: (message) => {
    save(null);
    $("#top").classList.add("hidden");
    screen.innerHTML = `<div class="big-msg"><div><span class="emoji">🚪</span>${esc(message)}<br><br><a class="btn" href="/">Back</a></div></div>`;
  },
});

// ---------- Join ----------
let pendingName = "";
function showJoinForm(note = "") {
  renderKey = "join";
  $("#top").classList.add("hidden");
  screen.innerHTML = `
    <h2 class="logo">Are We Friends<span class="q">?</span></h2>
    <p class="muted">Room <b style="color:var(--accent);letter-spacing:.1em">${code}</b></p>
    ${note ? `<p style="color:var(--bad)">${esc(note)}</p>` : ""}
    <form id="joinForm">
      <input id="name" class="text-input" maxlength="14" placeholder="Your name" autocomplete="nickname" />
      <button class="btn" style="width:100%;margin-top:14px" type="submit">Join</button>
    </form>`;
  const input = $("#name");
  input.value = localStorage.getItem("awf:lastName") || "";
  input.focus();
  $("#joinForm").onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    pendingName = name;
    try {
      localStorage.setItem("awf:lastName", name);
    } catch {}
    joining = true;
    creds = { name };
    send({ t: "join", name });
  };
}

// ---------- Header + clock ----------
function header() {
  const me = S.players.find((p) => p.id === S.me);
  $("#top").classList.remove("hidden");
  $("#me").innerHTML = me
    ? `<span class="dot" style="--c:${me.color}"></span>${esc(me.name)}${S.vipId === S.me ? ' <span class="muted" style="font-size:.8rem">(VIP)</span>' : ""} <span class="muted" style="font-size:.9rem">· ${me.score} pts</span>`
    : "";
}
function updateClock() {
  const clock = $("#clock");
  const timed = S && ["writing", "swapping", "guessing", "lookup"].includes(S.phase) && S.deadline;
  clock.classList.toggle("hidden", !timed);
  if (timed) {
    const left = secondsLeft(S.deadline);
    clock.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    clock.classList.toggle("urgent", left <= 10);
  }
  // Imposter games: shuffles lock 30s in.
  const sb = $("#shuffleBtn");
  const lockAt = S?.phase === "writing" && S.writing?.shuffleLockAt;
  if (sb && lockAt) {
    const secs = Math.ceil((lockAt - now()) / 1000);
    if (secs > 0) sb.textContent = `🔀 Shuffle ${S.writing.shuffles}/${S.writing.maxShuffles} · ${secs}s`;
    else {
      sb.textContent = "Shuffles locked";
      sb.disabled = true;
    }
  }
  const il = $("#impLockLeft");
  if (il && S?.imposter?.lockAt) il.textContent = Math.max(0, Math.ceil((S.imposter.lockAt - now()) / 1000));
}
setInterval(updateClock, 250);

const isVip = () => S.vipId === S.me;
/** Phones-only rooms: every phone also shows what the TV normally would. */
const phonesMode = () => S?.settings?.mode === "phones";

/** In phones-only rooms, show who we're still waiting on (the TV normally shows this). */
function waitingOn() {
  if (!phonesMode()) return "";
  const left = S.players.filter((p) => p.connected && p.done === false).map((p) => esc(p.name));
  return left.length ? `<div class="muted" style="font-size:.95rem;margin-top:12px">Waiting on: ${left.join(", ")}</div>` : "";
}
const buzz = () => navigator.vibrate?.(60);

// ---------- Render ----------
function render() {
  header();
  const imp = S.imposter;
  if (impRound !== S.round) {
    impRound = S.round;
    impDraft = "";
    impSeenAnswer = null;
  }
  if (imp?.targetAnswer && imp.targetAnswer !== impSeenAnswer) {
    if (impSeenAnswer !== null || S.phase === "writing") {
      buzz();
      toast(`${imp.targetName} answered. Check it and edit your fake if you want.`);
    }
    impSeenAnswer = imp.targetAnswer;
  }
  updateClock();
  const fn = { lobby: lobby, prepping: prepping, writing: writing, generating: generating, swapping: swapping, guessing: guessing, lookup: lookup, reveal: reveal, scores: scores }[S.phase];
  fn?.();
}

function setScreen(key, html) {
  if (key !== renderKey) {
    if (renderKey && renderKey.split(":")[0] !== key.split(":")[0]) buzz();
    renderKey = key;
    screen.innerHTML = html;
    return true;
  }
  return false;
}

function lobby() {
  editing = false;
  draft = "";
  cur = 0;
  localPicks = {};
  const key = `lobby:${isVip()}:${JSON.stringify(S.settings)}:${S.players.map((p) => p.id + p.connected).join()}`;
  const inviteUrl = `${location.origin}/${S.code}`;
  const st = S.settings;
  const opt = (vals, c, label = (v) => v) => vals.map((v) => `<option value="${v}" ${String(v) === String(c) ? "selected" : ""}>${label(v)}</option>`).join("");
  const changed = setScreen(
    key,
    `${
      phonesMode()
        ? `<div class="invite">
         <div class="muted" style="font-size:.9rem">Room code</div>
         <div class="invite-code">${S.code}</div>
         <button class="btn" id="inviteBtn" style="width:100%">Invite friends</button>
         <div class="invite-link">${esc(inviteUrl.replace(/^https?:\/\//, ""))}</div>
         <div class="qr" id="qr"></div>
         <div class="muted" style="font-size:.85rem;margin-top:6px">Friends in the room can scan this</div>
       </div>
       <p class="muted center" style="margin:14px 0 4px">You're in! The game starts when everyone's here.</p>`
        : `<div class="big-msg" style="flex:0;padding-top:30px"><div><span class="emoji">🎉</span>You're in!<br><span class="muted" style="font-size:1rem">Look at the TV. The game starts when everyone's here.</span></div></div>`
    }
     <div class="player-list">${S.players.map((p) => `<span class="chip" style="--c:${p.color}">${esc(p.name)}</span>`).join("")}</div>
     ${
       isVip()
         ? `<div class="host-panel">
        <h3>You're the VIP: you run the game</h3>
        <label>Vibe <select data-k="vibe">${opt(Object.keys(VIBE_LABELS), st.vibe, (v) => VIBE_LABELS[v])}</select></label>
        <label>Rounds <select data-k="rounds">${opt([1, 2, 3, 4, 5], st.rounds)}</select></label>
        <label>Answer time <select data-k="writeSeconds">${opt([60, 90, 120, 180], st.writeSeconds, (v) => `${v}s`)}</select></label>
        <label>Guess time <select data-k="secondsPerQuestion">${opt([15, 20, 30, 45, 60], st.secondsPerQuestion, (v) => `${v}s / question`)}</select></label>
        <label>Imposters <select data-k="imposters">${opt(["false", "true"], String(!!st.imposters), (v) => (v === "true" ? "On" : "Off"))}</select></label>
        <label>Screen <select data-k="mode">${opt(["tv", "phones"], st.mode ?? "tv", (v) => (v === "tv" ? "TV + phones" : "Phones only"))}</select></label>
        <label>Swap time <select data-k="swapSeconds">${opt([0, 15, 30, 45, 60], st.swapSeconds ?? 30, (v) => (v ? `${v}s` : "Off"))}</select></label>
        <button class="btn pink" id="startBtn" style="width:100%;margin-top:6px" ${S.players.length < S.minPlayers ? "disabled" : ""}>Start game (${S.players.length} players)</button>
      </div>`
         : ""
     }
     <div style="margin-top:auto;padding-top:20px;text-align:center"><button class="btn ghost small" id="leaveBtn">Leave game</button></div>`,
  );
  if (!changed) return;
  screen.querySelectorAll("select").forEach((sel) => {
    sel.onchange = () => {
      const k = sel.dataset.k;
      const v = k === "vibe" || k === "mode" ? sel.value : k === "imposters" ? sel.value === "true" : Number(sel.value);
      send({ t: "settings", settings: { [k]: v } });
    };
  });
  $("#startBtn") && ($("#startBtn").onclick = () => send({ t: "start" }));
  const inviteBtn = $("#inviteBtn");
  if (inviteBtn) {
    inviteBtn.onclick = async () => {
      try {
        if (navigator.share) await navigator.share({ title: "Are We Friends?", text: "Join my game", url: inviteUrl });
        else {
          await navigator.clipboard.writeText(inviteUrl);
          toast("Invite link copied");
        }
      } catch {}
    };
    try {
      new QRCode($("#qr"), { text: inviteUrl, width: 160, height: 160, correctLevel: QRCode.CorrectLevel.M });
    } catch {
      $("#qr")?.remove();
    }
  }
  $("#leaveBtn").onclick = () => {
    send({ t: "leave" });
    save(null);
    location.href = "/";
  };
}

function prepping() {
  setScreen("prepping", `<div class="big-msg"><div><div class="spinner"></div>Round ${S.round}: getting your question ready…</div></div>`);
}

/** 👍/👎 buttons. Updated in place so tapping them never wipes what you're typing. */
function rateRow(label) {
  return `<div class="rate"><span class="muted">${label}</span>
    <button data-rate="1" aria-label="Good question">👍</button>
    <button data-rate="-1" aria-label="Bad question">👎</button></div>`;
}
function syncRating(value) {
  screen.querySelectorAll("[data-rate]").forEach((b) => {
    const v = Number(b.dataset.rate);
    b.classList.toggle("on", v === value);
    b.onclick = () => send({ t: "rate", value: v === value ? 0 : v });
  });
}

let draftQuestion = null;
// Imposter duty
let impDraft = "";
let impIntroRound = null;
let impSeenAnswer = null;
let impRound = null;
let jokeDraft = false;
function writing() {
  const w = S.writing;
  if (!w) {
    setScreen("writing:none", `<div class="big-msg"><div><span class="emoji">⏳</span>Hang tight, others are answering.</div></div>`);
    return;
  }
  if (S.imposter && impIntroRound !== S.round) {
    const imp = S.imposter;
    setScreen(
      `imposter:intro:${S.round}`,
      `<div class="big-msg"><div>
         <div class="muted" style="font-size:1rem">This round</div>
         <div style="font-size:1.7rem;font-weight:700;margin:6px 0">You're the imposter for <span style="color:${imp.targetColor}">${esc(imp.targetName)}</span></div>
         <p class="muted" style="font-size:1rem;margin:10px 0 18px">Answer your own question first. Once ${esc(imp.targetName)}'s question locks, you'll see it and write a fake answer as them. You'll see their real answer when they submit, so you can tweak yours. Every vote your fake steals is +1. Keep it secret.</p>
         <button class="btn pink" id="impGotIt">Got it</button>
       </div></div>`,
    ) && ($("#impGotIt").onclick = () => {
      impIntroRound = S.round;
      renderKey = null;
      writing();
    });
    return;
  }
  if (w.question !== draftQuestion) {
    // New question (new round or shuffled): start a fresh answer.
    draftQuestion = w.question;
    draft = "";
    jokeDraft = false;
    editing = false;
  }
  if (w.answer && !editing) {
    const changedDone = setScreen(
      `writing:done:${w.question}:${w.answer}:${waitingOn()}:${impKey()}`,
      `<div class="qcard"><div class="question">${esc(w.question)}</div>
         <div class="muted" style="font-size:.9rem">Your answer</div>
         <div style="font-size:1.2rem;font-weight:600;margin:4px 0 ${w.joke ? 6 : 16}px">${esc(w.answer)}</div>
         ${w.joke ? '<div class="muted" style="font-size:.85rem;margin-bottom:14px">Marked as a joke</div>' : ""}
         <div class="tools"><button class="btn ghost small" id="editBtn">Edit</button>${rateRow("Rate this question")}</div></div>
       ${impBlock()}
       <div class="big-msg" style="flex:0;padding:16px"><div><span class="emoji">✅</span>Got it! Waiting for everyone else…${waitingOn()}</div></div>`,
    );
    if (changedDone) {
      $("#editBtn").onclick = () => {
        editing = true;
        draft = w.answer;
        jokeDraft = !!w.joke;
        renderKey = null;
        writing();
      };
      bindImp();
    }
    syncRating(w.rating);
    return;
  }
  const left = w.maxShuffles - w.shuffles;
  const changed = setScreen(
    `writing:edit:${w.question}:${w.shuffles}:${impKey()}`,
    `<div class="qcard">
       <div class="about" style="--c:var(--accent)">About you</div>
       <div class="question">${esc(w.question)}</div>
       <div class="tools">
         <button class="btn ghost small" id="shuffleBtn" ${left <= 0 ? "disabled" : ""}>🔀 Shuffle ${w.shuffles}/${w.maxShuffles}</button>
         ${rateRow("")}
       </div>
       <textarea id="answer" class="text-input" maxlength="200" placeholder="Type how you'd actually say it…"></textarea>
       <div class="counter"><span id="cnt">0</span>/200</div>
       <button type="button" class="joke-toggle" id="jokeBtn" aria-pressed="false"><span class="box"></span><span>This is a joke answer<em class="joke-note">If your answer is meant to be funny, check this so it's better disguised among the fakes.</em></span></button>
       <button class="btn" id="sendBtn" style="width:100%">Submit answer</button>
     </div>
     ${impBlock()}
     <p class="muted center" style="font-size:.9rem">Write it the way you'd actually say it. Fake answers get mixed in with yours!</p>`,
  );
  syncRating(w.rating);
  if (!changed) return;
  bindImp();
  const ta = $("#answer");
  ta.value = draft;
  $("#cnt").textContent = ta.value.length;
  ta.oninput = () => {
    draft = ta.value;
    $("#cnt").textContent = ta.value.length;
  };
  $("#shuffleBtn").onclick = () => {
    if (left <= 0) return;
    $("#shuffleBtn").disabled = true;
    send({ t: "shuffle" });
  };
  const jokeBtn = $("#jokeBtn");
  const syncJoke = () => {
    jokeBtn.classList.toggle("on", jokeDraft);
    jokeBtn.setAttribute("aria-pressed", String(jokeDraft));
  };
  syncJoke();
  jokeBtn.onclick = () => {
    jokeDraft = !jokeDraft;
    syncJoke();
  };
  $("#sendBtn").onclick = () => {
    const text = ta.value.trim();
    if (!text) return toast("Type an answer first.");
    editing = false;
    send({ t: "answer", text, joke: jokeDraft });
  };
}

function generating() {
  editing = false;
  setScreen(`generating:${impKey()}`, `${impBlock()}<div class="big-msg"><div><div class="spinner"></div>Waiting for everyone…</div></div>`) && bindImp();
}

function swapping() {
  const w = S.swapping;
  if (!w) {
    setScreen(`swapping:none:${impKey()}`, `${impBlock()}<div class="big-msg"><div><span class="emoji">⏳</span>Sit tight, everyone's almost ready.</div></div>`) && bindImp();
    return;
  }
  if (w.done) {
    setScreen(`swapping:done:${waitingOn()}:${impKey()}`, `${impBlock()}<div class="big-msg"><div><span class="emoji">✅</span>Locked in!<br><span class="muted" style="font-size:1rem">Waiting for everyone…</span>${waitingOn()}</div></div>`) && bindImp();
    return;
  }
  const changed = setScreen(
    `swapping:${w.swapsLeft}:${w.fakes.join("|")}:${impKey()}`,
    `${impBlock()}<h2 style="margin-bottom:4px">Here's what you're up against</h2>
     <p class="muted" style="margin:0 0 12px">These fakes will be mixed in with your answer. Tap one that gives you away to swap it.</p>
     <div class="qcard">
       <div class="question" style="font-size:1.1rem">${esc(w.question)}</div>
       <div class="muted" style="font-size:.85rem">Your answer</div>
       <div class="real-answer">${esc(w.answer)}</div>
       <div class="tools" style="margin:14px 0 8px"><span class="muted" style="font-size:.85rem">The fakes</span>
         <span class="swaps ${w.swapsLeft ? "" : "none"}">Swaps left: ${w.swapsLeft}/${w.maxSwaps}</span></div>
       ${w.fakes.map((f, i) => `<button class="choice fake" data-swap="${i}" ${w.swapsLeft ? "" : "disabled"}><span>${esc(f)}</span>${w.swapsLeft ? '<span class="swap-ico">🔀</span>' : ""}</button>`).join("")}
     </div>
     <button class="btn pink" id="swapDoneBtn" style="width:100%;margin-top:14px">Done</button>`,
  );
  if (!changed) return;
  bindImp();
  screen.querySelectorAll("[data-swap]").forEach(
    (b) =>
      (b.onclick = () => {
        screen.querySelectorAll("[data-swap]").forEach((x) => (x.disabled = true));
        send({ t: "swap", index: Number(b.dataset.swap) });
      }),
  );
  $("#swapDoneBtn").onclick = () => {
    $("#swapDoneBtn").disabled = true;
    send({ t: "swapDone" });
  };
}

function guessing() {
  const g = S.guessing;
  if (!g) return;
  if (g.submitted) {
    setScreen(`guessing:submitted:${waitingOn()}`, `<div class="big-msg"><div><span class="emoji">🔒</span>Locked in!<br><span class="muted" style="font-size:1rem">Waiting for the others…</span>${waitingOn()}</div></div>`);
    return;
  }
  const cards = g.cards;
  if (cards.length === 0) {
    setScreen("guessing:none", `<div class="big-msg"><div><span class="emoji">🍿</span>Nothing for you to guess this round. Sit back!</div></div>`);
    return;
  }
  const picks = { ...g.picks, ...localPicks };
  cur = Math.min(cur, cards.length);
  const answered = cards.filter((c) => picks[c.subjectId] !== undefined).length;
  const dots = `<div class="dots">${cards
    .map((c, i) => `<button data-go="${i}" class="${picks[c.subjectId] !== undefined ? "ans" : ""} ${i === cur ? "cur" : ""}">${i + 1}</button>`)
    .join("")}<button data-go="${cards.length}" class="${cur === cards.length ? "cur" : ""}">✓</button></div>`;

  let body;
  if (cur < cards.length) {
    const c = cards[cur];
    body = `<div class="qcard" style="--c:${c.color}">
        <div class="about">About ${esc(c.name)}</div>
        <div class="question">${esc(c.question)}</div>
        ${c.options.map((o, i) => `<button class="choice ${picks[c.subjectId] === i ? "sel" : ""}" data-pick="${i}">${esc(o)}</button>`).join("")}
      </div>
      <div class="navrow">
        <button class="btn ghost" id="prevBtn" ${cur === 0 ? "disabled" : ""}>◀ Back</button>
        <button class="btn" id="nextBtn">${cur === cards.length - 1 ? "Review ▶" : "Next ▶"}</button>
      </div>`;
  } else {
    body = `<h2>Review your picks</h2>
      ${cards
        .map((c, i) => {
          const p = picks[c.subjectId];
          return `<div class="review-item" style="--c:${c.color}">
            <div class="q"><b>${esc(c.name)}:</b> ${esc(c.question)}</div>
            <div class="a ${p === undefined ? "none" : ""}">${p === undefined ? "No answer yet" : esc(c.options[p])}</div>
            <button data-go="${i}">Change</button>
          </div>`;
        })
        .join("")}
      <button class="btn pink" id="submitBtn" style="width:100%;margin-top:6px">Lock in ${answered}/${cards.length} answers</button>
      <p class="muted center" style="font-size:.85rem">No changes after you lock in.</p>`;
  }
  const key = `guessing:${cur}:${JSON.stringify(picks)}`;
  if (!setScreen(key, `<div class="muted center" style="font-size:.9rem">${answered} of ${cards.length} answered</div>${dots}${body}`)) return;

  screen.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => go(Number(b.dataset.go))));
  screen.querySelectorAll("[data-pick]").forEach(
    (b) =>
      (b.onclick = () => {
        const c = cards[cur];
        localPicks[c.subjectId] = Number(b.dataset.pick);
        send({ t: "pick", subjectId: c.subjectId, option: Number(b.dataset.pick) });
        guessing();
        // Small delay so the tap registers visually, then move on.
        setTimeout(() => go(cur + 1), 250);
      }),
  );
  $("#prevBtn") && ($("#prevBtn").onclick = () => go(cur - 1));
  $("#nextBtn") && ($("#nextBtn").onclick = () => go(cur + 1));
  $("#submitBtn") &&
    ($("#submitBtn").onclick = () => {
      $("#submitBtn").disabled = true;
      send({ t: "submit" });
    });
}
function go(i) {
  cur = Math.max(0, Math.min(i, S.guessing.cards.length));
  guessing();
  window.scrollTo(0, 0);
}

function lookup() {
  if (phonesMode()) {
    setScreen(
      `lookup:${S.round}:phones:${isVip()}`,
      `<div class="big-msg"><div><b style="font-size:1.6rem">Results coming up</b><br><span class="muted" style="font-size:1rem">Everyone's locked in. The answers are about to be revealed.</span>
        ${isVip() ? '<br><br><button class="btn ghost small" id="startNow">Start now</button>' : ""}</div></div>`,
    ) && $("#startNow") && ($("#startNow").onclick = () => send({ t: "next" }));
    return;
  }
  setScreen(
    `lookup:${S.round}`,
    `<div class="big-msg"><div><span class="emoji">👀</span><b style="font-size:1.6rem">Look up at the TV!</b><br><span class="muted" style="font-size:1rem">Results are about to start.</span></div></div>`,
  );
}

function reveal() {
  if (phonesMode()) return revealOnPhone();
  const r = S.reveal;
  if (!r) return;
  localPicks = {};
  cur = 0;
  const key = `reveal:${S.round}:${r.index}`;
  const aboutMe = r.subjectId === S.me;
  const changed = setScreen(
    key,
    `<div class="qcard" style="--c:${r.subjectColor}">
        <div class="about">About ${aboutMe ? "you" : esc(r.subjectName)}</div>
        <div class="question">${esc(r.question)}</div>
        ${rateRow("Good question?")}
      </div>
      <div class="big-msg"><div id="result"><span class="emoji">📺</span>Eyes on the TV…</div></div>
      <button class="btn pink hidden" id="vipNext" style="width:100%;margin-top:12px">Next ▶</button>`,
  );
  const vipNext = $("#vipNext");
  if (vipNext) {
    vipNext.classList.toggle("hidden", !isVip());
    vipNext.onclick = () => send({ t: "next" });
  }
  syncRating(S.myRating ?? 0);
  if (!changed || revealShownKey === key) return;
  revealShownKey = key;
  // Hold the verdict until the TV has revealed it.
  const delay = revealTimes(r).tReveal + 100;
  setTimeout(() => {
    if (renderKey !== key) return;
    const el = $("#result");
    if (r.imposter?.id === S.me) {
      el.innerHTML = `Your fake stole ${r.imposter.votes} vote${r.imposter.votes === 1 ? "" : "s"}!${r.imposter.votes ? ` +${r.imposter.votes}` : ""}`;
    } else if (r.imposter && S.myPick === r.imposter.index) {
      el.innerHTML = `Fooled by ${esc(r.imposter.name)}, the imposter!<br><b>${esc(r.options[r.correct].text)}</b> was the real one.`;
    } else if (aboutMe) {
      el.innerHTML = `<span class="emoji">👀</span>${r.correctCount} of ${r.guessers} picked your real answer.`;
    } else if (S.myPick === null || S.myPick === undefined) {
      el.innerHTML = `<span class="emoji">🤷</span>You didn't guess this one.`;
    } else if (S.myPick === r.correct) {
      el.innerHTML = `<span class="emoji">🎯</span>You know ${esc(r.subjectName)}! +1`;
      buzz();
    } else {
      el.innerHTML =
        r.spotlight?.id === S.me
          ? `<span class="emoji">🚨</span>You're the only one who missed it!<br><b>${esc(r.spotlight.line)}</b><br><span class="muted" style="font-size:1rem">The real one was: ${esc(r.options[r.correct].text)}</span>`
          : `<span class="emoji">🙈</span>Fooled! The real one was:<br><b>${esc(r.options[r.correct].text)}</b>`;
    }
  }, delay);
}

function scores() {
  if (phonesMode()) return scoresOnPhone();
  const sorted = [...S.players].sort((a, b) => b.score - a.score);
  const rank = sorted.findIndex((p) => p.id === S.me) + 1;
  const me = sorted[rank - 1];
  setScreen(
    `scores:${S.round}:${isVip()}`,
    `<div class="big-msg"><div><span class="emoji">${rank === 1 ? "👑" : "🏁"}</span>
      You're <b>#${rank}</b> with ${me?.score ?? 0} point${me?.score === 1 ? "" : "s"}${me?.roundPoints ? ` (+${me.roundPoints} this round)` : ""}.
      ${S.knows ? `<div class="kw-line" style="font-size:1rem;margin-top:12px">${knowsLineHtml(S.knows.people.find((p) => p.id === S.me) ?? {}, true)}</div>` : ""}
      ${isVip() ? `<br><br><button class="btn pink" id="nextBtn">${S.isFinalRound ? "Back to lobby" : "Next round ▶"}</button>` : `<br><span class="muted" style="font-size:1rem">Check the TV for the leaderboard.</span>`}
    </div></div>`,
  ) && $("#nextBtn") && ($("#nextBtn").onclick = () => send({ t: "next" }));
}

// ---------- Phones-only rooms: what the TV would normally show ----------

/** Your own result line for the current reveal (shared by both modes' wording). */
function myResultHtml(r) {
  if (r.imposter?.id === S.me) return `Your fake stole ${r.imposter.votes} vote${r.imposter.votes === 1 ? "" : "s"}!${r.imposter.votes ? ` +${r.imposter.votes}` : ""}`;
  if (r.imposter && S.myPick === r.imposter.index) return `Fooled by ${esc(r.imposter.name)}, the imposter!`;
  if (r.subjectId === S.me) return `${r.correctCount} of ${r.guessers} picked your real answer.`;
  if (S.myPick === null || S.myPick === undefined) return "You didn't guess this one.";
  if (S.myPick === r.correct) return `You know ${esc(r.subjectName)}! +1`;
  if (r.spotlight?.id === S.me) return `You're the only one who missed it! <b>${esc(r.spotlight.line)}</b>`;
  return "Fooled!";
}

function revealOnPhone() {
  const r = S.reveal;
  if (!r) return;
  localPicks = {};
  cur = 0;
  const key = `reveal:${S.round}:${r.index}:phones`;
  const aboutMe = r.subjectId === S.me;
  const changed = setScreen(
    key,
    `<div class="p-reveal" style="--c:${r.subjectColor}">
       <div class="muted center" style="font-size:.85rem;margin-bottom:8px">${r.index + 1} of ${r.total}</div>
       <div class="qcard">
         <div class="about">About ${aboutMe ? "you" : esc(r.subjectName)}</div>
         <div class="question">${esc(r.question)}</div>
         ${rateRow("Good question?")}
       </div>
       <div id="impBanner"></div>
       <div class="options p-options">
         ${r.options.map((o, i) => `<div class="option" data-i="${i}"><div>${esc(o.text)}</div><div class="voters"></div></div>`).join("")}
       </div>
       <div class="reveal-verdict" id="verdict"></div>
       <div class="center" id="result" style="margin-top:4px"></div>
       <button class="btn pink hidden" id="vipNext" style="width:100%;margin-top:14px">Next ▶</button>
     </div>`,
  );
  const vipNext = $("#vipNext");
  if (vipNext) {
    vipNext.classList.toggle("hidden", !isVip());
    vipNext.onclick = () => send({ t: "next" });
  }
  syncRating(S.myRating ?? 0);
  if (!changed || revealShownKey === key) return;
  revealShownKey = key;
  document.querySelector(".spotlight")?.remove();

  // Same timing as the TV: answers appear one by one, then the real one, then who voted for what.
  const live = () => renderKey === key;
  const at = (ms, fn) => setTimeout(() => live() && fn(), ms);
  const opts = [...screen.querySelectorAll(".p-options .option")];
  opts.forEach((el, i) => at(300 + i * 450, () => el.classList.add("in")));
  const { tImp, tReveal } = revealTimes(r);
  if (r.imposter) at(tImp, () => showImposter(r, opts, $("#impBanner")));
  at(tReveal, () =>
    opts.forEach((el, i) => {
      if (i === r.correct) {
        el.classList.add("correct");
        el.insertAdjacentHTML("beforeend", '<div class="real">THE REAL ONE</div>');
      } else el.classList.add("dim");
    }),
  );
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
          ? `Everyone knows ${r.subjectName}!`
          : c === 0
            ? `Nobody knows ${r.subjectName}?!`
            : `${c} of ${r.guessers} know the real ${r.subjectName}.`;
    if (r.imposter?.votes) $("#verdict").textContent += ` ${r.imposter.name} stole ${r.imposter.votes} vote${r.imposter.votes === 1 ? "" : "s"}.`;
    $("#result").innerHTML = myResultHtml(r);
    if (S.myPick === r.correct && !aboutMe) buzz();
  });
  if (r.spotlight) at(tReveal + 3200, () => showSpotlightOnPhone(r));
}

/** "Explain yourself" call-out, on every phone. */
function showSpotlightOnPhone(r) {
  const sp = r.spotlight;
  document.querySelector(".spotlight")?.remove();
  const el = document.createElement("div");
  el.className = "spotlight";
  el.style.setProperty("--c", sp.color);
  el.innerHTML = `
    <div class="sp-card">
      <div class="sp-name">${esc(sp.name)}</div>
      <div class="sp-line">${esc(sp.line)}</div>
      <div class="sp-q">${esc(r.question)} <span class="muted">(about ${esc(r.subjectName)})</span></div>
      <div class="sp-row"><div class="sp-label">Picked</div><div class="sp-ans bad">${esc(sp.pick)}</div></div>
      <div class="sp-row"><div class="sp-label">Everyone else knew</div><div class="sp-ans good">${esc(r.options[r.correct].text)}</div></div>
      <div class="sp-bar"><i style="animation-duration:${sp.ms}ms"></i></div>
    </div>`;
  document.body.appendChild(el);
  if (sp.id === S.me) buzz();
  setTimeout(() => el.remove(), sp.ms);
}

function scoresOnPhone() {
  document.querySelector(".spotlight")?.remove();
  const players = [...S.players].sort((a, b) => b.score - a.score);
  const max = Math.max(1, ...players.map((p) => p.score));
  const top = players[0]?.score ?? 0;
  const winners = players.filter((p) => p.score === top);
  const final = S.isFinalRound;
  setScreen(
    `scores:${S.round}:${isVip()}:phones`,
    `<h2 class="center">${final ? "Final scores" : `After round ${S.round} of ${S.rounds}`}</h2>
     ${final && top > 0 ? `<p class="center" style="font-size:1.15rem;margin-top:0">${winners.map((w) => esc(w.name)).join(" & ")} ${winners.length > 1 ? "know everyone best" : "knows everyone best"}!</p>` : ""}
     <div class="scoreboard p-scores">
       ${players
         .map(
           (p, i) => `<div class="score-row" style="--c:${p.color};animation-delay:${i * 100}ms">
             <div class="rank">${i + 1}</div><div class="name">${esc(p.name)}${p.id === S.me ? " (you)" : ""}</div>
             <div><div class="bar" style="width:${(p.score / max) * 100}%"></div></div>
             <div class="pts">${p.score}${p.roundPoints ? `<span class="plus">+${p.roundPoints}</span>` : ""}</div>
           </div>`,
         )
         .join("")}
     </div>
     ${final && S.knows ? `<h3 class="kw-h" style="margin-top:22px">Who knows who</h3>${knowsHighlightsHtml(S.knows)}${knowsListHtml(S.knows)}` : ""}
     ${isVip() ? `<button class="btn pink" id="nextBtn" style="width:100%;margin-top:18px">${final ? "Back to lobby" : "Next round ▶"}</button>` : '<p class="muted center">Waiting for the VIP to continue.</p>'}`,
  ) && $("#nextBtn") && ($("#nextBtn").onclick = () => send({ t: "next" }));
}

// ---------- Imposter duty ----------

/** Part of the render key, so the screen redraws when the imposter's situation changes. */
function impKey() {
  const i = S.imposter;
  return i ? `${i.locked}|${i.targetAnswer ?? ""}|${i.fake ?? ""}|${i.conflict}` : "";
}

function impBlock() {
  const i = S.imposter;
  if (!i) return "";
  const name = esc(i.targetName);
  let body;
  if (!i.locked) {
    body = `<p class="muted" style="margin:0">You'll see ${name}'s question once it locks (in <span id="impLockLeft"></span>s). Answer your own question first.</p>`;
  } else {
    body = `<div class="question" style="font-size:1.1rem">${esc(i.question)}</div>
      ${
        i.targetAnswer
          ? `<div class="muted" style="font-size:.85rem">${name}'s real answer</div><div class="real-answer" style="margin-bottom:12px">${esc(i.targetAnswer)}</div>`
          : `<p class="muted" style="font-size:.9rem;margin:0 0 10px">${name} hasn't answered yet. Write your fake now; you'll see their real answer when they submit and can change yours.</p>`
      }
      ${i.conflict ? `<p class="warn">That's exactly what ${name} wrote. Change yours or it won't be used.</p>` : ""}
      ${i.fake ? `<div class="muted" style="font-size:.85rem">Your fake</div><div class="imp-fake">${esc(i.fake)}</div>` : ""}
      <textarea id="impAnswer" class="text-input" maxlength="200" placeholder="Answer like ${name} would…" style="min-height:80px"></textarea>
      <button class="btn pink" id="impSend" style="width:100%;margin-top:10px">${i.fake ? "Update my fake" : "Submit my fake"}</button>`;
  }
  return `<div class="qcard imp-card" style="--c:${i.targetColor};margin-top:14px;margin-bottom:14px">
    <div class="about">You're the imposter for ${name}</div>${body}</div>`;
}

function bindImp() {
  const ta = $("#impAnswer");
  if (!ta) return;
  ta.value = impDraft;
  ta.oninput = () => (impDraft = ta.value);
  $("#impSend").onclick = () => {
    const text = ta.value.trim();
    if (!text) return toast("Type a fake answer first.");
    impDraft = "";
    send({ t: "imposter", text });
  };
  updateClock();
}

/** Reveal step: name the imposter and tag their fake, before the real answer. */
function showImposter(r, opts, bannerEl) {
  const imp = r.imposter;
  if (bannerEl) bannerEl.innerHTML = `<div class="imp-banner" style="--c:${imp.color}">${esc(imp.name)} was the imposter for ${esc(r.subjectName)}!</div>`;
  const el = opts[imp.index];
  if (el) {
    el.classList.add("imposter");
    el.insertAdjacentHTML("beforeend", `<div class="imp-tag">IMPOSTER: ${esc(imp.name)}</div>`);
  }
}
