/**
 * Stack generation pipeline — the core of `stackctl generate`.
 *
 * Orchestrates discovery, loading, merging, transforming, and serialising
 * compose files into canonical Swarm-ready stack files.
 */
import { stringify as stringifyYaml } from "@std/yaml";
import { join } from "@std/path";
import { ensureDir } from "@std/fs/ensure-dir";
import { discoverComposeFiles } from "./discover.ts";
import { loadCompose, loadFragment } from "./load.ts";
import { composeDeepMerge } from "./merge.ts";
import { applyOverrides } from "./override.ts";
import {
  applyLoggingDefaults,
  rewriteBindMountPaths,
  rewriteEnvFile,
  stripComposeOnlyKeys,
} from "./transform.ts";
import { collectAllNamedVolumes } from "./volumes.ts";
import { collectAllServiceNetworkRefs } from "./networks.ts";
import type { ComposeData, ServiceDef } from "./types.ts";
import type { OverrideEntry } from "../config/types.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GenerateOptions {
  /** Stack names to generate (undefined = all discovered). */
  stacks?: string[];
  /** Repository root path. */
  repoRoot: string;
  /** Output directory for generated stacks (default: <repoRoot>/stacks). */
  outputDir?: string;
  /** Whether this is a dry run (no files written). */
  dryRun?: boolean;
  /** Optional override files to apply after source composition. */
  overrides?: (OverrideEntry | string)[];
  /** Extra directories to skip during discovery (from stack.skipDirectories). */
  skipDirs?: string[];
  /** Physical name for the generated external default network. */
  networkName: string;
}

export interface GenerateResult {
  /** Map of stack name -> YAML string content. */
  generated: Record<string, string>;
  /** Warnings encountered (non-fatal). */
  warnings: string[];
  /** Errors encountered (non-fatal — some stacks may still succeed). */
  errors: string[];
  /** Files that were (or would be) written. */
  files: string[];
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Generate canonical Swarm stack files from per-service Compose sources.
 */
export async function generateStacks(
  options: GenerateOptions,
): Promise<GenerateResult> {
  const outputDir = options.outputDir ?? join(options.repoRoot, "stacks");
  const result: GenerateResult = {
    generated: {},
    warnings: [],
    errors: [],
    files: [],
  };

  // 1. Discover all compose files
  const discovery = await discoverComposeFiles({
    repoRoot: options.repoRoot,
    skipDirs: options.skipDirs,
  });

  for (const err of discovery.errors) {
    result.warnings.push(`Discovery error at ${err.path}: ${err.message}`);
  }

  // 2. Determine which stacks to generate
  const targetStacks = options.stacks ?? Object.keys(discovery.stacks);

  if (targetStacks.length === 0) {
    result.warnings.push("No stacks discovered");
    return result;
  }

  if (typeof options.networkName !== "string" || options.networkName.trim() === "") {
    for (const stackName of targetStacks) {
      result.errors.push(`Stack "${stackName}": networkName is required`);
    }
    return result;
  }

  // 3. Ensure output directory exists
  if (!options.dryRun) {
    await ensureDir(outputDir);
  }

  // 4. Generate each stack
  for (const stackName of targetStacks) {
    try {
      const composePaths = discovery.stacks[stackName];
      if (!composePaths || composePaths.length === 0) {
        result.errors.push(`Stack "${stackName}": No compose files found`);
        continue;
      }

      const output = await generateSingleStack(
        stackName,
        composePaths,
        options.repoRoot,
        options.networkName,
        options.overrides,
      );

      result.generated[stackName] = output;

      const outPath = join(outputDir, `${stackName}.yml`);
      if (options.dryRun) {
        result.files.push(outPath);
      } else {
        await Deno.writeTextFile(outPath, output);
        result.files.push(outPath);
      }
    } catch (err: unknown) {
      const reasons = err instanceof StackValidationError
        ? err.reasons
        : [err instanceof Error ? err.message : String(err)];
      for (const reason of reasons) {
        result.errors.push(`Stack "${stackName}": ${reason}`);
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Single-stack generation
// ---------------------------------------------------------------------------

async function generateSingleStack(
  _stackName: string,
  composePaths: string[],
  repoRoot: string,
  networkName: string,
  overrides?: (OverrideEntry | string)[],
): Promise<string> {
  // 1. Load all compose files + fragments
  const sources = await Promise.all(
    composePaths.map(async (path) => {
      const composeDir = path.substring(0, path.lastIndexOf("/"));
      const { data } = await loadCompose(path);
      const fragment = await loadFragment(composeDir);
      return { composePath: path, composeDir, data, fragment };
    }),
  );

  // 2. Merge: combine data + fragment per-source, normalize paths against the
  //    source's own composeDir, then merge all sources together.
  //
  //    Path provenance policy: `env_file` and relative bind-mount paths are
  //    resolved against the directory of the compose file that declared them
  //    (the same rule Docker Compose applies), BEFORE any cross-source merge.
  //    This prevents one source's paths leaking into another source's
  //    services. Absolute paths and named volumes are preserved as-is.
  //    Generated output is always repo-root-relative for surviving paths.
  let merged: ComposeData = {};
  for (const src of sources) {
    let combined = composeDeepMerge(src.data, src.fragment);
    if (combined.services) {
      const normalized: Record<string, ServiceDef> = {};
      for (const [svcName, svc] of Object.entries(combined.services)) {
        let t = rewriteEnvFile(svc, src.composeDir, repoRoot);
        t = rewriteBindMountPaths(t, src.composeDir, repoRoot);
        normalized[svcName] = t;
      }
      combined = { ...combined, services: normalized };
    }
    merged = composeDeepMerge(merged, combined);
  }

  // 2b. Apply override files (Docker Compose override merge semantics)
  if (overrides?.length) {
    merged = await applyOverrides(merged, overrides, repoRoot);
  }

  // 3. Transform services.
  //    Source paths were already normalized in step 2; re-running the path
  //    rewrites against repoRoot is idempotent for them and normalizes any
  //    relative paths introduced by overrides deterministically relative to
  //    repoRoot (absolute paths and named volumes remain untouched).
  if (merged.services) {
    const transformed: Record<string, ServiceDef> = {};
    for (const [svcName, svc] of Object.entries(merged.services)) {
      let t = stripComposeOnlyKeys(svc);
      t = applyLoggingDefaults(t);
      t = rewriteEnvFile(t, repoRoot, repoRoot);
      t = rewriteBindMountPaths(t, repoRoot, repoRoot);
      transformed[svcName] = t;
    }
    merged = { ...merged, services: transformed };
  }

  // 4. Collect named volumes
  const namedVolumes = collectAllNamedVolumes(merged.services);

  // 5. Assemble output structure
  const output: Record<string, unknown> = {};

  // Services
  if (merged.services && Object.keys(merged.services).length > 0) {
    output.services = merged.services;
  }

  // Networks
  const preservedNetworks: Record<string, unknown> = {};
  for (const [name, declaration] of Object.entries(merged.networks ?? {})) {
    if (name !== "default") preservedNetworks[name] = declaration;
  }
  const outputNetworks = {
    ...preservedNetworks,
    default: {
      name: networkName,
      external: true,
    },
  };
  output.networks = outputNetworks;

  const networkErrors: string[] = [];
  const serviceNetworkRefs = collectAllServiceNetworkRefs(merged.services);
  for (const [serviceName, service] of Object.entries(merged.services ?? {})) {
    const hasExplicitNetworks = Object.prototype.hasOwnProperty.call(service, "networks");
    if (service.network_mode !== undefined && hasExplicitNetworks) {
      networkErrors.push(
        `Service ${serviceName} declares both network_mode and networks; ` +
          "these are mutually exclusive in Docker Compose.",
      );
    }
  }

  const declaredNetworks = new Set(Object.keys(outputNetworks));
  for (const ref of serviceNetworkRefs) {
    if (!declaredNetworks.has(ref.networkName)) {
      networkErrors.push(
        `Service ${ref.serviceName} references undeclared network "${ref.networkName}".`,
      );
    }
  }
  if (networkErrors.length > 0) {
    throw new StackValidationError(networkErrors);
  }

  // Volumes (only if named volumes exist)
  if (namedVolumes.length > 0) {
    const volumes: Record<string, unknown> = {};
    for (const name of namedVolumes) {
      volumes[name] = { external: true };
    }
    output.volumes = volumes;
  }

  // 6. Serialise to YAML
  const header = "# Generated by stackctl generate — do not edit manually.\n";
  const body = stringifyYaml(output, {
    indent: 2,
    lineWidth: 120,
    noRefs: true,
  } as Record<string, unknown>);
  return header + body;
}

class StackValidationError extends Error {
  constructor(readonly reasons: string[]) {
    super(reasons.join(" "));
    this.name = "StackValidationError";
  }
}
