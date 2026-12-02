const axios = require('axios');
const path = require('node:path');
const defaultAgentManager = require('../../agentManager');
const {
    createAgentDirectoryPort,
    createDiaryStorePort,
    createKnowledgeStorePort,
    createLlmCompletionPort,
    createRagRetrieverPort,
    createToolInvokerPort
} = require('../ports');
const { normalizeStringArray, parseBoolean, parseJsonObject } = require('../policy/shared/normalize');
const { getProtocolGovernanceConfig } = require('../contracts/protocolGovernance');
const { createAuditLogger } = require('../infra/auditLogger');
const { createHostPromptRenderer } = require('./agentPromptRenderer');

const recallAuditLogger = createAuditLogger({ prefix: '[AgentGatewayRecall]' });

function normalizeString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function createRagConfigSnapshot(pluginManager) {
    const bridge = pluginManager?.openClawBridgeConfig || pluginManager?.openClawBridge?.config ||
        pluginManager?.openClawBridge || {};
    const rag = parseJsonObject(bridge.rag, bridge.rag || {});
    const configuredMap = parseJsonObject(rag.agentDiaryMap, {});
    const envMap = parseJsonObject(process.env.OPENCLAW_RAG_AGENT_DIARY_MAP, {});
    const rawCrossRole = rag.allowCrossRoleAccess !== undefined
        ? rag.allowCrossRoleAccess
        : process.env.OPENCLAW_RAG_ALLOW_CROSS_ROLE_ACCESS;
    const defaultDiaries = normalizeStringArray(rag.defaultDiaries !== undefined
        ? rag.defaultDiaries
        : process.env.OPENCLAW_RAG_DEFAULT_DIARIES);
    const agentDiaryMap = Object.keys(configuredMap).length > 0 ? configuredMap : envMap;
    return Object.freeze({
        agentDiaryMap: Object.freeze({ ...agentDiaryMap }),
        defaultDiaries: Object.freeze([...defaultDiaries]),
        allowCrossRoleAccess: parseBoolean(rawCrossRole, false),
        hasExplicitPolicy: Object.keys(agentDiaryMap).length > 0 || defaultDiaries.length > 0 || rawCrossRole !== undefined
    });
}

function createPolicyConfigSnapshot(pluginManager) {
    const bridge = pluginManager?.openClawBridgeConfig || pluginManager?.openClawBridge?.config ||
        pluginManager?.openClawBridge || {};
    const policy = parseJsonObject(pluginManager?.agentGatewayPolicyConfig || bridge.policy,
        pluginManager?.agentGatewayPolicyConfig || bridge.policy || {});
    return Object.freeze({
        ...policy,
        agentPolicyMap: Object.freeze({ ...(policy.agentPolicyMap || {}) }),
        defaultToolScopes: Object.freeze([...normalizeStringArray(policy.defaultToolScopes)])
    });
}

function createOperabilityConfigSnapshot(pluginManager) {
    const config = pluginManager?.agentGatewayOperationalConfig ||
        pluginManager?.agentGatewayOperabilityConfig ||
        pluginManager?.openClawBridgeConfig?.agentGateway?.operability || {};
    return Object.freeze({
        ...config,
        defaults: Object.freeze({ ...(config.defaults || {}) }),
        operations: Object.freeze({ ...(config.operations || {}) })
    });
}

function createProtocolConfigSnapshot(pluginManager) {
    const config = pluginManager?.agentGatewayProtocolConfig ||
        pluginManager?.agentGatewayAuthConfig ||
        pluginManager?.openClawBridgeConfig?.agentGateway || {};
    return Object.freeze(getProtocolGovernanceConfig(config));
}

function createHealthSnapshot(pluginManager, knowledgeBaseManager) {
    return Object.freeze({
        pluginManagerReady: Boolean(pluginManager?.plugins && typeof pluginManager.getPlugin === 'function'),
        // 新宿主（Rust 中央存储）暴露 listDistinctDiaries；旧宿主为 listDiaryNames。
        knowledgeBaseReady: Boolean(knowledgeBaseManager
            && (typeof knowledgeBaseManager.listDiaryNames === 'function'
                || typeof knowledgeBaseManager.listDistinctDiaries === 'function'))
    });
}

function listDiariesFromHost(manager) {
    if (typeof manager?.listDiaryNames === 'function') return Promise.resolve(manager.listDiaryNames());
    if (typeof manager?.listDistinctDiaries === 'function') {
        // 新宿主 JS 侧不再持有 SQLite 句柄，日记清单走原生 API；失败降级为空清单
        // 而不是让整条召回链路抛错（显式 diaryScopes 在空清单下仍可解析）。
        return manager.listDistinctDiaries().catch((error) => {
            console.warn(`[AgentGatewayRecall] listDistinctDiaries 失败，降级返回空清单: ${error?.message || error}`);
            return [];
        });
    }
    if (!manager?.db?.prepare) return Promise.resolve([]);
    const rows = manager.db.prepare('SELECT DISTINCT diary_name FROM files ORDER BY diary_name COLLATE NOCASE').all();
    return Promise.resolve(rows.map((row) => normalizeString(row.diary_name)).filter(Boolean));
}

function getFileMetadataFromHost(manager, sourcePath) {
    if (!sourcePath) return Promise.resolve(null);
    if (typeof manager?.getOpenClawFileMetadata === 'function') {
        return Promise.resolve(manager.getOpenClawFileMetadata(sourcePath));
    }
    if (!manager?.db?.prepare) return Promise.resolve(null);
    const row = manager.db.prepare(`
        SELECT f.diary_name AS sourceDiary, f.path AS sourcePath, f.updated_at AS updatedAt,
            GROUP_CONCAT(t.name, '||') AS tags
        FROM files f
        LEFT JOIN file_tags ft ON ft.file_id = f.id
        LEFT JOIN tags t ON t.id = ft.tag_id
        WHERE f.path = ?
        GROUP BY f.id
    `).get(sourcePath);
    return Promise.resolve(row ? {
        sourceDiary: normalizeString(row.sourceDiary),
        sourcePath: normalizeString(row.sourcePath),
        updatedAt: row.updatedAt,
        tags: row.tags ? row.tags.split('||').filter(Boolean) : []
    } : null);
}

/**
 * 新宿主（Rust 中央存储）没有 JS 侧 SQLite 句柄，也没有 getOpenClawFileMetadata；
 * 文件元数据经原生 hydrateChunksByFilePaths 回填。原生行不含 updatedAt 与文件级
 * tags：时间戳由调用方按路径推导（ragItemNormalizer 已有兜底），tags 走结果自带字段。
 */
async function getFileMetadataFromNative(manager, sourcePath) {
    const normalized = normalizeString(sourcePath);
    if (!normalized) return null;
    const posix = normalized.replace(/\\/g, '/');
    const variants = [...new Set([
        posix,
        posix.replace(/\//g, '\\'),
        `/${posix}`,
        `\\${posix.replace(/\//g, '\\')}`
    ])];
    try {
        const rows = await manager.hydrateChunksByFilePaths(variants);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return null;
        return {
            sourceDiary: normalizeString(row.diaryName),
            sourcePath: normalizeString(row.sourceFile),
            updatedAt: null,
            tags: []
        };
    } catch (error) {
        console.warn(`[AgentGatewayRecall] 原生文件元数据回填失败 (${normalized}): ${error?.message || error}`);
        return null;
    }
}

function createEmbeddingBinding(knowledgeBaseManager, ragPlugin, embeddingUtils) {
    if (typeof ragPlugin?.getSingleEmbeddingCached === 'function') {
        return (text) => ragPlugin.getSingleEmbeddingCached(text);
    }
    if (typeof embeddingUtils?.getEmbeddingsBatch !== 'function') return null;
    return async (text) => {
        const [vector] = await embeddingUtils.getEmbeddingsBatch([text], {
            apiKey: knowledgeBaseManager?.config?.apiKey,
            apiUrl: knowledgeBaseManager?.config?.apiUrl,
            model: knowledgeBaseManager?.config?.model
        });
        return vector || null;
    };
}

/**
 * D1·方案A：river 原生查询失败时显式降级到 KNN 搜索并留痕（审计 + 告警日志），
 * 不向外部客户端透传上游异常。
 * 新宿主的 manager.search 内部同样走 executeNativeRiverQuery，不再是可降级的独立
 * KNN 路径；降级必须改走纯 ANN 的 searchKnn（不依赖 Memo 资产，不感知、不增强）。
 * 旧宿主无 searchKnn 时保持历史 search 调用形状（含 1.33 融合系数红线）。
 */
async function executeRiverQueryWithKnnFallback(manager, query, options = {}) {
    try {
        return await manager.executeNativeRiverQuery(query, options);
    } catch (error) {
        const diaryNames = (Array.isArray(options.diaryNames) ? options.diaryNames : [options.diaryNames])
            .map((name) => normalizeString(typeof name === 'string' ? name : ''))
            .filter(Boolean);
        const errorMessage = String(error?.message || error);
        const errorCode = error?.code || null;
        console.warn(
            `[AgentGatewayRecall] Native river query failed (${errorCode || 'UNKNOWN'}): ` +
            `${errorMessage}; degrading to KNN search.`
        );
        recallAuditLogger.logSearch('river.degraded', {
            diaryNames,
            engine: 'river',
            fallback: 'knn',
            errorCode,
            errorMessage
        });
        if (diaryNames.length === 0) {
            return { results: [], degraded: { engine: 'knn', reason: 'river_query_failed', errorCode, errorMessage } };
        }
        const fallbackK = Math.max(1, Math.floor(Number(options.topK) || 8));
        const useNativeKnn = typeof manager.searchKnn === 'function';
        const perDiaryResults = await Promise.all(diaryNames.map(async (diary) => {
            try {
                const items = useNativeKnn
                    ? await manager.searchKnn(diary, query?.vector, fallbackK)
                    : await manager.search(
                        diary, query?.vector, fallbackK,
                        Math.max(0, Number(options.sourceObservationConfig?.baseTagBoost) || 0),
                        Array.isArray(options.coreTags)
                            ? options.coreTags.map((tag) => normalizeString(tag)).filter(Boolean)
                            : [],
                        1.33, null
                    );
                return (Array.isArray(items) ? items : []).map((item) => ({
                    ...item,
                    sourceDiary: normalizeString(item?.sourceDiary || item?.diaryName) || diary
                }));
            } catch (fallbackError) {
                // 单本日记降级失败不应让整条召回中断；留痕后跳过该日记。
                console.warn(
                    `[AgentGatewayRecall] KNN 降级检索失败，跳过日记 "${diary}": ` +
                    `${fallbackError?.message || fallbackError}`
                );
                return [];
            }
        }));
        return {
            results: perDiaryResults.flat(),
            degraded: { engine: 'knn', reason: 'river_query_failed', errorCode, errorMessage }
        };
    }
}

function createRagBindings(knowledgeBaseManager, ragPlugin, embeddingUtils) {
    if (!knowledgeBaseManager && !ragPlugin) return { enabled: false, reason: 'rag_unavailable' };
    return {
        embedQuery: createEmbeddingBinding(knowledgeBaseManager, ragPlugin, embeddingUtils),
        listDiaries: () => listDiariesFromHost(knowledgeBaseManager),
        withMemoObservationScope: typeof knowledgeBaseManager?.withMemoObservationScope === 'function'
            ? (operation) => knowledgeBaseManager.withMemoObservationScope(operation)
            : null,
        // The host search API requires the historical 1.33 fusion coefficient.
        // geodesicRerank 已随上游 TagMemo/DTSC 检索退役（宿主对该选项直接抛错），
        // 此处不再转发；RiverMemo 统一管线内含重排。
        searchDiary: typeof knowledgeBaseManager?.search === 'function'
            ? (diary, vector, options = {}) => {
                if (options.geodesicRerank) {
                    console.warn('[AgentGatewayRecall] tagMemo.geodesic 已随上游 TagMemo/DTSC 退役，忽略该选项（RiverMemo 统一管线内含重排）。');
                }
                return knowledgeBaseManager.search(
                    diary, vector, options.k, options.tagBoost || 0, options.coreTags || [], 1.33
                );
            }
            : null,
        // 生产调用形状对齐 RAGDiaryPlugin 原生路径：query = { text, vector }；
        // options 含 diaryNames / preparedMemoObservation / topK / candidateK / coreTags /
        // supplementalQueryVectors / hybridPlan / sourceObservationConfig。
        // 失败降级（D1）在绑定层包装：river 抛错 → KNN 回退 + 审计留痕。
        riverQuery: typeof knowledgeBaseManager?.executeNativeRiverQuery === 'function'
            ? (query, options = {}) => executeRiverQueryWithKnnFallback(knowledgeBaseManager, query, options)
            : null,
        // M3.S3：BM25 文件候选（生产端打法，Plugin/RAGDiaryPlugin 的稀疏召回控制面），
        // 融入 river 查询 hybridPlan.fileCandidates；旧宿主无该能力时保持 null。
        getBM25FileCandidates: typeof ragPlugin?._getBM25FileCandidates === 'function'
            ? (diaries, queryText, limit, mode, bm25Weight) => ragPlugin._getBM25FileCandidates(
                diaries, queryText, '', limit, mode, bm25Weight
            )
            : null,
        enhanceSemanticGroups: ragPlugin?.semanticGroups?.detectAndActivateGroups &&
            ragPlugin?.semanticGroups?.getEnhancedVector
            ? async (query, vector) => {
                const groups = ragPlugin.semanticGroups.detectAndActivateGroups(query);
                const enhanced = await ragPlugin.semanticGroups.getEnhancedVector(query, groups, vector);
                return { groups, vector: Array.isArray(enhanced) && enhanced.length ? enhanced : vector };
            }
            : null,
        applyTagBoost: typeof knowledgeBaseManager?.applyTagBoostAsync === 'function'
            // 原生 Memo 资产发布后同步 applyTagBoost 已退休（JS graph runtime），
            // 必须走异步统一门面；旧宿主缺少异步接口时才回退。
            // queryText 必须透传：applyTagBoostAsync 内部构造 preparedMemoObservation 时
            // 以其做标签激活 sensing，缺文本会让复用该观测的 river 查询路由失真。
            ? (vector, weight, options = {}) => knowledgeBaseManager.applyTagBoostAsync(
                new Float32Array(vector),
                weight,
                Array.isArray(options.coreTags) ? options.coreTags : [],
                typeof options.coreBoostFactor === 'number' && Number.isFinite(options.coreBoostFactor)
                    ? options.coreBoostFactor
                    : 1.33,
                { queryText: options.queryText || '' }
            )
            : typeof knowledgeBaseManager?.applyTagBoost === 'function'
                ? (vector, weight) => knowledgeBaseManager.applyTagBoost(new Float32Array(vector), weight)
                : null,
        parseTimeRanges: typeof ragPlugin?.timeParser?.parse === 'function'
            ? (query) => ragPlugin.timeParser.parse(query)
            : null,
        getTimeRangeFilePaths: typeof ragPlugin?._getTimeRangeFilePaths === 'function'
            ? (diary, range) => ragPlugin._getTimeRangeFilePaths(diary, range)
            : null,
        getChunksByFilePaths: typeof knowledgeBaseManager?.getChunksByFilePaths === 'function'
            ? (paths) => knowledgeBaseManager.getChunksByFilePaths(paths)
            : null,
        cosineSimilarity: typeof ragPlugin?.cosineSimilarity === 'function'
            ? (left, right) => ragPlugin.cosineSimilarity(left, right)
            : null,
        deduplicateResults: typeof knowledgeBaseManager?.deduplicateResults === 'function'
            ? (items, vector) => knowledgeBaseManager.deduplicateResults(items, vector)
            : null,
        rerank: typeof ragPlugin?._rerankDocuments === 'function'
            ? (query, items, k, options) => ragPlugin._rerankDocuments(query, items, k, options)
            : null,
        getFileMetadata: typeof knowledgeBaseManager?.getOpenClawFileMetadata === 'function' || knowledgeBaseManager?.db?.prepare
            ? (sourcePath) => getFileMetadataFromHost(knowledgeBaseManager, sourcePath)
            : typeof knowledgeBaseManager?.hydrateChunksByFilePaths === 'function'
                ? (sourcePath) => getFileMetadataFromNative(knowledgeBaseManager, sourcePath)
                : null,
        getDiaryContent: typeof ragPlugin?.getDiaryContent === 'function'
            ? (diary) => ragPlugin.getDiaryContent(diary)
            : null,
        getConceptVectors: ragPlugin?.enhancedVectorCache ? (diaries) => {
            const cache = ragPlugin?.enhancedVectorCache;
            return diaries.flatMap((diary) => {
                const value = cache instanceof Map ? cache.get(diary) : cache[diary];
                if (Array.isArray(value)) return [value];
                if (value && Array.isArray(value.vector)) return [value.vector];
                return [];
            });
        } : null,
        processMessages: typeof ragPlugin?.processMessages === 'function'
            ? (...args) => ragPlugin.processMessages(...args)
            : null
    };
}

function createAgentDirectoryBindings(pluginManager, agentManager, ragRetrieverPort) {
    if (!agentManager) return {};
    return {
        async ensureLoaded() {
            if (agentManager.agentMap instanceof Map && agentManager.agentMap.size === 0) {
                await agentManager.loadMap?.();
            }
            if (typeof agentManager.getAllAgentFiles === 'function') await agentManager.getAllAgentFiles();
            else if (Array.isArray(agentManager.agentFiles) && !agentManager.agentFiles.length) {
                await agentManager.scanAgentFiles?.();
            }
        },
        listAgents: () => Array.from(agentManager.agentMap?.entries?.() || [])
            .map(([alias, sourceFile]) => ({ alias, sourceFile })),
        isAgent: (agentId) => Boolean(agentManager.isAgent?.(agentId)),
        getAgentPrompt: (agentId) => agentManager.getAgentPrompt(agentId),
        getAgentSourcePath: (agentId) => {
            const sourceFile = agentManager.agentMap?.get?.(agentId) || '';
            const agentDir = normalizeString(agentManager.agentDir) || path.join(__dirname, '..', '..', '..', 'Agent');
            return { sourceFile, absoluteSourcePath: path.join(agentDir, String(sourceFile).replace(/\//g, path.sep)) };
        },
        renderPrompt: createHostPromptRenderer(
            pluginManager,
            ragRetrieverPort,
            pluginManager.agentRegistryRenderPrompt
        )
    };
}

function bindVcpPorts(pluginManager, options = {}) {
    const knowledgeBaseManager = options.knowledgeBaseManager === undefined
        ? (pluginManager.vectorDBManager || pluginManager.knowledgeBaseManager ||
            pluginManager.openClawBridge?.knowledgeBaseManager || null)
        : options.knowledgeBaseManager;
    const ragPlugin = options.ragPlugin === undefined
        ? (pluginManager.messagePreprocessors?.get?.('RAGDiaryPlugin') ||
            pluginManager.openClawBridge?.ragPlugin || null)
        : options.ragPlugin;
    let embeddingUtils = options.embeddingUtils || null;
    if (!embeddingUtils && knowledgeBaseManager && !ragPlugin?.getSingleEmbeddingCached) {
        try { embeddingUtils = require('../../../EmbeddingUtils'); } catch (_error) { embeddingUtils = null; }
    }
    const ragRetriever = createRagRetrieverPort(createRagBindings(knowledgeBaseManager, ragPlugin, embeddingUtils));
    // M4.S1：冷知识库管理器（TDBKnowledgeManager，宿主经 Plugin.js 注入）。
    // 缺失时端口整体不可用（optional），既有能力不受影响。
    const tdbKnowledgeManager = options.tdbKnowledgeManager === undefined
        ? (pluginManager.tdbKnowledgeManager ||
            pluginManager.openClawBridge?.tdbKnowledgeManager || null)
        : options.tdbKnowledgeManager;
    const agentManager = options.agentManager || pluginManager.agentManager || defaultAgentManager;
    const ports = {
        ragRetriever,
        diaryStore: createDiaryStorePort({
            invoke: typeof pluginManager.processToolCall === 'function'
                ? (...args) => pluginManager.processToolCall('DailyNote', ...args)
                : null,
            getWriter: () => {
                const plugin = pluginManager.getPlugin?.('DailyNote') || pluginManager.plugins?.get?.('DailyNote');
                return plugin ? { name: 'DailyNote', executionMode: 'tool' } : null;
            }
        }),
        toolInvoker: createToolInvokerPort({
            invoke: typeof pluginManager.processToolCall === 'function'
                ? (...args) => pluginManager.processToolCall(...args)
                : null,
            getTool: (name) => pluginManager.getPlugin?.(name) || pluginManager.plugins?.get?.(name) || null,
            requiresApproval: (name) => Boolean(pluginManager.toolApprovalManager?.shouldApprove?.(name)),
            listTools: () => Array.from(pluginManager.plugins?.values?.() || [])
        }),
        agentDirectory: createAgentDirectoryPort(
            createAgentDirectoryBindings(pluginManager, agentManager, ragRetriever)
        ),
        llmCompletion: createLlmCompletionPort({
            async complete(config, payload) {
                // 单次调用超时：调用方可用 config.timeoutMs 覆盖（forge 大调用
                // 缺省 180s，见 resolveForgeLlmConfig）；未指定时保持 60s
                // （recall/AIMemo 等短调用，2026-10-14）。
                const requestedTimeout = Number(config?.timeoutMs);
                const timeout = Number.isFinite(requestedTimeout) && requestedTimeout > 0
                    ? Math.floor(requestedTimeout)
                    : 60000;
                return axios.post(`${config.url}v1/chat/completions`, payload, {
                    headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
                    timeout
                });
            }
        }),
        knowledgeStore: tdbKnowledgeManager &&
            typeof tdbKnowledgeManager.search === 'function' &&
            typeof tdbKnowledgeManager.listLibraries === 'function'
            ? createKnowledgeStorePort({
                search: (queryText, searchOptions = {}) => tdbKnowledgeManager.search(queryText, searchOptions),
                listLibraries: () => tdbKnowledgeManager.listLibraries(),
                // 索引就绪闸门（试岗开考前检查）：未消化摄取项数，能力可选
                ...(typeof tdbKnowledgeManager.pendingIngestCount === 'function'
                    ? { pendingIngestCount: () => tdbKnowledgeManager.pendingIngestCount() }
                    : {}),
                // §3.6.1 合取条件需要 initializationState==compatible；缺状态能力
                // 时消费方按未知 fail closed。
                ...(typeof tdbKnowledgeManager.getInitializationStatus === 'function'
                    ? { getInitializationStatus: () => tdbKnowledgeManager.getInitializationStatus() }
                    : {})
            })
            : createKnowledgeStorePort({ enabled: false, reason: 'tdb_knowledge_unavailable', optional: true }),
        configuration: Object.freeze({
            rag: createRagConfigSnapshot(pluginManager),
            policy: createPolicyConfigSnapshot(pluginManager),
            operability: createOperabilityConfigSnapshot(pluginManager),
            protocol: createProtocolConfigSnapshot(pluginManager),
            health: createHealthSnapshot(pluginManager, knowledgeBaseManager)
        })
    };
    return Object.freeze(ports);
}

function assertVcpHostReady(pluginManager) {
    if (!pluginManager?.plugins || !(pluginManager.plugins instanceof Map)) {
        throw new Error('[AgentGatewayBootstrap] plugin host is not ready: plugins are not loaded');
    }
    // 与 bindVcpPorts 的回退顺序保持一致：宿主未挂载时回退到 agentManager 单例
    if (!pluginManager.agentManager && !defaultAgentManager) {
        throw new Error('[AgentGatewayBootstrap] plugin host is not ready: agentManager is unavailable');
    }
}

function adaptLegacyGatewayDeps(deps = {}) {
    if (deps.ports) return deps;
    if (!deps.pluginManager) return deps;
    const legacyContext = deps.contextRuntimeService;
    const legacyManager = legacyContext?.getKnowledgeBaseManager?.(deps.pluginManager);
    const legacyKnowledgeBaseManager = legacyManager && typeof legacyManager.search !== 'function'
        ? Object.assign(Object.create(legacyManager), {
            search() {
                const error = new Error('Knowledge base search is unavailable in this legacy fixture');
                error.code = 'AGW_CAPABILITY_UNAVAILABLE';
                throw error;
            }
        })
        : legacyManager;
    const legacyBindings = legacyContext ? {
        knowledgeBaseManager: legacyKnowledgeBaseManager,
        ragPlugin: legacyContext.getRagPlugin?.(deps.pluginManager),
        ...(deps.portBindings || {})
    } : deps.portBindings;
    const ports = bindVcpPorts(deps.pluginManager, legacyBindings);
    return {
        ...deps,
        ports,
        ragRetrieverPort: deps.ragRetrieverPort || ports.ragRetriever,
        diaryStorePort: deps.diaryStorePort || ports.diaryStore,
        toolInvokerPort: deps.toolInvokerPort || ports.toolInvoker,
        agentDirectoryPort: deps.agentDirectoryPort || ports.agentDirectory,
        llmCompletionPort: deps.llmCompletionPort || ports.llmCompletion,
        ragConfig: deps.ragConfig || ports.configuration.rag,
        policyConfig: deps.policyConfig || ports.configuration.policy,
        operabilityConfig: deps.operabilityConfig || ports.configuration.operability,
        protocolConfig: deps.protocolConfig || ports.configuration.protocol
    };
}

module.exports = {
    adaptLegacyGatewayDeps,
    assertVcpHostReady,
    bindVcpPorts,
    createRagBindings,
    createRagConfigSnapshot,
    createPolicyConfigSnapshot,
    createOperabilityConfigSnapshot,
    createProtocolConfigSnapshot,
    createHealthSnapshot
};
