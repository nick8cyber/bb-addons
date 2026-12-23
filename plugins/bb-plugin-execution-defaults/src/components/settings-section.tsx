import type { ReactNode } from "react";

export const SETTINGS_INLINE_SELECT_CLASS =
  "h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export interface SettingsListProps {
  title?: ReactNode;
  description?: ReactNode;
  dividers?: boolean;
  className?: string;
  children?: ReactNode;
}

export function SettingsList({
  title,
  description,
  dividers = true,
  className = "",
  children,
}: SettingsListProps) {
  return (
    <section className={`space-y-2 ${className}`.trim()}>
      {(title || description) && (
        <div className="space-y-0.5">
          {title && (
            <h4 className="text-xs font-medium text-foreground">{title}</h4>
          )}
          {description && (
            <p className="text-xs text-muted-foreground">{description}</p>
          )}
        </div>
      )}
      <div
        className={`rounded-lg border border-border bg-card text-card-foreground ${
          dividers ? "divide-y divide-border" : ""
        }`.trim()}
      >
        {children}
      </div>
    </section>
  );
}

export interface SettingsListItemProps {
  title: ReactNode;
  meta?: string | readonly string[];
  badge?: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  control?: ReactNode;
  error?: ReactNode;
  className?: string;
  children?: ReactNode;
}

export function SettingsListItem({
  title,
  meta,
  badge,
  description,
  leading,
  control,
  error,
  className = "",
  children,
}: SettingsListItemProps) {
  const metaText = Array.isArray(meta)
    ? meta.filter((part) => part.length > 0).join(" · ")
    : meta;

  return (
    <div className={`px-3.5 py-3 ${className}`.trim()}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          {leading && <div className="mt-0.5 shrink-0">{leading}</div>}
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                {title}
              </span>
              {badge}
            </div>
            {metaText && (
              <div className="text-xs text-muted-foreground">{metaText}</div>
            )}
            {description && (
              <div className="text-xs text-muted-foreground">{description}</div>
            )}
          </div>
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {error && (
        <div className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </div>
      )}
      {children && (
        <div className="mt-3 space-y-2 border-t border-border pt-3">
          {children}
        </div>
      )}
    </div>
  );
}

export interface SettingsListMessageProps {
  children: ReactNode;
  tone?: "muted" | "error";
  className?: string;
}

export function SettingsListMessage({
  children,
  tone = "muted",
  className = "",
}: SettingsListMessageProps) {
  const toneClass =
    tone === "error" ? "text-destructive" : "text-muted-foreground";
  return (
    <div
      className={`px-3.5 py-3 text-xs ${toneClass} ${className}`.trim()}
      role={tone === "error" ? "alert" : undefined}
    >
      {children}
    </div>
  );
}

export interface SettingsListActionProps {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
}

export function SettingsListAction({
  children,
  onClick,
  disabled = false,
  className = "",
}: SettingsListActionProps) {
  return (
    <div className={`px-3.5 py-2.5 ${className}`.trim()}>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-50"
      >
        {children}
      </button>
    </div>
  );
}
