async function run() {
  const { sendPrompt, ensureChrome } = require('../src/gemini-driver');
  console.log('[test-driver] Ensuring Chrome is running...');
  await ensureChrome();
  console.log('[test-driver] Chrome ready.');

  // Test 1: Exercising model ('flash') and thinking ('low') with prompt streaming
  console.log('\n[test-driver] Test 1: Exercising model="flash" and thinking="low"...');
  const t0 = Date.now();
  let streamedText1 = '';

  const result1 = await sendPrompt({
    prompt: 'Echo the single word: OK',
    model: 'flash',
    thinking: 'low',
    isNewChat: true,
    onChunk: (chunk) => {
      process.stdout.write(chunk);
      streamedText1 += chunk;
    }
  });

  const duration1 = Date.now() - t0;
  console.log(`\n[test-driver] Test 1 completed in ${duration1}ms with result: "${result1.trim()}"`);

  if (!result1 || result1.trim().length === 0) {
    throw new Error('Test 1 failed: empty response received from Gemini');
  }
  if (duration1 > 25000) {
    throw new Error(`Test 1 exceeded duration limit (${duration1}ms > 25000ms) - possible 30s timeout issue`);
  }

  // Test 2: Switching model to 'neon' to verify dynamic model transition
  console.log('\n[test-driver] Test 2: Exercising model="neon"...');
  const t1 = Date.now();
  let streamedText2 = '';

  const result2 = await sendPrompt({
    prompt: 'Echo the single word: OK',
    model: 'neon',
    isNewChat: false,
    onChunk: (chunk) => {
      process.stdout.write(chunk);
      streamedText2 += chunk;
    }
  });

  const duration2 = Date.now() - t1;
  console.log(`\n[test-driver] Test 2 completed in ${duration2}ms with result: "${result2.trim()}"`);

  if (!result2 || result2.trim().length === 0) {
    throw new Error('Test 2 failed: empty response received from Gemini');
  }

  console.log('\n[test-driver] All tests passed cleanly!');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('[test-driver] Test failed with error:', err);
    process.exit(1);
  });
} else {
  // Mock driver for acp-server tests: the server loads this module when
  // WEB_GEMINI_DRIVER_MODULE points at it — no browser is touched.
  // WEB_GEMINI_TEST_DRIVER_MODE:
  //   ok                  — always returns a completed answer
  //   stream_timeout      — always throws {code:'WEB_GEMINI_STREAM_TIMEOUT'}
  //   stream_timeout_once — first call throws STREAM_TIMEOUT, later calls succeed
  // WEB_GEMINI_TEST_DRIVER_LOG — JSONL file appended with one line per call
  // ({accountId, convId}) so tests can observe which account was attempted.
  const fs = require('fs');
  let failedOnce = false;
  module.exports = {
    sendPrompt: async (opts = {}) => {
      const logPath = process.env.WEB_GEMINI_TEST_DRIVER_LOG;
      if (logPath) {
        try {
          fs.appendFileSync(logPath, JSON.stringify({
            accountId: opts.accountId || null,
            convId: opts.convId || null,
            model: opts.model || null,
          }) + '\n');
        } catch {}
      }
      const mode = process.env.WEB_GEMINI_TEST_DRIVER_MODE || 'ok';
      if (mode === 'stream_timeout' || (mode === 'stream_timeout_once' && !failedOnce)) {
        failedOnce = true;
        const e = new Error('generation did not complete within 900s cap — response element lost or never rendered');
        e.code = 'WEB_GEMINI_STREAM_TIMEOUT';
        throw e;
      }
      const text = 'MOCK_DRIVER_ANSWER';
      if (typeof opts.onChunk === 'function') opts.onChunk(text);
      return { convId: opts.convId || 'mock-conv-1', text };
    },
  };
}
