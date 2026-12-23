'use strict';

const { TredyeFlowService } = require('./service/flow-service');
const { ZerodhaMcpClient } = require('./zerodha/mcp-client');
const {
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
} = require('./engine/orderblock-ranking');

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const service = new TredyeFlowService({
    demo: args.has('--demo'),
    dryRun: args.has('--dry-run'),
  });
  service.start().catch(err => {
    console.error('Fatal error starting Tredye Flow Alerts:', err);
    process.exit(1);
  });

  // launchd restarts send SIGTERM: close the broker feeds properly first (a socket that is just
  // dropped can keep counting against the broker's connection limit), then exit within a second
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      try {
        service.stop();
      } catch (err) {
        console.error('Error during shutdown:', err.message);
      }
      setTimeout(() => process.exit(0), 1000);
    });
  }
}

module.exports = {
  TredyeFlowService,
  ZerodhaMcpClient,
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
};
