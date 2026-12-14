/** OpenFlow stand-in for DevFlow's Postgres error-board module. */

export interface SystemRow {
  id: string;
  name: string;
  owner: string | null;
  channel?: string | null;
  paths?: string[];
  parent?: string | null;
}

export async function listSystems(): Promise<SystemRow[]> {
  return [];
}

export async function setSystemOwner(): Promise<never> {
  throw Object.assign(new Error('Incident system ownership is not enabled in OpenFlow.'), { statusCode: 501 });
}
