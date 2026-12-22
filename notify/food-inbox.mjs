// 학생이 밥집 지도에서 보낸 제안(foodSuggestions/{id})을 하루 한 번 모아 제안함 문서 하나(shared/foodInbox)로 옮긴다.
// 학생회 앱은 이 문서 하나만 읽고, 승인한 내용은 shared/foodPatch에 쌓여 모두의 지도에 반영된다.
// 한 사람이 쌓아 둘 수 있는 제안은 10개(문서 이름이 uid_0 ~ uid_9)라서, 옮기면서 지워야 다음 제안을 보낼 수 있다.
import { readPlace } from './place-link.mjs';

const MAX_INBOX = 400;   // 문서 하나의 한도(1MB)를 넘지 않게. 넘치면 처리될 때까지 원래 자리에 남겨 둔다.

export async function sweepFoodSuggestions(db, read = readPlace, gap = 1500) {
  const first = await db.collection('foodSuggestions').limit(200).get();
  if (first.empty) return 0;
  const inboxRef = db.collection('shared').doc('foodInbox');
  // 가게 추가에 네이버 링크가 붙어 있으면 그 가게 정보를 읽어 함께 넣는다(하루 최대 20개, 사이를 띄워서)
  const found = new Map();
  for (const d of first.docs.filter((x) => x.data().type === 'add' && /naver/.test(x.data().link || '')).slice(0, 20)) {
    const f = await read(d.data().link);
    if (f) found.set(`${d.id}_${d.data().createdAt}`, f);
    await new Promise((r) => setTimeout(r, gap));
  }
  // 제안함에 넣는 것과 원본을 지우는 것을 한 번에 — 중간에 실패해도 제안이 사라지거나 두 번 들어가지 않는다.
  return db.runTransaction(async (tx) => {
    const [inbox, ...docs] = await tx.getAll(inboxRef, ...first.docs.map((d) => d.ref));
    const list = (inbox.exists && inbox.data().list) || [];
    const take = docs.filter((d) => d.exists).slice(0, Math.max(0, MAX_INBOX - list.length));
    if (!take.length) return 0;
    const items = take.map((d) => ({ ...d.data(), id: `${d.id}_${d.data().createdAt}` })).map((x) => (found.has(x.id) ? { ...x, found: found.get(x.id) } : x)).sort((a, b) => a.createdAt - b.createdAt);
    tx.set(inboxRef, { list: [...list, ...items] }, { merge: true });
    take.forEach((d) => tx.delete(d.ref));
    tx.set(db.collection('shared').doc('ver'), { foodInbox: Date.now() }, { merge: true });
    return items.length;
  });
}
