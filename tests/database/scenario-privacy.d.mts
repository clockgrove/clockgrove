export function assertScenarioPrivacy(
  sql: (query: string) => Promise<string>,
  scope: { readonly tenantId: string; readonly worldId: string; readonly timelineId: string },
  principalId: string,
  requireCognition?: boolean,
): Promise<void>;
