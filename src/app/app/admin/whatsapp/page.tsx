"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAction, useMutation, useQuery } from "convex/react";
import { Check, Copy, Loader2, Plus, Trash2 } from "lucide-react";
import { api } from "../../../../../convex/_generated/api";
import { Id } from "../../../../../convex/_generated/dataModel";
import { useAuth } from "@/hooks/useAuth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { animatedToast } from "@/components/ui/animated-toaster";
import { getErrorMessage } from "@/lib/errors";

type ModelOption = { label: string; model: string };
type CheckResult = { ok: boolean; detail: string };

type Form = {
  enabled: boolean;
  phoneNumberId: string;
  agentName: string;
  model: string;
  models: ModelOption[];
  llmBaseUrl: string;
  defaultAgentUserId: Id<"users"> | null;
  followUpTemplate: string;
  followUpLanguage: string;
  accessToken: string;
  appSecret: string;
  llmApiKey: string;
};

/**
 * Connect the agency's WhatsApp number to Tadiwa. Secrets are encrypted when
 * saved and never shown again: the fields only say whether each is saved.
 */
export default function WhatsAppSettingsPage() {
  const router = useRouter();
  const { user, isLoading: authLoading } = useAuth();
  const isAdmin = user?.role === "admin";
  const settings = useQuery(api.whatsappSettings.get, isAdmin ? {} : "skip");
  const users = useQuery(api.users.adminListUsers, isAdmin ? {} : "skip");
  const save = useMutation(api.whatsappSettings.save);
  const checkConnection = useAction(api.whatsappSettings.checkConnection);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<{ meta: CheckResult; model: CheckResult } | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!authLoading && !isAdmin) router.replace("/app/dashboard");
  }, [authLoading, isAdmin, router]);

  // Seed the form once; secrets always start blank.
  useEffect(() => {
    if (settings && !form) {
      setForm({
        enabled: settings.enabled,
        phoneNumberId: settings.phoneNumberId,
        agentName: settings.agentName,
        // A fresh setup starts on the first suggested model.
        model: settings.model || settings.models[0]?.model || "",
        models: settings.models,
        llmBaseUrl: settings.llmBaseUrl,
        defaultAgentUserId: settings.defaultAgentUserId,
        followUpTemplate: settings.followUpTemplate,
        followUpLanguage: settings.followUpLanguage,
        accessToken: "",
        appSecret: "",
        llmApiKey: "",
      });
    }
  }, [settings, form]);

  if (authLoading || !isAdmin || !settings || !form) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-8 w-8 animate-spin text-primary-ink" />
      </div>
    );
  }

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm({ ...form, [key]: value });

  const handleSave = async () => {
    setSaving(true);
    try {
      await save(form);
      setForm({ ...form, accessToken: "", appSecret: "", llmApiKey: "" });
      animatedToast.success("WhatsApp settings saved");
    } catch (err) {
      animatedToast.error(getErrorMessage(err, "Couldn't save the WhatsApp settings"));
    } finally {
      setSaving(false);
    }
  };

  const runCheck = async () => {
    setChecking(true);
    try {
      setCheck(await checkConnection({}));
    } catch (err) {
      animatedToast.error(getErrorMessage(err, "Couldn't check the connection"));
    } finally {
      setChecking(false);
    }
  };

  const agentName = form.agentName.trim() || settings.defaults.agentName;
  const activeUsers = (users ?? []).filter((u) => u.isActive);

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-h1">WhatsApp</h1>
          {settings.connected ? (
            <Badge variant="success">Connected</Badge>
          ) : (
            <Badge variant="neutral">Not connected</Badge>
          )}
        </div>
        <p className="text-sm text-text-muted">
          Connect your WhatsApp Business number so {agentName} can answer enquiries, add them as leads and hand them to
          your agents.
        </p>
      </div>

      {settings.lastSendError && (
        <Card className="border-warning/40">
          <CardContent className="p-4 text-sm space-y-1">
            <p className="font-medium">
              WhatsApp refused a message on{" "}
              {new Date(settings.lastSendError.at).toLocaleString(undefined, {
                day: "numeric",
                month: "short",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </p>
            <p className="text-text-muted break-words">{settings.lastSendError.error}</p>
            <p className="text-text-muted">
              An expired access token is the usual cause: save a permanent one below. On Meta&apos;s test number, the
              phone you message from must also be added under API Setup.
            </p>
          </CardContent>
        </Card>
      )}

      {!settings.canStoreSecrets && (
        <Card className="border-warning/40">
          <CardContent className="p-4 text-sm">
            This system can&apos;t store secrets yet. Ask LayerSync to set the encryption key, then come back here.
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <h2 className="text-h3">Meta WhatsApp Cloud API</h2>
          <p className="text-sm text-text-muted">
            From your app on developers.facebook.com, under WhatsApp &gt; API Setup.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <Field label="Phone number ID" hint="The long number shown next to your WhatsApp number, not the phone number itself.">
            <Input
              value={form.phoneNumberId}
              onChange={(e) => set("phoneNumberId", e.target.value)}
              placeholder="e.g. 106540352242922"
              inputMode="numeric"
            />
          </Field>
          <SecretField
            label="Access token"
            hint="A permanent token from a System User with whatsapp_business_messaging."
            saved={settings.saved.accessToken}
            value={form.accessToken}
            onChange={(v) => set("accessToken", v)}
          />
          <SecretField
            label="App secret"
            hint="App settings > Basic > App secret. Used to check that messages really come from Meta."
            saved={settings.saved.appSecret}
            value={form.appSecret}
            onChange={(v) => set("appSecret", v)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <h2 className="text-h3">{agentName}</h2>
          <p className="text-sm text-text-muted">The assistant that replies first, and who gets leads with no listing agent.</p>
        </CardHeader>
        <CardContent className="space-y-4">
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--primary-600)]"
              checked={form.enabled}
              onChange={(e) => set("enabled", e.target.checked)}
            />
            <span>
              <span className="font-medium">{agentName} replies to new messages</span>
              <span className="block text-text-muted">
                When off, messages still become leads and alert the agent, who replies from the lead&apos;s WhatsApp tab.
              </span>
            </span>
          </label>
          <ModelList
            agentName={agentName}
            models={form.models}
            active={form.model}
            onChange={(models, active) => setForm({ ...form, models, model: active })}
          />
          <SecretField
            label="Model API key"
            hint="From your provider, e.g. openrouter.ai > Keys. Pays for the replies."
            saved={settings.saved.llmApiKey}
            value={form.llmApiKey}
            onChange={(v) => set("llmApiKey", v)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="API address" hint="Leave blank for OpenRouter. Any OpenAI-compatible API works.">
              <Input
                value={form.llmBaseUrl}
                onChange={(e) => set("llmBaseUrl", e.target.value)}
                placeholder={settings.defaults.llmBaseUrl}
              />
            </Field>
            <Field label="Assistant name">
              <Input
                value={form.agentName}
                onChange={(e) => set("agentName", e.target.value)}
                placeholder={settings.defaults.agentName}
              />
            </Field>
          </div>
          <Field label="Leads with no listing agent go to">
            <Select
              value={form.defaultAgentUserId ?? ""}
              onChange={(e) => set("defaultAgentUserId", (e.target.value || null) as Id<"users"> | null)}
            >
              <option value="">The first admin</option>
              {activeUsers.map((u) => (
                <option key={u._id} value={u._id}>
                  {u.fullName || u.name || u.email}
                </option>
              ))}
            </Select>
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <h2 className="text-h3">Follow-up message</h2>
          <p className="text-sm text-text-muted">
            WhatsApp only allows free replies within 24 hours of the lead&apos;s last message. After that, your team can
            send this approved template from the lead&apos;s WhatsApp tab. Create it in WhatsApp Manager &gt; Message
            templates, for example: &quot;Hi {"{{1}}"}, are you still looking for a property? Reply here and we&apos;ll pick up
            where we left off.&quot; {"{{1}}"} becomes the lead&apos;s first name.
          </p>
        </CardHeader>
        <CardContent>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Template name" hint="Exactly as approved, e.g. lead_follow_up. Leave blank to turn this off.">
              <Input
                value={form.followUpTemplate}
                onChange={(e) => set("followUpTemplate", e.target.value)}
                placeholder="lead_follow_up"
                className="font-mono text-xs"
              />
            </Field>
            <Field label="Template language" hint="The language code it was approved in.">
              <Input
                value={form.followUpLanguage}
                onChange={(e) => set("followUpLanguage", e.target.value)}
                placeholder="en"
                className="font-mono text-xs"
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" onClick={runCheck} disabled={checking}>
          {checking ? "Checking…" : "Check connection"}
        </Button>
        <Button onClick={handleSave} disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
      {check && (
        <Card>
          <CardContent className="p-4 space-y-2 text-sm">
            <CheckRow label="Meta WhatsApp" result={check.meta} />
            <CheckRow label="Model" result={check.model} />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <h2 className="text-h3">Webhook</h2>
          <p className="text-sm text-text-muted">
            In Meta, open WhatsApp &gt; Configuration, paste these two values, press Verify and save, then subscribe to
            the <span className="font-medium text-text">messages</span> field.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          {settings.verifyToken && settings.webhookUrl ? (
            <>
              <CopyField label="Callback URL" value={settings.webhookUrl} />
              <CopyField label="Verify token" value={settings.verifyToken} />
            </>
          ) : (
            <p className="text-sm text-text-muted">Save your phone number ID first and these will appear here.</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * The models the agency keeps on hand. Switching is picking another row;
 * rows can be renamed, changed or removed, and any model with tool calling
 * can be added.
 */
function ModelList({
  agentName,
  models,
  active,
  onChange,
}: {
  agentName: string;
  models: ModelOption[];
  active: string;
  onChange: (models: ModelOption[], active: string) => void;
}) {
  const update = (i: number, patch: Partial<ModelOption>) => {
    const next = models.map((m, j) => (j === i ? { ...m, ...patch } : m));
    // Editing the active row's id keeps it active.
    const nextActive = patch.model !== undefined && models[i].model === active ? patch.model : active;
    onChange(next, nextActive);
  };
  const remove = (i: number) => {
    const next = models.filter((_, j) => j !== i);
    onChange(next, models[i].model === active ? (next[0]?.model ?? "") : active);
  };
  return (
    <div className="space-y-2">
      <Label>Model</Label>
      <p className="text-xs text-text-muted">
        Pick the one {agentName} uses. Any model that supports tool calling works, named the way your provider names it
        (on OpenRouter, like deepseek/deepseek-v4.1-flash).
      </p>
      <div className="space-y-2" role="radiogroup" aria-label="Active model">
        {models.map((m, i) => {
          const isActive = !!m.model && m.model === active;
          return (
            <div
              key={i}
              className={`flex flex-wrap items-center gap-2 rounded-[10px] border p-2 sm:flex-nowrap ${
                isActive ? "border-primary-600 bg-primary-soft" : "border-border"
              }`}
            >
              <input
                type="radio"
                name="active-model"
                className="h-4 w-4 shrink-0 accent-[var(--primary-600)]"
                checked={isActive}
                disabled={!m.model.trim()}
                onChange={() => onChange(models, m.model)}
                aria-label={`Use ${m.label || m.model}`}
              />
              <Input
                className="min-w-0 flex-1 sm:max-w-[200px]"
                value={m.label}
                onChange={(e) => update(i, { label: e.target.value })}
                placeholder="Name"
                aria-label="Model name"
              />
              <Input
                className="min-w-0 flex-[2] font-mono text-xs"
                value={m.model}
                onChange={(e) => update(i, { model: e.target.value })}
                placeholder="provider/model-id"
                aria-label="Model id"
              />
              <Button variant="secondary" onClick={() => remove(i)} aria-label={`Remove ${m.label || "model"}`}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>
      <Button variant="secondary" onClick={() => onChange([...models, { label: "", model: "" }], active)}>
        <Plus className="mr-1 h-4 w-4" /> Add a model
      </Button>
    </div>
  );
}

function CheckRow({ label, result }: { label: string; result: CheckResult }) {
  return (
    <div className="flex items-start gap-2">
      <Badge variant={result.ok ? "success" : "danger"}>{result.ok ? "OK" : "Problem"}</Badge>
      <p className="min-w-0 break-words">
        <span className="font-medium">{label}: </span>
        <span className="text-text-muted">{result.detail}</span>
      </p>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-text-muted">{hint}</p> : null}
    </div>
  );
}

function SecretField({
  label,
  hint,
  saved,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  saved: boolean;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} hint={hint}>
      <div className="relative">
        <Input
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={saved ? "Saved. Type a new one to replace it" : "Paste it here"}
        />
        {saved && !value ? (
          <Check className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--status-success-fg)]" />
        ) : null}
      </div>
    </Field>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      animatedToast.error("Couldn't copy. Select the text and copy it instead.");
    }
  };
  return (
    <Field label={label}>
      <div className="flex gap-2">
        <Input readOnly value={value} onFocus={(e) => e.target.select()} className="font-mono text-xs" />
        <Button variant="secondary" onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </Button>
      </div>
    </Field>
  );
}
