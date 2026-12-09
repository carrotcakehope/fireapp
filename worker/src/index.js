// 건축물대장 조회 중계 Worker
// - API 키(BLD_KEY: 공공데이터포털 Decoding 키, JUSO_KEY: 도로명주소 검색 API 승인키)는 secret으로만 보관
// - GET /search?q=주소        → 도로명주소 검색 결과(후보 목록)
// - GET /building?admCd=&bun=&ji=&mtYn=  → 표제부 첫 동 + 층별개요 (KV에 하루 저장)
// - GET /weather    → 홈 화면 달서구 현재 날씨 (weather.js, KMA_KEY)
// - GET /ga-users   → 개발자 모드용 어제 활성 사용자 수 (ga.js, GA_SA_KEY)
// - POST /feedback  → 의견 보내기를 텔레그램으로 전달 (feedback.js)
// - POST /event     → 이벤트 응모를 텔레그램으로 전달 (event.js)
// - POST /tg-webhook, GET·POST /inbox → 의견 답장 (inbox.js)

import { handleFeedback } from "./feedback.js";
import { handleEvent } from "./event.js";
import { handleWeather } from "./weather.js";
import { handleGaUsers } from "./ga.js";
import { handleTgWebhook, handleInboxGet, handleInboxPost } from "./inbox.js";

const ALLOWED_ORIGINS = [
  "https://fire-assistant.github.io",
  "https://carrotcakehope.github.io",
  "http://localhost:3900",
  "http://localhost:3901", // 3900을 다른 미리보기가 쓰고 있을 때
  "null", // 모바일미리보기.bat 등 file:// 로 연 index.html
];

const BLD_BASE = "https://apis.data.go.kr/1613000/BldRgstHubService";
const RAW_OPS = ["getBrBasisOulnInfo", "getBrRecapTitleInfo", "getBrTitleInfo", "getBrFlrOulnInfo", "getBrAtchJibunInfo", "getBrExposInfo"];
const JUSO_URL ="https://business.juso.go.kr/addrlink/addrLinkApi.do";

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const url = new URL(request.url);
    // 텔레그램 서버가 부르는 곳이라 Origin 검사·CORS 없음 (비밀 토큰 헤더로 확인)
    if (url.pathname === "/tg-webhook" && request.method === "POST") return handleTgWebhook(request, env);
    try {
      if (url.pathname === "/inbox") {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "forbidden" }, cors, 403);
        if (request.method === "GET") return json(await handleInboxGet(url, env), cors);
        if (request.method !== "POST") return json({ error: "method not allowed" }, cors, 405);
        const [body, status] = await handleInboxPost(request, env);
        return json(body, cors, status);
      }
      if (url.pathname === "/feedback" || url.pathname === "/event") {
        if (request.method !== "POST") return json({ error: "method not allowed" }, cors, 405);
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ ok: false, error: "forbidden" }, cors, 403);
        const handler = url.pathname === "/event" ? handleEvent : handleFeedback;
        const [body, status] = await handler(request, env);
        return json(body, cors, status);
      }
      if (url.pathname === "/weather") return json(await handleWeather(env, ctx, fetchTextRetry), cors);
      if (url.pathname === "/ga-users") return json(await handleGaUsers(env, ctx), cors);
      if (url.pathname === "/search") return json(await searchAddress(url.searchParams.get("q"), env), cors);
      if (url.pathname === "/building") return json(await getBuilding(url.searchParams, env, ctx), cors);
      // 원인 확인용: 허용된 대장 조회를 그대로 돌려준다 (ji 생략은 noJi=1)
      if (url.pathname === "/raw") {
        const op = url.searchParams.get("op");
        if (!RAW_OPS.includes(op)) return json({ error: "op not allowed" }, cors, 400);
        return json(await callBld(op, url.searchParams, env, 100), cors);
      }
      return json({ error: "not_found" }, cors, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, cors, 502);
    }
  },
};

function json(body, cors, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

// juso.go.kr·data.go.kr이 가끔 Cloudflare 연결을 늦게 받아 522가 나거나 몇 초씩 멈춘다.
// 느린 연결 하나에 붙잡히지 않게: 2초 안에 답이 없으면 같은 요청을 하나 더 보내 먼저 온 답을 쓴다(한 요청은 8초까지).
// 둘 다 실패하면 잠깐 쉬고 한 번 더.
function fetchOnce(url) {
  return fetch(url, { signal: AbortSignal.timeout(8000) }).then(async (res) => {
    const text = await res.text();
    if (res.status >= 500) throw new Error(`upstream ${res.status}: ${text.slice(0, 80)}`);
    return text;
  });
}

function fetchHedged(url) {
  let settled = false;
  const first = fetchOnce(url);
  first.then(() => { settled = true; }, () => {});
  const second = new Promise((resolve, reject) => {
    setTimeout(() => {
      if (settled) return reject(new Error("skip"));
      fetchOnce(url).then(resolve, reject);
    }, 2000);
  });
  return Promise.any([first, second]).catch((e) => {
    throw (e.errors || []).find((x) => x.message !== "skip") || e;
  });
}

async function fetchTextRetry(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetchHedged(url);
    } catch (e) {
      lastErr = e;
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 400));
  }
  throw lastErr;
}

async function searchAddress(q, env) {
  q = (q || "").trim();
  if (q.length < 2) return { items: [] };
  const params = new URLSearchParams({
    confmKey: env.JUSO_KEY,
    currentPage: "1",
    countPerPage: "10",
    keyword: q,
    resultType: "json",
  });
  const data = JSON.parse(await fetchTextRetry(`${JUSO_URL}?${params}`));
  const common = data?.results?.common || {};
  if (common.errorCode && common.errorCode !== "0") throw new Error(`주소검색 오류 ${common.errorCode}: ${common.errorMessage}`);
  const items = (data?.results?.juso || []).map((j) => ({
    roadAddr: j.roadAddr,
    jibunAddr: j.jibunAddr,
    bdNm: j.bdNm,
    admCd: j.admCd,
    bun: j.lnbrMnnm,
    ji: j.lnbrSlno,
    mtYn: j.mtYn,
  }));
  return { total: Number(common.totalCount || items.length), items };
}

async function callBld(op, sp, env, rows) {
  const admCd = sp.get("admCd") || "";
  if (!/^\d{10}$/.test(admCd)) throw new Error("admCd가 올바르지 않음");
  const params = new URLSearchParams({
    serviceKey: env.BLD_KEY,
    sigunguCd: admCd.slice(0, 5),
    bjdongCd: admCd.slice(5, 10),
    platGbCd: sp.get("mtYn") === "1" ? "1" : "0",
    bun: String(sp.get("bun") || "0").padStart(4, "0"),
    ji: String(sp.get("ji") || "0").padStart(4, "0"),
    numOfRows: String(rows),
    pageNo: "1",
    _type: "json",
  });
  if (sp.get("noJi") === "1") params.delete("ji");
  const text = await fetchTextRetry(`${BLD_BASE}/${op}?${params}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // 키 오류 등은 XML로 돌아온다
    throw new Error(`대장 API 응답 오류: ${text.slice(0, 200)}`);
  }
  const header = data?.response?.header || {};
  if (header.resultCode && header.resultCode !== "00") throw new Error(`대장 API 오류 ${header.resultCode}: ${header.resultMsg}`);
  const item = data?.response?.body?.items?.item;
  return Array.isArray(item) ? item : item ? [item] : [];
}

// 한 번 조회한 대장은 KV(FEEDBACK_KV를 "bld:" 접두어로 같이 씀)에 { result, savedAt }로 저장한다.
// - 대장이 있으면 하루 동안은 저장본을 그대로 쓰고, 그 뒤엔 새로 묻되 저장본은 30일까지 남겨둔다.
//   새로 물을 때 정부 서버가 오류면 실패 대신 저장본을 stale 표시와 함께 돌려준다.
// - 대장이 없으면(신축 등 아직 공개 데이터에 안 올라옴) 1시간만 보관하고, 오류 때 대신 쓰지도 않는다.
const BLD_FRESH_MS = 86400 * 1000;
const BLD_FRESH_MS_EMPTY = 3600 * 1000;
const BLD_KEEP_TTL = 86400 * 30;
const BLD_KEEP_TTL_EMPTY = 3600;

async function getBuilding(sp, env, ctx) {
  const kv = env.FEEDBACK_KV;
  const key = "bld:" + ["admCd", "bun", "ji", "mtYn"].map((k) => String(sp.get(k) || "").trim()).join(":");
  let saved = null;
  if (kv) {
    try {
      const hit = await kv.get(key, "json");
      // 예전 형식(결과만 저장)은 아직 신선한 것으로 본다 (하루 안에 저절로 사라짐)
      if (hit) saved = hit.savedAt ? hit : { result: hit, savedAt: Date.now() };
    } catch {}
  }
  if (saved) {
    const fresh = saved.result.title ? BLD_FRESH_MS : BLD_FRESH_MS_EMPTY;
    if (Date.now() - saved.savedAt < fresh) return { ...saved.result, cached: true };
  }
  const t0 = Date.now();
  let result;
  try {
    result = await fetchBuilding(sp, env);
  } catch (e) {
    if (saved && saved.result.title) return { ...saved.result, cached: true, stale: true, savedAt: saved.savedAt };
    throw e;
  }
  // 저장은 응답을 먼저 보낸 뒤 뒤에서 (저장이 느려도 사용자는 안 기다리게)
  // 있던 대장이 갑자기 "없음"으로 오면 일시적 오류일 수 있어 30일 저장본은 덮어쓰지 않는다
  if (kv && (result.title || !(saved && saved.result.title))) {
    const entry = JSON.stringify({ result, savedAt: Date.now() });
    const save = kv.put(key, entry, { expirationTtl: result.title ? BLD_KEEP_TTL : BLD_KEEP_TTL_EMPTY }).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(save);
  }
  return { ...result, ms: Date.now() - t0 };
}

// 두 요청을 동시에 보내면 data.go.kr이 한쪽을 수 초씩 붙잡는 일이 잦다(단독 요청은 0.1~0.6초인데 동시엔 5~15초).
// 그래서 표제부 → 층별개요를 차례로 묻고, 대장이 없으면 층별개요는 묻지 않는다.
async function fetchBuilding(sp, env) {
  const titles = await callBld("getBrTitleInfo", sp, env, 10);
  // 여러 동이면 첫 동만 (예외 처리 안 하기로 함)
  const title = titles[0] || null;
  if (!title) return { title: null, floors: [], titleCount: 0 };
  const floors = await callBld("getBrFlrOulnInfo", sp, env, 100);
  const flrs = floors.filter((f) => !f.dongNm || f.dongNm === title.dongNm);
  return { title, floors: flrs, titleCount: titles.length };
}
