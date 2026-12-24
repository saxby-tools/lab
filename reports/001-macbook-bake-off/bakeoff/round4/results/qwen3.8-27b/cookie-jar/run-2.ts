export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

export function createJar(): CookieJar {
  interface Stored {
    name: string;
    value: string;
    domain: string;
    path: string;
    hostOnly: boolean;
    secure: boolean;
    expiry: number | null;
    creationTime: number;
    order: number;
  }

  const store = new Map<string, Stored>();
  let counter = 0;

  function key(name: string, domain: string, path: string): string {
    return name + "\0" + domain + "\0" + path;
  }

  function trim(s: string): string {
    let a = 0, b = s.length;
    while (a < b && (s.charCodeAt(a) === 32 || s.charCodeAt(a) === 9)) a++;
    while (b > a && (s.charCodeAt(b - 1) === 32 || s.charCodeAt(b - 1) === 9)) b--;
    return s.substring(a, b);
  }

  function defaultPath(pn: string): string {
    const i = pn.lastIndexOf("/");
    return i <= 1 ? "/" : pn.substring(0, i);
  }

  function pathMatches(cp: string, rp: string): boolean {
    if (rp === cp) return true;
    if (cp.endsWith("/")) return rp.startsWith(cp);
    return rp.startsWith(cp) && rp[cp.length] === "/";
  }

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parts = header.split(";");

      // --- cookie pair ---
      const pair = trim(parts[0]);
      const eq = pair.indexOf("=");
      if (eq === -1) return;
      const name = trim(pair.substring(0, eq));
      if (name === "") return;
      const value = trim(pair.substring(eq + 1));

      // --- attributes ---
      let domain: string | null = null;
      let pathAttr: string | null = null;
      let expires: number | null = null;
      let maxAgeExp: number | null = null;
      let secure = false;

      for (let i = 1; i < parts.length; i++) {
        const raw = trim(parts[i]);
        if (raw === "") continue;

        const aeq = raw.indexOf("=");
        const an: string, av: string;
        if (aeq === -1) { an = raw; av = ""; }
        else { an = trim(raw.substring(0, aeq)); av = trim(raw.substring(aeq + 1)); }

        switch (an.toLowerCase()) {
          case "domain":
            if (av === "") { domain = null; }
            else {
              let d = av.toLowerCase();
              if (d.startsWith(".")) d = d.substring(1);
              domain = d;
            }
            break;
          case "path":
            pathAttr = av.startsWith("/") ? av : null;
            break;
          case "expires": {
            const t = Date.parse(av);
            if (!Number.isNaN(t)) expires = t;
            break;
          }
          case "max-age":
            if (/^-?[0-9]+$/.test(av)) maxAgeExp = now + Number(av) * 1000;
            break;
          case "secure":
            secure = true;
            break;
          case "httponly":
            break;
          default:
            break;
        }
      }

      // --- request url ---
      const reqUrl = new URL(requestUrl);
      const reqHost = reqUrl.hostname;
      const isSecureUrl = reqUrl.protocol === "https:";

      // --- domain ---
      let effDomain: string;
      let hostOnly: boolean;
      if (domain === null) {
        hostOnly = true;
        effDomain = reqHost;
      } else if (reqHost === domain || reqHost.endsWith("." + domain)) {
        hostOnly = false;
        effDomain = domain;
      } else {
        return;
      }

      // --- prefix / secure rules ---
      if (secure && !isSecureUrl) return;
      if (name.startsWith("__Secure-") && !secure) return;
      if (name.startsWith("__Host-") && (!secure || domain !== null || pathAttr !== "/")) return;

      // --- effective path ---
      const effPath = pathAttr !== null ? pathAttr : defaultPath(reqUrl.pathname);

      // --- expiry ---
      let expiry: number | null;
      if (maxAgeExp !== null) expiry = maxAgeExp;
      else if (expires !== null) expiry = expires;
      else expiry = null;

      // --- expired → delete ---
      if (expiry !== null && now >= expiry) {
        store.delete(key(name, effDomain, effPath));
        return;
      }

      // --- store or replace ---
      const k = key(name, effDomain, effPath);
      const existing = store.get(k);
      if (existing !== undefined && (existing.expiry === null || now < existing.expiry)) {
        existing.value = value;
        existing.secure = secure;
        existing.expiry = expiry;
        existing.hostOnly = hostOnly;
      } else {
        store.set(k, {
          name,
          value,
          domain: effDomain,
          path: effPath,
          hostOnly,
          secure,
          expiry,
          creationTime: now,
          order: counter++,
        });
      }
    },

    cookieHeader(url: string, now: number): string {
      const u = new URL(url);
      const host = u.hostname;
      const rp = u.pathname;
      const isSecure = u.protocol === "https:";

      const matched: Stored[] = [];

      for (const c of store.values()) {
        if (c.expiry !== null && now >= c.expiry) continue;
        if (c.hostOnly) {
          if (host !== c.domain) continue;
        } else {
          if (host !== c.domain && !host.endsWith("." + c.domain)) continue;
        }
        if (!pathMatches(c.path, rp)) continue;
        if (c.secure && !isSecure) continue;
        matched.push(c);
      }

      matched.sort((a, b) => {
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
        return a.order - b.order;
      });

      return matched.map((c) => c.name + "=" + c.value).join("; ");
    },
  };
}
