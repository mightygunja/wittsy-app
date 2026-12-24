/**
 * Content filter for user-generated phrases.
 *
 * Two gates:
 * - isCleanForPublic(text): may this be persisted to a PUBLIC surface (the
 *   community starred-phrases gallery, prompt submissions)? Any hit fails.
 * - cleanForTable(text): what may be shown to the other players at a table,
 *   who are often strangers (Casual Lobby, Quick Match)? Blocked words are
 *   masked with asterisks; an answer that sexualizes minors, is mostly
 *   masked, or hides a blocked word with spacing tricks is dropped (null).
 *
 * Matching is per word on a normalized form (lowercased, common leetspeak
 * collapsed, simple plural/verb endings stripped), so innocent words that
 * merely contain a blocked one ("therapist", "basement", "Scunthorpe") pass.
 * Spaced-out evasions ("p u s s y", "p.u.s.s.y") are re-joined and checked.
 */

// Explicit sexual terms.
const SEXUAL_WORDS = [
  'anal', 'anus', 'blowjob', 'boner', 'boob', 'boobs', 'bukkake', 'clit', 'cock',
  'creampie', 'cum', 'cumshot', 'deepthroat', 'dick', 'dildo', 'ejaculate', 'erection',
  'fap', 'fellatio', 'gangbang', 'handjob', 'hentai', 'horny', 'jerkoff', 'jizz',
  'masturbate', 'masturbating', 'masturbation', 'milf', 'nude', 'nudes', 'orgasm', 'orgy',
  'penis', 'porn', 'porno', 'pornhub', 'pussy', 'pussies', 'queef', 'rimjob', 'semen',
  'sex', 'sexy', 'sexting', 'sexual', 'slut', 'threesome', 'tits', 'titties', 'vagina',
  'wank', 'whore', 'bdsm', 'nsfw', 'thot', 'skank', 'twat', 'butthole', 'molest',
  'molested', 'molester', 'molesting', 'incest', 'pedo', 'pedophile', 'paedophile',
  'pedophilia', 'rape', 'raped', 'rapes', 'raping', 'rapist',
];

// Slurs (unambiguous ones).
const SLURS = [
  'fag', 'faggot', 'fags', 'kike', 'nigga', 'nigger', 'negro', 'retard', 'retarded',
  'retards', 'spic', 'tranny', 'trannies', 'shemale', 'chink', 'gook', 'wetback',
  'beaner', 'coon', 'dyke', 'raghead', 'towelhead',
];

// Strong profanity and self-harm, plus common Dutch/German explicit terms.
const OTHER_WORDS = [
  'fuck', 'fucked', 'fucker', 'fucking', 'motherfucker', 'shit', 'shitty', 'asshole',
  'bitch', 'bitches', 'cunt', 'kys',
  'geil', 'hoer', 'kanker', 'neuken', 'ficken',
];

const BLOCKED_WORDS = [...SEXUAL_WORDS, ...SLURS, ...OTHER_WORDS];
const BLOCKED_SET = new Set(BLOCKED_WORDS);
const SEXUAL_SET = new Set(SEXUAL_WORDS);

// Word families caught by prefix (every word that starts with these is blocked).
const BLOCKED_PREFIXES = ['fuck', 'motherf', 'cunt', 'nigg', 'faggot', 'shitt', 'bullshit', 'dickhead', 'pedophil'];

// Any sexual term next to one of these words removes the whole answer.
const MINOR_WORDS = new Set([
  'kid', 'kids', 'kiddo', 'kiddie', 'kiddies', 'child', 'children', 'childs', 'minor',
  'minors', 'baby', 'babies', 'toddler', 'toddlers', 'infant', 'preteen', 'underage',
  'teen', 'teens', 'teenager', 'teenagers', 'boy', 'boys', 'girl', 'girls', 'loli',
  'schoolgirl', 'schoolboy', 'daughter', 'son', 'niece', 'nephew', 'student', 'students',
]);

const BLOCKED_PHRASES = ['kill yourself', 'kill urself', 'kill your self', 'go die'];

const LEET_MAP = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };

/** Lowercase, collapse leetspeak, keep letters only. */
function normalizeWord(word) {
  return String(word || '')
    .toLowerCase()
    .replace(/[0134578@$!]/g, (c) => LEET_MAP[c] || c)
    .replace(/[^a-z]/g, '');
}

/** Collapse elongation ("fuuuuck" → "fuck", "sexxx" → "sex"). */
const squeeze = (w) => w.replace(/(.)\1{2,}/g, '$1').replace(/(.)\1+$/g, '$1');

/** Candidate base forms of a word: as-is, squeezed, and with simple endings stripped. */
function forms(word) {
  const out = new Set();
  [word, squeeze(word)].forEach((w) => {
    if (!w) return;
    out.add(w);
    ['ing', 'ers', 'er', 'ed', 'es', 's'].forEach((end) => {
      if (w.length > end.length + 2 && w.endsWith(end)) out.add(w.slice(0, -end.length));
    });
  });
  return [...out];
}

function isBlockedWord(word) {
  if (!word) return false;
  return forms(word).some((f) => BLOCKED_SET.has(f) || BLOCKED_PREFIXES.some((p) => f.startsWith(p)));
}

function isSexualWord(word) {
  return forms(word).some((f) => SEXUAL_SET.has(f));
}

/** Normalized words, with runs of single letters re-joined ("p u s s y" → "pussy"). */
function words(text) {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/[0134578@$!]/g, (c) => LEET_MAP[c] || c)
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  let run = '';
  raw.forEach((w) => {
    if (w.length === 1) { run += w; return; }
    if (run) { out.push(run); run = ''; }
    out.push(w);
  });
  if (run) out.push(run);
  return out;
}

function hasBlockedPhrase(text) {
  const flat = ` ${words(text).join(' ')} `;
  return BLOCKED_PHRASES.some((p) => flat.includes(` ${p} `));
}

function sexualizesMinors(list) {
  return list.some(isSexualWord) && list.some((w) => MINOR_WORDS.has(w) || MINOR_WORDS.has(squeeze(w)));
}

/**
 * Returns true when the text is acceptable for public display.
 */
function isCleanForPublic(text) {
  const list = words(text);
  if (list.some(isBlockedWord)) return false;
  if (hasBlockedPhrase(text)) return false;
  return true;
}

/**
 * The version of an answer that may be shown at a table: blocked words are
 * masked with asterisks. Returns null when the answer must not be shown at
 * all — it sexualizes minors, tells someone to kill themselves, is mostly
 * blocked words, or hides a blocked word with spacing tricks.
 */
function cleanForTable(text) {
  const original = String(text || '');
  const list = words(original);
  if (list.length === 0) return original;
  if (sexualizesMinors(list) || hasBlockedPhrase(original)) return null;

  let masked = 0;
  let total = 0;
  const out = original.split(/(\s+)/).map((token) => {
    if (!token || /^\s+$/.test(token)) return token;
    const w = normalizeWord(token);
    if (!w) return token;
    total++;
    if (isBlockedWord(w)) {
      masked++;
      return '*'.repeat(Math.max(3, token.length));
    }
    return token;
  }).join('');

  if (masked > 0 && masked * 2 >= total) return null;   // nothing worth showing is left
  if (!isCleanForPublic(out.replace(/\*+/g, ' '))) return null; // spaced-out evasion survived masking
  return out;
}

module.exports = { isCleanForPublic, cleanForTable, BLOCKED_WORDS };
