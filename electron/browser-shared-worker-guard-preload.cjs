/* eslint-disable */
// 本文件由 electron/scripts/build-browser-bundles.cjs 从 browser-src/ 生成，请勿手工编辑。
"use strict";

// preload/browser-shared-worker-guard.ts
var import_electron = require("electron");

// shared/browser/guest-lifecycle/browser-guest-shared-worker-guard.ts
var BROWSER_SHARED_WORKER_POISONED_CHANNEL = "browser:sharedWorkerPoisoned";

// preload/browser/workers/browser-guest-shared-worker-guard.ts
function installBrowserGuestSharedWorkerGuard(isBlocked) {
  if (!window.crossOriginIsolated) {
    try {
      const root = window.top;
      const rootDocument = root?.document;
      if (!root?.crossOriginIsolated && rootDocument?.featurePolicy?.allowsFeature?.(
        "cross-origin-isolated"
      ) !== false) {
        return;
      }
    } catch {
      return;
    }
  }
  const [MARKER, SEL] = [
    /* @__PURE__ */ Symbol.for("orca.browserGuestSharedWorkerGuard"),
    "iframe,frame,object"
  ];
  const TAG = /<(?:iframe|frame|object)\b/i;
  const CE = "connected disconnected adopted connectedMove attributeChanged formAssociated formDisabled formReset formStateRestore";
  const { defineProperty: nDef, getOwnPropertyDescriptor: nDesc } = Object;
  const { apply: nApply, construct: nConstruct, get: nGet } = Reflect;
  const [nOwn, nProxy, nPush, nEach] = [
    Object.getOwnPropertyNames,
    Proxy,
    [].push,
    [].forEach
  ];
  const isObj = (v) => !!v && typeof v === "object";
  const isFn = (v) => typeof v === "function";
  const isWin = (v) => isObj(v) && "frames" in v;
  const descOf = (value) => ({
    configurable: true,
    writable: true,
    value
  });
  const tap = (v, cb) => (cb(v), v);
  const safe = (fn, fb) => {
    try {
      return fn();
    } catch {
      return fb;
    }
  };
  const def = (t, p, d) => !!safe(() => (nDef(t, p, d), 1));
  const guard = (c) => {
    safe(() => {
      if (!isWin(c) || nDesc(c, MARKER)?.value || !isFn(c.SharedWorker)) {
        return;
      }
      const [SW, Err] = [c.SharedWorker, c.DOMException ?? DOMException];
      const sw = new nProxy(SW, {
        construct: (t2, a, nt) => {
          if (safe(() => isBlocked() === true, true)) {
            throw new Err(
              "SharedWorker unavailable after noopener popup.",
              "SecurityError"
            );
          }
          return nConstruct(t2, a, nt);
        }
      });
      const desc = descOf(sw);
      void (SW.prototype && def(SW.prototype, "constructor", desc), def(c, MARKER, { value: true }));
      safe(() => !def(c, "SharedWorker", desc) && (c.SharedWorker = sw));
      const [getLen, elQsa] = [
        nDesc(c, "length")?.get,
        c.Element?.prototype.querySelectorAll
      ];
      const dfQsa = c.DocumentFragment?.prototype.querySelectorAll;
      const scan = (w) => safe(() => {
        const n = isWin(w) ? Number(w === c && getLen ? nApply(getLen, c, []) : w.length) : 0;
        for (let i = 0; isWin(w) && i < n; i++) {
          guard(w[i]);
        }
      });
      const add = (n, out) => {
        if (isObj(n) && "contentWindow" in n) {
          out.push(n);
        } else if (isObj(n) && Number(n.childElementCount) > 0) {
          const q = n.nodeType === 1 ? elQsa : n.nodeType === 11 ? dfQsa : null;
          void (typeof q === "function" && nApply(nPush, out, nApply(q, n, [SEL])));
        }
      };
      const wrap = (p, k, apply, get) => {
        const pd = p ? nDesc(p, k) : void 0;
        const f = pd?.configurable ? get ? pd.get : pd.set ?? pd.value : null;
        const slot = get ? "get" : pd?.set ? "set" : "value";
        void (p && isFn(f) && def(p, k, { ...pd, [slot]: new nProxy(f, { apply }) }));
      };
      const guardEl = (el) => isObj(el) && guard(el.contentWindow);
      let pending = null;
      const guardInserted = ({ frames, markup }) => {
        if (markup) {
          const parsed = [...frames];
          add(markup, parsed);
          nApply(nEach, parsed, [guardEl]);
        } else {
          nApply(nEach, frames, [guardEl]);
        }
      };
      const guardPending = () => {
        for (let insertion = pending; insertion; insertion = insertion.parent) {
          safe(() => guardInserted(insertion));
        }
      };
      const run = (k) => (t2, self, a) => {
        const fs = [];
        const dst = safe(() => {
          if (!k.includes("HTML") && k !== "write" && k !== "writeln") {
            const one = k === "insertBefore" || k === "replaceChild";
            return nApply(nEach, one ? [a[0]] : a, [(x) => add(x, fs)]), 0;
          }
          const [adj, raw] = [
            k === "insertAdjacentHTML",
            a[k === "insertAdjacentHTML" ? 1 : 0]
          ];
          const up = (k === "outerHTML" || adj) && isObj(self) && self.parentNode;
          if (k === "write" || k === "writeln") {
            return a.some(
              (part) => typeof part !== "string" || TAG.test(part)
            ) ? c.document.documentElement : 0;
          }
          return typeof raw !== "string" || TAG.test(raw) ? up || self : 0;
        });
        const insertion = fs.length || dst ? { frames: fs, markup: dst, parent: pending } : null;
        if (insertion) {
          pending = insertion;
        }
        try {
          return nApply(t2, self, a);
        } finally {
          if (insertion) {
            pending = insertion.parent;
            safe(() => guardInserted(insertion));
          }
        }
      };
      wrap(c, "open", (t2, s2, a) => tap(nApply(t2, s2 ?? c, a), guard));
      wrap(c, "frames", (t2, s2, a) => tap(nApply(t2, s2, a), scan), 1);
      const docWin = (v) => guard(isObj(v) ? v.defaultView : null);
      for (const el of [
        c.HTMLIFrameElement,
        c.HTMLFrameElement,
        c.HTMLObjectElement
      ]) {
        wrap(
          el?.prototype,
          "contentWindow",
          (t2, s2, a) => tap(nApply(t2, s2, a), guard),
          1
        );
        wrap(
          el?.prototype,
          "contentDocument",
          (t2, s2, a) => tap(nApply(t2, s2, a), docWin),
          1
        );
      }
      const wrapped = /* @__PURE__ */ new WeakSet();
      const cbH = {
        apply: (t2, s2, a) => (guardPending(), nApply(t2, s2, a))
      };
      const [ceMap, ceUnmap] = [/* @__PURE__ */ new WeakMap(), /* @__PURE__ */ new WeakMap()];
      const mapFn = (m, v) => isFn(v) ? m.get(v) ?? v : v;
      const elH = {
        construct: (t2, a, nt) => nConstruct(t2, a, mapFn(ceMap, nt))
      };
      for (const k of nOwn(c)) {
        const C = /^HTML.*Element$/.test(k) ? nDesc(c, k)?.value : null;
        const d = isFn(C) ? descOf(new nProxy(C, elH)) : null;
        void (d && isFn(C) && (C.prototype && def(C.prototype, "constructor", d), def(c, k, d)));
      }
      const [cer, unmap] = [
        c.CustomElementRegistry?.prototype,
        (v) => mapFn(ceUnmap, v)
      ];
      wrap(cer, "define", (t2, s2, a) => {
        const ctor = a[1];
        if (!isFn(ctor)) {
          return nApply(t2, s2, a);
        }
        const prev = ceMap.get(ctor);
        const wCtor = prev ?? new nProxy(ctor, {
          get: (tg, p, r) => nGet(tg, p, r === wCtor ? tg : r),
          construct: (tg, args, nt) => (guardPending(), nConstruct(tg, args, mapFn(ceUnmap, nt)))
        });
        if (!prev) {
          safe(() => {
            const p = isObj(ctor.prototype) ? ctor.prototype : null;
            for (const k of p ? CE.split(" ") : []) {
              const cb = p?.[`${k}Callback`];
              const w = p && isFn(cb) && !wrapped.has(cb) ? new nProxy(cb, cbH) : null;
              void (w && p && (wrapped.add(w), def(p, `${k}Callback`, descOf(w))));
            }
          });
          void (ceMap.set(ctor, wCtor), ceUnmap.set(wCtor, ctor));
        }
        try {
          return nApply(
            t2,
            s2,
            a.length > 2 ? [a[0], wCtor, a[2]] : [a[0], wCtor]
          );
        } catch (e) {
          void (!prev && (ceMap.delete(ctor), ceUnmap.delete(wCtor)));
          throw e;
        }
      });
      wrap(cer, "get", (t2, s2, a) => unmap(nApply(t2, s2, a)));
      wrap(
        cer,
        "getName",
        (t2, s2, a) => nApply(t2, s2, a.length ? [mapFn(ceMap, a[0])] : a)
      );
      wrap(cer, "whenDefined", (t2, s2, a) => {
        const p = nApply(t2, s2, a);
        return isObj(p) && isFn(p.then) ? nApply(p.then, p, [unmap]) : p;
      });
      const [t, s] = [
        "append prepend replaceChildren",
        "before after replaceWith"
      ];
      const elM = `${t} ${s} insertAdjacentElement insertAdjacentHTML setHTMLUnsafe innerHTML outerHTML`;
      const muts = [
        [c.Node?.prototype, "appendChild insertBefore replaceChild"],
        [c.Element?.prototype, elM],
        [c.Document?.prototype, `${t} write writeln setHTMLUnsafe`],
        [c.DocumentFragment?.prototype, t],
        [c.ShadowRoot?.prototype, "setHTMLUnsafe innerHTML"],
        [c.CharacterData?.prototype, s],
        [c.Range?.prototype, "insertNode surroundContents"]
      ];
      muts.forEach(
        ([p, ns]) => ns.split(" ").forEach((k) => wrap(p, k, run(k)))
      );
      c.document.addEventListener(
        "load",
        (event) => guardEl(event.target),
        true
      );
      scan(c);
    });
  };
  guard(window);
}

// preload/browser-shared-worker-guard.ts
var swKey = Symbol.for(BROWSER_SHARED_WORKER_POISONED_CHANNEL);
Object.defineProperty(globalThis, swKey, { configurable: true, value: true });
import_electron.contextBridge.executeInMainWorld({ func: installBrowserGuestSharedWorkerGuard, args: [() => true] });
