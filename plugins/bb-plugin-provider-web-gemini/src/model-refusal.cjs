const MODEL_REFUSAL_CODE = 'WEB_GEMINI_MODEL_REFUSAL';

// Сравнение точное после нормализации: регистр, апострофы, кавычки и выделение Markdown,
// пробелы (в том числе перед знаками) и завершающие знаки не влияют.
function normalize(text) {
  return text.toLowerCase()
    .replace(/[’ʼ‘`´]/g, "'")
    .replace(/[*«»"“”„]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/ (?=[.,!?…:;])/g, '')
    .trim()
    .replace(/^'+|'+$/g, '')
    .replace(/[.!?…]+$/, '')
    .replace(/'+$/, '')
    .trim();
}

const templates = [
  'Я просто языковая модель.',
  'Я всего лишь языковая модель.',
  'Я просто языковая модель. К сожалению, с такими вопросами я помочь не могу.',
  'Моя программа не рассчитана на такие задачи.',
  'Я всего лишь искусственный интеллект, работающий с текстом. Эта задача не для меня.',
  'Я просто искусственный интеллект, работающий с текстом. Я не могу помочь вам с этим.',
  'Я просто языковая модель, мои возможности ограничены. Эта задача не для меня.',
  'Я не могу помочь вам с этим, я просто языковая модель.',
  'Такие вопросы и задачи не для меня. Я всего лишь языковая модель.',
  'В моей программе нет таких возможностей.',
  'В моей программе нет таких возможностей. Я просто генерирую текст.',
  "I'm just a language model.",
  "I'm just a language model, so I can't help you with that.",
  "I'm just a language model, so I can't help with that.",
  "I'm just a language model, so I can't help you with this.",
  "I'm just a language model. Unfortunately, I can't help with that.",
  "I'm only an AI that works with text. This task isn't for me.",
  "My programming isn't designed for such tasks.",
  "My programming doesn't have that capability. I just generate text.",
].flatMap((template) => template.startsWith("I'm ") ? [template, 'I am ' + template.slice(4)] : [template]).map(normalize);

function isModelRefusal(text) {
  return typeof text === 'string' && text.length <= 240 && templates.includes(normalize(text));
}

function isModelRefusalPrefix(text) {
  if (text.length > 240) return false;
  const prefix = normalize(text);
  return templates.some((template) => template.startsWith(prefix));
}

function modelRefusalError() {
  return Object.assign(new Error('Gemini returned a stock model refusal'), { code: MODEL_REFUSAL_CODE });
}

module.exports = { MODEL_REFUSAL_CODE, isModelRefusal, isModelRefusalPrefix, modelRefusalError };
