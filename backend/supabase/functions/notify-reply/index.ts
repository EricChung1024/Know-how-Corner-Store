// 經驗柑仔店｜notify-reply：資深回覆了「待確認清單」的問題後，用 Resend 寄信通知提問的新人。
// 觸發：Supabase Database Webhook（pending_questions 的 UPDATE）。只有「待處理 → 已回覆」的那一次會寄信，做法見 backend/README.md「回覆後通知新人」。
// 站內通知（notified_at、新人首頁的提醒）由資料庫函式 reply_pending 在回覆的同一個動作裡處理；這支函式只負責「再寄一封信」，不寫回資料庫。
//
// 需要的 Secrets（Edge Functions › Secrets）：
//   NEWRESEND_API_KEY  Resend 的 API key（這支專用；notify-pending 用的是另一把 RESEND_API_KEY）
//   WEBHOOK_SECRET     和 notify-pending 共用同一串（Database Webhook 的 header x-webhook-secret 要填一樣的，防止別人亂呼叫來寄信）
//   NEWNOTIFY_TO       （選填）固定收件人，多個用逗號分隔。有填的話，所有「資深回覆了」的信都寄到這裡，不管是哪位新人
//                      （信裡會寫明是給誰的，請收信的人轉告）。沒有網域時，Resend 只能寄到註冊該帳號的信箱，請填那個信箱；
//                      有網域後把它刪掉，就會改成各自寄給提問的新人本人。（和 notify-pending 的 NOTIFY_TO 同一個概念）
//   NEWMAIL_FROM       （選填）寄件人，預設「經驗柑仔店 <onboarding@resend.dev>」。有驗證過的網域後，改成 經驗柑仔店 <noreply@你的網域>
//   SITE_URL           （選填）網站網址，預設 GitHub Pages。
// SUPABASE_URL、SUPABASE_SERVICE_ROLE_KEY 由 Supabase 自動提供，不用設定。
//
// ⚠️ Resend 沒有驗證網域時，只能寄到「註冊那個 Resend 帳號」的信箱；寄給其他人會被 Resend 拒絕（這支函式會回 502 並把原因寫進 Logs）。
//    要讓每一位新人都收得到信，那個 Resend 帳號要先驗證網域。
//
// 部署（沒有 JWT，改用 x-webhook-secret 驗證）：
//   supabase functions deploy notify-reply --no-verify-jwt
//
// 為什麼只會寄一封：pending_questions 之後還會有別的 UPDATE（例如新人打開待確認清單時 seen 變成 true），
// 那些 UPDATE 的 old_record.status 已經是「已回覆」，下面的條件會直接略過。
// 注意：不能用 notified_at 判斷，reply_pending 在回覆的同一個動作就把它填好了，用它判斷會讓每一次回覆都被略過。

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

Deno.serve(async req => {
  const env = (k: string) => Deno.env.get(k) ?? '';
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  if (!env('WEBHOOK_SECRET') || req.headers.get('x-webhook-secret') !== env('WEBHOOK_SECRET')) return json({ error: 'unauthorized' }, 401);
  if (!env('NEWRESEND_API_KEY')) return json({ error: 'NEWRESEND_API_KEY 還沒設定' }, 500);

  let payload: { type?: string; table?: string; record?: Record<string, unknown>; old_record?: Record<string, unknown> | null };
  try { payload = await req.json(); } catch { return json({ error: 'bad json' }, 400); }
  const rec = payload.record, old = payload.old_record;
  if (payload.type !== 'UPDATE' || payload.table !== 'pending_questions' || !rec) return json({ skipped: 'not an update of pending_questions' });
  // 只在「待處理 → 已回覆」的那一次寄信；其他的 UPDATE（已經回覆過、新人看過回覆…）一律略過
  if (rec.status !== '已回覆' || old?.status === '已回覆') return json({ skipped: 'not a new reply' });

  try {
    const r0 = await fetch(`${env('SUPABASE_URL')}/rest/v1/employees?id=eq.${encodeURIComponent(String(rec.employee_id))}&select=name,email`, {
      headers: { apikey: env('SUPABASE_SERVICE_ROLE_KEY'), authorization: `Bearer ${env('SUPABASE_SERVICE_ROLE_KEY')}` },
    });
    if (!r0.ok) throw new Error(`讀資料失敗 ${r0.status}`);
    const asker = ((await r0.json()) as { name?: string; email?: string }[])[0];
    // 固定收件人（沒有網域時，全部集中寄到註冊 Resend 的那個信箱）；沒設才寄給提問的新人本人
    const fixed = env('NEWNOTIFY_TO').split(',').map(x => x.trim()).filter(Boolean);
    if (!fixed.length && !asker?.email) return json({ skipped: 'no recipient' });
    const to = fixed.length ? fixed : [asker!.email!];
    const name = asker?.name || '新人';

    const site = (env('SITE_URL') || 'https://ericchung1024.github.io/Know-how-Corner-Store/').replace(/\/?$/, '/');
    const from = env('NEWMAIL_FROM') || '經驗柑仔店 <onboarding@resend.dev>';
    const who = String(rec.replied_by || '資深同事');
    // lang="zh-Hant"＋繁體字型：沒指定時，信件軟體會用簡體字形顯示「覆」「往」等字
    const html = `<div lang="zh-Hant" style="font-family:'PingFang TC','Microsoft JhengHei','Noto Sans TC',sans-serif;line-height:1.7;color:#2b1d14">
<h2 style="margin:0 0 8px">${fixed.length ? `${esc(name)} 的問題有回覆了` : `${esc(name)}，你的問題有回覆了`}</h2>
${fixed.length ? `<p style="margin:0 0 12px;padding:8px 12px;background:#fff8e6;border:1px dashed #d9805f;font-size:13px">這封信集中寄到固定信箱（目前還不能分別寄給每位新人），請轉告 ${esc(name)}${asker?.email ? `（${esc(asker.email)}）` : ''}：到網站「問答亭 › 待確認清單」查看回覆。</p>` : ''}
<p style="margin:0 0 4px;color:#8a7a6c;font-size:13px">你問的問題</p>
<blockquote style="margin:0 0 12px;padding:10px 14px;background:#f3ebe0;border-left:4px solid #c9b8a6">${esc(rec.question).replace(/\n/g, '<br>')}</blockquote>
<p style="margin:0 0 4px;color:#8a7a6c;font-size:13px">${esc(who)} 的回覆</p>
<blockquote style="margin:0 0 12px;padding:10px 14px;background:#fff3d6;border-left:4px solid #d9805f">${esc(rec.reply).replace(/\n/g, '<br>')}</blockquote>
<p><a href="${esc(site)}#/n/pending" style="display:inline-block;padding:10px 18px;background:#ffc94a;color:#2b1d14;border-radius:10px;text-decoration:none;font-weight:bold">到網站看回覆 ›</a></p>
<p style="color:#8a7a6c;font-size:12px">經驗柑仔店・自動通知</p></div>`;

    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env('NEWRESEND_API_KEY')}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to, subject: fixed.length ? `【經驗柑仔店】${who}回覆了${name}的問題` : `【經驗柑仔店】${who}回覆了你的問題`, html }),
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('Resend 拒絕寄信', r.status, JSON.stringify(out)); return json({ error: 'Resend 拒絕寄信', detail: out }, 502); }

    return json({ sent: 1, id: out.id });
  } catch (e) {
    return json({ error: String(e instanceof Error ? e.message : e) }, 500);
  }
});
