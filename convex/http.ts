import { httpRouter } from "convex/server";
import { ConvexError } from "convex/values";
import { auth } from "./auth";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { handleWebhook } from "./whatsappAgent";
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
 * Set the app's callback URL to https://<deployment>.convex.site/whatsapp/webhook
 * and its verify token to WHATSAPP_VERIFY_TOKEN.
 */
http.route({
  path: "/whatsapp/webhook",
  method: "GET",
  // Meta's one-time handshake when the webhook is configured.
  handler: httpAction(async (_ctx, request) => {
    const params = new URL(request.url).searchParams;
    const expected = process.env.WHATSAPP_VERIFY_TOKEN;
    if (expected && params.get("hub.mode") === "subscribe" && params.get("hub.verify_token") === expected) {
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
    const valid = await verifyMetaSignature(
      raw,
      request.headers.get("x-hub-signature-256"),
      process.env.WHATSAPP_APP_SECRET ?? ""
    );
    if (!valid) return new Response("Invalid signature", { status: 401 });

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }
    try {
      await handleWebhook(ctx, parseWebhook(payload));
    } catch (error) {
      // Answer 200 anyway: Meta would keep redelivering a message that fails
      // the same way every time. The error is in the Convex logs.
      console.error("WhatsApp webhook failed", error);
    }
    return new Response("OK", { status: 200 });
  }),
});

export default http;
