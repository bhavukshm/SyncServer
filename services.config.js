const { LogseqAdapter } = require("./services/logseq");
const { NotesAdapter } = require("./services/notes");

/**
 * Register sync services here.
 * Adding a new service only requires adding an entry below and listing it in ENABLED_SERVICES.
 */
const SERVICE_FACTORIES = {
  logseq: (config) => new LogseqAdapter(config),
  notes: (config) => new NotesAdapter(config),
};

function loadServices(config) {
  const registry = new Map();
  for (const name of config.enabledServices) {
    const factory = SERVICE_FACTORIES[name];
    if (!factory) {
      console.warn(`[sync-gateway] Unknown service '${name}' in ENABLED_SERVICES; skipping.`);
      continue;
    }
    registry.set(name, factory(config));
  }
  return registry;
}

module.exports = { SERVICE_FACTORIES, loadServices };
