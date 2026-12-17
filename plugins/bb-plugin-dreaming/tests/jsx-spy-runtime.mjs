import { Fragment, jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";

export { Fragment };

function notify(type, props) {
  const spy = globalThis.__dreamingOnJsx;
  if (typeof spy === "function") {
    spy(type, props);
  }
}

export function jsx(type, props, key) {
  notify(type, props);
  return reactJsx(type, props, key);
}

export function jsxs(type, props, key) {
  notify(type, props);
  return reactJsxs(type, props, key);
}
