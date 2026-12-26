/**
 * Minimal fake DOM for mounting the built settings UI (`dist/app.js`) with
 * `react-dom/client` in Node, plus element lookup and event helpers.
 * Shared by `harness-rpc-cli-ui.mjs` and `harness-settings-layout.mjs`.
 */

export function createMinimalDom() {
  class FakeEvent {
    constructor(type, target) {
      this.type = type;
      this.target = target;
      this.currentTarget = target;
      this.defaultPrevented = false;
      this.bubbles = true;
      this._stopped = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopped = true;
    }
    stopImmediatePropagation() {
      this._stopped = true;
    }
  }

  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this._listeners = new Map();
    }
    addEventListener(type, fn, opts) {
      const capture = opts === true || (typeof opts === "object" && opts !== null && Boolean(opts.capture));
      let arr = this._listeners.get(type);
      if (!arr) this._listeners.set(type, (arr = []));
      arr.push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = opts === true || (typeof opts === "object" && opts !== null && Boolean(opts.capture));
      const arr = this._listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((item) => item.fn === fn && item.capture === capture);
      if (idx !== -1) arr.splice(idx, 1);
    }
    dispatchEvent(event) {
      const path = [];
      let cur = this;
      while (cur) {
        path.push(cur);
        cur = cur.parentNode;
      }
      // Capture phase (root -> target)
      for (let i = path.length - 1; i >= 0; i--) {
        if (event._stopped) break;
        const node = path[i];
        event.currentTarget = node;
        for (const entry of [...(node._listeners?.get(event.type) ?? [])]) {
          if (entry.capture) entry.fn.call(node, event);
        }
      }
      // Bubble phase (target -> root)
      if (event.bubbles) {
        for (let i = 0; i < path.length; i++) {
          if (event._stopped) break;
          const node = path[i];
          event.currentTarget = node;
          for (const entry of [...(node._listeners?.get(event.type) ?? [])]) {
            if (!entry.capture) entry.fn.call(node, event);
          }
        }
      }
      return !event.defaultPrevented;
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== "" && v !== null && v !== undefined) {
        const t = new FakeText(String(v));
        t.ownerDocument = this.ownerDocument;
        this.appendChild(t);
      }
    }
  }

  class FakeText extends FakeNode {
    constructor(text) {
      super(3, "#text");
      this._text = String(text);
    }
    get nodeValue() {
      return this._text;
    }
    set nodeValue(v) {
      this._text = String(v);
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName, ownerDocument) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.attributes = {};
      this.style = {};
      this.disabled = false;
      this.type = "";
      this._value = "";
      this._checked = false;
      this._selected = false;
    }
    get selected() {
      return this._selected;
    }
    set selected(v) {
      const next = Boolean(v);
      this._selected = next;
      if (next && this.tagName === "OPTION" && this.parentNode?.tagName === "SELECT") {
        for (const o of this.parentNode.options) {
          if (o !== this) o._selected = false;
        }
      }
    }
    get value() {
      if (this.tagName === "SELECT") {
        const sel = this.options.find((o) => o.selected);
        return sel ? sel.value : (this.options[0]?.value ?? "");
      }
      return this._value;
    }
    set value(v) {
      const s = v === undefined || v === null ? "" : String(v);
      this._value = s;
      if (this.tagName === "SELECT") {
        for (const o of this.options) {
          o.selected = o.value === s;
        }
      }
    }
    get checked() {
      return this._checked;
    }
    set checked(v) {
      this._checked = Boolean(v);
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === "disabled") this.disabled = true;
      if (k === "checked") this._checked = true;
      if (k === "value") this._value = s;
      if (k === "type") this.type = s;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === "disabled") this.disabled = false;
      if (k === "checked") this._checked = false;
    }
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    }
    hasAttribute(k) {
      return Object.hasOwn(this.attributes, k);
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    get options() {
      return this.childNodes.filter((c) => c.tagName === "OPTION");
    }
    get selectedOptions() {
      return this.options.filter((o) => o.selected);
    }
  }

  const docListeners = new Map();
  const doc = {
    nodeType: 9,
    activeElement: null,
    oninput: null,
    onchange: null,
    addEventListener(type, fn) {
      let arr = docListeners.get(type);
      if (!arr) docListeners.set(type, (arr = []));
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = docListeners.get(event.type);
      if (list) {
        for (const fn of [...list]) fn.call(doc, event);
      }
      return !event.defaultPrevented;
    },
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      const t = new FakeText(text);
      t.ownerDocument = doc;
      return t;
    },
    createComment() {
      return new FakeNode(8, "#comment");
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return { doc, FakeNode, FakeElement, FakeEvent };
}

export function findAll(root, pred, out = []) {
  if (pred(root)) out.push(root);
  for (const child of root.childNodes ?? []) {
    findAll(child, pred, out);
  }
  return out;
}

export function findByAriaLabel(root, label) {
  return findAll(root, (n) => n.nodeType === 1 && n.getAttribute("aria-label") === label)[0];
}

export function setInputValue(el, value, FakeEvent, ReactDOM) {
  const protoDesc = Object.getOwnPropertyDescriptor(el.constructor.prototype, "value");
  if (protoDesc?.set) {
    protoDesc.set.call(el, value);
  } else {
    el.value = value;
  }
  ReactDOM.flushSync(() => {
    el.dispatchEvent(new FakeEvent("input", el));
    el.dispatchEvent(new FakeEvent("change", el));
  });
}

export function clickElement(el, FakeEvent, ReactDOM) {
  if (el.disabled) return;
  if (el.tagName === "INPUT" && el.type === "checkbox") {
    const protoDesc = Object.getOwnPropertyDescriptor(el.constructor.prototype, "checked");
    if (protoDesc?.set) protoDesc.set.call(el, !el.checked);
    else el.checked = !el.checked;
  }
  ReactDOM.flushSync(() => {
    el.dispatchEvent(new FakeEvent("click", el));
    if (el.tagName === "INPUT" && el.type === "checkbox") {
      el.dispatchEvent(new FakeEvent("change", el));
    }
  });
}
