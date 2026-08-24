# 🤖 GroupMe Bot Base

A modern, extensible platform to create and manage multiple **LLM-powered GroupMe message bots** with persistent JSON configs, sliding conversational context memory, vision/image input support, and a built-in visual web dashboard.

Designed with **zero external runtime dependencies** for fast, reliable deployment to **Google Cloud Run** and GitHub.

---

## ✨ Features

- 🎛️ **Visual Admin Dashboard (`admin.html`)**: Manage, create, pause, edit, and test bots with live playground simulation.
- 📁 **JSON File Persistence (`configs/`)**: Each bot's configuration is saved as an individual JSON file (`configs/<bot_id>.json`) and automatically loaded on startup.
- ⚡ **Multi-Bot Support with Unique Callback URLs**: Exposes dedicated endpoints for each bot (`/callback/:botId`).
- 🧠 **OpenRouter & OpenAI-Compatible LLM Integration**: Default integration with OpenRouter to easily route to Gemini, GPT-4o, Claude 3.5 Sonnet, Llama 3.3, DeepSeek, and more.
- 📚 **Sliding Context Window**: Configurable message history (e.g. 5–50 messages) preserved per bot to maintain natural conversations in group chats.
- 🖼️ **Image / Vision Inputs**: Supports GroupMe image attachments and feeds them directly into multimodal LLMs (e.g. Gemini 2.5 Flash, GPT-4o).
- 🛡️ **Loop Prevention**: Automatically filters out bot and system messages to avoid self-reply loops.
- ☁️ **Google Cloud Run & Docker Ready**: Optimized Dockerfile with minimal footprint and automatic `PORT` handling.
- 🔒 **Password-Protected Admin Panel**: Secure API routes and dashboard authentication via `ADMIN_PASSWORD`.

---

## 📂 Project Structure

```
groupme_bot/
├── .env                  # Environment secrets & LLM API keys
├── .env.example          # Template for environment variables
├── .gitignore            # Git ignore rules
├── .dockerignore         # Docker build ignore rules
├── Dockerfile            # Optimized container image for Cloud Run
├── package.json          # Node.js project definition
├── server.js             # Core HTTP server, GroupMe webhook router & LLM caller
├── admin.html            # Web dashboard SPA
├── configs/              # Directory containing persistent bot JSON configs
│   └── example_bot.json  # Sample bot configuration
└── README.md             # Documentation
```

---

## 🚀 Quickstart (Local Development)

### 1. Prerequisites
- Node.js 18+ installed

### 2. Configure Environment
Copy `.env.example` to `.env` and configure your settings:
```bash
cp .env.example .env
```

Edit `.env`:
```env
PORT=8080
ADMIN_PASSWORD=your_secure_admin_password
LLM_API_KEY=sk-or-v1-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
LLM_API_URL=https://openrouter.ai/api/v1/chat/completions
PUBLIC_URL=http://localhost:8080
```

### 3. Start the Server
```bash
# Start server
npm start

# Or with live reload in development
npm run dev
```

### 4. Open Admin Dashboard
Navigate to `http://localhost:8080/` in your browser and log in with your `ADMIN_PASSWORD`.

---

## 📲 Setting up a Bot on GroupMe

1. Log in to the [GroupMe Developer Portal](https://dev.groupme.com/).
2. Click **Bots** in the top navigation bar and select **Create Bot**.
3. Fill in:
   - **Name**: Your bot's display name (e.g., `Gemini Assistant`).
   - **Group**: Select the GroupMe group chat where the bot should live.
   - **Callback URL**: `https://<YOUR_APP_DOMAIN>/callback/<bot_id>`  
     *(e.g., `https://your-service-xyz.a.run.app/callback/gemini-assistant`)*
   - **Avatar URL**: (Optional) URL for the bot's avatar image.
4. After saving, copy the generated **Bot ID**.
5. Go to your **GroupMe Bot Base Admin Dashboard** (`http://<YOUR_APP_DOMAIN>/`):
   - Click **➕ Create New Bot**.
   - Paste the **GroupMe Bot ID**.
   - Set the unique slug ID to match your callback path (e.g., `gemini-assistant`).
   - Configure trigger phrases (e.g. `@bot, !ask`), model, context count, and system prompt.
   - Click **Save Bot Configuration**.

---

## ☁️ Deploying to Google Cloud Run

Deploying to Google Cloud Run takes just a few commands using the Google Cloud CLI (`gcloud`):

### Option 1: Direct Source Deploy (Recommended)
```bash
# Authenticate and set project
gcloud auth login
gcloud config set project YOUR_GCP_PROJECT_ID

# Deploy directly from directory
gcloud run deploy groupme-bot \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars ADMIN_PASSWORD="your_admin_password",LLM_API_KEY="sk-or-v1-xxxxxx",LLM_API_URL="https://openrouter.ai/api/v1/chat/completions"
```

### Option 2: Docker Build & Deploy
```bash
# Build container image
gcloud builds submit --tag gcr.io/YOUR_GCP_PROJECT_ID/groupme-bot

# Deploy to Cloud Run
gcloud run deploy groupme-bot \
  --image gcr.io/YOUR_GCP_PROJECT_ID/groupme-bot \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars ADMIN_PASSWORD="your_admin_password",LLM_API_KEY="sk-or-v1-xxxxxx"
```

> **Tip:** Once deployed, copy your Cloud Run service URL (e.g. `https://groupme-bot-xxxx.a.run.app`) and set `PUBLIC_URL` or use it directly as your GroupMe webhook base URL!

---

## ⚙️ Bot Configuration Schema (`configs/<id>.json`)

Each bot is stored as an individual JSON file in `configs/`:

```json
{
  "id": "gemini-assistant",
  "name": "Gemini Assistant",
  "groupme_bot_id": "1a2b3c4d5e6f7g8h9i0j",
  "group_id": "12345678",
  "is_running": true,
  "model": "google/gemini-2.5-flash",
  "trigger_phrases": [
    "@bot",
    "!ask",
    "hey bot"
  ],
  "context_message_count": 10,
  "system_prompt": "You are a helpful, witty, and concise AI assistant in a GroupMe group chat. Keep responses conversational and under 900 characters.",
  "image_input_enabled": true,
  "temperature": 0.7,
  "max_tokens": 800,
  "created_at": "2026-08-24T00:00:00.000Z",
  "updated_at": "2026-08-24T00:00:00.000Z"
}
```

### Configuration Fields
| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique bot slug (used in `/callback/:id`). |
| `name` | `string` | Display name of the bot. |
| `groupme_bot_id` | `string` | Bot ID assigned by GroupMe Developer Portal for posting. |
| `is_running` | `boolean` | `true` to process and reply; `false` to pause. |
| `model` | `string` | OpenRouter model string (e.g., `google/gemini-2.5-flash`, `openai/gpt-4o-mini`, `anthropic/claude-3.5-sonnet`). |
| `trigger_phrases` | `array` | List of substrings that trigger the bot (e.g., `["@bot", "!ask"]`). If empty or `["*"]`, triggers on all messages. |
| `context_message_count` | `number` | Number of previous chat messages to pass into the prompt context. |
| `system_prompt` | `string` | Instructions and persona given to the LLM. |
| `image_input_enabled` | `boolean` | If `true`, passes user photo attachments into multimodal models. |
| `temperature` | `number` | Sampling temperature for the model (0.0 to 1.0). |
| `max_tokens` | `number` | Maximum tokens for the completion response. |

---

## 📡 API Reference

### GroupMe Webhook Callbacks
- `POST /callback/:botId` (or `/api/callback/:botId`)
  - Webhook target configured in GroupMe dev portal.
  - Automatically receives group messages, evaluates triggers, queries LLM, and posts responses.

### Admin REST API (Requires `Authorization: Bearer <ADMIN_PASSWORD>`)
- `POST /api/admin/login` - Verify admin password
- `GET /api/admin/status` - Health & server runtime statistics
- `GET /api/admin/models` - List recommended LLM models
- `GET /api/admin/bots` - List all bot configurations with full URLs
- `POST /api/admin/bots` - Create a new bot
- `GET /api/admin/bots/:id` - Fetch single bot config
- `PUT /api/admin/bots/:id` - Update bot config
- `DELETE /api/admin/bots/:id` - Delete bot config
- `POST /api/admin/bots/:id/toggle` - Toggle running state (`is_running`)
- `POST /api/admin/bots/:id/test` - Test bot response in browser playground
- `GET /api/admin/bots/:id/history` - View in-memory message history buffer
- `POST /api/admin/bots/:id/clear-history` - Clear in-memory message buffer

---

## 📄 License
MIT License. Created for the GroupMe Developer Community.
