'use strict';

const groupAdmin = require('../features').groupAdmin;
const moderation = require('../features').moderation;
const permissions = require('../utils/permissions');
const roles = require('../features').roles;
const { numFromJid, toArray } = require('../utils/helpers');
const commandPrefix = require('./commandPrefix');
const messageLayout = require('../utils/messageLayout');

// Returned by requireGroup when Nick is not a group admin: the command is
// handled, but nothing is sent — Nick stays silent instead of replying with
// a "make me admin" error.
const SILENT_DENIAL = Symbol('silent-not-bot-admin');

const PROTECTION_KEYS = new Map([
  ['antilink', 'antilink'],
  ['antigrouplink', 'antigrouplink'],
  ['antitag', 'antitag'],
  ['antibadword', 'antibadword'],
]);

function command(label) {
  return `${commandPrefix.getPrefix()}${label}`;
}

const menuCommands = [
  'group stats', 'group menu', 'group open', 'group close', 'group lock', 'group unlock',
  'gcname', 'gcdesc', 'gcpp', 'group protection', 'group settings', 'group antilink', 'group antigrouplink',
  'group antitag', 'group antibadword', 'group warnings', 'group warn', 'group clearwarnings',
  'group kick', 'group promote', 'group demote',
];

function helpText() {
  return [
    '*Nick AI · Group controls*',
    'Stats are available to group members. Changes require a WhatsApp group admin (or Nick’s owner) and Nick must also be a group admin.',
    '',
    `• \`${command('group stats')}\``,
    `• \`${command('group open')}\` / \`${command('group close')}\``,
    `• \`${command('group lock')}\` / \`${command('group unlock')}\``,
    `• \`${command('gcname New group name')}\``,
    `• \`${command('gcdesc New group description')}\``,
    `• \`${command('gcpp')}\``,
    `• \`${command('group protection')}\``,
    `• \`${command('group antilink on|off')}\` and \`${command('group antigrouplink on|off')}\``,
    `• \`${command('group antitag on|off')}\` and \`${command('group antibadword on|off')}\``,
    `• \`${command('group warnings')}\``,
    `• \`${command('group warn @member')}\` / \`${command('group clearwarnings @member')}\``,
    `• \`${command('group kick @member')}\`, \`${command('group promote @member')}\`, \`${command('group demote @member')}\``,
    'For member actions, mention exactly one person or reply to their message. A configured prefix is required for commands after it is set.',
  ].join('\n');
}

function isGroupPluginCommand(input) {
  const parsed = commandPrefix.parseCommand(input);
  return /^(?:group(?:\s|$)|gcname(?:\s|$)|gcdesc(?:\s|$)|gcpp\s*$)/i.test(parsed.text);
}

function isGroupPictureCommand(input) {
  return /^gcpp$/i.test(commandPrefix.parseCommand(input).text.trim());
}

function isGroupAdmin(ctx) {
  return !!ctx.isOwner || permissions.isOwner(ctx.senderJid)
    || permissions.isGroupAdmin(ctx.senderJid, ctx.groupMeta, ctx.senderAliases || []);
}

function getBotIds(ctx) {
  // Bot identities arrive as an array from the router, but older callers and
  // jidResolver.selfIds() may supply a Set. Normalize before using array methods.
  return [...new Set([
    ...toArray(ctx.botJids),
    ctx.sock?.user?.id,
    ctx.sock?.user?.lid,
  ].filter(Boolean).map(String))];
}

function isBotAdmin(ctx) {
  const ids = getBotIds(ctx);
  return permissions.botIsGroupAdmin(ids[0], ctx.groupMeta, ids);
}

function findTarget(ctx) {
  const mentions = [...new Set((ctx.mentions || []).filter(Boolean).map(String))];
  if (mentions.length > 1) return { error: 'Choose one member per command.' };
  const raw = mentions[0] || ctx.quotedParticipant;
  if (!raw) return { error: 'Mention one member or reply to their message.' };
  const rawNum = numFromJid(raw);
  const participants = ctx.groupMeta?.participants || [];
  const participant = participants.find((p) => {
    const ids = [p?.id, p?.jid, p?.lid, p?.phoneNumber, p?.participantAlt, p?.participantPn]
      .filter(Boolean).map(String);
    return ids.includes(String(raw)) || (rawNum && ids.some((id) => numFromJid(id) === rawNum));
  });
  if (!participant) return { error: 'That person is not in this group (or their WhatsApp identity could not be resolved).' };
  const targetIds = [participant.id, participant.jid, participant.lid, participant.phoneNumber]
    .filter(Boolean).map(String);
  const targetJid = participant.id || participant.jid || participant.phoneNumber || participant.lid;
  if (!targetJid) return { error: 'Could not resolve the group member.' };
  if (roles.isOwner(targetIds)) return { error: 'I will not target a configured bot owner.' };
  const botIds = getBotIds(ctx);
  if (botIds.some((id) => targetIds.includes(String(id)))) return { error: 'I will not target my own group account.' };
  return { participant, targetJid };
}

function requireGroup(ctx, needBotAdmin = true) {
  if (!ctx.isGroup) return 'This command only works inside a WhatsApp group.';
  if (!isGroupAdmin(ctx)) return messageLayout.accessDenied('group admin');
  if (needBotAdmin && !isBotAdmin(ctx)) return SILENT_DENIAL;
  return null;
}

async function route(ctx, input) {
  const parsed = commandPrefix.parseCommand(input);
  const text = parsed.text.trim();
  if (/^gcname(?:\s|$)/i.test(text)) {
    const value = text.replace(/^gcname\s*/i, '').trim();
    if (commandPrefix.needsPrefix(parsed)) return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}${text}\`` };
    const denial = requireGroup(ctx, true);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    if (!value) return { handled: true, text: 'Usage: `gcname New group name`.' };
    try {
      await groupAdmin.setSubject(ctx.sock, ctx.chatId, value);
      return { handled: true, text: '✅ Group name updated.' };
    } catch (e) {
      return { handled: true, text: `Could not update the group name: ${e.message}` };
    }
  }
  if (/^gcdesc(?:\s|$)/i.test(text)) {
    const value = text.replace(/^gcdesc\s*/i, '').trim();
    if (commandPrefix.needsPrefix(parsed)) return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}${text}\`` };
    const denial = requireGroup(ctx, true);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    if (!value) return { handled: true, text: 'Usage: `gcdesc New group description`.' };
    try {
      await groupAdmin.setDescription(ctx.sock, ctx.chatId, value);
      return { handled: true, text: '✅ Group description updated.' };
    } catch (e) {
      return { handled: true, text: `Could not update the group description: ${e.message}` };
    }
  }
  if (isGroupPictureCommand(input)) {
    if (commandPrefix.needsPrefix(parsed)) return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}gcpp\`` };
    return { handled: false };
  }
  if (!/^group(?:\s|$)/i.test(text)) return { handled: false };

  const action = text.replace(/^group\s*/i, '').trim() || 'menu';
  const menu = /^(?:menu|help|commands)$/i.test(action);
  if (commandPrefix.needsPrefix(parsed) && !menu) {
    return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}${text}\`` };
  }
  if (menu) return { handled: true, text: helpText() };
  if (!ctx.isGroup) return { handled: true, text: 'Group controls must be used inside a WhatsApp group.' };

  if (/^stats$/i.test(action)) {
    try {
      const meta = ctx.groupMeta || await groupAdmin.getMetadata(ctx.sock, ctx.chatId);
      const members = meta.participants || [];
      const admins = members.filter((p) => ['admin', 'superadmin', true].includes(p.admin ?? p.role) || p.isAdmin === true || p.isSuperAdmin === true).length;
      return { handled: true, text: `📊 *${meta.subject || 'Group stats'}*\nMembers: ${members.length}\nAdmins: ${admins}` };
    } catch (e) {
      return { handled: true, text: `Could not read group stats: ${e.message}` };
    }
  }

  if (/^(?:protection|settings)$/i.test(action)) {
    const denial = requireGroup(ctx, false);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    const settings = moderation.getSettings(ctx.chatId);
    const flags = [...PROTECTION_KEYS.entries()].map(([label, key]) => `• ${label}: ${settings[key] ? 'ON' : 'OFF'}`);
    return { handled: true, text: `🛡️ *Group protection*\n${flags.join('\n')}` };
  }

  const protectionChange = action.match(/^(antilink|antigrouplink|antitag|antibadword)\s+(on|off)$/i);
  if (protectionChange) {
    const denial = requireGroup(ctx, true);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    const settingKey = PROTECTION_KEYS.get(protectionChange[1].toLowerCase());
    const enabled = protectionChange[2].toLowerCase() === 'on';
    moderation.updateSettings(ctx.chatId, { [settingKey]: enabled });
    return { handled: true, text: `🛡️ ${settingKey} is now *${enabled ? 'ON' : 'OFF'}* in this group.` };
  }

  if (/^(?:open|close|lock|unlock)$/i.test(action)) {
    const denial = requireGroup(ctx, true);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    try {
      if (/^(?:open|close)$/i.test(action)) {
        const closed = action.toLowerCase() === 'close';
        await groupAdmin.setMuted(ctx.sock, ctx.chatId, closed);
        return { handled: true, text: closed ? '🔒 Group closed: only admins can send messages.' : '🔓 Group reopened: members can send messages.' };
      }
      const locked = action.toLowerCase() === 'lock';
      await groupAdmin.setInfoLocked(ctx.sock, ctx.chatId, locked);
      return { handled: true, text: locked ? '🔒 Group info changes locked to admins.' : '🔓 Group info changes unlocked.' };
    } catch (e) {
      return { handled: true, text: `WhatsApp could not change the group setting: ${e.message}` };
    }
  }

  if (/^warnings?$/i.test(action)) {
    const denial = requireGroup(ctx, false);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    const meta = ctx.groupMeta || await groupAdmin.getMetadata(ctx.sock, ctx.chatId).catch(() => null);
    const active = (meta?.participants || []).map((p) => {
      const ids = [p.id, p.jid, p.phoneNumber, p.lid].filter(Boolean);
      const userId = ids.map(numFromJid).find(Boolean);
      const count = userId ? moderation.getWarnings(ctx.chatId, userId) : 0;
      return count ? `• ${p.notify || p.name || userId}: ${count}` : null;
    }).filter(Boolean);
    return { handled: true, text: active.length ? `⚠️ *Active warnings*\n${active.join('\n')}` : 'No active warnings.' };
  }

  const warningAction = action.match(/^(warn|clearwarnings)(?:\s+.*)?$/i);
  if (warningAction) {
    const shouldWarn = warningAction[1].toLowerCase() === 'warn';
    const denial = requireGroup(ctx, shouldWarn);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    const target = findTarget(ctx);
    if (target.error) return { handled: true, text: target.error };
    const userId = numFromJid(target.targetJid);
    if (!userId) return { handled: true, text: 'Could not resolve that member’s phone identity for warning storage.' };
    if (!shouldWarn) {
      moderation.clearWarnings(ctx.chatId, userId);
      return { handled: true, text: `✅ Cleared warnings for ${target.participant.notify || target.participant.name || userId}.` };
    }
    const count = moderation.addWarning(ctx.chatId, userId);
    const settings = moderation.getSettings(ctx.chatId);
    const who = target.participant.notify || target.participant.name || userId;
    if (settings.warnBeforeKick && count >= settings.maxWarnings) {
      try {
        await groupAdmin.kick(ctx.sock, ctx.chatId, target.targetJid);
        moderation.clearWarnings(ctx.chatId, userId);
        return { handled: true, text: `⛔ ${who} reached the warning limit (${count}) and was removed.` };
      } catch (e) {
        return { handled: true, text: `⚠️ ${who} now has ${count} warnings, but removal failed: ${e.message}` };
      }
    }
    return { handled: true, text: `⚠️ ${who} has ${count}${settings.maxWarnings ? `/${settings.maxWarnings}` : ''} warning(s).` };
  }

  const memberAction = action.match(/^(kick|promote|demote)(?:\s+.*)?$/i);
  if (memberAction) {
    const denial = requireGroup(ctx, true);
    if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
    const target = findTarget(ctx);
    if (target.error) return { handled: true, text: target.error };
    const targetRole = target.participant.admin ?? target.participant.role;
    if (['kick', 'demote'].includes(memberAction[1].toLowerCase()) && targetRole === 'superadmin') {
      return { handled: true, text: 'I will not remove or demote the group creator.' };
    }
    try {
      const verb = memberAction[1].toLowerCase();
      await groupAdmin[verb](ctx.sock, ctx.chatId, target.targetJid);
      const who = target.participant.notify || target.participant.name || numFromJid(target.targetJid);
      const status = { kick: 'removed', promote: 'promoted to admin', demote: 'demoted to member' }[verb];
      return { handled: true, text: `✅ ${who} ${status}.` };
    } catch (e) {
      return { handled: true, text: `WhatsApp could not complete that action: ${e.message}` };
    }
  }

  return { handled: true, text: helpText() };
}

async function handleMedia(ctx, input, imageBuffer) {
  if (!isGroupPictureCommand(input)) return { handled: false };
  const parsed = commandPrefix.parseCommand(input);
  if (commandPrefix.needsPrefix(parsed)) return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}gcpp\`` };
  const denial = requireGroup(ctx, true);
  if (denial) return denial === SILENT_DENIAL ? { handled: true } : { handled: true, text: denial };
  if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
    return { handled: true, text: 'Send or reply to an image with `gcpp` to change the group photo.' };
  }
  try {
    await groupAdmin.setPicture(ctx.sock, ctx.chatId, imageBuffer);
    return { handled: true, text: '✅ Group photo updated.' };
  } catch (e) {
    return { handled: true, text: `Could not update the group photo: ${e.message}` };
  }
}

module.exports = {
  route, handleMedia, isGroupPluginCommand, isGroupPictureCommand, helpText, menuCommands,
  isGroupAdmin, isBotAdmin, findTarget, requireGroup, SILENT_DENIAL,
};
