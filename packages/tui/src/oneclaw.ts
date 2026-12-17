import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { challengeOf, oneClawActionOf, readReceipt, statementOf, verifyOneClawReceipt, type HumanAction, type OneClawProof, type OneClawTrust } from "@1claw/whisper-sdk";
import type { ConfirmView } from "./confirm.js";

/**
 * Human-in-the-loop approvals through 1Claw (https://1claw.co/docs/treasury/approvals). whisper up acts
 * as a 1Claw agent the person registered: it asks for an approval, the person decides in the 1Claw
 * dashboard or mobile app (stepped up with a passkey, TOTP or password at tier 2), and whisper up waits
 * for the decision (GET /v1/approvals/:id/status?wait=30). The request carries the action's challenge;
 * 1Claw signs it into a receipt that every machine on the team checks (see verifyOneClawReceipt).
 *
 * Credentials: ONECLAW_AGENT_API_KEY (and optionally ONECLAW_AGENT_ID, ONECLAW_API_URL), or
 * ~/.whisper/1claw.json {"apiKey", "agentId"?, "baseUrl"?}. They are never passed to coding agents.
 */
export interface OneClawConfig {
  apiKey: string;
  agentId?: string;
  baseUrl: string;
}

export const ONECLAW_ENV = ["ONECLAW_AGENT_API_KEY", "ONECLAW_AGENT_ID", "ONECLAW_API_URL"] as const;

export async function oneClawConfig(env: Record<string, string | undefined>, home: string): Promise<OneClawConfig | undefined> {
  const file = await readFile(join(home, "1claw.json"), "utf8").then((t) => JSON.parse(t) as Partial<OneClawConfig>).catch(() => undefined);
  const apiKey = env.ONECLAW_AGENT_API_KEY ?? file?.apiKey;
  if (!apiKey) return undefined;
  return { apiKey, agentId: env.ONECLAW_AGENT_ID ?? file?.agentId, baseUrl: (env.ONECLAW_API_URL ?? file?.baseUrl ?? "https://api.1claw.co").replace(/\/$/, "") };
}

type Fetch = typeof fetch;

export class OneClaw {
  private token?: { value: string; until: number };
  constructor(
    private cfg: OneClawConfig,
    private o: { fetch?: Fetch; pollMs?: number } = {},
  ) {}

  private get f(): Fetch {
    return this.o.fetch ?? fetch;
  }

  private async auth(): Promise<string> {
    if (this.token && this.token.until > Date.now() + 30_000) return this.token.value;
    const r = await this.f(`${this.cfg.baseUrl}/v1/auth/agent-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ api_key: this.cfg.apiKey, ...(this.cfg.agentId ? { agent_id: this.cfg.agentId } : {}) }),
    });
    if (!r.ok) throw new Error(`1Claw sign-in failed (${r.status}): check ONECLAW_AGENT_API_KEY`);
    const j = (await r.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new Error("1Claw sign-in returned no token");
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 900) * 1000 };
    return j.access_token;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const r = await this.f(`${this.cfg.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.auth()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    const j = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
    if (!r.ok) throw new Error(`1Claw ${method} ${path} failed (${r.status}): ${String(j.detail ?? j.error ?? j.message ?? text).slice(0, 200)}`);
    return j;
  }

  /** Asks the person in 1Claw. Resolves with the proof when they approve; rejects when they deny, cancel or it expires. */
  request(o: { action: HumanAction; view: ConfirmView; repo: string; reason?: string; timeoutMs?: number; trust?: OneClawTrust; strict?: boolean; onWarn?: (msg: string) => void }): { id: Promise<string>; done: Promise<OneClawProof>; cancel: () => Promise<void> } {
    const statement = statementOf(o.action);
    let cancelled = false;
    const id = (async () => {
      const r = await this.call("POST", "/v1/approvals/request", {
        action: oneClawActionOf(o.action),
        target_type: o.action.kind === "stage" ? "pull_request" : "decision",
        target_id: o.action.kind === "stage" ? `${o.repo}#${o.action.number}` : o.action.kind === "decide" ? o.action.decisionId : o.action.credentialId,
        summary: { title: o.view.title, body: o.view.lines.join("\n"), fields: (o.view.fields ?? []).map(([label, value]) => ({ label, value })) },
        payload: { repo: o.repo, whisper_statement: statement, statement_sha256: createHash("sha256").update(statement).digest("hex"), ...o.action },
        challenge: challengeOf(o.action),
        reason: o.reason ?? "A Whisper agent team needs a person's decision",
        declared_risk_tier: 2,
      });
      const approvalId = String(r.id ?? r.approval_id ?? (r.approval as Record<string, unknown> | undefined)?.id ?? "");
      if (!approvalId) throw new Error("1Claw returned no approval id");
      return approvalId;
    })();
    const done = (async (): Promise<OneClawProof> => {
      const approvalId = await id;
      const end = Date.now() + (o.timeoutMs ?? 24 * 3600_000);
      const path = `/v1/approvals/${encodeURIComponent(approvalId)}`;
      let legacy = false; // a 1Claw without /status: poll the approval itself
      while (!cancelled && Date.now() < end) {
        const started = Date.now();
        let raw: Record<string, unknown> | undefined;
        try {
          raw = await this.call("GET", legacy ? path : `${path}/status?wait=30`);
        } catch (e) {
          if (!legacy && /\(404\)/.test((e as Error).message)) legacy = true;
        }
        if (cancelled) break;
        const a = (raw?.approval as Record<string, unknown> | undefined) ?? raw;
        const status = String(a?.status ?? a?.decision ?? "pending").toLowerCase();
        if (status === "approved") {
          const receipt = typeof a?.receipt === "string" ? a.receipt : undefined;
          if (receipt) {
            // Check it here too, so a receipt the team would refuse says why now, not only on the board.
            // strict (the policy doesn't accept the TUI): the board would ignore it, so fail.
            const v = verifyOneClawReceipt(receipt, { approvalId, action: o.action, trust: o.trust });
            if (!v.ok && o.strict) throw new Error(v.reason);
            if (!v.ok) o.onWarn?.(`${v.reason}: other machines count it like a TUI answer`);
          } else if (o.strict) throw new Error("1Claw sent no signed receipt, and the team's policy needs one");
          else o.onWarn?.("1Claw sent no signed receipt: other machines count it like a TUI answer");
          const r = receipt ? readReceipt(receipt) : undefined;
          const decidedAt = r?.decided_at ?? a?.decided_at;
          const decidedBy = r?.decided_by ?? a?.decided_by;
          const riskTier = r?.risk_tier ?? a?.risk_tier;
          return {
            kind: "1claw", approvalId,
            ...(typeof decidedAt === "string" ? { decidedAt } : {}),
            ...(typeof decidedBy === "string" ? { decidedBy } : {}),
            ...(Number.isInteger(riskTier) ? { riskTier: riskTier as number } : {}),
            ...(receipt ? { receipt } : {}),
          };
        }
        if (["rejected", "denied", "cancelled", "canceled", "expired"].includes(status)) throw new Error(`${status} in 1Claw`);
        // Long polls come back when something changes; a quick answer (legacy, an error, wait ignored) waits a bit.
        if (Date.now() - started < 1000) await new Promise((r) => setTimeout(r, this.o.pollMs ?? 3000));
      }
      throw new Error(cancelled ? "cancelled" : "not decided in 1Claw in time");
    })();
    const cancel = async () => {
      cancelled = true;
      const approvalId = await id.catch(() => undefined);
      if (approvalId) await this.call("POST", `/v1/approvals/${encodeURIComponent(approvalId)}/cancel`, { reason: "answered elsewhere" }).catch(() => undefined);
    };
    return { id, done, cancel };
  }
}
