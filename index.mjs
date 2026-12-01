import { z } from 'zod';
import { CodexCliAdapter } from './adapter.mjs';
import { CodexRpc } from './rpc.mjs';
import { prepareIsolation, discoverModels, getDiscoveryFingerprint } from './runtime.mjs';
import { imageRequestTarget } from './images.mjs';
import { createUsageService, createUsageHandler } from './usage-service.mjs';
import { currentConfig, resolveModelId, modelChoices, resolveOptions, migrateDefaultSelection, createModelDirectory, withModelContext } from './controller.mjs';
export { Config } from './config.mjs';

export const name = 'dsh-model-providers';
export const inject = ['llm', 'sessions', 'sessionProjections'];
export function createCodexAdapter(config = {}, {
  discover = discoverModels, fingerprint = getDiscoveryFingerprint,
  prepare = prepareIsolation, resolveAttachments, sessionFast = () => false,
  rpcFactory = options => new CodexRpc({ ...options, binary: process.env.CODEX_BIN || 'codex' }),
} = {}) {
  const directory = createModelDirectory(discover, 60000, fingerprint);
  const adapter = new CodexCliAdapter({ prepareIsolation: prepare, resolveAttachments, rpcFactory });
  function speedFor(options, modelInfo) {
    if (!options.sessionId || options.purpose || !modelInfo?.fastTier) return undefined;
    return sessionFast(options.sessionId) ? 'priority' : 'default';
  }
  const originalStream = adapter.stream.bind(adapter);
  adapter.stream = async function* (options) {
    try { const resolved = resolveOptions(options, config);
      const metadata = (await directory()).find(m => m.id === resolved.model);
      yield* originalStream({ ...resolved, codexModelInfo: metadata, serviceTier: speedFor(options, metadata) }); }
    catch (error) { yield { type: 'finish', reason: { kind: 'error', failure: { code: error.code ?? 'INVALID_REQUEST', message: error.message } } }; }
  };
  adapter.listModels = async provider => {
    const c = currentConfig(config);
    if (!c.enabled) return [];
    const models = await directory(true); adapter.models = models;
    return modelChoices(models, c).map(m => ({ ...withModelContext(m, m.id, c), provider }));
  };
  adapter.resolveModel = async (provider, model, signal) => {
    signal?.throwIfAborted();
    const c = currentConfig(config);
    const actual = resolveModelId(model, c);
    const metadata = c.enabled ? (await directory()).find(m => m.id === actual) : undefined;
    signal?.throwIfAborted();
    // Retain a legacy requested ID for replay, but resolve its capacity by actual ID.
    return { ...withModelContext(metadata, actual, c), provider, id: model?.trim() ? model : actual, name: metadata?.name ?? actual };
  };
  adapter.prepareCall = async (provider, model, signal) => {
    signal?.throwIfAborted();
    const snapshot = currentConfig(config);
    const resolved = resolveOptions({ model }, snapshot);
    const metadata = withModelContext(structuredClone((await directory()).find(m => m.id === resolved.model)), resolved.model, snapshot);
    signal?.throwIfAborted();
    return { model: { ...metadata, provider, id: model?.trim() ? model : resolved.model, name: metadata?.name ?? resolved.model },
      stream: async function* (options) {
        try {
          if (!currentConfig(config).enabled) throw Object.assign(new Error('Codex CLI 已停用'), { code: 'CODEX_DISABLED' });
          yield* originalStream({ ...resolveOptions(options, snapshot), codexModelInfo: metadata, serviceTier: speedFor(options, metadata) });
        } catch (error) { yield { type: 'finish', reason: { kind: 'error', failure: { code: error.code ?? 'INVALID_REQUEST', message: error.message } } }; }
      }
    };
  };
  adapter.imageRequestPricing = () => undefined;
  adapter.imageRequestTarget = (_provider, _model, image) => imageRequestTarget(image);
  return { adapter, directory };
}

export async function apply(ctx, config = {}) {
  const fastMode = await ctx.sessionProjections.register({
    key: 'codexFastMode', stateVersion: 1,
    stateSchema: z.object({ sessionId: z.string(), enabled: z.boolean() }),
    init: header => ({ sessionId: header.id, enabled: false }),
    apply: (state, event) => event.type === 'codex-cli/fast' && event.data?.sessionId === state.sessionId &&
      typeof event.data.enabled === 'boolean' ? { ...state, enabled: event.data.enabled } : state,
    wire: { viewSchema: z.boolean(), view: state => state.enabled, summary: false },
  });
  const sessionFast = id => {
    const session = ctx.sessions.get(id);
    return session ? fastMode.stateOf(session).enabled : false;
  };
  const ns = ctx.fiber?.entry?.options?.id ?? name;
  const { adapter, directory } = createCodexAdapter(config, { sessionFast, resolveAttachments: () => ctx.get?.('attachments') });
  const usageService = createUsageService();
  const accountUsage = createUsageHandler(usageService);
  ctx.effect(() => () => usageService.close());
  let registration;
  ctx.effect(() => { registration = ctx.llm.registerAdapter(['codex-cli'], adapter); return registration; });
  ctx.on('loader/volatile-update', () => registration?.replace(['codex-cli']));
  ctx.effect(() => () => adapter.close());
  ctx.inject(['agentDefaultModel'], child => child.effect(() => {
    let disposed = false;
    migrateDefaultSelection(child.agentDefaultModel, config).then(changed => {
      if (changed && !disposed) registration?.replace(['codex-cli']);
    }).catch(error => { if (!disposed) ctx.logger?.warn?.(`Unable to migrate legacy Codex default: ${error.message}`); });
    return () => { disposed = true; };
  }));
  ctx.inject(['settings'], child => child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)));
  // rc.5's rpc getter can retain the Connection provider's context rather than
  // this consumer's. Wait for both services and pass the route owner explicitly;
  // register still uses Connection admission, its Peer and owner-bound disposal.
  ctx.inject(['connection', 'webServer'], child => {
    child.connection.register(child, '/harness-codex-cli-link', async (endpoint, payload, signal, peer) => {
      // Account data is owner-only, even when the host admits a restricted peer.
      if (endpoint === 'accountUsage') return accountUsage(payload, signal, peer);
      try {
        if (endpoint === 'setFast') {
          if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted) throw new Error('仅会话所有者可以切换 Fast');
          if (typeof payload?.enabled !== 'boolean' || typeof payload.sessionId !== 'string' || typeof payload.model !== 'string') throw new Error('无效的 Fast 请求');
          if (payload.enabled && !(await directory()).some(m => m.id === payload.model && m.fastTier)) throw new Error('所选模型未提供 Fast 档位');
          signal?.throwIfAborted();
          const session = ctx.sessions.get(payload.sessionId);
          if (!session) throw new Error('当前会话不可用');
          if (sessionFast(session.id) !== payload.enabled) session.append('codex-cli/fast', { sessionId: session.id, enabled: payload.enabled });
          await ctx.sessions.flush(session);
          return { ok: true, value: payload.enabled };
        }
        if (endpoint !== 'status') return { ok: false, error: { code: 'codex/not-found', message: 'Unknown method', details: {} } };
        if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(k => k !== 'refresh') || (payload.refresh !== undefined && typeof payload.refresh !== 'boolean'))) throw new Error('Invalid status request');
        signal?.throwIfAborted();
        const models = await directory(payload?.refresh === true);
        signal?.throwIfAborted();
        return { ok: true, value: { namespace: ns, settings: currentConfig(config), models, version: '0.166.0', supportedProviders: ['codex'], connected: true } };
      } catch {
        if (endpoint === 'setFast') return { ok: false, error: { code: 'codex/fast', message: '无法保存当前会话的 Fast 档位。', details: {} } };
        return { ok: false, error: { code: 'codex/unavailable', message: '暂时无法读取 Codex 模型目录，请检查 CLI 配置后重试。', details: {} } };
      }
    });
  });
}
