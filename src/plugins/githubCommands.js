'use strict';

const fs = require('fs');
const path = require('path');
const github = require('../features').github;
const githubTokenVault = require('../features').githubTokenVault;
const gitOps = require('../features').gitOps;
const userWorkspace = require('../features').userWorkspace;
const roles = require('../features').roles;
const commandPrefix = require('./commandPrefix');
const messageLayout = require('../utils/messageLayout');

const ALIASES = [
  'ghme', 'ghrepos', 'ghinfo', 'ghcreate', 'ghdelrepo', 'ghpush', 'ghpushzip',
  'ghgetzip', 'ghcontents', 'ghdelfile', 'ghbranches', 'ghbranch', 'ghissues',
  'ghissue', 'ghprs', 'ghrelease', 'ghcommits', 'ghsearch', 'ghfork', 'ghstar', 'ghgist',
];
const menuCommands = ['github', 'github status', 'github disconnect', 'gitcheck', 'gitinfo', 'gitrepos', 'gitissues', ...ALIASES, 'ghconfirm ID'];
// Kept separate from the owner-only GitHub section so everyone sees the clone command.
const publicMenuCommands = ['gitclone owner/repo'];
const CONFIRM_TTL_MS = 90 * 1000;
const pendingActions = new Map();

// Cloning is open to everyone, so keep it bounded: shallow clones, a short
// cooldown per sender, one clone at a time per sender, and a size ceiling.
const CLONE_COOLDOWN_MS = 20000;
const MAX_CLONE_BYTES = 150 * 1024 * 1024;
const MAX_SCAN_FILES = 20000;
const activeClones = new Set();
const lastCloneAt = new Map();

const KEY_FILES = new Set([
  'readme', 'readme.md', 'readme.txt', 'package.json', 'pyproject.toml',
  'requirements.txt', 'setup.py', 'go.mod', 'cargo.toml', 'makefile',
  'dockerfile', 'docker-compose.yml', 'composer.json', 'pom.xml', 'build.gradle',
  'index.js', 'main.py', 'app.py',
]);

function commandText(input) {
  return commandPrefix.parseCommand(input).text.trim();
}

function isCommand(input) {
  return /^(?:github(?:\s+(?:status|disconnect))?|github\s+clone(?:\s+[\s\S]+)?|gitclone(?:\s+[\s\S]+)?|gitcheck|gitrepos|gitinfo(?:\s+[\s\S]+)?|gitissues(?:\s+[\s\S]+)?|ghconfirm(?:\s+[\w-]+)?|(?:ghme|ghrepos|ghinfo|ghcreate|ghdelrepo|ghpush|ghpushzip|ghgetzip|ghcontents|ghdelfile|ghbranches|ghbranch|ghissues|ghissue|ghprs|ghrelease|ghcommits|ghsearch|ghfork|ghstar|ghgist)(?:\s+[\s\S]+)?)$/i.test(commandText(input));
}

function safe(value, limit = 180) {
  return String(value || '').replace(/[\r\n`*_~]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

/** For values shown inside backticks: keeps underscores (part of repo names/paths). */
function codeSafe(value, limit = 200) {
  return String(value || '').replace(/[\r\n`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function safeError(error) {
  return safe(String(error?.message || error).replace(/\b(?:ghp_|github_pat_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{20,}\b/gi, '[redacted token]'), 280);
}

function ownerAllowed(ctx) {
  return !!ctx.isOwner || roles.isOwner(ctx.senderJid);
}

function helpText() {
  return [
    '*Nick AI · GitHub commands*',
    'GitHub commands are owner-only and private-chat-only; `gitclone` remains open to everyone.',
    '• `gitclone owner/repo`',
    '• `github status`',
    '• `github disconnect`',
    '• `gitcheck`',
    '• `gitrepos`',
    '• `gitinfo owner/repo`',
    '• `gitissues owner/repo`',
    '• `ghme`, `ghrepos`, `ghinfo owner/repo`, `ghsearch query`',
    '• `ghcontents owner/repo [path]`, `ghgetzip owner/repo [branch]`',
    '• `ghbranches owner/repo`, `ghbranch owner/repo branch`, `ghissues owner/repo`, `ghprs owner/repo`, `ghrelease owner/repo`, `ghcommits owner/repo`',
    '• `ghcreate name [private|public] [| description]`, `ghdelrepo owner/repo`',
    '• `ghpush owner/repo path | content`, `ghpushzip owner/repo path | base64`, `ghdelfile owner/repo path`',
    '• `ghissue owner/repo title | body`, `ghfork owner/repo`, `ghstar owner/repo`, `ghgist description [filename] | content`',
    '• `ghconfirm ID` — confirm the exact pending action before it expires',
    'To connect, DM Nick `github connect` with your GitHub token. Never send a token in a group.',
    'Every write asks for a one-time `ghconfirm ID`; confirmations expire after 90 seconds.',
  ].join('\n');
}

function tokenFor(ctx) {
  return githubTokenVault.get(ctx.senderJid);
}

function connectedHint() {
  return 'No GitHub token is saved for your account. In a private chat, send `github connect` with your GitHub token; it is stored per user and is not shown back.';
}

function queueAction(ctx, action, args, preview) {
  const now = Date.now();
  for (const [id, pending] of pendingActions) if (now >= pending.expiresAt) pendingActions.delete(id);
  const id = require('crypto').randomBytes(4).toString('hex');
  pendingActions.set(id, {
    action, args, senderJid: String(ctx.senderJid || ''), chatId: String(ctx.chatId || ''),
    expiresAt: now + CONFIRM_TTL_MS,
  });
  return `⚠️ *Confirm GitHub action*\n${preview}\n\nReply in this private chat with \`ghconfirm ${id}\` within 90 seconds.`;
}

function splitPipe(input) {
  const index = String(input || '').indexOf('|');
  return index < 0 ? null : [input.slice(0, index).trim(), input.slice(index + 1).trim()];
}

function parseRepoAndRest(input) {
  const match = String(input || '').trim().match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return { repo: match[1], rest: String(match[2] || '').trim() };
}

function usage(alias, syntax) {
  return `Usage: \`${alias} ${syntax}\``;
}

async function performWrite(action, args, token) {
  if (action === 'github disconnect') {
    const result = githubTokenVault.remove(args.senderJid);
    return { text: result.removed ? 'GitHub token removed from your account.' : 'No saved GitHub token was found.' };
  }
  if (!token) return { text: connectedHint() };
  if (action === 'ghcreate') {
    const repo = await github.createRepo({ token, name: args.name, description: args.description, isPrivate: args.isPrivate });
    return { text: `Created ${repo.private ? 'private' : 'public'} repository: ${repo.url}` };
  }
  if (action === 'ghdelrepo') {
    const result = await github.deleteRepo({ token, repoUrl: args.repo });
    return { text: `Deleted repository ${codeSafe(result.fullName)}.` };
  }
  if (action === 'ghpush') {
    const result = await github.upsertFile({ token, repoUrl: args.repo, path: args.path, content: args.content, message: `Update ${args.path} via Nick` });
    return { text: `Committed \`${codeSafe(result.path)}\` to ${codeSafe(args.repo)}: ${result.commitUrl || result.url}` };
  }
  if (action === 'ghpushzip') {
    const result = await github.upsertBinaryFile({ token, repoUrl: args.repo, path: args.path, base64: args.base64, message: `Upload ${args.path} via Nick` });
    return { text: `Uploaded \`${codeSafe(result.path)}\` to ${codeSafe(args.repo)}: ${result.commitUrl || result.url}` };
  }
  if (action === 'ghdelfile') {
    const result = await github.deleteFile({ token, repoUrl: args.repo, path: args.path });
    return { text: `Deleted \`${codeSafe(result.path)}\` from ${codeSafe(args.repo)}.` };
  }
  if (action === 'ghissue') {
    const result = await github.createIssue({ token, repoUrl: args.repo, title: args.title, body: args.body });
    return { text: `Created issue #${result.number}: ${result.url}` };
  }
  if (action === 'ghfork') {
    const result = await github.forkRepo({ token, repoUrl: args.repo });
    return { text: `Fork created: ${result.url}` };
  }
  if (action === 'ghstar') {
    const result = await github.starRepo({ token, repoUrl: args.repo });
    return { text: `Starred ${codeSafe(result.fullName)}.` };
  }
  if (action === 'ghgist') {
    const result = await github.createGist({ token, description: args.description, filename: args.filename, content: args.content });
    return { text: `Created a private gist: ${result.url}` };
  }
  return { text: 'Unknown GitHub action.' };
}

async function routeAlias(ctx, alias, input) {
  const token = tokenFor(ctx);
  const arg = String(input || '').trim();
  const repoInput = parseRepoAndRest(arg);
  try {
    if (alias === 'ghme') {
      if (!token) return { handled: true, text: connectedHint() };
      const user = await github.getCurrentUser({ token });
      return { handled: true, text: `*${safe(user.name || user.login)}* (@${safe(user.login)})\n${safe(user.url, 300)}\nRepositories: ${user.publicRepos} · Followers: ${user.followers}` };
    }
    if (alias === 'ghrepos') {
      if (!token) return { handled: true, text: connectedHint() };
      const repos = await github.listMyRepos({ token, perPage: 20, sort: 'updated' });
      return { handled: true, text: repos.length ? `*Your recent repositories*\n${repos.map((r) => `• ${safe(r.fullName)} · ${r.private ? 'private' : 'public'} · ${safe(r.defaultBranch || 'no branch')}`).join('\n')}` : 'No repositories found.' };
    }
    if (alias === 'ghsearch') {
      if (!arg) return { handled: true, text: usage(alias, 'search terms') };
      const repos = await github.searchRepos({ token, query: arg });
      return { handled: true, text: repos.length ? `*GitHub search results*\n${repos.map((r) => `• ${safe(r.fullName)} ★${Number(r.stars || 0)}\n  ${safe(r.description || 'No description', 160)}\n  ${safe(r.url, 300)}`).join('\n')}` : 'No matching repositories.' };
    }
    if (alias === 'ghinfo') {
      if (!arg) return { handled: true, text: usage(alias, 'owner/repo') };
      const r = await github.getRepoInfo({ repoUrl: arg, token });
      return { handled: true, text: `*${safe(r.fullName)}* · ${r.private ? 'private' : 'public'}\n${safe(r.description || 'No description')}\nBranch: ${safe(r.defaultBranch)} · Language: ${safe(r.language || 'unknown')}\n★ ${r.stars} · Forks ${r.forks} · Open issues ${r.openIssues}\n${safe(r.url, 300)}` };
    }
    if (alias === 'ghcontents') {
      if (!repoInput) return { handled: true, text: usage(alias, 'owner/repo [path]') };
      const result = await github.getFileContents({ repoUrl: repoInput.repo, token, path: repoInput.rest || '' });
      if (result.type === 'dir') return { handled: true, text: result.entries.slice(0, 20).map((e) => `${e.type === 'dir' ? '📁' : '📄'} ${codeSafe(e.path, 180)}${e.size ? ` (${formatBytes(e.size)})` : ''}`).join('\n') || 'Empty directory.' };
      return { handled: true, text: `*${codeSafe(result.path)}* (${formatBytes(result.size || 0)})\n\`\`\`\n${String(result.content || '[Not a text file]').slice(0, 3000)}\n\`\`\`` };
    }
    if (alias === 'ghbranches') {
      if (!arg) return { handled: true, text: usage(alias, 'owner/repo') };
      const branches = await github.listBranches({ repoUrl: arg, token });
      return { handled: true, text: branches.length ? `*Branches*\n${branches.map((b) => `• ${codeSafe(b.name)}${b.protected ? ' 🔒' : ''} · ${codeSafe(b.sha, 10)}`).join('\n')}` : 'No branches found.' };
    }
    if (alias === 'ghbranch') {
      if (!repoInput || !repoInput.rest) return { handled: true, text: usage(alias, 'owner/repo branch') };
      const b = await github.getBranch({ repoUrl: repoInput.repo, branch: repoInput.rest, token });
      return { handled: true, text: `*${codeSafe(b.name)}*${b.protected ? ' · protected' : ''}\n${safe(b.message || 'No commit message', 200)}\n${codeSafe(b.sha, 40)} · ${safe(b.url, 300)}` };
    }
    if (alias === 'ghissues' || alias === 'ghprs' || alias === 'ghcommits') {
      if (!arg) return { handled: true, text: usage(alias, 'owner/repo') };
      const rows = alias === 'ghissues'
        ? (await github.listIssues({ repoUrl: arg, token, state: 'open', perPage: 10 })).map((x) => `• #${x.number} ${safe(x.title, 130)} · ${safe(x.url, 250)}`)
        : alias === 'ghprs'
          ? (await github.listPullRequests({ repoUrl: arg, token })).map((x) => `• #${x.number} ${safe(x.title, 130)} (${safe(x.head)} → ${safe(x.base)}) · ${safe(x.url, 250)}`)
          : (await github.listCommits({ repoUrl: arg, token })).map((x) => `• ${codeSafe(x.sha, 10)} ${safe(x.message, 150)} — ${safe(x.author || 'unknown')}`);
      return { handled: true, text: rows.length ? rows.join('\n') : 'No results.' };
    }
    if (alias === 'ghrelease') {
      if (!arg) return { handled: true, text: usage(alias, 'owner/repo') };
      const r = await github.getLatestRelease({ repoUrl: arg, token });
      return { handled: true, text: `*${safe(r.name || r.tag)}* (${safe(r.tag)})\n${safe(r.publishedAt)}\n${String(r.body || '').slice(0, 2200)}\n${safe(r.url, 300)}` };
    }
    if (alias === 'ghgetzip') {
      if (!repoInput) return { handled: true, text: usage(alias, 'owner/repo [branch]') };
      const archive = await github.getRepoZip({ repoUrl: repoInput.repo, branch: repoInput.rest || undefined, token });
      await ctx.sock.sendMessage(ctx.chatId, { document: archive.buffer, mimetype: 'application/zip', fileName: archive.filename, caption: `GitHub source archive (${formatBytes(archive.buffer.length)}).` });
      return { handled: true, text: '' };
    }

    let actionArgs;
    let preview;
    if (alias === 'ghcreate') {
      const match = arg.match(/^([A-Za-z0-9._-]{1,100})(?:\s+(private|public))?(?:\s+\|\s*([\s\S]*))?$/i);
      if (!match) return { handled: true, text: usage(alias, 'name [private|public] [| description]') };
      actionArgs = { name: match[1], isPrivate: String(match[2] || 'private').toLowerCase() !== 'public', description: String(match[3] || '').slice(0, 300) };
      preview = `Create ${actionArgs.isPrivate ? 'private' : 'public'} repository \`${actionArgs.name}\`${actionArgs.description ? ` — ${safe(actionArgs.description, 120)}` : ''}?`;
    } else if (alias === 'ghdelrepo' || alias === 'ghfork' || alias === 'ghstar') {
      if (!repoInput || repoInput.rest) return { handled: true, text: usage(alias, 'owner/repo') };
      actionArgs = { repo: repoInput.repo };
      preview = `${alias === 'ghdelrepo' ? 'Permanently delete' : alias === 'ghfork' ? 'Fork' : 'Star'} repository \`${repoInput.repo}\`?`;
    } else if (alias === 'ghpush' || alias === 'ghpushzip') {
      const parts = splitPipe(arg);
      const left = parts && parseRepoAndRest(parts[0]);
      if (!parts || !left || !left.rest) return { handled: true, text: usage(alias, alias === 'ghpush' ? 'owner/repo path | file content' : 'owner/repo path | base64-encoded ZIP/file (max 750 KB)') };
      if (left.rest.length > 300) return { handled: true, text: 'File path exceeds the 300-character limit.' };
      actionArgs = { repo: left.repo, path: left.rest, ...(alias === 'ghpush' ? { content: parts[1] } : { base64: parts[1] }) };
      if (!parts[1]) return { handled: true, text: 'File content cannot be empty.' };
      if (alias === 'ghpush' && Buffer.byteLength(parts[1], 'utf8') > 20000) return { handled: true, text: 'File content exceeds the 20 KB command limit.' };
      if (alias === 'ghpushzip' && parts[1].length > 1024 * 1024) return { handled: true, text: 'Base64 upload exceeds the 750 KB file limit.' };
      preview = `Commit \`${left.rest}\` to \`${left.repo}\` (${alias === 'ghpush' ? `${Buffer.byteLength(parts[1], 'utf8')} bytes` : 'base64 upload'})?`;
    } else if (alias === 'ghdelfile') {
      if (!repoInput || !repoInput.rest) return { handled: true, text: usage(alias, 'owner/repo path') };
      if (repoInput.rest.length > 300) return { handled: true, text: 'File path exceeds the 300-character limit.' };
      actionArgs = { repo: repoInput.repo, path: repoInput.rest };
      preview = `Delete \`${repoInput.rest}\` from \`${repoInput.repo}\`?`;
    } else if (alias === 'ghissue') {
      const parts = splitPipe(arg);
      const left = parts && parseRepoAndRest(parts[0]);
      if (!parts || !left || !left.rest) return { handled: true, text: usage(alias, 'owner/repo issue title | body') };
      actionArgs = { repo: left.repo, title: left.rest.slice(0, 200), body: parts[1] };
      if (Buffer.byteLength(actionArgs.body, 'utf8') > 5000) return { handled: true, text: 'Issue body exceeds the 5 KB command limit.' };
      preview = `Create issue “${safe(left.rest, 120)}” in \`${left.repo}\`?`;
    } else if (alias === 'ghgist') {
      const parts = splitPipe(arg);
      const left = parts && parts[0].match(/^([\s\S]*?)(?:\s+([A-Za-z0-9_.-]{1,100}))?$/);
      if (!parts || !left || !parts[1]) return { handled: true, text: usage(alias, 'description [filename] | content') };
      actionArgs = { description: left[1].slice(0, 200), filename: left[2] || 'gist.txt', content: parts[1] };
      if (Buffer.byteLength(actionArgs.content, 'utf8') > 20000) return { handled: true, text: 'Gist content exceeds the 20 KB limit.' };
      preview = `Create a private gist \`${actionArgs.filename}\` (${Buffer.byteLength(actionArgs.content, 'utf8')} bytes)?`;
    }
    if (actionArgs) {
      if (!token) return { handled: true, text: connectedHint() };
      return { handled: true, text: queueAction(ctx, alias, actionArgs, preview) };
    }
    return { handled: true, text: helpText() };
  } catch (error) {
    return { handled: true, text: `GitHub request failed: ${safeError(error)}` };
  }
}

/** Accept only public GitHub repos: owner/repo or an https://github.com/... link. */
function parsePublicRepo(input) {
  const raw = String(input || '').trim().replace(/\s+/g, '');
  const bad = 'Usage: `gitclone owner/repo` or `gitclone https://github.com/owner/repo` (public repos only).';
  if (!raw) return { error: bad };

  let owner;
  let repo;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    [owner, repo] = raw.split('/');
  } else {
    let url;
    try { url = new URL(raw); } catch { return { error: bad }; }
    if (!/^https?:$/i.test(url.protocol)) return { error: 'Only public GitHub HTTPS links are supported. Use `gitclone owner/repo` instead.' };
    if (url.username || url.password) return { error: 'Do not put credentials in the link — public repos need no token.' };
    if (!/^(?:www\.)?github\.com$/i.test(url.hostname)) return { error: 'Only github.com repositories are supported.' };
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return { error: bad };
    owner = parts[0];
    repo = parts[1];
  }

  repo = repo.replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)
    || [owner, repo].some((part) => part === '.' || part === '..')) {
    return { error: bad };
  }
  return { owner, repo, url: `https://github.com/${owner}/${repo}` };
}

/** Count files/bytes outside .git and collect top-level-style key files. */
function summarizeRepo(dest) {
  const found = [];
  let files = 0;
  let bytes = 0;
  const stack = [{ rel: '', depth: 0 }];
  while (stack.length && files < MAX_SCAN_FILES) {
    const { rel, depth } = stack.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(dest, rel), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (['.git', 'node_modules', 'vendor'].includes(entry.name)) continue;
      const childRel = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) {
        stack.push({ rel: childRel, depth: depth + 1 });
      } else if (entry.isFile()) {
        files++;
        try { bytes += fs.statSync(path.join(dest, childRel)).size; } catch {}
        if (depth <= 2 && KEY_FILES.has(entry.name.toLowerCase()) && found.length < 12) {
          found.push(childRel.replace(/\\/g, '/'));
        }
      }
    }
  }
  return { files, bytes, keyFiles: found.slice(0, 8) };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function handleClone(ctx, text) {
  const parsedRepo = parsePublicRepo(text.replace(/^(?:gitclone|github\s+clone)\b/i, '').trim());
  if (parsedRepo.error) return { handled: true, text: parsedRepo.error };

  const sender = String(ctx.senderJid || ctx.chatId || 'anon');
  const now = Date.now();
  if (activeClones.has(sender)) {
    return { handled: true, text: 'A clone is already running for you — wait for it to finish before starting another.' };
  }
  if (now - (lastCloneAt.get(sender) || 0) < CLONE_COOLDOWN_MS) {
    return { handled: true, text: 'Please wait a moment before cloning another repo.' };
  }
  activeClones.add(sender);
  lastCloneAt.set(sender, now);
  if (lastCloneAt.size > 500) lastCloneAt.clear();

  const root = userWorkspace.reposDir(sender);
  const dest = path.join(root, `${parsedRepo.owner}__${parsedRepo.repo}-${now}`);
  const label = `${parsedRepo.owner}/${parsedRepo.repo}`;

  try {
    const result = await gitOps.gitClone(parsedRepo.url, dest, { depth: 1, timeoutMs: 180000 });
    if (!result.ok) {
      fs.rmSync(dest, { recursive: true, force: true });
      return { handled: true, text: `Could not clone \`${codeSafe(label)}\`: ${safe(result.error, 300)}\nOnly public GitHub repos work here — private repos need your own token and the repo_work agent.` };
    }

    const stats = summarizeRepo(dest);
    if (stats.bytes > MAX_CLONE_BYTES) {
      fs.rmSync(dest, { recursive: true, force: true });
      return { handled: true, text: `That repo is too large to keep (${formatBytes(stats.bytes)}). Nothing was saved.` };
    }

    const branch = await gitOps.currentBranch(dest);
    const head = await gitOps.gitExec(['rev-parse', '--short', 'HEAD'], dest);
    userWorkspace.rememberRepo(sender, { path: dest, name: label, url: parsedRepo.url });

    const lines = [
      `*Cloned \`${codeSafe(label)}\`*`,
      `• Branch: \`${codeSafe(branch)}\` · Commit: \`${codeSafe(head.ok ? head.stdout : 'unknown', 20)}\``,
      `• Files: ${stats.files} · Size: ${formatBytes(stats.bytes)} (outside .git)`,
      stats.keyFiles.length ? `• Key files: ${stats.keyFiles.map((file) => codeSafe(file, 80)).join(', ')}` : '• Key files: none detected',
      `• Saved in your private workspace: \`${codeSafe(path.relative(process.cwd(), dest))}\``,
      'Public repo only — no GitHub token was used.',
    ];
    return { handled: true, text: lines.join('\n') };
  } catch (error) {
    fs.rmSync(dest, { recursive: true, force: true });
    return { handled: true, text: `Clone failed: ${safe(error.message, 300)}` };
  } finally {
    activeClones.delete(sender);
  }
}

async function route(ctx, input) {
  const parsed = commandPrefix.parseCommand(input);
  const text = parsed.text.trim();
  if (!isCommand(input)) return { handled: false };
  if (commandPrefix.needsPrefix(parsed)) {
    return { handled: true, text: `This command needs the configured prefix. Try: \`${parsed.prefix}${text}\`` };
  }

  // Public clone command — available to everyone, in DMs and groups, no token.
  if (/^(?:gitclone|github\s+clone)\b/i.test(text)) return handleClone(ctx, text);

  if (!ownerAllowed(ctx)) return { handled: true, text: messageLayout.accessDenied('owner') };
  if (ctx.isGroup || /@g\.us$/i.test(String(ctx.chatId || ''))) return { handled: true, text: 'For privacy, use GitHub commands in a private chat with Nick.' };

  const aliasMatch = text.match(/^(ghme|ghrepos|ghinfo|ghcreate|ghdelrepo|ghpush|ghpushzip|ghgetzip|ghcontents|ghdelfile|ghbranches|ghbranch|ghissues|ghissue|ghprs|ghrelease|ghcommits|ghsearch|ghfork|ghstar|ghgist)(?:\s+([\s\S]*))?$/i);
  if (aliasMatch) return routeAlias(ctx, aliasMatch[1].toLowerCase(), aliasMatch[2] || '');

  const confirmMatch = text.match(/^ghconfirm\s+([\w-]+)$/i);
  if (/^ghconfirm$/i.test(text)) return { handled: true, text: usage('ghconfirm', 'ID') };
  if (confirmMatch) {
    const id = confirmMatch[1];
    const pending = pendingActions.get(id);
    if (!pending) return { handled: true, text: 'That confirmation is invalid, already used, or expired.' };
    if (Date.now() >= pending.expiresAt) {
      pendingActions.delete(id);
      return { handled: true, text: 'That confirmation expired. Run the action again to request a new confirmation.' };
    }
    if (pending.senderJid !== String(ctx.senderJid || '') || pending.chatId !== String(ctx.chatId || '')) {
      return { handled: true, text: 'Only the owner who requested this action can confirm it in the same private chat.' };
    }
    pendingActions.delete(id);
    try {
      const result = await performWrite(pending.action, pending.args, tokenFor(ctx));
      return { handled: true, text: result.text };
    } catch (error) {
      return { handled: true, text: `GitHub action failed: ${safeError(error)}` };
    }
  }

  if (/^github$/i.test(text)) return { handled: true, text: helpText() };
  if (/^github\s+status$/i.test(text)) {
    const status = githubTokenVault.status(ctx.senderJid);
    return { handled: true, text: status.connected ? 'GitHub token is saved for your account.' : connectedHint() };
  }
  if (/^github\s+disconnect$/i.test(text)) {
    return { handled: true, text: queueAction(ctx, 'github disconnect', { senderJid: ctx.senderJid }, 'Remove the saved GitHub token for this account?') };
  }

  const token = tokenFor(ctx);
  if (/^gitcheck$/i.test(text)) {
    if (!token) return { handled: true, text: connectedHint() };
    try {
      const repos = await github.listMyRepos({ token, perPage: 1 });
      return { handled: true, text: `GitHub connection verified. Your token can access repositories${repos.length ? ` (for example, ${safe(repos[0].fullName)})` : ''}.` };
    } catch (error) {
      return { handled: true, text: `GitHub check failed: ${safe(error.message, 300)}` };
    }
  }

  if (/^gitrepos$/i.test(text)) {
    if (!token) return { handled: true, text: connectedHint() };
    try {
      const repos = await github.listMyRepos({ token, perPage: 10, sort: 'updated' });
      if (!repos.length) return { handled: true, text: 'No repositories were returned for this account.' };
      const lines = repos.map((repo) => `• ${safe(repo.fullName)} · ${repo.private ? 'private' : 'public'} · ${safe(repo.defaultBranch || 'no default branch')}`);
      return { handled: true, text: `*Your recent GitHub repositories*\n${lines.join('\n')}` };
    } catch (error) {
      return { handled: true, text: `Could not list repositories: ${safe(error.message, 300)}` };
    }
  }

  const repoMatch = text.match(/^(gitinfo|gitissues)(?:\s+([\s\S]+))?$/i);
  if (repoMatch) {
    const action = repoMatch[1].toLowerCase();
    const repoUrl = String(repoMatch[2] || '').trim();
    if (!repoUrl) return { handled: true, text: `Usage: \`${action} owner/repo\` or provide the GitHub repository URL.` };
    try {
      if (action === 'gitinfo') {
        const repo = await github.getRepoInfo({ repoUrl, token: token || undefined });
        const lines = [
          `*${safe(repo.fullName)}* · ${repo.private ? 'private' : 'public'}`,
          safe(repo.description || 'No description provided.'),
          `Default branch: ${safe(repo.defaultBranch || 'unknown')}`,
          `Stars: ${Number(repo.stars || 0).toLocaleString()} · Forks: ${Number(repo.forks || 0).toLocaleString()} · Open issues: ${Number(repo.openIssues || 0).toLocaleString()}`,
          `Language: ${safe(repo.language || 'not specified')} · License: ${safe(repo.license || 'not specified')}`,
          safe(repo.url, 300),
        ];
        return { handled: true, text: lines.join('\n') };
      }
      const issues = await github.listIssues({ repoUrl, token: token || undefined, state: 'open', perPage: 5 });
      if (!issues.length) return { handled: true, text: 'No open issues were returned for that repository.' };
      const lines = issues.map((issue) => `• #${issue.number} ${safe(issue.title, 140)}\n  ${safe(issue.url, 300)}`);
      return { handled: true, text: `*Open issues for ${safe(repoUrl)}*\n${lines.join('\n')}` };
    } catch (error) {
      return { handled: true, text: `GitHub request failed: ${safe(error.message, 300)}` };
    }
  }

  return { handled: false };
}

module.exports = { isCommand, route, menuCommands, publicMenuCommands };
