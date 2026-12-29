/*
 * Wittz browser push service worker. Firebase Cloud Messaging shows each
 * notification while the site is closed or in the background, and opens
 * the link the server sets (webpush.fcmOptions.link) when it's clicked.
 * Registered by src/services/webPush.web.ts in the app.
 */
importScripts('https://www.gstatic.com/firebasejs/12.7.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.7.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyDKl-Ppe4eQjDn_ELTD2geC3nbNz4sz8PI',
  authDomain: 'wittsy-51992.firebaseapp.com',
  projectId: 'wittsy-51992',
  storageBucket: 'wittsy-51992.firebasestorage.app',
  messagingSenderId: '757129696124',
  appId: '1:757129696124:web:41090d7fb09640bbb80af9',
});

firebase.messaging();
