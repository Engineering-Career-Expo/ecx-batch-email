import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SectionCardProps {
  title: string;
  step?: number;
  hint?: ReactNode;
  done?: boolean;
  className?: string;
  children: ReactNode;
}

export function SectionCard({ title, step, hint, done = false, className, children }: SectionCardProps) {
  return (
    <section className={cn("space-y-5 rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6", className)}>
      <div className="flex items-center gap-3">
        {step !== undefined && (
          <span
            className={cn(
              "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold text-white",
              done ? "bg-emerald-500" : "bg-ecx-navy",
            )}
          >
            {step}
          </span>
        )}
        <h2 className="text-lg font-semibold">{title}</h2>
        {hint && <span className="ml-auto text-right text-xs text-slate-500">{hint}</span>}
      </div>
      {children}
    </section>
  );
}
