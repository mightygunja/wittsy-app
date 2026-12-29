/**
 * Daily Prompt client service.
 *
 * One prompt a day, answered on your own time; votes for up to three
 * favourite answers; results (and coins for the top three) the next day.
 * Clients only read — answers and votes go through Cloud Functions, which
 * validate, filter, and count them (see functions/dailyPrompt.js).
 */

import { collection, doc, getDoc, getDocs, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { firestore, functions } from './firebase';
import { analytics } from './analytics';

export const DAILY_MAX_VOTES = 3;
export const DAILY_MAX_ANSWER_CHARS = 80;

export interface DailyPromptPointer {
  date: string | null;
  prevDate: string | null;
}

export interface DailyPromptResult {
  uid: string;
  username: string;
  answer: string;
  votes: number;
  rank: number;
  coins?: number;
}

export interface DailyPromptDay {
  date: string;
  text: string;
  category?: string | null;
  status: 'open' | 'closed';
  answerCount: number;
  closesAtMs: number | null;
  results: DailyPromptResult[];
}

export interface DailyAnswer {
  uid: string;
  username: string;
  avatarConfig?: any;
  answer: string;
  votes: number;
  rank?: number;
}

const toMs = (v: any): number | null =>
  !v ? null : typeof v.toMillis === 'function' ? v.toMillis() : new Date(v).getTime() || null;

const toDay = (id: string, d: any): DailyPromptDay => ({
  date: id,
  text: d.text || '',
  category: d.category || null,
  status: d.status === 'closed' ? 'closed' : 'open',
  answerCount: d.answerCount || 0,
  closesAtMs: toMs(d.closesAt),
  results: Array.isArray(d.results) ? d.results : [],
});

/** Live pointer to today's and yesterday's prompt dates. */
export const subscribeToDailyPointer = (callback: (p: DailyPromptPointer) => void): (() => void) =>
  onSnapshot(
    doc(firestore, 'config', 'dailyPrompt'),
    (snap) => {
      const d = snap.exists() ? snap.data() : {};
      callback({ date: (d as any).date || null, prevDate: (d as any).prevDate || null });
    },
    () => callback({ date: null, prevDate: null })
  );

/** Live view of one day's prompt doc. */
export const subscribeToDailyDay = (date: string, callback: (day: DailyPromptDay | null) => void): (() => void) =>
  onSnapshot(
    doc(firestore, 'dailyPrompts', date),
    (snap) => callback(snap.exists() ? toDay(snap.id, snap.data()) : null),
    () => callback(null)
  );

/** Live view of my own answer for a day (null if I haven't answered). */
export const subscribeToMyDailyAnswer = (
  date: string,
  uid: string,
  callback: (answer: DailyAnswer | null) => void
): (() => void) =>
  onSnapshot(
    doc(firestore, 'dailyPrompts', date, 'answers', uid),
    (snap) => callback(snap.exists() ? (snap.data() as DailyAnswer) : null),
    () => callback(null)
  );

/** Live list of which answers I've voted for today. */
export const subscribeToMyDailyVotes = (
  date: string,
  uid: string,
  callback: (targets: string[]) => void
): (() => void) =>
  onSnapshot(
    doc(firestore, 'dailyPrompts', date, 'voters', uid),
    (snap) => callback(snap.exists() ? ((snap.data() as any).targets || []) : []),
    () => callback([])
  );

/** Other people's answers for a day (most recent 200). */
export const getDailyAnswers = async (date: string): Promise<DailyAnswer[]> => {
  const snap = await getDocs(
    query(collection(firestore, 'dailyPrompts', date, 'answers'), orderBy('createdAt', 'desc'), limit(200))
  );
  return snap.docs.map((d) => d.data() as DailyAnswer);
};

export const getDailyDay = async (date: string): Promise<DailyPromptDay | null> => {
  const snap = await getDoc(doc(firestore, 'dailyPrompts', date));
  return snap.exists() ? toDay(snap.id, snap.data()) : null;
};

export const getMyDailyAnswer = async (date: string, uid: string): Promise<DailyAnswer | null> => {
  const snap = await getDoc(doc(firestore, 'dailyPrompts', date, 'answers', uid));
  return snap.exists() ? (snap.data() as DailyAnswer) : null;
};

export const submitDailyAnswer = async (date: string, answer: string): Promise<void> => {
  await httpsCallable(functions, 'submitDailyAnswer')({ date, answer });
  analytics.logEvent('daily_prompt_answered', { date, length: answer.length });
};

export const voteDailyAnswer = async (date: string, answerUid: string): Promise<number> => {
  const res = await httpsCallable<{ date: string; answerUid: string }, { remaining: number }>(
    functions,
    'voteDailyAnswer'
  )({ date, answerUid });
  analytics.logEvent('daily_prompt_voted', { date });
  return res.data.remaining;
};

/** Stable per-user shuffle, so the vote list doesn't jump around between loads. */
export const shuffleForUser = <T extends { uid: string }>(items: T[], seed: string): T[] => {
  const hash = (s: string) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  return [...items].sort((a, b) => hash(seed + a.uid) - hash(seed + b.uid));
};

/** Human-readable "5h 12m" until a timestamp. */
export const formatTimeUntil = (targetMs: number | null, now = Date.now()): string => {
  if (!targetMs) return '';
  const diff = Math.max(0, targetMs - now);
  const h = Math.floor(diff / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};
