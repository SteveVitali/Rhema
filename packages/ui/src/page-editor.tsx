import type { ReactNode } from "react";
import { Button } from "./primitives/button.js";
import { TextArea } from "./primitives/fields.js";
import { NonceScript } from "./nonce-script.js";

// The Page — the schema-first editor surface (P1.02; §5.4; REQ-SPEC-19, REQ-DATA-28/29 amended,
// REQ-POS-8/9, REQ-PROD-14). SSR renders the full chrome + a STATIC typeset render of the document
// (PmPreview — every profile node/mark maps to real markup); the page.js island then mounts the
// ProseMirror view over the embedded doc JSON and takes over the region. Without JS the page is a
// faithful read view plus the working note/cancel/revise <form> POSTs. There is no Save button and no
// unsaved-changes dialog — the autosave debounce is the only exposure (the pagehide beacon flushes).
//
// Text-agnostic: every user-facing string arrives via `labels` (the app's COPY table owns the words;
// the vocabulary lint covers them).

export interface PageLockView {
  readonly runId: string;
  readonly kind: "writer" | "reader";
  readonly workflow: string;
  /** R8COST.3 — the run still waits for its machine: the banner says that instead of reading/writing. */
  readonly starting?: true;
}

/** One projected finding on the Page's rail (the api's EditorFindingDto, pre-shaped). The `anchor`
 *  blob isn't rendered — it's embedded verbatim in `data-page-findings` so the island can re-resolve
 *  the span decorations on every edit. */
export interface PageFindingView {
  readonly findingId: string;
  readonly title: string;
  readonly severity: string;
  readonly sourceLabel: string;
  readonly quote: string | null;
  readonly lost: boolean;
  readonly anchor?: unknown;
  /** P1.07 — the kind hue + the suggestion preview the decoration layer emits (§5.7). */
  readonly kind?: string;
  readonly suggestion?: { replacement: string } | null;
}

/** A queued proposal card (agent-origin in-place change awaiting the human's accept/reject). */
export interface PageProposalView {
  readonly id: string;
  readonly label: string;
  /** the markdown fragment the card proposes (rendered as the card's preview). */
  readonly markdown: string;
  readonly kind: "replace" | "insert";
  /** PM range the proposal targets — the island hands them to acceptProposalTr verbatim. */
  readonly from: number;
  readonly to: number;
  /** `agent:<seat>:<runId>` — the accept transaction's origin (excluded from the human undo stack). */
  readonly origin: string;
}

export interface PageEditorLabels {
  /** e.g. (n) => "v3" or (n, baseN) => "v3 — your revision of v2". */
  readonly versionLabel: (draftN: number, baseDraftN: number | null) => string;
  /** the frozen-draft banner: typing forks v(N+1). */
  readonly frozenBanner: (n: number) => string;
  /** raw "v{n} — your revision of v{base}" template — the island rewrites the banner after a fork. */
  readonly forkFmt: string;
  readonly writerLockText: (workflow: string) => string;
  readonly readerLockText: (workflow: string) => string;
  /** R8COST.3 — either lock while its run waits for a machine. */
  readonly startingLockText: string;
  readonly cancelRun: string;
  readonly findingsHeading: string;
  readonly wholePiece: string;
  readonly lostNote: string;
  readonly proposalsHeading: string;
  readonly accept: string;
  readonly reject: string;
  readonly noteLabel: string;
  readonly notePlaceholder: string;
  readonly noteSubmit: string;
  readonly noteSaved: string;
  readonly revise: string;
  /** the read-only note for artifact/other non-draft reads ("/a/:id" — nothing to type into). */
  readonly readOnlyNote: string;
  readonly danglingCiteNote: string;
  readonly authorshipHint: string;
  /** §5.10's verbatim pill vocabulary — `offline` carries `{n}` (the queued-change count). */
  readonly sync: { synced: string; syncing: string; queued: string; locked: string; offline: string; readOnly: string };
}

export interface PageEditorProps {
  /** the PM doc JSON (the schema's own shape) — the island mounts it; PmPreview SSRs it. */
  readonly docJson: unknown;
  readonly draftId: string;
  readonly draftN: number;
  readonly baseDraftN: number | null;
  readonly origin: string;
  /** "frozen" ⇒ read-only Page (the /v/:n view of a reviewed draft). */
  readonly state: string;
  readonly lock: PageLockView | null;
  readonly findings: readonly PageFindingView[];
  readonly proposals: readonly PageProposalView[];
  /** blockId → ProvenanceSource — the island seeds the provenance plugin + Authorship overlay from it. */
  readonly provenance: Readonly<Record<string, unknown>> | null;
  /** cite keys with no bibliography item — rendered visibly in the rail. */
  readonly danglingCites: readonly string[];
  readonly readOnly?: boolean;
  /**
   * R7RO.1 (REQ-DWEB-14) — the read-only reason when the project is read-only
   * (demo/showcase/run_lock): proposal accept/reject and the Revise form withhold with the
   * `readOnlyTooltip` reason text. `run_lock` also arrives through `lock` — the banner IS the
   * notice; a frozen version is never a reason (typing forks v(N+1)).
   */
  readonly readOnlyReason?: string;
  readonly readOnlyTooltip?: string;
  /**
   * P1.03 — the collab WSS base (`wss://<host>/collab`); absent ⇒ the island mounts the read-only
   * static view (artifact reads) instead of a live session.
   */
  readonly collabWsUrl?: string;
  /** transport URL the island wires (the same-origin `/doc` poll; the web route forwards the
   *  session). SPA.24/REQ-ED-16 — `saveUrl`/`data-save-url` dropped: the Page's transport is
   *  collab-only and no consumer ever read the attribute. */
  readonly docUrl: string;
  readonly noteUrl: string;
  readonly cancelUrl: string;
  readonly reviseUrl?: string;
  readonly noteSaved?: boolean;
  /** the finding to focus (deep-link /f/:findingId → Page) — scrolled + emphasised on mount. */
  readonly focusFindingId?: string;
  /**
   * P1.13 — the "Edit figure" affordance's href builder: `asset://fig_<id>` figure blocks render an
   * Edit link to the figure card (§7.5's fourth entry point). Absent ⇒ no affordance.
   */
  readonly figureHrefFor?: (figureId: string) => string;
  readonly editFigureLabel?: string;
  readonly labels: PageEditorLabels;
  /**
   * SPA.23 — replaces the `data-page-host` block wholesale (the SPA's `PageMount` owns the host
   * div + the pending `<PmPreview>` + the live view). Absent ⇒ the SSR static host renders
   * verbatim — the document path never changes.
   */
  readonly host?: ReactNode;
  /**
   * SPA.23 — `false` omits the `script[type=application/json]` embeds (`data-page-doc|prov|
   * findings`) AND the `/assets/page.js` island tag: they are SSR-bootstrap artifacts (REQ-ED-14 —
   * the SPA derives docJson via `markdownToDoc` and mounts through the session registry).
   * Default `true`.
   */
  readonly embeds?: boolean;
  /**
   * SPA.23 — the proposal cards' click seam: present ⇒ the accept/reject buttons call these
   * handlers (the leaf dispatches `acceptProposalTr` on the live view / drops the card). Absent ⇒
   * plain buttons (the SSR island binds its own listeners).
   */
  readonly onProposalAccept?: (proposal: PageProposalView) => void;
  readonly onProposalReject?: (proposalId: string) => void;
}

// ---------------------------------------------------------------------------------------------------------------------
// PmPreview — PM doc JSON → static React markup (the no-JS read view; also the pre-hydration paint).
// ---------------------------------------------------------------------------------------------------------------------

interface JsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: JsonNode[];
}

// 243_R7KIT.3d — the preview's monospace span is `.ui-d-mono`; the task-list marker stays the
// KIT-1-styled native checkbox inside `TaskMark` (a named GUARD-1 exemption — the marker is
// document content, disabled + readOnly, so a Radix toggle would be wrong chrome; RV-36).

/** The task-list marker — a disabled native checkbox rendered as document content. */
function TaskMark({ checked }: { checked: boolean }): ReactNode {
  return <input type="checkbox" disabled checked={checked} readOnly style={{ marginRight: "0.4em" }} />;
}

function previewInline(n: JsonNode, key: number): ReactNode {
  let el: ReactNode;
  switch (n.type) {
    case "text":
      el = n.text ?? "";
      break;
    case "hard_break":
      el = <br />;
      break;
    case "image":
      el = n.attrs?.["identifier"]
        ? <span className="rm-img-ref">{"!["}{String(n.attrs["alt"] ?? "")}{"]["}{String(n.attrs["identifier"])}{"]"}</span>
        : <img src={String(n.attrs?.["src"] ?? "")} alt={String(n.attrs?.["alt"] ?? "")} title={n.attrs?.["title"] ? String(n.attrs["title"]) : undefined} />;
      break;
    case "math_inline":
      el = <span className="rm-math-inline" data-tex={String(n.attrs?.["value"] ?? "")}>{"$"}{String(n.attrs?.["value"] ?? "")}{"$"}</span>;
      break;
    case "footnote_ref":
      el = <sup className="rm-footnote-ref">{String(n.attrs?.["label"] || n.attrs?.["identifier"] || "")}</sup>;
      break;
    case "cite":
      el = (
        <span className="rm-cite" data-cite-keys={(n.attrs?.["keys"] as string[] | undefined)?.join(" ")}>
          [{(n.attrs?.["keys"] as string[] | undefined ?? []).map((k) => `@${k}`).join("; ")}]
        </span>
      );
      break;
    case "inline_html":
      el = <code className="rm-html-inline">{String(n.attrs?.["value"] ?? "")}</code>;
      break;
    default:
      el = n.text ?? "";
  }
  // marks wrap outside-in (schema rank order — matches the canonical serializer's nesting)
  for (const m of [...(n.marks ?? [])].reverse()) {
    switch (m.type) {
      case "em": el = <em>{el}</em>; break;
      case "strong": el = <strong>{el}</strong>; break;
      case "strike": el = <del>{el}</del>; break;
      case "code": el = <code>{el}</code>; break;
      case "link":
        el = m.attrs?.["identifier"]
          ? <span className="rm-link-ref" data-ref={String(m.attrs["identifier"])}>{el}</span>
          : <a href={String(m.attrs?.["href"] ?? "")} title={m.attrs?.["title"] ? String(m.attrs["title"]) : undefined}>{el}</a>;
        break;
      default: break;
    }
  }
  return <span key={key}>{el}</span>;
}

function previewInlineAll(children: JsonNode[] | undefined): ReactNode {
  return (children ?? []).map((c, i) => previewInline(c, i));
}

/** P1.13 — the preview context: the figure card's href builder + the Edit affordance's label. */
export interface PmPreviewContext {
  /** `asset://fig_<id>` → the figure card href (the "Edit figure" affordance's target). */
  readonly figureHrefFor?: (figureId: string) => string;
  readonly editFigureLabel?: string;
}

function previewBlock(n: JsonNode, key: number, ctx?: PmPreviewContext): ReactNode {
  switch (n.type) {
    case "front_matter":
      return <pre key={key} className="rm-frontmatter ui-d-mono">{`---\n${String(n.attrs?.["value"] ?? "")}\n---`}</pre>;
    case "paragraph":
      return <p key={key}>{previewInlineAll(n.content)}</p>;
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(n.attrs?.["level"] ?? 2)));
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      return <Tag key={key}>{previewInlineAll(n.content)}</Tag>;
    }
    case "blockquote":
      return <blockquote key={key}>{(n.content ?? []).map((c, i) => previewBlock(c, i, ctx))}</blockquote>;
    case "code_block":
      return (
        <pre key={key} data-lang={String(n.attrs?.["lang"] ?? "")}>
          <code>{n.content?.map((c) => c.text ?? "").join("")}</code>
        </pre>
      );
    case "math_block":
      return <div key={key} className="rm-math-block" data-tex={String(n.attrs?.["value"] ?? "")}>{"$$ "}{String(n.attrs?.["value"] ?? "")}{" $$"}</div>;
    case "table":
      return (
        <table key={key}>
          <tbody>
            {(n.content ?? []).map((row, ri) => (
              <tr key={ri}>
                {(row.content ?? []).map((cell, ci) =>
                  ri === 0
                    ? <th key={ci}>{previewInlineAll(cell.content)}</th>
                    : <td key={ci}>{previewInlineAll(cell.content)}</td>,
                )}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case "list": {
      const items = (n.content ?? []).map((item, i) => (
        <li key={i} {...(item.attrs?.["checked"] != null ? { "data-task": item.attrs["checked"] ? "done" : "todo" } : {})}>
          {item.attrs?.["checked"] != null ? (
            <TaskMark checked={!!item.attrs["checked"]} />
          ) : null}
          {(item.content ?? []).map((c, i) => previewBlock(c, i, ctx))}
        </li>
      ));
      return n.attrs?.["ordered"]
        ? <ol key={key} start={Number(n.attrs?.["start"] ?? 1)}>{items}</ol>
        : <ul key={key}>{items}</ul>;
    }
    case "thematic_break":
      return <hr key={key} />;
    case "footnote_definition":
      return (
        <aside key={key} className="rm-footnote-def" data-fn={String(n.attrs?.["label"] || n.attrs?.["identifier"] || "")}>
          {(n.content ?? []).map((c, i) => previewBlock(c, i, ctx))}
        </aside>
      );
    case "figure": {
      // P1.13 — the "Edit figure" entry point (§7.5): a Rhema figure asset (`asset://fig_<id>`)
      // renders an Edit affordance that opens the figure card at its current version — the card is
      // the edit surface; the draft block is only ever re-written by an accepted proposal.
      const src = String(n.attrs?.["src"] ?? "");
      const figRef = /^asset:\/\/fig_(\S+)$/.exec(src)?.[1];
      const editHref = figRef && ctx?.figureHrefFor ? ctx.figureHrefFor(figRef) : null;
      return (
        <figure key={key} className="rm-figure">
          {n.attrs?.["src"] && !figRef
            ? <img src={String(n.attrs["src"])} alt={String(n.attrs["alt"] ?? "")} />
            : <span className="rm-figure-placeholder">{String(n.attrs?.["alt"] ?? "")}</span>}
          {n.attrs?.["title"] ? <figcaption>{String(n.attrs["title"])}</figcaption> : null}
          {editHref ? (
            <figcaption>
              <a data-edit-figure={figRef} href={editHref}>{ctx?.editFigureLabel ?? "Edit figure"}</a>
            </figcaption>
          ) : null}
        </figure>
      );
    }
    case "link_definition":
      return (
        <pre key={key} className="rm-link-def ui-d-mono">
          {`[${String(n.attrs?.["label"] || n.attrs?.["identifier"] || "")}]: ${String(n.attrs?.["url"] ?? "")}${n.attrs?.["title"] ? ` "${String(n.attrs["title"])}"` : ""}`}
        </pre>
      );
    case "html_block":
      return <pre key={key} className="rm-html-block ui-d-mono">{String(n.attrs?.["value"] ?? "")}</pre>;
    default:
      return <p key={key}>{previewInlineAll(n.content)}</p>;
  }
}

/** The static read render of a PM doc JSON — every profile construct maps to markup. */
export function PmPreview({ docJson, ctx }: { docJson: unknown; ctx?: PmPreviewContext }): ReactNode {
  const doc = docJson as JsonNode;
  return <>{(doc?.content ?? []).map((c, i) => previewBlock(c, i, ctx))}</>;
}

// ---------------------------------------------------------------------------------------------------------------------
// the Page chrome (R7WRITE.1a: the strip's banners/pill/proposals live in page-strip.tsx now)
// ---------------------------------------------------------------------------------------------------------------------

export function PageEditor(props: PageEditorProps): ReactNode {
  const L = props.labels;
  const locked = props.lock != null;
  // A frozen draft is NOT read-only — typing on it forks v(N+1) server-side (§5.4 editing rules;
  // the banner tells the user). Read-only means: an artifact read (explicit), a held run lock,
  // or a ReadOnlyProject reason (R7RO.1).
  const readOnly = props.readOnly === true || locked || props.readOnlyReason != null;
  return (
    <div
      data-page-root="1"
      data-draft-id={props.draftId}
      data-draft-n={props.draftN}
      data-doc-url={props.docUrl}
      data-collab-url={props.collabWsUrl ?? ""}
      data-fork-fmt={L.forkFmt}
      data-locked={locked ? "1" : "0"}
      data-readonly={readOnly ? "1" : "0"}
      {...(props.focusFindingId ? { "data-focus-finding": props.focusFindingId } : {})}
    >
      {/* R7WRITE.1a (REQ-WRITE-6) — the sync pill, the version/lock/readonly banners and the
          proposal cards moved OUT of the paper into the page header strip (`page-strip.tsx`,
          emitted by the `.ide-page` slot). `.paper` now holds only the document, the findings
          rail and the note form — no banner, pill or proposal card. */}

      {/* the doc — SSR static render; the island mounts ProseMirror over the same JSON. SPA.23:
          `props.host` replaces this block wholesale — the SPA's PageMount owns the host div +
          the pending preview + the live view. */}
      {props.host ?? (
        <div data-page-host className="rm-page-host" data-readonly={readOnly ? "1" : "0"}>
          <div data-page-preview className="rm-page-preview">
            <PmPreview
              docJson={props.docJson}
              {...(props.figureHrefFor
                ? { ctx: { figureHrefFor: props.figureHrefFor, ...(props.editFigureLabel ? { editFigureLabel: props.editFigureLabel } : {}) } }
                : {})}
            />
          </div>
        </div>
      )}
      {(props.embeds ?? true) ? (
        <>
          {/* EDIT.1 — the embeds MUST be dangerouslySetInnerHTML: a JSX child inside <script> is
              entity-escaped by the renderer, so JSON.parse("…&quot;…") fails and the island
              silently never mounts (the N8 prod walk caught this — [data-page-root] rendered,
              [data-page-view] never appeared). The < → < substitution stays: it is the
              </script> breakout guard. */}
          <NonceScript
            type="application/json"
            data-page-doc="1"
            dangerouslySetInnerHTML={{ __html: JSON.stringify(props.docJson).replace(/</g, "\\u003c") }}
          />
          {/* the stored provenance map (blockId → kind) — the island seeds the plugin + overlay from it */}
          <NonceScript
            type="application/json"
            data-page-prov="1"
            dangerouslySetInnerHTML={{ __html: JSON.stringify(props.provenance ?? {}).replace(/</g, "\\u003c") }}
          />
          {/* the projected findings' anchors — the island re-resolves span decorations on every edit */}
          <NonceScript
            type="application/json"
            data-page-findings="1"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify(
                props.findings.map((f) => ({
                  findingId: f.findingId,
                  severity: f.severity,
                  anchor: f.anchor ?? null,
                  lost: f.lost,
                  ...(f.kind ? { kind: f.kind } : {}),
                  ...(f.suggestion ? { suggestion: f.suggestion } : {}),
                })),
              ).replace(/</g, "\\u003c"),
            }}
          />
        </>
      ) : null}

      {/* the findings rail — the minimal card affordance the shell shows (the Margin's full surface is P1.07) */}
      {props.findings.length > 0 || props.danglingCites.length > 0 ? (
        <div data-findings-rail data-lost-note-text={L.lostNote} className="ui-d-sect">
          <h2 className="ui-c2-m0 ui-c2-mb ui-d-b ui-d-fd">{L.findingsHeading}</h2>
          {props.findings.map((f) => (
            <div key={f.findingId} data-finding-id={f.findingId} {...(f.lost ? { "data-lost": "true" } : {})}
                 className="ui-d-pl ui-c2-mb ui-d-fd"
                 style={{ borderLeft: "3px solid", borderLeftColor: `var(--sev-${f.severity})` }}>
              <div className="ui-d-b">{f.title}</div>
              <div className="ui-d-l">{f.sourceLabel}</div>
              {f.quote ? <blockquote className="ui-d-q">{f.quote}</blockquote> : null}
              {f.lost ? <div data-lost-note className="ui-d-wn">{L.lostNote}</div> : null}
            </div>
          ))}
          {props.danglingCites.length > 0 ? (
            <div data-dangling-cites className="ui-d-mt6 ui-d-wn">
              {L.danglingCiteNote}: {props.danglingCites.map((k) => <code key={k}>@{k}</code>)}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* the note field — comments write Guidance rows (live during runs; §6.3/REQ-DATA-41).
          R7WRITE.1b (REQ-WRITE-2): the SPA Page drops this bottom-of-page form — Comment moved to
          the format bubble's anchored composer. The removal is gated to the SPA mount
          (`embeds={false}`): the forced-SSR phone reader shares this component and keeps the
          form until 247_R7RO.2 dispositions it. */}
      {!props.readOnly && (props.embeds ?? true) ? (
        <form method="post" action={props.noteUrl} className="ui-d-sect">
          <label className="ui-d-t" style={{ display: "block" }}>
            {L.noteLabel}
            <TextArea name="text" required rows={2} placeholder={L.notePlaceholder} className="ui-os-mr" />
          </label>
          <Button type="submit" size="sm" className="ui-d-mt6">{L.noteSubmit}</Button>
          {props.noteSaved ? <span className="ui-d-ok ui-d-fs ui-vc-tag">{L.noteSaved}</span> : null}
        </form>
      ) : null}

      {/* the island — mounts the ProseMirror view over data-page-doc (deferred; no-JS keeps the
          preview). `embeds={false}` (SPA mode) omits it: the leaf's PageMount owns the mount. */}
      {(props.embeds ?? true) ? <NonceScript src="/assets/page.js" defer /> : null}
    </div>
  );
}
