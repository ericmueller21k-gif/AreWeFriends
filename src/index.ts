import type { Env } from "./room";
export { Room } from "./room";
export { Bank } from "./bank";
import { BINGO_GAME, BINGO_TEST_GAME } from "./bingo";
export { Bingo } from "./bingo";

// No I/O/0/1 so codes are easy to read off a TV.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

function makeCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/api/create" && req.method === "POST") {
      let mode = "tv";
      try {
        const body = (await req.json()) as { mode?: string };
        if (body?.mode === "phones") mode = "phones";
      } catch {}
      for (let attempt = 0; attempt < 8; attempt++) {
        const code = makeCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const res = await stub.fetch("https://room/init", { method: "POST", body: JSON.stringify({ code, mode }) });
        if (res.ok) return Response.json({ code });
      }
      return Response.json({ error: "Could not allocate a room code. Try again." }, { status: 503 });
    }

    if (url.pathname === "/api/bank/stats") {
      const stats = await env.BANK.get(env.BANK.idFromName("global")).stats();
      return Response.json(stats);
    }

    const m = url.pathname.match(/^\/api\/room\/([A-Za-z]{4})\/(ws|info)$/);
    if (m) {
      const code = m[1].toUpperCase();
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      return stub.fetch(new Request(`https://room/${m[2]}`, req));
    }

    if (url.pathname === "/api/bingo/ws") {
      // /dadbingo?test plays a separate practice game that can be reset.
      const game = url.searchParams.has("test") ? BINGO_TEST_GAME : BINGO_GAME;
      return env.BINGO.get(env.BINGO.idFromName(game)).fetch(req);
    }

    // Short join link: /ABCD -> phone page
    const short = url.pathname.match(/^\/([A-Za-z]{4})\/?$/);
    if (short && short[1].toLowerCase() !== "play") return Response.redirect(`${url.origin}/play?code=${short[1].toUpperCase()}`, 302);

    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
