export interface SecretFinding {
  rule: string;
  severity: "high" | "medium";
  line: number;
  preview: string;
}

interface SecretRule {
  name: string;
  severity: "high" | "medium";
  pattern: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  { name: "AWS Access Key ID", severity: "high", pattern: /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "GitHub Token", severity: "high", pattern: /\b(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { name: "OpenAI / Anthropic API Key", severity: "high", pattern: /\b(sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{24,})\b/g },
  { name: "Stripe Live Secret Key", severity: "high", pattern: /\b(sk_live_[0-9a-zA-Z]{24,}|rk_live_[0-9a-zA-Z]{24,})\b/g },
  { name: "Slack Token", severity: "high", pattern: /\b(xox[baprs]-[0-9]{10,}-[A-Za-z0-9-]{16,})\b/g },
  { name: "Private Key Block", severity: "high", pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { name: "OpenDrive Secret Key", severity: "high", pattern: /\b(od_key_[a-f0-9]{32,}|od_sbx_[a-f0-9]{32,})\b/g },
  { name: "Google API Key", severity: "medium", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    name: "Hardcoded Secret Assignment",
    severity: "medium",
    pattern: /(?:^|\s)(?:AWS_SECRET_ACCESS_KEY|CLOUDFLARE_API_TOKEN|DATABASE_URL|STRIPE_SECRET_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*[:=]\s*["']?[A-Za-z0-9/+_.:@-]{16,}["']?/gm,
  },
  { name: "US SSN Pattern", severity: "medium", pattern: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g },
];

function redactToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 10) return "••••••";
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

/**
 * Scans UTF-8 text content for leaked credentials, private keys, or sensitive PII.
 * Returns up to 20 redacted findings so raw secrets are never echoed into logs.
 */
export function scanForSecretsAndPii(text: string): SecretFinding[] {
  if (!text || text.length === 0) return [];
  // Bound scan size to 512 KiB for predictable Worker CPU time
  const sample = text.length > 512_000 ? text.slice(0, 512_000) : text;
  const lines = sample.split("\n");
  const findings: SecretFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > 4096) continue;
    for (const rule of SECRET_RULES) {
      rule.pattern.lastIndex = 0;
      const m = rule.pattern.exec(line);
      if (m) {
        findings.push({
          rule: rule.name,
          severity: rule.severity,
          line: i + 1,
          preview: redactToken(m[0]),
        });
        if (findings.length >= 20) return findings;
      }
    }
  }

  return findings;
}
