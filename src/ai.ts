import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { FALLBACK_QUESTIONS, FALLBACK_DECOYS, TOPICS, type TaggedQuestion, type Vibe } from "./content";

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

Write exactly 3 decoys that this same person could plausibly have typed.

Match the real answer's writing style closely:
- Length: within a few words of the real answer's word count.
- Capitalization and punctuation: if they typed all lowercase with no period, so do you. If they used ALL CAPS, exclamation marks, "lol", abbreviations, emoji, or a typo-prone casual style, mirror it.
- Tone and detail: as specific, vague, funny, or sincere as the real answer. Don't be more polished, clever, or dramatic than the player was.
- Match their voice, not their exact wording. Don't clone the real answer's sentence frame in every decoy (e.g. if they wrote "honestly probably X lol", don't write "honestly probably Y lol" three times). Vary structure the way one person naturally does from answer to answer, and spread their quirks (fillers, slang, emoji) across the decoys so the real answer doesn't stand out for having more or fewer of them.

Content rules:
- Each decoy must be a genuinely different answer (different facts or content), not a paraphrase of the real answer or of each other.
- If the real answer names a specific thing (a place, food, band, person-type), each decoy names a different thing of the same kind.
- Make the decoys realistic for an ordinary person. Avoid things that read as AI-written, such as em dashes, unless the real answer uses them.
- Don't reuse the real answer's distinctive words unless the question requires it.
- If earlier answers from the same player are provided, use them only as extra samples of how this person writes.
- Keep decoys friendly and appropriate for a party with family present, even if the real answer is edgy.`;

const QuestionsSchema = z.object({ questions: z.array(z.object({ text: z.string(), tags: z.array(z.enum(TOPICS)) })) });
const DecoysSchema = z.object({ decoys: z.array(z.string()) });

function client(apiKey: string) {
  return new Anthropic({ apiKey, timeout: 25_000, maxRetries: 2 });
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
  const pool = shuffle(FALLBACK_QUESTIONS.filter((q) => vibe === "mixed" || q.vibe === vibe || q.vibe === "mixed"));
  const fresh = pool.filter((q) => !used.has(q.text.toLowerCase())).map((q) => q.text);
  const rest = shuffle(FALLBACK_QUESTIONS.map((q) => q.text)).filter((q) => !fresh.includes(q));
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
  question: string;
  answer: string;
  earlierAnswers: { question: string; answer: string }[];
}

function fallbackDecoys(answer: string, n: number, exclude: string[]): string[] {
  const lower = new Set([answer, ...exclude].map((s) => s.toLowerCase()));
  const lowercaseStyle = answer === answer.toLowerCase();
  return shuffle(FALLBACK_DECOYS)
    .map((d) => (lowercaseStyle ? d.toLowerCase() : d))
    .filter((d) => !lower.has(d.toLowerCase()))
    .slice(0, n);
}

export async function generateDecoys(
  apiKey: string | undefined,
  req: DecoyRequest,
): Promise<{ decoys: string[]; source: "ai" | "fallback" }> {
  const NEED = 3;
  if (!apiKey) return { decoys: fallbackDecoys(req.answer, NEED, []), source: "fallback" };
  try {
    const earlier = req.earlierAnswers.length
      ? `\n\n<earlier_answers_by_same_player>\n${req.earlierAnswers
          .map((e) => `Q: ${e.question}\nA: ${e.answer}`)
          .join("\n\n")}\n</earlier_answers_by_same_player>`
      : "";
    const response = await client(apiKey).messages.parse({
      model: MODEL,
      max_tokens: 1000,
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: zodOutputFormat(DecoysSchema) },
      system: DECOY_SYSTEM,
      messages: [
        {
          role: "user",
          content: `<question>${req.question}</question>\n<real_answer>${req.answer}</real_answer>${earlier}\n\nWrite 3 decoys.`,
        },
      ],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) throw new Error(`no output (${response.stop_reason})`);
    const seen = new Set([req.answer.toLowerCase()]);
    const decoys: string[] = [];
    for (const raw of response.parsed_output.decoys) {
      const d = clean(raw).slice(0, 240);
      if (d && !seen.has(d.toLowerCase())) {
        seen.add(d.toLowerCase());
        decoys.push(d);
      }
    }
    if (decoys.length < NEED) decoys.push(...fallbackDecoys(req.answer, NEED - decoys.length, decoys));
    return { decoys: decoys.slice(0, NEED), source: "ai" };
  } catch (err) {
    console.error("generateDecoys failed", err);
    return { decoys: fallbackDecoys(req.answer, NEED, []), source: "fallback" };
  }
}
