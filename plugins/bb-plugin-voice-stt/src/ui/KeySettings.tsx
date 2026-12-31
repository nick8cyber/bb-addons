import { locale, text } from "./locale.js";
import { useEffect, useRef, useState } from "react";
import { rpc } from "./rpc.js";
import { MicSettings } from "./MicSettings.js";

type Service = "gemini" | "groq";
type Row = {
  id: string; label: string; enabled: number; provider: Service; until: number;
  successes: number; failures: number; last: string; checked: number; probe: string;
  pauses: { model: string; until: number; }[];
};
const services = { gemini: "Gemini", groq: "Groq" };
const results: Record<string, string> = { ok: text("Доступ есть", "Access confirmed"), quota: text("Лимит", "Quota reached"), auth: text("Нет доступа", "Access denied"), error: text("Ошибка", "Error"), network: text("Сбой сети", "Network error") };
const paths = {
  add: "M12 5v14M5 12h14", reload: "M20 6v5h-5M20 11a8 8 0 1 0-2 7",
  check: "M4 12l5 5L20 6", up: "M5 15l7-7 7 7", down: "M5 9l7 7 7-7",
  key: "M14 13a5 5 0 1 0-3-3L3 18v3h4v-3h3zM16.5 7h.01",
  more: "M5 12h.2M12 12h.2M19 12h.2"
};
function Icon({ name }: { name: keyof typeof paths; }) {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth={name === "more" ? 3.6 : 1.9} aria-hidden="true"><path d={paths[name]} /></svg>;
}
function duration(ms: number) {
  const s = Math.ceil(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].slice(s < 3600 ? 1 : 0).map(x => String(x).padStart(2, "0")).join(":");
}
function title(r: Row) { return r.label || services[r.provider] + " · " + r.id.slice(0, 6); }
function labelOk(value: string) { return !/[\x00-\x1f]|AIza[\w-]{15}|gsk_[\w-]{10}/.test(value); }
const request = (action: string, data: object = {}) => rpc<Row[]>("keyManager", { action, ...data });

export function KeySettings() {
  const [service, select] = useState<Service>("gemini");
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, working] = useState(false);
  const [notice, notify] = useState("");
  const [open, expand] = useState("");
  const [remove, confirm] = useState("");
  const [now, tick] = useState(Date.now);
  const seq = useRef(0);
  const [marked, mark] = useState("");
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (marked) {
      card.current?.focus({ preventScroll: true });
      card.current?.scrollIntoView({ block: "center" });
    }
  }, [marked]);
  const shown = rows.filter(r => r.provider === service);
  const active = shown.find(r => r.enabled && r.until <= now);
  function close() { expand(""); confirm(""); notify(""); mark(""); }
  async function save(secret: string, label: string) {
    const revision = ++seq.current;
    working(true); notify(text("Сохраняю ключ…", "Saving key…"));
    let saved = false;
    try {
      const { id, created, rows } = await rpc<{ id: string; created: boolean; rows: Row[]; }>("saveKey", { provider: service, secret, label });
      if (revision !== seq.current) return;
      const row = rows.find(r => r.id === id);
      if (!row) throw Error("Missing row");
      saved = true;
      setRows(rows); close(); mark(id);
      if (!created) {
        notify(row.enabled ? text("Этот ключ уже есть. Для резерва добавьте другой ключ.", "This key is already saved. Add a different key as a backup.") : text("Этот ключ уже есть и отключён. Его можно включить ниже.", "This key is already saved and disabled. Enable it below."));
        if (!row.enabled) expand(id);
        return;
      }
      notify(text("Ключ сохранён. Проверяю доступ…", "Key saved. Checking access…"));
      const checked = await request("check", { id });
      if (revision !== seq.current) return;
      setRows(checked); tick(Date.now());
      const result = checked.find(r => r.id === id);
      if (!result) { mark(""); notify(text("Ключ уже удалён.", "This key has been removed.")); return; }
      notify(text("Ключ сохранён. ", "Key saved. ") + (results[result.probe] ?? text("Проверка не завершена", "Check incomplete")) + ".");
    } catch {
      if (revision === seq.current) notify(saved ? text("Ключ сохранён. Повторите проверку доступа.", "Key saved. Please check access again.") : text("Сохранение не подтверждено. Повторите попытку, дубликат не появится.", "Save not confirmed. You can retry without creating a duplicate."));
    } finally { if (revision === seq.current) working(false); }
  }
  async function send(action: string, params: object = {}) {
    const revision = ++seq.current;
    working(true); notify(""); confirm(""); mark("");
    try {
      let data: Row[];
      if (action === "all") {
        const targets = shown.filter(r => r.enabled);
        data = rows;
        let done = 0;
        for (const target of targets) {
          if (seq.current !== revision) return;
          notify(text("Проверка ", "Checking ") + (++done) + text(" из ", " of ") + targets.length);
          data = await request("check", { id: target.id });
          if (seq.current === revision) setRows(data);
        }
        const ok = data.filter(r => r.provider === service && r.enabled && r.probe === "ok").length;
        if (seq.current === revision) notify(text("Доступ подтверждён для ", "Access confirmed for ") + ok + text(" из ", " of ") + targets.length);
      } else data = await request(action, params);
      if (seq.current !== revision) return;
      setRows(data); tick(Date.now());
      if (["remove", "rename"].includes(action)) close();
    } catch {
      if (seq.current === revision) notify(text("Не удалось выполнить запрос. Проверьте соединение и обновите список.", "Request failed. Check your connection and refresh the list."));
    } finally { if (seq.current === revision) working(false); }
  }
  useEffect(() => {
    void send("list");
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => { ++seq.current; clearInterval(timer); };
  }, []);
  return <div className="vsl-manager">
    <div className="vk-line"><h3>{text("Ключи API", "API keys")}</h3>
      <button type="button" className="vk-icon" aria-label={text("Обновить статистику", "Refresh usage")} disabled={busy} onClick={() => void send("list")}><Icon name="reload" /></button>
    </div>
    <div className="vk-tabs">
      {(["gemini", "groq"] as const).map(s => <button type="button" key={s} disabled={busy} aria-pressed={s === service}
        onClick={() => { select(s); close(); }}>{services[s]}<small>{rows.filter(r => r.provider === s).length}</small></button>)}
    </div>
    <p>{service === "gemini" ? text("Диктовка, звонки, озвучка и сжатие чатов", "Dictation, calls, speech and chat summaries") : text("Резервная диктовка после Codex", "Backup transcription after Codex")}</p>
    <div className="vk-tools">
      <button className="vk-primary" type="button" disabled={busy} onClick={() => { close(); expand("add"); }}><Icon name="add" />{text("Добавить ключ", "Add key")}</button>
      {shown.length > 0 && <button type="button" disabled={busy || !shown.some(r => r.enabled)} onClick={() => void send("all")}>{text("Проверить все", "Check all")}</button>}
    </div>
    {open === "add" && <form noValidate className="vk-box" onSubmit={e => {
      e.preventDefault();
      const f = new FormData(e.currentTarget);
      const secret = String(f.get("secret")).trim(), label = String(f.get("label")).trim();
      if (!window.isSecureContext) return notify(text("Откройте настройки через HTTPS.", "Open settings over HTTPS."));
      if (!secret) return notify(text("Вставьте ключ ", "Paste a key for ") + services[service] + ".");
      if (!labelOk(label) || label.includes(secret)) return notify(text("Не вставляйте ключ в название.", "Keep the key out of the name."));
      if (!/^[\w.-]{16,512}$/.test(secret) || (service === "groq") !== secret.startsWith("gsk_")) return notify(text("Проверьте формат ключа и выбранный сервис.", "Check the key format and selected service."));
      void save(secret, label);
    }}>
      <label>{text("Название", "Name")}<input name="label" placeholder={text("Например, Рабочий", "For example, Work")} maxLength={40} autoComplete="off" /></label>
      <label>{text("Ключ ", "API key for ")}{services[service]}<input name="secret" type="password" autoComplete="new-password" spellCheck={false} autoCapitalize="none"
        required placeholder={text("Вставьте ключ", "Paste key")} disabled={!window.isSecureContext} /></label>
      {!window.isSecureContext && <p>{text("Для добавления ключа откройте bb через HTTPS.", "Open bb over HTTPS to add a key.")}</p>}
      <div role="status">{notice}</div>
      <div className="vk-tools"><button className="vk-primary" type="submit" disabled={busy || !window.isSecureContext}>{text("Сохранить и проверить", "Save and check")}</button>
        <button type="button" disabled={busy} onClick={close}>{text("Отмена", "Cancel")}</button></div>
    </form>}
    {!marked && open !== "add" && <div role="status">{notice || (busy ? text("Обновление…", "Refreshing…") : "")}</div>}
    {!shown.length && !busy && open !== "add" && <div className="vk-empty"><Icon name="key" />{text("Нет ключей ", "No keys for ")}{services[service]}</div>}
    {shown.length > 0 && !active && <p>{text("Сейчас нет доступных ключей. Включите ключ или дождитесь окончания паузы.", "No keys are available. Enable one or wait until the cooldown ends.")}</p>}
    {shown.map((r, i) => {
      const on = !!r.enabled, paused = on && r.until > now;
      const state = !on ? "off" : paused ? "wait" : active === r ? "active" : "reserve";
      const expanded = open === r.id;
      const time = r.checked ? new Date(r.checked).toLocaleString(locale, { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      return <article className="vk-box" data-state={state} key={r.id}
        ref={marked === r.id ? card : null} tabIndex={marked === r.id ? -1 : undefined}>
        {marked === r.id && <div role="status">{notice}</div>}
        <div className="vk-line">
          <div className="vk-name"><strong>{title(r)}</strong>
            <span className="vk-badge">{!on ? text("Отключён", "Disabled") : paused ? text("Пауза · ", "Paused · ") + duration(r.until - now) : active === r ? text("Основной", "Primary") : text("Резерв", "Backup")}</span>
          </div>
          <button type="button" className="vk-icon" aria-expanded={expanded} aria-label={text("Управление ", "Manage ") + title(r)}
            onClick={() => { close(); if (!expanded) expand(r.id); }} disabled={busy}><Icon name="more" /></button>
        </div>
        <div className="vk-stats"><span>{text("Успешно ", "Successes ")}<b>{r.successes}</b></span><span>{text("Ошибки ", "Failures ")}<b>{r.failures}</b></span></div>
        {paused && <p>{results[r.last]}</p>}
        {r.pauses.filter(p => p.until > now).map(p => <p key={p.model}>{p.model}{text(" · пауза ", " · paused ")}{duration(p.until - now)}</p>)}
        <div className="vk-line"><p>{r.checked ? results[r.probe] + " · " + time : text("Без проверки", "Not checked")}</p>
          {on && <button className="vk-link" type="button" disabled={busy} onClick={() => void send("check", { id: r.id })}>{text("Проверить", "Check")}</button>}</div>
        {expanded && <div className="vk-edit">
          <form onSubmit={e => {
            e.preventDefault();
            const label = String(new FormData(e.currentTarget).get("label")).trim();
            if (!labelOk(label)) return notify(text("Укажите название без ключа.", "Enter a name without the key."));
            void send("rename", { id: r.id, label });
          }}><label>{text("Название", "Name")}<input name="label" defaultValue={r.label} maxLength={40} placeholder={title({ ...r, label: "" })} /></label>
            <button type="submit" aria-label={text("Сохранить название", "Save name")} disabled={busy}><Icon name="check" /></button></form>
          <div className="vk-line"><span>{text("Приоритет ", "Priority ")}{i + 1}{text(" из ", " of ")}{shown.length}</span>
            <div className="vk-tools">{([-1, 1] as const).map(move => <button type="button" key={move} disabled={busy || !shown[i + move]} aria-label={move < 0 ? text("Выше", "Move up") : text("Ниже", "Move down")}
              onClick={() => void send("move", { id: r.id, move })}><Icon name={move < 0 ? "up" : "down"} /></button>)}</div></div>
          {remove === r.id ? <><p>{text("Удалить «", "Delete “")}{title(r)}{text("» вместе со статистикой?", "” and its usage history?")}</p>
            <div className="vk-tools"><button className="vk-danger" type="button" onClick={() => void send("remove", { id: r.id })} disabled={busy}>{text("Да, удалить", "Confirm deletion")}</button>
              <button type="button" onClick={() => confirm("")}>{text("Отмена", "Cancel")}</button></div></> :
            <div className="vk-tools"><button type="button" disabled={busy} onClick={() => void send("enable", { id: r.id, enabled: !on })}>{on ? text("Отключить", "Disable") : text("Включить", "Enable")}</button>
              <button type="button" className="vk-danger" disabled={busy} onClick={() => confirm(r.id)}>{text("Удалить", "Delete")}</button></div>}
        </div>}
      </article>;
    })}
    {shown.length > 0 && <details><summary>{text("Как выбирается ключ", "How keys are selected")}</summary>
      <p>{text("Первый доступный ключ становится основным. При сбое используется следующий. После паузы ключ возвращается на своё место. Меню «•••» меняет порядок и название.", "The first available key is primary. If it fails, the next key takes over. A key returns to its position after cooldown. Use ••• to reorder or rename keys.")}</p>
      <p>{text("Проверка запрашивает каталог моделей. Квота конкретной модели может отличаться. Отключённые ключи пропускаются.", "Checks request the model list. Individual models may have different quotas. Disabled keys are skipped.")}</p></details>}
    <details><summary>{text("Микрофон", "Microphone")}</summary><MicSettings /></details>
  </div>;
}
