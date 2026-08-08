// ---------------------------------------------------------------------------
// SMTP + webhook alert notifier
// ---------------------------------------------------------------------------
//
// Thin wrapper over nodemailer + optional webhook channels for the upstream
// sentinel's alerts. Every channel is best-effort: one failing channel never
// prevents the others from running, and sendAlert never throws.

import nodemailer from "nodemailer";
import {
  MAIL_CONFIGURED,
  ALERT_CONFIGURED,
  ALERT_WEBHOOK_CONFIGURED,
  ALERT_WEBHOOK_TYPE,
  ALERT_WEBHOOK_URL,
  SERVERCHAN_SENDKEY,
  SERVERCHAN_NOIP,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
  SMTP_PASS,
  SMTP_FROM,
  ALERT_TO,
} from "./config.mjs";

let _transport = null;

function transport() {
  if (_transport) return _transport;
  _transport = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    // Only attach auth when credentials are present (some relays are open on
    // the local network / use IP allowlisting instead).
    ...(SMTP_USER ? { auth: { user: SMTP_USER, pass: SMTP_PASS } } : {}),
  });
  return _transport;
}

const trimChars = (s, max) => Array.from(String(s || "")).slice(0, max).join("");

function serverChanUrl() {
  if (ALERT_WEBHOOK_URL) return ALERT_WEBHOOK_URL;
  return `https://sctapi.ftqq.com/${SERVERCHAN_SENDKEY}.send`;
}

async function postJson(url, payload) {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json;charset=utf-8" },
    body: JSON.stringify(payload),
  });
  const body = await resp.text().catch(() => "");
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
  return body;
}

async function sendSmtpAlert(subject, text) {
  if (!MAIL_CONFIGURED) return false;
  const info = await transport().sendMail({
    from: SMTP_FROM,
    to: ALERT_TO.join(", "),
    subject,
    text,
  });
  console.log(`[mail] 已发送告警「${subject}」→ ${ALERT_TO.join(", ")} (id=${info.messageId})`);
  return true;
}

async function sendWebhookAlert(subject, text) {
  if (!ALERT_WEBHOOK_CONFIGURED) return false;

  if (ALERT_WEBHOOK_TYPE === "message_pusher") {
    // Message Pusher 自定义 Webhook：配合用户给出的提取规则
    // {title:"title", description:"message", content:"message"}，因此发送
    // 顶层 {title, message}。
    await postJson(ALERT_WEBHOOK_URL, { title: subject, message: text });
    console.log(`[webhook] Message Pusher 已发送告警「${subject}」`);
    return true;
  }

  if (ALERT_WEBHOOK_TYPE === "serverchan") {
    const body = await postJson(serverChanUrl(), {
      title: trimChars(subject, 32),
      desp: text,
      short: trimChars(text.replace(/\s+/g, " "), 64),
      ...(SERVERCHAN_NOIP !== "" && { noip: SERVERCHAN_NOIP }),
    });
    try {
      const data = JSON.parse(body);
      if (typeof data?.code === "number" && data.code !== 0) {
        throw new Error(data?.message || data?.info || `Server酱 code=${data.code}`);
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        // Some compatible endpoints return plain text; HTTP 2xx is enough.
      } else {
        throw e;
      }
    }
    console.log(`[webhook] Server酱 已发送告警「${subject}」`);
    return true;
  }

  console.warn(`[webhook] 未支持的 ALERT_WEBHOOK_TYPE=${ALERT_WEBHOOK_TYPE}，跳过告警: ${subject}`);
  return false;
}

/**
 * sendAlert delivers a plain-text alert through every configured channel.
 * Best-effort: never throws, logs the outcome. Returns true if at least one
 * configured channel succeeded.
 */
export async function sendAlert(subject, text) {
  if (!ALERT_CONFIGURED) {
    console.warn(`[alert] 未配置 SMTP 或 Webhook，跳过告警: ${subject}`);
    return false;
  }

  let ok = false;
  if (MAIL_CONFIGURED) {
    try {
      ok = (await sendSmtpAlert(subject, text)) || ok;
    } catch (e) {
      console.error(`[mail] 告警发送失败「${subject}」: ${e?.message || e}`);
    }
  }
  if (ALERT_WEBHOOK_CONFIGURED) {
    try {
      ok = (await sendWebhookAlert(subject, text)) || ok;
    } catch (e) {
      console.error(`[webhook] 告警发送失败「${subject}」: ${e?.message || e}`);
    }
  }
  return ok;
}

/**
 * verifyMailer checks SMTP and logs webhook readiness at startup so config
 * problems surface immediately instead of on the first alert. Best-effort.
 */
export async function verifyMailer() {
  let ok = false;
  if (MAIL_CONFIGURED) {
    try {
      await transport().verify();
      console.log(`[mail] SMTP 就绪: ${SMTP_HOST}:${SMTP_PORT} → ${ALERT_TO.join(", ")}`);
      ok = true;
    } catch (e) {
      console.error(`[mail] SMTP 校验失败 (${SMTP_HOST}:${SMTP_PORT}): ${e?.message || e}`);
    }
  }
  if (ALERT_WEBHOOK_CONFIGURED) {
    const target = ALERT_WEBHOOK_TYPE === "serverchan"
      ? (ALERT_WEBHOOK_URL || "https://sctapi.ftqq.com/<sendkey>.send")
      : ALERT_WEBHOOK_URL;
    console.log(`[webhook] ${ALERT_WEBHOOK_TYPE} 就绪: ${target}`);
    ok = true;
  }
  return ok;
}
