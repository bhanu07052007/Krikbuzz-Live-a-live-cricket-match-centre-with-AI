import { env } from '../config/env.js';
import { callChatCompletion } from './llmClient.js';

const ABUSIVE_PATTERNS = [
  /\b(fuck|fucking|shit|bitch|asshole|bastard|dickhead|slut|whore|cunt)\b/i,
  /\b(kill\s+yourself|kys|go\s+die|die\s+you)\b/i,
  /\b(idiot|moron|retard|dumbass|scammer)\b/i,
  /\b(nigger|faggot|chutiya|madarchod|bhenchod|harami)\b/i,
];

const SPAM_URL_REGEX = /(https?:\/\/|www\.)\S+/gi;
const REPEATED_CHAR_REGEX = /(.)\1{6,}/i;

/**
 * Deterministic rule-based moderation check.
 * Always runs first with zero external latency or cost.
 *
 * @param {string} rawText
 * @returns {{ allowed: boolean, reason: string, source: 'rules', category: string }}
 */
export function checkRuleBasedModeration(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';

  if (!text) {
    return {
      allowed: false,
      reason: 'Message cannot be empty.',
      source: 'rules',
      category: 'empty',
    };
  }

  if (text.length > 500) {
    return {
      allowed: false,
      reason: 'Message cannot exceed 500 characters.',
      source: 'rules',
      category: 'length',
    };
  }

  // Repeated characters spam (e.g. "aaaaaaaaaa")
  if (REPEATED_CHAR_REGEX.test(text)) {
    return {
      allowed: false,
      reason: 'Message flagged as spam (excessive repeated characters).',
      source: 'rules',
      category: 'spam',
    };
  }

  // Repeated word spam (e.g. "buy buy buy buy buy")
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length >= 6) {
    const uniqueRatio = new Set(words).size / words.length;
    if (uniqueRatio <= 0.35) {
      return {
        allowed: false,
        reason: 'Message flagged as repetitive spam.',
        source: 'rules',
        category: 'spam',
      };
    }
  }

  // Excessive links / promotional spam
  const links = text.match(SPAM_URL_REGEX) || [];
  if (links.length >= 2 || /\b(free\s+money|click\s+here|buy\s+now|telegram\s+channel|whatsapp\s+number)\b/i.test(text)) {
    return {
      allowed: false,
      reason: 'Message blocked due to promotional or link spam.',
      source: 'rules',
      category: 'spam',
    };
  }

  // Abusive language / harassment
  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(text)) {
      return {
        allowed: false,
        reason: 'Message blocked for abusive or inappropriate language.',
        source: 'rules',
        category: 'abuse',
      };
    }
  }

  return {
    allowed: true,
    reason: '',
    source: 'rules',
    category: 'clean',
  };
}

/**
 * Optional AI-powered moderation using an OpenAI-compatible chat completions endpoint.
 * Uses Node 20's built-in fetch (no extra dependencies).
 * Fails safely if the API key is missing, provider errors, or response is malformed.
 *
 * @param {string} text
 * @param {object} [options]
 * @returns {Promise<{ allowed: boolean, reason: string, source: 'ai' | 'fallback', category: string }>}
 */
export async function moderateMessage(text, options = {}) {
  const ruleVerdict = checkRuleBasedModeration(text);
  if (!ruleVerdict.allowed) {
    return ruleVerdict;
  }

  const enabled = options.enabled ?? env.LLM_MODERATION_ENABLED;
  const result = await callChatCompletion({
    messages: [
      {
        role: 'system',
        content:
          'You are a strict live cricket match chat moderator. ' +
          'Respond ONLY with JSON: {"allowed": true|false, "reason": "short reason", "category": "clean|spam|abuse|inappropriate"}. ' +
          'Block hate speech, abuse, threats, harassment, explicit content, or spam. Allow normal cricket banter and excitement.',
      },
      { role: 'user', content: text },
    ],
    temperature: 0,
    maxTokens: 80,
    timeoutMs: options.timeoutMs,
    enabled,
    feature: 'moderation',
    apiKey: options.apiKey,
    apiUrl: options.apiUrl,
    model: options.model,
    fetchFn: options.fetchFn,
    client: options.client,
  });

  if (!result.ok) {
    if (
      result.reason === 'missing_api_key' ||
      result.reason === 'feature_disabled' ||
      result.reason === 'disabled_in_test'
    ) {
      return ruleVerdict;
    }
    return {
      allowed: true,
      reason: '',
      source: 'fallback',
      category: 'clean',
    };
  }

  try {
    const jsonMatch = result.content.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : result.content);

    if (typeof parsed.allowed !== 'boolean') {
      return {
        allowed: true,
        reason: '',
        source: 'fallback',
        category: 'clean',
      };
    }

    return {
      allowed: parsed.allowed,
      reason: parsed.allowed
        ? ''
        : String(parsed.reason || 'Message flagged by AI moderation.').slice(0, 180),
      source: 'ai',
      category: String(parsed.category || (parsed.allowed ? 'clean' : 'inappropriate')),
    };
  } catch {
    return {
      allowed: true,
      reason: '',
      source: 'fallback',
      category: 'clean',
    };
  }
}
