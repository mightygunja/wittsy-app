/**
 * Browser push notifications (web only — native uses Expo push).
 *
 * The web app shares the iOS app's Firebase config, but FCM web tokens must
 * come from a registered Web app, so messaging runs on a separate named
 * Firebase app with the "Wittsy Web" config. The service worker that shows
 * background notifications is /firebase-messaging-sw.js (wittz-web/static).
 * Tokens go to users/{uid}.webPushTokens; functions/pushSender.js sends to them.
 */
import { initializeApp, getApps, FirebaseApp } from 'firebase/app';
import { getMessaging, getToken, deleteToken, isSupported } from 'firebase/messaging';
import { doc, setDoc, arrayUnion, arrayRemove } from 'firebase/firestore';
import { firestore } from './firebase';

const WEB_APP_NAME = 'wittz-webpush';
const WEB_CONFIG = {
  apiKey: 'AIzaSyDKl-Ppe4eQjDn_ELTD2geC3nbNz4sz8PI',
  authDomain: 'wittsy-51992.firebaseapp.com',
  projectId: 'wittsy-51992',
  storageBucket: 'wittsy-51992.firebasestorage.app',
  messagingSenderId: '757129696124',
  appId: '1:757129696124:web:41090d7fb09640bbb80af9',
};

export type PushPermission = 'default' | 'granted' | 'denied' | 'unsupported';

const g = globalThis as any;
const TOKEN_KEY = 'wittz.webPushToken';

function webApp(): FirebaseApp {
  return getApps().find((a) => a.name === WEB_APP_NAME) || initializeApp(WEB_CONFIG, WEB_APP_NAME);
}

/** Browser can do push (iPhone Safari only can once Wittz is added to the Home Screen). */
export async function webPushSupported(): Promise<boolean> {
  if (!g.Notification || !g.navigator?.serviceWorker || !g.PushManager) return false;
  try {
    return await isSupported();
  } catch {
    return false;
  }
}

export async function getPushPermission(): Promise<PushPermission> {
  if (!(await webPushSupported())) return 'unsupported';
  return g.Notification.permission as PushPermission;
}

/** Permission already granted: (re)register this browser's token. Silent. */
export async function registerWebPushToken(uid: string): Promise<boolean> {
  if (!uid || (await getPushPermission()) !== 'granted') return false;
  await g.navigator.serviceWorker.register('/firebase-messaging-sw.js');
  // The push subscription needs an ACTIVE worker; a fresh register() is still installing.
  const registration = await g.navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(webApp()), { serviceWorkerRegistration: registration });
  if (!token) return false;
  try { g.localStorage?.setItem(TOKEN_KEY, token); } catch { /* private mode */ }
  await setDoc(
    doc(firestore, 'users', uid),
    { webPushTokens: arrayUnion(token), hasWebPush: true, webPushUpdatedAt: new Date().toISOString() },
    { merge: true }
  );
  return true;
}

/**
 * Ask the browser for permission, then register. Call straight from a tap:
 * the permission request comes first, before any other await, or Safari
 * treats the tap as expired and silently denies.
 */
export async function enableWebPush(uid: string): Promise<boolean> {
  if (!g.Notification?.requestPermission) return false;
  const result = await g.Notification.requestPermission();
  if (result !== 'granted') return false;
  return registerWebPushToken(uid);
}

/**
 * Before signing out: detach this browser from the account, so the next
 * person to sign in on it doesn't get this account's notifications.
 */
export async function unregisterWebPush(uid: string): Promise<void> {
  let token: string | null = null;
  try { token = g.localStorage?.getItem(TOKEN_KEY) || null; } catch { /* private mode */ }
  if (!token) return;
  try {
    await setDoc(doc(firestore, 'users', uid), { webPushTokens: arrayRemove(token) }, { merge: true });
  } finally {
    try { g.localStorage?.removeItem(TOKEN_KEY); } catch { /* private mode */ }
    // Invalidate the token too, in case the write above failed
    await deleteToken(getMessaging(webApp())).catch(() => {});
  }
}
