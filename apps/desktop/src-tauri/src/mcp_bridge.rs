//! Authenticated local transport. All requests pass through the UI's draft/save queue.
//! This module never opens a second copy of a project or writes its ZIP directly.
use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Condvar;
use std::time::Duration;
use tauri::Emitter;

const MAX_FRAME: usize = 2 * 1024 * 1024;
const MAX_WRITES: usize = 512;
const MAX_RETAINED_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Operation {
    List,
    ReadTable {
        path: String,
        table_id: String,
        start_row: usize,
        end_row: usize,
        start_column: usize,
        end_column: usize,
    },
    ReadNote {
        path: String,
        document_id: String,
        offset: usize,
        limit: usize,
    },
    EditCells {
        path: String,
        table_id: String,
        expected_version: String,
        cells: Vec<CellInput>,
    },
    UpdateNote {
        path: String,
        document_id: String,
        expected_version: String,
        content: String,
    },
}
impl Operation {
    fn path(&self) -> Option<&str> {
        match self {
            Self::List => None,
            Self::ReadTable { path, .. }
            | Self::ReadNote { path, .. }
            | Self::EditCells { path, .. }
            | Self::UpdateNote { path, .. } => Some(path),
        }
    }
    fn writes(&self) -> bool {
        matches!(self, Self::EditCells { .. } | Self::UpdateNote { .. })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    request_id: String,
    instance_id: String,
    operation: Operation,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WireRequest {
    token: String,
    request: Request,
}
#[derive(Default)]
struct Progress {
    started: bool,
    complete: bool,
    result: Option<Value>,
}
struct Entry {
    request: Request,
    encoded_bytes: usize,
    progress: Mutex<Progress>,
    changed: Condvar,
}
#[derive(Default)]
pub struct BridgeState {
    instance: Mutex<String>,
    entries: Mutex<HashMap<String, Arc<Entry>>>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    request_id: String,
    project_id: Option<u64>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Execution {
    result: Value,
    project: Option<ProjectSummary>,
    note: Option<super::super::markdown::MarkdownDocument>,
}

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

pub fn start(app: &AppHandle) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    let token = random_id()?;
    let instance = random_id()?;
    *app.state::<BridgeState>()
        .instance
        .lock()
        .map_err(|e| e.to_string())? = instance.clone();
    let directory = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    let path = directory.join("mcp-bridge.json");
    let temporary = directory.join(format!("mcp-bridge-{instance}.tmp"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let descriptor = json!({"protocol":1,"port":listener.local_addr().map_err(|e| e.to_string())?.port(),"token":token,"instanceId":instance});
    let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
    file.write_all(descriptor.to_string().as_bytes())
        .map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    tablune_csv::replace_file_atomic(&temporary, &path).map_err(|e| e.to_string())?;
    let app = app.clone();
    std::thread::spawn(move || {
        // One active transport request bounds resource use and serializes callers.
        for stream in listener.incoming().flatten() {
            let _ = serve(&app, stream, &token);
        }
    });
    Ok(())
}

fn read_frame(stream: &mut impl Read) -> Result<Vec<u8>, String> {
    let mut length = [0; 4];
    stream.read_exact(&mut length).map_err(|e| e.to_string())?;
    let size = u32::from_be_bytes(length) as usize;
    if size == 0 || size > MAX_FRAME {
        return Err("Request exceeds the 2 MiB bridge limit".into());
    }
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
}
fn write_frame(stream: &mut impl Write, value: &Value) -> Result<(), String> {
    let mut bytes = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_FRAME {
        bytes = br#"{"error":"Response too large; request a smaller range"}"#.to_vec();
    }
    stream
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).map_err(|e| e.to_string())
}
fn serve(app: &AppHandle, mut stream: TcpStream, token: &str) -> Result<(), String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|e| e.to_string())?;
    let result = (|| {
        let wire: WireRequest = serde_json::from_slice(&read_frame(&mut stream)?)
            .map_err(|_| "Invalid bridge request")?;
        if wire.token.len() != token.len()
            || !wire
                .token
                .bytes()
                .zip(token.bytes())
                .fold(true, |same, (a, b)| same & (a == b))
        {
            return Err("Invalid local bridge credential".to_string());
        }
        dispatch(app, wire.request)
    })();
    write_frame(
        &mut stream,
        &result.unwrap_or_else(|error| json!({"error":error})),
    )
}

fn open_handle(state: &WorkspaceState, path: &str) -> Result<Arc<ProjectHandle>, String> {
    let canonical = fs::canonicalize(path).map_err(|_| "Project file is unavailable")?;
    if canonical != Path::new(path) {
        return Err(
            "Project path changed or contains a symlink; discover its canonical path again".into(),
        );
    }
    if !canonical
        .extension()
        .is_some_and(|s| s.eq_ignore_ascii_case("tablune"))
    {
        return Err("Only .tablune projects are supported".into());
    }
    let projects = registry(state)?.clone();
    for handle in projects {
        let p = lock_project(&handle)?;
        if p.path
            .as_ref()
            .is_some_and(|path| fs::canonicalize(path).ok().as_ref() == Some(&canonical))
        {
            drop(p);
            return Ok(handle);
        }
    }
    Err("Open this project in Tablune before using live tools".into())
}

fn register(state: &BridgeState, request: Request) -> Result<(Arc<Entry>, bool), String> {
    if request.instance_id != *state.instance.lock().map_err(|e| e.to_string())? {
        return Err("Tablune restarted; read the open project again".into());
    }
    if request.request_id.len() < 16
        || request.request_id.len() > 80
        || !request
            .request_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("Use a unique request ID of 16–80 letters, digits or hyphens".into());
    }
    let mut entries = state.entries.lock().map_err(|e| e.to_string())?;
    if let Some(entry) = entries.get(&request.request_id) {
        if serde_json::to_value(&entry.request).ok() != serde_json::to_value(&request).ok() {
            return Err("Request ID already belongs to a different operation".into());
        }
        return Ok((entry.clone(), false));
    }
    if request.operation.writes()
        && entries
            .values()
            .filter(|e| e.request.operation.writes())
            .count()
            >= MAX_WRITES
    {
        return Err("This Tablune session reached 512 recorded edits; restart Tablune before further MCP edits".into());
    }
    let encoded_bytes = serde_json::to_vec(&request)
        .map_err(|e| e.to_string())?
        .len();
    if encoded_bytes + entries.values().map(|e| e.encoded_bytes).sum::<usize>() > MAX_RETAINED_BYTES
    {
        return Err("This session reached the 32 MiB request-history limit; restart Tablune before further MCP edits".into());
    }
    let entry = Arc::new(Entry {
        request,
        encoded_bytes,
        progress: Mutex::new(Progress::default()),
        changed: Condvar::new(),
    });
    entries.insert(entry.request.request_id.clone(), entry.clone());
    Ok((entry, true))
}
fn dispatch(app: &AppHandle, request: Request) -> Result<Value, String> {
    let state = app.state::<BridgeState>();
    let (entry, fresh) = register(&state, request)?;
    if fresh {
        let notice = (|| {
            let project_id = entry
                .request
                .operation
                .path()
                .map(|p| open_handle(&app.state::<WorkspaceState>(), p).map(|h| h.id))
                .transpose()?;
            app.emit(
                "tablune-mcp-request",
                Notice {
                    request_id: entry.request.request_id.clone(),
                    project_id,
                },
            )
            .map_err(|e| e.to_string())
        })();
        if let Err(error) = notice {
            let mut progress = entry.progress.lock().map_err(|e| e.to_string())?;
            progress.complete = true;
            progress.result = Some(json!({"error":error}));
        }
    }
    let progress = entry.progress.lock().map_err(|e| e.to_string())?;
    let (mut progress, _) = entry
        .changed
        .wait_timeout_while(progress, Duration::from_secs(25), |p| !p.complete)
        .map_err(|e| e.to_string())?;
    let result = if progress.complete {
        progress
            .result
            .clone()
            .unwrap_or(json!({"error":"Request failed"}))
    } else if !progress.started {
        // Cancel before execution; a late UI event cannot write after a reported failure.
        progress.complete = true;
        progress.result = Some(
            json!({"error":"Tablune did not respond; no MCP edit was applied. Retry with a new request ID when the app is ready."}),
        );
        progress.result.clone().unwrap()
    } else {
        json!({"status":"pending","requestId":entry.request.request_id,"message":"Outcome pending. Retry the identical operation with the same request ID; do not create another edit."})
    };
    let complete = progress.complete;
    drop(progress);
    if complete && !entry.request.operation.writes() {
        state
            .entries
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&entry.request.request_id);
    }
    Ok(result)
}
fn get_entry(state: &BridgeState, id: &str) -> Result<Arc<Entry>, String> {
    state
        .entries
        .lock()
        .map_err(|e| e.to_string())?
        .get(id)
        .cloned()
        .ok_or("Request expired".into())
}

#[tauri::command]
pub async fn mcp_execute_request(app: AppHandle, request_id: String) -> Result<Execution, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = get_entry(&app.state::<BridgeState>(), &request_id)?;
        {
            let mut progress = entry.progress.lock().map_err(|e| e.to_string())?;
            if progress.started || progress.complete {
                return Err("Request already handled or expired".into());
            }
            progress.started = true;
        }
        let result = execute(&app, &entry.request);
        let mut progress = entry.progress.lock().map_err(|e| e.to_string())?;
        progress.result = Some(match &result {
            Ok(value) => value.result.clone(),
            Err(error) => json!({"error":error}),
        });
        if result.is_err() {
            progress.complete = true;
            entry.changed.notify_all();
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn mcp_complete_request(
    state: State<'_, BridgeState>,
    request_id: String,
    error: Option<String>,
) -> Result<(), String> {
    let entry = get_entry(&state, &request_id)?;
    let mut progress = entry.progress.lock().map_err(|e| e.to_string())?;
    if progress.complete {
        return Ok(());
    }
    if progress.started && progress.result.is_none() {
        return Err("Request is still executing".into());
    }
    if let Some(result) = progress.result.as_mut() {
        result["uiUpdated"] = json!(error.is_none());
        if let Some(error) = error {
            result["uiError"] = json!(error);
        }
    } else {
        progress.result =
            Some(json!({"error":error.unwrap_or("Request cancelled before execution".into())}));
    }
    progress.complete = true;
    entry.changed.notify_all();
    Ok(())
}

fn version(project: &ProjectSession, instance: &str) -> Result<String, String> {
    let mut digest = Sha256::new();
    digest.update(instance.as_bytes());
    digest.update(project.runtime_id.to_be_bytes());
    digest.update(project.signature()?.as_bytes());
    // Detect replacements by another process between the live read and the write.
    if let Some(path) = &project.path {
        let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
        let mut block = [0u8; 65536];
        loop {
            let n = file.read(&mut block).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            digest.update(&block[..n]);
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}
fn source(project: &ProjectSession, instance: &str) -> Result<Value, String> {
    Ok(
        json!({"path":project.path,"projectId":project.data.id,"projectName":project.data.name,
        "source":"open_session","includesUnsavedChanges":true,"version":version(project, instance)?}),
    )
}
fn require_version(project: &ProjectSession, instance: &str, expected: &str) -> Result<(), String> {
    if version(project, instance)? != expected {
        return Err("Project changed since the live read. Read it again before editing; no MCP changes were applied.".into());
    }
    if project.calculation.running {
        return Err("Wait for the current calculation to finish, then read again".into());
    }
    Ok(())
}
fn table_handle(project: &ProjectSession, table_id: &str) -> Result<DocumentHandle, String> {
    project
        .data
        .tables
        .iter()
        .position(|t| t.id == table_id)
        .and_then(|i| project.tables.get(i))
        .cloned()
        .ok_or("Table not found in this open project".into())
}
fn validate_cells(cells: &[CellInput]) -> Result<(), String> {
    if cells.is_empty() || cells.len() > 2000 {
        return Err("Edit 1–2,000 cells per request".into());
    }
    let mut positions = HashSet::new();
    for cell in cells {
        // Bound dense table growth, not just the number of supplied values.
        if cell.row >= 100_000
            || cell.column >= 1000
            || (cell.row + 1).saturating_mul(cell.column + 1) > 2_000_000
            || cell.value.len() > 64 * 1024
        {
            return Err("Cell edit exceeds live editing limits".into());
        }
        if !positions.insert((cell.row, cell.column)) {
            return Err("A cell occurs more than once in the request".into());
        }
        if cell.value.starts_with('=') {
            return Err("This first version edits values only. Formula execution is not enabled through MCP.".into());
        }
    }
    Ok(())
}
fn operate(
    project: &mut ProjectSession,
    request: &Request,
) -> Result<(Value, Option<super::super::markdown::MarkdownDocument>), String> {
    let mut note = None;
    let result = match &request.operation {
        Operation::ReadTable {
            table_id,
            start_row,
            end_row,
            start_column,
            end_column,
            ..
        } => {
            if start_row > end_row
                || start_column > end_column
                || *end_row >= 100_000
                || *end_column >= 1000
                || end_row - start_row >= 200
                || end_column - start_column >= 50
                || (end_row - start_row + 1) * (end_column - start_column + 1) > 2000
            {
                return Err("Read at most 200 rows, 50 columns and 2,000 cells".into());
            }
            let src = source(project, &request.instance_id)?;
            let table = table_handle(project, table_id)?;
            let table = lock_document(&table)?;
            let rows: Vec<_> = (*start_row..=*end_row)
                .map(|row| {
                    (*start_column..=*end_column)
                        .map(|column| table.cell_info(row, column))
                        .collect::<Vec<_>>()
                })
                .collect();
            json!({"source":src,"tableId":table_id,"coordinateSystem":"zero-based original stored order; never filtered/sorted view", "rows":rows,"storedRows":table.document.row_count(),"storedColumns":table.document.column_count(),"merges":table.sheet.merges})
        }
        Operation::ReadNote {
            document_id,
            offset,
            limit,
            ..
        } => {
            if *limit == 0 || *limit > 20000 {
                return Err("Read 1–20,000 characters per request".into());
            }
            let doc = project
                .data
                .markdown
                .iter()
                .find(|d| &d.id == document_id)
                .ok_or("Note not found")?;
            let total = doc.content.chars().count();
            if *offset > total {
                return Err("Offset exceeds note length".into());
            }
            let content: String = doc.content.chars().skip(*offset).take(*limit).collect();
            let next = offset + content.chars().count();
            json!({"source":source(project, &request.instance_id)?,"documentId":document_id,"name":doc.name,"content":content,"offset":offset,"totalCharacters":total,"nextOffset":if next < total {Some(next)} else {None}})
        }
        Operation::EditCells {
            table_id,
            expected_version,
            cells,
            ..
        } => {
            validate_cells(cells)?;
            require_version(project, &request.instance_id, expected_version)?;
            let table = table_handle(project, table_id)?;
            {
                let mut table = lock_document(&table)?;
                let rows = cells
                    .iter()
                    .map(|c| c.row + 1)
                    .max()
                    .unwrap_or(0)
                    .max(table.document.row_count());
                let columns = cells
                    .iter()
                    .map(|c| c.column + 1)
                    .max()
                    .unwrap_or(0)
                    .max(table.document.column_count());
                if rows.saturating_mul(columns) > 2_000_000 {
                    return Err("Resulting table exceeds the 2 million cell live-edit limit".into());
                }
                let revision = table.revision;
                table.apply_edit(
                    EditCommand::SetCells {
                        cells: cells.clone(),
                    },
                    revision,
                )?;
            }
            // Do not silently authorize Python because a dependent value changed.
            project.checkpoint_calculation()?;
            project.calculation.paused = project.tables.iter().any(|table| {
                lock_document(table)
                    .is_ok_and(|table| table.sheet.formulas().any(|(_, meta)| meta.pending))
            });
            json!({"applied":true,"tableId":table_id,"requestedCells":cells.len(),"calculation":"not_run; dependent formulas may remain pending"})
        }
        Operation::UpdateNote {
            document_id,
            expected_version,
            content,
            ..
        } => {
            if content.len() > 1024 * 1024 {
                return Err("MCP note edits are limited to 1 MiB".into());
            }
            require_version(project, &request.instance_id, expected_version)?;
            let doc = project
                .data
                .markdown
                .iter_mut()
                .find(|d| &d.id == document_id)
                .ok_or("Note not found")?;
            if doc.content != *content {
                doc.content = content.clone();
                doc.revision += 1;
                doc.dirty = true;
            }
            note = Some(doc.clone());
            json!({"applied":true,"documentId":document_id})
        }
        Operation::List => unreachable!(),
    };
    Ok((result, note))
}
fn execute(app: &AppHandle, request: &Request) -> Result<Execution, String> {
    let state = app.state::<WorkspaceState>();
    if matches!(request.operation, Operation::List) {
        let mut items = Vec::new();
        for handle in registry(&state)?.clone() {
            let p = lock_project(&handle)?;
            if p.path.is_none() || p.data.standalone_canvas || p.data.standalone_notebook {
                continue;
            }
            items.push(json!({"source":source(&p, &request.instance_id)?,
                "tables":p.data.tables.iter().map(|t| json!({"id":t.id,"name":t.name})).collect::<Vec<_>>(),
                "notes":p.data.markdown.iter().map(|d| json!({"id":d.id,"name":d.name})).collect::<Vec<_>>()}));
        }
        return Ok(Execution {
            result: json!({"projects":items}),
            project: None,
            note: None,
        });
    }
    let path = request.operation.path().ok_or("Missing project path")?;
    let handle = open_handle(&state, path)?;
    let mut project = lock_project(&handle)?;
    let (result, note) = operate(&mut project, request)?;
    drop(project);
    let mut result = result;
    let summary = if request.operation.writes() {
        // The frontend pauses autosave and serializes this against its SaveCoordinator.
        let saved = project_save_internal(app, &state, handle.id, path.to_string());
        result["requestId"] = json!(request.request_id);
        result["saved"] = json!(saved.is_ok());
        if let Err(error) = &saved {
            result["saveError"] = json!(error);
        }
        if let Ok(project) = lock_project(&handle) {
            result["source"] = source(&project, &request.instance_id)
                .unwrap_or_else(|e| json!({"path":path,"versionUnavailable":e}));
            project.summary().ok()
        } else {
            saved.ok()
        }
    } else {
        None
    };
    Ok(Execution {
        result,
        project: summary,
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        project: ProjectSession,
        path: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }
    fn fixture() -> Fixture {
        let mut note = super::super::super::markdown::new_document("Notas.md".into()).unwrap();
        note.id = "note".into();
        note.content = "# Original\nMéxico 🦀\n".into();
        let data = ProjectData {
            standalone_canvas: false,
            standalone_notebook: false,
            notebooks: Vec::new(),
            canvases: vec![],
            organization: Default::default(),
            markdown: vec![note],
            assets: Default::default(),
            functions: Default::default(),
            version: 9,
            id: "project".into(),
            name: "Live test".into(),
            tables: vec![TableMetadata {
                sheet: Default::default(),
                id: "table".into(),
                name: "Clientes".into(),
                dialect: CsvDialect {
                    delimiter: b',',
                    line_ending: LineEnding::Lf,
                },
                header_enabled: false,
                column_types: Default::default(),
                view: ViewState {
                    sorts: vec![SortSpec {
                        column: 0,
                        direction: SortDirection::Descending,
                        column_type: ColumnType::Text,
                    }],
                    filters: vec![],
                },
            }],
            scripts: vec![],
            rows: vec![vec![
                vec!["Ana".into(), "1".into()],
                vec!["Zoe".into(), "2".into()],
            ]],
        };
        let path =
            std::env::temp_dir().join(format!("tablune-live-{}.tablune", random_id().unwrap()));
        let mut project = ProjectSession::from_data(data, None, true).unwrap();
        project.save_to(path.clone()).unwrap();
        Fixture { project, path }
    }
    fn request(operation: Operation) -> Request {
        Request {
            request_id: "unique-request-0001".into(),
            instance_id: "instance".into(),
            operation,
        }
    }
    fn edit(f: &Fixture, cells: Vec<CellInput>) -> Request {
        request(Operation::EditCells {
            path: f.path.to_string_lossy().into_owned(),
            table_id: "table".into(),
            expected_version: version(&f.project, "instance").unwrap(),
            cells,
        })
    }
    fn cell(row: usize, column: usize, value: &str) -> CellInput {
        CellInput {
            row,
            column,
            value: value.into(),
        }
    }

    #[test]
    fn live_edit_uses_source_order_saves_and_preserves_undo() {
        let mut f = fixture();
        let req = edit(&f, vec![cell(0, 0, "Carla"), cell(2, 1, "001")]);
        assert_eq!(
            lock_document(&f.project.tables[0]).unwrap().visible_rows[0],
            1
        );
        assert_eq!(operate(&mut f.project, &req).unwrap().0["applied"], true);
        assert!(
            operate(&mut f.project, &req)
                .unwrap_err()
                .contains("changed")
        );
        f.project.save_to(f.path.clone()).unwrap();
        let stored = archive::read(&f.path).unwrap();
        assert_eq!(stored.rows[0][0][0], "Carla");
        assert_eq!(stored.rows[0][1][0], "Zoe");
        assert_eq!(stored.rows[0][2][1], "001");
        let mut table = lock_document(&f.project.tables[0]).unwrap();
        table.undo().unwrap();
        assert_eq!(table.raw_cell(0, 0), "Ana");
        assert_eq!(table.document.row_count(), 2);
    }

    #[test]
    fn rejects_stale_drafts_disk_changes_and_reopened_sessions() {
        let mut f = fixture();
        let req = edit(&f, vec![cell(0, 0, "Agent")]);
        f.project.data.markdown[0].content.push_str("User draft");
        f.project.data.markdown[0].revision += 1;
        assert!(operate(&mut f.project, &req).is_err());
        let req = edit(&f, vec![cell(0, 0, "Agent")]);
        fs::write(&f.path, b"external replacement").unwrap();
        assert!(operate(&mut f.project, &req).is_err());
        assert_eq!(
            lock_document(&f.project.tables[0]).unwrap().raw_cell(0, 0),
            "Ana"
        );
        f.project.save_to(f.path.clone()).unwrap();
        let req = edit(&f, vec![cell(0, 0, "Agent")]);
        f.project =
            ProjectSession::from_data(archive::read(&f.path).unwrap(), Some(f.path.clone()), false)
                .unwrap();
        assert!(operate(&mut f.project, &req).is_err());
    }

    #[test]
    fn notes_round_trip_and_failed_save_keeps_memory_dirty() {
        let mut f = fixture();
        let content = "# Actualización\n- [ ] Cámara 🦀\n<div>exact</div>\n";
        let req = request(Operation::UpdateNote {
            path: f.path.to_string_lossy().into_owned(),
            document_id: "note".into(),
            expected_version: version(&f.project, "instance").unwrap(),
            content: content.into(),
        });
        let (_, note) = operate(&mut f.project, &req).unwrap();
        assert_eq!(note.unwrap().content, content);
        assert!(f.project.save_to(f.path.join("missing")).is_err());
        assert!(f.project.summary().unwrap().dirty);
        assert_eq!(
            archive::read(&f.path).unwrap().markdown[0].content,
            "# Original\nMéxico 🦀\n"
        );
        f.project.save_to(f.path.clone()).unwrap();
        assert_eq!(archive::read(&f.path).unwrap().markdown[0].content, content);
        let read = request(Operation::ReadNote {
            path: f.path.to_string_lossy().into_owned(),
            document_id: "note".into(),
            offset: 2,
            limit: 4,
        });
        assert_eq!(operate(&mut f.project, &read).unwrap().0["content"], "Actu");
    }

    #[test]
    fn edits_do_not_execute_dependent_formulas_and_invalid_batch_is_atomic() {
        let mut f = fixture();
        {
            let mut table = lock_document(&f.project.tables[0]).unwrap();
            let revision = table.revision;
            table
                .apply_edit(
                    EditCommand::SetCells {
                        cells: vec![cell(0, 1, "=A1")],
                    },
                    revision,
                )
                .unwrap();
        }
        let req = edit(&f, vec![cell(0, 0, "42")]);
        operate(&mut f.project, &req).unwrap();
        assert!(!f.project.begin_calculation(false).unwrap());
        assert!(
            lock_document(&f.project.tables[0])
                .unwrap()
                .cell_info(0, 1)
                .pending
        );
        let req = edit(&f, vec![cell(0, 0, "wrong"), cell(0, 0, "duplicate")]);
        assert!(operate(&mut f.project, &req).is_err());
        let req = edit(&f, vec![cell(0, 0, "wrong"), cell(1, 1, "=danger()")]);
        assert!(operate(&mut f.project, &req).is_err());
        assert_eq!(
            lock_document(&f.project.tables[0]).unwrap().raw_cell(0, 0),
            "42"
        );
    }

    #[test]
    fn idempotency_rejects_different_payload_and_instance() {
        let f = fixture();
        let req = edit(&f, vec![cell(0, 0, "Agent")]);
        let state = BridgeState::default();
        *state.instance.lock().unwrap() = "instance".into();
        let (a, fresh) = register(&state, req.clone()).unwrap();
        assert!(fresh);
        a.progress.lock().unwrap().result = Some(json!({"applied":true,"saved":true}));
        let (b, fresh) = register(&state, req.clone()).unwrap();
        assert!(!fresh);
        assert!(Arc::ptr_eq(&a, &b));
        let mut different = edit(&f, vec![cell(0, 0, "Other")]);
        assert!(register(&state, different.clone()).is_err());
        different.instance_id = "restarted".into();
        assert!(register(&state, different).is_err());
    }

    #[test]
    fn framing_rejects_unbounded_or_truncated_input() {
        assert!(read_frame(&mut &((MAX_FRAME as u32 + 1).to_be_bytes())[..]).is_err());
        assert!(read_frame(&mut &[0, 0, 0, 10, 1][..]).is_err());
        let mut bytes = vec![];
        write_frame(&mut bytes, &json!({"ok":true})).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&read_frame(&mut &bytes[..]).unwrap()).unwrap()["ok"],
            true
        );
    }
}
