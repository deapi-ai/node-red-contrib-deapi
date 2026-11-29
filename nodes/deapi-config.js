'use strict';

const { DeapiClient, OPERATIONS } = require('../lib/client');

module.exports = function (RED) {
  function DeapiConfigNode(config) {
    RED.nodes.createNode(this, config);
    this.name = config.name;
    this.baseUrl = config.baseUrl || undefined;
    this.oaiBaseUrl = config.oaiBaseUrl || undefined;
    this.getClient = () => {
      if (!this.client) {
        this.client = new DeapiClient({ apiKey: this.credentials && this.credentials.apiKey, baseUrl: this.baseUrl, oaiBaseUrl: this.oaiBaseUrl });
      }
      return this.client;
    };
  }

  RED.nodes.registerType('deapi-config', DeapiConfigNode, {
    credentials: {
      apiKey: { type: 'password' },
    },
  });

  // Model list for the editor dropdown. Only works for a deployed config node (credentials live on the server).
  RED.httpAdmin.get('/deapi/models/:configId', RED.auth.needsPermission('flows.read'), async (req, res) => {
    const configNode = RED.nodes.getNode(req.params.configId);
    if (!configNode || !configNode.getClient) {
      res.status(404).json({ error: 'Deploy the deAPI config node first to load the model list.' });
      return;
    }
    const op = OPERATIONS[req.query.operation];
    if (op && op.suggestions) {
      res.json(op.suggestions.map((slug) => ({ slug, name: slug })));
      return;
    }
    try {
      if (op && op.web) {
        // Web operations take no model.
        res.json([]);
        return;
      }
      if (op && op.oai) {
        const chatModels = await configNode.getClient().listChatModels();
        res.json(chatModels.map((m) => ({ slug: m.id, name: m.id })));
        return;
      }
      const models = await configNode.getClient().listModels();
      // Async transcription accepts every *2text audio type except the synchronous one, which has its own operation.
      const matches = (t) => t === op.inference || (op.inference === 'audio_file2text' && /2text$/.test(t) && t !== 'audio_sync2text');
      const filtered = op ? models.filter((m) => (m.inference_types || []).some(matches)) : models;
      res.json(filtered.map((m) => ({ slug: m.slug, name: m.name || m.slug })));
    } catch (err) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });
};
