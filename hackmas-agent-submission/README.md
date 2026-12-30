# Hack-mas Agent: voice + memory

A personal agent that runs on a Fly.io Sprite. You talk to it (or type), it replies out loud, and it remembers what you told it across days.

- **Runs on a Sprite:** the server, memory file, and web UI all live on the Sprite's durable disk.
- **Uses Sprites connectors:** the LLM (required), Deepgram (voice), and Pinecone (vector memory). Credentials stay in the Sprites gateway, not on the Sprite.

## Files

- `server.js`: the agent server (Node 18+, no npm install needed)
- `public/index.html`: the web UI with a mic button
- `data/memories.json`: created at runtime; survives Sprite sleep

## Setup on the Sprite

1. Create the Sprite and open a console (see the Fly CLI steps from earlier).
2. Copy the folder onto the Sprite, for example with `fly sprites` file commands or `git clone` from your repo.
3. Set the connector URLs as environment variables (copy the exact values from the Sprites dashboard):
   ```
   export LLM_BASE_URL="<your LLM connector URL>/v1"
   export LLM_MODEL="<model name>"
   export DEEPGRAM_BASE_URL="<your Deepgram connector URL>"      # optional: voice
   export PINECONE_HOST="<your Pinecone index host URL>"         # optional: cloud memory
   ```
4. Run it:
   ```
   node server.js
   ```
5. Open the Sprite's service URL in your browser. Use `/api/status` to see which features are on.

## Demo script (for the video)

1. Say: "My dentist appointment is Tuesday at 3."
2. Refresh or restart the Sprite (`fly sprites` sleep/wake).
3. Ask: "When is my dentist appointment?" The reply should show the remembered line.

## Notes

- Without `DEEPGRAM_BASE_URL` the agent is text-only. Without `PINECONE_HOST` it uses local keyword memory on the Sprite's disk.
- Pinecone calls use integrated inference (Pinecone embeds the text), so no separate embedding key is needed.
- The connector call formats are unverified against the live gateway. If a call fails, the server logs the provider's error response.
