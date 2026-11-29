// Страховка для голого `node --test tests/*.test.mjs`: --test-timeout действует
// только у раннера npm test; если фикстура оставила открытые хэндлы, процесс
// файла висел бы без конца. unref-таймер сам loop не держит, но если процесс
// всё ещё жив к дедлайну — пишем диагностику и выходим (как --test-timeout,
// только мягкий потолок выше). WEB_GEMINI_TEST_WATCHDOG_MS=0 отключает.
const WATCHDOG_MS = Number(process.env.WEB_GEMINI_TEST_WATCHDOG_MS || 300_000);
if (Number.isFinite(WATCHDOG_MS) && WATCHDOG_MS > 0) {
  setTimeout(() => {
    try {
      const handles = (process._getActiveHandles ? process._getActiveHandles() : [])
        .map((h) => (h && h.constructor && h.constructor.name) || typeof h);
      process.stderr.write(
        `[test-watchdog] file still alive after ${WATCHDOG_MS}ms; active handles: ${handles.join(", ") || "?"}\n`
      );
    } catch {}
    process.exit(97);
  }, WATCHDOG_MS).unref();
}
export {};
