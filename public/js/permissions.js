export const ROLES = {
  ADMIN: "ADMIN",
  MANAGER: "MANAGER",
  SCIENTIST: "SCIENTIST",
  TECHNICIAN: "TECHNICIAN",
};

export const SOURCE_MANAGER_ROLES = [ROLES.ADMIN, ROLES.MANAGER];
export const EXPERIMENT_MANAGER_ROLES = [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST];
export const LAB_ACCESS_ROLES = [ROLES.ADMIN, ROLES.MANAGER, ROLES.SCIENTIST, ROLES.TECHNICIAN];

export function hasRole(user, roles) {
  return Boolean(user?.role && Array.isArray(roles) && roles.includes(user.role));
}

export function isAdmin(user) {
  return hasRole(user, [ROLES.ADMIN]);
}

export function canCreateSources(user) {
  return hasRole(user, SOURCE_MANAGER_ROLES);
}

export function canManageSourceAccess(user) {
  return hasRole(user, SOURCE_MANAGER_ROLES);
}

export function canManageMosquitoTaxonomy(user) {
  return hasRole(user, SOURCE_MANAGER_ROLES);
}

export function canCreateTeams(user) {
  return isAdmin(user);
}

export function canManageExperiments(user) {
  return hasRole(user, EXPERIMENT_MANAGER_ROLES);
}

export function canRecordResults(user) {
  return hasRole(user, LAB_ACCESS_ROLES);
}
