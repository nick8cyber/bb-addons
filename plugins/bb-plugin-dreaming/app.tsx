import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { DreamingPanel } from "./src/ui/DreamingPanel.js";
import { DreamingSettings } from "./src/ui/DreamingSettings.js";
import { usePendingBadge } from "./src/ui/usePendingBadge.js";

export { DreamingPanel, DreamingSettings, usePendingBadge };

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "dreaming",
    title: "BB Dreaming",
    icon: "Moon",
    path: "dreaming",
    component: DreamingPanel,
    experimental_useBadge: usePendingBadge,
  });

  app.slots.settingsSection({
    id: "dreaming-model",
    title: "Модель синтеза",
    component: DreamingSettings,
  });
});
