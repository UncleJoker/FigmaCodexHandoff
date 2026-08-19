// Hides visually identical Figma copies in one Page while preserving every source node in storage.
export function deduplicateVisualScreens(screens) {
  const visiblePreviewKeys = new Set();
  return screens.filter((screen) => {
    if (!screen.preview_hash) return true;
    const previewKey = `${screen.file_key}:${screen.page_id}:${screen.preview_hash}`;
    if (visiblePreviewKeys.has(previewKey)) return false;
    visiblePreviewKeys.add(previewKey);
    return true;
  });
}
