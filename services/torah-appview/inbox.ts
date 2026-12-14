import { Router } from 'express'
import {
  ChatBskyConvoDefs,
  ComAtprotoAdminDefs,
  ComAtprotoRepoStrongRef,
  type ToolsOzoneInboxGetReport,
  type ToolsOzoneInboxListReports,
  type ToolsOzoneInboxUpdateSeen,
  lexicons,
} from '@atproto/api'
import type { Database } from '@atproto/bsky'
import { isValidDid } from '@atproto/syntax'
import {
  AuthRequiredError,
  ForbiddenError,
  InvalidRequestError,
  MethodNotImplementedError,
  createServer,
} from '@atproto/xrpc-server'
import type { AuthenticateChatRequest } from './chat.ts'

const listMethod = 'tools.ozone.inbox.listReports'
const detailMethod = 'tools.ozone.inbox.getReport'
const seenMethod = 'tools.ozone.inbox.updateSeen'
const unsupportedMethods = [
  'tools.ozone.inbox.getUnreadCount',
  'tools.ozone.inbox.listActionedSubjects',
  'tools.ozone.inbox.getAccountStatus',
  'tools.ozone.inbox.getActionedSubject',
  'tools.ozone.inbox.appealActionedSubject',
  'tools.ozone.inbox.getNotificationPreferences',
  'tools.ozone.inbox.putNotificationPreferences',
] as const
const methods = [listMethod, detailMethod, seenMethod, ...unsupportedMethods]
const utcFormat = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`
type ListParams = ToolsOzoneInboxListReports.QueryParams
type ReportView = ToolsOzoneInboxGetReport.ReportView
type ReceiptView = Pick<
  ReportView,
  | 'src'
  | 'id'
  | 'reasonType'
  | 'reason'
  | 'subject'
  | 'status'
  | 'createdAt'
  | 'updatedAt'
>
type ReportRow = {
  id: string
  reason_type: string
  reason: string | null
  subject: ReportView['subject']
  created_at_text: string
  is_read: boolean
}

/** Adds only owned seen state; existing local and upstream reports stay intact. */
export async function initInboxTables(pool: Database['pool']): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS torah_appview.torah_inbox_seen (
      did TEXT NOT NULL,
      section TEXT NOT NULL CHECK (section = 'reports'),
      seen_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (did, section)
    );
  `)
}

function viewer(actor: string, requested?: string): string {
  // This service has no staff-preview roles. A service account token must not
  // grant access to another reporter's activity, including its read watermark.
  if (requested !== undefined && requested !== actor)
    throw new ForbiddenError('Only the authenticated reporter is available')
  return actor
}

/** Return references only, including when old storage contains extra fields. */
function reportSubject(subject: ReportView['subject']): ReportView['subject'] {
  switch (subject.$type) {
    case 'com.atproto.admin.defs#repoRef': {
      const value = ComAtprotoAdminDefs.validateRepoRef(subject)
      if (value.success) return { $type: subject.$type, did: value.value.did }
      break
    }
    case 'com.atproto.repo.strongRef': {
      const value = ComAtprotoRepoStrongRef.validateMain(subject)
      if (value.success)
        return {
          $type: subject.$type,
          uri: value.value.uri,
          cid: value.value.cid,
        }
      break
    }
    case 'chat.bsky.convo.defs#messageRef': {
      const value = ChatBskyConvoDefs.validateMessageRef(subject)
      if (value.success)
        return {
          $type: subject.$type,
          did: value.value.did,
          convoId: value.value.convoId,
          messageId: value.value.messageId,
        }
      break
    }
    case 'chat.bsky.convo.defs#convoRef': {
      const value = ChatBskyConvoDefs.validateConvoRef(subject)
      if (value.success)
        return {
          $type: subject.$type,
          did: value.value.did,
          convoId: value.value.convoId,
        }
      break
    }
  }
  throw new Error('Invalid stored report reference')
}

function toView(row: ReportRow, serviceDid: string): ReceiptView {
  return {
    src: serviceDid,
    id: Number(row.id),
    reasonType: row.reason_type,
    ...(row.reason === null ? {} : { reason: row.reason }),
    subject: reportSubject(row.subject),
    // Local receipts have no moderator disposition model. Their actual state
    // remains unresolved; do not invent actions, account status or resolution.
    status: 'pending',
    createdAt: row.created_at_text,
    updatedAt: row.created_at_text,
  }
}

function parseCursor(value: string, scope: string) {
  try {
    if (value.length > 1500 || !/^[A-Za-z0-9_-]+$/.test(value))
      throw new Error()
    const bytes = Buffer.from(value, 'base64url')
    if (bytes.toString('base64url') !== value) throw new Error()
    const data = JSON.parse(bytes.toString())
    if (
      !data ||
      Object.keys(data).sort().join(',') !== 'id,scope,time,v' ||
      data.v !== 1 ||
      data.scope !== scope ||
      typeof data.time !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(data.time) ||
      new Date(data.time).toISOString().slice(0, 23) !==
        data.time.slice(0, 23) ||
      data.time.startsWith('0000-') ||
      typeof data.id !== 'string' ||
      !/^[1-9]\d{0,15}$/.test(data.id) ||
      BigInt(data.id) > BigInt(Number.MAX_SAFE_INTEGER)
    )
      throw new Error()
    return data as { v: 1; scope: string; time: string; id: string }
  } catch {
    throw new InvalidRequestError('Invalid report page cursor')
  }
}

async function listReports(
  pool: Database['pool'],
  actor: string,
  serviceDid: string,
  params: ListParams,
): Promise<ToolsOzoneInboxListReports.OutputSchema> {
  viewer(actor, params.did)
  const filter = params.filter ?? 'all'
  const field = params.sortField ?? 'updatedAt'
  const direction = params.sortDirection ?? 'desc'
  const limit = params.limit ?? 50
  const scope = JSON.stringify([actor, filter, field, direction])
  const cursor = params.cursor ? parseCursor(params.cursor, scope) : undefined
  // Receipts are immutable, so their actual updatedAt equals createdAt. Keep
  // both canonical sort choices and bind that choice into returned cursors.
  const order = direction === 'asc' ? 'ASC' : 'DESC'
  const comparison = direction === 'asc' ? '>' : '<'
  const result = await pool.query<ReportRow>(
    `SELECT report.id::text, report.reason_type, report.reason, report.subject,
       to_char(report.created_at AT TIME ZONE 'UTC', ${utcFormat}) AS created_at_text,
       COALESCE(report.created_at <= seen.seen_at, FALSE) AS is_read
     FROM torah_appview.torah_report report
     LEFT JOIN torah_appview.torah_inbox_seen seen
       ON seen.did = report.reported_by AND seen.section = 'reports'
     WHERE report.reported_by = $1 AND $2::text <> 'resolved'
       AND ($2::text <> 'unread' OR seen.seen_at IS NULL OR report.created_at > seen.seen_at)
       AND ($3::timestamptz IS NULL OR (report.created_at, report.id) ${comparison} ($3::timestamptz, $4::bigint))
     ORDER BY report.created_at ${order}, report.id ${order}
     LIMIT $5`,
    [actor, filter, cursor?.time ?? null, cursor?.id ?? null, limit + 1],
  )
  const page = result.rows.slice(0, limit)
  const last = page.at(-1)
  return {
    reports: page.map((row) => ({
      ...toView(row, serviceDid),
      isRead: row.is_read,
    })),
    ...(result.rows.length > limit && last
      ? {
          cursor: Buffer.from(
            JSON.stringify({
              v: 1,
              scope,
              time: last.created_at_text,
              id: last.id,
            }),
          ).toString('base64url'),
        }
      : {}),
  }
}

async function getReport(
  pool: Database['pool'],
  actor: string,
  serviceDid: string,
  params: ToolsOzoneInboxGetReport.QueryParams,
): Promise<ToolsOzoneInboxGetReport.OutputSchema> {
  viewer(actor, params.did)
  const missing = () => new InvalidRequestError('Report not found', 'NotFound')
  if (!Number.isSafeInteger(params.id) || params.id < 1) throw missing()
  const result = await pool.query<ReportRow>(
    `SELECT id::text, reason_type, reason, subject,
       to_char(created_at AT TIME ZONE 'UTC', ${utcFormat}) AS created_at_text
     FROM torah_appview.torah_report WHERE reported_by = $1 AND id = $2`,
    [actor, params.id],
  )
  if (result.rowCount !== 1) throw missing()
  // A historical owned receipt remains visible after the target is removed.
  // Do not hydrate the old target or copy private message/record bodies.
  return { report: toView(result.rows[0], serviceDid) }
}

async function updateSeen(
  pool: Database['pool'],
  actor: string,
  input: ToolsOzoneInboxUpdateSeen.InputSchema,
): Promise<ToolsOzoneInboxUpdateSeen.OutputSchema> {
  if (input.sections.some((section) => section !== 'reports'))
    throw new MethodNotImplementedError(
      'Only report receipt read state is available',
    )
  if (input.seenAt !== undefined) {
    const date = new Date(input.seenAt)
    if (
      !Number.isFinite(date.getTime()) ||
      date.getUTCFullYear() < 1 ||
      date.getUTCFullYear() > 9999
    )
      throw new InvalidRequestError('Invalid seen timestamp')
  }
  const transaction = await pool.connect()
  try {
    await transaction.query('BEGIN')
    await transaction.query("SET LOCAL statement_timeout = '15s'")
    const account = await transaction.query(
      'SELECT did FROM torah_appview.actor WHERE did = $1 FOR SHARE',
      [actor],
    )
    if (!account.rowCount)
      throw new ForbiddenError('A local account is required')
    // One supported section means one atomic upsert can serialize overlapping
    // requests. Preserve microseconds and the newer existing watermark.
    const result = await transaction.query<{ seen_at: string }>(
      `INSERT INTO torah_appview.torah_inbox_seen (did, section, seen_at)
       VALUES ($1, 'reports', LEAST(COALESCE($2::timestamptz, statement_timestamp()), statement_timestamp()))
       ON CONFLICT (did, section) DO UPDATE
         SET seen_at = GREATEST(torah_inbox_seen.seen_at, EXCLUDED.seen_at)
       RETURNING to_char(seen_at AT TIME ZONE 'UTC', ${utcFormat}) AS seen_at`,
      [actor, input.seenAt ?? null],
    )
    const output = { seenAt: result.rows[0].seen_at }
    lexicons.assertValidXrpcOutput(seenMethod, output)
    await transaction.query('COMMIT')
    return output
  } catch (error) {
    await transaction.query('ROLLBACK')
    throw error
  } finally {
    transaction.release()
  }
}

/** Canonical private receipt views; unsupported moderation remains explicit. */
export function createInboxRouter(
  db: Pick<Database, 'pool'>,
  authenticate: AuthenticateChatRequest,
  serviceDid: string,
): Router {
  if (!isValidDid(serviceDid))
    throw new Error('A valid local service DID is required')
  const server = createServer(
    [...lexicons].map((doc) => structuredClone(doc)),
    { validateResponse: true, payload: { jsonLimit: 100 * 1024 } },
  )
  const auth = async ({
    req,
  }: {
    req: Parameters<AuthenticateChatRequest>[0]
  }) => {
    const did = await authenticate(req)
    if (!isValidDid(did)) throw new AuthRequiredError()
    const account = await db.pool.query(
      'SELECT did FROM torah_appview.actor WHERE did = $1',
      [did],
    )
    if (!account.rowCount)
      throw new ForbiddenError('A local account is required')
    return { credentials: { did } }
  }
  server.method(listMethod, {
    auth,
    handler: async ({ auth, params }) => ({
      encoding: 'application/json',
      body: await listReports(
        db.pool,
        auth.credentials.did,
        serviceDid,
        params as ListParams,
      ),
    }),
  })
  server.method(detailMethod, {
    auth,
    handler: async ({ auth, params }) => ({
      encoding: 'application/json',
      body: await getReport(
        db.pool,
        auth.credentials.did,
        serviceDid,
        params as ToolsOzoneInboxGetReport.QueryParams,
      ),
    }),
  })
  server.method(seenMethod, {
    auth,
    handler: async ({ auth, input }) => {
      if (!input) throw new InvalidRequestError('Seen input is required')
      return {
        encoding: 'application/json',
        body: await updateSeen(
          db.pool,
          auth.credentials.did,
          input.body as ToolsOzoneInboxUpdateSeen.InputSchema,
        ),
      }
    },
  })
  for (const method of unsupportedMethods)
    server.method(method, {
      auth,
      handler: async () => {
        throw new MethodNotImplementedError(
          'Moderator actions and inbox notification delivery are not available',
        )
      },
    })
  const router = Router()
  router.all(
    methods.map((method) => `/xrpc/${method}`),
    (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store')
      return server.router(req, res, next)
    },
  )
  return router
}
