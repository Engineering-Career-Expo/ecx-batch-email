import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RowIssueType, UploadReport } from "@/types/api";

const issueLabels: Record<RowIssueType, { label: string; className: string }> = {
  INVALID_EMAIL: { label: "Invalid email", className: "bg-red-50 text-red-700" },
  DUPLICATE: { label: "Duplicate", className: "bg-amber-50 text-amber-700" },
  SUPPRESSED: { label: "Suppressed", className: "bg-slate-100 text-slate-600" },
  SYSTEM_ERROR: { label: "Couldn't read", className: "bg-red-50 text-red-700" },
};

export function UploadReportView({ report }: { report: Omit<UploadReport, "uploadId"> }) {
  const stats = [
    { label: "Added", value: report.rowsValid, className: "text-emerald-600" },
    { label: "Invalid", value: report.rowsInvalid, className: "text-ecx-red" },
    { label: "Duplicates", value: report.rowsDuplicate, className: "text-amber-600" },
    { label: "Suppressed", value: report.rowsSuppressed, className: "text-slate-600" },
  ];

  const noneAdded = report.rowsValid === 0;
  const Icon = noneAdded ? AlertTriangle : CheckCircle2;

  return (
    <section
      aria-label="Upload result"
      className={cn("space-y-4 rounded-2xl border p-4", noneAdded ? "border-amber-200 bg-amber-50/60" : "border-emerald-200 bg-emerald-50/50")}
    >
      <div className="flex items-start gap-3">
        <Icon className={cn("mt-0.5 h-5 w-5 shrink-0", noneAdded ? "text-amber-600" : "text-emerald-600")} />
        <div>
          <p className="font-medium">
            {formatNumber(report.rowsValid)} of {formatNumber(report.rowsTotal)} rows added
          </p>
          <p className="text-sm text-slate-500">
            {noneAdded
              ? "No one was added. Fix the rows below and upload the file again."
              : report.rowIssues.length > 0
                ? "The rows below were skipped."
                : "Every row made it in."}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stats.map((stat) => (
          <div key={stat.label} className="rounded-xl bg-white px-3 py-2.5">
            <dt className="text-xs text-slate-500">{stat.label}</dt>
            <dd className={cn("text-lg font-semibold", stat.className)}>{formatNumber(stat.value)}</dd>
          </div>
        ))}
      </dl>

      {report.rowIssues.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Row</th>
                <th scope="col" className="px-3 py-2 font-medium">Value</th>
                <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">Why</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {report.rowIssues.map((issue) => {
                const kind = issueLabels[issue.type];
                return (
                  <tr key={`${issue.row}-${issue.type}`} className="align-top">
                    <td className="px-3 py-2.5 tabular-nums text-slate-500">{issue.row}</td>
                    <td className="px-3 py-2.5">
                      <span className="block max-w-[14rem] truncate font-medium sm:max-w-xs">{issue.rawValue || "(blank)"}</span>
                      <span className="mt-1 flex flex-wrap items-center gap-1.5 sm:hidden">
                        <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", kind.className)}>{kind.label}</span>
                      </span>
                    </td>
                    <td className="hidden px-3 py-2.5 sm:table-cell">
                      <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", kind.className)}>{kind.label}</span>
                      <span className="mt-1 block text-xs text-slate-500">{issue.detail}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {report.rowIssuesTruncated && (
            <p className="border-t border-slate-100 bg-slate-50 px-3 py-2 text-xs text-slate-500">
              Only the first {formatNumber(report.rowIssues.length)} skipped rows are listed.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
