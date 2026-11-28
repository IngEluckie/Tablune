//! Project ownership and lifecycle. Lock order: registry -> project -> table.
use super::*;
#[path = "project_archive.rs"]
mod archive;
#[path = "mcp_bridge.rs"]
pub mod bridge;
#[path = "canvas.rs"]
pub mod canvas;
#[path = "notebook.rs"]
pub mod notebook;
#[path = "project_tree.rs"]
mod tree;
pub use tree::{ProjectFolder, ProjectOrganization};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptSummary {
    pub id: String,
    pub name: String,
    pub code: String,
    pub revision: u64,
    pub input_table_id: Option<String>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FunctionsData {
    pub draft: String,
    pub applied: String,
    pub revision: u64,
    pub draft_revision: u64,
}
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalculationSummary {
    pub running: bool,
    pub paused: bool,
    pub error: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableMetadata {
    #[serde(default)]
    pub sheet: SheetData,
    pub id: String,
    pub name: String,
    pub dialect: CsvDialect,
    pub header_enabled: bool,
    pub column_types: HashMap<usize, ColumnType>,
    pub view: ViewState,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectData {
    #[serde(default)]
    pub standalone_canvas: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub standalone_notebook: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notebooks: Vec<notebook::NotebookDocument>,
    #[serde(default)]
    pub canvases: Vec<canvas::CanvasDocument>,
    #[serde(default)]
    pub organization: ProjectOrganization,
    #[serde(default)]
    pub markdown: Vec<super::markdown::MarkdownDocument>,
    #[serde(default)]
    pub assets: crate::images::Assets,
    #[serde(default)]
    pub functions: FunctionsData,
    pub version: u8,
    pub id: String,
    pub name: String,
    pub tables: Vec<TableMetadata>,
    pub scripts: Vec<ScriptSummary>,
    #[serde(skip)]
    pub rows: Vec<Vec<Vec<String>>>,
}
fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTableSummary {
    pub id: String,
    pub document: DocumentSummary,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub standalone_canvas: bool,
    pub standalone_notebook: bool,
    pub notebooks: Vec<notebook::NotebookSummary>,
    pub canvases: Vec<canvas::CanvasDocument>,
    pub organization: ProjectOrganization,
    pub markdown: Vec<super::markdown::MarkdownDocument>,
    pub functions: FunctionsData,
    pub calculation: CalculationSummary,
    pub project_id: u64,
    pub persistent_id: String,
    pub name: String,
    pub path: Option<String>,
    pub dirty: bool,
    pub revision: String,
    pub tables: Vec<ProjectTableSummary>,
    pub scripts: Vec<ScriptSummary>,
}
pub struct ProjectHandle {
    id: u64,
    session: Mutex<ProjectSession>,
    documents: Mutex<HashMap<u64, DocumentHandle>>,
    closed: std::sync::atomic::AtomicBool,
    save: Mutex<()>,
}
impl ProjectHandle {
    fn new(project: ProjectSession) -> Self {
        let documents = project
            .tables
            .iter()
            .map(|h| (h.lock().expect("new table lock").identity, h.clone()))
            .collect();
        Self {
            id: project.runtime_id,
            session: Mutex::new(project),
            documents: Mutex::new(documents),
            closed: std::sync::atomic::AtomicBool::new(false),
            save: Mutex::new(()),
        }
    }
}
pub(crate) fn update_directory(
    handle: &Arc<ProjectHandle>,
    project: &ProjectSession,
) -> Result<(), String> {
    let documents = project
        .tables
        .iter()
        .map(|h| Ok((lock_document(h)?.identity, h.clone())))
        .collect::<Result<HashMap<_, _>, String>>()?;
    *handle
        .documents
        .lock()
        .map_err(|_| "Table directory unavailable")? = documents;
    Ok(())
}
pub struct ProjectSession {
    pub(super) image_assets: crate::images::SharedAssets,
    pub(crate) runtime_id: u64,
    pub(super) data: ProjectData,
    path: Option<PathBuf>,
    pub(super) tables: Vec<DocumentHandle>,
    pub(super) calculation: CalculationSummary,
    pub(super) calculation_generation: u64,
    saved_signature: String,
    // Runtime-only baseline: opening/recovery must never authorize a calculation.
    calculation_checkpoint: (u64, HashMap<u64, u64>),
}
struct ProjectSaveSnapshot {
    data: ProjectData,
    signature: String,
    table_states: HashMap<u64, u64>,
}
struct ProjectPathReservation {
    _path: FilePathOperation,
}
impl ProjectPathReservation {
    fn acquire(path: &Path) -> Result<Self, String> {
        if !notebook::is_path(path)
            && !path.extension().is_some_and(|e| {
                e.eq_ignore_ascii_case("tablune") || e.eq_ignore_ascii_case("tlcanvas")
            })
        {
            return Err("Use the .tablune, .tlcanvas or .ipynb extension".into());
        }
        Ok(Self {
            _path: FilePathOperation::acquire(path)?,
        })
    }
}
fn persistent_id() -> String {
    format!(
        "{:x}-{:x}-{:x}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        std::process::id(),
        next_session_identity()
    )
}
fn name(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > 240 || value.chars().any(char::is_control) {
        return Err("Enter a name between 1 and 240 bytes without control characters".into());
    }
    Ok(value.into())
}
fn unique_name(base: &str, existing: impl Iterator<Item = String>) -> String {
    let names: HashSet<_> = existing.collect();
    if !names.contains(base) {
        return base.into();
    }
    for i in 2.. {
        let candidate = format!("{base} ({i})");
        if !names.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!()
}
fn registry(
    state: &WorkspaceState,
) -> Result<std::sync::MutexGuard<'_, Vec<Arc<ProjectHandle>>>, String> {
    state
        .projects
        .lock()
        .map_err(|_| "Project registry unavailable".into())
}
pub(crate) fn handle(state: &WorkspaceState, id: u64) -> Result<Arc<ProjectHandle>, String> {
    for item in registry(state)?.iter() {
        if item.id == id {
            return Ok(item.clone());
        }
    }
    Err("Project is no longer open".into())
}
pub(crate) fn lock_project(
    handle: &Arc<ProjectHandle>,
) -> Result<std::sync::MutexGuard<'_, ProjectSession>, String> {
    let project = handle.session.lock().map_err(|_| "Project unavailable")?;
    if handle.closed.load(AtomicOrdering::Acquire) {
        return Err("Project is no longer open".into());
    }
    Ok(project)
}
pub(super) fn find_document(state: &WorkspaceState, id: u64) -> Result<DocumentHandle, String> {
    let projects = registry(state)?.clone();
    for project in projects {
        if let Some(document) = project
            .documents
            .lock()
            .map_err(|_| "Table directory unavailable")?
            .get(&id)
        {
            return Ok(document.clone());
        }
    }
    Err(format!("document {id} is not open"))
}
impl ProjectSession {
    fn from_data(
        mut data: ProjectData,
        path: Option<PathBuf>,
        dirty: bool,
    ) -> Result<Self, String> {
        archive::validate(&data)?;
        let image_assets = Arc::new(Mutex::new(data.assets.clone()));
        let runtime_id = next_session_identity();
        let mut tables = Vec::new();
        for (meta, rows) in data.tables.iter().zip(std::mem::take(&mut data.rows)) {
            let mut session = session_from_recovery(RecoveryPayload {
                rows,
                path: None,
                dialect: meta.dialect,
                header_enabled: meta.header_enabled,
                column_types: meta.column_types.clone(),
            });
            session.image_assets = image_assets.clone();
            session.sheet = meta.sheet.clone();
            // Keep saved caches and pending flags; loading does not change inputs.
            for meta in session.sheet.cells.values_mut().filter(|m| m.formula) {
                if meta.cached.is_none() {
                    meta.pending = true;
                }
            }
            session.sync_sheet();
            session.project_id = Some(runtime_id);
            session.title = Some(meta.name.clone());
            session.view = meta.view.clone();
            session.saved_state = session.current_state;
            session.rebuild_view();
            tables.push(Arc::new(Mutex::new(session)));
        }
        let mut project = Self {
            image_assets,
            runtime_id,
            data,
            path,
            tables,
            saved_signature: String::new(),
            calculation_checkpoint: Default::default(),
            calculation: CalculationSummary::default(),
            calculation_generation: 0,
        };
        project.checkpoint_calculation()?;
        project.data.version = project.data.version.max(9);
        project.data.rows.clear();
        if !dirty {
            project.saved_signature = project.signature()?;
        }
        Ok(project)
    }
    pub(super) fn checkpoint_calculation(&mut self) -> Result<(), String> {
        self.calculation_checkpoint = (
            self.data.functions.revision,
            self.tables
                .iter()
                .map(|table| {
                    let s = lock_document(table)?;
                    Ok((s.identity, s.calculation_input_revision))
                })
                .collect::<Result<_, String>>()?,
        );
        Ok(())
    }
    /// Automatic requests only run after a content edit or applied function change.
    /// Navigation, opening, recovery and failed/cancelled jobs cannot start Python.
    pub(super) fn begin_calculation(&mut self, force: bool) -> Result<bool, String> {
        if self.calculation.running {
            return Ok(false);
        }
        let sessions = self
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()?;
        let inputs = (
            self.data.functions.revision,
            sessions
                .iter()
                .map(|s| (s.identity, s.calculation_input_revision))
                .collect(),
        );
        if !force && inputs == self.calculation_checkpoint {
            return Ok(false);
        }
        self.calculation_checkpoint = inputs;
        let mut pending = false;
        for mut s in sessions {
            if force && s.sheet.formulas().next().is_some() {
                s.sheet.invalidate_all();
                s.calculation_revision += 1;
            }
            pending |= s.sheet.formulas().any(|(_, m)| m.pending);
        }
        if !pending {
            return Ok(false);
        }
        self.calculation.paused = false;
        self.calculation.error = None;
        self.calculation.running = true;
        self.calculation_generation += 1;
        Ok(true)
    }
    fn prepare_save(&self) -> Result<ProjectSaveSnapshot, String> {
        let sessions = self
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ProjectSaveSnapshot {
            data: self.snapshot_with(&sessions),
            signature: self.signature_with(&sessions)?,
            table_states: sessions
                .iter()
                .map(|s| (s.identity, s.current_state))
                .collect(),
        })
    }
    fn finish_save(
        &mut self,
        destination: PathBuf,
        snapshot: ProjectSaveSnapshot,
    ) -> Result<ProjectSummary, String> {
        for handle in &self.tables {
            let mut session = lock_document(handle)?;
            if let Some(saved) = snapshot.table_states.get(&session.identity) {
                session.saved_state = *saved;
            }
        }
        self.path = Some(destination);
        self.saved_signature = snapshot.signature;
        self.summary()
    }
    #[cfg(test)]
    fn save_to(&mut self, destination: PathBuf) -> Result<ProjectSummary, String> {
        let snapshot = self.prepare_save()?;
        archive::write(&destination, &snapshot.data)?;
        self.finish_save(destination, snapshot)
    }
    fn signature_with(
        &self,
        sessions: &[std::sync::MutexGuard<'_, DocumentSession>],
    ) -> Result<String, String> {
        let states: Vec<_> = sessions
            .iter()
            .map(|s| {
                (
                    s.identity,
                    s.revision,
                    s.current_state,
                    s.calculation_revision,
                )
            })
            .collect();
        serde_json::to_string(&(&self.data, states)).map_err(|e| e.to_string())
    }
    fn signature(&self) -> Result<String, String> {
        let sessions = self
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()?;
        self.signature_with(&sessions)
    }
    pub(crate) fn summary(&self) -> Result<ProjectSummary, String> {
        let sessions = self
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()?;
        let revision = self.signature_with(&sessions)?;
        // Compact UI fingerprint; the full signature remains internal for equality.
        use std::hash::{Hash, Hasher};
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        revision.hash(&mut hash);
        for s in &sessions {
            s.calculation_revision.hash(&mut hash);
        }
        Ok(ProjectSummary {
            standalone_canvas: self.data.standalone_canvas,
            standalone_notebook: self.data.standalone_notebook,
            notebooks: self
                .data
                .notebooks
                .iter()
                .map(|doc| doc.summary.clone())
                .collect(),
            canvases: self.data.canvases.clone(),
            organization: self.data.organization.clone(),
            markdown: self.data.markdown.clone(),
            functions: self.data.functions.clone(),
            calculation: CalculationSummary {
                running: self.calculation.running,
                paused: self.calculation.paused,
                error: self.calculation.error.clone(),
            },
            project_id: self.runtime_id,
            persistent_id: self.data.id.clone(),
            name: self.data.name.clone(),
            path: self.path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            dirty: revision != self.saved_signature,
            revision: format!("{:x}", hash.finish()),
            tables: self
                .data
                .tables
                .iter()
                .zip(&sessions)
                .map(|(m, s)| ProjectTableSummary {
                    id: m.id.clone(),
                    document: s.summary(),
                })
                .collect(),
            scripts: self.data.scripts.clone(),
        })
    }
    fn snapshot_with(
        &self,
        sessions: &[std::sync::MutexGuard<'_, DocumentSession>],
    ) -> ProjectData {
        let mut data = self.data.clone();
        data.assets = self
            .image_assets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for (meta, session) in data.tables.iter_mut().zip(sessions) {
            meta.sheet = session.sheet.clone();
            meta.dialect = session.dialect;
            meta.header_enabled = session.header_enabled;
            meta.column_types = session.column_types.clone();
            meta.view = session.view.clone();
        }
        data.rows = sessions
            .iter()
            .map(|s| s.document.rows().to_vec())
            .collect();
        crate::images::retain_referenced(&mut data);
        data
    }
    fn add_notebook(
        &mut self,
        title: &str,
        content: serde_json::Value,
        folder: Option<String>,
    ) -> Result<(), String> {
        self.ensure_folder(folder.as_deref())?;
        let title = unique_name(
            &tree::folder_name(title)?,
            self.data
                .notebooks
                .iter()
                .map(|doc| doc.summary.name.clone()),
        );
        let doc = notebook::NotebookDocument::new(tree::folder_name(&title)?, content);
        if let Some(folder) = folder {
            self.data
                .organization
                .item_folders
                .insert(doc.summary.id.clone(), folder);
        }
        self.data.notebooks.push(doc);
        self.data.version = notebook::FORMAT;
        Ok(())
    }

    fn add_table(&mut self, mut session: DocumentSession, title: &str) -> Result<u64, String> {
        let title = unique_name(
            &name(title)?,
            self.data.tables.iter().map(|m| m.name.clone()),
        );
        session.path = None;
        session.image_assets = self.image_assets.clone();
        session.project_id = Some(self.runtime_id);
        session.title = Some(title.clone());
        session.sync_sheet();
        session.rebuild_view();
        self.data.tables.push(TableMetadata {
            sheet: session.sheet.clone(),
            id: persistent_id(),
            name: title,
            dialect: session.dialect,
            header_enabled: session.header_enabled,
            column_types: session.column_types.clone(),
            view: session.view.clone(),
        });
        let id = session.identity;
        self.tables.push(Arc::new(Mutex::new(session)));
        Ok(id)
    }
    pub(crate) fn script_input(
        &self,
        script_id: &str,
    ) -> Result<(ScriptSummary, DocumentHandle), String> {
        let script = self
            .data
            .scripts
            .iter()
            .find(|s| s.id == script_id)
            .ok_or("Script is no longer available")?
            .clone();
        let index = self
            .data
            .tables
            .iter()
            .position(|t| Some(&t.id) == script.input_table_id.as_ref())
            .ok_or("Choose an input table")?;
        Ok((script, self.tables[index].clone()))
    }
    pub(crate) fn add_result(
        &mut self,
        rows: Vec<Vec<String>>,
        input: &MacroDocumentSnapshot,
        script_name: &str,
    ) -> Result<(), String> {
        let mut session = session_from_recovery(RecoveryPayload {
            rows,
            path: None,
            dialect: CsvDialect {
                delimiter: input.delimiter.as_bytes()[0],
                line_ending: input.line_ending,
            },
            header_enabled: input.header_enabled,
            column_types: HashMap::new(),
        });
        session.view = ViewState::default();
        session.rebuild_view();
        self.add_table(
            session,
            &format!("{} result", script_name.trim_end_matches(".py")),
        )?;
        Ok(())
    }
}
pub(super) fn summaries(state: &WorkspaceState) -> Result<Vec<ProjectSummary>, String> {
    let handles = registry(state)?.clone();
    handles.iter().map(|p| lock_project(p)?.summary()).collect()
}
pub(super) fn ensure_not_project_path(state: &WorkspaceState, path: &Path) -> Result<(), String> {
    let handles = registry(state)?.clone();
    for project in &handles {
        if lock_project(project)?
            .path
            .as_deref()
            .is_some_and(|p| canonical_key(p) == canonical_key(path))
        {
            return Err("An open project already uses this path".into());
        }
    }
    if path.extension().is_some_and(|e| {
        e.eq_ignore_ascii_case("tablune")
            || e.eq_ignore_ascii_case("tlcanvas")
            || e.eq_ignore_ascii_case("ipynb")
    }) {
        return Err("Use project open/save for .tablune files".into());
    }
    Ok(())
}
#[tauri::command]
pub async fn project_new(
    app: AppHandle,
    name: String,
    source_document_id: Option<u64>,
) -> Result<ProjectSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        project_new_internal(&app.state::<WorkspaceState>(), name, source_document_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
pub(super) fn project_new_internal(
    state: &WorkspaceState,
    name: String,
    source_document_id: Option<u64>,
) -> Result<ProjectSummary, String> {
    let source = source_document_id
        .map(|id| document_handle(state, id))
        .transpose()?;
    let mut project = ProjectSession::from_data(
        ProjectData {
            standalone_canvas: false,
            standalone_notebook: false,
            notebooks: Vec::new(),
            canvases: Vec::new(),
            organization: ProjectOrganization::default(),
            markdown: Vec::new(),
            assets: Default::default(),
            functions: FunctionsData::default(),
            version: 1,
            id: persistent_id(),
            name: self::name(&name)?,
            tables: Vec::new(),
            scripts: Vec::new(),
            rows: Vec::new(),
        },
        None,
        true,
    )?;
    if let Some(source) = source {
        let source = lock_document(&source)?;
        let mut table = source.duplicate_to(PathBuf::new());
        table.view = source.view.clone();
        table.rebuild_view();
        project.add_table(table, &source.summary().display_name)?;
    }
    let summary = project.summary()?;
    registry(state)?.push(Arc::new(ProjectHandle::new(project)));
    Ok(summary)
}
fn project_file_kind(path: &Path) -> &'static str {
    if notebook::is_path(path) {
        "notebook"
    } else if path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("tlcanvas"))
    {
        "canvas"
    } else {
        "project"
    }
}

fn project_extension_matches(data: &ProjectData, path: &Path) -> bool {
    data.standalone_canvas == (project_file_kind(path) == "canvas")
        && data.standalone_notebook == notebook::is_path(path)
}

#[tauri::command]
pub async fn project_open(app: AppHandle, path: String) -> Result<ProjectSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        project_open_internal(&app, &app.state::<WorkspaceState>(), path)
    })
    .await
    .map_err(|e| e.to_string())?
}
fn project_open_internal(
    app: &AppHandle,
    state: &WorkspaceState,
    path: String,
) -> Result<ProjectSummary, String> {
    let _reservation = ProjectPathReservation::acquire(Path::new(&path))?;
    let key = canonical_key(Path::new(&path));
    let file = Path::new(&path);
    for item in registry(state)?.clone() {
        let project = lock_project(&item)?;
        if project
            .path
            .as_deref()
            .is_some_and(|p| canonical_key(p) == key)
        {
            remember(app, &path, project_file_kind(file));
            return project.summary();
        }
    }
    let data = if notebook::is_path(file) {
        notebook::standalone(notebook::title(file)?, notebook::read(file)?)
    } else {
        archive::read(file)?
    };
    if !project_extension_matches(&data, file) {
        return Err("File extension does not match its document type".into());
    }
    let project = ProjectSession::from_data(data, Some(PathBuf::from(&path)), false)?;
    let mut registry = registry(state)?;
    for item in registry.iter() {
        let project = lock_project(item)?;
        if project
            .path
            .as_deref()
            .is_some_and(|opened| canonical_key(opened) == key)
        {
            remember(app, &path, project_file_kind(file));
            return project.summary();
        }
    }
    // Standalone CSV commands reject .tablune, but also protect unusual extensions.
    if find_document_by_path(state, Path::new(&path), None)?.is_some() {
        return Err("An open CSV already uses this path".into());
    }
    let summary = project.summary()?;
    registry.push(Arc::new(ProjectHandle::new(project)));
    drop(registry);
    remember(app, &path, project_file_kind(file));
    Ok(summary)
}
#[tauri::command]
pub async fn project_save(
    app: AppHandle,
    project_id: u64,
    path: String,
) -> Result<ProjectSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        project_save_internal(&app, &app.state::<WorkspaceState>(), project_id, path)
    })
    .await
    .map_err(|e| e.to_string())?
}
fn project_save_internal(
    app: &AppHandle,
    state: &WorkspaceState,
    project_id: u64,
    path: String,
) -> Result<ProjectSummary, String> {
    let destination = PathBuf::from(&path);
    let _reservation = ProjectPathReservation::acquire(&destination)?;
    let registry = registry(state)?.clone();
    for p in registry.iter() {
        let p = lock_project(p)?;
        if p.runtime_id != project_id
            && p.path
                .as_deref()
                .is_some_and(|p| canonical_key(p) == canonical_key(&destination))
        {
            return Err("Another project already uses this path".into());
        }
    }
    if find_document_by_path(state, &destination, None)?.is_some() {
        return Err("An open CSV already uses this path".into());
    }
    let handle = registry
        .iter()
        .find(|p| p.id == project_id)
        .cloned()
        .ok_or("Project is no longer open")?;
    drop(registry);
    let _save = handle
        .save
        .try_lock()
        .map_err(|_| "A save is already in progress for this project")?;
    let snapshot = lock_project(&handle)?.prepare_save()?;
    if !project_extension_matches(&snapshot.data, &destination) {
        return Err("File extension does not match its document type".into());
    }
    // File I/O does not hold the project or table edit locks.
    if snapshot.data.standalone_notebook {
        write_bytes_atomic(
            &destination,
            &notebook::encode(snapshot.data.notebooks[0].content()?)?,
        )?;
    } else {
        archive::write(&destination, &snapshot.data)?;
    }
    let summary = lock_project(&handle)?.finish_save(destination, snapshot)?;
    remember(app, &path, project_file_kind(Path::new(&path)));
    if let Err(e) = write_recovery(app, state) {
        report_nonfatal("project recovery after save", &e);
    }
    Ok(summary)
}
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectAction {
    NewNotebook {
        folder_id: Option<String>,
    },
    ImportNotebook {
        path: PathBuf,
        folder_id: Option<String>,
    },
    UpdateNotebook {
        notebook_id: String,
        content: serde_json::Value,
        expected_revision: u64,
    },
    RenameNotebook {
        notebook_id: String,
        name: String,
    },
    DeleteNotebook {
        notebook_id: String,
    },
    NewCanvas {
        name: String,
        folder_id: Option<String>,
    },
    UpdateCanvas {
        canvas_id: String,
        content: serde_json::Value,
        expected_revision: u64,
    },
    RenameCanvas {
        canvas_id: String,
        name: String,
    },
    DuplicateCanvas {
        canvas_id: String,
    },
    DeleteCanvas {
        canvas_id: String,
    },
    CreateFolder {
        name: String,
        parent_id: Option<String>,
    },
    RenameFolder {
        folder_id: String,
        name: String,
    },
    MoveItem {
        item_id: String,
        folder_id: Option<String>,
    },
    RemoveFolder {
        folder_id: String,
    },
    NewDocument {
        name: String,
        folder_id: Option<String>,
    },
    ImportDocument {
        path: String,
        folder_id: Option<String>,
    },
    NewTable {
        #[serde(default)]
        folder_id: Option<String>,
    },
    ImportTable {
        path: String,
        #[serde(default)]
        folder_id: Option<String>,
    },
    RenameTable {
        table_id: String,
        name: String,
    },
    DuplicateTable {
        table_id: String,
    },
    DeleteTable {
        table_id: String,
    },
    NewScript {
        #[serde(default)]
        folder_id: Option<String>,
    },
    UpdateFunctions {
        code: String,
        expected_revision: u64,
    },
    ImportScript {
        name: String,
        code: String,
        #[serde(default)]
        folder_id: Option<String>,
    },
    UpdateScript {
        script_id: String,
        name: String,
        code: String,
        input_table_id: Option<String>,
        expected_revision: u64,
    },
    DeleteScript {
        script_id: String,
    },
}
#[tauri::command]
pub async fn project_action(
    app: AppHandle,
    project_id: u64,
    action: ProjectAction,
) -> Result<ProjectSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let deleted = match &action {
            ProjectAction::DeleteNotebook { notebook_id } => Some(notebook_id.clone()),
            _ => None,
        };
        let summary = apply_action(&app.state::<WorkspaceState>(), project_id, action)?;
        if let Some(id) = deleted {
            app.state::<crate::notebook_kernel::Kernels>()
                .close_notebook(project_id, &id);
        }
        Ok(summary)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn apply_action(
    state: &WorkspaceState,
    project_id: u64,
    action: ProjectAction,
) -> Result<ProjectSummary, String> {
    let handle = handle(state, project_id)?;
    let mut p = lock_project(&handle)?;
    if p.data.standalone_notebook && !matches!(action, ProjectAction::UpdateNotebook { .. }) {
        return Err("Esta acción requiere un proyecto .tablune".into());
    }
    match action {
        ProjectAction::NewNotebook { folder_id } => {
            p.add_notebook("Cuaderno sin título", notebook::empty(), folder_id)?;
        }
        ProjectAction::ImportNotebook { path, folder_id } => {
            p.add_notebook(&notebook::title(&path)?, notebook::read(&path)?, folder_id)?;
        }
        ProjectAction::UpdateNotebook {
            notebook_id,
            content,
            expected_revision,
        } => {
            notebook::encode(&content)?;
            let doc = p
                .data
                .notebooks
                .iter_mut()
                .find(|doc| doc.summary.id == notebook_id)
                .ok_or("No se encontró el cuaderno")?;
            if doc.summary.revision != expected_revision {
                return Err("El cuaderno cambió antes de aplicar la edición".into());
            }
            if doc.content()? != &content {
                doc.content = Some(Arc::new(content));
                doc.summary.revision += 1;
            }
        }
        ProjectAction::RenameNotebook {
            notebook_id,
            name: title,
        } => {
            let title = tree::folder_name(&title)?;
            if p.data
                .notebooks
                .iter()
                .any(|doc| doc.summary.id != notebook_id && doc.summary.name == title)
            {
                return Err("Ya existe un cuaderno con ese nombre".into());
            }
            let doc = p
                .data
                .notebooks
                .iter_mut()
                .find(|doc| doc.summary.id == notebook_id)
                .ok_or("No se encontró el cuaderno")?;
            doc.summary.name = title;
        }
        ProjectAction::DeleteNotebook { notebook_id } => {
            notebook::find(&p.data, &notebook_id)?;
            p.data.notebooks.retain(|doc| doc.summary.id != notebook_id);
            p.data.organization.item_folders.remove(&notebook_id);
        }
        ProjectAction::CreateFolder { name, parent_id } => {
            let name = tree::folder_name(&name)?;
            p.change_organization(|org| {
                org.folders.push(ProjectFolder {
                    id: persistent_id(),
                    name,
                    parent_id,
                });
                Ok(())
            })?;
        }
        ProjectAction::RenameFolder { folder_id, name } => {
            let name = tree::folder_name(&name)?;
            p.change_organization(|org| {
                org.folders
                    .iter_mut()
                    .find(|f| f.id == folder_id)
                    .ok_or("Carpeta no encontrada")?
                    .name = name;
                Ok(())
            })?;
        }
        ProjectAction::MoveItem { item_id, folder_id } => {
            let is_folder = p.data.organization.folders.iter().any(|f| f.id == item_id);
            if !is_folder && !tree::item_ids(&p.data).any(|id| id == &item_id) {
                return Err("Elemento no encontrado".into());
            }
            p.change_organization(|org| {
                if is_folder {
                    org.folders
                        .iter_mut()
                        .find(|f| f.id == item_id)
                        .unwrap()
                        .parent_id = folder_id;
                } else if let Some(parent) = folder_id {
                    org.item_folders.insert(item_id, parent);
                } else {
                    org.item_folders.remove(&item_id);
                }
                Ok(())
            })?;
        }
        ProjectAction::RemoveFolder { folder_id } => {
            p.change_organization(|org| {
                let parent = org
                    .folders
                    .iter()
                    .find(|f| f.id == folder_id)
                    .ok_or("Carpeta no encontrada")?
                    .parent_id
                    .clone();
                org.folders.retain(|f| f.id != folder_id);
                for folder in &mut org.folders {
                    if folder.parent_id.as_ref() == Some(&folder_id) {
                        folder.parent_id = parent.clone();
                    }
                }
                let children: Vec<_> = org
                    .item_folders
                    .iter()
                    .filter(|(_, folder)| *folder == &folder_id)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in children {
                    if let Some(parent) = &parent {
                        org.item_folders.insert(id, parent.clone());
                    } else {
                        org.item_folders.remove(&id);
                    }
                }
                Ok(())
            })?;
        }
        ProjectAction::NewCanvas {
            name: title,
            folder_id,
        } => {
            p.ensure_folder(folder_id.as_deref())?;
            let title = unique_name(
                &name(&title)?,
                p.data.canvases.iter().map(|c| c.name.clone()),
            );
            let id = persistent_id();
            p.place_item(id.clone(), folder_id);
            p.data.canvases.push(canvas::CanvasDocument {
                id,
                name: title,
                revision: 0,
                content: canvas::empty(),
            });
        }
        ProjectAction::UpdateCanvas {
            canvas_id,
            content,
            expected_revision,
        } => {
            canvas::validate(
                &content,
                &*p.image_assets.lock().map_err(|e| e.to_string())?,
            )?;
            let doc = p
                .data
                .canvases
                .iter_mut()
                .find(|c| c.id == canvas_id)
                .ok_or("Lienzo no encontrado")?;
            if doc.revision != expected_revision {
                return Err("El lienzo cambió; actualiza antes de editar".into());
            }
            if doc.content != content {
                doc.content = content;
                doc.revision += 1;
            }
        }
        ProjectAction::RenameCanvas {
            canvas_id,
            name: title,
        } => {
            let title = name(&title)?;
            if p.data
                .canvases
                .iter()
                .any(|c| c.id != canvas_id && c.name == title)
            {
                return Err("Ya existe un lienzo con ese nombre".into());
            }
            let doc = p
                .data
                .canvases
                .iter_mut()
                .find(|c| c.id == canvas_id)
                .ok_or("Lienzo no encontrado")?;
            doc.name = title;
        }
        ProjectAction::DuplicateCanvas { canvas_id } => {
            let mut doc = p
                .data
                .canvases
                .iter()
                .find(|c| c.id == canvas_id)
                .ok_or("Lienzo no encontrado")?
                .clone();
            doc.id = persistent_id();
            doc.revision = 0;
            doc.name = unique_name(&doc.name, p.data.canvases.iter().map(|c| c.name.clone()));
            let folder = p.data.organization.item_folders.get(&canvas_id).cloned();
            p.place_item(doc.id.clone(), folder);
            p.data.canvases.push(doc);
        }
        ProjectAction::DeleteCanvas { canvas_id } => {
            p.data.canvases.retain(|c| c.id != canvas_id);
            p.data.organization.item_folders.remove(&canvas_id);
        }
        ProjectAction::NewDocument { name, folder_id } => {
            p.ensure_folder(folder_id.as_deref())?;
            let title = unique_name(&name, p.data.markdown.iter().map(|d| d.name.clone()));
            let doc = super::markdown::new_document(title)?;
            p.place_item(doc.id.clone(), folder_id);
            p.data.markdown.push(doc);
        }
        ProjectAction::ImportDocument { path, folder_id } => {
            p.ensure_folder(folder_id.as_deref())?;
            let mut session = super::markdown::open_document(&path)?;
            session.document.name = unique_name(
                &session.document.name,
                p.data.markdown.iter().map(|d| d.name.clone()),
            );
            session.document.path = None;
            session.document.dirty = true;
            p.image_assets
                .lock()
                .map_err(|e| e.to_string())?
                .extend(session.assets);
            p.place_item(session.document.id.clone(), folder_id);
            p.data.markdown.push(session.document);
        }
        ProjectAction::UpdateFunctions {
            code,
            expected_revision,
        } => {
            if code.len() > 1024 * 1024 {
                return Err("Functions code exceeds 1 MiB".into());
            }
            if p.data.functions.draft_revision != expected_revision {
                return Err("Functions draft changed; refresh before editing".into());
            }
            if p.data.functions.draft != code {
                p.data.functions.draft = code;
                p.data.functions.draft_revision += 1;
            }
        }
        ProjectAction::NewTable { folder_id } => {
            p.ensure_folder(folder_id.as_deref())?;
            p.add_table(DocumentSession::default(), "Table")?;
            let id = p.data.tables.last().unwrap().id.clone();
            p.place_item(id, folder_id);
        }
        ProjectAction::ImportTable { path, folder_id } => {
            p.ensure_folder(folder_id.as_deref())?;
            let file = tablune_csv::read_path(&path).map_err(|e| e.to_string())?;
            let header = suggest_header(file.document.rows());
            let session = DocumentSession::from_file(
                PathBuf::from(&path),
                file,
                FilePreferences {
                    header_enabled: Some(header),
                    ..FilePreferences::default()
                },
            );
            p.add_table(
                session,
                Path::new(&path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Table"),
            )?;
            let id = p.data.tables.last().unwrap().id.clone();
            p.place_item(id, folder_id);
        }
        ProjectAction::RenameTable {
            table_id,
            name: title,
        } => {
            let title = name(&title)?;
            let index = p
                .data
                .tables
                .iter()
                .position(|t| t.id == table_id)
                .ok_or("Table not found")?;
            if p.data
                .tables
                .iter()
                .any(|t| t.id != table_id && t.name == title)
            {
                return Err("A table already has that name".into());
            }
            p.data.tables[index].name = title.clone();
            lock_document(&p.tables[index])?.title = Some(title);
        }
        ProjectAction::DuplicateTable { table_id } => {
            let i = p
                .data
                .tables
                .iter()
                .position(|t| t.id == table_id)
                .ok_or("Table not found")?;
            let mut session = {
                let s = lock_document(&p.tables[i])?;
                let mut copy = s.duplicate_to(PathBuf::new());
                copy.view = s.view.clone();
                copy
            };
            session.rebuild_view();
            let title = p.data.tables[i].name.clone();
            let folder_id = p.data.organization.item_folders.get(&table_id).cloned();
            p.add_table(session, &title)?;
            let id = p.data.tables.last().unwrap().id.clone();
            p.place_item(id, folder_id);
        }
        ProjectAction::DeleteTable { table_id } => {
            let i = p
                .data
                .tables
                .iter()
                .position(|t| t.id == table_id)
                .ok_or("Table not found")?;
            p.data.tables.remove(i);
            p.data.organization.item_folders.remove(&table_id);
            p.tables.remove(i);
            for s in &mut p.data.scripts {
                if s.input_table_id.as_ref() == Some(&table_id) {
                    s.input_table_id = None;
                    s.revision += 1;
                }
            }
        }
        ProjectAction::NewScript { folder_id } => {
            p.ensure_folder(folder_id.as_deref())?;
            let title = unique_name(
                "Transform.py",
                p.data.scripts.iter().map(|s| s.name.clone()),
            );
            let input = p.data.tables.first().map(|t| t.id.clone());
            p.data.scripts.push(ScriptSummary {
                id: persistent_id(),
                name: title,
                code: "def transform(rows, context):\n    return rows\n".into(),
                revision: 0,
                input_table_id: input,
            });
            let id = p.data.scripts.last().unwrap().id.clone();
            p.place_item(id, folder_id);
        }
        ProjectAction::ImportScript {
            name: title,
            code,
            folder_id,
        } => {
            p.ensure_folder(folder_id.as_deref())?;
            if code.len() > 1024 * 1024 {
                return Err("Script exceeds 1 MiB".into());
            }
            let title = unique_name(
                &name(&title)?,
                p.data.scripts.iter().map(|s| s.name.clone()),
            );
            let input = p.data.tables.first().map(|t| t.id.clone());
            p.data.scripts.push(ScriptSummary {
                id: persistent_id(),
                name: title,
                code,
                revision: 0,
                input_table_id: input,
            });
            let id = p.data.scripts.last().unwrap().id.clone();
            p.place_item(id, folder_id);
        }
        ProjectAction::UpdateScript {
            script_id,
            name: title,
            code,
            input_table_id,
            expected_revision,
        } => {
            let title = name(&title)?;
            if code.len() > 1024 * 1024 {
                return Err("Script exceeds 1 MiB".into());
            }
            if input_table_id
                .as_ref()
                .is_some_and(|id| !p.data.tables.iter().any(|t| &t.id == id))
            {
                return Err("Input table is not in this project".into());
            }
            if p.data
                .scripts
                .iter()
                .any(|s| s.id != script_id && s.name == title)
            {
                return Err("A script already has that name".into());
            }
            let script = p
                .data
                .scripts
                .iter_mut()
                .find(|s| s.id == script_id)
                .ok_or("Script not found")?;
            if script.revision != expected_revision {
                return Err("Script changed; reload it before editing".into());
            }
            script.name = title;
            script.code = code;
            script.input_table_id = input_table_id;
            script.revision += 1;
        }
        ProjectAction::DeleteScript { script_id } => {
            let i = p
                .data
                .scripts
                .iter()
                .position(|s| s.id == script_id)
                .ok_or("Script not found")?;
            p.data.scripts.remove(i);
            p.data.organization.item_folders.remove(&script_id);
        }
    }
    update_directory(&handle, &p)?;
    p.summary()
}
#[tauri::command]
pub fn project_close(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    runtime: State<'_, crate::python_macros::PythonRuntimeState>,
    project_id: u64,
    discard_unsaved: bool,
) -> Result<(), String> {
    if crate::python_macros::project_running(&runtime, project_id)? {
        return Err("Cancel this project's Python execution before closing".into());
    }
    let mut registry = registry(&state)?;
    let i = registry
        .iter()
        .position(|p| p.id == project_id)
        .ok_or("Project not found")?;
    let closing_handle = registry[i].clone();
    let _save = closing_handle
        .save
        .try_lock()
        .map_err(|_| "Wait for the project save before closing")?;
    if lock_project(&registry[i])?.summary()?.dirty && !discard_unsaved {
        return Err("Save or discard this project before closing".into());
    }
    let closing = lock_project(&registry[i])?;
    if app
        .state::<crate::notebook_kernel::Kernels>()
        .is_running(Some(project_id))?
    {
        return Err("Interrumpe la ejecución del cuaderno antes de cerrar".into());
    }
    if app
        .state::<crate::python_macros::jobs::PythonJobs>()
        .has_active(Some(project_id), None)?
    {
        return Err("Cancel this project’s jobs in Python jobs before closing".into());
    }
    if closing.calculation.running {
        return Err("Cancel this project’s calculation before closing".into());
    }
    registry[i].closed.store(true, AtomicOrdering::Release);
    drop(closing);
    let removed = registry.remove(i);
    drop(registry);
    if let Err(error) = write_recovery(&app, &state) {
        removed.closed.store(false, AtomicOrdering::Release);
        let mut items = self::registry(&state)?;
        let index = i.min(items.len());
        items.insert(index, removed);
        return Err(error);
    }
    app.state::<crate::notebook_kernel::Kernels>()
        .close_project(project_id);
    Ok(())
}
#[tauri::command]
pub fn project_export_table(
    state: State<'_, WorkspaceState>,
    document_id: u64,
    path: String,
    allow_images: Option<bool>,
) -> Result<(), String> {
    ensure_path_available(&state, Path::new(&path), 0)?;
    let handle = document_handle(&state, document_id)?;
    let s = lock_document(&handle)?;
    s.ensure_calculated()?;
    if s.sheet.cells.values().any(|m| m.image.is_some()) && allow_images != Some(true) {
        return Err("CSV exports image names only. Confirm image export before continuing".into());
    }
    tablune_csv::write_path(
        path,
        &TableDocument::from_rows(s.materialized_rows()),
        s.dialect,
    )
    .map_err(|e| e.to_string())
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentFile {
    pub path: String,
    pub kind: String,
}
fn recent_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("recents.json"))
}
static RECENTS_LOCK: Mutex<()> = Mutex::new(());
pub(crate) fn remember(app: &AppHandle, path: &str, kind: &str) {
    let result = (|| -> Result<(), String> {
        let _lock = RECENTS_LOCK.lock().map_err(|e| e.to_string())?;
        let file = recent_path(app)?;
        let mut items: Vec<RecentFile> = if file.exists() {
            read_json(&file)?
        } else {
            Vec::new()
        };
        let key = canonical_key(Path::new(path));
        items.retain(|r| r.path != key);
        items.insert(
            0,
            RecentFile {
                path: key,
                kind: kind.into(),
            },
        );
        items.truncate(20);
        write_bytes_atomic(
            &file,
            &serde_json::to_vec(&items).map_err(|e| e.to_string())?,
        )
    })();
    if let Err(e) = result {
        report_nonfatal("recent files", &e);
    }
}
#[tauri::command]
pub fn recent_files(app: AppHandle) -> Result<Vec<RecentFile>, String> {
    let _lock = RECENTS_LOCK.lock().map_err(|e| e.to_string())?;
    let path = recent_path(&app)?;
    if path.exists() {
        read_json(&path)
    } else {
        Ok(Vec::new())
    }
}
#[tauri::command]
pub fn recent_remove(app: AppHandle, path: String) -> Result<(), String> {
    let _lock = RECENTS_LOCK.lock().map_err(|e| e.to_string())?;
    let file = recent_path(&app)?;
    let mut items: Vec<RecentFile> = if file.exists() {
        read_json(&file)?
    } else {
        Vec::new()
    };
    items.retain(|r| r.path != path);
    write_bytes_atomic(
        &file,
        &serde_json::to_vec(&items).map_err(|e| e.to_string())?,
    )
}
#[derive(Serialize, Deserialize)]
pub(super) struct RecoveryProject {
    data: ProjectData,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    notebook_contents: HashMap<String, Arc<serde_json::Value>>,
    rows: Vec<Vec<Vec<String>>>,
    path: Option<PathBuf>,
}
impl RecoveryProject {
    fn new(mut data: ProjectData, path: Option<PathBuf>) -> Self {
        let rows = std::mem::take(&mut data.rows);
        let notebook_contents = data
            .notebooks
            .iter_mut()
            .filter_map(|doc| {
                doc.content
                    .take()
                    .map(|content| (doc.summary.id.clone(), content))
            })
            .collect();
        Self {
            data,
            rows,
            path,
            notebook_contents,
        }
    }

    fn hydrate(&mut self) -> Result<(), String> {
        self.data.rows = std::mem::take(&mut self.rows);
        for doc in &mut self.data.notebooks {
            let content = self
                .notebook_contents
                .remove(&doc.summary.id)
                .ok_or("Falta contenido de cuaderno en la recuperación")?;
            notebook::encode(&content)?;
            doc.content = Some(content);
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
struct RecoveryProjects {
    version: u8,
    projects: Vec<RecoveryProject>,
}
pub(super) fn recovery_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("projects-recovery.json"))
}
static RECOVERY_LOCK: Mutex<()> = Mutex::new(());
pub(super) fn write_recovery(app: &AppHandle, state: &WorkspaceState) -> Result<(), String> {
    let _lock = RECOVERY_LOCK.lock().map_err(|e| e.to_string())?;
    let mut projects = Vec::new();
    let handles = registry(state)?.clone();
    for handle in &handles {
        let p = lock_project(handle)?;
        let sessions = p
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()?;
        if p.signature_with(&sessions)? == p.saved_signature {
            continue;
        }
        projects.push(RecoveryProject::new(
            p.snapshot_with(&sessions),
            p.path.clone(),
        ));
    }
    let path = recovery_path(app)?;
    write_recovery_assets(&path, &projects)?;
    let referenced: HashSet<String> = projects
        .iter()
        .flat_map(|p| p.data.assets.keys().cloned())
        .collect();
    if projects.is_empty() {
        remove_if_exists(&path).map_err(|e| e.to_string())?;
    } else {
        write_bytes_atomic(
            &path,
            &serde_json::to_vec(&RecoveryProjects {
                version: 6,
                projects,
            })
            .map_err(|e| e.to_string())?,
        )?;
    }
    // Only prune after publishing the replacement manifest. Failed writes leave the old recovery intact.
    prune_recovery_assets(&path, &referenced);
    Ok(())
}
fn prune_recovery_assets(path: &Path, referenced: &HashSet<String>) {
    if let Ok(entries) = fs::read_dir(path.with_file_name("projects-recovery-assets")) {
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            if crate::images::valid_id(&id) && !referenced.contains(&id) {
                if let Err(error) = fs::remove_file(entry.path()) {
                    report_nonfatal("pruning recovery images", &error.to_string());
                }
            }
        }
    }
}

fn write_recovery_assets(path: &Path, projects: &[RecoveryProject]) -> Result<(), String> {
    let dir = path.with_file_name("projects-recovery-assets");
    for project in projects {
        for (id, asset) in &project.data.assets {
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            write_bytes_atomic(&dir.join(id), &asset.bytes)?;
        }
    }
    Ok(())
}
fn read_recovery_assets(path: &Path, data: &mut ProjectData) -> Result<(), String> {
    for (id, asset) in &mut data.assets {
        if !crate::images::valid_id(id) {
            return Err("Invalid recovery image identifier".into());
        }
        use std::io::Read;
        let file = fs::File::open(path.with_file_name("projects-recovery-assets").join(id))
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.take(crate::images::MAX_IMAGE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        asset.bytes = Arc::new(bytes);
    }
    Ok(())
}
pub(super) fn discard_recovery(app: &AppHandle) -> Result<(), String> {
    let _lock = RECOVERY_LOCK
        .lock()
        .map_err(|_| "Recovery writer unavailable")?;
    let path = recovery_path(app)?;
    remove_if_exists(&path).map_err(|e| e.to_string())?;
    prune_recovery_assets(&path, &HashSet::new());
    Ok(())
}
pub(super) fn read_recovery(app: &AppHandle) -> Result<Vec<RecoveryProject>, String> {
    let path = recovery_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let mut payload: RecoveryProjects = read_json(&path)?;
    if !matches!(payload.version, 1..=6) {
        return Err("Unsupported project recovery version".into());
    }
    for p in &mut payload.projects {
        p.hydrate()?;
        read_recovery_assets(&path, &mut p.data)?;
        archive::validate(&p.data)?;
    }
    Ok(payload.projects)
}
pub(super) fn restore_projects(
    state: &WorkspaceState,
    projects: Vec<RecoveryProject>,
) -> Result<(), String> {
    let restored = projects
        .into_iter()
        .map(|p| {
            ProjectSession::from_data(p.data, p.path, true).map(|p| Arc::new(ProjectHandle::new(p)))
        })
        .collect::<Result<Vec<_>, _>>()?;
    *registry(state)? = restored;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn add_folder(
        state: &WorkspaceState,
        project: u64,
        name: &str,
        parent_id: Option<String>,
    ) -> String {
        apply_action(
            state,
            project,
            ProjectAction::CreateFolder {
                name: name.into(),
                parent_id,
            },
        )
        .unwrap()
        .organization
        .folders
        .last()
        .unwrap()
        .id
        .clone()
    }

    #[test]
    fn wrapped_text_round_trips_with_project_and_recovery_metadata() {
        let mut data = fixture();
        data.version = 9;
        data.tables[0].sheet.styles.insert(
            formulas::key((0, 0)),
            styles::CellStyle {
                wrap_text: true,
                ..Default::default()
            },
        );
        let path = temporary_path();
        archive::write(&path, &data).unwrap();
        let read = archive::read(&path).unwrap();
        assert!(read.tables[0].sheet.styles[&formulas::key((0, 0))].wrap_text);
        let p = ProjectSession::from_data(read, None, true).unwrap();
        let snapshot = p.prepare_save().unwrap().data;
        let mut recovered: ProjectData =
            serde_json::from_slice(&serde_json::to_vec(&snapshot).unwrap()).unwrap();
        recovered.rows = snapshot.rows;
        let restored = ProjectSession::from_data(recovered, None, true).unwrap();
        assert!(
            lock_document(&restored.tables[0])
                .unwrap()
                .cell_info(0, 0)
                .style
                .wrap_text
        );
        data.version = 8;
        assert!(archive::validate(&data).is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn merged_regions_round_trip_and_invalid_hidden_contents_are_rejected() {
        let mut data = fixture();
        data.version = 8;
        let region = CellRange {
            start_row: 10,
            end_row: 12,
            start_column: 1,
            end_column: 3,
        };
        data.tables[0].sheet.merges.push(region);
        data.tables[0].view = ViewState::default();
        let path = temporary_path();
        archive::write(&path, &data).unwrap();
        let read = archive::read(&path).unwrap();
        assert_eq!(read.version, 9);
        assert_eq!(read.tables[0].sheet.merges, vec![region]);
        let p = ProjectSession::from_data(read, None, true).unwrap();
        assert_eq!(p.summary().unwrap().tables[0].document.merges, vec![region]);
        assert_eq!(
            p.prepare_save().unwrap().data.tables[0].sheet.merges,
            vec![region]
        );
        let mut invalid = data.clone();
        invalid.version = 7;
        assert!(archive::validate(&invalid).is_err());
        invalid = data;
        invalid.rows[0].resize(12, vec![]);
        invalid.rows[0][11] = vec!["".into(), "hidden".into()];
        assert!(archive::validate(&invalid).is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn freehand_strokes_round_trip_and_reject_invalid_points() {
        let mut data = fixture();
        data.version = 7;
        let node = serde_json::json!({"id":"stroke","kind":"freehand","x":5,"y":10,"width":100,"height":100,"text":"","fill":"transparent","stroke":"#123456","strokeWidth":3,"color":"#123456","fontSize":16,"align":"center","points":[{"x":0.1,"y":0.2},{"x":0.9,"y":0.8}]});
        let content = serde_json::json!({"nodes":[node],"edges":[]});
        data.canvases.push(canvas::CanvasDocument {
            id: "drawing".into(),
            name: "Trazo".into(),
            revision: 0,
            content: content.clone(),
        });
        let path = temporary_path();
        archive::write(&path, &data).unwrap();
        assert_eq!(archive::read(&path).unwrap().canvases[0].content, content);
        fs::remove_file(path).unwrap();
        data.canvases[0].content["nodes"][0]["points"][0]["x"] = serde_json::json!(2);
        assert!(archive::validate(&data).is_err());
        data.canvases[0].content["nodes"][0]["points"] = serde_json::json!([]);
        assert!(archive::validate(&data).is_err());
    }

    #[test]
    fn standalone_canvas_is_portable_and_recovers_as_an_independent_document() {
        let mut data = fixture();
        data.version = 7;
        data.standalone_canvas = true;
        data.tables.clear();
        data.rows.clear();
        data.scripts.clear();
        data.canvases.push(canvas::CanvasDocument {
            id: "standalone-canvas".into(),
            name: "Idea".into(),
            revision: 0,
            content: canvas::empty(),
        });
        let mut doc = ProjectSession::from_data(data, None, true).unwrap();
        let path = temporary_path().with_extension("tlcanvas");
        let _reservation = ProjectPathReservation::acquire(&path).unwrap();
        doc.save_to(path.clone()).unwrap();
        let reopened = archive::read(&path).unwrap();
        assert!(reopened.standalone_canvas);
        assert_eq!(reopened.canvases.len(), 1);
        let recovery = doc.prepare_save().unwrap().data;
        let restored = ProjectSession::from_data(recovery, None, true).unwrap();
        assert!(restored.summary().unwrap().standalone_canvas);
        let mut invalid = reopened;
        invalid.scripts = fixture().scripts;
        assert!(archive::validate(&invalid).is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn canvas_only_images_survive_archive_pruning_and_recovery() {
        let (image, asset) = crate::images::fixture();
        let asset_id = image.asset_id;
        let mut data = fixture();
        data.version = 7;
        data.assets.insert(asset_id.clone(), asset.clone());
        data.canvases.push(canvas::CanvasDocument{id:"image-canvas".into(),name:"Fotos".into(),revision:0,
            content:serde_json::json!({"nodes":[{"id":"image-node","kind":"image","x":0,"y":0,"width":100,"height":100,"text":"Foto","fill":"#ffffff","stroke":"#000000","strokeWidth":1,"color":"#000000","fontSize":16,"align":"left","assetId":asset_id}],"edges":[]})});
        let mut p = ProjectSession::from_data(data, None, true).unwrap();
        let path = temporary_path();
        p.save_to(path.clone()).unwrap();
        let saved = archive::read(&path).unwrap();
        assert_eq!(saved.assets[&asset_id].bytes, asset.bytes);
        let snapshot = p.prepare_save().unwrap().data;
        assert!(snapshot.assets.contains_key(&asset_id));
        let restored = ProjectSession::from_data(snapshot, None, true).unwrap();
        assert_eq!(
            restored.image_assets.lock().unwrap()[&asset_id].bytes,
            asset.bytes
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn canvas_lifecycle_round_trip_recovery_and_revision_guards() {
        let state = WorkspaceState::default();
        let pid = add_project(&state, fixture());
        let folder = add_folder(&state, pid, "Diagramas", None);
        let created = apply_action(
            &state,
            pid,
            ProjectAction::NewCanvas {
                name: "Mapa".into(),
                folder_id: Some(folder.clone()),
            },
        )
        .unwrap();
        let id = created.canvases[0].id.clone();
        assert_eq!(created.organization.item_folders[&id], folder);
        let node = serde_json::json!({"id":"node-a","kind":"card","x":20,"y":30,"width":200,"height":100,"text":"","fill":"#ffffff","stroke":"#123456","strokeWidth":2,"color":"#123456","fontSize":16,"align":"center","link":{"id":"table-fixture","kind":"table","name":"Ventas"}});
        let content = serde_json::json!({"nodes":[node],"edges":[]});
        let updated = apply_action(
            &state,
            pid,
            ProjectAction::UpdateCanvas {
                canvas_id: id.clone(),
                content: content.clone(),
                expected_revision: 0,
            },
        )
        .unwrap();
        assert_eq!(updated.canvases[0].revision, 1);
        assert!(
            apply_action(
                &state,
                pid,
                ProjectAction::UpdateCanvas {
                    canvas_id: id.clone(),
                    content: canvas::empty(),
                    expected_revision: 0
                }
            )
            .is_err()
        );
        let copied = apply_action(
            &state,
            pid,
            ProjectAction::DuplicateCanvas {
                canvas_id: id.clone(),
            },
        )
        .unwrap();
        assert_ne!(copied.canvases[0].id, copied.canvases[1].id);
        assert_eq!(copied.canvases[1].content, content);
        // A removed document leaves an editable, recoverable card with a stable missing target.
        apply_action(
            &state,
            pid,
            ProjectAction::DeleteTable {
                table_id: "table-fixture".into(),
            },
        )
        .unwrap();
        let h = handle(&state, pid).unwrap();
        let mut p = lock_project(&h).unwrap();
        let path = temporary_path();
        p.save_to(path.clone()).unwrap();
        let saved = archive::read(&path).unwrap();
        assert_eq!(saved.version, 9);
        assert_eq!(saved.canvases[0].content, content);
        assert!(!p.summary().unwrap().dirty);
        let mut recovered: ProjectData =
            serde_json::from_slice(&serde_json::to_vec(&saved).unwrap()).unwrap();
        recovered.rows = saved.rows;
        let restored = ProjectSession::from_data(recovered, None, true).unwrap();
        assert_eq!(restored.data.canvases[0].content, content);
        assert!(restored.summary().unwrap().dirty);
        fs::remove_file(path).unwrap();
    }
    #[test]
    fn canvas_validation_rejects_dangling_edges_bad_geometry_and_missing_images() {
        let state = WorkspaceState::default();
        let pid = add_project(&state, fixture());
        let created = apply_action(
            &state,
            pid,
            ProjectAction::NewCanvas {
                name: "Mapa".into(),
                folder_id: None,
            },
        )
        .unwrap();
        let id = created.canvases[0].id.clone();
        let bad = serde_json::json!({"nodes":[],"edges":[{"id":"e","text":"","stroke":"#000000","strokeWidth":2,"from":{"nodeId":"gone","side":"left"},"to":{"nodeId":"gone","side":"right"}}]});
        assert!(
            apply_action(
                &state,
                pid,
                ProjectAction::UpdateCanvas {
                    canvas_id: id,
                    content: bad,
                    expected_revision: 0
                }
            )
            .is_err()
        );
        let h = handle(&state, pid).unwrap();
        assert_eq!(lock_project(&h).unwrap().data.canvases[0].revision, 0);
        let n = serde_json::json!({"id":"n","kind":"image","x":0,"y":0,"width":100,"height":100,"text":"","fill":"#ffffff","stroke":"#000000","strokeWidth":1,"color":"#000000","fontSize":12,"align":"left","assetId":"missing"});
        assert!(
            canvas::validate(
                &serde_json::json!({"nodes":[n],"edges":[]}),
                &Default::default()
            )
            .is_err()
        );
    }

    #[test]
    fn nested_folders_round_trip_and_recovery_keep_item_ids_and_script_bindings() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let parent = add_folder(&state, id, "Análisis", None);
        let child = add_folder(&state, id, "Mensual", Some(parent));
        for item in ["table-fixture", "script-fixture"] {
            apply_action(
                &state,
                id,
                ProjectAction::MoveItem {
                    item_id: item.into(),
                    folder_id: Some(child.clone()),
                },
            )
            .unwrap();
        }
        let summary = apply_action(
            &state,
            id,
            ProjectAction::NewDocument {
                name: "Resumen.md".into(),
                folder_id: Some(child.clone()),
            },
        )
        .unwrap();
        assert!(summary.dirty);
        assert_eq!(
            summary.scripts[0].input_table_id.as_deref(),
            Some("table-fixture")
        );
        assert_eq!(summary.scripts[0].revision, 3);
        assert_eq!(summary.organization.item_folders.len(), 3);
        let h = handle(&state, id).unwrap();
        let mut p = lock_project(&h).unwrap();
        let path = temporary_path();
        p.save_to(path.clone()).unwrap();
        assert!(!p.summary().unwrap().dirty);
        let read = archive::read(&path).unwrap();
        assert_eq!(read.version, 9);
        assert_eq!(read.organization, summary.organization);
        assert_eq!(read.rows, fixture().rows);
        let data = p.snapshot_with(
            &p.tables
                .iter()
                .map(lock_document)
                .collect::<Result<Vec<_>, _>>()
                .unwrap(),
        );
        let payload = RecoveryProjects {
            version: 6,
            projects: vec![RecoveryProject::new(data, None)],
        };
        let decoded: RecoveryProjects =
            serde_json::from_slice(&serde_json::to_vec(&payload).unwrap()).unwrap();
        let mut recovered = decoded.projects.into_iter().next().unwrap();
        recovered.hydrate().unwrap();
        let mut restored = ProjectSession::from_data(recovered.data, None, true).unwrap();
        assert!(!restored.begin_calculation(false).unwrap());
        assert_eq!(
            restored.summary().unwrap().organization,
            summary.organization
        );
        assert_eq!(
            restored
                .script_input("script-fixture")
                .unwrap()
                .0
                .input_table_id
                .as_deref(),
            Some("table-fixture")
        );
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn organization_mutations_reject_cycles_missing_parents_and_name_conflicts_atomically() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let parent = add_folder(&state, id, "Datos", None);
        let child = add_folder(&state, id, "Origen", Some(parent.clone()));
        add_folder(&state, id, "Archivo", None);
        let h = handle(&state, id).unwrap();
        let before = lock_project(&h).unwrap().summary().unwrap();
        for action in [
            ProjectAction::MoveItem {
                item_id: parent.clone(),
                folder_id: Some(child),
            },
            ProjectAction::MoveItem {
                item_id: parent.clone(),
                folder_id: Some(parent.clone()),
            },
            ProjectAction::MoveItem {
                item_id: "missing-item".into(),
                folder_id: None,
            },
            ProjectAction::MoveItem {
                item_id: "table-fixture".into(),
                folder_id: Some("missing-folder".into()),
            },
            ProjectAction::RenameFolder {
                folder_id: parent.clone(),
                name: "Archivo".into(),
            },
            ProjectAction::CreateFolder {
                name: "../escape".into(),
                parent_id: None,
            },
            ProjectAction::CreateFolder {
                name: "Datos".into(),
                parent_id: None,
            },
            ProjectAction::NewTable {
                folder_id: Some("missing-folder".into()),
            },
        ] {
            assert!(apply_action(&state, id, action).is_err());
            assert_eq!(
                lock_project(&h).unwrap().summary().unwrap().revision,
                before.revision
            );
        }
    }

    #[test]
    fn removing_a_folder_preserves_nested_content_and_deleted_items_leave_no_placements() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let parent = add_folder(&state, id, "Datos", None);
        let child = add_folder(&state, id, "Origen", Some(parent.clone()));
        apply_action(
            &state,
            id,
            ProjectAction::MoveItem {
                item_id: "table-fixture".into(),
                folder_id: Some(child.clone()),
            },
        )
        .unwrap();
        apply_action(
            &state,
            id,
            ProjectAction::MoveItem {
                item_id: "script-fixture".into(),
                folder_id: Some(parent.clone()),
            },
        )
        .unwrap();
        let next = apply_action(
            &state,
            id,
            ProjectAction::RemoveFolder { folder_id: parent },
        )
        .unwrap();
        assert_eq!(next.tables.len(), 1);
        assert_eq!(next.scripts.len(), 1);
        assert_eq!(next.organization.folders[0].parent_id, None);
        assert_eq!(
            next.organization.item_folders.get("table-fixture"),
            Some(&child)
        );
        assert!(
            !next
                .organization
                .item_folders
                .contains_key("script-fixture")
        );
        let duplicate = apply_action(
            &state,
            id,
            ProjectAction::DuplicateTable {
                table_id: "table-fixture".into(),
            },
        )
        .unwrap();
        assert_eq!(
            duplicate
                .organization
                .item_folders
                .get(&duplicate.tables[1].id),
            Some(&child)
        );
        let deleted = apply_action(
            &state,
            id,
            ProjectAction::DeleteTable {
                table_id: "table-fixture".into(),
            },
        )
        .unwrap();
        assert!(
            !deleted
                .organization
                .item_folders
                .contains_key("table-fixture")
        );
        assert_eq!(deleted.scripts[0].input_table_id, None);
    }

    #[test]
    fn folder_removal_with_conflicting_child_names_is_atomic() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let parent = add_folder(&state, id, "Datos", None);
        add_folder(&state, id, "Origen", Some(parent.clone()));
        add_folder(&state, id, "Origen", None);
        let h = handle(&state, id).unwrap();
        let before = lock_project(&h).unwrap().summary().unwrap().revision;
        assert!(
            apply_action(
                &state,
                id,
                ProjectAction::RemoveFolder { folder_id: parent }
            )
            .is_err()
        );
        assert_eq!(
            lock_project(&h).unwrap().summary().unwrap().revision,
            before
        );
    }

    #[test]
    fn archive_validation_rejects_invalid_folder_graphs_and_legacy_files_migrate_to_root() {
        let mut old = serde_json::to_value(fixture()).unwrap();
        old.as_object_mut().unwrap().remove("organization");
        let mut legacy: ProjectData = serde_json::from_value(old).unwrap();
        legacy.rows = fixture().rows;
        let project = ProjectSession::from_data(legacy, None, false).unwrap();
        assert_eq!(project.data.version, 9);
        assert_eq!(project.data.organization, ProjectOrganization::default());
        assert!(!project.summary().unwrap().dirty);
        let mut data = fixture();
        data.version = 5;
        data.organization.folders.push(ProjectFolder {
            id: "folder-one".into(),
            name: "Datos".into(),
            parent_id: None,
        });
        data.organization
            .item_folders
            .insert("table-fixture".into(), "folder-one".into());
        assert!(archive::validate(&data).is_ok());
        let mut invalid = data.clone();
        invalid.organization.folders[0].parent_id = Some("folder-one".into());
        assert!(archive::validate(&invalid).is_err());
        let mut invalid = data.clone();
        invalid.organization.folders[0].id = "table-fixture".into();
        assert!(archive::validate(&invalid).is_err());
        let mut invalid = data.clone();
        invalid
            .organization
            .item_folders
            .insert("missing".into(), "folder-one".into());
        assert!(archive::validate(&invalid).is_err());
        data.version = 4;
        assert!(archive::validate(&data).is_err());
    }

    #[test]
    fn creation_and_import_target_folders_without_linking_external_documents() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let folder = add_folder(&state, id, "Mixto", None);
        let table = apply_action(
            &state,
            id,
            ProjectAction::NewTable {
                folder_id: Some(folder.clone()),
            },
        )
        .unwrap();
        assert_eq!(
            table
                .organization
                .item_folders
                .get(&table.tables.last().unwrap().id),
            Some(&folder)
        );
        let script = apply_action(
            &state,
            id,
            ProjectAction::NewScript {
                folder_id: Some(folder.clone()),
            },
        )
        .unwrap();
        assert_eq!(
            script
                .organization
                .item_folders
                .get(&script.scripts.last().unwrap().id),
            Some(&folder)
        );
        let directory = temporary_path();
        let source = directory.with_extension("md");
        fs::write(&source, "# Notas\n\nContenido local.").unwrap();
        let doc = apply_action(
            &state,
            id,
            ProjectAction::ImportDocument {
                path: source.to_string_lossy().into(),
                folder_id: Some(folder.clone()),
            },
        )
        .unwrap();
        let markdown = &doc.markdown[0];
        assert_eq!(markdown.path, None);
        assert_eq!(markdown.content, "# Notas\n\nContenido local.");
        assert_eq!(
            doc.organization.item_folders.get(&markdown.id),
            Some(&folder)
        );
        fs::remove_file(&source).unwrap();
        let h = handle(&state, id).unwrap();
        lock_project(&h)
            .unwrap()
            .save_to(directory.clone())
            .unwrap();
        assert_eq!(
            archive::read(&directory).unwrap().markdown[0].content,
            markdown.content
        );
        let legacy: ProjectAction = serde_json::from_str(r#"{"kind":"newTable"}"#).unwrap();
        assert!(apply_action(&state, id, legacy).is_ok());
        fs::remove_dir_all(directory.parent().unwrap()).unwrap();
    }
    #[test]
    fn markdown_round_trip_and_document_only_changes_are_persistent() {
        let mut data = fixture();
        data.version = 4;
        data.markdown
            .push(super::super::markdown::MarkdownDocument {
                id: "notes-fixture".into(),
                name: "Notes.md".into(),
                content: "# Café\n\n- [x] Done\n".into(),
                revision: 1,
                path: None,
                dirty: true,
                images: Default::default(),
            });
        let path = std::env::temp_dir().join(format!("{}.tablune", persistent_id()));
        archive::write(&path, &data).unwrap();
        let read = archive::read(&path).unwrap();
        assert_eq!(read.version, 9);
        assert_eq!(read.markdown[0].content, data.markdown[0].content);
        let mut p = ProjectSession::from_data(read, Some(path.clone()), false).unwrap();
        assert!(!p.summary().unwrap().dirty);
        p.data.markdown[0].content.push_str("Edited");
        p.data.markdown[0].revision += 1;
        assert!(p.summary().unwrap().dirty);
        p.save_to(path.clone()).unwrap();
        assert!(!p.summary().unwrap().dirty);
        assert!(
            archive::read(&path).unwrap().markdown[0]
                .content
                .ends_with("Edited")
        );
        let snapshot = p.snapshot_with(
            &p.tables
                .iter()
                .map(lock_document)
                .collect::<Result<Vec<_>, _>>()
                .unwrap(),
        );
        let encoded = serde_json::to_string(&snapshot).unwrap();
        let recovered: ProjectData = serde_json::from_str(&encoded).unwrap();
        assert_eq!(recovered.markdown[0].content, p.data.markdown[0].content);
        fs::remove_file(path).unwrap();
    }
    #[test]
    fn markdown_images_are_embedded_and_survive_deleting_the_original_file() {
        let directory = std::env::temp_dir().join(persistent_id());
        fs::create_dir_all(&directory).unwrap();
        let source = directory.join("original.png");
        let (_, fixture_asset) = crate::images::fixture();
        fs::write(&source, fixture_asset.bytes.as_ref()).unwrap();
        let original_bytes = fs::read(&source).unwrap();
        let (asset_id, asset) = crate::images::from_bytes(original_bytes.clone()).unwrap();
        let reference = format!("tablune-asset:{asset_id}");
        let mut data = fixture();
        data.version = 4;
        // Only the Markdown document references this image; there are no cells.
        data.tables.clear();
        data.rows.clear();
        data.scripts.clear();
        data.assets.insert(asset_id.clone(), asset);
        data.markdown
            .push(super::super::markdown::MarkdownDocument {
                id: "illustrated-document".into(),
                name: "Notes.md".into(),
                content: format!("# Notes\n\n![Description]({reference})\n"),
                revision: 1,
                path: None,
                dirty: true,
                images: std::collections::BTreeMap::from([(reference.clone(), asset_id.clone())]),
            });
        let mut project = ProjectSession::from_data(data, None, true).unwrap();
        let path = directory.join("portable.tablune");
        project.save_to(path.clone()).unwrap();
        drop(project);
        fs::remove_file(&source).unwrap();
        let reopened = archive::read(&path).unwrap();
        assert_eq!(reopened.assets[&asset_id].bytes.as_ref(), &original_bytes);
        assert_eq!(reopened.markdown[0].images[&reference], asset_id);
        let restored = ProjectSession::from_data(reopened, Some(path), false).unwrap();
        assert!(!restored.summary().unwrap().dirty);
        assert_eq!(
            restored.image_assets.lock().unwrap()[&asset_id]
                .bytes
                .as_ref(),
            &original_bytes
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn project_notebooks_round_trip_by_id_and_reject_stale_updates() {
        let state = WorkspaceState::default();
        let project = project_new_internal(&state, "Análisis".into(), None).unwrap();
        let project_id = project.project_id;
        let project = apply_action(
            &state,
            project_id,
            ProjectAction::CreateFolder {
                name: "Trabajo".into(),
                parent_id: None,
            },
        )
        .unwrap();
        let folder = project.organization.folders[0].id.clone();
        let project = apply_action(
            &state,
            project_id,
            ProjectAction::NewNotebook {
                folder_id: Some(folder.clone()),
            },
        )
        .unwrap();
        let notebook_id = project.notebooks[0].id.clone();
        let handle = handle(&state, project_id).unwrap();
        let mut content = notebook::find(&lock_project(&handle).unwrap().data, &notebook_id)
            .unwrap()
            .content()
            .unwrap()
            .clone();
        content["cells"][0]["source"] = serde_json::json!("6 * 7");
        let edit = || ProjectAction::UpdateNotebook {
            notebook_id: notebook_id.clone(),
            content: content.clone(),
            expected_revision: 0,
        };
        assert!(apply_action(&state, project_id, edit()).unwrap().dirty);
        assert!(apply_action(&state, project_id, edit()).is_err());

        let path = temporary_path();
        lock_project(&handle)
            .unwrap()
            .save_to(path.clone())
            .unwrap();
        let saved = archive::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(saved.version, 10);
        assert_eq!(saved.organization.item_folders[&notebook_id], folder);
        assert_eq!(saved.notebooks[0].summary.revision, 1);
        assert_eq!(saved.notebooks[0].content().unwrap(), &content);
    }

    fn fixture() -> ProjectData {
        ProjectData {
            standalone_canvas: false,
            standalone_notebook: false,
            notebooks: Vec::new(),
            canvases: Vec::new(),
            organization: ProjectOrganization::default(),
            markdown: Vec::new(),
            assets: Default::default(),
            functions: FunctionsData::default(),
            version: 1,
            id: "project-fixture".into(),
            name: "Ventas México".into(),
            tables: vec![TableMetadata {
                sheet: SheetData::default(),
                id: "table-fixture".into(),
                name: "Ventas".into(),
                dialect: CsvDialect {
                    delimiter: b';',
                    line_ending: LineEnding::CrLf,
                },
                header_enabled: true,
                column_types: HashMap::from([(1, ColumnType::Number)]),
                view: ViewState {
                    sorts: vec![SortSpec {
                        column: 1,
                        direction: SortDirection::Descending,
                        column_type: ColumnType::Number,
                    }],
                    filters: Vec::new(),
                },
            }],
            scripts: vec![ScriptSummary {
                id: "script-fixture".into(),
                name: "Limpiar.py".into(),
                code: "def transform(rows, context):\n    return rows\n".into(),
                revision: 3,
                input_table_id: Some("table-fixture".into()),
            }],
            rows: vec![vec![
                vec!["nombre".into(), "importe".into()],
                vec!["José\n二".into(), "0012.30".into()],
                vec![],
                vec!["".into()],
                vec!["a;\"b".into(), "".into()],
            ]],
        }
    }
    fn project_with_image() -> ProjectSession {
        let p = ProjectSession::from_data(fixture(), None, true).unwrap();
        let (image, asset) = crate::images::fixture();
        p.image_assets
            .lock()
            .unwrap()
            .insert(image.asset_id.clone(), asset);
        lock_document(&p.tables[0])
            .unwrap()
            .edit_sheet_cells(vec![sheets::SheetCellInput {
                style: None,
                image: Some(image),
                row: 1,
                column: 1,
                value: String::new(),
                literal: true,
                cell_type: None,
            }])
            .unwrap();
        p
    }
    #[test]
    fn images_round_trip_sort_duplicate_and_recover_without_source_files() {
        let mut p = project_with_image();
        let path = temporary_path();
        p.save_to(path.clone()).unwrap();
        let data = archive::read(&path).unwrap();
        assert_eq!(data.version, 9);
        assert_eq!(data.assets.len(), 1);
        let mut restored = ProjectSession::from_data(data, None, true).unwrap();
        {
            let mut s = lock_document(&restored.tables[0]).unwrap();
            assert_eq!(s.cell_info(1, 1).image.as_ref().unwrap().name, "photo.png");
            let revision = s.revision;
            s.apply_edit(EditCommand::ApplySort, revision).unwrap();
            let image = s
                .sheet
                .cells
                .iter()
                .find(|(_, m)| m.image.is_some())
                .unwrap();
            let (r, c) = formulas::position(image.0).unwrap();
            assert_eq!(s.cell_value(r, c), "photo.png");
            s.undo().unwrap();
        }
        let duplicate = lock_document(&restored.tables[0])
            .unwrap()
            .duplicate_to(PathBuf::new());
        restored.add_table(duplicate, "Copy").unwrap();
        let sessions = restored
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let snapshot = restored.snapshot_with(&sessions);
        assert_eq!(snapshot.assets.len(), 1);
        assert!(
            snapshot.tables[1]
                .sheet
                .cells
                .values()
                .any(|m| m.image.is_some())
        );
        let recovery = RecoveryProject::new(snapshot, None);
        write_recovery_assets(&path, std::slice::from_ref(&recovery)).unwrap();
        let json = serde_json::to_vec(&recovery).unwrap();
        let mut loaded: RecoveryProject = serde_json::from_slice(&json).unwrap();
        assert!(loaded.data.assets.values().all(|a| a.bytes.is_empty()));
        read_recovery_assets(&path, &mut loaded.data).unwrap();
        loaded.hydrate().unwrap();
        archive::validate(&loaded.data).unwrap();
        let id = loaded.data.assets.keys().next().unwrap().clone();
        fs::remove_file(path.with_file_name("projects-recovery-assets").join(id)).unwrap();
        assert!(read_recovery_assets(&path, &mut loaded.data).is_err());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn saves_prune_unused_assets_and_reject_missing_or_corrupt_resources() {
        let p = project_with_image();
        let mut sessions = p
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let mut data = p.snapshot_with(&sessions);
        data.assets.clear();
        assert!(archive::validate(&data).is_err());
        data = p.snapshot_with(&sessions);
        data.assets.values_mut().next().unwrap().bytes = Arc::new(vec![1, 2, 3]);
        assert!(archive::validate(&data).is_err());
        sessions[0]
            .edit_sheet_cells(vec![sheets::SheetCellInput {
                style: None,
                image: None,
                row: 1,
                column: 1,
                value: String::new(),
                literal: true,
                cell_type: None,
            }])
            .unwrap();
        assert!(p.snapshot_with(&sessions).assets.is_empty());
        sessions[0].undo().unwrap();
        assert_eq!(p.snapshot_with(&sessions).assets.len(), 1);
    }
    fn temporary_path() -> PathBuf {
        let dir = std::env::temp_dir().join(persistent_id());
        fs::create_dir(&dir).unwrap();
        dir.join("test.tablune")
    }
    #[test]
    fn background_save_preserves_edits_and_history_after_its_snapshot() {
        let path = temporary_path();
        let mut project = ProjectSession::from_data(fixture(), None, true).unwrap();
        edit_calculation_cell(&project, 1, "10");
        let snapshot = project.prepare_save().unwrap();
        // Edits and script updates may arrive while the archive is being compressed.
        edit_calculation_cell(&project, 1, "20");
        project.data.scripts[0].code.push_str("# new draft\n");
        project.data.scripts[0].revision += 1;
        archive::write(&path, &snapshot.data).unwrap();
        let summary = project.finish_save(path.clone(), snapshot).unwrap();
        assert!(summary.dirty);
        assert!(summary.tables[0].document.dirty);
        assert!(summary.tables[0].document.can_undo);
        let stored = archive::read(&path).unwrap();
        assert_eq!(stored.rows[0][1][1], "10");
        assert!(!stored.scripts[0].code.contains("new draft"));
        assert_eq!(
            lock_document(&project.tables[0]).unwrap().raw_cell(1, 1),
            "20"
        );
        assert!(!project.save_to(path.clone()).unwrap().dirty);
        let mut table = lock_document(&project.tables[0]).unwrap();
        table.undo().unwrap();
        assert_eq!(table.raw_cell(1, 1), "10");
        assert!(table.summary().dirty);
        table.redo().unwrap();
        assert_eq!(table.raw_cell(1, 1), "20");
        assert!(!table.summary().dirty);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    fn add_project(state: &WorkspaceState, data: ProjectData) -> u64 {
        let p = ProjectSession::from_data(data, None, false).unwrap();
        let id = p.runtime_id;
        registry(state)
            .unwrap()
            .push(Arc::new(ProjectHandle::new(p)));
        id
    }
    #[test]
    fn archive_round_trip_preserves_text_shapes_scripts_and_metadata() {
        let path = temporary_path();
        let data = fixture();
        archive::write(&path, &data).unwrap();
        let loaded = archive::read(&path).unwrap();
        assert_eq!(loaded.rows, data.rows);
        assert_eq!(loaded.scripts[0].code, data.scripts[0].code);
        assert_eq!(loaded.tables[0].dialect.delimiter, b';');
        assert_eq!(loaded.tables[0].dialect.line_ending, LineEnding::CrLf);
        assert_eq!(
            loaded.tables[0].column_types.get(&1),
            Some(&ColumnType::Number)
        );
        assert_eq!(loaded.tables[0].view.sorts.len(), 1);
        let p = ProjectSession::from_data(loaded, Some(path.clone()), false).unwrap();
        let summary = p.summary().unwrap();
        assert!(!summary.dirty);
        assert_eq!(summary.tables[0].document.project_id, Some(p.runtime_id));
        assert_eq!(summary.tables[0].document.path, None);
        assert!(!summary.tables[0].document.can_undo);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn archives_reject_bad_versions_identifiers_and_missing_references() {
        let mut data = fixture();
        data.version = 99;
        assert!(archive::validate(&data).is_err());
        data.version = 1;
        data.tables[0].id = "../escape".into();
        assert!(archive::validate(&data).is_err());
        let mut data = fixture();
        data.scripts[0].input_table_id = Some("missing".into());
        assert!(archive::validate(&data).is_err());
        let path = temporary_path();
        fs::write(&path, b"not a zip").unwrap();
        assert!(archive::read(&path).is_err());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn failed_write_preserves_existing_archive() {
        let path = temporary_path();
        let data = fixture();
        archive::write(&path, &data).unwrap();
        let bytes = fs::read(&path).unwrap();
        let mut invalid = data.clone();
        invalid.rows.clear();
        assert!(archive::write(&path, &invalid).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let bad = path.join("no-parent.tablune");
        assert!(archive::write(&bad, &data).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn two_copies_have_independent_sessions_and_script_revisions() {
        let state = WorkspaceState::default();
        assert!(
            workspace_summary_value(&state)
                .unwrap()
                .documents
                .is_empty()
        );
        let a = add_project(&state, fixture());
        let b = add_project(&state, fixture());
        let ah = handle(&state, a).unwrap();
        let bh = handle(&state, b).unwrap();
        let aid = lock_project(&ah).unwrap().summary().unwrap().tables[0]
            .document
            .document_id;
        let bid = lock_project(&bh).unwrap().summary().unwrap().tables[0]
            .document
            .document_id;
        assert_ne!(aid, bid);
        let doc = document_handle(&state, aid).unwrap();
        let revision = lock_document(&doc).unwrap().revision;
        lock_document(&doc)
            .unwrap()
            .apply_edit(
                EditCommand::SetCells {
                    cells: vec![CellInput {
                        row: 1,
                        column: 0,
                        value: "Modified".into(),
                    }],
                },
                revision,
            )
            .unwrap();
        assert!(lock_project(&ah).unwrap().summary().unwrap().dirty);
        assert!(!lock_project(&bh).unwrap().summary().unwrap().dirty);
        let script = fixture().scripts.remove(0);
        let result = apply_action(
            &state,
            b,
            ProjectAction::UpdateScript {
                script_id: script.id.clone(),
                name: script.name.clone(),
                code: "# only code changed".into(),
                input_table_id: script.input_table_id.clone(),
                expected_revision: 3,
            },
        )
        .unwrap();
        assert!(result.dirty);
        assert_eq!(result.scripts[0].revision, 4);
        assert!(
            apply_action(
                &state,
                b,
                ProjectAction::UpdateScript {
                    script_id: script.id,
                    name: script.name,
                    code: String::new(),
                    input_table_id: script.input_table_id,
                    expected_revision: 3
                }
            )
            .is_err()
        );
    }
    #[test]
    fn deleting_input_clears_script_binding_and_duplicate_preserves_view() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        let result = apply_action(
            &state,
            id,
            ProjectAction::DuplicateTable {
                table_id: "table-fixture".into(),
            },
        )
        .unwrap();
        assert_eq!(result.tables.len(), 2);
        assert_eq!(result.tables[1].document.view.sorts.len(), 1);
        assert_eq!(result.tables[1].document.display_name, "Ventas (2)");
        let result = apply_action(
            &state,
            id,
            ProjectAction::DeleteTable {
                table_id: "table-fixture".into(),
            },
        )
        .unwrap();
        assert_eq!(result.scripts[0].input_table_id, None);
        assert_eq!(result.scripts[0].revision, 4);
    }
    #[test]
    fn script_only_recovery_restores_unsaved_work_and_new_runtime_ids() {
        let state = WorkspaceState::default();
        let id = add_project(&state, fixture());
        apply_action(
            &state,
            id,
            ProjectAction::UpdateScript {
                script_id: "script-fixture".into(),
                name: "Limpiar.py".into(),
                code: "# unsaved script".into(),
                input_table_id: Some("table-fixture".into()),
                expected_revision: 3,
            },
        )
        .unwrap();
        let h = handle(&state, id).unwrap();
        let p = lock_project(&h).unwrap();
        let sessions = p
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let data = p.snapshot_with(&sessions);
        let encoded = serde_json::to_vec(&RecoveryProjects {
            version: 1,
            projects: vec![RecoveryProject::new(data, None)],
        })
        .unwrap();
        let mut payload: RecoveryProjects = serde_json::from_slice(&encoded).unwrap();
        let mut entry = payload.projects.remove(0);
        entry.hydrate().unwrap();
        let restored = ProjectSession::from_data(entry.data, None, true).unwrap();
        let summary = restored.summary().unwrap();
        assert!(summary.dirty);
        assert_eq!(summary.scripts[0].code, "# unsaved script");
        assert_ne!(summary.project_id, id);
    }
    #[test]
    fn each_python_result_is_an_independent_editable_table() {
        let mut p = ProjectSession::from_data(fixture(), None, false).unwrap();
        let snapshot = lock_document(&p.tables[0]).unwrap().macro_snapshot();
        p.add_result(snapshot.rows.clone(), &snapshot, "Clean.py")
            .unwrap();
        p.add_result(snapshot.rows.clone(), &snapshot, "Clean.py")
            .unwrap();
        assert_eq!(p.tables.len(), 3);
        assert_eq!(
            p.summary().unwrap().tables[2].document.display_name,
            "Clean result (2)"
        );
        let mut result = lock_document(&p.tables[1]).unwrap();
        let rev = result.revision;
        result
            .apply_edit(
                EditCommand::SetCells {
                    cells: vec![CellInput {
                        row: 1,
                        column: 0,
                        value: "Edited result".into(),
                    }],
                },
                rev,
            )
            .unwrap();
        drop(result);
        assert_eq!(
            lock_document(&p.tables[0]).unwrap().document.rows(),
            snapshot.rows
        );
        assert_eq!(
            lock_document(&p.tables[2]).unwrap().document.rows(),
            snapshot.rows
        );
    }
    #[test]
    fn project_save_commits_table_dirty_state_and_keeps_failed_saves_dirty() {
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        {
            let mut table = lock_document(&p.tables[0]).unwrap();
            let revision = table.revision;
            table
                .apply_edit(
                    EditCommand::SetCells {
                        cells: vec![CellInput {
                            row: 1,
                            column: 0,
                            value: "changed".into(),
                        }],
                    },
                    revision,
                )
                .unwrap();
        }
        let path = temporary_path();
        assert!(p.save_to(path.join("missing")).is_err());
        assert!(p.summary().unwrap().dirty);
        let summary = p.save_to(path.clone()).unwrap();
        assert!(!summary.dirty);
        assert!(!summary.tables[0].document.dirty);
        assert_eq!(archive::read(&path).unwrap().rows[0][1][0], "changed");
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn csv_conversion_copies_unsaved_data_without_changing_source() {
        let state = WorkspaceState::default();
        let source = Arc::new(Mutex::new(DocumentSession::default()));
        let id = {
            let mut s = lock_document(&source).unwrap();
            s.apply_edit(
                EditCommand::SetCells {
                    cells: vec![CellInput {
                        row: 0,
                        column: 0,
                        value: "001.00".into(),
                    }],
                },
                0,
            )
            .unwrap();
            s.identity
        };
        lock_workspace(&state).unwrap().push(source.clone());
        let p = project_new_internal(&state, "Converted".into(), Some(id)).unwrap();
        assert!(lock_document(&source).unwrap().summary().dirty);
        assert_eq!(workspace_summary_value(&state).unwrap().documents.len(), 1);
        assert_eq!(
            lock_document(&document_handle(&state, p.tables[0].document.document_id).unwrap())
                .unwrap()
                .document
                .rows()[0][0],
            "001.00"
        );
    }
    #[test]
    fn another_projects_table_lookup_does_not_wait_for_a_save_lock() {
        let state = Arc::new(WorkspaceState::default());
        let a = add_project(&state, fixture());
        let b = add_project(&state, fixture());
        let target = lock_project(&handle(&state, b).unwrap())
            .unwrap()
            .summary()
            .unwrap()
            .tables[0]
            .document
            .document_id;
        let a_handle = handle(&state, a).unwrap();
        let saving = lock_project(&a_handle).unwrap();
        let (send, recv) = std::sync::mpsc::channel();
        let reader = state.clone();
        let worker = std::thread::spawn(move || {
            let result =
                document_handle(&reader, target).and_then(|h| Ok(lock_document(&h)?.identity));
            send.send(result).unwrap();
        });
        let result = recv.recv_timeout(std::time::Duration::from_secs(1));
        drop(saving);
        worker.join().unwrap();
        assert_eq!(result.unwrap().unwrap(), target);
    }
    #[test]
    fn canonical_path_reservations_prevent_concurrent_save_as_collisions() {
        let path = temporary_path();
        let first = ProjectPathReservation::acquire(&path).unwrap();
        assert!(ProjectPathReservation::acquire(&path).is_err());
        drop(first);
        assert!(ProjectPathReservation::acquire(&path).is_ok());
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    #[ignore = "100k x 50 project save/open benchmark"]
    fn project_100k_by_50_round_trip() {
        let mut data = fixture();
        data.rows = vec![
            (0..100_000)
                .map(|r| (0..50).map(|c| format!("{}", (r + c) % 10_000)).collect())
                .collect(),
        ];
        let path = temporary_path();
        let start = std::time::Instant::now();
        archive::write(&path, &data).unwrap();
        let saved = start.elapsed();
        drop(data);
        let start = std::time::Instant::now();
        let data = archive::read(&path).unwrap();
        let opened = start.elapsed();
        let start = std::time::Instant::now();
        let p = ProjectSession::from_data(data, Some(path.clone()), false).unwrap();
        eprintln!(
            "project 100k x 50: save={saved:?}, read={opened:?}, session={:?}, bytes={}",
            start.elapsed(),
            fs::metadata(&path).unwrap().len()
        );
        assert_eq!(p.summary().unwrap().tables[0].document.row_count, 100_000);
        #[cfg(target_os = "macos")]
        {
            let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
            // getrusage initializes the complete output on success.
            if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } == 0 {
                let usage = unsafe { usage.assume_init() };
                eprintln!("project benchmark peak RSS: {} bytes", usage.ru_maxrss);
            }
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn format_two_preserves_formulas_functions_drafts_and_cached_values_without_execution() {
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        p.data.functions = FunctionsData {
            draft: "def f(x):\n    return x*3\n".into(),
            applied: "def f(x):\n    return x*2\n".into(),
            revision: 4,
            draft_revision: 5,
        };
        {
            let mut s = lock_document(&p.tables[0]).unwrap();
            let revision = s.revision;
            s.apply_edit(
                EditCommand::SetSheetCells {
                    cells: vec![sheets::SheetCellInput {
                        style: None,
                        image: None,
                        row: 1,
                        column: 2,
                        value: "=f(21)".into(),
                        literal: false,
                        cell_type: None,
                    }],
                },
                revision,
            )
            .unwrap();
            calculation::calculate_for_test(&mut s, &p.data.functions.applied);
            assert_eq!(s.cell_value(1, 2), "42");
        }
        let path = temporary_path();
        p.save_to(path.clone()).unwrap();
        let data = archive::read(&path).unwrap();
        assert_eq!(data.version, 9);
        assert_eq!(data.functions.draft, p.data.functions.draft);
        assert_eq!(data.functions.applied, p.data.functions.applied);
        let restored = ProjectSession::from_data(data, Some(path.clone()), false).unwrap();
        assert!(!restored.calculation.running);
        let table = lock_document(&restored.tables[0]).unwrap();
        assert_eq!(table.raw_cell(1, 2), "=f(21)");
        assert_eq!(table.cell_value(1, 2), "42");
        assert!(!table.sheet.cells["1,2"].pending);
        assert!(table.ensure_calculated().is_ok());
        assert!(!restored.calculation.running);
        drop(table);
        assert!(!restored.summary().unwrap().dirty);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    fn edit_calculation_cell(p: &ProjectSession, column: usize, value: &str) {
        lock_document(&p.tables[0])
            .unwrap()
            .edit_sheet_cells(vec![sheets::SheetCellInput {
                style: None,
                image: None,
                row: 1,
                column,
                value: value.into(),
                literal: false,
                cell_type: None,
            }])
            .unwrap();
    }
    fn finish_test_calculation(p: &mut ProjectSession) {
        calculation::calculate_for_test(
            &mut lock_document(&p.tables[0]).unwrap(),
            &p.data.functions.applied,
        );
        p.calculation.running = false;
    }
    #[test]
    fn cached_and_unfinished_projects_open_without_calculation_until_an_input_changes() {
        let path = temporary_path();
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        edit_calculation_cell(&p, 1, "10");
        edit_calculation_cell(&p, 2, "=B2*2");
        edit_calculation_cell(&p, 3, "=7*3");
        assert!(p.begin_calculation(false).unwrap());
        finish_test_calculation(&mut p);
        p.save_to(path.clone()).unwrap();
        let mut reopened =
            ProjectSession::from_data(archive::read(&path).unwrap(), Some(path.clone()), false)
                .unwrap();
        assert!(!reopened.begin_calculation(false).unwrap());
        assert!(!reopened.summary().unwrap().dirty);
        assert!(
            lock_document(&reopened.tables[0])
                .unwrap()
                .ensure_calculated()
                .is_ok()
        );
        // Save with a previous result and a brand new formula still pending.
        edit_calculation_cell(&reopened, 1, "15");
        edit_calculation_cell(&reopened, 4, "=B2+1");
        reopened.save_to(path.clone()).unwrap();
        let mut reopened =
            ProjectSession::from_data(archive::read(&path).unwrap(), Some(path.clone()), false)
                .unwrap();
        assert!(!reopened.begin_calculation(false).unwrap());
        {
            let mut table = lock_document(&reopened.tables[0]).unwrap();
            assert_eq!(table.cell_value(1, 2), "20");
            assert!(table.sheet.cells["1,2"].pending);
            assert!(table.sheet.cells["1,4"].cached.is_none());
            assert!(!table.sheet.cells["1,3"].pending);
            assert!(table.ensure_calculated().is_err());
            // View changes use the document revision, not calculation inputs.
            table.view = ViewState::default();
            table.revision += 1;
            table.rebuild_view();
        }
        assert!(!reopened.begin_calculation(false).unwrap());
        edit_calculation_cell(&reopened, 1, "18");
        assert!(reopened.begin_calculation(false).unwrap());
        finish_test_calculation(&mut reopened);
        let table = lock_document(&reopened.tables[0]).unwrap();
        assert_eq!(table.cell_value(1, 2), "36");
        assert_eq!(table.cell_value(1, 3), "21");
        assert_eq!(table.cell_value(1, 4), "19");
        assert!(table.ensure_calculated().is_ok());
        drop(table);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn calculation_attempts_do_not_loop_and_resume_after_edit_or_explicit_recalculate() {
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        edit_calculation_cell(&p, 2, "=B2*2");
        assert!(p.begin_calculation(false).unwrap());
        assert!(!p.begin_calculation(true).unwrap()); // Already running.
        // Missing Python, timeout, or another worker failure leaves the input pending.
        p.calculation.running = false;
        p.calculation.paused = true;
        p.calculation.error = Some("Python unavailable".into());
        assert!(!p.begin_calculation(false).unwrap());
        edit_calculation_cell(&p, 1, "20");
        assert!(p.begin_calculation(false).unwrap());
        assert!(p.calculation.error.is_none());
        assert!(!p.calculation.paused);
        // Cancellation also acknowledges any edits made during that attempt.
        edit_calculation_cell(&p, 1, "25");
        p.checkpoint_calculation().unwrap();
        p.calculation.running = false;
        p.calculation.paused = true;
        assert!(!p.begin_calculation(false).unwrap());
        assert!(p.begin_calculation(true).unwrap());
        finish_test_calculation(&mut p);
        assert_eq!(lock_document(&p.tables[0]).unwrap().cell_value(1, 2), "50");
    }
    #[test]
    fn results_finished_after_save_are_dirty_and_survive_another_save_and_recovery() {
        let path = temporary_path();
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        let external = path.with_extension("txt");
        fs::write(&external, "42").unwrap();
        p.data.functions.applied = format!(
            "from pathlib import Path\ndef external(): return int(Path({}).read_text())\n",
            serde_json::to_string(&external.to_string_lossy()).unwrap()
        );
        edit_calculation_cell(&p, 2, "=external()");
        assert!(p.begin_calculation(false).unwrap());
        p.save_to(path.clone()).unwrap(); // Save a coherent, unfinished snapshot.
        assert!(!p.summary().unwrap().dirty);
        finish_test_calculation(&mut p);
        assert!(p.summary().unwrap().dirty);
        let sessions = p
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        // Recovery uses this exact signature comparison to include changed projects.
        assert_ne!(p.signature_with(&sessions).unwrap(), p.saved_signature);
        let recovery = p.snapshot_with(&sessions);
        drop(sessions);
        let mut recovered = ProjectSession::from_data(recovery, None, true).unwrap();
        assert!(!recovered.begin_calculation(false).unwrap());
        assert_eq!(
            lock_document(&recovered.tables[0])
                .unwrap()
                .cell_value(1, 2),
            "42"
        );
        p.save_to(path.clone()).unwrap();
        assert!(!p.summary().unwrap().dirty);
        let mut p =
            ProjectSession::from_data(archive::read(&path).unwrap(), Some(path.clone()), false)
                .unwrap();
        assert!(!p.begin_calculation(false).unwrap());
        // A calculation-only update must also mark a previously clean project dirty.
        fs::write(&external, "84").unwrap();
        assert!(p.begin_calculation(true).unwrap());
        finish_test_calculation(&mut p);
        assert!(p.summary().unwrap().dirty);
        assert_eq!(
            lock_document(&p.tables[0]).unwrap().raw_cell(1, 2),
            "=external()"
        );
        assert_eq!(lock_document(&p.tables[0]).unwrap().cell_value(1, 2), "84");
        p.save_to(path.clone()).unwrap();
        let reopened =
            ProjectSession::from_data(archive::read(&path).unwrap(), Some(path.clone()), false)
                .unwrap();
        assert_eq!(
            lock_document(&reopened.tables[0]).unwrap().cell_value(1, 2),
            "84"
        );
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn only_applied_functions_trigger_automatic_calculation() {
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        edit_calculation_cell(&p, 2, "=f(21)");
        p.checkpoint_calculation().unwrap();
        p.data.functions.draft = "def f(x): return x*2".into();
        p.data.functions.draft_revision += 1;
        assert!(!p.begin_calculation(false).unwrap());
        p.data.functions.applied = p.data.functions.draft.clone();
        p.data.functions.revision += 1;
        assert!(p.begin_calculation(false).unwrap());
        finish_test_calculation(&mut p);
        assert_eq!(lock_document(&p.tables[0]).unwrap().cell_value(1, 2), "42");
    }
    #[test]
    fn format_six_styles_round_trip_recover_duplicate_and_leave_csv_values_unchanged() {
        let mut p = ProjectSession::from_data(fixture(), None, false).unwrap();
        let path = temporary_path();
        let (style, raw, copy) = {
            let mut table = lock_document(&p.tables[0]).unwrap();
            table.view = ViewState::default();
            table.rebuild_view();
            let raw = table.document.rows().to_vec();
            let exported = table.materialized_rows();
            table.format_cells(CellRange { start_row: 0, end_row: 8, start_column: 0, end_column: 3 }, serde_json::from_value(serde_json::json!({"bold":true,"background":"#fff0b3","alignment":"center","borders":{"preset":"outer","border":{"color":"#123456","width":2,"line":"solid"}}})).unwrap()).unwrap();
            assert_eq!(table.materialized_rows(), exported);
            assert_eq!(table.document.rows(), raw);
            (
                table.sheet.styles.clone(),
                raw,
                table.duplicate_to(PathBuf::new()),
            )
        };
        assert!(p.summary().unwrap().dirty);
        assert!(!p.begin_calculation(false).unwrap());
        p.add_table(copy, "Copy").unwrap();
        assert_eq!(lock_document(&p.tables[1]).unwrap().sheet.styles, style);
        p.save_to(path.clone()).unwrap();
        let data = archive::read(&path).unwrap();
        assert_eq!(data.version, 9);
        assert_eq!(data.tables[0].sheet.styles, style);
        assert_eq!(data.rows[0], raw);
        let mut legacy = data.clone();
        legacy.version = 5;
        assert!(archive::validate(&legacy).is_err());
        let mut invalid = data.clone();
        invalid.tables[0]
            .sheet
            .styles
            .values_mut()
            .next()
            .unwrap()
            .background = "bad".into();
        assert!(archive::validate(&invalid).is_err());
        let restored = ProjectSession::from_data(data.clone(), Some(path.clone()), false).unwrap();
        assert_eq!(
            lock_document(&restored.tables[0]).unwrap().sheet.styles,
            style
        );
        assert!(!restored.summary().unwrap().dirty);
        let recovered = ProjectSession::from_data(data, None, true).unwrap();
        assert_eq!(
            lock_document(&recovered.tables[0]).unwrap().sheet.styles,
            style
        );
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn legacy_archive_import_does_not_activate_text_that_looks_like_a_formula() {
        use std::io::Write;
        let path = temporary_path();
        let mut data = fixture();
        data.rows[0][1][0] = "=danger()".into();
        let mut zip = zip::ZipWriter::new(fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("manifest.json", options).unwrap();
        zip.write_all(&serde_json::to_vec(&data).unwrap()).unwrap();
        for (t, rows) in data.tables.iter().zip(&data.rows) {
            zip.start_file(format!("tables/{}.json", t.id), options)
                .unwrap();
            zip.write_all(&serde_json::to_vec(rows).unwrap()).unwrap();
        }
        for s in &data.scripts {
            zip.start_file(format!("scripts/{}.py", s.id), options)
                .unwrap();
            zip.write_all(s.code.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let p = ProjectSession::from_data(archive::read(&path).unwrap(), Some(path.clone()), false)
            .unwrap();
        assert_eq!(p.data.version, 9);
        let s = lock_document(&p.tables[0]).unwrap();
        assert!(!s.cell_info(1, 0).formula);
        assert_eq!(s.cell_value(1, 0), "=danger()");
        drop(s);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn recovery_keeps_unapplied_functions_and_formula_metadata() {
        let mut p = ProjectSession::from_data(fixture(), None, true).unwrap();
        p.data.functions.draft = "def unsaved(): return 7".into();
        let mut table = lock_document(&p.tables[0]).unwrap();
        table
            .edit_sheet_cells(vec![sheets::SheetCellInput {
                style: None,
                image: None,
                row: 1,
                column: 2,
                value: "=unsaved()".into(),
                literal: false,
                cell_type: Some(formulas::CellType::Auto),
            }])
            .unwrap();
        drop(table);
        let sessions = p
            .tables
            .iter()
            .map(lock_document)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let data = p.snapshot_with(&sessions);
        drop(sessions);
        let encoded = serde_json::to_vec(&RecoveryProject::new(data, None)).unwrap();
        let mut recovered: RecoveryProject = serde_json::from_slice(&encoded).unwrap();
        recovered.hydrate().unwrap();
        let mut restored = ProjectSession::from_data(recovered.data, None, true).unwrap();
        assert!(!restored.begin_calculation(false).unwrap());
        assert_eq!(restored.data.functions.draft, "def unsaved(): return 7");
        assert!(restored.data.functions.applied.is_empty());
        assert!(
            lock_document(&restored.tables[0])
                .unwrap()
                .cell_info(1, 2)
                .formula
        );
        assert!(restored.summary().unwrap().dirty);
        assert!(!restored.calculation.running);
    }
}
