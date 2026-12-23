# Are We Friends?

A party game for the TV: how well do you really know each other?

1. Open the site on a TV or laptop and press **Host**. A 4-letter room code and QR code appear.
   **No TV?** Press **Play on phones only** instead: you get the room code, an Invite button and a QR code on your phone, and every phone shows the countdown, reveals, call-outs and scores. The VIP can switch modes in the lobby (Screen: TV + phones / Phones only).
2. Up to 8 players join from their phones (scan the QR code, or go to the site and enter the code).
3. Each player privately answers a question about **themselves** ("In one sentence, describe a time you grew up a little"). Don't like it? Each player can **shuffle** up to 5 times per round; a shuffled-away question can't come back.
4. The AI (Claude Haiku) writes 3 fake answers per player, copying how that person writes: length, capitalization, slang, punctuation.
5. **Last check:** each player sees the 3 fakes hiding their answer and can tap any that gives them away to swap in one of 5 hidden spares (5 swaps per round, then Done). It doesn't affect scoring.
6. Every phone gets everyone else's questions in a shuffled order. Pick which answer is real, go back and change picks, then lock in. No changes after you lock in.
7. The TV runs a countdown and shows each player's progress. The round ends early if everyone locks in.
8. A 10-second "Look up at the TV!" countdown, then the TV reveals each player one at a time: question, answers, the real one highlighted, then who voted for what. +1 for each correct guess.
10. **Imposters (optional, 3+ players):** every player is secretly the imposter for someone else exactly once per game, spread across rounds 2 onward. The imposter sees their target's question once it locks (questions can only be shuffled in the first 30 seconds), sees the real answer when it's submitted, and writes a fake as that person. It quietly replaces one of the target's fakes. The imposter sits out guessing on that question and gets +1 for every vote their fake steals. At the reveal, the TV names the imposter before showing the real answer.
9. **Explain yourself:** with 4+ players, if everyone gets it right except one person, the TV calls that person out for 10 seconds with their pick.

The player-facing screens never mention AI.

## Defaults (all adjustable in the lobby)

| Setting | Default | Notes |
|---|---|---|
| Guess time | 30s per question | Each player gets 30s × (players − 1). 3 players = 60s, 8 players = 210s |
| Answer time | 90s | Time to answer your own question (60s minimum) |
| Imposters | Off | See step 10. Needs 3+ players |
| Swap time | 30s | The "last check" step after answering. Ends early when everyone taps Done; Off skips it |
| Rounds | 1 | Up to 5, with new questions each round |
| Vibe | Mixed | Mixed, Silly, Deep, Throwback, Spicy (cheeky but family-safe) |
| Auto-advance reveals | On | 30s per reveal; the TV or the VIP's phone can press Next |

The first player to join is the **VIP** and can change settings and start the game from their phone, so nobody needs a mouse on the TV.

## How it's built

- **Cloudflare Worker** (`src/index.ts`) serves the static pages and creates rooms.
- **One Durable Object per room** (`src/room.ts`) holds the game state, runs the timers (DO alarms), and talks to every TV and phone over WebSockets. It uses the hibernation API and saves state to storage, so a phone can lock, reconnect, and pick up where it left off.
- **AI** (`src/ai.ts`): Claude Haiku (`claude-haiku-5-5`) with structured JSON output, used for (a) generating questions and (b) writing the decoys. If the API key is missing or a call fails, the game falls back to a built-in question bank and generic decoys (`src/content.ts`), so it never gets stuck.
- **Question bank** (`src/bank.ts`): a single SQLite-backed Durable Object shared by all rooms. Every question has a vibe and 1-3 topic tags (food, childhood, opinions, ...), and the bank tracks how often it's used and how often it fooled people. A round avoids repeating a topic. All rounds use saved questions; only if a room runs out for its vibe does the AI write more, and those aren't saved. AI questions from earlier games that repeated each other are retired through `src/retired-questions.json`. Rooms never draw a question they've already used. Players can rate questions 👍/👎 (their own while answering, and each one during the reveal); a question with more than 1 👎 stops being used, and `/api/bank/stats` lists every 👎'd question for review. Questions shuffled away 3 times without ever being answered are removed automatically (the rule is also written in the database's `notes` table). The bank starts with 524 built-in questions (`src/content.ts` + `src/questions.json`). Players' answers are **not** saved. They're personal, and a fake has to match the specific person who answered. Stats: `GET /api/bank/stats`.
- **Frontend**: plain HTML/CSS/JS in `public/`, with no build step. `tv.html` is the big screen, `play.html` is the phone.

AI cost is a few calls per round: one call for questions plus one per player for decoys, all small. With Haiku that's a fraction of a cent per game.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # add your ANTHROPIC_API_KEY, or delete the line for demo mode
npm run dev
```

Open http://localhost:8787/tv in one window and http://localhost:8787 in a few others (or on phones on the same network).

## Deploying to Cloudflare

**Option A: Cloudflare Git integration (recommended)**

1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** → pick this repo.
2. Build command: leave blank. Deploy command: `npx wrangler deploy`.
3. After the first deploy: Worker → **Settings** → **Variables and Secrets** → add a **Secret** named `ANTHROPIC_API_KEY`.
4. Optional: **Settings** → **Domains & Routes** → add a custom domain.

Every push to `main` redeploys.

**Option B: from your machine**

```bash
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY
npm run deploy
```

Durable Objects with SQLite storage work on the Workers **Free** plan.
