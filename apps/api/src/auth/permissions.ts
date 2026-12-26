import type { UserRole } from '../generated/prisma/client.js';

export type Permission =
  | 'org:read' | 'org:manage' | 'members:manage' | 'members:approve' | 'kyb:manage'
  | 'accounts:read' | 'accounts:manage'
  | 'counterparties:read' | 'counterparties:create' | 'counterparties:approve'
  | 'transactions:read' | 'transactions:initiate' | 'transactions:approve'
  | 'reports:read' | 'audit:read'
  | 'staff:compliance' | 'staff:read' | 'staff:access' | 'self';

const READ: Permission[] = ['self', 'org:read', 'accounts:read', 'counterparties:read', 'transactions:read'];

/** Institution roles never hold a staff permission, so an institution cannot clear its own hold. */
export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  ORG_ADMIN: [...READ, 'org:manage', 'members:manage', 'members:approve', 'kyb:manage', 'accounts:manage', 'reports:read', 'audit:read'],
  TREASURER: [...READ, 'accounts:manage', 'counterparties:create', 'transactions:initiate', 'reports:read'],
  APPROVER: [...READ, 'members:approve', 'counterparties:approve', 'transactions:approve', 'reports:read'],
  ORG_COMPLIANCE: [...READ, 'kyb:manage', 'reports:read', 'audit:read'],
  AUDITOR: [...READ, 'reports:read', 'audit:read'],
  PLATFORM_ADMIN: ['self', 'staff:read', 'staff:access', 'audit:read'],
  PLATFORM_COMPLIANCE: ['self', 'staff:read', 'staff:access', 'staff:compliance', 'audit:read'],
};
export const ORG_ROLES = ['ORG_ADMIN', 'TREASURER', 'APPROVER', 'ORG_COMPLIANCE', 'AUDITOR'] as const;
/** What outside software may be given. Reading only: no payment, approval or setting can come from a program. */
export const CLIENT_SCOPES = ['org:read', 'accounts:read', 'counterparties:read', 'transactions:read', 'reports:read'] as const satisfies readonly Permission[];
