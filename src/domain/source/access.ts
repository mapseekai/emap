export type AccessAction = 'read' | 'manage' | 'edit' | 'export' | 'writeback';
export interface AccessRequest {
  readonly action: AccessAction;
  readonly instanceId?: string;
  readonly sourceIds?: readonly string[];
  readonly operation?: string;
}
export type Authorize = (request: AccessRequest) => boolean | Promise<boolean>;
