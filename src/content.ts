import curated from "./questions.json";

export type Vibe = "mixed" | "silly" | "deep" | "throwback" | "spicy";
export const VIBES: Vibe[] = ["mixed", "silly", "deep", "throwback", "spicy"];

/** Used when no API key is configured (demo mode) or the AI call fails. */
/** Topic tags. A question gets 1-3 of these; rounds avoid repeating a topic. */
export const TOPICS = [
  "food",
  "habits",
  "opinions",
  "travel",
  "work-school",
  "pop-culture",
  "family-friends",
  "childhood",
  "memories",
  "hypothetical",
  "guilty-pleasures",
  "growth",
  "quirks",
  "personality",
  "dating",
  "adult",
] as const;
export type Topic = (typeof TOPICS)[number];

export interface TaggedQuestion {
  text: string;
  tags: Topic[];
}

/** Picks n questions, preferring ones whose topics don't overlap with those already picked. Keeps input order otherwise. */
export function pickDiverse(items: TaggedQuestion[], n: number): TaggedQuestion[] {
  const chosen: TaggedQuestion[] = [];
  const usedTags = new Set<string>();
  for (const it of items) {
    if (chosen.length >= n) break;
    if (it.tags.every((t) => !usedTags.has(t))) {
      chosen.push(it);
      it.tags.forEach((t) => usedTags.add(t));
    }
  }
  for (const it of items) {
    if (chosen.length >= n) break;
    if (!chosen.includes(it)) chosen.push(it);
  }
  return chosen;
}

export const FALLBACK_QUESTIONS: { vibe: Vibe; text: string; tags: Topic[] }[] = [
  { vibe: "silly", text: "What's the weirdest food combination you secretly enjoy?", tags: ["food", "guilty-pleasures"] },
  { vibe: "silly", text: "If you had to be a kitchen appliance, which one would you be and why?", tags: ["hypothetical", "personality"] },
  { vibe: "silly", text: "What song would play every time you walked into a room?", tags: ["hypothetical", "pop-culture"] },
  { vibe: "silly", text: "What's a completely useless talent you have?", tags: ["quirks"] },
  { vibe: "silly", text: "In a few words, what would your ghost haunt people about?", tags: ["hypothetical", "opinions"] },
  { vibe: "silly", text: "What's the dumbest thing you've ever argued about?", tags: ["opinions", "memories"] },
  { vibe: "silly", text: "What animal do you think you'd be best friends with if it could talk?", tags: ["hypothetical", "personality"] },
  { vibe: "silly", text: "What's your go-to fake name when ordering coffee?", tags: ["quirks", "food"] },
  { vibe: "deep", text: "In one sentence, describe a moment when you felt like you grew up a little.", tags: ["growth", "memories"] },
  { vibe: "deep", text: "What's something you changed your mind about in the last few years?", tags: ["growth", "opinions"] },
  { vibe: "deep", text: "What's a compliment you received that you still think about?", tags: ["growth", "memories"] },
  { vibe: "deep", text: "What's one thing you're quietly proud of?", tags: ["growth", "personality"] },
  { vibe: "deep", text: "In a few words, what does a perfect day look like for you?", tags: ["habits", "personality"] },
  { vibe: "deep", text: "What's a piece of advice you ignored and later wished you hadn't?", tags: ["growth", "memories"] },
  { vibe: "deep", text: "What small thing instantly makes you feel at home?", tags: ["habits", "family-friends"] },
  { vibe: "throwback", text: "What did you want to be when you grew up, at age 8?", tags: ["childhood", "work-school"] },
  { vibe: "throwback", text: "What's the first concert or big event you remember going to?", tags: ["memories", "pop-culture"] },
  { vibe: "throwback", text: "In one sentence, describe the most trouble you got into as a kid.", tags: ["childhood", "memories"] },
  { vibe: "throwback", text: "What was your favorite snack in school?", tags: ["childhood", "food"] },
  { vibe: "throwback", text: "What toy or game were you obsessed with as a kid?", tags: ["childhood", "pop-culture"] },
  { vibe: "throwback", text: "What's a TV show you were embarrassingly into as a teenager?", tags: ["pop-culture", "guilty-pleasures"] },
  { vibe: "throwback", text: "What was your first job, and what's one thing you remember about it?", tags: ["work-school", "memories"] },
  { vibe: "spicy", text: "What's a hill you would die on that most people disagree with?", tags: ["opinions"] },
  { vibe: "spicy", text: "What's the pettiest reason you've ever stopped liking someone?", tags: ["opinions", "family-friends"] },
  { vibe: "spicy", text: "What's a lie you tell people regularly?", tags: ["quirks", "habits"] },
  { vibe: "spicy", text: "What's something you pretend to like but secretly can't stand?", tags: ["opinions", "quirks"] },
  { vibe: "spicy", text: "What's the most money you've wasted on something silly? Just name the thing.", tags: ["guilty-pleasures"] },
  { vibe: "mixed", text: "What's your most-used emoji, and what does it say about you?", tags: ["habits", "personality"] },
  { vibe: "mixed", text: "If you could instantly master one skill, what would it be?", tags: ["hypothetical"] },
  { vibe: "mixed", text: "What's the best trip you've ever taken, in a few words?", tags: ["travel", "memories"] },
  { vibe: "mixed", text: "What's a smell that brings back a specific memory?", tags: ["memories"] },
  { vibe: "mixed", text: "What's your comfort movie?", tags: ["pop-culture", "guilty-pleasures"] },
  { vibe: "mixed", text: "What would you name a boat if you owned one?", tags: ["hypothetical", "quirks"] },
  { vibe: "mixed", text: "What's the last thing that made you laugh out loud?", tags: ["memories", "pop-culture"] },
  { vibe: "mixed", text: "What's a habit you have that would surprise people?", tags: ["habits", "quirks"] },
  { vibe: "mixed", text: "If you could live in any decade, which would you pick?", tags: ["hypothetical", "pop-culture"] },
];

/** Hand-curated question set (src/questions.json), synced into the bank on startup. */
export const CURATED_QUESTIONS = curated as { vibe: Vibe; text: string; tags: Topic[] }[];

/** Every question that ships with the game. */
export const BUILTIN_QUESTIONS = [...FALLBACK_QUESTIONS, ...CURATED_QUESTIONS];

/** Generic decoys used only if the AI is unavailable. */
export const FALLBACK_DECOYS = [
  "Honestly no idea",
  "Probably pizza",
  "Something with my grandma",
  "The beach, every time",
  "Singing in the car",
  "When I moved out",
  "My dog, obviously",
  "Pickles on everything",
  "Staying up way too late",
  "Camping with my cousins",
  "Learning to cook",
  "A really old hoodie",
];
