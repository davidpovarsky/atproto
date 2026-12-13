import type { AddressInfo } from 'node:net'
import { Router } from 'express'
import * as bsky from '@atproto/bsky'
import * as bsync from '@atproto/bsync'
import { Secp256k1Keypair } from '@atproto/crypto'
import { type DidString, ensureValidDid } from '@atproto/syntax'
import { createChatAuthenticator } from './chat-auth.ts'
import { createChatPresentationFactory } from './chat-embeds.ts'
import { createChatRouter, initChatTables } from './chat.ts'
import { installAvatarThumbnailAlias } from './image-compat.ts'
import { createInboxRouter, initInboxTables } from './inbox.ts'
import {
  type CourierOptions,
  createPushAvailabilityRouter,
  validateCourierOptions,
} from './push.ts'
import { createReportsRouter, initReportTables } from './reports.ts'

export type TorahAppViewOptions = {
  dbUrl: string
  publicUrl: string
  repoProvider: string
  signingKeyHex: string
  adminPassword: string
  bsyncApiKey: string
  plcUrl: string
  chatDid?: string
  courier?: CourierOptions
  appviewPort?: number
  bsyncPort?: number
  dataplanePort?: number
}

/** Starts the independent AppView and owns every resource until disposal. */
export async function startTorahAppView(options: TorahAppViewOptions) {
  validateCourierOptions(options.courier)
  await using stack = new AsyncDisposableStack()
  const signingKey = await Secp256k1Keypair.import(options.signingKeyHex)
  const serverDid = signingKey.did() as DidString
  const chatDid =
    options.chatDid ??
    `did:web:${new URL(options.publicUrl).host.replaceAll(':', '%3A')}`
  ensureValidDid(chatDid)

  const db = new bsky.Database({
    url: options.dbUrl,
    schema: 'torah_appview',
    poolSize: 10,
  })
  stack.defer(() => db.close())
  await db.migrateToLatestOrThrow()
  await initChatTables(db.pool)
  await initReportTables(db.pool)
  await initInboxTables(db.pool)
  // Presentation queries use the AppView dataplane pool. Keep held chat export
  // snapshots/writers in a separate bounded pool so they cannot starve it.
  const chatDb = new bsky.Database({
    url: options.dbUrl,
    schema: 'torah_appview',
    poolSize: 4,
  })
  stack.defer(() => chatDb.close())

  const dataplane = await bsky.DataPlaneServer.create(
    db,
    options.dataplanePort ?? 2586,
    options.plcUrl,
  )
  stack.use(dataplane)
  const dataplanePort = (dataplane.server.address() as AddressInfo).port

  const bsyncConfig: bsync.ServerConfig = {
    service: {
      port: options.bsyncPort ?? 2585,
      version: 'torah-social',
      longPollTimeoutMs: 10_000,
    },
    db: {
      url: options.dbUrl,
      schema: 'torah_bsync',
      poolSize: 5,
      migrate: true,
    },
    auth: { apiKeys: new Set([options.bsyncApiKey]) },
    // @NOTE The local AppView client is wired before serving AppView requests.
    dataplane: { urls: [], rejectUnauthorized: true },
  }
  const bsyncService = await bsync.BsyncService.create(bsyncConfig)
  stack.defer(() => bsyncService.destroy())
  await bsyncService.ctx.db.migrateToLatestOrThrow()
  await bsyncService.start()
  const bsyncPort = (bsyncService.server.address() as AddressInfo).port

  const config = new bsky.ServerConfig({
    version: 'torah-social',
    port: options.appviewPort ?? 2584,
    publicUrl: options.publicUrl,
    serverDid,
    alternateAudienceDids: [chatDid],
    etcdHosts: [],
    dataplaneUrls: [`http://127.0.0.1:${dataplanePort}`],
    dataplaneHttpVersion: '1.1',
    dataplaneIgnoreBadTls: false,
    bsyncUrl: `http://127.0.0.1:${bsyncPort}`,
    bsyncApiKey: options.bsyncApiKey,
    bsyncHttpVersion: '1.1',
    bsyncIgnoreBadTls: false,
    courierUrl: options.courier?.url,
    courierApiKey: options.courier?.apiKey,
    courierHttpVersion: options.courier?.httpVersion ?? '2',
    courierIgnoreBadTls: false,
    didPlcUrl: options.plcUrl,
    modServiceDid: serverDid,
    adminPasswords: [options.adminPassword],
    labelsFromIssuerDids: [],
    searchTagsHide: new Set(),
    searchTagsHideAll: new Set(),
    bskyFeedgenDids: new Set(),
    feedGenSkeletonTimeout: 5_000,
    bigThreadUris: new Set(),
    maxThreadParents: 50,
    threadTagsHide: new Set(),
    threadTagsBumpDown: new Set(),
    visibilityTagHide: '',
    visibilityTagRankPrefix: '',
    notificationsV2MinRawLimit: 300,
    notificationsV2MaxRawItems: 3_000,
    notificationsV2MaxFetches: 3,
    notificationsV2MaxGroupItemsWithRelatedViews: 10,
    debugFieldAllowedDids: new Set(),
    draftsLimit: 500,
  })
  const appview = bsky.BskyAppView.create({ config, signingKey })
  stack.use(appview)
  // @NOTE Upstream's service constellation also reuses this real local client.
  // The separate production dataplane transport assumes HTTP/2.
  bsyncService.ctx.dataplaneClients = [appview.ctx.dataplane]

  const accountAuthenticator = createChatAuthenticator(appview.ctx.authVerifier)
  const serviceRouter = Router()
  serviceRouter.get('/xrpc/_health', (_req, res, next) => {
    if (repoSub.running) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.status(503).json({
      version: 'torah-social',
      error: 'Repository subscription unavailable',
      recoveryRequired: Boolean(repoSub.failure),
    })
  })
  serviceRouter.use(
    createPushAvailabilityRouter(
      Boolean(appview.ctx.courierClient),
      accountAuthenticator,
    ),
  )
  serviceRouter.use(createReportsRouter(chatDb, accountAuthenticator))
  serviceRouter.use(createInboxRouter(chatDb, accountAuthenticator, serverDid))
  serviceRouter.use(
    createChatRouter(
      chatDb,
      accountAuthenticator,
      createChatPresentationFactory(appview.ctx),
    ),
  )
  appview.app.use(serviceRouter)
  const routes = (appview.app as any)._router.stack
  const chatLayer = routes.pop()
  const serverIndex = routes.findIndex((layer: any) => layer.name === 'router')
  if (serverIndex !== -1) routes.splice(serverIndex, 0, chatLayer)
  else routes.unshift(chatLayer)
  installAvatarThumbnailAlias(appview.app, serviceRouter)

  const bsyncSub = new bsky.BsyncSubscription({ config, db })
  stack.defer(() => bsyncSub.destroy())
  const repoSub = new bsky.RepoSubscription({
    service: options.repoProvider,
    db,
    idResolver: dataplane.idResolver,
    durableCursor: true,
  })
  stack.use(repoSub)
  await appview.start()
  bsyncSub.start()
  await repoSub.start()

  const cleanup = stack.move()
  return {
    appview,
    bsyncService,
    dataplane,
    db,
    chatDb,
    repoSub,
    [Symbol.asyncDispose]() {
      return cleanup.disposeAsync()
    },
  }
}
