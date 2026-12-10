# Installation and setup

## 1. Run the container

Requirements: Docker with Compose v2.24 or newer (`env_file.required`), and about 150 MB of disk space
plus the image cache. Images are published to `ghcr.io/tigamingtv/jellywatcher` for `linux/amd64` and
`linux/arm64`. Tags: `latest`, an exact version (`1.3.0`) and a minor line (`1.3`).

```bash
mkdir -p jellywatcher/data && cd jellywatcher
curl -fsSLO https://raw.githubusercontent.com/TIGamingTV/JellyWatcher/main/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/TIGamingTV/JellyWatcher/main/.env.example   # optional
sudo chown 1000:1000 data
docker compose up -d
```

The [README](../README.md#install) contains the full `compose.yaml` if you prefer to paste it.

Without Compose:

```bash
docker run -d --name jellywatcher --restart unless-stopped --init \
  -p 8484:8484 -v "$PWD/data:/data" \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  ghcr.io/tigamingtv/jellywatcher:latest
```

From source: clone the repository, replace `image:` with `build: .` in `compose.yaml`, and run
`docker compose up -d --build`.

The container runs as uid/gid **1000**, so the mounted `data` folder must be writable by that user.
If it isn't, the container exits with a message explaining the `chown` to run.

## 2. Set up with Jellyfin

1. Get the one-time setup code:
   ```bash
   docker compose logs jellywatcher | grep "setup code"
   ```
   If you set `JW_SETUP_TOKEN` in `.env`, use that value instead.
2. Open `http://<host>:8484`, enter the code and choose **Set Up with Jellyfin** (recommended).
3. Enter the Jellyfin **server URL** as the JellyWatcher container reaches it (see below).
4. Sign in with a **Jellyfin administrator** account, with its password or with **Quick Connect**
   (enter the shown code in any signed-in Jellyfin app under Settings › Quick Connect).
5. Choose whether everyone with an account on the Jellyfin server may sign in. Off: only people you
   add or import in Settings › Users.

This works like Seerr: the Jellyfin administrator becomes the JellyWatcher administrator, and
JellyWatcher creates its own API key (Jellyfin › Dashboard › API Keys shows it as "JellyWatcher").
The administrator's Jellyfin session is ended right after; no Jellyfin passwords or user tokens are
stored.

Prefer not to use Jellyfin? Choose **Create a Local Administrator Instead** and enter a username and a
password of at least 10 characters.

Only someone who can read the container log can claim the admin account. This protects a fresh
install on a shared network.

### Signing in

The sign-in page offers the Jellyfin account first: username and password, or **Use Quick Connect**
(shown when Quick Connect is enabled in Jellyfin › Dashboard › General). **Use a Local Account**
signs in with a JellyWatcher password, e.g. when Jellyfin is down. People who sign in with Jellyfin
can set a JellyWatcher password in Settings › Account.

## 3. Connect services (Integrations)

All connections are configured in the UI. URLs are the address **the JellyWatcher container** uses to
reach the service:

- a container name on a shared Docker network, e.g. `http://jellyfin:8096`
- a LAN address, e.g. `http://192.168.1.10:8096`
- a public URL

Each service also has an optional **Browser URL** for links you click.

| Service | What you need | Where to get it |
| --- | --- | --- |
| **Jellyfin** (recommended) | Server URL + API key (created automatically by the guided setup) | Jellyfin › Dashboard › API Keys › **+**, only when connecting manually |
| **Seerr** (for requests) | Server URL (without `/api/v1`) + API key | Seerr › Settings › General › API Key |
| **TMDb** (optional) | API Read Access Token | themoviedb.org › Settings › API. Without it, Seerr's TMDb access is used. |
| **Trakt** (optional) | Client ID + Client Secret | Create an app at trakt.tv/oauth/applications/new. The Redirect URI can be `urn:ietf:wg:oauth:2.0:oob`; device sign-in doesn't use it. |
| **Sonarr / Radarr** (Janitor only) | Server URL + API key | Settings › General › Security › API Key. Shown only with `JW_JANITOR=true`, see [Janitor](janitor.md). |
| **Home Assistant** (Janitor only) | Server URL + notify service + long-lived access token | Profile › Security › Long-lived access tokens; the service name from Developer Tools › Actions. |
| **Discord** (Janitor only) | Channel ID + bot token | Discord Developer Portal › your application › Bot. See [Janitor › Discord](janitor.md#discord). |

Each page has **Save and Test** (saves the values and verifies them) and **Test Without Saving**.
Secrets are write-only: after saving, the field shows "saved", and leaving it empty keeps the
stored value.

### Link people's accounts

- **Jellyfin:** people who sign in with Jellyfin are linked automatically. Local accounts open
  Integrations › Jellyfin and sign in once with their Jellyfin password or Quick Connect. This proves
  the account is theirs. Only the user id is stored. Administrators can also assign accounts in
  Settings › Users.
- **Seerr:**
  - Accounts link automatically when a Seerr user has the same Jellyfin user id (Settings › Users ›
    *Match Seerr Users*). Otherwise choose the Seerr user manually.
  - Requests are sent *as* that Seerr user, so Seerr's own permissions, quotas and approval rules apply.
  - A Seerr user can be linked to one account only, so requests made in Seerr are credited to the
    right person. Unlink it from the other account first.
- **Sign in with Jellyfin:** on by default (Settings › Users › *Allow Jellyfin sign-in*). *Let everyone
  on the Jellyfin server sign in* creates a member account on first sign-in; otherwise only people you
  add or import can sign in.

### Add more people

Settings › Users › **Import from Jellyfin** creates member accounts for the Jellyfin users you pick.
**Add Person** creates either a local account with a password, or a Jellyfin-backed account that
signs in with Jellyfin.

## 4. Add watchlists

Watchlists › Lists › **Add List**. The quickest way is to paste a list link into the field at the top;
JellyWatcher recognises the service. Lists added by link keep their order and sync automatically.

| Source | Links | Files |
| --- | --- | --- |
| **Trakt** | Public lists and watchlists (`trakt.tv/users/…/lists/…`, `…/watchlist`). Needs the Trakt app from Integrations › Trakt (Client ID). Connect your account there for your own watchlist, lists and liked lists. | — |
| **Letterboxd** | Public lists and watchlists (`letterboxd.com/name/list/…`, `letterboxd.com/name/watchlist/`, `boxd.it/…`). Your own watchlist link replaces an uploaded one. | The export ZIP (letterboxd.com › Settings › Data › Export Your Data) or a single list CSV. Optionally add your username for the RSS diary. |
| **IMDb** | Public lists (`imdb.com/list/ls…`, any language prefix), with episodes. | The CSV from the Export icon of your Watchlist or a private list, with episodes. |
| **TMDb** | Public lists (`themoviedb.org/list/…`). Needs the TMDb token in Integrations › TMDb. | A CSV with a TMDb ID column (and ideally a type column). |
| **MyAnimeList** | Public anime lists (`myanimelist.net/animelist/name?status=6`; the status picks the list, Plan to Watch by default). | The anime list export (`.xml.gz`, Profile › Export Lists). |
| **AniList** | Anime lists (`anilist.co/user/name/animelist/Planning`, or any list name; Planning by default). | A MyAnimeList-format XML. |
| **Simkl** | — (Simkl shares lists only with signed-in apps) | The Simkl export: CSV, JSON or ZIP. |
| **MDBList** | Public lists (`mdblist.com/lists/name/list-name`). | The list's CSV export. |

Files that contain several statuses (MyAnimeList, Simkl, CSVs with a status column) become one list
per status: Plan to Watch, Watching and On Hold. Completed and dropped entries are skipped.

Anime from MyAnimeList, AniList and Simkl are matched to TMDb with the community
[Fribb/anime-lists](https://github.com/Fribb/anime-lists) mapping (downloaded once, cached in
`data/cache/`), so *Attack on Titan Season 2* becomes season 2 of the TMDb show *Attack on Titan*.

### Timelines, order and Up Next

Every list opens as a **timeline**: each entry in list order, including single seasons and episodes,
with film, show, season and episode counts and the watch time left. Switch any list to a poster grid
with *Grid*.

Lists may mix movies with single episodes of several shows (watch-order lists such as a whole
franchise in story order). When a show is listed **before its own seasons or episodes**, it is shown
as a section title for them: it adds no watch time of its own, Up Next goes straight to its first
episode, and Jellyfin collections and playlists contain the episodes in their places. A show listed
without parts after it still stands for the whole show.

- **Reorder** lets you drag entries (or move them with the arrow keys). Your order is kept across
  syncs; *Use … Order* goes back to the source's order.
- **Auto Sort** sorts a list for you, handy for lists without a real order (watchlists, anime lists):
  by release date (movies by release, seasons and episodes by air date), newest first, title, or
  shortest first. The result is saved as your order, so you can still adjust it by hand.
- The **circle** on an entry marks it watched (with a date). The **skip** button next to it marks it
  *Not Watching*: Up Next passes over it and its time no longer counts as left to watch. Tap it again
  to put the entry back. The progress line runs on through skipped entries up to Up Next.
- **Click a show or season** to unfold its episodes, grouped by season (each season folds open on its
  own; the one with your next episode opens first). Every episode shows its number, title, year and
  runtime, with a Watched and a Skip button. Skipped episodes no longer count toward the show's
  progress or watch time. Episode names and air dates come from TMDb or Seerr and are refreshed
  weekly. **Specials** are listed in a folded section at the end; on your own lists, *Add Specials
  to This List* puts them right after the show.

Home shows **Up Next**: the next entry of every list that is neither watched nor skipped, with
Watch / Request, Watched and Skip.

Entries without IDs are matched in the background. Anything uncertain appears under
**Watchlists › Needs Review**.

## 5. Optional: instant updates via webhooks

Without webhooks, JellyWatcher polls on the schedule in Settings › Sync. Defaults:

| Data | Interval |
| --- | --- |
| Seerr | 10 min |
| Jellyfin | 30 min |
| Lists | 6 h |

**Seerr:**
1. In Seerr, open Settings › Notifications › Webhook.
2. Set the Webhook URL to `http(s)://<jellywatcher>/api/webhooks/seerr`.
3. Set Authorization Header to the `Bearer …` value shown in JellyWatcher › Integrations › Seerr.
4. Enable the request notification types.

**Jellyfin:**
1. Install the official *Webhook* plugin.
2. Add a Generic destination with URL `…/api/webhooks/jellyfin`.
3. Add a header `Authorization: Bearer …` and enable *Item Added*.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `JW_PORT` | `8484` | Port inside the container. |
| `JW_HOST_PORT` | `8484` | Published port (Compose only). |
| `JW_DATA_DIR` | `/data` | Database, key, cache, logs, backups. |
| `JW_PUBLIC_URL` | — | Public origin, e.g. `https://watch.example.com`. Used for cross-site checks behind proxies. |
| `JW_TRUST_PROXY` | `false` | Trust `X-Forwarded-*` from a reverse proxy: `true`, or better the proxy's IPs/CIDR ranges, comma-separated (see [Operations](operations.md#reverse-proxy)). |
| `JW_COOKIE_SECURE` | `auto` | `auto` (Secure over HTTPS only), `true` or `false`. Keep `auto` when you also use plain HTTP, e.g. over Tailscale. |
| `JW_SECRET_KEY` | — | 64 hex characters (`openssl rand -hex 32`). If unset, `/data/secret.key` is generated. |
| `JW_SETUP_TOKEN` | — | Fixed first-run setup code instead of the logged one. |
| `JW_SESSION_TTL_DAYS` | `30` | Sliding session lifetime. |
| `JW_LOG_LEVEL` | `info` | `trace` … `error`. |
| `JW_LOG_FILE` | `true` | Also log to `/data/logs/jellywatcher.log`, rotated at 10 MB on start. |
| `JW_DISABLE_SCHEDULER` | `false` | Turn off background sync (debugging). |
| `JW_JANITOR` | `false` | Turn on the [Janitor](janitor.md): deletes watched requests in Sonarr, Radarr and Seerr by your rules. |
| `TZ` | `UTC` | Time zone for logs and the Janitor's deletion window. |

## Development

```bash
npm install
npm run dev        # API on :8484 (data in ./.data) + Vite on :5173 with proxy
npm test           # unit + end-to-end tests against mocked Jellyfin/Seerr/Trakt
npm run typecheck
npx tsx tests/helpers/serve-mocks.ts   # fake Jellyfin :18096 / Seerr :15055 / Sonarr :18989 / Radarr :17878 / Home Assistant :18123
```

The mock services are for development only. Their data is never shown as live information.
