// Safe, unique file names.

export function safeName(name: string, used: Set<string>, extension = ".psd"): string {
  // eslint-disable-next-line no-control-regex
  const base = (name || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "-").trim().slice(0, 150).replace(/^\.+|[. ]+$/g, "") || "export";
  let out = base;
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${base}-${i}`;
  used.add(out.toLowerCase());
  return out + extension;
}
