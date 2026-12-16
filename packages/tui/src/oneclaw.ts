import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { statementOf, type HumanAction, type OneClawProof } from "@1claw/whisper-sdk";
import type { ConfirmView } from "./confirm.js";

/**
 * Human-in-the-loop approvals through 1Claw (https://1claw.co/docs/treasury/approvals). whisper up acts
 * as a 1Claw agent the person registered: it asks for an approval, the person decides in the 1Claw
 * dashboard or mobile app (Face ID for tier 2), and whisper up polls for the decision.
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
  request(o: { action: HumanAction; view: ConfirmView; repo: string; reason?: string; timeoutMs?: number }): { id: Promise<string>; done: Promise<OneClawProof>; cancel: () => Promise<void> } {
    const statement = statementOf(o.action);
    let cancelled = false;
    const id = (async () => {
      const r = await this.call("POST", "/v1/approvals/request", {
        action: o.action.kind === "decide" ? "whisper.decide" : o.action.kind === "stage" ? "whisper.approve" : "whisper.passkey_add",
        target_type: o.action.kind === "stage" ? "pull_request" : "decision",
        target_id: o.action.kind === "stage" ? `${o.repo}#${o.action.number}` : o.action.kind === "decide" ? o.action.decisionId : o.action.credentialId,
        summary: { title: o.view.title, body: o.view.lines.join("\n"), fields: (o.view.fields ?? []).map(([label, value]) => ({ label, value })) },
        payload: { repo: o.repo, whisper_statement: statement, statement_sha256: createHash("sha256").update(statement).digest("hex"), ...o.action },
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
      while (!cancelled && Date.now() < end) {
        const raw = await this.call("GET", `/v1/approvals/${encodeURIComponent(approvalId)}`).catch(() => undefined);
        const a = (raw?.approval as Record<string, unknown> | undefined) ?? raw;
        const status = String(a?.status ?? a?.decision ?? "pending").toLowerCase();
        if (status === "approved") {
          return {
            kind: "1claw", approvalId,
            ...(typeof a?.decided_at === "string" ? { decidedAt: a.decided_at } : {}),
            ...(typeof a?.decided_by === "string" ? { decidedBy: a.decided_by } : {}),
            ...(Number.isInteger(a?.risk_tier) ? { riskTier: a!.risk_tier as number } : {}),
          };
        }
        if (["rejected", "denied", "cancelled", "canceled", "expired"].includes(status)) throw new Error(`${status} in 1Claw`);
        await new Promise((r) => setTimeout(r, this.o.pollMs ?? 3000));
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
