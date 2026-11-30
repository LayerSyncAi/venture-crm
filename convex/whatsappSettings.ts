/**
 * Each agency connects its own WhatsApp number to Tadiwa from Admin >
 * WhatsApp. Secrets (the Meta access token, the app secret and the model
 * provider's API key) are encrypted with NOTIFY_SECRET_KEY before they are
 * stored and never come back to the browser: the page only learns whether
 * each one is saved.
 */
import { ConvexError, v } from "convex/values";
import { action, internalQuery, mutation, query, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireAdmin } from "./helpers";
import { recordAudit } from "./logs";
import { seal, open } from "./lib/secretBox";

export const DEFAULT_AGENT_NAME = "Tadiwa";
// Any OpenAI-compatible chat completions API works; OpenRouter reaches
// most models (Claude, Gemini, GPT, Llama, Mistral...) with one key.
export const DEFAULT_LLM_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Low-cost OpenRouter models whose listings say they support tool calling,
 * offered until the admin saves their own list. Checked November 2026.
 */
export const SUGGESTED_MODELS = [
  { label: "DeepSeek V4.1 Flash", model: "deepseek/deepseek-v4.1-flash" },
  { label: "Kimi K2.6", model: "moonshotai/kimi-k2.6" },
  { label: "Qwen 3.7 Flash", model: "qwen/qwen3.7-flash" },
  { label: "Gemini 2.5 Flash Lite", model: "google/gemini-2.5-flash-lite" },
];
const MAX_MODELS = 12;

export async function settingsForOrg(ctx: QueryCtx, orgId: Id<"organizations">): Promise<Doc<"waSettings"> | null> {
  return await ctx.db
    .query("waSettings")
    .withIndex("by_org", (q) => q.eq("orgId", orgId))
    .unique();
}

export const agentNameOf = (settings: Doc<"waSettings"> | null) => settings?.agentName || DEFAULT_AGENT_NAME;

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the settings page shows. Secrets only as "saved" or not. */
export const get = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireAdmin(ctx);
    const s = await settingsForOrg(ctx, user.orgId);
    const site = process.env.CONVEX_SITE_URL;
    // The latest message that WhatsApp refused, so a broken token or an
    // unverified test phone shows up here instead of only in the logs.
    const recent = await ctx.db
      .query("waMessages")
      .withIndex("by_org", (q) => q.eq("orgId", user.orgId))
      .order("desc")
      .take(30);
    // Only while it's still the latest outcome: a later successful send clears it.
    const lastOut = recent.find((m) => m.direction === "out" && m.status !== "sending");
    const failed = lastOut?.status === "failed" ? lastOut : undefined;
    return {
      enabled: s?.enabled ?? true,
      phoneNumberId: s?.phoneNumberId ?? "",
      agentName: s?.agentName ?? "",
      model: s?.model ?? "",
      models: s?.models ?? SUGGESTED_MODELS,
      llmBaseUrl: s?.llmBaseUrl ?? "",
      defaultAgentUserId: s?.defaultAgentUserId ?? null,
      followUpTemplate: s?.followUpTemplate ?? "",
      followUpLanguage: s?.followUpLanguage ?? "",
      verifyToken: s?.verifyToken ?? null,
      webhookUrl: site ? `${site}/whatsapp/webhook` : null,
      saved: {
        accessToken: !!s?.accessTokenSealed,
        appSecret: !!s?.appSecretSealed,
        llmApiKey: !!s?.llmApiKeySealed,
      },
      connected: !!(s?.accessTokenSealed && s?.appSecretSealed && s?.llmApiKeySealed && s?.phoneNumberId && s?.model),
      // Encrypting needs the deployment's key, set once by LayerSync.
      canStoreSecrets: !!process.env.NOTIFY_SECRET_KEY,
      lastSendError: failed ? { error: failed.error ?? "Send failed", at: failed._creationTime } : null,
      defaults: { agentName: DEFAULT_AGENT_NAME, llmBaseUrl: DEFAULT_LLM_BASE_URL },
    };
  },
});

export const save = mutation({
  args: {
    enabled: v.boolean(),
    phoneNumberId: v.string(),
    agentName: v.string(),
    model: v.string(),
    models: v.array(v.object({ label: v.string(), model: v.string() })),
    llmBaseUrl: v.string(),
    defaultAgentUserId: v.union(v.null(), v.id("users")),
    followUpTemplate: v.string(),
    followUpLanguage: v.string(),
    // Blank keeps the saved value.
    accessToken: v.string(),
    appSecret: v.string(),
    llmApiKey: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await requireAdmin(ctx);
    const phoneNumberId = args.phoneNumberId.trim();
    if (!/^\d{5,}$/.test(phoneNumberId)) {
      throw new ConvexError("The Phone number ID is the long number under WhatsApp > API Setup in Meta, not the phone number itself");
    }
    const taken = await ctx.db
      .query("waSettings")
      .withIndex("by_phone_number_id", (q) => q.eq("phoneNumberId", phoneNumberId))
      .first();
    if (taken && taken.orgId !== user.orgId) throw new ConvexError("That number is already connected to another agency");
    const models = args.models
      .map((m) => ({ label: m.label.trim(), model: m.model.trim() }))
      .filter((m) => m.model)
      .map((m) => ({ ...m, label: m.label || m.model }));
    if (models.length > MAX_MODELS) throw new ConvexError(`Keep at most ${MAX_MODELS} models`);
    if (new Set(models.map((m) => m.model)).size !== models.length) throw new ConvexError("That model is in the list twice");
    const model = args.model.trim();
    if (!model) throw new ConvexError("Pick which model Tadiwa should use");
    if (!models.some((m) => m.model === model)) throw new ConvexError("The active model has to be one from the list");
    const llmBaseUrl = args.llmBaseUrl.trim().replace(/\/+$/, "");
    if (llmBaseUrl && !/^https:\/\/[^\s/]+/.test(llmBaseUrl)) {
      throw new ConvexError("The API address should start with https://");
    }
    if (args.defaultAgentUserId) {
      const agent = await ctx.db.get(args.defaultAgentUserId);
      if (!agent || agent.orgId !== user.orgId) throw new ConvexError("Pick someone from your agency");
    }

    const followUpTemplate = args.followUpTemplate.trim();
    if (followUpTemplate && !/^[a-z0-9_]+$/.test(followUpTemplate)) {
      throw new ConvexError("Template names are lowercase letters, numbers and underscores, as shown in WhatsApp Manager");
    }
    const followUpLanguage = args.followUpLanguage.trim();
    if (followUpLanguage && !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(followUpLanguage)) {
      throw new ConvexError("The template language is a code like en or en_US");
    }

    const secrets = { accessToken: args.accessToken.trim(), appSecret: args.appSecret.trim(), llmApiKey: args.llmApiKey.trim() };
    const key = process.env.NOTIFY_SECRET_KEY;
    if ((secrets.accessToken || secrets.appSecret || secrets.llmApiKey) && !key) {
      throw new ConvexError("This deployment can't store secrets yet: LayerSync needs to set NOTIFY_SECRET_KEY");
    }
    const sealed: Partial<Record<"accessTokenSealed" | "appSecretSealed" | "llmApiKeySealed", string>> = {};
    if (secrets.accessToken) sealed.accessTokenSealed = await seal(secrets.accessToken, key!);
    if (secrets.appSecret) sealed.appSecretSealed = await seal(secrets.appSecret, key!);
    if (secrets.llmApiKey) sealed.llmApiKeySealed = await seal(secrets.llmApiKey, key!);

    const existing = await settingsForOrg(ctx, user.orgId);
    const patch = {
      enabled: args.enabled,
      phoneNumberId,
      agentName: args.agentName.trim() || undefined,
      model,
      models,
      llmBaseUrl: llmBaseUrl || undefined,
      defaultAgentUserId: args.defaultAgentUserId ?? undefined,
      followUpTemplate: followUpTemplate || undefined,
      followUpLanguage: followUpLanguage || undefined,
      ...sealed,
      updatedAt: Date.now(),
    };
    if (existing) await ctx.db.patch(existing._id, patch);
    else await ctx.db.insert("waSettings", { orgId: user.orgId, verifyToken: randomToken(), ...patch });

    const changed = Object.keys(sealed).length ? ", secrets updated" : "";
    await recordAudit(ctx, {
      actorUserId: user._id,
      actorLabel: user.fullName || user.name || user.email,
      action: "whatsapp.settings_update",
      category: "system",
      description: `WhatsApp agent ${args.enabled ? "on" : "off"}, number ${phoneNumberId}, model ${model}${changed}`,
      targetType: "organization",
      targetId: user.orgId,
      orgId: user.orgId,
    });
    return null;
  },
});

// ── For the webhook and the agent (server only) ──────────────────────

export const byVerifyToken = internalQuery({
  args: { verifyToken: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { verifyToken }) => {
    if (!verifyToken) return false;
    const row = await ctx.db
      .query("waSettings")
      .withIndex("by_verify_token", (q) => q.eq("verifyToken", verifyToken))
      .first();
    return !!row;
  },
});

const sealedRow = v.union(
  v.null(),
  v.object({
    orgId: v.id("organizations"),
    enabled: v.boolean(),
    phoneNumberId: v.string(),
    agentName: v.string(),
    model: v.string(),
    llmBaseUrl: v.string(),
    accessTokenSealed: v.optional(v.string()),
    appSecretSealed: v.optional(v.string()),
    llmApiKeySealed: v.optional(v.string()),
  })
);

function toSealedRow(s: Doc<"waSettings"> | null) {
  if (!s) return null;
  return {
    orgId: s.orgId,
    enabled: s.enabled,
    phoneNumberId: s.phoneNumberId,
    agentName: agentNameOf(s),
    model: s.model ?? "",
    llmBaseUrl: s.llmBaseUrl || DEFAULT_LLM_BASE_URL,
    accessTokenSealed: s.accessTokenSealed,
    appSecretSealed: s.appSecretSealed,
    llmApiKeySealed: s.llmApiKeySealed,
  };
}

export const sealedByPhoneNumberId = internalQuery({
  args: { phoneNumberId: v.string() },
  returns: sealedRow,
  handler: async (ctx, { phoneNumberId }) =>
    toSealedRow(
      await ctx.db
        .query("waSettings")
        .withIndex("by_phone_number_id", (q) => q.eq("phoneNumberId", phoneNumberId))
        .first()
    ),
});

export const sealedByOrg = internalQuery({
  args: { orgId: v.id("organizations") },
  returns: sealedRow,
  handler: async (ctx, { orgId }) => toSealedRow(await settingsForOrg(ctx, orgId)),
});

/** Decrypt one saved secret, or undefined when it isn't saved or can't be read. */
export async function unseal(sealed: string | undefined): Promise<string | undefined> {
  const key = process.env.NOTIFY_SECRET_KEY;
  if (!sealed || !key) return undefined;
  try {
    return await open(sealed, key);
  } catch (error) {
    console.error("WhatsApp settings: couldn't decrypt a secret (was NOTIFY_SECRET_KEY changed?)", error);
    return undefined;
  }
}

// ── Check the connection from the settings page ──────────────────────

export const sealedForAdmin = internalQuery({
  args: {},
  returns: sealedRow,
  handler: async (ctx) => toSealedRow(await settingsForOrg(ctx, (await requireAdmin(ctx)).orgId)),
});

type Check = { ok: boolean; detail: string };

async function readError(res: Response): Promise<string> {
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } | string };
  const e = data.error;
  return (typeof e === "string" ? e : e?.message) ?? `HTTP ${res.status}`;
}

/**
 * Try the saved Meta token and model key, so the admin learns which one is
 * wrong (for example an expired temporary token) without reading logs.
 */
export const checkConnection = action({
  args: {},
  returns: v.object({ meta: v.object({ ok: v.boolean(), detail: v.string() }), model: v.object({ ok: v.boolean(), detail: v.string() }) }),
  handler: async (ctx): Promise<{ meta: Check; model: Check }> => {
    const s = await ctx.runQuery(internal.whatsappSettings.sealedForAdmin, {});
    if (!s) {
      const missing = { ok: false, detail: "Save your settings first" };
      return { meta: missing, model: missing };
    }
    const [token, llmKey] = await Promise.all([unseal(s.accessTokenSealed), unseal(s.llmApiKeySealed)]);

    let meta: Check;
    if (!token) meta = { ok: false, detail: "No access token saved" };
    else {
      try {
        const res = await fetch(
          `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || "v23.0"}/${s.phoneNumberId}?fields=display_phone_number,verified_name`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (res.ok) {
          const d = (await res.json()) as { display_phone_number?: string; verified_name?: string };
          meta = { ok: true, detail: `Connected to ${d.verified_name ?? "your number"} ${d.display_phone_number ?? ""}`.trim() };
        } else {
          meta = { ok: false, detail: await readError(res) };
        }
      } catch (error) {
        meta = { ok: false, detail: error instanceof Error ? error.message : "Couldn't reach Meta" };
      }
    }

    let model: Check;
    if (!llmKey) model = { ok: false, detail: "No model API key saved" };
    else {
      const base = s.llmBaseUrl.replace(/\/+$/, "");
      try {
        // OpenRouter has an endpoint that checks the key; elsewhere, listing
        // models needs a valid key on most providers.
        const res = await fetch(/openrouter\.ai/.test(base) ? `${base}/key` : `${base}/models`, {
          headers: { Authorization: `Bearer ${llmKey}` },
        });
        model = res.ok ? { ok: true, detail: `Key works. Active model: ${s.model || "none picked"}` } : { ok: false, detail: await readError(res) };
      } catch (error) {
        model = { ok: false, detail: error instanceof Error ? error.message : "Couldn't reach the model API" };
      }
    }
    return { meta, model };
  },
});
