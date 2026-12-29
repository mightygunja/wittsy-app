/**
 * Daily Prompt — one prompt a day that anyone can answer on their own time.
 *
 * Live games need several people online at once; this doesn't. Everyone
 * answers today's prompt, votes for up to three favourite answers, and the
 * results (with coins for the top three) land the next day — a reason to
 * open the app every day.
 *
 * Data (all writes go through the callables below; clients only read):
 *   config/dailyPrompt                { date, prevDate, usedPromptIds[] }
 *   dailyPrompts/{date}               { date, text, category, status, answerCount, closesAt, results[] }
 *   dailyPrompts/{date}/answers/{uid} { uid, username, avatarConfig, answer, votes, rank? }
 *   dailyPrompts/{date}/voters/{uid}  { targets[] }
 *
 * Dates are Eastern calendar days ('YYYY-MM-DD'); a new prompt opens at
 * midnight Eastern and the reminder / results push goes out at noon.
 */

const functions = require('firebase-functions');
const admin = require('firebase-admin');
const { isCleanForPublic } = require('./contentFilter');
const engagement = require('./engagement');

const db = () => admin.firestore();
const TZ = engagement.TZ;
const MAX_ANSWER_CHARS = 80;
const MAX_VOTES = 3;
const TOP_COINS = [50, 30, 20];
const pointerRef = () => db().doc('config/dailyPrompt');

/** 'YYYY-MM-DD' for the Eastern calendar day containing `at`. */
function easternDate(at = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(at);
}

/** The instant the Eastern day after `date` begins (handles DST). */
function nextEasternMidnight(date) {
  const [y, m, d] = date.split('-').map(Number);
  // Midnight Eastern is 04:00 or 05:00 UTC — pick whichever lands on the right date.
  for (const hour of [4, 5]) {
    const candidate = new Date(Date.UTC(y, m - 1, d + 1, hour, 0, 0));
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(candidate);
    if (Number(parts) === 0) return candidate;
  }
  return new Date(Date.UTC(y, m - 1, d + 1, 5, 0, 0));
}

/** A random active, public-clean prompt not used for a Daily Prompt before. */
async function pickPrompt(usedIds) {
  const used = new Set(usedIds || []);
  const snap = await db().collection('prompts').where('isActive', '==', true).limit(2000).get();
  const pool = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => !used.has(p.id) && !p.isPremium && p.text && p.text.length <= 140 && isCleanForPublic(p.text));
  if (pool.length === 0) return null;
  // Prefer the fill-in-the-blank style — they make the best async prompts
  const blanks = pool.filter((p) => /_{2,}/.test(p.text));
  const from = blanks.length >= 20 ? blanks : pool;
  return from[Math.floor(Math.random() * from.length)];
}

const CLOSING_STALE_MS = 10 * 60 * 1000;

/**
 * Close a day: rank answers, pay the podium, store the results.
 * Safe to call more than once or concurrently (the scheduler can deliver a
 * run twice, and noon re-runs rotate): the day is claimed in a transaction
 * first, so only one caller ranks and pays.
 */
async function closeDay(date) {
  const ref = db().collection('dailyPrompts').doc(date);
  const claimed = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const d = snap.data();
    if (d.status === 'closed') return false;
    // A claim that's been sitting for a while means its run crashed — retake it
    if (d.status === 'closing' && Date.now() - ((d.closingAt && d.closingAt.toMillis()) || 0) < CLOSING_STALE_MS) return false;
    tx.update(ref, { status: 'closing', closingAt: admin.firestore.Timestamp.now() });
    return true;
  });
  if (!claimed) return;

  const answers = (await ref.collection('answers').get()).docs.map((d) => ({ ref: d.ref, ...d.data() }));
  answers.sort((a, b) => (b.votes || 0) - (a.votes || 0) || (a.createdAt?.toMillis?.() || 0) - (b.createdAt?.toMillis?.() || 0));

  const results = [];
  const writes = [];
  let rank = 0;
  let prevVotes = null;
  answers.forEach((a, i) => {
    if ((a.votes || 0) !== prevVotes) { rank = i + 1; prevVotes = a.votes || 0; }
    writes.push([a.ref, { rank }]);
    // Everyone tied into the top three is on the podium and paid
    if (rank <= 3 && (a.votes || 0) > 0) {
      results.push({ uid: a.uid, username: a.username || 'Player', answer: a.answer, votes: a.votes || 0, rank });
    }
  });

  for (let i = 0; i < writes.length; i += 400) {
    const batch = db().batch();
    writes.slice(i, i + 400).forEach(([r, data]) => batch.update(r, data));
    await batch.commit();
  }

  // Coins for the podium (ties share the higher prize). Only accounts that
  // still exist are paid: updating a deleted one would fail the batch, and
  // set+merge would resurrect it as a stub user doc.
  const winnerRefs = results.map((r) => db().collection('users').doc(r.uid));
  const winnerDocs = winnerRefs.length ? await db().getAll(...winnerRefs) : [];
  const exists = new Set(winnerDocs.filter((d) => d.exists).map((d) => d.id));
  const payBatch = db().batch();
  results.forEach((r) => {
    const coins = exists.has(r.uid) ? (TOP_COINS[r.rank - 1] || 0) : 0;
    if (coins > 0) {
      payBatch.update(db().collection('users').doc(r.uid), { coins: admin.firestore.FieldValue.increment(coins) });
    }
    r.coins = coins;
  });
  payBatch.update(ref, {
    status: 'closed',
    closedAt: admin.firestore.Timestamp.now(),
    results,
    answerCount: answers.length,
  });
  await payBatch.commit();
  console.log(`📝 Daily Prompt ${date} closed: ${answers.length} answers, ${results.length} on the podium`);
}

/** Open today's prompt (closing the previous day first). Idempotent per day. */
async function rotate(now = new Date()) {
  const today = easternDate(now);
  const pointer = (await pointerRef().get()).data() || {};

  // Close every past day that isn't closed yet — normally just yesterday,
  // but this also retries a day whose close failed partway (left 'closing')
  // or a day a missed run skipped. A failure here must never stop today's
  // prompt opening.
  try {
    const unclosed = await db().collection('dailyPrompts').where('status', 'in', ['open', 'closing']).get();
    const past = unclosed.docs.map((d) => d.id).filter((id) => id < today).sort();
    for (const date of past) {
      try {
        await closeDay(date);
      } catch (err) {
        console.error(`📝 Closing ${date} failed (will retry next run):`, err.message);
      }
    }
  } catch (err) {
    console.error('📝 Could not look up unclosed days:', err.message);
  }

  const todayRef = db().collection('dailyPrompts').doc(today);
  const todaySnap = await todayRef.get();
  if (todaySnap.exists) {
    if (pointer.date !== today) {
      const used = [...(pointer.usedPromptIds || []), todaySnap.data().promptId].filter(Boolean).slice(-365);
      await pointerRef().set({ date: today, prevDate: pointer.date || null, usedPromptIds: used }, { merge: true });
    }
    return today;
  }

  const prompt = await pickPrompt(pointer.usedPromptIds);
  if (!prompt) {
    console.error('📝 No prompt available for the Daily Prompt');
    return null;
  }
  await todayRef.set({
    date: today,
    promptId: prompt.id,
    text: prompt.text,
    category: prompt.category || null,
    status: 'open',
    answerCount: 0,
    openedAt: admin.firestore.Timestamp.now(),
    closesAt: admin.firestore.Timestamp.fromDate(nextEasternMidnight(today)),
  });
  const used = [...(pointer.usedPromptIds || []), prompt.id].slice(-365);
  await pointerRef().set({ date: today, prevDate: pointer.date && pointer.date !== today ? pointer.date : (pointer.prevDate || null), usedPromptIds: used });
  console.log(`📝 Daily Prompt ${today} opened: "${prompt.text}"`);
  return today;
}

const openDailyPrompt = functions.pubsub
  .schedule('0 0 * * *')
  .timeZone(TZ)
  .onRun(async () => {
    await rotate();
    return null;
  });

/**
 * Noon Eastern: yesterday's answerers hear how they did; everyone else who
 * created an account (guests excluded) gets today's prompt. One push each.
 */
const dailyPromptReminder = functions.pubsub
  .schedule('0 12 * * *')
  .timeZone(TZ)
  .onRun(async () => {
    const date = await rotate(); // self-heal if midnight's run was missed
    if (!date) return null;
    const pointer = (await pointerRef().get()).data() || {};
    const today = (await db().collection('dailyPrompts').doc(date).get()).data();
    const prevDate = pointer.prevDate;
    const snippet = today.text.length > 90 ? `${today.text.slice(0, 87)}...` : today.text;

    const users = await engagement.usersWithPushTokens();
    const byUid = new Map(users.map((u) => [u.uid, u]));
    const now = Date.now();
    const offCooldown = (u) => now - ((u.lastDailyPushAt && u.lastDailyPushAt.toMillis()) || 0) > engagement.PER_USER_COOLDOWN_MS;
    const canPush = (u) => u && engagement.hasPushToken(u) && engagement.prefsAllow(u, 'dailyPrompt') && offCooldown(u);

    const resultRecipients = [];
    if (prevDate) {
      const prevDoc = (await db().collection('dailyPrompts').doc(prevDate).get()).data() || {};
      const podium = new Set((prevDoc.results || []).map((r) => r.uid));
      const prev = await db().collection('dailyPrompts').doc(prevDate).collection('answers').get();
      const total = prev.size;
      prev.docs.forEach((d) => {
        const a = d.data();
        const u = byUid.get(a.uid);
        if (!canPush(u)) return;
        const votes = a.votes || 0;
        const placing = podium.has(a.uid)
          ? `🏆 You placed #${a.rank} of ${total}!`
          : `Your answer got ${votes} vote${votes === 1 ? '' : 's'}.`;
        resultRecipients.push({
          uid: a.uid,
          title: '📝 Your Daily Prompt results are in',
          message: `${placing} Today's prompt: "${snippet}"`,
        });
      });
    }
    const told = new Set(resultRecipients.map((r) => r.uid));
    // Today's prompt goes to everyone who created an account (not guests),
    // played or not — the Daily Prompt is the easiest way back in.
    const candidates = users.filter((u) => !told.has(u.uid) && canPush(u));
    const withAccount = new Set();
    for (let i = 0; i < candidates.length; i += 100) {
      const found = await admin.auth().getUsers(candidates.slice(i, i + 100).map((u) => ({ uid: u.uid })));
      found.users.forEach((au) => { if (au.providerData.length > 0) withAccount.add(au.uid); });
    }
    const promptRecipients = candidates
      .filter((u) => withAccount.has(u.uid))
      .slice(0, 500)
      .map((u) => ({ uid: u.uid, title: "📝 Today's Daily Prompt is live", message: `"${snippet}" — answer in 10 seconds, vote on the funniest.` }));

    const a = await engagement.sendNotifications('daily_results', resultRecipients);
    const b = await engagement.sendNotifications('daily_prompt', promptRecipients);
    console.log(`📝 Daily Prompt push: ${a} results, ${b} reminders`);
    return null;
  });

async function openDay(date) {
  const pointer = (await pointerRef().get()).data() || {};
  if (!date || date !== pointer.date) {
    throw new functions.https.HttpsError('failed-precondition', "That Daily Prompt has closed — pull to refresh for today's.");
  }
  const ref = db().collection('dailyPrompts').doc(date);
  const snap = await ref.get();
  if (!snap.exists || snap.data().status !== 'open') {
    throw new functions.https.HttpsError('failed-precondition', "That Daily Prompt has closed — pull to refresh for today's.");
  }
  return ref;
}

const submitDailyAnswer = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in to answer.');
  const uid = context.auth.uid;
  const answer = String((data && data.answer) || '').replace(/\s+/g, ' ').trim();
  if (!answer) throw new functions.https.HttpsError('invalid-argument', 'Type an answer first.');
  if (answer.length > MAX_ANSWER_CHARS) {
    throw new functions.https.HttpsError('invalid-argument', `Keep it under ${MAX_ANSWER_CHARS} characters.`);
  }
  if (!isCleanForPublic(answer)) {
    throw new functions.https.HttpsError('invalid-argument', 'Everyone sees Daily Prompt answers — keep it clean and try another one.');
  }
  const dayRef = await openDay(data && data.date);

  const [userSnap, avatarSnap] = await Promise.all([
    db().doc(`users/${uid}`).get(),
    db().doc(`avatars/${uid}`).get(),
  ]);
  const username = (userSnap.data() && userSnap.data().username) || context.auth.token.name || 'Player';

  const answerRef = dayRef.collection('answers').doc(uid);
  await db().runTransaction(async (tx) => {
    const [day, existing] = await Promise.all([tx.get(dayRef), tx.get(answerRef)]);
    if (!day.exists || day.data().status !== 'open') {
      throw new functions.https.HttpsError('failed-precondition', "That Daily Prompt has closed — pull to refresh for today's.");
    }
    if (existing.exists && (existing.data().votes || 0) > 0) {
      throw new functions.https.HttpsError('failed-precondition', 'Your answer already has votes, so it is locked in.');
    }
    tx.set(answerRef, {
      uid,
      username,
      avatarConfig: (avatarSnap.data() && avatarSnap.data().config) || null,
      answer,
      votes: 0,
      createdAt: existing.exists ? existing.data().createdAt : admin.firestore.Timestamp.now(),
      updatedAt: admin.firestore.Timestamp.now(),
    });
    if (!existing.exists) {
      tx.update(dayRef, { answerCount: admin.firestore.FieldValue.increment(1) });
      tx.set(db().doc(`users/${uid}`), {
        dailyAnswerCount: admin.firestore.FieldValue.increment(1),
        lastDailyAnswerDate: dayRef.id,
      }, { merge: true });
    }
  });
  return { ok: true, answer };
});

const voteDailyAnswer = functions.https.onCall(async (data, context) => {
  if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'Sign in to vote.');
  const uid = context.auth.uid;
  const target = String((data && data.answerUid) || '');
  if (!target || target.includes('/') || target.length > 128) {
    throw new functions.https.HttpsError('invalid-argument', 'Pick an answer to vote for.');
  }
  if (target === uid) throw new functions.https.HttpsError('invalid-argument', "You can't vote for your own answer.");
  const dayRef = await openDay(data && data.date);

  const voterRef = dayRef.collection('voters').doc(uid);
  const answerRef = dayRef.collection('answers').doc(target);
  const remaining = await db().runTransaction(async (tx) => {
    const [day, voter, ans] = await Promise.all([tx.get(dayRef), tx.get(voterRef), tx.get(answerRef)]);
    if (!day.exists || day.data().status !== 'open') {
      throw new functions.https.HttpsError('failed-precondition', "Voting for that Daily Prompt has closed.");
    }
    if (!ans.exists) throw new functions.https.HttpsError('not-found', 'That answer is no longer here.');
    const targets = (voter.exists && voter.data().targets) || [];
    if (targets.includes(target)) throw new functions.https.HttpsError('already-exists', 'You already voted for that one.');
    if (targets.length >= MAX_VOTES) {
      throw new functions.https.HttpsError('resource-exhausted', `You've used all ${MAX_VOTES} votes today.`);
    }
    tx.set(voterRef, { targets: [...targets, target], updatedAt: admin.firestore.Timestamp.now() }, { merge: true });
    tx.update(answerRef, { votes: admin.firestore.FieldValue.increment(1) });
    return MAX_VOTES - targets.length - 1;
  });
  return { ok: true, remaining };
});

module.exports = {
  openDailyPrompt,
  dailyPromptReminder,
  submitDailyAnswer,
  voteDailyAnswer,
  rotate,
  closeDay,
  easternDate,
  nextEasternMidnight,
  MAX_VOTES,
};
