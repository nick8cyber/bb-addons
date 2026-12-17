import { useCallback, useState } from "react";
import {
  experimental_ProviderModelPicker,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  type ExperimentalProviderModelPickerValue,
  type PluginSettingsSectionProps,
} from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";

const ProviderModelPicker = experimental_ProviderModelPicker;

/**
 * Settings section for selecting the synthesis model (§14.1 p.5):
 * synchronizes the four `synth*` settings with `experimental_ProviderModelPicker`
 * and persists updates via RPC `setSynthModel`.
 */
export function DreamingSettings(_props: PluginSettingsSectionProps) {
  const statusQuery = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "getStatus",
    input: null,
  });

  const setSynthModelMutation = experimental_useRpcMutation({
    contract: dreamingRpc,
    method: "setSynthModel",
  });

  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const settings = statusQuery.data?.settings;
  const pickerValue: ExperimentalProviderModelPickerValue = {
    providerId: settings?.synthProviderId ?? "agy",
    model: settings?.synthModel ?? "gemini-4-neon",
    reasoningLevel: settings?.synthReasoningLevel ?? "high",
    serviceTier: settings?.synthServiceTier ?? "default",
  };

  const handleChange = useCallback(
    async (next: ExperimentalProviderModelPickerValue) => {
      setSavedNotice(null);
      setLocalError(null);
      try {
        const res = await setSynthModelMutation.mutate({
          providerId: next.providerId,
          model: next.model,
          reasoningLevel: next.reasoningLevel,
          serviceTier: next.serviceTier,
        });
        setSavedNotice(
          `Сохранено: ${res.providerId} / ${res.model} (${res.reasoningLevel}, ${res.serviceTier})`,
        );
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    },
    [setSynthModelMutation],
  );

  const errorText = localError ?? setSynthModelMutation.error?.message ?? statusQuery.error?.message ?? null;

  return (
    <div className="flex flex-col gap-3 text-sm" data-testid="dreaming-settings">
      <p className="text-xs text-muted-foreground">
        Модель, используемая Ступенью 2 (семантический синтез снов). Остальные параметры, включая
        режим автоприменения (applyMode) и расписание, настраиваются в общей форме выше.
      </p>

      <div className="flex flex-wrap items-center gap-3">
        <ProviderModelPicker
          value={pickerValue}
          onChange={(next) => void handleChange(next)}
          disabled={statusQuery.isLoading || setSynthModelMutation.isPending}
        />
        {setSynthModelMutation.isPending ? (
          <span className="text-xs text-muted-foreground">Сохранение…</span>
        ) : null}
      </div>

      {savedNotice ? (
        <p className="text-xs text-success-foreground" data-testid="dreaming-settings-saved">
          {savedNotice}
        </p>
      ) : null}

      {errorText ? (
        <p className="text-xs text-destructive-text" data-testid="dreaming-settings-error">
          Ошибка сохранения модели синтеза: {errorText}
        </p>
      ) : null}
    </div>
  );
}
