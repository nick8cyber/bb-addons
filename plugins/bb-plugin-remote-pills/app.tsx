import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { mountRemotePills, setBridgeAnchor } from "./browser.ts";
import "./app.css";

function RemoteThreadPillsNavBridge() {
  return (
    <a
      data-bb-remote-pills-bridge=""
      hidden
      aria-hidden="true"
      tabIndex={-1}
      ref={setBridgeAnchor}
    />
  );
}

export default definePluginApp((app) => {
  let inlineMentionsEnabled = false;
  if (typeof app.slots?.experimental_appOverlay === "function") {
    try {
      app.slots.experimental_appOverlay({
        id: "remote-thread-pills-nav",
        component: RemoteThreadPillsNavBridge,
      });
      inlineMentionsEnabled = true;
    } catch {
      inlineMentionsEnabled = false;
    }
  }

  app.contentScripts.register({
    id: "remote-thread-pills",
    mount: (ctx) => mountRemotePills(ctx, { inlineMentionsEnabled }),
  });
});
