/**
 * Casual Lobby — one always-open casual game anyone can drop into.
 *
 * - config/casualLobby { roomId, tables } — tables lists every live lobby
 *   game; roomId is the main one (the one Home shows). When a table is full
 *   (maxPlayers people), the next person opens an overflow table: games run
 *   independently, newcomers go to the fullest table with a free seat, and
 *   tables close themselves when their people leave.
 * - Joins go through joinCasualLobby so seating, house bots, and starting
 *   the game happen server-side in one place (no join lock, no human host).
 * - House bots fill seats up to LOBBY_MIN_PARTICIPANTS so a game runs with
 *   any number of people, and step aside at the next game as people join.
 *   Bots never earn rewards, ratings, match history, or gallery stars.
 * - When someone wins, the game rolls into a fresh successor room with
 *   everyone still seated, so every game keeps its own settlement keys.
 * - The engine only advances when a connected player's timer fires, so a
 *   lobby with nobody in it simply pauses and costs nothing.
 * - People who close the app never tap Leave, so seats are settled every
 *   round: anyone who misses LOBBY_IDLE_ROUNDS answers in a row is stood up
 *   (bots take the seat), and a game no person has answered in for
 *   LOBBY_STALE_MS is replaced when the next person joins.
 */

const functions = require('firebase-functions');
const admin = require('firebase-admin');
const engagement = require('./engagement');

const LOBBY_MIN_PARTICIPANTS = 4;
// Short games: a first visit is a few minutes, so a lobby game should be too
// The round winner gets a +2 bonus on top of their votes, so with three bots
// and one person a round win is worth ~4: 12 is about 3–5 rounds (~1 min each).
const LOBBY_WINNING_VOTES = 12;
const NEXT_GAME_COUNTDOWN_SEC = 20;
const LOBBY_IDLE_ROUNDS = 2;               // missed answers in a row before a seat is freed
const LOBBY_STALE_MS = 10 * 60 * 1000;     // no person has answered for this long → replace the game

const LOBBY_MAX_TABLES = 25;               // overflow cap (~300 people); keeps each join's reads bounded

const db = () => admin.firestore();
const pointerRef = () => db().doc('config/casualLobby');

/** Live table ids from the pointer (older pointers only have roomId). */
const pointerTables = (pointer) => {
  const d = pointer && pointer.exists ? pointer.data() : {};
  const list = Array.isArray(d.tables) ? d.tables : [];
  if (d.roomId && !list.includes(d.roomId)) list.unshift(d.roomId);
  return list.slice(0, LOBBY_MAX_TABLES + 5);
};

const BOT_ROSTER = [
  { userId: 'bot_pixel', username: 'PixelBot', avatarConfig: { skin: 'skin_medium', eyes: 'eyes_happy', mouth: 'mouth_grin', hair: 'hair_short', accessories: ['acc_glasses'], clothing: 'clothing_casual', background: 'bg_blue', effects: [] }, persona: 'deadpan and literal, lands on one oddly specific mundane detail' },
  { userId: 'bot_nova', username: 'NovaBot', avatarConfig: { skin: 'skin_light', eyes: 'eyes_normal', mouth: 'mouth_smile', hair: 'hair_long', accessories: [], clothing: 'clothing_casual', background: 'bg_purple', effects: [] }, persona: 'chaotic maximalist, escalates the premise as far as it will go' },
  { userId: 'bot_byte', username: 'ByteBot', avatarConfig: { skin: 'skin_dark', eyes: 'eyes_happy', mouth: 'mouth_smile', hair: 'hair_bald', accessories: ['acc_glasses'], clothing: 'clothing_casual', background: 'bg_white', effects: [] }, persona: 'dry and observational, deeply unimpressed by everything' },
  { userId: 'bot_echo', username: 'EchoBot', avatarConfig: { skin: 'skin_medium_dark', eyes: 'eyes_normal', mouth: 'mouth_grin', hair: 'hair_short', accessories: [], clothing: 'clothing_casual', background: 'bg_purple', effects: [] }, persona: 'wholesome and sincere, but just slightly unsettling' },
  { userId: 'bot_zippy', username: 'ZippyBot', avatarConfig: { skin: 'skin_medium_light', eyes: 'eyes_happy', mouth: 'mouth_grin', hair: 'hair_long', accessories: [], clothing: 'clothing_casual', background: 'bg_blue', effects: [] }, persona: 'fast punchy one-liners, loves a pun or a hard turn' },
];

// Prompt-agnostic punchlines (party-card style): they read as funny
// non-sequiturs against any prompt.
const BOT_ANSWERS = [
  'A suspiciously confident raccoon',
  "My mom's Facebook comments",
  'Crying in the Costco parking lot',
  'Three kids in a trench coat',
  'The group chat at 3 AM',
  'Pretending to understand crypto',
  'An aggressively scented candle',
  'Accidentally liking a photo from 2014',
  'A motivational speech from a goose',
  'Microwaving fish at the office',
  "Dad's 45-minute voicemail",
  'A haunted Roomba',
  'Getting emotionally attached to a pigeon',
  'Winning an argument in the shower, three days later',
  "Saying 'you too' when the waiter says enjoy your meal",
  'A spreadsheet of my enemies',
  'Interpretive dance, but angry',
  'A LinkedIn post about gratitude',
  "Grandma's all-caps text messages",
  'Sneezing during a job interview',
  'An unskippable 30-second ad',
  'The Wi-Fi password taped to the fridge',
  'A victory lap nobody asked for',
  'A very polite pillow fight',
  'My search history, narrated dramatically',
  "Forgetting someone's name mid-hug",
  'A goat that knows too much',
  "Calling my failures 'pivots'",
  'Cereal for dinner, again',
  'A strongly worded Yelp review',
  'Parallel parking with an audience',
  'Laughing at my own joke before finishing it',
  'A fire drill during a nap',
  'A tiny hat for a very large dog',
  "Waving back at someone who wasn't waving at me",
  'The printer, sensing fear',
  'An emotional support burrito',
  'Reply-all to 400 coworkers',
  "Pretending to text so I don't have to talk",
  'The sock that vanished in 2009',
  'A mariachi band, for no reason',
  "Silently judging people's fonts",
  'A high five that turned into a handshake',
  'Houseplants I have named and disappointed',
  'Explaining memes to my parents',
  'A dramatic slow clap',
  'Stepping on a single Lego',
  'Two raccoons running a small business',
  'A karaoke version of the terms and conditions',
  'Opening the fridge to see if anything changed',
  'An inflatable tube man with big dreams',
  'Being extremely normal about it',
  'A fax machine, in this economy',
  'Autocorrect ruining my apology',
  'A seagull with a criminal record',
  'Setting 14 alarms and ignoring all of them',
  'Uncomfortably long eye contact',
  'A spoiler in the group chat',
  'The hold music, but louder',
  'A villain origin story at the DMV',
  'My music stats, exposed',
  'Socks with sandals, worn with confidence',
  'Screaming internally, but professionally',
  'A lukewarm pool party',
  "Accidentally calling the teacher 'Mom'",
  'One bar of Wi-Fi',
  'A cat knocking things off tables as a lifestyle',
  'Losing an argument to a toddler',
  'A treadmill I use as a coat rack',
  'An unreasonably large sandwich',
  'Reading the comments section',
  'A haunted doll with strong opinions',
  'The self-checkout machine judging me',
  'Moonwalking away from my responsibilities',
  'Pretending the pothole was on purpose',
  'A squirrel that has seen things',
  'Doing my taxes at 11:58 PM',
  'The kid who reminded the teacher about homework',
  'A banana in a tuxedo',
  "Talking to my car like it's a horse",
  'Pretending I love my new haircut',
  'A ceiling fan on the highest setting',
  'An extremely confident wrong answer',
  'A dramatic exit, then coming back for my keys',
  'Bread. Just so much bread.',
  'A shopping cart with one bad wheel',
  'Accidentally sending a voice memo of me chewing',
  'The tallest person at the concert',
  "Pretending I've seen the movie",
  'A llama with a premium LinkedIn account',
  "My neighbor's leaf blower at 7 AM",
  'A panic-bought air fryer',
  "Loudly agreeing with something I didn't hear",
  "Telling the barista my name is 'Thunder'",
  'A single, perfect french fry',
  'Walking into a spiderweb and fighting the air',
  "A motivational poster in a dentist's office",
  'Clapping when the plane lands',
  'A bouncy castle in a thunderstorm',
  'Whatever is in the back of the fridge',
  'An interpretive dance video about my feelings',
  'The vibe of a Monday',
];

/** Roster entries, with personas, for the given bot ids (used by botBrain). */
function botProfiles(botIds) {
  return (botIds || [])
    .map((id) => BOT_ROSTER.find((b) => b.userId === id))
    .filter(Boolean)
    .map((b) => ({ userId: b.userId, username: b.username, persona: b.persona }));
}

const isBotId = (id) => typeof id === 'string' && id.startsWith('bot_');

// FNV-1a: deterministic picks, so concurrent advance calls agree exactly.
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Themed lines, used for most of a bot's answers when the prompt's category
// has a theme — so bot answers land on-topic and compete for people's votes.
const THEMED_ANSWERS = {
  food: [
    'Gas station sushi, eaten confidently',
    'Expired ranch with big dreams',
    'The last slice nobody will claim',
    'Pineapple on pizza, just to start a fight',
    'A casserole my aunt refuses to explain',
    'Cold pizza at 4 AM',
    'Leftovers from an unknown year',
    "The free sample lady's favorite customer",
    'An avocado that was ripe for 11 minutes',
    'Unseasoned tofu with no regrets',
    'Kale chips pretending to be a snack',
    "Hot sauce I can't handle but won't admit it",
    'A charcuterie board for one',
    'Ketchup on a steak, in public',
    'A burrito that fell apart at the worst time',
    'Cereal with orange juice, for chaos',
    'Mayonnaise as a personality',
    'The fancy cheese I pretend to understand',
    'Crumbs in my keyboard from 2019',
    'A gluten-free croissant with trust issues',
    'Microwaving a whole rotisserie chicken at work',
    'A buffet plate engineered like a skyscraper',
    'A salad that is mostly croutons',
    'Soup in a bread bowl, then eating the bowl',
  ],
  tech: [
    'Autocorrect with a personal vendetta',
    '47 open browser tabs',
    "Replying 'lol' with a completely straight face",
    'A group chat muted since 2021',
    'Airplane mode as a lifestyle',
    'My weekly screen time jump scare',
    'Accidentally going live',
    "A password that's just my dog's name",
    'The spinning wheel of death',
    'Talking for ten minutes while muted',
    'Liking my own post by accident',
    'A smart fridge with opinions',
    'Turning it off and on again',
    'A charger that only works at one angle',
    'Seen at 2:14 AM',
    'An influencer unboxing air',
    '1% battery and a dream',
    'The terms and conditions nobody read',
    'Lag at the worst possible moment',
    'Sending the screenshot to the person in the screenshot',
    'Rage-quitting and immediately queuing again',
    'A ring light in a dark bedroom',
    'Posting a sunset nobody asked for',
    'Buffering at the best part',
  ],
  entertainment: [
    'A plot twist nobody asked for',
    'The sequel that should have stayed a rumor',
    'Skipping the intro like a legend',
    'Crying at a cartoon about a toaster',
    'A soundtrack playing in my head at the grocery store',
    'One more episode at 3 AM',
    'Karaoke with zero shame',
    'A villain who honestly has a point',
    'Spoiling the ending for everyone',
    "The director's cut of my bad decisions",
    'A laugh track for my entire life',
    'A dramatic slow-motion walk to the fridge',
    'A reunion tour nobody wanted',
    'Rewatching the same show for the ninth time',
    'The credits scene nobody waited for',
    'An air guitar solo in traffic',
    "An award speech I've practiced in the mirror",
    'Lip-syncing into a hairbrush',
    'A reality show about my group chat',
    'Guessing the killer in the first five minutes',
    'A musical number in the middle of an argument',
    'The remix nobody asked for',
    'My shower concert, completely sold out',
    'Reading the last page first',
  ],
  love: [
    "Texting 'wyd' at 2 AM",
    'A red flag I painted green',
    "Calling their mom 'dude' at the first dinner",
    'Double-texting with full confidence',
    "Deep-scrolling their cousin's dog's account",
    'Splitting the bill down to the cent',
    'A breakup announced in the group chat',
    "Saying 'love you' to the pizza delivery guy",
    'A second date at Costco',
    'Matching pajamas, aggressively',
    "Reading 'k' as a declaration of war",
    'Pretending to love hiking',
    'A love letter written entirely in memes',
    "The 'we need to talk' text",
    'A first date that turned into a job interview',
    'Flirting exclusively by roasting them',
    'Planning the wedding by date two',
    'Relationship advice from a horoscope app',
    'Accidentally liking their photo from 2016',
    'Their ex still on the family group chat',
    "A 'u up?' text sent to my boss",
    'Falling for someone because of their dog',
    'A candlelit dinner at a drive-thru',
    'Rehearsing a casual hello for three days',
  ],
  work: [
    'A meeting that could have been an email',
    'Pretending my camera is broken',
    "'Per my last email'",
    'A LinkedIn post about my breakfast',
    'Stalking the office birthday cake',
    'Calling in sick with a very fake cough',
    'A group project where I did everything',
    "Mispronouncing the boss's name for a year",
    'A standing desk I only sit at',
    "Nodding confidently in a meeting I don't understand",
    'Pajama pants on the video call',
    'The coffee machine being broken again',
    'Quiet quitting, but loudly',
    'Writing the whole essay the night before',
    'A pop quiz on a Monday',
    "Stealing someone's clearly labeled yogurt",
    "An out-of-office reply that's just a scream",
    'Promoted to the person who fixes the printer',
    'Asking the question the teacher just answered',
    "A resume that says 'proficient in vibes'",
    'Trust falls with people I do not trust',
    'Taking the long way back from the bathroom',
    'The fire drill that saved me from a presentation',
    'Replying all with just a thumbs up',
  ],
  nature: [
    'A pigeon who has seen everything',
    'A cat that is clearly plotting something',
    'A goose that chose violence',
    'A houseplant surviving purely out of spite',
    'A sloth on a deadline',
    'A dog who thinks he is a lap dog at 90 pounds',
    'A jellyfish just vibing',
    'A volcano with anger management issues',
    'Pluto, still bitter about the whole thing',
    'An octopus who cannot commit to one hobby',
    'A bee who is simply very tired',
    'A frog who knows all your secrets',
    'Mercury in retrograde, blamed for everything',
    'An asteroid running fashionably late',
    'A llama with a serious attitude',
    'A crab who walks away from every argument',
    'The most dramatic cactus in the world',
    'A penguin in a tuxedo, overdressed again',
    'A moth who found the porch light',
    'A hummingbird on its fourth espresso',
    'A tornado in a trench coat',
    'A squirrel running a very small heist',
    'A snail who refuses to be rushed',
    'A black hole where my paycheck goes',
  ],
};

// Prompt categories in the database are free-form and inconsistently cased;
// anything unmapped just uses the general pool.
const CATEGORY_THEMES = {
  'food': 'food', 'food & drink': 'food',
  'technology': 'tech', 'social media': 'tech', 'social-media': 'tech',
  'internet': 'tech', 'gaming': 'tech', 'innovation': 'tech',
  'entertainment': 'entertainment', 'music': 'entertainment', 'movies': 'entertainment',
  'pop-culture': 'entertainment', 'books': 'entertainment', 'art': 'entertainment',
  'sci-fi': 'entertainment', 'fantasy': 'entertainment',
  'relationships': 'love', 'dating': 'love',
  'work': 'work', 'career': 'work', 'school': 'work', 'skills': 'work',
  'animals': 'nature', 'nature': 'nature', 'science': 'nature',
};

const themeFor = (category) => CATEGORY_THEMES[String(category || '').trim().toLowerCase()] || null;

/** Answers for each bot this round: botId → phrase (distinct within the round). */
function botPhrases(roomId, round, botIds, category) {
  const themed = THEMED_ANSWERS[themeFor(category)] || [];
  const used = new Set();
  const out = {};
  botIds.forEach((botId) => {
    const h = hash(`${roomId}:${round}:${botId}:answer`);
    const pool = themed.length > 0 && h % 10 < 6 ? themed : BOT_ANSWERS;
    let idx = (h >>> 4) % pool.length;
    while (used.has(pool[idx])) idx = (idx + 1) % pool.length;
    used.add(pool[idx]);
    out[botId] = pool[idx];
  });
  return out;
}

const JUNK_ANSWERS = new Set(['lol', 'lmao', 'idk', 'ok', 'okay', 'k', 'no', 'yes', 'yea', 'yeah', 'nah', 'hi', 'hey', 'test', 'asdf', 'pass', 'skip', 'nothing', 'none', 'dunno']);

function isLowEffort(phrase) {
  const letters = String(phrase || '').toLowerCase().replace(/[^a-z]/g, '');
  return letters.length < 3 || JUNK_ANSWERS.has(letters) || /^(.)\1+$/.test(letters);
}

/**
 * Votes for every bot that answered: botId → target (never itself).
 * Bots are fair judges — no favoritism toward people or other bots — so a
 * lone player wins about their fair share (~1 in 4 games) instead of every
 * game. Junk answers ("lol", "idk") only get a bot vote when nothing else
 * is on the board.
 */
function botVotes(roomId, round, validSubmissions) {
  const votes = {};
  const ids = Object.keys(validSubmissions || {}).sort();
  ids.filter(isBotId).forEach((botId) => {
    const others = ids.filter((id) => id !== botId);
    if (others.length === 0) return;
    const serious = others.filter((id) => !isLowEffort(validSubmissions[id]));
    const pool = serious.length > 0 ? serious : others;
    const h = hash(`${roomId}:${round}:${botId}`);
    votes[botId] = pool[(h >>> 4) % pool.length];
  });
  return votes;
}

function makeBotSeat(bot) {
  return {
    userId: bot.userId,
    username: bot.username,
    avatar: null,
    avatarConfig: bot.avatarConfig,
    isReady: true,
    isConnected: true,
    joinedAt: new Date().toISOString(),
    isBot: true,
  };
}

/**
 * Seat bots so people + bots >= LOBBY_MIN_PARTICIPANTS.
 * mode 'full' (between games): add or remove bots to hit the target.
 * mode 'grow' (mid-game): only add — removing a bot mid-game would orphan
 * its score on the scoreboard.
 * With nobody seated, seats are left alone (the lobby is paused).
 */
function reconcileBots(players, mode) {
  const people = players.filter((p) => !p.isBot);
  let bots = players.filter((p) => p.isBot);
  if (people.length === 0) return { players, added: [] };

  const target = Math.max(0, LOBBY_MIN_PARTICIPANTS - people.length);
  if (mode === 'full' && bots.length > target) bots = bots.slice(0, target);

  const added = [];
  for (const bot of BOT_ROSTER) {
    if (bots.length >= target) break;
    if (bots.some((b) => b.userId === bot.userId)) continue;
    const seat = makeBotSeat(bot);
    bots.push(seat);
    added.push(seat.userId);
  }
  return { players: [...people, ...bots], added };
}

const emptyScore = () => ({ totalVotes: 0, roundWins: 0, stars: 0, phrases: [] });

function generateRoomCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}

function newLobbyRoom(players, gameNumber) {
  const scores = {};
  players.forEach((p) => { scores[p.userId] = emptyScore(); });
  return {
    roomCode: generateRoomCode(),
    name: 'Casual Lobby',
    hostId: 'system',
    status: 'waiting',
    settings: {
      maxPlayers: 12,
      minPlayers: 3,
      submissionTime: 20,
      votingTime: 20,
      winningVotes: LOBBY_WINNING_VOTES,
      joinLockVoteThreshold: 999, // join anytime
      promptPacks: ['default'],
      isPrivate: false,
      profanityFilter: 'medium',
      spectatorChatEnabled: true,
      allowJoinMidGame: true,
      autoStart: false,
      countdownTriggerPlayers: 0,
    },
    players,
    spectators: [],
    currentRound: 0,
    currentPrompt: null,
    scores,
    gameState: 'lobby',
    createdAt: admin.firestore.Timestamp.now(),
    startedAt: null,
    isRanked: false,
    isLobby: true,
    gameNumber,
  };
}

/** Fields that flip a waiting lobby to active — the onGameStart trigger then starts the engine. */
function startFields(players) {
  const scores = {};
  players.forEach((p) => { scores[p.userId] = emptyScore(); });
  return {
    status: 'active',
    gameState: 'starting',
    currentRound: 0,
    startedAt: admin.firestore.Timestamp.now(),
    scores,
    countdownStartedAt: null,
    countdownDuration: null,
  };
}

/** Idempotent: starts a waiting lobby room if at least one person is seated. */
async function startLobbyIfWaiting(roomRef) {
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists) return false;
    const room = snap.data();
    if (!room.isLobby || room.status !== 'waiting') return false;
    const { players } = reconcileBots(room.players || [], 'full');
    if (!players.some((p) => !p.isBot)) return false; // nobody here — don't start an empty game
    tx.update(roomRef, { players, ...startFields(players) });
    return true;
  });
}

/** Mid-game: people left, so seat bots to keep the table playable. */
async function topUpLobbyBots(roomId) {
  const roomRef = db().collection('rooms').doc(roomId);
  await db().runTransaction(async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists) return;
    const room = snap.data();
    if (!room.isLobby || room.status !== 'active') return;
    const { players, added } = reconcileBots(room.players || [], 'grow');
    if (added.length === 0) return;
    const update = { players };
    added.forEach((id) => {
      if (!room.scores?.[id]) update[`scores.${id}`] = emptyScore();
    });
    tx.update(roomRef, update);
  });
}

/**
 * A lobby game was won: seat everyone still here in a fresh successor room
 * (countdown running), point the finished room at it, and move the lobby
 * pointer. Returns the new room id, or null when nobody is left to carry over.
 */
async function rollLobbyToNextGame(roomId, room) {
  const people = (room.players || []).filter((p) => !p.isBot);
  if (people.length === 0) return null; // the next joiner opens a fresh lobby

  const { players } = reconcileBots(people, 'full');
  const nextRef = db().collection('rooms').doc();
  const next = newLobbyRoom(players, (room.gameNumber || 1) + 1);
  next.countdownStartedAt = new Date().toISOString();
  next.countdownDuration = NEXT_GAME_COUNTDOWN_SEC;
  if (room.isSimulation) next.isSimulation = true;

  await db().runTransaction(async (tx) => {
    const pointer = await tx.get(pointerRef());
    tx.set(nextRef, next);
    tx.update(db().collection('rooms').doc(roomId), { nextRoomId: nextRef.id });
    // Only real lobby tables are listed — never a simulation/test room.
    if (!room.isSimulation) {
      const tables = pointerTables(pointer);
      const at = tables.indexOf(roomId);
      if (at >= 0) tables[at] = nextRef.id;
      else tables.push(nextRef.id);
      const main = pointer.exists ? pointer.data().roomId : null;
      tx.set(pointerRef(), {
        roomId: !main || main === roomId ? nextRef.id : main,
        tables,
        updatedAt: admin.firestore.Timestamp.now(),
      });
    }
  });
  return nextRef.id;
}

/** A person's seat, built from their profile. */
async function personSeat(uid, fallbackName) {
  const [userSnap, avatarSnap] = await Promise.all([
    db().doc(`users/${uid}`).get(),
    db().doc(`avatars/${uid}`).get(),
  ]);
  return {
    userId: uid,
    username: userSnap.data()?.username || fallbackName || 'Player',
    avatar: null,
    avatarConfig: avatarSnap.data()?.config || null,
    isReady: true,
    isConnected: true,
    joinedAt: new Date().toISOString(),
  };
}

const ms = (v) => (!v ? 0 : typeof v.toMillis === 'function' ? v.toMillis() : new Date(v).getTime() || 0);

/** When a person last answered in this lobby game (falls back to when it started). */
const lastPersonActivity = (room) =>
  ms(room.lastHumanActivityAt) || ms(room.startedAt) || ms(room.createdAt);

/**
 * Settle the lobby's seats at the end of a round's answer phase.
 *
 * Closing the app never removes anyone, so without this a lobby fills with
 * people who left days ago: they count as seated, so no bots are added, and
 * the round never gets enough answers to reach voting.
 *
 * - Anyone who answered: idle count reset.
 * - Anyone seated before the round began who didn't answer: idle count +1;
 *   at LOBBY_IDLE_ROUNDS they're stood up (and a 0-vote score row dropped,
 *   so the scoreboard doesn't fill with unnamed players).
 * - Anyone who answered but isn't seated (stood up earlier, still playing):
 *   seated again when there's room.
 * - Bots top the table back up. If no person is left the game is finished,
 *   and the next person to join opens a fresh lobby.
 *
 * Idempotent per round (seatsSettledRound), since every client's timer calls
 * the engine. Returns the seated players, or null when the game ended.
 */
async function settleLobbySeats(roomId, { round, roundStartedAt, answeredIds }) {
  const roomRef = db().collection('rooms').doc(roomId);
  const answered = new Set((answeredIds || []).filter((id) => !isBotId(id)));

  // Profiles for returning players are read outside the transaction
  const before = (await roomRef.get()).data();
  if (!before || !before.isLobby || before.status !== 'active') return before ? before.players || [] : null;
  const seatedBefore = new Set((before.players || []).map((p) => p.userId));
  const returningSeats = await Promise.all(
    [...answered].filter((id) => !seatedBefore.has(id)).map((id) => personSeat(id).catch(() => null))
  );

  return db().runTransaction(async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists) return null;
    const room = snap.data();
    if (!room.isLobby || room.status !== 'active') return room.players || [];
    if ((room.seatsSettledRound || 0) >= round) return room.players || [];

    const idle = { ...(room.idleRounds || {}) };
    const kept = [];
    const stoodUp = [];
    for (const p of room.players || []) {
      if (p.isBot) { kept.push(p); continue; }
      if (answered.has(p.userId)) { delete idle[p.userId]; kept.push(p); continue; }
      if (ms(p.joinedAt) > roundStartedAt) { kept.push(p); continue; } // sat down mid-round
      idle[p.userId] = (idle[p.userId] || 0) + 1;
      if (idle[p.userId] >= LOBBY_IDLE_ROUNDS) {
        stoodUp.push(p.userId);
        delete idle[p.userId];
      } else {
        kept.push(p);
      }
    }

    const maxPlayers = room.settings?.maxPlayers || 12;
    const reseated = [];
    for (const seat of returningSeats) {
      if (!seat || kept.length >= maxPlayers || kept.some((p) => p.userId === seat.userId)) continue;
      kept.push(seat);
      reseated.push(seat.userId);
    }

    const update = {
      idleRounds: idle,
      seatsSettledRound: round,
    };
    if (answered.size > 0) update.lastHumanActivityAt = admin.firestore.Timestamp.now();

    // Nobody real is left — end this game; the next joiner opens a fresh one
    if (!kept.some((p) => !p.isBot)) {
      tx.update(roomRef, {
        ...update,
        players: kept,
        status: 'finished',
        endedAt: admin.firestore.Timestamp.now(),
        endReason: 'lobby_idle',
      });
      console.log(`🪑 ${roomId}: everyone left (${stoodUp.length} idle seat(s) freed) — lobby game closed`);
      return null;
    }

    const { players, added } = reconcileBots(kept, 'grow');
    update.players = players;
    stoodUp.forEach((id) => {
      if (!(room.scores?.[id]?.totalVotes > 0)) {
        update[`scores.${id}`] = admin.firestore.FieldValue.delete();
      }
    });
    [...added, ...reseated].forEach((id) => {
      if (!room.scores?.[id]) update[`scores.${id}`] = emptyScore();
    });
    tx.update(roomRef, update);

    if (stoodUp.length || reseated.length || added.length) {
      console.log(`🪑 ${roomId} r${round}: freed ${stoodUp.length} idle seat(s), reseated ${reseated.length}, added ${added.length} bot(s)`);
    }
    return players;
  });
}

const joinCasualLobby = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in to join the Casual Lobby.');
  }
  const uid = context.auth.uid;
  const me = await personSeat(uid, context.auth.token.name);

  const outcome = await db().runTransaction(async (tx) => {
    const pointer = await tx.get(pointerRef());
    const ids = pointerTables(pointer);
    const snaps = ids.length ? await tx.getAll(...ids.map((id) => db().collection('rooms').doc(id))) : [];
    const now = Date.now();

    // Sort every listed table: live, or stale (closed below), or gone
    const live = [];
    const stale = [];
    snaps.forEach((snap) => {
      if (!snap.exists) return;
      const room = snap.data();
      if (!room.isLobby || room.status === 'finished') return;
      const people = (room.players || []).filter((p) => !p.isBot);
      // A game nobody is playing: bots only (don't drop a newcomer into a
      // game the bots are about to win), or no person has answered in a
      // while (the seats belong to people who closed the app).
      const staleBotsOnly = room.status === 'active' && people.length === 0;
      const abandoned = room.status === 'active' && now - lastPersonActivity(room) > LOBBY_STALE_MS;
      if (staleBotsOnly || abandoned) stale.push(snap.ref);
      else live.push({ id: snap.id, ref: snap.ref, room, people });
    });

    // Already seated at a live table — just go back in
    const mine = live.find((t) => t.people.some((p) => p.userId === uid));
    if (mine) return { roomId: mine.id, needsStart: false };

    // Writes start here (all reads are done)
    stale.forEach((ref) => tx.update(ref, {
      status: 'finished',
      endedAt: admin.firestore.Timestamp.now(),
      endReason: 'lobby_reset',
    }));

    // The fullest table with a free seat, so people play together and
    // emptier overflow tables wind down
    const open = live
      .filter((t) => t.people.length < (t.room.settings?.maxPlayers || 12))
      .sort((a, b) => b.people.length - a.people.length);
    const table = open[0];

    const listIds = live.map((t) => t.id);
    const savePointer = (extraId) => {
      const tables = extraId ? [...listIds, extraId] : listIds;
      const main = pointer.exists ? pointer.data().roomId : null;
      tx.set(pointerRef(), {
        // Keep the main table steady while it's live; else the busiest one
        roomId: tables.includes(main) ? main
          : ([...live].sort((a, b) => b.people.length - a.people.length)[0]?.id || extraId || null),
        tables,
        updatedAt: admin.firestore.Timestamp.now(),
      });
    };

    if (!table) {
      // No table, or every table is full: open a new one
      if (live.length >= LOBBY_MAX_TABLES) {
        throw new functions.https.HttpsError(
          'resource-exhausted',
          'The Casual Lobby is full right now — try again in a minute.'
        );
      }
      const { players } = reconcileBots([me], 'full');
      const newRef = db().collection('rooms').doc();
      const lastGame = snaps.reduce((n, sn) => Math.max(n, (sn.exists && sn.data().gameNumber) || 0), 0);
      tx.set(newRef, newLobbyRoom(players, lastGame + 1));
      savePointer(newRef.id);
      return { roomId: newRef.id, needsStart: true };
    }

    const room = table.room;
    const maxPlayers = room.settings?.maxPlayers || 12;
    let players = [...(room.players || []), me];
    if (players.length > maxPlayers) {
      // Give a bot's seat to the person
      players.splice(players.findIndex((p) => p.isBot), 1);
    }
    if (room.status === 'waiting') players = reconcileBots(players, 'full').players;

    const update = { players };
    if (!room.scores?.[uid]) update[`scores.${uid}`] = emptyScore();
    tx.update(table.ref, update);
    // Save when something changed, or to migrate an older pointer (roomId only)
    if (stale.length || listIds.length !== ids.length || !Array.isArray(pointer.exists && pointer.data().tables)) savePointer(null);

    // A waiting lobby with no countdown running (or one that ran out with
    // nobody left to start it) starts right away.
    const countdownEnd = room.countdownStartedAt
      ? new Date(room.countdownStartedAt).getTime() + (room.countdownDuration || 0) * 1000
      : 0;
    return {
      roomId: table.id,
      needsStart: room.status === 'waiting' && now >= countdownEnd,
      peopleSeated: players.filter((p) => !p.isBot).map((p) => p.userId),
    };
  });

  if (outcome.needsStart) {
    await startLobbyIfWaiting(db().collection('rooms').doc(outcome.roomId));
  }

  // Two or more real people at the table: tell engaged players a live game
  // is on (throttled — see engagement.js). Never blocks or fails the join.
  if (outcome.peopleSeated && outcome.peopleSeated.length >= 2) {
    await engagement.maybeAnnouncePlayNow(outcome.roomId, outcome.peopleSeated)
      .catch((err) => console.error('⚠️ play-now announcement failed:', err.message));
  }
  return { roomId: outcome.roomId };
});

/** Called by clients when a successor lobby's countdown ends (idempotent). */
const startCasualLobby = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'Sign in first.');
  }
  const roomId = data && data.roomId;
  if (!roomId) {
    throw new functions.https.HttpsError('invalid-argument', 'Room ID required');
  }
  const started = await startLobbyIfWaiting(db().collection('rooms').doc(roomId));
  return { started };
});

module.exports = {
  joinCasualLobby,
  startCasualLobby,
  isBotId,
  botPhrases,
  botVotes,
  botProfiles,
  themeFor,
  isLowEffort,
  THEMED_ANSWERS,
  reconcileBots,
  newLobbyRoom,
  startLobbyIfWaiting,
  topUpLobbyBots,
  settleLobbySeats,
  rollLobbyToNextGame,
  LOBBY_MIN_PARTICIPANTS,
  LOBBY_IDLE_ROUNDS,
  LOBBY_STALE_MS,
  LOBBY_MAX_TABLES,
  BOT_ANSWERS,
};
