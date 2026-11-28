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

Code: `convex/whatsappAgent.ts`, helpers and the prompt in
`convex/lib/whatsappAgent.ts`, chat view in
`src/components/leads/whatsapp-chat.tsx`.

## Test run with the Meta test number

1. **Meta app.** At developers.facebook.com, create an app of type
   Business and add the WhatsApp product. Under WhatsApp > API Setup you
   get a test number, its **Phone number ID**, and a temporary access
   token. For a token that doesn't expire, create a System User in Business
   Settings with the `whatsapp_business_messaging` permission.
2. **Recipients.** In API Setup, add and verify the phones you'll test from
   (up to 5 on the test number).
3. **Model.** Create an OpenRouter API key at openrouter.ai.
4. **Convex settings.** Run these against the deployment:

   ```sh
   npx convex env set WHATSAPP_ACCESS_TOKEN <token>
   npx convex env set WHATSAPP_PHONE_NUMBER_ID <phone number id>
   npx convex env set WHATSAPP_APP_SECRET <App settings > Basic > App secret>
   npx convex env set WHATSAPP_VERIFY_TOKEN <any long random string>
   npx convex env set LLM_API_KEY <OpenRouter key>
   npx convex env set WHATSAPP_ORG_SLUG <org slug>          # the org whose CRM gets the leads
   # Optional
   npx convex env set WHATSAPP_DEFAULT_AGENT_EMAIL <email>  # who gets leads with no listing agent
   npx convex env set LLM_MODEL openai/gpt-4o-mini          # any OpenRouter model
   ```

5. **Webhook.** In WhatsApp > Configuration, set the callback URL to
   `https://<deployment>.convex.site/whatsapp/webhook` and the verify token
   to the same `WHATSAPP_VERIFY_TOKEN`. Click Verify and save, then
   subscribe to the **messages** field.
6. **Try it.** From a verified phone, message the test number, for example
   "Hi, is this still available? https://www.propertybook.co.zw/…". Within
   a few seconds Tadiwa replies, and the lead shows up in Leads with source
   WhatsApp. Answer a couple of questions, then say "can I view it on
   Thursday?". Tadiwa hands over and the agent gets the alert.

## Notes

- If `WHATSAPP_ORG_SLUG` is missing on a deployment with several
  organisations, messages are logged as errors in the Convex logs and get no
  reply. Check the logs first if Tadiwa is silent.
- WhatsApp only allows free-form replies within 24 hours of the lead's last
  message. After that the reply box explains why it's closed. Message
  templates for later follow-ups are a next step.
- While a person has the chat, Tadiwa stays quiet. If nobody from the team
  has replied for 12 hours and the lead writes again, Tadiwa sends one
  polite "your agent will be in touch" message.
- If the model call fails, the chat is handed over (reason "error") and the
  lead gets a polite holding message, so nobody is left without a reply.
- Each conversation stops getting AI replies after 40 and is handed over.
