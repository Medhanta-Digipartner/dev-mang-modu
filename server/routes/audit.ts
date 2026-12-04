import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Sql } from '../db.js';
import { requirePermission } from '../auth.js';

export interface AuditRow {
  id: number;
  at: Date;
  actor: string | null;
  actorUsername: string | null;
  subject: string | null;
  // DV-7: the deviation or CAPA number the row belongs to (a section's or CAPA version's own record).
  record: string | null;
  action: string;
  objectType: string;
  objectId: string | null;
  oldValue: unknown;
  newValue: unknown;
  reason: string | null;
}

// DV-15, CP-10: holders of deviations.audit.read read the audit trail; filters by object, user and time. At most the latest
// AUDIT_LIMIT rows are returned at once. DV-7 (4 Dec 2026): the screen pages through it (`limit`, `offset`), so older rows
// are reached without narrowing the period.
export const AUDIT_LIMIT = 1000;
export const AUDIT_PAGE = 100;
export function auditRoutes(app: FastifyInstance, sql: Sql) {
  app.get<{ Querystring: Record<string, string> }>('/api/audit', { preHandler: requirePermission('deviations.audit.read') }, async (req, reply) => {
    const f = z
      .object({
        objectType: z.string().max(40).optional(),
        objectId: z.string().max(60).optional(),
        user: z.string().max(40).optional(),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
        deviation: z.string().max(40).optional(),
        hideSignIns: z.string().max(5).optional(),
        limit: z.coerce.number().int().min(1).max(AUDIT_LIMIT).default(AUDIT_LIMIT),
        offset: z.coerce.number().int().min(0).max(10_000_000).default(0),
      })
      .safeParse(req.query);
    if (!f.success) return reply.code(400).send({ error: 'invalid_request' });
    const { objectType, objectId, user, from, to, deviation, hideSignIns, limit, offset } = f.data;
    return sql<AuditRow[]>`
      select a.id::int, a.at, u.full_name as actor, u.username as "actorUsername", a.action, a.object_type as "objectType",
        a.object_id as "objectId", a.old_value as "oldValue", a.new_value as "newValue", a.reason,
        -- User records are shown by their user ID (unique, never reused), not the internal number.
        case when a.object_type = 'user' then coalesce(t.username, a.object_id) end as subject,
        -- DV-7: the record's number, not the internal object (a section or CAPA version shows its deviation or CAPA).
        case a.object_type
          when 'deviation' then (select d.number from deviations d where d.id::text = a.object_id)
          when 'section' then (select d.number from sections s join deviations d on d.id = s.deviation_id where s.id::text = a.object_id)
          when 'capa' then (select c.number from capas c where c.id::text = a.object_id)
          when 'capa_version' then (select c.number from capa_versions v join capas c on c.id = v.capa_id where v.id::text = a.object_id)
        end as record
      from audit_log a left join users u on u.id = a.actor_id
      -- Compared as text: object_id also holds user names (unknown-user logins) and 'integrity', and SQL does not
      -- promise to test a guard before a cast, so a ::bigint here fails once the planner joins by hash.
      left join users t on a.object_type = 'user' and t.id::text = a.object_id
      where ${objectType ? sql`a.object_type = ${objectType}` : sql`true`}
        and ${objectId ? sql`a.object_id = ${objectId}` : sql`true`}
        and ${user
          ? sql`(a.actor_id = (select id from users where username = ${user.toLowerCase()})
                 or (a.object_type = 'user' and (a.object_id = ${user.toLowerCase()}
                     or a.object_id = (select id::text from users where username = ${user.toLowerCase()}))))`
          : sql`true`}
        -- DV-7: a deviation's rows include those of its sections (classification, investigation, closure, ...).
        and ${deviation ? sql`((a.object_type = 'deviation' and a.object_id = (select id::text from deviations where upper(number) = ${deviation.trim().toUpperCase()}))
              or (a.object_type = 'section' and a.object_id in (select s.id::text from sections s join deviations d on d.id = s.deviation_id where upper(d.number) = ${deviation.trim().toUpperCase()})))` : sql`true`}
        and ${hideSignIns ? sql`a.action not in ('login', 'logout', 'login.failed')` : sql`true`}
        and ${from ? sql`a.at >= ${from}` : sql`true`}
        and ${to ? sql`a.at < ${to}` : sql`true`}
      order by a.at desc, a.id desc limit ${limit} offset ${offset}`;
  });
}
