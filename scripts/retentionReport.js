/**
 * Weekly new-player retention report.
 *
 * Background: of 88 signups Oct 20 – Dec 26 2026, only 30% ever finished a
 * game; 50% of those came back on a later day vs 6% of everyone else. On
 * 2026-12-29 the retention release shipped (Play Now -> Casual Lobby, Quick
 * Play fallback, 12-vote lobby games, Daily Prompt, re-engagement pushes,
 * Wittz Hour, /play invites). This tracks whether new players now finish a
 * first game and come back, week by week, against that baseline.
 *
 * Definitions (per player, from their signup time):
 *   finished a game  — has a matches/ record
 *   answered daily   — has a Daily Prompt answer
 *   came back        — any activity (telemetry event, finished game, Daily
 *                      Prompt answer, lastActive) 1+ days after signup
 *   back in 7 days   — activity on day 1-7; only counted for players who
 *                      signed up 8+ days ago (otherwise shown as "partial")
 * Excludes @example.com addresses (probe/test accounts).
 *
 * Usage: node scripts/retentionReport.js [weeks=8]   (needs scripts/serviceAccountKey.json)
 * Prints a Markdown report. Read-only.
 */

const path = require('path');
const admin = require(path.join(__dirname, '..', 'functions', 'node_modules', 'firebase-admin'));
const key = require(path.join(__dirname, 'serviceAccountKey.json'));

admin.initializeApp({ credential: admin.credential.cert(key) });
const db = admin.firestore();

const DAY = 86400000;
const RELEASE_AT = Date.parse('2026-12-29T06:00:00Z');
const WEEKS = Math.max(1, parseInt(process.argv[2], 10) || 8);
const ms = (v) => (!v ? 0 : typeof v.toMillis === 'function' ? v.toMillis() : new Date(v).getTime() || 0);
const pct = (k, n) => (n ? `${Math.round((100 * k) / n)}%` : '–');
// Weeks run Monday–Sunday (UTC); labelled by their Monday
const weekOf = (t) => {
  const d = new Date(t);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

(async () => {
  const now = Date.now();
  const since = Date.parse(weekOf(now - (WEEKS - 1) * 7 * DAY));

  // ---- Players who signed up in the window
  const authUsers = [];
  let token;
  do {
    const page = await admin.auth().listUsers(1000, token);
    authUsers.push(...page.users);
    token = page.pageToken;
  } while (token);
  const cohort = authUsers.filter((u) => {
    const c = Date.parse(u.metadata.creationTime);
    return c >= since && !/@example\.com$/i.test(u.email || '');
  });
  const ids = new Set(cohort.map((u) => u.uid));

  // ---- Activity sources
  const activity = {}; // uid -> [ms]
  const add = (uid, t) => { if (ids.has(uid) && t) (activity[uid] = activity[uid] || []).push(t); };

  const batches = await db.collection('analyticsEvents').where('flushedAt', '>=', admin.firestore.Timestamp.fromMillis(since)).get()
    .catch(() => db.collection('analyticsEvents').get());
  batches.forEach((d) => {
    const b = d.data();
    (b.events || []).forEach((e) => add(b.userId, e.ts || ms(b.flushedAt)));
  });

  const matches = (await db.collection('matches').get()).docs.map((d) => d.data());
  const games = {}; // uid -> count
  matches.forEach((m) => {
    if (!ids.has(m.userId)) return;
    games[m.userId] = (games[m.userId] || 0) + 1;
    add(m.userId, ms(m.playedAt));
  });

  const dailyDays = (await db.collection('dailyPrompts').get()).docs;
  const answered = {}; // uid -> count
  const dailyRows = [];
  for (const day of dailyDays) {
    const answers = await day.ref.collection('answers').get();
    const d = day.data();
    dailyRows.push({ date: day.id, answers: answers.size, status: d.status, newPlayers: answers.docs.filter((a) => ids.has(a.id)).length });
    answers.forEach((a) => {
      if (!ids.has(a.id)) return;
      answered[a.id] = (answered[a.id] || 0) + 1;
      add(a.id, ms(a.data().createdAt));
    });
  }

  const profiles = {};
  const refs = cohort.map((u) => db.doc('users/' + u.uid));
  for (let i = 0; i < refs.length; i += 300) {
    (await db.getAll(...refs.slice(i, i + 300))).forEach((d) => { profiles[d.id] = d.data() || {}; });
  }
  cohort.forEach((u) => add(u.uid, ms((profiles[u.uid] || {}).lastActive)));

  // ---- Per-player outcomes
  const rows = cohort.map((u) => {
    const c = Date.parse(u.metadata.creationTime);
    const days = new Set((activity[u.uid] || []).map((t) => Math.floor((t - c) / DAY)).filter((d) => d >= 0));
    return {
      week: weekOf(c),
      afterRelease: c >= RELEASE_AT,
      guest: u.providerData.length === 0,
      finished: (games[u.uid] || 0) > 0,
      answered: (answered[u.uid] || 0) > 0,
      cameBack: [...days].some((d) => d >= 1),
      back7: [...days].some((d) => d >= 1 && d <= 7),
      mature7: now - c >= 8 * DAY,
      activeDays: days.size,
    };
  });

  const summarize = (list) => {
    const n = list.length;
    const fin = list.filter((r) => r.finished);
    const noFin = list.filter((r) => !r.finished);
    const mature = list.filter((r) => r.mature7);
    return {
      n,
      guests: list.filter((r) => r.guest).length,
      finished: fin.length,
      answered: list.filter((r) => r.answered).length,
      cameBack: list.filter((r) => r.cameBack).length,
      back7: mature.filter((r) => r.back7).length,
      mature: mature.length,
      backIfFinished: [fin.filter((r) => r.cameBack).length, fin.length],
      backIfNot: [noFin.filter((r) => r.cameBack).length, noFin.length],
    };
  };

  // ---- Games played (all players) per week, by kind
  const gameWeeks = {};
  const seenRooms = new Set();
  matches.forEach((m) => {
    const t = ms(m.playedAt);
    if (t < since || seenRooms.has(m.roomId)) return;
    seenRooms.add(m.roomId);
    const w = weekOf(t);
    const g = (gameWeeks[w] = gameWeeks[w] || { total: 0, lobby: 0, ranked: 0, other: 0 });
    g.total++;
    if (m.roomName === 'Casual Lobby') g.lobby++;
    else if (m.isRanked) g.ranked++;
    else g.other++;
  });

  // ---- Re-engagement pushes sent per week, by type
  const PUSH_TYPES = ['daily_prompt', 'daily_results', 'play_now', 'wittz_hour'];
  const pushWeeks = {};
  for (const type of PUSH_TYPES) {
    const snap = await db.collection('notifications').where('type', '==', type).get();
    snap.forEach((d) => {
      const t = ms(d.data().createdAt);
      if (t < since) return;
      const w = weekOf(t);
      pushWeeks[w] = pushWeeks[w] || {};
      pushWeeks[w][type] = (pushWeeks[w][type] || 0) + 1;
    });
  }

  // ---- Report
  const out = [];
  out.push(`# Wittz new-player retention — ${new Date(now).toISOString().slice(0, 10)}`);
  out.push('');
  out.push('Baseline (signups Oct 20 – Dec 26, before the retention release): 88 new players, **30% finished a game**, ' +
    'came back: **50% of those who finished a game vs 6% of those who didn\'t**.');
  out.push('');
  const before = summarize(rows.filter((r) => !r.afterRelease));
  const after = summarize(rows.filter((r) => r.afterRelease));
  out.push('| | New players | Finished a game | Answered Daily Prompt | Came back (any later day) | Back within 7 days* | Came back if finished / if not |');
  out.push('|---|---|---|---|---|---|---|');
  const line = (label, s) => `| ${label} | ${s.n} (${s.guests} guests) | ${s.finished} (${pct(s.finished, s.n)}) | ${s.answered} (${pct(s.answered, s.n)}) | ` +
    `${s.cameBack} (${pct(s.cameBack, s.n)}) | ${s.mature ? `${s.back7}/${s.mature} (${pct(s.back7, s.mature)})` : 'partial'} | ` +
    `${s.backIfFinished[0]}/${s.backIfFinished[1]} vs ${s.backIfNot[0]}/${s.backIfNot[1]} |`;
  out.push(line('Before release (in window)', before));
  out.push(line('**After release**', after));
  out.push('');
  out.push('### By signup week');
  out.push('| Week of | New | Finished a game | Answered Daily | Came back | Back in 7 days* |');
  out.push('|---|---|---|---|---|---|');
  [...new Set(rows.map((r) => r.week))].sort().forEach((w) => {
    const s = summarize(rows.filter((r) => r.week === w));
    out.push(`| ${w}${Date.parse(w) + 7 * DAY > RELEASE_AT && Date.parse(w) <= RELEASE_AT ? ' (release week)' : ''} | ${s.n} | ${pct(s.finished, s.n)} | ${pct(s.answered, s.n)} | ` +
      `${pct(s.cameBack, s.n)} | ${s.mature ? pct(s.back7, s.mature) : 'partial'} |`);
  });
  out.push('');
  out.push('### Games finished per week (all players)');
  out.push('| Week of | Games | Casual Lobby | Ranked | Other rooms |');
  out.push('|---|---|---|---|---|');
  Object.keys(gameWeeks).sort().forEach((w) => {
    const g = gameWeeks[w];
    out.push(`| ${w} | ${g.total} | ${g.lobby} | ${g.ranked} | ${g.other} |`);
  });
  out.push('');
  out.push('### Daily Prompt');
  out.push('| Date | Answers | From new players in window | Status |');
  out.push('|---|---|---|---|');
  dailyRows.sort((a, b) => a.date.localeCompare(b.date)).slice(-14).forEach((d) => out.push(`| ${d.date} | ${d.answers} | ${d.newPlayers} | ${d.status} |`));
  out.push('');
  out.push('### Re-engagement notifications created per week');
  out.push('| Week of | ' + PUSH_TYPES.join(' | ') + ' |');
  out.push('|---|' + PUSH_TYPES.map(() => '---').join('|') + '|');
  Object.keys(pushWeeks).sort().forEach((w) => out.push(`| ${w} | ` + PUSH_TYPES.map((t) => pushWeeks[w][t] || 0).join(' | ') + ' |'));
  out.push('');
  out.push('\\* "Back in 7 days" only counts players who signed up 8+ days ago; younger weeks show "partial".');
  console.log(out.join('\n'));
  process.exit(0);
})().catch((e) => { console.error(e.stack); process.exit(1); });
