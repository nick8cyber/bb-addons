import { definePluginApp } from "@get-bb/plugin-sdk/app";

/**
 * Marks for the two web-gemini agents declared by hand in provider-acp's
 * `customAgents` setting. bb draws every hand-declared ACP agent with the same
 * generic briefcase, so the two tabs were indistinguishable. A plugin-registered
 * icon wins over bb's fallback for any provider id, so these marks apply
 * without touching how the agents are launched.
 *
 * Original artwork: a globe with a small spark for the web chat, and a plain
 * four-point spark in purple for AI Studio.
 */
const SPARK = "M12 2C12.6 7.5 16.5 11.4 22 12C16.5 12.6 12.6 16.5 12 22C11.4 16.5 7.5 12.6 2 12C7.5 11.4 11.4 7.5 12 2Z";

function WebGeminiIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" width={14} height={14} xmlns="http://www.w3.org/2000/svg" fill="none" stroke="#4285F4" strokeWidth={2}>
      <circle cx="11" cy="13" r="8.5" />
      <ellipse cx="11" cy="13" rx="3.6" ry="8.5" />
      <path d="M2.5 13h17" />
      <path d={SPARK} transform="translate(19 5) scale(.38) translate(-12 -12)" fill="#FBBC05" stroke="none" />
    </svg>
  );
}

function AiStudioIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" width={14} height={14} xmlns="http://www.w3.org/2000/svg">
      <path d={SPARK} fill="#A142F4" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_providerIcon({ providerKind: "agent", providerId: "acp-web-gemini", icon: WebGeminiIcon });
  app.slots.experimental_providerIcon({ providerKind: "agent", providerId: "acp-web-gemini-aistudio", icon: AiStudioIcon });
});
