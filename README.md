# Guild Mission Control

Guild Mission Control is a self-hosted Discord Forum mission board for gaming communities. Members can create missions, recruit teammates into specific roles, coordinate in Discord threads, request assistance, and review past missions from a pinned control post.

An optional web portal gives members a browser interface and staff a moderation console. It uses the same SQLite database as the bot. Forum cards update when Discord accepts the change, with a retry queue for temporary failures.

## Install the Discord app

1. Create an application and bot in the Discord Developer Portal. In **Installation**, enable **Guild Install**, select a Discord-provided install link, and add the `bot` and `applications.commands` scopes. Use the link to add the bot to the intended server. Leave the **Interactions Endpoint URL** empty so Discord delivers interactions over the Gateway. [Discord app setup](https://docs.discord.com/developers/quick-start/getting-started)
2. Grant the bot **View Channel**, **Send Messages**, **Send Messages in Threads**, **Read Message History**, **Embed Links**, **Manage Threads**, and **Manage Channels**. Forum post creation uses **Send Messages** and pinning the forum post uses **Manage Threads**. Grant channel permissions on the mission forum where possible. Automatic forum creation needs **Manage Channels** on the server. [Discord forum and thread API](https://docs.discord.com/developers/resources/channel#start-thread-in-forum-or-media-channel)
3. Under **Bot**, copy the bot token into the deployment's `.env` file. For a single server, turn on Developer Mode in Discord, copy the server ID, and set `DISCORD_GUILD_ID` as well. Privileged Gateway intents can stay disabled.
4. Start the bot with either deployment method below. In a channel where commands are allowed, a member with **Manage Channels** runs `/gmc-setup`. The command creates `📋・mission-board` with server-level **Manage Channels** permission, or configures the existing forum selected with its `forum` option when the operator can view and manage that forum. It creates the mission category tags and pins the **Guild Mission Control** post. To control access through an existing category or role, create a dedicated forum with those permissions first, then select it in `/gmc-setup`.
5. Open the pinned post as an ordinary member and try **Post Mission** and **Browse Missions**. Use the board controls for posts that should appear in the bot's lists and history. Allow ordinary members to view the forum and reply in its threads wherever they should be able to coordinate.

## Deploy with Docker Compose

Install Docker Engine or Docker Desktop with the Compose plugin. Copy `.env.example` to `.env` and set `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. Keep the file private. Run these commands from the repository root.

```sh
docker compose config --quiet
docker compose up --build -d --wait
docker compose ps
docker compose logs --tail=100 gmc
```

Compose runs one application instance as a non-root user and stores SQLite at `/app/data/gmc.sqlite` on the `mission-data` volume. Keep one running bot process per database. The Fastify port is bound to the host loopback interface. Change `GMC_HOST_PORT` in `.env` if port `3000` is already in use. The bot needs outbound HTTPS and WebSocket access to Discord.

```sh
curl http://127.0.0.1:3000/healthz
curl http://127.0.0.1:3000/readyz
```

`/healthz` indicates that the application is running. `/readyz` reports HTTP 200 when Discord is connected, `/gmc-setup` has registered, and the database responds. Compose uses the readiness route for its container health check.

## Run directly with Node.js

Use Node.js **24.22.x LTS** and npm. Copy `.env.example` to `.env` and set the Discord values before start. The configured data directory must be writable by the account that starts the bot.

```sh
npm ci
npm test
npm run build
npm start
```

| Setting | Default | Purpose |
| --- | --- | --- |
| `DISCORD_TOKEN` | Required | Bot token from the Discord Developer Portal |
| `DISCORD_GUILD_ID` | Unset | Scope the bot and its setup command to one server |
| `SQLITE_PATH` | `./data/gmc.sqlite` | SQLite database path for direct Node deployments |
| `HOST` | `127.0.0.1` | Fastify bind address for direct Node deployments |
| `PORT` | `3000` | Fastify port for direct Node deployments |
| `LOG_LEVEL` | `info` | Application log level |
| `GMC_HOST_PORT` | `3000` | Host loopback port published by Compose |
| `WEB_BASE_URL` | Unset | Public HTTPS origin of the web portal, such as `https://missions.example.org` |
| `DISCORD_CLIENT_SECRET` | Unset | OAuth2 client secret from the Developer Portal, for Discord sign-in |
| `WEB_SESSION_SECRET` | Unset | At least 32 random characters used to sign sign-in cookies |
| `DISCORD_CLIENT_ID` | Bot application ID | OAuth2 client ID, if it differs from the bot's application |

The web portal stays off until `WEB_BASE_URL`, `DISCORD_CLIENT_SECRET` and `WEB_SESSION_SECRET` are all set, and it requires `DISCORD_GUILD_ID`. Startup stops with a message if only some of them are set.

## Use the mission board

| Control | What members can do |
| --- | --- |
| **Post Mission** | Choose the crew size and any reserved roles, then pick a category and enter mission details. The bot publishes a forum thread whose name includes the mission's numeric ID. |
| **Browse Missions** | Filter current missions, read their briefings, and open their forum posts. |
| **My Missions** | Find missions you posted or joined, including missions you later left. |
| **Mission History** | Find completed and cancelled missions and open their stored briefings and activity logs. |
| **Notification Preferences** | Opt in to direct messages for new missions, assistance requests, and updates to missions you lead or join. |
| **Player Profile** | Privately record your guild handle, equipment or resources, and preferred roles for this server. |
| **Help and Instructions** | Review the controls and mission workflow in Discord. |

Enter an optional start time such as `2027-01-15 20:00 UTC` or `2027-01-15T15:00-05:00`. Discord displays it in the reader's local time. Include requirements in the briefing and use the optional rally-point field to tell the crew where to meet.

In **Post Mission**, use **Total crew size** to pick 1–25 available seats. The default is four, and the mission lead has a separate seat. Use **Add or Edit Crew Role** to pick a role and enter how many seats to reserve. For example, with a total of four, add one **Coordinator** and two **Support** seats. The remaining seat stays open as **General Crew**. Choose **Custom role** to enter a different name. To remove a role, select it and enter `0`. Pick a category to open the mission briefing when the crew setup is ready.

Each mission's starter includes its open seats or current status and a short briefing for Discord's forum preview. Open the mission post to use **Choose Crew Role** when the mission has named roles or **Join Crew** for general signups. Use **Leave Crew** to release a seat and **Activity Log** to review changes. Use thread replies to coordinate location, voice, and any changes before departure. The organizer or a moderator uses **Manage Mission** to start, complete, or cancel it. The mission lead and crew can use **Request Assistance** to send a help request to members who opted in. Closing a mission preserves it in **Mission History**. Completing a mission also archives its Discord thread so it leaves the active forum listing. The briefing, roster, and activity log stay available in **Mission History**.

The board supports Combat, Security, Logistics, Mining, Salvage, Medical, Exploration, Crew Recruitment, Construction, Training, and Social missions.

## Use the web portal

The portal is served from `/` by the bot's Fastify server. Members sign in with Discord. The portal checks membership and permissions in the configured server and mission forum.

### Enable it

1. In the Discord Developer Portal, open the bot application, then **OAuth2**. Add the exact redirect URL. If `WEB_BASE_URL=https://missions.example.org`, register `https://missions.example.org/auth/callback`. Copy the **Client Secret** into `.env`. The portal uses the `identify` scope and discards the Discord access token after identifying the account. [Discord OAuth2](https://docs.discord.com/developers/topics/oauth2#authorization-code-grant)
2. Set `WEB_BASE_URL`, `DISCORD_CLIENT_SECRET`, `WEB_SESSION_SECRET`, and `DISCORD_GUILD_ID` in `.env`. Generate the session secret with the command below and keep its output private. Changing it signs everyone out. The Discord bot and its portal can use the same application ID, in which case `DISCORD_CLIENT_ID` can stay empty.

   ```sh
   node -p "require('node:crypto').randomBytes(48).toString('hex')"
   ```

3. Publish the portal over HTTPS at the root of the configured hostname. For a reverse proxy on the same host, point it at `127.0.0.1:3000` or the port set in `GMC_HOST_PORT`. Configure DNS and TLS for the public hostname. A Caddy configuration looks like this. [Caddy reverse proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

   ```text
   missions.example.org {
     reverse_proxy 127.0.0.1:3000
   }
   ```

4. Recreate the Compose container with `docker compose up -d --wait` so it receives the new environment. For a direct Node deployment, restart `npm start`. Open the portal URL and test sign-in. Use `/gmc-setup` in Discord to create or repair the forum.

For local testing use `WEB_BASE_URL=http://localhost:3000` and register `http://localhost:3000/auth/callback` in Discord. Use the same scheme, host, and port in the browser, in `.env`, and in the redirect entry. HTTPS is required outside loopback and enables `Secure` cookies.

### Pages and access

| Area | Who can open it | What it does |
| --- | --- | --- |
| **Mission Board** | Members who can view the mission forum | Browse active missions by category and status, see seat fill by role, and answer assistance requests |
| **Mission page** | Members | Read the briefing, take or change a seat on the seat map, leave the crew, request assistance, open the forum thread and read the activity log |
| **Manage mission** | The mission lead, or anyone with **Manage Threads** in the forum | Start, complete or cancel the mission |
| **Post Mission** | Members | Choose a category, write the briefing, set the start time and rally point, and reserve seats through role controls |
| **My Missions**, **History** | Members | Missions you lead, crew or left, and completed or cancelled missions |
| **Player Profile**, **Notification Preferences**, **Help** | Members | The same private profile, direct-message settings and help as the Discord controls |
| **Staff console** | **Manage Threads** in the mission forum | Readiness checks, mission counts, the forum sync queue with **Retry now**, the direct-message outbox, recent activity, a searchable mission list with an inspector, and a board setup check |
| **Maintenance** | Staff console users with **Manage Server** | Create and download SQLite backups and PostgreSQL exports for a database dedicated to this server |

Only the owner can view their player profile. The console displays Discord names. Run `/gmc-setup` in Discord for board setup and repair. The console reports the condition of the forum, control post, category tags, and bot permissions.

Backups and exports contain member data. Download them only over HTTPS and store them privately. Each server's web backups are written to `backups/<server-id>` beside the SQLite database. In Compose that directory lives on the `mission-data` volume. If SQLite contains records for multiple Discord servers, use the host CLI for maintenance.

Run `/gmc-setup` again after enabling the portal to add its HTTPS link to the pinned Discord post.

### Security notes

- Sessions are signed, `HttpOnly`, `SameSite=Lax` cookies that last seven days. Permissions are rechecked against Discord about once a minute, so removing someone's forum access takes effect without waiting for the cookie to expire.
- Requests that change data must come from the portal's own origin and carry the portal's request header, which blocks cross-site form posts.
- The Content Security Policy limits scripts, styles, fonts, and application requests to the portal origin. Discord avatars load from `cdn.discordapp.com` and sign-in redirects through Discord.

### Develop the portal

The member site and console are TypeScript in `web/src`, compiled by `npm run build` into `dist/public/assets` alongside the server. Static files live in `web/public`. `npm test` type-checks both and runs the API tests in `tests/portal.test.ts`.

## Back up and migrate

Create consistent SQLite backups with the backup command. Use a new filename and wait for the command to finish before copying the result outside the deployment volume. For Compose, create the backup in the data volume, then copy it out.

```sh
docker compose exec gmc npm run backup -- /app/data/gmc-backup.sqlite
docker compose cp gmc:/app/data/gmc-backup.sqlite ./gmc-backup.sqlite
```

To restore, stop all bot processes using the database. Restore the backup as `gmc.sqlite` into a fresh data directory or volume, confirm it is writable by the bot user, and restart. Keep the previous volume available until you verify the restored board and history. Never mix a restored database with `-wal` or `-shm` files from another copy.

For a direct Node deployment, run `npm run backup -- ./gmc-backup.sqlite` from the project directory after building. Use `npm run export:postgres -- ./gmc-postgres.sql` to create a PostgreSQL export from the configured SQLite database. For Compose, write the export into the data volume and copy it out.

```sh
docker compose exec gmc npm run export:postgres -- /app/data/gmc-postgres.sql
docker compose cp gmc:/app/data/gmc-postgres.sql ./gmc-postgres.sql
```

Import the schema and data into an empty PostgreSQL database with `psql --set=ON_ERROR_STOP=1 --file=./gmc-postgres.sql`. The application uses SQLite at runtime.

## Verify and maintain a deployment

GitHub Actions runs the automated suite and compiles the source on Linux and Windows. A separate Linux job validates Compose, builds the image, and checks that the non-root container includes the portal assets and can write to its SQLite data volume. The automated checks use local fixtures and require no Discord credentials.

Use a staging server for a live acceptance pass before installing the bot on your main server.

1. Run `/gmc-setup` twice and confirm the same forum and pinned control post are used. Verify that an ordinary account can operate the panel.
2. With two or more accounts, post a mission with one open seat. Join from one account and confirm another account cannot take the same seat. Leave and confirm the seat opens again. Repeat with a named role.
3. Try the mission management controls as a member who neither leads nor moderates it. Start and complete a mission as the owner. Cancel another mission and verify that both appear in **Mission History**.
4. Opt in to notifications from one account, post a mission, and request assistance. Check delivery to the opted-in account. Repeat with DMs blocked for a recipient and verify board operations still succeed.
5. Restart the bot and confirm that the panel, roster, profiles, preferences, and history remain available. Make and restore a backup before relying on it for recovery.
6. If the portal is enabled, sign in through its public HTTPS URL as a member, a moderator, and an operator. Confirm that accounts without forum access or server membership are denied. Check that a seat taken on the site appears on the forum card and a seat taken in Discord appears on the site. Confirm that only the operator can create and download a backup or export. Sign out and check that the site asks for sign-in again.

For a routine update, back up the database before running `docker compose up --build -d --wait` from the updated checkout. Check container readiness and reopen a current mission after each update. Keep the named volume when replacing the deployment container.

If `/gmc-setup` does not appear, check the bot's server install, `DISCORD_GUILD_ID`, and the server's Integrations command permissions. Discord may take time to display global commands. If an interaction reports a Discord permission error, check the bot's effective permissions in the forum and its parent category, then rerun `/gmc-setup` for the bound forum. Use `docker compose logs --tail=100 gmc` to inspect runtime errors.

Use a dedicated forum or clear its existing pin before installation. Discord allows one pinned post per forum, and setup stops if a different post already occupies that slot. [Discord Forum Channels FAQ](https://support.discord.com/hc/en-us/articles/6208479917079-Forum-Channels-FAQ)

Guild Mission Control temporarily reopens an unlocked archived mission thread when updating its mission card, then restores the archived state. It also archives newly completed posts after updating their cards. A moderator lock pauses card updates until the post is unlocked. Deleting a published mission thread removes its Discord discussion. Authorized board members can still read the stored briefing and activity from the control post. Archive a thread if members should retain access to the original discussion.

## Credits

- A project contributor built the initial member portal and staff console and designed the visual theme.
- OpenAI Codex assisted with implementation, integration, testing, and deployment.
