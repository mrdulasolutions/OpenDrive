import React from "react";

interface LogoProps {
  size?: number;
  className?: string;
}

/** Official Anthropic Claude starburst mark */
export function LogoClaude({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Claude">
      <path
        fill="#D97757"
        d="m4.714 15.956 4.718-2.648.079-.23-.08-.128h-.23l-.79-.048-2.695-.073-2.337-.097-2.265-.122-.57-.121-.535-.704.055-.353.48-.321.685.06 1.518.104 2.277.157 1.651.098 2.447.255h.389l.054-.158-.133-.097-.103-.098-2.356-1.596-2.55-1.688-1.336-.972-.722-.491L2 6.223l-.158-1.008.656-.722.88.06.224.061.893.686 1.906 1.476 2.49 1.833.364.304.146-.104.018-.072-.164-.274-1.354-2.446-1.445-2.49-.644-1.032-.17-.619a3 3 0 0 1-.103-.729L6.287.133 6.7 0l.995.134.42.364.619 1.415L9.735 4.14l1.555 3.03.455.898.243.832.09.255h.159V9.01l.127-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.583.28.48.685-.067.444-.286 1.851-.558 2.903-.365 1.942h.213l.243-.242.983-1.306 1.652-2.064.728-.82.85-.904.547-.431h1.032l.759 1.129-.34 1.166-1.063 1.347-.88 1.142-1.263 1.7-.79 1.36.074.11.188-.02 2.853-.606 1.542-.28 1.84-.315.832.388.09.395-.327.807-1.967.486-2.307.462-3.436.813-.043.03.049.061 1.548.146.662.036h1.62l3.018.225.79.522.473.638-.08.485-1.213.62-1.64-.389-3.825-.91-1.31-.329h-.183v.11l1.093 1.068 2.003 1.81 2.508 2.33.127.578-.321.455-.34-.049-2.204-1.657-.85-.747-1.925-1.62h-.127v.17l.443.649 2.343 3.521.122 1.08-.17.353-.607.213-.668-.122-1.372-1.924-1.415-2.168-1.141-1.943-.14.08-.674 7.254-.316.37-.728.28-.607-.461-.322-.747.322-1.476.388-1.924.316-1.53.285-1.9.17-.632-.012-.042-.14.018-1.432 1.967-2.18 2.945-1.724 1.845-.413.164-.716-.37.066-.662.401-.589 2.386-3.036 1.439-1.882.929-1.086-.006-.158h-.055L4.138 18.56l-1.13.146-.485-.456.06-.746.231-.243 1.907-1.312Z"
      />
    </svg>
  );
}

/** Grok Build (xAI) eclipse slash mark */
export function LogoGrokBuild({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Grok Build">
      <path
        fill="currentColor"
        d="M9.27 15.29 17.2 9.45c.39-.29.94-.18 1.15.26.97 2.02.6 4.53-1.08 6.21-1.69 1.69-4.12 2.04-6.15 1.14l-2.32 1.07c3.33 2.28 7.89 1.91 10.79-.99 2.38-2.38 3.09-5.82 2.13-8.84l.01.01c-.56-1.71-.08-2.55.98-3.83.25-.3.5-.62.75-.96l-3.09 3.09v-.01l-11.1 8.69Zm-2.61-1.1c-1.84-2.09-1.68-5.3.37-7.35 1.56-1.56 3.85-2.02 5.83-1.35l2.33-1.07C12.01 2.41 7.72 2.84 4.98 5.58 2.2 8.36 1.79 12.69 3.82 15.92l-2.38 3.24c-.26.35.16.78.52.52l3.48-2.49 1.22-3Z"
      />
      <path fill="currentColor" d="m18.5 3.2 2.3 0-14.1 17.6-2.3 0L18.5 3.2Z" />
    </svg>
  );
}

/** Backward-compatible alias */
export const LogoCursor = LogoGrokBuild;

/** Hermes Agent (Nous Research) winged spark mark */
export function LogoHermes({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Hermes Agent">
      <path
        d="M3 7.5c3.2 0 5.4 1.3 7.2 3.2L12 3.5l1.8 7.2c1.8-1.9 4-3.2 7.2-3.2-1.4 3.4-3.8 5.6-7.2 6.3l-1.8 6.7-1.8-6.7C6.8 13.1 4.4 10.9 3 7.5Z"
        fill="#D97706"
      />
      <circle cx="12" cy="11.5" r="2" fill="#FEF3C7" />
    </svg>
  );
}

/** OpenClaw geometric claw mark */
export function LogoOpenClaw({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="OpenClaw">
      <path
        d="M12 3C7.2 3 3.5 6.8 3.5 11.5c0 2.6 1.1 4.9 3 6.5l2.2-2.2a5.3 5.3 0 0 1-1.9-4.1c0-3 2.3-5.4 5.2-5.4 1.4 0 2.6.5 3.6 1.4l2.4-2.4C16.4 3.9 14.3 3 12 3Z"
        fill="#E11D48"
      />
      <path
        d="M20.5 11.5c0-1.6-.4-3.1-1.2-4.4l-4.5 4.5c.8.7 1.3 1.7 1.3 2.9 0 2.1-1.7 3.7-3.8 3.7-1 0-1.9-.4-2.6-1l-2.3 2.3c1.3 1 3 1.5 4.8 1.5 4.6 0 8.3-4.2 8.3-9.5Z"
        fill="#FB7185"
      />
    </svg>
  );
}

/** OpenCode minimalist terminal frame mark */
export function LogoOpenCode({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="OpenCode">
      <rect x="3" y="3" width="18" height="18" rx="4" stroke="currentColor" strokeWidth="2.1" />
      <rect x="7.5" y="7.5" width="9" height="9" rx="1.5" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10 12h4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** OpenWork shared workspace tiles mark */
export function LogoOpenWork({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="OpenWork">
      <rect x="3" y="3" width="8" height="8" rx="2.2" fill="#0D9488" />
      <rect x="13" y="3" width="8" height="8" rx="2.2" fill="#14B8A6" fillOpacity="0.45" />
      <rect x="3" y="13" width="8" height="8" rx="2.2" fill="#14B8A6" fillOpacity="0.45" />
      <rect x="13" y="13" width="8" height="8" rx="2.2" fill="#0F766E" />
    </svg>
  );
}

/** Universal MCP protocol mark */
export function LogoMcpGeneric({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-label="Any MCP Client">
      <path d="M9 3v5M15 3v5" />
      <path d="M6 8h12v3a6 6 0 0 1-12 0V8Z" />
      <path d="M12 17v4" />
    </svg>
  );
}

/** Official OpenAI / Codex geometric knot mark */
export function LogoOpenAI({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="OpenAI Codex">
      <path
        fill="currentColor"
        d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"
      />
    </svg>
  );
}

/** Google Gemini / Antigravity 4-point star mark */
export function LogoAntigravity({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Antigravity">
      <defs>
        <linearGradient id="ag-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop stopColor="#4285F4" />
          <stop offset="0.5" stopColor="#7B61FF" />
          <stop offset="1" stopColor="#00C2A8" />
        </linearGradient>
      </defs>
      <path
        fill="url(#ag-grad)"
        d="M12 1C12 7.075 16.925 12 23 12C16.925 12 12 16.925 12 23C12 16.925 7.075 12 1 12C7.075 12 12 7.075 12 1Z"
      />
    </svg>
  );
}

/** Official two-tone Python logo mark */
export function LogoPython({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Python">
      <path
        fill="#3776AB"
        d="M11.914 2C6.8 2 7.12 4.215 7.12 4.215l.006 2.297h4.88v.69H5.188S2 6.84 2 11.868c0 5.027 2.78 4.85 2.78 4.85h1.66v-2.333s-.09-2.78 2.735-2.78h4.712s2.647.043 2.647-2.558V4.677S16.938 2 11.914 2ZM9.29 3.548a.855.855 0 1 1 0 1.71.855.855 0 0 1 0-1.71Z"
      />
      <path
        fill="#FFD43B"
        d="M12.086 22c5.114 0 4.794-2.215 4.794-2.215l-.006-2.297h-4.88v-.69h6.818S22 17.16 22 12.132c0-5.027-2.78-4.85-2.78-4.85h-1.66v2.333s.09 2.78-2.735 2.78H10.113s-2.647-.043-2.647 2.558v4.37S7.062 22 12.086 22Zm2.624-1.548a.855.855 0 1 1 0-1.71.855.855 0 0 1 0 1.71Z"
      />
    </svg>
  );
}

/** Official Cloudflare two-tone cloud mark (exact Simple Icons geometry) */
export function LogoCloudflare({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Cloudflare">
      <path
        fill="#F38020"
        d="M16.509 16.845c.147-.507.09-.971-.155-1.316c-.225-.316-.605-.499-1.062-.52l-8.66-.113a.16.16 0 0 1-.133-.07a.2.2 0 0 1-.02-.156a.24.24 0 0 1 .203-.156l8.736-.113c1.035-.049 2.16-.886 2.554-1.913l.499-1.302a.27.27 0 0 0 .014-.168a5.689 5.689 0 0 0-10.937-.584a2.58 2.58 0 0 0-1.794-.498a2.56 2.56 0 0 0-2.223 3.18A3.634 3.634 0 0 0 0 16.751q.002.264.035.527a.174.174 0 0 0 .17.148h15.98a.22.22 0 0 0 .204-.155z"
      />
      <path
        fill="#FAAE40"
        d="M19.266 11.281c-.077 0-.161 0-.239.011c-.056 0-.105.042-.127.098l-.337 1.174c-.148.507-.092.971.154 1.317c.225.316.605.498 1.062.52l1.844.113c.056 0 .105.026.133.07a.2.2 0 0 1 .021.156a.24.24 0 0 1-.204.156l-1.92.112c-1.042.049-2.159.887-2.553 1.914l-.141.358c-.028.072.021.142.099.142h6.597a.174.174 0 0 0 .17-.126a5 5 0 0 0 .175-1.28a4.74 4.74 0 0 0-4.734-4.727z"
      />
    </svg>
  );
}

/** Authentic macOS Finder two-tone smiling icon */
export function LogoFinder({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="macOS Finder">
      <rect x="2" y="2" width="20" height="20" rx="5" fill="#1E88E5" />
      <path d="M12.6 2H17a5 5 0 0 1 5 5v10a5 5 0 0 1-5 5h-5.1c-1.2-3.4-1.5-6.6-1-9.3h2.3c-.4-3.7-.1-7.4-.6-10.7Z" fill="#64B5F6" />
      <rect x="7.5" y="7.8" width="1.6" height="3.2" rx="0.8" fill="#0D47A1" />
      <rect x="14.9" y="7.8" width="1.6" height="3.2" rx="0.8" fill="#0D47A1" />
      <path d="M7.2 15.2c1.4 1.6 3 2.3 4.8 2.3s3.4-.7 4.8-2.3" stroke="#0D47A1" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

/** Official Tailscale 3x3 dot-grid mark */
export function LogoTailscale({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Tailscale">
      <circle cx="5.5" cy="5.5" r="2.2" fill="currentColor" opacity="0.32" />
      <circle cx="12" cy="5.5" r="2.2" fill="currentColor" opacity="0.32" />
      <circle cx="18.5" cy="5.5" r="2.2" fill="currentColor" opacity="0.32" />
      <circle cx="5.5" cy="12" r="2.2" fill="currentColor" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
      <circle cx="18.5" cy="12" r="2.2" fill="currentColor" />
      <circle cx="5.5" cy="18.5" r="2.2" fill="currentColor" opacity="0.32" />
      <circle cx="12" cy="18.5" r="2.2" fill="currentColor" />
      <circle cx="18.5" cy="18.5" r="2.2" fill="currentColor" opacity="0.32" />
    </svg>
  );
}

/** Official Windows 11 4-pane mark */
export function LogoWindows({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-label="Windows">
      <rect x="2.5" y="2.5" width="8.8" height="8.8" rx="1" fill="#0078D4" />
      <rect x="12.7" y="2.5" width="8.8" height="8.8" rx="1" fill="#0078D4" />
      <rect x="2.5" y="12.7" width="8.8" height="8.8" rx="1" fill="#0078D4" />
      <rect x="12.7" y="12.7" width="8.8" height="8.8" rx="1" fill="#0078D4" />
    </svg>
  );
}

/** Clean Linux terminal mark */
export function LogoLinux({ size = 18, className }: LogoProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-label="Linux">
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="m7.5 9.5 3 2.5-3 2.5" />
      <path d="M12.5 14.5h4" />
    </svg>
  );
}
