import { summarizeCapabilities } from "../../../vu-moodle-connector/src/capabilities.js";
import { discoverCandidateReadSurfaces } from "../../../vu-moodle-connector/src/candidate-surfaces.js";

export function createMoodleCapabilitiesAdapter({ client, account, now = Date.now }) {
  if (!client || typeof client.getSiteInfo !== "function") {
    throw new TypeError("Moodle client with site-info read is required");
  }
  if (!account) throw new TypeError("Moodle account identifier is required");

  return Object.freeze({
    sourceType: "vu_moodle",
    sourceAccount: account,
    readOnly: true,
    async read() {
      const observedUnix = Math.floor(now() / 1000);
      const site = await client.getSiteInfo();
      const readiness = summarizeCapabilities(site);
      const candidateReadSurfaces = discoverCandidateReadSurfaces(site);
      return {
        complete: true,
        cursor: { observed_unix: observedUnix },
        items: [{
          entityType: "source_capability_snapshot",
          entityKey: account,
          payload: {
            siteUrl: site?.siteurl || null,
            release: site?.release || null,
            language: site?.lang || null,
            status: readiness.status,
            advertisedFunctionList: readiness.advertised_function_list,
            requiredFunctionCount: readiness.required_function_count,
            supportedFunctions: readiness.supported_functions,
            unavailableFunctions: readiness.unavailable_functions,
            capabilities: readiness.capabilities,
            candidateReadSurfaces,
            note: readiness.note || null,
          },
          evidence: {
            connector: "vu-moodle-connector",
            connectorVersion: "0.1.12",
            moodleFunction: "core_webservice_get_site_info",
            candidateDiscoveryOnly: true,
          },
        }],
      };
    },
  });
}
