/**
 * Admin Bracket Health - lists playoff brackets whose slots do not match their
 * results, and repairs them. Open to moderators, like disputes.
 */

import type { Actions, PageServerLoad } from './$types';
import { isHttpError } from '@sveltejs/kit';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/permissions.js';
import { formError, validateForm, validationError } from '#lib/server/utils/forms.js';
import { getErrorMessage } from '#lib/server/utils/errors.js';
import { logAudit, AuditAction, AuditCategory } from '#lib/server/services/auditLog.js';
import { listBracketHealth, repairDivisionBracket } from '#lib/server/services/playoffRepair.js';

const repairSchema = z.object({
  seasonId: z.coerce.number().int().positive('Invalid season'),
  divisionId: z.coerce.number().int().positive('Invalid division'),
});

export const load: PageServerLoad = async ({ locals }) => {
  requireAdmin(locals.user);
  return await listBracketHealth();
};

export const actions: Actions = {
  repair: async ({ request, locals, getClientAddress }) => {
    requireAdmin(locals.user);

    const formData = await request.formData();
    const validation = validateForm(formData, repairSchema);
    if (!validation.success) return validationError(validation.errors);
    const { seasonId, divisionId } = validation.data;

    try {
      const result = await repairDivisionBracket(seasonId, divisionId);
      await logAudit({
        actorId: locals.user?.steamId,
        actorRole: locals.user?.permissionLevel,
        category: AuditCategory.LEAGUE_CONFIG,
        action: AuditAction.PLAYOFF_BRACKET_REPAIRED,
        targetType: 'Division',
        targetId: String(divisionId),
        metadata: {
          seasonId,
          fixed: result.fixed,
          left: result.left,
          createdMatchIds: result.created.map((match) => match.id),
          cancelledMatchIds: result.cancelled.map((match) => match.id),
        },
        ipAddress: getClientAddress(),
      });

      const parts = [`Fixed ${result.fixed} problem${result.fixed === 1 ? '' : 's'}`];
      if (result.created.length > 0) {
        parts.push(`created ${result.created.map((match) => `#${match.id}`).join(', ')}`);
      }
      if (result.cancelled.length > 0) {
        parts.push(`cancelled ${result.cancelled.map((match) => `#${match.id}`).join(', ')}`);
      }
      if (result.left > 0) parts.push(`${result.left} still need staff`);
      return { success: true, message: parts.join('; ') };
    } catch (err) {
      console.error('Error repairing playoff bracket:', err);
      if (isHttpError(err)) {
        return formError(getErrorMessage(err, 'Failed to repair the bracket'), err.status);
      }
      return formError('Failed to repair the bracket', 500);
    }
  },
};
