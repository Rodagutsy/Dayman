/* Dayman: sends the "time is up" and "break is over" alerts to phones and
   computers, also when the app is closed. Called every minute by the database
   job in supabase/notifications.sql.

   Deploy with "Verify JWT" switched OFF. The database job proves itself with a
   private secret instead, which is checked below. */

import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const enc = new TextEncoder();
const b64u = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

async function hkdf(salt: Uint8Array, secret: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/* Web Push message encryption (RFC 8291, aes128gcm). */
async function encrypt(text: string, p256dh: string, auth: string) {
  const theirs = unb64u(p256dh);
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const ours = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const theirKey = await crypto.subtle.importKey("raw", theirs, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirKey }, pair.privateKey, 256));
  const ikm = await hkdf(unb64u(auth), shared, join(enc.encode("WebPush: info\0"), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, ours.length]), ours, body); // record size 4096
}

/* Proves to the push service that the message comes from Dayman (VAPID). */
async function vapid(endpoint: string, publicKey: string, privateKey: JsonWebKey, subject: string) {
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const unsigned = part({ typ: "JWT", alg: "ES256" }) + "." +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
  const key = await crypto.subtle.importKey("jwk", privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${publicKey}`;
}

/* Only real push services, so the function cannot be pointed at other servers. */
function isPushService(endpoint: string) {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" &&
      /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}

const LOOK_AHEAD = 65_000;   // covers the time until the next run
const TOO_LATE = 5 * 60_000; // an old alert is noise

Deno.serve(async (req) => {
  const url = Deno.env.get("SUPABASE_URL")!;
  const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const read = () => db.from("push_config").select("public_key, private_key, cron_secret").eq("id", 1).single();
  let { data: cfg } = await read();
  if (!cfg || req.headers.get("x-cron-secret") !== cfg.cron_secret) return new Response("Not allowed", { status: 401 });

  if (!cfg.public_key) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    await db.from("push_config").update({
      public_key: b64u(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
      private_key: await crypto.subtle.exportKey("jwk", pair.privateKey),
    }).eq("id", 1).is("public_key", null);
    cfg = (await read()).data!;
  }

  const work = (async () => {
    const { data: due, error } = await db.rpc("due_alerts", { p_until: Date.now() + LOOK_AHEAD });
    if (error) { console.error("due_alerts", error.message); return; }
    await Promise.all((due || []).map(async (a: any) => {
      try {
        await new Promise((r) => setTimeout(r, Math.max(0, a.at - Date.now())));
        // Asked again at the last moment: a paused or changed plan has no alert left.
        const { data: alert } = await db.rpc("take_alert", { p_user: a.user_id, p_at: a.at });
        if (!alert || Date.now() - a.at > TOO_LATE || !isPushService(a.endpoint)) return;
        const res = await fetch(a.endpoint, {
          method: "POST",
          headers: {
            "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
            TTL: "300", Urgency: "high",
            Authorization: await vapid(a.endpoint, cfg!.public_key, cfg!.private_key, url),
          },
          body: await encrypt(JSON.stringify({ title: alert.title, body: alert.body, tag: "dayman" }), a.keys.p256dh, a.keys.auth),
        });
        if (res.status === 404 || res.status === 410) { // the device unsubscribed
          await db.from("push_subscriptions").delete().eq("user_id", a.user_id).eq("endpoint", a.endpoint);
        } else if (!res.ok) console.error("push refused", res.status, await res.text());
      } catch (e) { console.error("alert failed", (e as Error).message); }
    }));
  })();

  // Answer at once and keep working until the alerts of this minute are sent.
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(work); else await work;
  return new Response("ok");
});
