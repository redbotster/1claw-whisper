import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { challengeOf, readPasskeyKey, readProof, statementOf, type HumanAction, type PasskeyKey, type PasskeyProof } from "@1claw/whisper-sdk";

/** What the person reads before confirming. Built by whisper up from the board, never by the client that asked. */
export interface ConfirmView {
  title: string;
  /** Plain-language lines, e.g. "Answer: drop tokens with no letter or digit". */
  lines: string[];
  /** label → value rows. */
  fields?: Array<[string, string]>;
}

interface Pending {
  kind: "assert" | "register";
  view: ConfirmView;
  action?: HumanAction;
  keys?: PasskeyKey[];
  user?: { id: string; name: string };
  expires: number;
  resolve: (v: PasskeyProof | PasskeyKey) => void;
  reject: (e: Error) => void;
}

/**
 * Confirmation pages on http://localhost:<port>: the person reads the action and touches their passkey.
 * Loopback only, Host and Origin checked (no DNS rebinding, no cross-site posts), one unguessable
 * token per request. The page signs `challengeOf(action)`, so a signature can't be reused for anything else.
 */
export class ConfirmServer {
  private servers: Server[] = [];
  private pending = new Map<string, Pending>();
  port = 0;

  async start(): Promise<void> {
    if (this.port) return;
    const handler = (req: IncomingMessage, res: ServerResponse) => void this.handle(req, res).catch(() => this.send(res, 500, "text/plain", "error"));
    const v4 = createServer(handler);
    await new Promise<void>((resolve, reject) => {
      v4.once("error", reject);
      v4.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (v4.address() as { port: number }).port;
    this.servers.push(v4);
    // Browsers may resolve localhost to ::1 first.
    const v6 = createServer(handler);
    await new Promise<void>((resolve) => {
      v6.once("error", () => resolve());
      v6.listen(this.port, "::1", () => {
        this.servers.push(v6);
        resolve();
      });
    });
  }

  async stop() {
    for (const p of this.pending.values()) p.reject(new Error("whisper up stopped"));
    this.pending.clear();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(() => r(undefined)))));
    this.servers = [];
    this.port = 0;
  }

  get origin() {
    return `http://localhost:${this.port}`;
  }

  /** Asks the person to sign `action` with one of `keys`. Returns the page's URL and the eventual proof. */
  assert(action: HumanAction, keys: PasskeyKey[], view: ConfirmView, ttlMs = 10 * 60_000): { url: string; token: string; done: Promise<PasskeyProof> } {
    const token = randomBytes(24).toString("base64url");
    const done = new Promise<PasskeyProof>((resolve, reject) => {
      this.pending.set(token, { kind: "assert", view, action, keys, expires: Date.now() + ttlMs, resolve: resolve as (v: PasskeyProof | PasskeyKey) => void, reject });
    });
    this.expireLater(token, ttlMs);
    return { url: `${this.origin}/c/${token}`, token, done };
  }

  /** Asks the person to create a passkey for this machine's operator. */
  register(user: { id: string; name: string }, view: ConfirmView, ttlMs = 10 * 60_000): { url: string; token: string; done: Promise<PasskeyKey> } {
    const token = randomBytes(24).toString("base64url");
    const done = new Promise<PasskeyKey>((resolve, reject) => {
      this.pending.set(token, { kind: "register", view, user, expires: Date.now() + ttlMs, resolve: resolve as (v: PasskeyProof | PasskeyKey) => void, reject });
    });
    this.expireLater(token, ttlMs);
    return { url: `${this.origin}/r/${token}`, token, done };
  }

  cancel(token: string, why = "cancelled") {
    const p = this.pending.get(token);
    if (!p) return;
    this.pending.delete(token);
    p.reject(new Error(why));
  }

  private expireLater(token: string, ms: number) {
    setTimeout(() => this.cancel(token, "not confirmed in time"), ms).unref?.();
  }

  private send(res: ServerResponse, code: number, type: string, body: string) {
    res.writeHead(code, {
      "content-type": type,
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    // Only this machine's own page, by name: blocks DNS rebinding from a web page.
    const host = req.headers.host ?? "";
    if (host !== `localhost:${this.port}`) return this.send(res, 421, "text/plain", "open this page as http://localhost");
    const m = /^\/([cr])\/([A-Za-z0-9_-]{20,})$/.exec((req.url ?? "").split("?")[0]!);
    if (!m) return this.send(res, 404, "text/plain", "not found");
    const p = this.pending.get(m[2]!);
    if (!p || p.expires < Date.now() || (m[1] === "c") !== (p.kind === "assert")) return this.send(res, 410, "text/html; charset=utf-8", page("Nothing to confirm", "<p>This request was already answered, was cancelled, or expired. You can close this tab.</p>"));
    if (req.method === "GET") return this.send(res, 200, "text/html; charset=utf-8", p.kind === "assert" ? assertPage(p) : registerPage(p));
    if (req.method !== "POST") return this.send(res, 405, "text/plain", "method not allowed");
    if (req.headers.origin !== this.origin) return this.send(res, 403, "text/plain", "wrong origin");
    const body = await readBody(req);
    const token = m[2]!;
    if (body?.cancel) {
      this.cancel(token, "the person cancelled");
      return this.send(res, 200, "application/json", JSON.stringify({ ok: true }));
    }
    if (p.kind === "assert") {
      const proof = readProof({ ...(body ?? {}), kind: "passkey" });
      if (!proof || proof.kind !== "passkey" || !p.keys!.some((k) => k.credentialId === proof.credentialId)) return this.send(res, 400, "application/json", JSON.stringify({ error: "not one of your registered passkeys" }));
      this.pending.delete(token);
      p.resolve(proof);
    } else {
      const key = readPasskeyKey(body);
      if (!key) return this.send(res, 400, "application/json", JSON.stringify({ error: "this browser didn't return a usable public key" }));
      this.pending.delete(token);
      p.resolve(key);
    }
    return this.send(res, 200, "application/json", JSON.stringify({ ok: true }));
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let n = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 64 * 1024) return undefined;
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** JSON for an inline script: no </script> or comment breakouts. */
const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

function viewHtml(v: ConfirmView) {
  return `<h1>${esc(v.title)}</h1>${v.lines.map((l) => `<p>${esc(l)}</p>`).join("")}${v.fields?.length ? `<table>${v.fields.map(([k, x]) => `<tr><th>${esc(k)}</th><td>${esc(x)}</td></tr>`).join("")}</table>` : ""}`;
}

function page(title: string, body: string, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Whisper</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#111;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#111}th{color:#aaa}pre{background:#222}}
h1{font-size:1.4rem}table{border-collapse:collapse;margin:1rem 0}th{text-align:left;padding:.2rem 1rem .2rem 0;color:#555;font-weight:500;vertical-align:top}td{padding:.2rem 0;word-break:break-word}
button{font:inherit;padding:.6rem 1.2rem;margin:.5rem .5rem 0 0;border-radius:.4rem;border:1px solid #888;cursor:pointer}button.go{background:#1a7f37;color:#fff;border-color:#1a7f37}
pre{background:#f4f4f4;padding:.6rem;white-space:pre-wrap;font-size:.8rem}.note{color:#777;font-size:.9rem}#out{margin-top:1rem;font-weight:600}
</style></head><body>${body}<div id="out"></div>${script}</body></html>`;
}

const helpers = `
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/') + '==='.slice((s.length+3)%4)), c => c.charCodeAt(0));
const out = (t) => { document.getElementById('out').textContent = t; };
const post = (body) => fetch(location.pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const done = (t) => { out(t); document.querySelectorAll('button').forEach(b => b.disabled = true); };
document.getElementById('cancel').onclick = async () => { await post({ cancel: true }); done('Cancelled. Nothing was sent. You can close this tab.'); };
`;

function assertPage(p: Pending) {
  const data = { challenge: challengeOf(p.action!), allow: p.keys!.map((k) => k.credentialId) };
  return page(
    p.view.title,
    `${viewHtml(p.view)}<p class="note">Whisper asks your passkey (Touch ID, Windows Hello or a security key) to sign exactly this. Agents and the assistant that asked can't do it for you.</p>
<button class="go" id="go">Confirm with passkey</button><button id="cancel">Cancel</button>
<details><summary class="note">What gets signed</summary><pre>${esc(statementOf(p.action!))}</pre></details>`,
    `<script>const D=${json(data)};${helpers}
document.getElementById('go').onclick = async () => {
  try {
    const c = await navigator.credentials.get({ publicKey: { challenge: unb64u(D.challenge), rpId: 'localhost', userVerification: 'required', timeout: 120000, allowCredentials: D.allow.map(id => ({ type: 'public-key', id: unb64u(id) })) } });
    const r = await post({ credentialId: b64u(c.rawId), authenticatorData: b64u(c.response.authenticatorData), clientDataJSON: b64u(c.response.clientDataJSON), signature: b64u(c.response.signature) });
    r.ok ? done('Confirmed. Whisper sends it now. You can close this tab.') : out(r.error || 'refused');
  } catch (e) { out('Not confirmed: ' + e.message); }
};</script>`,
  );
}

function registerPage(p: Pending) {
  const data = { userId: b64(p.user!.id.slice(0, 48)), name: p.user!.name };
  return page(
    p.view.title,
    `${viewHtml(p.view)}<p class="note">Your passkey stays on this device. Whisper publishes only its public key, so every machine on the team can check what you confirm.</p>
<button class="go" id="go">Create passkey</button><button id="cancel">Cancel</button>`,
    `<script>const D=${json(data)};${helpers}
document.getElementById('go').onclick = async () => {
  try {
    const c = await navigator.credentials.create({ publicKey: {
      rp: { id: 'localhost', name: 'Whisper' }, user: { id: unb64u(D.userId), name: D.name, displayName: D.name },
      challenge: crypto.getRandomValues(new Uint8Array(32)), timeout: 120000,
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, attestation: 'none' } });
    const pk = c.response.getPublicKey && c.response.getPublicKey();
    if (!pk) return out('This browser does not expose the passkey public key: use a current Chrome, Safari, Edge or Firefox.');
    const r = await post({ credentialId: b64u(c.rawId), publicKey: b64u(pk), alg: c.response.getPublicKeyAlgorithm(), label: navigator.platform || 'passkey' });
    r.ok ? done('Passkey created. You can close this tab.') : out(r.error || 'refused');
  } catch (e) { out('No passkey created: ' + e.message); }
};</script>`,
  );
}

const b64 = (s: string) => Buffer.from(s).toString("base64url");
