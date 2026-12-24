import { useRef, useState, type DragEvent } from "react";
import { Download, FileSpreadsheet, Loader2, UploadCloud, X } from "lucide-react";
import { ErrorNote } from "@/components/error-note";
import { FilterPills, type FilterOption } from "@/components/filter-pills";
import { Button } from "@/components/ui/button";
import { UploadReportView } from "@/components/campaign/upload-report";
import { useUploadRecipients, type UploadMode } from "@/hooks/use-campaigns";
import { useTemplatePreview, useTemplates } from "@/hooks/use-templates";
import { ApiError, getErrorReason } from "@/lib/api";
import { formatFileSize } from "@/lib/format";
import { recipientErrorMessage } from "@/lib/recipient-errors";
import { cn } from "@/lib/utils";
import type { Campaign, UploadReport } from "@/types/api";

const MODES: FilterOption<UploadMode>[] = [
  { value: "append", label: "Add to the list" },
  { value: "replace", label: "Replace the list" },
];

const MAX_BYTES = 4 * 1024 * 1024;
const ACCEPTED = [".csv", ".xlsx"];
const SAMPLE_PEOPLE = [
  ["ada@example.com", "Ada Okafor"],
  ["tunde@example.com", "Tunde Bello"],
];

function checkFile(file: File): string | undefined {
  const name = file.name.toLowerCase();
  if (!ACCEPTED.some((extension) => name.endsWith(extension))) return "Upload a .csv or .xlsx file.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_BYTES) return `That file is ${formatFileSize(file.size)}. The limit is 4 MB, so split it into smaller files.`;
  return undefined;
}

function csvCell(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function sampleCsv(columns: string[], sampleData: Record<string, unknown> = {}): string {
  const header = ["email", "full_name", ...columns];
  const rows = SAMPLE_PEOPLE.map((person) => [...person, ...columns.map((column) => sampleData[column])]);
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

function rejectedRows(error: unknown): Omit<UploadReport, "uploadId"> | undefined {
  if (!(error instanceof ApiError) || getErrorReason(error) !== "REPLACE_EMPTY") return undefined;
  const report = error.details as Partial<UploadReport>;
  return Array.isArray(report.rowIssues) ? (report as Omit<UploadReport, "uploadId">) : undefined;
}

function downloadSample(csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "ecx-recipients-sample.csv";
  link.click();
  URL.revokeObjectURL(url);
}

export function UploadPanel({ campaign }: { campaign: Campaign }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const [mode, setMode] = useState<UploadMode>("append");
  const upload = useUploadRecipients(campaign.id);
  const templates = useTemplates(campaign.trackId);
  const template = templates.data?.find((item) => item.latestVersion?.id === campaign.templateVersionId);
  const columns = template?.latestVersion?.requiredVariables ?? [];
  const preview = useTemplatePreview(columns.length > 0 ? template?.id : undefined, campaign.trackId);
  const hasRecipients = campaign.totalRecipients > 0;
  const replacing = hasRecipients && mode === "replace";
  const rejected = rejectedRows(upload.error);

  function choose(next: File | undefined) {
    upload.reset();
    setFile(next);
    setFileError(next ? checkFile(next) : undefined);
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    choose(event.dataTransfer.files[0]);
  }

  function clear() {
    setFile(undefined);
    setFileError(undefined);
    if (inputRef.current) inputRef.current.value = "";
  }

  function submit() {
    if (!file || fileError) return;
    upload.mutate(
      { file, mode: replacing ? "replace" : "append" },
      {
        onSuccess: () => {
          clear();
          setMode("append");
        },
      },
    );
  }

  return (
    <div className="space-y-4">
      {upload.data && <UploadReportView report={upload.data} />}

      {hasRecipients && (
        <div className="space-y-2">
          <FilterPills
            label="What to do with the file"
            options={MODES}
            value={mode}
            onChange={(value) => {
              upload.reset();
              setMode(value);
            }}
          />
          {replacing && (
            <p className="text-sm text-amber-700">
              Everyone on the current list is removed and replaced with the people in this file. If the file has no valid rows, the old list
              stays.
            </p>
          )}
        </div>
      )}

      <label
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
        className={cn(
          "flex cursor-pointer flex-col items-center rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/30",
          dragging ? "border-primary bg-primary/5" : "border-slate-200 bg-slate-50/60 hover:border-primary/40 hover:bg-primary/5",
        )}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          className="sr-only"
          onChange={(event) => choose(event.target.files?.[0])}
        />
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-white text-primary shadow-sm">
          <UploadCloud className="h-6 w-6" />
        </span>
        <span className="mt-3 font-medium">
          <span className="text-primary">Choose a file</span> or drag it here
        </span>
        <span className="mt-1 text-sm text-slate-500">CSV or Excel (.xlsx), up to 4 MB</span>
      </label>

      {file && (
        <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
            <FileSpreadsheet className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{file.name}</span>
            <span className="text-xs text-slate-500">{formatFileSize(file.size)}</span>
          </span>
          <Button type="button" variant="ghost" size="icon" aria-label="Remove file" onClick={clear} disabled={upload.isPending}>
            <X />
          </Button>
        </div>
      )}

      {fileError && <ErrorNote message={fileError} />}
      {upload.isError && <ErrorNote message={recipientErrorMessage(upload.error)} />}
      {rejected && <UploadReportView report={rejected} />}

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <button type="button" onClick={() => downloadSample(sampleCsv(columns, preview.data?.sampleData))} className="inline-flex items-center justify-center gap-1.5 text-sm font-medium text-slate-500 hover:text-primary">
          <Download className="h-4 w-4" />
          Download a sample file
        </button>
        <Button
          type="button"
          onClick={submit}
          disabled={!file || fileError !== undefined || upload.isPending}
          className="h-11 rounded-xl px-5"
        >
          {upload.isPending ? <Loader2 className="animate-spin" /> : <UploadCloud />}
          {upload.isPending ? "Checking your list…" : replacing ? "Replace the list" : hasRecipients ? "Add these recipients" : "Upload recipients"}
        </Button>
      </div>
      <div className="space-y-2 text-xs text-slate-500">
        <p>
          Your sheet needs an <Column name="email" /> column. A <Column name="full_name" /> column is optional. Adding to the list skips anyone already
          on it.
        </p>
        {columns.length > 0 && (
          <p>
            This template also uses{" "}
            {columns.map((column, index) => (
              <span key={column}>
                {index > 0 && (index === columns.length - 1 ? " and " : ", ")}
                <Column name={column} />
              </span>
            ))}
            . Add {columns.length === 1 ? "that column" : "those columns"} too, or that part of the email will be blank.
          </p>
        )}
      </div>
    </div>
  );
}

function Column({ name }: { name: string }) {
  return <code className="rounded bg-slate-100 px-1 text-slate-700">{name}</code>;
}
