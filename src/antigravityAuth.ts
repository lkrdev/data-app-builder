import type { Looker40SDK } from '@looker/sdk'

import {
  buildDynamicStarterPrompts, CONVERSATION_LABEL_REQUEST_TAG, sanitizeConversationLabel,
  STARTER_PROMPTS_REQUEST_TAG, type StarterExploreFieldSummary,
} from './antigravityStarters'
import { resolveBuiltinWorkspaceFileContent } from './antigravitySteps'
import {
  ANTIGRAVITY_ALLOWED_MODELS,
  type AntigravityAuth,
  type AntigravityExtensionHostLike,
  type AntigravityInteractionPayload,
  type AntigravityModelOption,
  mergeInteractionSseEvent,
} from './antigravityTypes'

export function getGeminiSecretKeyTag(extensionSDK: AntigravityExtensionHostLike): string {
  return typeof extensionSDK?.createSecretKeyTag === 'function'
    ? extensionSDK.createSecretKeyTag('gemini_api_key')
    : '{{data_app_builder_data_app_builder_gemini_api_key}}'
}

export function getGeminiUserAttributeName(extensionSDK: AntigravityExtensionHostLike): string {
  return getGeminiSecretKeyTag(extensionSDK).replace(/^\{\{|\}\}$/g, '')
}

export function ensureGeminiApiKeyUserAttribute(
  sdk: Looker40SDK,
  extensionSDK: AntigravityExtensionHostLike,
  apiKeyValue?: string
): Promise<string> {
  const attrName = getGeminiUserAttributeName(extensionSDK)
  const trimmedKey = apiKeyValue?.trim()
  return Promise.resolve()
    .then(() => sdk.ok(sdk.all_user_attributes({ fields: 'id,name' })))
    .then((attrs) => {
      const existing = (attrs || []).find((a) => a.name === attrName)
      if (!existing) {
        return sdk.ok(sdk.create_user_attribute({
          name: attrName, label: 'Looker Agent Gemini API Key', type: 'string',
          value_is_hidden: true, user_can_view: false, user_can_edit: false,
          hidden_value_domain_whitelist: 'https://generativelanguage.googleapis.com/*',
          default_value: trimmedKey || undefined,
        }))
      }
      return trimmedKey && existing.id ? sdk.ok(sdk.update_user_attribute(String(existing.id), { default_value: trimmedKey })) : undefined
    })
    .then(
      () => attrName,
      (err: unknown) => {
        throw new Error(`Looker Admin required to create/update hidden user attribute "${attrName}" (value_is_hidden=true, user_can_view=false, whitelist="https://generativelanguage.googleapis.com/*"): ${err instanceof Error ? err.message : String(err || '')}`)
      }
    )
}

export interface GoogleOAuthOptions { signal?: AbortSignal; timeoutMs?: number; focusReturnDelayMs?: number }
export interface LookerOAuthRedirectUris { extensionUri: string; spartanUri: string; activeUri: string }

export function resolveLookerOAuthRedirectUris(
  hostUrl?: string | null,
  fallbackOrigin?: string,
  hostTypeOrPathname?: string | null
): LookerOAuthRedirectUris {
  const base = (hostUrl?.trim() || fallbackOrigin || (typeof window !== 'undefined' && window.location?.origin) || 'https://looker.example.com').replace(/\/+$/, '')
  const extensionUri = `${base}/extensions/oauth2_redirect`
  const spartanUri = `${base}/spartan/oauth2_redirect`
  const pathOrHostType = hostTypeOrPathname?.trim() || (typeof window !== 'undefined' && window.location?.pathname) || ''
  const isSpartan = pathOrHostType === 'spartan' || /^\/spartan(\/|$)/.test(pathOrHostType)
  return { extensionUri, spartanUri, activeUri: isSpartan ? spartanUri : extensionUri }
}

export function resolveLookerOAuthRedirectUri(hostUrl?: string | null, fallbackOrigin?: string): string {
  return resolveLookerOAuthRedirectUris(hostUrl, fallbackOrigin).extensionUri
}

export function computeIsAuthenticated(authMode: 'oauth' | 'apikey', oauthToken: string, apiKey: string): boolean {
  return authMode === 'apikey' ? Boolean(apiKey.trim()) : Boolean(oauthToken.trim())
}

export const STUDIO_OAUTH_STORAGE_KEY = 'dab_oauth_session'
export const STUDIO_OAUTH_REFRESH_LOCK_KEY = 'dab_oauth_refresh_lock'
export const STUDIO_OAUTH_REFRESH_INTERVAL_MS = 59 * 60 * 1000
export const STUDIO_OAUTH_REFRESH_LOCK_TTL_MS = 20_000

export interface StoredOAuthSession {
  token: string
  expiresAt: number
  clientId?: string
}

export interface OAuthRefreshResult {
  token: string
  expiresAt: number
  refreshedByOtherTab: boolean
  deferredUntilVisible?: boolean
}

export function parseValidOAuthSession(
  raw: string | null | undefined,
  clientId?: string
): { session: StoredOAuthSession | null; expired: boolean } {
  if (!raw?.trim()) return { session: null, expired: false }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredOAuthSession> | null
    const token = typeof parsed?.token === 'string' ? parsed.token.trim() : ''
    const expiresAt = Number(parsed?.expiresAt)
    if (!token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return { session: null, expired: true }
    const storedClientId = typeof parsed?.clientId === 'string' ? parsed.clientId.trim() : ''
    const expectedClientId = clientId?.trim() || ''
    if (expectedClientId && storedClientId && storedClientId !== expectedClientId) return { session: null, expired: false }
    return { session: Object.assign({ token, expiresAt }, storedClientId ? { clientId: storedClientId } : null), expired: false }
  } catch {
    return { session: null, expired: true }
  }
}

export function clearStoredOAuthSession(extensionSDK?: AntigravityExtensionHostLike): void {
  try { if (typeof window !== 'undefined') window.localStorage?.removeItem?.(STUDIO_OAUTH_STORAGE_KEY) } catch { /* ignore */ }
  try {
    void extensionSDK?.localStorageRemoveItem?.(STUDIO_OAUTH_STORAGE_KEY)
    void extensionSDK?.localStorageSetItem?.(STUDIO_OAUTH_STORAGE_KEY, '')
  } catch { /* ignore */ }
}

export function persistOAuthSession(extensionSDK: AntigravityExtensionHostLike | undefined, session: StoredOAuthSession): void {
  const token = String(session?.token || '').trim()
  const expiresAt = Number(session?.expiresAt)
  if (!token || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return
  const cid = session.clientId?.trim()
  const serialized = JSON.stringify(Object.assign({ token, expiresAt }, cid ? { clientId: cid } : null))
  try { if (typeof window !== 'undefined') window.localStorage?.setItem?.(STUDIO_OAUTH_STORAGE_KEY, serialized) } catch { /* ignore */ }
  try { void extensionSDK?.localStorageSetItem?.(STUDIO_OAUTH_STORAGE_KEY, serialized) } catch { /* ignore */ }
}

export function getInitialStoredOAuthSession(clientId?: string): StoredOAuthSession | null {
  try {
    const w = typeof window !== 'undefined' ? window : undefined
    const mockExt = w?.__MOCK_LOOKER_EXTENSION__ as { initialOauthToken?: string; initialOauthExpiresAt?: number } | undefined
    if (mockExt && 'initialOauthToken' in mockExt) {
      const token = String(mockExt.initialOauthToken || '').trim()
      if (!token) return null
      const exp = Number(mockExt.initialOauthExpiresAt)
      return Object.assign(
        { token, expiresAt: Number.isFinite(exp) && exp > 0 ? exp : Date.now() + STUDIO_OAUTH_REFRESH_INTERVAL_MS },
        clientId?.trim() ? { clientId: clientId.trim() } : null
      )
    }
    const { session, expired } = parseValidOAuthSession(w?.localStorage?.getItem?.(STUDIO_OAUTH_STORAGE_KEY), clientId)
    if (expired) clearStoredOAuthSession()
    return session
  } catch {
    return null
  }
}

export function getInitialStoredOAuthToken(clientId?: string): string {
  return getInitialStoredOAuthSession(clientId)?.token || ''
}

export function loadStoredOAuthSession(
  extensionSDK?: AntigravityExtensionHostLike,
  clientId?: string
): Promise<StoredOAuthSession | null> {
  return Promise.resolve()
    .then(() => extensionSDK?.localStorageGetItem?.(STUDIO_OAUTH_STORAGE_KEY))
    .then((extRaw) => {
      const raw = extRaw?.trim() || (typeof window !== 'undefined' ? window.localStorage?.getItem?.(STUDIO_OAUTH_STORAGE_KEY) : null)
      const { session, expired } = parseValidOAuthSession(raw, clientId)
      if (expired) clearStoredOAuthSession(extensionSDK)
      return session
    })
    .catch(() => null)
}

let hostOAuthWedged = false
export const isHostOAuthWedged = (): boolean => hostOAuthWedged
export const resetHostOAuthWedged = (): void => { hostOAuthWedged = false }

export function loginWithGoogleOAuth(
  extensionSDK: AntigravityExtensionHostLike,
  clientId: string,
  options?: GoogleOAuthOptions
): Promise<string> {
  if (!extensionSDK?.oauth2Authenticate) return Promise.reject(new Error('Looker Extension SDK oauth2Authenticate is not available.'))
  const focusReturnDelayMs = options?.focusReturnDelayMs ?? 1500
  const timeoutMs = options?.timeoutMs ?? 120000
  let cleanup = () => {}
  let authSettled = false
  return new Promise<{ access_token?: string; id_token?: string; expires_in?: number | string }>((resolveRace, rejectRace) => {
    Promise.resolve(
      extensionSDK.oauth2Authenticate(
        'https://accounts.google.com/o/oauth2/v2/auth',
        {
          client_id: clientId.trim(),
          scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/generative-language.retriever',
          response_type: 'token',
        },
        'GET'
      )
    ).then(
      (r) => { authSettled = true; hostOAuthWedged = false; resolveRace(r) },
      (e) => { authSettled = true; hostOAuthWedged = false; rejectRace(e) }
    )
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    const settleOrReject = (err: Error) => void loadStoredOAuthSession(extensionSDK, clientId).then((s) =>
      s?.token ? (authSettled = true, hostOAuthWedged = false, resolveRace({ access_token: s.token, expires_in: Math.max(60, Math.round((s.expiresAt - Date.now()) / 1000) + 60) })) : rejectRace(err)
    )
    const timeoutTimer = setTimeout(() => settleOrReject(new Error('Google OAuth sign-in timed out.')), timeoutMs)
    const onFocus = () => {
      if (focusTimer) clearTimeout(focusTimer)
      focusTimer = setTimeout(() => settleOrReject(new Error('Google OAuth popup closed or failed before completing (check Authorized redirect URIs in /config if you saw Error 400: redirect_uri_mismatch).')), focusReturnDelayMs)
    }
    const onVis = () => { if (typeof document !== 'undefined' && document.visibilityState === 'visible') onFocus() }
    const onAbort = () => rejectRace(new Error('Google OAuth sign-in cancelled.'))
    if (options?.signal?.aborted) return onAbort()
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    if (typeof window !== 'undefined') window.addEventListener?.('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVis)
    cleanup = () => {
      clearTimeout(timeoutTimer); if (focusTimer) clearTimeout(focusTimer)
      options?.signal?.removeEventListener('abort', onAbort)
      if (typeof window !== 'undefined') window.removeEventListener?.('focus', onFocus)
      if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVis)
    }
  }).then(
    (res) => {
      cleanup()
      const rawToken = res?.access_token
      if (!rawToken) {
        if (!authSettled) hostOAuthWedged = true
        throw new Error(`Google OAuth response did not include an access_token: ${JSON.stringify(res)}`)
      }
      const token = String(rawToken).trim()
      const expiresAt = Date.now() + Math.max(60, (Number(res?.expires_in) || 3600) - 60) * 1000
      persistOAuthSession(extensionSDK, { token, expiresAt, clientId: clientId.trim() })
      return token
    },
    (err) => {
      cleanup()
      if (!authSettled) hostOAuthWedged = true
      throw err
    }
  )
}

export const authenticateGoogleOAuth = loginWithGoogleOAuth

let inFlightOAuthRefreshPromise: Promise<string> | null = null

export function refreshOAuthSessionIfNeeded(opts: {
  extensionSDK: AntigravityExtensionHostLike
  clientId: string
  tabId?: string
  force?: boolean
  currentToken?: string
  lockWaitMs?: number
  oauthOptions?: GoogleOAuthOptions
}): Promise<OAuthRefreshResult> {
  const { extensionSDK, clientId, force = false, currentToken, lockWaitMs = 25, oauthOptions } = opts
  const effectiveTabId = (opts.tabId || 'default_tab').trim()
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    return Promise.resolve({ token: '', expiresAt: 0, refreshedByOtherTab: false, deferredUntilVisible: true })
  }
  return loadStoredOAuthSession(extensionSDK, clientId).then((stored) => {
    const cleanCur = currentToken?.trim() || ''
    const isFresh = (s: StoredOAuthSession | null) => Boolean(s && s.expiresAt > Date.now() && (!force || (Boolean(cleanCur) && s.token !== cleanCur)))
    if (isFresh(stored)) {
      return { token: stored!.token, expiresAt: stored!.expiresAt, refreshedByOtherTab: true, deferredUntilVisible: false }
    }
    if (inFlightOAuthRefreshPromise) {
      return inFlightOAuthRefreshPromise.catch(() => '').then(() => loadStoredOAuthSession(extensionSDK, clientId)).then((afterInFlight) => ({
        token: afterInFlight?.token || '', expiresAt: afterInFlight?.expiresAt || 0, refreshedByOtherTab: true, deferredUntilVisible: false,
      }))
    }
    const ls = typeof window !== 'undefined' ? window.localStorage : undefined
    const readLock = (): { tabId?: string; expiresAt?: number } | null => {
      try { const raw = ls?.getItem?.(STUDIO_OAUTH_REFRESH_LOCK_KEY); return raw ? (JSON.parse(raw) as { tabId?: string; expiresAt?: number }) : null } catch { return null }
    }
    const existingLock = readLock()
    if (existingLock && Number(existingLock.expiresAt) > Date.now() && existingLock.tabId && existingLock.tabId !== effectiveTabId) {
      const maxWait = opts.lockWaitMs !== undefined ? Math.max(0, lockWaitMs) : Math.min(4000, Math.max(25, Number(existingLock.expiresAt) - Date.now()))
      const stepMs = opts.lockWaitMs !== undefined ? Math.max(1, lockWaitMs) : 50
      const deadline = Date.now() + maxWait
      const pollCrossTab = (): Promise<StoredOAuthSession | null> =>
        loadStoredOAuthSession(extensionSDK, clientId).then((s) => {
          const lk = readLock()
          if (isFresh(s) || !lk || Number(lk.expiresAt) <= Date.now() || Date.now() >= deadline) return s
          return new Promise<void>((r) => setTimeout(r, Math.min(stepMs, Math.max(1, deadline - Date.now())))).then(pollCrossTab)
        })
      return (maxWait > 0 ? new Promise<void>((r) => setTimeout(r, Math.min(stepMs, maxWait))).then(pollCrossTab) : loadStoredOAuthSession(extensionSDK, clientId)).then((afterLock) => ({
        token: afterLock?.token || '', expiresAt: afterLock?.expiresAt || 0, refreshedByOtherTab: true, deferredUntilVisible: false,
      }))
    }
    try { ls?.setItem?.(STUDIO_OAUTH_REFRESH_LOCK_KEY, JSON.stringify({ tabId: effectiveTabId, expiresAt: Date.now() + STUDIO_OAUTH_REFRESH_LOCK_TTL_MS })) } catch { /* ignore */ }
    const loginPromise = loginWithGoogleOAuth(extensionSDK, clientId, oauthOptions)
    inFlightOAuthRefreshPromise = loginPromise
    const releaseLock = () => {
      if (inFlightOAuthRefreshPromise === loginPromise) inFlightOAuthRefreshPromise = null
      try { const curLock = readLock(); if (!curLock || curLock.tabId === effectiveTabId) ls?.removeItem?.(STUDIO_OAUTH_REFRESH_LOCK_KEY) } catch { /* ignore */ }
    }
    return loginPromise.then(
      (token) => loadStoredOAuthSession(extensionSDK, clientId).then((refreshed) => {
        releaseLock()
        return { token, expiresAt: refreshed?.expiresAt || Date.now() + STUDIO_OAUTH_REFRESH_INTERVAL_MS, refreshedByOtherTab: false, deferredUntilVisible: false }
      }, (e) => { releaseLock(); throw e }),
      (e) => { releaseLock(); throw e }
    )
  })
}

function transientRetryDelayMs(status: number, method: string, attempt: number): number {
  if (status === 429 && attempt < 3) return (attempt + 1) * 10000
  if (method === 'GET' && (status === 502 || status === 503 || status === 504) && attempt < 2) return (attempt + 1) * 1500
  return 0
}

export const resolveAuthOAuthToken = (auth: AntigravityAuth): string => (auth.getOAuthToken?.() || auth.oauthToken || '').trim()
const isDocHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'

function waitUntilDocVisible(): Promise<void> {
  if (!isDocHidden()) return Promise.resolve()
  return new Promise((resolve) => {
    const check = () => {
      if (!isDocHidden()) {
        clearInterval(iv)
        if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', check)
        resolve()
      }
    }
    const iv = setInterval(check, 50)
    if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', check)
  })
}

export function recoverOAuthTokenOn401(extensionSDK: AntigravityExtensionHostLike, auth: AntigravityAuth, usedToken: string): Promise<string> {
  if (auth.mode !== 'oauth') return Promise.resolve('')
  const tryStored = () =>
    loadStoredOAuthSession(extensionSDK, auth.clientId || '').then((s) =>
      s && s.expiresAt > Date.now() && s.token && s.token !== usedToken ? ((auth.oauthToken = s.token), s.token) : ''
    )
  if (typeof auth.onUnauthorizedRefresh !== 'function') {
    return tryStored().then((tok) => {
      if (!tok && !isDocHidden()) clearStoredOAuthSession(extensionSDK)
      return tok
    })
  }
  return waitUntilDocVisible()
    .then(() => auth.onUnauthorizedRefresh!().catch(() => null))
    .then((rt) => {
      const refreshed = String(rt || '').trim()
      if (refreshed) {
        auth.oauthToken = refreshed
        return refreshed
      }
      return tryStored().then((tok) => {
        if (!tok && !isDocHidden()) clearStoredOAuthSession(extensionSDK)
        return tok
      })
    })
}

export function callInteractionsApi(
  extensionSDK: AntigravityExtensionHostLike,
  auth: AntigravityAuth,
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>
): Promise<AntigravityInteractionPayload> {
  const url = `https://generativelanguage.googleapis.com/v1beta/${path.replace(/^\//, '')}`
  const serializedBody = body ? JSON.stringify(body) : undefined

  if (auth.mode === 'apikey' && extensionSDK?.serverProxy) {
    return Promise.resolve(
      extensionSDK.serverProxy(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': auth.apiKey?.trim() || getGeminiSecretKeyTag(extensionSDK),
        },
        body: serializedBody,
      })
    ).then((proxyResp) => {
      const parsed: AntigravityInteractionPayload =
        typeof proxyResp?.body === 'string'
          ? (() => { try { return JSON.parse(proxyResp.body) as AntigravityInteractionPayload } catch { return { raw: proxyResp.body } } })()
          : ((proxyResp?.body || {}) as AntigravityInteractionPayload)
      if (!proxyResp?.ok || (proxyResp?.status && proxyResp.status >= 400)) {
        const msg = parsed?.error?.message || JSON.stringify(parsed) || `HTTP ${proxyResp?.status}`
        throw new Error(`Antigravity API error (${proxyResp?.status}): ${msg}`)
      }
      return parsed
    })
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (auth.mode === 'oauth') {
    if (typeof window !== 'undefined' && window.__MOCK_LOOKER_EXTENSION__ && method === 'GET' && /^interactions\//i.test(path)) {
      const reqId = decodeURIComponent(path.replace(/^interactions\//i, '').split('?')[0] || '').trim()
      const mockWin = window as unknown as { __INTERACTION_CALLS__?: Array<{ url: string; path: string; method: string; id?: string }> }
      ;(mockWin.__INTERACTION_CALLS__ ||= []).push({ url, path, method, id: reqId })
      const mockInteractions = (window.__MOCK_LOOKER_EXTENSION__ as { mockInteractions?: Record<string, AntigravityInteractionPayload & { __mockError?: unknown }> }).mockInteractions
      const hit = mockInteractions ? mockInteractions[reqId] : undefined
      if (hit && hit.__mockError) {
        const errMsg = typeof hit.__mockError === 'string' ? hit.__mockError : JSON.stringify(hit.__mockError)
        return Promise.reject(new Error(errMsg))
      }
      if (hit) return Promise.resolve(hit)
      return Promise.resolve({ id: reqId || 'int_mock_get', status: 'completed', output_text: 'Mock sandbox interaction trace.' })
    }
    const liveToken = resolveAuthOAuthToken(auth)
    if (!liveToken) return Promise.reject(new Error('Please sign in with Google OAuth first.'))
    if (typeof window !== 'undefined' && window.__MOCK_LOOKER_EXTENSION__) {
      const mockWin = window as unknown as {
        __INTERACTION_CALLS__?: Array<{ path: string; method: string; id?: string }>
        __SKILL_SYNC_CALLS__?: Array<{ path: string; method: string; body?: Record<string, unknown> }>
      }
      ;(mockWin.__INTERACTION_CALLS__ ||= []).push({ path, method })
      if (path === 'environments' && method === 'POST') return Promise.resolve({ id: 'env_studio_mock', environment_id: 'env_studio_mock' })
      if (/:cancel$/i.test(path)) return Promise.resolve({ id: path.replace(/^interactions\//i, '').replace(/:cancel$/i, ''), status: 'cancelled' })
      const inputArr = Array.isArray(body?.input) ? (body?.input as Array<{ text?: string }>) : []
      const promptText = String(inputArr[0]?.text || '')
      const trimmedPrompt = promptText.trimStart()
      if (trimmedPrompt.startsWith(CONVERSATION_LABEL_REQUEST_TAG)) {
        return Promise.resolve({ id: 'int_mock_label', status: 'completed', output_text: sanitizeConversationLabel('', promptText) })
      }
      if (trimmedPrompt.startsWith(STARTER_PROMPTS_REQUEST_TAG)) {
        const targetMatch = promptText.match(/Target explore:\s*([^\s(\r\n]+)(?:\s*\(([^)\r\n]+)\))?/i)
        const expKey = targetMatch?.[1]?.trim(), expLabel = targetMatch?.[2]?.trim()
        const parseFieldLine = (prefix: string): StarterExploreFieldSummary[] => {
          const line = promptText.match(new RegExp(`${prefix}:\\s*([^\\r\\n]+)`, 'i'))?.[1]?.trim()
          if (!line) return []
          return line.split(',').map((part) => {
            const m = part.trim().match(/^([^\s(]+)(?:\s*\(([^)]+)\))?$/)
            return m ? { name: m[1].trim(), label: (m[2] || m[1]).trim() } : null
          }).filter((x): x is StarterExploreFieldSummary => Boolean(x))
        }
        const [mName = '', eName = ''] = expKey && expKey !== 'none' ? (expKey.includes('::') ? expKey.split('::') : expKey.split('/')) : ['', '']
        const mockPrompts = buildDynamicStarterPrompts({
          selectedExplores: expKey && expKey !== 'none' ? [expKey] : [],
          exploreContext: expKey && expKey !== 'none'
            ? { modelName: mName, modelLabel: mName, exploreName: eName || expKey, exploreLabel: expLabel || eName || expKey, exploreKey: expKey, measures: parseFieldLine('Top measures'), dimensions: parseFieldLine('Top dimensions') }
            : null,
        })
        return Promise.resolve({ id: 'int_mock_starter_prompts', status: 'completed', output_text: `<STARTER_PROMPTS>${JSON.stringify(mockPrompts)}</STARTER_PROMPTS>` })
      }
      if (trimmedPrompt.startsWith('[CA_AGENT_SELECTION_REQUEST]')) {
        const selectedId = promptText.match(/"agent_id"\s*:\s*"([^"]+)"/)?.[1] || 'ad69f74cd9e2494090e9e9e9c50190c8'
        return Promise.resolve({ id: 'int_mock_ca_selection', status: 'completed', output_text: JSON.stringify({ agent_id: selectedId, rationale: 'Selected Looker CA agent via direct model stateless routing.' }) })
      }
      if (trimmedPrompt.startsWith('[SKILL_SYNC:')) {
        const marker = promptText.match(/reply with ((?:CHUNK_OK:\d+|SYNC_OK:[0-9a-f]+))/)?.[1] || 'SYNC_OK'
        ;(mockWin.__SKILL_SYNC_CALLS__ ||= []).push({ path, method, body })
        return Promise.resolve({ id: 'int_mock_skill_sync', environment_id: String(body?.environment || ''), status: 'completed', output_text: marker })
      }
      const isDirectStatelessModel = body?.store === false || (Boolean(body?.model) && !body?.agent)
      const reusedEnvId = typeof body?.environment === 'string' ? body.environment.trim() : ''
      const taggedUserMsg = promptText.match(/<USER_MESSAGE>([\s\S]*?)<\/USER_MESSAGE>/i)?.[1]
      const userReqMatch = promptText.match(/User request:\s*([\s\S]*)$/i)
      const rawInferredPrompt = taggedUserMsg ? taggedUserMsg.trim() : userReqMatch ? userReqMatch[1].trim() : promptText
      const bundleSuffix = /\.lkml\b/i.test(rawInferredPrompt)
        ? '\n<LOOKML_BUNDLE>{"id":"deploytobarerepo_temp","title":"Order Items Measures","project_id":"deploytobarerepo_temp","model_name":"thelook","branch_name":"dev_1","files":[{"path":"views/order_items.view.lkml","action":"updated","content":"view: order_items {}","diff":"@@ -1 +1 @@"}],"validation":{"passed":true,"error_count":0,"errors":[]},"tests":[],"queries":[]}</LOOKML_BUNDLE>'
        : /\b(?:udd|native\s+looker|dashboard)\b/i.test(rawInferredPrompt)
        ? '\n<NATIVE_CONTENT_BUNDLE>{"id":"99","content_type":"dashboard","title":"Draft Dashboard 99","folder_id":"5","tile_count":2,"explores":["thelook::order_items"]}</NATIVE_CONTENT_BUNDLE>'
        : /\b(?:conversational\s*analytics|ca\s*agent|looker\s+ca)\b/i.test(rawInferredPrompt)
        ? '\n<CA_AGENT_SELECTION>{"agent_id":"ad69f74cd9e2494090e9e9e9c50190c8","rationale":"Matched eCommerce Looker CA agent."}</CA_AGENT_SELECTION>'
        : ''
      return Promise.resolve(Object.assign(
        { id: `int_mock_${Date.now().toString(36).slice(-5)}`, status: 'completed', output_text: `Answered in Studio chat.${bundleSuffix}` },
        isDirectStatelessModel ? null : { environment_id: reusedEnvId || 'env_studio_mock' }
      ))
    }
    headers['Authorization'] = `Bearer ${liveToken}`
    if (auth.projectId?.trim()) headers['x-goog-user-project'] = auth.projectId.trim()
  } else {
    if (!auth.apiKey?.trim()) return Promise.reject(new Error('Gemini API Key is not configured.'))
    headers['x-goog-api-key'] = auth.apiKey.trim()
  }

  const doFetchWithRetry = (attempt: number): Promise<AntigravityInteractionPayload> =>
    fetch(url, { method, headers, body: serializedBody }).then((resp) =>
      resp.text().then((text) => {
        let parsed: AntigravityInteractionPayload
        try { parsed = text ? (JSON.parse(text) as AntigravityInteractionPayload) : {} } catch { parsed = { raw: text } }
        if (!resp.ok) {
          const fail = (): never => {
            throw new Error(`Antigravity API error (${resp.status}): ${parsed?.error?.message || text || `HTTP ${resp.status}`}`)
          }
          if (resp.status === 401) {
            const usedTok = (headers['Authorization'] || '').replace(/^Bearer\s+/i, '').trim()
            return recoverOAuthTokenOn401(extensionSDK, auth, usedTok).then((refreshedToken) => {
              if (refreshedToken) {
                return callInteractionsApi(extensionSDK, Object.assign({}, auth, { oauthToken: refreshedToken, getOAuthToken: () => refreshedToken, onUnauthorizedRefresh: undefined }), path, method, body)
              }
              return fail()
            })
          }
          const delay = transientRetryDelayMs(resp.status, method, attempt)
          if (delay > 0) return new Promise<void>((r) => setTimeout(r, delay)).then(() => doFetchWithRetry(attempt + 1))
          return fail()
        }
        return parsed
      })
    )
  return doFetchWithRetry(0)
}

export function listAvailableAntigravityModels(
  extensionSDK: AntigravityExtensionHostLike,
  auth: AntigravityAuth
): Promise<AntigravityModelOption[]> {
  const canQuery = auth.mode === 'oauth' ? Boolean(resolveAuthOAuthToken(auth)) : Boolean(auth.apiKey?.trim() || extensionSDK?.serverProxy)
  if (!canQuery) return Promise.resolve(ANTIGRAVITY_ALLOWED_MODELS)
  return callInteractionsApi(extensionSDK, auth, 'models', 'GET')
    .then((res) => {
      const byId = new Map<string, { name?: string; displayName?: string; description?: string }>(
        (Array.isArray(res?.models) ? res.models : []).map((m) => [String(m?.name || '').replace(/^models\//, '').trim(), m])
      )
      const matched = ANTIGRAVITY_ALLOWED_MODELS.filter((a) => byId.has(a.id)).map((a) => {
        const m = byId.get(a.id)
        return { id: a.id, label: String(m?.displayName || a.label), description: String(m?.description || a.description) }
      })
      return matched.length > 0 ? matched : ANTIGRAVITY_ALLOWED_MODELS
    })
    .catch(() => ANTIGRAVITY_ALLOWED_MODELS)
}

export function normalizeSandboxFilePath(rawPath: string): string {
  return String(rawPath || '').trim().replace(/^file:\/\//i, '').replace(/^\/+/, '')
}

export function fetchEnvironmentFile(params: {
  extensionSDK: AntigravityExtensionHostLike
  auth: AntigravityAuth
  environmentId: string
  path: string
}): Promise<string> {
  const { extensionSDK, auth } = params
  const rawKey = String(params.path || '').trim()
  const normalizedPath = normalizeSandboxFilePath(rawKey)
  if (!normalizedPath) return Promise.reject(new Error('Sandbox file path is required.'))
  const slashKey = `/${normalizedPath}`
  const builtin = resolveBuiltinWorkspaceFileContent(rawKey)
  const envId = String(params.environmentId || '').trim()

  const mockWin = typeof window !== 'undefined'
    ? (window as unknown as {
        __MOCK_LOOKER_EXTENSION__?: { environmentFiles?: Record<string, string> }
        __ENVIRONMENT_FILE_CALLS__?: Array<{ environmentId: string; path: string; normalizedPath: string; url: string }>
      })
    : undefined
  if (mockWin?.__MOCK_LOOKER_EXTENSION__) {
    const filesMap = mockWin.__MOCK_LOOKER_EXTENSION__.environmentFiles || {}
    const baseName = normalizedPath.split('/').pop() || normalizedPath
    const mockOverride =
      filesMap[`${envId}:${rawKey}`] ?? filesMap[`${envId}:${normalizedPath}`] ?? filesMap[`${envId}:${slashKey}`] ??
      filesMap[rawKey] ?? filesMap[normalizedPath] ?? filesMap[slashKey] ?? filesMap[baseName]
    if (typeof mockOverride !== 'string' && typeof builtin === 'string') return Promise.resolve(builtin)
    const encodedMock = normalizedPath.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/')
    const mockUrl = `https://generativelanguage.googleapis.com/v1beta/environments/${encodeURIComponent(envId)}/files/${encodedMock}?alt=media`
    ;(mockWin.__ENVIRONMENT_FILE_CALLS__ ||= []).push({ environmentId: envId, path: rawKey, normalizedPath, url: mockUrl })
    if (typeof mockOverride === 'string') return Promise.resolve(mockOverride)
    return Promise.resolve(`# ${baseName}\n\nFetched on-demand from remote sandbox \`/${normalizedPath}\` in environment \`${envId}\`.\n\n- **Environment:** \`${envId}\`\n- **Path:** \`/${normalizedPath}\`\n- **Persistence:** Ephemeral in-memory session state (never stored on Looker instance)`)
  }
  if (typeof builtin === 'string') return Promise.resolve(builtin)
  if (!envId) return Promise.reject(new Error('Sandbox environmentId is required.'))
  const encodedPath = normalizedPath.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/')
  const url = `https://generativelanguage.googleapis.com/v1beta/environments/${encodeURIComponent(envId)}/files/${encodedPath}?alt=media`

  if (auth.mode === 'apikey' && extensionSDK?.serverProxy) {
    return Promise.resolve(
      extensionSDK.serverProxy(url, {
        method: 'GET',
        headers: { 'x-goog-api-key': auth.apiKey?.trim() || getGeminiSecretKeyTag(extensionSDK) },
      })
    ).then((proxyResp) => {
      if (!proxyResp?.ok || (proxyResp?.status && proxyResp.status >= 400)) {
        const errBody = typeof proxyResp?.body === 'string' ? proxyResp.body : JSON.stringify(proxyResp?.body || {})
        throw new Error(`Antigravity file fetch error (${proxyResp?.status}): ${errBody || `HTTP ${proxyResp?.status}`}`)
      }
      if (typeof proxyResp?.body === 'string') return proxyResp.body
      if (proxyResp?.body && typeof proxyResp.body === 'object') {
        const obj = proxyResp.body as Record<string, unknown>
        const k = ['content', 'data', 'raw'].find((x) => typeof obj[x] === 'string')
        if (k) return obj[k] as string
        return JSON.stringify(proxyResp.body, null, 2)
      }
      return ''
    })
  }

  const headers: Record<string, string> = {}
  if (auth.mode === 'oauth') {
    const liveFileToken = resolveAuthOAuthToken(auth)
    if (!liveFileToken) return Promise.reject(new Error('Please sign in with Google OAuth first.'))
    headers['Authorization'] = `Bearer ${liveFileToken}`
    if (auth.projectId?.trim()) headers['x-goog-user-project'] = auth.projectId.trim()
  } else {
    if (!auth.apiKey?.trim()) return Promise.reject(new Error('Gemini API Key is not configured.'))
    headers['x-goog-api-key'] = auth.apiKey.trim()
  }

  const doFileFetch = (attempt: number): Promise<string> =>
    fetch(url, { method: 'GET', headers }).then((resp) =>
      resp.text().then((text) => {
        if (!resp.ok) {
          const fail = (): never => {
            let errMsg = text || `HTTP ${resp.status}`
            try {
              const parsed = text ? (JSON.parse(text) as { error?: { message?: string } }) : undefined
              if (parsed?.error?.message) errMsg = parsed.error.message
            } catch { /* ignore */ }
            throw new Error(`Antigravity file fetch error (${resp.status}): ${errMsg}`)
          }
          if (resp.status === 401) {
            const usedTok = (headers['Authorization'] || '').replace(/^Bearer\s+/i, '').trim()
            return recoverOAuthTokenOn401(extensionSDK, auth, usedTok).then((refreshedToken) => {
              if (refreshedToken) {
                return fetchEnvironmentFile({
                  extensionSDK,
                  auth: Object.assign({}, auth, { oauthToken: refreshedToken, getOAuthToken: () => refreshedToken, onUnauthorizedRefresh: undefined }),
                  environmentId: envId,
                  path: normalizedPath,
                })
              }
              return fail()
            })
          }
          const delay = transientRetryDelayMs(resp.status, 'GET', attempt)
          if (delay > 0) return new Promise<void>((r) => setTimeout(r, delay)).then(() => doFileFetch(attempt + 1))
          return fail()
        }
        return text
      })
    )
  return doFileFetch(0)
}

export interface StreamInteractionOptions {
  extensionSDK?: AntigravityExtensionHostLike; auth: AntigravityAuth; interactionId: string
  initialInteraction?: AntigravityInteractionPayload; lastEventId?: string; maxReconnects?: number
  signal?: AbortSignal; fetchImpl?: typeof fetch; allowMockWindow?: boolean
  onUpdate?: (interaction: AntigravityInteractionPayload, eventId?: string) => void
}
export interface StreamInteractionResult {
  interaction: AntigravityInteractionPayload | null; streamed: boolean; eventCount: number; lastEventId?: string
}

export { mergeInteractionSseEvent } from './antigravityTypes'

export function streamInteractionUntilActionOrDone(options: StreamInteractionOptions): Promise<StreamInteractionResult> {
  const { auth, interactionId, initialInteraction, lastEventId: initialLastEventId, maxReconnects = 1, signal, fetchImpl, allowMockWindow = false, onUpdate } = options
  const cleanId = String(interactionId || '').trim()
  const effectiveFetch = fetchImpl || (typeof fetch === 'function' ? fetch : undefined)
  if (
    auth.mode !== 'oauth' || !resolveAuthOAuthToken(auth) || !cleanId || !effectiveFetch ||
    (typeof window !== 'undefined' && window.__MOCK_LOOKER_EXTENSION__ && !allowMockWindow && !fetchImpl)
  ) {
    return Promise.resolve({ interaction: initialInteraction || null, streamed: false, eventCount: 0, lastEventId: initialLastEventId })
  }
  let currentInteraction: AntigravityInteractionPayload = initialInteraction ? Object.assign({}, initialInteraction, { id: initialInteraction.id || cleanId }) : { id: cleanId, status: 'in_progress' }
  let currentLastEventId: string | undefined = initialLastEventId
  let eventCount = 0
  const isTerminal = (s?: string) =>
    s === 'completed' || s === 'requires_action' || s === 'incomplete' || s === 'failed' || s === 'cancelled'
  const buildResult = (): StreamInteractionResult => ({
    interaction: eventCount > 0 ? currentInteraction : initialInteraction || null,
    streamed: eventCount > 0,
    eventCount,
    lastEventId: currentLastEventId,
  })

  const runAttempt = (attempt: number): Promise<StreamInteractionResult> => {
    const streamToken = resolveAuthOAuthToken(auth)
    if (attempt > maxReconnects || signal?.aborted || !streamToken) return Promise.resolve(buildResult())
    const sseUrl = `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(cleanId)}?stream=true&alt=sse${currentLastEventId ? `&last_event_id=${encodeURIComponent(currentLastEventId)}` : ''}`
    const reqHeaders: Record<string, string> = {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${streamToken}`,
    }
    if (auth.projectId?.trim()) reqHeaders['x-goog-user-project'] = auth.projectId.trim()
    if (currentLastEventId) reqHeaders['Last-Event-ID'] = currentLastEventId
    return Promise.resolve()
      .then(() =>
        effectiveFetch(sseUrl, {
          method: 'GET',
          headers: reqHeaders,
          signal,
        })
      )
      .then(
        (resp) => {
          if (!resp?.ok) return buildResult()
          const contentType = String(resp.headers?.get?.('content-type') || '').toLowerCase()
          const hasReader = typeof resp.body?.getReader === 'function'
          if ((contentType || !hasReader) && !contentType.includes('text/event-stream')) return buildResult()

          let buffer = ''
          let frameId: string | undefined
          let frameEvent = ''
          let dataLines: string[] = []
          let sawDone = false
          const beforeCount = eventCount

          const flushFrame = (): boolean => {
            if (dataLines.length === 0 && !frameEvent && !frameId) return false
            if (frameId) currentLastEventId = frameId
            const rawPayload = dataLines.join('\n').trim()
            const evt = frameEvent
            frameId = undefined; frameEvent = ''; dataLines = []
            if (!rawPayload) return false
            if (rawPayload === '[DONE]') { sawDone = true; return true }
            try {
              const parsed = JSON.parse(rawPayload) as Record<string, unknown>
              if (parsed && typeof parsed === 'object') {
                currentInteraction = mergeInteractionSseEvent(currentInteraction, evt, parsed)
                eventCount += 1
                onUpdate?.(currentInteraction, currentLastEventId)
              }
            } catch { /* ignore non-JSON SSE commentary */ }
            return isTerminal(currentInteraction.status)
          }

          const processChunkText = (chunkText: string): boolean => {
            buffer += chunkText
            for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
              const line = buffer.slice(0, nl).replace(/\r$/, '')
              buffer = buffer.slice(nl + 1)
              if (line === '') {
                if (flushFrame()) return true
              } else if (!line.startsWith(':')) {
                const cIdx = line.indexOf(':')
                const field = cIdx >= 0 ? line.slice(0, cIdx).trim() : line.trim()
                const val = cIdx >= 0 ? line.slice(cIdx + 1).replace(/^ /, '') : ''
                if (field === 'id') frameId = val
                else if (field === 'event') frameEvent = val
                else if (field === 'data') dataLines.push(val)
              }
            }
            return false
          }

          const consumePromise: Promise<void> =
            hasReader && resp.body
              ? (() => {
                  const reader = resp.body.getReader()
                  const decoder = new TextDecoder()
                  const pump = (): Promise<void> =>
                    reader.read().then(({ done, value }) => {
                      if (done) {
                        const tail = decoder.decode()
                        if (tail) processChunkText(tail)
                        if (buffer.trim()) processChunkText('\n\n')
                        else flushFrame()
                        return
                      }
                      if (processChunkText(typeof value === 'string' ? value : decoder.decode(value, { stream: true }))) {
                        return reader.cancel().catch(() => {})
                      }
                      return pump()
                    })
                  return pump().finally(() => {
                    try { reader.releaseLock() } catch { /* ignore */ }
                  })
                })()
              : typeof resp.text === 'function'
              ? resp.text().then((txt) => { processChunkText(`${txt}\n\n`) })
              : Promise.resolve()

          return consumePromise
            .catch(() => { /* stream dropped mid-flight; reconnect with last_event_id if available */ })
            .then(() =>
              isTerminal(currentInteraction.status) || sawDone || !currentLastEventId || eventCount === beforeCount
                ? buildResult()
                : runAttempt(attempt + 1)
            )
        },
        () => buildResult()
      )
  }

  return runAttempt(0)
}
