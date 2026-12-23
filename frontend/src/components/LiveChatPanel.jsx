import React, { useEffect, useRef, useState } from 'react';

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Real-time AI-moderated live chat panel integrated with the existing WebSocket stream.
 */
export default function LiveChatPanel({
  messages = [],
  isAuthenticated,
  onSendMessage,
  chatError,
  sending,
}) {
  const [draft, setDraft] = useState('');
  const endRef = useRef(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [messages.length]);

  async function handleSubmit(e) {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    const sent = await onSendMessage(trimmed);
    if (sent) {
      setDraft('');
    }
  }

  return (
    <section className="panel-card chat-panel" aria-label="Live Chat">
      <div className="panel-header">
        <h2>Live Chat</h2>
        <span className="panel-meta">AI-moderated</span>
      </div>

      <div className="chat-messages">
        {messages.length === 0 ? (
          <div className="empty-state chat-empty">
            No messages yet. Join the conversation live.
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className="chat-row">
              <div className="chat-row-top">
                <span className="chat-author">{msg.userName}</span>
                <span className="chat-time">{formatTime(msg.createdAt)}</span>
              </div>
              <p className="chat-text">{msg.message}</p>
            </div>
          ))
        )}
        <div ref={endRef} />
      </div>

      {chatError && (
        <div className="chat-error" role="alert">
          {chatError}
        </div>
      )}

      {isAuthenticated ? (
        <form onSubmit={handleSubmit} className="chat-form">
          <input
            type="text"
            className="chat-input"
            maxLength={500}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Share your take on the match..."
            disabled={sending}
            aria-label="Chat message"
          />
          <button
            type="submit"
            className="btn-primary-dark"
            disabled={sending || !draft.trim()}
          >
            {sending ? '...' : 'SEND'}
          </button>
        </form>
      ) : (
        <div className="chat-login-note">
          Sign in to send messages in the live chat.
        </div>
      )}
    </section>
  );
}
