import { describe, it, expect } from "vitest";
import { createHmac } from "node:crypto";
import {
  verifyMetaSignature,
  parseWebhook,
  findListingLink,
  mergeNotes,
  parseBudget,
  windowOpen,
  needsPersonForType,
  SERVICE_WINDOW_MS,
  cleanChoices,
  outboundPayload,
  parseEnquiry,
  enquirySummary,
  whoAnswers,
  returningAfter,
  STAFF_ACTIVE_MS,
  RETURN_GAP_MS,
  systemPrompt,
  qualificationText,
  firstNameFrom,
} from "../../convex/lib/whatsappAgent";

describe("verifyMetaSignature", () => {
  const secret = "app-secret";
  const body = JSON.stringify({ object: "whatsapp_business_account" });
  const sig = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

  it("accepts Meta's signature", async () => {
    expect(await verifyMetaSignature(body, sig, secret)).toBe(true);
  });
  it("rejects a tampered body, a wrong secret or a missing header", async () => {
    expect(await verifyMetaSignature(body + " ", sig, secret)).toBe(false);
    expect(await verifyMetaSignature(body, sig, "other")).toBe(false);
    expect(await verifyMetaSignature(body, null, secret)).toBe(false);
    expect(await verifyMetaSignature(body, "abc", secret)).toBe(false);
  });
});

describe("parseWebhook", () => {
  it("reads text messages with the sender's name", () => {
    const { messages, statuses } = parseWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "263771234567", profile: { name: "Rudo" } }],
                messages: [
                  { id: "wamid.1", from: "263771234567", timestamp: "1700000000", type: "text", text: { body: "Hi" } },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(statuses).toEqual([]);
    expect(messages).toEqual([
      {
        waMessageId: "wamid.1",
        waId: "263771234567",
        userId: undefined,
        profileName: "Rudo",
        type: "text",
        text: "Hi",
        timestamp: 1700000000000,
      },
    ]);
  });

  it("reads button replies, media captions, username-only senders and statuses", () => {
    const { messages, statuses } = parseWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ user_id: "ZW.123", profile: { name: "T" } }],
                messages: [
                  { id: "a", from_user_id: "ZW.123", type: "interactive", interactive: { button_reply: { title: "Yes" } } },
                  { id: "b", from_user_id: "ZW.123", type: "image", image: { caption: "This one" } },
                  { id: "c", from_user_id: "ZW.123", type: "audio", audio: {} },
                ],
                statuses: [{ id: "wamid.out", status: "failed", errors: [{ title: "Re-engagement message" }] }],
              },
            },
          ],
        },
      ],
    });
    expect(messages.map((m) => [m.type, m.text, m.userId])).toEqual([
      ["interactive", "Yes", "ZW.123"],
      ["image", "This one", "ZW.123"],
      ["audio", "", "ZW.123"],
    ]);
    expect(statuses).toEqual([{ waMessageId: "wamid.out", status: "failed", error: "Re-engagement message" }]);
  });

  it("says which business number the events are for", () => {
    const { phoneNumberId } = parseWebhook({
      entry: [{ changes: [{ value: { metadata: { phone_number_id: "106540352242922" }, messages: [] } }] }],
    });
    expect(phoneNumberId).toBe("106540352242922");
  });

  it("ignores junk", () => {
    expect(parseWebhook(null)).toEqual({ messages: [], statuses: [] });
    expect(parseWebhook({ entry: "x" })).toEqual({ messages: [], statuses: [] });
  });
});

describe("findListingLink", () => {
  it("finds a Property Book listing, its reference and that it's a rental", () => {
    const link = findListingLink(
      "Hi, I'm interested in https://www.propertybook.co.zw/property/office-space-to-rent-in-avondale-lcre0175. Is it available?"
    );
    expect(link).toEqual({
      portal: "propertybook",
      url: "https://www.propertybook.co.zw/property/office-space-to-rent-in-avondale-lcre0175",
      ref: "LCRE0175",
      interestType: "rent",
    });
  });
  it("finds a property.co.zw link", () => {
    const link = findListingLink("see https://www.property.co.zw/for-sale/houses/harare/borrowdale/123");
    expect(link?.portal).toBe("property_co_zw");
    expect(link?.interestType).toBe("buy");
    expect(link?.ref).toBeUndefined();
  });
  it("returns null with no portal link", () => {
    expect(findListingLink("Hello, do you have offices in Avondale?")).toBeNull();
    expect(findListingLink("https://example.com/property")).toBeNull();
  });
});

describe("mergeNotes", () => {
  it("adds the WhatsApp block after the agent's notes, then replaces only that block", () => {
    const first = mergeNotes("Called them on Monday.", "Budget: USD 1,500");
    expect(first).toContain("Called them on Monday.");
    expect(first).toContain("Budget: USD 1,500");
    const second = mergeNotes(first + "\nFollow up Friday.", "Budget: USD 2,000");
    expect(second).toContain("Called them on Monday.");
    expect(second).toContain("Follow up Friday.");
    expect(second).toContain("Budget: USD 2,000");
    expect(second).not.toContain("USD 1,500");
  });
});

describe("parseBudget", () => {
  it("reads ranges, k shorthand and currency", () => {
    expect(parseBudget("USD 1,500 - 2,000")).toEqual({ min: 1500, max: 2000, currency: "USD" });
    expect(parseBudget("$2k")).toEqual({ min: 2000, max: 2000, currency: "USD" });
    expect(parseBudget("ZiG 30000")).toEqual({ min: 30000, max: 30000, currency: "ZiG" });
  });
  it("ignores room counts", () => {
    expect(parseBudget("$600 for a 2-bed")).toEqual({ min: 600, max: 600, currency: "USD" });
  });
  it("doesn't read 'monthly' as millions", () => {
    expect(parseBudget("$1500 monthly")).toEqual({ min: 1500, max: 1500, currency: "USD" });
  });
  it("handles nothing useful", () => {
    expect(parseBudget(undefined)).toEqual({});
    expect(parseBudget("flexible")).toEqual({ currency: undefined });
  });
});

describe("the 24-hour window and message types", () => {
  it("is open within 24 hours of the lead's last message", () => {
    const now = Date.now();
    expect(windowOpen(now - 60_000, now)).toBe(true);
    expect(windowOpen(now - SERVICE_WINDOW_MS - 1, now)).toBe(false);
    expect(windowOpen(undefined, now)).toBe(false);
  });
  it("sends voice notes and files to a person", () => {
    expect(needsPersonForType("text")).toBe(false);
    expect(needsPersonForType("audio")).toBe(true);
    expect(needsPersonForType("document")).toBe(true);
    expect(needsPersonForType("reaction")).toBe(false);
    expect(needsPersonForType("unsupported")).toBe(false);
  });
});

describe("interactive messages", () => {
  it("cleans the options the model offers", () => {
    expect(cleanChoices([" Rent ", "Buy", "rent", 4, ""])).toEqual(["Rent", "Buy"]);
    expect(cleanChoices(["Only one"])).toEqual([]);
    expect(cleanChoices("Rent, Buy")).toEqual([]);
    expect(cleanChoices(["A very long option that goes on and on", "B"])[0]).toHaveLength(24);
  });
  it("sends up to 3 short options as reply buttons", () => {
    const p = outboundPayload({ type: "choices", body: "Renting or buying?", choices: ["Rent", "Buy"] });
    expect(p).toEqual({
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: "Renting or buying?" },
        action: {
          buttons: [
            { type: "reply", reply: { id: "choice_0", title: "Rent" } },
            { type: "reply", reply: { id: "choice_1", title: "Buy" } },
          ],
        },
      },
    });
  });
  it("sends more or longer options as a list", () => {
    const p = outboundPayload({ type: "choices", body: "Budget?", choices: ["A", "B", "C", "D"] }) as {
      interactive: { type: string; action: { sections: { rows: unknown[] }[] } };
    };
    expect(p.interactive.type).toBe("list");
    expect(p.interactive.action.sections[0].rows).toHaveLength(4);
  });
  it("sends a listing card with a View listing button, or a captioned photo without a link", () => {
    const card = outboundPayload({ type: "card", body: "Office in Avondale", mediaUrl: "https://x/1.jpg", linkUrl: "https://pb/l" });
    expect(card).toMatchObject({
      type: "interactive",
      interactive: {
        type: "cta_url",
        header: { type: "image", image: { link: "https://x/1.jpg" } },
        action: { name: "cta_url", parameters: { display_text: "View listing", url: "https://pb/l" } },
      },
    });
    expect(outboundPayload({ type: "card", body: "Office", mediaUrl: "https://x/1.jpg" })).toEqual({
      type: "image",
      image: { link: "https://x/1.jpg", caption: "Office" },
    });
  });
  it("sends templates with the lead's first name", () => {
    expect(
      outboundPayload({ type: "template", body: "", template: { name: "lead_follow_up", language: "en", params: ["Rudo"] } })
    ).toEqual({
      type: "template",
      template: {
        name: "lead_follow_up",
        language: { code: "en" },
        components: [{ type: "body", parameters: [{ type: "text", text: "Rudo" }] }],
      },
    });
  });
  it("sends plain text otherwise", () => {
    expect(outboundPayload({ type: "text", body: "Hi" })).toEqual({ type: "text", text: { preview_url: false, body: "Hi" } });
  });
});

describe("portal enquiry messages", () => {
  const pcz = `Hi, I'm interested in the project:
Listing reference: Rainham Park Stands
System reference: AGOIT5P2RD
Price: $25,000
Link: https://www.property.co.zw/development-projects/terestrial-investments
 *Please note that changes to this message may result in the agent not receiving your inquiry*`;
  const pb =
    "Hi Propertybook I would like to get more information about this property you posted: Location: Alexandra Park, Harare Price: $1,050/pm Type: Townhouse/Cluster to Rent Property ID: A14ICN9AKD Reference: FBCB0008 Link: https://www.propertybook.co.zw/listings/to-rent/2-bedroom-townhouse-cluster-alexandra-park-harare-fbcb0008 *Please note: Any changes made to this message will result in the enquiry not being sent to the agent.*";

  it("reads a property.co.zw development enquiry as a purchase", () => {
    const e = parseEnquiry(pcz)!;
    expect(e).toMatchObject({
      portal: "property_co_zw",
      url: "https://www.property.co.zw/development-projects/terestrial-investments",
      title: "Rainham Park Stands",
      price: "$25,000",
      interestType: "buy",
      development: true,
      refs: ["AGOIT5P2RD"],
    });
    expect(enquirySummary(e)).toBe("Rainham Park Stands for sale at $25,000 (ref AGOIT5P2RD)");
  });

  it("reads a Propertybook rental enquiry with its references", () => {
    const e = parseEnquiry(pb)!;
    expect(e).toMatchObject({
      portal: "propertybook",
      location: "Alexandra Park, Harare",
      price: "$1,050/pm",
      propertyType: "Townhouse/Cluster",
      interestType: "rent",
      refs: ["FBCB0008", "A14ICN9AKD"],
    });
    expect(enquirySummary(e)).toBe(
      "Townhouse/Cluster in Alexandra Park, Harare to rent at $1,050/pm (ref FBCB0008, A14ICN9AKD)"
    );
  });

  it("ignores ordinary messages", () => {
    expect(parseEnquiry("Hi, do you have offices in Avondale?")).toBeNull();
  });
});

describe("who answers over the life of a chat", () => {
  const now = Date.UTC(2026, 11, 22, 20, 0);
  const min = 60_000;

  it("Tadiwa answers while the chat is its own", () => {
    expect(whoAnswers({ mode: "ai" }, now)).toBe("tadiwa");
  });

  it("Tadiwa answers after a handover nobody has picked up, so a 'hi' isn't left in silence", () => {
    expect(whoAnswers({ mode: "human", handoverReason: "viewing", handedOverAt: now - 15 * min }, now)).toBe("tadiwa");
  });

  it("stays out while a team member is talking to the lead", () => {
    expect(
      whoAnswers({ mode: "human", handoverReason: "viewing", handedOverAt: now - 60 * min, lastStaffReplyAt: now - 10 * min }, now)
    ).toBe("person");
  });

  it("stays out right after a team member presses Take over", () => {
    expect(whoAnswers({ mode: "human", handoverReason: "staff", handedOverAt: now - 5 * min }, now)).toBe("person");
  });

  it("comes back once the team member has been quiet for a while", () => {
    expect(
      whoAnswers({ mode: "human", handoverReason: "staff", handedOverAt: now - STAFF_ACTIVE_MS - min, lastStaffReplyAt: now - STAFF_ACTIVE_MS - min }, now)
    ).toBe("tadiwa");
  });

  it("knows when a lead comes back after a quiet spell", () => {
    const t = now - RETURN_GAP_MS - 60 * min;
    expect(
      returningAfter([
        { direction: "in", createdAt: t - min },
        { direction: "out", createdAt: t },
        { direction: "in", createdAt: now - min },
        { direction: "in", createdAt: now },
      ])
    ).toBe(t);
    expect(
      returningAfter([
        { direction: "out", createdAt: now - 30 * min },
        { direction: "in", createdAt: now },
      ])
    ).toBeUndefined();
    expect(returningAfter([{ direction: "in", createdAt: now }])).toBeUndefined();
  });

  it("tells the model about the return, the earlier handover and earlier listings", () => {
    const prompt = systemPrompt({
      agentName: "Tadiwa",
      company: "Venture Management",
      listingAgentName: "Kuda Moyo",
      earlierListings: ["Rainham Park Stands for sale at $25,000"],
      returningAfter: now - 3 * 24 * 60 * min,
      earlierHandover: { label: "Wants a viewing", summary: "Saturday morning", at: now - 3 * 24 * 60 * min, staffReplied: false },
      now: new Date(now),
    });
    expect(prompt).toContain("they are writing again now");
    expect(prompt).toContain("you passed this chat to Kuda");
    expect(prompt).toContain("Nobody from the team has replied yet");
    expect(prompt).toContain("Before this they asked about: Rainham Park");
  });

  it("keeps earlier listings in the lead's notes", () => {
    expect(qualificationText({}, undefined, "Townhouse in Alexandra Park", ["Rainham Park Stands"])).toBe(
      "Asked about: Townhouse in Alexandra Park\nEarlier asked about: Rainham Park Stands"
    );
  });
});

describe("a plain hi from a new number", () => {
  const prompt = systemPrompt({ agentName: "Tadiwa", company: "Venture Management", now: new Date() });
  it("opens with three tap options that fit WhatsApp's reply buttons, and accepts typed answers", () => {
    expect(prompt).toContain('"I saw a listing", "Looking to rent", "Looking to buy"');
    expect(prompt).toContain("They may type something else instead");
    for (const option of ["I saw a listing", "Looking to rent", "Looking to buy"]) expect(option.length).toBeLessThanOrEqual(20);
  });
  it("asks a browser three things, then hands to an agent", () => {
    expect(prompt).toContain("keep it to three questions");
    expect(prompt).toContain('reason "find_listings"');
  });
});

describe("greeting the lead by name", () => {
  it("takes a first name from a real-looking WhatsApp profile name", () => {
    expect(firstNameFrom("Tino Muchenje")).toBe("Tino");
    expect(firstNameFrom("rudo")).toBe("Rudo");
    expect(firstNameFrom("Mr Moyo")).toBe("Moyo");
    for (const odd of ["~", "T", "😀", "0774440550", "WhatsApp User", "", undefined, "Best Deals Real Estate Harare Ltd"]) {
      expect(firstNameFrom(odd)).toBeUndefined();
    }
  });
  it("greets by name when known, and asks for it when not", () => {
    const known = systemPrompt({ agentName: "Tadiwa", company: "Venture Management", leadName: "Tino", now: new Date() });
    expect(known).toContain('Greet them by it ("Hi Tino!")');
    expect(known).toContain("I'm Tadiwa from Venture Management");
    const unknown = systemPrompt({ agentName: "Tadiwa", company: "Venture Management", now: new Date() });
    expect(unknown).toContain("ask for their first name");
  });
});
