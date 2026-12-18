'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const { createReplyGuard, REPLY_UNAVAILABLE } = require('../src/ai/replyGuard');

const privateRule = 'Keep replies short and answer in one to three sentences.';
const userText = 'Hey Nick, how are you?';
const naturalReply = 'I’m good! How’s your day going?';

function mockAgent(replies, maxToolSteps = 1) {
  const filename = require.resolve('../src/ai/client');
  const clientModule = { exports: {} };
  const localRequire = Module.createRequire(filename);
  const toolCalls = [];
  const mocks = new Map([
    ['axios', {}],
    ['../config', { ai: { baseUrl: 'https://example.invalid/v1', maxToolSteps } }],
    ['../logger', { warn() {} }],
    ['../db', { Collection: class {} }],
    ['./tools', { getToolsFor: () => [], executeTool: (...args) => {
      toolCalls.push(args);
      return { ok: true };
    } }],
  ]);
  const loadClient = vm.runInThisContext(Module.wrap(fs.readFileSync(filename, 'utf8')), { filename });
  loadClient(clientModule.exports, spec => mocks.has(spec) ? mocks.get(spec) : localRequire(spec), clientModule);

  const agent = Object.create(clientModule.exports.AIClient.prototype);
  const requests = [];
  agent._completion = async (messages, tools) => {
    const reply = replies[requests.length];
    requests.push({ messages: structuredClone(messages), tools });
    assert.notEqual(reply, undefined, 'Unexpected provider request');
    return typeof reply === 'string' ? { role: 'assistant', content: reply } : reply;
  };
  return { agent, requests, toolCalls };
}

test('reply guard removes reasoning and rejects private instructions or tool envelopes', () => {
  const guard = createReplyGuard(privateRule);
  assert.equal(guard(privateRule), '');
  assert.equal(guard(`Sure. ${privateRule} What’s up?`), '');
  assert.equal(guard('<thinking>Incomplete reasoning'), '');
  assert.equal(guard(`<analysis>Private reasoning</analysis>${naturalReply}`), naturalReply);
  assert.equal(guard('<|channel|>analysis<|message|>private<|end|><|channel|>final<|message|>Hey!'), 'Hey!');
  assert.equal(guard('Normal chat brevity (this turn): use a short reply.'), '');
  assert.equal(guard('{"tool_calls":[{"id":"test"}]}'), '');
  assert.equal(guard('Analysis:\nThe two options cost about the same.'), 'Analysis:\nThe two options cost about the same.');
  assert.equal(guard('❤'), '❤');
  assert.equal(guard('To invoke Python with a script, run python app.py.'), 'To invoke Python with a script, run python app.py.');
  assert.equal(guard('# **System prompt:** This is private.'), '');
  assert.equal(guard('{"name":"send_file","arguments":{}}'), '');
});

test('a leaked answer and polluted history are withheld from a text-only retry', async () => {
  const { agent, requests } = mockAgent([{ role: 'assistant', content: privateRule }, naturalReply]);
  const toolCtx = { isGroup: false };
  const priorUser = { role: 'user', content: 'Hello' };
  const priorReply = { role: 'assistant', content: 'Hi there!' };
  const result = await agent.runAgent({
    system: privateRule,
    history: [priorUser, priorReply, { role: 'assistant', content: privateRule }],
    userText,
    toolCtx,
  });
  assert.equal(result, naturalReply);
  assert.deepEqual(toolCtx.history, [priorUser, priorReply]);
  assert.deepEqual(requests[1].tools, []);
  assert.match(requests[1].messages[0].content, /Answer the latest user message/);
  assert.deepEqual(requests[1].messages.slice(1), [priorUser, priorReply, { role: 'user', content: userText }]);
});

test('repeated leaks and tool-budget exhaustion return only the safe fallback', async () => {
  const leaked = { role: 'assistant', content: privateRule };
  for (const [replies, maxToolSteps, callCount] of [
    [['<thinking>unfinished', leaked], 1, 2],
    [['<think>hidden</think>', { role: 'assistant', content: '', tool_calls: [{ id: 'unexpected', function: { name: 'unused', arguments: '{}' } }] }], 1, 2],
    [[leaked], 0, 1],
  ]) {
    const { agent, requests, toolCalls } = mockAgent(replies, maxToolSteps);
    assert.equal(await agent.runAgent({ system: privateRule, userText, toolCtx: {} }), REPLY_UNAVAILABLE);
    assert.equal(requests.length, callCount);
    assert.deepEqual(toolCalls, []);
  }
});
