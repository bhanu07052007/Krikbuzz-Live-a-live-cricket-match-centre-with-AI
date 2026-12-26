import React, { useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

/**
 * Compact authentication trigger + modal reusing existing /api/auth/login and /api/auth/signup.
 */
export default function AuthBar({ user, onAuthSuccess, onLogout }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState('login'); // 'login' | 'signup'
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setSubmitting(true);

    try {
      const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
      const body = mode === 'signup' ? { name, email, password } : { email, password };

      const res = await fetch(`${API_BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await res.json();
      if (!res.ok) {
        const msg =
          data?.error ||
          data?.message ||
          (Array.isArray(data?.errors) && data.errors[0]?.msg) ||
          'Authentication failed';
        throw new Error(msg);
      }

      onAuthSuccess(data.token, data.user);
      setOpen(false);
      setName('');
      setEmail('');
      setPassword('');
    } catch (err) {
      setError(err.message || 'Unable to authenticate');
    } finally {
      setSubmitting(false);
    }
  }

  if (user) {
    return (
      <div className="auth-inline">
        <span className="auth-user">{user.name}</span>
        <button type="button" className="btn-outline-light" onClick={onLogout}>
          LOGOUT
        </button>
      </div>
    );
  }

  return (
    <>
      <button type="button" className="btn-outline-light" onClick={() => setOpen(true)}>
        SIGN IN
      </button>

      {open && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Account authentication">
          <div className="modal-card">
            <div className="modal-header">
              <h3>{mode === 'login' ? 'Sign In' : 'Create Fan Account'}</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => setOpen(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>

            <div className="auth-tabs">
              <button
                type="button"
                className={`auth-tab ${mode === 'login' ? 'active' : ''}`}
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
              >
                Sign In
              </button>
              <button
                type="button"
                className={`auth-tab ${mode === 'signup' ? 'active' : ''}`}
                onClick={() => {
                  setMode('signup');
                  setError('');
                }}
              >
                Sign Up
              </button>
            </div>

            <form onSubmit={handleSubmit} className="auth-form">
              {mode === 'signup' && (
                <label className="form-field">
                  <span>Name</span>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={80}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Your display name"
                  />
                </label>
              )}

              <label className="form-field">
                <span>Email</span>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="fan@krikbuzz.live"
                />
              </label>

              <label className="form-field">
                <span>Password</span>
                <input
                  type="password"
                  required
                  minLength={mode === 'signup' ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === 'signup' ? 'Min 8 characters' : 'Password'}
                />
              </label>

              {error && (
                <div className="inline-error" role="alert">
                  {error}
                </div>
              )}

              <button type="submit" className="btn-primary-dark" disabled={submitting}>
                {submitting
                  ? 'Please wait...'
                  : mode === 'login'
                    ? 'Sign In'
                    : 'Create Account'}
              </button>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
