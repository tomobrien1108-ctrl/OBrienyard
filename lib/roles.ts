// What each person can use in the Dock bookings app. Set under Operators, carriers & users > Users and sign in.
//   view        View only: Bookings and Dock timeline, can't change anything.
//   booker      Booker: Bookings and Dock timeline, makes and changes bookings.
//   requester   Requester: can't see bookings or the timeline. Only sends booking requests with a preferred time.
//   forklift    Forklift view: only the Forklift screen (their bay's trucks and the check sheet).
//   supervisor  Bookings, Dock timeline and Forklift (no Dashboard or Driver check-in).
//   super       Super user: everything, including Operators, carriers & users and adding sign-in users.
// A Super user is the same person as a yard board Manager (is_admin), so the two can't disagree.
export const DOCK_ROLES = ['view', 'booker', 'requester', 'forklift', 'supervisor', 'super'] as const;
export type DockRole = (typeof DOCK_ROLES)[number];
export const isDockRole = (r: unknown): r is DockRole => typeof r === 'string' && (DOCK_ROLES as readonly string[]).includes(r);

// The yard board and the Driver portal are separate from the dock app. Managers / Super users always get both.
// Forklift view and Requesters never get either (they only have their own screen), even if someone calls the server directly.
// Anyone picked as a Supervisor in Users & sign in doesn't get them either. (People with no dock role saved, such as
// yard staff set up before the dock app, also count as Supervisors in the dock app, so they keep their yard access.)
const ownScreenOnly = (s: Who) => ['forklift', 'requester'].includes(dockRoleOf(s)) || (!s.is_admin && s.dock_role === 'supervisor');
type Who = { is_admin?: boolean; dock_role?: string | null };
export const yardOK = (s: Who & { yard_access?: boolean | null }) => !!s.is_admin || (!ownScreenOnly(s) && s.yard_access !== false);
export const portalOK = (s: Who & { portal_access?: boolean | null }) => !!s.is_admin || (!ownScreenOnly(s) && s.portal_access !== false);

export function dockRoleOf(s: { is_admin?: boolean; dock_role?: string | null }): DockRole {
  if (s.is_admin) return 'super';
  return isDockRole(s.dock_role) && s.dock_role !== 'super' ? s.dock_role : 'supervisor';
}

// The change log (#log in the dock app).
export const canSeeLog = (role: DockRole) => role === 'super' || role === 'supervisor';

// Tablet name + PIN sign in is only for Forklift view users. Everyone else signs in with email and password
// (Super users also with a code from their authenticator app). Until the first Super user has an email and
// password (emailLogins false), everyone can still use their PIN, so nobody is locked out while setting up.
export const pinAllowed = (s: Parameters<typeof dockRoleOf>[0], emailLogins: boolean) => !emailLogins || (!s.is_admin && dockRoleOf(s) === 'forklift');
