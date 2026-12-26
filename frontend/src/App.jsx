import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { computeInningsScore, getBallBadge } from './utils/score.js';
import AuthBar from './components/AuthBar.jsx';
import PredictionPanel from './components/PredictionPanel.jsx';
import LeaderboardPanel from './components/LeaderboardPanel.jsx';
import LiveChatPanel from './components/LiveChatPanel.jsx';
import AskMatchPanel from './components/AskMatchPanel.jsx';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');
const DEFAULT_MATCH_ID = 'demo';
const TOKEN_KEY = 'krikbuzz_auth_token';
const USER_KEY = 'krikbuzz_auth_user';

function loadStoredUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function getWebSocketUrl(matchId, since, token) {
  const envWs = (import.meta.env.VITE_WS_URL || '').replace(/\/+$/, '');
  const query = new URLSearchParams({ matchId, since: String(since), channels: 'all' });
  if (token) {
    query.set('token', token);
  }
  if (envWs) {
    return `${envWs}?${query.toString()}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?${query.toString()}`;
}

export default function App() {
  const [matches, setMatches] = useState([]);
  const [selectedMatchId, setSelectedMatchId] = useState(DEFAULT_MATCH_ID);
  const [balls, setBalls] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState('connecting'); // connecting | live | reconnecting | offline
  const [errorMessage, setErrorMessage] = useState('');
  const [loading, setLoading] = useState(true);

  // Day 3 state: Auth, Prediction, Leaderboard, Live Chat
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || '');
  const [user, setUser] = useState(loadStoredUser);
  const [prediction, setPrediction] = useState(null);
  const [predictionHistory, setPredictionHistory] = useState([]);
  const [myPrediction, setMyPrediction] = useState(null);
  const [predictionError, setPredictionError] = useState('');
  const [submittingPrediction, setSubmittingPrediction] = useState(false);
  const [leaderboard, setLeaderboard] = useState([]);
  const [leaderboardLoading, setLeaderboardLoading] = useState(true);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatError, setChatError] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [completedInfo, setCompletedInfo] = useState(null);

  const lastSeqRef = useRef(0);
  const seenSeqsRef = useRef(new Set());
  const seenChatIdsRef = useRef(new Set());
  const activeMatchRef = useRef(selectedMatchId);
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);

  const handleAuthSuccess = useCallback((newToken, newUser) => {
    localStorage.setItem(TOKEN_KEY, newToken);
    localStorage.setItem(USER_KEY, JSON.stringify(newUser));
    setToken(newToken);
    setUser(newUser);
    setChatError('');
    setPredictionError('');
  }, []);

  const handleLogout = useCallback(() => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    setToken('');
    setUser(null);
    setMyPrediction(null);
  }, []);

  const handleSessionExpired = useCallback(
    (message = 'Your session expired. Please sign in again.') => {
      handleLogout();
      setErrorMessage(message);
    },
    [handleLogout]
  );

  const fetchLeaderboard = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/leaderboard?limit=20`);
      if (!res.ok) return;
      const data = await res.json();
      setLeaderboard(Array.isArray(data.leaderboard) ? data.leaderboard : []);
    } catch {
      // Non-fatal
    } finally {
      setLeaderboardLoading(false);
    }
  }, []);

  // Load initial Day 3 data: prediction, leaderboard, chat history
  useEffect(() => {
    let active = true;
    seenChatIdsRef.current = new Set();
    setChatMessages([]);
    setChatError('');
    setPredictionError('');

    async function loadDay3Data() {
      try {
        const [predRes, chatRes] = await Promise.all([
          fetch(`${API_BASE}/api/matches/${encodeURIComponent(selectedMatchId)}/prediction`),
          fetch(`${API_BASE}/api/matches/${encodeURIComponent(selectedMatchId)}/chat?limit=50`),
        ]);

        if (!active) return;

        if (predRes.ok) {
          const predData = await predRes.json();
          setPrediction(predData.prediction || null);
          setPredictionHistory(Array.isArray(predData.history) ? predData.history : []);
        }

        if (chatRes.ok) {
          const chatData = await chatRes.json();
          const msgs = Array.isArray(chatData.messages) ? chatData.messages : [];
          for (const m of msgs) seenChatIdsRef.current.add(m.id);
          setChatMessages(msgs);
        }
      } catch {
        // Non-fatal; scoreboard continues to operate
      }
    }

    loadDay3Data();
    fetchLeaderboard();

    return () => {
      active = false;
    };
  }, [selectedMatchId, fetchLeaderboard]);

  // Load logged-in user's prediction for the active match
  useEffect(() => {
    if (!token) {
      setMyPrediction(null);
      return;
    }
    let active = true;
    fetch(`${API_BASE}/api/matches/${encodeURIComponent(selectedMatchId)}/predictions/me`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (res.status === 401) {
          if (active) handleSessionExpired();
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then((data) => {
        if (active && data) setMyPrediction(data.prediction || null);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [selectedMatchId, token, handleSessionExpired]);

  const handleSubmitPrediction = useCallback(
    async (predictedWinner) => {
      if (!token) return;
      setSubmittingPrediction(true);
      setPredictionError('');
      try {
        const res = await fetch(
          `${API_BASE}/api/matches/${encodeURIComponent(selectedMatchId)}/predictions/user`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ predictedWinner }),
          }
        );
        const data = await res.json();
        if (res.status === 401) {
          handleSessionExpired('Your session expired. Please sign in again to predict.');
          return;
        }
        if (!res.ok) {
          throw new Error(data?.error || 'Could not submit prediction');
        }
        setMyPrediction(data.prediction);
        fetchLeaderboard();
      } catch (err) {
        setPredictionError(err.message || 'Could not submit prediction');
      } finally {
        setSubmittingPrediction(false);
      }
    },
    [selectedMatchId, token, fetchLeaderboard, handleSessionExpired]
  );

  const handleSendChat = useCallback(
    async (text) => {
      if (!token) {
        setChatError('Please sign in to send messages.');
        return false;
      }
      setSendingChat(true);
      setChatError('');
      try {
        const res = await fetch(
          `${API_BASE}/api/matches/${encodeURIComponent(selectedMatchId)}/chat`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ message: text }),
          }
        );
        const data = await res.json();
        if (res.status === 401) {
          handleSessionExpired('Your session expired. Please sign in again to chat.');
          return false;
        }
        if (!res.ok) {
          throw new Error(data?.error || 'Message could not be sent');
        }
        if (data.message && !seenChatIdsRef.current.has(data.message.id)) {
          seenChatIdsRef.current.add(data.message.id);
          setChatMessages((prev) => [...prev, data.message]);
        }
        return true;
      } catch (err) {
        setChatError(err.message || 'Message could not be sent');
        return false;
      } finally {
        setSendingChat(false);
      }
    },
    [selectedMatchId, token, handleSessionExpired]
  );

  // Fetch initial available matches from REST API
  useEffect(() => {
    let active = true;

    async function fetchMatches() {
      try {
        const res = await fetch(`${API_BASE}/api/matches`);
        if (!res.ok) {
          throw new Error(`Failed to load matches (${res.status})`);
        }
        const data = await res.json();
        if (!active) return;

        const list = Array.isArray(data.matches) ? data.matches : [];
        setMatches(list);
        if (list.length > 0) {
          setSelectedMatchId((prev) =>
            list.some((m) => m.id === prev) ? prev : list[0].id
          );
        }
        setErrorMessage('');
      } catch (err) {
        if (!active) return;
        setErrorMessage(err.message || 'Unable to reach Krikbuzz Live API');
      } finally {
        if (active) setLoading(false);
      }
    }

    fetchMatches();
    return () => {
      active = false;
    };
  }, []);

  // Manage WebSocket connection + auto-reconnect + missed-ball replay
  useEffect(() => {
    let isUnmounted = false;

    // Only reset ball history when switching to a different match.
    // Token changes (login/logout) reconnect from lastSeqRef.current without wiping live state.
    if (activeMatchRef.current !== selectedMatchId) {
      activeMatchRef.current = selectedMatchId;
      lastSeqRef.current = 0;
      seenSeqsRef.current = new Set();
      reconnectAttemptRef.current = 0;
      setBalls([]);
      setCompletedInfo(null);
    }
    setConnectionStatus('connecting');

    function appendBallIfNew(incomingBall) {
      if (!incomingBall || typeof incomingBall.seq !== 'number') return;
      if (seenSeqsRef.current.has(incomingBall.seq)) return;

      seenSeqsRef.current.add(incomingBall.seq);
      if (incomingBall.seq > lastSeqRef.current) {
        lastSeqRef.current = incomingBall.seq;
      }

      setBalls((prev) => {
        const next = [...prev, incomingBall];
        next.sort((a, b) => a.seq - b.seq);
        return next;
      });
    }

    function connect() {
      if (isUnmounted) return;

      const since = lastSeqRef.current;
      const wsUrl = getWebSocketUrl(selectedMatchId, since, token);
      setConnectionStatus(reconnectAttemptRef.current > 0 ? 'reconnecting' : 'connecting');

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (isUnmounted) {
          ws.close();
          return;
        }
        reconnectAttemptRef.current = 0;
        setConnectionStatus('live');
        setErrorMessage('');
      };

      ws.onmessage = (event) => {
        if (isUnmounted) return;
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === 'ball' && payload.ball) {
            appendBallIfNew({ ...payload.ball, seq: payload.seq ?? payload.ball.seq });
          } else if (payload.type === 'commentary' && typeof payload.seq === 'number') {
            setBalls((prev) =>
              prev.map((b) =>
                b.seq === payload.seq
                  ? {
                      ...b,
                      aiCommentary: payload.commentary,
                      commentarySource: payload.commentarySource || 'ai',
                      commentaryGeneratedAt: payload.generatedAt || new Date().toISOString(),
                    }
                  : b
              )
            );
          } else if (payload.type === 'prediction' && payload.prediction) {
            const nextPred = payload.prediction;
            setPrediction(nextPred);
            if (nextPred.isMatchComplete || nextPred.matchStatus === 'completed') {
              setCompletedInfo({
                isMatchComplete: true,
                winnerTeam: nextPred.winnerTeam || null,
                winnerName: nextPred.winnerName || null,
                resultSummary: nextPred.resultSummary || '',
              });
            }
            setPredictionHistory((prev) => {
              const entry = {
                innings: nextPred.innings,
                over: nextPred.over,
                teamAWinProb: nextPred.teamAWinProb,
                teamBWinProb: nextPred.teamBWinProb,
                projectedScore: nextPred.projectedScore,
                summary: nextPred.summary,
              };
              const idx = prev.findIndex(
                (p) => p.innings === entry.innings && p.over === entry.over
              );
              if (idx >= 0) {
                const updated = [...prev];
                updated[idx] = { ...updated[idx], ...entry };
                return updated;
              }
              return [...prev, entry].slice(-12);
            });
          } else if (payload.type === 'demo_cycle_started') {
            setCompletedInfo(null);
            setBalls([]);
            setPrediction(null);
            setPredictionHistory([]);
            seenSeqsRef.current = new Set();
            setMatches((prev) =>
              prev.map((m) =>
                m.id === selectedMatchId
                  ? { ...m, status: 'live', resultSummary: '', currentInnings: 1 }
                  : m
              )
            );
          } else if (payload.type === 'match_completed') {
            setCompletedInfo({
              isMatchComplete: true,
              winnerTeam: payload.winnerTeam || null,
              winnerName: payload.winnerName || null,
              resultSummary: payload.resultSummary || '',
            });
            setMatches((prev) =>
              prev.map((m) =>
                m.id === selectedMatchId
                  ? { ...m, status: 'completed', resultSummary: payload.resultSummary || m.resultSummary }
                  : m
              )
            );
          } else if (payload.type === 'chat' && payload.message) {
            const msg = payload.message;
            if (msg.id && !seenChatIdsRef.current.has(msg.id)) {
              seenChatIdsRef.current.add(msg.id);
              setChatMessages((prev) => [...prev, msg]);
            }
          } else if (payload.type === 'chat_error') {
            setChatError(payload.error || 'Chat message rejected.');
          } else if (payload.type === 'error') {
            setErrorMessage(payload.error || 'WebSocket error');
          }
        } catch {
          // Ignore malformed messages safely
        }
      };

      ws.onerror = () => {
        if (isUnmounted) return;
        setConnectionStatus('reconnecting');
      };

      ws.onclose = () => {
        if (isUnmounted) return;
        setConnectionStatus('reconnecting');
        const delayMs = Math.min(1000 * 2 ** reconnectAttemptRef.current, 8000);
        reconnectAttemptRef.current += 1;
        reconnectTimerRef.current = setTimeout(connect, delayMs);
      };
    }

    connect();

    return () => {
      isUnmounted = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [selectedMatchId, token]);

  const currentMatch = useMemo(
    () => matches.find((m) => m.id === selectedMatchId) || null,
    [matches, selectedMatchId]
  );

  const latestBall = balls.length > 0 ? balls[balls.length - 1] : null;
  const activeInnings = latestBall?.innings ?? currentMatch?.currentInnings ?? 1;

  const score = useMemo(
    () => computeInningsScore(balls, activeInnings),
    [balls, activeInnings]
  );

  const battingTeam =
    currentMatch && (activeInnings % 2 === 1 ? currentMatch.teamA : currentMatch.teamB);
  const bowlingTeam =
    currentMatch && (activeInnings % 2 === 1 ? currentMatch.teamB : currentMatch.teamA);

  const recentBalls = useMemo(() => [...balls].slice(-12).reverse(), [balls]);
  const currentStripBalls = useMemo(() => [...balls].slice(-10), [balls]);

  const isMatchCompleted = Boolean(
    completedInfo?.isMatchComplete ||
      prediction?.isMatchComplete ||
      prediction?.matchStatus === 'completed' ||
      currentMatch?.status === 'completed'
  );
  const resultSummary =
    completedInfo?.resultSummary ||
    prediction?.resultSummary ||
    currentMatch?.resultSummary ||
    '';

  const statusLabel = isMatchCompleted
    ? 'MATCH COMPLETED'
    : connectionStatus === 'live'
      ? 'LIVE'
      : connectionStatus === 'reconnecting'
        ? 'RECONNECTING'
        : 'CONNECTING';
  const pillStatusClass = isMatchCompleted ? 'completed' : connectionStatus;

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">K</span>
          <div>
            <h1 className="brand-title">KRIKBUZZ LIVE</h1>
            <p className="brand-sub">Real-Time Match Centre</p>
          </div>
        </div>

        <div className="topbar-right">
          {matches.length > 1 && (
            <select
              className="match-select"
              value={selectedMatchId}
              onChange={(e) => setSelectedMatchId(e.target.value)}
              aria-label="Select match"
            >
              {matches.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          )}
          <div
            className={`status-pill status-${pillStatusClass}`}
            role="status"
            aria-live="polite"
            aria-label={`Connection status: ${statusLabel}`}
          >
            <span className="status-dot" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
          <AuthBar
            user={user}
            onAuthSuccess={handleAuthSuccess}
            onLogout={handleLogout}
          />
        </div>
      </header>

      <main className="container">
        {errorMessage && (
          <div className="banner-error" role="alert">
            {errorMessage}
          </div>
        )}

        <section className="scoreboard-card" aria-label="Live Scoreboard">
          <div className="match-meta">
            <span className="meta-format">{currentMatch?.format || 'MATCH'}</span>
            <span className="meta-dot">•</span>
            <span>{currentMatch?.title || 'Loading match...'}</span>
            {currentMatch?.venue && (
              <>
                <span className="meta-dot">•</span>
                <span>{currentMatch.venue}</span>
              </>
            )}
          </div>

          {isMatchCompleted && resultSummary && (
            <div className="result-banner" role="status">
              <span className="result-badge">RESULT</span>
              <span className="result-text">{resultSummary}</span>
            </div>
          )}

          <div className="score-hero">
            <div className="team-block">
              <div className="team-code">
                {battingTeam?.shortName || 'BAT'}
                <span className="innings-tag">INNINGS {activeInnings}</span>
              </div>
              <div className="score-figure">
                {score.totalRuns}
                <span className="score-sep">/</span>
                {score.wickets}
              </div>
              <div className="team-sub">
                {battingTeam?.name || (loading ? 'Loading...' : '—')}
                {bowlingTeam ? ` vs ${bowlingTeam.name}` : ''}
              </div>
            </div>

            <div className="stats-grid">
              <div className="stat-box">
                <span className="stat-label">OVERS</span>
                <span className="stat-value">{score.overs}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">RUN RATE</span>
                <span className="stat-value">{score.runRate}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">
                  {prediction?.requiredRunRate !== null && prediction?.requiredRunRate !== undefined
                    ? 'REQ RATE'
                    : 'EXTRAS'}
                </span>
                <span className="stat-value">
                  {prediction?.requiredRunRate !== null && prediction?.requiredRunRate !== undefined
                    ? Number(prediction.requiredRunRate).toFixed(2)
                    : score.extras}
                </span>
              </div>
              <div className="stat-box">
                <span className="stat-label">
                  {prediction?.target !== null && prediction?.target !== undefined
                    ? 'TARGET'
                    : 'LAST SEQ'}
                </span>
                <span className="stat-value">
                  {prediction?.target !== null && prediction?.target !== undefined
                    ? prediction.target
                    : `#${lastSeqRef.current}`}
                </span>
              </div>
            </div>
          </div>

          {latestBall && (
            <div className="crease-bar">
              <div>
                <span className="crease-label">STRIKER</span>
                <span className="crease-name">{latestBall.striker}</span>
              </div>
              <div>
                <span className="crease-label">BOWLER</span>
                <span className="crease-name">{latestBall.bowler}</span>
              </div>
            </div>
          )}

          <div className="timeline">
            <span className="timeline-label">RECENT BALLS</span>
            <div className="timeline-chips">
              {currentStripBalls.length === 0 ? (
                <span className="muted">Waiting for deliveries...</span>
              ) : (
                currentStripBalls.map((ball) => {
                  const badge = getBallBadge(ball);
                  return (
                    <span
                      key={ball.seq}
                      className={`chip chip-${badge.variant}`}
                      title={`Seq #${ball.seq} — Over ${ball.over}.${ball.ballInOver}`}
                    >
                      {badge.label}
                    </span>
                  );
                })
              )}
            </div>
          </div>
        </section>

        <div className="day3-grid">
          <div className="day3-main">
            <PredictionPanel
              prediction={prediction}
              history={predictionHistory}
              currentMatch={currentMatch}
              myPrediction={myPrediction}
              isAuthenticated={Boolean(user && token)}
              isMatchCompleted={isMatchCompleted}
              resultSummary={resultSummary}
              onSubmitPrediction={handleSubmitPrediction}
              predictionError={predictionError}
              submittingPrediction={submittingPrediction}
            />

            <AskMatchPanel
              matchId={selectedMatchId}
              matchTitle={currentMatch?.title}
              token={token}
            />

            <section className="feed-card" aria-label="Ball-by-Ball Commentary">
          <div className="feed-header">
            <h2>Ball-by-Ball Commentary</h2>
            <span className="feed-count">{balls.length} deliveries received</span>
          </div>

          {recentBalls.length === 0 ? (
            <div className="empty-state">
              {loading
                ? 'Connecting to live match feed...'
                : 'No deliveries yet. Waiting for the next ball from the simulator.'}
            </div>
          ) : (
            <ul className="ball-list">
              {recentBalls.map((ball) => {
                const badge = getBallBadge(ball);
                return (
                  <li key={ball.seq} className="ball-row">
                    <div className="ball-left">
                      <span className="ball-over">
                        {ball.over}.{ball.ballInOver}
                      </span>
                      <span className={`chip chip-${badge.variant}`}>{badge.label}</span>
                    </div>
                    <div className="ball-body">
                      <p className="ball-commentary">
                        {ball.aiCommentary || ball.commentary}
                      </p>
                      <div className="ball-meta">
                        {ball.aiCommentary && (
                          <span className={`ai-badge ai-badge-${ball.commentarySource || 'ai'}`}>
                            {ball.commentarySource === 'ai' ? 'AI' : 'CONTEXT'}
                          </span>
                        )}
                        <span>Seq #{ball.seq}</span>
                        <span>•</span>
                        <span>
                          {ball.bowler} to {ball.striker}
                        </span>
                        {!ball.isLegal && (
                          <>
                            <span>•</span>
                            <span className="tag-illegal">ILLEGAL ({ball.extraType})</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="ball-score-after">
                      {ball.totalScoreAfterBall}/{ball.wicketsAfterBall}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
          </div>

          <aside className="day3-side">
            <LiveChatPanel
              messages={chatMessages}
              isAuthenticated={Boolean(user && token)}
              onSendMessage={handleSendChat}
              chatError={chatError}
              sending={sendingChat}
            />

            <LeaderboardPanel entries={leaderboard} loading={leaderboardLoading} />
          </aside>
        </div>
      </main>
    </div>
  );
}
