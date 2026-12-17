// Web routes may contain slashes. Treat a rooted path in free text as private,
// and require more specific filesystem markers in the path of a web URL.
const textPath = /(?:^|[\s=([{<>"'`“‘,;|?#&+（：、])(?:file:[/\\]|[a-z]:[/\\]|[/\\]+(?=[^/\\\s]))|:(?![/\\]{2})[/\\](?=[^/\\\s])/iu;
const webPath = /\\|(?<!:)\/{2,}(?=[^/\s])|\/[a-zA-Z]:\/|\/(?:Users|Volumes)\/[^/]|^\/(?:System|Applications|Library|home|private|tmp|var|mnt|etc|opt)\/[^/]|\/[fF][iI][lL][eE]:\//u;

function matchesDecoded(value: string, matches: (candidate: string) => boolean): boolean {
  for (let depth = 0; depth <= 8; depth++) {
    if (matches(value)) return true;
    const decoded = value.replace(/(?:%[\da-f]{2})+/giu, (bytes) => {
      try { return decodeURIComponent(bytes); } catch {
        // Recover ASCII path syntax even beside a malformed UTF-8 escape.
        return bytes.replace(/%([\da-f]{2})/giu, (escape, hex: string) => {
          const byte = Number.parseInt(hex, 16);
          return byte < 128 ? String.fromCharCode(byte) : escape;
        });
      }
    });
    if (decoded === value) return false;
    value = decoded;
  }
  // A deeply encoded field cannot be classified within the decoding limit.
  return true;
}

function hasTextPath(value: string): boolean {
  if (textPath.test(value)) return true;
  // A title or parameter may itself contain a web URL with a filesystem path.
  for (const [url] of value.matchAll(/https?:\/\/[^\s"'<>]+/giu)) {
    const parsed = URL.parse(url);
    if (parsed && webPath.test(parsed.pathname)) return true;
  }
  return false;
}

export function hasLocalPathInBrowserTitle(title: string): boolean {
  return matchesDecoded(title, hasTextPath);
}

export function hasLocalPathInWebUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  if (matchesDecoded(url.pathname, (pathname) => webPath.test(pathname))) return true;
  if (matchesDecoded(url.username, hasTextPath) || matchesDecoded(url.password, hasTextPath)) return true;
  for (const [name, parameter] of url.searchParams) {
    if (matchesDecoded(name, hasTextPath) || matchesDecoded(parameter, hasTextPath)) return true;
  }

  const fragment = url.hash.slice(1).replaceAll('+', ' ');
  // Keep ordinary SPA routes such as #/settings and #!/settings.
  if (/^!?\/(?!\/)/u.test(fragment)) {
    const route = fragment.replace(/^!/u, '');
    const queryStart = route.indexOf('?');
    const pathname = queryStart < 0 ? route : route.slice(0, queryStart);
    return matchesDecoded(pathname, (candidate) => webPath.test(candidate)) || matchesDecoded(route.slice(1), hasTextPath);
  }
  return matchesDecoded(fragment, hasTextPath);
}
