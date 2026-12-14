/** OpenFlow stand-in for DevFlow's internal web-patch review actions. */
import type { AgentApiRequest, AgentAuthContext } from '@/lib/types';

export async function submit(_body: AgentApiRequest, _auth: AgentAuthContext): Promise<never> {
  throw Object.assign(new Error('web_patch actions are not enabled in OpenFlow.'), { statusCode: 501 });
}

export async function review(_body: AgentApiRequest, _auth: AgentAuthContext): Promise<never> {
  throw Object.assign(new Error('web_patch actions are not enabled in OpenFlow.'), { statusCode: 501 });
}

export async function status(_body: AgentApiRequest, _auth: AgentAuthContext): Promise<never> {
  throw Object.assign(new Error('web_patch actions are not enabled in OpenFlow.'), { statusCode: 501 });
}
