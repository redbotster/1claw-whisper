// One computer per machine slot. A team.yml machine ("laptop") is a slot that one computer fills;
// two computers filling it at once each make their own keys for the same agents, and on the lead's
// slot each opens its own board, so the work is done twice. A new computer isn't on the board yet,
// so it can't ask there. Instead every `whisp up` says which slot it runs on a topic derived from
// the board key (like an invite code's rendezvous topic), sealed with a key derived the same way,
// and a starting one asks who is there before it pairs or opens the board.
//
// Anyone who can read the repo (and so knows owner/name and board:) can read and send these, so this
// is a guard against mistakes, not a security boundary: `whisp up --force` starts anyway.
import { boxOpen, boxSeal, fromUtf8, randomBytes, toHex, utf8, type Transport, type Unsubscribe } from "@1claw/whisper-core";
import { hkdfSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const AAD = utf8("whisper/slot/v1");

export interface SlotBeacon {
  v: 1;
  /** here: running this slot; who: asking who is running; gone: stopped cleanly. */
  t: "here" | "who" | "gone";
  slot: string;
  /** This computer (a random id kept in ~/.whisper), so a restart isn't taken for another computer. */
  computer: string;
  /** This process. */
  instance: string;
  /** The computer's hostname, to say which one is running it. */
  host: string;
  /** Agent name → Whisper id, for the agents this computer runs. */
  agents?: Record<string, string>;
  at: number;
}

export interface SlotClash {
  slot: string;
  host: string;
  /** When it was last heard from. */
  at: number;
  /** It answered just now (it's running), rather than being seen in recent history. */
  live: boolean;
  sameComputer: boolean;
}

export function slotChannel(boardKey: string) {
  const k = new Uint8Array(hkdfSync("sha256", utf8(boardKey.toLowerCase()), utf8("whisper/slot/v1"), utf8("beacon"), 64));
  return { topic: `slot-${toHex(k.slice(0, 12))}`, key: k.slice(32, 64) };
}

export function sealBeacon(key: Uint8Array, b: SlotBeacon): Uint8Array {
  return boxSeal(key, utf8(JSON.stringify(b)), AAD);
}

export function openBeacon(key: Uint8Array, payload: Uint8Array): SlotBeacon | undefined {
  try {
    const b = JSON.parse(fromUtf8(boxOpen(key, payload, AAD))) as SlotBeacon;
    const ok = b.v === 1 && ["here", "who", "gone"].includes(b.t) && typeof b.slot === "string" && typeof b.computer === "string" && typeof b.instance === "string" && typeof b.at === "number";
    return ok ? { ...b, host: typeof b.host === "string" ? b.host.slice(0, 64) : "?" } : undefined;
  } catch {
    return undefined;
  }
}

/** This computer's id, made once and kept in WHISPER_HOME. */
export async function computerId(home: string): Promise<string> {
  const f = join(home, "computer-id");
  const have = (await readFile(f, "utf8").catch(() => "")).trim();
  if (/^[0-9a-f]{32}$/.test(have)) return have;
  const id = toHex(randomBytes(16));
  await mkdir(home, { recursive: true });
  await writeFile(f, `${id}\n`, { mode: 0o600 });
  return id;
}

export interface SlotGuardOptions {
  boardKey: string;
  slot: string;
  computer: string;
  host: string;
  /** How often a running one says it's here. Default 60 s. */
  intervalMs?: number;
  /** Another computer (or a second process here) runs this slot. Called once per other instance. */
  onClash?: (c: SlotClash) => void;
  now?: () => number;
}

/**
 * Asks who runs this slot, then keeps saying this one does. `begin()` starts listening and asks;
 * `clash()` (after a wait) says whether another one answered or was heard recently.
 */
export class SlotGuard {
  readonly instance = toHex(randomBytes(8));
  private readonly ch: { topic: string; key: Uint8Array };
  private unsub?: Unsubscribe;
  private timer?: NodeJS.Timeout;
  private agents?: Record<string, string>;
  private began = 0;
  private lastReply = 0;
  private running = false;
  /** Latest beacon per other instance. */
  private readonly seen = new Map<string, SlotBeacon & { live: boolean }>();
  private readonly gone = new Set<string>();
  private readonly reported = new Set<string>();

  constructor(
    private readonly transport: Transport,
    private readonly o: SlotGuardOptions,
  ) {
    this.ch = slotChannel(o.boardKey);
  }

  private get now() {
    return (this.o.now ?? Date.now)();
  }

  private get interval() {
    return this.o.intervalMs ?? 60_000;
  }

  private beacon(t: SlotBeacon["t"]): SlotBeacon {
    return { v: 1, t, slot: this.o.slot, computer: this.o.computer, instance: this.instance, host: this.o.host, ...(this.agents ? { agents: this.agents } : {}), at: this.now };
  }

  private async send(t: SlotBeacon["t"]) {
    await this.transport.publish(this.ch.topic, sealBeacon(this.ch.key, this.beacon(t))).catch(() => {});
  }

  private onBeacon(b: SlotBeacon, historical: boolean) {
    if (b.instance === this.instance) return;
    if (b.t === "who") {
      // Answer, at most every 2 s, once we're running (a starting one only asks).
      if (this.running && this.now - this.lastReply > 2000) {
        this.lastReply = this.now;
        void this.send("here");
      }
      return;
    }
    if (b.slot !== this.o.slot) return;
    if (b.t === "gone") {
      this.gone.add(b.instance);
      this.seen.delete(b.instance);
      return;
    }
    if (this.gone.has(b.instance)) return;
    const prev = this.seen.get(b.instance);
    if (prev && prev.at > b.at) return;
    const live = !historical; // delivered live: it's running now (no clock comparison, so skew doesn't matter)
    this.seen.set(b.instance, { ...b, live: live || !!prev?.live });
    if (this.running && live && !this.reported.has(b.instance)) {
      this.reported.add(b.instance);
      this.o.onClash?.(this.toClash(b, true));
    }
  }

  private toClash(b: SlotBeacon, live: boolean): SlotClash {
    return { slot: b.slot, host: b.host, at: b.at, live, sameComputer: b.computer === this.o.computer };
  }

  /** Starts listening, looks at recent history and asks who's there. */
  async begin(): Promise<void> {
    this.began = this.now;
    this.unsub = await this.transport.subscribe(this.ch.topic, (env) => {
      const b = openBeacon(this.ch.key, env.payload);
      if (b) this.onBeacon(b, !!env.historical);
    });
    if (this.transport.history) {
      const since = new Date(this.began - 3 * this.interval);
      await this.transport
        .history(this.ch.topic, { since }, (env) => {
          const b = openBeacon(this.ch.key, env.payload);
          if (b) this.onBeacon(b, true);
        })
        .catch(() => {});
    }
    await this.send("who");
  }

  /**
   * Another one running this slot: one that answered since begin(), or one on another computer heard
   * within the last 2.5 intervals that didn't say it stopped. A restart on this computer leaves its
   * own old beacons behind, so those only count when they answer.
   */
  clash(): SlotClash | undefined {
    const recent = this.now - 2.5 * this.interval;
    let best: SlotClash | undefined;
    for (const b of this.seen.values()) {
      if (this.gone.has(b.instance)) continue;
      const counts = b.live || (b.computer !== this.o.computer && b.at >= recent);
      if (!counts) continue;
      const c = this.toClash(b, b.live);
      if (!best || (c.live && !best.live) || (c.live === best.live && c.at > best.at)) best = c;
    }
    return best;
  }

  /** From now on, says this one runs the slot (and answers who's there), and reports newcomers. */
  async run(agents?: Record<string, string>): Promise<void> {
    this.agents = agents;
    this.running = true;
    for (const b of this.seen.values()) if (b.live) this.reported.add(b.instance); // already decided at startup
    await this.send("here");
    this.timer = setInterval(() => void this.send("here"), this.interval);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    if (this.running) await this.send("gone");
    this.running = false;
    await this.unsub?.().catch(() => {});
    this.unsub = undefined;
  }
}

/** Says why this computer shouldn't start, and how to go ahead anyway. */
export function clashMessage(c: SlotClash, machines: string[]): { message: string; fix: string } {
  const ago = Math.max(0, Math.round((Date.now() - c.at) / 1000));
  const where = c.sameComputer ? "another whisp up on this computer" : `another computer (${c.host})`;
  const when = c.live ? "is running" : `was running ${ago < 90 ? `${ago} s` : `${Math.round(ago / 60)} min`} ago`;
  const others = machines.filter((m) => m !== c.slot);
  return {
    message: `${where} ${when} the "${c.slot}" machine on this board. Two computers in one slot each make their own keys for its agents, and do the same work twice.`,
    fix: [
      c.sameComputer ? "use the whisp up that's already open" : `stop it there (/quit), then whisp up again here`,
      others.length ? `or, if this computer is a different one, whisp up --machine <${others.join("|")}>` : undefined,
      "or add a machine for it in team.yml",
      "or whisp up --force to start anyway",
    ]
      .filter(Boolean)
      .join("; "),
  };
}

/**
 * Which slot a hostname points at. An exact match (ignoring case and a .local or other domain) wins;
 * otherwise the slot names inside the hostname, leaving out any that is part of a longer one that
 * also matches ("laptop" inside "laptop2"). More than one left, or none: ask.
 */
export function guessMachine(hostname: string, machines: string[]): { machine?: string; candidates: string[] } {
  const h = hostname.toLowerCase();
  const short = h.split(".")[0]!;
  const exact = machines.find((m) => m.toLowerCase() === short || m.toLowerCase() === h);
  if (exact) return { machine: exact, candidates: [exact] };
  const hits = machines.filter((m) => short.includes(m.toLowerCase()));
  const kept = hits.filter((m) => !hits.some((o) => o !== m && o.toLowerCase().includes(m.toLowerCase())));
  if (kept.length === 1) return { machine: kept[0], candidates: kept };
  if (!hits.length && machines.length === 1) return { machine: machines[0], candidates: machines };
  return { candidates: kept };
}
