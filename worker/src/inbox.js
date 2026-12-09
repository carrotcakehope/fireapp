// 의견 답장: 개발자는 텔레그램에서 답장, 사용자는 앱에서 보고 답장
// - POST /tg-webhook  ← 텔레그램이 보내는 새 메시지. 의견(또는 사용자 답장) 메시지에 "답장"으로 쓴 글만 그 기기 앞으로 저장한다.
//   secret: TG_WEBHOOK_SECRET (setWebhook의 secret_token과 같은 값). TG_CHAT_ID 대화방에서 온 것만 받는다.
// - GET  /inbox?d=기기ID → { msgs: [{from:"me"|"dev", text, at}], latestDevAt, optout }
// - POST /inbox  (JSON) { deviceId, action: "seen" | "reply" | "optout", opened?, text? }
// - KV: inbox:<기기ID> = { msgs, seenAt, optout } / tgmsg:<텔레그램 메시지번호> = 기기ID

import { tg, esc } from "./feedback.js";

const TTL = 86400 * 180;
const MAX_MSGS = 40;
const MAX_TEXT = 300;
const MAX_DEV_TEXT = 1000;
const REPLY_LIMIT = 10; // 사용자 답장, 기기당 하루

export function cleanId(v) {
  const id = String(v || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 16);
  return id && id !== "unknown" && id !== "nostore" ? id : "";
}

async function loadThread(env, id) {
  try {
    return (await env.FEEDBACK_KV.get("inbox:" + id, "json")) || { msgs: [], seenAt: 0, optout: false };
  } catch {
    return { msgs: [], seenAt: 0, optout: false };
  }
}

function saveThread(env, id, t) {
  t.msgs = t.msgs.slice(-MAX_MSGS);
  return env.FEEDBACK_KV.put("inbox:" + id, JSON.stringify(t), { expirationTtl: TTL });
}

export function mapTgMessage(env, messageId, id) {
  if (!messageId || !id) return Promise.resolve();
  return env.FEEDBACK_KV.put("tgmsg:" + messageId, id, { expirationTtl: TTL }).catch(() => {});
}

// 의견 보내기에서 호출: 보낸 의견을 그 기기 대화에 남겨 둔다 (답장 화면에서 "내가 보낸 의견"으로 보임)
export async function recordFeedback(env, id, category, message, tgMessageId) {
  if (!id) return;
  try {
    let t = await loadThread(env, id);
    // 답변 받기를 껐던 기기가 새 의견을 보내면: 끄기를 풀고 새 대화로 시작.
    // 이전 대화(새 의견보다 앞선 텔레그램 메시지 = 메시지 번호가 더 작은 것)에 답장하면 계속 막는다(blockBeforeMsg).
    if (t.optout) t = { msgs: [], seenAt: 0, optout: false, blockBeforeMsg: tgMessageId || 0 };
    t.msgs.push({ from: "me", text: `[${category}] ${message}`, at: Date.now() });
    await Promise.all([saveThread(env, id, t), mapTgMessage(env, tgMessageId, id)]);
  } catch {}
}

// ── 텔레그램 → Worker ─────────────────────────────
export async function handleTgWebhook(request, env) {
  // 텔레그램은 200이 아니면 같은 걸 계속 다시 보낸다. 거절도 200으로.
  if (!env.TG_WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TG_WEBHOOK_SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("ok");
  }
  try {
    await onTgMessage(env, update.message);
  } catch {}
  return new Response("ok");
}

async function onTgMessage(env, msg) {
  if (!msg || String(msg.chat?.id) !== String(env.TG_CHAT_ID) || msg.from?.is_bot) return;
  const reply = msg.reply_to_message;
  if (!reply) return; // 답장이 아닌 일반 대화는 무시
  const say = (text) => tg(env, "sendMessage", {
    chat_id: env.TG_CHAT_ID,
    text,
    parse_mode: "HTML",
    reply_parameters: { message_id: msg.message_id },
  });

  // 어느 기기인지: 보낼 때 저장해 둔 번호표 → 없으면(예전 의견) 메시지 안의 "기기ID: xxx"
  let id = "";
  try { id = cleanId(await env.FEEDBACK_KV.get("tgmsg:" + reply.message_id)); } catch {}
  const replyText = String(reply.text || reply.caption || "");
  // 글자로 찾는 건 의견 메시지("의견이 왔어요")와 사용자 답장("[답장]")만. 이벤트 응모 등 다른 메시지는 제외.
  const isFeedbackMsg = /^\[[^\]]+\] 의견이 왔어요/.test(replyText) || /^\[답장\]/.test(replyText);
  if (!id && isFeedbackMsg) {
    const m = replyText.match(/기기ID:\s*([a-zA-Z0-9]+)/);
    id = m ? cleanId(m[1]) : "";
  }
  if (!id) {
    await say("답장은 의견 메시지(또는 사용자 답장 메시지)에만 할 수 있어요. 전달하지 않았어요.");
    return;
  }

  const text = String(msg.text || "").trim();
  if (!text) {
    await say("글자만 보낼 수 있어요.");
    return;
  }

  const t = await loadThread(env, id);
  if (t.optout) {
    await say(`기기 <code>${id}</code> 사용자는 답변 받기를 껐어요. 전달하지 않았어요.`);
    return;
  }
  // 텔레그램 메시지 번호는 한 대화방 안에서 계속 커진다. 새 의견 메시지보다 번호가 작으면 이전 대화.
  if (t.blockBeforeMsg && reply.message_id < t.blockBeforeMsg) {
    await say(`이전 대화는 사용자가 답변 받기를 껐어요. 전달하지 않았어요. 새로 온 의견 메시지에 답장해 주세요.`);
    return;
  }
  // 저장해 둔 대화가 없으면(기능 도입 전 의견) 원래 의견 내용을 텔레그램 메시지에서 꺼내 앞에 넣는다
  if (!t.msgs.length && /^\[[^\]]+\] 의견이 왔어요/.test(replyText)) {
    const head = replyText.split(/\n연락처:/)[0];
    const lines = head.split("\n");
    const cat = (lines[0].match(/^\[(.+?)\]/) || [])[1];
    const original = lines.slice(1).join("\n").trim();
    if (original) t.msgs.push({ from: "me", text: cat ? `[${cat}] ${original}` : original, at: reply.date ? reply.date * 1000 : Date.now() });
  }
  t.msgs.push({ from: "dev", text: text.slice(0, MAX_DEV_TEXT), at: Date.now() });
  await saveThread(env, id, t);
  const ack = await say(`전달할게요. 기기 <code>${id}</code> 사용자가 앱을 열면 보여요.`);
  await mapTgMessage(env, ack?.result?.message_id, id);
}

// ── 앱 → Worker ─────────────────────────────
export async function handleInboxGet(url, env) {
  const id = cleanId(url.searchParams.get("d"));
  if (!id || !env.FEEDBACK_KV) return { msgs: [], latestDevAt: 0, optout: false };
  const t = await loadThread(env, id);
  if (t.optout) return { msgs: [], latestDevAt: 0, optout: true };
  const dev = t.msgs.filter((m) => m.from === "dev");
  if (!dev.length) return { msgs: [], latestDevAt: 0, optout: false }; // 답변이 없으면 아무것도 안 보여줌
  return { msgs: t.msgs, latestDevAt: dev[dev.length - 1].at, optout: false };
}

export async function handleInboxPost(request, env) {
  if (!env.FEEDBACK_KV || !env.TG_TOKEN || !env.TG_CHAT_ID) return [{ ok: false, error: "not_configured" }, 503];
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return [{ ok: false, error: "invalid" }, 400];
  }
  const id = cleanId(body.deviceId);
  if (!id) return [{ ok: false, error: "invalid" }, 400];
  const t = await loadThread(env, id);
  const devMsgs = t.msgs.filter((m) => m.from === "dev");
  if (!devMsgs.length || t.optout) return [{ ok: false, error: "no_thread" }, 400];

  const tgSend = async (text) => {
    const sent = await tg(env, "sendMessage", { chat_id: env.TG_CHAT_ID, text, parse_mode: "HTML" });
    await mapTgMessage(env, sent?.result?.message_id, id);
  };

  if (body.action === "seen") {
    const latest = devMsgs[devMsgs.length - 1].at;
    if ((t.seenAt || 0) >= latest) return [{ ok: true }, 200]; // 이미 알림 보냄
    t.seenAt = Date.now();
    await saveThread(env, id, t);
    await tgSend(body.opened
      ? `기기 <code>${id}</code> 사용자가 답변을 읽었어요.`
      : `기기 <code>${id}</code> 사용자가 답변 알림을 닫았어요 (안 열어봄).`);
    return [{ ok: true }, 200];
  }

  if (body.action === "reply") {
    const text = String(body.text || "").trim();
    if (!text || text.length > MAX_TEXT) return [{ ok: false, error: "invalid" }, 400];
    const day = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const key = `ib:${day}:${id}`;
    const n = Number(await env.FEEDBACK_KV.get(key)) || 0;
    if (n >= REPLY_LIMIT) return [{ ok: false, error: "limit" }, 429];
    await env.FEEDBACK_KV.put(key, String(n + 1), { expirationTtl: 86400 * 2 });
    t.msgs.push({ from: "me", text, at: Date.now() });
    t.seenAt = Date.now();
    await saveThread(env, id, t);
    await tgSend([
      `<b>[답장]</b> 사용자가 답했어요`,
      "",
      esc(text),
      "",
      "──────────",
      `기기ID: <code>${id}</code>`,
      `이 메시지에 답장하면 그 기기로 전달돼요.`,
    ].join("\n"));
    return [{ ok: true }, 200];
  }

  if (body.action === "optout") {
    t.optout = true;
    await saveThread(env, id, t);
    await tgSend(`기기 <code>${id}</code> 사용자가 <b>답변 받기를 껐어요</b>. 이 대화에는 더 답장해도 전달되지 않아요. (새 의견을 보내오면 그 의견에는 답장할 수 있어요)`);
    return [{ ok: true }, 200];
  }

  return [{ ok: false, error: "invalid" }, 400];
}
