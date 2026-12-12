import { createHash } from 'node:crypto'
import express, { type Request, type Response, Router } from 'express'
import type { Database } from '@atproto/bsky'
import { TID } from '@atproto/common'
import { isValidDid, isValidTid } from '@atproto/syntax'
import { AuthRequiredError, ForbiddenError } from '@atproto/xrpc-server'

type ChatQuery = Pick<Database['pool'], 'query'>
const EMPTY_CHAT_CURSOR = '2222222222222'
const LOG_PAGE_SIZE = 100

export async function initChatTables(pool: ChatQuery): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS torah_appview.chat_convo (
      id TEXT PRIMARY KEY,
      rev TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_member (
      convo_id TEXT NOT NULL REFERENCES torah_appview.chat_convo(id) ON DELETE CASCADE,
      did TEXT NOT NULL,
      last_read_message_id TEXT,
      muted BOOLEAN NOT NULL DEFAULT FALSE,
      PRIMARY KEY (convo_id, did)
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_message (
      id TEXT PRIMARY KEY,
      convo_id TEXT NOT NULL REFERENCES torah_appview.chat_convo(id) ON DELETE CASCADE,
      sender_did TEXT NOT NULL,
      rev TEXT NOT NULL,
      text TEXT NOT NULL,
      facets JSONB,
      embed JSONB,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      deleted BOOLEAN NOT NULL DEFAULT FALSE
    );

    CREATE INDEX IF NOT EXISTS idx_chat_message_convo ON torah_appview.chat_message(convo_id, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_member_did ON torah_appview.chat_member(did);

    CREATE TABLE IF NOT EXISTS torah_appview.chat_log_head (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      rev TEXT COLLATE "C" NOT NULL
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_event (
      rev TEXT COLLATE "C" PRIMARY KEY,
      convo_id TEXT NOT NULL REFERENCES torah_appview.chat_convo(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN (
        'logBeginConvo', 'logCreateMessage', 'logReadConvo',
        'logMuteConvo', 'logUnmuteConvo', 'logLeaveConvo'
      )),
      message_id TEXT REFERENCES torah_appview.chat_message(id),
      CHECK ((kind IN ('logCreateMessage', 'logReadConvo')) = (message_id IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_event_recipient (
      did TEXT NOT NULL,
      rev TEXT COLLATE "C" NOT NULL REFERENCES torah_appview.chat_event(rev) ON DELETE CASCADE,
      PRIMARY KEY (did, rev)
    );

    CREATE INDEX IF NOT EXISTS idx_chat_event_convo ON torah_appview.chat_event(convo_id);
    CREATE INDEX IF NOT EXISTS idx_chat_message_page ON torah_appview.chat_message(convo_id, sent_at DESC, id DESC) WHERE deleted = FALSE;
    CREATE INDEX IF NOT EXISTS idx_chat_convo_page ON torah_appview.chat_convo(updated_at DESC, id DESC);
  `)
  // @NOTE Legacy conversation revisions share the client's sortable TID namespace.
  await pool.query(
    `INSERT INTO torah_appview.chat_log_head AS head (singleton, rev)
     SELECT TRUE, GREATEST($1::text COLLATE "C", COALESCE(MAX(rev COLLATE "C"), $1))
     FROM (
       SELECT rev FROM torah_appview.chat_convo
       UNION ALL SELECT rev FROM torah_appview.chat_message
     ) AS legacy
     WHERE rev ~ '^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$'
     ON CONFLICT (singleton) DO UPDATE SET rev = GREATEST(head.rev, EXCLUDED.rev)`,
    [TID.nextStr()],
  )
}

/** Commit chat state and its deliveries together, in revision order. */
export async function withChatTransaction<T>(
  pool: Database['pool'],
  operation: (transaction: ChatQuery) => Promise<T>,
): Promise<T> {
  const transaction = await pool.connect()
  try {
    await transaction.query('BEGIN')
    // @NOTE Hold the head lock through COMMIT: allocating a sequence alone can
    // expose a later commit before an earlier event and permanently skip it.
    const head = await transaction.query(
      'SELECT rev FROM torah_appview.chat_log_head WHERE singleton = TRUE FOR UPDATE',
    )
    if (!isValidTid(head.rows[0]?.rev)) {
      throw new Error('Chat event storage is not initialized')
    }
    const result = await operation(transaction)
    await transaction.query('COMMIT')
    return result
  } catch (error) {
    await transaction.query('ROLLBACK')
    throw error
  } finally {
    transaction.release()
  }
}

async function nextChatRevision(transaction: ChatQuery): Promise<string> {
  for (;;) {
    const head = await transaction.query<{ rev: string }>(
      'SELECT rev FROM torah_appview.chat_log_head WHERE singleton = TRUE FOR UPDATE',
    )
    const previous = head.rows[0]?.rev
    if (!isValidTid(previous)) throw new Error('Invalid chat event head')
    const rev = TID.nextStr(previous)
    // @NOTE The comparison also orders asynchronous operations sharing one
    // transaction, whose row lock does not serialize their JavaScript continuations.
    const saved = await transaction.query<{ rev: string }>(
      'UPDATE torah_appview.chat_log_head SET rev = $1 WHERE singleton = TRUE AND rev = $2 RETURNING rev',
      [rev, previous],
    )
    if (saved.rows.length > 0) return rev
  }
}

type ChatEventKind =
  | 'logBeginConvo'
  | 'logCreateMessage'
  | 'logReadConvo'
  | 'logMuteConvo'
  | 'logUnmuteConvo'
  | 'logLeaveConvo'

async function appendChatEvent(
  transaction: ChatQuery,
  rev: string,
  convoId: string,
  kind: ChatEventKind,
  messageId?: string,
  recipients?: string[],
): Promise<void> {
  await transaction.query(
    'INSERT INTO torah_appview.chat_event (rev, convo_id, kind, message_id) VALUES ($1, $2, $3, $4)',
    [rev, convoId, kind, messageId ?? null],
  )
  await transaction.query(
    `INSERT INTO torah_appview.chat_event_recipient (did, rev)
     SELECT did, $1 FROM (
       SELECT did FROM torah_appview.chat_member
       WHERE convo_id = $2 AND $3::text[] IS NULL
       UNION SELECT UNNEST($3::text[])
     ) AS recipients`,
    [rev, convoId, recipients ?? null],
  )
}

async function updateConvoRevision(
  transaction: ChatQuery,
  convoId: string,
  rev: string,
  updatedAt?: Date,
): Promise<void> {
  await transaction.query(
    'UPDATE torah_appview.chat_convo SET rev = $1, updated_at = COALESCE($2::timestamptz, updated_at) WHERE id = $3',
    [rev, updatedAt ?? null, convoId],
  )
}

type ChatMessageRow = {
  id: string
  rev: string
  sender_did: string
  text: string
  facets: unknown
  embed: unknown
  sent_at: Date
  deleted?: boolean
}

function messageView(message: ChatMessageRow) {
  const common = {
    id: message.id,
    rev: message.rev,
    sender: { did: message.sender_did },
    sentAt: message.sent_at.toISOString(),
  }
  return message.deleted
    ? { $type: 'chat.bsky.convo.defs#deletedMessageView', ...common }
    : {
        $type: 'chat.bsky.convo.defs#messageView',
        ...common,
        text: message.text,
        facets: message.facets || undefined,
        embed: message.embed || undefined,
      }
}

/** Read only the verified actor's committed delivery stream. */
export async function getChatLog(
  pool: ChatQuery,
  callerDid: string,
  cursor?: string,
) {
  if (cursor === undefined) {
    const latest = await pool.query<{ rev: string }>(
      'SELECT rev FROM torah_appview.chat_event_recipient WHERE did = $1 ORDER BY rev DESC LIMIT 1',
      [callerDid],
    )
    return { cursor: latest.rows[0]?.rev ?? EMPTY_CHAT_CURSOR, logs: [] }
  }
  if (!isValidTid(cursor)) throw new ChatInputError('Invalid log cursor')
  const result = await pool.query<
    ChatMessageRow & { log_rev: string; convo_id: string; kind: ChatEventKind }
  >(
    `SELECT event.rev AS log_rev, event.convo_id, event.kind,
            message.id, message.rev, message.sender_did, message.text,
            message.facets, message.embed, message.sent_at, message.deleted
     FROM torah_appview.chat_event_recipient AS recipient
     JOIN torah_appview.chat_event AS event ON event.rev = recipient.rev
     LEFT JOIN torah_appview.chat_message AS message ON message.id = event.message_id
     WHERE recipient.did = $1 AND recipient.rev > $2::text COLLATE "C"
       AND (event.kind = 'logLeaveConvo' OR EXISTS (
         SELECT 1 FROM torah_appview.chat_member AS member
         WHERE member.convo_id = event.convo_id AND member.did = $1
       ))
     ORDER BY recipient.rev ASC LIMIT $3`,
    [callerDid, cursor, LOG_PAGE_SIZE],
  )
  const logs = result.rows.map((row) => ({
    $type: `chat.bsky.convo.defs#${row.kind}`,
    rev: row.log_rev,
    convoId: row.convo_id,
    ...(row.id ? { message: messageView(row) } : {}),
  }))
  return { cursor: logs.at(-1)?.rev ?? cursor, logs }
}

class ChatInputError extends Error {
  name = 'ChatInputError'
}

function pageLimit(value: unknown): number {
  if (value === undefined) return 50
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new ChatInputError('limit must be an integer between 1 and 100')
  }
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ChatInputError('limit must be an integer between 1 and 100')
  }
  return limit
}

type PagePosition = { at: string; id: string; beforeRev?: string }

function encodePageCursor(scope: string, position: PagePosition): string {
  return Buffer.from(JSON.stringify({ v: 1, scope, ...position })).toString(
    'base64url',
  )
}

function decodePageCursor(value: unknown, scope: string): PagePosition | null {
  if (value === undefined) return null
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new ChatInputError('Invalid page cursor')
  }
  try {
    const buffer = Buffer.from(value, 'base64url')
    if (buffer.toString('base64url') !== value) throw new Error()
    const position: unknown = JSON.parse(buffer.toString('utf8'))
    if (
      !position ||
      typeof position !== 'object' ||
      !('v' in position) ||
      position.v !== 1 ||
      !('scope' in position) ||
      position.scope !== scope ||
      !('at' in position) ||
      typeof position.at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(
        position.at,
      ) ||
      !Number.isFinite(Date.parse(position.at)) ||
      !('id' in position) ||
      typeof position.id !== 'string' ||
      !position.id ||
      position.id.length > 1024
    )
      throw new Error()
    const beforeRev = 'beforeRev' in position ? position.beforeRev : undefined
    if (beforeRev !== undefined && !isValidTid(beforeRev)) throw new Error()
    return { at: position.at, id: position.id, beforeRev }
  } catch {
    throw new ChatInputError('Invalid page cursor')
  }
}

function chatError(res: Response, error: unknown) {
  if (error instanceof ChatInputError) {
    return res
      .status(400)
      .json({ error: 'InvalidRequest', message: error.message })
  }
  if (error instanceof ChatForbiddenError) {
    return res.status(403).json({ error: 'Forbidden', message: error.message })
  }
  return res.status(500).json({
    error: 'InternalServerError',
    message: 'Unable to process chat request',
  })
}

class ChatAuthError extends Error {
  name = 'ChatAuthError'
  status: number
  constructor(message: string, status = 401) {
    super(message)
    this.status = status
  }
}

class ChatForbiddenError extends Error {
  name = 'ChatForbiddenError'
  status = 403
  constructor(message = 'Not a member of this convo') {
    super(message)
    this.status = 403
  }
}

/** Authenticate service JWTs with the AppView's standard verifier. */
export type AuthenticateChatRequest = (req: Request) => Promise<string>

function getCallerDid(res: Response): string {
  const did: unknown = res.locals.torahChatDid
  if (!isValidDid(did)) {
    throw new ChatAuthError('Authentication required')
  }
  return did
}

function isInvalidJwtError(err: unknown): boolean {
  return (
    err instanceof SyntaxError ||
    // @NOTE jose 5.1 reports malformed protected headers without an error code.
    (err instanceof TypeError &&
      err.message === 'Invalid Token or Protected Header formatting') ||
    (err instanceof Error &&
      'code' in err &&
      typeof err.code === 'string' &&
      err.code.startsWith('ERR_J'))
  )
}

async function assertMembership(
  pool: unknown,
  convoId: string,
  callerDid: string,
) {
  const res = await (
    pool as {
      query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>
    }
  ).query(
    'SELECT 1 FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2',
    [convoId, callerDid],
  )
  if (res.rows.length === 0) {
    throw new ChatForbiddenError()
  }
}

async function getMemberProfile(pool: any, did: string) {
  const res = await pool.query(
    'SELECT did, handle, "takedownRef", "upstreamStatus" FROM torah_appview.actor WHERE did = $1',
    [did],
  )
  const row = res.rows[0]
  return {
    did,
    handle: row?.handle || 'handle.invalid',
    displayName: row?.handle || did,
    avatar: undefined,
    chatDisabled:
      !row ||
      Boolean(row.takedownRef) ||
      (row.upstreamStatus != null && row.upstreamStatus !== 'active'),
  }
}

async function buildConvoView(pool: any, convoId: string, callerDid: string) {
  const convoRes = await pool.query(
    'SELECT id, rev, created_at, updated_at FROM torah_appview.chat_convo WHERE id = $1',
    [convoId],
  )
  if (convoRes.rows.length === 0) return null
  const convo = convoRes.rows[0]

  const membersRes = await pool.query(
    'SELECT did, last_read_message_id, muted FROM torah_appview.chat_member WHERE convo_id = $1',
    [convoId],
  )
  const callerMember = membersRes.rows.find((m: any) => m.did === callerDid)
  if (!callerMember) return null

  const memberProfiles = await Promise.all(
    membersRes.rows.map((m: any) => getMemberProfile(pool, m.did)),
  )

  const lastMsgRes = await pool.query(
    'SELECT id, rev, sender_did, text, facets, embed, sent_at FROM torah_appview.chat_message WHERE convo_id = $1 AND deleted = false ORDER BY sent_at DESC, id DESC LIMIT 1',
    [convoId],
  )
  const lastMsg = lastMsgRes.rows[0]

  let unreadCount = 0
  if (callerMember) {
    if (callerMember.last_read_message_id) {
      const readMsgRes = await pool.query(
        'SELECT id, sent_at::text AS sent_at FROM torah_appview.chat_message WHERE id = $1 AND convo_id = $2',
        [callerMember.last_read_message_id, convoId],
      )
      const readAt = readMsgRes.rows[0]?.sent_at
      if (readAt) {
        const countRes = await pool.query(
          'SELECT COUNT(*) as cnt FROM torah_appview.chat_message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false AND (sent_at, id) > ($3, $4)',
          [convoId, callerDid, readAt, callerMember.last_read_message_id],
        )
        unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
      } else {
        const countRes = await pool.query(
          'SELECT COUNT(*) as cnt FROM torah_appview.chat_message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false',
          [convoId, callerDid],
        )
        unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
      }
    } else {
      const countRes = await pool.query(
        'SELECT COUNT(*) as cnt FROM torah_appview.chat_message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false',
        [convoId, callerDid],
      )
      unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
    }
  }

  const lastMessageView = lastMsg
    ? {
        $type: 'chat.bsky.convo.defs#messageView',
        id: lastMsg.id,
        rev: lastMsg.rev,
        text: lastMsg.text,
        facets: lastMsg.facets || undefined,
        embed: lastMsg.embed || undefined,
        sender: { did: lastMsg.sender_did },
        sentAt: lastMsg.sent_at.toISOString(),
      }
    : undefined

  const kind =
    membersRes.rows.length <= 2
      ? { $type: 'chat.bsky.convo.defs#directConvo' }
      : { $type: 'chat.bsky.convo.defs#groupConvo' }

  return {
    id: convo.id,
    rev: convo.rev,
    members: memberProfiles,
    lastMessage: lastMessageView,
    muted: callerMember?.muted ?? false,
    status: 'accepted',
    unreadCount,
    kind,
  }
}

export type UnreadCounts = {
  unreadAcceptedConvos: number
  unreadRequestConvos: number
}

/** Count unread conversations using the accepted-only legacy chat model. */
export async function getUnreadCounts(
  pool: ChatQuery,
  callerDid: string,
  includeGroupChats = true,
): Promise<UnreadCounts> {
  const result = await pool.query<UnreadCounts>(
    `SELECT COUNT(*)::int AS "unreadAcceptedConvos",
            0::int AS "unreadRequestConvos"
     FROM (
       SELECT mine.convo_id
       FROM torah_appview.chat_member AS mine
       CROSS JOIN LATERAL (
         SELECT COUNT(*) AS member_count
         FROM torah_appview.chat_member AS member
         WHERE member.convo_id = mine.convo_id
       ) AS membership
       LEFT JOIN torah_appview.chat_message AS last_read
         ON last_read.id = mine.last_read_message_id
         AND last_read.convo_id = mine.convo_id
       WHERE mine.did = $1
         AND mine.muted = FALSE
         AND EXISTS (
           SELECT 1
           FROM torah_appview.chat_message AS message
           WHERE message.convo_id = mine.convo_id
             AND message.sender_did <> $1
             AND message.deleted = FALSE
             AND (
               last_read.id IS NULL
               OR (message.sent_at, message.id) > (last_read.sent_at, last_read.id)
             )
         )
         AND (
           ($2::boolean AND membership.member_count > 2)
           OR (
             membership.member_count = 2
             AND EXISTS (
               SELECT 1
               FROM torah_appview.chat_member AS other
               JOIN torah_appview.actor AS actor ON actor.did = other.did
               WHERE other.convo_id = mine.convo_id
                 AND other.did <> $1
                 AND actor."takedownRef" IS NULL
                 AND (
                   actor."upstreamStatus" IS NULL
                   OR actor."upstreamStatus" = 'active'
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM torah_appview.actor_block AS block
                   WHERE (block.creator = $1 AND block."subjectDid" = other.did)
                      OR (block.creator = other.did AND block."subjectDid" = $1)
                 )
                 AND NOT EXISTS (
                   SELECT 1
                   FROM torah_appview.list_block AS block
                   JOIN torah_appview.list_item AS item
                     ON item."listUri" = block."subjectUri"
                   WHERE (block.creator = $1 AND item."subjectDid" = other.did)
                      OR (block.creator = other.did AND item."subjectDid" = $1)
                 )
             )
           )
         )
       LIMIT 100
     ) AS unread`,
    [callerDid, includeGroupChats],
  )
  return result.rows[0]
}

type DirectChatPolicy = {
  canChat: boolean
  convoId?: string
}

type DirectChatPolicyRow = {
  callerActive: boolean
  recipientActive: boolean
  blocked: boolean
  recipientFollowsCaller: boolean
  declaration: unknown
  declarationTakedown: string | null
  convoId: string | null
}

/** Resolve direct-chat permissions without creating a conversation. */
export async function getDirectChatPolicy(
  pool: ChatQuery,
  callerDid: string,
  recipientDid: string,
): Promise<DirectChatPolicy> {
  if (callerDid === recipientDid) return { canChat: false }
  const result = await pool.query<DirectChatPolicyRow>(
    `SELECT
       EXISTS (
         SELECT 1 FROM torah_appview.actor
         WHERE did = $1 AND "takedownRef" IS NULL
           AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')
       ) AS "callerActive",
       EXISTS (
         SELECT 1 FROM torah_appview.actor
         WHERE did = $2 AND "takedownRef" IS NULL
           AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')
       ) AS "recipientActive",
       (
         EXISTS (
           SELECT 1 FROM torah_appview.actor_block
           WHERE (creator = $1 AND "subjectDid" = $2)
              OR (creator = $2 AND "subjectDid" = $1)
         )
         OR EXISTS (
           SELECT 1 FROM torah_appview.list_block AS block
           JOIN torah_appview.list_item AS item
             ON item."listUri" = block."subjectUri"
           WHERE (block.creator = $1 AND item."subjectDid" = $2)
              OR (block.creator = $2 AND item."subjectDid" = $1)
         )
       ) AS blocked,
       EXISTS (
         SELECT 1 FROM torah_appview.follow
         WHERE creator = $2 AND "subjectDid" = $1
       ) AS "recipientFollowsCaller",
       (
         SELECT json FROM torah_appview.record WHERE uri = $3
       ) AS declaration,
       (
         SELECT "takedownRef" FROM torah_appview.record WHERE uri = $3
       ) AS "declarationTakedown",
       (
         SELECT convo.id
         FROM torah_appview.chat_convo AS convo
         JOIN torah_appview.chat_member AS mine
           ON mine.convo_id = convo.id AND mine.did = $1
         JOIN torah_appview.chat_member AS other
           ON other.convo_id = convo.id AND other.did = $2
         WHERE (
           SELECT COUNT(*) FROM torah_appview.chat_member
           WHERE convo_id = convo.id
         ) = 2
         ORDER BY convo.created_at, convo.id
         LIMIT 1
       ) AS "convoId"`,
    [
      callerDid,
      recipientDid,
      `at://${recipientDid}/chat.bsky.actor.declaration/self`,
    ],
  )
  const row = result.rows[0]
  const convoId = row.convoId ?? undefined
  if (!row.callerActive || !row.recipientActive || row.blocked) {
    return { canChat: false, convoId }
  }
  // @NOTE Privacy settings apply to new chats; existing accepted chats continue.
  if (convoId) return { canChat: true, convoId }
  if (row.declarationTakedown) return { canChat: false }

  let allowIncoming: unknown = 'following'
  if (row.declaration !== null) {
    try {
      const declaration: unknown =
        typeof row.declaration === 'string'
          ? JSON.parse(row.declaration)
          : row.declaration
      allowIncoming =
        declaration &&
        typeof declaration === 'object' &&
        !Array.isArray(declaration) &&
        'allowIncoming' in declaration
          ? declaration.allowIncoming
          : undefined
    } catch {
      return { canChat: false }
    }
  }
  return {
    canChat:
      allowIncoming === 'all' ||
      (allowIncoming === 'following' && row.recipientFollowsCaller),
  }
}

/** Reuse legacy direct IDs or create a pair inside the caller's chat transaction. */
export async function getOrCreateDirectConvo(
  pool: ChatQuery,
  callerDid: string,
  recipientDid: string,
): Promise<string> {
  const policy = await getDirectChatPolicy(pool, callerDid, recipientDid)
  if (!policy.canChat) {
    throw new ChatForbiddenError('Messages are unavailable for these members')
  }
  if (policy.convoId) return policy.convoId

  const members = [callerDid, recipientDid].sort()
  const pairHash = createHash('sha256')
    .update(JSON.stringify(members))
    .digest('hex')
  const id = `c_${pairHash}`
  const rev = await nextChatRevision(pool)
  // @NOTE One statement keeps both membership inserts atomic. The existing
  // convo primary key serializes callers that observed the same absent pair.
  const result = await pool.query<{ id: string }>(
    `WITH saved_convo AS (
       INSERT INTO torah_appview.chat_convo (id, rev)
       VALUES ($1, $2)
       ON CONFLICT (id) DO UPDATE SET rev = EXCLUDED.rev
       RETURNING id
     ), saved_members AS (
       INSERT INTO torah_appview.chat_member (convo_id, did)
       SELECT saved_convo.id, member.did
       FROM saved_convo
       CROSS JOIN UNNEST($3::text[]) AS member(did)
       ON CONFLICT (convo_id, did) DO NOTHING
       RETURNING convo_id
     )
     SELECT id FROM saved_convo`,
    [id, rev, members],
  )
  await appendChatEvent(pool, rev, id, 'logBeginConvo')
  return result.rows[0].id
}

/** List only the accepted memberships represented by the legacy chat tables. */
export async function getAcceptedConvoIds(
  pool: ChatQuery,
  callerDid: string,
  limit: number,
  kind?: 'direct' | 'group',
): Promise<string[]> {
  const page = await getAcceptedConvoPage(pool, callerDid, limit, kind)
  return page.ids
}

async function getAcceptedConvoPage(
  pool: ChatQuery,
  callerDid: string,
  limit: number,
  kind?: 'direct' | 'group',
  cursor?: unknown,
  readState?: 'unread',
  lockStatus?: 'unlocked',
) {
  const scope = JSON.stringify([
    'convos',
    callerDid,
    kind ?? 'all',
    readState ?? 'all',
    lockStatus ?? 'all',
  ])
  const position = decodePageCursor(cursor, scope)
  if (position?.beforeRev !== undefined)
    throw new ChatInputError('Invalid page cursor')
  const result = await pool.query<{ id: string; cursor_at: string }>(
    `SELECT c.id, to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     FROM torah_appview.chat_convo c
     JOIN torah_appview.chat_member m ON m.convo_id = c.id
     LEFT JOIN torah_appview.chat_message AS last_read
       ON last_read.id = m.last_read_message_id AND last_read.convo_id = c.id
     WHERE m.did = $1
       AND ($4::timestamptz IS NULL OR (c.updated_at, c.id) < ($4::timestamptz, $5::text))
       AND (NOT $6::boolean OR EXISTS (
         SELECT 1 FROM torah_appview.chat_message AS message
         WHERE message.convo_id = c.id AND message.sender_did <> $1
           AND message.deleted = FALSE
           AND (last_read.id IS NULL OR (message.sent_at, message.id) > (last_read.sent_at, last_read.id))
       ))
       AND (
         $3::text IS NULL
         OR ($3 = 'direct' AND (
           SELECT COUNT(*) FROM torah_appview.chat_member members
           WHERE members.convo_id = c.id
         ) = 2)
         OR ($3 = 'group' AND (
           SELECT COUNT(*) FROM torah_appview.chat_member members
           WHERE members.convo_id = c.id
         ) > 2)
       )
     ORDER BY c.updated_at DESC, c.id DESC LIMIT $2`,
    [
      callerDid,
      limit + 1,
      kind ?? null,
      position?.at ?? null,
      position?.id ?? null,
      readState === 'unread',
    ],
  )
  const page = result.rows.slice(0, limit)
  const last = page.at(-1)
  return {
    ids: page.map((row) => row.id),
    cursor:
      result.rows.length > limit && last
        ? encodePageCursor(scope, { at: last.cursor_at, id: last.id })
        : undefined,
  }
}

async function getMessagePage(
  pool: ChatQuery,
  callerDid: string,
  convoId: string,
  limit: number,
  cursor?: unknown,
) {
  await assertMembership(pool, convoId, callerDid)
  const scope = JSON.stringify(['messages', callerDid, convoId])
  // @NOTE Existing clients can receive a log event before their first history
  // fetch and use that event's revision as the initial history cursor.
  const eventCursor = isValidTid(cursor) ? cursor : undefined
  const position = eventCursor ? null : decodePageCursor(cursor, scope)
  const beforeRev = eventCursor ?? position?.beforeRev
  if (beforeRev) {
    const boundary = await pool.query(
      `SELECT 1 FROM torah_appview.chat_event AS event
       JOIN torah_appview.chat_event_recipient AS recipient ON recipient.rev = event.rev
       WHERE event.rev = $1 AND event.convo_id = $2 AND recipient.did = $3`,
      [beforeRev, convoId, callerDid],
    )
    if (boundary.rows.length === 0)
      throw new ChatInputError('Invalid page cursor')
  }
  const result = await pool.query<ChatMessageRow & { cursor_at: string }>(
    `SELECT id, rev, sender_did, text, facets, embed, sent_at,
            to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     FROM torah_appview.chat_message
     WHERE convo_id = $1 AND deleted = FALSE
       AND ($3::timestamptz IS NULL OR (sent_at, id) < ($3::timestamptz, $4::text))
       AND ($6::text IS NULL OR rev COLLATE "C" < $6::text COLLATE "C")
       AND EXISTS (
         SELECT 1 FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $5
       )
     ORDER BY sent_at DESC, id DESC LIMIT $2`,
    [
      convoId,
      limit + 1,
      position?.at ?? null,
      position?.id ?? null,
      callerDid,
      beforeRev ?? null,
    ],
  )
  const page = result.rows.slice(0, limit)
  const last = page.at(-1)
  return {
    messages: page.map(messageView),
    cursor:
      result.rows.length > limit && last
        ? encodePageCursor(scope, {
            at: last.cursor_at,
            id: last.id,
            beforeRev,
          })
        : undefined,
  }
}

function directMembers(
  input: unknown,
  callerDid: string,
): [string, string] | undefined {
  const requested = typeof input === 'string' ? [input] : input
  if (
    !Array.isArray(requested) ||
    requested.length < 1 ||
    requested.length > 10 ||
    requested.some((did) => !isValidDid(did))
  ) {
    return
  }
  const members = [...new Set<string>([callerDid, ...requested])].sort()
  if (members.length !== 2) return
  return members as [string, string]
}

async function isChatActorActive(
  pool: ChatQuery,
  did: string,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM torah_appview.actor
     WHERE did = $1 AND "takedownRef" IS NULL
       AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')`,
    [did],
  )
  return result.rows.length > 0
}

async function assertCanSend(
  pool: ChatQuery,
  convoId: string,
  callerDid: string,
): Promise<void> {
  await assertMembership(pool, convoId, callerDid)
  const members = await pool.query<{ did: string }>(
    'SELECT did FROM torah_appview.chat_member WHERE convo_id = $1',
    [convoId],
  )
  if (members.rows.length === 2) {
    const recipient = members.rows.find((member) => member.did !== callerDid)
    const policy =
      recipient && (await getDirectChatPolicy(pool, callerDid, recipient.did))
    if (!policy?.canChat) {
      throw new ChatForbiddenError('Messages are unavailable for these members')
    }
  } else if (
    members.rows.length < 2 ||
    !(await isChatActorActive(pool, callerDid))
  ) {
    throw new ChatForbiddenError('This conversation is unavailable')
  }
}

type ChatMessageInput = { text: string; facets?: unknown; embed?: unknown }

async function saveMessage(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
  message: ChatMessageInput,
) {
  const rev = await nextChatRevision(transaction)
  const id = `m_${rev}`
  const now = new Date()
  await transaction.query(
    `INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text, facets, embed, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      convoId,
      callerDid,
      rev,
      message.text,
      message.facets ? JSON.stringify(message.facets) : null,
      message.embed ? JSON.stringify(message.embed) : null,
      now,
    ],
  )
  await updateConvoRevision(transaction, convoId, rev, now)
  await appendChatEvent(transaction, rev, convoId, 'logCreateMessage', id)
  return messageView({
    id,
    rev,
    sender_did: callerDid,
    text: message.text,
    facets: message.facets,
    embed: message.embed,
    sent_at: now,
  })
}

/** Create the chat router with mandatory verified service authentication. */
export function createChatRouter(
  db: Pick<Database, 'pool'>,
  authenticate: AuthenticateChatRequest,
): Router {
  if (typeof authenticate !== 'function') {
    throw new TypeError('Chat authentication callback is required')
  }
  const router = Router()
  router.use(async (req, res, next) => {
    if (!req.path.startsWith('/xrpc/chat.bsky.')) {
      return next('router')
    }
    try {
      const did = await authenticate(req)
      // @NOTE Standard AppView auth also accepts service issuers with fragments.
      // Chat membership is always attached to a bare actor DID.
      if (!isValidDid(did)) {
        throw new ChatAuthError('Chat authentication requires an actor DID')
      }
      res.locals.torahChatDid = did
      next()
    } catch (err: unknown) {
      if (
        err instanceof ChatAuthError ||
        err instanceof AuthRequiredError ||
        isInvalidJwtError(err)
      ) {
        res.status(401).json({
          error: 'AuthRequired',
          message: 'Valid service authentication is required',
        })
      } else if (err instanceof ForbiddenError) {
        res.status(403).json({
          error: 'Forbidden',
          message: 'This credential does not permit the chat operation',
        })
      } else {
        res.status(503).json({
          error: 'ServiceUnavailable',
          message: 'Authentication service unavailable',
        })
      }
    }
  })
  router.use(express.json())

  router.get('/xrpc/chat.bsky.convo.getUnreadCounts', async (req, res) => {
    const includeGroups = req.query.includeGroupChats
    if (
      includeGroups !== undefined &&
      includeGroups !== 'true' &&
      includeGroups !== 'false'
    ) {
      return res.status(400).json({
        error: 'InvalidRequest',
        message: 'includeGroupChats must be true or false',
      })
    }
    try {
      const counts = await getUnreadCounts(
        db.pool,
        getCallerDid(res),
        includeGroups !== 'false',
      )
      return res.json(counts)
    } catch {
      return res.status(500).json({
        error: 'InternalServerError',
        message: 'Unable to load unread conversation counts',
      })
    }
  })

  router.get('/xrpc/chat.bsky.convo.getConvoAvailability', async (req, res) => {
    const callerDid = getCallerDid(res)
    const members = directMembers(req.query.members, callerDid)
    if (!members) {
      return res.status(400).json({
        error: 'InvalidRequest',
        message:
          'Exactly two distinct actors are required for a direct conversation',
      })
    }
    try {
      const recipient = members.find((did) => did !== callerDid)!
      const policy = await getDirectChatPolicy(db.pool, callerDid, recipient)
      const convo = policy.convoId
        ? await buildConvoView(db.pool, policy.convoId, callerDid)
        : undefined
      return res.json({ canChat: policy.canChat, ...(convo ? { convo } : {}) })
    } catch {
      return res.status(500).json({
        error: 'InternalServerError',
        message: 'Unable to check conversation availability',
      })
    }
  })

  router.get('/xrpc/chat.bsky.actor.getStatus', async (_req, res) => {
    try {
      const active = await isChatActorActive(db.pool, getCallerDid(res))
      return res.json({
        chatDisabled: !active,
        canCreateGroups: false,
        groupMemberLimit: 0,
      })
    } catch {
      return res.status(500).json({
        error: 'InternalServerError',
        message: 'Unable to load chat status',
      })
    }
  })

  router.get(
    '/xrpc/chat.bsky.actor.exportAccountData',
    (_req: Request, res: Response) => {
      res.json({})
    },
  )

  router.get(
    '/xrpc/chat.bsky.actor.getActorMetadata',
    (_req: Request, res: Response) => {
      res.json({
        day: { messagesSent: 0, messagesReceived: 0 },
        month: { messagesSent: 0, messagesReceived: 0 },
        all: { messagesSent: 0, messagesReceived: 0 },
      })
    },
  )

  // Convo endpoints
  const handleGetConvoForMembers = async (req: Request, res: Response) => {
    try {
      const callerDid = getCallerDid(res)
      const members = directMembers(
        req.method === 'POST' ? req.body?.members : req.query.members,
        callerDid,
      )
      if (!members) {
        return res.status(400).json({
          error: 'InvalidRequest',
          message:
            'Exactly two distinct actors are required for a direct conversation',
        })
      }
      const recipient = members.find((did) => did !== callerDid)!
      const convo = await withChatTransaction(db.pool, async (transaction) => {
        const convoId = await getOrCreateDirectConvo(
          transaction,
          callerDid,
          recipient,
        )
        return buildConvoView(transaction, convoId, callerDid)
      })
      return res.json({ convo })
    } catch (err: any) {
      if (err instanceof ChatForbiddenError) {
        return res
          .status(403)
          .json({ error: 'Forbidden', message: err.message })
      }
      return res.status(500).json({
        error: 'InternalServerError',
        message: err?.message || 'Chat error',
      })
    }
  }

  router.get(
    '/xrpc/chat.bsky.convo.getConvoForMembers',
    handleGetConvoForMembers,
  )
  router.post(
    '/xrpc/chat.bsky.convo.getConvoForMembers',
    handleGetConvoForMembers,
  )

  router.get(
    '/xrpc/chat.bsky.convo.getConvo',
    async (req: Request, res: Response) => {
      try {
        const callerDid = getCallerDid(res)
        const convoId = req.query.convoId as string
        if (!convoId) {
          return res
            .status(400)
            .json({ error: 'InvalidRequest', message: 'convoId is required' })
        }
        // Verify caller is a member before exposing convo data
        await assertMembership(db.pool, convoId, callerDid)
        const convo = await buildConvoView(db.pool, convoId, callerDid)
        if (!convo) {
          return res
            .status(404)
            .json({ error: 'NotFound', message: 'Convo not found' })
        }
        return res.json({ convo })
      } catch (err: unknown) {
        if (err instanceof ChatAuthError) {
          return res
            .status(err.status)
            .json({ error: 'AuthRequired', message: err.message })
        }
        if (err instanceof ChatForbiddenError) {
          return res
            .status(403)
            .json({ error: 'Forbidden', message: err.message })
        }
        const message = err instanceof Error ? err.message : 'Chat error'
        return res.status(500).json({ error: 'InternalServerError', message })
      }
    },
  )

  router.get('/xrpc/chat.bsky.convo.listConvos', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const status = req.query.status
      if (
        status !== undefined &&
        status !== 'accepted' &&
        status !== 'request'
      ) {
        throw new ChatInputError('status must be accepted or request')
      }
      const limit = pageLimit(req.query.limit)
      const kind = req.query.kind
      if (kind !== undefined && kind !== 'direct' && kind !== 'group') {
        throw new ChatInputError('kind must be direct or group')
      }
      const readState = req.query.readState
      if (readState !== undefined && readState !== 'unread') {
        throw new ChatInputError('readState must be unread')
      }
      const lockStatus = req.query.lockStatus
      if (
        lockStatus !== undefined &&
        lockStatus !== 'unlocked' &&
        lockStatus !== 'locked' &&
        lockStatus !== 'locked-permanently'
      ) {
        throw new ChatInputError('Invalid lockStatus')
      }
      // @NOTE The legacy tables contain accepted memberships only.
      if (
        status === 'request' ||
        lockStatus === 'locked' ||
        lockStatus === 'locked-permanently'
      ) {
        return res.json({ convos: [] })
      }
      const page = await getAcceptedConvoPage(
        db.pool,
        callerDid,
        limit,
        kind,
        req.query.cursor,
        readState,
        lockStatus,
      )
      const convos = await Promise.all(
        page.ids.map((id) => buildConvoView(db.pool, id, callerDid)),
      )
      return res.json({ convos: convos.filter(Boolean), cursor: page.cursor })
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.get('/xrpc/chat.bsky.convo.getMessages', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const convoId = req.query.convoId
      if (typeof convoId !== 'string' || !convoId) {
        throw new ChatInputError('convoId is required')
      }
      return res.json(
        await getMessagePage(
          db.pool,
          callerDid,
          convoId,
          pageLimit(req.query.limit),
          req.query.cursor,
        ),
      )
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.sendMessage', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const { convoId, message } = req.body || {}
      if (
        typeof convoId !== 'string' ||
        !convoId ||
        typeof message?.text !== 'string' ||
        !message.text
      ) {
        throw new ChatInputError('convoId and message.text required')
      }
      const saved = await withChatTransaction(db.pool, async (transaction) => {
        await assertCanSend(transaction, convoId, callerDid)
        return saveMessage(transaction, callerDid, convoId, message)
      })
      return res.json(saved)
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.sendMessageBatch', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const items: Array<{ convoId: string; message: ChatMessageInput }> =
        req.body?.items || []
      if (
        !Array.isArray(items) ||
        items.length > 100 ||
        items.some(
          (item) =>
            typeof item?.convoId !== 'string' ||
            !item.convoId ||
            typeof item.message?.text !== 'string' ||
            !item.message.text,
        )
      ) {
        throw new ChatInputError(
          'Up to 100 items with convoId and message.text are required',
        )
      }
      const saved = await withChatTransaction(db.pool, async (transaction) => {
        // @NOTE Authorize the entire batch before the first message write.
        for (const item of items) {
          await assertCanSend(transaction, item.convoId, callerDid)
        }
        const messages = []
        for (const item of items) {
          messages.push(
            await saveMessage(
              transaction,
              callerDid,
              item.convoId,
              item.message,
            ),
          )
        }
        return messages
      })
      return res.json({ items: saved })
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.updateRead', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const { convoId, messageId } = req.body || {}
      if (typeof convoId !== 'string' || !convoId) {
        throw new ChatInputError('convoId is required')
      }
      if (
        messageId !== undefined &&
        (typeof messageId !== 'string' || !messageId)
      ) {
        throw new ChatInputError('messageId must be a non-empty string')
      }
      const convo = await withChatTransaction(db.pool, async (transaction) => {
        await assertMembership(transaction, convoId, callerDid)
        let readId: string | null
        if (messageId !== undefined) {
          const message = await transaction.query(
            'SELECT id FROM torah_appview.chat_message WHERE id = $1 AND convo_id = $2',
            [messageId, convoId],
          )
          if (message.rows.length === 0) {
            throw new ChatInputError(
              'messageId does not belong to this conversation',
            )
          }
          readId = messageId
        } else {
          const latest = await transaction.query(
            'SELECT id FROM torah_appview.chat_message WHERE convo_id = $1 ORDER BY sent_at DESC, id DESC LIMIT 1',
            [convoId],
          )
          readId = latest.rows[0]?.id ?? null
        }
        await transaction.query(
          'UPDATE torah_appview.chat_member SET last_read_message_id = $1 WHERE convo_id = $2 AND did = $3',
          [readId, convoId, callerDid],
        )
        if (readId) {
          const rev = await nextChatRevision(transaction)
          await updateConvoRevision(transaction, convoId, rev)
          await appendChatEvent(
            transaction,
            rev,
            convoId,
            'logReadConvo',
            readId,
            [callerDid],
          )
        }
        return buildConvoView(transaction, convoId, callerDid)
      })
      return res.json({ convo })
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.get('/xrpc/chat.bsky.convo.getLog', async (req, res) => {
    try {
      const cursor = req.query.cursor
      if (cursor !== undefined && typeof cursor !== 'string') {
        throw new ChatInputError('Invalid log cursor')
      }
      return res.json(await getChatLog(db.pool, getCallerDid(res), cursor))
    } catch (error) {
      return chatError(res, error)
    }
  })

  for (const muted of [true, false]) {
    const method = muted ? 'muteConvo' : 'unmuteConvo'
    router.post(`/xrpc/chat.bsky.convo.${method}`, async (req, res) => {
      try {
        const callerDid = getCallerDid(res)
        const { convoId } = req.body || {}
        if (typeof convoId !== 'string' || !convoId) {
          throw new ChatInputError('convoId is required')
        }
        const convo = await withChatTransaction(
          db.pool,
          async (transaction) => {
            await assertMembership(transaction, convoId, callerDid)
            await transaction.query(
              'UPDATE torah_appview.chat_member SET muted = $3 WHERE convo_id = $1 AND did = $2',
              [convoId, callerDid, muted],
            )
            const rev = await nextChatRevision(transaction)
            await updateConvoRevision(transaction, convoId, rev)
            await appendChatEvent(
              transaction,
              rev,
              convoId,
              muted ? 'logMuteConvo' : 'logUnmuteConvo',
              undefined,
              [callerDid],
            )
            return buildConvoView(transaction, convoId, callerDid)
          },
        )
        return res.json({ convo })
      } catch (error) {
        return chatError(res, error)
      }
    })
  }

  router.post('/xrpc/chat.bsky.convo.leaveConvo', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      const { convoId } = req.body || {}
      if (typeof convoId !== 'string' || !convoId) {
        throw new ChatInputError('convoId is required')
      }
      const rev = await withChatTransaction(db.pool, async (transaction) => {
        await assertMembership(transaction, convoId, callerDid)
        await transaction.query(
          'DELETE FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2',
          [convoId, callerDid],
        )
        // @NOTE Old deliveries cannot replay content or private state after rejoin.
        await transaction.query(
          `DELETE FROM torah_appview.chat_event_recipient AS recipient
           USING torah_appview.chat_event AS event
           WHERE recipient.rev = event.rev AND recipient.did = $1 AND event.convo_id = $2`,
          [callerDid, convoId],
        )
        const revision = await nextChatRevision(transaction)
        await updateConvoRevision(transaction, convoId, revision)
        await appendChatEvent(
          transaction,
          revision,
          convoId,
          'logLeaveConvo',
          undefined,
          [callerDid],
        )
        return revision
      })
      return res.json({ convoId, rev })
    } catch (error) {
      return chatError(res, error)
    }
  })

  return router
}
