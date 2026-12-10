import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Bot, Lock, Users, X } from "lucide-react";
import { colorFor, initials } from "@/lib/format.ts";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

const SIZES = { xs: "size-5 text-[9px]", sm: "size-7 text-[11px]", md: "size-8 text-xs", lg: "size-10 text-sm", xl: "size-14 text-lg" } as const;
type Size = keyof typeof SIZES;

/** A person: a round avatar with initials. */
export function PersonAvatar({ name, id, size = "md", ring }: { name: string; id: string; size?: Size; ring?: boolean }) {
  return (
    <span
      title={name}
      className={cx("inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold text-white", SIZES[size], ring && "ring-2 ring-surface")}
      style={{ background: colorFor(id) }}
    >
      {initials(name)}
    </span>
  );
}

/** An agent: a rounded square with initials and a small bot mark, so that an agent never looks like a person. */
export function AgentAvatar({ name, id, size = "md" }: { name: string; id: string; size?: Size }) {
  const c = colorFor(`agent:${id}`);
  const big = size === "lg" || size === "xl";
  return (
    <span className="relative inline-flex shrink-0" title={name}>
      <span
        className={cx("inline-flex select-none items-center justify-center rounded-[28%] font-semibold text-white", SIZES[size])}
        style={{ background: `linear-gradient(135deg, ${c}, color-mix(in srgb, ${c} 55%, #1b1b3a))` }}
      >
        {initials(name)}
      </span>
      {size !== "xs" && (
        <span className={cx("absolute -bottom-1 -right-1 inline-flex items-center justify-center rounded-full bg-surface text-accent ring-1 ring-line", big ? "size-4" : "size-3.5")}>
          <Bot className={big ? "size-2.5" : "size-2"} strokeWidth={2.5} />
        </span>
      )}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: "private" | "team" }) {
  return visibility === "private" ? (
    <span className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-fg-2 ring-1 ring-line">
      <Lock className="size-3" /> Private
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent-text">
      <Users className="size-3" /> Team
    </span>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger" };
export function Button({ variant = "secondary", className, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      className={cx(
        "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-semibold transition-colors disabled:opacity-50",
        variant === "primary" && "bg-accent text-white hover:bg-accent-hover",
        variant === "secondary" && "bg-surface text-fg ring-1 ring-line-strong hover:bg-hover",
        variant === "ghost" && "text-fg-2 hover:bg-hover hover:text-fg",
        variant === "danger" && "text-danger hover:bg-danger-soft",
        className,
      )}
    />
  );
}

export function IconButton({ label, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      {...rest}
      aria-label={label}
      title={label}
      className={cx("inline-flex size-8 items-center justify-center rounded-md text-fg-2 transition-colors hover:bg-hover hover:text-fg disabled:opacity-40", className)}
    >
      {children}
    </button>
  );
}

export function Dialog({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLElement>("input,textarea,select")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 sm:items-center sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} role="dialog" aria-label={title} className={cx("pop-in flex max-h-[90dvh] w-full flex-col rounded-t-xl bg-surface shadow-pop sm:rounded-xl", wide ? "sm:max-w-xl" : "sm:max-w-md")}>
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h2 className="text-base font-semibold">{title}</h2>
          <IconButton label="Close" onClick={onClose}><X className="size-4" /></IconButton>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 pb-4">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

export function ErrorNote({ error }: { error: Error | string | null }) {
  if (!error) return null;
  return <div className="rounded-md bg-danger-soft px-3 py-2 text-[13px] text-danger">{typeof error === "string" ? error : error.message}</div>;
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="flex size-16 items-center justify-center rounded-2xl bg-accent-soft text-accent">{icon}</div>
      <div className="text-base font-semibold">{title}</div>
      {children && <div className="max-w-sm text-[13px] text-fg-2">{children}</div>}
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-[12px] font-semibold text-fg-2">{label}</span>
      {children}
      {hint && <span className="block text-[12px] text-fg-3">{hint}</span>}
    </label>
  );
}

export const inputClass =
  "w-full rounded-md border-0 border-b-2 border-b-transparent bg-hover px-3 py-2 text-[14px] text-fg ring-1 ring-line placeholder:text-fg-3 focus:border-b-accent focus:outline-none";
