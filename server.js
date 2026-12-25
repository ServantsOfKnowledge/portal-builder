// Local portal builder: edits project configs, pulls items from archive.org,
// renders the static portal, and pushes it to GitHub Pages via git + gh.
const http = require('http'), fs = require('fs'), path = require('path');
const { execFile, execFileSync } = require('child_process'), { promisify } = require('util');
const run = promisify(execFile);

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data'), WS = path.join(ROOT, 'workspace'), TPL = path.join(ROOT, 'template');
const DB = path.join(DATA, 'projects.json');
const GIT_NAME = process.env.GIT_NAME || 'Omshivaprakash';
const GIT_EMAIL = process.env.GIT_EMAIL || 'omshivaprakash@gmail.com';
const PORT = +process.env.PORT || 4300;
const HOST = process.env.HOST || '127.0.0.1';
const { ADMIN_USER = 'admin', ADMIN_PASSWORD = '' } = process.env;

// Constant-time Basic-auth check; hashing first makes the buffers equal length.
const sha = (x) => require('crypto').createHash('sha256').update(String(x)).digest();
const same = (a, b) => require('crypto').timingSafeEqual(sha(a), sha(b));
function authorized(header, user, pass) {
  const m = /^Basic (.+)$/.exec(header || '');
  if (!m) return false;
  const [u, ...rest] = Buffer.from(m[1], 'base64').toString().split(':');
  return same(u, user) & same(rest.join(':'), pass) ? true : false;
}

const load = () => (fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : {});
// Settings kept on the server (data/settings.json, owner-only). The AI key is never sent back to the browser.
const SETTINGS = path.join(DATA, 'settings.json');
const settings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { return {}; } };
const aiKey = () => settings().aiKey || process.env.ANTHROPIC_API_KEY || '';
const aiModel = () => settings().aiModel || process.env.PB_AI_MODEL || 'claude-haiku-5-5';
const save = (db) => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(DB, JSON.stringify(db, null, 2)); };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const arr = (v) => [].concat(v ?? []);
const strip = (s) => s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

// ---- archive.org -----------------------------------------------------------
async function iaFetch(q, max = Infinity) {
  const docs = [];
  for (let page = 1; ; page++) {
    const u = new URL('https://archive.org/advancedsearch.php');
    u.searchParams.set('q', q);
    for (const f of ['identifier', 'title', 'creator', 'publisher', 'description', 'subject', 'date', 'year', 'imagecount', 'licenseurl', 'volume', 'issue', 'collection', 'language']) u.searchParams.append('fl[]', f);
    u.searchParams.append('sort[]', 'identifier asc');
    u.searchParams.set('rows', '500'); u.searchParams.set('page', page); u.searchParams.set('output', 'json');
    const r = await fetch(u);
    if (!r.ok) throw new Error('archive.org returned ' + r.status);
    const { response } = await r.json();
    if (response.numFound > max) throw new Error(`The query matches ${response.numFound} items (limit ${max}). Narrow the identifier prefix.`);
    docs.push(...response.docs);
    if (!response.docs.length || docs.length >= response.numFound) return docs;
  }
}

// Which IA collection do these items live in? The most common specific one (not opensource, texts, language lists ...).
const GENERIC = /^(opensource|community|additional_collections|texts|opensource_media|inlibrary|printdisabled|internetarchivebooks|americana|booksbylanguage.*|folkscanomy.*|fav-.*)$/i;
function pickCollection(rows) {
  const n = new Map();
  for (const r of rows) for (const c of new Set(arr(r.collection))) if (!GENERIC.test(c)) n.set(c, (n.get(c) || 0) + 1);
  const rank = ([c, k]) => [-k, c === 'ServantsOfKnowledge' ? 0 : 1, c]; // ties: prefer ServantsOfKnowledge
  return [...n].sort((x, y) => { const p = rank(x), q = rank(y); return p[0] - q[0] || p[1] - q[1] || p[2].localeCompare(q[2]); })[0]?.[0] || '';
}
async function inferCollection(ids) {
  const sample = ids.slice(0, 40);
  const docs = await iaFetch(`identifier:(${sample.map((x) => `"${x}"`).join(' OR ')})`);
  return pickCollection(docs);
}

// Learn the identifier pattern from items we already have, so a query never has to pull a whole collection.
// 'jst.janapadavicharas0000sure_1990_07_v11_i1' -> stem 'jst.janapadavicharas'. Null if the items share no small set of stems.
const stemOf = (id) => { const m = /^(.{4,}?[A-Za-z])\d/.exec(id); return m ? m[1] : id.replace(/[\d_.\-]+$/, '') || id; };
function buildQuery(ids, collection) {
  ids = ids.filter(Boolean);
  const col = collection ? `collection:${collection} AND ` : '';
  const stems = [...new Set(ids.map(stemOf))], keep = stems.filter((s) => !stems.some((o) => o !== s && s.startsWith(o)));
  if (keep.length && keep.length <= 8) {
    const idPart = keep.length === 1 ? `identifier:${keep[0]}*` : `identifier:(${keep.map((s) => s + '*').join(' OR ')})`;
    return { prefix: keep.length === 1 ? keep[0] : '', query: `${col}${idPart}` };
  }
  // A shared namespace such as "nsn." in nsn.veralu0000drsh_a9y8: use it as the prefix, listing any item outside it.
  const ns = new Map();
  for (const id of ids) { const m = /^([A-Za-z0-9_-]{2,})\./.exec(id); if (m) ns.set(m[1], (ns.get(m[1]) || 0) + 1); }
  const top = [...ns].sort((a, b) => b[1] - a[1])[0];
  if (top && top[1] >= ids.length / 2) {
    const out = ids.filter((id) => !id.startsWith(top[0] + '.')), terms = [top[0] + '*', ...out.map((x) => `"${x}"`)];
    if (terms.join(' OR ').length <= 6000) return { prefix: out.length ? '' : top[0], query: `${col}identifier:${terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`}` };
  }
  // No tidy pattern: take every start (4+ letters) shared by 3 or more items, and list the remaining identifiers outright.
  const groups = new Map();
  for (const id of ids) if (id.length >= 4) groups.set(id.slice(0, 4), [...(groups.get(id.slice(0, 4)) || []), id]);
  const lcp = (l) => l.reduce((x, y) => { let i = 0; while (x[i] && x[i] === y[i]) i++; return x.slice(0, i); });
  const pre = [...groups.values()].filter((g) => g.length >= 3).map(lcp).filter((x) => x.length >= 4);
  const rest = ids.filter((id) => !pre.some((x) => id.startsWith(x)));
  const terms = [...pre.map((x) => x + '*'), ...rest.map((x) => `"${x}"`)];
  if (!terms.length || terms.join(' OR ').length > 6000) return null; // too long to be a sensible query
  return { prefix: pre.length === 1 && !rest.length ? pre[0] : '', query: `${col}identifier:(${terms.join(' OR ')})` };
}

// IA packs subjects as 'a; b; c'. Portals filter on comma-separated tags, so split on ; and , and rejoin with commas.
const normTags = (v) => [...new Set(arr(v).flatMap((s) => String(s).split(/[;,]/)).map((t) => t.trim()).filter(Boolean))].join(',');
// A year must be a year. Some items carry a language or series name in `level`: keep that text as a tag and
// take the year from the identifier (e.g. ..._1990_07_...), or leave it blank (shown as Unknown).
const YEAR = /^(1[5-9]\d\d|20\d\d)$/;
const idYear = (id) => (/(?:^|[^0-9])(1[5-9]\d\d|20\d\d)(?:[^0-9]|$)/.exec(id || '') || [])[1] || '';
// Roman -> the script of the book's language. The Indic Unicode blocks share one layout, so a single phonetic scheme
// (consonant, vowel and matra offsets) serves Kannada, Telugu, Malayalam, Devanagari and the rest. Spelling is a best guess: the Items column is editable.
const SCRIPT_BASE = { Kannada: 0xc80, Tulu: 0xc80, Telugu: 0xc00, Malayalam: 0xd00, Hindi: 0x900, Marathi: 0x900, Sanskrit: 0x900, Konkani: 0x900, Gujarati: 0xa80, Bengali: 0x980, Punjabi: 0xa00 };
const R_CONS = { k: 0x15, kh: 0x16, g: 0x17, gh: 0x18, c: 0x1a, ch: 0x1a, chh: 0x1b, j: 0x1c, z: 0x1c, jh: 0x1d, t: 0x24, th: 0x25, d: 0x26, dh: 0x27, n: 0x28, p: 0x2a, f: 0x2b, ph: 0x2b, b: 0x2c, bh: 0x2d, m: 0x2e, y: 0x2f, r: 0x30, l: 0x32, v: 0x35, w: 0x35, sh: 0x36, s: 0x38, h: 0x39, q: 0x15 };
const R_VOW = { a: [0x05, 0], aa: [0x06, 0x3e], i: [0x07, 0x3f], ii: [0x08, 0x40], ee: [0x08, 0x40], u: [0x09, 0x41], uu: [0x0a, 0x42], oo: [0x0a, 0x42], e: [0x0e, 0x46], ai: [0x10, 0x48], o: [0x12, 0x4a], au: [0x14, 0x4c] };
function toScript(text, lang, lex = LEX) {
  const base = SCRIPT_BASE[lang]; if (!base) return '';
  const ch = (o) => String.fromCharCode(base + o), V = 0x4d;
  return String(text || '').replace(/[A-Za-z]+/g, (w) => {
    w = w.toLowerCase();
    if (lang === 'Kannada' && w.length >= 3) { if (LEARN[w]) return LEARN[w]; for (const k of rkeys(w)) if (lex[k]) return lex[k]; }
    let out = '', pend = null, i = 0;
    const flush = (conj) => { if (pend !== null) { out += ch(pend) + (conj ? ch(V) : ''); pend = null; } };
    while (i < w.length) {
      const c = ['ksh', 'chh', 'jn', 'gn', 'kh', 'gh', 'ch', 'jh', 'th', 'dh', 'ph', 'bh', 'sh'].find((t) => w.startsWith(t, i)) || w[i];
      if (c === 'ksh') { flush(true); pend = 0x15; flush(true); pend = 0x37; i += 3; continue; }
      if (c === 'jn' || c === 'gn') { flush(true); pend = 0x1c; flush(true); pend = 0x1e; i += 2; continue; }
      if (R_CONS[c] !== undefined) {
        const cur = R_CONS[c];
        if ((pend === 0x28 || pend === 0x2e) && cur !== pend) { out += ch(0x02); pend = null; } else flush(true); // n / m before a different consonant: anusvara
        pend = cur; i += c.length; continue;
      }
      const v = ['aa', 'ee', 'ii', 'oo', 'uu', 'ai', 'au'].find((t) => w.startsWith(t, i)) || w[i];
      if (R_VOW[v]) {
        const north = base === 0x900 || base === 0x980 || base === 0xa00 || base === 0xa80; // no short e / o outside the Dravidian scripts
        const [ind, mat] = north && (v === 'e' || v === 'o') ? [R_VOW[v][0] + 1, R_VOW[v][1] + 1] : R_VOW[v];
        if (pend !== null) { out += ch(pend) + (mat ? ch(mat) : ''); pend = null; } else out += ch(ind);
        i += v.length; continue;
      }
      i++; // letters with no sound in this scheme are dropped
    }
    flush(true); return out;
  });
}
// Word list learned from the portals' own Kannada text: Roman spelling -> the correct Kannada word. It settles what the sound rules cannot
// (long vowels, retroflex ಡ/ದ). knKey() writes a Kannada word in the loose Roman spelling people type; rkeys() lists the ways a typed word may be spelled.
const KN_IV = { 'ಅ': 'a', 'ಆ': 'a', 'ಇ': 'i', 'ಈ': 'i', 'ಉ': 'u', 'ಊ': 'u', 'ಋ': 'ru', 'ಎ': 'e', 'ಏ': 'e', 'ಐ': 'ai', 'ಒ': 'o', 'ಓ': 'o', 'ಔ': 'au' };
const KN_MV = { 'ಾ': 'a', 'ಿ': 'i', 'ೀ': 'i', 'ು': 'u', 'ೂ': 'u', 'ೃ': 'ru', 'ೆ': 'e', 'ೇ': 'e', 'ೈ': 'ai', 'ೊ': 'o', 'ೋ': 'o', 'ೌ': 'au' };
const KN_CR = Object.fromEntries('ಕ k|ಖ kh|ಗ g|ಘ gh|ಙ n|ಚ ch|ಛ chh|ಜ j|ಝ jh|ಞ n|ಟ t|ಠ th|ಡ d|ಢ dh|ಣ n|ತ t|ಥ th|ದ d|ಧ dh|ನ n|ಪ p|ಫ ph|ಬ b|ಭ bh|ಮ m|ಯ y|ರ r|ಱ r|ಲ l|ವ v|ಶ sh|ಷ sh|ಸ s|ಹ h|ಳ l'.split('|').map((x) => x.split(' ')));
function knKey(word) {
  const cs = [...String(word).normalize('NFC')]; let out = '';
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i], n = cs[i + 1];
    if (KN_CR[c]) { out += KN_CR[c]; if (n === '್') i++; else if (!KN_MV[n]) out += 'a'; }
    else if (KN_MV[c]) out += KN_MV[c];
    else if (KN_IV[c]) out += KN_IV[c];
    else if (c === 'ಂ') out += !n || /[ಪಫಬಭಮ]/.test(n) ? 'm' : 'n';
    else if (c === 'ಃ') out += 'h';
    else if (c !== '್' && c !== '‌' && c !== '‍') return ''; // not a clean Kannada word
  }
  return out;
}
function rkeys(w) {
  let b = w.toLowerCase().replace(/c(?!h)/g, 'ch').replace(/w/g, 'v').replace(/z/g, 'j').replace(/f/g, 'ph').replace(/q/g, 'k').replace(/aa+/g, 'a').replace(/ii+/g, 'i').replace(/uu+/g, 'u').replace(/m(?=[^aeiouybpmh])/g, 'n');
  const set = new Set();
  for (const e of [b.replace(/ee+/g, 'i'), b.replace(/ee+/g, 'e')])
    for (const o of [e.replace(/oo+/g, 'u'), e.replace(/oo+/g, 'o')])
      for (const x of [o, o.replace(/sh/g, 's'), o.replace(/s(?!h)/g, 'sh')]) set.add(x);
  return [...set];
}
function buildLexicon(texts) {
  const count = new Map();
  for (const t of texts) for (const w of String(t || '').match(/[ಀ-೿‌‍]+/g) || []) count.set(w, (count.get(w) || 0) + 1);
  const best = new Map();
  for (const [w, n] of count) { const k = knKey(w); if (k.length < 3) continue; const o = best.get(k); if (!o || n > o[1] || (n === o[1] && w.length > o[0].length)) best.set(k, [w, n]); }
  return Object.fromEntries([...best].sort().map(([k, [w]]) => [k, w]));
}
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const LEX = readJson(path.join(ROOT, 'lexicon', 'kn.json'));
const LEARN_FILE = path.join(DATA, 'lexicon-learned.json'), LEARN = readJson(LEARN_FILE); // words the user corrected by hand: typed word -> Kannada
// Learn from a hand-corrected title: when the Roman and Kannada titles have the same number of words, pair them up.
function learnFrom(books) {
  let n = 0;
  for (const b of books) {
    if (b.altSrc !== 'user' || !b.titleAlt) continue;
    const tw = b.title.split(/\s+/).map((x) => x.replace(/[^\p{L}]/gu, '')).filter(Boolean), aw = b.titleAlt.split(/\s+/).map((x) => x.replace(/[^\p{L}‌‍]/gu, '')).filter(Boolean);
    if (tw.length !== aw.length) continue;
    tw.forEach((w, i) => { if (/^[A-Za-z]{3,}$/.test(w) && /^[ಀ-೿‌‍]+$/.test(aw[i]) && LEARN[w.toLowerCase()] !== aw[i]) { LEARN[w.toLowerCase()] = aw[i]; n++; } });
  }
  if (n) { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(LEARN_FILE, JSON.stringify(LEARN, null, 1)); }
}

const targetLang = (b, portal) => (b.language && SCRIPT_BASE[langName(b.language)] ? langName(b.language) : /^kn/.test(portal || '') ? 'Kannada' : '');
// A title needs transliterating when most of its letters are Latin and the book's language has another script.
const isRoman = (t) => { const l = String(t || '').match(/\p{L}/gu) || []; return l.length > 0 && l.filter((x) => /[A-Za-z]/.test(x)).length * 2 > l.length; };

function cleanBook(b) {
  const lv = String(b.level ?? '').trim();
  if (lv === '') return b;
  if (YEAR.test(lv)) return typeof b.level === 'number' ? b : { ...b, level: Number(lv) };
  return { ...b, level: Number(idYear(b.identifier)) || '', tags: normTags([b.tags, lv]) };
}
// IA gives "Kannada", "kan" or "eng"; keep one English name per language (shown in Kannada on Kannada portals).
const LANGS = { kan: 'Kannada', eng: 'English', san: 'Sanskrit', hin: 'Hindi', tel: 'Telugu', tam: 'Tamil', mal: 'Malayalam', mar: 'Marathi', tul: 'Tulu', kok: 'Konkani', urd: 'Urdu', ben: 'Bengali', guj: 'Gujarati', pan: 'Punjabi' };
const LANG_KN = { Kannada: 'ಕನ್ನಡ', English: 'ಇಂಗ್ಲಿಷ್', Sanskrit: 'ಸಂಸ್ಕೃತ', Hindi: 'ಹಿಂದಿ', Telugu: 'ತೆಲುಗು', Tamil: 'ತಮಿಳು', Malayalam: 'ಮಲಯಾಳಂ', Marathi: 'ಮರಾಠಿ', Tulu: 'ತುಳು', Konkani: 'ಕೊಂಕಣಿ' };
const langName = (v) => { const t = String(v || '').trim(); return LANGS[t.toLowerCase().slice(0, 3)] && t.length <= 3 ? LANGS[t.toLowerCase()] : t ? t[0].toUpperCase() + t.slice(1).toLowerCase() : ''; };
const langOf = (b) => langName(b.language);
function toBook(d, info) {
  const author = arr(d.creator).join(', ');
  return {
    identifier: d.identifier,
    title: arr(d.title)[0] || d.identifier,
    author,
    publisher: arr(d.publisher).join(', '),
    info: info || strip(arr(d.description).join(' ')),
    note: strip(arr(d.description).join(' ')).slice(0, 1200), // the item's own IA description, shown on its card
    tags: normTags(d.subject),
    level: Number(d.year) || (d.date ? Number(d.date.slice(0, 4)) : '') || '',
    authorUrl: author ? `https://archive.org/search?query=creator%3A%22${encodeURIComponent(author).replace(/%20/g, '+')}%22` : '',
    url: `https://archive.org/details/${d.identifier}`,
    cover: `https://archive.org/services/img/${d.identifier}`,
    pages: Number(d.imagecount) || '',
    license: arr(d.licenseurl)[0] || '',
    volume: String(arr(d.volume)[0] || ''),
    issue: String(arr(d.issue)[0] || ''),
    language: langName(arr(d.language)[0]),
  };
}

// Refresh: archive.org wins, but only for fields it actually has (publication year, title, author, ...).
const REFRESH = ['language', 'note', 'title', 'author', 'publisher', 'tags', 'level', 'authorUrl', 'pages', 'license', 'volume', 'issue'];
function refreshBooks(books, fresh) {
  let n = 0;
  const out = books.map((b) => {
    const f = fresh.get(b.identifier);
    if (!f) return b;
    n++;
    return cleanBook({ ...b, ...Object.fromEntries(REFRESH.filter((k) => f[k] !== '' && f[k] != null).map((k) => [k, f[k]])) });
  });
  return { books: out, n };
}
async function refreshFromIA(books, log) {
  const fresh = new Map(), ids = books.map((b) => b.identifier);
  try {
    for (let i = 0; i < ids.length; i += 40)
      for (const d of await iaFetch(`identifier:(${ids.slice(i, i + 40).map((x) => `"${x}"`).join(' OR ')})`)) fresh.set(d.identifier, toBook(d));
  } catch (e) { log.push(`(could not reach archive.org: ${e.message}; kept the existing details)`); return books; }
  const r = refreshBooks(books, fresh);
  log.push(`Refreshed ${r.n} of ${books.length} items from archive.org (publication year, title, author, publisher, subjects, pages, licence).`);
  return r.books;
}

// Items that no longer exist on archive.org (looked up by identifier). On any error nothing is reported missing.
// Search can lag behind uploads, so anything search does not return is confirmed against the metadata API (gone or dark = missing).
async function itemGone(id) {
  try {
    const r = await fetch(`https://archive.org/metadata/${encodeURIComponent(id)}`);
    if (!r.ok) return false;
    const j = await r.json();
    return !j.metadata || !!j.is_dark;
  } catch { return false; } // can't tell: do not report it missing
}
async function missingOnIA(ids) {
  try {
    const have = new Set();
    for (let i = 0; i < ids.length; i += 40)
      for (const d of await iaFetch(`identifier:(${ids.slice(i, i + 40).map((x) => `"${x}"`).join(' OR ')})`)) have.add(d.identifier);
    const cand = ids.filter((x) => !have.has(x)), gone = [];
    for (let i = 0; i < cand.length; i += 6) (await Promise.all(cand.slice(i, i + 6).map(async (x) => (await itemGone(x)) && x))).forEach((x) => x && gone.push(x));
    return gone;
  } catch { return []; }
}

// Checks run before Preview / Launch / Modernise.
async function checkBooks(books, originalIds) {
  const ids = books.map((b) => b.identifier), seen = new Set(), dupes = new Set();
  ids.forEach((x) => (seen.has(x) ? dupes.add(x) : seen.add(x)));
  const orig = new Set(originalIds || []);
  const missing = (await missingOnIA([...seen])).map((id) => ({ identifier: id, title: books.find((b) => b.identifier === id)?.title || '', original: orig.has(id) }));
  return {
    total: books.length, missing, duplicates: [...dupes],
    noTitle: books.filter((b) => !String(b.title || '').trim()).map((b) => b.identifier),
    noYear: books.filter((b) => !YEAR.test(String(cleanBook(b).level ?? ''))).length,
  };
}

// The portal's original items, read from git: the oldest backup-old-design-* branch if there is one, else the fullest
// recent version of issues.json on the default branch (so a portal that was overwritten can be put back).
const booksOf = (j) => (Array.isArray(j) ? j : j.books || []).filter((b) => b && b.identifier).map((b) => ({ ...b, tags: normTags(b.tags) }));
async function gitOriginal(p) {
  ownerOk(p.owner);
  const repo = `${p.owner}/${p.repo || p.slug}`, dir = path.join(DATA, 'orig', p.slug), log = [];
  if (fs.existsSync(path.join(dir, '.git'))) await sh('git', ['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*'], dir, log);
  else { fs.mkdirSync(path.dirname(dir), { recursive: true }); await sh('gh', ['repo', 'clone', repo, dir, '--', '--no-checkout'], path.dirname(dir), log); }
  const git = async (...a) => (await run('git', a, { cwd: dir, maxBuffer: 100e6 })).stdout;
  const refs = (await git('for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/')).split('\n').filter(Boolean);
  const backup = refs.filter((r) => /\/backup-old-design-\d/.test(r)).sort()[0];
  if (backup) return { source: backup, books: booksOf(JSON.parse(await git('show', `${backup}:issues.json`))) };
  const br = refs.includes('origin/' + (p.defaultBranch || 'master')) ? 'origin/' + (p.defaultBranch || 'master') : refs.find((r) => /\/(master|main)$/.test(r));
  let best = { source: br, books: [] };
  for (const c of (await git('log', '--format=%H', '-n', '30', br, '--', 'issues.json')).split('\n').filter(Boolean)) {
    try { const b = booksOf(JSON.parse(await git('show', `${c}:issues.json`))); if (b.length > best.books.length) best = { source: `${br} @ ${c.slice(0, 7)}`, books: b }; } catch { /* not JSON at that commit */ }
  }
  return best;
}

// Existing rows win (so hand edits stay), but gain any fields they were missing (pages, licence, ...).
function merge(existing, fresh) {
  const byId = new Map(fresh.map((b) => [b.identifier, b]));
  const have = new Set(existing.map((b) => b.identifier));
  const added = fresh.filter((b) => !have.has(b.identifier));
  const kept = existing.map((b) => cleanBook({ ...byId.get(b.identifier), ...b, tags: normTags(b.tags) }));
  return { books: [...kept, ...added].sort((a, b) => a.identifier.localeCompare(b.identifier)), added: added.length };
}

// ---- site rendering --------------------------------------------------------
const GA = (id) => id && `<script async src="https://www.googletagmanager.com/gtag/js?id=${esc(id)}"></script>
    <script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${esc(id)}');</script>`;

function validate(p) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(p.slug || '')) throw new Error('slug: lowercase letters, digits, hyphens');
  if (!/^[A-Za-z0-9-]+$/.test(p.owner || '')) throw new Error('GitHub owner (org/user) is invalid');
  if (!/^[A-Za-z0-9._-]+$/.test(p.repo || p.slug)) throw new Error('repo name is invalid');
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(p.domain || '')) throw new Error('base domain is invalid');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(p.sub || p.slug)) throw new Error('subdomain is invalid');
}

const safeUrl = (u) => (/^https?:\/\//.test(u || '') ? esc(u) : '');

const UI = {
  en: { SEARCH: 'Search title, author, year…', SEARCHLABEL: 'Search', ALL: 'All', TOPICS: 'Topics', ALLTOPICS: 'All topics', ALLVOLS: 'All volumes', ALLLANGS: 'All languages', RANDOM: 'Random issue', SKIP: 'Skip to the list',
    ABOUT: 'About this collection', NONE: 'Nothing matches your search.', PREV: 'Previous', NEXT: 'Next', CLOSE: 'Close',
    NEWTAB: 'Open in new tab', ITEMS: 'items', PAGES: 'pages', DOWNLOAD: 'Download', VOL: 'Vol.', ISSUE: 'No.', UNKNOWN: 'Year unknown', LICENSE: 'Licence' },
  kn: { SEARCH: 'ಶೀರ್ಷಿಕೆ, ಲೇಖಕ, ವರ್ಷ ಹುಡುಕಿ…', SEARCHLABEL: 'ಹುಡುಕಿ', ALL: 'ಎಲ್ಲಾ', TOPICS: 'ವಿಷಯಗಳು', ALLTOPICS: 'ಎಲ್ಲಾ ವಿಷಯಗಳು', ALLVOLS: 'ಎಲ್ಲಾ ಸಂಪುಟಗಳು', ALLLANGS: 'ಎಲ್ಲಾ ಭಾಷೆಗಳು', RANDOM: 'ಯಾದೃಚ್ಛಿಕ ಸಂಚಿಕೆ', SKIP: 'ಪಟ್ಟಿಗೆ ಹೋಗಿ',
    ABOUT: 'ಈ ಸಂಗ್ರಹದ ಬಗ್ಗೆ', NONE: 'ಹುಡುಕಾಟಕ್ಕೆ ಹೊಂದುವ ಸಂಚಿಕೆಗಳಿಲ್ಲ.', PREV: 'ಹಿಂದಿನದು', NEXT: 'ಮುಂದಿನದು', CLOSE: 'ಮುಚ್ಚಿ',
    NEWTAB: 'ಹೊಸ ಟ್ಯಾಬ್‌ನಲ್ಲಿ ತೆರೆಯಿರಿ', ITEMS: 'ಸಂಚಿಕೆಗಳು', PAGES: 'ಪುಟಗಳು', DOWNLOAD: 'ಡೌನ್‌ಲೋಡ್', VOL: 'ಸಂಪುಟ', ISSUE: 'ಸಂಚಿಕೆ', UNKNOWN: 'ವರ್ಷ ತಿಳಿದಿಲ್ಲ', LICENSE: 'ಪರವಾನಗಿ' },
};

const pick = (re, s) => (re.exec(s || '') || [])[1] || '';
const volOf = (b) => b.volume || pick(/(?:ಸಂಪುಟ|vol(?:ume)?\.?)[\s\-:.]*(\d+)/i, b.title);
const issOf = (b) => b.issue || pick(/(?:ಸಂಚಿಕೆ|issue|no\.?)[\s\-:.]*(\d+)/i, b.title);
const yearOf = (b) => (b.level === '' || b.level == null ? '' : String(b.level));

function licenseLabel(url, fallback) {
  const m = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/([\d.]+)/.exec(url);
  return !m ? fallback : m[1] === 'publicdomain' ? 'CC0' : `CC ${m[2].toUpperCase()} ${m[3]}`;
}

// Chronological: by year (unknown last), then identifier with numbers compared as numbers.
function sortBooks(books) {
  const y = (b) => (yearOf(b) === '' ? Infinity : +b.level);
  return [...books].sort((a, b) => (y(a) < y(b) ? -1 : y(a) > y(b) ? 1 : a.identifier.localeCompare(b.identifier, 'en', { numeric: true })));
}

const qOf = (b) => [b.title, b.titleAlt, b.author, b.publisher, b.tags, b.level, volOf(b), issOf(b), b.identifier].join(' ').normalize('NFC').toLowerCase();
// Bump when the portal template gains something worth rolling out to existing portals.
// 1 = the original design (carries no marker), 2 = centred white design, SOK credit, paged loading, search index,
// 3 = one flat list (no per-year sections), comma-separated subject tags, 4 = logo left with the title centred,
// 5 = subject topic filters, each item's own IA description on its card,
// 6 = volumes as a filter (All shows every item in one list), 7 = extra logos and an author box,
// 8 = optional transliteration of Roman titles into the book's own script, 9 = language filter when items are in more than one language.
const DESIGN_VERSION = 11; // bump whenever template/ changes in a way existing portals should pick up
const PAGE = 30; // cards per page; later pages load as the reader scrolls
function cardHtml(b, h, ui, read) {
  const vol = volOf(b), iss = issOf(b), id = esc(b.identifier);
  const author = b.author ? (safeUrl(b.authorUrl) ? `<a href="${safeUrl(b.authorUrl)}" target="_blank" rel="noopener">${esc(b.author)}</a>` : esc(b.author)) : '';
  const facts = [iss && `${ui.ISSUE} ${esc(iss)}`, b.pages && `${esc(b.pages)} ${ui.PAGES}`].filter(Boolean).join(' · ');
  const open = (cls, label) => `<a class="open ${cls}" data-id="${id}" data-title="${esc(b.title)}" href="${esc(b.url)}" target="_blank" rel="noopener">${label}</a>`;
  return `<li class="card" data-id="${id}" data-year="${esc(yearOf(b) || 'unknown')}" data-vol="${esc(vol)}" data-lang="${esc(langOf(b))}">
<a class="cover open" data-id="${id}" data-title="${esc(b.title)}" href="${esc(b.url)}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true"><img src="${esc(b.cover)}" alt="" loading="lazy" decoding="async" width="300" height="400"></a>
<${h}>${open('t', esc(b.title))}</${h}>
${b.titleAlt ? `<p class="roman">${esc(b.titleAlt)}</p>` : ''}${author ? `<p class="meta">${author}</p>` : ''}${facts ? `<p class="meta">${facts}</p>` : ''}${b.note ? `<p class="note" tabindex="0" role="button" aria-expanded="false">${esc(b.note)}</p>` : ''}
<p class="links">${open('read', esc(read))}<a href="https://archive.org/download/${id}" target="_blank" rel="noopener">${ui.DOWNLOAD}</a>${safeUrl(b.license) ? `<a href="${safeUrl(b.license)}" target="_blank" rel="noopener">${esc(licenseLabel(b.license, ui.LICENSE))}</a>` : ''}</p>
</li>`;
}

// Whole list is rendered at build time: crawlers and no-JS readers get real content; JS only filters it.
function renderList(books, ui, read) {
  return `<ul class="cards">${sortBooks(books).map((b) => cardHtml(b, 'h2', ui, read)).join('')}</ul>`;
}

// Volumes as their own filter (numeric order); only when there are at least two.
function languagesHtml(books, ui) {
  const langs = [...new Set(books.map(langOf).filter(Boolean))].sort();
  if (langs.length < 2) return '';
  const pill = (val, label, on) => `<button type="button" class="pill" data-lang="${esc(val)}" aria-pressed="${on}">${esc(label)}</button>`;
  const show = (l) => (ui === UI.kn && LANG_KN[l]) || l;
  return pill('any', ui.ALLLANGS, true) + langs.map((l) => pill(l, show(l), false)).join('');
}
function volumesHtml(books, ui) {
  const vols = [...new Set(books.map(volOf).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (vols.length < 2) return '';
  const pill = (val, label, on) => `<button type="button" class="pill" data-vol="${esc(val)}" aria-pressed="${on}">${esc(label)}</button>`;
  return `<span class="sr">${esc(ui.VOL)}</span>` + pill('any', ui.ALLVOLS, true) + vols.map((v) => pill(v, `${ui.VOL} ${v}`, false)).join('');
}

// Subjects as independent filters: only ones that actually split the list (2+ items, not every item), most common first.
const tagsOf = (b) => normTags(b.tags).split(',').filter(Boolean);
function topicsHtml(books, ui) {
  const n = new Map();
  for (const b of books) for (const t of tagsOf(b)) n.set(t, (n.get(t) || 0) + 1);
  const top = [...n].filter(([, c]) => c >= 2 && c < books.length).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 24);
  if (!top.length) return '';
  const pill = (val, label, on) => `<button type="button" class="pill" data-topic="${esc(val)}" aria-pressed="${on}">${esc(label)}</button>`;
  return `<span class="sr">${esc(ui.TOPICS)}</span>` + pill('any', ui.ALLTOPICS, true) + top.map(([t]) => pill(t, t, false)).join('');
}

function pillsHtml(books, ui) {
  const years = [...new Set(books.map(yearOf))].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a - b));
  const pill = (val, label, on) => `<button type="button" class="pill" data-year="${esc(val)}" aria-pressed="${on}">${esc(label)}</button>`;
  if (years.length < 2) return ''; // a single group needs no filter
  return pill('any', ui.ALL, true) + years.map((yr) => pill(yr || 'unknown', yr || ui.UNKNOWN, false)).join('');
}

function jsonLd(p, site, books) {
  return JSON.stringify({
    '@context': 'https://schema.org', '@type': 'CollectionPage', name: p.title, description: p.description, url: site + '/', inLanguage: p.lang || undefined,
    publisher: p.orgName ? { '@type': 'Organization', name: p.orgName, url: p.orgUrl || undefined } : undefined,
    mainEntity: { '@type': 'ItemList', numberOfItems: books.length, itemListElement: books.map((b, i) => ({
      '@type': 'ListItem', position: i + 1,
      item: { '@type': 'CreativeWork', name: b.title, url: b.url, author: b.author ? { '@type': 'Person', name: b.author } : undefined,
        datePublished: yearOf(b) || undefined, license: b.license || undefined },
    })) },
  }).replace(/</g, '\\u003c');
}

// "Name | https://site | optional logo URL" per line
function partnersHtml(text) {
  const items = String(text || '').split('\n').map((l) => l.split('|').map((x) => x.trim())).filter(([n, u]) => n && safeUrl(u));
  if (!items.length) return '';
  return '<ul class="partners">' + items.map(([n, u, img]) =>
    `<li><a href="${safeUrl(u)}" target="_blank" rel="noopener">${safeUrl(img) ? `<img src="${safeUrl(img)}" alt="" loading="lazy" height="20"> ` : ''}${esc(n)}</a></li>`).join('') + '</ul>';
}

// "Name | link | image" per line; image is an https URL or a file copied into img/
const imgSrc = (u) => (/^https?:\/\//.test(u || '') ? esc(u) : /^(?:\.?\/)?img\/[\w.-]+$/.test(u || '') ? './' + esc(u.replace(/^\.?\//, '')) : '');
function logosHtml(text) {
  return String(text || '').split('\n').map((l) => l.split('|').map((x) => x.trim())).filter(([, , i]) => imgSrc(i))
    .map(([n, u, i]) => { const im = `<img src="${imgSrc(i)}" alt="${esc(n)}" height="40">`; return safeUrl(u) ? `<a href="${safeUrl(u)}" target="_blank" rel="noopener">${im}</a>` : im; }).join('');
}
// The organisation sits beside the Sanchaya logo: its logo linked to its website, or just its name when no logo was uploaded.
function orgHtml(p, hasLogo) {
  const name = String(p.orgName || '').trim(), url = safeUrl(p.orgUrl);
  if (hasLogo && !/img\/org-logo\.png/.test(p.logos || '')) return logosHtml(`${name} | ${p.orgUrl || ''} | ./img/org-logo.png`);
  if (!name || /^sanchaya$/i.test(name)) return '';
  return `<a class="orgname"${url ? ` href="${url}" target="_blank" rel="noopener"` : ''}>${esc(name)}</a>`;
}
// One About card: the description (or author bio), with the organisation/author picture beside it; long text is clamped with a More toggle.
function aboutHtml(p, authorImage) {
  const img = imgSrc(authorImage), imgLink = safeUrl(p.authorUrl);
  const paras = String(p.authorBio || '').split(/\n+/).filter(Boolean);
  const desc = String(p.description || '').trim();
  const same = paras.length && paras.join(' ').replace(/\s+/g, ' ') === desc.replace(/\s+/g, ' ');
  const texts = paras.length ? (same || !desc ? paras : [desc, ...paras]) : (desc ? [desc] : []);
  if (!texts.length && !img && !p.authorName) return '';
  const body = texts.map((t) => `<p>${esc(t)}</p>`).join('');
  const long = texts.join(' ').length > 260;
  return `<section class="aboutbox${long ? '' : ' open'}">${img ? (() => { const t = `<img src="${img}" alt="${esc(p.authorName || '')}" width="84" height="84" loading="lazy">`; return imgLink ? `<a href="${imgLink}" target="_blank" rel="noopener">${t}</a>` : t; })() : ''}<div class="txt">${p.authorName ? `<h2>${safeUrl(p.authorUrl) ? `<a href="${safeUrl(p.authorUrl)}" target="_blank" rel="noopener">${esc(p.authorName)}</a>` : esc(p.authorName)}</h2>` : ''}<div class="clip">${body}</div>${long ? '<button type="button" class="morebtn" data-more="Read more" data-less="Show less">Read more</button>' : ''}</div></section>`;
}

// The portal is published by Sanchaya and Sanchi Foundation with Servants of Knowledge; never the books' publisher.
const LEGACY_FOOTER = 'This portal is built in collaboration with Servants of Knowledge and Sanchaya.';
function creditHtml(p) {
  if (p.footer && p.footer !== LEGACY_FOOTER) return esc(p.footer);
  const a = (u, t) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`;
  return `Published by ${a('https://sanchaya.org', 'Sanchaya')} | ${a('https://sanchifoundation.org', 'Sanchi Foundation')} in collaboration with ${a('https://research.servantsofknowledge.in', 'Servants of Knowledge')}.`;
}

function build(p) {
  validate(p);
  p = { ...p, books: p.books.map(cleanBook) };
  const dir = path.join(WS, p.slug);
  fs.mkdirSync(dir, { recursive: true });
  for (const d of ['css', 'img']) fs.cpSync(path.join(TPL, d), path.join(dir, d), { recursive: true });
  const assets = path.join(DATA, 'assets', p.slug);
  const fav = path.join(assets, 'favicon.png'), has = (n) => fs.existsSync(path.join(assets, n + '.png'));
  for (const n of ['org-logo', 'author']) { // never the Sanchaya logo.png: an uploaded organisation logo sits beside it
    if (has(n)) fs.copyFileSync(path.join(assets, n + '.png'), path.join(dir, 'img', n + '.png')); else fs.rmSync(path.join(dir, 'img', n + '.png'), { force: true });
  }
  if (fs.existsSync(fav)) for (const n of ['favicon-32x32.png', 'android-chrome-192x192.png']) fs.copyFileSync(fav, path.join(dir, 'img', 'ico', n));
  const extra = path.join(assets, 'extra');
  if (fs.existsSync(extra)) fs.cpSync(extra, path.join(dir, 'img'), { recursive: true });
  const host = `${p.sub || p.slug}.${p.domain}`, site = 'https://' + host;
  const ui = UI[String(p.lang || 'en').split('-')[0]] || UI.en;
  const read = p.readLabel || 'Read';
  const sorted = sortBooks(p.books);
  const v = {
    LANG: esc(p.lang || 'kn'), TITLE: esc(p.title), TAGLINE: esc(p.tagline), DESC: esc(p.description),
    AUTHOR: esc(p.orgName), SITE: site, OGIMG: esc(sorted[0]?.cover || ''), GA: GA(p.gaId) || '',
    PARTNERS: partnersHtml(p.partners), LOGOS: orgHtml(p, has('org-logo')) + logosHtml(p.logos), ABOUTBOX: aboutHtml(p, has('author') ? './img/author.png' : p.authorImage), CREDIT: creditHtml(p),
    LIST: renderList(sorted.slice(0, PAGE), ui, read) + (sorted.length > PAGE ? '<div id="more" data-pages="' + Math.ceil(sorted.length / PAGE) + '"></div>' : ''), PILLS: pillsHtml(p.books, ui), TOPICS: topicsHtml(p.books, ui), VOLS: volumesHtml(p.books, ui), LANGS: languagesHtml(p.books, ui), COUNT: `${p.books.length} / ${p.books.length} ${esc(ui.ITEMS)}`,
    LDJSON: jsonLd(p, site, sorted), FRAME: String(p.openMode === 'frame'), TJSON: JSON.stringify({ items: ui.ITEMS }).replace(/</g, '\\u003c'),
    SOK: `${fs.existsSync(path.join(TPL, 'img', 'sok-logo.png')) ? '<img src="./img/sok-logo.png" alt="">' : ''}<span>A <a href="https://archive.org/details/ServantsOfKnowledge" target="_blank" rel="noopener">Servants of Knowledge</a> Initiative</span>`,
    DESIGN: DESIGN_VERSION, READ: esc(read), ...Object.fromEntries(Object.entries(ui).map(([k, t]) => ['T_' + k, esc(t)])),
  };
  const viewer = p.openMode === 'frame' ? fs.readFileSync(path.join(TPL, 'viewer.html'), 'utf8') : '';
  const html = fs.readFileSync(path.join(TPL, 'index.html'), 'utf8').replace('__VIEWER__', () => viewer)
    .replace(/__([A-Z_]+)__/g, (m, k) => (k in v ? v[k] : m));
  fs.writeFileSync(path.join(dir, 'index.html'), html);
  fs.rmSync(path.join(dir, 'p'), { recursive: true, force: true });
  if (sorted.length > PAGE) fs.mkdirSync(path.join(dir, 'p'));
  for (let i = PAGE, n = 1; i < sorted.length; i += PAGE, n++) fs.writeFileSync(path.join(dir, 'p', n + '.html'), renderList(sorted.slice(i, i + PAGE), ui, read));
  fs.writeFileSync(path.join(dir, 'search.json'), JSON.stringify(sorted.map((b, i) => [b.identifier, yearOf(b) || 'unknown', qOf(b), Math.floor(i / PAGE), tagsOf(b), volOf(b), langOf(b)])));
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify({ books: p.books }, null, 2));
  fs.writeFileSync(path.join(dir, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${site}/</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod></url></urlset>\n`);
  fs.writeFileSync(path.join(dir, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`);
  fs.writeFileSync(path.join(dir, 'CNAME'), host + '\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.DS_Store\n');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${p.title}\n\nDigital archive hosted at **https://${host}**\n\nPublished by ${p.orgName || p.owner}. Items come from Internet Archive query:\n\n    ${p.query}\n`);
  fs.writeFileSync(path.join(dir, 'push.sh'), '#!/bin/sh\ngit push origin master\ngit push origin master:gh-pages\n', { mode: 0o755 });
  return { dir, host };
}

// ---- git / GitHub ----------------------------------------------------------
async function sh(cmd, args, cwd, log) {
  log.push('$ ' + [cmd, ...args].join(' '));
  try {
    const { stdout, stderr } = await run(cmd, args, { cwd });
    const out = (stdout + stderr).trim();
    if (out) log.push(out);
    return stdout;
  } catch (e) {
    log.push(((e.stderr || '') + (e.stdout || '') || e.message).trim());
    throw e;
  }
}

async function launch(p, log) {
  const { dir, host } = build(p);
  const g = (...a) => sh('git', a, dir, log);
  const br = p.defaultBranch || 'master';
  const fresh = !fs.existsSync(path.join(dir, '.git'));
  if (fresh) await g('init', '-b', br);
  await g('config', 'user.name', GIT_NAME);
  await g('config', 'user.email', GIT_EMAIL);
  await g('add', '-A');
  if ((await run('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim())
    await g('commit', '-m', fresh ? 'Initial portal' : 'Update issues');
  else log.push('(nothing new to commit)');

  const repo = `${p.owner}/${p.repo || p.slug}`;
  const url = `${process.env.GITHUB_BASE || 'https://github.com'}/${repo}.git`;
  const exists = await sh('gh', ['repo', 'view', repo], dir, log).then(() => true, () => false);
  if (!exists) await sh('gh', ['repo', 'create', repo, '--public', '--description', p.title.slice(0, 340)], dir, log);
  const hasOrigin = (await run('git', ['remote'], { cwd: dir })).stdout.split('\n').includes('origin');
  await g('remote', hasOrigin ? 'set-url' : 'add', 'origin', url);
  await g('push', '-u', 'origin', br);
  await g('push', 'origin', `${br}:gh-pages`);
  await sh('gh', ['api', '-X', 'POST', `repos/${repo}/pages`, '-f', 'source[branch]=gh-pages', '-f', 'source[path]=/'], dir, log)
    .catch(() => log.push('(Pages already enabled, or enable it in repo Settings → Pages)'));
  log.push(`\nDone. Add DNS: ${p.sub || p.slug}  CNAME  ${p.owner.toLowerCase()}.github.io.`);
  log.push(`Then tick "Enforce HTTPS" in the repo's Pages settings once DNS resolves → https://${host}`);
}


// ---- existing portals on GitHub: list, import, modernise -------------------
const ghJson = async (args) => (await run('gh', ['api', ...args], { maxBuffer: 50e6 })).stdout;
const ownerOk = (o) => { if (!/^[A-Za-z0-9-]+$/.test(o || '')) throw new Error('GitHub owner is invalid'); return o; };
const ndjson = (t) => t.split('\n').filter(Boolean).map((l) => JSON.parse(l));

// Every repo of an org (or user) that has an issues.json in its root, i.e. a portal.
async function listPortals(owner) {
  ownerOk(owner);
  const jq = '.[] | {name,default_branch,description,archived,pushed_at}';
  let repos;
  try { repos = ndjson(await ghJson([`orgs/${owner}/repos?per_page=100&type=public`, '--paginate', '--jq', jq])); }
  catch { repos = ndjson(await ghJson([`users/${owner}/repos?per_page=100&type=owner`, '--paginate', '--jq', jq])); }
  const db = load(), out = [];
  for (let i = 0; i < repos.length; i += 6) {
    await Promise.all(repos.slice(i, i + 6).map(async (r) => {
      try {
        const names = JSON.parse(await ghJson([`repos/${owner}/${r.name}/contents/?ref=${encodeURIComponent(r.default_branch)}`, '--jq', '[.[].name]']));
        if (!names.includes('issues.json')) return;
        const cname = names.includes('CNAME') ? (await ghJson([`repos/${owner}/${r.name}/contents/CNAME`, '-H', 'Accept: application/vnd.github.raw'])).trim() : '';
        const slug = slugOfRepo(r.name);
        out.push({ ...r, domain: cname, slug, imported: !!db[slug], modernised: !!db[slug]?.modernised });
      } catch { /* unreadable repo: skip */ }
    }));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
const slugOfRepo = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Turn an old portal's files into a project config (best effort; everything stays editable).
// Extra logos and an author image/bio found in an old index.html. Heuristic; the builder lets the user edit the result.
function extractBranding(html) {
  html = String(html || '');
  const author = { authorName: '', authorImage: '', authorBio: '' };
  const blk = /<(div|section|aside|figure)\b[^>]*(?:class|id)=["'][^"']*\b(?:author|bio|about-author)\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/i.exec(html);
  if (blk && !blk[2].includes('{{')) {
    author.authorImage = (/<img[^>]+src=["']([^"']+)/i.exec(blk[2]) || [])[1] || '';
    author.authorName = strip((/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(blk[2]) || [])[1] || '');
    author.authorBio = strip(blk[2].replace(/<h[1-6][\s\S]*?<\/h[1-6]>/gi, ' ').replace(/<img[^>]*>/gi, ' ').replace(/<\/p>/gi, '\n'));
  }
  if (!author.authorImage) { // no author class: an image, then a heading, then a substantial paragraph, as in the old col-4 / col-8 layout
    const m = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<h([2-5])[^>]*>([\s\S]*?)<\/h\2>[\s\S]{0,400}?<p[^>]*>([\s\S]*?)<\/p>/i.exec(html.replace(/<!--[\s\S]*?-->/g, ''));
    if (m && !/\{\{|archive\.org/i.test(m[1]) && strip(m[4]).length > 80) Object.assign(author, { authorImage: m[1], authorName: strip(m[3].replace(/<br\s*\/?>/gi, ' ')), authorBio: strip(m[4]) });
  }
  // An intro picture that is really an organisation logo (named *logo*, or also used in the header) belongs with the logos, not in a round author photo.
  const used = (src) => html.split(src).length - 1;
  const asLogo = author.authorImage && (/logo/i.test(author.authorImage) || used(author.authorImage) >= 2) ? author.authorImage : '';
  if (asLogo) author.authorImage = '';
  // The old template's stock images, and Sanchaya / Sanchi / Servants of Knowledge (credited in the footer already), are not "extra".
  const STOCK = /(^|\/)(logo\.png|logo_(sanchaya|jsbooks|pythonbooks)\.png|level\.png|rxintro\.jpg|social_[a-z]+\.png|glyphicons[^/]*|sanchaya[^/]*|sanchi[^/]*|servants[^/]*|sok-logo[^/]*)$/i;
  const OWN = /sanchaya\.org|sanchifoundation\.org|servantsofknowledge|sanchi-logo|domain=sanchaya\.org/i;
  const seen = new Set(), lines = [];
  for (const m of html.matchAll(/(?:<a\b[^>]*href=["']([^"']*)["'][^>]*>\s*)?<img\b([^>]*)>/gi)) {
    const src = (/\bsrc=["']([^"']+)["']/i.exec(m[2]) || [])[1] || '', alt = strip((/\balt=["']([^"']*)/i.exec(m[2]) || [])[1] || '');
    if (!src || /archive\.org\/services\/img|\{\{|\/ico\/|favicon\.ico|\.svg\?.*badge/i.test(src) || STOCK.test(src.split('?')[0]) || OWN.test(src + ' ' + (m[1] || '')) || (src === author.authorImage) || seen.has(src)) continue;
    seen.add(src);
    lines.push([alt, /^https?:/.test(m[1] || '') ? m[1] : '', src.replace(/^\/img\//, './img/')].join(' | '));
  }
  author.authorImage = author.authorImage.replace(/^\/img\//, './img/');
  return { logos: lines.join('\n'), ...author };
}

function fromOldSite(owner, repo, f) {
  const j = JSON.parse(f.issues);
  const books = (Array.isArray(j) ? j : j.books || []).filter((b) => b && b.identifier).map((b) => cleanBook({ ...b, tags: normTags(b.tags) }));
  const m = (re) => (re.exec(f.html || '') || [])[1] || '';
  const host = (f.cname || '').trim().toLowerCase(), [sub, ...rest] = host.split('.');
  const lang = m(/<html[^>]*\blang=["']([\w-]+)/i) || 'kn';
  const slug = slugOfRepo(repo);
  const title = strip(m(/<title[^>]*>([\s\S]*?)<\/title>/i)) || repo;
  const desc = strip(m(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i));
  return {
    slug, owner, repo, sub: sub || slug, domain: rest.join('.') || 'sanchaya.net',
    title, tagline: '', description: desc, orgName: 'Sanchaya', orgUrl: '',
    lang, readLabel: lang.startsWith('kn') ? 'ಓದಿರಿ' : 'Read', openMode: f.hasFrame ? 'frame' : 'tab',
    gaId: m(/\b(G-[A-Z0-9]{6,})\b/), ...extractBranding(f.html), partners: '', footer: '', query: '', info: '', books,
    projectName: '', prefix: '', collaborator: '', program: '', about: '',
    dirty: { title: 1, tagline: 1, description: 1, orgName: 1, query: 1, info: 1, slug: 1 },
    imported: true, modernised: false,
  };
}

// Older builds let an uploaded logo replace the Sanchaya logo. Keep such an image as the organisation logo; drop it if it is the Sanchaya one.
function migrateLogos() {
  const root = path.join(DATA, 'assets');
  if (!fs.existsSync(root)) return;
  const tpl = fs.readFileSync(path.join(TPL, 'img', 'logo.png'));
  for (const slug of fs.readdirSync(root)) {
    const old = path.join(root, slug, 'logo.png');
    if (!fs.existsSync(old)) continue;
    if (!fs.readFileSync(old).equals(tpl) && !fs.existsSync(path.join(root, slug, 'org-logo.png'))) fs.renameSync(old, path.join(root, slug, 'org-logo.png')); else fs.rmSync(old);
  }
}
migrateLogos();

async function importPortal(owner, repo, log) {
  ownerOk(owner);
  if (!/^[A-Za-z0-9._-]+$/.test(repo)) throw new Error('repo name is invalid');
  const slug = slugOfRepo(repo), dir = path.join(WS, slug);
  if (fs.existsSync(path.join(dir, '.git'))) await sh('git', ['pull', '--ff-only'], dir, log);
  else { fs.mkdirSync(WS, { recursive: true }); await sh('gh', ['repo', 'clone', `${owner}/${repo}`, dir], WS, log); }
  const rd = (n) => (fs.existsSync(path.join(dir, n)) ? fs.readFileSync(path.join(dir, n), 'utf8') : '');
  const p = fromOldSite(owner, repo, { issues: rd('issues.json'), html: rd('index.html'), cname: rd('CNAME'), hasFrame: fs.existsSync(path.join(dir, 'frame.html')) });
  p.designVersion = +(/<meta name="portal-design" content="(\d+)"/.exec(rd('index.html')) || [])[1] || 1;
  p.defaultBranch = (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).stdout.trim();
  const logo = path.join(dir, 'img', 'logo.png');
  if (fs.existsSync(logo) && !fs.readFileSync(logo).equals(fs.readFileSync(path.join(TPL, 'img', 'logo.png')))) { const a = path.join(DATA, 'assets', slug); fs.mkdirSync(a, { recursive: true }); fs.copyFileSync(logo, path.join(a, 'org-logo.png')); }
  const q0 = buildQuery(p.books.map((x) => x.identifier), ''); if (q0) Object.assign(p, q0);
  // A portal that was already updated has lost its old header logos and intro in the live files; the oldest backup branch still has them.
  let backup = '';
  if (!p.logos && !p.authorName && !p.authorBio) {
    const refs = (await run('git', ['branch', '-r', '--list', 'origin/backup-old-design-[0-9]*'], { cwd: dir })).stdout.split('\n').map((x) => x.trim()).filter(Boolean).sort();
    try { if (refs[0]) { Object.assign(p, extractBranding((await run('git', ['show', `${refs[0]}:index.html`], { cwd: dir, maxBuffer: 1e8 })).stdout)); backup = refs[0]; } } catch { /* no usable backup */ }
  }
  const extra = path.join(DATA, 'assets', slug, 'extra');
  for (const ref of [p.authorImage, ...p.logos.split('\n').map((l) => l.split('|')[2]?.trim())]) {
    const mm = /^(?:\.?\/)?img\/([\w.-]+)$/.exec(ref || ''); if (!mm) continue;
    const src = path.join(dir, 'img', mm[1]); let data;
    if (fs.existsSync(src)) data = fs.readFileSync(src);
    else if (backup) { try { data = execFileSync('git', ['show', `${backup}:img/${mm[1]}`], { cwd: dir, maxBuffer: 1e8 }); } catch { /* not in backup */ } }
    if (data) { fs.mkdirSync(extra, { recursive: true }); fs.writeFileSync(path.join(extra, mm[1]), data); }
  }
  const db = load(); validate(p); db[slug] = { ...p, originalBooks: db[slug]?.originalBooks || p.books, ...Object.fromEntries(Object.entries(db[slug] || {}).filter(([k]) => ['modernised'].includes(k))) }; save(db);
  log.push(`Imported ${owner}/${repo}: ${p.books.length} items, ${p.sub}.${p.domain}`);
  return slug;
}

// Back up the live design on branches, replace the repo content with the new design, push everything.
async function modernise(p, log) {
  const dir = path.join(WS, p.slug), g = (...a) => sh('git', a, dir, log);
  if (!fs.existsSync(path.join(dir, '.git'))) throw new Error('import this portal first');
  const br = p.defaultBranch || 'master', t = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  await g('config', 'user.name', GIT_NAME); await g('config', 'user.email', GIT_EMAIL);
  await g('fetch', 'origin');
  await g('checkout', br);
  await g('reset', '--hard', `origin/${br}`);
  const heads = (await run('git', ['ls-remote', '--heads', 'origin'], { cwd: dir })).stdout;
  const hasPages = /\srefs\/heads\/gh-pages$/m.test(heads);
  await g('push', 'origin', `HEAD:refs/heads/backup-old-design-${t}`);
  if (hasPages) await g('push', 'origin', `origin/gh-pages:refs/heads/backup-old-design-pages-${t}`);
  log.push(`Old design kept on branch backup-old-design-${t}`);
  await g('rm', '-rq', '--ignore-unmatch', '.');
  build(p);
  await g('add', '-A');
  if ((await run('git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()) await g('commit', '-m', `Modernise portal design (old design kept on backup-old-design-${t})`);
  else log.push('(design already up to date)');
  await g('push', 'origin', br);
  if (hasPages) await g('push', 'origin', `${br}:gh-pages`).catch(() => g('push', '--force-with-lease', 'origin', `${br}:gh-pages`)); // old gh-pages is backed up above
  else await sh('gh', ['api', '-X', 'POST', `repos/${p.owner}/${p.repo || p.slug}/pages`, '-f', `source[branch]=${br}`, '-f', 'source[path]=/'], dir, log).catch(() => log.push('(Pages already enabled)'));
  log.push(`\nDone. GitHub Pages will refresh in a minute or two → https://${p.sub || p.slug}.${p.domain}`);
}

// ---- http ------------------------------------------------------------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };

function serveFile(res, base, rel) {
  let f = path.resolve(base, '.' + path.sep + decodeURIComponent(rel));
  if (!f.startsWith(base + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) return send(res, 404, 'not found', 'text/plain');
  send(res, 200, fs.readFileSync(f), TYPES[path.extname(f)] || 'application/octet-stream');
}


// Optional: a hosted model transliterates what the rules and word list get wrong. Needs ANTHROPIC_API_KEY on the server; only book titles are sent.
async function aiTransliterate(titles, lang) {
  const out = [];
  for (let i = 0; i < titles.length; i += 40) {
    const chunk = titles.slice(i, i + 40);
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': aiKey(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: aiModel(), max_tokens: 4000, temperature: 0,
        system: `You transliterate Latin-script book titles into the ${lang} script. Write the sounds as correctly spelled ${lang} words (for example "Kannada" becomes ಕನ್ನಡ and "Sanchaya" becomes ಸಂಚಯ); never translate the meaning. Keep digits and punctuation. Reply with ONLY a JSON array of strings, the same length and order as the input array.`,
        messages: [{ role: 'user', content: JSON.stringify(chunk) }],
      }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || r.statusText);
    const text = (j.content || []).map((c) => c.text || '').join(''), arr2 = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    if (!Array.isArray(arr2) || arr2.length !== chunk.length) throw new Error('the model returned an unexpected answer');
    out.push(...arr2.map(String));
  }
  return out;
}

async function api(req, res, url) {
  const db = load();
  const [, , name, slug] = url.pathname.split('/');
  if (req.method === 'GET' && name === 'projects') return send(res, 200, db);
  if (req.method === 'GET' && name === 'settings') {
    const st = settings(), k = aiKey();
    return send(res, 200, { aiKeySet: !!k, aiKeyHint: k ? '…' + k.slice(-4) : '', aiKeySource: st.aiKey ? 'saved' : k ? 'environment' : '', aiModel: aiModel() });
  }
  if (req.method === 'GET' && name === 'meta') return send(res, 200, { designVersion: DESIGN_VERSION, ai: !!aiKey(), auth: !!ADMIN_PASSWORD });
  if (req.method === 'GET' && name === 'gh') {
    try { return send(res, 200, await listPortals(url.searchParams.get('owner'))); }
    catch (e) { return send(res, 200, { error: 'Could not list repos: ' + ((e.stderr || e.message) + '').trim().slice(0, 300) }); }
  }
  let body = '';
  for await (const c of req) { body += c; if (body.length > 30e6) throw new Error('body too large'); }
  const b = body ? JSON.parse(body) : {};

  if (name === 'settings' && req.method === 'PUT') {
    const st = settings();
    if (typeof b.aiKey === 'string') { const k = b.aiKey.trim(); if (k && !/^sk-[\w-]{20,}$/.test(k)) throw new Error('that does not look like an Anthropic API key (it starts with sk-)'); if (k) st.aiKey = k; else delete st.aiKey; }
    if (typeof b.aiModel === 'string') { const m = b.aiModel.trim(); if (m && !/^[\w.-]{3,80}$/.test(m)) throw new Error('model name looks wrong'); if (m) st.aiModel = m; else delete st.aiModel; }
    fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(SETTINGS, JSON.stringify(st, null, 1), { mode: 0o600 });
    return send(res, 200, { ok: true });
  }
  if (name === 'projects' && req.method === 'PUT') {
    validate(b); db[b.slug] = { ...b, books: (b.books || []).map(cleanBook) }; save(db); learnFrom(db[b.slug].books); return send(res, 200, { ok: true });
  }
  if (name === 'projects' && req.method === 'DELETE') { delete db[slug]; save(db); return send(res, 200, { ok: true }); }
  if (name === 'fetch') {
    if (!b.query) throw new Error('enter an Internet Archive query');
    const fresh = (await iaFetch(b.query, 1500)).map((d) => toBook(d, b.info));
    const r = merge(b.books || [], fresh);
    // Original items always stay. Items added by earlier fetches that are gone from archive.org are dropped.
    const p = b.slug && db[b.slug];
    if (p && p.imported && !p.originalBooks) { try { p.originalBooks = (await gitOriginal(p)).books; save(db); } catch { /* no git copy: drop nothing */ } }
    r.removed = 0;
    if (p && p.originalBooks) {
      const keep = new Set([...p.originalBooks.map((x) => x.identifier), ...fresh.map((x) => x.identifier)]);
      const gone = await missingOnIA(r.books.filter((x) => !keep.has(x.identifier)).map((x) => x.identifier));
      r.books = r.books.filter((x) => !gone.includes(x.identifier)); r.removed = gone.length;
    }
    return send(res, 200, r);
  }
  if (name === 'translit-ai') {
    if (!aiKey()) throw new Error('AI is not set up: add an Anthropic API key under Settings');
    const jobs = (b.books || []).map((x, i) => [i, targetLang(x, b.lang)]).filter(([i, l]) => l && isRoman(b.books[i].title) && (!b.books[i].titleAlt || b.books[i].altSrc === 'rules'));
    const byLang = {}; for (const [i, l] of jobs) (byLang[l] = byLang[l] || []).push(i);
    const books = b.books.map((x) => ({ ...x }));
    for (const [l, idx] of Object.entries(byLang)) {
      const res2 = await aiTransliterate(idx.map((i) => books[i].title), l);
      idx.forEach((i, k) => { if (res2[k]) { books[i].titleAlt = res2[k]; books[i].altSrc = 'ai'; } });
    }
    return send(res, 200, { books, count: jobs.length });
  }
  if (name === 'translit') return send(res, 200, { books: (b.books || []).map((x) => { const l = targetLang(x, b.lang); return x.titleAlt || !l || !isRoman(x.title) ? x : { ...x, titleAlt: toScript(x.title, l), altSrc: 'rules' }; }) });
  if (name === 'asset') { // POST or DELETE /api/asset/<slug>/<org-logo|author|favicon>
    const kind = url.pathname.split('/')[4];
    if (!/^[a-z0-9-]+$/.test(slug) || !['org-logo', 'author', 'favicon'].includes(kind)) throw new Error('bad asset');
    const dir = path.join(DATA, 'assets', slug), file = path.join(dir, kind + '.png');
    if (req.method === 'DELETE') { fs.rmSync(file, { force: true }); return send(res, 200, { ok: true }); }
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(b.dataUrl || '');
    if (!m) throw new Error('upload a PNG, JPG or WebP image');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 4e6) throw new Error('image is larger than 4 MB');
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, buf);
    return send(res, 200, { ok: true });
  }
  if (name === 'import') {
    const log = [], done = [];
    for (const r of b.repos || []) { try { done.push(await importPortal(b.owner, r, log)); } catch (e) { log.push(`${r}: ${((e.stderr || e.message) + '').trim().slice(0, 300)}`); } }
    return send(res, 200, { slugs: done, log, projects: load() });
  }
  if (name === 'modernise') {
    const log = [], p = db[slug];
    try {
      if (!p || !p.imported) throw new Error('only imported portals can be modernised');
      await modernise(p, log); p.modernised = true; p.designVersion = DESIGN_VERSION; save({ ...db, [slug]: p });
      send(res, 200, { ok: true, log });
    } catch (e) { log.push(e.message); send(res, 200, { ok: false, log }); }
    return;
  }
  if (name === 'original') { // GET-like: the portal's original items, to revert to
    const p = db[slug]; if (!p) throw new Error('save the portal first');
    if (!p.originalBooks) { const o = await gitOriginal(p); p.originalBooks = o.books; p.originalSource = o.source; save(db); }
    return send(res, 200, { books: p.originalBooks, source: p.originalSource || 'import' });
  }
  if (name === 'check') return send(res, 200, await checkBooks((b.books || []).filter((x) => x && x.identifier), (db[b.slug] || {}).originalBooks?.map((x) => x.identifier)));
  if (name === 'refresh') { const log = []; const books = await refreshFromIA(b.books || [], log); return send(res, 200, { books, log }); }
  if (name === 'query') { // build the IA query from the items this portal already has (current, original, local repo copy, GitHub)
    const p = db[slug]; if (!p) throw new Error('save the portal first');
    const ids = new Set(), src = [];
    const add = (list, label) => { const n = ids.size; list.forEach((x) => x && /^[\w.\-]+$/.test(x.identifier || '') && ids.add(x.identifier)); if (ids.size > n) src.push(label); };
    add(b.books || [], 'current items'); add(p.originalBooks || [], 'original items');
    try { add(booksOf(JSON.parse(fs.readFileSync(path.join(WS, p.slug, 'issues.json'), 'utf8'))), 'local repo copy'); } catch { /* none */ }
    if (!ids.size) { try { add((await gitOriginal(p)).books, 'GitHub history'); } catch { /* none */ } }
    if (!ids.size) return send(res, 200, { error: 'No existing items found to learn the pattern from. Type the identifier prefix under "Start here".' });
    const list = [...ids], offline = url.searchParams.get('offline') === '1'; // offline: pattern only, no archive.org call
    const collection = offline ? (p.imported ? '' : p.collection || '') : (await inferCollection(list).catch(() => '')) || p.collection || 'ServantsOfKnowledge';
    const q = buildQuery(list, collection);
    if (!q) return send(res, 200, { error: `These ${list.length} identifiers share no common prefix pattern. Type the prefix under "Start here" (the whole collection is not pulled).` });
    return send(res, 200, { ...q, collection, count: list.length, source: src.join(' + ') });
  }
  if (name === 'build') { build(db[slug]); return send(res, 200, { preview: `/preview/${slug}/` }); }
  if (name === 'launch') {
    const log = [];
    try { await launch(db[slug], log); db[slug].designVersion = DESIGN_VERSION; save(db); send(res, 200, { ok: true, log }); }
    catch (e) { send(res, 200, { ok: false, log }); }
    return;
  }
  send(res, 404, { error: 'unknown endpoint' });
}

// Login page + signed session cookie (stateless: expiry.hmac, keyed from the password so changing it signs everyone out).
const crypto = require('crypto');
const sessKey = () => crypto.createHash('sha256').update('pb-session:' + ADMIN_PASSWORD).digest();
const sign = (exp) => crypto.createHmac('sha256', sessKey()).update(String(exp)).digest('hex');
const mkSession = () => { const exp = Date.now() + 7 * 864e5; return `${exp}.${sign(exp)}`; };
function hasSession(cookie) {
  const m = /(?:^|;\s*)pb_session=(\d+)\.([0-9a-f]+)/.exec(cookie || '');
  return !!m && +m[1] > Date.now() && same(m[2], sign(m[1]));
}
const cookieFlags = (req) => `Path=/; HttpOnly; SameSite=Lax${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
const loginPage = (err) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · Portal builder</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;color:#111;background:#fff}form{width:min(340px,88vw);text-align:center}h1{font-size:1.25rem;margin:0 0 4px}p{margin:0 0 20px;color:#666;font-size:.9rem}input{display:block;width:100%;box-sizing:border-box;margin:0 0 10px;padding:11px 14px;border:1px solid #ddd;border-radius:999px;font:inherit}button{width:100%;padding:11px;border:0;border-radius:999px;background:#111;color:#fff;font:inherit;cursor:pointer}.err{color:#b00020;font-size:.88rem;margin:0 0 10px}</style></head>
<body><form method="post" action="/login"><h1>Portal builder</h1><p>Servants of Knowledge Initiative</p>${err ? '<div class="err">Wrong username or password.</div>' : ''}
<input name="user" placeholder="Username" autocomplete="username" autofocus required><input name="password" type="password" placeholder="Password" autocomplete="current-password" required><button>Sign in</button></form></body></html>`;
const readBody = (req) => new Promise((ok, no) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); }); req.on('end', () => ok(b)); req.on('error', no); });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') return send(res, 200, 'ok', 'text/plain');
    if (ADMIN_PASSWORD) {
      if (url.pathname === '/logout') { res.writeHead(302, { Location: '/login', 'Set-Cookie': `pb_session=; Max-Age=0; ${cookieFlags(req)}` }); return res.end(); }
      if (url.pathname === '/login') {
        if (req.method === 'POST') {
          const f = new URLSearchParams(await readBody(req));
          if (same(f.get('user') || '', ADMIN_USER) & same(f.get('password') || '', ADMIN_PASSWORD)) {
            res.writeHead(302, { Location: '/', 'Set-Cookie': `pb_session=${mkSession()}; Max-Age=${7 * 86400}; ${cookieFlags(req)}` });
            return res.end();
          }
          await new Promise((r) => setTimeout(r, 1000)); // slows password guessing
          return send(res, 401, loginPage(true), 'text/html; charset=utf-8');
        }
        return send(res, 200, loginPage(false), 'text/html; charset=utf-8');
      }
      if (!hasSession(req.headers.cookie) && !authorized(req.headers.authorization, ADMIN_USER, ADMIN_PASSWORD)) {
        if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'login required' });
        res.writeHead(302, { Location: '/login' });
        return res.end();
      }
    } else if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) {
      // No password: local-only. Blocks DNS rebinding; the JSON content-type below forces a CORS preflight.
      return send(res, 403, 'forbidden', 'text/plain');
    }
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'json only' });
      return await api(req, res, url);
    }
    if (url.pathname.startsWith('/assets/')) return serveFile(res, path.join(DATA, 'assets'), url.pathname.slice('/assets/'.length));
    if (url.pathname.startsWith('/preview/')) return serveFile(res, WS, url.pathname.slice('/preview/'.length));
    serveFile(res, path.join(ROOT, 'public'), url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

if (require.main === module) {
  if (!ADMIN_PASSWORD && !['127.0.0.1', 'localhost'].includes(HOST)) {
    console.error(`Refusing to listen on ${HOST} without ADMIN_PASSWORD (this app can push to GitHub).`);
    process.exit(1);
  }
  server.listen(PORT, HOST, () => console.log(`portal-builder → http://${HOST}:${PORT}`));
}
module.exports = { orgHtml, migrateLogos, knKey, rkeys, buildLexicon, learnFrom, aiTransliterate, languagesHtml, langName, creditHtml, toScript, isRoman, extractBranding, logosHtml, aboutHtml, buildQuery, checkBooks, cleanBook, pickCollection, renderList, refreshBooks, DESIGN_VERSION, fromOldSite, build, merge, toBook, server, authorized, hasSession, mkSession };
