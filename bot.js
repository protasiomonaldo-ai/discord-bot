import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActivityType,
} from "discord.js";
import express from "express";
import pg from "pg";
import fetch from "node-fetch";

const { Pool } = pg;

// ─── CONFIG ────────────────────────────────────────────────────────────────────
const BOT_TOKEN      = process.env.DISCORD_BOT_TOKEN;
const CLIENT_ID      = process.env.DISCORD_CLIENT_ID;
const CLIENT_SECRET  = process.env.DISCORD_CLIENT_SECRET;
const DATABASE_URL   = process.env.DATABASE_URL;
const PORT           = process.env.PORT || 3000;
const BASE_URL       = process.env.BASE_URL || `http://localhost:${PORT}`;
const PREFIX         = "!";
const DISCORD_API    = "https://discord.com/api/v10";
const ALLOWED_SERVER = process.env.ALLOWED_SERVER_ID || null; // Se impostato, comandi solo in quel server
const OAUTH_SCOPES   = ["identify", "guilds.join"];
const REDIRECT_URI   = `${BASE_URL}/callback`;

// ─── RATE-LIMIT AWARE FETCH ───────────────────────────────────────────────────
// Retries on 429, respects Retry-After, wraps all Discord API calls
async function discordFetch(url, options = {}, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, options);

    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      const retryAfter = (body.retry_after ?? 1) * 1000;
      console.warn(`[RATE LIMIT] ${url} — waiting ${retryAfter}ms`);
      await sleep(retryAfter + 200);
      continue;
    }

    return res;
  }
  throw new Error(`Rate limited after ${retries} retries: ${url}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Parses Discord error code from response body
async function parseDiscordError(res) {
  try {
    const body = await res.json();
    return {
      status: res.status,
      code: body.code ?? null,
      message: body.message ?? `HTTP ${res.status}`,
    };
  } catch {
    return { status: res.status, code: null, message: `HTTP ${res.status}` };
  }
}

// ─── DATABASE ──────────────────────────────────────────────────────────────────
const pool = new Pool({ connectionString: DATABASE_URL });

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS authorized_users (
      id                SERIAL PRIMARY KEY,
      discord_id        TEXT UNIQUE NOT NULL,
      username          TEXT NOT NULL,
      discriminator     TEXT DEFAULT '0',
      avatar            TEXT,
      access_token      TEXT NOT NULL,
      refresh_token     TEXT,
      token_expires_at  BIGINT,
      auth_type         TEXT DEFAULT 'oauth',
      is_valid          BOOLEAN DEFAULT TRUE,
      last_checked_at   TIMESTAMP,
      created_at        TIMESTAMP DEFAULT NOW(),
      updated_at        TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS join_logs (
      id            SERIAL PRIMARY KEY,
      discord_id    TEXT NOT NULL,
      server_id     TEXT NOT NULL,
      success       BOOLEAN NOT NULL,
      http_status   INT,
      error_code    INT,
      error_message TEXT,
      created_at    TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  console.log("[DB] Tables ready");
}

async function getSetting(key) {
  const res = await pool.query("SELECT value FROM settings WHERE key=$1", [key]);
  return res.rows[0]?.value ?? null;
}

async function setSetting(key, value) {
  await pool.query(
    "INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [key, value]
  );
}

// Returns the active whitelist server ID (DB overrides env variable)
async function getWhitelistServer() {
  return await getSetting("allowed_server_id") ?? ALLOWED_SERVER;
}

async function upsertUser(data) {
  await pool.query(
    `INSERT INTO authorized_users
      (discord_id, username, discriminator, avatar, access_token, refresh_token,
       token_expires_at, auth_type, is_valid, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,NOW())
     ON CONFLICT (discord_id) DO UPDATE SET
       username         = EXCLUDED.username,
       discriminator    = EXCLUDED.discriminator,
       avatar           = EXCLUDED.avatar,
       access_token     = EXCLUDED.access_token,
       refresh_token    = EXCLUDED.refresh_token,
       token_expires_at = EXCLUDED.token_expires_at,
       auth_type        = EXCLUDED.auth_type,
       is_valid         = TRUE,
       updated_at       = NOW()`,
    [
      data.discord_id, data.username, data.discriminator ?? "0",
      data.avatar ?? null, data.access_token, data.refresh_token ?? null,
      data.token_expires_at ?? null, data.auth_type ?? "oauth",
    ]
  );
}

async function markUserInvalid(discord_id) {
  await pool.query(
    `UPDATE authorized_users SET is_valid=FALSE, last_checked_at=NOW() WHERE discord_id=$1`,
    [discord_id]
  );
}

async function markUserChecked(discord_id) {
  await pool.query(
    `UPDATE authorized_users SET last_checked_at=NOW() WHERE discord_id=$1`,
    [discord_id]
  );
}

async function getAllUsers(onlyValid = false) {
  const where = onlyValid ? "WHERE is_valid=TRUE" : "";
  const res = await pool.query(
    `SELECT * FROM authorized_users ${where} ORDER BY created_at DESC`
  );
  return res.rows;
}

async function getUserCount() {
  const res = await pool.query("SELECT COUNT(*) FROM authorized_users WHERE is_valid=TRUE");
  return parseInt(res.rows[0].count);
}

async function logJoin(discord_id, server_id, success, http_status = null, error_code = null, error_message = null) {
  await pool.query(
    "INSERT INTO join_logs (discord_id, server_id, success, http_status, error_code, error_message) VALUES ($1,$2,$3,$4,$5,$6)",
    [discord_id, server_id, success, http_status, error_code, error_message]
  );
}

// ─── OAUTH2 HELPERS ────────────────────────────────────────────────────────────
function getOAuthURL() {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: OAUTH_SCOPES.join(" "),
    prompt: "consent",
  });
  return `https://discord.com/oauth2/authorize?${params}`;
}

async function exchangeCode(code) {
  const res = await fetch(`${DISCORD_API}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
    }),
  });
  if (!res.ok) {
    const err = await parseDiscordError(res);
    throw new Error(`Token exchange failed: ${err.message} (${err.status})`);
  }
  return res.json();
}

// Returns new token data or null if refresh is not possible/failed
async function tryRefreshToken(user) {
  if (!user.refresh_token) return null;
  try {
    const res = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: user.refresh_token,
      }),
    });
    if (!res.ok) return null;
    return res.json();
  } catch {
    return null;
  }
}

async function getDiscordUser(access_token) {
  const res = await discordFetch(`${DISCORD_API}/users/@me`, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!res.ok) {
    const err = await parseDiscordError(res);
    throw new Error(`Failed to fetch user: ${err.message}`);
  }
  return res.json();
}

// Returns { added, alreadyIn, revoked, noPerms, rateLimited, otherError }
async function addUserToGuild(user, guild_id) {
  // Check token expiry before calling API
  if (user.token_expires_at && Date.now() > user.token_expires_at) {
    if (user.auth_type === "oauth") {
      const refreshed = await tryRefreshToken(user);
      if (refreshed) {
        await upsertUser({
          ...user,
          access_token: refreshed.access_token,
          refresh_token: refreshed.refresh_token,
          token_expires_at: Date.now() + refreshed.expires_in * 1000,
        });
        user = { ...user, access_token: refreshed.access_token };
      } else {
        await markUserInvalid(user.discord_id);
        await logJoin(user.discord_id, guild_id, false, null, null, "Token expired, refresh failed");
        return "revoked";
      }
    }
  }

  const res = await discordFetch(
    `${DISCORD_API}/guilds/${guild_id}/members/${user.discord_id}`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bot ${BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ access_token: user.access_token }),
    }
  );

  if (res.status === 201) {
    await logJoin(user.discord_id, guild_id, true, 201);
    return "added";
  }
  if (res.status === 204) {
    await logJoin(user.discord_id, guild_id, true, 204);
    return "alreadyIn";
  }

  const err = await parseDiscordError(res);

  // 401/403 — token revoked or missing guilds.join scope
  if (res.status === 401 || (res.status === 403 && err.code === 50013)) {
    await markUserInvalid(user.discord_id);
    await logJoin(user.discord_id, guild_id, false, res.status, err.code, "Authorization revoked");
    return "revoked";
  }

  // 403 — bot missing permissions in that guild
  if (res.status === 403) {
    await logJoin(user.discord_id, guild_id, false, res.status, err.code, "Bot missing permissions");
    return "noPerms";
  }

  // 404 — guild not found or bot not in guild
  if (res.status === 404) {
    await logJoin(user.discord_id, guild_id, false, res.status, err.code, "Guild not found or bot not in it");
    return "notFound";
  }

  await logJoin(user.discord_id, guild_id, false, res.status, err.code, err.message);
  return "otherError";
}

// Validates a token (checks expiry first, then hits API)
async function validateAndRefreshUser(user) {
  // Token expiry check (skip API call if we know it's expired and no refresh)
  const expired = user.token_expires_at && Date.now() > user.token_expires_at;

  if (expired && !user.refresh_token) {
    await markUserInvalid(user.discord_id);
    return { valid: false, refreshed: false };
  }

  if (expired && user.refresh_token) {
    const newToken = await tryRefreshToken(user);
    if (newToken) {
      await upsertUser({
        ...user,
        access_token: newToken.access_token,
        refresh_token: newToken.refresh_token,
        token_expires_at: Date.now() + newToken.expires_in * 1000,
      });
      await markUserChecked(user.discord_id);
      return { valid: true, refreshed: true };
    } else {
      await markUserInvalid(user.discord_id);
      return { valid: false, refreshed: false };
    }
  }

  // Token not expired — verify with API
  try {
    const res = await discordFetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${user.access_token}` },
    });
    if (res.ok) {
      await markUserChecked(user.discord_id);
      return { valid: true, refreshed: false };
    }
    // Try refresh on failure
    if (user.refresh_token) {
      const newToken = await tryRefreshToken(user);
      if (newToken) {
        await upsertUser({
          ...user,
          access_token: newToken.access_token,
          refresh_token: newToken.refresh_token,
          token_expires_at: Date.now() + newToken.expires_in * 1000,
        });
        await markUserChecked(user.discord_id);
        return { valid: true, refreshed: true };
      }
    }
    await markUserInvalid(user.discord_id);
    return { valid: false, refreshed: false };
  } catch {
    return { valid: false, refreshed: false };
  }
}

// ─── DISCORD BOT ───────────────────────────────────────────────────────────────
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
});

// ─── SLASH COMMANDS ───────────────────────────────────────────────────────────
const slashCommands = [
  new SlashCommandBuilder().setName("get_token").setDescription("Get your OAuth2 authorization link"),
  new SlashCommandBuilder().setName("auth").setDescription("Complete OAuth2 with your code")
    .addStringOption((o) => o.setName("code").setDescription("OAuth2 code").setRequired(true)),
  new SlashCommandBuilder().setName("auth_token").setDescription("Authenticate with a Discord token (DMs only)")
    .addStringOption((o) => o.setName("token").setDescription("Your token").setRequired(true)),
  new SlashCommandBuilder().setName("list_users").setDescription("List all authorized users"),
  new SlashCommandBuilder().setName("check_tokens").setDescription("Check and refresh all stored tokens"),
  new SlashCommandBuilder().setName("djoin").setDescription("Add all valid users to a server")
    .addStringOption((o) => o.setName("server_id").setDescription("Target server ID").setRequired(true)),
  new SlashCommandBuilder().setName("servers").setDescription("List servers the bot is in"),
  new SlashCommandBuilder().setName("invite").setDescription("Get the bot invite link"),
  new SlashCommandBuilder().setName("leave").setDescription("Make the bot leave a server")
    .addStringOption((o) => o.setName("server_id").setDescription("Server ID to leave").setRequired(true)),
  new SlashCommandBuilder().setName("set_whitelist").setDescription("Restrict commands to one server (use 'off' to disable)")
    .addStringOption((o) => o.setName("server_id").setDescription("Server ID or 'off'").setRequired(true)),
  new SlashCommandBuilder().setName("help").setDescription("Show all commands"),
  new SlashCommandBuilder().setName("token_help").setDescription("Token authentication guide"),
].map((c) => c.toJSON());

async function registerSlashCommands() {
  const rest = new REST({ version: "10" }).setToken(BOT_TOKEN);
  try {
    // Register globally (can take up to 1 hour to propagate)
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: slashCommands });
    console.log("[BOT] Global slash commands registered (may take up to 1h to appear)");

    // Also register in every guild for immediate availability
    for (const [guildId] of client.guilds.cache) {
      try {
        await rest.put(Routes.applicationGuildCommands(CLIENT_ID, guildId), { body: slashCommands });
        console.log(`[BOT] Guild commands registered in ${guildId}`);
      } catch {
        // Not critical — global will kick in eventually
      }
    }
  } catch (e) {
    console.error("[BOT] Slash command registration failed:", e.message);
  }
}

// ─── COMMAND HANDLERS ─────────────────────────────────────────────────────────
async function handleGetToken(respond) {
  const url = getOAuthURL();
  const embed = new EmbedBuilder()
    .setTitle("🔗 OAuth2 Authorization Link")
    .setDescription(`Click below to authorize:\n\n[**Authorize Here**](${url})\n\nThis requests the \`guilds.join\` permission.\nThe link is single-use — get a new one with \`!get_token\` if it expires.`)
    .setColor(0x5865f2);
  await respond({ embeds: [embed], ephemeral: true });
}

async function handleAuth(code, respond) {
  try {
    const tokenData = await exchangeCode(code);
    const user = await getDiscordUser(tokenData.access_token);
    await upsertUser({
      discord_id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      avatar: user.avatar,
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      token_expires_at: Date.now() + tokenData.expires_in * 1000,
      auth_type: "oauth",
    });
    const embed = new EmbedBuilder()
      .setTitle("✅ Authorization Successful")
      .setDescription(`**${user.username}** saved to database.`)
      .setColor(0x57f287)
      .setThumbnail(user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png` : null);
    await respond({ embeds: [embed], ephemeral: true });
  } catch (e) {
    const embed = new EmbedBuilder()
      .setTitle("❌ Authorization Failed")
      .setDescription(`\`${e.message}\`\n\nMake sure you copied the full code from the URL.`)
      .setColor(0xed4245);
    await respond({ embeds: [embed], ephemeral: true });
  }
}

async function handleAuthToken(token, respond, isDM = false) {
  if (!isDM) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("⚠️ Use DMs Only")
        .setDescription("Send `!auth_token` in a **Direct Message** with the bot to protect your token.")
        .setColor(0xfee75c)],
      ephemeral: true,
    });
    return;
  }
  try {
    const res = await discordFetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: token },
    });
    if (!res.ok) {
      const err = await parseDiscordError(res);
      throw new Error(err.message);
    }
    const user = await res.json();
    await upsertUser({
      discord_id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      avatar: user.avatar,
      access_token: token,
      refresh_token: null,
      token_expires_at: null,
      auth_type: "token",
    });
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("✅ Token Saved")
        .setDescription(`**${user.username}** authenticated via token.`)
        .setColor(0x57f287)],
    });
  } catch (e) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("❌ Invalid Token")
        .setDescription(`Could not validate: \`${e.message}\``)
        .setColor(0xed4245)],
    });
  }
}

async function handleListUsers(respond) {
  const users = await getAllUsers();
  if (users.length === 0) {
    await respond({
      embeds: [new EmbedBuilder().setTitle("📋 Authorized Users").setDescription("No users yet.").setColor(0x5865f2)],
      ephemeral: true,
    });
    return;
  }
  const valid = users.filter((u) => u.is_valid);
  const invalid = users.filter((u) => !u.is_valid);
  const lines = valid.slice(0, 15).map((u, i) =>
    `\`${i + 1}\` **${u.username}** · \`${u.discord_id}\` [${u.auth_type}]`
  ).join("\n");
  const embed = new EmbedBuilder()
    .setTitle(`📋 Users — ${valid.length} valid, ${invalid.length} invalid`)
    .setDescription(lines + (valid.length > 15 ? `\n… and ${valid.length - 15} more` : ""))
    .setColor(0x5865f2)
    .setFooter({ text: `Total in DB: ${users.length}` });
  await respond({ embeds: [embed], ephemeral: true });
}

async function handleCheckTokens(respond) {
  const users = await getAllUsers();
  if (users.length === 0) {
    await respond({ content: "No users in database.", ephemeral: true });
    return;
  }
  await respond({ content: `🔄 Checking ${users.length} tokens…`, ephemeral: true });

  let valid = 0, refreshed = 0, invalid = 0;
  // Process in small batches to avoid hammering the API
  for (let i = 0; i < users.length; i += 5) {
    const batch = users.slice(i, i + 5);
    await Promise.all(batch.map(async (user) => {
      const result = await validateAndRefreshUser(user);
      if (result.valid && result.refreshed) { valid++; refreshed++; }
      else if (result.valid) { valid++; }
      else { invalid++; }
    }));
    await sleep(500); // Pause between batches
  }

  const embed = new EmbedBuilder()
    .setTitle("🔍 Token Check Complete")
    .addFields(
      { name: "✅ Valid", value: `${valid}`, inline: true },
      { name: "🔄 Refreshed", value: `${refreshed}`, inline: true },
      { name: "❌ Invalid / Revoked", value: `${invalid}`, inline: true },
    )
    .setColor(invalid > 0 ? 0xfee75c : 0x57f287)
    .setTimestamp();
  await respond({ embeds: [embed], ephemeral: true });
}

async function handleDjoin(guildId, respond) {
  // Validate guild ID format
  if (!/^\d{17,20}$/.test(guildId)) {
    await respond({ content: "❌ Invalid server ID format.", ephemeral: true });
    return;
  }

  // Check if bot is actually in that guild
  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("❌ Bot Not In That Server")
        .setDescription("The bot must be a member of the target server before using `!djoin`.\nUse `!invite` to get the invite link.")
        .setColor(0xed4245)],
      ephemeral: true,
    });
    return;
  }

  // Check bot permissions in that guild
  const me = guild.members.me;
  if (!me?.permissions.has("CreateInstantInvite") && !me?.permissions.has("Administrator")) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("⚠️ Missing Permissions")
        .setDescription("The bot needs **Create Invite** permission (or Administrator) in the target server.")
        .setColor(0xfee75c)],
      ephemeral: true,
    });
    return;
  }

  const users = await getAllUsers(true); // Only valid users
  if (users.length === 0) {
    await respond({ content: "❌ No valid authorized users in database. Run `!check_tokens` first.", ephemeral: true });
    return;
  }

  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("🚀 Mass Join Started")
      .setDescription(`Adding **${users.length}** valid users to **${guild.name}**…\nThis may take a while.`)
      .setColor(0xfee75c)],
    ephemeral: true,
  });

  const results = { added: 0, alreadyIn: 0, revoked: 0, noPerms: 0, notFound: 0, otherError: 0 };

  for (const user of users) {
    const outcome = await addUserToGuild(user, guildId);
    results[outcome] = (results[outcome] ?? 0) + 1;
    // Delay between requests to avoid rate limits (Discord recommends ~1 req/s for this endpoint)
    await sleep(1100);
  }

  const embed = new EmbedBuilder()
    .setTitle("✅ Mass Join Complete")
    .setDescription(`Server: **${guild.name}** (\`${guildId}\`)`)
    .addFields(
      { name: "➕ Added", value: `${results.added}`, inline: true },
      { name: "🔄 Already In", value: `${results.alreadyIn}`, inline: true },
      { name: "🔑 Revoked/Expired", value: `${results.revoked}`, inline: true },
      { name: "🚫 No Permissions", value: `${results.noPerms}`, inline: true },
      { name: "🔍 Guild Not Found", value: `${results.notFound}`, inline: true },
      { name: "❌ Other Errors", value: `${results.otherError}`, inline: true },
    )
    .setColor(0x57f287)
    .setTimestamp();
  await respond({ embeds: [embed], ephemeral: true });
}

async function handleServers(respond) {
  const guilds = client.guilds.cache;
  const lines = [...guilds.values()]
    .sort((a, b) => b.memberCount - a.memberCount)
    .map((g) => `• **${g.name}** — \`${g.id}\` (${g.memberCount ?? "?"} members)`)
    .join("\n");
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle(`🌐 Bot Servers (${guilds.size})`)
      .setDescription(lines || "Not in any servers.")
      .setColor(0x5865f2)],
    ephemeral: true,
  });
}

async function handleInvite(respond) {
  const url = `https://discord.com/api/oauth2/authorize?client_id=${CLIENT_ID}&permissions=268435456&scope=bot%20applications.commands`;
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("🤖 Bot Invite Link")
      .setDescription(`[**Invite Bot to Server**](${url})\n\nRequired permission: **Create Invite**`)
      .setColor(0x5865f2)],
    ephemeral: true,
  });
}

async function handleHelp(respond) {
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("📖 Bot Commands")
      .setColor(0x5865f2)
      .addFields(
        { name: "🔐 Authentication", value: "`!get_token` — OAuth2 link\n`!auth <code>` — Complete OAuth\n`!auth_token <token>` — Token (DMs only)" },
        { name: "👥 Users", value: "`!list_users` — List valid users\n`!check_tokens` — Validate & refresh all tokens" },
        { name: "🚀 Actions", value: "`!djoin <server_id>` — Add ALL valid users to server" },
        { name: "🛠️ Bot", value: "`!servers` — List bot servers\n`!invite` — Invite link\n`!leave <server_id>` — Bot leaves a server\n`!set_whitelist <server_id>` — Commands only in that server\n`!set_whitelist off` — Disable whitelist" },
        { name: "❓ Help", value: "`!help` — This menu\n`!token_help` — Token auth guide" },
      )
      .setFooter({ text: "All commands also work as /slash commands" })],
    ephemeral: true,
  });
}

async function handleLeave(guildId, respond) {
  if (!/^\d{17,20}$/.test(guildId)) {
    await respond({ embeds: [new EmbedBuilder().setTitle("❌ ID non valido").setColor(0xed4245)], ephemeral: true });
    return;
  }
  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("❌ Server non trovato")
        .setDescription("Il bot non è in quel server, o l'ID è errato.")
        .setColor(0xed4245)],
      ephemeral: true,
    });
    return;
  }
  const name = guild.name;
  await guild.leave();
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("🚪 Bot uscito dal server")
      .setDescription(`Il bot ha lasciato **${name}** (\`${guildId}\`).`)
      .setColor(0x57f287)],
    ephemeral: true,
  });
}

async function handleSetWhitelist(serverId, respond) {
  if (serverId.toLowerCase() === "off") {
    await setSetting("allowed_server_id", "");
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("🔓 Whitelist disattivata")
        .setDescription("I comandi ora funzionano in **tutti** i server.")
        .setColor(0x57f287)],
      ephemeral: true,
    });
    return;
  }
  if (!/^\d{17,20}$/.test(serverId)) {
    await respond({
      embeds: [new EmbedBuilder()
        .setTitle("❌ ID non valido")
        .setDescription("Usa un ID server valido oppure `off` per disattivare.")
        .setColor(0xed4245)],
      ephemeral: true,
    });
    return;
  }
  await setSetting("allowed_server_id", serverId);
  const guild = client.guilds.cache.get(serverId);
  const name = guild ? `**${guild.name}**` : `\`${serverId}\``;
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("🔒 Whitelist attivata")
      .setDescription(`I comandi funzioneranno solo nel server ${name}.\n\nPer disattivare usa \`!set_whitelist off\`.`)
      .setColor(0x5865f2)],
    ephemeral: true,
  });
}

async function handleTokenHelp(respond) {
  await respond({
    embeds: [new EmbedBuilder()
      .setTitle("🔑 Token Authentication Guide")
      .setColor(0x5865f2)
      .setDescription(
        "**Preferred:** Use `!get_token` for OAuth2 (safest, auto-refreshes)\n\n" +
        "**Alternative — User Token:**\n" +
        "1. Open Discord in browser\n" +
        "2. Press F12 → Console\n" +
        "3. Run: `webpackChunkdiscord_app.push([[0],{},e=>{m=[];for(let c in e.c)m.push(e.c[c])}]);m.filter(m=>m?.exports?.default?.getToken).map(m=>m.exports.default.getToken())[0]`\n" +
        "4. Copy the token\n" +
        "5. DM the bot: `!auth_token YOUR_TOKEN`\n\n" +
        "⚠️ Never share your token in public channels!"
      )],
    ephemeral: true,
  });
}

// ─── ROUTING HELPERS ──────────────────────────────────────────────────────────
async function route(cmd, args, respond, isDM, guildId = null) {
  // Whitelist check — skip for DMs and help commands
  if (!isDM && cmd !== "help" && cmd !== "token_help") {
    const whitelist = await getWhitelistServer();
    if (whitelist && whitelist !== "" && guildId && guildId !== whitelist) {
      return; // Silently ignore — don't reveal the whitelist exists
    }
  }

  if (cmd === "get_token")               return handleGetToken(respond);
  if (cmd === "auth" && args[0])         return handleAuth(args[0], respond);
  if (cmd === "auth_token" && args[0])   return handleAuthToken(args[0], respond, isDM);
  if (cmd === "list_users")              return handleListUsers(respond);
  if (cmd === "check_tokens")            return handleCheckTokens(respond);
  if (cmd === "djoin" && args[0])        return handleDjoin(args[0], respond);
  if (cmd === "servers")                 return handleServers(respond);
  if (cmd === "invite")                  return handleInvite(respond);
  if (cmd === "leave" && args[0])        return handleLeave(args[0], respond);
  if (cmd === "set_whitelist" && args[0]) return handleSetWhitelist(args[0], respond);
  if (cmd === "help")                    return handleHelp(respond);
  if (cmd === "token_help")              return handleTokenHelp(respond);
}

// ─── MESSAGE HANDLER ──────────────────────────────────────────────────────────
client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  if (!message.content.startsWith(PREFIX)) return;
  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const cmd = args.shift().toLowerCase();
  const isDM = message.channel.type === 1;
  const guildId = message.guild?.id ?? null;
  await route(cmd, args, (opts) => message.reply(opts), isDM, guildId);
});

// ─── SLASH HANDLER ────────────────────────────────────────────────────────────
client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  await interaction.deferReply({ ephemeral: true }).catch(() => {});
  const isDM = !interaction.guild;
  const guildId = interaction.guild?.id ?? null;
  const opts = interaction.options;
  const respond = (o) => interaction.editReply(o).catch(() => interaction.followUp(o));
  const args = [
    opts.getString("code") ?? opts.getString("token") ?? opts.getString("server_id"),
  ].filter(Boolean);
  await route(interaction.commandName, args, respond, isDM, guildId);
});

// ─── BOT READY ────────────────────────────────────────────────────────────────
client.once("ready", async () => {
  console.log(`[BOT] Logged in as ${client.user.tag}`);
  const count = await getUserCount().catch(() => 0);
  client.user.setActivity(`${count} users | !help`, { type: ActivityType.Watching });
  await registerSlashCommands();
});

// ─── WEB SERVER ───────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get("/", async (_req, res) => {
  const count = await getUserCount().catch(() => 0);
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Discord Bot</title>
  <style>
    *{margin:0;padding:0;box-sizing:border-box}
    body{background:#1a1a2e;color:#fff;font-family:'Segoe UI',sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center}
    .card{background:#16213e;border-radius:16px;padding:48px;text-align:center;max-width:480px;width:90%;box-shadow:0 8px 32px rgba(0,0,0,.4)}
    .logo{font-size:64px;margin-bottom:16px}
    h1{font-size:28px;margin-bottom:8px;color:#5865f2}
    p{color:#aaa;margin-bottom:24px;line-height:1.6}
    .stat{background:#0f3460;border-radius:8px;padding:16px;margin-bottom:24px;font-size:32px;font-weight:bold}
    .stat span{display:block;font-size:12px;color:#aaa;margin-top:4px;font-weight:normal}
    .btn{display:inline-block;padding:14px 36px;border-radius:8px;background:#5865f2;color:#fff;text-decoration:none;font-weight:bold;font-size:16px;transition:background .2s}
    .btn:hover{background:#4752c4}
    .status{margin-top:16px;font-size:12px;color:#57f287}
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🤖</div>
    <h1>Discord Bot</h1>
    <p>OAuth2 management with guilds.join support</p>
    <div class="stat">${count}<span>Authorized Users</span></div>
    <a class="btn" href="/auth">Authorize with Discord</a>
    <div class="status">● Online</div>
  </div>
</body>
</html>`);
});

app.get("/auth", (_req, res) => res.redirect(getOAuthURL()));

app.get("/callback", async (req, res) => {
  const { code, error } = req.query;
  if (error || !code) {
    return res.status(400).send(errorPage("Authorization cancelled or denied."));
  }
  try {
    const tokenData = await exchangeCode(code);
    const user = await getDiscordUser(tokenData.access_token);
    await upsertUser({
      discord_id: user.id, username: user.username, discriminator: user.discriminator,
      avatar: user.avatar, access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      token_expires_at: Date.now() + tokenData.expires_in * 1000,
      auth_type: "oauth",
    });
    res.send(successPage(user));
  } catch (e) {
    res.status(500).send(errorPage(e.message));
  }
});

app.get("/api/users", async (_req, res) => {
  const users = await getAllUsers();
  res.json(users.map((u) => ({
    discord_id: u.discord_id, username: u.username,
    avatar: u.avatar, auth_type: u.auth_type,
    is_valid: u.is_valid, created_at: u.created_at,
  })));
});

app.get("/api/stats", async (_req, res) => {
  const count = await getUserCount();
  res.json({ authorized_users: count, bot_guilds: client.guilds.cache.size, status: "online" });
});

function successPage(user) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><title>Authorized</title>
  <style>body{background:#1a1a2e;color:#fff;font-family:'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  .card{background:#16213e;border-radius:16px;padding:48px;text-align:center;max-width:400px}
  h1{color:#57f287;font-size:28px;margin-bottom:12px}p{color:#aaa}img{border-radius:50%;margin-bottom:16px}</style>
  </head><body><div class="card">
  ${user.avatar ? `<img src="https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png" width="80" height="80"/>` : ""}
  <h1>✅ Authorized!</h1>
  <p><strong>${user.username}</strong> has been added.<br/>You can close this window.</p>
  </div></body></html>`;
}

function errorPage(msg) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><title>Error</title>
  <style>body{background:#1a1a2e;color:#fff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .card{background:#16213e;border-radius:16px;padding:48px;text-align:center;max-width:400px}h1{color:#ed4245}p{color:#aaa;margin-top:12px}</style>
  </head><body><div class="card"><h1>❌ Error</h1><p>${msg}</p></div></body></html>`;
}

// ─── START ────────────────────────────────────────────────────────────────────

// Start Express IMMEDIATELY so Railway healthcheck passes before anything else
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`[WEB] Listening on port ${PORT}`);
});

async function start() {
  if (!BOT_TOKEN)     { console.error("[FATAL] Missing DISCORD_BOT_TOKEN"); return; }
  if (!CLIENT_ID)     { console.error("[FATAL] Missing DISCORD_CLIENT_ID"); return; }
  if (!CLIENT_SECRET) { console.error("[FATAL] Missing DISCORD_CLIENT_SECRET"); return; }
  if (!DATABASE_URL)  { console.error("[FATAL] Missing DATABASE_URL"); return; }

  // Then init DB and Discord
  await initDB();
  await client.login(BOT_TOKEN);
}

start().catch((e) => {
  console.error("[FATAL]", e.message);
});
