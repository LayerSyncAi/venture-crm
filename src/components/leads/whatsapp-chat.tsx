"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "../../../convex/_generated/api";
import { Id } from "../../../convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";

/**
 * The lead's WhatsApp chat with Tadiwa (convex/whatsappAgent.ts). Staff see
 * every message, take over when Tadiwa hands the lead to them, reply from
 * here, and hand the chat back when they're done.
 */
export function WhatsAppChat({ leadId }: { leadId: Id<"leads"> }) {
  const chat = useQuery(api.whatsappAgent.forLead, { leadId });
  const takeOver = useMutation(api.whatsappAgent.takeOver);
  const handBack = useMutation(api.whatsappAgent.handBack);
  const sendReply = useMutation(api.whatsappAgent.sendStaffReply);
  const retrySend = useMutation(api.whatsappAgent.retrySend);
  const sendFollowUp = useMutation(api.whatsappAgent.sendFollowUp);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const count = chat?.messages.length ?? 0;
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [count]);

  // The 24-hour reply window closes on its own; check the clock each minute
  // so the reply box doesn't stay open after it.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  if (chat === undefined) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }
  if (chat === null) {
    return (
      <Card className="p-5">
        <p className="text-sm text-text-muted">This lead hasn&apos;t messaged the company WhatsApp number yet.</p>
      </Card>
    );
  }

  const withPerson = chat.mode === "human";
  const canReply = chat.windowOpen && (!chat.windowClosesAt || now < chat.windowClosesAt);

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    try {
      await fn();
      if (done) toast.success(done);
    } catch (error) {
      toast.error(error instanceof Error ? error.message.replace(/^.*ConvexError: /, "").split("\n")[0] : "Something went wrong");
    }
  };

  const send = async () => {
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    await run(async () => {
      await sendReply({ conversationId: chat._id, body });
      setDraft("");
    });
    setSending(false);
  };

  return (
    <div className="space-y-4">
      {/* Who is replying right now */}
      <Card className={`p-4 ${withPerson ? "border-warning/40" : ""}`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <p className="text-sm font-semibold">
              {withPerson ? "A person is handling this chat" : `${chat.agentName} is replying`}
            </p>
            {withPerson && chat.handoverSummary ? (
              <p className="text-sm text-text-muted">
                {chat.handoverLabel ? <span className="font-medium text-text">{chat.handoverLabel}. </span> : null}
                {chat.handoverSummary}
              </p>
            ) : (
              <p className="text-sm text-text-muted">
                {withPerson
                  ? `${chat.agentName} has stopped replying until you hand the chat back.`
                  : `${chat.agentName} qualifies the lead and alerts you when they need a person.`}
              </p>
            )}
            {chat.listingUrl ? (
              <a
                href={chat.listingUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-block text-xs text-primary-ink underline underline-offset-2 break-all"
              >
                Listing they asked about
              </a>
            ) : null}
          </div>
          {withPerson ? (
            <Button variant="secondary" size="sm" onClick={() => run(() => handBack({ conversationId: chat._id }), `Handed back to ${chat.agentName}`)}>
              Hand back to {chat.agentName}
            </Button>
          ) : (
            <Button variant="secondary" size="sm" onClick={() => run(() => takeOver({ conversationId: chat._id }), "You have the chat")}>
              Take over
            </Button>
          )}
        </div>
      </Card>

      {/* Messages */}
      <Card className="p-4">
        <div className="max-h-[480px] space-y-2 overflow-y-auto pr-1">
          {chat.messages.map((m) => {
            const mine = m.direction === "out";
            const who = m.sender === "lead" ? null : m.sender === "ai" ? chat.agentName : (m.senderName ?? "Team");
            return (
              <div key={m._id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                <div
                  className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm ${
                    mine ? "bg-primary-soft text-text rounded-br-md" : "bg-surface-2 text-text rounded-bl-md"
                  }`}
                >
                  {who ? <p className="mb-0.5 text-[11px] font-medium text-text-muted">{who}</p> : null}
                  {m.mediaUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={m.mediaUrl} alt="" className="mb-1.5 max-h-40 w-full rounded-lg object-cover" />
                  ) : null}
                  <p className="whitespace-pre-wrap break-words">
                    {m.body || <span className="italic text-text-muted">Sent a {m.type === "audio" ? "voice note" : m.type}</span>}
                  </p>
                  {m.linkUrl ? (
                    <a href={m.linkUrl} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs text-primary-ink underline underline-offset-2">
                      View listing
                    </a>
                  ) : null}
                  {m.choices?.length ? (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {m.choices.map((choice) => (
                        <span key={choice} className="rounded-full border border-border bg-surface-raised px-2 py-0.5 text-xs text-text-muted">
                          {choice}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <p className="mt-1 text-right text-[11px] text-text-muted">
                    {new Date(m.createdAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
                    {mine && m.status ? ` · ${m.status === "sending" ? "sending…" : m.status}` : ""}
                  </p>
                  {m.status === "failed" ? (
                    <p className="mt-1 text-xs text-danger">
                      Not sent{m.error ? `: ${m.error}` : ""}.{" "}
                      <button className="underline" onClick={() => run(() => retrySend({ messageId: m._id }))}>
                        Try again
                      </button>
                    </p>
                  ) : null}
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>
      </Card>

      {/* Reply */}
      <Card className="p-4 space-y-2">
        {canReply ? (
          <>
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
              }}
              placeholder={withPerson ? "Reply on WhatsApp…" : `Reply on WhatsApp (this takes the chat over from ${chat.agentName})…`}
              className="min-h-[80px]"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-text-muted">
                {chat.windowClosesAt
                  ? `You can reply here until ${new Date(chat.windowClosesAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}.`
                  : ""}
              </span>
              <Button onClick={send} disabled={sending || !draft.trim()}>
                {sending ? "Sending…" : "Send"}
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-text-muted">
              It&apos;s been more than 24 hours since this lead last wrote, so WhatsApp won&apos;t allow a free reply.
              {chat.followUpTemplate
                ? " Send your follow-up message to restart the chat, or call them."
                : " Call them, or ask an admin to add a follow-up template in Admin > WhatsApp."}
            </p>
            {chat.followUpTemplate ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => run(() => sendFollowUp({ conversationId: chat._id }), "Follow-up sent")}
              >
                Send follow-up
              </Button>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  );
}
