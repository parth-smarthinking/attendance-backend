import { SetMetadata } from '@nestjs/common';
import type { UserRole } from '../../generated/prisma/client';

export const ROLES_KEY = 'roles';
/**
 * Restrict a route to roles (BRD 3 permission matrix). Team / own-record scoping
 * ("T" and "O" in the matrix) is done in the service layer with
 * AccessScopeService, not here.
 */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);
