/**
 * GroupMe Bot Base
 * An extensible server for managing and hosting LLM-powered GroupMe bots.
 * Designed to run smoothly standalone, on Docker, and on Google Cloud Run.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

// --- 1. Environment Configuration Loader ---
function loadEnv() {
  const envPaths = [
    path.join(__dirname, '.env'),
    path.join(process.cwd(), '.env')
  ];

  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      try {
        const content = fs.readFileSync(envPath, 'utf8');
        const lines = content.split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx !== -1) {
            const key = trimmed.substring(0, eqIdx).trim();
            let val = trimmed.substring(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
            if (process.env[key] === undefined) {
              process.env[key] = val;
            }
          }
        }
      } catch (err) {
        console.warn(`[Config] Notice: Could not read ${envPath}:`, err.message);
      }
    }
  }
}

loadEnv();

const PORT = parseInt(process.env.PORT || '8080', 10);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'changeme';
const LLM_API_KEY = process.env.LLM_API_KEY || '';
const LLM_API_URL = process.env.LLM_API_URL || 'https://openrouter.ai/api/v1/chat/completions';
const GROUPME_POST_URL = 'https://api.groupme.com/v3/bots/post';
const CONFIGS_DIR = path.join(__dirname, 'configs');

// --- 2. In-Memory Store & File Persistence ---
const bots = new Map();
const messageHistory = new Map(); // botId -> Array of { sender_type, name, text, image_url, created_at, user_id }
const MAX_HISTORY_PER_BOT = 60;

function ensureConfigsDir() {
  if (!fs.existsSync(CONFIGS_DIR)) {
    fs.mkdirSync(CONFIGS_DIR, { recursive: true });
  }
}

function loadAllBotConfigs() {
  ensureConfigsDir();
  bots.clear();
  const files = fs.readdirSync(CONFIGS_DIR);
  let count = 0;
  for (const file of files) {
    if (file.endsWith('.json')) {
      const filePath = path.join(CONFIGS_DIR, file);
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const config = JSON.parse(raw);
        if (config && config.id) {
          normalizeBotConfig(config);
          bots.set(config.id, config);
          count++;
        }
      } catch (err) {
        console.error(`[Config] Failed to load bot config from ${file}:`, err.message);
      }
    }
  }
  console.log(`[Config] Loaded ${count} bot configuration(s) from ${CONFIGS_DIR}`);
}

function normalizeBotConfig(config) {
  config.id = String(config.id || '').trim();
  config.name = String(config.name || 'Unnamed Bot').trim();
  config.groupme_bot_id = String(config.groupme_bot_id || '').trim();
  config.group_id = String(config.group_id || '').trim();
  config.is_running = config.is_running !== false;
  config.model = String(config.model || 'google/gemini-2.5-flash').trim();
  
  if (Array.isArray(config.trigger_phrases)) {
    config.trigger_phrases = config.trigger_phrases.map(t => String(t).trim()).filter(Boolean);
  } else if (typeof config.trigger_phrases === 'string') {
    config.trigger_phrases = config.trigger_phrases.split(',').map(t => t.trim()).filter(Boolean);
  } else {
    config.trigger_phrases = [];
  }

  config.context_message_count = Math.max(0, parseInt(config.context_message_count ?? 10, 10));
  config.system_prompt = String(config.system_prompt || 'You are a helpful, conversational AI assistant in a GroupMe group chat. Keep responses engaging and concise.').trim();
  config.image_input_enabled = Boolean(config.image_input_enabled);
  config.temperature = typeof config.temperature === 'number' ? config.temperature : 0.7;
  config.max_tokens = parseInt(config.max_tokens ?? 800, 10);
  config.created_at = config.created_at || new Date().toISOString();
  config.updated_at = new Date().toISOString();
  return config;
}

function saveBotConfig(config) {
  ensureConfigsDir();
  normalizeBotConfig(config);
  const filePath = path.join(CONFIGS_DIR, `${config.id}.json`);
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2), 'utf8');
  bots.set(config.id, config);
  console.log(`[Config] Saved bot '${config.id}' to ${filePath}`);
  return config;
}

function deleteBotConfig(id) {
  const filePath = path.join(CONFIGS_DIR, `${id}.json`);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  bots.delete(id);
  messageHistory.delete(id);
  console.log(`[Config] Deleted bot '${id}'`);
}

function addMessageToHistory(botId, msg) {
  if (!messageHistory.has(botId)) {
    messageHistory.set(botId, []);
  }
  const history = messageHistory.get(botId);
  history.push({
    id: msg.id || crypto.randomUUID(),
    sender_type: msg.sender_type || 'user',
    name: msg.name || (msg.sender_type === 'bot' ? 'Bot' : 'User'),
    user_id: msg.user_id || '',
    text: msg.text || '',
    image_url: msg.image_url || null,
    created_at: msg.created_at || Math.floor(Date.now() / 1000)
  });
  if (history.length > MAX_HISTORY_PER_BOT) {
    history.shift();
  }
}

// --- 3. GroupMe API & LLM Helpers ---

/**
 * Sends a message back to GroupMe group via bot post endpoint.
 * Handles GroupMe's 1000-character limit by breaking long texts into clean chunks.
 */
async function postToGroupMe(groupmeBotId, text) {
  if (!groupmeBotId || groupmeBotId.startsWith('YOUR_') || groupmeBotId === 'test') {
    console.warn(`[GroupMe] Notice: Bot ID '${groupmeBotId}' is placeholder or empty. Skipping live GroupMe post.`);
    return { success: true, simulated: true };
  }

  const chunks = splitIntoMessageChunks(text, 950);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    try {
      const response = await fetch(GROUPME_POST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bot_id: groupmeBotId,
          text: chunk
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error(`[GroupMe] Post failed (Status ${response.status}):`, errText);
      } else {
        console.log(`[GroupMe] Successfully posted message chunk (${i + 1}/${chunks.length}) to GroupMe.`);
      }

      if (i < chunks.length - 1) {
        await new Promise(r => setTimeout(r, 400));
      }
    } catch (err) {
      console.error('[GroupMe] Error posting message:', err.message);
    }
  }
  return { success: true };
}

function splitIntoMessageChunks(text, maxLen = 950) {
  if (!text || text.length <= maxLen) return [text || ''];
  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n\n', maxLen);
    if (splitIdx === -1 || splitIdx < maxLen / 2) {
      splitIdx = remaining.lastIndexOf('\n', maxLen);
    }
    if (splitIdx === -1 || splitIdx < maxLen / 2) {
      splitIdx = remaining.lastIndexOf('. ', maxLen);
      if (splitIdx !== -1) splitIdx += 1;
    }
    if (splitIdx === -1 || splitIdx < maxLen / 2) {
      splitIdx = remaining.lastIndexOf(' ', maxLen);
    }
    if (splitIdx === -1) {
      splitIdx = maxLen;
    }
    chunks.push(remaining.substring(0, splitIdx).trim());
    remaining = remaining.substring(splitIdx).trim();
  }
  return chunks;
}

/**
 * Builds standard OpenAI / OpenRouter messages array with system prompt & sliding history.
 */
function buildLlmMessages(bot, currentMsg = null) {
  const messages = [];

  // System Prompt
  if (bot.system_prompt) {
    messages.push({
      role: 'system',
      content: bot.system_prompt
    });
  }

  const history = messageHistory.get(bot.id) || [];
  const count = bot.context_message_count || 10;
  const recentHistory = history.slice(-count);

  for (const item of recentHistory) {
    const isBot = item.sender_type === 'bot';
    const role = isBot ? 'assistant' : 'user';

    if (!isBot && bot.image_input_enabled && item.image_url) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `${item.name}: ${item.text || '(Sent an image)'}` },
          { type: 'image_url', image_url: { url: item.image_url } }
        ]
      });
    } else {
      const content = isBot ? item.text : `${item.name}: ${item.text}`;
      messages.push({ role, content });
    }
  }

  // If currentMsg wasn't in history yet, append it
  if (currentMsg && !recentHistory.some(h => h.id === currentMsg.id)) {
    if (bot.image_input_enabled && currentMsg.image_url) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `${currentMsg.name || 'User'}: ${currentMsg.text || '(Sent an image)'}` },
          { type: 'image_url', image_url: { url: currentMsg.image_url } }
        ]
      });
    } else {
      messages.push({
        role: 'user',
        content: `${currentMsg.name || 'User'}: ${currentMsg.text || ''}`
      });
    }
  }

  return messages;
}

/**
 * Calls LLM API provider (OpenRouter / OpenAI compatible endpoint).
 */
async function callLlmApi(bot, messages) {
  if (!LLM_API_KEY) {
    throw new Error('LLM_API_KEY is not set in environment or .env file.');
  }

  const payload = {
    model: bot.model || 'google/gemini-2.5-flash',
    messages: messages,
    temperature: typeof bot.temperature === 'number' ? bot.temperature : 0.7,
    max_tokens: bot.max_tokens || 800
  };

  const startTime = Date.now();
  const res = await fetch(LLM_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${LLM_API_KEY}`,
      'HTTP-Referer': 'https://github.com/groupme-bot-base',
      'X-Title': `GroupMe Bot - ${bot.name}`
    },
    body: JSON.stringify(payload)
  });

  const duration = Date.now() - startTime;

  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`LLM API error (Status ${res.status}): ${errorBody}`);
  }

  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content || '';
  const usage = data?.usage || null;

  return {
    reply: reply.trim(),
    usage,
    duration,
    model: data.model || payload.model
  };
}

/**
 * Checks if message triggers the bot
 */
function isMessageTriggered(bot, text) {
  if (!bot.trigger_phrases || bot.trigger_phrases.length === 0) {
    return true; // No triggers specified means trigger on all messages
  }
  const cleanText = (text || '').toLowerCase();
  for (const phrase of bot.trigger_phrases) {
    const p = phrase.toLowerCase().trim();
    if (p === '*' || p === 'all') return true;
    if (p && cleanText.includes(p)) return true;
  }
  return false;
}

// --- 4. HTTP Request Handling & Router ---

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) { // 5MB limit
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-password'
  });
  res.end(JSON.stringify(data));
}

function authenticateAdmin(req) {
  const authHeader = req.headers['authorization'] || '';
  const customHeader = req.headers['x-admin-password'] || '';
  const parsedUrl = url.parse(req.url, true);
  const queryPassword = parsedUrl.query?.password;

  let token = '';
  if (authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.substring(6), 'base64').toString();
      token = decoded.split(':')[1] || decoded;
    } catch (_) {}
  } else if (customHeader) {
    token = customHeader.trim();
  } else if (queryPassword) {
    token = String(queryPassword).trim();
  } else if (req.headers['cookie']) {
    const match = req.headers['cookie'].match(/admin_token=([^;]+)/);
    if (match) token = decodeURIComponent(match[1]);
  }

  return token === ADMIN_PASSWORD;
}

const server = http.createServer(async (req, res) => {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-admin-password'
    });
    return res.end();
  }

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();

  // Health Check
  if (pathname === '/health' || pathname === '/healthz') {
    return sendJson(res, 200, {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      active_bots: Array.from(bots.values()).filter(b => b.is_running).length
    });
  }

  // Serve Admin UI
  if ((method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin.html'))) {
    const adminPath = path.join(__dirname, 'admin.html');
    if (fs.existsSync(adminPath)) {
      const html = fs.readFileSync(adminPath, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('admin.html not found');
    }
  }

  // --- GroupMe Callback Endpoint: POST /callback/:botId or POST /api/callback/:botId ---
  const callbackMatch = pathname.match(/^\/(?:api\/)?callback\/([a-zA-Z0-9_-]+)$/);
  if (method === 'POST' && callbackMatch) {
    const botId = callbackMatch[1];
    const bot = bots.get(botId);

    if (!bot) {
      console.warn(`[Callback] Received webhook for unknown bot ID: '${botId}'`);
      return sendJson(res, 404, { error: `Bot '${botId}' not found.` });
    }

    try {
      const payload = await parseJsonBody(req);
      
      // Fast ACK to GroupMe to avoid timeouts
      sendJson(res, 200, { status: 'received' });

      // GroupMe Webhook Payload Processing
      const senderType = payload.sender_type || 'user';
      const senderName = payload.name || 'Group Member';
      const senderUserId = payload.user_id || payload.sender_id || '';
      const text = payload.text || '';
      const isSystem = Boolean(payload.system) || senderType === 'system';

      // Find image attachments if any
      let imageUrl = null;
      if (Array.isArray(payload.attachments)) {
        const imgAttachment = payload.attachments.find(a => a.type === 'image' && a.url);
        if (imgAttachment) {
          imageUrl = imgAttachment.url;
        }
      }

      console.log(`[Callback] [Bot: ${bot.name} (${botId})] Received message from "${senderName}" (${senderType}): "${text.substring(0, 80)}"`);

      // 1. Never trigger on bot or system messages (prevents infinite self-reply loops)
      if (senderType === 'bot' || isSystem) {
        return;
      }

      // 2. Add incoming user message to recent history
      const currentMsg = {
        id: payload.id || crypto.randomUUID(),
        sender_type: 'user',
        name: senderName,
        user_id: senderUserId,
        text: text,
        image_url: imageUrl,
        created_at: payload.created_at || Math.floor(Date.now() / 1000)
      };
      addMessageToHistory(botId, currentMsg);

      // 3. Check if bot is currently running
      if (!bot.is_running) {
        console.log(`[Callback] Bot '${bot.name}' is currently paused. Skipping response.`);
        return;
      }

      // 4. Check trigger phrases
      const triggered = isMessageTriggered(bot, text);
      if (!triggered) {
        console.log(`[Callback] Message did not match any trigger phrases for '${bot.name}'. Stored in context only.`);
        return;
      }

      console.log(`[Callback] Trigger matched! Generating LLM response for '${bot.name}' with model '${bot.model}'...`);

      // 5. Build prompt & call LLM
      const messages = buildLlmMessages(bot, currentMsg);
      const llmResult = await callLlmApi(bot, messages);

      console.log(`[Callback] LLM replied in ${llmResult.duration}ms: "${llmResult.reply.substring(0, 100)}..."`);

      // 6. Post back to GroupMe
      if (llmResult.reply) {
        await postToGroupMe(bot.groupme_bot_id, llmResult.reply);

        // Record bot's response in history
        addMessageToHistory(botId, {
          id: crypto.randomUUID(),
          sender_type: 'bot',
          name: bot.name,
          user_id: bot.groupme_bot_id,
          text: llmResult.reply,
          image_url: null,
          created_at: Math.floor(Date.now() / 1000)
        });
      }
    } catch (err) {
      console.error(`[Callback] Error processing GroupMe callback for bot '${botId}':`, err);
    }
    return;
  }

  // --- Admin API Endpoints (Protected) ---
  if (pathname.startsWith('/api/admin/')) {
    // Login check endpoint
    if (pathname === '/api/admin/login' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        if (body.password === ADMIN_PASSWORD) {
          return sendJson(res, 200, {
            success: true,
            token: ADMIN_PASSWORD,
            message: 'Authenticated successfully.'
          });
        } else {
          return sendJson(res, 401, { success: false, error: 'Incorrect admin password.' });
        }
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // Require Auth for all other /api/admin/* routes
    if (!authenticateAdmin(req)) {
      return sendJson(res, 401, { error: 'Unauthorized: Invalid or missing admin password.' });
    }

    // GET /api/admin/status - Server & system information
    if (pathname === '/api/admin/status' && method === 'GET') {
      const host = req.headers['host'] || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const baseUrl = process.env.PUBLIC_URL || `${proto}://${host}`;

      return sendJson(res, 200, {
        status: 'online',
        uptime_seconds: Math.floor(process.uptime()),
        node_version: process.version,
        llm_provider_url: LLM_API_URL,
        llm_key_configured: Boolean(LLM_API_KEY && LLM_API_KEY.length > 5),
        public_base_url: baseUrl,
        total_bots: bots.size,
        active_bots: Array.from(bots.values()).filter(b => b.is_running).length
      });
    }

    // GET /api/admin/models - Recommended LLM models list
    if (pathname === '/api/admin/models' && method === 'GET') {
      return sendJson(res, 200, [
        { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash (Fast & Vision)', vision: true },
        { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro (High Reasoning)', vision: true },
        { id: 'openai/gpt-4o-mini', name: 'OpenAI GPT-4o Mini (Fast & Cheap)', vision: true },
        { id: 'openai/gpt-4o', name: 'OpenAI GPT-4o (Vision & Smart)', vision: true },
        { id: 'anthropic/claude-3.5-sonnet', name: 'Claude 3.5 Sonnet (Nuanced & Code)', vision: true },
        { id: 'anthropic/claude-3.5-haiku', name: 'Claude 3.5 Haiku (Fast)', vision: false },
        { id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat (V3)', vision: false },
        { id: 'meta-llama/llama-3.3-70b-instruct', name: 'Llama 3.3 70B Instruct', vision: false }
      ]);
    }

    // GET /api/admin/bots - List all bot configurations
    if (pathname === '/api/admin/bots' && method === 'GET') {
      const host = req.headers['host'] || `localhost:${PORT}`;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const baseUrl = process.env.PUBLIC_URL || `${proto}://${host}`;

      const botList = Array.from(bots.values()).map(b => ({
        ...b,
        callback_url: `${baseUrl}/callback/${b.id}`,
        history_count: (messageHistory.get(b.id) || []).length
      }));
      return sendJson(res, 200, botList);
    }

    // POST /api/admin/bots - Create new bot configuration
    if (pathname === '/api/admin/bots' && method === 'POST') {
      try {
        const body = await parseJsonBody(req);
        let id = (body.id || body.name || '').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
        if (!id) id = `bot-${crypto.randomBytes(3).toString('hex')}`;
        
        if (bots.has(id)) {
          return sendJson(res, 400, { error: `A bot with ID '${id}' already exists.` });
        }

        const newConfig = {
          id: id,
          name: body.name || 'My GroupMe Bot',
          groupme_bot_id: body.groupme_bot_id || '',
          group_id: body.group_id || '',
          is_running: body.is_running !== false,
          model: body.model || 'google/gemini-2.5-flash',
          trigger_phrases: body.trigger_phrases || ['@bot'],
          context_message_count: parseInt(body.context_message_count ?? 10, 10),
          system_prompt: body.system_prompt || 'You are a helpful AI assistant in a GroupMe group chat.',
          image_input_enabled: Boolean(body.image_input_enabled),
          temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
          max_tokens: parseInt(body.max_tokens ?? 800, 10),
          created_at: new Date().toISOString()
        };

        const saved = saveBotConfig(newConfig);
        return sendJson(res, 201, saved);
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }

    // Bot-specific routes: /api/admin/bots/:id/...
    const botRouteMatch = pathname.match(/^\/api\/admin\/bots\/([a-zA-Z0-9_-]+)(?:\/([a-zA-Z0-9_-]+))?$/);
    if (botRouteMatch) {
      const botId = botRouteMatch[1];
      const action = botRouteMatch[2] || '';

      const bot = bots.get(botId);
      if (!bot && action !== '') {
        return sendJson(res, 404, { error: `Bot '${botId}' not found.` });
      }

      // GET /api/admin/bots/:id
      if (method === 'GET' && !action) {
        if (!bot) return sendJson(res, 404, { error: `Bot '${botId}' not found.` });
        return sendJson(res, 200, bot);
      }

      // PUT /api/admin/bots/:id - Update configuration
      if (method === 'PUT' && !action) {
        if (!bot) return sendJson(res, 404, { error: `Bot '${botId}' not found.` });
        try {
          const body = await parseJsonBody(req);
          const updated = {
            ...bot,
            ...body,
            id: botId // ID cannot be changed via PUT
          };
          const saved = saveBotConfig(updated);
          return sendJson(res, 200, saved);
        } catch (err) {
          return sendJson(res, 500, { error: err.message });
        }
      }

      // DELETE /api/admin/bots/:id - Delete configuration
      if (method === 'DELETE' && !action) {
        if (!bot) return sendJson(res, 404, { error: `Bot '${botId}' not found.` });
        deleteBotConfig(botId);
        return sendJson(res, 200, { success: true, message: `Bot '${botId}' deleted.` });
      }

      // POST /api/admin/bots/:id/toggle - Toggle is_running
      if (method === 'POST' && action === 'toggle') {
        bot.is_running = !bot.is_running;
        saveBotConfig(bot);
        return sendJson(res, 200, { success: true, is_running: bot.is_running });
      }

      // POST /api/admin/bots/:id/test - Simulate a message and test LLM response
      if (method === 'POST' && action === 'test') {
        try {
          const body = await parseJsonBody(req);
          const testMsg = {
            id: 'test-' + Date.now(),
            sender_type: 'user',
            name: body.sender_name || 'AdminTester',
            user_id: 'test-user',
            text: body.message || '@bot Hello! Can you hear me?',
            image_url: body.image_url || null,
            created_at: Math.floor(Date.now() / 1000)
          };

          const messages = buildLlmMessages(bot, testMsg);
          const result = await callLlmApi(bot, messages);

          return sendJson(res, 200, {
            success: true,
            bot_id: bot.id,
            bot_name: bot.name,
            model_used: result.model,
            latency_ms: result.duration,
            reply: result.reply,
            usage: result.usage,
            prompt_preview: messages
          });
        } catch (err) {
          return sendJson(res, 500, { success: false, error: err.message });
        }
      }

      // GET /api/admin/bots/:id/history - Get message buffer
      if (method === 'GET' && action === 'history') {
        const history = messageHistory.get(botId) || [];
        return sendJson(res, 200, { bot_id: botId, count: history.length, history });
      }

      // POST /api/admin/bots/:id/clear-history - Clear message buffer
      if (method === 'POST' && action === 'clear-history') {
        messageHistory.set(botId, []);
        return sendJson(res, 200, { success: true, message: `History cleared for bot '${botId}'.` });
      }
    }

    return sendJson(res, 404, { error: 'Admin API endpoint not found.' });
  }

  // Fallback 404
  sendJson(res, 404, { error: 'Not Found' });
});

// --- 5. Start Server ---
loadAllBotConfigs();

server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================================');
  console.log(`🤖 GroupMe Bot Base is running on port ${PORT}`);
  console.log(`🌐 Admin Panel: http://localhost:${PORT}/`);
  console.log(`🔗 LLM Provider URL: ${LLM_API_URL}`);
  if (!LLM_API_KEY) {
    console.warn('⚠️ WARNING: LLM_API_KEY is not set. Bot replies will fail until a valid key is provided in .env');
  }
  if (ADMIN_PASSWORD === 'changeme') {
    console.warn("⚠️ NOTICE: Admin password is set to default 'changeme'. Change ADMIN_PASSWORD in .env for security.");
  }
  console.log('====================================================');
});

// Graceful shutdown
process.on('SIGTERM', () => {
  console.log('SIGTERM signal received. Closing server gracefully...');
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  console.log('SIGINT signal received. Closing server gracefully...');
  server.close(() => process.exit(0));
});
