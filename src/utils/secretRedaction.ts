import type { RelayResult, RelayTransport } from '../relay/types.js';

/**
 * Secret masking for everything the Pipelines relay returns.
 *
 * Pipeline definitions hold live credentials in plain text (request headers
 * such as `X-API-Key`, `Authorization: Bearer ...`, `?api_key=` query
 * parameters, passwords in step inputs). Every relay answer is passed through
 * here before any pipeline tool sees it, so those values do not reach an
 * agent's transcript. Only the value is replaced with `<redacted>`: names,
 * structure, URL hosts and most paths, and IDs stay readable.
 *
 * It fails closed: a value is masked when its name merely looks like a secret
 * (key, token, secret, password, auth, signature, credential, cookie...), and
 * everything nested under such a name is masked too. A false positive costs
 * readability; a false negative leaks a credential. Known limits: a secret
 * written as an unquoted value that itself contains spaces or `,;&` in the
 * middle of a line is masked only up to that delimiter, and secrets carried in
 * URL paths are masked only for the webhook services listed in TOKEN_SHAPES.
 */

export const REDACTED = '<redacted>';

type NameContext = 'property' | 'header' | 'query';

// ── Names ───────────────────────────────────────────────────────────────────

/** Whole (normalised) names that always hold a secret. */
const SECRET_NAMES = new Set([
  'sig', 'pass', 'passcode', 'pw', 'pin', 'otp', 'session', 'sid', 'jwt', 'creds',
]);
/** Substrings that always mark a secret, checked before the descriptor exemption. */
const ALWAYS_SECRET = /sessionid|sessid/;
/** Words that mark a name as a secret wherever they appear in it. */
const SECRET_WORDS = /token|secret|passw|passphrase|pwd|credential|signature|cookie|apikey|privatekey|accesskey|signingkey|hmac|bearer|auth/;
/** Names that describe a secret (its type, URL, id, label...) rather than hold one. */
const DESCRIPTOR_SUFFIX = /(?:type|method|mode|scheme|url|uri|endpoint|enabled|required|expiry|expires|expiresat|expiresin|ttl|length|count|label|name|description|location|field|id)$/;
/** Names ending in "key" that are ordinary data, not credentials. */
const BENIGN_KEY_NAMES = new Set([
  'primarykey', 'foreignkey', 'recordkey', 'sortkey', 'uniquekey', 'mergekey', 'lookupkey',
  'partitionkey', 'idempotencykey', 'groupkey', 'stepkey', 'nodekey', 'pipekey', 'fieldkey',
  'tablekey', 'channelkey', 'eventkey', 'triggerkey', 'actionkey',
]);
/** Properties that name a header in a `{key: "X-API-Key", value: "..."}` pair. */
const PAIR_NAME_PROPS = new Set([
  'key', 'name', 'header', 'headername', 'headerkey', 'label', 'param', 'parameter', 'attribute',
]);
/** Properties that hold the value in such a pair. */
const PAIR_VALUE_PROPS = new Set(['value', 'headervalue', 'val']);
/** A property whose children are header names: `headers`, `requestHeaders`, `header`. */
const HEADERS_PROP = /headers?$/i;

/** Lower-case letters and digits only; "author" is dropped so it is not read as "auth" ("authorization" stays). */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/author(?!iz)/g, '');
}

/**
 * True when a property, header or query-parameter name looks like it holds a
 * secret. Any name ending in "key" counts (a bare `key` included), unless it
 * is a known data term (`primaryKey`); headers and query parameters fail
 * closed on any name containing "key" (`X-Custom-Key-Value`, Google's `?key=`).
 */
export function isSecretName(name: string, context: NameContext = 'property'): boolean {
  const n = normalizeName(name);
  if (!n) return false;
  if (SECRET_NAMES.has(n) || ALWAYS_SECRET.test(n)) return true;
  if (DESCRIPTOR_SUFFIX.test(n)) return false;
  if (SECRET_WORDS.test(n)) return true;
  if (BENIGN_KEY_NAMES.has(n)) return false;
  return context === 'property' ? n.endsWith('key') : n.includes('key');
}

/** A descriptor such as `type` or `url`: kept readable even under a secret name. */
function isDescriptorName(name: string): boolean {
  const n = normalizeName(name);
  return DESCRIPTOR_SUFFIX.test(n) && !SECRET_NAMES.has(n) && !ALWAYS_SECRET.test(n);
}

function isPairNameProp(name: string): boolean {
  return PAIR_NAME_PROPS.has(normalizeName(name));
}

function isPairValueProp(name: string): boolean {
  return PAIR_VALUE_PROPS.has(normalizeName(name));
}

/** A header or field name such as `X-API-Key` or `Content-Type`: letters and separators, no digits. */
function looksLikeName(value: string): boolean {
  return value.length <= 64 && /^[A-Za-z]+(?:[-_ ][A-Za-z]+)*$/.test(value);
}

/** A Pipelines template reference such as `{{a.api_key}}` names a value; one holding a quoted literal does not. */
function isTemplateReference(value: string): boolean {
  return /^\s*(?:\{\{[^{}'"]*\}\}|\{%[^{}'"]*%\})\s*$/.test(value);
}

/** A YAML block-scalar indicator (`|`, `>-`): the value is on the following lines. */
const BLOCK_SCALAR = /^[|>][+-]?\d*$/;
/** Text that opens, closes or is a structure or literal rather than a secret: `{`, `],`, `null`, `true`... */
const STRUCTURAL_VALUE = /^(?:[{[\]}]|\{\}|\[\]|null|true|false|~),?$/;

/** True for a value worth masking: non-empty text or a number, not a template reference or structure. */
function shouldMask(value: unknown): boolean {
  if (typeof value === 'number') return true; // numeric secrets: PINs, numeric passwords
  if (typeof value !== 'string') return false;
  const v = value.trim();
  return v !== '' && v !== REDACTED && !isTemplateReference(v) && !BLOCK_SCALAR.test(v) && !STRUCTURAL_VALUE.test(v);
}

/**
 * True when `value`, stored under `name`, should be masked. A bare `key`
 * holding a header name (`key: X-API-Key`) is a pair's name, not a secret.
 */
function isSecretEntry(name: string, value: unknown, context: NameContext): boolean {
  if (!isSecretName(name, context) || !shouldMask(value)) return false;
  return !(normalizeName(name) === 'key' && typeof value === 'string' && looksLikeName(value.trim()));
}

// ── Text patterns ───────────────────────────────────────────────────────────

/** A quoted string: `\"...\"` (JSON inside JSON), `"..."` or `'...'`, honouring backslash escapes. */
const QUOTED = String.raw`(?:\\"(?:(?!\\").)*\\"|"(?:\\.|[^"\\\r\n])*"|'(?:''|\\.|[^'\\\r\n])*')`;
/** Schemes whose credential follows after a space, e.g. `Authorization: Bearer <token>`. */
const CREDENTIAL_SCHEMES = ['Bearer', 'QB-USER-TOKEN', 'QB-TEMP-TOKEN'];
const AUTH_SCHEMES = [...CREDENTIAL_SCHEMES, 'Basic', 'Token', 'Digest', 'Bot', 'Key', 'ApiKey', 'HMAC'];
/** An unquoted value: up to whitespace or a delimiter, and not starting with a structure or `=`. */
const UNQUOTED = String.raw`[^\s,;&}\])"'\\<={[][^\s,;&}\])"'\\<]*`;

/**
 * `name: value` or `name=value` anywhere in a line, e.g. `{"apikey": "..."}`,
 * `\"token\":\"...\"` or `sent with authorization=Token abc`. The lookbehind
 * keeps the separator before the name out of the match, so back-to-back
 * assignments are each seen.
 */
const INLINE_ASSIGNMENT = new RegExp(
  String.raw`(?<=^|[\s{,;(\["'])(?<q>\\?["']?)(?<name>[A-Za-z][\w.\-]*)\k<q>(?<sep>[ \t]*[:=][ \t]*)` +
  String.raw`(?:(?<quoted>${QUOTED})|(?<bare>(?:(?:${AUTH_SCHEMES.join('|')})\s+)?${UNQUOTED}))`,
  'gi'
);
/** A flat one-line object, e.g. `{"key":"X-API-Key","value":"..."}`. */
const INLINE_OBJECT = /\{[^{}\r\n]*\}/g;
/** A header written as a two-item list, e.g. `['X-API-Key', '...']`. */
const INLINE_TUPLE = new RegExp(
  String.raw`\[\s*(?<q>\\?["'])(?<name>[A-Za-z][\w-]*)\k<q>\s*,\s*(?<quoted>${QUOTED})\s*\]`,
  'g'
);
/**
 * Text too short and plain to hold anything any pass looks for: every
 * name-based pass needs a separator, and every shape is at least 20
 * characters or contains a space or `:`. Skipping it saves most of the work
 * on large designer trees, whose strings are mostly IDs and labels.
 */
const PLAIN_WORD = /^[\w.\-]{0,19}$/;
/** One property of such an object; `bare` runs to the next `,` or `}`. */
const INLINE_PROP = new RegExp(
  String.raw`(?<=[{,]\s*)(?<q>\\?["']?)(?<prop>[A-Za-z_][\w-]*)\k<q>(?<sep>\s*:\s*)(?:(?<quoted>${QUOTED})|(?<bare>[^,}]*[^,}\s]))`,
  'g'
);
/** One `name: value` line of YAML, pretty-printed JSON or an HTTP header block (without its `\r`). */
const LINE_ASSIGNMENT = /^(?<indent>[ \t]*)(?<dash>-[ \t]+)?(?<q>\\?["']?)(?<name>[A-Za-z0-9_.\-]+)\k<q>(?<sep>[ \t]*:[ \t]*)(?<value>[\s\S]*)$/;
/** A query or fragment parameter: `?api_key=...`, `&token=...`, `#access_token=...`. */
const QUERY_PARAM = /(?<sep>[?&;#])(?<name>[\w.\-[\]%]+)=(?<value>[^&#\s"'<>\\]+)/g;
/** The userinfo of a URL, `scheme://user:password@host`; the lookbehind starts it only at a scheme's first letter. */
const URL_USERINFO = /(?<![\w+.\-])(?<scheme>[a-z][a-z0-9+.\-]*:\/\/)(?<userinfo>[^\s/?#"'<>]+)@/gi;
/** `Basic <base64>`; looksLikeCredential leaves prose such as "Basic authentication" alone. */
const BASIC_CREDENTIAL = /\b(?<scheme>[Bb]asic\s+)(?<credential>[A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g;

/** Credentials recognisable by their shape alone, whatever they are called, including webhook URLs whose path is the secret. */
const TOKEN_SHAPES: Array<[RegExp, string]> = [
  [new RegExp(String.raw`\b((?:${CREDENTIAL_SCHEMES.join('|')})\s+)[\w\-.~+/]{8,}=*`, 'gi'), `$1${REDACTED}`],
  [/\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g, REDACTED], // JWT
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,})/g, REDACTED], // GitHub
  [/\bglpat-[\w-]{20,}/g, REDACTED], // GitLab
  [/\bxox[abprs]-[A-Za-z0-9-]{15,}/g, REDACTED], // Slack
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, REDACTED], // Stripe
  [/\bsk-(?:ant-|proj-)?[\w-]{20,}/g, REDACTED], // Anthropic, OpenAI
  [/\bAIza[\w-]{35}/g, REDACTED], // Google API key
  [/\bSG\.[\w-]{16,}\.[\w-]{16,}/g, REDACTED], // SendGrid
  [/\bnpm_[A-Za-z0-9]{36}/g, REDACTED], // npm
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED], // AWS access key id
  [/(hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/)[A-Za-z0-9]+/gi, `$1${REDACTED}`],
  [/(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[\w-]+/gi, `$1${REDACTED}`],
  [/(hooks\.zapier\.com\/hooks\/catch\/\d+\/)[A-Za-z0-9]+/gi, `$1${REDACTED}`],
  [/(maker\.ifttt\.com\/(?:trigger\/[^/\s]+\/(?:json\/)?with\/key|use)\/)[\w-]+/gi, `$1${REDACTED}`],
  [/(hook\.(?:[a-z0-9]+\.make\.com|integromat\.com)\/)[A-Za-z0-9]+/gi, `$1${REDACTED}`],
  [/(webhook\.office\.com\/webhookb2\/)[^\s"'<>]+/gi, `$1${REDACTED}`],
  [/(\/\/)[a-z0-9]+(\.m\.pipedream\.net)/gi, `$1${REDACTED}$2`],
  [/(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(?:(-----END [A-Z ]*PRIVATE KEY-----)|$)/g, `$1${REDACTED}$2`],
];

/** Base64 of `user:password` or a token has a digit, `+`, `/`, `=` or capitals after the first letter; a word does not. */
function looksLikeCredential(candidate: string): boolean {
  const innerCapitals = candidate.slice(1).replace(/[^A-Z]/g, '').length; // slice(1): a Title Case word has one
  return /[0-9+/=]/.test(candidate) || innerCapitals >= 2;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The opening quote token of a QUOTED match (`\"`, `"` or `'`). */
function quoteOf(quoted: string): string {
  return quoted.startsWith('\\"') ? '\\"' : quoted[0];
}

function unquote(quoted: string): string {
  const q = quoteOf(quoted);
  return quoted.slice(q.length, quoted.length - q.length);
}

function stripScalar(raw: string): { quote: string; inner: string; comma: string } {
  const value = raw.trim();
  const quoted = /^(\\?["'])([\s\S]*)\1(,?)$/.exec(value);
  if (quoted) return { quote: quoted[1], inner: quoted[2], comma: quoted[3] };
  const comma = value.endsWith(',') ? ',' : '';
  return { quote: '', inner: comma ? value.slice(0, -1) : value, comma };
}

/** Mask a scalar written in a line, keeping its quotes and trailing comma so JSON and YAML stay well formed. */
function maskScalar(raw: string): string {
  const { quote, inner, comma } = stripScalar(raw);
  return shouldMask(inner) ? `${quote}${REDACTED}${quote}${comma}` : raw;
}

// ── Lines (YAML, pretty-printed JSON, header blocks) ────────────────────────

type ParsedLine =
  | { kind: 'blank' }
  | { kind: 'other'; indent: number }
  | { kind: 'field'; indent: number; col: number; dash: boolean; name: string; value: string; groups: Record<string, string | undefined> };

function parseLine(line: string): ParsedLine {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return { kind: 'blank' };
  const indent = line.length - line.trimStart().length;
  const m = LINE_ASSIGNMENT.exec(line);
  if (!m?.groups) return { kind: 'other', indent };
  const g = m.groups;
  return { kind: 'field', indent, col: indent + (g.dash?.length ?? 0), dash: !!g.dash, name: g.name!, value: g.value!, groups: g };
}

function rebuildLine(g: Record<string, string | undefined>, value: string): string {
  return `${g.indent}${g.dash ?? ''}${g.q}${g.name}${g.q}${g.sep}${value}`;
}

/** Mask the content of one line nested under a secret: values of `name: value`, list items and bare scalars. */
function maskNestedLine(line: string): string {
  const parsed = parseLine(line);
  if (parsed.kind === 'blank') return line;
  if (parsed.kind === 'field') {
    return isDescriptorName(parsed.name) ? line : rebuildLine(parsed.groups, maskScalar(parsed.value));
  }
  // [\s\S]: a line may still hold a lone \r, U+2028 or U+2029, which `.` would not match.
  const m = /^([ \t]*(?:-[ \t]+)?)([\s\S]*)$/.exec(line);
  return m ? `${m[1]}${maskScalar(m[2])}` : REDACTED;
}

/**
 * Splits text into lines with their `\r` set aside, so every pattern sees the
 * bare line and CRLF text comes back with its line endings intact.
 */
class Lines {
  readonly bodies: string[];
  private readonly endings: string[];

  constructor(text: string) {
    const raw = text.split('\n');
    this.bodies = raw.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
    this.endings = raw.map((l) => (l.endsWith('\r') ? '\r' : ''));
  }

  join(): string {
    return this.bodies.map((b, i) => b + this.endings[i]).join('\n');
  }
}

/** Mask every line after `index` that is indented deeper than `col`; returns the last such line. */
function maskNestedLines(lines: string[], index: number, col: number): number {
  let last = index;
  for (let j = index + 1; j < lines.length; j++) {
    const parsed = parseLine(lines[j]);
    if (parsed.kind === 'blank') continue;
    if (parsed.indent <= col) break;
    lines[j] = maskNestedLine(lines[j]);
    last = j;
  }
  return last;
}

/**
 * Find the value line of the pair whose name line is at `index` (a YAML list
 * item or a pretty-printed JSON object): a sibling at the same column,
 * skipping anything nested deeper.
 */
function findPairValueLine(lines: string[], index: number, col: number, dash: boolean): number {
  const isSibling = (parsed: ParsedLine): parsed is Extract<ParsedLine, { kind: 'field' }> =>
    parsed.kind === 'field' && parsed.col === col;
  for (let j = index + 1; j < lines.length; j++) {
    const parsed = parseLine(lines[j]);
    if (parsed.kind === 'blank' || parsed.indent > col) continue;
    if (!isSibling(parsed) || parsed.dash) break;
    if (isPairValueProp(parsed.name)) return j;
  }
  if (dash) return -1;
  for (let j = index - 1; j >= 0; j--) {
    const parsed = parseLine(lines[j]);
    if (parsed.kind === 'blank' || (parsed.kind === 'other' && parsed.indent > col)) continue;
    if (parsed.kind === 'field' && parsed.col > col) continue;
    if (!isSibling(parsed)) break;
    if (isPairValueProp(parsed.name)) return j;
    if (parsed.dash) break;
  }
  return -1;
}

/** Mask the value on line `index` and everything nested under it; returns the last line touched. */
function maskFieldAt(lines: string[], index: number): number {
  const parsed = parseLine(lines[index]);
  if (parsed.kind !== 'field') return index;
  lines[index] = rebuildLine(parsed.groups, maskScalar(parsed.value));
  return maskNestedLines(lines, index, parsed.col);
}

/**
 * Line-oriented masking: `name: value` lines, values nested or continued on
 * deeper lines (block scalars, lists, multi-line scalars), header pairs split
 * over lines, and header names in a `headers:` block.
 */
function redactLines(text: string): string {
  const lines = new Lines(text);
  const bodies = lines.bodies;
  let headersCol: number | null = null;
  for (let i = 0; i < bodies.length; i++) {
    const parsed = parseLine(bodies[i]);
    if (parsed.kind === 'blank') continue;
    if (headersCol !== null && parsed.indent <= headersCol) headersCol = null;
    if (parsed.kind !== 'field') continue;
    const context: NameContext = headersCol !== null ? 'header' : 'property';
    const scalar = stripScalar(parsed.value).inner;

    if (isPairNameProp(parsed.name)) {
      const j = findPairValueLine(bodies, i, parsed.col, parsed.dash);
      if (j >= 0) {
        if (isSecretName(scalar, 'header')) maskFieldAt(bodies, j);
        continue;
      }
    }
    if (HEADERS_PROP.test(parsed.name) && (scalar === '' || /^[{[]$/.test(scalar))) {
      headersCol = parsed.col;
      continue;
    }
    const nestedOnly = scalar === '' || !shouldMask(scalar);
    if (nestedOnly ? isSecretName(parsed.name, context) : isSecretEntry(parsed.name, scalar, context)) {
      i = maskFieldAt(bodies, i);
    }
  }
  return lines.join();
}

// ── Inline (one-line JSON, prose, error messages) ───────────────────────────

/** Mask the value of a header pair written as a flat one-line object. */
function redactInlinePair(chunk: string): string {
  const props = [...chunk.matchAll(INLINE_PROP)];
  const isSecretPair = props.some((m) => {
    const g = m.groups!;
    const value = g.quoted !== undefined ? unquote(g.quoted) : g.bare!.trim();
    return isPairNameProp(g.prop!) && isSecretName(value, 'header');
  });
  if (!isSecretPair) return chunk;
  return chunk.replace(INLINE_PROP, (whole: string, ...args: unknown[]) => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    const value = g.quoted !== undefined ? unquote(g.quoted) : g.bare!;
    if (!isPairValueProp(g.prop!) || !shouldMask(value)) return whole;
    const masked = g.quoted !== undefined ? `${quoteOf(g.quoted)}${REDACTED}${quoteOf(g.quoted)}` : REDACTED;
    return `${g.q}${g.prop}${g.q}${g.sep}${masked}`;
  });
}

/** How many assignments nested inside one another's values are scanned before the rest is masked outright. */
const MAX_INLINE_DEPTH = 16;

/**
 * Mask `name: value` / `name=value` assignments anywhere in a line. A value
 * under an ordinary name (`body: '{"apikey": "..."}'`, `Error: token=...`) is
 * scanned in turn, since the match has consumed it. Past MAX_INLINE_DEPTH
 * nested assignments (only crafted input such as `a:a:a:...` gets there) the
 * rest is masked rather than scanned, so the stack stays bounded.
 */
function redactInlineAssignments(text: string, depth = 0): string {
  return text.replace(INLINE_ASSIGNMENT, (whole: string, ...args: unknown[]) => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    const prefix = `${g.q}${g.name}${g.q}${g.sep}`;
    const raw = g.quoted ?? g.bare!;
    const value = g.quoted !== undefined ? unquote(g.quoted) : g.bare!;
    if (isSecretEntry(g.name!, value, 'property')) {
      return prefix + (g.quoted !== undefined ? `${quoteOf(g.quoted)}${REDACTED}${quoteOf(g.quoted)}` : REDACTED);
    }
    if (depth >= MAX_INLINE_DEPTH) return prefix + (shouldMask(value) ? REDACTED : raw);
    return prefix + redactInlineAssignments(raw, depth + 1);
  });
}

/**
 * Mask secrets in free text: pipeline YAML, header blocks, embedded JSON
 * strings, URLs and error messages. The passes run in this order because:
 * whole lines first (they know where a YAML value ends and what is nested
 * under it); then one-line header pairs and assignments (which need the name
 * next to the value); then URL parts and shapes, which need no name and also
 * catch what the name-based passes cannot.
 *
 * Fails closed: if any pass throws on unexpected input, the whole text is
 * returned as `<redacted>`, never unmasked and never as an error that would
 * fail the pipeline tool call.
 */
export function redactSecretsInText(text: string): string {
  if (!text || PLAIN_WORD.test(text)) return text;
  try {
    return applyTextPasses(text);
  } catch {
    return REDACTED;
  }
}

function applyTextPasses(text: string): string {
  let out = redactLines(text);
  out = out.replace(INLINE_OBJECT, redactInlinePair);
  out = out.replace(INLINE_TUPLE, (whole: string, ...args: unknown[]) => {
    const g = args[args.length - 1] as Record<string, string>;
    if (!isSecretName(g.name, 'header') || !shouldMask(unquote(g.quoted))) return whole;
    const at = whole.lastIndexOf(g.quoted); // the value is the list's second item
    return `${whole.slice(0, at)}${quoteOf(g.quoted)}${REDACTED}${quoteOf(g.quoted)}${whole.slice(at + g.quoted.length)}`;
  });
  out = redactInlineAssignments(out);
  out = out.replace(QUERY_PARAM, (whole: string, sep: string, name: string, value: string) =>
    isSecretName(decodeSafe(name), 'query') && shouldMask(decodeSafe(value)) ? `${sep}${name}=${REDACTED}` : whole
  );
  out = out.replace(URL_USERINFO, (whole: string, scheme: string, userinfo: string) => {
    const colon = userinfo.indexOf(':');
    if (colon >= 0) return `${scheme}${userinfo.slice(0, colon + 1)}${REDACTED}@`;
    return looksLikeCredential(userinfo) && userinfo.length >= 16 ? `${scheme}${REDACTED}@` : whole;
  });
  out = out.replace(BASIC_CREDENTIAL, (whole: string, scheme: string, credential: string) =>
    looksLikeCredential(credential) ? `${scheme}${REDACTED}` : whole
  );
  for (const [pattern, replacement] of TOKEN_SHAPES) out = out.replace(pattern, replacement);
  return out;
}

// ── Structured data (designer tree, step config, activity) ──────────────────

interface WalkContext {
  /** The names of this object's properties are header names (it sits under `headers`). */
  inHeaders: boolean;
  /** Everything here sits under a secret name: mask every scalar except descriptors. */
  underSecret: boolean;
}

const ROOT: WalkContext = { inHeaders: false, underSecret: false };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The header name of a `{key|name|label...: "X-API-Key", value: ...}` pair, if `obj` is one. */
function pairHeaderName(obj: Record<string, unknown>): string | null {
  const keys = Object.keys(obj);
  if (!keys.some(isPairValueProp)) return null;
  for (const k of keys) {
    if (isPairNameProp(k) && typeof obj[k] === 'string') return obj[k] as string;
  }
  return null;
}

/** `["X-API-Key", "<value>"]`: a header written as a two-item list. */
function isSecretHeaderTuple(list: unknown[]): boolean {
  return list.length === 2 && typeof list[0] === 'string' && /^[A-Za-z][\w-]*$/.test(list[0])
    && isSecretName(list[0], 'header') && shouldMask(list[1]);
}

function redactObject(obj: Record<string, unknown>, ctx: WalkContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (ctx.underSecret) {
    for (const [k, v] of Object.entries(obj)) {
      out[k] = isDescriptorName(k) ? redactValue(v, ROOT) : redactValue(v, ctx);
    }
    return out;
  }
  const pairName = pairHeaderName(obj);
  const isSecretPair = pairName !== null && isSecretName(pairName, 'header');
  const context: NameContext = ctx.inHeaders ? 'header' : 'property';
  for (const [k, v] of Object.entries(obj)) {
    const childCtx: WalkContext = { inHeaders: HEADERS_PROP.test(k), underSecret: false };
    if (pairName !== null && isPairNameProp(k)) {
      out[k] = v; // the header's name stays readable
    } else if (isSecretPair && isPairValueProp(k)) {
      out[k] = redactValue(v, { ...childCtx, underSecret: true });
    } else if (isSecretEntry(k, v, context)) {
      out[k] = REDACTED;
    } else if ((isPlainObject(v) || Array.isArray(v)) && isSecretName(k, context)) {
      out[k] = redactValue(v, { ...childCtx, underSecret: true });
    } else {
      out[k] = redactValue(v, childCtx);
    }
  }
  return out;
}

function redactValue(value: unknown, ctx: WalkContext): unknown {
  if (typeof value === 'string') return ctx.underSecret && shouldMask(value) ? REDACTED : redactSecretsInText(value);
  if (typeof value === 'number') return ctx.underSecret ? REDACTED : value;
  if (Array.isArray(value)) {
    if (!ctx.underSecret && isSecretHeaderTuple(value)) return [value[0], REDACTED];
    return value.map((item) => redactValue(item, ctx));
  }
  if (isPlainObject(value)) return redactObject(value, ctx);
  return value;
}

/**
 * Return a copy of `value` (parsed JSON or text) with every secret masked.
 * The input is never modified. A masked number becomes the string `<redacted>`,
 * so the result's shape can differ from the input's.
 */
export function redactSecrets(value: unknown): unknown {
  return redactValue(value, ROOT);
}

// ── Relay seam ──────────────────────────────────────────────────────────────

/**
 * Mask an error in place, keeping its class and properties (RelayError.kind
 * drives the impersonation lock's recovery): message, stack and the relay's
 * `detail`. A thrown non-Error value is masked as data.
 */
function maskError(err: unknown): unknown {
  if (!(err instanceof Error)) return redactSecrets(err);
  err.message = redactSecretsInText(err.message);
  if (typeof err.stack === 'string') err.stack = redactSecretsInText(err.stack);
  const withDetail = err as Error & { detail?: unknown };
  if (withDetail.detail !== undefined) withDetail.detail = redactSecrets(withDetail.detail);
  return err;
}

async function masked<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw maskError(err);
  }
}

/**
 * A RelayTransport that masks secrets in every answer (data and error) and in
 * every error it throws. QuickBaseClient wraps its relay in this, so no
 * pipeline method can return an unmasked relay answer.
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
    const result = await masked(() => this.inner.request(...args));
    // Built field by field: a field added to RelayResult must be masked here before it can pass.
    const out: RelayResult = { status: result.status, data: redactSecrets(result.data) };
    if (result.error !== undefined) out.error = redactSecrets(result.error) as string;
    return out;
  }

  async acquireExclusive(): Promise<void> {
    await masked(async () => this.inner.acquireExclusive?.());
  }

  async releaseExclusive(): Promise<void> {
    await masked(async () => this.inner.releaseExclusive?.());
  }
}

/** Wrap `relay` so its answers are masked; a transport already wrapped is returned as is. */
export function withSecretRedaction(relay: RelayTransport): RelayTransport {
  return relay instanceof RedactingRelayTransport ? relay : new RedactingRelayTransport(relay);
}
