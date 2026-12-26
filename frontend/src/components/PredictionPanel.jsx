import React from 'react';

/**
 * Displays live transparent win probabilities (always summing to 100%),
 * key match factors, and interactive user winner prediction buttons.
 */
export default function PredictionPanel({
  prediction,
  history = [],
  currentMatch,
  myPrediction,
  isAuthenticated,
  isMatchCompleted = false,
  resultSummary = '',
  onSubmitPrediction,
  predictionError,
  submittingPrediction,
}) {
  const teamAProb = Number(prediction?.teamAWinProb ?? 50);
  const teamBProb = Number(prediction?.teamBWinProb ?? 50);
  const teamAShort = prediction?.teamA?.shortName || currentMatch?.teamA?.shortName || 'TMA';
  const teamBShort = prediction?.teamB?.shortName || currentMatch?.teamB?.shortName || 'TMB';
  const teamAName = prediction?.teamA?.name || currentMatch?.teamA?.name || 'Team A';
  const teamBName = prediction?.teamB?.name || currentMatch?.teamB?.name || 'Team B';

  const factors = Array.isArray(prediction?.factors) ? prediction.factors : [];

  return (
    <section className="panel-card" aria-label="Match Prediction">
      <div className="panel-header">
        <h2>Win Probability</h2>
        <span className="panel-meta">
          {prediction?.modelVersion || 'transparent model'}
        </span>
      </div>

      <div className="panel-body">
        <div className="prob-labels">
          <div className="prob-team">
            <span className="prob-code">{teamAShort}</span>
            <span className="prob-value">{teamAProb.toFixed(1)}%</span>
          </div>
          <div className="prob-team prob-team-right">
            <span className="prob-value">{teamBProb.toFixed(1)}%</span>
            <span className="prob-code">{teamBShort}</span>
          </div>
        </div>

        <div
          className="prob-bar"
          role="img"
          aria-label={`${teamAName} ${teamAProb.toFixed(1)}%, ${teamBName} ${teamBProb.toFixed(1)}%`}
        >
          <div className="prob-bar-a" style={{ width: `${teamAProb}%` }} />
          <div className="prob-bar-b" style={{ width: `${teamBProb}%` }} />
        </div>

        <p className="prob-summary">
          {prediction?.summary || 'Waiting for live match deliveries to compute win probability.'}
        </p>

        {factors.length > 0 && (
          <div className="factor-grid">
            {factors.map((f) => (
              <div key={f.label} className="factor-box">
                <span className="factor-label">{f.label}</span>
                <span className="factor-value">{f.value}</span>
              </div>
            ))}
          </div>
        )}

        <div className="pick-section">
          <div className="pick-header">
            <span className="pick-title">Your Match Pick</span>
            <span className="pick-note">+10 pts if correct</span>
          </div>

          {myPrediction ? (
            <div className="pick-locked">
              <span>
                Locked in: <strong>{myPrediction.predictedTeamName}</strong>
              </span>
              <span className="pick-status">{myPrediction.status.toUpperCase()}</span>
            </div>
          ) : isMatchCompleted ? (
            <p className="muted">
              {resultSummary
                ? `Match completed (${resultSummary}) — predictions closed.`
                : 'Match completed — predictions closed.'}
            </p>
          ) : !isAuthenticated ? (
            <p className="muted">Sign in to lock in your winner prediction and climb the leaderboard.</p>
          ) : (
            <div className="pick-buttons">
              <button
                type="button"
                className="btn-pick"
                disabled={submittingPrediction}
                onClick={() => onSubmitPrediction('teamA')}
              >
                Pick {teamAShort}
              </button>
              <button
                type="button"
                className="btn-pick"
                disabled={submittingPrediction}
                onClick={() => onSubmitPrediction('teamB')}
              >
                Pick {teamBShort}
              </button>
            </div>
          )}

          {predictionError && (
            <div className="inline-error" role="alert">
              {predictionError}
            </div>
          )}
        </div>

        {Array.isArray(history) && history.length > 0 && (
          <div className="pred-history">
            <span className="pick-title">Recent Probability Trend</span>
            <div className="pred-history-list">
              {history.slice(-6).map((item, idx) => (
                <div key={item._id || idx} className="pred-history-item">
                  <span className="pred-h-over">Ov {item.over ?? 0}</span>
                  <span className="pred-h-val">
                    {teamAShort} {Number(item.teamAWinProb ?? 50).toFixed(0)}%
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
