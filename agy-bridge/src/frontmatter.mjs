const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n|$)|([\s\S]*?\r?\n)---[ \t]*(?:\r?\n|$))/;
const DOUBLE_QUOTE_ESCAPE_RE = /\\(\\|"|n|r|t)/g;
const NEEDS_QUOTES_RE = /(?:^\s|\s$|^[-\?\[\]{}&*!|>'"%@`]|:\s|#|\\|"|\r|\n|\t)/;

/**
 * Strip an optional leading UTF-8 BOM from text.
 * @param {string} raw
 */
function stripBom(raw) {
  return raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
}

/**
 * Decode a YAML scalar value (single-quoted, double-quoted, or unquoted).
 * @param {string} rawVal
 * @returns {string}
 */
function decodeYamlScalar(rawVal) {
  if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
    const inner = rawVal.slice(1, -1);
    return inner.replace(DOUBLE_QUOTE_ESCAPE_RE, (_, ch) => {
      switch (ch) {
        case '\\': return '\\';
        case '"': return '"';
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        default: return ch;
      }
    });
  }
  if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
    return rawVal.slice(1, -1).replace(/''/g, "'");
  }
  return rawVal;
}

/**
 * Encode a string scalar for single-line YAML frontmatter output.
 * @param {string} value
 * @returns {string}
 */
function encodeYamlScalar(value) {
  const str = String(value);
  if (str === '' || NEEDS_QUOTES_RE.test(str)) {
    const escaped = str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }
  return str;
}

/**
 * Parse YAML frontmatter and body from a task markdown document.
 * @param {string} raw
 * @returns {{ hasFrontmatter: boolean, meta: Record<string, string>, body: string, eol: '\r\n' | '\n' }}
 */
export function parseTaskDocument(raw) {
  const clean = stripBom(raw);
  const eol = clean.includes('\r\n') ? '\r\n' : '\n';
  const match = clean.match(FRONTMATTER_RE);

  if (!match) {
    return {
      hasFrontmatter: false,
      meta: {},
      body: clean,
      eol,
    };
  }

  const headerBlock = match[1] ?? '';
  const body = clean.slice(match[0].length);
  /** @type {Record<string, string>} */
  const meta = {};

  for (const line of headerBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    if (!key) {
      continue;
    }
    const rawVal = line.slice(colonIdx + 1).trim();
    meta[key] = decodeYamlScalar(rawVal);
  }

  return {
    hasFrontmatter: true,
    meta,
    body,
    eol,
  };
}

/**
 * Update or insert YAML frontmatter key/value pairs while preserving body and EOL style.
 * @param {string} raw
 * @param {Record<string, string>} patch
 * @returns {string}
 */
export function updateFrontmatter(raw, patch) {
  const hasBom = raw.startsWith('\uFEFF');
  const parsed = parseTaskDocument(raw);
  const nextMeta = { ...parsed.meta };

  for (const [key, val] of Object.entries(patch)) {
    if (val === undefined) {
      continue;
    }
    nextMeta[key] = String(val);
  }

  const lines = Object.entries(nextMeta).map(([key, val]) => `${key}: ${encodeYamlScalar(val)}`);
  const header = ['---', ...lines, '---'].join(parsed.eol);
  const output = `${header}${parsed.eol}${parsed.body}`;
  return hasBom ? `\uFEFF${output}` : output;
}
