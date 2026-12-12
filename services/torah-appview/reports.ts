import { Router } from 'express'
import {
  ChatBskyConvoDefs,
  ComAtprotoAdminDefs,
  type ComAtprotoModerationCreateReport,
  ComAtprotoRepoStrongRef,
  lexicons,
} from '@atproto/api'
import type { Database } from '@atproto/bsky'
import { isValidDid } from '@atproto/syntax'
import {
  AuthRequiredError,
  ForbiddenError,
  InvalidRequestError,
  createServer,
} from '@atproto/xrpc-server'
import type { AuthenticateChatRequest } from './chat.ts'

const method = 'com.atproto.moderation.createReport'
const path = `/xrpc/${method}`
type ReportInput = ComAtprotoModerationCreateReport.InputSchema
type ReportOutput = ComAtprotoModerationCreateReport.OutputSchema

type Subject =
  | { $type: 'com.atproto.admin.defs#repoRef'; did: string }
  | { $type: 'com.atproto.repo.strongRef'; uri: string; cid: string }
  | {
      $type: 'chat.bsky.convo.defs#messageRef'
      did: string
      convoId: string
      messageId: string
    }
  | { $type: 'chat.bsky.convo.defs#convoRef'; did: string; convoId: string }

type ReportRow = {
  id: string
  reported_by: string
  reason_type: ReportInput['reasonType']
  reason: string | null
  subject: Subject
  created_at: Date
}

/** Local private report receipts; no copied message/record body or forwarding. */
export async function initReportTables(pool: Database['pool']): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS torah_appview.torah_report (
      id BIGSERIAL PRIMARY KEY CHECK (id > 0 AND id <= 9007199254740991),
      reported_by TEXT NOT NULL,
      reason_type TEXT NOT NULL,
      reason TEXT,
      subject JSONB NOT NULL CHECK (jsonb_typeof(subject) = 'object'),
      mod_tool JSONB CHECK (mod_tool IS NULL OR jsonb_typeof(mod_tool) = 'object'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_torah_report_actor_created
      ON torah_appview.torah_report(reported_by, created_at DESC, id DESC);
  `)
}

function subjectInput(input: ReportInput['subject']): Subject {
  // The endpoint's open union permits chat refs, but that arm still needs its
  // pinned shape validated. Preserve only reference fields, never extra bodies.
  switch (input.$type) {
    case 'com.atproto.admin.defs#repoRef': {
      const result = ComAtprotoAdminDefs.validateRepoRef(input)
      if (!result.success)
        throw new InvalidRequestError('Invalid account reference')
      return { $type: 'com.atproto.admin.defs#repoRef', did: result.value.did }
    }
    case 'com.atproto.repo.strongRef': {
      const result = ComAtprotoRepoStrongRef.validateMain(input)
      if (!result.success)
        throw new InvalidRequestError('Invalid record reference')
      return {
        $type: 'com.atproto.repo.strongRef',
        uri: result.value.uri,
        cid: result.value.cid,
      }
    }
    case 'chat.bsky.convo.defs#messageRef': {
      const result = ChatBskyConvoDefs.validateMessageRef(input)
      if (!result.success)
        throw new InvalidRequestError('Invalid chat message reference')
      const ref = result.value
      return {
        $type: 'chat.bsky.convo.defs#messageRef',
        did: ref.did,
        convoId: ref.convoId,
        messageId: ref.messageId,
      }
    }
    case 'chat.bsky.convo.defs#convoRef': {
      const result = ChatBskyConvoDefs.validateConvoRef(input)
      if (!result.success)
        throw new InvalidRequestError('Invalid chat conversation reference')
      const ref = result.value
      return {
        $type: 'chat.bsky.convo.defs#convoRef',
        did: ref.did,
        convoId: ref.convoId,
      }
    }
    default:
      throw new InvalidRequestError(
        'Unsupported report subject',
        'UnsupportedSubject',
      )
  }
}

async function saveReport(
  pool: Database['pool'],
  reportedBy: string,
  input: ReportInput,
): Promise<ReportOutput> {
  const subject = subjectInput(input.subject)
  const transaction = await pool.connect()
  try {
    await transaction.query('BEGIN')
    await transaction.query("SET LOCAL statement_timeout = '15s'")
    // A valid account token alone must not turn this independent network into
    // an inbox for unindexed remote accounts. Inactive local actors may report.
    const reporter = await transaction.query(
      'SELECT did FROM torah_appview.actor WHERE did = $1 FOR SHARE',
      [reportedBy],
    )
    if (!reporter.rowCount)
      throw new ForbiddenError('Reporting requires a local account')

    if (subject.$type === 'com.atproto.admin.defs#repoRef') {
      const target = await transaction.query(
        'SELECT did FROM torah_appview.actor WHERE did = $1 FOR SHARE',
        [subject.did],
      )
      if (!target.rowCount)
        throw new InvalidRequestError(
          'Local report subject not found',
          'SubjectNotFound',
        )
    } else if (subject.$type === 'com.atproto.repo.strongRef') {
      const target = await transaction.query(
        'SELECT uri FROM torah_appview.record WHERE uri = $1 AND cid = $2 FOR SHARE',
        [subject.uri, subject.cid],
      )
      if (!target.rowCount)
        throw new InvalidRequestError(
          'Local report subject not found',
          'SubjectNotFound',
        )
    } else {
      // Serialize the short private-scope check with existing chat mutations.
      // No revision allocation, body hydration or network call occurs here.
      const head = await transaction.query(
        'SELECT rev FROM torah_appview.chat_log_head WHERE singleton = TRUE FOR SHARE',
      )
      if (head.rowCount !== 1) throw new Error('Chat reporting is unavailable')
      const membership = await transaction.query(
        `SELECT 1 FROM torah_appview.chat_member member
         WHERE member.convo_id = $1 AND member.did = $2
           AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account account WHERE account.did = $2)`,
        [subject.convoId, reportedBy],
      )
      if (!membership.rowCount)
        throw new ForbiddenError('Report subject is unavailable')
      const target =
        subject.$type === 'chat.bsky.convo.defs#messageRef'
          ? await transaction.query(
              `SELECT 1 FROM torah_appview.chat_message message
             WHERE message.convo_id = $1 AND message.id = $2 AND message.sender_did = $3
               AND message.deleted = FALSE
               AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $4)`,
              [subject.convoId, subject.messageId, subject.did, reportedBy],
            )
          : await transaction.query(
              'SELECT 1 FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2',
              [subject.convoId, subject.did],
            )
      if (!target.rowCount)
        throw new ForbiddenError('Report subject is unavailable')
    }

    const saved = await transaction.query<ReportRow>(
      `INSERT INTO torah_appview.torah_report (reported_by, reason_type, reason, subject, mod_tool)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
       RETURNING id::text, reported_by, reason_type, reason, subject, created_at`,
      [
        reportedBy,
        input.reasonType,
        input.reason ?? null,
        JSON.stringify(subject),
        input.modTool ? JSON.stringify(input.modTool) : null,
      ],
    )
    const row = saved.rows[0]
    const output: ReportOutput = {
      id: Number(row.id),
      reasonType: row.reason_type,
      ...(row.reason === null ? {} : { reason: row.reason }),
      subject: row.subject,
      reportedBy: row.reported_by,
      createdAt: row.created_at.toISOString(),
    }
    // Validate before committing, so a response construction error cannot
    // acknowledge a receipt the caller cannot parse or trigger a blind retry.
    lexicons.assertValidXrpcOutput(method, output)
    await transaction.query('COMMIT')
    return output
  } catch (error) {
    await transaction.query('ROLLBACK')
    throw error
  } finally {
    transaction.release()
  }
}

/** Mount only this endpoint; the upstream AppView keeps all other routes. */
export function createReportsRouter(
  db: Pick<Database, 'pool'>,
  authenticate: AuthenticateChatRequest,
): Router {
  const documents = new Set([
    method,
    'com.atproto.moderation.defs',
    'com.atproto.admin.defs',
    'com.atproto.repo.strongRef',
  ])
  const server = createServer(
    [...lexicons]
      .filter((doc) => documents.has(doc.id))
      .map((doc) => structuredClone(doc)),
    { validateResponse: true, payload: { jsonLimit: 100 * 1024 } },
  )
  server.method(method, {
    auth: async ({ req }) => {
      const did = await authenticate(req)
      if (!isValidDid(did)) throw new AuthRequiredError()
      return { credentials: { did } }
    },
    handler: async ({ auth, input }) => {
      if (!input) throw new InvalidRequestError('Report input is required')
      return {
        encoding: 'application/json',
        body: await saveReport(
          db.pool,
          auth.credentials.did,
          input.body as ReportInput,
        ),
        headers: { 'Cache-Control': 'no-store' },
      }
    },
  })
  const router = Router()
  router.use((req, res, next) => {
    if (req.path === path) return server.router(req, res, next)
    next()
  })
  return router
}
