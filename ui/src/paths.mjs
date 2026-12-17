// Shared by both browser hosts. Codex can return Git paths, native paths,
// extended-length Windows paths, or an already encoded file: URL.
export function portablePath(value) {
  return String(value || "").replaceAll("\\", "/")
    .replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
}

export function isAbsoluteFile(value) {
  return /^(?:file:\/\/|\/|[a-z]:\/)/i.test(portablePath(value));
}

export function resolveFilePath(cwd, file) {
  const name = portablePath(file);
  if (!cwd || isAbsoluteFile(name)) return name;
  return portablePath(cwd).replace(/\/+$/, "") + "/" + name.replace(/^\.\//, "");
}

export function toFileUri(file) {
  const value = portablePath(file);
  if (/^file:\/\//i.test(value)) return value;
  const encoded = value.split("/").map((part, i) =>
    i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part)
  ).join("/");
  if (encoded.startsWith("//")) return "file:" + encoded;
  return (encoded.startsWith("/") ? "file://" : "file:///") + encoded;
}
