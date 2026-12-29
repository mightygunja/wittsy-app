/**
 * "Turn on notifications" soft ask.
 *
 * iOS lets an app show its permission prompt only once, and browsers block
 * sites that ask on page load. So instead of asking at sign-in, this card
 * explains what the notifications are for and only triggers the real prompt
 * when the person taps "Turn on". Shown after a game (FinalResultsScreen)
 * and on Home while permission is still undecided. "Not now" hides it for
 * 3 days. Native: Expo push. Web: browser push (where the browser supports it).
 */
import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '../../hooks/useAuth';
import { useTheme } from '../../hooks/useTheme';
import { analytics } from '../../services/analytics';
import {
  getNotificationPermissionStatus,
  initializePushNotifications,
} from '../../services/pushNotificationService.expo';
import { getPushPermission, enableWebPush } from '../../services/webPush';
import { isExpoGo } from '../../utils/platform';

const DISMISSED_KEY = 'notifOptInDismissedAt';
const SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;

/** Can we still ask this device/browser? (undecided, supported, not snoozed) */
async function canAsk(): Promise<boolean> {
  const dismissedAt = Number(await AsyncStorage.getItem(DISMISSED_KEY)) || 0;
  if (Date.now() - dismissedAt < SNOOZE_MS) return false;
  if (Platform.OS === 'web') return (await getPushPermission()) === 'default';
  if (isExpoGo()) return false;
  const { status, canAskAgain } = await getNotificationPermissionStatus();
  return status === 'undetermined' && canAskAgain;
}

interface Props {
  placement: 'home' | 'game_over';
}

export const NotificationOptInCard: React.FC<Props> = ({ placement }) => {
  const { user } = useAuth();
  const { colors: COLORS } = useTheme();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!user?.uid) return;
    canAsk()
      .then((ok) => {
        if (cancelled || !ok) return;
        setVisible(true);
        analytics.logEvent('notif_optin_shown', { placement, platform: Platform.OS });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user?.uid, placement]);

  if (!visible || !user?.uid) return null;

  const turnOn = async () => {
    if (busy) return;
    setBusy(true);
    let granted = false;
    try {
      granted = Platform.OS === 'web'
        ? await enableWebPush(user.uid)
        : await initializePushNotifications(user.uid);
    } catch (error) {
      console.warn('Notification opt-in failed:', error);
    }
    analytics.logEvent('notif_optin_result', { placement, platform: Platform.OS, granted });
    setVisible(false);
    setBusy(false);
  };

  const notNow = () => {
    AsyncStorage.setItem(DISMISSED_KEY, String(Date.now())).catch(() => {});
    analytics.logEvent('notif_optin_dismissed', { placement, platform: Platform.OS });
    setVisible(false);
  };

  return (
    <View style={[styles.card, { backgroundColor: COLORS.surface, borderColor: COLORS.primary }]}>
      <Text style={[styles.title, { color: COLORS.text }]}>🔔 Never miss Wittz Hour</Text>
      <Text style={[styles.body, { color: COLORS.textSecondary }]}>
        Get a ping when live games start at 8 PM ET, when friends invite you, and for the Daily Prompt.
      </Text>
      <View style={styles.row}>
        <TouchableOpacity
          style={[styles.btn, { backgroundColor: COLORS.primary }, busy && styles.busy]}
          onPress={turnOn}
          disabled={busy}
          accessibilityRole="button"
        >
          <Text style={styles.btnText}>{busy ? 'Turning on…' : 'Turn on'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.btnGhost} onPress={notNow} accessibilityRole="button">
          <Text style={[styles.btnGhostText, { color: COLORS.textSecondary }]}>Not now</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    marginVertical: 8,
    width: '100%',
  },
  title: { fontSize: 16, fontWeight: '700', marginBottom: 4 },
  body: { fontSize: 13, lineHeight: 18, marginBottom: 10 },
  row: { flexDirection: 'row', alignItems: 'center' },
  btn: { paddingVertical: 9, paddingHorizontal: 18, borderRadius: 10 },
  busy: { opacity: 0.6 },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  btnGhost: { paddingVertical: 9, paddingHorizontal: 14 },
  btnGhostText: { fontSize: 14, fontWeight: '600' },
});
