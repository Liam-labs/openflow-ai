/**
 * A model the provider retired stays in the registry (flagged `deprecated`) until no seat uses it.
 * It is hidden from new selection, and stays visible only as the current selection.
 */
export interface VisibleModel { id: string; aliases?: string[]; deprecated?: boolean }

export function isSelectable(model: VisibleModel, currentId?: string | null): boolean {
  if (!model.deprecated) return true;
  return !!currentId && (model.id === currentId || !!model.aliases?.includes(currentId));
}
