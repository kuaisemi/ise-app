// 학생이 제안에 붙인 네이버 지도 링크를 열어 가게 이름·주소·위치·영업시간을 읽는다.
// 하루 한 번, 제안된 링크만 한 번씩 천천히 연다. 막히거나 형식이 바뀌면 그냥 null — 학생이 적은 내용만으로 진행한다.
// 카카오맵은 서버 접속을 막아 두어 열지 않는다.
const HOSTS = new Set(['naver.me', 'map.naver.com', 'm.map.naver.com', 'm.place.naver.com', 'pcmap.place.naver.com']);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const placeId = (u) => (u.match(/\/(?:place|restaurant|cafe|hairshop|accommodation)\/(\d{5,})/) || u.match(/[?&](?:id|pinId)=(\d{5,})/) || [])[1] || null;
const okUrl = (u) => u.protocol === 'https:' && HOSTS.has(u.hostname);   // 정해진 주소가 아니면 절대 열지 않는다
const get = (u) => fetch(u, { redirect: 'manual', headers: { 'user-agent': UA, 'accept-language': 'ko' }, signal: AbortSignal.timeout(12000) });

async function findId(link) {
  let u = new URL(link);
  for (let i = 0; i < 5; i++) {
    if (!okUrl(u)) return null;
    const id = placeId(u.href);
    if (id) return id;
    const loc = (await get(u)).headers.get('location');
    if (!loc) return null;
    u = new URL(loc, u);
  }
  return null;
}

function apollo(html) {
  const at = html.indexOf('__APOLLO_STATE__');
  if (at < 0) return null;
  const s = html.slice(html.indexOf('{', at));
  let depth = 0, str = false;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (str) { if (c === '\\') k++; else if (c === '"') str = false; }
    else if (c === '"') str = true;
    else if (c === '{') depth++;
    else if (c === '}' && !--depth) return JSON.parse(s.slice(0, k + 1));
  }
  return null;
}

// 요일별 시간 → "월~금 11:00~21:00 / 토 12:00~20:00", 쉬는 날·브레이크 → 메모
export function formatHours(rows) {
  const D = ['월', '화', '수', '목', '금', '토', '일'], by = {}, br = {}, off = [];
  for (const r of rows || []) {
    const days = r.day === '매일' ? D : D.includes((r.day || '')[0]) ? [r.day[0]] : [];
    for (const d of days) {
      if (r.businessHours && r.businessHours.start) by[d] = `${r.businessHours.start}~${r.businessHours.end}`;
      else if (/휴무/.test(r.description || '')) off.push(d);
      const b = (r.breakHours || [])[0];
      if (b && b.start) br[d] = `${b.start}~${b.end}`;
    }
  }
  const group = (m) => {
    const out = [];
    D.forEach((d, i) => { const l = out[out.length - 1]; if (!m[d]) return; if (l && l.v === m[d] && l.to === i - 1) l.to = i; else out.push({ v: m[d], from: i, to: i }); });
    return out.map((g) => `${g.to - g.from === 6 ? '매일' : g.from === g.to ? D[g.from] : D[g.from] + '~' + D[g.to]} ${g.v}`).join(' / ');
  };
  const breaks = [...new Set(Object.values(br))];
  return { hours: group(by), memo: [off.length && `매주 ${off.join('·')} 휴무`, breaks.length && `브레이크타임 ${breaks.length === 1 ? breaks[0] : group(br)}`].filter(Boolean).join(' · ') };
}

const CAT = [[/편의점/, '편의점'], [/베이커리|제과|도넛|케이크|빵/, '베이커리'], [/카페|커피|디저트|빙수/, '카페'], [/술집|호프|포차|이자카야|맥주|요리주점|바\(BAR\)|와인/, '술집'], [/중식|중국|마라|양꼬치/, '중식'],
  [/일식|초밥|돈가스|라멘|우동|일본/, '일식'], [/양식|이탈리|스파게티|파스타|스테이크|피자|햄버거|브런치/, '양식'], [/분식|떡볶이|김밥|토스트/, '분식'], [/한식|국밥|고기|구이|찌개|탕|국수|냉면|백반|족발|보쌈|치킨|닭|해물|생선|곱창|순대|죽/, '한식']];

// onFail(이유): 'bad-link' 링크가 가게가 아님, 'busy' 네이버가 잠시 막음(429 등), 'format' 페이지 형식이 바뀜, 'error' 그 밖
export async function readPlace(link, onFail = () => {}) {
  try {
    const id = await findId(link);
    if (!id) { onFail('bad-link'); return null; }
    let u = new URL(`https://m.place.naver.com/place/${id}/home`), res;
    for (let i = 0; i < 4; i++) {
      if (!okUrl(u)) return null;
      res = await get(u);
      const loc = res.headers.get('location');
      if (!loc) break;
      u = new URL(loc, u);
    }
    if (!res.ok) { console.warn('네이버 응답', res.status); onFail(res.status === 404 ? 'bad-link' : 'busy'); return null; }
    const a = apollo(await res.text());
    const base = a && a[Object.keys(a).find((k) => k.startsWith('PlaceDetailBase'))];
    if (!base || !base.name) { onFail('format'); return null; }
    const root = a.ROOT_QUERY || {}, det = root[Object.keys(root).find((k) => k.startsWith('placeDetail('))] || {};
    const nb = (det.newBusinessHours || []).find((x) => x && x.businessHours);
    const m = (base.roadAddress || '').match(/([가-힣]+[가-힣0-9]*(?:로|길))\s*(\d+(?:-\d+)?)(.*)$/);
    const lat = Number(base.coordinate && base.coordinate.y), lon = Number(base.coordinate && base.coordinate.x);
    const cat = (CAT.find(([re]) => re.test(base.category || '')) || [])[1];
    const bare = (t) => String(t).replace(/\s/g, '');
    const rest = m ? m[3].trim().slice(0, 60) : '', floor = bare(rest) === bare(base.name) ? '' : rest;   // 주소 뒤에 가게 이름만 적힌 경우는 뺀다
    return { name: String(base.name).slice(0, 60), addr: m ? `${m[1]} ${m[2]}` : '', floor,
      ...(lat && lon ? { lat, lon } : {}), ...(cat ? { cat } : {}), ...formatHours(nb && nb.businessHours) };
  } catch (e) {
    console.warn('링크 읽기 실패:', e.message);
    onFail('error');
    return null;
  }
}
