/**
 * One place that drops the player into a live Casual Lobby game from
 * anywhere — a push notification tap, an invite link, Quick Play's fallback —
 * using the app-wide navigation ref (set in App.tsx).
 */

import { Alert } from 'react-native';
import { joinCasualLobby } from './database';
import { analytics } from './analytics';

let joining = false;

export const launchCasualLobby = async (source: string): Promise<string | null> => {
  if (joining) return null;
  joining = true;
  try {
    const roomId = await joinCasualLobby();
    analytics.logEvent('lobby_launch', { source });
    const nav = (global as any).navigationRef;
    nav?.current?.navigate('GameRoom', { roomId });
    return roomId;
  } catch (error: any) {
    Alert.alert("Couldn't Join", error?.message || 'The Casual Lobby is unavailable right now. Please try again.');
    return null;
  } finally {
    joining = false;
  }
};
