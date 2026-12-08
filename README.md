# Dropzone game server

Small Node.js WebSocket server for Dropzone online play:

- **Parties with invite codes**: one player clicks *Create invite code*, the friend types the 6-letter code and clicks *Join* (duos = 2 players).
- **Solo / Duo matchmaking**: a match waits up to 15 s for more players, holds up to 100, and the rest are filled with bots (simulated by the match host's browser).
- **Relays** player positions, shots, hits, deaths, loot, chests, building damage and the storm between everyone in a match.

## Run locally

```bash
npm install
npm start            # listens on port 8080
```

Then open the game with `?server=ws://localhost:8080` at the end of the URL, or paste `ws://localhost:8080` into **Online server** in the lobby.

## Deploy for free on Render (so friends can join from the internet)

1. Put this folder in its own GitHub repository (e.g. `dropzone-server`).
2. On https://render.com: **New → Web Service**, connect that repository.
3. Settings: Runtime **Node**, Build command `npm install`, Start command `npm start`, instance type **Free**.
4. After it deploys you get an address like `https://dropzone-server.onrender.com`.
5. In the game lobby, open **Online server**, paste `wss://dropzone-server.onrender.com` and click **Connect**
   (or share the game link with `?server=wss://dropzone-server.onrender.com` at the end so it connects automatically).

Free Render services sleep after ~15 minutes without visitors; the first connection after that takes ~30–60 s to wake up.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 8080 | Port to listen on (Render sets this automatically) |
| `LOBBY_WAIT` | 15 | Seconds a match waits for more players before starting |

## How it works

The server never simulates the game. Each player's browser is the authority for its own player (movement, health, death).
The first player in a match is the **host**: their browser runs the bots and the storm and shares them with everyone.
If the host leaves, the next player takes over the bots. Hits on another player are sent to that player, who applies the damage.
This keeps the server tiny, but it is not cheat-proof — fine for playing with friends.

## Accounts, leaderboard and anti-cheat

- Each browser gets an account id automatically; the player's name is set in the lobby. Wins, kills and matches are saved in `data.json` next to `server.js` (set `DATA_FILE` to change the path).
- **Render's free plan wipes files on every redeploy/restart**, so the leaderboard resets then. For a permanent leaderboard, attach a Render Disk (paid) and set `DATA_FILE=/var/data/data.json`.
- The server rejects impossible reports: hits over 220 damage, more than 25 hits per second, hits from more than 450 m away, hits from dead players, and movement faster than 80 m/s. Kills only count if the victim's own client reported them.
