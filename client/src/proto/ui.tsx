/**
 * Small presentational pieces, in the app's own visual language (`components/ui.tsx`), copied
 * rather than imported: that module pulls in the API client and the error reporter, and the
 * mockup must not touch either.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { contrastText, withAlpha } from '../lib/colors';
import { XIcon } from '../components/icons';
import { navigate, toastStore, useToast } from './store';
import { pageColor, typeById, type ID, type Page, type Season } from './model';

// ---------------------------------------------------------------- season context

export interface SeasonCtxValue {
  season: Season;
  go: (pageId: ID) => void;
  /** Set right after „+ Seite" so the new page opens with its name ready to type. */
  renameNext: ID | null;
  setRenameNext: (id: ID | null) => void;
  openNewPage: (parentId: ID, anchor?: DOMRect, presetType?: ID) => void;
  openNewType: (afterCreate?: (typeId: ID) => void) => void;
}

export const SeasonCtx = createContext<SeasonCtxValue | null>(null);

export function useSeason(): SeasonCtxValue {
  const v = useContext(SeasonCtx);
  if (!v) throw new Error('SeasonCtx missing');
  return v;
}

export function goTo(season: Season, pageId: ID): void {
  navigate(season.id, pageId);
}

/** Edit-mode actions a Bereich's own header needs (renaming its heading). */
export interface EditCtxValue {
  renaming: ID | null;
  setRenaming: (id: ID | null) => void;
  rename: (bereichId: ID, title: string) => void;
  /** „⋯" on a Bereich while arranging: move it, copy it to another season … */
  menu: (bereichId: ID, anchor: DOMRect) => void;
}

export const EditCtx = createContext<EditCtxValue | null>(null);

/** What a Gruppe needs from the grid while arranging: lift a child out, and where a drop would land. */
export interface GridCtxValue {
  beginChild: (e: React.PointerEvent, groupId: ID, childId: ID) => void;
  /** The child currently lifted out of its Gruppe (rendered as a ghost by the grid). */
  hiddenChild: ID | null;
  /** A Bereich hovering over a Gruppe: insert before child `index` (or at the end). */
  groupDrop: { groupId: ID; index: number; full: boolean } | null;
}

export const GridCtx = createContext<GridCtxValue | null>(null);

// ---------------------------------------------------------------- primitives

export function Btn({
  variant = 'subtle',
  className = '',
  ...rest
}: React.ComponentPropsWithRef<'button'> & { variant?: 'primary' | 'ghost' | 'subtle' | 'danger' | 'dark' }) {
  const styles: Record<string, string> = {
    primary: 'bg-neutral-900 text-white hover:bg-neutral-700',
    ghost: 'text-neutral-600 hover:bg-neutral-100',
    subtle: 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200',
    danger: 'text-red-600 hover:bg-red-50',
    dark: 'bg-white/10 text-white/85 hover:bg-white/20',
  };
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition disabled:opacity-40 ${styles[variant]} ${className}`}
      {...rest}
    />
  );
}

export function CodeBadge({ code, color, onClick }: { code: string; color: string; onClick?: () => void }) {
  const cls = 'inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-bold leading-none';
  const style = { background: color, color: contrastText(color) };
  return onClick ? (
    <button type="button" className={`${cls} hover:opacity-85`} style={style} onClick={onClick}>
      {code}
    </button>
  ) : (
    <span className={cls} style={style}>
      {code}
    </span>
  );
}

/** The type's icon in a soft chip of the type's colour. */
export function TypeIcon({ icon, color, size = 'md' }: { icon: string; color: string; size?: 'sm' | 'md' | 'lg' }) {
  const box = size === 'sm' ? 'h-5 w-5 text-[11px]' : size === 'lg' ? 'h-9 w-9 text-lg' : 'h-6 w-6 text-[13px]';
  return (
    <span
      className={`inline-flex ${box} shrink-0 items-center justify-center rounded-md leading-none`}
      style={{ background: withAlpha(color, 0.16), boxShadow: `inset 0 0 0 1px ${withAlpha(color, 0.22)}` }}
      aria-hidden
    >
      {icon}
    </span>
  );
}

/** A page referenced from somewhere else (a roll-up row): its code badge, or icon + name. */
export function PageChip({ season, page, onGo }: { season: Season; page: Page; onGo?: (id: ID) => void }) {
  const color = pageColor(season, page);
  const go = onGo ? () => onGo(page.id) : undefined;
  if (page.code) return <CodeBadge code={page.code} color={color} onClick={go} />;
  const type = typeById(season, page.typeId);
  return (
    <button
      type="button"
      onClick={go}
      className="inline-flex max-w-40 shrink-0 items-center gap-1 rounded-full bg-neutral-100 px-2 py-0.5 text-[11px] font-medium text-neutral-600 hover:bg-neutral-200"
      title={page.name}
    >
      <span className="leading-none">{type.icon}</span>
      <span className="truncate">{page.name}</span>
    </button>
  );
}

export function Toggle({
  on,
  onChange,
  label,
  title,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  title?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      title={title}
      onClick={() => onChange(!on)}
      className="inline-flex items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-1.5 text-[11px] font-medium text-neutral-500 transition hover:bg-neutral-100 hover:text-neutral-800"
    >
      <span
        className={`relative inline-block h-3.5 w-6 rounded-full transition ${on ? 'bg-neutral-800' : 'bg-neutral-300'}`}
      >
        <span
          className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white shadow transition-all ${on ? 'left-3' : 'left-0.5'}`}
        />
      </span>
      {label}
    </button>
  );
}

// ---------------------------------------------------------------- modal / popover

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 'max-w-lg',
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div
      data-proto-modal
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-neutral-900/30 px-4 pb-10 pt-[10vh] backdrop-blur-[2px]"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={`proto-pop w-full ${width} rounded-2xl bg-white shadow-2xl ring-1 ring-black/10`}>
        <div className="flex items-center justify-between border-b border-neutral-100 px-5 py-3.5">
          <h2 className="text-base font-semibold text-neutral-800">{title}</h2>
          <button
            type="button"
            className="rounded-lg p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700"
            onClick={onClose}
            aria-label="Schließen"
          >
            <XIcon />
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-neutral-100 px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}

/** A popover anchored below a rect; closes on outside press and Escape. */
export function Popover({
  anchor,
  onClose,
  children,
  width = 280,
  align = 'left',
}: {
  anchor: DOMRect;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  align?: 'left' | 'right';
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);
  const left = align === 'left' ? anchor.left : anchor.right - width;
  return (
    <div
      ref={ref}
      data-proto-modal
      className="proto-pop fixed z-50 rounded-xl bg-white p-1 text-neutral-800 shadow-xl ring-1 ring-black/10"
      style={{
        top: Math.min(anchor.bottom + 6, window.innerHeight - 80),
        left: Math.max(8, Math.min(left, window.innerWidth - width - 8)),
        width,
      }}
    >
      {children}
    </div>
  );
}

export function MenuItem({
  children,
  onClick,
  hint,
  disabled,
}: {
  children: ReactNode;
  onClick: () => void;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm hover:bg-neutral-100 disabled:opacity-40 disabled:hover:bg-transparent"
    >
      <span className="min-w-0 flex-1">
        {children}
        {hint && <span className="block text-xs text-neutral-400">{hint}</span>}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------- toast

export function ToastHost() {
  const t = useToast();
  if (!t) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-[60] flex justify-center">
      <div
        key={t.id}
        data-toast
        className="proto-toast pointer-events-auto flex max-w-[min(860px,92vw)] items-center gap-3 rounded-xl bg-neutral-900 py-2 pl-4 pr-2 text-sm text-white shadow-2xl"
      >
        <span>{t.message}</span>
        {t.action && (
          <button
            type="button"
            data-toast-action
            className="rounded-lg px-2.5 py-1 font-semibold text-white/85 hover:bg-white/10"
            onClick={() => {
              t.action!.run();
              toastStore.dismiss();
            }}
          >
            {t.action.label}
          </button>
        )}
        {t.undo && (
          <button
            type="button"
            data-toast-undo
            className="rounded-lg px-2.5 py-1 font-semibold text-sky-300 hover:bg-white/10"
            onClick={t.undo}
          >
            Rückgängig
          </button>
        )}
        <button
          type="button"
          className="rounded-lg p-1 text-white/50 hover:bg-white/10 hover:text-white"
          onClick={() => toastStore.dismiss()}
          aria-label="Schließen"
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export function EmptyLine({ children }: { children: ReactNode }) {
  return <div className="py-2 text-sm text-neutral-400">{children}</div>;
}
