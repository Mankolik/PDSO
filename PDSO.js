// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: deep-blue; icon-glyph: plane-departure;

// PDSO Grafik — your ACC roster + quarterly schedule, read on your phone.
// Your PDSO password is typed only into PDSO's own login page; this script never sees or stores it.
// The PDFs are downloaded with your phone's login session and parsed on the phone. Nothing is sent anywhere else
// (the only other download is the open-source pdf.js library from cdnjs, once).

// ============================== SETTINGS (edit these)
// Who you are is picked inside the app on first launch (change it any time with ⚙).
const CALENDAR_NAME = 'PDSO';               // iPhone calendar that gets your shifts
// ==============================

const BASE = 'https://pdso.cloud.pansa.pl';
const ROSTER_URL = BASE + '/grafik/acc_dzien/grafik_dzisiaj.pdf';
const TOMORROW_URL = BASE + '/grafik/acc_dzien/grafik_jutro.pdf';   // tomorrow's roster, once it's published
const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';

function PDSOParser() {
  // PDSO schedule parsers. Input: text items [{p,s,x,y,w}] (y measured top-down, PDF points).
// Pure functions, no dependencies — shared by the Node tests and the Scriptable app.

const SECTOR_RE = /^[A-Z]\d\d[A-Z]$/;
const PL_MONTHS = ['styczeń','luty','marzec','kwiecień','maj','czerwiec','lipiec','sierpień','wrzesień','październik','listopad','grudzień'];

// Split an item into whitespace-separated tokens with estimated x positions
// (fonts here are near-monospace for digits; good enough to land in the right cell).
function tokens(it) {
  const out = [];
  const cw = it.s.length ? it.w / it.s.length : 0;
  const re = /\S+/g; let m;
  while ((m = re.exec(it.s))) {
    out.push({ s: m[0], x: it.x + m.index * cw, w: m[0].length * cw, y: it.y, p: it.p, cx: it.x + (m.index + m[0].length / 2) * cw });
  }
  return out;
}

const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const fmt = (min) => { min = ((min % 1440) + 1440) % 1440; return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`; };

// ---------------------------------------------------------------- daily roster
// Works on individual words, so it doesn't matter how the PDF reader groups text into chunks.
function parseRoster(items) {
  items = items.filter(i => i.p === 1 || i.p === undefined);
  const toks = items.flatMap(tokens).sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const t of toks) {
    let L = lines.find(l => Math.abs(l.y - t.y) < 1.6);
    if (!L) { L = { y: t.y, t: [] }; lines.push(L); }
    L.t.push(t);
  }
  lines.forEach(l => l.t.sort((a, b) => a.x - b.x));
  lines.sort((a, b) => a.y - b.y);
  const isTime = s => /^\d{1,2}:\d{2}$/.test(s);

  // Sector header + EC/PC columns
  const secToks = toks.filter(t => SECTOR_RE.test(t.s));
  const headY = Math.min(...secToks.map(t => t.y));
  const secLine = secToks.filter(t => Math.abs(t.y - headY) < 1.6).sort((a, b) => a.x - b.x);
  const sectors = secLine.map(t => t.s);
  const ecToks = toks.filter(t => (t.s === 'EC' || t.s === 'PC') && t.y > headY - 1);
  const ecY = Math.min(...ecToks.map(t => t.y));
  const ecYBottom = Math.max(...ecToks.map(t => t.y));
  let cols = ecToks.filter(t => Math.abs(t.y - ecY) < 1.6).sort((a, b) => a.x - b.x).map(t => ({ cx: t.cx, role: t.s }));
  if (cols.length !== sectors.length * 2) { // fall back to splitting each sector header in two
    cols = [];
    secLine.forEach((t, i) => { const w = i + 1 < secLine.length ? secLine[i + 1].x - t.x : (i ? t.x - secLine[i - 1].x : 20); cols.push({ cx: t.x + w * 0.25, role: 'EC' }, { cx: t.x + w * 0.75, role: 'PC' }); });
  }
  const colW = (cols[cols.length - 1].cx - cols[0].cx) / (cols.length - 1);
  const x0 = cols[0].cx - colW / 2, gridX1 = cols[cols.length - 1].cx + colW / 2;
  const colAt = (cx) => { let bi = -1, bd = 1e9; cols.forEach((c, i) => { const d = Math.abs(c.cx - cx); if (d < bd) { bd = d; bi = i; } }); return bd < colW * 0.75 ? bi : -1; };

  // Hour labels on the grid's left edge → half-hour row times
  const hourLabels = toks.filter(t => isTime(t.s) && t.x > x0 - 30 && t.x < x0 + 2 && t.y > ecY)
    .sort((a, b) => a.y - b.y).map(t => ({ y: t.y + 1.5, h: toMin(t.s) }));
  const rel = (min) => (min < 360 ? min + 1440 : min);
  function rowTime(y) {
    let best = null;
    for (const L of hourLabels) if (!best || Math.abs(L.y - y) < Math.abs(best.y - y)) best = L;
    if (!best) return null;
    const idx = hourLabels.indexOf(best);
    let base = best.h; if (idx === hourLabels.length - 1 && base === 360 && hourLabels.length > 2) base += 1440;
    else base = rel(base);
    // labels sit on the line between two half-hour rows: row above = H-0:30, row below = H:00
    return y < best.y ? base - 30 : base;
  }

  const gridTop = ecY + 3, gridBottom = ecYBottom > ecY + 50 ? ecYBottom - 12 : 1e9;
  const slots = new Map();
  const slot = (t) => { if (!slots.has(t)) slots.set(t, { t, cells: {}, dysp: [], mapa: '' }); return slots.get(t); };
  const hdr = (w) => toks.find(t => t.s === w && t.y < ecY + 5);
  const dyspX = (hdr('DYSP') || {}).x || 1e9;
  const mapaX = (hdr('MAPA') || {}).x || gridX1;

  for (const t of toks) {
    if (t.y < gridTop || t.y > gridBottom || t.cx < x0 - 1) continue;
    const time = rowTime(t.y); if (time == null) continue;
    // positions are numbers; TMs are written as tm1, tm2… instead
    if (t.x >= dyspX - 25 && /^((\d{1,3}|tm\d+),?)+$/i.test(t.s)) { slot(time).dysp.push(...t.s.toLowerCase().split(',').filter(Boolean)); continue; }
    // N (first half hour of a new roster): the previous night's controllers stay on until 6:30, same sector and role
    if (t.cx < gridX1 && (/^(\d{1,3}|tm\d+)$/i.test(t.s) || t.s === 'N')) {
      const ci = colAt(t.cx); if (ci < 0) continue;
      const sec = sectors[Math.floor(ci / 2)]; if (!sec) continue;
      const c = slot(time).cells[sec] ||= { EC: [], PC: [] };
      c[cols[ci].role].push(t.s === 'N' ? 'N' : t.s.toLowerCase());
    } else if (t.cx >= gridX1 && t.x < dyspX - 25 && t.x > mapaX - 25) {
      slot(time).mapa = (slot(time).mapa + ' ' + t.s).trim();
    }
  }

  // Left table: [shift] [num name] [num name] [student]
  const leftLimit = x0 - 40;
  const sk = toks.find(t => t.s === 'SK' && t.x < leftLimit);
  const headerY = sk ? sk.y : 0;
  const hdrLine = lines.find(l => Math.abs(l.y - headerY) < 1.6) || { t: [] };
  const ojti = hdrLine.t.findIndex(t => t.s === 'OJTI');
  const colNameX = sk ? sk.x : 98;
  const col2X = ojti >= 2 ? hdrLine.t[ojti - 2].x : 184;
  const pk = hdrLine.t.find(t => t.s === 'PK');
  const col3X = pk ? pk.x : 287;
  const b1 = colNameX + (col2X - colNameX) * 0.55, b2 = col2X + (col3X - col2X) * 0.6;
  const labelX = 56;
  const shiftLabels = [], rowsAll = [];
  for (const l of lines) {
    if (l.y <= headerY + 5) continue;
    const lt = l.t.filter(t => t.x < leftLimit); if (!lt.length) continue;
    const lab = lt.filter(t => t.x < labelX).map(t => t.s).join('');
    const sm = lab.match(/^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/);
    if (sm) shiftLabels.push({ y: l.y, start: sm[1], end: sm[2] });
    const cells = [{}, {}, {}];
    for (const t of lt.filter(t => t.x >= labelX)) {
      const col = t.x < b1 ? 0 : t.x < b2 ? 1 : 2; const c = cells[col];
      if (!c.num && !c.name && /^(\d{1,3}|tm\d+)$/i.test(t.s) && col < 2) c.num = t.s.toLowerCase();
      else c.name = c.name ? c.name + ' ' + t.s : t.s;
    }
    if (cells[0].num || cells[1].num) rowsAll.push({ y: l.y, cells });
  }
  const rows = rowsAll;
  const lastRowY = rows.length ? rows[rows.length - 1].y : 0;

  // Merged shift cells: each label is vertically centred over a contiguous group of rows.
  const labels = shiftLabels.filter(L => L.y < lastRowY + 10).sort((a, b) => a.y - b.y);
  let next = 0;
  for (const L of labels) {
    let best = null;
    for (let s = next; s < rows.length && rows[s].y <= L.y + 2; s++) {
      for (let e = s; e < rows.length; e++) {
        const mid = (rows[s].y + rows[e].y) / 2;
        const err = Math.abs(mid - L.y) + (s - next) * 0.8;
        if (!best || err < best.err) best = { s, e, err };
        if (mid > L.y + 4) break;
      }
    }
    if (!best) continue;
    for (let k = best.s; k <= best.e; k++) rows[k].shift = { start: L.start, end: L.end };
    next = best.e + 1;
  }

  const people = [], ignored = [];
  const splitTag = (name) => { const parts = name.split(' '); const last = parts[parts.length - 1]; return parts.length > 2 && /^[a-z]+[A-Z]?$/.test(last) ? [parts.slice(0, -1).join(' '), last] : [name, '']; };
  // A person's name has a real word in it (3+ letters) and doesn't start with an abbreviation like "St." –
  // labels such as "St. I" sit in the same table but aren't people.
  const LTR = 'A-Za-zĄĆĘŁŃÓŚŹŻąćęłńóśźż';
  const isName = (s) => new RegExp('[' + LTR + ']{3,}').test(s) && !new RegExp('^[' + LTR + ']{1,3}\\.(\\s|$)').test(s);
  for (const r of rows) {
    const [a, b, st] = r.cells;
    const add = (c, col) => {
      if (!c.num && !c.name) return;
      const raw = (c.name || '').trim();
      const vacant = !raw || /brak obsady/i.test(raw);
      if (!vacant && !isName(raw)) { ignored.push(raw); return; }
      const [name, tag] = splitTag(raw);
      people.push({ num: c.num || '', name, tag, vacant, col, tm: /^tm/.test(c.num || ''), shift: r.shift || null });
    };
    add(a, 'SK/KRL'); add(b, 'KRL/OJTI');
    if (st.name && !isName(st.name.trim())) ignored.push(st.name.trim());
    else if (st.name) {
      let [name, tag] = splitTag(st.name.trim());
      const mm = !tag && name.match(/^(.*\S)\s+(monA?|uprA)$/i); if (mm) { name = mm[1]; tag = mm[2]; }
      // "monA" in the trainee column: an assessor (A), and the person they sit with is being monitored.
      // "uprA": the assessor themself is renewing their assessor licence – (A) on them only, nothing on the partner.
      const assessor = /^(mona?|upra)$/i.test(tag);
      people.push({ num: '', name, tag, student: !assessor, assessor, with: b.num || a.num, col: assessor ? 'assessor' : 'student', shift: r.shift || null });
    }
  }

  const dateTok = toks.find(t => /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(t.s));
  const date = dateTok && dateTok.s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  let printed = '';
  if (dateTok) {
    const cand = toks.filter(t => isTime(t.s) && t.x < x0 - 30 && t.y > dateTok.y && t.y < dateTok.y + 60 && Math.abs(t.cx - dateTok.cx) < 50).sort((a, b) => a.y - b.y);
    if (cand.length) printed = cand[0].s;
  }
  return {
    kind: 'roster',
    date: date ? `${date[3]}-${date[2].padStart(2, '0')}-${date[1].padStart(2, '0')}` : null,
    printed,
    sectors,
    people,
    ignored,
    slots: [...slots.values()].sort((a, b) => a.t - b.t),
  };
}

// Where is position `num` during the day? Returns merged blocks [{from,to,sector,role}|{from,to,free:true}]
// free = listed under DYSP: could work, but got extra time off (low demand).
// Time inside the shift that is in no block at all = the required break.
function timeline(roster, num) {
  const out = [];
  for (const s of roster.slots) {
    let where = null;
    for (const [sec, c] of Object.entries(s.cells)) {
      if (c.EC.includes(num)) where = { sector: sec, role: 'EC' };
      else if (c.PC.includes(num)) where = { sector: sec, role: 'PC' };
      if (where) break;
    }
    if (!where && s.dysp.includes(num)) where = { free: true };
    if (!where) continue;
    const key = where.free ? 'free' : where.sector + where.role;
    const last = out[out.length - 1];
    if (last && last.key === key && last.to === s.t) last.to = s.t + 30;
    else out.push({ key, from: s.t, to: s.t + 30, ...where });
  }
  return out;
}

// Does position `num` appear anywhere in the sector grid or DYSP?
function onGrid(roster, num) {
  return !!roster && roster.slots.some(s => s.dysp.includes(num) || Object.values(s.cells).some(c => c.EC.includes(num) || c.PC.includes(num)));
}

// Who sits with position `num` (same sector, other role) per block
function partners(roster, num) {
  const res = [];
  for (const s of roster.slots) for (const [sec, c] of Object.entries(s.cells)) {
    const role = c.EC.includes(num) ? 'EC' : c.PC.includes(num) ? 'PC' : null;
    if (!role) continue;
    const other = c[role === 'EC' ? 'PC' : 'EC'];
    res.push({ t: s.t, sector: sec, role, other });
  }
  return res;
}

// ---------------------------------------------------------------- quarterly schedule
const SHIFT_RE = /^(\d{1,2})(v?)([a-z+]*)$/;
const OFF = new Set(['dw', 'dn', 'dś']);
function decodeCode(code) {
  if (!code) return null;
  if (OFF.has(code)) return { off: true, code };
  const m = code.match(SHIFT_RE);
  // suffixes (legend): o = instructing, p = trainee practice, + = as Senior KRL (SUP), d = 12-hour shift
  if (m) { const start = +m[1] * 60 + (m[2] ? 30 : 0); return { code, start, end: start + (m[3].includes('d') ? 720 : 450), suffix: m[3] }; }
  return { code, other: true };
}

// ---------------------------------------------------------------- day types
// Row 1 of a schedule cell = code (start hour or dw/dn/dś), row 2 = tags (leave, training…).
// leave of any kind (legend: w, wp, wk, wż, m/t/r, ok.); C = L4
const LEAVE = new Set(['w', 'wp', 'wk', 'wo', 'wż', 'uż', 'wz', 'uz', 'm', 't', 'r', 'ok', 'c', 'ub', 'u']);   // ub = urlop bezpłatny, u = similar leave
// at work, not operational. x = non-operational work with no set time (fresh staff / trainees):
// it has to fit between the day before and the day after, which the start-order rule already checks.
const NONOP = new Set(['del', 'ref', 'ospa', 'wiml', 'mp', 'x',
  // the legend's "praca nieoperacyjna" list (trailing dots are stripped before matching)
  'i21', 'capan', 'ase', 'ac', 'rek', 's', 'el', 'ygen', 'ojt', 'sk', 'tm', 'sesar', 'jr', 'sym', 'sms', 'bhp', 'kom', 'trm',
  'cism', 'refas', 'ref.ojt', 'refojt', 'ct', 'refe', 'osti', 'tct', 'lsm', 'ae', 'ang', 'p.poż', 'o2',
  'ewak', 'itec', 'aman', 'kon', 'oat', 'sym.oat', 'exe', 'stdi', 'osl', 'str', 'insp', 'po', 'wr', 'gd', 'kk', 'll', 'nav', 'zzkrl', 'feed',
  'appgd', 'epra',   // working at another unit (Gdańsk approach / Radom tower)
  'pz', 'pzo']);     // work from home
// The only notes that still mean working on position (monitored, licence check, exam – and their assessors):
// counted as an operational shift, though never offered in swaps. ANY other note on a shift = non-operational work.
const OPS_NOTES = new Set(['mon', 'mona', 'upr', 'upra', 'egz', 'egza']);
const cleanTag = (s) => String(s || '').trim().toLowerCase().replace(/[.,;:]+$/, '');
// → {type, start, end, code, tags, why}. type: shift | free | leave | nonop | unknown | none (month not loaded)
function classifyDay(cell) {
  cell = cell || {};
  const code = cell.code || '', tags = cell.tags || [];
  const dec = decodeCode(code) || {};
  const base = { code, tags, start: dec.start != null ? dec.start : null, end: dec.end != null ? dec.end : null, suffix: dec.suffix || '' };
  const words = [...tags.map(cleanTag), cleanTag(code)].filter(Boolean);
  const leave = words.find(t => LEAVE.has(t));
  if (leave) return { ...base, type: 'leave', start: null, end: null, why: leave };   // leave wins over a start time
  const nonop = words.find(t => !OPS_NOTES.has(t) && (NONOP.has(t) || t.includes('/') || /^x\d+$/.test(t)));   // y/…, s/…, us/… too; x4 = 4-hour training
  if (nonop) return { ...base, type: 'nonop', why: nonop };
  const notes = tags.map(cleanTag).filter(Boolean), other = notes.find(t => !OPS_NOTES.has(t)), opsNote = notes.find(t => OPS_NOTES.has(t));
  if (dec.start != null) {
    if (other) return { ...base, type: 'nonop', why: other };            // a note we don't know is still non-operational work
    return { ...base, type: 'shift', ...(opsNote ? { warn: opsNote } : {}) };   // mon / upr / egz: on position, but no swaps
  }
  const odd = other || opsNote;
  if (dec.off) return { ...base, type: 'free', ...(odd ? { warn: odd } : {}) };   // a day off with a note isn't offered in swaps
  if (odd) return { ...base, type: 'unknown', why: odd };
  if (!code) return { ...base, type: 'free', why: 'blank' };   // an empty cell is a day off (dw/dn/dś are just named kinds of it)
  return { ...base, type: 'unknown', why: code };
}
const isWork = (c) => c.type === 'shift' || c.type === 'nonop' || c.type === 'unknown';
function addDays(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const quarterOf = (iso) => iso.slice(0, 4) + 'Q' + (Math.floor((+iso.slice(5, 7) - 1) / 3) + 1);
const isSunday = (iso) => new Date(iso + 'T12:00:00Z').getUTCDay() === 0;
function personDay(person, iso) {
  const days = person.months[iso.slice(0, 7)];
  if (!days) return { type: 'none', start: null, end: null, code: '', tags: [] };
  return classifyDay(days[+iso.slice(8)]);
}
// Trainees have PK in the role column instead of RAD/TM/AS…
const isTrainee = (person) => /(^|[\s\/])PK($|[\s\/])/.test(person.st || '');
// People on the 7th page of a month (STR 7, 15, 23…) and trainees can't swap.
const canSwapOn = (person, iso) => !isTrainee(person) && !(person.nonOps && person.nonOps[iso.slice(0, 7)]);
// Instructors: OJT or TM-O in the role column (they're the ones with "o" shifts)
const isInstructor = (person) => /OJT|TM-O/.test(person.st || '');
// Why a day can't be traded at all (null = it can). Shifts with a note under them and trainee shifts ("p") never swap;
// neither does a day off with a note under it.
function swapBlock(k) {
  if (k.warn) return 'it has a note (“' + k.warn + '”)';
  if (k.type === 'shift' && k.suffix.includes('p')) return 'it’s a trainee shift (“' + k.code + '”)';
  return null;
}
// An instructor shift ("o") can only go to another instructor
// SUPs (Senior KRL): TM in the role column (TM, TM-O, TM/AS…) – they're the ones with "+" shifts
const isSup = (person) => /TM/.test(person.st || '');
// An instructor shift ("o") only goes to another instructor, a SUP shift ("+") only to another SUP
const canTake = (person, k) => !k.suffix || ((!k.suffix.includes('o') || isInstructor(person)) && (!k.suffix.includes('+') || isSup(person)));
function loadedDates(q) {
  const out = [];
  for (const ym of q.months) for (let d = ym + '-01'; d.startsWith(ym); d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------- swap rules
// Rule problems that a change creates for one person. `over` = {iso: day} replacing those days.
// Problems already in the schedule before the change don't count.
function newProblems(person, over) {
  const dates = Object.keys(over).sort();
  const before = (iso) => personDay(person, iso);
  const after = (iso) => over[iso] || personDay(person, iso);
  const range = []; for (let d = addDays(dates[0], -8), hi = addDays(dates[dates.length - 1], 8); d <= hi; d = addDays(d, 1)) range.push(d);
  const out = [];
  // 1) no more than 4 work days in a row
  const longRuns = (get) => { const bad = new Set(); let run = []; for (const d of [...range, null]) { if (d && isWork(get(d))) run.push(d); else { if (run.length > 4) run.forEach(x => bad.add(x)); run = []; } } return bad; };
  const lr0 = longRuns(before);
  if ([...longRuns(after)].some(d => !lr0.has(d))) out.push('more than 4 work days in a row');
  // 2) no more than 3 working Sundays in a month
  for (const ym of new Set(dates.map(d => d.slice(0, 7)))) {
    const sundays = (get) => { let n = 0; for (let d = ym + '-01'; d.startsWith(ym); d = addDays(d, 1)) if (isSunday(d) && isWork(get(d))) n++; return n; };
    const n0 = sundays(before), n1 = sundays(after);
    if (n1 > 3 && n1 > n0) out.push('more than 3 working Sundays in a month');
  }
  // 3) start never earlier than the previous work day's start; a day off resets, days without a time are skipped
  const backwards = (get) => { const bad = new Set(); let prev = null; for (const d of range) { const c = get(d); if (!isWork(c)) { prev = null; continue; } if (c.start == null) continue; if (prev && c.start < prev.start) bad.add(prev.d + '>' + d); prev = { d, start: c.start }; } return bad; };
  const bw0 = backwards(before);
  const bw = [...backwards(after)].filter(k => !bw0.has(k));
  if (bw.length) out.push('a start earlier than the day before');
  return out;
}
const FREE_DAY = { type: 'free', start: null, end: null, code: '', tags: [] };
const okSwap = (a, overA, b, overB) => !newProblems(a, overA).length && !newProblems(b, overB).length;

// Everyone who could swap my shift on day A. times: same day, other start time. days: they work my A, I work their B.
// res.why counts why everyone else was left out, so an empty result can explain itself.
function swapsForDay(q, me, A, today) {
  const mine = personDay(me, A);
  const why = { pages: 0, leave: 0, nonop: 0, unknown: {}, none: 0, same: 0, noDay: 0, locked: 0, instr: 0, you: {}, them: {} };
  const res = { date: A, mine, times: [], days: [], unknown: [], why };
  if (mine.type === 'shift' && canSwapOn(me, A) && swapBlock(mine)) { res.error = 'this shift can’t be swapped – ' + swapBlock(mine); return res; }
  if (mine.type !== 'shift' || !canSwapOn(me, A)) { res.error = !canSwapOn(me, A) ? 'you are on the non-operational pages this month' : 'this day is ' + (mine.type === 'nonop' ? 'non-operational (' + mine.why + ')' : mine.type + (mine.why ? ' (' + mine.why + ')' : '')); return res; }
  const count = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const myFree = loadedDates(q).filter(d => d >= today && d !== A && quarterOf(d) === quarterOf(A) && canSwapOn(me, d) && personDay(me, d).type === 'free' && !swapBlock(personDay(me, d)));
  const check = (overMe, p, overP) => {
    const a = newProblems(me, overMe), b = newProblems(p, overP);
    a.forEach(r => count(why.you, r)); b.forEach(r => count(why.them, r));
    return !a.length && !b.length;
  };
  for (const p of q.persons) {
    if (p === me) continue;
    if (!canSwapOn(p, A)) { why.pages++; continue; }
    const theirs = personDay(p, A);
    if (theirs.type === 'leave') why.leave++;
    else if (theirs.type === 'nonop') why.nonop++;
    else if (theirs.type === 'unknown') count(why.unknown, theirs.why);
    else if (theirs.type === 'none') why.none++;
    else if (swapBlock(theirs)) why.locked++;
    else if (theirs.type === 'shift') {
      if (theirs.start === mine.start) why.same++;
      else if (!canTake(p, mine) || !canTake(me, theirs)) why.instr++;
      else if (check({ [A]: theirs }, p, { [A]: mine })) res.times.push({ p, day: theirs });
    } else if (theirs.type === 'free') {
      if (!canTake(p, mine)) { why.instr++; continue; }
      const back = [];
      for (const B of myFree) {
        if (!canSwapOn(p, B)) continue;
        const tb = personDay(p, B);
        if (tb.type === 'shift' && !swapBlock(tb) && canTake(me, tb) && check({ [A]: FREE_DAY, [B]: tb }, p, { [A]: mine, [B]: FREE_DAY })) back.push({ date: B, day: tb });
      }
      if (back.length) res.days.push({ p, back, warn: theirs.warn }); else why.noDay++;
    }
  }
  const byName = (a, b) => (a.p.surname + a.p.first).localeCompare(b.p.surname + b.p.first, 'pl');
  res.times.sort((a, b) => a.day.start - b.day.start || byName(a, b));
  res.days.sort(byName);
  res.unknown = Object.keys(why.unknown).sort();
  res.myFree = myFree.length;
  return res;
}

// Every swap between me and one person from `today` on.
function swapsBetween(q, me, p, today) {
  const res = { times: [], days: [] };
  const dates = loadedDates(q).filter(d => d >= today);
  for (const A of dates) {
    if (!canSwapOn(me, A) || !canSwapOn(p, A)) continue;
    const m = personDay(me, A), t = personDay(p, A);
    if (m.type !== 'shift' || swapBlock(m) || swapBlock(t) || !canTake(p, m)) continue;
    if (t.type === 'shift' && t.start !== m.start) { if (!canTake(me, t)) continue; if (okSwap(me, { [A]: t }, p, { [A]: m })) res.times.push({ date: A, mine: m, theirs: t }); continue; }
    if (t.type !== 'free') continue;
    const back = [];
    for (const B of dates) {
      if (B === A || quarterOf(B) !== quarterOf(A) || !canSwapOn(me, B) || !canSwapOn(p, B)) continue;
      const tb = personDay(p, B);
      if (tb.type !== 'shift' || swapBlock(tb) || !canTake(me, tb) || personDay(me, B).type !== 'free' || swapBlock(personDay(me, B))) continue;
      if (okSwap(me, { [A]: FREE_DAY, [B]: tb }, p, { [A]: m, [B]: FREE_DAY })) back.push({ date: B, day: tb });
    }
    if (back.length) res.days.push({ date: A, mine: m, back });
  }
  return res;
}

// "me" = {surname, first} as chosen in the app
function findMe(q, me) {
  if (!q || !me) return null;
  const exact = q.persons.find(p => p.surname === me.surname && p.first === me.first);
  if (exact) return exact;
  const same = q.persons.filter(p => p.surname === me.surname);
  return same.length === 1 ? same[0] : null;
}
// Does a roster name ("SURNAME Firstname" / "SURNAME F.") belong to me?
function rosterIsMe(name, me) {
  if (!me) return false;
  const n = String(name || '').toUpperCase().replace(/\s+/g, ' ').trim(), s = me.surname.toUpperCase();
  if (n !== s && !n.startsWith(s + ' ')) return false;
  const rest = n.slice(s.length).trim();
  return !me.first || !rest || rest[0] === me.first.toUpperCase()[0];
}

function parseQuarter(items) {
  const pages = [...new Set(items.map(i => i.p))].sort((a, b) => a - b);
  const diag = [];
  const cnt = {};
  for (const it of items) if (it.x < 130) for (const t of it.s.split(/\s+/)) if (/^[A-ZĄĆĘŁŃÓŚŹŻ][A-ZĄĆĘŁŃÓŚŹŻ\-\/]{1,7}$/.test(t)) cnt[t] = (cnt[t] || 0) + 1;
  const ROLE = new Set(Object.keys(cnt).filter(k => cnt[k] >= 5 && k.replace(/[\-\/]/g, '').length <= 5 && k !== 'NAZWISKO'));
  const persons = new Map(); // key SURNAME|Firstname → {surname, first, st, months:{'2026-11':{day:{code,tags}}}}
  const months = new Set();
  const seen = [], monthPages = {}; // which page each person sits on, per month
  for (const p of pages) {
    const its = items.filter(i => i.p === p).flatMap(tokens);
    const mt = its.find(t => PL_MONTHS.includes(t.s.toLowerCase()) && its.some(u => /^\d{4}$/.test(u.s) && Math.abs(u.y - t.y) < 1.6 && u.x > t.x && u.x - t.x < 120));
    const title = mt && [null, mt.s.toLowerCase(), its.find(u => /^\d{4}$/.test(u.s) && Math.abs(u.y - mt.y) < 1.6 && u.x > mt.x).s];
    if (!title) { diag.push(p + ':no-title'); continue; }
    const ym = `${title[2]}-${String(PL_MONTHS.indexOf(title[1]) + 1).padStart(2, '0')}`;
    months.add(ym);
    const nazw = its.find(i => i.s.trim() === 'NAZWISKO'); if (!nazw) { diag.push(p + ':no-header'); continue; }
    const headY = nazw.y;
    const dayCols = its.filter(i => Math.abs(i.y - headY) < 1.5 && /^\d{1,2}$/.test(i.s.trim()) && i.x > nazw.x + 40)
      .map(i => ({ d: +i.s.trim(), cx: i.x + i.w / 2 })).sort((a, b) => a.cx - b.cx);
    // keep 1..N ascending run
    const days = []; for (const c of dayCols) if (c.d === days.length + 1) days.push(c);
    if (!days.length) { diag.push(p + ':no-days'); continue; }
    (monthPages[ym] ||= new Set()).add(p);
    const step = days.length > 1 ? (days[days.length - 1].cx - days[0].cx) / (days.length - 1) : 19.4;
    const dayOf = (cx) => { const i = Math.round((cx - days[0].cx) / step); return i >= 0 && i < days.length && Math.abs(cx - days[i].cx) < step * 0.55 ? days[i].d : null; };
    const xMax = days[days.length - 1].cx + step * 0.55;
    const nameXMax = days[0].cx - step * 0.55;

    // Person rows: surname = all-caps item left of day 1, with a role code (ST) to its left
    // Name column = everything left of day 1. Role codes (RAD, TM-O, OJT/AS…) are told apart by how often they repeat.
    const upper = its.filter(i => i.y > headY + 10 && i.x < nameXMax && /^[A-ZĄĆĘŁŃÓŚŹŻ][A-ZĄĆĘŁŃÓŚŹŻ\-\/]+$/.test(i.s) && i.s !== 'NAZWISKO')
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const surnames = [];
    for (const t of upper) { const l = surnames[surnames.length - 1]; if (l && Math.abs(l.y - t.y) < 1.6 && t.x - (l.x + l.w) < 6) { l.s += ' ' + t.s; l.w = t.x + t.w - l.x; } else surnames.push({ ...t }); }
    // One surname per row: on each line the LAST group is the surname, anything before it is the role code.
    for (let i = 0; i < surnames.length; i++) {
      const g = surnames[i], nx = surnames[i + 1];
      if (nx && Math.abs(nx.y - g.y) < 1.6) { nx.role = [g.s, nx.role].filter(Boolean).join(' '); g.skip = true; continue; }
    }
    for (const g of surnames) {
      if (g.skip) continue;
      const words = g.s.split(' '); const lead = [];
      while (words.length > 1 && (ROLE.has(words[0]) || words[0] === 'PK')) lead.push(words.shift());   // e.g. "RAD KOWALSKI" arriving as one chunk
      g.s = words.join(' '); g.role = [g.role, lead.join(' ')].filter(Boolean).join(' ');
    }
    // person rows only – a wrapped role code on its own line (the "AS" under "OJT") isn't the next person
    const rowsY = surnames.filter(g => !g.skip && !ROLE.has(g.s.trim()) && g.s.trim() !== 'PK').map(g => g.y);
    for (const sn of surnames.filter(g => !g.skip)) {
      // the person's second line sits somewhere between this row and the next person's (10.0 pt below in one file, 10.6 in another)
      const nextY = Math.min(...rowsY.filter(y => y > sn.y + 3), sn.y + 16);
      const st = [...its.filter(i => Math.abs(i.y - sn.y) < 1.5 && i.x < sn.x - 2 && !(sn.role && sn.role.split(' ').includes(i.s))).map(i => i.s.trim()), ...(sn.role ? [sn.role] : [])].join(' ');
      const firstIt = its.find(i => i.y > sn.y + 3 && i.y < nextY - 2 && i.x < nameXMax && i.x > sn.x - 2 && /^[A-ZĄĆĘŁŃÓŚŹŻ][a-ząćęłńóśźż]/.test(i.s.trim()));
      const first = firstIt ? firstIt.s.trim() : '';
      const st2 = its.filter(i => firstIt && Math.abs(i.y - firstIt.y) < 1.5 && i.x < firstIt.x - 2).map(i => i.s.trim()).join(' ');
      if (!first && (ROLE.has(sn.s.trim()) || sn.s.trim().length <= 3)) continue;   // a wrapped role code ("AS" of OJT/AS), not a person
      if (/^imi[eę]$/i.test(first)) continue;   // a repeated table header ("ST / NAZWISKO / Imię"), not a person
      const key = `${sn.s.trim()}|${first}`;
      if (!persons.has(key)) persons.set(key, { surname: sn.s.trim(), first, st: [st, st2].filter(Boolean).join('/'), months: {} });
      const per = persons.get(key);
      seen.push([key, ym, p]);
      const mon = per.months[ym] ||= {};
      // no first name? take the first line of anything below the codes, not a guess
      const below = its.filter(i => i.y > sn.y + 3 && i.y < nextY - 2 && i.x > nameXMax && i.x < xMax).sort((a, b) => a.y - b.y)[0];
      const row2Y = firstIt ? firstIt.y : below ? below.y : sn.y + 7;
      for (const it of its) {
        const isRow1 = Math.abs(it.y - sn.y) < 2, isRow2 = Math.abs(it.y - row2Y) < 2.5;
        if ((!isRow1 && !isRow2) || it.x < nameXMax || it.x > xMax) continue;
        // split glued repeats like "y/ospay/ospa" and space-separated runs
        const cw = it.w / it.s.length;
        const parts = []; const re = /\S+/g; let m;
        while ((m = re.exec(it.s))) {
          const sub = m[0].split(/(?<=[a-zA-Z0-9_])(?=(?:y|s|us)\/)/);
          let off = m.index; for (const s of sub) { parts.push({ s, cx: it.x + (off + s.length / 2) * cw }); off += s.length; }
        }
        // a glued run spanning N cells: spread evenly over the item's width
        if (parts.length > 1 && !/\s/.test(it.s)) parts.forEach((pt, k) => { pt.cx = it.x + (k + 0.5) * (it.w / parts.length); });
        for (const pt of parts) {
          const d = dayOf(pt.cx); if (!d) continue;
          const cell = mon[d] ||= {};
          if (isRow1) cell.code = pt.s; else (cell.tags ||= []).push(pt.s);
        }
      }
    }
    diag.push(p + ':' + ym.slice(5) + '/' + surnames.length);
  }
  // The 7th page of each month (STR 7, 15, 23…) lists people who can't swap.
  for (const [key, ym, p] of seen) {
    const pg = [...monthPages[ym]].sort((a, b) => a - b);
    if (pg.length >= 7 && pg[6] === p) (persons.get(key).nonOps ||= {})[ym] = true;
  }
  // Safety net: a row whose "codes" are just the day numbers 1, 2, 3… is a header line, not a person
  const isHeaderRow = (per) => Object.values(per.months).some(m => Object.entries(m).filter(([d, c]) => c.code === String(d)).length >= 10);
  const all = [...persons.values()];
  all.filter(isHeaderRow).forEach(per => diag.push('skipped header row ' + per.surname + ' ' + per.first));
  return { kind: 'quarter', months: [...months].sort(), persons: all.filter(per => !isHeaderRow(per)), diag };
}

function findPerson(q, query) {
  const n = query.trim().toUpperCase();
  return q.persons.filter(p => `${p.surname} ${p.first}`.toUpperCase().includes(n));
}


// ---------------------------------------------------------------- shared helpers for UI / widget
// Relative-minute "now" for a roster (minutes since that roster day's 00:00; up to 30:00 for after-midnight).
function nowRel(roster, now) {
  if (!roster || !roster.date) return null;
  const d0 = new Date(roster.date + 'T00:00:00');
  return Math.floor((now - d0) / 60000);
}
function status(roster, nums, rel) {
  const blocks = nums.flatMap(n => timeline(roster, n)).sort((a, b) => a.from - b.from);
  const cur = blocks.find(b => b.from <= rel && rel < b.to) || null;
  const nxt = blocks.find(b => b.from >= (cur ? cur.to : rel) && (!cur || b.key !== cur.key)) || null;
  return { blocks, cur, nxt };
}
function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// The working day runs 5:00–5:00: until 5 in the morning it's still the previous day.
const DAY_START_MIN = 5 * 60;
function workDay(now) { return ymd(new Date(now.getTime() - DAY_START_MIN * 60000)); }
// minutes from midnight at the start of `iso` until `now` (past 24:00 for the small hours of the next morning)
function minsInto(iso, now) { return Math.floor((now - new Date(iso + 'T00:00:00')) / 60000); }
// Of the saved daily rosters (by date): only ones PDSO's "today" file has served count (todayDate = the date it served
// last) – the copy from the "tomorrow" file is just a preview until the today file switches to it. Of those, the one for
// the current working day; until 5:00 never a newer one; failing that, the newest.
function pickRoster(rosters, now, todayDate) {
  const ds = Object.keys(rosters || {}).sort().filter(d => !todayDate || d <= todayDate); if (!ds.length) return null;
  const wd = workDay(now), past = ds.filter(d => d <= wd);
  return rosters[past.length ? past[past.length - 1] : ds[ds.length - 1]];
}
// Does this roster's grid run at `now`? (a day's roster goes on until 6:00 the next morning)
function covers(roster, now) {
  const ts = (roster && roster.slots || []).map(x => x.t); if (!ts.length) return false;
  const r = nowRel(roster, now); return r >= Math.min(...ts) && r < Math.max(...ts) + 30;
}
// The roster whose grid is running right now (for "All sectors": the night shift's roster until it ends at 6:00)
function rosterAt(rosters, now, todayDate) {
  const ds = Object.keys(rosters || {}).sort().filter(d => !todayDate || d <= todayDate);
  for (const d of ds.reverse()) if (covers(rosters[d], now)) return rosters[d];
  return null;
}
// Upcoming shifts of a quarter person from a date (inclusive)
function shiftsOf(person, fromYmd) {
  const out = [];
  for (const [ym, days] of Object.entries(person.months).sort()) for (const [d, c] of Object.entries(days)) {
    const date = `${ym}-${String(d).padStart(2, '0')}`;
    if (fromYmd && date < fromYmd) continue;
    const dec = decodeCode(c.code);
    const cls = classifyDay(c);
    out.push({ date, code: c.code || '', tags: c.tags || [], ...(dec || {}), type: cls.type, why: cls.why || '' });
  }
  return out.sort((a, b) => a.date < b.date ? -1 : 1);
}
// Merge quarter files: later files win for the same month
function mergeQuarters(list) {
  const map = new Map(); const months = new Set();
  for (const q of list) if (q) {
    q.months.forEach(m => months.add(m));
    for (const p of q.persons) {
      const k = p.surname + '|' + p.first;
      if (!map.has(k)) map.set(k, { ...p, months: {}, nonOps: {} });
      const e = map.get(k);
      Object.assign(e.months, p.months);
      for (const ym of Object.keys(p.months)) e.nonOps[ym] = !!(p.nonOps && p.nonOps[ym]);
    }
  }
  return { kind: 'quarter', months: [...months].sort(), persons: [...map.values()] };
}
return { tokens, parseRoster, parseQuarter, timeline, partners, onGrid, decodeCode, findPerson, fmt, toMin, nowRel, status, ymd, shiftsOf, mergeQuarters,
  workDay, minsInto, pickRoster, covers, rosterAt,
  classifyDay, isWork, isTrainee, addDays, quarterOf, personDay, canSwapOn, isInstructor, isSup, swapBlock, canTake, loadedDates, newProblems, swapsForDay, swapsBetween, findMe, rosterIsMe };
}

// JSON that is safe to drop into a <script> or evaluateJavaScript call
function safeJSON(v) { return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ''); }

// Builds the app's HTML (rendered in a Scriptable WebView). Self-contained: data + parser helpers are embedded.
function buildHTML(state, parserSrc) {
  const json = safeJSON(state);
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<style>
:root{--bg:#f2f2f7;--card:#fff;--fg:#111;--mut:#8a8a8e;--line:#e2e2e7;--acc:#0a7cff;--ok:#1f9d55;--brk:#c77700;--off:#9aa0a6;--now:#e8f1ff;--grp:#e8590c;--fr:#2b9348}
@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--fg:#f2f2f7;--mut:#8e8e93;--line:#2c2c2e;--acc:#3b9bff;--now:#0d2847;--brk:#f0a43a;--grp:#ff7a1a;--fr:#37b24d}}
*{box-sizing:border-box}body{margin:0;font:15px/1.35 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg);padding:calc(env(safe-area-inset-top) + 8px) 12px calc(env(safe-area-inset-bottom) + 76px)}
h1{font-size:26px;margin:4px 2px 2px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut);margin:18px 6px 6px;font-weight:600}
.top{display:flex;justify-content:space-between;align-items:center;gap:8px}.top h1{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.top>span{white-space:nowrap;flex-shrink:0}.top .btn{padding:8px 10px}.meta{color:var(--mut);font-size:12px;margin:0 2px 8px}
.btn{border:0;background:var(--card);color:var(--acc);font:inherit;font-weight:600;padding:8px 12px;border-radius:10px;text-decoration:none;display:inline-block}
.card{background:var(--card);border-radius:14px;padding:12px 14px;margin-bottom:10px}
.big{font-size:28px;font-weight:700;letter-spacing:-.01em}.sub{color:var(--mut)}
.row{display:flex;gap:10px;align-items:baseline;padding:9px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.t{width:96px;flex:none;font-variant-numeric:tabular-nums;color:var(--mut);font-size:14px}
.sec{font-weight:700}.role{font-size:12px;font-weight:700;padding:1px 6px;border-radius:6px;background:var(--line);margin-left:6px}
.past{opacity:.45}.cur{background:var(--now);margin:0 -14px;padding-left:14px;padding-right:14px}
.brk{color:var(--brk);font-weight:600}.gap{color:var(--mut);font-style:italic}
.who{color:var(--mut);font-size:13px;display:block}
.warn{background:#fff4d6;color:#6b4b00;border-radius:12px;padding:10px 12px;margin-bottom:10px;font-size:14px}
@media (prefers-color-scheme:dark){.warn{background:#3a2e0b;color:#ffd66b}}
.tabs{position:fixed;left:0;right:0;bottom:0;display:flex;background:var(--card);border-top:1px solid var(--line);padding-bottom:env(safe-area-inset-bottom)}
.tabs button{flex:1;border:0;background:none;color:var(--mut);font:600 12px -apple-system,system-ui;padding:10px 0 12px}.tabs button.on{color:var(--acc)}
.tabs i{display:block;font-style:normal;font-size:20px;line-height:22px}
.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:4px}.cal div{background:var(--card);border-radius:8px;min-height:50px;padding:4px;font-size:11px}
.cal .h{background:none;min-height:0;text-align:center;color:var(--mut);font-weight:600}
.cal b{display:block;font-size:12px}.cal .s{font-size:13px;font-weight:700;color:var(--acc)}.cal .o{color:var(--off)}
.cal .today{outline:2px solid var(--acc)}.cal .e{background:none}
.tag{font-size:10px;color:var(--mut);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.seg{display:flex;gap:6px;overflow-x:auto;margin:6px 0}.seg button{border:0;border-radius:9px;padding:6px 10px;background:var(--card);color:var(--fg);font:600 13px -apple-system}.seg button.on{background:var(--acc);color:#fff}
input{width:100%;font:inherit;font-size:17px;padding:11px 12px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--fg)}
.pill{display:inline-block;background:var(--line);border-radius:8px;padding:2px 7px;margin:2px 3px 0 0;font-size:13px}
.grid2{display:grid;grid-template-columns:62px 1fr 1fr;gap:0 8px;font-size:14px}.grid2>div{padding:6px 0;border-top:1px solid var(--line)}
.viewing{display:flex;justify-content:space-between;align-items:center;background:var(--acc);color:#fff;border-radius:12px;padding:8px 12px;margin-bottom:10px;font-weight:600}
.viewing{gap:8px}.viewing>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.viewing a{color:#fff;white-space:nowrap;flex-shrink:0}
.hide{display:none}
#status{position:sticky;top:0;z-index:5;background:var(--acc);color:#fff;border-radius:10px;padding:8px 12px;margin-bottom:8px;font-weight:600;font-size:14px}
#status:empty{display:none}
.login{border:2px solid var(--acc)}
.off{font-weight:600;color:var(--brk)}
.cal .n{font-size:12px;font-weight:700;color:var(--mut)}.cal .tap{cursor:pointer;box-shadow:inset 0 -3px 0 var(--acc)}
.pill{cursor:pointer}[data-act]{cursor:pointer}
a{color:var(--acc);text-decoration:none}.seg button{white-space:nowrap;flex:none}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 4px}.chip{border:0;border-radius:16px;padding:7px 12px;background:var(--card);color:var(--fg);font:600 14px -apple-system,system-ui}.chip span{color:var(--mut);font-weight:500}.chip.on{background:var(--acc);color:#fff}.chip.on span{color:#dce9ff}
.cal .dim{opacity:.55}.pill.me{background:var(--acc);color:#fff}.pill.fr{box-shadow:inset 0 -2.5px 0 var(--fr)}.men{text-decoration:underline;text-decoration-color:var(--acc);text-decoration-thickness:2px;text-underline-offset:2px}.frn{text-decoration:underline;text-decoration-color:var(--fr);text-decoration-thickness:2px;text-underline-offset:2px}.pill.grp{background:var(--grp);color:#fff;font-weight:600}.pill.mutp{opacity:.5}
</style></head><body>
<div id="status">Starting…</div><div id="app"></div>
<script>window.onerror=function(m,s,l){var e=document.getElementById('status');if(e)e.textContent='App error: '+m+' (line '+l+')';};</script>
<nav class="tabs hide">
 <button data-act="tab" data-t="today" class="on"><i>◷</i>Today</button>
 <button data-act="tab" data-t="cal"><i>▦</i>Schedule</button>
 <button data-act="tab" data-t="swap"><i>⇄</i>Swap</button>
 <button data-act="tab" data-t="off" style="display:none"><i>☾</i>Off together</button>
</nav>
<script>
let S=${json};
function setStatus(m){document.getElementById('status').textContent=m||''}
const P=(${parserSrc})();
const {fmt,timeline,status,shiftsOf,decodeCode,ymd}=P;
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const norm=s=>String(s||'').toUpperCase().replace(/\\s+/g,' ').trim();
const DOW=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const qkey=p=>p.surname+'|'+p.first;
const qname=p=>(p.surname+' '+p.first).trim();

let NOW,R,Q,idx,all,me,meQ;
let sectManual=false;   // user stepped the sector grid by hand – keep their time until a new roster arrives
let sel=null, tab='today', calMonth=null, calDay=null, sectT=null, qText='', swapMonth=null, swapDay=null, swapPick=null;
let grp=null, offLimit=null, calFromOff=false, offOn=null;
let frOn=null, friends=null;   // Starred people: switched on (Who are you? page) + their quarter keys (saved as "friends")   // offOn: Off together tab switched on (Who are you? page)   // "Off together": picked people (quarter keys), evening mode

// ---------- person index (roster ∪ quarter); rebuilt whenever new data arrives
function init(newS){
  const wasMe=!sel||sel===me, selKey=sel&&sel.key;
  S=newS; NOW=S.now?new Date(S.now):new Date();
  const oldR=R;
  R=S.roster;
  // a new roster (or a refresh without stepping) picks the current half hour again – before this, the time picked
  // against yesterday's cached roster (always its last row, 6:00) stuck after the new roster loaded
  if(!oldR||!R||oldR.date!==R.date||oldR.printed!==R.printed)sectManual=false;
  if(!sectManual)sectT=null; Q=S.quarter||{persons:[],months:[]};
  idx=new Map();
  const ent=name=>{const k=norm(name);if(!idx.has(k))idx.set(k,{key:k,label:name,nums:[],q:null,student:null,tm:false,shift:null});return idx.get(k)};
  if(R)for(const p of R.people){if(p.vacant)continue;const e=ent(p.name);if(p.num&&(!p.tm||P.onGrid(R,p.num)))e.nums.push(p.num);if(p.tm)e.tm=true;if(p.student)e.student=p.with;if(p.assessor)e.assessor=p.with;if(p.shift)e.shift=p.shift;if(p.tag)e.tag=p.tag}
  for(const q of Q.persons){let e=idx.get(norm(q.surname+' '+q.first));
    if(!e){ // same surname on the roster, first name missing/different in the schedule → link anyway
      const cands=[...idx.values()].filter(x=>!x.q&&x.key.split(' ')[0]===norm(q.surname)&&(!q.first||x.key.split(' ')[1]?.[0]===norm(q.first)[0]));
      if(cands.length===1)e=cands[0]}
    if(!e)e=ent(q.surname+' '+q.first);e.q=q;e.st=q.st}
  all=[...idx.values()].sort((a,b)=>a.label.localeCompare(b.label,'pl'));
  meQ=S.me?P.findMe(Q,S.me):null;
  me=null;
  if(S.me){
    me=(meQ&&all.find(e=>e.q===meQ))||all.find(e=>P.rosterIsMe(e.label,S.me))||null;
    if(me&&!me.nums.length&&!me.student&&!me.assessor){ // roster row not linked to the schedule row → borrow its numbers
      const r=all.find(e=>e!==me&&!e.q&&(e.nums.length||e.student||e.assessor)&&P.rosterIsMe(e.label,S.me));
      if(r)Object.assign(me,{nums:r.nums,student:r.student,assessor:r.assessor,shift:r.shift,tm:r.tm,tag:r.tag});
    }
  }
  sel=wasMe?me:(idx.get(selKey)||me);
}
const entryOfQ=k=>all.find(e=>e.q&&qkey(e.q)===k);
const isTMnum=n=>/^tm/.test(n||'');
const tmTag=n=>isTMnum(n)?' (TM)':'';
const nameOf=n=>{if(!R)return n;const p=R.people.find(p=>p.num===n);return p&&!p.vacant?p.name+tmTag(n)+(/^(mona?|upra)$/i.test(p.tag||'')?' (A)':''):isTMnum(n)?'TM '+n.slice(2):'#'+n};
const short=n=>{const p=R&&R.people.find(p=>p.num===n);return p&&!p.vacant?p.name.split(' ')[0]+tmTag(n)+(/^(mona?|upra)$/i.test(p.tag||'')?' (A)':''):nameOf(n)};
const numLabel=n=>isTMnum(n)?'TM':'#'+n;
// Trainees sit on their instructor's number: show the trainee AND the instructor.
const traineesOf=n=>R?R.people.filter(p=>p.student&&p.with===n).map(p=>p.name):[];
const assessorsOf=n=>R?R.people.filter(p=>p.assessor&&p.with===n).map(p=>p.name):[];
// what the assessor sitting with position n is doing: uprA = licence-extension exam, monA = routine monitoring
// monA assessor sitting with position n → that person is monitored; uprA → nothing to say about the partner
const monitoredBy=n=>R?R.people.filter(p=>p.assessor&&p.with===n&&/^mona?$/i.test(p.tag||'')).map(p=>p.name):[];
const isAtag=t=>/^(mona?|upra)$/i.test(t||'');
const whoText=(n,sh)=>{const t=traineesOf(n),a=assessorsOf(n),nm=sh?short(n):nameOf(n),f=s=>sh?s.split(' ')[0]:s;
  let out=t.length?t.map(s=>f(s)+' (PK)').join(', ')+' · OJTI '+nm:nm;
  if(a.length)out+=(monitoredBy(n).length?' (monitored)':'')+' · '+a.map(s=>f(s)+' (A)').join(', ');return out};
// Names in the sector grid: you underlined in blue, starred people in green
const isMeName=s=>!!S.me&&P.rosterIsMe(s,S.me);
const gridName=n=>{const rp=R&&R.people.find(x=>x.num===n&&!x.vacant);const t=esc(short(n));return rp&&isMeName(rp.name)?'<span class="men">'+t+'</span>':friendNum(n)?'<span class="frn">'+t+'</span>':t};
const sideNames=l=>l.map(s=>isMeName(s)?'<span class="men">'+esc(s.split(' ')[0])+'</span>':esc(s.split(' ')[0])).join(', ');
const whoGrid=n=>{const t=traineesOf(n),a=assessorsOf(n);
  const nm=gridName(n);
  let h=t.length?sideNames(t)+' (PK)<span class="who">OJTI '+nm+'</span>':nm;
  if(a.length)h+='<span class="who">'+(t.length||!monitoredBy(n).length?'':'monitored · ')+sideNames(a)+' (A)</span>';return h};

function rel(){return R?P.nowRel(R,NOW):null}
function numsOf(e){return e.student?[e.student]:e.nums.length||!e.assessor?e.nums:[e.assessor]}
function shiftMin(e){if(!e||!e.shift)return null;let s=P.toMin(e.shift.start),t=P.toMin(e.shift.end);if(s<360)s+=1440;if(t<=s)t+=1440;return [s,t]}
// Who sits on the other seat, half hour by half hour, merged into segments
function segs(b,n){const out=[];for(let t=b.from;t<b.to;t+=30){const sl=R.slots.find(s=>s.t===t);const c=sl&&sl.cells[b.sector];const o=c?c[b.role==='EC'?'PC':'EC'].filter(x=>x!==n):[];const k=o.join(',');const l=out[out.length-1];if(l&&l.k===k)l.to=t+30;else out.push({k,from:t,to:t+30,o})}return out}
function partnerAt(b,n,t){const s=segs(b,n).find(s=>s.from<=t&&t<s.to);return s?s.o:[]}
function whoHTML(b,n){const ss=segs(b,n);const other=b.role==='EC'?'PC':'EC';const nm=o=>o.length?o.map(x=>esc(whoText(x))).join(', '):'<i>nobody</i>';
  if(ss.length===1)return '<span class="who">'+other+': '+nm(ss[0].o)+'</span>';
  return '<span class="who">'+other+':</span>'+ss.map(s=>'<span class="who">&nbsp;&nbsp;'+fmt(s.from)+'–'+fmt(s.to)+' '+nm(s.o)+'</span>').join('')}

function header(title){
  const f=S.fetchedAt?new Date(S.fetchedAt):null;
  return '<div class="top"><h1>'+esc(title)+'</h1><span>'+(S.me?'<a class="btn" href="#" data-act="mepage" aria-label="Who are you">⚙</a> ':'')+'<a class="btn" href="#" data-act="find" aria-label="Find someone">🔍</a> <a class="btn" href="app://files" aria-label="Original PDFs">📄</a> <a class="btn" href="app://refresh">↻</a></span></div>'+
  '<div class="meta">'+(R?'Roster '+R.date.split('-').reverse().join('.')+' · printed '+esc(R.printed):'No roster')+(f?' · fetched '+f.toLocaleTimeString('pl-PL',{hour:'2-digit',minute:'2-digit'}):'')+'</div>'+
  (S.needLogin?'<div class="card login"><b>Sign in to PDSO</b><div class="sub" style="margin:4px 0 10px">PDSO uses your PANSA Microsoft account. You’ll see Microsoft’s own sign-in page – sign in as usual and the app comes back by itself. Tip: answer “Yes” to “Stay signed in?” so the app can renew the session on its own. The app never sees or stores your password.</div><a class="btn" style="background:var(--acc);color:#fff;width:100%;text-align:center" href="app://login">Sign in with Microsoft</a></div>':'')+
  (S.errors||[]).map(e=>'<div class="warn">'+esc(e)+'</div>').join('')+
  (sel!==me&&sel&&tab!=='me'?'<div class="viewing"><span>Viewing '+esc(sel.label)+'</span>'+(frOn&&sel.q?'<a href="#" data-act="friend" data-k="'+esc(qkey(sel.q))+'" style="color:#fff;background:rgba(255,255,255,.22);border-radius:8px;padding:3px 9px;text-decoration:none">'+(isFriend(sel.q)?'★ Starred':'☆ Star')+'</a>':'')+'<a href="#" data-act="back">Back</a></div>':'')
}
function blockLabel(b){return '<span class="sec">'+b.sector+'</span><span class="role">'+b.role+'</span>'}
const offWord=k=>k==='free'?'free':'break';
function diag(open){return (S.log&&S.log.length?'<details '+(open?'open':'')+' style="margin-top:14px"><summary class="sub">Log</summary><div class="card" style="font:12px ui-monospace,Menlo,monospace;white-space:pre-wrap">'+S.log.map(esc).join('\\n')+'</div></details>':'')}
// "today" in the app = the working day, 5:00–5:00
const TODAY=()=>P.workDay(NOW);
function fmtDate(iso){const d=new Date(iso+'T12:00:00');return DOW[d.getDay()]+' '+d.getDate()+' '+MON[d.getMonth()]}

// ---------- WHO ARE YOU
function mePage(){
  let h=header(S.me?'Who are you?':'Welcome');
  if(!Q.persons.length)return h+'<div class="card sub">'+(S.needLogin?'Sign in above, then pick your name here.':'Getting the schedule… your name list appears here in a moment.')+'</div>'+diag(!S.needLogin);
  h+='<div class="sub" style="margin:0 4px 10px">'+(S.me?'You are <b>'+esc(S.me.surname+' '+S.me.first)+'</b>. Pick another name to switch – the widget and calendar sync follow. <a href="#" data-act="tab" data-t="today">Cancel</a>':'Pick your name. The app, the widget and the calendar sync use it. You can change it later with ⚙.')+'</div>';
  if(S.me)h+='<div class="card" style="margin-bottom:12px"><div class="row" data-act="offtoggle"><span style="flex:1"><b>Off together</b><span class="who">A tab that finds days when everyone you pick is off</span></span><span class="sub" style="color:var('+(offOn?'--acc':'--mut')+');font-weight:600">'+(offOn?'On':'Off')+'</span></div>'+
    '<div class="row" data-act="frtoggle"><span style="flex:1"><b>Starred people</b><span class="who">Star people (☆ on their schedule) to see them underlined in green</span></span><span class="sub" style="color:var('+(frOn?'--fr':'--mut')+');font-weight:600">'+(frOn?'On':'Off')+'</span></div>'+
    '<a class="row" href="app://updates" style="color:inherit;text-decoration:none"><span style="flex:1"><b>Updates</b><span class="who">Version '+esc(S.version||'?')+' · '+(S.updError?'last check failed':'installs new versions by itself')+'</span></span><span class="sub">›</span></a></div>';
  h+='<input id="q" data-search="me" placeholder="Your surname" value="'+esc(qText)+'" autocomplete="off" autocapitalize="characters"><div id="res"></div>';
  return h;
}
function meResults(el){
  const n=norm(qText);
  const list=Q.persons.filter(p=>!n||norm(qname(p)).includes(n)).sort((a,b)=>qname(a).localeCompare(qname(b),'pl'));
  el.innerHTML='<div class="card" style="margin-top:10px">'+(list.length?list.slice(0,80).map(p=>'<div class="row" data-act="setme" data-s="'+esc(p.surname)+'" data-f="'+esc(p.first)+'"><span style="flex:1"><b>'+esc(qname(p))+'</b>'+(p.st?'<span class="who">'+esc(p.st)+'</span>':'')+'</span><span class="sub">›</span></div>').join(''):'<div class="sub">No match.</div>')+'</div>';
}

// ---------- FIND SOMEONE: search everyone (daily roster + schedule) by name or position number
function findPage(){
  let h=header('Find someone');
  h+='<input id="q" data-search="find" placeholder="Surname or position number" value="'+esc(qText)+'" autocomplete="off" autocapitalize="characters"><div id="res"></div>';
  return h+'<div class="meta">Tap a name to see their day: positions, who they sit with and when'+(R?'':' (no daily roster loaded – schedule only)')+'</div>';
}
function findResults(el){
  const raw=qText.trim(),n=norm(raw);if(!n){el.innerHTML='';return}
  const num=/^(\\d{1,3}|tm\\d+)$/i.test(raw)?raw.toLowerCase():null, iso=TODAY();
  const rp=e=>R?R.people.find(p=>!p.vacant&&norm(p.name)===norm(e.label)):null;
  const hits=all.map((e,i)=>({e,i,r:rp(e)})).filter(({e})=>num?(e.nums.includes(num)||e.student===num||e.assessor===num):norm(e.label).includes(n));
  hits.sort((a,b)=>(!!b.r-!!a.r)||a.e.label.localeCompare(b.e.label,'pl'));
  el.innerHTML='<div class="card" style="margin-top:10px">'+(hits.length?hits.slice(0,60).map(({e,i,r})=>{
    const k=e.q?P.personDay(e.q,iso):null;
    const today=r?(r.shift?r.shift.start+'–'+r.shift.end:'on the roster')+(e.nums.length?' · '+e.nums.map(numLabel).join(', '):'')+(r.tm&&!e.nums.some(isTMnum)?' · TM':r.student?' · PK':r.assessor?' · (A)':'')
      :k&&k.type==='shift'?'schedule: '+fmt(k.start)+'–'+fmt(k.end):k&&k.type==='free'?'off today':k&&k.type==='leave'?'on leave':k&&k.type==='nonop'?'not operational ('+k.why+')':'';
    return '<div class="row" data-act="lookat" data-i="'+i+'"><span style="flex:1"><b'+(e.q&&isFriend(e.q)?' class="frn"':'')+'>'+esc(e.label)+'</b>'+
      '<span class="who">'+esc([e.q&&e.q.st,today].filter(Boolean).join(' · '))+'</span></span><span class="sub">›</span></div>'}).join('')
    :'<div class="sub">No match.</div>')+'</div>';
}

// ---------- TODAY
// Rows for the day: on position, or "Off position" (required break and/or free DYSP time merged)
function dayRows(blocks,sm){
  const rows=[];
  const addOff=(kind,from,to)=>{if(to<=from)return;const l=rows[rows.length-1];
    if(l&&l.off&&l.to===from){l.to=to;const lp=l.parts[l.parts.length-1];if(lp.kind===kind)lp.to=to;else l.parts.push({kind,from,to})}
    else rows.push({off:true,from,to,parts:[{kind,from,to}]})};
  let prev=sm?sm[0]:null;
  for(const b of blocks){
    if(prev!=null&&b.from>prev)addOff('break',prev,b.from);
    if(b.free)addOff('free',b.from,b.to);else rows.push({from:b.from,to:b.to,b});
    prev=prev==null?b.to:Math.max(prev,b.to);
  }
  if(sm&&prev!=null&&prev<sm[1])addOff('break',prev,sm[1]);
  return rows;
}
function today(){
  const e=sel;let h=header(e?e.label.split(' ')[0]:'Today');
  if(!e)return h+diag(true)+'<div class="card">Your name was not found in the files. <a href="#" data-act="mepage">Pick it again</a>.</div>';
  const isToday=R&&R.date===TODAY();
  if(R&&!isToday)h+=R.date===S.todayDate&&R.date===P.addDays(TODAY(),-1)?'<div class="meta" style="margin:0 2px 8px">Today’s roster isn’t out yet – showing '+R.date.split('-').reverse().join('.')+' until PDSO switches</div>':'<div class="warn">This roster is for '+R.date.split('-').reverse().join('.')+', not today.</div>';
  const nums=numsOf(e);
  if(!R||!nums.length){
    // Not on the grid today (day off, leave, TM, no roster yet): show who works and the open sectors instead
    const k=e.q?P.personDay(e.q,TODAY()):null;
    if(R&&e.tm&&e.shift)h+='<div class="card"><div class="sub">Today · '+esc(e.shift.start+'–'+e.shift.end)+'</div><div class="big">TM</div><div class="sub">no sector assignments in the grid</div></div>';
    else{
      const what=!k?'Not on today’s roster':k.type==='free'?'Day off':k.type==='leave'?'On leave':k.type==='nonop'?'Not operational':k.type==='shift'?'Not on today’s roster':'Not on today’s roster';
      const sub=k&&k.type==='nonop'?k.why+(k.start!=null?' · '+fmt(k.start)+'–'+fmt(k.end):''):k&&k.type==='shift'?'the schedule says '+fmt(k.start)+'–'+fmt(k.end):!R?'no daily roster loaded yet':'';
      h+='<div class="card"><div class="sub">Today</div><div class="big">'+esc(what)+'</div>'+(sub?'<div class="sub">'+esc(sub)+'</div>':'')+'</div>';
    }
    h+=sectorsNow();
    h+=R?rosterList(true):scheduleToday();
    h+=nextShiftCard(e,'Coming up',true);
    return h+diag()}
  const r=rel(), st=status(R,nums,r), sm=shiftMin(e);
  const rows=dayRows(st.blocks,sm);
  const sh=e.shift?e.shift.start+'–'+e.shift.end:'';
  const cur=rows.find(x=>x.from<=r&&r<x.to);
  const nxt=rows.find(x=>!x.off&&x.from>=(cur?cur.to:r));
  let big,sub='';
  if(cur&&!cur.off){big=cur.b.sector+' '+cur.b.role;sub='until '+fmt(cur.to);const pr=partnerAt(cur.b,nums[0],r);if(pr.length)sub+=' · with '+pr.map(x=>whoText(x,true)).join(', ')}
  else if(cur){const part=cur.parts.find(p=>p.from<=r&&r<p.to)||cur.parts[0];big='Off position';sub=(part.kind==='free'?'free (DYSP)':'break')+' until '+fmt(part.to)}
  else if(sm&&r<sm[0]){big='Starts '+fmt(sm[0]);sub='shift '+sh}
  else if(sm&&r>=sm[1]){big='Shift done';sub=sh}
  else {big='Off position';sub='no assignment right now'}
  const nx=nxt?'<div class="sub" style="margin-top:6px">Next: <b>'+nxt.b.sector+' '+nxt.b.role+'</b> at '+fmt(nxt.from)+'</div>':'';
  const asA=e.assessor&&!e.nums.length;   // sitting in the trainee column as an assessor
  const studs=e.student||asA?[]:nums.flatMap(traineesOf), mons=e.student||asA?[]:nums.flatMap(monitoredBy);
  const line=[e.student?'Trainee · OJTI #'+e.student+' '+nameOf(e.student):'',asA?(/^upr/i.test(e.tag||'')?'(A) · with ':'Assessor · monitoring ')+nameOf(e.assessor):'',!e.student&&!asA&&nums.length?nums.map(numLabel).join(', '):'',sh].filter(Boolean).join(' · ');
  h+='<div class="card"><div class="sub">'+esc(line)+'</div><div class="big">'+esc(big)+'</div><div class="sub">'+esc(sub)+'</div>'+nx+(studs.length?'<div class="sub" style="margin-top:6px">Instructing <b>'+esc(studs.join(', '))+'</b> (PK)</div>':'')+(mons.length?'<div class="sub" style="margin-top:6px">Monitored by <b>'+esc(mons.join(', '))+'</b> (A)</div>':'')+'</div>';
  h+='<h2>Today</h2><div class="card">';
  for(const x of rows){
    const cls=x.to<=r?'past':(x.from<=r&&r<x.to?'cur':'');
    let body;
    if(x.off)body='<span class="off">Off position</span>'+(x.parts.length===1?'<span class="who">'+(x.parts[0].kind==='free'?'free (DYSP)':'break')+'</span>':x.parts.map(p=>'<span class="who">'+offWord(p.kind)+' '+fmt(p.from)+'–'+fmt(p.to)+'</span>').join(''));
    else body=blockLabel(x.b)+whoHTML(x.b,nums[0]);
    h+='<div class="row '+cls+'"><span class="t">'+fmt(x.from)+'–'+fmt(x.to)+'</span><span>'+body+'</span></div>';
  }
  if(!rows.length)h+='<div class="sub">No assignments found for today.</div>';
  h+='</div>';
  h+=sectorsNow();
  h+=rosterList();
  h+=nextShiftCard(e,'Coming up',true);
  return h+diag();
}
// Everyone on today's roster, by shift – with (TM) and (PK) tags
function rosterList(open){
  if(!R)return'';
  const ppl=R.people.filter(p=>!p.vacant);if(!ppl.length)return'';
  const groups=new Map();
  for(const p of ppl){const k=p.shift?p.shift.start+'–'+p.shift.end:'?';if(!groups.has(k))groups.set(k,{k,s:p.shift?P.toMin(p.shift.start):1e9,e:p.shift?P.toMin(p.shift.end):1e9,list:[]});groups.get(k).list.push(p)}
  const rs=s=>s<360?s+1440:s;
  const gs=[...groups.values()].sort((a,b)=>rs(a.s)-rs(b.s));
  const r=rel(),onNow=g=>{if(g.s>=1e9||r==null)return false;const a=rs(g.s);let b=rs(g.e);if(b<=a)b+=1440;return a<=r&&r<b};
  let h=open?'<h2>Working today ('+ppl.length+')</h2><div class="card">':'<details style="margin-top:14px"><summary class="sub">Everyone on the roster ('+ppl.length+')</summary><div class="card" style="margin-top:8px">';
  for(const g of gs){
    h+='<div class="row"><span class="t"><b style="color:var(--fg)">'+esc(g.k)+'</b><br><span class="sub">'+g.list.length+(onNow(g)?' · <span style="color:var(--ok);font-weight:600">now</span>':'')+'</span></span><span>'+g.list.map(p=>{
      const e=idx.get(norm(p.name));const tag=p.tm?' (TM)':p.student?' (PK)':p.assessor||isAtag(p.tag)?' (A)':p.num&&monitoredBy(p.num).length?' (monitored)':'';
      const link=e&&e.q?' data-act="view" data-k="'+esc(qkey(e.q))+'"':'';
      return '<span class="pill'+(e&&e.q&&e.q===meQ?' me':e&&e.q&&isFriend(e.q)?' fr':'')+'"'+link+'>'+esc(p.name)+(tag?' <span class="sub">'+tag+'</span>':'')+'</span>'}).join('')+'</span></div>';
  }
  return h+(open?'</div>':'</div></details>');
}
// Today from the quarterly schedule, when there's no daily roster
function scheduleToday(){
  const iso=TODAY(),by={};
  for(const p of Q.persons){const k=P.personDay(p,iso);if(k.type==='shift')(by[k.start]||=[]).push([p,k])}
  const ss=Object.keys(by).map(Number).sort((a,b)=>a-b);if(!ss.length)return'';
  return '<h2>Working today (schedule)</h2><div class="card">'+ss.map(s=>'<div class="row"><span class="t"><b style="color:var(--fg)">'+fmt(s)+'</b>–'+fmt(by[s][0][1].end)+'<br><span class="sub">'+by[s].length+'</span></span><span>'+
    by[s].sort((a,b)=>qname(a[0]).localeCompare(qname(b[0]),'pl')).map(([p])=>'<span class="pill'+(p===meQ?' me':isFriend(p)?' fr':'')+'" data-act="view" data-k="'+esc(qkey(p))+'">'+esc(nm2(p))+'</span>').join('')+'</span></div>').join('')+'</div>';
}
// "All sectors" uses the roster whose grid is running now: after a new roster comes out, the previous one's
// night shift still runs until 6:00, so its grid stays until then.
let sectFor=null;
// "N" on a new roster's first half hour: whoever had that seat at the end of the previous day's roster (night shift until 6:30)
function nightName(sec,role){
  const nb=S.nightBefore&&S.nightBefore[R.date],c=nb&&nb.cells[sec],nums=c?c[role].filter(n=>n!=='N'):[];
  if(!nums.length)return '<span class="sub">night shift</span>';
  return nums.map(n=>{const p=nb.people.find(x=>x.num===n);const nm=p?p.name.split(' ')[0]:'#'+n;
    return (p&&isMeName(p.name)?'<span class="men">'+esc(nm)+'</span>':esc(nm))+' <span class="sub">(N)</span>'}).join(', ');
}
const gridRoster=()=>S.rosterNow&&P.covers(S.rosterNow,NOW)?S.rosterNow:R;
function sectorsNow(){
  const RS=gridRoster();if(!RS)return'';
  const key=RS.date+'|'+RS.printed;if(sectFor!==key){sectFor=key;sectT=null;sectManual=false}
  const keep=R;R=RS;
  try{
  const times=R.slots.filter(s=>Object.keys(s.cells).length).map(s=>s.t);
  const r=rel();if(sectT==null)sectT=times.filter(t=>t<=r).pop()??times[0];
  const s=R.slots.find(x=>x.t===sectT);if(!s)return'';
  let h='<h2>All sectors</h2><div class="card"><div class="top"><a class="btn" href="#" data-act="step" data-n="-1">‹</a><b>'+fmt(sectT)+'–'+fmt(sectT+30)+(s.mapa?' · '+esc(s.mapa):'')+'</b><a class="btn" href="#" data-act="step" data-n="1">›</a></div><div class="grid2"><div></div><div class="sub">EC</div><div class="sub">PC</div>';
  const cellWho=(sec,role)=>n=>n==='N'?nightName(sec,role):whoGrid(n);
  for(const sec of R.sectors){const c=s.cells[sec];if(!c)continue;h+='<div class="sec">'+sec+'</div><div>'+c.EC.map(cellWho(sec,'EC')).join(', ')+'</div><div>'+c.PC.map(cellWho(sec,'PC')).join(', ')+'</div>'}
  h+='</div>'+(s.dysp.length?'<div class="sub" style="margin-top:8px">Free (DYSP): '+s.dysp.map(gridName).join(', ')+'</div>':'')+'</div>';
      if(RS!==keep)h+='<div class="meta" style="margin:-6px 2px 10px">Still the '+RS.date.split('-').reverse().join('.')+' roster – its night shift runs until 6:00</div>';
    else if(!P.covers(RS,NOW)&&rel()>0&&R.slots.length&&rel()>=R.slots[R.slots.length-1].t+30)h+='<div class="meta" style="margin:-6px 2px 10px">This roster ended at 6:00 – the new one isn’t out yet</div>';
    return h;
  }finally{R=keep}
}
function stepT(d){sectManual=true;const times=gridRoster().slots.filter(s=>Object.keys(s.cells).length).map(s=>s.t);const i=times.indexOf(sectT)+d;if(i>=0&&i<times.length)sectT=times[i]}

function dayText(s){ // one schedule day for lists
  if(s.type==='shift')return '<b>'+fmt(s.start)+'–'+fmt(s.end)+'</b>';
  if(s.type==='nonop')return '<b>'+(s.start!=null?fmt(s.start)+'–'+fmt(s.end)+' ':'')+esc(s.why)+'</b> <span class="sub">not operational</span>';
  return '<b>'+esc(s.code||s.why)+'</b>';
}
function nextShiftCard(e,title,skipToday){
  if(!e.q)return'<div class="card sub">'+esc(title)+' — not found in the quarterly schedule.</div>';
  let list=shiftsOf(e.q,TODAY()).filter(s=>s.type==='shift'||s.type==='nonop'||(s.type==='unknown'&&s.code));
  if(skipToday)list=list.filter(s=>s.date!==TODAY());
  list=list.slice(0,5);
  let h='<h2>'+esc(title)+'</h2><div class="card">';
  if(!list.length)h+='<div class="sub">No upcoming shifts in the loaded schedule.</div>';
  for(const s of list)h+='<div class="row"><span class="t">'+fmtDate(s.date)+'</span><span>'+dayText(s)+(s.type==='shift'?' <span class="sub">'+esc(s.code)+'</span>':'')+(s.tags.length?'<span class="who">'+s.tags.map(esc).join(' ')+'</span>':'')+'</span></div>';
  return h+'</div>';
}

// ---------- calendar grid (Schedule and Swap)
const monthSeg=(months,cur,act)=>'<div class="seg">'+months.map(m=>'<button class="'+(m===cur?'on':'')+'" data-act="'+act+'" data-m="'+m+'">'+MON[+m.slice(5)-1]+' '+m.slice(0,4)+'</button>').join('')+'</div>';
function calGrid(q,ym,tapOf){
  const [y,mo]=ym.split('-').map(Number);const first=new Date(y,mo-1,1);const nd=new Date(y,mo,0).getDate();
  const days=q.months[ym]||{};const todayIso=TODAY();let work=0,leave=0;
  let h='<div class="cal">'+['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d=>'<div class="h">'+d+'</div>').join('');
  for(let i=0;i<(first.getDay()+6)%7;i++)h+='<div class="e"></div>';
  for(let d=1;d<=nd;d++){const c=days[d]||{};const k=P.classifyDay(c);const iso=ym+'-'+String(d).padStart(2,'0');
    let v='';
    if(k.type==='shift'){v='<span class="s">'+fmt(k.start)+'</span>';work++}
    else if(k.type==='nonop'){v='<span class="n">'+(k.start!=null?fmt(k.start):esc(k.why))+'</span>';if(k.start!=null)work++}
    else if(k.type==='leave'){v='<span class="o">leave</span>';leave++}
    else if(k.type==='unknown'&&c.code)v='<span>'+esc(c.code)+'</span>';
    const t=tapOf(iso,k);
    h+='<div class="'+(iso===todayIso?'today ':'')+(t?t.cls||'':'dim')+'"'+(t?' data-act="'+t.act+'" data-d="'+iso+'"':'')+'><b>'+d+'</b>'+v+(c.tags?'<span class="tag">'+c.tags.map(esc).join(' ')+'</span>':'')+'</div>'}
  return {html:h+'</div>',work,leave};
}

// ---------- SCHEDULE
function cal(){
  const e=sel;
  if(calDay)return dayRoster(calDay);
  let h=header('Schedule');
  if(!e||!e.q)return h+'<div class="card sub">Not found in the quarterly schedule.</div>';
  const months=Object.keys(e.q.months).sort();const cur=TODAY().slice(0,7);
  if(!calMonth||!months.includes(calMonth))calMonth=months.includes(cur)?cur:months[0];
  h+=monthSeg(months,calMonth,'month');
  const g=calGrid(e.q,calMonth,()=>({act:'calday'}));
  h+=g.html+'<div class="meta" style="margin-top:8px">'+g.work+' shifts'+(g.leave?' · '+g.leave+(g.leave===1?' leave day':' leave days'):'')+' · times are start times; end assumed +7:30 · tap a day to see who works</div>';
  if(e===me)h+='<a class="btn" href="app://sync" style="width:100%;text-align:center;margin-top:6px">'+(S.autoSync?'✓ Synced to iPhone Calendar — sync now':'Add my shifts to iPhone Calendar')+'</a>';
  return h;
}
// Rough roster for one day from the quarterly schedule: who starts and ends when.
const nm2=p=>p.surname+(p.first?' '+p.first[0]+'.':'');
// On the daily roster's own date we know who is TM (tm… instead of a number)
// TM that day: a "+" shift (as Senior KRL / TM) in the schedule, or tm… on that date's daily roster
const isTMon=(p,iso)=>!!iso&&(P.personDay(p,iso).suffix.includes('+')||!!R&&R.date===iso&&all.some(e=>e.tm&&e.q===p));
// Starred people (when switched on): green underline
const isFriend=p=>!!(frOn&&p&&friends&&friends.includes(qkey(p)));
const friendNum=n=>{if(!frOn||!R)return false;const rp=R.people.find(x=>x.num===n&&!x.vacant);const e=rp&&idx.get(norm(rp.name));return !!(e&&isFriend(e.q))};
const inGrp=p=>calFromOff&&!!grp&&grp.includes(qkey(p));
function personLink(p,extra){return '<span class="pill'+(inGrp(p)?' grp':p===meQ?' me':isFriend(p)?' fr':'')+(!P.canSwapOn(p,calDay)?' mutp':'')+'" data-act="view" data-k="'+esc(qkey(p))+'">'+esc(nm2(p))+(isTMon(p,calDay)?' (TM)':'')+(extra?' <span class="sub">'+esc(extra)+'</span>':'')+'</span>'}
function dayRoster(iso){
  const dates=P.loadedDates(Q),i=dates.indexOf(iso);
  let h=header(fmtDate(iso))+'<div class="top" style="margin:0 2px 8px"><a href="#" data-act="calback">'+(calFromOff?'‹ Off together':'‹ Schedule')+'</a><span><a class="btn" href="#" data-act="cday" data-n="-1"'+(i>0?'':' style="visibility:hidden"')+'>‹</a> <a class="btn" href="#" data-act="cday" data-n="1"'+(i<dates.length-1?'':' style="visibility:hidden"')+'>›</a></span></div>';
  const shifts={},nonop=[],leave=[];let free=0;
  for(const p of Q.persons){const k=P.personDay(p,iso);
    if(k.type==='shift')(shifts[k.start]||=[]).push(p);
    else if(k.type==='nonop')nonop.push([p,k]);
    else if(k.type==='leave')leave.push(p);
    else if(k.type==='free')free++;}
  const byName=(a,b)=>qname(a).localeCompare(qname(b),'pl');
  if(calFromOff){
    const st=k=>k.type==='shift'?fmt(k.start)+'–'+fmt(k.end):k.type==='nonop'?(k.start!=null?fmt(k.start)+' ':'')+k.why+' (not operational)':k.type==='leave'?'leave':k.type==='free'?'off':k.type==='none'?'no schedule':esc(k.why||'?');
    h+='<h2>Your group</h2><div class="card">'+grpList().map(p=>{const k=P.personDay(p,iso);return '<div class="row"><span style="flex:1">'+personLink(p)+'</span><b style="color:'+(k.type==='shift'||k.type==='nonop'?'var(--grp)':'var(--mut)')+'">'+esc(st(k))+'</b></div>'}).join('')+'</div><h2>Everyone</h2>';
  }
  const starts=Object.keys(shifts).map(Number).sort((a,b)=>a-b);
  h+='<div class="card">';
  if(!starts.length)h+='<div class="sub">Nobody on an operational shift this day in the schedule.</div>';
  for(const s of starts)h+='<div class="row"><span class="t"><b style="color:var(--fg)">'+fmt(s)+'</b>–'+fmt(s+450)+'<br><span class="sub">'+shifts[s].length+(shifts[s].length===1?' person':' people')+'</span></span><span>'+shifts[s].sort(byName).map(p=>personLink(p)).join('')+'</span></div>';
  h+='</div>';
  if(nonop.length)h+='<h2>Not operational</h2><div class="card">'+nonop.sort((a,b)=>byName(a[0],b[0])).map(([p,k])=>personLink(p,(k.start!=null?fmt(k.start)+' ':'')+k.why)).join('')+'</div>';
  if(leave.length)h+='<h2>Leave</h2><div class="card">'+leave.sort(byName).map(p=>personLink(p)).join('')+'</div>';
  return h+'<div class="meta">'+free+' off'+(calFromOff?' · orange = your group':'')+' · grey = can’t swap (page 7 or PK) · tap a name for their schedule</div>';
}

// ---------- SWAP: your schedule → tap a shift → pick another hour or another day → who can do it
// a shift that has already started can't be swapped any more
const notStarted=(iso,start)=>{const t=TODAY();return iso>t||(iso===t&&start>P.minsInto(t,NOW))};
const swappable=(iso,k)=>k.type==='shift'&&notStarted(iso,k.start)&&P.canSwapOn(meQ,iso);
function swapTab(){
  let h=header('Swap');
  if(!meQ)return h+'<div class="card sub">You were not found in the quarterly schedule.</div>';
  if(swapDay)return h+swapDayView();
  const months=Object.keys(meQ.months).sort().filter(m=>m>=TODAY().slice(0,7));
  if(!months.length)return h+'<div class="card sub">No upcoming months in the loaded schedule.</div>';
  if(!swapMonth||!months.includes(swapMonth))swapMonth=months[0];
  h+=monthSeg(months,swapMonth,'smonth');
  h+=calGrid(meQ,swapMonth,(iso,k)=>swappable(iso,k)?{act:'swapday',cls:'tap'}:null).html;
  const note=!P.canSwapOn(meQ,swapMonth+'-01')?'You’re on page 7 or marked PK this month, so the app treats you as unable to swap.':'Tap one of your shifts (blue line) to change it.';
  return h+'<div class="meta" style="margin-top:8px">'+note+'</div>';
}
function swapDayView(){
  const t=TODAY(), A=swapDay;
  let h='<div style="margin:0 2px 8px"><a href="#" data-act="sback">‹ Your schedule</a></div>';
  const r=P.swapsForDay(Q,meQ,A,t);
  if(r.error)return h+'<div class="card"><b>'+fmtDate(A)+'</b><div class="sub">Can’t swap: '+esc(r.error)+'</div></div>';
  r.days=r.days.map(x=>({...x,back:x.back.filter(b=>notStarted(b.date,b.day.start))})).filter(x=>x.back.length);
  h+='<div class="card"><div class="sub">You work</div><div class="big">'+fmtDate(A)+'</div><div class="sub">'+fmt(r.mine.start)+'–'+fmt(r.mine.end)+' ('+esc(r.mine.code)+')</div></div>';
  // options
  const byHour={};for(const x of r.times)(byHour[x.day.start]||=[]).push(x);
  const byDate={};for(const x of r.days)for(const b of x.back)(byDate[b.date]||=[]).push({p:x.p,day:b.day});
  const on=(k,v)=>swapPick&&swapPick.k===k&&String(swapPick.v)===String(v)?' on':'';
  h+='<h2>Another hour, same day</h2>';
  const hours=Object.keys(byHour).map(Number).sort((a,b)=>a-b);
  h+=hours.length?'<div class="chips">'+hours.map(s=>'<button class="chip'+on('h',s)+'" data-act="spick" data-k="h" data-v="'+s+'">'+fmt(s)+' <span>· '+byHour[s].length+'</span></button>').join('')+'</div>':'<div class="card sub">Nobody can trade hours with you that day.</div>';
  h+='<h2>Another day instead</h2>';
  const ds=Object.keys(byDate).sort();
  h+=ds.length?'<div class="chips">'+ds.map(d=>'<button class="chip'+on('d',d)+'" data-act="spick" data-k="d" data-v="'+d+'">'+fmtDate(d)+' <span>· '+byDate[d].length+'</span></button>').join('')+'</div>':'<div class="card sub">No other day works for you and someone else.</div>';
  // who, for the chosen option
  if(swapPick){
    const list=swapPick.k==='h'?(byHour[swapPick.v]||[]):(byDate[swapPick.v]||[]);
    if(list.length){
      const lead=swapPick.k==='h'?'You work '+fmt(+swapPick.v)+' instead of '+fmt(r.mine.start)+'; they take your '+fmt(r.mine.start)+'.':'You work '+fmtDate(swapPick.v)+' instead; they take your '+fmtDate(A)+'.';
      h+='<h2>Who can swap</h2><div class="card"><div class="sub">'+lead+'</div>'+list.sort((a,b)=>qname(a.p).localeCompare(qname(b.p),'pl')).map(x=>'<div class="row" data-act="view" data-k="'+esc(qkey(x.p))+'"><span style="flex:1"><b>'+esc(qname(x.p))+'</b><span class="who">'+esc([x.p.st,'their '+fmt(x.day.start)+'–'+fmt(x.day.end)].filter(Boolean).join(' · '))+(x.day.warn?' · <span class="off">⚠ marked “'+esc(x.day.warn)+'” – check</span>':'')+'</span></span><span class="sub">›</span></div>').join('')+'</div>';
    }
  }
  const empty=!hours.length&&!ds.length;
  h+=(empty?'<h2>Why nobody?</h2>':'<details style="margin-top:14px"><summary class="sub">Why are some people missing?</summary>')+whyCard(r)+(empty?'':'</details>');
  return h;
}
function whyCard(r){
  const w=r.why,lines=[];
  const add=(n,txt)=>{if(n)lines.push('<b>'+n+'</b> '+esc(txt))};
  add(w.pages,'on page 7 or trainees (PK)');
  add(w.leave,'on leave');
  add(w.nonop,'at work but not operational (training, del, ref…)');
  add(w.locked,'have a note, a trainee shift (p) or a marked day off that day');
  add(w.instr,'can’t take the other’s shift – instructor (o) and SUP (+) shifts only go to instructors / SUPs');
  add(w.same,'already start at your time');
  add(w.noDay,'free that day, but no day of theirs fits you'+(r.myFree===0?' – you have no free days left this quarter':''));
  add(w.none,'with no schedule for this month');
  for(const [c,n] of Object.entries(w.unknown))add(n,'with an unknown code “'+c+'”');
  const rules=(o,who)=>Object.entries(o).map(([k,n])=>'<div class="who">'+esc(who+': '+k)+' – blocked '+n+'×</div>').join('');
  return '<div class="card">'+(lines.length?lines.map(l=>'<div>'+l+'</div>').join(''):'<div class="sub">Nobody was left out for a simple reason.</div>')+rules(w.you,'For you')+rules(w.them,'For them')+
    '<a class="btn" href="#" data-act="copy" style="margin-top:10px;width:100%;text-align:center">Copy details for Claude</a><div class="meta" style="margin-top:6px">Copies codes and counts only, no names.</div></div>';
}
// Name-free summary for debugging the rules on real data
function debugText(){
  const r=swapDay&&meQ?P.swapsForDay(Q,meQ,swapDay,TODAY()):null;
  const combos={};for(const p of Q.persons)for(const ym of Object.keys(p.months))for(const c of Object.values(p.months[ym])){const k=(c.code||'∅')+' | '+(c.tags||[]).join(' ');combos[k]=(combos[k]||0)+1}
  const top=Object.entries(combos).sort((a,b)=>b[1]-a[1]).slice(0,80).map(([k,n])=>n+'  '+k).join('\\n');
  const mine=meQ?P.loadedDates(Q).filter(d=>d>=TODAY()).slice(0,45).map(d=>{const k=P.personDay(meQ,d);return d+' '+k.type+' '+(k.code||'')+' '+(k.tags||[]).join(' ')+(k.warn?' warn:'+k.warn:'')}).join('\\n'):'';
  const pages={};for(const p of Q.persons)for(const m of Object.keys(p.nonOps||{}))if(p.nonOps[m])pages[m]=(pages[m]||0)+1;
  return ['PDSO swap debug',(S.now||new Date().toISOString()),'months '+Q.months.join(','),'people '+Q.persons.length,'non-op pages per month '+JSON.stringify(pages),
    r?'day '+swapDay+' mine '+JSON.stringify(r.mine)+'\\nwhy '+JSON.stringify(r.why)+'\\ntimes '+r.times.length+' days '+r.days.length+' myFree '+r.myFree:'',
    '--- my days\\n'+mine,'--- code | tags (count)\\n'+top].join('\\n');
}

// ---------- OFF TOGETHER: evenings when everyone is done by the limit hour AND everyone is off the next day
function grpList(){
  if(grp==null)grp=S.group&&S.group.length?S.group.slice():(meQ?[qkey(meQ)]:[]);
  return grp.map(k=>Q.persons.find(p=>qkey(p)===k)).filter(Boolean);
}
function saveGrp(){location.href='app://group?k='+encodeURIComponent(JSON.stringify(grp))}
const offLim=()=>{if(offLimit==null)offLimit=S.offLimit||1080;return offLimit};   // minutes, default 18:00
const isOffDay=k=>k.type==='free'||k.type==='leave';
// x / x4 = non-op work with no set time, pz = work from home: semi-free, doesn't block
const isSemi=k=>k.type==='nonop'&&/^(x\\d*|pzo?(\\/.*)?)$/.test(k.why);
// minute from which this person is free that day: 0 = all day, null = busy / unclear
const freeFrom=k=>isOffDay(k)||isSemi(k)?0:(k.type==='shift'||k.type==='nonop')&&k.end!=null?k.end:null;
function offTab(){
  let h=header('Off together');
  if(!Q.persons.length)return h+'<div class="card sub">No schedule loaded yet.</div>';
  const ps=grpList(),lim=offLim();
  h+='<div class="chips">'+ps.map(p=>'<button class="chip'+(p===meQ?' on':'')+'" data-act="grpdel" data-k="'+esc(qkey(p))+'">'+esc(nm2(p))+' <span>✕</span></button>').join('')+'</div>';
  h+='<input id="q" data-search="grp" placeholder="Add a person (surname)" value="'+esc(qText)+'" autocomplete="off" autocapitalize="characters"><div id="res"></div>';
  h+='<div class="card" style="margin-top:12px"><div class="row" style="align-items:center"><span style="flex:1"><b>Everyone free by</b><span class="who">and everyone off the next day</span></span>'+
    '<a class="btn" href="#" data-act="offlim" data-n="-30">‹</a><b style="min-width:58px;text-align:center;font-size:17px">'+fmt(lim)+'</b><a class="btn" href="#" data-act="offlim" data-n="30">›</a></div></div>';
  if(!ps.length)return h+'<div class="card sub">Add people to see your evenings.</div>';
  const loaded=P.loadedDates(Q),dates=loaded.filter(d=>d>=TODAY()&&loaded.includes(P.addDays(d,1)));
  if(!dates.length)return h+'<div class="card sub">No upcoming days in the loaded schedule.</div>';
  const rows=[];let missing=0;
  for(const d of dates){
    const ks=ps.map(p=>P.personDay(p,d)),nk=ps.map(p=>P.personDay(p,P.addDays(d,1)));
    if(ks.some(k=>k.type==='none')||nk.some(k=>k.type==='none')){missing++;continue}
    if(!nk.every(k=>isOffDay(k)||isSemi(k)))continue;           // the day after: everyone off
    let from=0,last=null,ok=true;
    ks.forEach((k,i)=>{const f=freeFrom(k);if(f==null||f>lim)ok=false;else if(f>from){from=f;last=ps[i]}});
    if(!ok)continue;
    rows.push({d,from,last,leave:ks.some(k=>k.type==='leave'),
      semi:ps.filter((p,i)=>isSemi(ks[i])||isSemi(nk[i]))});
  }
  h+='<div class="meta">'+rows.length+(rows.length===1?' evening':' evenings')+' until '+fmtDate(dates[dates.length-1])+(missing?' · '+missing+' days skipped (someone’s month isn’t loaded)':'')+'</div>';
  if(!rows.length)return h+'<div class="card sub">No evening where everyone is free by '+fmt(lim)+' and off the next day'+(lim<1410?' – try a later hour':'')+'.</div>';
  let ym='';
  for(const r of rows){
    if(r.d.slice(0,7)!==ym){if(ym)h+='</div>';ym=r.d.slice(0,7);h+='<h2>'+MON[+ym.slice(5)-1]+' '+ym.slice(0,4)+'</h2><div class="card">'}
    h+='<div class="row" data-act="goday" data-d="'+r.d+'"><span class="t">'+fmtDate(r.d)+'</span><span style="flex:1"><b>'+(r.from?'Free from '+fmt(r.from):'Everyone off all day')+'</b>'+
      '<span class="who">'+[r.last&&ps.length>1?'last to finish: '+esc(nm2(r.last)):'',r.semi.length?'semi-free (x / home): '+r.semi.map(p=>esc(nm2(p))).join(', '):'',r.leave?'someone on leave':''].filter(Boolean).join(' · ')+'</span></span><span class="sub">›</span></div>';
  }
  return h+'</div><div class="meta">Leave counts as off, x and work from home (pz) as semi-free · tap a day to see who works</div>';
}
function grpResults(el){
  const n=norm(qText);if(!n){el.innerHTML='';return}
  const list=Q.persons.filter(p=>!grp.includes(qkey(p))&&norm(qname(p)).includes(n)).sort((a,b)=>qname(a).localeCompare(qname(b),'pl')).slice(0,30);
  el.innerHTML='<div class="card" style="margin-top:10px">'+(list.length?list.map(p=>'<div class="row" data-act="grpadd" data-k="'+esc(qkey(p))+'"><span style="flex:1"><b>'+esc(qname(p))+'</b>'+(p.st?'<span class="who">'+esc(p.st)+'</span>':'')+'</span><span class="sub">+</span></div>').join(''):'<div class="sub">No match.</div>')+'</div>';
}

// ---------- render & taps
function render(){
  if(offOn==null)offOn=!!S.offTab;
  if(frOn==null){frOn=!!S.friendsOn;friends=(S.friends||[]).slice()}
  if(tab==='off'&&!offOn)tab='today';
  const page=!S.me||tab==='me'?'me':tab;
  const nav=document.querySelector('.tabs');nav.classList.toggle('hide',!S.me);
  nav.querySelector('[data-t="off"]').style.display=offOn?'':'none';
  nav.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.t===page));
  document.getElementById('app').innerHTML=page==='me'?mePage():page==='today'?today():page==='cal'?cal():page==='off'?offTab():page==='find'?findPage():swapTab();
  const q=document.getElementById('q');
  if(q){const res=document.getElementById('res');const run=()=>q.dataset.search==='grp'?grpResults(res):q.dataset.search==='find'?findResults(res):meResults(res);q.oninput=()=>{qText=q.value;run()};run()}
  window.__ok=1;
}
document.addEventListener('click',ev=>{
  const t=ev.target.closest('[data-act]');if(!t)return;ev.preventDefault();const d=t.dataset;
  const top=()=>window.scrollTo(0,0);
  switch(d.act){
    case 'tab':if(tab===d.t||calFromOff){calDay=null;swapDay=null;swapPick=null}calFromOff=false;tab=d.t;qText='';top();break;
    case 'back':sel=me;sectT=null;sectManual=false;calDay=null;break;
    case 'step':stepT(+d.n);break;
    case 'month':calMonth=d.m;break;
    case 'calday':calDay=d.d;calFromOff=false;top();break;
    case 'calback':calDay=null;if(calFromOff){calFromOff=false;tab='off'}break;
    case 'goday':tab='cal';calDay=d.d;calFromOff=true;top();break;
    case 'grpadd':grpList();if(!grp.includes(d.k))grp.push(d.k);qText='';saveGrp();break;
    case 'grpdel':grpList();grp=grp.filter(k=>k!==d.k);saveGrp();break;
    case 'offlim':offLimit=Math.min(1410,Math.max(600,offLim()+(+d.n)));location.href='app://offlimit?m='+offLimit;break;
    case 'offtoggle':offOn=!offOn;location.href='app://offtab?on='+(offOn?1:0);break;
    case 'frtoggle':frOn=!frOn;location.href='app://friendson?on='+(frOn?1:0);break;
    case 'friend':friends=friends.includes(d.k)?friends.filter(k=>k!==d.k):friends.concat(d.k);location.href='app://friends?k='+encodeURIComponent(JSON.stringify(friends));break;
    case 'cday':{const ds=P.loadedDates(Q),i=ds.indexOf(calDay)+(+d.n);if(i>=0&&i<ds.length)calDay=ds[i];break}
    case 'smonth':swapMonth=d.m;break;
    case 'swapday':swapDay=d.d;swapPick=null;top();break;
    case 'sback':swapDay=null;swapPick=null;break;
    case 'spick':swapPick=swapPick&&swapPick.k===d.k&&swapPick.v===d.v?null:{k:d.k,v:d.v};break;
    case 'view':{const e=entryOfQ(d.k);if(e){sel=e;sectT=null;calMonth=calDay?calDay.slice(0,7):null;calDay=null;tab='cal';top()}break}
    case 'mepage':tab='me';qText='';break;
    case 'find':tab='find';qText='';top();break;
    case 'lookat':{const e=all[+d.i];if(e){sel=e;sectT=null;sectManual=false;calDay=null;tab='today';qText='';top()}break}
    case 'copy':window.__debug=debugText();location.href='app://copy';return;
    case 'setme':tab='today';qText='';setStatus('Switching…');location.href='app://setme?s='+encodeURIComponent(d.s)+'&f='+encodeURIComponent(d.f);return;
  }
  render();
});
// New data from the app, without reloading the page
window.__load=function(newS){init(newS);render();setStatus('');return 1};
// back from the background: move the clock on and redraw (unless you're typing in a search box)
window.__wake=function(){NOW=new Date();const a=document.activeElement;if(!a||a.tagName!=='INPUT')render();return 1};
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&window.__ok===1)window.__wake()});
try{init(S);render();setStatus('')}catch(err){setStatus('App error: '+err.message)}
</script></body></html>`;
}

// ===================================================================== Scriptable glue
const QN = Math.floor(new Date().getMonth() / 3) + 1;
const QUARTERS = [QN, (QN % 4) + 1].map(n => ['q' + n, `${BASE}/grafik/grafik_acc_gat_Q${n}.pdf`]);
const fm = FileManager.local();
const DIR = fm.joinPath(fm.documentsDirectory(), 'pdso-grafik');
if (!fm.fileExists(DIR)) fm.createDirectory(DIR, true);
const F = (n) => fm.joinPath(DIR, n);
const readJSON = (n, d) => { try { return fm.fileExists(F(n)) ? JSON.parse(fm.readString(F(n))) : d; } catch (e) { return d; } };
const writeJSON = (n, v) => fm.writeString(F(n), JSON.stringify(v));
const P = PDSOParser();
const PARSER_SRC = PDSOParser.toString();
let settings = readJSON('settings.json', { autoSync: false, lastSyncHash: '' });

async function lib(name) {
  const p = F(name);
  if (!fm.fileExists(p)) fm.writeString(p, await new Request(PDFJS_CDN + name).loadString());
  return fm.readString(p);
}
const withTimeout = (pr, ms, what) => Promise.race([pr, new Promise((_, rej) => Timer.schedule(ms, false, () => rej(new Error(what + ' timed out'))))]);

// ------------------------------------------------------------------ cleanup: earlier version stored a password – remove it
try { for (const k of ['pdso-grafik.login', 'pdso-grafik.password']) if (Keychain.contains(k)) Keychain.remove(k); } catch (e) {}

// ------------------------------------------------------------------ PDSO access through a browser view (Microsoft sign-in)
const MS_HOST = 'login.microsoftonline.com';
const sleep = (ms) => new Promise(r => Timer.schedule(ms, false, r));
const LIST_ALL = () => [['roster', ROSTER_URL], ['tomorrow', TOMORROW_URL], ...QUARTERS];
const isRosterKey = (k) => k === 'roster' || k === 'tomorrow';

async function hrefOf(view) { try { return String(await withTimeout(view.evaluateJavaScript('location.href'), 4000, 'href')); } catch (e) { return ''; } }

// Run inside a page on the PDSO address: download the PDFs with the page's own session.
// redirect:'manual' → a redirect to Microsoft shows up as "login needed" instead of a network error.
const FETCH_JS = (list) => `(async()=>{const out={};
for(const [k,u] of ${JSON.stringify(list)}){try{
 const r=await fetch(u,{credentials:'include',cache:'no-store',redirect:'manual'});
 if(r.type==='opaqueredirect'||(r.status>=300&&r.status<400)){out[k]={login:true,status:r.status};continue}
 const b=new Uint8Array(await r.arrayBuffer());
 const pdf=b.length>4&&b[0]==37&&b[1]==80&&b[2]==68&&b[3]==70;
 if(!pdf){out[k]={pdf:false,status:r.status,login:r.status===401||r.status===403||/login\\.microsoftonline|<form/i.test(new TextDecoder().decode(b.slice(0,20000)))};continue}
 let s='';for(let i=0;i<b.length;i+=32768)s+=String.fromCharCode.apply(null,b.subarray(i,i+32768));
 out[k]={pdf:true,status:r.status,b64:btoa(s)};
}catch(e){out[k]={error:String(e&&e.message||e),login:true}}}
completion(JSON.stringify(out))})();0`;

// Open a PDSO page in `view` and download from it. Returns {status:'ok'|'login'|'error', files, where}
async function pdsoDownload(view, log, list) {
  await withTimeout(view.loadURL(BASE + '/'), 25000, 'Opening PDSO');
  let href = await hrefOf(view);
  if (!href.startsWith(BASE)) {
    // Not signed in to PDSO. If Microsoft remembers you, it sends you straight back – give it a moment.
    log('PDSO sent us to sign in (' + (href.split('/')[2] || '?') + ') – trying automatic sign-in…');
    try { await withTimeout(view.loadURL(ROSTER_URL), 25000, 'Sign-in'); } catch (e) {}
    for (let i = 0; i < 6; i++) { href = await hrefOf(view); if (href.startsWith(BASE) || href === '') break; await sleep(1000); }
    // Whatever page we ended on, check PDSO again: if the silent sign-in worked, it now stays on PDSO.
    await withTimeout(view.loadURL(BASE + '/'), 25000, 'Opening PDSO');
    href = await hrefOf(view);
    if (!href.startsWith(BASE)) { log('Needs Microsoft sign-in.'); return { status: 'login', files: {} }; }
    log('Signed in automatically.');
  }
  log('Downloading from PDSO…');
  const files = JSON.parse(await withTimeout(view.evaluateJavaScript(FETCH_JS(list), true), 90000, 'Download'));
  const r = files.roster || {};
  if (!r.pdf) { log(`Roster: ${r.login ? 'PDSO wants a sign-in' : 'no PDF'} (${r.status || r.error || '?'})`); return { status: r.login ? 'login' : 'error', files }; }
  for (const [k] of list.slice(1)) log(`${k.toUpperCase()}: ${files[k] && files[k].pdf ? 'ok' : 'not available'}`);
  return { status: 'ok', files };
}

async function update(state, log, view, list) {
  list = list || LIST_ALL();
  const dl = await pdsoDownload(view, log, list);
  if (dl.status !== 'ok') return dl.status;
  // Keep the original PDFs so they can be opened from the app (📄)
  for (const [k, f] of Object.entries(dl.files)) if (f && f.pdf && f.b64) { try { fm.write(F(k + '.pdf'), Data.fromBase64String(f.b64)); } catch (e) { log(`Could not save ${k}.pdf: ${e.message}`); } }
  const parsed = await parseAll(dl.files, log);
  // Until PDSO publishes the next one, grafik_jutro.pdf is still the previous "tomorrow" (= today or older).
  // Only take it when it's dated the day after today's roster – otherwise it would overwrite today's with an older copy.
  if (parsed.tomorrow && parsed.tomorrow.pdf) {
    const today = parsed.roster && parsed.roster.pdf && parsed.roster.data.date, tmr = parsed.tomorrow.data.date;
    if (!today || !tmr || tmr !== P.addDays(today, 1)) {
      log('Tomorrow’s roster not out yet' + (tmr ? ` (the file still shows ${tmr.split('-').reverse().join('.')})` : ''));
      delete parsed.tomorrow;
    }
  }
  for (const k of ['roster', 'tomorrow']) {
    const r = parsed[k], f = dl.files[k];
    if (r && r.pdf && r.data.date && f && f.b64) { try { fm.write(F(`roster-${r.data.date}.pdf`), Data.fromBase64String(f.b64)); } catch (e) {} }
  }
  if (parsed.tomorrow && parsed.tomorrow.pdf) log('Tomorrow’s roster: ' + parsed.tomorrow.data.date.split('-').reverse().join('.'));
  const ign = parsed.roster && parsed.roster.pdf && parsed.roster.data.ignored;
  if (ign && ign.length) log('Roster: skipped rows that are not people: ' + ign.join(', '));
  for (const [k, v] of Object.entries(parsed)) if (!isRosterKey(k) && v && v.pdf && v.data) {
    const q = v.data, found = P.findMe(q, settings.me);
    log(`${k.toUpperCase()}: ${q.persons.length} people, months ${q.months.join(', ')}` + (settings.me ? `; ${settings.me.surname}: ${found ? 'found' : 'NOT FOUND'}` : ''));
    if (settings.me && !found) log('Pages (page:month/people): ' + (q.diag || []).join(' '));
  }
  apply(state, parsed);
  return 'ok';
}

// Reads the PDFs with pdf.js inside a hidden browser view (on this phone).
async function parseAll(files, log) {
  const wv = new WebView();
  await wv.loadHTML('<html><body></body></html>');
  const worker = await lib('pdf.worker.min.js'), pdfjs = await lib('pdf.min.js');
  log('Reading PDFs…');
  await withTimeout(wv.evaluateJavaScript(worker + '\n;0'), 30000, 'Loading PDF reader (1)');
  await withTimeout(wv.evaluateJavaScript(pdfjs + '\n;0'), 30000, 'Loading PDF reader (2)');
  await withTimeout(wv.evaluateJavaScript(`window.__PDSO=(${PARSER_SRC})();0`), 15000, 'Loading parser');
  const out = {};
  for (const [k, f] of Object.entries(files)) {
    if (!f.pdf) { out[k] = { pdf: false, status: f.status }; continue; }
    const js = `(async()=>{try{const P=window.__PDSO;const lib=window.pdfjsLib||window['pdfjs-dist/build/pdf'];
const s=atob(${JSON.stringify(f.b64)});const b=new Uint8Array(s.length);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);
const doc=await lib.getDocument({data:b,isEvalSupported:false}).promise;const items=[];
for(let p=1;p<=doc.numPages;p++){const pg=await doc.getPage(p);const vp=pg.getViewport({scale:1});const tc=await pg.getTextContent();
 for(const it of tc.items){if(it.str&&it.str.trim())items.push({p,s:it.str,x:it.transform[4],y:vp.height-it.transform[5],w:it.width})}}
completion(JSON.stringify({pdf:true,data:${isRosterKey(k) ? 'P.parseRoster(items)' : 'P.parseQuarter(items)'}}))
}catch(e){completion(JSON.stringify({pdf:false,error:String(e&&e.message||e)}))}})();0`;
    out[k] = JSON.parse(await withTimeout(wv.evaluateJavaScript(js, true), 60000, 'Reading ' + k));
    if (out[k].error) log(`Could not read ${k}: ${out[k].error}`);
  }
  return out;
}

// The last few daily rosters by date: PDSO publishes the next day's roster before midnight, but until 5:00 the app
// still shows the previous day's – so the previous one has to be kept.
function keepRosters(state, fresh) {
  const rs = { ...(state.rosters || {}) };
  if (state.roster && state.roster.date && !rs[state.roster.date]) rs[state.roster.date] = state.roster;   // older saves
  rs[fresh.date] = fresh;
  const keep = Object.keys(rs).sort().slice(-4);   // yesterday (until 5:00), today, tomorrow, + one spare
  for (const d of Object.keys(rs)) if (!keep.includes(d)) { delete rs[d]; try { fm.remove(F(`roster-${d}.pdf`)); } catch (e) {} }
  return rs;
}

// Merge parsed results into the saved state.
function apply(state, res) {
  const errors = [];
  if (res.roster && res.roster.pdf && res.roster.data.date) {
    state.rosters = keepRosters(state, res.roster.data);
    state.todayDate = res.roster.data.date;   // what PDSO's "today" file serves right now
    if (res.tomorrow && res.tomorrow.pdf && res.tomorrow.data.date === P.addDays(res.roster.data.date, 1)) state.rosters = keepRosters(state, res.tomorrow.data);
    state.roster = P.pickRoster(state.rosters, new Date(), state.todayDate);
  } else errors.push('Could not read today’s roster' + (res.roster && res.roster.error ? ': ' + res.roster.error : '') + ' – see Log.');
  const qs = QUARTERS.map(([k]) => res[k]).filter(r => r && r.pdf).map(r => r.data);
  if (qs.length) state.quarter = P.mergeQuarters(qs);
  else errors.push('Could not load the quarterly schedule – showing the saved copy.');
  state.errors = errors;
  if (state.roster) state.fetchedAt = new Date().toISOString();
  writeJSON('state.json', { ...state, errors: [], log: [], needLogin: undefined });
}

function quarterHash(q) {
  if (!q) return '';
  const me = P.findMe(q, settings.me); if (!me) return '';
  const str = me.surname + '|' + me.first + JSON.stringify(me.months); let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return 'v3:' + str.length + ':' + h; // bump 'v3' when event format changes → one automatic re-sync
}

// Every event the app creates carries this tag in its notes; sync only ever edits/deletes tagged events.
const CAL_TAG = '[PDSO Grafik]';
async function findCalendar(interactive) {
  for (const t of [settings.calTitle, CALENDAR_NAME].filter(Boolean)) {
    try { const c = await Calendar.forEventsByTitle(t); if (c) return c; } catch (e) {}
  }
  if (!interactive) return null;
  const a = new Alert();
  a.title = 'Which calendar?';
  a.message = `For a separate calendar, create one called “${CALENDAR_NAME}” in the Calendar app (Calendars → Add Calendar), then tap the button again.\n\nOr pick an existing calendar – the app only ever changes events it created itself.`;
  a.addAction('Pick a calendar');
  a.addCancelAction('Cancel');
  if ((await a.present()) === -1) return null;
  let picked = await Calendar.presentPicker(false);
  if (Array.isArray(picked)) picked = picked[0];
  if (!picked) return null;
  settings.calTitle = picked.title; writeJSON('settings.json', settings);
  return picked;
}

async function syncCalendar(state, silent) {
  const me = P.findMe(state.quarter, settings.me);
  if (!me) { if (!silent) await say('Calendar', settings.me ? `“${settings.me.surname} ${settings.me.first}” not found in the quarterly schedule.` : 'Pick your name first (⚙).'); return; }
  const cal = await findCalendar(!silent);
  if (!cal) return;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  // Only touch dates the loaded schedule actually covers (from today on).
  const months = Object.keys(me.months).sort();
  const [ly, lm] = months[months.length - 1].split('-').map(Number);
  const horizon = new Date(ly, lm, 1); // first day after the last loaded month
  const want = new Map();
  for (const s of P.shiftsOf(me, P.ymd(today))) {
    if (s.start == null || s.type === 'leave') continue;   // leave wins over a start time
    const d = new Date(s.date + 'T00:00:00');
    const start = new Date(d.getTime() + s.start * 60000), end = new Date(d.getTime() + s.end * 60000);
    const title = `${P.fmt(s.start)}–${P.fmt(s.end)} (${s.code}${s.type === 'nonop' ? ' ' + s.why : ''})`;
    const notes = ['Code: ' + s.code, ...(s.tags.length ? ['Tags: ' + s.tags.join(' ')] : []), 'End time assumed (+7:30).', CAL_TAG].join('\n');
    want.set(P.ymd(d), { title, start, end, notes });
  }
  const existing = (await CalendarEvent.between(today, horizon, [cal])).filter(e => (e.notes || '').includes(CAL_TAG));
  let removed = 0, added = 0, changed = 0;
  const seen = new Set();
  for (const e of existing) {
    const day = P.ymd(e.startDate), w = want.get(day);
    if (!w || seen.has(day)) { e.remove(); removed++; continue; } // shift gone (swap/day off) or duplicate
    seen.add(day);
    if (e.title !== w.title || e.startDate.getTime() !== w.start.getTime() || e.endDate.getTime() !== w.end.getTime() || e.notes !== w.notes) {
      e.title = w.title; e.startDate = w.start; e.endDate = w.end; e.notes = w.notes; e.save(); changed++;
    }
  }
  for (const [day, w] of want) {
    if (seen.has(day)) continue;
    const e = new CalendarEvent(); e.calendar = cal; e.title = w.title; e.startDate = w.start; e.endDate = w.end; e.notes = w.notes; e.save(); added++;
  }
  settings.autoSync = true; settings.lastSyncHash = quarterHash(state.quarter); writeJSON('settings.json', settings);
  if (!silent) await say('Calendar', `“${cal.title}”: ${added} added, ${changed} updated, ${removed} removed.\nFrom now on swaps and changes sync automatically whenever the app refreshes.`);
}

// ---------- PDF viewer with "find": draws the original PDF with pdf.js and highlights a number / name.
// Zoom is handled here (pinch, double-tap) rather than by the browser, so the bar never scales;
// after zooming, the visible part is redrawn sharp at that zoom.
const viewerHTML = () => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:#525659;-webkit-text-size-adjust:100%}
body{font:15px -apple-system,system-ui}
#bar{position:absolute;top:0;left:0;right:0;z-index:5;display:flex;gap:6px;align-items:center;padding:8px;background:#1c1c1e;color:#fff}
#q{flex:1;min-width:0;font-size:16px;padding:7px 10px;border-radius:9px;border:0;background:#fff;color:#000}
#bar button{font-size:20px;min-width:44px;height:34px;border:0;border-radius:9px;background:#3a3a3c;color:#fff;padding:0}
#n{font-size:13px;min-width:46px;text-align:center;color:#d1d1d6}
#scroll{position:absolute;left:0;right:0;bottom:0;top:50px;overflow:auto;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y}
#pages{box-sizing:border-box;width:100%;transform-origin:0 0;overflow:hidden}
.page{position:relative;background:#fff;margin:1.5% 1.5% 0;box-shadow:0 1px 4px rgba(0,0,0,.4);overflow:hidden}
.page:last-child{margin-bottom:1.5%}
.page img,.page canvas{position:absolute;left:0;top:0;width:100%;height:100%}
.page canvas.det{z-index:1}
.hl{position:absolute;z-index:2;background:rgba(236,0,140,.30);mix-blend-mode:multiply;box-shadow:0 0 0 .6px rgba(200,0,120,.95);border-radius:1px;pointer-events:none}
.hl.cur{background:rgba(236,0,140,.55);box-shadow:0 0 0 1.2px #b0006f}
#msg{color:#fff;padding:24px;text-align:center}
</style></head><body>
<div id="bar"><input id="q" placeholder="Find a number or name" autocomplete="off" autocorrect="off" autocapitalize="characters"><span id="n"></span>
<button id="prev">‹</button><button id="next">›</button></div>
<div id="scroll"><div id="pages"><div id="msg">Loading…</div></div></div></body></html>`;

// Runs inside the viewer WebView (its source is sent over as text). opts: { q, scale }
async function viewerMain(b64, opts) {
  const $ = (s) => document.querySelector(s);
  const wrap = $('#pages'), sc = $('#scroll'), input = $('#q'), count = $('#n');
  try {
    sc.style.top = $('#bar').offsetHeight + 'px';
    const lib = window.pdfjsLib || window['pdfjs-dist/build/pdf'];
    const raw = atob(b64), bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const doc = await lib.getDocument({ data: bytes, isEvalSupported: false }).promise;
    const pages = [];
    wrap.innerHTML = '';
    for (let p = 1; p <= doc.numPages; p++) {
      const pg = await doc.getPage(p), vp = pg.getViewport({ scale: 1 }), tc = await pg.getTextContent();
      const items = [];
      for (const it of tc.items) {
        if (!it.str || !it.str.trim()) continue;
        // baseline origin + unit vectors along the text and "up", in page coordinates (top-down), any rotation
        const t = lib.Util.transform(vp.transform, it.transform);
        const fh = Math.hypot(t[2], t[3]) || 8, dl = Math.hypot(t[0], t[1]) || 1;
        items.push({ s: it.str, ox: t[4], oy: t[5], ax: t[0] / dl, ay: t[1] / dl, ux: t[2] / fh, uy: t[3] / fh, w: it.width, fh });
      }
      const el = document.createElement('div');
      el.className = 'page'; el.style.paddingBottom = (vp.height / vp.width * 100) + '%'; el.dataset.i = p - 1;
      wrap.appendChild(el);
      pages.push({ pg, w: vp.width, h: vp.height, items, el, done: false, baseW: 0, det: null, task: null });
    }
    // base image of each page, drawn when it comes near the screen
    const draw = async (P) => {
      if (P.done) return; P.done = true;
      const v = P.pg.getViewport({ scale: Math.min(opts.scale || 2, Math.sqrt(12e6 / (P.w * P.h))) });
      P.baseW = v.width;
      const c = document.createElement('canvas'); c.width = Math.floor(v.width); c.height = Math.floor(v.height);
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await P.pg.render({ canvasContext: ctx, viewport: v }).promise;
      c.toBlob((b) => { const img = new Image(); img.src = URL.createObjectURL(b); P.el.insertBefore(img, P.el.firstChild); c.width = c.height = 0; }, 'image/jpeg', 0.9);
    };
    const io = new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) draw(pages[+e.target.dataset.i]); }), { root: sc, rootMargin: '800px' });
    pages.forEach((P) => io.observe(P.el));

    // sharp redraw of just the visible part once zoomed past the base image's resolution
    let detTimer = null;
    const clearDet = (P) => { if (P.task) { try { P.task.cancel(); } catch (e) {} P.task = null; } if (P.det) { P.det.remove(); P.det = null; } };
    const detail = async () => {
      const dpr = window.devicePixelRatio || 1, vr = sc.getBoundingClientRect();
      for (const P of pages) {
        const r = P.el.getBoundingClientRect();
        const x0 = Math.max(r.left, vr.left), x1 = Math.min(r.right, vr.right), y0 = Math.max(r.top, vr.top), y1 = Math.min(r.bottom, vr.bottom);
        const full = r.width * dpr;                                   // page width in device pixels now
        if (x1 <= x0 || y1 <= y0 || !P.baseW || full <= P.baseW * 1.05) { clearDet(P); continue; }
        const fx0 = (x0 - r.left) / r.width, fy0 = (y0 - r.top) / r.height, fx1 = (x1 - r.left) / r.width, fy1 = (y1 - r.top) / r.height;
        const v = P.pg.getViewport({ scale: full / P.w });
        const c = document.createElement('canvas'); c.className = 'det';
        c.width = Math.ceil((fx1 - fx0) * v.width); c.height = Math.ceil((fy1 - fy0) * v.height);
        const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        c.style.left = fx0 * 100 + '%'; c.style.top = fy0 * 100 + '%'; c.style.width = (fx1 - fx0) * 100 + '%'; c.style.height = (fy1 - fy0) * 100 + '%';
        clearDet(P);
        const task = P.pg.render({ canvasContext: ctx, viewport: v, transform: [1, 0, 0, 1, -fx0 * v.width, -fy0 * v.height] });
        P.task = task;
        try { await task.promise; } catch (e) { continue; }            // cancelled by a newer zoom/scroll
        if (P.task !== task) continue;
        P.task = null; P.det = c; P.el.appendChild(c);
      }
    };
    const settle = () => { clearTimeout(detTimer); detTimer = setTimeout(detail, 250); };
    sc.addEventListener('scroll', settle, { passive: true });

    // ---- zoom: pinch and double-tap, done by resizing the page column (so nothing else scales)
    let zoom = 1;
    const ZMIN = 1, ZMAX = 8, clampZ = (z) => Math.max(ZMIN, Math.min(ZMAX, z));
    // set zoom z so that content point (ox, oy) – in content pixels at the current zoom – ends up under screen point (cx, cy)
    const commit = (z, ox, oy, cx, cy) => {
      z = clampZ(z);
      const vr = sc.getBoundingClientRect(), ux = ox / zoom, uy = oy / zoom;
      zoom = z; wrap.style.width = (zoom * 100) + '%';
      sc.scrollLeft = ux * zoom - (cx - vr.left); sc.scrollTop = uy * zoom - (cy - vr.top);
      settle();
    };
    const zoomTo = (z, cx, cy) => { const vr = sc.getBoundingClientRect(); commit(z, sc.scrollLeft + cx - vr.left, sc.scrollTop + cy - vr.top, cx, cy); };
    let pinch = null, lastTap = 0, tapX = 0, tapY = 0, moved = false;
    const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const mid = (t) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
    sc.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const [mx, my] = mid(e.touches), vr = sc.getBoundingClientRect();
        pinch = { d0: dist(e.touches), mx0: mx, my0: my, mx, my, ox: sc.scrollLeft + mx - vr.left, oy: sc.scrollTop + my - vr.top, k: 1 };
        wrap.style.transformOrigin = pinch.ox + 'px ' + pinch.oy + 'px';
      } else if (e.touches.length === 1) { moved = false; tapX = e.touches[0].clientX; tapY = e.touches[0].clientY; }
    }, { passive: true });
    sc.addEventListener('touchmove', (e) => {
      if (pinch && e.touches.length === 2) {
        e.preventDefault();
        pinch.k = clampZ(zoom * dist(e.touches) / pinch.d0) / zoom;
        [pinch.mx, pinch.my] = mid(e.touches);
        // live preview: the point that was between your fingers stays between them – zoom and drag at once
        wrap.style.transform = 'translate(' + (pinch.mx - pinch.mx0) + 'px,' + (pinch.my - pinch.my0) + 'px) scale(' + pinch.k + ')';
      } else if (e.touches.length === 1 && Math.hypot(e.touches[0].clientX - tapX, e.touches[0].clientY - tapY) > 10) moved = true;
    }, { passive: false });
    sc.addEventListener('touchend', (e) => {
      if (pinch && e.touches.length < 2) {
        const p = pinch; pinch = null;
        wrap.style.transform = ''; wrap.style.transformOrigin = '0 0';
        commit(zoom * p.k, p.ox, p.oy, p.mx, p.my);
        lastTap = 0; return;
      }
      if (e.touches.length || moved || e.changedTouches.length !== 1) return;
      const now = Date.now(), t = e.changedTouches[0];
      if (now - lastTap < 320 && Math.hypot(t.clientX - tapX, t.clientY - tapY) < 30) {   // double-tap
        e.preventDefault(); lastTap = 0;
        zoomTo(zoom < 2 ? 3 : 1, t.clientX, t.clientY);
      } else lastTap = now;
    });

    // ---- find
    let hits = [], cur = -1;
    const alnum = (ch) => !!ch && /[0-9a-ząćęłńóśźż]/i.test(ch);
    const find = (q) => {
      document.querySelectorAll('.hl').forEach((h) => h.remove());
      hits = []; cur = -1;
      const terms = q.toLowerCase().split(/[\s,;]+/).filter(Boolean);
      if (terms.length) pages.forEach((P, pi) => P.items.forEach((it) => {
        const str = it.s.toLowerCase();
        for (const term of terms) {
          // short or numeric terms must be a whole token ("75" doesn't hit "175" or a time like "7:50")
          const whole = term.length <= 3 || /^\d+$/.test(term) || /^tm\d+$/.test(term);
          for (let i = str.indexOf(term); i >= 0; i = str.indexOf(term, i + 1)) {
            if (whole && (alnum(str[i - 1]) || alnum(str[i + term.length]) || (/^\d/.test(term) && (str[i + term.length] === ':' || str[i - 1] === ':')))) continue;
            // just the glyphs: along the run from char i to i+len, from a hair below the baseline to cap height
            const a0 = it.w * i / str.length, a1 = it.w * (i + term.length) / str.length, d0 = -0.12 * it.fh, d1 = 0.74 * it.fh;
            const xs = [], ys = [];
            for (const a of [a0, a1]) for (const d of [d0, d1]) { xs.push(it.ox + it.ax * a + it.ux * d); ys.push(it.oy + it.ay * a + it.uy * d); }
            const x0 = Math.min(...xs) - 0.6, x1 = Math.max(...xs) + 0.6, y0 = Math.min(...ys) - 0.4, y1 = Math.max(...ys) + 0.4;
            const h = document.createElement('div'); h.className = 'hl';
            h.style.left = (x0 / P.w * 100) + '%'; h.style.width = ((x1 - x0) / P.w * 100) + '%';
            h.style.top = (y0 / P.h * 100) + '%'; h.style.height = ((y1 - y0) / P.h * 100) + '%';
            P.el.appendChild(h);
            hits.push({ h, p: pi, y: y0, x: x0 });
          }
        }
      }));
      hits.sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x);
      go(hits.length ? 0 : -1);
    };
    const go = (i) => {
      if (cur >= 0 && hits[cur]) hits[cur].h.classList.remove('cur');
      cur = i;
      count.textContent = hits.length ? (cur + 1) + '/' + hits.length : (input.value.trim() ? '0' : '');
      if (cur < 0) return;
      hits[cur].h.classList.add('cur');
      hits[cur].h.scrollIntoView({ block: 'center', inline: 'center' });
      settle();
    };
    const step = (d) => { if (hits.length) go((cur + d + hits.length) % hits.length); };
    let tmr = null;
    input.oninput = () => { clearTimeout(tmr); tmr = setTimeout(() => find(input.value), 250); };
    input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); step(1); } };
    $('#prev').onclick = () => step(-1); $('#next').onclick = () => step(1);
    input.value = opts.q || '';
    find(input.value);
  } catch (e) {
    wrap.innerHTML = '<div id="msg">Could not show the PDF: ' + String(e && e.message || e) + '</div>';
  }
}

async function openPdf(path, query, isRoster) {
  const v = new WebView();
  try {
    const worker = await lib('pdf.worker.min.js'), pdfjs = await lib('pdf.min.js');
    await v.loadHTML(viewerHTML());
    await withTimeout(v.evaluateJavaScript(worker + '\n;0'), 30000, 'Loading PDF reader (1)');
    await withTimeout(v.evaluateJavaScript(pdfjs + '\n;0'), 30000, 'Loading PDF reader (2)');
    const b64 = Data.fromFile(path).toBase64String();
    await v.evaluateJavaScript(`(${viewerMain.toString()})(${JSON.stringify(b64)}, ${JSON.stringify({ q: query || '', scale: isRoster ? 3.5 : 2 })});0`);
  } catch (e) {
    await v.loadFile(path);   // no pdf.js (offline on first run…) → the plain PDF, without find
  }
  await v.present(true);
}

// The original PDFs as downloaded from PDSO, shown full screen
async function showFiles(state) {
  const yr = new Date().getFullYear();
  const items = [];
  // daily rosters, newest first (the next day's often comes out the evening before)
  const dmy = (d) => d.split('-').reverse().join('.'), rosterOf = {};
  for (const d of Object.keys(state.rosters || {}).sort().reverse()) {
    const p = F(`roster-${d}.pdf`);
    const wd = P.workDay(new Date()), rel = d === wd ? 'Today' : d === P.addDays(wd, 1) ? 'Tomorrow' : d === P.addDays(wd, -1) ? 'Yesterday' : null;
    if (rel === null && d < wd) continue;   // older ones stay saved for the 5:00 switch but aren't listed
    if (fm.fileExists(p)) { items.push([(rel || 'Roster') + ' · ' + +d.slice(8) + '.' + +d.slice(5, 7), p]); rosterOf[p] = state.rosters[d]; }
  }
  if (!Object.keys(rosterOf).length && fm.fileExists(F('roster.pdf'))) { items.push(['Daily roster' + (state.roster && state.roster.date ? ' ' + dmy(state.roster.date) : ''), F('roster.pdf')]); rosterOf[F('roster.pdf')] = state.roster; }
  for (const [k] of QUARTERS) {
    const p = F(k + '.pdf'), n = +k.slice(1);
    if (fm.fileExists(p)) items.push([`Schedule Q${n}` + (n < QN ? ` ${yr + 1}` : ''), p]);
  }
  if (!items.length) return say('Original files', 'No PDFs saved yet – tap ↻ to download them, then try again.');
  const a = new Alert();
  a.title = 'Open PDF';
  for (const [t] of items) a.addAction(t);
  a.addCancelAction('Cancel');
  const i = await a.presentSheet();
  if (i < 0) return;
  // pre-fill "find": your position number(s) on the daily roster, your surname on the schedules
  const me = settings.me;
  let q = me ? me.surname : '';
  const R_ = rosterOf[items[i][1]];
  if (me && R_) {
    const nums = R_.people.filter(p => !p.vacant && P.rosterIsMe(p.name, me)).map(p => p.student || p.assessor ? p.with : p.num).filter(Boolean);
    if (nums.length) q = [...new Set(nums)].join(' ');
  }
  await openPdf(items[i][1], q, !!R_);
}

async function say(title, msg) { const a = new Alert(); a.title = title; a.message = msg; a.addAction('OK'); await a.present(); }

// ===================================================================== app
// Tiny first page: the view is shown with this, and the real page goes in once the view is on screen.
const PLACEHOLDER = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:15px -apple-system,system-ui;background:#f2f2f7;color:#8a8a8e;display:flex;align-items:center;justify-content:center;height:100vh}@media (prefers-color-scheme:dark){body{background:#000;color:#8e8e93}}</style></head><body>Loading…</body></html>';

async function runApp() {
  const state = readJSON('state.json', { roster: null, quarter: null, errors: [] });
  delete state.now; delete state.needLogin;
  if (state.rosters) state.roster = P.pickRoster(state.rosters, new Date(), state.todayDate) || state.roster;
  const wv = new WebView();            // the screen you see
  let busy = false, onUI = false, pageReady = false, mode = 'app', poll = null, sawMicrosoft = false, backAt = 0;
  const LOG = [];
  const log = (m) => {
    LOG.push(new Date().toTimeString().slice(0, 8) + '  ' + m); if (LOG.length > 60) LOG.shift();
    console.log(m);
    if (onUI) wv.evaluateJavaScript(`window.setStatus&&setStatus(${JSON.stringify(m)});0`).catch(() => {});
  };
  const payload = (extra) => {
    state.autoSync = settings.autoSync; state.me = settings.me || null; state.group = settings.group || null; state.offTab = !!settings.offTab; state.friendsOn = !!settings.friendsOn; state.friends = settings.friends || []; state.offLimit = settings.offLimit || 1080; state.log = LOG.slice();
    if (state.rosters) state.roster = P.pickRoster(state.rosters, new Date(), state.todayDate) || state.roster;
    { const rn = state.rosters && P.rosterAt(state.rosters, new Date(), state.todayDate); state.rosterNow = rn && state.roster && rn.date !== state.roster.date ? rn : null; }
    // who was on each seat at the end of the previous day's roster – an "N" on the new one means they're still there
    state.nightBefore = {};
    for (const r of [state.roster, state.rosterNow]) {
      const pr = r && state.rosters && state.rosters[P.addDays(r.date, -1)];
      if (pr && pr.slots.length) { const last = pr.slots.reduce((a, b) => (b.t > a.t && Object.keys(b.cells).length ? b : a), pr.slots[0]);
        state.nightBefore[r.date] = { date: pr.date, cells: last.cells, people: pr.people.filter(p => Object.values(last.cells).some(c => c.EC.includes(p.num) || c.PC.includes(p.num))) }; }
    }
    state.version = fmtVersion(VERSION); state.updToken = Keychain.contains(TOKEN_KEY); state.updError = settings.updateError || null;
    return { ...state, errors: [...(state.errors || []), ...(extra || [])] };
  };
  // Has the app page actually drawn itself? (it sets window.__ok after its first render)
  const isUp = async () => { try { return (await withTimeout(wv.evaluateJavaScript('window.__ok===1?1:0'), 3000, 'Check')) === 1; } catch (e) { return false; } };
  // Full page load, checked: if it comes up blank, load it once more.
  async function loadPage(st) {
    for (let i = 0; i < 2; i++) {
      await wv.loadHTML(buildHTML(st, PARSER_SRC));
      for (let k = 0; k < 3; k++) { if (await isUp()) { pageReady = onUI = true; return; } await sleep(300); }
      console.log('Page did not come up – loading it again');
    }
    pageReady = false; onUI = true;
  }
  // New data goes into the page that is already showing; a full reload only when that isn't possible.
  const show = async (extra) => {
    const st = payload(extra);
    if (pageReady && mode === 'app') {
      try { if ((await withTimeout(wv.evaluateJavaScript(`window.__load?window.__load(${safeJSON(st)}):0`), 10000, 'Update')) === 1) return; } catch (e) {}
    }
    await loadPage(st);
  };
  const finish = async (r) => {
    settings.needLogin = r === 'login'; writeJSON('settings.json', settings);
    if (r === 'ok') { state.needLogin = false; log('Done.'); await show(); if (settings.autoSync && state.quarter && quarterHash(state.quarter) !== settings.lastSyncHash) { try { await syncCalendar(state, true); } catch (e) {} } }
    else if (r === 'login') { state.needLogin = true; await show(); }
    else await show(['Could not download from PDSO – see the Log below.']);
  };

  async function refresh() {
    if (busy || mode !== 'app') return; busy = true;
    try {
      log('Refreshing…');
      // Work in a hidden view so the app stays on screen.
      const r = await update(state, log, new WebView());
      await finish(r);
    } catch (e) { log('ERROR: ' + (e && e.message || e)); await show(['Refresh failed: ' + (e && e.message || e)]); }
    busy = false;
  }

  // Interactive sign-in on Microsoft's own page, in the visible view.
  async function startLogin() {
    mode = 'login'; onUI = false; pageReady = false; sawMicrosoft = false; backAt = 0;
    log('Opening Microsoft sign-in…');
    await wv.loadURL(ROSTER_URL);
    if (poll) poll.invalidate();
    poll = Timer.schedule(2000, true, () => { loginCheck(); });
  }
  async function loginCheck() {
    if (mode !== 'login' || busy) return;
    const href = await hrefOf(wv);
    const returned = backAt && Date.now() - backAt > 1500; // Microsoft has sent us back to PDSO
    if (href.includes(MS_HOST) && !returned) { sawMicrosoft = true; return; }
    if (returned || href.startsWith(BASE) || (href === '' && sawMicrosoft)) {
      // Back on PDSO (or showing the PDF) → signed in.
      mode = 'app'; if (poll) poll.invalidate(); busy = true;
      log('Signed in.');
      try {
        // Download in a hidden view (keeps PDSO's own pages off screen); fall back to this view if needed.
        await show(); let r = await update(state, log, new WebView());
        if (r === 'login') { log('Trying again in the sign-in view…'); onUI = false; pageReady = false; r = await update(state, log, wv); }
        await finish(r);
      }
      catch (e) { log('ERROR: ' + (e && e.message || e)); await show(['Refresh failed: ' + (e && e.message || e)]); }
      busy = false;
    }
  }

  // "Who are you?" picked in the app
  function setMe(u) {
    const qs = {};
    for (const kv of (u.split('?')[1] || '').split('&')) { const i = kv.indexOf('='); if (i > 0) qs[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); }
    if (!qs.s) return;
    settings.me = { surname: qs.s, first: qs.f || '' };
    settings.lastSyncHash = '';            // the calendar follows the new name at the next sync
    writeJSON('settings.json', settings);
    log(`You are ${settings.me.surname} ${settings.me.first}.`);
    show().catch(() => {});
  }

  wv.shouldAllowRequest = (req) => {
    const u = req.url || '';
    if (u.startsWith('app://refresh')) { refresh(); return false; }
    if (u.startsWith('app://login')) { startLogin(); return false; }
    if (u.startsWith('app://setme')) { setMe(u); return false; }
    if (u.startsWith('app://files')) { showFiles(state).catch(e => say('Original files', e.message)); return false; }
    if (u.startsWith('app://updates')) { updatesMenu().catch(e => say('Updates', e.message)); return false; }
    if (u.startsWith('app://offlimit')) { const m = +(u.split('m=')[1] || 0); if (m >= 600 && m <= 1410) { settings.offLimit = m; writeJSON('settings.json', settings); } return false; }
    if (u.startsWith('app://friendson')) { settings.friendsOn = /on=1/.test(u); writeJSON('settings.json', settings); return false; }
    if (u.startsWith('app://friends')) {
      try { const g = JSON.parse(decodeURIComponent(u.split('?k=')[1] || '[]')); if (Array.isArray(g)) { settings.friends = g.map(String); writeJSON('settings.json', settings); } } catch (e) {}
      return false;
    }
    if (u.startsWith('app://offtab')) { settings.offTab = /on=1/.test(u); writeJSON('settings.json', settings); return false; }
    if (u.startsWith('app://group')) {
      try { const g = JSON.parse(decodeURIComponent(u.split('?k=')[1] || '[]')); if (Array.isArray(g)) { settings.group = g.map(String); writeJSON('settings.json', settings); } } catch (e) {}
      return false;
    }
    if (u.startsWith('app://sync')) { syncCalendar(state, false).then(() => show()).catch(e => say('Calendar', e.message)); return false; }
    if (u.startsWith('app://copy')) {
      wv.evaluateJavaScript('window.__debug||""').then(t => { Pasteboard.copy(String(t)); log('Copied – paste it into your chat with Claude.'); }).catch(e => log('Copy failed: ' + e.message));
      return false;
    }
    if (mode === 'login' && u.includes(MS_HOST)) sawMicrosoft = true;
    else if (mode === 'login' && sawMicrosoft && u.startsWith(BASE) && !backAt) backAt = Date.now();
    return true;
  };

  log('Starting…');
  // Launch order matters (the old order sometimes left a black screen): show the view with a tiny page first,
  // let it finish appearing, then put the real page in, and only then start the download.
  await wv.loadHTML(PLACEHOLDER);
  const presented = wv.present(true);
  await sleep(450);
  await show();
  // Coming back after a while: iOS may have thrown the page away to free memory (the black screen) – draw it again;
  // if it's still there, just move its clock on. Data older than 2 h is refreshed too. Runs only while the app is open.
  let lastTick = Date.now(), checking = false;
  const watchdog = Timer.schedule(4000, true, async () => {
    const gap = Date.now() - lastTick; lastTick = Date.now();
    if (mode !== 'app' || checking) return;
    checking = true;
    try {
      if (!(await isUp())) { console.log('Page was gone – drawing it again'); pageReady = false; await show(); }
      else if (gap > 30000) await wv.evaluateJavaScript('window.__wake?window.__wake():0').catch(() => {});
      if (gap > 30000 && !busy && (!state.fetchedAt || Date.now() - new Date(state.fetchedAt) > 2 * 3600e3)) refresh();
    } catch (e) {} finally { checking = false; }
  });
  await sleep(250);
  await refresh();
  await presented;
  mode = 'closed'; if (poll) poll.invalidate(); watchdog.invalidate();
}

// ===================================================================== self-update from GitHub
// Bump VERSION (yyyymmddNN) with every change pushed to the repo – the app and widget install anything newer.
const VERSION = 2026121304;
const UPDATE_REPO = 'Mankolik/PDSO', UPDATE_PATH = 'PDSO.js', UPDATE_BRANCH = 'main';
const TOKEN_KEY = 'pdso_github_token';   // fine-grained GitHub token (Contents: read) for a private repo; kept in the Keychain
const fmtVersion = (v) => { const s = String(v); return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} #${+s.slice(8)}`; };

async function fetchLatest() {
  const r = new Request(`https://api.github.com/repos/${UPDATE_REPO}/contents/${UPDATE_PATH}?ref=${UPDATE_BRANCH}`);
  r.headers = { Accept: 'application/vnd.github.raw', 'User-Agent': 'PDSO-Scriptable',
    ...(Keychain.contains(TOKEN_KEY) ? { Authorization: 'Bearer ' + Keychain.get(TOKEN_KEY) } : {}) };
  r.timeoutInterval = 10;
  const text = await r.loadString();
  const code = r.response && r.response.statusCode;
  if (code !== 200) throw new Error(code === 404 ? 'repo or file not found (a private repo needs a token)' : code === 401 ? 'GitHub rejected the token' : 'GitHub answered ' + code);
  const m = text.match(/^const VERSION = (\d{10});/m);
  // never install something that isn't this script
  if (!m || text.length < 50000 || !text.includes('function PDSOParser') || !text.includes('async function runApp')) throw new Error('the file on GitHub doesn’t look like the PDSO script');
  return { version: +m[1], text };
}
function installUpdate(text) {
  const path = module.filename;
  const sfm = path.includes('/Mobile Documents/') ? FileManager.iCloud() : FileManager.local();
  sfm.writeString(path, text);
}
// Before the app opens / when the widget runs. Returns true if the app is being relaunched on the new version.
async function autoUpdate(inWidget) {
  if (inWidget && Date.now() - (settings.lastUpdateCheck || 0) < 3 * 3600e3) return false;   // widget: every 3 h at most
  try {
    const u = await withTimeout(fetchLatest(), inWidget ? 8000 : 4000, 'Update check');
    settings.lastUpdateCheck = Date.now(); delete settings.updateError;
    if (u.version <= VERSION) { writeJSON('settings.json', settings); return false; }
    installUpdate(u.text);
    settings.justUpdated = { from: VERSION, to: u.version };
    writeJSON('settings.json', settings);
    if (inWidget) return false;   // the next widget run uses the new version
    Safari.open('scriptable:///run/' + encodeURIComponent(Script.name()));
    return true;
  } catch (e) {
    settings.updateError = e.message; writeJSON('settings.json', settings);
    return false;   // offline, GitHub slow, no token… just carry on with this version
  }
}
// "Updates" on the Who are you? page
async function updatesMenu() {
  const has = Keychain.contains(TOKEN_KEY);
  const a = new Alert();
  a.title = 'Updates';
  a.message = `Version ${fmtVersion(VERSION)}\nUpdates from github.com/${UPDATE_REPO}` +
    (settings.lastUpdateCheck ? `\nLast check ${new Date(settings.lastUpdateCheck).toLocaleString('pl-PL')}` : '') +
    (settings.updateError ? `\nLast problem: ${settings.updateError}` : '') + `\nGitHub token: ${has ? 'set' : 'not set'}`;
  a.addAction('Check for updates now');
  a.addAction(has ? 'Replace GitHub token…' : 'Set GitHub token…');
  if (has) a.addDestructiveAction('Remove GitHub token');
  a.addCancelAction('Close');
  const i = await a.presentSheet();
  if (i === 0) {
    try {
      const u = await withTimeout(fetchLatest(), 15000, 'Update check');
      settings.lastUpdateCheck = Date.now(); delete settings.updateError; writeJSON('settings.json', settings);
      if (u.version <= VERSION) return say('Updates', `You’re on the latest version (${fmtVersion(VERSION)}).`);
      installUpdate(u.text);
      return say('Updates', `Installed ${fmtVersion(u.version)}. Close the app and open it again to use it.`);
    } catch (e) { settings.updateError = e.message; writeJSON('settings.json', settings); return say('Updates', 'Could not check: ' + e.message); }
  }
  if (i === 1) {
    const t = new Alert();
    t.title = 'GitHub token';
    t.message = `A fine-grained token with read-only access to “Contents” of ${UPDATE_REPO}. It’s stored in the iOS Keychain, not in the script.`;
    t.addSecureTextField('github_pat_…', '');
    t.addAction('Save'); t.addCancelAction('Cancel');
    if ((await t.present()) === 0) {
      const v = t.textFieldValue(0).trim();
      if (v) { Keychain.set(TOKEN_KEY, v); return updatesMenu(); }
    }
  }
  if (i === 2 && has) { Keychain.remove(TOKEN_KEY); return say('Updates', 'Token removed.'); }
}

// ===================================================================== widget
async function runWidget() {
  // Draw from what the app saved – no downloading here. A widget gets little memory and time, and a full PDSO
  // download + PDF read often got it killed halfway (stale widget, and iOS then refreshes it less). Rosters come
  // from the app, including tomorrow's, which the widget switches to at 5:00 by itself.
  const state = readJSON('state.json', { roster: null, quarter: null });
  state.needLogin = !!settings.needLogin; // only the app decides that a sign-in is needed

  const w = new ListWidget();
  const fam = config.widgetFamily || 'medium';
  const acc = fam.startsWith('accessory');
  if (!acc) { w.backgroundColor = Color.dynamic(new Color('#ffffff'), new Color('#1c1c1e')); w.setPadding(12, 14, 12, 14); }
  const fg = Color.dynamic(new Color('#111111'), new Color('#f2f2f7')), mut = Color.dynamic(new Color('#8a8a8e'), new Color('#8e8e93')), accC = new Color('#0a7cff');
  const txt = (stack, s, size, color, bold) => { const t = stack.addText(s); t.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size); if (!acc) t.textColor = color; t.lineLimit = 1; t.minimumScaleFactor = 0.6; return t; };

  const now = new Date(), wd = P.workDay(now);
  if (state.rosters) state.roster = P.pickRoster(state.rosters, now, state.todayDate) || state.roster;
  const R = state.roster;
  const rosterToday = R && R.date === wd;
  const ME_ = settings.me, meName = ME_ ? ME_.surname : 'PDSO';
  const mine = R && ME_ ? R.people.filter(p => P.rosterIsMe(p.name, ME_)) : [];
  const nums = mine.flatMap(p => p.student || p.assessor ? [p.with] : p.num && (!p.tm || P.onGrid(R, p.num)) ? [p.num] : []);
  const qMe = P.findMe(state.quarter, ME_);
  const upcoming = qMe ? P.shiftsOf(qMe, wd).filter(s => s.start != null && s.type !== 'leave' && s.date !== (R && R.date) && (s.date !== wd || s.start > P.minsInto(wd, now))).slice(0, 3) : [];
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const dayLbl = (iso) => { const d = new Date(iso + 'T12:00:00'); return iso === wd ? 'Today' : DOW[d.getDay()] + ' ' + d.getDate() + '.' + (d.getMonth() + 1); };
  const bl = (b) => b.free ? 'Off position' : b.sector + ' ' + b.role;

  let lines;
  let shiftOver = false;
  if (rosterToday && nums.length && mine[0].shift) {
    let s0 = P.toMin(mine[0].shift.start), e0 = P.toMin(mine[0].shift.end); if (s0 < 360) s0 += 1440; if (e0 <= s0) e0 += 1440;
    shiftOver = P.nowRel(R, now) >= e0;
  }
  if (rosterToday && nums.length && !(shiftOver && upcoming.length)) {
    const rel = P.nowRel(R, now), st = P.status(R, nums, rel), sh = mine[0].shift;
    const sm = sh ? (() => { let s = P.toMin(sh.start), e = P.toMin(sh.end); if (s < 360) s += 1440; if (e <= s) e += 1440; return [s, e]; })() : null;
    let big, sub;
    const nxt = st.blocks.find(b => !b.free && b.from >= (st.cur ? st.cur.to : rel));
    if (st.cur) { big = bl(st.cur); sub = (st.cur.free ? 'free · ' : '') + P.fmt(st.cur.from) + '–' + P.fmt(st.cur.to); }
    else if (sm && rel < sm[0]) { big = 'Starts ' + sh.start; sub = 'Shift ' + sh.start + '–' + sh.end; }
    else if (sm && rel >= sm[1]) { big = 'Done for today'; sub = upcoming[0] ? 'Next ' + dayLbl(upcoming[0].date) + ' ' + P.fmt(upcoming[0].start) : ''; }
    else { big = 'Off position'; sub = 'break' + (nxt ? ' · back ' + P.fmt(nxt.from) : ''); }
    lines = { head: `${meName} · ${sh ? sh.start + '–' + sh.end : ''}`, big, sub, next: nxt ? `Next ${P.fmt(nxt.from)} ${bl(nxt)}` : '' };
  } else if (upcoming.length) {
    const u = upcoming[0];
    lines = { head: `${meName} · next shift`, big: dayLbl(u.date), sub: `${P.fmt(u.start)}–${P.fmt(u.end)} (${u.code})`, next: upcoming[1] ? `Then ${dayLbl(upcoming[1].date)} ${P.fmt(upcoming[1].start)}` : '' };
  } else if (!ME_) lines = { head: 'PDSO', big: 'Pick your name', sub: 'Tap to open the app', next: '' };
  else lines = { head: meName, big: state.needLogin ? 'Log in needed' : 'No data yet', sub: 'Tap to open', next: '' };
  if (state.needLogin && lines.big !== 'Log in needed') lines.next = 'Login expired – tap to open';

  if (fam === 'accessoryInline') { w.addText(`${lines.big} · ${lines.sub}`); }
  else if (acc) { txt(w, lines.big, 15, fg, true); txt(w, lines.sub, 13, fg); if (lines.next) txt(w, lines.next, 12, mut); }
  else {
    const row = w.addStack(); row.layoutHorizontally();
    const L = row.addStack(); L.layoutVertically();
    txt(L, lines.head, 12, mut, true); L.addSpacer(4);
    txt(L, lines.big, fam === 'small' ? 24 : 28, fg, true); txt(L, lines.sub, 14, accC, true);
    if (lines.next) { L.addSpacer(4); txt(L, lines.next, 13, fg); }
    if (fam !== 'small' && upcoming.length) {
      row.addSpacer(); const Rr = row.addStack(); Rr.layoutVertically();
      txt(Rr, 'Coming up', 12, mut, true); Rr.addSpacer(4);
      for (const u of upcoming) { txt(Rr, `${dayLbl(u.date)}  ${P.fmt(u.start)}`, 13, fg); Rr.addSpacer(2); }
    }
    w.addSpacer();
    const f = state.fetchedAt ? new Date(state.fetchedAt) : null;
    txt(w, (R ? 'printed ' + R.printed : '') + (f ? ' · updated ' + f.toTimeString().slice(0, 5) : ''), 10, mut);
  }
  // Ask iOS to redraw when something changes: next position / break, shift start or end, next shift, the 5:00 day switch.
  const marks = [];
  if (rosterToday && nums.length) {
    const base = new Date(R.date + 'T00:00:00').getTime(), at = (m) => new Date(base + m * 60000), rel = P.nowRel(R, now);
    for (const b of P.status(R, nums, rel).blocks) { if (b.from > rel) marks.push(at(b.from)); if (b.to > rel) marks.push(at(b.to)); }
    const sh = mine[0].shift;
    if (sh) { let s = P.toMin(sh.start), e = P.toMin(sh.end); if (s < 360) s += 1440; if (e <= s) e += 1440; for (const m of [s, e]) if (m > rel) marks.push(at(m)); }
  }
  if (upcoming[0]) marks.push(new Date(new Date(upcoming[0].date + 'T00:00:00').getTime() + upcoming[0].start * 60000));
  const five = new Date(now); five.setHours(5, 0, 30, 0); if (five <= now) five.setDate(five.getDate() + 1); marks.push(five);
  const soonest = Math.min(...marks.map(d => d.getTime()).filter(t => t > now.getTime()));
  w.refreshAfterDate = new Date(Math.max(now.getTime() + 5 * 60000, Math.min(soonest, now.getTime() + 60 * 60000)));
  Script.setWidget(w);
}

if (config.runsInWidget) { await runWidget(); await autoUpdate(true); }   // draw first; the occasional update check comes after
else if (!(await autoUpdate(false))) await runApp();
Script.complete();
