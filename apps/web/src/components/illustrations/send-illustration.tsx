const plane = "M0 0 L44 16 L0 32 L9 16 Z";

export function SendIllustration({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 420 340" fill="none" aria-hidden className={className}>
      <circle cx="190" cy="200" r="130" fill="white" fillOpacity="0.08" />
      <circle cx="190" cy="200" r="88" fill="white" fillOpacity="0.06" />

      <path d="M262 132 C 300 96, 330 86, 352 62" stroke="white" strokeOpacity="0.5" strokeWidth="2" strokeDasharray="4 7" strokeLinecap="round" />
      <path d="M278 176 C 318 166, 350 160, 378 140" stroke="white" strokeOpacity="0.5" strokeWidth="2" strokeDasharray="4 7" strokeLinecap="round" />
      <path d="M240 108 C 248 72, 262 48, 284 30" stroke="white" strokeOpacity="0.5" strokeWidth="2" strokeDasharray="4 7" strokeLinecap="round" />

      <g transform="translate(350 40) rotate(-30)">
        <path d={plane} fill="#f7a92b" />
        <path d="M9 16 L44 16" stroke="#b9761a" strokeWidth="1.5" />
      </g>
      <g transform="translate(376 120) rotate(-18)">
        <path d={plane} fill="#f44137" />
        <path d="M9 16 L44 16" stroke="#b02a22" strokeWidth="1.5" />
      </g>
      <g transform="translate(282 14) rotate(-52) scale(0.75)">
        <path d={plane} fill="white" />
        <path d="M9 16 L44 16" stroke="#9cc9e6" strokeWidth="1.5" />
      </g>

      <rect x="90" y="170" width="200" height="130" rx="16" fill="#cfe6f5" />
      <g transform="translate(112 112) rotate(-4)">
        <rect width="156" height="124" rx="10" fill="white" />
        <rect x="16" y="16" width="6" height="22" rx="3" fill="#36a9f5" />
        <rect x="26" y="16" width="6" height="22" rx="3" fill="#f7a92b" />
        <rect x="36" y="16" width="6" height="22" rx="3" fill="#f44137" />
        <rect x="16" y="52" width="110" height="8" rx="4" fill="#e2e8f0" />
        <rect x="16" y="68" width="124" height="8" rx="4" fill="#e2e8f0" />
        <rect x="16" y="84" width="80" height="8" rx="4" fill="#e2e8f0" />
      </g>
      <path d="M90 186 L190 250 L290 186 V284 a16 16 0 0 1 -16 16 H106 a16 16 0 0 1 -16 -16 Z" fill="white" />
      <path d="M90 284 L160 232 M290 284 L220 232" stroke="#cfe6f5" strokeWidth="2" strokeLinecap="round" />

      <circle cx="70" cy="120" r="5" fill="#f7a92b" />
      <circle cx="330" cy="250" r="4" fill="white" fillOpacity="0.7" />
      <path d="M58 230 l4 -10 l4 10 l10 4 l-10 4 l-4 10 l-4 -10 l-10 -4 Z" fill="white" fillOpacity="0.8" />
    </svg>
  );
}
