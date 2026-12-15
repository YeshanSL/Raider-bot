const { EmbedBuilder, PermissionsBitField } = require('discord.js');

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function formatHours(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// Roasts for whoever played the most this week. {user} gets swapped for a mention.
const TOUCH_GRASS_LINES = [
  "{user}, go touch grass. Real grass. Not the Minecraft kind. 🌱",
  "{user}, your chair has filed a restraining order. 🪑",
  "{user}, the sun called. It wants to know if you're still alive. ☀️",
  "{user}, your mom says dinner's been ready since Tuesday. 🍝",
  "{user}, at this point the game should be paying YOU. 💸",
  "{user}, scientists have confirmed you are now 40% RGB. 🌈",
  "{user}, outside has better graphics, I promise. 🌳",
  "{user}, your keyboard is begging for a day off. ⌨️",
  "{user}, when was the last time you saw a cloud that wasn't a save file? ☁️",
  "{user}, hydrate. Blink. Stand up. In that order. 💧",
];

// Roasts for whoever gained the least XP this week (among people who showed up).
const NOT_ENOUGH_LINES = [
  "{user}, did you even play this week or just open Discord to lurk? 👀",
  "{user}, your XP bar moved slower than a loading screen on dial-up. 🐌",
  "{user}, the squad filed a missing persons report. 📋",
  "{user}, touching grass is great, but maybe touch a controller too? 🎮",
  "{user}, your gaming chair is getting cold. 🥶",
  "{user}, even the AFK players out-grinded you. 💤",
  "{user}, is everything okay at home? Blink twice if you've been kidnapped by a social life. 😬",
  "{user}, bold strategy: winning by not playing. Didn't work. 📉",
  "{user}, the lobby forgot what your voice sounds like. 🔇",
  "{user}, your XP gain this week was a rounding error. 🧮",
];

function pickLine(lines, userId) {
  return lines[Math.floor(Math.random() * lines.length)].replace('{user}', `<@${userId}>`);
}

// Sums how much time each pair of users spent together in the *same* voice
// channel this week, by intersecting their session time ranges. Returns a
// map of "userA|userB" (sorted) -> overlap seconds.
function computeOverlaps(sessions) {
  const intervals = sessions.map(s => ({
    userId: s.userId,
    channelId: s.channelId,
    start: s.timestamp - s.duration * 1000,
    end: s.timestamp,
  }));

  const overlapMap = {};
  for (let i = 0; i < intervals.length; i++) {
    for (let j = i + 1; j < intervals.length; j++) {
      const a = intervals[i], b = intervals[j];
      if (a.userId === b.userId || a.channelId !== b.channelId) continue;
      const overlapStart = Math.max(a.start, b.start);
      const overlapEnd = Math.min(a.end, b.end);
      const overlapSec = (overlapEnd - overlapStart) / 1000;
      if (overlapSec <= 0) continue;
      const key = [a.userId, b.userId].sort().join('|');
      overlapMap[key] = (overlapMap[key] || 0) + overlapSec;
    }
  }
  return overlapMap;
}

function topPartnerFor(userId, overlapMap) {
  let best = null, bestSec = 0;
  for (const [key, sec] of Object.entries(overlapMap)) {
    const [a, b] = key.split('|');
    if (a !== userId && b !== userId) continue;
    if (sec > bestSec) { bestSec = sec; best = a === userId ? b : a; }
  }
  return best ? { partnerId: best, seconds: bestSec } : null;
}

// Builds and posts the Wrapped embed for one guild. Returns the embed (or
// null if there was nothing to report) so callers can also show it inline
// (e.g. the manual /wrapped command replying to whoever ran it).
async function generateWrapped(client, guild) {
  const db = client.db;
  const config = client.config;
  const guildId = guild.id;
  const since = Date.now() - WEEK_MS;

  const sessions = db.getSessionsSince(guildId, since);

  if (sessions.length === 0) {
    return null;
  }

  // ─── Per-user hours + most-played game (weighted by time) ───
  const hoursByUser = {};
  const gameTimeByUser = {}; // userId -> { gameName: seconds }
  const gameTimeServer = {}; // gameName -> seconds

  for (const s of sessions) {
    hoursByUser[s.userId] = (hoursByUser[s.userId] || 0) + s.duration;
    if (s.game) {
      gameTimeByUser[s.userId] = gameTimeByUser[s.userId] || {};
      gameTimeByUser[s.userId][s.game] = (gameTimeByUser[s.userId][s.game] || 0) + s.duration;
      gameTimeServer[s.game] = (gameTimeServer[s.game] || 0) + s.duration;
    }
  }

  function topGameFor(userId) {
    const games = gameTimeByUser[userId];
    if (!games) return null;
    return Object.entries(games).sort((a, b) => b[1] - a[1])[0][0];
  }

  // ─── Levels/XP gained since last snapshot ───
  const snapshot = db.getWrappedSnapshot(guildId);
  const newSnapshot = {};
  const gains = {}; // userId -> { levelGained, xpGained }

  const activeUserIds = new Set(Object.keys(hoursByUser));
  for (const userId of activeUserIds) {
    const current = db.getXP(guildId, userId);
    const prev = snapshot[userId] || null;
    const currentTotal = db.totalXPEarned(current.level, current.xp);
    const prevTotal = prev ? db.totalXPEarned(prev.level, prev.xp) : currentTotal;
    gains[userId] = {
      levelGained: prev ? current.level - prev.level : 0,
      xpGained: Math.max(0, currentTotal - prevTotal),
    };
    newSnapshot[userId] = { level: current.level, xp: current.xp };
  }
  db.setWrappedSnapshot(guildId, newSnapshot);

  // ─── Teammate overlaps ───
  const overlapMap = computeOverlaps(sessions);

  // ─── Highlights ───
  const mostActive = Object.entries(hoursByUser).sort((a, b) => b[1] - a[1])[0];
  const winner = Object.entries(gains).sort((a, b) => b[1].xpGained - a[1].xpGained)[0];
  const bestDuoEntry = Object.entries(overlapMap).sort((a, b) => b[1] - a[1])[0];
  const topGameServer = Object.entries(gameTimeServer).sort((a, b) => b[1] - a[1])[0];

  const mention = id => `<@${id}>`;

  const embed = new EmbedBuilder()
    .setColor(config.COLORS.wrapped)
    .setTitle('📦 Raider Weekly Wrapped')
    .setDescription(`Recap for <t:${Math.floor(since / 1000)}:D> → <t:${Math.floor(Date.now() / 1000)}:D>`)
    .setTimestamp();

  if (mostActive) {
    embed.addFields({ name: '🎙️ Most Active', value: `${mention(mostActive[0])} — ${formatHours(mostActive[1])}`, inline: true });
  }
  if (winner && winner[1].xpGained > 0) {
    embed.addFields({ name: '🏆 Winner of the Week', value: `${mention(winner[0])} — +${winner[1].levelGained} levels, +${winner[1].xpGained} XP`, inline: true });
  }
  if (bestDuoEntry) {
    const [a, b] = bestDuoEntry[0].split('|');
    embed.addFields({ name: '👯 Best Duo', value: `${mention(a)} & ${mention(b)} — ${formatHours(bestDuoEntry[1])} together`, inline: true });
  }
  if (topGameServer) {
    embed.addFields({ name: '🎮 Most Played Game', value: `${topGameServer[0]} — ${formatHours(topGameServer[1])} across the squad`, inline: true });
  }

  // ─── Roasts: touch grass (most hours) + not enough game time (least XP) ───
  if (mostActive) {
    embed.addFields({ name: '🌱 Touch Grass Award', value: pickLine(TOUCH_GRASS_LINES, mostActive[0]), inline: false });
  }
  if (activeUserIds.size >= 2) {
    const slacker = Object.entries(gains).sort((a, b) => a[1].xpGained - b[1].xpGained)[0];
    if (slacker && slacker[0] !== mostActive?.[0]) {
      embed.addFields({
        name: '🐢 Needs More Game Time',
        value: `${pickLine(NOT_ENOUGH_LINES, slacker[0])} (+${slacker[1].xpGained} XP)`,
        inline: false,
      });
    }
  }

  // ─── Per-member recap lines ───
  const lines = [...activeUserIds]
    .sort((a, b) => hoursByUser[b] - hoursByUser[a])
    .slice(0, 20) // stay well under Discord's field character limit
    .map(userId => {
      const g = gains[userId];
      const partner = topPartnerFor(userId, overlapMap);
      const game = topGameFor(userId);
      const parts = [
        `${mention(userId)} — **${formatHours(hoursByUser[userId])}**`,
        `+${g.levelGained} levels`,
      ];
      if (partner) parts.push(`with ${mention(partner.partnerId)}`);
      if (game) parts.push(`playing **${game}**`);
      return `${parts.join(' • ')}`;
    });

  if (lines.length > 0) {
    embed.addFields({ name: '📋 Squad Recap', value: lines.join('\n').slice(0, 1024), inline: false });
  }

  embed.setFooter({ text: 'Raider Bot • Weekly Wrapped' });

  const channelId = config.WRAPPED_CHANNEL_ID || config.DASHBOARD_CHANNEL_ID;
  const channel = channelId ? guild.channels.cache.get(channelId) : null;
  if (channel) {
    await channel.send({ embeds: [embed] }).catch(() => {});
  }

  return embed;
}

// !raider wrapped / `/wrapped` — manually trigger the recap right now
// (handy for testing without waiting for Sunday). Admin only, because each run
// saves a new snapshot and resets what Sunday's recap counts as "XP gained".
module.exports = async (message, args, client) => {
  const config = client.config;
  const isAdmin = message.member.permissions.has(PermissionsBitField.Flags.Administrator) ||
    (config.ADMIN_ROLE_ID && message.member.roles.cache.has(config.ADMIN_ROLE_ID));
  if (!isAdmin) return message.reply('❌ Only admins can run the weekly recap manually.');

  const embed = await generateWrapped(client, message.guild);
  if (!embed) {
    return message.reply("📦 No voice activity in the last 7 days — nothing to wrap yet.");
  }
  await message.reply({ embeds: [embed] });
};

module.exports.generateWrapped = generateWrapped;
