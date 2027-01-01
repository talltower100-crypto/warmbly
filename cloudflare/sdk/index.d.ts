// Warmbly SDK type declarations (runtime: index.mjs).
export interface WarmblyClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  workspaceId?: string;
}
export class WarmblyError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body?: unknown);
}
export interface Resource<T = Record<string, unknown>> {
  list(query?: Record<string, string | number>): Promise<T[]>;
  get(id: string): Promise<T>;
  create(data: Record<string, unknown>): Promise<T>;
  update(id: string, data: Record<string, unknown>): Promise<T>;
  delete(id: string): Promise<{ deleted: boolean }>;
  [action: string]: (...args: never[]) => Promise<unknown>;
}
export class WarmblyClient {
  constructor(options?: WarmblyClientOptions);
  request<T = unknown>(method: string, path: string,
    opts?: { query?: Record<string, string | number>; body?: unknown; idempotencyKey?: string }): Promise<T>;
  me(): Promise<unknown>;
  send(data: { to: string; subject: string; body: string; mailbox_id?: string }): Promise<unknown>;
  verifyEmail(email: string): Promise<unknown>;
  dnsCheck(domain: string): Promise<unknown>;
  campaigns: Resource; subsequences: Resource; leads: Resource; contacts: Resource;
  lists: Resource; mailboxes: Resource; inbox: Resource; suppressions: Resource;
  blocklist: Resource; tags: Resource; labels: Resource; webhooks: Resource;
  automations: Resource; deals: Resource; tasks: Resource; members: Resource;
  workspaces: Resource; apiKeys: Resource; verification: Resource; enrichment: Resource;
  placementTests: Resource; trackingDomains: Resource; scheduledEmails: Resource;
  notifications: Resource; clients: Resource; integrations: Resource;
  analytics: { overview(): Promise<unknown>; campaigns(q?: object): Promise<unknown>;
    daily(q?: object): Promise<unknown>; replies(q?: object): Promise<unknown> };
  credits: { balance(): Promise<unknown>; ledger(q?: object): Promise<unknown>; usage(q?: object): Promise<unknown> };
  developer: { endpointCount(): Promise<unknown>; inventory(): Promise<unknown>;
    mcpTools(toolsets?: string[]): Promise<unknown>; connectedAgents(): Promise<unknown>;
    revokeAgent(id: string): Promise<unknown> };
}
export function createClient(options?: WarmblyClientOptions): WarmblyClient;
export default WarmblyClient;
