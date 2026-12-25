// Offline self-check: renders portals and verifies output. Run: node test.js
const assert = require('assert'), fs = require('fs'), path = require('path');
const { build, merge, toBook, authorized, toScript, isRoman, extractBranding, logosHtml, aboutHtml } = require('./server');

// --- IA mapping and merge
const doc = { identifier: 'x_1999_v1', title: 'T "q" <b>', creator: ['A B'], year: 1999, description: '<p>hi  there</p>',
  imagecount: '64', licenseurl: 'https://creativecommons.org/licenses/by/4.0/' };
const b = toBook(doc, '');
assert.equal(b.level, 1999); assert.equal(b.info, 'hi there'); assert.equal(b.pages, 64);
assert.equal(b.authorUrl, 'https://archive.org/search?query=creator%3A%22A+B%22');

const old = { ...b, title: 'edited' }; delete old.pages; delete old.license;
const m = merge([old], [b, toBook({ identifier: 'a_2000', year: 2000 }, 'common')]);
assert.equal(m.added, 1); assert.equal(m.books[1].title, 'edited'); assert.equal(m.books[0].info, 'common');
assert.equal(m.books[1].pages, 64, 'existing rows gain missing fields without losing edits');

// --- rendering
const mk = (id, title, level, extra = {}) => ({ identifier: id, title, author: 'Au', publisher: '', info: '', tags: 'tag1,tag2', level, authorUrl: '',
  url: 'https://archive.org/details/' + id, cover: 'https://archive.org/services/img/' + id, ...extra });
const books = [
  mk('j_1991_02_v11_i10', 'ಜನಪದ : ಸಂಪುಟ-11, ಸಂಚಿಕೆ-10', 1991, { pages: 80 }),
  mk('j_1991_02_v11_i2', 'ಜನಪದ : ಸಂಪುಟ-11, ಸಂಚಿಕೆ-2', 1991),
  mk('j_1990_07_v10_i1', 'ಜನಪದ : ಸಂಪುಟ-10, ಸಂಚಿಕೆ-1', 1990, { license: 'https://creativecommons.org/licenses/by/4.0/' }),
  mk('z_unknown', 'No year <script>alert(1)</script>', ''),
];
const base = { slug: 'selftest', owner: 'sanchaya', domain: 'sanchaya.net', title: 'My "Portal"', tagline: 't', description: 'd',
  orgName: 'Seva <Trust>', orgUrl: 'https://seva.example', lang: 'kn', readLabel: 'ಓದಿರಿ', gaId: '', query: 'q', books,
  partners: 'Sanchaya | https://sanchaya.org\nbad | javascript:alert(1)' };
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');

let { dir, host } = build({ ...base, openMode: 'tab' });
let html = read(dir, 'index.html');
assert.equal(host, 'selftest.sanchaya.net');
assert(!/__[A-Z_]+__/.test(html), 'unreplaced placeholder');
assert(html.includes('My &quot;Portal&quot;') && html.includes('https://selftest.sanchaya.net'));
assert(html.includes('Published by <a href="https://sanchaya.org"') && html.includes('research.servantsofknowledge.in') && !html.includes('Seva &lt;Trust&gt;.</p>'));
assert(html.includes('sanchaya.org') && !html.includes('javascript:'), 'partners');
assert(!html.includes('<script>alert(1)') && html.includes('&lt;script&gt;alert(1)'), 'titles are escaped');
assert(!html.includes('googletagmanager') && !html.includes('id="viewer"') && !html.includes('maximum-scale'));
assert(html.includes('ಸಂಪುಟ 10') && html.includes('ಸಂಪುಟ 11'), 'volume headings');
// chronological: 1990 before 1991; i2 before i10 (numeric order); unknown year last
const at = (s) => html.indexOf(s);
assert(at('data-year="1990"') < at('data-year="1991"') && at('data-year="1991"') < at('data-year="unknown"'));
assert(at('j_1991_02_v11_i2') < at('j_1991_02_v11_i10'), 'natural order');
assert(html.includes('CC BY 4.0') && html.includes('80 ಪುಟಗಳು') && html.includes('archive.org/download/j_1990_07_v10_i1'));
assert(html.includes('loading="lazy"') && html.includes('type="application/ld+json"') && html.includes('"numberOfItems":4'));
assert.equal((html.match(/<li class="card"/g) || []).length, 4);
assert(html.includes('Servants of Knowledge</a> Initiative') && html.includes('./img/sok-logo.png'));
assert(fs.existsSync(path.join(dir, 'img', 'sok-logo.png')), 'logo copied into the portal');
assert.equal(read(dir, 'CNAME'), 'selftest.sanchaya.net\n');
assert(read(dir, 'robots.txt').includes('sitemap.xml') && read(dir, 'sitemap.xml').includes('<loc>https://selftest.sanchaya.net/</loc>'));
assert.equal(JSON.parse(read(dir, 'issues.json')).books.length, 4);

({ dir } = build({ ...base, openMode: 'frame', partners: '', orgName: '', footer: '', lang: 'en' }));
html = read(dir, 'index.html');
assert(html.includes('id="viewer"') && html.includes('var FRAME = true') && !html.includes('class="partners"'), 'frame mode, no partners');
assert(html.includes('Search title, author, year') && html.includes('Vol. 11'), 'english labels');
fs.rmSync(dir, { recursive: true });

// --- auth
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
assert(authorized(basic('admin', 'p:w'), 'admin', 'p:w'), 'auth ok (password may contain colon)');
assert(!authorized(basic('admin', 'x'), 'admin', 'p:w') && !authorized(basic('bob', 'p:w'), 'admin', 'p:w') && !authorized('', 'admin', 'p:w'));

{ // importing an old portal
  const { fromOldSite } = require('./server.js');
  const p = fromOldSite('sanchaya', 'Janapada-Vichara', { issues: '{"books":[{"identifier":"a","publisher":"Pub"}]}', html: '<html lang="kn"><title>T</title><meta name="description" content="D">G-ABCDEF123', cname: 'jv.sanchaya.net\n', hasFrame: true });
  assert(p.slug === 'janapada-vichara' && p.sub === 'jv' && p.domain === 'sanchaya.net' && p.title === 'T' && p.description === 'D' && p.orgName === 'Sanchaya' && p.openMode === 'frame' && p.gaId === 'G-ABCDEF123' && p.books.length === 1);
}
assert(html.includes('<meta name="portal-design" content="' + require('./server.js').DESIGN_VERSION + '">'));
assert(toBook({ identifier: 'q', subject: ['a; b ;c', 'b', 'd,e'] }).tags === 'a,b,c,d,e', 'subjects split into comma tags');
assert(!html.includes('class="year"'), 'one flat list, no per-year sections');
{ // refresh: IA wins where it has a value, keeps the rest
  const { refreshBooks } = require('./server.js');
  const r = refreshBooks([{ identifier: 'a', title: 'old', author: 'Old', level: 'ಮಾಸಿಕ', publisher: 'P' }, { identifier: 'z', title: 'keep' }], new Map([['a', toBook({ identifier: 'a', title: 'New', year: 1999 })]]));
  assert(r.n === 1 && r.books[0].title === 'New' && r.books[0].level === 1999 && r.books[0].author === 'Old' && r.books[0].publisher === 'P' && r.books[1].title === 'keep');
}
assert(/class="note"[^>]*>desc one/.test(require('./server.js').renderList([{ identifier: 'n1', title: 'T', note: 'desc one' }], { VOL: 'V', ISSUE: 'I', PAGES: 'p', DOWNLOAD: 'd', LICENSE: 'l', UNKNOWN: '?' }, 'Read')), 'item description shown as a note');
assert(require('./server.js').pickCollection([{ collection: ['opensource', 'ServantsOfKnowledge', 'booksbylanguage_kannada'] }, { collection: 'ServantsOfKnowledge' }, { collection: ['texts', 'Other'] }]) === 'ServantsOfKnowledge');
assert(require('./server.js').pickCollection([{ collection: ['JaiGyan', 'ServantsOfKnowledge'] }]) === 'ServantsOfKnowledge', 'tie prefers ServantsOfKnowledge');
{ // a language name in the year slot
  const { cleanBook } = require('./server.js');
  const a = cleanBook({ identifier: 'jst.x0000_1991_03_v1', level: 'ಕನ್ನಡ', tags: 't1' }), b = cleanBook({ identifier: 'nodate', level: 'Kannada', tags: '' }), c = cleanBook({ identifier: 'z', level: '1985' });
  assert(a.level === 1991 && a.tags === 't1,ಕನ್ನಡ' && b.level === '' && b.tags === 'Kannada' && c.level === 1985);
}
{ // query from existing identifiers
  const { buildQuery } = require('./server.js');
  assert(buildQuery(['jst.janapadavicharas0000sure_1990_07_v1', 'jst.janapadavicharas0000sure_1991_01_v2'], 'ServantsOfKnowledge').query === 'collection:ServantsOfKnowledge AND identifier:jst.janapadavicharas*');
  assert(buildQuery(['aaaab0000x', 'bbbbc0000y'], 'C').query === 'collection:C AND identifier:(aaaab* OR bbbbc*)');
  { const q = buildQuery(Array.from({ length: 12 }, (_, i) => 'it' + 'abcdefghijkl'[i] + 'x'.repeat(i + 3) + 'p0'), 'C'); assert(q && q.query.startsWith('collection:C AND identifier:("') && !q.query.includes('*'), 'scattered ids are listed, never the whole collection'); }
{ const q = buildQuery(['kodaguaa', 'kodagubb', 'kodaguab', 'kodagucd', 'kodaguef', 'kodaguxyz', 'hingaraa', 'hingarab', 'hingaraz', 'lone0000abc', 'other0000xyz'].map((x) => x), ''); assert(q.query === 'identifier:(kodagu* OR hingara* OR "lone0000abc" OR "other0000xyz")', q.query); }
}

// extra logos and author box survive import and render
{
  const b = extractBranding('<div class="author-box"><img src="./img/a.jpg"><h3>Kuvempu</h3><p>Poet.</p></div><a href="https://x.org"><img src="./img/org.png" alt="Org"></a><img src="./img/logo.png"><img src="https://archive.org/services/img/abc">');
  assert.strictEqual(b.logos, 'Org | https://x.org | ./img/org.png');
  assert.strictEqual(b.authorName, 'Kuvempu'); assert.strictEqual(b.authorImage, './img/a.jpg'); assert.strictEqual(b.authorBio, 'Poet.');
  assert.match(logosHtml(b.logos), /<a href="https:\/\/x\.org"[^>]*><img src=".\/img\/org\.png"/);
  assert.match(aboutHtml(b), /<h2>Kuvempu<\/h2><div class="clip"><p>Poet\.<\/p>/);
  assert.strictEqual(logosHtml('x | | javascript:alert(1)'), '');
}
{
  const b = extractBranding('<div class="col-4"><img src="./img/dsn.jpeg" width="100"/><h4>DSN <br/>(1952-2022)</h4></div><div class="col-8"><p>' + 'A long bio sentence. '.repeat(8) + '</p></div>');
  assert.strictEqual(b.authorImage, './img/dsn.jpeg'); assert.strictEqual(b.authorName, 'DSN (1952-2022)'); assert.ok(b.authorBio.startsWith('A long bio'));
  assert.strictEqual(b.logos, '');
}
{
  const c = require('./server').creditHtml({ orgName: 'Some Press', footer: '' });
  assert.ok(/Sanchaya<\/a> \| <a href="https:\/\/sanchifoundation\.org[^>]*>Sanchi Foundation<\/a> in collaboration with <a href="https:\/\/research\.servantsofknowledge\.in/.test(c) && !c.includes('Some Press'));
}
{ const q = require('./server').buildQuery(['nsn.veralu0000drsh_a9y8', 'nsn.malaan0000drsh_u1n0', 'nsn.taanda0000drsh', 'nsn.gormati0000drsh_d3b9', 'nsn.patragalu0000drsh', 'nsn.charaga0000drsh_e9o8', 'nsn.guddajja0000drsh_g8g8', 'nsn.kattalukaraguvam0000shan_d8u0', 'nsn.indianenglishint0000drsh', 'nsn.reunderstandings0000drsh'], ''); assert.deepStrictEqual(q, { prefix: 'nsn', query: 'identifier:nsn*' }); }
{
  const S = require('./server');
  assert.strictEqual(S.languagesHtml([{ language: 'Kannada' }, { language: 'kan' }], { ALLLANGS: 'All' }), '');
  const h = S.languagesHtml([{ language: 'kan' }, { language: 'English' }, { language: 'eng' }], { ALLLANGS: 'All languages' });
  assert.ok(h.includes('data-lang="English"') && h.includes('data-lang="Kannada"') && h.includes('All languages'));
  assert.strictEqual(S.langName('san'), 'Sanskrit'); assert.strictEqual(S.langName('Tulu'), 'Tulu');
}
{
  const old = '<div class="navbar"><img src="./img/gandhi-bhavan-logo.jpg" alt="Gandhi Bhavan"><img src="./img/logo_sanchaya.png" alt="Sanchaya"></div><div class="academic-logo"><img src="/img/shilpakale.jpg" /></div><img src="./img/level.png"><img src="./img/social_twitter.png"><img src="./img/rxintro.jpg">'
    + '<div class="col-4"><div class="span2"><img src="./img/org-logo.png" width="100"/><h4>ORG <br/>INTRODUCTION</h4></div></div><div class="col-8"><p>' + 'About the organisation. '.repeat(8) + '</p></div>';
  const b = extractBranding(old);
  assert.strictEqual(b.logos, 'Gandhi Bhavan |  | ./img/gandhi-bhavan-logo.jpg\n |  | ./img/shilpakale.jpg\n |  | ./img/org-logo.png');
  assert.strictEqual(b.authorImage, ''); assert.strictEqual(b.authorName, 'ORG INTRODUCTION'); assert.ok(b.authorBio.startsWith('About the organisation'));
}
assert.strictEqual(toScript('Sanchaya Kathe', 'Kannada', {}), 'ಸಂಚಯ ಕಥೆ');
assert.strictEqual(toScript('Sanchaya', 'Hindi', {}), 'संचय');
assert.strictEqual(toScript('Kathe', 'Hindi', {}), 'कथे'); // e is long outside the Dravidian scripts
assert.strictEqual(toScript('Sanchaya', 'English', {}), '');
assert.ok(isRoman('Janapada Vichara') && !isRoman('ಸಂಚಯ') && !isRoman(''));
{
  const S = require('./server');
  assert.strictEqual(S.knKey('ಕನ್ನಡ'), 'kannada'); assert.strictEqual(S.knKey('ಕಾವ್ಯ'), 'kavya'); assert.strictEqual(S.knKey('ಸಂಚಯ'), 'sanchaya');
  const lex = S.buildLexicon(['ಕನ್ನಡ ಕನ್ನಡ', 'ವಿಚಾರ']);
  assert.strictEqual(S.toScript('Kannada Vichara Samchaya', 'Kannada', lex), 'ಕನ್ನಡ ವಿಚಾರ ಸಂಚಯ'); // word list first, rules for the rest
  assert.ok(S.rkeys('Kaavyaa').includes('kavya') && S.rkeys('Seeve').includes('seve'));
}
{
  // an uploaded organisation logo sits beside the Sanchaya logo; it never replaces img/logo.png
  const fs2 = require('fs'), path2 = require('path'), S = require('./server');
  const slug = 'zz-logo-test', ad = path2.join(__dirname, 'data', 'assets', slug); fs2.mkdirSync(ad, { recursive: true });
  fs2.writeFileSync(path2.join(ad, 'org-logo.png'), 'ORG'); fs2.writeFileSync(path2.join(ad, 'author.png'), 'AUTH');
  S.build({ slug, owner: 'o', repo: 'r', sub: 'z', domain: 'x.net', title: 'T', description: 'd', lang: 'en', openMode: 'tab', partners: '', authorBio: 'Bio', collaborator: 'Org', books: [{ identifier: 'abc12345', title: 'B' }] });
  const w = path2.join(__dirname, 'workspace', slug), html = fs2.readFileSync(path2.join(w, 'index.html'), 'utf8');
  assert.ok(fs2.readFileSync(path2.join(w, 'img', 'logo.png')).equals(fs2.readFileSync(path2.join(__dirname, 'template', 'img', 'logo.png'))), 'Sanchaya logo untouched');
  assert.ok(html.includes('src="./img/org-logo.png"') && html.includes('src="./img/author.png"') && html.includes('./img/logo.png'));
  fs2.rmSync(path2.join(ad, 'org-logo.png')); S.build({ slug, owner: 'o', repo: 'r', sub: 'z', domain: 'x.net', title: 'T', description: 'd', lang: 'en', openMode: 'tab', partners: '', books: [{ identifier: 'abc12345', title: 'B' }] });
  assert.ok(!fs2.existsSync(path2.join(w, 'img', 'org-logo.png')) && !fs2.readFileSync(path2.join(w, 'index.html'), 'utf8').includes('org-logo.png'), 'reset removes it');
  // old-style custom logo is kept as the organisation logo
  fs2.writeFileSync(path2.join(ad, 'logo.png'), 'OLD'); S.migrateLogos();
  assert.ok(fs2.existsSync(path2.join(ad, 'org-logo.png')) && !fs2.existsSync(path2.join(ad, 'logo.png')));
  fs2.rmSync(ad, { recursive: true }); fs2.rmSync(w, { recursive: true });
}
console.log('ok');

// organisation name + website go with the logo (or show as a text link); author website links the author box
{
  const { orgHtml, aboutHtml } = require('./server');
  assert.match(orgHtml({ orgName: 'Acme Trust', orgUrl: 'https://acme.org' }, true), /<a href="https:\/\/acme\.org\/?"[^>]*><img src="\.\/img\/org-logo\.png" alt="Acme Trust"/);
  assert.match(orgHtml({ orgName: 'Acme Trust', orgUrl: 'https://acme.org' }, false), /class="orgname" href="https:\/\/acme\.org\/?"[^>]*>Acme Trust</);
  assert.equal(orgHtml({ orgName: 'Sanchaya' }, false), '');
  assert.match(aboutHtml({ authorName: 'Kuvempu', authorUrl: 'https://k.org', authorBio: 'Poet.' }, './img/a.jpg'), /<a href="https:\/\/k\.org\/?"[^>]*><img src="\.\/img\/a\.jpg"[\s\S]*<h2><a href="https:\/\/k\.org\/?"[^>]*>Kuvempu/);
}
console.log('ok');

// session cookie: a fresh one is accepted, a tampered or garbage one is not
{
  const { hasSession, mkSession } = require('./server');
  const ok = mkSession();
  assert(hasSession('a=1; pb_session=' + ok));
  assert(!hasSession('pb_session=' + ok.slice(0, -1) + (ok.endsWith('0') ? '1' : '0')));
  assert(!hasSession('pb_session=9999999999999.deadbeef') && !hasSession('') && !hasSession(undefined));
}
console.log('ok');
