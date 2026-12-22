// 감사 이벤트 응모 → 텔레그램 전달
// - POST /event (multipart/form-data)
//   eventId, name, phone, message(소감), agree("1"), deviceId, website(봇 함정 칸)
// - 기기당 1회. 마감(EVENTS[id].endsAt)이 지나면 closed.
// - 개인정보(이름·전화번호)는 KV에 저장하지 않는다. KV에는 "이 기기가 응모했음"만 남긴다.

import { tg, shortHash, esc } from "./feedback.js";

const EVENTS = {
  "2026-thanks": {
    title: "감사 이벤트",
    endsAt: Date.parse("2026-12-31T00:00:00+09:00"), // 12월 30일까지 응모 (24일에서 연장)
  },
};
const MAX_NAME = 20;
const MAX_MESSAGE = 300;
const LIMIT_IP = 200;  // 같은 IP 이벤트 전체 기간 (소방서처럼 한 IP를 여럿이 쓸 수 있어 넉넉히)
const LIMIT_ALL = 500; // 이벤트 전체
const KEEP_TTL = 60 * 60 * 24 * 40;

export async function handleEvent(request, env) {
  if (!env.TG_TOKEN || !env.TG_CHAT_ID || !env.FEEDBACK_KV) return [{ ok: false, error: "not_configured" }, 503];

  let form;
  try {
    form = await request.formData();
  } catch {
    return [{ ok: false, error: "invalid" }, 400];
  }

  if (String(form.get("website") || "").trim()) return [{ ok: true }, 200];

  const eventId = String(form.get("eventId") || "");
  const ev = EVENTS[eventId];
  if (!ev) return [{ ok: false, error: "invalid" }, 400];
  if (Date.now() >= ev.endsAt) return [{ ok: false, error: "closed" }, 410];

  const name = String(form.get("name") || "").trim();
  const phone = String(form.get("phone") || "").replace(/[^0-9]/g, "");
  const message = String(form.get("message") || "").trim();
  const agree = String(form.get("agree") || "") === "1";
  const deviceId = String(form.get("deviceId") || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16) || "unknown";
  if (!name || name.length > MAX_NAME || !/^01[016789]\d{7,8}$/.test(phone) || !message || message.length > MAX_MESSAGE || !agree) {
    return [{ ok: false, error: "invalid" }, 400];
  }

  const ipTag = await shortHash(request.headers.get("CF-Connecting-IP") || "none");
  const blocked = String(env.FEEDBACK_BLOCK || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (blocked.includes(deviceId) || blocked.includes(ipTag)) return [{ ok: true }, 200];

  const keys = { device: `ev:${eventId}:d:${deviceId}`, ip: `ev:${eventId}:ip:${ipTag}`, all: `ev:${eventId}:all` };
  const [already, nIp, nAll] = await Promise.all([
    env.FEEDBACK_KV.get(keys.device),
    env.FEEDBACK_KV.get(keys.ip).then((v) => Number(v) || 0),
    env.FEEDBACK_KV.get(keys.all).then((v) => Number(v) || 0),
  ]);
  if (already && deviceId !== "unknown" && deviceId !== "nostore") return [{ ok: false, error: "dup" }, 409];
  if (nIp >= LIMIT_IP || nAll >= LIMIT_ALL) return [{ ok: false, error: "limit" }, 429];
  await Promise.all([
    env.FEEDBACK_KV.put(keys.device, "1", { expirationTtl: KEEP_TTL }),
    env.FEEDBACK_KV.put(keys.ip, String(nIp + 1), { expirationTtl: KEEP_TTL }),
    env.FEEDBACK_KV.put(keys.all, String(nAll + 1), { expirationTtl: KEEP_TTL }),
  ]);

  const phoneFmt = phone.length === 11 ? `${phone.slice(0, 3)}-${phone.slice(3, 7)}-${phone.slice(7)}` : `${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}`;
  const text = [
    `<b>[이벤트 응모]</b> ${esc(ev.title)} #${nAll + 1}`,
    "",
    `이름: ${esc(name)}`,
    `전화번호: ${phoneFmt}`,
    "",
    "소감:",
    esc(message),
    "──────────",
    `기기ID: <code>${deviceId}</code>  IP표식: <code>${ipTag}</code>`,
  ].join("\n");

  await tg(env, "sendMessage", { chat_id: env.TG_CHAT_ID, text, parse_mode: "HTML" });
  return [{ ok: true }, 200];
}
