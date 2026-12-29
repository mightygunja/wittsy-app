/**
 * Weekly email digest (sent through Resend).
 *
 * Pushes only reach people who installed the iPhone app or allowed browser
 * notifications; most Wittz accounts were made on the web. Once a week,
 * everyone who created an account gets a short email: last week's Daily
 * Prompt winners, today's prompt, and the nightly Wittz Hour, with a Play link.
 *
 * Who gets it:
 *   - accounts only (guests have no email), with users/{uid}.notificationPrefs.weeklyEmail !== false
 *   - EU/EEA/UK/Swiss players only if they turned it on themselves (emailConsent === true)
 *   - Apple "Hide My Email" addresses only once config/email.includeAppleRelay is true
 *     (the sending domain must first be registered with Apple, or those bounce)
 *
 * Setup (nothing sends until all of this is done):
 *   - secret RESEND_API_KEY  (npx firebase functions:secrets:set RESEND_API_KEY)
 *   - config/email { enabled: true, from, replyTo, mailingAddress }  (CAN-SPAM needs a postal address)
 *   - test: set config/email.testTo to an address → one digest goes there, then testTo is cleared
 *
 * Unsubscribe: every email has a signed link (and List-Unsubscribe one-click
 * headers) to emailUnsubscribe, which sets notificationPrefs.weeklyEmail = false.
 * The players can also switch it off in Settings → Notifications.
 */

const functions = require('firebase-functions');
const admin = require('firebase-admin');
const crypto = require('crypto');
const dns = require('dns').promises;

const db = () => admin.firestore();
const TZ = 'America/New_York';
const SITE = 'https://www.wittz.app';
const UNSUBSCRIBE_URL = 'https://us-central1-wittsy-51992.cloudfunctions.net/emailUnsubscribe';
const DEFAULT_DAILY_LIMIT = 95; // Resend free plan: 100 emails/day

// EU + EEA + UK + Switzerland: opt-in only
const OPT_IN_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV',
  'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'UK', 'CH',
]);

const configRef = () => db().doc('config/email');
const linkKeyRef = () => db().doc('_private/emailLinks'); // no client access (no rules match)

const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

async function linkKey() {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(linkKeyRef());
    if (snap.exists && snap.data().key) return snap.data().key;
    const key = crypto.randomBytes(32).toString('hex');
    tx.set(linkKeyRef(), { key, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    return key;
  });
}

const signUid = (key, uid) => crypto.createHmac('sha256', key).update(`unsub:${uid}`).digest('hex').slice(0, 32);
const unsubscribeLink = (key, uid) => `${UNSUBSCRIBE_URL}?u=${encodeURIComponent(uid)}&t=${signUid(key, uid)}`;

/** ISO week id in Eastern time, e.g. 2027-W01 (one digest per person per week). */
function weekId(date = new Date()) {
  const et = new Date(date.toLocaleString('en-US', { timeZone: TZ }));
  const d = new Date(Date.UTC(et.getFullYear(), et.getMonth(), et.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** What's in this week's email (same for everyone). */
async function gatherContent() {
  const since = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
  const days = await db().collection('dailyPrompts').where('date', '>=', since).get();
  const winners = days.docs
    .map((d) => d.data())
    .filter((d) => d.status === 'closed' && Array.isArray(d.results) && d.results.length)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 3)
    .map((d) => {
      const top = d.results.find((r) => r.rank === 1) || d.results[0];
      return { prompt: d.text, username: top.username || 'Player', answer: top.answer, votes: top.votes || 0 };
    });
  const pointer = (await db().doc('config/dailyPrompt').get()).data() || {};
  let today = null;
  if (pointer.date) {
    const t = (await db().collection('dailyPrompts').doc(pointer.date).get()).data();
    if (t && t.status === 'open') today = t.text;
  }
  return { winners, today };
}

/** Build one email. */
function renderDigest({ username, content, unsubscribeUrl, mailingAddress }) {
  const { winners, today } = content;
  const name = escapeHtml(username || 'there');
  const subject = winners.length
    ? `😂 This week's funniest Wittz answer: "${winners[0].answer.slice(0, 60)}"`
    : "🔥 Wittz Hour is every night at 8 PM ET";

  const button = (href, label) =>
    `<a href="${href}" style="display:inline-block;background:#6C63FF;color:#ffffff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px;font-size:16px">${label}</a>`;

  const winnersHtml = winners.length
    ? `<h2 style="font-size:18px;margin:24px 0 8px">🏆 Daily Prompt winners</h2>` +
      winners.map((w) => `
        <div style="background:#F4F3FF;border-radius:10px;padding:12px 14px;margin:0 0 10px">
          <div style="color:#666;font-size:13px">${escapeHtml(w.prompt)}</div>
          <div style="font-size:17px;font-weight:700;margin:4px 0">"${escapeHtml(w.answer)}"</div>
          <div style="color:#666;font-size:13px">by ${escapeHtml(w.username)} · ${w.votes} vote${w.votes === 1 ? '' : 's'}</div>
        </div>`).join('')
    : '';

  const todayHtml = today
    ? `<h2 style="font-size:18px;margin:24px 0 8px">📝 Today's Daily Prompt</h2>
       <p style="font-size:17px;margin:0 0 12px">${escapeHtml(today)}</p>
       ${button(`${SITE}/daily`, 'Answer in 10 seconds')}`
    : '';

  const html = `<!DOCTYPE html><html><body style="margin:0;background:#ffffff;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1a1a2e">
  <div style="max-width:560px;margin:0 auto;padding:24px 20px">
    <div style="font-size:26px;font-weight:800;color:#6C63FF">Wittz</div>
    <p style="font-size:16px;margin:16px 0">Hi ${name},</p>
    <p style="font-size:16px;margin:0 0 16px">Live games with real players every night at <b>8 PM Eastern</b>: Wittz Hour. Grab a seat, write the funniest answer, vote on the rest.</p>
    ${button(`${SITE}/play`, 'Play now')}
    ${winnersHtml}
    ${todayHtml}
    <hr style="border:none;border-top:1px solid #eee;margin:28px 0 12px">
    <p style="color:#888;font-size:12px;line-height:18px;margin:0">
      You're getting this weekly email because you have a Wittz account.
      <a href="${unsubscribeUrl}" style="color:#888">Unsubscribe</a> or turn it off in Settings → Notifications.<br>
      Gunja Consulting, Inc. · ${escapeHtml(mailingAddress)}
    </p>
  </div></body></html>`;

  const text = [
    `Hi ${username || 'there'},`,
    '',
    'Live games with real players every night at 8 PM Eastern: Wittz Hour.',
    `Play now: ${SITE}/play`,
    ...(winners.length ? ['', "This week's Daily Prompt winners:",
      ...winners.map((w) => `- ${w.prompt}\n  "${w.answer}" by ${w.username} (${w.votes} vote${w.votes === 1 ? '' : 's'})`)] : []),
    ...(today ? ['', `Today's Daily Prompt: ${today}`, `Answer: ${SITE}/daily`] : []),
    '',
    `Unsubscribe: ${unsubscribeUrl}`,
    `Gunja Consulting, Inc. · ${mailingAddress}`,
  ].join('\n');

  return { subject, html, text };
}

async function sendEmail({ cfg, to, email, unsubscribeUrl, idempotencyKey }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${String(process.env.RESEND_API_KEY || '').trim()}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify({
      from: cfg.from,
      to: [to],
      reply_to: cfg.replyTo || undefined,
      subject: email.subject,
      html: email.html,
      text: email.text,
      headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend ${res.status}: ${body.slice(0, 200)}`);
  }
}

const isOptInRegion = (country, timezone) =>
  (country && OPT_IN_COUNTRIES.has(String(country).toUpperCase())) ||
  (typeof timezone === 'string' && timezone.startsWith('Europe/'));

// Email domains in Europe (e.g. .de, .co.uk): treat as EU/UK when no app data says otherwise
const EU_TLD = new Set([...OPT_IN_COUNTRIES].map((c) => (c === 'GB' ? 'uk' : c.toLowerCase())).concat(['eu']));
const europeanEmail = (email) => EU_TLD.has(String(email).split('.').pop().toLowerCase());

/**
 * EU/UK/EEA/Swiss players: from app sessions (analyticsEvents, kept 90 days)
 * plus the copy telemetry keeps on the profile (users/{uid}.analytics).
 */
async function optInRegionUids() {
  const snap = await db().collection('analyticsEvents').select('userId', 'country', 'timezone').get();
  const out = new Set();
  snap.forEach((d) => {
    const { userId, country, timezone } = d.data();
    if (userId && isOptInRegion(country, timezone)) out.add(userId);
  });
  return out;
}

/** Drop addresses whose domain can't receive mail (typos like gmial.com) to avoid bounces. */
async function domainsWithMail(emails) {
  const ok = new Set();
  const domains = [...new Set(emails.map((e) => e.split('@')[1].toLowerCase()))];
  await Promise.all(domains.map(async (d) => {
    try {
      const mx = await dns.resolveMx(d);
      if (mx && mx.length) ok.add(d);
    } catch (err) {
      // Lookup failures other than "no such domain / no MX" shouldn't drop people
      if (!['ENOTFOUND', 'ENODATA', 'ENONAME'].includes(err.code)) ok.add(d);
    }
  }));
  return ok;
}

/** Everyone who should get this week's email. */
async function recipients(cfg, week) {
  const authUsers = [];
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    authUsers.push(...page.users);
    pageToken = page.pageToken;
  } while (pageToken);

  const emailOf = (u) => u.email || ((u.providerData.find((p) => p.email) || {}).email) || null;
  const candidates = authUsers.filter((u) => {
    const email = emailOf(u);
    return u.providerData.length > 0 && email && !u.disabled &&
      !/@(example|test)\.com$/i.test(email) &&
      (cfg.includeAppleRelay === true || !/@privaterelay\.appleid\.com$/i.test(email));
  });
  if (!candidates.length) return [];
  const mailDomains = await domainsWithMail(candidates.map(emailOf));

  const docs = new Map();
  const refs = candidates.map((u) => db().collection('users').doc(u.uid));
  for (let i = 0; i < refs.length; i += 300) {
    (await db().getAll(...refs.slice(i, i + 300))).forEach((d) => { if (d.exists) docs.set(d.id, d.data()); });
  }
  const optInRegion = await optInRegionUids();

  const lastSent = (p) => (p.lastDigestAt && p.lastDigestAt.toMillis ? p.lastDigestAt.toMillis() : 0);
  return candidates
    .filter((u) => docs.has(u.uid))
    .map((u) => ({ uid: u.uid, email: emailOf(u), profile: docs.get(u.uid) }))
    .filter(({ uid, email, profile }) => {
      const prefs = profile.notificationPrefs || {};
      if (prefs.weeklyEmail === false || prefs.enabled === false) return false;
      if (!mailDomains.has(email.split('@')[1].toLowerCase())) return false;
      const a = profile.analytics || {};
      const european = optInRegion.has(uid) || isOptInRegion(a.country, a.timezone) || europeanEmail(email);
      if (european && profile.emailConsent !== true) return false;
      return profile.lastDigestWeek !== week;
    })
    // Never-emailed first, then longest ago, so a capped run reaches everyone over time
    .sort((x, y) => lastSent(x.profile) - lastSent(y.profile));
}

async function loadConfig() {
  const cfg = (await configRef().get()).data() || {};
  const missing = ['from', 'mailingAddress'].filter((k) => !cfg[k]);
  if (!String(process.env.RESEND_API_KEY || '').trim()) missing.push('RESEND_API_KEY secret');
  return { cfg, missing };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fridays 5 PM Eastern, a few hours before that night's Wittz Hour. */
const weeklyEmailDigest = functions
  .runWith({ secrets: ['RESEND_API_KEY'], timeoutSeconds: 540 })
  .pubsub.schedule('0 17 * * 5')
  .timeZone(TZ)
  .onRun(async () => {
    const { cfg, missing } = await loadConfig();
    if (cfg.enabled !== true || missing.length) {
      console.log(`✉️ Weekly digest skipped (enabled=${cfg.enabled === true}; missing: ${missing.join(', ') || 'none'})`);
      return null;
    }
    const week = weekId();
    const [content, key, list] = await Promise.all([gatherContent(), linkKey(), recipients(cfg, week)]);
    const limit = Number(cfg.dailyLimit) || DEFAULT_DAILY_LIMIT;
    let sent = 0;
    let failed = 0;
    for (const r of list.slice(0, limit)) {
      const unsubscribeUrl = unsubscribeLink(key, r.uid);
      const email = renderDigest({ username: r.profile.username, content, unsubscribeUrl, mailingAddress: cfg.mailingAddress });
      try {
        await sendEmail({ cfg, to: r.email, email, unsubscribeUrl, idempotencyKey: `digest-${week}-${r.uid}` });
        await db().collection('users').doc(r.uid).update({
          lastDigestWeek: week,
          lastDigestAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        sent++;
      } catch (err) {
        failed++;
        console.warn('Digest send failed:', err.message);
      }
      await sleep(600); // Resend allows 2 requests/second
    }
    console.log(`✉️ Weekly digest ${week}: sent ${sent}, failed ${failed}, eligible ${list.length}, limit ${limit}`);
    return null;
  });

/** Admin test: set config/email.testTo = "you@…" → one digest to that address. */
const sendTestDigest = functions
  .runWith({ secrets: ['RESEND_API_KEY'] })
  .firestore.document('config/email')
  .onWrite(async (change) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : {};
    if (!after || !after.testTo || after.testTo === before.testTo) return null;
    const testTo = after.testTo;
    let result;
    try {
      const { cfg, missing } = await loadConfig();
      if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
      const content = await gatherContent();
      const unsubscribeUrl = `${UNSUBSCRIBE_URL}?test=1`;
      const email = renderDigest({ username: 'there', content, unsubscribeUrl, mailingAddress: cfg.mailingAddress });
      email.subject = `[Test] ${email.subject}`;
      await sendEmail({ cfg, to: testTo, email, unsubscribeUrl });
      result = `sent ${new Date().toISOString()}`;
    } catch (err) {
      result = `failed: ${err.message}`;
    }
    console.log(`✉️ Test digest: ${result}`);
    await configRef().update({ testTo: admin.firestore.FieldValue.delete(), lastTestResult: result });
    return null;
  });

const page = (title, body) => `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:480px;margin:60px auto;padding:0 20px;color:#1a1a2e;text-align:center">
<div style="font-size:28px;font-weight:800;color:#6C63FF;margin-bottom:16px">Wittz</div>${body}</body></html>`;

/**
 * Unsubscribe link target. GET shows a confirm button (so link scanners
 * don't unsubscribe people); POST (the button, or the mail app's one-click
 * List-Unsubscribe-Post) unsubscribes.
 */
const emailUnsubscribe = functions.https.onRequest(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const uid = String(req.query.u || '');
  const token = String(req.query.t || '');
  if (req.query.test) {
    res.status(200).send(page('Test email', '<p>This was a test email; there is nothing to unsubscribe.</p>'));
    return;
  }
  if (!uid || !token || uid.length > 128 || uid.includes('/')) {
    res.status(400).send(page('Invalid link', '<p>This unsubscribe link is incomplete.</p>'));
    return;
  }
  const key = await linkKey();
  const expected = signUid(key, uid);
  const valid = token.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  if (!valid) {
    res.status(400).send(page('Invalid link', '<p>This unsubscribe link is not valid.</p>'));
    return;
  }
  if (req.method === 'POST') {
    const ref = db().collection('users').doc(uid);
    if ((await ref.get()).exists) {
      await ref.set({
        notificationPrefs: { weeklyEmail: false },
        emailUnsubscribedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }
    res.status(200).send(page('Unsubscribed', "<p>You're unsubscribed from the Wittz weekly email.</p><p style=\"color:#888\">You can turn it back on anytime in Settings → Notifications.</p>"));
    return;
  }
  const action = `?u=${encodeURIComponent(uid)}&t=${encodeURIComponent(token)}`;
  res.status(200).send(page('Unsubscribe', `<p>Stop getting the Wittz weekly email?</p>
<form method="POST" action="${action}"><button type="submit" style="background:#6C63FF;color:#fff;border:none;border-radius:10px;padding:12px 22px;font-size:16px;font-weight:700;cursor:pointer">Unsubscribe</button></form>`));
});

module.exports = {
  weeklyEmailDigest,
  sendTestDigest,
  emailUnsubscribe,
  // exported for tests / previews
  renderDigest,
  gatherContent,
  weekId,
  signUid,
  recipients,
};
