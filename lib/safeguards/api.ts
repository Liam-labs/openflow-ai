export interface SafeguardItem {
  id: string;
  [key: string]: unknown;
}
export function useSafeguards() {
  return {
    items: [] as SafeguardItem[],
    loading: false,
    decide: async (_id: string, _decision: string) => ({ ok: false }),
    refresh: async () => {},
  };
}
