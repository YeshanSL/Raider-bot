const fs = require('fs');
const path = require('path');
const { MongoClient } = require('mongodb');

// ─── Storage ───
// Every store is a MongoDB collection with one document per guild:
//   { _id: guildId, data: <that guild's data> }
// All data is loaded into memory on startup so every getter below stays
// synchronous. Each change updates memory immediately and is written to
// MongoDB in the background.
const STORES = [
  'xp', 'sessions', 'teams', 'soundboard_blocks', 'wrapped_snapshot',
  'points', 'shop', 'boosts', 'flair', 'channel_overrides', 'records',
];

// Old JSON files, imported into MongoDB once if their collection is empty
const LEGACY_DIR = path.join(__dirname, '../data');

const cache = Object.fromEntries(STORES.map(s => [s, {}]));
let mongo = null;
let database = null;

async function connect() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set — add it to your .env / Render environment.');
  mongo = new MongoClient(process.env.MONGODB_URI);
  await mongo.connect();
  database = mongo.db(process.env.MONGODB_DB || 'raider');

  for (const store of STORES) {
    const docs = await database.collection(store).find().toArray();
    for (const doc of docs) cache[store][doc._id] = doc.data;
    if (docs.length === 0) await importLegacyFile(store);
  }
  console.log('🍃 Connected to MongoDB and loaded data');
}

async function importLegacyFile(store) {
  const file = path.join(LEGACY_DIR, `${store}.json`);
  if (!fs.existsSync(file)) return;
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return console.warn(`⚠️ Could not parse ${file}, skipping import`); }
  const docs = Object.entries(data).map(([guildId, value]) => ({ _id: guildId, data: value }));
  if (docs.length === 0) return;
  await database.collection(store).insertMany(docs);
  for (const doc of docs) cache[store][doc._id] = doc.data;
  console.log(`📥 Imported ${file} into MongoDB (${docs.length} guilds)`);
}

// Writes are chained per guild document so they land in order. If a write is
// already queued, it will pick up the latest in-memory state, so repeat calls
// are skipped.
const writeChains = new Map();
const queued = new Set();

function persist(store, guildId) {
  const key = `${store}:${guildId}`;
  if (queued.has(key)) return;
  queued.add(key);
  const prev = writeChains.get(key) || Promise.resolve();
  const next = prev.then(async () => {
    queued.delete(key);
    const data = cache[store][guildId];
    const collection = database.collection(store);
    if (data === undefined) await collection.deleteOne({ _id: guildId });
    else await collection.replaceOne({ _id: guildId }, { data }, { upsert: true });
  }).catch(err => console.error(`❌ MongoDB write failed (${key}):`, err.message));
  writeChains.set(key, next);
}

// Waits for queued writes, then closes the connection (call before exiting)
async function close() {
  await Promise.all(writeChains.values());
  if (mongo) await mongo.close();
}

// ─── XP / Levels ───
function getXP(guildId, userId) {
  return cache.xp[guildId]?.[userId] || { xp: 0, level: 0, lastMsg: 0 };
}

function setXP(guildId, userId, data) {
  if (!cache.xp[guildId]) cache.xp[guildId] = {};
  cache.xp[guildId][userId] = data;
  persist('xp', guildId);
}

function xpForLevel(level) {
  return 100 * (level + 1) * (level + 1);
}

// Total XP ever earned to reach { level, xp }, used to measure XP gained
// between two points in time (e.g. for the weekly Wrapped recap).
function totalXPEarned(level, xp) {
  let total = xp;
  for (let l = 0; l < level; l++) total += xpForLevel(l);
  return total;
}

function addXP(guildId, userId, amount) {
  const boost = getActiveBoost(guildId, userId);
  if (boost) amount = Math.round(amount * boost.multiplier);

  const user = { ...getXP(guildId, userId) };
  const startingLevel = user.level;
  user.xp += amount;
  let leveledUp = false;
  while (user.xp >= xpForLevel(user.level)) {
    user.xp -= xpForLevel(user.level);
    user.level += 1;
    leveledUp = true;
  }
  setXP(guildId, userId, user);

  const levelsGained = user.level - startingLevel;
  recordStat(guildId, userId, r => { r.xp += amount; r.levels += levelsGained; });
  if (levelsGained > 0) {
    // Points are a separate spendable balance — awarding them here never
    // touches XP/level itself, so the leaderboard is unaffected.
    const config = require('./config');
    addPoints(guildId, userId, levelsGained * config.POINTS_PER_LEVEL_UP);
  }

  return { ...user, leveledUp };
}

function getLeaderboard(guildId, limit = 10) {
  const guild = cache.xp[guildId] || {};
  return Object.entries(guild)
    .map(([userId, data]) => ({ userId, ...data }))
    .sort((a, b) => b.level - a.level || b.xp - a.xp)
    .slice(0, limit);
}

// ─── Voice Sessions ───
// in-memory: { guildId: { userId: { joinTime, channelId, sittingStart, xpEarned } } }
// A "session" is time in one channel; a "sitting" is continuous time in voice
// (it survives channel switches and short reconnects) and drives the XP bonus.
const activeSessions = {};
// Sittings that just ended, kept for the grace window so a quick rejoin or a
// channel switch continues them: { guildId: { userId: { sittingStart, leftAt } } }
const recentSittings = {};

function sittingGraceMs() {
  return require('./config').VOICE_SITTING_GRACE_MS || 0;
}

function startVoiceSession(guildId, userId, channelId) {
  const now = Date.now();
  if (!activeSessions[guildId]) activeSessions[guildId] = {};
  const recent = recentSittings[guildId]?.[userId];
  const continues = recent && now - recent.leftAt <= sittingGraceMs();
  if (recent) delete recentSittings[guildId][userId];
  activeSessions[guildId][userId] = {
    joinTime: now,
    channelId,
    sittingStart: continues ? recent.sittingStart : now,
    xpEarned: 0,
  };
}

// Voice XP multiplier for a sitting that has lasted `minutes`: doubles each
// time the sitting doubles in length (1x before the first doubling, 2x at
// FIRST_DOUBLE_MIN, 4x at twice that, 8x at four times that, ...).
function getSittingMultiplier(minutes) {
  const first = require('./config').VOICE_SITTING_FIRST_DOUBLE_MIN || 10;
  if (minutes < first) return 1;
  return 2 ** (Math.floor(Math.log2(minutes / first)) + 1);
}

function endVoiceSession(guildId, userId, game = null) {
  const session = activeSessions[guildId]?.[userId];
  if (!session) return null;
  const now = Date.now();
  const duration = Math.floor((now - session.joinTime) / 1000); // seconds
  const sittingMinutes = Math.floor((now - session.sittingStart) / 60000);
  delete activeSessions[guildId][userId];
  if (!recentSittings[guildId]) recentSittings[guildId] = {};
  recentSittings[guildId][userId] = { sittingStart: session.sittingStart, leftAt: now };
  // Save to history
  if (!cache.sessions[guildId]) cache.sessions[guildId] = [];
  cache.sessions[guildId].push({ userId, channelId: session.channelId, duration, timestamp: Date.now(), game });
  // Keep last 2000 sessions per guild (enough for a weekly recap on an active server)
  if (cache.sessions[guildId].length > 2000) cache.sessions[guildId] = cache.sessions[guildId].slice(-2000);
  persist('sessions', guildId);
  recordStat(guildId, userId, r => {
    r.seconds += duration;
    if (game) r.games[game] = (r.games[game] || 0) + duration;
  });
  return {
    duration, channelId: session.channelId, game,
    xpEarned: session.xpEarned, sittingMinutes,
    multiplier: getSittingMultiplier(sittingMinutes),
  };
}

// All saved sessions for a guild (oldest first)
function getSessions(guildId) {
  return cache.sessions[guildId] || [];
}

// All sessions for a guild that ended at or after `sinceTimestamp` (ms epoch).
function getSessionsSince(guildId, sinceTimestamp) {
  return getSessions(guildId).filter(s => s.timestamp >= sinceTimestamp);
}

function getActiveSession(guildId, userId) {
  return activeSessions[guildId]?.[userId] || null;
}

function getActiveSessionsForChannel(guildId, channelId) {
  const sessions = activeSessions[guildId] || {};
  return Object.entries(sessions)
    .filter(([, s]) => s.channelId === channelId)
    .map(([userId, s]) => ({ userId, joinTime: s.joinTime }));
}

// ─── Voice XP ─── tick every minute for all active sessions.
// The rate grows with the length of the member's current sitting
// (doubling, see getSittingMultiplier); an XP boost then multiplies it inside addXP.
function tickVoiceXP(client) {
  const config = require('./config');
  const now = Date.now();

  // Forget ended sittings once their grace window has passed
  for (const users of Object.values(recentSittings)) {
    for (const [userId, s] of Object.entries(users)) {
      if (now - s.leftAt > sittingGraceMs()) delete users[userId];
    }
  }

  for (const [guildId, users] of Object.entries(activeSessions)) {
    for (const [userId, session] of Object.entries(users)) {
      const sittingMinutes = (now - session.sittingStart) / 60000;
      const amount = Math.round(config.XP_PER_VOICE_MIN * getSittingMultiplier(sittingMinutes));
      session.xpEarned += amount;
      const result = addXP(guildId, userId, amount);
      if (result.leveledUp) {
        // Fire level-up event for voice
        client.emit('voiceLevelUp', guildId, userId, result.level);
      }
    }
  }
}

// ─── Team Mode ───
function getTeams(guildId) {
  return cache.teams[guildId] || { active: false, teams: {}, channelId: null };
}

function setTeams(guildId, data) {
  cache.teams[guildId] = data;
  persist('teams', guildId);
}

// ─── Soundboard restrictions ───
// Shape: { [userId]: { allVoice: bool, channelIds: string[], by: userId, at: ms } }
function getSoundboardBlocks(guildId) {
  return cache.soundboard_blocks[guildId] || {};
}

function setSoundboardBlocks(guildId, data) {
  if (Object.keys(data).length === 0) delete cache.soundboard_blocks[guildId];
  else cache.soundboard_blocks[guildId] = data;
  persist('soundboard_blocks', guildId);
}

// ─── Weekly Wrapped snapshot ───
// Stores each user's level/xp as of the last Wrapped run, so the next run
// can measure how much they gained since then.
function getWrappedSnapshot(guildId) {
  return cache.wrapped_snapshot[guildId] || {};
}

function setWrappedSnapshot(guildId, data) {
  cache.wrapped_snapshot[guildId] = data;
  persist('wrapped_snapshot', guildId);
}

// ─── Weekly / monthly / yearly records (for the website) ───
// Running totals per user per period — no session lists. Shape per guild:
//   { "week:2026-12-14": { userId: { xp, levels, seconds, messages, games: { name: seconds } } },
//     "month:2026-12": {...}, "year:2026": {...} }
// Periods follow India Standard Time (UTC+5:30, no daylight saving), weeks start on Monday.
const IST_MS = 5.5 * 60 * 60 * 1000;
const KEEP_WEEKS = 104;   // ~2 years of weeks
const KEEP_MONTHS = 60;   // 5 years of months (years are kept forever)

function periodKeys(ts = Date.now()) {
  const d = new Date(ts + IST_MS); // read the UTC fields of this as IST wall-clock time
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const monday = new Date(Date.UTC(y, m, d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
  const pad = n => String(n).padStart(2, '0');
  return [
    `week:${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`,
    `month:${y}-${pad(m + 1)}`,
    `year:${y}`,
  ];
}

function pruneRecords(guildId) {
  const rec = cache.records[guildId];
  for (const [type, keep] of [['week', KEEP_WEEKS], ['month', KEEP_MONTHS]]) {
    const keys = Object.keys(rec).filter(k => k.startsWith(type + ':')).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - keep))) delete rec[k];
  }
}

function recordStat(guildId, userId, update) {
  if (!cache.records[guildId]) cache.records[guildId] = {};
  const rec = cache.records[guildId];
  let created = false;
  for (const key of periodKeys()) {
    if (!rec[key]) { rec[key] = {}; created = true; }
    if (!rec[key][userId]) rec[key][userId] = { xp: 0, levels: 0, seconds: 0, messages: 0, games: {} };
    update(rec[key][userId]);
  }
  if (created) pruneRecords(guildId);
  persist('records', guildId);
}

function recordMessage(guildId, userId) {
  recordStat(guildId, userId, r => { r.messages += 1; });
}

// All stored periods for a guild: { "week:...": { userId: {...} }, ... }
function getRecords(guildId) {
  return cache.records[guildId] || {};
}

// ─── Points (spendable shop currency, separate from XP/level) ───
function getPoints(guildId, userId) {
  return cache.points[guildId]?.[userId] ?? 0;
}

function addPoints(guildId, userId, amount) {
  if (!cache.points[guildId]) cache.points[guildId] = {};
  cache.points[guildId][userId] = (cache.points[guildId][userId] || 0) + amount;
  persist('points', guildId);
  return cache.points[guildId][userId];
}

// Deducts points only if the balance covers it. Returns { success, balance }.
function spendPoints(guildId, userId, amount) {
  const current = getPoints(guildId, userId);
  if (current < amount) return { success: false, balance: current };
  if (!cache.points[guildId]) cache.points[guildId] = {};
  cache.points[guildId][userId] = current - amount;
  persist('points', guildId);
  return { success: true, balance: cache.points[guildId][userId] };
}

// ─── Shop items (per guild) ───
function getShopItems(guildId) {
  return cache.shop[guildId] || [];
}

function setShopItems(guildId, items) {
  cache.shop[guildId] = items;
  persist('shop', guildId);
}

// ─── XP Boosts (temporary multiplier on all XP gain) ───
function getActiveBoost(guildId, userId) {
  const entry = cache.boosts[guildId]?.[userId];
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) return null;
  return entry;
}

function setBoost(guildId, userId, multiplier, durationMin) {
  if (!cache.boosts[guildId]) cache.boosts[guildId] = {};
  cache.boosts[guildId][userId] = { multiplier, expiresAt: Date.now() + durationMin * 60 * 1000 };
  persist('boosts', guildId);
}

// ─── Nickname Flair (temporary prefix on nickname) ───
function getFlair(guildId, userId) {
  return cache.flair[guildId]?.[userId] || null;
}

function setFlair(guildId, userId, flair, durationMin) {
  if (!cache.flair[guildId]) cache.flair[guildId] = {};
  cache.flair[guildId][userId] = { flair, expiresAt: Date.now() + durationMin * 60 * 1000 };
  persist('flair', guildId);
}

function clearFlair(guildId, userId) {
  if (cache.flair[guildId]) delete cache.flair[guildId][userId];
  persist('flair', guildId);
}

// All guild/user flair entries that have expired, for the periodic cleanup
// loop to revert. Does NOT clear them — caller clears each one after it
// successfully reverts the nickname.
function getExpiredFlairs() {
  const expired = [];
  for (const [guildId, users] of Object.entries(cache.flair)) {
    for (const [userId, entry] of Object.entries(users)) {
      if (Date.now() >= entry.expiresAt) expired.push({ guildId, userId, flair: entry.flair });
    }
  }
  return expired;
}

// ─── Channel overrides (set via /setchannel) ───
// Shape: { [configKey]: channelId }, e.g. { WELCOME_CHANNEL_ID: '123' }
function getAllChannelOverrides() {
  return cache.channel_overrides;
}

function setChannelOverride(guildId, configKey, channelId) {
  if (!cache.channel_overrides[guildId]) cache.channel_overrides[guildId] = {};
  cache.channel_overrides[guildId][configKey] = channelId;
  persist('channel_overrides', guildId);
}

module.exports = {
  connect, close,
  getXP, setXP, addXP, xpForLevel, totalXPEarned, getLeaderboard,
  startVoiceSession, endVoiceSession, getActiveSession,
  getActiveSessionsForChannel, getSessions, getSessionsSince, tickVoiceXP, getSittingMultiplier,
  getTeams, setTeams,
  getSoundboardBlocks, setSoundboardBlocks,
  getWrappedSnapshot, setWrappedSnapshot,
  getPoints, addPoints, spendPoints,
  getShopItems, setShopItems,
  getActiveBoost, setBoost,
  getFlair, setFlair, clearFlair, getExpiredFlairs,
  getAllChannelOverrides, setChannelOverride,
  recordMessage, getRecords, periodKeys,
};
