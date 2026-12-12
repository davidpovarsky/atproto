import type { BskyAppView } from '@atproto/bsky'
import { AuthRequiredError } from '@atproto/xrpc-server'
import type { AuthenticateChatRequest } from './chat.ts'

type ChatAuthVerifier = Pick<
  BskyAppView['ctx']['authVerifier'],
  'standardRead' | 'standardWriteService'
>

/** Keeps chat's account-only boundary while using the AppView's scoped verifier. */
export function createChatAuthenticator(
  verifier: ChatAuthVerifier,
): AuthenticateChatRequest {
  const read = verifier.standardRead()
  const write = verifier.standardWriteService()
  return async (req) => {
    const verify = req.method === 'GET' || req.method === 'HEAD' ? read : write
    const { credentials } = await verify({ req })
    if (credentials.serviceJwt) {
      // @NOTE Upstream normalizes labeler/service issuer fragments to a DID.
      // Chat still requires the original, verified issuer to be that account.
      let issuer: unknown
      try {
        const payload = credentials.serviceJwt.split('.')[1]
        issuer = JSON.parse(Buffer.from(payload, 'base64url').toString()).iss
      } catch {
        throw new AuthRequiredError(
          'Invalid account service token',
          'InvalidToken',
        )
      }
      if (issuer !== credentials.iss) {
        throw new AuthRequiredError(
          'Chat requires an account token',
          'InvalidToken',
        )
      }
    }
    return credentials.iss
  }
}
