import React from 'react';

/**
 * Displays persistent prediction rankings from MongoDB.
 */
export default function LeaderboardPanel({ entries = [], loading = false }) {
  return (
    <section className="panel-card" aria-label="Leaderboard">
      <div className="panel-header">
        <h2>Leaderboard</h2>
        <span className="panel-meta">{entries.length} ranked</span>
      </div>

      {loading && entries.length === 0 ? (
        <div className="empty-state">Loading rankings...</div>
      ) : entries.length === 0 ? (
        <div className="empty-state">
          No predictions scored yet. Pick a match winner to enter the leaderboard.
        </div>
      ) : (
        <div className="table-wrap">
          <table className="lb-table">
            <thead>
              <tr>
                <th>#</th>
                <th>Fan</th>
                <th className="num">Score</th>
                <th className="num">W/T</th>
                <th className="num">Acc</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.userId}>
                  <td className="rank-cell">{entry.rank}</td>
                  <td className="name-cell">{entry.displayName}</td>
                  <td className="num strong">{entry.score}</td>
                  <td className="num">
                    {entry.correctPredictions}/{entry.totalPredictions}
                  </td>
                  <td className="num">{Number(entry.accuracy || 0).toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
