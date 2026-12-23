/**
 * Выбор второго мозга (контракт §12.11.2): движок и — штатным селектором BB —
 * провайдер, модель и reasoning агента из живого каталога этой машины.
 */
import { useEffect, useState, type ComponentProps } from "react";
import { experimental_ProviderModelPicker as ProviderModelPicker } from "@get-bb/plugin-sdk/app";

import { rpc, type BrainState } from "./rpc.js";

type AgentValue = ComponentProps<typeof ProviderModelPicker>["value"];

export function BrainSettings() {
  const [state, setState] = useState<BrainState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async (method: "brainGet" | "brainSet", input: object = {}) => {
    try {
      setState(await rpc<BrainState>(method, input));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => void load("brainGet"), []);

  return <BrainSettingsView state={state} error={error} onChange={(input) => void load("brainSet", input)} />;
}

export function BrainSettingsView({
  state,
  error,
  onChange,
}: {
  state: BrainState | null;
  error: string | null;
  onChange: (input: { engine?: BrainState["engine"]; agent?: Pick<BrainState, "providerId" | "model" | "reasoningLevel"> }) => void;
}) {
  if (!state) return error ? <span className="lc-bad">{error}</span> : <span className="lc-sub">проверяю…</span>;
  return (
    <div className="lc-brain" data-testid="brain-settings">
      <div role="radiogroup" aria-label="Второй мозг" className="lc-brain__engines">
        {(["agent", "gemini"] as const).map((engine) => (
          <label key={engine}>
            <input type="radio" name="lc-brain-engine" checked={state.engine === engine} onChange={() => onChange({ engine })} />
            <span>{engine === "agent" ? "Агент BB" : "Gemini по ключу"}</span>
          </label>
        ))}
      </div>
      {state.engine === "gemini" ? (
        <span className="lc-sub">{state.gemini}. Отвечает на вопросы, заданий с изменениями не выполняет.</span>
      ) : ProviderModelPicker ? (
        <ProviderModelPicker
          value={{ providerId: state.providerId, model: state.model, reasoningLevel: state.reasoningLevel as AgentValue["reasoningLevel"] }}
          onChange={(v) => onChange({ agent: { providerId: v.providerId, model: v.model, reasoningLevel: v.reasoningLevel } })}
        />
      ) : (
        <span>{`${state.providerId}/${state.model} (${state.reasoningLevel})`}</span>
      )}
      {state.problem && <span className="lc-bad">Не ответит: {state.problem}. Вопросы возьмёт {state.gemini}.</span>}
      {error && <span className="lc-bad">{error}</span>}
    </div>
  );
}
