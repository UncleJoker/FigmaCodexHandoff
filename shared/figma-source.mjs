// Parses either a Team location or a Design file link, including text copied from Figma's handoff prompt.
export function parseFigmaSource(value) {
  const trimmed = String(value ?? "").trim();
  if (/^\d+$/.test(trimmed)) return { mode: "team", teamId: trimmed, fileKeys: [] };

  const teamMatch = trimmed.match(/(?:\/files)?\/team\/(\d+)/i);
  if (teamMatch) return { mode: "team", teamId: teamMatch[1], fileKeys: [] };

  const figmaUrl = trimmed.match(/https?:\/\/[^\s]+/i)?.[0] ?? "";
  const fileMatch = figmaUrl.match(/https?:\/\/(?:www\.)?figma\.com\/(?:design|file|proto)\/([A-Za-z0-9]+)/i);
  if (fileMatch) {
    return {
      mode: "files",
      teamId: null,
      fileKeys: [fileMatch[1]],
      sourceUrl: figmaUrl,
    };
  }
  return null;
}
