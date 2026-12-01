'use strict';

const { runOperation, OPERATIONS } = require('../lib/client');

module.exports = function (RED) {
  function DeapiNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.configNode = RED.nodes.getNode(config.deapi);
    node.operation = config.operation || 'generate-image';
    node.model = config.model || '';
    node.prompt = config.prompt || '';
    node.output = config.output || 'auto';
    node.timeout = Number(config.timeout) > 0 ? Number(config.timeout) : 600;
    // Chat (LLM) settings. Empty values are not sent, so the model's own defaults apply.
    node.system = config.system || '';
    const chatParams = {};
    if (config.temperature !== undefined && String(config.temperature).trim() !== '' && Number.isFinite(Number(config.temperature))) {
      chatParams.temperature = Number(config.temperature);
    }
    if (Number(config.maxTokens) > 0) chatParams.max_tokens = Math.floor(Number(config.maxTokens));
    if (config.reasoningEffort) chatParams.reasoning_effort = config.reasoningEffort;
    if (config.responseFormat === 'json') chatParams.response_format = { type: 'json_object' };
    // Web search / page contents settings. Unset values are not sent, so the API defaults apply.
    const webSettings = {
      mode: config.webMode || undefined,
      limit: Number(config.webLimit) > 0 ? Number(config.webLimit) : undefined,
      onlyDomains: String(config.webDomains || '').split(/[\s,]+/).filter(Boolean),
      text: Boolean(config.webText),
      excerpts: Boolean(config.webExcerpts),
      summary: Boolean(config.webSummary),
    };
    let staticParams = {};
    if (config.params && config.params.trim()) {
      try {
        staticParams = JSON.parse(config.params);
      } catch (err) {
        node.error(`Extra parameters are not valid JSON: ${err.message}`);
      }
    }

    if (!node.configNode) {
      node.status({ fill: 'red', shape: 'ring', text: 'missing deAPI config' });
    }

    let active = 0;
    node.on('input', async (msg, send, done) => {
      send = send || function () { node.send.apply(node, arguments); };
      done = done || function (err) { if (err) node.error(err, msg); };

      if (!node.configNode) {
        done(new Error('Select or create a deAPI config node with your API key'));
        return;
      }
      const operation = msg.operation && OPERATIONS[msg.operation] ? msg.operation : node.operation;
      const msgParams = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const isChat = Boolean(OPERATIONS[operation] && OPERATIONS[operation].oai);
      const isWeb = Boolean(OPERATIONS[operation] && OPERATIONS[operation].web);

      active += 1;
      node.status({ fill: 'blue', shape: 'dot', text: `${operation}: ${(OPERATIONS[operation] || {}).sync ? 'transcribing' : isWeb ? 'running' : 'submitting'}` });
      try {
        const result = await runOperation(
          node.configNode.getClient(),
          operation,
          {
            payload: msg.payload,
            model: msg.model || node.model || undefined,
            prompt: msg.prompt || node.prompt || undefined,
            params: isChat ? { ...chatParams, ...staticParams, ...msgParams } : { ...staticParams, ...msgParams },
            filename: msg.filename,
            system: msg.system !== undefined ? msg.system : node.system || undefined,
            web: webSettings,
          },
          {
            output: msg.output || node.output,
            timeoutMs: node.timeout * 1000,
            onProgress: (job) => {
              const pct = typeof job.progress === 'number' ? ` ${Math.round(job.progress)}%` : '';
              node.status({ fill: 'blue', shape: 'ring', text: `${operation}: ${job.status || 'processing'}${pct}` });
            },
          },
        );
        msg.payload = result.payload;
        if (result.contentType) msg.contentType = result.contentType;
        msg.deapi = {
          operation,
          model: result.model,
          requestId: result.requestId,
          resultUrl: result.job.result_url || null,
          price: result.job.price || null,
        };
        if (result.details) msg.deapi.transcript = result.details;
        if (result.chat) msg.deapi.chat = result.chat;
        let doneText = `${operation}: done`;
        if (isWeb) {
          msg.deapi.cost = result.cost;
          delete msg.deapi.resultUrl;
          delete msg.deapi.model;
          const pages = Array.isArray(result.payload) ? result.payload : [];
          if (operation === 'web-contents') doneText = `${operation}: ${pages.filter((p) => p && p.status === 'ok').length}/${pages.length} pages read`;
          else doneText = `${operation}: ${pages.length} results`;
        }
        active -= 1;
        node.status(active > 0 ? { fill: 'blue', shape: 'dot', text: `${active} running` } : { fill: 'green', shape: 'dot', text: doneText });
        send(msg);
        done();
      } catch (err) {
        active -= 1;
        node.status({ fill: 'red', shape: 'ring', text: err.status || err.message.slice(0, 60) });
        msg.deapi = { operation, error: err.message, requestId: err.job ? err.job.request_id : undefined };
        done(err);
      }
    });

    node.on('close', () => {
      node.status({});
    });
  }

  RED.nodes.registerType('deapi', DeapiNode);
};
