/**
 * Admin Playoff Deadlines - every unplayed bracket match with how long it has
 * left to be played (rulebook 6.6.1), most urgent first. Open to moderators.
 */

import type { PageServerLoad } from './$types';
import { requireAdmin } from '#lib/server/auth/permissions.js';
import { listPlayoffDeadlines } from '#lib/server/services/playoffDeadlines.js';

export const load: PageServerLoad = async ({ locals }) => {
  requireAdmin(locals.user);
  return { rows: await listPlayoffDeadlines(), loadedAt: new Date().toISOString() };
};
