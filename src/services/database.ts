import {
  collection,
  doc,
  getDoc,
  getDocs,
  addDoc,
  updateDoc,
  runTransaction,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  QueryConstraint,
  DocumentData,
  Timestamp,
  increment
} from 'firebase/firestore';
import { firestore, realtimeDb, functions } from './firebase';
import { ref, remove } from 'firebase/database';
import { httpsCallable } from 'firebase/functions';
import { Room, RoomSettings, Player, Prompt } from '../types';
import { generateRoomCode } from '../utils/helpers';
import { WINNING_VOTES, JOIN_LOCK_THRESHOLD } from '../utils/constants';
import { avatarService } from './avatarService';
import { analytics } from './analytics';

// ==================== ROOM OPERATIONS ====================

/**
 * Check if user is already in an active ranked game
 */
const isUserInActiveRankedGame = async (userId: string): Promise<boolean> => {
  try {
    const q = query(
      collection(firestore, 'rooms'),
      where('status', 'in', ['waiting', 'active']),
      where('isRanked', '==', true)
    );
    
    const snapshot = await getDocs(q);
    
    // Check if user is in any of these ranked rooms
    for (const doc of snapshot.docs) {
      const roomData = doc.data();
      const players = roomData.players || [];
      if (players.some((p: Player) => p.userId === userId)) {
        console.log(`🚫 User ${userId} is already in active ranked game: ${doc.id}`);
        return true;
      }
    }
    
    return false;
  } catch (error) {
    console.error('Error checking user ranked game status:', error);
    return false;
  }
};

/**
 * Get user's active RANKED game room (if any)
 * Returns the ranked room where the user is currently a player
 * Casual games are ignored - users can be in casual and ranked simultaneously
 */
export const getUserActiveRoom = async (userId: string): Promise<Room | null> => {
  try {
    const q = query(
      collection(firestore, 'rooms'),
      where('status', 'in', ['waiting', 'active']),
      where('isRanked', '==', true)
    );
    
    const snapshot = await getDocs(q);
    
    // Find the first ranked room where user is a player
    for (const doc of snapshot.docs) {
      const roomData = doc.data();
      const players = roomData.players || [];
      if (players.some((p: Player) => p.userId === userId)) {
        return { roomId: doc.id, ...roomData } as Room;
      }
    }
    
    return null;
  } catch (error) {
    console.error('Error getting user active ranked room:', error);
    return null;
  }
};

/**
 * Get user's active CASUAL game room (if any)
 * Returns the casual room where the user is currently a player
 */
export const getUserActiveCasualRoom = async (userId: string): Promise<Room | null> => {
  try {
    const q = query(
      collection(firestore, 'rooms'),
      where('status', 'in', ['waiting', 'active']),
      where('isRanked', '==', false)
    );
    
    const snapshot = await getDocs(q);
    
    // Find the first casual room where user is a player
    for (const doc of snapshot.docs) {
      const roomData = doc.data();
      const players = roomData.players || [];
      if (players.some((p: Player) => p.userId === userId)) {
        return { roomId: doc.id, ...roomData } as Room;
      }
    }
    
    return null;
  } catch (error) {
    console.error('Error getting user active casual room:', error);
    return null;
  }
};

/**
 * Create a new game room
 */
export const createRoom = async (
  hostId: string,
  hostUsername: string,
  roomName: string,
  settings: Partial<RoomSettings> = {},
  isRanked: boolean = false,
  groupId?: string,
  groupName?: string
): Promise<string> => {
  const defaultSettings: RoomSettings = {
    maxPlayers: 12,
    minPlayers: 3, // Both casual and ranked require 3 players
    submissionTime: 20,
    votingTime: 20,
    winningVotes: WINNING_VOTES, // FIXED at 20 - not adjustable
    joinLockVoteThreshold: JOIN_LOCK_THRESHOLD, // FIXED at 8
    promptPacks: ['default'],
    isPrivate: false,
    profanityFilter: 'medium',
    spectatorChatEnabled: true,
    allowJoinMidGame: false,
    autoStart: false,
    countdownTriggerPlayers: 0,
    ...settings
  };

  // Load host's avatar config
  const hostAvatar = await avatarService.getUserAvatar(hostId);
  console.log('🏠 Creating room - loading host avatar:', { hostId, hostUsername, hasAvatar: !!hostAvatar, config: hostAvatar?.config });

  const roomCode = generateRoomCode();
  const roomData = {
    roomCode,
    name: roomName,
    hostId,
    status: 'waiting' as const,
    settings: defaultSettings,
    players: [{
      userId: hostId,
      username: hostUsername,
      isReady: false,
      isConnected: true,
      joinedAt: new Date().toISOString(),
      avatar: null,
      avatarConfig: hostAvatar?.config || undefined, // Include host's avatar configuration
    }],
    spectators: [],
    currentRound: 0,
    currentPrompt: null,
    scores: { [hostId]: { totalVotes: 0, roundWins: 0, stars: 0, phrases: [] } },
    gameState: 'lobby' as const,
    createdAt: Timestamp.now(),
    startedAt: null,
    isRanked: isRanked, // Use the parameter instead of hardcoding false
    ...(groupId ? { groupId, groupName: groupName || '' } : {}),
  };

  console.log('✨ Room created with host avatar:', { roomName, hasHostAvatarConfig: !!roomData.players[0].avatarConfig });

  const docRef = await addDoc(collection(firestore, 'rooms'), roomData);
  analytics.logEvent('create_room', {
    is_ranked: isRanked,
    is_private: defaultSettings.isPrivate,
    max_players: defaultSettings.maxPlayers,
    is_group_room: !!groupId,
  });
  return docRef.id;
};

/**
 * Get a room by ID
 */
export const getRoom = async (roomId: string): Promise<Room | null> => {
  const roomDoc = await getDoc(doc(firestore, 'rooms', roomId));
  if (!roomDoc.exists()) return null;
  
  return {
    roomId: roomDoc.id,
    ...roomDoc.data()
  } as Room;
};

/**
 * Get all active rooms (waiting or in progress)
 */
export const getActiveRooms = async (filters: {
  status?: 'waiting' | 'active';
  isPrivate?: boolean;
  maxResults?: number;
} = {}): Promise<Room[]> => {
  const constraints: QueryConstraint[] = [];
  
  if (filters.status) {
    constraints.push(where('status', '==', filters.status));
  } else {
    constraints.push(where('status', 'in', ['waiting', 'active']));
  }
  
  if (filters.isPrivate !== undefined) {
    constraints.push(where('settings.isPrivate', '==', filters.isPrivate));
  }
  
  // Filter out ranked rooms (only show casual rooms)
  constraints.push(where('isRanked', '==', false));
  
  constraints.push(orderBy('createdAt', 'desc'));
  
  if (filters.maxResults) {
    constraints.push(limit(filters.maxResults));
  }

  const q = query(collection(firestore, 'rooms'), ...constraints);
  const snapshot = await getDocs(q);
  
  return snapshot.docs.map(doc => ({
    roomId: doc.id,
    ...doc.data()
  } as Room));
};

/**
 * Real-time subscription to casual (non-ranked, non-private) active rooms.
 * Fires immediately with current data, then again on any change.
 * Returns an unsubscribe function — call it when the component unmounts or loses focus.
 */
export const subscribeToActiveRooms = (
  filters: { isPrivate?: boolean; maxResults?: number } = {},
  callback: (rooms: Room[]) => void
): (() => void) => {
  const constraints: QueryConstraint[] = [];

  constraints.push(where('status', 'in', ['waiting', 'active']));

  if (filters.isPrivate !== undefined) {
    constraints.push(where('settings.isPrivate', '==', filters.isPrivate));
  }

  constraints.push(where('isRanked', '==', false));
  constraints.push(orderBy('createdAt', 'desc'));

  if (filters.maxResults) {
    constraints.push(limit(filters.maxResults));
  }

  const q = query(collection(firestore, 'rooms'), ...constraints);
  return onSnapshot(q, (snapshot) => {
    const rooms = snapshot.docs.map(docSnap => ({
      roomId: docSnap.id,
      ...docSnap.data()
    } as Room));
    // The Casual Lobby is shown as its own pinned card, not in this list
    callback(rooms.filter(r => !r.isLobby));
  });
};

/**
 * Find a room by its 6-digit room code
 */
export const getRoomByCode = async (roomCode: string): Promise<Room | null> => {
  console.log('🔍 Looking up room by code:', roomCode);
  
  // Query for room with matching roomCode, regardless of privacy or ranked status
  const q = query(
    collection(firestore, 'rooms'),
    where('roomCode', '==', roomCode),
    where('status', 'in', ['waiting', 'active']),
    limit(1)
  );
  
  const snapshot = await getDocs(q);
  
  if (snapshot.empty) {
    console.log('❌ No room found with code:', roomCode);
    return null;
  }
  
  const doc = snapshot.docs[0];
  const room = {
    roomId: doc.id,
    ...doc.data()
  } as Room;
  
  console.log('✅ Found room:', { roomCode: room.roomCode, name: room.name, roomId: room.roomId });
  return room;
};

/**
 * Join a room as a player
 */
export const joinRoom = async (
  roomId: string,
  userId: string,
  username: string
): Promise<void> => {
  console.log('🚪 Joining room:', { roomId, userId, username });

  const roomRef = doc(firestore, 'rooms', roomId);

  // Pre-reads that cannot run inside the transaction (query / other service).
  const preDoc = await getDoc(roomRef);
  if (!preDoc.exists()) {
    throw new Error('Room not found. Please check the room code and try again.');
  }

  // Prevent joining multiple ranked games simultaneously
  if (preDoc.data().isRanked) {
    const alreadyInRankedGame = await isUserInActiveRankedGame(userId);
    if (alreadyInRankedGame) {
      const err: any = new Error('You are already in an active ranked game. Please finish or leave that game before joining another ranked game.');
      err.code = 'ALREADY_IN_RANKED';
      throw err;
    }
  }

  // Load user's avatar config + rating before the transaction (the rating is
  // stamped on the player object so room-average ELO covers all players)
  const userAvatar = await avatarService.getUserAvatar(userId);
  let userRating: number | null = null;
  try {
    const userDoc = await getDoc(doc(firestore, 'users', userId));
    if (userDoc.exists()) {
      const u = userDoc.data();
      userRating = u.rankedRating || u.rating || null;
    }
  } catch (_) { /* rating is optional */ }

  // Transactional join: the old read-modify-write of the players array meant
  // two players joining at the same moment silently dropped one of them.
  let joinedPlayerCount = 0;
  let joinedRanked = false;
  let joinedGroupRoom = false;

  await runTransaction(firestore, async (tx) => {
  const snap = await tx.get(roomRef);
  if (!snap.exists()) {
    throw new Error('Room not found. Please check the room code and try again.');
  }

  const roomData = snap.data();
  const players = roomData.players || [];
  const scores = roomData.scores || {};

  // Check if user is already in the room
  if (players.find((p: Player) => p.userId === userId)) {
    const err: any = new Error('Already in room');
    err.code = 'ALREADY_IN_ROOM';
    throw err;
  }
  
  // Check if any CURRENT player has reached the join lock threshold.
  // (Scores of departed players are kept for rejoin, but must not lock joins.)
  const currentPlayerIds = new Set(players.map((p: Player) => p.userId));
  const maxVotes = Math.max(0, ...Object.entries(scores)
    .filter(([id]) => currentPlayerIds.has(id))
    .map(([, s]: [string, any]) => s?.totalVotes || 0));
  const joinLockThreshold = roomData.settings.joinLockVoteThreshold || JOIN_LOCK_THRESHOLD;

  // Prevent joining if any player has reached vote threshold
  if (maxVotes >= joinLockThreshold) {
    throw new Error(`Game is locked - a player has reached ${joinLockThreshold} votes`);
  }

  if (players.length >= roomData.settings.maxPlayers) {
    throw new Error('Room is full');
  }

  const newPlayer: any = {
    userId,
    username,
    isReady: false,
    isConnected: true,
    joinedAt: new Date().toISOString(),
    avatar: null,
    avatarConfig: userAvatar?.config || null, // Include custom avatar configuration
  };
  if (userRating !== null) {
    newPlayer.rating = userRating; // room-average ELO uses real ratings only
  }

  const updatedPlayers = [...players, newPlayer];

  const updateData: any = { players: updatedPlayers };

  // Only initialize the score entry on FIRST join — a rejoining player keeps
  // their accumulated votes, round wins, and stars (the old code zeroed them).
  if (!scores[userId]) {
    updateData[`scores.${userId}`] = { totalVotes: 0, roundWins: 0, stars: 0, phrases: [] };
  }

  // Check if countdown should start (ranked rooms only)
  if (roomData.isRanked && roomData.settings.autoStart) {
    const countdownTrigger = roomData.settings.countdownTriggerPlayers || 6;
    if (updatedPlayers.length >= countdownTrigger && !roomData.countdownStartedAt) {
      // Start 30-second countdown
      updateData.countdownStartedAt = new Date().toISOString();
      updateData.countdownDuration = 30;
      console.log('⏱️ Starting 30-second countdown - 6 players reached');
    }
  }

  tx.update(roomRef, updateData);

  joinedPlayerCount = updatedPlayers.length;
  joinedRanked = roomData.isRanked || false;
  joinedGroupRoom = !!roomData.groupId;
  });

  analytics.logEvent('join_room', {
    player_count: joinedPlayerCount,
    is_ranked: joinedRanked,
    is_group_room: joinedGroupRoom,
  });

  console.log('✅ Player joined successfully');
};

/**
 * Delete a room (host only)
 * - Immediately deletes the room and kicks all players
 * - Cleans up realtime database state
 */
export const deleteRoom = async (roomId: string): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);
  await deleteDoc(roomRef);

  // Clean up the room's live RTDB state (game, submissions, chat, typing) —
  // orphaned nodes previously accumulated forever.
  try {
    await remove(ref(realtimeDb, `rooms/${roomId}`));
    await remove(ref(realtimeDb, `chat/${roomId}`));
    await remove(ref(realtimeDb, `typing/${roomId}`));
  } catch (rtdbError) {
    console.error('Failed to clean RTDB state for deleted room:', rtdbError);
  }

  console.log(`🗑️ Room ${roomId} deleted by host`);
};

/**
 * Leave a room
 * - Fully removes the player from the room
 * - Deletes the room if no players remain
 * - Ends active games if fewer than 3 players remain
 */
export const leaveRoom = async (roomId: string, userId: string): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);

  // Transactional leave: concurrent leaves (or a leave racing a join) on the
  // old read-modify-write could resurrect a departed player or drop a joiner.
  let endedForInsufficientPlayers = false;

  await runTransaction(firestore, async (tx) => {
    endedForInsufficientPlayers = false;

    const snap = await tx.get(roomRef);
    if (!snap.exists()) return;

    const roomData = snap.data();
    const players = roomData.players || [];
    const roomStatus = roomData.status; // 'waiting', 'active', or 'finished'

    console.log(`🚪 Player ${userId} leaving room ${roomId}. Status: ${roomStatus}. Players: ${players.length}`);

    // Remove the player from the room
    const updatedPlayers = players.filter((p: Player) => p.userId !== userId);
    if (updatedPlayers.length === players.length) return; // wasn't in the room

    if (updatedPlayers.length === 0) {
      tx.delete(roomRef);
      console.log(`🗑️ Room ${roomId} deleted - all players left`);
      return;
    }

    const updateData: any = { players: updatedPlayers };

    // If host leaves, assign new host
    if (roomData.hostId === userId) {
      updateData.hostId = updatedPlayers[0].userId;
      console.log(`👑 New host assigned: ${updatedPlayers[0].username}`);
    }

    // Active game with fewer than 3 players remaining - end the game. The
    // Casual Lobby never ends on departures: house bots refill the table at
    // the next round, and a lobby nobody is in simply pauses.
    if (roomStatus === 'active' && updatedPlayers.length < 3 && !roomData.isLobby) {
      updateData.status = 'finished';
      updateData.endedAt = new Date().toISOString();
      updateData.endReason = 'insufficient_players';
      endedForInsufficientPlayers = true;
    }

    tx.update(roomRef, updateData);
  });

  if (endedForInsufficientPlayers) {
    // Also clear the live RTDB game state. Without this the remaining players'
    // clients never see gameState go null (the trigger for the end screen) and
    // their timers keep cycling rounds in a game that is already over.
    try {
      await remove(ref(realtimeDb, `rooms/${roomId}/game`));
      await remove(ref(realtimeDb, `rooms/${roomId}/submissions`));
    } catch (rtdbError) {
      // The server-side advancePhase self-heal will clean up on the next tick
      console.error('Failed to clear RTDB game state (server will self-heal):', rtdbError);
    }
    console.log(`🏁 Room ${roomId} ended - fewer than 3 players remaining. Game cannot continue.`);
  }
};

// ==================== CASUAL LOBBY ====================

/**
 * Join the always-open Casual Lobby. Seating, house bots, and starting the
 * game happen server-side; resolves to the room id to navigate to.
 */
export const joinCasualLobby = async (): Promise<string> => {
  const call = httpsCallable<Record<string, never>, { roomId: string }>(functions, 'joinCasualLobby');
  const result = await call({});
  return result.data.roomId;
};

/** Start a waiting lobby game once its countdown ends (idempotent server-side). */
export const startCasualLobby = async (roomId: string): Promise<void> => {
  await httpsCallable(functions, 'startCasualLobby')({ roomId });
};

/**
 * Live view of the current Casual Lobby room (null until one exists).
 * Follows the config/casualLobby pointer as games roll over.
 */
export const subscribeToCasualLobby = (callback: (room: Room | null) => void): (() => void) => {
  let roomUnsub: (() => void) | null = null;
  const pointerUnsub = onSnapshot(
    doc(firestore, 'config', 'casualLobby'),
    (pointerSnap) => {
      roomUnsub?.();
      roomUnsub = null;
      const lobbyRoomId = pointerSnap.exists() ? pointerSnap.data().roomId : null;
      if (!lobbyRoomId) {
        callback(null);
        return;
      }
      roomUnsub = onSnapshot(
        doc(firestore, 'rooms', lobbyRoomId),
        (roomSnap) => callback(roomSnap.exists() ? ({ roomId: roomSnap.id, ...roomSnap.data() } as Room) : null),
        () => callback(null)
      );
    },
    () => callback(null)
  );
  return () => {
    pointerUnsub();
    roomUnsub?.();
  };
};

/**
 * Live view of every Casual Lobby table: the main one plus any overflow
 * tables opened when the lobby filled up (config/casualLobby.tables).
 * Calls back with the main table and all listed tables as they change.
 */
export const subscribeToCasualLobbyTables = (
  callback: (lobby: { main: Room | null; tables: Room[] }) => void
): (() => void) => {
  const roomUnsubs = new Map<string, () => void>();
  const rooms = new Map<string, Room>();
  let mainId: string | null = null;
  let order: string[] = [];

  const emit = () => {
    const tables = order.map((id) => rooms.get(id)).filter(Boolean) as Room[];
    callback({ main: (mainId && rooms.get(mainId)) || null, tables });
  };

  const pointerUnsub = onSnapshot(
    doc(firestore, 'config', 'casualLobby'),
    (pointerSnap) => {
      const data: any = pointerSnap.exists() ? pointerSnap.data() : {};
      mainId = data.roomId || null;
      const ids: string[] = Array.isArray(data.tables) ? [...data.tables] : [];
      if (mainId && !ids.includes(mainId)) ids.unshift(mainId);
      order = ids.slice(0, 30);

      // Drop tables no longer listed; follow new ones
      [...roomUnsubs.keys()].forEach((id) => {
        if (!order.includes(id)) {
          roomUnsubs.get(id)?.();
          roomUnsubs.delete(id);
          rooms.delete(id);
        }
      });
      order.forEach((id) => {
        if (roomUnsubs.has(id)) return;
        roomUnsubs.set(id, onSnapshot(
          doc(firestore, 'rooms', id),
          (roomSnap) => {
            if (roomSnap.exists()) rooms.set(id, { roomId: roomSnap.id, ...roomSnap.data() } as Room);
            else rooms.delete(id);
            emit();
          },
          () => { rooms.delete(id); emit(); }
        ));
      });
      emit();
    },
    () => callback({ main: null, tables: [] })
  );
  return () => {
    pointerUnsub();
    roomUnsubs.forEach((unsub) => unsub());
    roomUnsubs.clear();
  };
};

/**
 * Update room settings (host only)
 * Ranked games cannot have their settings changed
 */
export const updateRoomSettings = async (
  roomId: string,
  settings: Partial<RoomSettings>
): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);
  const roomDoc = await getDoc(roomRef);
  
  if (!roomDoc.exists()) {
    throw new Error('Room not found');
  }
  
  const roomData = roomDoc.data();
  
  // Prevent settings changes for ranked games
  if (roomData.isRanked) {
    console.log('⚠️ Cannot update settings for ranked game');
    throw new Error('Cannot modify settings for ranked games');
  }
  
  await updateDoc(roomRef, {
    settings
  });
};

// Client-side game loop removed - all game progression is now handled by Cloud Functions

/**
 * Create a rematch room — new room ID, same players, same settings.
 * Host calls this. The old room gets a nextRoomId field written so
 * all other clients can detect it and navigate to the new room.
 */
export const createRematchRoom = async (
  originalRoomId: string,
  hostId: string,
): Promise<string> => {
  const originalRef = doc(firestore, 'rooms', originalRoomId);
  const originalDoc = await getDoc(originalRef);
  if (!originalDoc.exists()) throw new Error('Original room not found');

  const original = originalDoc.data() as any;
  const roomCode = generateRoomCode();

  const newRoomData = {
    roomCode,
    name:     original.name,
    hostId,
    isRanked: false, // Rematches are always casual
    settings: original.settings || {},
    players:  original.players || [],
    status:   'waiting',
    scores:   {},
    createdAt: Timestamp.now(),
    isRematch: true,
    originalRoomId,
    currentRound: 0,
    currentPrompt: null,
  };

  const newRef = await addDoc(collection(firestore, 'rooms'), newRoomData);
  const newRoomId = newRef.id;

  // Signal all clients in the old room to navigate to the new one
  await updateDoc(originalRef, { nextRoomId: newRoomId });

  console.log(`🔄 Rematch room created: ${newRoomId} (from ${originalRoomId})`);
  return newRoomId;
};

/**
 * Restart the game (reset room for new game with same players)
 */
export const restartGame = async (roomId: string): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);
  const roomDoc = await getDoc(roomRef);
  
  if (!roomDoc.exists()) {
    throw new Error('Room not found');
  }
  
  // Reset room to waiting state with same players
  await updateDoc(roomRef, {
    status: 'waiting',
    currentRound: 0,
    currentPrompt: null,
    scores: {},
    gameStartedAt: null,
    endedAt: null,
  });
  
  console.log(`🔄 Room ${roomId} restarted - ready for new game`);
};

/**
 * Start the game
 */
export const startGame = async (roomId: string): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);
  const roomDoc = await getDoc(roomRef);
  
  if (!roomDoc.exists()) {
    throw new Error('Room not found');
  }
  
  const roomData = roomDoc.data() as Room;
  
  // Initialize scores for all players with proper structure
  const scores: { [userId: string]: any } = {};
  roomData.players.forEach(player => {
    scores[player.userId] = {
      totalVotes: 0,
      roundWins: 0,
      stars: 0,
      phrases: []
    };
  });
  
  // Update Firestore - this will trigger the Cloud Function to start the game
  // Cloud Function will fetch the prompt and set up game state
  await updateDoc(roomRef, {
    status: 'active',
    gameState: 'starting',
    currentRound: 0,
    startedAt: Timestamp.now(),
    scores: scores
  });
  
  console.log('✅ Game starting - Cloud Functions will set up game state');
};

/**
 * Update player ready status
 */
export const setPlayerReady = async (
  roomId: string,
  userId: string,
  isReady: boolean
): Promise<void> => {
  const roomRef = doc(firestore, 'rooms', roomId);
  const roomDoc = await getDoc(roomRef);
  
  if (!roomDoc.exists()) return;
  
  const roomData = roomDoc.data();
  const players = roomData.players || [];
  const updatedPlayers = players.map((p: Player) => 
    p.userId === userId ? { ...p, isReady } : p
  );
  
  await updateDoc(roomRef, {
    players: updatedPlayers
  });
};

// ==================== PROMPT OPERATIONS ====================

/**
 * Get a random prompt from the database
 */
export const getRandomPrompt = async (category?: string): Promise<Prompt | null> => {
  const constraints: QueryConstraint[] = [
    where('status', '==', 'active')
  ];
  
  if (category) {
    constraints.push(where('category', '==', category));
  }
  
  const q = query(collection(firestore, 'prompts'), ...constraints);
  const snapshot = await getDocs(q);
  
  if (snapshot.empty) {
    console.log('No prompts found with status=active');
    return null;
  }
  
  const randomIndex = Math.floor(Math.random() * snapshot.docs.length);
  const doc = snapshot.docs[randomIndex];
  
  return {
    id: doc.id,
    ...doc.data()
  } as Prompt;
};

/**
 * Get all prompts (with optional filters)
 */
export const getPrompts = async (filters: {
  category?: string;
  difficulty?: string;
  pack?: string;
  limit?: number;
} = {}): Promise<Prompt[]> => {
  const constraints: QueryConstraint[] = [
    where('isActive', '==', true)
  ];
  
  if (filters.category) {
    constraints.push(where('category', '==', filters.category));
  }
  
  if (filters.difficulty) {
    constraints.push(where('difficulty', '==', filters.difficulty));
  }
  
  if (filters.pack) {
    constraints.push(where('pack', '==', filters.pack));
  }
  
  if (filters.limit) {
    constraints.push(limit(filters.limit));
  }
  
  const q = query(collection(firestore, 'prompts'), ...constraints);
  const snapshot = await getDocs(q);
  
  return snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  } as Prompt));
};

// ==================== USER PROFILE OPERATIONS ====================

/**
 * Get user profile
 */
export const getUserProfile = async (userId: string): Promise<DocumentData | null> => {
  const userDoc = await getDoc(doc(firestore, 'users', userId));
  if (!userDoc.exists()) return null;
  return userDoc.data();
};

/**
 * Update user stats after a game
 */
export const updateUserStats = async (
  userId: string,
  stats: {
    gamesPlayed?: number;
    gamesWon?: number;
    roundsWon?: number;
    starsEarned?: number;
    totalVotes?: number;
  }
): Promise<void> => {
  const userRef = doc(firestore, 'users', userId);
  const updates: any = {
    lastActive: Timestamp.now()
  };
  
  if (stats.gamesPlayed) {
    updates['stats.gamesPlayed'] = increment(stats.gamesPlayed);
  }
  if (stats.gamesWon) {
    updates['stats.gamesWon'] = increment(stats.gamesWon);
  }
  if (stats.roundsWon) {
    updates['stats.roundsWon'] = increment(stats.roundsWon);
  }
  if (stats.starsEarned) {
    updates['stats.starsEarned'] = increment(stats.starsEarned);
  }
  if (stats.totalVotes) {
    updates['stats.totalVotes'] = increment(stats.totalVotes);
  }
  
  await updateDoc(userRef, updates);
};

/**
 * Update user XP and level
 */
export const addUserXP = async (userId: string, xpAmount: number): Promise<void> => {
  const userRef = doc(firestore, 'users', userId);
  await updateDoc(userRef, {
    xp: increment(xpAmount)
  });
};

// ==================== LEADERBOARD OPERATIONS ====================

/**
 * Get global leaderboard
 */
export const getLeaderboard = async (
  sortBy: 'rating' | 'wins' | 'stars' = 'rating',
  maxResults: number = 100
): Promise<any[]> => {
  let orderByField = 'rating';
  
  switch (sortBy) {
    case 'wins':
      orderByField = 'stats.gamesWon';
      break;
    case 'stars':
      orderByField = 'stats.starsEarned';
      break;
  }
  
  const q = query(
    collection(firestore, 'users'),
    orderBy(orderByField, 'desc'),
    limit(maxResults)
  );
  
  const snapshot = await getDocs(q);
  return snapshot.docs.map((doc, index) => ({
    rank: index + 1,
    userId: doc.id,
    ...doc.data()
  }));
};

// ==================== MATCH HISTORY OPERATIONS ====================

// NOTE: match history is written exclusively by the endGame Cloud Function
// (one doc per player, id `${userId}_${roomId}`). The old client-side
// saveMatchHistory here wrote room-shaped docs no reader could find, with
// winner decided by roundWins instead of totalVotes — removed as dead code.

/**
 * Get user's match history
 */
export const getUserMatches = async (
  userId: string,
  maxResults: number = 20
): Promise<any[]> => {
  try {
    // Simplified query to avoid composite index requirement
    const q = query(
      collection(firestore, 'matches'),
      where('userId', '==', userId),
      orderBy('createdAt', 'desc'),
      limit(maxResults)
    );
    
    const snapshot = await getDocs(q);
    return snapshot.docs.map(doc => ({
      matchId: doc.id,
      ...doc.data()
    }));
  } catch (error: any) {
    // Handle permissions or index errors gracefully
    if (error?.code === 'permission-denied' || error?.code === 'failed-precondition') {
      console.warn('Match history requires Firestore permissions or index. Returning empty history.');
      return [];
    }
    throw error;
  }
};

// Update advanced user stats
export const updateAdvancedStats = async (
  userId: string,
  updates: Partial<{
    currentStreak: number;
    bestStreak: number;
    longestPhraseLength: number;
    shortestWinningPhraseLength: number;
    comebackWins: number;
    closeCallWins: number;
    unanimousVotes: number;
    perfectGames: number;
  }>
): Promise<void> => {
  const userRef = doc(firestore, 'users', userId);
  const userDoc = await getDoc(userRef);
  
  if (!userDoc.exists()) {
    throw new Error('User not found');
  }
  
  const currentStats = userDoc.data().stats || {};
  const updatedStats = {
    ...currentStats,
    ...updates
  };
  
  await updateDoc(userRef, {
    stats: updatedStats
  });
};

// Track phrase submission
export const trackPhraseStats = async (
  userId: string,
  phraseLength: number,
  isWinner: boolean,
  voteCount: number,
  totalPlayers: number
): Promise<void> => {
  const userRef = doc(firestore, 'users', userId);
  const userDoc = await getDoc(userRef);
  
  if (!userDoc.exists()) return;
  
  const currentStats = userDoc.data().stats || {};
  const updates: any = {};
  
  // Track longest phrase
  if (phraseLength > (currentStats.longestPhraseLength || 0)) {
    updates.longestPhraseLength = phraseLength;
  }
  
  // Track shortest winning phrase
  if (isWinner) {
    if (!currentStats.shortestWinningPhraseLength || 
        phraseLength < currentStats.shortestWinningPhraseLength) {
      updates.shortestWinningPhraseLength = phraseLength;
    }
    
    // Track unanimous votes (all players voted for this phrase)
    if (voteCount === totalPlayers - 1) {
      updates.unanimousVotes = (currentStats.unanimousVotes || 0) + 1;
    }
  }
  
  if (Object.keys(updates).length > 0) {
    await updateAdvancedStats(userId, updates);
  }
};

// Track game result with advanced stats
export const trackGameResult = async (
  userId: string,
  won: boolean,
  _finalScore: { player: number; opponent: number },
  wasPerfectGame: boolean,
  wasComeback: boolean,
  wasCloseCall: boolean
): Promise<void> => {
  const userRef = doc(firestore, 'users', userId);
  const userDoc = await getDoc(userRef);
  
  if (!userDoc.exists()) return;
  
  const currentStats = userDoc.data().stats || {};
  const updates: any = {};
  
  if (won) {
    // Update streak
    const newStreak = (currentStats.currentStreak || 0) + 1;
    updates.currentStreak = newStreak;
    
    if (newStreak > (currentStats.bestStreak || 0)) {
      updates.bestStreak = newStreak;
    }
    
    // Track perfect games
    if (wasPerfectGame) {
      updates.perfectGames = (currentStats.perfectGames || 0) + 1;
    }
    
    // Track comeback wins (opponent was ahead by 5+)
    if (wasComeback) {
      updates.comebackWins = (currentStats.comebackWins || 0) + 1;
    }
    
    // Track close call wins (won by 1-2 rounds)
    if (wasCloseCall) {
      updates.closeCallWins = (currentStats.closeCallWins || 0) + 1;
    }
  } else {
    // Reset streak on loss
    updates.currentStreak = 0;
  }
  
  if (Object.keys(updates).length > 0) {
    await updateAdvancedStats(userId, updates);
  }
};
