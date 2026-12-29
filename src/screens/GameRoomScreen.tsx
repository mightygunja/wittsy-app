import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  Alert,
  ScrollView,
  TouchableOpacity,
  RefreshControl,
  BackHandler,
  Platform,
  InputAccessoryView,
  Share,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRoute, useNavigation, RouteProp } from '@react-navigation/native';
import { StackNavigationProp } from '@react-navigation/stack';
import { useAuth } from '../hooks/useAuth';
import { useSettings } from '../contexts/SettingsContext';
import { AvatarDisplay } from '../components/avatar/AvatarDisplay';
import { leaveRoom, startGame, deleteRoom, createRematchRoom, startCasualLobby } from '../services/database';
import { saveCurrentRoom, clearCurrentRoom } from '../services/roomPersistence';
import { gameTimerService } from '../services/gameTimer';
import { doc, onSnapshot, getDoc } from 'firebase/firestore';
import { firestore } from '../services/firebase';
import {
  subscribeToGameState,
  markSubmission,
  markVote,
  subscribeToSubmissions,
  subscribeToVotes,
  setTyping,
  subscribeToTyping,
  serverNow,
} from '../services/realtime';
import { ref, remove } from 'firebase/database';
import { realtimeDb } from '../services/firebase';
import { Room, GamePhase } from '../types';
import { useTheme } from '../hooks/useTheme';
import { validatePhrase } from '../utils/validation';
import { Button } from '../components/common/Button';
import { LinearGradient } from 'expo-linear-gradient';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../services/firebase';
import { rewards, REWARD_AMOUNTS } from '../services/rewardsService';
import { incrementChallengeProgress } from '../services/challenges';
import { battlePass } from '../services/battlePassService';
import { FinalResultsScreen, FinalPlayer } from '../components/game/FinalResultsScreen';
import { StarCelebration } from '../components/game/StarCelebration';
import { VictoryCelebration } from '../components/game/VictoryCelebration';
import * as StoreReview from 'expo-store-review';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SPACING, STAR_THRESHOLD } from '../utils/constants';
import { RatingUpdate } from '../services/eloRatingService';
import { haptics } from '../services/haptics';
import { analytics } from '../services/analytics';
import { runTransaction } from 'firebase/firestore';

/**
 * Claim this game's personal settlement exactly once. Creates
 * users/{uid}/settledGames/{roomId} in a transaction; returns false when the
 * marker already exists (rewards were already granted — e.g. the screen
 * remounted on a finished room via a deep link).
 * Match history, ELO, and group stats are settled SERVER-side in endGame —
 * this marker only guards the client's own reward grants.
 */
const claimPersonalSettlement = async (userId: string, roomId: string): Promise<boolean> => {
  const markerRef = doc(firestore, 'users', userId, 'settledGames', roomId);
  try {
    return await runTransaction(firestore, async (tx) => {
      const snap = await tx.get(markerRef);
      if (snap.exists()) return false;
      tx.set(markerRef, { settledAt: new Date().toISOString() });
      return true;
    });
  } catch (error) {
    // If the claim itself fails (offline, rules), skip grants rather than risk doubling
    console.error('Failed to claim game settlement:', error);
    return false;
  }
};

// Helper function to advance game phase
const advancePhase = async (roomId: string) => {
  try {
    const advance = httpsCallable(functions, 'advanceGamePhase');
    await advance({ roomId });
  } catch (error) {
    console.error('Error advancing phase:', error);
  }
};
const ADVANCE_RETRY_MS = 3000;

// Web: the answer box's autoFocus scrolls every clipping ancestor to reveal
// it, so anything even slightly too wide shifts the whole room sideways and
// cuts off both edges. Unlike `hidden`, `clip` can't be scrolled at all.
const WEB_CLIP_STYLE = isWeb ? ({ overflow: 'clip' } as any) : null;
import { Loading } from '../components/common/Loading';
import Timer from '../components/game/Timer';
import PhraseCard from '../components/game/PhraseCard';
import ScoreBoard from '../components/game/ScoreBoard';
import PlayerList from '../components/game/PlayerList';
import { tabletHorizontalPadding } from '../utils/responsive';
import { isWeb } from '../utils/webLayout';

type RootStackParamList = {
  GameRoom: { roomId: string };
};

type GameRoomScreenRouteProp = RouteProp<RootStackParamList, 'GameRoom'>;
type GameRoomScreenNavigationProp = StackNavigationProp<RootStackParamList>;

interface GameState {
  phase: GamePhase;
  timeRemaining: number;
  currentPrompt: string;
  currentRound: number;
  submissions: { [userId: string]: string };
  votes: { [userId: string]: string };
  lastWinner?: string;
  lastWinningPhrase?: string;
  lastWinners?: string[]; // Support multiple winners in case of tie
  lastWinningPhrases?: string[]; // Support multiple winning phrases
  roundVoteCounts?: { [userId: string]: number }; // Vote counts for this round
  phaseStartTime?: number;
  phaseDuration?: number;
  timeline?: any; // NEW: Complete game timeline for local calculation
}

const GameRoomScreen: React.FC = () => {
  const route = useRoute<GameRoomScreenRouteProp>();
  const navigation = useNavigation<GameRoomScreenNavigationProp>();
  const { user } = useAuth();
  const { settings } = useSettings();
  const { roomId } = route.params;
  const { colors: COLORS } = useTheme();
  const styles = useMemo(() => createStyles(COLORS, SPACING), [COLORS]);
  
  const [room, setRoom] = useState<Room | null>(null);
  const [gameState, setGameState] = useState<GameState | null>(null);
  const [loading, setLoading] = useState(true);
  const [showStarCelebration, setShowStarCelebration] = useState(false);
  const [starCelebrationData, setStarCelebrationData] = useState<{
    username: string;
    phrase: string;
    voteCount: number;
    isOwnStar: boolean;
  } | null>(null);
  const [showVictoryCelebration, setShowVictoryCelebration] = useState(false);
  const [victoryData, setVictoryData] = useState<Array<{
    userId: string;
    username: string;
    avatarConfig?: any;
    totalVotes: number;
  }> | null>(null);
  const [winStreak, setWinStreak] = useState(0);
  const [, setLastRoundWinner] = useState<string | null>(null);
  // Live refs mirroring the streak state for use inside the long-lived
  // game-state subscription callback (its closed-over state is stale).
  const winStreakRef = useRef(0);
  const lastRoundWinnerRef = useRef<string | null>(null);
  const [countdownRemaining, setCountdownRemaining] = useState<number | null>(null);
  const [phrase, setPhrase] = useState('');
  const [hasSubmitted, setHasSubmitted] = useState(false);
  const [hasVoted, setHasVoted] = useState(false);
  const [typingUsers, setTypingUsers] = useState<string[]>([]);
  const [submissionCount, setSubmissionCount] = useState(0);
  const [voteCount, setVoteCount] = useState(0);
  const [shuffledSubmissions, setShuffledSubmissions] = useState<[string, string][]>([]);
  const [multiplayerRatingChanges, setMultiplayerRatingChanges] = useState<Record<string, RatingUpdate> | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [gameEndRewards, setGameEndRewards] = useState<{
    coins: number;
    xp: number;
    battlePassXP: number;
    battlePassLevelUp: boolean;
    newBattlePassLevel?: number;
  } | null>(null);
  const [ratingChanges, setRatingChanges] = useState<{
    winner: RatingUpdate;
    loser: RatingUpdate;
  } | null>(null);
  const [finalScores, setFinalScores] = useState<{ userId: string; username: string; score: number }[]>([]);
  const [showFinalResults, setShowFinalResults] = useState(false);
  const [finalPlayers, setFinalPlayers] = useState<FinalPlayer[]>([]);
  const [playAgainLoading, setPlayAgainLoading] = useState(false);
  const gameEndProcessedRef = useRef(false);
  // Casual Lobby: the successor room everyone moves to after the results
  const [lobbyNextRoomId, setLobbyNextRoomId] = useState<string | null>(null);
  // Latest room for callbacks inside long-lived subscriptions, whose
  // closed-over `room` is frozen at subscribe time.
  const latestRoomRef = useRef<Room | null>(null);
  latestRoomRef.current = room;
  
  // Track previous phase to detect actual phase changes
  const previousPhaseRef = useRef<string | null>(null);
  
  // Store unsubscribe functions to clean up before leaving
  const roomUnsubscribeRef = useRef<(() => void) | null>(null);
  const gameStateUnsubscribeRef = useRef<(() => void) | null>(null);

  // Handle game end and show summary
  useEffect(() => {
    if (room?.status === 'finished' && !gameState && !gameEndProcessedRef.current && user) {
      gameEndProcessedRef.current = true;
      handleGameEnd();
    }
  }, [room?.status, gameState, user]);

  // Rating changes are settled server-side in endGame and stamped on the room
  // doc as `ratingUpdates` — pick them up for the end-of-game display.
  useEffect(() => {
    const updates = (room as any)?.ratingUpdates as Record<string, any> | undefined;
    if (!updates || room?.status !== 'finished') return;
    const ids = Object.keys(updates);
    if (ids.length === 2) {
      const sorted = [...ids].sort((a, b) => (updates[a].placement || 9) - (updates[b].placement || 9));
      setRatingChanges({ winner: updates[sorted[0]] as RatingUpdate, loser: updates[sorted[1]] as RatingUpdate });
    } else if (ids.length > 2) {
      setMultiplayerRatingChanges(updates as Record<string, RatingUpdate>);
    }
  }, [(room as any)?.ratingUpdates, room?.status]);

  const handleGameEnd = async () => {
    if (!room || !user) return;

    try {
      console.log('🎮 Game ended, processing rewards...');

      // Exactly-once guard for THIS user's rewards: remounting a finished room
      // (deep link, refresh) must not grant again. Shared settlement (match
      // history, ELO, group stats) happens server-side in endGame.
      // Casual Lobby games need 2+ real people to earn rewards — otherwise a
      // lone player could farm coins and XP against the house bots.
      const peopleInRoom = room.players.filter(p => !p.isBot).length;
      const rewardEligible = !room.isLobby || peopleInRoom >= 2;
      const firstSettlement = rewardEligible && await claimPersonalSettlement(user.uid, roomId);

      let battlePassResult: { leveledUp: boolean; newLevel?: number } = { leveledUp: false };
      if (firstSettlement) {
        // Participation coins + ONE battle pass XP grant. (The old flow called
        // grantParticipationRewards — which already grants XP internally — and
        // then addXP again, double-granting participation XP every game.)
        await rewards.grantCoins(user.uid, REWARD_AMOUNTS.GAME_PARTICIPATION, 'game_participation');
        battlePassResult = await battlePass.addXP(
          user.uid,
          REWARD_AMOUNTS.GAME_PARTICIPATION_XP,
          'game_end'
        );
      }

      // Prepare final scores with phrase data
      const scores = room.players.map((player) => {
        const playerScore = room.scores?.[player.userId];
        const totalVotes = typeof playerScore === 'object' ? (playerScore.totalVotes || 0) : 0;
        const phrases = typeof playerScore === 'object' ? (playerScore.phrases || []) : [];
        
        // Find best phrase (highest votes)
        let bestPhrase = '';
        let maxVotes = 0;
        for (const phrase of phrases) {
          if (phrase.votes > maxVotes) {
            maxVotes = phrase.votes;
            bestPhrase = phrase.text;
          }
        }
        
        return {
          userId: player.userId,
          username: player.username,
          score: totalVotes,
          bestPhrase,
          phrases,
        };
      });

      // Sort by score to determine winner and loser
      const sortedScores = [...scores].sort((a, b) => b.score - a.score);

      // ELO ratings, match history, and group stats are all settled SERVER-side
      // in the endGame Cloud Function (exactly once, for all players). The
      // rating deltas arrive on the room doc as `ratingUpdates` and are picked
      // up by the display effect below.

      const winnerId = sortedScores[0]?.userId;

      // Grant game-win XP — each player grants only their OWN rewards
      if (firstSettlement && winnerId === user.uid) {
        await rewards.grantGameWinRewards(user.uid);
      }

      setFinalScores(scores);
      // Only show the rewards strip when rewards were actually granted this
      // run — a remount into a finished room must not display unearned coins.
      if (firstSettlement) {
        setGameEndRewards({
          coins: REWARD_AMOUNTS.GAME_PARTICIPATION,
          xp: 0,
          battlePassXP: REWARD_AMOUNTS.GAME_PARTICIPATION_XP,
          battlePassLevelUp: battlePassResult.leveledUp,
          newBattlePassLevel: battlePassResult.newLevel,
        });
      }
      
      // Show vibrant victory celebration for winner(s)
      const topScore = sortedScores[0]?.score || 0;
      const winners = sortedScores.filter(s => s.score === topScore).map(s => ({
        userId: s.userId,
        username: room.players.find(p => p.userId === s.userId)?.username || 'Unknown',
        avatarConfig: room.players.find(p => p.userId === s.userId)?.avatarConfig,
        totalVotes: s.score,
      }));
      
      setVictoryData(winners);
      setShowVictoryCelebration(true);

      // Group standings are updated server-side in endGame (exactly once).

      // Prompt for App Store review at peak excitement — after 2+ completed games.
      // Apple's API rate-limits this to 3 times per year per user regardless of
      // how often we call it, so it's safe to call here on every game end.
      try {
        const raw = await AsyncStorage.getItem('wittz_games_completed');
        const gamesCompleted = parseInt(raw || '0', 10) + 1;
        await AsyncStorage.setItem('wittz_games_completed', String(gamesCompleted));

        // Request after 2nd completed game and every 5 games after that
        const shouldRequest = gamesCompleted === 2 || gamesCompleted % 5 === 0;
        if (shouldRequest && await StoreReview.isAvailableAsync()) {
          // Delay so VictoryCelebration animation is fully visible first
          setTimeout(() => StoreReview.requestReview(), 3000);
        }
      } catch (_) {
        // Never let review logic crash the game end flow
      }

      // Build final players list for the FinalResultsScreen (sorted by score)
      const finalPlayersList: FinalPlayer[] = sortedScores.map(s => ({
        userId: s.userId,
        username: room.players.find(p => p.userId === s.userId)?.username || 'Unknown',
        score: s.score,
        avatarConfig: room.players.find(p => p.userId === s.userId)?.avatarConfig,
      }));
      setFinalPlayers(finalPlayersList);

      console.log('✅ Game end rewards processed');
    } catch (error) {
      console.error('Failed to process game end:', error);
    }
  };

  // (GameEndSummary modal removed — rewards and rating changes are shown on
  // the FinalResultsScreen rewards strip instead.)

  // Host taps "Play Again" on FinalResultsScreen
  const handlePlayAgain = async () => {
    if (!user?.uid) return;
    setPlayAgainLoading(true);
    try {
      // Create a brand-new room with same players — new room ID
      await createRematchRoom(roomId, user.uid);
      // All clients (including host) will detect nextRoomId and navigate via the room listener
    } catch (error) {
      console.error('Error creating rematch room:', error);
      Alert.alert('Error', 'Failed to create rematch. Please try again.');
      setPlayAgainLoading(false);
    }
  };

  const handleFinalResultsLeave = async () => {
    setShowFinalResults(false);
    gameEndProcessedRef.current = false;
    if (user?.uid && room) {
      try {
        await leaveRoom(roomId, user.uid);
      } catch (error) {
        console.error('Error leaving room (navigating anyway):', error);
      }
      // Casual Lobby: the next game was already set up with this player in it
      if (lobbyNextRoomId) {
        try {
          await leaveRoom(lobbyNextRoomId, user.uid);
        } catch (error) {
          console.error('Error leaving the next lobby game:', error);
        }
      }
      clearCurrentRoom();
      navigation.goBack();
    }
  };

  // Casual Lobby: move to the next game (automatic after the results countdown)
  const goToNextLobbyGame = () => {
    if (!lobbyNextRoomId) return;
    setShowFinalResults(false);
    if (roomUnsubscribeRef.current) {
      roomUnsubscribeRef.current();
      roomUnsubscribeRef.current = null;
    }
    clearCurrentRoom();
    navigation.replace('GameRoom' as never, { roomId: lobbyNextRoomId } as never);
  };

  // Subscribe to room data updates (Firestore)
  useEffect(() => {
    if (!roomId) return;

    const roomRef = doc(firestore, 'rooms', roomId);
    const unsubscribe = onSnapshot(roomRef, (snapshot) => {
      // Check if we're intentionally leaving
      if (!roomUnsubscribeRef.current) return;
      if (snapshot.exists()) {
        const roomData = snapshot.data() as Room;
        setRoom(roomData);
        setLoading(false);

        if (roomData.nextRoomId && roomData.status === 'finished' && roomData.isLobby) {
          // Casual Lobby: stay for the celebration and results — the results
          // screen counts down, then moves everyone to the next game.
          setLobbyNextRoomId(roomData.nextRoomId);
        } else if (roomData.nextRoomId && roomData.status === 'finished') {
          // Host created a rematch room: all clients navigate there automatically
          const nextId = roomData.nextRoomId as string;
          console.log('🔄 nextRoomId detected — navigating to rematch room:', nextId);
          if (roomUnsubscribeRef.current) {
            roomUnsubscribeRef.current();
            roomUnsubscribeRef.current = null;
          }
          clearCurrentRoom();
          navigation.replace('GameRoom' as never, { roomId: nextId } as never);
        }
      } else {
        Alert.alert('Error', 'Room not found', [
          {
            text: 'OK',
            onPress: () => {
              if (navigation.canGoBack()) {
                navigation.goBack();
              } else {
                navigation.navigate('Home' as never);
              }
            }
          }
        ]);
      }
    }, (error) => {
      console.error('Error loading room:', error);
      Alert.alert('Error', 'Failed to load room', [
        {
          text: 'OK',
          onPress: () => {
            if (navigation.canGoBack()) {
              navigation.goBack();
            } else {
              navigation.navigate('Home' as never);
            }
          }
        }
      ]);
    });

    roomUnsubscribeRef.current = unsubscribe;
    return () => {
      roomUnsubscribeRef.current = null;
      unsubscribe();
    };
  }, [roomId]);

  // Countdown timer for auto-start
  useEffect(() => {
    if (!room?.countdownStartedAt || !room?.countdownDuration) {
      setCountdownRemaining(null);
      return;
    }
    
    const interval = setInterval(() => {
      if (!room?.countdownStartedAt || !room?.countdownDuration) return;
      
      const startTime = new Date(room.countdownStartedAt).getTime();
      const elapsed = (serverNow() - startTime) / 1000;
      const remaining = room.countdownDuration - elapsed;
      
      if (remaining <= 0) {
        setCountdownRemaining(0);
        clearInterval(interval);
        // Auto-start game when countdown reaches 0. Casual Lobby games start
        // server-side (idempotent) — they have no human host to press Start.
        if (room.isLobby && room.status === 'waiting') {
          startCasualLobby(roomId).catch(err => console.error('Failed to start lobby game:', err));
        } else if (room.isRanked && room.status === 'waiting') {
          handleStartGame();
        }
      } else {
        setCountdownRemaining(Math.ceil(remaining));
      }
    }, 100);
    
    return () => clearInterval(interval);
  }, [room?.countdownStartedAt, room?.countdownDuration, room?.status, room?.isRanked, room?.isLobby]);

  // Subscribe to game state updates
  useEffect(() => {
    if (!roomId) return;

    const unsubscribe = subscribeToGameState(roomId, (state) => {
      if (state) {
        const previousPhase = previousPhaseRef.current;

        // Calculate timeRemaining from phaseStartTime and phaseDuration
        if (state.phaseStartTime && state.phaseDuration) {
          const elapsed = (serverNow() - state.phaseStartTime) / 1000;
          state.timeRemaining = Math.max(0, Math.ceil(state.phaseDuration - elapsed));
        }
        
        // Reset phase-specific state when phase actually changes
        if (state.phase === 'submission' && previousPhase !== 'submission') {
          // Only reset when entering submission phase from a different phase
          console.log('🔄 Entering submission phase');
          // Check if user has already submitted in this round. RTDB stores
          // submissions either as a plain string or as an object with a
          // .phrase field — normalize before putting it into the TextInput
          // (rendering the raw object crashed the screen on re-entry).
          const rawSubmission = state.submissions && user?.uid ? state.submissions[user.uid] : null;
          const submittedPhrase = typeof rawSubmission === 'object' && rawSubmission !== null
            ? ((rawSubmission as any).phrase || '')
            : (rawSubmission || '');
          setHasSubmitted(!!submittedPhrase);
          setPhrase(submittedPhrase);
          setHasVoted(false);
        } else if (state.phase === 'voting' && previousPhase !== 'voting') {
          console.log('🔄 Entering voting phase');
          setHasVoted(false);
        } else if (state.phase === 'results' && previousPhase !== 'results') {
          console.log('🏆 Entering results phase - calculating winner');
          
          // Track win streaks for engagement. Read/write via refs: this
          // callback lives inside a subscription created on mount, so the
          // lastRoundWinner/winStreak state values it closes over are frozen
          // at their initial values (the streak badge could never trigger).
          if (state.lastWinners && state.lastWinners.length > 0 && user?.uid) {
            const currentWinner = state.lastWinners[0];
            if (currentWinner === user.uid) {
              const newStreak = lastRoundWinnerRef.current === user.uid ? winStreakRef.current + 1 : 1;
              winStreakRef.current = newStreak;
              setWinStreak(newStreak);
              if (newStreak >= 2) {
                haptics.success();
              }
              lastRoundWinnerRef.current = user.uid;
              setLastRoundWinner(user.uid);
            } else {
              if (lastRoundWinnerRef.current === user.uid) {
                winStreakRef.current = 0;
                setWinStreak(0);
              }
              lastRoundWinnerRef.current = currentWinner;
              setLastRoundWinner(currentWinner);
            }
          }
          
          // Server-settled winner data (lastWinners/roundVoteCounts) drives
          // celebrations. Each player grants only their OWN round rewards —
          // cross-user grants from every client multiplied rewards by the
          // number of connected players.
          const roundWinners = state.lastWinners || (state.lastWinner ? [state.lastWinner] : []);
          if (roundWinners.length > 0) {
            const primaryWinner = roundWinners[0];
            const winnerVotes = state.roundVoteCounts?.[primaryWinner] || 0;

            const liveRoom = latestRoomRef.current;

            // Star celebration at 4+ votes (house bots don't get one)
            if (winnerVotes >= STAR_THRESHOLD && !primaryWinner.startsWith('bot_')) {
              const winnerPlayer = liveRoom?.players.find(p => p.userId === primaryWinner);
              const winnerPhrase = state.lastWinningPhrases?.[0] || state.lastWinningPhrase;
              if (winnerPlayer && winnerPhrase) {
                setStarCelebrationData({
                  username: winnerPlayer.username,
                  phrase: winnerPhrase,
                  voteCount: winnerVotes,
                  isOwnStar: primaryWinner === user?.uid,
                });
                setShowStarCelebration(true);
              }
            }

            // Lobby rounds need 2+ real people to earn rewards (anti-farming)
            const roundRewardEligible = !liveRoom?.isLobby ||
              (liveRoom.players || []).filter(p => !p.isBot).length >= 2;
            if (user?.uid && roundWinners.includes(user.uid) && roundRewardEligible) {
              const myVotes = state.roundVoteCounts?.[user.uid] || 0;
              analytics.winRound(roomId, state.currentRound || 0, myVotes);

              rewards.grantRoundWinRewards(user.uid, myVotes).catch(err =>
                console.error('Failed to grant rewards:', err)
              );
              incrementChallengeProgress(user.uid, 'round_won', 1).catch(err =>
                console.error('Failed to update challenge progress:', err)
              );
              incrementChallengeProgress(user.uid, 'votes_received', myVotes).catch(err =>
                console.error('Failed to update vote challenge progress:', err)
              );
            }
          }
        }
        
        // Update the ref and state
        previousPhaseRef.current = state.phase;
        setGameState(state as GameState);
      } else {
        // CRITICAL: RTDB game state was removed (endGame clears it after game ends).
        // Must call setGameState(null) so the handleGameEnd effect can fire.
        // Without this, gameState stays at the last round's state forever and
        // VictoryCelebration + FinalResultsScreen never appear — game hangs.
        console.log('✅ Game state cleared — triggering handleGameEnd flow');
        setGameState(null);
      }
    });

    gameStateUnsubscribeRef.current = unsubscribe;
    return () => {
      gameStateUnsubscribeRef.current = null;
      unsubscribe();
    };
  }, [roomId]);
  
  // Live refs for values the timer callback needs: the interval closure is
  // created at phase start, so reading `phrase`/`hasSubmitted` directly would
  // see the values from that moment (the auto-submit bug: it always saw an
  // empty phrase and never fired).
  const phraseRef = useRef(phrase);
  phraseRef.current = phrase;
  const hasSubmittedRef = useRef(hasSubmitted);
  hasSubmittedRef.current = hasSubmitted;

  // Client-side timer - calculate from phaseStartTime and phaseDuration
  useEffect(() => {
    if (!gameState?.phaseStartTime || !gameState?.phaseDuration) return;

    // Retried until the phase changes (this effect restarts on every new
    // phase): the server rejects calls that land too early and calls can
    // fail, and in a lobby of one person plus bots there is no other client
    // to advance the game instead.
    let lastAdvanceAt = 0;

    const interval = setInterval(() => {
      setGameState(prev => {
        if (!prev?.phaseStartTime || !prev?.phaseDuration) return prev;
        const elapsed = (serverNow() - prev.phaseStartTime) / 1000;
        const remaining = Math.max(0, Math.ceil(prev.phaseDuration - elapsed));

        // Auto-submit if enabled and time runs out (prev.phase and the refs
        // are current — the outer gameState/phrase/hasSubmitted are stale here)
        if (remaining === 0 && lastAdvanceAt === 0 && prev.phase === 'submission') {
          const currentPhrase = phraseRef.current;
          if (settings.gameplay.autoSubmit && currentPhrase.trim() && !hasSubmittedRef.current && user?.uid) {
            console.log('⚡ Auto-submitting phrase due to timeout');
            markSubmission(roomId, user.uid, currentPhrase.trim());
            setHasSubmitted(true);
          }
        }

        // Advance phase when timer hits 0 — including 'insufficient' phase.
        // Do NOT rely on server-side setTimeout (Cloud Function containers can be killed).
        // The 'insufficient' case in gameEngine calls startNewRound directly.
        if (remaining === 0 && Date.now() - lastAdvanceAt > ADVANCE_RETRY_MS) {
          lastAdvanceAt = Date.now();
          advancePhase(roomId);
        }

        return { ...prev, timeRemaining: remaining };
      });
    }, 100); // Update every 100ms for smooth countdown

    return () => clearInterval(interval);
  }, [gameState?.phaseStartTime, gameState?.phaseDuration, roomId]);

  // Subscribe to typing indicators
  useEffect(() => {
    if (!roomId || gameState?.phase !== 'submission') return;

    const unsubscribe = subscribeToTyping(roomId, (typingData) => {
      const typing = Object.entries(typingData)
        .filter(([userId, isTyping]) => userId !== user?.uid && isTyping)
        .map(([userId]) => userId);
      setTypingUsers(typing);
    });

    return () => unsubscribe();
  }, [roomId, gameState?.phase, user?.uid]);

  // Shuffle submissions once when entering voting phase
  useEffect(() => {
    if (gameState?.phase === 'voting') {
      // CRITICAL: Use validSubmissions (server-filtered, excludes late entries).
      // Fall back to submissions only if validSubmissions not yet available.
      const submissionsToUse = (gameState as any)?.validSubmissions || gameState?.submissions || {};
      // EXPLICIT: Always filter out the current user to prevent self-voting
      const currentUserId = user?.uid;
      const entries = Object.entries(submissionsToUse)
        .filter(([userId]) => {
          if (!userId || userId === currentUserId) return false; // Never show own phrase
          return true;
        })
        .map(([userId, submission]) => {
          // Handle both string and {phrase, timestamp} object formats
          const phraseText = typeof submission === 'object' && submission && 'phrase' in submission
            ? (submission as any).phrase
            : submission;
          return [userId, phraseText as string] as [string, string];
        })
        .filter(([, phraseText]) => phraseText && phraseText.trim().length > 0); // Exclude empty phrases
      // Fisher-Yates shuffle for unbiased randomization
      for (let i = entries.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [entries[i], entries[j]] = [entries[j], entries[i]];
      }
      console.log('🗳️ Voting phase - available phrases:', entries.length, 'own submission excluded:', currentUserId);
      setShuffledSubmissions(entries);
    }
  }, [gameState?.phase, user?.uid]);

  // Subscribe to submission count
  useEffect(() => {
    if (!roomId || gameState?.phase !== 'submission') return;

    const unsubscribe = subscribeToSubmissions(roomId, (count) => {
      setSubmissionCount(count);
    });

    return () => unsubscribe();
  }, [roomId, gameState?.phase]);

  // Subscribe to vote count
  useEffect(() => {
    if (!roomId || gameState?.phase !== 'voting') return;

    const unsubscribe = subscribeToVotes(roomId, (votes) => {
      // votes is { phraseId: voteCount }, we need total number of voters
      // Sum up all vote counts to get total voters
      const totalVoters = Object.values(votes).reduce((sum, count) => sum + count, 0);
      setVoteCount(totalVoters);
    });

    return () => unsubscribe();
  }, [roomId, gameState?.phase]);

  // Handle typing indicator
  const handlePhraseChange = (text: string) => {
    setPhrase(text);
    
    if (settings.gameplay.showTypingIndicators && text.length > 0 && gameState?.phase === 'submission' && user?.uid) {
      setTyping(roomId, user.uid, true);
    }
  };

  
  // Handle phrase submission - one-time only
  const handleSubmit = async () => {
    if (!user?.uid || !phrase.trim()) {
      Alert.alert('Error', 'Please enter a phrase');
      return;
    }

    const error = validatePhrase(phrase);
    if (error) {
      Alert.alert('Error', error);
      return;
    }

    try {
      await markSubmission(roomId, user.uid, phrase.trim());
      setHasSubmitted(true);
      setTyping(roomId, user.uid, false);
      analytics.submitResponse(roomId, gameState?.currentRound || 0, phrase.trim().length);
      // Keep phrase visible so user can update before time's up
    } catch (error) {
      console.error('Error submitting phrase:', error);
      Alert.alert('Error', 'Failed to submit phrase');
    }
  };


  // Handle vote - allow changing vote by clicking different phrase
  const handleVote = async (phraseId: string) => {
    if (!user?.uid) return;

    // Prevent voting for own phrase
    if (phraseId === user.uid) {
      Alert.alert('Error', 'You cannot vote for your own phrase');
      return;
    }

    // Check if user is changing their vote
    const currentVote = gameState?.votes?.[user.uid];
    if (currentVote === phraseId) {
      // Clicking same phrase - deselect vote
      Alert.alert(
        'Remove Vote?',
        'Do you want to remove your vote?',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Remove',
            style: 'destructive',
            onPress: async () => {
              try {
                // Remove vote from RTDB
                const voteRef = ref(realtimeDb, `rooms/${roomId}/game/votes/${user.uid}`);
                await remove(voteRef);
                setHasVoted(false);
              } catch (error) {
                console.error('Error removing vote:', error);
              }
            }
          }
        ]
      );
      return;
    }

    try {
      await markVote(roomId, user.uid, phraseId);
      setHasVoted(true);
      analytics.castVote(roomId, gameState?.currentRound || 0);

      if (currentVote && currentVote !== phraseId) {
        console.log(`🔄 Changed vote from ${currentVote} to ${phraseId}`);
      }
    } catch (error) {
      console.error('Error voting:', error);
      Alert.alert('Error', 'Failed to cast vote');
    }
  };

  // Handle start game (host or auto-start)
  const handleStartGame = async () => {
    if (!room) return;
    
    // Only the host triggers startGame — prevents a race condition where all
    // ranked players would fire handleStartGame simultaneously at countdown expiry.
    // The host is always present in both ranked and casual rooms.
    if (room.hostId !== user?.uid) return;

    // Both casual and ranked games require 3 players
    const minPlayers = 3;
    if (room.players.length < minPlayers) {
      Alert.alert('Error', `Need at least ${minPlayers} players to start`);
      return;
    }

    try {
      await startGame(roomId);
    } catch (error) {
      console.error('Error starting game:', error);
      Alert.alert('Error', 'Failed to start game');
    }
  };

  // Actually perform the leave
  const performLeaveRoom = async () => {
    if (!user?.uid) return;

    try {
      // Unsubscribe from listeners first to prevent "Room not found" alert
      if (roomUnsubscribeRef.current) {
        roomUnsubscribeRef.current();
        roomUnsubscribeRef.current = null;
      }
      if (gameStateUnsubscribeRef.current) {
        gameStateUnsubscribeRef.current();
        gameStateUnsubscribeRef.current = null;
      }
      
      // Stop the timer for this room
      gameTimerService.stopTimer(roomId);
      await leaveRoom(roomId, user.uid);
      await clearCurrentRoom();
      navigation.goBack();
    } catch (error) {
      console.error('Error leaving room:', error);
      Alert.alert('Error', 'Failed to leave room');
    }
  };

  // Handle delete room (host only)
  const handleDeleteRoom = () => {
    if (!user?.uid || room?.hostId !== user.uid) return;

    Alert.alert(
      'Delete Room?',
      'This will immediately delete the room and kick all players. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { 
          text: 'Delete', 
          style: 'destructive', 
          onPress: async () => {
            try {
              // Unsubscribe from room and game state before deleting
              if (roomUnsubscribeRef.current) {
                roomUnsubscribeRef.current();
                roomUnsubscribeRef.current = null;
              }
              if (gameStateUnsubscribeRef.current) {
                gameStateUnsubscribeRef.current();
                gameStateUnsubscribeRef.current = null;
              }
              
              // Stop the timer
              gameTimerService.stopTimer(roomId);
              
              // Clear persistence and navigate immediately
              await clearCurrentRoom();
              navigation.goBack();
              
              // Delete room after navigation to avoid "room not found" error
              await deleteRoom(roomId);
            } catch (error) {
              console.error('Error deleting room:', error);
              // Don't show error alert since we've already navigated away
            }
          }
        },
      ]
    );
  };

  // Handle invite players
  const handleInvitePlayers = async () => {
    if (!room || !roomId) {
      console.error('❌ Cannot share: room or roomId is missing');
      Alert.alert('Error', 'Unable to share room. Please try again.');
      return;
    }

    try {
      // Use 6-digit room code for manual entry
      const roomCode = room.roomCode;
      if (!roomCode) {
        console.error('❌ Cannot share: room code is missing');
        Alert.alert('Error', 'Room code not available. Please try again.');
        return;
      }

      // Casual Lobby games roll over to a new room every game, so lobby
      // invites point at /play (whatever lobby game is running) instead.
      const inviteUrl = room.isLobby
        ? 'https://wittz.app/play'
        : `https://wittz.app/game/${roomId}?code=${roomCode}`;
      const shareMessage = room.isLobby
        ? `🎮 I'm playing Wittz right now — come join the game!\n\n${inviteUrl}`
        : Platform.OS === 'ios'
          ? `🎮 Join my Wittz game!\n\nRoom Code: ${roomCode}\n\n${inviteUrl}`
          : `🎮 Join my Wittz game room!\n\nTap to join: ${inviteUrl}\n\nOr use room code: ${roomCode}`;

      // Desktop browsers mostly lack a share sheet — copy the link instead
      const nav: any = Platform.OS === 'web' && typeof navigator !== 'undefined' ? navigator : null;
      if (nav && !nav.share) {
        try {
          await nav.clipboard.writeText(shareMessage);
          Alert.alert('Invite Link Copied', `Paste it to your friends:\n\n${inviteUrl}`);
        } catch (_) {
          // Clipboard blocked (permissions / insecure context) — show the link
          Alert.alert('Invite Friends', `Send your friends this link:\n\n${inviteUrl}`);
        }
        return;
      }
      
      console.log('📤 ========== SHARE DEBUG ==========');
      console.log('📤 Room ID:', roomId);
      console.log('📤 Room code:', roomCode);
      console.log('📤 Share URL:', inviteUrl);
      console.log('📤 ==================================');
      
      // Do NOT pass `url` separately on iOS — it creates an iMessage rich link preview
      // that opens only the base domain (wittz.app) when tapped, stripping the path.
      // The full URL is already in shareMessage as plain text; tapping it opens correctly.
      const shareOptions = { message: shareMessage };

      try {
        const result = await Share.share(shareOptions);
        if (result.action === Share.sharedAction) {
          console.log('✅ Share successful');
        } else if (result.action === Share.dismissedAction) {
          console.log('ℹ️ Share dismissed');
        }
      } catch (shareError: any) {
        console.log('⚠️ Share not available, showing room code instead');
        Alert.alert(
          room.isLobby ? 'Invite Friends' : 'Room Code',
          room.isLobby
            ? `Send your friends this link:\n\n${inviteUrl}`
            : `Share this room code with friends:\n\n${room.roomCode}\n\nOr share this link:\n${inviteUrl}`,
          [{ text: 'OK' }]
        );
      }
    } catch (error: any) {
      console.error('❌ Error sharing invite:', error);
      Alert.alert(
        'Error',
        'Unable to share room. Please try again.',
        [{ text: 'OK' }]
      );
    }
  };

  // Handle leave room - confirm if active ranked game
  const handleLeaveRoom = () => {
    if (!user?.uid) return;

    if (room?.isRanked && room?.status === 'active') {
      Alert.alert(
        'Leave Ranked Game?',
        'Leaving an active ranked game may affect your rating. Are you sure you want to leave?',
        [
          { text: 'Stay', style: 'cancel' },
          { text: 'Leave', style: 'destructive', onPress: performLeaveRoom },
        ]
      );
    } else if (room?.status === 'active') {
      // Casual games confirm too — a stray Android back press was silently
      // removing the player from a live game.
      Alert.alert(
        'Leave Game?',
        'The game is still going. Leave anyway?',
        [
          { text: 'Stay', style: 'cancel' },
          { text: 'Leave', style: 'destructive', onPress: performLeaveRoom },
        ]
      );
    } else {
      performLeaveRoom();
    }
  };
  

  // Save current room on mount
  useEffect(() => {
    if (user?.uid && room?.name) {
      saveCurrentRoom(roomId, user.uid, room.name);
    }
    
    return () => {
      // Only stop timer on unmount - do NOT auto-leave room
      // Room leaving should only happen on explicit user actions (back button, leave button)
      gameTimerService.stopTimer(roomId);
    };
  }, [roomId, user?.uid, room?.name]);

  // Handle hardware back button - leave room before going back
  useEffect(() => {
    const backHandler = BackHandler.addEventListener('hardwareBackPress', () => {
      handleLeaveRoom();
      return true; // Prevent default back behavior
    });

    return () => backHandler.remove();
  }, [roomId, user?.uid]);

  // Render phase-specific content
  // Helper to safely get prompt text (handles both string and object)
  const getPromptText = (prompt: any): string => {
    if (typeof prompt === 'string') return prompt;
    if (prompt && typeof prompt === 'object' && prompt.text) return prompt.text;
    return 'Loading prompt...';
  };

  const renderPhaseContent = () => {
    // Show loading state if game is active but no game state yet
    if (room?.status === 'active' && !gameState) {
      return (
        <View style={styles.loadingPhase}>
          <Text style={styles.loadingEmoji}>🎮</Text>
          <Text style={styles.loadingText}>Starting Game...</Text>
          <Text style={styles.loadingSubtext}>Get ready! Your prompt is loading</Text>
          <View style={styles.loadingDotsContainer}>
            <Text style={styles.loadingDots}>●●●</Text>
          </View>
        </View>
      );
    }
    
    if (!gameState) return null;
    
    const promptText = getPromptText(gameState.currentPrompt);

    switch (gameState.phase) {
      case 'prompt':
        return (
          <View style={styles.promptPhase}>
            <View style={styles.phaseTitleContainer}>
              <Text style={styles.phaseTitle}>GET READY!</Text>
              <Text style={styles.roundBadge}>Round {gameState.currentRound}</Text>
            </View>
            <View style={styles.promptDisplayContainer}>
              <Text style={styles.promptDisplayLabel}>YOUR PROMPT</Text>
              <Text style={styles.promptDisplayText}>{promptText}</Text>
            </View>
            <Text style={styles.phaseSubtitle}>Prepare your wittiest response!</Text>
          </View>
        );

      case 'submission':
        const inputAccessoryViewID = 'submitButtonAccessory';

        return (
          <View style={styles.submissionPhase}>
            {/* Prompt is OUTSIDE the ScrollView so it is always fully visible
                and never competes with the keyboard or input for space */}
            <View style={styles.promptContainerCompact}>
              <Text style={styles.promptLabelCompact}>PROMPT</Text>
              <Text style={styles.promptTextCompact}>{promptText}</Text>
            </View>

            <ScrollView
              style={styles.submissionScrollView}
              contentContainerStyle={styles.submissionScrollContent}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/* Enhanced Progress indicator with visual bar */}
              <View style={styles.submissionInfoCompact}>
                <View style={styles.progressHeader}>
                  <Text style={styles.progressTextCompact}>
                    {submissionCount}/{room?.players.length || 0} submitted
                  </Text>
                  {settings.gameplay.showTypingIndicators && typingUsers.length > 0 && (
                    <Text style={styles.typingTextCompact}>
                      {typingUsers.length} typing...
                    </Text>
                  )}
                </View>

                {/* Animated progress bar */}
                <View style={styles.progressBarContainer}>
                  <View
                    style={[
                      styles.progressBarFill,
                      {
                        width: `${(submissionCount / (room?.players.length || 1)) * 100}%`,
                        backgroundColor: submissionCount === room?.players.length ? '#4CAF50' : COLORS.primary
                      }
                    ]}
                  />
                </View>

                {/* Show mini avatars of who submitted */}
                {submissionCount > 0 && (
                  <View style={styles.submittedPlayersRow}>
                    <Text style={styles.submittedLabel}>Submitted:</Text>
                    <View style={styles.miniAvatarsRow}>
                      {room?.players
                        .filter(p => gameState.submissions?.[p.userId])
                        .slice(0, 5)
                        .map(p => (
                          <View key={p.userId} style={styles.miniAvatarContainer}>
                            {p.avatarConfig && (
                              <AvatarDisplay config={p.avatarConfig} size={24} />
                            )}
                          </View>
                        ))}
                      {submissionCount > 5 && (
                        <Text style={styles.moreCount}>+{submissionCount - 5}</Text>
                      )}
                    </View>
                  </View>
                )}
              </View>

              {hasSubmitted && (
                /* After submitting: show phrase read-only, waiting for others */
                <View style={styles.submittedPhrasePreview}>
                  <Text style={styles.submittedBadgeText}>✓ Submitted — waiting for others</Text>
                  <Text style={styles.previewText}>"{phrase}"</Text>
                </View>
              )}
            </ScrollView>

            {/* Input area — outside ScrollView so it stays fixed on screen
                and is never pushed out of view when other players submit */}
            {!hasSubmitted && (
              <View style={styles.inputWrapper}>
                <TextInput
                  style={styles.phraseInput}
                  placeholder="Type your witty response here..."
                  placeholderTextColor={COLORS.textSecondary}
                  value={phrase}
                  onChangeText={handlePhraseChange}
                  onSubmitEditing={() => {
                    if (phrase.trim()) {
                      handleSubmit();
                    }
                  }}
                  multiline
                  maxLength={200}
                  autoFocus
                  returnKeyType="done"
                  blurOnSubmit={true}
                  enablesReturnKeyAutomatically={true}
                  inputAccessoryViewID={Platform.OS === 'ios' ? inputAccessoryViewID : undefined}
                />
                <View style={styles.charCountContainer}>
                  <Text style={[
                    styles.charCount,
                    phrase.length > 180 && styles.charCountWarning,
                    phrase.length === 200 && styles.charCountMax
                  ]}>
                    {phrase.length}/200
                  </Text>
                </View>

                {/* Inline submit button — everywhere except iOS, which uses the
                    keyboard InputAccessoryView below. Web MUST have this: Enter
                    inserts a newline in a multiline input and never submits. */}
                {Platform.OS !== 'ios' && (
                  <View style={styles.androidButtonContainer}>
                    <Button
                      title="SUBMIT PHRASE"
                      onPress={handleSubmit}
                      disabled={!phrase.trim()}
                      size="lg"
                      style={styles.submitButton}
                    />
                  </View>
                )}
              </View>
            )}

            {/* iOS InputAccessoryView - only shown before submitting */}
            {Platform.OS === 'ios' && !hasSubmitted && (
              <InputAccessoryView nativeID={inputAccessoryViewID}>
                <View style={styles.inputAccessoryContainer}>
                  <Button
                    title="SUBMIT"
                    onPress={handleSubmit}
                    disabled={!phrase.trim()}
                    size="lg"
                    style={styles.submitButton}
                  />
                </View>
              </InputAccessoryView>
            )}
          </View>
        );

      case 'insufficient':
        return (
          <View style={styles.waitingPhase}>
            <Text style={styles.phaseTitle}>⚠️ NOT ENOUGH SUBMISSIONS</Text>
            <Text style={styles.waitingText}>Need at least 3 submissions to play</Text>
            <Text style={styles.waitingSubtext}>Starting new round...</Text>
          </View>
        );

      case 'waiting':
        return (
          <View style={styles.waitingPhase}>
            <Text style={styles.phaseTitle}>SHUFFLING PHRASES...</Text>
            <Text style={styles.waitingText}>Get ready to vote!</Text>
          </View>
        );

      case 'voting':
        const votingSubmissions = (gameState as any)?.validSubmissions || gameState.submissions || {};
        const validIds = Object.keys(votingSubmissions);
        // Check if current user submitted on time — non-submitters cannot vote
        const currentUserCanVote = user?.uid ? (user.uid in votingSubmissions) : false;
        return (
          <View style={styles.votingPhase}>
            <View style={styles.votingHeader}>
              <Text style={styles.phaseTitle}>VOTE FOR THE BEST!</Text>
              <Text style={styles.promptText}>{promptText}</Text>
            </View>

            {/* Vote progress — denominator is valid submitters, not total players,
                since only submitters can vote */}
            <View style={styles.voteInfo}>
              <View style={styles.voteProgressHeader}>
                <Text style={styles.infoText}>
                  {voteCount}/{validIds.length || 0} voted
                </Text>
                {hasVoted && (
                  <Text style={styles.votedText}>✓ Vote cast!</Text>
                )}
              </View>

              <View style={styles.progressBarContainer}>
                <View
                  style={[
                    styles.progressBarFill,
                    {
                      width: `${(voteCount / (validIds.length || 1)) * 100}%`,
                      backgroundColor: voteCount === validIds.length ? '#4CAF50' : '#FF6B6B'
                    }
                  ]}
                />
              </View>

              {!hasVoted && currentUserCanVote && voteCount > 0 && (
                <Text style={styles.pressureText}>
                  ⏰ {validIds.length - voteCount} {validIds.length - voteCount === 1 ? 'player' : 'players'} waiting for you!
                </Text>
              )}
            </View>

            {currentUserCanVote ? (
              /* User submitted — show voting cards */
              <ScrollView style={styles.phrasesList} showsVerticalScrollIndicator={false}>
                {shuffledSubmissions.length === 1 && (
                  <Text style={styles.headToHeadNote}>Head to head! Pick the winner.</Text>
                )}
                {shuffledSubmissions.map(([userId, phraseText], index) => (
                  <PhraseCard
                    key={userId}
                    number={index + 1}
                    phrase={phraseText}
                    onPress={() => handleVote(userId)}
                    disabled={userId === user?.uid}
                    isOwnPhrase={userId === user?.uid}
                    hasVoted={gameState.votes?.[user?.uid || ''] === userId}
                  />
                ))}
              </ScrollView>
            ) : (
              /* User did not submit — cannot vote this round */
              <View style={styles.noVoteContainer}>
                <Text style={styles.noVoteIcon}>⏱️</Text>
                <Text style={styles.noVoteTitle}>You didn't submit this round</Text>
                <Text style={styles.noVoteSubtitle}>Only players who submitted on time can vote. Watch how others vote!</Text>
              </View>
            )}
          </View>
        );

      case 'results': {
        const winners = gameState.lastWinners || (gameState.lastWinner ? [gameState.lastWinner] : []);
        const winningPhrases = gameState.lastWinningPhrases || (gameState.lastWinningPhrase ? [gameState.lastWinningPhrase] : []);
        const isTie = winners.length > 1;
        const winnerSet = new Set(winners);

        const winnerVotes = winners.length > 0
          ? (gameState.roundVoteCounts?.[winners[0]] ??
             Object.values(gameState.votes || {}).filter(v => v === winners[0]).length)
          : 0;

        // Build ranked non-winner list — winners excluded to avoid duplication
        const nonWinners = Object.entries((gameState as any).validSubmissions || gameState.submissions || {})
          .map(([userId, submission]) => {
            const phraseText = typeof submission === 'object' && submission && 'phrase' in submission
              ? (submission as any).phrase
              : submission as string;
            const votes = gameState.roundVoteCounts?.[userId] ??
              Object.values(gameState.votes || {}).filter(v => v === userId).length;
            const player = room?.players.find(p => p.userId === userId);
            return { userId, phraseText, votes, username: player?.username || 'Unknown', avatarConfig: player?.avatarConfig };
          })
          .filter(s => !winnerSet.has(s.userId))
          .sort((a, b) => b.votes - a.votes);

        return (
          <View style={styles.resultsPhase}>
            {/* Win streak badge */}
            {winStreak >= 2 && winners.includes(user?.uid || '') && (
              <View style={styles.streakBadge}>
                <Text style={styles.streakEmoji}>🔥</Text>
                <Text style={styles.streakText}>{winStreak}x WIN STREAK!</Text>
              </View>
            )}

            {/* ── Winner hero card (or the no-votes state for rounds where
                 nobody voted — the gold card with empty quotes and "0 votes"
                 looked broken) ── */}
            {winners.length === 0 ? (
              <View style={styles.noVoteContainer}>
                <Text style={styles.noVoteIcon}>🤷</Text>
                <Text style={styles.noVoteTitle}>No votes this round</Text>
                <Text style={styles.noVoteSubtitle}>Nobody voted, so nobody wins this one. Next round!</Text>
              </View>
            ) : (
            <LinearGradient
              colors={['#2a1f00', '#3d2d00', '#2a1f00']}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={styles.winnerHeroCard}
            >
              {/* Gold top border accent */}
              <View style={styles.winnerHeroAccentBar} />

              <Text style={styles.winnerHeroLabel}>
                {isTie
                  ? (winners.length === 2 ? "🤝 IT'S A TIE" : `🤝 ${winners.length}-WAY TIE`)
                  : '🏆 ROUND WINNER'}
              </Text>

              {/* Avatar(s) */}
              <View style={styles.winnerHeroAvatarRow}>
                {winners.map((winnerId) => {
                  const winnerPlayer = room?.players.find(p => p.userId === winnerId);
                  const avatarSize = isTie
                    ? (winners.length <= 2 ? 72 : winners.length <= 4 ? 56 : 44)
                    : 96;
                  return (
                    <View key={winnerId} style={styles.winnerHeroAvatarItem}>
                      {winnerPlayer?.avatarConfig ? (
                        <AvatarDisplay config={winnerPlayer.avatarConfig} size={avatarSize} />
                      ) : (
                        <View style={[styles.winnerAvatarFallback, { width: avatarSize, height: avatarSize, borderRadius: avatarSize / 2 }]}>
                          <Text style={[styles.winnerAvatarFallbackText, { fontSize: avatarSize * 0.4 }]}>
                            {(winnerPlayer?.username || '?').charAt(0).toUpperCase()}
                          </Text>
                        </View>
                      )}
                      {isTie && (
                        <Text style={styles.winnerHeroTieName}>{winnerPlayer?.username || 'Unknown'}</Text>
                      )}
                    </View>
                  );
                })}
              </View>

              {/* Single winner name */}
              {!isTie && winners.length > 0 && (
                <Text style={styles.winnerHeroSingleName}>
                  {room?.players.find(p => p.userId === winners[0])?.username || 'Unknown'}
                </Text>
              )}

              {/* Winning phrase(s) */}
              {isTie ? (
                <View style={styles.winnerHeroPhraseBlock}>
                  {winningPhrases.map((phrase, idx) => (
                    <View key={idx} style={[styles.winnerHeroPhraseRow, idx > 0 && styles.winnerHeroPhraseRowBorder]}>
                      <Text style={styles.winnerHeroPhraseAuthor}>
                        {room?.players.find(p => p.userId === winners[idx])?.username || 'Unknown'}
                      </Text>
                      <Text style={styles.winnerHeroPhrase}>"{phrase}"</Text>
                    </View>
                  ))}
                </View>
              ) : (
                <Text style={styles.winnerHeroPhrase}>"{winningPhrases[0]}"</Text>
              )}

              {/* Vote count pill */}
              <View style={styles.winnerHeroVoteChip}>
                <Text style={styles.winnerHeroVoteText}>
                  {winnerVotes} {winnerVotes === 1 ? 'vote' : 'votes'}{isTie ? ' each' : ''}
                </Text>
              </View>

              {/* Star earned badge — server awards a star at STAR_THRESHOLD+ votes */}
              {winnerVotes >= STAR_THRESHOLD && !winners.every(w => w.startsWith('bot_')) && (
                <View style={styles.winnerHeroStarBadge}>
                  <Text style={styles.winnerHeroStarText}>⭐ STARRED — saved to the gallery</Text>
                </View>
              )}
            </LinearGradient>
            )}

            {/* ── Non-winner ranked list ── */}
            {nonWinners.length > 0 && (
              <>
                <View style={styles.rankingDivider}>
                  <View style={styles.rankingDividerLine} />
                  <Text style={styles.rankingDividerLabel}>OTHER PLAYERS</Text>
                  <View style={styles.rankingDividerLine} />
                </View>

                <ScrollView style={styles.rankingList} showsVerticalScrollIndicator={false}>
                  {nonWinners.map(({ userId, phraseText, votes, username }, index) => (
                    <View key={userId} style={styles.rankingRow}>
                      <Text style={styles.rankingPos}>#{index + 2}</Text>
                      <View style={styles.rankingContent}>
                        <Text style={styles.rankingPhrase}>"{phraseText}"</Text>
                        <Text style={styles.rankingAuthor}>by {username}</Text>
                      </View>
                      <View style={styles.rankingVotePill}>
                        <Text style={styles.rankingVoteText}>{votes}</Text>
                      </View>
                    </View>
                  ))}
                </ScrollView>
              </>
            )}
          </View>
        );
      }

      default:
        return (
          <View style={styles.loadingPhase}>
            <Text style={styles.loadingEmoji}>⏳</Text>
            <Text style={styles.loadingText}>Get Ready...</Text>
            <Text style={styles.loadingSubtext}>Next round is starting</Text>
          </View>
        );
    }
  };

  if (loading) {
    return <Loading />;
  }

  if (!room) {
    return (
      <View style={styles.container}>
        <Text style={styles.errorText}>Room not found</Text>
      </View>
    );
  }

  return (
    <SafeAreaView style={[styles.container, WEB_CLIP_STYLE]} edges={['bottom', 'left', 'right']}>
      {/* Header */}
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Text style={styles.roomName}>{room.name}</Text>
          <Text style={styles.roomCode}>Room ID: {room.roomCode}</Text>
        </View>
        
        {gameState && settings.gameplay.showTimer && (
          <View style={styles.timerContainer}>
            <Timer
              timeRemaining={gameState.timeRemaining}
              phase={gameState.phase}
              phaseDuration={gameState.phaseDuration}
            />
          </View>
        )}
        
        <View style={styles.headerActions}>
          {room.hostId === user?.uid && !room.isRanked && (
            <TouchableOpacity onPress={handleDeleteRoom} style={styles.deleteButton}>
              <Text style={styles.deleteButtonText}>Delete</Text>
            </TouchableOpacity>
          )}
          {!room.isRanked && room.status === 'active' && (
            <TouchableOpacity onPress={handleInvitePlayers} style={styles.inviteHeaderButton}>
              <Text style={styles.inviteHeaderButtonText}>📲 Invite</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity onPress={handleLeaveRoom} style={styles.leaveButton}>
            <Text style={styles.leaveButtonText}>Leave</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* In-game scoreboard - shows during active game */}
      {room.status === 'active' && room.scores && (
        <View style={styles.inGameScoreboard}>
          <View style={styles.scoreboardHeader}>
            <Text style={styles.scoreboardTitle}>SCORES</Text>
            <Text style={styles.scoreboardGoal}>🏆 First to {room.settings?.winningVotes ?? 20} votes wins</Text>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.scoresList}>
            {Object.entries(room.scores)
              // Only people still at the table — a departed player's leftover
              // score row would otherwise show up as "Unknown".
              .filter(([userId]) => room.players.some(p => p.userId === userId))
              .sort(([, a], [, b]) => {
                const scoreA = typeof a === 'object' ? (a.totalVotes || 0) : 0;
                const scoreB = typeof b === 'object' ? (b.totalVotes || 0) : 0;
                return scoreB - scoreA;
              })
              .slice(0, 5)
              .map(([userId, score]) => {
                const player = room.players.find(p => p.userId === userId);
                const displayScore = typeof score === 'object' ? (score.totalVotes || 0) : 0;
                return (
                  <View key={userId} style={styles.scoreItem}>
                    <Text style={styles.playerName}>
                      {player?.username || 'Unknown'}
                    </Text>
                    <Text style={styles.playerScore}>{displayScore} votes</Text>
                  </View>
                );
              })}
          </ScrollView>
        </View>
      )}

      {/* Main content area */}
      <View style={styles.mainContent}>
        {/* Waiting lobby (before game starts) */}
        {!gameState && room.status === 'waiting' && (
          <ScrollView 
            style={{ flex: 1 }}
            contentContainerStyle={styles.lobbyScrollContent}
          >
            {countdownRemaining !== null && countdownRemaining > 0 ? (
              <View style={styles.countdownContainer}>
                <View style={styles.countdownCard}>
                  <Text style={styles.countdownTitle}>🚀 Game Starting In</Text>
                  <Text style={styles.countdownNumber}>{countdownRemaining}</Text>
                  <Text style={styles.countdownSubtitle}>Get ready to play!</Text>
                </View>
              </View>
            ) : countdownRemaining === 0 ? (
              <View style={styles.countdownContainer}>
                <View style={styles.countdownCard}>
                  <Text style={styles.countdownTitle}>🎮 Game Starting...</Text>
                  <Text style={styles.countdownSubtitle}>Get ready to play!</Text>
                </View>
              </View>
            ) : (
              <>
                {/* Prominent Invite Section for Casual Games - Above everything */}
                {!room.isRanked && (
                  <View style={styles.lobbyInviteSection}>
                    <TouchableOpacity 
                      onPress={handleInvitePlayers} 
                      style={styles.lobbyInviteButton}
                      activeOpacity={0.8}
                    >
                      <Text style={styles.lobbyInviteIcon}>📲</Text>
                      <View style={styles.lobbyInviteTextContainer}>
                        <Text style={styles.lobbyInviteTitle}>Invite Friends</Text>
                        <Text style={styles.lobbyInviteSubtitle}>Share this room with others</Text>
                      </View>
                      <Text style={styles.lobbyInviteArrow}>›</Text>
                    </TouchableOpacity>
                  </View>
                )}

                {/* For ranked games: only show player count - no settings UI */}
                {room.isRanked ? (
                  <View style={styles.lobbyTopSection}>
                    <View style={styles.lobbySimpleCard}>
                      <View style={styles.playerCountSection}>
                        <View style={styles.playerCountRow}>
                          <Text style={styles.playerCountBig}>{room.players.length}</Text>
                          <Text style={styles.playerCountDivider}>/</Text>
                          <Text style={styles.playerCountMax}>{room.settings.maxPlayers}</Text>
                        </View>
                        <Text style={styles.playerCountLabel}>Players</Text>
                      </View>
                    </View>
                    {room.settings.autoStart && (
                      <Text style={styles.autoStartHintCentered}>
                        Game starts automatically at {room.settings.countdownTriggerPlayers} players
                      </Text>
                    )}
                  </View>
                ) : (
                  <View style={styles.lobbyTopSection}>
                    <View style={styles.lobbyUnifiedCard}>
                      <View style={styles.playerCountSection}>
                        <View style={styles.playerCountRow}>
                          <Text style={styles.playerCountBig}>{room.players.length}</Text>
                          <Text style={styles.playerCountDivider}>/</Text>
                          <Text style={styles.playerCountMax}>{room.settings.maxPlayers}</Text>
                        </View>
                        <Text style={styles.playerCountLabel}>Players</Text>
                      </View>
                      
                      <View style={styles.lobbyCardDivider} />
                      
                      <View style={styles.lobbyCardContent}>
                        <View style={styles.lobbyBadgesRow}>
                          {room.seasonName && (
                            <View style={styles.compactSeasonBadge}>
                              <Text style={styles.compactBadgeIcon}>📅</Text>
                              <Text style={styles.compactBadgeText}>{room.seasonName}</Text>
                            </View>
                          )}
                        </View>
                      </View>
                    </View>
                  </View>
                )}
            </>
            )}
            
            <View style={styles.lobbyPlayersSection}>
              <Text style={styles.lobbyPlayersTitle}>Players in Lobby</Text>
              <PlayerList players={room.players} currentUserId={user?.uid} />
            </View>
            
            {!room.isRanked && room.hostId === user?.uid && (() => {
              const minPlayers = room.settings?.minPlayers || 3;
              const needed = Math.max(0, minPlayers - room.players.length);
              return (
                <View style={styles.lobbyActionSection}>
                  <TouchableOpacity
                    onPress={needed > 0 ? undefined : handleStartGame}
                    activeOpacity={needed > 0 ? 1 : 0.8}
                    style={[styles.startButton, needed > 0 && styles.startButtonDisabled]}
                    disabled={needed > 0}
                  >
                    <LinearGradient
                      colors={needed > 0 ? [COLORS.textDisabled, COLORS.textMuted] : COLORS.gradientPrimary as any}
                      start={{ x: 0, y: 0 }}
                      end={{ x: 1, y: 0 }}
                      style={styles.startButtonGradient}
                    >
                      <Text style={styles.startButtonText}>START GAME</Text>
                    </LinearGradient>
                  </TouchableOpacity>
                  {needed > 0 && (
                    <Text style={styles.needMorePlayersText}>
                      {needed} more player{needed !== 1 ? 's' : ''} needed to start
                    </Text>
                  )}
                </View>
              );
            })()}

            {!room.isRanked && room.hostId !== user?.uid && (() => {
              const minPlayers = room.settings?.minPlayers || 3;
              const needed = Math.max(0, minPlayers - room.players.length);
              return (
                <View style={styles.lobbyActionSection}>
                  <View style={styles.waitingCard}>
                    <Text style={styles.waitingIcon}>⏳</Text>
                    <Text style={styles.waitingCardText}>
                      {room.isLobby ? 'The next game starts automatically...' : 'Waiting for host to start the game...'}
                    </Text>
                    {needed > 0 && !room.isLobby && (
                      <Text style={styles.waitingCardSubtext}>
                        {needed} more player{needed !== 1 ? 's' : ''} needed to start
                      </Text>
                    )}
                  </View>
                </View>
              );
            })()}
          </ScrollView>
        )}


        {/* Starting game - room active but game state not yet loaded from RTDB */}
        {room.status === 'active' && !gameState && (
          <View style={styles.loadingPhase}>
            <Text style={styles.loadingEmoji}>🎮</Text>
            <Text style={styles.loadingText}>Starting Game...</Text>
            <Text style={styles.loadingSubtext}>Get ready! Your prompt is loading</Text>
            <View style={styles.loadingDotsContainer}>
              <Text style={styles.loadingDots}>●●●</Text>
            </View>
          </View>
        )}

        {/* Active game */}
        {gameState && (
          <View style={{ flex: 1 }} pointerEvents="box-none">
            <View style={{ flex: 1 }} pointerEvents="box-none">
              <ScrollView 
                style={styles.gameContent}
                contentContainerStyle={styles.gameContentContainer}
                keyboardShouldPersistTaps="handled"
                refreshControl={
                  <RefreshControl
                    refreshing={refreshing}
                    onRefresh={async () => {
                      setRefreshing(true);
                      try {
                        // Force reload room data from Firestore
                        const roomRef = doc(firestore, 'rooms', roomId);
                        const roomSnap = await getDoc(roomRef);
                        if (roomSnap.exists()) {
                          const roomData = roomSnap.data();
                          setRoom({ roomId: roomSnap.id, ...roomData } as Room);
                          console.log('🔄 Room data refreshed, players updated');
                        }
                      } catch (error) {
                        console.error('Error refreshing room:', error);
                      } finally {
                        setRefreshing(false);
                      }
                    }}
                    tintColor={COLORS.text}
                    colors={[COLORS.primary]}
                  />
                }
              >
                {renderPhaseContent()}
              </ScrollView>
            </View>
          </View>
        )}

        {/* Game finished */}
        {room.status === 'finished' && !gameState && (
          <View style={styles.finishedContainer}>
            <Text style={styles.finishedTitle}>Game Over!</Text>
            <ScoreBoard
              players={room.players}
              scores={Object.fromEntries(
                Object.entries(room.scores || {}).map(([userId, score]) => [
                  userId,
                  typeof score === 'object' ? score.totalVotes : score
                ])
              )}
            />
            <Button 
              title="Back to Lobby" 
              onPress={handleLeaveRoom}
              size="md"
              style={styles.backButton}
            />
          </View>
        )}
      </View>

      {/* Scoreboard sidebar (during active game) - Hidden on mobile */}

      {/* Final Results Screen — shown after VictoryCelebration */}
      <FinalResultsScreen
        visible={showFinalResults}
        players={finalPlayers}
        currentUserId={user?.uid}
        isHost={room?.hostId === user?.uid}
        onPlayAgain={handlePlayAgain}
        onLeave={handleFinalResultsLeave}
        playAgainLoading={playAgainLoading}
        rewards={gameEndRewards ? {
          coins: gameEndRewards.coins,
          battlePassXP: gameEndRewards.battlePassXP,
          battlePassLevelUp: gameEndRewards.battlePassLevelUp,
          newBattlePassLevel: gameEndRewards.newBattlePassLevel,
        } : null}
        myRatingChange={(() => {
          const updates = (room as any)?.ratingUpdates;
          const mine = user?.uid && updates ? updates[user.uid] : null;
          return mine ? {
            oldRating: mine.oldRating,
            newRating: mine.newRating,
            ratingChange: mine.ratingChange,
          } : null;
        })()}
        nextGameInSeconds={room?.isLobby && lobbyNextRoomId ? 10 : null}
        onNextGame={goToNextLobbyGame}
        rewardsNote={room?.isLobby && !gameEndRewards
          ? 'Coins and XP are earned in lobby games with 2 or more people.'
          : null}
      />

      {/* Star Celebration Animation */}
      {showStarCelebration && starCelebrationData && (
        <StarCelebration
          visible={showStarCelebration}
          username={starCelebrationData.username}
          phrase={starCelebrationData.phrase}
          voteCount={starCelebrationData.voteCount}
          isOwnStar={starCelebrationData.isOwnStar}
          onComplete={() => {
            setShowStarCelebration(false);
            setStarCelebrationData(null);
          }}
          onViewStarred={() => navigation.navigate('StarredPhrases')}
        />
      )}

      {/* Victory Celebration - Game End */}
      {showVictoryCelebration && victoryData && (
        <VictoryCelebration
          visible={showVictoryCelebration}
          winners={victoryData}
          onComplete={() => {
            setShowVictoryCelebration(false);
            setVictoryData(null);
            // Show the full final results screen (all players, quips, Play Again)
            setShowFinalResults(true);
          }}
        />
      )}
    </SafeAreaView>
  );
};

const createStyles = (COLORS: any, SPACING: any) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.xs,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
    minHeight: 48,
  },
  headerLeft: {
    flex: 1,
    marginRight: 8,
  },
  roomName: {
    fontSize: 15,
    fontWeight: 'bold',
    color: COLORS.text,
  },
  roomCode: {
    fontSize: 10,
    color: COLORS.textSecondary,
    marginTop: 2,
  },
  timerContainer: {
    marginRight: 12,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inviteButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: COLORS.primary,
    borderRadius: 6,
  },
  inviteButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 12,
  },
  deleteButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: '#DC2626',
    borderRadius: 6,
  },
  deleteButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 12,
  },
  inviteHeaderButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: COLORS.primary,
    borderRadius: 6,
  },
  inviteHeaderButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 12,
  },
  leaveButton: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: COLORS.error,
    borderRadius: 6,
  },
  leaveButtonText: {
    color: '#FFFFFF',
    fontWeight: '600',
    fontSize: 12,
  },
  mainContent: {
    flex: 1,
  },
  sidebar: {
    display: 'none', // Hidden on mobile - causes layout issues
  },
  inGameScoreboard: {
    backgroundColor: COLORS.surface,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  scoreboardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  scoreboardTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: COLORS.textSecondary,
    letterSpacing: 1,
  },
  scoreboardGoal: {
    fontSize: 11,
    fontWeight: '600',
    color: COLORS.textSecondary,
  },
  scoresList: {
    flexDirection: 'row',
  },
  scoreItem: {
    backgroundColor: COLORS.background,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginRight: 8,
    alignItems: 'center',
  },
  playerName: {
    fontSize: 12,
    fontWeight: '600',
    color: COLORS.text,
    marginBottom: 2,
  },
  playerScore: {
    fontSize: 16,
    fontWeight: '700',
    color: COLORS.primary,
  },
  lobbyScrollContent: {
    flexGrow: 1,
    paddingHorizontal: SPACING.lg + tabletHorizontalPadding,
    paddingTop: SPACING.md,
    paddingBottom: SPACING.lg,
  },
  lobbyTopSection: {
    marginBottom: SPACING.xl,
  },
  lobbyUnifiedCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: SPACING.lg,
    borderWidth: 2,
    borderColor: COLORS.primary,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 4,
    overflow: 'hidden',
  },
  lobbySimpleCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: SPACING.lg,
    borderWidth: 2,
    borderColor: COLORS.primary,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 4,
    alignItems: 'center',
  },
  autoStartHintCentered: {
    fontSize: 13,
    color: COLORS.textSecondary,
    textAlign: 'center',
    marginTop: SPACING.md,
    fontStyle: 'italic',
  },
  playerCountSection: {
    alignItems: 'center',
    paddingRight: SPACING.md,
  },
  playerCountRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
  },
  playerCountBig: {
    fontSize: 36,
    fontWeight: 'bold',
    color: COLORS.primary,
    lineHeight: 36,
  },
  playerCountDivider: {
    fontSize: 28,
    fontWeight: '300',
    color: COLORS.textSecondary,
    marginHorizontal: 2,
  },
  playerCountMax: {
    fontSize: 28,
    fontWeight: '600',
    color: COLORS.textSecondary,
  },
  playerCountLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: COLORS.textSecondary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: SPACING.xs,
  },
  lobbyCardDivider: {
    width: 1,
    height: 60,
    backgroundColor: COLORS.border,
    marginRight: SPACING.lg,
  },
  lobbyCardContent: {
    flex: 1,
    justifyContent: 'center',
  },
  lobbyBadgesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: SPACING.xs,
    marginBottom: SPACING.xs,
  },
  compactRankedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.gold || '#FFD700',
    paddingHorizontal: SPACING.sm,
    paddingVertical: 4,
    borderRadius: 12,
  },
  compactSeasonBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.background,
    paddingHorizontal: SPACING.sm,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
    flexShrink: 1,
  },
  compactBadgeIcon: {
    fontSize: 12,
    marginRight: 4,
  },
  compactBadgeText: {
    fontSize: 11,
    fontWeight: 'bold',
    color: COLORS.text,
    flexShrink: 1,
  },
  autoStartHint: {
    fontSize: 11,
    color: COLORS.textSecondary,
    fontStyle: 'italic',
  },
  lobbyPlayersSection: {
    flex: 1,
  },
  lobbyPlayersTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: COLORS.text,
    marginBottom: SPACING.lg,
    letterSpacing: 0.5,
  },
  lobbyActionSection: {
    marginTop: SPACING.md,
  },
  lobbyInviteSection: {
    marginTop: SPACING.md,
    marginBottom: SPACING.md,
  },
  lobbyInviteButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.primary,
    borderRadius: 12,
    padding: SPACING.md,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 6,
  },
  lobbyInviteIcon: {
    fontSize: 32,
    marginRight: SPACING.md,
  },
  lobbyInviteTextContainer: {
    flex: 1,
  },
  lobbyInviteTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#FFFFFF',
    marginBottom: 2,
  },
  lobbyInviteSubtitle: {
    fontSize: 13,
    color: 'rgba(255, 255, 255, 0.85)',
  },
  lobbyInviteArrow: {
    fontSize: 32,
    color: '#FFFFFF',
    fontWeight: '300',
  },
  countdownContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  countdownCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 20,
    padding: SPACING.xl * 2,
    alignItems: 'center',
    borderWidth: 2,
    borderColor: COLORS.primary,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 12,
    elevation: 8,
  },
  countdownTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: COLORS.text,
    marginBottom: SPACING.lg,
    textAlign: 'center',
  },
  countdownNumber: {
    fontSize: 96,
    fontWeight: 'bold',
    color: COLORS.primary,
    marginVertical: SPACING.lg,
    textShadowColor: COLORS.primary,
    textShadowOffset: { width: 0, height: 0 },
    textShadowRadius: 20,
  },
  countdownSubtitle: {
    fontSize: 18,
    color: COLORS.textSecondary,
    fontWeight: '600',
    textAlign: 'center',
  },
  waitingCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    padding: SPACING.xl,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  waitingIcon: {
    fontSize: 48,
    marginBottom: SPACING.md,
  },
  waitingCardText: {
    fontSize: 16,
    color: COLORS.textSecondary,
    textAlign: 'center',
    fontWeight: '500',
  },
  waitingCardSubtext: {
    fontSize: 13,
    color: COLORS.primary,
    textAlign: 'center',
    fontWeight: '600',
    marginTop: 8,
  },
  gameContent: {
    flex: 1,
  },
  gameContentContainer: {
    padding: 12,
  },
  loadingPhase: {
    minHeight: 400,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  loadingEmoji: {
    fontSize: 80,
    marginBottom: 20,
  },
  loadingText: {
    fontSize: 24,
    fontWeight: 'bold',
    color: COLORS.primary,
    marginBottom: 8,
    textAlign: 'center',
  },
  loadingSubtext: {
    fontSize: 16,
    color: COLORS.textSecondary,
    textAlign: 'center',
  },
  loadingDotsContainer: {
    marginTop: 16,
  },
  loadingDots: {
    fontSize: 24,
    color: COLORS.primary,
    textAlign: 'center',
    letterSpacing: 4,
  },
  promptPhase: {
    minHeight: 400,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  phaseTitle: {
    fontSize: 28,
    fontWeight: 'bold',
    color: COLORS.primary,
    textAlign: 'center',
    letterSpacing: 1,
    textTransform: 'uppercase',
  },
  promptText: {
    fontSize: 20,
    fontWeight: '600',
    color: COLORS.text,
    textAlign: 'center',
    marginBottom: 12,
  },
  roundNumber: {
    fontSize: 18,
    color: COLORS.textSecondary,
  },
  submissionPhase: {
    flex: 1,
  },
  submissionScrollView: {
    flex: 1,
  },
  submissionScrollContent: {
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 20,
  },
  androidButtonContainer: {
    marginTop: 20,
    marginBottom: 20,
  },
  inputAccessoryContainer: {
    paddingHorizontal: 20,
    paddingVertical: 12,
    backgroundColor: COLORS.background,
    borderTopWidth: 2,
    borderTopColor: COLORS.primary,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -2 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 8,
  },
  promptContainer: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 20,
    marginBottom: 24,
    borderWidth: 2,
    borderColor: COLORS.primary,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 4,
  },
  promptLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.primary,
    letterSpacing: 1.5,
    marginBottom: 8,
  },
  submissionInfo: {
    marginVertical: 16,
    alignItems: 'center',
  },
  infoText: {
    fontSize: 14,
    color: COLORS.textSecondary,
  },
  typingText: {
    fontSize: 12,
    color: COLORS.primary,
    fontStyle: 'italic',
    marginTop: 4,
  },
  inputContainer: {
    marginTop: 16,
    paddingHorizontal: 4,
  },
  phraseInput: {
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    padding: 12,
    fontSize: 15,
    color: COLORS.text,
    minHeight: 80,
    textAlignVertical: 'top',
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  charCount: {
    textAlign: 'right',
    color: COLORS.textSecondary,
    fontSize: 11,
    marginTop: 4,
    marginBottom: 12,
  },
  waitingContainer: {
    alignItems: 'center',
    marginTop: 32,
  },
  waitingText: {
    fontSize: 16,
    fontWeight: '600',
    color: COLORS.success,
    marginBottom: 8,
    textAlign: 'center',
  },
  waitingSubtext: {
    fontSize: 16,
    color: COLORS.textSecondary,
    marginBottom: 24,
  },
  submittedPhrasePreview: {
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    padding: 16,
    marginTop: 8,
    borderWidth: 1,
    borderColor: COLORS.border,
    maxWidth: '90%',
  },
  previewLabel: {
    fontSize: 12,
    color: COLORS.textSecondary,
    marginBottom: 6,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  previewText: {
    fontSize: 15,
    color: COLORS.text,
    fontStyle: 'italic',
    lineHeight: 22,
  },
  waitingPhase: {
    minHeight: 400,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  votingPhase: {
    flex: 1,
    paddingTop: 16,
  },
  votingHeader: {
    alignItems: 'center',
    marginBottom: 16,
    paddingHorizontal: 16,
  },
  voteProgressHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  noVoteContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 40,
  },
  noVoteIcon: {
    fontSize: 52,
    marginBottom: 16,
  },
  noVoteTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: COLORS.text,
    textAlign: 'center',
    marginBottom: 10,
  },
  noVoteSubtitle: {
    fontSize: 14,
    color: COLORS.textSecondary,
    textAlign: 'center',
    lineHeight: 20,
  },
  pressureText: {
    fontSize: 13,
    color: '#FF6B6B',
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 8,
    fontStyle: 'italic',
  },
  headToHeadNote: {
    fontSize: 13,
    color: COLORS.textSecondary,
    textAlign: 'center',
    marginBottom: 8,
    fontStyle: 'italic',
  },
  promptReminderContainer: {
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    padding: 16,
    marginTop: 16,
    borderWidth: 1,
    borderColor: COLORS.border,
    width: '100%',
  },
  promptReminderLabel: {
    fontSize: 11,
    fontWeight: '700',
    color: COLORS.textSecondary,
    letterSpacing: 1,
    marginBottom: 6,
  },
  promptReminderText: {
    fontSize: 16,
    fontWeight: '600',
    color: COLORS.text,
    lineHeight: 22,
  },
  voteInfo: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 12,
    marginBottom: 16,
    backgroundColor: COLORS.surface,
    borderRadius: 12,
    marginHorizontal: 20,
  },
  voteProgress: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
  },
  voteProgressText: {
    fontSize: 22,
    fontWeight: 'bold',
    color: COLORS.primary,
  },
  voteProgressLabel: {
    fontSize: 14,
    color: COLORS.textSecondary,
    fontWeight: '500',
  },
  votedBadge: {
    backgroundColor: COLORS.success,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
  },
  votedText: {
    fontSize: 12,
    color: '#FFFFFF',
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  phrasesList: {
    flex: 1,
    paddingHorizontal: 16,
  },
  resultsPhase: {
    paddingVertical: 16,
    alignItems: 'center',
  },
  streakBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FF6B6B',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    marginBottom: 12,
    shadowColor: '#FF6B6B',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 6,
  },
  streakEmoji: {
    fontSize: 20,
    marginRight: 8,
  },
  streakText: {
    fontSize: 14,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: 1,
  },
  // ── Results phase: winner hero card ──────────────────────────────────────
  winnerHeroCard: {
    width: '100%',
    borderRadius: 16,
    overflow: 'hidden',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingBottom: 20,
    borderWidth: 1.5,
    borderColor: '#7a5c00',
    shadowColor: '#FFD700',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 12,
    elevation: 6,
  },
  winnerHeroAccentBar: {
    width: '100%',
    height: 4,
    backgroundColor: '#FFD700',
    marginBottom: 14,
  },
  winnerHeroLabel: {
    fontSize: 11,
    fontWeight: '800',
    color: '#FFD700',
    letterSpacing: 2,
    textTransform: 'uppercase',
    marginBottom: 14,
  },
  winnerHeroAvatarRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'flex-start',
    flexWrap: 'wrap',
    gap: 16,
    marginBottom: 12,
  },
  winnerHeroAvatarItem: {
    alignItems: 'center',
    gap: 6,
  },
  winnerHeroTieName: {
    fontSize: 12,
    fontWeight: '700',
    color: '#FFD700',
    textAlign: 'center',
    maxWidth: 80,
  },
  winnerHeroSingleName: {
    fontSize: 22,
    fontWeight: '800',
    color: '#FFD700',
    textAlign: 'center',
    marginBottom: 12,
    letterSpacing: 0.5,
  },
  winnerHeroPhraseBlock: {
    width: '100%',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#7a5c00',
    overflow: 'hidden',
    marginBottom: 14,
  },
  winnerHeroPhraseRow: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  winnerHeroPhraseRowBorder: {
    borderTopWidth: 1,
    borderTopColor: '#7a5c00',
  },
  winnerHeroPhraseAuthor: {
    fontSize: 10,
    fontWeight: '700',
    color: '#FFD700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 3,
  },
  winnerHeroPhrase: {
    fontSize: 16,
    fontWeight: '600',
    color: '#fff8e1',
    textAlign: 'center',
    lineHeight: 22,
    fontStyle: 'italic',
    marginBottom: 14,
  },
  winnerHeroVoteChip: {
    backgroundColor: 'rgba(255, 215, 0, 0.2)',
    borderWidth: 1,
    borderColor: '#FFD700',
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 5,
  },
  winnerHeroVoteText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#FFD700',
    letterSpacing: 0.3,
  },
  winnerHeroStarBadge: {
    marginTop: 10,
    backgroundColor: '#FFD700',
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  winnerHeroStarText: {
    fontSize: 12,
    fontWeight: '800',
    color: '#000000',
    letterSpacing: 0.3,
  },
  // ── Results phase: non-winner ranking list ────────────────────────────────
  rankingDivider: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    marginVertical: 16,
    gap: 10,
  },
  rankingDividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: COLORS.border,
  },
  rankingDividerLabel: {
    fontSize: 10,
    fontWeight: '700',
    color: COLORS.textSecondary,
    letterSpacing: 1.5,
    textTransform: 'uppercase',
  },
  rankingList: {
    flex: 1,
    width: '100%',
  },
  rankingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.surface,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 8,
    gap: 10,
  },
  rankingPos: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.textSecondary,
    width: 28,
    textAlign: 'center',
  },
  rankingContent: {
    flex: 1,
  },
  rankingPhrase: {
    fontSize: 14,
    fontWeight: '500',
    color: COLORS.text,
    lineHeight: 19,
    fontStyle: 'italic',
  },
  rankingAuthor: {
    fontSize: 11,
    color: COLORS.textSecondary,
    marginTop: 3,
  },
  rankingVotePill: {
    minWidth: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: COLORS.primary + '20',
    borderWidth: 1,
    borderColor: COLORS.primary + '50',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  rankingVoteText: {
    fontSize: 13,
    fontWeight: '700',
    color: COLORS.primary,
  },
  // ── Kept for compatibility ────────────────────────────────────────────────
  winnerAvatarFallback: {
    backgroundColor: 'rgba(255, 215, 0, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  winnerAvatarFallbackText: {
    fontWeight: '700',
    color: '#FFD700',
  },
  // Single winner (legacy — kept for compat)
  winnerTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: COLORS.gold || '#FFD700',
    letterSpacing: 2,
    textTransform: 'uppercase',
    marginBottom: 16,
  },
  winnerCard: {
    backgroundColor: COLORS.gold || '#FFD700',
    borderRadius: 14,
    paddingHorizontal: 20,
    paddingVertical: 14,
    width: '100%',
    marginTop: 4,
    alignItems: 'center',
    shadowColor: COLORS.gold || '#FFD700',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 4,
  },
  winningPhrase: {
    fontSize: 17,
    fontWeight: '700',
    color: '#1a1a1a',
    textAlign: 'center',
    lineHeight: 24,
  },
  winnerCardFooter: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
  },
  winnerCardVotes: {
    fontSize: 13,
    fontWeight: '600',
    color: '#1a1a1a',
    opacity: 0.7,
  },
  // Tie
  tieTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 16,
  },
  tieTitleEmoji: {
    fontSize: 22,
  },
  tieTitleText: {
    fontSize: 20,
    fontWeight: '800',
    color: COLORS.text,
    letterSpacing: 1,
  },
  tieCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 14,
    width: '100%',
    marginTop: 4,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: COLORS.border,
  },
  tieCardVotes: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.primary,
    textAlign: 'center',
    paddingVertical: 8,
    backgroundColor: COLORS.primary + '14',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  tieCardRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  tieCardRowBorder: {
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  tieCardAuthor: {
    fontSize: 11,
    fontWeight: '700',
    color: COLORS.primary,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  tieCardPhrase: {
    fontSize: 15,
    fontWeight: '500',
    color: COLORS.text,
    lineHeight: 22,
  },
  // Shared avatar styles
  allPhrasesList: {
    flex: 1,
    marginTop: 16,
  },
  resultCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 8,
    padding: 12,
    marginBottom: 8,
  },
  starredResultCard: {
    backgroundColor: 'rgba(255, 215, 0, 0.1)',
    borderColor: '#FFD700',
    borderWidth: 2,
  },
  resultPhrase: {
    fontSize: 14,
    color: COLORS.text,
    marginBottom: 6,
  },
  resultAuthor: {
    fontSize: 12,
    color: COLORS.textSecondary,
    marginBottom: 4,
  },
  resultVotesContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  resultVotes: {
    fontSize: 13,
    color: COLORS.primary,
    fontWeight: '600',
  },
  starBadge: {
    backgroundColor: '#FFD700',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
  },
  starBadgeText: {
    fontSize: 10,
    fontWeight: 'bold',
    color: '#000000',
  },
  submitButton: {
    height: 56,
    borderRadius: 16,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 6,
  },
  finishedContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  finishedTitle: {
    fontSize: 24,
    fontWeight: 'bold',
    color: COLORS.primary,
    marginBottom: 20,
    textAlign: 'center',
  },
  startButton: {
    marginTop: 16,
    alignSelf: 'center',
    width: '80%',
    borderRadius: 16,
    overflow: 'hidden',
    height: 56,
  },
  startButtonDisabled: {
    opacity: 0.5,
  },
  startButtonGradient: {
    flex: 1,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  startButtonText: {
    color: COLORS.text,
    fontSize: 18,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  needMorePlayersText: {
    fontSize: 13,
    color: COLORS.primary,
    textAlign: 'center',
    fontWeight: '600',
    marginTop: 10,
  },
  backButton: {
    height: 48,
    marginTop: 16,
    alignSelf: 'center',
    width: '80%',
  },
  errorText: {
    fontSize: 16,
    color: COLORS.error,
    textAlign: 'center',
    marginTop: 24,
  },
  // Prompt phase styles
  phaseTitleContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    marginBottom: 20,
  },
  roundBadge: {
    fontSize: 14,
    fontWeight: '700',
    color: COLORS.primary,
    backgroundColor: `${COLORS.primary}20`,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    overflow: 'hidden',
  },
  promptDisplayContainer: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 24,
    marginBottom: 20,
    borderWidth: 2,
    borderColor: COLORS.primary,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 4,
    width: '100%',
  },
  promptDisplayLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: COLORS.primary,
    letterSpacing: 1.5,
    marginBottom: 8,
    textAlign: 'center',
  },
  promptDisplayText: {
    fontSize: 22,
    fontWeight: '600',
    color: COLORS.text,
    textAlign: 'center',
    lineHeight: 30,
  },
  phaseSubtitle: {
    fontSize: 16,
    color: COLORS.textSecondary,
    textAlign: 'center',
    fontWeight: '500',
    marginTop: 8,
  },
  // Submission phase - progress & typing
  progressIndicator: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
  },
  progressText: {
    fontSize: 22,
    fontWeight: 'bold',
    color: COLORS.primary,
  },
  progressLabel: {
    fontSize: 14,
    color: COLORS.textSecondary,
    fontWeight: '500',
  },
  typingIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 6,
  },
  typingDot: {
    fontSize: 8,
    color: COLORS.primary,
  },
  // Submission input wrapper & char count
  inputWrapper: {
    position: 'relative',
  },
  charCountContainer: {
    alignItems: 'flex-end',
    marginTop: 4,
    marginBottom: 12,
  },
  charCountWarning: {
    color: '#F59E0B',
  },
  charCountMax: {
    color: COLORS.error,
    fontWeight: '700',
  },
  // Submitted badge (shown above input after first submission)
  submittedBadge: {
    backgroundColor: '#1a7a3a',
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginBottom: 10,
    alignSelf: 'stretch',
    alignItems: 'center',
  },
  submittedBadgeText: {
    color: '#a3f0b5',
    fontSize: 13,
    fontWeight: '600',
  },
  // Submission success state
  successIcon: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: COLORS.success,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  successEmoji: {
    fontSize: 32,
    color: '#FFFFFF',
    fontWeight: 'bold',
  },
  // Compact styles for keyboard-friendly submission phase
  promptContainerCompact: {
    backgroundColor: COLORS.surface,
    borderRadius: 8,
    padding: 12,
    marginHorizontal: 20,
    marginTop: 12,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  promptLabelCompact: {
    fontSize: 10,
    fontWeight: '700',
    color: COLORS.primary,
    letterSpacing: 1,
    marginBottom: 4,
  },
  promptTextCompact: {
    fontSize: 14,
    fontWeight: '600',
    color: COLORS.text,
    lineHeight: 20,
  },
  submissionInfoCompact: {
    marginBottom: 12,
  },
  progressHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  progressBarContainer: {
    height: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: 3,
    overflow: 'hidden',
    marginBottom: 8,
  },
  progressBarFill: {
    height: '100%',
    borderRadius: 3,
  },
  submittedPlayersRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 4,
  },
  submittedLabel: {
    fontSize: 11,
    color: COLORS.textSecondary,
    marginRight: 8,
  },
  miniAvatarsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  miniAvatarContainer: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: COLORS.primary,
    overflow: 'hidden',
  },
  moreCount: {
    fontSize: 11,
    color: COLORS.textSecondary,
    marginLeft: 4,
  },
  progressTextCompact: {
    fontSize: 12,
    color: COLORS.textSecondary,
    fontWeight: '500',
  },
  typingTextCompact: {
    fontSize: 11,
    color: COLORS.primary,
    fontStyle: 'italic',
  },
});

export default GameRoomScreen;









