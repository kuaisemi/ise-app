// 예전 앱이 전교생 공용 문서(shared/calendarEvents)에 섞어 저장한 개인 일정을 본인 문서(personalEvents/{uid})로 옮긴다.
// 예전에는 본인 앱이 접속할 때 직접 옮겼는데, 그러려면 학생에게 학사일정 전체의 쓰기 권한을 열어 둬야 했다.
// 이제 공용 문서는 학생회만 쓸 수 있고 이동은 서버(Admin SDK)가 한다. 옮길 게 없으면 문서 하나만 읽고 끝난다.

// public/index.html의 isPersonalEvent와 같은 규칙 — 한쪽을 고치면 다른 쪽도 고친다.
export function isPersonalEvent(ev) {
  if (!ev || ev.category === 'council') return false;
  if (ev.source === 'personal') return true;
  return !ev.source && ev.category === 'exam';
}

// uidOf(학번) → uid 또는 null(탈퇴 등으로 계정이 없음). 주인을 못 찾은 일정은 지우지 않고 그대로 둔다.
export async function movePersonalEvents(db, uidOf) {
  const ref = db.collection('shared').doc('calendarEvents');
  const first = await ref.get();
  const pick = (snap) => ((snap.exists && snap.data().events) || []).filter((e) => e && !e.deleted && e.id && e.authorId && isPersonalEvent(e));
  const found = pick(first);
  if (!found.length) return { moved: 0, left: 0 };

  const keyOf = (e) => `${e.authorId}|${e.id}`;   // data()는 부를 때마다 새 객체를 주므로 객체가 아니라 값으로 비교한다
  const uids = new Map();
  for (const sid of new Set(found.map((e) => String(e.authorId)))) uids.set(sid, await uidOf(sid));

  // 내 문서에 넣는 것과 공용 문서에서 빼는 것을 한 트랜잭션으로 묶는다 — 중간에 실패해도 일정이 사라지지 않는다.
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const byUid = new Map();
    let left = 0;
    for (const e of pick(snap)) {
      const uid = uids.get(String(e.authorId));
      if (!uid) { left++; continue; }
      if (!byUid.has(uid)) byUid.set(uid, []);
      byUid.get(uid).push(e);
    }
    if (!byUid.size) return { moved: 0, left };
    const refs = [...byUid.keys()].map((u) => db.collection('personalEvents').doc(u));
    const mine = await tx.getAll(...refs);
    const movedItems = new Set();
    mine.forEach((s, i) => {
      const cur = (s.exists && s.data().events) || [];
      const have = new Set(cur.map((e) => e && e.id));
      const legacy = byUid.get(refs[i].id);
      const add = legacy.filter((e) => !have.has(e.id));
      if (add.length) tx.set(refs[i], { events: [...cur, ...add], updatedAt: Date.now() }, { merge: true });
      legacy.forEach((e) => movedItems.add(keyOf(e)));
    });
    tx.set(ref, { events: snap.data().events.filter((e) => !(e && !e.deleted && isPersonalEvent(e) && movedItems.has(keyOf(e)))) }, { merge: true });
    tx.set(db.collection('shared').doc('ver'), { calendarEvents: Date.now() }, { merge: true });
    return { moved: movedItems.size, left };
  });
}
