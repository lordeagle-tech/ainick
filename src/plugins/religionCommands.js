'use strict';

const commandPrefix = require('./commandPrefix');

const QURAN_API_BASE = 'https://api.alquran.cloud/v1';
const QURAN_API_TIMEOUT_MS = 12000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const QURAN_READING_ALIASES = ['alquran', 'quranread', 'surah', 'ayah', 'mp3quran', 'audiosurah'];
const RELIGION_QURAN_ALIASES = ['quran', 'muslim', 'islamai', 'quranai', 'muslimgpt'];
const QURAN_ALIASES = [...QURAN_READING_ALIASES, ...RELIGION_QURAN_ALIASES];
const HYMN_ALIASES = ['hymnal', 'sdahymn', 'hymnbook', 'hymn', 'adventisthymn'];
const menuCommands = [...QURAN_ALIASES, ...HYMN_ALIASES];
const quranMenuCommands = [...QURAN_READING_ALIASES];
const religionMenuCommands = [...RELIGION_QURAN_ALIASES, ...HYMN_ALIASES];
const aiRequestTimes = new Map();
const QURAN_AI_COOLDOWN_MS = 15000;
const COMMAND_PATTERN = new RegExp(
  `^(?:${menuCommands.join('|')})(?:\\s+[\\s\\S]*)?$`,
  'i'
);

function isCommand(input) {
  return COMMAND_PATTERN.test(commandPrefix.parseCommand(input).text.trim());
}

async function requestQuran(path) {
  const url = new URL(path.replace(/^\/+/, ''), `${QURAN_API_BASE}/`);
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(QURAN_API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Quran API returned HTTP ${response.status}`);
  if (!response.body) throw new Error('Quran API returned an empty response');

  const declaredLength = Number(response.headers.get('content-length') || 0);
  if (declaredLength > MAX_RESPONSE_BYTES) throw new Error('Quran API response exceeded the size limit');
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of response.body) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_RESPONSE_BYTES) throw new Error('Quran API response exceeded the size limit');
    chunks.push(chunk);
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Quran API returned invalid JSON');
  }
  if (payload?.code !== 200 || !payload.data) {
    throw new Error('Quran API returned no results');
  }
  return payload.data;
}

function safeText(value, maxLength = 1000) {
  return String(value || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sourceLine(translation = 'Pickthall') {
  return `Source: AlQuran Cloud API · English translation: ${translation} (public-domain translation).`;
}

async function getAyah(reference) {
  const match = reference.match(/^(\d{1,3}):(\d{1,3})$/);
  if (!match) return null;
  const surahNumber = Number(match[1]);
  const ayahNumber = Number(match[2]);
  if (surahNumber < 1 || surahNumber > 114 || ayahNumber < 1) {
    throw new Error('Use a valid Quran reference, such as 2:255');
  }

  const result = await requestQuran(
    `/ayah/${surahNumber}:${ayahNumber}/editions/quran-uthmani,en.pickthall`
  );
  if (!Array.isArray(result) || result.length < 2) throw new Error('No Quran verse was returned');
  const arabic = result.find((edition) => edition.edition?.identifier === 'quran-uthmani');
  const translated = result.find((edition) => edition.edition?.identifier === 'en.pickthall');
  if (!arabic || !translated) throw new Error('Quran API returned incomplete verse data');

  const referenceText = `${translated.surah?.englishName || `Surah ${surahNumber}`} ${surahNumber}:${ayahNumber}`;
  return `📖 *${referenceText}*\n${safeText(arabic.text)}\n${safeText(translated.text)}\n\n${sourceLine(translated.edition?.englishName || 'Pickthall')}`;
}

async function searchQuran(query) {
  const searchTerm = query.slice(0, 120);
  const encoded = encodeURIComponent(searchTerm);
  const result = await requestQuran(`/search/${encoded}/all/en.pickthall`);
  const matches = result?.matches;
  if (!Array.isArray(matches) || !matches.length) return 'No Quran search results were returned.';
  const lines = matches.slice(0, 3).map((match) => {
    const ref = `${match.surah?.englishName || 'Surah'} ${match.surah?.number || ''}:${match.numberInSurah || '?'}`;
    return `• *${ref}* — ${safeText(match.text, 500)}`;
  });
  return `📖 *Quran search: ${safeText(searchTerm, 100)}*\n${lines.join('\n')}\n\n${sourceLine(matches[0].edition?.englishName || 'Pickthall')}`;
}

async function answerQuranQuery(ctx, query) {
  const requester = String(ctx.senderJid || ctx.chatId || 'unknown');
  const now = Date.now();
  const previous = aiRequestTimes.get(requester) || 0;
  if (now - previous < QURAN_AI_COOLDOWN_MS) {
    return `⏳ Please wait ${Math.ceil((QURAN_AI_COOLDOWN_MS - (now - previous)) / 1000)} seconds before another Quran AI request.`;
  }
  aiRequestTimes.set(requester, now);
  if (aiRequestTimes.size > 2000) {
    for (const [key, at] of aiRequestTimes) if (now - at > QURAN_AI_COOLDOWN_MS) aiRequestTimes.delete(key);
  }

  const sources = await searchQuran(query);
  if (/^No Quran search results/.test(sources)) return sources;
  try {
    const { AIClient } = require('../ai/client');
    const ai = new AIClient();
    const answer = await ai.simpleComplete(
      `Question: ${query.slice(0, 300)}\n\nRetrieved Quran passages:\n${sources}\n\nAnswer in a short, respectful study-note style. Base factual claims only on the supplied passages, cite their surah and ayah references, and say when the passages do not answer the question.`,
      'You are a non-authoritative Quran study assistant. Do not issue fatwas, make sectarian judgments, or present yourself as a religious authority. Distinguish your explanation from the cited scripture, avoid inventing quotations, and keep the answer under 180 words.'
    );
    return `🧠 *Quran study note*\n${answer.slice(0, 1800)}\n\n${sources}`;
  } catch (error) {
    const reason = safeText(error?.message || 'AI provider unavailable', 180);
    return `⚠️ AI explanation unavailable: ${reason}\n\n${sources}`;
  }
}

async function readSurah(number) {
  const surahNumber = Number(number);
  if (!Number.isInteger(surahNumber) || surahNumber < 1 || surahNumber > 114) {
    throw new Error('Use a surah number from 1 to 114');
  }
  const editions = await requestQuran(`/surah/${surahNumber}/editions/quran-uthmani,en.pickthall`);
  if (!Array.isArray(editions) || editions.length < 2) throw new Error('No surah data was returned');
  const arabic = editions.find((edition) => edition.edition?.identifier === 'quran-uthmani');
  const translated = editions.find((edition) => edition.edition?.identifier === 'en.pickthall');
  if (!arabic?.ayahs?.length || !translated?.ayahs?.length) throw new Error('Quran API returned incomplete surah data');

  const title = `${translated.englishName} (Surah ${surahNumber})`;
  const ayahs = translated.ayahs.slice(0, 5).map((verse, index) => {
    const arabicVerse = arabic.ayahs[index];
    return `${verse.numberInSurah}. ${safeText(arabicVerse?.text, 300)}\n${safeText(verse.text, 400)}`;
  });
  const more = translated.ayahs.length > ayahs.length
    ? `\nShowing the first ${ayahs.length} of ${translated.ayahs.length} verses. Use \`ayah ${surahNumber}:<verse>\` for a specific verse.`
    : '';
  return `📖 *${title}*\n${ayahs.join('\n')}${more}\n\n${sourceLine(translated.edition?.englishName || 'Pickthall')}`;
}

function formatAudioSurah(number) {
  const surahNumber = Number(number);
  if (!Number.isInteger(surahNumber) || surahNumber < 1 || surahNumber > 114) {
    throw new Error('Use a surah number from 1 to 114');
  }
  const audioUrl = `https://cdn.islamic.network/quran/audio-surah/128/ar.alafasy/${surahNumber}.mp3`;
  return `🎧 *Surah ${surahNumber} audio* (Mishary Rashid Alafasy)\n${audioUrl}\nSource: AlQuran Cloud audio CDN.`;
}

function hymnLookup(query) {
  const url = new URL('https://hymnary.org/search');
  url.searchParams.set('qu', query);
  return `🎼 *Hymn metadata search*\n${url.href}\nSearches title, tune, and publication details. Lyrics are not reproduced.`;
}

async function route(ctx, input) {
  const text = commandPrefix.parseCommand(input).text.trim();
  if (!isCommand(input)) return { handled: false };

  const hymn = text.match(/^(?:hymnal|sdahymn|hymnbook|hymn|adventisthymn)(?:\s+([\s\S]+))?$/i);
  if (hymn) {
    if (!hymn[1]?.trim()) {
      return { handled: true, text: 'Usage: `hymn <title, hymn number, or tune>` — metadata search only; lyrics are not reproduced.' };
    }
    return { handled: true, text: hymnLookup(hymn[1].trim().slice(0, 160)) };
  }

  const quran = text.match(/^(alquran|quranread|surah|ayah|mp3quran|audiosurah|quran|muslim|islamai|quranai|muslimgpt)(?:\s+([\s\S]+))?$/i);
  const alias = quran[1].toLowerCase();
  const query = quran[2]?.trim() || '';
  if (!query) {
    return {
      handled: true,
      text: [
        '*Quran commands*',
        '• `quran <search terms>` / `quranai <search terms>` — sourced verse search',
        '• `quranread <surah:ayah>` or `ayah <surah:ayah>` — exact verse',
        '• `surah <number>` — first five verses',
        '• `mp3quran <surah number>` / `audiosurah <surah number>` — recitation audio',
      ].join('\n'),
    };
  }

  try {
    if (alias === 'mp3quran' || alias === 'audiosurah') {
      return { handled: true, text: formatAudioSurah(query) };
    }
    if (alias === 'surah') return { handled: true, text: await readSurah(query) };
    if ((alias === 'alquran' || alias === 'quranread') && /^\d{1,3}$/.test(query)) {
      return { handled: true, text: await readSurah(query) };
    }
    if (alias === 'ayah' || alias === 'quranread') {
      const verse = await getAyah(query);
      if (!verse) throw new Error('Use a verse reference such as 2:255');
      return { handled: true, text: verse };
    }
    if (['muslim', 'islamai', 'quranai', 'muslimgpt'].includes(alias)) {
      return { handled: true, text: await answerQuranQuery(ctx, query) };
    }
    const verse = await getAyah(query);
    return { handled: true, text: verse || await searchQuran(query) };
  } catch (error) {
    const reason = String(error?.message || 'request failed').replace(/[\r\n]+/g, ' ').slice(0, 200);
    return { handled: true, text: `⚠️ Quran lookup failed: ${reason}` };
  }
}

module.exports = { isCommand, route, menuCommands, religionMenuCommands, quranMenuCommands };
