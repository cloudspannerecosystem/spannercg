/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Opt-in secret redaction (`"redactSecrets": true` in `spannercg.json`).
 *
 * Config files already index keys only (#383). This extends the same care to
 * values written in source: with the setting on, everything that parses,
 * hashes, stores or renders a repo's source reads it through here, so a
 * recognised secret reaches neither the graph, the stored body, nor an answer.
 *
 * Each character is replaced with `*`, so every line and column still matches.
 * It catches common forms, not every possible one: a secret split over several
 * strings, or held under an innocent name, stays.
 */
import * as fs from 'fs';
import { shouldRedactSecrets } from './project-config';

const KEYWORD =
  '(?:passw(?:or)?d|passwd|passphrase|pwd|secret|token|credential|(?:api|access|account|private|signing|encryption|shared[_-]?access|subscription)[_-]?key|connection[_-]?string)';
const QUOTED = '(["\'`])((?:\\\\.|(?!\\3)[^\\\\\\n]){1,2000})\\3';

const KNOWN_KEYS =
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_\w{22,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|sk-[\w-]{20,255}|xox[abeprs]-[\w-]{10,255}|glpat-[\w-]{20,255}|AIza[\w-]{35}|eyJ[\w-]{10,2000}\.eyJ[\w-]{10,4000}(?:\.[\w-]{0,2000})?|[\w.~-]{3}\dQ~[\w.~-]{31,40}|[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4})/g;
const ASSIGNED = new RegExp(
  `(${KEYWORD}([\\w.-]{0,40})["'\\])]{0,2}\\s{0,10}(?::[\\w<>|?\\[\\] ]{1,40}=|=>|:=|[!=]==?|\\|\\||\\?\\?|[:=,(])\\s{0,10}(?:@|\\$|[a-zA-Z]{1,2}(?=["']))?)${QUOTED}`, 'gi');
const IN_CONNECTION_STRING =
  /((?<=[;"'`?&]\s{0,3})(?:password|pwd|accountkey|sharedaccesskey|sharedaccesssignature|sig)\s{0,3}=\s{0,3})([^;"'`\s&<>]{1,2000})/gi;
const IN_URL = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]{0,200}:)([^\s/@"'`]{1,500})(?=@)/gi;
const XML_PAIR = new RegExp(`(\\b(?:key|name)\\s{0,3}=\\s{0,3}"[^"\\n]{0,100}${KEYWORD}[^"\\n]{0,100}"\\s{1,20}value\\s{0,3}=\\s{0,3}")([^"\\n]{1,2000})`, 'gi');
const XML_ELEMENT = new RegExp(`(<[\\w:.-]{0,60}${KEYWORD}[\\w:.-]{0,40}>)([^<\\n]{1,2000})(?=<)`, 'gi');
const CONFIG_LINE = new RegExp(`^([ \\t-]{0,100}[\\w.-]{0,100}${KEYWORD}[\\w.-]{0,40}[ \\t]{0,5}[:=][ \\t]{0,5})([^\\s#"'|>][^\\n]{0,2000})`, 'gim');
const CONFIG_NAME_VALUE = new RegExp(`(\\bname:[ \\t]{0,5}["']?[\\w.-]{0,100}${KEYWORD}[\\w.-]{0,40}["']?[ \\t]{0,5}\\r?\\n[ \\t]{0,100}value:[ \\t]{0,5})([^\\s#][^\\n]{0,2000})`, 'gi');

const CONFIG_FILE = /(?:^|[\\/.])(?:ya?ml|properties|env|ini|conf|cfg|toml|tfvars)$/i;
/** `tokenType`, `secretName`, `passwordLength`: describes a secret, isn't one. */
const DESCRIBES = /(?:type|name|url|uri|endpoint|field|header|path|length|label|placeholder|expir\w*)$/i;
const NOT_A_VALUE = /^(?:string|number|boolean|object|function|undefined|null|bearer|basic)$/i;

const blank = (s: string): string => s.replace(/[^\r\n]/g, '*');
const keepHead = (_: string, head: string, value: string): string => head + blank(value);

function blankPrivateKeys(text: string): string {
  let out = '';
  let from = 0;
  const begin = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g;
  for (let m = begin.exec(text); m; m = begin.exec(text)) {
    const bodyStart = m.index + m[0].length;
    const end = text.indexOf('-----END', bodyStart);
    const bodyEnd = end === -1 ? text.length : end;
    out += text.slice(from, bodyStart) + blank(text.slice(bodyStart, bodyEnd));
    from = begin.lastIndex = bodyEnd;
  }
  return out + text.slice(from);
}

/** Blank recognised secrets. Length and line breaks never change. */
export function redactSecrets(text: string, filePath: string): string {
  let out = blankPrivateKeys(text)
    .replace(KNOWN_KEYS, blank)
    .replace(ASSIGNED, (all, head: string, suffix: string, quote: string, value: string) => {
      // `tokenize` and `secretary` only start like a secret's name.
      if (/^(?!s(?![a-z]))[a-z]/.test(suffix) && !/^(?:hash|salt|value)/.test(suffix)) return all;
      if (DESCRIBES.test(suffix) || NOT_A_VALUE.test(value)) return all;
      if (/\(\s*(?:@|\$|[a-z]{1,2})?$/i.test(head) && !/^p(?:ass|wd)/i.test(head)) return all;
      return head + quote + blank(value) + quote;
    })
    .replace(IN_CONNECTION_STRING, keepHead)
    .replace(IN_URL, keepHead)
    .replace(XML_PAIR, keepHead)
    .replace(XML_ELEMENT, keepHead);
  if (CONFIG_FILE.test(filePath)) out = out.replace(CONFIG_LINE, keepHead).replace(CONFIG_NAME_VALUE, keepHead);
  return out;
}

/** Apply {@link redactSecrets} when the project opted in; otherwise return the text as is. */
export function redactIfEnabled(projectRoot: string, filePath: string, text: string): string {
  return shouldRedactSecrets(projectRoot) ? redactSecrets(text, filePath) : text;
}

/** Read a source file for indexing or rendering, honouring `redactSecrets`. */
export function readSourceSync(projectRoot: string, filePath: string, absPath: string): string {
  return redactIfEnabled(projectRoot, filePath, fs.readFileSync(absPath, 'utf-8'));
}

export async function readSource(projectRoot: string, filePath: string, absPath: string): Promise<string> {
  return redactIfEnabled(projectRoot, filePath, await fs.promises.readFile(absPath, 'utf-8'));
}
