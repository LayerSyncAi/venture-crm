import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The WhatsApp sales agent (convex/whatsappAgent.ts): one conversation per
 * person who messages the company number, and every message in and out.
 */
export const whatsappAgentTables = {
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
    propertyId: v.optional(v.id("properties")),
    // Who is replying: Tadiwa, or a person who took over.
    mode: v.union(v.literal("ai"), v.literal("human")),
    handoverReason: v.optional(v.string()),
    handoverSummary: v.optional(v.string()),
    handedOverAt: v.optional(v.number()),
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
    type: v.string(),
    body: v.string(),
    status: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_org", ["orgId"])
    .index("by_conversation", ["conversationId", "createdAt"])
    .index("by_wa_message_id", ["waMessageId"]),
};
