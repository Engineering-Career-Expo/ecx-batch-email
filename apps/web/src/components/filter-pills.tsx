import { cn } from "@/lib/utils";

export interface FilterOption<T> {
  value: T;
  label: string;
}

interface FilterPillsProps<T> {
  label: string;
  options: FilterOption<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

export function FilterPills<T>({ label, options, value, onChange, className }: FilterPillsProps<T>) {
  return (
    <div
      className={cn(
        "-ml-4 min-w-0 overflow-x-auto pl-4 [mask-image:linear-gradient(to_right,black_85%,transparent)] [scrollbar-width:none] sm:ml-0 sm:pl-0 lg:[mask-image:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      <div role="group" aria-label={label} className="flex w-max gap-1 rounded-2xl border border-slate-200 bg-white p-1 shadow-sm">
        {options.map((option) => {
          const active = option.value === value;
          return (
            <button
              key={option.label}
              type="button"
              aria-pressed={active}
              onClick={(event) => {
                onChange(option.value);
                event.currentTarget.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
              }}
              className={cn(
                "whitespace-nowrap rounded-xl px-3.5 py-2 text-sm font-medium transition-colors",
                active ? "bg-ecx-navy text-white shadow" : "text-slate-500 hover:bg-slate-100 hover:text-slate-900",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
