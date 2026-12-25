import fs from 'node:fs';
import {
  ensureAgyReady,
  getConversationMetadata,
  newConversation,
  sendMessage,
} from '../agentapi.mjs';

function extractModelFromMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') {
    return '';
  }
  const queue = [metadata];
  const visited = new Set();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) {
      continue;
    }
    visited.add(cur);
    for (const key of ['model', 'modelName', 'model_name', 'modelId', 'model_id']) {
      if (typeof cur[key] === 'string' && cur[key].trim()) {
        return cur[key].trim();
      }
    }
    for (const val of Object.values(cur)) {
      if (val && typeof val === 'object') {
        queue.push(val);
      }
    }
  }
  return '';
}

export function resolveAgyActualModel(requestedModel, metadata = null) {
  const fromMeta = extractModelFromMetadata(metadata);
  if (fromMeta) {
    return fromMeta;
  }
  const req = String(requestedModel || '').trim();
  if (req) {
    return `requested:${req} (unverified)`;
  }
  return 'agy-default';
}

export const agyRunner = {
  name: 'agy',
  asyncCompletion: true,

  async execute(job = {}, deps = {}) {
    const fsImpl = deps.fs ?? fs;
    const ensureAgyReadyFn = deps.ensureAgyReady ?? ensureAgyReady;
    const newConversationFn = deps.newConversation ?? newConversation;
    const sendMessageFn = deps.sendMessage ?? sendMessage;
    const getConversationMetadataFn = deps.getConversationMetadata ?? getConversationMetadata;

    await ensureAgyReadyFn(deps);

    const requestedModel = String(job.model || job.expectedModel || '').trim();
    let conversationId = String(job.conversationId || '').trim();

    if (conversationId) {
      const msgOpts = { conversationId, content: job.prompt };
      if (job.title) {
        msgOpts.title = job.title;
      }
      await sendMessageFn(msgOpts, deps);
    } else {
      const convOpts = { prompt: job.prompt, title: job.title };
      if (requestedModel) {
        convOpts.model = requestedModel;
      }
      if (job.workspace && fsImpl.existsSync(job.workspace)) {
        convOpts.cwd = job.workspace;
      }
      const created = await newConversationFn(convOpts, deps);
      conversationId = created?.conversationId ? String(created.conversationId).trim() : '';
    }

    let metadata = null;
    if (conversationId && deps.probeMetadataOnDispatch) {
      try {
        metadata = await getConversationMetadataFn(conversationId, deps);
      } catch {
        metadata = null;
      }
    }

    return {
      conversationId,
      actualRunner: 'agy',
      actualModel: resolveAgyActualModel(requestedModel, metadata),
      status: 'running',
    };
  },

  async resume(job = {}, followUpPrompt, deps = {}) {
    const ensureAgyReadyFn = deps.ensureAgyReady ?? ensureAgyReady;
    const sendMessageFn = deps.sendMessage ?? sendMessage;
    const conversationId = String(job.conversationId || '').trim();
    if (!conversationId) {
      throw new Error('agyRunner.resume requires conversationId');
    }

    await ensureAgyReadyFn(deps);
    const res = await sendMessageFn(
      {
        conversationId,
        content: followUpPrompt,
        ...(job.title ? { title: job.title } : {}),
      },
      deps,
    );

    return {
      conversationId,
      actualRunner: 'agy',
      actualModel: job.actualModel || resolveAgyActualModel(job.model || job.expectedModel || ''),
      status: 'running',
      stdout: res?.stdout ?? '',
    };
  },

  async startHandoffContinuation({ prompt, title, model, workspace } = {}, deps = {}) {
    const fsImpl = deps.fs ?? fs;
    const ensureAgyReadyFn = deps.ensureAgyReady ?? ensureAgyReady;
    const newConversationFn = deps.newConversation ?? newConversation;
    await ensureAgyReadyFn(deps);

    const convOpts = {
      prompt,
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(workspace && fsImpl.existsSync(workspace) ? { cwd: workspace } : {}),
    };
    const created = await newConversationFn(convOpts, deps);
    const conversationId = created?.conversationId ? String(created.conversationId).trim() : '';
    if (!conversationId) {
      throw new Error('startHandoffContinuation failed: agentapi did not return a conversationId');
    }
    return {
      conversationId,
      stdout: created?.stdout ?? '',
    };
  },
};
