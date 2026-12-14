import { createHash } from 'node:crypto'
import { once } from 'node:events'
import express, { type Request, type Response, Router } from 'express'
import type { PoolClient } from 'pg'
import {
  type $Typed,
  AppBskyEmbedRecord,
  type ChatBskyConvoDefs,
  lexicons,
} from '@atproto/api'
import type { Database } from '@atproto/bsky'
import { TID } from '@atproto/common'
import { AtUri, isValidDid, isValidTid } from '@atproto/syntax'
import { AuthRequiredError, ForbiddenError } from '@atproto/xrpc-server'
import {
  CHAT_RAW_EMBED,
  type ChatPresentation,
  type ChatPresentationFactory,
} from './chat-embeds.ts'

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

    CREATE TABLE IF NOT EXISTS torah_appview.chat_deleted_account (
      did TEXT PRIMARY KEY,
      rev TEXT COLLATE "C" NOT NULL,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_notification_preferences (
      did TEXT PRIMARY KEY,
      chat_include TEXT NOT NULL DEFAULT 'all' CHECK (chat_include IN ('all', 'follows')),
      chat_push BOOLEAN NOT NULL DEFAULT TRUE,
      request_include TEXT NOT NULL DEFAULT 'all' CHECK (request_include IN ('all', 'follows')),
      request_push BOOLEAN NOT NULL DEFAULT TRUE
    );

    ALTER TABLE torah_appview.chat_member ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'accepted'
      CHECK (status IN ('request', 'accepted'));
    CREATE INDEX IF NOT EXISTS idx_chat_member_status ON torah_appview.chat_member(did, status, convo_id);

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

    ALTER TABLE torah_appview.chat_message ADD COLUMN IF NOT EXISTS reply_to_message_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_message_convo_id ON torah_appview.chat_message(id, convo_id);
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'torah_appview.chat_message'::regclass
          AND conname = 'chat_message_reply_same_convo'
      ) THEN
        ALTER TABLE torah_appview.chat_message ADD CONSTRAINT chat_message_reply_same_convo
          FOREIGN KEY (reply_to_message_id, convo_id) REFERENCES torah_appview.chat_message(id, convo_id);
      END IF;
    END $$;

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

    CREATE TABLE IF NOT EXISTS torah_appview.chat_message_hidden (
      message_id TEXT NOT NULL REFERENCES torah_appview.chat_message(id) ON DELETE CASCADE,
      did TEXT NOT NULL,
      rev TEXT COLLATE "C" NOT NULL,
      PRIMARY KEY (message_id, did)
    );

    CREATE TABLE IF NOT EXISTS torah_appview.chat_reaction (
      message_id TEXT NOT NULL REFERENCES torah_appview.chat_message(id) ON DELETE CASCADE,
      did TEXT NOT NULL,
      value TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL,
      rev TEXT COLLATE "C" NOT NULL,
      PRIMARY KEY (message_id, did, value)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_reaction_message ON torah_appview.chat_reaction(message_id, created_at, rev);

    ALTER TABLE torah_appview.chat_event ADD COLUMN IF NOT EXISTS reaction_value TEXT;
    ALTER TABLE torah_appview.chat_event ADD COLUMN IF NOT EXISTS reaction_did TEXT;
    ALTER TABLE torah_appview.chat_event ADD COLUMN IF NOT EXISTS reaction_created_at TIMESTAMPTZ;
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'torah_appview.chat_event'::regclass
          AND conname = 'chat_event_reaction_check'
      ) THEN
        ALTER TABLE torah_appview.chat_event DROP CONSTRAINT IF EXISTS chat_event_kind_check;
        ALTER TABLE torah_appview.chat_event DROP CONSTRAINT IF EXISTS chat_event_check;
        ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_kind_check CHECK (kind IN (
          'logBeginConvo', 'logCreateMessage', 'logReadConvo', 'logMuteConvo',
          'logUnmuteConvo', 'logLeaveConvo', 'logDeleteMessage', 'logAddReaction', 'logRemoveReaction'
        ));
        ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_check CHECK (
          (kind IN ('logCreateMessage', 'logReadConvo', 'logDeleteMessage', 'logAddReaction', 'logRemoveReaction'))
          = (message_id IS NOT NULL)
        );
        ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_reaction_check CHECK (
          (kind IN ('logAddReaction', 'logRemoveReaction') AND reaction_value IS NOT NULL
            AND reaction_did IS NOT NULL AND reaction_created_at IS NOT NULL)
          OR (kind NOT IN ('logAddReaction', 'logRemoveReaction') AND reaction_value IS NULL
            AND reaction_did IS NULL AND reaction_created_at IS NULL)
        );
      END IF;
    END $$;

    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'torah_appview.chat_event'::regclass AND conname = 'chat_event_kind_check'
          AND pg_get_constraintdef(oid) LIKE '%logAcceptConvo%'
      ) THEN
        ALTER TABLE torah_appview.chat_event DROP CONSTRAINT IF EXISTS chat_event_kind_check;
        ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_kind_check CHECK (kind IN (
          'logBeginConvo', 'logCreateMessage', 'logReadConvo', 'logMuteConvo',
          'logUnmuteConvo', 'logLeaveConvo', 'logDeleteMessage', 'logAddReaction',
          'logRemoveReaction', 'logAcceptConvo'
        ));
      END IF;
    END $$;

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
  | 'logAcceptConvo'
  | 'logCreateMessage'
  | 'logReadConvo'
  | 'logMuteConvo'
  | 'logUnmuteConvo'
  | 'logLeaveConvo'
  | 'logDeleteMessage'
  | 'logAddReaction'
  | 'logRemoveReaction'

type ChatReactionRow = {
  message_id: string
  did: string
  value: string
  created_at: Date
}

type ChatReactionView = {
  value: string
  sender: { did: string }
  createdAt: string
}

async function appendChatEvent(
  transaction: ChatQuery,
  rev: string,
  convoId: string,
  kind: ChatEventKind,
  messageId?: string,
  recipients?: string[],
  reaction?: ChatReactionRow,
): Promise<void> {
  await transaction.query(
    `INSERT INTO torah_appview.chat_event (rev, convo_id, kind, message_id, reaction_value, reaction_did, reaction_created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      rev,
      convoId,
      kind,
      messageId ?? null,
      reaction?.value ?? null,
      reaction?.did ?? null,
      reaction?.created_at ?? null,
    ],
  )
  await transaction.query(
    `INSERT INTO torah_appview.chat_event_recipient (did, rev)
     SELECT did, $1 FROM (
       SELECT did FROM torah_appview.chat_member
       WHERE convo_id = $2 AND $3::text[] IS NULL
       UNION SELECT UNNEST($3::text[])
     ) AS recipients
     WHERE NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account account WHERE account.did = recipients.did)`,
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

type PresentedMessage = (
  | $Typed<ChatBskyConvoDefs.MessageView>
  | $Typed<ChatBskyConvoDefs.DeletedMessageView>
) & { [CHAT_RAW_EMBED]?: unknown }

type ChatMessageRow = {
  id: string
  rev: string
  sender_did: string
  text: string
  facets: unknown
  embed: unknown
  sent_at: Date
  deleted?: boolean
  reactions?: ChatReactionView[]
  reply_to_message_id?: string | null
  reply_view?: PresentedMessage
}

function reactionView(reaction: ChatReactionRow): ChatReactionView {
  return {
    value: reaction.value,
    sender: { did: reaction.did },
    createdAt: reaction.created_at.toISOString(),
  }
}

async function hydrateReactions(
  pool: ChatQuery,
  messages: ChatMessageRow[],
): Promise<void> {
  const ids = [
    ...new Set(
      messages
        .filter((message) => message.id && !message.deleted)
        .map((message) => message.id),
    ),
  ]
  if (ids.length === 0) return
  const result = await pool.query<ChatReactionRow>(
    'SELECT message_id, did, value, created_at FROM torah_appview.chat_reaction WHERE message_id = ANY($1::text[]) ORDER BY created_at ASC, rev ASC',
    [ids],
  )
  const reactions = new Map<string, ChatReactionView[]>()
  for (const row of result.rows) {
    const list = reactions.get(row.message_id) ?? []
    list.push(reactionView(row))
    reactions.set(row.message_id, list)
  }
  for (const message of messages)
    if (!message.deleted) message.reactions = reactions.get(message.id) ?? []
}

/** Hydrate one reply level using current caller visibility, never a copied body. */
async function hydrateMessageViews(
  pool: ChatQuery,
  callerDid: string,
  messages: ChatMessageRow[],
): Promise<void> {
  const parents = [
    ...new Set(
      messages
        .filter(
          (message) =>
            message.id && !message.deleted && message.reply_to_message_id,
        )
        .map((message) => message.id),
    ),
  ]
  const targets =
    parents.length === 0
      ? []
      : (
          await pool.query<ChatMessageRow & { parent_id: string }>(
            `SELECT parent.id AS parent_id, target.id, COALESCE(hidden.rev, target.rev) AS rev,
            target.sender_did, target.text, target.facets, target.embed, target.sent_at,
            (target.deleted OR hidden.message_id IS NOT NULL) AS deleted
     FROM torah_appview.chat_message parent
     JOIN torah_appview.chat_message target ON target.id = parent.reply_to_message_id AND target.convo_id = parent.convo_id
     LEFT JOIN torah_appview.chat_message_hidden hidden ON hidden.message_id = target.id AND hidden.did = $2
     WHERE parent.id = ANY($1::text[])
       AND EXISTS (SELECT 1 FROM torah_appview.chat_member member WHERE member.convo_id = parent.convo_id AND member.did = $2)
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $2)`,
            [parents, callerDid],
          )
        ).rows
  await hydrateReactions(pool, [...messages, ...targets])
  const byParent = new Map(
    targets.map((target) => [target.parent_id, messageView(target)]),
  )
  for (const message of messages) message.reply_view = byParent.get(message.id)
}

function messageView(message: ChatMessageRow): PresentedMessage {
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
        facets: (message.facets ||
          undefined) as ChatBskyConvoDefs.MessageView['facets'],
        [CHAT_RAW_EMBED]: message.embed || undefined,
        replyTo: message.reply_view,
        reactions: message.reactions,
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
      'SELECT rev FROM torah_appview.chat_event_recipient WHERE did = $1 AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1) ORDER BY rev DESC LIMIT 1',
      [callerDid],
    )
    return { cursor: latest.rows[0]?.rev ?? EMPTY_CHAT_CURSOR, logs: [] }
  }
  if (!isValidTid(cursor)) throw new ChatInputError('Invalid log cursor')
  const result = await pool.query<
    ChatMessageRow & {
      log_rev: string
      convo_id: string
      kind: ChatEventKind
      reaction_value: string | null
      reaction_did: string | null
      reaction_created_at: Date | null
    }
  >(
    `SELECT event.rev AS log_rev, event.convo_id, event.kind,
            message.id, COALESCE(hidden.rev, message.rev) AS rev, message.sender_did, message.text,
            message.facets, message.embed, message.reply_to_message_id, message.sent_at,
            (message.deleted OR hidden.message_id IS NOT NULL) AS deleted,
            event.reaction_value, event.reaction_did, event.reaction_created_at
     FROM torah_appview.chat_event_recipient AS recipient
     JOIN torah_appview.chat_event AS event ON event.rev = recipient.rev
     LEFT JOIN torah_appview.chat_message AS message ON message.id = event.message_id
     LEFT JOIN torah_appview.chat_message_hidden AS hidden ON hidden.message_id = message.id AND hidden.did = $1
     WHERE recipient.did = $1 AND recipient.rev > $2::text COLLATE "C"
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1)
       AND (event.kind = 'logLeaveConvo' OR EXISTS (
         SELECT 1 FROM torah_appview.chat_member AS member
         WHERE member.convo_id = event.convo_id AND member.did = $1
       ))
     ORDER BY recipient.rev ASC LIMIT $3`,
    [callerDid, cursor, LOG_PAGE_SIZE],
  )
  await hydrateMessageViews(pool, callerDid, result.rows)
  const logs = result.rows.map((row) => ({
    $type: `chat.bsky.convo.defs#${row.kind}`,
    rev: row.log_rev,
    convoId: row.convo_id,
    ...(row.id ? { message: messageView(row) } : {}),
    ...(row.reaction_value && row.reaction_did && row.reaction_created_at
      ? {
          reaction: reactionView({
            message_id: row.id,
            value: row.reaction_value,
            did: row.reaction_did,
            created_at: row.reaction_created_at,
          }),
        }
      : {}),
  }))
  return { cursor: logs.at(-1)?.rev ?? cursor, logs }
}

class ChatPresentationUnavailableError extends Error {}

class ChatInputError extends Error {
  name = 'ChatInputError'
}

class ChatOperationError extends ChatInputError {
  name = 'ChatOperationError'
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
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
  if (res.destroyed) return res
  if (error instanceof ChatPresentationUnavailableError)
    return res.status(503).json({
      error: 'ServiceUnavailable',
      message: 'Shared post presentation is unavailable',
    })
  if (error instanceof ChatInputError) {
    return res.status(400).json({
      error:
        error instanceof ChatOperationError ? error.code : 'InvalidRequest',
      message: error.message,
    })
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

function presentationSignal(res: Response): AbortSignal {
  const closed = new AbortController()
  const cleanup = () => {
    res.off('close', onClose)
    res.off('finish', cleanup)
  }
  const onClose = () => {
    if (!res.writableFinished) closed.abort()
    cleanup()
  }
  res.once('close', onClose)
  res.once('finish', cleanup)
  return closed.signal
}

function getPresentation(res: Response): ChatPresentation | undefined {
  return res.locals.torahChatPresentation
}

async function presentChatBody<T>(res: Response, body: T): Promise<T> {
  const presentation = getPresentation(res)
  return presentation ? presentation.present(body) : body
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
    'SELECT 1 FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2 AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $2)',
    [convoId, callerDid],
  )
  if (res.rows.length === 0) {
    throw new ChatForbiddenError()
  }
}

async function getMemberProfile(pool: any, did: string) {
  const res = await pool.query(
    'SELECT did, handle, "takedownRef", "upstreamStatus", EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1) AS chat_deleted FROM torah_appview.actor WHERE did = $1',
    [did],
  )
  const row = res.rows[0]
  return {
    did,
    handle: (!row?.chat_deleted && row?.handle) || 'handle.invalid',
    displayName: (!row?.chat_deleted && row?.handle) || did,
    avatar: undefined,
    chatDisabled:
      !row ||
      row.chat_deleted ||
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
    'SELECT did, last_read_message_id, muted, status FROM torah_appview.chat_member WHERE convo_id = $1 AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $2)',
    [convoId, callerDid],
  )
  const callerMember = membersRes.rows.find((m: any) => m.did === callerDid)
  if (!callerMember) return null

  const memberProfiles = await Promise.all(
    membersRes.rows.map((m: any) => getMemberProfile(pool, m.did)),
  )

  const lastMsgRes = await pool.query(
    'SELECT id, rev, sender_did, text, facets, embed, reply_to_message_id, sent_at FROM torah_appview.chat_message AS message WHERE convo_id = $1 AND deleted = false AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $2) ORDER BY sent_at DESC, id DESC LIMIT 1',
    [convoId, callerDid],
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
          'SELECT COUNT(*) as cnt FROM torah_appview.chat_message AS message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $2) AND (sent_at, id) > ($3, $4)',
          [convoId, callerDid, readAt, callerMember.last_read_message_id],
        )
        unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
      } else {
        const countRes = await pool.query(
          'SELECT COUNT(*) as cnt FROM torah_appview.chat_message AS message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $2)',
          [convoId, callerDid],
        )
        unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
      }
    } else {
      const countRes = await pool.query(
        'SELECT COUNT(*) as cnt FROM torah_appview.chat_message AS message WHERE convo_id = $1 AND sender_did != $2 AND deleted = false AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $2)',
        [convoId, callerDid],
      )
      unreadCount = parseInt(countRes.rows[0]?.cnt || '0', 10)
    }
  }

  if (lastMsg) await hydrateMessageViews(pool, callerDid, [lastMsg])
  const lastMessageView = lastMsg ? messageView(lastMsg) : undefined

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
    status: callerMember.status,
    unreadCount,
    kind,
  }
}

export type UnreadCounts = {
  unreadAcceptedConvos: number
  unreadRequestConvos: number
}

/** Count each actor's unread accepted and request conversations independently. */
export async function getUnreadCounts(
  pool: ChatQuery,
  callerDid: string,
  includeGroupChats = true,
): Promise<UnreadCounts> {
  const result = await pool.query<UnreadCounts>(
    `WITH unread AS NOT MATERIALIZED (
       SELECT mine.convo_id, mine.status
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
         AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1)
         AND mine.muted = FALSE
         AND EXISTS (
           SELECT 1
           FROM torah_appview.chat_message AS message
           WHERE message.convo_id = mine.convo_id
             AND message.sender_did <> $1
             AND message.deleted = FALSE
             AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $1)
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
                 AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account account WHERE account.did = other.did)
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
     )
     SELECT
       (SELECT COUNT(*)::int FROM (SELECT 1 FROM unread WHERE status = 'accepted' LIMIT 100) accepted) AS "unreadAcceptedConvos",
       (SELECT COUNT(*)::int FROM (SELECT 1 FROM unread WHERE status = 'request' LIMIT 100) requests) AS "unreadRequestConvos"`,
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
  recipientStatus: 'request' | 'accepted' | null
}

/** Resolve direct-chat permissions without creating a conversation. */
export async function getDirectChatPolicy(
  pool: ChatQuery,
  callerDid: string,
  recipientDid: string,
): Promise<DirectChatPolicy> {
  if (callerDid === recipientDid) return { canChat: false }
  const result = await pool.query<DirectChatPolicyRow>(
    `WITH direct AS (
       SELECT convo.id, other.status AS recipient_status
       FROM torah_appview.chat_convo convo
       JOIN torah_appview.chat_member mine ON mine.convo_id = convo.id AND mine.did = $1
       JOIN torah_appview.chat_member other ON other.convo_id = convo.id AND other.did = $2
       WHERE (SELECT COUNT(*) FROM torah_appview.chat_member WHERE convo_id = convo.id) = 2
       ORDER BY convo.created_at, convo.id LIMIT 1
     ) SELECT
       EXISTS (
         SELECT 1 FROM torah_appview.actor
         WHERE did = $1 AND "takedownRef" IS NULL
           AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')
           AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1)
       ) AS "callerActive",
       EXISTS (
         SELECT 1 FROM torah_appview.actor
         WHERE did = $2 AND "takedownRef" IS NULL
           AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')
           AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $2)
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
       (SELECT id FROM direct) AS "convoId",
       (SELECT recipient_status FROM direct) AS "recipientStatus"`,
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
  // @NOTE Opening an empty pair is not the recipient's consent. Only their
  // accepted membership makes an ongoing chat independent of incoming settings.
  if (convoId && row.recipientStatus === 'accepted')
    return { canChat: true, convoId }
  if (row.declarationTakedown) return { canChat: false, convoId }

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
      return { canChat: false, convoId }
    }
  }
  return {
    convoId,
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
       INSERT INTO torah_appview.chat_member (convo_id, did, status)
       SELECT saved_convo.id, member.did, 'request'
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

type ConvoStatus = 'accepted' | 'request'

/** Retain the accepted-only helper used by existing callers. */
export async function getAcceptedConvoIds(
  pool: ChatQuery,
  callerDid: string,
  limit: number,
  kind?: 'direct' | 'group',
): Promise<string[]> {
  const page = await getConvoPage(
    pool,
    callerDid,
    limit,
    kind,
    undefined,
    undefined,
    undefined,
    'accepted',
  )
  return page.ids
}

async function getConvoPage(
  pool: ChatQuery,
  callerDid: string,
  limit: number,
  kind?: 'direct' | 'group',
  cursor?: unknown,
  readState?: 'unread',
  lockStatus?: 'unlocked',
  status?: ConvoStatus,
  includeEmptyRequests = false,
) {
  const legacyScope = [
    includeEmptyRequests ? 'export-convos' : 'convos',
    callerDid,
    kind ?? 'all',
    readState ?? 'all',
    lockStatus ?? 'all',
  ]
  const scope = JSON.stringify([...legacyScope, status ?? 'all'])
  let position: PagePosition | null
  try {
    position = decodePageCursor(cursor, scope)
  } catch (error) {
    // Earlier runtimes only returned accepted memberships. Their cursor can
    // continue the accepted/all view, but never a new request-only view.
    if (status === 'request') throw error
    position = decodePageCursor(cursor, JSON.stringify(legacyScope))
  }
  if (position?.beforeRev !== undefined)
    throw new ChatInputError('Invalid page cursor')
  const result = await pool.query<{ id: string; cursor_at: string }>(
    `SELECT c.id, to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     FROM torah_appview.chat_convo c
     JOIN torah_appview.chat_member m ON m.convo_id = c.id
     LEFT JOIN torah_appview.chat_message AS last_read
       ON last_read.id = m.last_read_message_id AND last_read.convo_id = c.id
     WHERE m.did = $1
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1)
       AND ($7::text IS NULL OR m.status = $7)
       AND ($8::boolean OR m.status = 'accepted' OR EXISTS (
         SELECT 1 FROM torah_appview.chat_message incoming
         WHERE incoming.convo_id = c.id AND incoming.sender_did <> $1 AND incoming.deleted = FALSE
           AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = incoming.id AND hidden.did = $1)
       ))
       AND ($4::timestamptz IS NULL OR (c.updated_at, c.id) < ($4::timestamptz, $5::text))
       AND (NOT $6::boolean OR EXISTS (
         SELECT 1 FROM torah_appview.chat_message AS message
         WHERE message.convo_id = c.id AND message.sender_did <> $1
           AND message.deleted = FALSE
             AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $1)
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
      status ?? null,
      includeEmptyRequests,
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
    `SELECT id, rev, sender_did, text, facets, embed, reply_to_message_id, sent_at,
            to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
     FROM torah_appview.chat_message AS message
     WHERE convo_id = $1 AND deleted = FALSE
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $5)
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $5)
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
  await hydrateMessageViews(pool, callerDid, page)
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

function decodeMemberCursor(value: unknown, scope: string): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new ChatInputError('Invalid member cursor')
  }
  try {
    const buffer = Buffer.from(value, 'base64url')
    if (buffer.toString('base64url') !== value) throw new Error()
    const position = JSON.parse(buffer.toString())
    if (
      position?.v !== 1 ||
      position.scope !== scope ||
      !isValidDid(position.did)
    )
      throw new Error()
    return position.did
  } catch {
    throw new ChatInputError('Invalid member cursor')
  }
}

async function getMemberPage(
  pool: ChatQuery,
  callerDid: string,
  convoId: string,
  limit: number,
  cursor?: unknown,
) {
  await assertMembership(pool, convoId, callerDid)
  const scope = JSON.stringify(['members', callerDid, convoId])
  const after = decodeMemberCursor(cursor, scope)
  const result = await pool.query<{
    did: string
    handle: string | null
    actor_exists: boolean
    chat_deleted: boolean
    takedownRef: string | null
    upstreamStatus: string | null
  }>(
    `SELECT member.did, actor.handle, actor.did IS NOT NULL AS actor_exists, actor."takedownRef", actor."upstreamStatus",
            EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account account WHERE account.did = member.did) AS chat_deleted
     FROM torah_appview.chat_member member LEFT JOIN torah_appview.actor actor ON actor.did = member.did
     WHERE member.convo_id = $1 AND ($3::text IS NULL OR member.did COLLATE "C" > $3::text COLLATE "C")
       AND EXISTS (SELECT 1 FROM torah_appview.chat_member mine WHERE mine.convo_id = $1 AND mine.did = $2)
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $2)
     ORDER BY member.did COLLATE "C" LIMIT $4`,
    [convoId, callerDid, after ?? null, limit + 1],
  )
  const page = result.rows.slice(0, limit)
  const last = page.at(-1)
  return {
    members: page.map((row) => ({
      did: row.did,
      handle: (!row.chat_deleted && row.handle) || 'handle.invalid',
      displayName: (!row.chat_deleted && row.handle) || row.did,
      chatDisabled:
        !row.actor_exists ||
        row.chat_deleted ||
        Boolean(row.takedownRef) ||
        (row.upstreamStatus !== null && row.upstreamStatus !== 'active'),
    })),
    cursor:
      result.rows.length > limit && last
        ? Buffer.from(JSON.stringify({ v: 1, scope, did: last.did })).toString(
            'base64url',
          )
        : undefined,
  }
}

async function getActorMessage(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
  messageId: string,
) {
  await assertMembership(transaction, convoId, callerDid)
  const result = await transaction.query<
    ChatMessageRow & { hidden_rev: string | null }
  >(
    `SELECT message.*, hidden.rev AS hidden_rev FROM torah_appview.chat_message message
     LEFT JOIN torah_appview.chat_message_hidden hidden ON hidden.message_id = message.id AND hidden.did = $3
     WHERE message.id = $1 AND message.convo_id = $2`,
    [messageId, convoId, callerDid],
  )
  if (!result.rows[0])
    throw new ChatInputError('messageId does not belong to this conversation')
  return result.rows[0]
}

async function deleteMessageForActor(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
  messageId: string,
) {
  const message = await getActorMessage(
    transaction,
    callerDid,
    convoId,
    messageId,
  )
  const rev = message.hidden_rev ?? (await nextChatRevision(transaction))
  if (!message.hidden_rev) {
    await transaction.query(
      'INSERT INTO torah_appview.chat_message_hidden (message_id, did, rev) VALUES ($1, $2, $3)',
      [messageId, callerDid, rev],
    )
    await updateConvoRevision(transaction, convoId, rev)
    await appendChatEvent(
      transaction,
      rev,
      convoId,
      'logDeleteMessage',
      messageId,
      [callerDid],
    )
  }
  return messageView({ ...message, deleted: true, rev })
}

async function updateAllRead(
  transaction: ChatQuery,
  callerDid: string,
  status?: ConvoStatus,
): Promise<number> {
  await assertChatAccountEnabled(transaction, callerDid)
  const unread = await transaction.query<{
    convo_id: string
    message_id: string
  }>(
    `SELECT mine.convo_id, latest.id AS message_id
     FROM torah_appview.chat_member mine
     CROSS JOIN LATERAL (
       SELECT message.id, message.sent_at FROM torah_appview.chat_message message
       WHERE message.convo_id = mine.convo_id AND message.deleted = FALSE
         AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $1)
       ORDER BY message.sent_at DESC, message.id DESC LIMIT 1
     ) latest
     LEFT JOIN torah_appview.chat_message previous ON previous.id = mine.last_read_message_id AND previous.convo_id = mine.convo_id
     WHERE mine.did = $1 AND ($2::text IS NULL OR mine.status = $2)
       AND (previous.id IS NULL OR (previous.sent_at, previous.id) < (latest.sent_at, latest.id))
     ORDER BY mine.convo_id COLLATE "C"`,
    [callerDid, status ?? null],
  )
  for (const row of unread.rows) {
    await transaction.query(
      'UPDATE torah_appview.chat_member SET last_read_message_id = $1 WHERE convo_id = $2 AND did = $3',
      [row.message_id, row.convo_id, callerDid],
    )
    const rev = await nextChatRevision(transaction)
    await updateConvoRevision(transaction, row.convo_id, rev)
    await appendChatEvent(
      transaction,
      rev,
      row.convo_id,
      'logReadConvo',
      row.message_id,
      [callerDid],
    )
  }
  return unread.rows.length
}

async function acceptConvo(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
): Promise<string | undefined> {
  await assertMembership(transaction, convoId, callerDid)
  const changed = await transaction.query(
    "UPDATE torah_appview.chat_member SET status = 'accepted' WHERE convo_id = $1 AND did = $2 AND status = 'request' RETURNING convo_id",
    [convoId, callerDid],
  )
  if (!changed.rows.length) return
  const rev = await nextChatRevision(transaction)
  await updateConvoRevision(transaction, convoId, rev)
  await appendChatEvent(
    transaction,
    rev,
    convoId,
    'logAcceptConvo',
    undefined,
    [callerDid],
  )
  return rev
}

const reactionEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v')
const reactionSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })

function requireReaction(value: unknown): string {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value) > 64 ||
    [...reactionSegmenter.segment(value)].length !== 1 ||
    !reactionEmoji.test(value)
  ) {
    throw new ChatOperationError(
      'ReactionInvalidValue',
      'A single emoji is required',
    )
  }
  return value
}

async function changeReaction(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
  messageId: string,
  value: string,
  add: boolean,
) {
  const message = await getActorMessage(
    transaction,
    callerDid,
    convoId,
    messageId,
  )
  if (message.deleted || message.hidden_rev)
    throw new ChatOperationError(
      'ReactionMessageDeleted',
      'The message is deleted',
    )
  if (add) await assertCanSend(transaction, convoId, callerDid)
  const existing = await transaction.query<ChatReactionRow>(
    'SELECT message_id, did, value, created_at FROM torah_appview.chat_reaction WHERE message_id = $1 AND did = $2 AND value = $3',
    [messageId, callerDid, value],
  )
  if (Boolean(existing.rows.length) !== add) {
    if (add) {
      const count = await transaction.query<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM torah_appview.chat_reaction WHERE message_id = $1 AND did = $2',
        [messageId, callerDid],
      )
      if (count.rows[0].count >= 5)
        throw new ChatOperationError(
          'ReactionLimitReached',
          'Maximum reactions reached',
        )
    }
    const rev = await nextChatRevision(transaction)
    const reaction = existing.rows[0] ?? {
      message_id: messageId,
      did: callerDid,
      value,
      created_at: new Date(),
    }
    if (add) {
      await transaction.query(
        'INSERT INTO torah_appview.chat_reaction (message_id, did, value, created_at, rev) VALUES ($1, $2, $3, $4, $5)',
        [messageId, callerDid, value, reaction.created_at, rev],
      )
    } else {
      await transaction.query(
        'DELETE FROM torah_appview.chat_reaction WHERE message_id = $1 AND did = $2 AND value = $3',
        [messageId, callerDid, value],
      )
    }
    const visible = await transaction.query<{ did: string }>(
      `SELECT did FROM torah_appview.chat_member member WHERE member.convo_id = $1
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = $2 AND hidden.did = member.did)`,
      [convoId, messageId],
    )
    await updateConvoRevision(transaction, convoId, rev)
    await appendChatEvent(
      transaction,
      rev,
      convoId,
      add ? 'logAddReaction' : 'logRemoveReaction',
      messageId,
      visible.rows.map((row) => row.did),
      reaction,
    )
  }
  // @NOTE Keep the original message revision/order for legacy history cursors.
  await hydrateMessageViews(transaction, callerDid, [message])
  return messageView(message)
}

async function assertChatAccountEnabled(pool: ChatQuery, did: string) {
  const deleted = await pool.query(
    'SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1',
    [did],
  )
  if (deleted.rows.length) {
    throw new ChatForbiddenError('This chat account has been deleted')
  }
}

type ChatPreference = { include: 'all' | 'follows'; push: boolean }
type ChatPreferences = { chat: ChatPreference; chatRequest: ChatPreference }

function preferenceInput(value: unknown): ChatPreference | undefined {
  if (value === undefined) return
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('include' in value) ||
    (value.include !== 'all' && value.include !== 'follows') ||
    !('push' in value) ||
    typeof value.push !== 'boolean'
  ) {
    throw new ChatInputError(
      'Preferences require include (all or follows) and push (boolean)',
    )
  }
  return { include: value.include, push: value.push }
}

async function getChatPreferences(
  pool: ChatQuery,
  did: string,
): Promise<ChatPreferences> {
  const result = await pool.query<{
    chat_include: ChatPreference['include']
    chat_push: boolean
    request_include: ChatPreference['include']
    request_push: boolean
  }>(
    'SELECT chat_include, chat_push, request_include, request_push FROM torah_appview.chat_notification_preferences WHERE did = $1',
    [did],
  )
  const row = result.rows[0]
  return {
    chat: { include: row?.chat_include ?? 'all', push: row?.chat_push ?? true },
    chatRequest: {
      include: row?.request_include ?? 'all',
      push: row?.request_push ?? true,
    },
  }
}

async function putChatPreferences(
  transaction: ChatQuery,
  did: string,
  chat?: ChatPreference,
  chatRequest?: ChatPreference,
): Promise<ChatPreferences> {
  await assertChatAccountEnabled(transaction, did)
  if (chat || chatRequest) {
    await transaction.query(
      `INSERT INTO torah_appview.chat_notification_preferences AS preferences
       (did, chat_include, chat_push, request_include, request_push)
       VALUES ($1, COALESCE($2, 'all'), COALESCE($3, TRUE), COALESCE($4, 'all'), COALESCE($5, TRUE))
       ON CONFLICT (did) DO UPDATE SET
         chat_include = COALESCE($2, preferences.chat_include),
         chat_push = COALESCE($3, preferences.chat_push),
         request_include = COALESCE($4, preferences.request_include),
         request_push = COALESCE($5, preferences.request_push)`,
      [
        did,
        chat?.include ?? null,
        chat?.push ?? null,
        chatRequest?.include ?? null,
        chatRequest?.push ?? null,
      ],
    )
  }
  return getChatPreferences(transaction, did)
}

async function deleteChatAccount(transaction: ChatQuery, did: string) {
  const existing = await transaction.query(
    'SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1',
    [did],
  )
  if (existing.rows.length) return
  const accountRev = await nextChatRevision(transaction)
  await transaction.query(
    'INSERT INTO torah_appview.chat_deleted_account (did, rev) VALUES ($1, $2)',
    [did, accountRev],
  )

  for (;;) {
    const messages = await transaction.query<{ id: string; convo_id: string }>(
      `SELECT id, convo_id FROM torah_appview.chat_message WHERE sender_did = $1
       AND (deleted = FALSE OR text <> '' OR facets IS NOT NULL OR embed IS NOT NULL)
       ORDER BY id COLLATE "C" LIMIT 100`,
      [did],
    )
    if (!messages.rows.length) break
    for (const message of messages.rows) {
      const rev = await nextChatRevision(transaction)
      await transaction.query(
        "UPDATE torah_appview.chat_message SET deleted = TRUE, text = '', facets = NULL, embed = NULL, reply_to_message_id = NULL, rev = $2 WHERE id = $1",
        [message.id, rev],
      )
      await transaction.query(
        'DELETE FROM torah_appview.chat_reaction WHERE message_id = $1',
        [message.id],
      )
      await updateConvoRevision(transaction, message.convo_id, rev)
      await appendChatEvent(
        transaction,
        rev,
        message.convo_id,
        'logDeleteMessage',
        message.id,
      )
    }
  }

  for (;;) {
    const reactions = await transaction.query<
      ChatReactionRow & { convo_id: string; deleted: boolean }
    >(
      `SELECT reaction.*, message.convo_id, message.deleted FROM torah_appview.chat_reaction reaction
       JOIN torah_appview.chat_message message ON message.id = reaction.message_id
       WHERE reaction.did = $1 ORDER BY reaction.message_id COLLATE "C", reaction.value COLLATE "C" LIMIT 100`,
      [did],
    )
    if (!reactions.rows.length) break
    for (const reaction of reactions.rows) {
      await transaction.query(
        'DELETE FROM torah_appview.chat_reaction WHERE message_id = $1 AND did = $2 AND value = $3',
        [reaction.message_id, did, reaction.value],
      )
      if (reaction.deleted) continue
      const rev = await nextChatRevision(transaction)
      const visible = await transaction.query<{ did: string }>(
        `SELECT did FROM torah_appview.chat_member member WHERE member.convo_id = $1
         AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = $2 AND hidden.did = member.did)`,
        [reaction.convo_id, reaction.message_id],
      )
      await updateConvoRevision(transaction, reaction.convo_id, rev)
      await appendChatEvent(
        transaction,
        rev,
        reaction.convo_id,
        'logRemoveReaction',
        reaction.message_id,
        visible.rows.map((member) => member.did),
        reaction,
      )
    }
  }

  // Direct-conversation member references remain immutable for the peer. The
  // disabled account cannot read them or receive new deliveries.
  await transaction.query(
    'DELETE FROM torah_appview.chat_event_recipient WHERE did = $1',
    [did],
  )
  await transaction.query(
    'DELETE FROM torah_appview.chat_notification_preferences WHERE did = $1',
    [did],
  )
  await transaction.query(
    'DELETE FROM torah_appview.chat_message_hidden WHERE did = $1',
    [did],
  )
  await transaction.query(
    'UPDATE torah_appview.chat_member SET last_read_message_id = NULL, muted = FALSE WHERE did = $1',
    [did],
  )
}

async function exportChatAccount(
  pool: Database['pool'],
  did: string,
  response: Response,
  presentation?: ChatPresentation,
) {
  const closed = new AbortController()
  const onClose = () => {
    if (!response.writableFinished) closed.abort()
  }
  response.on('close', onClose)
  const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(120_000)])
  let transaction: PoolClient | undefined
  let clientError: Error | undefined
  const onClientError = (error: Error) => {
    clientError = error
    closed.abort(error)
  }
  let inTransaction = false
  let records = 0
  const write = async (record: unknown) => {
    signal.throwIfAborted()
    if (!response.write(JSON.stringify(record) + '\n')) {
      await once(response, 'drain', { signal })
    }
    records++
  }
  try {
    transaction = await pool.connect()
    // A queued acquisition may finish after the response has already closed.
    transaction.on('error', onClientError)
    if (response.closed || response.destroyed) closed.abort()
    signal.throwIfAborted()
    // A read snapshot keeps pages consistent without taking the chat write-head
    // lock. Every query is bounded, and response backpressure bounds buffering.
    await transaction.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    inTransaction = true
    await transaction.query(
      "SET LOCAL statement_timeout = '15s'; SET LOCAL idle_in_transaction_session_timeout = '30s'",
    )
    await assertChatAccountEnabled(transaction, did)
    response.setHeader('Content-Type', 'application/jsonl; charset=utf-8')
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="chat.jsonl"',
    )
    response.setHeader('Cache-Control', 'no-store')
    await write({
      type: 'metadata',
      version: 1,
      did,
      exportedAt: new Date().toISOString(),
    })
    await write({
      type: 'preferences',
      preferences: await getChatPreferences(transaction, did),
    })
    let cursor: string | undefined
    do {
      signal.throwIfAborted()
      const page = await getConvoPage(
        transaction,
        did,
        100,
        undefined,
        cursor,
        undefined,
        undefined,
        undefined,
        true,
      )
      for (const convoId of page.ids) {
        signal.throwIfAborted()
        const convo = await buildConvoView(transaction, convoId, did)
        if (!convo) continue
        await presentation?.present(convo, signal)
        await write({ type: 'conversation', convo })
        let messageCursor: string | undefined
        do {
          signal.throwIfAborted()
          const messages = await getMessagePage(
            transaction,
            did,
            convoId,
            100,
            messageCursor,
          )
          await presentation?.present(messages, signal)
          for (const message of messages.messages)
            await write({ type: 'message', convoId, message })
          messageCursor = messages.cursor
        } while (messageCursor)
      }
      cursor = page.cursor
    } while (cursor)
    await transaction.query('COMMIT')
    inTransaction = false
    await write({ type: 'complete', records })
    response.end()
  } finally {
    if (transaction) {
      if (inTransaction && !clientError) {
        await transaction.query('ROLLBACK').catch((error: Error) => {
          clientError = error
        })
      }
      transaction.off('error', onClientError)
      transaction.release(clientError)
    }
    response.off('close', onClose)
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
       AND ("upstreamStatus" IS NULL OR "upstreamStatus" = 'active')
       AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_deleted_account WHERE did = $1)`,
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

type ChatMessageInput = ChatBskyConvoDefs.MessageInput

function validateMessageBody(nsid: string, body: unknown): void {
  try {
    lexicons.assertValidXrpcInput(nsid, body)
  } catch {
    throw new ChatInputError('Invalid message input')
  }
  const input = body as {
    message?: ChatMessageInput
    items?: { message: ChatMessageInput }[]
  }
  const messages = input.items?.map((item) => item.message) ?? [input.message!]
  for (const message of messages) {
    if (message.embed === undefined) continue
    if (!AppBskyEmbedRecord.isMain(message.embed))
      throw new ChatOperationError(
        'UnsupportedEmbed',
        'Only shared post embeds are supported',
      )
    const uri = new AtUri((message.embed as AppBskyEmbedRecord.Main).record.uri)
    if (uri.collection !== 'app.bsky.feed.post' || !uri.rkey)
      throw new ChatOperationError(
        'UnsupportedEmbed',
        'Only shared post embeds are supported',
      )
  }
}

/** Resolve any needed post views before the mutation head is acquired. */
async function prepareMessagePresentation(
  pool: ChatQuery,
  callerDid: string,
  items: { convoId: string; message: ChatMessageInput }[],
  presentation?: ChatPresentation,
): Promise<ChatPresentation | undefined> {
  const embeds: unknown[] = items
    .map((item) => item.message.embed)
    .filter((embed) => embed !== undefined)
  if (!presentation) {
    if (embeds.length) throw new ChatPresentationUnavailableError()
    return
  }
  const replies = items.filter((item) => item.message.replyTo !== undefined)
  if (replies.length) {
    const targets = await pool.query<{
      id: string
      convo_id: string
      embed: unknown
    }>(
      `SELECT target.id, target.convo_id, CASE WHEN target.deleted THEN NULL ELSE target.embed END AS embed
       FROM torah_appview.chat_message target
       JOIN UNNEST($1::text[], $2::text[]) AS requested(convo_id, message_id)
         ON requested.convo_id = target.convo_id AND requested.message_id = target.id
       WHERE EXISTS (SELECT 1 FROM torah_appview.chat_member member WHERE member.convo_id = target.convo_id AND member.did = $3)
         AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = target.id AND hidden.did = $3)`,
      [
        replies.map((item) => item.convoId),
        replies.map((item) => item.message.replyTo!.messageId),
        callerDid,
      ],
    )
    const found = new Set(
      targets.rows.map((target) =>
        JSON.stringify([target.convo_id, target.id]),
      ),
    )
    for (const item of replies)
      if (
        !found.has(
          JSON.stringify([item.convoId, item.message.replyTo!.messageId]),
        )
      ) {
        throw new ChatOperationError(
          'ReplyTargetNotFound',
          'Reply target is unavailable in this conversation',
        )
      }
    for (const target of targets.rows)
      if (target.embed !== null) embeds.push(target.embed)
  }
  // Message/reply embed references cannot change after storage except that
  // deletion clears them. Recheck membership and visibility inside the write
  // transaction; no newly visible, unprepared reference can be committed.
  await presentation.prepare(embeds)
  return presentation
}
async function saveMessage(
  transaction: ChatQuery,
  callerDid: string,
  convoId: string,
  message: ChatMessageInput,
) {
  const replyId = message.replyTo?.messageId
  if (replyId !== undefined) {
    const target = await transaction.query(
      `SELECT 1 FROM torah_appview.chat_message message
       WHERE message.id = $1 AND message.convo_id = $2
         AND NOT EXISTS (SELECT 1 FROM torah_appview.chat_message_hidden hidden WHERE hidden.message_id = message.id AND hidden.did = $3)`,
      [replyId, convoId, callerDid],
    )
    if (!target.rows.length)
      throw new ChatOperationError(
        'ReplyTargetNotFound',
        'Reply target is unavailable in this conversation',
      )
  }
  await acceptConvo(transaction, callerDid, convoId)
  const rev = await nextChatRevision(transaction)
  const id = `m_${rev}`
  const now = new Date()
  await transaction.query(
    `INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text, facets, embed, sent_at, reply_to_message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      convoId,
      callerDid,
      rev,
      message.text,
      message.facets ? JSON.stringify(message.facets) : null,
      message.embed ? JSON.stringify(message.embed) : null,
      now,
      replyId ?? null,
    ],
  )
  await updateConvoRevision(transaction, convoId, rev, now)
  await appendChatEvent(transaction, rev, convoId, 'logCreateMessage', id)
  const saved: ChatMessageRow = {
    id,
    rev,
    sender_did: callerDid,
    text: message.text,
    facets: message.facets,
    embed: message.embed,
    sent_at: now,
    reply_to_message_id: replyId,
  }
  await hydrateMessageViews(transaction, callerDid, [saved])
  return messageView(saved)
}

/** Create the chat router with mandatory verified service authentication. */
export function createChatRouter(
  db: Pick<Database, 'pool'>,
  authenticate: AuthenticateChatRequest,
  presentationFactory?: ChatPresentationFactory,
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
      if (
        req.path !== '/xrpc/chat.bsky.actor.getStatus' &&
        req.path !== '/xrpc/chat.bsky.actor.deleteAccount'
      ) {
        await assertChatAccountEnabled(db.pool, did)
      }
      res.locals.torahChatDid = did
      res.locals.torahChatPresentation = presentationFactory?.(
        req,
        did,
        presentationSignal(res),
      )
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
      } else if (err instanceof ChatForbiddenError) {
        res.status(403).json({ error: 'AccountDeleted', message: err.message })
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
      return res.json(
        await presentChatBody(res, {
          canChat: policy.canChat,
          ...(convo ? { convo } : {}),
        }),
      )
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
    async (_req: Request, res: Response) => {
      try {
        await exportChatAccount(
          db.pool,
          getCallerDid(res),
          res,
          getPresentation(res),
        )
      } catch (error) {
        if (!res.headersSent && !res.destroyed) chatError(res, error)
        else res.destroy()
      }
    },
  )

  router.post('/xrpc/chat.bsky.actor.deleteAccount', async (_req, res) => {
    try {
      await withChatTransaction(db.pool, (transaction) =>
        deleteChatAccount(transaction, getCallerDid(res)),
      )
      return res.json({})
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.get(
    '/xrpc/chat.bsky.notification.getPreferences',
    async (_req, res) => {
      try {
        return res.json({
          preferences: await getChatPreferences(db.pool, getCallerDid(res)),
        })
      } catch (error) {
        return chatError(res, error)
      }
    },
  )

  router.post(
    '/xrpc/chat.bsky.notification.putPreferences',
    async (req, res) => {
      try {
        const input: unknown = req.body ?? {}
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          throw new ChatInputError('Preferences must be an object')
        }
        const chat = preferenceInput('chat' in input ? input.chat : undefined)
        const chatRequest = preferenceInput(
          'chatRequest' in input ? input.chatRequest : undefined,
        )
        const preferences = await withChatTransaction(db.pool, (transaction) =>
          putChatPreferences(transaction, getCallerDid(res), chat, chatRequest),
        )
        return res.json({ preferences })
      } catch (error) {
        return chatError(res, error)
      }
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
      return res.json(await presentChatBody(res, { convo }))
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
        return res.json(await presentChatBody(res, { convo }))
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
      // @NOTE Group lock states remain outside the supported direct-chat model.
      if (lockStatus === 'locked' || lockStatus === 'locked-permanently') {
        return res.json({ convos: [] })
      }
      const page = await getConvoPage(
        db.pool,
        callerDid,
        limit,
        kind,
        req.query.cursor,
        readState,
        lockStatus,
        status,
      )
      const convos = await Promise.all(
        page.ids.map((id) => buildConvoView(db.pool, id, callerDid)),
      )
      return res.json(
        await presentChatBody(res, {
          convos: convos.filter(Boolean),
          cursor: page.cursor,
        }),
      )
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.get('/xrpc/chat.bsky.convo.listConvoRequests', async (req, res) => {
    try {
      const did = getCallerDid(res)
      const page = await getConvoPage(
        db.pool,
        did,
        pageLimit(req.query.limit),
        'direct',
        req.query.cursor,
        undefined,
        undefined,
        'request',
      )
      const convos = await Promise.all(
        page.ids.map((id) => buildConvoView(db.pool, id, did)),
      )
      return res.json(
        await presentChatBody(res, {
          requests: convos.filter(Boolean).map((convo) => ({
            ...convo,
            $type: 'chat.bsky.convo.defs#convoView',
          })),
          cursor: page.cursor,
        }),
      )
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.acceptConvo', async (req, res) => {
    try {
      const convoId = req.body?.convoId
      if (typeof convoId !== 'string' || !convoId)
        throw new ChatInputError('convoId is required')
      const rev = await withChatTransaction(db.pool, (transaction) =>
        acceptConvo(transaction, getCallerDid(res), convoId),
      )
      return res.json(rev ? { rev } : {})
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
        await presentChatBody(
          res,
          await getMessagePage(
            db.pool,
            callerDid,
            convoId,
            pageLimit(req.query.limit),
            req.query.cursor,
          ),
        ),
      )
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.sendMessage', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      validateMessageBody('chat.bsky.convo.sendMessage', req.body)
      const { convoId, message } = req.body || {}
      if (
        typeof convoId !== 'string' ||
        !convoId ||
        typeof message?.text !== 'string' ||
        (!message.text && !message.embed)
      ) {
        throw new ChatInputError(
          'convoId and message text or shared post are required',
        )
      }
      const presentation = await prepareMessagePresentation(
        db.pool,
        callerDid,
        [{ convoId, message }],
        getPresentation(res),
      )
      const saved = await withChatTransaction(db.pool, async (transaction) => {
        await assertCanSend(transaction, convoId, callerDid)
        return saveMessage(transaction, callerDid, convoId, message)
      })
      return res.json(presentation ? presentation.applyPrepared(saved) : saved)
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.sendMessageBatch', async (req, res) => {
    try {
      const callerDid = getCallerDid(res)
      validateMessageBody('chat.bsky.convo.sendMessageBatch', req.body)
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
            (!item.message.text && !item.message.embed),
        )
      ) {
        throw new ChatInputError(
          'Up to 100 items with convoId and message text or shared post are required',
        )
      }
      const presentation = await prepareMessagePresentation(
        db.pool,
        callerDid,
        items,
        getPresentation(res),
      )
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
      return res.json(
        presentation
          ? presentation.applyPrepared({ items: saved })
          : { items: saved },
      )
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
      return res.json(await presentChatBody(res, { convo }))
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.get('/xrpc/chat.bsky.convo.getConvoMembers', async (req, res) => {
    try {
      const convoId = req.query.convoId
      if (typeof convoId !== 'string' || !convoId)
        throw new ChatInputError('convoId is required')
      return res.json(
        await getMemberPage(
          db.pool,
          getCallerDid(res),
          convoId,
          pageLimit(req.query.limit),
          req.query.cursor,
        ),
      )
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post('/xrpc/chat.bsky.convo.updateAllRead', async (req, res) => {
    try {
      const { status } = req.body || {}
      if (status !== undefined && status !== 'accepted' && status !== 'request')
        throw new ChatInputError('Invalid conversation status')
      const updatedCount = await withChatTransaction(db.pool, (transaction) =>
        updateAllRead(transaction, getCallerDid(res), status),
      )
      return res.json({ updatedCount })
    } catch (error) {
      return chatError(res, error)
    }
  })

  router.post(
    '/xrpc/chat.bsky.convo.deleteMessageForSelf',
    async (req, res) => {
      try {
        const { convoId, messageId } = req.body || {}
        if (
          typeof convoId !== 'string' ||
          !convoId ||
          typeof messageId !== 'string' ||
          !messageId
        )
          throw new ChatInputError('convoId and messageId are required')
        return res.json(
          await withChatTransaction(db.pool, (transaction) =>
            deleteMessageForActor(
              transaction,
              getCallerDid(res),
              convoId,
              messageId,
            ),
          ),
        )
      } catch (error) {
        return chatError(res, error)
      }
    },
  )

  for (const add of [true, false]) {
    const method = add ? 'addReaction' : 'removeReaction'
    router.post(`/xrpc/chat.bsky.convo.${method}`, async (req, res) => {
      try {
        const { convoId, messageId, value } = req.body || {}
        if (
          typeof convoId !== 'string' ||
          !convoId ||
          typeof messageId !== 'string' ||
          !messageId
        )
          throw new ChatInputError('convoId and messageId are required')
        const emoji = requireReaction(value)
        const message = await withChatTransaction(db.pool, (transaction) =>
          changeReaction(
            transaction,
            getCallerDid(res),
            convoId,
            messageId,
            emoji,
            add,
          ),
        )
        return res.json(await presentChatBody(res, { message }))
      } catch (error) {
        return chatError(res, error)
      }
    })
  }

  router.get('/xrpc/chat.bsky.convo.getLog', async (req, res) => {
    try {
      const cursor = req.query.cursor
      if (cursor !== undefined && typeof cursor !== 'string') {
        throw new ChatInputError('Invalid log cursor')
      }
      return res.json(
        await presentChatBody(
          res,
          await getChatLog(db.pool, getCallerDid(res), cursor),
        ),
      )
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
        return res.json(await presentChatBody(res, { convo }))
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
