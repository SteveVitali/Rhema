import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWorkerStartupScript,
  renderWorkerEnvFile,
  renderWorkerSecretEnv,
  workerLogSelector,
  workerContainerName,
  WORKER_VALUE_SECRET_ENVS,
} from "./worker-vm.js";

// R8COST.1 (ADR-140) — the VM worker's pure pieces. The startup script is not only string-checked:
// it is EXECUTED under bash against stubbed `curl`/`docker`, so the env file Docker receives, the
// secret resolution and the fail-closed exits are proven, not inferred.

describe("renderWorkerEnvFile", () => {
  it("renders KEY=value lines", () => {
    expect(
      renderWorkerEnvFile([
        ["A", "1"],
        ["B_2", "x=y"],
      ]),
    ).toBe("A=1\nB_2=x=y\n");
    expect(renderWorkerEnvFile([])).toBe("");
  });

  it("refuses every credential-valued env name (they must ride Secret Manager references)", () => {
    for (const n of WORKER_VALUE_SECRET_ENVS) {
      expect(() => renderWorkerEnvFile([[n, "postgres://u:p@h/db"]])).toThrow(/credential/);
    }
  });

  it("refuses PORT, newlines, duplicates and invalid names", () => {
    expect(() => renderWorkerEnvFile([["PORT", "8080"]])).toThrow(/PORT/);
    expect(() => renderWorkerEnvFile([["A", "x\ny"]])).toThrow(/newline/);
    expect(() =>
      renderWorkerEnvFile([
        ["A", "1"],
        ["A", "2"],
      ]),
    ).toThrow(/duplicate/);
    expect(() => renderWorkerEnvFile([["a-b", "1"]])).toThrow(/invalid name/);
  });
});

describe("renderWorkerSecretEnv", () => {
  it("accepts only full Secret Manager version references", () => {
    expect(renderWorkerSecretEnv([["DATABASE_URL", "projects/p/secrets/s/versions/latest"]])).toBe(
      "DATABASE_URL=projects/p/secrets/s/versions/latest\n",
    );
    expect(() => renderWorkerSecretEnv([["DATABASE_URL", "postgres://u:p@h/db"]])).toThrow(
      /reference/,
    );
    expect(() => renderWorkerSecretEnv([["DATABASE_URL", "projects/p/secrets/s"]])).toThrow(
      /reference/,
    );
  });
});

describe("workerLogSelector", () => {
  it("cloud-run and the soak window read Cloud Run's textPayload on the service", () => {
    for (const rt of ["cloud-run", "both"] as const) {
      const s = workerLogSelector(rt, "proj", "rhema-prod-worker-abc", "prod");
      expect(s.resourceType).toBe("cloud_run_revision");
      expect(s.textField).toBe("textPayload");
      expect(s.baseFilter).toContain('resource.labels.service_name="rhema-prod-worker-abc"');
    }
  });

  it("gce reads the COS container stream as jsonPayload.message, keyed by container name", () => {
    const s = workerLogSelector("gce", "proj", "ignored", "prod");
    expect(s.resourceType).toBe("gce_instance");
    expect(s.textField).toBe("jsonPayload.message");
    expect(s.baseFilter).toContain('logName="projects/proj/logs/cos_containers"');
    expect(s.baseFilter).toContain(
      'jsonPayload."cos.googleapis.com/container_name"="rhema-prod-worker"',
    );
  });

  it("is stack-scoped: a preview VM worker's lines never match prod's selector", () => {
    expect(workerContainerName("prod")).toBe("rhema-prod-worker");
    expect(workerContainerName("pr-446")).toBe("rhema-pr-446-worker");
    const prod = workerLogSelector("gce", "proj", "x", "prod").baseFilter;
    const pr = workerLogSelector("gce", "proj", "x", "pr-446").baseFilter;
    expect(prod).not.toBe(pr);
    // exact match (`=`), never a substring (`:`) — `rhema-prod-worker` must not prefix-match others
    expect(prod).toContain('container_name"="rhema-prod-worker"');
  });
});

/** Run the real startup script with stub `curl`/`docker`/`shred` on PATH. */
function runScript(opts: {
  secretEnv: string;
  secrets: Record<string, string>;
  omitAttrs?: string[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "worker-vm-"));
  const bin = join(dir, "bin");
  const envdir = join(dir, "run");
  mkdirSync(bin);
  const attrs: Record<string, string> = {
    "worker-image": "us-central1-docker.pkg.dev/p/r/worker@sha256:abc",
    "worker-port": "8080",
    "worker-container": "rhema-prod-worker",
    "worker-env": "A=1\nB=two words\n",
    "worker-secret-env": opts.secretEnv,
  };
  for (const k of opts.omitAttrs ?? []) delete attrs[k];
  for (const [k, v] of Object.entries(attrs)) writeFileSync(join(dir, `attr-${k}`), v);
  for (const [ref, val] of Object.entries(opts.secrets)) {
    writeFileSync(join(dir, `sm-${ref.replace(/\//g, "_")}`), Buffer.from(val).toString("base64"));
  }
  // curl stub: metadata attributes, the SA token, and Secret Manager `:access` (pretty JSON, as SM returns).
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
url="\${@: -1}"
case "$url" in
  */attributes/*) f="${dir}/attr-\${url##*/attributes/}"; [ -f "$f" ] || exit 22; cat "$f" ;;
  */token) echo '{"access_token":"tok123","expires_in":3599,"token_type":"Bearer"}' ;;
  https://secretmanager.googleapis.com/v1/*:access)
    ref="\${url#https://secretmanager.googleapis.com/v1/}"; ref="\${ref%:access}"
    f="${dir}/sm-\${ref//\\//_}"; [ -f "$f" ] || exit 22
    printf '{\\n  "name": "%s",\\n  "payload": {\\n    "data": "%s",\\n    "dataCrc32c": "1"\\n  }\\n}\\n' "$ref" "$(cat "$f")" ;;
  *) exit 22 ;;
esac
`,
  );
  // docker stub: record every call; on `run`, snapshot the --env-file it was handed.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
echo "$*" >> "${dir}/docker.log"
if [ "$1" = run ]; then
  while [ $# -gt 0 ]; do if [ "$1" = --env-file ]; then cp "$2" "${dir}/envfile.seen"; fi; shift; done
fi
cat >/dev/null 2>&1 || true
`,
  );
  writeFileSync(join(bin, "shred"), `#!/bin/bash\n[ "$1" = -u ] && rm -f "$2"\n`);
  for (const f of ["curl", "docker", "shred"]) chmodSync(join(bin, f), 0o755);
  const scriptPath = join(dir, "startup.sh");
  writeFileSync(scriptPath, buildWorkerStartupScript());
  const r = spawnSync("bash", [scriptPath], {
    env: { PATH: `${bin}:/usr/bin:/bin`, RHEMA_WORKER_ENVDIR: envdir, HOME: dir },
    encoding: "utf8",
    input: "",
  });
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  return {
    status: r.status,
    stderr: r.stderr,
    docker: read("docker.log"),
    envSeen: read("envfile.seen"),
    envLeft: existsSync(join(envdir, "env")),
  };
}

describe("buildWorkerStartupScript — executed", () => {
  it("is valid bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "worker-vm-syntax-"));
    const p = join(dir, "s.sh");
    writeFileSync(p, buildWorkerStartupScript());
    expect(() => execFileSync("bash", ["-n", p])).not.toThrow();
  });

  it("resolves the secret refs, hands Docker the full env file, then deletes it", () => {
    const ref = "projects/p/secrets/app-db/versions/latest";
    const r = runScript({
      secretEnv: `DATABASE_URL=${ref}\n`,
      secrets: { [ref]: "postgres://app:s3cr3t@10.46.0.3/rhema" },
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.envSeen).toBe(
      "A=1\nB=two words\nPORT=8080\nDATABASE_URL=postgres://app:s3cr3t@10.46.0.3/rhema\n",
    );
    expect(r.envLeft).toBe(false); // the credential file does not outlive the container start
    expect(r.docker).toContain(
      "login -u oauth2accesstoken --password-stdin https://us-central1-docker.pkg.dev",
    );
    expect(r.docker).toContain("pull us-central1-docker.pkg.dev/p/r/worker@sha256:abc");
    expect(r.docker).toContain("run -d --name rhema-prod-worker --restart always --env-file");
    expect(r.docker).toContain("-p 8080:8080");
    // no secret value ever reaches a docker argv
    expect(r.docker).not.toContain("s3cr3t");
  });

  it("starts with no secret env at all (an empty attribute is not an error)", () => {
    const r = runScript({ secretEnv: "", secrets: {} });
    expect(r.status).toBe(0);
    expect(r.envSeen).toBe("A=1\nB=two words\nPORT=8080\n");
  });

  it("fails closed — no container — without its stack-scoped container name", () => {
    const r = runScript({ secretEnv: "", secrets: {}, omitAttrs: ["worker-container"] });
    expect(r.status).not.toBe(0);
    expect(r.docker).not.toContain("run -d");
  });

  it("fails closed — no container — when a secret reference does not resolve", () => {
    const r = runScript({
      secretEnv: "DATABASE_URL=projects/p/secrets/missing/versions/latest\n",
      secrets: {},
    });
    expect(r.status).not.toBe(0);
    expect(r.docker).not.toContain("run -d");
  });

  it("fails closed when a resolved secret value contains a newline", () => {
    const ref = "projects/p/secrets/multi/versions/1";
    const r = runScript({
      secretEnv: `OPS_ALERT_WEBHOOK_URL=${ref}\n`,
      secrets: { [ref]: "a\nb" },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("newline");
    expect(r.docker).not.toContain("run -d");
  });
});
