import { initData, getBook, BOOKS, VERSIONS, bookMeta, versionMeta, refLabel, headingAt } from "./data.js";
import { buildAliases, parseRef } from "./parser.js";
import { loadSettings, saveSettings, loadHistory, saveHistory } from "./store.js";
import { renderOffline } from "./offline.js";
import { initFind, openFind } from "./search.js";
import * as Notes from "./notes.js";
import { initNoteEdit, openNote, isEditing, resumeNote, editingId, flushNote } from "./noteedit.js";
import { onSwipe } from "./swipe.js";
import { initVerseNotes, openVerseNotes, refreshVerseNotes } from "./versenotes.js";
import { initNotesIO, paintUsage, paintBackups } from "./notesio.js";
import { initDriveSync, paintDrive } from "./drivesync.js";
import { initBackup, schedule as scheduleBackup } from "./backup.js";

const APP_VERSION = "v5.24"; // ★ 배포할 때 sw.js 의 VER 과 함께 올린다 (설정 시트 오른쪽 위에 보인다)
                             // ★ v50 까지는 정수, 이후 v5.01, v5.02 … 방식 (사용자 결정, 2026-09-03)
const $ = (id) => document.getElementById(id);
let TOP_OFFSET = 72; // 상단바 아래 본문 기준선(px) — syncBarMetrics()가 실제 바 높이로 갱신

let settings, hist;
let paneA, paneB, active;
let curRef = { b: 1, c: 1, v: 1 };
let savePosTimer = null;
let reloadPending = false;   // 새 버전이 왔지만 노트를 쓰는 중이라 미룬 새로고침

/* ================= Pane ================= */
class Pane {
  constructor(rootEl, version) {
    this.root = rootEl;
    this.content = rootEl.querySelector(".content");
    this.version = version;
    this.pair = null;        // 절 단위 비교: 함께 그릴 두 번째 번역본 (compare + vbreak 일 때만)
    this.loaded = [];        // 연속 로드된 책 번호
    this.busy = false;
    this.suppressUntil = 0;
    this._raf = false;
    this._lastST = 0;
    this.root.addEventListener("scroll", () => this.onScroll(), { passive: true });
    for (const ev of ["pointerdown", "wheel", "touchstart"])
      this.root.addEventListener(ev, () => { active = this; }, { passive: true });
    this.root.addEventListener("click", (e) => {
      // 절 번호를 탭하면 어느 절이든 절 시트(노트+관주)가 열린다.
      // 문장 탭은 노트 있는 절만 — 관주는 94%의 절에 있어 문장 탭으로 열면
      // 스치기만 해도 시트가 뜬다 (관주_설계문서.md §3.1).
      const sp = e.target.closest && e.target.closest("span.v");
      if (!sp) return;
      if (!e.target.closest("sup") && !sp.classList.contains("noted")) return;
      const p = sp.closest("p.ch");
      const b = +p.dataset.b, c = +p.dataset.c, v = +sp.dataset.v;
      openVerseNotes(b, c, v, refLabel({ b, c, v }));
    });
    // 왼쪽으로 쓸면 노트 쪽으로 — 쓰던 노트가 있으면 그리로(커서 그대로),
    // 없으면 노트 목록. 하단 노트 버튼과 짝이다: 버튼은 새로, 스와이프는 이어서.
    onSwipe(this.root, {
      left: () => {
        if (isEditing()) { resumeNote(); return; }
        openSheet($("sheetFind"));
        openFind(active.version, { tab: "note", focus: false });
      },
      enabled: () => !matchMedia("(min-width: 820px)").matches
                     && SHEETS.every((id) => $(id).hidden),
    });
  }

  async buildBook(b) {
    // 절 단위 비교(pair)면 두 번역본을 같이 받아 절마다 A·B 를 번갈아 그린다.
    // 장·절 수가 다를 수 있어(합절 등) 긴 쪽을 기준으로 돌고, 없는 절은 빈 칸으로 둔다.
    const [data, data2] = await Promise.all([getBook(this.version, b), this.pair ? getBook(this.pair, b) : null]);
    const meta = bookMeta(b);
    const sec = document.createElement("section");
    sec.className = "book";
    sec.dataset.b = b;
    const h = document.createElement("h2");
    h.className = "bk";
    const lang = versionMeta(this.version).lang;
    h.textContent = lang === "en" ? meta.en : meta.ko;
    sec.append(h);
    const nch = Math.max(data.chapters.length, data2 ? data2.chapters.length : 0);
    for (let ci = 0; ci < nch; ci++) {
      const verses = data.chapters[ci] || [];
      const verses2 = data2 ? (data2.chapters[ci] || []) : null;
      const p = document.createElement("p");
      const cn = ci + 1;
      p.className = "ch" + (cn >= 100 ? " c3" : cn >= 10 ? " c2" : "");
      p.dataset.b = b;
      p.dataset.c = cn;
      const nv = Math.max(verses.length, verses2 ? verses2.length : 0);
      for (let vi = 0; vi < nv; vi++) {
        const t = vi < verses.length ? verses[vi] : null;
        // 단락 제목(한글: 개역개정, 영문: BSB 소제목) — 항상 그려 두고 설정(noheads)으로 숨긴다.
        // 조판 토글에 재렌더가 필요 없도록.
        const hd = headingAt(b, cn, vi + 1, lang);
        if (hd) {
          const h = document.createElement("span");
          h.className = "hd";
          h.textContent = hd;
          p.append(h);
        }
        const s = document.createElement("span");
        s.className = "v" + (t == null ? " miss" : "")
                          + (Notes.hasNoteAt(b, cn, vi + 1) ? " noted" : "");
        s.dataset.v = vi + 1;
        const sup = document.createElement("sup");
        sup.textContent = vi + 1;
        const text = t == null ? " " : t + " ";
        // 절 번호가 줄 끝에 혼자 남지 않도록 첫 어절(최대 5자)과 한 덩어리로 묶는다
        const sp = text.indexOf(" ");
        const cut = Math.min(sp === -1 ? text.length : sp, 5);
        const head = document.createElement("span");
        head.className = "vh";
        head.append(sup, document.createTextNode(text.slice(0, cut)));
        if (verses2) {
          // 절 단위 비교: A 줄(.va, 번호 포함) 아래 B 줄(.vb). 절 번호는 A 에만 — 같은 절이다.
          const va = document.createElement("span");
          va.className = "va";
          va.append(head, document.createTextNode(text.slice(cut)));
          const t2 = vi < verses2.length ? verses2[vi] : null;
          const vb = document.createElement("span");
          vb.className = "vb" + (t2 == null ? " miss" : "");
          vb.textContent = t2 == null ? "—" : t2;
          s.append(va, vb);
        } else {
          s.append(head, document.createTextNode(text.slice(cut)));
        }
        p.append(s);
      }
      sec.append(p);
    }
    return sec;
  }

  findVerse(b, c, v) {
    return this.content.querySelector(
      `p.ch[data-b="${b}"][data-c="${c}"] span.v[data-v="${v}"]`);
  }

  scrollToVerse(b, c, v, { flash = false } = {}) {
    const span = this.findVerse(b, c, v);
    if (!span) return false;
    const delta = span.getBoundingClientRect().top - this.root.getBoundingClientRect().top - TOP_OFFSET;
    this.suppressUntil = performance.now() + 250;
    this.root.scrollTop += delta;
    if (flash) {
      span.classList.remove("flash");
      void span.offsetWidth;
      span.classList.add("flash");
    }
    return true;
  }

  async jump(b, c, v, opts = {}) {
    if (!this.loaded.includes(b)) {
      this.busy = true;
      try {
        const sec = await this.buildBook(b);
        this.content.replaceChildren(sec);
        this.loaded = [b];
      } finally { this.busy = false; }
    }
    this.scrollToVerse(b, c, v, opts);
  }

  async setVersion(code) {
    const anchor = (this === active && this.topRef()) || curRef;
    this.version = code;
    this.loaded = [];
    this.content.replaceChildren();
    await this.jump(anchor.b, anchor.c, anchor.v);
  }

  /** 절 단위 비교의 짝 번역본을 바꾼다 (null 이면 혼자). 본문을 다시 그린다. */
  async setPair(code) {
    const anchor = (this === active && this.topRef()) || curRef;
    this.pair = code;
    this.loaded = [];
    this.content.replaceChildren();
    await this.jump(anchor.b, anchor.c, anchor.v);
  }

  // 현재 화면 최상단에 보이는 절
  topRef() {
    const base = this.root.getBoundingClientRect().top + TOP_OFFSET;
    let target = null;
    for (const p of this.content.querySelectorAll("p.ch")) {
      if (p.getBoundingClientRect().bottom > base) { target = p; break; }
    }
    if (!target) return null;
    const b = +target.dataset.b, c = +target.dataset.c;
    for (const s of target.children) {
      if (s.tagName === "SPAN" && s.dataset.v && s.getBoundingClientRect().bottom > base)
        return { b, c, v: +s.dataset.v };    // 단락 제목 span(.hd)에는 data-v 가 없다
    }
    return { b, c, v: 1 };
  }

  async maybeExtend() {
    if (this.busy || !this.loaded.length) return;
    const st = this.root.scrollTop, sh = this.root.scrollHeight, ch = this.root.clientHeight;
    if (st < 1500 && this.loaded[0] > 1) {
      this.busy = true;
      try {
        const b = this.loaded[0] - 1;
        const sec = await this.buildBook(b);
        const prev = this.root.scrollHeight;
        this.content.prepend(sec);
        this.loaded.unshift(b);
        this.suppressUntil = performance.now() + 250;
        this.root.scrollTop += this.root.scrollHeight - prev;
        this.prune("tail");
        remarkDraft();
      } finally { this.busy = false; }
    } else if (sh - st - ch < 1500 && this.loaded[this.loaded.length - 1] < 66) {
      this.busy = true;
      try {
        const b = this.loaded[this.loaded.length - 1] + 1;
        const sec = await this.buildBook(b);
        this.content.append(sec);
        this.loaded.push(b);
        this.prune("head");
        remarkDraft();
      } finally { this.busy = false; }
    }
  }

  prune(side) {
    while (this.loaded.length > 3) {
      if (side === "head") {
        const sec = this.content.querySelector(`section.book[data-b="${this.loaded[0]}"]`);
        if (!sec) break;
        const h = sec.offsetHeight;
        sec.remove();
        this.loaded.shift();
        this.suppressUntil = performance.now() + 250;
        this.root.scrollTop -= h;
      } else {
        const sec = this.content.querySelector(`section.book[data-b="${this.loaded[this.loaded.length - 1]}"]`);
        if (!sec) break;
        sec.remove();
        this.loaded.pop();
      }
    }
  }

  onScroll() {
    if (this._raf) return;
    this._raf = true;
    requestAnimationFrame(() => {
      this._raf = false;
      const suppressed = performance.now() < this.suppressUntil;
      this.maybeExtend();
      if (suppressed || this !== active) return;
      const ref = this.topRef();
      if (!ref) return;
      curRef = ref;
      updateLoc(ref);
      schedSavePos();
      if (settings.mode === "compare") syncOther(this, ref);
    });
  }
}

/* ================= 동기 스크롤 ================= */
async function syncOther(pane, ref) {
  const other = pane === paneA ? paneB : paneA;
  if (other.root.hidden || other.busy) return;
  if (!other.loaded.includes(ref.b)) {
    await other.jump(ref.b, ref.c, ref.v);
    return;
  }
  // 같은 절이 없으면(합절 등) 가장 가까운 이전 절로
  let v = ref.v;
  while (v > 1 && !other.findVerse(ref.b, ref.c, v)) v--;
  other.scrollToVerse(ref.b, ref.c, v);
}

/* ================= 이동/히스토리 =================
   기록은 "머물렀던 자리"의 목록이고 hist.idx가 현재 자리다.
   자리를 떠나기 직전에 실제로 보고 있던 절을 그 자리에 적어 두므로,
   되돌아오면 검색하던 그 지점으로, 다시 앞으로 가면 떠나온 지점으로 온다. */
async function jumpTo(ref, opts = {}) {
  const to = { b: ref.b, c: ref.c, v: ref.v };
  if (opts.push !== false) pushHistory(to, curRef);
  curRef = to;
  await paneA.jump(to.b, to.c, to.v, { flash: true });
  if (settings.mode === "compare" && !interleaved()) await paneB.jump(to.b, to.c, to.v, { flash: true });
  updateLoc(curRef);
  addRecentBook(to.b);
  schedSavePos();
  remarkDraft();
}

const sameRef = (a, b) => !!a && !!b && a.b === b.b && a.c === b.c && a.v === b.v;

// 현재 항목에 '지금 보고 있는 절'을 적어 둔다 (삼각형 이동·스크롤한 만큼 반영)
function stampCurrent(ref) {
  const e = hist.entries[hist.idx];
  if (!e || !ref) return;
  e.b = ref.b; e.c = ref.c; e.v = ref.v;
}

function pushHistory(to, from) {
  if (!hist.entries.length) {
    // 첫 이동: 떠나온 자리를 먼저 넣어 둬야 되돌아올 곳이 생긴다
    hist.entries.push({ b: from.b, c: from.c, v: from.v, ts: Date.now() });
    hist.idx = 0;
  } else {
    stampCurrent(from);
  }
  if (sameRef(hist.entries[hist.idx], to)) {   // 제자리 이동
    saveHistory(hist);
    updateNavButtons();
    return;
  }
  hist.entries = hist.entries.slice(0, hist.idx + 1);
  hist.entries.push({ b: to.b, c: to.c, v: to.v, ts: Date.now() });
  if (hist.entries.length > 100) hist.entries.shift();
  hist.idx = hist.entries.length - 1;
  saveHistory(hist);
  updateNavButtons();
  renderHistoryList();
}

// 기록 안에서 자리 이동 (↶ ↷, 최근 이동 목록)
function moveHistory(toIdx) {
  if (toIdx < 0 || toIdx >= hist.entries.length || toIdx === hist.idx) return;
  stampCurrent(curRef);          // 떠나기 직전 위치를 남겨 둔다
  hist.idx = toIdx;
  saveHistory(hist);
  jumpTo(hist.entries[toIdx], { push: false });
  updateNavButtons();
  renderHistoryList();
}

function goHistory(delta) { moveHistory(hist.idx + delta); }

/* ---- 장/절 단위 이동 (상단 삼각형) ---- */
function stepVerse(dir) {
  let { b, c, v } = curRef;
  v += dir;
  if (v < 1) {
    c -= 1;
    if (c < 1) {
      if (b === 1) return;
      b -= 1; c = bookMeta(b).chapters;
    }
    v = bookMeta(b).vpc[c - 1];
  } else if (v > bookMeta(b).vpc[c - 1]) {
    c += 1; v = 1;
    if (c > bookMeta(b).chapters) {
      if (b === 66) return;
      b += 1; c = 1;
    }
  }
  jumpTo({ b, c, v }, { push: false });
}

function stepChapter(dir) {
  let { b, c } = curRef;
  c += dir;
  if (c < 1) {
    if (b === 1) return;
    b -= 1; c = bookMeta(b).chapters;
  } else if (c > bookMeta(b).chapters) {
    if (b === 66) return;
    b += 1; c = 1;
  }
  jumpTo({ b, c, v: 1 }, { push: false });
}

function updateNavButtons() {
  $("btnBack").disabled = hist.idx <= 0;
  $("btnFwd").disabled = hist.idx >= hist.entries.length - 1;
}

function renderHistoryList() {
  const box = $("historyList");
  box.replaceChildren();
  const items = hist.entries.map((e, i) => ({ e, i })).slice(-8).reverse();   // 4개 × 두 줄
  for (const { e, i } of items) {
    const btn = document.createElement("button");
    btn.textContent = refLabel(e, { abbr: true });
    if (i === hist.idx) btn.style.fontWeight = "700";
    btn.onclick = () => {
      moveHistory(i);
      closeAll();
    };
    box.append(btn);
  }
}

/* ================= 위치 저장 ================= */
function schedSavePos() {
  clearTimeout(savePosTimer);
  savePosTimer = setTimeout(() => {
    const ref = (paneA === active && paneA.topRef()) || curRef;
    settings.pos = ref;
    saveSettings(settings);
  }, 800);
}

// 키보드가 가리고 남은 실제 높이. 뷰포트 meta 로 해결되는 브라우저에서는
// 이 값이 창 높이와 같아 아무 일도 하지 않는다.
function syncViewportHeight() {
  const vv = visualViewport;
  const h = vv ? vv.height : innerHeight;
  document.documentElement.style.setProperty("--vvh", h + "px");
}

// 상·하단 바의 실제 높이를 본문 여백(--topbar-h/--bottombar-h)과 기준선에 반영
function syncBarMetrics() {
  const th = $("topbar").offsetHeight;
  const bh = $("bottombar").offsetHeight;
  const root = document.documentElement.style;
  root.setProperty("--topbar-h", th + "px");
  root.setProperty("--bottombar-h", bh + "px");
  TOP_OFFSET = th + 8;
}

function updateLoc(ref, force = false) {
  // 책 이름이 길면 약칭으로 — 좁은 상단 바에서 장·절이 잘리지 않게
  const m = bookMeta(ref.b);
  const name = m.ko.length >= 5 ? m.abbr : m.ko;
  const el = $("loc");
  const full = `${name} ${ref.c}:${ref.v}`;
  if (!force && el.dataset.full === full) return;   // 스크롤 중 같은 절이면 배치 계산을 건너뛴다
  el.dataset.full = full;
  el.dataset.abbr = `${m.abbr} ${ref.c}:${ref.v}`;
  el.textContent = full;
  fitLoc();
}

// 위치 글자는 절대 말줄임(…)하지 않는다 — 넘치면 약칭으로, 그래도 넘치면 글자를 줄인다.
// 큰 글자 설정 기기(뷰포트 ~340px)에서는 가운데 폭이 130px 남짓이다.
function fitLoc() {
  const el = $("loc");
  el.style.fontSize = "";
  if (!el.clientWidth || el.scrollWidth <= el.clientWidth) return;   // 아직 배치 전이면 건드리지 않는다
  if (el.textContent !== el.dataset.abbr) {
    el.textContent = el.dataset.abbr;
    if (el.scrollWidth <= el.clientWidth) return;
  }
  let fs = parseFloat(getComputedStyle(el).fontSize);
  while (el.scrollWidth > el.clientWidth && fs > 9) {
    fs -= 0.5;
    el.style.fontSize = fs + "px";
  }
}

function addRecentBook(b) {
  settings.recentBooks = [b, ...settings.recentBooks.filter(x => x !== b)].slice(0, 4);
  saveSettings(settings);
}

/* ---- 작성 중인 노트의 앵커 표시 (설계문서 §7.4) ---- */
let draftMarked = [];
let draftAnchors = [];

// 본문이 다시 그려지면(이동·확장·번역본 교체) 표시가 사라지므로 다시 칠한다
function remarkDraft() { if (draftAnchors.length) markDraft(draftAnchors); }

// 노트를 저장·삭제한 뒤, 그 노트가 걸린 절들의 표시만 다시 맞춘다
// 가져오기처럼 한꺼번에 바뀔 때 — 화면에 있는 절만 다시 훑는다 (많아야 3권)
function remarkAllNoted() {
  for (const pane of [paneA, paneB]) {
    if (!pane) continue;
    for (const p of pane.content.querySelectorAll("p.ch")) {
      const b = +p.dataset.b, c = +p.dataset.c;
      for (const sp of p.children) {
        if (sp.tagName !== "SPAN" || !sp.dataset.v) continue;   // 단락 제목 span 제외
        sp.classList.toggle("noted", Notes.hasNoteAt(b, c, +sp.dataset.v));
      }
    }
  }
}

function refreshNoted(anchors) {
  refreshVerseNotes();
  for (const a of anchors || []) {
    const last = a.endV && a.endV >= a.v ? a.endV : a.v;
    for (let v = a.v; v <= last; v++) {
      for (const pane of [paneA, paneB]) {
        const el = pane && pane.findVerse(a.book, a.c, v);
        if (el) el.classList.toggle("noted", Notes.hasNoteAt(a.book, a.c, v));
      }
    }
  }
}

function markDraft(anchors) {
  draftAnchors = anchors;
  for (const el of draftMarked) el.classList.remove("draft");
  draftMarked = [];
  for (const a of anchors) {
    const last = a.endV && a.endV >= a.v ? a.endV : a.v;
    for (let v = a.v; v <= last; v++) {
      for (const pane of [paneA, paneB]) {
        const el = pane && pane.findVerse(a.book, a.c, v);
        if (el) { el.classList.add("draft"); draftMarked.push(el); }
      }
    }
  }
}

/* ================= 시트/팝오버 ================= */
const SHEETS = ["sheetSearch", "sheetFind", "sheetVerse", "sheetSettings", "verPop"];
function openSheet(el) { closeAll(); $("backdrop").hidden = false; el.hidden = false; }
function closeAll() {
  for (const id of SHEETS) $(id).hidden = true;
  $("backdrop").hidden = true;
}

/* ================= 잠깐 뜨는 알림 ================= */

let toastTimer = null;
// action: { label, fn } — 토스트 안에 단추 하나 (예: 지운 노트 [되돌리기])
function toast(msg, ms = 2000, action = null) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("has-act", !!action);
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { t.hidden = true; clearTimeout(toastTimer); action.fn(); };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ================= 뒤로가기 ================= */
//
// 안드로이드에서 뒤로가기를 누르면 앱이 그대로 닫혔다. 읽던 자리는 저장되지만
// 시트를 열어 둔 채로 눌러도 닫혀 버려서, 노트를 쓰다 실수로 나가기 쉬웠다.
//
// 방법: 히스토리에 지킴목을 쌓아 둔다. 뒤로가기는 지킴목을 하나 무너뜨리고
// popstate 를 부르므로, 우리가 대신 "열려 있는 것 하나"를 닫는다. 더 닫을 게
// 없으면 알림만 띄운다. 남은 지킴목이 없으니 다음 한 번에 OS 가 앱을 닫는다.
//
// 언제 세우느냐가 까다롭다. 크롬은 '조작된 적 없는 문서' 가 쌓은 히스토리
// 항목을 뒤로가기에서 건너뛴다 (히스토리를 채워 못 나가게 하는 페이지를 막는
// 장치다). 그런데 건너뛸 것으로 표시되는 건 새로 쌓은 항목이 아니라 그 앞에
// 있던 항목이라, 조작 없이 한 번이라도 세우면 그 뒤로 뭘 해도 뒤로가기가
// 앱을 그대로 닫는다. 두 번 데었다:
//
//   ① 시작하자마자 세움        → 읽기 화면에서 바로 닫힘
//   ② pointerdown 에서 세움    → 조금만 스크롤해도 바로 닫힘.
//      터치는 손을 내려놓는 순간에는 아직 '조작' 으로 확정되지 않는다.
//   ③ popstate 안에서 다시 세움 → 노트를 뒤로가기로 닫은 다음 한 번 더 누르면
//      바로 닫힘. 뒤로가기로 이동한 것은 '조작' 이 아니다.
//
// 그래서 지킴목은 오직 '손을 뗀 순간'(pointerup·touchend·click·keydown)에만
// 세운다. ③ 때문에 하나만 세워서는 안 된다 — 뒤로가기로 겹을 닫고 나면 다시
// 세울 기회가 없으니, 열려 있는 겹 수 + 1 만큼 미리 쌓아 둔다.
//
// 한 번도 만지지 않고 누른 뒤로가기는 지킴목으로는 막을 수 없다 — 브라우저가
// 정한 선이다. 앱을 열자마자(배포 뒤 자동 새로고침 직후 포함) 누르면 바로 닫혔다.
// 그 틈은 CloseWatcher 로 메운다: 조작 없이도 하나는 만들 수 있고, 뒤로가기
// 한 번을 받아 준다. 지킴목이 서면 순서가 꼬이지 않게 곧바로 걷어낸다.
// CloseWatcher 가 없는 브라우저에서는 예전처럼 막지 못한다.
//
// "한 번 더 누르면" 은 알림이 떠 있는 동안만이다. 알림이 사라진 뒤 누르면 다시
// 알림부터 떠야 한다 (사라진 뒤 누르면 바로 닫혔다). 그런데 이미 첫 뒤로가기에
// 지킴목·받이를 다 써 버렸고, 알림이 사라지는 순간은 조작 중이 아니라 지킴목을
// 다시 세울 수 없다. CloseWatcher 는 앞의 것이 닫혔으면 조작 없이도 새로 만들
// 수 있으므로, 알림이 사라질 때 받이를 다시 건다.

const GUARD = { biblenote: "back" };
let guards = 0;            // 지금 쌓여 있는 지킴목 수
let skipPops = 0;          // 우리가 스스로 되감은 것 — popstate 를 무시할 횟수
let exitArmed = false;
let sawInput = false;      // 손가락이 화면에 닿은 적이 있는가 (세우지는 않는다)
let watcher = null;        // 지킴목이 없을 때 뒤로가기를 받는 CloseWatcher
let exitTimer = null;
const EXIT_MS = 2000;      // "한 번 더 누르면" 이 유효한 시간 = 알림이 떠 있는 시간

const activated = () => !navigator.userActivation || navigator.userActivation.hasBeenActive;

/** 뒤로가기로 닫을 수 있는 겹의 수 */
function layers() {
  let n = SHEETS.some((id) => !$(id).hidden) ? 1 : 0;
  if (!$("noteReturn").hidden) n += 2;        // 성경 보는 중 → 노트로, 그다음 노트 닫기
  else if (!$("noteView").hidden) n += 1;
  return n;
}

/** 겹 수 + 1(종료 확인용) 만큼 지킴목을 맞춘다. 반드시 조작 중에만 부른다.
 *  live: 조작이 아직 살아 있을 때만 (스크롤 중 재시도용 — 아래 설명) */
function syncGuards({ live = false } = {}) {
  if (!activated() || skipPops) return;
  if (live && navigator.userActivation && !navigator.userActivation.isActive) return;
  const want = layers() + 1;
  while (guards < want) { history.pushState(GUARD, ""); guards++; }
  // 지킴목이 섰으니 첫 뒤로가기 받이는 필요 없다. 남겨 두면 뒤로가기가
  // 시트·노트보다 먼저 이것을 닫아 순서가 꼬인다.
  if (guards > 0 && watcher) { const w = watcher; watcher = null; w.destroy(); }
  if (guards > want) {                        // ✕ 로 닫아 남은 것은 조용히 걷어낸다
    const k = guards - want;
    guards = want;
    skipPops++;                               // go(-k) 는 popstate 를 한 번만 부른다
    history.go(-k);
  }
}

/** 열려 있는 것을 위에서부터 하나 닫는다. 닫았으면 true */
function backStep() {
  if (SHEETS.some((id) => !$(id).hidden)) { closeAll(); return true; }
  // 노트를 쓰다 성경 쪽을 보는 중이면 먼저 노트로 되돌린다
  if (!$("noteReturn").hidden) { $("noteReturn").click(); return true; }
  if (!$("noteView").hidden) { $("noteBack").click(); return true; }
  return false;
}

/** 지킴목이 없을 때 다음 뒤로가기 한 번을 받을 CloseWatcher 를 건다 */
function armWatcher() {
  if (!("CloseWatcher" in window) || watcher || guards > 0) return;
  try {
    const w = new CloseWatcher();
    w.onclose = () => {
      if (watcher !== w) return;              // 우리가 걷어낸 것
      watcher = null;
      askExit();
    };
    watcher = w;
  } catch { watcher = null; }
}

/** 첫 뒤로가기 — 알림을 띄우고, 알림이 사라지면 다시 처음부터 */
function askExit() {
  exitArmed = true;
  toast("한 번 더 누르면 앱이 닫힙니다", EXIT_MS);
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => { exitArmed = false; armWatcher(); }, EXIT_MS);
}

function initBackGuard() {
  if (!activated()) armWatcher();

  addEventListener("popstate", () => {
    if (skipPops) { skipPops--; return; }     // 우리가 걷어낸 것
    if (guards > 0) guards--;
    if (backStep()) return;                   // 겹 하나를 닫았다. 지킴목은 이미 아래에 있다
    if (exitArmed) return;                    // 알림이 떠 있는 동안의 두 번째 — 막지 않는다 (앱이 닫힌다)
    askExit();
  });

  // 손을 뗀 뒤에, 그리고 그 조작의 결과(시트가 열렸는지 등)가 반영된 뒤에 맞춘다.
  // 그래서 capture 가 아니라 버블 단계다 — capture 로 달았더니 시트가 열리기 전
  // 상태를 보고 겹을 못 세어, 두 번째 뒤로가기가 그냥 앱을 닫았다.
  const onGesture = () => { exitArmed = false; clearTimeout(exitTimer); syncGuards(); };
  for (const ev of ["pointerup", "touchend", "click", "keydown"])
    addEventListener(ev, onGesture, { passive: true });

  // 손을 안 떼고 길게 끌어 읽으면 그 제스처에 touchend 가 한 번뿐이라, 그때
  // 아직 조작으로 안 잡혀 있으면 기회를 통째로 놓친다 (뒤로 길게 끌 때 그랬다).
  // 그래서 지킴목이 하나도 없는 동안에는 스크롤할 때마다 다시 시도한다.
  //
  // 단, 손가락이 닿은 적이 있을 때만 — 시작할 때 마지막 위치로 옮기는 것도
  // 스크롤이라, 이 조건이 없으면 조작 없이 세워 버려 오히려 무효가 된다.
  // 조작이 아직 살아 있는 동안에만 세우는 것도 같은 이유다.
  for (const ev of ["pointerdown", "touchstart"])
    addEventListener(ev, () => { sawInput = true; }, { passive: true });
  addEventListener("scroll", () => {
    if (sawInput && guards === 0) syncGuards({ live: true });
  }, { capture: true, passive: true });
}

function openVerPop(slot, anchor) {
  closeAll();
  const pop = $("verPop");
  pop.replaceChildren();
  for (const vm of VERSIONS) {
    const code = vm.code;
    const btn = document.createElement("button");
    btn.className = "chip" + ((slot === "A" ? settings.verA : settings.verB) === code ? " on" : "");
    btn.textContent = vm.name;
    btn.onclick = async () => {
      closeAll();
      try {
        if (slot === "A") { settings.verA = code; await paneA.setVersion(code); }
        else if (interleaved()) { settings.verB = code; await paneA.setPair(code); }
        else { settings.verB = code; await paneB.setVersion(code); }
      } catch (err) { console.error(err); }
      saveSettings(settings);
      updateChips();
    };
    pop.append(btn);
  }
  $("backdrop").hidden = false;
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  if (r.bottom + 6 + pop.offsetHeight <= innerHeight - 8) {
    pop.style.top = (r.bottom + 6) + "px";
    pop.style.bottom = "";
  } else {
    pop.style.bottom = (innerHeight - r.top + 6) + "px";
    pop.style.top = "";
  }
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + "px";
}

function updateChips() {
  $("chipA").textContent = versionMeta(settings.verA).short + " ▾";
  $("chipB").textContent = versionMeta(settings.verB).short + " ▾";
}

/* ---- 책·장 선택 ---- */
function renderBookGrid() {
  const grid = $("bookGrid");
  grid.replaceChildren();
  $("chapGrid").hidden = true;
  grid.hidden = false;
  $("sheetBooksTitle").hidden = true;
  for (const bk of BOOKS) {
    const btn = document.createElement("button");
    btn.textContent = bk.abbr;
    btn.title = bk.ko;
    btn.className = (bk.testament === "old" ? "ot" : "nt") + (bk.n === curRef.b ? " cur" : "");
    btn.onclick = () => renderChapGrid(bk.n);
    grid.append(btn);
  }
  const recent = $("recentBooks");
  recent.replaceChildren();
  for (const b of settings.recentBooks) {
    const btn = document.createElement("button");
    btn.textContent = bookMeta(b).ko;
    btn.onclick = () => renderChapGrid(b);
    recent.append(btn);
  }
}

function renderChapGrid(b) {
  const meta = bookMeta(b);
  $("sheetBooksTitle").textContent = meta.ko + " — 장 선택";
  $("sheetBooksTitle").hidden = false;
  $("bookGrid").hidden = true;
  const grid = $("chapGrid");
  grid.replaceChildren();
  grid.hidden = false;
  const back = document.createElement("button");
  back.textContent = "←";
  back.onclick = renderBookGrid;
  grid.append(back);
  for (let c = 1; c <= meta.chapters; c++) {
    const btn = document.createElement("button");
    btn.textContent = c;
    if (b === curRef.b && c === curRef.c) btn.className = "cur";
    btn.onclick = () => { closeAll(); jumpTo({ b, c, v: 1 }); };
    grid.append(btn);
  }
}

/* ---- 검색 ---- */
function wireSearch() {
  const input = $("searchInput");
  const preview = $("searchPreview");
  const go = $("searchGo");
  let parsed = null;
  input.addEventListener("input", () => {
    parsed = parseRef(input.value, BOOKS);
    preview.textContent = parsed ? "→ " + refLabel(parsed) : "";
    preview.hidden = !parsed;
    go.disabled = !parsed;
  });
  $("searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!parsed) return;
    closeAll();
    jumpTo(parsed, { query: input.value.trim() });
    input.value = "";
    preview.hidden = true;
    go.disabled = true;
    parsed = null;
  });
}

/* ---- 설정 ---- */
const FS = ["15px", "17px", "19px", "21.5px", "24px"];
const LH = ["1.2", "1.5", "1.8", "2.0"];     // 줄간격 120 / 150 / 180 / 200 %

function applySettings() {
  document.documentElement.style.setProperty("--fs", FS[settings.fontSize]);
  document.documentElement.style.setProperty("--lh", LH[settings.lineHeight]);
  document.body.classList.toggle("serif", settings.face === "serif");
  document.body.classList.toggle("bold", settings.bold);
  document.body.classList.toggle("novnum", !settings.vnum);
  document.body.classList.toggle("noheads", !settings.heads);
  document.body.classList.toggle("chmarks", settings.chmarks);
  document.body.classList.toggle("vbreaks", settings.vbreak);
  $("btnVBreak").classList.toggle("on", settings.vbreak);
  applyTheme();
  syncSegs();
}

// 조판이 바뀌면 본문 높이가 달라지므로 읽던 절로 다시 맞춘다
function refitToCurrent() {
  paneA.scrollToVerse(curRef.b, curRef.c, curRef.v);
  if (settings.mode === "compare") paneB.scrollToVerse(curRef.b, curRef.c, curRef.v);
}

function applyTheme() {
  const t = settings.theme === "auto"
    ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
    : settings.theme;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')
    .setAttribute("content", t === "dark" ? "#17181c" : "#faf8f4");
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (settings?.theme === "auto") applyTheme();
});

function syncSegs() {
  const mark = (segId, attr, val) => {
    for (const btn of $(segId).querySelectorAll("button"))
      btn.classList.toggle("on", btn.dataset[attr] === String(val));
  };
  mark("segFont", "fs", settings.fontSize);
  mark("segLine", "lh", settings.lineHeight);
  mark("segTheme", "theme", settings.theme);
  mark("segFace", "face", settings.face);
  $("segFace").querySelector("[data-bold]").classList.toggle("on", settings.bold);   // 명조·고딕과 따로 켜고 끈다
  mark("segVnum", "vnum", settings.vnum ? 1 : 0);
  mark("segHeads", "heads", settings.heads ? 1 : 0);
  mark("segChmark", "chmark", settings.chmarks ? 1 : 0);
}

function wireSettings() {
  $("segFont").onclick = (e) => { if (e.target.dataset.fs) { settings.fontSize = +e.target.dataset.fs; done(); } };
  $("segLine").onclick = (e) => { if (e.target.dataset.lh) { settings.lineHeight = +e.target.dataset.lh; done(); } };
  $("segTheme").onclick = (e) => { if (e.target.dataset.theme) { settings.theme = e.target.dataset.theme; done(); } };
  $("segFace").onclick = (e) => {
    if (e.target.dataset.face) { settings.face = e.target.dataset.face; done(); }
    else if (e.target.dataset.bold) { settings.bold = !settings.bold; done(); }
  };
  $("segVnum").onclick = (e) => { if (e.target.dataset.vnum) { settings.vnum = e.target.dataset.vnum === "1"; done(); } };
  $("segHeads").onclick = (e) => { if (e.target.dataset.heads) { settings.heads = e.target.dataset.heads === "1"; done(); } };
  $("segChmark").onclick = (e) => { if (e.target.dataset.chmark) { settings.chmarks = e.target.dataset.chmark === "1"; done(); } };
  function done() { saveSettings(settings); applySettings(); refitToCurrent(); }
}

/* ---- 비교 모드 ----
   두 번역본을 보는 방법은 둘이다 (v5.19) —
   · 이어쓰기(절 구분 없음): 창 둘을 상하(세로 화면)·좌우(가로 화면)로 나누고 스크롤을 맞춘다
   · 절 구분(절↵): 창 하나에 절마다 A 줄 아래 B 줄 — 같은 절을 눈을 옮기지 않고 견준다
   어느 쪽인지는 비교 토글과 절↵ 토글의 조합으로 정해지고, 바뀔 때마다 applyLayout 이 맞춘다. */
const interleaved = () => settings.mode === "compare" && settings.vbreak;

async function applyLayout() {
  const on = settings.mode === "compare";
  const il = interleaved();
  document.body.classList.toggle("compare", on && !il);
  document.body.classList.toggle("interleave", il);
  $("paneB").hidden = !on || il;
  if (il) active = paneA;                      // 숨은 창이 기준이 되면 안 된다
  const pair = il ? settings.verB : null;
  if (paneA.pair !== pair) await paneA.setPair(pair);
  if (on && !il) {
    if (!paneB.loaded.length || paneB.version !== settings.verB) {
      paneB.version = settings.verB;
      paneB.loaded = [];
      paneB.content.replaceChildren();
    }
    await paneB.jump(curRef.b, curRef.c, curRef.v);
  }
  // 레이아웃 변경 후 pane A 위치 재조정
  syncBarMetrics();
  paneA.scrollToVerse(curRef.b, curRef.c, curRef.v);
}

async function setCompare(on) {
  settings.mode = on ? "compare" : "single";
  saveSettings(settings);
  $("chipB").hidden = !on;
  $("btnCompare").classList.toggle("on", on);
  await applyLayout();
}

/* ================= 초기화 ================= */
async function main() {
  initBackGuard();          // 첫 터치를 놓치지 않게 데이터를 읽기 전에 건다
  await initData();
  buildAliases(BOOKS);
  settings = loadSettings();
  hist = loadHistory();
  curRef = settings.pos || { b: 1, c: 1, v: 1 };

  applySettings();
  wireSearch();
  wireSettings();
  // 검색 결과를 고르면 그 절로 이동한다 (히스토리에도 남는다)
  initFind({
    onPick: (ref) => { closeAll(); jumpTo(ref); },
    onOpenNote: (id) => { closeAll(); openNote({ id }); },
  });
  // 저장에 실패하면 반드시 보인다 — 조용히 실패하면 쓴 노트를 잃는다
  Notes.onPersistError((msg) => toast(msg, 8000));
  Notes.initNotes(BOOKS);
  if (Notes.loadError()) toast(Notes.loadError(), 8000);
  // 날짜별 자동 백업 (이 기기 안, 14일치) — 저장될 때마다 3초 모아서 오늘 칸을 갱신
  initBackup(() => Notes.exportNotes());
  Notes.onPersisted(scheduleBackup);
  // v36 이전에 노트 아이콘만 눌러도 저장되던 껍데기를 한 번 걷어낸다.
  // 조용히 지우면 "내 노트가 없어졌나" 싶으니 한 번은 알린다.
  if (Notes.prunedStubs()) toast(`빈 노트 ${Notes.prunedStubs()}개를 정리했습니다`, 3000);
  initNoteEdit({
    jumpBible: (ref) => jumpTo(ref, { push: false }),
    markDraft,
    onSaved: refreshNoted,
    onDeleted: (undo) => toast("노트를 지웠습니다", 7000, { label: "되돌리기", fn: undo }),
    // 닫힐 때 뒤로가기 지킴목이 히스토리를 움직이므로, 그 자리에서 reload 하면 묻힌다 — 한 박자 뒤에
    onClosed: () => { if (reloadPending) setTimeout(() => location.reload(), 300); },
    openNoteList: () => { openSheet($("sheetFind")); openFind(active.version, { tab: "note" }); },
  });
  initVerseNotes({
    openSheet, closeAll,
    openNote: (o) => openNote(o),
    jump: (ref) => { closeAll(); jumpTo(ref); },     // 관주 탭 → 이동, 뒤로가기로 복귀
    version: () => active.version,                   // 미리보기는 지금 읽는 번역본으로
  });
  initNotesIO({ onImported: remarkAllNoted, editingId });
  // 드라이브에서 받은 노트가 바뀌면 절 표시·용량을 다시 그린다 (설교노트 설계 §12)
  const drive = initDriveSync({
    editingId,
    onChanged: () => { remarkAllNoted(); paintUsage(); },
    toast,
  });
  // 토큰이 만료돼 못 올린 변경이 남아 있으면 한 번 알린다 (구글 창은 누를 때만 뜰 수 있다)
  if (drive.needsTap) toast("올리지 못한 노트 변경이 있습니다 — 설정 Aa 에서 [동기화]", 4000);
  // 드라이브 백업이 오래 멈춰 있으면 알린다 — 토큰이 한 시간이라 누르지 않으면 맞추지 않는다.
  // (v5.23 까지는 한 달 가까이 멈춰 있어도 아무 표시가 없었다)
  else if (drive.staleDays >= 3) toast(`드라이브 백업이 ${drive.staleDays}일 전이 마지막입니다 — 설정 Aa 에서 [동기화]`, 5000);

  // 다른 창(설치한 앱과 브라우저 탭 등)이 노트를 바꾸면 이 창도 받아들인다.
  // 받지 않으면 이 창이 다음에 저장할 때 그 노트를 옛 상태로 덮어쓴다 (notes.js absorbDisk).
  addEventListener("storage", (e) => {
    if (e.key !== null && !e.key.startsWith("biblenote.notes")) return;
    if (Notes.reloadFromDisk()) { remarkAllNoted(); paintUsage(); }
  });

  // 화면 꺼짐 방지 — 성경을 펴 둔 동안은 책처럼 화면이 살아 있어야 한다.
  // 잠금은 화면을 벗어나면 시스템이 자동 해제하므로, 돌아올 때마다 다시 건다.
  if ("wakeLock" in navigator) {
    const keepAwake = () =>
      navigator.wakeLock.request("screen").catch(() => { /* 저전력 모드 등 — 조용히 포기 */ });
    keepAwake();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") keepAwake();
    });
  }

  syncViewportHeight();
  if (window.visualViewport) {
    visualViewport.addEventListener("resize", syncViewportHeight);
    visualViewport.addEventListener("scroll", syncViewportHeight);
  }
  addEventListener("resize", syncViewportHeight);

  paneA = new Pane($("paneA"), settings.verA);
  paneB = new Pane($("paneB"), settings.verB);
  active = paneA;
  updateChips();
  syncBarMetrics();
  $("appVer").textContent = APP_VERSION;

  // 바 버튼
  $("chipA").onclick = (e) => openVerPop("A", e.currentTarget);
  $("chipB").onclick = (e) => openVerPop("B", e.currentTarget);
  $("btnCompare").onclick = () => setCompare(settings.mode !== "compare");
  $("btnVBreak").onclick = async () => {
    settings.vbreak = !settings.vbreak;
    saveSettings(settings);
    applySettings();
    if (settings.mode === "compare") await applyLayout();   // 상하·좌우 ⇄ 절 단위
    else refitToCurrent();
  };
  $("btnBack").onclick = () => goHistory(-1);
  $("btnFwd").onclick = () => goHistory(1);
  $("loc").onclick = () => {
    openSheet($("sheetSearch"));
    renderHistoryList();
    renderBookGrid();
  };
  $("btnPrevCh").onclick = () => stepChapter(-1);
  $("btnNextCh").onclick = () => stepChapter(1);
  $("btnPrevV").onclick = () => stepVerse(-1);
  $("btnNextV").onclick = () => stepVerse(1);
  $("btnFind").onclick = () => { openSheet($("sheetFind")); openFind(active.version); };
  // 성경을 읽다가 적고 싶어질 때 — 지금 보고 있는 절이 본문이 된다
  $("btnNote").onclick = () => {
    const ref = active.topRef() || curRef;
    openNote({ ref, label: refLabel(ref, { abbr: true }).replace(" ", "") });
  };
  $("btnSettings").onclick = () => { syncSegs(); openSheet($("sheetSettings")); renderOffline(); paintUsage(); paintDrive(); paintBackups(); };
  $("backdrop").onclick = closeAll;
  // 닫기 단추가 어떤 이유로든 안 눌릴 때를 대비한 탈출구
  addEventListener("keydown", (e) => { if (e.key === "Escape") closeAll(); });
  for (const btn of document.querySelectorAll("[data-close]")) btn.onclick = closeAll;

  // 화면 회전/크기 변경 시 현재 절 위치 유지
  let resizeTimer;
  addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      updateLoc(curRef, true);   // 폭이 바뀌면 이름·글자 크기를 다시 맞춘다
      syncBarMetrics();
      paneA.scrollToVerse(curRef.b, curRef.c, curRef.v);
      if (settings.mode === "compare") paneB.scrollToVerse(curRef.b, curRef.c, curRef.v);
    }, 250);
  });

  // 마지막 위치 복원
  await jumpTo(curRef, { push: false });
  if (settings.mode === "compare") await setCompare(true);
  updateNavButtons();

  // PWA — 새 버전이 활성화되면 그 자리에서 한 번 새로 고쳐 반영한다
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloading) return;   // 최초 설치 때는 새로고침하지 않는다
      reloading = true;
      flushNote();
      // 노트를 쓰는 중이면 닫을 때까지 미룬다 — 쓰는 도중에 화면이 새로 고쳐지면 안 된다
      if (isEditing()) { reloadPending = true; return; }
      location.reload();
    });
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
      .then((reg) => reg.update())               // 실행할 때마다 새 버전 확인
      .catch(() => {});
  }
}

main();
