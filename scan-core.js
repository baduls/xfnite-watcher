// Page Watcher — shared page-reading logic.
// Used by the Chrome extension (content script) AND the cloud robot (check.js),
// so both read the xfnite pages exactly the same way. Keep the two copies identical.
function pwCore() {
  const norm = (t) => (t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const TIME_AGO = /\b(\d+|an?|one)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|months?|y|yrs?|years?)\s*ago\b|\bjust now\b/gi;
  const clean = (t) => t.replace(TIME_AGO, '').replace(/\s+/g, ' ').trim();

  function safeAll(sel) { try { return [...document.querySelectorAll(sel)]; } catch (e) { return []; } }
  function safeMatches(el, sel) { try { return el.matches(sel); } catch (e) { return false; } }

  // ---- reading rows ----
  function headersOf(container) {
    const t = container.closest('table');
    return t && t.tHead ? norm(t.tHead.innerText) : '';
  }
  // Each element's own text becomes one "line" (e.g. "December 19, 2026", "04:52 PM",
  // "TEAM MANILYN …", "Created by Manilyn Villaruz"). Doesn't depend on page styling.
  function linesOf(el) {
    const out = [];
    const walk = (node) => {
      let own = '';
      for (const c of node.childNodes) if (c.nodeType === 3) own += c.nodeValue;
      own = own.replace(/\s+/g, ' ').trim();
      if (own) out.push(own);
      for (const c of node.children) {
        const t = c.tagName.toLowerCase();
        if (t === 'script' || t === 'style' || t === 'svg' || t === 'template') continue;
        walk(c);
      }
    };
    walk(el);
    return out;
  }
  // "Loading projects..." style rows: a table row with one cell spanning all columns
  function isPlaceholder(el) {
    return el.tagName === 'TR' && el.children.length === 1 && el.children[0].hasAttribute('colspan');
  }
  function linkOf(el) {
    const a = el.matches('a[href]') ? el : el.querySelector('a[href]');
    if (!a) return '';
    try { const u = new URL(a.href, location.href); u.hash = ''; return /^javascript:/i.test(u.href) ? '' : u.href; }
    catch (e) { return ''; }
  }

  // Find the list (container) and its rows. Tables are told apart by their column headings.
  function findRows(sel) {
    let cs = safeAll(sel.container);
    if (!cs.length && sel.containerShort) cs = safeAll(sel.containerShort);
    if (sel.headers) cs = cs.filter(c => headersOf(c).includes(sel.headers));
    let best = null, bestRows = [];
    for (const c of cs) {
      const rows = [...c.children].filter(ch => safeMatches(ch, sel.item));
      if (!best || rows.length > bestRows.length) { best = c; bestRows = rows; }
    }
    return { found: !!best, rows: bestRows };
  }

  function keyFor(r, mode) {
    if (mode === 'href' && r.href) return 'h:' + r.href;
    if (mode === 'first') return 't:' + clean(r.lines[0]).slice(0, 200);
    if (mode === 'lines4') return 'l:' + r.lines.slice(0, 4).map(clean).join('|').slice(0, 400);
    return 'f:' + clean(r.lines.join(' ')).slice(0, 400);
  }

  // How to tell rows apart: own link > first cell (e.g. Project ID) > first 4 cells > all text
  function chooseKeyMode(rows) {
    const raw = rows.filter(el => !isPlaceholder(el)).map(el => ({ lines: linesOf(el), href: linkOf(el) })).filter(r => r.lines.length);
    const unique = (arr) => arr.length > 0 && arr.every(Boolean) && new Set(arr).size === arr.length;
    if (unique(raw.map(r => r.href))) return 'href';
    if (unique(raw.map(r => clean(r.lines[0])))) return 'first';
    if (unique(raw.map(r => keyFor(r, 'lines4')))) return 'lines4';
    return 'full';
  }

  // Keyword filter, e.g. {keyword:'MANILYN', line:'^created by'} = keyword must be in the "Created by ..." line
  function matches(lines, match) {
    if (!match || !match.keyword) return true;
    const kw = match.keyword.toLowerCase();
    let scope = lines;
    if (match.line) {
      let re; try { re = new RegExp(match.line, 'i'); } catch (e) { re = null; }
      if (re) { const sub = lines.filter(l => re.test(l)); if (sub.length) scope = sub; }
    }
    return scope.some(l => l.toLowerCase().includes(kw));
  }

  function scan(watch) {
    const sel = watch.selector || {};
    const res = findRows(sel);
    const rows = res.rows.filter(el => !isPlaceholder(el));
    const items = rows
      .map(el => ({ lines: linesOf(el), href: linkOf(el) }))
      .filter(r => r.lines.length && matches(r.lines, watch.match))
      .map(r => ({ key: keyFor(r, sel.keyMode || 'full'), text: r.lines.slice(0, 4).join(' · ').slice(0, 180) }))
      .filter(i => i.key.length > 2);
    return { found: res.found, items, total: rows.length };
  }

  function isLoading() {
    return /(^|\n)\s*loading\b/i.test(document.body ? document.body.innerText : '');
  }
  function isLoginPage() {
    if (/\/(login|signin|sign-in)\b/i.test(location.pathname)) return true;
    return [...document.querySelectorAll('input[type=password]')].some(e => e.offsetParent !== null);
  }

  // ---- click-to-pick helpers (extension only) ----
  function isStableClass(c) {
    if (!c || c.length > 60 || c.startsWith('pw-')) return false;
    if (/^(css|sc|jss|emotion|svelte|jsx|makeStyles|chakra|mantine|tw)-/i.test(c)) return false;
    if (/^_?[a-zA-Z0-9]{5,10}$/.test(c) && /\d/.test(c) && /[a-zA-Z]/.test(c)) return false;
    if (/_{1,2}[a-zA-Z0-9-]{5,}$/.test(c) && /\d/.test(c)) return false;
    if (/(^|[-_:])(active|selected|current|focus(ed)?|hover(ed)?|open(ed)?|expanded|visible|hidden|loading|disabled|checked|group|is-[\w-]+|has-[\w-]+)$/.test(c)) return false;
    return true;
  }
  const stableClasses = (el) => [...el.classList].filter(isStableClass);
  const isStableId = (id) => id && id.length < 40 && !/[:\s]/.test(id) && !/\d{3,}/.test(id) && !/^[a-f0-9-]{8,}$/i.test(id);
  function stepSel(el) {
    if (isStableId(el.id)) return '#' + CSS.escape(el.id);
    let s = el.tagName.toLowerCase();
    const cls = stableClasses(el).slice(0, 3);
    if (cls.length) s += cls.map(c => '.' + CSS.escape(c)).join('');
    return s;
  }
  function pathSel(el) {
    const parts = [];
    let n = el, depth = 0;
    while (n && n !== document.body && n !== document.documentElement && depth < 5) {
      const s = stepSel(n);
      parts.unshift(s);
      if (s.startsWith('#')) break;
      n = n.parentElement; depth++;
    }
    return parts.join(' > ') || 'body';
  }
  function sameShape(a, b) {
    if (a.tagName !== b.tagName) return false;
    const ca = stableClasses(a), cb = new Set(stableClasses(b));
    if (!ca.length && !cb.size) return true;
    return ca.some(c => cb.has(c));
  }
  function candidatesFor(el) {
    const out = [];
    for (let node = el; node && node.parentElement && node !== document.body; node = node.parentElement) {
      const parent = node.parentElement;
      const group = [...parent.children].filter(s => sameShape(s, node) && (s.innerText || '').trim());
      if (group.length >= 2) out.push({ item: node, container: parent, group });
    }
    return out;
  }
  function buildSelector(cand) {
    const tag = cand.item.tagName.toLowerCase();
    let common = stableClasses(cand.group[0]);
    for (const g of cand.group.slice(1)) { const s = new Set(stableClasses(g)); common = common.filter(c => s.has(c)); }
    const sel = {
      container: pathSel(cand.container),
      containerShort: stepSel(cand.container),
      item: tag + common.slice(0, 4).map(c => '.' + CSS.escape(c)).join(''),
      headers: headersOf(cand.container)
    };
    sel.keyMode = chooseKeyMode(findRows(sel).rows);
    return sel;
  }

  return { scan, findRows, isLoading, isLoginPage, candidatesFor, buildSelector, norm };
}
