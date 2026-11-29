import { DurableObject } from "cloudflare:workers";
import { CURATED_QUESTIONS, FALLBACK_QUESTIONS, TOPICS, pickDiverse, type TaggedQuestion, type Topic, type Vibe } from "./content";
import type { Env } from "./room";

/**
 * Global question bank: one SQLite-backed Durable Object shared by every room.
 * Stores questions only (never players' answers), plus stats: how often each
 * question fooled people, how often it was shuffled away, and players' 👍/👎.
 * A question with more than MAX_THUMBS_DOWN thumbs-down stops being drawn.
 */
const MAX_THUMBS_DOWN = 1;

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
    // Columns added after the first version: add them if this database predates them.
    const cols = new Set(this.sql.exec<{ name: string }>(`PRAGMA table_info(questions)`).toArray().map((c) => c.name));
    for (const col of ["thumbs_up", "thumbs_down", "times_shuffled"]) {
      if (!cols.has(col)) this.sql.exec(`ALTER TABLE questions ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    }
    this.sql.exec(`CREATE INDEX IF NOT EXISTS questions_pick ON questions (vibe, disabled, times_used)`);
    // Many-to-many: a question can have several topic tags.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS question_tags (
      question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
      tag TEXT NOT NULL,
      PRIMARY KEY (question_id, tag)
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS question_tags_tag ON question_tags (tag)`);
    // Built-in questions are synced on every startup (duplicates are ignored),
    // so questions added to content.ts later land in the bank automatically.
    for (const q of FALLBACK_QUESTIONS) this.insert(q, q.vibe, "seed");
    for (const q of CURATED_QUESTIONS) this.insert(q, q.vibe, "curated");
  }

  private insert(q: TaggedQuestion, vibe: Vibe, source: string) {
    this.sql.exec(
      `INSERT OR IGNORE INTO questions (text, vibe, source, created_at) VALUES (?, ?, ?, ?)`,
      q.text,
      vibe,
      source,
      Date.now(),
    );
    const { id } = this.sql.exec<{ id: number }>(`SELECT id FROM questions WHERE text = ?`, q.text).one();
    for (const tag of q.tags) {
      if ((TOPICS as readonly string[]).includes(tag)) this.sql.exec(`INSERT OR IGNORE INTO question_tags (question_id, tag) VALUES (?, ?)`, id, tag);
    }
  }

  /** "mixed" draws from every vibe except spicy; other vibes draw only their own. */
  private vibeFilter(vibe: Vibe): { clause: string; args: string[] } {
    return vibe === "mixed" ? { clause: `vibe != ?`, args: ["spicy"] } : { clause: `vibe = ?`, args: [vibe] };
  }

  async count(vibe: Vibe): Promise<number> {
    const f = this.vibeFilter(vibe);
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions WHERE disabled = 0 AND thumbs_down <= ${MAX_THUMBS_DOWN} AND ${f.clause}`, ...f.args).one().n;
  }

  async add(questions: TaggedQuestion[], vibe: Vibe, source = "ai"): Promise<void> {
    for (const q of questions) this.insert(q, vibe, source);
  }

  /**
   * Least-used questions first (random among ties), skipping ones this room already used,
   * and spreading the picks across different topic tags.
   */
  async draw(vibe: Vibe, count: number, avoid: string[]): Promise<string[]> {
    const f = this.vibeFilter(vibe);
    const rows = this.sql
      .exec<{ text: string; tags: string | null }>(
        `SELECT q.text, (SELECT group_concat(tag) FROM question_tags t WHERE t.question_id = q.id) AS tags
         FROM questions q WHERE q.disabled = 0 AND q.thumbs_down <= ${MAX_THUMBS_DOWN} AND q.${f.clause} ORDER BY q.times_used ASC, RANDOM() LIMIT ?`,
        ...f.args,
        count * 4 + avoid.length + 10,
      )
      .toArray();
    const skip = new Set(avoid.map((q) => q.toLowerCase()));
    const candidates = rows
      .filter((r) => !skip.has(r.text.toLowerCase()))
      .map((r) => ({ text: r.text, tags: (r.tags ? r.tags.split(",") : []) as Topic[] }));
    return pickDiverse(candidates, count).map((q) => q.text);
  }

  /** A player's 👍/👎 (deltas, so a player can change their vote). */
  async rate(text: string, upDelta: number, downDelta: number): Promise<void> {
    this.sql.exec(
      `UPDATE questions SET thumbs_up = MAX(0, thumbs_up + ?), thumbs_down = MAX(0, thumbs_down + ?) WHERE text = ?`,
      upDelta,
      downDelta,
      text,
    );
  }

  /** A player shuffled this question away before answering. */
  async shuffled(text: string): Promise<void> {
    this.sql.exec(`UPDATE questions SET times_shuffled = times_shuffled + 1 WHERE text = ?`, text);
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
    const byTag = this.sql
      .exec(
        `SELECT t.tag, COUNT(*) AS questions, SUM(q.times_guessed) AS guessed, SUM(q.times_fooled) AS fooled
         FROM question_tags t JOIN questions q ON q.id = t.question_id GROUP BY t.tag ORDER BY questions DESC`,
      )
      .toArray();
    // For review: anything with a thumbs-down. "hidden" ones are no longer drawn.
    const thumbsDown = this.sql
      .exec(
        `SELECT text, vibe, source, thumbs_up, thumbs_down, times_shuffled, times_used,
                thumbs_down > ${MAX_THUMBS_DOWN} AS hidden
         FROM questions WHERE thumbs_down > 0 ORDER BY thumbs_down DESC, thumbs_up ASC`,
      )
      .toArray();
    const mostShuffled = this.sql
      .exec(`SELECT text, times_shuffled, times_used FROM questions WHERE times_shuffled > 0 ORDER BY times_shuffled DESC LIMIT 20`)
      .toArray();
    const total = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions`).one().n;
    return { total, byVibe, byTag, bestFoolers, thumbsDown, mostShuffled };
  }
}
