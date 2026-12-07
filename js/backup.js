// 노트 자동 백업 — 이 기기 안에 날짜별로 하나씩, 14일치 (v5.24)
//
// 왜: v5.18~v5.23 에 첫 자동 저장 뒤의 입력이 저장되지 않는 버그가 있었고, 드라이브 동기화는
// 토큰이 한 시간이라 한 달 가까이 멈춰 있었다. 백업이 하나도 없어 3주치 노트를 잃었다.
// 날짜별로 떠 두면 오늘 무엇이 잘못돼도 어제의 노트는 남는다.
//
// 어디에: IndexedDB. localStorage 는 노트 본체가 쓰고 있고(한도 5MB),
// Cache Storage 는 sw.js 가 배포 때마다 VER·DATA 말고는 지운다.
//
// 언제: 노트가 저장소에 쓰일 때마다(합치기 포함) 3초 모았다가 오늘 칸을 덮어쓴다.
// 앱을 열 때도 한 번 — 지난번 끝 상태가 오늘 칸의 출발점이 된다.

const DB = "biblenote-backup";
const STORE = "daily";
const KEEP = 14;

let snap = null;          // () => 내보낼 JSON 문자열
let timer = null;

function open() {
  return new Promise((ok, no) => {
    if (!("indexedDB" in globalThis)) return no(new Error("IndexedDB 없음"));
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => ok(req.result);
    req.onerror = () => no(req.error);
  });
}

function tx(mode, fn) {
  return open().then((db) => new Promise((ok, no) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); ok(out && "result" in out ? out.result : undefined); };
    t.onerror = t.onabort = () => { db.close(); no(t.error); };
  }));
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 지금 노트를 오늘 칸에 쓰고, 14일보다 오래된 칸을 지운다 */
export async function backupNow() {
  if (!snap) return;
  const json = snap();
  const count = (JSON.parse(json).notes || []).length;
  const key = today();
  await tx("readwrite", (s) => s.put({ at: Date.now(), count, json }, key));
  const keys = (await tx("readonly", (s) => s.getAllKeys())) || [];
  const old = keys.sort().reverse().slice(KEEP);
  if (old.length) await tx("readwrite", (s) => { for (const k of old) s.delete(k); });
}

/** 저장될 때마다 부른다 — 3초 모았다가 한 번 */
export function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => backupNow().catch((e) => console.error("자동 백업 실패", e)), 3000);
}

/** 백업 목록 — [{ day, at, count }] 최근 것이 앞 */
export async function list() {
  const out = [];
  await tx("readonly", (s) => {
    const req = s.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return;
      out.push({ day: c.key, at: c.value.at, count: c.value.count });
      c.continue();
    };
  });
  return out.sort((a, b) => (a.day < b.day ? 1 : -1));
}

/** 그날 백업의 JSON 문자열 (내보내기 파일과 같은 모양) */
export function get(day) {
  return tx("readonly", (s) => s.get(day)).then((v) => (v ? v.json : null));
}

export function initBackup(getSnapshot) {
  snap = getSnapshot;
  backupNow().catch((e) => console.error("자동 백업 실패", e));
}
