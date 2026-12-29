import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../hooks/useAuth';
import { useTheme } from '../hooks/useTheme';
import { findAvailableRankedRoom } from '../services/matchmaking';
import { joinRoom, joinCasualLobby } from '../services/database';

// How long to look for a ranked game before dropping into the Casual Lobby,
// where a game is always running. Sitting alone in an empty ranked room was
// where most new players gave up.
const RANKED_SEARCH_MS = 10000;
const RANKED_POLL_MS = 2500;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
import { SPACING } from '../utils/constants';
import { createSettingsStyles } from '../styles/settingsStyles';
import { BackButton } from '../components/common/BackButton';

export const QuickPlayScreen: React.FC<{ navigation: any }> = ({ navigation }) => {
  const { user, userProfile } = useAuth();
  const { colors: COLORS } = useTheme();
  const [searching, setSearching] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');

  const styles = useMemo(() => createSettingsStyles(COLORS, SPACING), [COLORS]);

  // The search can take ~10s; if the player backs out, stop — don't drop
  // them into a game from a screen they already left.
  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => { cancelledRef.current = true; };
  }, []);

  const handleQuickPlay = async () => {
    if (!user) {
      Alert.alert('Error', 'Please sign in to play');
      return;
    }

    if (!userProfile?.username) {
      Alert.alert('Error', 'Profile not loaded. Please try again.');
      return;
    }

    setSearching(true);
    setStatusMessage('Searching for matches...');
    
    try {
      // Use actual user ELO from profile (rating or the new-profile default)
      const userElo = (userProfile as any).rankedRating || userProfile.rating || 1200;

      // Look for a ranked game for a few seconds
      setStatusMessage('Looking for ranked players...');
      const deadline = Date.now() + RANKED_SEARCH_MS;
      let room = await findAvailableRankedRoom(userElo);
      while (!room && Date.now() + RANKED_POLL_MS <= deadline) {
        await sleep(RANKED_POLL_MS);
        if (cancelledRef.current) return;
        room = await findAvailableRankedRoom(userElo);
      }
      if (cancelledRef.current) return;

      if (room) {
        setStatusMessage('Joining game...');

        const alreadyInRoom = room.players?.some(p => p.userId === user.uid);

        if (alreadyInRoom) {
          navigation.navigate('GameRoom', { roomId: room.roomId });
        } else {
          await joinRoom(room.roomId, user.uid, userProfile.username);
          navigation.navigate('GameRoom', { roomId: room.roomId });
        }
      } else {
        // Nobody's queued for ranked right now — play straight away instead
        // of waiting alone in an empty room.
        setStatusMessage('No ranked players right now — joining a live game...');
        const lobbyRoomId = await joinCasualLobby();
        if (cancelledRef.current) return;
        navigation.navigate('GameRoom', { roomId: lobbyRoomId });
      }
    } catch (error: any) {
      console.error('Quick Play error:', error);

      let errorMessage = 'Failed to join game. Please try again.';

      if (error?.code === 'ALREADY_IN_ROOM' || error.message === 'Already in room') {
        errorMessage = 'You are already in a game.';
      } else if (error.message?.includes('active ranked game')) {
        // Surface the real, actionable cause instead of a generic retry message
        errorMessage = error.message;
      } else if (error.message?.includes('Game is locked')) {
        errorMessage = error.message;
      } else if (typeof error?.code === 'string' && error.code.startsWith('functions/') && error.message) {
        // Casual Lobby errors are already written for players (e.g. lobby full)
        errorMessage = error.message;
      } else if (error.message?.includes('create')) {
        errorMessage = 'Failed to create game. Please try again.';
      } else if (error.message?.includes('join')) {
        errorMessage = 'Failed to join game. Please try again.';
      }

      Alert.alert('Quick Play Error', errorMessage);
    } finally {
      setSearching(false);
      setStatusMessage('');
    }
  };

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <View style={styles.header}>
        <BackButton onPress={() => navigation.goBack()} />
        <Text style={styles.headerTitle}>Quick Play</Text>
        <View style={styles.headerRight} />
      </View>

      <ScrollView style={styles.content} contentContainerStyle={styles.scrollContent}>
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>⚡ Quick Play</Text>
          
          <View style={styles.settingCard}>
            <Text style={[styles.settingLabel, { marginBottom: SPACING.sm, textAlign: 'center' }]}>
              Jump into a game in seconds
            </Text>
            <Text style={[styles.settingDescription, { textAlign: 'center', marginBottom: SPACING.md }]}>
              We look for a ranked game near your rating first. If nobody's queued, you go straight into a live Casual Lobby game instead of waiting.
            </Text>

            <View style={{ 
              backgroundColor: COLORS.background, 
              borderRadius: 8, 
              padding: SPACING.md,
              marginTop: SPACING.sm,
            }}>
              <Text style={[styles.settingLabel, { marginBottom: SPACING.sm }]}>Game Rules</Text>
              <Text style={styles.settingDescription}>• 3-12 players per game</Text>
              <Text style={styles.settingDescription}>• Ranked games affect your rating</Text>
              <Text style={styles.settingDescription}>• Casual Lobby games start instantly, with bots in empty seats</Text>
              <Text style={styles.settingDescription}>• Create a ranked room from the Ranked Lobby to wait for opponents</Text>
            </View>
          </View>

          <View style={styles.settingCard}>
            <Text style={[styles.settingLabel, { marginBottom: SPACING.xs, textAlign: 'center' }]}>
              Your Current Rating
            </Text>
            <Text style={[
              styles.settingLabel, 
              { 
                fontSize: 32, 
                color: COLORS.primary, 
                textAlign: 'center',
                marginBottom: SPACING.xs,
              }
            ]}>
              {(userProfile as any)?.rankedRating || userProfile?.rating || 1200}
            </Text>
            <Text style={[styles.settingDescription, { textAlign: 'center' }]}>
              ELO Rating
            </Text>
          </View>

          <TouchableOpacity
            style={[
              styles.actionButton,
              { 
                backgroundColor: searching ? COLORS.textSecondary : COLORS.primary,
                marginTop: SPACING.lg,
              }
            ]}
            onPress={handleQuickPlay}
            disabled={searching}
          >
            {searching ? (
              <ActivityIndicator color={COLORS.text} />
            ) : (
              <Text style={[styles.actionButtonText, { color: COLORS.text }]}>
                🎮 Find Game
              </Text>
            )}
          </TouchableOpacity>

          {searching && statusMessage && (
            <View style={[styles.settingCard, { marginTop: SPACING.md, alignItems: 'center' }]}>
              <ActivityIndicator size="large" color={COLORS.primary} style={{ marginBottom: SPACING.sm }} />
              <Text style={[styles.settingDescription, { textAlign: 'center' }]}>
                {statusMessage}
              </Text>
            </View>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};
