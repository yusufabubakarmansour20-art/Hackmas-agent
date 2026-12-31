# Yarn: voice + memory

A personal agent that runs on a Fly.io Sprite. You talk to it (or type), it replies out loud, and it remembers what you told it across days.

- **Runs on a Sprite:** the server, memory file, and web UI all live on the Sprite's durable disk.
- **Uses Sprites connectors:** the LLM (Gemini, required), Deepgram (voice), Pinecone (hybrid memory and searchable Box documents), and Box (save chats, read and index files). Credentials stay in the Sprites gateway, not on the Sprite.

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
   export PINECONE_HOST="<Sprites Pinecone gateway URL for the index>"     # optional: e.g. http://sprite.internal/v1/gateway/pinecone/<id>/indexes/hackmas-memory
   export BOX_BASE_URL="<Sprites Box gateway URL>"                          # optional: Box files and chat saves
   export BOX_FOLDER_ID="<ID of the one Box folder the agent may use>"      # required with BOX_BASE_URL
   ```
4. Run it:
   ```
   node server.js
   ```
5. Open the Sprite's service URL in your browser. Use `/api/status` to see which features are on.

## Demo script (for the video)

1. Say or type: "My dentist appointment is Tuesday at 3." The agent saves it as a memory.
2. Ask: "When is my dentist appointment?" The reply should show the remembered line.
3. Type: "list my box files", then "ask my box files: <question>" to show Box files answering questions.
4. Type: "save this chat to box" to store the conversation in Box.

## Notes

- Without `DEEPGRAM_BASE_URL` the agent is text-only. Without `PINECONE_HOST` it uses local keyword memory on the Sprite's disk.
- Pinecone recall is hybrid: a meaning search (`embed`) and a keyword search (`text`) run together and are merged with reciprocal rank fusion, plus the local memory.
- Pinecone uses the Documents API (version 2026-10). The index has a `chunk_text` field with integrated embedding, so Pinecone embeds the text and no separate embedding key is needed. Every memory is also kept in the local file, so recall still works while Pinecone is indexing a new memory.
- All four connectors (Gemini, Deepgram, Pinecone, Box) were tested against the live Sprites gateway. If a call fails, the server returns the provider's error message.
- The agent only reads and answers from Box files. It never edits or deletes them.

## Box commands (typed or spoken in chat)
- `list my box files`: shows the files in the Hackmas Demo folder.
- `save this chat to box`: uploads the current conversation as a text file into the Hackmas Demo folder.
- `box file <id>: <question>`: reads that Box file (inside the demo folder only) and answers from it.
- `index box file <id>`: reads a Box file in the demo folder and stores it in Pinecone, split into chunks.
- `ask my box files: <question>`: searches all indexed Box files (meaning and keywords together) and answers, naming the source file.

Set `BOX_BASE_URL` to the Sprites Box connector gateway URL and `BOX_FOLDER_ID` to the one folder the agent may use. The agent cannot list, read, or write anything outside that folder. The connector keeps the Box credential off the Sprite.

## Try it

Open the live page and try these, in order:
1. **Memory:** type or say "My favourite colour is blue." Then ask "What's my favourite colour?" The reply shows what it remembered and which search found it (meaning, keyword, or local).
2. **Voice:** click the mic and say the same question. The reply is read aloud.
3. **Sweater mode:** turn on 🧶 Sweater mode. The sweater gets a new ornament for each memory, and the agent answers in a festive voice with the same memory.
4. **Box:** type `list my box files`. Then `index box file <id>` with the ID of "Catering quotes (demo).txt" from that list, and `ask my box files: which caterer is recommended and why?` The answer names the file it came from.
5. **Reset:** press **Reset memory** and ask about the colour again. It should not remember.

## Honest limits

- Text files only for Box indexing. Documents such as PDF or Word are not parsed yet.
- Memory is per browser (per visitor ID). Clearing browser storage starts a new memory.
- There is no login yet. Anyone with the same browser ID sees the same memory, and a visitor ID is not an account. Real sign-in (WorkOS or similar) is the next step.
- Box access is limited to one demo folder, and the agent is read-only on Box apart from saving chats into that folder.
- Box indexing goes into one shared Pinecone namespace (`box-docs`), so a question can reach files indexed by anyone who used the demo.
- The demo runs on Gemini's free tier, so replies can be slow or rate-limited at peak times.
- Recall of a new memory can take about a minute, because Pinecone indexes writes before they are searchable.

## Privacy and visitors

Each browser gets its own random ID, stored in localStorage and sent with every request. Each visitor has:
- their own memory (a separate local file and a separate Pinecone namespace),
- their own chat history, which is what "save this chat to box" saves.

"Reset memory" starts a fresh, empty memory for that browser. Visitors can't see each other's memories.

Box is shared on purpose. Anyone using the demo can list and ask about the files in the Hackmas Demo folder, and nothing outside that folder is reachable.

## Tests

Run `npm test` (Node 18+, no installs). The tests cover chunking, which messages count as memories, merging search results, visitor isolation, and Pinecone namespaces. They never touch the network.
