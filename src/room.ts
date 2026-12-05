import { DurableObject } from "cloudflare:workers";
import { fallbackQuestions, generateDecoys, generateQuestions } from "./ai";
import type { Bank } from "./bank";
import { VIBES, pickDiverse, type Vibe } from "./content";

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  BANK: DurableObjectNamespace<Bank>;
  ASSETS: Fetcher;
  ANTHROPIC_API_KEY?: string;
}

const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;
const MAX_ANSWER = 200;
const MAX_NAME = 14;
const IDLE_MS = 3 * 60 * 60 * 1000; // rooms are wiped after 3h without activity
const REVEAL_MS = 30_000; // auto-advance time per reveal on the TV (the TV/VIP can press Next sooner)
const LOOKUP_MS = 10_000; // "Look up at the TV!" countdown between guessing and the results
// "Explain yourself": with 4+ players, if exactly one guesser gets it wrong, the TV calls them out.
const SPOTLIGHT_MIN_PLAYERS = 4;
const SPOTLIGHT_MS = 10_000;
const SPOTLIGHT_LINES = [
  "Explain yourself.",
  "Care to explain?",
  "We need to talk.",
  "Do you even know them?",
  "The floor is yours.",
  "Bold choice. Defend it.",
  "Everyone else got it. Thoughts?",
  "Interesting. Very interesting.",
];
// Question bank: once a vibe has this many saved questions, most rounds reuse them
// instead of calling the AI. FRESH_RATE of rounds still ask the AI so the bank keeps growing.
const BANK_READY = 40;
const FRESH_RATE = 0.3;
const MAX_SHUFFLES = 5; // per player per round
// Imposters: when on, questions can only be shuffled in the first 30s of a round, so each
// imposter can see their target's question in time; imposters get at least 30s after answers.
const SHUFFLE_LOCK_MS = 30_000;
const IMPOSTER_MIN_SECONDS = 30;
const MAX_SWAPS = 5; // fake-answer swaps per player per round (one hidden spare each)
const COLORS = ["#ff4f79", "#ffb627", "#3ddc97", "#46b1ff", "#b388ff", "#ff7a3d", "#21d4d4", "#f7e04b"];

type Phase = "lobby" | "prepping" | "writing" | "generating" | "swapping" | "guessing" | "lookup" | "reveal" | "scores";

interface Settings {
  secondsPerQuestion: number; // guessing time = this x number of questions each player answers
  writeSeconds: number; // time to answer your own question
  rounds: number;
  vibe: Vibe;
  autoAdvance: boolean; // reveal screens advance by themselves
  swapSeconds: number; // time to review/swap the fakes written for you (0 = skip this step)
  /** "tv": the TV shows the countdown, reveals and scores. "phones": every phone shows them (no TV needed). */
  mode: "tv" | "phones";
  /** Each player secretly writes one fake answer as another player, once per game (3+ players). */
  imposters: boolean;
}

interface Player {
  id: string;
  token: string;
  name: string;
  color: string;
  score: number;
  roundPoints: number;
  joinedAt: number;
}

interface Item {
  subjectId: string;
  question: string;
  answer: string | null;
  options: string[] | null;
  correct: number;
  shuffles: number;
  /** Fake answers, generated in the background as soon as the answer comes in. */
  decoys?: string[] | null;
  /** The answer text those decoys were written for (an edited answer needs new ones). */
  decoysFor?: string | null;
  /** The player marked their answer as a joke, so the fakes should be jokes too. */
  joke?: boolean;
  /** Imposter for this answer this round, their fake, and where it ended up in the options. */
  imposterId?: string | null;
  imposterFake?: string | null;
  imposterIndex?: number | null;
  /** Hidden extra fakes the player can swap in during the swap step. */
  spares?: string[];
  swapsUsed?: number;
  swapDone?: boolean;
}

interface State {
  code: string;
  createdAt: number;
  lastActivity: number;
  phase: Phase;
  settings: Settings;
  players: Player[];
  round: number;
  usedQuestions: string[];
  history: Record<string, { question: string; answer: string }[]>;
  items: Record<string, Item>;
  picks: Record<string, Record<string, number>>;
  submitted: Record<string, boolean>;
  orders: Record<string, string[]>;
  revealOrder: string[];
  revealIndex: number;
  phaseStartedAt: number;
  deadline: number | null;
  aiSource: "ai" | "bank" | "fallback" | null;
  gen: number;
  /** playerId -> question text -> 1 (👍) or -1 (👎). Kept for the whole room so votes aren't double-counted. */
  ratings: Record<string, Record<string, 1 | -1>>;
  /** Whole-game "who knows who": guesserId -> subjectId -> picks made / picks right. */
  pairs?: Record<string, Record<string, { right: number; total: number }>>;
  /** Who is whose imposter in which round (set at game start). */
  imposterPlan?: { imposterId: string; targetId: string; round: number }[];
  /** When the shuffle lock kicks in this round (so imposters can see their target's question). */
  lockAt?: number | null;
}

type Attachment = { role: "tv" } | { role: "player"; pid: string } | { role: "none" };

const DEFAULT_SETTINGS: Settings = {
  secondsPerQuestion: 30,
  writeSeconds: 90,
  rounds: 1,
  vibe: "mixed",
  autoAdvance: true,
  swapSeconds: 30,
  mode: "tv",
  imposters: false,
};

function rid(len = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Fakes are written for a specific answer + joke flag; changing either means new fakes. */
function decoyKey(item: { answer: string | null; joke?: boolean }): string {
  return `${item.answer ?? ""}\u0000${item.joke ? 1 : 0}`;
}

/**
 * Every player is an imposter exactly once: a random derangement (nobody targets themselves,
 * everyone is targeted once), spread evenly over rounds 2..N (round 1 when there's only one).
 */
function makeImposterPlan(ids: string[], rounds: number) {
  let targets: string[];
  do targets = shuffle(ids);
  while (targets.some((t, i) => t === ids[i]));
  const first = rounds >= 2 ? 2 : 1;
  const span = rounds - first + 1;
  return shuffle(ids.map((_, i) => i)).map((i, k) => ({
    imposterId: ids[i],
    targetId: targets[i],
    round: first + Math.floor((k * span) / ids.length),
  }));
}

function clamp(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
}

export class Room extends DurableObject<Env> {
  private s: State | null = null;
  private shuffling = new Set<string>(); // guards against double-taps while a new question loads
  private pendingDecoys = new Map<string, { key: string; done: Promise<void> }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get<State>("state")) ?? null;
    });
  }

  // ---------- HTTP entry points (called by the Worker) ----------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const op = url.pathname.split("/").pop();

    if (op === "init" && req.method === "POST") {
      const { code, mode } = (await req.json()) as { code: string; mode?: string };
      if (this.s && Date.now() - this.s.lastActivity < IDLE_MS) return new Response("taken", { status: 409 });
      const now = Date.now();
      this.s = {
        code,
        createdAt: now,
        lastActivity: now,
        phase: "lobby",
        settings: { ...DEFAULT_SETTINGS, mode: mode === "phones" ? "phones" : "tv" },
        players: [],
        round: 0,
        usedQuestions: [],
        history: {},
        items: {},
        picks: {},
        submitted: {},
        orders: {},
        revealOrder: [],
        revealIndex: 0,
        phaseStartedAt: now,
        deadline: null,
        aiSource: null,
        gen: 0,
        ratings: {},
        pairs: {},
      };
      await this.save();
      return Response.json({ code });
    }

    if (op === "info") {
      if (!this.s) return Response.json({ exists: false }, { status: 404 });
      return Response.json({
        exists: true,
        phase: this.s.phase,
        players: this.s.players.length,
        joinable: this.s.phase === "lobby" && this.s.players.length < MAX_PLAYERS,
      });
    }

    if (op === "ws") {
      if (!this.s) return new Response("Room not found", { status: 404 });
      if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected websocket", { status: 426 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ role: "none" } satisfies Attachment);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    return new Response("Not found", { status: 404 });
  }

  // ---------- WebSocket handlers (hibernation API) ----------

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (!this.s) {
      this.send(ws, { t: "error", message: "This room has expired.", fatal: true });
      ws.close(4404, "room expired");
      return;
    }
    if (typeof raw !== "string" || raw.length > 4000) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.t === "ping") return this.send(ws, { t: "pong", serverNow: Date.now() });

    this.s.lastActivity = Date.now();
    const att = ws.deserializeAttachment() as Attachment;
    try {
      await this.handle(ws, att, msg);
    } catch (err) {
      console.error("handler error", err);
      this.send(ws, { t: "error", message: "Something went wrong." });
    }
  }

  async webSocketClose(ws: WebSocket) {
    try {
      ws.close();
    } catch {}
    await this.afterConnectionChange();
  }

  async webSocketError(ws: WebSocket) {
    await this.afterConnectionChange();
  }

  private async afterConnectionChange() {
    if (!this.s) return;
    // A disconnect can mean everyone still here is finished.
    await this.checkAllDone();
    this.broadcast();
  }

  async alarm() {
    const s = this.s;
    if (!s) return;
    const now = Date.now();
    if (s.lockAt && now >= s.lockAt - 100) {
      s.lockAt = null;
      this.broadcast();
    }
    if (s.deadline && now >= s.deadline - 100) {
      s.deadline = null;
      await this.onDeadline();
      return;
    }
    if (now - s.lastActivity >= IDLE_MS) {
      if (this.ctx.getWebSockets().length === 0) {
        await this.ctx.storage.deleteAll();
        this.s = null;
        return;
      }
      s.lastActivity = now;
    }
    await this.save();
  }

  // ---------- Game logic ----------

  private async handle(ws: WebSocket, att: Attachment, msg: any) {
    const s = this.s!;
    s.ratings ??= {};
    const isTv = att.role === "tv";
    const pid = att.role === "player" ? att.pid : null;
    const isHost = isTv || (pid !== null && pid === this.vipId());

    switch (msg.t) {
      case "tv": {
        ws.serializeAttachment({ role: "tv" } satisfies Attachment);
        this.sendState(ws);
        return;
      }

      case "join": {
        // Rejoin with a saved token, from any phase.
        const existing = s.players.find((p) => p.id === msg.playerId && p.token === msg.token);
        if (existing) {
          ws.serializeAttachment({ role: "player", pid: existing.id } satisfies Attachment);
          this.send(ws, { t: "joined", playerId: existing.id, token: existing.token });
          this.broadcast();
          return;
        }
        if (s.phase !== "lobby") return this.send(ws, { t: "error", message: "This game already started. Wait for the next one!" });
        if (s.players.length >= MAX_PLAYERS) return this.send(ws, { t: "error", message: "This room is full (8 players max)." });
        const name = String(msg.name ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
        if (!name) return this.send(ws, { t: "error", message: "Enter a name." });
        if (s.players.some((p) => p.name.toLowerCase() === name.toLowerCase()))
          return this.send(ws, { t: "error", message: "That name is taken. Pick another." });
        const used = new Set(s.players.map((p) => p.color));
        const player: Player = {
          id: rid(10),
          token: rid(24),
          name,
          color: COLORS.find((c) => !used.has(c)) ?? COLORS[0],
          score: 0,
          roundPoints: 0,
          joinedAt: Date.now(),
        };
        s.players.push(player);
        ws.serializeAttachment({ role: "player", pid: player.id } satisfies Attachment);
        await this.save();
        this.send(ws, { t: "joined", playerId: player.id, token: player.token });
        this.broadcast();
        return;
      }

      case "leave": {
        if (!pid || s.phase !== "lobby") return;
        this.removePlayer(pid);
        ws.serializeAttachment({ role: "none" } satisfies Attachment);
        await this.save();
        this.broadcast();
        return;
      }

      case "kick": {
        if (!isHost || s.phase !== "lobby") return;
        this.removePlayer(String(msg.playerId));
        await this.save();
        this.broadcast();
        return;
      }

      case "settings": {
        if (!isHost || s.phase !== "lobby") return;
        const cur = s.settings;
        const n = msg.settings ?? {};
        s.settings = {
          secondsPerQuestion: clamp(n.secondsPerQuestion ?? cur.secondsPerQuestion, 10, 120, cur.secondsPerQuestion),
          writeSeconds: clamp(n.writeSeconds ?? cur.writeSeconds, 60, 300, Math.max(60, cur.writeSeconds)),
          rounds: clamp(n.rounds ?? cur.rounds, 1, 5, cur.rounds),
          vibe: VIBES.includes(n.vibe) ? n.vibe : cur.vibe,
          autoAdvance: typeof n.autoAdvance === "boolean" ? n.autoAdvance : cur.autoAdvance,
          swapSeconds: n.swapSeconds === 0 ? 0 : clamp(n.swapSeconds ?? cur.swapSeconds ?? 30, 10, 120, cur.swapSeconds ?? 30),
          mode: n.mode === "phones" || n.mode === "tv" ? n.mode : (cur.mode ?? "tv"),
          imposters: typeof n.imposters === "boolean" ? n.imposters : !!cur.imposters,
        };
        await this.save();
        this.broadcast();
        return;
      }

      case "start": {
        if (!isHost || s.phase !== "lobby") return;
        if (s.players.length < MIN_PLAYERS) return this.send(ws, { t: "error", message: `Need at least ${MIN_PLAYERS} players.` });
        for (const p of s.players) {
          p.score = 0;
          p.roundPoints = 0;
        }
        s.round = 0;
        s.history = {};
        s.pairs = {};
        s.imposterPlan = s.settings.imposters && s.players.length >= 3 ? makeImposterPlan(s.players.map((p) => p.id), s.settings.rounds) : [];
        await this.startRound();
        return;
      }

      case "answer": {
        if (!pid || s.phase !== "writing") return;
        const item = s.items[pid];
        if (!item) return;
        const text = String(msg.text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_ANSWER);
        if (!text) return this.send(ws, { t: "error", message: "Type an answer first." });
        item.answer = text;
        item.joke = msg.joke === true;
        await this.save();
        // Start writing this player's fakes now, while others are still answering.
        this.ctx.waitUntil(this.ensureDecoys(pid));
        if (!(await this.checkAllDone())) this.broadcast();
        return;
      }

      case "shuffle": {
        // Swap your question for a new one (max 2 per round). The old one is gone for good.
        if (!pid || s.phase !== "writing" || this.shuffling.has(pid)) return;
        const item = s.items[pid];
        if (!item || (item.shuffles ?? 0) >= MAX_SHUFFLES) return;
        if (s.settings.imposters && Date.now() >= s.phaseStartedAt + SHUFFLE_LOCK_MS)
          return this.send(ws, { t: "error", message: "Questions lock after 30 seconds." });
        this.shuffling.add(pid);
        try {
          const old = item.question;
          let next: string | undefined;
          try {
            next = (await this.bank().draw(s.settings.vibe, 1, s.usedQuestions))[0];
          } catch (err) {
            console.error("bank draw failed", err);
          }
          next ??= fallbackQuestions(1, s.settings.vibe, s.usedQuestions)[0];
          if (!next || this.s !== s || s.phase !== "writing" || s.items[pid] !== item) return;
          item.question = next;
          item.shuffles = (item.shuffles ?? 0) + 1;
          item.answer = null;
          s.usedQuestions.push(next);
          await this.save();
          this.broadcast();
          try {
            await this.bank().shuffled(old);
            await this.bank().markUsed([next]);
          } catch {}
        } finally {
          this.shuffling.delete(pid);
        }
        return;
      }

      case "rate": {
        // 👍/👎 on your own question (while answering) or on the question shown on the TV (during reveal).
        if (!pid) return;
        const value: 1 | -1 | 0 = msg.value === 1 ? 1 : msg.value === -1 ? -1 : 0;
        let question: string | undefined;
        if (s.phase === "writing") question = s.items[pid]?.question;
        else if (s.phase === "reveal") question = s.items[s.revealOrder[s.revealIndex]]?.question;
        if (!question) return;
        const mine = (s.ratings[pid] ??= {});
        const prev = mine[question] ?? 0;
        if (prev === value) return;
        if (value === 0) delete mine[question];
        else mine[question] = value;
        await this.save();
        this.broadcast();
        try {
          await this.bank().rate(question, Number(value === 1) - Number(prev === 1), Number(value === -1) - Number(prev === -1));
        } catch (err) {
          console.error("bank rate failed", err);
        }
        return;
      }

      case "imposter": {
        // The imposter writes (or rewrites) their fake answer for their target.
        if (!pid || !["writing", "generating", "swapping"].includes(s.phase)) return;
        const item = Object.values(s.items).find((it) => it.imposterId === pid);
        if (!item) return;
        const target = s.players.find((p) => p.id === item.subjectId);
        if (!this.targetLocked(item)) return this.send(ws, { t: "error", message: `${target?.name ?? "Their"} question isn't locked yet.` });
        const text = String(msg.text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_ANSWER);
        if (!text) return this.send(ws, { t: "error", message: "Type a fake answer first." });
        if (item.answer && text.toLowerCase() === item.answer.toLowerCase())
          return this.send(ws, { t: "error", message: `That's exactly what ${target?.name ?? "they"} wrote. Try something else.` });
        item.imposterFake = text;
        await this.save();
        if (!(await this.checkAllDone())) this.broadcast();
        return;
      }

      case "swap": {
        // Replace one of the fakes written for you with the next hidden spare. No effect on scoring.
        if (!pid || s.phase !== "swapping") return;
        const item = s.items[pid];
        const idx = Number(msg.index);
        if (!item?.decoys || item.swapDone || !Number.isInteger(idx) || idx < 0 || idx >= item.decoys.length) return;
        if ((item.swapsUsed ?? 0) >= MAX_SWAPS || !item.spares?.length) return;
        item.decoys[idx] = item.spares.shift()!;
        item.swapsUsed = (item.swapsUsed ?? 0) + 1;
        await this.save();
        this.broadcast();
        return;
      }

      case "swapDone": {
        if (!pid || s.phase !== "swapping") return;
        const item = s.items[pid];
        if (!item || item.swapDone) return;
        item.swapDone = true;
        await this.save();
        if (!(await this.checkAllDone())) this.broadcast();
        return;
      }

      case "pick": {
        if (!pid || s.phase !== "guessing" || s.submitted[pid]) return;
        const subj = String(msg.subjectId);
        const idx = Number(msg.option);
        const item = s.items[subj];
        if (!s.orders[pid]?.includes(subj) || !item?.options || !Number.isInteger(idx) || idx < 0 || idx >= item.options.length) return;
        (s.picks[pid] ??= {})[subj] = idx;
        await this.save();
        this.broadcast();
        return;
      }

      case "submit": {
        if (!pid || s.phase !== "guessing" || s.submitted[pid]) return;
        s.submitted[pid] = true;
        await this.save();
        if (!(await this.checkAllDone())) this.broadcast();
        return;
      }

      case "next": {
        if (!isHost) return;
        if (s.phase === "lookup") await this.startResults();
        else if (s.phase === "reveal") await this.advanceReveal();
        else if (s.phase === "scores") await this.afterScores();
        return;
      }

      case "skip": {
        // Host can cut a timer short (e.g. someone wandered off).
        if (!isHost) return;
        if (s.phase === "writing" || s.phase === "swapping" || s.phase === "guessing") {
          s.deadline = null;
          await this.onDeadline();
        }
        return;
      }
    }
  }

  private removePlayer(id: string) {
    const s = this.s!;
    s.players = s.players.filter((p) => p.id !== id);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.role === "player" && att.pid === id) {
        ws.serializeAttachment({ role: "none" } satisfies Attachment);
        this.send(ws, { t: "kicked" });
      }
    }
  }

  private async onDeadline() {
    const s = this.s!;
    if (s.phase === "writing") await this.beginGenerating();
    else if (s.phase === "swapping") await this.beginGuessing();
    else if (s.phase === "guessing") await this.beginReveal();
    else if (s.phase === "lookup") await this.startResults();
    else if (s.phase === "reveal") await this.advanceReveal();
    else await this.save();
  }

  private async startRound() {
    const s = this.s!;
    s.round += 1;
    s.phase = "prepping";
    s.items = {};
    s.picks = {};
    s.submitted = {};
    s.orders = {};
    s.revealOrder = [];
    s.revealIndex = 0;
    s.deadline = null;
    s.phaseStartedAt = Date.now();
    for (const p of s.players) p.roundPoints = 0;
    const gen = ++s.gen;
    await this.save();
    this.broadcast();

    const { questions, source } = await this.pickQuestions(s.players.length);
    if (!this.s || this.s.gen !== gen || this.s.phase !== "prepping") return;
    s.aiSource = source;
    s.players.forEach((p, i) => {
      const question = questions[i % questions.length];
      s.items[p.id] = { subjectId: p.id, question, answer: null, options: null, correct: 0, shuffles: 0 };
      s.usedQuestions.push(question);
    });
    for (const plan of s.imposterPlan ?? []) {
      const item = s.items[plan.targetId];
      if (plan.round === s.round && item && s.players.some((p) => p.id === plan.imposterId)) {
        item.imposterId = plan.imposterId;
        item.imposterFake = null;
        item.imposterIndex = null;
      }
    }
    s.phase = "writing";
    s.phaseStartedAt = Date.now();
    s.deadline = Date.now() + s.settings.writeSeconds * 1000;
    // Wake up when questions lock, so imposters see their target's question right away.
    s.lockAt = Object.values(s.items).some((it) => it.imposterId) ? s.phaseStartedAt + SHUFFLE_LOCK_MS : null;
    await this.save();
    this.broadcast();
  }

  /** The imposter can see the target's question once it can no longer change. */
  private targetLocked(item: Item): boolean {
    const s = this.s!;
    return s.phase !== "writing" || !!item.answer || Date.now() >= s.phaseStartedAt + SHUFFLE_LOCK_MS;
  }

  /** Items whose imposter still owes a fake (and is around to write it). */
  private pendingImposters(): Item[] {
    const s = this.s!;
    const connected = this.connectedIds();
    return Object.values(s.items).filter((it) => it.answer && it.imposterId && connected.has(it.imposterId) && !this.usableImposterFake(it));
  }

  private usableImposterFake(item: Item): boolean {
    return !!item.imposterFake && !!item.answer && item.imposterFake.toLowerCase() !== item.answer.toLowerCase();
  }

  private bank() {
    return this.env.BANK.get(this.env.BANK.idFromName("global"));
  }

  /** Bank first (when it's big enough), otherwise fresh AI questions that get saved to the bank. */
  private async pickQuestions(n: number): Promise<{ questions: string[]; source: "ai" | "bank" | "fallback" }> {
    const s = this.s!;
    const vibe = s.settings.vibe;
    const avoid = s.usedQuestions;
    const bank = this.bank();
    let questions: string[] = [];
    let source: "ai" | "bank" | "fallback" = "bank";

    try {
      if ((await bank.count(vibe)) >= BANK_READY && Math.random() >= FRESH_RATE) questions = await bank.draw(vibe, n, avoid);
    } catch (err) {
      console.error("bank draw failed", err);
    }

    if (questions.length < n) {
      // Ask for extras: they cost almost nothing and grow the bank faster.
      const fresh = await generateQuestions(this.env.ANTHROPIC_API_KEY, n + 6, vibe, avoid);
      if (fresh) {
        source = "ai";
        questions = pickDiverse(shuffle(fresh), n).map((q) => q.text);
        try {
          await bank.add(fresh, vibe);
        } catch (err) {
          console.error("bank add failed", err);
        }
      }
    }

    if (questions.length < n) {
      // No AI available: whatever the bank has, then the built-in list.
      try {
        const extra = await bank.draw(vibe, n - questions.length, [...avoid, ...questions]);
        questions.push(...extra);
      } catch {}
      if (questions.length < n) {
        source = "fallback";
        questions.push(...fallbackQuestions(n - questions.length, vibe, [...avoid, ...questions]));
      }
    }

    try {
      await bank.markUsed(questions);
    } catch {}
    return { questions, source };
  }

  private async beginGenerating() {
    const s = this.s!;
    if (s.phase !== "writing") return;
    s.phase = "generating";
    s.deadline = null;
    s.phaseStartedAt = Date.now();
    const gen = ++s.gen;
    await this.save();
    this.broadcast();

    const subjects = Object.values(s.items).filter((it) => it.answer);
    // Most fakes were already written in the background; wait for any still in progress.
    await Promise.all(subjects.map((it) => this.ensureDecoys(it.subjectId)));
    if (!this.s || this.s.gen !== gen || this.s.phase !== "generating") return;

    for (const it of subjects) {
      if (it.decoysFor !== decoyKey(it) || !it.decoys?.length) {
        const res = await generateDecoys(undefined, this.decoyRequest(it));
        it.decoys = res.decoys;
        it.spares = res.spares;
        it.decoysFor = decoyKey(it);
        s.aiSource = "fallback";
      }
      it.swapsUsed = 0;
      it.swapDone = false;
    }

    const imposters = this.pendingImposters().length > 0;
    if (subjects.length && (s.settings.swapSeconds > 0 || imposters)) {
      // Each player sees the fakes written for them and can swap out any that give them away.
      // Imposters still writing get at least IMPOSTER_MIN_SECONDS here.
      if (!(s.settings.swapSeconds > 0)) for (const it of subjects) it.swapDone = true; // swap step off: only imposters
      s.phase = "swapping";
      s.phaseStartedAt = Date.now();
      s.deadline = Date.now() + Math.max(s.settings.swapSeconds || 0, imposters ? IMPOSTER_MIN_SECONDS : 0) * 1000;
      await this.save();
      this.broadcast();
      return;
    }
    await this.beginGuessing();
  }

  /** Locks in each player's fakes, mixes them with the real answer, and starts guessing. */
  private async beginGuessing() {
    const s = this.s!;
    if (s.phase !== "generating" && s.phase !== "swapping") return;
    const subjects = Object.values(s.items).filter((it) => it.answer && it.decoys?.length);
    try {
      // Counts toward the bank's "shuffled 3x but never answered" removal rule.
      await this.bank().answered(subjects.map((it) => it.question));
    } catch (err) {
      console.error("bank answered failed", err);
    }
    for (const it of subjects) {
      it.imposterIndex = null;
      if (this.usableImposterFake(it)) {
        // Quietly swap one of the fakes for the imposter's (the one it duplicates, if any).
        const fake = it.imposterFake!;
        let slot = it.decoys!.findIndex((d) => d.toLowerCase() === fake.toLowerCase());
        if (slot < 0) slot = Math.floor(Math.random() * it.decoys!.length);
        it.decoys![slot] = fake;
      }
      const options = shuffle([it.answer!, ...it.decoys!]);
      it.options = options;
      it.correct = options.indexOf(it.answer!);
      if (this.usableImposterFake(it)) it.imposterIndex = options.indexOf(it.imposterFake!);
      (s.history[it.subjectId] ??= []).push({ question: it.question, answer: it.answer! });
    }

    const subjectIds = subjects.map((it) => it.subjectId);
    // Imposters saw their target's real answer, so they sit that one out.
    for (const p of s.players) s.orders[p.id] = shuffle(subjectIds.filter((id) => id !== p.id && s.items[id].imposterId !== p.id));
    const maxQuestions = Math.max(0, ...Object.values(s.orders).map((o) => o.length));

    if (maxQuestions === 0) {
      // Nobody answered: skip straight to scores.
      s.phase = "scores";
      s.deadline = null;
      s.phaseStartedAt = Date.now();
      await this.save();
      this.broadcast();
      return;
    }
    s.phase = "guessing";
    s.phaseStartedAt = Date.now();
    s.deadline = Date.now() + s.settings.secondsPerQuestion * maxQuestions * 1000;
    await this.save();
    this.broadcast();
  }

  private decoyRequest(item: Item) {
    const s = this.s!;
    return {
      name: s.players.find((p) => p.id === item.subjectId)?.name ?? "Player",
      roomNames: s.players.map((p) => p.name),
      question: item.question,
      answer: item.answer!,
      joke: !!item.joke,
      earlierAnswers: s.history[item.subjectId] ?? [],
    };
  }

  /**
   * Makes sure this player's fakes exist for their current answer, starting generation if needed.
   * Results are saved on the item, so they survive the wait until everyone has answered.
   */
  private ensureDecoys(pid: string): Promise<void> {
    const item = this.s?.items[pid];
    if (!item?.answer) return Promise.resolve();
    const key = decoyKey(item);
    if (item.decoys?.length && item.decoysFor === key) return Promise.resolve();
    const pending = this.pendingDecoys.get(pid);
    if (pending && pending.key === key) return pending.done;

    const done = generateDecoys(this.env.ANTHROPIC_API_KEY, this.decoyRequest(item))
      .then(async (res) => {
        // Ignore results for an answer that was edited (or re-flagged), or a round that's over.
        if (this.s?.items[pid] !== item || decoyKey(item) !== key) return;
        item.decoys = res.decoys;
        item.spares = res.spares;
        item.decoysFor = key;
        if (res.source === "fallback") this.s.aiSource = "fallback";
        await this.save();
      })
      .catch((err) => console.error("decoy generation failed", err))
      .finally(() => {
        if (this.pendingDecoys.get(pid)?.done === done) this.pendingDecoys.delete(pid);
      });
    this.pendingDecoys.set(pid, { key, done });
    return done;
  }

  /** Ends writing/guessing early once every connected player is done. Returns true if the phase changed. */
  private async checkAllDone(): Promise<boolean> {
    const s = this.s!;
    const connected = this.connectedIds();
    if (s.phase === "writing") {
      const active = s.players.filter((p) => connected.has(p.id) && s.items[p.id]);
      const answered = Object.values(s.items).filter((it) => it.answer).length;
      if (answered > 0 && active.every((p) => s.items[p.id].answer)) {
        await this.beginGenerating();
        return true;
      }
    } else if (s.phase === "swapping") {
      const active = s.players.filter((p) => connected.has(p.id) && s.items[p.id]?.decoys?.length);
      if (active.every((p) => s.items[p.id].swapDone) && this.pendingImposters().length === 0) {
        await this.beginGuessing();
        return true;
      }
    } else if (s.phase === "guessing") {
      const active = s.players.filter((p) => connected.has(p.id) && (s.orders[p.id]?.length ?? 0) > 0);
      const anySubmitted = Object.values(s.submitted).some(Boolean);
      if (anySubmitted && active.every((p) => s.submitted[p.id])) {
        await this.beginReveal();
        return true;
      }
    }
    return false;
  }

  private async beginReveal() {
    const s = this.s!;
    if (s.phase !== "guessing") return;
    // Lock everyone in; unsubmitted picks still count.
    for (const p of s.players) s.submitted[p.id] = true;
    s.revealOrder = shuffle(Object.values(s.items).filter((it) => it.options).map((it) => it.subjectId));
    // Picks are final now: add them to the whole-game "who knows who" tally.
    s.pairs ??= {};
    for (const subj of s.revealOrder) {
      const item = s.items[subj];
      for (const p of s.players) {
        const pick = s.picks[p.id]?.[subj];
        if (p.id === subj || pick === undefined) continue;
        const cell = ((s.pairs[p.id] ??= {})[subj] ??= { right: 0, total: 0 });
        cell.total += 1;
        if (pick === item.correct) cell.right += 1;
      }
    }
    s.revealIndex = 0;
    // Short "look up at the TV" countdown first, then the results start.
    s.phase = "lookup";
    s.phaseStartedAt = Date.now();
    s.deadline = Date.now() + LOOKUP_MS;
    await this.save();
    this.broadcast();

    // Feed the bank's "how often did this question fool people" stats.
    const results = s.revealOrder.map((subj) => {
      const item = s.items[subj];
      let guessed = 0;
      let fooled = 0;
      for (const p of s.players) {
        const pick = s.picks[p.id]?.[subj];
        if (p.id === subj || pick === undefined) continue;
        guessed++;
        if (pick !== item.correct) fooled++;
      }
      return { question: item.question, guessed, fooled };
    });
    try {
      await this.bank().recordResults(results);
    } catch (err) {
      console.error("bank stats failed", err);
    }
  }

  private async startResults() {
    const s = this.s!;
    if (s.phase !== "lookup") return;
    s.phase = "reveal";
    s.revealIndex = 0;
    this.awardReveal(0);
    this.setRevealDeadline();
    await this.save();
    this.broadcast();
  }

  private awardReveal(index: number) {
    const s = this.s!;
    const subj = s.revealOrder[index];
    const item = s.items[subj];
    if (!item) return;
    for (const p of s.players) {
      if (p.id !== subj && s.picks[p.id]?.[subj] === item.correct) {
        p.score += 1;
        p.roundPoints += 1;
      }
    }
    // Imposter: +1 for every vote their fake stole.
    if (item.imposterIndex !== null && item.imposterIndex !== undefined) {
      const imp = s.players.find((p) => p.id === item.imposterId);
      const stolen = s.players.filter((p) => p.id !== subj && s.picks[p.id]?.[subj] === item.imposterIndex).length;
      if (imp) {
        imp.score += stolen;
        imp.roundPoints += stolen;
      }
    }
  }

  private setRevealDeadline() {
    const s = this.s!;
    s.phaseStartedAt = Date.now();
    // The 30s window already covers the 10s "Explain yourself" call-out.
    s.deadline = s.settings.autoAdvance ? Date.now() + REVEAL_MS : null;
  }

  /** The lone wrong guesser for this reveal, if everyone else got it right and there are 4+ players. */
  private spotlightFor(index: number) {
    const s = this.s!;
    if (s.players.length < SPOTLIGHT_MIN_PLAYERS) return null;
    const subj = s.revealOrder[index];
    const item = s.items[subj];
    if (!item?.options) return null;
    const guessers = s.players.filter((p) => p.id !== subj && p.id !== item.imposterId);
    const wrong = guessers.filter((p) => s.picks[p.id]?.[subj] !== item.correct);
    if (wrong.length !== 1) return null;
    const who = wrong[0];
    const pick = s.picks[who.id]?.[subj];
    if (pick === undefined) return null; // didn't guess at all: not "wrong", just absent
    // Same line on every screen: derive it from the round and question.
    let h = s.round;
    for (const ch of item.question) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return {
      id: who.id,
      name: who.name,
      color: who.color,
      pick: item.options[pick],
      line: SPOTLIGHT_LINES[h % SPOTLIGHT_LINES.length],
      ms: SPOTLIGHT_MS,
    };
  }

  private async advanceReveal() {
    const s = this.s!;
    if (s.phase !== "reveal") return;
    if (s.revealIndex + 1 < s.revealOrder.length) {
      s.revealIndex += 1;
      this.awardReveal(s.revealIndex);
      this.setRevealDeadline();
    } else {
      s.phase = "scores";
      s.deadline = null;
      s.phaseStartedAt = Date.now();
    }
    await this.save();
    this.broadcast();
  }

  private async afterScores() {
    const s = this.s!;
    if (s.round < s.settings.rounds) {
      await this.startRound();
    } else {
      // Game over: back to the lobby with the same players.
      s.phase = "lobby";
      s.round = 0;
      s.items = {};
      s.orders = {};
      s.picks = {};
      s.submitted = {};
      s.phaseStartedAt = Date.now();
      await this.save();
      this.broadcast();
    }
  }

  // ---------- Views ----------

  private connectedIds(): Set<string> {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att?.role === "player") ids.add(att.pid);
    }
    return ids;
  }

  private vipId(): string | null {
    const connected = this.connectedIds();
    return this.s?.players.find((p) => connected.has(p.id))?.id ?? null;
  }

  private publicPlayers() {
    const s = this.s!;
    const connected = this.connectedIds();
    return s.players.map((p) => {
      const base = { id: p.id, name: p.name, color: p.color, score: p.score, roundPoints: p.roundPoints, connected: connected.has(p.id) };
      if (s.phase === "writing") return { ...base, done: !!s.items[p.id]?.answer };
      if (s.phase === "swapping") {
        const it = s.items[p.id];
        const owesFake = Object.values(s.items).some((x) => x.imposterId === p.id && x.answer && !this.usableImposterFake(x));
        return { ...base, done: (!it?.decoys?.length || !!it.swapDone) && !owesFake };
      }
      if (s.phase === "guessing") {
        const total = s.orders[p.id]?.length ?? 0;
        const answered = Object.keys(s.picks[p.id] ?? {}).length;
        return { ...base, answered, total, done: !!s.submitted[p.id] || total === 0 };
      }
      return base;
    });
  }

  private revealView() {
    const s = this.s!;
    if (s.phase !== "reveal") return null;
    const subj = s.revealOrder[s.revealIndex];
    const item = s.items[subj];
    if (!item?.options) return null;
    const subject = s.players.find((p) => p.id === subj);
    const voters = item.options.map(() => [] as { id: string; name: string; color: string }[]);
    for (const p of s.players) {
      const pick = s.picks[p.id]?.[subj];
      if (p.id !== subj && pick !== undefined) voters[pick].push({ id: p.id, name: p.name, color: p.color });
    }
    const guessers = s.players.filter((p) => p.id !== subj && p.id !== item.imposterId).length;
    return {
      index: s.revealIndex,
      total: s.revealOrder.length,
      subjectId: subj,
      subjectName: subject?.name ?? "Someone",
      subjectColor: subject?.color ?? "#fff",
      question: item.question,
      options: item.options.map((text, i) => ({ text, voters: voters[i] })),
      correct: item.correct,
      correctCount: voters[item.correct].length,
      guessers,
      spotlight: this.spotlightFor(s.revealIndex),
      imposter: (() => {
        if (item.imposterIndex === null || item.imposterIndex === undefined) return null;
        const imp = s.players.find((p) => p.id === item.imposterId);
        if (!imp) return null;
        return { id: imp.id, name: imp.name, color: imp.color, index: item.imposterIndex, votes: voters[item.imposterIndex].length };
      })(),
    };
  }

  private baseView() {
    const s = this.s!;
    return {
      t: "state",
      code: s.code,
      phase: s.phase,
      round: s.round,
      rounds: s.settings.rounds,
      settings: s.settings,
      serverNow: Date.now(),
      deadline: s.deadline,
      phaseStartedAt: s.phaseStartedAt,
      aiSource: s.aiSource,
      vipId: this.vipId(),
      minPlayers: MIN_PLAYERS,
      maxPlayers: MAX_PLAYERS,
      players: this.publicPlayers(),
      reveal: this.revealView(),
      isFinalRound: s.round >= s.settings.rounds,
      knows: s.phase === "scores" && s.round >= s.settings.rounds ? this.knowsSummary() : null,
    };
  }

  /**
   * End-of-game "who knows who" (3+ players): each player's best- and least-known person,
   * plus who was easiest and hardest to read, and the full grid for the TV.
   */
  private knowsSummary() {
    const s = this.s!;
    if (s.players.length < 3 || !s.pairs) return null;
    const pub = (p: Player) => ({ id: p.id, name: p.name, color: p.color });
    const rate = (c: { right: number; total: number }) => c.right / c.total;
    const people = s.players.map((g) => {
      const cells = s.players
        .filter((x) => x.id !== g.id && (s.pairs![g.id]?.[x.id]?.total ?? 0) > 0)
        .map((x) => ({ ...pub(x), ...s.pairs![g.id][x.id] }));
      if (!cells.length) return { ...pub(g), best: null, worst: null, even: null };
      // Everyone tied for the top (and bottom) hit rate is listed together.
      const hi = Math.max(...cells.map(rate));
      const lo = Math.min(...cells.map(rate));
      const best = cells.filter((c) => rate(c) === hi);
      const worst = cells.filter((c) => rate(c) === lo);
      if (hi === lo) {
        const right = cells.reduce((n, c) => n + c.right, 0);
        const total = cells.reduce((n, c) => n + c.total, 0);
        return { ...pub(g), best: null, worst: null, even: { right, total } };
      }
      return { ...pub(g), best, worst, even: null };
    });
    // How readable each person was: how often everyone else guessed them right.
    const readable = s.players
      .map((subj) => {
        let right = 0;
        let total = 0;
        for (const g of s.players) {
          const c = s.pairs![g.id]?.[subj.id];
          if (c && g.id !== subj.id) {
            right += c.right;
            total += c.total;
          }
        }
        return { ...pub(subj), right, total };
      })
      .filter((x) => x.total > 0);
    const byRead = [...readable].sort((a, b) => rate(b) - rate(a) || b.total - a.total);
    // Only call someone easiest/hardest to read if they actually stand out.
    const spread = byRead.length > 1 && rate(byRead[0]) > rate(byRead[byRead.length - 1]);
    const easiest = spread ? byRead[0] : null;
    const hardest = spread ? byRead[byRead.length - 1] : null;
    const grid = s.players.map((g) => ({
      ...pub(g),
      cells: s.players.map((x) => (x.id === g.id ? null : (s.pairs![g.id]?.[x.id] ?? null))),
    }));
    return {
      people,
      easiest,
      hardest,
      grid,
    };
  }

  private playerView(pid: string) {
    const s = this.s!;
    const view: Record<string, unknown> = { ...this.baseView(), role: "player", me: pid };
    const me = s.players.find((p) => p.id === pid);
    if (!me) return { t: "kicked" };
    if (s.phase === "writing" || s.phase === "generating") {
      const item = s.items[pid];
      view.writing = item
        ? {
            question: item.question,
            answer: item.answer,
            joke: !!item.joke,
            shuffles: item.shuffles ?? 0,
            shuffleLockAt: s.settings.imposters ? s.phaseStartedAt + SHUFFLE_LOCK_MS : null,
            maxShuffles: MAX_SHUFFLES,
            rating: s.ratings?.[pid]?.[item.question] ?? 0,
          }
        : null;
    }
    // Imposter duty this round (from the start of answering until guessing begins).
    if (["writing", "generating", "swapping"].includes(s.phase)) {
      const target = Object.values(s.items).find((it) => it.imposterId === pid);
      if (target) {
        const tp = s.players.find((p) => p.id === target.subjectId);
        const locked = this.targetLocked(target);
        view.imposter = {
          targetName: tp?.name ?? "someone",
          targetColor: tp?.color ?? "#fff",
          locked,
          lockAt: s.phase === "writing" ? s.phaseStartedAt + SHUFFLE_LOCK_MS : null,
          question: locked ? target.question : null,
          targetAnswer: locked ? target.answer : null,
          fake: target.imposterFake ?? null,
          conflict: !!target.imposterFake && !!target.answer && target.imposterFake.toLowerCase() === target.answer.toLowerCase(),
        };
      }
    }
    if (s.phase === "swapping") {
      const item = s.items[pid];
      view.swapping = item?.decoys?.length && !(s.settings.swapSeconds === 0)
        ? {
            question: item.question,
            answer: item.answer,
            fakes: item.decoys,
            swapsLeft: Math.min(MAX_SWAPS - (item.swapsUsed ?? 0), item.spares?.length ?? 0),
            maxSwaps: MAX_SWAPS,
            done: !!item.swapDone,
          }
        : null;
    }
    if (s.phase === "guessing") {
      view.guessing = {
        cards: (s.orders[pid] ?? []).map((subj) => {
          const it = s.items[subj];
          const p = s.players.find((x) => x.id === subj);
          return { subjectId: subj, name: p?.name ?? "?", color: p?.color ?? "#fff", question: it.question, options: it.options };
        }),
        picks: s.picks[pid] ?? {},
        submitted: !!s.submitted[pid],
      };
    }
    if (s.phase === "reveal") {
      const subj = s.revealOrder[s.revealIndex];
      view.myPick = s.picks[pid]?.[subj] ?? null;
      view.myRating = s.ratings?.[pid]?.[s.items[subj]?.question] ?? 0;
    }
    return view;
  }

  private viewFor(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment;
    if (att?.role === "tv") return { ...this.baseView(), role: "tv" };
    if (att?.role === "player") return this.playerView(att.pid);
    return null;
  }

  private sendState(ws: WebSocket) {
    const v = this.viewFor(ws);
    if (v) this.send(ws, v);
  }

  private broadcast() {
    if (!this.s) return;
    for (const ws of this.ctx.getWebSockets()) this.sendState(ws);
  }

  private send(ws: WebSocket, data: unknown) {
    try {
      ws.send(JSON.stringify(data));
    } catch {}
  }

  private async save() {
    const s = this.s;
    if (!s) return;
    await this.ctx.storage.put("state", s);
    const next = Math.min(...[s.deadline, s.lockAt, s.lastActivity + IDLE_MS].filter((t): t is number => !!t));
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, next));
  }
}
