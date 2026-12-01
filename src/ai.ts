import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { BUILTIN_QUESTIONS, FALLBACK_DECOYS, TOPICS, type TaggedQuestion, type Vibe } from "./content";

// Haiku: cheap and fast, which matters because players are waiting on these calls.
const MODEL = "claude-haiku-5-5";

const VIBE_GUIDE: Record<Vibe, string> = {
  mixed: "A mix of silly, nostalgic, and meaningful questions.",
  silly: "Goofy, absurd, lighthearted questions that get laughs.",
  deep: "Reflective, meaningful questions (e.g. a time you matured, something you're proud of, a belief that changed) that are still comfortable to answer in front of friends.",
  throwback: "Childhood, school, first jobs, and early memories.",
  spicy: "Bolder, cheekier questions that make people squirm a little, but nothing sexual, explicit, or cruel.",
};

const QUESTION_SYSTEM = `You write prompts for "Are We Friends?", an in-person party game for 2-8 friends or family members.

How the game works: each player privately answers one question about THEMSELVES on their phone. An AI then writes fake answers in that player's style, and everyone else sees the question with the real answer mixed in among the fakes and must guess which one is real.

What makes a good question:
- It is about the player's own life, opinions, habits, memories, tastes, or quirks.
- Friends could plausibly guess the answer, but wouldn't be certain.
- It can be answered in a few words up to one sentence. Vary the format: some ask for a few words, some for a one-sentence story ("In one sentence, describe...").
- It invites distinctive, specific answers. Avoid yes/no questions, number-only answers, and questions with one obvious answer.
- Never about sports in any form (playing, watching, teams, athletes, the gym as a sport). This game has no sports questions.
- It is inclusive and safe to answer in front of family: no questions about sexual history, trauma, health conditions, money, or anything that could humiliate someone.
- Spread the set across different areas of life: food and drink, habits and routines, opinions and pet peeves, travel and places, work or school, music/movies/TV, friends and family, childhood, hypotheticals, guilty pleasures. Use each area at most once, and don't let one theme (like childhood) dominate even if the vibe leans that way.
- Address the player as "you". Keep each question under 25 words.
- Tag each question with 1-3 topic tags that fit it, from this list: ${TOPICS.join(", ")}.`;

const DECOY_SYSTEM = `You write decoy answers for "Are We Friends?", an in-person party game. A player typed a real answer to a question about themselves. Their friends will see the real answer mixed in with your decoys and try to pick the real one. Your job is to make that genuinely hard.

Write exactly 10 decoys that this same person could plausibly have typed. (Only the best get used, so each one must stand on its own.)

Match the real answer's writing style closely:
- Length: within a couple of words of the real answer's word count. Same sentence shape: if theirs is a fragment, yours are fragments; if theirs is one full sentence, yours are one full sentence.
- Capitalization and punctuation: if they typed all lowercase with no period, so do you. If they used ALL CAPS, exclamation marks, abbreviations, or a typo-prone casual style, mirror it.
- Understand the real answer before copying its shape. Work out what each part means (who or what a name refers to, why it's there), then make every decoy follow the same logic with facts that fit that decoy. Copy meaning, not just surface pattern.
  Example: question "What's the first concert you remember going to?", real answer "The All-American Rejects (Tyson <3)". Tyson Ritter is that band's lead singer, so the "(Name <3)" is a crush on the frontman. Good decoys: "Paramore (Hayley <3)", "Fall Out Boy (Pete <3)", "Jonas Brothers (Joe <3)". Bad decoys: "Kanye at Madison Square (Mike <3)" (Mike isn't part of Kanye's show) and "Paramore (Tyson <3)" (Tyson isn't in Paramore).
- People from the player's own life: if a name clearly refers to someone the player knows personally (a partner, friend, relative, pet), keep that exact reference in every decoy and change only the part that answers the question, because friends know who the real people in the player's life are. Never invent new names of people the player might know, and never use the names of the other players in the room unless the real answer does.
- No extra detail: don't add explanations, backstory, ages, dates, or reasons the real answer doesn't have. If the real answer is just a name or a couple of words, every decoy is just a name or a couple of words.
  Example: question "What hobby did you pick up late and end up loving?", real answer "Disc golf". Good decoys: "Pottery", "Bread baking", "Crosswords". Bad decoys: "Pottery, took a class at 40 and never stopped", "Sourdough baking during the pandemic".
- Slang and filler: only use slang, filler, or internet-speak (lol, lmao, haha, omg, tbh, ngl, idk, fr, honestly, literally, like) if the real answer uses that exact word. If they didn't write "lol", none of your decoys can contain "lol". If they did, use it the same way.
- Tone and detail: as specific, vague, funny, or sincere as the real answer. Don't be more polished, clever, or dramatic than the player was.
- Match their energy exactly. First decide what kind of answer it is: sincere, a joke, sarcastic, a non-answer, crude, or wild. Then every decoy is the same kind of answer at the same level.
  - A joke or non-answer gets equally deadpan jokes. Example: question "What's a hobby you dropped that you need to pick back up?", real answer "showering". Good decoys: "brushing my teeth", "going outside", "paying bills". Bad decoys: "painting", "playing guitar" (sincere answers next to a joke make the joke obvious).
  - An answer that doesn't literally fit the question is a joke or non-answer, even if it looks plain. Example: question "What was the worst gift you received as a kid?", real answer "showering" (showering isn't a gift). Good decoys: "bedtime", "a haircut", "chores". Bad decoys: "cologne", "a sweater" (real gifts make the joke answer stand out). Match how it misses the question, not what the question asked for.
  - A wild or party story (drinking, drugs, hookups, getting in trouble) gets equally wild decoys. Example: question "What trip stands out most?", real answer "going to Toronto and being on shrooms". Good decoys: "vegas and blacking out the whole weekend", "camping in tahoe on acid", "cancun for spring break, barely remember it". Bad decoy: "a family trip to Disney World".
  - Crude, sexual, or bathroom humor gets equally crude decoys about the same sort of thing. Example: real answer "my penis growing 2 inches". Good decoys: "my balls finally dropping", "finally growing chest hair". Bad decoy: "learning to drive".
  This is a party game for adult friends, in the spirit of Cards Against Humanity: raunchy, dark, gross, sexual, inappropriate, drug, and alcohol humor is fair game and expected whenever the player goes there. Go exactly as far as the player did. Never tone an answer down, never sanitize or soften it, and never make a sincere answer silly.
- Same medium and format as the real answer. If they spelled something out in words, you spell it out too. Example: for an emoji question, if they typed the word SKULL instead of the 💀 emoji, write words like FIRE or CRYING LAUGHING, never actual emoji. Only use emoji characters if the real answer contains them. A single word stays a single word, a list stays a list, digits stay digits.

Content rules:
- Each decoy must be a genuinely different answer (different facts or content), not a paraphrase of the real answer or of each other.
- If the real answer names a specific thing (a place, food, band, person-type), each decoy names a different thing of the same kind.
- Make the decoys realistic for this person (a joke answer can be absurd, as long as it's the same kind of joke). Avoid things that read as AI-written, such as em dashes, unless the real answer uses them.
- Don't reuse the real answer's distinctive words unless the question requires it.
- If earlier answers from the same player are provided, use them only as extra samples of how this person writes.
- Hard limit: never write slurs or hateful content targeting race, ethnicity, religion, sexuality, gender, or disability, even if the real answer contains it. In that case, match the answer's edginess with decoys that don't attack anyone. Everything else is fair game.`;

const REVIEW_SYSTEM = `You are the final quality check for "Are We Friends?", an in-person party game. Players see one real answer that a friend typed about themselves, mixed in with fakes, and try to spot the real one. The players know this person well, so any fake that feels off makes the real answer obvious.

You get the question, the real answer, and candidate fakes. Return the 8 fakes that would be hardest to tell apart from the real answer, best first, fixing any giveaway with the smallest possible edit.

Giveaways to fix or reject:
- Fakes that copy the real answer's pattern without its meaning. First work out what each part of the real answer refers to, then check each fake follows the same logic with correct facts. Example: real answer "The All-American Rejects (Tyson <3)": Tyson Ritter is that band's singer, so a fake like "Paramore (Hayley <3)" works, while "Kanye at Madison Square (Mike <3)" or "Paramore (Tyson <3)" is an instant giveaway. Fix the name to the right person or drop the fake.
- Names of people from the player's own life (partner, friend, relative, pet): every fake must keep the same person the same way; a fake that names a different friend or partner is a giveaway. Never introduce names of acquaintances the real answer doesn't have, and never use the other players' names unless the real answer does.
- More or less length, detail, explanation, or backstory than the real answer.
- Different formatting: capitalization, punctuation, emoji vs words, or slang/filler (lol, tbh, haha) the player didn't use.
- Tone mismatch. If the real answer is a joke, a non-answer, sarcastic, crude, sexual, or about drinking or drugs, every fake must have that same energy: sincere fakes next to a joke (e.g. "painting" next to "showering" for a dropped hobby) or tame fakes next to a wild story (e.g. "Disney World" next to "Toronto on shrooms") are instant giveaways, so rewrite them to match. An answer that doesn't literally fit the question (e.g. "showering" as the worst gift you got) is a joke too: fakes must miss the question the same way ("bedtime", "a haircut"), not answer it sincerely ("cologne", "a sweater"). Likewise, a sincere answer must not get joke fakes. Think Cards Against Humanity: raunchy, dark, and inappropriate humor is allowed and expected, so never soften a fake to make it "nicer"; only slurs and hateful content are not allowed.
- A fake that doesn't answer the question the same way the real answer does, is implausible for this person, or is nearly identical to the real answer or another fake.

Return up to 8 fakes, best first, and never return the real answer itself.`;

const QuestionsSchema = z.object({ questions: z.array(z.object({ text: z.string(), tags: z.array(z.enum(TOPICS)) })) });
const DecoysSchema = z.object({ decoys: z.array(z.string()) });

function client(apiKey: string) {
  return new Anthropic({ apiKey, timeout: 45_000, maxRetries: 2 });
}

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Fallback questions from the built-in bank, avoiding ones already used. */
export function fallbackQuestions(count: number, vibe: Vibe, avoid: string[]): string[] {
  const used = new Set(avoid.map((q) => q.toLowerCase()));
  const pool = shuffle(BUILTIN_QUESTIONS.filter((q) => vibe === "mixed" || q.vibe === vibe || q.vibe === "mixed"));
  const fresh = pool.filter((q) => !used.has(q.text.toLowerCase())).map((q) => q.text);
  const rest = shuffle(BUILTIN_QUESTIONS.map((q) => q.text)).filter((q) => !fresh.includes(q));
  return [...fresh, ...rest].slice(0, count);
}

/** Asks Haiku for `count` fresh questions. Returns null if there's no key or the call fails. */
export async function generateQuestions(apiKey: string | undefined, count: number, vibe: Vibe, avoid: string[]): Promise<TaggedQuestion[] | null> {
  if (!apiKey) return null;
  try {
    const avoidText = avoid.length
      ? `\n\nThese questions were already used in this game. Don't repeat them or ask about the same topics:\n${avoid.map((q) => `- ${q}`).join("\n")}`
      : "";
    const response = await client(apiKey).messages.parse({
      model: MODEL,
      max_tokens: 3000,
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: zodOutputFormat(QuestionsSchema) },
      system: QUESTION_SYSTEM,
      messages: [{ role: "user", content: `Write ${count} questions. Vibe: ${VIBE_GUIDE[vibe]}${avoidText}` }],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) throw new Error(`no output (${response.stop_reason})`);
    const seen = new Set(avoid.map((q) => q.toLowerCase()));
    const qs: TaggedQuestion[] = [];
    for (const raw of response.parsed_output.questions) {
      const text = clean(raw.text).slice(0, 200);
      if (text && !seen.has(text.toLowerCase())) {
        seen.add(text.toLowerCase());
        qs.push({ text, tags: [...new Set(raw.tags)].slice(0, 3) });
      }
    }
    return qs.length ? qs : null;
  } catch (err) {
    console.error("generateQuestions failed", err);
    return null;
  }
}

export interface DecoyRequest {
  name: string;
  /** Everyone playing, so fakes never drag other players' names in. */
  roomNames: string[];
  question: string;
  answer: string;
  /** The player ticked "this is a joke answer". */
  joke?: boolean;
  earlierAnswers: { question: string; answer: string }[];
}

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}\u{1F3FB}-\u{1F3FF}]/gu;

/**
 * Forces a decoy into the real answer's surface format, so formatting never gives the real one away:
 * no emoji or slang (lol, tbh...) unless the real answer has them, same ALL CAPS / all lowercase,
 * same first-letter case, lowercase "i" if they type it that way, same ending punctuation.
 * Returns "" if nothing is left (e.g. a decoy that was only emoji).
 */
// Slang/filler a fake must never add unless the real answer used it (a dead giveaway otherwise).
const FILLERS = ["lol", "lmao", "lmfao", "rofl", "haha", "hahaha", "hehe", "omg", "tbh", "ngl", "idk", "imo", "fr", "smh", "xd", "jk", "literally", "honestly"];

export function matchFormat(real: string, decoy: string): string {
  let d = decoy;
  const realWords = new Set(real.toLowerCase().match(/[a-z]+/g) ?? []);
  for (const f of FILLERS) {
    if (!realWords.has(f)) d = d.replace(new RegExp(`(^|[\\s,(])${f}\\b[,!.]*`, "gi"), "$1").replace(/\s+/g, " ").trim();
  }
  d = d.replace(/^[,\s]+|[,\s]+$/g, "");
  if (!real.match(EMOJI)) d = d.replace(EMOJI, "").replace(/\s+/g, " ").trim();
  const letters = real.replace(/[^\p{L}]/gu, "");
  if (letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) d = d.toUpperCase();
  else if (letters.length && letters === letters.toLowerCase() && letters !== letters.toUpperCase()) d = d.toLowerCase();
  // First letter: a lowercase start next to capitalized fakes (or vice versa) is a giveaway.
  const first = real.match(/\p{L}/u)?.[0];
  if (first && first !== first.toUpperCase()) d = d.replace(/\p{L}/u, (ch) => ch.toLowerCase());
  else if (first && first !== first.toLowerCase()) d = d.replace(/\p{L}/u, (ch) => ch.toUpperCase());
  // Someone who types "i" instead of "I" does it everywhere.
  if (/(^|[^\p{L}])i([^\p{L}]|$)/u.test(real) && !/\bI\b/.test(real)) d = d.replace(/\bI\b/g, "i");
  const realEnd = real.trim().slice(-1);
  if (!/[.!?…]/.test(realEnd)) d = d.replace(/(?<!\.)\.$/, "");
  else if (realEnd === "." && !/[.!?…]$/.test(d)) d += ".";
  return d.trim();
}

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Keeps the n decoys whose shape is closest to the real answer: word count first, then
 * commas and sentence breaks (a two-word answer next to three full sentences is a giveaway).
 */
export function closestInShape(real: string, decoys: string[], n: number): string[] {
  const shape = (s: string) => ({ words: wordCount(s), commas: (s.match(/,/g) ?? []).length, breaks: (s.match(/[.!?]\s+\S/g) ?? []).length });
  const r = shape(real);
  const score = (d: string) => {
    const x = shape(d);
    return Math.abs(x.words - r.words) / Math.max(2, r.words) + Math.abs(x.commas - r.commas) * 0.75 + Math.abs(x.breaks - r.breaks) + Math.random() * 0.05;
  };
  return decoys
    .map((d) => ({ d, s: score(d) }))
    .sort((a, b) => a.s - b.s)
    .slice(0, n)
    .map((x) => x.d);
}

function fallbackDecoys(answer: string, n: number, exclude: string[]): string[] {
  const lower = new Set([answer, ...exclude].map((s) => s.toLowerCase()));
  const lowercaseStyle = answer === answer.toLowerCase();
  return shuffle(FALLBACK_DECOYS)
    .map((d) => matchFormat(answer, lowercaseStyle ? d.toLowerCase() : d))
    .filter((d) => !lower.has(d.toLowerCase()))
    .slice(0, n);
}

/**
 * Two passes, since quality matters more than speed here (generation starts in the background
 * as soon as a player submits, so the extra seconds are mostly hidden):
 *   1. Write 10 candidates in the player's style.
 *   2. Review them the way the player's friends would, fix giveaways, keep the best 8:
 *      3 are shown to guessers and up to 5 are hidden spares the player can swap in.
 * Code then enforces format (no new emoji/slang, same caps and punctuation) and shape.
 */
export async function generateDecoys(
  apiKey: string | undefined,
  req: DecoyRequest,
): Promise<{ decoys: string[]; spares: string[]; source: "ai" | "fallback" }> {
  const NEED = 3;
  const SPARES = 5;
  if (!apiKey) {
    const all = fallbackDecoys(req.answer, NEED + SPARES, []);
    return { decoys: all.slice(0, NEED), spares: all.slice(NEED), source: "fallback" };
  }
  const c = client(apiKey);
  const tidy = (raw: string[], exclude: string[] = []) => {
    const seen = new Set([req.answer, ...exclude].map((x) => x.toLowerCase()));
    const out: string[] = [];
    for (const r of raw) {
      const d = matchFormat(req.answer, clean(r).slice(0, 240));
      if (d && !seen.has(d.toLowerCase())) {
        seen.add(d.toLowerCase());
        out.push(d);
      }
    }
    return out;
  };
  const context =
    `<question>${req.question}</question>\n<real_answer>${req.answer}</real_answer>` +
    `\n<players_in_room>${req.roomNames.join(", ")}</players_in_room>` +
    (req.joke
      ? `\n<player_marked_as_joke>The player marked this answer as a JOKE, not a sincere answer. Every fake must be an equally funny, deadpan joke answer in the same spirit and at the same level of absurdity or crudeness (e.g. "showering" as a skill you have no talent for gets "brushing my teeth", "walking in a straight line", "breathing"). Sincere fakes next to it would give it away.</player_marked_as_joke>`
      : "");

  let candidates: string[];
  try {
    const earlier = req.earlierAnswers.length
      ? `\n\n<earlier_answers_by_same_player>\n${req.earlierAnswers.map((e) => `Q: ${e.question}\nA: ${e.answer}`).join("\n\n")}\n</earlier_answers_by_same_player>`
      : "";
    const draft = await c.messages.parse({
      model: MODEL,
      max_tokens: 8000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: zodOutputFormat(DecoysSchema) },
      system: DECOY_SYSTEM,
      messages: [{ role: "user", content: `${context}${earlier}\n\nThe real answer is ${wordCount(req.answer)} word(s). Write 10 decoys.` }],
    });
    if (draft.stop_reason === "refusal" || !draft.parsed_output) throw new Error(`no output (${draft.stop_reason})`);
    candidates = tidy(draft.parsed_output.decoys);
    if (candidates.length === 0) throw new Error("no usable candidates");
  } catch (err) {
    console.error("generateDecoys draft failed", err);
    const all = fallbackDecoys(req.answer, NEED + SPARES, []);
    return { decoys: all.slice(0, NEED), spares: all.slice(NEED), source: "fallback" };
  }

  let reviewed: string[] = [];
  try {
    const review = await c.messages.parse({
      model: MODEL,
      max_tokens: 8000,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium", format: zodOutputFormat(DecoysSchema) },
      system: REVIEW_SYSTEM,
      messages: [
        {
          role: "user",
          content: `${context}\n<candidate_fakes>\n${candidates.map((d, i) => `${i + 1}. ${d}`).join("\n")}\n</candidate_fakes>\n\nReturn the best 8 fakes, best first.`,
        },
      ],
    });
    if (review.stop_reason !== "refusal" && review.parsed_output) reviewed = tidy(review.parsed_output.decoys);
  } catch (err) {
    console.error("generateDecoys review failed, using unreviewed candidates", err);
  }

  // Reviewed picks first (closest in shape first), topped up from the other candidates.
  const TOTAL = NEED + SPARES;
  const picks = closestInShape(req.answer, reviewed, TOTAL);
  if (picks.length < TOTAL) picks.push(...closestInShape(req.answer, candidates.filter((d) => !picks.includes(d)), TOTAL - picks.length));
  // Only the 3 shown ones fall back to generic fakes; spares are just fewer if the model came up short.
  if (picks.length < NEED) picks.push(...fallbackDecoys(req.answer, NEED - picks.length, picks));
  return { decoys: picks.slice(0, NEED), spares: picks.slice(NEED, TOTAL), source: "ai" };
}
