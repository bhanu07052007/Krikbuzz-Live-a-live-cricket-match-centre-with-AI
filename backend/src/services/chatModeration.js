import { env } from '../config/env.js';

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

  const apiKey = options.apiKey ?? env.LLM_API_KEY;
  const apiUrl = options.apiUrl ?? env.LLM_API_URL;
  const model = options.model ?? env.LLM_MODEL;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 4000;

  // If no LLM API key is configured, return the clean rule-based verdict
  if (!apiKey || typeof fetchFn !== 'function') {
    return ruleVerdict;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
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
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return {
        allowed: true,
        reason: '',
        source: 'fallback',
        category: 'clean',
      };
    }

    const data = await response.json();
    const rawContent = data?.choices?.[0]?.message?.content;
    if (typeof rawContent !== 'string') {
      return {
        allowed: true,
        reason: '',
        source: 'fallback',
        category: 'clean',
      };
    }

    const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawContent);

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
    // Safe fallback: never crash or block chat if the LLM provider times out or fails
    return {
      allowed: true,
      reason: '',
      source: 'fallback',
      category: 'clean',
    };
  } finally {
    clearTimeout(timer);
  }
}
