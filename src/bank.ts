import { DurableObject } from "cloudflare:workers";
import { CURATED_QUESTIONS, FALLBACK_QUESTIONS, TOPICS, pickDiverse, type TaggedQuestion, type Topic, type Vibe } from "./content";
import RETIRED_QUESTIONS from "./retired-questions.json";
import type { Env } from "./room";

/**
 * Global question bank: one SQLite-backed Durable Object shared by every room.
 * Stores questions only (never players' answers), plus stats: how often each
 * question fooled people, how often it was shuffled away, and players' 👍/👎.
 * A question with more than MAX_THUMBS_DOWN thumbs-down stops being drawn.
 * A question shuffled away SHUFFLE_REMOVE_AT times without ever being answered is removed
 * (disabled, with removed_reason set). Questions listed in retired-questions.json are removed
 * the same way. The rules are also written to the notes table.
 */
const MAX_THUMBS_DOWN = 1;
const SHUFFLE_REMOVE_AT = 3;
const REMOVED_NEVER_ANSWERED = `Shuffled away ${SHUFFLE_REMOVE_AT} times without ever being answered`;
const REMOVED_REPEAT = "Retired: too similar to another question";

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
    if (!cols.has("times_answered")) {
      this.sql.exec(`ALTER TABLE questions ADD COLUMN times_answered INTEGER NOT NULL DEFAULT 0`);
      // Backfill: anything that was guessed on must have been answered at least once.
      this.sql.exec(`UPDATE questions SET times_answered = 1 WHERE times_guessed > 0`);
    }
    if (!cols.has("removed_reason")) this.sql.exec(`ALTER TABLE questions ADD COLUMN removed_reason TEXT`);
    // Rules for anyone browsing the database.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS notes (key TEXT PRIMARY KEY, note TEXT NOT NULL)`);
    const notes: [string, string][] = [
      ["rule_shuffle_removal", `A question that is shuffled away ${SHUFFLE_REMOVE_AT} times without ever being answered once is removed: disabled = 1, removed_reason = "${REMOVED_NEVER_ANSWERED}". Set disabled back to 0 (and clear removed_reason) to restore it.`],
      ["rule_thumbs_down", `A question with more than ${MAX_THUMBS_DOWN} thumbs-down is no longer drawn for games. It stays in the table for review (see /api/bank/stats).`],
      ["rule_retired_repeats", `Questions listed in src/retired-questions.json are removed on startup: disabled = 1, removed_reason = "${REMOVED_REPEAT}". To restore one, take it off that list first, then set disabled back to 0.`],
      ["answers_not_stored", "Players' answers are never stored here, only questions and their stats."],
    ];
    for (const [k, v] of notes) this.sql.exec(`INSERT OR REPLACE INTO notes (key, note) VALUES (?, ?)`, k, v);
    // Apply the removal rule to anything that already qualifies.
    this.applyShuffleRule();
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
    for (const text of RETIRED_QUESTIONS) {
      this.sql.exec(`UPDATE questions SET disabled = 1, removed_reason = ? WHERE text = ? AND disabled = 0`, REMOVED_REPEAT, text);
    }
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
    this.applyShuffleRule();
  }

  /** Players answered these questions (counted once per round per question). */
  async answered(texts: string[]): Promise<void> {
    for (const t of texts) this.sql.exec(`UPDATE questions SET times_answered = times_answered + 1 WHERE text = ?`, t);
  }

  private applyShuffleRule() {
    this.sql.exec(
      `UPDATE questions SET disabled = 1, removed_reason = ?
       WHERE disabled = 0 AND times_shuffled >= ? AND times_answered = 0`,
      REMOVED_NEVER_ANSWERED,
      SHUFFLE_REMOVE_AT,
    );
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
      .exec(`SELECT text, times_shuffled, times_answered, times_used FROM questions WHERE times_shuffled > 0 ORDER BY times_shuffled DESC LIMIT 20`)
      .toArray();
    const removed = this.sql
      .exec(`SELECT text, removed_reason, times_shuffled, times_answered, thumbs_down FROM questions WHERE disabled = 1 ORDER BY id`)
      .toArray();
    const notes = this.sql.exec(`SELECT key, note FROM notes ORDER BY key`).toArray();
    const total = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions`).one().n;
    const active = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM questions WHERE disabled = 0`).one().n;
    // Questions written during past games, listed so new sets can be checked for repeats.
    const aiQuestions = this.sql.exec<{ text: string }>(`SELECT text FROM questions WHERE source = 'ai' ORDER BY id`).toArray().map((r) => r.text);
    return { total, active, notes, byVibe, byTag, bestFoolers, thumbsDown, mostShuffled, removed, aiQuestions };
  }
}
