import { assertEquals } from "@std/assert";
import { collectAllServiceNetworkRefs } from "./networks.ts";

Deno.test("collectAllServiceNetworkRefs: collects list and map syntax", () => {
  assertEquals(
    collectAllServiceNetworkRefs({
      web: { networks: ["frontend", "backend"] },
      api: { networks: { backend: {}, "metrics-net": null } },
      worker: { image: "busybox" },
    }),
    [
      { serviceName: "web", networkName: "frontend" },
      { serviceName: "web", networkName: "backend" },
      { serviceName: "api", networkName: "backend" },
      { serviceName: "api", networkName: "metrics-net" },
    ],
  );
});

Deno.test("collectAllServiceNetworkRefs: absent networks use implicit default", () => {
  assertEquals(collectAllServiceNetworkRefs({ web: { image: "nginx" } }), []);
});
