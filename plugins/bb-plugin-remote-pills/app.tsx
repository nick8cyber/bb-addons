import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { mountRemotePills } from "./browser.js";
import "./app.css";

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "remote-thread-pills",
    mount: mountRemotePills,
  });
});
