// A small line tokenizer for the diff: comments, strings, numbers, keywords, types, function calls and markup tags,
// by file extension. Herdr's Editor highlights, but only as a whole editor, not inside rows of a list.
// One keyword list serves every C-like and script language: a word that's a keyword in one but a name in another
// (`type`, `match`) shows as a keyword in both. Per-language lists if that grates.

const KEYWORDS = new Set(`abstract and as async await break case catch chan class const continue crate def default defer
del do elif else elsif end enum except export extends false final finally fn for from func function go if impl
implements import in instanceof interface is lambda let loop match mod module mut namespace new nil none None not null
of or package pass private protected pub public raise readonly require return select self Self static struct super
switch then this throw throws trait true True False try type typeof undefined unless use val var void when where while
with yield`.split(/\s+/));

// Comment markers per extension family; markup gets tags and <!-- --> instead of keywords.
const C = { line: "//", block: ["/*", "*/"] };
const HASH = { line: "#" };
const DASH = { line: "--" };
const MARKUP = { block: ["<!--", "-->"], markup: true };
const LANGS = {};
for (const e of "js jsx mjs cjs ts tsx mts cts go rs java c h cc cpp hpp cs swift kt kts scala dart php css scss less json jsonc zig".split(" ")) LANGS[e] = C;
for (const e of "py rb sh bash zsh fish yml yaml toml r pl ex exs nix conf ini env makefile dockerfile gitignore".split(" ")) LANGS[e] = HASH;
for (const e of "sql lua hs elm".split(" ")) LANGS[e] = DASH;
for (const e of "html htm xml svg vue svelte astro".split(" ")) LANGS[e] = MARKUP;
const JSX = new Set(["jsx", "tsx"]);

// The language for a path, or null to leave it plain.
export function langOf(path) {
  const name = path.split("/").pop().toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop() : name;
  const lang = LANGS[ext];
  return lang ? { ...lang, tags: lang.markup || JSX.has(ext) } : null;
}

const STRING = /"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|`(?:[^`\\]|\\.)*`?/y;
const NUMBER = /0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const TAG = /<\/?[A-Za-z][\w.:-]*/y;
const WORD = /[A-Za-z_$][\w$]*/y;

// One line -> { tokens: [[text, kind]], open } where kind is null (plain), "keyword", "string", "number",
// "comment", "type", "function" or "tag", and open says a block comment runs on into the next line.
export function tokenize(text, lang, open = false) {
  const tokens = [];
  const push = (s, kind) => {
    const last = tokens[tokens.length - 1];
    if (last && last[1] === kind) last[0] += s; else tokens.push([s, kind]);
  };
  let i = 0, inTag = false; // markup: strings only count inside a tag (a line starting mid-tag isn't seen)
  const at = (re) => { re.lastIndex = i; const m = re.exec(text); return m && m.index === i ? m[0] : null; };
  while (i < text.length) {
    if (open) {
      const end = text.indexOf(lang.block[1], i);
      const stop = end < 0 ? text.length : end + lang.block[1].length;
      push(text.slice(i, stop), "comment");
      i = stop; open = end < 0;
      continue;
    }
    if (lang.line && text.startsWith(lang.line, i) && (lang.line !== "#" || !/[\w$]/.test(text[i - 1] ?? ""))) {
      push(text.slice(i), "comment"); break;
    }
    if (lang.block && text.startsWith(lang.block[0], i)) { open = true; continue; }
    let m;
    if ((!lang.markup || inTag) && (m = at(STRING))) { push(m, "string"); i += m.length; continue; }
    if (lang.tags && (m = at(TAG))) { push(m, "tag"); i += m.length; inTag = true; continue; }
    if (text[i] === ">") inTag = false;
    if (!lang.markup && /\d/.test(text[i]) && !/[\w$]/.test(text[i - 1] ?? "") && (m = at(NUMBER))) { push(m, "number"); i += m.length; continue; }
    if ((m = at(WORD))) {
      const next = text.slice(i + m.length).trimStart()[0];
      push(m, lang.markup ? null : KEYWORDS.has(m) ? "keyword" : /^[A-Z]/.test(m) ? "type" : next === "(" ? "function" : null);
      i += m.length;
      continue;
    }
    push(text[i], null);
    i++;
  }
  return { tokens, open };
}

// Within a changed line: pairs each run of removed lines with the added lines after it (the nth with the nth, as side
// by side does) and, where a pair has a lot in common, sets r.spans on both: [[from, to]] columns of the words that
// differ, by a word-level LCS. A pair with little in common is a rewrite, so it gets none.
export function markChanges(rows) {
  let dels = [], adds = [];
  const flush = () => {
    for (let i = 0; i < Math.min(dels.length, adds.length); i++) [dels[i].spans, adds[i].spans] = wordDiff(dels[i].text, adds[i].text);
    dels = []; adds = [];
  };
  for (const r of rows) {
    if (r.kind === "-") { if (adds.length) flush(); dels.push(r); }
    else if (r.kind === "+") adds.push(r);
    else flush();
  }
  flush();
  return rows;
}

// Two lines -> [oldSpans, newSpans], or [null, null] when under half their length is in common.
// O(words²) per pair; lines over 400 words are skipped.
export function wordDiff(a, b) {
  const wa = a.match(/\w+|\s+|./g) ?? [], wb = b.match(/\w+|\s+|./g) ?? [];
  const n = wa.length, m = wb.length;
  if (!n || !m || n > 400 || m > 400) return [null, null];
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = wa[i] === wb[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const sa = [], sb = [], add = (s, c0, c1) => { const last = s[s.length - 1]; if (last && last[1] === c0) last[1] = c1; else s.push([c0, c1]); };
  let i = 0, j = 0, ca = 0, cb = 0, same = 0;
  while (i < n || j < m) {
    if (i < n && j < m && wa[i] === wb[j]) { same += wa[i].trim() ? wa[i].length : 0; ca += wa[i++].length; cb += wb[j++].length; }
    else if (j < m && (i === n || L[i][j + 1] >= L[i + 1][j])) { add(sb, cb, cb += wb[j++].length); }
    else add(sa, ca, ca += wa[i++].length);
  }
  const len = Math.max(a.trim().length, b.trim().length);
  return !len || same * 2 < len ? [null, null] : [sa, sb];
}
