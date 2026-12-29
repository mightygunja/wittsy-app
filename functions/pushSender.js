/**
 * Push notification delivery.
 *
 * The app writes in-app notification docs to `notifications/` (friend
 * requests, game invites, challenge/event updates). This trigger delivers
 * each one as an Expo push to the recipient's device, gated on the
 * preferences the client mirrors to users/{uid}.notificationPrefs.
 *
 * Tokens are saved by the client on sign-in as users/{uid}.expoPushToken
 * (older docs may have pushToken); tokens Expo reports as dead are cleared
 * so we stop sending to them. Browsers that allowed notifications on
 * wittz.app are in users/{uid}.webPushTokens and get the same push via FCM.
 */

const functions = require('firebase-functions');
const admin = require('firebase-admin');
const db = admin.firestore();

// Map notification doc `type` values to preference keys (default: allow).
const TYPE_TO_PREF = {
  friend_request: 'friendRequests',
  friend_accepted: 'friendRequests',
  game_invite: 'gameInvites',
  challenge_completed: 'challengeUpdates',
  achievement: 'achievementUnlocked',
  event_registered: 'eventReminders',
  event_starting: 'eventReminders',
  event_reward: 'eventReminders',
  battle_pass: 'levelUp',
  prompt_approved: 'challengeUpdates',
  prompt_rejected: 'challengeUpdates',
  daily_prompt: 'dailyPrompt',
  daily_results: 'dailyPrompt',
  play_now: 'playNow',
  wittz_hour: 'playNow',
};

const SITE = 'https://www.wittz.app';
const WEB_LINK = { play_now: `${SITE}/play`, wittz_hour: `${SITE}/play`, daily_prompt: `${SITE}/daily`, daily_results: `${SITE}/daily` };
const DEAD_WEB_TOKEN = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

/** Browser push via FCM; drops tokens FCM says are gone. */
async function sendWebPush(userRef, tokens, allTokens, { title, body, type, data }) {
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
    webpush: {
      notification: { icon: `${SITE}/apple-touch-icon.png` },
      fcmOptions: { link: WEB_LINK[type] || SITE },
    },
  });
  const dead = tokens.filter((t, i) => !res.responses[i].success &&
    DEAD_WEB_TOKEN.has(res.responses[i].error && res.responses[i].error.code));
  res.responses.forEach((r) => {
    if (!r.success && !DEAD_WEB_TOKEN.has(r.error && r.error.code)) console.warn('Web push error:', r.error && r.error.code);
  });
  if (dead.length) {
    const update = { webPushTokens: admin.firestore.FieldValue.arrayRemove(...dead) };
    if (allTokens.every((t) => dead.includes(t))) update.hasWebPush = false;
    await userRef.update(update);
  }
}

exports.sendPushOnNotification = functions.firestore
  .document('notifications/{notificationId}')
  .onCreate(async (snap) => {
    const n = snap.data();
    if (!n || !n.userId) return null;

    const userRef = db.collection('users').doc(n.userId);
    const userSnap = await userRef.get();
    if (!userSnap.exists) return null;
    const user = userSnap.data();

    // The app saves expoPushToken; pushToken is the older name
    const token = user.expoPushToken || user.pushToken;
    const hasExpo = typeof token === 'string' && token.startsWith('ExponentPushToken');
    const allWebTokens = Array.isArray(user.webPushTokens)
      ? user.webPushTokens.filter((t) => typeof t === 'string' && t)
      : [];
    const webTokens = allWebTokens.slice(-5); // newest browsers
    if (!hasExpo && webTokens.length === 0) {
      return null; // no device or browser registered (or permission denied)
    }

    // Respect the user's notification preferences (absent prefs = allow)
    const prefs = user.notificationPrefs || {};
    if (prefs.enabled === false || prefs.pushEnabled === false) return null;
    const prefKey = TYPE_TO_PREF[n.type];
    if (prefKey && prefs[prefKey] === false) return null;

    const data = { type: n.type || 'general' };
    if (n.roomId) data.roomId = n.roomId;
    if (n.eventId) data.eventId = n.eventId;
    if (n.requestId) data.requestId = n.requestId;

    if (webTokens.length) {
      try {
        await sendWebPush(userRef, webTokens, allWebTokens, {
          title: n.title || 'Wittz',
          body: n.message || n.body || '',
          type: n.type,
          data,
        });
      } catch (err) {
        console.error('Web push send failed:', err);
      }
    }
    if (!hasExpo) return null;

    const message = {
      to: token,
      sound: 'default',
      title: n.title || 'Wittz',
      body: n.message || n.body || '',
      data,
    };

    try {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(message),
      });
      const result = await res.json();
      const ticket = Array.isArray(result?.data) ? result.data[0] : result?.data;

      if (ticket && ticket.status === 'error') {
        console.warn('Expo push error:', ticket.message, ticket.details?.error);
        if (ticket.details?.error === 'DeviceNotRegistered') {
          await userRef.update({
            expoPushToken: admin.firestore.FieldValue.delete(),
            pushToken: admin.firestore.FieldValue.delete(),
          });
        }
      }
    } catch (err) {
      console.error('Push send failed:', err);
    }
    return null;
  });
