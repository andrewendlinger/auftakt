/**
 * The few line icons the mockup needs beyond `components/icons.tsx`, drawn the same way
 * (24-unit viewBox, 2px round stroke, `currentColor`).
 */
type P = { className?: string };

const common = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

export function CalendarIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18M8 3v4M16 3v4" />
    </svg>
  );
}

export function UsersIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5" />
    </svg>
  );
}

export function NoteIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <path d="M5 3h10l4 4v14H5z" />
      <path d="M15 3v4h4M8.5 12h7M8.5 16h5" />
    </svg>
  );
}

export function CardsIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="3" width="8" height="8" rx="1.5" />
      <rect x="13" y="3" width="8" height="8" rx="1.5" />
      <rect x="3" y="13" width="8" height="8" rx="1.5" />
      <rect x="13" y="13" width="8" height="8" rx="1.5" />
    </svg>
  );
}

export function AlertIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <path d="M12 3 2 20h20L12 3z" />
      <path d="M12 10v4M12 17h.01" />
    </svg>
  );
}

export function ChartIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
    </svg>
  );
}

export function BoxIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <rect x="6.5" y="6.5" width="11" height="4" rx="1" />
      <rect x="6.5" y="13.5" width="11" height="4" rx="1" />
    </svg>
  );
}

export function CheckSquareIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="3" width="18" height="18" rx="3" />
      <path d="M8 12l3 3 5-6" />
    </svg>
  );
}

export function GripCornerIcon({ className = 'h-3 w-3' }: P) {
  return (
    <svg className={className} {...common} strokeWidth={2.4}>
      <path d="M20 10 10 20M20 16l-4 4" />
    </svg>
  );
}

export function MinusIcon({ className = 'h-3.5 w-3.5' }: P) {
  return (
    <svg className={className} {...common} strokeWidth={3}>
      <path d="M6 12h12" />
    </svg>
  );
}

export function SidebarIcon({ className = 'h-4 w-4' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </svg>
  );
}

export function TemplateIcon({ className = 'h-3.5 w-3.5' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M9 9v12" />
    </svg>
  );
}

export function ResetIcon({ className = 'h-3.5 w-3.5' }: P) {
  return (
    <svg className={className} {...common}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/** The macOS alias arrow: a curved arrow out of a corner — „this is a reference, not the thing". */
export function AliasIcon({ className = 'h-3.5 w-3.5' }: P) {
  return (
    <svg className={className} {...common}>
      <path d="M6 18V13a5 5 0 0 1 5-5h7" />
      <path d="M14 4l4 4-4 4" />
    </svg>
  );
}

/** Two overlapping windows — „in neuem Fenster öffnen". */
export function WindowsIcon({ className = 'h-3.5 w-3.5' }: P) {
  return (
    <svg className={className} {...common}>
      <rect x="8" y="8" width="13" height="11" rx="2" />
      <path d="M16 8V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3" />
    </svg>
  );
}
