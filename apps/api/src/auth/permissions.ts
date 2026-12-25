import type { UserRole } from '../generated/prisma/client.js';

export type Permission =
  | 'org:read' | 'org:manage' | 'members:manage' | 'kyb:manage'
  | 'accounts:read' | 'accounts:manage'
  | 'counterparties:read' | 'counterparties:create' | 'counterparties:approve'
  | 'transactions:read' | 'transactions:initiate' | 'transactions:approve'
  | 'reports:read' | 'audit:read'
  | 'staff:compliance' | 'staff:read' | 'self';

const READ: Permission[] = ['self', 'org:read', 'accounts:read', 'counterparties:read', 'transactions:read'];

/** Institution roles never hold a staff permission, so an institution cannot clear its own hold. */
export const ROLE_PERMISSIONS: Record<UserRole, readonly Permission[]> = {
  ORG_ADMIN: [...READ, 'org:manage', 'members:manage', 'kyb:manage', 'accounts:manage', 'reports:read', 'audit:read'],
  TREASURER: [...READ, 'accounts:manage', 'counterparties:create', 'transactions:initiate', 'reports:read'],
  APPROVER: [...READ, 'counterparties:approve', 'transactions:approve', 'reports:read'],
  ORG_COMPLIANCE: [...READ, 'kyb:manage', 'reports:read', 'audit:read'],
  AUDITOR: [...READ, 'reports:read', 'audit:read'],
  PLATFORM_ADMIN: ['self', 'staff:read', 'audit:read'],
  PLATFORM_COMPLIANCE: ['self', 'staff:read', 'staff:compliance', 'audit:read'],
};
export const ORG_ROLES = ['ORG_ADMIN', 'TREASURER', 'APPROVER', 'ORG_COMPLIANCE', 'AUDITOR'] as const;
