import React, { useEffect, useMemo, useRef, useState } from 'react';
import { computeInningsScore, getBallBadge } from './utils/score.js';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '';
const DEFAULT_MATCH_ID = 'demo';

function getWebSocketUrl(matchId, since) {
  const envWs = import.meta.env.VITE_WS_URL;
  if (envWs) {
    return `${envWs}?matchId=${encodeURIComponent(matchId)}&since=${since}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`;
}

export default function App() {
  const [matches, setMatches] = useState([]);
  const [selectedMatchId, setSelectedMatchId] = useState(DEFAULT_MATCH_ID);
  const [balls, setBalls] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState('connecting'); // connecting | live | reconnecting | offline
  const [errorMessage, setErrorMessage] = useState('');
  const [loading, setLoading] = useState(true);

  const lastSeqRef = useRef(0);
  const seenSeqsRef = useRef(new Set());
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptRef = useRef(0);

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
        if (list.length > 0 && !list.some((m) => m.id === selectedMatchId)) {
          setSelectedMatchId(list[0].id);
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
  }, [selectedMatchId]);

  // Manage WebSocket connection + auto-reconnect + missed-ball replay
  useEffect(() => {
    let isUnmounted = false;

    // Reset state when switching matches
    lastSeqRef.current = 0;
    seenSeqsRef.current = new Set();
    setBalls([]);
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
      const wsUrl = getWebSocketUrl(selectedMatchId, since);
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
  }, [selectedMatchId]);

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

  const statusLabel =
    connectionStatus === 'live'
      ? 'LIVE'
      : connectionStatus === 'reconnecting'
        ? 'RECONNECTING'
        : 'CONNECTING';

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
          <div className={`status-pill status-${connectionStatus}`}>
            <span className="status-dot" />
            <span>{statusLabel}</span>
          </div>
        </div>
      </header>

      <main className="container">
        {errorMessage && (
          <div className="banner-error" role="alert">
            {errorMessage}
          </div>
        )}

        <section className="scoreboard-card">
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
                <span className="stat-label">EXTRAS</span>
                <span className="stat-value">{score.extras}</span>
              </div>
              <div className="stat-box">
                <span className="stat-label">LAST SEQ</span>
                <span className="stat-value">#{lastSeqRef.current}</span>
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

        <section className="feed-card">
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
                      <p className="ball-commentary">{ball.commentary}</p>
                      <div className="ball-meta">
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
      </main>
    </div>
  );
}
