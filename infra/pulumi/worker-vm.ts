// R8COST.1 (ADR-140) — the VM worker's pure pieces: the COS startup script, the two metadata
// renderers it reads, and the runtime-aware log selectors monitoring.ts builds its worker filters
// from. No @pulumi import (the proxy.ts pattern), so every guarantee below is unit-tested.
//
// Secret posture (REQ-ARCH-30): instance metadata is readable by anyone holding
// `compute.instances.get` (the R6HRD.1 finding that moved the proxy's DSN out of metadata), so
// metadata carries only NON-secret env (`worker-env`) and Secret Manager RESOURCE NAMES for the
// value-bearing env (`worker-secret-env`). The startup script resolves those names with the
// instance SA's token into a 0600 env file on tmpfs, starts the container from it, and deletes
// the file. The values then live where Cloud Run's secretKeyRef env lived: in the running
// container's environment.

import type { WorkerRuntime } from "../config/stages";

/**
 * The Docker container name — also the `cos_containers` log selector (see `workerLogSelector`).
 * Stack-scoped: `cos_containers` log entries carry only the instance id (which changes on every
 * autoheal/recreate), so the container name is the one stable per-stack key. A project-wide name
 * would let a `pr-<n>` preview VM worker's lines feed prod's log metrics and alerts.
 */
export function workerContainerName(stack: string): string {
  return `rhema-${stack}-worker`;
}
/** The network tag the health-check ingress rule targets. */
export const WORKER_TAG = "rhema-worker";
/**
 * The worker's health port. main.ts binds `PORT` FIRST (an always-200 server, before the DB/pg-boss
 * init — the Cloud Run startup-probe shape), so a 200 proves the process is up, not that pg-boss
 * consumes; the `"gce"` cron-line-absence policy (monitoring.ts) covers a wedged-but-alive worker.
 */
export const WORKER_PORT = 8080;
/**
 * The VM worker MIG's size: ONE worker. pg-boss is multi-consumer safe, but the worker's load is a
 * single instance's worth (Cloud Run ran it at min=1, rarely above); a template roll surges a second
 * one transiently (`maxSurgeFixed: 1`).
 */
export const WORKER_VM_TARGET_SIZE = 1;
/** Google's health-check prober ranges (the proxy-ingress precedent in network.ts). */
export const HEALTH_CHECK_RANGES = ["35.191.0.0/16", "130.211.0.0/22"] as const;

/**
 * Env names whose VALUES are credentials: they may only reach the VM as Secret Manager references,
 * never as plain metadata. `renderWorkerEnvFile` refuses them.
 */
export const WORKER_VALUE_SECRET_ENVS = [
  "DATABASE_URL",
  "SYSTEM_DATABASE_URL",
  "OPS_ALERT_WEBHOOK_URL",
] as const;

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SECRET_REF = /^projects\/[^/\s]+\/secrets\/[^/\s]+\/versions\/[^/\s]+$/;

/**
 * Render the non-secret env as Docker `--env-file` lines. Throws on anything the file format
 * cannot carry (a newline in a value) or that must not ride metadata (a credential-valued name,
 * or PORT — the script owns PORT).
 */
export function renderWorkerEnvFile(entries: ReadonlyArray<readonly [string, string]>): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) throw new Error(`worker env: invalid name ${JSON.stringify(name)}`);
    if (seen.has(name)) throw new Error(`worker env: duplicate name ${name}`);
    if (name === "PORT") throw new Error("worker env: PORT is set by the startup script");
    if ((WORKER_VALUE_SECRET_ENVS as readonly string[]).includes(name)) {
      throw new Error(
        `worker env: ${name} carries a credential — pass it as a Secret Manager reference`,
      );
    }
    if (/[\r\n]/.test(value))
      throw new Error(`worker env: ${name} has a newline (env-file cannot carry it)`);
    seen.add(name);
    lines.push(`${name}=${value}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/** Render `NAME=projects/…/secrets/…/versions/…` lines for the credential-valued env. */
export function renderWorkerSecretEnv(entries: ReadonlyArray<readonly [string, string]>): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const [name, ref] of entries) {
    if (!ENV_NAME.test(name))
      throw new Error(`worker secret env: invalid name ${JSON.stringify(name)}`);
    if (seen.has(name)) throw new Error(`worker secret env: duplicate name ${name}`);
    if (!SECRET_REF.test(ref)) {
      throw new Error(
        `worker secret env: ${name} is not a projects/…/secrets/…/versions/… reference`,
      );
    }
    seen.add(name);
    lines.push(`${name}=${ref}`);
  }
  return lines.join("\n") + (lines.length ? "\n" : "");
}

/** Build the COS startup script that runs the worker container from instance metadata. */
export function buildWorkerStartupScript(): string {
  return [
    "#!/bin/bash",
    "# R8COST.1 (ADR-140) — the VM worker. Values come from metadata; secrets from Secret Manager.",
    "set -euo pipefail",
    'MD="http://metadata.google.internal/computeMetadata/v1/instance"',
    'HDR="Metadata-Flavor: Google"',
    'attr() { curl -sf -H "$HDR" "$MD/attributes/$1"; }',
    "IMAGE=$(attr worker-image)",
    "PORT=$(attr worker-port)",
    "NAME=$(attr worker-container)",
    '[ -n "$NAME" ] || { echo "worker-startup: no worker-container name" >&2; exit 1; }',
    'TOKEN=$(curl -sf -H "$HDR" "$MD/service-accounts/default/token" | sed -n \'s/.*"access_token":"\\([^"]*\\)".*/\\1/p\')',
    '[ -n "$TOKEN" ] || { echo "worker-startup: no SA token" >&2; exit 1; }',
    "# COS mounts / read-only — Docker's credential store must live on tmpfs (the proxy.ts finding).",
    'export DOCKER_CONFIG=/tmp/docker && mkdir -p "$DOCKER_CONFIG"',
    'AR_HOST=$(echo "$IMAGE" | cut -d/ -f1)',
    'echo "$TOKEN" | docker login -u oauth2accesstoken --password-stdin "https://${AR_HOST}" >/dev/null',
    'docker pull "$IMAGE" >/dev/null',
    "# The env file holds credentials: owner-only, on tmpfs (/run), deleted once the container starts.",
    "umask 077",
    'ENVDIR="${RHEMA_WORKER_ENVDIR:-/run/rhema-worker}"',
    'mkdir -p "$ENVDIR"',
    'ENVF="$ENVDIR/env"',
    'attr worker-env > "$ENVF"',
    'echo "PORT=${PORT}" >> "$ENVF"',
    "SECRETS=$(attr worker-secret-env || true)",
    'while IFS="=" read -r KEY REF; do',
    '  [ -n "$KEY" ] || continue',
    '  DATA=$(curl -sf -H "Authorization: Bearer $TOKEN" "https://secretmanager.googleapis.com/v1/${REF}:access" | sed -n \'s/.*"data": *"\\([^"]*\\)".*/\\1/p\')',
    '  [ -n "$DATA" ] || { echo "worker-startup: ${KEY} did not resolve" >&2; exit 1; }',
    '  VAL=$(printf "%s" "$DATA" | base64 -d)',
    '  case "$VAL" in *$\'\\n\'*) echo "worker-startup: ${KEY} has a newline" >&2; exit 1 ;; esac',
    '  printf "%s=%s\\n" "$KEY" "$VAL" >> "$ENVF"',
    'done <<< "$SECRETS"',
    'docker rm -f "$NAME" >/dev/null 2>&1 || true',
    "# -p (not --network host): COS's host iptables drop unpublished inbound ports (the proxy.ts finding),",
    "# and the MIG health check probes this port.",
    'docker run -d --name "$NAME" --restart always --env-file "$ENVF" -p "${PORT}:${PORT}" "$IMAGE"',
    'shred -u "$ENVF" 2>/dev/null || rm -f "$ENVF"',
    'echo "worker-startup: started ${IMAGE##*@}"',
    "",
  ].join("\n");
}

/** Which log stream carries the worker's stdout lines, and which field holds the text. */
export interface WorkerLogSelector {
  /** The monitored-resource type a log-based metric over these lines is written against. */
  readonly resourceType: "cloud_run_revision" | "gce_instance";
  /** The field the line text lives in (the label/value extractors' input). */
  readonly textField: "textPayload" | "jsonPayload.message";
  /** A Logging filter selecting every worker stdout line (append `AND <field>:"…"`). */
  readonly baseFilter: string;
}

/**
 * The runtime-aware worker log selector. Cloud Run writes plain stdout as `textPayload` on
 * `cloud_run_revision`; COS's logging agent writes a detached container's lines to
 * `logs/cos_containers` on `gce_instance` as `jsonPayload.message`, keyed by container name
 * (observed live 2026-12-03 on a throwaway COS VM). `"both"` keeps the Cloud Run selector: the
 * soak window's monitoring stays where it was until the cutover flip.
 */
export function workerLogSelector(
  runtime: WorkerRuntime,
  project: string,
  workerServiceName: string,
  stack: string,
): WorkerLogSelector {
  if (runtime === "gce") {
    return {
      resourceType: "gce_instance",
      textField: "jsonPayload.message",
      baseFilter:
        `resource.type="gce_instance" AND logName="projects/${project}/logs/cos_containers" AND ` +
        `jsonPayload."cos.googleapis.com/container_name"="${workerContainerName(stack)}"`,
    };
  }
  return {
    resourceType: "cloud_run_revision",
    textField: "textPayload",
    baseFilter: `resource.type="cloud_run_revision" AND resource.labels.service_name="${workerServiceName}"`,
  };
}
