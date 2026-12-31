import { text } from "./locale.js";
/**
 * Настройка «Микрофон на этом устройстве» (спека voice-stt-live §7.1).
 * Выбор хранится в localStorage — у мака и телефона свой. «Авто» — умный
 * выбор capture.ts (на маке пропускает iPhone/Continuity и виртуальные
 * входы). «Проверить» показывает уровень с выбранного входа 4 с.
 */
import { useEffect, useRef, useState } from "react";

import { listInputs, loadMicChoice, pickInput, saveMicChoice, type MicChoice } from "./capture.js";
import { voiceRecorder } from "./recorder.js";

const TEST_MS = 4000;

export function MicSettings() {
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [choice, setChoice] = useState<MicChoice | null>(() => loadMicChoice());
  const [needsPermission, setNeedsPermission] = useState(false);
  const [testing, setTesting] = useState(false);
  const [level, setLevel] = useState(0);
  const [testInfo, setTestInfo] = useState<string | null>(null);
  const stopTest = useRef<(() => void) | null>(null);

  const refresh = async (): Promise<void> => {
    try {
      const list = await listInputs();
      setInputs(list);
      setNeedsPermission(list.length === 0 || list.every((d) => d.label === ""));
    } catch {
      setInputs([]);
    }
  };

  useEffect(() => {
    void refresh();
    const md = navigator.mediaDevices;
    const on = () => void refresh();
    md?.addEventListener?.("devicechange", on);
    return () => {
      md?.removeEventListener?.("devicechange", on);
      stopTest.current?.();
    };
  }, []);

  const grant = async (): Promise<void> => {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    } catch {
      // отказ — список останется без названий
    }
    await refresh();
  };

  const select = (deviceId: string): void => {
    voiceRecorder.releaseMic(); // тёплый микрофон на старом устройстве — гасим
    if (deviceId === "auto") {
      saveMicChoice(null);
      setChoice(null);
      return;
    }
    const d = inputs.find((x) => x.deviceId === deviceId);
    const next = { deviceId, label: d?.label ?? "" };
    saveMicChoice(next);
    setChoice(next);
  };

  const test = async (): Promise<void> => {
    stopTest.current?.();
    setTestInfo(null);
    setTesting(true);
    try {
      const picked = await pickInput(new Set());
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: picked.deviceId !== null ? { deviceId: { exact: picked.deviceId } } : true,
      });
      const track = stream.getAudioTracks()[0];
      setTestInfo(`${track?.label || text("микрофон", "microphone")} · ${picked.why === "manual" ? text("выбран вручную", "manual") : text("авто", "auto")}`);
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctor();
      await ctx.resume().catch(() => {});
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      let raf = 0;
      const tick = (): void => {
        an.getFloatTimeDomainData(buf);
        let peak = 0;
        for (const x of buf) peak = Math.max(peak, Math.abs(x));
        setLevel(Math.min(1, peak * 2.2));
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      const done = (): void => {
        cancelAnimationFrame(raf);
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        setTesting(false);
        setLevel(0);
        stopTest.current = null;
      };
      stopTest.current = done;
      setTimeout(() => {
        if (stopTest.current === done) done();
      }, TEST_MS);
      await refresh(); // после разрешения появятся названия
    } catch (e) {
      setTesting(false);
      setTestInfo(`${text("Не удалось открыть микрофон", "Cannot open microphone")} · ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const current = choice?.deviceId ?? "auto";
  const missing = choice !== null && !inputs.some((d) => d.deviceId === choice.deviceId || d.label === choice.label);

  return (
    <div className="vsl-set">
      <label className="vsl-set-row">
        <span className="vsl-set-label">{text("Микрофон на этом устройстве", "Microphone on this device")}</span>
        <select className="vsl-set-select" value={current} onChange={(e) => select(e.target.value)}>
          <option value="auto">{text("Авто (рекомендуется)", "Auto (recommended)")}</option>
          {inputs.map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `${text("Микрофон", "Microphone")} ${i + 1}`}
            </option>
          ))}
          {missing && choice !== null && <option value={choice.deviceId}>{choice.label || text("выбранный", "selected")} {text("(не подключён)", "(disconnected)")}</option>}
        </select>
      </label>
      <p className="vsl-set-hint">
        {text("На Mac автовыбор пропускает iPhone и виртуальные входы. Выбор сохраняется на этом устройстве.", "On Mac, Auto skips iPhone and virtual inputs. Your choice is saved on this device.")}
        {missing ? text(" Выбранный микрофон не подключён — пока используется авто.", " Selected microphone disconnected. Using Auto.") : ""}
      </p>
      <div className="vsl-set-row">
        {needsPermission && (
          <button type="button" className="vsl-set-btn" onClick={() => void grant()}>
            {text("Показать названия микрофонов", "Show microphone names")}
          </button>
        )}
        <button type="button" className="vsl-set-btn" disabled={testing} onClick={() => void test()}>
          {testing ? text("Говорите…", "Speak now…") : text("Проверить", "Test")}
        </button>
        <span className="vsl-level vsl-set-level" aria-hidden="true">
          <span className="vsl-level-fill" style={{ width: `${Math.round(level * 100)}%` }} />
        </span>
      </div>
      {testInfo !== null && <p className="vsl-set-hint">{testInfo}</p>}
    </div>
  );
}
