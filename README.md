<p align="center">
  <img src="apps/desktop/public/brand/tablune-icon.png" alt="" width="128" />
  <img src="apps/desktop/public/brand/tablune-wordmark.png" alt="Tablune Sheets" width="420" />
</p>

# Tablune Sheets

Tablune Sheets is a desktop CSV editor and a Python-powered spreadsheet for local data projects, built with Rust, Tauri, React, and TypeScript.

The initial release targets macOS for development and validation, while preserving a cross-platform architecture for Windows 11.

## Current scope (0.5)

- Create Jupyter notebooks from Home or inside projects, open and export `.ipynb` files, and run Python cells locally

- Create standalone canvases from Home, save portable `.tlcanvas` files, or keep canvases with linked document cards in projects
- Wrap text in normal and merged cells with automatic row heights from Formato
- Merge, merge and center, or unmerge project sheet cells from Formato ([guide](docs/merged-cells.md))
- Edit with floating properties, grouping, alignment and undo/redo; export PNG/SVG
- Save portable canvases in format-9 projects; read earlier formats ([canvas guide](docs/canvas.md))

- Mixed project explorer with nested folders and creation/import destinations
- Drag/menu moves, logical breadcrumbs, and content-preserving folder removal
- Format-5 organization and recovery with backward reading

- Create standalone Markdown documents or keep them alongside tables in projects
- Edit visually with live formatting, a `/` block menu, or Markdown source mode
- Import local PNG/JPEG images, find text, navigate headings, and undo across editor modes
- Save standalone documents with portable image folders, or embed everything in a format-9 project
- Recover unsaved Markdown and protect pending edits when saving or closing


- Insert embedded PNG/JPEG images into project cells, preview them, and copy them between projects
- Write cell formulas such as `=B1 + C1` in project sheets and recalculate affected cells automatically
- Use relative/absolute references, ranges, Python expressions, and project-defined functions
- Edit the original formula in a formula bar while the grid shows its result
- Apply cell types, copy formulas with adjusted references, paste values, and undo structural changes
- Format project cells with the **Formato** tab: text, colors, borders, alignment and quick styles ([guide](docs/cell-styles.md))
- Save formulas, original text, function drafts/applied code, and cached results in format-9 projects
- Calculate automatically after edits; reopen saved results without executing Python

- Start from Home with recent files and multiple open workspaces
- Create, save, and reopen self-contained `.tablune` projects
- Keep editable tables, Python scripts, column settings, and views together
- Reuse a Python script with another input table and create independent result tables
- Import CSV data into a project or create a project from an edited CSV
- Create a new CSV document
- Open and inspect UTF-8 CSV, TSV, and semicolon-delimited files
- Zoom each sheet from View, with trackpad pinch or Ctrl+mouse wheel
- Edit cell values in a virtualized canvas grid
- Insert and delete rows and columns
- Copy, cut, and paste tabular data
- Undo and redo edits
- Save and Save As without silently coercing textual values
- Detect and retain the delimiter and line-ending convention when practical
- Find and replace values with document, range, and cell scopes
- Suggest and persist a non-destructive header row
- Protect unsaved work and restore a recovery snapshot after an unexpected exit
- Sort and filter without mutating the source document
- Explore facets, inferred column types, and column quality profiles
- Export the current view or explicitly apply a sort to the document

Project tables are calculable sheets. Cross-sheet references, multi-cell formula outputs, Excel formula compatibility, cell formatting, XLSX, pipelines, external linked sources, and out-of-memory processing remain outside this release.

## Architecture

- `apps/desktop`: Tauri desktop shell and React user interface
- `crates/tablune-core`: in-memory table model and edit operations
- `crates/tablune-csv`: CSV parsing, dialect detection, and serialization
- `crates/tablune-history`: reusable undo and redo history
- `docs`: product scope and technical decisions

## Prerequisites

- Rust stable toolchain
- Node.js 22 or newer
- pnpm
- macOS: Xcode Command Line Tools
- Windows 11: Microsoft C++ Build Tools and WebView2

## Run on macOS

```bash
xcode-select --install
corepack enable
pnpm install
pnpm dev
```

## Install on Linux (CachyOS / Arch)

Install Rust, Node.js 22+, npm, Python 3.10+, `base-devel`, and
`webkit2gtk-4.1`, then run this from the repository as your normal user:

```bash
bash scripts/install-linux.sh
```

The script downloads the pinned pnpm version, installs locked dependencies, and
builds a release with its Python resources. It installs into `~/.local` and adds
**Tablune Sheets** with its icon to the application menu. It requires Internet
access during the first build and does not require `sudo`. Run the same command
again to rebuild and update the installation. Linux compilation and GUI behavior
must be validated on the target machine.

## MCP integration

The [local MCP connector](integrations/mcp/README.md) reads saved projects by default.
With `--enable-edit`, it can also edit cell values and Markdown notes in open projects,
using revision checks, editor synchronization, and Tablune's normal save operations.
Live editing requires the updated desktop app to be running.

## Quality checks

```bash
pnpm check
pnpm --dir apps/desktop test
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

## Current milestone

Tablune 0.5 adds Python calculation inside existing project sheets. Rust owns original cell content, dependency analysis, revisions, history, and persistence; a reusable Python child evaluates validated expressions and user functions. Grid rendering remains windowed. CSV files remain textual documents; saved files normalize quoting into valid CSV using the detected dialect.

## Working with projects

Choose **New project** on Home, import CSV tables, and create or import a Python script. In the script editor, choose an input table and **Run in background**. Continue editing or run another script while it works. The global **Python jobs** panel shows live consoles, individual cancellation and result previews; select **Create result table** when a job completes. Two background scripts run concurrently, with additional jobs queued independently of formula calculation. **Back to project items** returns to the table and script list without discarding edits. Each accepted execution adds an editable copy; it never overwrites the input or a previous result. Saving a project stores all its tables and scripts in one `.tablune` file. Reopen it later and select a different table to reuse the script.

CSV workspaces retain their existing macro panel and save behavior, and also offer **Run in background** with results in the jobs panel. Background jobs use a selectable time limit (10 minutes by default) and last only for the current app session. **Create project from this CSV** copies the current in-memory data and view, including unsaved edits, while leaving the original CSV open. Exporting a table produces a CSV and does not save the project.

The header uses compact icons for the autosave toggle and save status. Hover for descriptions, including pending changes, saving, missing location, or an error; the retry action remains available as an icon after a failed save. Click a ribbon section (or activate its button with Enter/Space) to open or change its tools. Hovering the header never opens or switches panels, and pinning remains available.

## Project explorer

The left sidebar contains one folder tree for tables, Markdown documents, and Python scripts. Use **＋** to create a folder/item or import CSV, Markdown, or Python into the selected folder (selecting a file uses its parent). Click the project name to target the root. Folders can mix item types and contain nested folders.

CSV and Markdown rows hide the final `.csv` and `.md` extensions; tooltips and file actions retain the full names. Drag between rows to reorder items: an insertion line and a destination label show the final position. Drop in the center of a folder or on the project root to move an item to its end, or use **⋯ → Mover a…**. Use **Renombrar** or F2 to rename, and **Quitar carpeta y conservar contenido** to lift children to the parent without deleting documents. Sibling folder-name conflicts and invalid moves are rejected before changing the project. Item menus also export content or duplicate a table. Expansion and custom sibling order are remembered locally per project on this device, using stable item IDs; new items follow the custom order. Reordering does not change file names, paths, or project contents. Breadcrumbs show the active item's logical path. Scripts still edit beside the active table; returning to the explorer retains its state. **Funciones del proyecto** remains a fixed project-wide tool.

To rename directly in the explorer, click a name, pause, and click it again. Enter or leaving the field saves; Escape cancels. A fast double-click or a drag does not start renaming. Rename fields edit only the base name of CSV, Markdown, and Python files and retain the original extension automatically, including when an extension is pasted with the new name.

Folders live inside the portable `.tablune` project. They do not create local directories, alter Python imports, or change script input bindings. Old projects open with their items at the root; their next save writes format 9.

## Python in cells

While editing a cell or its formula bar, **Enter** saves and selects the cell below; **Tab** saves and selects the cell to the right. **Shift+Enter** moves up and **Shift+Tab** moves left. Navigation keeps the next cell visible and skips complete merged regions. These shortcuts work in standalone CSV files and project sheets; formula suggestions still accept Enter/Tab before committing a completed formula.

The row count reports existing data, not an editing limit. Blank rows remain editable with sorting or filters active, and the grid adds more blank space as it grows. Cell edits, new rows, undo/redo of values, and background formula results keep the current row positions. New rows stay visible while you complete them, even if they do not yet match the filter. Choose a sort/filter again to refresh the view, or use **Quitar filtros y ordenación** to show all rows in their original order without deleting data. Reopening a project applies its saved sort/filter settings again.

In a project sheet, enter `10` in B1, `20` in C1, and `=B1 + C1` in A1. A1 automatically displays `30`, retains its formula, and updates when B1 or C1 changes. Imported headers remain visible in row 1; all project columns use A, B, C addresses.

Use **Fórmulas → Insertar función** to open the searchable side catalog. It explains the built-ins in Spanish and lists applied project functions with their signatures and docstrings. Inserting a function starts an editable formula; click a cell or drag a range to supply its arguments, then press Enter. The formula bar also suggests built-ins and applied project functions. **Funciones del proyecto → Nueva función** appends a template to the existing module; apply it in the Functions editor when ready.

**Σ Autosuma** proposes a formula and an editable destination before writing. Select a range, or an empty cell below/to the right of contiguous numbers. Review the highlighted range and choose **Insertar suma**. Occupied destinations and destinations inside the summed range are rejected. Autosuma requires a sheet view without sorting or filters. Calculation controls in **Fórmulas** recalculate all formulas or cancel the current calculation; browsing the catalog never runs Python.

Open **Functions**, define a function, and choose **Apply functions**:

```python
def precio_final(base, impuesto):
    return round(base * (1 + impuesto), 2)
```

Use it in a cell as `=precio_final(B2, C2)`. Editing the module saves a draft; only a successful explicit application changes the active functions. `=sum(cells("B2:B10"))` reads a row-major range. Empty cells become `None`, and `00123` remains text. An initial apostrophe forces literal text.

Python 3.10+ and any imported packages must already be installed in the user-selected environment. Projects contain source code, not Python installations or dependencies. Opening a project restores saved results and their pending status without executing Python. Editing formula inputs calculates affected cells automatically; **Recalcular todo** explicitly refreshes all formulas. Saved current results can be viewed and exported without Python installed. Unfinished results remain pending until an edit or explicit recalculation. User functions run with normal interpreter permissions, and the separate process is not a security sandbox. Exporting or transforming a sheet requires current results without formula errors. See [project and formula behavior](docs/projects.md) and [validation](docs/validation-0.5.md).

## Jupyter notebooks

Choose **Nuevo cuaderno Python** on Home or from the project explorer's **＋**
menu. Open an existing `.ipynb` from **Open…**, or import a copy into a project
with **Importar .ipynb…**. Use **Exportar .ipynb…** in the explorer to share a
project notebook with Jupyter.

Add Python or Markdown cells from the notebook toolbar. Run a Python cell with
**Shift+Enter**, or select **Ejecutar todo** to run the cells in document order
until the first error. Output appears below the cell, including text, errors,
and PNG/JPEG figures. For Matplotlib figures, install Matplotlib in the notebook's
environment and use `%matplotlib inline`. The saved file retains Jupyter metadata
and additional output formats for other notebook applications.

**Entorno Python…** selects a local Python 3.10+ executable with `ipykernel`
installed. Installing `ipykernel` in the chosen environment also installs
`jupyter_client`. Each notebook starts its own session when the first cell runs.
The working directory starts alongside the saved notebook or project, or in the
user's home directory for an unsaved file. **Reiniciar kernel** clears variables.
Tablune saves cells and outputs and reopens them without running Python. Python
code runs with the permissions of the selected local user.

Projects with notebooks use archive format 10. Projects without notebooks still
save as format 9. The project explorer can rename or move a notebook without
changing the notebook's Jupyter contents. Each notebook file is limited to 32 MiB.

## Markdown documents

Choose **New document** on Home, or **Explorer ＋ → Nuevo documento** inside a project.
Use **Visual** for live editing and **Markdown code** for source. Type `/` for blocks,
select text for formatting, use **Insert image…**, or paste/drop an image. Selecting
an image exposes its description. **Find** (Ctrl/Cmd+F) and **Outline** navigate
the document. Ctrl/Cmd+S saves the file or its containing project.

Standalone `.md`/`.markdown` files save imported images in a neighboring
`<filename>.assets` folder. Move that folder with the Markdown file. Project
documents and images are embedded in `.tablune`; **Export Markdown…** writes an
independent document plus its resources without saving the project.

HTML, front matter and unsupported rich-text syntax stay in source mode. Remote
images and paths outside an imported document's directory tree are retained as
references but are not loaded; use Insert image to embed them locally. Projects
saved by this version use format 9 and require an application supporting format 9.
See [Markdown behavior and validation](docs/markdown.md).
