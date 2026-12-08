// 홈 화면 달서구 현재 날씨: 기상청 초단기실황(기온·습도·바람·1시간 강수) + 초단기예보(하늘상태)
// - 키: KMA_KEY (공공데이터포털 기상청 단기예보 조회서비스, secret으로 보관)
// - 응답 형식(앱 app.js가 이 모양을 씀): { region, temp, humidity, wind, rain1h, sky, baseTime: "HH:00" }
// - 10분 동안은 KV 저장본을 그대로 쓰고, 기상청이 오류면 3시간까지 저장본으로 대신 답한다.
// 2026-12-08: 원래 PC에서 만든 코드가 GitHub에 안 올라간 채 덮어써져 같은 형식으로 다시 작성.

const KMA_BASE = "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0";
const REGION = "달서구";
const NX = 88; // 달서구청(35.8299, 128.5327) 격자, 기상청 LCC 변환식
const NY = 90;
const WX_KEY = "wx:dalseo";
const WX_FRESH_MS = 10 * 60 * 1000;
const WX_KEEP_TTL = 3 * 3600;

const SKY = { 1: "맑음", 3: "구름많음", 4: "흐림" };
const PTY = { 1: "비", 2: "비/눈", 3: "눈", 5: "빗방울", 6: "빗방울눈날림", 7: "눈날림" };

export async function handleWeather(env, ctx, fetchText) {
  const kv = env.FEEDBACK_KV;
  let saved = null;
  if (kv) {
    try { saved = await kv.get(WX_KEY, "json"); } catch {}
  }
  if (saved && Date.now() - saved.savedAt < WX_FRESH_MS) return saved.data;
  let data;
  try {
    data = await fetchWeather(env, fetchText);
  } catch (e) {
    if (saved) return saved.data;
    throw e;
  }
  if (kv) {
    const save = kv.put(WX_KEY, JSON.stringify({ data, savedAt: Date.now() }), { expirationTtl: WX_KEEP_TTL }).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(save);
  }
  return data;
}

// 한국 시각 기준 날짜·시각 (Worker는 UTC)
function kst(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return { date: `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`, hh: p(d.getUTCHours()), mm: d.getUTCMinutes() };
}

async function fetchWeather(env, fetchText) {
  const now = Date.now();
  // 실황은 매시 정각 자료가 40분쯤 올라온다 → 45분 전이면 한 시간 전 자료
  const n = kst(now - (kst(now).mm < 45 ? 3600 * 1000 : 0));
  // 초단기예보는 매시 30분 발표, 45분쯤 올라온다
  const f = kst(now - (kst(now).mm < 50 ? 3600 * 1000 : 0));

  const [ncst, fcst] = await Promise.all([
    kmaItems(env, fetchText, "getUltraSrtNcst", n.date, `${n.hh}00`, 10),
    kmaItems(env, fetchText, "getUltraSrtFcst", f.date, `${f.hh}30`, 60).catch(() => []),
  ]);
  const obs = {};
  ncst.forEach((it) => { obs[it.category] = Number(it.obsrValue); });
  if (!Number.isFinite(obs.T1H)) throw new Error("기상청 실황에 기온이 없음");

  // 하늘상태: 비·눈이 오면 강수형태, 아니면 가장 가까운 예보 시각의 SKY
  let sky = PTY[obs.PTY] || "";
  if (!sky) {
    const first = fcst.filter((it) => it.category === "SKY").sort((a, b) => (a.fcstDate + a.fcstTime).localeCompare(b.fcstDate + b.fcstTime))[0];
    sky = first ? SKY[Number(first.fcstValue)] || "" : "";
  }
  return {
    region: REGION,
    temp: obs.T1H,
    humidity: Number.isFinite(obs.REH) ? obs.REH : null,
    wind: Number.isFinite(obs.WSD) ? obs.WSD : null,
    rain1h: Number.isFinite(obs.RN1) ? obs.RN1 : 0,
    sky,
    baseTime: `${n.hh}:00`,
  };
}

async function kmaItems(env, fetchText, op, baseDate, baseTime, rows) {
  const params = new URLSearchParams({
    serviceKey: env.KMA_KEY || "",
    pageNo: "1",
    numOfRows: String(rows),
    dataType: "JSON",
    base_date: baseDate,
    base_time: baseTime,
    nx: String(NX),
    ny: String(NY),
  });
  const text = await fetchText(`${KMA_BASE}/${op}?${params}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`기상청 응답 오류: ${text.slice(0, 120)}`);
  }
  const header = data?.response?.header || {};
  if (header.resultCode && header.resultCode !== "00") throw new Error(`기상청 오류 ${header.resultCode}: ${header.resultMsg}`);
  const item = data?.response?.body?.items?.item;
  return Array.isArray(item) ? item : item ? [item] : [];
}
