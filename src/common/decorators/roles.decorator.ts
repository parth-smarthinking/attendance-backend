import { SetMetadata } from '@nestjs/common';
import type { UserRole } from '../../generated/prisma/client';

export const ROLES_KEY = 'roles';
/**
 * Restrict a route to roles (BRD 3 permission matrix). Team / own-record scoping
 * ("T" and "O" in the matrix) is done in the service layer with
 * AccessScopeService, not here.
 */
export const Roles = (...roles: UserRole[]) => SetMetadata(ROLES_KEY, roles);

/** Common role sets from the BRD 3 permission matrix. */
export const ADMIN_ROLES: UserRole[] = ['SUPER_ADMIN', 'ADMIN'];
/** Everyone who signs in to the admin web portal (the Manager role is retired). */
export const WEB_ROLES_ALL: UserRole[] = ['SUPER_ADMIN', 'ADMIN'];
