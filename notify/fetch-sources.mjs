// 학과 공지 / 학식을 학교 사이트에서 가져와 Firestore에 저장하는 스크립트.
// GitHub Actions 크론(10분 간격)에서 실행된다.
//
// 원래 앱(브라우저)에서만 가져왔는데, 그러면 "그 시간에 누군가 앱을 열어야" 갱신됐다.
// 서버에서 돌리면 아무도 앱을 안 켜도 정해진 시각에 갱신되고, 브라우저가 아니므로
// CORS 프록시(allorigins 등 불안정한 외부 서비스)를 거칠 필요도 없어 더 안정적이다.
//
// 일정
//   학과 공지: 매일 00:00 / 12:00 KST
//   학식     : 평일(공휴일 제외) 09~22시, 시간당 1회 시도 (이번 주 식단을 받으면 그 주는 종료)

import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { JSDOM } from 'jsdom';
import { isHoliday } from './holidays.mjs';
import { sweepFoodSuggestions } from './food-inbox.mjs';

const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) {
  console.error('FIREBASE_SERVICE_ACCOUNT 환경변수가 없습니다.');
  process.exit(1);
}
if (!getApps().length) initializeApp({ credential: cert(JSON.parse(raw)) });
const db = getFirestore();

const MEAL_SOURCE_URL = 'https://gpa.korea.ac.kr/koreaSejong/8028/subview.do';
const DEPT_NOTICE_URL = 'https://aisemi.korea.ac.kr/AISEMI/3600/subview.do';
const DEPT_ORIGIN = 'https://aisemi.korea.ac.kr';
const OFFICIAL_SCHEDULE_URL = 'https://registrar.korea.ac.kr/eduinfo/affairs/schedule.do';
const SHUTTLE_URL = 'https://gpa.korea.ac.kr/koreaSejong/7803/subview.do';
// 공공데이터포털 "특일 정보" — 공휴일(대체공휴일 포함)을 월 단위로 내려준다.
const HOLIDAY_API_URL =
  'https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

/* ===== 시각 계산 (러너는 UTC, 판단은 KST) ===== */
function kstNow() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000);
}
function kstDateStr(d = kstNow()) {
  return d.toISOString().slice(0, 10);
}
// 크론이 몇 분 밀릴 수 있으므로 "지정 시각을 지났고 아직 안 했으면 실행"으로 판단하고,
// 너무 늦게(기본 50분 초과) 도착한 건 건너뛴다.
function isDue(targetH, targetM, graceMinutes = 50) {
  const n = kstNow();
  const minutesNow = n.getUTCHours() * 60 + n.getUTCMinutes();
  const target = targetH * 60 + targetM;
  return minutesNow >= target && minutesNow - target <= graceMinutes;
}
// 이번 주 월요일 날짜(KST). 학식은 주 단위로 한 번만 성공하면 되므로 이 값을 키로 쓴다.
function thisMondayStr() {
  const n = kstNow();
  const dow = n.getUTCDay(); // 0=일 … 1=월
  const diff = dow === 0 ? -6 : 1 - dow;
  const mon = new Date(n.getTime() + diff * 86400000);
  return mon.toISOString().slice(0, 10);
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
const pad = (n) => String(n).padStart(2, '0');

/* ===== 학과 공지 파싱 (앱의 parseDeptNoticeTable과 동일 로직) ===== */
function parseDeptNoticeTable(dom) {
  const table =
    dom.querySelector('table.board-table') ||
    Array.from(dom.querySelectorAll('table')).find((t) => t.querySelector('a[href*="artclView.do"]'));
  if (!table) return [];
  return Array.from(table.querySelectorAll('tbody tr'))
    .map((tr) => {
      const link = tr.querySelector('a[href*="artclView.do"]');
      if (!link) return null;
      const title = (link.textContent || '').replace(/\s+/g, ' ').trim();
      if (!title) return null;
      let href = link.getAttribute('href') || '';
      if (href && !/^https?:\/\//.test(href)) {
        href = DEPT_ORIGIN + (href.startsWith('/') ? href : '/' + href);
      }
      const dateEl = tr.querySelector('.td-date, td.date, td:last-child');
      let date = dateEl ? dateEl.textContent.trim() : '';
      if (!/^\d{4}[.\-]\d{2}[.\-]\d{2}$/.test(date)) date = '';
      return { title, href, date };
    })
    .filter(Boolean)
    .slice(0, 8);
}

/* ===== 학식 파싱 (앱의 cellMenuText / extractDietData / parseMealTables와 동일 로직) ===== */
function cellMenuText(td, doc) {
  if (!td) return '';
  const target = td.querySelector('p.offTxt') || td.querySelector('p') || td;
  const clone = target.cloneNode(true);
  clone.querySelectorAll('br').forEach((br) => br.replaceWith(doc.createTextNode('\n')));
  const rawLines = clone.textContent
    .replace(/ /g, ' ')
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (/^kcal$/i.test(line)) {
      if (i + 1 < rawLines.length && /^\d+$/.test(rawLines[i + 1])) i++;
      continue;
    }
    lines.push(line);
  }
  return lines
    .join(', ')
    .replace(/\s*\(\s*\d+(?:\s*,\s*\d+)*\s*\)/g, '')
    .replace(/,?\s*kcal,?\s*\d+/gi, '')
    .replace(/\s*,\s*,/g, ',')
    .replace(/^\s*,\s*|\s*,\s*$/g, '');
}

function getTableHeaderCells(table) {
  const theadCells = Array.from(table.querySelectorAll('thead th, thead td'));
  if (theadCells.length) return theadCells;
  const firstRow = table.querySelector('tr');
  return firstRow ? Array.from(firstRow.children) : [];
}

function extractDietData(table, baseYear, baseMonth, doc) {
  const headCells = getTableHeaderCells(table);
  if (headCells.length < 2) return null;
  const dateCols = headCells.slice(1).map((th) => {
    const m = (th.textContent || '').match(/(\d{1,2})\s*\.\s*(\d{1,2})/);
    if (!m) return null;
    const mm = parseInt(m[1], 10);
    const dd = parseInt(m[2], 10);
    const year = baseMonth === 12 && mm === 1 ? baseYear + 1 : baseYear;
    return `${year}-${pad(mm)}-${pad(dd)}`;
  });
  if (dateCols.every((d) => !d)) return null;

  const data = {};
  dateCols.forEach((d) => {
    if (d) data[d] = { breakfast: '', lunch: '', dinner: '', note: '' };
  });

  Array.from(table.querySelectorAll('tbody tr, tr')).forEach((row) => {
    const cells = Array.from(row.children);
    if (cells.length < 2) return;
    let labelTxt = (cells[0].textContent || '').replace(/ /g, ' ').trim();
    labelTxt = labelTxt.replace(/\(\s*\d{1,2}:\d{2}\s*[~\-]\s*\d{1,2}:\d{2}\s*\)/g, '').trim();

    const mealMatch = labelTxt.match(/^(조식|아침|중식|점심|석식|저녁)\s*[-–·:]?\s*(.*)$/);
    if (!mealMatch) return;
    const mealWord = mealMatch[1];
    const subCategory = (mealMatch[2] || '').trim();

    let key = null;
    if (mealWord === '조식' || mealWord === '아침') key = 'breakfast';
    else if (mealWord === '중식' || mealWord === '점심') key = 'lunch';
    else if (mealWord === '석식' || mealWord === '저녁') key = 'dinner';
    if (!key) return;

    cells.slice(1).forEach((td, i) => {
      const date = dateCols[i];
      if (!date || !data[date]) return;
      const text = cellMenuText(td, doc);
      if (!text) return;
      if (/휴무|공휴일|미운영|휴일|대체공휴일/.test(text) && text.length < 40) {
        data[date].note = text;
        return;
      }
      const entry = subCategory ? `[${subCategory}] ${text}` : text;
      data[date][key] = data[date][key] ? data[date][key] + '\n' + entry : entry;
    });
  });
  return data;
}

function parseMealTables(dom, doc) {
  const bodyText = (dom.body && dom.body.textContent) || '';
  const rawLabels = [...bodyText.matchAll(/(교직원|학생)\s*식단표/g)].map((m) => m[1]);
  const labels = rawLabels.filter((v, i) => i === 0 || v !== rawLabels[i - 1]);

  const tables = Array.from(dom.querySelectorAll('table')).filter((t) => {
    const headText = getTableHeaderCells(t)
      .map((c) => c.textContent || '')
      .join(' ');
    return /\d{1,2}\s*\.\s*\d{1,2}/.test(headText);
  });

  const ym = bodyText.match(/(\d{4})\s*\.\s*(\d{1,2})\s*\.\s*(\d{1,2})/);
  const baseYear = ym ? parseInt(ym[1], 10) : new Date().getFullYear();
  const baseMonth = ym ? parseInt(ym[2], 10) : new Date().getMonth() + 1;

  const results = [];
  tables.forEach((table, i) => {
    const kind = labels[i] === '교직원' ? 'staff' : labels[i] === '학생' ? 'student' : null;
    if (!kind) return;
    const data = extractDietData(table, baseYear, baseMonth, doc);
    if (data) results.push({ kind, data });
  });
  return results;
}

/* ===== 공식 학사일정 파싱 (앱의 parseOfficialScheduleHTML과 동일 로직) =====
 * 원래 이 파싱은 브라우저(client)에서 공개 CORS 프록시(allorigins 등)를 거쳐서만 했는데,
 * 그 프록시들이 무료 공개 서비스라 자주 죽어 있어 "학사일정 안 불러와짐"으로 이어졌다.
 * 여기(서버)는 CORS 제약이 없어 학교 페이지를 직접 받을 수 있으므로, 같은 파싱 로직을
 * 서버로 옮겨서 매일 자동으로 Firestore에 반영한다. */
function parseOfficialScheduleHTML(html, doc) {
  const bodyText = doc.body ? doc.body.textContent : html;
  const semMatches = [...bodyText.matchAll(/(\d{4})학년도\s*(\d)학기/g)];
  if (semMatches.length === 0) throw new Error('학기 정보를 찾지 못했습니다.');
  const lastSem = semMatches[semMatches.length - 1];
  const academicYear = parseInt(lastSem[1], 10);

  const tables = Array.from(doc.querySelectorAll('table'));
  const table = tables.find((t) => /\d{1,2}\([월화수목금토일]\)/.test(t.textContent)) || tables[0];
  if (!table) throw new Error('일정표를 찾지 못했습니다.');
  // 달(월) 칸은 그 달의 첫 행에만 <th rowspan="n">으로 걸쳐 있고, 나머지 행은 <td> 두 개
  // (날짜/내용)뿐이다. td만 세면 <th>가 딸린 첫 행에서도 td가 2개라 "else(날짜/내용)" 쪽으로
  // 잘못 들어가 버려서 curMonth가 끝내 null로 남고 전체 파싱이 통째로 실패했었다.
  // th/td를 가리지 않고 그 행의 모든 칸(children)을 순서대로 보면 첫 행은 3칸, 나머지는 2칸이 된다.
  const rows = Array.from(table.querySelectorAll('tr')).filter((tr) => tr.children.length >= 2);

  let curMonth = null, prevMonth = 0, year = academicYear;
  const items = [];
  for (const tr of rows) {
    const cells = Array.from(tr.children);
    let monthCell, dateCell, titleCell;
    if (cells.length >= 3) { monthCell = cells[0]; dateCell = cells[1]; titleCell = cells[2]; }
    else { dateCell = cells[0]; titleCell = cells[1]; }
    if (monthCell) {
      const mm = (monthCell.textContent || '').replace(/[^0-9]/g, '');
      if (mm) curMonth = parseInt(mm, 10);
    }
    if (!curMonth) continue;
    if (curMonth < prevMonth) year++;
    prevMonth = curMonth;

    const dateText = (dateCell.textContent || '').trim();
    const m = dateText.match(/(\d{1,2})\([^)]*\)(?:\s*[~\-]\s*(\d{1,2})\([^)]*\))?/);
    if (!m) continue;
    const d1 = parseInt(m[1], 10), d2 = m[2] ? parseInt(m[2], 10) : d1;
    const title = (titleCell.textContent || '').trim();
    if (!title) continue;

    let category = 'academic';
    if (/공휴일|대체휴일/.test(title)) category = 'holiday';
    else if (/고사|시험/.test(title)) category = 'exam';
    else if (/방학/.test(title)) category = 'vacation';
    else if (/개강|종강|축제|고·연전|고연전/.test(title)) category = 'event';

    items.push({ title, startDate: `${year}-${pad(curMonth)}-${pad(d1)}`, endDate: `${year}-${pad(curMonth)}-${pad(d2)}`, category });
  }
  if (items.length === 0) throw new Error('일정 항목을 찾지 못했습니다.');
  return items;
}

// 앱이 공용 문서를 다시 읽을지 판단하는 shared/ver에 "이 문서가 바뀌었다"는 시각을 남긴다.
async function bumpShared(name) {
  await db.collection('shared').doc('ver').set({ [name]: Date.now() }, { merge: true });
}
// 내용이 그대로면(updatedAt만 다르면) 쓰지 않는다 — 안 바뀌었는데 매시간 앱들이 다시 읽지 않도록.
function stableJson(o) {
  return JSON.stringify(o, (k, v) => {
    if (k === 'updatedAt') return undefined;
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]]));
    return v;
  });
}
async function setSharedIfChanged(name, data) {
  const ref = db.collection('shared').doc(name);
  const snap = await ref.get();
  if (snap.exists && stableJson(snap.data()) === stableJson(data)) return false;
  await ref.set(data);
  await bumpShared(name);
  return true;
}
async function runOfficialSchedule() {
  const html = await fetchHtml(OFFICIAL_SCHEDULE_URL);
  if (!html || html.length < 1000 || !/학사일정/.test(html)) {
    throw new Error('학사일정 페이지 응답이 예상과 다름');
  }
  const dom = new JSDOM(html).window.document;
  const items = parseOfficialScheduleHTML(html, dom);

  const ref = db.collection('shared').doc('calendarEvents');
  const snap = await ref.get();
  const events = (snap.exists && Array.isArray(snap.data().events)) ? snap.data().events : [];
  const existingKeys = new Set(events.filter((e) => e && !e.deleted).map((e) => e.title + '|' + e.startDate));
  const additions = items
    .filter((it) => !existingKeys.has(it.title + '|' + it.startDate))
    .map((it) => ({
      id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: it.title, startDate: it.startDate, endDate: it.endDate, category: it.category,
      source: 'official', color: '', description: '',
      authorId: 'system', authorRole: 'developer', updatedAt: Date.now(),
    }));
  if (additions.length) {
    await ref.set({ events: [...events, ...additions] });
    await bumpShared('calendarEvents');
  }
  return additions.length;
}

/* ===== 실행 ===== */
async function runDeptNotices() {
  const html = await fetchHtml(DEPT_NOTICE_URL);
  if (!html || html.length < 500 || !/artclView\.do/.test(html)) {
    throw new Error('공지 페이지 응답이 예상과 다름');
  }
  const dom = new JSDOM(html).window.document;
  const items = parseDeptNoticeTable(dom);
  if (!items.length) throw new Error('공지 목록 구조를 인식하지 못함');
  await setSharedIfChanged('deptNotices', { items, updatedAt: Date.now() });
  return items.length;
}

async function runMeals() {
  const html = await fetchHtml(MEAL_SOURCE_URL);
  if (!html || html.length < 500 || !/<table/i.test(html) || !/식단|offTxt|dietMa/.test(html)) {
    throw new Error('식단 페이지 응답이 예상과 다름');
  }
  const window = new JSDOM(html).window;
  const results = parseMealTables(window.document, window.document);
  if (!results.length) throw new Error('식단표 구조를 인식하지 못함');

  const snap = await db.collection('shared').doc('meals').get();
  const byDate = (snap.exists ? snap.data().byDate : {}) || {};
  let dayCount = 0;
  for (const { kind, data } of results) {
    for (const [date, v] of Object.entries(data)) {
      const prev = byDate[date] || {};
      if (kind === 'student') {
        byDate[date] = {
          ...prev,
          student:
            v.breakfast || v.lunch || v.dinner || v.note
              ? { breakfast: v.breakfast, lunch: v.lunch, dinner: v.dinner, note: v.note || '' }
              : null,
          updatedAt: Date.now(),
        };
      } else {
        byDate[date] = {
          ...prev,
          staff: v.lunch || v.note ? { lunch: v.lunch, note: v.note || '' } : null,
          updatedAt: Date.now(),
        };
      }
      if (v.breakfast || v.lunch || v.dinner || v.note) dayCount++;
    }
  }
  if (!dayCount) throw new Error('가져온 식단에 내용이 없음');
  // 식단은 이번 주(월~일)치만 있으면 충분하므로, 지난 주 이전 데이터는 계속 쌓아두지 않고 지운다.
  const monday = thisMondayStr();
  const sunday = kstDateStr(new Date(new Date(monday).getTime() + 6 * 86400000));
  // 학교 페이지가 아직 지난주 식단 그대로면(월요일이 공휴일이라 업로드가 안 된 경우 등) 파싱은
  // 되지만 이번 주 식단은 없다 — 그걸 성공으로 치면 그 주는 더 시도하지 않아 식단이 계속 빈다.
  const hasThisWeek = results.some(({ data }) =>
    Object.entries(data).some(
      ([date, v]) => date >= monday && date <= sunday && (v.breakfast || v.lunch || v.dinner || v.note)
    )
  );
  if (!hasThisWeek) throw new Error('이번 주 식단이 아직 올라오지 않음');
  for (const date of Object.keys(byDate)) {
    if (date < monday || date > sunday) delete byDate[date];
  }
  await setSharedIfChanged('meals', { byDate });
  return dayCount;
}

/* ===== 셔틀버스 시간표 =====
 * 학교 페이지 표가 rowspan(칸 병합)을 써서, 그냥 <td>를 줄 순서대로 읽으면 병합된 다음
 * 줄에서 칸이 하나씩 밀린다. 그래서 rowspan이 남아있는 칸은 다음 줄에도 같은 값을
 * "이어붙여" 채워주는 grid 방식으로 읽는다.
 */
function cellText(td) {
  if (!td) return '';
  return (td.textContent || '').replace(/\s+/g, ' ').trim();
}
function walkShuttleTable(table) {
  const rows = Array.from(table.querySelectorAll('tr')).filter((tr) => !tr.closest('thead'));
  const grid = [];
  const pending = {};
  rows.forEach((tr, rowIdx) => {
    grid[rowIdx] = grid[rowIdx] || [];
    let col = 0;
    const fillPending = () => {
      while (pending[col] && pending[col].remaining > 0) {
        grid[rowIdx][col] = pending[col].text;
        pending[col].remaining--;
        col++;
      }
    };
    fillPending();
    for (const cell of Array.from(tr.children)) {
      fillPending();
      const text = cellText(cell);
      const rowspan = parseInt(cell.getAttribute('rowspan') || '1', 10);
      grid[rowIdx][col] = text;
      if (rowspan > 1) pending[col] = { text, remaining: rowspan - 1 };
      col++;
      fillPending();
    }
  });
  return grid;
}
async function runShuttle() {
  const html = await fetchHtml(SHUTTLE_URL);
  if (!html || html.length < 500 || !/셔틀/.test(html)) {
    throw new Error('셔틀 페이지 응답이 예상과 다름');
  }
  const dom = new JSDOM(html).window.document;
  const tables = Array.from(dom.querySelectorAll('table'));
  if (tables.length < 3) throw new Error('셔틀 시간표를 찾지 못함');

  // 표 0: 평일 08:20~14:00, 표 1: 평일 14:10~21:00 — 두 개를 이어붙여 "평일" 한 목록으로.
  const weekday = [...walkShuttleTable(tables[0]), ...walkShuttleTable(tables[1])]
    .map((row) => ({ no: row[0] || '', school: row[1] || '', jochiwon: row[2] || '', osong: row[3] || '' }))
    .filter((r) => r.school || r.jochiwon || r.osong);

  // 표 2: "주말"이라고 캡션에 써있지만 본문 안내에 "일요일(토요일은 운행 없음)"이라고
  // 명시돼 있어 실제로는 일요일 전용 표다. 열도 다르다(오송역·비고 없음).
  const sunday = walkShuttleTable(tables[2])
    .map((row) => ({ no: row[0] || '', school: row[1] || '', station: row[2] || '' }))
    .filter((r) => r.school || r.station);

  // "NO. 36, 37, 38, 39 운휴" 같은 금요일 제외 안내를 본문에서 찾아, 해당 번호를 표시해둔다
  // (화면에는 NO를 안 보여줘도, 금요일 카운트다운 계산엔 필요).
  const bodyText = (dom.body && dom.body.textContent) || '';
  const fridayOffMatch = bodyText.match(/금요일은\s*NO\.?\s*([\d,\s]+)\s*운휴/);
  const fridayOffNos = fridayOffMatch
    ? fridayOffMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const data = { weekday, sunday, fridayOffNos, updatedAt: Date.now() };
  await setSharedIfChanged('shuttle', data);
  return weekday.length + sunday.length;
}

/* ===== 공휴일 (공공데이터포털 특일정보) ===== */
// 알림(평일 판정)과 셔틀(쉬는 구간 판정)이 같이 쓰는 값이라 한 곳에서만 만든다.
// 결과는 shared/holidays = { byYear: { "2026": ["2026-01-01", ...] }, updatedAt }.
//
// 임시공휴일처럼 갑자기 지정되는 날은 이 API에만 나오고 달력 계산으로는 알 수 없어서,
// 키가 있으면 항상 API 쪽을 우선한다. 키가 없거나 호출이 실패하면 아무것도 저장하지 않고
// (기존 문서를 그대로 두고) 앱 쪽 내장 표(notify/holidays.mjs의 FALLBACK)로 돌아간다.
async function fetchHolidayYear(year, key) {
  const dates = new Set();
  // 이 API는 월 단위로만 조회된다 — 한 해에 12번. 하루 1회만 도는 작업이라 부담은 없다.
  for (let month = 1; month <= 12; month++) {
    const url =
      `${HOLIDAY_API_URL}?serviceKey=${encodeURIComponent(key)}` +
      `&solYear=${year}&solMonth=${pad(month)}&numOfRows=50&_type=json`;
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error(`${year}-${pad(month)} HTTP ${res.status}`);
    const text = await res.text();
    // 인증키가 틀리면 200에 XML 에러 본문이 온다 — JSON.parse가 터지기 전에 먼저 걸러낸다.
    if (!text.trim().startsWith('{')) {
      throw new Error(`${year}-${pad(month)} JSON이 아닌 응답 (인증키 확인 필요)`);
    }
    const body = JSON.parse(text).response?.body;
    const raw = body?.items?.item;
    if (!raw) continue; // 그 달에 공휴일이 없으면 items가 빈 문자열로 온다
    // 항목이 1건이면 배열이 아니라 객체 하나로 온다.
    for (const it of Array.isArray(raw) ? raw : [raw]) {
      // isHoliday가 'Y'인 것만 진짜 쉬는 날이다(절기·잡절도 같은 API에 섞여 있다).
      if (it.isHoliday !== 'Y') continue;
      const s = String(it.locdate); // 20260101
      dates.add(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`);
    }
  }
  return [...dates].sort();
}

async function runHolidays() {
  const key = process.env.HOLIDAY_API_KEY;
  if (!key) throw new Error('HOLIDAY_API_KEY 없음 — 내장 표로 동작합니다');
  // 올해와 내년. 연말에 내년 일정을 보는 경우가 있어서 두 해를 같이 받아둔다.
  const thisYear = kstNow().getUTCFullYear();
  const byYear = {};
  for (const year of [thisYear, thisYear + 1]) {
    const list = await fetchHolidayYear(year, key);
    // 한 해에 공휴일이 10일 미만이면 파싱이 깨진 것으로 보고 통째로 버린다 —
    // 빈 목록을 저장하면 "공휴일이 하나도 없는" 상태가 돼서 버그가 조용히 퍼진다.
    if (list.length < 10) throw new Error(`${year}년 공휴일 ${list.length}건 — 응답이 이상함`);
    byYear[String(year)] = list;
  }
  await setSharedIfChanged('holidays', { byYear, updatedAt: Date.now() });
  return Object.values(byYear).reduce((n, v) => n + v.length, 0);
}

async function main() {
  const ref = db.collection('shared').doc('fetchState');
  const snap = await ref.get();
  const st = snap.exists ? snap.data() : {};
  const doneSlots = new Set(st.doneSlots || []);
  const next = {};
  const newSlots = [];

  const today = kstDateStr();

  // 학과 공지 — 매일 00:00, 12:00
  for (const [h, m] of [[0, 0], [12, 0]]) {
    const slot = `notice_${today}_${pad(h)}${pad(m)}`;
    if (doneSlots.has(slot) || !isDue(h, m)) continue;
    try {
      const n = await runDeptNotices();
      console.log(`학과 공지 갱신 완료 (${pad(h)}:${pad(m)} 슬롯) — ${n}건`);
    } catch (e) {
      console.warn(`학과 공지 갱신 실패 (${pad(h)}:${pad(m)} 슬롯):`, e.message);
    }
    // 성공/실패와 무관하게 이 슬롯은 소진 처리 (다음 슬롯에서 다시 시도)
    newSlots.push(slot);
  }

  // 공식 학사일정 — 매일 00:10. 브라우저 쪽 CORS 프록시가 죽어 있어도 여기는 영향받지 않는다.
  {
    const slot = `officialSchedule_${today}_0010`;
    if (!doneSlots.has(slot) && isDue(0, 10)) {
      try {
        const n = await runOfficialSchedule();
        console.log(`공식 학사일정 갱신 완료 (00:10 슬롯) — 신규 ${n}건`);
      } catch (e) {
        console.warn('공식 학사일정 갱신 실패 (00:10 슬롯):', e.message);
      }
      newSlots.push(slot);
    }
  }

  // 셔틀버스 시간표 — 자주 안 바뀌는 정보라 학사일정처럼 하루 한 번, 00:20에.
  {
    const slot = `shuttle_${today}_0020`;
    if (!doneSlots.has(slot) && isDue(0, 20)) {
      try {
        const n = await runShuttle();
        console.log(`셔틀버스 시간표 갱신 완료 (00:20 슬롯) — ${n}건`);
      } catch (e) {
        console.warn('셔틀버스 시간표 갱신 실패 (00:20 슬롯):', e.message);
      }
      newSlots.push(slot);
    }
  }

  // 공휴일 — 셔틀과 같은 이유로 하루 한 번, 00:30에. 임시공휴일이 갑자기 지정되는 일이
  // 있어서 "한 번 받아두면 끝"이 아니라 매일 다시 받는다.
  {
    const slot = `holidays_${today}_0030`;
    if (!doneSlots.has(slot) && isDue(0, 30)) {
      try {
        const n = await runHolidays();
        console.log(`공휴일 갱신 완료 (00:30 슬롯) — ${n}일`);
      } catch (e) {
        console.warn('공휴일 갱신 실패 (00:30 슬롯):', e.message);
      }
      newSlots.push(slot);
    }
  }

  // 학식 — 평일 10:00 → 10:30 → 11:00 → 12:00, 한 번 성공하면 그 주는 더 시도하지 않음.
  //
  // 원래 월요일에만 시도했는데, 월요일이 공휴일이거나 학교 쪽 업로드가 늦어지면 그 주 내내
  // 식단이 비어 보였다. 그래서 요일을 가리지 않고 평일마다 시도하되, 성공하면 그 주(월요일 기준)는
  // 더 부르지 않으므로 실제 요청 수는 거의 늘지 않는다.
  const monday = thisMondayStr();
  const weekday = kstNow().getUTCDay();
  // 공휴일에는 학식을 안 하고 식단도 안 올라오므로 시도하지 않는다 — 월요일이 공휴일이면 화요일에,
  // 월·화가 다 공휴일이면 수요일에 같은 루틴이 돈다(이번 주 식단을 못 받았으면 쉬는 날 다음 평일마다 계속).
  let isWeekday = weekday >= 1 && weekday <= 5;
  if (isWeekday && st.mealWeekOk !== monday) {
    // 읽기 절약: 이번 주 식단을 아직 못 받은 평일에만 공휴일 문서를 읽는다.
    let holidayDoc = null;
    try {
      const hs = await db.collection('shared').doc('holidays').get();
      holidayDoc = hs.exists ? hs.data() : null;
    } catch (e) {
      console.warn('공휴일 문서 읽기 실패 — 내장 표로 판단:', e.message);
    }
    isWeekday = !isHoliday(holidayDoc, today);
  }
  if (isWeekday && st.mealWeekOk !== monday) {
    // GitHub Actions 크론은 "매시 정각"으로 적어도 실제로는 몇 시간 간격으로만 돈다(2026-10-06에는
    // 08:34 다음 실행이 12시 넘어서였다). 10:00±25분 같은 좁은 슬롯은 통째로 건너뛰기 일쑤라서,
    // 09~22시 사이 아무 때나 실행되면 시간당 한 번만 시도한다(성공하면 그 주는 종료).
    const hourNow = kstNow().getUTCHours();
    const slot = `meal_${today}_h${pad(hourNow)}`;
    if (hourNow >= 9 && hourNow <= 22 && !doneSlots.has(slot)) {
      try {
        const c = await runMeals();
        console.log(`학식 갱신 완료 (${pad(hourNow)}시) — ${c}일치`);
        next.mealWeekOk = monday; // 성공했으니 이번 주는 여기서 종료
      } catch (e) {
        console.warn(`학식 갱신 실패 (${pad(hourNow)}시):`, e.message);
      }
      newSlots.push(slot);
    }
  }

  // 밥집 제안: 하루에 한 번만 모은다
  if (st.foodInboxDay !== today) {
    try {
      console.log(`밥집 제안 ${await sweepFoodSuggestions(db)}건을 제안함으로 옮김`);
      next.foodInboxDay = today;
    } catch (e) {
      console.warn('밥집 제안 모으기 실패:', e.message);
    }
  }

  if (newSlots.length || Object.keys(next).length) {
    await ref.set(
      {
        // 최근 40개만 유지 — 슬롯 키는 날짜가 들어가서 계속 새로 생긴다
        doneSlots: [...doneSlots, ...newSlots].slice(-40),
        updatedAt: Date.now(),
        ...next,
      },
      { merge: true }
    );
  } else {
    console.log('실행할 슬롯 없음 — 종료');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
