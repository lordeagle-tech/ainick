function stripThinkTags(text) {
  if (!text) return text;
  let s = String(text);
  // Remove model reasoning, including a block truncated before its closing tag.
  s = s.replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<(?:think|thinking|analysis|reasoning)\b[^>]*(?:>[\s\S]*)?$/gi, '');
  s = s.replace(/\x60{3}(?:thinking|reasoning|analysis)\b[\s\S]*?(?:\x60{3}|$)/gi, '');
  s = s.replace(/<\|channel\|>analysis<\|message\|>[\s\S]*?(?=<\|channel\|>final<\|message\|>|$)/gi, '');
  s = s.replace(/<\|(?:channel\|>final<\|message|end|im_end)\|>/gi, '');
  // XML-style tool call leaks (common with some providers)
  s = s.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '');
  s = s.replace(/<tool_call>[\s\S]*$/gi, '');
  s = s.replace(/<function\s*=\s*[^>]+>[\s\S]*?<\/function>/gi, '');
  s = s.replace(/<function\s*=\s*[^>]+>[\s\S]*$/gi, '');
  s = s.replace(/<parameter\s*=\s*[^>]+>[\s\S]*?<\/parameter>/gi, '');
  s = s.replace(/<\|tool_call\|>[\s\S]*?<\|tool_call\|>/gi, '');
  s = s.replace(/<\|tool_calls_section_begin\|>[\s\S]*?<\|tool_calls_section_end\|>/gi, '');
  s = s.replace(/^[ \t]*invoke[ \t]+\w+[ \t]+with[ \t]+(?=[{\[])[\s\S]*?(?=\n\n|$)/gim, '');
  // Never leak raw tool-call / function JSON into chat
  s = s.replace(/\{\s*"type"\s*:\s*"function"\s*,\s*"name"\s*:\s*"[^"]+"\s*,\s*"parameters"\s*:\s*\{[\s\S]*?\}\s*\}/gi, '');
  s = s.replace(/\{\s*"type"\s*:\s*"function"\s*,[\s\S]*?"name"\s*:\s*"[^"]+"[\s\S]*?\}/gi, '');
  s = s.replace(/```(?:json|tool|function)?\s*\{\s*"type"\s*:\s*"function"[\s\S]*?```/gi, '');
  s = s.replace(/^\s*\{\s*"type"\s*:\s*"function"[\s\S]*\}\s*$/gim, '');
  s = s.replace(/\btool_call\b[\s\S]{0,40}\bfunction\s*=/gi, '');
  // Collapse leftover empty lines
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.replace(/^\s+|\s+$/g, '');
}

/** Final outbound guard — strips any residual tool/protocol text before WhatsApp. */
function sanitizeOutbound(text) {
  if (typeof text !== 'string') return '';
  const s = stripThinkTags(text);
  if (/^<\/?tool|^<function\s*=/i.test(s)) return '';
  return s;
}

const REPLY_UNAVAILABLE = "I couldn't put together a clear reply just now. Try again in a moment.";

// Provider role markers and headings used only in Nick's private context.
const INTERNAL_BLOCK = /(?:^|\n)\s*(?:#{1,6}[ \t]+|>[ \t]*)?[*_]*(?:\[\/?(?:system|developer|analysis)\]|<\|(?:system|developer|analysis|(?:im_start|start)\|>(?:system|developer|analysis))\b|<\/?(?:system|developer|analysis)\b|(?:system prompt|developer instructions|internal instructions|internal reasoning)\s*:|(?:normal chat brevity|critical image edit rule)\s*\(this turn\)\s*:|personal memory for this sender\b|\[(?:active work session|last build in this chat)\b)/i;

const TOOL_PROTOCOL = /^(?:\x60{3}(?:json|tool|function)?\s*)?(?:\[\s*)?\{\s*(?:"(?:tool_calls|function_call|tool_call_id)"\s*:|"name"\s*:\s*"(?:analyze_zip|fix_zip|build_\w+|generate_\w+|send_\w+)"\s*,\s*"(?:arguments|parameters)"\s*:)/i;

const normalizeForComparison = value => String(value || '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim();

// Match substantial excerpts of this turn's private instructions without
// treating common phrases or a user's discussion of prompts as a leak.
function createReplyGuard(...instructions) {
  const exact = new Set();
  const excerpts = new Set();
  for (const instruction of instructions) {
    for (const piece of String(instruction || '').split(/\r?\n|(?<=[.!?])\s+/)) {
      const normalized = normalizeForComparison(piece);
      const wordCount = normalized.split(' ').length;
      if (normalized.length >= 24 && wordCount >= 5) exact.add(normalized);
      if (normalized.length >= 45 && wordCount >= 8) excerpts.add(normalized);
    }
  }

  return value => {
    if (typeof value !== 'string' || TOOL_PROTOCOL.test(value.trim())) return '';
    const text = sanitizeOutbound(value);
    if (!text || INTERNAL_BLOCK.test(text)) return '';
    const normalized = normalizeForComparison(text);
    if (exact.has(normalized)) return '';
    const padded = ' ' + normalized + ' ';
    for (const excerpt of excerpts) {
      if (padded.includes(' ' + excerpt + ' ')) return '';
    }
    return text;
  };
}

module.exports = { createReplyGuard, sanitizeOutbound, REPLY_UNAVAILABLE };
