/**
 * Best-effort secret redaction for transcript text.
 *
 * Honest framing, repeated in the docs and in the CLI warning: this reduces obvious exposure. It
 * is pattern matching, and pattern matching cannot prove a transcript is safe to share. No claim
 * of completeness is made anywhere in this project.
 *
 * Ordering matters — the more specific patterns run first so that, for example, an AWS key is
 * labelled as such rather than caught by the generic long-token rule.
 */

export interface RedactionPattern {
  name: string;
  pattern: RegExp;
  /** Replacement string; may use $1 etc. to keep the non-secret part of the match. */
  replacement: string;
}

const placeholder = (name: string): string => `[REDACTED:${name}]`;

export const DEFAULT_PATTERNS: RedactionPattern[] = [
  {
    name: 'private-key',
    pattern:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    replacement: placeholder('private-key'),
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: placeholder('jwt'),
  },
  {
    name: 'authorization-header',
    pattern:
      /\b(authorization\s*[:=]\s*)(?:"|')?(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}(?:"|')?/gi,
    replacement: `$1${placeholder('authorization')}`,
  },
  {
    name: 'aws-access-key-id',
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replacement: placeholder('aws-access-key-id'),
  },
  {
    name: 'aws-secret-access-key',
    pattern: /\b(aws_secret_access_key\s*[:=]\s*)(?:"|')?[A-Za-z0-9/+=]{20,64}(?:"|')?/gi,
    replacement: `$1${placeholder('aws-secret-access-key')}`,
  },
  {
    name: 'github-token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
    replacement: placeholder('github-token'),
  },
  {
    name: 'slack-token',
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
    replacement: placeholder('slack-token'),
  },
  {
    name: 'openai-key',
    pattern: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: placeholder('api-key'),
  },
  {
    name: 'google-api-key',
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: placeholder('google-api-key'),
  },
  {
    name: 'basic-auth-url',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi,
    replacement: `$1:${placeholder('password')}@`,
  },
  {
    // password = "...", api_key: '...', secret_token=..., including .env style assignments.
    name: 'secret-assignment',
    pattern:
      /\b((?:[A-Za-z0-9_]*(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?token|client[_-]?secret|credential))\s*[:=]\s*)(?:"([^"\n]{4,})"|'([^'\n]{4,})'|([^\s"'#,;)]{4,}))/gi,
    replacement: `$1${placeholder('secret')}`,
  },
];

export interface RedactionResult {
  text: string;
  /** Count of replacements per pattern name; empty when nothing matched. */
  counts: Record<string, number>;
  total: number;
}

export interface RedactionOptions {
  enabled?: boolean;
  /** Extra user-supplied regex sources, applied case-insensitively after the defaults. */
  extraPatterns?: string[];
}

function compileExtra(sources: string[]): RedactionPattern[] {
  const compiled: RedactionPattern[] = [];
  for (const [index, source] of sources.entries()) {
    try {
      compiled.push({
        name: `custom-${index + 1}`,
        pattern: new RegExp(source, 'gi'),
        replacement: placeholder(`custom-${index + 1}`),
      });
    } catch {
      // An invalid user pattern must not break an import; it is simply skipped.
    }
  }
  return compiled;
}

export function redact(text: string, options: RedactionOptions = {}): RedactionResult {
  if (options.enabled === false) return { text, counts: {}, total: 0 };

  const patterns = [...DEFAULT_PATTERNS, ...compileExtra(options.extraPatterns ?? [])];
  const counts: Record<string, number> = {};
  let output = text;

  for (const { name, pattern, replacement } of patterns) {
    let hits = 0;
    output = output.replace(new RegExp(pattern.source, pattern.flags), (...args) => {
      hits += 1;
      // Rebuild the replacement with capture groups, since we construct a fresh RegExp above.
      return replacement.replace(/\$(\d)/g, (_full, group: string) => {
        const value = args[Number(group)];
        return typeof value === 'string' ? value : '';
      });
    });
    if (hits > 0) counts[name] = hits;
  }

  return { text: output, counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

/** The warning shown before a raw transcript is copied into local storage. */
export const TRANSCRIPT_WARNING =
  'Coding-agent transcripts may contain source code, file paths, credentials,\n' +
  'personal data, tool output, and confidential information.';
