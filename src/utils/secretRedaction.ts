import type { RelayResult, RelayTransport } from '../relay/types.js';

/**
 * Secret masking for everything the Pipelines relay returns.
 *
 * Pipeline definitions hold live credentials in plain text (request headers
 * such as `X-API-Key`, `Authorization: Bearer ...`, `?api_key=` query
 * parameters, passwords in step inputs). Every relay answer is passed through
 * here before any pipeline tool sees it, so those values never reach an
 * agent's transcript. Only the value is replaced with `<redacted>`: names,
 * structure, URL hosts and paths, and IDs stay readable.
 *
 * It fails closed: a value is masked when its name merely looks like a secret
 * (key, token, secret, password, auth, signature, credential, cookie). A false
 * positive costs readability; a false negative leaks a credential.
 */

export const REDACTED = '<redacted>';

type NameContext = 'property' | 'header' | 'query';

/** Names that always hold a secret, checked before the descriptor exemption below. */
const ALWAYS_SECRET = /sessionid|sessid/;
/** Words that mark a name as a secret wherever they appear in it. */
const SECRET_WORDS = /token|secret|passw|passphrase|pwd|credential|signature|cookie|apikey|privatekey|accesskey|signingkey|hmac|bearer|auth/;
/** Names that describe a secret (its type, URL, field id...) rather than hold one. */
const DESCRIPTOR_SUFFIX = /(?:type|method|mode|scheme|url|uri|endpoint|enabled|required|expiry|expires|expiresat|expiresin|ttl|length|count|label|name|description|location|field|fieldid|fid|id)$/;
/** Names ending in "key" that are ordinary data, not credentials. */
const BENIGN_KEY_NAMES = new Set([
  'primarykey', 'foreignkey', 'recordkey', 'sortkey', 'uniquekey', 'mergekey', 'lookupkey',
  'partitionkey', 'idempotencykey', 'groupkey', 'stepkey', 'nodekey', 'pipekey', 'fieldkey',
  'tablekey', 'channelkey', 'eventkey', 'triggerkey', 'actionkey',
]);
/** Property names that pair a header name with a separate `value` property. */
const PAIR_NAME_PROPS = new Set(['key', 'name', 'header', 'headername']);

function normalizeName(name: string): string {
  // "author" is not "auth"; "authorization" is.
  return name.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/author(?!iz)/g, '');
}

/**
 * True when a property, header or query-parameter name looks like it holds a
 * secret. Headers and query parameters fail closed on any name containing
 * "key" (`Key`, `X-Functions-Key`, Google's `?key=`); property names only when
 * they end in "key" and are not a known data term (`primaryKey`), because a
 * bare `key` property usually names something (`{key: "X-API-Key", value: ...}`).
 */
export function isSecretName(name: string, context: NameContext = 'property'): boolean {
  const n = normalizeName(name);
  if (!n) return false;
  if (ALWAYS_SECRET.test(n) || n === 'sig') return true;
  if (DESCRIPTOR_SUFFIX.test(n)) return false;
  if (SECRET_WORDS.test(n)) return true;
  if (BENIGN_KEY_NAMES.has(n)) return false;
  if (context !== 'property') return n.includes('key');
  return n.endsWith('key') && n !== 'key';
}

function isPairNameProp(name: string): boolean {
  return PAIR_NAME_PROPS.has(name.toLowerCase().replace(/[^a-z]/g, ''));
}

/** A Pipelines template reference such as `{{a.api_key}}` names a value; it is not one. */
function isTemplateOnly(value: string): boolean {
  return /^\s*(?:\{\{[^{}]*\}\}|\{%[^{}]*%\})\s*$/.test(value);
}

/** A YAML block-scalar indicator (`|`, `>-`): the value is on the following lines. */
const BLOCK_SCALAR = /^[|>][+-]?\d*$/;
/** Text that opens or is a structure or literal, not a secret: `{`, `[]`, `null`, `true`... */
const STRUCTURAL_VALUE = /^(?:[{[]|\{\}|\[\]|null|true|false|~),?$/;

function shouldMask(value: unknown): boolean {
  if (typeof value === 'number') return true;
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return v !== '' && v !== REDACTED && !isTemplateOnly(v) && !BLOCK_SCALAR.test(v) && !STRUCTURAL_VALUE.test(v);
}

// ── Text ────────────────────────────────────────────────────────────────────

/** One `name: value` line of YAML, pretty-printed JSON or an HTTP header block. */
const LINE_ASSIGNMENT = /^([ \t]*)(-[ \t]+)?(\\?["']?)([A-Za-z0-9_.\-]+)\3([ \t]*:[ \t]*)(.*)(\r?)$/;
/** Authorization schemes whose credential follows after a space. */
const AUTH_SCHEME = '(?:Bearer|Basic|Token|Digest|Bot|Key|ApiKey|HMAC|QB-USER-TOKEN|QB-TEMP-TOKEN)';
const UNQUOTED_VALUE = `[^\\s,;&}\\])"'\\\\<=][^\\s,;&}\\])"'\\\\<]*`;
/** `name: value` or `name=value` anywhere in a line, quoted or not, e.g. inside an embedded JSON string. */
const INLINE_ASSIGNMENT = new RegExp(
  `(^|[{,;(\\[\\s])(\\\\?["']?)([A-Za-z][A-Za-z0-9_.\\-]*)\\2(\\s*[:=]\\s*)` +
  `(?:(\\\\?["'])(.*?)\\5|(${AUTH_SCHEME}\\s+${UNQUOTED_VALUE}|${UNQUOTED_VALUE}))`,
  'gi'
);
/** A flat one-line object: `{"key":"X-API-Key","value":"..."}`, possibly with escaped quotes. */
const INLINE_OBJECT = /\{[^{}\r\n]*\}/g;
const INLINE_PAIR_NAME = /(?:^|[{,\s])(\\?["']?)(?:key|name|header|header_?name)\1\s*:\s*(\\?["']?)([^"'\\,}]*?)\2\s*(?=[,}])/i;
const INLINE_PAIR_VALUE = /((?:^|[{,\s])(\\?["']?)value\2\s*:\s*(\\?["']?))(.*?)(\3\s*(?=[,}]))/i;
const QUERY_PARAM = /([?&;])([A-Za-z0-9_.\-[\]%]+)=([^&#\s"'<>\\]+)/g;
const URL_USERINFO = /(\b[a-z][a-z0-9+.\-]*:\/\/[^\s/:@"'<>]+:)([^\s@/"'<>]+)(@)/gi;

/** Credentials recognisable by their shape alone, whatever they are called. */
const TOKEN_SHAPES: Array<[RegExp, string]> = [
  [/\b(Bearer\s+)[A-Za-z0-9\-._~+/]{8,}=*/gi, `$1${REDACTED}`],
  [/\b(QB-(?:USER|TEMP)-TOKEN\s+)[^\s"',;}]+/gi, `$1${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED], // JWT
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, REDACTED], // GitHub
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED], // Slack
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED], // Stripe
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED], // AWS access key id
  [/(hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/)[A-Za-z0-9]+/gi, `$1${REDACTED}`], // Slack webhook URL
  [/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi, `$1${REDACTED}`], // Discord webhook URL
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g, `$1${REDACTED}$2`],
];

/** `Basic <base64>`; looksLikeBase64 leaves prose such as "Basic authentication" alone. */
const BASIC_CREDENTIAL = /\b(Basic\s+)([A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/gi;

/** Base64 of `user:password` has a digit, `+`, `/`, `=` or several capitals; an English word does not. */
function looksLikeBase64(candidate: string): boolean {
  return /[0-9+/=]/.test(candidate) || (candidate.slice(1).match(/[A-Z]/g)?.length ?? 0) >= 2;
}

/**
 * Mask the value part of a `name: value` line, keeping its quotes and any
 * trailing comma so JSON and YAML stay well formed.
 */
function maskLineValue(rawValue: string): string {
  const value = rawValue.trim();
  const quoted = /^(\\?["'])(.*)\1(,?)$/.exec(value);
  if (quoted) return shouldMask(quoted[2]) ? `${quoted[1]}${REDACTED}${quoted[1]}${quoted[3]}` : rawValue;
  const bare = value.replace(/,$/, '');
  if (!shouldMask(bare)) return rawValue;
  return `${REDACTED}${value.endsWith(',') ? ',' : ''}`;
}

interface LineField {
  /** Column where the name starts (after indentation and any `- `). */
  col: number;
  dash: boolean;
  name: string;
  value: string;
  match: RegExpExecArray;
}

function parseLine(line: string): LineField | null | 'other' {
  if (line.trim() === '' || line.trim().startsWith('#')) return null;
  const m = LINE_ASSIGNMENT.exec(line);
  if (!m) return 'other';
  return { col: m[1].length + (m[2]?.length ?? 0), dash: !!m[2], name: m[4], value: m[6], match: m };
}

function rebuildLine(field: LineField, newValue: string): string {
  const m = field.match;
  return `${m[1]}${m[2] ?? ''}${m[3]}${m[4]}${m[3]}${m[5]}${newValue}${m[7]}`;
}

/**
 * Find the `value:` line that belongs to the same mapping as the `key:` /
 * `name:` line at `index` (YAML list item or pretty-printed JSON object).
 */
function findPairValueLine(lines: string[], index: number, field: LineField): number {
  for (let j = index + 1; j < lines.length; j++) {
    const f = parseLine(lines[j]);
    if (f === null) continue;
    if (f === 'other' || f.col !== field.col || f.dash) break;
    if (f.name.toLowerCase() === 'value') return j;
  }
  if (field.dash) return -1;
  for (let j = index - 1; j >= 0; j--) {
    const f = parseLine(lines[j]);
    if (f === null) continue;
    if (f === 'other' || f.col !== field.col) break;
    if (f.name.toLowerCase() === 'value') return j;
    if (f.dash) break;
  }
  return -1;
}

/** Line-oriented masking: YAML / JSON `name: value` lines, header pairs split over lines, block scalars. */
function redactLines(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const field = parseLine(lines[i]);
    if (field === null || field === 'other') continue;
    const unquoted = field.value.trim().replace(/,$/, '').replace(/^(\\?["'])(.*)\1$/, '$2');
    if (isPairNameProp(field.name) && isSecretName(unquoted, 'header')) {
      const j = findPairValueLine(lines, i, field);
      const partner = j >= 0 ? parseLine(lines[j]) : null;
      if (partner && partner !== 'other') lines[j] = rebuildLine(partner, maskLineValue(partner.value));
      continue;
    }
    if (!isSecretName(field.name)) continue;
    if (BLOCK_SCALAR.test(field.value.trim())) {
      // `password: |` — mask every following line indented deeper than the name.
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === '') continue;
        const indent = /^[ \t]*/.exec(lines[j])![0];
        if (indent.length <= field.col) break;
        lines[j] = `${indent}${REDACTED}`;
        i = j;
      }
      continue;
    }
    lines[i] = rebuildLine(field, maskLineValue(field.value));
  }
  return lines.join('\n');
}

function redactInlinePair(chunk: string): string {
  const name = INLINE_PAIR_NAME.exec(chunk);
  if (!name || !isSecretName(name[3], 'header')) return chunk;
  return chunk.replace(INLINE_PAIR_VALUE, (whole, head: string, _q1, _q2, value: string, tail: string) =>
    shouldMask(value) ? `${head}${REDACTED}${tail}` : whole
  );
}

/**
 * Mask `name: value` / `name=value` assignments anywhere in a line. A quoted
 * value under an ordinary name (`body: '{"apikey": "..."}'`) is scanned in
 * turn, since the match has consumed it.
 */
function redactInlineAssignments(text: string): string {
  return text.replace(INLINE_ASSIGNMENT, (whole, lead: string, q: string, name: string, sep: string,
    vq: string | undefined, quotedValue: string | undefined, bareValue: string | undefined) => {
    const prefix = `${lead}${q}${name}${q}${sep}`;
    if (!isSecretName(name)) {
      return vq !== undefined ? `${prefix}${vq}${redactInlineAssignments(quotedValue!)}${vq}` : whole;
    }
    const value = vq !== undefined ? quotedValue! : bareValue!;
    if (!shouldMask(value)) return whole;
    return `${prefix}${vq !== undefined ? `${vq}${REDACTED}${vq}` : REDACTED}`;
  });
}

/**
 * Mask secrets in free text: pipeline YAML, header blocks, embedded JSON
 * strings, URLs and error messages.
 */
export function redactSecretsInText(text: string): string {
  if (!text) return text;
  let out = redactLines(text);
  out = out.replace(INLINE_OBJECT, redactInlinePair);
  out = redactInlineAssignments(out);
  out = out.replace(QUERY_PARAM, (whole, sep: string, name: string, value: string) =>
    isSecretName(name, 'query') && shouldMask(decodeSafe(value)) ? `${sep}${name}=${REDACTED}` : whole
  );
  out = out.replace(URL_USERINFO, `$1${REDACTED}$3`);
  out = out.replace(BASIC_CREDENTIAL, (whole, scheme: string, credential: string) =>
    looksLikeBase64(credential) ? `${scheme}${REDACTED}` : whole
  );
  for (const [pattern, replacement] of TOKEN_SHAPES) out = out.replace(pattern, replacement);
  return out;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// ── Structured data ─────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The header name of a `{key|name|header: "X-API-Key", value: ...}` pair, if `obj` is one. */
function pairHeaderName(obj: Record<string, unknown>): string | null {
  if (!('value' in obj)) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (k !== 'value' && isPairNameProp(k) && typeof v === 'string') return v;
  }
  return null;
}

function redactObject(obj: Record<string, unknown>, inHeaders: boolean): Record<string, unknown> {
  const pairName = pairHeaderName(obj);
  const pairIsSecret = pairName !== null && isSecretName(pairName, 'header');
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const secretByName = isSecretName(k, inHeaders ? 'header' : 'property');
    if (shouldMask(v) && ((k === 'value' && pairIsSecret) || secretByName)) {
      out[k] = REDACTED;
    } else if (isPlainObject(v) && /headers$/i.test(k)) {
      out[k] = redactObject(v, true);
    } else {
      out[k] = redactSecrets(v);
    }
  }
  return out;
}

/**
 * Return a copy of `value` (parsed JSON or text) with every secret masked.
 * The input is never modified.
 */
export function redactSecrets<T>(value: T): T {
  if (typeof value === 'string') return redactSecretsInText(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item)) as T;
  if (isPlainObject(value)) return redactObject(value, false) as T;
  return value;
}

// ── Relay seam ──────────────────────────────────────────────────────────────

/**
 * A RelayTransport that masks secrets in every answer (data and error text)
 * and in the message of every error it throws. QuickBaseClient wraps its relay
 * in this, so no pipeline method can return an unmasked relay answer.
 */
export class RedactingRelayTransport implements RelayTransport {
  constructor(private readonly inner: RelayTransport) {}

  get isActive(): boolean {
    return this.inner.isActive;
  }

  get currentUser(): string | null {
    return this.inner.currentUser;
  }

  /** Forwards exactly the arguments it was given, so the inner transport sees the same call. */
  async request(...args: Parameters<RelayTransport['request']>): Promise<RelayResult> {
    let result: RelayResult;
    try {
      result = await this.inner.request(...args);
    } catch (err) {
      if (err instanceof Error) err.message = redactSecretsInText(err.message);
      throw err;
    }
    const masked: RelayResult = { ...result, data: redactSecrets(result.data) };
    if (typeof result.error === 'string') masked.error = redactSecretsInText(result.error);
    return masked;
  }

  async acquireExclusive(): Promise<void> {
    await this.inner.acquireExclusive?.();
  }

  async releaseExclusive(): Promise<void> {
    await this.inner.releaseExclusive?.();
  }
}

/** Wrap `relay` so its answers are masked; a transport already wrapped is returned as is. */
export function withSecretRedaction(relay: RelayTransport): RelayTransport {
  return relay instanceof RedactingRelayTransport ? relay : new RedactingRelayTransport(relay);
}
