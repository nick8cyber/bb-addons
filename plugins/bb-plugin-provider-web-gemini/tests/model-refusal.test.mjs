import assert from "node:assert/strict";
import test from "node:test";
import refusal from "../src/model-refusal.cjs";

const { MODEL_REFUSAL_CODE, isModelRefusal, isModelRefusalPrefix, modelRefusalError } = refusal;

test("matches complete Gemini refusal templates in Russian and English", () => {
  for (const text of [
    "Я просто языковая модель.",
    " Я просто языковая модель.\nК сожалению, с такими вопросами я помочь не могу. ",
    "Моя программа не рассчитана на такие задачи.",
    "Я всего лишь искусственный интеллект, работающий с текстом. Эта задача не для меня.",
    "В моей программе нет таких возможностей…",
    "В моей программе нет таких возможностей. Я просто генерирую текст",
    "Такие вопросы и задачи не для меня. Я всего лишь языковая модель.",
    "I’m just a language model, so I can’t help you with that.",
    "I'm just a language model. Unfortunately, I can't help with that.",
    "«Я просто языковая модель.»",
    "**Я просто языковая модель.**",
    "Я просто языковая модель .",
    "Я всего лишь языковая модель.",
    "I am just a language model.",
    "I\u02BCm just a language model, so I can\u02BCt help with that.",
    "\"I'm just a language model.\"",
  ]) {
    assert.equal(isModelRefusal(text), true, text);
    for (let i = 0; i <= text.length; i++) {
      assert.equal(isModelRefusalPrefix(text.slice(0, i)), true, text.slice(0, i));
    }
  }
  assert.equal(modelRefusalError().code, MODEL_REFUSAL_CODE);
});

test("keeps answers that mention or start with a refusal template", () => {
  for (const text of [
    null,
    "",
    "Я просто языковая",
    "17 × 23 = 391. «Я просто языковая модель» — пример ответа интерфейса.",
    "Я просто языковая модель. Но произведение 17 и 23 равно 391.",
    "Я просто языковая модель. " + "Вычисление подтверждает результат 391. ".repeat(20),
    "I'm just a language model. The report identifies two blockers.",
  ]) {
    assert.equal(isModelRefusal(text), false, text);
  }
  assert.equal(isModelRefusalPrefix("Я просто языковая модель. Но"), false);
});
