/**
 * Tadiwa, the WhatsApp sales agent.
 *
 * Meta's WhatsApp Cloud API posts every message sent to the company number
 * to /whatsapp/webhook (convex/http.ts). For each one we:
 *   1. store it and make sure the person is a lead in the CRM (source
 *      WhatsApp), linked to the portal listing they came from;
 *   2. let Tadiwa reply: whichever model the agency chose, through any
 *      OpenAI-compatible chat completions API (OpenRouter by default), with
 *      two tools, save_lead_details and hand_over;
 *   3. on handover, stop the AI for that chat and alert the lead's agent
 *      with a summary. Staff reply from the WhatsApp tab on the lead page.
 *
 * Each agency connects its own number in Admin > WhatsApp
 * (convex/whatsappSettings.ts): the Meta access token, app secret and
 * model API key are stored encrypted, with the model and API address. Webhooks are matched to the agency
 * by the phone number id Meta sends with every message.
 *
 * Deployment environment (set once by LayerSync):
 *   NOTIFY_SECRET_KEY        encrypts the agencies' secrets (required)
 *   WHATSAPP_GRAPH_VERSION   default v23.0
 */
import { ConvexError, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { findByPhone } from "./whatsapp";
import { agentNameOf, settingsForOrg, unseal } from "./whatsappSettings";
import { computeAndStoreScore } from "./leadScoring";
import { requireModuleUser } from "./lib/moduleAccess";
import { notifyUsers, orgAdminIds } from "./lib/notify";
import { pickOpenLead } from "./lib/whatsappLeads";
import {
  AGENT_TOOLS,
  HANDOVER_LABELS,
  cleanChoices,
  enquirySummary,
  outboundPayload,
  parseEnquiry,
  HANDOVER_REASONS,
  HUMAN_QUIET_MS,
  RETURN_GAP_MS,
  STAFF_ACTIVE_MS,
  lastStaffActivity,
  returningAfter,
  whoAnswers,
  firstNameFrom,
  findListingLink,
  mergeNotes,
  needsPersonForType,
  parseBudget,
  qualificationText,
  systemPrompt,
  windowOpen,
  SERVICE_WINDOW_MS,
  type HandoverReason,
  type InboundMessage,
  type OutboundMessage,
  type Qualification,
  type StatusUpdate,
} from "./lib/whatsappAgent";

const HISTORY_MESSAGES = 30;
const MAX_AI_REPLIES = 40;
// How long an earlier handover stays in what Tadiwa is told.
const EARLIER_HANDOVER_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TOOL_ROUNDS = 5;
const EMPTY_REPLY_NUDGE =
  "Your last answer was empty. Write your reply to the lead now: one or two short sentences.";
// Wait this long before replying, so a lead who sends three quick messages
// gets one answer to all of them.
const REPLY_DELAY_MS = 2500;
const MAX_STAFF_REPLY = 2000;

const firstName = (name?: string) => (name ?? "").trim().split(/\s+/)[0] || undefined;

function userName(user: Doc<"users"> | null | undefined): string | undefined {
  return user?.fullName || user?.name || undefined;
}

// ── Finding the organisation and the people ──────────────────────────

/** Who gets a lead when the listing has no agent. */
async function defaultAgentId(ctx: MutationCtx, orgId: Id<"organizations">): Promise<Id<"users"> | null> {
  const chosen = (await settingsForOrg(ctx, orgId))?.defaultAgentUserId;
  if (chosen) {
    const user = await ctx.db.get(chosen);
    if (user && user.orgId === orgId && user.isActive) return user._id;
  }
  return (await orgAdminIds(ctx, orgId))[0] ?? null;
}

async function findConversation(
  ctx: QueryCtx,
  orgId: Id<"organizations">,
  waId?: string,
  waUserId?: string
): Promise<Doc<"waConversations"> | null> {
  if (waId) {
    const rows = await ctx.db
      .query("waConversations")
      .withIndex("by_wa_id", (q) => q.eq("waId", waId))
      .take(10);
    const row = rows.find((r) => r.orgId === orgId);
    if (row) return row;
  }
  if (waUserId) {
    const rows = await ctx.db
      .query("waConversations")
      .withIndex("by_wa_user_id", (q) => q.eq("waUserId", waUserId))
      .take(10);
    const row = rows.find((r) => r.orgId === orgId);
    if (row) return row;
  }
  return null;
}

// ── The lead ─────────────────────────────────────────────────────────

const PLACEHOLDER_NAME = "WhatsApp enquiry";

/**
 * Every chat is a lead from the first message, so Venture Management owns
 * the contact whatever happens next. Reuses the person's open lead when they
 * already have one.
 */
async function ensureLead(ctx: MutationCtx, conv: Doc<"waConversations">): Promise<Doc<"leads"> | null> {
  if (conv.leadId) {
    const lead = await ctx.db.get(conv.leadId);
    if (lead && !lead.isArchived && !lead.closedAt) return lead;
  }

  const owner = conv.assignedUserId ?? (await defaultAgentId(ctx, conv.orgId));
  if (!owner) {
    console.error("WhatsApp agent: the organisation has no active admin to own new leads");
    return null;
  }

  let contact: Doc<"contacts"> | undefined;
  if (conv.waId) {
    const found = await findByPhone(ctx, conv.orgId, conv.waId);
    const open = pickOpenLead(found.leads, owner);
    if (open) return open;
    contact = found.contacts[0];
  }

  const stages = await ctx.db
    .query("pipelineStages")
    .withIndex("by_org", (q) => q.eq("orgId", conv.orgId))
    .take(50);
  stages.sort((a, b) => a.order - b.order);
  const stage = stages.find((s) => !s.isTerminal);
  if (!stage) {
    console.error("WhatsApp agent: no pipeline stages configured");
    return null;
  }

  const now = Date.now();
  const name = conv.profileName || PLACEHOLDER_NAME;
  const interestType = conv.listingInterest ?? "rent";
  const phone = conv.waId ? `+${conv.waId}` : undefined;

  if (contact) {
    await ctx.db.patch(contact._id, {
      isBuyerTenant: true,
      ownerUserIds: contact.ownerUserIds.includes(owner) ? contact.ownerUserIds : [...contact.ownerUserIds, owner],
      updatedAt: now,
    });
  } else {
    const contactId = await ctx.db.insert("contacts", {
      name,
      phone,
      normalizedPhone: conv.waId,
      interestType,
      isBuyerTenant: true,
      ownerUserIds: [owner],
      createdByUserId: owner,
      orgId: conv.orgId,
      createdAt: now,
      updatedAt: now,
    });
    contact = (await ctx.db.get(contactId))!;
  }

  const leadId = await ctx.db.insert("leads", {
    contactId: contact._id,
    fullName: contact.name || name,
    phone: contact.phone ?? phone,
    normalizedPhone: contact.normalizedPhone ?? conv.waId,
    email: contact.email,
    source: "whatsapp",
    interestType,
    // Tadiwa confirms it while qualifying; until then an agent should check.
    interestNeedsReview: conv.listingInterest ? undefined : true,
    preferredAreas: [],
    notes: mergeNotes(
      "",
      qualificationText({}, conv.listingUrl, conv.listingSummary, conv.earlierListings) || "New WhatsApp enquiry"
    ),
    stageId: stage._id,
    ownerUserId: owner,
    orgId: conv.orgId,
    createdAt: now,
    updatedAt: now,
  });

  if (conv.propertyId) {
    await ctx.db.insert("leadPropertyMatches", {
      leadId,
      propertyId: conv.propertyId,
      matchType: "requested",
      createdByUserId: owner,
      orgId: conv.orgId,
      createdAt: now,
    });
  }
  await computeAndStoreScore(ctx, leadId, conv.orgId);
  return await ctx.db.get(leadId);
}

// ── Inbound messages ─────────────────────────────────────────────────

/**
 * The portal listing a message points at (from its link or the portal's
 * ready-made enquiry text), and our matching property.
 */
async function listingFrom(ctx: MutationCtx, orgId: Id<"organizations">, text: string) {
  const enquiry = parseEnquiry(text);
  const link = findListingLink(text);
  let propertyId: Id<"properties"> | undefined;
  let assignedUserId: Id<"users"> | undefined;
  for (const ref of enquiry?.refs ?? (link?.ref ? [link.ref] : [])) {
    const property = await ctx.db
      .query("properties")
      .withIndex("by_pb_ref", (q) => q.eq("orgId", orgId).eq("pbRefCode", ref))
      .first();
    if (property) {
      propertyId = property._id;
      assignedUserId = property.ownerUserIds?.[0];
      break;
    }
  }
  const found = enquiry || link;
  return {
    listing: found
      ? {
          listingUrl: enquiry?.url ?? link?.url,
          listingRef: enquiry?.refs[0] ?? link?.ref,
          listingSummary: enquiry ? enquirySummary(enquiry) : undefined,
          listingInterest: enquiry?.interestType ?? link?.interestType,
        }
      : null,
    propertyId,
    assignedUserId,
  };
}

/** Store an inbound message, keep the lead up to date and decide who replies. */
export const receiveMessage = internalMutation({
  args: {
    // The agency whose number the message was sent to.
    orgId: v.id("organizations"),
    waMessageId: v.string(),
    waId: v.optional(v.string()),
    userId: v.optional(v.string()),
    profileName: v.optional(v.string()),
    type: v.string(),
    text: v.string(),
    timestamp: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Meta redelivers webhooks; each message is handled once.
    const seen = await ctx.db
      .query("waMessages")
      .withIndex("by_wa_message_id", (q) => q.eq("waMessageId", args.waMessageId))
      .first();
    if (seen) return null;
    // Reactions, "unsupported" and system events carry nothing to answer.
    if (!args.text && !needsPersonForType(args.type)) return null;

    const org = await ctx.db.get(args.orgId);
    if (!org) return null;
    const settings = await settingsForOrg(ctx, org._id);

    const now = Date.now();
    let conv = await findConversation(ctx, org._id, args.waId, args.userId);
    if (!conv) {
      const { listing, propertyId, assignedUserId } = await listingFrom(ctx, org._id, args.text);
      const id = await ctx.db.insert("waConversations", {
        orgId: org._id,
        waId: args.waId,
        waUserId: args.userId,
        profileName: args.profileName,
        ...listing,
        propertyId,
        assignedUserId,
        mode: "ai",
        lastMessageAt: now,
        aiReplies: 0,
        createdAt: now,
      });
      conv = (await ctx.db.get(id))!;
    } else if (args.text) {
      // They may share the link after the first message, or come back later
      // about a different listing: the newest one is what they want now.
      const { listing, propertyId, assignedUserId } = await listingFrom(ctx, org._id, args.text);
      const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
      const isNew =
        listing &&
        !same(listing.listingUrl, conv.listingUrl) &&
        !same(listing.listingRef, conv.listingRef) &&
        !(listing.listingSummary && listing.listingSummary === conv.listingSummary);
      if (listing && isNew) {
        const hadListing = conv.listingSummary ?? conv.listingRef ?? conv.listingUrl;
        await ctx.db.patch(conv._id, {
          listingUrl: listing.listingUrl,
          listingRef: listing.listingRef,
          listingSummary: listing.listingSummary,
          listingInterest: listing.listingInterest,
          propertyId,
          assignedUserId: conv.assignedUserId ?? assignedUserId,
          earlierListings: hadListing ? [hadListing, ...(conv.earlierListings ?? [])].slice(0, 5) : conv.earlierListings,
        });
        const by = conv.assignedUserId ?? assignedUserId ?? (await defaultAgentId(ctx, org._id));
        if (conv.leadId && propertyId && by) {
          await ctx.db.insert("leadPropertyMatches", {
            leadId: conv.leadId,
            propertyId,
            matchType: "requested",
            createdByUserId: by,
            orgId: org._id,
            createdAt: now,
          });
        }
        conv = (await ctx.db.get(conv._id))!;
      }
    }

    await ctx.db.insert("waMessages", {
      orgId: conv.orgId,
      conversationId: conv._id,
      direction: "in",
      sender: "lead",
      waMessageId: args.waMessageId,
      type: args.type,
      body: args.text,
      createdAt: now,
    });

    const lead = await ensureLead(ctx, conv);
    // Meta can redeliver late, so the window runs from when the lead wrote.
    const sentAt = Math.min(args.timestamp, now);
    const previousInboundAt = conv.lastInboundAt;
    const lastInboundAt = Math.max(conv.lastInboundAt ?? 0, sentAt);
    await ctx.db.patch(conv._id, {
      leadId: lead?._id ?? conv.leadId,
      // Alerts go to whoever owns the lead, so the link opens for them.
      assignedUserId: lead?.ownerUserId ?? conv.assignedUserId,
      profileName: args.profileName ?? conv.profileName,
      waId: conv.waId ?? args.waId,
      waUserId: conv.waUserId ?? args.userId,
      lastInboundAt,
      lastMessageAt: now,
    });
    if (lead) {
      await ctx.db.patch(lead._id, { lastActivityAt: now, updatedAt: now });
    }
    conv = (await ctx.db.get(conv._id))!;

    // Too old to answer freely (a very late redelivery).
    if (!windowOpen(sentAt, now)) return null;

    // Back after a long quiet spell: a fresh start, so the per-chat reply
    // limit doesn't hand a returning lead straight to a person.
    if (previousInboundAt && sentAt - previousInboundAt > RETURN_GAP_MS && conv.aiReplies > 0) {
      await ctx.db.patch(conv._id, { aiReplies: 0 });
      conv = (await ctx.db.get(conv._id))!;
    }

    const preview = args.text || `(${args.type})`;
    // The agency switched Tadiwa off: the agent replies themselves.
    if (!settings?.enabled) {
      await whileWithPerson(ctx, conv, preview);
      return null;
    }

    if (conv.mode === "human") {
      // A team member is talking to the lead: Tadiwa stays out of it.
      if (whoAnswers(conv, now) === "person" || conv.aiReplies >= MAX_AI_REPLIES) {
        await whileWithPerson(ctx, conv, preview);
        return null;
      }
      // Handed over, but nobody from the team is in the chat (no reply yet,
      // or none for a while). Rather than leave the lead in silence, Tadiwa
      // answers, knowing an agent is meant to follow up. The agent is still
      // told, and anything they write takes the chat over again.
      await ctx.db.patch(conv._id, {
        mode: "ai",
        earlierHandover: {
          reason: conv.handoverReason ?? "unsure",
          summary: conv.handoverSummary,
          at: conv.handedOverAt ?? now,
          staffReplied: !!conv.lastStaffReplyAt && conv.lastStaffReplyAt >= (conv.handedOverAt ?? 0),
        },
        handoverReason: undefined,
        handoverSummary: undefined,
        handedOverAt: undefined,
      });
      if (conv.assignedUserId) {
        await notifyUsers(ctx, [conv.assignedUserId], {
          orgId: conv.orgId,
          module: "crm",
          kind: "whatsapp_message",
          title: `WhatsApp from ${conv.profileName || "a lead"}: ${agentNameOf(settings)} is answering`,
          body: `${preview.slice(0, 160)} (nobody from the team was in the chat, so ${agentNameOf(settings)} picked it up; reply any time to take over)`,
          href: conv.leadId ? `/app/leads/${conv.leadId}?tab=whatsapp` : undefined,
        });
      }
      conv = (await ctx.db.get(conv._id))!;
    }

    if (needsPersonForType(args.type) && !args.text) {
      const agent = firstName(userName(conv.assignedUserId ? await ctx.db.get(conv.assignedUserId) : null));
      await handOverChat(ctx, conv, "media", `Sent a ${args.type === "audio" ? "voice note" : args.type} on WhatsApp.`);
      await queueOutbound(
        ctx,
        conv._id,
        "ai",
        `Thanks! I can't open voice notes or files here, so I've passed this to ${agent ?? "the team"}, who'll reply to you shortly.`
      );
      return null;
    }

    if (conv.aiReplies >= MAX_AI_REPLIES) {
      await handOverChat(ctx, conv, "unsure", "A long conversation: please pick it up from here.");
      return null;
    }

    const message = await ctx.db
      .query("waMessages")
      .withIndex("by_wa_message_id", (q) => q.eq("waMessageId", args.waMessageId))
      .first();
    await ctx.scheduler.runAfter(REPLY_DELAY_MS, internal.whatsappAgent.reply, {
      conversationId: conv._id,
      messageId: message!._id,
    });
    return null;
  },
});

/**
 * A person has the chat. Tell their phone, and if nobody has replied for a
 * while, let the lead know they haven't been forgotten.
 */
async function whileWithPerson(ctx: MutationCtx, conv: Doc<"waConversations">, text: string) {
  const name = conv.profileName || "A lead";
  if (conv.assignedUserId) {
    await notifyUsers(ctx, [conv.assignedUserId], {
      orgId: conv.orgId,
      module: "crm",
      kind: "whatsapp_message",
      title: `WhatsApp from ${name}`,
      body: text.slice(0, 200),
      href: conv.leadId ? `/app/leads/${conv.leadId}?tab=whatsapp` : undefined,
    });
  }
  const now = Date.now();
  // Only when nobody from the team is in the chat, and not on every message.
  const staffActive = now - lastStaffActivity(conv) < STAFF_ACTIVE_MS;
  if (!staffActive && now - (conv.lastHoldingReplyAt ?? 0) > HUMAN_QUIET_MS) {
    const agent = firstName(userName(conv.assignedUserId ? await ctx.db.get(conv.assignedUserId) : null));
    await ctx.db.patch(conv._id, { lastHoldingReplyAt: now });
    await queueOutbound(
      ctx,
      conv._id,
      "ai",
      `Thanks for your message! ${agent ?? "Someone from our team"} will get back to you as soon as possible.`
    );
  }
}

async function handOverChat(
  ctx: MutationCtx,
  conv: Doc<"waConversations">,
  reason: HandoverReason | "staff",
  summary: string
) {
  const now = Date.now();
  await ctx.db.patch(conv._id, {
    mode: "human",
    handoverReason: reason,
    handoverSummary: summary,
    handedOverAt: now,
  });
  if (reason === "staff") return;

  const lead = conv.leadId ? await ctx.db.get(conv.leadId) : null;
  const assigned = conv.assignedUserId ?? lead?.ownerUserId;
  const label = HANDOVER_LABELS[reason];
  const name = lead?.fullName || conv.profileName || "A WhatsApp lead";

  if (lead && assigned) {
    await ctx.db.insert("activities", {
      leadId: lead._id,
      contactId: lead.contactId,
      propertyId: conv.propertyId,
      type: "whatsapp",
      title: `${agentNameOf(await settingsForOrg(ctx, conv.orgId))} handed over: ${label}`,
      description: summary,
      status: "todo",
      scheduledAt: now,
      assignedToUserId: assigned,
      createdByUserId: assigned,
      orgId: conv.orgId,
      createdAt: now,
      updatedAt: now,
    });
    await ctx.db.patch(lead._id, {
      lastActivityAt: now,
      activityCount: (lead.activityCount ?? 0) + 1,
      updatedAt: now,
    });
  }

  const recipients = assigned ? [assigned] : await orgAdminIds(ctx, conv.orgId);
  await notifyUsers(ctx, recipients, {
    orgId: conv.orgId,
    module: "crm",
    kind: "whatsapp_handover",
    title: `WhatsApp lead for you: ${name} (${label})`,
    body: summary,
    href: lead ? `/app/leads/${lead._id}?tab=whatsapp` : undefined,
  });
}

// ── Outbound messages ────────────────────────────────────────────────

/** Store a message to send and schedule its delivery. */
async function queueOutbound(
  ctx: MutationCtx,
  conversationId: Id<"waConversations">,
  sender: "ai" | "staff",
  body: string,
  staffUserId?: Id<"users">,
  extra: Omit<OutboundMessage, "body"> = { type: "text" }
): Promise<Id<"waMessages">> {
  const now = Date.now();
  const conv = await ctx.db.get(conversationId);
  if (!conv) throw new Error("Conversation not found");
  const messageId = await ctx.db.insert("waMessages", {
    orgId: conv.orgId,
    conversationId,
    direction: "out",
    sender,
    staffUserId,
    ...extra,
    body,
    status: "sending",
    createdAt: now,
  });
  await ctx.db.patch(conversationId, { lastMessageAt: now });
  await ctx.scheduler.runAfter(0, internal.whatsappAgent.deliver, { messageId });
  return messageId;
}

function graphUrl(path: string) {
  return `https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION || "v23.0"}/${path}`;
}

async function callGraph(
  token: string | undefined,
  path: string,
  body: unknown
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  if (!token) return { ok: false, data: { error: { message: "The Meta access token isn't saved in Admin > WhatsApp" } } };
  try {
    const res = await fetch(graphUrl(path), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, data };
  } catch (error) {
    // Network trouble: report it like an API error so the message shows
    // "Not sent" with a retry instead of hanging on "sending".
    return { ok: false, data: { error: { message: error instanceof Error ? error.message : "Network error" } } };
  }
}

/** Send one stored outbound message through the Cloud API. */
export const deliver = internalAction({
  args: { messageId: v.id("waMessages") },
  returns: v.null(),
  handler: async (ctx, { messageId }) => {
    const job = await ctx.runQuery(internal.whatsappAgent.deliveryJob, { messageId });
    if (!job) return null;
    const settings = await ctx.runQuery(internal.whatsappSettings.sealedByOrg, { orgId: job.orgId });
    if (!settings) {
      await ctx.runMutation(internal.whatsappAgent.markSent, {
        messageId,
        error: "WhatsApp isn't connected in Admin > WhatsApp",
      });
      return null;
    }
    const token = await unseal(settings.accessTokenSealed);
    // Meta takes the phone number as `to`, or the business-scoped user id as
    // `recipient` for people who hide their number behind a username.
    const recipient = job.waId ? { to: job.waId } : { recipient: job.waUserId };
    const { ok, data } = await callGraph(token, `${settings.phoneNumberId}/messages`, {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      ...recipient,
      ...outboundPayload(job),
    });
    const sentId = (data.messages as { id?: string }[] | undefined)?.[0]?.id;
    const error = ok ? undefined : ((data.error as { message?: string } | undefined)?.message ?? "Send failed");
    if (error) console.error("WhatsApp send failed", error);
    await ctx.runMutation(internal.whatsappAgent.markSent, { messageId, waMessageId: sentId, error });
    return null;
  },
});

export const deliveryJob = internalQuery({
  args: { messageId: v.id("waMessages") },
  returns: v.union(
    v.null(),
    v.object({
      orgId: v.id("organizations"),
      type: v.string(),
      body: v.string(),
      choices: v.optional(v.array(v.string())),
      mediaUrl: v.optional(v.string()),
      linkUrl: v.optional(v.string()),
      template: v.optional(v.object({ name: v.string(), language: v.string(), params: v.array(v.string()) })),
      waId: v.optional(v.string()),
      waUserId: v.optional(v.string()),
    })
  ),
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (!message || message.status !== "sending") return null;
    const conv = await ctx.db.get(message.conversationId);
    if (!conv) return null;
    return {
      orgId: conv.orgId,
      type: message.type,
      body: message.body,
      choices: message.choices,
      mediaUrl: message.mediaUrl,
      linkUrl: message.linkUrl,
      template: message.template,
      waId: conv.waId,
      waUserId: conv.waUserId,
    };
  },
});

export const markSent = internalMutation({
  args: { messageId: v.id("waMessages"), waMessageId: v.optional(v.string()), error: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { messageId, waMessageId, error }) => {
    await ctx.db.patch(messageId, { waMessageId, status: error ? "failed" : "sent", error });
    return null;
  },
});

const STATUS_RANK: Record<string, number> = { sending: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** Delivery receipts from Meta: sent, delivered, read or failed. */
export const applyStatus = internalMutation({
  args: { waMessageId: v.string(), status: v.string(), error: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { waMessageId, status, error }) => {
    const message = await ctx.db
      .query("waMessages")
      .withIndex("by_wa_message_id", (q) => q.eq("waMessageId", waMessageId))
      .first();
    if (!message || message.direction !== "out") return null;
    // Receipts can arrive out of order; never move backwards.
    if ((STATUS_RANK[status] ?? 0) <= (STATUS_RANK[message.status ?? "sending"] ?? 0)) return null;
    await ctx.db.patch(message._id, { status, error: error ?? message.error });
    return null;
  },
});

// ── Tadiwa's reply ───────────────────────────────────────────────────

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export const replyContext = internalQuery({
  args: { conversationId: v.id("waConversations") },
  handler: async (ctx, { conversationId }) => {
    const conv = await ctx.db.get(conversationId);
    if (!conv) return null;
    const org = await ctx.db.get(conv.orgId);
    const property = conv.propertyId ? await ctx.db.get(conv.propertyId) : null;
    const agent = conv.assignedUserId ? await ctx.db.get(conv.assignedUserId) : null;
    const recent = await ctx.db
      .query("waMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
      .order("desc")
      .take(HISTORY_MESSAGES);
    recent.reverse();
    const lastIn = [...recent].reverse().find((m) => m.direction === "in");
    // The listing card: the property's first photo (a public link, as the
    // portal shows it), its title and the listing link. Sent once per chat.
    const photo = property?.images.find((url) => url.startsWith("https://"));
    const cardSent = !!(await ctx.db
      .query("waMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
      .filter((q) => q.eq(q.field("type"), "card"))
      .first());
    const linkUrl = conv.listingUrl ?? property?.pbSourceUrl;
    return {
      orgId: conv.orgId,
      mode: conv.mode,
      company: org?.name ?? "our agency",
      listingUrl: conv.listingUrl,
      listingSummary: conv.listingSummary,
      leadName: firstNameFrom(conv.qualification?.name) ?? firstNameFrom(conv.profileName),
      earlierListings: conv.earlierListings,
      returningAfter: returningAfter(recent),
      // Only a recent one matters to what Tadiwa says now.
      earlierHandover:
        conv.earlierHandover && Date.now() - conv.earlierHandover.at < EARLIER_HANDOVER_MS
          ? {
              label: HANDOVER_LABELS[conv.earlierHandover.reason as HandoverReason] ?? "Passed to the team",
              summary: conv.earlierHandover.summary,
              at: conv.earlierHandover.at,
              staffReplied: conv.earlierHandover.staffReplied,
            }
          : undefined,
      inCrm: !!property,
      // Only the title: it is what the lead saw on the portal. The address
      // and private property details never reach the model.
      listingTitle: property?.title,
      listingAgentName: userName(agent),
      latestInboundId: lastIn?._id,
      latestInboundWaId: lastIn?.waMessageId,
      card:
        photo && property && !cardSent
          ? { mediaUrl: photo, title: property.title, linkUrl: linkUrl?.startsWith("https://") ? linkUrl : undefined }
          : null,
      history: recent.map((m) => ({
        sender: m.sender,
        body: m.type === "card" ? "(sent the listing photo and link)" : m.type === "template" ? "(sent a follow-up message)" : m.body || `(${m.type})`,
      })),
    };
  },
});

/**
 * Ask the model what to say. Chat completions with tools is the format
 * OpenRouter and most providers accept for every model, so any model with
 * tool calling works.
 */
async function callModel(
  messages: ChatMessage[],
  key: string | undefined,
  model: string,
  baseUrl: string,
  tools: readonly unknown[]
): Promise<{ content: string | null; toolCalls: ToolCall[] }> {
  if (!key) throw new Error("The model API key isn't saved in Admin > WhatsApp");
  if (!model) throw new Error("No model is chosen in Admin > WhatsApp");
  const base = baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      tools,
      temperature: 0.4,
      // Replies are a few short sentences; the cap still leaves room for tool calls.
      max_tokens: 300,
      // OpenRouter: only use providers that support every parameter sent
      // (some cheap endpoints silently drop tools).
      ...(/openrouter\.ai/.test(base) ? { provider: { require_parameters: true } } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Model call failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
  };
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("Model returned no message");
  return { content: message.content ?? null, toolCalls: message.tool_calls ?? [] };
}

function safeArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);

export const reply = internalAction({
  args: { conversationId: v.id("waConversations"), messageId: v.id("waMessages") },
  returns: v.null(),
  handler: async (ctx, { conversationId, messageId }) => {
    const c = await ctx.runQuery(internal.whatsappAgent.replyContext, { conversationId });
    // A newer message arrived (its own reply will answer everything), or a
    // person took over in the meantime.
    if (!c || c.mode !== "ai" || c.latestInboundId !== messageId) return null;

    const settings = await ctx.runQuery(internal.whatsappSettings.sealedByOrg, { orgId: c.orgId });
    if (!settings?.enabled) return null;
    const [accessToken, llmKey] = await Promise.all([
      unseal(settings.accessTokenSealed),
      unseal(settings.llmApiKeySealed),
    ]);

    if (c.latestInboundWaId) await showTyping(accessToken, settings.phoneNumberId, c.latestInboundWaId);

    const messages: ChatMessage[] = [
      {
        role: "system",
        content: systemPrompt({
          agentName: settings.agentName,
          company: c.company,
          listing: c.listingUrl ? findListingLink(c.listingUrl) : null,
          listingTitle: c.listingTitle,
          listingAgentName: c.listingAgentName,
          enquiry: c.listingSummary,
          inCrm: c.inCrm,
          leadName: c.leadName,
          earlierListings: c.earlierListings,
          returningAfter: c.returningAfter,
          earlierHandover: c.earlierHandover,
          canSendCard: !!c.card,
          now: new Date(),
        }),
      },
      ...c.history.map((m): ChatMessage =>
        m.sender === "lead"
          ? { role: "user", content: m.body }
          : { role: "assistant", content: m.sender === "staff" ? `(a person from the team wrote) ${m.body}` : m.body }
      ),
    ];

    let text: string | null = null;
    // Some models write the reply alongside a tool call, then nothing after.
    let textWithTools: string | null = null;
    let handedOver = false;
    let choices: string[] = [];
    let cardSent = false;
    let nudged = false;
    const tools = AGENT_TOOLS.filter((t) => c.card || t.function.name !== "send_listing_card");
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const out = await callModel(messages, llmKey, settings.model, settings.llmBaseUrl, tools);
        if (out.toolCalls.length === 0) {
          text = out.content;
          // Models sometimes come back empty. Ask once more before a person
          // has to take the chat.
          if (!(text ?? "").trim() && !(textWithTools ?? "").trim() && !nudged) {
            nudged = true;
            messages.push({ role: "system", content: EMPTY_REPLY_NUDGE });
            continue;
          }
          break;
        }
        if (out.content?.trim()) textWithTools = out.content;
        messages.push({ role: "assistant", content: out.content, tool_calls: out.toolCalls });
        for (const call of out.toolCalls) {
          const a = safeArgs(call.function.arguments);
          let result = "ok";
          if (call.function.name === "save_lead_details") {
            await ctx.runMutation(internal.whatsappAgent.saveLeadDetails, {
              conversationId,
              interest: a.interest === "buy" || a.interest === "rent" ? a.interest : undefined,
              details: {
                name: s(a.name),
                segment: s(a.segment),
                budget: s(a.budget),
                timing: s(a.timing),
                use: s(a.use),
                size: s(a.size),
                areas: s(a.areas),
                needs: s(a.needs),
                goodFit: typeof a.good_fit === "boolean" ? a.good_fit : undefined,
              },
            });
            result = "saved";
          } else if (call.function.name === "hand_over") {
            const reason = s(a.reason) as HandoverReason | undefined;
            const did = await ctx.runMutation(internal.whatsappAgent.handOver, {
              conversationId,
              reason: reason && HANDOVER_REASONS.includes(reason) ? reason : "unsure",
              summary: s(a.summary) ?? "No summary given.",
            });
            handedOver = handedOver || did;
            result = "handed over: the agent has been alerted. Now tell the lead who will be in touch.";
          } else if (call.function.name === "offer_choices") {
            choices = cleanChoices(a.choices);
            result = choices.length ? "the options will show under your reply" : "give 2 to 10 short options";
          } else if (call.function.name === "send_listing_card") {
            if (c.card && !cardSent) {
              cardSent = await ctx.runMutation(internal.whatsappAgent.sendCard, { conversationId, ...c.card });
            }
            result = cardSent ? "sent: they can see the photo and open the listing" : "not available";
          } else {
            result = "unknown tool";
          }
          messages.push({ role: "tool", tool_call_id: call.id, content: result });
        }
      }
    } catch (error) {
      console.error("WhatsApp agent: model error", error);
      if (!handedOver) {
        handedOver = await ctx.runMutation(internal.whatsappAgent.handOver, {
          conversationId,
          reason: "error",
          summary: "Tadiwa couldn't reply to the last message. Please pick up the chat.",
        });
      }
      text = "Thanks for your message! Someone from our team will get back to you shortly.";
    }

    // The model only called tools and never wrote a reply: a person takes it.
    if (!handedOver && !(text ?? "").trim() && !(textWithTools ?? "").trim()) {
      handedOver = await ctx.runMutation(internal.whatsappAgent.handOver, {
        conversationId,
        reason: "unsure",
        summary: "Tadiwa couldn't work out a reply to the last message. Please pick up the chat.",
      });
    }

    const body = (text ?? "").trim() || (textWithTools ?? "").trim() ||
      (handedOver ? "Thanks! I've passed this to the team and someone will be in touch shortly." : "");
    if (body) {
      await ctx.runMutation(internal.whatsappAgent.sendAiReply, {
        conversationId,
        messageId,
        handedOver,
        body: body.slice(0, 4000),
        // Once a person has the chat, plain text is enough.
        choices: handedOver ? undefined : choices.length ? choices : undefined,
      });
    }
    return null;
  },
});

/** The blue ticks and "typing…" while Tadiwa thinks. Best effort only. */
async function showTyping(token: string | undefined, phoneNumberId: string, waMessageId: string) {
  try {
    await callGraph(token, `${phoneNumberId}/messages`, {
      messaging_product: "whatsapp",
      status: "read",
      message_id: waMessageId,
      typing_indicator: { type: "text" },
    });
  } catch {
    // Not worth failing a reply over.
  }
}

export const sendAiReply = internalMutation({
  args: {
    conversationId: v.id("waConversations"),
    // The lead message this reply answers.
    messageId: v.id("waMessages"),
    handedOver: v.boolean(),
    body: v.string(),
    choices: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, { conversationId, messageId, handedOver, body, choices }) => {
    const conv = await ctx.db.get(conversationId);
    if (!conv) return null;
    // While the model was thinking a person may have taken over (unless this
    // reply did the handover), or the lead wrote again, in which case the
    // reply to that newer message answers everything.
    if (conv.mode !== "ai" && !handedOver) return null;
    const recent = await ctx.db
      .query("waMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
      .order("desc")
      .take(20);
    const latestIn = recent.find((m) => m.direction === "in");
    if (latestIn && latestIn._id !== messageId && !handedOver) return null;
    await ctx.db.patch(conversationId, { aiReplies: conv.aiReplies + 1 });
    await queueOutbound(ctx, conversationId, "ai", body, undefined, choices ? { type: "choices", choices } : undefined);
    return null;
  },
});

/** Tadiwa's send_listing_card tool: the listing's photo, title and link. */
export const sendCard = internalMutation({
  args: {
    conversationId: v.id("waConversations"),
    mediaUrl: v.string(),
    title: v.string(),
    linkUrl: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, { conversationId, mediaUrl, title, linkUrl }) => {
    const conv = await ctx.db.get(conversationId);
    if (!conv || conv.mode !== "ai") return false;
    await queueOutbound(ctx, conversationId, "ai", title, undefined, { type: "card", mediaUrl, linkUrl });
    return true;
  },
});

const detailsValidator = v.object({
  name: v.optional(v.string()),
  segment: v.optional(v.string()),
  budget: v.optional(v.string()),
  timing: v.optional(v.string()),
  use: v.optional(v.string()),
  size: v.optional(v.string()),
  areas: v.optional(v.string()),
  needs: v.optional(v.string()),
  goodFit: v.optional(v.boolean()),
});

/** Tadiwa's save_lead_details tool: what it learned goes onto the lead. */
export const saveLeadDetails = internalMutation({
  args: {
    conversationId: v.id("waConversations"),
    interest: v.optional(v.union(v.literal("rent"), v.literal("buy"))),
    details: detailsValidator,
  },
  returns: v.null(),
  handler: async (ctx, { conversationId, interest, details }) => {
    const conv = await ctx.db.get(conversationId);
    if (!conv) return null;
    const merged: Qualification = { ...conv.qualification };
    for (const [key, value] of Object.entries(details) as [keyof Qualification, string | boolean | undefined][]) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
    }
    await ctx.db.patch(conversationId, { qualification: merged });

    const lead = conv.leadId ? await ctx.db.get(conv.leadId) : null;
    if (!lead) return null;
    const budget = parseBudget(merged.budget);
    const now = Date.now();
    await ctx.db.patch(lead._id, {
      fullName: merged.name ?? lead.fullName,
      interestType: interest ?? lead.interestType,
      interestNeedsReview: interest ? undefined : lead.interestNeedsReview,
      budgetMin: budget.min ?? lead.budgetMin,
      budgetMax: budget.max ?? lead.budgetMax,
      budgetCurrency: budget.currency ?? lead.budgetCurrency,
      preferredAreas:
        lead.preferredAreas.length === 0 && merged.areas
          ? merged.areas.split(/,|\band\b/).map((a) => a.trim()).filter(Boolean).slice(0, 10)
          : lead.preferredAreas,
      notes: mergeNotes(lead.notes, qualificationText(merged, conv.listingUrl, conv.listingSummary, conv.earlierListings)),
      updatedAt: now,
    });
    // Correct the contact's placeholder name (their WhatsApp profile name)
    // once they tell us who they are.
    if (merged.name) {
      const contact = await ctx.db.get(lead.contactId);
      if (contact && (contact.name === conv.profileName || contact.name === PLACEHOLDER_NAME)) {
        await ctx.db.patch(contact._id, { name: merged.name, updatedAt: now });
      }
    }
    await computeAndStoreScore(ctx, lead._id, conv.orgId);
    return null;
  },
});

/** Tadiwa's hand_over tool. */
export const handOver = internalMutation({
  args: {
    conversationId: v.id("waConversations"),
    reason: v.union(
      v.literal("asked_for_person"),
      v.literal("negotiation"),
      v.literal("viewing"),
      v.literal("media"),
      v.literal("unsure"),
      v.literal("off_topic"),
      v.literal("error"),
      v.literal("find_listings")
    ),
    summary: v.string(),
  },
  // False when a person already had the chat, so nothing changed.
  returns: v.boolean(),
  handler: async (ctx, { conversationId, reason, summary }) => {
    const conv = await ctx.db.get(conversationId);
    if (!conv || conv.mode === "human") return false;
    await handOverChat(ctx, conv, reason, summary);
    return true;
  },
});

// ── Staff: the WhatsApp tab on the lead page ─────────────────────────

async function staffConversation(ctx: QueryCtx, conversationId: Id<"waConversations">) {
  const { user } = await requireModuleUser(ctx, "crm");
  const conv = await ctx.db.get(conversationId);
  if (!conv || conv.orgId !== user.orgId) throw new ConvexError("Conversation not found");
  const lead = conv.leadId ? await ctx.db.get(conv.leadId) : null;
  if (user.role !== "admin" && lead?.ownerUserId !== user._id && !lead?.isUnassigned && conv.assignedUserId !== user._id) {
    throw new ConvexError("Conversation not found");
  }
  return { user, conv };
}

/** The chat for a lead, for the WhatsApp tab. Null when the lead has none. */
export const forLead = query({
  args: { leadId: v.id("leads") },
  handler: async (ctx, { leadId }) => {
    const { user } = await requireModuleUser(ctx, "crm");
    const lead = await ctx.db.get(leadId);
    if (!lead || lead.orgId !== user.orgId) return null;
    if (user.role !== "admin" && lead.ownerUserId !== user._id && !lead.isUnassigned) return null;
    const conv = await ctx.db
      .query("waConversations")
      .withIndex("by_lead", (q) => q.eq("leadId", leadId))
      .first();
    if (!conv) return null;
    const messages = await ctx.db
      .query("waMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conv._id))
      .order("desc")
      .take(200);
    messages.reverse();
    const staffIds = [...new Set(messages.map((m) => m.staffUserId).filter((id): id is Id<"users"> => !!id))];
    const staffNames = new Map<string, string>();
    for (const id of staffIds) staffNames.set(id, userName(await ctx.db.get(id)) ?? "Team");
    const now = Date.now();
    const settings = await settingsForOrg(ctx, conv.orgId);
    return {
      _id: conv._id,
      mode: conv.mode,
      agentName: agentNameOf(settings),
      followUpTemplate: settings?.followUpTemplate ?? null,
      handoverReason: conv.handoverReason,
      handoverLabel:
        conv.handoverReason && conv.handoverReason in HANDOVER_LABELS
          ? HANDOVER_LABELS[conv.handoverReason as HandoverReason]
          : undefined,
      handoverSummary: conv.handoverSummary,
      handedOverAt: conv.handedOverAt,
      listingUrl: conv.listingUrl,
      windowOpen: windowOpen(conv.lastInboundAt, now),
      windowClosesAt: conv.lastInboundAt ? conv.lastInboundAt + SERVICE_WINDOW_MS : undefined,
      messages: messages.map((m) => ({
        _id: m._id,
        direction: m.direction,
        sender: m.sender,
        senderName: m.sender === "staff" && m.staffUserId ? staffNames.get(m.staffUserId) : undefined,
        type: m.type,
        body: m.body,
        choices: m.choices,
        mediaUrl: m.mediaUrl,
        linkUrl: m.linkUrl,
        status: m.status,
        error: m.error,
        createdAt: m.createdAt,
      })),
    };
  },
});

/** A person takes the chat: Tadiwa stops replying. */
export const takeOver = mutation({
  args: { conversationId: v.id("waConversations") },
  returns: v.null(),
  handler: async (ctx, { conversationId }) => {
    const { user, conv } = await staffConversation(ctx, conversationId);
    if (conv.mode === "human") return null;
    await ctx.db.patch(conv._id, {
      mode: "human",
      handoverReason: "staff",
      handoverSummary: `${userName(user) ?? "A team member"} took over.`,
      handedOverAt: Date.now(),
    });
    return null;
  },
});

/** Give the chat back to Tadiwa. */
export const handBack = mutation({
  args: { conversationId: v.id("waConversations") },
  returns: v.null(),
  handler: async (ctx, { conversationId }) => {
    const { conv } = await staffConversation(ctx, conversationId);
    await ctx.db.patch(conv._id, {
      mode: "ai",
      aiReplies: 0,
      handoverReason: undefined,
      handoverSummary: undefined,
      handedOverAt: undefined,
      earlierHandover: undefined,
    });
    return null;
  },
});

/** A team member replies from the CRM. Taking over happens automatically. */
export const sendStaffReply = mutation({
  args: { conversationId: v.id("waConversations"), body: v.string() },
  returns: v.null(),
  handler: async (ctx, { conversationId, body }) => {
    const { user, conv } = await staffConversation(ctx, conversationId);
    const text = body.trim();
    if (!text) throw new ConvexError("Write a message first");
    if (text.length > MAX_STAFF_REPLY) throw new ConvexError(`Keep it under ${MAX_STAFF_REPLY} characters`);
    const now = Date.now();
    if (!windowOpen(conv.lastInboundAt, now)) {
      throw new ConvexError(
        "WhatsApp only allows a free reply within 24 hours of the lead's last message. Call them instead, or wait for them to write again."
      );
    }
    await ctx.db.patch(conv._id, {
      mode: "human",
      lastStaffReplyAt: now,
      ...(conv.mode === "ai"
        ? { handoverReason: "staff", handoverSummary: `${userName(user) ?? "A team member"} took over.`, handedOverAt: now }
        : {}),
    });
    await queueOutbound(ctx, conv._id, "staff", text, user._id);
    return null;
  },
});

/**
 * After the 24-hour window, the only way to reach the lead on WhatsApp is an
 * approved template. The team sends the agency's follow-up template from
 * the chat; when the lead answers, the chat carries on as normal.
 */
export const sendFollowUp = mutation({
  args: { conversationId: v.id("waConversations") },
  returns: v.null(),
  handler: async (ctx, { conversationId }) => {
    const { user, conv } = await staffConversation(ctx, conversationId);
    const settings = await settingsForOrg(ctx, conv.orgId);
    if (!settings?.followUpTemplate) {
      throw new ConvexError("Add your follow-up template in Admin > WhatsApp first");
    }
    if (windowOpen(conv.lastInboundAt, Date.now())) {
      throw new ConvexError("The lead wrote in the last 24 hours, so just reply to them");
    }
    // One follow-up until they answer, so nobody gets chased twice.
    const last = await ctx.db
      .query("waMessages")
      .withIndex("by_conversation", (q) => q.eq("conversationId", conv._id))
      .order("desc")
      .first();
    if (last?.type === "template" && last.status !== "failed") {
      throw new ConvexError("A follow-up is already waiting for their answer");
    }
    const lead = conv.leadId ? await ctx.db.get(conv.leadId) : null;
    const leadName = lead?.fullName !== PLACEHOLDER_NAME ? lead?.fullName : undefined;
    const name = firstName(conv.qualification?.name) ?? firstName(leadName) ?? firstName(conv.profileName);
    const template = {
      name: settings.followUpTemplate,
      language: settings.followUpLanguage || "en",
      params: [name ?? "there"],
    };
    await queueOutbound(ctx, conv._id, "staff", `Follow-up template "${template.name}"`, user._id, {
      type: "template",
      template,
    });
    return null;
  },
});

/** Retry a message that failed to send. */
export const retrySend = mutation({
  args: { messageId: v.id("waMessages") },
  returns: v.null(),
  handler: async (ctx, { messageId }) => {
    const message = await ctx.db.get(messageId);
    if (!message || message.direction !== "out" || message.status !== "failed") return null;
    const { conv } = await staffConversation(ctx, message.conversationId);
    // Templates are the one thing WhatsApp allows outside the window.
    if (message.type !== "template" && !windowOpen(conv.lastInboundAt, Date.now())) {
      throw new ConvexError("It's been more than 24 hours since this lead last wrote, so WhatsApp won't allow this message.");
    }
    await ctx.db.patch(messageId, { status: "sending", error: undefined });
    await ctx.scheduler.runAfter(0, internal.whatsappAgent.deliver, { messageId });
    return null;
  },
});

// ── Webhook entry point (called by convex/http.ts) ───────────────────

export async function handleWebhook(
  ctx: ActionCtx,
  orgId: Id<"organizations">,
  parsed: { messages: InboundMessage[]; statuses: StatusUpdate[] }
) {
  // Each item on its own, so one failure doesn't lose the rest of the batch.
  for (const m of parsed.messages) {
    try {
      await ctx.runMutation(internal.whatsappAgent.receiveMessage, {
        orgId,
        waMessageId: m.waMessageId,
        waId: m.waId,
        userId: m.userId,
        profileName: m.profileName,
        type: m.type,
        text: m.text,
        timestamp: m.timestamp,
      });
    } catch (error) {
      console.error("WhatsApp agent: couldn't handle message", m.waMessageId, error);
    }
  }
  for (const st of parsed.statuses) {
    try {
      await ctx.runMutation(internal.whatsappAgent.applyStatus, st);
    } catch (error) {
      console.error("WhatsApp agent: couldn't apply status", st.waMessageId, error);
    }
  }
}
