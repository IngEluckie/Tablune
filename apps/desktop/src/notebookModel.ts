export interface NotebookSummary {
  id: string;
  name: string;
  revision: number;
}

export type Multiline = string | string[];
export type RichData = Record<string, unknown>;

export interface NotebookOutput {
  output_type: string;
  name?: string;
  text?: Multiline;
  data?: RichData;
  traceback?: string[];
  ename?: string;
  evalue?: string;
}

export interface NotebookCell {
  id: string;
  cell_type: "code" | "markdown" | "raw";
  source: Multiline;
  metadata: Record<string, unknown>;
  attachments?: Record<string, RichData>;
  outputs?: NotebookOutput[];
  execution_count?: number | null;
}

export interface NotebookContent {
  nbformat: number;
  nbformat_minor: number;
  metadata: {
    language_info?: { name?: string };
    kernelspec?: { language?: string };
    [key: string]: unknown;
  };
  cells: NotebookCell[];
}

export interface NotebookExecution {
  outputs: NotebookOutput[];
  executionCount: number | null;
  failed: boolean;
}

export function sourceText(value: unknown): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.every(part => typeof part === "string") ? value.join("") : "";
}

export function staticImage(data: RichData | undefined): string | undefined {
  for (const mime of ["image/png", "image/jpeg"]) {
    const value = sourceText(data?.[mime]).replace(/\s/g, "");
    if (value && /^[A-Za-z0-9+/]+={0,2}$/.test(value)) return `data:${mime};base64,${value}`;
  }
}

export function newNotebookCell(type: "code" | "markdown"): NotebookCell {
  const cell = { id: crypto.randomUUID(), cell_type: type, source: "", metadata: {} };
  return type === "code" ? { ...cell, outputs: [], execution_count: null } : cell;
}
