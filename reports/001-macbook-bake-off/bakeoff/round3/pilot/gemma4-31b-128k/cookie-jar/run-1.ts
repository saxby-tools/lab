export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expiry?: number;
  secure: boolean;
  hostOnly: boolean;
  creationTime: number;
  storedOrder: number;
}

export function createJar(): CookieJar {
  const cookies = new Map<string, Cookie>();
  let orderCounter = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const url = new URL(requestUrl);
      const host = url.hostname;
      const requestPath = url.pathname;
      const isSecure = url.protocol === 'https:';

      const parts = header.split(';');
      if (parts.length === 0) return;

      // 1. Parse cookie pair
      const firstPart = parts[0].trim();
      const eqIndex = firstPart.indexOf('=');
      if (eqIndex === -1) return;

      const name = firstPart.substring(0, eqIndex).trim();
      const value = firstPart.substring(eqIndex + 1).trim();
      if (!name) return;

      // 2. Parse attributes
      const attrs: Record<string, string> = {};
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i].trim();
        if (!part) continue;
        const sepIndex = part.indexOf('=');
        if (sepIndex === -1) {
          attrs[part.toLowerCase()] = '';
        } else {
          const key = part.substring(0, sepIndex).trim().toLowerCase();
          const val = part.substring(sepIndex + 1).trim();
          attrs[key] = val;
        }
      }

      // Attribute logic
      let domain: string | undefined;
      if (attrs.domain) {
        let d = attrs.domain.toLowerCase();
        if (d.startsWith('.')) d = d.slice(1);
        if (d !== '') domain = d;
      }

      let path: string | undefined;
      if (attrs.path && attrs.path.startsWith('/')) {
        path = attrs.path;
      } else if (!attrs.path) {
        // Default path calculation
        if (requestPath === '/' || requestPath === '') {
          path = '/';
        } else {
          const lastSlash = requestPath.lastIndexOf('/');
          path = lastSlash === 0 ? '/' : requestPath.substring(0, lastSlash);
        }
      }

      let expiry: number | undefined;
      const maxAgeAttr = attrs['max-age'];
      if (maxAgeAttr && /^-?\d+$/.test(maxAgeAttr)) {
        expiry = now + parseInt(maxAgeAttr, 10) * 1000;
      } else if (attrs.expires) {
        const expTime = Date.parse(attrs.expires);
        if (!isNaN(expTime)) {
          expiry = expTime;
        }
      }

      const secure = 'secure' in attrs;

      // Security and Prefix Validation
      if (secure && !isSecure) return;

      if (name.startsWith('__Secure-')) {
        if (!secure) return;
      }

      if (name.startsWith('__Host-')) {
        if (!secure || attrs.domain !== undefined || path !== '/') return;
      }

      // Domain Validation
      let hostOnly = true;
      let finalDomain = host;

      if (domain !== undefined) {
        hostOnly = false;
        finalDomain = domain;
        if (host !== domain && !host.endsWith('.' + domain)) {
          return;
        }
      }

      // Identity and Storage
      const identity = `${name}|${finalDomain}|${path}`;
      
      if (expiry !== undefined && now >= expiry) {
        cookies.delete(identity);
        return;
      }

      const existing = cookies.get(identity);
      if (existing) {
        existing.value = value;
        existing.secure = secure;
        existing.expiry = expiry;
        existing.hostOnly = hostOnly;
      } else {
        cookies.set(identity, {
          name,
          value,
          domain: finalDomain,
          path: path!,
          expiry,
          secure,
          hostOnly,
          creationTime: now,
          storedOrder: orderCounter++,
        });
      }
    },

    cookieHeader(urlStr: string, now: number): string {
      const url = new URL(urlStr);
      const host = url.hostname;
      const requestPath = url.pathname;
      const isSecure = url.protocol === 'https:';

      const matches: Cookie[] = [];

      for (const cookie of cookies.values()) {
        // Expiry
        if (cookie.expiry !== undefined && now >= cookie.expiry) continue;

        // Domain
        if (cookie.hostOnly) {
          if (host !== cookie.domain) continue;
        } else {
          if (host !== cookie.domain && !host.endsWith('.' + cookie.domain)) continue;
        }

        // Path
        const cp = cookie.path;
        const pathMatches = (requestPath === cp) || 
                            (cp.endsWith('/') && requestPath.startsWith(cp)) || 
                            (requestPath.startsWith(cp + '/'));
        if (!pathMatches) continue;

        // Secure
        if (cookie.secure && !isSecure) continue;

        matches.push(cookie);
      }

      matches.sort((a, b) => {
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
        return a.storedOrder - b.storedOrder;
      });

      return matches.map(c => `${c.name}=${c.value}`).join('; ');
    },
  };
}
