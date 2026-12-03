'use strict';

/**
 * Discord Ticket Bot - single-file edition.
 *
 * Tickets with a PayPal / Cash App payment picker, Order Complete with
 * automatic vouch detection, automatic member and buyer roles, webhook
 * management, an in-Discord settings dashboard, HTML transcripts, logging
 * and statistics.
 *
 * Setup
 *   1. Discord Developer Portal -> your application -> Bot: copy the token and
 *      turn on "Message Content Intent" and "Server Members Intent".
 *   2. Set the DISCORD_TOKEN environment variable (Railway: Service -> Variables,
 *      Fly.io: Secrets, or a local .env file containing DISCORD_TOKEN=your-token).
 *   3. npm install, then npm start.
 *   4. Keep your data across redeploys. Railway: attach a volume to the service
 *      (found automatically). Fly.io: create a volume, mount it at /data and
 *      set the secret DATABASE_PATH=/data/ticket-bot.db.
 *   5. In your server run:  /ticket setup   then   /ticket settings
 *   6. For the member role (given on join) and the buyer role (given after a
 *      vouch): drag the bot's own role above them in Server Settings -> Roles.
 *
 * Optional environment variables
 *   GUILD_ID              register commands to one server only (instant, for testing)
 *   DATABASE_PATH         full path of the SQLite file
 *   AUTO_DEPLOY_COMMANDS  "false" to skip registering slash commands on start
 *   LOG_LEVEL             debug | info | warn | error
 *   SQLITE_DRIVER         better-sqlite3 | node
 *
 * How this file is organised
 *   Each "MODULE" section below is one part of the bot, wrapped so the parts
 *   stay isolated from each other exactly as if they were separate files.
 *   The small loader directly below connects them; the bot starts at the
 *   very end of the file.
 */

/* ============================================================== LOADER == */

const __definitions = Object.create(null);
const __cache = Object.create(null);
const __nativeRequire = require;

function __define(id, factory) {
  __definitions[id] = factory;
}

function __resolve(fromId, request) {
  const parts = fromId.split('/').slice(0, -1);
  for (const segment of request.split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  const base = parts.join('/');
  for (const candidate of [base, `${base}.js`, `${base}/index.js`]) {
    if (__definitions[candidate]) return candidate;
  }
  throw new Error(`Internal module not found: ${request} (required from ${fromId})`);
}

function __load(id) {
  if (__cache[id]) return __cache[id].exports;
  const module = { exports: {} };
  __cache[id] = module;
  const localRequire = (request) =>
    request.startsWith('.') ? __load(__resolve(id, request)) : __nativeRequire(request);
  localRequire.resolve = (request) => __nativeRequire.resolve(request);
  __definitions[id](module, module.exports, localRequire);
  return module.exports;
}

/* ================================================= MODULE: src/config.js == */

__define('src/config.js', (module, exports, require) => {
/**
 * Central runtime configuration.
 * Everything sensitive comes from environment variables - nothing is hard-coded.
 */

const path = require('node:path');

// Loads a local .env file when present (local development). On Railway the
// variables are injected by the platform and no .env file exists.
require('dotenv').config({ quiet: true });

function resolveDatabasePath() {
  if (process.env.DATABASE_PATH) return process.env.DATABASE_PATH;
  // Railway sets this automatically when a volume is attached to the service.
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    return path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'ticket-bot.db');
  }
  return path.join(process.cwd(), 'data', 'ticket-bot.db');
}

const config = {
  token: (process.env.DISCORD_TOKEN || '').trim(),
  clientId: (process.env.CLIENT_ID || '').trim() || null,
  /** Optional: register commands to one guild only (instant updates, handy for testing). */
  devGuildId: (process.env.GUILD_ID || '').trim() || null,
  /** Set to "false" to stop the bot registering slash commands on every start. */
  autoDeployCommands: (process.env.AUTO_DEPLOY_COMMANDS || 'true').toLowerCase() !== 'false',
  databasePath: resolveDatabasePath(),
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  isRailway: Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID),
  hasRailwayVolume: Boolean(process.env.RAILWAY_VOLUME_MOUNT_PATH),

  /** Brand colours used for the bot's own system messages. */
  colors: {
    brand: 0x5865f2,
    success: 0x57f287,
    danger: 0xed4245,
    warning: 0xfee75c,
    info: 0x5865f2,
    muted: 0x2b2d31,
  },

  /** Hard limits that keep the bot inside Discord's own limits. */
  limits: {
    maxCategories: 25,
    maxQuestionsPerCategory: 5,
    maxTranscriptMessages: 10000,
    /** Total bytes of images embedded directly inside one transcript file. */
    transcriptInlineImageBudget: 4 * 1024 * 1024,
    transcriptInlineImageMax: 1.5 * 1024 * 1024,
    schedulerIntervalMs: 20 * 1000,
    /** Countdown shown in a ticket before its channel is deleted. */
    deleteCountdownMs: 5000,
  },
};

module.exports = config;
});

/* ======================================== MODULE: src/utils/cooldowns.js == */

__define('src/utils/cooldowns.js', (module, exports, require) => {
/** Lightweight in-memory cooldowns: key -> timestamp the cooldown ends. */
const expirations = new Map();

/**
 * Returns 0 and starts the cooldown if the key is free,
 * otherwise returns the milliseconds remaining.
 */
function hit(key, durationMs) {
  const now = Date.now();
  const until = expirations.get(key);
  if (until && until > now) return until - now;
  if (durationMs > 0) expirations.set(key, now + durationMs);
  return 0;
}

/** Milliseconds remaining without starting a cooldown. */
function remaining(key) {
  const until = expirations.get(key);
  return until && until > Date.now() ? until - Date.now() : 0;
}

function clear(key) {
  expirations.delete(key);
}

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, until] of expirations) if (until <= now) expirations.delete(key);
}, 60 * 1000);
sweeper.unref();

module.exports = { hit, remaining, clear };
});

/* =========================================== MODULE: src/utils/embeds.js == */

__define('src/utils/embeds.js', (module, exports, require) => {
const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const { colorToInt, isValidUrl, truncate } = require('./validators');

function success(description, title = null) {
  const embed = new EmbedBuilder().setColor(config.colors.success).setDescription(`✅ ${truncate(description, 4000)}`);
  if (title) embed.setTitle(title);
  return embed;
}

function error(description, title = null) {
  const embed = new EmbedBuilder().setColor(config.colors.danger).setDescription(`❌ ${truncate(description, 4000)}`);
  if (title) embed.setTitle(title);
  return embed;
}

function warning(description, title = null) {
  const embed = new EmbedBuilder().setColor(config.colors.warning).setDescription(`⚠️ ${truncate(description, 4000)}`);
  if (title) embed.setTitle(title);
  return embed;
}

function info(description, title = null) {
  const embed = new EmbedBuilder().setColor(config.colors.info).setDescription(truncate(description, 4000));
  if (title) embed.setTitle(truncate(title, 256));
  return embed;
}

/**
 * Builds an embed from a customisable "message design" object
 * ({ title, description, color, footer, footerIcon, author, authorIcon, thumbnail, image }).
 * Every value is validated / truncated so a bad setting can never make Discord reject the message.
 */
function fromDesign(design, { fallbackColor = config.colors.brand, transform = (text) => text } = {}) {
  const embed = new EmbedBuilder().setColor(colorToInt(design.color, fallbackColor));
  const title = transform(design.title);
  const description = transform(design.description);
  if (title) embed.setTitle(truncate(title, 256));
  if (description) embed.setDescription(truncate(description, 4096));
  const footer = transform(design.footer);
  if (footer) {
    embed.setFooter({
      text: truncate(footer, 2048),
      iconURL: isValidUrl(design.footerIcon) ? design.footerIcon : undefined,
    });
  }
  const author = transform(design.author);
  if (author) {
    embed.setAuthor({
      name: truncate(author, 256),
      iconURL: isValidUrl(design.authorIcon) ? design.authorIcon : undefined,
    });
  }
  if (isValidUrl(design.thumbnail)) embed.setThumbnail(design.thumbnail);
  if (isValidUrl(design.image)) embed.setImage(design.image);
  if (!title && !description) embed.setDescription('​');
  return embed;
}

module.exports = { success, error, warning, info, fromDesign };
});

/* =========================================== MODULE: src/utils/errors.js == */

__define('src/utils/errors.js', (module, exports, require) => {
/**
 * An error whose message is safe and useful to show to the person who
 * triggered it (validation problems, missing setup, permission problems...).
 */
class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
    this.isUserError = true;
  }
}

/** Discord API error codes mapped to plain-English explanations. */
const DISCORD_ERROR_MESSAGES = {
  10003: 'That channel no longer exists.',
  10008: 'That message no longer exists.',
  10011: 'That role no longer exists.',
  10013: 'That user could not be found.',
  10015: 'That webhook no longer exists.',
  30005: 'This server has reached the maximum number of roles.',
  30007: 'That channel already has the maximum number of webhooks (15). Delete one and try again.',
  30013: 'This server has reached the maximum number of channels (500). Delete old tickets and try again.',
  50001: 'I do not have access to that channel. Check my channel permissions.',
  50007: 'I could not send that user a direct message (their DMs are closed).',
  50013:
    'I am missing permissions to do that. Make sure my role has **Manage Channels**, **Manage Roles** and ' +
    '**Manage Webhooks**, and that I can see the channel involved.',
  50035: 'Discord rejected that input as invalid. Double-check any emojis, URLs and text lengths.',
  160002: 'I cannot reply in that channel without **Read Message History**.',
};

/** Codes that simply mean "the interaction expired / was already answered" - nothing to tell the user. */
const SILENT_CODES = new Set([10062, 40060]);

function getDiscordCode(error) {
  if (!error || typeof error !== 'object') return null;
  if (typeof error.code === 'number') return error.code;
  return null;
}

function isSilentError(error) {
  return SILENT_CODES.has(getDiscordCode(error));
}

/** Returns a user-facing message for any error. */
function describeError(error) {
  if (error && error.isUserError) return error.message;
  const code = getDiscordCode(error);
  if (code && DISCORD_ERROR_MESSAGES[code]) return DISCORD_ERROR_MESSAGES[code];
  if (error && error.name === 'RateLimitError') {
    return 'Discord is rate-limiting that action. Please wait a moment and try again.';
  }
  return 'Something went wrong while handling that. The error has been logged - please try again.';
}

module.exports = { UserError, describeError, isSilentError, getDiscordCode };
});

/* =========================================== MODULE: src/utils/format.js == */

__define('src/utils/format.js', (module, exports, require) => {
/** 4-digit ticket number, e.g. 7 -> "0007". */
function ticketNumber(number) {
  return String(number).padStart(4, '0');
}

/** Human-readable duration, e.g. 3725000 -> "1h 2m". */
function duration(ms) {
  if (ms == null || Number.isNaN(ms)) return 'N/A';
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!days && !hours && seconds) parts.push(`${seconds}s`);
  return parts.slice(0, 2).join(' ');
}

/** Discord timestamp markup. style: f = full, R = relative, t = time... */
function timestamp(ms, style = 'f') {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

function bytes(size) {
  if (!size) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(size) / Math.log(1024)));
  return `${(size / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

module.exports = { ticketNumber, duration, timestamp, bytes };
});

/* =========================================== MODULE: src/utils/logger.js == */

__define('src/utils/logger.js', (module, exports, require) => {
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function currentLevel() {
  return LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] || LEVELS.info;
}

function write(level, args) {
  if (LEVELS[level] < currentLevel()) return;
  const stamp = new Date().toISOString();
  const line = `[${stamp}] [${level.toUpperCase()}]`;
  const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  try {
    out(line, ...args);
  } catch {
    // Logging must never be the reason something fails (e.g. the log pipe was closed).
  }
}

module.exports = {
  debug: (...a) => write('debug', a),
  info: (...a) => write('info', a),
  warn: (...a) => write('warn', a),
  error: (...a) => write('error', a),
};
});

/* ====================================== MODULE: src/utils/permissions.js == */

__define('src/utils/permissions.js', (module, exports, require) => {
const { PermissionFlagsBits, PermissionsBitField } = require('discord.js');

/** Permissions the bot needs server-wide. Used for the invite link and for setup checks. */
const REQUIRED_BOT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseExternalEmojis,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.MentionEveryone,
];

const PERMISSION_LABELS = {
  ViewChannel: 'View Channels',
  SendMessages: 'Send Messages',
  EmbedLinks: 'Embed Links',
  AttachFiles: 'Attach Files',
  ReadMessageHistory: 'Read Message History',
  AddReactions: 'Add Reactions',
  UseExternalEmojis: 'Use External Emojis',
  ManageChannels: 'Manage Channels',
  ManageRoles: 'Manage Roles',
  ManageMessages: 'Manage Messages',
  ManageWebhooks: 'Manage Webhooks',
  MentionEveryone: 'Mention Everyone',
};

function invitePermissions() {
  return new PermissionsBitField(REQUIRED_BOT_PERMISSIONS).bitfield.toString();
}

function inviteUrl(clientId) {
  return (
    `https://discord.com/oauth2/authorize?client_id=${clientId}` +
    `&permissions=${invitePermissions()}&scope=bot%20applications.commands`
  );
}

/** Server administrators: Administrator or Manage Server. */
function isAdmin(member) {
  if (!member || !member.permissions || typeof member.permissions.has !== 'function') return false;
  return (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild)
  );
}

function hasAnyRole(member, roleIds) {
  if (!member || !member.roles || !member.roles.cache || !Array.isArray(roleIds)) return false;
  return roleIds.some((roleId) => roleId && member.roles.cache.has(roleId));
}

/**
 * Ticket staff: administrators, anyone with a configured staff role, or anyone
 * with the support role of the ticket's own category.
 */
function isStaff(member, settings, ticketOrCategory = null) {
  if (isAdmin(member)) return true;
  const roleIds = [...(settings?.staffRoleIds ?? [])];
  if (ticketOrCategory?.support_role_id) roleIds.push(ticketOrCategory.support_role_id);
  return hasAnyRole(member, roleIds);
}

/** Webhook managers: administrators or anyone with a configured webhook role. */
function canManageWebhooks(member, settings) {
  if (isAdmin(member)) return true;
  return hasAnyRole(member, settings?.webhookRoleIds ?? []);
}

/**
 * Returns the human-readable names of permissions the bot is missing.
 * Pass a channel to check channel-level permissions, otherwise guild-level.
 */
function missingBotPermissions(guild, permissions, channel = null) {
  const me = guild?.members?.me;
  if (!me) return [];
  const current = channel ? channel.permissionsFor(me) : me.permissions;
  if (!current) return permissions.map(labelFor);
  return permissions.filter((permission) => !current.has(permission)).map(labelFor);
}

function labelFor(permission) {
  const name = Object.keys(PermissionFlagsBits).find((key) => PermissionFlagsBits[key] === permission);
  return PERMISSION_LABELS[name] || name || String(permission);
}

module.exports = {
  REQUIRED_BOT_PERMISSIONS,
  invitePermissions,
  inviteUrl,
  isAdmin,
  isStaff,
  hasAnyRole,
  canManageWebhooks,
  missingBotPermissions,
  labelFor,
};
});

/* ===================================== MODULE: src/utils/placeholders.js == */

__define('src/utils/placeholders.js', (module, exports, require) => {
const { ticketNumber } = require('./format');

/**
 * Placeholders available in customisable text.
 *
 *   {user}           mention of the customer            {username}      customer's username
 *   {user_id}        customer's Discord ID              {server}        server name
 *   {category}       ticket category name               {ticket_number} 4-digit ticket number
 *   {vouch_channel}  mention of the vouch channel       {staff}         mention of the acting staff member
 *   {claimed_by}     mention of whoever claimed it      {member_count}  server member count
 */
function buildContext({ guild, ticket, user, settings, staffId } = {}) {
  const userId = ticket?.user_id ?? user?.id ?? null;
  const vouchChannelId = settings?.channels?.vouchChannelId ?? null;
  return {
    user: userId ? `<@${userId}>` : 'there',
    username: ticket?.username ?? user?.username ?? 'user',
    user_id: userId ?? '',
    server: guild?.name ?? 'this server',
    member_count: guild?.memberCount != null ? String(guild.memberCount) : '',
    category: ticket?.category_name ?? 'Support',
    ticket_number: ticket ? ticketNumber(ticket.number) : '',
    vouch_channel: vouchChannelId ? `<#${vouchChannelId}>` : 'our vouch channel',
    staff: staffId ? `<@${staffId}>` : 'our team',
    claimed_by: ticket?.claimed_by ? `<@${ticket.claimed_by}>` : 'Unclaimed',
  };
}

/** Replaces {placeholders}; unknown ones are left untouched. */
function fill(template, context) {
  if (template == null) return template;
  return String(template).replace(/\{([a-z_]+)\}/gi, (match, key) => {
    const value = context[key.toLowerCase()];
    return value === undefined ? match : value;
  });
}

const PLACEHOLDER_HELP =
  '`{user}` `{username}` `{user_id}` `{server}` `{category}` `{ticket_number}` `{vouch_channel}` `{staff}`';

module.exports = { buildContext, fill, PLACEHOLDER_HELP };
});

/* ========================================== MODULE: src/utils/respond.js == */

__define('src/utils/respond.js', (module, exports, require) => {
const { MessageFlags } = require('discord.js');
const embeds = require('./embeds');
const logger = require('./logger');
const { describeError, isSilentError } = require('./errors');

/**
 * Replies to an interaction no matter what state it is in
 * (fresh, deferred or already replied). Ephemeral by default.
 */
async function respond(interaction, payload, { ephemeral = true } = {}) {
  const body = typeof payload === 'string' ? { content: payload } : { ...payload };
  if (interaction.deferred && !interaction.replied) {
    return interaction.editReply(body);
  }
  if (ephemeral) body.flags = MessageFlags.Ephemeral;
  if (interaction.replied) return interaction.followUp(body);
  return interaction.reply(body);
}

const ok = (interaction, text, options) => respond(interaction, { embeds: [embeds.success(text)] }, options);
const fail = (interaction, text, options) => respond(interaction, { embeds: [embeds.error(text)] }, options);
const warn = (interaction, text, options) => respond(interaction, { embeds: [embeds.warning(text)] }, options);

/**
 * Central error handler for every interaction. Never throws.
 * Shows a friendly message to the user and logs unexpected errors.
 */
async function handleInteractionError(interaction, error) {
  if (isSilentError(error)) {
    logger.debug(`Interaction expired or was already answered (${interaction?.customId ?? interaction?.commandName ?? '?'})`);
    return;
  }
  if (!error || !error.isUserError) {
    logger.error(
      `Error handling ${interaction?.customId ?? interaction?.commandName ?? 'interaction'}:`,
      error && error.stack ? error.stack : error,
    );
  }
  if (!interaction || typeof interaction.isRepliable !== 'function' || !interaction.isRepliable()) return;
  try {
    await fail(interaction, describeError(error));
  } catch (replyError) {
    if (!isSilentError(replyError)) logger.debug('Could not deliver error message:', replyError.message);
  }
}

module.exports = { respond, ok, fail, warn, handleInteractionError };
});

/* ======================================= MODULE: src/utils/validators.js == */

__define('src/utils/validators.js', (module, exports, require) => {
const NAMED_COLORS = {
  blurple: '#5865F2', green: '#57F287', yellow: '#FEE75C', fuchsia: '#EB459E', red: '#ED4245',
  white: '#FFFFFF', black: '#000001', orange: '#E67E22', blue: '#3498DB', purple: '#9B59B6',
  gold: '#F1C40F', aqua: '#1ABC9C', pink: '#FF69B4', grey: '#95A5A6', gray: '#95A5A6',
};

/** Accepts "#5865F2", "5865F2", "#58F" or a colour name. Returns "#RRGGBB" or null. */
function parseColor(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim().toLowerCase();
  if (NAMED_COLORS[value]) return NAMED_COLORS[value];
  const match = value.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
  return `#${hex.toUpperCase()}`;
}

function colorToInt(color, fallback = 0x5865f2) {
  const parsed = parseColor(color || '');
  return parsed ? parseInt(parsed.slice(1), 16) : fallback;
}

/** Only http(s) URLs of a sane length are accepted anywhere in the bot. */
function isValidUrl(input) {
  if (typeof input !== 'string' || input.length > 2000) return false;
  try {
    const url = new URL(input.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Stricter check for URLs the bot itself downloads (e.g. webhook avatars):
 * must be http(s) and must not point at localhost or a private network.
 */
function isPublicUrl(input) {
  if (!isValidUrl(input)) return false;
  const host = new URL(input.trim()).hostname.toLowerCase();
  if (!host.includes('.') || host.includes(':') || host.startsWith('[')) return false;
  if (host === 'localhost' || /\.(local|internal|localhost|lan|home|corp)$/.test(host)) return false;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  return true;
}

const CUSTOM_EMOJI = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{17,20})>$/;
const UNICODE_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)/u;
const EMOJI_CHARS_ONLY = /^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3#*0-9]+$/u;

/**
 * Turns user input into the emoji object Discord components expect.
 * Returns null when the input is not a recognisable emoji.
 */
function parseEmoji(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value) return null;
  const custom = value.match(CUSTOM_EMOJI);
  if (custom) return { id: custom[3], name: custom[2], animated: custom[1] === 'a' };
  if (value.length <= 32 && UNICODE_EMOJI.test(value) && EMOJI_CHARS_ONLY.test(value)) return { name: value };
  return null;
}

function isValidEmoji(input) {
  return parseEmoji(input) !== null;
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** Slash-command options are single-line; let people type \n for a line break. */
function unescapeNewlines(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/\\n/g, '\n');
}

/** Makes any string safe to use as a Discord text-channel name. */
function sanitizeChannelName(input, fallback = 'ticket') {
  const cleaned = String(input ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90);
  return cleaned || fallback;
}

function parseInteger(input, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof input === 'number' && Number.isInteger(input)) {
    return input >= min && input <= max ? input : null;
  }
  if (typeof input !== 'string' || !/^-?\d{1,9}$/.test(input.trim())) return null;
  const value = Number.parseInt(input.trim(), 10);
  return value >= min && value <= max ? value : null;
}

/** Webhook names: 1-80 chars and Discord forbids "clyde" / "discord" in them. */
function validateWebhookName(name) {
  const value = String(name ?? '').trim();
  if (value.length < 1 || value.length > 80) return 'Webhook names must be between 1 and 80 characters.';
  if (/clyde|discord/i.test(value)) return 'Discord does not allow webhook names containing "clyde" or "discord".';
  if (/@everyone|@here|```/.test(value)) return 'That webhook name contains characters Discord does not allow.';
  return null;
}

module.exports = {
  parseColor,
  colorToInt,
  isValidUrl,
  isPublicUrl,
  parseEmoji,
  isValidEmoji,
  truncate,
  unescapeNewlines,
  sanitizeChannelName,
  parseInteger,
  validateWebhookName,
};
});

/* ==================================== MODULE: src/database/categories.js == */

__define('src/database/categories.js', (module, exports, require) => {
const database = require('./index');

const UPDATABLE = new Set([
  'name', 'description', 'emoji', 'button_style', 'support_role_id', 'parent_id', 'name_format', 'questions', 'position',
]);

function hydrate(row) {
  if (!row) return null;
  let questions = [];
  try {
    questions = JSON.parse(row.questions || '[]');
  } catch {
    questions = [];
  }
  return { ...row, questions: Array.isArray(questions) ? questions : [] };
}

function list(guildId) {
  return database
    .get()
    .prepare('SELECT * FROM categories WHERE guild_id = ? ORDER BY position ASC, id ASC')
    .all(guildId)
    .map(hydrate);
}

function count(guildId) {
  return database.get().prepare('SELECT COUNT(*) AS total FROM categories WHERE guild_id = ?').get(guildId).total;
}

function getById(guildId, id) {
  return hydrate(database.get().prepare('SELECT * FROM categories WHERE guild_id = ? AND id = ?').get(guildId, id));
}

function getByName(guildId, name) {
  return hydrate(
    database
      .get()
      .prepare('SELECT * FROM categories WHERE guild_id = ? AND name = ? COLLATE NOCASE')
      .get(guildId, name),
  );
}

function create(guildId, data) {
  const position = count(guildId);
  const info = database
    .get()
    .prepare(
      `INSERT INTO categories
         (guild_id, name, description, emoji, button_style, support_role_id, parent_id, name_format, questions, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
    )
    .run(
      guildId,
      data.name,
      data.description ?? null,
      data.emoji ?? null,
      data.button_style ?? 'secondary',
      data.support_role_id ?? null,
      data.parent_id ?? null,
      data.name_format ?? null,
      position,
      Date.now(),
    );
  return getById(guildId, Number(info.lastInsertRowid));
}

function update(guildId, id, fields) {
  const keys = Object.keys(fields).filter((key) => UPDATABLE.has(key));
  if (keys.length === 0) return getById(guildId, id);
  const values = Object.fromEntries(
    keys.map((key) => [key, key === 'questions' ? JSON.stringify(fields[key]) : fields[key]]),
  );
  database
    .get()
    .prepare(`UPDATE categories SET ${keys.map((k) => `${k} = @${k}`).join(', ')} WHERE guild_id = @guild_id AND id = @id`)
    .run({ ...values, guild_id: guildId, id });
  return getById(guildId, id);
}

function remove(guildId, id) {
  return database.get().prepare('DELETE FROM categories WHERE guild_id = ? AND id = ?').run(guildId, id).changes > 0;
}

function removeAll(guildId) {
  database.get().prepare('DELETE FROM categories WHERE guild_id = ?').run(guildId);
}

module.exports = { list, count, getById, getByName, create, update, remove, removeAll };
});

/* ====================================== MODULE: src/database/defaults.js == */

__define('src/database/defaults.js', (module, exports, require) => {
/**
 * Default settings for a server. Anything an administrator has not customised
 * falls back to these values. Stored settings are deep-merged over this object,
 * so adding a new key here automatically applies to existing servers.
 *
 * Text values support placeholders - see src/utils/placeholders.js.
 */
const DEFAULT_SETTINGS = Object.freeze({
  panel: {
    title: '🎫 Support & Orders',
    description:
      'Need help or ready to place an order? Open a private ticket and our team will take care of you.\n\n' +
      '**How it works**\n' +
      '> **1.** Click the button below\n' +
      '> **2.** Answer a few quick questions\n' +
      '> **3.** A private channel is created just for you\n\n' +
      '*Please open one ticket per request and be as detailed as you can.*',
    color: '#5865F2',
    footer: '{server} • Support Team',
    footerIcon: null,
    author: null,
    authorIcon: null,
    thumbnail: null,
    image: null,
    buttonLabel: 'Create Ticket',
    buttonEmoji: '🎫',
    buttonStyle: 'primary',
    /** button = one button (category picker follows) | buttons = one per category | dropdown = select menu */
    mode: 'button',
    menuPlaceholder: 'Select a category to open a ticket…',
  },

  welcome: {
    title: '{category} • Ticket #{ticket_number}',
    description:
      'Hello {user}, thank you for contacting **{server}**.\n\n' +
      'A member of our team will be with you as soon as possible. ' +
      'While you wait, please share any extra details that will help us assist you.',
    color: '#5865F2',
    footer: 'Use the buttons below to manage this ticket',
    image: null,
    thumbnail: null,
  },

  order: {
    title: '✅ Order Complete',
    description:
      'Thank you for your purchase, {user}! We appreciate your support.\n\n' +
      'If you had a good experience, please leave us a vouch in {vouch_channel}. ' +
      'Your feedback helps our business grow!',
    color: '#57F287',
    footer: 'This ticket closes automatically once your vouch is received.',
    image: null,
    thumbnail: null,
  },

  vouch: {
    confirmMessage:
      'Thank you for your vouch, {user}! 💚 Your feedback means a lot to us.',
  },

  /**
   * The "How would you like to pay?" message posted in every new ticket.
   * Each method is a button; picking one shows that method's details.
   */
  payment: {
    enabled: true,
    title: '💳 Payment Method',
    description: 'How would you like to pay, {user}? Pick an option below and the payment details will appear here.',
    color: '#5865F2',
    /** Shown under the details once a method is picked (blank = nothing). */
    instructions: 'Once you have paid, please send a screenshot of the payment in this ticket.',
    paypal: {
      enabled: true,
      label: 'PayPal',
      emoji: '🅿️',
      /** Where to send the money: email / paypal.me link, name, anything else. */
      details: null,
    },
    cashapp: {
      enabled: true,
      label: 'Cash App',
      emoji: '💵',
      /** Where to send the money: $cashtag, name, anything else. */
      details: null,
    },
  },

  /** Roles the bot hands out on its own. */
  roles: {
    /** Given to everyone who joins the server. */
    memberRoleId: null,
    /** Given to a customer when their vouch is detected. */
    buyerRoleId: null,
  },

  channels: {
    ticketParentId: null,
    logChannelId: null,
    transcriptChannelId: null,
    vouchChannelId: null,
  },

  staffRoleIds: [],
  webhookRoleIds: [],

  limits: {
    /** 0 = unlimited open tickets per user. */
    maxOpenPerUser: 1,
    createCooldownSeconds: 15,
  },

  /** Placeholders: {number} {username} {category} {user_id} */
  naming: 'ticket-{number}',

  behavior: {
    customerCanClose: true,
    pingStaff: true,
    dmTranscript: false,
    reactToVouch: true,
  },

  /** Extra permissions the customer receives inside their ticket channel. */
  customerPermissions: ['AttachFiles', 'EmbedLinks', 'AddReactions', 'UseExternalEmojis'],

  auto: {
    /** Hours to wait for a vouch after Order Complete. 0 = wait forever. */
    vouchTimeoutHours: 48,
    /** close = close the ticket on timeout | keep = leave it open for staff. */
    vouchTimeoutAction: 'close',
    /** Seconds between the vouch confirmation and the ticket closing. */
    vouchCloseDelaySeconds: 15,
    /** Minutes after closing before the channel is deleted. 0 = never. */
    deleteAfterCloseMinutes: 0,
    /** Minimum characters for a message to count as a vouch. 0 = any message. */
    vouchMinLength: 0,
  },
});

/** Permissions an administrator may grant to customers inside a ticket. */
const CUSTOMER_PERMISSION_CHOICES = Object.freeze([
  { value: 'AttachFiles', label: 'Attach files', description: 'Upload images and files' },
  { value: 'EmbedLinks', label: 'Embed links', description: 'Links show a preview' },
  { value: 'AddReactions', label: 'Add reactions', description: 'React to messages' },
  { value: 'UseExternalEmojis', label: 'Use external emojis', description: 'Emojis from other servers' },
  { value: 'UseExternalStickers', label: 'Use external stickers', description: 'Stickers from other servers' },
  { value: 'SendVoiceMessages', label: 'Send voice messages', description: 'Record voice messages' },
  { value: 'UseApplicationCommands', label: 'Use slash commands', description: 'Run bot commands in the ticket' },
]);

module.exports = { DEFAULT_SETTINGS, CUSTOMER_PERMISSION_CHOICES };
});

/* ======================================== MODULE: src/database/driver.js == */

__define('src/database/driver.js', (module, exports, require) => {
/**
 * Opens the SQLite database file.
 *
 * Preferred driver: better-sqlite3 (fast, ships prebuilt binaries).
 * Fallback driver:  Node's built-in node:sqlite module.
 *
 * The fallback means the bot still starts if the native module cannot be
 * loaded on some host (unusual CPU, incompatible system libraries, a failed
 * build). Both drivers read and write the exact same database file, so
 * switching between them never loses data.
 *
 * Force a driver with SQLITE_DRIVER=better-sqlite3 or SQLITE_DRIVER=node.
 */

const logger = require('../utils/logger');

function openBetterSqlite(filePath) {
  // eslint-disable-next-line global-require
  const Database = require('better-sqlite3');
  const db = new Database(filePath);
  db.driver = 'better-sqlite3';
  return db;
}

/** Wraps node:sqlite in the small part of the better-sqlite3 API this bot uses. */
function openNodeSqlite(filePath) {
  // eslint-disable-next-line global-require
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(filePath);
  let depth = 0;

  return {
    driver: 'node:sqlite',
    exec: (sql) => raw.exec(sql),
    prepare(sql) {
      const statement = raw.prepare(sql);
      return {
        run: (...params) => {
          const info = statement.run(...params);
          return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
        },
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
      };
    },
    pragma(text, options = {}) {
      if (text.includes('=')) {
        raw.exec(`PRAGMA ${text}`);
        return undefined;
      }
      const row = raw.prepare(`PRAGMA ${text}`).get();
      if (options.simple) return row ? Object.values(row)[0] : undefined;
      return row ? [row] : [];
    },
    /** Same semantics as better-sqlite3: nested calls become savepoints. */
    transaction(fn) {
      return (...args) => {
        const savepoint = `sp_${depth}`;
        raw.exec(depth === 0 ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
        depth += 1;
        try {
          const result = fn(...args);
          depth -= 1;
          raw.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
          return result;
        } catch (error) {
          depth -= 1;
          raw.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
          throw error;
        }
      };
    },
    close: () => raw.close(),
  };
}

function openDatabase(filePath) {
  const preference = (process.env.SQLITE_DRIVER || 'auto').toLowerCase();
  if (preference === 'node' || preference === 'node:sqlite') return openNodeSqlite(filePath);
  if (preference === 'better-sqlite3') return openBetterSqlite(filePath);

  try {
    return openBetterSqlite(filePath);
  } catch (error) {
    logger.warn(
      `better-sqlite3 could not be loaded (${String(error.message).split('\n')[0]}). ` +
        "Falling back to Node's built-in SQLite driver - everything works the same.",
    );
    return openNodeSqlite(filePath);
  }
}

module.exports = { openDatabase };
});

/* ========================================= MODULE: src/database/index.js == */

__define('src/database/index.js', (module, exports, require) => {
/**
 * SQLite connection + schema migrations.
 *
 * The database is a single file. On Railway it must live on a Volume so it
 * survives redeploys. Migrations are versioned with PRAGMA
 * user_version, so new versions of the bot can upgrade an existing database.
 */

const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('./driver');
const config = require('../config');
const logger = require('../utils/logger');

const MIGRATIONS = [
  // v1 - initial schema
  `
  CREATE TABLE IF NOT EXISTS guild_settings (
    guild_id        TEXT PRIMARY KEY,
    data            TEXT NOT NULL DEFAULT '{}',
    ticket_counter  INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS categories (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id         TEXT NOT NULL,
    name             TEXT NOT NULL,
    description      TEXT,
    emoji            TEXT,
    button_style     TEXT NOT NULL DEFAULT 'secondary',
    support_role_id  TEXT,
    parent_id        TEXT,
    name_format      TEXT,
    questions        TEXT NOT NULL DEFAULT '[]',
    position         INTEGER NOT NULL DEFAULT 0,
    created_at       INTEGER NOT NULL,
    UNIQUE (guild_id, name)
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id                        INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id                  TEXT NOT NULL,
    number                    INTEGER NOT NULL,
    channel_id                TEXT,
    user_id                   TEXT NOT NULL,
    username                  TEXT NOT NULL,
    category_id               INTEGER,
    category_name             TEXT NOT NULL,
    support_role_id           TEXT,
    status                    TEXT NOT NULL DEFAULT 'open',
    answers                   TEXT NOT NULL DEFAULT '[]',
    control_message_id        TEXT,
    claimed_by                TEXT,
    claimed_at                INTEGER,
    created_at                INTEGER NOT NULL,
    first_response_at         INTEGER,
    first_response_by         TEXT,
    closed_at                 INTEGER,
    closed_by                 TEXT,
    close_reason              TEXT,
    reopened_at               INTEGER,
    reopened_by               TEXT,
    completed_at              INTEGER,
    completed_by              TEXT,
    awaiting_vouch            INTEGER NOT NULL DEFAULT 0,
    vouch_deadline            INTEGER,
    vouched_at                INTEGER,
    vouch_message_id          TEXT,
    scheduled_close_at        INTEGER,
    scheduled_close_reason    TEXT,
    scheduled_delete_at       INTEGER,
    deleted_at                INTEGER,
    deleted_by                TEXT,
    transcript_message_count  INTEGER,
    UNIQUE (guild_id, number)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_channel
    ON tickets (channel_id) WHERE channel_id IS NOT NULL;
  -- One vouch message can only ever be linked to one ticket.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_vouch_message
    ON tickets (vouch_message_id) WHERE vouch_message_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_tickets_user   ON tickets (guild_id, user_id, status);
  CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);

  CREATE TABLE IF NOT EXISTS ticket_members (
    ticket_id  INTEGER NOT NULL,
    user_id    TEXT NOT NULL,
    added_by   TEXT,
    added_at   INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS transcripts (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id      INTEGER NOT NULL,
    guild_id       TEXT NOT NULL,
    html           BLOB NOT NULL,
    message_count  INTEGER NOT NULL DEFAULT 0,
    size_bytes     INTEGER NOT NULL DEFAULT 0,
    message_url    TEXT,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_transcripts_ticket ON transcripts (ticket_id);

  CREATE TABLE IF NOT EXISTS logs (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id       TEXT NOT NULL,
    type           TEXT NOT NULL,
    ticket_id      INTEGER,
    ticket_number  INTEGER,
    user_id        TEXT,
    staff_id       TEXT,
    channel_id     TEXT,
    details        TEXT,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_logs_guild ON logs (guild_id, created_at);

  CREATE TABLE IF NOT EXISTS webhooks (
    id          TEXT PRIMARY KEY,
    guild_id    TEXT NOT NULL,
    channel_id  TEXT NOT NULL,
    name        TEXT NOT NULL,
    created_by  TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_webhooks_guild ON webhooks (guild_id);

  CREATE TABLE IF NOT EXISTS panels (
    message_id  TEXT PRIMARY KEY,
    guild_id    TEXT NOT NULL,
    channel_id  TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_panels_guild ON panels (guild_id);
  `,
  // v2 - the payment method a customer picked inside their ticket
  `
  ALTER TABLE tickets ADD COLUMN payment_method TEXT;
  `,
];

let db = null;

function open(filePath = config.databasePath) {
  if (db) return db;

  if (filePath !== ':memory:') {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  db = openDatabase(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  migrate();
  logger.info(`Database ready at ${filePath} (driver: ${db.driver})`);
  return db;
}

function migrate() {
  const current = db.pragma('user_version', { simple: true });
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const run = db.transaction(() => {
      db.exec(MIGRATIONS[version]);
      db.pragma(`user_version = ${version + 1}`);
    });
    run();
    logger.info(`Database migrated to schema v${version + 1}`);
  }
}

function get() {
  if (!db) return open();
  return db;
}

function close() {
  if (!db) return;
  try {
    db.close();
  } catch (error) {
    logger.warn('Error while closing the database:', error.message);
  }
  db = null;
}

module.exports = { open, get, close };
});

/* ========================================== MODULE: src/database/logs.js == */

__define('src/database/logs.js', (module, exports, require) => {
const database = require('./index');

function insert({ guildId, type, ticketId, ticketNumber, userId, staffId, channelId, details }) {
  database
    .get()
    .prepare(
      `INSERT INTO logs (guild_id, type, ticket_id, ticket_number, user_id, staff_id, channel_id, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(guildId, type, ticketId ?? null, ticketNumber ?? null, userId ?? null, staffId ?? null, channelId ?? null,
      details ?? null, Date.now());
}

function recent(guildId, limit = 15, type = null) {
  if (type) {
    return database
      .get()
      .prepare('SELECT * FROM logs WHERE guild_id = ? AND type = ? ORDER BY id DESC LIMIT ?')
      .all(guildId, type, limit);
  }
  return database.get().prepare('SELECT * FROM logs WHERE guild_id = ? ORDER BY id DESC LIMIT ?').all(guildId, limit);
}

/** Keeps the log table from growing forever. */
function prune(maxAgeMs = 180 * 24 * 60 * 60 * 1000) {
  return database.get().prepare('DELETE FROM logs WHERE created_at < ?').run(Date.now() - maxAgeMs).changes;
}

module.exports = { insert, recent, prune };
});

/* ======================================== MODULE: src/database/panels.js == */

__define('src/database/panels.js', (module, exports, require) => {
/** Tracks posted ticket panels so they can be refreshed when settings change. */

const database = require('./index');

function add({ messageId, guildId, channelId }) {
  database
    .get()
    .prepare(
      `INSERT INTO panels (message_id, guild_id, channel_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (message_id) DO NOTHING`,
    )
    .run(messageId, guildId, channelId, Date.now());
}

function list(guildId) {
  return database.get().prepare('SELECT * FROM panels WHERE guild_id = ? ORDER BY created_at ASC').all(guildId);
}

function remove(messageId) {
  database.get().prepare('DELETE FROM panels WHERE message_id = ?').run(messageId);
}

function removeAll(guildId) {
  database.get().prepare('DELETE FROM panels WHERE guild_id = ?').run(guildId);
}

module.exports = { add, list, remove, removeAll };
});

/* ====================================== MODULE: src/database/settings.js == */

__define('src/database/settings.js', (module, exports, require) => {
const database = require('./index');
const { DEFAULT_SETTINGS } = require('./defaults');

/** guildId -> merged settings object */
const cache = new Map();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Deep merge: objects are merged, arrays and primitives are replaced. */
function deepMerge(base, override) {
  const result = {};
  for (const key of Object.keys(base)) {
    const baseValue = base[key];
    const has = override && Object.prototype.hasOwnProperty.call(override, key);
    if (isPlainObject(baseValue)) {
      result[key] = deepMerge(baseValue, has && isPlainObject(override[key]) ? override[key] : {});
    } else if (has && override[key] !== undefined) {
      result[key] = Array.isArray(override[key]) ? [...override[key]] : override[key];
    } else {
      result[key] = Array.isArray(baseValue) ? [...baseValue] : baseValue;
    }
  }
  return result;
}

function readStored(guildId) {
  const row = database.get().prepare('SELECT data FROM guild_settings WHERE guild_id = ?').get(guildId);
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.data);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStored(guildId, stored) {
  database
    .get()
    .prepare(
      `INSERT INTO guild_settings (guild_id, data, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (guild_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
    )
    .run(guildId, JSON.stringify(stored), Date.now());
  cache.delete(guildId);
}

/** Returns the full settings for a guild (defaults + customisations). */
function getSettings(guildId) {
  let settings = cache.get(guildId);
  if (!settings) {
    settings = deepMerge(DEFAULT_SETTINGS, readStored(guildId));
    cache.set(guildId, settings);
  }
  return settings;
}

/**
 * Sets one setting by dotted path, e.g. setSetting(id, 'panel.title', 'Hi').
 * Only paths that exist in DEFAULT_SETTINGS are accepted.
 */
function setSetting(guildId, dottedPath, value) {
  setSettings(guildId, { [dottedPath]: value });
}

/** Sets several settings at once: { 'panel.title': 'x', 'panel.color': '#fff' }. */
function setSettings(guildId, changes) {
  const stored = readStored(guildId);
  for (const [dottedPath, value] of Object.entries(changes)) {
    const keys = dottedPath.split('.');
    // Validate the path against the defaults so typos never create junk keys.
    let reference = DEFAULT_SETTINGS;
    for (const key of keys) {
      if (!isPlainObject(reference) || !Object.prototype.hasOwnProperty.call(reference, key)) {
        throw new Error(`Unknown setting: ${dottedPath}`);
      }
      reference = reference[key];
    }
    let target = stored;
    for (let i = 0; i < keys.length - 1; i += 1) {
      if (!isPlainObject(target[keys[i]])) target[keys[i]] = {};
      target = target[keys[i]];
    }
    target[keys[keys.length - 1]] = value;
  }
  writeStored(guildId, stored);
  return getSettings(guildId);
}

function getSetting(guildId, dottedPath) {
  return dottedPath.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), getSettings(guildId));
}

/** Restores every setting to its default (ticket numbering is kept). */
function resetSettings(guildId) {
  writeStored(guildId, {});
}

/** Atomically reserves the next ticket number for a guild. */
function nextTicketNumber(guildId) {
  const db = database.get();
  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO guild_settings (guild_id, data, ticket_counter, updated_at) VALUES (?, '{}', 0, ?)
       ON CONFLICT (guild_id) DO NOTHING`,
    ).run(guildId, Date.now());
    db.prepare('UPDATE guild_settings SET ticket_counter = ticket_counter + 1 WHERE guild_id = ?').run(guildId);
    return db.prepare('SELECT ticket_counter FROM guild_settings WHERE guild_id = ?').get(guildId).ticket_counter;
  });
  return run();
}

function resetTicketCounter(guildId) {
  database.get().prepare('UPDATE guild_settings SET ticket_counter = 0 WHERE guild_id = ?').run(guildId);
}

function clearCache() {
  cache.clear();
}

module.exports = {
  getSettings,
  getSetting,
  setSetting,
  setSettings,
  resetSettings,
  nextTicketNumber,
  resetTicketCounter,
  clearCache,
};
});

/* ======================================= MODULE: src/database/tickets.js == */

__define('src/database/tickets.js', (module, exports, require) => {
const database = require('./index');
const { nextTicketNumber } = require('./settings');

const UPDATABLE = new Set([
  'channel_id', 'status', 'control_message_id', 'claimed_by', 'claimed_at',
  'first_response_at', 'first_response_by', 'closed_at', 'closed_by', 'close_reason',
  'reopened_at', 'reopened_by', 'completed_at', 'completed_by', 'awaiting_vouch',
  'vouch_deadline', 'vouched_at', 'vouch_message_id', 'scheduled_close_at',
  'scheduled_close_reason', 'scheduled_delete_at', 'deleted_at', 'deleted_by',
  'transcript_message_count', 'category_name', 'payment_method',
]);

function hydrate(row) {
  if (!row) return null;
  let answers = [];
  try {
    answers = JSON.parse(row.answers || '[]');
  } catch {
    answers = [];
  }
  return { ...row, answers };
}

/** Creates the ticket row and reserves its number. The channel is attached afterwards. */
function createTicket({ guildId, userId, username, categoryId, categoryName, supportRoleId, answers }) {
  const db = database.get();
  const run = db.transaction(() => {
    const number = nextTicketNumber(guildId);
    const info = db
      .prepare(
        `INSERT INTO tickets
           (guild_id, number, user_id, username, category_id, category_name, support_role_id, status, answers, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(guildId, number, userId, username, categoryId ?? null, categoryName, supportRoleId ?? null,
        JSON.stringify(answers || []), Date.now());
    return info.lastInsertRowid;
  });
  return getById(Number(run()));
}

function getById(id) {
  return hydrate(database.get().prepare('SELECT * FROM tickets WHERE id = ?').get(id));
}

function getByChannel(channelId) {
  return hydrate(database.get().prepare('SELECT * FROM tickets WHERE channel_id = ?').get(channelId));
}

function getByNumber(guildId, number) {
  return hydrate(
    database.get().prepare('SELECT * FROM tickets WHERE guild_id = ? AND number = ?').get(guildId, number),
  );
}

function update(id, fields) {
  const keys = Object.keys(fields).filter((key) => UPDATABLE.has(key));
  if (keys.length === 0) return getById(id);
  const sql = `UPDATE tickets SET ${keys.map((key) => `${key} = @${key}`).join(', ')} WHERE id = @id`;
  database.get().prepare(sql).run({ ...Object.fromEntries(keys.map((k) => [k, fields[k]])), id });
  return getById(id);
}

/**
 * Applies an update only when the ticket is currently in `fromStatus`.
 * Returns true if this call performed the transition (prevents double closes etc.).
 */
function transition(id, fromStatus, fields) {
  const keys = Object.keys(fields).filter((key) => UPDATABLE.has(key));
  const sql = `UPDATE tickets SET ${keys.map((key) => `${key} = @${key}`).join(', ')}
               WHERE id = @id AND status = @__from`;
  const info = database
    .get()
    .prepare(sql)
    .run({ ...Object.fromEntries(keys.map((k) => [k, fields[k]])), id, __from: fromStatus });
  return info.changes === 1;
}

function remove(id) {
  const db = database.get();
  db.prepare('DELETE FROM ticket_members WHERE ticket_id = ?').run(id);
  db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
}

/** Number of tickets this user currently has open (closed and deleted tickets do not count). */
function countOpenForUser(guildId, userId) {
  return database
    .get()
    .prepare(`SELECT COUNT(*) AS total FROM tickets WHERE guild_id = ? AND user_id = ? AND status = 'open'`)
    .get(guildId, userId).total;
}

function listOpenForUser(guildId, userId) {
  return database
    .get()
    .prepare(`SELECT * FROM tickets WHERE guild_id = ? AND user_id = ? AND status = 'open' ORDER BY id`)
    .all(guildId, userId)
    .map(hydrate);
}

/* ------------------------------------------------------------------ members */

function addMember(ticketId, userId, addedBy) {
  database
    .get()
    .prepare(
      `INSERT INTO ticket_members (ticket_id, user_id, added_by, added_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (ticket_id, user_id) DO NOTHING`,
    )
    .run(ticketId, userId, addedBy ?? null, Date.now());
}

function removeMember(ticketId, userId) {
  return (
    database.get().prepare('DELETE FROM ticket_members WHERE ticket_id = ? AND user_id = ?').run(ticketId, userId)
      .changes > 0
  );
}

function listMembers(ticketId) {
  return database
    .get()
    .prepare('SELECT user_id FROM ticket_members WHERE ticket_id = ? ORDER BY added_at')
    .all(ticketId)
    .map((row) => row.user_id);
}

/* -------------------------------------------------------------------- vouch */

/**
 * Atomically links one vouch message to at most one ticket.
 *
 * Picks the customer's oldest ticket that is open, marked complete and still
 * waiting for a vouch, then flips it to "vouched". Because this runs inside a
 * single transaction (and vouch_message_id is UNIQUE), a single vouch message
 * can never close more than one ticket and two messages can never claim the
 * same ticket.
 */
function claimVouch({ guildId, userId, messageId }) {
  const db = database.get();
  const run = db.transaction(() => {
    const already = db.prepare('SELECT id FROM tickets WHERE vouch_message_id = ?').get(messageId);
    if (already) return null;
    const candidate = db
      .prepare(
        `SELECT id FROM tickets
          WHERE guild_id = ? AND user_id = ? AND status = 'open'
            AND awaiting_vouch = 1 AND completed_at IS NOT NULL
          ORDER BY completed_at ASC, id ASC LIMIT 1`,
      )
      .get(guildId, userId);
    if (!candidate) return null;
    const info = db
      .prepare(
        `UPDATE tickets
            SET awaiting_vouch = 0, vouch_deadline = NULL, vouched_at = ?, vouch_message_id = ?
          WHERE id = ? AND awaiting_vouch = 1 AND status = 'open'`,
      )
      .run(Date.now(), messageId, candidate.id);
    return info.changes === 1 ? candidate.id : null;
  });
  const id = run();
  return id ? getById(id) : null;
}

/* ---------------------------------------------------------------- scheduler */

function listDueCloses(now = Date.now()) {
  return database
    .get()
    .prepare(
      `SELECT * FROM tickets WHERE status = 'open' AND scheduled_close_at IS NOT NULL AND scheduled_close_at <= ?`,
    )
    .all(now)
    .map(hydrate);
}

function listVouchTimeouts(now = Date.now()) {
  return database
    .get()
    .prepare(
      `SELECT * FROM tickets
        WHERE status = 'open' AND awaiting_vouch = 1 AND vouch_deadline IS NOT NULL AND vouch_deadline <= ?`,
    )
    .all(now)
    .map(hydrate);
}

function listDueDeletes(now = Date.now()) {
  return database
    .get()
    .prepare(
      `SELECT * FROM tickets
        WHERE status IN ('open', 'closed') AND scheduled_delete_at IS NOT NULL AND scheduled_delete_at <= ?`,
    )
    .all(now)
    .map(hydrate);
}

/* -------------------------------------------------------------------- stats */

function getStats(guildId, botId = '') {
  const db = database.get();
  const totals = db
    .prepare(
      `SELECT
         COUNT(*)                                                   AS total,
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END)            AS open,
         SUM(CASE WHEN status IN ('closed', 'deleted') THEN 1 ELSE 0 END) AS closed,
         SUM(CASE WHEN completed_at IS NOT NULL THEN 1 ELSE 0 END)   AS completed,
         SUM(CASE WHEN vouched_at IS NOT NULL THEN 1 ELSE 0 END)     AS vouches,
         SUM(CASE WHEN claimed_by IS NOT NULL THEN 1 ELSE 0 END)     AS claimed,
         SUM(CASE WHEN awaiting_vouch = 1 AND status = 'open' THEN 1 ELSE 0 END) AS awaiting_vouch,
         AVG(CASE WHEN first_response_at IS NOT NULL THEN first_response_at - created_at END) AS avg_response_ms,
         AVG(CASE WHEN closed_at IS NOT NULL THEN closed_at - created_at END) AS avg_resolution_ms
       FROM tickets WHERE guild_id = ?`,
    )
    .get(guildId);

  const since = (ms) =>
    db.prepare('SELECT COUNT(*) AS total FROM tickets WHERE guild_id = ? AND created_at >= ?').get(guildId, Date.now() - ms)
      .total;

  // "Handled" = tickets a staff member claimed, completed or closed (each ticket counted once per staff member).
  const staff = db
    .prepare(
      `SELECT staff_id, COUNT(DISTINCT ticket_id) AS handled FROM (
         SELECT claimed_by   AS staff_id, id AS ticket_id FROM tickets WHERE guild_id = @g AND claimed_by IS NOT NULL
         UNION ALL
         SELECT completed_by AS staff_id, id AS ticket_id FROM tickets WHERE guild_id = @g AND completed_by IS NOT NULL
         UNION ALL
         SELECT closed_by    AS staff_id, id AS ticket_id FROM tickets
          WHERE guild_id = @g AND closed_by IS NOT NULL AND closed_by != user_id AND closed_by != @bot
       ) GROUP BY staff_id ORDER BY handled DESC LIMIT 10`,
    )
    .all({ g: guildId, bot: botId });

  const byCategory = db
    .prepare(
      `SELECT category_name AS name, COUNT(*) AS total FROM tickets
        WHERE guild_id = ? GROUP BY category_name ORDER BY total DESC LIMIT 8`,
    )
    .all(guildId);

  return {
    total: totals.total || 0,
    open: totals.open || 0,
    closed: totals.closed || 0,
    completed: totals.completed || 0,
    vouches: totals.vouches || 0,
    claimed: totals.claimed || 0,
    awaitingVouch: totals.awaiting_vouch || 0,
    avgResponseMs: totals.avg_response_ms,
    avgResolutionMs: totals.avg_resolution_ms,
    last24h: since(24 * 60 * 60 * 1000),
    last7d: since(7 * 24 * 60 * 60 * 1000),
    staff,
    byCategory,
  };
}

function getStaffStats(guildId, staffId) {
  const db = database.get();
  const one = (sql) => db.prepare(sql).get(guildId, staffId).total || 0;
  const response = db
    .prepare(
      `SELECT AVG(first_response_at - created_at) AS avg_ms FROM tickets
        WHERE guild_id = ? AND first_response_by = ? AND first_response_at IS NOT NULL`,
    )
    .get(guildId, staffId);
  return {
    claimed: one('SELECT COUNT(*) AS total FROM tickets WHERE guild_id = ? AND claimed_by = ?'),
    closed: one('SELECT COUNT(*) AS total FROM tickets WHERE guild_id = ? AND closed_by = ?'),
    completed: one('SELECT COUNT(*) AS total FROM tickets WHERE guild_id = ? AND completed_by = ?'),
    avgResponseMs: response.avg_ms,
  };
}

/** Removes every ticket record for a guild (used by /ticket reset scope:everything). */
function purgeGuild(guildId) {
  const db = database.get();
  const run = db.transaction(() => {
    db.prepare('DELETE FROM ticket_members WHERE ticket_id IN (SELECT id FROM tickets WHERE guild_id = ?)').run(guildId);
    db.prepare('DELETE FROM transcripts WHERE guild_id = ?').run(guildId);
    db.prepare('DELETE FROM logs WHERE guild_id = ?').run(guildId);
    db.prepare('DELETE FROM tickets WHERE guild_id = ?').run(guildId);
  });
  run();
}

function listActiveChannels(guildId) {
  return database
    .get()
    .prepare(`SELECT * FROM tickets WHERE guild_id = ? AND status IN ('open', 'closed') AND channel_id IS NOT NULL`)
    .all(guildId)
    .map(hydrate);
}

module.exports = {
  createTicket,
  getById,
  getByChannel,
  getByNumber,
  update,
  transition,
  remove,
  countOpenForUser,
  listOpenForUser,
  addMember,
  removeMember,
  listMembers,
  claimVouch,
  listDueCloses,
  listVouchTimeouts,
  listDueDeletes,
  getStats,
  getStaffStats,
  purgeGuild,
  listActiveChannels,
};
});

/* =================================== MODULE: src/database/transcripts.js == */

__define('src/database/transcripts.js', (module, exports, require) => {
const zlib = require('node:zlib');
const database = require('./index');

/** Saves a transcript (gzip-compressed) and returns its id. */
function save({ ticketId, guildId, html, messageCount }) {
  const compressed = zlib.gzipSync(Buffer.from(html, 'utf8'));
  const info = database
    .get()
    .prepare(
      `INSERT INTO transcripts (ticket_id, guild_id, html, message_count, size_bytes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(ticketId, guildId, compressed, messageCount, Buffer.byteLength(html, 'utf8'), Date.now());
  // Keep only the newest two transcripts per ticket so the database stays small.
  database
    .get()
    .prepare(
      `DELETE FROM transcripts WHERE ticket_id = ? AND id NOT IN (
         SELECT id FROM transcripts WHERE ticket_id = ? ORDER BY id DESC LIMIT 2)`,
    )
    .run(ticketId, ticketId);
  return Number(info.lastInsertRowid);
}

function setMessageUrl(id, url) {
  database.get().prepare('UPDATE transcripts SET message_url = ? WHERE id = ?').run(url, id);
}

/** Returns the most recent transcript for a ticket, decompressed. */
function getLatest(ticketId) {
  const row = database
    .get()
    .prepare('SELECT * FROM transcripts WHERE ticket_id = ? ORDER BY id DESC LIMIT 1')
    .get(ticketId);
  if (!row) return null;
  return { ...row, html: zlib.gunzipSync(row.html).toString('utf8') };
}

function countForGuild(guildId) {
  return database.get().prepare('SELECT COUNT(*) AS total FROM transcripts WHERE guild_id = ?').get(guildId).total;
}

module.exports = { save, setMessageUrl, getLatest, countForGuild };
});

/* ====================================== MODULE: src/database/webhooks.js == */

__define('src/database/webhooks.js', (module, exports, require) => {
/**
 * Registry of webhooks created through the bot.
 * Webhook tokens / URLs are deliberately NOT stored here - the bot fetches the
 * webhook from Discord whenever it needs to send, so a database leak can never
 * expose a usable webhook URL.
 */

const database = require('./index');

function add({ id, guildId, channelId, name, createdBy }) {
  database
    .get()
    .prepare(
      `INSERT INTO webhooks (id, guild_id, channel_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET channel_id = excluded.channel_id, name = excluded.name`,
    )
    .run(id, guildId, channelId, name, createdBy ?? null, Date.now());
}

function list(guildId) {
  return database.get().prepare('SELECT * FROM webhooks WHERE guild_id = ? ORDER BY created_at ASC').all(guildId);
}

function get(guildId, id) {
  return database.get().prepare('SELECT * FROM webhooks WHERE guild_id = ? AND id = ?').get(guildId, id) || null;
}

function update(id, { name, channelId }) {
  const db = database.get();
  if (name !== undefined) db.prepare('UPDATE webhooks SET name = ? WHERE id = ?').run(name, id);
  if (channelId !== undefined) db.prepare('UPDATE webhooks SET channel_id = ? WHERE id = ?').run(channelId, id);
}

function remove(id) {
  return database.get().prepare('DELETE FROM webhooks WHERE id = ?').run(id).changes > 0;
}

module.exports = { add, list, get, update, remove };
});

/* ==================================== MODULE: src/services/logService.js == */

__define('src/services/logService.js', (module, exports, require) => {
/**
 * Audit logging. Every event is written to the database and, when a log
 * channel is configured, posted there as an embed.
 */

const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const config = require('../config');
const logsDb = require('../database/logs');
const { getSettings } = require('../database/settings');
const { ticketNumber } = require('../utils/format');
const { truncate } = require('../utils/validators');
const logger = require('../utils/logger');

const LOG_TYPES = {
  ticket_created: { emoji: '🎫', title: 'Ticket Created', color: config.colors.success },
  ticket_claimed: { emoji: '🙋', title: 'Ticket Claimed', color: config.colors.brand },
  ticket_unclaimed: { emoji: '↩️', title: 'Ticket Unclaimed', color: config.colors.warning },
  ticket_closed: { emoji: '🔒', title: 'Ticket Closed', color: config.colors.danger },
  ticket_reopened: { emoji: '🔓', title: 'Ticket Reopened', color: config.colors.warning },
  ticket_deleted: { emoji: '🗑️', title: 'Ticket Deleted', color: config.colors.danger },
  ticket_renamed: { emoji: '✏️', title: 'Ticket Renamed', color: config.colors.brand },
  member_added: { emoji: '➕', title: 'Member Added to Ticket', color: config.colors.brand },
  member_removed: { emoji: '➖', title: 'Member Removed from Ticket', color: config.colors.warning },
  order_completed: { emoji: '✅', title: 'Order Completed', color: config.colors.success },
  vouch_detected: { emoji: '⭐', title: 'Vouch Detected', color: 0xf1c40f },
  vouch_timeout: { emoji: '⌛', title: 'Vouch Timed Out', color: config.colors.warning },
  payment_selected: { emoji: '💳', title: 'Payment Method Selected', color: config.colors.brand },
  role_given: { emoji: '🏷️', title: 'Role Given', color: config.colors.success },
  role_failed: { emoji: '🏷️', title: 'Role Could Not Be Given', color: config.colors.danger },
  transcript_generated: { emoji: '📄', title: 'Transcript Generated', color: config.colors.brand },
  webhook_created: { emoji: '🪝', title: 'Webhook Created', color: config.colors.success },
  webhook_deleted: { emoji: '🪝', title: 'Webhook Deleted', color: config.colors.danger },
  webhook_edited: { emoji: '🪝', title: 'Webhook Edited', color: config.colors.brand },
  webhook_sent: { emoji: '📨', title: 'Webhook Message Sent', color: config.colors.brand },
  settings_changed: { emoji: '⚙️', title: 'Settings Changed', color: config.colors.brand },
  staff_action: { emoji: '🛠️', title: 'Staff Action', color: config.colors.brand },
};

/**
 * Records an event.
 *
 * @param {import('discord.js').Guild} guild
 * @param {keyof LOG_TYPES} type
 * @param {object} data
 * @param {object} [data.ticket]     ticket row (adds customer + ticket fields)
 * @param {string} [data.userId]     customer / target user id (defaults to the ticket owner)
 * @param {string} [data.username]   customer username when there is no ticket
 * @param {string} [data.staffId]    staff member who performed the action
 * @param {string} [data.channelId]  related channel (defaults to the ticket channel)
 * @param {string} [data.details]    free-text details
 * @param {Array}  [data.files]      attachments to include in the log message
 */
async function log(guild, type, data = {}) {
  const meta = LOG_TYPES[type] || LOG_TYPES.staff_action;
  const ticket = data.ticket || null;
  const userId = data.userId ?? ticket?.user_id ?? null;
  const channelId = data.channelId ?? ticket?.channel_id ?? null;

  try {
    logsDb.insert({
      guildId: guild.id,
      type,
      ticketId: ticket?.id,
      ticketNumber: ticket?.number,
      userId,
      staffId: data.staffId,
      channelId,
      details: data.details,
    });
  } catch (error) {
    logger.warn('Could not write log entry to the database:', error.message);
  }

  const settings = getSettings(guild.id);
  const logChannelId = settings.channels.logChannelId;
  if (!logChannelId) return;

  const channel = guild.channels.cache.get(logChannelId);
  if (!channel || typeof channel.send !== 'function') return;

  const me = guild.members.me;
  if (me && typeof channel.permissionsFor === 'function') {
    const permissions = channel.permissionsFor(me);
    if (
      !permissions ||
      !permissions.has(PermissionFlagsBits.ViewChannel) ||
      !permissions.has(PermissionFlagsBits.SendMessages) ||
      !permissions.has(PermissionFlagsBits.EmbedLinks)
    ) {
      return;
    }
  }

  const embed = new EmbedBuilder()
    .setColor(meta.color)
    .setTitle(`${meta.emoji} ${meta.title}`)
    .setTimestamp(new Date());

  if (userId) {
    const username = data.username ?? ticket?.username ?? null;
    embed.addFields({
      name: 'Customer',
      value: `<@${userId}>${username ? `\n${truncate(username, 60)}` : ''}\n\`${userId}\``,
      inline: true,
    });
  }
  if (ticket) {
    embed.addFields({
      name: 'Ticket',
      value: `#${ticketNumber(ticket.number)} • ${truncate(ticket.category_name, 60)}${
        channelId ? `\n<#${channelId}>` : ''
      }`,
      inline: true,
    });
  } else if (channelId) {
    embed.addFields({ name: 'Channel', value: `<#${channelId}>`, inline: true });
  }
  if (data.staffId) {
    embed.addFields({ name: 'Staff Member', value: `<@${data.staffId}>\n\`${data.staffId}\``, inline: true });
  }
  if (data.details) {
    embed.addFields({ name: 'Details', value: truncate(data.details, 1024) });
  }
  if (ticket) embed.setFooter({ text: `Ticket ID ${ticket.id}` });

  try {
    await channel.send({ embeds: [embed], files: data.files || [], allowedMentions: { parse: [] } });
  } catch (error) {
    logger.debug(`Could not post to log channel in ${guild.id}: ${error.message}`);
  }
}

/**
 * Same as log(), but does not make the caller wait for the log channel.
 * Used before an interaction has been answered, where every millisecond of the
 * 3-second response window counts. log() never rejects, so this is safe.
 */
function logSoon(guild, type, data = {}) {
  log(guild, type, data).catch(() => {});
}

module.exports = { log, logSoon, LOG_TYPES };
});

/* ================================== MODULE: src/services/panelService.js == */

__define('src/services/panelService.js', (module, exports, require) => {
/**
 * The ticket panel: the public embed + button(s) / dropdown people use to open a ticket.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const categoriesDb = require('../database/categories');
const panelsDb = require('../database/panels');
const { getSettings } = require('../database/settings');
const embeds = require('../utils/embeds');
const { buildContext, fill } = require('../utils/placeholders');
const { parseEmoji, truncate } = require('../utils/validators');
const { UserError, getDiscordCode } = require('../utils/errors');
const { missingBotPermissions } = require('../utils/permissions');
const logger = require('../utils/logger');

const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

function buttonStyle(name) {
  return BUTTON_STYLES[String(name || '').toLowerCase()] || ButtonStyle.Primary;
}

/** Select-menu options for a list of categories (shared by the panel and the category picker). */
function categoryOptions(categories) {
  return categories.slice(0, 25).map((category) => {
    const option = {
      label: truncate(category.name, 100),
      value: String(category.id),
    };
    if (category.description) option.description = truncate(category.description, 100);
    const emoji = parseEmoji(category.emoji || '');
    if (emoji) option.emoji = emoji;
    return option;
  });
}

function buildPanelComponents(settings, categories) {
  const { panel } = settings;

  if (panel.mode === 'dropdown' && categories.length > 0) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId('panel:select')
      .setPlaceholder(truncate(panel.menuPlaceholder || 'Select a category…', 150))
      .setMinValues(1)
      .setMaxValues(1)
      .addOptions(categoryOptions(categories));
    return [new ActionRowBuilder().addComponents(menu)];
  }

  if (panel.mode === 'buttons' && categories.length > 0) {
    const rows = [];
    const list = categories.slice(0, 25);
    for (let i = 0; i < list.length; i += 5) {
      const row = new ActionRowBuilder();
      for (const category of list.slice(i, i + 5)) {
        const button = new ButtonBuilder()
          .setCustomId(`panel:cat:${category.id}`)
          .setLabel(truncate(category.name, 80))
          .setStyle(buttonStyle(category.button_style || 'secondary'));
        const emoji = parseEmoji(category.emoji || '');
        if (emoji) button.setEmoji(emoji);
        row.addComponents(button);
      }
      rows.push(row);
    }
    return rows;
  }

  const button = new ButtonBuilder()
    .setCustomId('panel:open')
    .setLabel(truncate(panel.buttonLabel || 'Create Ticket', 80))
    .setStyle(buttonStyle(panel.buttonStyle));
  const emoji = parseEmoji(panel.buttonEmoji || '');
  if (emoji) button.setEmoji(emoji);
  return [new ActionRowBuilder().addComponents(button)];
}

/** Builds the full panel message ({ embeds, components }). */
function buildPanelMessage(guild) {
  const settings = getSettings(guild.id);
  const categories = categoriesDb.list(guild.id);
  const context = buildContext({ guild, settings });
  const embed = embeds.fromDesign(settings.panel, { transform: (text) => fill(text, context) });

  // In "one button per category" mode the descriptions have nowhere else to appear.
  if (settings.panel.mode === 'buttons' && categories.some((category) => category.description)) {
    const lines = categories
      .slice(0, 25)
      .map((category) => {
        const emoji = category.emoji ? `${category.emoji} ` : '';
        return `${emoji}**${category.name}**${category.description ? ` — ${category.description}` : ''}`;
      })
      .join('\n');
    embed.addFields({ name: 'Categories', value: truncate(lines, 1024) });
  }

  return { embeds: [embed], components: buildPanelComponents(settings, categories) };
}

/** Posts a new panel in the given channel and remembers it for future refreshes. */
async function sendPanel(guild, channel) {
  if (!channel || typeof channel.send !== 'function') {
    throw new UserError('Please choose a text channel for the panel.');
  }
  const missing = missingBotPermissions(
    guild,
    [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
    channel,
  );
  if (missing.length > 0) {
    throw new UserError(`I cannot post in ${channel} — I am missing: **${missing.join(', ')}**.`);
  }
  const message = await channel.send(buildPanelMessage(guild));
  panelsDb.add({ messageId: message.id, guildId: guild.id, channelId: channel.id });
  return message;
}

/**
 * Re-renders every posted panel so setting changes show up immediately.
 * Panels whose message was deleted are forgotten.
 * @returns {Promise<number>} number of panels updated
 */
async function refreshPanels(guild) {
  const records = panelsDb.list(guild.id);
  if (records.length === 0) return 0;
  const payload = buildPanelMessage(guild);
  let updated = 0;
  for (const record of records) {
    const channel = guild.channels.cache.get(record.channel_id);
    if (!channel || !channel.messages) {
      panelsDb.remove(record.message_id);
      continue;
    }
    try {
      await channel.messages.edit(record.message_id, payload);
      updated += 1;
    } catch (error) {
      const code = getDiscordCode(error);
      if (code === 10008 || code === 10003) panelsDb.remove(record.message_id);
      else logger.debug(`Could not refresh panel ${record.message_id}: ${error.message}`);
    }
  }
  return updated;
}

/** Fire-and-forget refresh used after settings / category changes. */
function refreshPanelsSoon(guild) {
  refreshPanels(guild).catch((error) => logger.debug(`Panel refresh failed: ${error.message}`));
}

module.exports = {
  buildPanelMessage,
  buildPanelComponents,
  categoryOptions,
  sendPanel,
  refreshPanels,
  refreshPanelsSoon,
  buttonStyle,
};
});

/* ================================ MODULE: src/services/paymentService.js == */

__define('src/services/paymentService.js', (module, exports, require) => {
/**
 * The payment method picker shown inside new tickets.
 *
 * One message with a button per enabled method (PayPal, Cash App). When the
 * customer picks one, that same message is updated to show where to send the
 * money, and the choice is saved on the ticket. The wording, the button
 * labels and the payment details all come from the server's settings.
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const config = require('../config');
const { getSettings } = require('../database/settings');
const { buildContext, fill } = require('../utils/placeholders');
const { colorToInt, parseEmoji, truncate } = require('../utils/validators');
const logger = require('../utils/logger');

/** The two method slots, in the order their buttons are shown. */
const METHOD_KEYS = ['paypal', 'cashapp'];
const FALLBACK_LABELS = { paypal: 'PayPal', cashapp: 'Cash App' };

function describeMethod(settings, key) {
  const method = settings.payment?.[key];
  if (!method || !METHOD_KEYS.includes(key)) return null;
  return {
    key,
    enabled: Boolean(method.enabled),
    label: truncate(String(method.label || FALLBACK_LABELS[key]).trim() || FALLBACK_LABELS[key], 80),
    emoji: method.emoji || null,
    details: method.details ? String(method.details) : null,
  };
}

/** Every method whose button is currently shown. */
function listMethods(settings) {
  return METHOD_KEYS.map((key) => describeMethod(settings, key)).filter((method) => method && method.enabled);
}

/** An enabled method by key, or null. */
function findMethod(settings, key) {
  return listMethods(settings).find((method) => method.key === key) || null;
}

/** Display name of a saved choice, even if that method has since been turned off. */
function methodName(settings, key) {
  return describeMethod(settings, key)?.label ?? null;
}

/** True when new tickets should get the payment picker. */
function isEnabled(settings) {
  return Boolean(settings.payment?.enabled) && listMethods(settings).length > 0;
}

function buildButtons(methods, selectedKey) {
  return new ActionRowBuilder().addComponents(
    methods.map((method) => {
      const button = new ButtonBuilder()
        .setCustomId(`tktp:${method.key}`)
        .setLabel(method.label)
        .setStyle(method.key === selectedKey ? ButtonStyle.Success : ButtonStyle.Secondary);
      const emoji = parseEmoji(method.emoji || '');
      if (emoji) button.setEmoji(emoji);
      return button;
    }),
  );
}

/**
 * Builds the picker message for a ticket: the question while nothing is
 * picked, or the chosen method's details once the customer has picked.
 */
function buildPaymentMessage(guild, ticket, settings = getSettings(guild.id)) {
  const methods = listMethods(settings);
  const { payment } = settings;
  const context = buildContext({ guild, ticket, settings });
  const selected = methods.find((method) => method.key === ticket.payment_method) || null;

  const embed = new EmbedBuilder().setColor(colorToInt(payment.color, config.colors.brand));
  const title = fill(payment.title, context);
  if (title) embed.setTitle(truncate(title, 256));

  if (!selected) {
    embed.setDescription(truncate(fill(payment.description, context) || 'How would you like to pay?', 4096));
  } else {
    const emoji = parseEmoji(selected.emoji || '') ? `${selected.emoji} ` : '';
    embed.setDescription(`<@${ticket.user_id}>, you are paying with **${selected.label}**.`);
    embed.addFields({
      name: truncate(`${emoji}${selected.label}`, 256),
      value: selected.details
        ? truncate(fill(selected.details, context), 1024)
        : '*Our team will send the payment details in this ticket shortly.*',
    });
    const instructions = fill(payment.instructions, context);
    if (instructions) embed.addFields({ name: '📌 Next step', value: truncate(instructions, 1024) });
    if (methods.length > 1) embed.setFooter({ text: 'Picked the wrong one? Press the other button to switch.' });
  }

  return { embeds: [embed], components: methods.length ? [buildButtons(methods, selected?.key)] : [] };
}

/**
 * Posts the picker in a freshly opened ticket.
 * Never throws - a problem here must not stop the ticket from opening.
 */
async function sendPrompt(guild, channel, ticket, settings = getSettings(guild.id)) {
  if (!isEnabled(settings)) return null;
  try {
    return await channel.send({ ...buildPaymentMessage(guild, ticket, settings), allowedMentions: { parse: [] } });
  } catch (error) {
    logger.warn(`Could not post the payment picker in ticket ${ticket.id}: ${error.message}`);
    return null;
  }
}

module.exports = { METHOD_KEYS, listMethods, findMethod, methodName, isEnabled, buildPaymentMessage, sendPrompt };
});

/* =================================== MODULE: src/services/roleService.js == */

__define('src/services/roleService.js', (module, exports, require) => {
/**
 * Roles the bot hands out by itself:
 *  - the member role, to everyone who joins the server, and
 *  - the buyer role, to a customer whose vouch was detected.
 *
 * Nothing in here throws. A role that cannot be given (deleted, above the
 * bot's own role, missing permission) is reported in the log channel instead.
 */

const { GatewayIntentBits, PermissionFlagsBits } = require('discord.js');
const { getSettings } = require('../database/settings');
const cooldowns = require('../utils/cooldowns');
const { UserError, getDiscordCode } = require('../utils/errors');
const logger = require('../utils/logger');
const { log } = require('./logService');

/** Permissions that are far too powerful for a role the bot hands out to anyone automatically. */
const POWERFUL_PERMISSIONS = {
  Administrator: 'Administrator',
  ManageGuild: 'Manage Server',
  ManageRoles: 'Manage Roles',
  ManageChannels: 'Manage Channels',
  ManageWebhooks: 'Manage Webhooks',
  KickMembers: 'Kick Members',
  BanMembers: 'Ban Members',
  ModerateMembers: 'Timeout Members',
  ManageMessages: 'Manage Messages',
  MentionEveryone: 'Mention Everyone',
};

/** Names of the powerful permissions a role carries (empty for an ordinary role). */
function powerfulPermissions(role) {
  if (!role || !role.permissions || typeof role.permissions.has !== 'function') return [];
  return Object.entries(POWERFUL_PERMISSIONS)
    .filter(([flag]) => role.permissions.has(PermissionFlagsBits[flag], false))
    .map(([, label]) => label);
}

/**
 * Checks a role an administrator picked as the member or buyer role.
 * Throws a UserError for roles that must never be handed out automatically.
 */
function assertSafeChoice(guild, role) {
  if (!role || role.id === guild.id) {
    throw new UserError('`@everyone` cannot be used here — please choose a specific role.');
  }
  if (role.managed) {
    throw new UserError('That role belongs to a bot or integration, so it cannot be given to members.');
  }
  const powerful = powerfulPermissions(role);
  if (powerful.length > 0) {
    throw new UserError(
      `<@&${role.id}> has powerful permissions (**${powerful.join(', ')}**). Giving it out automatically would hand ` +
        'those permissions to anyone, so please pick an ordinary role.',
    );
  }
}

/**
 * Explains why the bot cannot give out a role, or returns null when it can.
 * Used both before trying and to show warnings in the settings dashboard.
 */
function roleProblem(guild, roleId) {
  const role = roleId ? guild.roles.cache.get(roleId) : null;
  if (!role) return 'the role no longer exists';
  if (role.id === guild.id) return '`@everyone` cannot be given out';
  if (role.managed) return 'it belongs to a bot or integration and cannot be given to members';
  const powerful = powerfulPermissions(role);
  if (powerful.length > 0) {
    return `it has powerful permissions (**${powerful.join(', ')}**) that should never be handed out automatically`;
  }
  const me = guild.members.me;
  if (!me) return null;
  if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) return 'I am missing the **Manage Roles** permission';
  const highest = me.roles?.highest;
  if (highest && typeof highest.comparePositionTo === 'function' && highest.comparePositionTo(role) <= 0) {
    return 'it is above my own role — open **Server Settings → Roles** and drag my role above it';
  }
  return null;
}

/** Turns a Discord error into the end of a "... because <reason>" sentence. */
function explain(error) {
  const code = getDiscordCode(error);
  if (code === 10007 || code === 10013) return 'they are no longer in the server';
  if (code === 10011) return 'the role no longer exists';
  if (code === 50013 || code === 50001) {
    return 'Discord refused — my role has to be above it and I need the **Manage Roles** permission';
  }
  return `Discord returned an error (${String(error?.message ?? 'unknown').slice(0, 150)})`;
}

/**
 * Whether Discord sends this bot "member joined" events. That needs the
 * Server Members Intent, which has to be switched on in the Developer Portal.
 */
function canSeeJoins(client) {
  const intents = client?.options?.intents;
  if (!intents || typeof intents.has !== 'function') return true;
  return intents.has(GatewayIntentBits.GuildMembers);
}

/**
 * Gives a role to a member.
 * @returns {Promise<{ok: boolean, already?: boolean, reason?: string}>}
 */
async function giveRole(guild, memberOrId, roleId, reason) {
  const problem = roleProblem(guild, roleId);
  if (problem) return { ok: false, reason: problem };
  try {
    const member =
      typeof memberOrId === 'string'
        ? guild.members.cache.get(memberOrId) || (await guild.members.fetch(memberOrId))
        : memberOrId;
    if (member.roles.cache.has(roleId)) return { ok: true, already: true };
    await member.roles.add(roleId, reason);
    return { ok: true, already: false };
  } catch (error) {
    return { ok: false, reason: explain(error) };
  }
}

/** Reports a failed role at most once every 10 minutes per role, so a busy server is not flooded. */
async function reportFailure(guild, { roleId, userId, username, what, reason }) {
  logger.warn(`Could not give the ${what} role in ${guild.id}: ${reason}`);
  if (cooldowns.hit(`role-failed:${guild.id}:${roleId}`, 10 * 60 * 1000) > 0) return;
  await log(guild, 'role_failed', {
    userId,
    username,
    details: `I could not give the ${what} role <@&${roleId}> because ${reason}.`,
  });
}

/* ------------------------------------------------------------- member role */

/**
 * Gives the member role to someone who just joined.
 * Bots are skipped, and members who still have to accept the server rules
 * get the role once they have accepted them.
 */
async function handleMemberJoined(member) {
  try {
    const guild = member.guild;
    if (!guild || !member.user || member.user.bot) return null;
    const roleId = getSettings(guild.id).roles.memberRoleId;
    if (!roleId) return null;
    if (member.pending) return null;
    const result = await giveRole(guild, member, roleId, 'Member role for new members');
    if (!result.ok) {
      await reportFailure(guild, {
        roleId,
        userId: member.id,
        username: member.user.username,
        what: 'member',
        reason: result.reason,
      });
    }
    return result;
  } catch (error) {
    logger.error('Error while giving the member role:', error && error.stack ? error.stack : error);
    return null;
  }
}

/** Members who had to accept the server rules first get the role the moment they do. */
async function handleMemberUpdated(oldMember, newMember) {
  if (!oldMember || !newMember || !oldMember.pending || newMember.pending) return null;
  return handleMemberJoined(newMember);
}

/* -------------------------------------------------------------- buyer role */

/**
 * Gives the buyer role to the customer of a ticket whose vouch was detected.
 * @returns {Promise<{ok: boolean, already?: boolean, roleId: string}|null>} null when no buyer role is set
 */
async function giveBuyerRole(guild, ticket, member = null) {
  try {
    const roleId = getSettings(guild.id).roles.buyerRoleId;
    if (!roleId) return null;
    const result = await giveRole(guild, member || ticket.user_id, roleId, `Vouch received (ticket #${ticket.number})`);
    if (result.ok) {
      if (!result.already) {
        await log(guild, 'role_given', { ticket, details: `Buyer role <@&${roleId}> given after their vouch.` });
      }
    } else {
      await reportFailure(guild, {
        roleId,
        userId: ticket.user_id,
        username: ticket.username,
        what: 'buyer',
        reason: result.reason,
      });
    }
    return { ...result, roleId };
  } catch (error) {
    logger.error('Error while giving the buyer role:', error && error.stack ? error.stack : error);
    return null;
  }
}

module.exports = {
  assertSafeChoice,
  roleProblem,
  powerfulPermissions,
  canSeeJoins,
  giveRole,
  handleMemberJoined,
  handleMemberUpdated,
  giveBuyerRole,
};
});

/* ===================================== MODULE: src/services/scheduler.js == */

__define('src/services/scheduler.js', (module, exports, require) => {
/**
 * Background sweeper.
 *
 * All timed behaviour (closing after a vouch, vouch timeouts, auto-deleting
 * closed tickets) is stored as timestamps in the database and processed here,
 * so nothing is lost when the bot restarts or redeploys.
 */

const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const ticketsDb = require('../database/tickets');
const logsDb = require('../database/logs');
const { getSettings } = require('../database/settings');
const logger = require('../utils/logger');
const { getDiscordCode } = require('../utils/errors');
const { log } = require('./logService');
const ticketService = require('./ticketService');

let timer = null;
let running = false;
let lastPrune = 0;

/** Resolves the guild + channel for a ticket, cleaning up tickets whose channel has vanished. */
async function resolve(client, ticket) {
  const guild = client.guilds.cache.get(ticket.guild_id);
  if (!guild) return null; // Bot is not in that server (or it is unavailable) - try again later.
  if (!ticket.channel_id) return null;
  let channel = guild.channels.cache.get(ticket.channel_id);
  if (!channel) {
    try {
      channel = await guild.channels.fetch(ticket.channel_id);
    } catch (error) {
      if (getDiscordCode(error) === 10003) {
        await ticketService.handleChannelDeleted(guild, ticket.channel_id);
      }
      return null;
    }
  }
  if (!channel) return null;
  return { guild, channel };
}

/** Runs a handler for each ticket; one failing ticket never blocks the rest. */
async function forEachTicket(tickets, handler) {
  for (const ticket of tickets) {
    try {
      await handler(ticket);
    } catch (error) {
      // A UserError here just means the ticket is busy; it is retried on the next sweep.
      if (!error?.isUserError) logger.warn(`Scheduler could not process ticket ${ticket.id}: ${error.message}`);
    }
  }
}

async function processScheduledCloses(client) {
  await forEachTicket(ticketsDb.listDueCloses(), async (ticket) => {
    const target = await resolve(client, ticket);
    if (!target) return;
    await ticketService.closeTicket({
      guild: target.guild,
      channel: target.channel,
      ticket,
      closedById: client.user.id,
      reason: ticket.scheduled_close_reason || 'Automatic close',
    });
  });
}

async function processVouchTimeouts(client) {
  await forEachTicket(ticketsDb.listVouchTimeouts(), async (ticket) => {
    const target = await resolve(client, ticket);
    if (!target) return;
    const settings = getSettings(target.guild.id);
    const closing = settings.auto.vouchTimeoutAction === 'close';

    // Clear the deadline first so this ticket is only processed once.
    const updated = ticketsDb.update(ticket.id, closing ? { vouch_deadline: null, awaiting_vouch: 0 } : { vouch_deadline: null });

    await log(target.guild, 'vouch_timeout', {
      ticket: updated,
      details: closing
        ? 'No vouch was received in time. The ticket is being closed automatically.'
        : 'No vouch was received in time. The ticket stays open for staff to close manually.',
    });

    await target.channel
      .send({
        embeds: [
          new EmbedBuilder()
            .setColor(config.colors.warning)
            .setTitle('⌛ Vouch Window Ended')
            .setDescription(
              closing
                ? 'No vouch was received in time, so this ticket is being closed. Thank you for your order!'
                : 'No vouch was received in time. A staff member can close this ticket with the **Close** button. ' +
                    'A vouch posted later will still be detected.',
            ),
        ],
      })
      .catch(() => {});

    if (closing) {
      await ticketService.closeTicket({
        guild: target.guild,
        channel: target.channel,
        ticket: updated,
        closedById: client.user.id,
        reason: 'No vouch received (timeout)',
      });
    } else {
      await ticketService.refreshControlMessage(target.guild, target.channel, updated);
    }
  });
}

async function processScheduledDeletes(client) {
  await forEachTicket(ticketsDb.listDueDeletes(), async (ticket) => {
    const target = await resolve(client, ticket);
    if (!target) return;
    await ticketService.deleteTicket({
      guild: target.guild,
      channel: target.channel,
      ticket,
      deletedById: client.user.id,
      delayMs: 0,
      reason: 'Automatic deletion after close',
    });
  });
}

/** Runs one sweep. Each stage is isolated so one failure cannot block the others. */
async function tick(client) {
  if (running) return;
  running = true;
  try {
    for (const stage of [processScheduledCloses, processVouchTimeouts, processScheduledDeletes]) {
      try {
        await stage(client);
      } catch (error) {
        if (!error?.isUserError) logger.warn(`Scheduler stage ${stage.name} failed: ${error.message}`);
      }
    }
    if (Date.now() - lastPrune > 24 * 60 * 60 * 1000) {
      lastPrune = Date.now();
      try {
        logsDb.prune();
      } catch (error) {
        logger.debug(`Log pruning failed: ${error.message}`);
      }
    }
  } finally {
    running = false;
  }
}

function start(client) {
  if (timer) return;
  timer = setInterval(() => {
    if (!client.isReady()) return;
    tick(client).catch((error) => logger.warn(`Scheduler tick failed: ${error.message}`));
  }, config.limits.schedulerIntervalMs);
  timer.unref();
  logger.info('Scheduler started.');
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick };
});

/* ================================= MODULE: src/services/ticketService.js == */

__define('src/services/ticketService.js', (module, exports, require) => {
/**
 * Core ticket lifecycle: open, claim, close, reopen, delete, order complete,
 * add / remove members and rename. Interaction handlers call into this module;
 * nothing here depends on an interaction, so the scheduler and the vouch
 * detector can use the same code paths.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  OverwriteType,
  PermissionFlagsBits,
} = require('discord.js');
const config = require('../config');
const ticketsDb = require('../database/tickets');
const { getSettings } = require('../database/settings');
const embeds = require('../utils/embeds');
const { buildContext, fill } = require('../utils/placeholders');
const { ticketNumber, timestamp } = require('../utils/format');
const { sanitizeChannelName, truncate } = require('../utils/validators');
const { UserError, getDiscordCode } = require('../utils/errors');
const { isAdmin, missingBotPermissions } = require('../utils/permissions');
const logger = require('../utils/logger');
const { log } = require('./logService');
const transcripts = require('./transcriptService');
const payments = require('./paymentService');

/** Ticket ids with a lifecycle action in progress (prevents double closes / deletes). */
const busy = new Set();

async function withLock(ticketId, action) {
  if (busy.has(ticketId)) {
    throw new UserError('Another action is already in progress on this ticket. Please wait a moment.');
  }
  busy.add(ticketId);
  try {
    return await action();
  } finally {
    busy.delete(ticketId);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------ presentation */

function statusLine(ticket) {
  if (ticket.status === 'closed') return '🔒 Closed';
  if (ticket.status === 'deleted') return '🗑️ Deleted';
  if (ticket.vouched_at) return '⭐ Vouch received';
  if (ticket.awaiting_vouch) return '✅ Order complete • awaiting vouch';
  if (ticket.completed_at) return '✅ Order complete';
  return '🟢 Open';
}

/** The main embed at the top of every ticket. Re-rendered whenever the ticket changes. */
function buildTicketEmbed(guild, ticket, settings = getSettings(guild.id)) {
  const context = buildContext({ guild, ticket, settings });
  const embed = embeds.fromDesign(settings.welcome, { transform: (text) => fill(text, context) });
  embed.addFields(
    { name: '👤 Customer', value: `<@${ticket.user_id}>`, inline: true },
    { name: '📂 Category', value: truncate(ticket.category_name, 100), inline: true },
    { name: '📌 Status', value: statusLine(ticket), inline: true },
    { name: '🙋 Claimed by', value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : 'Unclaimed', inline: true },
    { name: '🕒 Opened', value: timestamp(ticket.created_at, 'R'), inline: true },
    { name: '🔢 Ticket', value: `#${ticketNumber(ticket.number)}`, inline: true },
  );
  const paymentName = ticket.payment_method ? payments.methodName(settings, ticket.payment_method) : null;
  if (paymentName) embed.addFields({ name: '💳 Payment', value: truncate(paymentName, 100), inline: true });
  for (const entry of (ticket.answers || []).slice(0, 10)) {
    embed.addFields({
      name: truncate(entry.question || 'Question', 256),
      value: truncate(entry.answer ? `>>> ${entry.answer}` : '*No answer provided*', 1024),
    });
  }
  return embed;
}

/** The two rows of management buttons, with states that reflect the ticket. */
function buildControlRows(ticket) {
  const open = ticket.status === 'open';
  const closed = ticket.status === 'closed';
  const canComplete = open && !ticket.awaiting_vouch && !ticket.vouched_at;

  const first = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('tkt:claim')
      .setLabel(ticket.claimed_by ? 'Unclaim' : 'Claim')
      .setEmoji('🙋')
      .setStyle(ticket.claimed_by ? ButtonStyle.Secondary : ButtonStyle.Success)
      .setDisabled(!open),
    new ButtonBuilder()
      .setCustomId('tkt:complete')
      .setLabel(ticket.completed_at && !canComplete ? 'Order Completed' : 'Order Complete')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(!canComplete),
    new ButtonBuilder()
      .setCustomId('tkt:close')
      .setLabel('Close')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!open),
    new ButtonBuilder()
      .setCustomId('tkt:reopen')
      .setLabel('Reopen')
      .setEmoji('🔓')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!closed),
  );

  const second = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('tkt:add').setLabel('Add Member').setEmoji('➕').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tkt:remove').setLabel('Remove Member').setEmoji('➖').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tkt:rename').setLabel('Rename').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tkt:transcript').setLabel('Transcript').setEmoji('📄').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('tkt:delete').setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
  );

  return [first, second];
}

/** Updates the pinned-style control message at the top of the ticket. Never throws. */
async function refreshControlMessage(guild, channel, ticket) {
  if (!ticket.control_message_id || !channel?.messages) return;
  try {
    await channel.messages.edit(ticket.control_message_id, {
      embeds: [buildTicketEmbed(guild, ticket)],
      components: buildControlRows(ticket),
    });
  } catch (error) {
    logger.debug(`Could not refresh control message for ticket ${ticket.id}: ${error.message}`);
  }
}

/* ------------------------------------------------------------- permissions */

function staffRoleIdsFor(guild, settings, ticketOrCategory) {
  const ids = new Set(settings.staffRoleIds || []);
  if (ticketOrCategory?.support_role_id) ids.add(ticketOrCategory.support_role_id);
  return [...ids].filter((id) => id && id !== guild.id && guild.roles.cache.has(id));
}

/** A bot can only grant permissions it holds itself, so filter to what is grantable. */
function grantable(guild, permissions) {
  const me = guild.members.me;
  if (!me) return permissions;
  if (me.permissions.has(PermissionFlagsBits.Administrator)) return permissions;
  return permissions.filter((permission) => me.permissions.has(permission));
}

function customerPermissions(settings) {
  const extras = (settings.customerPermissions || [])
    .map((name) => PermissionFlagsBits[name])
    .filter((value) => typeof value === 'bigint');
  return [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    ...extras,
  ];
}

const STAFF_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseExternalEmojis,
  PermissionFlagsBits.ManageMessages,
];

const BOT_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AttachFiles,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.UseExternalEmojis,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ManageChannels,
];

function permissionObject(permissions, value) {
  const names = Object.keys(PermissionFlagsBits);
  const result = {};
  for (const permission of permissions) {
    const name = names.find((key) => PermissionFlagsBits[key] === permission);
    if (name) result[name] = value;
  }
  return result;
}

/** Gives a user access to the ticket channel. */
async function grantAccess(guild, channel, userId, settings) {
  const allow = grantable(guild, customerPermissions(settings));
  await channel.permissionOverwrites.edit(userId, permissionObject(allow, true), {
    type: OverwriteType.Member,
    reason: 'Ticket access granted',
  });
}

/** Hides the ticket channel from a user (used when a ticket is closed). */
async function hideFrom(channel, userId) {
  await channel.permissionOverwrites.edit(
    userId,
    { ViewChannel: false },
    { type: OverwriteType.Member, reason: 'Ticket closed' },
  );
}

/* -------------------------------------------------------------------- open */

/**
 * Checks whether a member may open a ticket right now.
 * Throws a UserError explaining why not.
 */
function assertCanOpen(guild, member, settings = getSettings(guild.id)) {
  const max = settings.limits.maxOpenPerUser;
  if (max > 0 && !isAdmin(member)) {
    const open = ticketsDb.listOpenForUser(guild.id, member.id);
    if (open.length >= max) {
      const links = open
        .slice(0, 5)
        .map((ticket) => (ticket.channel_id ? `<#${ticket.channel_id}>` : `#${ticketNumber(ticket.number)}`))
        .join(', ');
      throw new UserError(
        max === 1
          ? `You already have an open ticket: ${links}. Please use that one before opening another.`
          : `You have reached the limit of **${max}** open tickets: ${links}.`,
      );
    }
  }
}

function buildChannelName(settings, category, ticket) {
  const format = category?.name_format || settings.naming || 'ticket-{number}';
  const raw = format
    .replace(/\{number\}/gi, ticketNumber(ticket.number))
    .replace(/\{username\}/gi, ticket.username)
    .replace(/\{category\}/gi, ticket.category_name)
    .replace(/\{user_id\}/gi, ticket.user_id);
  return sanitizeChannelName(raw, `ticket-${ticketNumber(ticket.number)}`);
}

/**
 * Creates the ticket record, the private channel and the welcome message.
 * @returns {Promise<{ticket: object, channel: import('discord.js').TextChannel}>}
 */
async function openTicket({ guild, member, category = null, answers = [] }) {
  const settings = getSettings(guild.id);

  const missing = missingBotPermissions(guild, [
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]);
  if (missing.length > 0) {
    throw new UserError(
      `Tickets cannot be created yet because I am missing these permissions: **${missing.join(', ')}**. ` +
        'Please let a server administrator know.',
    );
  }

  // Resolve the Discord category (parent) the channel goes into.
  const parentId = category?.parent_id || settings.channels.ticketParentId || null;
  let parent = parentId ? guild.channels.cache.get(parentId) : null;
  if (parent && parent.type !== ChannelType.GuildCategory) parent = null;
  if (parent && (parent.children?.cache?.size ?? 0) >= 50) {
    throw new UserError(
      'The ticket category is full (Discord allows 50 channels per category). ' +
        'Please ask staff to delete old tickets or set a different category.',
    );
  }

  const user = member.user;
  let ticket = ticketsDb.createTicket({
    guildId: guild.id,
    userId: member.id,
    username: user.username,
    categoryId: category?.id ?? null,
    categoryName: category?.name ?? 'Support',
    supportRoleId: category?.support_role_id ?? null,
    answers,
  });

  let channel;
  try {
    const roleIds = staffRoleIdsFor(guild, settings, category);
    const overwrites = [
      { id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: member.id,
        type: OverwriteType.Member,
        allow: grantable(guild, customerPermissions(settings)),
      },
      ...roleIds.map((id) => ({ id, type: OverwriteType.Role, allow: grantable(guild, STAFF_PERMISSIONS) })),
    ];
    if (guild.members.me) {
      overwrites.push({
        id: guild.members.me.id,
        type: OverwriteType.Member,
        allow: grantable(guild, BOT_PERMISSIONS),
      });
    }

    channel = await guild.channels.create({
      name: buildChannelName(settings, category, ticket),
      type: ChannelType.GuildText,
      parent: parent?.id ?? undefined,
      topic: truncate(
        `Ticket #${ticketNumber(ticket.number)} • ${ticket.category_name} • Opened by ${user.username} (${member.id})`,
        1000,
      ),
      permissionOverwrites: overwrites,
      reason: `Ticket #${ticketNumber(ticket.number)} opened by ${user.username}`,
    });

    ticket = ticketsDb.update(ticket.id, { channel_id: channel.id });

    // Ping the customer and the right staff role(s).
    const pingRoles = settings.behavior.pingStaff
      ? category?.support_role_id && guild.roles.cache.has(category.support_role_id)
        ? [category.support_role_id]
        : roleIds
      : [];
    const content = [`<@${member.id}>`, ...pingRoles.map((id) => `<@&${id}>`)].join(' ');

    const message = await channel.send({
      content,
      embeds: [buildTicketEmbed(guild, ticket, settings)],
      components: buildControlRows(ticket),
      allowedMentions: { users: [member.id], roles: pingRoles },
    });
    ticket = ticketsDb.update(ticket.id, { control_message_id: message.id });
  } catch (error) {
    // Roll back so a failed attempt never leaves a phantom ticket or an orphaned channel.
    ticketsDb.remove(ticket.id);
    if (channel) channel.delete('Ticket creation failed').catch(() => {});
    throw error;
  }

  // "How would you like to pay?" - optional, and never allowed to block the ticket.
  await payments.sendPrompt(guild, channel, ticket, settings);

  await log(guild, 'ticket_created', {
    ticket,
    details: answers.length ? `${answers.length} form answer(s) submitted` : undefined,
  });
  return { ticket, channel };
}

/* ------------------------------------------------------------------- claim */

/** Claims the ticket, or releases it if the same staff member (or an admin) clicks again. */
async function toggleClaim({ guild, channel, ticket, member }) {
  if (ticket.status !== 'open') throw new UserError('Only open tickets can be claimed.');

  if (ticket.claimed_by) {
    if (ticket.claimed_by !== member.id && !isAdmin(member)) {
      throw new UserError(`This ticket is already claimed by <@${ticket.claimed_by}>.`);
    }
    const previous = ticket.claimed_by;
    const updated = ticketsDb.update(ticket.id, { claimed_by: null, claimed_at: null });
    await refreshControlMessage(guild, channel, updated);
    await channel
      .send({ embeds: [embeds.info(`↩️ <@${member.id}> released this ticket. It is available to claim again.`)] })
      .catch(() => {});
    await log(guild, 'ticket_unclaimed', {
      ticket: updated,
      staffId: member.id,
      details: previous !== member.id ? `Previously claimed by <@${previous}>` : undefined,
    });
    return { ticket: updated, claimed: false };
  }

  const updated = ticketsDb.update(ticket.id, { claimed_by: member.id, claimed_at: Date.now() });
  await refreshControlMessage(guild, channel, updated);
  await channel
    .send({
      embeds: [
        new EmbedBuilder()
          .setColor(config.colors.success)
          .setDescription(`🙋 **Ticket claimed** by <@${member.id}> — they will be assisting you from here.`),
      ],
    })
    .catch(() => {});
  await log(guild, 'ticket_claimed', { ticket: updated, staffId: member.id });
  return { ticket: updated, claimed: true };
}

/* ------------------------------------------------------------------- close */

/**
 * Generates a transcript, stores it and posts it to the transcript channel.
 * Never throws - a transcript failure must not block closing or deleting.
 */
async function archiveTranscript({ guild, channel, ticket, reason, staffId }) {
  try {
    const transcript = await transcripts.createTranscript({ guild, channel, ticket });
    const url = await transcripts.postToTranscriptChannel({ guild, ticket, transcript, reason });
    await log(guild, 'transcript_generated', {
      ticket,
      staffId,
      details: `${transcript.messageCount} message(s)${url ? ` • [View transcript](${url})` : ' • saved to database'}`,
    });
    return transcript;
  } catch (error) {
    logger.warn(`Transcript generation failed for ticket ${ticket.id}: ${error.message}`);
    return null;
  }
}

/**
 * Closes an open ticket: hides it from the customer, archives a transcript and
 * shows the Reopen / Delete controls.
 *
 * @param {object}  options
 * @param {string}  options.closedById  user id of whoever closed it (the bot's id for automatic closes)
 * @param {string} [options.reason]
 * @returns {Promise<object|null>} the updated ticket, or null if it was not open
 */
async function closeTicket({ guild, channel, ticket, closedById, reason = null }) {
  return withLock(ticket.id, async () => {
    const settings = getSettings(guild.id);
    const now = Date.now();
    const deleteMinutes = settings.auto.deleteAfterCloseMinutes;

    const changed = ticketsDb.transition(ticket.id, 'open', {
      status: 'closed',
      closed_at: now,
      closed_by: closedById,
      close_reason: reason,
      awaiting_vouch: 0,
      vouch_deadline: null,
      scheduled_close_at: null,
      scheduled_close_reason: null,
      scheduled_delete_at: deleteMinutes > 0 ? now + deleteMinutes * 60 * 1000 : null,
    });
    if (!changed) return null;
    const closed = ticketsDb.getById(ticket.id);

    // Remove the customer's (and any added members') access.
    const hidden = [closed.user_id, ...ticketsDb.listMembers(closed.id)];
    for (const userId of hidden) {
      await hideFrom(channel, userId).catch((error) =>
        logger.debug(`Could not hide ticket ${closed.id} from ${userId}: ${error.message}`),
      );
    }

    const transcript = await archiveTranscript({ guild, channel, ticket: closed, reason, staffId: closedById });

    const embed = new EmbedBuilder()
      .setColor(config.colors.danger)
      .setTitle('🔒 Ticket Closed')
      .setDescription(
        `This ticket was closed by <@${closedById}>.` +
          (reason ? `\n**Reason:** ${truncate(reason, 500)}` : '') +
          (closed.scheduled_delete_at
            ? `\n\n🗑️ This channel will be deleted ${timestamp(closed.scheduled_delete_at, 'R')}.`
            : '\n\nStaff can reopen or delete it using the buttons below.'),
      )
      .setFooter({ text: transcript ? 'A transcript has been saved' : 'No transcript could be saved' })
      .setTimestamp(new Date(now));

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('tkt:reopen').setLabel('Reopen').setEmoji('🔓').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('tkt:transcript').setLabel('Transcript').setEmoji('📄').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('tkt:delete').setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
    );

    await channel.send({ embeds: [embed], components: [row] }).catch(() => {});
    await refreshControlMessage(guild, channel, closed);
    await log(guild, 'ticket_closed', { ticket: closed, staffId: closedById, details: reason || undefined });

    // Optionally send the customer a copy.
    if (settings.behavior.dmTranscript && transcript && !transcript.tooLarge) {
      try {
        const user = await guild.client.users.fetch(closed.user_id);
        await user.send({
          embeds: [
            embeds.info(
              `Your ticket **#${ticketNumber(closed.number)}** in **${guild.name}** has been closed. ` +
                'A transcript is attached for your records.',
              '📄 Ticket Transcript',
            ),
          ],
          files: [transcripts.toAttachment(transcript)],
        });
      } catch (error) {
        logger.debug(`Could not DM transcript to ${closed.user_id}: ${error.message}`);
      }
    }

    return closed;
  });
}

/* ------------------------------------------------------------------ reopen */

async function reopenTicket({ guild, channel, ticket, member }) {
  return withLock(ticket.id, async () => {
    const settings = getSettings(guild.id);
    const changed = ticketsDb.transition(ticket.id, 'closed', {
      status: 'open',
      reopened_at: Date.now(),
      reopened_by: member.id,
      closed_at: null,
      closed_by: null,
      close_reason: null,
      scheduled_delete_at: null,
      scheduled_close_at: null,
      scheduled_close_reason: null,
    });
    if (!changed) throw new UserError('This ticket is not closed.');
    const reopened = ticketsDb.getById(ticket.id);

    const restore = [reopened.user_id, ...ticketsDb.listMembers(reopened.id)];
    const failed = [];
    for (const userId of restore) {
      try {
        await grantAccess(guild, channel, userId, settings);
      } catch (error) {
        failed.push(userId);
        logger.debug(`Could not restore access for ${userId}: ${error.message}`);
      }
    }

    await channel
      .send({
        content: `<@${reopened.user_id}>`,
        embeds: [
          new EmbedBuilder()
            .setColor(config.colors.success)
            .setTitle('🔓 Ticket Reopened')
            .setDescription(
              `This ticket was reopened by <@${member.id}>.` +
                (failed.length
                  ? `\n⚠️ I could not restore access for ${failed.map((id) => `<@${id}>`).join(', ')} (they may have left the server).`
                  : ''),
            )
            .setTimestamp(new Date()),
        ],
        allowedMentions: { users: [reopened.user_id] },
      })
      .catch(() => {});
    await refreshControlMessage(guild, channel, reopened);
    await log(guild, 'ticket_reopened', { ticket: reopened, staffId: member.id });
    return reopened;
  });
}

/* ------------------------------------------------------------------ delete */

/**
 * Saves a final transcript and deletes the ticket channel.
 * @param {object} options
 * @param {number} [options.delayMs] countdown shown in the channel before deletion (default 5 seconds)
 */
async function deleteTicket({ guild, channel, ticket, deletedById, delayMs = config.limits.deleteCountdownMs, reason = null }) {
  return withLock(ticket.id, async () => {
    const current = ticketsDb.getById(ticket.id);
    if (!current || current.status === 'deleted') return null;

    // If the bot restarts during the countdown, the scheduler finishes the job.
    ticketsDb.update(current.id, { scheduled_delete_at: Date.now() });

    // Always capture the latest state of the conversation before the channel disappears.
    const previousCount = current.transcript_message_count;
    try {
      const transcript = await transcripts.createTranscript({ guild, channel, ticket: current });
      const neverPosted = current.status === 'open' || previousCount == null;
      if (neverPosted || transcript.messageCount !== previousCount) {
        const url = await transcripts.postToTranscriptChannel({
          guild,
          ticket: current,
          transcript,
          reason: reason || 'Final transcript before deletion',
        });
        await log(guild, 'transcript_generated', {
          ticket: current,
          staffId: deletedById,
          details: `Final transcript • ${transcript.messageCount} message(s)${url ? ` • [View transcript](${url})` : ''}`,
        });
      }
    } catch (error) {
      logger.warn(`Final transcript failed for ticket ${current.id}: ${error.message}`);
    }

    if (delayMs > 0) {
      await channel
        .send({
          embeds: [
            embeds.warning(
              `This ticket will be deleted in **${Math.round(delayMs / 1000)} seconds**. A transcript has been saved.`,
              '🗑️ Deleting Ticket',
            ),
          ],
        })
        .catch(() => {});
      await sleep(delayMs);
    }

    ticketsDb.update(current.id, {
      status: 'deleted',
      deleted_at: Date.now(),
      deleted_by: deletedById,
      awaiting_vouch: 0,
      vouch_deadline: null,
      scheduled_close_at: null,
      scheduled_delete_at: null,
    });
    const deleted = ticketsDb.getById(current.id);

    try {
      await channel.delete(`Ticket #${ticketNumber(current.number)} deleted`);
    } catch (error) {
      if (getDiscordCode(error) !== 10003) {
        // Could not delete (e.g. missing permissions): restore the previous state and report it.
        ticketsDb.update(current.id, { status: current.status, deleted_at: null, deleted_by: null });
        throw error;
      }
    }

    await log(guild, 'ticket_deleted', { ticket: deleted, staffId: deletedById, details: reason || undefined });
    return deleted;
  });
}

/** Called when a ticket channel is deleted by hand in Discord. */
async function handleChannelDeleted(guild, channelId) {
  const ticket = ticketsDb.getByChannel(channelId);
  if (!ticket || ticket.status === 'deleted') return;
  ticketsDb.update(ticket.id, {
    status: 'deleted',
    deleted_at: Date.now(),
    awaiting_vouch: 0,
    vouch_deadline: null,
    scheduled_close_at: null,
    scheduled_delete_at: null,
  });
  await log(guild, 'ticket_deleted', {
    ticket: ticketsDb.getById(ticket.id),
    details: 'The channel was deleted manually in Discord (no final transcript could be captured).',
  });
}

/* ---------------------------------------------------------- order complete */

/**
 * Marks the order complete, thanks the customer and starts waiting for a vouch.
 */
async function completeOrder({ guild, channel, ticket, member }) {
  return withLock(ticket.id, async () => {
    const current = ticketsDb.getById(ticket.id);
    if (!current || current.status !== 'open') throw new UserError('Only open tickets can be marked as complete.');
    if (current.awaiting_vouch) throw new UserError('This order is already marked complete and is waiting for a vouch.');
    if (current.vouched_at) throw new UserError('This order is already complete and the customer has vouched.');

    const settings = getSettings(guild.id);
    const now = Date.now();
    const vouchChannelId = settings.channels.vouchChannelId;
    const hasVouchChannel = Boolean(vouchChannelId && guild.channels.cache.has(vouchChannelId));
    const timeoutHours = settings.auto.vouchTimeoutHours;

    const updated = ticketsDb.update(current.id, {
      completed_at: now,
      completed_by: member.id,
      awaiting_vouch: hasVouchChannel ? 1 : 0,
      vouch_deadline: hasVouchChannel && timeoutHours > 0 ? now + timeoutHours * 60 * 60 * 1000 : null,
      vouched_at: null,
      scheduled_close_at: null,
      scheduled_close_reason: null,
    });

    const context = buildContext({ guild, ticket: updated, settings, staffId: member.id });
    const embed = embeds.fromDesign(settings.order, {
      fallbackColor: config.colors.success,
      transform: (text) => fill(text, context),
    });
    if (hasVouchChannel) {
      embed.addFields({ name: '⭐ Leave a vouch', value: `<#${vouchChannelId}>`, inline: true });
      if (updated.vouch_deadline) {
        embed.addFields({
          name: '⏳ Ticket closes',
          value:
            settings.auto.vouchTimeoutAction === 'close'
              ? `After your vouch, or ${timestamp(updated.vouch_deadline, 'R')}`
              : 'After your vouch',
          inline: true,
        });
      }
    }
    embed.setTimestamp(new Date(now));

    const components = [];
    if (hasVouchChannel) {
      components.push(
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel('Go to vouch channel')
            .setEmoji('⭐')
            .setURL(`https://discord.com/channels/${guild.id}/${vouchChannelId}`),
        ),
      );
    }

    await channel.send({
      content: `<@${updated.user_id}>`,
      embeds: [embed],
      components,
      allowedMentions: { users: [updated.user_id] },
    });
    await refreshControlMessage(guild, channel, updated);
    await log(guild, 'order_completed', {
      ticket: updated,
      staffId: member.id,
      details: hasVouchChannel
        ? `Waiting for a vouch in <#${vouchChannelId}>${
            updated.vouch_deadline ? ` until ${timestamp(updated.vouch_deadline, 'f')}` : ' (no timeout)'
          }`
        : 'No vouch channel is configured - the ticket must be closed manually.',
    });

    return { ticket: updated, hasVouchChannel };
  });
}

/* ----------------------------------------------------------------- members */

async function addMember({ guild, channel, ticket, target, staff }) {
  if (ticket.status === 'deleted') throw new UserError('This ticket has been deleted.');
  if (target.user?.bot) throw new UserError('Bots cannot be added to tickets.');
  if (target.id === ticket.user_id) throw new UserError('That user is the ticket owner and already has access.');
  const settings = getSettings(guild.id);
  if (ticket.status === 'closed') {
    // Remember them; access is granted when the ticket is reopened.
    ticketsDb.addMember(ticket.id, target.id, staff.id);
  } else {
    await grantAccess(guild, channel, target.id, settings);
    ticketsDb.addMember(ticket.id, target.id, staff.id);
  }
  await log(guild, 'member_added', { ticket, staffId: staff.id, details: `Added <@${target.id}> (\`${target.id}\`)` });
}

async function removeMember({ guild, channel, ticket, targetId, staff }) {
  if (targetId === ticket.user_id) throw new UserError('The ticket owner cannot be removed. Close the ticket instead.');
  const wasMember = ticketsDb.removeMember(ticket.id, targetId);
  await channel.permissionOverwrites.delete(targetId, 'Removed from ticket').catch((error) => {
    if (getDiscordCode(error) !== 10009 && getDiscordCode(error) !== 10003) throw error;
  });
  if (!wasMember) throw new UserError('That user was not added to this ticket.');
  await log(guild, 'member_removed', { ticket, staffId: staff.id, details: `Removed <@${targetId}> (\`${targetId}\`)` });
}

/* ------------------------------------------------------------------ rename */

/**
 * Renames the ticket channel. Discord only allows 2 renames per channel every
 * 10 minutes, so if Discord makes us wait we report that instead of hanging.
 * @returns {Promise<{name: string, queued: boolean}>}
 */
async function renameTicket({ guild, channel, ticket, name, staff }) {
  const clean = sanitizeChannelName(name, '');
  if (!clean) throw new UserError('Please enter a name using letters, numbers or dashes.');
  if (clean === channel.name) throw new UserError('The ticket already has that name.');
  const before = channel.name;

  const rename = channel.setName(clean, `Renamed by ${staff.user?.username ?? staff.id}`);
  const outcome = await Promise.race([
    rename.then(() => 'done'),
    sleep(6000).then(() => 'waiting'),
  ]);
  // If Discord is rate-limiting, the rename completes in the background.
  if (outcome === 'waiting') rename.catch((error) => logger.debug(`Queued rename failed: ${error.message}`));

  await log(guild, 'ticket_renamed', { ticket, staffId: staff.id, details: `\`${before}\` → \`${clean}\`` });
  return { name: clean, queued: outcome === 'waiting' };
}

/* ---------------------------------------------------------- first response */

/** Records the first staff reply in a ticket (used for the response-time statistic). */
function recordFirstResponse(ticket, staffId) {
  if (ticket.first_response_at) return;
  ticketsDb.update(ticket.id, { first_response_at: Date.now(), first_response_by: staffId });
}

module.exports = {
  assertCanOpen,
  openTicket,
  toggleClaim,
  closeTicket,
  reopenTicket,
  deleteTicket,
  handleChannelDeleted,
  completeOrder,
  addMember,
  removeMember,
  renameTicket,
  recordFirstResponse,
  archiveTranscript,
  buildTicketEmbed,
  buildControlRows,
  refreshControlMessage,
  buildChannelName,
  staffRoleIdsFor,
  statusLine,
};
});

/* ============================= MODULE: src/services/transcriptService.js == */

__define('src/services/transcriptService.js', (module, exports, require) => {
/**
 * HTML transcripts.
 *
 * A transcript is a single self-contained .html file styled like Discord's
 * dark theme. Images are embedded directly into the file (within a size
 * budget) so they keep working after the ticket channel - and its
 * attachments - have been deleted.
 */

const { AttachmentBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const config = require('../config');
const transcriptsDb = require('../database/transcripts');
const ticketsDb = require('../database/tickets');
const { getSettings } = require('../database/settings');
const { ticketNumber, bytes } = require('../utils/format');
const { sanitizeChannelName, truncate } = require('../utils/validators');
const logger = require('../utils/logger');

/** Discord's default upload limit for bots is 10 MB; stay safely below it. */
const MAX_UPLOAD_BYTES = 9.5 * 1024 * 1024;
const TOKEN = String.fromCharCode(0);
const DISCORD_CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

/* ---------------------------------------------------------------- escaping */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
}

/* ---------------------------------------------------------------- markdown */

/**
 * Converts Discord-flavoured markdown to HTML.
 * The text is HTML-escaped FIRST, so nothing a user typed can become markup.
 */
function renderMarkdown(text, resolve) {
  if (!text) return '';
  const stash = [];
  const keep = (html) => {
    stash.push(html);
    return `${TOKEN}${stash.length - 1}${TOKEN}`;
  };

  let out = escapeHtml(text);

  // Code blocks and inline code are protected from all further formatting.
  out = out.replace(/```(?:[a-z0-9+#-]*\n)?([\s\S]*?)```/gi, (_, code) =>
    keep(`<pre class="codeblock">${code.replace(/^\n+|\n+$/g, '')}</pre>`),
  );
  out = out.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${code}</code>`));

  // Custom emoji, mentions and timestamps (already escaped, so < > are &lt; &gt;).
  out = out.replace(/&lt;(a?):([A-Za-z0-9_]{2,32}):(\d{17,20})&gt;/g, (_, animated, name, id) =>
    keep(
      `<img class="emoji" alt=":${name}:" title=":${name}:" ` +
        `src="https://cdn.discordapp.com/emojis/${id}.${animated ? 'gif' : 'png'}?size=48">`,
    ),
  );
  out = out.replace(/&lt;@!?(\d{17,20})&gt;/g, (_, id) =>
    keep(`<span class="mention">@${escapeHtml(resolve.user(id))}</span>`),
  );
  out = out.replace(/&lt;@&amp;(\d{17,20})&gt;/g, (_, id) =>
    keep(`<span class="mention">@${escapeHtml(resolve.role(id))}</span>`),
  );
  out = out.replace(/&lt;#(\d{17,20})&gt;/g, (_, id) =>
    keep(`<span class="mention">#${escapeHtml(resolve.channel(id))}</span>`),
  );
  out = out.replace(/&lt;t:(\d{1,13})(?::[a-zA-Z])?&gt;/g, (_, seconds) =>
    keep(`<span class="timestamp-inline">${escapeHtml(formatDate(Number(seconds) * 1000))}</span>`),
  );
  out = out.replace(/@(everyone|here)\b/g, (_, target) => keep(`<span class="mention">@${target}</span>`));

  // Markdown links, then bare links.
  out = out.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
    keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`),
  );
  out = out.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (url) =>
    keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`),
  );

  // Inline formatting.
  out = out
    .replace(/\*\*\*([\s\S]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([\s\S]+?)__/g, '<u>$1</u>')
    .replace(/~~([\s\S]+?)~~/g, '<s>$1</s>')
    .replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler">$1</span>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?])/g, '$1<em>$2</em>');

  // Block-level: headings and quotes, line by line.
  out = out
    .split('\n')
    .map((line) => {
      const heading = line.match(/^(#{1,3})\s+(.+)$/);
      if (heading) return `<div class="h${heading[1].length}">${heading[2]}</div>`;
      const quote = line.match(/^&gt;\s?(.*)$/);
      if (quote) return `<div class="quote">${quote[1] || '&nbsp;'}</div>`;
      return line;
    })
    .join('\n');

  out = out.replace(/\n/g, '<br>');
  // Block elements do not need the <br> that follows them.
  out = out.replace(/(<\/div>)<br>/g, '$1');

  // Restore protected fragments (repeat because fragments can be nested).
  const restore = new RegExp(`${TOKEN}(\\d+)${TOKEN}`, 'g');
  for (let pass = 0; pass < 4 && out.includes(TOKEN); pass += 1) {
    out = out.replace(restore, (_, index) => stash[Number(index)] ?? '');
  }
  return out;
}

/* ------------------------------------------------------------------ images */

function isImage(attachment) {
  const type = (attachment.contentType || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp)$/i.test(attachment.name || '');
}

/** Downloads an image and returns it as a data: URI, or null if it is too large / unavailable. */
async function toDataUri(url, contentType, budget) {
  if (typeof fetch !== 'function') return null;
  if (budget.remaining <= 0) return null;
  // Only ever download from Discord's own CDN.
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (!DISCORD_CDN_HOSTS.has(host)) return null;
  } catch {
    return null;
  }
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return null;
    const declared = Number(response.headers.get('content-length') || 0);
    const cap = Math.min(config.limits.transcriptInlineImageMax, budget.remaining);
    if (declared && declared > cap) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > cap) return null;
    budget.remaining -= buffer.length;
    const mime = (response.headers.get('content-type') || contentType || 'image/png').split(';')[0];
    if (!mime.startsWith('image/')) return null;
    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------- fetching */

async function fetchAllMessages(channel, cap = config.limits.maxTranscriptMessages) {
  const collected = [];
  let before;
  while (collected.length < cap) {
    const options = { limit: 100, cache: false };
    if (before) options.before = before;
    const batch = await channel.messages.fetch(options);
    if (!batch || batch.size === 0) break;
    const items = [...batch.values()];
    collected.push(...items);
    before = items.reduce((oldest, m) => (BigInt(m.id) < BigInt(oldest) ? m.id : oldest), items[0].id);
    if (batch.size < 100) break;
  }
  return collected.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

/* --------------------------------------------------------------- rendering */

function renderEmbed(embed, resolve) {
  const color = embed.hexColor || '#4f545c';
  const parts = [];
  if (embed.author?.name) parts.push(`<div class="embed-author">${escapeHtml(embed.author.name)}</div>`);
  if (embed.title) {
    const title = renderMarkdown(embed.title, resolve);
    parts.push(
      embed.url && /^https?:\/\//.test(embed.url)
        ? `<div class="embed-title"><a href="${escapeHtml(embed.url)}" target="_blank" rel="noopener noreferrer">${title}</a></div>`
        : `<div class="embed-title">${title}</div>`,
    );
  }
  if (embed.description) parts.push(`<div class="embed-description">${renderMarkdown(embed.description, resolve)}</div>`);
  if (embed.fields?.length) {
    const fields = embed.fields
      .map(
        (field) =>
          `<div class="embed-field${field.inline ? ' inline' : ''}">` +
          `<div class="embed-field-name">${renderMarkdown(field.name, resolve)}</div>` +
          `<div class="embed-field-value">${renderMarkdown(field.value, resolve)}</div></div>`,
      )
      .join('');
    parts.push(`<div class="embed-fields">${fields}</div>`);
  }
  if (embed.image?.url && /^https?:\/\//.test(embed.image.url)) {
    parts.push(`<img class="embed-image" loading="lazy" src="${escapeHtml(embed.image.url)}" alt="embed image">`);
  }
  if (embed.footer?.text) parts.push(`<div class="embed-footer">${escapeHtml(embed.footer.text)}</div>`);
  const thumbnail =
    embed.thumbnail?.url && /^https?:\/\//.test(embed.thumbnail.url)
      ? `<img class="embed-thumbnail" loading="lazy" src="${escapeHtml(embed.thumbnail.url)}" alt="thumbnail">`
      : '';
  if (parts.length === 0 && !thumbnail) return '';
  return (
    `<div class="embed" style="border-left-color:${escapeHtml(color)}">` +
    `<div class="embed-body">${parts.join('')}</div>${thumbnail}</div>`
  );
}

async function renderAttachment(attachment, budget, inlineImages) {
  const name = escapeHtml(attachment.name || 'file');
  const url = escapeHtml(attachment.url || '#');
  const size = attachment.size ? ` (${bytes(attachment.size)})` : '';
  if (isImage(attachment)) {
    let source = url;
    let note = '';
    if (inlineImages) {
      const dataUri = await toDataUri(attachment.url, attachment.contentType, budget);
      if (dataUri) source = dataUri;
      else note = ' <span class="muted">(linked - may expire)</span>';
    }
    return (
      `<div class="attachment"><a href="${url}" target="_blank" rel="noopener noreferrer">` +
      `<img class="attachment-image" loading="lazy" src="${source}" alt="${name}"></a>` +
      `<div class="attachment-caption">🖼️ ${name}${size}${note}</div></div>`
    );
  }
  return (
    `<div class="attachment file">📎 <a href="${url}" target="_blank" rel="noopener noreferrer">${name}</a>` +
    `<span class="muted">${size}</span></div>`
  );
}

function authorInfo(message) {
  const author = message.author || {};
  const name = message.member?.displayName || author.globalName || author.username || 'Unknown User';
  let avatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
  try {
    if (typeof author.displayAvatarURL === 'function') avatar = author.displayAvatarURL({ extension: 'png', size: 64 });
  } catch {
    /* keep default avatar */
  }
  return { id: author.id || '0', name, username: author.username || name, avatar, bot: Boolean(author.bot) };
}

const STYLES = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#313338;color:#dbdee1;font-family:"gg sans","Noto Sans","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:16px;line-height:1.375}
a{color:#00a8fc;text-decoration:none}a:hover{text-decoration:underline}
.header{background:#2b2d31;border-bottom:1px solid #1e1f22;padding:28px 24px}
.header-inner,.messages,.answers{max-width:980px;margin:0 auto}
.header h1{margin:0 0 4px;font-size:24px;color:#f2f3f5}
.header .sub{color:#b5bac1;font-size:14px}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin-top:20px}
.meta div{background:#1e1f22;border-radius:8px;padding:10px 12px}
.meta span{display:block;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#949ba4;margin-bottom:2px}
.answers{padding:20px 24px 0}
.answers h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#949ba4;margin:0 0 10px}
.answer{background:#2b2d31;border-left:4px solid #5865f2;border-radius:4px;padding:10px 14px;margin-bottom:8px}
.answer .q{font-weight:600;color:#f2f3f5;margin-bottom:2px}
.messages{padding:16px 24px 48px}
.day{display:flex;align-items:center;margin:22px 0 10px;color:#949ba4;font-size:12px;font-weight:600}
.day::before,.day::after{content:"";flex:1;height:1px;background:#3f4147}
.day span{padding:0 10px}
.msg{display:flex;gap:16px;padding:4px 8px;margin-top:14px;border-radius:4px}
.msg.cont{margin-top:0}
.msg:hover{background:#2e3035}
.avatar{width:40px;height:40px;border-radius:50%;flex:0 0 40px;margin-top:2px;background:#1e1f22}
.gutter{width:40px;flex:0 0 40px}
.content{min-width:0;flex:1}
.author{font-weight:600;color:#f2f3f5}
.tag{background:#5865f2;color:#fff;font-size:10px;font-weight:700;border-radius:3px;padding:1px 5px;margin-left:6px;vertical-align:middle}
.time{color:#949ba4;font-size:12px;margin-left:8px}
.text{white-space:normal;word-wrap:break-word;overflow-wrap:anywhere}
.reply{color:#b5bac1;font-size:13px;margin-bottom:2px}
.system{color:#949ba4;font-style:italic}
.edited{color:#949ba4;font-size:11px;margin-left:4px}
.mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px;font-weight:500}
.timestamp-inline{background:#3f4147;border-radius:3px;padding:0 3px}
.spoiler{background:#1e1f22;border-radius:3px;padding:0 3px}
.quote{border-left:4px solid #4e5058;padding-left:10px;margin:2px 0}
.h1{font-size:24px;font-weight:700;color:#f2f3f5;margin:8px 0 4px}
.h2{font-size:20px;font-weight:700;color:#f2f3f5;margin:8px 0 4px}
.h3{font-size:16px;font-weight:700;color:#f2f3f5;margin:8px 0 4px}
code{background:#1e1f22;border-radius:3px;padding:2px 4px;font-family:Consolas,"Andale Mono","Courier New",monospace;font-size:14px}
.codeblock{background:#1e1f22;border:1px solid #1a1b1e;border-radius:4px;padding:8px 10px;margin:4px 0;overflow-x:auto;font-family:Consolas,"Andale Mono","Courier New",monospace;font-size:14px;white-space:pre-wrap}
.emoji{width:22px;height:22px;vertical-align:-5px}
.embed{display:flex;justify-content:space-between;gap:16px;background:#2b2d31;border-left:4px solid #4f545c;border-radius:4px;padding:10px 14px;margin-top:6px;max-width:560px}
.embed-body{min-width:0;flex:1}
.embed-author{font-size:13px;font-weight:600;color:#f2f3f5;margin-bottom:4px}
.embed-title{font-weight:700;color:#f2f3f5;margin-bottom:4px}
.embed-description{font-size:14px}
.embed-fields{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:8px}
.embed-field{flex:1 1 100%;font-size:14px}.embed-field.inline{flex:1 1 30%}
.embed-field-name{font-weight:700;color:#f2f3f5;font-size:13px}
.embed-image{max-width:100%;border-radius:4px;margin-top:10px}
.embed-thumbnail{width:80px;height:80px;object-fit:cover;border-radius:4px;flex:0 0 80px}
.embed-footer{color:#b5bac1;font-size:12px;margin-top:8px}
.attachment{margin-top:6px}
.attachment-image{max-width:min(520px,100%);max-height:420px;border-radius:8px;display:block}
.attachment-caption{font-size:12px;color:#949ba4;margin-top:2px}
.attachment.file{background:#2b2d31;border:1px solid #1e1f22;border-radius:8px;padding:10px 12px;display:inline-block}
.muted{color:#949ba4;font-size:12px;margin-left:4px}
.footer{text-align:center;color:#949ba4;font-size:12px;padding:0 24px 40px}
@media (max-width:600px){.msg{gap:10px}.header,.messages{padding-left:14px;padding-right:14px}}
`;

/**
 * Renders the transcript HTML.
 * @returns {Promise<{html: string, messageCount: number, attachmentCount: number}>}
 */
async function renderTranscript({ guild, channel, ticket, messages, inlineImages = true }) {
  const budget = { remaining: config.limits.transcriptInlineImageBudget };
  const names = new Map();
  for (const message of messages) {
    const info = authorInfo(message);
    names.set(info.id, info.name);
  }
  names.set(ticket.user_id, names.get(ticket.user_id) || ticket.username);

  const resolve = {
    user: (id) => names.get(id) || guild.members?.cache?.get(id)?.displayName || `user-${id}`,
    role: (id) => guild.roles?.cache?.get(id)?.name || 'role',
    channel: (id) => guild.channels?.cache?.get(id)?.name || 'channel',
  };
  const byId = new Map(messages.map((message) => [message.id, message]));

  const rows = [];
  let previous = null;
  let lastDay = '';
  let attachmentCount = 0;

  for (const message of messages) {
    const info = authorInfo(message);
    const day = new Date(message.createdTimestamp).toLocaleDateString('en-US', {
      year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
    });
    if (day !== lastDay) {
      rows.push(`<div class="day"><span>${escapeHtml(day)}</span></div>`);
      lastDay = day;
      previous = null;
    }

    const body = [];
    const referenceId = message.reference?.messageId;
    if (referenceId) {
      const target = byId.get(referenceId);
      const snippet = target ? truncate((target.content || '').replace(/\s+/g, ' '), 90) : 'a message';
      const who = target ? authorInfo(target).name : 'unknown';
      body.push(`<div class="reply">↪ replying to <strong>${escapeHtml(who)}</strong>: ${escapeHtml(snippet)}</div>`);
    }

    if (message.content) {
      const edited = message.editedTimestamp ? '<span class="edited">(edited)</span>' : '';
      body.push(`<div class="text">${renderMarkdown(message.content, resolve)}${edited}</div>`);
    }
    for (const embed of message.embeds || []) body.push(renderEmbed(embed, resolve));

    const attachments = message.attachments ? [...message.attachments.values()] : [];
    for (const attachment of attachments) {
      attachmentCount += 1;
      body.push(await renderAttachment(attachment, budget, inlineImages));
    }
    if (message.stickers?.size) {
      for (const sticker of message.stickers.values()) {
        body.push(`<div class="system">Sticker: ${escapeHtml(sticker.name)}</div>`);
      }
    }
    if (body.filter(Boolean).length === 0) {
      body.push(`<div class="system">${message.system ? 'System message' : 'Message with no text content'}</div>`);
    }

    const time = new Date(message.createdTimestamp).toLocaleTimeString('en-US', {
      hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
    });
    const grouped =
      previous &&
      !referenceId &&
      previous.authorId === info.id &&
      message.createdTimestamp - previous.timestamp < 5 * 60 * 1000;

    if (grouped) {
      rows.push(`<div class="msg cont"><div class="gutter"></div><div class="content">${body.join('')}</div></div>`);
    } else {
      rows.push(
        `<div class="msg"><img class="avatar" loading="lazy" src="${escapeHtml(info.avatar)}" alt="">` +
          `<div class="content"><div><span class="author">${escapeHtml(info.name)}</span>` +
          `${info.bot ? '<span class="tag">APP</span>' : ''}` +
          `<span class="time">${escapeHtml(time)} UTC</span></div>${body.join('')}</div></div>`,
      );
    }
    previous = { authorId: info.id, timestamp: message.createdTimestamp };
  }

  const answers = (ticket.answers || [])
    .map(
      (entry) =>
        `<div class="answer"><div class="q">${escapeHtml(entry.question)}</div>` +
        `<div>${escapeHtml(entry.answer || 'No answer').replace(/\n/g, '<br>')}</div></div>`,
    )
    .join('');

  const title = `Ticket #${ticketNumber(ticket.number)} — ${ticket.category_name}`;
  const meta = [
    ['Server', guild.name],
    ['Channel', `#${channel.name}`],
    ['Customer', `${ticket.username} (${ticket.user_id})`],
    ['Category', ticket.category_name],
    ['Opened', formatDate(ticket.created_at)],
    ['Closed', ticket.closed_at ? formatDate(ticket.closed_at) : 'Still open'],
    ['Claimed by', ticket.claimed_by ? resolve.user(ticket.claimed_by) : 'Unclaimed'],
    ['Order', ticket.completed_at ? `Completed ${formatDate(ticket.completed_at)}` : 'Not marked complete'],
    ['Vouch', ticket.vouched_at ? `Received ${formatDate(ticket.vouched_at)}` : 'None recorded'],
    ['Messages', String(messages.length)],
  ]
    .map(([label, value]) => `<div><span>${escapeHtml(label)}</span>${escapeHtml(value)}</div>`)
    .join('');

  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLES}</style></head><body>` +
    `<div class="header"><div class="header-inner"><h1>${escapeHtml(title)}</h1>` +
    `<div class="sub">${escapeHtml(guild.name)} • Transcript generated ${escapeHtml(formatDate(Date.now()))}</div>` +
    `<div class="meta">${meta}</div></div></div>` +
    (answers ? `<div class="answers"><h2>Ticket form answers</h2>${answers}</div>` : '') +
    `<div class="messages">${rows.join('\n') || '<div class="system">This ticket has no messages.</div>'}</div>` +
    `<div class="footer">End of transcript • ${messages.length} message${messages.length === 1 ? '' : 's'}` +
    `${attachmentCount ? ` • ${attachmentCount} attachment${attachmentCount === 1 ? '' : 's'}` : ''}</div>` +
    `</body></html>`;

  return { html, messageCount: messages.length, attachmentCount };
}

function transcriptFileName(ticket) {
  return `transcript-${ticketNumber(ticket.number)}-${sanitizeChannelName(ticket.username, 'user')}.html`;
}

/**
 * Generates a transcript for a ticket channel and saves it to the database.
 * @returns {Promise<{id:number, buffer:Buffer, fileName:string, messageCount:number, attachmentCount:number, tooLarge:boolean}>}
 */
async function createTranscript({ guild, channel, ticket }) {
  const messages = await fetchAllMessages(channel);
  let rendered = await renderTranscript({ guild, channel, ticket, messages, inlineImages: true });
  let buffer = Buffer.from(rendered.html, 'utf8');
  if (buffer.length > MAX_UPLOAD_BYTES) {
    // Too big with embedded images - fall back to linked images.
    rendered = await renderTranscript({ guild, channel, ticket, messages, inlineImages: false });
    buffer = Buffer.from(rendered.html, 'utf8');
  }
  const id = transcriptsDb.save({
    ticketId: ticket.id,
    guildId: guild.id,
    html: rendered.html,
    messageCount: rendered.messageCount,
  });
  ticketsDb.update(ticket.id, { transcript_message_count: rendered.messageCount });
  return {
    id,
    buffer,
    fileName: transcriptFileName(ticket),
    messageCount: rendered.messageCount,
    attachmentCount: rendered.attachmentCount,
    tooLarge: buffer.length > MAX_UPLOAD_BYTES,
  };
}

function toAttachment(transcript) {
  return new AttachmentBuilder(transcript.buffer, { name: transcript.fileName });
}

/** Returns the saved transcript for a ticket as an attachment, or null if none exists. */
function getSavedTranscript(ticket) {
  const row = transcriptsDb.getLatest(ticket.id);
  if (!row) return null;
  const buffer = Buffer.from(row.html, 'utf8');
  return {
    id: row.id,
    buffer,
    fileName: transcriptFileName(ticket),
    messageCount: row.message_count,
    createdAt: row.created_at,
    messageUrl: row.message_url,
    tooLarge: buffer.length > MAX_UPLOAD_BYTES,
  };
}

/**
 * Posts a transcript to the configured transcript channel.
 * @returns {Promise<string|null>} URL of the posted message, or null if nothing was posted.
 */
async function postToTranscriptChannel({ guild, ticket, transcript, reason }) {
  const settings = getSettings(guild.id);
  const channelId = settings.channels.transcriptChannelId;
  if (!channelId) return null;
  const channel = guild.channels.cache.get(channelId);
  if (!channel || typeof channel.send !== 'function') return null;

  const me = guild.members.me;
  if (me && typeof channel.permissionsFor === 'function') {
    const permissions = channel.permissionsFor(me);
    if (
      !permissions ||
      !permissions.has(PermissionFlagsBits.ViewChannel) ||
      !permissions.has(PermissionFlagsBits.SendMessages) ||
      !permissions.has(PermissionFlagsBits.AttachFiles)
    ) {
      logger.warn(`Missing permissions to post transcripts in channel ${channelId} (guild ${guild.id}).`);
      return null;
    }
  }

  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle(`📄 Transcript • Ticket #${ticketNumber(ticket.number)}`)
    .addFields(
      { name: 'Customer', value: `<@${ticket.user_id}>\n${truncate(ticket.username, 60)}\n\`${ticket.user_id}\``, inline: true },
      { name: 'Category', value: truncate(ticket.category_name, 100), inline: true },
      { name: 'Messages', value: String(transcript.messageCount), inline: true },
      { name: 'Claimed by', value: ticket.claimed_by ? `<@${ticket.claimed_by}>` : 'Unclaimed', inline: true },
      { name: 'Closed by', value: ticket.closed_by ? `<@${ticket.closed_by}>` : '—', inline: true },
      { name: 'Reason', value: truncate(reason || ticket.close_reason || '—', 200), inline: true },
    )
    .setFooter({ text: 'Download the file and open it in a browser to read the transcript' })
    .setTimestamp(new Date());

  try {
    const payload = { embeds: [embed], allowedMentions: { parse: [] } };
    if (transcript.tooLarge) {
      embed.setDescription(
        '⚠️ This transcript is too large to upload to Discord. It is saved in the bot database - ' +
          'contact the bot owner to export it.',
      );
    } else {
      payload.files = [toAttachment(transcript)];
    }
    const message = await channel.send(payload);
    if (message?.url) transcriptsDb.setMessageUrl(transcript.id, message.url);
    return message?.url ?? null;
  } catch (error) {
    logger.warn(`Could not post transcript for ticket ${ticket.id}: ${error.message}`);
    return null;
  }
}

module.exports = {
  escapeHtml,
  renderMarkdown,
  renderTranscript,
  fetchAllMessages,
  createTranscript,
  getSavedTranscript,
  postToTranscriptChannel,
  toAttachment,
  transcriptFileName,
  MAX_UPLOAD_BYTES,
};
});

/* ================================== MODULE: src/services/vouchService.js == */

__define('src/services/vouchService.js', (module, exports, require) => {
/**
 * Automatic vouch detection.
 *
 * After staff press "Order Complete", the ticket waits for its customer to
 * post in the configured vouch channel. When they do, exactly one of their
 * waiting tickets is confirmed and scheduled to close.
 *
 * Safety properties:
 *  - Only messages in the configured vouch channel are considered.
 *  - Only the customer who opened the ticket can trigger it; bots, webhooks
 *    and other members are ignored.
 *  - Only tickets that were marked complete and are still open qualify.
 *  - One vouch message closes at most one ticket (enforced inside a database
 *    transaction and by a UNIQUE index on the vouch message id).
 *
 * A detected vouch also earns the customer the buyer role, when one is set.
 */

const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const ticketsDb = require('../database/tickets');
const { getSettings } = require('../database/settings');
const { buildContext, fill } = require('../utils/placeholders');
const { truncate } = require('../utils/validators');
const { timestamp } = require('../utils/format');
const logger = require('../utils/logger');
const { log } = require('./logService');
const ticketService = require('./ticketService');
const roleService = require('./roleService');

/** Decides whether a message counts as a vouch. Pure function - easy to test. */
function isVouchCandidate(message, settings) {
  if (!message || !message.guildId) return false;
  const vouchChannelId = settings.channels.vouchChannelId;
  if (!vouchChannelId || message.channelId !== vouchChannelId) return false;
  if (!message.author || message.author.bot || message.webhookId || message.system) return false;
  const minLength = settings.auto.vouchMinLength || 0;
  if (minLength > 0) {
    const hasAttachment = Boolean(message.attachments && message.attachments.size > 0);
    const length = (message.content || '').trim().length;
    // A screenshot counts as a vouch even without text.
    if (length < minLength && !hasAttachment) return false;
  }
  return true;
}

/**
 * Handles a message that may be a vouch.
 * @returns {Promise<object|null>} the ticket that was vouched for, or null
 */
async function handleMessage(message) {
  const guild = message.guild;
  if (!guild) return null;
  const settings = getSettings(guild.id);
  if (!isVouchCandidate(message, settings)) return null;

  const ticket = ticketsDb.claimVouch({
    guildId: guild.id,
    userId: message.author.id,
    messageId: message.id,
  });
  if (!ticket) return null;

  const delaySeconds = Math.max(0, settings.auto.vouchCloseDelaySeconds || 0);
  const closeAt = Date.now() + delaySeconds * 1000;
  const scheduled = ticketsDb.update(ticket.id, {
    scheduled_close_at: closeAt,
    scheduled_close_reason: 'Vouch received',
  });

  if (settings.behavior.reactToVouch && typeof message.react === 'function') {
    message.react('✅').catch(() => {});
  }

  await log(guild, 'vouch_detected', {
    ticket: scheduled,
    details:
      `[Jump to vouch](${message.url})` +
      (message.content ? `\n> ${truncate(message.content.replace(/\n/g, ' '), 300)}` : ''),
  });

  // The customer has vouched for a completed order: they are now a buyer.
  const buyer = await roleService.giveBuyerRole(guild, scheduled, message.member || null);

  const channel = scheduled.channel_id ? guild.channels.cache.get(scheduled.channel_id) : null;
  if (!channel) {
    logger.debug(`Vouch detected for ticket ${scheduled.id} but its channel is gone.`);
    return scheduled;
  }

  const context = buildContext({ guild, ticket: scheduled, settings });
  const embed = new EmbedBuilder()
    .setColor(config.colors.success)
    .setTitle('⭐ Vouch Received')
    .setDescription(
      `${fill(settings.vouch.confirmMessage, context)}\n\n` +
        (buyer?.ok && !buyer.already ? `🏷️ You have been given the <@&${buyer.roleId}> role.\n\n` : '') +
        (delaySeconds > 0
          ? `🔒 This ticket will close automatically ${timestamp(closeAt, 'R')}.`
          : '🔒 This ticket is now being closed.'),
    )
    .setTimestamp(new Date());

  await channel
    .send({ content: `<@${scheduled.user_id}>`, embeds: [embed], allowedMentions: { users: [scheduled.user_id] } })
    .catch((error) => logger.debug(`Could not send vouch confirmation: ${error.message}`));
  await ticketService.refreshControlMessage(guild, channel, scheduled);

  const closeNow = async () => {
    // Skip if staff already closed (or closed and reopened) the ticket in the meantime.
    const fresh = ticketsDb.getById(scheduled.id);
    if (!fresh || fresh.status !== 'open' || !fresh.scheduled_close_at) return null;
    return ticketService
      .closeTicket({ guild, channel, ticket: scheduled, closedById: guild.client.user.id, reason: 'Vouch received' })
      .catch((error) => {
        if (!error?.isUserError) logger.warn(`Could not close ticket ${scheduled.id} after vouch: ${error.message}`);
      });
  };

  if (delaySeconds === 0) {
    await closeNow();
  } else if (delaySeconds <= 300) {
    // Close on time while the bot stays up; the scheduler is the safety net across restarts.
    setTimeout(closeNow, delaySeconds * 1000).unref();
  }
  return scheduled;
}

module.exports = { handleMessage, isVouchCandidate };
});

/* =================================== MODULE: src/events/messageCreate.js == */

__define('src/events/messageCreate.js', (module, exports, require) => {
const ticketsDb = require('../database/tickets');
const { getSettings } = require('../database/settings');
const { isStaff } = require('../utils/permissions');
const logger = require('../utils/logger');
const vouchService = require('../services/vouchService');
const ticketService = require('../services/ticketService');

/**
 * Watches messages for two things:
 *  1. a customer's vouch in the vouch channel, and
 *  2. the first staff reply inside a ticket (for the response-time statistic).
 */
async function onMessageCreate(message) {
  try {
    if (!message.guild || !message.author || message.author.bot || message.webhookId) return;
    const settings = getSettings(message.guild.id);

    if (settings.channels.vouchChannelId && message.channelId === settings.channels.vouchChannelId) {
      await vouchService.handleMessage(message);
      return;
    }

    const ticket = ticketsDb.getByChannel(message.channelId);
    if (!ticket || ticket.status !== 'open' || ticket.first_response_at) return;
    if (message.author.id === ticket.user_id) return;
    if (message.member && isStaff(message.member, settings, ticket)) {
      ticketService.recordFirstResponse(ticket, message.author.id);
    }
  } catch (error) {
    logger.error('Error while handling a message:', error && error.stack ? error.stack : error);
  }
}

module.exports = { onMessageCreate };
});

/* ================================= MODULE: src/interactions/dashboard.js == */

__define('src/interactions/dashboard.js', (module, exports, require) => {
/**
 * The in-Discord settings dashboard (/ticket settings).
 * A single ephemeral message that administrators navigate with a dropdown,
 * channel / role pickers, toggle buttons and modals.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
} = require('discord.js');
const config = require('../config');
const categoriesDb = require('../database/categories');
const panelsDb = require('../database/panels');
const { getSettings, setSetting } = require('../database/settings');
const { CUSTOMER_PERMISSION_CHOICES } = require('../database/defaults');
const embeds = require('../utils/embeds');
const { isAdmin } = require('../utils/permissions');
const { UserError } = require('../utils/errors');
const { respond } = require('../utils/respond');
const { truncate } = require('../utils/validators');
const { refreshPanelsSoon } = require('../services/panelService');
const { logSoon } = require('../services/logService');
const payments = require('../services/paymentService');
const roleService = require('../services/roleService');
const { SECTIONS, buildModal, applyModal } = require('./settingsSchema');

const CHANNEL_PICKERS = [
  {
    path: 'channels.ticketParentId',
    placeholder: '📁 Ticket category — where ticket channels are created',
    types: [ChannelType.GuildCategory],
    name: 'Ticket category',
  },
  {
    path: 'channels.logChannelId',
    placeholder: '📋 Log channel — ticket and staff activity',
    types: [ChannelType.GuildText],
    name: 'Log channel',
  },
  {
    path: 'channels.transcriptChannelId',
    placeholder: '📄 Transcript channel — saved conversations',
    types: [ChannelType.GuildText],
    name: 'Transcript channel',
  },
  {
    path: 'channels.vouchChannelId',
    placeholder: '⭐ Vouch channel — watched after Order Complete',
    types: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    name: 'Vouch channel',
  },
];

/** On / off switches. `view` is the dashboard page each one lives on. */
const TOGGLES = {
  customerCanClose: { label: 'Customers can close', path: 'behavior.customerCanClose', view: 'permissions' },
  pingStaff: { label: 'Ping staff on open', path: 'behavior.pingStaff', view: 'permissions' },
  dmTranscript: { label: 'DM transcript to customer', path: 'behavior.dmTranscript', view: 'permissions' },
  reactToVouch: { label: 'React ✅ to vouches', path: 'behavior.reactToVouch', view: 'permissions' },
  paymentEnabled: { label: 'Ask how they want to pay', path: 'payment.enabled', view: 'payments' },
  paypalEnabled: { label: (s) => `${s.payment.paypal.label} button`, path: 'payment.paypal.enabled', view: 'payments' },
  cashappEnabled: { label: (s) => `${s.payment.cashapp.label} button`, path: 'payment.cashapp.enabled', view: 'payments' },
};

/** A toggle's name. The payment buttons are named after whatever the server called them. */
const toggleLabel = (toggle, settings) => (typeof toggle.label === 'function' ? toggle.label(settings) : toggle.label);

/** Role pickers on the "Automatic roles" page. */
const ROLE_PICKERS = [
  {
    path: 'roles.memberRoleId',
    name: 'Member role',
    placeholder: '👋 Member role — given to everyone who joins',
    explain: 'given to everyone who joins the server',
  },
  {
    path: 'roles.buyerRoleId',
    name: 'Buyer role',
    placeholder: '🛒 Buyer role — given when a vouch is detected',
    explain: 'given to a customer when their vouch is detected',
  },
];

const VIEWS = {
  payments: { emoji: '🔀', label: 'Payment on / off', description: 'Turn the payment question or a single method on or off' },
  roles: { emoji: '🏷️', label: 'Automatic roles', description: 'Member role on join, buyer role after a vouch' },
  channels: { emoji: '📁', label: 'Channels', description: 'Ticket category, logs, transcripts and vouch channel' },
  staff: { emoji: '👥', label: 'Staff & webhook roles', description: 'Who can manage tickets and webhooks' },
  permissions: { emoji: '🔒', label: 'Permissions & behavior', description: 'Customer permissions and toggles' },
  categories: { emoji: '🗂️', label: 'Ticket categories', description: 'View categories and their questions' },
};

const readPath = (settings, dottedPath) => dottedPath.split('.').reduce((acc, key) => acc[key], settings);

const mention = {
  channel: (id) => (id ? `<#${id}>` : '`Not set`'),
  role: (id) => (id ? `<@&${id}>` : '`Not set`'),
  roles: (ids) => (ids && ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : '`None`'),
  flag: (value) => (value ? '✅ On' : '❌ Off'),
};

function backRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('dash:home').setLabel('Back to dashboard').setEmoji('◀️').setStyle(ButtonStyle.Secondary),
  );
}

/* -------------------------------------------------------------------- home */

function buildOverviewEmbed(guild) {
  const settings = getSettings(guild.id);
  const categories = categoriesDb.list(guild.id);
  const panels = panelsDb.list(guild.id);
  const { channels, auto, limits, behavior, panel, payment, roles } = settings;
  const paymentLines = payments.METHOD_KEYS.map((key) => {
    const method = payment[key];
    const state = !method.enabled ? 'Off' : method.details ? 'Details set' : '⚠️ No details yet';
    return `**${truncate(method.label, 30)}:** ${state}`;
  });

  const check = (ok) => (ok ? '✅' : '⚠️');
  const checklist = [
    `${check(settings.staffRoleIds.length > 0)} **Staff roles:** ${mention.roles(settings.staffRoleIds)}`,
    `${check(Boolean(channels.ticketParentId))} **Ticket category:** ${mention.channel(channels.ticketParentId)}`,
    `${check(Boolean(channels.logChannelId))} **Log channel:** ${mention.channel(channels.logChannelId)}`,
    `${check(Boolean(channels.transcriptChannelId))} **Transcript channel:** ${mention.channel(channels.transcriptChannelId)}`,
    `${check(Boolean(channels.vouchChannelId))} **Vouch channel:** ${mention.channel(channels.vouchChannelId)}`,
    `${check(panels.length > 0)} **Panels posted:** ${panels.length}`,
  ].join('\n');

  const layout = { button: 'Single button', buttons: 'One button per category', dropdown: 'Dropdown menu' }[panel.mode];

  return new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('⚙️ Ticket Settings')
    .setDescription('Pick a section from the menu below to customize it. Changes are saved instantly and survive restarts.')
    .addFields(
      { name: 'Setup checklist', value: checklist },
      {
        name: '🎨 Panel',
        value:
          `**Title:** ${truncate(panel.title, 60)}\n**Color:** \`${panel.color}\`\n**Layout:** ${layout}\n` +
          `**Button:** ${panel.buttonEmoji ? `${panel.buttonEmoji} ` : ''}${truncate(panel.buttonLabel, 40)}`,
        inline: true,
      },
      {
        name: '⏱️ Vouch & auto-close',
        value:
          `**Vouch timeout:** ${auto.vouchTimeoutHours > 0 ? `${auto.vouchTimeoutHours}h → ${auto.vouchTimeoutAction}` : 'None'}\n` +
          `**Close after vouch:** ${auto.vouchCloseDelaySeconds}s\n` +
          `**Auto-delete closed:** ${auto.deleteAfterCloseMinutes > 0 ? `${auto.deleteAfterCloseMinutes} min` : 'Off'}\n` +
          `**Min. vouch length:** ${auto.vouchMinLength || 'Any'}`,
        inline: true,
      },
      {
        name: '🚦 Limits & behavior',
        value:
          `**Open tickets per user:** ${limits.maxOpenPerUser || 'Unlimited'}\n` +
          `**Cooldown:** ${limits.createCooldownSeconds}s\n` +
          `**Channel names:** \`${truncate(settings.naming, 40)}\`\n` +
          `**Customers can close:** ${behavior.customerCanClose ? 'Yes' : 'No'}`,
        inline: true,
      },
      {
        name: '💳 Payments',
        value: `**Ask in new tickets:** ${payment.enabled ? 'Yes' : 'No'}\n${paymentLines.join('\n')}`,
        inline: true,
      },
      {
        name: '🏷️ Automatic roles',
        value: `**New members:** ${mention.role(roles.memberRoleId)}\n**After a vouch:** ${mention.role(roles.buyerRoleId)}`,
        inline: true,
      },
      {
        name: `🗂️ Categories (${categories.length})`,
        value: categories.length
          ? truncate(categories.map((c) => `${c.emoji ? `${c.emoji} ` : ''}${c.name}`).join(' • '), 1024)
          : 'None yet — tickets open as general **Support** tickets. Add some with `/ticket category create`.',
      },
    )
    .setFooter({ text: 'Tip: posted panels update automatically when you change their settings' });
}

function buildHome(guild) {
  const options = [
    ...Object.entries(SECTIONS).map(([key, section]) => ({
      label: section.label,
      value: `modal:${key}`,
      description: section.description,
      emoji: section.emoji,
    })),
    ...Object.entries(VIEWS).map(([key, view]) => ({
      label: view.label,
      value: `view:${key}`,
      description: view.description,
      emoji: view.emoji,
    })),
  ];
  const menu = new StringSelectMenuBuilder()
    .setCustomId('dash:menu')
    .setPlaceholder('Choose what to customize…')
    .addOptions(options);
  return { embeds: [buildOverviewEmbed(guild)], components: [new ActionRowBuilder().addComponents(menu)] };
}

/* ------------------------------------------------------------------- views */

const togglesFor = (view) => Object.entries(TOGGLES).filter(([, toggle]) => toggle.view === view);

/** A row of green / grey on-off buttons for one dashboard page. */
function toggleRow(view, settings) {
  return new ActionRowBuilder().addComponents(
    togglesFor(view).map(([key, toggle]) =>
      new ButtonBuilder()
        .setCustomId(`dashb:${key}`)
        .setLabel(truncate(toggleLabel(toggle, settings), 80))
        .setStyle(readPath(settings, toggle.path) ? ButtonStyle.Success : ButtonStyle.Secondary),
    ),
  );
}

function buildChannelsView(guild) {
  const settings = getSettings(guild.id);
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('📁 Channels')
    .setDescription(
      'Use the pickers below. Clear a picker to unset that channel.\n\n' +
        CHANNEL_PICKERS.map((picker) => {
          const id = picker.path.split('.').reduce((acc, key) => acc[key], settings);
          return `**${picker.name}:** ${mention.channel(id)}`;
        }).join('\n'),
    );
  const rows = CHANNEL_PICKERS.map((picker) => {
    const id = picker.path.split('.').reduce((acc, key) => acc[key], settings);
    const menu = new ChannelSelectMenuBuilder()
      .setCustomId(`dashs:${picker.path}`)
      .setPlaceholder(truncate(picker.placeholder, 150))
      .setChannelTypes(picker.types)
      .setMinValues(0)
      .setMaxValues(1);
    if (id && guild.channels.cache.has(id)) menu.setDefaultChannels(id);
    return new ActionRowBuilder().addComponents(menu);
  });
  return { embeds: [embed], components: [...rows, backRow()] };
}

function buildStaffView(guild) {
  const settings = getSettings(guild.id);
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('👥 Staff & Webhook Roles')
    .setDescription(
      `**Ticket staff:** ${mention.roles(settings.staffRoleIds)}\n` +
        'Staff can see every ticket and use the claim, close, reopen, delete, add / remove member, rename and order complete buttons.\n\n' +
        `**Webhook managers:** ${mention.roles(settings.webhookRoleIds)}\n` +
        'These roles can use the `/webhook` commands. Administrators always can.\n\n' +
        '*A category can also have its own support role — see `/ticket category edit`.*',
    );
  const existing = (ids) => ids.filter((id) => guild.roles.cache.has(id)).slice(0, 15);

  const staffMenu = new RoleSelectMenuBuilder()
    .setCustomId('dashs:staffRoleIds')
    .setPlaceholder('👥 Select ticket staff roles')
    .setMinValues(0)
    .setMaxValues(15);
  const staffDefaults = existing(settings.staffRoleIds);
  if (staffDefaults.length) staffMenu.setDefaultRoles(staffDefaults);

  const webhookMenu = new RoleSelectMenuBuilder()
    .setCustomId('dashs:webhookRoleIds')
    .setPlaceholder('🪝 Select webhook manager roles')
    .setMinValues(0)
    .setMaxValues(15);
  const webhookDefaults = existing(settings.webhookRoleIds);
  if (webhookDefaults.length) webhookMenu.setDefaultRoles(webhookDefaults);

  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(staffMenu),
      new ActionRowBuilder().addComponents(webhookMenu),
      backRow(),
    ],
  };
}

function buildPermissionsView(guild) {
  const settings = getSettings(guild.id);
  const granted = new Set(settings.customerPermissions);
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('🔒 Permissions & Behavior')
    .setDescription(
      'Customers can always view their ticket, send messages and read its history. ' +
        'Choose the extra permissions they receive, and toggle the behaviors below.',
    )
    .addFields(
      {
        name: 'Extra customer permissions',
        value:
          CUSTOMER_PERMISSION_CHOICES.map((choice) => `${granted.has(choice.value) ? '✅' : '❌'} ${choice.label}`).join('\n'),
        inline: true,
      },
      {
        name: 'Behavior',
        value: togglesFor('permissions')
          .map(([, toggle]) => `${mention.flag(readPath(settings, toggle.path))} — ${toggleLabel(toggle, settings)}`)
          .join('\n'),
        inline: true,
      },
    )
    .setFooter({ text: 'Permission changes apply to tickets opened from now on' });

  const menu = new StringSelectMenuBuilder()
    .setCustomId('dashs:customerPermissions')
    .setPlaceholder('Select the extra permissions customers get')
    .setMinValues(0)
    .setMaxValues(CUSTOMER_PERMISSION_CHOICES.length)
    .addOptions(
      CUSTOMER_PERMISSION_CHOICES.map((choice) => ({
        label: choice.label,
        value: choice.value,
        description: choice.description,
        default: granted.has(choice.value),
      })),
    );

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(menu), toggleRow('permissions', settings), backRow()],
  };
}

/* ---------------------------------------------------------------- payments */

function buildPaymentsView(guild) {
  const settings = getSettings(guild.id);
  const { payment } = settings;
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('💳 Payments')
    .setDescription(
      'When a ticket opens, the customer is asked how they want to pay. ' +
        'They press a button and your details for that method are shown in the ticket.\n\n' +
        `**Ask in new tickets:** ${mention.flag(payment.enabled)}`,
    );
  for (const key of payments.METHOD_KEYS) {
    const method = payment[key];
    embed.addFields({
      name: truncate(`${method.emoji ? `${method.emoji} ` : ''}${method.label} — ${method.enabled ? 'button on' : 'button off'}`, 256),
      value: method.details
        ? truncate(method.details, 500)
        : '⚠️ No details yet. Customers who pick this are told that staff will send the details.',
    });
  }
  embed.addFields(
    { name: '💬 Question', value: truncate(payment.description || '`Not set`', 500) },
    { name: '📌 Note shown after they pick', value: truncate(payment.instructions || '`None`', 500) },
  );
  embed.setFooter({ text: 'Changes apply to tickets opened from now on' });

  const edit = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('dash:modal:payment_methods')
      .setLabel('Edit payment details')
      .setEmoji('✏️')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('dash:modal:payment_prompt')
      .setLabel('Edit the question')
      .setEmoji('💬')
      .setStyle(ButtonStyle.Primary),
  );
  return { embeds: [embed], components: [toggleRow('payments', settings), edit, backRow()] };
}

/* ------------------------------------------------------------------- roles */

function buildRolesView(guild) {
  const settings = getSettings(guild.id);
  const lines = [];
  const warnings = [];
  for (const picker of ROLE_PICKERS) {
    const id = readPath(settings, picker.path);
    lines.push(`**${picker.name}:** ${mention.role(id)} — ${picker.explain}.`);
    const problem = id ? roleService.roleProblem(guild, id) : null;
    if (problem) warnings.push(`⚠️ I cannot give out <@&${id}> yet: ${problem}.`);
  }
  if (settings.roles.memberRoleId && !roleService.canSeeJoins(guild.client)) {
    warnings.push(
      '⚠️ Discord is not telling me when people join. In the **Discord Developer Portal → your application → Bot**, ' +
        'turn on **Server Members Intent**, then restart the bot.',
    );
  }
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('🏷️ Automatic Roles')
    .setDescription(
      `${lines.join('\n')}\n\n` +
        (warnings.length ? `${warnings.join('\n')}\n\n` : '') +
        'Use the pickers below. Clear a picker to stop giving that role.\n' +
        '*My own role has to sit above these roles in Server Settings → Roles, and I need Manage Roles.*',
    );

  const rows = ROLE_PICKERS.map((picker) => {
    const id = readPath(settings, picker.path);
    const menu = new RoleSelectMenuBuilder()
      .setCustomId(`dashs:${picker.path}`)
      .setPlaceholder(truncate(picker.placeholder, 150))
      .setMinValues(0)
      .setMaxValues(1);
    if (id && guild.roles.cache.has(id)) menu.setDefaultRoles(id);
    return new ActionRowBuilder().addComponents(menu);
  });
  return { embeds: [embed], components: [...rows, backRow()] };
}

function describeCategory(category) {
  const lines = [];
  if (category.description) lines.push(truncate(category.description, 150));
  lines.push(`**Support role:** ${category.support_role_id ? `<@&${category.support_role_id}>` : 'All staff roles'}`);
  lines.push(`**Created in:** ${category.parent_id ? `<#${category.parent_id}>` : 'Default ticket category'}`);
  if (category.name_format) lines.push(`**Channel names:** \`${category.name_format}\``);
  lines.push(
    category.questions.length
      ? `**Questions:**\n${category.questions
          .map((q, index) => `\`${index + 1}.\` ${truncate(q.label, 60)}${q.required ? ' *(required)*' : ''}`)
          .join('\n')}`
      : '**Questions:** None',
  );
  return truncate(lines.join('\n'), 1024);
}

function buildCategoriesView(guild) {
  const categories = categoriesDb.list(guild.id);
  const embed = new EmbedBuilder().setColor(config.colors.brand).setTitle(`🗂️ Ticket Categories (${categories.length})`);
  if (categories.length === 0) {
    embed.setDescription(
      'No categories yet. Without categories, every ticket opens as a general **Support** ticket.\n\n' +
        '**Create one:** `/ticket category create`\n**Add form questions:** `/ticket question add`',
    );
  } else {
    embed.setDescription(
      'Manage with `/ticket category create | edit | delete` and `/ticket question add | remove`.',
    );
    for (const category of categories.slice(0, 25)) {
      embed.addFields({
        name: truncate(`${category.emoji ? `${category.emoji} ` : ''}${category.name}`, 256),
        value: describeCategory(category),
        inline: categories.length > 1,
      });
    }
  }
  return { embeds: [embed], components: [backRow()] };
}

const VIEW_BUILDERS = {
  payments: buildPaymentsView,
  roles: buildRolesView,
  channels: buildChannelsView,
  staff: buildStaffView,
  permissions: buildPermissionsView,
  categories: buildCategoriesView,
};

function buildView(guild, key) {
  const builder = VIEW_BUILDERS[key];
  if (!builder) throw new UserError('Unknown settings view.');
  return builder(guild);
}

/* ---------------------------------------------------------------- handlers */

function assertAdmin(interaction) {
  if (!isAdmin(interaction.member)) {
    throw new UserError('Only administrators (Manage Server) can change ticket settings.');
  }
}

/** Entry point for every dashboard component and settings modal. */
async function handle(interaction) {
  assertAdmin(interaction);
  const guild = interaction.guild;
  const [prefix, ...rest] = interaction.customId.split(':');
  const argument = rest.join(':');

  // Settings modal submitted (from the dashboard or from a /ticket-config command).
  if (prefix === 'cfg') {
    const section = applyModal(argument, interaction);
    if (section.affectsPanel) refreshPanelsSoon(guild);
    logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Updated: ${section.label}` });
    const note = section.affectsPanel ? ' Posted panels are being updated.' : '';
    if (typeof interaction.isFromMessage === 'function' && interaction.isFromMessage()) {
      await interaction.update(section.view ? buildView(guild, section.view) : buildHome(guild));
      await respond(interaction, { embeds: [embeds.success(`**${section.label}** saved.${note}`)] });
    } else {
      await respond(interaction, { embeds: [embeds.success(`**${section.label}** saved.${note}`)] });
    }
    return;
  }

  if (prefix === 'dash') {
    if (argument === 'home') {
      await interaction.update(buildHome(guild));
      return;
    }
    // "Edit …" buttons on a dashboard page open that section's form directly.
    if (argument.startsWith('modal:')) {
      await interaction.showModal(buildModal(argument.slice('modal:'.length), guild.id));
      return;
    }
    if (argument === 'menu') {
      const [kind, key] = interaction.values[0].split(':');
      if (kind === 'modal') {
        await interaction.showModal(buildModal(key, guild.id));
        return;
      }
      await interaction.update(buildView(guild, key));
      return;
    }
  }

  // Channel / role / permission pickers.
  if (prefix === 'dashs') {
    const values = interaction.values || [];
    if (argument.startsWith('channels.')) {
      const picker = CHANNEL_PICKERS.find((entry) => entry.path === argument);
      if (!picker) throw new UserError('Unknown channel setting.');
      setSetting(guild.id, argument, values[0] ?? null);
      logSoon(guild, 'settings_changed', {
        staffId: interaction.user.id,
        details: `${picker.name} ${values[0] ? `set to <#${values[0]}>` : 'cleared'}`,
      });
      await interaction.update(buildChannelsView(guild));
      return;
    }
    if (argument === 'staffRoleIds' || argument === 'webhookRoleIds') {
      const roleIds = values.filter((id) => id !== guild.id);
      setSetting(guild.id, argument, roleIds);
      logSoon(guild, 'settings_changed', {
        staffId: interaction.user.id,
        details: `${argument === 'staffRoleIds' ? 'Staff roles' : 'Webhook roles'}: ${mention.roles(roleIds)}`,
      });
      await interaction.update(buildStaffView(guild));
      return;
    }
    if (argument.startsWith('roles.')) {
      const picker = ROLE_PICKERS.find((entry) => entry.path === argument);
      if (!picker) throw new UserError('Unknown role setting.');
      const roleId = values[0] ?? null;
      if (roleId) roleService.assertSafeChoice(guild, guild.roles.cache.get(roleId));
      setSetting(guild.id, argument, roleId);
      logSoon(guild, 'settings_changed', {
        staffId: interaction.user.id,
        details: `${picker.name} ${roleId ? `set to <@&${roleId}>` : 'cleared'}`,
      });
      await interaction.update(buildRolesView(guild));
      return;
    }
    if (argument === 'customerPermissions') {
      const allowed = new Set(CUSTOMER_PERMISSION_CHOICES.map((choice) => choice.value));
      setSetting(guild.id, 'customerPermissions', values.filter((value) => allowed.has(value)));
      logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: 'Customer permissions updated' });
      await interaction.update(buildPermissionsView(guild));
      return;
    }
  }

  // Toggle buttons.
  if (prefix === 'dashb') {
    const toggle = TOGGLES[argument];
    if (!toggle) throw new UserError('Unknown toggle.');
    const before = getSettings(guild.id);
    const current = readPath(before, toggle.path);
    setSetting(guild.id, toggle.path, !current);
    logSoon(guild, 'settings_changed', {
      staffId: interaction.user.id,
      details: `${toggleLabel(toggle, before)}: ${!current ? 'on' : 'off'}`,
    });
    await interaction.update(buildView(guild, toggle.view));
    return;
  }

  throw new UserError('That control is no longer available. Run `/ticket settings` again.');
}

module.exports = {
  handle,
  buildHome,
  buildView,
  buildOverviewEmbed,
  buildChannelsView,
  buildStaffView,
  buildPermissionsView,
  buildPaymentsView,
  buildRolesView,
  buildCategoriesView,
  describeCategory,
  TOGGLES,
  ROLE_PICKERS,
};
});

/* ==================================== MODULE: src/interactions/router.js == */

__define('src/interactions/router.js', (module, exports, require) => {
/**
 * Single entry point for every interaction (slash commands, autocomplete,
 * buttons, select menus and modals). Routes by command name or by the prefix
 * of the component's custom id, and guarantees that no error escapes.
 */

const { commands } = require('../commands');
const ticketCommand = require('../commands/ticket');
const webhookCommand = require('../commands/webhook');
const { UserError } = require('../utils/errors');
const { handleInteractionError } = require('../utils/respond');
const logger = require('../utils/logger');
const ticketCreate = require('./ticketCreate');
const ticketControls = require('./ticketControls');
const dashboard = require('./dashboard');

/** custom-id prefix -> handler */
const COMPONENT_ROUTES = {
  panel: ticketCreate.handle,
  tmodal: ticketCreate.handle,
  tkt: ticketControls.handle,
  tktc: ticketControls.handle,
  tkts: ticketControls.handle,
  tktm: ticketControls.handle,
  tktp: ticketControls.handle,
  dash: dashboard.handle,
  dashs: dashboard.handle,
  dashb: dashboard.handle,
  cfg: dashboard.handle,
  rst: ticketCommand.handleComponent,
  whm: webhookCommand.handleModal,
};

async function route(interaction) {
  if (interaction.isAutocomplete()) {
    const command = commands.get(interaction.commandName);
    if (!command || typeof command.autocomplete !== 'function' || !interaction.inCachedGuild()) {
      await interaction.respond([]);
      return;
    }
    await command.autocomplete(interaction);
    return;
  }

  if (!interaction.inCachedGuild()) {
    throw new UserError('This bot only works inside a server it has been added to with the `bot` scope.');
  }

  if (interaction.isChatInputCommand()) {
    const command = commands.get(interaction.commandName);
    if (!command) throw new UserError('That command is no longer available.');
    await command.execute(interaction);
    return;
  }

  if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
    const prefix = String(interaction.customId || '').split(':')[0];
    const handler = COMPONENT_ROUTES[prefix];
    if (!handler) throw new UserError('That control is no longer available.');
    await handler(interaction);
  }
}

/** Never throws: every failure is reported to the user and logged. */
async function handleInteraction(interaction) {
  try {
    await route(interaction);
  } catch (error) {
    if (interaction.isAutocomplete && interaction.isAutocomplete()) {
      logger.debug(`Autocomplete failed: ${error.message}`);
      if (!interaction.responded) interaction.respond([]).catch(() => {});
      return;
    }
    await handleInteractionError(interaction, error);
  }
}

module.exports = { handleInteraction, COMPONENT_ROUTES };
});

/* ============================ MODULE: src/interactions/settingsSchema.js == */

__define('src/interactions/settingsSchema.js', (module, exports, require) => {
/**
 * Declarative description of every setting that is edited through a modal.
 * One schema drives the dashboard, the /ticket-config commands, validation
 * and saving, so they can never drift apart.
 */

const { ActionRowBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { getSettings, setSettings } = require('../database/settings');
const { parseColor, isValidUrl, isValidEmoji, parseInteger, sanitizeChannelName } = require('../utils/validators');
const { UserError } = require('../utils/errors');

const BUTTON_STYLE_NAMES = ['primary', 'secondary', 'success', 'danger'];
const PANEL_MODES = ['button', 'buttons', 'dropdown'];

const SECTIONS = {
  panel_text: {
    emoji: '🎨',
    label: 'Panel text & color',
    description: 'Title, description, footer, author and color',
    modalTitle: 'Ticket Panel • Text',
    affectsPanel: true,
    fields: [
      { path: 'panel.title', label: 'Title', type: 'text', max: 256, required: true },
      { path: 'panel.description', label: 'Description', type: 'text', max: 4000, paragraph: true, required: true },
      { path: 'panel.footer', label: 'Footer text (blank = none)', type: 'text', max: 500, hint: 'You can use {server}' },
      { path: 'panel.author', label: 'Author name (blank = none)', type: 'text', max: 256 },
      { path: 'panel.color', label: 'Color (hex, e.g. #5865F2)', type: 'color', max: 20, required: true },
    ],
  },
  panel_images: {
    emoji: '🖼️',
    label: 'Panel images',
    description: 'Thumbnail, banner, author icon and footer icon',
    modalTitle: 'Ticket Panel • Images',
    affectsPanel: true,
    fields: [
      { path: 'panel.thumbnail', label: 'Thumbnail URL (blank = none)', type: 'url', hint: 'https://…/logo.png' },
      { path: 'panel.image', label: 'Banner image URL (blank = none)', type: 'url', hint: 'https://…/banner.png' },
      { path: 'panel.authorIcon', label: 'Author icon URL (blank = none)', type: 'url', hint: 'Shown next to the author name' },
      { path: 'panel.footerIcon', label: 'Footer icon URL (blank = none)', type: 'url', hint: 'Shown next to the footer text' },
    ],
  },
  panel_button: {
    emoji: '🔘',
    label: 'Panel button & layout',
    description: 'Button label, emoji, style and panel layout',
    modalTitle: 'Ticket Panel • Button',
    affectsPanel: true,
    fields: [
      { path: 'panel.buttonLabel', label: 'Button label', type: 'text', max: 80, required: true },
      { path: 'panel.buttonEmoji', label: 'Button emoji (blank = none)', type: 'emoji', max: 60, hint: '🎫 or a custom emoji like <:name:id>' },
      { path: 'panel.buttonStyle', label: 'Style: primary/secondary/success/danger', type: 'enum', values: BUTTON_STYLE_NAMES, max: 12, required: true },
      { path: 'panel.mode', label: 'Layout: button / buttons / dropdown', type: 'enum', values: PANEL_MODES, max: 12, required: true, hint: 'button = one button • buttons = one per category • dropdown = menu' },
      { path: 'panel.menuPlaceholder', label: 'Dropdown placeholder text', type: 'text', max: 150, required: true },
    ],
  },
  welcome: {
    emoji: '👋',
    label: 'Ticket welcome message',
    description: 'The embed shown at the top of every new ticket',
    modalTitle: 'Ticket Welcome Message',
    fields: [
      { path: 'welcome.title', label: 'Title', type: 'text', max: 256, required: true, hint: '{category} • Ticket #{ticket_number}' },
      { path: 'welcome.description', label: 'Description', type: 'text', max: 4000, paragraph: true, required: true, hint: 'Placeholders: {user} {username} {server} {category} {ticket_number}' },
      { path: 'welcome.color', label: 'Color (hex, e.g. #5865F2)', type: 'color', max: 20, required: true },
      { path: 'welcome.footer', label: 'Footer text (blank = none)', type: 'text', max: 500 },
      { path: 'welcome.image', label: 'Banner image URL (blank = none)', type: 'url' },
    ],
  },
  order: {
    emoji: '✅',
    label: 'Order complete message',
    description: 'The thank-you embed sent when an order is completed',
    modalTitle: 'Order Complete Message',
    fields: [
      { path: 'order.title', label: 'Title', type: 'text', max: 256, required: true },
      { path: 'order.description', label: 'Description', type: 'text', max: 4000, paragraph: true, required: true, hint: 'Placeholders: {user} {vouch_channel} {server} {staff} {ticket_number}' },
      { path: 'order.color', label: 'Color (hex, e.g. #57F287)', type: 'color', max: 20, required: true },
      { path: 'order.footer', label: 'Footer text (blank = none)', type: 'text', max: 500 },
      { path: 'order.image', label: 'Banner image URL (blank = none)', type: 'url' },
    ],
  },
  payment_methods: {
    emoji: '💳',
    label: 'Payment details',
    description: 'Your PayPal / Cash App details and button names',
    modalTitle: 'Payment Details',
    view: 'payments',
    fields: [
      { path: 'payment.paypal.label', label: 'PayPal button text', type: 'text', max: 80, required: true },
      { path: 'payment.paypal.details', label: 'PayPal details (email / link, name)', type: 'text', max: 1000, paragraph: true, hint: 'e.g. paypal.me/yourname — Name: Your Name' },
      { path: 'payment.cashapp.label', label: 'Cash App button text', type: 'text', max: 80, required: true },
      { path: 'payment.cashapp.details', label: 'Cash App details ($cashtag, name)', type: 'text', max: 1000, paragraph: true, hint: 'e.g. $yourcashtag — Name: Your Name' },
      { path: 'payment.instructions', label: 'Note shown after they pick (blank = none)', type: 'text', max: 1000, paragraph: true, hint: 'e.g. Send a screenshot once you have paid.' },
    ],
  },
  payment_prompt: {
    emoji: '💬',
    label: 'Payment question',
    description: 'The "How would you like to pay?" message in new tickets',
    modalTitle: 'Payment Question',
    view: 'payments',
    fields: [
      { path: 'payment.title', label: 'Title (blank = none)', type: 'text', max: 256 },
      { path: 'payment.description', label: 'Question', type: 'text', max: 2000, paragraph: true, required: true, hint: 'Placeholders: {user} {username} {server} {ticket_number}' },
      { path: 'payment.color', label: 'Color (hex, e.g. #5865F2)', type: 'color', max: 20, required: true },
      { path: 'payment.paypal.emoji', label: 'PayPal button emoji (blank = none)', type: 'emoji', max: 60 },
      { path: 'payment.cashapp.emoji', label: 'Cash App button emoji (blank = none)', type: 'emoji', max: 60 },
    ],
  },
  automation: {
    emoji: '⏱️',
    label: 'Vouch & auto-close',
    description: 'Vouch timeout, close delay and auto-delete',
    modalTitle: 'Vouch & Auto-Close',
    fields: [
      { path: 'auto.vouchTimeoutHours', label: 'Vouch timeout in hours (0 = no timeout)', type: 'int', min: 0, max_value: 720, max: 4, required: true },
      { path: 'auto.vouchTimeoutAction', label: 'On timeout: close or keep', type: 'enum', values: ['close', 'keep'], max: 6, required: true, hint: 'close = close the ticket • keep = leave it open' },
      { path: 'auto.vouchCloseDelaySeconds', label: 'Seconds before closing after a vouch', type: 'int', min: 0, max_value: 3600, max: 5, required: true },
      { path: 'auto.deleteAfterCloseMinutes', label: 'Delete closed tickets after X min (0 = off)', type: 'int', min: 0, max_value: 43200, max: 6, required: true },
      { path: 'auto.vouchMinLength', label: 'Minimum vouch length (0 = any message)', type: 'int', min: 0, max_value: 500, max: 4, required: true },
    ],
  },
  limits: {
    emoji: '🚦',
    label: 'Limits, naming & vouch reply',
    description: 'Ticket limit, cooldown, channel names, vouch confirmation',
    modalTitle: 'Limits & Naming',
    fields: [
      { path: 'limits.maxOpenPerUser', label: 'Max open tickets per user (0 = unlimited)', type: 'int', min: 0, max_value: 25, max: 3, required: true },
      { path: 'limits.createCooldownSeconds', label: 'Ticket creation cooldown (seconds)', type: 'int', min: 0, max_value: 3600, max: 5, required: true },
      { path: 'naming', label: 'Channel name format', type: 'naming', max: 60, required: true, hint: 'Use {number} {username} {category} {user_id}' },
      { path: 'vouch.confirmMessage', label: 'Vouch confirmation message', type: 'text', max: 1500, paragraph: true, required: true },
    ],
  },
};

function getPath(object, dottedPath) {
  return dottedPath.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), object);
}

/** Validates one raw input. Returns { value } or { error }. */
function parseField(field, raw) {
  const text = String(raw ?? '').trim();
  if (!text) {
    if (field.required) return { error: `**${field.label}** is required.` };
    return { value: null };
  }
  switch (field.type) {
    case 'color': {
      const color = parseColor(text);
      return color ? { value: color } : { error: `**${text}** is not a valid hex color. Example: \`#5865F2\`.` };
    }
    case 'url':
      return isValidUrl(text)
        ? { value: text }
        : { error: `**${field.label}** must be a link starting with \`https://\`.` };
    case 'emoji':
      return isValidEmoji(text)
        ? { value: text }
        : { error: `**${text}** is not a valid emoji. Use a standard emoji or a custom one like \`<:name:id>\`.` };
    case 'enum': {
      const value = text.toLowerCase();
      return field.values.includes(value)
        ? { value }
        : { error: `**${field.label}** must be one of: ${field.values.map((v) => `\`${v}\``).join(', ')}.` };
    }
    case 'int': {
      const value = parseInteger(text, { min: field.min, max: field.max_value });
      return value === null
        ? { error: `**${field.label}** must be a whole number between ${field.min} and ${field.max_value}.` }
        : { value };
    }
    case 'naming': {
      const sample = text
        .replace(/\{number\}/gi, '0001')
        .replace(/\{username\}/gi, 'user')
        .replace(/\{category\}/gi, 'support')
        .replace(/\{user_id\}/gi, '1');
      return sanitizeChannelName(sample, '')
        ? { value: text.toLowerCase() }
        : { error: 'The channel name format must contain letters, numbers or a placeholder such as `{number}`.' };
    }
    default:
      return { value: text };
  }
}

/** Builds the modal for a section, pre-filled with the current values. */
function buildModal(sectionKey, guildId, customId = `cfg:${sectionKey}`) {
  const section = SECTIONS[sectionKey];
  if (!section) throw new UserError('Unknown settings section.');
  const settings = getSettings(guildId);
  const modal = new ModalBuilder().setCustomId(customId).setTitle(section.modalTitle.slice(0, 45));

  section.fields.forEach((field, index) => {
    const input = new TextInputBuilder()
      .setCustomId(`f${index}`)
      .setLabel(field.label.slice(0, 45))
      .setStyle(field.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(Boolean(field.required))
      .setMaxLength(field.max ?? (field.type === 'url' ? 1000 : 300));
    if (field.hint) input.setPlaceholder(field.hint.slice(0, 100));
    const current = getPath(settings, field.path);
    if (current !== null && current !== undefined && String(current).length > 0) {
      input.setValue(String(current).slice(0, field.max ?? (field.type === 'url' ? 1000 : 300)));
    }
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  });
  return modal;
}

/**
 * Reads a submitted modal, validates every field and saves the section.
 * Throws a UserError listing every problem if anything is invalid (nothing is saved in that case).
 */
function applyModal(sectionKey, interaction) {
  const section = SECTIONS[sectionKey];
  if (!section) throw new UserError('Unknown settings section.');
  const changes = {};
  const errors = [];
  section.fields.forEach((field, index) => {
    let raw = '';
    try {
      raw = interaction.fields.getTextInputValue(`f${index}`);
    } catch {
      raw = '';
    }
    const result = parseField(field, raw);
    if (result.error) errors.push(result.error);
    else changes[field.path] = result.value;
  });
  if (errors.length > 0) {
    throw new UserError(`Nothing was saved because of the following:\n• ${errors.join('\n• ')}`);
  }
  setSettings(interaction.guildId, changes);
  return section;
}

module.exports = { SECTIONS, BUTTON_STYLE_NAMES, PANEL_MODES, parseField, buildModal, applyModal };
});

/* ============================ MODULE: src/interactions/ticketControls.js == */

__define('src/interactions/ticketControls.js', (module, exports, require) => {
/**
 * Handlers for the management buttons inside a ticket, their confirmation
 * prompts, member pickers and modals. Every action checks permissions first.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const ticketsDb = require('../database/tickets');
const { getSettings } = require('../database/settings');
const embeds = require('../utils/embeds');
const cooldowns = require('../utils/cooldowns');
const { UserError } = require('../utils/errors');
const { isStaff, missingBotPermissions } = require('../utils/permissions');
const { truncate } = require('../utils/validators');
const ticketService = require('../services/ticketService');
const transcripts = require('../services/transcriptService');
const payments = require('../services/paymentService');
const { log } = require('../services/logService');

const EPHEMERAL = { flags: MessageFlags.Ephemeral };

function requireStaff(isStaffMember, action) {
  if (!isStaffMember) throw new UserError(`Only ticket staff can ${action}.`);
}

function confirmRow(action, ticketId, label, style = ButtonStyle.Danger, extra = []) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`tktc:${action}:${ticketId}`).setLabel(label).setStyle(style),
    ...extra,
    new ButtonBuilder().setCustomId('tktc:cancel:0').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

/* ----------------------------------------------------------------- buttons */

async function handleButton(interaction, action, context) {
  const { guild, channel, ticket, settings, staff, member } = context;

  switch (action) {
    case 'claim': {
      requireStaff(staff, 'claim tickets');
      await interaction.deferReply(EPHEMERAL);
      const result = await ticketService.toggleClaim({ guild, channel, ticket, member });
      await interaction.editReply({
        embeds: [embeds.success(result.claimed ? 'You claimed this ticket.' : 'You released this ticket.')],
      });
      return;
    }

    case 'close': {
      const isOwner = ticket.user_id === member.id;
      if (!staff && !(isOwner && settings.behavior.customerCanClose)) {
        throw new UserError('Only ticket staff can close this ticket.');
      }
      if (ticket.status !== 'open') throw new UserError('This ticket is already closed.');
      const extra = staff
        ? [
            new ButtonBuilder()
              .setCustomId(`tktc:closereason:${ticket.id}`)
              .setLabel('Close with reason')
              .setStyle(ButtonStyle.Secondary),
          ]
        : [];
      await interaction.reply({
        embeds: [
          embeds.warning(
            'Are you sure you want to close this ticket? A transcript will be saved and the customer will lose access.',
            '🔒 Close Ticket?',
          ),
        ],
        components: [confirmRow('close', ticket.id, 'Close ticket', ButtonStyle.Danger, extra)],
        ...EPHEMERAL,
      });
      return;
    }

    case 'complete': {
      requireStaff(staff, 'mark orders as complete');
      if (ticket.status !== 'open') throw new UserError('Only open tickets can be marked as complete.');
      if (ticket.awaiting_vouch) throw new UserError('This order is already complete and waiting for a vouch.');
      if (ticket.vouched_at) throw new UserError('This order is already complete and the customer has vouched.');
      const vouchChannelId = settings.channels.vouchChannelId;
      const vouchChannel = vouchChannelId ? guild.channels.cache.get(vouchChannelId) : null;
      const hasVouchChannel = Boolean(vouchChannel);
      const blind = hasVouchChannel
        ? missingBotPermissions(guild, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory], vouchChannel)
        : [];
      await interaction.reply({
        embeds: [
          embeds.warning(
            `Mark this order as complete? <@${ticket.user_id}> will be thanked` +
              (hasVouchChannel
                ? ` and asked to leave a vouch in <#${vouchChannelId}>. The ticket closes automatically once they do.` +
                  (blind.length
                    ? `\n\n⚠️ I cannot read <#${vouchChannelId}> (missing **${blind.join(', ')}**), so I will not detect the vouch until that is fixed.`
                    : '')
                : '.\n\n**No vouch channel is configured**, so the ticket will not close automatically. ' +
                  'Set one with `/ticket-config vouch-channel`.'),
            '✅ Complete Order?',
          ),
        ],
        components: [confirmRow('complete', ticket.id, 'Yes, order complete', ButtonStyle.Success)],
        ...EPHEMERAL,
      });
      return;
    }

    case 'reopen': {
      requireStaff(staff, 'reopen tickets');
      if (ticket.status !== 'closed') throw new UserError('This ticket is not closed.');
      await interaction.deferReply(EPHEMERAL);
      await ticketService.reopenTicket({ guild, channel, ticket, member });
      await interaction.editReply({ embeds: [embeds.success('Ticket reopened. The customer has access again.')] });
      return;
    }

    case 'delete': {
      requireStaff(staff, 'delete tickets');
      await interaction.reply({
        embeds: [
          embeds.warning(
            'This permanently deletes the ticket channel. A transcript is saved first. This cannot be undone.',
            '🗑️ Delete Ticket?',
          ),
        ],
        components: [confirmRow('delete', ticket.id, 'Delete ticket')],
        ...EPHEMERAL,
      });
      return;
    }

    case 'add': {
      requireStaff(staff, 'add members to tickets');
      const menu = new UserSelectMenuBuilder()
        .setCustomId('tkts:add')
        .setPlaceholder('Select up to 5 members to add')
        .setMinValues(1)
        .setMaxValues(5);
      await interaction.reply({
        embeds: [embeds.info('Choose who should be added to this ticket.', '➕ Add Member')],
        components: [new ActionRowBuilder().addComponents(menu)],
        ...EPHEMERAL,
      });
      return;
    }

    case 'remove': {
      requireStaff(staff, 'remove members from tickets');
      const memberIds = ticketsDb.listMembers(ticket.id);
      if (memberIds.length === 0) {
        throw new UserError('Nobody has been added to this ticket. The ticket owner cannot be removed.');
      }
      await interaction.deferReply(EPHEMERAL);
      // Look the members up so the menu shows names instead of raw IDs.
      const shown = memberIds.slice(0, 25);
      const resolved = await Promise.all(
        shown.map((id) => guild.members.cache.get(id) || guild.members.fetch(id).catch(() => null)),
      );
      const options = shown.map((id, index) => {
        const found = resolved[index];
        const option = { label: truncate(found ? found.displayName : `User ${id}`, 100), value: id };
        if (found?.user?.username) option.description = truncate(`@${found.user.username}`, 100);
        return option;
      });
      const menu = new StringSelectMenuBuilder()
        .setCustomId('tkts:remove')
        .setPlaceholder('Select members to remove')
        .setMinValues(1)
        .setMaxValues(options.length)
        .addOptions(options);
      await interaction.editReply({
        embeds: [embeds.info('Choose who should be removed from this ticket.', '➖ Remove Member')],
        components: [new ActionRowBuilder().addComponents(menu)],
      });
      return;
    }

    case 'rename': {
      requireStaff(staff, 'rename tickets');
      const input = new TextInputBuilder()
        .setCustomId('name')
        .setLabel('New channel name')
        .setStyle(TextInputStyle.Short)
        .setMinLength(1)
        .setMaxLength(90)
        .setRequired(true)
        .setValue(truncate(channel.name, 90));
      const modal = new ModalBuilder()
        .setCustomId('tktm:rename')
        .setTitle('Rename Ticket')
        .addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    case 'transcript': {
      requireStaff(staff, 'download transcripts');
      await interaction.deferReply(EPHEMERAL);
      const transcript = await transcripts.createTranscript({ guild, channel, ticket });
      if (transcript.tooLarge) {
        throw new UserError('This transcript is too large to upload to Discord. It has been saved to the database.');
      }
      await interaction.editReply({
        embeds: [embeds.success(`Transcript generated with **${transcript.messageCount}** message(s).`)],
        files: [transcripts.toAttachment(transcript)],
      });
      await log(guild, 'transcript_generated', {
        ticket,
        staffId: member.id,
        details: `Requested manually • ${transcript.messageCount} message(s)`,
      });
      return;
    }

    default:
      throw new UserError('That button is not recognised.');
  }
}

/* ----------------------------------------------------------- confirmations */

async function handleConfirmation(interaction, action, ticketIdRaw, context) {
  const { guild, channel, ticket, settings, staff, member } = context;

  if (action === 'cancel') {
    await interaction.update({ embeds: [embeds.info('Cancelled — nothing was changed.')], components: [] });
    return;
  }
  if (String(ticket.id) !== String(ticketIdRaw)) {
    throw new UserError('That confirmation belongs to a different ticket.');
  }

  switch (action) {
    case 'close': {
      const isOwner = ticket.user_id === member.id;
      if (!staff && !(isOwner && settings.behavior.customerCanClose)) {
        throw new UserError('Only ticket staff can close this ticket.');
      }
      if (ticket.status !== 'open') throw new UserError('This ticket is already closed.');
      await interaction.update({ embeds: [embeds.info('🔒 Closing ticket and saving the transcript…')], components: [] });
      const closed = await ticketService.closeTicket({ guild, channel, ticket, closedById: member.id });
      if (!closed) throw new UserError('This ticket was already closed.');
      await interaction.editReply({ embeds: [embeds.success('Ticket closed.')], components: [] }).catch(() => {});
      return;
    }

    case 'closereason': {
      requireStaff(staff, 'close tickets with a reason');
      if (ticket.status !== 'open') throw new UserError('This ticket is already closed.');
      const input = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('Reason for closing')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(500)
        .setRequired(true)
        .setPlaceholder('e.g. Order delivered, issue resolved, no response…');
      const modal = new ModalBuilder()
        .setCustomId('tktm:closereason')
        .setTitle('Close Ticket')
        .addComponents(new ActionRowBuilder().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    case 'complete': {
      requireStaff(staff, 'mark orders as complete');
      await interaction.update({ embeds: [embeds.info('✅ Marking the order as complete…')], components: [] });
      const result = await ticketService.completeOrder({ guild, channel, ticket, member });
      await interaction
        .editReply({
          embeds: [
            embeds.success(
              result.hasVouchChannel
                ? 'Order marked as complete. The ticket will close automatically when the customer vouches.'
                : 'Order marked as complete. Close the ticket manually when you are done.',
            ),
          ],
          components: [],
        })
        .catch(() => {});
      return;
    }

    case 'delete': {
      requireStaff(staff, 'delete tickets');
      await interaction.update({ embeds: [embeds.info('🗑️ Saving the transcript and deleting this ticket…')], components: [] });
      await ticketService.deleteTicket({ guild, channel, ticket, deletedById: member.id });
      return;
    }

    default:
      throw new UserError('That confirmation is not recognised.');
  }
}

/* ----------------------------------------------------------------- selects */

async function handleSelect(interaction, action, context) {
  const { guild, channel, ticket, staff, member } = context;
  requireStaff(staff, 'manage ticket members');
  await interaction.deferUpdate();

  if (action === 'add') {
    const added = [];
    const skipped = [];
    for (const userId of interaction.values) {
      const target = interaction.members?.get(userId) || guild.members.cache.get(userId);
      if (!target) {
        skipped.push(`<@${userId}> — not a member of this server`);
        continue;
      }
      try {
        await ticketService.addMember({ guild, channel, ticket, target, staff: member });
        added.push(userId);
      } catch (error) {
        if (!error.isUserError) throw error;
        skipped.push(`<@${userId}> — ${error.message}`);
      }
    }
    if (added.length > 0) {
      await channel
        .send({
          content: added.map((id) => `<@${id}>`).join(' '),
          embeds: [embeds.info(`➕ ${added.map((id) => `<@${id}>`).join(', ')} added to the ticket by <@${member.id}>.`)],
          allowedMentions: { users: added },
        })
        .catch(() => {});
    }
    const lines = [];
    if (added.length) lines.push(`Added: ${added.map((id) => `<@${id}>`).join(', ')}`);
    if (skipped.length) lines.push(`Skipped:\n• ${skipped.join('\n• ')}`);
    await interaction.editReply({
      embeds: [added.length ? embeds.success(lines.join('\n\n')) : embeds.error(lines.join('\n\n') || 'Nobody was added.')],
      components: [],
    });
    return;
  }

  if (action === 'remove') {
    const removed = [];
    for (const userId of interaction.values) {
      await ticketService.removeMember({ guild, channel, ticket, targetId: userId, staff: member });
      removed.push(userId);
    }
    await channel
      .send({
        embeds: [embeds.info(`➖ ${removed.map((id) => `<@${id}>`).join(', ')} removed from the ticket by <@${member.id}>.`)],
      })
      .catch(() => {});
    await interaction.editReply({
      embeds: [embeds.success(`Removed: ${removed.map((id) => `<@${id}>`).join(', ')}`)],
      components: [],
    });
    return;
  }

  throw new UserError('That menu is not recognised.');
}

/* ------------------------------------------------------------------ modals */

async function handleModal(interaction, action, context) {
  const { guild, channel, ticket, staff, member } = context;

  if (action === 'rename') {
    requireStaff(staff, 'rename tickets');
    await interaction.deferReply(EPHEMERAL);
    const result = await ticketService.renameTicket({
      guild,
      channel,
      ticket,
      name: interaction.fields.getTextInputValue('name'),
      staff: member,
    });
    await interaction.editReply({
      embeds: [
        result.queued
          ? embeds.warning(
              `Discord only allows a channel to be renamed twice every 10 minutes. ` +
                `The rename to \`${result.name}\` will apply automatically once that limit resets.`,
            )
          : embeds.success(`Ticket renamed to \`${result.name}\`.`),
      ],
    });
    return;
  }

  if (action === 'closereason') {
    requireStaff(staff, 'close tickets with a reason');
    if (ticket.status !== 'open') throw new UserError('This ticket is already closed.');
    await interaction.deferReply(EPHEMERAL);
    const reason = interaction.fields.getTextInputValue('reason').trim();
    const closed = await ticketService.closeTicket({ guild, channel, ticket, closedById: member.id, reason });
    if (!closed) throw new UserError('This ticket was already closed.');
    await interaction.editReply({ embeds: [embeds.success('Ticket closed.')] });
    return;
  }

  throw new UserError('That form is not recognised.');
}

/* ----------------------------------------------------------------- payment */

/** A payment method button was pressed: save the choice and show that method's details. */
async function handlePayment(interaction, key, context) {
  const { guild, channel, ticket, settings, staff, member } = context;
  if (ticket.user_id !== member.id && !staff) {
    throw new UserError('Only the customer who opened this ticket can choose the payment method.');
  }
  if (ticket.status !== 'open') throw new UserError('This ticket is closed, so the payment method can no longer be changed.');
  const method = payments.findMethod(settings, key);
  if (!method) throw new UserError('That payment method is no longer available. Please ask our team how to pay.');

  const previous = ticket.payment_method;
  const updated = previous === key ? ticket : ticketsDb.update(ticket.id, { payment_method: key });
  await interaction.update(payments.buildPaymentMessage(guild, updated, settings));
  if (previous === key) return;

  await ticketService.refreshControlMessage(guild, channel, updated);
  const before = previous ? payments.methodName(settings, previous) : null;
  await log(guild, 'payment_selected', {
    ticket: updated,
    staffId: member.id !== ticket.user_id ? member.id : undefined,
    details: `${method.label}${before ? ` (changed from ${before})` : ''}`,
  });
}

/* ------------------------------------------------------------------ router */

async function handle(interaction) {
  const [prefix, action, argument] = interaction.customId.split(':');

  const ticket = ticketsDb.getByChannel(interaction.channelId);
  if (!ticket || ticket.status === 'deleted') {
    throw new UserError('This channel is not an active ticket.');
  }

  // Light anti-spam so double clicks do not trigger the same action twice.
  if (prefix === 'tkt' || prefix === 'tktc' || prefix === 'tktp') {
    const wait = cooldowns.hit(`ticket-button:${interaction.user.id}:${interaction.channelId}:${prefix}:${action}`, 1500);
    if (wait > 0) throw new UserError('Slow down — that button was just pressed.');
  }

  const settings = getSettings(interaction.guildId);
  const context = {
    guild: interaction.guild,
    channel: interaction.channel,
    ticket,
    settings,
    member: interaction.member,
    staff: isStaff(interaction.member, settings, ticket),
  };
  if (!context.channel) throw new UserError('I cannot access this channel. Please check my permissions.');

  if (prefix === 'tkt') return handleButton(interaction, action, context);
  if (prefix === 'tktc') return handleConfirmation(interaction, action, argument, context);
  if (prefix === 'tkts') return handleSelect(interaction, action, context);
  if (prefix === 'tktm') return handleModal(interaction, action, context);
  if (prefix === 'tktp') return handlePayment(interaction, action, context);
  throw new UserError('That control is not recognised.');
}

module.exports = { handle };
});

/* ============================== MODULE: src/interactions/ticketCreate.js == */

__define('src/interactions/ticketCreate.js', (module, exports, require) => {
/**
 * Everything that happens between someone clicking the ticket panel and their
 * private ticket channel existing.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const categoriesDb = require('../database/categories');
const { getSettings } = require('../database/settings');
const embeds = require('../utils/embeds');
const cooldowns = require('../utils/cooldowns');
const { UserError } = require('../utils/errors');
const { isAdmin } = require('../utils/permissions');
const { truncate } = require('../utils/validators');
const { ticketNumber } = require('../utils/format');
const ticketService = require('../services/ticketService');
const { buildPanelMessage, categoryOptions } = require('../services/panelService');

/** Users with a ticket currently being created (stops double-clicks creating two channels). */
const creating = new Set();

function cooldownKey(interaction) {
  return `ticket-create:${interaction.guildId}:${interaction.user.id}`;
}

/** Throws if the member may not open a ticket right now. Cheap enough to run before showing a modal. */
function assertAllowed(interaction, settings) {
  ticketService.assertCanOpen(interaction.guild, interaction.member, settings);
  if (creating.has(`${interaction.guildId}:${interaction.user.id}`)) {
    throw new UserError('Your ticket is already being created — one moment.');
  }
  const waiting = cooldowns.remaining(cooldownKey(interaction));
  if (waiting > 0 && !isAdmin(interaction.member)) {
    throw new UserError(`Please wait **${Math.ceil(waiting / 1000)}s** before opening another ticket.`);
  }
}

function buildQuestionModal(category) {
  const modal = new ModalBuilder()
    .setCustomId(`tmodal:${category.id}`)
    .setTitle(truncate(category.name, 45));
  category.questions.slice(0, 5).forEach((question, index) => {
    const paragraph = question.style === 'paragraph';
    const input = new TextInputBuilder()
      .setCustomId(`q${index}`)
      .setLabel(truncate(question.label, 45))
      .setStyle(paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(Boolean(question.required))
      .setMaxLength(Math.min(1000, Math.max(1, question.max || (paragraph ? 1000 : 200))));
    if (question.placeholder) input.setPlaceholder(truncate(question.placeholder, 100));
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  });
  return modal;
}

/** Starts the flow for a category: show its form, or create the ticket straight away. */
async function begin(interaction, category, { fromPicker = false } = {}) {
  const settings = getSettings(interaction.guildId);
  assertAllowed(interaction, settings);

  if (category && category.questions.length > 0) {
    await interaction.showModal(buildQuestionModal(category));
    return;
  }
  // From the private category picker, reuse that message; otherwise send a new private reply.
  if (fromPicker) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await create(interaction, category, []);
}

/** Creates the ticket and tells the customer where it is. The interaction must already be deferred. */
async function create(interaction, category, answers) {
  const settings = getSettings(interaction.guildId);
  const lockKey = `${interaction.guildId}:${interaction.user.id}`;
  if (creating.has(lockKey)) throw new UserError('Your ticket is already being created — one moment.');
  creating.add(lockKey);
  try {
    // Re-check: things may have changed while the form was open.
    ticketService.assertCanOpen(interaction.guild, interaction.member, settings);
    if (!isAdmin(interaction.member)) {
      const waiting = cooldowns.hit(cooldownKey(interaction), settings.limits.createCooldownSeconds * 1000);
      if (waiting > 0) {
        throw new UserError(`Please wait **${Math.ceil(waiting / 1000)}s** before opening another ticket.`);
      }
    }

    let result;
    try {
      result = await ticketService.openTicket({
        guild: interaction.guild,
        member: interaction.member,
        category,
        answers,
      });
    } catch (error) {
      cooldowns.clear(cooldownKey(interaction));
      throw error;
    }

    const { ticket, channel } = result;
    await interaction.editReply({
      embeds: [
        embeds.success(
          `Your ticket **#${ticketNumber(ticket.number)}** has been created: ${channel}\nOur team will be with you shortly.`,
          '🎫 Ticket Created',
        ),
      ],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setStyle(ButtonStyle.Link)
            .setLabel('Go to your ticket')
            .setEmoji('➡️')
            .setURL(`https://discord.com/channels/${interaction.guildId}/${channel.id}`),
        ),
      ],
    });
  } finally {
    creating.delete(lockKey);
  }
}

function resolveCategory(guildId, rawId) {
  const id = Number.parseInt(rawId, 10);
  const category = Number.isInteger(id) ? categoriesDb.getById(guildId, id) : null;
  if (!category) {
    throw new UserError('That ticket category no longer exists. Please ask staff to refresh the ticket panel.');
  }
  return category;
}

/** Routes panel buttons, the panel dropdown, the category picker and the question form. */
async function handle(interaction) {
  const [prefix, action, argument] = interaction.customId.split(':');
  const guildId = interaction.guildId;

  // Question form submitted.
  if (prefix === 'tmodal') {
    const category = resolveCategory(guildId, action);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const answers = category.questions.slice(0, 5).map((question, index) => {
      let answer = '';
      try {
        answer = interaction.fields.getTextInputValue(`q${index}`) || '';
      } catch {
        answer = '';
      }
      return { question: question.label, answer: answer.trim() };
    });
    await create(interaction, category, answers);
    return;
  }

  // Single "Create Ticket" button.
  if (action === 'open') {
    const categories = categoriesDb.list(guildId);
    if (categories.length === 0) return begin(interaction, null);
    if (categories.length === 1) return begin(interaction, categories[0]);

    assertAllowed(interaction, getSettings(guildId));
    const menu = new StringSelectMenuBuilder()
      .setCustomId('panel:pick')
      .setPlaceholder('Select a category…')
      .addOptions(categoryOptions(categories));
    await interaction.reply({
      embeds: [embeds.info('What do you need help with? Choose a category to continue.', '🎫 Open a Ticket')],
      components: [new ActionRowBuilder().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // One-button-per-category layout.
  if (action === 'cat') {
    return begin(interaction, resolveCategory(guildId, argument));
  }

  // Dropdown on the panel itself, or the ephemeral category picker.
  if (action === 'select' || action === 'pick') {
    const category = resolveCategory(guildId, interaction.values[0]);
    try {
      await begin(interaction, category, { fromPicker: action === 'pick' });
    } finally {
      if (action === 'select' && interaction.message && typeof interaction.message.edit === 'function') {
        // Re-send the panel so the dropdown resets instead of staying on the chosen option.
        interaction.message.edit(buildPanelMessage(interaction.guild)).catch(() => {});
      }
    }
    return;
  }

  throw new UserError('That button is no longer available. Please ask staff to post a new ticket panel.');
}

module.exports = { handle, buildQuestionModal };
});

/* ========================================== MODULE: src/commands/help.js == */

__define('src/commands/help.js', (module, exports, require) => {
const { EmbedBuilder, InteractionContextType, SlashCommandBuilder } = require('discord.js');
const config = require('../config');
const { getSettings } = require('../database/settings');
const { isAdmin, isStaff, canManageWebhooks } = require('../utils/permissions');
const { respond } = require('../utils/respond');

const data = new SlashCommandBuilder()
  .setName('help')
  .setDescription('Show what this bot can do')
  .setContexts(InteractionContextType.Guild);

async function execute(interaction) {
  const settings = getSettings(interaction.guildId);
  const admin = isAdmin(interaction.member);
  const staff = isStaff(interaction.member, settings);
  const webhooks = canManageWebhooks(interaction.member, settings);

  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('🎫 Ticket Bot Help')
    .setDescription(
      'Open a ticket from the ticket panel and our team will help you in a private channel.\n' +
        'Staff manage each ticket with the buttons at the top of the ticket.',
    );

  embed.addFields({
    name: '🎛️ Ticket buttons',
    value:
      '**Claim** — take ownership of a ticket\n**Order Complete** — thank the customer and wait for their vouch\n' +
      '**Close / Reopen** — close with a transcript, or reopen\n**Add / Remove Member** — manage who can see it\n' +
      '**Rename** — rename the channel\n**Delete** — save a transcript and delete the channel\n' +
      '**PayPal / Cash App** — the customer picks how to pay and the details are shown',
  });

  if (staff) {
    embed.addFields({
      name: '🧰 Staff commands',
      value:
        '`/ticket transcript` — get a transcript (current ticket or by number)\n' +
        '`/ticket stats` — ticket statistics\n`/ticket logs` — recent activity',
    });
  }
  if (admin) {
    embed.addFields(
      {
        name: '⚙️ Setup (administrators)',
        value:
          '`/ticket setup` — quick setup\n`/ticket panel` — post the ticket panel\n' +
          '`/ticket settings` — settings dashboard\n`/ticket category create|edit|delete|list`\n' +
          '`/ticket question add|remove|list`\n`/ticket staff add|remove|list`\n`/ticket reset`',
      },
      {
        name: '🎨 Customization (administrators)',
        value:
          '`/ticket-config view` • `panel-text` • `welcome-message` • `order-message` • `payment-details` • ' +
          '`payment-message` • `roles` • `color` • `images` • `button` • ' +
          '`vouch-channel` • `logs-channel` • `transcript-channel` • `ticket-category` • `autoclose` • `limits` • ' +
          '`naming` • `toggles` • `permissions` • `placeholders`',
      },
    );
  }
  if (webhooks) {
    embed.addFields({
      name: '🪝 Webhooks',
      value:
        '`/webhook create` • `/webhook list` • `/webhook send` • `/webhook edit` • `/webhook delete`' +
        (admin ? '\n`/webhook access add|remove|list` — choose who can manage webhooks' : ''),
    });
  }
  await respond(interaction, { embeds: [embed] });
}

module.exports = { data, execute };
});

/* ========================================= MODULE: src/commands/index.js == */

__define('src/commands/index.js', (module, exports, require) => {
/** Registry of every slash command. Add new command modules here. */

const modules = [require('./ticket'), require('./ticketConfig'), require('./webhook'), require('./help')];

const commands = new Map(modules.map((module) => [module.data.name, module]));

/** JSON payload for registering the commands with Discord. */
function toJSON() {
  return modules.map((module) => module.data.toJSON());
}

module.exports = { commands, toJSON };
});

/* ======================================== MODULE: src/commands/ticket.js == */

__define('src/commands/ticket.js', (module, exports, require) => {
/**
 * /ticket - setup, panel, settings dashboard, categories, questions, staff,
 * transcripts, logs, statistics and reset.
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const config = require('../config');
const categoriesDb = require('../database/categories');
const ticketsDb = require('../database/tickets');
const panelsDb = require('../database/panels');
const logsDb = require('../database/logs');
const settingsDb = require('../database/settings');
const embeds = require('../utils/embeds');
const { UserError } = require('../utils/errors');
const { isAdmin, isStaff, missingBotPermissions } = require('../utils/permissions');
const { isValidEmoji, parseInteger, sanitizeChannelName, truncate } = require('../utils/validators');
const { duration, ticketNumber, timestamp } = require('../utils/format');
const { respond } = require('../utils/respond');
const panelService = require('../services/panelService');
const transcripts = require('../services/transcriptService');
const { log, logSoon, LOG_TYPES } = require('../services/logService');
const dashboard = require('../interactions/dashboard');
const { BUTTON_STYLE_NAMES } = require('../interactions/settingsSchema');

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const STYLE_CHOICES = BUTTON_STYLE_NAMES.map((name) => ({ name: name[0].toUpperCase() + name.slice(1), value: name }));

/* ----------------------------------------------------------------- builder */

const categoryOption = (option) =>
  option.setName('category').setDescription('The ticket category').setRequired(true).setAutocomplete(true);

const data = new SlashCommandBuilder()
  .setName('ticket')
  .setDescription('Set up and manage the ticket system')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName('setup')
      .setDescription('Quick setup: staff role, channels and your first panel')
      .addRoleOption((o) => o.setName('staff_role').setDescription('Role that handles tickets'))
      .addChannelOption((o) =>
        o.setName('ticket_category').setDescription('Category new tickets are created in').addChannelTypes(ChannelType.GuildCategory),
      )
      .addChannelOption((o) =>
        o.setName('logs_channel').setDescription('Channel for ticket logs').addChannelTypes(ChannelType.GuildText),
      )
      .addChannelOption((o) =>
        o.setName('transcript_channel').setDescription('Channel transcripts are sent to').addChannelTypes(ChannelType.GuildText),
      )
      .addChannelOption((o) =>
        o
          .setName('vouch_channel')
          .setDescription('Channel customers vouch in')
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      )
      .addChannelOption((o) =>
        o.setName('panel_channel').setDescription('Post the ticket panel here').addChannelTypes(ChannelType.GuildText),
      )
      .addBooleanOption((o) =>
        o.setName('auto_create').setDescription('Create any missing category and staff channels for me'),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('panel')
      .setDescription('Post the ticket panel')
      .addChannelOption((o) =>
        o.setName('channel').setDescription('Where to post it (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
  )
  .addSubcommand((sub) => sub.setName('settings').setDescription('Open the settings dashboard'))
  .addSubcommand((sub) =>
    sub
      .setName('transcript')
      .setDescription('Get a ticket transcript')
      .addIntegerOption((o) =>
        o.setName('ticket').setDescription('Ticket number (default: this ticket)').setMinValue(1),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('logs')
      .setDescription('View recent ticket logs or set the logs channel')
      .addChannelOption((o) =>
        o.setName('channel').setDescription('Set the logs channel').addChannelTypes(ChannelType.GuildText),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('stats')
      .setDescription('Show ticket statistics')
      .addUserOption((o) => o.setName('staff').setDescription('Show one staff member')),
  )
  .addSubcommand((sub) =>
    sub
      .setName('reset')
      .setDescription('Reset ticket settings or all ticket data')
      .addStringOption((o) =>
        o
          .setName('scope')
          .setDescription('What to reset')
          .setRequired(true)
          .addChoices(
            { name: 'Settings only (keep tickets and categories)', value: 'settings' },
            { name: 'Everything (settings, categories, tickets, stats)', value: 'everything' },
          ),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('category')
      .setDescription('Manage ticket categories')
      .addSubcommand((sub) =>
        sub
          .setName('create')
          .setDescription('Create a ticket category')
          .addStringOption((o) => o.setName('name').setDescription('Category name').setRequired(true).setMaxLength(50))
          .addStringOption((o) => o.setName('description').setDescription('Short description').setMaxLength(100))
          .addStringOption((o) => o.setName('emoji').setDescription('Emoji for the category').setMaxLength(60))
          .addRoleOption((o) => o.setName('support_role').setDescription('Role pinged and given access'))
          .addChannelOption((o) =>
            o.setName('channel_category').setDescription('Category these tickets are created in').addChannelTypes(ChannelType.GuildCategory),
          )
          .addStringOption((o) =>
            o.setName('name_format').setDescription('e.g. order-{number} or {category}-{username}').setMaxLength(60),
          )
          .addStringOption((o) => o.setName('button_style').setDescription('Button color').addChoices(...STYLE_CHOICES)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('edit')
          .setDescription('Edit a ticket category')
          .addStringOption(categoryOption)
          .addStringOption((o) => o.setName('name').setDescription('New name').setMaxLength(50))
          .addStringOption((o) => o.setName('description').setDescription('New description').setMaxLength(100))
          .addStringOption((o) => o.setName('emoji').setDescription('New emoji').setMaxLength(60))
          .addRoleOption((o) => o.setName('support_role').setDescription('New support role'))
          .addChannelOption((o) =>
            o.setName('channel_category').setDescription('New channel category').addChannelTypes(ChannelType.GuildCategory),
          )
          .addStringOption((o) => o.setName('name_format').setDescription('New channel name format').setMaxLength(60))
          .addStringOption((o) => o.setName('button_style').setDescription('Button color').addChoices(...STYLE_CHOICES))
          .addStringOption((o) =>
            o
              .setName('clear')
              .setDescription('Remove an optional value')
              .addChoices(
                { name: 'Description', value: 'description' },
                { name: 'Emoji', value: 'emoji' },
                { name: 'Support role', value: 'support_role_id' },
                { name: 'Channel category', value: 'parent_id' },
                { name: 'Name format', value: 'name_format' },
              ),
          ),
      )
      .addSubcommand((sub) =>
        sub.setName('delete').setDescription('Delete a ticket category').addStringOption(categoryOption),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription('List ticket categories')),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('question')
      .setDescription('Manage the form shown when a ticket is opened')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Add a question to a category')
          .addStringOption(categoryOption)
          .addStringOption((o) => o.setName('label').setDescription('The question').setRequired(true).setMaxLength(45))
          .addBooleanOption((o) => o.setName('required').setDescription('Must it be answered? (default: yes)'))
          .addStringOption((o) =>
            o
              .setName('style')
              .setDescription('Answer size')
              .addChoices({ name: 'Short (one line)', value: 'short' }, { name: 'Paragraph', value: 'paragraph' }),
          )
          .addStringOption((o) => o.setName('placeholder').setDescription('Example answer text').setMaxLength(100))
          .addIntegerOption((o) =>
            o.setName('max_length').setDescription('Maximum answer length').setMinValue(1).setMaxValue(1000),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Remove a question from a category')
          .addStringOption(categoryOption)
          .addIntegerOption((o) =>
            o.setName('number').setDescription('Question number').setRequired(true).setMinValue(1).setMaxValue(5),
          ),
      )
      .addSubcommand((sub) =>
        sub.setName('list').setDescription('List the questions of a category').addStringOption(categoryOption),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('staff')
      .setDescription('Manage ticket staff roles')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Add a staff role')
          .addRoleOption((o) => o.setName('role').setDescription('Role to add').setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Remove a staff role')
          .addRoleOption((o) => o.setName('role').setDescription('Role to remove').setRequired(true)),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription('List staff roles')),
  );

/* ----------------------------------------------------------------- helpers */

function requireAdmin(interaction) {
  if (!isAdmin(interaction.member)) {
    throw new UserError('You need the **Manage Server** permission to use this command.');
  }
}

function findCategory(guildId, input) {
  const text = String(input ?? '').trim();
  let category = categoriesDb.getByName(guildId, text);
  if (!category && /^\d+$/.test(text)) category = categoriesDb.getById(guildId, Number(text));
  if (!category) {
    throw new UserError(`I could not find a ticket category called **${truncate(text, 60)}**. See \`/ticket category list\`.`);
  }
  return category;
}

function validateNameFormat(format) {
  const sample = format
    .replace(/\{number\}/gi, '0001')
    .replace(/\{username\}/gi, 'user')
    .replace(/\{category\}/gi, 'support')
    .replace(/\{user_id\}/gi, '1');
  if (!sanitizeChannelName(sample, '')) {
    throw new UserError('The name format must contain letters, numbers or a placeholder such as `{number}`.');
  }
  return format.toLowerCase();
}

function assertUsableRole(guild, role) {
  if (role.id === guild.id) throw new UserError('`@everyone` cannot be used here — please choose a specific role.');
  if (role.managed) throw new UserError('That role is managed by an integration or bot and cannot be used.');
}

/* ------------------------------------------------------------------- setup */

async function createStaffChannel(guild, name, parent, staffRoleIds, topic) {
  const overwrites = [
    { id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
    ...staffRoleIds.map((id) => ({
      id,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
    })),
  ];
  if (guild.members.me) {
    overwrites.push({
      id: guild.members.me.id,
      type: OverwriteType.Member,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }
  return guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: parent?.id,
    topic,
    permissionOverwrites: overwrites,
    reason: 'Ticket system setup',
  });
}

async function setup(interaction) {
  requireAdmin(interaction);
  await interaction.deferReply(EPHEMERAL);
  const guild = interaction.guild;
  const options = interaction.options;
  const changes = {};
  const done = [];

  const staffRole = options.getRole('staff_role');
  if (staffRole) {
    assertUsableRole(guild, staffRole);
    const current = settingsDb.getSettings(guild.id).staffRoleIds;
    if (!current.includes(staffRole.id)) changes.staffRoleIds = [...current, staffRole.id].slice(0, 15);
    done.push(`Staff role: ${staffRole}`);
  }

  const direct = [
    ['ticket_category', 'channels.ticketParentId', 'Ticket category'],
    ['logs_channel', 'channels.logChannelId', 'Logs channel'],
    ['transcript_channel', 'channels.transcriptChannelId', 'Transcript channel'],
    ['vouch_channel', 'channels.vouchChannelId', 'Vouch channel'],
  ];
  for (const [optionName, path, label] of direct) {
    const channel = options.getChannel(optionName);
    if (channel) {
      changes[path] = channel.id;
      done.push(`${label}: ${channel}`);
    }
  }
  if (Object.keys(changes).length > 0) settingsDb.setSettings(guild.id, changes);

  if (options.getBoolean('auto_create')) {
    const missing = missingBotPermissions(guild, [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles]);
    if (missing.length > 0) {
      throw new UserError(`I need **${missing.join(', ')}** to create channels for you.`);
    }
    const settings = settingsDb.getSettings(guild.id);
    const staffRoleIds = settings.staffRoleIds.filter((id) => guild.roles.cache.has(id));
    const created = {};

    if (!settings.channels.ticketParentId || !guild.channels.cache.has(settings.channels.ticketParentId)) {
      const category = await guild.channels.create({
        name: '🎫 Tickets',
        type: ChannelType.GuildCategory,
        reason: 'Ticket system setup',
      });
      created['channels.ticketParentId'] = category.id;
      done.push(`Created ticket category: **${category.name}**`);
    }

    const needsLogs = !settings.channels.logChannelId || !guild.channels.cache.has(settings.channels.logChannelId);
    const needsTranscripts =
      !settings.channels.transcriptChannelId || !guild.channels.cache.has(settings.channels.transcriptChannelId);
    if (needsLogs || needsTranscripts) {
      const staffCategory = await guild.channels.create({
        name: '📋 Ticket Staff',
        type: ChannelType.GuildCategory,
        permissionOverwrites: [{ id: guild.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] }],
        reason: 'Ticket system setup',
      });
      if (needsLogs) {
        const channel = await createStaffChannel(guild, 'ticket-logs', staffCategory, staffRoleIds, 'Ticket and staff activity log');
        created['channels.logChannelId'] = channel.id;
        done.push(`Created logs channel: ${channel}`);
      }
      if (needsTranscripts) {
        const channel = await createStaffChannel(guild, 'ticket-transcripts', staffCategory, staffRoleIds, 'Saved ticket transcripts');
        created['channels.transcriptChannelId'] = channel.id;
        done.push(`Created transcript channel: ${channel}`);
      }
    }
    if (Object.keys(created).length > 0) settingsDb.setSettings(guild.id, created);
  }

  const panelChannel = options.getChannel('panel_channel');
  if (panelChannel) {
    const message = await panelService.sendPanel(guild, panelChannel);
    done.push(`Posted the ticket panel in ${panelChannel} — [jump to it](${message.url})`);
  }

  if (done.length > 0) {
    await log(guild, 'settings_changed', { staffId: interaction.user.id, details: `Setup: ${truncate(done.join(' • '), 900)}` });
  }

  const settings = settingsDb.getSettings(guild.id);
  const next = [];
  if (settings.staffRoleIds.length === 0) next.push('Add a staff role: `/ticket setup staff_role:@Role`');
  if (!settings.channels.vouchChannelId) next.push('Set your vouch channel: `/ticket-config vouch-channel`');
  if (!settings.channels.logChannelId || !settings.channels.transcriptChannelId) {
    next.push('Create log and transcript channels automatically: `/ticket setup auto_create:True`');
  }
  if (panelsDb.list(guild.id).length === 0) next.push('Post your panel: `/ticket panel`');
  const { payment, roles } = settings;
  if (payment.enabled && !payment.paypal.details && !payment.cashapp.details) {
    next.push('Add your PayPal / Cash App details: `/ticket-config payment-details`');
  }
  if (!roles.memberRoleId && !roles.buyerRoleId) {
    next.push('Give a member role on join and a buyer role after a vouch: `/ticket-config roles`');
  }
  next.push('Customize everything: `/ticket settings`');
  next.push('Add categories and questions: `/ticket category create`, `/ticket question add`');

  const overview = dashboard.buildOverviewEmbed(guild).setTitle('🚀 Ticket Setup');
  overview.setDescription(
    (done.length ? `**Done**\n${done.map((line) => `✅ ${line}`).join('\n')}\n\n` : '') +
      `**Next steps**\n${next.map((line) => `• ${line}`).join('\n')}`,
  );
  const missingPermissions = missingBotPermissions(guild, [
    PermissionFlagsBits.ManageChannels,
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ManageWebhooks,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.ReadMessageHistory,
  ]);
  const extra = missingPermissions.length
    ? [embeds.warning(`I am missing these permissions, so some features will not work: **${missingPermissions.join(', ')}**.`)]
    : [];
  await interaction.editReply({ embeds: [overview, ...extra] });
}

/* ------------------------------------------------------------------- panel */

async function panel(interaction) {
  requireAdmin(interaction);
  await interaction.deferReply(EPHEMERAL);
  const channel = interaction.options.getChannel('channel') || interaction.channel;
  const message = await panelService.sendPanel(interaction.guild, channel);
  const settings = settingsDb.getSettings(interaction.guildId);
  const warnings = [];
  if (settings.staffRoleIds.length === 0) {
    warnings.push('No staff role is set yet, so only administrators can see new tickets. Use `/ticket staff add`.');
  }
  await interaction.editReply({
    embeds: [
      embeds.success(`Ticket panel posted in ${channel}. [Jump to it](${message.url})\nIt updates automatically when you change panel settings.`),
      ...warnings.map((text) => embeds.warning(text)),
    ],
  });
  await log(interaction.guild, 'staff_action', {
    staffId: interaction.user.id,
    channelId: channel.id,
    details: 'Posted a ticket panel',
  });
}

/* -------------------------------------------------------------- transcript */

async function transcript(interaction) {
  const guild = interaction.guild;
  const settings = settingsDb.getSettings(guild.id);
  const number = interaction.options.getInteger('ticket');

  const ticket = number ? ticketsDb.getByNumber(guild.id, number) : ticketsDb.getByChannel(interaction.channelId);
  if (!ticket) {
    throw new UserError(
      number
        ? `Ticket **#${ticketNumber(number)}** does not exist.`
        : 'Run this inside a ticket channel, or provide a ticket number.',
    );
  }
  if (!isStaff(interaction.member, settings, ticket)) {
    throw new UserError('Only ticket staff can view transcripts.');
  }
  await interaction.deferReply(EPHEMERAL);

  // Live channel still exists: generate a fresh transcript. Otherwise use the saved copy.
  const channel = ticket.status !== 'deleted' && ticket.channel_id ? guild.channels.cache.get(ticket.channel_id) : null;
  let result;
  let source;
  if (channel) {
    result = await transcripts.createTranscript({ guild, channel, ticket });
    source = 'Generated just now';
    await log(guild, 'transcript_generated', {
      ticket,
      staffId: interaction.user.id,
      details: `Requested with /ticket transcript • ${result.messageCount} message(s)`,
    });
  } else {
    result = transcripts.getSavedTranscript(ticket);
    if (!result) throw new UserError(`No transcript was saved for ticket **#${ticketNumber(ticket.number)}**.`);
    source = `Saved ${timestamp(result.createdAt, 'R')}`;
  }
  if (result.tooLarge) {
    throw new UserError('That transcript is too large to upload to Discord.');
  }
  await interaction.editReply({
    embeds: [
      embeds.info(
        `**Customer:** <@${ticket.user_id}> (${ticket.username})\n**Category:** ${ticket.category_name}\n` +
          `**Messages:** ${result.messageCount}\n**Source:** ${source}` +
          (result.messageUrl ? `\n[Open in transcript channel](${result.messageUrl})` : ''),
        `📄 Transcript • Ticket #${ticketNumber(ticket.number)}`,
      ),
    ],
    files: [transcripts.toAttachment(result)],
  });
}

/* -------------------------------------------------------------------- logs */

async function logs(interaction) {
  const guild = interaction.guild;
  const channel = interaction.options.getChannel('channel');

  if (channel) {
    requireAdmin(interaction);
    const missing = missingBotPermissions(
      guild,
      [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
      channel,
    );
    if (missing.length > 0) {
      throw new UserError(`I cannot post in ${channel} — I am missing: **${missing.join(', ')}**.`);
    }
    settingsDb.setSetting(guild.id, 'channels.logChannelId', channel.id);
    await respond(interaction, { embeds: [embeds.success(`Ticket logs will now be sent to ${channel}.`)] });
    await log(guild, 'settings_changed', { staffId: interaction.user.id, details: `Log channel set to ${channel}` });
    return;
  }

  const settings = settingsDb.getSettings(guild.id);
  if (!isStaff(interaction.member, settings)) throw new UserError('Only ticket staff can view logs.');
  const entries = logsDb.recent(guild.id, 15);
  const lines = entries.map((entry) => {
    const meta = LOG_TYPES[entry.type] || LOG_TYPES.staff_action;
    const parts = [`${timestamp(entry.created_at, 'R')} ${meta.emoji} **${meta.title}**`];
    if (entry.ticket_number) parts.push(`#${ticketNumber(entry.ticket_number)}`);
    if (entry.user_id) parts.push(`<@${entry.user_id}>`);
    if (entry.staff_id) parts.push(`by <@${entry.staff_id}>`);
    return parts.join(' • ');
  });
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('📋 Recent Ticket Activity')
    .setDescription(lines.length ? truncate(lines.join('\n'), 4000) : 'Nothing has been logged yet.')
    .setFooter({
      text: settings.channels.logChannelId
        ? 'Full details are posted in the log channel'
        : 'Tip: set a log channel with /ticket logs channel:#channel',
    });
  await respond(interaction, { embeds: [embed] });
}

/* ------------------------------------------------------------------- stats */

async function stats(interaction) {
  const guild = interaction.guild;
  const settings = settingsDb.getSettings(guild.id);
  if (!isStaff(interaction.member, settings)) throw new UserError('Only ticket staff can view statistics.');

  const staffUser = interaction.options.getUser('staff');
  if (staffUser) {
    const personal = ticketsDb.getStaffStats(guild.id, staffUser.id);
    const embed = new EmbedBuilder()
      .setColor(config.colors.brand)
      .setTitle('📊 Staff Statistics')
      .setDescription(`Ticket activity for ${staffUser}`)
      .setThumbnail(staffUser.displayAvatarURL({ size: 128 }))
      .addFields(
        { name: '🙋 Tickets claimed', value: String(personal.claimed), inline: true },
        { name: '✅ Orders completed', value: String(personal.completed), inline: true },
        { name: '🔒 Tickets closed', value: String(personal.closed), inline: true },
        { name: '⚡ Avg. first response', value: duration(personal.avgResponseMs), inline: true },
      )
      .setTimestamp(new Date());
    await respond(interaction, { embeds: [embed] });
    return;
  }

  const totals = ticketsDb.getStats(guild.id, interaction.client.user.id);
  const vouchRate = totals.completed > 0 ? `${Math.round((totals.vouches / totals.completed) * 100)}%` : 'N/A';
  const embed = new EmbedBuilder()
    .setColor(config.colors.brand)
    .setTitle('📊 Ticket Statistics')
    .setDescription(`Overview for **${guild.name}**`)
    .addFields(
      { name: '🎫 Total tickets', value: String(totals.total), inline: true },
      { name: '🟢 Currently open', value: String(totals.open), inline: true },
      { name: '🔒 Closed', value: String(totals.closed), inline: true },
      { name: '✅ Completed orders', value: String(totals.completed), inline: true },
      { name: '⭐ Vouches detected', value: `${totals.vouches} (${vouchRate} of orders)`, inline: true },
      { name: '⏳ Awaiting vouch', value: String(totals.awaitingVouch), inline: true },
      { name: '⚡ Avg. first response', value: duration(totals.avgResponseMs), inline: true },
      { name: '🏁 Avg. time to close', value: duration(totals.avgResolutionMs), inline: true },
      { name: '📈 New tickets', value: `${totals.last24h} in 24h • ${totals.last7d} in 7 days`, inline: true },
      {
        name: '🏆 Tickets handled by staff',
        value: totals.staff.length
          ? totals.staff.map((row, index) => `\`${index + 1}.\` <@${row.staff_id}> — **${row.handled}**`).join('\n')
          : 'No staff activity yet.',
        inline: true,
      },
      {
        name: '🗂️ By category',
        value: totals.byCategory.length
          ? totals.byCategory.map((row) => `${truncate(row.name, 40)} — **${row.total}**`).join('\n')
          : 'No tickets yet.',
        inline: true,
      },
    )
    .setFooter({ text: 'Handled = claimed, completed or closed by that staff member' })
    .setTimestamp(new Date());
  if (guild.iconURL()) embed.setThumbnail(guild.iconURL({ size: 128 }));
  await respond(interaction, { embeds: [embed] });
}

/* ------------------------------------------------------------------- reset */

async function reset(interaction) {
  requireAdmin(interaction);
  const scope = interaction.options.getString('scope', true);
  const everything = scope === 'everything';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`rst:${scope}`)
      .setLabel(everything ? 'Yes, reset everything' : 'Yes, reset settings')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('rst:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
  await respond(interaction, {
    embeds: [
      embeds.warning(
        everything
          ? 'This resets **all settings** and permanently deletes **every category, ticket record, saved transcript, ' +
              'log entry and statistic** for this server, and restarts ticket numbering at #0001.\n\n' +
              'Existing ticket channels are **not** deleted from Discord, but their buttons will stop working.'
          : 'This restores **all ticket settings** (panel design, messages, channels, staff roles, limits) to their ' +
              'defaults. Categories, tickets and statistics are kept.',
        '⚠️ Are you sure?',
      ),
    ],
    components: [row],
  });
}

/** Handles the reset confirmation buttons. */
async function handleComponent(interaction) {
  requireAdmin(interaction);
  const [, scope] = interaction.customId.split(':');
  const guild = interaction.guild;
  if (scope === 'cancel') {
    await interaction.update({ embeds: [embeds.info('Cancelled — nothing was reset.')], components: [] });
    return;
  }
  if (scope !== 'settings' && scope !== 'everything') throw new UserError('Unknown reset option.');

  await interaction.deferUpdate();
  // Log first so the record lands in the current log channel before it is unset.
  await log(guild, 'settings_changed', {
    staffId: interaction.user.id,
    details: scope === 'everything' ? 'Reset EVERYTHING (settings, categories, tickets, statistics)' : 'Reset all settings to defaults',
  });
  if (scope === 'everything') {
    ticketsDb.purgeGuild(guild.id);
    categoriesDb.removeAll(guild.id);
    panelsDb.removeAll(guild.id);
    settingsDb.resetSettings(guild.id);
    settingsDb.resetTicketCounter(guild.id);
  } else {
    settingsDb.resetSettings(guild.id);
    panelService.refreshPanelsSoon(guild);
  }
  await interaction.editReply({
    embeds: [
      embeds.success(
        scope === 'everything'
          ? 'Everything has been reset. Run `/ticket setup` to start again.'
          : 'All settings were restored to their defaults. Run `/ticket setup` to reconfigure.',
      ),
    ],
    components: [],
  });
}

/* -------------------------------------------------------------- categories */

async function categoryCreate(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const options = interaction.options;
  const name = options.getString('name', true).trim();
  if (!name) throw new UserError('Please provide a category name.');
  if (categoriesDb.count(guild.id) >= config.limits.maxCategories) {
    throw new UserError(`You can have up to ${config.limits.maxCategories} categories. Delete one first.`);
  }
  if (categoriesDb.getByName(guild.id, name)) throw new UserError(`A category called **${name}** already exists.`);

  const emoji = options.getString('emoji')?.trim() || null;
  if (emoji && !isValidEmoji(emoji)) {
    throw new UserError('That is not a valid emoji. Use a standard emoji or a custom one like `<:name:id>`.');
  }
  const role = options.getRole('support_role');
  if (role) assertUsableRole(guild, role);
  const nameFormat = options.getString('name_format');

  const category = categoriesDb.create(guild.id, {
    name,
    description: options.getString('description')?.trim() || null,
    emoji,
    button_style: options.getString('button_style') || 'secondary',
    support_role_id: role?.id ?? null,
    parent_id: options.getChannel('channel_category')?.id ?? null,
    name_format: nameFormat ? validateNameFormat(nameFormat.trim()) : null,
  });
  panelService.refreshPanelsSoon(guild);
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Created category **${category.name}**` });

  const tips = ['Add form questions with `/ticket question add`.'];
  const settings = settingsDb.getSettings(guild.id);
  if (categoriesDb.count(guild.id) > 1 && settings.panel.mode === 'button') {
    tips.push('People pick a category after clicking the panel button. Change the layout in `/ticket settings` → Panel button & layout.');
  }
  await respond(interaction, {
    embeds: [
      new EmbedBuilder()
        .setColor(config.colors.success)
        .setTitle(`✅ Category created: ${truncate(`${category.emoji ? `${category.emoji} ` : ''}${category.name}`, 200)}`)
        .setDescription(dashboard.describeCategory(category))
        .setFooter({ text: truncate(tips.join(' '), 2048) }),
    ],
  });
}

async function categoryEdit(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const options = interaction.options;
  const category = findCategory(guild.id, options.getString('category', true));
  const changes = {};

  const name = options.getString('name')?.trim();
  if (name && name.toLowerCase() !== category.name.toLowerCase()) {
    if (categoriesDb.getByName(guild.id, name)) throw new UserError(`A category called **${name}** already exists.`);
    changes.name = name;
  } else if (name) {
    changes.name = name;
  }
  const description = options.getString('description');
  if (description !== null) changes.description = description.trim() || null;
  const emoji = options.getString('emoji');
  if (emoji !== null) {
    if (!isValidEmoji(emoji)) throw new UserError('That is not a valid emoji. Use a standard emoji or a custom one like `<:name:id>`.');
    changes.emoji = emoji.trim();
  }
  const role = options.getRole('support_role');
  if (role) {
    assertUsableRole(guild, role);
    changes.support_role_id = role.id;
  }
  const parent = options.getChannel('channel_category');
  if (parent) changes.parent_id = parent.id;
  const nameFormat = options.getString('name_format');
  if (nameFormat !== null) changes.name_format = validateNameFormat(nameFormat.trim());
  const style = options.getString('button_style');
  if (style) changes.button_style = style;
  const clear = options.getString('clear');
  if (clear) changes[clear] = null;

  if (Object.keys(changes).length === 0) {
    throw new UserError('Choose at least one thing to change.');
  }
  const updated = categoriesDb.update(guild.id, category.id, changes);
  panelService.refreshPanelsSoon(guild);
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Edited category **${updated.name}**` });
  await respond(interaction, {
    embeds: [
      new EmbedBuilder()
        .setColor(config.colors.success)
        .setTitle(`✅ Category updated: ${truncate(`${updated.emoji ? `${updated.emoji} ` : ''}${updated.name}`, 200)}`)
        .setDescription(dashboard.describeCategory(updated)),
    ],
  });
}

async function categoryDelete(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const category = findCategory(guild.id, interaction.options.getString('category', true));
  categoriesDb.remove(guild.id, category.id);
  panelService.refreshPanelsSoon(guild);
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Deleted category **${category.name}**` });
  await respond(interaction, {
    embeds: [embeds.success(`Category **${category.name}** deleted. Existing tickets in it are not affected.`)],
  });
}

async function categoryList(interaction) {
  requireAdmin(interaction);
  const view = dashboard.buildCategoriesView(interaction.guild);
  await respond(interaction, { embeds: view.embeds });
}

/* --------------------------------------------------------------- questions */

async function questionAdd(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const options = interaction.options;
  const category = findCategory(guild.id, options.getString('category', true));
  if (category.questions.length >= config.limits.maxQuestionsPerCategory) {
    throw new UserError(`A category can have up to ${config.limits.maxQuestionsPerCategory} questions (a Discord limit). Remove one first.`);
  }
  const label = options.getString('label', true).trim();
  if (!label) throw new UserError('Please provide the question text.');
  const style = options.getString('style') || 'short';
  const question = {
    label: truncate(label, 45),
    required: options.getBoolean('required') ?? true,
    style,
    placeholder: options.getString('placeholder')?.trim() || null,
    max: options.getInteger('max_length') || (style === 'paragraph' ? 1000 : 200),
  };
  const updated = categoriesDb.update(guild.id, category.id, { questions: [...category.questions, question] });
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Added a question to **${category.name}**: ${question.label}` });
  await respond(interaction, {
    embeds: [
      embeds.success(
        `Question added to **${category.name}** (${updated.questions.length}/${config.limits.maxQuestionsPerCategory}).\n\n` +
          updated.questions.map((q, i) => `\`${i + 1}.\` ${q.label}${q.required ? ' *(required)*' : ''}`).join('\n'),
      ),
    ],
  });
}

async function questionRemove(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const category = findCategory(guild.id, interaction.options.getString('category', true));
  const position = parseInteger(interaction.options.getInteger('number', true), { min: 1, max: 5 });
  if (!position || position > category.questions.length) {
    throw new UserError(`**${category.name}** has ${category.questions.length} question(s). See \`/ticket question list\`.`);
  }
  const removed = category.questions[position - 1];
  const questions = category.questions.filter((_, index) => index !== position - 1);
  categoriesDb.update(guild.id, category.id, { questions });
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Removed a question from **${category.name}**: ${removed.label}` });
  await respond(interaction, { embeds: [embeds.success(`Removed question **${removed.label}** from **${category.name}**.`)] });
}

async function questionList(interaction) {
  requireAdmin(interaction);
  const category = findCategory(interaction.guildId, interaction.options.getString('category', true));
  const lines = category.questions.map(
    (q, i) =>
      `\`${i + 1}.\` **${q.label}**\n   ${q.style === 'paragraph' ? 'Paragraph' : 'Short'} • ` +
      `${q.required ? 'Required' : 'Optional'} • up to ${q.max} characters` +
      (q.placeholder ? `\n   Placeholder: *${truncate(q.placeholder, 80)}*` : ''),
  );
  await respond(interaction, {
    embeds: [
      embeds.info(
        lines.length ? lines.join('\n\n') : 'No questions yet. Tickets in this category open immediately.\nAdd one with `/ticket question add`.',
        `📝 Questions • ${truncate(category.name, 100)}`,
      ),
    ],
  });
}

/* ------------------------------------------------------------------- staff */

async function staffAdd(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const role = interaction.options.getRole('role', true);
  assertUsableRole(guild, role);
  const current = settingsDb.getSettings(guild.id).staffRoleIds;
  if (current.includes(role.id)) throw new UserError(`${role} is already a staff role.`);
  if (current.length >= 15) throw new UserError('You can have up to 15 staff roles.');
  settingsDb.setSetting(guild.id, 'staffRoleIds', [...current, role.id]);
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Added staff role ${role}` });
  await respond(interaction, {
    embeds: [embeds.success(`${role} is now a ticket staff role. It will have access to tickets opened from now on.`)],
  });
}

async function staffRemove(interaction) {
  requireAdmin(interaction);
  const guild = interaction.guild;
  const role = interaction.options.getRole('role', true);
  const current = settingsDb.getSettings(guild.id).staffRoleIds;
  if (!current.includes(role.id)) throw new UserError(`${role} is not a staff role.`);
  settingsDb.setSetting(guild.id, 'staffRoleIds', current.filter((id) => id !== role.id));
  logSoon(guild, 'settings_changed', { staffId: interaction.user.id, details: `Removed staff role ${role}` });
  await respond(interaction, {
    embeds: [embeds.success(`${role} is no longer a ticket staff role. Existing ticket channels keep their current permissions.`)],
  });
}

async function staffList(interaction) {
  requireAdmin(interaction);
  const view = dashboard.buildStaffView(interaction.guild);
  await respond(interaction, { embeds: view.embeds });
}

/* ------------------------------------------------------------------ router */

const HANDLERS = {
  setup,
  panel,
  settings: async (interaction) => {
    requireAdmin(interaction);
    await interaction.reply({ ...dashboard.buildHome(interaction.guild), ...EPHEMERAL });
  },
  transcript,
  logs,
  stats,
  reset,
  'category:create': categoryCreate,
  'category:edit': categoryEdit,
  'category:delete': categoryDelete,
  'category:list': categoryList,
  'question:add': questionAdd,
  'question:remove': questionRemove,
  'question:list': questionList,
  'staff:add': staffAdd,
  'staff:remove': staffRemove,
  'staff:list': staffList,
};

async function execute(interaction) {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(true);
  const handler = HANDLERS[group ? `${group}:${subcommand}` : subcommand];
  if (!handler) throw new UserError('That command is not available.');
  await handler(interaction);
}

async function autocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== 'category') return interaction.respond([]);
  const query = String(focused.value || '').toLowerCase();
  const choices = categoriesDb
    .list(interaction.guildId)
    .filter((category) => category.name.toLowerCase().includes(query))
    .slice(0, 25)
    .map((category) => ({ name: truncate(category.name, 100), value: truncate(category.name, 100) }));
  return interaction.respond(choices);
}

module.exports = { data, execute, autocomplete, handleComponent, requireAdmin, assertUsableRole, validateNameFormat };
});

/* ================================== MODULE: src/commands/ticketConfig.js == */

__define('src/commands/ticketConfig.js', (module, exports, require) => {
/**
 * /ticket-config - direct commands for every customisation.
 * These are shortcuts to the same settings as the /ticket settings dashboard.
 */

const {
  ChannelType,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const settingsDb = require('../database/settings');
const embeds = require('../utils/embeds');
const { UserError } = require('../utils/errors');
const { isAdmin, missingBotPermissions } = require('../utils/permissions');
const { parseColor, isValidUrl, isValidEmoji } = require('../utils/validators');
const { respond } = require('../utils/respond');
const { PLACEHOLDER_HELP } = require('../utils/placeholders');
const panelService = require('../services/panelService');
const { log } = require('../services/logService');
const roleService = require('../services/roleService');
const dashboard = require('../interactions/dashboard');
const { buildModal, BUTTON_STYLE_NAMES, PANEL_MODES } = require('../interactions/settingsSchema');
const { validateNameFormat } = require('./ticket');

const TARGETS = [
  { name: 'Ticket panel', value: 'panel' },
  { name: 'Ticket welcome message', value: 'welcome' },
  { name: 'Order complete message', value: 'order' },
];
const TARGET_LABELS = { panel: 'ticket panel', welcome: 'ticket welcome message', order: 'order complete message' };

const data = new SlashCommandBuilder()
  .setName('ticket-config')
  .setDescription('Customize the ticket system')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) => sub.setName('view').setDescription('Show the current configuration'))
  .addSubcommand((sub) => sub.setName('panel-text').setDescription('Edit the panel title, description, footer and author'))
  .addSubcommand((sub) => sub.setName('welcome-message').setDescription('Edit the message shown inside new tickets'))
  .addSubcommand((sub) => sub.setName('order-message').setDescription('Edit the Order Complete thank-you message'))
  .addSubcommand((sub) =>
    sub.setName('payment-details').setDescription('Set your PayPal / Cash App details and button names'),
  )
  .addSubcommand((sub) =>
    sub.setName('payment-message').setDescription('Edit the "How would you like to pay?" message in new tickets'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('roles')
      .setDescription('Roles given automatically: to new members, and to customers who vouch')
      .addRoleOption((o) => o.setName('member_role').setDescription('Given to everyone who joins the server'))
      .addRoleOption((o) => o.setName('buyer_role').setDescription('Given to a customer when their vouch is detected'))
      .addStringOption((o) =>
        o
          .setName('clear')
          .setDescription('Stop giving a role')
          .addChoices(
            { name: 'Member role', value: 'member' },
            { name: 'Buyer role', value: 'buyer' },
            { name: 'Both', value: 'both' },
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('color')
      .setDescription('Change an embed color')
      .addStringOption((o) => o.setName('target').setDescription('Which embed').setRequired(true).addChoices(...TARGETS))
      .addStringOption((o) => o.setName('hex').setDescription('Hex color, e.g. #5865F2').setRequired(true).setMaxLength(20)),
  )
  .addSubcommand((sub) =>
    sub
      .setName('images')
      .setDescription('Change embed images (type "none" to remove one)')
      .addStringOption((o) => o.setName('target').setDescription('Which embed').setRequired(true).addChoices(...TARGETS))
      .addStringOption((o) => o.setName('thumbnail').setDescription('Thumbnail image URL').setMaxLength(1000))
      .addStringOption((o) => o.setName('banner').setDescription('Large banner image URL').setMaxLength(1000))
      .addStringOption((o) => o.setName('author_icon').setDescription('Author icon URL (panel only)').setMaxLength(1000))
      .addStringOption((o) => o.setName('footer_icon').setDescription('Footer icon URL (panel only)').setMaxLength(1000)),
  )
  .addSubcommand((sub) =>
    sub
      .setName('button')
      .setDescription('Change the panel button and layout')
      .addStringOption((o) => o.setName('label').setDescription('Button text').setMaxLength(80))
      .addStringOption((o) => o.setName('emoji').setDescription('Button emoji ("none" to remove)').setMaxLength(60))
      .addStringOption((o) =>
        o
          .setName('style')
          .setDescription('Button color')
          .addChoices(...BUTTON_STYLE_NAMES.map((name) => ({ name: name[0].toUpperCase() + name.slice(1), value: name }))),
      )
      .addStringOption((o) =>
        o
          .setName('layout')
          .setDescription('How categories are shown')
          .addChoices(
            { name: 'Single button (category picker follows)', value: 'button' },
            { name: 'One button per category', value: 'buttons' },
            { name: 'Dropdown menu', value: 'dropdown' },
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('vouch-channel')
      .setDescription('Set the vouch channel (leave empty to disable)')
      .addChannelOption((o) =>
        o.setName('channel').setDescription('Vouch channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('logs-channel')
      .setDescription('Set the ticket logs channel (leave empty to disable)')
      .addChannelOption((o) => o.setName('channel').setDescription('Logs channel').addChannelTypes(ChannelType.GuildText)),
  )
  .addSubcommand((sub) =>
    sub
      .setName('transcript-channel')
      .setDescription('Set the transcript channel (leave empty to disable)')
      .addChannelOption((o) => o.setName('channel').setDescription('Transcript channel').addChannelTypes(ChannelType.GuildText)),
  )
  .addSubcommand((sub) =>
    sub
      .setName('ticket-category')
      .setDescription('Set the category new tickets are created in')
      .addChannelOption((o) =>
        o.setName('category').setDescription('Discord category').addChannelTypes(ChannelType.GuildCategory),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('autoclose')
      .setDescription('Change vouch timeout and automatic closing')
      .addIntegerOption((o) =>
        o.setName('vouch_timeout_hours').setDescription('Hours to wait for a vouch (0 = forever)').setMinValue(0).setMaxValue(720),
      )
      .addStringOption((o) =>
        o
          .setName('timeout_action')
          .setDescription('What happens when the vouch times out')
          .addChoices({ name: 'Close the ticket', value: 'close' }, { name: 'Keep it open for staff', value: 'keep' }),
      )
      .addIntegerOption((o) =>
        o.setName('close_delay_seconds').setDescription('Seconds between a vouch and closing').setMinValue(0).setMaxValue(3600),
      )
      .addIntegerOption((o) =>
        o.setName('delete_after_minutes').setDescription('Delete closed tickets after (0 = never)').setMinValue(0).setMaxValue(43200),
      )
      .addIntegerOption((o) =>
        o.setName('min_vouch_length').setDescription('Minimum characters for a vouch (0 = any)').setMinValue(0).setMaxValue(500),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('limits')
      .setDescription('Change ticket limits')
      .addIntegerOption((o) =>
        o.setName('max_open_tickets').setDescription('Open tickets per user (0 = unlimited)').setMinValue(0).setMaxValue(25),
      )
      .addIntegerOption((o) =>
        o.setName('cooldown_seconds').setDescription('Wait between opening tickets').setMinValue(0).setMaxValue(3600),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('naming')
      .setDescription('Change how ticket channels are named')
      .addStringOption((o) =>
        o.setName('format').setDescription('e.g. ticket-{number} or {category}-{username}').setRequired(true).setMaxLength(60),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('toggles')
      .setDescription('Turn behaviors on or off')
      .addBooleanOption((o) => o.setName('customers_can_close').setDescription('Customers may close their own ticket'))
      .addBooleanOption((o) => o.setName('ping_staff').setDescription('Ping the support role when a ticket opens'))
      .addBooleanOption((o) => o.setName('dm_transcript').setDescription('DM the customer a transcript on close'))
      .addBooleanOption((o) => o.setName('react_to_vouch').setDescription('React to detected vouches'))
      .addBooleanOption((o) => o.setName('ask_payment').setDescription('Ask how the customer wants to pay in new tickets'))
      .addBooleanOption((o) => o.setName('paypal_button').setDescription('Show the PayPal button'))
      .addBooleanOption((o) => o.setName('cashapp_button').setDescription('Show the Cash App button')),
  )
  .addSubcommand((sub) => sub.setName('permissions').setDescription('Choose what customers can do inside tickets'))
  .addSubcommand((sub) => sub.setName('placeholders').setDescription('List the placeholders you can use in messages'));

/* ----------------------------------------------------------------- helpers */

function requireAdmin(interaction) {
  if (!isAdmin(interaction.member)) {
    throw new UserError('You need the **Manage Server** permission to use this command.');
  }
}

async function saved(interaction, text, { panel = false, details } = {}) {
  if (panel) panelService.refreshPanelsSoon(interaction.guild);
  await respond(interaction, {
    embeds: [embeds.success(`${text}${panel ? '\nPosted panels are being updated.' : ''}`)],
  });
  await log(interaction.guild, 'settings_changed', { staffId: interaction.user.id, details: details || text });
}

/** Parses an image option: null = not provided, '' = remove, otherwise a validated URL. */
function imageOption(interaction, name) {
  const raw = interaction.options.getString(name);
  if (raw === null) return undefined;
  const value = raw.trim();
  if (!value || ['none', 'remove', 'clear', 'off'].includes(value.toLowerCase())) return null;
  if (!isValidUrl(value)) {
    throw new UserError(`**${name}** must be a direct image link starting with \`https://\`, or \`none\` to remove it.`);
  }
  return value;
}

async function setChannel(interaction, path, label, permissions) {
  const channel = interaction.options.getChannel(path === 'channels.ticketParentId' ? 'category' : 'channel');
  if (!channel) {
    settingsDb.setSetting(interaction.guildId, path, null);
    await saved(interaction, `${label} cleared.`);
    return;
  }
  if (permissions) {
    const missing = missingBotPermissions(interaction.guild, permissions, channel);
    if (missing.length > 0) {
      throw new UserError(`I cannot use ${channel} — I am missing: **${missing.join(', ')}**.`);
    }
  }
  settingsDb.setSetting(interaction.guildId, path, channel.id);
  await saved(interaction, `${label} set to ${channel}.`);
}

/* ---------------------------------------------------------------- handlers */

const HANDLERS = {
  view: async (interaction) => {
    await respond(interaction, { embeds: [dashboard.buildOverviewEmbed(interaction.guild)] });
  },

  'panel-text': (interaction) => interaction.showModal(buildModal('panel_text', interaction.guildId)),
  'welcome-message': (interaction) => interaction.showModal(buildModal('welcome', interaction.guildId)),
  'order-message': (interaction) => interaction.showModal(buildModal('order', interaction.guildId)),
  'payment-details': (interaction) => interaction.showModal(buildModal('payment_methods', interaction.guildId)),
  'payment-message': (interaction) => interaction.showModal(buildModal('payment_prompt', interaction.guildId)),

  roles: async (interaction) => {
    const guild = interaction.guild;
    const memberRole = interaction.options.getRole('member_role');
    const buyerRole = interaction.options.getRole('buyer_role');
    const clear = interaction.options.getString('clear');
    const changes = {};
    if (clear === 'member' || clear === 'both') changes['roles.memberRoleId'] = null;
    if (clear === 'buyer' || clear === 'both') changes['roles.buyerRoleId'] = null;
    if (memberRole) {
      roleService.assertSafeChoice(guild, memberRole);
      changes['roles.memberRoleId'] = memberRole.id;
    }
    if (buyerRole) {
      roleService.assertSafeChoice(guild, buyerRole);
      changes['roles.buyerRoleId'] = buyerRole.id;
    }
    if (Object.keys(changes).length === 0) {
      await interaction.reply({ ...dashboard.buildView(guild, 'roles'), flags: MessageFlags.Ephemeral });
      return;
    }
    const { roles } = settingsDb.setSettings(guild.id, changes);
    const show = (id) => (id ? `<@&${id}>` : 'not set');
    const warnings = [roles.memberRoleId, roles.buyerRoleId]
      .filter(Boolean)
      .map((id) => [id, roleService.roleProblem(guild, id)])
      .filter(([, problem]) => problem)
      .map(([id, problem]) => `\n⚠️ I cannot give out <@&${id}> yet: ${problem}.`);
    if (roles.memberRoleId && !roleService.canSeeJoins(interaction.client)) {
      warnings.push(
        '\n⚠️ Turn on **Server Members Intent** (Discord Developer Portal → your application → Bot) and restart ' +
          'the bot, otherwise I am not told when people join.',
      );
    }
    await saved(
      interaction,
      'Automatic roles updated.\n' +
        `• New members get: ${show(roles.memberRoleId)}\n• Customers who vouch get: ${show(roles.buyerRoleId)}` +
        warnings.join(''),
      { details: `Automatic roles: member ${show(roles.memberRoleId)}, buyer ${show(roles.buyerRoleId)}` },
    );
  },

  color: async (interaction) => {
    const target = interaction.options.getString('target', true);
    const color = parseColor(interaction.options.getString('hex', true));
    if (!color) throw new UserError('That is not a valid hex color. Example: `#5865F2`.');
    settingsDb.setSetting(interaction.guildId, `${target}.color`, color);
    await saved(interaction, `The ${TARGET_LABELS[target]} color is now \`${color}\`.`, { panel: target === 'panel' });
  },

  images: async (interaction) => {
    const target = interaction.options.getString('target', true);
    const changes = {};
    const thumbnail = imageOption(interaction, 'thumbnail');
    const banner = imageOption(interaction, 'banner');
    const authorIcon = imageOption(interaction, 'author_icon');
    const footerIcon = imageOption(interaction, 'footer_icon');
    if (thumbnail !== undefined) changes[`${target}.thumbnail`] = thumbnail;
    if (banner !== undefined) changes[`${target}.image`] = banner;
    if (target === 'panel') {
      if (authorIcon !== undefined) changes['panel.authorIcon'] = authorIcon;
      if (footerIcon !== undefined) changes['panel.footerIcon'] = footerIcon;
    } else if (authorIcon !== undefined || footerIcon !== undefined) {
      throw new UserError('Author and footer icons are only available on the ticket panel.');
    }
    if (Object.keys(changes).length === 0) throw new UserError('Provide at least one image URL, or `none` to remove one.');
    settingsDb.setSettings(interaction.guildId, changes);
    await saved(interaction, `Images updated for the ${TARGET_LABELS[target]}.`, { panel: target === 'panel' });
  },

  button: async (interaction) => {
    const options = interaction.options;
    const changes = {};
    const label = options.getString('label');
    if (label !== null) {
      if (!label.trim()) throw new UserError('The button label cannot be empty.');
      changes['panel.buttonLabel'] = label.trim();
    }
    const emoji = options.getString('emoji');
    if (emoji !== null) {
      const value = emoji.trim();
      if (['none', 'remove', 'clear'].includes(value.toLowerCase())) changes['panel.buttonEmoji'] = null;
      else if (isValidEmoji(value)) changes['panel.buttonEmoji'] = value;
      else throw new UserError('That is not a valid emoji. Use a standard emoji or a custom one like `<:name:id>`.');
    }
    const style = options.getString('style');
    if (style && BUTTON_STYLE_NAMES.includes(style)) changes['panel.buttonStyle'] = style;
    const layout = options.getString('layout');
    if (layout && PANEL_MODES.includes(layout)) changes['panel.mode'] = layout;
    if (Object.keys(changes).length === 0) throw new UserError('Choose at least one thing to change.');
    settingsDb.setSettings(interaction.guildId, changes);
    await saved(interaction, 'Panel button updated.', { panel: true });
  },

  'vouch-channel': (interaction) =>
    setChannel(interaction, 'channels.vouchChannelId', 'Vouch channel', [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
    ]),
  'logs-channel': (interaction) =>
    setChannel(interaction, 'channels.logChannelId', 'Logs channel', [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
    ]),
  'transcript-channel': (interaction) =>
    setChannel(interaction, 'channels.transcriptChannelId', 'Transcript channel', [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AttachFiles,
    ]),
  'ticket-category': (interaction) => setChannel(interaction, 'channels.ticketParentId', 'Ticket category', null),

  autoclose: async (interaction) => {
    const options = interaction.options;
    const map = [
      ['vouch_timeout_hours', 'auto.vouchTimeoutHours', (o) => o.getInteger('vouch_timeout_hours')],
      ['timeout_action', 'auto.vouchTimeoutAction', (o) => o.getString('timeout_action')],
      ['close_delay_seconds', 'auto.vouchCloseDelaySeconds', (o) => o.getInteger('close_delay_seconds')],
      ['delete_after_minutes', 'auto.deleteAfterCloseMinutes', (o) => o.getInteger('delete_after_minutes')],
      ['min_vouch_length', 'auto.vouchMinLength', (o) => o.getInteger('min_vouch_length')],
    ];
    const changes = {};
    for (const [, path, read] of map) {
      const value = read(options);
      if (value !== null && value !== undefined) changes[path] = value;
    }
    if (Object.keys(changes).length === 0) throw new UserError('Choose at least one thing to change.');
    const settings = settingsDb.setSettings(interaction.guildId, changes);
    const { auto } = settings;
    await saved(
      interaction,
      'Automatic closing updated.\n' +
        `• Vouch timeout: **${auto.vouchTimeoutHours > 0 ? `${auto.vouchTimeoutHours}h` : 'none'}** → ${auto.vouchTimeoutAction}\n` +
        `• Close after vouch: **${auto.vouchCloseDelaySeconds}s**\n` +
        `• Delete closed tickets: **${auto.deleteAfterCloseMinutes > 0 ? `after ${auto.deleteAfterCloseMinutes} min` : 'never'}**\n` +
        `• Minimum vouch length: **${auto.vouchMinLength || 'any'}**`,
      { details: 'Automatic closing settings updated' },
    );
  },

  limits: async (interaction) => {
    const changes = {};
    const max = interaction.options.getInteger('max_open_tickets');
    const cooldown = interaction.options.getInteger('cooldown_seconds');
    if (max !== null) changes['limits.maxOpenPerUser'] = max;
    if (cooldown !== null) changes['limits.createCooldownSeconds'] = cooldown;
    if (Object.keys(changes).length === 0) throw new UserError('Choose at least one thing to change.');
    const { limits } = settingsDb.setSettings(interaction.guildId, changes);
    await saved(
      interaction,
      `Limits updated: **${limits.maxOpenPerUser || 'unlimited'}** open ticket(s) per user, **${limits.createCooldownSeconds}s** cooldown.`,
    );
  },

  naming: async (interaction) => {
    const format = validateNameFormat(interaction.options.getString('format', true).trim());
    settingsDb.setSetting(interaction.guildId, 'naming', format);
    await saved(interaction, `New ticket channels will be named \`${format}\`.`);
  },

  toggles: async (interaction) => {
    const map = {
      customers_can_close: 'behavior.customerCanClose',
      ping_staff: 'behavior.pingStaff',
      dm_transcript: 'behavior.dmTranscript',
      react_to_vouch: 'behavior.reactToVouch',
      ask_payment: 'payment.enabled',
      paypal_button: 'payment.paypal.enabled',
      cashapp_button: 'payment.cashapp.enabled',
    };
    const changes = {};
    for (const [option, path] of Object.entries(map)) {
      const value = interaction.options.getBoolean(option);
      if (value !== null) changes[path] = value;
    }
    if (Object.keys(changes).length === 0) throw new UserError('Choose at least one toggle to change.');
    const { behavior, payment } = settingsDb.setSettings(interaction.guildId, changes);
    const flag = (value) => (value ? '✅ On' : '❌ Off');
    await saved(
      interaction,
      'Behavior updated.\n' +
        `• Customers can close: ${flag(behavior.customerCanClose)}\n• Ping staff on open: ${flag(behavior.pingStaff)}\n` +
        `• DM transcript: ${flag(behavior.dmTranscript)}\n• React to vouches: ${flag(behavior.reactToVouch)}\n` +
        `• Ask how they want to pay: ${flag(payment.enabled)}\n` +
        `• ${payment.paypal.label} button: ${flag(payment.paypal.enabled)}\n` +
        `• ${payment.cashapp.label} button: ${flag(payment.cashapp.enabled)}`,
      { details: 'Behavior toggles updated' },
    );
  },

  permissions: async (interaction) => {
    await interaction.reply({ ...dashboard.buildView(interaction.guild, 'permissions'), flags: MessageFlags.Ephemeral });
  },

  placeholders: async (interaction) => {
    await respond(interaction, {
      embeds: [
        embeds.info(
          'Use these anywhere in the panel, welcome, order complete and vouch confirmation messages:\n\n' +
            '`{user}` — mentions the customer\n`{username}` — customer username\n`{user_id}` — customer ID\n' +
            '`{server}` — server name\n`{category}` — ticket category\n`{ticket_number}` — e.g. 0042\n' +
            '`{vouch_channel}` — mentions the vouch channel\n`{staff}` — staff member who completed the order\n' +
            '`{claimed_by}` — staff member who claimed the ticket\n`{member_count}` — server member count\n\n' +
            '**Channel name format:** `{number}` `{username}` `{category}` `{user_id}`\n\n' +
            `Quick copy: ${PLACEHOLDER_HELP}`,
          '🧩 Placeholders',
        ),
      ],
    });
  },
};

async function execute(interaction) {
  requireAdmin(interaction);
  const handler = HANDLERS[interaction.options.getSubcommand(true)];
  if (!handler) throw new UserError('That command is not available.');
  await handler(interaction);
}

module.exports = { data, execute };
});

/* ======================================= MODULE: src/commands/webhook.js == */

__define('src/commands/webhook.js', (module, exports, require) => {
/**
 * /webhook - create, edit, delete, list and send through webhooks.
 * Completely independent of the ticket system.
 *
 * Security model:
 *  - Only administrators and configured "webhook manager" roles may use it.
 *  - Only webhooks created through this bot can be managed.
 *  - Webhook URLs / tokens are never displayed and never stored in the database.
 */

const {
  ActionRowBuilder,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const config = require('../config');
const webhooksDb = require('../database/webhooks');
const settingsDb = require('../database/settings');
const embeds = require('../utils/embeds');
const cooldowns = require('../utils/cooldowns');
const { UserError, getDiscordCode } = require('../utils/errors');
const { isAdmin, canManageWebhooks, missingBotPermissions } = require('../utils/permissions');
const {
  parseColor,
  colorToInt,
  isValidUrl,
  isPublicUrl,
  truncate,
  unescapeNewlines,
  validateWebhookName,
} = require('../utils/validators');
const { timestamp } = require('../utils/format');
const { respond } = require('../utils/respond');
const { log } = require('../services/logService');

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const WEBHOOK_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const MAX_AVATAR_BYTES = 8 * 1024 * 1024;

/** Extra /webhook send options waiting for their composer modal: key -> { options, expires }. */
const pendingSends = new Map();

const webhookOption = (option) =>
  option.setName('webhook').setDescription('The webhook').setRequired(true).setAutocomplete(true);

const data = new SlashCommandBuilder()
  .setName('webhook')
  .setDescription('Create and manage webhooks')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageWebhooks)
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName('create')
      .setDescription('Create a webhook in a channel')
      .addChannelOption((o) =>
        o.setName('channel').setDescription('Channel for the webhook').setRequired(true).addChannelTypes(...WEBHOOK_CHANNEL_TYPES),
      )
      .addStringOption((o) => o.setName('name').setDescription('Webhook name').setRequired(true).setMaxLength(80))
      .addStringOption((o) => o.setName('avatar_url').setDescription('Profile picture image URL').setMaxLength(1000))
      .addAttachmentOption((o) => o.setName('avatar').setDescription('Or upload a profile picture')),
  )
  .addSubcommand((sub) =>
    sub.setName('delete').setDescription('Delete a webhook').addStringOption(webhookOption),
  )
  .addSubcommand((sub) => sub.setName('list').setDescription('List webhooks created with this bot'))
  .addSubcommand((sub) =>
    sub
      .setName('edit')
      .setDescription('Edit a webhook name, profile picture or channel')
      .addStringOption(webhookOption)
      .addStringOption((o) => o.setName('name').setDescription('New name').setMaxLength(80))
      .addStringOption((o) => o.setName('avatar_url').setDescription('New profile picture URL').setMaxLength(1000))
      .addAttachmentOption((o) => o.setName('avatar').setDescription('Or upload a new profile picture'))
      .addChannelOption((o) =>
        o.setName('channel').setDescription('Move to another channel').addChannelTypes(...WEBHOOK_CHANNEL_TYPES),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('send')
      .setDescription('Send a message or embed through a webhook')
      .addStringOption(webhookOption)
      .addStringOption((o) => o.setName('content').setDescription('Message text (use \\n for a new line)').setMaxLength(2000))
      .addStringOption((o) => o.setName('title').setDescription('Embed title').setMaxLength(256))
      .addStringOption((o) => o.setName('description').setDescription('Embed description (use \\n for a new line)').setMaxLength(4000))
      .addStringOption((o) => o.setName('color').setDescription('Embed color, e.g. #5865F2').setMaxLength(20))
      .addStringOption((o) => o.setName('footer').setDescription('Embed footer').setMaxLength(2048))
      .addStringOption((o) => o.setName('thumbnail').setDescription('Embed thumbnail image URL').setMaxLength(1000))
      .addStringOption((o) => o.setName('image').setDescription('Embed banner image URL').setMaxLength(1000))
      .addStringOption((o) => o.setName('username').setDescription('Override the name for this message').setMaxLength(80))
      .addStringOption((o) => o.setName('avatar_url').setDescription('Override the picture for this message').setMaxLength(1000)),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('access')
      .setDescription('Choose which roles can manage webhooks')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Allow a role to use /webhook')
          .addRoleOption((o) => o.setName('role').setDescription('Role to allow').setRequired(true)),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Stop a role using /webhook')
          .addRoleOption((o) => o.setName('role').setDescription('Role to remove').setRequired(true)),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription('List roles that can use /webhook')),
  );

/* ----------------------------------------------------------------- helpers */

function requireAccess(interaction) {
  const settings = settingsDb.getSettings(interaction.guildId);
  if (!canManageWebhooks(interaction.member, settings)) {
    throw new UserError('You are not allowed to manage webhooks. An administrator can grant access with `/webhook access add`.');
  }
}

function requireBotPermission(guild, channel) {
  const missing = missingBotPermissions(guild, [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ManageWebhooks], channel);
  if (missing.length > 0) {
    throw new UserError(`I am missing **${missing.join(', ')}** in ${channel}.`);
  }
}

/** Resolves the avatar from the URL or attachment option. Returns undefined when neither was given. */
function resolveAvatar(interaction) {
  const attachment = interaction.options.getAttachment('avatar');
  const url = interaction.options.getString('avatar_url');
  if (attachment) {
    if (!(attachment.contentType || '').startsWith('image/')) throw new UserError('The uploaded avatar must be an image.');
    if (attachment.size > MAX_AVATAR_BYTES) throw new UserError('The uploaded avatar must be smaller than 8 MB.');
    return attachment.url;
  }
  if (url !== null && url !== undefined) {
    if (!isPublicUrl(url)) throw new UserError('The avatar URL must be a public image link starting with `https://`.');
    return url.trim();
  }
  return undefined;
}

/** Looks up a registered webhook and fetches the live webhook from Discord. */
async function fetchManagedWebhook(interaction, id) {
  const record = /^\d{17,20}$/.test(id) ? webhooksDb.get(interaction.guildId, id) : null;
  if (!record) {
    throw new UserError('I could not find that webhook. Pick one from the list that appears as you type, or see `/webhook list`.');
  }
  try {
    const webhook = await interaction.client.fetchWebhook(record.id);
    if (webhook.guildId && webhook.guildId !== interaction.guildId) {
      throw new UserError('That webhook does not belong to this server.');
    }
    return { record, webhook };
  } catch (error) {
    if (getDiscordCode(error) === 10015) {
      webhooksDb.remove(record.id);
      throw new UserError(`The webhook **${record.name}** was deleted in Discord, so I removed it from the list.`);
    }
    throw error;
  }
}

function avatarFailure(error) {
  if (error && error.isUserError) return error;
  const code = getDiscordCode(error);
  if (code === 50035 || (error && /image|avatar|fetch|ENOTFOUND|ECONN/i.test(String(error.message)))) {
    return new UserError('I could not use that profile picture. Use a direct link to a PNG, JPG or GIF under 8 MB.');
  }
  return error;
}

/* ------------------------------------------------------------------ create */

async function create(interaction) {
  const guild = interaction.guild;
  const channel = interaction.options.getChannel('channel', true);
  const name = interaction.options.getString('name', true).trim();
  const nameError = validateWebhookName(name);
  if (nameError) throw new UserError(nameError);
  if (!WEBHOOK_CHANNEL_TYPES.includes(channel.type) || typeof channel.createWebhook !== 'function') {
    throw new UserError('Webhooks can only be created in text or announcement channels.');
  }
  requireBotPermission(guild, channel);
  const avatar = resolveAvatar(interaction);

  await interaction.deferReply(EPHEMERAL);
  let webhook;
  try {
    webhook = await channel.createWebhook({
      name,
      avatar,
      reason: `Created by ${interaction.user.username} via /webhook create`,
    });
  } catch (error) {
    throw avatar ? avatarFailure(error) : error;
  }
  webhooksDb.add({ id: webhook.id, guildId: guild.id, channelId: channel.id, name, createdBy: interaction.user.id });

  await interaction.editReply({
    embeds: [
      embeds.success(
        `Webhook **${name}** created in ${channel}.\nSend a message with \`/webhook send\`.`,
        '🪝 Webhook Created',
      ),
    ],
  });
  await log(guild, 'webhook_created', {
    staffId: interaction.user.id,
    channelId: channel.id,
    details: `Name: **${name}**\nWebhook ID: \`${webhook.id}\``,
  });
}

/* ------------------------------------------------------------------ delete */

async function remove(interaction) {
  await interaction.deferReply(EPHEMERAL);
  const { record, webhook } = await fetchManagedWebhook(interaction, interaction.options.getString('webhook', true));
  await webhook.delete(`Deleted by ${interaction.user.username} via /webhook delete`);
  webhooksDb.remove(record.id);
  await interaction.editReply({ embeds: [embeds.success(`Webhook **${record.name}** deleted.`)] });
  await log(interaction.guild, 'webhook_deleted', {
    staffId: interaction.user.id,
    channelId: record.channel_id,
    details: `Name: **${record.name}**\nWebhook ID: \`${record.id}\``,
  });
}

/* -------------------------------------------------------------------- list */

async function list(interaction) {
  await interaction.deferReply(EPHEMERAL);
  const guild = interaction.guild;
  let records = webhooksDb.list(guild.id);

  // Drop webhooks that were deleted directly in Discord.
  try {
    const live = await guild.fetchWebhooks();
    for (const record of records) {
      const current = live.get(record.id);
      if (!current) webhooksDb.remove(record.id);
      else if (current.channelId !== record.channel_id || current.name !== record.name) {
        webhooksDb.update(record.id, { name: current.name, channelId: current.channelId });
      }
    }
    records = webhooksDb.list(guild.id);
  } catch {
    /* Without Manage Webhooks server-wide we simply show the saved list. */
  }

  const embed = new EmbedBuilder().setColor(config.colors.brand).setTitle(`🪝 Webhooks (${records.length})`);
  if (records.length === 0) {
    embed.setDescription('No webhooks yet. Create one with `/webhook create`.');
  } else {
    embed.setDescription(
      truncate(
        records
          .map(
            (record, index) =>
              `\`${index + 1}.\` **${truncate(record.name, 80)}** — <#${record.channel_id}>\n` +
              `   Created ${timestamp(record.created_at, 'R')}${record.created_by ? ` by <@${record.created_by}>` : ''}`,
          )
          .join('\n'),
        4000,
      ),
    );
    embed.setFooter({ text: 'Webhook URLs are never shown, to keep them secure' });
  }
  await interaction.editReply({ embeds: [embed] });
}

/* -------------------------------------------------------------------- edit */

async function edit(interaction) {
  const guild = interaction.guild;
  const options = interaction.options;
  const name = options.getString('name')?.trim();
  const channel = options.getChannel('channel');
  const avatar = resolveAvatar(interaction);
  if (!name && !channel && avatar === undefined) throw new UserError('Choose at least one thing to change.');
  if (name) {
    const nameError = validateWebhookName(name);
    if (nameError) throw new UserError(nameError);
  }
  if (channel) requireBotPermission(guild, channel);

  await interaction.deferReply(EPHEMERAL);
  const { record, webhook } = await fetchManagedWebhook(interaction, options.getString('webhook', true));
  const changes = { reason: `Edited by ${interaction.user.username} via /webhook edit` };
  if (name) changes.name = name;
  if (avatar !== undefined) changes.avatar = avatar;
  if (channel) changes.channel = channel.id;
  try {
    await webhook.edit(changes);
  } catch (error) {
    throw avatar ? avatarFailure(error) : error;
  }
  webhooksDb.update(record.id, { name: name || undefined, channelId: channel?.id });

  const summary = [];
  if (name) summary.push(`Name → **${name}**`);
  if (avatar !== undefined) summary.push('Profile picture updated');
  if (channel) summary.push(`Moved to ${channel}`);
  await interaction.editReply({ embeds: [embeds.success(`Webhook **${record.name}** updated.\n• ${summary.join('\n• ')}`)] });
  await log(guild, 'webhook_edited', {
    staffId: interaction.user.id,
    channelId: channel?.id ?? record.channel_id,
    details: `Webhook: **${record.name}** (\`${record.id}\`)\n${summary.join(' • ')}`,
  });
}

/* -------------------------------------------------------------------- send */

function validateSendInput(input) {
  const cleaned = {};
  const text = (value) => (typeof value === 'string' && value.trim() ? unescapeNewlines(value.trim()) : null);

  cleaned.content = text(input.content);
  cleaned.title = text(input.title);
  cleaned.description = text(input.description);
  cleaned.footer = text(input.footer);
  if (cleaned.content && cleaned.content.length > 2000) throw new UserError('Message text can be at most 2000 characters.');
  if (cleaned.title && cleaned.title.length > 256) throw new UserError('Embed titles can be at most 256 characters.');
  if (cleaned.description && cleaned.description.length > 4096) throw new UserError('Embed descriptions can be at most 4096 characters.');
  if (cleaned.footer && cleaned.footer.length > 2048) throw new UserError('Embed footers can be at most 2048 characters.');

  cleaned.color = null;
  if (input.color && input.color.trim()) {
    cleaned.color = parseColor(input.color);
    if (!cleaned.color) throw new UserError('That is not a valid hex color. Example: `#5865F2`.');
  }
  for (const key of ['thumbnail', 'image', 'avatarUrl']) {
    const value = typeof input[key] === 'string' ? input[key].trim() : '';
    if (value && !isValidUrl(value)) {
      throw new UserError(`**${key === 'avatarUrl' ? 'avatar_url' : key}** must be a link starting with \`https://\`.`);
    }
    cleaned[key] = value || null;
  }
  cleaned.username = text(input.username);
  if (cleaned.username) {
    const nameError = validateWebhookName(cleaned.username);
    if (nameError) throw new UserError(nameError);
  }

  const hasEmbed = Boolean(cleaned.title || cleaned.description || cleaned.image || cleaned.thumbnail || cleaned.footer);
  if (!cleaned.content && !hasEmbed) {
    throw new UserError('Provide some message text or at least one embed field (title, description or image).');
  }
  const total =
    (cleaned.title?.length || 0) + (cleaned.description?.length || 0) + (cleaned.footer?.length || 0);
  if (total > 6000) throw new UserError('The embed is too long. Title, description and footer together can be at most 6000 characters.');
  return { ...cleaned, hasEmbed };
}

async function deliver(interaction, webhookId, input) {
  const message = validateSendInput(input);
  const wait = cooldowns.hit(`webhook-send:${interaction.user.id}`, 3000);
  if (wait > 0) throw new UserError('You are sending webhook messages too quickly. Please wait a few seconds.');

  const { record, webhook } = await fetchManagedWebhook(interaction, webhookId);
  if (!webhook.token) {
    throw new UserError('I cannot send through that webhook because I did not create it. Create a new one with `/webhook create`.');
  }

  const payload = {
    // Only people who could ping everyone themselves may do it through a webhook.
    allowedMentions: {
      parse: interaction.member.permissions.has(PermissionFlagsBits.MentionEveryone)
        ? ['users', 'roles', 'everyone']
        : ['users'],
    },
  };
  if (message.content) payload.content = message.content;
  if (message.hasEmbed) {
    const embed = new EmbedBuilder().setColor(colorToInt(message.color, config.colors.brand));
    if (message.title) embed.setTitle(message.title);
    if (message.description) embed.setDescription(message.description);
    if (message.footer) embed.setFooter({ text: message.footer });
    if (message.thumbnail) embed.setThumbnail(message.thumbnail);
    if (message.image) embed.setImage(message.image);
    payload.embeds = [embed];
  }
  if (message.username) payload.username = message.username;
  if (message.avatarUrl) payload.avatarURL = message.avatarUrl;

  const sent = await webhook.send(payload);
  const link =
    sent?.id && record.channel_id
      ? `https://discord.com/channels/${interaction.guildId}/${sent.channel_id ?? sent.channelId ?? record.channel_id}/${sent.id}`
      : null;
  await respond(interaction, {
    embeds: [embeds.success(`Sent through **${record.name}** in <#${record.channel_id}>.${link ? ` [Jump to message](${link})` : ''}`)],
  });
  await log(interaction.guild, 'webhook_sent', {
    staffId: interaction.user.id,
    channelId: record.channel_id,
    details: `Webhook: **${record.name}**${link ? ` • [Message](${link})` : ''}`,
  });
}

async function send(interaction) {
  const options = interaction.options;
  const webhookId = options.getString('webhook', true);
  const input = {
    content: options.getString('content'),
    title: options.getString('title'),
    description: options.getString('description'),
    color: options.getString('color'),
    footer: options.getString('footer'),
    thumbnail: options.getString('thumbnail'),
    image: options.getString('image'),
    username: options.getString('username'),
    avatarUrl: options.getString('avatar_url'),
  };

  // Nothing to send yet: open the composer so multi-line messages are easy to write.
  if (!input.content && !input.title && !input.description && !input.image) {
    const record = /^\d{17,20}$/.test(webhookId) ? webhooksDb.get(interaction.guildId, webhookId) : null;
    if (!record) {
      throw new UserError('I could not find that webhook. Pick one from the list that appears as you type, or see `/webhook list`.');
    }
    // Validate the extras now so mistakes surface before the user writes their message.
    validateSendInput({ ...input, content: 'x' });
    const key = `${interaction.user.id}:${webhookId}`;
    pendingSends.set(key, { input, expires: Date.now() + 15 * 60 * 1000 });

    const field = (id, label, style, max, placeholder) =>
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId(id)
          .setLabel(label)
          .setStyle(style)
          .setRequired(false)
          .setMaxLength(max)
          .setPlaceholder(placeholder),
      );
    const modal = new ModalBuilder()
      .setCustomId(`whm:send:${webhookId}`)
      .setTitle(truncate(`Send via ${record.name}`, 45))
      .addComponents(
        field('content', 'Message text (optional)', TextInputStyle.Paragraph, 2000, 'Plain text shown above the embed'),
        field('title', 'Embed title (optional)', TextInputStyle.Short, 256, 'Announcement'),
        field('description', 'Embed description (optional)', TextInputStyle.Paragraph, 4000, 'Supports **markdown** and line breaks'),
        field('color', 'Embed color (optional)', TextInputStyle.Short, 20, input.color || '#5865F2'),
        field('image', 'Embed banner image URL (optional)', TextInputStyle.Short, 1000, 'https://…/banner.png'),
      );
    await interaction.showModal(modal);
    return;
  }

  await interaction.deferReply(EPHEMERAL);
  await deliver(interaction, webhookId, input);
}

/** Handles the /webhook send composer modal. */
async function handleModal(interaction) {
  requireAccess(interaction);
  const [, action, webhookId] = interaction.customId.split(':');
  if (action !== 'send') throw new UserError('That form is not recognised.');
  await interaction.deferReply(EPHEMERAL);

  const key = `${interaction.user.id}:${webhookId}`;
  const pending = pendingSends.get(key);
  pendingSends.delete(key);
  const extras = pending && pending.expires > Date.now() ? pending.input : {};
  const read = (id) => {
    try {
      return interaction.fields.getTextInputValue(id) || null;
    } catch {
      return null;
    }
  };
  await deliver(interaction, webhookId, {
    ...extras,
    content: read('content'),
    title: read('title'),
    description: read('description'),
    color: read('color') || extras.color || null,
    image: read('image') || extras.image || null,
  });
}

/* ------------------------------------------------------------------ access */

async function access(interaction, subcommand) {
  if (!isAdmin(interaction.member)) {
    throw new UserError('Only administrators (Manage Server) can change who may manage webhooks.');
  }
  const guild = interaction.guild;
  const current = settingsDb.getSettings(guild.id).webhookRoleIds;

  if (subcommand === 'list') {
    await respond(interaction, {
      embeds: [
        embeds.info(
          `**Webhook manager roles:** ${current.length ? current.map((id) => `<@&${id}>`).join(' ') : '`None`'}\n\n` +
            'Administrators can always manage webhooks. Add roles with `/webhook access add`.\n' +
            '*Members also need to be able to see the `/webhook` command — by default Discord shows it to members ' +
            'with Manage Webhooks. You can change that in Server Settings → Integrations.*',
          '🔐 Webhook Access',
        ),
      ],
    });
    return;
  }

  const role = interaction.options.getRole('role', true);
  if (subcommand === 'add') {
    if (role.id === guild.id) throw new UserError('`@everyone` cannot be given webhook access.');
    if (current.includes(role.id)) throw new UserError(`${role} already has webhook access.`);
    if (current.length >= 15) throw new UserError('You can have up to 15 webhook manager roles.');
    settingsDb.setSetting(guild.id, 'webhookRoleIds', [...current, role.id]);
    await respond(interaction, { embeds: [embeds.success(`${role} can now manage webhooks with \`/webhook\`.`)] });
    await log(guild, 'settings_changed', { staffId: interaction.user.id, details: `Webhook access granted to ${role}` });
    return;
  }
  if (!current.includes(role.id)) throw new UserError(`${role} does not have webhook access.`);
  settingsDb.setSetting(guild.id, 'webhookRoleIds', current.filter((id) => id !== role.id));
  await respond(interaction, { embeds: [embeds.success(`${role} can no longer manage webhooks.`)] });
  await log(guild, 'settings_changed', { staffId: interaction.user.id, details: `Webhook access removed from ${role}` });
}

/* ------------------------------------------------------------------ router */

async function execute(interaction) {
  const group = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(true);
  if (group === 'access') return access(interaction, subcommand);

  requireAccess(interaction);
  switch (subcommand) {
    case 'create':
      return create(interaction);
    case 'delete':
      return remove(interaction);
    case 'list':
      return list(interaction);
    case 'edit':
      return edit(interaction);
    case 'send':
      return send(interaction);
    default:
      throw new UserError('That command is not available.');
  }
}

async function autocomplete(interaction) {
  const settings = settingsDb.getSettings(interaction.guildId);
  // Never reveal webhook names to people who cannot manage them.
  if (!canManageWebhooks(interaction.member, settings)) return interaction.respond([]);
  const query = String(interaction.options.getFocused() || '').toLowerCase();
  const choices = webhooksDb
    .list(interaction.guildId)
    .filter((record) => record.name.toLowerCase().includes(query))
    .slice(0, 25)
    .map((record) => {
      const channel = interaction.guild.channels.cache.get(record.channel_id);
      return { name: truncate(`${record.name} — #${channel ? channel.name : 'deleted-channel'}`, 100), value: record.id };
    });
  return interaction.respond(choices);
}

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of pendingSends) if (entry.expires <= now) pendingSends.delete(key);
}, 5 * 60 * 1000);
sweeper.unref();

module.exports = { data, execute, autocomplete, handleModal, validateSendInput };
});

/* ==================================================== MODULE: src/bot.js == */

__define('src/bot.js', (module, exports, require) => {
/**
 * Builds the Discord client and wires up every event handler.
 * Kept separate from index.js (which handles login and process lifecycle) so
 * the exact same wiring can be exercised by the test suite.
 */

const { ActivityType, Client, Events, GatewayIntentBits, Options } = require('discord.js');
const config = require('./config');
const logger = require('./utils/logger');
const settingsDb = require('./database/settings');
const { toJSON: commandsToJSON } = require('./commands');
const { handleInteraction } = require('./interactions/router');
const { onMessageCreate } = require('./events/messageCreate');
const ticketService = require('./services/ticketService');
const scheduler = require('./services/scheduler');
const roleService = require('./services/roleService');
const { inviteUrl } = require('./utils/permissions');

/** Handlers currently running, so shutdown (and tests) can wait for them to finish. */
const inFlight = new Set();

function track(promise) {
  inFlight.add(promise);
  promise.finally(() => inFlight.delete(promise));
  return promise;
}

/** Resolves once every in-progress handler has finished (or the timeout passes). */
async function whenIdle(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size > 0 && Date.now() < deadline) {
    await Promise.race([Promise.allSettled([...inFlight]), new Promise((resolve) => setTimeout(resolve, 50))]);
  }
}

async function registerCommands(client) {
  if (!config.autoDeployCommands) {
    logger.info('AUTO_DEPLOY_COMMANDS=false - skipping slash command registration.');
    return;
  }
  try {
    const body = commandsToJSON();
    if (config.devGuildId) {
      await client.application.commands.set(body, config.devGuildId);
      logger.info(`Registered ${body.length} slash commands in guild ${config.devGuildId}.`);
    } else {
      await client.application.commands.set(body);
      logger.info(`Registered ${body.length} global slash commands.`);
    }
  } catch (error) {
    logger.error('Could not register slash commands:', error.message);
  }
}

/**
 * @param {object}  [options]
 * @param {boolean} [options.memberIntent=true] ask Discord for "member joined" events (needed for the
 *   member role). It is a privileged intent, so index.js retries without it when Discord says no.
 */
function createClient({ memberIntent = true } = {}) {
  const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent];
  if (memberIntent) intents.push(GatewayIntentBits.GuildMembers);

  const client = new Client({
    intents,
    // Nothing pings unless a message explicitly opts in.
    allowedMentions: { parse: [], repliedUser: false },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 25,
      ReactionManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
    }),
    presence: { activities: [{ name: 'tickets • /help', type: ActivityType.Watching }] },
  });

  client.once(Events.ClientReady, async (ready) => {
    logger.info(`Logged in as ${ready.user.tag} - serving ${ready.guilds.cache.size} server(s).`);
    logger.info(`Invite link: ${inviteUrl(ready.user.id)}`);
    if (!roleService.canSeeJoins(client)) {
      logger.warn(
        '"Server Members Intent" is switched off for this bot, so new members will NOT get the member role. ' +
          'Everything else works. To fix it: Discord Developer Portal → your application → Bot → ' +
          'turn on "Server Members Intent", then restart the bot.',
      );
    }
    await registerCommands(client);
    scheduler.start(client);
    // Catch up on anything that became due while the bot was offline.
    scheduler.tick(client).catch((error) => logger.warn(`Initial scheduler run failed: ${error.message}`));
  });

  client.on(Events.InteractionCreate, (interaction) => {
    track(handleInteraction(interaction));
  });

  client.on(Events.MessageCreate, (message) => {
    track(onMessageCreate(message));
  });

  // Member role: on join, or once a new member has accepted the server rules.
  client.on(Events.GuildMemberAdd, (member) => {
    track(roleService.handleMemberJoined(member));
  });
  client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
    if (oldMember.pending && !newMember.pending) track(roleService.handleMemberUpdated(oldMember, newMember));
  });

  client.on(Events.ChannelDelete, (channel) => {
    if (!channel.guild) return;
    track(
      ticketService
        .handleChannelDeleted(channel.guild, channel.id)
        .catch((error) => logger.warn(`Could not process deleted channel ${channel.id}: ${error.message}`)),
    );
  });

  // Forget roles that no longer exist so settings never point at dead roles.
  client.on(Events.GuildRoleDelete, (role) => {
    try {
      const settings = settingsDb.getSettings(role.guild.id);
      const changes = {};
      if (settings.staffRoleIds.includes(role.id)) {
        changes.staffRoleIds = settings.staffRoleIds.filter((id) => id !== role.id);
      }
      if (settings.webhookRoleIds.includes(role.id)) {
        changes.webhookRoleIds = settings.webhookRoleIds.filter((id) => id !== role.id);
      }
      if (settings.roles.memberRoleId === role.id) changes['roles.memberRoleId'] = null;
      if (settings.roles.buyerRoleId === role.id) changes['roles.buyerRoleId'] = null;
      if (Object.keys(changes).length > 0) settingsDb.setSettings(role.guild.id, changes);
    } catch (error) {
      logger.debug(`Role cleanup failed: ${error.message}`);
    }
  });

  client.on(Events.Error, (error) => logger.error('Discord client error:', error.message));
  client.on(Events.Warn, (message) => logger.warn('Discord client warning:', message));
  client.on(Events.ShardDisconnect, (event, shardId) =>
    logger.warn(`Shard ${shardId} disconnected (code ${event?.code ?? 'unknown'}). discord.js will reconnect automatically.`),
  );
  client.on(Events.ShardReconnecting, (shardId) => logger.info(`Shard ${shardId} reconnecting…`));
  client.on(Events.ShardResume, (shardId, replayed) => logger.info(`Shard ${shardId} resumed (${replayed} events replayed).`));
  client.on(Events.ShardError, (error, shardId) => logger.error(`Shard ${shardId} error:`, error.message));
  client.rest.on('rateLimited', (info) => {
    logger.debug(`Rate limited on ${info.method} ${info.route} for ${info.timeToReset}ms`);
  });

  return client;
}

module.exports = { createClient, whenIdle };
});

/* ================================================== MODULE: src/index.js == */

__define('src/index.js', (module, exports, require) => {
/**
 * Entry point. Opens the database, connects to Discord and keeps the bot
 * alive: automatic reconnects, login retries, a watchdog and graceful shutdown.
 */

const { Events, Status } = require('discord.js');
const config = require('./config');
const logger = require('./utils/logger');
const database = require('./database');
const scheduler = require('./services/scheduler');
const { createClient, whenIdle } = require('./bot');

/** Logs the reason and exits with a failure code so the host knows the bot did not stop on purpose. */
function fatal(message) {
  logger.error(message);
  process.exit(1);
}

if (!config.token) {
  fatal(
    'DISCORD_TOKEN is not set. Add it as an environment variable on your host ' +
      '(Railway: Service → Variables, Fly.io: Secrets) ' +
      'or in a local .env file next to bot.js.',
  );
}

try {
  database.open();
} catch (error) {
  fatal(`Could not open the database at ${config.databasePath}: ${error.message}`);
}

if (config.isRailway && !config.hasRailwayVolume && !process.env.DATABASE_PATH) {
  logger.warn(
    'No Railway volume is attached to this service. Settings and tickets will be LOST on every redeploy. ' +
      'Attach a volume to this service in Railway (any mount path, e.g. /data) to make the data permanent.',
  );
}

if (process.env.FLY_APP_NAME && !process.env.DATABASE_PATH) {
  logger.warn(
    'Running on Fly.io without DATABASE_PATH. Settings and tickets will be LOST on every deploy. ' +
      'Create a volume, mount it (for example at /data) and add the secret DATABASE_PATH=/data/ticket-bot.db.',
  );
}

let client = null;
let hasBeenReady = false;
/** Whether we ask Discord for member-join events. Dropped automatically if Discord refuses it. */
let memberIntent = true;

function buildClient() {
  client = createClient({ memberIntent });
  client.once(Events.ClientReady, () => {
    hasBeenReady = true;
  });
  client.on(Events.Invalidated, () => {
    // The session can no longer be resumed. Exit so the host restarts the bot cleanly.
    fatal('Discord invalidated the session. Exiting so the host can restart the bot.');
  });
}
buildClient();

/* ------------------------------------------------------------------- login */

async function login(attempt = 1) {
  try {
    await client.login(config.token);
  } catch (error) {
    const text = String(error && error.message ? error.message : error);
    if (error && error.code === 'TokenInvalid') {
      fatal('Discord rejected the bot token. Check that DISCORD_TOKEN is correct (Developer Portal → Bot → Reset Token).');
    }
    if (/disallowed intents/i.test(text)) {
      if (memberIntent) {
        // Most likely "Server Members Intent" is off. The bot can run without it
        // (only the join role needs it), so connect again without asking for it.
        memberIntent = false;
        logger.info('Discord refused a privileged intent. Connecting again without "Server Members Intent"…');
        buildClient();
        login(attempt);
        return;
      }
      fatal(
        'Discord rejected the connection because a privileged intent is not enabled. ' +
          'Open the Developer Portal → your application → Bot and turn on "Message Content Intent" ' +
          '(and "Server Members Intent" if you use the member role).',
      );
    }
    // Network problem or Discord outage: keep trying with a growing delay.
    const delay = Math.min(60000, 2000 * 2 ** Math.min(attempt - 1, 5));
    logger.warn(`Login failed (${text}). Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt}).`);
    setTimeout(() => login(attempt + 1), delay);
  }
}

/* ---------------------------------------------------------------- watchdog */

// discord.js reconnects on its own. As a last resort, if the bot has been
// disconnected for 10 minutes straight, exit so the host starts a fresh process.
let disconnectedSince = null;
const watchdog = setInterval(() => {
  if (!hasBeenReady) return;
  if (client.isReady() && client.ws.status === Status.Ready) {
    disconnectedSince = null;
    return;
  }
  if (disconnectedSince === null) disconnectedSince = Date.now();
  if (Date.now() - disconnectedSince > 10 * 60 * 1000) {
    fatal('The bot has been disconnected from Discord for 10 minutes. Exiting so the host can restart it.');
  }
}, 60 * 1000);
watchdog.unref();

/* ---------------------------------------------------------------- shutdown */

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  // Whatever happens below, the process must end.
  setTimeout(() => process.exit(0), 15000).unref();
  try {
    logger.info(`${signal} received - shutting down gracefully.`);
    scheduler.stop();
    // Let anything already in progress (e.g. a ticket being closed) finish first.
    await whenIdle(8000);
    await client.destroy();
    database.close();
  } catch (error) {
    logger.debug(`Error during shutdown: ${error.message}`);
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A stray error must never take the whole bot down.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (error) => {
  // A closed log pipe is not worth reporting (and reporting it would fail again).
  if (error && error.code === 'EPIPE') return;
  logger.error('Uncaught exception:', error && error.stack ? error.stack : error);
});

login();
});

/* =============================================================== START == */

__load('src/index.js');
