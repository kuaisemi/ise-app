import { isRestDay } from './holidays.mjs';

// 학사일정으로 "오늘이 방학인가" 판정 — 순수 함수(네트워크 없음).
// 학사일정에는 방학이 기간이 아니라 하루짜리 표시("방학 시작", "방학 종료", "개강")로 들어 있다.
// 그래서 날짜순으로 표시를 훑어, 오늘 이전(오늘 포함)의 마지막 표시가 "시작"이면 방학 중으로 본다.
//   시작: 제목에 "방학"이 있고 종료 말(종료·끝·마감)이 없는 일정 (기간이 있으면 그 기간 안은 무조건 방학)
//   종료: 제목에 "방학"+종료 말, 또는 "개강"·"개학"(제목에 "계절"이 든 계절학기·계절수업 개강은 제외)
// 방학 시작일 당일부터, 종료/개강일 당일은 방학이 아닌 것으로 본다.
const END_WORDS = /종료|끝|마감|종강/;
// 제목은 교직원이 직접 쓰므로 띄어쓰기·전각/반각 차이를 없애고 비교한다("겨울 방학 시작" = "겨울방학시작").
const norm = (t) => String(t).normalize('NFKC').replace(/\s+/g, '');

export function isVacationOn(events, dateStr) {
  const marks = [];
  for (const e of events || []) {
    if (!e || e.deleted || !e.startDate || !e.title) continue;
    const t = norm(e.title);
    const end = e.endDate || e.startDate;
    if (e.category === 'vacation' && end > e.startDate && e.startDate <= dateStr && dateStr <= end) return true; // 기간으로 적힌 방학
    if (/방학/.test(t)) marks.push({ d: e.startDate, start: !END_WORDS.test(t) });
    else if (/개강|개학/.test(t) && !/계절/.test(t)) marks.push({ d: e.startDate, start: false });
  }
  marks.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : (a.start ? 1 : 0) - (b.start ? 1 : 0)));
  let on = false, last = null;
  for (const m of marks) { if (m.d > dateStr) break; on = m.start; last = m; }
  // 학사일정이 아직 안 올라왔거나 제목이 달라 못 읽으면(오늘 앞 120일 안에 표시가 없으면) 내장 규칙으로 판단한다.
  // 한 학기·방학은 어느 쪽도 120일을 넘지 않으므로, 표시가 정상이면 항상 그 안에 마지막 표시가 있다.
  if (!last || dayDiff(last.d, dateStr) > 120) return fallbackVacation(dateStr);
  return on;
}

function dayDiff(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000); }
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
// 주말이나 공휴일이면 쉬는 날이 아닐 때까지 하루씩 미룬 날짜(개강 규칙). 공휴일은 notify/holidays.mjs의 내장 표로 본다.
function nextWeekday(y, m, d) {
  let t = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 10 && isRestDay(null, ymd(t)); i++) t += 86400000;
  return ymd(t);
}
// 이 날(월·일) 이후 첫 월요일 — 기말고사 다음 주 시작으로 본다.
function mondayOnOrAfter(y, m, d) {
  let t = Date.UTC(y, m - 1, d);
  t += ((8 - new Date(t).getUTCDay()) % 7) * 86400000;
  return ymd(t);
}
// 내장 규칙(사용자 설명, 근사값): 개강 3/2·9/1(주말이면 다음 월요일), 겨울방학은 12/20 이후 첫 월요일부터,
// 여름방학은 6/20 이후 첫 월요일부터, 방학은 개강 전날까지.
export function fallbackVacation(dateStr) {
  const y = Number(dateStr.slice(0, 4));
  const ranges = [
    [mondayOnOrAfter(y - 1, 12, 20), nextWeekday(y, 3, 2)],   // 지난 겨울방학 ~ 올해 1학기 개강 전
    [mondayOnOrAfter(y, 6, 20), nextWeekday(y, 9, 1)],        // 여름방학 ~ 2학기 개강 전
    [mondayOnOrAfter(y, 12, 20), nextWeekday(y + 1, 3, 2)],   // 올해 겨울방학 ~ 내년 개강 전
  ];
  return ranges.some(([a, b]) => dateStr >= a && dateStr < b);
}
