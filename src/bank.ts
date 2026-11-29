import { DurableObject } from "cloudflare:workers";
import { FALLBACK_QUESTIONS, type Vibe } from "./content";
import type { Env } from "./room";

/**
 * Global question bank: one SQLite-backed Durable Object shared by every room.
 * Stores questions only (never players' answers), plus simple stats on how
 * often each question fooled people, so we can find the best ones later.
 */
export class Bank extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  private migrate() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL UNIQUE COLLATE NOCASE,
      vibe TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      times_used INTEGER NOT NULL DEFAULT 0,
      times_guessed INTEGER NOT NULL DEFAULT 0,
      times_fooled INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS questions_pick ON questions (vibe, disabled, times_used)`);
    const { n } = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions`).one();
    if (n === 0) for (const q of FALLBACK_QUESTIONS) this.insert(q.text, q.vibe, "seed");
  }

  private insert(text: string, vibe: Vibe, source: string) {
    this.sql.exec(
      `INSERT OR IGNORE INTO questions (text, vibe, source, created_at) VALUES (?, ?, ?, ?)`,
      text,
      vibe,
      source,
      Date.now(),
    );
  }

  /** "mixed" draws from every vibe except spicy; other vibes draw only their own. */
  private vibeFilter(vibe: Vibe): { clause: string; args: string[] } {
    return vibe === "mixed" ? { clause: `vibe != ?`, args: ["spicy"] } : { clause: `vibe = ?`, args: [vibe] };
  }

  async count(vibe: Vibe): Promise<number> {
    const f = this.vibeFilter(vibe);
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions WHERE disabled = 0 AND ${f.clause}`, ...f.args).one().n;
  }

  async add(texts: string[], vibe: Vibe, source = "ai"): Promise<void> {
    for (const t of texts) this.insert(t, vibe, source);
  }

  /** Least-used questions first (random among ties), skipping ones this room already used. */
  async draw(vibe: Vibe, count: number, avoid: string[]): Promise<string[]> {
    const f = this.vibeFilter(vibe);
    const rows = this.sql
      .exec<{ text: string }>(
        `SELECT text FROM questions WHERE disabled = 0 AND ${f.clause} ORDER BY times_used ASC, RANDOM() LIMIT ?`,
        ...f.args,
        count + avoid.length + 10,
      )
      .toArray();
    const skip = new Set(avoid.map((q) => q.toLowerCase()));
    return rows
      .map((r) => r.text)
      .filter((t) => !skip.has(t.toLowerCase()))
      .slice(0, count);
  }

  async markUsed(texts: string[]): Promise<void> {
    for (const t of texts) this.sql.exec(`UPDATE questions SET times_used = times_used + 1 WHERE text = ?`, t);
  }

  /** guessed = players who picked an answer, fooled = how many of them picked a fake. */
  async recordResults(results: { question: string; guessed: number; fooled: number }[]): Promise<void> {
    for (const r of results) {
      this.sql.exec(
        `UPDATE questions SET times_guessed = times_guessed + ?, times_fooled = times_fooled + ? WHERE text = ?`,
        r.guessed,
        r.fooled,
        r.question,
      );
    }
  }

  async stats() {
    const byVibe = this.sql
      .exec(`SELECT vibe, source, COUNT(*) AS questions, SUM(times_used) AS used FROM questions GROUP BY vibe, source ORDER BY vibe, source`)
      .toArray();
    const bestFoolers = this.sql
      .exec(
        `SELECT text, vibe, times_used, times_guessed, times_fooled,
                ROUND(1.0 * times_fooled / times_guessed, 2) AS fool_rate
         FROM questions WHERE times_guessed >= 3 ORDER BY fool_rate DESC, times_guessed DESC LIMIT 20`,
      )
      .toArray();
    const total = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions`).one().n;
    return { total, byVibe, bestFoolers };
  }
}
