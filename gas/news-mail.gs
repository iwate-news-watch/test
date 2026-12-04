/**
 * NAMBU 岩手県市町村新着情報 — 定時更新とメール通知（Google Apps Script）
 *
 * このファイルを Apps Script のエディタに貼り付け、setup() を1回実行して使います。
 *
 *   11時 / 17時ごろ（10分前後）  pressButton()  公開ページの「今すぐ更新」と同じく中継サーバー経由で取得を実行
 *   その約40分後（50分前後）     sendDigest()   前回のメール以降に増えた記事をまとめてメール
 * Apps Script の定時実行は指定時刻の前後15分ほどの幅で動きます。
 *
 * 前回のメールに含めた最後の取得より後の記事を送るので、ほかの人がボタンで更新した分も入ります。
 * （11時のメール＝前日17時のメール以降の分、17時のメール＝11時のメール以降の分）
 *
 * スクリプト プロパティ（任意。「プロジェクトの設定 → スクリプト プロパティ」）
 *   MAIL_TO     送り先（カンマ区切りで複数可）。未設定ならこのスクリプトを実行するアカウントのアドレス
 *   SKIP_EMPTY  "true" にすると、増えた記事がないときはメールを送らない
 */

const CONFIG = {
  // 中継サーバー（docs/config.json の trigger_url と同じ）と、そこが受け付ける公開ページのオリジン
  WORKER_URL: "https://iwate-news-trigger.iwate-news.workers.dev",
  ORIGIN: "https://iwate-news-watch.github.io",
  // 日ごとの結果ファイル（公開リポジトリなのでログイン不要）
  DAILY_URL: "https://raw.githubusercontent.com/iwate-news-watch/test/main/state/daily/",
  PAGE_URL: "https://iwate-news-watch.github.io/test/",
  SITE_NAME: "NAMBU 岩手県市町村新着情報",
  TZ: "Asia/Tokyo",
  SLOTS: [11, 17], // 取得を起動する時刻（時）
  PRESS_MINUTE: 10, // 起動する分（前後15分の幅で動く）
  MAIL_MINUTE: 50, // メールを送る分。取得の完了と raw ファイルの更新（最大5分の遅れ）を待つ
  MAX_DAYS: 10, // メールが止まっていた場合に、さかのぼって読む最大日数
};

const PROP_LAST_SENT = "LAST_SENT_FETCH"; // 最後にメールに含めた取得の時刻（ISO 形式）
const PROP_LAST_PRESS = "LAST_PRESS"; // 最後に pressButton() で取得を受け付けてもらった時刻

/** 時間主導トリガーを作り直す。最初に1回だけ手動で実行する（再実行しても重複しない）。 */
function setup() {
  ScriptApp.getProjectTriggers()
    .filter((t) => ["pressButton", "sendDigest"].includes(t.getHandlerFunction()))
    .forEach((t) => ScriptApp.deleteTrigger(t));
  CONFIG.SLOTS.forEach((hour) => {
    ScriptApp.newTrigger("pressButton").timeBased().everyDays(1)
      .atHour(hour).nearMinute(CONFIG.PRESS_MINUTE).inTimezone(CONFIG.TZ).create();
    ScriptApp.newTrigger("sendDigest").timeBased().everyDays(1)
      .atHour(hour).nearMinute(CONFIG.MAIL_MINUTE).inTimezone(CONFIG.TZ).create();
  });
  Logger.log("トリガーを設定しました: " + CONFIG.SLOTS.map((h) =>
    "取得 " + h + ":" + pad(CONFIG.PRESS_MINUTE) + " ごろ / メール " + h + ":" + pad(CONFIG.MAIL_MINUTE) + " ごろ").join(", "));
}

/** 公開ページの「今すぐ更新」ボタンと同じ操作をする。 */
function pressButton() {
  const props = PropertiesService.getScriptProperties();
  const pressedAt = new Date();
  const res = UrlFetchApp.fetch(CONFIG.WORKER_URL.replace(/\/+$/, "") + "/trigger", {
    method: "post",
    headers: { Origin: CONFIG.ORIGIN },
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let body = {};
  try { body = JSON.parse(res.getContentText()); } catch (e) {}
  if (code === 202) {
    props.setProperty(PROP_LAST_PRESS, pressedAt.toISOString());
    Logger.log("取得を開始しました");
  } else if (code === 429) {
    // 直前にほかの人が更新した・実行中など。その結果をメールに使うので問題ない
    Logger.log("受け付けられませんでした（" + (body.reason || "制限中") + "）。直前の取得結果を使います");
  } else {
    throw new Error("更新ボタンの呼び出しに失敗しました: " + code + " " + res.getContentText().slice(0, 300));
  }
}

/** 前回のメール以降に増えた記事をまとめて送る。 */
function sendDigest() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const now = new Date();
    const since = props.getProperty(PROP_LAST_SENT)
      ? new Date(props.getProperty(PROP_LAST_SENT))
      : previousSlot(now);

    // 今回受け付けてもらった取得の結果がまだ読めない（取得中・raw ファイルの更新待ち）ときは少し待つ
    const pressed = props.getProperty(PROP_LAST_PRESS) ? new Date(props.getProperty(PROP_LAST_PRESS)) : null;
    const waitFor = pressed && now - pressed < 2 * 60 * 60 * 1000 ? new Date(pressed.getTime() - 60 * 1000) : null;
    let days = loadDays(since, now);
    let digest = collect(days, since);
    for (let i = 0; i < 4 && waitFor && !(digest.latest && digest.latest >= waitFor); i++) {
      Utilities.sleep(60 * 1000);
      days = loadDays(since, now);
      digest = collect(days, since);
    }

    if (digest.total === 0 && props.getProperty("SKIP_EMPTY") === "true") {
      Logger.log("増えた記事がないため送信しませんでした");
    } else {
      const mail = buildMail(digest, since, now);
      MailApp.sendEmail({
        to: props.getProperty("MAIL_TO") || Session.getEffectiveUser().getEmail(),
        subject: mail.subject,
        body: mail.text,
        htmlBody: mail.html,
        name: CONFIG.SITE_NAME,
      });
      Logger.log("送信しました: " + mail.subject);
    }
    // 読めたデータのうち最新の取得までを「送信済み」にする。raw ファイルが古くて
    // 取りこぼした取得があっても、次回はそれより後の分として送られる
    if (digest.latest && digest.latest > since) {
      props.setProperty(PROP_LAST_SENT, digest.latest.toISOString());
    }
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------

/** 件名用: この回の区切り（12時を過ぎてから送っても「11時」）。区切りの前に手動で実行したら実際の時刻。 */
function slotLabel(now) {
  const hour = Number(Utilities.formatDate(now, CONFIG.TZ, "H"));
  const done = CONFIG.SLOTS.filter((h) => h <= hour);
  return Utilities.formatDate(now, CONFIG.TZ, "M月d日 ") +
    (done.length ? Math.max(...done) + "時" : Utilities.formatDate(now, CONFIG.TZ, "H:mm") + " ");
}

/** 初回用: この回の1つ前の区切り（11時の回なら前日17時、17時の回なら当日11時）。 */
function previousSlot(now) {
  const hour = Number(Utilities.formatDate(now, CONFIG.TZ, "H"));
  const today = Utilities.formatDate(now, CONFIG.TZ, "yyyy-MM-dd");
  const slots = CONFIG.SLOTS.slice().sort((a, b) => a - b);
  const done = slots.filter((h) => h <= hour); // 今日すでに来た区切り
  if (done.length >= 2) return jst(today, pad(done[done.length - 2]) + ":00");
  if (done.length === 1) return jst(shiftDay(today, -1), pad(slots[slots.length - 1]) + ":00");
  // 最初の区切りより前に手動で実行したとき: 前日の最後から1つ前の区切り
  return jst(shiftDay(today, -1), pad(slots[Math.max(0, slots.length - 2)]) + ":00");
}

function loadDays(since, now) {
  const first = Utilities.formatDate(since, CONFIG.TZ, "yyyy-MM-dd");
  const last = Utilities.formatDate(now, CONFIG.TZ, "yyyy-MM-dd");
  const dates = [];
  for (let d = last; d >= first && dates.length < CONFIG.MAX_DAYS; d = shiftDay(d, -1)) dates.unshift(d);
  const days = [];
  dates.forEach((d) => {
    const res = UrlFetchApp.fetch(CONFIG.DAILY_URL + d + ".json", { muteHttpExceptions: true });
    if (res.getResponseCode() === 200) days.push(JSON.parse(res.getContentText()));
    else if (res.getResponseCode() !== 404) throw new Error(d + " のデータを読めません: " + res.getResponseCode());
  });
  return days; // 古い日 → 新しい日
}

/** since より後の取得で増えた記事を、自治体ごとにまとめる。 */
function collect(days, since) {
  const byMuni = {};
  const order = [];
  const seen = {};
  let total = 0;
  let latest = null;
  let first = null;
  days.forEach((day) => {
    if (day.last_fetched) {
      const t = jst(day.date, day.last_fetched);
      if (!latest || t > latest) latest = t;
    }
    day.municipalities.forEach((m) => {
      (m.new || []).forEach((item) => {
        const t = jst(day.date, item.fetched_at || day.last_fetched);
        if (!(t > since) || seen[item.url]) return;
        seen[item.url] = true;
        if (!byMuni[m.name]) { byMuni[m.name] = []; order.push(m.name); }
        byMuni[m.name].push({ ...item, at: t });
        total++;
        if (!first || t < first) first = t;
      });
    });
  });
  // 新しく取得したものほど上に
  order.forEach((n) => byMuni[n].sort((a, b) => b.at - a.at));
  const lastDay = days[days.length - 1];
  const errors = lastDay ? lastDay.municipalities.filter((m) => m.status === "error").map((m) => m.name) : [];
  return { byMuni, order, total, latest, first, errors };
}

function buildMail(digest, since, now) {
  const slot = slotLabel(now);
  const subject = "【NAMBU】" + slot + "のまとめ 新着" + digest.total + "件";
  const range = "対象: " + fmt(since) + " より後の取得" + (digest.latest ? "（最終取得 " + fmt(digest.latest) + "）" : "");

  const text = [CONFIG.SITE_NAME, range, ""];
  const html = ['<div style="font-family:sans-serif;line-height:1.6;max-width:640px">',
    "<p style=\"margin:0 0 4px;color:#666;font-size:13px\">" + esc(CONFIG.SITE_NAME) + "</p>",
    "<p style=\"margin:0 0 16px;color:#666;font-size:13px\">" + esc(range) + "</p>"];

  if (digest.errors.length) {
    text.push("■ 最新の取得で取得エラー: " + digest.errors.join("、"), "");
    html.push('<p style="background:#fdecec;color:#b3261e;padding:8px 12px;border-radius:8px">⚠ 最新の取得で取得エラー: ' +
      esc(digest.errors.join("、")) + "</p>");
  }
  if (digest.total === 0) {
    text.push("前回のメールから新しい記事はありません");
    html.push("<p>前回のメールから新しい記事はありません</p>");
  }
  digest.order.forEach((name) => {
    const items = digest.byMuni[name];
    text.push("■ " + name + "（" + items.length + "件）");
    html.push('<h3 style="font-size:16px;margin:20px 0 6px;border-bottom:1px solid #ddd">' + esc(name) +
      ' <span style="font-size:12px;color:#0a6bc2">' + items.length + "件</span></h3><ul style=\"padding-left:18px;margin:0\">");
    items.forEach((i) => {
      const date = i.date ? "（" + i.date.replace(/^\d{4}-0?(\d+)-0?(\d+)$/, "$1/$2") + "）" : "";
      text.push("・" + i.title + date, "  " + i.url);
      html.push('<li style="margin:0 0 6px"><a href="' + esc(i.url) + '">' + esc(i.title) + "</a>" +
        (date ? ' <span style="color:#888;font-size:12px">' + esc(date) + "</span>" : "") + "</li>");
    });
    text.push("");
    html.push("</ul>");
  });
  text.push("", "一覧ページ: " + CONFIG.PAGE_URL);
  html.push('<p style="margin-top:24px;font-size:13px"><a href="' + esc(CONFIG.PAGE_URL) + '">一覧ページを開く</a></p></div>');
  return { subject, text: text.join("\n"), html: html.join("") };
}

// --- 小物 -------------------------------------------------------------------

function jst(date, hm) { return new Date(date + "T" + (hm || "00:00") + ":00+09:00"); }
function shiftDay(iso, n) {
  const d = new Date(iso + "T12:00:00+09:00");
  d.setUTCDate(d.getUTCDate() + n);
  return Utilities.formatDate(d, CONFIG.TZ, "yyyy-MM-dd");
}
function pad(h) { return (h < 10 ? "0" : "") + h; }
function fmt(d) { return Utilities.formatDate(d, CONFIG.TZ, "M/d H:mm"); }
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
