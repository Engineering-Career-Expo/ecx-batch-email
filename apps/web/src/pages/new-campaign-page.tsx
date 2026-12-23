import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useNavigate } from "react-router";
import { AlertCircle, ArrowLeft, Check, Eye, FileText, Loader2, Sparkles } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCurrentUser } from "@/hooks/use-auth";
import { useCreateCampaign } from "@/hooks/use-campaigns";
import { useTemplatePreview, useTemplates } from "@/hooks/use-templates";
import { useTracks } from "@/hooks/use-tracks";
import { ApiError, getFieldErrors } from "@/lib/api";
import { cn, isEmail } from "@/lib/utils";
import type { TemplateSummary } from "@/types/api";

const NO_TRACK = "none";
const fieldClass = "h-11 rounded-xl border-slate-200 bg-white px-3.5 shadow-none focus-visible:ring-2 focus-visible:ring-primary/30";

export function NewCampaignPage() {
  const navigate = useNavigate();
  const user = useCurrentUser().data?.user;
  const tracks = useTracks();
  const createCampaign = useCreateCampaign();

  const isLead = user?.role === "TRACK_LEAD";
  const trackOptions = (tracks.data ?? []).filter((track) => !isLead || user.trackIds.includes(track.id));
  const defaultTrack = isLead && trackOptions.length === 1 ? trackOptions[0].id : "";

  const [name, setName] = useState("");
  const [trackChoice, setTrackChoice] = useState("");
  const [templateId, setTemplateId] = useState<string>();
  const [customSender, setCustomSender] = useState(false);
  const [fromName, setFromName] = useState("");
  const [fromEmail, setFromEmail] = useState("");
  const [replyToEmail, setReplyToEmail] = useState("");
  const [submitted, setSubmitted] = useState(false);

  const trackValue = trackChoice || defaultTrack;
  const trackId = trackValue && trackValue !== NO_TRACK ? trackValue : null;
  const templates = useTemplates(trackId, trackValue !== "");
  const usableTemplates = (templates.data ?? []).filter(
    (template) => template.latestVersion !== null && (trackId !== null || template.trackId === null),
  );
  const selectedTemplate = usableTemplates.find((template) => template.id === templateId);
  const preview = useTemplatePreview(selectedTemplate?.id, trackId);

  const nameError = submitted && name.trim() === "" ? "Give the campaign a name." : undefined;
  const trackError = submitted && trackValue === "" ? "Choose who this campaign is for." : undefined;
  const templateError = submitted && !selectedTemplate ? "Pick a template." : undefined;
  const serverErrors = senderErrors(createCampaign.error);
  const fromNameError = customSender ? serverErrors.fromName : undefined;
  const fromEmailError = customSender ? emailError(submitted, fromEmail) ?? serverErrors.fromEmail : undefined;
  const replyToError = customSender ? emailError(submitted, replyToEmail) ?? serverErrors.replyToEmail : undefined;
  const hasSenderError = [fromNameError, fromEmailError, replyToError].some((error) => error !== undefined);

  function editSender(set: (value: string) => void, value: string) {
    set(value);
    if (createCampaign.isError) createCampaign.reset();
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitted(true);
    const sendersValid = !customSender || [fromEmail, replyToEmail].every((value) => !emailError(true, value));
    if (name.trim() === "" || trackValue === "" || !selectedTemplate || !sendersValid) return;
    createCampaign.mutate(
      {
        name: name.trim(),
        templateId: selectedTemplate.id,
        trackId,
        ...(customSender && { fromName, fromEmail, replyToEmail }),
      },
      { onSuccess: ({ campaign }) => navigate(`/campaigns/${campaign.id}`) },
    );
  }

  if (isLead && user.trackIds.length === 0) return <Navigate to="/campaigns" replace />;

  return (
    <div className="space-y-6">
      <Link to="/campaigns" className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-slate-900">
        <ArrowLeft className="h-4 w-4" />
        Campaigns
      </Link>
      <PageHeader title="New campaign" description="Choose who it's for and the email they'll get. You'll add recipients next." />

      <form noValidate onSubmit={onSubmit} className="grid gap-6 lg:grid-cols-2 lg:items-start">
        <div className="space-y-6 lg:col-start-1">
          <FormSection step={1} title="Details">
            <div className="space-y-2">
              <Label htmlFor="campaign-name">Campaign name</Label>
              <Input
                id="campaign-name"
                value={name}
                maxLength={200}
                placeholder="e.g. Bootcamp week 1 reminder"
                onChange={(event) => setName(event.target.value)}
                aria-invalid={nameError !== undefined}
                aria-describedby={nameError ? "campaign-name-error" : undefined}
                className={cn(fieldClass, nameError && "border-ecx-red")}
              />
              <FieldError id="campaign-name-error" message={nameError} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="campaign-track">Who is it for?</Label>
              <Select
                value={trackValue}
                onValueChange={(value) => {
                  setTrackChoice(value);
                  setTemplateId(undefined);
                }}
              >
                <SelectTrigger
                  id="campaign-track"
                  aria-invalid={trackError !== undefined}
                  aria-describedby={trackError ? "campaign-track-error" : undefined}
                  className={cn(fieldClass, "text-left", trackError && "border-ecx-red")}
                >
                  <SelectValue placeholder={tracks.isPending ? "Loading tracks…" : "Choose a track"} />
                </SelectTrigger>
                <SelectContent className="rounded-xl">
                  {!isLead && <SelectItem value={NO_TRACK}>All of ECX (no track)</SelectItem>}
                  {trackOptions.map((track) => (
                    <SelectItem key={track.id} value={track.id}>
                      {track.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldError id="campaign-track-error" message={trackError} />
            </div>
          </FormSection>

          <FormSection step={2} title="Template">
            {trackValue === "" ? (
              <p className="rounded-2xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
                Choose who it's for first, then pick a template.
              </p>
            ) : templates.isPending ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {[0, 1, 2, 3].map((index) => (
                  <div key={index} className="h-28 animate-pulse rounded-2xl bg-slate-100" />
                ))}
              </div>
            ) : templates.isError ? (
              <ErrorNote message={errorMessage(templates.error)} />
            ) : usableTemplates.length === 0 ? (
              <p className="rounded-2xl bg-slate-50 px-4 py-6 text-center text-sm text-slate-500">
                No templates are ready for this track yet.
              </p>
            ) : (
              <fieldset aria-describedby={templateError ? "campaign-template-error" : undefined}>
                <legend className="sr-only">Template</legend>
                <div className="grid gap-3 sm:grid-cols-2">
                  {usableTemplates.map((template) => (
                    <TemplateOption
                      key={template.id}
                      template={template}
                      checked={template.id === selectedTemplate?.id}
                      onSelect={() => setTemplateId(template.id)}
                    />
                  ))}
                </div>
              </fieldset>
            )}
            <FieldError id="campaign-template-error" message={templateError} />
          </FormSection>

          <FormSection step={3} title="Sender" hint="Optional">
            <label className="group flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={customSender}
                onChange={(event) => setCustomSender(event.target.checked)}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className="mt-0.5 flex h-6 w-11 shrink-0 items-center rounded-full bg-slate-200 p-0.5 transition-colors peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-primary/30"
              >
                <span className="h-5 w-5 rounded-full bg-white shadow transition-transform group-has-[:checked]:translate-x-5" />
              </span>
              <span className="text-sm">
                <span className="block font-medium">Use a different sender</span>
                <span className="text-slate-500">Leave off to send from the default ECX address.</span>
              </span>
            </label>
            {customSender && (
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="from-name">From name</Label>
                  <Input
                    id="from-name"
                    value={fromName}
                    maxLength={100}
                    placeholder="ECX Team"
                    onChange={(event) => editSender(setFromName, event.target.value)}
                    aria-invalid={fromNameError !== undefined}
                    aria-describedby={fromNameError ? "from-name-error" : undefined}
                    className={cn(fieldClass, fromNameError && "border-ecx-red")}
                  />
                  <FieldError id="from-name-error" message={fromNameError} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="from-email">From email</Label>
                  <Input
                    id="from-email"
                    type="email"
                    value={fromEmail}
                    maxLength={254}
                    placeholder="team@ecx.com.ng"
                    onChange={(event) => editSender(setFromEmail, event.target.value)}
                    aria-invalid={fromEmailError !== undefined}
                    aria-describedby={fromEmailError ? "from-email-error" : undefined}
                    className={cn(fieldClass, fromEmailError && "border-ecx-red")}
                  />
                  <FieldError id="from-email-error" message={fromEmailError} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="reply-to">Reply-to email</Label>
                  <Input
                    id="reply-to"
                    type="email"
                    value={replyToEmail}
                    maxLength={254}
                    placeholder="hello@ecx.com.ng"
                    onChange={(event) => editSender(setReplyToEmail, event.target.value)}
                    aria-invalid={replyToError !== undefined}
                    aria-describedby={replyToError ? "reply-to-error" : undefined}
                    className={cn(fieldClass, replyToError && "border-ecx-red")}
                  />
                  <FieldError id="reply-to-error" message={replyToError} />
                </div>
                <p className="text-xs text-slate-500 sm:col-span-2">Blank fields use the default.</p>
              </div>
            )}
          </FormSection>
        </div>

        <aside className="lg:sticky lg:top-6 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          <EmailPreview
            template={selectedTemplate}
            subject={preview.data?.subject}
            html={preview.data?.html}
            missing={preview.data?.missingVariables ?? []}
            loading={preview.isFetching && !preview.data}
            error={preview.isError ? errorMessage(preview.error) : undefined}
          />
        </aside>

        <div className="space-y-4 lg:col-start-1">
          {createCampaign.isError && (
            <ErrorNote message={hasSenderError ? "Check the sender details above." : errorMessage(createCampaign.error)} />
          )}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button asChild variant="outline" className="h-11 rounded-xl bg-white px-5">
              <Link to="/campaigns">Cancel</Link>
            </Button>
            <Button type="submit" disabled={createCampaign.isPending} className="h-11 rounded-xl px-6 shadow-lg shadow-primary/25">
              {createCampaign.isPending ? <Loader2 className="animate-spin" /> : <Sparkles />}
              {createCampaign.isPending ? "Creating…" : "Create campaign"}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}

function FormSection({ step, title, hint, children }: { step: number; title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-5 rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
      <div className="flex items-center gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ecx-navy text-sm font-semibold text-white">
          {step}
        </span>
        <h2 className="text-lg font-semibold">{title}</h2>
        {hint && <span className="ml-auto text-right text-xs text-slate-500">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

function TemplateOption({ template, checked, onSelect }: { template: TemplateSummary; checked: boolean; onSelect: () => void }) {
  return (
    <label
      className={cn(
        "relative flex cursor-pointer flex-col rounded-2xl border p-4 transition-all has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/30",
        checked ? "border-primary bg-primary/5 shadow-sm" : "border-slate-200 hover:border-slate-300 hover:bg-slate-50",
      )}
    >
      <input type="radio" name="template" value={template.id} checked={checked} onChange={onSelect} className="sr-only" />
      <span className="flex items-start gap-3">
        <span className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-xl", checked ? "bg-primary text-white" : "bg-slate-100 text-slate-500")}>
          <FileText className="h-4 w-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold leading-snug">{template.name}</span>
          {template.description && <span className="mt-1 line-clamp-2 block text-xs text-slate-500">{template.description}</span>}
        </span>
        <span
          aria-hidden
          className={cn(
            "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
            checked ? "border-primary bg-primary text-white" : "border-slate-300",
          )}
        >
          {checked && <Check className="h-3 w-3" strokeWidth={3} />}
        </span>
      </span>
    </label>
  );
}

interface EmailPreviewProps {
  template?: TemplateSummary;
  subject?: string;
  html?: string;
  missing: string[];
  loading: boolean;
  error?: string;
}

function EmailPreview({ template, subject, html, missing, loading, error }: EmailPreviewProps) {
  const columns = template?.latestVersion?.requiredVariables ?? [];
  return (
    <section aria-label="Email preview" className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-2 border-b border-slate-100 px-5 py-4">
        <Eye className="h-4 w-4 text-primary" />
        <h2 className="font-semibold">Preview</h2>
        <span className="ml-auto flex gap-1.5" aria-hidden>
          <span className="h-2.5 w-2.5 rounded-full bg-ecx-red/70" />
          <span className="h-2.5 w-2.5 rounded-full bg-ecx-yellow/70" />
          <span className="h-2.5 w-2.5 rounded-full bg-ecx-blue/70" />
        </span>
      </div>
      {!template ? (
        <div className="flex h-72 flex-col items-center justify-center gap-3 px-6 text-center lg:h-[520px]">
          <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            <FileText className="h-6 w-6" />
          </span>
          <p className="font-medium">Pick a template to see the email</p>
          <p className="max-w-xs text-sm text-slate-500">You'll see it here with sample details filled in.</p>
        </div>
      ) : error ? (
        <div className="p-5">
          <ErrorNote message={error} />
        </div>
      ) : (
        <>
          <div className="space-y-1 border-b border-slate-100 bg-slate-50/70 px-5 py-3 text-sm">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-400">Subject</p>
            {loading ? <div className="h-4 w-2/3 animate-pulse rounded-full bg-slate-200" /> : <p className="font-medium">{subject}</p>}
          </div>
          {loading || !html ? (
            <div className="h-[420px] animate-pulse bg-slate-100 lg:h-[480px]" />
          ) : (
            <EmailFrame html={html} />
          )}
          {(columns.length > 0 || missing.length > 0) && (
            <div className="space-y-2 border-t border-slate-100 px-5 py-4">
              {columns.length > 0 && (
                <>
                  <p className="text-sm font-medium">Columns your sheet needs</p>
                  <div className="flex flex-wrap gap-1.5">
                    {columns.map((column) => (
                      <code key={column} className="rounded-lg bg-slate-100 px-2 py-1 text-xs text-slate-700">
                        {column}
                      </code>
                    ))}
                  </div>
                </>
              )}
              {missing.length > 0 && (
                <p className="text-xs text-amber-700">Shown blank in this preview: {missing.join(", ")}.</p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function EmailFrame({ html }: { html: string }) {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const fit = () => {
      const root = frame.contentDocument?.documentElement;
      if (root) frame.style.height = `${Math.ceil(root.getBoundingClientRect().height)}px`;
    };
    let width = 0;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      fit();
    });
    observer.observe(frame);
    frame.addEventListener("load", fit);
    return () => {
      observer.disconnect();
      frame.removeEventListener("load", fit);
    };
  }, []);

  return (
    <iframe
      ref={frameRef}
      title="Email preview"
      sandbox="allow-same-origin"
      srcDoc={html}
      className="block h-[420px] max-h-[640px] w-full bg-white"
    />
  );
}

function FieldError({ id, message }: { id?: string; message?: string }) {
  if (!message) return null;
  return (
    <p id={id} className="text-sm text-ecx-red">
      {message}
    </p>
  );
}

function ErrorNote({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-start gap-2.5 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <p>{message}</p>
    </div>
  );
}

function emailError(submitted: boolean, value: string): string | undefined {
  return submitted && value.trim() !== "" && !isEmail(value.trim()) ? "Enter a valid email address." : undefined;
}

function senderErrors(error: unknown): { fromName?: string; fromEmail?: string; replyToEmail?: string } {
  if (!(error instanceof ApiError)) return {};
  const { reason } = (error.details ?? {}) as { reason?: string };
  if (reason === "SENDER_DOMAIN_NOT_ALLOWED") return { fromEmail: error.message };
  const fields = getFieldErrors(error);
  return {
    fromName: fields.fromName && "Use letters, numbers and normal punctuation only.",
    fromEmail: fields.fromEmail && "Enter a valid email address.",
    replyToEmail: fields.replyToEmail && "Enter a valid email address.",
  };
}

function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : "Something went wrong. Please try again.";
}
