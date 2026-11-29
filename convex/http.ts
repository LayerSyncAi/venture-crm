import { httpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { auth } from "./auth";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { handleWebhook } from "./whatsappAgent";
import { unseal } from "./whatsappSettings";
import { parseWebhook, verifyMetaSignature } from "./lib/whatsappAgent";

const http = httpRouter();

auth.addHttpRoutes(http);

/*
 * Public "Get in touch" endpoint for layersyncai.com (and any other LayerSync
 * marketing site). The browser posts { name, phone, site, interest, page, cta }
 * and then opens WhatsApp; see convex/websiteEnquiries.ts.
 *
 * The form is public, so any origin may post. Sites send the body as
 * text/plain so the browser skips the CORS preflight and a keepalive request
 * survives the tab switching to WhatsApp.
 */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

http.route({
  path: "/website-enquiry",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
});

http.route({
  path: "/website-enquiry",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const text = await request.text();
    if (text.length > 4000) return json(413, { ok: false, error: "Too large" });

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return json(400, { ok: false, error: "Send JSON" });
    }

    const site = str(body.site) === "syncestate" ? "syncestate" : "layersync";
    try {
      await ctx.runMutation(internal.websiteEnquiries.record, {
        name: str(body.name) ?? "",
        phone: str(body.phone) ?? "",
        site,
        interest: str(body.interest),
        page: str(body.page),
        cta: str(body.cta),
      });
    } catch (error) {
      const message = error instanceof ConvexError ? String(error.data) : "Could not save";
      const status = /rate limit/i.test(error instanceof Error ? error.message : "") ? 429 : 400;
      return json(status, { ok: false, error: message });
    }
    return json(200, { ok: true });
  }),
});

/*
 * WhatsApp Cloud API webhook for the sales agent (convex/whatsappAgent.ts).
 * Each agency connects its number in Admin > WhatsApp, which shows the
 * callback URL (https://<deployment>.convex.site/whatsapp/webhook) and the
 * verify token to paste into Meta.
 */
http.route({
  path: "/whatsapp/webhook",
  method: "GET",
  // Meta's one-time handshake when the webhook is configured.
  handler: httpAction(async (ctx, request) => {
    const params = new URL(request.url).searchParams;
    const known = await ctx.runQuery(internal.whatsappSettings.byVerifyToken, {
      verifyToken: params.get("hub.verify_token") ?? "",
    });
    if (known && params.get("hub.mode") === "subscribe") {
      return new Response(params.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("Forbidden", { status: 403 });
  }),
});

http.route({
  path: "/whatsapp/webhook",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const raw = await request.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }
    // The phone number id says which agency this is for; that agency's app
    // secret then proves the request really came from Meta.
    const parsed = parseWebhook(payload);
    const settings = parsed.phoneNumberId
      ? await ctx.runQuery(internal.whatsappSettings.sealedByPhoneNumberId, { phoneNumberId: parsed.phoneNumberId })
      : null;
    if (!settings) {
      console.warn("WhatsApp webhook for a number no agency has connected", parsed.phoneNumberId);
      return new Response("OK", { status: 200 });
    }
    const appSecret = await unseal(settings.appSecretSealed);
    const valid = await verifyMetaSignature(raw, request.headers.get("x-hub-signature-256"), appSecret ?? "");
    if (!valid) return new Response("Invalid signature", { status: 401 });

    try {
      await handleWebhook(ctx, settings.orgId, parsed);
    } catch (error) {
      // Answer 200 anyway: Meta would keep redelivering a message that fails
      // the same way every time. The error is in the Convex logs.
      console.error("WhatsApp webhook failed", error);
    }
    return new Response("OK", { status: 200 });
  }),
});

export default http;
