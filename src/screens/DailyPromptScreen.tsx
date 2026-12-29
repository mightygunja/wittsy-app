/**
 * Daily Prompt — answer one prompt a day on your own time, vote for your
 * three favourite answers, and see yesterday's winners.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  RefreshControl,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../hooks/useAuth';
import { useTheme } from '../hooks/useTheme';
import { Button } from '../components/common/Button';
import { BackButton } from '../components/common/BackButton';
import { SPACING, RADIUS } from '../utils/constants';
import { joinCasualLobby } from '../services/database';
import {
  DAILY_MAX_ANSWER_CHARS,
  DAILY_MAX_VOTES,
  DailyAnswer,
  DailyPromptDay,
  DailyPromptPointer,
  formatTimeUntil,
  getDailyAnswers,
  getDailyDay,
  getMyDailyAnswer,
  shuffleForUser,
  submitDailyAnswer,
  subscribeToDailyDay,
  subscribeToDailyPointer,
  subscribeToMyDailyAnswer,
  subscribeToMyDailyVotes,
  voteDailyAnswer,
} from '../services/dailyPrompt';

export const DailyPromptScreen: React.FC<{ navigation: any }> = ({ navigation }) => {
  const { user } = useAuth();
  const { colors: COLORS } = useTheme();
  const styles = useMemo(() => createStyles(COLORS), [COLORS]);

  const [pointer, setPointer] = useState<DailyPromptPointer | null>(null);
  const [today, setToday] = useState<DailyPromptDay | null>(null);
  const [myAnswer, setMyAnswer] = useState<DailyAnswer | null>(null);
  const [myVotes, setMyVotes] = useState<string[]>([]);
  const [answers, setAnswers] = useState<DailyAnswer[]>([]);
  const [yesterday, setYesterday] = useState<DailyPromptDay | null>(null);
  const [myYesterday, setMyYesterday] = useState<DailyAnswer | null>(null);

  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [votingFor, setVotingFor] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [joiningGame, setJoiningGame] = useState(false);
  const [now, setNow] = useState(Date.now());

  const date = pointer?.date || null;

  useEffect(() => subscribeToDailyPointer(setPointer), []);

  useEffect(() => {
    if (!date) return;
    return subscribeToDailyDay(date, setToday);
  }, [date]);

  useEffect(() => {
    if (!date || !user?.uid) return;
    const a = subscribeToMyDailyAnswer(date, user.uid, setMyAnswer);
    const b = subscribeToMyDailyVotes(date, user.uid, setMyVotes);
    return () => { a(); b(); };
  }, [date, user?.uid]);

  const loadAnswers = useCallback(async () => {
    if (!date) return;
    try {
      setAnswers(await getDailyAnswers(date));
    } catch (e) {
      console.error('Failed to load daily answers:', e);
    }
  }, [date]);

  const loadYesterday = useCallback(async () => {
    const prev = pointer?.prevDate;
    if (!prev) { setYesterday(null); setMyYesterday(null); return; }
    try {
      const [day, mine] = await Promise.all([
        getDailyDay(prev),
        user?.uid ? getMyDailyAnswer(prev, user.uid) : Promise.resolve(null),
      ]);
      setYesterday(day);
      setMyYesterday(mine);
    } catch (e) {
      console.error('Failed to load yesterday:', e);
    }
  }, [pointer?.prevDate, user?.uid]);

  useEffect(() => { loadAnswers(); }, [loadAnswers]);
  useEffect(() => { loadYesterday(); }, [loadYesterday]);

  // Countdown to the next prompt
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([loadAnswers(), loadYesterday()]);
    setRefreshing(false);
  };

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!date || !text) return;
    setSubmitting(true);
    setError('');
    setMessage('');
    try {
      await submitDailyAnswer(date, text);
      setDraft('');
      setEditing(false);
      setMessage('Answer locked in! Now vote for your favourites below.');
      loadAnswers();
    } catch (e: any) {
      setError(e?.message || 'Could not save your answer. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVote = async (answerUid: string) => {
    if (!date || votingFor) return;
    setVotingFor(answerUid);
    setError('');
    try {
      const remaining = await voteDailyAnswer(date, answerUid);
      setMessage(remaining > 0 ? `Vote counted — ${remaining} left today.` : 'All votes used — results tomorrow!');
    } catch (e: any) {
      setError(e?.message || 'Could not count that vote. Please try again.');
    } finally {
      setVotingFor(null);
    }
  };

  const handlePlayLive = async () => {
    if (joiningGame) return;
    setJoiningGame(true);
    try {
      const roomId = await joinCasualLobby();
      navigation.navigate('GameRoom', { roomId });
    } catch (e: any) {
      setError(e?.message || 'The Casual Lobby is unavailable right now.');
    } finally {
      setJoiningGame(false);
    }
  };

  const others = useMemo(
    () => shuffleForUser(answers.filter((a) => a.uid !== user?.uid), `${date}:${user?.uid}`),
    [answers, user?.uid, date]
  );
  const votesLeft = Math.max(0, DAILY_MAX_VOTES - myVotes.length);
  const isOpen = today?.status === 'open';
  const showInput = isOpen && (!myAnswer || editing);
  const canEdit = !!myAnswer && (myAnswer.votes || 0) === 0;

  if (!pointer) {
    return (
      <SafeAreaView style={styles.container} edges={['top']}>
        <ActivityIndicator style={{ marginTop: 80 }} color={COLORS.primary} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <View style={styles.header}>
        <BackButton onPress={() => navigation.goBack()} />
        <Text style={styles.headerTitle}>Daily Prompt</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.text} />}
      >
        {!today ? (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Today's prompt is on its way</Text>
            <Text style={styles.muted}>Check back in a little while — a new prompt opens every day at midnight Eastern.</Text>
          </View>
        ) : (
          <View style={styles.promptCard}>
            <Text style={styles.kicker}>TODAY'S PROMPT</Text>
            <Text style={styles.promptText}>{today.text}</Text>
            <Text style={styles.promptMeta}>
              {today.answerCount} {today.answerCount === 1 ? 'answer' : 'answers'} so far
              {today.closesAtMs ? ` · new prompt in ${formatTimeUntil(today.closesAtMs, now)}` : ''}
            </Text>
          </View>
        )}

        {!!message && <Text style={styles.success}>{message}</Text>}
        {!!error && <Text style={styles.error}>{error}</Text>}

        {today && showInput && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{myAnswer ? 'Change your answer' : 'Your answer'}</Text>
            <TextInput
              style={styles.input}
              value={draft}
              onChangeText={(t) => { setDraft(t); if (error) setError(''); }}
              placeholder="Make the table laugh…"
              placeholderTextColor={COLORS.textMuted}
              maxLength={DAILY_MAX_ANSWER_CHARS}
              multiline
              editable={!submitting}
            />
            <Text style={styles.charCount}>{draft.length}/{DAILY_MAX_ANSWER_CHARS}</Text>
            <Button
              title={myAnswer ? 'Save Answer' : 'Submit Answer'}
              onPress={handleSubmit}
              loading={submitting}
              disabled={!draft.trim()}
              variant="gold"
              fullWidth
            />
            {editing && (
              <TouchableOpacity onPress={() => { setEditing(false); setDraft(''); }} style={{ marginTop: SPACING.sm }}>
                <Text style={[styles.muted, { textAlign: 'center' }]}>Cancel</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {today && myAnswer && !editing && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Your answer</Text>
            <Text style={styles.myAnswer}>“{myAnswer.answer}”</Text>
            <Text style={styles.muted}>
              {isOpen ? 'Results come out tomorrow — check back to see how it did.' : `Final: ${myAnswer.votes || 0} ${(myAnswer.votes || 0) === 1 ? 'vote' : 'votes'}`}
            </Text>
            {isOpen && canEdit && (
              <TouchableOpacity onPress={() => { setEditing(true); setDraft(myAnswer.answer); }} style={{ marginTop: SPACING.sm }}>
                <Text style={styles.link}>Edit answer</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        {today && isOpen && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Vote for the funniest</Text>
            <Text style={styles.muted}>
              {votesLeft > 0 ? `${votesLeft} of ${DAILY_MAX_VOTES} votes left today` : 'All votes used — results tomorrow!'}
            </Text>
            {others.length === 0 ? (
              <Text style={[styles.muted, { marginTop: SPACING.md }]}>No other answers yet — be the first and check back later.</Text>
            ) : (
              others.map((a) => {
                const voted = myVotes.includes(a.uid);
                const disabled = voted || votesLeft === 0 || !!votingFor;
                return (
                  <TouchableOpacity
                    key={a.uid}
                    style={[styles.answerRow, voted && styles.answerRowVoted]}
                    onPress={() => handleVote(a.uid)}
                    disabled={disabled}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.answerText}>{a.answer}</Text>
                    {votingFor === a.uid ? (
                      <ActivityIndicator size="small" color={COLORS.primary} />
                    ) : (
                      <Text style={[styles.heart, !voted && votesLeft === 0 && { opacity: 0.3 }]}>{voted ? '❤️' : '🤍'}</Text>
                    )}
                  </TouchableOpacity>
                );
              })
            )}
          </View>
        )}

        {yesterday && yesterday.status === 'closed' && (
          <View style={styles.card}>
            <Text style={styles.kicker}>YESTERDAY'S WINNERS</Text>
            <Text style={styles.yesterdayPrompt}>{yesterday.text}</Text>
            {yesterday.results.length === 0 ? (
              <Text style={styles.muted}>No votes were cast yesterday.</Text>
            ) : (
              yesterday.results.map((r, i) => (
                <View key={`${r.uid}-${i}`} style={styles.resultRow}>
                  <Text style={styles.medal}>{r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : '🥉'}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.answerText}>{r.answer}</Text>
                    <Text style={styles.muted}>
                      {r.username} · {r.votes} {r.votes === 1 ? 'vote' : 'votes'}{r.coins ? ` · +${r.coins} coins` : ''}
                    </Text>
                  </View>
                </View>
              ))
            )}
            {myYesterday && (
              <Text style={[styles.success, { marginTop: SPACING.sm }]}>
                {myYesterday.rank
                  ? `You placed #${myYesterday.rank} of ${yesterday.answerCount} with ${myYesterday.votes || 0} ${(myYesterday.votes || 0) === 1 ? 'vote' : 'votes'}.`
                  : `Your answer got ${myYesterday.votes || 0} ${(myYesterday.votes || 0) === 1 ? 'vote' : 'votes'}.`}
              </Text>
            )}
          </View>
        )}

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Want a live game?</Text>
          <Text style={styles.muted}>Jump into the Casual Lobby — a game is always running, with bots filling empty seats.</Text>
          <Button
            title="▶ Play Now"
            onPress={handlePlayLive}
            loading={joiningGame}
            fullWidth
            style={{ marginTop: SPACING.md }}
          />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const createStyles = (COLORS: any) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: COLORS.background },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: SPACING.base,
      paddingVertical: SPACING.md,
    },
    headerTitle: { color: COLORS.text, fontSize: 20, fontWeight: '700' },
    content: { padding: SPACING.base, paddingBottom: SPACING['4xl'], maxWidth: 720, width: '100%', alignSelf: 'center' },
    promptCard: {
      backgroundColor: COLORS.backgroundElevated,
      borderRadius: RADIUS.xl,
      padding: SPACING.lg,
      borderWidth: 1,
      borderColor: COLORS.primary,
      marginBottom: SPACING.base,
    },
    kicker: { color: COLORS.gold, fontSize: 12, fontWeight: '800', letterSpacing: 1.5, marginBottom: SPACING.sm },
    promptText: { color: COLORS.text, fontSize: 22, fontWeight: '700', lineHeight: 30 },
    promptMeta: { color: COLORS.textSecondary, fontSize: 13, marginTop: SPACING.md },
    card: {
      backgroundColor: COLORS.surface,
      borderRadius: RADIUS.lg,
      padding: SPACING.base,
      marginBottom: SPACING.base,
      borderWidth: 1,
      borderColor: COLORS.border,
    },
    cardTitle: { color: COLORS.text, fontSize: 16, fontWeight: '700', marginBottom: SPACING.sm },
    muted: { color: COLORS.textSecondary, fontSize: 13, lineHeight: 18 },
    input: {
      backgroundColor: COLORS.background,
      color: COLORS.text,
      borderRadius: RADIUS.md,
      borderWidth: 1,
      borderColor: COLORS.border,
      padding: SPACING.md,
      fontSize: 16,
      minHeight: 70,
      textAlignVertical: 'top',
    },
    charCount: { color: COLORS.textMuted, fontSize: 12, textAlign: 'right', marginVertical: SPACING.xs },
    myAnswer: { color: COLORS.text, fontSize: 18, fontWeight: '600', marginBottom: SPACING.sm },
    link: { color: COLORS.primary, fontWeight: '600' },
    answerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: COLORS.background,
      borderRadius: RADIUS.md,
      padding: SPACING.md,
      marginTop: SPACING.sm,
      borderWidth: 1,
      borderColor: COLORS.border,
    },
    answerRowVoted: { borderColor: COLORS.primary, backgroundColor: COLORS.surfaceActive },
    answerText: { color: COLORS.text, fontSize: 15, flex: 1, marginRight: SPACING.sm },
    heart: { fontSize: 20 },
    yesterdayPrompt: { color: COLORS.text, fontSize: 15, fontWeight: '600', marginBottom: SPACING.md },
    resultRow: { flexDirection: 'row', alignItems: 'center', marginBottom: SPACING.md },
    medal: { fontSize: 24, marginRight: SPACING.md },
    success: { color: COLORS.success, fontSize: 14, marginBottom: SPACING.md },
    error: { color: COLORS.error, fontSize: 14, marginBottom: SPACING.md },
  });

export default DailyPromptScreen;
