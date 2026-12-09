# Deploying on Render

One Render web service runs everything: the table screen (`/`), the phone page (`/play/`) and the WebSocket (`/ws`) on one port. The repo's `render.yaml` describes it.

## Create the service

1. Push `main` to GitHub (only Geeneth updates `main`, by merging `develop`).
2. In the Render dashboard choose **New > Blueprint**.
3. Connect the `Geeneth/clubhouse-poker` repo and pick the `main` branch. Render reads `render.yaml` and shows one web service, `clubhouse-poker`.
4. Click **Apply**. Render builds with `pnpm install --frozen-lockfile && pnpm build`, starts with `pnpm start` and waits for `/healthz` to answer 200.
5. Open the service's `https://clubhouse-poker-….onrender.com` address on the TV. Phones join through the QR code or the link on the lobby screen; both use whatever address the page was opened from, and the pages open `wss://` on their own, so no setting is needed.

The blueprint sets Node 22, `TRUST_PROXY=true` (so the server reads the player's real IP from Render's `X-Forwarded-For`) and the free plan. `PORT` is set by Render; the server listens on it on all interfaces. Later pushes to `main` redeploy automatically.

## What the free plan means

- **Sleep:** after about 15 minutes with no traffic the service sleeps. The first page load after that takes up to a minute while it wakes. Open the table page a minute before guests arrive.
- **Rooms are lost on restart:** rooms live in the server's memory. A sleep, redeploy or crash ends every room; phones then see their saved seat fail and must join a new room.
- A night in progress keeps the service awake while anyone's connected.

## Check it's up

- `https://<your-address>/healthz` should answer `{"status":"ok"}` with status 200. It carries no game data.
- The table page at `/` should show the title screen, and `/play/` the join page.
- In the Render dashboard, the service's **Logs** should show `Clubhouse Poker server listening on port …`.
