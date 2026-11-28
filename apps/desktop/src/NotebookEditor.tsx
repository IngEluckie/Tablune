import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { fromMarkdown } from "mdast-util-from-markdown";
import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import PythonMacroEditor from "./PythonMacroEditor";
import * as ipc from "./ipc";
import { newNotebookCell, sourceText, staticImage } from "./notebookModel";
import type { NotebookCell, NotebookContent, NotebookOutput, NotebookSummary, RichData } from "./notebookModel";
import "./notebook.css";

interface Props {
  projectId: number;
  notebook: NotebookSummary;
  active: boolean;
  disabled: boolean;
  draft?: NotebookContent;
  onFileToolsChange: (tools: ReactNode) => void;
  onChange: (value: NotebookContent) => void;
  onFlush: () => Promise<void>;
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  url?: string;
  alt?: string | null;
}

function markdownPreview(node: MarkdownNode, index: number, attachments?: Record<string, RichData>): ReactNode {
  const children = () => node.children?.map((child, key) => markdownPreview(child, key, attachments));
  switch (node.type) {
    case "root": return children();
    case "text": return node.value;
    case "heading": return createElement(`h${node.depth}`, { key: index }, children());
    case "paragraph": return <p key={index}>{children()}</p>;
    case "emphasis": return <em key={index}>{children()}</em>;
    case "strong": return <strong key={index}>{children()}</strong>;
    case "blockquote": return <blockquote key={index}>{children()}</blockquote>;
    case "list": return node.ordered ? <ol key={index} start={node.start ?? 1}>{children()}</ol> : <ul key={index}>{children()}</ul>;
    case "listItem": return <li key={index}>{children()}</li>;
    case "thematicBreak": return <hr key={index} />;
    case "break": return <br key={index} />;
    case "code": return <pre key={index}><code>{node.value}</code></pre>;
    case "inlineCode": return <code key={index}>{node.value}</code>;
    case "link": return <span key={index} title={node.url} className="notebook-markdown-link">{children()}</span>;
    case "image": {
      const attachment = node.url?.startsWith("attachment:") ? node.url.slice("attachment:".length) : null;
      const image = attachment ? staticImage(attachments?.[attachment]) : undefined;
      return image ? <img key={index} src={image} alt={node.alt ?? ""} /> : <span key={index}>{node.alt}</span>;
    }
    default: return children() ?? node.value;
  }
}

function MarkdownCell({ cell, disabled, onChange, label, renderHeader }: {
  cell: NotebookCell; disabled: boolean; label: string; onChange: (value: string) => void;
  renderHeader: (toggle?: ReactNode) => ReactNode;
}) {
  const source = sourceText(cell.source);
  const [editing, setEditing] = useState(!source);
  const markdown = cell.cell_type === "markdown";
  const preview = useMemo(() => markdown && !editing ? fromMarkdown(source) : null, [editing, markdown, source]);
  const toggle = markdown ? (
    <button type="button" onClick={() => setEditing(value => !value)}>
      {editing ? "Vista previa" : "Editar Markdown"}
    </button>
  ) : undefined;
  return <>
    {renderHeader(toggle)}
    {preview ? <div className="notebook-markdown">{markdownPreview(preview, 0, cell.attachments)}</div>
      : <textarea aria-label={label} value={source} disabled={disabled} onChange={e => onChange(e.target.value)} />}
  </>;
}

function consoleText(value: unknown) {
  return sourceText(value).replace(new RegExp("\\x1b\\[[0-?]*[ -/]*[@-~]", "g"), "");
}

function NotebookOutputs({ outputs }: { outputs: NotebookOutput[] }) {
  return <div className="notebook-outputs">
    {outputs.map((output, index) => {
      if (output.output_type === "error") {
        const trace = Array.isArray(output.traceback) ? output.traceback.filter(line => typeof line === "string").join("\n") : "";
        return <pre key={index} className="notebook-error">{consoleText(trace || `${output.ename ?? "Error"}: ${output.evalue ?? ""}`)}</pre>;
      }
      if (output.output_type === "stream") return <pre key={index} className={output.name === "stderr" ? "notebook-error" : undefined}>{consoleText(output.text)}</pre>;
      const image = staticImage(output.data);
      if (image) return <img key={index} alt="Gráfica de la celda" src={image} />;
      const text = consoleText(output.data?.["text/plain"]);
      return <pre key={index}>{text || "Esta salida se conserva en el archivo .ipynb."}</pre>;
    })}
  </div>;
}

export default function NotebookEditor({ projectId, notebook, active, disabled, draft, onFileToolsChange, onChange, onFlush }: Props) {
  const id = notebook.id;
  const [content, setContent] = useState<NotebookContent | null>(draft ?? null);
  const contentRef = useRef(content);
  const mounted = useRef(false);
  const running = useRef(false);
  const stopAfterCell = useRef(false);
  const [activeCell, setActiveCell] = useState<string | null>(null);
  const [live, setLive] = useState<NotebookOutput[] | null>(null);
  const [interpreter, setInterpreter] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [changingKernel, setChangingKernel] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!active || contentRef.current) return;
    let cancelled = false;
    void ipc.readNotebook(projectId, id).then(value => {
      if (cancelled) return;
      contentRef.current = value;
      setContent(value);
    }).catch(reason => { if (!cancelled) setError(String(reason)); });
    return () => { cancelled = true; };
  }, [active, projectId, id]);

  function update(next: NotebookContent) {
    if (!mounted.current) return;
    contentRef.current = next;
    setContent(next);
    onChange(next);
  }

  function patchCell(cellId: string, patch: Partial<NotebookCell>) {
    const current = contentRef.current;
    if (current) update({ ...current, cells: current.cells.map(cell => cell.id === cellId ? { ...cell, ...patch } : cell) });
  }

  async function execute(ids: string[]) {
    if (disabled || running.current || changingKernel || !ids.length) return;
    running.current = true;
    stopAfterCell.current = false;
    setError("");
    let hasOutput = false;
    let failed = false;
    try {
      for (const cellId of ids) {
        if (stopAfterCell.current || !mounted.current) break;
        setActiveCell(cellId);
        setLive([]);
        setStatus("Ejecutando…");
        const runId = crypto.randomUUID();
        const unlisten = await listen<{ runId: string; output: NotebookOutput | null }>("tablune-notebook-output", event => {
          if (event.payload.runId !== runId || !mounted.current) return;
          const { output } = event.payload;
          setLive(previous => output ? [...previous ?? [], output] : []);
        });
        try {
          await onFlush();
          if (stopAfterCell.current || !mounted.current) break;
          const result = await ipc.runNotebookCell(projectId, id, cellId, runId, interpreter);
          if (!mounted.current) break;
          patchCell(cellId, { outputs: result.outputs, execution_count: result.executionCount });
          hasOutput ||= result.outputs.length > 0;
          failed = result.failed;
          if (failed) break;
        } finally {
          unlisten();
        }
      }
      if (mounted.current) {
        if (stopAfterCell.current) setStatus("Ejecución interrumpida");
        else if (failed) setStatus("La ejecución terminó con un error");
        else setStatus(hasOutput ? "Ejecución completada" : "Ejecución completada sin salida");
      }
    } catch (reason) {
      if (mounted.current) {
        setStatus(stopAfterCell.current ? "Ejecución interrumpida" : "");
        if (!stopAfterCell.current) setError(String(reason));
      }
    } finally {
      running.current = false;
      if (mounted.current) {
        setActiveCell(null);
        setLive(null);
      }
    }
  }

  async function interrupt() {
    stopAfterCell.current = true;
    try {
      await ipc.interruptNotebook(projectId, id);
    } catch (reason) { setError(String(reason)); }
  }

  async function changeKernel(selectInterpreter: boolean) {
    setChangingKernel(true);
    setError("");
    try {
      let path: string | null = null;
      if (selectInterpreter) {
        const selection = await open({ title: "Elegir ejecutable de Python", multiple: false, directory: false });
        if (typeof selection !== "string") return;
        path = selection;
      }
      await ipc.restartNotebook(projectId, id);
      if (selectInterpreter) setInterpreter(path);
      setStatus("El kernel se iniciará al ejecutar una celda");
    } catch (reason) { setError(String(reason)); }
    finally { setChangingKernel(false); }
  }

  function move(index: number, offset: -1 | 1) {
    const current = contentRef.current;
    if (!current || running.current) return;
    const cells = [...current.cells];
    [cells[index], cells[index + offset]] = [cells[index + offset], cells[index]];
    update({ ...current, cells });
  }

  function addCell(type: "code" | "markdown") {
    const current = contentRef.current;
    if (current) update({ ...current, cells: [...current.cells, newNotebookCell(type)] });
  }

  function executeAll() {
    const ids = contentRef.current?.cells.filter(cell => cell.cell_type === "code").map(cell => cell.id) ?? [];
    void execute(ids);
  }

  const language = content?.metadata.language_info?.name ?? content?.metadata.kernelspec?.language;
  const python = typeof language !== "string" || language.toLowerCase() === "python";
  const locked = disabled || activeCell !== null || changingKernel;
  const hasContent = content !== null;
  const hasCode = content?.cells.some(cell => cell.cell_type === "code") ?? false;
  const canInterrupt = activeCell !== null && !stopAfterCell.current;
  const actions = useRef({ addCell, executeAll, interrupt, changeKernel });
  actions.current = { addCell, executeAll, interrupt, changeKernel };

  // Publish only visible control state to the ribbon. Clicks use the latest notebook actions.
  useLayoutEffect(() => {
    if (!active) return;
    onFileToolsChange(
      <div className="ribbon-group notebook-file-tools" role="group" aria-label="Acciones del cuaderno">
        <span className="ribbon-divider" aria-hidden="true" />
        <button type="button" disabled={locked || !hasContent} onClick={() => actions.current.addCell("code")}>+ Python</button>
        <button type="button" disabled={locked || !hasContent} onClick={() => actions.current.addCell("markdown")}>+ Markdown</button>
        <button type="button" disabled={locked || !python || !hasCode} onClick={() => actions.current.executeAll()}>Ejecutar todo</button>
        <button type="button" disabled={!canInterrupt} onClick={() => void actions.current.interrupt()}>Interrumpir</button>
        <button type="button" disabled={locked || !python} onClick={() => void actions.current.changeKernel(false)}>Reiniciar kernel</button>
        <button type="button" aria-label="Elegir entorno Python" disabled={locked || !python} title={interpreter ?? "Python configurado en Tablune"} onClick={() => void actions.current.changeKernel(true)}>Entorno Python…</button>
      </div>,
    );
    return () => onFileToolsChange(null);
  }, [active, canInterrupt, hasCode, hasContent, interpreter, locked, onFileToolsChange, python]);

  return <section className="notebook-editor" hidden={!active} aria-label={notebook.name}>
    {status && <p className="notebook-status" role="status">{status}</p>}
    {!python && <p className="notebook-status">Este cuaderno usa {language}. Tablune ejecuta celdas de Python.</p>}
    {error && <p className="notebook-status notebook-error" role="alert">{error}</p>}
    {!content && !error && active && <p className="notebook-status">Abriendo cuaderno…</p>}
    <div className="notebook-cells">
      {content?.cells.map((cell, index) => {
        const code = cell.cell_type === "code";
        const executing = cell.id === activeCell;
        const label = `Celda ${index + 1} · ${code ? "Python" : cell.cell_type === "raw" ? "Texto sin formato" : "Markdown"}`;
        const renderHeader = (toggle?: ReactNode) => (
          <header>
            <span>{code ? `Python [${executing ? "*" : cell.execution_count ?? " " }]` : label.split(" · ")[1]}</span>
            {code && <button type="button" title="Shift+Enter" disabled={locked || !python} onClick={() => void execute([cell.id])}>Ejecutar</button>}
            {toggle}
            <button type="button" disabled={locked || index === 0} aria-label={`Subir celda ${index + 1}`} onClick={() => move(index, -1)}>↑</button>
            <button type="button" disabled={locked || index === content.cells.length - 1} aria-label={`Bajar celda ${index + 1}`} onClick={() => move(index, 1)}>↓</button>
            {code && Boolean(cell.outputs?.length) && <button type="button" disabled={locked} onClick={() => patchCell(cell.id, { outputs: [], execution_count: null })}>Borrar salida</button>}
            <button type="button" disabled={locked} aria-label={`Eliminar celda ${index + 1}`} onClick={() => update({ ...content, cells: content.cells.filter(item => item.id !== cell.id) })}>Eliminar</button>
          </header>
        );
        const editSource = (source: string) => patchCell(cell.id, { source });
        return <article key={cell.id} className={executing ? "notebook-cell running" : "notebook-cell"} aria-label={label}
          onKeyDown={event => {
            if (event.key !== "Enter" || !event.shiftKey || !code || !python) return;
            event.preventDefault();
            void execute([cell.id]);
          }}>
          {code ? <>
            {renderHeader()}
            <PythonMacroEditor value={sourceText(cell.source)} label={label} disabled={locked} onChange={editSource} />
            <NotebookOutputs outputs={(executing ? live : cell.outputs) ?? []} />
          </> : <MarkdownCell cell={cell} disabled={locked} label={label} onChange={editSource} renderHeader={renderHeader} />}
        </article>;
      })}
    </div>
  </section>;
}
