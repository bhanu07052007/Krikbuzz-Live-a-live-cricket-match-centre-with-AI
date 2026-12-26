import React, { useEffect, useRef, useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

const SUGGESTED_QUESTIONS = [
  'Who is currently batting?',
  'What is the current run rate?',
  'Who is the leading run scorer?',
  'Which bowler has taken the most wickets?',
  'How many overs are remaining?',
  'Which team currently has the advantage?',
  'What happens if they lose another wicket?',
];

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Ask the Match — factual AI cricket assistant grounded in live match data.
 */
export default function AskMatchPanel({ matchId, matchTitle, token = '' }) {
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const endRef = useRef(null);

  // Reset conversation cleanly when switching matches
  useEffect(() => {
    setMessages([]);
    setError('');
    setDraft('');
  }, [matchId]);

  useEffect(() => {
    if (messages.length > 0) {
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [messages.length, loading]);

  async function submitQuestion(rawQuestion) {
    const question = String(rawQuestion || '').trim();
    if (!question || loading) return;

    setError('');
    setDraft('');
    setLoading(true);

    const userMsg = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: question,
      createdAt: new Date().toISOString(),
    };

    const historyForApi = messages.slice(-6).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setMessages((prev) => [...prev, userMsg]);

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(
        `${API_BASE}/api/matches/${encodeURIComponent(matchId)}/ask`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ question, history: historyForApi }),
        }
      );

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Could not get an answer right now.');
      }

      const aiMsg = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: data.answer,
        source: data.source || 'fallback',
        factsSummary: data.factsSummary || null,
        createdAt: data.timestamp || new Date().toISOString(),
      };

      setMessages((prev) => [...prev, aiMsg]);
    } catch (err) {
      setError(err.message || 'Unable to reach Ask the Match assistant.');
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    submitQuestion(draft);
  }

  return (
    <section className="panel-card ask-panel" aria-label="Ask the Match AI Assistant">
      <div className="panel-header">
        <div>
          <h2>Ask the Match</h2>
          {matchTitle && <p className="ask-sub">{matchTitle}</p>}
        </div>
        <span className="panel-meta">AI Assistant</span>
      </div>

      <div className="ask-suggestions" aria-label="Suggested questions">
        {SUGGESTED_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            className="ask-chip"
            disabled={loading}
            onClick={() => submitQuestion(q)}
          >
            {q}
          </button>
        ))}
      </div>

      <div className="ask-messages">
        {messages.length === 0 ? (
          <div className="empty-state ask-empty">
            Ask anything about the live score, players, run rate, wickets, or match situation.
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`ask-msg ask-msg-${msg.role}`}>
              <div className="ask-msg-top">
                <span className="ask-msg-author">
                  {msg.role === 'user' ? 'You' : 'Match AI'}
                  {msg.role === 'assistant' && (
                    <span className={`ai-badge ai-badge-${msg.source || 'fallback'}`}>
                      {msg.source === 'ai' ? 'AI' : 'LIVE FACTS'}
                    </span>
                  )}
                </span>
                <span className="ask-msg-time">{formatTime(msg.createdAt)}</span>
              </div>
              <p className="ask-msg-text">{msg.content}</p>
              {msg.factsSummary && (
                <div className="ask-facts-line">
                  Grounded at {msg.factsSummary.battingTeam} {msg.factsSummary.score} ({msg.factsSummary.overs} ov, CRR {msg.factsSummary.currentRunRate}
                  {msg.factsSummary.requiredRunRate !== null
                    ? `, RRR ${msg.factsSummary.requiredRunRate}`
                    : ''}
                  )
                </div>
              )}
            </div>
          ))
        )}

        {loading && (
          <div className="ask-loading" role="status">
            <span className="ask-spinner" />
            <span>Analyzing live match data...</span>
          </div>
        )}
        <div ref={endRef} />
      </div>

      {error && (
        <div className="chat-error" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="chat-form">
        <input
          type="text"
          className="chat-input"
          maxLength={400}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Ask about the match situation, stats, or players..."
          disabled={loading}
          aria-label="Ask the Match question"
        />
        <button
          type="submit"
          className="btn-primary-dark"
          disabled={loading || !draft.trim()}
        >
          {loading ? '...' : 'ASK'}
        </button>
      </form>
    </section>
  );
}
