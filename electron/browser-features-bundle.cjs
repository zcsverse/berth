/* eslint-disable */
// 本文件由 electron/scripts/build-browser-bundles.cjs 从 browser-src/ 生成，请勿手工编辑。
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// ../../node_modules/.pnpm/tldts@7.4.10/node_modules/tldts/dist/cjs/index.js
var require_cjs = __commonJS({
  "../../node_modules/.pnpm/tldts@7.4.10/node_modules/tldts/dist/cjs/index.js"(exports2) {
    "use strict";
    function shareSameDomainSuffix(hostname, vhost) {
      if (hostname.endsWith(vhost)) {
        return hostname.length === vhost.length || hostname[hostname.length - vhost.length - 1] === ".";
      }
      return false;
    }
    function extractDomainWithSuffix(hostname, publicSuffix) {
      const publicSuffixIndex = hostname.length - publicSuffix.length - 2;
      const lastDotBeforeSuffixIndex = hostname.lastIndexOf(".", publicSuffixIndex);
      if (lastDotBeforeSuffixIndex === -1) {
        return hostname;
      }
      return hostname.slice(lastDotBeforeSuffixIndex + 1);
    }
    function getDomain$1(suffix, hostname, options) {
      if (options.validHosts !== null) {
        const validHosts = options.validHosts;
        for (const vhost of validHosts) {
          if (
            /*@__INLINE__*/
            shareSameDomainSuffix(hostname, vhost)
          ) {
            return vhost;
          }
        }
      }
      let numberOfLeadingDots = 0;
      if (hostname.startsWith(".")) {
        while (numberOfLeadingDots < hostname.length && hostname[numberOfLeadingDots] === ".") {
          numberOfLeadingDots += 1;
        }
      }
      if (suffix.length === hostname.length - numberOfLeadingDots) {
        return null;
      }
      return (
        /*@__INLINE__*/
        extractDomainWithSuffix(hostname, suffix)
      );
    }
    function getDomainWithoutSuffix$1(domain, suffix) {
      return domain.slice(0, -suffix.length - 1);
    }
    var CONTROL_CHARS = /[\t\n\r]/g;
    var extractedHostnameValidated = false;
    function isValidHostnameChar(code) {
      return code >= 97 && code <= 122 || // a-z
      code >= 48 && code <= 57 || // 0-9
      code > 127 || // non-ASCII (accepted, not punycode-checked)
      code >= 65 && code <= 90 || // A-Z (becomes valid once lowercased)
      code === 45 || // '-'
      code === 95;
    }
    function getSpecialScheme(url, schemeStart, colonIndex) {
      const length = colonIndex - schemeStart;
      const c0 = url.charCodeAt(schemeStart) | 32;
      if (length === 2) {
        return c0 === 119 && (url.charCodeAt(schemeStart + 1) | 32) === 115 ? 1 : 0;
      } else if (length === 3) {
        const c1 = url.charCodeAt(schemeStart + 1) | 32;
        const c2 = url.charCodeAt(schemeStart + 2) | 32;
        if (c0 === 119 && c1 === 115 && c2 === 115)
          return 1;
        if (c0 === 102 && c1 === 116 && c2 === 112)
          return 1;
        return 0;
      } else if (length === 4) {
        const c1 = url.charCodeAt(schemeStart + 1) | 32;
        const c2 = url.charCodeAt(schemeStart + 2) | 32;
        const c3 = url.charCodeAt(schemeStart + 3) | 32;
        if (c0 === 104 && c1 === 116 && c2 === 116 && c3 === 112)
          return 1;
        if (c0 === 102 && c1 === 105 && c2 === 108 && c3 === 101)
          return 2;
        return 0;
      } else if (length === 5) {
        return c0 === 104 && (url.charCodeAt(schemeStart + 1) | 32) === 116 && (url.charCodeAt(schemeStart + 2) | 32) === 116 && (url.charCodeAt(schemeStart + 3) | 32) === 112 && (url.charCodeAt(schemeStart + 4) | 32) === 115 ? 1 : 0;
      }
      return 0;
    }
    function extractHostname(url, urlIsValidHostname, validate = false) {
      let start = 0;
      let end = url.length;
      let hasUpper = false;
      let isSpecial = false;
      extractedHostnameValidated = false;
      if (!urlIsValidHostname) {
        if (url.startsWith("data:")) {
          return null;
        }
        while (start < url.length && url.charCodeAt(start) <= 32) {
          start += 1;
        }
        while (end > start + 1 && url.charCodeAt(end - 1) <= 32) {
          end -= 1;
        }
        if (url.charCodeAt(start) === 47 && url.charCodeAt(start + 1) === 47) {
          start += 2;
        } else {
          const indexOfProtocol = url.indexOf(":/", start);
          if (indexOfProtocol !== -1) {
            const special = getSpecialScheme(url, start, indexOfProtocol);
            if (special === 1) {
              isSpecial = true;
              start = indexOfProtocol + 2;
              while (url.charCodeAt(start) === 47 || url.charCodeAt(start) === 92) {
                start += 1;
              }
            } else if (special === 2) {
              isSpecial = true;
              start = indexOfProtocol + 1;
              let slashes = 0;
              while ((url.charCodeAt(start) === 47 || url.charCodeAt(start) === 92) && slashes < 2) {
                start += 1;
                slashes += 1;
              }
              if (slashes < 2) {
                return null;
              }
            } else {
              for (let i = start; i < indexOfProtocol; i += 1) {
                const code = url.charCodeAt(i) | 32;
                if (!(code >= 97 && code <= 122 || // [a, z]
                code >= 48 && code <= 57 || // [0, 9]
                code === 46 || // '.'
                code === 45 || // '-'
                code === 43)) {
                  const raw = url.charCodeAt(i);
                  if (raw === 9 || raw === 10 || raw === 13) {
                    return extractHostname(url.replace(CONTROL_CHARS, ""), urlIsValidHostname, validate);
                  }
                  return null;
                }
              }
              if (url.charCodeAt(indexOfProtocol + 2) === 47) {
                start = indexOfProtocol + 3;
              } else {
                return null;
              }
            }
          } else if (url.charCodeAt(start) !== 91) {
            let indexOfColon = -1;
            for (let i = start; i < end; i += 1) {
              const code = url.charCodeAt(i);
              if (code === 9 || code === 10 || code === 13) {
                return extractHostname(url.replace(CONTROL_CHARS, ""), urlIsValidHostname, validate);
              }
              if (code === 58) {
                indexOfColon = i;
                break;
              }
              if (code === 47 || code === 92 || code === 63 || code === 35) {
                break;
              }
            }
            if (indexOfColon !== -1) {
              let hasIdentifier = false;
              for (let i = indexOfColon + 1; i < end; i += 1) {
                const code = url.charCodeAt(i);
                if (code === 47 || code === 92 || code === 63 || code === 35) {
                  break;
                }
                if (code === 64) {
                  hasIdentifier = true;
                  break;
                }
              }
              if (!hasIdentifier) {
                let allDigits = true;
                let i = indexOfColon + 1;
                for (; i < end; i += 1) {
                  const code = url.charCodeAt(i);
                  if (code === 47 || code === 92 || code === 63 || code === 35) {
                    break;
                  }
                  if (code < 48 || code > 57) {
                    allDigits = false;
                    break;
                  }
                }
                if (i === indexOfColon + 1) {
                  allDigits = false;
                }
                if (!allDigits) {
                  const special = getSpecialScheme(url, start, indexOfColon);
                  if (special === 0) {
                    let isBareIpv6 = false;
                    for (let j = indexOfColon + 1; j < end; j += 1) {
                      const code = url.charCodeAt(j);
                      if (code === 47 || code === 92 || code === 63 || code === 35) {
                        break;
                      }
                      if (code === 58) {
                        isBareIpv6 = true;
                        break;
                      }
                    }
                    if (!isBareIpv6) {
                      return null;
                    }
                  } else {
                    isSpecial = true;
                    start = indexOfColon + 1;
                    if (special === 2) {
                      let slashes = 0;
                      while ((url.charCodeAt(start) === 47 || url.charCodeAt(start) === 92) && slashes < 2) {
                        start += 1;
                        slashes += 1;
                      }
                      if (slashes < 2) {
                        return null;
                      }
                    } else {
                      while (url.charCodeAt(start) === 47 || url.charCodeAt(start) === 92) {
                        start += 1;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        let indexOfIdentifier = -1;
        let indexOfClosingBracket = -1;
        let indexOfPort = -1;
        let indexOfFirstColon = -1;
        let hasControl = false;
        let vValid = validate;
        let vLastDot = start - 1;
        let vLastCode = -1;
        if (validate && start < end) {
          const c0 = url.charCodeAt(start);
          if (!/*@__INLINE__*/
          (isValidHostnameChar(c0) || c0 === 46 || c0 === 95) || c0 === 45) {
            vValid = false;
          }
        }
        for (let i = start; i < end; i += 1) {
          const code = url.charCodeAt(i);
          if (code < 64) {
            if (code === 47 || code === 35 || code === 63) {
              end = i;
              break;
            } else if (code === 58) {
              if (indexOfFirstColon === -1) {
                indexOfFirstColon = i;
              }
              indexOfPort = i;
            } else if (code === 9 || code === 10 || code === 13) {
              hasControl = true;
            } else if (validate) {
              if (code === 46) {
                if (i - vLastDot > 64 || vLastCode === 46 || vLastCode === 45) {
                  vValid = false;
                }
                vLastDot = i;
              } else if (code < 48 || code > 57) {
                if (code !== 45 || vLastCode === 46) {
                  vValid = false;
                }
              }
            }
          } else if (isSpecial && code === 92) {
            end = i;
            break;
          } else if (code === 64) {
            indexOfIdentifier = i;
            indexOfFirstColon = -1;
          } else if (code === 93) {
            indexOfClosingBracket = i;
          } else if (code >= 65 && code <= 90) {
            hasUpper = true;
          } else if (validate && !/*@__INLINE__*/
          isValidHostnameChar(code)) {
            vValid = false;
          }
          if (validate) {
            vLastCode = code;
          }
        }
        if (hasControl) {
          return extractHostname(url.replace(CONTROL_CHARS, ""), urlIsValidHostname, validate);
        }
        if (indexOfIdentifier !== -1 && indexOfIdentifier >= start && indexOfIdentifier < end) {
          start = indexOfIdentifier + 1;
        }
        if (url.charCodeAt(start) === 91) {
          if (indexOfClosingBracket !== -1) {
            return url.slice(start + 1, indexOfClosingBracket).toLowerCase();
          }
          return null;
        } else if (indexOfPort !== -1 && indexOfPort > start && indexOfPort < end && // A host:port has exactly one ':' in the host (so its first ':' is its
        // last); a bare, unbracketed IPv6 literal ("2a01:e35::1") has >= 2, so
        // its first ':' precedes the last. Only the former has a ':port' to trim.
        indexOfFirstColon === indexOfPort) {
          end = indexOfPort;
        }
        if (start >= end) {
          return null;
        }
        if (validate && vValid && indexOfIdentifier === -1 && indexOfPort === -1 && indexOfClosingBracket === -1 && url.charCodeAt(end - 1) !== 46 && end - start <= 255 && // total length
        end - vLastDot - 1 <= 63 && // last label length
        vLastCode !== 45) {
          extractedHostnameValidated = true;
        }
      }
      while (end > start + 1 && url.charCodeAt(end - 1) === 46) {
        end -= 1;
      }
      const hostname = start !== 0 || end !== url.length ? url.slice(start, end) : url;
      if (hasUpper) {
        return hostname.toLowerCase();
      }
      return hostname;
    }
    function isProbablyIpv4(hostname) {
      if (hostname.length < 7) {
        return false;
      }
      if (hostname.length > 15) {
        return false;
      }
      let numberOfDots = 0;
      for (let i = 0; i < hostname.length; i += 1) {
        const code = hostname.charCodeAt(i);
        if (code === 46) {
          numberOfDots += 1;
        } else if (code < 48 || code > 57) {
          return false;
        }
      }
      return numberOfDots === 3 && hostname.charCodeAt(0) !== 46 && hostname.charCodeAt(hostname.length - 1) !== 46;
    }
    function isProbablyIpv6(hostname) {
      if (hostname.length < 3) {
        return false;
      }
      let start = hostname.startsWith("[") ? 1 : 0;
      let end = hostname.length;
      if (hostname[end - 1] === "]") {
        end -= 1;
      }
      if (end - start > 39) {
        return false;
      }
      let hasColon = false;
      for (; start < end; start += 1) {
        const code = hostname.charCodeAt(start);
        if (code === 58) {
          hasColon = true;
        } else if (!(code >= 48 && code <= 57 || // 0-9
        code >= 97 && code <= 102 || // a-f
        code >= 65 && code <= 70)) {
          return false;
        }
      }
      return hasColon;
    }
    function isIp(hostname) {
      return isProbablyIpv6(hostname) || isProbablyIpv4(hostname);
    }
    var SPECIAL_USE_DOMAINS = [
      "test",
      // RFC 6761
      "localhost",
      // RFC 6761
      "invalid",
      // RFC 6761
      "example",
      // RFC 6761
      "example.com",
      // RFC 6761
      "example.net",
      // RFC 6761
      "example.org",
      // RFC 6761
      "local",
      // RFC 6762 (mDNS)
      "onion",
      // RFC 7686 (Tor)
      "alt",
      // RFC 9476
      "home.arpa",
      // RFC 8375
      "ipv4only.arpa",
      // RFC 8880
      "resolver.arpa",
      // RFC 9462
      "service.arpa",
      // RFC 9665
      "6tisch.arpa",
      // RFC 9031
      "eap.arpa"
      // RFC 9965
    ];
    function isSpecialUse(hostname) {
      for (const name of SPECIAL_USE_DOMAINS) {
        if (hostname.endsWith(name) && (hostname.length === name.length || hostname.charCodeAt(hostname.length - name.length - 1) === 46)) {
          return true;
        }
      }
      return false;
    }
    function isValidAscii(code) {
      return code >= 97 && code <= 122 || code >= 48 && code <= 57 || code > 127;
    }
    function isValidHostname(hostname) {
      if (hostname.length > 255) {
        return false;
      }
      if (hostname.length === 0) {
        return false;
      }
      if (
        /*@__INLINE__*/
        !isValidAscii(hostname.charCodeAt(0)) && hostname.charCodeAt(0) !== 46 && // '.' (dot)
        hostname.charCodeAt(0) !== 95
      ) {
        return false;
      }
      let lastDotIndex = -1;
      let lastCharCode = -1;
      const len = hostname.length;
      for (let i = 0; i < len; i += 1) {
        const code = hostname.charCodeAt(i);
        if (code === 46) {
          if (
            // Check that previous label is < 63 bytes long (64 = 63 + '.')
            i - lastDotIndex > 64 || // Check that previous character was not already a '.'
            lastCharCode === 46 || // Check that the previous label does not end with '-' (RFC 1035 §2.3.1 LDH).
            // '_' is intentionally NOT restricted: DNS allows any octet (RFC 2181 §11) and
            // WHATWG URL does not treat '_' as a forbidden host code point.
            lastCharCode === 45
          ) {
            return false;
          }
          lastDotIndex = i;
        } else if (
          // A forbidden character in the label...
          !/*@__INLINE__*/
          (isValidAscii(code) || code === 45 || code === 95) || // ...or a '-' starting a label (the byte right after a '.'). A label must
          // not begin with a hyphen (RFC 1034 §3.5 / RFC 1035 §2.3.1 LDH, as amended
          // by RFC 1123 §2.1; cf. UTS #46 CheckHyphens). The first label is covered by
          // the leading-character guard above; mirrors the trailing-'-' rule below.
          code === 45 && lastCharCode === 46
        ) {
          return false;
        }
        lastCharCode = code;
      }
      return (
        // Check that last label is shorter than 63 chars
        len - lastDotIndex - 1 <= 63 && // Check that the last character is an allowed trailing label character.
        // Since we already checked that the char is a valid hostname character,
        // we only need to check that it's different from '-'.
        lastCharCode !== 45
      );
    }
    function setDefaultsImpl({ allowIcannDomains = true, allowPrivateDomains = false, detectIp = true, detectSpecialUse = false, extractHostname: extractHostname2 = true, mixedInputs = true, validHosts = null, validateHostname = true }) {
      return {
        allowIcannDomains,
        allowPrivateDomains,
        detectIp,
        detectSpecialUse,
        extractHostname: extractHostname2,
        mixedInputs,
        validHosts,
        validateHostname
      };
    }
    var DEFAULT_OPTIONS = (
      /*@__INLINE__*/
      setDefaultsImpl({})
    );
    function setDefaults(options) {
      if (options === void 0) {
        return DEFAULT_OPTIONS;
      }
      return (
        /*@__INLINE__*/
        setDefaultsImpl(options)
      );
    }
    function getSubdomain$1(hostname, domain) {
      if (domain.length === hostname.length) {
        return "";
      }
      return hostname.slice(0, -domain.length - 1);
    }
    function getEmptyResult() {
      return {
        domain: null,
        domainWithoutSuffix: null,
        hostname: null,
        isIcann: null,
        isIp: null,
        isPrivate: null,
        isSpecialUse: null,
        publicSuffix: null,
        subdomain: null
      };
    }
    function resetResult(result) {
      result.domain = null;
      result.domainWithoutSuffix = null;
      result.hostname = null;
      result.isIcann = null;
      result.isIp = null;
      result.isPrivate = null;
      result.isSpecialUse = null;
      result.publicSuffix = null;
      result.subdomain = null;
    }
    function parseImpl(url, step, suffixLookup2, partialOptions, result) {
      const options = (
        /*@__INLINE__*/
        setDefaults(partialOptions)
      );
      if (typeof url !== "string") {
        return result;
      }
      let urlIsValid = false;
      if (!options.extractHostname) {
        result.hostname = url;
      } else if (options.mixedInputs) {
        urlIsValid = isValidHostname(url);
        result.hostname = extractHostname(url, urlIsValid, options.validateHostname);
      } else {
        result.hostname = extractHostname(url, false, options.validateHostname);
      }
      if (options.detectIp && result.hostname !== null) {
        result.isIp = isIp(result.hostname);
        if (result.isIp) {
          return result;
        }
      }
      if (options.validateHostname && options.extractHostname && result.hostname !== null && // Skip the re-scan when `url` was already validated and extractHostname
      // returned it unchanged (same reference => identical string, still valid).
      !(urlIsValid && result.hostname === url) && // Skip the re-scan when extractHostname already validated the host inline
      // (a confirmed-valid simple authority — see extract-hostname.ts).
      !extractedHostnameValidated && !isValidHostname(result.hostname)) {
        result.hostname = null;
        return result;
      }
      if (step === 0 || result.hostname === null) {
        return result;
      }
      if (step === 5 && options.detectSpecialUse) {
        result.isSpecialUse = isSpecialUse(result.hostname);
      }
      suffixLookup2(result.hostname, options, result);
      if (step === 2 || result.publicSuffix === null) {
        return result;
      }
      result.domain = getDomain$1(result.publicSuffix, result.hostname, options);
      if (step === 3 || result.domain === null) {
        return result;
      }
      result.subdomain = getSubdomain$1(result.hostname, result.domain);
      if (step === 4) {
        return result;
      }
      result.domainWithoutSuffix = getDomainWithoutSuffix$1(result.domain, result.publicSuffix);
      return result;
    }
    function fastPathLookup(hostname, options, out) {
      if (!options.allowPrivateDomains && hostname.length > 3) {
        const last = hostname.length - 1;
        const c3 = hostname.charCodeAt(last);
        const c2 = hostname.charCodeAt(last - 1);
        const c1 = hostname.charCodeAt(last - 2);
        const c0 = hostname.charCodeAt(last - 3);
        if (c3 === 109 && c2 === 111 && c1 === 99 && c0 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "com";
          return true;
        } else if (c3 === 103 && c2 === 114 && c1 === 111 && c0 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "org";
          return true;
        } else if (c3 === 117 && c2 === 100 && c1 === 101 && c0 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "edu";
          return true;
        } else if (c3 === 118 && c2 === 111 && c1 === 103 && c0 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "gov";
          return true;
        } else if (c3 === 116 && c2 === 101 && c1 === 110 && c0 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "net";
          return true;
        } else if (c3 === 101 && c2 === 100 && c1 === 46) {
          out.isIcann = true;
          out.isPrivate = false;
          out.publicSuffix = "de";
          return true;
        }
      }
      return false;
    }
    var nodeFlags = /* @__PURE__ */ new Uint8Array([1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 2, 2, 2, 0, 2, 2, 0, 2, 0, 0, 1, 0, 0, 2, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 2, 0, 0, 2, 2, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 2, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 0, 2, 2, 0, 0, 0, 2, 0, 1, 1, 0, 2, 0, 2, 2, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 2, 2, 0, 2, 2, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 0, 2, 0, 2, 2, 2, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 2, 2, 0, 0, 0, 2, 2, 1, 1, 1, 1, 2, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 2, 2, 0, 0, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 2, 2, 1, 2, 1, 1, 1, 2, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]);
    var edgeStart = /* @__PURE__ */ new Uint16Array([0, 0, 0, 10, 11, 18, 106, 111, 117, 124, 130, 136, 145, 146, 147, 148, 149, 150, 151, 153, 154, 155, 157, 159, 225, 238, 240, 241, 242, 257, 264, 265, 268, 269, 270, 273, 275, 294, 295, 297, 306, 311, 312, 330, 331, 334, 336, 337, 339, 373, 374, 376, 379, 380, 384, 386, 390, 393, 425, 428, 441, 442, 450, 451, 453, 463, 477, 478, 479, 488, 489, 526, 531, 547, 567, 573, 614, 615, 642, 669, 670, 818, 824, 827, 828, 829, 834, 839, 848, 870, 871, 872, 873, 874, 875, 876, 894, 896, 897, 900, 902, 903, 905, 907, 922, 937, 942, 943, 945, 946, 947, 948, 949, 951, 954, 959, 960, 961, 963, 964, 967, 970, 971, 972, 985, 987, 999, 1010, 1018, 1020, 1060, 1063, 1067, 1068, 1070, 1073, 1084, 1086, 1096, 1098, 1104, 1106, 1107, 1109, 1112, 1113, 1114, 1166, 1168, 1170, 1190, 1191, 1192, 1193, 1195, 1206, 1237, 1248, 1260, 1269, 1276, 1281, 1294, 1305, 1318, 1319, 1330, 1364, 1365, 1366, 1381, 1396, 1468, 1469, 1471, 1472, 1506, 1507, 1508, 1511, 1515, 1517, 1546, 1547, 1555, 1556, 1557, 1559, 1561, 1562, 1564, 1565, 1566, 1577, 1578, 1579, 1580, 1581, 1582, 1583, 1584, 1585, 1586, 1587, 1588, 1589, 1590, 1592, 1593, 1594, 1596, 2049, 2052, 2053, 2055, 2062, 2069, 2079, 2083, 2094, 2095, 2096, 2108, 2109, 2111, 2113, 2114, 2121, 2122, 2124, 2125, 2127, 2128, 2129, 2130, 2131, 2205, 2207, 2228, 2229, 2230, 2232, 2258, 2259, 2309, 2310, 2312, 2319, 2325, 2335, 2345, 2398, 2399, 2400, 2410, 2424, 2425, 2428, 2435, 2436, 2444, 2445, 2446, 2447, 2448, 2459, 2460, 2461, 2463, 2464, 2465, 2467, 2477, 2489, 2495, 2527, 2531, 2533, 2534, 2536, 2537, 2548, 2549, 2551, 2559, 2566, 2572, 2577, 2578, 2584, 2587, 2593, 2600, 2601, 2608, 2616, 2617, 2618, 2656, 2662, 2677, 2678, 2683, 2701, 2732, 2750, 2752, 2755, 2763, 2765, 2772, 2824, 2848, 2849, 2850, 2851, 2852, 2853, 2854, 2861, 2862, 2863, 2864, 2865, 2866, 2868, 2869, 2873, 2953, 2966, 2967, 3404, 3408, 3422, 3474, 3502, 3524, 3582, 3604, 3619, 3682, 3733, 3771, 3807, 3832, 3974, 4020, 4071, 4090, 4124, 4139, 4159, 4189, 4220, 4243, 4274, 4304, 4336, 4363, 4438, 4460, 4498, 4508, 4542, 4561, 4587, 4629, 4679, 4705, 4774, 4775, 4777, 4800, 4823, 4859, 4890, 4907, 4964, 4977, 5001, 5030, 5032, 5066, 5082, 5110, 5415, 5424, 5433, 5440, 5457, 5461, 5467, 5506, 5508, 5515, 5522, 5531, 5538, 5539, 5550, 5553, 5568, 5569, 5578, 5579, 5588, 5597, 5603, 5605, 5606, 5607, 5643, 5644, 5646, 5654, 5661, 5674, 5678, 5680, 5681, 5687, 5694, 5708, 5718, 5723, 5731, 5739, 5745, 5746, 5750, 5752, 5753, 5765, 5766, 5767, 5768, 5770, 5771, 5774, 5776, 5779, 5783, 5784, 5790, 5791, 5792, 5794, 5796, 5798, 5799, 5800, 5803, 5805, 5808, 5809, 5811, 6008, 6015, 6016, 6026, 6031, 6048, 6062, 6071, 6072, 6073, 6077, 6078, 6080, 6082, 6088, 6089, 6092, 6093, 6095, 6096, 6097, 6997, 6998, 7002, 7020, 7029, 7032, 7039, 7040, 7042, 7043, 7044, 7046, 7098, 7099, 7102, 7103, 7220, 7221, 7232, 7243, 7250, 7253, 7262, 7263, 7264, 7279, 7334, 7525, 7527, 7528, 7530, 7535, 7548, 7563, 7570, 7579, 7582, 7585, 7592, 7600, 7604, 7605, 7606, 7620, 7624, 7633, 7634, 7635, 7639, 7674, 7675, 7692, 7699, 7707, 7708, 7713, 7721, 7765, 7766, 7772, 7775, 7786, 7791, 7792, 7795, 7829, 7830, 7836, 7843, 7844, 7853, 7862, 7877, 7881, 7933, 7934, 7939, 7941, 7944, 7946, 7947, 7948, 7957, 7971, 7979, 7993, 8005, 8006, 8008, 8010, 8032, 8043, 8049, 8050, 8062, 8074, 8161, 8173, 8181, 8184, 8190, 8215, 8218, 8219, 8220, 8222, 8225, 8228, 8239, 8241, 8243, 8271, 8345, 8352, 8356, 8357, 8366, 8388, 8389, 8394, 8395, 8474, 8476, 8478, 8487, 8491, 8497, 8503, 8509, 8519, 8524, 8525, 8543, 8554, 8559, 8564, 8574, 8580, 8584, 8590, 8596, 10205, 10206, 10207, 10214, 10216]);
    var edgeLength = /* @__PURE__ */ new Uint8Array([3, 3, 3, 3, 3, 3, 3, 3, 5, 8, 8, 2, 2, 3, 3, 3, 3, 3, 8, 5, 5, 5, 5, 5, 3, 3, 5, 5, 9, 12, 19, 8, 19, 8, 11, 9, 9, 8, 7, 7, 6, 8, 9, 16, 10, 7, 7, 11, 8, 6, 6, 9, 7, 11, 7, 14, 4, 4, 4, 4, 4, 4, 10, 7, 6, 6, 6, 6, 10, 10, 6, 10, 10, 22, 11, 9, 10, 10, 10, 9, 10, 8, 7, 7, 7, 8, 21, 13, 11, 11, 9, 10, 9, 13, 10, 8, 8, 9, 12, 9, 7, 10, 7, 7, 13, 7, 3, 3, 3, 3, 3, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 8, 6, 3, 3, 3, 3, 3, 3, 2, 5, 3, 3, 3, 7, 2, 2, 2, 2, 2, 2, 3, 3, 3, 1, 1, 7, 8, 5, 2, 2, 7, 2, 2, 1, 4, 1, 11, 9, 9, 5, 5, 8, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 3, 5, 11, 9, 9, 13, 7, 14, 7, 6, 6, 6, 7, 6, 6, 6, 6, 6, 10, 7, 11, 9, 4, 4, 4, 4, 4, 6, 6, 6, 6, 6, 8, 7, 10, 9, 9, 9, 8, 9, 8, 10, 6, 9, 9, 8, 10, 10, 7, 8, 1, 9, 10, 12, 12, 12, 10, 9, 9, 10, 10, 9, 9, 1, 1, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 6, 6, 6, 4, 3, 3, 3, 7, 4, 4, 4, 3, 3, 6, 7, 3, 4, 1, 2, 2, 2, 6, 1, 2, 2, 2, 2, 2, 12, 5, 3, 8, 9, 13, 4, 4, 13, 9, 9, 11, 7, 3, 12, 9, 2, 2, 2, 3, 3, 3, 3, 3, 8, 2, 2, 3, 3, 3, 3, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 3, 7, 10, 15, 7, 15, 15, 20, 15, 9, 10, 10, 12, 14, 14, 14, 12, 12, 12, 12, 12, 14, 14, 10, 10, 10, 10, 14, 9, 9, 9, 10, 14, 14, 14, 13, 13, 9, 9, 9, 9, 9, 9, 7, 8, 6, 8, 8, 6, 8, 13, 8, 8, 6, 13, 8, 11, 13, 8, 6, 13, 8, 6, 9, 10, 10, 12, 14, 14, 14, 12, 12, 12, 12, 14, 14, 10, 10, 10, 10, 9, 9, 9, 10, 14, 14, 11, 13, 13, 9, 9, 9, 9, 9, 9, 2, 6, 9, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 2, 3, 3, 3, 3, 3, 3, 7, 7, 2, 3, 2, 2, 5, 3, 3, 3, 3, 3, 3, 4, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 7, 2, 2, 12, 8, 10, 8, 10, 7, 18, 4, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 5, 2, 2, 3, 3, 3, 5, 5, 3, 8, 8, 6, 8, 6, 6, 4, 6, 7, 7, 7, 10, 11, 2, 5, 5, 3, 3, 3, 3, 3, 3, 5, 5, 6, 11, 10, 7, 7, 7, 4, 4, 4, 2, 3, 3, 3, 3, 3, 2, 7, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 7, 7, 7, 11, 7, 6, 9, 6, 6, 8, 10, 8, 6, 8, 13, 4, 4, 4, 4, 4, 10, 8, 11, 8, 8, 8, 10, 10, 7, 10, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 2, 2, 2, 2, 2, 2, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 7, 10, 13, 7, 8, 7, 11, 8, 8, 6, 9, 8, 8, 6, 6, 6, 8, 8, 6, 6, 6, 6, 6, 9, 7, 6, 4, 4, 4, 4, 4, 4, 4, 6, 6, 6, 9, 7, 8, 10, 8, 8, 2, 3, 3, 3, 3, 3, 2, 8, 9, 9, 2, 2, 2, 3, 3, 3, 2, 3, 3, 3, 9, 2, 2, 3, 3, 3, 3, 3, 3, 5, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 12, 5, 5, 3, 5, 4, 2, 3, 2, 4, 3, 9, 2, 2, 2, 2, 2, 5, 5, 3, 8, 8, 13, 6, 10, 9, 4, 7, 9, 11, 2, 3, 7, 3, 3, 4, 1, 3, 4, 2, 9, 3, 3, 12, 5, 3, 7, 10, 10, 7, 4, 4, 6, 14, 7, 9, 7, 13, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 8, 15, 4, 4, 2, 3, 3, 3, 7, 4, 9, 9, 2, 3, 3, 3, 5, 3, 2, 2, 7, 2, 7, 6, 6, 7, 2, 4, 2, 2, 2, 2, 2, 2, 8, 8, 8, 9, 5, 2, 3, 3, 3, 3, 3, 3, 10, 7, 4, 4, 4, 4, 3, 4, 2, 3, 3, 3, 3, 3, 10, 7, 4, 4, 4, 4, 2, 3, 3, 3, 3, 10, 7, 4, 4, 4, 4, 3, 9, 6, 6, 6, 9, 13, 9, 2, 2, 2, 8, 7, 9, 5, 3, 3, 3, 5, 5, 12, 9, 10, 7, 8, 7, 6, 8, 6, 11, 12, 7, 9, 10, 4, 4, 7, 8, 11, 6, 7, 9, 8, 7, 10, 8, 9, 15, 7, 8, 5, 4, 7, 2, 3, 3, 3, 2, 14, 10, 2, 14, 10, 2, 14, 3, 9, 13, 13, 10, 14, 16, 17, 11, 2, 14, 2, 14, 3, 9, 13, 10, 14, 16, 17, 11, 14, 10, 14, 2, 7, 3, 10, 7, 14, 10, 2, 14, 10, 9, 9, 17, 6, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 10, 10, 10, 12, 9, 4, 10, 11, 8, 8, 8, 7, 9, 5, 3, 3, 3, 3, 3, 3, 3, 3, 5, 8, 4, 4, 4, 4, 4, 4, 6, 16, 3, 3, 14, 3, 14, 2, 14, 9, 13, 10, 10, 14, 16, 17, 11, 6, 9, 10, 10, 12, 14, 14, 14, 12, 12, 12, 12, 14, 14, 10, 10, 10, 10, 14, 9, 9, 9, 10, 14, 14, 14, 9, 9, 9, 9, 9, 9, 2, 14, 9, 13, 10, 10, 14, 16, 17, 11, 6, 2, 14, 9, 17, 13, 10, 10, 14, 16, 17, 11, 6, 2, 14, 9, 13, 10, 14, 16, 17, 11, 2, 14, 9, 13, 10, 16, 11, 2, 14, 10, 19, 7, 2, 14, 9, 13, 10, 19, 10, 7, 14, 16, 17, 11, 6, 2, 14, 9, 13, 10, 19, 7, 14, 16, 17, 11, 2, 14, 9, 13, 17, 13, 10, 10, 14, 16, 17, 11, 6, 3, 2, 14, 9, 13, 10, 10, 14, 16, 17, 11, 6, 9, 10, 12, 14, 14, 14, 12, 12, 12, 12, 12, 14, 14, 14, 10, 10, 10, 14, 9, 9, 9, 9, 14, 14, 14, 13, 13, 14, 9, 9, 9, 9, 9, 9, 4, 11, 2, 14, 9, 13, 17, 13, 10, 19, 10, 7, 14, 16, 17, 11, 6, 2, 14, 9, 13, 17, 13, 10, 19, 10, 7, 14, 16, 17, 11, 6, 2, 9, 10, 10, 7, 17, 3, 3, 12, 12, 16, 15, 15, 12, 14, 14, 14, 20, 20, 13, 12, 12, 12, 12, 12, 12, 20, 25, 14, 14, 12, 12, 10, 10, 10, 10, 9, 9, 9, 25, 4, 9, 17, 10, 7, 14, 16, 21, 13, 13, 14, 20, 14, 13, 17, 24, 9, 12, 13, 25, 13, 21, 20, 17, 9, 9, 9, 9, 9, 9, 12, 17, 4, 4, 9, 9, 9, 10, 10, 12, 14, 14, 14, 12, 12, 12, 12, 12, 14, 14, 10, 10, 10, 10, 14, 9, 9, 9, 10, 14, 14, 14, 13, 13, 9, 9, 9, 9, 9, 9, 1, 8, 7, 11, 11, 1, 3, 3, 3, 4, 8, 9, 10, 14, 14, 12, 12, 12, 12, 14, 14, 10, 10, 10, 10, 14, 9, 9, 9, 10, 14, 14, 14, 13, 13, 9, 9, 9, 9, 9, 7, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 9, 12, 6, 14, 4, 12, 7, 2, 2, 1, 2, 7, 6, 4, 4, 4, 6, 8, 8, 7, 4, 5, 6, 3, 3, 3, 3, 4, 16, 8, 5, 4, 3, 3, 3, 5, 2, 2, 8, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 11, 12, 7, 7, 13, 9, 10, 12, 8, 9, 7, 8, 5, 12, 10, 13, 14, 5, 5, 5, 13, 5, 5, 5, 3, 3, 3, 5, 16, 5, 5, 5, 5, 5, 7, 12, 14, 8, 12, 8, 10, 12, 9, 11, 7, 9, 7, 10, 7, 13, 9, 7, 12, 8, 17, 7, 7, 16, 10, 13, 13, 8, 10, 10, 14, 17, 7, 16, 16, 15, 8, 10, 10, 12, 17, 7, 17, 14, 7, 10, 17, 8, 7, 7, 7, 8, 15, 15, 7, 14, 10, 10, 10, 11, 11, 7, 7, 13, 8, 10, 7, 16, 7, 8, 7, 14, 17, 12, 10, 11, 21, 8, 9, 7, 13, 9, 8, 13, 6, 12, 7, 6, 13, 10, 10, 10, 8, 18, 9, 17, 13, 10, 12, 6, 13, 6, 11, 8, 13, 10, 13, 18, 13, 11, 13, 8, 16, 7, 10, 8, 16, 12, 10, 8, 8, 14, 11, 8, 15, 8, 8, 7, 7, 12, 7, 8, 9, 14, 15, 8, 9, 10, 9, 15, 7, 8, 8, 12, 13, 9, 10, 15, 15, 13, 7, 10, 10, 20, 7, 6, 9, 6, 6, 14, 11, 14, 11, 12, 9, 10, 16, 16, 12, 7, 11, 28, 8, 11, 10, 7, 21, 8, 7, 9, 4, 4, 4, 17, 7, 8, 6, 9, 6, 6, 13, 6, 6, 6, 6, 18, 20, 14, 8, 11, 12, 9, 10, 13, 15, 19, 8, 9, 12, 7, 10, 16, 12, 9, 9, 9, 14, 12, 11, 9, 12, 11, 18, 9, 9, 9, 10, 7, 7, 16, 8, 9, 7, 13, 12, 10, 18, 7, 8, 11, 7, 7, 8, 8, 13, 7, 7, 7, 11, 15, 13, 11, 7, 8, 15, 11, 7, 8, 18, 14, 13, 18, 15, 10, 12, 12, 9, 7, 11, 11, 8, 7, 10, 8, 14, 12, 10, 18, 7, 10, 9, 7, 8, 13, 10, 14, 10, 8, 8, 23, 7, 7, 11, 12, 12, 17, 7, 7, 11, 11, 17, 16, 16, 7, 8, 11, 14, 14, 8, 10, 7, 7, 16, 16, 13, 9, 11, 9, 15, 15, 11, 11, 7, 7, 14, 7, 9, 7, 7, 16, 10, 13, 10, 11, 14, 7, 11, 10, 11, 7, 11, 10, 11, 15, 11, 15, 10, 12, 17, 10, 14, 13, 11, 11, 12, 13, 10, 7, 13, 10, 16, 12, 21, 9, 10, 10, 7, 11, 14, 17, 7, 7, 8, 11, 12, 8, 15, 14, 14, 8, 17, 12, 10, 10, 7, 9, 11, 7, 10, 7, 11, 18, 7, 11, 7, 12, 11, 8, 8, 14, 12, 7, 8, 15, 3, 7, 7, 5, 2, 9, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 2, 5, 3, 3, 3, 3, 3, 3, 4, 4, 3, 3, 3, 3, 3, 3, 5, 11, 6, 4, 7, 10, 7, 7, 11, 1, 10, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 5, 7, 3, 5, 6, 3, 3, 5, 2, 2, 5, 3, 4, 13, 11, 3, 3, 6, 3, 5, 14, 2, 2, 3, 8, 2, 2, 12, 5, 18, 5, 3, 3, 3, 16, 5, 5, 5, 10, 7, 13, 12, 13, 9, 12, 14, 19, 9, 9, 21, 9, 9, 10, 6, 9, 6, 15, 10, 6, 12, 8, 6, 10, 15, 4, 4, 6, 6, 9, 9, 12, 16, 14, 23, 7, 7, 7, 14, 9, 7, 7, 11, 14, 10, 7, 10, 10, 10, 12, 6, 11, 10, 13, 11, 15, 11, 7, 12, 10, 3, 7, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 4, 3, 7, 2, 5, 5, 3, 3, 5, 5, 5, 5, 7, 6, 6, 6, 4, 4, 4, 4, 4, 4, 6, 6, 6, 6, 6, 7, 10, 2, 2, 2, 5, 5, 5, 5, 3, 3, 3, 3, 3, 5, 5, 10, 9, 11, 8, 7, 12, 8, 9, 7, 6, 13, 11, 6, 13, 7, 9, 9, 4, 4, 4, 4, 4, 6, 10, 7, 8, 13, 8, 8, 9, 14, 8, 10, 7, 7, 7, 9, 6, 9, 7, 2, 12, 5, 3, 3, 13, 4, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 8, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 9, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 2, 2, 5, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 1, 7, 6, 4, 12, 3, 3, 3, 3, 3, 8, 7, 3, 3, 3, 3, 3, 3, 4, 4, 11, 14, 2, 8, 3, 5, 5, 8, 10, 8, 6, 4, 7, 17, 7, 4, 5, 2, 6, 3, 2, 4, 4, 2, 12, 5, 5, 3, 15, 13, 10, 8, 11, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 5, 3, 3, 3, 3, 4, 18, 2, 12, 5, 3, 3, 3, 3, 3, 5, 16, 8, 8, 9, 6, 6, 4, 4, 4, 4, 31, 6, 6, 10, 11, 21, 10, 9, 7, 10, 7, 7, 2, 4, 4, 4, 4, 6, 5, 3, 3, 4, 3, 3, 3, 3, 3, 3, 3, 3, 3, 6, 6, 6, 2, 2, 2, 5, 3, 3, 3, 7, 7, 4, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3, 3, 8, 2, 3, 3, 3, 3, 3, 5, 9, 11, 3, 3, 3, 3, 4, 4, 3, 3, 3, 3, 3, 5, 10, 9, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 2, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 11, 10, 10, 10, 10, 10, 11, 10, 11, 10, 11, 10, 9, 9, 11, 3, 3, 3, 3, 3, 3, 5, 3, 7, 8, 8, 7, 6, 6, 11, 4, 4, 4, 7, 8, 9, 9, 2, 3, 7, 4, 4, 2, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 2, 2, 5, 5, 5, 5, 5, 3, 3, 5, 5, 5, 7, 7, 6, 6, 6, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 6, 6, 8, 8, 1, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 4, 4, 6, 9, 12, 3, 7, 10, 7, 2, 2, 3, 3, 3, 3, 3, 4, 3, 3, 2, 2, 2, 2, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 8, 8, 6, 6, 8, 6, 7, 4, 4, 4, 4, 4, 4, 6, 7, 5, 5, 20, 19, 8, 10, 9, 7, 10, 6, 8, 11, 6, 6, 6, 6, 13, 12, 8, 6, 7, 14, 11, 9, 2, 5, 3, 6, 2, 3, 2, 2, 2, 2, 2, 2, 2, 5, 4, 3, 7, 6, 4, 7, 4, 3, 6, 4, 7, 2, 7, 7, 7, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 9, 10, 10, 11, 7, 8, 20, 7, 8, 9, 8, 12, 6, 6, 6, 8, 9, 8, 12, 6, 6, 8, 13, 10, 12, 6, 6, 7, 7, 9, 6, 4, 4, 4, 4, 4, 4, 10, 6, 6, 6, 7, 14, 11, 10, 7, 8, 10, 8, 11, 14, 11, 11, 9, 7, 9, 8, 11, 9, 17, 10, 9, 2, 2, 2, 9, 3, 3, 3, 3, 15, 14, 9, 5, 5, 2, 8, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 15, 12, 22, 19, 17, 18, 18, 19, 21, 7, 16, 16, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 7, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 9, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 7, 16, 11, 11, 7, 7, 7, 7, 17, 7, 8, 12, 15, 9, 19, 7, 19, 8, 21, 11, 12, 19, 14, 22, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 16, 16, 19, 24, 12, 7, 14, 7, 12, 7, 8, 10, 10, 13, 7, 12, 12, 7, 7, 10, 18, 15, 12, 16, 7, 14, 12, 17, 10, 16, 17, 12, 17, 25, 7, 7, 7, 13, 6, 9, 6, 9, 18, 6, 6, 11, 20, 10, 6, 6, 6, 6, 6, 6, 17, 6, 6, 6, 15, 6, 6, 6, 6, 6, 8, 14, 11, 12, 11, 15, 13, 19, 17, 21, 7, 18, 8, 13, 13, 8, 12, 8, 6, 6, 13, 6, 15, 15, 16, 6, 6, 16, 6, 6, 6, 14, 6, 18, 6, 6, 6, 17, 18, 9, 13, 15, 8, 19, 8, 15, 15, 18, 14, 16, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 6, 11, 10, 11, 6, 21, 23, 12, 17, 12, 11, 14, 13, 22, 15, 15, 11, 12, 14, 12, 7, 12, 8, 12, 14, 12, 18, 10, 8, 16, 19, 17, 12, 14, 15, 8, 19, 17, 12, 13, 13, 15, 18, 13, 23, 24, 23, 21, 17, 24, 8, 21, 8, 14, 14, 16, 20, 14, 8, 8, 15, 20, 8, 19, 21, 9, 8, 13, 12, 13, 15, 11, 8, 11, 9, 9, 8, 11, 8, 21, 14, 21, 15, 15, 13, 7, 19, 7, 7, 7, 7, 7, 7, 16, 12, 17, 18, 7, 7, 11, 11, 7, 9, 9, 2, 2, 3, 3, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 10, 10, 7, 9, 7, 7, 7, 6, 8, 6, 6, 6, 6, 6, 6, 6, 7, 6, 8, 6, 6, 9, 7, 7, 7, 4, 4, 4, 4, 4, 4, 4, 4, 8, 9, 8, 7, 8, 7, 8, 10, 7, 5, 5, 5, 5, 5, 5, 3, 9, 7, 7, 8, 6, 6, 6, 6, 6, 6, 6, 6, 9, 6, 6, 9, 11, 13, 7, 8, 9, 9, 5, 5, 5, 7, 8, 6, 6, 6, 6, 6, 6, 6, 7, 8, 9, 7, 10, 9, 10, 7, 8, 5, 5, 5, 5, 5, 5, 7, 7, 9, 8, 7, 7, 6, 6, 6, 6, 6, 6, 10, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 9, 10, 4, 4, 4, 4, 8, 7, 7, 10, 10, 9, 8, 8, 15, 9, 8, 8, 8, 8, 8, 9, 10, 9, 10, 7, 8, 13, 5, 5, 5, 5, 5, 3, 3, 7, 7, 8, 6, 6, 6, 4, 4, 11, 9, 7, 8, 9, 10, 7, 5, 5, 5, 5, 5, 3, 3, 7, 6, 6, 13, 7, 9, 8, 7, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 7, 8, 7, 8, 13, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 8, 8, 6, 6, 6, 6, 7, 6, 7, 6, 6, 9, 7, 4, 4, 4, 4, 4, 4, 4, 7, 8, 7, 8, 9, 8, 8, 8, 7, 10, 7, 8, 5, 5, 5, 5, 5, 5, 5, 5, 3, 7, 7, 7, 7, 9, 7, 10, 9, 6, 6, 6, 6, 6, 8, 8, 6, 6, 6, 7, 6, 6, 6, 9, 9, 4, 4, 13, 7, 10, 9, 9, 12, 7, 8, 8, 10, 8, 8, 8, 8, 8, 8, 5, 5, 5, 5, 3, 7, 7, 11, 7, 9, 8, 8, 6, 6, 10, 6, 8, 8, 8, 6, 7, 6, 6, 12, 4, 4, 4, 4, 4, 4, 4, 4, 4, 9, 8, 8, 16, 8, 9, 8, 7, 5, 5, 5, 5, 5, 3, 3, 7, 7, 7, 10, 15, 8, 9, 8, 9, 9, 6, 6, 6, 6, 6, 6, 7, 4, 8, 7, 8, 8, 7, 8, 11, 8, 5, 5, 5, 5, 5, 3, 7, 7, 6, 11, 16, 7, 6, 4, 4, 4, 4, 9, 9, 8, 8, 8, 13, 12, 8, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 11, 7, 8, 8, 9, 13, 7, 7, 7, 9, 8, 8, 9, 12, 7, 12, 7, 12, 8, 7, 10, 12, 9, 9, 6, 6, 8, 8, 6, 6, 6, 6, 6, 6, 6, 9, 8, 9, 11, 8, 6, 6, 6, 6, 6, 12, 7, 6, 6, 6, 9, 7, 7, 6, 6, 6, 6, 6, 11, 9, 6, 6, 6, 6, 6, 7, 9, 4, 4, 4, 4, 4, 4, 4, 4, 9, 9, 9, 9, 7, 7, 7, 7, 7, 11, 7, 7, 8, 8, 8, 8, 8, 8, 9, 8, 9, 9, 7, 7, 11, 11, 7, 12, 8, 8, 8, 8, 8, 7, 8, 8, 8, 8, 8, 13, 12, 8, 8, 8, 8, 7, 7, 7, 9, 5, 5, 5, 5, 5, 5, 5, 3, 3, 7, 7, 11, 7, 8, 8, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 10, 11, 6, 7, 9, 4, 4, 4, 4, 4, 4, 9, 9, 8, 9, 8, 8, 8, 7, 7, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 11, 7, 7, 7, 9, 6, 6, 11, 8, 10, 6, 6, 6, 12, 8, 8, 7, 6, 6, 8, 7, 4, 4, 4, 4, 4, 4, 4, 4, 9, 10, 9, 9, 8, 10, 9, 11, 8, 5, 5, 5, 7, 6, 6, 8, 7, 4, 4, 4, 4, 8, 7, 7, 8, 7, 8, 8, 5, 5, 5, 5, 7, 7, 8, 8, 8, 6, 6, 6, 6, 6, 10, 8, 9, 13, 6, 7, 6, 6, 8, 7, 8, 4, 4, 4, 4, 11, 8, 8, 8, 10, 5, 5, 8, 7, 8, 13, 8, 7, 6, 8, 6, 9, 7, 8, 7, 5, 5, 5, 5, 5, 5, 3, 3, 7, 8, 9, 6, 4, 8, 10, 10, 8, 12, 9, 13, 2, 7, 5, 5, 5, 5, 5, 7, 7, 10, 6, 6, 6, 6, 6, 6, 6, 8, 4, 4, 9, 8, 8, 8, 14, 8, 8, 8, 9, 8, 5, 5, 5, 5, 5, 3, 3, 9, 6, 6, 6, 6, 10, 12, 6, 6, 6, 6, 6, 6, 6, 4, 4, 4, 4, 11, 8, 7, 8, 8, 8, 5, 5, 3, 3, 3, 3, 7, 7, 6, 8, 6, 8, 11, 7, 6, 6, 6, 7, 4, 8, 11, 9, 10, 5, 5, 5, 3, 3, 3, 7, 7, 8, 9, 8, 15, 9, 6, 6, 6, 6, 6, 6, 11, 11, 4, 4, 4, 4, 4, 7, 9, 9, 10, 8, 7, 5, 5, 5, 5, 5, 5, 3, 3, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 9, 7, 4, 4, 4, 4, 4, 9, 9, 8, 8, 10, 13, 5, 5, 5, 3, 17, 7, 7, 7, 7, 7, 8, 6, 8, 13, 6, 6, 6, 6, 6, 6, 6, 6, 4, 4, 4, 9, 10, 8, 8, 8, 5, 5, 5, 5, 3, 7, 7, 7, 8, 8, 6, 6, 6, 8, 8, 8, 9, 10, 8, 4, 8, 10, 9, 8, 8, 8, 9, 13, 10, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 7, 8, 9, 9, 7, 7, 7, 10, 9, 9, 8, 9, 8, 8, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 8, 12, 6, 6, 6, 6, 6, 6, 6, 6, 6, 12, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 11, 8, 8, 9, 9, 10, 8, 9, 7, 7, 5, 5, 5, 5, 5, 5, 3, 7, 8, 7, 6, 6, 8, 6, 6, 10, 4, 7, 8, 9, 12, 8, 7, 7, 5, 5, 5, 5, 5, 5, 3, 3, 7, 14, 7, 9, 8, 8, 6, 6, 8, 12, 12, 6, 6, 7, 7, 10, 4, 4, 4, 4, 4, 9, 9, 14, 9, 13, 8, 7, 5, 5, 5, 6, 6, 6, 7, 4, 8, 7, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 7, 7, 7, 8, 6, 6, 6, 6, 6, 6, 12, 6, 6, 6, 6, 4, 4, 9, 9, 8, 8, 11, 7, 7, 7, 5, 5, 5, 3, 9, 8, 6, 6, 7, 4, 4, 4, 4, 4, 4, 8, 8, 11, 5, 5, 5, 7, 7, 7, 9, 6, 6, 6, 6, 6, 6, 9, 8, 4, 4, 4, 4, 7, 12, 9, 8, 8, 8, 7, 10, 10, 5, 5, 5, 5, 5, 5, 5, 3, 11, 14, 8, 7, 8, 8, 6, 6, 6, 6, 6, 8, 7, 6, 6, 6, 7, 6, 8, 9, 4, 4, 4, 7, 8, 9, 7, 9, 7, 7, 9, 8, 5, 5, 5, 5, 5, 5, 5, 5, 5, 11, 3, 9, 7, 7, 12, 14, 8, 6, 6, 12, 11, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 15, 7, 4, 4, 4, 16, 9, 9, 9, 8, 9, 9, 9, 9, 9, 8, 8, 8, 13, 11, 8, 5, 5, 5, 5, 3, 7, 6, 6, 8, 8, 8, 6, 6, 7, 10, 7, 4, 4, 4, 4, 9, 7, 8, 7, 7, 7, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 7, 7, 7, 9, 6, 6, 6, 6, 6, 8, 8, 7, 7, 9, 6, 6, 6, 7, 6, 6, 6, 6, 6, 15, 4, 4, 4, 4, 4, 8, 8, 7, 8, 12, 9, 8, 8, 8, 8, 8, 9, 8, 8, 10, 8, 8, 8, 8, 16, 9, 10, 2, 5, 5, 5, 5, 5, 5, 5, 9, 7, 6, 8, 9, 4, 4, 4, 4, 4, 7, 8, 8, 8, 9, 8, 11, 10, 5, 5, 5, 5, 3, 7, 8, 6, 6, 6, 6, 6, 8, 6, 6, 6, 6, 4, 12, 10, 12, 7, 7, 7, 7, 7, 7, 7, 5, 5, 5, 5, 3, 3, 7, 7, 10, 8, 9, 7, 6, 10, 7, 6, 6, 4, 4, 8, 9, 7, 9, 9, 9, 9, 8, 8, 8, 8, 10, 5, 5, 5, 5, 5, 5, 8, 7, 6, 6, 6, 10, 6, 7, 10, 7, 4, 4, 4, 4, 4, 4, 4, 12, 9, 10, 7, 7, 10, 8, 10, 5, 12, 9, 6, 6, 6, 6, 6, 7, 6, 4, 4, 4, 10, 9, 9, 8, 7, 7, 5, 5, 5, 5, 5, 5, 3, 3, 13, 7, 7, 9, 7, 7, 7, 8, 9, 9, 7, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 13, 9, 15, 15, 4, 4, 4, 4, 4, 10, 10, 9, 8, 9, 8, 8, 9, 7, 8, 7, 8, 5, 5, 7, 6, 6, 6, 4, 4, 4, 7, 8, 11, 8, 5, 5, 5, 5, 5, 5, 5, 7, 6, 6, 6, 6, 6, 6, 9, 11, 10, 7, 4, 4, 4, 9, 8, 8, 5, 5, 5, 5, 5, 9, 9, 6, 6, 6, 6, 6, 6, 6, 9, 9, 4, 4, 4, 4, 8, 8, 8, 9, 9, 8, 8, 8, 13, 2, 4, 2, 7, 5, 5, 5, 5, 5, 5, 9, 9, 6, 6, 6, 6, 10, 8, 8, 8, 6, 6, 6, 4, 4, 9, 8, 10, 8, 9, 8, 8, 8, 9, 8, 8, 5, 3, 3, 3, 11, 6, 6, 6, 7, 6, 6, 6, 4, 4, 9, 8, 5, 5, 5, 5, 5, 3, 11, 8, 6, 6, 6, 6, 6, 9, 7, 4, 4, 14, 10, 9, 8, 12, 8, 8, 8, 11, 15, 8, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 11, 11, 11, 10, 10, 7, 7, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 7, 11, 7, 7, 11, 11, 7, 8, 9, 10, 7, 7, 9, 9, 9, 9, 7, 7, 10, 8, 13, 8, 8, 8, 8, 11, 10, 6, 6, 8, 10, 11, 14, 14, 6, 6, 6, 6, 6, 6, 9, 11, 7, 7, 6, 8, 12, 11, 11, 6, 6, 10, 6, 6, 6, 6, 6, 10, 7, 7, 6, 6, 11, 6, 6, 6, 11, 8, 9, 7, 6, 10, 11, 9, 10, 11, 7, 11, 8, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 8, 6, 6, 8, 9, 10, 9, 6, 6, 6, 10, 6, 6, 6, 6, 11, 10, 11, 10, 9, 8, 7, 7, 7, 7, 11, 14, 8, 10, 9, 9, 8, 8, 7, 11, 8, 8, 8, 11, 11, 10, 10, 9, 10, 8, 11, 10, 8, 11, 9, 12, 8, 10, 8, 11, 8, 9, 9, 11, 11, 10, 11, 13, 8, 7, 8, 8, 9, 7, 8, 8, 8, 8, 7, 8, 2, 2, 2, 2, 2, 2, 2, 4, 4, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 3, 3, 3, 3, 3, 3, 3, 3, 8, 6, 4, 4, 4, 11, 7, 11, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 5, 5, 5, 5, 3, 3, 3, 3, 8, 7, 7, 8, 8, 4, 8, 7, 7, 7, 9, 7, 8, 9, 8, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 6, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 2, 3, 3, 3, 3, 3, 4, 5, 5, 3, 8, 8, 6, 9, 4, 4, 10, 7, 3, 3, 3, 2, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 3, 2, 2, 2, 3, 3, 3, 3, 3, 4, 10, 2, 3, 3, 3, 3, 3, 3, 3, 4, 2, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 3, 3, 3, 5, 2, 4, 2, 6, 2, 2, 9, 5, 5, 3, 3, 3, 3, 3, 3, 3, 5, 5, 5, 9, 8, 7, 6, 6, 11, 4, 4, 4, 4, 4, 4, 4, 4, 6, 6, 7, 7, 11, 8, 8, 6, 5, 11, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 2, 3, 3, 3, 3, 3, 3, 6, 4, 4, 4, 4, 3, 3, 3, 3, 5, 7, 2, 3, 3, 3, 3, 3, 8, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 6, 4, 4, 4, 4, 2, 2, 3, 3, 3, 3, 3, 3, 3, 4, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 2, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3, 3, 3, 6, 3, 3, 8, 10, 3, 4, 4, 1, 1, 1, 1, 1, 1, 1, 8, 9, 10, 7, 7, 1, 1, 3, 8, 7, 7, 8, 8, 8, 1, 6, 1, 1, 6, 3, 3, 4, 7, 3, 5, 5, 4, 4, 4, 4, 4, 2, 7, 7, 8, 12, 3, 4, 5, 1, 3, 4, 4, 10, 4, 3, 3, 3, 8, 7, 7, 2, 2, 2, 2, 2, 2, 2, 2, 2, 12, 9, 20, 7, 5, 5, 5, 9, 13, 5, 5, 5, 5, 5, 3, 3, 3, 16, 5, 5, 5, 13, 7, 8, 8, 11, 8, 7, 9, 7, 11, 12, 9, 9, 8, 8, 11, 10, 14, 7, 12, 10, 11, 13, 7, 9, 11, 17, 17, 14, 13, 7, 8, 7, 10, 10, 7, 16, 13, 7, 8, 17, 12, 9, 8, 6, 7, 10, 6, 6, 12, 6, 8, 10, 8, 8, 8, 6, 8, 6, 14, 6, 6, 6, 13, 6, 10, 6, 6, 7, 14, 8, 6, 6, 10, 11, 10, 9, 9, 7, 7, 6, 6, 6, 9, 9, 7, 9, 10, 9, 13, 12, 4, 4, 4, 4, 4, 4, 4, 4, 4, 6, 6, 6, 8, 8, 6, 8, 9, 10, 9, 7, 10, 10, 8, 7, 8, 7, 10, 12, 9, 8, 15, 8, 7, 8, 8, 7, 7, 15, 13, 7, 10, 9, 14, 18, 16, 7, 24, 7, 8, 10, 11, 16, 8, 14, 7, 9, 9, 9, 13, 19, 14, 15, 14, 11, 7, 13, 9, 10, 7, 13, 9, 10, 11, 12, 8, 9, 2, 3, 5, 8, 7, 4, 4, 10, 5, 3, 3, 3, 3, 3, 5, 4, 4, 4, 2, 2, 2, 2, 2, 1, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 2, 12, 5, 3, 8, 10, 15, 6, 7, 2, 3, 2, 5, 5, 12, 2, 5, 5, 5, 5, 2, 2, 5, 5, 12, 9, 5, 2, 2, 9, 5, 5, 12, 12, 5, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 9, 12, 5, 8, 8, 9, 5, 5, 5, 8, 19, 7, 16, 15, 14, 9, 9, 9, 9, 7, 11, 11, 11, 7, 14, 10, 10, 5, 5, 5, 5, 5, 5, 5, 5, 5, 15, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 9, 9, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 14, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 15, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 5, 5, 5, 5, 5, 12, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 9, 9, 12, 9, 9, 12, 12, 12, 15, 7, 11, 7, 14, 11, 18, 13, 8, 18, 15, 18, 12, 14, 12, 8, 8, 8, 8, 9, 9, 9, 12, 7, 10, 10, 8, 8, 12, 12, 12, 7, 12, 12, 9, 7, 7, 7, 7, 7, 8, 15, 12, 9, 10, 10, 7, 10, 10, 13, 11, 10, 9, 22, 11, 9, 8, 8, 8, 8, 8, 13, 18, 13, 9, 15, 19, 9, 7, 7, 10, 7, 7, 7, 11, 8, 13, 17, 7, 7, 10, 10, 10, 7, 20, 16, 7, 7, 7, 7, 7, 7, 11, 21, 12, 12, 13, 11, 14, 16, 8, 8, 13, 11, 7, 7, 13, 7, 7, 14, 15, 15, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 13, 10, 18, 6, 6, 6, 6, 6, 6, 6, 6, 6, 11, 8, 8, 12, 12, 11, 11, 8, 12, 9, 9, 9, 13, 13, 9, 9, 9, 9, 9, 9, 6, 10, 12, 6, 6, 6, 6, 17, 11, 7, 7, 7, 7, 14, 14, 12, 6, 7, 7, 6, 6, 15, 10, 13, 10, 6, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 13, 9, 9, 15, 13, 6, 12, 12, 6, 19, 11, 10, 7, 7, 16, 8, 19, 17, 9, 9, 9, 9, 9, 6, 6, 6, 10, 8, 16, 8, 6, 6, 9, 6, 6, 6, 6, 6, 6, 6, 6, 8, 8, 8, 6, 7, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 14, 6, 6, 6, 6, 20, 6, 9, 6, 14, 9, 9, 9, 6, 9, 8, 8, 12, 9, 8, 8, 8, 8, 7, 8, 12, 7, 8, 8, 8, 6, 8, 6, 6, 6, 6, 6, 6, 6, 9, 8, 8, 6, 6, 13, 9, 12, 13, 12, 14, 13, 12, 11, 11, 6, 8, 8, 8, 6, 13, 12, 11, 11, 12, 6, 11, 12, 11, 13, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 15, 6, 6, 6, 6, 6, 6, 6, 13, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 8, 8, 8, 8, 6, 18, 6, 12, 13, 13, 13, 9, 10, 15, 9, 12, 6, 6, 6, 6, 6, 6, 6, 6, 9, 15, 10, 9, 10, 13, 9, 19, 8, 18, 17, 10, 10, 8, 8, 6, 6, 6, 6, 6, 6, 10, 14, 8, 16, 16, 9, 8, 15, 8, 8, 10, 12, 14, 7, 7, 8, 8, 7, 7, 7, 7, 8, 13, 13, 11, 9, 9, 9, 12, 10, 17, 8, 11, 9, 7, 7, 14, 8, 14, 14, 7, 7, 7, 7, 7, 7, 14, 7, 7, 7, 7, 7, 10, 10, 8, 14, 7, 7, 7, 7, 8, 8, 8, 8, 8, 17, 9, 7, 15, 7, 8, 12, 7, 9, 14, 7, 7, 7, 9, 13, 8, 14, 7, 16, 18, 13, 15, 14, 12, 13, 10, 15, 9, 7, 7, 7, 10, 13, 15, 15, 9, 9, 9, 9, 19, 11, 7, 11, 11, 13, 8, 8, 8, 8, 7, 12, 19, 17, 9, 9, 13, 7, 7, 7, 9, 7, 7, 7, 12, 13, 15, 10, 8, 8, 14, 15, 12, 13, 13, 8, 12, 14, 7, 11, 7, 14, 15, 13, 12, 8, 8, 8, 8, 11, 13, 15, 15, 8, 13, 12, 8, 8, 8, 13, 10, 16, 14, 11, 8, 8, 12, 12, 9, 15, 15, 12, 12, 13, 8, 8, 9, 12, 13, 9, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 11, 12, 11, 7, 14, 7, 13, 13, 13, 12, 18, 16, 7, 12, 11, 10, 10, 15, 9, 9, 9, 21, 7, 7, 7, 11, 16, 8, 8, 11, 11, 7, 7, 7, 7, 7, 19, 7, 7, 7, 7, 7, 7, 7, 7, 7, 12, 8, 9, 12, 14, 11, 9, 9, 9, 22, 12, 3, 8, 8, 15, 4, 2, 2, 5, 5, 3, 3, 3, 3, 3, 3, 6, 6, 4, 4, 4, 12, 7, 10, 2, 3, 3, 3, 3, 3, 3, 3, 6, 7, 3, 7, 5, 14, 4, 4, 7, 8, 10, 4, 1, 3, 3, 6, 2, 4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 4, 2, 2, 5, 3, 4, 2, 2, 2, 2, 2, 2, 11, 5, 5, 5, 11, 5, 5, 3, 5, 5, 5, 5, 11, 14, 13, 9, 11, 9, 12, 8, 11, 11, 8, 11, 16, 9, 9, 7, 10, 9, 12, 8, 15, 6, 7, 6, 6, 13, 10, 8, 11, 8, 6, 6, 6, 12, 16, 6, 11, 7, 8, 9, 18, 6, 6, 9, 4, 4, 6, 13, 6, 6, 6, 6, 8, 8, 9, 16, 7, 7, 14, 7, 8, 8, 8, 7, 7, 7, 7, 7, 7, 15, 13, 7, 10, 7, 7, 10, 12, 16, 15, 7, 9, 9, 14, 11, 11, 10, 9, 10, 8, 12, 7, 8, 7, 7, 10, 12, 7, 12, 8, 7, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 3, 3, 5, 5, 5, 10, 4, 8, 7, 10, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 1, 3, 3, 3, 3, 3, 3, 3, 7, 4, 5, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 6, 6, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 9, 8, 2, 2, 2, 8, 12, 7, 7, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 8, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 5, 7, 11, 9, 8, 8, 8, 7, 8, 9, 7, 7, 9, 7, 7, 7, 10, 7, 7, 10, 9, 10, 6, 6, 6, 6, 6, 6, 15, 7, 8, 9, 9, 8, 6, 6, 10, 9, 6, 8, 13, 9, 7, 6, 6, 6, 6, 6, 6, 12, 6, 6, 7, 6, 7, 6, 6, 6, 10, 10, 7, 6, 6, 6, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 6, 14, 6, 6, 7, 7, 9, 6, 6, 6, 6, 9, 9, 8, 9, 10, 9, 8, 9, 12, 7, 7, 7, 8, 7, 10, 12, 11, 9, 10, 7, 7, 7, 9, 10, 10, 8, 12, 9, 7, 7, 9, 8, 8, 8, 10, 7, 7, 8, 9, 9, 7, 7, 7, 8, 2, 4, 6, 3, 4, 2, 3, 3, 3, 3, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 5, 8, 6, 4, 7, 3, 3, 3, 3, 3, 3, 3, 12, 3, 3, 3, 3, 3, 3, 4, 4, 2, 3, 5, 3, 4, 7, 3, 3, 3, 3, 3, 3, 4, 3, 3, 3, 3, 3, 3, 3, 4, 3, 3, 6, 4, 3, 4, 2, 2, 2, 5, 3, 3, 3, 3, 3, 5, 4, 4, 4, 4, 7, 6, 8, 9, 2, 2, 2, 2, 3, 3, 3, 5, 7, 2, 3, 3, 8, 7, 7, 2, 2, 8, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 8, 8, 7, 7, 6, 10, 6, 9, 7, 11, 4, 6, 8, 8, 7, 8, 4, 5, 5, 5, 3, 3, 11, 8, 9, 6, 6, 8, 7, 4, 4, 7, 8, 7, 2, 2, 3, 3, 3, 3, 4, 3, 3, 3, 3, 3, 3, 3, 3, 7, 2, 2, 5, 3, 3, 2, 3, 3, 3, 3, 3, 3, 4, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 12, 5, 5, 3, 3, 3, 5, 10, 12, 6, 15, 4, 6, 6, 7, 14, 9, 3, 3, 3, 3, 3, 8, 2, 2, 3, 5, 3, 3, 3, 3, 3, 3, 8, 8, 8, 7, 5, 8, 4, 6, 11, 2, 2, 6, 7, 2, 9, 8, 5, 5, 3, 3, 5, 5, 7, 7, 6, 6, 10, 6, 8, 6, 8, 9, 7, 4, 4, 4, 4, 7, 6, 6, 7, 7, 10, 9, 8, 11, 8, 3, 3, 3, 3, 3, 4, 4, 2, 3, 3, 3, 3, 3, 7, 6, 2, 5, 6, 7, 6, 4, 8, 9, 11, 2, 2, 3, 3, 3, 3, 3, 3, 3, 2, 2, 5, 3, 3, 3, 3, 3, 9, 9, 6, 4, 8, 7, 7, 5, 9, 8, 6, 8, 7, 8, 5, 5, 5, 5, 5, 3, 3, 3, 16, 8, 7, 7, 7, 8, 7, 7, 7, 7, 9, 6, 9, 6, 10, 7, 7, 7, 6, 10, 8, 9, 11, 11, 8, 4, 4, 10, 8, 8, 6, 9, 6, 11, 8, 8, 8, 15, 7, 8, 9, 5, 3, 3, 3, 3, 3, 5, 11, 2, 2, 3, 8, 9, 10, 3, 2, 2, 2, 2, 2, 2, 3, 6, 4, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 2, 3, 3, 3, 3, 3, 3, 3, 11, 5, 3, 3, 3, 3, 3, 3, 3, 3, 6, 7, 4, 4, 2, 3, 3, 3, 3, 3, 3, 3, 3, 12, 7, 4, 12, 4, 6, 5, 4, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 11, 10, 6, 4, 6, 10, 8, 3, 3, 3, 3, 3, 3, 3, 3, 5, 4, 4, 4, 2, 2, 2, 2, 2, 2, 2, 2, 5, 3, 4, 4, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 10, 5, 5, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 7, 8, 8, 7, 13, 12, 10, 10, 8, 8, 7, 7, 9, 12, 11, 6, 6, 8, 8, 9, 7, 7, 7, 10, 15, 10, 4, 4, 4, 4, 4, 11, 8, 8, 9, 7, 9, 14, 14, 12, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 12, 5, 5, 5, 11, 10, 7, 9, 3, 8, 7, 3, 15, 13, 11, 4, 4, 2, 2, 2, 19, 7, 5, 5, 3, 3, 3, 3, 3, 3, 3, 5, 22, 18, 6, 14, 17, 4, 4, 19, 16, 18, 2, 3, 3, 2, 3, 2, 3, 3, 6, 4, 2, 3, 3, 2, 5, 3, 3, 3, 3, 3, 3, 3, 9, 9, 2, 3, 2, 2, 2, 3, 3, 3, 5, 7, 14, 7, 7, 12, 9, 13, 6, 11, 6, 10, 9, 7, 7, 8, 12, 12, 8, 8, 8, 10, 7, 7, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 5, 8, 10, 7, 8, 11, 8, 12, 9, 4, 7, 7, 9, 13, 2, 3, 3, 3, 3, 3, 3, 2, 3, 3, 3, 1, 2, 2, 3, 3, 3, 3, 3, 3, 5, 2, 2, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 8, 4, 4, 4, 3, 2, 3, 3, 3, 3, 5, 2, 2, 2, 2, 5, 5, 5, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 7, 7, 7, 7, 7, 8, 8, 8, 8, 8, 12, 9, 8, 8, 9, 8, 6, 17, 6, 6, 6, 8, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 4, 4, 8, 8, 9, 9, 9, 7, 7, 7, 7, 7, 7, 7, 9, 9, 9, 7, 8, 8, 8, 10, 7, 13, 10, 8, 9, 3, 3, 5, 13, 3, 3, 3, 3, 3, 7, 7, 6, 6, 10, 13, 11, 11, 8, 8, 9, 8, 9, 9, 10, 10, 10, 11, 10, 10, 13, 13, 16, 15, 11, 12, 9, 9, 10, 9, 11, 10, 9, 9, 14, 7, 8, 3, 10, 7, 7, 3, 2, 2, 2, 5, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 6, 7, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 11, 6, 7, 4, 6, 2, 2, 3, 3, 3, 1, 3, 3, 3, 3, 3, 3, 6, 4, 4, 2, 2, 2, 3, 3, 3, 3, 4, 4, 6, 6, 6, 6, 5, 4, 4, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 9, 11, 6, 10, 9, 12, 7, 7, 11, 14, 9, 7, 12, 3, 3, 7, 12, 11, 12, 7, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 9, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 11, 5, 5, 5, 5, 5, 5, 5, 5, 11, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 5, 5, 5, 5, 5, 5, 5, 3, 3, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 3, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 6, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 3, 10, 3, 3, 3, 11, 3, 5, 9, 11, 8, 12, 14, 9, 7, 8, 7, 7, 11, 11, 7, 7, 10, 9, 8, 10, 9, 7, 7, 7, 7, 7, 7, 8, 8, 7, 11, 8, 8, 8, 7, 7, 10, 8, 7, 13, 12, 7, 17, 10, 8, 8, 11, 7, 11, 11, 14, 7, 11, 7, 8, 6, 9, 20, 8, 7, 9, 16, 7, 10, 6, 11, 10, 8, 9, 7, 16, 11, 11, 9, 8, 9, 8, 8, 8, 11, 8, 15, 8, 8, 9, 7, 8, 8, 11, 10, 7, 5, 7, 10, 10, 15, 7, 7, 7, 8, 7, 8, 8, 10, 11, 10, 10, 10, 11, 11, 7, 8, 6, 8, 8, 8, 10, 6, 8, 6, 6, 7, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 16, 6, 15, 6, 7, 11, 11, 7, 9, 10, 11, 13, 10, 6, 16, 8, 10, 12, 11, 6, 6, 6, 6, 6, 6, 6, 10, 6, 10, 7, 7, 7, 7, 11, 7, 11, 6, 6, 6, 6, 6, 6, 17, 7, 7, 6, 6, 12, 22, 6, 6, 6, 6, 6, 8, 6, 6, 6, 6, 7, 6, 6, 5, 6, 6, 8, 11, 6, 9, 14, 11, 9, 11, 7, 7, 8, 6, 6, 6, 8, 10, 9, 6, 6, 6, 6, 9, 7, 6, 6, 6, 6, 6, 15, 6, 4, 4, 4, 6, 4, 17, 8, 11, 6, 6, 9, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 6, 6, 6, 6, 10, 6, 10, 6, 6, 6, 6, 12, 8, 6, 6, 6, 6, 6, 6, 6, 6, 6, 9, 6, 6, 6, 6, 18, 6, 6, 6, 8, 9, 10, 7, 8, 9, 10, 11, 7, 13, 6, 8, 8, 6, 6, 14, 7, 7, 7, 7, 10, 7, 14, 9, 6, 6, 9, 15, 9, 7, 14, 6, 11, 14, 13, 7, 12, 8, 7, 7, 7, 7, 7, 12, 7, 10, 9, 16, 6, 8, 6, 5, 17, 6, 8, 10, 4, 6, 4, 10, 15, 17, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 8, 4, 4, 11, 7, 4, 4, 7, 7, 7, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 19, 17, 6, 10, 11, 6, 6, 6, 6, 18, 6, 6, 11, 4, 4, 4, 5, 6, 6, 6, 9, 5, 6, 4, 6, 6, 4, 6, 6, 6, 6, 10, 6, 6, 4, 6, 6, 10, 6, 10, 6, 6, 6, 6, 11, 6, 6, 10, 6, 6, 8, 6, 6, 6, 8, 6, 11, 4, 11, 9, 10, 9, 11, 4, 8, 4, 11, 12, 7, 9, 8, 6, 7, 7, 8, 12, 12, 11, 13, 10, 11, 7, 7, 7, 9, 7, 11, 10, 7, 7, 7, 16, 11, 10, 11, 17, 9, 9, 8, 8, 7, 7, 7, 9, 7, 7, 7, 14, 7, 13, 9, 11, 10, 14, 10, 10, 12, 11, 10, 7, 10, 5, 14, 8, 8, 8, 9, 7, 8, 7, 7, 9, 8, 7, 8, 7, 7, 7, 7, 7, 7, 7, 11, 8, 10, 8, 7, 8, 14, 11, 8, 9, 9, 9, 8, 24, 10, 10, 12, 7, 7, 15, 11, 8, 8, 12, 11, 8, 9, 9, 7, 8, 9, 10, 11, 10, 11, 7, 12, 7, 7, 11, 9, 8, 14, 13, 12, 8, 11, 10, 8, 8, 7, 7, 14, 9, 10, 8, 9, 11, 7, 14, 8, 8, 13, 8, 8, 12, 7, 10, 14, 14, 11, 9, 10, 9, 9, 7, 7, 11, 11, 13, 9, 13, 5, 5, 5, 7, 9, 5, 11, 12, 14, 8, 7, 7, 11, 10, 9, 7, 8, 8, 7, 10, 11, 11, 5, 5, 7, 5, 5, 5, 7, 7, 15, 7, 7, 8, 7, 15, 12, 12, 10, 7, 8, 7, 11, 7, 7, 7, 23, 11, 8, 8, 11, 10, 7, 8, 11, 7, 19, 7, 7, 6, 9, 9, 9, 11, 3, 4, 7, 8, 6, 6, 4, 10, 8, 2, 2]);
    var edgeChild = /* @__PURE__ */ new Uint16Array([0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 12, 1, 1, 1, 1, 1, 17, 1, 1, 1, 12, 1, 12, 1, 12, 13, 1, 1, 1, 1, 12, 1, 12, 1, 1, 1, 1, 1, 14, 21, 1, 1, 1, 1, 1, 1, 1, 19, 12, 1, 1, 1, 1, 1, 1, 1, 20, 1, 1, 1, 16, 18, 1, 1, 15, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 22, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 1, 24, 25, 26, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 1, 1, 12, 12, 12, 12, 1, 32, 0, 0, 0, 1, 1, 1, 1, 35, 34, 1, 1, 1, 1, 1, 33, 1, 1, 1, 1, 37, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 38, 0, 0, 0, 0, 39, 40, 0, 0, 0, 41, 0, 12, 1, 1, 12, 1, 1, 1, 1, 44, 45, 45, 45, 44, 45, 44, 44, 46, 45, 44, 45, 44, 44, 44, 44, 44, 44, 46, 44, 44, 44, 44, 44, 44, 45, 47, 47, 45, 44, 44, 44, 44, 44, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 50, 52, 50, 50, 50, 52, 50, 51, 50, 53, 50, 51, 51, 50, 50, 50, 51, 53, 51, 53, 50, 51, 51, 12, 55, 55, 54, 56, 51, 53, 50, 50, 48, 49, 57, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 60, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 67, 1, 12, 1, 1, 66, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 78, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 76, 79, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 77, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 12, 1, 1, 1, 1, 89, 1, 91, 1, 1, 1, 1, 1, 1, 1, 1, 94, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 97, 97, 1, 1, 12, 1, 100, 1, 1, 1, 1, 1, 1, 1, 98, 1, 99, 1, 101, 1, 1, 1, 1, 1, 102, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 110, 111, 1, 1, 1, 1, 1, 1, 113, 113, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 121, 122, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 122, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 122, 1, 1, 1, 1, 1, 1, 1, 1, 1, 126, 123, 125, 120, 1, 124, 1, 1, 114, 1, 1, 1, 1, 117, 1, 127, 1, 1, 1, 1, 1, 119, 1, 108, 1, 109, 1, 12, 128, 106, 1, 112, 1, 1, 1, 1, 1, 107, 115, 1, 12, 12, 12, 118, 116, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 12, 12, 1, 1, 1, 1, 1, 12, 134, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 136, 1, 1, 1, 1, 1, 1, 1, 1, 137, 138, 12, 12, 135, 133, 45, 45, 140, 50, 50, 139, 142, 141, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 145, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 143, 0, 0, 0, 0, 1, 0, 144, 132, 1, 0, 1, 12, 12, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 148, 147, 20, 1, 1, 12, 12, 1, 20, 12, 12, 1, 1, 1, 1, 1, 134, 1, 1, 152, 1, 1, 1, 1, 153, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 1, 1, 136, 1, 1, 152, 1, 1, 1, 1, 153, 1, 1, 134, 1, 1, 1, 152, 1, 1, 1, 1, 153, 1, 1, 134, 1, 1, 1, 1, 1, 1, 1, 1, 134, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 160, 1, 1, 1, 152, 1, 1, 1, 1, 1, 153, 1, 1, 160, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 134, 1, 1, 1, 1, 152, 1, 1, 1, 1, 153, 1, 1, 1, 134, 1, 1, 152, 1, 1, 1, 1, 164, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 1, 167, 1, 1, 160, 1, 1, 1, 1, 1, 152, 1, 1, 1, 1, 1, 153, 1, 1, 160, 1, 1, 1, 1, 1, 152, 1, 1, 1, 1, 1, 153, 1, 154, 158, 158, 12, 1, 12, 166, 1, 1, 1, 1, 1, 158, 158, 158, 154, 1, 1, 1, 157, 158, 161, 165, 1, 1, 1, 1, 157, 157, 1, 1, 156, 154, 154, 157, 170, 156, 170, 1, 1, 168, 1, 156, 155, 157, 1, 1, 1, 1, 157, 1, 159, 1, 1, 1, 12, 1, 162, 1, 162, 1, 1, 1, 162, 161, 163, 169, 156, 154, 1, 1, 1, 1, 1, 1, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 172, 173, 172, 173, 172, 172, 172, 172, 174, 174, 172, 173, 172, 173, 172, 172, 12, 12, 12, 12, 12, 1, 12, 12, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 193, 1, 1, 1, 1, 12, 199, 200, 201, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 151, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 196, 1, 1, 1, 184, 1, 209, 1, 1, 1, 207, 1, 1, 204, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 190, 1, 1, 1, 186, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 182, 1, 1, 1, 1, 1, 1, 1, 191, 1, 1, 1, 1, 195, 1, 1, 1, 1, 171, 1, 1, 189, 1, 1, 1, 192, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 180, 1, 12, 1, 1, 12, 1, 1, 1, 1, 183, 1, 1, 1, 188, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 208, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 194, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 176, 12, 1, 1, 1, 178, 12, 1, 1, 1, 1, 1, 1, 1, 198, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 177, 1, 1, 1, 1, 1, 1, 203, 1, 1, 1, 181, 1, 1, 1, 187, 1, 12, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 191, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 175, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 185, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 205, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 206, 1, 1, 12, 1, 1, 1, 1, 179, 1, 1, 1, 185, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 197, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 202, 1, 1, 12, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 219, 0, 0, 0, 0, 0, 220, 0, 0, 0, 0, 0, 0, 1, 12, 1, 1, 1, 224, 1, 1, 1, 0, 225, 222, 223, 1, 1, 1, 1, 1, 1, 230, 1, 232, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 228, 1, 1, 1, 1, 1, 234, 1, 1, 12, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 233, 1, 1, 1, 12, 1, 1, 1, 1, 229, 1, 1, 1, 227, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 231, 1, 1, 1, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 240, 13, 1, 1, 1, 12, 12, 237, 238, 1, 1, 1, 1, 239, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 241, 1, 1, 12, 16, 1, 1, 1, 1, 1, 1, 242, 1, 1, 1, 12, 12, 1, 1, 1, 1, 1, 242, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 251, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 255, 255, 1, 0, 0, 0, 0, 0, 1, 12, 0, 0, 0, 0, 0, 0, 0, 0, 172, 260, 261, 1, 12, 1, 1, 1, 1, 12, 263, 1, 1, 262, 1, 1, 265, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 269, 270, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 12, 1, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 12, 0, 281, 0, 0, 282, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 60, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 1, 0, 306, 0, 0, 0, 0, 0, 0, 0, 0, 0, 308, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 324, 324, 325, 324, 0, 185, 1, 1, 13, 320, 1, 318, 0, 0, 0, 0, 0, 0, 0, 321, 1, 1, 326, 1, 204, 1, 1, 1, 1, 319, 1, 316, 1, 322, 1, 314, 1, 323, 1, 315, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 12, 317, 317, 1, 1, 1, 184, 1, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 12, 1, 1, 1, 1, 313, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 329, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 265, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 369, 369, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 361, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 1, 1, 0, 1, 337, 348, 1, 1, 336, 371, 1, 342, 1, 1, 334, 366, 1, 1, 352, 333, 338, 1, 1, 1, 345, 376, 354, 1, 1, 1, 1, 1, 1, 355, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 1, 0, 364, 368, 0, 0, 79, 1, 1, 0, 362, 339, 375, 340, 343, 350, 1, 365, 0, 1, 0, 79, 359, 357, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 378, 1, 1, 349, 1, 79, 1, 0, 1, 1, 1, 381, 1, 0, 0, 79, 356, 0, 1, 335, 1, 1, 1, 0, 1, 1, 358, 1, 0, 1, 1, 1, 0, 1, 383, 346, 1, 1, 0, 1, 0, 0, 374, 0, 1, 1, 1, 79, 367, 1, 1, 363, 360, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 341, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 373, 0, 79, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 0, 0, 1, 1, 377, 1, 1, 1, 0, 0, 380, 0, 0, 0, 1, 353, 1, 0, 79, 379, 1, 0, 0, 0, 0, 382, 1, 1, 0, 0, 1, 0, 1, 0, 351, 0, 347, 0, 1, 1, 1, 0, 1, 1, 0, 370, 344, 372, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 397, 397, 1, 1, 12, 12, 1, 397, 1, 1, 12, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 409, 1, 1, 0, 1, 1, 1, 1, 204, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 427, 427, 1, 1, 0, 0, 314, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 439, 1, 438, 1, 1, 1, 1, 1, 1, 1, 1, 442, 1, 12, 12, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 450, 1, 1, 1, 452, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 449, 1, 444, 1, 1, 1, 1, 432, 1, 1, 1, 1, 1, 1, 1, 1, 445, 12, 1, 1, 1, 1, 451, 1, 1, 1, 446, 441, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 314, 1, 430, 1, 1, 12, 448, 1, 1, 314, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 434, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 451, 1, 1, 1, 1, 314, 1, 447, 1, 1, 1, 436, 1, 1, 1, 1, 1, 437, 1, 453, 440, 1, 1, 1, 1, 1, 435, 1, 1, 1, 1, 1, 1, 1, 1, 1, 431, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 443, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 433, 1, 1, 1, 1, 1, 1, 1, 219, 454, 1, 1, 1, 1, 1, 12, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 0, 459, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 12, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 463, 0, 463, 463, 463, 463, 463, 463, 463, 0, 463, 463, 463, 463, 463, 1, 463, 463, 463, 0, 463, 463, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 468, 467, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 472, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 465, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 466, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 474, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 463, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 471, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 464, 0, 0, 475, 470, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 469, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 463, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 464, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 463, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 473, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 485, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 198, 198, 1, 489, 1, 1, 1, 488, 1, 1, 1, 1, 484, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 486, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 490, 1, 1, 487, 1, 1, 1, 1, 1, 1, 1, 1, 369, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 491, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 502, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 12, 1, 504, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 12, 12, 1, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 60, 1, 1, 12, 12, 12, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 523, 1, 1, 1, 1, 1, 1, 1, 524, 1, 1, 1, 1, 1, 1, 1, 522, 1, 1, 12, 1, 526, 238, 1, 1, 12, 12, 1, 1, 12, 1, 12, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 530, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 536, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 132, 1, 12, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 107, 1, 1, 12, 1, 1, 1, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 545, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 144, 1, 1, 1, 227, 1, 1, 12, 30, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 569, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 219, 1, 325, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 574, 1, 1, 1, 1, 0, 576, 0, 79, 0, 575, 0, 1, 1, 1, 0, 1, 1, 1, 1, 1, 1, 12, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 582, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 578, 578, 0, 581, 579, 578, 578, 578, 578, 578, 583, 578, 578, 587, 578, 578, 578, 578, 578, 578, 578, 578, 578, 578, 584, 581, 578, 578, 581, 578, 578, 578, 578, 578, 578, 578, 578, 578, 578, 578, 578, 578, 579, 578, 578, 578, 578, 578, 585, 578, 578, 578, 578, 578, 578, 0, 0, 0, 1, 586, 1, 1, 1, 1, 580, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 12, 591, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 12, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 12, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 12, 1, 1, 12, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 96, 65, 278, 304, 408, 532, 0, 4, 68, 235, 253, 280, 305, 331, 385, 410, 0, 496, 516, 533, 593, 9, 0, 61, 88, 395, 406, 426, 572, 0, 494, 515, 529, 608, 0, 30, 6, 0, 458, 497, 598, 557, 70, 0, 7, 283, 254, 386, 460, 413, 535, 79, 594, 0, 573, 307, 415, 462, 9, 105, 286, 503, 6, 30, 0, 309, 79, 388, 79, 480, 10, 6, 131, 247, 273, 0, 609, 506, 0, 560, 0, 64, 6, 6, 250, 95, 2, 429, 396, 407, 592, 0, 6, 0, 6, 284, 103, 6, 558, 498, 537, 0, 461, 387, 271, 285, 8, 71, 104, 595, 540, 389, 310, 298, 416, 146, 74, 288, 543, 507, 597, 561, 332, 327, 476, 6, 75, 149, 11, 0, 248, 519, 544, 562, 511, 548, 567, 607, 36, 6, 259, 293, 330, 302, 217, 30, 525, 550, 217, 42, 215, 264, 294, 303, 403, 420, 478, 272, 0, 73, 559, 0, 400, 414, 297, 79, 246, 79, 0, 577, 542, 501, 290, 418, 79, 390, 384, 0, 0, 0, 9, 552, 568, 216, 0, 421, 404, 528, 513, 570, 611, 85, 217, 43, 295, 393, 422, 566, 0, 508, 291, 274, 79, 214, 80, 28, 387, 30, 6, 391, 328, 301, 600, 588, 521, 547, 510, 0, 257, 81, 30, 402, 419, 0, 30, 423, 0, 218, 589, 514, 9, 405, 424, 217, 247, 86, 221, 590, 571, 554, 479, 425, 394, 249, 226, 87, 59, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 616, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 411, 0, 0, 0, 0, 0, 0, 0, 0, 82, 0, 129, 0, 0, 84, 546, 0, 0, 0, 0, 0, 0, 0, 27, 0, 549, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 411, 0, 0, 0, 0, 500, 0, 256, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 292, 0, 0, 0, 0, 0, 0, 0, 613, 0, 0, 0, 0, 0, 612, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 392, 0, 0, 0, 481, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 69, 0, 0, 0, 0, 0, 0, 492, 0, 0, 0, 0, 0, 0, 401, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 210, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 512, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 493, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 268, 279, 0, 0, 0, 0, 0, 527, 275, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 509, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 455, 0, 0, 0, 312, 0, 0, 0, 0, 0, 0, 252, 0, 0, 0, 0, 0, 0, 23, 0, 0, 0, 0, 565, 0, 0, 0, 0, 596, 518, 0, 0, 0, 0, 243, 0, 0, 0, 0, 0, 0, 0, 0, 0, 477, 0, 0, 0, 0, 0, 62, 0, 0, 0, 266, 58, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 245, 0, 0, 0, 0, 0, 277, 606, 0, 72, 0, 0, 0, 0, 0, 0, 0, 0, 0, 615, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 150, 0, 276, 0, 0, 0, 0, 0, 0, 564, 0, 0, 0, 0, 0, 0, 520, 0, 0, 0, 0, 0, 0, 0, 0, 0, 563, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 63, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 212, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 84, 0, 499, 0, 0, 0, 0, 0, 551, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 84, 83, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 483, 0, 482, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 258, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 456, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 287, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 534, 0, 0, 0, 0, 0, 0, 0, 0, 296, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 69, 236, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 84, 0, 602, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 244, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 605, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 517, 0, 0, 0, 84, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 495, 0, 610, 0, 0, 428, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 399, 0, 0, 0, 541, 0, 93, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 31, 0, 0, 0, 0, 0, 0, 29, 92, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 289, 0, 0, 0, 213, 0, 0, 0, 0, 0, 0, 555, 0, 0, 0, 0, 130, 0, 0, 0, 0, 0, 556, 0, 0, 0, 0, 0, 0, 0, 411, 417, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 311, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 299, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 531, 0, 0, 0, 412, 0, 0, 398, 0, 0, 0, 0, 0, 0, 599, 0, 0, 0, 538, 0, 0, 90, 0, 539, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 505, 457, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 267, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 411, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 604, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 603, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 614, 0, 0, 0, 0, 0, 553, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 300, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 601, 0, 0, 211, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 619, 619, 619, 619, 619, 619, 619, 618, 620]);
    var labelText = "orgmilcomschnetedugovdrrformsfeedbackofficialaccoorgmilschnetgovmagazinemediaunioncargopilotgroupcaarespressworksaerodromeworkinggroupair-traffic-controlaircraftaccident-preventioneducatormarketplaceambulanceinsurancecateringairportrepbodyenginesoftwaremodellingair-surveillanceconsultingchartertrainermaintenanceservicesdesignflightskydivingfreightassociationstudentgroundhandlingdgcafuelclubtaxicrewshowballooningexpresstraderbrokerauthoragentsairtrafficjournalistsafetyconsultantmicrolightaccident-investigationparachutingequipmentproductionfederationrecreationscientistnavigationengineertradingglidingleasingresearchpassenger-associationentertainmentparaglidinghangglidingaerobaticrotorcraftemergencycertificationgovernmentaeroclubexchangelogisticschampionshiphomebuiltcouncilconferencecontrolairlinecivilaviationjournalorgcomnetedugovcoorgcomnomnetobjofforgcomnetuwukiloappsframerorgmilcomnetedugovcoradioorgcomnetcommuneedogpbcoitgvorgedugov*spreviewfrontendrelayononstagingupid*mtls*privatelinktypedreamdeveloperbravemochawindsurfaivenmirenupsunwnextbegetngrokclerkwale2bwebcsbrunputerflutterflowspawnbaseshiptodaymagicpatternsnetlifyondigitaloceanrailwayhostedclaudehasurabotdashvercelgithubluyanigadgetreplitcloudflaretelebitedgecomputeevervaultexponyatnoopencrpplxzeaburwasmerframerzeropsconvexmedusajsspritesonherculeseasypanelstreamlitsnowflakemesserliloginlinehackclubnorthflankbase44corespeedadaptableleapcellngrok-freeclerkstagelovableon-fleek*us-west-3ap-south-2us-central-2us-central-1eu-central-1ap-south-1us-west-2us-east-2eu-north-1ap-north-1us-west-1us-east-1*rcloudintsegorgmilcomgobbetnetintedugovturmusicasenasamutualcoopip6uriurnin-addre164homeirisgovdixdaemoncloudnssthwien*inexexkunden4accogvormymyspreadshop4lima2ixortsinfofuturecmsfuturehosting12hpprivfuturemailinglima-cityfunkfeuer123webseitednshomemelmyspreadshopcloudletswasantqldvicactnswtascatholicwasaqldvictasvpsidwasantozqldorgcomvicasnactnetedugovnswtasconfhrsncomairflowlambda-urltransfer-webappairflowtransfer-webapptransfer-webapptransfer-webapp-fipstransfer-webappeu-west-3ap-south-2eu-south-2eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3eu-central-1mx-central-1me-central-1ca-central-1il-central-1ap-northeast-1ap-southeast-1me-south-1af-south-1eu-south-1ap-south-1ap-southeast-7us-west-2eu-west-2us-east-2eu-north-1ap-southeast-2ap-northeast-2ap-southeast-5us-gov-west-1us-gov-east-1ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1privatenotebookstudiolabelingnotebookstudionotebooknotebook-fipslabelingnotebookstudionotebook-fipsnotebookstudio-fipsnotebook-fipsnotebookstudionotebook-fipsnotebookstudioeu-west-3ap-south-2eu-south-2eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3eu-central-1me-central-1ca-central-1il-central-1ap-northeast-1ap-southeast-1me-south-1af-south-1eu-south-1ap-south-1us-west-2eu-west-2us-east-2eu-north-1ap-southeast-2ap-northeast-2experimentsus-gov-west-1us-gov-east-1ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1onrepostsagemakercopporgmilcompronetintedugovbiznameinfoshoprsorgmilcomnetedugovbrendlyresolvenzauscotvstoreorgcomnetedugovbizinfoidacaicoittvorgmilcomschnetedugovinfocloudezproxyacmymyspreadshopkuleuvenwebhostingtransurl123websitecloudnsinterhostsolutionsddns5476103298edgfacbmlonihkjutwvqpsryxzbarsycoororgcomedumyftpno-iporxcloud-ipfor-somemmafanfor-morewebhopselfipjozidyndnscloudnsdscloudfor-thefor-betteractivetrailcoeconorestooteorgcomeconeteduassurmoneyafricaarchitectesrestaurantloisirstourismavocatsinfoagrounivcoorgcomnetedugovtvdeportesaludtksatorgmilcomwebgobnetinteducienciaboliviarevistacooperativaempresanombreindustriamusicapatriamedicinademocraciapoliticapuebloindigenaplurinacionalarteblogwikiinfoagrotransportenoticiasprofesionalacademiaeconomiaecologiamovimientotecnologianaturalsimplesitecepesebamapadfmgalampbacscpirngorotomtrjspaprrprrsesmscepesebamapadfmgalampbacscpirngorotomtrjspaprrprrsesms*biaamfmtcmptvfeirasampajampanatalbelemananiradiog12medindfndbmdtrdthepoaggfjdfdefinfenflegsegongengcngorgzlgslglogppgmillelqslcimcomnomadmjabimbbibbsbabcrectecsjcetcpscpvhudieticriapipsiecnbiorioecogeoteoodoproatoartfstmatvetdetbetnetcntnotfotgrueduajuespappreptmpemparqsrvadvdevgovntrturagrjorfarjusmusdesvixxyzcozfozslzbhzmaringasantamariacampinagrandegoianiasorocabafloripasaobernardocuritibaboavistarecifeaparecidasaogoncasalvadorcuiabamorenamacapalondrinacontagemsocialfortalmaceioleilaoosascoriobranconiteroi9guacutcheblogflogvlogwikitaxicoopmanauspalmascaxiasjoinvillebaruericampinassantoandreribeiraoriopretoweorgcomnetedugovv0windsurfshiptodaycloudsitecoaccoorgnetgovofmilcomgovmediatechzacoorgcomnetedugsjgovmydnspenfnlabnbmbgcbcqconcontnuyksknsmyspreadshopno-ipawdevboxbarsyonidatemfuinabusavinstanceseceuguukussryzespawncsxcloud-ipmyphotosfantasyleaguetwmailcleverappsscrappingccwucloudnsftpaccessgame-serverccgovobjectsrmalpgcust*svcalp1aeappenginermalpgmyspreadshop4lima2ixsquare7cloudscale123websitefirenet12hpflowgotdnslinkyard-cloudcloudnslima-citydnskingobjectstorageedaccogoorusorgcomnetinteduaéroportxn--aroport-byaassogouvcomilgobgovcloudnses-1eu-west-1us-east-1euvipit1eurarubait1s3lbwebsites3websiteru-spbru-mskelasticcsrunstnukukcaukusnl-ams-1fr-par-1fr-par-2functionsnodess3ddlwhmrdbfnck8sifrs3-websitecockpitscblmgdbdtwhkafkpubprivs3ddlwhmrdbk8sifrs3-websitecockpitscblmgdbdtwhkafks3ddlrdbk8sifrs3-websitecockpitscblmgdbdtwhkafkk8sscalebookpl-wawfr-parnl-amsbaremetalsmartlabelinginstancesdechk2kuleuvenlaravelvoorloperurownoxazapscwhstgrvaporobservablehqelementorantagonistreclaimjoteluluencowaydiademjelasticmatlabmagentositetrendhostingaxarnetperspectajenv-arubajelejoteravendbemergenttrafficplexconvexkeliwebserveboltbegetcdnstaticson-rancherprimetelonstackitunison-servicesdnshomelinkyardbarsyjelecloudnscocomnetgovmycn-northwest-1cn-north-1s3s3-accesspoints3-websites3s3-accesspointrdsdualstacks3-deprecatedemrappui-prods3-websiteemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apis3s3-accesspoints3s3-accesspointrdsdualstackemrappui-prods3-websiteemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicn-northwest-1cn-north-1cn-northwest-1ebcomputeelbcn-north-1airflowcn-northwest-1cn-north-1oncn-northwest-1cn-north-1amazonawssagemakeramazonwebservicesdirectasgdsdhehahljlnmhbacscahqhshhihnlnynsnmofjbjzjxjtjhkcqtwgsjssxnxjxgxxzgz網絡网络公司orgmilcomnetedugovxn--55qx5dcanva-appsxn--io0a7iquickconnectcanvasitekhsjxn--od0algmyqnapcloudsrvrlessclustersrealtimestorageleadpagescarrdcrdorgmilcomnomnetedugovhidnssupabaserdpareplmypiumsoxmitotaplpagesfirewalledreplitowodevwebview-assetsvfswebview-assetss3s3-accesspointdualstackemrappui-prods3-websiteaws-cloud9emrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9eu-west-3ap-south-2eu-south-2eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3eu-central-1me-central-1ca-central-1il-central-1ap-northeast-1ap-southeast-1me-south-1af-south-1eu-south-1ap-south-1ap-southeast-7us-west-2eu-west-2us-east-2eu-north-1ap-southeast-2ap-northeast-2ap-southeast-5ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1s3s3-accesspointdualstackemrappui-prods3-websiteaws-cloud9emrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9s3s3-accesspointdualstackanalytics-gatewayemrappui-prods3-websiteaws-cloud9emrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9s3s3-accesspointdualstackemrappui-prods3-websiteemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apis3s3-accesspointdualstacks3-deprecateds3-websites3-object-lambdaexecute-apis3s3-accesspoints3-websites3-accesspoint-fipss3-fipss3s3-accesspointdualstackemrappui-prods3-websites3-accesspoint-fipsaws-cloud9s3-fipsemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9s3s3-accesspointdualstackemrappui-prods3-websites3-accesspoint-fipss3-fipsemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apis3s3-accesspointdualstacks3-deprecatedanalytics-gatewayemrappui-prods3-websiteaws-cloud9emrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9vfss3s3-accesspointdualstackemrappui-prods3-websiteaws-cloud9emrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9eu-west-3ap-south-2eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3eu-central-1mx-central-1me-central-1ca-central-1il-central-1ap-northeast-1us-northeast-1ap-southeast-1me-south-1af-south-1ap-south-1ap-southeast-7us-west-2eu-west-2ap-east-2us-east-2ap-southeast-2ap-northeast-2ap-southeast-5us-gov-west-1us-gov-east-1ap-southeast-6ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1mrapaccesspoints3s3-accesspointdualstacks3-deprecatedanalytics-gatewayemrappui-prods3-websites3-accesspoint-fipsaws-cloud9s3-fipsemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9s3s3-accesspointdualstacks3-deprecatedanalytics-gatewayemrappui-prods3-websites3-accesspoint-fipsaws-cloud9s3-fipsemrstudio-prods3-object-lambdaemrnotebooks-prodexecute-apicloud9s3eu-west-3ap-south-2eu-south-2computes3-ap-northeast-2elbrdss3-ap-east-1s3-sa-east-1s3-us-gov-west-1s3-eu-central-1s3-ca-central-1eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3s3-website-us-west-2s3-website-eu-west-1s3-external-1eu-central-1me-central-1ca-central-1il-central-1s3-us-west-1s3-eu-west-1s3-website-sa-east-1s3-website-ap-southeast-2ap-northeast-1ap-southeast-1s3-us-west-2s3-eu-west-2me-south-1af-south-1eu-south-1ap-south-1us-west-2eu-west-2us-east-2s3-website-ap-southeast-1s3-1s3-globals3-ap-northeast-3eu-north-1airflowap-southeast-2s3-us-gov-east-1s3-fips-us-gov-east-1s3-me-south-1s3-ap-south-1ap-northeast-2s3-website-us-west-1ap-southeast-5s3-eu-north-1s3-ap-southeast-1s3-website-us-gov-west-1compute-1s3-eu-west-3us-gov-west-1s3-website-ap-northeast-1us-gov-east-1s3-fips-us-gov-west-1s3-website-us-east-1s3-ap-southeast-2ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1s3-us-east-2s3-ap-northeast-1authauthauth-fipsauth-fipseu-west-3ap-south-2eu-south-2eu-central-2ap-southeast-3ap-southeast-4ap-northeast-3eu-central-1mx-central-1me-central-1ca-central-1il-central-1ap-northeast-1ap-southeast-1me-south-1af-south-1eu-south-1ap-south-1ap-southeast-7us-west-2eu-west-2us-east-2eu-north-1ap-southeast-2ap-northeast-2ap-southeast-5us-gov-west-1us-gov-east-1ca-west-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1rservicesbuilderstg-builderdev-builder*ociocpocsdemoinstanceeu-west-3eu-south-2ap-southeast-3ap-northeast-3eu-central-1me-central-1ca-central-1il-central-1ap-northeast-1ap-southeast-1me-south-1af-south-1eu-south-1ap-south-1ap-southeast-7us-west-2eu-west-2us-east-2eu-north-1ap-southeast-2ap-northeast-2ap-southeast-5us-gov-west-1us-gov-east-1us-west-1eu-west-1us-east-1ap-east-1sa-east-1previeweu-4us-4us-1eu-1us-2eu-2us-3eu-3appspaasrag-cloudrag-cloud-chjcloudjcloud-ver-jpcdemonodebalancermembersipeuxvsoncillaocelotonzayalilynxsphinxfentigercustomercaracalo365cloudstaticxendevapp001testcode-builder-stgplatformmediasiteprojedrydpagesjsu2u2-localx0desazacncoitrueu4uhkukgrbrushatenadiarymyspreadshopfrom-flfrom-wvwebspace-hosttheworkpchatenablogservesarcasmapplinzisakuratanwixsiteappchizigiizeis-into-carsdnsiskinkyadobeaemcloudis-a-therapistpgfogmyvncdojinis-an-actress1kappfldrvkozowqa2jpnmexprgmrfirewall-gatewaydynnscafjsfbsbxooguyxnbayfrom-gawoltlab-demois-a-anarchistwiardwebteaches-yogadattowebtb-hostinglive-websiteservegamegotpantheonfrom-nhsubsc-payfrom-ohvipsinaappfrom-cadyndns-officehomelinuxfrom-mahercules-appservebbsstreakusercontentfrom-okfrom-wyfastly-terrariumis-a-llamaqualyhqportalserveexchangeon-vaporvivenushopciscofreakgrayjayleaguesmetaaiusercontentfrom-iais-a-libertariansaves-the-whalestaveusercontentyolasiteoperaunitepoint2thisis-a-catererlinodeusercontentfrom-vagithubusercontentsells-for-lesshosteurcanva-appsplaystation-cloudddnsfreefrom-pafrom-prfrom-waddnskingoutsystemscloudhotelwithflightmydattois-a-nascarfanmydbserverminiserverdamnserverservehumouris-a-playerfrom-nvfrom-nmemergentagentgentappsamplifyappfrom-kyis-an-accountantnfshostserveircfrom-akpythonanywherestackhero-networkpostman-echolikescandydyndns-mailobservableusercontentserveftpfreeboxosfrom-utcdn77-storageamazonawsneat-urldyndns-serverlinodeis-a-teacherfrom-vtgleezemythic-beastsus1-pleniteu1-plenitla1-plenitpaywhirlservecounterstrikejdevcloudhealth-carereformis-into-animegoogleapisis-a-painterafricaisa-hockeynutatmetais-an-actora2hostedis-a-democratdatadetectest-le-patrondigitaloceanspacesis-a-designeris-a-hunterlinodeobjectstemp-dnsissmarterthanyoufrom-arsimplesiteevennodetownnews-stagingis-a-liberalgooglecodejelasticservemp3qualyhqpartnerdyndns-free1cooldnsest-a-la-masiondrayddnsdynuddnsfrom-orfrom-miis-a-bloggerfrom-himydobisscanvacodeis-an-engineerest-a-la-maisonupsunappdevinappswafflecellmyasustorwpenginepoweredfrom-ctservep2psame-appmyshopblocksthingdustdatalikes-piediscordsezis-with-thebanddev-myqnapcloudlpusercontentis-leetshopitsite3utilitiesis-a-personaltrainersinaappladeskis-a-cheflogoipselfipbase44-sandboxnospamproxyalibabacloudcsmesswithdnsauthgearappsiamallamawithgooglelutrausercontentmochausercontentframercanvasmytabitdyndns-homew-credentialless-staticblitzcpserverdiscordsaysis-a-nurseappspotatlassian-isolated-3premotewdfrom-mtwixstudiocode0emm180rmyactivedirectoryawsappsmytuleapdnsabrpolyspaceqbuserrenderbuiltwithdarkboutirgotdnsabrdnsdopaascanva-hosted-embedawsglobalacceleratorhomesecuritypcmyiphostditchyouripclever-clouddyndns-ipon-aptibleis-a-musiciansecuritytacticsappspaceusercontenthomeunixstrapiappsame-previewcf-ipfsmycloudnaselasticbeanstalkis-certifieddontexistkasserverik-serverdrive-platformatlassian-3pfirebaseappherokuappawsapprunnerbarsycenteris-a-cubicle-slaveservehttpmyshopifyis-a-guruquicksytessiiitesorsitesmagicpatternsappis-a-cpameteorappfrom-wiis-a-rockstarbumbleshrimpdattolocalreadthedocs-hostedfrom-rifamilydsdyndns-picsplesknsbplaceddnsaliasdynaliasdyndns-remotedoomdnsip-ddnsblogdnsis-a-doctorroutingthecloudamazoncognitobarsyonlinedsmynasddnsgurucloudflare-ipfsdeus-canvasfrom-idsmushcdnpagespeedmobilizerdyndns-at-homeunusualpersonhosted-by-previderis-a-republicandyn-o-saurstreamlitappworkisboringonthewificprapidqualifioappis-uberleetis-slickgetmyipwpdevcloudtypeformdyndns-at-workgentlentapismynascloudw-corp-staticblitzfrom-ingeekgalaxyservebeerfrom-mdonrenderspace-to-rentaivencloudappspacehostedwafaicloudcodespotblogspotatlassian-3p-us-gov-modfrom-ndfrom-msis-a-techieis-a-studentcustomer-ociis-a-photographerdurumisfrom-ksmassivegriddyndns-wikiis-an-entertaineris-a-hard-workermysecuritycamerafrom-mnrackmazedyndns-blogis-a-bulls-fanwritesthisblogfreemyipsimple-urlfrom-sdreservdauthgear-stagingest-mon-blogueuris-into-gamesrice-labsxtooldevicesakurawebis-an-anarchistoraclecloudappsdyndns-worksells-for-urhcloudfrom-dcfastvps-serverwpmucdnis-a-geekscrysecfrom-txis-into-cartoonsmodelscapetrycloudflarelocaltonetstreak-linkbalena-devicesfrom-njforgeblocksfreebox-oswebadorsitefrom-ncdoesntexisthobby-sitestreaklinkshomesecuritymacownprovidertuleap-partnersdattorelaywphostedmailalpha-myqnapcloudservequakeis-a-socialistservehalflifepivohostingdynuhostingquipelementsw-staticblitzdyndns-webfrom-deproject-studyaliases121is-not-certifiedhercules-devis-a-financialadvisorservepicsis-a-greenloseyouripfrom-ilwithyoutubemwcloudnonprodwiredbladehostingdnsdojofrom-tnpixolinomyqnapcloudis-an-artisthostedpiis-a-landscaperauiusercontentoaiusercontenton-forgeis-a-conservativedreamhostersnet-freaksapps-1and1is-goneencoreapifastly-edgefrom-nesalesforcefrom-scdeployagentoraclegovcloudappsfrom-alis-a-lawyercechirevultrobjectsstufftoreadisa-geekddnsgeeklovableprojecttry-snowplowfrom-moblogsyteis-a-bookkeepernogmyforumravendbmyboxdeelementoredsaacficogoorinforgcomgobnatneteduidstoreorgcomnetintedudevnomepublorgcomneteduathgovtestscalculatorspaynowinfoquizzesresearchedcloudnsfunnelsassessmentsjscaleforcetmacltdorgmilcompronetgovbizpresseklogesrsccloudcustomfltusrcloude4corealmgovmunicontentproxy9metacentrumdyndyndyndnsdynpagespages-researchitionoccustomercomymyspreadshopipv64diskussionsbereich4limacomrub2ixfirewall-gatewayddnssspdnsbarsykeymachinesquare7myhome-serverspeedpartnercommunity-proschuldockxenonconnectgünstigliefernbwcloud-os-instancedyndnssecmy-routerxn--gnstigliefern-wobin-butterl-o-g-i-nisteingeekin-dslin-berlinin-brbfuettertdasnetzleitungsenin-vpnlcube-serverdyn-ip24logoipdyn-berlinruhr-uni-bochum12hpgoipsrvdnsfruskygit-repossvn-reposinternet-dnsgünstigbestellenhome-webserverxn--gnstigbestellen-zvbbplacedheimdnscosidnswebspaceconfiglima-citydyndns1istmeinvirtualuserschulplattformmy-gatewayddnsseclebtimnetztest-iservmein-iservvirtual-userhome64iservschuletaifun-dnstraeumtgeradeschulserverdynamisches-dns123webseitednshomehs-heilbronndnsupdaterbssgraphicdwadpdwdaepeweaawapaafpfwfabwbpbacwcpcciwebuserapiobjectsidsiskospockkimodorikerbonesteamsparisjanewaypicardglobaltarpitreedpikekiraworfsulukirkarchertuckerhackercanarywesleystagingprereleaset3r2lpbravepanelngrokiservstglclcrmerpflypagesbarsyvivenushoplocalcertlocalplayerbearbloggatewaydeno-stagingis-not-ais-a-goodbotdashvercelmocha-sandboxplatter-appreplitgithubpreviewworkersinbrowserevervaultis-ahrsndenoxmitmodxmyaddrstorageapipayloadgrebedocruncontainersstgstagelclstageloginlineis-a-fullstackleapcellngrok-freeis-coolstoragewebharemediatechlibp2pdiscourseimaginecomyspreadshopstoreregbiz123hjemmesidefirmcoorgcomnetedugovsldorgmilcomwebgobartnetedugovtmorgpolcomsocartnetedugovassoagrondiscoodontk12medcuegyecpaabgengorgmilgalsaltulcomadmesmgobpubdocmonfindgnriouioproartlatvetnetfotedulojgovntrturibrbarxxxofficialbasechefprofmktgpsictechinfoarqtcontdentrrpppsiqgit-pagesritmedfieorgcomlibprieduaipgovriikmeactvsportorgmilcomscieunnetedugovnameinfopintouchtawktotawkmyspreadshoporgcomnomgobedu123miwebcomputeorgcomnetedugovbiznameinfocognito-idpeusc-de-east-1onjelasticnxaspdnsbarsydirectwpdeuxfleurstransurldogadoprvwcloudnsamazonwebservicesdnshomeuserpartycokoobinmkmfidemopaasdymyspreadshopalandkapsiikixn--hkkinen-5wacloudplatformdatacenterhäkkinen123kotisivuidacorgmilcompronetedugovbiznameinforadioorgcomneteduuserexperts-comptablestmmyspreadshopgretaprdcomnomynhccifbxoshuissier-justicenotairesaeroportfreeboxoson-webavocatassoportgouvkdnschirurgiens-dentistes-en-franceavouesfbx-os123sitewebveterinairechirurgiens-dentistespharmacienchambagrimedecinfreebox-osdediboxgoupilemszicpyicpvicppleysheezypagesedugovcnpyorgcomcybllcpvtnetedugovtnxonlineschooldaemond6atcopanelorgnetplybotdashstackitkaasorgmilcomnetedugovbizmodltdorgcomedugovcoorgcomneteduappwriteacorgcomnetedugovcloudtranslateusercontentorgcomnetedumobiassoorgcomnetedugovbarsysimplesitediscourseindorgmilcomgobneteduorgcomwebnetedugovguaminfonxhra教育敎育網絡网絡组織組織网络網络组织組织公司政府個人个人箇人ltdorgcomincneteduidvgovxn--uc0ay4axn--55qx5dxn--mk0axixn--io0a7ixn--uc0atvxn--zf0avxxn--lcvr32dxn--od0algxn--wcvs22dxn--gmqw5axn--od0aq3bxn--mxtq1mxn--ciqpnxn--tn0agxn--gmq050iorgmilcomgobneteduiservwp2tempurlmircloudfreesitewpmudevmyfastgadgetcloudaccessjelehalfboltfastvpsemergenteasypanelopencraftizcombrendlynamefromrtpersoadultmedorgpolrelcomproartnetedufirminfoassoshopcoopgouvtmcomediahotelforumvideosportorgsexagrargameslakaseroticaerotikatozsdereklamcasino2000filmsuliinfoboltshopprivnewsszexcityutazasjogaszkonyveloingatlaneacaicogoormyᬩᬮᬶmilwebschnetkopbizzonedesaponpesxn--9tfkymyspreadshopgovmytabittabitorderravpageaccok12idforgnetgovmuniltdplcaccotttvorgcomnetmeca6g5gpgamubacaicniocoukuptverdruscsdelhiindorgmilcomwebnicfingenpronetintedugovresbizbiharbarsyinternetbusinessschooltravelsupabasealumnigujaratfirminfoaeropostbankcoopindevscloudnsno-ipbarsybarrell-of-knowledgebarrel-of-knowledgensupdategroks-thisdnsupdatefor-ourknowsitalldvrcammittwalddynamic-dnsv-infowebhopselfipdyndnshere-for-moreilovecollegemayfirstforumzcloudnsmittwaldservertypo3servergroks-theeusekd1cdndyndnsidrawsainaueuapjpusstagemocksysdevicesclientcustreservdcustdevdisrecprodtestingcobeebyteutwenteboxfusebravepstmndedynngrokorgmilcomnomnetedugovqcxqzzbarsythingdustmo-siemensrb-hostingfh-muenstergitbookbluebitecloudbeesusercontentnodeartkiloappsforgerockdarklangresinstagingapigeebubbleb-datascryptedhypernodedappnodepantheonsitegitlabgithubkeeneticvirtualservercleverappshostyhostingon-rioedugitticketstelebitwixstudioon-k3sicp0icp12038jeleqotolairbubbleappsmyaddrstolosmyrdbxwebflowdrive-platformbeagleboardhasura-applolipopdefinimavaporcloudmusicianwebflowtestazurecontainerresindevicereadthedocsloginlineeditorxmoonscalesandcatsbasicserverwebthingsbrowsersafetymarkbeebyteappbitbucketidaccovistablogorgschnetgovxn--mgba3a4f16axn--mgba3a4fraarvanedgeايرانایرانjclaspeziapdudcefegelemeperetevebacanatavaparasabgagfgogrgpgalclblimfmrmcbmbvbfclcmcvcrcpcchlimifibicivipirisimncnbnanenrnpntnnolomobocoaogorosopotoptvtatctbtmtltotpusulunutpspapaqsvpvvvtvavvrtrsrprgrfrcrbrarorkrvstsssbscsmsispzczbzbozen-suedtirolmyspreadshopxn--bulsan-sdtirol-nsbxn--valledaoste-ebbtrentinoaltoadigetrentin-sued-tirolxn--forlcesena-c8axn--forl-cesena-fcbxn--bozen-sdtirol-2obtriestetrentinsuedtiroltrentino-s-tirollecceudineaostesienaparmaluccapaviagenoapaduaaostamonzaabruzzoternirietiturinmilanbozenlaziofermoleccocuneonuoropratola-speziavdataaligfvgpugmolcalcamlomumbsicpmnvenvaoedugovabrsarmaremrbastoslazibxosfirenzetrentinosüdtirolval-d-aostavalle-aostamessinacremonaravennatoscanatrentin-suedtirolbolognacalabriaurbinopesarofriuli-v-giuliaogliastraxn--valle-aoste-ebblaquilaandriatranibarlettasyncloudxn--valle-d-aoste-ehbaostavalleyvalled-aostatrentino-alto-adigevallee-d-aostexn--balsan-sdtirol-nsbpistoiasicilialucaniacataniaiserniaperugiabresciaveneziagorizialiguriaimperiabulsan-suedtirolbalsan-suedtirolbarlettatraniandriaxn--trentino-sdtirol-szbforlì-cesenatuscanyvallée-d-aostemantovavallée-aostecasertapiemontevalleaostaval-daostafriulivgiuliatrevisoforli-cesenavalléedaosteferrarapescaravald-aostatrentino-altoadigefriuli-vegiuliavallee-aostecarboniaiglesiastarantomediocampidanovalleedaostetrentinosud-tirolcampobassotrentinsüd-tiroltrentinosüd-tirolmonzabrianzatrentino-südtirolxn--trentino-sd-tirol-c3bpotenzacosenzavicenzaemiliaromagnavenicefrosinonemarchepordenonetrentinosued-tirolvaresemolisevalléeaostefriuli-veneziagiuliabasilicatalatinaanconasavonaveronamodenabiellabolzano-altoadigepugliafoggiaumbriatrentino-stirolgenovapadovamateranovararagusapiacenzatrentinostirolvalleeaostetempio-olbiasudsardegnatrentinsudtirolmassa-carrarafriuliveneziagiuliatrentinosuedtirolandria-barletta-tranitrapanixn--cesenaforl-i8amaceratacaltanissettaascoli-picenobrindisicarraramassacagliaririmininapolivibo-valentiachietibulsan-sudtirolbalsan-sudtiroltrentino-a-adigebulsanbalsaniglesiascarboniamilanotorinoteramodell-ogliastraarezzotrentinoalto-adigerovigotrentovenetoiglesias-carboniatrentino-sud-tirolaltoadigereggio-emiliareggio-calabriasardegnatranibarlettaandriapiedmontxn--sdtirol-n2amedio-campidanotrentino-süd-tirolfriuli-vgiuliafriuli-ve-giuliaromeennaromapisa32-b16-b64-blodiastibarineencomonaplesforlicesenailiadboxosalessandriasicilytrani-barletta-andriaxn--trentin-sdtirol-7vbpesarourbinotrentinsued-tirolcesena-forliforlìcesenaemilia-romagnamonzaebrianzaxn--trentinsdtirol-nsbtrentinos-tiroltrentinsüdtirolvalledaostaolbia-tempiocampidanomediovibovalentiasassarivalle-daostalombardysud-sardegnafriulivegiuliareggioemiliamonzaedellabrianzaalto-adigevercellitrentin-sudtiroltraniandriabarlettatrentino-sudtirolascolipicenobozen-südtirolfriulive-giuliaflorencexn--cesena-forl-mcbcarbonia-iglesiasaosta-valleycarrara-massadellogliastratrentinoa-adigexn--valleaoste-e7apesaro-urbinoxn--trentinosdtirol-7vbxn--trentin-sd-tirol-rzbxn--trentinsd-tirol-6vbtrani-andria-barlettatrentin-süd-tirolxn--trentinosd-tirol-rzbgrossetomonza-e-della-brianzasüdtirolreggiocalabriatrentinoaadigetrentin-südtirolverbano-cusio-ossolafriuliv-giuliaverbaniacampaniatrentino-aadigefriulivenezia-giuliasardiniaandriabarlettatranibarletta-trani-andriacatanzarooristanourbino-pesarocesena-forlìvalle-d-aostacampidano-medio123homepagesiracusatempioolbiasuedtirollombardiaavellinocesenaforlìtrentinofriuli-venezia-giuliabozen-sudtirolandria-trani-barlettabulsan-südtirolbalsan-südtirolmonza-brianzabolzanotrentino-sued-tirolbellunosalernolivornocrotonesondriodnshometrentinsud-tirolmassacarraratrentin-sud-tiroltrentino-suedtirolviterbobergamocesenaforliolbiatempiopalermobeneventoagrigentoofcoorgnetfmaitvphdengorgmilcomschnetedugovperagrikanieasukehandachitatokaiaisaikonanoharuamaobuhigashiuraowariasahiinuyamatobishimaiwakurashitarainazawatoyonegamagorimihamatoyotataharakariyayatomioguchikomakimiyoshinishiotokonamekiyosuchiryutoyohashiokazakiisshikikasugaikotakiratoeianjotogofusosetohazutsushimashinshirotakahamanisshinshikatsuhekinantoyokawaichinomiyatoyoakeodateogataakitaikawakyowahonjoogayurihonjonoshirokamiokakatagamimitanegojomeyokotekosakadaisenkazunonikahohonjyomoriyoshimisatohappoukamikoanihachirogatahigashinarusesembokufujisatokitaakitaitayanagiowanitakkomutsutsurutahirosakigonoheoirasetowadamisawanohejiaomorishingohiranairokunohehashikamitsugarushichinohehachinohenakadomarisannohekuroishisakaeisumiasahiotakiinzaiabikomatsudoyachiyomutsuzawakujukuriomigawakashiwatoganemihamanaritasakuranagaramobarahanamigawachoshishiroichoseikozakishisuikatorimidorichonankyonanfuttsuonjukufunabashinagareyamanodasosatakochuotohnoshourayasukimitsuyokaichibayotsukaidosodegauratateyamakamagayayokoshibahikariyachimatakatsuuratomisatokisarazukamogawaichikawanarashinoichinomiyashimofusaminamibososhirakoichiharaoamishirasatoikatahonaiainansaijoseiyoiyoozuuwajimaniihamanamikatamasakiuchikokihokutobetoonshikokuchuomatsuyamaimabarikamijimakumakogenyawatahamamatsunosabaeikedaobamasakaifukuiohionotsurugamihamawakasaminamiechizeneiheijikatsuyamatakahamaechizensoedaukihaomutaokawanishiogoribuzenonojosueumiokiotochikugosasagurisaigawamizumakishinyoshitomikurumekurateyamadakasuganakamamiyamanogatatakatahakataiizukakawaratagawakasuyaashiyainatsukimunakataminamitsuikishonaikurogifukuchikeisenhigashimiyakoshinguyukuhashiokagakiyamekogaongausuikahotohochuotoyotsumiyawakadazaifuhisayamatachiaraiyanagawanakagawahirokawachikujochikushinochikuhochikuzennamieotamaokumashowateneiiwakikoorinangoononishigoshimogoomotegomishimafukushimaasakawakagamiishishirakawaiitatefutabahiratayugawahanawakitakatakawamatakunimiyabukibandaihigashihironoyamatomiharuyamatsuriaizubangedatesomaaizuwakamatsuyanaizuaizumisatonishiaizuizumizakikitashiobarataishinkaneyamakoriyamainawashirotanagurafurudonosamegawasukagawaishikawatamakawaikedaogakitaruiginanenahashimahichisonakatsugawaibigawashirakawamizunamiminokamomitakekawauesekigaharatomikasakahogikitagatayamagatatajimianpachimotosuyaotsukakamigaharahidakanisekitokigujominogodoyorogifukasamatsutakayamawanouchihigashishirakawakasaharashimonitatsumagoichiyodakannakanrashowameiwakiryuotaoratomiokafujiokaitakuranaganoharahigashiagatsumatakasakishibukawaminakamikatashinatsukiyonokawabanumataannakaoizumimidorishintoisesakiuenoyoshiokakusatsutakayamanakanojonanmokutamamuratatebayashimaebashiotakekaitadaiwahongofuchukuietajimashobaramiharahatsukaichihigashihiroshimamiyoshikumanokurenakasakaseraseranishiasaminamifukuyamashinichionomichiosakikamijimajinsekikogentakeharaotobenanaeikedatohmaozoraobiraabirakyowaeniwataikibibaisharirebunerimohiroooketootarupippunishiokoppechitosefurubirahakodateshiranukakitahiroshimakushiroobihironanporoiwamizawaniikappukunneppufukushimanakasatsunaitoyourakuromatsunaiakabirakamisunagawashibechaurakawakamifuranonakatombetsuasahikawashimokawakayabeokoppebiratoriabashirisaromaatsumanumatahidakabifukamukawamikasahorokanaitoyotomisarufutsuhigashikawaishikarikitamiyoichiesashiiwanaitomariminamifuranoakkeshifuranotoyakoyakumootoineppushikaoishiraoinemuronayorohaboroashorobihororishirifujiutashinaihokutotakasuebetsuurausuassabukikonaishimamakinaiedatetoyabieinikiesanuryuoumuteshikagarikubetsuashibetsukimobetsuaibetsutobetsusobetsuembetsushimizuchippubetsurishirihokuryuhoronobeshintokutsubetsushibetsuhonbetsumombetsutsukigatakuriyamakoshimizushiriuchikutchanmurorannoboribetsukamishihorowassamushinshinotsukembuchiwakkanaikamoenaikiyosatotakinoueshikabesunagawafukagawanakagawatakikawakamikawahigashikagurahamatonbetsumatsumaemoseushirankoshishakotanimakanemashikeotofuketomakomaisandatambaitamiawajikasaiasagoshisoonoakoyashirotoyookaminamiawajiinagawafukusakitakasagokamigorikasugaharimayokawaashiyahimejiakashitaishiaogakisannantakinosumototakarazukanishinomiyashingugoshikinishiwakiyokatakaaioimikisayoyabukawanishiamagasakisasayamashinonsenkakogawaichikawakamikawatatsunotsukubaiwamaogawaasahisakaitokaioaraiitakobandodaigosuifuinaamikasumigaurakashimaomitamayachiyoshimodatetomobetoridehitachinakainashikisakuragawakasamayawaramoriyahitachiomiyanamegatayamagatahitachikamisuushikutakahagiibarakitonekoganakasowayukimihojosomitoryugasakishimotsumafujishirotsuchiurachikuseihitachiotashirosatotamatsukuriuchiharashikahakuinanaotsubatawajimakahokukawakitatsurugikaganominotosuzuuchinadakomatsuanamizunakanotohakusannonoichikanazawaiwateshiwafudaikawaimoriokaofunatohanamakikuzumakikitakamininohekunoheyamadayahabasumitaichinosekitanohatahiraizumirikuzentakatajobojiotsuchihironomiyakoiwaizumikarumaiichinohenodakujitonooshushizukuishifujisawamizusawakamaishikanegasakimannoutazukotohiraayagawazentsujihigashikagawauchinomikanonjisanukimarugamemitoyotakamatsutadotsunaoshimatonoshoakuneamamiizumihiokiyusuikinkoisasookouyamanakatanekagoshimakanoyaisenkawanabeminamitanemakurazakitarumizunishinoomotematsumotosatsumasendaioimatsudaayaseebinamiurazushinakaiodawaraiseharasagamiharahakoneaikawakaiseiatsugitsukuihadanoyamatoyamakitazamaoisochigasakininomiyayokosukakamakuraminamiashigarafujisawasamukawakiyokawahiratsukayugawaraokawaumajikochitsunootoyoakiinonishitosayasudahidakamiharasakawaniyodogawahigashitsunokagamigeiseisusakiotsukinaharisukumomurototosakamiochitoyotosashimizumotoyamanankokunakamurakitagawayusuharaogunichoyoukiasoutoozugyokutoamakusamifunetakamoriyamagaminamataminamiogunikikuchisumotoyamatonagasumashikiaraokumamotokamiamakusanishiharayatsushiroayabeseikasakyoideineujinakagyokameokakyotangokyotanabekyotambaminamiyamashiroyamashinatanabeyawatawazukaminaminantanmiyazuhigashiyamafukuchiyamakitamukokamojoyokizumaizuruujitawaraoyamazakinagaokakyokumiyamakawagoeinabeshimameiwaasahitaikiudonoisetsukisosakikuwanamihamamiyamasuzukatamakimisuginabarikumanokomonominamiisewataraitobakiwatakikihotadomatsusakayokkaichikameyamaureshinoishinomakishichikashukuohirataiwaosakizaohigashimatsushimashikamaiwanumashibataogawaraonagawakawasakiseminemarumoriminamisanrikukakudamuratawakuyatomiyanatoriwataritagajomisatotomekamirifushiroishimatsushimayamamotoshiogamafurukawahyugaebinotsunosaitoayakushimanobeokakitauramiyazakitakazakigokaseshiibamimatashintomikunitomikitakatakobayashikawaminamitakaharukijotakanabemiyakonojonishimeranichinankitagawakadogawamorotsukakisofukushimaminamimakisakaeobuseikedaogawamiasaokayaasahiotakiotarichinoinaomichikumakomaganechikuhokukaruizawayasuokaooshikaikusakaminamiaikitogakushimatsukawakawakamitateshinatakamorikitaaikishiojirimiyadahakubaiizunaiijimaiiyamamiyotasuzakayasakatoguraookuwanagawaminowahirayayamagataminamiminowafujimiomachisakakitakaginaganonakanosakuhokomoronagisoshinanomachiwadauedaiidaharasuwatomiachiaokianankisosakunozawaonsenagematsutakayamashimosuwamatsumotoyamanouchinakagawamochizukiazuminotatsunoobamaomuraseihiunzenosetofutsuikichijiwanagasakiisahayahasamisaikaikawatanasasebohiradokuchinotsugototogitsutsushimashimabarashinkamigotomatsuurayamazoekashibaikomakawaitenrioyodosangokoryoudaojiikarugayamatokoriyamatenkawakatsuragikurotakikawakamimiyakemitsuetakatorikamikitayamayamatotakadahegurishinjokanmakisakuraitawaramotogoseoudanarasoniandokawanishishimoichihigashiyoshinokashiharashimokitayamanosegawayoshinomintsivorytopazsakuragehirnsumomoaseinetopalmail-boxmokurenyoitamuikaojiyagosensanjoaganomyokoseiroagaomishibataniigatanagaokamurakamiuonumayuzawakariwatagamitainaitsunanminamiuonumatochioyahikojoetsuseiroukamosadoizumozakitokamachiitoigawasekikawakashiwazakitsubamemitsukekokonoesaikiusukibeppuusahimeshimakunisakihasamataketatsukumihitaoitahijikusuyufukujukamitsuebungoonobungotakadaibaraniimibizentsuyamaokayamakasaokahayashimayakagemaniwaakaiwamisakishinjotamanotakahashikibichuowakesojanagishookumenannishiawakurakurashikiasakuchisetouchikagaminosatoshotomigusukunakagusukuyaeseizenaurumaiheyaaguniogiminanjokinminamidaitokitanakagusukuyonaguniokinawaishigakikunigamiurasoekadenataramahiraraginozataketomishimojizamamitonakiitomanhigashimotobuyonabarugushikamionnanahanagohaebarukumejimakitadaitonakijinnishiharayomitanginowantokashikiishikawaikedasuitaminohizuminishisakaikananabenodaitoosakasayamayaokishiwadatadaokakaizukatondabayashichihayaakasakakumatorikadomasayamahigashiosakashijonawatehirakatataishimisakitajirihannansennankatanotoyonominatosettsuhigashiyodogawaibarakinosekitachuohigashisumiyoshifujiiderakashiwaraizumiotsutoyonakamatsubaramoriguchiizumisanoshimamototakatsukineyagawahabikinotakaishikawachinaganoyoshinogarikamiminearitaouchiimarihizenogikashimaariakekiyamafukudomikitagatakitahataomachigenkaikanzakinishiaritakyuragisagataratosutakushiroishikaratsuhamatamakouhokukawagoeyoshidasatteogoseirumaasakaurawaogawaniizaomiyayoriiotakishikihonjooganohannohanyuinasaitamaokegawaarakawayoshikawayokozehasudasayamahidakafukayachichibuiwatsukiryokamiyoshimikamiizumifujimiwarabiranzanmiyoshiminanoyashiosakadosugitomisatohigashichichibutodasokakukiyonokazoshiraokakasukabekounosukawajimatsurugashimamiyashirokitamotohatoyamamoroyamahatogayakumagayakawaguchinagatorokamisatomatsubushinamegawatokigawakamikawafujiminohigashimatsuyamakoshigayatokorozawas3isk01isk02ryuohkoseikonanaishorittotakashimamaibarahikonetorahimenishiazaikokagamokotoyasuotsukusatsunagahamamoriyamatoyosatotakatsukinotogawaomihachimanhigashiomiakagiunnanizumogotsuamayatsukakakinokimatsuehamadamasudahikawahikimiokuizumoyasugiyakumomisatotamayuohdahigashiizumookinoshimanishinoshimatsuwanoshimaneshimadafujiedayoshidashimodagotembaiwataatamikosaiyaizuitoizumishimahaibaramakinoharaomaezakikawanehonkannamisusonohigashiizufukuroinumazukawazufujiaraishizuokahamamatsushimizuizunokunimatsuzakimorimachiminamiizunishiizukikugawakakegawafujikawafujinomiyaujiietsugaoyamayaitaohiranikkoashikagakuroisokanumasakurashioyakarasuyamamotegiichikaikaminokawatochigihagamokanogisanobatonasumibunasushiobaranishikatautsunomiyaiwafunemashikoshimotsukeohtawaratakanezawaitanokomatsushimatokushimaichibaminamiaizumiwajikikainanmiyoshinarutomimamugiananmatsushigesanagochishishikuinakagawamachidachiyodakomaefussainagitaitochofufuchuomeotahigashiyamatotoshimaokutamaaogashimakodairaedogawaarakawahachiojishinagawatachikawashibuyasuginamihinodekiyosesumidaoshimanerimamitakahamuraadachinakanomizuhobunkyomegurominatokoganeihigashikurumekokubunjihigashimurayamamusashimurayamatamakitahinochuokotokatsushikakouzushimaogasawaraakishimakunitachishinjukusetagayamusashinohachijoitabashiakirunohinoharachizunanbukotouramisasawakasayonagokogehinoyazutottorinichinansakaiminatokawaharaoyabetairainamiasahinantoimizufuchutakaokakurobeyamadajohanatoyamatonaminyuzenfunahashinakaniikawanamerikawaunazukitogahimiuozufukumitsutateyamakamiichiiwadearidayuasainamitaijikatsuragiaridagawatanabemihamahidakakainankiminomisatoshingushirahamakamitondayurakozakoyagobokitayamawakayamakudoyamahashimotokushimotokozagawahirogawakinokawanachikatsuurarsuseroeoishidasagaeoguniasahinagaitendonanyoobanazawanishikawasakataohkuratozawamikawamamurogawayamagatafunagatatakahatashonaishinjokahokuiideyuzakawanishitsuruokakaminoyamayamanobeshiratakamurayamanakayamakaneyamahigashineyonezawasakegawamitouubeyuuabushimonosekitabuseoshimatoyotaiwakunihikarishunannagatohagihofukudamatsutokuyamashowadoshitsurunanbukoshukaiminami-alpsnirasakikosugeotsukioshinohokutominobuyamanashifuefukichuokofuichikawamisatoyamanakakonakamichitabayamanishikatsuranarusawafujikawahayakawafujiyoshidafujikawaguchikouenohara長野京都岐阜大阪三重群馬千葉滋賀佐賀奈良adednelgaccogogror秋田愛知高知埼玉沖縄栃木熊本岩手青森山梨新潟島根鳥取長崎香川宮城石川大分宮崎茨城山口兵庫山形徳島広島福島福岡岡山富山静岡愛媛福井東京xn--4it168dhatenadiaryxn--vgu402ckawaiishophatenablogcocottenamaste北海道penneehimeiwateversestabachibashigagonnagunmapermahaccaakitaosakauh-ohblushkochiaichifukuikuroncapooitigohyogotokyokyotopunyuthickcheap0t00g00j0mie2-ddaapyawjg0amfemsubxiiboomoobutchueekpgwrgrherskrboyrdyupperunderflierchipsmydnsheavyangryhippygirlyrulez神奈川鹿児島和歌山bambinaxn--nit225kokayamasaitamaxn--k7yn95exn--1lqs03nsapporoparasitelolipopmcxn--efvn9sniigatafukuokatokushimafukushimahiroshimakagoshimafakefurokinawaxn--8pvr4ucoolblogxn--0trq7p7nnkawasakinagasakimiyazakichilloutxn--8ltr62kxn--klty5xpeeweezombiecutegirlxn--rny31hxn--uuwu58axn--ntso0iqx3axn--djrs72d6uytoyamanikitanyantakagawamimozanagoyaboyfriendxn--2m4a15egreaterchowderegoismyamagatafashionstorexn--elqq16hxn--pssu33lsendaimiyagixn--rht27zpecoriaomorisaloonwatsonvivianxn--djty4knobushipigboatnaganopinokoxn--f6qx53asadistvelvetsecretxn--5js045dchicappayamanashiibarakidigickgirlfriendxn--1lqs71dmongolianxn--c3s14mxn--qqqt11mtochigixn--5rtq34kparallelo0o0mondkobesagabonadecaoitanarafoolkilldecimainhiholomosblokilociaoundopupugifutankcrapflopnooroopsmodsholyjeezstripperpepperbittershizuokaxn--rht3dkitakyushureadymadeicurusversusmatrixxn--rht61ehungryfloppygloomycrankyhandcraftedlittlestarxn--klt787dxn--kltx9awhitesnowsunnydaytottorilovepoptheshopbuyshopxn--5rtp49cxn--d5qv7z876cwebaccelxn--kbrq7oxn--4pvxsxn--1ctwolovesickkumamotocatfoodxn--tor131oyokohamawakayamatonkotsuxn--ehqz56nxn--uist22hxn--6btw5axn--kltp7dyamaguchifrenchkisspussycatxn--4it797kxn--uisz3gbabybluexn--zbx025dnetgamersxn--7t0a264ckanagawaxn--6orx2rishikawaxn--ntsq17ghalfmoonschoolbusjellybeanxn--mkru45iusercontentlolitapunkxn--32vp30hsakurastoragehokkaidoshimanecandypopbabymilksupersaleweblikeraindropbackdropwebsozaikikirarahateblodaynightmeneacsccogoormobiinfoaeusxxorgmilcomnetedugovorgcomnetedugovbizinfotmprdorgmilcomnomedugovassnotairespresseassocoopgouvveterinairemedecinpharmaciensorgnetedugovtraorgcomedurepgovmeneperekgacscaiiocogoitoresmshsseoulbusanulsandaeguc01milvkimmvchungnamjeonnamjeonbukeliv-dnsgyeonggijejueliv-cdnincheondaejeongangwongyeongbukgwangjuchungbukgyeongnameliv-apicoeduindorgcomembnetedugovorgmilcomnetedugovjcloudorgcomnetintedugovperbnrinfocooyorgcomnetedugovipfscanvamypepw3sstorachakeeneticjoinmcinbrowserdwebcyonnftstoragemyfritzaemewphlxachotelltdorgcomwebsocschngonetintedugrpgovassnomgacsccoorgnetedugovbizinfo123websiteidorgmilcomasnnetedugovconfidmedorgcomplcschnetedugovaccoorgnetgovpresstmassoirseproxaccosoundcasthoptocraftvp4c66orgnetedugovitsmcdirmyboxbarsyedgestacksynologylogintonohostwebhopdiskstationi234tcp4hoocgroknoipprivmydsddnsdnsforlohmustransipdscloudfilegear-sgbrasiliafilegearframerbarsybarsyonlinecoprdorgmilcomnomedugovinforgcomnetedugovnameacprorgcomartnetedugovpresseinfoassoinstgouvorgnycedugovbarsydscloudjuorgcomnetedugovminisiteaccoororgcomnetgovorgmilcompronetintedugovbizmuseumnameinfoaerocoopaccoorgcomnetintedugovbizcooporgcomgobneteduorgmilcomnetedugovbiznameaccoorgmilneteduadvgovcoorgcomnetaltgovforgotherhiskeeneticispmanagernomassoprod5476132eastasiacentraluswesteuropewestus2eastus2rucdnwest1-usfra1-desandboxjls-sto1jls-sto3jls-sto2aglobalabglobalsslmapprodfreetlsmaplon-1lon-2ny-1fr-1sg-1ny-2paassnwebpaashostingjelasticnordeste-idcsocuserpagescwebfileblobservicebuscoreatlricnjsjelasticwebsitestoragesezagbinruhuukjptsmyspreadshopmynetnameakamaiorigin-stagingfrom-coipv64dynv6cdn77serveblogadobeaemcloudhicamsprytdnsupno-ipownipde5ovhicpfirewall-gatewaysytesmypsxbarsyusgovcloudapimyamazemyradwebakamaihdsaveincloudfastlylbfrom-lasubsc-paysquare7in-the-bandblackbaudcdnhomelinuxoninfernoctfcloudservebbsdns-dynamiccloudfrontakamai-stagingipifonyham-radio-opsenseeringclickrisingcommunity-profrom-nylocalcertgrafana-devedgesuite-stagingcloudflareanycasteating-organicatlassian-devmydattofeste-iplocaltotorprojectknx-serveredgekeycloudflareglobalcloudyclustercasacamserveftpakamaized-stagingakamaiorigindns-cloudmyeffectboomlabotdashbuyshousestwmailhetemlazure-mobilein-dslthruhereredirectmedynuddnsbouncemesupabaseluyanicloudappakamaicloudfunctionsdebiannhlfanpgafanstatic-accessin-vpnmysynologymafeloappudohomeftptrafficmanagersiteleafseidatmemsetcloudflarecloudaccesskeyword-onazure-apiis-a-chefdoes-itgets-itwebhopselfiphomeipkicks-assedgesuitewindowsserver-ontunnelmolemydissentscrapper-sitecloudflarecnuni5srcfggffiobbzabcdenodynuopikddnsvpndnsakadnselastxkinghostvps-hostfastlyhomeunixazureedgeshopselectdontexistmyfritzcloudjiffyalwaysdatasells-itsquaresbroke-itazurefddattolocalat-band-campmeinforumfamilydsazurestaticappsdefinimabplaceddnsaliasdynaliasnow-dnsblogdnsroutingthecloudendofinternetdsmynasakamaiedgemymediapcadobeio-staticakamaiedge-stagingakamaihd-stagingddns-ipprivatizehealthinsurancelive-onkrellianschokokeksmassivegridmysecuritycamerarackmazeserveminecraftfrom-azis-a-geekakamaizedmoonscaleoffice-on-theusgovtrafficmanageradobeioruntimeedgekey-stagingreserve-onlinechannelsdvrdnsdojousgovcloudappcdn77-sslapps-1and1podzoneazurewebsitesdynathomescaleforceyandexcloudvusercontentisa-geekcdn-edgescoaemalcesappwriteazimuthtlonarvonoticeablestorecomwebrecnetperotherfirminfoartslgdloncogoiltdorgmilcolcomplcschgenngonetedugovbiznamefirmmobiacincoorgmilcomnomwebgobnetintedubizinfocomyspreadshopdemongovtransurl123websitehosting-clusterkhplaycistrongsnesosvalervålerxn--vler-qoaossandeheroysandeherøybøboheroyherøyxn--hery-iraxn--b-5gavalerbøboxn--b-5gasandesandexn--hery-iraxn--vler-qoavålerhåreålaahavaofsfvfhlolnlalrlhmfmtmahcostntbuåstrmreigersundmyspreadshopgálsáeidsvolltingvollgildeskalflorøvadsøvardøvanylvenxn--bhccavuotna-k7astrandaxn--kvnangen-k0axn--sknland-fxaxn--mosjen-eyarakkestadhyllestadnannestadvevelstadvaapstenordre-landsondre-landsøndre-landtjieltexn--vrggt-xqadsør-aurdalsor-aurdalheradstordmoldefordeførdeseljefedjeryggehemnexn--krehamn-dxasognegranesøgnebrynetjomevallebykletokkegiskedovretjømehobølvoldasaudatolgasømnaviknadønnasomnadonnatranafrananesnaraumasmolatrænafrænalesjasmølaørstaorstahitrafloraaukraloppafrøyarissasnasahalsagalsaromsaraisaráisafroyasnåsagronghobolfjelltydalårdalardalaskimharamkraanghkekråanghkesorumbarumhurumbærumsørummodumsálátbálátfrognbjugnvåganvagangulenskienløtenlotenstrynvefsnxn--merker-kuaskaunsveiobømlobomloskjåkvardoflorovadsosalatbalatsálatklæbuklabuselbubarduulvikskjakklepprisørxn--nttery-byaeflåeidflahofmilgolholsellomskifetvikdepvgsfhsaskerrisorhamarasnesåsnesrørosrorosxn--slat-5namasoynaroyvaroyluroydyroyaskoyradoyandoyrodoymeloyradøyandøyrødøymeløyaskøylurøydyrøymåsøyværøynærøyhoylandethøylandetdivtasvuodnalørenskoglorenskognesoddtangenxn--tjme-hraxn--smla-hraxn--stjrdal-s1aunjargalillehammerunjárgaxn--hamary-fyadavvenjargaxn--bearalvhki-y4a123hjemmesidegjerdrumxn--brnnysund-m8acxn--tnsberg-q1axn--mlatvuopmi-s4axn--snsa-roaxn--skierv-utaxn--brum-voatysfjordkvafjordeidfjordkvæfjordsongdalenmjondalenmjøndalenxn--gls-elackragerogáŋgaviikagangaviikasørreisasorreisasør-varangersor-varangerxn--risr-iraskiervaxn--frna-woaxn--trna-woakvinesdalleksvikleirvikrøyrvikroyrviksvelvikvenneslaevje-og-hornnessandnessjøenmarnardalvindafjordsandefjordenebakksnillfjordullensvangxn--trany-yuabrønnøysundnamsskoganaustevollxn--stjrdalshalsen-sqbnord-aurdalnord-frontrøgstadtrogstadgrimstadflakstadgjerstadxn--sandy-yuaxn--leagaviika-52bnore-og-uvdalvegarsheixn--rlingen-mxaxn--ggaviika-8ya47hvegårsheikarlsoykvitsoymasfjordenhamaroyinderoyosteroydavvenjárgasauheradguovdageaidnuxn--vre-eiker-k8abronnoysiellakkrødsheradkrodsheradkvinnheradbrønnøyxn--mtta-vrjjat-k7afxn--lrenskog-54akvitsøyvárggátkarlsøyosterøyinderøyhamarøybronnoysundxn--aurskog-hland-jnbbahccavuotnabáhccavuotnagiehtavuoatnastor-elvdalmidtre-gauldalxn--gildeskl-g0akarasjokevenassixn--bievt-0qaxn--yer-znalebesbynessebyxn--hbmer-xqamalselvmålselvxn--unjrga-rtamøre-og-romsdalmore-og-romsdalhareidmelandørlandorlandstrandålgårdsolundalgardafjordåfjorddielddanuorrikautokeinoxn--stre-toten-zcbskodjeaejriestangeliernebamblestokkefauskesnåasesnaasekongsvingerlangevagberlevagxn--flor-jrahattfjelldalostre-totenøstre-totenvestfoldxn--mely-iraálaheadjualaheadjunordreisaxn--troms-zuaxn--lgrd-poacporsangerflatangerstavangerleikangerbremangersamnangergieldakarasjohkaxn--rdy-0nabfrostautsirasnoasatromsaxn--sr-aurdal-l8aflekkefjordjølsterjolsteraremarkhedmarknååmesjevuemienaamesjevuemiexn--vard-jrarollagmeråkermerakerorskogørskogxn--bdddj-mrabdákŋoluoktaxn--osyro-wuaaknoluoktatrysilskjervøymandaljondalbindalrindalmeldalsuldalorkdalsigdalalvdallærdalhurdalsirdalverdallerdallardaloppdalåseralaseralhadselkragerødivttasvuotnaoverhallasteinkjerxn--hnefoss-q1askedsmokorsettromsøxn--dyry-iravestre-totenmuseumxn--sandnessjen-ogbrahkkeravjufylkesbiblbájddarbajddarxn--laheadju-7yarennesøyxn--koluokta-7ya57hxn--hgebostad-g3aleirfjordstorfjordbalsfjordbåtsfjordbatsfjordmuosátbievátloabátkárášjohkanøtterøyxn--mjndalen-64anordkappláhppilahppialstahaugsiljanverranrøykenroykenhaldenlyngenbergenhortenhønefosshonefosstroandinbeiarnvarggatosoyroosøyrotromsoidrettmuosatbievatruovatloabatvoagattynsetnessetxn--indery-fyaskánitskanitraholtråholtxn--ystre-slidre-ujbandebusarpsborgbearduxn--karlsy-fyahordalandjorpelandjørpelanddeatnuringsakersør-odalsor-odalxn--slt-elabringerikeaudnedalnittedalnissedalhemsedalslattumsurnadalxn--blt-elabelverumstjørdalnaustdalhjartdalgjøvikfyresdalhasviknarviklarvikgjovikmalvikgamviklenvikporsgrunnstjordalengerdaldrobakdrøbakxn--msy-ula0hvestvagoyxn--vgan-qoaxn--ryken-vuaxn--lten-graxn--stfold-9xaxn--hpmir-xqaxn--lury-iramálatvuopmimalatvuopmitysværkirkenesbirkenesmoskenesbáidárxn--fjord-lraxn--rdal-poabahcavuotnabáhcavuotnaxn--frde-gralindåsbearalvahkixn--hobl-iraráhkkerávjuxn--loabt-0qavågåáltábodøsundlundraderådeetnetimeholeauregrueoddavagavegaranatanaarnasolasulaaltalekafusavangbergkvamåmliamlibokntinnroangranosenoslobodorøstroststatåmotamotivguprivøyeroyerliermossvossxn--nvuotna-hwalusterlunnermarkerhábmerhabmerhvalerfjalerxn--rholt-mratysvarbaidarfitjargaularhápmirhapmirmelhusfosnesøksnesoksnestysneshemnesevenesflesbergeidsbergtonsbergtønsberglindasxn--sndre-land-0cbnamsosxn--srum-graøystre-slidreoystre-slidrevestre-slidretrondheimbalestrandxn--langevg-jxaaustrheimxn--skjk-soavagsoyaveroysandoykarmoyfinnoytranoyvestbytranbysykkylvenxn--hyanger-q1aspjelkavikandasuoloxn--fl-ziaxn--drbak-wuastathellexn--sr-varanger-ggbtelemarkxn--bhcavuotna-s4axn--porsgu-sta26fčáhcesuolocahcesuoloakrehamnåkrehamnsandøykarmøyfinnøytranøyvågsøyaverøynamdalseidxn--lesund-huabadaddjaxn--vegrshei-c0axn--btsfjord-9zagildeskålporsanguxn--trgstad-r1anávuotnanavuotnahammerfestxn--sgne-graxn--brnny-wuacibestadharstadnarviikaevenáššivestnesgjemnessandnesagdenesrennesoyxn--avery-yuaxn--tysvr-vrabearalváhkikongsbergspydebergrandabergxn--andy-iradavvesiidaxn--krdsherad-m8aporsáŋgufredrikstadbjerkreimringeburennebuaurskog-holandnotteroyxn--vgsy-qoa0jxn--rmskog-byaskierváivelandbyglandfrolandaurlandforsandxn--bjddar-ptamidsundålesundalesundfetsundfarsundovre-eikerøvre-eikerakershusxn--moreke-juasørfoldøstfoldostfoldsorfoldhøyangerhoyangerlevangerorkangertanangerxn--vestvgy-ixa6olillesandulsteinxn--rennesy-v1agranvinskjervoyxn--klbu-woalavagisxn--h-2faxn--ryrvik-byakafjordkåfjordseljordfolkebiblxn--gjvik-wuajevnakerxn--kfjord-iuabudejjuxn--kranghke-b0axn--davvenjrga-y4axn--rland-uuaxn--ldingen-q1axn--mlselv-iuaxn--rady-iraxn--linds-prabrumunddalxn--ygarden-p1amo-i-ranaeidskogrømskogromskoghjelmelandxn--finny-yuaxn--sr-odal-q1axn--skjervy-v1aballangenkvanangenkvænangengratangenxn--hmmrfeasta-s4acvossevangensuohkanxn--rde-ulaxn--mli-tlaxn--ksnes-uuanordlandskanlandskånlandsortlandfuoiskuxn--rros-graxn--hcesuolo-7ya35bxn--eveni-0qa01gagaivuotnagáivuotnaxn--seral-lradrammenmodalenmosjoenjan-mayentorskensteigengloppenxn--snes-poamatta-varjjatxn--sr-fron-q1aomasvuotnajessheimbådåddjåxn--krager-gyaxn--kvfjord-nxaxn--asky-iraxn--snase-nraxn--bidr-5nacholtålenxn--vads-jraxn--jlster-byamosjøenxn--rst-0nastavernxn--ostery-fyaxn--oppegrd-ixaxn--sknit-yqaxn--risa-5naoppegårdskiptvetrendalenholtalenxn--mot-tlaxn--lhppi-xqaxn--holtlen-hxaxn--srreisa-q1akopervikxn--muost-0qaxn--bmlo-grahokksundkvalsundegersundxn--karmy-yuaullensakerxn--hylandet-54axn--kvitsy-fyaxn--bod-2nalangevågberlevågkristiansandxn--rsta-frahornindalstjørdalshalsenstjordalshalsensandnessjoenhámmárfeastaxn--lrdal-srasør-fronsor-fronnord-odalkristiansundmátta-várjjatvestvågøynesoddennotoddenbuskerudøygardenoygardensalangenlavangenralingenrælingenlodingenlødingenleaŋgaviikalaakesvuemieleangaviikauenorgexn--srfold-byaaskvollxn--rskog-uuaxn--nry-yla5gxn--vry-yla5ghammarfeastaxn--rhkkervju-01afxn--givuotna-8yakommunekrokstadelvanedre-eikerhagebostadhægebostadxn--berlevg-jxakviteseidxn--s-1faxn--l-1faxn--nmesjevuemie-tcbafuosskomoårekemoarekexn--lt-liacxn--jrpeland-54asvalbardoppegardholmestrandtvedestrandsogndalsokndalarendalsunndalfolldalxn--krjohka-hwab49jlyngdaletnedalnorddalsaltdalgausdalskedsmovaksdalgjesdalstordalxn--frya-hraaarbortedrangedalxn--smna-graaurskog-hølandxn--vg-yiabtjeldsundhaugesundlindesnesxn--mre-og-romsdal-qqbxn--dnna-gradynmerseineshacknetenterprisecloudmineaccomaorimāoriorgmilcriiwigennetschoolhealthkiwigovtgeekxn--mori-qsacloudnsparliamentcomedorgcompronetedugovmuseumwebsitekinservicebarsywebsitebuildereerobookheimdnsleapcelleero-stagetechcrscsslorigingohomecdbedeeeiemesecabgngilnlalplchfisiincnnoroptatitmtltruauhulumkdkukskjplvtrgrfrkrhrusesismycynzcznetinteduassoososcloudstgbetaaezaeuhkusjshatenadiarycdn77hoptozaptois-a-knightmyftpno-ipjpnddnssdpdnsspdnsbarsysweetpepperis-a-bruinsfanis-very-sweetservegameis-a-soxfanhomelinuxcdn77-secureservebbsmisconfusedwebredirectblogsitefreedesktopcouchpotatofriestoolforgeaccesscamis-lostreadmyblogsmall-webfedorapeopleserveftpis-a-celticsfanmywirepotagertwmailin-dslsellsyourhomeread-booksfreeddnscable-modemis-savednflfanufcfanmlbfanstuff-4-saleendoftheinternetin-vpnmy-firewallhomeftpis-localis-a-chefboldlygoingnowherewebhopselfipkicks-assroxatunkcamdvrfedoraprojectgotdnsdvrdnsdyndnspubtlspimientahomeunixdontexistfedorainfracloudwmflabsfspagesbmoattachmentsteckidsfamilydsdnsaliasdynaliasnow-dnscloudnsdoomdnsduckdnsblogdnshomednsroutingthecloudendofinternetdsmynasip-dynamicpoivronhttpbinmyfirewallis-very-evilmysecuritycamerais-a-linux-userwmcloudis-a-geektuxfamilyis-a-candidatedoesntexistis-very-badhobby-sitegame-hostaltervistais-foundis-a-patsfandnsdojohepforgepodzonedynservcollegefanis-very-goodfrom-meis-very-niceisa-geeknerdpolacmedsldingorgcomnomgobabonetedupleskaemhlxmyboxrockyprvcydeuxfleurspdnscodebergheyflowstatichostorgmilcomnomgobneteduorgcomeduiorgmilcomngonetedugovcloudns1337ngrokacorggogfamcomwebgobnetedugokgopgkpgovgosbizpasaugumicsopozpapuwmwsrprusiskwpspkppspkmpspokeoiawsawifoumsdnskokwpmuppuppsppiwwiwoowuzswkzoschrzpisdnwzmiuwwitdpssewsseumigugimoirmpinbwinbwiihupporzgwgriwupowwskrwioswuozstarostwokonsulattmpccopruszkowmyspreadshopostrodakartuzyopolegminamediaustkazgorajgoraolawailawalomzawloclradombytomjaworznotargilubinkoninzagantorunkutnokepnonakloczestsopotsanokturekplockslasksklepzarowlukowmedaidgdaorgmilrelcomnomatmgsmartneteduelkgovwawsossexbiztgorysejnytychypomorzeboleslawiechomesklepsdscloudunicloudzakopanelegnicarawa-mazbydgoszczswidnikkrasnikwloclawekbielawamragowograjeworealestatebeskidykaszubymalopolskaprzeworskswiebodzinlecznadfirmaszkolawarmiagdyniamiastakazimierz-dolnymalborkswidnicadlugolekaostrolekapodlasieelblagtravelsimplesitezachpomormielecszczecinnieruchomosciwalbrzychlezajsklublinbedzinpoznanwielunmielnooleckostarachowicedkontopowiatwroclawrybniksuwalkileborkslupskgdanskostrowwlkptarnobrzegtourismwegrowkrakowglogowyou2pilanysamailwrocinfoagroautobeepshopprivlapypiszlodzcfolksecommerce-shopmazurypulawyskoczowrzeszowpomorskiezgierzkaliszolkuszlowiczostrowiecsosnowiecmazowszewodzislawbialowiezazgorzeleckatowicepabianicejelenia-gorawolominkarpaczsieradznowarudaczeladzkonskowolaskierniewiceswinoujscieturystykabieszczadycieszynketrzynolsztynbialystokbabia-goraprochowicewarszawastalowa-wolapolkowicegorlicegliwiceponiatowalimanowalubartowaugustowkobierzyceopocznognieznoszczytnokolobrzegshoparenapodhalebielskoklodzkostargardatwithplayitownnamecoorgnetedugovacorgcomproestnetedugovbiznameislaprofinforechtngrokmedaaaacacpaenglawjurbarbarsykeeneticavocatacctcloudnsorgcomsecplonetedugov123paginaweborgcomnetintedugovnomepublidkinbarsygovx443cloudnsorgmilcomnetedugovcooporgmilcomschnetedugovnamecomcannetlibassoaemclantmcontstoreorgcomnomrecwwwbarsyfirminfoshopartsstackitmyddnswebspacelima-cityacincooxorgedugovbarsybrendlyhbvpsvpsspectrumlandinghostingacppmordoviamcprecbgorgmilcomspbnetintedumsknovgovbirrasmcdirmytismircloudvladimirnalchikadygeyamarinepyatigorskmyjinobashkiriaeurodirvladikavkazna4ugroznykustanaikalmykiacldmaildagestaniranbuildcanvaliaravalwixdevelopmentappwritemigrationneedleverceldatabasestackitcodereplravendbonporterlovableaccoorgmilnetgovcoopmedorgcompubschnetedugovservicemecomygovorggovtvmedorgcomnetedugovinfoedgfacbmlonihkutwpsryxzbdtmacfhppmyspreadshopbrandpartiorgcomfhvpress123minsidaitcouldbeworlanbibkommunalforbundfhskiopsyskomvuxkomforbnaturbruksgymnloginlineorgcomnetedugovenscaledeuusentbotdaorgmilcomnetgovnowteleporthashbangplatformlovablebarsyshopwarebasehoplixbarsyonlinemsf5gitappgitpagecofigma-govcaffeinefigmacanvasoltstputerbarsysupportchatgptsquareomniweopensocialcpanelplaycodenotionnovecorewpsquaredpreviewjelecyonbyensrhtfastvpspieboxconvexjouwwebheyflowplatformshloginlinemadethissourcecraftclouderaorgorgcomartedugouvunivmeorgcomnetedugovsurveysstatichfheiyuxs4allprojectmyfastubervibehostapp-ionosdeployagentmecoorgcomschnetedugovbizcncostoreorgmilcomneteduembaixadaconsuladokiraranohoprincipesaotomeheliohobarsystorebaseshopwaresellfyabkhaziavologdamordoviapenzalenugsochinavoiexnetspbmsknovnorth-kazakhstanashgabadkareliaarmeniageorgiavladimirnalchikivanovobukharaadygeyakhakassiakalugakrasnodarjambylaktyubinsktroitskbryanskobninskkurganazerbaijanpokrovskbashkiriatselinogradvladikavkazmurmansktulatuvamangyshlaktashkentchimkentgroznykaragandatermezarkhangelskkustanaikalmykiabalashoveast-kazakhstankaracoldagestantogliattibarsyredorgcomgobedumirenknightpointaccoorgjelasticdiscoursecleverappsschacmiincogoornetonlineshopcogoorgmilcomwebnicnetintedugovbiznametestcoorgmilcomnomnetedugovorangecloudpersoindorgcomfinnatnetgovensmincomtourismintlinfox0611oyaorgmilcomnetedugovquickconnectvpnplusnettprequalifymeaddrmyaddrntdllwadlnctvavdrk12orgmilpolbeltelcomwebgennetedutskkepgovbbsbiznameinfocoorgmilcompronetedugovbiznameinfobetter-thanworse-thansakurafromdyndnson-the-webmymailerorgmilurlcomneteduidvgovmydnsgameclubebizmeneacsccogotvorhotelmilmobiinfovodteiflgplkmsmsbcckhincndnvncoztltmkckppzpdprvcvkvlvcrkrkscxuzchernovtsyrivneyaltaodesavolynrovnolutskltdinforgcomnetedugovbizvinnicazhitomirternopilpoltavakropyvnytskyizaporizhzhiasevastopolsebastopoluzhgoroduzhhorodkharkovkharkivvinnytsiakhmelnytskyizaporizhzhecrimeaodessazhytomyrnikolaevcherkassydonetskluganskluhanskkirovogradivano-frankivskchernivtsikrymkievkyivlvivsumyzakarpattiamykolaivcherkasychernigovkhersonchernihivdnipropetrovskdnepropetrovskkhmelnitskiyneacsccogoorusorgmilcomedugovmyspreadshopadimono-ipbarsybarsyonlinelayershiftnh-servretrosnubapicampaignservicelugaffinitylotteryweeklylotteryraffleentrygluglugsmeaccoindependent-inquestnimsitecopropymntltdorgplcschnetgovnhsbarsyindependent-commissionindependent-reviewpolicepublic-inquiryindependent-panelconnhospindependent-inquiryroyal-commissionoraclegovcloudappscck12libccphxcclibpvtparochchtrcck12libcceatonk12coglibtecgendstmusann-arborwashtenawcck12glghcck12sealibforksolympiabainbridge-islkeyporthoquiamyarrow-pointcentraliaport-townsendsequimport-ludlowrentonsilverdalebremertonredmondsheltonbellevueport-orchardport-angeleskingstonchehalisaberdeengig-harborseattlepoulsboidmdndsddemenegacalamaiavawapailalflnmdcncscohnhmihiviwiriinmntnmocoutvtctmtgunjokakwvnvprarorasmskstxwynykyazisadninsnngosrvis-bymircloudservernamepointtoenscaledland-4-salefreeddnsstuff-4-saleazure-apinoipcloudnsgolffanheliohostazurewebsitesgvorgmilcomgubneteducoorgcomnetd0egvorgmilcomnetedugovmydnsiacostoree12orgmilcomnomwebgobbibrectecnetintedugovraremprendefirminfoartseducok12orgcomnethidnsidacaiiosonlahanamhanoicamauhueorgcompronetintedugovbizbacninhtayninhhoabinhnamdinhtravinhhaiphongvinhlonghaiduongquangnamquangtrithuathienhuequangninhbacgianghaugiangquangbinhsoctrangbentrethanhphohochiminhdanangkontumhatinhkhanhhoathanhhoahealthgialailaocaiyenbaibackanngheanlonganphuyenphuthocanthodaklakdongnainameinfovinhphucdongthapkiengiangtiengiangquangngailaichaulangsonlamdongdaknonghagiangangiangcaobangbinhduongninhthuanbinhthuanbaclieuthaibinhninhbinhbinhdinhtuyenquanghungyenbaria-vungtauthainguyendienbienbinhphuocschbizputerimagine-proxyorgcomnetedugovcloud66advisormypetsdyndnsxn--8dbq2axn--4dbgdty6cxn--5dbhl8dxn--hebda8bxn--80auxn--d1atxn--c1avgxn--o1acxn--o1achxn--90azhxn--55qx5dxn--uc0atvxn--od0algxn--wcvs22dxn--gmqw5axn--mxtq1mxn--12c1fe0brxn--h3cuzk1dixn--12co0c3b4evaxn--12cfi8ixb8lxn--o3cyx2axn--m3ch0j3axn--j1adpxn--90amcxn--90a1afxn--h1ahnxn--j1ael8bxn--h1alizxn--c1avgxn--j1aefxn--80aaa0cvacxn--41acaffeineexeopentunnelbotdashtelebitorgtmaccoagricorgmilnomwebnicngonetaltedugovlawnisschoolgrondaraccoorgmilcomschnetedugovbizinfoprg1-zeropstritonstackitlimazeropsaccoorgmilgovяспборгкоммскбизмирсамаракрымсочиакодпроргобрупрצהלממשלישובאקדמיהองค์กรธุรกิจรัฐบาลศึกษาทหารเน็ต教育網絡組織公司政府個人닷넷한국澳门新闻澳門联通家電嘉里招聘通販닷컴삼성コムგეбгрфеюadcdbdgdidmdsdtdaebedeeegeiejekemenepereseveyegabacalamanauavapaqasazacfbfafgfnfpfwftfbgcgagggegkgngmgsgpgvgtgugilmlnlalclglplsltlhmimjmkmmmomambmcmdmfmgmzmpmsmtmgbbblbsbecccacnclcmcvctcscmhkhghchbhthphshlinikifigiaibicivisikninhnmncnbngnsnpnvntnjoionomobocoaofodorosotoptstttytatbtetgtithtmtltrusuvuaucueuguhulumunufjdjbjtjsjlkmkhkfkdkcktkukskpkgpmpnpkpjpgqaqmqiqsvtvcvbvmvlvrwpwtwzwbwcwawgwkwmwtrsrprgrfrercrbrarnrmrlrkrirhrwsusrssspsgsesbsaslsmsissxmxaxcxuypysylymykygybycyuztzsznzmzkzdzczbzazελευ世界台灣购物公益点看臺灣网络書籍在线网站手机机构大拿游戏信息台湾谷歌慈善商标香港中国餐厅网址中國商城食品微博政务移动集团公司八卦商店健康网店政府时尚佛山中信娱乐广东企业homedepotengineeringاماراتrepublicankuokgroupversicherungchannelcitadelxn--pgbs0dhxn--b4w605ferdstatebankwebsitexn--mgb9awbf亚马逊淡马锡alibabaxn--ngbc5azdxn--mgbbh1axn--45br5cyltoshibabuildworldcloudtradeguideplacespacedancemoviephoneprimesmilebiblestyleappleazurestoreskypegripexn--l1accdrivelottehorsehouseleasechasereisestadahondaomegaaetnaamicaninjanokiamediadeltavodkaedekaosakapizzaslingemailgmailtirolshelltmallfinallegaltotalhotelamfamforumrehabmusicciticricohcoachwatchboschearthfaithirishmiamiarchidubaiguccipraxiみんなストアセールcanonsalononionnikonepsonkoelngreensevencrownikanoradioaudioweiboglobopromogalloyahoociscorodeovideomangobingotokyovolvolottokyotophotosmartsportquesttrusthyattjetztadultcymrubaidutushuxn--kprw13dubankclickblackmerckgroupsharpcheapnowtvxn--h2brj9cקוםհայоргсрбмонкомбелмкдқазрусукрمصرقطرعربكومdadcfdmedwedredphdthdbidpidkrdmsdltdiceonewmeglemoerwecfageacbanbambaaaammakianraspacpaaxawtfbcgaegongingaigvigorgdogdhlmilrilonlaolloluoljllcalgalnflafltelsrlfrllplkimibmcamcombommomifmabbjcbscbwebcabnabtabmlbpubabcbbcnecincpncllcstcwtcpwcnyckfhbzhovhmoiskiobisbitcifyituipinvinwinxincbnbcnmanfangdnmenrenkpnmtnyunrunfununobiojioriohbogmofooboooooacoecoceongoproartistottnttbbtcateatlatvetpetbetnethktmitfitintjothotgotdotbotprueduicujnjyouinknhktdkappsapgapmapdnptopgopllpjmpzipvipripesqtrvdtvitvdevmovgovhivnrwlawsewnewbmwwownowhowdvrftrmtrsfrbarcartvscrseusawsupsubssbsadsddsldssasbmsmlsxxxboxfoxgmxtjxsextaxbuyflydiysoyjoyskypaydaygayxyzanzbizwebersenerpokerlameractortatarsolarລາວคอมไทยtourslocusnexuslexusgiftsbeatsboatspartspressglassswissकॉमनेटtiresgivescodeshomesgamestunesshoescardswalesloansvegastoolsdealsautosparisファッションworkssucksrocksxeroxforexfedexpartylillymoneystudyrugbytoraytoday中文网xn--unup4y天主教飞利浦新加坡enterprises我爱你嘉里大酒店christmasxn--fct429kholdingsxn--8y0a063axn--mgbx4cd0ablifestyleabogadoallstatenetbankكاثوليكxn--s9brj9cxn--gk3at1ebestbuycharityxn--55qx5dmicrosoftpropertybasketballhomegoodscorsicajewelrygallerygrocerysurgerycountrybrusselsverisignferreroxn--czr694bhdfcbankcommbanksoftbankپاكستانپاکستانnextdirectالسعوديهالعليانxn--h2brj9c8cxn--80adxhksshikshaxn--mgbai9azgqp6jcuisinellabarclayscatholicxn--kpry57dcompanyxn--xhq521bblackfridayxn--mgba3a3ejtsandvikxn--d1acj3bacademydownloadمليسياxn--j1amhxn--w4r85el8fhu5dnraipirangaathletaxn--fhbeixn--mgbqly7cvafrzuerichxn--c2br7gஇலங்கைcontractorsxn--io0a7igraphicsinsurancetemasekxn--xkc2al3hye2amotorcyclesphotographydirectoryplumbingxn--vhquvclothingtrainingcleaningwilliamhilllightingxn--mgba3a4f16ashoppingcateringeducationokinawapicturesventuresproductionsxn--9et52uwalmartഭാരതംsupportrealestatecapitalonexn--nqv7fs00emaauspostfloristdentistxn--qxamgodaddybradescobargainsmitsubishikerryhotelsxn--9dbq2axn--3pxu8kimmobilienxn--fjq720axn--mgbtx2bholidaymckinseymadridbusinessbuildershelsinkixn--4gbrimмоскваالسعودیةcoffeedegreelacaixapartnersalsaceofficeabbvievoyageorangegeorgeonlinechromemobilekindlegoogleoraclecircleschulesecureinsurexn--mgba7c0bbn0aestatexn--mgbc0a9azcgcruisehangoutxn--vuq861bxn--42c2d9arexrothfirestoneuniversityxn--nnx388alifeinsuranceextraspaceонлайнvermögensberatersoftwarexn--fiqs8sxn--mgbab2bdxn--w4rs40ltiendaभारतम्africatoyotaotsukasakuracameracreditcardnagoyaconsultingnetworkjunipertheatermonsterprogressivepioneerxn--55qw42gracingdatingvotingvikinglivinggivingxn--bck1b9a5dre4cbrotherweatherjoburgفلسطينlplfinancialxn--clchc0ea0b2g2a9gcdfutbolschoolsocialglobaldentalwoodsidechanelairtelmatteltravelrealtorwebcamstreamభారత్unicomalstomxn--nodexn--6frz82gmuseumfurniturexn--rvc1e0am3exn--mix891faccenturexn--11b4c3dismailineustardiscountquebeccomsecclinicservicesxn--y9a3aqxn--c1avgswatchchurchsearchالاردنmarketingcontacthealthmonashshoujisanofitaipeiamericanexpresssuzukiアマゾンクラウドポイントbhartiグーグルxn--mgberp4a5d4armemorialxn--1qqw23alondonmormoninstitutevisionbostonnortoncouponmaisonamazonvirginberlindesigndurbanolayannissananquanxihuanhitachikaufengardenreisenbayerntechnologydatsunxn--90a3aclatinocasinostudiophysioxn--ngbe9e0apharmacytattootaobaoaramcoexpertreportabbottdirectselectimamatfairwindspictettargetmarketintuittravelersinsurancecreditdupontryukyusuppliesxn--tckwebnpparibasschmidtmerckmsdyodobashirestaurantbridgestonecricketxn--fpcrj9c3dbostikbroadwayattorneylefrakemerckxn--fiq228c5hscareersfarmerswinnersflowersxn--wgbh1cguitarsxn--54b7fta0ccxn--p1acfmakeupgalluplandroverxn--kcrx77d1x4agoldpointbauhausxn--mgbayh7gpahiphopplaystationxn--mgba3a4fraxn--eckvdtc9dhyundaixn--gckr3f0fistanbulticketsmarketsflightschintaireviewsxn--3e0b707ewindowsxn--fiqz9sfinancialxn--fzys8d69uvgmابوظبيdiscoverreviewবাংলাxn--5su34j936bgsgmoscowobserverapartmentsдетиارامكوсайтeurovisionxn--i1b6b1a6a2exn--xkc2dl3a5ee0hتونسموقعبارتڀارتشبكةعمانبيتكعراقreadkredbondlandbandfundfoodprodgoldfordtubecafesafelifeggeeieeefreefagepagegugezonewinememenamegamesaleablebikenikelikecarecbreherefiresaveloveliveblueartedatesitevotecaseluxebofamodaltdaasdatiaayogasinavanashiaasiajavabbvatevavivadatazaraarpacasavisasncfprofmaifsurfgolfdvagsongbingpingwangkpmggoogblogpohlfailcooldellcalldeallidlsarlfilmteamroomfarmimdbarabclubhdfcicbchsbcgmbhrichtechfishdishcashminiernikddiaudiwikimobitaxicitikiwidesiqponskinloanakdnwienopenporncerntownimmolimoolloinfonicofidolegosaxozeroaerovivoautovotomotofastbestresthostpostnextlgbtchatseatgiftmeetdietreitmintrentgentspotscotguruitausohumenucyoubanklinkpinkdclktalksilkbookseekworkrsvpaarpjeepshopcoophelpcamppccwshowbeerstarruhrflirweirhaircarsparsjprshausplusnewstipstoysjobskidsfanspicsdocsxboxamexsexynavycitysonyarmyallybabyplaydeliverybuzzgbizlamborghiniphilipsලංකාಭಾರತfitnessexpresslanxesspfizercenterwalterlawyersoccercareerkosherbrokerlockerdealerdoctorauthorxn--mgbqly7c0a67fbcvermögensberatungjaguarxn--pssy2uxn--hxt814eflickrrepairrogersairbusxn--mgbai9a5eva00beventsyachtsxn--t60b56aভাৰতভারতभारतभारोतviajeshermeshughesxn--j1aefसंगठनvillasଭାରତclaimshotelsભારતzapposphotosjuegoscondostatamotorsgratistennisਭਾਰਤtkmaxxtjmaxxschaeffleryandexxn--80aswgrealtysafetybeautyluxuryxn--3ds443gsupplyfamilyxn--o3cw4hhockeysydneyxn--90aenissayalipayenergycomputeragencyxn--rovu88b電訊盈科xn--gecrj9cstatefarmaccountantaquarelleolayangroup香格里拉xn--p1ai组织机构xn--1ck2e1bxn--mgbt3dhdschwarzموريتانياabudhabinowruzkomatsufujitsuhospitalxn--80asehdbxn--mgbtf8flxn--j6w193gxn--yfro4i67oprudentialxn--flw351ecruisescoursesrecipesxn--e1a4cferrarixn--ses554gxn--wgbl6awatchesstaplessinglesxn--mgbcpq6gpa1axn--otu796dpropertiescreditunionxn--mgbah1a3hjkrdstockholmhisamitsuالسعوديةstcgroupdomainsoriginscouponsbloombergclubmedfroganslimitedxn--80aqecdr1aexposedinternationalequipmentbarclaycardxn--q7ce6axn--mgbi4ecexpprotectionassociatesconstructionxn--cck2b3bxn--45q11candroidfoundationישראלxn--mgbca7dzdocliniqueboutiqueengineerxn--qxa6asystemsfirmdalefashionauctionxn--nqv7finfinitirentalsreliancetradingweddingfishinghostinggentingbookingcookingxn--3hcrj9cgraingerxn--czrs0tdemocratsamsungyokohamaxn--h2breg3evexn--nyqy26alundbeckmelbournevacationssolutionsfrontierxn--vermgensberatung-pwbmanagementxn--cg4bkixn--mgb2ddeslincolnhamburgsandvikcoromantblockbusterairforcebarefootxn--4dbrk0ceinvestmentsfeedbackcommunityxn--ngbrxالبحرينdiamondsamsterdamhealthcareredumbrellaxn--mxtq1mxn--2scrj9cagakhanxn--mgbpl2fhкатоликcaravanசிங்கப்பூர்richardlimortgageamericanfamilyxn--fzc2c9e2cscholarshipssaarlandxn--imr513nvlaanderensamsclubgoodyearkitchenஇந்தியாweatherchannelallfinanzxn--kput3iالسعودیۃxn--90aisxn--efvy88hالجزائرxn--mgbaam7a8hexchangejpmorganxn--tiq49xqyjfidelitysecurityxn--mk1bu44cwanggouxn--fiq64bxn--6qq986b3xlxn--mgbbh1a71exn--80ao21amarshallsxn--5tzm5gtravelerspanasoniclatrobeyoutubeaccountantsxn--rhqv96gxn--cckwcxetdanalyticsxn--ygbi2ammxبازاربھارتسوريةorganicfreseniusسورياxn--9krt00axn--qcka1pmcxn--jlq480n2rgdeloittesciencefinancexn--jvr189mxn--30rr7yhomesensehotmailbaseballfootballleclercboehringerxn--q9jyb4cxn--mix082fاليمنهمراهpolitieسودانايرانایرانnetflixyamaxunxn--lgbbat1ad8jcollegestoragecapetowncolognekerrypropertiesxn--mgbgu82axn--ogbpf8flxn--czru2dwhoswhociprianilasallexn--g2xx48cforsalebanamexaudiblexn--vermgensberater-ctbxn--zfr164bericssonvanguardxn--45brj9cindustriestheatremarriottxn--3bst00mcomparexn--mgberp4a5d4a87gcapitaldigitalالمغربbarcelonashangrilaxn--d1alfcalvinkleinwwwcitysapporokawasakinagoyasendaikobekitakyushuyokohamackjp";
    var rulesRoot = 617;
    var exceptionsRoot = 621;
    var numberOfNodes = nodeFlags.length;
    var numberOfEdges = edgeLength.length;
    var edgeOffset = new Uint32Array(numberOfEdges);
    var edgeHash = new Uint32Array(numberOfEdges);
    var wildcardEdge = new Int32Array(numberOfNodes).fill(-1);
    for (let node = 0, offset = 0; node < numberOfNodes; node += 1) {
      for (let edge = edgeStart[node]; edge < edgeStart[node + 1]; edge += 1) {
        edgeOffset[edge] = offset;
        const end = offset + edgeLength[edge];
        let hash = 5381;
        for (let i = end - 1; i >= offset; i -= 1) {
          hash = hash * 33 ^ labelText.charCodeAt(i);
        }
        edgeHash[edge] = hash >>> 0;
        if (edgeLength[edge] === 1 && labelText.charCodeAt(offset) === 42) {
          wildcardEdge[node] = edge;
        }
        offset = end;
      }
    }
    var matchNode = -1;
    var matchStart = 0;
    var matchEnd = 0;
    function labelEquals(edge, hostname, start, length) {
      if (edgeLength[edge] !== length) {
        return false;
      }
      const offset = edgeOffset[edge];
      for (let i = 0; i < length; i += 1) {
        if (labelText.charCodeAt(offset + i) !== hostname.charCodeAt(start + i)) {
          return false;
        }
      }
      return true;
    }
    function findEdge(node, hash, hostname, start, length) {
      let lo = edgeStart[node];
      let hi = edgeStart[node + 1];
      while (lo < hi) {
        const mid = lo + hi >>> 1;
        const value = edgeHash[mid];
        if (value < hash) {
          lo = mid + 1;
        } else if (value > hash) {
          hi = mid;
        } else {
          for (let e = mid; e >= lo && edgeHash[e] === hash; e -= 1) {
            if (labelEquals(e, hostname, start, length))
              return e;
          }
          for (let e = mid + 1; e < hi && edgeHash[e] === hash; e += 1) {
            if (labelEquals(e, hostname, start, length))
              return e;
          }
          return -1;
        }
      }
      return -1;
    }
    function walk(hostname, root, allowedMask) {
      let node = root;
      let end = hostname.length;
      let hash = 5381;
      matchNode = -1;
      for (let i = hostname.length - 1; i >= 0; i -= 1) {
        const code = hostname.charCodeAt(i);
        if (code === 46) {
          const start = i + 1;
          let edge2 = findEdge(node, hash >>> 0, hostname, start, end - start);
          if (edge2 === -1) {
            edge2 = wildcardEdge[node];
          }
          if (edge2 === -1) {
            return matchNode !== -1;
          }
          node = edgeChild[edge2];
          if ((nodeFlags[node] & allowedMask) !== 0) {
            matchNode = node;
            matchStart = start;
            matchEnd = end;
          }
          end = i;
          hash = 5381;
        } else {
          hash = hash * 33 ^ code;
        }
      }
      let edge = findEdge(node, hash >>> 0, hostname, 0, end);
      if (edge === -1) {
        edge = wildcardEdge[node];
      }
      if (edge !== -1) {
        node = edgeChild[edge];
        if ((nodeFlags[node] & allowedMask) !== 0) {
          matchNode = node;
          matchStart = 0;
          matchEnd = end;
        }
      }
      return matchNode !== -1;
    }
    function suffixLookup(hostname, options, out) {
      if (fastPathLookup(hostname, options, out)) {
        return;
      }
      const allowedMask = (options.allowPrivateDomains ? 2 : 0) | (options.allowIcannDomains ? 1 : 0);
      if (walk(hostname, exceptionsRoot, allowedMask)) {
        out.isIcann = (nodeFlags[matchNode] & 1) !== 0;
        out.isPrivate = (nodeFlags[matchNode] & 2) !== 0;
        out.publicSuffix = hostname.slice(matchEnd + 1);
        return;
      }
      if (walk(hostname, rulesRoot, allowedMask)) {
        out.isIcann = (nodeFlags[matchNode] & 1) !== 0;
        out.isPrivate = (nodeFlags[matchNode] & 2) !== 0;
        out.publicSuffix = hostname.slice(matchStart);
        return;
      }
      out.isIcann = false;
      out.isPrivate = false;
      const lastDot = hostname.lastIndexOf(".");
      out.publicSuffix = lastDot === -1 ? hostname : hostname.slice(lastDot + 1);
    }
    var RESULT = getEmptyResult();
    function parse2(url, options) {
      return parseImpl(url, 5, suffixLookup, options, getEmptyResult());
    }
    function getHostname(url, options) {
      resetResult(RESULT);
      return parseImpl(url, 0, suffixLookup, options, RESULT).hostname;
    }
    function getPublicSuffix(url, options) {
      resetResult(RESULT);
      return parseImpl(url, 2, suffixLookup, options, RESULT).publicSuffix;
    }
    function getDomain2(url, options) {
      resetResult(RESULT);
      return parseImpl(url, 3, suffixLookup, options, RESULT).domain;
    }
    function getFullDomain(url, options) {
      resetResult(RESULT);
      const result = parseImpl(url, 3, suffixLookup, options, RESULT);
      return result.domain === null ? null : result.hostname;
    }
    function getSubdomain(url, options) {
      resetResult(RESULT);
      return parseImpl(url, 4, suffixLookup, options, RESULT).subdomain;
    }
    function getDomainWithoutSuffix(url, options) {
      resetResult(RESULT);
      return parseImpl(url, 5, suffixLookup, options, RESULT).domainWithoutSuffix;
    }
    exports2.getDomain = getDomain2;
    exports2.getDomainWithoutSuffix = getDomainWithoutSuffix;
    exports2.getFullDomain = getFullDomain;
    exports2.getHostname = getHostname;
    exports2.getPublicSuffix = getPublicSuffix;
    exports2.getSubdomain = getSubdomain;
    exports2.parse = parse2;
  }
});

// main/index.ts
var index_exports = {};
__export(index_exports, {
  createBrowserFeatures: () => createBrowserFeatures,
  initializeBrowserProcessUserAgent: () => initializeBrowserProcessUserAgent
});
module.exports = __toCommonJS(index_exports);
var import_node_path9 = require("node:path");
var import_electron15 = require("electron");

// main/browser/browser-guest-host.ts
var host = null;
function setBrowserGuestHost(next) {
  host = next;
}
function getBrowserGuestHost() {
  if (!host) {
    throw new Error("browser guest host is not configured");
  }
  return host;
}

// main/browser/certificate-trust/browser-certificate-trust-controller.ts
var import_node_crypto2 = require("node:crypto");

// shared/browser/navigation/browser-url.ts
function normalizeCertificateHostname(hostname) {
  const lower = hostname.trim().toLowerCase();
  const unbracketed = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return unbracketed.endsWith(".") ? unbracketed.slice(0, -1) : unbracketed;
}
function isValidDnsName(name) {
  if (name.length === 0 || name.length > 253) {
    return false;
  }
  return name.split(".").every(
    (label) => label.length > 0 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}
function isCanonicalIpv4Loopback(host2) {
  const octets = host2.split(".");
  if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet))) {
    return false;
  }
  const values = octets.map(Number);
  return values[0] === 127 && values.every(
    (value, index) => value >= 0 && value <= 255 && octets[index] === String(value)
  );
}
function isEligibleLocalCertificateHost(hostname) {
  const normalized = normalizeCertificateHostname(hostname);
  if (normalized === "::1" || isCanonicalIpv4Loopback(normalized)) {
    return true;
  }
  if (!isValidDnsName(normalized)) {
    return false;
  }
  return normalized === "localhost" || normalized.endsWith(".localhost");
}
function toSecureCertificateEndpoint(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "wss:") {
      return null;
    }
    const normalizedHostname = normalizeCertificateHostname(parsed.hostname);
    if (!normalizedHostname) {
      return null;
    }
    const endpointHost = normalizedHostname.includes(":") ? `[${normalizedHostname}]` : normalizedHostname;
    return `https://${endpointHost}:${parsed.port || "443"}`;
  } catch {
    return null;
  }
}
function normalizeExternalBrowserUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

// main/browser/certificate-trust/browser-certificate-identity.ts
var import_node_crypto = require("node:crypto");

// shared/browser/certificate-trust/browser-certificate-errors.ts
function normalizeCertificateError(error) {
  return error.trim().replace(/^net::/i, "").toUpperCase();
}

// main/browser/certificate-trust/browser-certificate-identity.ts
var SUPPORTED_CERTIFICATE_ERROR = "ERR_CERT_AUTHORITY_INVALID";
var SUPPORTED_CERTIFICATE_ERROR_CODE = -202;
function getSupportedCertificateErrorCode(error) {
  return normalizeCertificateError(error) === SUPPORTED_CERTIFICATE_ERROR ? SUPPORTED_CERTIFICATE_ERROR_CODE : null;
}
function getLeafCertificateSha256(certificate) {
  const match = certificate.data.match(
    /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/
  );
  if (!match) {
    return null;
  }
  try {
    const der = Buffer.from(match[1].replace(/\s+/g, ""), "base64");
    return der.length > 0 ? (0, import_node_crypto.createHash)("sha256").update(der).digest("hex") : null;
  } catch {
    return null;
  }
}

// main/browser/certificate-trust/browser-certificate-challenge.ts
var CERTIFICATE_CHALLENGE_TTL_MS = 5 * 6e4;
var MAX_PENDING_CERTIFICATE_CHALLENGES = 32;
var MAX_CERTIFICATE_GRANTS = 32;
function certificateChallengeIdentityMatches(challenge, candidate) {
  return challenge.navigationSequence === candidate.navigationSequence && challenge.secureEndpoint === candidate.secureEndpoint && challenge.leafCertificateSha256 === candidate.leafCertificateSha256 && challenge.error === candidate.error;
}
function toBrowserCertificateFailure(challenge) {
  return {
    challengeId: challenge.challengeId,
    browserPageId: challenge.browserPageId ?? "",
    errorCode: challenge.errorCode,
    error: challenge.error,
    origin: challenge.origin,
    displayHost: challenge.displayHost,
    canProceed: challenge.errorCode === SUPPORTED_CERTIFICATE_ERROR_CODE,
    observedAt: challenge.observedAt
  };
}

// main/browser/certificate-trust/browser-session-certificate-decisions.ts
function sameIdentity(left, right) {
  return left.secureEndpoint === right.secureEndpoint && left.leafCertificateSha256 === right.leafCertificateSha256 && left.error === right.error;
}
var BrowserSessionCertificateDecisions = class {
  acceptedBySession = /* @__PURE__ */ new Map();
  /** Chromium caches an accepted certificate per session, so one identity is pinned per endpoint. */
  canOffer(session, identity) {
    const accepted = this.acceptedBySession.get(session)?.get(identity.secureEndpoint);
    return accepted ? sameIdentity(accepted, identity) : true;
  }
  accept(session, identity) {
    let accepted = this.acceptedBySession.get(session);
    const existing = accepted?.get(identity.secureEndpoint);
    if (existing) {
      return sameIdentity(existing, identity);
    }
    const oldest = accepted && accepted.size >= MAX_CERTIFICATE_GRANTS ? accepted.keys().next() : null;
    if (accepted && oldest && !oldest.done) {
      accepted.delete(oldest.value);
    }
    if (!accepted) {
      accepted = /* @__PURE__ */ new Map();
      this.acceptedBySession.set(session, accepted);
    }
    accepted.set(identity.secureEndpoint, {
      secureEndpoint: identity.secureEndpoint,
      leafCertificateSha256: identity.leafCertificateSha256,
      error: identity.error
    });
    return true;
  }
  trusts(session, identity) {
    const accepted = this.acceptedBySession.get(session)?.get(identity.secureEndpoint);
    return accepted !== void 0 && sameIdentity(accepted, identity);
  }
};

// main/browser/certificate-trust/browser-certificate-trust-controller.ts
var BrowserCertificateTrustController = class {
  constructor(dependencies) {
    this.dependencies = dependencies;
  }
  dependencies;
  pendingByGuestId = /* @__PURE__ */ new Map();
  navigationSequenceByGuestId = /* @__PURE__ */ new Map();
  expiryTimerByGuestId = /* @__PURE__ */ new Map();
  decisions = new BrowserSessionCertificateDecisions();
  // Sessions whose certificate exceptions Berth answers; others keep Chromium's default denial.
  sessions = /* @__PURE__ */ new Set();
  trustSession(session) {
    this.sessions.add(session);
  }
  handleCertificateError(args) {
    let answered = false;
    const answer = (trusted) => {
      if (!answered) {
        answered = true;
        args.callback(trusted);
      }
    };
    try {
      const context = this.dependencies.resolveManagedGuestContext(
        args.webContents.id
      );
      const parsed = new URL(args.url);
      const endpoint = toSecureCertificateEndpoint(args.url);
      const digest = getLeafCertificateSha256(args.certificate);
      const error = normalizeCertificateError(args.error);
      if (!context || !endpoint || !digest) {
        answer(false);
        return;
      }
      const identity = {
        secureEndpoint: endpoint,
        leafCertificateSha256: digest,
        error
      };
      const session = args.webContents.session;
      if (this.sessions.has(session) && this.decisions.trusts(session, identity)) {
        args.event.preventDefault();
        answer(true);
        return;
      }
      if (args.isMainFrame && parsed.protocol === "https:" && error === SUPPORTED_CERTIFICATE_ERROR && isEligibleLocalCertificateHost(parsed.hostname) && this.sessions.has(session) && this.decisions.canOffer(session, identity)) {
        this.recordPendingChallenge({
          webContentsId: args.webContents.id,
          browserPageId: context.browserPageId,
          navigationUrl: args.url,
          origin: parsed.origin,
          displayHost: parsed.host,
          secureEndpoint: endpoint,
          leafCertificateSha256: digest,
          error
        });
      }
      answer(false);
    } catch (error) {
      console.error(
        "[browser-certificate-trust-controller] handleCertificateError failed",
        error
      );
      answer(false);
    }
  }
  onGuestRetired(webContentsId) {
    try {
      this.clearPending(webContentsId, true);
    } finally {
      this.navigationSequenceByGuestId.delete(webContentsId);
    }
  }
  onMainFrameNavigationStarted(webContentsId) {
    this.navigationSequenceByGuestId.set(
      webContentsId,
      (this.navigationSequenceByGuestId.get(webContentsId) ?? 0) + 1
    );
    this.clearPending(webContentsId, true);
  }
  proceed(browserPageId, challengeId) {
    const webContentsId = this.dependencies.resolveWebContentsIdForPage(browserPageId);
    if (webContentsId === null) {
      return { ok: false, reason: "missing" };
    }
    const pending = this.pendingByGuestId.get(webContentsId);
    if (!pending) {
      return { ok: false, reason: "missing" };
    }
    if (pending.challengeId !== challengeId || pending.browserPageId !== browserPageId) {
      return { ok: false, reason: "changed" };
    }
    if (pending.expiresAt <= this.now()) {
      this.clearPending(webContentsId, true);
      return { ok: false, reason: "expired" };
    }
    if (pending.errorCode !== SUPPORTED_CERTIFICATE_ERROR_CODE) {
      return { ok: false, reason: "ineligible" };
    }
    if (pending.navigationSequence !== (this.navigationSequenceByGuestId.get(webContentsId) ?? 0)) {
      return { ok: false, reason: "navigated" };
    }
    const context = this.dependencies.resolveManagedGuestContext(webContentsId);
    const guest = this.dependencies.resolveWebContents(webContentsId);
    if (!context || context.browserPageId !== browserPageId || !guest || guest.isDestroyed()) {
      return { ok: false, reason: "missing" };
    }
    const granted = this.sessions.has(guest.session) && this.decisions.accept(guest.session, {
      secureEndpoint: pending.secureEndpoint,
      leafCertificateSha256: pending.leafCertificateSha256,
      error: pending.error
    });
    if (!granted) {
      return { ok: false, reason: "ineligible" };
    }
    const navigationUrl = pending.navigationUrl;
    this.clearPending(webContentsId, true);
    void guest.loadURL(navigationUrl).catch(() => {
    });
    return { ok: true };
  }
  recordPendingChallenge(args) {
    const navigationSequence = this.navigationSequenceByGuestId.get(args.webContentsId) ?? 0;
    const existing = this.pendingByGuestId.get(args.webContentsId);
    if (existing && certificateChallengeIdentityMatches(existing, {
      navigationSequence,
      secureEndpoint: args.secureEndpoint,
      leafCertificateSha256: args.leafCertificateSha256,
      error: args.error
    })) {
      return;
    }
    this.clearPending(args.webContentsId, true);
    const observedAt = this.now();
    const pending = {
      challengeId: this.dependencies.createChallengeId?.() ?? (0, import_node_crypto2.randomUUID)(),
      guestWebContentsId: args.webContentsId,
      browserPageId: args.browserPageId,
      navigationSequence,
      navigationUrl: args.navigationUrl,
      origin: args.origin,
      displayHost: args.displayHost,
      secureEndpoint: args.secureEndpoint,
      leafCertificateSha256: args.leafCertificateSha256,
      errorCode: getSupportedCertificateErrorCode(args.error),
      error: args.error,
      observedAt,
      expiresAt: observedAt + CERTIFICATE_CHALLENGE_TTL_MS
    };
    this.pendingByGuestId.set(args.webContentsId, pending);
    this.scheduleExpiry(pending);
    this.enforcePendingBound();
    this.emitFailure(pending);
  }
  emitFailure(pending) {
    if (pending.browserPageId) {
      this.dependencies.onFailureChanged(
        pending.guestWebContentsId,
        toBrowserCertificateFailure(pending),
        pending.navigationUrl
      );
    }
  }
  clearPending(webContentsId, notify2) {
    const pending = this.pendingByGuestId.get(webContentsId);
    this.pendingByGuestId.delete(webContentsId);
    const timer = this.expiryTimerByGuestId.get(webContentsId);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimerByGuestId.delete(webContentsId);
    }
    if (notify2 && pending?.browserPageId) {
      this.dependencies.onFailureChanged(webContentsId, null);
    }
  }
  scheduleExpiry(pending) {
    const timer = setTimeout(
      () => {
        if (this.pendingByGuestId.get(pending.guestWebContentsId)?.challengeId === pending.challengeId) {
          this.clearPending(pending.guestWebContentsId, true);
        }
      },
      Math.max(0, pending.expiresAt - this.now())
    );
    timer.unref?.();
    this.expiryTimerByGuestId.set(pending.guestWebContentsId, timer);
  }
  enforcePendingBound() {
    while (this.pendingByGuestId.size > MAX_PENDING_CERTIFICATE_CHALLENGES) {
      const oldest = this.pendingByGuestId.keys().next().value;
      if (oldest === void 0) {
        return;
      }
      this.clearPending(oldest, true);
    }
  }
  now() {
    return this.dependencies.now?.() ?? Date.now();
  }
};

// main/browser/guest-lifecycle/manager/browser-manager.ts
var import_electron8 = require("electron");

// shared/browser/guest-lifecycle/browser-guest-link-chord-click.ts
var BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL = "browser:guestLinkChordClick";

// shared/browser/guest-lifecycle/browser-guest-noopener-navigation.ts
var BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL = "browser:guestNoOpenerNavigation";
var own = (o, k) => typeof o === "object" && o !== null ? Object.getOwnPropertyDescriptor(o, k)?.value : void 0;
var parse = (p) => {
  const kind = own(p, "kind");
  if (kind === "sandbox") {
    const [r, s] = [own(p, "restricted"), own(p, "safeOpaque")];
    const ok2 = typeof r === "boolean" && typeof s === "number" && Number.isInteger(s) && s >= -1;
    return ok2 ? { kind, restricted: r, safeOpaque: s } : null;
  }
  const [url, t, sr, sb] = [
    "url",
    "target",
    "suppressReferrer",
    "sandboxed"
  ].map((k) => own(p, k));
  const ok = (kind === "link" || kind === "form") && typeof url === "string" && typeof t === "string";
  return ok && t.trim() && typeof sr === "boolean" && (sb === void 0 || typeof sb === "boolean") ? { kind, url, target: t.trim(), suppressReferrer: sr, sandboxed: sb } : null;
};
var matches = ({ kind, url, target }, req) => {
  const [fn, blank] = [req.frameName ?? "", target.toLowerCase() === "_blank"];
  const okTarget = blank ? !fn || fn.toLowerCase() === "_blank" : fn === target;
  if (req.postBody || req.features?.trim() || !okTarget) {
    return false;
  }
  try {
    const [a, b] = [new URL(url), new URL(req.url)];
    return kind === "link" || url === req.url ? url === req.url : a.origin === b.origin && a.pathname === b.pathname;
  } catch {
    return url === req.url;
  }
};
function createNoOpenerNavigationTracker(now, isRecent) {
  let pending = null;
  const hosts = /* @__PURE__ */ new Map();
  const over = (f) => f.frames.filter((c) => c.origin === "null").length > (hosts.get(f.frameTreeNodeId)?.safeOpaque ?? 0);
  const restr = (f) => hosts.get(f.frameTreeNodeId)?.restricted === true;
  return {
    record: (payload, ev) => {
      let f = null;
      try {
        f = ev?.senderFrame ?? null;
      } catch {
      }
      const p = payload === null ? null : parse(payload);
      if (payload === null) {
        void ((!ev || pending?.frame?.frameTreeNodeId === f?.frameTreeNodeId) && (pending = null));
      } else if (p?.kind === "sandbox" && f) {
        const next = {
          restricted: restr(f) || p.restricted,
          safeOpaque: p.safeOpaque
        };
        void (p.safeOpaque < 0 ? hosts.delete(f.frameTreeNodeId) : hosts.set(f.frameTreeNodeId, next));
      } else if (p && p.kind !== "sandbox") {
        pending = { at: now(), report: p, frame: f };
      }
    },
    reset: () => void (pending = null, hosts.clear()),
    consume: (req) => {
      const cur = pending;
      if (!cur || !isRecent(cur.at, now())) {
        return pending = null, null;
      }
      if (!matches(cur.report, req)) {
        return null;
      }
      pending = null;
      const { suppressReferrer, sandboxed } = cur.report;
      return {
        suppressReferrer,
        sandboxed: sandboxed === true,
        frame: cur.frame
      };
    },
    hasRestrictedSandbox: (main, nav) => {
      try {
        if (nav) {
          for (let f = nav; f; f = f.parent) {
            const p = f.parent;
            if (p ? restr(p) || f.origin === "null" && over(p) : f.origin === "null") {
              return true;
            }
          }
          return false;
        }
        const walk = (f) => restr(f) && f.frames.length > 0 || over(f) || f.frames.some(walk);
        return Boolean(main && (main.origin === "null" || walk(main)));
      } catch {
        return true;
      }
    }
  };
}

// main/browser/guest-lifecycle/input/browser-guest-input-gesture.ts
var ACTIVATING_MOUSE_TYPES = /* @__PURE__ */ new Set([
  "mouseDown",
  "mouseUp"
]);
var ACTIVATING_OTHER_INPUT_TYPES = /* @__PURE__ */ new Set([
  "keyDown",
  "rawKeyDown",
  "char",
  "touchStart",
  "touchEnd",
  "gestureTap",
  "pointerDown",
  "pointerUp"
]);
var BROWSER_GUEST_INPUT_GESTURE_WINDOW_MS = 1e3;
function isRecentBrowserGuestInput(observedAt, now) {
  const elapsed = now - observedAt;
  return elapsed >= 0 && elapsed <= BROWSER_GUEST_INPUT_GESTURE_WINDOW_MS;
}
var GESTURE_START_TYPES = /* @__PURE__ */ new Set([
  "mouseDown",
  "rawKeyDown",
  "keyDown",
  "touchStart",
  "pointerDown"
]);
function onBrowserInputOfTypes(contents, mouseTypes, otherTypes, listener) {
  const onMouse = (_event, mouse) => {
    if (mouseTypes.has(mouse.type)) {
      listener("mouse", mouse);
    }
  };
  const onInput = (_event, input) => {
    if (otherTypes.has(input.type)) {
      listener("other", input);
    }
  };
  contents.on("before-mouse-event", onMouse);
  contents.on("input-event", onInput);
  return () => {
    try {
      contents.off("before-mouse-event", onMouse);
      contents.off("input-event", onInput);
    } catch {
    }
  };
}
function onActivatingBrowserGuestInput(contents, listener) {
  return onBrowserInputOfTypes(
    contents,
    ACTIVATING_MOUSE_TYPES,
    ACTIVATING_OTHER_INPUT_TYPES,
    listener
  );
}
function parseBrowserGuestLinkChordClick(payload) {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  if (!Object.hasOwn(payload, "shiftKey") || !Object.hasOwn(payload, "metaKey") || !Object.hasOwn(payload, "ctrlKey") || !Object.hasOwn(payload, "altKey")) {
    return null;
  }
  return {
    shiftKey: "shiftKey" in payload && payload.shiftKey === true,
    metaKey: "metaKey" in payload && payload.metaKey === true,
    ctrlKey: "ctrlKey" in payload && payload.ctrlKey === true,
    altKey: "altKey" in payload && payload.altKey === true
  };
}
function isSystemBrowserLinkChord(payload, platform = process.platform) {
  const parsed = parseBrowserGuestLinkChordClick(payload);
  if (!parsed || !parsed.shiftKey || parsed.altKey) {
    return false;
  }
  return platform === "darwin" ? parsed.metaKey && !parsed.ctrlKey : parsed.ctrlKey && !parsed.metaKey;
}
var lastInputBySession = /* @__PURE__ */ new WeakMap();
var lastDesktopUserInputStartedAtByGuest = /* @__PURE__ */ new WeakMap();
function noteSessionInput(contents, input, at, byAgent, startedAt = at) {
  let gestureStartedAt = startedAt;
  if (!byAgent && GESTURE_START_TYPES.has(input.type)) {
    if (input.modifiers?.includes("isautorepeat")) {
      gestureStartedAt = lastDesktopUserInputStartedAtByGuest.get(contents) ?? startedAt;
    } else {
      lastDesktopUserInputStartedAtByGuest.set(contents, startedAt);
    }
  }
  if (contents.session) {
    lastInputBySession.set(contents.session, {
      at,
      startedAt: gestureStartedAt,
      byAgent,
      guestWebContentsId: contents.id
    });
  }
}
function getLastBrowserGuestInputInSession(session) {
  return lastInputBySession.get(session) ?? null;
}
function trackBrowserGuestInputGesture(guest, {
  now = Date.now,
  onActivatingInput,
  isAgentCommandShownHere
} = {}) {
  let lastGestureAt = null;
  let lastGestureKind = null;
  let lastGestureByAgent = false;
  let lastGestureFromThisDesktop = false;
  let lastGestureSystemBrowserChord = false;
  const noOpener = createNoOpenerNavigationTracker(
    now,
    isRecentBrowserGuestInput
  );
  let unsubscribe = null;
  let stopInput = null;
  const mousePresses = /* @__PURE__ */ new Map();
  try {
    stopInput = onActivatingBrowserGuestInput(guest, (kind, input) => {
      lastGestureAt = now();
      lastGestureKind = kind;
      lastGestureSystemBrowserChord = false;
      noOpener.record(null);
      lastGestureByAgent = getBrowserGuestHost().isInjectingInput(guest);
      lastGestureFromThisDesktop = !lastGestureByAgent || isAgentCommandShownHere?.(guest.id) === true;
      let startedAt = lastGestureAt;
      if (kind === "mouse" && input.type === "mouseDown") {
        mousePresses.set(input.button, {
          at: startedAt,
          byAgent: lastGestureByAgent
        });
      } else if (kind === "mouse" && input.type === "mouseUp") {
        const press = mousePresses.get(input.button);
        mousePresses.delete(input.button);
        if (press?.byAgent === lastGestureByAgent) {
          startedAt = press.at;
        }
      }
      noteSessionInput(
        guest,
        input,
        lastGestureAt,
        lastGestureByAgent,
        startedAt
      );
      onActivatingInput?.(lastGestureByAgent);
    });
    const onGuestIpcMessage = (e, ch, payload) => {
      if (ch === BROWSER_GUEST_NOOPENER_NAVIGATION_CHANNEL) {
        noOpener.record(payload, e);
        return;
      }
      if (ch === BROWSER_GUEST_LINK_CHORD_CLICK_CHANNEL && lastGestureAt !== null && lastGestureKind === "mouse" && !lastGestureByAgent && isRecentBrowserGuestInput(lastGestureAt, now())) {
        lastGestureSystemBrowserChord = isSystemBrowserLinkChord(payload);
      }
    };
    const onDidNavigate = () => noOpener.reset();
    guest.on("ipc-message", onGuestIpcMessage);
    guest.on("did-navigate", onDidNavigate);
    const releaseInput = stopInput;
    unsubscribe = () => {
      releaseInput();
      try {
        guest.off("ipc-message", onGuestIpcMessage);
        guest.off("did-navigate", onDidNavigate);
      } catch {
      }
    };
  } catch {
    stopInput?.();
  }
  return {
    consume: () => {
      const observedAt = lastGestureAt;
      const systemBrowserChord = lastGestureSystemBrowserChord;
      lastGestureAt = null;
      lastGestureKind = null;
      lastGestureSystemBrowserChord = false;
      return unsubscribe && observedAt !== null && isRecentBrowserGuestInput(observedAt, now()) ? {
        byAgent: lastGestureByAgent,
        fromThisDesktop: lastGestureFromThisDesktop,
        systemBrowserChord
      } : null;
    },
    consumeNoOpenerNavigation: (request) => unsubscribe ? noOpener.consume(request) : null,
    hasRestrictedSandbox: noOpener.hasRestrictedSandbox,
    dispose: () => {
      lastGestureAt = null;
      lastGestureKind = null;
      lastGestureSystemBrowserChord = false;
      noOpener.reset();
      unsubscribe?.();
      unsubscribe = null;
    }
  };
}

// main/browser/guest-lifecycle/browser-guest-shared-worker-guard.ts
var import_node_path = require("node:path");
var import_electron = require("electron");

// shared/browser/guest-lifecycle/browser-guest-shared-worker-guard.ts
var BROWSER_SHARED_WORKER_GUARD_PRELOAD_FILE = "browser-shared-worker-guard-preload.cjs";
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

// main/browser/guest-lifecycle/browser-guest-shared-worker-guard.ts
var [poisoned, guarded] = [/* @__PURE__ */ new WeakSet(), /* @__PURE__ */ new WeakSet()];
var SCRIPT = `(${installBrowserGuestSharedWorkerGuard.toString()})(() => true)`;
var hooked = false;
var isWebviewGuestWebContents = (c) => typeof c.getType === "function" && c.getType() === "webview";
var notify = (f) => {
  try {
    void (!f.isDestroyed() && (f.send(BROWSER_SHARED_WORKER_POISONED_CHANNEL), f.executeJavaScript(SCRIPT).catch(() => {
    })));
  } catch {
  }
};
var guardIf = (c, target) => {
  try {
    const match = target ? c.session === target : poisoned.has(c.session);
    if (!c.isDestroyed() && !guarded.has(c) && match) {
      guarded.add(c);
      c.on(
        "frame-created",
        (_e, { frame: f }) => void (f && (notify(f), f.once("dom-ready", () => notify(f))))
      );
      c.mainFrame?.framesInSubtree.forEach(notify);
    }
  } catch {
  }
};
function markBrowserSessionGuestPartitionPoisoned(s) {
  if (!poisoned.has(s)) {
    poisoned.add(s);
    if (!hooked && typeof import_electron.app?.on === "function") {
      hooked = true;
      import_electron.app.on("web-contents-created", (_e, c) => guardIf(c));
    }
    if (typeof s.registerPreloadScript === "function") {
      const filePath = (0, import_node_path.join)(__dirname, BROWSER_SHARED_WORKER_GUARD_PRELOAD_FILE);
      s.registerPreloadScript({
        id: "berth-browser-shared-worker-guard",
        type: "frame",
        filePath
      });
    }
    import_electron.webContents?.getAllWebContents?.().forEach((c) => guardIf(c, s));
  }
}

// main/browser/guest-lifecycle/browser-page-initial-referrer.ts
function resolveBrowserPopupHttpReferrer(referrer, suppressReferrer = false) {
  if (suppressReferrer || !referrer?.url || referrer.policy === "no-referrer") {
    return void 0;
  }
  try {
    const parsed = new URL(referrer.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return void 0;
    }
  } catch {
    return void 0;
  }
  return { url: referrer.url, policy: referrer.policy };
}

// main/browser/guest-lifecycle/popups/browser-popup-window-features.ts
var FEATURE_RE = /([^ \t\n\r\f,=]+)(?:[ \t\n\r\f]*=[ \t\n\r\f=]*([^ \t\n\r\f,=]*))?/g;
var NON_POPUP_FEATURE_KEYS = /* @__PURE__ */ new Set([
  "noopener",
  "noreferrer",
  "attributionsrc"
]);
function parseFeatureValue(val) {
  const n = Number.parseInt(/^[+-]?\d+/.exec(val)?.[0] ?? "0", 10);
  const i32 = n >= -2147483648 && n <= 2147483647 ? n : 0;
  return !val || val === "yes" || val === "true" ? 1 : i32;
}
function parseBrowserPopupWindowFeatures(raw) {
  const out = {
    noopener: false,
    noreferrer: false
  };
  for (const [, k, val = ""] of (raw?.toLowerCase() ?? "").matchAll(
    FEATURE_RE
  )) {
    const v = parseFeatureValue(val);
    if (k === "noopener" || k === "noreferrer") {
      out[k] = v !== 0;
    } else if (k === "left" || k === "screenx" || k === "top" || k === "screeny") {
      out[k === "left" || k === "screenx" ? "x" : "y"] = v;
    } else if (v > 0 && /^(?:inner)?(width|height)$/.test(k)) {
      out[k.endsWith("width") ? "width" : "height"] = v;
    }
  }
  return { ...out, noopener: out.noopener || out.noreferrer };
}
function hasExplicitBrowserPopupWindowFeatures(raw) {
  let hasPopupFeature = false;
  let popupFlag;
  let hasGeometry = false;
  let location = false;
  let toolbar = false;
  let menubar = false;
  let resizable = true;
  let scrollbars = false;
  let status = false;
  for (const [, k, val = ""] of (raw?.toLowerCase() ?? "").matchAll(
    FEATURE_RE
  )) {
    if (NON_POPUP_FEATURE_KEYS.has(k)) {
      continue;
    }
    hasPopupFeature = true;
    const v = parseFeatureValue(val);
    const enabled = v !== 0;
    if (k === "popup") {
      popupFlag = enabled;
    } else if (k === "location") {
      location = enabled;
    } else if (k === "toolbar") {
      toolbar = enabled;
    } else if (k === "menubar") {
      menubar = enabled;
    } else if (k === "resizable") {
      resizable = enabled;
    } else if (k === "scrollbars") {
      scrollbars = enabled;
    } else if (k === "status") {
      status = enabled;
    } else if (k === "left" || k === "screenx" || k === "top" || k === "screeny" || v > 0 && /^(?:inner)?(width|height)$/.test(k)) {
      hasGeometry = true;
    }
  }
  if (!hasPopupFeature) {
    return false;
  }
  if (popupFlag !== void 0) {
    return popupFlag;
  }
  if (hasGeometry) {
    return true;
  }
  return !location && !toolbar || !menubar || !resizable || !scrollbars || !status;
}

// main/browser/guest-lifecycle/popups/presentation/popup-origin-bar-window.ts
var import_electron6 = require("electron");

// main/window/activation/foreground-activation-policy.ts
var import_electron2 = require("electron");
var windowsAwaitingAppActive = /* @__PURE__ */ new Set();
function stopAwaitingAppActive() {
  import_electron2.app.off("browser-window-focus", revealWindowsAwaitingAppActive);
  import_electron2.app.off("did-become-active", revealWindowsAwaitingAppActive);
}
function revealWindowsAwaitingAppActive() {
  if (windowsAwaitingAppActive.size === 0) {
    return;
  }
  stopAwaitingAppActive();
  for (const window2 of windowsAwaitingAppActive) {
    if (!window2.isDestroyed()) {
      window2.showInactive();
    }
  }
  windowsAwaitingAppActive.clear();
}
function showWhenAppActive(window2) {
  if (window2.isDestroyed()) {
    return;
  }
  if (import_electron2.BaseWindow.getFocusedWindow()) {
    window2.showInactive();
    return;
  }
  if (windowsAwaitingAppActive.size === 0) {
    import_electron2.app.on("browser-window-focus", revealWindowsAwaitingAppActive);
    import_electron2.app.on("did-become-active", revealWindowsAwaitingAppActive);
  }
  windowsAwaitingAppActive.add(window2);
  window2.once("closed", () => {
    if (windowsAwaitingAppActive.delete(window2) && windowsAwaitingAppActive.size === 0) {
      stopAwaitingAppActive();
    }
  });
}

// main/browser/guest-lifecycle/popups/presentation/browser-popup-native-window.ts
var import_electron3 = require("electron");

// main/browser/guest-lifecycle/popups/presentation/native-browser-popup-windows.ts
var nativeBrowserPopupWindows = /* @__PURE__ */ new WeakSet();
function markNativeBrowserPopupWindow(window2) {
  nativeBrowserPopupWindows.add(window2);
}
function isNativeBrowserPopupWindow(window2) {
  return window2 != null && nativeBrowserPopupWindows.has(window2);
}

// main/browser/guest-lifecycle/popups/presentation/popup-window-minimum-size.ts
var MIN_POPUP_CONTENT_WIDTH = 360;
var MIN_POPUP_CONTENT_HEIGHT = 200;

// main/i18n/main-i18n.ts
var ZH_CN = {
  "browser.popup.notSecure": "不安全",
  "browser.popup.unknownOrigin": "未知来源"
};
function translateMain(key, english) {
  return getBrowserGuestHost().locale().startsWith("zh") ? ZH_CN[key] ?? english : english;
}

// main/browser/guest-lifecycle/popups/presentation/popup-origin-description.ts
function isLoopbackHost(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}
function describePopupOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== "null") {
      return {
        label: parsed.origin,
        insecure: parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)
      };
    }
    if (parsed.protocol === "about:") {
      return { label: "about:blank", insecure: false };
    }
    return { label: parsed.protocol, insecure: false };
  } catch {
    return {
      label: translateMain("browser.popup.unknownOrigin", "unknown"),
      insecure: true
    };
  }
}

// main/browser/guest-lifecycle/popups/presentation/popup-committed-origin.ts
function describeCommittedPopupOrigin(contents) {
  try {
    const frame = contents.mainFrame;
    const url = frame.url || "about:blank";
    if (frame.origin === "null" && URL.canParse(url) && new URL(url).origin !== "null") {
      return {
        label: translateMain("browser.popup.unknownOrigin", "unknown"),
        insecure: true
      };
    }
    return describePopupOrigin(url);
  } catch {
    return { label: "about:blank", insecure: false };
  }
}

// main/browser/guest-lifecycle/popups/presentation/browser-popup-native-window.ts
var rejectedNativePopups = /* @__PURE__ */ new WeakSet();
function isRejectedNativeBrowserPopup(window2) {
  return rejectedNativePopups.has(window2);
}
var pendingScriptedNativePopups = /* @__PURE__ */ new WeakMap();
function isNativeBrowserPopupRequest(input) {
  return (input.disposition === "new-window" || input.disposition === "background-tab") && input.features === "" && input.frameName === "";
}
function allowNativeBrowserPopup(input) {
  const openerSession = input.opener.session;
  const mayPresent = input.options.show !== false;
  const admit = (window2) => {
    markNativeBrowserPopupWindow(window2);
    try {
      if (input.opener.isDestroyed() || window2.webContents.session !== openerSession) {
        rejectNativeBrowserPopup(window2);
        return;
      }
      input.onCreated({ ...input.options, nativeWindow: window2 });
      const waitForPaint = Boolean(input.background || input.showWhenAppActive);
      if (mayPresent && !rejectedNativePopups.has(window2)) {
        if (input.deferShow && !waitForPaint) {
          if (!window2.isDestroyed() && !window2.webContents.isDestroyed() && !input.opener.isDestroyed() && window2.webContents.session === openerSession && (!input.canPresent || input.canPresent())) {
            window2.show();
          }
        } else if (waitForPaint) {
          window2.once("ready-to-show", () => {
            try {
              if (input.options.show === false || rejectedNativePopups.has(window2) || window2.isDestroyed() || window2.webContents.isDestroyed() || input.opener.isDestroyed() || window2.webContents.session !== openerSession || input.canPresent && !input.canPresent()) {
                return;
              }
              if (input.showWhenAppActive) {
                showWhenAppActive(window2);
              } else {
                window2.showInactive();
              }
            } catch {
            }
          });
        }
      }
    } catch {
      rejectNativeBrowserPopup(window2);
    }
  };
  let admitted = false;
  const onCreated = (_event, window2) => {
    if (window2.isDestroyed() || window2.webContents.isDestroyed() || window2.webContents.session !== openerSession) {
      return;
    }
    import_electron3.app.off("browser-window-created", onCreated);
    admitted = true;
    admit(window2);
  };
  import_electron3.app.prependListener("browser-window-created", onCreated);
  queueMicrotask(() => {
    import_electron3.app.off("browser-window-created", onCreated);
    if (!admitted) {
      awaitScriptedNativePopup(input.opener, admit);
    }
  });
  return {
    action: "allow",
    overrideBrowserWindowOptions: {
      ...input.options,
      title: "about:blank",
      fullscreenable: false,
      // Like origin-bar popups; a visible Windows app menu eats the minimum content height.
      autoHideMenuBar: true,
      show: mayPresent && !input.background && !input.showWhenAppActive && !input.deferShow,
      // Content-sized like origin-bar popups, so resizeTo cannot hide the origin title.
      useContentSize: true,
      minWidth: MIN_POPUP_CONTENT_WIDTH,
      minHeight: MIN_POPUP_CONTENT_HEIGHT,
      webPreferences: {
        ...input.options.webPreferences,
        session: openerSession
      }
    }
  };
}
function awaitScriptedNativePopup(opener, admit) {
  if (opener.isDestroyed()) {
    return;
  }
  if (!pendingScriptedNativePopups.has(opener)) {
    opener.prependListener("did-create-window", (window2) => {
      if (isNativeBrowserPopupWindow(window2)) {
        return;
      }
      const pending = pendingScriptedNativePopups.get(opener);
      pendingScriptedNativePopups.set(opener, null);
      if (pending) {
        pending(window2);
      } else {
        markNativeBrowserPopupWindow(window2);
        rejectNativeBrowserPopup(window2);
      }
    });
  }
  pendingScriptedNativePopups.set(opener, admit);
}
function discardBrowserPopupContents(contents) {
  if (contents.isDestroyed()) {
    return;
  }
  const denyNavigation = (event) => event.preventDefault();
  contents.on("will-navigate", denyNavigation);
  contents.on("will-frame-navigate", denyNavigation);
  contents.on("will-redirect", denyNavigation);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  try {
    contents.close();
  } catch {
  }
}
function rejectNativeBrowserPopup(window2) {
  rejectedNativePopups.add(window2);
  discardBrowserPopupContents(window2.webContents);
  setImmediate(() => {
    if (!window2.isDestroyed()) {
      window2.destroy();
    }
  });
}
function prepareNativeBrowserPopup(window2, prepareContent) {
  const contents = window2.webContents;
  const closedListeners = [];
  let closed = false;
  window2.once("closed", () => {
    closed = true;
    for (const listener of closedListeners.splice(0)) {
      listener();
    }
  });
  const close = () => {
    if (!contents.isDestroyed()) {
      contents.close();
    }
  };
  const popup = {
    contentWebContents: contents,
    close,
    onClosed: (listener) => {
      if (closed) {
        listener();
      } else {
        closedListeners.push(listener);
      }
    }
  };
  let prepared = false;
  try {
    prepared = prepareContent?.(contents) ?? true;
  } catch {
  }
  if (!prepared) {
    rejectNativeBrowserPopup(window2);
    return popup;
  }
  const updateOrigin = () => {
    if (!window2.isDestroyed()) {
      window2.setTitle(describeCommittedPopupOrigin(contents).label);
    }
  };
  window2.on("page-title-updated", (event) => event.preventDefault());
  contents.on("did-navigate", updateOrigin);
  contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
    if (isMainFrame) {
      updateOrigin();
    }
  });
  contents.on(
    "did-fail-load",
    (_event, _errorCode, _errorDescription, _url, isMainFrame) => {
      if (isMainFrame) {
        updateOrigin();
      }
    }
  );
  updateOrigin();
  return popup;
}

// main/browser/guest-lifecycle/popups/presentation/popup-window-position.ts
var import_electron5 = require("electron");

// main/window/ownership/secondary-window-initial-bounds.ts
var import_electron4 = require("electron");
function resolveDisplayWorkAreaForBounds(sourceBounds) {
  try {
    const display = sourceBounds ? import_electron4.screen.getDisplayMatching(sourceBounds) : import_electron4.screen.getPrimaryDisplay();
    const wa = display?.workArea;
    if (wa && Number.isFinite(wa.x) && Number.isFinite(wa.y) && Number.isFinite(wa.width) && Number.isFinite(wa.height) && wa.width > 0 && wa.height > 0) {
      return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
    }
  } catch {
  }
  return null;
}

// main/browser/guest-lifecycle/popups/presentation/popup-window-position.ts
function resolvePopupOpenerPlacement(opener) {
  if (!opener || opener.isDestroyed()) {
    return void 0;
  }
  const openerBounds = import_electron5.BrowserWindow.fromWebContents(
    opener.hostWebContents ?? opener
  )?.getBounds();
  const workArea = openerBounds && resolveDisplayWorkAreaForBounds(openerBounds);
  return workArea ? { openerBounds, workArea } : void 0;
}
function centerPopupOverOpener({ openerBounds, workArea }, size) {
  const centeredX = openerBounds.x + (openerBounds.width - size.width) / 2;
  const centeredY = openerBounds.y + (openerBounds.height - size.height) / 2;
  const maxX = workArea.x + workArea.width - size.width;
  const maxY = workArea.y + workArea.height - size.height;
  return {
    x: Math.round(Math.max(workArea.x, Math.min(centeredX, maxX))),
    y: Math.round(Math.max(workArea.y, Math.min(centeredY, maxY)))
  };
}

// main/browser/guest-lifecycle/popups/presentation/popup-origin-bar-window.ts
var POPUP_ORIGIN_BAR_HEIGHT = 34;
var DEFAULT_POPUP_CONTENT_WIDTH = 800;
var DEFAULT_POPUP_CONTENT_HEIGHT = 600;
var ORIGIN_BAR_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; height: 100vh; box-sizing: border-box; padding: 0 10px;
    display: flex; align-items: center; gap: 8px;
    overflow: hidden; white-space: nowrap;
    -webkit-user-select: none; user-select: none; cursor: default;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: #fff; color: #0a0a0a; border-bottom: 1px solid #e5e5e5;
  }
  #insecure { display: none; color: #e40014; font-weight: 600; }
  body.insecure #insecure { display: inline; }
  /* Elide from the left to retain the registrable domain; bdi preserves LTR origin text. */
  #origin-clip { overflow: hidden; text-overflow: ellipsis; direction: rtl; }
  #origin { unicode-bidi: isolate; direction: ltr; }
  @media (prefers-color-scheme: dark) {
    body { background: #0a0a0a; color: #fafafa; border-bottom-color: rgb(255 255 255 / 0.07); }
    #insecure { color: #ff6568; }
  }
</style></head><body><span id="insecure">Not secure</span><span id="origin-clip"><bdi id="origin"></bdi></span></body></html>`;
function clampPopupContentSize(options) {
  return {
    width: Math.max(
      MIN_POPUP_CONTENT_WIDTH,
      options.width ?? DEFAULT_POPUP_CONTENT_WIDTH
    ),
    height: Math.max(
      MIN_POPUP_CONTENT_HEIGHT,
      options.height ?? DEFAULT_POPUP_CONTENT_HEIGHT
    )
  };
}
function closeUnpreparedPopup(window2, contentWebContents, originBarWebContents) {
  const closedListeners = [];
  let closed = false;
  window2.once("closed", () => {
    closed = true;
    for (const listener of closedListeners.splice(0)) {
      listener();
    }
  });
  discardBrowserPopupContents(contentWebContents);
  if (!originBarWebContents.isDestroyed()) {
    originBarWebContents.close();
  }
  if (!window2.isDestroyed()) {
    window2.close();
  }
  return {
    contentWebContents,
    close: () => {
      if (!window2.isDestroyed()) {
        window2.close();
      }
    },
    onClosed: (listener) => {
      if (closed) {
        listener();
        return;
      }
      closedListeners.push(listener);
    }
  };
}
function popupChildOpener(options) {
  return (options.nativeWindow?.webContents ?? options.webContents)?.opener ?? null;
}
function discardPopupChildWindow(options, url) {
  if (options.webContents && !options.nativeWindow) {
    discardBrowserPopupContents(options.webContents);
    return options.webContents;
  }
  return openPopupWithOriginBar(options, url, () => false).contentWebContents;
}
function openPopupWithOriginBar(options, initialUrl, prepareContent) {
  if (options.nativeWindow) {
    return prepareNativeBrowserPopup(options.nativeWindow, prepareContent);
  }
  const { width, height } = clampPopupContentSize(options);
  const presentable = Boolean(options.webContents || options.loadInitialUrl) && options.show !== false;
  const hasRequestedPosition = typeof options.x === "number" && typeof options.y === "number";
  const openerPlacement = hasRequestedPosition ? void 0 : resolvePopupOpenerPlacement(options.openerPage);
  const initialPosition = hasRequestedPosition ? options : openerPlacement?.workArea;
  const window2 = new import_electron6.BaseWindow({
    width,
    height: height + POPUP_ORIGIN_BAR_HEIGHT,
    // window.open requests content dimensions, excluding the native frame.
    useContentSize: true,
    ...initialPosition ? { x: initialPosition.x, y: initialPosition.y } : {},
    minWidth: MIN_POPUP_CONTENT_WIDTH,
    minHeight: MIN_POPUP_CONTENT_HEIGHT + POPUP_ORIGIN_BAR_HEIGHT,
    title: "about:blank",
    // Windows/Linux attach the app menu to web popups too.
    autoHideMenuBar: true,
    show: false
  });
  if (openerPlacement) {
    const position = centerPopupOverOpener(openerPlacement, window2.getBounds());
    window2.setPosition(position.x, position.y);
  }
  if (presentable && !options.showWhenAppActive) {
    window2.show();
  }
  const originBarView = new import_electron6.WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  const originBarWebContents = originBarView.webContents;
  const contentView = new import_electron6.WebContentsView({
    // Electron rejects explicit undefined; omit it to let WebContentsView create contents.
    ...options.webContents === void 0 ? {} : { webContents: options.webContents },
    webPreferences: options.webPreferences
  });
  window2.contentView.addChildView(contentView);
  window2.contentView.addChildView(originBarView);
  const layoutViews = () => {
    const bounds = window2.getContentBounds();
    originBarView.setBounds({
      x: 0,
      y: 0,
      width: bounds.width,
      height: POPUP_ORIGIN_BAR_HEIGHT
    });
    contentView.setBounds({
      x: 0,
      y: POPUP_ORIGIN_BAR_HEIGHT,
      width: bounds.width,
      height: Math.max(0, bounds.height - POPUP_ORIGIN_BAR_HEIGHT)
    });
  };
  window2.on("resize", layoutViews);
  window2.contentView.on("bounds-changed", layoutViews);
  window2.on("enter-full-screen", layoutViews);
  window2.on("leave-full-screen", layoutViews);
  window2.on("focus", revealWindowsAwaitingAppActive);
  layoutViews();
  const contentWebContents = contentView.webContents;
  if (!options.webContents && !options.loadInitialUrl || prepareContent && !prepareContent(contentWebContents)) {
    return closeUnpreparedPopup(
      window2,
      contentWebContents,
      originBarWebContents
    );
  }
  const renderOrigin = () => {
    const { label, insecure } = describeCommittedPopupOrigin(contentWebContents);
    if (!window2.isDestroyed()) {
      window2.setTitle(label);
    }
    void originBarWebContents.executeJavaScript(
      `document.body.classList.toggle('insecure', ${insecure ? "true" : "false"});document.getElementById('origin').textContent = ${JSON.stringify(label)};`
    ).catch(() => {
    });
  };
  originBarWebContents.once("did-finish-load", renderOrigin);
  void originBarWebContents.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(
      ORIGIN_BAR_HTML.replace(
        "Not secure",
        translateMain("browser.popup.notSecure", "Not secure")
      )
    )}`
  );
  contentWebContents.on("did-navigate", renderOrigin);
  const handleInPageNavigate = (_event, _url, isMainFrame) => {
    if (isMainFrame) {
      renderOrigin();
    }
  };
  contentWebContents.on("did-navigate-in-page", handleInPageNavigate);
  const handleLoadFailure = (_event, _errorCode, _errorDescription, _url, isMainFrame) => {
    if (!isMainFrame) {
      return;
    }
    renderOrigin();
  };
  contentWebContents.on("did-fail-load", handleLoadFailure);
  contentWebContents.on("did-finish-load", renderOrigin);
  const handlePageTitleUpdated = (event, title) => {
    event.preventDefault();
    if (!window2.isDestroyed() && title && describeCommittedPopupOrigin(contentWebContents).label !== "about:blank") {
      window2.setTitle(title);
    }
  };
  contentWebContents.on("page-title-updated", handlePageTitleUpdated);
  renderOrigin();
  if (options.loadInitialUrl && !options.webContents) {
    void contentWebContents.loadURL(initialUrl, options.initialLoadOptions).catch(() => {
    });
  }
  const closedListeners = [];
  const handleContentDestroyed = () => {
    if (!window2.isDestroyed()) {
      window2.close();
    }
  };
  contentWebContents.once("destroyed", handleContentDestroyed);
  window2.once("closed", () => {
    if (!contentWebContents.isDestroyed()) {
      contentWebContents.off("destroyed", handleContentDestroyed);
      contentWebContents.off("did-navigate", renderOrigin);
      contentWebContents.off("did-navigate-in-page", handleInPageNavigate);
      contentWebContents.off("did-fail-load", handleLoadFailure);
      contentWebContents.off("did-finish-load", renderOrigin);
      contentWebContents.off("page-title-updated", handlePageTitleUpdated);
      contentWebContents.close();
    }
    if (!originBarWebContents.isDestroyed()) {
      originBarWebContents.close();
    }
    for (const listener of closedListeners) {
      listener();
    }
  });
  if (presentable && options.showWhenAppActive) {
    showWhenAppActive(window2);
  }
  return {
    contentWebContents,
    close: () => {
      if (!window2.isDestroyed()) {
        window2.close();
      }
    },
    onClosed: (listener) => {
      closedListeners.push(listener);
    }
  };
}

// main/browser/guest-lifecycle/popups/presentation/browser-popup-window-policy.ts
var SAFE_POPUP_WINDOW_OPTIONS = {
  alwaysOnTop: false,
  closable: true,
  focusable: true,
  frame: true,
  fullscreen: false,
  kiosk: false,
  modal: false,
  movable: true,
  opacity: 1,
  show: true,
  simpleFullscreen: false,
  skipTaskbar: false,
  titleBarStyle: "default",
  transparent: false,
  // Apply isolation before createWindow so features and opener inheritance cannot weaken it.
  webPreferences: {
    allowRunningInsecureContent: false,
    contextIsolation: true,
    nodeIntegration: false,
    // Sandboxed and without Node, this only runs the session's preloads (the passkey watch) in iframes.
    nodeIntegrationInSubFrames: true,
    sandbox: true,
    webviewTag: false
  }
};

// main/browser/guest-lifecycle/popups/browser-guest-noopener-popup.ts
function resolveGuestNoOpenerPopup(input) {
  const { source, gesture, postBody } = input;
  const nav = gesture.consumeNoOpenerNavigation(input);
  const pf = parseBrowserPopupWindowFeatures(input.features);
  const noOpener = !postBody && isWebviewGuestWebContents(source) && (pf.noopener || nav !== null);
  const restricted = nav?.sandboxed || gesture.hasRestrictedSandbox(source.mainFrame, nav?.frame);
  const preserveSandbox = noOpener && restricted;
  const suppressReferrer = pf.noreferrer || nav?.suppressReferrer === true;
  return {
    // Exclude POST (drops body and Lax/Strict CSRF checks); Electron loadURL has no initiator option for GET.
    isGuestNoOpener: noOpener && !preserveSandbox,
    preserveSandbox,
    suppressReferrer,
    httpReferrer: resolveBrowserPopupHttpReferrer(
      input.referrer,
      suppressReferrer
    ),
    parsedFeatures: pf
  };
}
function buildManagedGuestChildPopupResponse(input) {
  const { guest, showWhenAppActive: showWhenAppActive2, shownToViewers, noOpener } = input;
  const hidden = shownToViewers ? { show: false } : {};
  const safe = input.baseOptions ?? { ...SAFE_POPUP_WINDOW_OPTIONS, ...hidden };
  if (noOpener.isGuestNoOpener) {
    input.onDirectStart?.();
    const { noopener: _n, noreferrer: _r, ...bounds } = noOpener.parsedFeatures;
    const webPreferences = {
      ...SAFE_POPUP_WINDOW_OPTIONS.webPreferences,
      session: guest.session
    };
    const { httpReferrer } = noOpener;
    const base = input.baseOptions ?? { ...safe, webPreferences };
    const init = httpReferrer ? { initialLoadOptions: { httpReferrer } } : {};
    const placed = { ...base, ...bounds, openerPage: guest };
    const opts = {
      ...placed,
      showWhenAppActive: showWhenAppActive2,
      loadInitialUrl: true,
      ...init
    };
    const open = input.openDirect ?? ((o) => void (input.hasOwner() && input.createChildWindow(o)));
    setImmediate(() => {
      try {
        void (!guest.isDestroyed() && open(opts));
      } finally {
        input.onDirectSettled?.();
      }
    });
    return { action: "deny" };
  }
  void (noOpener.preserveSandbox && markBrowserSessionGuestPartitionPoisoned(guest.session));
  const openAsTab = (o, allowTab = true) => {
    const child = o.nativeWindow?.webContents ?? o.webContents;
    const noOp = isWebviewGuestWebContents(guest) && child?.opener === null;
    void (noOp && markBrowserSessionGuestPartitionPoisoned(guest.session));
    const ok = allowTab && !noOpener.preserveSandbox;
    const tab = ok && input.tryOpenAsTabWithoutOpener?.(popupChildOpener(o));
    return tab ? discardPopupChildWindow(o, input.url) : null;
  };
  if (isNativeBrowserPopupRequest(input)) {
    const canConvertToTab = input.nativeOpensAsTab !== false && !noOpener.preserveSandbox && Boolean(input.tryOpenAsTabWithoutOpener);
    return allowNativeBrowserPopup({
      opener: guest,
      options: safe,
      background: input.disposition === "background-tab",
      showWhenAppActive: showWhenAppActive2,
      deferShow: canConvertToTab,
      canPresent: input.hasOwner,
      onCreated: (o) => openAsTab(o, input.nativeOpensAsTab !== false) ?? input.createChildWindow(o)
    });
  }
  const childOpts = (o) => {
    const webPreferences = { ...o.webPreferences, session: guest.session };
    const placed = { ...o, openerPage: guest };
    return input.baseOptions ? placed : { ...placed, ...hidden, showWhenAppActive: showWhenAppActive2, webPreferences };
  };
  return {
    action: "allow",
    overrideBrowserWindowOptions: input.baseOptions ?? SAFE_POPUP_WINDOW_OPTIONS,
    createWindow: (o) => openAsTab(o) ?? input.createChildWindow(childOpts(o))
  };
}

// main/browser/guest-lifecycle/popups/browser-page-initiated-tab-budget.ts
var MAX_PAGE_INITIATED_TABS_PER_WINDOW = 4;
var PAGE_INITIATED_TAB_WINDOW_MS = 2e3;
function createPageInitiatedTabBudget(maxPerWindow = MAX_PAGE_INITIATED_TABS_PER_WINDOW, windowMs = PAGE_INITIATED_TAB_WINDOW_MS) {
  let grants = [];
  return {
    tryConsume: (now) => {
      grants = grants.filter((grantedAt) => now - grantedAt < windowMs);
      if (grants.length >= maxPerWindow) {
        return false;
      }
      grants.push(now);
      return true;
    }
  };
}

// main/browser/guest-lifecycle/popups/browser-popup-new-tab-intent.ts
function isUnnamedBrowserPopupFrame(frameName) {
  return frameName === "" || frameName.toLowerCase() === "_blank";
}
function isNewBrowserTabPopupIntent(details) {
  return isBrowserTabPopupRequest(details) && !isBlankBrowserPopupUrl(details.url) && !isOAuthAuthorizationUrl(details.url);
}
function isSystemBrowserChordPopupRequest(details, observed) {
  return !details.postBody && observed?.byAgent === false && observed.systemBrowserChord && details.disposition === "foreground-tab";
}
function waitsForPopupOpener(details, observed, options) {
  const canPresentPopup = observed?.fromThisDesktop === true || options?.allowViewerPopup === true && observed !== null;
  return canPresentPopup && (details.disposition === "foreground-tab" || details.disposition === "new-window") && isNewBrowserTabPopupIntent(details) && normalizeBrowserPopupUrl(details.url) !== null;
}
function isBrowserTabPopupRequest(details, allowNamedOpenerlessTab = false) {
  const allowedFrame = isUnnamedBrowserPopupFrame(details.frameName) || allowNamedOpenerlessTab && !isOAuthAuthorizationUrl(details.url);
  return allowedFrame && (details.disposition === "foreground-tab" || details.disposition === "background-tab" || details.disposition === "new-window" && !hasExplicitBrowserPopupWindowFeatures(details.features)) && !details.postBody;
}
function shouldAnswerPopupAsBrowserTab(details, observed, childOpener, options) {
  return childOpener === void 0 ? isNewBrowserTabPopupIntent(details) && !waitsForPopupOpener(details, observed, options) : childOpener === null && isBrowserTabPopupRequest(details, options?.allowNamedOpenerlessTab);
}
function isBlankBrowserPopupUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "about:" && url.pathname === "blank" && url.search === "";
  } catch {
    return false;
  }
}
function normalizeBrowserPopupUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  try {
    const url = new URL(rawUrl);
    return url.protocol === "https:" || url.protocol === "http:" || isBlankBrowserPopupUrl(rawUrl) ? url.href : null;
  } catch {
    return null;
  }
}
function isOAuthAuthorizationUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return false;
    }
    const params = url.searchParams;
    if (!params.get("client_id")?.trim() || !params.get("redirect_uri")?.trim()) {
      return false;
    }
    const responseTypes = params.get("response_type")?.trim().split(/\s+/) ?? [];
    if (responseTypes.length === 1 && responseTypes[0] === "none") {
      return true;
    }
    return responseTypes.length > 0 && new Set(responseTypes).size === responseTypes.length && responseTypes.every(
      (type) => type === "code" || type === "token" || type === "id_token"
    );
  } catch {
    return false;
  }
}

// main/browser/guest-lifecycle/prompts/browser-external-app-launch.ts
var import_electron7 = require("electron");

// shared/browser/site-settings/browser-site-permission.ts
var BROWSER_SITE_PERMISSIONS = [
  "camera",
  "microphone",
  "location",
  "notifications",
  "clipboard",
  "midi",
  "window-management",
  "idle-detection",
  "local-network"
];
var BROWSER_SITE_PERMISSION_LOCAL_FILES_ORIGIN = "file://";
var EXTERNAL_APP_PERMISSION_PREFIX = "external-app:";
var URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;
function browserExternalAppPermission(scheme) {
  return `${EXTERNAL_APP_PERMISSION_PREFIX}${scheme}`;
}
function isBrowserExternalAppPermission(value) {
  return typeof value === "string" && value.startsWith(EXTERNAL_APP_PERMISSION_PREFIX) && URL_SCHEME_RE.test(value.slice(EXTERNAL_APP_PERMISSION_PREFIX.length));
}
function isBrowserSitePermission(value) {
  return BROWSER_SITE_PERMISSIONS.some((permission) => permission === value);
}
function isBrowserSitePermissionDecision(value) {
  return value === "allow" || value === "block";
}
function isBrowserSitePermissionKey(value) {
  return isBrowserSitePermission(value) || isBrowserExternalAppPermission(value);
}
function isValidBrowserSitePermissionDecision(permission, decision) {
  return isBrowserSitePermission(permission) ? isBrowserSitePermissionDecision(decision) : decision === "allow";
}

// main/browser/site-settings/browser-profile-site-store.ts
var import_node_fs3 = require("node:fs");
var import_node_path3 = require("node:path");

// shared/secure-storage/secure-file.ts
var import_node_crypto3 = require("node:crypto");
var import_node_fs2 = require("node:fs");
var import_node_path2 = require("node:path");

// shared/file-write/windows-retry-file-operations.ts
var import_node_fs = require("node:fs");
var DEFAULT_ATTEMPTS = 6;
function renameFileWithWindowsRetry(source, target) {
  runFileOperationWithWindowsRetry(() => (0, import_node_fs.renameSync)(source, target));
}
function copyFileWithWindowsRetry(source, target) {
  runFileOperationWithWindowsRetry(() => (0, import_node_fs.copyFileSync)(source, target));
}
function runFileOperationWithWindowsRetry(operation) {
  for (let attempt = 1; ; attempt++) {
    try {
      operation();
      return;
    } catch (error) {
      if (shouldRetryFileOperation(error, attempt)) {
        sleepSync(attempt * 50);
        continue;
      }
      throw error;
    }
  }
}
function shouldRetryFileOperation(error, attempt, attempts = DEFAULT_ATTEMPTS) {
  return process.platform === "win32" && attempt < attempts && error instanceof Error && "code" in error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY");
}
var sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

// shared/secure-storage/secure-file.ts
function writeSecureFile(targetPath, contents) {
  (0, import_node_fs2.mkdirSync)((0, import_node_path2.dirname)(targetPath), { recursive: true, mode: 448 });
  const tmpFile = `${targetPath}.${process.pid}.${(0, import_node_crypto3.randomBytes)(4).toString("hex")}.tmp`;
  try {
    (0, import_node_fs2.writeFileSync)(tmpFile, contents, { mode: 384, flush: true });
    (0, import_node_fs2.chmodSync)(tmpFile, 384);
    renameFileWithWindowsRetry(tmpFile, targetPath);
  } catch (error) {
    (0, import_node_fs2.rmSync)(tmpFile, { force: true });
    throw error;
  }
}

// main/browser/site-settings/browser-profile-site-store.ts
function createBrowserProfileSiteStore({
  fileName,
  description,
  parseEntry
}) {
  let filePath = null;
  let cached = null;
  const storePath = () => {
    if (!filePath) {
      throw new Error(`${fileName} is not configured`);
    }
    return filePath;
  };
  const parse2 = (raw) => {
    const parsed = JSON.parse(raw);
    const stored = {};
    if (!parsed || typeof parsed !== "object" || !("profiles" in parsed)) {
      return stored;
    }
    const { profiles } = parsed;
    if (!profiles || typeof profiles !== "object") {
      return stored;
    }
    for (const [profileId, sites] of Object.entries(profiles)) {
      if (!sites || typeof sites !== "object") {
        continue;
      }
      const parsedSites = {};
      for (const [site, value] of Object.entries(sites)) {
        const entry = parseEntry(value, site);
        if (entry !== null) {
          parsedSites[site] = entry;
        }
      }
      stored[profileId] = parsedSites;
    }
    return stored;
  };
  const load = () => {
    let path;
    try {
      path = storePath();
    } catch {
      return {};
    }
    if (cached?.path === path) {
      return cached.sites;
    }
    let sites = {};
    try {
      sites = parse2((0, import_node_fs3.readFileSync)(path, "utf-8"));
    } catch {
    }
    cached = { path, sites };
    return sites;
  };
  const persist = (sites) => {
    try {
      const path = storePath();
      cached = { path, sites };
      writeSecureFile(
        path,
        `${JSON.stringify({ version: 1, profiles: sites }, null, 2)}
`
      );
    } catch (error) {
      console.error(`[browser] Could not save ${description}:`, error);
    }
  };
  return {
    configure: (profileDirectory) => {
      filePath = (0, import_node_path3.join)(profileDirectory, fileName);
    },
    get: (profileId, site) => load()[profileId]?.[site],
    set: (profileId, site, entry) => {
      const stored = load();
      const sites = { ...stored[profileId] };
      if (entry === null) {
        delete sites[site];
      } else {
        sites[site] = entry;
      }
      persist({ ...stored, [profileId]: sites });
    },
    list: (profileId) => Object.entries(load()[profileId] ?? {}).sort(
      ([a], [b]) => a.localeCompare(b)
    )
  };
}

// main/browser/site-settings/permissions/browser-site-permission-store.ts
var BROWSER_SITE_PERMISSIONS_FILE_NAME = "browser-site-permissions.json";
function parseSiteDecisions(value) {
  const decisions = {};
  if (value && typeof value === "object") {
    for (const [permission, decision] of Object.entries(value)) {
      if (isBrowserSitePermissionKey(permission) && isValidBrowserSitePermissionDecision(permission, decision)) {
        decisions[permission] = decision;
      }
    }
  }
  return Object.keys(decisions).length > 0 ? decisions : null;
}
var store = createBrowserProfileSiteStore({
  fileName: BROWSER_SITE_PERMISSIONS_FILE_NAME,
  description: "site permissions",
  parseEntry: parseSiteDecisions
});
function configureBrowserSitePermissionStore(profileDirectory) {
  store.configure(profileDirectory);
}
function getBrowserSitePermissionDecision(profileId, origin, permission) {
  return store.get(profileId, origin)?.[permission];
}
function setBrowserSitePermissionDecisions(profileId, origin, permissions, decision) {
  const current2 = store.get(profileId, origin);
  if (permissions.every(
    (permission) => (current2?.[permission] ?? null) === decision
  )) {
    return;
  }
  const decisions = { ...current2 };
  for (const permission of permissions) {
    if (decision) {
      decisions[permission] = decision;
    } else {
      delete decisions[permission];
    }
  }
  store.set(
    profileId,
    origin,
    Object.keys(decisions).length > 0 ? decisions : null
  );
}
function listBrowserSitePermissions(profileId) {
  return store.list(profileId).map(([origin, decisions]) => ({ origin, decisions }));
}

// main/browser/site-settings/permissions/browser-site-permission-memory.ts
function savedBrowserSitePermissions(profileId) {
  return {
    get: (origin, permission) => getBrowserSitePermissionDecision(profileId, origin, permission),
    set: (origin, permissions, decision) => setBrowserSitePermissionDecisions(
      profileId,
      origin,
      permissions,
      decision
    )
  };
}
var memoryBySession = /* @__PURE__ */ new WeakMap();
function registerBrowserSessionSitePermissions(sess, memory) {
  memoryBySession.set(sess, memory);
}
function browserSessionSitePermissions(sess) {
  return memoryBySession.get(sess) ?? null;
}

// main/browser/guest-lifecycle/prompts/browser-page-prompts.ts
var import_node_crypto4 = require("node:crypto");

// main/browser/guest-lifecycle/prompts/browser-page-prompt-quiet.ts
var quietContents = /* @__PURE__ */ new Set();
function isBrowserPagePromptQuiet(contents) {
  return quietContents.has(contents.id);
}
function quietBrowserPagePrompts(contents) {
  const { id } = contents;
  if (contents.isDestroyed() || quietContents.has(id)) {
    return;
  }
  quietContents.add(id);
  const release = () => {
    quietContents.delete(id);
    stopWatchingInput();
    try {
      contents.off("did-start-navigation", onNavigation);
      contents.off("destroyed", release);
    } catch {
    }
  };
  const onNavigation = (details) => {
    if (details.isMainFrame && !details.initiator) {
      release();
    }
  };
  const stopWatchingInput = onActivatingBrowserGuestInput(contents, release);
  contents.on("did-start-navigation", onNavigation);
  contents.once("destroyed", release);
}

// main/browser/guest-lifecycle/prompts/browser-page-prompts.ts
var BROWSER_PAGE_PROMPT_TIMEOUT_MS = 12e4;
var pendingPrompts = /* @__PURE__ */ new Map();
function browserPagePromptOrigin(rawUrl) {
  if (!rawUrl) {
    return null;
  }
  try {
    const { origin } = new URL(rawUrl);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}
function browserSitePermissionOrigin(rawUrl) {
  return rawUrl?.startsWith("file:") ? BROWSER_SITE_PERMISSION_LOCAL_FILES_ORIGIN : browserPagePromptOrigin(rawUrl);
}
function takePending(requestId) {
  const pending = pendingPrompts.get(requestId);
  if (!pending) {
    return null;
  }
  clearTimeout(pending.timer);
  for (const unwatch of pending.unwatch) {
    unwatch();
  }
  pendingPrompts.delete(requestId);
  return pending;
}
function bindSettle(parseAnswer, settle) {
  return (value) => settle(value === null ? null : parseAnswer(value) ?? null);
}
async function runSettles(pending, answer) {
  const results = await Promise.all(
    pending.settles.map(async (settle) => {
      try {
        return await settle(answer);
      } catch (error) {
        console.warn(`[browser] ${pending.kind} prompt answer failed:`, error);
        return "failed";
      }
    })
  );
  return results.includes("failed") ? "failed" : "answered";
}
function closePrompt(requestId, quiet) {
  const pending = takePending(requestId);
  if (!pending) {
    return;
  }
  try {
    getBrowserGuestHost().send("browser://page-prompt-closed", { requestId });
  } catch {
  }
  if (quiet) {
    quietBrowserPagePrompts(pending.requester);
  }
  void runSettles(pending, null);
}
function closeWhenGone(requestId, contents, { orNavigates }) {
  const close = () => closePrompt(requestId, false);
  contents.on("destroyed", close);
  contents.on("render-process-gone", close);
  if (orNavigates) {
    contents.on("did-navigate", close);
  }
  return () => {
    try {
      contents.off("destroyed", close);
      contents.off("render-process-gone", close);
      contents.off("did-navigate", close);
    } catch {
    }
  };
}
function openBrowserPagePrompt(args) {
  const { requester, target } = args;
  if (!target || requester.isDestroyed() || target.renderer.isDestroyed()) {
    return "no-window";
  }
  if (isBrowserPagePromptQuiet(requester)) {
    return "refused";
  }
  for (const pending of pendingPrompts.values()) {
    const samePage = pending.requester.id === requester.id || !pending.standaloneWindow && !target.standaloneWindow && pending.browserPageId === target.browserPageId;
    if (!samePage) {
      continue;
    }
    if (args.coalesceKey !== void 0 && pending.requester.id === requester.id && pending.kind === args.kind && pending.coalesceKey === args.coalesceKey) {
      pending.settles.push(bindSettle(args.parseAnswer, args.settle));
      return "prompting";
    }
    return "refused";
  }
  const requestId = (0, import_node_crypto4.randomUUID)();
  pendingPrompts.set(requestId, {
    kind: args.kind,
    coalesceKey: args.coalesceKey,
    requester,
    ...target,
    parseAnswer: args.parseAnswer,
    settles: [bindSettle(args.parseAnswer, args.settle)],
    timer: setTimeout(
      () => closePrompt(requestId, true),
      BROWSER_PAGE_PROMPT_TIMEOUT_MS
    ),
    unwatch: [
      closeWhenGone(requestId, requester, { orNavigates: true }),
      closeWhenGone(requestId, target.renderer, { orNavigates: false })
    ]
  });
  getBrowserGuestHost().send("browser://page-prompt", {
    requestId,
    tabId: target.standaloneWindow ? null : target.browserPageId,
    kind: args.kind,
    details: args.details()
  });
  return "prompting";
}
async function respondToBrowserPagePrompt(sender, response) {
  if (!response || typeof response.requestId !== "string") {
    return "rejected";
  }
  const pending = pendingPrompts.get(response.requestId);
  if (!pending || pending.renderer.id !== sender.id) {
    return "rejected";
  }
  return answerPending(response, pending);
}
async function answerPending(response, pending) {
  const answer = response.answer === null ? null : pending.parseAnswer(response.answer);
  if (answer === void 0) {
    return "rejected";
  }
  takePending(response.requestId);
  if (answer === null) {
    quietBrowserPagePrompts(pending.requester);
  }
  return runSettles(pending, response.answer);
}

// main/browser/guest-lifecycle/prompts/browser-external-app-launch.ts
var NEVER_EXTERNAL_APP_PROTOCOLS = /* @__PURE__ */ new Set([
  "about:",
  "afp:",
  "blob:",
  "chrome:",
  // Berth's own page; the built-in browser must never nest it.
  "berth-app:",
  "chrome-extension:",
  "data:",
  "devtools:",
  "disk:",
  "disks:",
  "file:",
  "filesystem:",
  "hcp:",
  "http:",
  "https:",
  "ie.http:",
  "javascript:",
  "ms-help:",
  "nntp:",
  "res:",
  "shell:",
  "vbscript:",
  "view-source:",
  "vnd.ms.radio:"
]);
function toBrowserExternalAppUrl(rawUrl) {
  if (!rawUrl) {
    return null;
  }
  try {
    const url = new URL(rawUrl);
    return NEVER_EXTERNAL_APP_PROTOCOLS.has(url.protocol) ? null : url;
  } catch {
    return null;
  }
}
function externalAppName(url) {
  if (process.platform === "linux") {
    return null;
  }
  try {
    return import_electron7.app.getApplicationNameForProtocol(url) || null;
  } catch {
    return null;
  }
}
function initiatingFrameUrl(frame) {
  try {
    return frame && !frame.isDestroyed() ? frame.url : null;
  } catch {
    return null;
  }
}
async function launchExternalApp(url) {
  try {
    await import_electron7.shell.openExternal(url);
    return void 0;
  } catch (error) {
    console.warn("[browser] Could not open link in another app:", error);
    return "failed";
  }
}
function isRememberableSite(site) {
  if (site === BROWSER_SITE_PERMISSION_LOCAL_FILES_ORIGIN) {
    return true;
  }
  try {
    const { protocol, hostname } = new URL(site);
    return protocol === "https:" || protocol === "http:" && isEligibleLocalCertificateHost(hostname);
  } catch {
    return false;
  }
}
function pageUrl(contents) {
  try {
    return contents.getURL();
  } catch {
    return null;
  }
}
function hasExternalAppHandler(url) {
  try {
    return import_electron7.app.getApplicationNameForProtocol(url) !== "";
  } catch {
    return false;
  }
}
var lastLaunch = /* @__PURE__ */ new WeakMap();
function desktopUserClickStartedAt(guest, now) {
  const input = getLastBrowserGuestInputInSession(guest.session);
  return input && !input.byAgent && input.guestWebContentsId === guest.id && isRecentBrowserGuestInput(input.at, now) ? input.startedAt : null;
}
function requestBrowserExternalAppLaunch(args) {
  const { requester, target } = args;
  const url = toBrowserExternalAppUrl(args.rawUrl);
  if (!url || requester.isDestroyed()) {
    return false;
  }
  const scheme = url.protocol.slice(0, -1);
  const origin = browserPagePromptOrigin(args.requestingUrl());
  const site = origin ?? (args.pageInitiated === false ? null : browserSitePermissionOrigin(pageUrl(requester)));
  const memory = target && site && isRememberableSite(site) ? browserSessionSitePermissions(requester.session) : null;
  const rememberSite = memory ? site : null;
  const permission = browserExternalAppPermission(scheme);
  const prompt = () => openBrowserPagePrompt({
    kind: "external-app",
    requester,
    target,
    details: () => ({
      appName: externalAppName(url.href),
      scheme,
      origin,
      rememberSite
    }),
    parseAnswer: (value) => value === true || value === "always" ? value : void 0,
    settle: (answer) => {
      if (!answer) {
        return void 0;
      }
      if (answer === "always" && rememberSite) {
        memory?.set(rememberSite, [permission], "allow");
      }
      const answeredAt = Date.now();
      lastLaunch.set(requester, {
        at: answeredAt,
        clicksSpentUntil: answeredAt
      });
      return launchExternalApp(url.href);
    }
  });
  if (rememberSite && memory?.get(rememberSite, permission) === "allow") {
    const now = Date.now();
    const previous = lastLaunch.get(requester);
    const clickAt = desktopUserClickStartedAt(requester, now);
    const clickSpent = clickAt !== null && previous !== void 0 && clickAt <= previous.clicksSpentUntil;
    if (clickAt !== null && !clickSpent) {
      if (hasExternalAppHandler(url.href)) {
        lastLaunch.set(requester, {
          at: now,
          clicksSpentUntil: now + BROWSER_GUEST_INPUT_GESTURE_WINDOW_MS
        });
        void launchExternalApp(url.href).then((result) => {
          if (result === "failed") {
            prompt();
          }
        });
        return true;
      }
    } else if (clickSpent && isRecentBrowserGuestInput(previous.at, now)) {
      return true;
    }
  }
  const opening = prompt();
  return opening !== "no-window";
}

// main/browser/guest-lifecycle/manager/browser-manager.ts
var BrowserManager = class {
  popupOwners = /* @__PURE__ */ new Map();
  tabBudgets = /* @__PURE__ */ new Map();
  /** 标签里的网页；它开出的小窗口沿用同一套规则。 */
  attachGuest(guest) {
    const guestId = guest.id;
    this.installPopupPolicy(guest);
    this.installExternalAppLinks(guest);
    guest.once("destroyed", () => {
      this.popupOwners.delete(guestId);
      this.tabBudgets.delete(guestId);
    });
  }
  resolvePagePromptTarget(guest) {
    const owner = this.ownerOf(guest.id);
    const renderer = getBrowserGuestHost().renderer();
    return owner && renderer ? {
      browserPageId: owner.tabId,
      renderer,
      standaloneWindow: owner.rootGuestId !== guest.id
    } : null;
  }
  requestExternalAppLaunch(guest, rawUrl, requestingUrl, pageInitiated) {
    return requestBrowserExternalAppLaunch({
      requester: guest,
      target: this.resolvePagePromptTarget(guest),
      rawUrl,
      requestingUrl,
      pageInitiated
    });
  }
  ownerOf(guestId) {
    const host2 = getBrowserGuestHost();
    const tabId = host2.tabIdOf(guestId);
    if (tabId) return { tabId, rootGuestId: guestId };
    const owner = this.popupOwners.get(guestId);
    return owner && host2.guestIdOf(owner.tabId) === owner.rootGuestId ? owner : null;
  }
  /** `mailto:`、`zoommtg:` 之类的跳转：先问用户，再交给系统里的应用。 */
  installExternalAppLinks(guest) {
    const guard = (event, url) => {
      if (/^(about:blank|blob:https?:)/.test(url)) return;
      if (getBrowserGuestHost().isUrlAllowed(url)) return;
      event.preventDefault();
      this.requestExternalAppLaunch(
        guest,
        url,
        () => initiatingFrameUrl(event.initiator),
        Boolean(event.initiator)
      );
    };
    guest.on("will-navigate", guard);
    guest.on("will-redirect", (event, url, _inPlace, isMainFrame) => {
      if (isMainFrame) guard(event, url);
    });
  }
  installPopupPolicy(guest) {
    const gesture = trackBrowserGuestInputGesture(guest);
    guest.once("destroyed", () => gesture.dispose());
    guest.on("did-create-window", (window2) => {
      if (isRejectedNativeBrowserPopup(window2)) return;
      this.attachPopup(window2.webContents, this.ownerOf(guest.id));
    });
    guest.setWindowOpenHandler(
      ({ url, frameName, disposition, postBody, features, referrer }) => {
        const observed = gesture.consume();
        if (normalizeExternalBrowserUrl(url) && !getBrowserGuestHost().isUrlAllowed(url)) {
          return { action: "deny" };
        }
        const request = {
          url,
          frameName,
          disposition,
          postBody,
          features
        };
        const noOpener = resolveGuestNoOpenerPopup({
          source: guest,
          gesture,
          ...request,
          referrer
        });
        const externalUrl = normalizeExternalBrowserUrl(url);
        if (externalUrl && isSystemBrowserChordPopupRequest(request, observed)) {
          void import_electron8.shell.openExternal(externalUrl).catch((error) => {
            console.warn("[browser] could not open the system browser:", error);
          });
          return { action: "deny" };
        }
        if (!noOpener.preserveSandbox && this.openNewTabPopup(
          guest,
          request,
          observed,
          noOpener.isGuestNoOpener ? null : void 0
        )) {
          return { action: "deny" };
        }
        if (this.ownerOf(guest.id) && normalizeBrowserPopupUrl(url) !== null) {
          return buildManagedGuestChildPopupResponse({
            guest,
            url,
            frameName,
            disposition,
            features,
            referrer,
            noOpener,
            // Only the desktop user's own click may bring a popup forward; agents and late opens wait.
            showWhenAppActive: observed?.byAgent !== false,
            hasOwner: () => this.ownerOf(guest.id) !== null,
            tryOpenAsTabWithoutOpener: (childOpener) => this.openNewTabPopup(guest, request, observed, childOpener),
            createChildWindow: (options) => this.createPopupWindow(guest, url, options)
          });
        }
        this.requestExternalAppLaunch(guest, url, () => referrer.url || null);
        return { action: "deny" };
      }
    );
  }
  /**
   * Answers a new-tab request as a tab; false leaves opener-dependent requests to a child window.
   * Once Chromium has created the child, pass its `childOpener`: only a child without one becomes a tab.
   */
  openNewTabPopup(guest, request, observed, childOpener) {
    const owner = this.ownerOf(guest.id);
    const url = normalizeExternalBrowserUrl(request.url);
    if (!owner || !url || !shouldAnswerPopupAsBrowserTab(request, observed, childOpener, {
      allowNamedOpenerlessTab: childOpener === null
    })) {
      return false;
    }
    if (!observed && !this.tryConsumeTab(owner.rootGuestId)) return true;
    getBrowserGuestHost().send("browser://open-tab", {
      url,
      background: request.disposition === "background-tab"
    });
    return true;
  }
  tryConsumeTab(rootGuestId) {
    const budget = this.tabBudgets.get(rootGuestId) ?? createPageInitiatedTabBudget();
    this.tabBudgets.set(rootGuestId, budget);
    return budget.tryConsume(Date.now());
  }
  attachPopup(contents, owner) {
    if (!owner) return false;
    if (this.popupOwners.has(contents.id)) return true;
    this.popupOwners.set(contents.id, owner);
    this.attachGuest(contents);
    getBrowserGuestHost().onPopup(contents);
    return true;
  }
  createPopupWindow(opener, targetUrl, options) {
    const popup = openPopupWithOriginBar(
      options,
      targetUrl,
      (contents) => this.attachPopup(
        contents,
        opener.isDestroyed() || contents.session !== opener.session ? null : this.ownerOf(opener.id)
      )
    );
    const closeWithOpener = () => popup.close();
    opener.once("destroyed", closeWithOpener);
    popup.onClosed(() => {
      if (!opener.isDestroyed()) opener.off("destroyed", closeWithOpener);
    });
    return popup.contentWebContents;
  }
};
var browserManager = new BrowserManager();

// main/browser/guest-lifecycle/prompts/browser-http-auth-prompt.ts
function parseCredentials(value) {
  if (typeof value === "object" && value !== null && "username" in value && "password" in value && typeof value.username === "string" && typeof value.password === "string") {
    return { username: value.username, password: value.password };
  }
  return void 0;
}
function handleBrowserGuestLogin(event, guest, details, authInfo, callback) {
  const origin = browserPagePromptOrigin(details.url);
  if (authInfo.isProxy || !guest || guest.isDestroyed() || !origin) {
    return;
  }
  if (!details.isRequestForNavigation && origin !== browserPagePromptOrigin(guest.getURL())) {
    return;
  }
  const opening = openBrowserPagePrompt({
    kind: "http-auth",
    requester: guest,
    target: browserManager.resolvePagePromptTarget(guest),
    details: () => ({ origin, retry: !details.firstAuthAttempt }),
    // Coalesce protected resources sharing one challenge.
    coalesceKey: `${origin} ${authInfo.scheme} ${authInfo.realm}`,
    parseAnswer: parseCredentials,
    settle: (credentials) => {
      if (credentials) {
        callback(credentials.username, credentials.password);
      } else {
        callback();
      }
    }
  });
  if (opening === "prompting") {
    event.preventDefault();
  }
}

// main/browser/webauthn/browser-webauthn-access.ts
var LOCALHOST_HOSTNAMES = /* @__PURE__ */ new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
function isSecureBrowserOrigin(rawOrigin) {
  if (!rawOrigin) {
    return false;
  }
  try {
    const origin = new URL(rawOrigin);
    return origin.protocol === "https:" || LOCALHOST_HOSTNAMES.has(origin.hostname);
  } catch {
    return false;
  }
}
function allowsBrowserWebAuthnPermission(permission, details) {
  return permission === "hid" && isSecureBrowserOrigin(details?.securityOrigin);
}

// main/browser/site-settings/permissions/browser-media-access.ts
var import_electron9 = require("electron");
function requestedMediaTypes(details) {
  return new Set(details?.mediaTypes ?? []);
}
function hasSystemMediaAccess(mediaType) {
  if (process.platform !== "darwin") {
    return true;
  }
  if (mediaType === "audio") {
    return import_electron9.systemPreferences.getMediaAccessStatus("microphone") === "granted";
  }
  if (mediaType === "video") {
    return import_electron9.systemPreferences.getMediaAccessStatus("camera") === "granted";
  }
  return false;
}
async function requestSystemMediaAccess(details) {
  if (process.platform !== "darwin") {
    return true;
  }
  const mediaTypes = requestedMediaTypes(details);
  if (mediaTypes.size === 0) {
    return false;
  }
  if (mediaTypes.has("audio")) {
    const granted = await import_electron9.systemPreferences.askForMediaAccess("microphone");
    if (!granted) {
      return false;
    }
  }
  if (mediaTypes.has("video")) {
    const granted = await import_electron9.systemPreferences.askForMediaAccess("camera");
    if (!granted) {
      return false;
    }
  }
  return true;
}

// main/browser/site-settings/permissions/browser-session-permission-policy.ts
var AUTO_GRANTED_BROWSER_PERMISSIONS = /* @__PURE__ */ new Set([
  "fullscreen",
  "clipboard-sanitized-write",
  // Chromium requests this even though Electron's permission union omits it.
  "persistent-storage",
  // Chromium still requires user activation for pointer lock.
  "pointerLock",
  // Match Orca's unpartitioned third-party cookie policy; request and check must agree.
  // This also grants unpartitioned localStorage/IndexedDB handles, unlike ambient globals.
  // Revisit if partitioning becomes configurable: Electron does not persist a STORAGE_ACCESS grant.
  "storage-access"
]);
function isAutoGrantedBrowserSessionPermission(permission) {
  return AUTO_GRANTED_BROWSER_PERMISSIONS.has(permission);
}
var SITE_PERMISSION_BY_ELECTRON_PERMISSION = {
  geolocation: "location",
  notifications: "notifications",
  "clipboard-read": "clipboard",
  midi: "midi",
  midiSysex: "midi",
  "window-management": "window-management",
  "idle-detection": "idle-detection",
  // Chromium 150 asks loopback-network for 127.0.0.1; local-network-access is the legacy name.
  "local-network-access": "local-network",
  "local-network": "local-network",
  "loopback-network": "local-network"
};
var SITE_PERMISSION_BY_MEDIA_TYPE = {
  video: "camera",
  audio: "microphone"
};
function browserSitePermissionsFor(permission, mediaTypes) {
  if (permission === "media") {
    const requested = new Set(
      (mediaTypes ?? []).map((type) => SITE_PERMISSION_BY_MEDIA_TYPE[type])
    );
    return BROWSER_SITE_PERMISSIONS.filter(
      (sitePermission2) => requested.has(sitePermission2)
    );
  }
  const sitePermission = SITE_PERMISSION_BY_ELECTRON_PERMISSION[permission];
  return sitePermission ? [sitePermission] : null;
}

// main/browser/site-settings/permissions/browser-site-permission-prompt.ts
function browserSitePermissionRequestingOrigin(contents, details) {
  if (details.isMainFrame !== false || !details.requestingUrl) {
    return contents.getURL();
  }
  try {
    const origins = new Set(
      contents.mainFrame.framesInSubtree.filter((frame) => frame.url === details.requestingUrl).map((frame) => frame.origin)
    );
    return origins.size === 1 ? [...origins][0] : null;
  } catch {
    return null;
  }
}
function answeringSite({ pageUrl: pageUrl2, frameOrigin }, permissions) {
  const pageOrigin = browserSitePermissionOrigin(pageUrl2);
  if (!permissions.includes("notifications")) {
    return { origin: pageOrigin, mayAsk: true };
  }
  const origin = browserSitePermissionOrigin(frameOrigin);
  return { origin, mayAsk: origin === pageOrigin };
}
function isBrowserSitePermissionAllowed(args) {
  const { origin } = answeringSite(args.source, args.permissions);
  return origin !== null && args.permissions.length > 0 && args.permissions.every(
    (permission) => args.memory.get(origin, permission) === "allow"
  );
}
function decideBrowserSitePermissions(args) {
  const { requester, memory, permissions } = args;
  const { origin, mayAsk } = answeringSite(
    { pageUrl: requester.getURL(), frameOrigin: args.frameOrigin },
    permissions
  );
  if (origin === null || permissions.length === 0) {
    return Promise.resolve(false);
  }
  const decisions = permissions.map(
    (permission) => memory.get(origin, permission)
  );
  if (decisions.includes("block")) {
    return Promise.resolve(false);
  }
  const unanswered = permissions.filter(
    (_, index) => decisions[index] === void 0
  );
  if (unanswered.length === 0) {
    return Promise.resolve(true);
  }
  if (!mayAsk) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const opening = openBrowserPagePrompt({
      kind: "site-permission",
      requester,
      target: browserManager.resolvePagePromptTarget(requester),
      details: () => ({ origin, permissions: unanswered }),
      // Coalesce repeated requests until the user answers.
      coalesceKey: `${origin} ${unanswered.join(" ")}`,
      parseAnswer: (value) => isBrowserSitePermissionDecision(value) ? value : void 0,
      settle: (decision) => {
        if (decision) {
          memory.set(origin, unanswered, decision);
        }
        resolve(decision === "allow");
      }
    });
    if (opening !== "prompting") {
      resolve(false);
    }
  });
}
function isLoopbackPage(pageUrl2) {
  try {
    return pageUrl2 !== null && isEligibleLocalCertificateHost(new URL(pageUrl2).hostname);
  } catch {
    return false;
  }
}
var LOCAL_NETWORK = ["local-network"];
function answerBrowserLocalNetworkCheck(args) {
  const { requester, source, memory } = args;
  if (isLoopbackPage(source.pageUrl) || isBrowserSitePermissionAllowed({
    source,
    memory,
    permissions: LOCAL_NETWORK
  })) {
    return true;
  }
  if (requester) {
    decideBrowserSitePermissions({
      requester,
      frameOrigin: source.frameOrigin,
      memory,
      permissions: LOCAL_NETWORK
    }).catch((error) => {
      console.error("[permissions] Local network prompt failed:", error);
    });
  }
  return false;
}

// main/browser/site-settings/permissions/browser-session-permission-handlers.ts
var denyRestrictedFileSystemAccess = (_event, _details, callback) => callback("deny");
function resolvePermissionNoticeUrl(webContents3, details) {
  const requestingUrl = details?.requestingUrl;
  if (!requestingUrl) {
    return webContents3.getURL();
  }
  try {
    return new URL(requestingUrl).origin === "null" ? "" : requestingUrl;
  } catch {
    return "";
  }
}
function installBrowserSessionPermissionHandlers(sess, profileId) {
  const isAutoGranted = (permission) => isAutoGrantedBrowserSessionPermission(permission) || permission === "fileSystem";
  const siteMemory = savedBrowserSitePermissions(profileId);
  registerBrowserSessionSitePermissions(sess, siteMemory);
  sess.on("file-system-access-restricted", denyRestrictedFileSystemAccess);
  sess.setPermissionRequestHandler(
    (webContents3, permission, callback, details) => {
      if (permission === "openExternal" && browserManager.requestExternalAppLaunch(
        webContents3,
        "externalURL" in details ? details.externalURL : void 0,
        () => resolvePermissionNoticeUrl(webContents3, details) || null
      )) {
        callback(false);
        return;
      }
      const mediaRequest = "mediaTypes" in details ? details : void 0;
      const sitePermissions = browserSitePermissionsFor(
        permission,
        mediaRequest?.mediaTypes
      );
      if (!sitePermissions) {
        callback(isAutoGranted(permission));
        return;
      }
      const decide = async () => {
        const allowed = await decideBrowserSitePermissions({
          requester: webContents3,
          frameOrigin: sitePermissions.includes("notifications") ? browserSitePermissionRequestingOrigin(webContents3, details) : null,
          memory: siteMemory,
          permissions: sitePermissions
        });
        if (!allowed || permission !== "media") {
          return allowed;
        }
        const granted = await requestSystemMediaAccess(mediaRequest);
        if (granted) getBrowserGuestHost().onMediaGranted(webContents3);
        return granted;
      };
      void decide().then(callback, (error) => {
        console.error("[permissions] Browser site permission failed:", error);
        callback(false);
      });
    }
  );
  sess.setPermissionCheckHandler(
    (webContents3, permission, requestingOrigin, details) => {
      if (allowsBrowserWebAuthnPermission(permission, details)) {
        return true;
      }
      const sitePermissions = browserSitePermissionsFor(
        permission,
        details?.mediaType ? [details.mediaType] : void 0
      );
      if (sitePermissions) {
        const source = {
          // Service-worker checks have no WebContents; use their requesting origin.
          pageUrl: webContents3?.getURL() ?? requestingOrigin,
          // Checks supply the frame's inherited origin.
          frameOrigin: requestingOrigin
        };
        if (sitePermissions.includes("local-network")) {
          return answerBrowserLocalNetworkCheck({
            requester: webContents3,
            source,
            memory: siteMemory
          });
        }
        return isBrowserSitePermissionAllowed({
          source,
          memory: siteMemory,
          permissions: sitePermissions
        }) && (permission !== "media" || hasSystemMediaAccess(details?.mediaType));
      }
      return isAutoGranted(permission);
    }
  );
}

// main/browser/browser-load-failures.ts
var ERR_ABORTED = -3;
function attachBrowserLoadFailures(guest, host2, certificates) {
  const guestId = guest.id;
  const report = (error) => {
    const tabId = host2.tabIdOf(guestId);
    if (tabId) host2.send("browser://load-error", { tabId, error });
  };
  guest.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    certificates.onMainFrameNavigationStarted(guestId);
    report(null);
  });
  guest.on(
    "did-fail-load",
    (_event, code, description, validatedUrl, isMainFrame) => {
      if (!isMainFrame || code === ERR_ABORTED) return;
      report({ code, description, validatedUrl });
    }
  );
  guest.once("destroyed", () => certificates.onGuestRetired(guestId));
}

// main/browser/browser-page-commands.ts
async function runBrowserPageCommand(command, rawArgs, context) {
  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
  switch (command) {
    case "respondPrompt": {
      const { requestId, answer = null } = args;
      const renderer = context.host.renderer();
      if (typeof requestId !== "string" || !renderer) return "rejected";
      return respondToBrowserPagePrompt(renderer, { requestId, answer });
    }
    case "sitePermissions":
      return listBrowserSitePermissions(context.profileId);
    case "setSitePermission": {
      const { origin, permission, decision } = args;
      if (typeof origin !== "string" || !isBrowserSitePermissionKey(permission) || decision !== null && !isValidBrowserSitePermissionDecision(permission, decision)) {
        throw new Error("Invalid site permission");
      }
      setBrowserSitePermissionDecisions(
        context.profileId,
        origin,
        [permission],
        decision
      );
      return listBrowserSitePermissions(context.profileId);
    }
    case "proceedCertificate": {
      const { tabId, challengeId } = args;
      return typeof tabId === "string" && typeof challengeId === "string" ? context.certificates.proceed(tabId, challengeId) : { ok: false, reason: "missing" };
    }
    default:
      throw new Error(`Unknown browser page command: ${command}`);
  }
}

// main/browser-passwords/browser-password-commands.ts
var import_promises3 = require("node:fs/promises");
var import_node_fs8 = require("node:fs");
var import_node_path8 = require("node:path");
var import_electron12 = require("electron");

// main/browser/cookies/sources/browser-cookie-source-profiles.ts
var import_node_fs4 = require("node:fs");
var import_node_path5 = require("node:path");

// main/browser/cookies/sources/linux-browser-root.ts
var import_promises = require("node:fs/promises");
var import_node_path4 = require("node:path");
async function resolveLinuxBrowserRoot(def) {
  const home = process.env.HOME ?? "";
  const nativeRoot = (0, import_node_path4.join)(
    process.env.XDG_CONFIG_HOME ?? (0, import_node_path4.join)(home, ".config"),
    def.linuxRoot
  );
  const sandboxedRoots = [
    ...def.linuxFlatpakId ? [(0, import_node_path4.join)(home, ".var", "app", def.linuxFlatpakId, "config", def.linuxRoot)] : [],
    ...(def.linuxSnapRoots ?? []).map((root) => (0, import_node_path4.join)(home, root))
  ];
  let newest = null;
  for (const root of [nativeRoot, ...sandboxedRoots]) {
    const mtimeMs = await (0, import_promises.stat)((0, import_node_path4.join)(root, "Local State")).then(
      (info) => info.isFile() ? info.mtimeMs : null,
      () => null
    );
    if (mtimeMs !== null && (!newest || mtimeMs > newest.mtimeMs)) {
      newest = { root, mtimeMs };
    }
  }
  return newest?.root ?? nativeRoot;
}

// main/browser/cookies/sources/browser-cookie-source-profiles.ts
var CHROMIUM_BROWSERS = [
  {
    family: "chrome",
    label: "Google Chrome",
    keychainService: "Chrome Safe Storage",
    keychainAccount: "Chrome",
    linuxKwalletEntry: {
      service: "Chrome Safe Storage",
      folder: "Chrome Keys"
    },
    linuxPortalAppIds: ["com.google.Chrome", ""],
    linuxFlatpakId: "com.google.Chrome",
    macRoot: "Google/Chrome",
    winRoot: "Google/Chrome/User Data",
    linuxRoot: "google-chrome"
  },
  {
    family: "edge",
    label: "Microsoft Edge",
    keychainService: "Microsoft Edge Safe Storage",
    keychainAccount: "Microsoft Edge",
    linuxKeyringApplications: ["chromium", "microsoft-edge"],
    linuxKwalletEntry: {
      service: "Chromium Safe Storage",
      folder: "Chromium Keys"
    },
    linuxPortalAppIds: ["com.microsoft.Edge", "org.chromium.Chromium", ""],
    linuxFlatpakId: "com.microsoft.Edge",
    macRoot: "Microsoft Edge",
    winRoot: "Microsoft/Edge/User Data",
    linuxRoot: "microsoft-edge"
  },
  {
    family: "arc",
    label: "Arc",
    keychainService: "Arc Safe Storage",
    keychainAccount: "Arc",
    macRoot: "Arc/User Data"
  },
  {
    family: "brave",
    label: "Brave",
    keychainService: "Brave Safe Storage",
    keychainAccount: "Brave",
    linuxKeyringApplication: "brave",
    linuxKwalletEntry: { service: "Brave Safe Storage", folder: "Brave Keys" },
    linuxPortalAppIds: ["com.brave.Browser", "org.chromium.Chromium", ""],
    linuxFlatpakId: "com.brave.Browser",
    linuxSnapRoots: ["snap/brave/current/.config/BraveSoftware/Brave-Browser"],
    macRoot: "BraveSoftware/Brave-Browser",
    winRoot: "BraveSoftware/Brave-Browser/User Data",
    linuxRoot: "BraveSoftware/Brave-Browser"
  },
  {
    family: "chromium",
    label: "Chromium",
    keychainService: "Chromium Safe Storage",
    keychainAccount: "Chromium",
    linuxKeyringApplication: "chromium",
    linuxKwalletEntry: {
      service: "Chromium Safe Storage",
      folder: "Chromium Keys"
    },
    linuxPortalAppIds: ["org.chromium.Chromium", ""],
    linuxFlatpakId: "org.chromium.Chromium",
    linuxSnapRoots: ["snap/chromium/common/chromium"],
    macRoot: "Chromium",
    winRoot: "Chromium/User Data",
    linuxRoot: "chromium"
  },
  {
    family: "comet",
    label: "Comet",
    keychainService: "Comet Safe Storage",
    keychainAccount: "Comet",
    macRoot: "Comet",
    winRoot: "Perplexity/Comet/User Data"
  },
  {
    family: "helium",
    label: "Helium",
    keychainService: "Helium Storage Key",
    keychainAccount: "Helium",
    macRoot: "net.imput.helium"
    // Only the macOS install is verified.
  },
  {
    family: "vivaldi",
    label: "Vivaldi",
    keychainService: "Vivaldi Safe Storage",
    keychainAccount: "Vivaldi",
    macRoot: "Vivaldi",
    winRoot: "Vivaldi/User Data",
    linuxRoot: "vivaldi",
    // Vivaldi on Linux keeps Chrome's keyring and KWallet entry names.
    linuxKeyringApplication: "chrome",
    linuxKwalletEntry: {
      service: "Chrome Safe Storage",
      folder: "Chrome Keys"
    },
    linuxPortalAppIds: ["com.vivaldi.Vivaldi", "org.chromium.Chromium", ""],
    linuxFlatpakId: "com.vivaldi.Vivaldi",
    linuxSnapRoots: ["snap/vivaldi/current/.config/vivaldi"]
  }
];
async function browserRootPath(def) {
  if (process.platform === "darwin") {
    if (!def.macRoot) {
      return null;
    }
    const home = process.env.HOME ?? "";
    return (0, import_node_path5.join)(home, "Library", "Application Support", def.macRoot);
  }
  if (process.platform === "win32") {
    if (!def.winRoot) {
      return null;
    }
    const localAppData = process.env.LOCALAPPDATA ?? "";
    if (!localAppData) {
      return null;
    }
    return (0, import_node_path5.join)(localAppData, def.winRoot);
  }
  if (!def.linuxRoot) {
    return null;
  }
  return resolveLinuxBrowserRoot({
    linuxRoot: def.linuxRoot,
    linuxFlatpakId: def.linuxFlatpakId,
    linuxSnapRoots: def.linuxSnapRoots
  });
}
function isSafeBrowserProfileDirectory(directory) {
  return directory.length > 0 && directory !== "." && !directory.includes("\0") && !directory.includes("/") && !directory.includes("\\") && !directory.includes("..");
}
function readPreferredProfileDirectories(profileSection) {
  const preferred = [];
  const seen = /* @__PURE__ */ new Set();
  const add = (value) => {
    if (typeof value !== "string" || !isSafeBrowserProfileDirectory(value) || seen.has(value)) {
      return;
    }
    seen.add(value);
    preferred.push(value);
  };
  add(profileSection.last_used);
  if (Array.isArray(profileSection.last_active_profiles)) {
    for (const dir of profileSection.last_active_profiles) {
      add(dir);
    }
  }
  return preferred;
}
function discoverChromiumProfiles(browserRoot) {
  try {
    const localStatePath = (0, import_node_path5.join)(browserRoot, "Local State");
    const raw = (0, import_node_fs4.readFileSync)(localStatePath, "utf-8");
    const localState = JSON.parse(raw);
    const profileSection = isRecord(localState) && isRecord(localState.profile) ? localState.profile : null;
    if (!profileSection || !isRecord(profileSection.info_cache)) {
      return {
        profiles: [{ name: "Default", directory: "Default" }],
        preferredDirectories: []
      };
    }
    const profiles = [];
    for (const [dir, info] of Object.entries(profileSection.info_cache)) {
      if (!isSafeBrowserProfileDirectory(dir)) {
        continue;
      }
      const meta = isRecord(info) ? info : null;
      const profileName = typeof meta?.name === "string" && meta.name.trim() ? meta.name.trim() : dir;
      const account = typeof meta?.user_name === "string" && meta.user_name.trim() ? meta.user_name.trim() : void 0;
      profiles.push(
        account ? { name: profileName, directory: dir, account } : { name: profileName, directory: dir }
      );
    }
    if (profiles.length === 0) {
      return {
        profiles: [{ name: "Default", directory: "Default" }],
        preferredDirectories: []
      };
    }
    return {
      profiles,
      preferredDirectories: readPreferredProfileDirectories(profileSection)
    };
  } catch {
    return {
      profiles: [{ name: "Default", directory: "Default" }],
      preferredDirectories: []
    };
  }
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// main/browser-passwords/browser-password-chromium-import.ts
var import_node_fs6 = require("node:fs");
var import_node_path7 = require("node:path");
var import_node_sqlite = require("node:sqlite");

// main/browser/cookies/sources/browser-cookie-decryption.ts
var import_node_crypto5 = require("node:crypto");
var CBC_IV = Buffer.alloc(16, " ");
var preferredPortalKeyIndex = /* @__PURE__ */ new WeakMap();
var strictUtf8Decoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true
});
function cookieEncryptionVersion(encryptedBuffer) {
  if (encryptedBuffer.length < 3) {
    return null;
  }
  const version = encryptedBuffer.subarray(0, 3).toString("utf-8");
  return /^v\d\d$/.test(version) ? version : null;
}
function decryptChromiumEncryptedValue(encryptedBuffer, keyResult, verifyPlaintext) {
  if (!encryptedBuffer || encryptedBuffer.length === 0) {
    return null;
  }
  const version = encryptedBuffer.subarray(0, 3).toString("utf-8");
  if (!/^v\d\d$/.test(version)) {
    return null;
  }
  if (keyResult.mode === "aes-256-gcm") {
    return decryptAes256Gcm(encryptedBuffer.subarray(3), keyResult.key);
  }
  if (version === "v12") {
    const portalKeys = keyResult.portalKeys;
    if (!portalKeys?.length) {
      return null;
    }
    const payload = encryptedBuffer.subarray(3);
    const preferred = preferredPortalKeyIndex.get(portalKeys) ?? 0;
    const first = decryptAes256Gcm(payload, portalKeys[preferred]);
    if (first) {
      return first;
    }
    for (let index = 0; index < portalKeys.length; index++) {
      if (index === preferred) {
        continue;
      }
      const plaintext2 = decryptAes256Gcm(payload, portalKeys[index]);
      if (plaintext2) {
        preferredPortalKeyIndex.set(portalKeys, index);
        return plaintext2;
      }
    }
    return null;
  }
  if (version !== "v10" && version !== "v11") {
    return null;
  }
  const ciphertext = encryptedBuffer.subarray(3);
  if (!ciphertext.length) {
    return null;
  }
  const key = keyResult.keysByVersion[version];
  const plaintext = key ? decryptAes128Cbc(ciphertext, key) : null;
  const fallbackKey = verifyPlaintext ? keyResult.hostVerifiedKeysByVersion?.[version] : void 0;
  if (!fallbackKey) {
    return plaintext;
  }
  if (plaintext && verifyPlaintext?.(plaintext)) {
    return plaintext;
  }
  const fallback = decryptAes128Cbc(ciphertext, fallbackKey);
  return fallback && verifyPlaintext?.(fallback) ? fallback : plaintext;
}
function decryptAes128Cbc(ciphertext, key) {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    return null;
  }
  try {
    const decipher = (0, import_node_crypto5.createDecipheriv)("aes-128-cbc", key, CBC_IV);
    decipher.setAutoPadding(false);
    const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const pad = raw.at(-1) ?? 0;
    if (pad < 1 || pad > 16 || pad > raw.length) {
      return null;
    }
    for (let index = raw.length - pad; index < raw.length; index++) {
      if (raw[index] !== pad) {
        return null;
      }
    }
    return raw.subarray(0, raw.length - pad);
  } catch {
    return null;
  }
}
function decryptAes256Gcm(payload, key) {
  if (payload.length < 12 + 16) {
    return null;
  }
  const nonce = payload.subarray(0, 12);
  const authTag = payload.subarray(-16);
  const ciphertext = payload.subarray(12, -16);
  try {
    const decipher = (0, import_node_crypto5.createDecipheriv)("aes-256-gcm", key, nonce);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    return null;
  }
}

// main/browser/cookies/sources/browser-cookie-key.ts
var import_node_crypto6 = require("node:crypto");

// main/process/run-process.ts
var import_node_child_process = require("node:child_process");
function runProcess(input) {
  return new Promise((resolve) => {
    (0, import_node_child_process.execFile)(
      input.program,
      [...input.args],
      { timeout: input.timeoutMs, encoding: "utf8" },
      (error, stdout, stderr) => resolve({
        code: error ? typeof error.code === "number" ? error.code : null : 0,
        stdout,
        stderr,
        timedOut: error?.killed === true
      })
    );
  });
}

// main/linux-secret-service/dbus-session-connection.ts
var import_node_net = require("node:net");

// main/linux-secret-service/dbus-wire-types.ts
var DBUS_NO_AUTO_START = 2;
var HEADER_FIELDS = [
  ["path", 1, "o"],
  ["interface", 2, "s"],
  ["member", 3, "s"],
  ["errorName", 4, "s"],
  ["replySerial", 5, "u"],
  ["destination", 6, "s"],
  ["sender", 7, "s"],
  ["signature", 8, "g"]
];
function alignmentOf(type) {
  const first = type[0] ?? "";
  return "ygv".includes(first) ? 1 : "nq".includes(first) ? 2 : "xtd({".includes(first) ? 8 : 4;
}
function completeTypeLength(signature, start) {
  const first = signature[start];
  if (first === "a") {
    return 1 + completeTypeLength(signature, start + 1);
  }
  if (first === "(" || first === "{") {
    const close = first === "(" ? ")" : "}";
    let index = start + 1;
    let fields = 0;
    while (signature[index] !== close) {
      if (index >= signature.length) {
        throw new Error(`Unterminated D-Bus signature: ${signature}`);
      }
      index += completeTypeLength(signature, index);
      fields++;
    }
    if (fields === 0) {
      throw new Error(`Empty D-Bus struct in signature: ${signature}`);
    }
    if (first === "{" && (signature[start - 1] !== "a" || fields !== 2 || !"ybnqiuxtdsogh".includes(signature[start + 1]))) {
      throw new Error(`Invalid D-Bus dict entry in signature: ${signature}`);
    }
    return index + 1 - start;
  }
  if (!first || !"ybnqiuxtdsogvh".includes(first)) {
    throw new Error(`Unsupported D-Bus signature: ${signature}`);
  }
  return 1;
}
function splitSignature(signature) {
  const types = [];
  for (let index = 0; index < signature.length; ) {
    const length = completeTypeLength(signature, index);
    types.push(signature.slice(index, index + length));
    index += length;
  }
  return types;
}
function check(is, value, kind) {
  if (!is(value)) {
    throw new TypeError(`Expected a D-Bus ${kind} value`);
  }
  return value;
}
var dbusArray = (value) => check(Array.isArray, value, "array or struct");
var dbusString = (value) => check((v) => typeof v === "string", value, "string");
var dbusNumber = (value) => check((v) => typeof v === "number", value, "number");
var dbusBuffer = (value) => Buffer.from(
  check((v) => v instanceof Uint8Array, value, "byte array")
);
var dbusStringArray = (value) => dbusArray(value).map(dbusString);

// main/linux-secret-service/dbus-wire.ts
function toBigInt(value) {
  return typeof value === "bigint" ? value : BigInt(dbusInt(value));
}
function dbusInt(value) {
  const num = dbusNumber(value);
  if (!Number.isInteger(num)) {
    throw new TypeError("Expected an integer D-Bus value");
  }
  return num;
}
function dbusCString(value) {
  const text2 = dbusString(value);
  if (text2.includes("\0")) {
    throw new Error("D-Bus string must not contain embedded NUL");
  }
  return Buffer.from(text2, "utf8");
}
var Writer = class {
  buffer = Buffer.alloc(256);
  offset = 0;
  reserve(bytes) {
    if (this.offset + bytes <= this.buffer.length) {
      return;
    }
    const next = Buffer.alloc(
      Math.max(this.buffer.length * 2, this.offset + bytes)
    );
    this.buffer.copy(next, 0, 0, this.offset);
    this.buffer = next;
  }
  align(alignment) {
    const padding = (alignment - this.offset % alignment) % alignment;
    this.reserve(padding);
    this.buffer.fill(0, this.offset, this.offset + padding);
    this.offset += padding;
  }
  fixed(alignment, bytes, write) {
    this.align(alignment);
    this.reserve(bytes);
    write(this.buffer, this.offset);
    this.offset += bytes;
  }
  raw(bytes) {
    this.reserve(bytes.length);
    bytes.copy(this.buffer, this.offset);
    this.offset += bytes.length;
  }
  patchUint32(offset, value) {
    this.buffer.writeUInt32LE(value, offset);
  }
  result() {
    return this.buffer.subarray(0, this.offset);
  }
};
function writeValue(writer, type, value) {
  switch (type[0]) {
    case "y":
      return writer.fixed(1, 1, (b, o) => b.writeUInt8(dbusInt(value), o));
    case "b":
      if (typeof value !== "boolean") {
        throw new TypeError("Expected a D-Bus boolean value");
      }
      return writer.fixed(4, 4, (b, o) => b.writeUInt32LE(value ? 1 : 0, o));
    case "n":
      return writer.fixed(2, 2, (b, o) => b.writeInt16LE(dbusInt(value), o));
    case "q":
      return writer.fixed(2, 2, (b, o) => b.writeUInt16LE(dbusInt(value), o));
    case "i":
      return writer.fixed(4, 4, (b, o) => b.writeInt32LE(dbusInt(value), o));
    case "u":
    case "h":
      return writer.fixed(4, 4, (b, o) => b.writeUInt32LE(dbusInt(value), o));
    case "x":
      return writer.fixed(8, 8, (b, o) => b.writeBigInt64LE(toBigInt(value), o));
    case "t":
      return writer.fixed(
        8,
        8,
        (b, o) => b.writeBigUInt64LE(toBigInt(value), o)
      );
    case "d":
      return writer.fixed(8, 8, (b, o) => b.writeDoubleLE(dbusNumber(value), o));
    case "s":
    case "o":
    case "g": {
      const bytes = dbusCString(value);
      if (type[0] === "g") {
        if (bytes.length > 255) {
          throw new Error("D-Bus signatures are limited to 255 bytes");
        }
        writer.raw(Buffer.from([bytes.length]));
      } else {
        writer.fixed(4, 4, (b, o) => b.writeUInt32LE(bytes.length, o));
      }
      writer.raw(bytes);
      return writer.raw(Buffer.from([0]));
    }
    case "v": {
      const [rawSignature, inner] = dbusArray(value);
      const signature = dbusString(rawSignature);
      if (splitSignature(signature).length !== 1) {
        throw new Error(
          `D-Bus variant needs one complete type, got ${signature}`
        );
      }
      writeValue(writer, "g", signature);
      return writeValue(writer, signature, inner);
    }
    case "a": {
      const elementType = type.slice(1);
      writer.align(4);
      const lengthOffset = writer.offset;
      writer.fixed(4, 4, (b, o) => b.writeUInt32LE(0, o));
      writer.align(alignmentOf(elementType));
      const start = writer.offset;
      if (elementType === "y") {
        writer.raw(dbusBuffer(value));
      } else {
        const entryTypes = elementType[0] === "{" ? splitSignature(elementType.slice(1, -1)) : void 0;
        for (const element of dbusArray(value)) {
          if (entryTypes) {
            const pair = dbusArray(element);
            if (pair.length !== 2) {
              throw new Error(
                `D-Bus dict entry needs 2 fields, got ${pair.length}`
              );
            }
            writer.align(8);
            writeValue(writer, entryTypes[0], pair[0]);
            writeValue(writer, entryTypes[1], pair[1]);
          } else {
            writeValue(writer, elementType, element);
          }
        }
      }
      return writer.patchUint32(lengthOffset, writer.offset - start);
    }
    case "(": {
      writer.align(8);
      const fields = dbusArray(value);
      const fieldTypes = splitSignature(type.slice(1, -1));
      if (fields.length !== fieldTypes.length) {
        throw new Error(`D-Bus struct has ${fields.length} values for ${type}`);
      }
      fieldTypes.forEach(
        (fieldType, index) => writeValue(writer, fieldType, fields[index])
      );
      return;
    }
    default:
      throw new Error(`Unsupported D-Bus type: ${type}`);
  }
}
function encodeDbusMessage(message) {
  const bodyWriter = new Writer();
  const bodyTypes = splitSignature(message.signature);
  if (bodyTypes.length !== message.body.length) {
    throw new Error(
      `D-Bus body has ${message.body.length} values for ${message.signature}`
    );
  }
  bodyTypes.forEach(
    (type, index) => writeValue(bodyWriter, type, message.body[index])
  );
  const body = bodyWriter.result();
  const fields = [];
  for (const [name, code, type] of HEADER_FIELDS) {
    const value = name === "sender" ? void 0 : message[name];
    if (value !== void 0 && value !== "") {
      fields.push([code, [type, value]]);
    }
  }
  const header = new Writer();
  header.raw(Buffer.from([108, message.type, message.flags, 1]));
  writeValue(header, "u", body.length);
  writeValue(header, "u", message.serial);
  writeValue(header, "a(yv)", fields);
  header.align(8);
  return Buffer.concat([header.result(), body]);
}

// main/linux-secret-service/dbus-wire-reader.ts
var Reader = class {
  constructor(buffer, littleEndian, offset = 0, alignBase = 0) {
    this.buffer = buffer;
    this.littleEndian = littleEndian;
    this.alignBase = alignBase;
    this.offset = offset;
  }
  buffer;
  littleEndian;
  alignBase;
  offset;
  align(alignment) {
    const position = this.offset + this.alignBase;
    this.offset += (alignment - position % alignment) % alignment;
  }
  take(alignment, bytes) {
    this.align(alignment);
    const at = this.offset;
    if (at + bytes > this.buffer.length) {
      throw new Error("Truncated D-Bus message");
    }
    this.offset += bytes;
    return at;
  }
  read(type) {
    const b = this.buffer;
    const le = this.littleEndian;
    switch (type[0]) {
      case "y":
        return b.readUInt8(this.take(1, 1));
      case "b": {
        const raw = this.uint32();
        if (raw !== 0 && raw !== 1) {
          throw new Error(`Invalid D-Bus boolean value: ${raw}`);
        }
        return raw === 1;
      }
      case "n":
        return le ? b.readInt16LE(this.take(2, 2)) : b.readInt16BE(this.take(2, 2));
      case "q":
        return le ? b.readUInt16LE(this.take(2, 2)) : b.readUInt16BE(this.take(2, 2));
      case "i":
        return le ? b.readInt32LE(this.take(4, 4)) : b.readInt32BE(this.take(4, 4));
      case "u":
      case "h":
        return this.uint32();
      case "x":
        return le ? b.readBigInt64LE(this.take(8, 8)) : b.readBigInt64BE(this.take(8, 8));
      case "t":
        return le ? b.readBigUInt64LE(this.take(8, 8)) : b.readBigUInt64BE(this.take(8, 8));
      case "d":
        return le ? b.readDoubleLE(this.take(8, 8)) : b.readDoubleBE(this.take(8, 8));
      case "s":
      case "o":
      case "g": {
        const length = type[0] === "g" ? b.readUInt8(this.take(1, 1)) : this.uint32();
        const at = this.take(1, length + 1);
        return b.toString("utf8", at, at + length);
      }
      case "v": {
        const signature = dbusString(this.read("g"));
        if (splitSignature(signature).length !== 1) {
          throw new Error(
            `D-Bus variant needs one complete type, got ${signature}`
          );
        }
        return this.read(signature);
      }
      case "a": {
        const elementType = type.slice(1);
        const length = this.uint32();
        this.align(alignmentOf(elementType));
        const end = this.offset + length;
        if (end > b.length) {
          throw new Error("Truncated D-Bus array");
        }
        if (elementType === "y") {
          this.offset = end;
          return Buffer.from(b.subarray(end - length, end));
        }
        const items = [];
        const entryTypes = elementType[0] === "{" ? splitSignature(elementType.slice(1, -1)) : void 0;
        while (this.offset < end) {
          if (entryTypes) {
            this.align(8);
            items.push([this.read(entryTypes[0]), this.read(entryTypes[1])]);
          } else {
            items.push(this.read(elementType));
          }
        }
        if (this.offset !== end) {
          throw new Error("D-Bus array element runs past the array length");
        }
        return items;
      }
      case "(": {
        this.align(8);
        return splitSignature(type.slice(1, -1)).map(
          (fieldType) => this.read(fieldType)
        );
      }
      default:
        throw new Error(`Unsupported D-Bus type: ${type}`);
    }
  }
  uint32() {
    const at = this.take(4, 4);
    return this.littleEndian ? this.buffer.readUInt32LE(at) : this.buffer.readUInt32BE(at);
  }
};
function dbusMessageLength(buffer) {
  if (buffer.length < 16) {
    return null;
  }
  const littleEndian = buffer[0] === 108;
  const bodyLength = littleEndian ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
  const fieldsLength = littleEndian ? buffer.readUInt32LE(12) : buffer.readUInt32BE(12);
  const headerLength = 16 + fieldsLength;
  return headerLength + (8 - headerLength % 8) % 8 + bodyLength;
}
function decodeDbusMessage(buffer) {
  const endian = buffer[0];
  if (endian !== 108 && endian !== 66) {
    throw new Error("Invalid D-Bus endianness marker");
  }
  const littleEndian = endian === 108;
  const header = new Reader(buffer, littleEndian, 4);
  const bodyLength = dbusNumber(header.read("u"));
  const serial = dbusNumber(header.read("u"));
  const fields = dbusArray(header.read("a(yv)"));
  header.align(8);
  const type = buffer[1];
  if (type !== 1 && type !== 2 && type !== 3 && type !== 4) {
    throw new Error(`Unknown D-Bus message type ${type}`);
  }
  const message = {
    type,
    flags: buffer[2],
    serial,
    signature: "",
    body: []
  };
  for (const field of fields) {
    const [code, value] = dbusArray(field);
    const name = HEADER_FIELDS.find(([, fieldCode]) => fieldCode === code)?.[0];
    if (name === "replySerial") {
      message.replySerial = dbusNumber(value);
    } else if (name) {
      message[name] = dbusString(value);
    }
  }
  const bodyStart = header.offset;
  if (bodyStart + bodyLength > buffer.length) {
    throw new Error("Truncated D-Bus body");
  }
  const body = new Reader(
    buffer.subarray(bodyStart, bodyStart + bodyLength),
    littleEndian
  );
  message.body = splitSignature(message.signature).map(
    (type2) => body.read(type2)
  );
  if (body.offset !== bodyLength) {
    throw new Error("Trailing bytes in D-Bus message body");
  }
  return message;
}

// main/linux-secret-service/session-bus-environment.ts
var import_promises2 = require("node:fs/promises");
var NO_SESSION_BUS_ADDRESSES = ["", "autolaunch:", "disabled:", "none:"];
function unescapeAddressValue(value) {
  const parts = value.split(/(%[0-9a-fA-F]{2})/).map(
    (part) => /^%[0-9a-fA-F]{2}$/.test(part) ? Buffer.from([Number.parseInt(part.slice(1), 16)]) : Buffer.from(part, "utf8")
  );
  return Buffer.concat(parts).toString("utf8");
}
async function isSocketBefore(path, deadline) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return "expired";
  }
  let timer;
  try {
    const check2 = (0, import_promises2.stat)(path).then(
      (info) => info.isSocket() ? "ok" : "missing",
      () => "missing"
    );
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("expired"), remainingMs);
    });
    return await Promise.race([check2, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
function sessionBusSocketPaths(env = process.env) {
  const address = env.DBUS_SESSION_BUS_ADDRESS ?? "";
  const paths = [];
  for (const entry of address.split(";")) {
    const [transport, params = ""] = entry.split(/:(.*)/s, 2);
    if (transport !== "unix") {
      continue;
    }
    const values = new Map(
      params.split(",").map((pair) => {
        const at = pair.indexOf("=");
        return [
          pair.slice(0, at),
          unescapeAddressValue(pair.slice(at + 1))
        ];
      })
    );
    const path = values.get("path");
    if (path) {
      paths.push(path);
    }
    const abstract = values.get("abstract");
    if (abstract) {
      paths.push(`\0${abstract}`);
    }
  }
  if (NO_SESSION_BUS_ADDRESSES.includes(address)) {
    const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
    paths.push(`${runtimeDir}/bus`);
  }
  return paths;
}

// main/linux-secret-service/dbus-session-connection.ts
var DbusError = class extends Error {
  constructor(errorName, message) {
    super(message);
    this.errorName = errorName;
  }
  errorName;
};
var DBUS_DAEMON = {
  destination: "org.freedesktop.DBus",
  path: "/org/freedesktop/DBus",
  interface: "org.freedesktop.DBus"
};
var MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
async function openSessionBus(deadline, env = process.env) {
  for (const path of sessionBusSocketPaths(env)) {
    const status = path.startsWith("\0") ? "ok" : await isSocketBefore(path, deadline);
    if (status === "expired") {
      return null;
    }
    const remainingMs = deadline - Date.now();
    if (status === "missing" || remainingMs <= 0) {
      if (remainingMs <= 0) {
        return null;
      }
      continue;
    }
    const connection = await DbusSessionConnection.open(
      path,
      remainingMs
    ).catch(() => null);
    if (connection) {
      return connection;
    }
  }
  return null;
}
var DbusSessionConnection = class _DbusSessionConnection {
  constructor(socket) {
    this.socket = socket;
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("D-Bus connection closed")));
  }
  socket;
  buffered = Buffer.alloc(0);
  nextSerial = 1;
  pending = /* @__PURE__ */ new Map();
  signalListeners = /* @__PURE__ */ new Set();
  closeListeners = /* @__PURE__ */ new Set();
  closedError = null;
  static async open(socketPath, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const socket = (0, import_node_net.connect)({ path: socketPath });
    const connection = await new Promise(
      (resolve, reject) => {
        let handshake = "";
        const cleanup = () => {
          clearTimeout(timer);
          socket.off("data", onData);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onError = (error) => {
          cleanup();
          socket.destroy();
          reject(error);
        };
        const onClose = () => onError(new Error("D-Bus connection closed during authentication"));
        const timer = setTimeout(
          () => onError(new Error("D-Bus connect timed out")),
          Math.max(0, deadline - Date.now())
        );
        const onData = (chunk) => {
          handshake += chunk.toString("latin1");
          if (!handshake.includes("\r\n")) {
            return;
          }
          if (!handshake.startsWith("OK ")) {
            onError(new Error("D-Bus authentication rejected"));
            return;
          }
          const conn = new _DbusSessionConnection(socket);
          cleanup();
          socket.write("BEGIN\r\n");
          resolve(conn);
        };
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.once(
          "connect",
          () => socket.write(
            `\0AUTH EXTERNAL ${Buffer.from(String(process.getuid?.() ?? "")).toString("hex")}\r
`
          )
        );
        socket.on("data", onData);
      }
    );
    try {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error("D-Bus connect timed out");
      }
      await connection.call({
        ...DBUS_DAEMON,
        member: "Hello",
        timeoutMs: remainingMs
      });
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  }
  /** Resolves a well-known bus name to its unique owner so replies and signals can be sender-checked. */
  async resolveOwner(name, options) {
    if (name === DBUS_DAEMON.destination || name.startsWith(":")) {
      return name;
    }
    const deadline = Date.now() + (options?.timeoutMs ?? 5e3);
    const bus = (member, signature, body) => {
      const ms = deadline - Date.now();
      return ms <= 0 ? Promise.reject(
        new DbusError(
          "org.freedesktop.DBus.Error.NoReply",
          `${member} timed out`
        )
      ) : this.sendCall(
        { ...DBUS_DAEMON, member, signature, body },
        DBUS_DAEMON.destination,
        ms
      );
    };
    try {
      return dbusString((await bus("GetNameOwner", "s", [name]))[0]);
    } catch (error) {
      if (options?.noAutoStart || !(error instanceof DbusError) || error.errorName !== "org.freedesktop.DBus.Error.NameHasNoOwner") {
        throw error;
      }
      await bus("StartServiceByName", "su", [name, 0]);
      return dbusString((await bus("GetNameOwner", "s", [name]))[0]);
    }
  }
  async call(call) {
    if (this.closedError) {
      throw this.closedError;
    }
    const timeoutMs = call.timeoutMs ?? 5e3;
    if (call.destination === DBUS_DAEMON.destination || call.destination.startsWith(":")) {
      return this.sendCall(call, call.destination, timeoutMs);
    }
    const deadline = Date.now() + timeoutMs;
    const owner = await this.resolveOwner(call.destination, {
      noAutoStart: call.noAutoStart,
      timeoutMs
    });
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new DbusError(
        "org.freedesktop.DBus.Error.NoReply",
        `${call.member} timed out`
      );
    }
    return this.sendCall({ ...call, destination: owner }, owner, remainingMs);
  }
  sendCall(call, expectedSender, timeoutMs) {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    const serial = this.nextSerial++;
    let message;
    try {
      message = encodeDbusMessage({
        type: 1,
        flags: call.noAutoStart ? DBUS_NO_AUTO_START : 0,
        serial,
        destination: call.destination,
        path: call.path,
        interface: call.interface,
        member: call.member,
        signature: call.signature ?? "",
        body: call.body ?? []
      });
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serial);
        reject(
          new DbusError(
            "org.freedesktop.DBus.Error.NoReply",
            `${call.member} timed out`
          )
        );
      }, timeoutMs);
      this.pending.set(serial, { expectedSender, resolve, reject, timer });
      this.socket.write(message);
    });
  }
  onSignal(listener) {
    this.signalListeners.add(listener);
    return () => this.signalListeners.delete(listener);
  }
  onClose(listener) {
    if (this.closedError) {
      listener(this.closedError);
      return () => {
      };
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  close() {
    this.fail(new Error("D-Bus connection closed"));
    this.socket.destroy();
  }
  onData(chunk) {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    for (; ; ) {
      const length = dbusMessageLength(this.buffered);
      if (length === null || this.buffered.length < length) {
        if (length !== null && length > MAX_MESSAGE_BYTES) {
          this.close();
        }
        return;
      }
      const frame = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      let message;
      try {
        message = decodeDbusMessage(frame);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        this.socket.destroy();
        return;
      }
      this.dispatch(message);
    }
  }
  dispatch(message) {
    if (message.type === 4) {
      for (const listener of this.signalListeners) {
        listener(message);
      }
      return;
    }
    if (message.type !== 2 && message.type !== 3) {
      return;
    }
    const serial = message.replySerial;
    const pending = serial === void 0 ? void 0 : this.pending.get(serial);
    if (!pending || serial === void 0 || message.sender !== pending.expectedSender && !(message.type === 3 && message.sender === DBUS_DAEMON.destination)) {
      return;
    }
    this.pending.delete(serial);
    clearTimeout(pending.timer);
    if (message.type === 3) {
      const detail = typeof message.body[0] === "string" ? message.body[0] : "";
      pending.reject(
        new DbusError(
          message.errorName ?? "org.freedesktop.DBus.Error.Failed",
          detail
        )
      );
    } else {
      pending.resolve(message.body);
    }
  }
  fail(error) {
    if (this.closedError) {
      return;
    }
    this.closedError = error;
    for (const [serial, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(serial);
    }
    for (const listener of this.closeListeners) {
      listener(error);
    }
    this.closeListeners.clear();
  }
};

// main/linux-secret-service/secret-service-unlock.ts
var SECRET_SERVICE = {
  destination: "org.freedesktop.secrets",
  path: "/org/freedesktop/secrets",
  interface: "org.freedesktop.Secret.Service"
};
async function unlockSecretItems(connection, items, deadline, serviceOwner) {
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) {
      throw new Error("Keyring unlock prompt timed out");
    }
    return ms;
  };
  const owner = await connection.resolveOwner(
    serviceOwner ?? SECRET_SERVICE.destination,
    {
      timeoutMs: remaining()
    }
  );
  const [rawUnlocked, rawPrompt] = await connection.call({
    ...SECRET_SERVICE,
    destination: owner,
    member: "Unlock",
    signature: "ao",
    body: [items],
    timeoutMs: remaining()
  });
  const unlocked = dbusStringArray(rawUnlocked);
  const prompt = dbusString(rawPrompt);
  if (prompt === "/") {
    return { items: unlocked, dismissed: false, prompted: false };
  }
  if (owner.includes("'") || prompt.includes("'")) {
    throw new Error("Invalid D-Bus sender or prompt path");
  }
  const addTimeout = remaining();
  const rule = `type='signal',sender='${owner}',interface='org.freedesktop.Secret.Prompt',member='Completed',path='${prompt}'`;
  let timer;
  let stopSignal = () => {
  };
  let stopClose = () => {
  };
  const cleanup = () => {
    clearTimeout(timer);
    stopSignal();
    stopClose();
  };
  const completed = new Promise((resolve, reject) => {
    const fail = (error) => {
      cleanup();
      reject(error);
    };
    timer = setTimeout(
      () => fail(new Error("Keyring unlock prompt timed out")),
      addTimeout
    );
    stopSignal = connection.onSignal((m) => {
      if (m.sender === owner && m.path === prompt && m.interface === "org.freedesktop.Secret.Prompt" && m.member === "Completed") {
        cleanup();
        resolve([m.body[0] === true, m.body[1]]);
      }
    });
    stopClose = connection.onClose(fail);
  });
  completed.catch(() => {
  });
  const match = (member, timeoutMs) => connection.call({
    ...DBUS_DAEMON,
    member,
    signature: "s",
    body: [rule],
    timeoutMs
  });
  try {
    await match("AddMatch", addTimeout);
    await connection.call({
      destination: owner,
      path: prompt,
      interface: "org.freedesktop.Secret.Prompt",
      member: "Prompt",
      signature: "s",
      body: [""],
      timeoutMs: remaining()
    });
    const [dismissed, result] = await completed;
    return dismissed ? { items: unlocked, dismissed: true, prompted: true } : {
      items: [...unlocked, ...dbusStringArray(result)],
      dismissed: false,
      prompted: true
    };
  } finally {
    cleanup();
    match("RemoveMatch", 1e3).catch(() => {
    });
  }
}

// main/browser/cookies/sources/linux-browser-secret-lookup.ts
function addPortalSecret(secrets, secret) {
  if (secret.length > 0 && !secrets.portalSecrets.some((known) => known.equals(secret))) {
    secrets.portalSecrets.push(secret);
  }
}

// main/browser/cookies/sources/linux-browser-kwallet.ts
var KWALLET_SERVICES = [
  { destination: "org.kde.kwalletd6", path: "/modules/kwalletd6" },
  { destination: "org.kde.kwalletd5", path: "/modules/kwalletd5" }
];
var KWALLET_APP_ID = "Berth";
var KWALLET_PORTAL_FOLDER = "xdg-desktop-portal";
async function nameOwner(connection, name) {
  return connection.call({
    ...DBUS_DAEMON,
    member: "GetNameOwner",
    signature: "s",
    body: [name]
  }).then(
    ([owner]) => typeof owner === "string" ? owner : null,
    () => null
  );
}
async function dismissedByThisWallet(connection, dismissedOwner, walletOwner) {
  if (!dismissedOwner) {
    return false;
  }
  if (dismissedOwner === walletOwner) {
    return true;
  }
  for (const name of [
    ...KWALLET_SERVICES.map((s) => s.destination),
    "org.kde.ksecretd"
  ]) {
    if (await nameOwner(connection, name) === dismissedOwner) {
      return true;
    }
  }
  return false;
}
async function probeWallet(call, query, havePassword, wantPortal) {
  if (!await call("isEnabled", "", []).catch(() => false)) {
    return null;
  }
  const wallet = dbusString(await call("networkWallet", "", []));
  const exists = async (folder, key) => await call("keyDoesNotExist", "sss", [wallet, folder, key]) === false;
  const entry = query.kwalletEntry;
  const wantPassword = !havePassword && !!entry && await exists(entry.folder, entry.service);
  const portalAppIds = [];
  if (wantPortal) {
    for (const appId of query.portalAppIds) {
      if (await exists(KWALLET_PORTAL_FOLDER, appId)) {
        portalAppIds.push(appId);
      }
    }
  }
  return wantPassword || portalAppIds.length > 0 ? { wallet, wantPassword, portalAppIds } : null;
}
async function readKWallet({ connection, query, secrets, deadline, dismissedPromptOwner }, kdeSession) {
  for (const service of KWALLET_SERVICES) {
    const owner = await connection.resolveOwner(service.destination, {
      noAutoStart: !kdeSession,
      timeoutMs: Math.min(5e3, Math.max(1, deadline - Date.now()))
    }).catch(() => null);
    if (!owner) {
      continue;
    }
    const call = async (member, signature, body, timeoutMs) => (await connection.call({
      destination: owner,
      path: service.path,
      interface: "org.kde.KWallet",
      member,
      signature,
      body,
      timeoutMs: timeoutMs ?? Math.min(5e3, Math.max(1, deadline - Date.now())),
      noAutoStart: !kdeSession
    }))[0];
    const probe = await probeWallet(
      call,
      query,
      secrets.password !== null,
      kdeSession && secrets.portalSecrets.length === 0
    ).catch(() => null);
    if (!probe) {
      continue;
    }
    const { wallet, wantPassword, portalAppIds } = probe;
    const markLocked = () => {
      if (wantPassword) {
        secrets.failure = "keyring-locked";
      }
      if (portalAppIds.length > 0) {
        secrets.portalFailure = "keyring-locked";
      }
    };
    const entry = query.kwalletEntry;
    if (await dismissedByThisWallet(connection, dismissedPromptOwner, owner)) {
      markLocked();
      return;
    }
    const openTimeoutMs = deadline - Date.now() - 50;
    if (openTimeoutMs <= 0) {
      return;
    }
    let handle;
    try {
      handle = dbusNumber(
        await call("open", "sxs", [wallet, 0n, KWALLET_APP_ID], openTimeoutMs)
      );
    } catch (error) {
      const timedOut = Date.now() >= deadline - 50 || error instanceof DbusError && error.errorName === "org.freedesktop.DBus.Error.NoReply" && error.message === "open timed out";
      if (timedOut) {
        markLocked();
        return;
      }
      continue;
    }
    if (handle < 0) {
      markLocked();
      return;
    }
    try {
      if (wantPassword && entry) {
        const password = await call("readPassword", "isss", [
          handle,
          entry.folder,
          entry.service,
          KWALLET_APP_ID
        ]).then(dbusString).catch(() => "");
        if (password) {
          secrets.password = Buffer.from(password, "utf8");
        }
      }
      for (const appId of portalAppIds) {
        const value = await call("readEntry", "isss", [
          handle,
          KWALLET_PORTAL_FOLDER,
          appId,
          KWALLET_APP_ID
        ]).then(dbusBuffer).catch(() => null);
        if (value) {
          addPortalSecret(secrets, value);
        }
      }
    } finally {
      await call("close", "ibs", [handle, false, KWALLET_APP_ID]).catch(
        () => {
        }
      );
    }
    return;
  }
}

// main/browser/cookies/sources/linux-browser-secrets.ts
var CALL_TIMEOUT_MS = 5e3;
var LOOKUP_BUDGET_MS = 25e3;
function isKdeDesktopSession() {
  const desktop = `${process.env.XDG_CURRENT_DESKTOP ?? ""} ${process.env.DESKTOP_SESSION ?? ""}`;
  return process.env.KDE_FULL_SESSION === "true" || /\bkde\b|\bplasma\b/i.test(desktop);
}
async function readLinuxBrowserSecrets(query) {
  const deadline = Date.now() + LOOKUP_BUDGET_MS;
  const unavailable = {
    password: null,
    portalSecrets: [],
    failure: "key-unavailable",
    portalFailure: "key-unavailable"
  };
  const connection = await openSessionBus(
    Math.min(deadline, Date.now() + CALL_TIMEOUT_MS)
  );
  if (!connection) {
    return unavailable;
  }
  const secrets = { password: null, portalSecrets: [] };
  const budgetTimer = setTimeout(
    () => connection.close(),
    Math.max(0, deadline - Date.now())
  );
  try {
    const lookup = {
      connection,
      query,
      secrets,
      deadline,
      promptFailed: false,
      dismissedPromptOwner: null
    };
    await readSecretService(lookup).catch(() => {
    });
    const kde = isKdeDesktopSession();
    if (!secrets.password || kde && secrets.portalSecrets.length === 0) {
      await readKWallet(lookup, kde).catch(() => {
      });
    }
  } finally {
    clearTimeout(budgetTimer);
    connection.close();
  }
  secrets.failure = secrets.password ? void 0 : secrets.failure ?? "key-unavailable";
  secrets.portalFailure = secrets.portalSecrets.length > 0 ? void 0 : secrets.portalFailure ?? "key-unavailable";
  return secrets;
}
async function readSecretService(lookup) {
  const { connection, query, secrets } = lookup;
  const owner = await connection.resolveOwner(SECRET_SERVICE.destination, {
    timeoutMs: Math.min(
      CALL_TIMEOUT_MS,
      Math.max(1, lookup.deadline - Date.now())
    )
  });
  const [, rawSession] = await connection.call({
    ...SECRET_SERVICE,
    destination: owner,
    member: "OpenSession",
    signature: "sv",
    body: ["plain", ["s", ""]]
  });
  const session = dbusString(rawSession);
  const passwordQueries = [
    { service: query.keychainService, account: query.keychainAccount },
    ...query.applications.map((application) => ({ application }))
  ];
  const portalQueries = query.portalAppIds.map((appId) => ({
    "xdg:schema": "org.freedesktop.portal.Secret",
    app_id: appId
  }));
  const lockedQueue = [];
  try {
    for (const attributes of passwordQueries) {
      if (secrets.password) {
        break;
      }
      const values = await searchUnlockedSecrets(
        lookup,
        owner,
        session,
        attributes,
        "password",
        "failure",
        lockedQueue
      );
      secrets.password = values[0] ?? null;
    }
    for (const attributes of portalQueries) {
      const values = await searchUnlockedSecrets(
        lookup,
        owner,
        session,
        attributes,
        "portal",
        "portalFailure",
        lockedQueue
      );
      for (const secret of values) {
        addPortalSecret(secrets, secret);
      }
    }
    for (const entry of lockedQueue) {
      if (entry.kind === "password" && secrets.password || lookup.promptFailed) {
        continue;
      }
      const values = await unlockAndReadSecrets(lookup, owner, session, entry);
      if (entry.kind === "password") {
        secrets.password = values[0] ?? null;
      } else {
        for (const secret of values) {
          addPortalSecret(secrets, secret);
        }
      }
    }
  } finally {
    await connection.call({
      destination: owner,
      path: session,
      interface: "org.freedesktop.Secret.Session",
      member: "Close"
    }).catch(() => {
    });
  }
}
async function searchUnlockedSecrets(lookup, owner, session, attributes, kind, failureField, lockedQueue) {
  let unlocked;
  let locked;
  try {
    const [rawUnlocked, rawLocked] = await lookup.connection.call({
      ...SECRET_SERVICE,
      destination: owner,
      member: "SearchItems",
      signature: "a{ss}",
      body: [Object.entries(attributes)]
    });
    unlocked = dbusStringArray(rawUnlocked);
    locked = dbusStringArray(rawLocked);
  } catch {
    lookup.secrets[failureField] ??= "key-unavailable";
    return [];
  }
  let values = [];
  if (unlocked.length > 0) {
    try {
      values = await readItemSecrets(
        lookup.connection,
        owner,
        session,
        unlocked
      );
    } catch {
      lookup.secrets[failureField] ??= "key-unavailable";
    }
  }
  if (locked.length > 0 && (kind === "portal" || values.length === 0)) {
    lookup.secrets[failureField] = "keyring-locked";
    lockedQueue.push({ kind, items: locked, failureField });
  }
  return values;
}
async function unlockAndReadSecrets(lookup, owner, session, entry) {
  try {
    lookup.secrets[entry.failureField] = "keyring-locked";
    lookup.promptFailed = true;
    const unlock = await unlockSecretItems(
      lookup.connection,
      entry.items,
      lookup.deadline,
      owner
    );
    if (unlock.dismissed) {
      lookup.dismissedPromptOwner = owner;
    } else if (!unlock.prompted) {
      lookup.promptFailed = false;
    }
    if (unlock.items.length === 0) {
      return [];
    }
    if (!unlock.dismissed) {
      lookup.promptFailed = false;
    }
    const values = await readItemSecrets(
      lookup.connection,
      owner,
      session,
      unlock.items
    );
    if (values.length > 0 || !unlock.dismissed) {
      lookup.secrets[entry.failureField] = void 0;
    }
    return values;
  } catch {
    lookup.secrets[entry.failureField] ??= "key-unavailable";
    return [];
  }
}
async function readItemSecrets(connection, owner, session, items) {
  const [rawValues] = await connection.call({
    ...SECRET_SERVICE,
    destination: owner,
    member: "GetSecrets",
    signature: "aoo",
    body: [items, session]
  });
  const byPath = new Map(
    dbusArray(rawValues).map((entry) => {
      const [path, secret] = dbusArray(entry);
      return [dbusString(path), dbusBuffer(dbusArray(secret)[2])];
    })
  );
  const values = [];
  for (const item of items) {
    const value = byPath.get(item);
    if (value && value.length > 0) {
      values.push(value);
    }
  }
  return values;
}

// main/browser/cookies/sources/browser-cookie-key.ts
var PBKDF2_ITERATIONS = 1003;
var PBKDF2_KEY_LENGTH = 16;
var PBKDF2_SALT = "saltysalt";
var PORTAL_HKDF_SALT = "fdo_portal_secret_salt";
var PORTAL_HKDF_INFO = "HKDF-SHA-256 AES-256-GCM";
async function runKeychainCommand(program, args, timeoutMs) {
  const result = await runProcess({ program, args, timeoutMs });
  if (result.code !== 0 || result.timedOut) {
    throw Object.assign(
      new Error(`${program} exited with code ${result.code ?? "unknown"}`),
      {
        stderr: result.stderr
      }
    );
  }
  return result.stdout.trim();
}
async function getEncryptionKey(keychainService, keychainAccount, browser) {
  if (process.platform === "darwin") {
    return getMacEncryptionKey(keychainService, keychainAccount);
  }
  if (process.platform === "linux") {
    const browserDef = CHROMIUM_BROWSERS.find(
      (b) => b.family === browser?.family
    );
    const applications = browserDef?.linuxKeyringApplications ?? [
      browserDef?.linuxKeyringApplication ?? keychainAccount.toLowerCase().replaceAll(" ", "")
    ];
    return getLinuxEncryptionKey(
      keychainService,
      keychainAccount,
      applications,
      browserDef?.linuxKwalletEntry,
      browserDef?.linuxPortalAppIds
    );
  }
  return null;
}
async function getMacEncryptionKey(keychainService, keychainAccount) {
  try {
    const raw = await runKeychainCommand(
      "security",
      [
        "find-generic-password",
        "-s",
        keychainService,
        "-a",
        keychainAccount,
        "-w"
      ],
      3e4
    );
    return {
      mode: "aes-128-cbc",
      keysByVersion: {
        v10: (0, import_node_crypto6.pbkdf2Sync)(
          raw,
          PBKDF2_SALT,
          PBKDF2_ITERATIONS,
          PBKDF2_KEY_LENGTH,
          "sha1"
        )
      }
    };
  } catch {
    return null;
  }
}
async function getLinuxEncryptionKey(keychainService, keychainAccount, applications, kwalletEntry, portalAppIds = []) {
  const deriveCbcKey = (password) => (0, import_node_crypto6.pbkdf2Sync)(password, PBKDF2_SALT, 1, PBKDF2_KEY_LENGTH, "sha1");
  const emptyPasswordKey = deriveCbcKey("");
  const secrets = await readLinuxBrowserSecrets({
    keychainService,
    keychainAccount,
    applications,
    kwalletEntry,
    portalAppIds
  });
  const portalKeys = secrets.portalSecrets.map(
    (secret) => Buffer.from(
      (0, import_node_crypto6.hkdfSync)("sha256", secret, PORTAL_HKDF_SALT, PORTAL_HKDF_INFO, 32)
    )
  );
  return {
    mode: "aes-128-cbc",
    keysByVersion: {
      v10: deriveCbcKey("peanuts"),
      ...secrets.password ? { v11: deriveCbcKey(secrets.password) } : {}
    },
    // Chromium wrote these when its keyring returned an empty password.
    hostVerifiedKeysByVersion: { v10: emptyPasswordKey, v11: emptyPasswordKey },
    ...portalKeys.length > 0 ? { portalKeys } : { portalKeyFailure: secrets.portalFailure ?? "key-unavailable" },
    ...secrets.password ? {} : {
      keyringUnavailable: true,
      keyringFailure: secrets.failure ?? "key-unavailable"
    }
  };
}

// main/browser/cookies/chromium/chromium-cookie-snapshot.ts
var import_node_fs5 = require("node:fs");
var import_node_os = require("node:os");
var import_node_path6 = require("node:path");
var SNAPSHOT_ATTEMPTS = 5;
function removeSnapshotDirectory(path) {
  (0, import_node_fs5.rmSync)(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
function isMissingFileError(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function readFileState(path) {
  try {
    const stats = (0, import_node_fs5.statSync)(path, { bigint: true });
    return {
      device: stats.dev,
      inode: stats.ino,
      size: stats.size,
      modifiedAt: stats.mtimeNs,
      changedAt: stats.ctimeNs
    };
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}
function sameFileState(left, right) {
  if (!left || !right) {
    return left === right;
  }
  return left.device === right.device && left.inode === right.inode && left.size === right.size && left.modifiedAt === right.modifiedAt && left.changedAt === right.changedAt;
}
function removeAttemptFiles(databasePath) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      (0, import_node_fs5.unlinkSync)(databasePath + suffix);
    } catch {
    }
  }
}
function copyStableAttempt(sourcePath, databasePath) {
  const sourceWalPath = `${sourcePath}-wal`;
  const databaseBefore = readFileState(sourcePath);
  const walBefore = readFileState(sourceWalPath);
  if (!databaseBefore) {
    throw new Error("Chromium cookies database does not exist");
  }
  removeAttemptFiles(databasePath);
  copyFileWithWindowsRetry(sourcePath, databasePath);
  if (walBefore) {
    try {
      copyFileWithWindowsRetry(sourceWalPath, `${databasePath}-wal`);
    } catch (error) {
      if (isMissingFileError(error)) {
        return false;
      }
      throw error;
    }
  }
  const databaseAfter = readFileState(sourcePath);
  const walAfter = readFileState(sourceWalPath);
  if (!sameFileState(databaseBefore, databaseAfter) || !sameFileState(walBefore, walAfter)) {
    return false;
  }
  const copiedDatabase = readFileState(databasePath);
  const copiedWal = readFileState(`${databasePath}-wal`);
  return copiedDatabase?.size === databaseBefore.size && (walBefore ? copiedWal?.size === walBefore.size : copiedWal === null);
}
function createChromiumCookieSnapshot(sourcePath, options = {}) {
  const snapshotDir = (0, import_node_fs5.mkdtempSync)(
    (0, import_node_path6.join)(options.tempRoot ?? (0, import_node_os.tmpdir)(), "berth-browser-import-")
  );
  const databasePath = (0, import_node_path6.join)(snapshotDir, options.fileName ?? "Cookies");
  let keepSnapshot = false;
  try {
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
      if (copyStableAttempt(sourcePath, databasePath)) {
        keepSnapshot = true;
        return {
          databasePath,
          cleanup: () => removeSnapshotDirectory(snapshotDir)
        };
      }
    }
    throw new Error(
      "Chromium cookies database changed while creating a snapshot"
    );
  } finally {
    if (!keepSnapshot) {
      removeSnapshotDirectory(snapshotDir);
    }
  }
}

// main/browser-passwords/browser-password-chromium-import.ts
var LOGIN_DATABASE_FILES = [
  "Login Data",
  "Login Data For Account"
];
var CHROME_EPOCH_OFFSET_MS = 11644473600000n;
var HTML_FORM_SCHEME = 0;
function toEpochMs(chromeTime) {
  if (typeof chromeTime !== "bigint" || chromeTime <= 0n) {
    return void 0;
  }
  const ms = Number(chromeTime / 1000n - CHROME_EPOCH_OFFSET_MS);
  return ms > 0 ? ms : void 0;
}
function readLoginRows(databasePath) {
  const database = new import_node_sqlite.DatabaseSync(databasePath, {
    readOnly: true,
    readBigInts: true,
    timeout: 250
  });
  try {
    const columns = new Set(
      database.prepare("PRAGMA table_info(logins)").all().map((column) => column.name)
    );
    const has = (name) => columns.has(name);
    if (!has("origin_url") || !has("username_value") || !has("password_value")) {
      throw new Error("logins table is missing required columns");
    }
    const select = [
      "origin_url",
      "username_value",
      "password_value",
      has("blacklisted_by_user") ? "blacklisted_by_user" : "0 AS blacklisted_by_user",
      has("scheme") ? "scheme" : `${HTML_FORM_SCHEME} AS scheme`,
      has("date_created") ? "date_created" : "0 AS date_created"
    ].join(", ");
    const logins = [];
    for (const row of database.prepare(`SELECT ${select} FROM logins`).all()) {
      const {
        origin_url,
        username_value,
        password_value,
        blacklisted_by_user,
        scheme
      } = row;
      if (Number(blacklisted_by_user) !== 0 || Number(scheme) !== HTML_FORM_SCHEME) {
        continue;
      }
      if (typeof origin_url !== "string" || !(password_value instanceof Uint8Array)) {
        continue;
      }
      if (password_value.length === 0) {
        continue;
      }
      logins.push({
        originUrl: origin_url,
        username: typeof username_value === "string" ? username_value : "",
        encryptedPassword: Buffer.from(password_value),
        createdAt: toEpochMs(row.date_created)
      });
    }
    return logins;
  } finally {
    database.close();
  }
}
function readLoginDatabase(sourcePath, fileName) {
  let snapshot;
  try {
    snapshot = createChromiumCookieSnapshot(sourcePath, { fileName });
  } catch {
    return { ok: false, reason: "copy-failed" };
  }
  try {
    return { ok: true, logins: readLoginRows(snapshot.databasePath) };
  } catch {
    return { ok: false, reason: "read-failed" };
  } finally {
    snapshot.cleanup();
  }
}
function decryptLogins(logins, key) {
  const rows = [];
  const seen = /* @__PURE__ */ new Set();
  let undecryptable = 0;
  for (const login of logins) {
    const version = cookieEncryptionVersion(login.encryptedPassword);
    const decrypted = key && (version === "v10" || version === "v11" || version === "v12") ? decryptChromiumEncryptedValue(login.encryptedPassword, key) : null;
    if (!decrypted) {
      undecryptable += 1;
      continue;
    }
    const password = decrypted.toString("utf8");
    const identity = JSON.stringify([login.originUrl, login.username, password]);
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    rows.push({
      origin: login.originUrl,
      username: login.username,
      password,
      ...login.createdAt === void 0 ? {} : { createdAt: login.createdAt }
    });
  }
  return { rows, undecryptable };
}
function needsKey(logins) {
  return logins.some((login) => {
    const version = cookieEncryptionVersion(login.encryptedPassword);
    return version === "v10" || version === "v11" || version === "v12";
  });
}
async function readChromiumBrowserPasswords(input) {
  const def = CHROMIUM_BROWSERS.find(
    (browser) => browser.family === input.browserFamily
  );
  const root = def ? input.rootPath ?? await browserRootPath(def) : null;
  if (!def || !root || !isSafeBrowserProfileDirectory(input.profileDirectory)) {
    return { ok: false, reason: "not-found" };
  }
  const sources = LOGIN_DATABASE_FILES.map((fileName) => ({
    fileName,
    path: (0, import_node_path7.join)(root, input.profileDirectory, fileName)
  })).filter((source) => (0, import_node_fs6.existsSync)(source.path));
  if (sources.length === 0) {
    return { ok: false, reason: "not-found" };
  }
  const logins = [];
  for (const source of sources) {
    const read = readLoginDatabase(source.path, source.fileName);
    if (!read.ok) {
      return { ok: false, reason: read.reason };
    }
    logins.push(...read.logins);
  }
  const keyNeeded = needsKey(logins);
  const key = keyNeeded ? await (input.getKey ? input.getKey() : getEncryptionKey(def.keychainService, def.keychainAccount, {
    family: def.family
  })) : null;
  if (keyNeeded && !key) {
    return { ok: false, reason: "key-unavailable" };
  }
  return { ok: true, ...decryptLogins(logins, key) };
}

// main/browser-passwords/browser-password-origin.ts
var import_tldts = __toESM(require_cjs());
function parseWebUrl(url) {
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  return parsed.hostname.includes(",") ? null : parsed;
}
function toBrowserPasswordOrigin(url) {
  return parseWebUrl(url)?.origin ?? null;
}
var PASSWORD_DOMAIN_OPTIONS = {
  allowPrivateDomains: true,
  extractHostname: false
};
function registrableDomainOfHost(hostname) {
  return (0, import_tldts.getDomain)(hostname, PASSWORD_DOMAIN_OPTIONS) ?? hostname;
}
function registrableDomainOf(origin) {
  const parsed = parseWebUrl(origin);
  if (!parsed) {
    return null;
  }
  return registrableDomainOfHost(parsed.hostname);
}
function compareByRecency(a, b) {
  const lastUsed = (b.lastUsedAt ?? -1) - (a.lastUsedAt ?? -1);
  return lastUsed !== 0 ? lastUsed : b.updatedAt - a.updatedAt;
}
function matchBrowserPasswordEntries(entries, pageOrigin) {
  const page = parseWebUrl(pageOrigin);
  const exact = [];
  const sameSite = [];
  if (!page) {
    return { exact, sameSite };
  }
  const pageSite = registrableDomainOfHost(page.hostname);
  for (const entry of entries) {
    const candidate = parseWebUrl(entry.origin);
    if (!candidate) {
      continue;
    }
    if (candidate.origin === page.origin) {
      exact.push(entry);
    } else if (candidate.protocol === page.protocol && candidate.port === page.port && registrableDomainOfHost(candidate.hostname) === pageSite) {
      sameSite.push(entry);
    }
  }
  exact.sort(compareByRecency);
  sameSite.sort(compareByRecency);
  return { exact, sameSite };
}

// main/browser-passwords/browser-password-csv-import.ts
var BROWSER_PASSWORD_CSV_MAX_BYTES = 1024 * 1024;
var BROWSER_PASSWORD_CSV_MAX_ROWS = 3e3;
var MAX_URL_LENGTH = 2048;
var MAX_FIELD_LENGTH = 1e3;
var HEADER_ALIASES = {
  url: ["url", "website", "origin", "hostname", "login_uri", "login url"],
  username: ["username", "user", "login", "account", "login_username", "email"],
  password: ["password", "login_password"],
  note: ["note", "notes", "comment", "comments", "extra"],
  name: ["name", "title"]
};
var COLUMNS = [
  "url",
  "username",
  "password",
  "note",
  "name"
];
var HTTP_SCHEME = /^https?:[/\\]*/i;
var NEXT_SCHEME_URL = /,(?=\s*[a-z][a-z\d+.-]*:\/\/)/gi;
var COMPLETE_HOST = /^(?:\[[0-9a-f:.]+\]|localhost|[^.\s@:/?#\\,]+\.[^/\s@:?#\\,]+)$/i;
var NON_HIERARCHICAL_SCHEME = /^(?:mailto|ssh|otpauth|sip|sips|xmpp|acct|tel|sms|urn|news|data|javascript|about|cid|mid|im|pres|geo|magnet|bitcoin):/i;
function isCompleteHostPort(value) {
  if (COMPLETE_HOST.test(value.replace(/:\d{1,5}$/, ""))) {
    return true;
  }
  if (!value.includes("%") && !/[\u0080-\uffff]/.test(value)) {
    return false;
  }
  const parsed = URL.parse(`https://${value}`);
  return parsed !== null && parsed.pathname === "/" && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && COMPLETE_HOST.test(parsed.hostname);
}
function firstNonEmptySegment(value, start) {
  let pos = start;
  while (pos < value.length) {
    const next = value.indexOf(",", pos);
    const end = next === -1 ? value.length : next;
    const trimmed = value.slice(pos, end).trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
    if (next === -1) {
      break;
    }
    pos = next + 1;
  }
  return void 0;
}
function isLaterAuthorityItem(authority, rest, afterComma) {
  if (/^[\s,]*$/.test(rest.slice(afterComma))) {
    return true;
  }
  const nextChar = authority[afterComma];
  if (nextChar !== void 0 && /\s/.test(nextChar)) {
    return true;
  }
  const nextItem = firstNonEmptySegment(authority, afterComma);
  return nextItem !== void 0 && (isCompleteHostPort(nextItem) || NON_HIERARCHICAL_SCHEME.test(nextItem));
}
function trimHttpAuthorityComma(candidate) {
  const schemeMatch = HTTP_SCHEME.exec(candidate);
  if (!schemeMatch) {
    return candidate;
  }
  const schemeLength = schemeMatch[0].length;
  const rest = candidate.slice(schemeLength);
  const pathStart = rest.search(/[/?#\\]/);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  const firstComma = authority.indexOf(",");
  if (firstComma === -1) {
    return candidate;
  }
  const lastAt = authority.lastIndexOf("@");
  if (lastAt !== -1 && firstComma < lastAt) {
    let prevComma = -1;
    let prevAt = -1;
    for (let comma = firstComma; comma !== -1 && comma < lastAt; comma = authority.indexOf(",", comma + 1)) {
      const atInSlice = authority.slice(prevComma + 1, comma).lastIndexOf("@");
      if (atInSlice !== -1) {
        prevAt = prevComma + 1 + atInSlice;
      }
      if (prevComma <= prevAt) {
        const host2 = authority.slice(prevAt + 1, comma).trimEnd();
        if (isCompleteHostPort(host2)) {
          const nextChar = authority[comma + 1];
          if (nextChar !== void 0 && /\s/.test(nextChar)) {
            return candidate.slice(0, schemeLength + comma).trimEnd();
          }
          return null;
        }
      }
      prevComma = comma;
    }
  }
  const hostStart = lastAt + 1;
  const hostComma = authority.indexOf(",", hostStart);
  if (hostComma !== -1) {
    const beforeHost = authority.slice(hostStart, hostComma).trimEnd();
    if (isCompleteHostPort(beforeHost) && isLaterAuthorityItem(authority, rest, hostComma + 1)) {
      return candidate.slice(0, schemeLength + hostComma).trimEnd();
    }
    return "";
  }
  return candidate;
}
function resolveCandidateUrl(raw) {
  const candidate = /[\t\r\n]/.test(raw) ? raw.replace(/[\t\r\n]+/g, "") : raw;
  if (!HTTP_SCHEME.test(candidate)) {
    return "";
  }
  const cleaned = trimHttpAuthorityComma(candidate);
  if (cleaned === null) {
    return null;
  }
  return cleaned.length > 0 && toBrowserPasswordOrigin(cleaned) !== null ? cleaned : "";
}
function extractFirstWebUrl(cell) {
  if (!cell.includes(",")) {
    return cell;
  }
  let start = 0;
  for (const match of cell.matchAll(NEXT_SCHEME_URL)) {
    const resolved = resolveCandidateUrl(cell.slice(start, match.index).trim());
    if (resolved === null) {
      return "";
    }
    if (resolved.length > 0) {
      return resolved;
    }
    start = match.index + 1;
  }
  return resolveCandidateUrl(cell.slice(start).trim()) ?? "";
}
function parseCsvRecords(text2) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  let unreadable = false;
  let i = 0;
  while (i < text2.length) {
    const char = text2[i];
    if (quoted) {
      if (char === '"') {
        if (text2[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        let next = i + 1;
        while (text2[next] === " " || text2[next] === "	") {
          next += 1;
        }
        quoted = false;
        if (next < text2.length && !",\r\n".includes(text2[next])) {
          if (field.includes("\n") || field.includes("\r")) {
            return null;
          }
          unreadable = true;
          i += 1;
          continue;
        }
        i = next;
        continue;
      } else {
        field += char;
      }
      i += 1;
      continue;
    }
    if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      record.push(field);
      records.push(unreadable ? null : record);
      record = [];
      field = "";
      unreadable = false;
      if (char === "\r" && text2[i + 1] === "\n") {
        i += 1;
      }
    } else {
      field += char;
    }
    i += 1;
  }
  if (quoted) {
    return null;
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(unreadable ? null : record);
  }
  return records.filter((r) => r === null || r.length > 1 || r[0] !== "");
}
function resolveColumnIndexes(normalized) {
  const indexes = {};
  for (const column of COLUMNS) {
    for (const alias of HEADER_ALIASES[column]) {
      const index = normalized.indexOf(alias);
      if (index !== -1) {
        indexes[column] = index;
        break;
      }
    }
  }
  return indexes;
}
function exceedsLimits(row) {
  return row.url.length > MAX_URL_LENGTH || row.username.length > MAX_FIELD_LENGTH || row.password.length > MAX_FIELD_LENGTH || row.note.length > MAX_FIELD_LENGTH;
}
function parseBrowserPasswordCsv(text2) {
  if (Buffer.byteLength(text2, "utf8") > BROWSER_PASSWORD_CSV_MAX_BYTES) {
    return { rows: [], invalid: 0, error: "too-large" };
  }
  const records = parseCsvRecords(text2.startsWith("\uFEFF") ? text2.slice(1) : text2);
  if (!records) {
    return { rows: [], invalid: 0, error: "malformed-csv" };
  }
  const [header, ...dataRecords] = records;
  const normalizedHeader = (header ?? []).map((h) => h.trim().toLowerCase());
  const indexes = resolveColumnIndexes(normalizedHeader);
  const emailIndex = normalizedHeader.indexOf("email");
  if (indexes.url === void 0 || indexes.username === void 0 || indexes.password === void 0) {
    return { rows: [], invalid: 0, error: "missing-columns" };
  }
  if (dataRecords.length > BROWSER_PASSWORD_CSV_MAX_ROWS) {
    return { rows: [], invalid: 0, error: "too-many-rows" };
  }
  const cell = (record, column) => {
    const index = indexes[column];
    return index === void 0 ? "" : record[index] ?? "";
  };
  const rows = [];
  let invalid = 0;
  for (const record of dataRecords) {
    if (!record) {
      invalid += 1;
      continue;
    }
    const row = {
      url: extractFirstWebUrl(cell(record, "url").trim()),
      // Proton Pass leaves `username` empty when a login has only an email.
      username: cell(record, "username") || (record[emailIndex] ?? ""),
      password: cell(record, "password"),
      note: cell(record, "note"),
      name: cell(record, "name")
    };
    if (exceedsLimits(row)) {
      invalid += 1;
    } else {
      rows.push(row);
    }
  }
  return { rows, invalid };
}

// main/browser-passwords/browser-password-guest-service.ts
var import_electron11 = require("electron");

// shared/browser/passwords/browser-passwords-types.ts
var BROWSER_PASSWORDS_RENDERER_EVENTS = {
  savePrompt: "browser://password-save-prompt",
  savePromptClosed: "browser://password-save-prompt-closed",
  fieldFocus: "browser://password-field-focus",
  fieldBlur: "browser://password-field-blur"
};
var BROWSER_PASSWORDS_GUEST_CHANNELS = {
  /** Debounced snapshot of the credential forms currently on the page. */
  pageForms: "browserPasswords:guest:pageForms",
  /** Provisional capture: the user typed into a credential form. */
  typed: "browserPasswords:guest:typed",
  /** A submit signal (submit event, Enter, or a click on a submit-like button). */
  submitted: "browserPasswords:guest:submitted",
  /** The form the user typed into was removed or can no longer take focus. */
  formGone: "browserPasswords:guest:formGone",
  /** A submitted form that left the screen reappeared (e.g. after a loading spinner rejected). */
  formReturned: "browserPasswords:guest:formReturned",
  fieldFocused: "browserPasswords:guest:fieldFocused",
  fieldBlurred: "browserPasswords:guest:fieldBlurred",
  fillResult: "browserPasswords:guest:fillResult"
};
var BROWSER_PASSWORDS_TO_GUEST_CHANNELS = {
  /** Turns detection on for this document; until then the preload observes nothing. */
  enable: "browserPasswords:toGuest:enable",
  fill: "browserPasswords:toGuest:fill"
};

// main/browser-passwords/browser-password-store.ts
var import_node_crypto8 = require("node:crypto");

// main/browser-passwords/browser-password-import-merge.ts
var import_node_crypto7 = require("node:crypto");

// main/browser-passwords/browser-password-vault-file.ts
var import_node_fs7 = require("node:fs");

// shared/secure-storage/secret-store.ts
var current = "not-ready";
function setSecretStore(store2) {
  current = store2;
}
function secretStoreGap() {
  return typeof current === "string" ? current : null;
}
function getSecretStore() {
  if (typeof current === "string") {
    throw new Error(`secret store: ${current}`);
  }
  return current;
}

// main/browser-passwords/browser-password-vault-file.ts
var VAULT_FORMAT = "berth-browser-passwords-v1";
var DEFAULT_BROWSER_PASSWORDS_SETTINGS = {
  offerToSave: true,
  fillRequiresReauth: false
};
function browserPasswordsUnavailable(message) {
  return { ok: false, reason: "unavailable", message };
}
function browserPasswordProtectionFailure() {
  const gap = secretStoreGap();
  return gap === null ? null : browserPasswordsUnavailable(gap);
}
function sealBrowserVaultValue(binding, plain) {
  try {
    const payload = JSON.stringify([
      binding.kind,
      binding.id,
      binding.origin,
      plain
    ]);
    return {
      ok: true,
      value: getSecretStore().encryptString(payload).toString("base64")
    };
  } catch {
    return browserPasswordsUnavailable("encryption-unavailable");
  }
}
function unsealBrowserPassword(state, id) {
  return unsealVaultValue(state, "password", id, state.passwords[id]);
}
function unsealBrowserNote(state, id) {
  return id in state.notes ? unsealVaultValue(state, "note", id, state.notes[id]) : { ok: true, value: "" };
}
function unsealVaultValue(state, kind, id, sealed) {
  const entry = state.index.entries.find((candidate) => candidate.id === id);
  if (sealed === void 0 || !entry) {
    return { ok: false, reason: "not-found" };
  }
  try {
    const payload = JSON.parse(
      getSecretStore().decryptString(Buffer.from(sealed, "base64"))
    );
    if (Array.isArray(payload) && payload.length === 4 && payload[0] === kind && payload[1] === id && payload[2] === entry.origin && typeof payload[3] === "string") {
      return { ok: true, value: payload[3] };
    }
  } catch {
  }
  return browserPasswordsUnavailable("unsealable");
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isEntrySummary(value) {
  return isRecord2(value) && typeof value.id === "string" && typeof value.origin === "string" && typeof value.username === "string" && typeof value.createdAt === "number" && typeof value.updatedAt === "number" && (value.lastUsedAt === null || typeof value.lastUsedAt === "number");
}
function parseIndex(json) {
  const value = JSON.parse(json);
  if (!isRecord2(value) || !Array.isArray(value.entries) || !value.entries.every(isEntrySummary) || !Array.isArray(value.neverOrigins) || !value.neverOrigins.every((origin) => typeof origin === "string")) {
    return null;
  }
  const settings = isRecord2(value.settings) ? value.settings : {};
  return {
    entries: value.entries,
    neverOrigins: value.neverOrigins,
    settings: {
      offerToSave: settings.offerToSave !== false,
      fillRequiresReauth: settings.fillRequiresReauth === true
    }
  };
}
function parsePersistedVault(text2) {
  const value = JSON.parse(text2);
  if (!isRecord2(value) || value.version !== 1 || value.format !== VAULT_FORMAT || typeof value.index !== "string" || !isRecord2(value.passwords)) {
    return null;
  }
  const passwords = readSealedMap(value.passwords);
  const notes = value.notes === void 0 ? {} : readSealedMap(value.notes);
  return passwords && notes ? { version: 1, format: VAULT_FORMAT, index: value.index, passwords, notes } : null;
}
function readSealedMap(value) {
  if (!isRecord2(value)) {
    return null;
  }
  const map = {};
  for (const [id, sealed] of Object.entries(value)) {
    if (typeof sealed !== "string") {
      return null;
    }
    map[id] = sealed;
  }
  return map;
}
function isMissingFileError2(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function readBrowserPasswordVault(filePath) {
  let text2;
  try {
    text2 = (0, import_node_fs7.readFileSync)(filePath, "utf8");
  } catch (error) {
    return isMissingFileError2(error) ? {
      ok: true,
      value: {
        index: {
          entries: [],
          neverOrigins: [],
          settings: DEFAULT_BROWSER_PASSWORDS_SETTINGS
        },
        passwords: {},
        notes: {}
      }
    } : browserPasswordsUnavailable("unreadable");
  }
  try {
    const persisted = parsePersistedVault(text2);
    const index = persisted ? parseIndex(
      getSecretStore().decryptString(Buffer.from(persisted.index, "base64"))
    ) : null;
    return persisted && index ? {
      ok: true,
      value: {
        index,
        passwords: persisted.passwords,
        notes: persisted.notes ?? {}
      }
    } : browserPasswordsUnavailable("unsealable");
  } catch {
    return browserPasswordsUnavailable("unsealable");
  }
}
function writeBrowserPasswordVault(filePath, state) {
  try {
    const persisted = {
      version: 1,
      format: VAULT_FORMAT,
      index: getSecretStore().encryptString(JSON.stringify(state.index)).toString("base64"),
      passwords: state.passwords,
      notes: state.notes
    };
    writeSecureFile(filePath, JSON.stringify(persisted));
    return { ok: true, value: true };
  } catch {
    return browserPasswordsUnavailable("save-failed");
  }
}
function withoutBrowserPasswordEntry(state, id) {
  const passwords = { ...state.passwords };
  const notes = { ...state.notes };
  delete passwords[id];
  delete notes[id];
  return {
    index: {
      ...state.index,
      entries: state.index.entries.filter((entry) => entry.id !== id)
    },
    passwords,
    notes
  };
}
function removeBrowserPasswordVaultFile(filePath) {
  try {
    (0, import_node_fs7.rmSync)(filePath, { force: true });
    return { ok: true, value: true };
  } catch {
    return browserPasswordsUnavailable("save-failed");
  }
}
function changeBrowserPasswordVaultEntry(state, entry, change) {
  const id = entry.id;
  const { sealedPassword, sealedNote, ...fields } = change;
  const updated = { ...entry, ...fields };
  const notes = { ...state.notes };
  if (sealedNote === null) {
    delete notes[id];
  } else if (sealedNote !== void 0) {
    notes[id] = sealedNote;
  }
  const next = {
    notes,
    index: {
      ...state.index,
      entries: state.index.entries.map(
        (entry2) => entry2.id === id ? updated : entry2
      )
    },
    passwords: sealedPassword === void 0 ? state.passwords : { ...state.passwords, [id]: sealedPassword }
  };
  return { state: next, entry: updated };
}

// main/browser-passwords/browser-password-import-merge.ts
function mergeBrowserPasswordImportRows(state, rows, now) {
  const summary = {
    imported: 0,
    duplicates: 0,
    conflicts: 0,
    invalid: 0,
    undecryptable: 0
  };
  const entries = [...state.index.entries];
  const passwords = { ...state.passwords };
  const notes = { ...state.notes };
  const keyOf = (origin, username) => JSON.stringify([origin, username]);
  const idByKey = new Map(
    entries.map((entry) => [keyOf(entry.origin, entry.username), entry.id])
  );
  const importedPasswords = /* @__PURE__ */ new Map();
  for (const row of rows) {
    const origin = toBrowserPasswordOrigin(row.origin);
    if (!origin || !row.password) {
      summary.invalid += 1;
      continue;
    }
    const key = keyOf(origin, row.username);
    const existingId = idByKey.get(key);
    if (existingId !== void 0) {
      const batchPassword = importedPasswords.get(existingId);
      const saved = batchPassword === void 0 ? unsealBrowserPassword(state, existingId) : { ok: true, value: batchPassword };
      if (!saved.ok) {
        return saved;
      }
      if (saved.value === row.password) {
        summary.duplicates += 1;
      } else {
        summary.conflicts += 1;
      }
      continue;
    }
    const id = (0, import_node_crypto7.randomUUID)();
    const sealed = sealBrowserVaultValue(
      { kind: "password", id, origin },
      row.password
    );
    if (!sealed.ok) {
      return sealed;
    }
    const createdAt = row.createdAt !== void 0 && Number.isFinite(row.createdAt) && row.createdAt > 0 ? Math.min(row.createdAt, now) : now;
    entries.push({
      id,
      origin,
      username: row.username,
      createdAt,
      updatedAt: now,
      lastUsedAt: null
    });
    passwords[id] = sealed.value;
    if (row.note) {
      const sealedNote = sealBrowserVaultValue(
        { kind: "note", id, origin },
        row.note
      );
      if (!sealedNote.ok) {
        return sealedNote;
      }
      notes[id] = sealedNote.value;
    }
    idByKey.set(key, id);
    importedPasswords.set(id, row.password);
    summary.imported += 1;
  }
  return {
    ok: true,
    value: {
      state: { index: { ...state.index, entries }, passwords, notes },
      summary
    }
  };
}

// main/browser-passwords/browser-password-store.ts
var BrowserPasswordStore = class {
  filePath;
  now;
  cache = null;
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.now = options.now ?? Date.now;
  }
  load() {
    const failure = browserPasswordProtectionFailure();
    if (failure) {
      return failure;
    }
    if (this.cache) {
      return { ok: true, value: this.cache };
    }
    const read = readBrowserPasswordVault(this.filePath);
    if (read.ok) {
      this.cache = read.value;
    }
    return read;
  }
  /** The cache moves only once the file holds `next`. */
  save(next) {
    const written = writeBrowserPasswordVault(this.filePath, next);
    if (written.ok) {
      this.cache = next;
    }
    return written;
  }
  updateEntry(id, change) {
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const state = loaded.value;
    const current2 = state.index.entries.find((entry) => entry.id === id);
    if (!current2) {
      return { ok: false, reason: "not-found" };
    }
    const changed = change(current2, state);
    if (!changed.ok) {
      return changed;
    }
    const { state: next, entry: updated } = changeBrowserPasswordVaultEntry(
      state,
      current2,
      changed.value
    );
    const saved = this.save(next);
    return saved.ok ? { ok: true, value: updated } : saved;
  }
  availability() {
    const loaded = this.load();
    if (loaded.ok) {
      return { available: true };
    }
    return {
      available: false,
      reason: loaded.reason === "unavailable" ? loaded.message : "unreadable"
    };
  }
  list() {
    const loaded = this.load();
    return loaded.ok ? { ok: true, value: [...loaded.value.index.entries] } : loaded;
  }
  findForOrigin(pageOrigin) {
    const loaded = this.load();
    return loaded.ok ? {
      ok: true,
      value: matchBrowserPasswordEntries(
        loaded.value.index.entries,
        pageOrigin
      )
    } : loaded;
  }
  getPassword(id) {
    const loaded = this.load();
    return loaded.ok ? unsealBrowserPassword(loaded.value, id) : loaded;
  }
  getNote(id) {
    const loaded = this.load();
    return loaded.ok ? unsealBrowserNote(loaded.value, id) : loaded;
  }
  updateNote(id, note) {
    return this.updateEntry(id, (current2) => {
      if (!note) {
        return { ok: true, value: { updatedAt: this.now(), sealedNote: null } };
      }
      const sealed = sealBrowserVaultValue(
        { kind: "note", id, origin: current2.origin },
        note
      );
      return sealed.ok ? {
        ok: true,
        value: { updatedAt: this.now(), sealedNote: sealed.value }
      } : sealed;
    });
  }
  add(input) {
    const origin = toBrowserPasswordOrigin(input.origin);
    if (!origin) {
      return { ok: false, reason: "invalid-origin" };
    }
    if (!input.password) {
      return { ok: false, reason: "invalid-password" };
    }
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const state = loaded.value;
    const existing = state.index.entries.find(
      (entry2) => entry2.origin === origin && entry2.username === input.username
    );
    if (existing) {
      const updated = this.updatePassword(existing.id, input.password);
      return updated.ok ? { ok: true, value: { entry: updated.value, created: false } } : updated;
    }
    const id = (0, import_node_crypto8.randomUUID)();
    const sealed = sealBrowserVaultValue(
      { kind: "password", id, origin },
      input.password
    );
    if (!sealed.ok) {
      return sealed;
    }
    const now = this.now();
    const entry = {
      id,
      origin,
      username: input.username,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null
    };
    const saved = this.save({
      index: { ...state.index, entries: [...state.index.entries, entry] },
      passwords: { ...state.passwords, [entry.id]: sealed.value },
      notes: state.notes
    });
    return saved.ok ? { ok: true, value: { entry, created: true } } : saved;
  }
  updatePassword(id, password) {
    if (!password) {
      return { ok: false, reason: "invalid-password" };
    }
    return this.updateEntry(id, (current2) => {
      const sealed = sealBrowserVaultValue(
        { kind: "password", id, origin: current2.origin },
        password
      );
      return sealed.ok ? {
        ok: true,
        value: { updatedAt: this.now(), sealedPassword: sealed.value }
      } : sealed;
    });
  }
  updateUsername(id, username) {
    return this.updateEntry(
      id,
      (current2, state) => state.index.entries.some(
        (entry) => entry.id !== id && entry.origin === current2.origin && entry.username === username
      ) ? { ok: false, reason: "duplicate" } : { ok: true, value: { username, updatedAt: this.now() } }
    );
  }
  markUsed(id) {
    return this.updateEntry(id, () => ({
      ok: true,
      value: { lastUsedAt: this.now() }
    }));
  }
  remove(id) {
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    if (!loaded.value.index.entries.some((entry) => entry.id === id)) {
      return { ok: false, reason: "not-found" };
    }
    return this.save(withoutBrowserPasswordEntry(loaded.value, id));
  }
  isNever(origin) {
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const normalized = toBrowserPasswordOrigin(origin);
    return {
      ok: true,
      value: normalized !== null && loaded.value.index.neverOrigins.includes(normalized)
    };
  }
  addNever(origin) {
    return this.changeNever(
      origin,
      (origins, normalized) => origins.includes(normalized) ? null : [...origins, normalized]
    );
  }
  removeNever(origin) {
    return this.changeNever(
      origin,
      (origins, target) => origins.includes(target) ? origins.filter((o) => o !== target) : null,
      true
    );
  }
  /** `change` returns null when there is nothing to write. */
  changeNever(origin, change, allowStored = false) {
    const normalized = toBrowserPasswordOrigin(origin);
    if (!normalized && !allowStored) {
      return { ok: false, reason: "invalid-origin" };
    }
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const state = loaded.value;
    const target = normalized ?? origin;
    if (!normalized && !state.index.neverOrigins.includes(target)) {
      return { ok: false, reason: "invalid-origin" };
    }
    const neverOrigins = change(state.index.neverOrigins, target);
    return neverOrigins ? this.save({ ...state, index: { ...state.index, neverOrigins } }) : { ok: true, value: true };
  }
  listNever() {
    const loaded = this.load();
    return loaded.ok ? { ok: true, value: [...loaded.value.index.neverOrigins] } : loaded;
  }
  importRows(rows) {
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const merged = mergeBrowserPasswordImportRows(
      loaded.value,
      rows,
      this.now()
    );
    if (!merged.ok) {
      return merged;
    }
    const { state, summary } = merged.value;
    const saved = summary.imported > 0 ? this.save(state) : null;
    return saved && !saved.ok ? saved : { ok: true, value: summary };
  }
  settings() {
    const loaded = this.load();
    return loaded.ok ? loaded.value.index.settings : { ...DEFAULT_BROWSER_PASSWORDS_SETTINGS, offerToSave: false };
  }
  updateSettings(change) {
    const loaded = this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const { index } = loaded.value;
    return this.save({
      ...loaded.value,
      index: { ...index, settings: { ...index.settings, ...change } }
    });
  }
  /** Removes every login and never-save site whatever state the file is in; settings stay. */
  deleteAll() {
    const loaded = this.load();
    const removed = this.deleteFile();
    return removed.ok && loaded.ok ? this.updateSettings(loaded.value.index.settings) : removed;
  }
  deleteFile() {
    const removed = removeBrowserPasswordVaultFile(this.filePath);
    if (removed.ok) {
      this.cache = null;
    }
    return removed;
  }
};

// main/browser-passwords/browser-password-vault-access.ts
var vault = null;
function openBrowserPasswordVault(filePath) {
  vault = new BrowserPasswordStore(filePath);
}
function browserPasswordVault() {
  if (!vault) {
    throw new Error("browser password vault is not open");
  }
  return vault;
}
function availableBrowserPasswordVault() {
  return vault?.availability().available ? vault : null;
}

// main/browser-passwords/browser-password-picker-keyboard.ts
function attachBrowserPasswordPickerKeyboard(guest, state, close) {
  guest.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.key !== "ArrowDown" && input.key !== "Escape" || input.control || input.meta || input.alt || input.shift || input.isAutoRepeat || getBrowserGuestHost().isInjectingInput(guest) || !state.focusedField || !availableBrowserPasswordVault()) {
      return;
    }
    if (input.key === "Escape") {
      close();
      return;
    }
    const host2 = getBrowserGuestHost();
    event.preventDefault();
    state.pickerFocusTransfer = true;
    host2.focusRenderer();
    host2.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldFocus, {
      ...state.focusedField,
      keyboardSelection: true
    });
  });
}

// main/browser-passwords/browser-password-guest-service.ts
var import_node_crypto10 = require("node:crypto");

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

// main/browser-passwords/browser-password-login-tracker.ts
var NEXT_DOCUMENT_SETTLE_MS = 2500;
var USERNAME_CANDIDATE_TTL_MS = 5 * 60 * 1e3;
var MAX_USERNAME_CANDIDATES = 10;
function hasSecret(capture) {
  return Boolean(capture.password || capture.newPassword);
}
var BrowserPasswordLoginTracker = class {
  constructor(options) {
    this.options = options;
  }
  options;
  pendingCapture = null;
  attempt = null;
  lastSameDocSuccess = null;
  usernameCandidates = [];
  typed(origin, capture) {
    if (hasSecret(capture)) {
      this.pendingCapture = { origin, capture };
    } else if (this.pendingCapture?.origin === origin && this.pendingCapture.capture.formSignature === capture.formSignature) {
      this.pendingCapture = null;
    }
  }
  submitted(origin, capture) {
    if (!hasSecret(capture)) {
      if (capture.username) {
        this.rememberUsername(origin, capture.username);
      }
      return;
    }
    this.startAttempt(origin, capture, "submitted");
    this.schedule(BROWSER_PASSWORD_SAME_DOCUMENT_FAILURE_MS, () => {
      if (this.attempt?.stage === "submitted") {
        this.dropAttempt();
      }
    });
  }
  navigationStarted(rendererInitiated) {
    this.lastSameDocSuccess = null;
    if (this.attempt && (this.attempt.stage === "submitted" || rendererInitiated)) {
      this.attempt.stage = "navigating";
      this.cancelTimer();
      return;
    }
    if (this.pendingCapture && rendererInitiated) {
      this.startAttempt(
        this.pendingCapture.origin,
        this.pendingCapture.capture,
        "navigating"
      );
      return;
    }
    this.pendingCapture = null;
    this.dropAttempt();
  }
  navigated(httpStatus) {
    if (this.attempt?.stage !== "navigating") {
      return;
    }
    if (httpStatus >= 400) {
      this.dropAttempt();
    }
  }
  /** The next document is parsed; from here it has a moment to show the same form again. */
  documentReady() {
    if (this.attempt?.stage === "navigating") {
      this.awaitSettle();
    }
  }
  /** Page forms matter only while a login that navigated here waits to settle. */
  wantsPageForms() {
    return this.attempt?.stage === "loaded";
  }
  pageForms(forms) {
    const attempt = this.attempt;
    if (attempt?.stage === "loaded" && forms.some((form) => isSameBrowserPasswordForm(form, attempt.capture))) {
      this.dropAttempt();
    }
  }
  formGone(formSignature) {
    const attempt = this.attempt;
    if (attempt && attempt.stage !== "navigating" && attempt.capture.formSignature === formSignature) {
      this.succeed();
    }
  }
  formReturned(formSignature) {
    if (this.attempt?.stage === "submitted" && this.attempt.capture.formSignature === formSignature) {
      if (this.attempt.capture.username && !this.peekUsername(this.attempt.origin)) {
        this.rememberUsername(
          this.attempt.origin,
          this.attempt.capture.username
        );
      }
      this.dropAttempt();
      return;
    }
    if (this.lastSameDocSuccess?.formSignature === formSignature) {
      const retracted = this.lastSameDocSuccess;
      this.lastSameDocSuccess = null;
      if (retracted.username && !this.peekUsername(retracted.origin)) {
        this.rememberUsername(retracted.origin, retracted.username);
      }
      this.options.onLoginRetracted?.();
    }
  }
  dispose() {
    this.dropAttempt();
    this.lastSameDocSuccess = null;
    this.pendingCapture = null;
    this.usernameCandidates = [];
  }
  startAttempt(origin, capture, stage) {
    this.cancelTimer();
    this.pendingCapture = null;
    this.lastSameDocSuccess = null;
    if (capture.username) {
      this.clearUsername(origin);
    }
    this.attempt = {
      origin,
      capture,
      fallbackUsername: capture.username ? null : this.peekUsername(origin),
      startedAt: this.options.now(),
      stage,
      cancelTimer: null
    };
  }
  awaitSettle() {
    if (!this.attempt) {
      return;
    }
    this.attempt.stage = "loaded";
    this.schedule(NEXT_DOCUMENT_SETTLE_MS, () => {
      if (this.attempt?.stage === "loaded") {
        this.succeed();
      }
    });
  }
  succeed() {
    const attempt = this.attempt;
    if (!attempt) {
      return;
    }
    const isSameDoc = attempt.stage === "submitted";
    this.cancelTimer();
    this.attempt = null;
    this.pendingCapture = null;
    const username = attempt.capture.username || attempt.fallbackUsername;
    this.clearUsername(attempt.origin, attempt.startedAt);
    this.lastSameDocSuccess = isSameDoc ? {
      origin: attempt.origin,
      formSignature: attempt.capture.formSignature,
      username
    } : null;
    this.options.onLoginSucceeded({
      origin: attempt.origin,
      capture: attempt.capture,
      username
    });
  }
  navigationFailed() {
    this.dropAttempt();
  }
  dropAttempt() {
    this.cancelTimer();
    this.pendingCapture = null;
    this.attempt = null;
  }
  schedule(delayMs, run) {
    if (!this.attempt) {
      return;
    }
    this.cancelTimer();
    this.attempt.cancelTimer = this.options.schedule(delayMs, run);
  }
  cancelTimer() {
    this.attempt?.cancelTimer?.();
    if (this.attempt) {
      this.attempt.cancelTimer = null;
    }
  }
  rememberUsername(origin, username) {
    const site = registrableDomainOf(origin);
    if (!site) {
      return;
    }
    this.usernameCandidates = [
      { site, username, at: this.options.now() },
      ...this.usernameCandidates.filter((candidate) => candidate.site !== site)
    ].slice(0, MAX_USERNAME_CANDIDATES);
  }
  peekUsername(origin) {
    const site = registrableDomainOf(origin);
    const cutoff = this.options.now() - USERNAME_CANDIDATE_TTL_MS;
    const candidate = this.usernameCandidates.find(
      (entry) => entry.site === site && entry.at >= cutoff
    );
    return candidate?.username ?? null;
  }
  clearUsername(origin, maxAt = Number.POSITIVE_INFINITY) {
    const site = registrableDomainOf(origin);
    if (!site) {
      return;
    }
    this.usernameCandidates = this.usernameCandidates.filter(
      (entry) => entry.site !== site || entry.at > maxAt
    );
  }
};

// main/browser-passwords/browser-password-save-prompts.ts
var import_node_crypto9 = require("node:crypto");

// main/browser-passwords/browser-password-save-decision.ts
function decideBrowserPasswordSave(input) {
  const username = input.username?.trim() ?? "";
  if (username) {
    const sameUser = input.saved.find((login) => login.username === username);
    if (!sameUser) {
      return { kind: "save", username, password: input.password };
    }
    return sameUser.password === input.password ? { kind: "none", usedEntryId: sameUser.id } : {
      kind: "update",
      entryId: sameUser.id,
      username,
      password: input.password
    };
  }
  const samePassword = input.saved.find(
    (login) => login.password === input.password
  );
  if (samePassword) {
    return { kind: "none", usedEntryId: samePassword.id };
  }
  const onlySaved = input.saved.length === 1 ? input.saved[0] : void 0;
  if (input.formKind === "change" && onlySaved) {
    return {
      kind: "update",
      entryId: onlySaved.id,
      username: onlySaved.username,
      password: input.password
    };
  }
  return { kind: "save", username: "", password: input.password };
}

// main/browser-passwords/browser-password-save-prompts.ts
var SAVE_PROMPT_TTL_MS = 5 * 60 * 1e3;
var prompts = /* @__PURE__ */ new Map();
function offerBrowserPasswordSave(input) {
  const { vault: vault2, login } = input;
  const password = login.capture.newPassword ?? login.capture.password;
  const never = vault2.isNever(login.origin);
  if (!password || !never.ok || never.value) {
    return null;
  }
  const matches2 = vault2.findForOrigin(login.origin);
  if (!matches2.ok) {
    return null;
  }
  const saved = matches2.value.exact.flatMap((entry) => {
    const stored = vault2.getPassword(entry.id);
    return stored.ok ? [{ id: entry.id, username: entry.username, password: stored.value }] : [];
  });
  const decision = decideBrowserPasswordSave({
    username: login.username,
    password,
    formKind: login.capture.kind,
    saved
  });
  if (decision.kind === "none") {
    if (decision.usedEntryId) {
      vault2.markUsed(decision.usedEntryId);
    }
    return null;
  }
  const host2 = getBrowserGuestHost();
  const tabId = host2.tabIdOf(input.guestId);
  if (!tabId) {
    return null;
  }
  for (const [promptId, pending] of prompts) {
    if (pending.prompt.tabId === tabId) {
      closePrompt2(promptId);
    }
  }
  const prompt = {
    promptId: (0, import_node_crypto9.randomUUID)(),
    tabId,
    origin: login.origin,
    username: decision.username,
    mode: decision.kind
  };
  prompts.set(prompt.promptId, {
    prompt,
    guestId: input.guestId,
    vault: vault2,
    password: decision.password,
    existingEntryId: decision.kind === "update" ? decision.entryId : null,
    expireTimer: setTimeout(
      () => closePrompt2(prompt.promptId),
      SAVE_PROMPT_TTL_MS
    )
  });
  host2.send(BROWSER_PASSWORDS_RENDERER_EVENTS.savePrompt, prompt);
  return prompt.promptId;
}
function closeBrowserPasswordSavePrompt(promptId) {
  closePrompt2(promptId);
}
function closePrompt2(promptId) {
  const pending = prompts.get(promptId);
  if (!pending) {
    return;
  }
  prompts.delete(promptId);
  clearTimeout(pending.expireTimer);
  getBrowserGuestHost().send(
    BROWSER_PASSWORDS_RENDERER_EVENTS.savePromptClosed,
    { promptId }
  );
}
function closeBrowserPasswordSavePromptsForGuest(guestId) {
  for (const [promptId, pending] of prompts) {
    if (pending.guestId === guestId) {
      closePrompt2(promptId);
    }
  }
}
function respondToBrowserPasswordSavePrompt(response) {
  const pending = prompts.get(response.promptId);
  if (!pending) {
    return false;
  }
  closePrompt2(response.promptId);
  if (response.action === "dismiss") {
    return true;
  }
  const { vault: vault2 } = pending;
  if (response.action === "never") {
    return vault2.addNever(pending.prompt.origin).ok;
  }
  if (pending.existingEntryId) {
    return vault2.updatePassword(pending.existingEntryId, pending.password).ok;
  }
  const username = (response.username ?? pending.prompt.username).trim();
  return vault2.add({
    origin: pending.prompt.origin,
    username,
    password: pending.password
  }).ok;
}

// main/browser-passwords/browser-password-reauth.ts
var import_electron10 = require("electron");
var REAUTH_VALIDITY_MS = 5 * 60 * 1e3;
var REASONS = {
  show: ["show a saved password", "显示已保存的密码"],
  copy: ["copy a saved password", "拷贝已保存的密码"],
  fill: ["fill a saved password", "填充已保存的密码"],
  settings: ["change password settings", "更改密码设置"],
  "delete-all": ["delete all saved passwords", "删除全部已保存的密码"]
};
var lastReauthAt = null;
var touchIdEnrolled = null;
function isTouchIdEnrolled() {
  touchIdEnrolled ??= runProcess({
    program: "/usr/bin/bioutil",
    args: ["-c"],
    timeoutMs: 5e3
  }).then(
    (result) => result.code === 0 && Number(/(\d+) biometric template/.exec(result.stdout)?.[1]) > 0
  ).catch(() => false);
  return touchIdEnrolled;
}
async function browserPasswordReauthMethod() {
  if (process.platform !== "darwin") {
    return "none";
  }
  if (import_electron10.systemPreferences.canPromptTouchID()) {
    return "touch-id";
  }
  return await isTouchIdEnrolled() ? "touch-id-unavailable" : "none";
}
async function confirmBrowserPasswordOwner(reason, options = {}) {
  const now = Date.now();
  if (!options.always && lastReauthAt !== null && now - lastReauthAt < REAUTH_VALIDITY_MS) {
    return true;
  }
  const method = await browserPasswordReauthMethod();
  if (method !== "touch-id") {
    return method === "none";
  }
  try {
    await import_electron10.systemPreferences.promptTouchID(
      REASONS[reason][import_electron10.app.getLocale().startsWith("zh") ? 1 : 0]
    );
  } catch {
    return false;
  }
  lastReauthAt = Date.now();
  return true;
}
async function confirmBrowserPasswordFill() {
  return !browserPasswordVault().settings().fillRequiresReauth || confirmBrowserPasswordOwner("fill", { always: true });
}

// main/browser-passwords/browser-password-guest-payloads.ts
var FORM_KINDS = [
  "login",
  "signup",
  "change",
  "username-only"
];
var MAX_SHORT_TEXT = 2048;
var MAX_SECRET_TEXT = 1e3;
var MAX_FORMS = 50;
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isText(value, max) {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
function isOptionalText(value, max) {
  return value === null || typeof value === "string" && value.length <= max;
}
function isFormKind(value) {
  return typeof value === "string" && FORM_KINDS.includes(value);
}
function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}
function readRect(value) {
  if (!isRecord3(value)) {
    return null;
  }
  const { x, y, width, height } = value;
  return isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(width) && isFiniteNumber(height) ? { x, y, width, height } : null;
}
function readBrowserPasswordFormSummary(value) {
  if (!isRecord3(value)) {
    return null;
  }
  const { formSignature, kind, usernameFieldName, passwordFieldName, action } = value;
  if (!isText(formSignature, MAX_SHORT_TEXT) || !isFormKind(kind) || !isOptionalText(usernameFieldName, MAX_SHORT_TEXT) || !isOptionalText(passwordFieldName, MAX_SHORT_TEXT) || !isOptionalText(action, MAX_SHORT_TEXT)) {
    return null;
  }
  return {
    formSignature,
    kind,
    usernameFieldName,
    passwordFieldName,
    action
  };
}
function readBrowserPasswordFormSummaries(value) {
  if (!isRecord3(value) || !Array.isArray(value.forms) || value.forms.length > MAX_FORMS) {
    return null;
  }
  const forms = value.forms.map(readBrowserPasswordFormSummary);
  return forms.every((form) => form !== null) ? forms : null;
}
function readBrowserPasswordCapture(value) {
  const summary = readBrowserPasswordFormSummary(value);
  if (!summary || !isRecord3(value)) {
    return null;
  }
  const { username, password, newPassword } = value;
  if (!isOptionalText(username, MAX_SECRET_TEXT) || !isOptionalText(password, MAX_SECRET_TEXT) || !isOptionalText(newPassword, MAX_SECRET_TEXT)) {
    return null;
  }
  return {
    ...summary,
    username: username || null,
    password: password || null,
    newPassword: newPassword || null
  };
}
function readBrowserPasswordSubmitted(value) {
  const capture = readBrowserPasswordCapture(value);
  if (!capture || !isRecord3(value)) {
    return null;
  }
  const { source } = value;
  return source === "submit" || source === "enter" || source === "button" ? { ...capture, source } : null;
}
function readBrowserPasswordFieldFocused(value) {
  if (!isRecord3(value)) {
    return null;
  }
  const { fieldToken, formSignature, role, viewportWidth } = value;
  const rect = readRect(value.rect);
  if (!isText(fieldToken, MAX_SHORT_TEXT) || !isText(formSignature, MAX_SHORT_TEXT) || role !== "username" && role !== "password" && role !== "new-password" || !isFiniteNumber(viewportWidth) || !rect) {
    return null;
  }
  return { fieldToken, formSignature, role, rect, viewportWidth };
}
function readBrowserPasswordToken(value, key) {
  if (!isRecord3(value)) {
    return null;
  }
  const token = value[key];
  return isText(token, MAX_SHORT_TEXT) ? token : null;
}
function readBrowserPasswordFillResult(value) {
  if (!isRecord3(value)) {
    return null;
  }
  const { requestId, ok, reason } = value;
  if (!isText(requestId, MAX_SHORT_TEXT) || typeof ok !== "boolean") {
    return null;
  }
  return reason === "field-gone" || reason === "not-visible" || reason === "not-editable" || reason === "username-mismatch" ? { requestId, ok, reason } : { requestId, ok };
}

// main/browser-passwords/browser-password-guest-service.ts
var FILL_REPLY_TIMEOUT_MS = 3e3;
var guests = /* @__PURE__ */ new Map();
var pendingFills = /* @__PURE__ */ new Map();
var guestHandlersInstalled = false;
function attachBrowserPasswordGuest(guest) {
  installGuestHandlers();
  if (guests.has(guest.id)) {
    return;
  }
  let lastOfferedPromptId = null;
  const state = {
    guest,
    tracker: new BrowserPasswordLoginTracker({
      onLoginSucceeded: (login) => {
        const vault2 = availableBrowserPasswordVault();
        lastOfferedPromptId = vault2?.settings().offerToSave ? offerBrowserPasswordSave({ guestId: guest.id, vault: vault2, login }) : null;
      },
      onLoginRetracted: () => {
        if (lastOfferedPromptId) {
          closeBrowserPasswordSavePrompt(lastOfferedPromptId);
          lastOfferedPromptId = null;
        }
      },
      schedule: (delayMs, run) => {
        const timer = setTimeout(run, delayMs);
        return () => clearTimeout(timer);
      },
      now: Date.now
    }),
    focusedField: null,
    pickerFocusTransfer: false
  };
  guests.set(guest.id, state);
  attachBrowserPasswordPickerKeyboard(guest, state, () => clearFocus(state));
  guest.on("dom-ready", () => {
    state.tracker.documentReady();
    enableDetection(state);
  });
  guest.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) {
      return;
    }
    clearFocus(state);
    state.tracker.navigationStarted(details.initiator != null);
  });
  guest.on("did-fail-load", (_e, _c, _d, _u, isMain) => {
    if (isMain) {
      state.tracker.navigationFailed();
    }
  });
  guest.on("did-navigate", (_e, _u, code) => state.tracker.navigated(code));
  guest.once("destroyed", () => {
    state.tracker.dispose();
    guests.delete(guest.id);
    closeBrowserPasswordSavePromptsForGuest(guest.id);
  });
}
function enableDetection(state) {
  if (availableBrowserPasswordVault()) {
    const enable = {
      reportPageForms: state.tracker.wantsPageForms()
    };
    state.guest.send(BROWSER_PASSWORDS_TO_GUEST_CHANNELS.enable, enable);
  }
}
function enableBrowserPasswordGuests() {
  for (const state of guests.values()) {
    enableDetection(state);
  }
}
function guestMessageContext(event) {
  const state = guests.get(event.sender.id);
  const frame = event.senderFrame;
  if (!state || !frame || frame !== state.guest.mainFrame || !availableBrowserPasswordVault()) {
    return null;
  }
  const origin = toBrowserPasswordOrigin(frame.origin);
  return origin ? { state, origin } : null;
}
function installGuestHandlers() {
  if (guestHandlersInstalled) {
    return;
  }
  guestHandlersInstalled = true;
  const channels = BROWSER_PASSWORDS_GUEST_CHANNELS;
  const onGuest = (channel, read, handle) => {
    import_electron11.ipcMain.on(channel, (event, payload) => {
      const context = guestMessageContext(event);
      const value = read(payload);
      if (context && value) {
        handle(context, value);
      }
    });
  };
  onGuest(
    channels.typed,
    readBrowserPasswordCapture,
    (ctx, capture) => ctx.state.tracker.typed(ctx.origin, capture)
  );
  onGuest(
    channels.submitted,
    readBrowserPasswordSubmitted,
    (ctx, submitted) => ctx.state.tracker.submitted(ctx.origin, submitted)
  );
  const readSig = (payload) => readBrowserPasswordToken(payload, "formSignature");
  onGuest(
    channels.formGone,
    readSig,
    (ctx, sig) => ctx.state.tracker.formGone(sig)
  );
  onGuest(
    channels.formReturned,
    readSig,
    (ctx, sig) => ctx.state.tracker.formReturned(sig)
  );
  onGuest(
    channels.pageForms,
    readBrowserPasswordFormSummaries,
    (ctx, forms) => ctx.state.tracker.pageForms(forms)
  );
  onGuest(
    channels.fieldFocused,
    readBrowserPasswordFieldFocused,
    (ctx, focused) => showSuggestions(ctx.state, ctx.origin, focused)
  );
  import_electron11.ipcMain.on(channels.fieldBlurred, (event, payload) => {
    const context = guestMessageContext(event);
    const fieldToken = readBrowserPasswordToken(payload, "fieldToken");
    if (context && fieldToken && context.state.focusedField?.fieldToken === fieldToken) {
      if (context.state.pickerFocusTransfer && readBrowserPasswordToken(payload, "reason") === "focusout") {
        context.state.pickerFocusTransfer = false;
        return;
      }
      clearFocus(context.state);
    }
  });
  onGuest(
    channels.fillResult,
    readBrowserPasswordFillResult,
    (_ctx, result) => {
      const pending = pendingFills.get(result.requestId);
      if (pending) {
        pendingFills.delete(result.requestId);
        clearTimeout(pending.timer);
        pending.resolve(result);
      }
    }
  );
}
function showSuggestions(state, origin, focused) {
  if (focused.role === "new-password") {
    return;
  }
  const matches2 = availableBrowserPasswordVault()?.findForOrigin(origin);
  if (!matches2?.ok) {
    return;
  }
  const suggestions = [
    ...matches2.value.exact.map((entry) => ({ entry, exactOrigin: true })),
    ...matches2.value.sameSite.map((entry) => ({ entry, exactOrigin: false }))
  ].map(({ entry, exactOrigin }) => ({
    entryId: entry.id,
    username: entry.username,
    origin: entry.origin,
    exactOrigin
  }));
  if (suggestions.length === 0) {
    return;
  }
  const host2 = getBrowserGuestHost();
  const tabId = host2.tabIdOf(state.guest.id);
  if (!tabId) {
    return;
  }
  const payload = {
    tabId,
    fieldToken: focused.fieldToken,
    role: focused.role,
    rect: focused.rect,
    viewportWidth: focused.viewportWidth,
    suggestions
  };
  state.focusedField = payload;
  state.pickerFocusTransfer = false;
  host2.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldFocus, payload);
}
function clearFocus(state) {
  const fieldToken = state.focusedField?.fieldToken;
  if (!fieldToken) {
    return;
  }
  state.focusedField = null;
  state.pickerFocusTransfer = false;
  const host2 = getBrowserGuestHost();
  const tabId = host2.tabIdOf(state.guest.id);
  if (tabId) {
    const payload = {
      tabId,
      fieldToken
    };
    host2.send(BROWSER_PASSWORDS_RENDERER_EVENTS.fieldBlur, payload);
  }
}
async function fillBrowserPassword(input) {
  const guestId = getBrowserGuestHost().guestIdOf(input.tabId);
  const state = guestId === null ? void 0 : guests.get(guestId);
  const vault2 = availableBrowserPasswordVault();
  if (!state || !vault2 || state.guest.isDestroyed()) {
    return { ok: false, reason: "unavailable" };
  }
  const frame = state.guest.mainFrame;
  const origin = toBrowserPasswordOrigin(frame.origin);
  const matches2 = origin ? vault2.findForOrigin(origin) : null;
  const entry = matches2?.ok ? [...matches2.value.exact, ...matches2.value.sameSite].find(
    (item) => item.id === input.entryId
  ) : void 0;
  if (entry) {
    if (!await confirmBrowserPasswordFill()) {
      return { ok: false, reason: "unavailable" };
    }
  }
  if (state.guest.isDestroyed() || frame.isDestroyed() || frame.detached || frame !== state.guest.mainFrame || toBrowserPasswordOrigin(frame.origin) !== origin) {
    return { ok: false, reason: "unavailable" };
  }
  const password = entry ? vault2.getPassword(entry.id) : null;
  if (!entry || !password?.ok) {
    return { ok: false, reason: "unavailable" };
  }
  const request = {
    requestId: (0, import_node_crypto10.randomUUID)(),
    fieldToken: input.fieldToken,
    username: entry.username || null,
    password: password.value
  };
  const result = await new Promise((resolve) => {
    pendingFills.set(request.requestId, {
      resolve,
      timer: setTimeout(() => {
        pendingFills.delete(request.requestId);
        resolve({
          requestId: request.requestId,
          ok: false,
          reason: "field-gone"
        });
      }, FILL_REPLY_TIMEOUT_MS)
    });
    frame.send(BROWSER_PASSWORDS_TO_GUEST_CHANNELS.fill, request);
  });
  if (result.ok) {
    vault2.markUsed(entry.id);
  }
  return result;
}

// main/browser-passwords/browser-password-commands.ts
var CLIPBOARD_CLEAR_MS = 12e4;
function text(value) {
  return typeof value === "string" ? value : "";
}
function siteOrigin(site) {
  const trimmed = site.trim();
  return toBrowserPasswordOrigin(
    trimmed.includes("://") ? trimmed : `https://${trimmed}`
  );
}
function editFailure(result) {
  if (result.ok) {
    return { ok: true };
  }
  if (result.reason === "duplicate" || result.reason === "invalid-password") {
    return { ok: false, reason: result.reason };
  }
  return {
    ok: false,
    reason: result.reason === "invalid-origin" ? "invalid-site" : "unavailable"
  };
}
async function importSources() {
  if (process.platform === "win32") {
    return [];
  }
  const sources = [];
  for (const browser of CHROMIUM_BROWSERS) {
    const root = await browserRootPath(browser);
    if (!root || !(0, import_node_fs8.existsSync)(root)) {
      continue;
    }
    const profiles = discoverChromiumProfiles(root).profiles.filter(
      ({ directory }) => LOGIN_DATABASE_FILES.some(
        (file) => (0, import_node_fs8.existsSync)((0, import_node_path8.join)(root, directory, file))
      )
    );
    for (const profile of profiles) {
      sources.push({
        browserFamily: browser.family,
        browserLabel: browser.label,
        profileDirectory: profile.directory,
        profileLabel: profiles.length > 1 ? profile.account ?? profile.name : null
      });
    }
  }
  return sources;
}
async function importCsv() {
  const vault2 = browserPasswordVault();
  if (!vault2.availability().available) {
    return { ok: false, reason: "unavailable" };
  }
  const parent = import_electron12.BrowserWindow.getFocusedWindow();
  const options = {
    properties: ["openFile"],
    filters: [{ name: "CSV", extensions: ["csv"] }]
  };
  const picked = parent ? await import_electron12.dialog.showOpenDialog(parent, options) : await import_electron12.dialog.showOpenDialog(options);
  const filePath = picked.filePaths[0];
  if (picked.canceled || !filePath) {
    return { ok: false, reason: "canceled" };
  }
  try {
    if ((await (0, import_promises3.stat)(filePath)).size > BROWSER_PASSWORD_CSV_MAX_BYTES) {
      return { ok: false, reason: "failed", detail: "too-large" };
    }
    const parsed = parseBrowserPasswordCsv(await (0, import_promises3.readFile)(filePath, "utf8"));
    if (parsed.error) {
      return { ok: false, reason: "failed", detail: parsed.error };
    }
    const imported = vault2.importRows(
      parsed.rows.map(({ url, username, password, note }) => ({
        origin: url,
        username,
        password,
        note
      }))
    );
    return imported.ok ? {
      ok: true,
      summary: {
        ...imported.value,
        invalid: imported.value.invalid + parsed.invalid
      }
    } : { ok: false, reason: "failed" };
  } catch {
    return { ok: false, reason: "failed", detail: "read-failed" };
  }
}
async function importFromBrowser(args) {
  const vault2 = browserPasswordVault();
  const source = CHROMIUM_BROWSERS.find(
    (browser) => browser.family === args.browserFamily
  );
  if (!source || !vault2.availability().available) {
    return { ok: false, reason: "unavailable" };
  }
  const read = await readChromiumBrowserPasswords({
    browserFamily: source.family,
    profileDirectory: text(args.profileDirectory)
  });
  if (!read.ok) {
    return { ok: false, reason: "failed", detail: read.reason };
  }
  const imported = vault2.importRows(read.rows);
  return imported.ok ? {
    ok: true,
    summary: { ...imported.value, undecryptable: read.undecryptable }
  } : { ok: false, reason: "failed" };
}
var handlers = {
  status: async () => ({
    availability: browserPasswordVault().availability(),
    settings: browserPasswordVault().settings(),
    reauthMethod: await browserPasswordReauthMethod()
  }),
  list: () => {
    const listed = browserPasswordVault().list();
    return listed.ok ? listed.value : [];
  },
  updateSettings: async ({ offerToSave, fillRequiresReauth }) => {
    if (fillRequiresReauth === false && browserPasswordVault().settings().fillRequiresReauth && !await confirmBrowserPasswordOwner("settings", {
      always: true
    })) {
      return false;
    }
    return browserPasswordVault().updateSettings({
      ...typeof offerToSave === "boolean" ? { offerToSave } : {},
      ...typeof fillRequiresReauth === "boolean" ? { fillRequiresReauth } : {}
    }).ok;
  },
  respondSavePrompt: ({ promptId, action, username }) => typeof promptId === "string" && (action === "save" || action === "never" || action === "dismiss") && respondToBrowserPasswordSavePrompt({
    promptId,
    action,
    ...typeof username === "string" ? { username } : {}
  }),
  fill: ({ tabId, fieldToken, entryId }) => fillBrowserPassword({
    tabId: text(tabId),
    fieldToken: text(fieldToken),
    entryId: text(entryId)
  }),
  entryDetails: async ({ entryId }) => {
    if (!await confirmBrowserPasswordOwner("show")) {
      return { ok: false, reason: "auth-failed" };
    }
    const password = browserPasswordVault().getPassword(text(entryId));
    const note = browserPasswordVault().getNote(text(entryId));
    if (!password.ok) {
      return {
        ok: false,
        reason: password.reason === "not-found" ? "not-found" : "unavailable"
      };
    }
    return note.ok ? { ok: true, password: password.value, note: note.value } : { ok: false, reason: "unavailable" };
  },
  copyPassword: async ({ entryId }) => {
    if (!await confirmBrowserPasswordOwner("copy")) {
      return { ok: false, reason: "auth-failed" };
    }
    const password = browserPasswordVault().getPassword(text(entryId));
    if (!password.ok) {
      return {
        ok: false,
        reason: password.reason === "not-found" ? "not-found" : "unavailable"
      };
    }
    const copied = password.value;
    await import_electron12.clipboard.writeText(copied);
    setTimeout(() => {
      void import_electron12.clipboard.readText().then((current2) => {
        if (current2 === copied) {
          void import_electron12.clipboard.clear();
        }
      });
    }, CLIPBOARD_CLEAR_MS).unref();
    return { ok: true };
  },
  addEntry: (args) => {
    const vault2 = browserPasswordVault();
    const origin = siteOrigin(text(args.site));
    const username = text(args.username).trim();
    if (!origin) {
      return { ok: false, reason: "invalid-site" };
    }
    const matches2 = vault2.findForOrigin(origin);
    if (matches2.ok && matches2.value.exact.some((entry) => entry.username === username)) {
      return { ok: false, reason: "duplicate" };
    }
    const added = vault2.add({ origin, username, password: text(args.password) });
    const note = text(args.note);
    return editFailure(
      added.ok && note ? vault2.updateNote(added.value.entry.id, note) : added
    );
  },
  updateEntry: (args) => {
    const vault2 = browserPasswordVault();
    const entryId = text(args.entryId);
    const steps = [
      () => vault2.updateUsername(entryId, text(args.username).trim()),
      () => vault2.updatePassword(entryId, text(args.password)),
      () => vault2.updateNote(entryId, text(args.note))
    ];
    for (const step of steps) {
      const result = step();
      if (!result.ok) {
        return editFailure(result);
      }
    }
    return { ok: true };
  },
  deleteEntry: ({ entryId }) => browserPasswordVault().remove(text(entryId)).ok,
  deleteAll: async () => {
    if (!await confirmBrowserPasswordOwner("delete-all", {
      always: true
    })) {
      return { ok: false, reason: "auth-failed" };
    }
    return browserPasswordVault().deleteAll().ok ? { ok: true } : { ok: false, reason: "unavailable" };
  },
  listNever: () => {
    const listed = browserPasswordVault().listNever();
    return listed.ok ? listed.value : [];
  },
  removeNever: ({ origin }) => browserPasswordVault().removeNever(text(origin)).ok,
  importSources: () => importSources(),
  importCsv: () => importCsv(),
  importFromBrowser
};
async function runBrowserPasswordsCommand(command, args) {
  if (!Object.hasOwn(handlers, command)) {
    throw new Error(`Unknown browser passwords command: ${command}`);
  }
  const safeArgs = typeof args === "object" && args !== null && !Array.isArray(args) ? args : {};
  return handlers[command](safeArgs);
}

// main/host/browser-secret-store.ts
var import_node_crypto11 = require("node:crypto");
var import_node_fs9 = require("node:fs");
var import_electron13 = require("electron");
var NONCE_BYTES = 12;
var TAG_BYTES = 16;
function createAesGcmSecretStore(key) {
  return {
    encryptString(plainText) {
      const nonce = (0, import_node_crypto11.randomBytes)(NONCE_BYTES);
      const cipher = (0, import_node_crypto11.createCipheriv)("aes-256-gcm", key, nonce);
      const sealed = Buffer.concat([
        cipher.update(plainText, "utf8"),
        cipher.final()
      ]);
      return Buffer.concat([nonce, sealed, cipher.getAuthTag()]);
    },
    decryptString(cipher) {
      const decipher = (0, import_node_crypto11.createDecipheriv)(
        "aes-256-gcm",
        key,
        cipher.subarray(0, NONCE_BYTES)
      );
      decipher.setAuthTag(cipher.subarray(-TAG_BYTES));
      return Buffer.concat([
        decipher.update(cipher.subarray(NONCE_BYTES, -TAG_BYTES)),
        decipher.final()
      ]).toString("utf8");
    }
  };
}
async function hasOsProtection() {
  if (process.platform === "linux" && ["basic_text", "unknown"].includes(import_electron13.safeStorage.getSelectedStorageBackend())) {
    return false;
  }
  return import_electron13.safeStorage.isAsyncEncryptionAvailable();
}
async function loadKey(keyFile) {
  if (!await hasOsProtection()) {
    return "encryption-unavailable";
  }
  let sealed;
  try {
    sealed = (0, import_node_fs9.readFileSync)(keyFile);
  } catch (error) {
    if (error.code !== "ENOENT") {
      return "unsealable";
    }
    const key = (0, import_node_crypto11.randomBytes)(32);
    writeSecureFile(
      keyFile,
      await import_electron13.safeStorage.encryptStringAsync(key.toString("base64"))
    );
    return createAesGcmSecretStore(key);
  }
  try {
    const { result, shouldReEncrypt } = await import_electron13.safeStorage.decryptStringAsync(sealed);
    const key = Buffer.from(result, "base64");
    if (key.length !== 32) {
      return "unsealable";
    }
    if (shouldReEncrypt) {
      writeSecureFile(keyFile, await import_electron13.safeStorage.encryptStringAsync(result));
    }
    return createAesGcmSecretStore(key);
  } catch {
    return "unsealable";
  }
}
function discardUnsealableBrowserSecretKey(keyFile) {
  if (secretStoreGap() === "unsealable") {
    (0, import_node_fs9.rmSync)(keyFile, { force: true });
  }
}
var loading = null;
function prepareBrowserSecretStore(keyFile) {
  if (secretStoreGap() === null) {
    return Promise.resolve();
  }
  loading ??= loadKey(keyFile).catch(() => "encryption-unavailable").then(setSecretStore).finally(() => {
    loading = null;
  });
  return loading;
}

// main/browser/identity/browser-process-user-agent.ts
var import_electron14 = require("electron");
var CHROMIUM_ENGINE_COMMENT = "(KHTML, like Gecko)";
function stripAppToken(userAgent) {
  if (!userAgent.includes(CHROMIUM_ENGINE_COMMENT)) {
    return userAgent;
  }
  return userAgent.replace(/(\)\s+)(?:[^)\s]+\s+)*?(Chrome\/)/, "$1$2");
}
function initializeBrowserProcessUserAgent() {
  if (import_electron14.app.isReady()) {
    throw new Error(
      "Browser process user agent must be initialized before Electron readiness"
    );
  }
  import_electron14.app.userAgentFallback = stripAppToken(import_electron14.app.userAgentFallback);
}

// main/index.ts
var PROFILE_ID = "default";
function createBrowserFeatures(options) {
  const keyFile = (0, import_node_path9.join)(options.directory, "browser-passwords.key");
  setBrowserGuestHost(options.host);
  openBrowserPasswordVault((0, import_node_path9.join)(options.directory, "browser-passwords.json"));
  configureBrowserSitePermissionStore(options.directory);
  installBrowserSessionPermissionHandlers(options.session, PROFILE_ID);
  const certificates = new BrowserCertificateTrustController({
    resolveManagedGuestContext: (id) => {
      const tabId = options.host.tabIdOf(id);
      return tabId ? { browserPageId: tabId } : null;
    },
    resolveWebContentsIdForPage: options.host.guestIdOf,
    resolveWebContents: (id) => import_electron15.webContents.fromId(id) ?? null,
    onFailureChanged: (id, failure) => {
      const tabId = options.host.tabIdOf(id);
      if (tabId) {
        options.host.send("browser://certificate-failure", { tabId, failure });
      }
    }
  });
  certificates.trustSession(options.session);
  import_electron15.app.on(
    "certificate-error",
    (event, guest, url, error, certificate, callback, isMainFrame) => certificates.handleCertificateError({
      event,
      webContents: guest,
      url,
      error,
      certificate,
      callback,
      isMainFrame
    })
  );
  import_electron15.app.on(
    "login",
    (event, guest, details, authInfo, callback) => handleBrowserGuestLogin(event, guest, details, authInfo, callback)
  );
  return {
    // 第一次打开网页才去取钥匙串，不用浏览器的人不会被系统弹窗打扰
    attachGuest(guest) {
      browserManager.attachGuest(guest);
      attachBrowserLoadFailures(guest, options.host, certificates);
      attachBrowserPasswordGuest(guest);
      void prepareBrowserSecretStore(keyFile).then(enableBrowserPasswordGuests);
    },
    async passwords(command, args) {
      await prepareBrowserSecretStore(keyFile);
      const result = await runBrowserPasswordsCommand(command, args);
      if (command === "deleteAll" && result.ok) {
        discardUnsealableBrowserSecretKey(keyFile);
      }
      return result;
    },
    page: (command, args) => runBrowserPageCommand(command, args, {
      host: options.host,
      certificates,
      profileId: PROFILE_ID
    })
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createBrowserFeatures,
  initializeBrowserProcessUserAgent
});
