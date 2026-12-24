/** Web Push (RFC 8291 encryption + VAPID auth) with WebCrypto, so no extra package or secret is needed. */
export interface PushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
}
export interface VapidKeys {
  publicKey: string; // base64url, given to browsers when they subscribe
  privateJwk: JsonWebKey;
}

// Only ever post to the browsers' own push services.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};

export function parseSub(v: any): PushSub | null {
  try {
    const u = new URL(v.endpoint);
    if (u.protocol !== "https:" || u.port || !PUSH_HOSTS.some((h) => h.test(u.hostname))) return null;
    if (unb64(v.p256dh).length !== 65 || unb64(v.auth).length !== 16) return null;
    return { endpoint: u.href, p256dh: v.p256dh, auth: v.auth };
  } catch {
    return null;
  }
}

export async function createVapidKeys(): Promise<VapidKeys> {
  const k = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    publicKey: b64((await crypto.subtle.exportKey("raw", k.publicKey)) as ArrayBuffer),
    privateJwk: (await crypto.subtle.exportKey("jwk", k.privateKey)) as JsonWebKey,
  };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

async function encrypt(sub: PushSub, text: string): Promise<Uint8Array> {
  const theirs = unb64(sub.p256dh);
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ours = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const theirKey = await crypto.subtle.importKey("raw", theirs, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirKey } as any, pair.privateKey, 256));
  const ikm = await hkdf(unb64(sub.auth), shared, concat(enc.encode("WebPush: info\0"), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, concat(enc.encode(text), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0, ours.length]), ours, body);
}

/** Sends one notification. Returns false if the phone is no longer subscribed. */
export async function sendPush(sub: PushSub, keys: VapidKeys, contact: string, message: { title: string; body: string; url?: string }): Promise<boolean> {
  const head = b64(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64(enc.encode(JSON.stringify({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact })));
  const key = await crypto.subtle.importKey("jwk", keys.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${claims}`)));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${head}.${claims}.${signature}, k=${keys.publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
      Urgency: "high",
    },
    body: await encrypt(sub, JSON.stringify(message)),
  });
  if (!res.ok) console.error("push failed", res.status, (await res.text()).slice(0, 200));
  return res.status !== 404 && res.status !== 410;
}
