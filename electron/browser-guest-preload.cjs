/* eslint-disable */
// 本文件由 electron/scripts/build-browser-bundles.cjs 从 browser-src/ 生成，请勿手工编辑。
"use strict";

// preload/browser-guest.ts
var import_electron = require("electron");

// shared/browser/guest-lifecycle/browser-guest-link-chord-click.ts
var BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL = "browser:guestLinkChordClick";

// shared/browser/guest-lifecycle/browser-guest-noopener-navigation.ts
var BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL = "browser:guestNoOpenerNavigation";

// preload/browser/links/browser-guest-link-chord-click-report.ts
function installBrowserGuestLinkChordClickReport(send) {
  const report = (event) => {
    if (event.isTrusted && event.button === 0 && event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey)) {
      send({
        shiftKey: true,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: false
      });
    }
  };
  window.addEventListener("click", report, true);
}

// preload/browser/links/browser-guest-noopener-navigation-report.ts
var SAME = /* @__PURE__ */ new Set(["_self", "_parent", "_top"]);
var tok = (v, t) => Boolean(
  v && new RegExp(`(?:^|[\\t\\n\\f\\r ])${t}(?:$|[\\t\\n\\f\\r ])`, "i").test(v)
);
var targetOf = (raw, doc) => raw?.trim() || doc.querySelector("base[target]")?.getAttribute("target")?.trim() || "";
function installBrowserGuestNoOpenerNavigationReport(send) {
  let latestId = 0;
  const selfSandboxed = () => {
    try {
      for (let w = window; w; w = w.parent === w ? null : w.parent) {
        const sb = w.frameElement?.getAttribute("sandbox");
        if (typeof sb === "string" && !tok(sb, "allow-popups-to-escape-sandbox")) {
          return true;
        }
      }
    } catch {
    }
    return false;
  };
  const emit = (e, kind, url, tgt, rel) => {
    const low = tgt.toLowerCase();
    const noOp = tok(rel, "noopener") || tok(rel, "noreferrer");
    if (tgt && !SAME.has(low) && (noOp || low === "_blank" && !tok(rel, "opener"))) {
      const id = ++latestId;
      const sb = selfSandboxed() ? { sandboxed: true } : {};
      send({
        kind,
        url,
        target: tgt,
        suppressReferrer: tok(rel, "noreferrer"),
        ...sb
      });
      queueMicrotask(
        () => void (e.defaultPrevented && id === latestId && send(null))
      );
    }
  };
  const isLink = (n) => n instanceof HTMLAnchorElement || n instanceof HTMLAreaElement;
  const defer = (t, fn) => window.addEventListener(
    t,
    (cap) => {
      const path = typeof cap.composedPath === "function" ? cap.composedPath() : [];
      if (path.length >= 2) {
        const stops = [
          ...path.slice(1, -1).toReversed().map((x) => [x, true]),
          ...(cap.bubbles ? path : [path[0]]).map((x) => [x, false])
        ];
        const arm = (i) => {
          const [tgt, c] = stops[i];
          const on = (e) => {
            if (e === cap) {
              void (clearTimeout(tm), tgt.removeEventListener(t, on, c));
              void (cap.cancelBubble || i + 1 >= stops.length ? fn(cap, path) : arm(i + 1));
            }
          };
          const tm = setTimeout(() => tgt.removeEventListener(t, on, c), 0);
          tgt.addEventListener(t, on, c);
        };
        arm(0);
      }
    },
    true
  );
  defer("click", (e, p) => {
    const ok = !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    const n = ok && !e.altKey ? p.find(isLink) : void 0;
    if (n) {
      const tgt = n.href && !n.hasAttribute("download") ? targetOf(n.target, n.ownerDocument) : "";
      emit(e, "link", n.href, tgt, n.rel);
    }
  });
  defer("submit", (e) => {
    if (e.isTrusted && !e.defaultPrevented && e.target instanceof HTMLFormElement) {
      const [form, doc] = [e.target, e.target.ownerDocument ?? document];
      const sub = e.submitter instanceof HTMLElement ? e.submitter : null;
      const a = (k) => sub?.getAttribute(`form${k}`) ?? form.getAttribute(k);
      const m = (a("method") || "").trim().toLowerCase();
      const tgt = m === "dialog" || m === "post" ? "" : targetOf(a("target"), doc);
      let url = a("action")?.trim() ?? "";
      try {
        url = new URL(url || doc.URL, doc.baseURI).href;
      } catch {
      }
      emit(e, "form", url, tgt, form.getAttribute("rel"));
    }
  });
  const [seen, iframes] = [
    /* @__PURE__ */ new WeakSet(),
    document.getElementsByTagName("iframe")
  ];
  let [hostR, lastR, lastSafe] = [false, false, 0];
  const scan = (force = false) => {
    if (force || iframes.length || lastSafe || lastR) {
      let safeOpaque = 0;
      for (const el of iframes) {
        const sb = el.getAttribute("sandbox");
        if (sb !== null && tok(sb, "allow-popups") && !tok(sb, "allow-popups-to-escape-sandbox")) {
          void (seen.add(el), hostR = true);
        } else if (sb !== null && !seen.has(el) && !tok(sb, "allow-same-origin")) {
          safeOpaque += 1;
        }
      }
      if (force || hostR !== lastR || safeOpaque !== lastSafe) {
        ;
        [lastR, lastSafe] = [hostR, safeOpaque];
        send({ kind: "sandbox", restricted: hostR, safeOpaque });
      }
    }
  };
  const moOpts = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["sandbox"]
  };
  const MO = globalThis.MutationObserver;
  void (MO && new MO(() => scan()).observe(document, moOpts));
  scan();
  const reset = { kind: "sandbox", restricted: false, safeOpaque: -1 };
  window.addEventListener(
    "pagehide",
    () => void ((lastR || lastSafe > 0) && send(reset))
  );
  window.addEventListener(
    "pageshow",
    (e) => void (e.persisted && (hostR || lastSafe) && scan(true))
  );
}

// preload/browser/passwords/browser-password-element-tokens.ts
function createElementToken() {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, "0")
  ).join("");
}
var PRUNE_THRESHOLD = 256;
function createBrowserPasswordElementTokens() {
  const tokenByTarget = /* @__PURE__ */ new WeakMap();
  const targetByToken = /* @__PURE__ */ new Map();
  const prune = () => {
    for (const [token, ref] of targetByToken) {
      if (ref.deref() === void 0) {
        targetByToken.delete(token);
      }
    }
  };
  return {
    tokenFor(target) {
      const existing = tokenByTarget.get(target);
      if (existing) {
        return existing;
      }
      if (targetByToken.size >= PRUNE_THRESHOLD) {
        prune();
      }
      const token = createElementToken();
      tokenByTarget.set(target, token);
      targetByToken.set(token, new WeakRef(target));
      return token;
    },
    resolve(token) {
      return targetByToken.get(token)?.deref() ?? null;
    }
  };
}
function createBrowserPasswordWeakElementSet() {
  const refs = /* @__PURE__ */ new Set();
  const refByElement = /* @__PURE__ */ new WeakMap();
  const prune = () => {
    for (const ref of refs) {
      const element = ref.deref();
      if (!element || !element.isConnected) {
        refs.delete(ref);
        if (element) {
          refByElement.delete(element);
        }
      }
    }
  };
  return {
    add(element) {
      if (!element.isConnected || refByElement.has(element)) {
        return;
      }
      if (refs.size >= PRUNE_THRESHOLD) {
        prune();
      }
      const ref = new WeakRef(element);
      refs.add(ref);
      refByElement.set(element, ref);
    },
    delete(element) {
      const ref = refByElement.get(element);
      if (ref) {
        refs.delete(ref);
        refByElement.delete(element);
      }
    },
    hasMatching(predicate) {
      prune();
      for (const ref of refs) {
        const element = ref.deref();
        if (element && predicate(element)) {
          return true;
        }
      }
      return false;
    }
  };
}

// preload/browser/passwords/browser-password-field-rules.ts
var TEXT_LIKE_TYPES = /* @__PURE__ */ new Set([
  "text",
  "email",
  "number",
  "search",
  "tel",
  "url"
]);
var OTP_PATTERN = /one.?time|\b(otp|otc|totp|sms|2fa|mfa)(?:code)?\b|verif(y|ication)?.?code|two.?factor|2.?factor|security.?code/i;
var SSN_PATTERN = /ssn|social.?security/i;
var CVC_PATTERN = /cvc|cvv|csc|card.?(verification|security)/i;
var USERNAME_WORDS_PATTERN = /user.?name|login|email|e-mail|account|userid|user.?id|identifier/i;
var SEARCH_TOKENS = /* @__PURE__ */ new Set(["search", "query", "find"]);
var NEWSLETTER_PATTERN = /newsletter|subscri(be|ption)|mailing.?list/i;
var USERNAME_STEP_PATTERN = /sign.?in|log.?in|continue|next/i;
var USERNAME_PLACEHOLDER_VALUES = /* @__PURE__ */ new Set([
  "email",
  "username",
  "username or email"
]);
function autocompleteRoleToken(autocomplete) {
  const tokens = autocomplete.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.at(-1) === "webauthn") {
    tokens.pop();
  }
  return tokens.at(-1) ?? "";
}
function isPasswordLikeField(field) {
  return field.type === "password" || field.wasPassword;
}
function isCredentialInputType(type, wasPassword) {
  return type === "password" || wasPassword || TEXT_LIKE_TYPES.has(type);
}
function isCandidatePasswordFormField(field) {
  if (field.disabled || !isCredentialInputType(field.type, field.wasPassword)) {
    return false;
  }
  const role = autocompleteRoleToken(field.autocomplete);
  if (role === "one-time-code" || role.startsWith("cc-")) {
    return false;
  }
  const nameAndId = words(`${field.name} ${field.id}`).join(" ");
  return !OTP_PATTERN.test(nameAndId) && !SSN_PATTERN.test(nameAndId) && !CVC_PATTERN.test(nameAndId);
}
function matchesUsernameWords(field) {
  return [
    field.name,
    field.id,
    field.labelText,
    field.placeholder,
    field.ariaLabel
  ].some((text) => USERNAME_WORDS_PATTERN.test(text));
}
function words(text) {
  return text.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).map((word) => word.toLowerCase());
}
function isSearchField(field) {
  if (field.type === "search") {
    return true;
  }
  return [field.name, field.id, field.placeholder].some(
    (text) => words(text).some((word) => SEARCH_TOKENS.has(word))
  );
}
function isNewsletterForm(text, fields) {
  return NEWSLETTER_PATTERN.test(text) || fields.some((field) => NEWSLETTER_PATTERN.test(`${field.name} ${field.id}`));
}
function mentionsUsernameStep(text) {
  return USERNAME_STEP_PATTERN.test(text);
}
function isPlaceholderUsernameValue(value) {
  const normalized = value.trim().toLowerCase();
  return normalized === "" || USERNAME_PLACEHOLDER_VALUES.has(normalized) || normalized.startsWith("@");
}

// preload/browser/passwords/browser-password-field-fill.ts
var MIN_FILL_SIZE_PX = 10;
var MIN_EFFECTIVE_OPACITY = 0.1;
function isBrowserPasswordFillRequest(value) {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = { ...value };
  return typeof candidate.requestId === "string" && typeof candidate.fieldToken === "string" && typeof candidate.password === "string" && (candidate.username === null || typeof candidate.username === "string");
}
function parentAcrossShadow(element) {
  if (element.parentElement) {
    return element.parentElement;
  }
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
function hasVisibleStyleChain(input) {
  if (getComputedStyle(input).visibility === "hidden") {
    return false;
  }
  let opacity = 1;
  for (let element = input; element; element = parentAcrossShadow(element)) {
    const style = getComputedStyle(element);
    if (style.display === "none") {
      return false;
    }
    const own = Number.parseFloat(style.opacity);
    opacity *= Number.isFinite(own) ? own : 1;
    if (opacity < MIN_EFFECTIVE_OPACITY) {
      return false;
    }
  }
  return true;
}
function isTopmostAtCentre(input, rect) {
  const root = input.getRootNode();
  const scope = root instanceof ShadowRoot ? root : input.ownerDocument;
  const hit = scope.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2
  );
  if (!hit) {
    return false;
  }
  if (hit === input || input.contains(hit)) {
    return true;
  }
  return Array.from(input.labels ?? []).some(
    (label) => label === hit || label.contains(hit)
  );
}
function isSameUsername(current, chosen) {
  return current.trim().toLowerCase() === chosen.trim().toLowerCase();
}
function refusalFor(input) {
  if (!input.isConnected) {
    return "field-gone";
  }
  if (input.disabled || input.readOnly) {
    return "not-editable";
  }
  const rect = input.getBoundingClientRect();
  if (rect.width < MIN_FILL_SIZE_PX || rect.height < MIN_FILL_SIZE_PX) {
    return "not-visible";
  }
  return hasVisibleStyleChain(input) && isTopmostAtCentre(input, rect) ? null : "not-visible";
}
function writeValue(input, value) {
  input.focus();
  const nativeValueSetter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  if (nativeValueSetter) {
    nativeValueSetter.call(input, value);
  } else {
    input.value = value;
  }
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}
function applyBrowserPasswordFill(request, context) {
  const refuse = (reason) => ({
    requestId: request.requestId,
    ok: false,
    reason
  });
  const target = context.resolveField(request.fieldToken);
  const form = target?.isConnected ? context.scanner.scanFormOf(target) : null;
  if (!target || !form) {
    return refuse("field-gone");
  }
  const { parsed } = form;
  const passwordInputs = [
    parsed.password,
    parsed.newPassword,
    parsed.confirmPassword
  ].map((field) => field?.element ?? null);
  const usernameInput = parsed.username?.element ?? null;
  if (target !== usernameInput && !passwordInputs.includes(target)) {
    return refuse("field-gone");
  }
  const passwordInput = passwordInputs.includes(target) ? target : parsed.password?.element ?? parsed.newPassword?.element ?? null;
  const refusal = passwordInput ? refusalFor(passwordInput) : null;
  if (!passwordInput || refusal && target === usernameInput) {
    if (!usernameInput || request.username === null) {
      return { requestId: request.requestId, ok: true };
    }
    const usernameRefusal = refusalFor(usernameInput);
    if (usernameRefusal) {
      return refuse(usernameRefusal);
    }
    writeValue(usernameInput, request.username);
    context.recordFilledValue(usernameInput, request.username);
    return { requestId: request.requestId, ok: true };
  }
  if (refusal) {
    return refuse(refusal);
  }
  if (request.username !== null && usernameInput && !isSameUsername(usernameInput.value, request.username)) {
    if (refusalFor(usernameInput) === null) {
      writeValue(usernameInput, request.username);
      context.recordFilledValue(usernameInput, request.username);
      const afterUsername = refusalFor(passwordInput);
      if (afterUsername) {
        return refuse(afterUsername);
      }
    } else if (!isPlaceholderUsernameValue(usernameInput.value)) {
      return refuse("username-mismatch");
    }
  }
  writeValue(passwordInput, request.password);
  context.recordFilledValue(passwordInput, request.password);
  return { requestId: request.requestId, ok: true };
}

// preload/browser/passwords/browser-password-guest-channels.ts
var PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS = {
  pageForms: "browserPasswords:guest:pageForms",
  typed: "browserPasswords:guest:typed",
  submitted: "browserPasswords:guest:submitted",
  formGone: "browserPasswords:guest:formGone",
  formReturned: "browserPasswords:guest:formReturned",
  fieldFocused: "browserPasswords:guest:fieldFocused",
  fieldBlurred: "browserPasswords:guest:fieldBlurred",
  fillResult: "browserPasswords:guest:fillResult"
};
var PRELOAD_BROWSER_PASSWORDS_TO_GUEST_CHANNELS = {
  enable: "browserPasswords:toGuest:enable",
  fill: "browserPasswords:toGuest:fill"
};

// preload/browser/passwords/browser-password-form-parser.ts
function rolesFromAutocomplete(passwords) {
  const current = passwords.find(
    (field) => autocompleteRoleToken(field.autocomplete) === "current-password"
  );
  const fresh = passwords.filter(
    (field) => autocompleteRoleToken(field.autocomplete) === "new-password"
  );
  if (!current && fresh.length === 0) {
    return null;
  }
  return {
    password: current ?? null,
    newPassword: fresh[0] ?? null,
    confirmPassword: fresh[1] ?? null
  };
}
function rolesFromCount(passwords) {
  const visible = passwords.filter((field) => field.visible);
  const [first, second, third] = visible.length > 0 ? visible : passwords;
  const none = { password: null, newPassword: null, confirmPassword: null };
  if (!first) {
    return none;
  }
  if (!second) {
    return { ...none, password: first };
  }
  if (!third) {
    return first.value !== "" && first.value === second.value ? { ...none, newPassword: first, confirmPassword: second } : { ...none, password: first, newPassword: second };
  }
  const allEmpty = first.value === "" && second.value === "" && third.value === "";
  if (!allEmpty && first.value === second.value && first.value === third.value) {
    return { ...none, password: first };
  }
  if (second.value === third.value) {
    return { password: first, newPassword: second, confirmPassword: third };
  }
  if (first.value === second.value) {
    return { ...none, newPassword: first, confirmPassword: second };
  }
  return { ...none, password: first };
}
function lastOf(fields) {
  return fields.at(-1) ?? null;
}
function findUsernameBeforePasswords(candidates, firstPassword) {
  const before = candidates.slice(0, candidates.indexOf(firstPassword)).filter((field) => !isPasswordLikeField(field) && !isSearchField(field));
  const focusable = before.filter((field) => field.visible);
  const pool = focusable.length > 0 ? focusable : before;
  return lastOf(pool.filter(matchesUsernameWords)) ?? lastOf(pool);
}
function findUsernameOnlyField(form, textFields) {
  if (isNewsletterForm(form.text, form.fields)) {
    return null;
  }
  const visible = textFields.filter((field) => field.visible);
  const byAutocomplete = textFields.find((field) => {
    const role = autocompleteRoleToken(field.autocomplete);
    return role === "username" || role === "email" && visible.length === 1 && visible[0] === field;
  });
  if (byAutocomplete) {
    return byAutocomplete;
  }
  const only = visible.length === 1 ? visible[0] : void 0;
  return only && mentionsUsernameStep(form.text) ? only : null;
}
function kindOf(roles) {
  if (roles.password && roles.newPassword) {
    return "change";
  }
  return roles.newPassword ? "signup" : "login";
}
function parsePasswordForm(form) {
  const candidates = form.fields.filter(isCandidatePasswordFormField);
  const passwords = candidates.filter(isPasswordLikeField);
  const textFields = candidates.filter(
    (field) => !isPasswordLikeField(field) && !isSearchField(field)
  );
  const autocompleteUsername = textFields.find(
    (field) => autocompleteRoleToken(field.autocomplete) === "username"
  ) ?? null;
  if (passwords.length === 0) {
    const username2 = findUsernameOnlyField(form, textFields);
    return username2 ? {
      kind: "username-only",
      username: username2,
      password: null,
      newPassword: null,
      confirmPassword: null
    } : null;
  }
  const roles = rolesFromAutocomplete(passwords) ?? rolesFromCount(passwords);
  const firstRoled = [roles.password, roles.newPassword, roles.confirmPassword].filter((field) => field !== null).sort((a, b) => candidates.indexOf(a) - candidates.indexOf(b))[0];
  if (!firstRoled) {
    return null;
  }
  const username = autocompleteUsername ?? findUsernameBeforePasswords(candidates, firstRoled);
  return { kind: kindOf(roles), username, ...roles };
}
function passwordFieldRoleIn(parsed, field) {
  if (field === parsed.username) {
    return "username";
  }
  if (field === parsed.password) {
    return "password";
  }
  return field === parsed.newPassword || field === parsed.confirmPassword ? "new-password" : null;
}

// preload/browser/passwords/browser-password-form-scan.ts
var FORM_TEXT_LIMIT = 2e3;
var BUTTON_SELECTOR = 'button, input[type="submit"], input[type="button"], [role="button"]';
var FORMLESS_BUTTON_LIMIT = 30;
function isRenderedElement(element) {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  const style = getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}
function inputFromEvent(event) {
  const target = event.composedPath()[0];
  return target instanceof HTMLInputElement ? target : null;
}
function fieldRoleOf(form, input) {
  const { parsed } = form;
  const field = [
    parsed.username,
    parsed.password,
    parsed.newPassword,
    parsed.confirmPassword
  ].find((candidate) => candidate?.element === input);
  return field ? passwordFieldRoleIn(parsed, field) : null;
}
function formRootOf(element) {
  let outermost = null;
  let node = element;
  while (node) {
    if (node instanceof HTMLFormElement) {
      outermost = node;
    }
    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }
  if (!outermost && element instanceof HTMLInputElement && element.form) {
    outermost = element.form;
  }
  return outermost ?? element.ownerDocument;
}
function controlText(element) {
  if (element instanceof HTMLInputElement) {
    return element.value;
  }
  return `${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""}`;
}
function formTextOf(root) {
  if (root instanceof HTMLFormElement) {
    const buttonValues = Array.from(
      root.querySelectorAll('input[type="submit"], input[type="button"]')
    ).map(controlText).join(" ");
    return `${(root.textContent ?? "").slice(0, FORM_TEXT_LIMIT)} ${buttonValues}`.toLowerCase();
  }
  return Array.from(root.querySelectorAll(BUTTON_SELECTOR)).slice(0, FORMLESS_BUTTON_LIMIT).map((button) => controlText(button).slice(0, 100)).join(" ").toLowerCase();
}
function labelTextOf(input) {
  return Array.from(input.labels ?? []).map((label) => label.textContent ?? "").join(" ").slice(0, 200);
}
function fieldNameOf(field) {
  if (!field) {
    return null;
  }
  return field.name || field.id || null;
}
function actionOf(root) {
  if (!(root instanceof HTMLFormElement)) {
    return null;
  }
  const attribute = root.getAttribute("action")?.trim() ?? "";
  if (attribute === "" || /^javascript:/i.test(attribute)) {
    return null;
  }
  return root.action || null;
}
function createBrowserPasswordFormScanner(valueOf) {
  const everPassword = /* @__PURE__ */ new WeakSet();
  const toggledPasswords = createBrowserPasswordWeakElementSet();
  const shadowRoots = /* @__PURE__ */ new Set();
  const formSignatures = createBrowserPasswordElementTokens();
  const notePasswordInputs = (inputs) => {
    for (const input of inputs) {
      if (input.type === "password") {
        everPassword.add(input);
      }
    }
  };
  const discoverShadowRoots = (node) => {
    const found = [];
    const visit = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let current = walker.currentNode; current; current = walker.nextNode()) {
        const shadow = current instanceof Element ? current.shadowRoot : null;
        if (shadow && !shadowRoots.has(shadow)) {
          shadowRoots.add(shadow);
          found.push(shadow);
          visit(shadow);
        }
      }
    };
    for (let root = node.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode()) {
      if (!shadowRoots.has(root)) {
        shadowRoots.add(root);
        found.push(root);
        visit(root);
      }
    }
    visit(node);
    return found;
  };
  const collectInputs = () => {
    for (const root of shadowRoots) {
      if (!root.host.isConnected) {
        shadowRoots.delete(root);
      }
    }
    if (shadowRoots.size === 0) {
      return Array.from(document.querySelectorAll("input"));
    }
    const inputs = [];
    const visit = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current instanceof HTMLInputElement) {
          inputs.push(current);
        }
        const shadow = current instanceof Element ? current.shadowRoot : null;
        if (shadow) {
          visit(shadow);
        }
      }
    };
    visit(document);
    return inputs;
  };
  const describe = (input) => {
    const type = input.type.toLowerCase();
    if (type === "password") {
      everPassword.add(input);
    }
    const wasPassword = everPassword.has(input);
    if (!isCredentialInputType(type, wasPassword) || input.disabled) {
      return null;
    }
    return {
      element: input,
      type,
      wasPassword,
      name: input.name,
      id: input.id,
      autocomplete: input.getAttribute("autocomplete") ?? "",
      placeholder: input.placeholder,
      ariaLabel: input.getAttribute("aria-label") ?? "",
      labelText: labelTextOf(input),
      value: valueOf(input),
      visible: isRenderedElement(input),
      disabled: input.disabled
    };
  };
  const parseGroup = (root, inputs) => {
    const fields = inputs.map(describe).filter((field) => field !== null);
    if (fields.length === 0) {
      return null;
    }
    const parsed = parsePasswordForm({ fields, text: formTextOf(root) });
    return parsed ? { root, signature: formSignatures.tokenFor(root), parsed } : null;
  };
  const groupInputs = () => {
    const groups = /* @__PURE__ */ new Map();
    for (const input of collectInputs()) {
      const root = formRootOf(input);
      const group = groups.get(root);
      if (group) {
        group.push(input);
      } else {
        groups.set(root, [input]);
      }
    }
    return groups;
  };
  return {
    notePasswordInputs,
    noteTypeChange(input, oldType) {
      const wasPassword = oldType?.toLowerCase() === "password";
      const isPassword = input.type === "password";
      if (wasPassword || isPassword) {
        everPassword.add(input);
      }
      if (isPassword) {
        toggledPasswords.delete(input);
      } else if (wasPassword) {
        toggledPasswords.add(input);
      }
    },
    discoverShadowRoots,
    hasAnyInput: () => shadowRoots.size > 0 || document.querySelector("input") !== null,
    activeShadowRoots() {
      for (const root of shadowRoots) {
        if (!root.host.isConnected) {
          shadowRoots.delete(root);
        }
      }
      return Array.from(shadowRoots);
    },
    hasVisibleToggledPassword: () => toggledPasswords.hasMatching(isRenderedElement),
    scan() {
      const forms = [];
      for (const [root, inputs] of groupInputs()) {
        const form = parseGroup(root, inputs);
        if (form) {
          forms.push(form);
        }
      }
      return forms;
    },
    scanFormOf(input) {
      const root = formRootOf(input);
      return parseGroup(root, groupInputs().get(root) ?? []);
    },
    summaryOf(form) {
      const { parsed } = form;
      return {
        formSignature: form.signature,
        kind: parsed.kind,
        usernameFieldName: fieldNameOf(parsed.username),
        passwordFieldName: fieldNameOf(parsed.password ?? parsed.newPassword),
        action: actionOf(form.root)
      };
    }
  };
}

// preload/browser/passwords/browser-password-focus-tracker.ts
var FOCUS_SCROLL_GRACE_MS = 250;
var VIEWPORT_LISTENER_OPTIONS = { capture: true, passive: true };
function createBrowserPasswordFocusTracker(context) {
  let focused = null;
  const sendFocused = (field) => {
    const box = field.input.getBoundingClientRect();
    const payload = {
      fieldToken: field.fieldToken,
      formSignature: field.formSignature,
      role: field.role,
      rect: { x: box.x, y: box.y, width: box.width, height: box.height },
      viewportWidth: window.innerWidth
    };
    context.port.send(
      PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.fieldFocused,
      payload
    );
  };
  const clear = (reason) => {
    if (!focused) {
      return;
    }
    const payload = {
      fieldToken: focused.fieldToken,
      ...reason ? { reason } : {}
    };
    if (reason === "focusout") {
      focused.focusedAt = Number.NEGATIVE_INFINITY;
    } else {
      focused = null;
      window.removeEventListener(
        "scroll",
        onViewportChange,
        VIEWPORT_LISTENER_OPTIONS
      );
      window.removeEventListener(
        "resize",
        onViewportChange,
        VIEWPORT_LISTENER_OPTIONS
      );
    }
    context.port.send(
      PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.fieldBlurred,
      payload
    );
  };
  function onViewportChange() {
    if (focused && Date.now() - focused.focusedAt < FOCUS_SCROLL_GRACE_MS) {
      sendFocused(focused);
      return;
    }
    clear();
  }
  return {
    onFocusIn(event) {
      if (!event.isTrusted || context.isMuted()) {
        return;
      }
      const input = inputFromEvent(event);
      const form = input ? context.scanner.scanFormOf(input) : null;
      const role = input && form ? fieldRoleOf(form, input) : null;
      if (!input || !form || !role || form.parsed.kind === "signup") {
        return;
      }
      if (focused && focused.input !== input) {
        clear();
      }
      if (!focused) {
        window.addEventListener(
          "scroll",
          onViewportChange,
          VIEWPORT_LISTENER_OPTIONS
        );
        window.addEventListener(
          "resize",
          onViewportChange,
          VIEWPORT_LISTENER_OPTIONS
        );
      }
      focused = {
        input,
        fieldToken: context.tokenFor(input),
        formSignature: form.signature,
        role,
        focusedAt: Date.now()
      };
      sendFocused(focused);
    },
    onFocusOut(event) {
      if (!context.isMuted() && focused && inputFromEvent(event) === focused.input) {
        clear("focusout");
      }
    },
    clear
  };
}

// shared/browser/passwords/browser-password-same-form.ts
var BROWSER_PASSWORD_SAME_DOCUMENT_FAILURE_MS = 6e3;
function isSamePasswordFormKind(formKind, submittedKind) {
  if (formKind === "username-only" || submittedKind === "username-only") {
    return formKind === submittedKind;
  }
  return formKind === "login" === (submittedKind === "login");
}
function isSameBrowserPasswordForm(form, submitted, options) {
  const sameKind = isSamePasswordFormKind(form.kind, submitted.kind);
  if (options?.matchSignature !== false && sameKind && form.formSignature === submitted.formSignature) {
    return true;
  }
  if (form.action && form.action === submitted.action) {
    return sameKind || form.kind === "username-only";
  }
  if (!sameKind) {
    return false;
  }
  if (form.passwordFieldName !== null && form.passwordFieldName === submitted.passwordFieldName && form.usernameFieldName === submitted.usernameFieldName) {
    return true;
  }
  if (options?.matchUnnamed === false) {
    return false;
  }
  return submitted.action === null && form.action === null && submitted.passwordFieldName === null && form.passwordFieldName === null && form.usernameFieldName === submitted.usernameFieldName && form.kind !== "username-only";
}

// preload/browser/passwords/browser-password-form-match.ts
var GENERATED_ID_TOKEN = /(?:^|(?<=[:-])):[rR][a-zA-Z0-9]+:|(?:^|(?<=[:_-]))_[rR]_[a-zA-Z0-9]+_|\d+/g;
function isSameGeneratedIdFamily(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const normA = a.replace(GENERATED_ID_TOKEN, "#");
  const normB = b.replace(GENERATED_ID_TOKEN, "#");
  return normA !== a && normB !== b && normA === normB;
}
function passwordFieldDescriptorOf(form) {
  const field = form.parsed.password ?? form.parsed.newPassword;
  if (!field) {
    return "";
  }
  return [
    field.labelText,
    field.placeholder,
    field.ariaLabel,
    field.autocomplete
  ].map((part) => part.trim().toLowerCase()).join("\0");
}
function snapshotWatchedForm(form, summary) {
  const { parsed } = form;
  const passwordField = parsed.password ?? parsed.newPassword;
  return {
    root: new WeakRef(form.root),
    isFormRoot: form.root instanceof HTMLFormElement,
    summary,
    hasUsernameField: parsed.username !== null,
    usernameAttrName: parsed.username?.name ?? "",
    passwordAttrName: passwordField?.name ?? "",
    passwordId: passwordField?.id ?? "",
    passwordDescriptor: passwordFieldDescriptorOf(form),
    fields: [
      parsed.username,
      parsed.password,
      parsed.newPassword,
      parsed.confirmPassword
    ].filter((field) => field !== null).map((field) => new WeakRef(field.element))
  };
}
function isWatchedFormOffScreen(snapshot) {
  const root = snapshot.root.deref();
  if (snapshot.isFormRoot && (!root || !(root instanceof HTMLFormElement) || !root.isConnected)) {
    return true;
  }
  return snapshot.fields.every((ref) => {
    const field = ref.deref();
    return !field || !field.isConnected || !isRenderedElement(field);
  });
}
function hasVisibleCredentialField(form) {
  const { parsed } = form;
  const passwords = [
    parsed.password,
    parsed.newPassword,
    parsed.confirmPassword
  ].filter((field) => field !== null);
  return passwords.length > 0 ? passwords.some((field) => field.visible) : parsed.username?.visible === true;
}
function isSameRemountedUnnamedOrGeneratedIdForm(candidate, candidateSummary, snapshot) {
  if (snapshot.passwordAttrName !== "" || snapshot.summary.action !== null || candidateSummary.action !== null || candidate.root instanceof HTMLFormElement !== snapshot.isFormRoot || !isSamePasswordFormKind(candidateSummary.kind, snapshot.summary.kind)) {
    return false;
  }
  const candidatePassword = candidate.parsed.password ?? candidate.parsed.newPassword;
  if (!candidatePassword || candidatePassword.name !== "") {
    return false;
  }
  if (!isSameGeneratedIdFamily(snapshot.passwordId, candidatePassword.id)) {
    return false;
  }
  const candidateUsername = candidate.parsed.username;
  return Boolean(candidateUsername) === snapshot.hasUsernameField && (candidateUsername?.name ?? "") === snapshot.usernameAttrName && passwordFieldDescriptorOf(candidate) === snapshot.passwordDescriptor;
}
function matchesWatchedForm(scanner, candidate, snapshot) {
  const candidateSummary = scanner.summaryOf(candidate);
  return isSameBrowserPasswordForm(candidateSummary, snapshot.summary, {
    matchSignature: snapshot.isFormRoot,
    matchUnnamed: false
  }) || isSameRemountedUnnamedOrGeneratedIdForm(
    candidate,
    candidateSummary,
    snapshot
  );
}
function rootHasPotentialPasswordForm(root, submittedAction) {
  for (const input of root.querySelectorAll('input[type="password"]')) {
    if (isRenderedElement(input)) {
      return true;
    }
  }
  if (submittedAction !== null) {
    for (const form of root.querySelectorAll("form[action]")) {
      if (actionOf(form) === submittedAction) {
        return true;
      }
    }
  }
  return false;
}
function hasMatchingVisiblePasswordForm(scanner, snapshot) {
  const submittedAction = snapshot.summary.action;
  const hasCandidate = rootHasPotentialPasswordForm(document, submittedAction) || scanner.activeShadowRoots().some((root) => rootHasPotentialPasswordForm(root, submittedAction)) || scanner.hasVisibleToggledPassword();
  if (!hasCandidate) {
    return false;
  }
  return scanner.scan().some(
    (candidate) => hasVisibleCredentialField(candidate) && matchesWatchedForm(scanner, candidate, snapshot)
  );
}

// preload/browser/passwords/browser-password-submit-tracker.ts
var SUBMIT_CONTROL_SELECTOR = 'button, input[type="submit"], input[type="button"], input[type="image"], [role="button"]';
var SUBMIT_WORDS_PATTERN = /sign.?in|log.?in|login|continue|next|submit|sign.?up|register|create|save|update|change/i;
var SAME_GESTURE_MS = 1e3;
var SAME_DOCUMENT_SUBMIT_SETTLE_MS = 3e3;
var SAME_DOCUMENT_GONE_SETTLE_MS = 2500;
var SAME_DOCUMENT_MAX_SETTLE_MS = 4500;
var SAME_DOCUMENT_RETRACTION_MS = 1e4;
function submitControlText(control) {
  const value = control instanceof HTMLInputElement ? control.value : "";
  return [
    control instanceof HTMLInputElement ? "" : (control.textContent ?? "").slice(0, 100),
    value,
    control.getAttribute("aria-label") ?? "",
    control.id,
    control.getAttribute("name") ?? ""
  ].join(" ");
}
function findSubmitControl(event) {
  for (const node of event.composedPath()) {
    if (node instanceof Element && node.matches(SUBMIT_CONTROL_SELECTOR)) {
      return SUBMIT_WORDS_PATTERN.test(submitControlText(node)) ? node : null;
    }
  }
  return null;
}
function hasTypedValue(capture) {
  return capture.username !== null || capture.password !== null || capture.newPassword !== null;
}
function hasSecretValue(capture) {
  return capture.password !== null || capture.newPassword !== null;
}
function createBrowserPasswordSubmitTracker(context) {
  let lastGesture = null;
  let watched = null;
  const clearWatched = () => {
    if (watched?.settleTimer !== null && watched?.settleTimer !== void 0) {
      clearTimeout(watched.settleTimer);
    }
    watched = null;
  };
  const reportFormReturned = (entry) => {
    clearWatched();
    lastGesture = null;
    const payload = {
      formSignature: entry.snapshot.summary.formSignature
    };
    context.port.send(
      PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.formReturned,
      payload
    );
  };
  const sendFormGone = (entry) => {
    entry.reportedGone = true;
    const payload = {
      formSignature: entry.snapshot.summary.formSignature
    };
    context.port.send(
      PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.formGone,
      payload
    );
  };
  const finishSettle = () => {
    const current = watched;
    if (!current || current.reportedGone) {
      return;
    }
    current.settleTimer = null;
    context.prepareScan?.();
    if (!isWatchedFormOffScreen(current.snapshot) || hasMatchingVisiblePasswordForm(context.scanner, current.snapshot)) {
      reportFormReturned(current);
      return;
    }
    sendFormGone(current);
  };
  const scheduleSettle = (entry) => {
    if (entry.settleTimer !== null || entry.goneAt === null || entry.reportedGone) {
      return;
    }
    const targetAt = Math.min(
      Math.max(
        entry.submittedAt + SAME_DOCUMENT_SUBMIT_SETTLE_MS,
        entry.goneAt + SAME_DOCUMENT_GONE_SETTLE_MS
      ),
      entry.submittedAt + SAME_DOCUMENT_MAX_SETTLE_MS
    );
    const delay = targetAt - performance.now();
    if (delay <= 0) {
      sendFormGone(entry);
      return;
    }
    entry.settleTimer = setTimeout(finishSettle, delay);
  };
  const report = (form, source) => {
    context.flushTyped();
    const capture = context.captureOf(form);
    if (!hasTypedValue(capture)) {
      return;
    }
    const values = JSON.stringify([
      capture.username,
      capture.password,
      capture.newPassword
    ]);
    const now = performance.now();
    if (lastGesture?.signature === form.signature && lastGesture.values === values && now - lastGesture.at < SAME_GESTURE_MS) {
      return;
    }
    if (watched?.reportedGone && hasSecretValue(capture) && now - watched.submittedAt < SAME_DOCUMENT_RETRACTION_MS && (matchesWatchedForm(context.scanner, form, watched.snapshot) || !isWatchedFormOffScreen(watched.snapshot) || hasMatchingVisiblePasswordForm(context.scanner, watched.snapshot))) {
      reportFormReturned(watched);
    }
    lastGesture = { signature: form.signature, values, at: now };
    const payload = { ...capture, source };
    context.port.send(
      PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.submitted,
      payload
    );
    if (!hasSecretValue(capture)) {
      return;
    }
    clearWatched();
    watched = {
      snapshot: snapshotWatchedForm(form, context.scanner.summaryOf(form)),
      submittedAt: now,
      goneAt: null,
      reportedGone: false,
      settleTimer: null
    };
  };
  const reportRoot = (root, source) => {
    const form = context.scanner.scan().find((candidate) => candidate.root === root);
    if (form) {
      report(form, source);
    }
  };
  return {
    onSubmit(event) {
      const target = event.composedPath()[0];
      if (event.isTrusted && target instanceof HTMLFormElement) {
        reportRoot(formRootOf(target), "submit");
      }
    },
    onKeyDown(event) {
      if (!event.isTrusted || event.key !== "Enter" || event.isComposing) {
        return;
      }
      const input = inputFromEvent(event);
      const form = input ? context.scanner.scanFormOf(input) : null;
      if (input && form && fieldRoleOf(form, input)) {
        report(form, "enter");
      }
    },
    onClick(event) {
      const control = event.isTrusted ? findSubmitControl(event) : null;
      if (control) {
        reportRoot(formRootOf(control), "button");
      }
    },
    checkFormGone() {
      if (!watched) {
        return;
      }
      const elapsed = performance.now() - watched.submittedAt;
      if (watched.reportedGone) {
        if (elapsed >= SAME_DOCUMENT_RETRACTION_MS) {
          clearWatched();
          return;
        }
        if (!isWatchedFormOffScreen(watched.snapshot) || hasMatchingVisiblePasswordForm(context.scanner, watched.snapshot)) {
          reportFormReturned(watched);
        }
        return;
      }
      if (watched.settleTimer === null && elapsed >= BROWSER_PASSWORD_SAME_DOCUMENT_FAILURE_MS) {
        clearWatched();
        return;
      }
      if (!isWatchedFormOffScreen(watched.snapshot)) {
        if (watched.goneAt !== null) {
          reportFormReturned(watched);
        }
        return;
      }
      if (hasMatchingVisiblePasswordForm(context.scanner, watched.snapshot)) {
        reportFormReturned(watched);
        return;
      }
      if (watched.goneAt === null) {
        watched.goneAt = performance.now();
      }
      scheduleSettle(watched);
    },
    reset() {
      clearWatched();
    }
  };
}

// preload/browser/passwords/browser-password-detector.ts
var TYPED_DEBOUNCE_MS = 300;
var DOM_CHECK_DELAY_MS = 500;
var PENDING_ADDED_NODE_LIMIT = 200;
var FULL_DOCUMENT_WALK_INTERVAL_MS = 5e3;
var OBSERVER_OPTIONS = {
  subtree: true,
  childList: true,
  attributes: true,
  attributeOldValue: true,
  // Why these: `type` keeps show-password toggles classified; the rest change visibility.
  attributeFilter: ["type", "style", "class", "hidden", "disabled"]
};
function enableReportsPageForms(payload) {
  return typeof payload === "object" && payload !== null && "reportPageForms" in payload && payload.reportPageForms === true;
}
function startDetector(port, reportsPageForms) {
  const trackedValues = /* @__PURE__ */ new WeakMap();
  const valueOf = (input) => trackedValues.get(input) ?? "";
  const scanner = createBrowserPasswordFormScanner(valueOf);
  const fieldTokens = createBrowserPasswordElementTokens();
  let muted = false;
  const trackedValueOf = (field) => field ? trackedValues.get(field.element) || null : null;
  const captureOf = (form) => ({
    ...scanner.summaryOf(form),
    username: trackedValueOf(form.parsed.username),
    password: trackedValueOf(form.parsed.password),
    newPassword: trackedValueOf(form.parsed.newPassword)
  });
  let typedTimer = null;
  let typedInput = null;
  const flushTyped = () => {
    if (typedTimer !== null) {
      clearTimeout(typedTimer);
      typedTimer = null;
    }
    const input = typedInput;
    typedInput = null;
    const form = input?.isConnected ? scanner.scanFormOf(input) : null;
    if (input && form && fieldRoleOf(form, input)) {
      port.send(PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.typed, captureOf(form));
    }
  };
  const onInput = (event) => {
    const input = event.isTrusted ? inputFromEvent(event) : null;
    if (!input) {
      return;
    }
    observeShadowRoots(input);
    trackedValues.set(input, input.value);
    if (typedInput && typedInput !== input && formRootOf(typedInput) !== formRootOf(input)) {
      flushTyped();
    }
    typedInput = input;
    if (typedTimer !== null) {
      clearTimeout(typedTimer);
    }
    typedTimer = setTimeout(flushTyped, TYPED_DEBOUNCE_MS);
  };
  const submits = createBrowserPasswordSubmitTracker({
    port,
    scanner,
    captureOf,
    flushTyped,
    prepareScan: () => discoverAddedShadowRoots()
  });
  const focus = createBrowserPasswordFocusTracker({
    port,
    scanner,
    tokenFor: fieldTokens.tokenFor,
    isMuted: () => muted
  });
  let lastPageForms = JSON.stringify([]);
  const snapshotPageForms = () => {
    if (!reportsPageForms) {
      return;
    }
    const payload = {
      forms: scanner.hasAnyInput() ? scanner.scan().map(scanner.summaryOf) : []
    };
    const serialized = JSON.stringify(payload.forms);
    if (serialized !== lastPageForms) {
      lastPageForms = serialized;
      port.send(PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.pageForms, payload);
    }
  };
  let domCheckTimer = null;
  const pendingAddedNodes = [];
  let addedNodesOverflowed = false;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") {
        if (record.attributeName === "type" && record.target instanceof HTMLInputElement) {
          scanner.noteTypeChange(record.target, record.oldValue);
        }
      } else if (addedNodesOverflowed) {
      } else if (pendingAddedNodes.length + record.addedNodes.length <= PENDING_ADDED_NODE_LIMIT) {
        pendingAddedNodes.push(...record.addedNodes);
      } else {
        addedNodesOverflowed = true;
        pendingAddedNodes.length = 0;
      }
    }
    domCheckTimer ??= setTimeout(runDomCheck, DOM_CHECK_DELAY_MS);
  });
  const observeShadowRoots = (node) => {
    for (const root of scanner.discoverShadowRoots(node)) {
      observer.observe(root, OBSERVER_OPTIONS);
    }
  };
  let lastFullDocumentWalkAt = Date.now();
  let fullDocumentWalkTimer = null;
  const walkWholeDocument = () => {
    if (fullDocumentWalkTimer !== null) {
      clearTimeout(fullDocumentWalkTimer);
      fullDocumentWalkTimer = null;
    }
    addedNodesOverflowed = false;
    lastFullDocumentWalkAt = Date.now();
    observeShadowRoots(document);
  };
  const discoverAddedShadowRoots = () => {
    if (addedNodesOverflowed) {
      const wait = lastFullDocumentWalkAt + FULL_DOCUMENT_WALK_INTERVAL_MS - Date.now();
      if (wait <= 0) {
        walkWholeDocument();
      } else {
        fullDocumentWalkTimer ??= setTimeout(walkWholeDocument, wait);
      }
      return;
    }
    for (const node of pendingAddedNodes.splice(0)) {
      if (node.isConnected && node.nodeType === Node.ELEMENT_NODE) {
        observeShadowRoots(node);
      }
    }
  };
  function runDomCheck() {
    domCheckTimer = null;
    discoverAddedShadowRoots();
    submits.checkFormGone();
    snapshotPageForms();
  }
  const fill = (payload) => {
    if (!isBrowserPasswordFillRequest(payload)) {
      return;
    }
    muted = true;
    try {
      const result = applyBrowserPasswordFill(payload, {
        scanner,
        resolveField: fieldTokens.resolve,
        recordFilledValue: (input, value) => trackedValues.set(input, value)
      });
      port.send(PRELOAD_BROWSER_PASSWORDS_GUEST_CHANNELS.fillResult, result);
    } finally {
      muted = false;
    }
    focus.clear();
  };
  const onFocusIn = (event) => {
    const input = event.isTrusted ? inputFromEvent(event) : null;
    if (input) {
      observeShadowRoots(input);
    }
    focus.onFocusIn(event);
  };
  scanner.notePasswordInputs(document.querySelectorAll("input"));
  observer.observe(document, OBSERVER_OPTIONS);
  observeShadowRoots(document);
  document.addEventListener("input", onInput, true);
  document.addEventListener("submit", submits.onSubmit, true);
  document.addEventListener("keydown", submits.onKeyDown, true);
  document.addEventListener("click", submits.onClick, true);
  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", focus.onFocusOut, true);
  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.isTrusted) {
        submits.reset();
      }
    },
    true
  );
  domCheckTimer = setTimeout(runDomCheck, DOM_CHECK_DELAY_MS);
  return { fill };
}
function installBrowserPasswordDetector(port) {
  if (window.top !== window) {
    return;
  }
  let running = null;
  port.on(PRELOAD_BROWSER_PASSWORDS_TO_GUEST_CHANNELS.enable, (payload) => {
    running ??= startDetector(port, enableReportsPageForms(payload));
  });
  port.on(
    PRELOAD_BROWSER_PASSWORDS_TO_GUEST_CHANNELS.fill,
    (payload) => running?.fill(payload)
  );
}

// preload/browser-guest.ts
installBrowserGuestLinkChordClickReport(
  (click) => import_electron.ipcRenderer.send(BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL, click)
);
installBrowserGuestNoOpenerNavigationReport(
  (report) => import_electron.ipcRenderer.send(BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL, report)
);
installBrowserPasswordDetector({
  send: (channel, payload) => import_electron.ipcRenderer.send(channel, payload),
  on: (channel, listener) => {
    import_electron.ipcRenderer.on(channel, (_event, payload) => listener(payload));
  }
});
