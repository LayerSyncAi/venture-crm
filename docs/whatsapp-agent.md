# WhatsApp sales agent (Tadiwa)

Tadiwa answers people who message the company WhatsApp number. Most of them
come from a listing on Property Book or property.co.zw. Tadiwa:

1. puts them in the CRM as a WhatsApp lead, linked to the listing and owned
   by that listing's agent;
2. asks the qualifying questions (commercial rentals first, residential
   rentals too) and saves the answers on the lead;
3. hands the chat to a person, with a short summary, when it should: when
   the lead asks for a person, wants to view, negotiate or talk terms,
   sends a voice note or file, or asks something Tadiwa can't answer.

The agent gets an in-app and push alert ("WhatsApp lead for you: …") that
opens the lead's **WhatsApp** tab. From there they can read the whole chat,
reply on WhatsApp, and hand the chat back to Tadiwa.

Tadiwa never makes up property details, never gives the exact address, and
never books viewings or quotes prices. It collects preferred times and hands
the chat over.

Code: `convex/whatsappAgent.ts`, settings in `convex/whatsappSettings.ts`
and `src/app/app/admin/whatsapp/page.tsx`, helpers and the prompt in
`convex/lib/whatsappAgent.ts`, chat view in
`src/components/leads/whatsapp-chat.tsx`.

## Which Meta account

The WhatsApp number belongs to a Meta Business portfolio, so the live
number should sit in **Venture Management's** portfolio: their name shows
in WhatsApp, and they keep the number if they ever leave. For the test run
any developer account and Meta's test number are fine. Each agency's
settings are separate, so moving from the test number to Venture's own is
just new values on the settings page.

## One-time setup (LayerSync)

Secrets are encrypted with the deployment's `NOTIFY_SECRET_KEY`, the same
key that protects agencies' SMS accounts. If it isn't set yet:

```sh
npx convex env set NOTIFY_SECRET_KEY "$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
```

Don't change it afterwards, or saved secrets can no longer be read.

## Connecting a number (agency admin)

1. **Meta app.** At developers.facebook.com, create an app of type
   Business and add the WhatsApp product. Under WhatsApp > API Setup you
   get the number's **Phone number ID** and a temporary access token. For a
   token that doesn't expire, create a System User in Business Settings with
   the `whatsapp_business_messaging` permission.
2. **Test phones.** On the test number, add and verify the phones you'll
   test from in API Setup (up to 5).
3. **Model.** Tadiwa works with any model that supports tool calling, through
   any OpenAI-compatible API. OpenRouter is the default and reaches most
   models with one key: create a key at openrouter.ai. The settings page
   starts with four low-cost models whose listings show tool calling
   (DeepSeek V4.1 Flash, Kimi K2.6, Qwen 3.7 Flash, Gemini 2.5 Flash Lite).
   Pick one as active, add or edit others, and switch any time by picking a
   different one. On OpenRouter, Tadiwa only uses providers that honour
   tool calling for the chosen model.
4. **Settings page.** In the CRM, open **Admin > WhatsApp**. Enter the
   phone number ID, access token, app secret (App settings > Basic), the
   model and its API key (and the API address if you're not using
   OpenRouter), and press Save. Secrets are encrypted and never shown
   again; leave a field blank to keep what's saved.
5. **Webhook.** The settings page now shows a Callback URL and Verify
   token. Paste both into Meta under WhatsApp > Configuration, press Verify
   and save, then subscribe to the **messages** field.
6. **Try it.** From a verified phone, message the number, for example "Hi,
   is this still available? https://www.propertybook.co.zw/…". Within a few
   seconds Tadiwa replies, and the lead shows up in Leads with source
   WhatsApp. Answer a couple of questions, then say "can I view it on
   Thursday?". Tadiwa hands over and the agent gets the alert.

## Portal enquiry messages

Both portals send a ready-made message when someone taps WhatsApp on a
listing (with the price, location, type, references and link). Tadiwa reads
it, so the lead is never asked what it already says: it records the listing
and whether it's a rental or a sale on the lead, matches the CRM listing by
its Propertybook reference, and introduces itself as the agency (the lead
may think they are writing to the portal). It then asks only what the agent
needs, one question at a time, and offers a viewing within about four
messages:

- residential rental: move-in date, who will live there, viewing times;
- commercial rental: use, when they need it, viewing times;
- sale, stand or development: cash or finance, when they plan to buy,
  viewing or site visit times.

It doesn't ask for a budget when the listing shows a price.

## Handovers, returning leads and new enquiries

A handover means "an agent should follow this up", not "stop answering".

- **A team member is in the chat** (wrote to the lead, or pressed Take over,
  in the last 2 hours): Tadiwa stays quiet and the agent is notified of each
  message.
- **Nobody from the team is in the chat** (the handover hasn't been picked up
  yet, or the agent has been quiet for 2 hours): Tadiwa answers the lead's
  next message itself. It knows the chat was passed to the agent and why, so
  it reassures a lead who is waiting and helps with anything new. The agent
  gets a notification that Tadiwa picked it up, and anything the agent writes
  takes the chat over again.
- **Coming back after 12 hours or more**: Tadiwa welcomes them back without
  asking again what it already knows, and the per-chat reply limit starts
  again.
- **A different listing** (a new portal enquiry or link): it becomes the
  listing Tadiwa talks about; the earlier one stays on the lead's notes as
  "Earlier asked about".
- **A plain "hi" from a new number**: Tadiwa introduces itself and offers
  three buttons, "I saw a listing", "Looking to rent" and "Looking to buy"
  (typed answers work too). Someone browsing is asked three things (areas,
  budget, and move-in date or cash/finance), then handed to an agent with
  the reason "Browsing: send them options".
- **First reply**: Tadiwa introduces Venture Management in one line. If the
  WhatsApp profile name looks like a real name it greets them by it;
  otherwise it asks for their first name before anything else.
- If the model comes back with an empty answer, Tadiwa asks once more before
  handing over.

## Buttons, lists and listing cards

- When a question has a few clear answers (rent or buy, a budget band, when
  they want to move), Tadiwa shows them as options the lead can tap: up to
  three short ones as reply buttons, more as a list. The lead can still type
  their own answer.
- When the listing is in the CRM with photos, Tadiwa sends one listing card
  early on or when the lead asks for photos: the first photo, the title and
  a **View listing** button that opens the portal page. It never shows the
  address or price.

## Follow-up after 24 hours

WhatsApp only allows a free reply within 24 hours of the lead's last
message. After that the team can send an approved template from the lead's
WhatsApp tab (**Send follow-up**), once until the lead answers.

1. In WhatsApp Manager > Message templates, create a template (category
   Utility or Marketing), for example named `lead_follow_up`, body: "Hi
   {{1}}, are you still looking for a property? Reply here and we'll pick up
   where we left off." Keep exactly one variable, `{{1}}`, which becomes the
   lead's first name.
2. Once Meta approves it, put its name and language code (for example `en`)
   in Admin > WhatsApp > Follow-up message and save.

## Notes

- **Replies stopped?** Open Admin > WhatsApp. It shows the last message
  WhatsApp refused and why, and **Check connection** tries the saved Meta
  token and model key. The usual cause is the temporary token from API
  Setup, which expires after about a day: use a System User token with
  expiry set to Never.

- Messages are matched to the agency by the phone number id Meta sends with
  each one. Messages for a number no agency has connected are ignored (see
  the Convex logs).
- With "replies to new messages" switched off, messages still become leads
  and alert the agent, who replies from the lead's WhatsApp tab.
- WhatsApp only allows free-form replies within 24 hours of the lead's last
  message. After that the reply box explains why it's closed and offers
  the follow-up template above.
- While a person has the chat, Tadiwa stays quiet. If nobody from the team
  has replied for 12 hours and the lead writes again, Tadiwa sends one
  polite "your agent will be in touch" message.
- If the model call fails, the chat is handed over (reason "error") and the
  lead gets a polite holding message, so nobody is left without a reply.
- Each conversation stops getting AI replies after 40 and is handed over.
