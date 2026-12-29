/**
 * Re-engagement pushes: Daily Prompt reminders/results, "people are playing
 * now", and the nightly Wittz Hour.
 *
 * Every push is written as a notifications/ doc, so it also shows in the
 * in-app Notifications list, and sendPushOnNotification delivers it (gated on
 * the user's notificationPrefs: dailyPrompt / playNow).
 *
 * Guard rails, so these never read as spam:
 * - Only users who've had a good first experience — finished at least one
 *   game, or answered a Daily Prompt — get broadcast pushes.
 * - Per user: at most one "play" push (play_now / wittz_hour) and one Daily
 *   Prompt push per ~20 hours.
 * - Globally: "people are playing now" fires at most once every 3 hours.
 */

const functions = require('firebase-functions');
const admin = require('firebase-admin');

const db = () => admin.firestore();
const TZ = 'America/New_York';

const PER_USER_COOLDOWN_MS = 20 * 60 * 60 * 1000;
const PLAY_NOW_GLOBAL_COOLDOWN_MS = 3 * 60 * 60 * 1000;
const BROADCAST_LIMIT = 500;

/** Which per-user cooldown field a push type uses. */
const COOLDOWN_FIELD = {
  play_now: 'lastPlayPushAt',
  wittz_hour: 'lastPlayPushAt',
  daily_prompt: 'lastDailyPushAt',
  daily_results: 'lastDailyPushAt',
};

const ms = (v) => (!v ? 0 : typeof v.toMillis === 'function' ? v.toMillis() : new Date(v).getTime() || 0);

// The app saves the device token as expoPushToken (pushToken is an older name)
const tokenOf = (u) => u.expoPushToken || u.pushToken;
const hasPushToken = (u) =>
  (typeof tokenOf(u) === 'string' && tokenOf(u).startsWith('ExponentPushToken')) ||
  (Array.isArray(u.webPushTokens) && u.webPushTokens.length > 0); // browser push (wittz.app)

/** Has this person had a good first experience (so a nudge is welcome)? */
const isEngaged = (u) =>
  ((u.stats && u.stats.gamesPlayed) || 0) >= 1 || (u.dailyAnswerCount || 0) >= 1;

function prefsAllow(u, prefKey) {
  const p = u.notificationPrefs || {};
  if (p.enabled === false || p.pushEnabled === false) return false;
  return p[prefKey] !== false;
}

/** Users with a phone (Expo) token or a browser (web push) token. */
async function usersWithPushTokens() {
  const byUid = new Map();
  for (const field of ['expoPushToken', 'pushToken']) {
    const snap = await db().collection('users')
      .where(field, '>=', 'ExponentPushToken')
      .where(field, '<', 'ExponentPushToken\uf8ff')
      .limit(5000)
      .get();
    snap.docs.forEach((d) => byUid.set(d.id, { uid: d.id, ...d.data() }));
  }
  const web = await db().collection('users').where('hasWebPush', '==', true).limit(5000).get();
  web.docs.forEach((d) => byUid.set(d.id, { uid: d.id, ...d.data() }));
  return [...byUid.values()];
}

/**
 * Write one notification (→ push) per recipient and stamp their cooldown.
 * recipients: [{ uid, title, message, extra? }]
 */
async function sendNotifications(type, recipients) {
  const field = COOLDOWN_FIELD[type];
  let sent = 0;
  for (let i = 0; i < recipients.length; i += 200) {
    const batch = db().batch();
    recipients.slice(i, i + 200).forEach((r) => {
      batch.set(db().collection('notifications').doc(), {
        userId: r.uid,
        type,
        title: r.title,
        message: r.message,
        read: false,
        createdAt: new Date().toISOString(),
        ...(r.extra || {}),
      });
      // set+merge: one deleted account must not fail the whole batch
      if (field) batch.set(db().collection('users').doc(r.uid), { [field]: admin.firestore.Timestamp.now() }, { merge: true });
      sent++;
    });
    await batch.commit();
  }
  return sent;
}

/**
 * Broadcast one message to every engaged, opted-in user off cooldown.
 * exclude: Set of uids to skip (e.g. people already in the game).
 * audience: 'engaged' (default) — people who've played or answered;
 *           'accounts' — everyone who created an account (not guests).
 */
async function broadcast({ type, prefKey, title, message, exclude, extra, audience = 'engaged' }) {
  const now = Date.now();
  const field = COOLDOWN_FIELD[type];
  const users = await usersWithPushTokens();
  let candidates = users
    .filter((u) => hasPushToken(u) && prefsAllow(u, prefKey))
    .filter((u) => !(exclude && exclude.has(u.uid)))
    .filter((u) => !field || now - ms(u[field]) > PER_USER_COOLDOWN_MS);
  if (audience === 'accounts') {
    const accounts = await withAccounts(candidates.map((u) => u.uid));
    candidates = candidates.filter((u) => accounts.has(u.uid));
  } else {
    candidates = candidates.filter(isEngaged);
  }
  const recipients = candidates
    .slice(0, BROADCAST_LIMIT)
    .map((u) => ({ uid: u.uid, title, message, extra }));
  const sent = await sendNotifications(type, recipients);
  console.log(`📣 ${type}: sent ${sent} of ${users.length} with tokens`);
  return sent;
}

/** Of these uids, the ones that created an account (signed in with a provider, not a guest). */
async function withAccounts(uids) {
  const out = new Set();
  for (let i = 0; i < uids.length; i += 100) {
    const found = await admin.auth().getUsers(uids.slice(i, i + 100).map((uid) => ({ uid })));
    found.users.forEach((au) => { if (au.providerData.length > 0) out.add(au.uid); });
  }
  return out;
}

/**
 * "People are playing right now" — called when someone joins a Casual Lobby
 * game that already has another person in it. Throttled globally.
 */
async function maybeAnnouncePlayNow(roomId, seatedUids) {
  const ref = db().doc('config/engagement');
  const claimed = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const last = snap.exists ? ms(snap.data().lastPlayNowAt) : 0;
    if (Date.now() - last < PLAY_NOW_GLOBAL_COOLDOWN_MS) return false;
    tx.set(ref, { lastPlayNowAt: admin.firestore.Timestamp.now() }, { merge: true });
    return true;
  });
  if (!claimed) return 0;
  return broadcast({
    type: 'play_now',
    prefKey: 'playNow',
    title: '🎉 People are playing Wittz right now',
    message: 'A live Casual Lobby game is going — jump in and play a round.',
    exclude: new Set(seatedUids || []),
    extra: { roomId },
  });
}

/** Nightly Wittz Hour: 8 PM Eastern. The reminder goes out at 7:55. */
const wittzHourReminder = functions.pubsub
  .schedule('55 19 * * *')
  .timeZone(TZ)
  .onRun(async () => {
    // Suppress "playing now" pushes until the hour ends (this one covers it):
    // the 3h throttle counts from lastPlayNowAt, so backdate it accordingly.
    await db().doc('config/engagement').set(
      { lastPlayNowAt: admin.firestore.Timestamp.fromMillis(Date.now() + 65 * 60 * 1000 - PLAY_NOW_GLOBAL_COOLDOWN_MS) },
      { merge: true }
    );
    await broadcast({
      type: 'wittz_hour',
      prefKey: 'playNow',
      title: '🔥 Wittz Hour starts in 5 minutes',
      message: 'Live games with real players at 8 PM Eastern. Tap to grab a seat.',
      // Everyone with an account, played or not — the nightly invite back in
      audience: 'accounts',
    });
    return null;
  });

module.exports = {
  wittzHourReminder,
  maybeAnnouncePlayNow,
  broadcast,
  withAccounts,
  sendNotifications,
  usersWithPushTokens,
  isEngaged,
  prefsAllow,
  hasPushToken,
  PER_USER_COOLDOWN_MS,
  TZ,
};
