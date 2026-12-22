import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The WhatsApp sales agent (convex/whatsappAgent.ts): one conversation per
 * person who messages the company number, and every message in and out.
 */
export const whatsappAgentTables = {
  // Each agency connects its own WhatsApp number in the app (Admin >
  // WhatsApp). Secrets are encrypted with NOTIFY_SECRET_KEY
  // (convex/lib/secretBox.ts) and never sent back to the browser.
  waSettings: defineTable({
    orgId: v.id("organizations"),
    // Off: messages still become leads and alert the agent, but Tadiwa
    // doesn't reply.
    enabled: v.boolean(),
    // Meta's id for the number. Webhooks carry it, so it says which agency
    // a message is for.
    phoneNumberId: v.string(),
    // Generated here; the admin pastes it into Meta's webhook setup.
    verifyToken: v.string(),
    accessTokenSealed: v.optional(v.string()),
    appSecretSealed: v.optional(v.string()),
    llmApiKeySealed: v.optional(v.string()),
    agentName: v.optional(v.string()),
    // Any model on any OpenAI-compatible chat completions API, e.g.
    // OpenRouter's "anthropic/claude-sonnet-4.5" or "google/gemini-2.5-flash".
    model: v.optional(v.string()),
    // The models the admin keeps to choose from; `model` is the active one.
    models: v.optional(v.array(v.object({ label: v.string(), model: v.string() }))),
    // Default: OpenRouter.
    llmBaseUrl: v.optional(v.string()),
    // Who gets leads when the listing has no agent (default: first admin).
    defaultAgentUserId: v.optional(v.id("users")),
    // An approved message template (WhatsApp Manager > Message templates)
    // the team can send after the 24-hour window closes. Its body may have
    // one variable, {{1}}, filled with the lead's first name.
    followUpTemplate: v.optional(v.string()),
    followUpLanguage: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_org", ["orgId"])
    .index("by_phone_number_id", ["phoneNumberId"])
    .index("by_verify_token", ["verifyToken"]),

  waConversations: defineTable({
    orgId: v.id("organizations"),
    // The sender's number as digits ("263771234567"). Meta may leave it out
    // for people who use a WhatsApp username, so userId is kept as well.
    waId: v.optional(v.string()),
    // Meta's business-scoped user id.
    waUserId: v.optional(v.string()),
    profileName: v.optional(v.string()),
    leadId: v.optional(v.id("leads")),
    // The portal listing the first message pointed at, and the matching
    // property when it was imported from Property Book.
    listingUrl: v.optional(v.string()),
    listingRef: v.optional(v.string()),
    // What the portal's ready-made enquiry message said, in one line, and
    // whether it is a rental or a sale.
    listingSummary: v.optional(v.string()),
    listingInterest: v.optional(v.union(v.literal("rent"), v.literal("buy"))),
    propertyId: v.optional(v.id("properties")),
    // Who is replying: Tadiwa, or a person who took over.
    mode: v.union(v.literal("ai"), v.literal("human")),
    handoverReason: v.optional(v.string()),
    handoverSummary: v.optional(v.string()),
    handedOverAt: v.optional(v.number()),
    // The last handover, kept when Tadiwa picks the chat back up because no
    // team member is in it, so it knows the lead is waiting on an agent.
    earlierHandover: v.optional(
      v.object({ reason: v.string(), summary: v.optional(v.string()), at: v.number(), staffReplied: v.boolean() })
    ),
    // Listings the lead asked about before the current one, one line each.
    earlierListings: v.optional(v.array(v.string())),
    // The agent the lead belongs to, alerted on handover.
    assignedUserId: v.optional(v.id("users")),
    lastInboundAt: v.optional(v.number()),
    lastStaffReplyAt: v.optional(v.number()),
    // When the lead last got the "your agent will be in touch" holding reply
    // while a person had the chat, so it isn't sent on every message.
    lastHoldingReplyAt: v.optional(v.number()),
    // What Tadiwa has learned so far (see lib/whatsappAgent.ts Qualification).
    qualification: v.optional(
      v.object({
        name: v.optional(v.string()),
        segment: v.optional(v.string()),
        budget: v.optional(v.string()),
        timing: v.optional(v.string()),
        use: v.optional(v.string()),
        size: v.optional(v.string()),
        areas: v.optional(v.string()),
        needs: v.optional(v.string()),
        goodFit: v.optional(v.boolean()),
      })
    ),
    lastMessageAt: v.number(),
    aiReplies: v.number(),
    createdAt: v.number(),
  })
    .index("by_wa_id", ["waId"])
    .index("by_wa_user_id", ["waUserId"])
    .index("by_lead", ["leadId"])
    .index("by_org", ["orgId"])
    .index("by_org_last_message", ["orgId", "lastMessageAt"]),

  waMessages: defineTable({
    orgId: v.id("organizations"),
    conversationId: v.id("waConversations"),
    direction: v.union(v.literal("in"), v.literal("out")),
    sender: v.union(v.literal("lead"), v.literal("ai"), v.literal("staff")),
    staffUserId: v.optional(v.id("users")),
    // Meta's message id: dedupes repeat webhook deliveries and matches
    // delivery statuses to what we sent.
    waMessageId: v.optional(v.string()),
    // "text", or for what we send: "choices" (tap-to-answer options),
    // "card" (listing photo and link) or "template".
    type: v.string(),
    body: v.string(),
    choices: v.optional(v.array(v.string())),
    mediaUrl: v.optional(v.string()),
    linkUrl: v.optional(v.string()),
    template: v.optional(v.object({ name: v.string(), language: v.string(), params: v.array(v.string()) })),
    status: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_org", ["orgId"])
    .index("by_conversation", ["conversationId", "createdAt"])
    .index("by_wa_message_id", ["waMessageId"]),
};
