/**
 * Service network reference collection utilities.
 */
import type { ServiceDef } from "./types.ts";

export interface ServiceNetworkRef {
  serviceName: string;
  networkName: string;
}

/**
 * Collect explicit service network references from list and map syntax.
 *
 * Services without a `networks` property use Compose's implicit default
 * network and are intentionally omitted.
 */
export function collectAllServiceNetworkRefs(
  services?: Record<string, ServiceDef>,
): ServiceNetworkRef[] {
  if (!services) return [];

  const refs: ServiceNetworkRef[] = [];
  for (const [serviceName, service] of Object.entries(services)) {
    const networks = service.networks;
    if (Array.isArray(networks)) {
      for (const network of networks) {
        if (typeof network === "string") {
          refs.push({ serviceName, networkName: network });
        }
      }
    } else if (networks && typeof networks === "object") {
      for (const networkName of Object.keys(networks)) {
        refs.push({ serviceName, networkName });
      }
    }
  }

  return refs;
}
