import { DurableObject } from "cloudflare:workers";
import { createVapidKeys, parseSub, sendPush, type PushSub, type VapidKeys } from "./push";
import type { Env } from "./room";

/** One shared game at /dadbingo. Everyone has the same 24 squares around a free middle, in their own order; a tapped square fills on every board. */
export const BINGO_GAME = "christmas-2026-b"; // a new name starts a fresh game
export const BINGO_TEST_GAME = "test"; // practice game at /dadbingo?test, the only one that can be reset

const FREE = -1; // the middle square

const ITEMS = [
  "Loudness complaint",
  "Fish tank",
  "Lauren vs Dad",
  "Not taking enough food",
  "Mom late arrival",
  "River magnolia",
  "What time is …..?",
  "Leo panic",
  "Appearance comment on anyone",
  "Almost breaks character",
  "Cat panic!",
  "Lateness comment",
  "The mayor",
  "Asks someone to sign a gift",
  "“Ok….”",
  "Reads something from his phone loudly",
  "Mention of charcuterie",
  "Hovering with drink in hand",
  "Rude/offensive/unnecessary comment",
  "Wedding comment",
  "Rude comment to Sue",
  "Says “Kaitlyn” out loud",
  "Shits on living arrangement",
  "Money struggles",
];

const MAX_PLAYERS = 60;
const MAX_NAME = 16;
const MAX_COMMENT = 140;
const MAX_ALERT_PHONES = 100;
const CONTACT = "https://arewefriends.eric-mueller21k.workers.dev"; // push services want a contact for the sender
const MAX_TAPS = 3; // people who can claim the same square

const LINES: number[][] = [];
for (let i = 0; i < 5; i++) {
  LINES.push([0, 1, 2, 3, 4].map((k) => i * 5 + k), [0, 1, 2, 3, 4].map((k) => k * 5 + i));
}
LINES.push([0, 6, 12, 18, 24], [4, 8, 12, 16, 20]);

interface Player {
  name: string;
  board: number[]; // 25 squares: item indexes, with FREE in the middle
  joinedAt: number;
}
interface Mark {
  by: string;
  at: number;
  comment: string;
}
interface Attachment {
  test: boolean;
  name?: string;
}
interface State {
  players: Player[];
  marks: Record<number, Mark[]>; // first tap first
}

const clean = (v: unknown, max: number) => (typeof v === "string" ? Array.from(v.replace(/\s+/g, " ").trim()).slice(0, max).join("") : "");

function shuffledBoard(): number[] {
  const b = ITEMS.map((_, i) => i);
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  b.splice(12, 0, FREE);
  return b;
}

export class Bingo extends DurableObject<Env> {
  private s: State = { players: [], marks: {} };
  private subs: (PushSub & { name: string })[] = []; // phones with alerts on
  private keys!: VapidKeys;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get<State>("state")) ?? this.s;
      this.subs = (await ctx.storage.get<typeof this.subs>("subs")) ?? [];
      const keys = await ctx.storage.get<VapidKeys>("vapid");
      this.keys = keys ?? (await createVapidKeys());
      if (!keys) await ctx.storage.put("vapid", this.keys);
    });
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ test: new URL(req.url).searchParams.has("test") } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > 2000) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.t === "ping") return ws.send(`{"t":"pong"}`);

    const att = ws.deserializeAttachment() as Attachment;
    if (msg?.t === "join") {
      const name = clean(msg.name, MAX_NAME);
      if (!name) return this.error(ws, "Enter your name.");
      // The same name always gets the same board, on any phone.
      let p = this.s.players.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!p) {
        if (this.s.players.length >= MAX_PLAYERS) return this.error(ws, "The game is full.");
        p = { name, board: shuffledBoard(), joinedAt: Date.now() };
        this.s.players.push(p);
        await this.save();
      }
      ws.serializeAttachment({ ...att, name: p.name } satisfies Attachment);
      ws.send(JSON.stringify({ t: "you", name: p.name }));
      return this.broadcast();
    }

    const me = att.name;
    if (msg?.t === "reset") {
      if (!att.test) return;
      this.s = { players: [], marks: {} };
      this.subs = [];
      await this.save();
      await this.ctx.storage.put("subs", this.subs);
      for (const other of this.ctx.getWebSockets()) {
        other.serializeAttachment({ test: true } satisfies Attachment);
        try {
          other.send(`{"t":"reset"}`);
        } catch {}
      }
      return;
    }
    if (me && (msg?.t === "alerts" || msg?.t === "alertsOff")) {
      const sub = parseSub(msg.sub);
      if (!sub) return this.error(ws, "Alerts didn't work on this phone.");
      this.subs = this.subs.filter((x) => x.endpoint !== sub.endpoint);
      if (msg.t === "alerts") this.subs = [...this.subs, { ...sub, name: me }].slice(-MAX_ALERT_PHONES);
      return this.ctx.storage.put("subs", this.subs);
    }

    const item = msg?.item;
    if (!me || !Number.isInteger(item) || !(item in ITEMS)) return;

    const hadBingo = new Set(this.s.players.filter((p) => this.bingoAt(p)).map((p) => p.name));
    if (msg.t === "mark") {
      const taps = this.s.marks[item] ?? [];
      if (taps.some((m) => m.by === me)) return this.sendState(ws);
      if (taps.length >= MAX_TAPS) {
        this.error(ws, `${MAX_TAPS} people already got that one.`);
        return this.sendState(ws);
      }
      this.s.marks[item] = [...taps, { by: me, at: Date.now(), comment: clean(msg.comment, MAX_COMMENT) }];
    } else if (msg.t === "undo") {
      // You can only take back your own tap.
      const left = (this.s.marks[item] ?? []).filter((m) => m.by !== me);
      if (left.length) this.s.marks[item] = left;
      else delete this.s.marks[item];
    } else return;
    await this.save();
    this.broadcast();
    if (msg.t === "mark") {
      const winners = this.s.players.filter((p) => !hadBingo.has(p.name) && this.bingoAt(p)).map((p) => p.name);
      this.ctx.waitUntil(this.alertOthers(me, winners, att.test ? "/dadbingo?test" : "/dadbingo"));
    }
  }

  /** Phone alerts. They never say which square, since they show on lock screens. */
  private async alertOthers(me: string, winners: string[], url: string) {
    const title = winners.length ? `BINGO! ${winners.join(" and ")} got a line` : `${me} marked a square`;
    const body = winners.length ? `${me} marked the square that did it.` : "Tap to see your board.";
    const gone = new Set<string>();
    await Promise.all(
      this.subs
        .filter((x) => x.name !== me)
        .map(async (x) => {
          try {
            if (!(await sendPush(x, this.keys, CONTACT, { title, body, url }))) gone.add(x.endpoint);
          } catch (err) {
            console.error("push error", err);
          }
        }),
    );
    if (gone.size) {
      this.subs = this.subs.filter((x) => !gone.has(x.endpoint));
      await this.ctx.storage.put("subs", this.subs);
    }
  }

  async webSocketClose(ws: WebSocket) {
    try {
      ws.close();
    } catch {}
  }

  private save() {
    return this.ctx.storage.put("state", this.s);
  }

  private error(ws: WebSocket, message: string) {
    ws.send(JSON.stringify({ t: "error", message }));
  }

  /** When this board first had a full line (never earlier than the player joined), or null. */
  private bingoAt(p: Player): number | null {
    const at = (sq: number) => p.board[sq] === FREE ? 0 : this.s.marks[p.board[sq]]?.[0].at ?? Infinity;
    const first = Math.min(...LINES.map((l) => Math.max(...l.map(at))));
    return first === Infinity ? null : Math.max(first, p.joinedAt);
  }

  private stateMessage(): string {
    return JSON.stringify({
      t: "state",
      items: ITEMS,
      lines: LINES,
      maxTaps: MAX_TAPS,
      pushKey: this.keys.publicKey,
      marks: this.s.marks,
      players: this.s.players.map((p) => ({ name: p.name, board: p.board, bingoAt: this.bingoAt(p) })),
    });
  }

  private sendState(ws: WebSocket) {
    ws.send(this.stateMessage());
  }

  private broadcast() {
    const m = this.stateMessage();
    for (const ws of this.ctx.getWebSockets()) {
      if (!(ws.deserializeAttachment() as Attachment).name) continue; // hasn't entered a name yet
      try {
        ws.send(m);
      } catch {}
    }
  }
}
